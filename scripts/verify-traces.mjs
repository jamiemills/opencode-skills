#!/usr/bin/env node
"use strict";

// T001: the deterministic trace verifier. It resolves the SAME log path the
// writer uses (repoLogPath + resolveTraceLogPath), scans the JSONL, and reports
// whether a run's trace is present. It is read-only: it never creates, rotates,
// or truncates the log. Exit codes: 0 ok, 2 not-ok, 1 usage/read error.
//
// The gate's own failure audit action is EXCLUDED from matching so recording a
// failure cannot satisfy the invariant (no self-healing).

import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import { repoLogPath } from "./lib/repo-state.mjs";
import { resolveTraceLogPath } from "./lib/trace-config.mjs";
import { isUtc } from "./lib/utc.mjs";

export const VERIFY_SCHEMA = "csm-trace-verification/1";
export const AUDIT_ACTIONS = Object.freeze(["trace-verification-failed"]);
// The log is streamed, and nothing rotates it automatically, so its total size
// is not capped by default: a cap would fail every run once the log outgrew it.
export const DEFAULT_MAX_BYTES = Number.POSITIVE_INFINITY;
// Memory bound: the writer keeps lines to 512 KiB, so a far longer one is
// corruption. It is counted as malformed without being buffered.
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const REQUIRED_FIELDS = ["runId", "actor", "action", "target", "justification", "outcome"];
// How many rotated generations (`.1`..`.N`) the verifier reads alongside the
// active log, oldest first, so rotation never hides retained evidence.
export const DEFAULT_READ_GENERATIONS = 5;

// Yield the file's non-empty lines; an over-long line is yielded as null.
function* readLines(path) {
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let overlong = false;
    for (;;) {
      const bytes = readSync(fd, chunk, 0, chunk.length, null);
      if (bytes === 0) break;
      const parts = decoder.write(chunk.subarray(0, bytes)).split("\n");
      for (let index = 0; index < parts.length; index += 1) {
        if (!overlong) pending += parts[index];
        if (pending.length > MAX_LINE_CHARS) {
          overlong = true;
          pending = "";
        }
        if (index === parts.length - 1) continue;
        if (overlong) yield null;
        else if (pending.length > 0) yield pending;
        pending = "";
        overlong = false;
      }
    }
    pending += decoder.end();
    if (overlong) yield null;
    else if (pending.length > 0) yield pending;
  } finally {
    closeSync(fd);
  }
}

function parseRecord(line) {
  if (line === null) return null;
  try {
    const record = JSON.parse(line);
    return record === null || typeof record !== "object" || Array.isArray(record) ? null : record;
  } catch {
    return null;
  }
}

const isCompleteTrace = (record) =>
  isUtc(record.ts) &&
  REQUIRED_FIELDS.every((field) => typeof record[field] === "string" && record[field].length > 0);

export async function resolveVerificationPath({ root = process.cwd(), env = process.env } = {}) {
  const configured = await resolveTraceLogPath({ root, env });
  return repoLogPath(root, { configured });
}

// Pure scan over an already-resolved file. Never throws on a readable file.
export function verifyTraces({
  file,
  runId = null,
  expectAtLeast = 1,
  kinds = null,
  actions = null,
  requireProduction = false,
  generations = DEFAULT_READ_GENERATIONS,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  if (typeof file !== "string" || file.length === 0)
    return {
      schema: VERIFY_SCHEMA,
      ok: false,
      matched: 0,
      malformed: 0,
      file: null,
      reason: "no-path",
    };
  const candidates = [file];
  for (let gen = 1; gen <= generations; gen += 1) candidates.push(`${file}.${gen}`);
  const present = candidates.filter((candidate) => existsSync(candidate));
  if (present.length === 0)
    return {
      schema: VERIFY_SCHEMA,
      ok: false,
      matched: 0,
      malformed: 0,
      file,
      reason: "log-absent",
    };
  // Oldest generation first (`.N` ... `.1`, then the active log) so the
  // firstTs ordering and retention view are chronological.
  const unreadable = () => ({
    schema: VERIFY_SCHEMA,
    ok: false,
    matched: 0,
    malformed: 0,
    file,
    reason: "log-unreadable",
  });
  const failed = (reason) => ({
    schema: VERIFY_SCHEMA,
    ok: false,
    matched: 0,
    malformed: 0,
    file,
    reason,
  });
  const oldestFirst = present.toReversed();
  try {
    let size = 0;
    for (const candidate of oldestFirst) size += statSync(candidate).size;
    if (size > maxBytes) return failed("log-too-large");
  } catch {
    return unreadable();
  }
  let matched = 0;
  let malformed = 0;
  let production = 0;
  let fixture = 0;
  let torn = 0;
  let incomplete = 0;
  let firstTs = null;
  // A line that does not parse is held back one line: it is forgiven only when
  // the next record says the writer found it as a torn tail.
  let fragment = null;
  const consider = (record) => {
    if (AUDIT_ACTIONS.includes(record.action)) return;
    if (runId !== null && record.runId !== runId) return;
    if (Array.isArray(kinds) && !kinds.includes(record.kind)) return;
    if (Array.isArray(actions) && !actions.includes(record.action)) return;
    const label = record.label ?? "production";
    if (label !== "production" && label !== "fixture") {
      malformed += 1;
      return;
    }
    if (!isCompleteTrace(record)) {
      incomplete += 1;
      return;
    }
    matched += 1;
    if (label === "fixture") fixture += 1;
    else production += 1;
    if (firstTs === null || record.ts < firstTs) firstTs = record.ts;
  };
  try {
    for (const candidate of oldestFirst) {
      for (const line of readLines(candidate)) {
        const record = parseRecord(line);
        if (fragment !== null) {
          if (record?.tornTailBefore === true && fragment.startsWith("{")) torn += 1;
          else malformed += 1;
          fragment = null;
        }
        if (record !== null) consider(record);
        else if (line === null) malformed += 1;
        else fragment = line;
      }
    }
  } catch {
    return unreadable();
  }
  if (fragment !== null) malformed += 1;
  const notes = { ...(torn > 0 && { torn }), ...(incomplete > 0 && { incomplete }) };
  if (malformed > 0)
    return {
      ...notes,
      schema: VERIFY_SCHEMA,
      ok: false,
      matched,
      malformed,
      file,
      reason: "malformed-record",
      firstTs,
    };
  if (matched < expectAtLeast)
    return {
      ...notes,
      schema: VERIFY_SCHEMA,
      ok: false,
      matched,
      malformed: 0,
      file,
      reason: "no-trace-for-run",
      firstTs,
    };
  if (requireProduction && production < expectAtLeast)
    return {
      ...notes,
      schema: VERIFY_SCHEMA,
      ok: false,
      matched,
      malformed: 0,
      production,
      fixture,
      file,
      reason: "no-production-trace-for-run",
      firstTs,
    };
  return {
    ...notes,
    schema: VERIFY_SCHEMA,
    ok: true,
    matched,
    malformed: 0,
    production,
    fixture,
    file,
    reason: "ok",
    firstTs,
  };
}

const SWITCHES = Object.freeze({ json: "json", "require-production": "requireProduction" });
const VALUE_FLAGS = new Set(["file", "run-id", "expect-at-least", "kind", "action"]);

// Strict on purpose: an ignored typo (`--runid`) would leave the run filter
// unset and let any record satisfy the check.
function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new TypeError(`unexpected argument: ${token}`);
    const name = token.slice(2);
    const key = Object.hasOwn(SWITCHES, name) ? SWITCHES[name] : name;
    if (!Object.hasOwn(SWITCHES, name) && !VALUE_FLAGS.has(name))
      throw new TypeError(`unknown flag --${name}`);
    if (Object.hasOwn(flags, key)) throw new TypeError(`--${name} given more than once`);
    if (Object.hasOwn(SWITCHES, name)) {
      flags[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--"))
      throw new TypeError(`--${name} needs a value`);
    flags[key] = value;
    index += 1;
  }
  return flags;
}

export async function runVerifyTracesCli({
  argv = process.argv.slice(2),
  env = process.env,
  root = process.cwd(),
  write = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const flags = parseArgs(argv);
  const expectAtLeast =
    flags["expect-at-least"] === undefined ? 1 : Number(flags["expect-at-least"]);
  if (!Number.isInteger(expectAtLeast) || expectAtLeast < 0)
    throw new TypeError("--expect-at-least must be a non-negative integer");
  const file = flags.file ?? (await resolveVerificationPath({ root, env }));
  const result = verifyTraces({
    file,
    runId: flags["run-id"] ?? null,
    expectAtLeast,
    kinds: flags.kind ? [flags.kind] : null,
    actions: flags.action ? [flags.action] : null,
    requireProduction: flags.requireProduction === true,
  });
  write(
    flags.json
      ? JSON.stringify(result)
      : `verify-traces: ${result.reason} (matched ${result.matched})`,
  );
  return result;
}

function isDirectInvocation() {
  // realpath on both sides: a symlinked path must not skip the CLI and exit 0.
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  runVerifyTracesCli()
    .then((result) => process.exit(result.ok ? 0 : 2))
    .catch((error) => {
      process.stderr.write(`${error?.message ?? error}\n`);
      process.exit(1);
    });
}
