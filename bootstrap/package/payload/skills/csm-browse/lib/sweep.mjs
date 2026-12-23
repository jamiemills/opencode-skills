import { readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { readDurableJson } from "../../../lib/durable-json/index.mjs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  stopDaemon,
  killInstance,
  killGate,
  removeContainerSession,
  removeHostSession,
  isSessionDaemon,
} from "./cleanup.mjs";
import { execLayer, HOST_PGREP_LIST_FLAG } from "./docker.mjs";
import {
  SESSIONS_ROOT,
  PORT_POOL_START,
  PORT_POOL_END,
  CDP_RETRY_TIMEOUT_MS,
} from "./constants.mjs";
import {
  sessionDir,
  containerSessionDir,
  validateSid,
  revokeToken,
  saveState,
} from "./session.mjs";
import { prepareRuntimeRoot, secureWrite, validateState } from "./security.mjs";

// Session-creation marker protocol (F-010): createSession writes
// `creating.marker` into the session dir inside the port lock, before
// launching chromium, and removes it once state.json is saved. Both the
// host-dir pass and the container-chromium/gate passes treat a fresh marker
// as do-not-touch, so a concurrent sweep cannot kill a session mid-creation.
const CREATING_MARKER = "creating.marker";
// Creation window (CDP_RETRY_TIMEOUT_MS) plus a grace period: a marker-only
// dir younger than this is NOT stale, even with no state.json and no daemon.
const CREATING_MARKER_MAX_MS = CDP_RETRY_TIMEOUT_MS + 60000;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function hasFreshCreatingMarker(sDir) {
  try {
    const st = await stat(join(sDir, CREATING_MARKER));
    return Date.now() - st.mtimeMs <= CREATING_MARKER_MAX_MS;
  } catch {
    return false;
  }
}

async function killHostFfmpeg(sDir) {
  try {
    // The trailing "/" keeps session "a" from matching "ab" or "a-2".
    await execLayer.execFile("pkill", ["-f", `ffmpeg.*${escapeRegExp(sDir)}/`]);
  } catch {}
}

async function cleanArtifactTemps(sDir) {
  const artifacts = join(sDir, "artifacts");
  let names;
  try {
    names = await readdir(artifacts);
  } catch {
    return;
  }
  for (const n of names) {
    if (n.startsWith(".stitch-") || n.endsWith(".webm")) {
      try {
        await unlink(join(artifacts, n));
      } catch {}
    }
  }
}

async function dirAgeMs(sDir) {
  let max = 0;
  const targets = [sDir, join(sDir, "state.json"), join(sDir, "events.jsonl"), join(sDir, "cmd")];
  for (const p of targets) {
    try {
      const st = await stat(p);
      if (st.mtimeMs > max) max = st.mtimeMs;
    } catch {}
  }
  return max ? Date.now() - max : null;
}

async function killPidGracefully(pid, sid) {
  // F-021: verify process identity BEFORE signaling. The pid came from a
  // pgrep argv match, but it may have been recycled since; never signal a pid
  // that does not still belong to THIS session's daemon. The whole kill is
  // identity-gated (signal, poll, and final SIGKILL) so a pid freed and
  // reused mid-grace can never be SIGKILL'd.
  if (!(await isSessionDaemon(pid, sid))) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (!(await isSessionDaemon(pid, sid))) return;
    await setTimeout(200);
  }
  if (await isSessionDaemon(pid, sid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export async function sweep({
  containerName,
  ip: _ip,
  ageMinutes = 10,
  dryRun = false,
  skipSid = null,
}) {
  await prepareRuntimeRoot(SESSIONS_ROOT);
  const swept = [];
  // Sessions whose teardown failed: their host state is kept for a retry.
  const failed = [];
  const ageMs = ageMinutes * 60 * 1000;

  let hostDirs = [];
  try {
    hostDirs = (await readdir(SESSIONS_ROOT)).filter((d) => {
      if (d.startsWith(".")) return false;
      try {
        validateSid(d);
        return true;
      } catch {
        return false;
      }
    });
  } catch {}

  // Host-session pass: a live daemon or a fresh creating.marker protects the
  // session REGARDLESS of dir age; only when the daemon is dead/absent (and
  // no fresh marker) does age make the dir stale.
  for (const sid of hostDirs) {
    if (skipSid && sid === skipSid) continue;
    const sDir = sessionDir(sid);

    // Marker do-not-touch: session is being created right now.
    if (await hasFreshCreatingMarker(sDir)) continue;

    const age = await dirAgeMs(sDir);
    if (age === null) continue;

    // Liveness check first, regardless of dir age: a healthy-but-idle session
    // (live daemon) must never be reaped.
    let daemonLive = false;
    const pidFile = join(sDir, "daemon.pid");
    if (existsSync(pidFile)) {
      try {
        const raw = await readFile(pidFile, "utf-8");
        const pid = parseInt(raw.trim(), 10);
        if (!isNaN(pid) && (await isSessionDaemon(pid, sid))) daemonLive = true;
      } catch {}
    }
    if (daemonLive) continue;

    // F-009/F-015: stale-state recovery. A session with NO state.json (crash
    // between creating.marker and saveState) or CORRUPT state.json must still
    // be sweepable — otherwise its ports stay permanently claimed and the
    // pool leaks. Read-missing is distinguished from parse/validate failure
    // so the sweep never revokes/rewrites a state it could not read. A
    // marker-only dir is stranded once its marker outlives the creation
    // window (CREATING_MARKER_MAX_MS) and is reaped regardless of the
    // ageMinutes gate; a dir with no marker and no state (pure orphan) keeps
    // the normal age gate.
    const statePath = join(sDir, "state.json");
    const markerPath = join(sDir, CREATING_MARKER);
    let stale;
    if (existsSync(statePath)) {
      stale = age > ageMs;
    } else if (existsSync(markerPath)) {
      let markerAge = Infinity;
      try {
        markerAge = Date.now() - (await stat(markerPath)).mtimeMs;
      } catch {}
      stale = markerAge > CREATING_MARKER_MAX_MS;
    } else {
      stale = age > ageMs;
    }
    if (!stale) continue;

    let publicPort = null;
    let state = null;
    try {
      state = validateState(await readDurableJson(statePath), sid);
      publicPort = state.publicPort || null;
    } catch {
      // Read-missing or unparseable/invalid: nothing trusted to revoke or to
      // free — the orphan gate/socat passes recover pool ports later.
    }

    const label = `sid=${sid} age=${Math.round(age / 60000)}m${publicPort ? ` port=${publicPort}` : ""}`;
    if (dryRun) {
      swept.push(`[dry] ${label}`);
      continue;
    }

    const errors = [];
    const attempt = async (step, action) => {
      try {
        await action();
      } catch (e) {
        errors.push(`${step}: ${e.message}`);
      }
    };
    await stopDaemon(sDir, sid);
    await killHostFfmpeg(sDir);
    try {
      await cleanArtifactTemps(sDir);
    } catch {}
    await attempt("killInstance", () => killInstance(containerName, containerSessionDir(sid)));
    if (publicPort) await attempt("killGate", () => killGate(publicPort));
    // Fail-closed revocation BEFORE the dir is removed: if removeHostSession
    // fails, the persisted state must not retain a usable credential.
    if (state) {
      try {
        revokeToken(state);
        await saveState(sid, state);
      } catch {}
    }
    await attempt("removeContainerSession", () =>
      removeContainerSession(containerName, containerSessionDir(sid)),
    );
    if (errors.length === 0) await attempt("removeHostSession", () => removeHostSession(sDir));
    if (errors.length > 0) {
      failed.push(`${label} kept: ${errors.join("; ")}`);
      continue;
    }
    swept.push(label);
  }

  // Orphaned-daemon pass: running host daemon whose session dir is gone.
  // F-067-4: sids are revalidated per line inside the loop (mirroring the
  // container pass) so one malformed pgrep line cannot abort the rest of the
  // pass.
  try {
    const { stdout } = await execLayer.execFile("pgrep", [
      HOST_PGREP_LIST_FLAG,
      "session-daemon.mjs --session ",
    ]);
    for (const line of stdout.split("\n").filter(Boolean)) {
      try {
        const m = line.match(/session-daemon\.mjs --session (\S+)/);
        if (!m) continue;
        const sid = m[1];
        validateSid(sid);
        if (skipSid && sid === skipSid) continue;
        if (existsSync(sessionDir(sid))) continue;
        const pid = parseInt(line, 10);
        if (isNaN(pid)) continue;
        if (dryRun) {
          swept.push(`[dry] orphan daemon sid=${sid} pid=${pid}`);
          continue;
        }
        await killPidGracefully(pid, sid);
        swept.push(`orphan daemon sid=${sid} pid=${pid}`);
      } catch {}
    }
  } catch {}

  // Orphaned host ffmpeg: recorder process whose session dir is gone or daemon dead
  try {
    const sessRe = new RegExp(`${escapeRegExp(SESSIONS_ROOT)}/([^/\\s]+)`);
    const { stdout } = await execLayer.execFile("pgrep", [HOST_PGREP_LIST_FLAG, "ffmpeg"]);
    for (const line of stdout.split("\n").filter(Boolean)) {
      try {
        const m = line.match(sessRe);
        if (!m) continue;
        const sid = m[1];
        validateSid(sid);
        if (skipSid && sid === skipSid) continue;
        const sDir = sessionDir(sid);
        let orphaned = !existsSync(sDir);
        if (!orphaned) {
          if (await hasFreshCreatingMarker(sDir)) continue;
          const pidFile = join(sDir, "daemon.pid");
          let alive = false;
          if (existsSync(pidFile)) {
            try {
              const raw = await readFile(pidFile, "utf-8");
              const pid = parseInt(raw.trim(), 10);
              alive = !isNaN(pid) && (await isSessionDaemon(pid, sid));
            } catch {}
          }
          if (alive) continue;
          const age = await dirAgeMs(sDir);
          orphaned = age === null || age > ageMs;
        }
        if (!orphaned) continue;
        if (dryRun) {
          swept.push(`[dry] orphan ffmpeg sid=${sid}`);
          continue;
        }
        await killHostFfmpeg(sDir);
        swept.push(`orphan ffmpeg sid=${sid}`);
      } catch {}
    }
  } catch {}

  // Container-side orphan chromium: session profile without matching host state
  try {
    const chromiumProcs = await execLayer.pgrepMatch(
      containerName,
      "--user-data-dir=/config/csm-browse/sessions/",
    );
    for (const proc of chromiumProcs) {
      const m = proc.cmd.match(/--user-data-dir=\/config\/csm-browse\/sessions\/([^/]+)/);
      if (!m) continue;
      const psid = m[1];
      try {
        validateSid(psid);
      } catch {
        continue;
      }
      if (skipSid && psid === skipSid) continue;
      // Marker do-not-touch: chromium for a session still being created.
      if (await hasFreshCreatingMarker(join(SESSIONS_ROOT, psid))) continue;
      const hostStateExists = existsSync(join(SESSIONS_ROOT, psid, "state.json"));
      let containerDirExists = false;
      try {
        await execLayer.execInContainer(
          containerName,
          ["test", "-d", `/config/csm-browse/sessions/${psid}`],
          {},
          { timeout: 15000 },
        );
        containerDirExists = true;
      } catch {}
      if (hostStateExists && containerDirExists) continue;
      if (dryRun) {
        swept.push(`[dry] orphan container chromium sid=${psid}`);
        continue;
      }
      try {
        await execLayer.pkillMatch(
          containerName,
          `--user-data-dir=/config/csm-browse/sessions/${psid}/`,
        );
      } catch {}
      try {
        await execLayer.pkillMatch(
          containerName,
          `--database=/config/csm-browse/sessions/${psid}/crash`,
        );
      } catch {}
      const errors = [];
      const portMatch = proc.cmd.match(/--remote-debugging-port=(\d+)/);
      if (portMatch) {
        try {
          await killGate(parseInt(portMatch[1], 10) + 1);
        } catch (e) {
          errors.push(`killGate: ${e.message}`);
        }
      }
      try {
        await removeContainerSession(containerName, `/config/csm-browse/sessions/${psid}`);
      } catch (e) {
        errors.push(`removeContainerSession: ${e.message}`);
      }
      if (errors.length > 0) {
        failed.push(`orphan container chromium sid=${psid}: ${errors.join("; ")}`);
        continue;
      }
      swept.push(`orphan container chromium sid=${psid}`);
    }
  } catch {}

  // Stale recorder lock: running:true with no live daemon
  for (const sid of hostDirs) {
    if (skipSid && sid === skipSid) continue;
    const recPath = join(sessionDir(sid), "recorder.json");
    if (!existsSync(recPath)) continue;
    try {
      const rec = await readDurableJson(recPath);
      if (rec.running !== true) continue;
      let alive = false;
      const pidFile = join(sessionDir(sid), "daemon.pid");
      if (existsSync(pidFile)) {
        try {
          const raw = await readFile(pidFile, "utf-8");
          const pid = parseInt(raw.trim(), 10);
          alive = !isNaN(pid) && (await isSessionDaemon(pid, sid));
        } catch {}
      }
      if (alive) continue;
      if (dryRun) {
        swept.push(`[dry] stale recorder lock sid=${sid}`);
        continue;
      }
      rec.running = false;
      // F-067-14: atomic read-modify-write via temp+rename so a concurrent
      // reader never observes a torn recorder.json and the flip lands whole.
      const tmpPath = `${recPath}.tmp`;
      try {
        await secureWrite(tmpPath, JSON.stringify(rec, null, 2), { encoding: "utf-8" });
        await rename(tmpPath, recPath);
      } catch {
        try {
          await unlink(tmpPath);
        } catch {}
        continue;
      }
      swept.push(`stale recorder lock sid=${sid}`);
    } catch {}
  }

  // Orphan-gate + orphan-exec + legacy-socat pass: host-side CDP gates on
  // pool ports with no related chromium, host-side `docker exec ... socat -`
  // tunnel CLIs with no related chromium, and pre-T001 container-side
  // TCP-LISTEN socats on pool ports. A stale socat forwards its pub port to
  // the OLD session's internal port, which a NEW session may now own — so it
  // would relay to the new chromium with no token. No current session runs
  // container socats (the host gate is the only listener), so ANY pool-port
  // TCP-LISTEN socat is stale and safe to reap. These sub-passes are skipped
  // entirely while any session creation is in flight (marker do-not-touch):
  // a creating session's chromium may not yet be visible to pgrep, so its
  // gate/socat cannot be safely distinguished from an orphan.
  let anyCreating = false;
  try {
    // Re-scan the root rather than reusing the sweep-start snapshot: a session
    // dir created after that readdir must still protect its in-flight gate.
    const liveDirs = await readdir(SESSIONS_ROOT, { withFileTypes: true });
    for (const ent of liveDirs) {
      if (!ent.isDirectory()) continue;
      const sid = ent.name;
      if (skipSid && sid === skipSid) continue;
      if (await hasFreshCreatingMarker(sessionDir(sid))) {
        anyCreating = true;
        break;
      }
    }
  } catch {}

  if (!anyCreating) {
    try {
      const allGates = await execLayer.hostPgrep("cdp-gate.mjs");
      for (const gate of allGates) {
        const portMatch = gate.cmd.match(/--port\s+(\d+)/);
        if (!portMatch) continue;
        const pubPort = parseInt(portMatch[1], 10);
        if (pubPort < PORT_POOL_START + 1 || pubPort > PORT_POOL_END + 1) continue;
        const relatedChrome = await execLayer.pgrepMatch(
          containerName,
          `--remote-debugging-port=${pubPort - 1}`,
        );
        if (relatedChrome.length === 0) {
          if (dryRun) {
            swept.push(`[dry] orphan gate port=${pubPort}`);
            continue;
          }
          try {
            execLayer.killPid(gate.pid, "SIGTERM");
          } catch {}
          swept.push(`orphan gate port=${pubPort}`);
        }
      }
    } catch {}

    // Host-side orphan exec tunnels: `docker exec -i <container> socat -
    // TCP:127.0.0.1:<internal>` CLI children left behind when a gate died
    // without tearing a relay down (e.g. SIGKILL skips the 2s kill grace).
    // Live-argv-verified conservative POSITIONAL match: the command line
    // must lead with a docker binary, carry `exec`, name THIS container as
    // an exact argv token immediately followed by `socat`, and END with the
    // exact `socat - TCP:127.0.0.1:<pool internal port>` argv tail. The
    // positional guards exclude diagnostic probes whose own argv merely
    // carries the same words (e.g. `docker exec <c> pgrep -af socat - TCP:
    // …`). The bare `socat - TCP:...` container-side peers also show up in
    // host pgrep output but never match (no docker/exec tokens), and
    // neither do other containers' execs (token compare, not substring). A
    // tunnel with a live chromium on its internal port belongs to a live
    // session's connection and is left alone.
    try {
      const execTunnels = await execLayer.hostPgrep("socat - TCP:127\\.0\\.0\\.1:");
      for (const tun of execTunnels) {
        const portMatch = tun.cmd.match(/socat - TCP:127\.0\.0\.1:(\d+)(?!\d)/);
        if (!portMatch) continue;
        const internalPort = parseInt(portMatch[1], 10);
        if (internalPort < PORT_POOL_START || internalPort > PORT_POOL_END) continue;
        const tokens = tun.cmd.trim().split(/\s+/);
        if (tokens.slice(-3).join(" ") !== `socat - TCP:127.0.0.1:${internalPort}`) continue;
        if (!/^(?:\S*\/)?docker$/.test(tokens[0]) || !tokens.includes("exec")) continue;
        const containerIdx = tokens.indexOf(containerName);
        if (containerIdx === -1 || tokens[containerIdx + 1] !== "socat") continue;
        const relatedChrome = await execLayer.pgrepMatch(
          containerName,
          `--remote-debugging-port=${internalPort}`,
        );
        if (relatedChrome.length > 0) continue;
        if (dryRun) {
          swept.push(`[dry] orphan exec tunnel port=${internalPort}`);
          continue;
        }
        try {
          execLayer.killPid(tun.pid, "SIGTERM");
        } catch {}
        swept.push(`orphan exec tunnel port=${internalPort}`);
      }
    } catch {}

    try {
      const socats = await execLayer.pgrepMatch(containerName, "TCP-LISTEN:92");
      for (const socat of socats) {
        const portMatch = socat.cmd.match(/TCP-LISTEN:(\d+)/);
        if (!portMatch) continue;
        const pubPort = parseInt(portMatch[1], 10);
        if (pubPort < PORT_POOL_START + 1 || pubPort > PORT_POOL_END + 1) continue;
        if (dryRun) {
          swept.push(`[dry] orphan container socat port=${pubPort}`);
          continue;
        }
        try {
          await execLayer.pkillMatch(containerName, `TCP-LISTEN:${pubPort},`);
        } catch {}
        swept.push(`orphan container socat port=${pubPort}`);
      }
    } catch {}
  }

  return { swept, failed, skipped: hostDirs.length };
}
