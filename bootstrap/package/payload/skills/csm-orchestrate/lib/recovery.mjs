"use strict";

import { digest } from "../../../lib/schema-runtime/index.mjs";
import { assertSchema } from "./contracts.mjs";
import { HEADER_NAME_RE, STRING_RULES, secretLiterals } from "./decision-adapter/artifact.mjs";
import { REDACTED_VALUE, SECRET_VALUE_PATTERNS, redactSecretValues } from "./telemetry.mjs";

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
  // Only the first `eyJ` at a word start in a run is tried: a later one has a
  // shorter first part and the same text after the run, so it matches only where
  // the first does, inside that match. Trying each is quadratic.
  /\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<=:\/\/[^/\s:@]{1,256}:)[^/\s@]{1,512}(?=@)/g,
];
// Shapes whose first group is context to keep.
const PREFIXED_SHAPES = [
  // Also inside escaped JSON, where the quotes carry backslashes.
  /(authorization(?:\\{0,16}["'])?\s{0,8}[:=]\s{0,8}(?:\\{0,16}["'])?Basic\s{1,8})[A-Za-z0-9+/=_-]{8,}/gi,
  ...ASSIGNED_VALUES,
];

// What the decision redactor finds by the words in front of it. Hiding one of
// those words as a value must hide its token too.
const BEARER_PAIR = /()\bBearer\s+\S+/gi;
const BASIC_PAIR =
  /(authorization(?:\\{0,16}["'])?\s{0,8}[:=,]\s{0,8}(?:\\{0,16}["'])?Basic\s{1,8})[A-Za-z0-9+/=_-]{8,}/gi;

// A "value" of operator characters only, as after `api_key == other`: a marker
// on it would read as if the value had been hidden. An assignment that was
// already redacted keeps its marker.
const OPERATOR_ONLY = /^[=:<>!]+$/;

// `matchAll` copies its pattern, which costs far more than a search that fails.
const allMatches = (text, pattern) =>
  text.search(pattern) < 0 ? [] : Array.from(text.matchAll(pattern));

// What every prefixed shape hides, all of them reading the same text: replacing
// them in turn alone let one match destroy the start of another, which left that
// other value in view.
function prefixedSpans(text) {
  // [start of the match, start of what is hidden, end, start of the value].
  // After `=>` the `>` is hidden with the value, as it may belong to it.
  const matchesOf = (shape) =>
    allMatches(text, shape).map((match) => {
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
  const merged = [];
  for (const [from, to] of spans) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

// The redaction passes that text has met on its way to a sink are replayed, and
// each is a function of a state: the text as rewritten so far, and `at`, the
// position in the first text of each of its characters (-1 for a marker's, null
// while nothing is rewritten). What a pass removes is recorded in `hidden`, by
// position in the first text. `spans` are [start, start of what is recorded,
// end, end of what is recorded if before it], in order and apart.
function rewrite({ text, at }, spans, marker, hidden) {
  if (spans.length === 0) return { text, at };
  let next = "";
  const nextAt = [];
  let done = 0;
  const keep = (end) => {
    next += text.slice(done, end);
    for (let index = done; index < end; index += 1) nextAt.push(at ? at[index] : index);
  };
  for (const [from, recorded, to, until = to] of spans) {
    keep(from);
    for (let index = recorded; index < until; index += 1) {
      const source = at ? at[index] : index;
      if (source >= 0) hidden[source] = 1;
    }
    next += marker;
    for (let index = 0; index < marker.length; index += 1) nextAt.push(-1);
    done = to;
  }
  keep(text.length);
  return { text: next, at: nextAt };
}

// `text.replace(pattern, marker)`, a first group being kept. `recordedPart` gives
// the start and end, within the replaced part, of what is recorded as hidden.
const replacing =
  (pattern, marker, recordedPart = (part) => [0, part.length]) =>
  (state, hidden) =>
    rewrite(
      state,
      allMatches(state.text, pattern).map((match) => {
        const from = match.index + (match[1]?.length ?? 0);
        const end = match.index + match[0].length;
        const [first, last] = recordedPart(state.text.slice(from, end), state.text[end]);
        return [from, from + first, end, from + last];
      }),
      marker,
      hidden,
    );

// Backslashes that escape a quote. Without them a later reading of the text ends
// a quoted value there, so the console's patterns are not let take them.
const ESCAPES = /((?<!\\)\\+(?=["']))/;

// The console's name pattern replaces the name and its separator with the value.
// Not recorded as hidden: the name and separator, a "value" of operator
// characters, and backslashes before a quote.
const consolePart = (part, following) => {
  const name = /^[A-Za-z_-]+\s*[:=]\s*/.exec(part)?.[0].length ?? 0;
  let end = part.length;
  if (following === '"' || following === "'") while (end > name && part[end - 1] === "\\") end -= 1;
  return OPERATOR_ONLY.test(part.slice(name, end)) ? [0, 0] : [name, end];
};

// redactSecretValues, leaving the backslashes that escape a quote.
export const redactLine = (line) =>
  line
    .split(ESCAPES)
    .map((piece, index) => (index % 2 === 1 ? piece : redactSecretValues(piece)))
    .join("");

const occurrences = (text, secret) => {
  const spans = [];
  for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + secret.length))
    spans.push([at, at, at + secret.length]);
  return spans;
};

// The trace rule, with every prefixed shape reading the same text.
const TRACE_RULE = [
  ...SECRET_SHAPES.map((shape) => replacing(shape, "[REDACTED]")),
  (state, hidden) =>
    rewrite(
      state,
      prefixedSpans(state.text).map(([from, to]) => [from, from, to]),
      "[REDACTED]",
      hidden,
    ),
];
// The trace rule as it was at first, the prefixed shapes replaced in turn.
const FIRST_RULE = [...SECRET_SHAPES, ...PREFIXED_SHAPES].map((shape) =>
  replacing(shape, "[REDACTED]"),
);
// redactSecretValues (telemetry.mjs).
const CONSOLE_RULE = SECRET_VALUE_PATTERNS.map((pattern) =>
  replacing(pattern, REDACTED_VALUE, consolePart),
);
// The console line's control characters become spaces; nothing is hidden by it.
const flatten = (state) =>
  rewrite(
    state,
    Array.from(state.text.matchAll(/[\p{Cc}\u2028\u2029]+/gu), (match) => {
      const end = match.index + match[0].length;
      return [match.index, end, end];
    }),
    " ",
    null,
  );
const ANY_SHAPE = [
  ...SECRET_SHAPES,
  ...PREFIXED_SHAPES,
  ...ADDED_VALUES,
  ...SECRET_VALUE_PATTERNS,
  BEARER_PAIR,
  BASIC_PAIR,
  ...STRING_RULES.map(([pattern]) => pattern),
];
// Text is redacted once by the run loop, and a failure's message a second time.
const RUN_LOOP_ROUNDS = 3;

// Marks in `hidden` what these ways to a sink remove from `text`: the first rule
// and the decision redactor; the console line; and, up to RUN_LOOP_ROUNDS times
// over the run loop's text, a trace record, the decision wire and the console
// line. Each rule runs on what the one before it left.
function markHidden(text, secrets, hidden) {
  const run = (state, passes) => passes.reduce((now, pass) => pass(now, hidden), state);
  // The decision redactor's string rules (artifact.mjs).
  const decision = [
    ...secrets.map(
      ({ name, text: secret }) =>
        (state) =>
          rewrite(state, occurrences(state.text, secret), `[REDACTED:${name}]`, hidden),
    ),
    ...STRING_RULES.map(([pattern, marker]) => replacing(pattern, marker.replace("$1", ""))),
  ];
  const console = [flatten, ...TRACE_RULE, ...CONSOLE_RULE];
  const raw = { text, at: null };
  const first = run(raw, FIRST_RULE);
  run(first, [...decision, ...FIRST_RULE, ...decision]);
  run(first, CONSOLE_RULE);
  run(raw, [flatten, ...FIRST_RULE, ...CONSOLE_RULE]);
  run(raw, console);
  let state = raw;
  for (let round = 0; round < RUN_LOOP_ROUNDS; round += 1) {
    // A trace record, then the decision wire.
    const traced = run(state, TRACE_RULE);
    run(traced, [...decision, ...TRACE_RULE, ...decision]);
    // The run loop's text, then the console line.
    const next = run(traced, CONSOLE_RULE);
    run(next, console);
    if (next.text === state.text) return;
    state = next;
  }
}

// The console turns control characters into spaces.
const flattened = (text) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
// A secret as it may be found: as it is, and as a console line leaves it.
const secretForms = (secrets) => new Set(secrets.flatMap(({ text }) => [text, flattened(text)]));
// What a redactor leaves where it removed text.
const MARKER = /\[(?:REDACTED(?::[^\]\n]{0,256})?|redacted)\]/g;
const SHORTEST_PIECE = 4;

// A function that gives the length of the longest start of `word` that a text no
// longer than `word` ends with (Knuth-Morris-Pratt, linear in the text).
function startAtEndOf(word) {
  const borders = [0];
  const step = (length, character) => {
    while (length > 0 && word[length] !== character) length = borders[length - 1];
    return word[length] === character ? length + 1 : 0;
  };
  for (let index = 1; index < word.length; index += 1)
    borders.push(step(borders.at(-1), word[index]));
  return (text) => {
    let length = 0;
    for (let index = 0; index < text.length; index += 1) length = step(length, text[index]);
    return length;
  };
}

const reversed = (text) => text.split("").toReversed().join("");

// Marks in `hidden` the pieces of a secret, of SHORTEST_PIECE characters or
// more, that lie beside a marker in `text`: its start before one, its end after
// one, a middle between two. A redaction that did not know the secret can leave
// it so.
function markPieces(text, secrets, hidden) {
  const markers = allMatches(text, MARKER);
  if (markers.length === 0) return;
  // [start, end, after a marker, before a marker] of the text between them.
  const segments = [];
  let start = 0;
  for (const marker of markers) {
    segments.push([start, marker.index, start > 0, true]);
    start = marker.index + marker[0].length;
  }
  segments.push([start, text.length, true, false]);
  for (const form of secretForms(secrets)) {
    if (form.length < SHORTEST_PIECE) continue;
    const startBefore = startAtEndOf(form);
    const endAfter = startAtEndOf(reversed(form));
    for (const [from, to, after, before] of segments) {
      if (to - from < SHORTEST_PIECE) continue;
      if (before) {
        const length = startBefore(text.slice(Math.max(from, to - form.length), to));
        if (length >= SHORTEST_PIECE) hidden.fill(1, to - length, to);
      }
      if (after) {
        const length = endAfter(reversed(text.slice(from, Math.min(to, from + form.length))));
        if (length >= SHORTEST_PIECE) hidden.fill(1, from, from + length);
      }
      if (after && before && to - from <= form.length && form.includes(text.slice(from, to)))
        hidden.fill(1, from, to);
    }
  }
}

// Replaces in `text` what markHidden and markPieces mark, and each occurrence of
// each form of a secret.
function redactText(text, secrets) {
  const known = [...secretForms(secrets)].filter((form) => text.includes(form));
  const flat = flattened(text);
  const matches = (shape) => text.search(shape) >= 0 || (flat !== text && flat.search(shape) >= 0);
  const marked = secrets.length > 0 && text.search(MARKER) >= 0;
  if (known.length === 0 && !marked && !ANY_SHAPE.some(matches)) return text;
  const hidden = new Uint8Array(text.length);
  markHidden(text, secrets, hidden);
  markPieces(text, secrets, hidden);
  for (const form of known)
    for (const [from, , to] of occurrences(text, form)) hidden.fill(1, from, to);
  let result = "";
  let done = 0;
  for (let from = hidden.indexOf(1); from >= 0; from = hidden.indexOf(1, done)) {
    const end = hidden.indexOf(0, from);
    result += `${text.slice(done, from)}[REDACTED]`;
    done = end < 0 ? text.length : end;
  }
  return result + text.slice(done);
}

// The secrets a redactor can know by their exact text: the values of the
// credential-named variables. A shorter value would take ordinary text with it.
export function environmentSecrets(env = process.env) {
  return secretLiterals(env).filter(({ text }) => text.length >= 4);
}

// redactTraceValue replaces a string as redactText does: by SECRET_SHAPES,
// PREFIXED_SHAPES, ADDED_VALUES, SECRET_VALUE_PATTERNS (telemetry.mjs) and
// STRING_RULES (artifact.mjs) as markHidden runs them, and by `secrets` and
// their pieces. Under an object key, SECRET_KEY decides. An array item that
// HEADER_NAME_RE (artifact.mjs) matches is returned as written: the decision
// redactor reads it to decide the next item. Examples that tests run are in docs/dynamic-worker-runtime.md.
export function redactTraceValue(value, key = "", secrets = []) {
  if (SECRET_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value))
    return value.map((item) =>
      typeof item === "string" && HEADER_NAME_RE.test(item)
        ? item
        : redactTraceValue(item, "", secrets),
    );
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, redactTraceValue(item, name, secrets)]),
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
    data: redactTraceValue(data, "", environmentSecrets()),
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
