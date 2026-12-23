"use strict";

import { digest } from "../../../lib/schema-runtime/index.mjs";
import { assertSchema } from "./contracts.mjs";

const RUN_ID = /^run-[a-z0-9][a-z0-9-]{1,127}$/;
const PHASE_ID = /^phase-[a-z0-9][a-z0-9-]{1,127}$/;
const EDGE_ID = /^edge-[a-z0-9][a-z0-9-]{1,127}$/;
const CURSOR_ID = /^cursor-[a-z0-9][a-z0-9-]{1,127}$/;
const READ_ONLY = new Set(["read-only"]);
const TERMINAL_CHILD_CLASSES = new Set(["child", "policy", "evaluator"]);
const RETRYABLE_FAILURES = new Set(["transport", "timeout", "incomplete"]);
const cursorWriteQueues = new WeakMap();
const CURSOR_QUEUE_KEY = Symbol("csm-cursor-queue-key");

// Bind a node cursor to the revision and fencing token its owner last saw, so
// the store's CAS and fence checks apply to every write of the run loop. A
// store without cursor metadata has neither check and is returned unchanged.
export async function claimCursorOwnership(cursorId, store) {
  if (typeof store?.getCursorMeta !== "function") return { store, ownership: null };
  const meta = await store.getCursorMeta(cursorId);
  const ownership = {
    revision: meta?.revision ?? 0,
    fencingToken: meta?.fencingToken ?? null,
  };
  const fenced = {
    [CURSOR_QUEUE_KEY]: store,
    async saveCursor(cursor) {
      const saved = await store.saveCursor(cursor, {
        expectedRevision: ownership.revision,
        ...(ownership.fencingToken === null ? {} : { fencingToken: ownership.fencingToken }),
      });
      if (saved !== false) ownership.revision += 1;
      return saved;
    },
  };
  return { store: fenced, ownership };
}

export function projectChildStatus(childReceipts = []) {
  if (!childReceipts.length) return "not-started";
  if (childReceipts.some((item) => item.status === "failed")) return "failed";
  if (childReceipts.some((item) => item.status === "blocked" || item.status === "incomplete"))
    return "blocked";
  if (childReceipts.some((item) => item.status === "running")) return "running";
  return "completed";
}

const fail = (message) => {
  throw new TypeError(`invalid recovery contract: ${message}`);
};

function assertIdentity(cursor) {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) fail("cursor is required");
  for (const [name, value, pattern] of [
    ["cursorId", cursor.cursorId, CURSOR_ID],
    ["runId", cursor.runId, RUN_ID],
    ["phaseId", cursor.phaseId, PHASE_ID],
  ])
    if (!pattern.test(value ?? "")) fail(`${name} is not canonical`);
  if (cursor.edgeId !== undefined && !EDGE_ID.test(cursor.edgeId)) fail("edgeId is not canonical");
  if (cursor.childRunId !== undefined && !RUN_ID.test(cursor.childRunId))
    fail("childRunId is not canonical");
}

export function createParentCursor({
  cursorId,
  runId,
  phaseId,
  edgeId = null,
  routeNodeId = null,
  childRunId = null,
  routeState = "not-selected",
  checkpointState = "none",
  attempt = 0,
  idempotencyKey,
  childReceiptIds = [],
  sideEffects = [],
  materialFingerprint = null,
  terminalBlocker = null,
  approvalBinding = null,
  terminalIntent = null,
  updatedAt = new Date().toISOString(),
} = {}) {
  const cursor = {
    schema: "csm-orchestrate-cursor/2",
    cursorId,
    runId,
    phaseId,
    ...(edgeId ? { edgeId } : {}),
    ...(routeNodeId ? { routeNodeId } : {}),
    ...(childRunId ? { childRunId } : {}),
    routeState,
    checkpointState,
    attempt,
    idempotencyKey,
    childReceiptIds: [...new Set(childReceiptIds)],
    ...(sideEffects.length ? { sideEffects: [...new Set(sideEffects)] } : {}),
    ...(materialFingerprint ? { materialFingerprint } : {}),
    ...(terminalBlocker ? { terminalBlocker } : {}),
    ...(approvalBinding ? { approvalBinding } : {}),
    ...(terminalIntent ? { terminalIntent } : {}),
    updatedAt,
  };
  assertIdentity(cursor);
  if (!Number.isInteger(attempt) || attempt < 0) fail("attempt must be non-negative");
  if (!idempotencyKey) fail("idempotencyKey is required");
  return Object.freeze(cursor);
}

export async function persistCursor(cursor, store, options = {}) {
  assertIdentity(cursor);
  await assertSchema(cursor.schema, cursor);
  if (!store || typeof store.saveCursor !== "function")
    throw new TypeError("durable cursor store is required; memory is not durable");
  // A fenced per-node view shares the write queue of the store it wraps.
  const queueKey = store[CURSOR_QUEUE_KEY] ?? store;
  const previous = cursorWriteQueues.get(queueKey) ?? Promise.resolve();
  const snapshot = structuredClone(cursor);
  const write = previous.then(() => store.saveCursor(snapshot, options));
  cursorWriteQueues.set(
    queueKey,
    write.catch(() => {}),
  );
  const saved = await write;
  if (saved === false) throw new Error("durable cursor store rejected checkpoint");
  return cursor;
}

export async function loadCursor(cursorId, store, expected = {}) {
  if (!store || typeof store.loadCursor !== "function")
    throw new TypeError("durable cursor store is required; memory is not durable");
  const cursor = await store.loadCursor(cursorId);
  if (!cursor) return null;
  assertIdentity(cursor);
  await assertSchema(cursor.schema, cursor);
  if (
    cursor.cursorId !== cursorId ||
    (expected.runId && cursor.runId !== expected.runId) ||
    (expected.phaseId && cursor.phaseId !== expected.phaseId) ||
    (expected.routeNodeId && cursor.routeNodeId !== expected.routeNodeId) ||
    (expected.edgeId && cursor.edgeId !== expected.edgeId)
  )
    fail("loaded cursor does not match requested lookup");
  return cursor;
}

export async function persistProgress(progress, store, options = {}) {
  if (!store || typeof store.saveProgress !== "function")
    throw new TypeError("durable progress store is required; memory is not durable");
  const saved = await store.saveProgress(progress, options);
  if (saved === false) throw new Error("durable progress store rejected snapshot");
  return progress;
}

export async function loadProgress(progressId, store) {
  if (!store || typeof store.loadProgress !== "function")
    throw new TypeError("durable progress store is required; memory is not durable");
  return store.loadProgress(progressId);
}

export async function persistTerminalReceipt(receipt, store) {
  if (!store || typeof store.saveTerminalReceipt !== "function")
    throw new TypeError("durable terminal receipt store is required");
  const durable = {
    schema: receipt.schema,
    receiptId: receipt.receiptId,
    runId: receipt.runId,
    phaseId: receipt.phaseId,
    childReceipts: [...(receipt.childReceipts ?? [])],
    approval: receipt.approval,
    statuses: receipt.statuses,
    outcome: receipt.outcome,
    idempotencyKey: receipt.idempotencyKey,
    ...(receipt.extensions ? { extensions: receipt.extensions } : {}),
  };
  await assertSchema(
    durable.schema === "csm-orchestrate-receipt/1"
      ? "csm-orchestrate-receipt/1"
      : "csm-orchestrate-receipt/2",
    durable,
  );
  const saved = await store.saveTerminalReceipt(durable);
  if (saved === false) throw new Error("durable terminal receipt store rejected receipt");
  return receipt;
}

export async function loadTerminalReceipt(receiptId, store) {
  if (!store || typeof store.loadTerminalReceipt !== "function")
    throw new TypeError("durable terminal receipt store is required");
  const receipt = await store.loadTerminalReceipt(receiptId);
  if (!receipt) return null;
  await assertSchema(receipt.schema ?? "csm-orchestrate-receipt/1", receipt);
  if (receipt.receiptId !== receiptId)
    fail("loaded terminal receipt does not match requested lookup");
  return receipt;
}

export function classifyResume({
  cursor,
  phase,
  child,
  terminalRecords = [],
  artifacts = [],
  approval,
  now = new Date(),
} = {}) {
  assertIdentity(cursor);
  if (cursor.terminalBlocker) return { action: "blocked", reason: "terminal-child-blocker" };
  if (approval && new Date(approval.expiresAt).getTime() <= new Date(now).getTime())
    return { action: "blocked", reason: "approval-expired" };
  if (phase?.dependencies?.includes(cursor.phaseId))
    return { action: "blocked", reason: "route-cycle" };
  if (child?.status === "blocked" && TERMINAL_CHILD_CLASSES.has(child.failure?.class ?? "child"))
    return { action: "blocked", reason: "terminal-child-blocker" };
  const terminal = terminalRecords.filter(
    (record) => record?.childRunId === cursor.childRunId || record?.runId === cursor.childRunId,
  );
  if (terminal.length > 1) return { action: "blocked", reason: "ambiguous-terminal-child" };
  if (terminal[0]?.status === "completed")
    return { action: "reconcile", reason: "durable-terminal-child" };
  if (terminal[0] && ["failed", "blocked", "incomplete"].includes(terminal[0].status))
    return { action: "blocked", reason: "durable-terminal-child" };
  // The orchestrator stamps this only when it knows the host was never called,
  // so there is no side effect to reconcile.
  if (cursor.terminalIntent?.state === "not-dispatched")
    return { action: "restart", reason: "never-dispatched" };
  if (cursor.routeState === "complete")
    return { action: "blocked", reason: "completed-cursor-without-terminal-record" };
  if (
    ["validated", "saved"].includes(cursor.checkpointState) &&
    (cursor.sideEffects ?? child?.sideEffects ?? []).some((effect) => !READ_ONLY.has(effect)) &&
    terminal.length === 0
  )
    return { action: "blocked", reason: "ambiguous-side-effecting-checkpoint" };
  if (artifacts.some((artifact) => ["stale", "contradicted", "missing"].includes(artifact.status)))
    return { action: "replay", reason: "stale-or-lost-evidence" };
  if (child?.status === "completed") return { action: "reconcile", reason: "child-completed" };
  return {
    action:
      cursor.checkpointState === "validated" || cursor.checkpointState === "saved"
        ? "resume"
        : "restart",
    reason:
      cursor.checkpointState === "validated" || cursor.checkpointState === "saved"
        ? "validated-checkpoint"
        : "no-validated-checkpoint",
  };
}

export function retryDecision({
  failure,
  attempt = 0,
  maxAttempts = 2,
  retryability = "never",
  idempotencyMode = "forbidden",
  sideEffects = [],
} = {}) {
  if (
    !Number.isInteger(attempt) ||
    attempt < 0 ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 0
  )
    fail("retry bounds are invalid");
  if (attempt >= maxAttempts)
    return { action: "stop", reason: "retry-budget-exhausted", nextAttempt: attempt };
  if (!failure || !RETRYABLE_FAILURES.has(failure.class))
    return { action: "stop", reason: "non-retryable-failure", nextAttempt: attempt };
  if (failure.code === "reconciliation-required")
    return { action: "stop", reason: "reconciliation-required", nextAttempt: attempt };
  if (retryability === "never")
    return { action: "stop", reason: "route-forbids-retry", nextAttempt: attempt };
  if (sideEffects.some((effect) => !READ_ONLY.has(effect)) && idempotencyMode === "forbidden")
    return { action: "stop", reason: "non-idempotent-side-effect", nextAttempt: attempt };
  if (
    sideEffects.some((effect) => !READ_ONLY.has(effect)) &&
    !["natural", "required"].includes(idempotencyMode)
  )
    return { action: "stop", reason: "missing-idempotency", nextAttempt: attempt };
  return { action: "retry", reason: "bounded-retry", nextAttempt: attempt + 1 };
}

export function detectDuplicate({
  idempotencyKey,
  records = [],
  artifactId,
  digest: expectedDigest,
} = {}) {
  const matches = records.filter(
    (record) =>
      (idempotencyKey && record.idempotencyKey === idempotencyKey) ||
      (artifactId && record.artifactId === artifactId),
  );
  if (matches.length === 0) return { duplicate: false };
  const conflict =
    expectedDigest && matches.some((record) => record.digest && record.digest !== expectedDigest);
  return {
    duplicate: true,
    conflict,
    existing: matches[0],
    reason: conflict ? "conflicting-result" : "duplicate-result",
  };
}

export function reconcileSideEffects({ expected = [], observed = [], idempotencyKey } = {}) {
  const expectedSet = new Set(expected);
  const observedSet = new Set(observed.map((effect) => effect.effect ?? effect));
  const missing = [...expectedSet].filter((effect) => !observedSet.has(effect));
  const duplicates = observed
    .map((effect) => effect.effect ?? effect)
    .filter((effect, index, list) => list.indexOf(effect) !== index);
  return {
    status: duplicates.length ? "blocked" : missing.length ? "incomplete" : "reconciled",
    idempotencyKey,
    missing: [...new Set(missing)],
    duplicates: [...new Set(duplicates)],
    observed: [...observedSet],
  };
}

export function classifyConcurrency(nodes = []) {
  if (!Array.isArray(nodes)) fail("route nodes are required");
  const independent =
    nodes.length > 0 &&
    nodes.every(
      (node) =>
        (node.parallelism ??
          (node.parallelGroup === "read-only" ? "independent-read-only" : "serial")) ===
          "independent-read-only" &&
        (node.sideEffects ?? []).every((effect) => READ_ONLY.has(effect)) &&
        (node.dependencies ?? []).length === 0,
    );
  return {
    mode: independent ? "parallel-independent-read-only" : "serial",
    nodeIds: nodes.map((node) => node.nodeId),
  };
}

export function selectParallelBatch(nodes = [], { maxParallelism = 4, capabilities = null } = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) fail("route nodes are required");
  if (!Number.isInteger(maxParallelism) || maxParallelism < 1)
    fail("maxParallelism must be a positive integer");
  const { mode } = classifyConcurrency(nodes);
  if (mode !== "parallel-independent-read-only") return nodes.slice(0, 1);
  const skillBounds = new Map();
  for (const entry of capabilities?.skills ?? []) {
    const bound = entry?.bounds?.maxConcurrency;
    if (Number.isInteger(bound) && bound >= 1) skillBounds.set(entry.skill, bound);
  }
  const perSkill = new Map();
  const batch = [];
  for (const node of nodes) {
    if (batch.length >= maxParallelism) break;
    const bound = skillBounds.get(node.skill) ?? maxParallelism;
    const used = perSkill.get(node.skill) ?? 0;
    if (used >= bound) continue;
    perSkill.set(node.skill, used + 1);
    batch.push(node);
  }
  return batch;
}

export function replayRoute(nodes = [], { evidence = new Set(), completed = new Set() } = {}) {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) return "route-cycle";
    if (visited.has(id)) return null;
    const node = byId.get(id);
    if (!node) return "lost-route-node";
    visiting.add(id);
    for (const dependency of node.dependencies ?? []) {
      const result = visit(dependency);
      if (result) return result;
    }
    visiting.delete(id);
    visited.add(id);
    return null;
  };
  for (const node of nodes) {
    const issue = visit(node.nodeId);
    if (issue) return { status: "blocked", reason: issue };
    if (
      completed.has(node.nodeId) &&
      (node.sideEffects ?? []).some((effect) => !READ_ONLY.has(effect))
    )
      return { status: "blocked", reason: "duplicate-side-effect", nodeId: node.nodeId };
    for (const required of node.evidence ?? [])
      if (!evidence.has(required.kind ?? required))
        return { status: "incomplete", reason: "lost-evidence", nodeId: node.nodeId };
  }
  return { status: "replayable", order: [...visited] };
}

export function autonomyGate({
  host,
  permissions,
  approvals,
  idempotency,
  route,
  evaluation,
} = {}) {
  const missing = [];
  for (const [name, value] of Object.entries({
    host,
    permissions,
    approvals,
    idempotency,
    route,
    evaluation,
  })) {
    if (!value || (typeof value === "object" && Object.keys(value).length === 0))
      missing.push(name);
  }
  return { enabled: missing.length === 0, missing };
}

const SECRET_KEY =
  /token|secret|passw(?:or)?d|passphrase|(?:^|[_-])pass$|credential|authorization|cookie|api[-_]?key|private[-_]?key|^auth$/i;
// The start of a password assignment inside a string: `password=`, `DB_PASS=`,
// or a JSON pair such as `"passphrase":`. "bypass", "compass" and "passed" do
// not match. Every repetition is bounded, so matching stays linear.
const ASSIGNMENT = String.raw`(?:passw(?:or)?d|passphrase|(?<![A-Za-z])pass|[_-]pwd)(?:(?:\\{0,16}["'])?\s{0,8}=|\\{0,16}["']\s{0,8}:)\s{0,8}`;
// The same names before `:=` or `=>`.
const OPERATOR_ASSIGNMENT = String.raw`(?:passw(?:or)?d|passphrase|(?<![A-Za-z])pass|[_-]pwd)(?:\\{0,16}["'])?\s{0,8}:?=>?\s{0,8}`;
// Forms that also reach a console: `password: value` with no quote round the
// name, `api_key: value` or `api_key=value`, and a credential flag with its
// value. A bare `pass:` is left alone, as prose uses it.
const COLON = String.raw`[^\S\r\n]{0,8}:[^\S\r\n]{0,8}`;
const PASSWORD_COLON = String.raw`(?:passw(?:or)?d|passphrase|_(?:pass|pwd))${COLON}`;
const API_KEY = String.raw`api[-_]?key(?:\\{0,16}["'])?`;
const API_KEY_COLON = `${API_KEY}${COLON}`;
const API_KEY_EQUALS = String.raw`${API_KEY}[^\S\r\n]{0,8}:?=>?[^\S\r\n]{0,8}`;
// `--token`, `--db-password`, `--client-secret` and the like. `--token-file`,
// `--secretary` and a flag followed by another flag do not match.
const flagNamed = (names) =>
  String.raw`(?<![A-Za-z0-9-])--(?:[A-Za-z0-9]{1,32}[-_]){0,4}(?:${names})(?:[^\S\r\n]{0,8}:?=>?[^\S\r\n]{0,8}|[^\S\r\n]{1,8}(?!-))`;
const TOKEN_FLAG = flagNamed("token");
const CREDENTIAL_FLAG = flagNamed("passw(?:or)?d|passphrase|secret|api[-_]?key");
// One pattern for each form: inside a combined one, the value of a match can
// swallow the name of the next.
const ADDED_STARTS = [
  OPERATOR_ASSIGNMENT,
  PASSWORD_COLON,
  API_KEY_COLON,
  API_KEY_EQUALS,
  TOKEN_FLAG,
  CREDENTIAL_FLAG,
];
// The value in each way it can be written; the assignment itself is kept.
const VALUE_FORMS = [
  String.raw`")(?:\\.|[^"\\\n]){1,4096}`,
  String.raw`')[^'\n]{1,4096}`,
  String.raw`\\{1,16}["'])[^"'\\\n]{1,4096}`,
  String.raw`)[^\s"'\\&;]{1,4096}`,
];
const patternsFor = (starts) =>
  VALUE_FORMS.flatMap((value) => starts.map((start) => new RegExp(`(${start}${value}`, "gi")));
const ASSIGNED_VALUES = patternsFor([ASSIGNMENT]);
const ADDED_VALUES = patternsFor(ADDED_STARTS);
// Credential shapes that can sit inside an otherwise harmless string.
const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|rk|gsk|xai)[-_][A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<=:\/\/[^/\s:@]{1,256}:)[^/\s@]{1,512}(?=@)/g,
];
// Shapes whose first group is context to keep.
const PREFIXED_SHAPES = [
  // Also inside escaped JSON, where the quotes carry backslashes.
  /(authorization(?:\\{0,16}["'])?\s{0,8}[:=]\s{0,8}(?:\\{0,16}["'])?Basic\s{1,8})[A-Za-z0-9+/=_-]{8,}/gi,
  ...ASSIGNED_VALUES,
];

// What the decision redactor, which runs after this one, finds by the words in
// front of it. Hiding one of those words as a value must hide its token too.
const BEARER_PAIR = /()\bBearer\s+\S+/gi;
const BASIC_PAIR =
  /(authorization(?:\\{0,16}["'])?\s{0,8}[:=,]\s{0,8}(?:\\{0,16}["'])?Basic\s{1,8})[A-Za-z0-9+/=_-]{8,}/gi;

// A "value" of operator characters only, as after `api_key == other`: a marker
// on it would read as if the value had been hidden. An assignment that was
// already redacted keeps its marker.
const OPERATOR_ONLY = /^[=:<>!]+$/;

// Every prefixed shape reads the same text and the values are then hidden
// together: replacing them in turn let one match destroy the start of another,
// which left that other value in view.
function redactPrefixed(text) {
  // [start of the match, start of what is hidden, end, start of the value].
  // After `=>` the `>` is hidden with the value, as it may belong to it.
  const matchesOf = (shape) =>
    Array.from(text.matchAll(shape), (match) => {
      const value = match.index + match[1].length;
      const arrow = match[1].lastIndexOf("=>");
      const from = arrow < 0 ? value : match.index + arrow + 1;
      return [match.index, from, match.index + match[0].length, value];
    });
  const operatorOnly = ([, , end, value]) => OPERATOR_ONLY.test(text.slice(value, end));
  const spans = [
    ...PREFIXED_SHAPES.flatMap(matchesOf),
    ...ADDED_VALUES.flatMap(matchesOf).filter((match) => !operatorOnly(match)),
  ].map(([, from, to]) => [from, to]);
  // A span over the token, or over the words in front of it, takes the token.
  // One pass per scheme: its matches and the sorted spans are walked together,
  // as matches never overlap, and `reach` is the furthest end of any span that
  // starts before the match ends.
  for (const scheme of [BEARER_PAIR, BASIC_PAIR]) {
    spans.sort((a, b) => a[0] - b[0]);
    const covered = [];
    let next = 0;
    let reach = 0;
    for (const [at, from, to] of matchesOf(scheme)) {
      while (next < spans.length && spans[next][0] < to) reach = Math.max(reach, spans[next++][1]);
      if (reach > at) covered.push([from, to]);
    }
    for (const span of covered) spans.push(span);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let result = "";
  let covered = -1;
  for (const [start, end] of spans) {
    if (start > covered) result += `${text.slice(Math.max(covered, 0), start)}[REDACTED]`;
    covered = Math.max(covered, end);
  }
  return result + text.slice(Math.max(covered, 0));
}

// Known limits of redactTraceValue: each of these stays in clear inside a
// string. A value under a credential-named object key is hidden whole. A second
// redactor, redactSecretValues, hides some of these where a caller also runs it.
// - `token=`, `token:`, `secret=` and `"token":`. The token and secret names are
//   read after a `--` flag, not as assignments (a token of a known shape, such as
//   `Bearer ...`, is still hidden). Also a bare `pass:` and `pwd=`.
// - In the name-and-value forms: all of a value past its first 4,096 characters,
//   and of an unquoted value everything from the first space, `;`, `&`, quote or
//   backslash.
// - In those forms, a value with more than 8 spaces before it.
// - Run-together names such as `dbpass=`, and `passcode`, `password_1` and
//   `passwords`.
// - A URL password when the user name is empty, or when the password contains
//   `/` or is over 512 characters; when it contains `@`, the part after it.
// - A URL token with no colon (`https://<token>@host`), unless it has one of the
//   known token shapes.
export function redactTraceValue(value, key = "") {
  if (SECRET_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    const bare = SECRET_SHAPES.reduce((text, shape) => text.replace(shape, "[REDACTED]"), value);
    return redactPrefixed(bare);
  }
  if (Array.isArray(value)) return value.map((item) => redactTraceValue(item));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, redactTraceValue(item, name)]),
    );
  return value;
}

export function createTraceEvent({
  runId,
  phaseId,
  edgeId,
  event,
  cursorId,
  data = {},
  at = new Date().toISOString(),
  eventId,
} = {}) {
  if (!RUN_ID.test(runId ?? "") || !PHASE_ID.test(phaseId ?? ""))
    fail("trace correlation IDs are required");
  if (!data || typeof data !== "object" || Array.isArray(data))
    fail("trace data must be an object");
  return Object.freeze({
    schema: "csm-orchestrate-trace/1",
    eventId:
      eventId ??
      `trace-${digest({
        runId,
        phaseId,
        ...(edgeId ? { edgeId } : {}),
        ...(cursorId ? { cursorId } : {}),
        event,
        data,
        at,
      }).slice(7, 39)}`,
    at,
    correlation: {
      runId,
      phaseId,
      ...(edgeId ? { edgeId } : {}),
      ...(cursorId ? { cursorId } : {}),
    },
    event,
    data: redactTraceValue(data),
  });
}

// T008 (P6): node/run-boundary evaluator. The evaluator reads only the run's
// control state, the graph goal, and the acceptance/pending contract, then
// emits exactly one binding verdict. It never re-opens a hard failure into
// success on its own: a hard node failure always fails closed and records a
// typed resumable supersession pointer; the only continuation it can direct is
// a single bounded remainder phase, and only when policy grants that budget.
export const RUN_EVALUATOR_CONTRACT = Object.freeze({
  format: "csm-evaluator-contract/1",
  inputs: Object.freeze(["control", "goal", "acceptance", "failure"]),
  outputs: Object.freeze(["continue", "complete", "blocked", "remainder"]),
  evidence: "required with every verdict",
  binding:
    "the verdict binds the run cursor; a hard node failure cannot be superseded into VERIFIED and any remainder is bounded to one phase",
  receipt: "journaled",
});

export const DEFAULT_REMAINDER_POLICY = Object.freeze({
  maxRemainders: 1,
  eligibleFailureClasses: Object.freeze([
    "policy",
    "technical",
    "functional",
    "infrastructure",
    "evaluator",
    "missing",
    "stale",
    "contradicted",
  ]),
});

const SUPERSESSION_SCHEMA = "csm-orchestrate-supersession/1";
const REMAINDER_SCHEMA = "csm-orchestrate-remainder/1";

export function buildResumableSupersession({
  runId,
  phaseId,
  failedNodeId = null,
  failure = null,
  pendingNodes = [],
  pendingPhases = [],
  reason,
  remainderSpent = false,
  supersededBy = null,
  supersededAt = new Date().toISOString(),
} = {}) {
  if (!RUN_ID.test(runId ?? "") || !PHASE_ID.test(phaseId ?? ""))
    fail("supersession requires canonical runId and phaseId");
  if (!Array.isArray(pendingNodes) || !Array.isArray(pendingPhases))
    fail("supersession pending work must be arrays");
  const pendingNodeIds = [...new Set(pendingNodes.filter(Boolean))];
  const pendingPhaseIds = [...new Set(pendingPhases.filter(Boolean))];
  return Object.freeze({
    schema: SUPERSESSION_SCHEMA,
    supersessionId: `supersession-${digest({
      runId,
      phaseId,
      ...(failedNodeId ? { failedNodeId } : {}),
      pendingNodeIds,
      pendingPhaseIds,
    }).slice(7, 39)}`,
    runId,
    phaseId,
    ...(failedNodeId ? { failedNodeId } : {}),
    resumable: true,
    failClosed: true,
    remainderSpent: remainderSpent === true,
    reason: String(reason ?? "hard-node-failure"),
    ...(failure ? { failure } : {}),
    pendingNodes: Object.freeze(pendingNodeIds),
    pendingPhases: Object.freeze(pendingPhaseIds),
    supersededBy: supersededBy ?? {
      schema: "csm-orchestrate-receipt/2",
      runId,
      phaseId,
      entry: "resume",
    },
    supersededAt,
  });
}

export function evaluateRunRemainder({
  runId,
  phaseId,
  failedNodeId = null,
  failure = null,
  pendingNodes = [],
  pendingPhases = [],
  remaindersUsed = 0,
  remainderPolicy = {},
} = {}) {
  if (!RUN_ID.test(runId ?? "") || !PHASE_ID.test(phaseId ?? ""))
    fail("run evaluator requires canonical runId and phaseId");
  if (!Number.isInteger(remaindersUsed) || remaindersUsed < 0)
    fail("remaindersUsed must be a non-negative integer");
  const maxRemainders = Number.isInteger(remainderPolicy?.maxRemainders)
    ? remainderPolicy.maxRemainders
    : 0;
  if (maxRemainders < 0) fail("maxRemainders must be non-negative");
  const configuredClasses = remainderPolicy?.eligibleFailureClasses;
  const eligibleClasses = new Set(
    Array.isArray(configuredClasses) && configuredClasses.length
      ? configuredClasses
      : DEFAULT_REMAINDER_POLICY.eligibleFailureClasses,
  );
  const pendingNodeIds = [...new Set(pendingNodes.filter(Boolean))];
  const pendingPhaseIds = [...new Set(pendingPhases.filter(Boolean))];
  const failureClass = failure?.failure?.class ?? failure?.class ?? "infrastructure";
  const hasPending = pendingNodeIds.length > 0 || pendingPhaseIds.length > 0;
  const withinBudget = remaindersUsed < maxRemainders;
  const eligible = hasPending && withinBudget && eligibleClasses.has(failureClass);
  const supersession = buildResumableSupersession({
    runId,
    phaseId,
    failedNodeId,
    failure,
    pendingNodes: pendingNodeIds,
    pendingPhases: pendingPhaseIds,
    reason: failure?.failure?.code ?? "hard-node-failure",
    remainderSpent: remaindersUsed >= maxRemainders && remaindersUsed > 0,
  });
  if (eligible)
    return Object.freeze({
      schema: "csm-orchestrate-run-evaluation/1",
      runId,
      phaseId,
      verdict: "remainder",
      failClosed: true,
      failureClass,
      supersession,
      remainder: Object.freeze({
        schema: REMAINDER_SCHEMA,
        bounded: true,
        budget: maxRemainders - remaindersUsed,
        maxRemainders,
        remaindersUsed,
        phaseId,
        failedNodeId,
        failureClass,
        pendingNodes: Object.freeze(pendingNodeIds),
        pendingPhases: Object.freeze(pendingPhaseIds),
      }),
    });
  return Object.freeze({
    schema: "csm-orchestrate-run-evaluation/1",
    runId,
    phaseId,
    verdict: "blocked",
    failClosed: true,
    failureClass,
    reason: hasPending ? "remainder-not-directed" : "no-pending-work",
    supersession,
    remainder: null,
  });
}
