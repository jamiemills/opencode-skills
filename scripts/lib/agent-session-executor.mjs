"use strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync, spawn as defaultSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { digest, parseJson } from "../../lib/schema-runtime/index.mjs";
import { scrubChildEnv } from "../../csm-orchestrate/lib/env-scrub.mjs";
import { trackWorker } from "../../csm-orchestrate/lib/thin-worker-adapter.mjs";

// Agent-session executor for instruction-led csm-build dispatch (P3a).
//
// This module is the `execute` callback for
// `createCsmBuildHandoff({ skill: "csm-build", execute })`. Its execute()
// returns either the exact blocked agent-session-required short form (when the
// CSM_AGENT_SESSION_EXEC environment gate is not `1`) or, when enabled, spawns
// a real agent CLI inside an isolated worktree that runs the csm-build
// SKILL.md lifecycle and writes a typed child-output.json back. The full-form
// completed result is reconstructed from the request identity + schema digests
// (never trusted from the child) so `createCsmBuildHandoff.execute()` full
// identity/schema-digest validation passes (csm-build-handoff.mjs:87-153).

const EXEC_ENV = "CSM_AGENT_SESSION_EXEC";
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 1000;
// How long a child may keep running after its output file is complete, and how
// long to wait for a killed child to be reaped.
const DEFAULT_EXIT_GRACE_MS = 30_000;
const REAP_TIMEOUT_MS = 5000;
const MAX_SLUG_LENGTH = 60;
// Hard cap on internal auto-resumes (T007): a timeout can be retried at most
// this many times before the result is returned as a resumable failure. The
// loop is OFF unless `autoResume` is explicitly enabled, so a default run is
// byte-identical to the pre-T007 single-attempt behavior.
const DEFAULT_MAX_RESUME_ATTEMPTS = 2;
const MAX_CHILD_BYTES = 64 * 1024;
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WT_SESSION = path.join(MODULE_DIR, "..", "wt-session.mjs");
const DEFAULT_SKILL_MD = path.join(MODULE_DIR, "..", "..", "csm-build", "SKILL.md");
const DEFAULT_WT_BASE = path.join(os.homedir(), "csm-wt");
const IDENTITY_FIELDS = ["invocationId", "parentRunId", "childRunId", "phaseId", "edgeId", "skill"];

const agentSessionRequiredMessage = (skill) =>
  `${skill} requires an agent session running its SKILL.md lifecycle. Direct function dispatch is not available for instruction-led skills.`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function identityOf(request) {
  return {
    invocationId: request.invocationId,
    parentRunId: request.parentRunId,
    childRunId: request.childRunId,
    phaseId: request.phaseId,
    edgeId: request.edgeId,
    skill: request.skill,
  };
}

function identityDigest(identity) {
  return digest(identity);
}

function shortResult(request, status, failure, { effects = [], artifacts = [] } = {}) {
  return {
    schema: request.outputSchema,
    skill: request.skill,
    attempt: request.attempt,
    status,
    effects,
    artifacts,
    receipt: null,
    failure,
  };
}

function blockedResult(request) {
  return shortResult(request, "blocked", {
    class: "policy",
    code: "agent-session-required",
    message: agentSessionRequiredMessage(request.skill),
  });
}

function failedResult(request, failure) {
  return shortResult(request, "failed", failure);
}

function assertOptions(name, condition, detail) {
  if (!condition) throw new TypeError(`agent-session executor ${name} ${detail}`);
}

function normalizeOptions(options = {}) {
  const {
    agentCli,
    spawn = defaultSpawn,
    env = {},
    worktreeRoot = null,
    wtSessionScript = DEFAULT_WT_SESSION,
    skillMdPath = DEFAULT_SKILL_MD,
    evidenceDir = null,
    repoRoot = null,
    parentDir = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    exitGraceMs = DEFAULT_EXIT_GRACE_MS,
    autoResume = false,
    resumeGuard = null,
    maxResumeAttempts = DEFAULT_MAX_RESUME_ATTEMPTS,
    trace = null,
  } = options;
  if (agentCli !== undefined && agentCli !== null)
    assertOptions(
      "agentCli",
      typeof agentCli === "string" && agentCli.length > 0,
      "must be a non-empty executable path/command when provided",
    );
  assertOptions("spawn", typeof spawn === "function", "must be a spawn function");
  assertOptions(
    "env",
    env !== null && typeof env === "object" && !Array.isArray(env),
    "must be an object",
  );
  for (const [name, value] of [
    ["worktreeRoot", worktreeRoot],
    ["wtSessionScript", wtSessionScript],
    ["skillMdPath", skillMdPath],
    ["evidenceDir", evidenceDir],
    ["repoRoot", repoRoot],
    ["parentDir", parentDir],
  ])
    if (value !== null && value !== undefined)
      assertOptions(
        name,
        typeof value === "string" && value.length > 0,
        "must be a non-empty path",
      );
  assertOptions(
    "timeoutMs",
    Number.isFinite(timeoutMs) && timeoutMs > 0,
    "must be a positive number of milliseconds",
  );
  assertOptions(
    "pollIntervalMs",
    Number.isFinite(pollIntervalMs) && pollIntervalMs > 0,
    "must be a positive number of milliseconds",
  );
  assertOptions(
    "exitGraceMs",
    Number.isFinite(exitGraceMs) && exitGraceMs >= 0,
    "must be a non-negative number of milliseconds",
  );
  assertOptions("autoResume", typeof autoResume === "boolean", "must be a boolean");
  assertOptions(
    "resumeGuard",
    resumeGuard === null || resumeGuard === undefined || typeof resumeGuard === "function",
    "must be a function when provided",
  );
  assertOptions(
    "maxResumeAttempts",
    Number.isInteger(maxResumeAttempts) && maxResumeAttempts >= 1,
    "must be a positive integer",
  );
  assertOptions(
    "trace",
    trace === null || trace === undefined || typeof trace === "function",
    "must be a function when provided",
  );
  return Object.freeze({
    agentCli: agentCli ?? null,
    spawn,
    env: { ...env },
    worktreeRoot: worktreeRoot ? path.resolve(worktreeRoot) : null,
    wtSessionScript: path.resolve(wtSessionScript),
    skillMdPath: path.resolve(skillMdPath),
    evidenceDir: evidenceDir ? path.resolve(evidenceDir) : null,
    repoRoot: repoRoot ? path.resolve(repoRoot) : null,
    parentDir: parentDir ? path.resolve(parentDir) : null,
    timeoutMs,
    pollIntervalMs,
    exitGraceMs,
    autoResume,
    resumeGuard: resumeGuard ?? null,
    maxResumeAttempts,
    trace: trace ?? null,
  });
}

// T018: the tier-1 child inherits the host environment; scrubChildEnv removes
// credential-shaped keys so a compromised worker cannot read deployment secrets.
// Explicit config.env values are merged after the scrub and remain the caller's
// choice.
export { scrubChildEnv };

export function isGitWorktree(dir) {
  if (typeof dir !== "string" || dir.length === 0) return false;
  let dirStat;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  const marker = path.join(dir, ".git");
  let markerStat;
  try {
    markerStat = fs.lstatSync(marker);
  } catch {
    return false;
  }
  if (markerStat.isSymbolicLink()) return false;
  return markerStat.isFile() || markerStat.isDirectory();
}

export function killTree(child, signal) {
  if (!child || typeof child.pid !== "number") return;
  try {
    process.kill(-child.pid, signal);
    return;
  } catch {
    // Not a process-group leader (or platform without negative-pid kill):
    // fall back to killing the direct child.
  }
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

function gitTopLevel(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
    }).trim();
  } catch {
    return path.join(MODULE_DIR, "..", "..");
  }
}

function deriveSlug(request) {
  const { input } = request;
  const goalSlug = input && typeof input === "object" ? input.goalSlug : undefined;
  const prompt = input && typeof input === "object" ? input.prompt : undefined;
  const raw =
    (typeof goalSlug === "string" && goalSlug.trim() !== "" ? goalSlug : undefined) ??
    (typeof prompt === "string" && prompt.trim() !== "" ? prompt : undefined) ??
    request.childRunId ??
    "csm-build";
  const slug = raw
    .toString()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") return "csm-build-session";
  if (slug.length <= MAX_SLUG_LENGTH) return slug;
  // A bare prefix would give different goals the same worktree.
  const suffix = digest(slug).slice(-8);
  return `${slug.slice(0, MAX_SLUG_LENGTH - suffix.length - 1)}-${suffix}`;
}

function runToCompletion(spawnFn, file, args, options, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    let child;
    const output = { stdout: "", stderr: "" };
    const capture = (stream, name) => {
      stream?.on("data", (chunk) => {
        output[name] = (output[name] + String(chunk)).slice(-MAX_CHILD_BYTES);
      });
    };
    try {
      child = spawnFn(file, args, {
        ...options,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      killTree(child, "SIGKILL");
    }, timeoutMs);
    capture(child.stdout, "stdout");
    capture(child.stderr, "stderr");
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

function launch(spawnFn, file, args, cwd, env) {
  const child = spawnFn(file, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => {
    output.stdout = (output.stdout + String(chunk)).slice(-MAX_CHILD_BYTES);
  });
  child.stderr?.on("data", (chunk) => {
    output.stderr = (output.stderr + String(chunk)).slice(-MAX_CHILD_BYTES);
  });
  return { child, output };
}

function isCompleteJson(file) {
  try {
    parseJson(fs.readFileSync(file, "utf8"));
    return true;
  } catch {
    return false;
  }
}

function processGroupAlive(child) {
  if (typeof child.pid !== "number") return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A parent that is killed outright can pass nothing on, and the session's timeout
// dies with it. This process leads its own group, holds a pipe from the parent
// and kills the session's group when the pipe closes. An agent CLI cannot be
// asked to watch for this itself, as the thin worker does.
const WATCHDOG_SOURCE = `process.stdin.resume();process.stdin.on("end",()=>{try{process.kill(-Number(process.argv[1]),"SIGKILL")}catch{}});`;

function watchSession(child) {
  if (typeof child.pid !== "number") return () => {};
  const watchdog = defaultSpawn(process.execPath, ["-e", WATCHDOG_SOURCE, String(child.pid)], {
    env: scrubChildEnv(process.env),
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  watchdog.on("error", () => {});
  watchdog.stdin?.on("error", () => {});
  watchdog.unref();
  // Killed, not closed: closing the pipe is what tells it to act.
  return () => watchdog.kill("SIGKILL");
}

// Waits for the session to finish: a complete output file from a child that has
// exited (or outlived the exit grace). The child's process group is killed and
// the child reaped before this returns, so nothing keeps writing to the worktree.
async function waitForSessionOutput({
  child,
  outputPath,
  timeoutMs,
  pollIntervalMs,
  exitGraceMs,
  signal,
}) {
  let spawnError = null;
  let exited = false;
  let exitCode = null;
  let notifyExited;
  const exitedPromise = new Promise((resolve) => {
    notifyExited = resolve;
  });
  const onExit = (code) => {
    if (exited) return;
    exited = true;
    exitCode = code;
    notifyExited();
  };
  child.on("error", (error) => {
    spawnError = error;
  });
  // "exit" rather than only "close": a descendant holding the pipes open must
  // not hide that the agent itself has finished.
  child.on("exit", onExit);
  child.on("close", onExit);
  const untrack = trackWorker(() => killTree(child, "SIGKILL"));
  const unwatch = watchSession(child);
  const deadline = Date.now() + timeoutMs;
  let completeSince = null;
  const pause = () => {
    const now = Date.now();
    const graceEnd = completeSince === null ? deadline : completeSince + exitGraceMs;
    return sleep(Math.max(1, Math.min(pollIntervalMs, deadline - now, graceEnd - now)));
  };
  const wait = async () => {
    while (Date.now() < deadline) {
      if (signal?.aborted) return { status: "aborted" };
      if (spawnError) return { status: "spawn-error", error: spawnError };
      const written = fs.existsSync(outputPath);
      const complete = written && isCompleteJson(outputPath);
      if (complete) {
        completeSince ??= Date.now();
        if (exited || Date.now() - completeSince >= exitGraceMs) return { status: "found" };
      }
      if (exited) {
        // Nothing left that could finish the file: report what is there.
        if (written && !processGroupAlive(child)) return { status: "found" };
        if (!written && exitCode !== 0) return { status: "exit-failure", code: exitCode };
        // A clean exit that wrote nothing yet gets plain cadence polling from
        // here (no exit-wakeup race, which would busy-spin once resolved).
        await pause();
        continue;
      }
      await Promise.race([pause(), exitedPromise]);
    }
    return isCompleteJson(outputPath) ? { status: "found" } : { status: "timeout" };
  };
  try {
    return await wait();
  } finally {
    killTree(child, "SIGKILL");
    unwatch();
    untrack();
    if (!exited && !spawnError && typeof child.pid === "number")
      await Promise.race([exitedPromise, sleep(REAP_TIMEOUT_MS)]);
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
  }
}

function gitValue(cwd, args) {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];
  try {
    return execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function commonGitDir(cwd) {
  const dir = gitValue(cwd, ["rev-parse", "--git-common-dir"]);
  return dir === null ? null : fs.realpathSync(path.resolve(cwd, dir));
}

function assertOwnedWorktree(worktree, repoRoot, branch) {
  const own = commonGitDir(worktree);
  if (own === null || own !== commonGitDir(repoRoot))
    throw new Error(`existing ${worktree} is not a worktree of ${repoRoot}`);
  if (gitValue(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]) !== branch)
    throw new Error(`existing ${worktree} is not on branch ${branch}`);
}

async function ensureWorktree(config, request) {
  const explicit = config.worktreeRoot;
  let worktree;
  let slug;
  let parentDir;
  if (explicit) {
    worktree = explicit;
    slug = path.basename(explicit);
    parentDir = path.dirname(explicit);
  } else {
    slug = deriveSlug(request);
    parentDir = config.parentDir ?? DEFAULT_WT_BASE;
    worktree = path.join(parentDir, slug);
  }
  const repoRoot = () => config.repoRoot ?? gitTopLevel(process.cwd());
  if (isGitWorktree(worktree)) {
    // An explicit worktreeRoot is the caller's choice; a derived path must not
    // silently adopt whatever happens to be there.
    if (!explicit) assertOwnedWorktree(worktree, repoRoot(), `wt/${slug}`);
    return worktree;
  }
  const root = repoRoot();
  const env = { ...scrubChildEnv(process.env), ...config.env };
  const outcome = await runToCompletion(
    config.spawn,
    process.execPath,
    [config.wtSessionScript, "create", slug, "--root", root, "--dir", parentDir, "--no-setup"],
    { cwd: root, env },
  );
  if (outcome.code !== 0)
    throw new Error(
      `wt-session create failed (exit ${outcome.code}): ${outcome.output.stderr.trim() || outcome.output.stdout.trim()}`,
    );
  if (!isGitWorktree(worktree)) throw new Error(`wt-session create did not produce ${worktree}`);
  return worktree;
}

function plansDir(worktree) {
  return path.join(worktree, ".agents", "plans");
}

async function copyPlanArtifact(config, request, worktree) {
  const input = request.input && typeof request.input === "object" ? request.input : {};
  const artifactPath = typeof input.artifactPath === "string" ? input.artifactPath : null;
  await mkdir(plansDir(worktree), { recursive: true });
  if (artifactPath) {
    const source = path.resolve(artifactPath);
    let sourceStat;
    try {
      sourceStat = fs.lstatSync(source);
    } catch {
      throw new Error("plan artifact path does not exist");
    }
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile())
      throw new Error("plan artifact must be a regular file, not a symlink or directory");
    const base = path.basename(source);
    const safeBase = base === "." || base === ".." || base === "" ? "plan.json" : base;
    const target = path.join(plansDir(worktree), safeBase);
    await copyFile(source, target);
    return target;
  }
  if (input && Object.keys(input).length > 0) {
    const target = path.join(plansDir(worktree), "session-input.json");
    await writeFile(target, `${JSON.stringify(input, null, 2)}\n`);
    return target;
  }
  return null;
}

async function readSkillReference(config, worktree) {
  try {
    return await readFile(config.skillMdPath, "utf8");
  } catch {
    return `Load and follow ${path.join(worktree, "csm-build", "SKILL.md")} inside this worktree.`;
  }
}

function buildPrompt({
  planPath,
  envelopePath,
  evidenceDir,
  childOutputPath,
  attempt,
  skillReference,
}) {
  const planLine = planPath ? `Plan file (implement this saved CSM plan): ${planPath}` : "";
  return [
    "CSM AGENT SESSION — orchestrator-dispatched csm-build execution.",
    "",
    "You are running inside an isolated git worktree. Work ONLY inside this",
    "worktree; never read from or write to the main checkout you were launched from.",
    planLine,
    "",
    "Activate the csm-build skill on that plan exactly per its `Activation Boundary`",
    "section (reference below) and follow its full SKILL.md lifecycle (RECOVER ->",
    "VALIDATE -> SELECT -> DISPATCH -> INTEGRATE -> VERIFY -> REVIEW -> COMPLETE,",
    "journaling every state transition) until the plan is finished or genuinely",
    "blocked. Update the plan and persist progress inside this worktree.",
    "",
    `Identity envelope (read the handoff identity + schema digests verbatim): ${envelopePath}`,
    `Evidence dir (write all skill evidence here): ${evidenceDir}`,
    `Child output (write this exact file when finished): ${childOutputPath}`,
    `Attempt: ${attempt}`,
    "",
    "When the plan lifecycle is finished, write the child output file as one JSON",
    "document with this exact shape:",
    "",
    "```json",
    "{",
    '  "schema": "csm-build-output/1",',
    '  "skill": "csm-build",',
    `  "attempt": ${attempt},`,
    '  "status": "completed",',
    '  "requestIdentity": { "invocationId": "<from envelope>", "parentRunId": "<from envelope>",',
    '    "childRunId": "<from envelope>", "phaseId": "<from envelope>",',
    '    "edgeId": "<from envelope>", "skill": "csm-build", "digest": "<optional: recomputed>" },',
    '  "inputSchemaDigest": "<verbatim from envelope>",',
    '  "outputSchemaDigest": "<verbatim from envelope>",',
    '  "output": { "state": { "control": { "currentState": "COMPLETE" } },',
    '    "summary": "describe what was implemented and verified" },',
    '  "outputDigest": "<optional: recomputed by the orchestrator>"',
    "}",
    "```",
    "",
    "Requirements for the child output file:",
    "- Echo the envelope identity fields (invocationId/parentRunId/childRunId/phaseId/",
    "  edgeId/skill) inside `requestIdentity`, and inputSchemaDigest/outputSchemaDigest",
    "  at the top level, VERBATIM from the envelope at the path above. These are mandatory.",
    "- `attempt` must equal the attempt value listed above.",
    '- Set `status` to "completed". Put the durable build output under `output`.',
    "- `requestIdentity.digest` and `outputDigest` may be omitted (the orchestrator",
    "  recomputes and validates them).",
    "- Also write it to the path given by the CSM_AGENT_SESSION_CHILD_OUTPUT",
    "  environment variable, which equals the child output path above.",
    "",
    "--- csm-build SKILL.md reference ---",
    skillReference,
  ].join("\n");
}

function validateChildResult(request, child) {
  const identity = identityOf(request);
  if (!child || typeof child !== "object" || Array.isArray(child))
    return "child output is not an object";
  // Identity may be echoed under requestIdentity (the prompted shape) or at the
  // top level; every value given must match and each field must appear once.
  for (const field of IDENTITY_FIELDS) {
    const claims = [child[field], child.requestIdentity?.[field]].filter(
      (value) => value !== undefined,
    );
    if (claims.length === 0 || claims.some((value) => value !== identity[field]))
      return `child output ${field} does not match the handoff identity`;
  }
  if (child.inputSchemaDigest !== request.inputSchemaDigest)
    return "child output inputSchemaDigest does not match the handoff";
  if (child.outputSchemaDigest !== request.outputSchemaDigest)
    return "child output outputSchemaDigest does not match the handoff";
  if (child.attempt !== request.attempt)
    return `child output attempt ${child.attempt} does not match ${request.attempt}`;
  if (child.status !== "completed") return `child output status is ${child.status}, not completed`;
  return null;
}

function completedResult(request, child) {
  const identity = identityOf(request);
  return {
    schema: request.outputSchema,
    skill: request.skill,
    attempt: request.attempt,
    status: "completed",
    requestIdentity: { ...identity, digest: identityDigest(identity) },
    inputSchemaDigest: request.inputSchemaDigest,
    outputSchemaDigest: request.outputSchemaDigest,
    output: child.output ?? null,
    outputDigest: digest(child.output ?? null),
    effects:
      Array.isArray(child.effects) && child.effects.length > 0
        ? child.effects
        : ["workspace-write"],
    artifacts: Array.isArray(child.artifacts) ? child.artifacts : [],
  };
}

// Moves an earlier output out of the way and keeps it as evidence.
async function setAside(file) {
  try {
    await rename(file, `${file}.stale-${Date.now()}-${randomUUID()}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function runAgentSession(config, request, layout) {
  // Nothing written before this attempt may stand in for its outcome.
  await setAside(layout.childOutputPath);
  await setAside(layout.durableOutputPath);
  const { child, output } = launch(
    config.spawn,
    config.agentCli,
    ["run", "--prompt-file", layout.promptPath],
    layout.worktree,
    {
      ...scrubChildEnv(process.env),
      ...config.env,
      CSM_AGENT_SESSION_ENVELOPE: layout.envelopePath,
      CSM_AGENT_SESSION_EVIDENCE_DIR: layout.evidenceDir,
      CSM_AGENT_SESSION_CHILD_OUTPUT: layout.childOutputPath,
      CSM_AGENT_SESSION_ATTEMPT: String(request.attempt ?? ""),
    },
  );
  const outcome = await waitForSessionOutput({
    child,
    outputPath: layout.childOutputPath,
    timeoutMs: config.timeoutMs,
    pollIntervalMs: config.pollIntervalMs,
    exitGraceMs: config.exitGraceMs,
    signal: request.signal,
  });
  if (outcome.status === "aborted")
    return shortResult(request, "failed", {
      class: "timeout",
      code: "cancelled",
      message: "execution cancelled",
    });
  if (outcome.status === "spawn-error")
    return failedResult(request, {
      class: "runtime",
      code: "agent-session-spawn-failed",
      message: `${config.agentCli} failed to start: ${outcome.error.message}`,
    });
  if (outcome.status === "exit-failure")
    return failedResult(request, {
      class: "runtime",
      code: "agent-session-exited",
      message:
        `${config.agentCli} exited (${outcome.code}) without writing child-output.json: ${output.stderr.trim() || output.stdout.trim()}`.slice(
          0,
          2000,
        ),
    });
  if (outcome.status === "timeout")
    return failedResult(request, {
      class: "timeout",
      code: "agent-session-timeout",
      message:
        `${request.skill} agent session did not produce child-output.json within ${config.timeoutMs}ms: ${output.stderr.trim() || output.stdout.trim()}`.slice(
          0,
          2000,
        ),
    });
  let childResult;
  try {
    const text = await readFile(layout.childOutputPath, "utf8");
    await rename(layout.childOutputPath, layout.durableOutputPath);
    childResult = parseJson(text);
  } catch (error) {
    return failedResult(request, {
      class: "runtime",
      code: "agent-session-child-invalid",
      message: `child-output.json is not valid JSON: ${error.message}`,
    });
  }
  const problem = validateChildResult(request, childResult);
  if (problem !== null)
    return failedResult(request, {
      class: "runtime",
      code: "agent-session-child-invalid",
      message: problem,
    });
  return completedResult(request, childResult);
}

// T007: a supplied guard predicate decides whether a timed-out session still
// has work remaining. It is only consulted on a timeout, is defensive against
// its own errors (a throwing guard fails closed as not-resumable), and returns
// undefined when no guard was supplied so the result stays exactly as before.
function evaluateResumable(config, request, resumeCount) {
  if (typeof config.resumeGuard !== "function") return undefined;
  try {
    return Boolean(config.resumeGuard({ request, attempt: request.attempt, resumeCount }));
  } catch {
    return false;
  }
}

function emitTrace(config, request, event) {
  if (typeof config.trace !== "function") return;
  try {
    config.trace({
      actor: "agent-session-executor",
      action: event.action,
      target: request.childRunId ?? request.skill,
      skill: request.skill,
      attempt: request.attempt,
      resumeCount: event.resumeCount,
      resumable: event.resumable,
    });
  } catch {
    // A trace sink must never break execution.
  }
}

// T007 resume layer. With no guard supplied it is a pure pass-through (the
// timeout result is returned unchanged, byte-identical to pre-T007). With a
// guard, a timeout result gains a boolean `resumable`; the internal auto-resume
// loop only runs when `autoResume` is explicitly enabled and is hard-capped at
// `maxResumeAttempts`, emitting one trace per attempt.
async function runSessionWithResume(config, request, layout) {
  let resumeCount = 0;
  for (;;) {
    emitTrace(config, request, { action: "agent-session-attempt", resumeCount });
    const result = await runAgentSession(config, request, layout);
    const timedOut = result.status === "failed" && result.failure?.code === "agent-session-timeout";
    if (!timedOut) return result;
    const resumable = evaluateResumable(config, request, resumeCount);
    if (resumable === undefined) return result;
    if (resumable && config.autoResume && resumeCount < config.maxResumeAttempts) {
      resumeCount += 1;
      emitTrace(config, request, {
        action: "agent-session-resume",
        resumeCount,
        resumable: true,
      });
      continue;
    }
    emitTrace(config, request, {
      action: "agent-session-terminal",
      resumeCount,
      resumable,
    });
    return { ...result, resumable };
  }
}

async function execute(config, request) {
  if (process.env[EXEC_ENV] !== "1") return blockedResult(request);
  if (!config.agentCli)
    return failedResult(request, {
      class: "policy",
      code: "agent-session-not-configured",
      message: "an agent CLI is required to run an agent session (agentCli option)",
    });
  let worktree;
  let planPath;
  try {
    worktree = await ensureWorktree(config, request);
    planPath = await copyPlanArtifact(config, request, worktree);
  } catch (error) {
    return failedResult(request, {
      class: "runtime",
      code: "agent-session-worktree-failed",
      message: error.message,
    });
  }
  const evidenceDir =
    config.evidenceDir ?? path.join(worktree, ".agents", "evidence", request.childRunId);
  const layout = {
    worktree,
    evidenceDir,
    envelopePath: path.join(evidenceDir, "handoff-envelope.json"),
    // Unique per session, so a writer left over from an earlier one is ignored.
    // The output is then kept at the durable child-output.json path.
    childOutputPath: path.join(evidenceDir, `child-output.${randomUUID()}.json`),
    durableOutputPath: path.join(evidenceDir, "child-output.json"),
    promptPath: path.join(evidenceDir, "session-prompt.md"),
  };
  try {
    await mkdir(evidenceDir, { recursive: true });
    const identity = identityOf(request);
    const envelope = {
      ...identity,
      inputSchema: request.inputSchema,
      inputSchemaDigest: request.inputSchemaDigest,
      outputSchema: request.outputSchema,
      outputSchemaDigest: request.outputSchemaDigest,
      evidenceDir,
    };
    await writeFile(layout.envelopePath, `${JSON.stringify(envelope, null, 2)}\n`);
    const skillReference = await readSkillReference(config, worktree);
    const promptText = buildPrompt({
      planPath,
      envelopePath: layout.envelopePath,
      evidenceDir,
      childOutputPath: layout.childOutputPath,
      attempt: request.attempt,
      skillReference,
    });
    await writeFile(layout.promptPath, promptText, { mode: 0o600 });
    await chmod(layout.promptPath, 0o600);
  } catch (error) {
    return failedResult(request, {
      class: "runtime",
      code: "agent-session-prepare-failed",
      message: error.message,
    });
  }
  return runSessionWithResume(config, request, layout);
}

export function createCsmBuildAgentSessionExecutor(options = {}) {
  const config = normalizeOptions(options);
  return Object.freeze({
    execute: async (request) => execute(config, request),
  });
}

export {
  identityOf as agentSessionRequestIdentity,
  identityDigest as agentSessionRequestIdentityDigest,
};
