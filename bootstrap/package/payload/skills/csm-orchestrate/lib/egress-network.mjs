"use strict";

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_AUTH_PREFIX, relayAuthToken } from "./egress-broker.mjs";

// T004: egress network enforcement primitives. A sandbox worker is attached only
// to an internal Docker network (`--internal`, no default route); the only peer
// on that network is the broker. The broker is DUAL-HOMED: attached to the
// internal network (worker-facing) and to a second egress network that has a
// default route, so only the broker can reach upstream. This module owns the
// network plumbing, isolation probing, and network-layer drop sourcing; it owns
// no acceptance authority.
//
// T002: a real drop source. An `--internal` network has no default route, so a
// connect() fails with ENETUNREACH before netfilter runs and a DROP rule never
// sees a packet. The worker netns therefore gets a blackhole `csm0` dummy
// device + default route, and scoped OUTPUT-only rules on `-o csm0` NFLOG (group
// 7) then DROP. The NFLOG reader (ulogd, JSON) runs in the same netns from a
// baked helper image and yields genuine per-drop facts
// (`{dest_ip, dest_port, protocol}`). Broker/DNS traffic on `eth0` is untouched.
//
// T002 least-privilege: NET_ADMIN is granted to the drop-probe helper only; the
// broker container carries no added capabilities. T007 robustness: `collectDrops`
// consumes the append-only collector log from a tracked byte offset (never a
// read+truncate), so an in-flight drop is not lost, and identical 5-tuples seen
// within `DROP_DEDUPE_WINDOW_MS` are collapsed as NFLOG redeliveries. The
// collector log intentionally grows for the life of the reader container rather
// than risk truncating a not-yet-read record; its size is bounded by the worker
// session lifetime (drops only accrue for blocked egress attempts).

const DROP_RULE_COMMENT = "CSM_EGRESS_DROP_COUNT";
const DROP_NFLOG_GROUP = 7;
const DROP_NFLOG_PREFIX = "CSMDROP-";
const DROP_LOG_PATH = "/run/csm-drops.json";
// T007: netlink may redeliver the same NFLOG record; collapse identical
// 5-tuples observed within this window. Kept short so genuinely distinct
// repeated drops are not silently merged. The window is exclusive: TCP
// retransmits land ~1s apart, so a drop exactly `DROP_DEDUPE_WINDOW_MS` after
// its predecessor must be counted rather than collapsed (N6).
const DROP_DEDUPE_WINDOW_MS = 1_000;
// Pin the base image by digest so the baked helper is reproducible. The tag is
// reused when present so the in-test build is paid at most once per host.
const DROP_PROBE_IMAGE_TAG = "csm-egress-drop-probe:alpine3.20";
const DROP_PROBE_BASE_IMAGE =
  "alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";

// T006: cross-process build serialization. Concurrent test processes that build
// the same tag must not race the Docker builder; a filesystem lock in tmpdir
// (shared by every process on the host) guards the build, and a double-checked
// tag inspection means only the first process pays the build.
const DROP_PROBE_BUILD_LOCK_STALE_MS = 600_000;
const DROP_PROBE_BUILD_LOCK_TIMEOUT_MS = 240_000;
const DROP_PROBE_BUILD_LOCK_POLL_MS = 100;

// N5: the worker-facing relay port. The generated broker relay listens here on
// the internal network and pipes each connection to the host listener; the
// worker only ever dials the broker container, never the host directly. The
// sentinel lets provision recognize a relay script without weakening the
// generic broker contract.
const RELAY_LISTEN_PORT = 18_443;
const RELAY_SENTINEL = "CSM_EGRESS_RELAY_V1";

const ULOGD_CONFIG = `[global]
logfile="/dev/null"

plugin="/usr/lib/ulogd/ulogd_inppkt_NFLOG.so"
plugin="/usr/lib/ulogd/ulogd_raw2packet_BASE.so"
plugin="/usr/lib/ulogd/ulogd_filter_IP2STR.so"
plugin="/usr/lib/ulogd/ulogd_output_JSON.so"

stack=log${DROP_NFLOG_GROUP}:NFLOG,base1:BASE,ip2str1:IP2STR,json1:JSON

[log${DROP_NFLOG_GROUP}]
group=${DROP_NFLOG_GROUP}

[json1]
sync=1
file="${DROP_LOG_PATH}"
timestamp=1
`;

const DROP_PROBE_DOCKERFILE = `FROM ${DROP_PROBE_BASE_IMAGE}
RUN apk add --no-cache iptables iproute2 ulogd ulogd-json
COPY csm-ulogd.conf /etc/csm-ulogd.conf
`;

function run(docker, args, { timeoutMs = 60_000, stdin = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(docker, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    if (timer.unref) timer.unref();
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (stdin) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// N5: generate the broker-container relay script. The broker is a dumb byte
// pipe: it accepts the worker's connection on the internal network and pipes
// every byte to the host listener. It never parses the mediation protocol and
// holds no policy or credentials, so those stay host-side. The target host is
// the host's default-bridge gateway, which the broker reaches through its
// routed (egress) NIC while the worker (internal-only, blackhole default route)
// cannot.
export function generateRelayBrokerScript({
  relayHost,
  relayPort,
  listenPort = RELAY_LISTEN_PORT,
  token = relayAuthToken(relayHost, relayPort),
} = {}) {
  if (typeof relayHost !== "string" || relayHost.length === 0)
    throw new TypeError("egress relay requires a relay host");
  if (!Number.isInteger(relayPort) || relayPort < 1 || relayPort > 65535)
    throw new TypeError("egress relay requires a valid relay port");
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535)
    throw new TypeError("egress relay requires a valid listen port");
  return [
    `/* ${RELAY_SENTINEL} */`,
    'const net=require("net");',
    `const HOST=${JSON.stringify(relayHost)},PORT=${relayPort},LISTEN=${listenPort};`,
    "net.createServer((down)=>{",
    "const up=net.connect(PORT,HOST);",
    // Authenticate to the host relay before any worker byte is piped through.
    ...(token ? [`up.write(${JSON.stringify(`${RELAY_AUTH_PREFIX}${token}\n`)});`] : []),
    "const closeDown=()=>{try{down.destroy()}catch{}};",
    "const closeUp=()=>{try{up.destroy()}catch{}};",
    'up.on("error",closeDown);',
    'down.on("error",closeUp);',
    "down.pipe(up).pipe(down);",
    '}).listen(LISTEN,"0.0.0.0");',
  ].join("\n");
}

// N5: the host-side listener must bind an address the broker can reach but the
// internal-only worker cannot. The default bridge gateway (the same address
// `host.docker.internal:host-gateway` resolves to) satisfies that: the broker
// reaches it through its routed NIC, the worker has no route to it. Discovery
// is fail-closed: a non-IPv4 result yields null and the caller must refuse.
export async function discoverHostGateway({ docker = "docker", run: runFn = run } = {}) {
  const inspected = await runFn(docker, [
    "network",
    "inspect",
    "bridge",
    "--format",
    "{{(index .IPAM.Config 0).Gateway}}",
  ]);
  const candidate = inspected.code === 0 ? inspected.stdout.trim() : "";
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(candidate) ? candidate : null;
}

// T006: deterministic lock path for an image tag so independent processes agree
// on the same lock. Exported so the concurrency and stale-lock tests can
// observe and age the lock directly.
export function dropProbeBuildLockPath({
  imageTag = DROP_PROBE_IMAGE_TAG,
  lockDir = tmpdir(),
} = {}) {
  const name = createHash("sha256").update(String(imageTag)).digest("hex").slice(0, 16);
  return join(lockDir, `csm-drop-probe-${name}.lock`);
}

// T006: a filesystem lock (`O_EXCL` create) shared across processes on the same
// host. A stale lock left by a crashed process is reclaimed after `staleMs`;
// waiting is bounded by `timeoutMs` so a wedged holder fails closed rather than
// hanging a test suite forever.
async function acquireBuildLock(lockPath, { timeoutMs, staleMs, pollMs }) {
  const startedAt = Date.now();
  for (;;) {
    let fd = null;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs > staleMs;
      } catch {
        continue;
      }
      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch {
          // another waiter reaped it first; retry the create
        }
        continue;
      }
      if (Date.now() - startedAt > timeoutMs)
        throw new Error(`drop-probe image build lock timed out after ${timeoutMs}ms`, {
          cause: error,
        });
      await delay(pollMs);
      continue;
    }
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } catch {
      // the pid breadcrumb is advisory; the lock itself is the fd
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // already reaped
      }
    };
  }
}

// Parse the packet counter for the `CSM_EGRESS_DROP` logging rule from
// `iptables -vnxL OUTPUT` output (column 1 is the packet count). Returns 0 when
// the rule is absent, so a missing collector degrades to "no drops observed"
// rather than throwing.
export function parseDropCount(iptablesOutput) {
  for (const line of String(iptablesOutput ?? "").split("\n")) {
    if (!line.includes("CSM_EGRESS_DROP_COUNT")) continue;
    const columns = line.trim().split(/\s+/);
    const packets = Number(columns[0]);
    if (Number.isFinite(packets)) return packets;
  }
  return 0;
}

// Parse ulogd's JSON output (one NFLOG record per line) into per-drop facts.
// Only records carrying the CSM drop prefix and a destination IP are kept, so a
// shared collector cannot inject unrelated NFLOG traffic into the audit.
export function parseDropRecords(jsonlOutput) {
  const drops = [];
  for (const line of String(jsonlOutput ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (row === null || typeof row !== "object") continue;
    const prefix = row["oob.prefix"];
    if (prefix !== undefined && !String(prefix).startsWith(DROP_NFLOG_PREFIX)) continue;
    const destIp = row.dest_ip;
    if (typeof destIp !== "string" || destIp.length === 0) continue;
    const destPort = Number.isInteger(row.dest_port) ? row.dest_port : null;
    const protocol = Number.isInteger(row["ip.protocol"]) ? row["ip.protocol"] : null;
    const srcIp = typeof row.src_ip === "string" && row.src_ip.length > 0 ? row.src_ip : null;
    const srcPort = Number.isInteger(row.src_port) ? row.src_port : null;
    drops.push({
      dest_ip: destIp,
      dest_port: destPort,
      protocol,
      src_ip: srcIp,
      src_port: srcPort,
      prefix: prefix ?? null,
      timestamp: typeof row.timestamp === "string" ? row.timestamp : null,
    });
  }
  return drops;
}

// T007: byte offset just past the last newline-terminated record. The reader
// advances its consume offset only by complete records, so a record whose write
// is split across two reads is re-read (never truncated away) on the next
// collect.
export function completeRecordBytes(text) {
  const newline = String(text ?? "").lastIndexOf("\n");
  return newline === -1 ? 0 : Buffer.byteLength(text.slice(0, newline + 1), "utf8");
}

function parseDropTimestamp(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function dropFiveTuple(drop) {
  return [drop.src_ip, drop.src_port, drop.dest_ip, drop.dest_port, drop.protocol].join("|");
}

// T007: collapse NFLOG redeliveries of the same packet. Two drops are the same
// event when their 5-tuple matches and their ulogd timestamps fall strictly
// within `windowMs` (an exclusive window, so a TCP retransmit at the ~1s
// boundary is kept as distinct). Records with an unparseable timestamp are
// always kept (fail-open on counting: never undercount an ambiguous drop). An
// optional `seen` Map can be supplied to dedupe across successive collect
// batches; it holds only timestamped keys and is safe to reuse.
export function dedupeDrops(drops, { windowMs = DROP_DEDUPE_WINDOW_MS, seen = new Map() } = {}) {
  const kept = [];
  for (const drop of drops) {
    const at = parseDropTimestamp(drop.timestamp);
    const key = dropFiveTuple(drop);
    const previous = at === null ? undefined : seen.get(key);
    if (previous !== undefined && Math.abs(at - previous) < windowMs) continue;
    if (at !== null) seen.set(key, at);
    kept.push(drop);
  }
  return kept;
}

function pruneDedupeKeys(seen, windowMs) {
  let latest = null;
  for (const at of seen.values()) if (latest === null || at > latest) latest = at;
  if (latest === null) return;
  // Mirror the exclusive dedupe window: entries at or beyond `windowMs` can no
  // longer collapse an incoming record, so they are safe to drop.
  for (const [key, at] of seen) if (latest - at >= windowMs) seen.delete(key);
}

export function createEgressNetworkEnforcer({ docker = "docker", run: runFn = run } = {}) {
  const provisionedByNetwork = new Map();
  const dropReaders = new Map();
  function tracking(network) {
    for (const [internal, entry] of provisionedByNetwork)
      if (internal === network || entry.egressNetwork === network) return entry;
    return null;
  }
  async function provision({
    brokerName = `csm-broker-${randomUUID()}`,
    brokerImage = "node:22-bookworm-slim",
    brokerScript,
    internalNetwork = `csm-internal-${randomUUID()}`,
    egressNetwork = `csm-egress-${randomUUID()}`,
  } = {}) {
    if (typeof brokerScript !== "string" || brokerScript.length < 1)
      throw new TypeError("egress broker script is required");
    const createdInternal = await runFn(docker, [
      "network",
      "create",
      "--internal",
      internalNetwork,
    ]);
    if (createdInternal.code !== 0)
      throw new Error(createdInternal.stderr || "internal network create failed");
    const createdEgress = await runFn(docker, ["network", "create", egressNetwork]);
    if (createdEgress.code !== 0) {
      await runFn(docker, ["network", "rm", internalNetwork]);
      throw new Error(createdEgress.stderr || "egress network create failed");
    }
    // T002: the broker only runs a userspace listener and is dual-homed with
    // `docker network connect`; it needs no Linux capabilities. NET_ADMIN is
    // reserved for the drop-probe helper (which writes iptables rules in the
    // worker netns), so the broker runs least-privilege here.
    const broker = await runFn(docker, [
      "run",
      "-d",
      "--name",
      brokerName,
      "--network",
      internalNetwork,
      brokerImage,
      "node",
      "-e",
      brokerScript,
    ]);
    if (broker.code !== 0) {
      await runFn(docker, ["network", "rm", internalNetwork]);
      await runFn(docker, ["network", "rm", egressNetwork]);
      throw new Error(broker.stderr || "egress broker start failed");
    }
    // Dual-home the broker: a second NIC on the egress network gives only the
    // broker an upstream route, so the worker stays internal-only.
    const homed = await runFn(docker, ["network", "connect", egressNetwork, brokerName]);
    if (homed.code !== 0) {
      await runFn(docker, ["rm", "-f", brokerName]);
      await runFn(docker, ["network", "rm", internalNetwork]);
      await runFn(docker, ["network", "rm", egressNetwork]);
      throw new Error(homed.stderr || "broker upstream attach failed");
    }
    const entry = { brokerName, internalNetwork, egressNetwork };
    provisionedByNetwork.set(internalNetwork, entry);
    return {
      network: internalNetwork,
      internalNetwork,
      egressNetwork,
      brokerId: broker.stdout.trim(),
      brokerName,
    };
  }

  async function attachWorker({ network, workerId }) {
    const attached = await runFn(docker, ["network", "connect", network, workerId]);
    if (attached.code !== 0) {
      // Fail-closed cleanup: a failed attach must not leak the network/broker.
      const tracked = tracking(network);
      await teardown({
        network: tracked?.internalNetwork ?? network,
        egressNetwork: tracked?.egressNetwork ?? null,
        brokerName: tracked?.brokerName ?? null,
      });
      throw new Error(attached.stderr || "worker attach failed");
    }
    return { network, workerId };
  }

  async function probe({ workerId, script, timeoutMs = 15_000 }) {
    const result = await runFn(docker, ["exec", workerId, "node", "-e", script], { timeoutMs });
    return { code: result.code, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  }

  // Build (or reuse) the baked drop-probe image. Joining a worker netns has no
  // network, so iptables/ulogd must already be present in the image; the base is
  // pinned by digest for reproducibility.
  //
  // T006: the build is pre-serialized across processes. Concurrent suites that
  // target the same tag contend on one filesystem lock; the winner builds once
  // and every waiter re-inspects the tag under the lock, so the builder is never
  // raced and no process duplicates the build.
  async function ensureDropProbeImage({
    imageTag = DROP_PROBE_IMAGE_TAG,
    baseImage = DROP_PROBE_BASE_IMAGE,
    timeoutMs = 180_000,
    lockDir = tmpdir(),
    lockTimeoutMs = DROP_PROBE_BUILD_LOCK_TIMEOUT_MS,
    lockStaleMs = DROP_PROBE_BUILD_LOCK_STALE_MS,
    lockPollMs = DROP_PROBE_BUILD_LOCK_POLL_MS,
  } = {}) {
    const present = await runFn(docker, ["image", "inspect", imageTag], { timeoutMs: 30_000 });
    if (present.code === 0) return { image: imageTag, built: false };
    const lockPath = dropProbeBuildLockPath({ imageTag, lockDir });
    const release = await acquireBuildLock(lockPath, {
      timeoutMs: lockTimeoutMs,
      staleMs: lockStaleMs,
      pollMs: lockPollMs,
    });
    try {
      // Double-checked: another process may have built the tag while we waited.
      const recheck = await runFn(docker, ["image", "inspect", imageTag], { timeoutMs: 30_000 });
      if (recheck.code === 0) return { image: imageTag, built: false };
      const context = mkdtempSync(join(tmpdir(), "csm-drop-probe-"));
      try {
        writeFileSync(
          join(context, "Dockerfile"),
          DROP_PROBE_DOCKERFILE.replace(DROP_PROBE_BASE_IMAGE, baseImage),
        );
        writeFileSync(join(context, "csm-ulogd.conf"), ULOGD_CONFIG);
        const built = await runFn(docker, ["build", "-t", imageTag, context], { timeoutMs });
        if (built.code !== 0)
          throw new Error(
            `drop-probe image build failed: ${(built.stderr || built.stdout).trim() || "unknown error"}`,
          );
        return { image: imageTag, built: true };
      } finally {
        rmSync(context, { recursive: true, force: true });
      }
    } finally {
      release();
    }
  }

  async function readerRunning(readerName) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const inspected = await runFn(docker, ["inspect", "-f", "{{.State.Running}}", readerName]);
      if (inspected.code === 0 && inspected.stdout.trim() === "true") return true;
      if (inspected.code !== 0) return false;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }

  // Network-layer drop sourcing. A baked helper joins the worker's netns and
  // installs a blackhole route plus OUTPUT-only rules scoped to `-o csm0`, so
  // broker/DNS traffic on `eth0` is never seen by this rule. The NFLOG rule
  // (group 7) runs BEFORE the DROP rule. The function returns once `ulogd` runs
  // in the reader, which is after the route and both rules are set up. `ulogd`
  // binds the NFLOG group while it starts, so a drop in the first moments after
  // that can still be missed.
  // Requires NET_ADMIN on the helper only (never --privileged).
  async function provisionDropLogging({
    workerId,
    imageTag = DROP_PROBE_IMAGE_TAG,
    baseImage = DROP_PROBE_BASE_IMAGE,
    timeoutMs = 60_000,
    readyTimeoutMs = 15_000,
  } = {}) {
    if (typeof workerId !== "string" || workerId.length < 1)
      throw new TypeError("drop logging requires a workerId");
    const { image } = await ensureDropProbeImage({ imageTag, baseImage });
    const readerName = `csm-drop-reader-${randomUUID()}`;
    const setup = [
      "set -e",
      "ip link add csm0 type dummy 2>/dev/null || true",
      "ip link set csm0 up",
      "ip route replace default dev csm0",
      `iptables -C OUTPUT -o csm0 -m comment --comment ${DROP_RULE_COMMENT} -j NFLOG --nflog-group ${DROP_NFLOG_GROUP} --nflog-prefix ${DROP_NFLOG_PREFIX} 2>/dev/null || iptables -A OUTPUT -o csm0 -m comment --comment ${DROP_RULE_COMMENT} -j NFLOG --nflog-group ${DROP_NFLOG_GROUP} --nflog-prefix ${DROP_NFLOG_PREFIX}`,
      `iptables -C OUTPUT -o csm0 -m comment --comment ${DROP_RULE_COMMENT} -j DROP 2>/dev/null || iptables -A OUTPUT -o csm0 -m comment --comment ${DROP_RULE_COMMENT} -j DROP`,
      "exec ulogd -c /etc/csm-ulogd.conf -v",
    ].join("; ");
    const started = await runFn(
      docker,
      [
        "run",
        "-d",
        "--name",
        readerName,
        "--net",
        `container:${workerId}`,
        "--cap-add",
        "NET_ADMIN",
        "--security-opt",
        "no-new-privileges",
        image,
        "sh",
        "-c",
        setup,
      ],
      { timeoutMs },
    );
    if (started.code !== 0)
      throw new Error(started.stderr.trim() || "drop-logging reader start failed");
    dropReaders.set(workerId, {
      readerName,
      image,
      offset: 0,
      recent: new Map(),
    });
    const discardReader = async (failure) => {
      const logs = await runFn(docker, ["logs", readerName], { timeoutMs: 15_000 });
      dropReaders.delete(workerId);
      await runFn(docker, ["rm", "-f", readerName], { timeoutMs: 15_000 });
      throw new Error(
        `drop-probe reader ${failure}: ${(logs.stderr || logs.stdout).trim() || "unknown error"}`,
      );
    };
    // A running container may still be in its setup shell. `ulogd` is exec'ed
    // only after each setup command succeeded under `set -e`.
    const readyBy = Date.now() + readyTimeoutMs;
    for (;;) {
      if (!(await readerRunning(readerName))) await discardReader("exited");
      const ulogd = await runFn(docker, ["exec", readerName, "pidof", "ulogd"], {
        timeoutMs: Math.max(1_000, readyBy - Date.now()),
      });
      if (ulogd.code === 0) break;
      if (Date.now() >= readyBy) await discardReader("not ready");
      await delay(200);
    }
    return { workerId, readerName, capture: { degraded: false } };
  }

  async function collectDropsOnce({ workerId, windowMs = DROP_DEDUPE_WINDOW_MS } = {}) {
    const reader = dropReaders.get(workerId);
    if (!reader)
      return {
        workerId,
        count: 0,
        drops: [],
        degraded: true,
        reason: "drop-capture-not-provisioned",
      };
    const running = await runFn(docker, ["inspect", "-f", "{{.State.Running}}", reader.readerName]);
    if (running.code !== 0 || running.stdout.trim() !== "true")
      return {
        workerId,
        count: 0,
        drops: [],
        degraded: true,
        reason: "drop-probe-reader-not-running",
      };
    // T007: lossless drain. The collector log is append-only and is never
    // truncated; consume from the last complete-record offset to EOF. Bytes
    // appended while we read simply remain for the next collect instead of
    // being discarded by a read/truncate race, and a record split across the
    // read boundary is re-read whole next time.
    const offset = reader.offset ?? 0;
    const read = await runFn(
      docker,
      ["exec", reader.readerName, "sh", "-c", `tail -c +${offset + 1} ${DROP_LOG_PATH}`],
      { timeoutMs: 30_000 },
    );
    if (read.code !== 0)
      return {
        workerId,
        count: 0,
        drops: [],
        degraded: true,
        reason: read.stderr.trim() || "drop-log-unreadable",
      };
    reader.offset = offset + completeRecordBytes(read.stdout);
    pruneDedupeKeys(reader.recent, windowMs);
    const drops = dedupeDrops(parseDropRecords(read.stdout), {
      windowMs,
      seen: reader.recent,
    });
    return { workerId, count: drops.length, drops, degraded: false, reason: null };
  }
  // Serialize drains: overlapping collectDrops calls must not both advance the
  // same byte offset (which would double-count or skip a record).
  let collectTail = Promise.resolve();
  function collectDrops(options = {}) {
    const next = collectTail.then(
      () => collectDropsOnce(options),
      () => collectDropsOnce(options),
    );
    collectTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function removeDropLogging({ workerId } = {}) {
    const reader = dropReaders.get(workerId);
    if (!reader) return { workerId, removed: false };
    dropReaders.delete(workerId);
    await runFn(docker, ["rm", "-f", reader.readerName], { timeoutMs: 30_000 });
    return { workerId, removed: true };
  }

  // A reader belongs to a teardown when its worker sat on one of the networks
  // being removed, or is gone. Other invocations share this enforcer, so their
  // live readers must survive. An unclear daemon answer keeps the reader.
  async function readerIsStale(workerId, networks) {
    const inspected = await runFn(docker, [
      "inspect",
      "-f",
      "{{.State.Running}} {{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}",
      workerId,
    ]);
    if (inspected.code !== 0) return /no such/i.test(inspected.stderr);
    const [running, ...attached] = inspected.stdout.trim().split(/\s+/);
    return running !== "true" || attached.some((name) => networks.includes(name));
  }

  async function teardown({
    network = null,
    egressNetwork = null,
    brokerId = null,
    brokerName = null,
  } = {}) {
    // Safety net: a drop reader shares the worker netns and keeps it alive after
    // the worker is removed, so it must be reaped even if the caller forgot
    // removeDropLogging. This never touches broker/DNS state. A teardown that
    // names nothing is a full shutdown and reaps every reader.
    const networks = [network, egressNetwork].filter(Boolean);
    const everything = networks.length === 0 && !brokerId && !brokerName;
    for (const [workerId, reader] of dropReaders) {
      if (!everything && !(await readerIsStale(workerId, networks))) continue;
      dropReaders.delete(workerId);
      await runFn(docker, ["rm", "-f", reader.readerName], { timeoutMs: 30_000 });
    }
    if (brokerId || brokerName)
      await runFn(docker, ["rm", "-f", brokerId || brokerName], { timeoutMs: 30_000 });
    if (network) {
      await runFn(docker, ["network", "rm", network], { timeoutMs: 30_000 });
      provisionedByNetwork.delete(network);
    }
    if (egressNetwork) await runFn(docker, ["network", "rm", egressNetwork], { timeoutMs: 30_000 });
  }

  return Object.freeze({
    provision,
    attachWorker,
    probe,
    ensureDropProbeImage,
    provisionDropLogging,
    collectDrops,
    removeDropLogging,
    teardown,
  });
}

export {
  DROP_PROBE_IMAGE_TAG,
  DROP_PROBE_BASE_IMAGE,
  DROP_LOG_PATH,
  DROP_DEDUPE_WINDOW_MS,
  RELAY_LISTEN_PORT,
  RELAY_SENTINEL,
  run as runDockerCommand,
};
