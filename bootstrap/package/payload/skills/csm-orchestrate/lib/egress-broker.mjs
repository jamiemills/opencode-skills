"use strict";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  truncateSync,
} from "node:fs";
import net from "node:net";
import { posix } from "node:path";
import { digest } from "../../../lib/schema-runtime/index.mjs";

function durableAppend(filePath, line) {
  appendFileSync(filePath, line, { mode: 0o600 });
  syncFile(filePath);
}

function syncFile(filePath) {
  const fd = openSync(filePath, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function isCompleteJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// T007: mediated egress policy + keyed audit chain. This module owns the
// host-side decision, the HMAC-keyed hash chain, durable persistence with
// external head anchoring, credential injection, unmediated-drop recording, and
// fail-closed enforcement of the matched rule's maxBytes/timeoutMs budgets.
// Still pending (broker-upstream T004/T005): sourcing real network-layer drops
// and wiring the broker into the live dispatch path. The policy/decision core
// remains pure and testable without Docker.
//
// Credentials are never placed in a record: only an opaque credentialRef is
// logged. Target identity uses targetHost/targetOrigin (never url/uri) so the
// telemetry redactor cannot destroy audit evidence.

const ZERO_HASH = `sha256:${"0".repeat(64)}`;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

// T003 (g3-ruling): the host trust boundary of an anchor. `os-user-bound` means
// the key and the anchor sink are held by the same OS user that runs the host
// (the default here); `external` means the key/sink is managed beyond the OS
// user (for example a KMS/HSM or a remote append-only sink). The frozen /1
// record field `anchor.external` marks only that the record carries a keyed head
// that is external to the *worker* sandbox; it is not evidence of an
// out-of-OS-user anchor. `trustBoundary()` is the authoritative signal.
export const EGRESS_ANCHOR_TRUST_DOMAINS = Object.freeze({
  osUser: "os-user-bound",
  external: "external",
});

export const EGRESS_ANCHOR_REASONS = Object.freeze({
  anchored: "anchored",
  unavailable: "anchor-unavailable",
  mismatch: "anchor-mismatch",
  notHostExternal: "anchor-not-external-to-host",
  chainInvalid: "chain-invalid",
  chainEmpty: "chain-empty",
});

export class EgressPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = "EgressPolicyError";
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateEgressPolicy(policy) {
  if (!isPlainObject(policy)) throw new EgressPolicyError("egress policy must be an object");
  if (policy.defaultAction !== "deny" || policy.failMode !== "blocked")
    throw new EgressPolicyError("egress policy must be default-deny with failMode blocked");
  if (!Array.isArray(policy.entries))
    throw new EgressPolicyError("egress policy requires entries[]");
  for (const entry of policy.entries) {
    if (!isPlainObject(entry) || typeof entry.host !== "string" || !entry.host)
      throw new EgressPolicyError("each egress entry requires a host");
    if (!Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65535)
      throw new EgressPolicyError(`egress entry ${entry.host} requires a valid port`);
    if (entry.scheme !== undefined && (typeof entry.scheme !== "string" || !entry.scheme))
      throw new EgressPolicyError(`egress entry ${entry.host} scheme must be a non-empty string`);
    if (
      entry.methods !== undefined &&
      (!Array.isArray(entry.methods) ||
        entry.methods.some((method) => typeof method !== "string" || !method))
    )
      throw new EgressPolicyError(
        `egress entry ${entry.host} methods must be an array of non-empty strings`,
      );
    if (entry.pathPrefix !== undefined && typeof entry.pathPrefix !== "string")
      throw new EgressPolicyError(`egress entry ${entry.host} pathPrefix must be a string`);
    if (entry.maxBytes !== undefined && (!Number.isInteger(entry.maxBytes) || entry.maxBytes < 1))
      throw new EgressPolicyError(`egress entry ${entry.host} maxBytes must be a positive integer`);
    if (
      entry.timeoutMs !== undefined &&
      (!Number.isInteger(entry.timeoutMs) || entry.timeoutMs < 1)
    )
      throw new EgressPolicyError(
        `egress entry ${entry.host} timeoutMs must be a positive integer`,
      );
  }
  if (!Array.isArray(policy.credentialInjections))
    throw new EgressPolicyError("egress policy requires credentialInjections[]");
  for (const injection of policy.credentialInjections) {
    if (
      !isPlainObject(injection) ||
      typeof injection.host !== "string" ||
      !injection.host ||
      typeof injection.header !== "string" ||
      !injection.header ||
      typeof injection.credentialRef !== "string" ||
      !/^credref-[a-z0-9][a-z0-9-]{1,127}$/.test(injection.credentialRef)
    )
      throw new EgressPolicyError(
        "each credential injection requires a host, header, and credref-<id> credentialRef",
      );
  }
  return policy;
}

// Decode while the string still contains a valid percent-escape, so multi-layer
// encoding is fully resolved, but a literal `%` (not followed by two hex digits)
// is preserved rather than re-decoded. Returns null on a malformed escape.
function decodeFully(raw) {
  let current = String(raw);
  for (let pass = 0; pass < 6; pass += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(current)) return current;
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  return null;
}

// Normalize a request path for a policy prefix compare. Fully decodes nested
// encoding, then rejects anything that could resolve outside the prefix after a
// further decode or under a non-POSIX server: control chars/NUL, backslash,
// semicolon path params, and dot-only segments (including NFKC fullwidth dots).
// Returns null when the path is unclassifiable, treated as "no allowlist match".
function normalizeComparePath(raw) {
  const value = String(raw);
  if (/[\u0000-\u001f\u007f\\;]/.test(value)) return null;
  const decoded = decodeFully(value);
  if (decoded === null) return null;
  if (/[\u0000-\u001f\u007f\\;]/.test(decoded)) return null;
  const normalized = decoded.normalize("NFKC");
  const segments = normalized.split("/");
  const trimmed = [];
  for (const segment of segments) {
    const stripped = segment.replace(/[. ]+$/, "");
    if (stripped === "" && segment !== "") {
      // A segment made only of dots and/or spaces (e.g. ".", "..", "...", ".. ")
      // can be a traversal or a Windows-normalized empty segment: refuse.
      return null;
    }
    trimmed.push(stripped);
  }
  if (trimmed.some((segment) => segment === "..")) return null;
  return posix.normalize(trimmed.join("/"));
}

export function evaluateEgress(policy, target = {}) {
  validateEgressPolicy(policy);
  const host = String(target.host ?? "").toLowerCase();
  const port = Number(target.port);
  const scheme = target.scheme ? String(target.scheme).toLowerCase() : null;
  const method = target.method ? String(target.method).toUpperCase() : null;
  const requestPath =
    target.path === undefined || target.path === null ? null : String(target.path);
  for (const entry of policy.entries) {
    if (String(entry.host).toLowerCase() !== host) continue;
    if (Number(entry.port) !== port) continue;
    // A scheme-scoped entry requires an exact scheme match; a scheme-less
    // target never satisfies a scheme-scoped rule.
    if (entry.scheme) {
      if (!scheme || String(entry.scheme).toLowerCase() !== scheme) continue;
    }
    if (Array.isArray(entry.methods) && entry.methods.length) {
      if (!method || !entry.methods.map((value) => String(value).toUpperCase()).includes(method))
        continue;
    }
    if (typeof entry.pathPrefix === "string" && entry.pathPrefix) {
      if (requestPath === null) continue;
      const normalizedPath = normalizeComparePath(requestPath);
      if (normalizedPath === null) continue;
      const normalizedPrefix = posix.normalize(entry.pathPrefix);
      const boundary = normalizedPrefix.endsWith("/") ? normalizedPrefix : `${normalizedPrefix}/`;
      if (normalizedPath !== normalizedPrefix && !normalizedPath.startsWith(boundary)) continue;
    }
    return {
      decision: "allowed",
      reasonCode: "allowlist-match",
      limits: { maxBytes: entry.maxBytes ?? null, timeoutMs: entry.timeoutMs ?? null },
    };
  }
  return { decision: "denied", reasonCode: "default-deny" };
}

// T004: enforce the byte/time budget a matched rule declared. The broker is
// fail-closed: an allowlist match is downgraded to a denial (never forwarded)
// when the request's declared or observed size exceeds maxBytes, or when its
// declared/observed allowed time exceeds the entry's timeoutMs. Absent
// measurement cannot be proven over budget, so it is left to the caller/proxy to
// report counters; a measured overage always denies with a distinct reason code.
//
// T001 (broker listener): the entry `timeoutMs` is the ENFORCEMENT BUDGET, never
// a caller measurement. A caller-supplied `timeoutMs`/`declaredTimeoutMs` is the
// caller's declared budget and an `elapsedMs`/`latencyMs` is observed wall time;
// both are compared against the entry budget, never conflated with it.
export const EGRESS_LIMIT_REASONS = Object.freeze({
  maxBytes: "max-bytes-exceeded",
  timeoutMs: "timeout-exceeded",
});

// Non-limit failure reason codes. Every egress decision — including a transport
// failure on an allowed request and a malformed relay frame — must produce one
// audit row and one response, never a silent hang.
export const EGRESS_ERROR_REASONS = Object.freeze({
  forwardError: "forward-error",
  malformedRequest: "malformed-request",
  tooManyConnections: "too-many-connections",
  bufferOverflow: "buffer-overflow",
  queueOverflow: "queue-overflow",
  invalidTarget: "invalid-target",
  unauthorizedPeer: "unauthorized-peer",
  // The sandbox session ended before the exchange did.
  sessionClosed: "session-closed",
});

const MAX_RELAY_BUFFER_BYTES = 1_048_576;
const MAX_RELAY_CONNECTIONS = 256;
const MAX_RELAY_QUEUE = 1024;

// The one place a worker-supplied target is typed. The same snapshot is then
// evaluated, forwarded and ledgered, so a request can never be sent in a shape
// the ledger would later refuse to record. Returns null (deny) for anything that
// is not already canonical; a canonical decimal port string is the one coercion.
function normalizePort(value) {
  const port = typeof value === "string" && /^[1-9][0-9]{0,4}$/.test(value) ? Number(value) : value;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

const optionalString = (value) =>
  value === undefined || value === null || typeof value === "string";

function normalizeEgressTarget(target) {
  if (!isPlainObject(target)) return null;
  const snapshot = { ...target };
  const port = normalizePort(snapshot.port);
  if (port === null || typeof snapshot.host !== "string" || !snapshot.host) return null;
  if (![snapshot.scheme, snapshot.method, snapshot.path, snapshot.origin].every(optionalString))
    return null;
  // A CONNECT reply is never an HTTP response to the transport, so the exchange
  // would not settle and the credentialed request would go unrecorded.
  if (snapshot.method?.toUpperCase() === "CONNECT") return null;
  // Only origin-form paths: an absolute-form request target overrides Host.
  if (typeof snapshot.path === "string" && !snapshot.path.startsWith("/")) return null;
  return { ...snapshot, port };
}

// A refused target still gets an audit row. The frozen /1 schema requires a host
// and a port, so unusable values are recorded as the reserved name
// `invalid.invalid` and the reserved port 65535, under `invalid-target`.
const textOrNull = (value) => (typeof value === "string" ? value : null);

function refusedTarget(target) {
  return {
    host: textOrNull(target?.host) || "invalid.invalid",
    port: normalizePort(target?.port) ?? 65535,
    scheme: textOrNull(target?.scheme),
    method: textOrNull(target?.method),
    path: textOrNull(target?.path),
    origin: textOrNull(target?.origin),
  };
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function firstFinite(...values) {
  for (const value of values) {
    const numeric = finiteNonNegative(value);
    if (numeric !== null) return numeric;
  }
  return null;
}

// The number a ledger row may carry: the schema wants a whole number of at least
// 0, or null. Rounded up, so a row never reads lower than what was compared with
// the budget.
function wholeOrNull(value) {
  const numeric = finiteNonNegative(value);
  return numeric === null ? null : Math.ceil(numeric);
}

function measuredRequestBytes(target, meta) {
  const bytesIn = firstFinite(target.bytesIn, meta.bytesIn);
  const bytesOut = firstFinite(target.bytesOut, meta.bytesOut);
  if (bytesIn !== null || bytesOut !== null) return (bytesIn ?? 0) + (bytesOut ?? 0);
  return firstFinite(target.declaredBytes, target.bytes, meta.declaredBytes, meta.bytes);
}

// Caller-declared timeout budget: intent, not observed time.
function declaredRequestMs(target, meta) {
  return firstFinite(
    target.declaredTimeoutMs,
    target.requestTimeoutMs,
    target.allowedMs,
    target.timeoutMs,
    meta.declaredTimeoutMs,
    meta.requestTimeoutMs,
    meta.allowedMs,
    meta.timeoutMs,
  );
}

// Observed elapsed wall time: measurement, never treated as the budget.
function observedRequestMs(target, meta) {
  return firstFinite(
    target.elapsedMs,
    target.latencyMs,
    target.observedElapsedMs,
    meta.elapsedMs,
    meta.latencyMs,
    meta.observedElapsedMs,
  );
}

export function enforceEgressLimits(decision, target = {}, meta = {}) {
  if (decision?.decision !== "allowed") return decision;
  const limits = decision.limits ?? {};
  const maxBytes = finiteNonNegative(limits.maxBytes);
  if (maxBytes !== null) {
    const bytes = measuredRequestBytes(target, meta);
    if (bytes !== null && bytes > maxBytes)
      return { decision: "denied", reasonCode: EGRESS_LIMIT_REASONS.maxBytes, limits };
  }
  const timeoutMs = finiteNonNegative(limits.timeoutMs);
  if (timeoutMs !== null) {
    const elapsedMs = observedRequestMs(target, meta);
    if (elapsedMs !== null && elapsedMs > timeoutMs)
      return { decision: "denied", reasonCode: EGRESS_LIMIT_REASONS.timeoutMs, limits };
    const declaredMs = declaredRequestMs(target, meta);
    if (declaredMs !== null && declaredMs > timeoutMs)
      return { decision: "denied", reasonCode: EGRESS_LIMIT_REASONS.timeoutMs, limits };
  }
  return decision;
}

// Pure, keyed chain verification over an arbitrary record list so an external
// auditor can detect edits, reordering, and wrong-key chains.
export function verifyEgressChain(records, key) {
  if (!Array.isArray(records)) throw new EgressPolicyError("egress chain requires an array");
  if (typeof key !== "string" || key.length < 8)
    throw new EgressPolicyError("egress verify requires a key");
  let previousHash = ZERO_HASH;
  for (const [index, record] of records.entries()) {
    if (!record || typeof record !== "object" || Array.isArray(record))
      return { valid: false, at: index, why: "record-shape" };
    if (record.previousHash !== previousHash)
      return { valid: false, at: record.sequence, why: "previousHash" };
    const { recordHash, anchor, ...base } = record;
    if (digest(base) !== recordHash)
      return { valid: false, at: record.sequence, why: "recordHash" };
    if (!anchor || typeof anchor !== "object" || !DIGEST_PATTERN.test(anchor.headDigest ?? ""))
      return { valid: false, at: record.sequence, why: "anchor-shape" };
    // The HMAC covers the anchor metadata too, so keyId/algorithm/signedAt/
    // external cannot be mutated without invalidating the chain.
    const expected = `sha256:${createHmac("sha256", key)
      .update(
        `${recordHash}|${record.sequence}|${anchor.algorithm}|${anchor.keyId}|${anchor.signedAt}|${anchor.external}`,
      )
      .digest("hex")}`;
    if (anchor.headDigest !== expected)
      return { valid: false, at: record.sequence, why: "anchor-mac" };
    previousHash = recordHash;
  }
  return { valid: true };
}

// T003: a pluggable anchor contract: `{ trustDomain, hostExternal, label,
// publish, read, publishAvailable, readAvailable, reason }`. `publishAnchor` /
// `readAnchor` remain the primitive callbacks; these helpers wrap them (or an
// explicit provider) so the trust domain is explicit and never silently
// overstated.
export function createExternalAnchor({ publish, read, label = "external-anchor" } = {}) {
  if (typeof publish !== "function" || typeof read !== "function")
    throw new EgressPolicyError("external anchor requires publish and read functions");
  return Object.freeze({
    trustDomain: EGRESS_ANCHOR_TRUST_DOMAINS.external,
    hostExternal: true,
    label,
    reason: null,
    publish,
    read,
    publishAvailable: true,
    readAvailable: true,
  });
}

// The fail-closed default: an anchor that can never publish or read a head, so
// a consumer that requires an anchor refuses rather than silently degrading to
// an OS-user-bounded (forgeable by a same-user host writer) chain.
export function createFailClosedAnchor(reason = "no-external-anchor-configured") {
  return Object.freeze({
    trustDomain: EGRESS_ANCHOR_TRUST_DOMAINS.osUser,
    hostExternal: false,
    label: "fail-closed",
    reason,
    publish() {
      throw Object.assign(new EgressPolicyError(`egress anchor unavailable: ${reason}`), {
        code: EGRESS_ANCHOR_REASONS.unavailable,
      });
    },
    read() {
      return null;
    },
    publishAvailable: false,
    readAvailable: false,
  });
}

// Normalize an explicit `trustAnchor` provider or the legacy
// `publishAnchor`/`readAnchor` pair into the one anchor contract. Legacy
// callbacks are OS-user-bounded by definition (they are host-process functions).
export function resolveEgressAnchor({
  trustAnchor = null,
  publishAnchor = null,
  readAnchor = null,
} = {}) {
  if (trustAnchor !== null && trustAnchor !== undefined) {
    if (typeof trustAnchor !== "object" || Array.isArray(trustAnchor))
      throw new EgressPolicyError("trustAnchor must be an object");
    if (typeof trustAnchor.publish !== "function" || typeof trustAnchor.read !== "function")
      throw new EgressPolicyError("trustAnchor must expose publish and read functions");
    const hostExternal = trustAnchor.hostExternal === true;
    return Object.freeze({
      trustDomain: hostExternal
        ? EGRESS_ANCHOR_TRUST_DOMAINS.external
        : EGRESS_ANCHOR_TRUST_DOMAINS.osUser,
      hostExternal,
      label: trustAnchor.label ?? (hostExternal ? "external-anchor" : "os-user-anchor"),
      reason: trustAnchor.reason ?? null,
      publish: trustAnchor.publish,
      read: trustAnchor.read,
      publishAvailable: trustAnchor.publishAvailable !== false,
      readAvailable: trustAnchor.readAvailable !== false,
    });
  }
  const publishAvailable = typeof publishAnchor === "function";
  const readAvailable = typeof readAnchor === "function";
  if (!publishAvailable && !readAvailable) return createFailClosedAnchor();
  const failClosed = createFailClosedAnchor();
  return Object.freeze({
    trustDomain: EGRESS_ANCHOR_TRUST_DOMAINS.osUser,
    hostExternal: false,
    label: "os-user-sink",
    reason: null,
    publish: publishAvailable ? publishAnchor : failClosed.publish,
    read: readAvailable ? readAnchor : () => null,
    publishAvailable,
    readAvailable,
  });
}

export function createEgressLedger({
  runId,
  key,
  keyId = "host-key-1",
  filePath = null,
  publishAnchor = null,
  readAnchor = null,
  trustAnchor = null,
  requireAnchor = null,
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof runId !== "string" || !/^run-[a-z0-9][a-z0-9-]{1,127}$/.test(runId))
    throw new EgressPolicyError("egress ledger requires a canonical runId");
  if (typeof key !== "string" || key.length < 8)
    throw new EgressPolicyError("egress ledger requires a key of at least 8 characters");
  if (publishAnchor !== null && typeof publishAnchor !== "function")
    throw new EgressPolicyError("publishAnchor must be a function or null");
  if (readAnchor !== null && typeof readAnchor !== "function")
    throw new EgressPolicyError("readAnchor must be a function or null");
  if (requireAnchor !== null && requireAnchor !== undefined && typeof requireAnchor !== "boolean")
    throw new EgressPolicyError("requireAnchor must be a boolean or null");
  const anchor = resolveEgressAnchor({ trustAnchor, publishAnchor, readAnchor });
  // T003: an explicitly supplied trust anchor, or a legacy publish callback,
  // implies anchoring intent and is required (a broken anchor must not silently
  // degrade). A ledger with no publishing anchor is explicitly OS-user-bounded
  // via `trustBoundary()` rather than silently claimed anchored; terminal
  // acceptance still fails closed through `authorizeFinalSink()`.
  const anchorRequired =
    requireAnchor === null || requireAnchor === undefined
      ? (trustAnchor !== null && trustAnchor !== undefined) || anchor.publishAvailable
      : requireAnchor;
  const records = [];
  // Durability: reload and re-verify an existing on-disk chain before appending.
  if (filePath && existsSync(filePath)) {
    const content = readFileSync(filePath);
    const lines = content.toString("utf8").split("\n");
    // A trailing element without a newline is a torn write. A partial record is
    // cut from the file once the prefix has verified, so the next append cannot
    // be concatenated onto it; a whole record that only lost its newline is
    // kept and verified with the rest. A malformed interior line is fail-closed.
    const trailing = lines.pop();
    const unterminated = trailing.length > 0;
    const wholeRecord = unterminated && isCompleteJson(trailing);
    if (wholeRecord) lines.push(trailing);
    const loaded = [];
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        throw new EgressPolicyError(`egress chain line ${index} is malformed`);
      }
      if (record?.schema !== "csm-orchestrate-egress-event/1")
        throw new EgressPolicyError(`egress chain line ${index} has an unknown schema`);
      if (record.runId !== runId)
        throw new EgressPolicyError(`egress chain line ${index} belongs to a different run`);
      loaded.push(record);
    }
    const persisted = verifyEgressChain(loaded, key);
    if (!persisted.valid) throw new EgressPolicyError("existing egress chain failed verification");
    if (anchor.readAvailable) {
      let expected;
      try {
        expected = anchor.read();
      } catch (error) {
        throw new EgressPolicyError(
          `external anchor could not be read: ${String(error?.message ?? error)}`,
        );
      }
      const head = loaded.at(-1)?.anchor?.headDigest ?? null;
      if (!expected)
        throw new EgressPolicyError("external anchor returned no head to reconcile against");
      if (expected !== head)
        throw new EgressPolicyError(
          "existing egress chain head does not match the external anchor",
        );
    }
    if (wholeRecord) durableAppend(filePath, "\n");
    else if (unterminated) {
      truncateSync(filePath, content.lastIndexOf("\n") + 1);
      syncFile(filePath);
    }
    records.push(...loaded);
  }

  const anchorMac = (recordHash, sequence, fields) =>
    `sha256:${createHmac("sha256", key)
      .update(
        `${recordHash}|${sequence}|${fields.algorithm}|${fields.keyId}|${fields.signedAt}|${fields.external}`,
      )
      .digest("hex")}`;

  function append(input = {}) {
    if (!["allowed", "denied", "dropped-unmediated"].includes(input.decision))
      throw new EgressPolicyError("egress record requires a valid decision");
    if (typeof input.targetHost !== "string" || !input.targetHost)
      throw new EgressPolicyError("egress record requires targetHost");
    if (!Number.isInteger(input.targetPort) || input.targetPort < 1 || input.targetPort > 65535)
      throw new EgressPolicyError("egress record requires a valid targetPort");
    if (
      input.credentialRef !== undefined &&
      input.credentialRef !== null &&
      !/^credref-[a-z0-9][a-z0-9-]{1,127}$/.test(input.credentialRef)
    )
      throw new EgressPolicyError("credentialRef must match credref-<id>");
    const previousHash = records.length ? records.at(-1).recordHash : ZERO_HASH;
    const sequence = records.length;
    const base = {
      schema: "csm-orchestrate-egress-event/1",
      schemaRevision: 1,
      sequence,
      previousHash,
      runId,
      decision: input.decision,
      scheme: textOrNull(input.scheme),
      targetHost: input.targetHost,
      targetOrigin: textOrNull(input.targetOrigin),
      targetPort: input.targetPort,
      requestMethod: textOrNull(input.requestMethod),
      requestPath: textOrNull(input.requestPath),
      bytesIn: wholeOrNull(input.bytesIn),
      bytesOut: wholeOrNull(input.bytesOut),
      latencyMs: wholeOrNull(input.latencyMs),
      reasonCode: input.reasonCode ?? null,
      policyDigest: input.policyDigest ?? `sha256:${"0".repeat(64)}`,
      credentialRef: input.credentialRef ?? null,
      taskId: textOrNull(input.taskId),
      workerId: textOrNull(input.workerId),
      invocationId: textOrNull(input.invocationId),
      attempt: wholeOrNull(input.attempt) ?? 0,
      timestamp: input.timestamp ?? now(),
    };
    const recordHash = digest(base);
    const anchorMeta = {
      algorithm: "hmac-sha256",
      keyId,
      signedAt: now(),
      // Frozen /1 record field: marks that the record carries a keyed head that
      // is external to the *worker* sandbox. It is NOT proof of an
      // out-of-OS-user anchor; see `trustBoundary()`.
      external: true,
    };
    const record = {
      ...base,
      recordHash,
      anchor: { ...anchorMeta, headDigest: anchorMac(recordHash, sequence, anchorMeta) },
    };
    // Fail closed: a record is not accepted unless its keyed head is anchored
    // (when an anchor is required) and durably persisted. A required-but-
    // unavailable anchor throws rather than silently degrading to an
    // OS-user-bounded chain.
    if (anchorRequired && !anchor.publishAvailable)
      throw new EgressPolicyError(`egress anchor unavailable: ${anchor.reason ?? anchor.label}`);
    if (anchor.publishAvailable) {
      try {
        anchor.publish({ headDigest: record.anchor.headDigest, sequence: record.sequence });
      } catch (error) {
        throw new EgressPolicyError(
          `egress anchor publication failed: ${String(error?.message ?? error)}`,
        );
      }
    }
    if (filePath) durableAppend(filePath, `${JSON.stringify(record)}\n`);
    records.push(record);
    return record;
  }

  function verify() {
    return verifyEgressChain(records, key);
  }

  function trustBoundary() {
    return {
      trustDomain: anchor.trustDomain,
      hostExternal: anchor.hostExternal === true,
      publishAvailable: anchor.publishAvailable === true,
      readAvailable: anchor.readAvailable === true,
      required: anchorRequired,
      label: anchor.label,
      reason: anchor.reason ?? null,
    };
  }

  // T003/T002: final-sink re-authorization. Before a caller accepts a terminal
  // sink (the run's last persisted record, a terminal receipt, or any sink that
  // finalizes the audit trail), re-read the external anchor and reconcile it
  // against the freshly re-verified local chain head. Fail closed
  // (`authorized: false`) on any invalidity: an invalid chain, an empty chain,
  // an OS-user-bounded anchor when host-external is required, an unreadable/
  // unavailable anchor, or a head mismatch.
  //
  // T002: `acceptedTrustDomain` names the trust domain the caller is willing to
  // accept and is authoritative over `requireHostExternal` when supplied:
  // `external` requires a host-external anchor (and a readable, matching sink);
  // `os-user-bound` accepts the in-process keyed head (the recorded g3-ruling
  // boundary) when no anchor sink is configured, while still failing closed if a
  // configured sink is unreadable or its head mismatches. The accepted domain is
  // explicit and observable, never a silent downgrade.
  function authorizeFinalSink({
    requireHostExternal = true,
    acceptedTrustDomain = null,
    sink = null,
    at = null,
  } = {}) {
    let requireExternal = requireHostExternal;
    if (acceptedTrustDomain !== null && acceptedTrustDomain !== undefined) {
      if (
        acceptedTrustDomain !== EGRESS_ANCHOR_TRUST_DOMAINS.osUser &&
        acceptedTrustDomain !== EGRESS_ANCHOR_TRUST_DOMAINS.external
      )
        throw new EgressPolicyError(
          `unsupported accepted trust domain: ${String(acceptedTrustDomain)} (expected ${EGRESS_ANCHOR_TRUST_DOMAINS.osUser} or ${EGRESS_ANCHOR_TRUST_DOMAINS.external})`,
        );
      requireExternal = acceptedTrustDomain === EGRESS_ANCHOR_TRUST_DOMAINS.external;
    }
    const base = { sink, at, headDigest: null, anchor: trustBoundary(), acceptedTrustDomain };
    const verification = verifyEgressChain(records, key);
    if (!verification.valid)
      return {
        ...base,
        authorized: false,
        reasonCode: EGRESS_ANCHOR_REASONS.chainInvalid,
        detail: verification.why ?? null,
      };
    const headDigest = records.at(-1)?.anchor?.headDigest ?? null;
    if (!headDigest)
      return { ...base, authorized: false, reasonCode: EGRESS_ANCHOR_REASONS.chainEmpty };
    if (requireExternal && anchor.hostExternal !== true)
      return { ...base, authorized: false, reasonCode: EGRESS_ANCHOR_REASONS.notHostExternal };
    if (!anchor.readAvailable) {
      // No anchor sink is configured. An explicit `os-user-bound` acceptance
      // takes the in-process keyed head as the anchor (recorded); a
      // host-external expectation cannot be satisfied and fails closed.
      if (acceptedTrustDomain === EGRESS_ANCHOR_TRUST_DOMAINS.osUser)
        return {
          ...base,
          authorized: true,
          reasonCode: EGRESS_ANCHOR_REASONS.anchored,
          headDigest,
        };
      return { ...base, authorized: false, reasonCode: EGRESS_ANCHOR_REASONS.unavailable };
    }
    let expected;
    try {
      expected = anchor.read();
    } catch {
      return { ...base, authorized: false, reasonCode: EGRESS_ANCHOR_REASONS.unavailable };
    }
    if (expected === null || expected === undefined || expected === "")
      return { ...base, authorized: false, reasonCode: EGRESS_ANCHOR_REASONS.unavailable };
    if (expected !== headDigest)
      return { ...base, authorized: false, reasonCode: EGRESS_ANCHOR_REASONS.mismatch };
    return {
      ...base,
      authorized: true,
      reasonCode: EGRESS_ANCHOR_REASONS.anchored,
      headDigest,
    };
  }

  return {
    append,
    verify,
    trustBoundary,
    authorizeFinalSink,
    records: () => records.map((record) => ({ ...record })),
    length: () => records.length,
  };
}

export function createEgressBroker({
  policy,
  ledger,
  emitter = null,
  policyDigest = null,
  credentials = {},
} = {}) {
  validateEgressPolicy(policy);
  if (!ledger || typeof ledger.append !== "function")
    throw new EgressPolicyError("egress broker requires a ledger");
  if (!isPlainObject(credentials))
    throw new EgressPolicyError("broker credentials must be an object of credentialRef -> secret");
  const injectionByHost = new Map(
    (policy.credentialInjections ?? []).map((injection) => [
      String(injection.host).toLowerCase(),
      injection,
    ]),
  );
  function emit(decision, target, meta) {
    if (!emitter || typeof emitter.emit !== "function") return;
    emitter.emit({
      eventType: "egress.decision",
      taskId: meta.taskId ?? null,
      workerId: meta.workerId ?? null,
      invocationId: meta.invocationId ?? null,
      payload: {
        decision,
        targetHost: target.host,
        targetOrigin: target.origin ?? null,
        reasonCode: meta.reasonCode ?? null,
        credentialRef: meta.credentialRef ?? null,
      },
    });
  }
  // Pure decision: policy match + budget enforcement + credential resolution.
  // No ledger write and no emission, so a transport listener can forward first
  // and then record the real (allow/timeout) outcome exactly once.
  function decide(rawTarget = {}, meta = {}) {
    const target = normalizeEgressTarget(rawTarget);
    if (!target)
      return {
        decision: "denied",
        reasonCode: EGRESS_ERROR_REASONS.invalidTarget,
        injection: null,
        credentialRef: meta.credentialRef ?? null,
      };
    // T004: enforce the matched rule's declared byte/time budgets before the
    // request can be forwarded or credentialed.
    let decision = enforceEgressLimits(evaluateEgress(policy, target), target, meta);
    // Credentials are held broker-side and injected only after a successful
    // allowlist match; only the opaque ref is ever logged. A configured
    // injection with no available secret fails closed rather than allowing
    // an unauthenticated request.
    let injection = null;
    let auditCredentialRef = meta.credentialRef ?? null;
    if (decision.decision === "allowed") {
      const rule = injectionByHost.get(String(target.host ?? "").toLowerCase());
      if (rule) {
        auditCredentialRef = rule.credentialRef;
        const secret = credentials[rule.credentialRef];
        if (typeof secret === "string" && secret.length > 0)
          injection = { header: rule.header, value: secret };
        else decision = { decision: "denied", reasonCode: "credential-unavailable" };
      }
    }
    return { ...decision, injection, credentialRef: auditCredentialRef };
  }

  // Single authoritative ledger write + correlated telemetry for a decision.
  function record(decided, rawTarget = {}, meta = {}) {
    const target =
      decided.reasonCode === EGRESS_ERROR_REASONS.invalidTarget
        ? refusedTarget(rawTarget)
        : (normalizeEgressTarget(rawTarget) ?? rawTarget);
    const recordRow = ledger.append({
      decision: decided.decision,
      scheme: target.scheme,
      targetHost: target.host,
      targetOrigin: target.origin ?? null,
      targetPort: target.port,
      requestMethod: target.method,
      requestPath: target.path,
      bytesIn: firstFinite(target.bytesIn, meta.bytesIn),
      bytesOut: firstFinite(target.bytesOut, meta.bytesOut),
      latencyMs: firstFinite(
        decided.elapsedMs,
        target.latencyMs,
        target.elapsedMs,
        meta.latencyMs,
        meta.elapsedMs,
      ),
      reasonCode: decided.reasonCode,
      policyDigest,
      credentialRef: decided.credentialRef,
      taskId: meta.taskId ?? null,
      workerId: meta.workerId ?? null,
      invocationId: meta.invocationId ?? null,
      attempt: meta.attempt ?? 0,
    });
    emit(decided.decision, target, { ...meta, reasonCode: decided.reasonCode });
    return recordRow;
  }

  return {
    decide,
    record,
    async handle(target = {}, meta = {}) {
      const decided = decide(target, meta);
      const recordRow = record(decided, target, meta);
      const { injection, credentialRef: _credentialRef, ...decision } = decided;
      return { ...decision, record: recordRow, injection };
    },
    // Network-layer drops (kernel-dropped / out-of-band attempts that never
    // reach the app broker) are recorded into the same chain.
    recordDrop({ targetHost, targetPort, reasonCode = "kernel-drop", ...meta } = {}) {
      const recordRow = ledger.append({
        decision: "dropped-unmediated",
        targetHost,
        targetPort,
        reasonCode,
        policyDigest,
        taskId: meta.taskId ?? null,
        workerId: meta.workerId ?? null,
        invocationId: meta.invocationId ?? null,
        attempt: meta.attempt ?? 0,
      });
      emit("dropped-unmediated", { host: targetHost }, { ...meta, reasonCode });
      return recordRow;
    },
    verify: () => ledger.verify(),
  };
}

// Strip a resolved credential injection from a decision before it is returned to
// the worker: only the opaque credentialRef may cross the listener boundary.
function withoutSecret(decided) {
  const { injection: _injection, ...safe } = decided;
  return { ...safe, injection: null };
}

// Headers that choose the upstream virtual host or the request framing belong to
// the host side. A worker-chosen Host redirects the injected credential to
// another tenant (and drives SNI); a worker-chosen length smuggles a second,
// unmediated request down the same connection.
const HOST_OWNED_HEADERS = new Set([
  "connection",
  "content-length",
  "expect",
  "forwarded",
  "host",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-forwarded-host",
]);

function outboundHeaders(requested, injection, body, bytes) {
  const injected = injection?.header.toLowerCase();
  const headers = Object.fromEntries(
    Object.entries(requested).filter(([name]) => {
      const lower = name.toLowerCase();
      return !HOST_OWNED_HEADERS.has(lower) && lower !== injected;
    }),
  );
  if (injection) headers[injection.header] = injection.value;
  if (body !== null) headers["content-length"] = String(bytes);
  return headers;
}

// Real size of a body in bytes. A request body must be text or bytes, because
// that is all that can be measured exactly as sent; returns null otherwise.
function requestBodyBytes(body) {
  if (body === null) return 0;
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  return ArrayBuffer.isView(body) ? body.byteLength : null;
}

// Response size. A transport may return a parsed body, measured as its JSON;
// a body that cannot be measured counts as over any budget.
function responseBodyBytes(upstream) {
  const body = upstream?.body ?? null;
  const exact = requestBodyBytes(body);
  if (exact !== null) return exact;
  try {
    return Buffer.byteLength(JSON.stringify(body), "utf8");
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

// A listener-side denial: nothing is injected, and the matched rule's limits and
// credential ref are kept for the audit row when a rule had already matched.
function refuse(reasonCode, from = {}) {
  return {
    decision: "denied",
    reasonCode,
    limits: from.limits ?? null,
    injection: null,
    credentialRef: from.credentialRef ?? null,
  };
}

// T001 (broker listener): a policy-bound listener on the wire. The worker talks
// only to this listener on the internal (worker-facing) network; the listener
// forwards allowed requests to the upstream reached through the host's egress
// network, so policy and credential refs stay host-side. The transport is
// injected (`forward`) so the listener is pure and testable without Docker.
//
// The matched rule's `timeoutMs` is the ENFORCEMENT BUDGET: a forward that
// exceeds it is aborted and denied with the distinct `timeout-exceeded` reason
// code. Credentials from `decide` are injected into the forwarded request only
// on allow and are never returned on a denial.
export function createEgressBrokerListener({
  broker = null,
  forward,
  now = () => Date.now(),
  ...brokerOptions
} = {}) {
  const activeBroker = broker ?? createEgressBroker(brokerOptions);
  if (typeof activeBroker.decide !== "function" || typeof activeBroker.record !== "function")
    throw new EgressPolicyError("egress broker listener requires a broker with decide/record");
  if (typeof forward !== "function")
    throw new EgressPolicyError("egress broker listener requires a forward function");
  return {
    // `handle` honours `signal`: once aborted nothing more is forwarded, and an
    // exchange in flight ends at once. Either way it still writes its row.
    acceptsSignal: true,
    async handle(request = {}, meta = {}, { signal = null } = {}) {
      const rawTarget = request.target ?? request;
      const normalized = normalizeEgressTarget(rawTarget);
      const requested = request.headers ?? {};
      const body = request.body ?? null;
      const requestBytes = requestBodyBytes(body);
      // Ledger byte counts are the listener's own measurements, never the
      // worker's declaration.
      const measured = (bytesIn = null) =>
        normalized ? { ...normalized, bytesOut: requestBytes, bytesIn } : rawTarget;
      const deny = (decided, { bytesIn = null, elapsedMs = null, ...extra } = {}) => ({
        ...withoutSecret(decided),
        upstream: null,
        record: activeBroker.record(decided, measured(bytesIn), meta),
        elapsedMs,
        ...extra,
      });

      if (!normalized) return deny(refuse(EGRESS_ERROR_REASONS.invalidTarget));
      if (requestBytes === null || !isPlainObject(requested))
        return deny(refuse(EGRESS_ERROR_REASONS.malformedRequest));
      const target = normalized;
      let decided = activeBroker.decide(target, meta);
      if (decided.decision !== "allowed") return deny(decided);
      const maxBytes = finiteNonNegative(decided.limits?.maxBytes);
      if (maxBytes !== null && requestBytes > maxBytes)
        return deny(refuse(EGRESS_LIMIT_REASONS.maxBytes, decided));
      if (signal?.aborted) return deny(refuse(EGRESS_ERROR_REASONS.sessionClosed, decided));

      const budgetMs = finiteNonNegative(decided.limits?.timeoutMs);
      const controller = new AbortController();
      let timedOut = false;
      let timer = null;
      // The budget is authoritative: a transport that ignores the abort signal
      // must not keep the exchange open, and therefore unrecorded.
      let expired = null;
      if (budgetMs !== null) {
        expired = new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error(EGRESS_LIMIT_REASONS.timeoutMs));
          }, budgetMs);
        });
      }
      let onClose = null;
      let closed = null;
      if (signal) {
        closed = new Promise((_resolve, reject) => {
          onClose = () => {
            controller.abort();
            reject(new Error(EGRESS_ERROR_REASONS.sessionClosed));
          };
          signal.addEventListener("abort", onClose, { once: true });
        });
        closed.catch(() => undefined);
      }
      const headers = outboundHeaders(requested, decided.injection, body, requestBytes);
      const startedAt = now();
      let upstream = null;
      try {
        const sent = forward({
          target,
          method: target.method ?? "GET",
          headers,
          body,
          maxResponseBytes: maxBytes === null ? null : maxBytes - requestBytes,
          signal: controller.signal,
        });
        upstream = await Promise.race([sent, expired, closed].filter(Boolean));
      } catch (error) {
        if (!timedOut) {
          // A transport that stops at its own response cap reports the limit.
          let reason = EGRESS_ERROR_REASONS.forwardError;
          if (signal?.aborted) reason = EGRESS_ERROR_REASONS.sessionClosed;
          else if (error?.code === EGRESS_LIMIT_REASONS.maxBytes)
            reason = EGRESS_LIMIT_REASONS.maxBytes;
          return deny(refuse(reason, decided), {
            elapsedMs: Math.max(0, now() - startedAt),
            error: reason,
          });
        }
      } finally {
        if (timer) clearTimeout(timer);
        if (onClose) signal.removeEventListener("abort", onClose);
      }
      const elapsedMs = Math.max(0, now() - startedAt);
      if (timedOut) return deny(refuse(EGRESS_LIMIT_REASONS.timeoutMs, decided), { elapsedMs });
      // The request has left by now; an over-budget exchange is recorded as a
      // denial and the response never reaches the worker.
      const responseBytes = responseBodyBytes(upstream);
      if (maxBytes !== null && requestBytes + responseBytes > maxBytes)
        return deny(refuse(EGRESS_LIMIT_REASONS.maxBytes, decided), {
          bytesIn: responseBytes,
          elapsedMs,
        });
      decided = { ...decided, elapsedMs };
      return {
        ...withoutSecret(decided),
        upstream,
        record: activeBroker.record(decided, measured(responseBytes), meta),
        elapsedMs,
      };
    },
  };
}

// A relay bound beyond loopback is reachable by any peer on that network (every
// container on the default bridge), so it serves only connections that open with
// its per-relay token. The token is looked up by the relay script generator and
// is added by the broker container; the worker never sees it.
export const RELAY_AUTH_PREFIX = "CSM_EGRESS_RELAY_AUTH ";
const RELAY_AUTH_TIMEOUT_MS = 10_000;
const relayTokens = new Map();

export function relayAuthToken(host, port) {
  return relayTokens.get(`${host}:${port}`) ?? null;
}

function sameSecret(left, right) {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

const isLoopbackAddress = (address) => address === "::1" || address.startsWith("127.");

// N5: the host-side wire listener. The broker container relays raw bytes from
// the worker to this server; it frames newline-delimited JSON requests and
// delegates every decision to the policy-bound broker listener. Only
// decision/reasonCode/upstream cross back to the worker — never the injected
// credential or the audit record — so policy and credentials stay host-side.
//
// `meta` is host-side and live: a caller may mutate the object after start (for
// example to fill in the workerId once the sandbox exists) and every subsequent
// request is attributed to the current values. `connections` records each
// accepted peer address so the caller can prove the bytes arrived from the
// broker container rather than the worker.
export function createEgressBrokerRelayServer({
  listener,
  host = "127.0.0.1",
  port = 0,
  meta = {},
} = {}) {
  if (!listener || typeof listener.handle !== "function")
    throw new EgressPolicyError("egress relay server requires a listener with handle");
  const connections = new Set();
  const peers = [];
  // Requests received and not yet answered, including those still queued.
  const unanswered = new Set();
  let authLine = null;
  const server = net.createServer((socket) => {
    if (connections.size >= MAX_RELAY_CONNECTIONS) {
      if (!socket.destroyed)
        socket.end(
          `${JSON.stringify({
            id: null,
            decision: "denied",
            reasonCode: EGRESS_ERROR_REASONS.tooManyConnections,
            upstream: null,
          })}\n`,
        );
      return;
    }
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    if (typeof socket.remoteAddress === "string" && peers.length < MAX_RELAY_CONNECTIONS)
      peers.push(socket.remoteAddress);
    let buffer = "";
    let chain = Promise.resolve();
    let pending = 0;
    let authenticated = authLine === null;
    let rejected = false;
    const authTimer = authenticated
      ? null
      : setTimeout(() => socket.destroy(), RELAY_AUTH_TIMEOUT_MS);
    authTimer?.unref();
    socket.once("close", () => clearTimeout(authTimer));
    const sendError = (reasonCode, id = null) => {
      if (!socket.destroyed)
        socket.write(`${JSON.stringify({ id, decision: "denied", reasonCode, upstream: null })}\n`);
    };
    const respond = async (line) => {
      if (!line.trim()) return;
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        sendError(EGRESS_ERROR_REASONS.malformedRequest);
        return;
      }
      if (
        request === null ||
        typeof request !== "object" ||
        request.target === null ||
        typeof request.target !== "object" ||
        typeof request.target.host !== "string"
      ) {
        sendError(EGRESS_ERROR_REASONS.malformedRequest, request?.id ?? null);
        return;
      }
      let handled;
      try {
        handled = await listener.handle(
          {
            target: request.target,
            headers: request.headers ?? {},
            body: request.body ?? null,
          },
          meta,
        );
      } catch {
        sendError(EGRESS_ERROR_REASONS.forwardError, request.id ?? null);
        return;
      }
      const response = {
        id: request.id ?? null,
        decision: handled.decision,
        reasonCode: handled.reasonCode ?? null,
        upstream: handled.upstream ?? null,
      };
      if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
    };
    socket.on("data", (chunk) => {
      if (rejected) return;
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_RELAY_BUFFER_BYTES) {
        sendError(EGRESS_ERROR_REASONS.bufferOverflow);
        buffer = "";
        socket.destroy();
        return;
      }
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        if (!authenticated) {
          if (!sameSecret(buffer.slice(0, newline), authLine)) {
            rejected = true;
            buffer = "";
            sendError(EGRESS_ERROR_REASONS.unauthorizedPeer);
            socket.end();
            return;
          }
          authenticated = true;
          clearTimeout(authTimer);
          buffer = buffer.slice(newline + 1);
          continue;
        }
        if (pending >= MAX_RELAY_QUEUE) {
          sendError(EGRESS_ERROR_REASONS.queueOverflow);
          buffer = "";
          socket.destroy();
          return;
        }
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        pending += 1;
        chain = chain
          .then(() => respond(line))
          .catch(() => undefined)
          .finally(() => {
            pending -= 1;
          });
        const answered = chain;
        unanswered.add(answered);
        void answered.finally(() => unanswered.delete(answered));
      }
    });
    socket.on("error", () => undefined);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const tokenKey = `${address.address}:${address.port}`;
      let authToken = null;
      if (!isLoopbackAddress(address.address)) {
        authToken = randomBytes(32).toString("hex");
        authLine = `${RELAY_AUTH_PREFIX}${authToken}`;
        relayTokens.set(tokenKey, authToken);
      }
      resolve({
        host: address.address,
        port: address.port,
        meta,
        connections: peers,
        authToken,
        idle: async () => {
          while (unanswered.size > 0) await Promise.allSettled(unanswered);
        },
        // Open connections are dropped: `server.close` alone would wait for a
        // peer that never hangs up.
        close: () =>
          new Promise((done) => {
            relayTokens.delete(tokenKey);
            server.close(() => done());
            for (const socket of connections) socket.destroy();
          }),
      });
    });
  });
}
