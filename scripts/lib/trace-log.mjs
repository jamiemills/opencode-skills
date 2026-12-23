"use strict";
// Append-only UTC trace log (JSONL). appendTrace/recordDecision write exactly
// one JSON object per line with the durable schema fields
// ts/runId/actor/action/target/justification/outcome, plus a `kind` marker
// ("action" for traces, "decision" for decisions). Timestamps are always UTC
// (ISO-8601 ending in Z); a non-UTC caller-supplied ts is refused. Every record
// is redacted before it is written (the rules are below). Redaction is a safety
// net and not a licence to trace secrets.
// Records are durable evidence, not telemetry.
//
// The default target is the ONE shared per-repo log resolved from the MAIN
// worktree root and the configured override
// (repo-state.repoLogPath(cwd, { configured: trace-config.resolveTraceLogPath(...) })),
// so every run, agent, and linked worktree appends to the configured path or,
// when unconfigured, `<mainRoot>/.agents/logs/trace.jsonl` (deliberately NOT
// inside `.git`), which survives worktree closure. An explicit `file` overrides
// the default.
//
// Each record is serialized to a single line and written with exactly ONE
// write() to an O_APPEND descriptor (never read-modify-write). Cross-process
// append is atomic on local POSIX; elsewhere it is best-effort. A serialized
// line is bounded (MAX_LINE_BYTES); when a record would exceed the bound its
// longest string fields are truncated after redaction with an explicit
// `…[truncated:<n>]` marker. A record is NEVER dropped: loss-less means every
// record is represented, not that oversized fields are stored verbatim.
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { repoLogPath } from "./repo-state.mjs";
import { resolveTraceLogPath } from "./trace-config.mjs";
import { isUtc, utcNow } from "./utc.mjs";

const REQUIRED_FIELDS = ["runId", "actor", "action", "target", "justification", "outcome"];

// Every record is labelled so a fixture/rehearsal trace can never be mistaken
// for production evidence. Unlabelled legacy lines are read as production.
export const TRACE_LABELS = Object.freeze(["production", "fixture"]);
export const DEFAULT_ROTATION_BYTES = 16 * 1024 * 1024;
export const DEFAULT_ROTATION_GENERATIONS = 5;

// Bounded single-write size: the serialized line (including its trailing
// newline) must fit in one write() so no writer can observe a torn line.
const MAX_LINE_BYTES = 512 * 1024;
const TRUNCATION_MARKER = (removed) => `\u2026[truncated:${removed}]`;

// The redaction rules are `redactString` and `redact` with the patterns and
// helpers below. docs/action-traces-and-cleanup.md holds checked examples of what
// is replaced and what is left; this file repeats no list of them. In a string,
// `redactString` replaces URL userinfo and at most one tail, or the whole
// string. The growth test in tests/trace-log.test.mjs times long inputs.
const REDACTED = "[REDACTED]";
// `anyCase` spells both cases out, for patterns that cannot take the `i` flag
// because a name boundary in them depends on case.
const anyCase = (words) => words.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
// The credential words. In `tokenizer: x`, `secretary: x` and `tokens: x` no
// word is read as a name; the plurals that are read are spelled in the pattern.
const WORD = `(?:(?:${anyCase("api|access|private|secret|auth|client|ssh|signing|encryption|account|master")})[_.-]?${anyCase("key")}|${anyCase("token")}(?![sS](?![a-z]))|(?:${anyCase("secret|password|cookie|credential")})[sS]?|${anyCase("api")}[_.-]?${anyCase("key")}[sS]|${anyCase("passwd|passphrase|pwd|authorization")})(?![a-z])`;
// A quote, behind at most 16 backslashes of JSON encoding.
const QUOTE = String.raw`(?:\\{0,16}["'])`;
// Whitespace as it appears in logged text: real, or written as `\n`, `\r`, `\t`,
// `\f` or `\v` behind backslashes, a long run of which is taken in bounded pieces.
const SPACE = String.raw`(?:\s|\\{256}|\\{1,256}[nrtfv])*`;
// `=>` needs no form of its own: the cut after its `=` takes the `>` too.
const SEPARATOR = String.raw`(?:${QUOTE}${SPACE},|${QUOTE}?${SPACE}[:=])`;
const TRIGGERS = [
  // A name (any prefix, so no left boundary), the rest of it and a separator.
  String.raw`${WORD}[A-Za-z0-9_-]{0,64}(?:\.[A-Za-z0-9_-]{1,64}){0,4}${SEPARATOR}`,
  anyCase("bearer") + "(?![a-z])",
  // Basic before a separator or at the end of a line.
  String.raw`B(?:asic|ASIC)(?=${QUOTE}?${SPACE}[:=]|(?:[ \t]|\\{1,256}[tfv])*(?:[\r\n]|\\{1,256}[nr]))`,
  // A credential word followed by more words.
  String.raw`(?:${anyCase("credentials")}|${anyCase("api")}[ _-]?${anyCase("key")}[sS]?)(?![a-z])(?=[ \t]+\S)`,
  // curl's short cookie and credential flags.
  String.raw`curl\b[^\n]{0,512}?\s-[bpuU](?![A-Za-z-])`,
].map((source) => new RegExp(source));
// A secret flag is a trigger by itself. A flag starts where its dashes do, so
// one pass over them is linear.
const FLAG_TOKEN = String.raw`(?<!-)--[A-Za-z0-9_-]*`;
const FLAG_RE = new RegExp(FLAG_TOKEN, "g");
const FLAG_ONLY_RE = new RegExp(`^${FLAG_TOKEN}=?$`);
const WORD_RE = new RegExp(WORD);
// The bare word "key" is a name only as a whole word (an escape letter may
// precede it) or as a camel-case `Key`, so "monkey: banana" is left alone.
const KEY_RE = new RegExp(
  String.raw`(?:(?:(?<![A-Za-z])|(?<=\\[nrtfv]))[Kk][Ee][Yy]|(?<=[a-z0-9])Key)(${SEPARATOR})`,
  "g",
);
const MAX_KEY_NAME = 128;
// A header written value first: the name that makes it secret comes too late to
// cut at, so the whole string goes.
const VALUE_KEY_RE = new RegExp(`${QUOTE}${anyCase("value")}${QUOTE}${SPACE}:`);
const CREDENTIAL_NAME_KEY_RE = new RegExp(
  `${QUOTE}(?:${anyCase("name|key")})${QUOTE}${SPACE}:${SPACE}${QUOTE}[A-Za-z0-9_.-]{0,64}?${WORD}`,
  "g",
);
// What may follow a trigger with nothing to redact: whitespace around at most an
// empty quoted or bracketed value, or one closing quote or bracket.
const NO_VALUE_RE = new RegExp(
  String.raw`^${SPACE}(?:(?:(?:\\{0,16}"){1,2}|(?:\\{0,16}'){1,2}|\[\]|\{\}|\(\)|[\]})])${SPACE})?$`,
);
const URL_PASSWORD_RE = /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/?#@:"']*:)[^\s/?#"']+@/gi;
const URL_TOKEN_RE = /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"']{16,}@/gi;
// The `user:` part of a URL, read from where the `://` ends.
const USER_PART_RE = /[^/?#@:]*:/y;
// An array element or a header's name that is one bare name; whether it names a
// credential is asked separately.
const BARE_NAME_RE = /^[A-Za-z0-9_.-]+[:=]?$/;
// The record's own fields, which a header-shaped entry must not blank out.
const RECORD_FIELDS = new Set([...REQUIRED_FIELDS, "ts", "kind", "label"]);

// Key names that identify data rather than unlock it.
const PLAIN_KEY_WORDS = new Set(
  "primary foreign cache partition sort row composite surrogate unique index public idempotency".split(
    " ",
  ),
);

function isPlainKeyName(name) {
  if (/secret|token|passw|auth|private|api/i.test(name)) return false;
  const words = name.split(/[_.-]|(?<=[a-z0-9])(?=[A-Z])/);
  return words.at(-1)?.toLowerCase() === "key" && PLAIN_KEY_WORDS.has(words.at(-2)?.toLowerCase());
}

// Where the first "key" name that is not a plain one has its separator. A name
// too long to read in full is not treated as plain.
function keyTriggerEnd(text) {
  for (const match of text.matchAll(KEY_RE)) {
    const end = match.index + match[0].length - match[1].length; // of the name
    const before = text.slice(Math.max(0, end - MAX_KEY_NAME - 1), end);
    const name = before.match(/[A-Za-z0-9_.-]*$/)[0];
    // The name may begin with the letter of an escape, as in `\nprimaryKey`.
    const escaped = text[end - name.length - 1] === "\\" && /^[nrtfv]/.test(name);
    const plain =
      name.length <= MAX_KEY_NAME &&
      (isPlainKeyName(name) || (escaped && isPlainKeyName(name.slice(1))));
    if (!plain) return match.index + match[0].length;
  }
  return Infinity;
}

function flagTriggerEnd(text) {
  for (const match of text.matchAll(FLAG_RE))
    if (WORD_RE.test(match[0])) return match.index + match[0].length;
  return Infinity;
}

// The end of the earliest trigger in `text`, or Infinity.
function triggerEnd(text) {
  let end = Math.min(keyTriggerEnd(text), flagTriggerEnd(text));
  for (const trigger of TRIGGERS) {
    const match = trigger.exec(text);
    if (match) end = Math.min(end, match.index + match[0].length);
  }
  return end;
}

function isValueBeforeName(text) {
  const value = VALUE_KEY_RE.exec(text);
  if (!value) return false;
  CREDENTIAL_NAME_KEY_RE.lastIndex = value.index;
  return CREDENTIAL_NAME_KEY_RE.test(text);
}

// The [start, end) of each URL password or token that `URL_PASSWORD_RE` or
// `URL_TOKEN_RE` matches, in order of start.
function userinfoSpans(text) {
  return [URL_PASSWORD_RE, URL_TOKEN_RE]
    .flatMap((pattern) =>
      [...text.matchAll(pattern)].map((match) => [
        match.index + match[1].length,
        match.index + match[0].length - 1,
      ]),
    )
    .toSorted(([a], [b]) => a - b);
}

// A cut inside the userinfo of a URL would keep the start of a password, so it
// moves back to a userinfo start: after the `user:` that follows a `://`, or else
// right after the `://`. Every `://` in the unbroken text before the cut is
// looked at, and the leftmost start that qualifies is taken. When an `@` follows
// the cut in the same unbroken run, each start qualifies. When an `@` follows only
// further on, a start qualifies if no `/`, `?` or `#` lies between it and the
// cut: what comes after a trigger is replaced, so a space or quote there cannot
// be relied on to end the password. Without an `@` after it the cut stays.
function beforeUserinfo(text, cut) {
  let start = cut;
  while (start > 0 && !/[\s"']/.test(text[start - 1])) start -= 1;
  const run = text.slice(start, cut);
  if (!run.includes("://") || text.indexOf("@", cut) < 0) return cut;
  let end = cut;
  while (end < text.length && !/[\s"']/.test(text[end])) end += 1;
  const stop = text.slice(cut, end).includes("@")
    ? 0
    : Math.max(run.lastIndexOf("/"), run.lastIndexOf("?"), run.lastIndexOf("#")) + 1;
  // Each `://` is searched for by itself, so the user part of one URL cannot
  // swallow the next.
  for (let at = run.indexOf("://"); at >= 0; at = run.indexOf("://", at + 3)) {
    USER_PART_RE.lastIndex = at + 3;
    const from = at + 3 + (USER_PART_RE.exec(run)?.[0].length ?? 0);
    if (from >= stop) return start + from;
  }
  return cut;
}

// Triggers and URL userinfo are both looked for in the original text, not in each
// other's output.
function redactString(value) {
  if (isValueBeforeName(value)) return REDACTED;
  let cut = triggerEnd(value);
  if (cut > value.length || NO_VALUE_RE.test(value.slice(cut))) cut = value.length;
  else cut = beforeUserinfo(value, cut);
  let out = "";
  let done = 0;
  for (const [start, end] of userinfoSpans(value)) {
    if (start >= cut) break;
    if (start < done) continue;
    // A cut inside this span moves back to its start.
    if (end > cut) {
      cut = start;
      break;
    }
    out += value.slice(done, start) + REDACTED;
    done = end;
  }
  if (cut === value.length) return out + value.slice(done);
  const space = /\s/.test(value[cut] ?? "") ? " " : "";
  return out + value.slice(done, cut) + space + REDACTED;
}

function isSecretFlag(item) {
  return typeof item === "string" && FLAG_ONLY_RE.test(item) && WORD_RE.test(item);
}

// Whether a field name marks its value: the text rule is asked about `name:`.
// `redact` then treats the value by its own rules, so a field and the same words
// in a string can differ: the field `{"token": true}` is kept and the text
// `token: true` is cut; the field `{"key": "Cookie"}` is kept and the text
// `key: Cookie` is cut.
function isSecretName(name) {
  return triggerEnd(`${name}:`) !== Infinity;
}

function isCredentialName(name) {
  return (
    typeof name === "string" && BARE_NAME_RE.test(name) && isSecretName(name.replace(/[:=]$/, ""))
  );
}

// `secret` is set for a value that a field name, a header object or an earlier
// array element marks. Booleans and null are returned as they are.
function redact(value, secret = false, root = false) {
  if (typeof value === "string") {
    if (!secret) return redactString(value);
    return value.length > 0 ? REDACTED : value;
  }
  if (secret && typeof value === "number") return REDACTED;
  if (Array.isArray(value)) {
    // `["--token", value]` or `["X-API-Key", value]`: a flag or header name
    // marks every element after it.
    let marked = secret;
    return value.map((item) => {
      const out = redact(item, marked);
      marked ||= isSecretFlag(item) || isCredentialName(item);
      return out;
    });
  }
  if (value && typeof value === "object") {
    const out = {};
    // A header object, whose `name` or `key` is a credential's name, marks its
    // fields other than `name`, `key` and, in the record itself, `RECORD_FIELDS`.
    const isHeader = [value.name, value.key].some(isCredentialName);
    for (const [key, inner] of Object.entries(value)) {
      const slot = key === "name" || key === "key";
      const held = isHeader && !slot && !(root && RECORD_FIELDS.has(key));
      // A `name` or `key` that holds a credential's name is not marked by its own
      // field name. A `secret` passed down still marks it; without one its text
      // goes through `redactString`.
      const named = !(slot && isCredentialName(inner)) && isSecretName(key);
      out[key] = redact(inner, secret || held || named);
    }
    return out;
  }
  return value;
}

function resolveNow(now) {
  if (typeof now === "function") return now();
  if (now !== undefined && now !== null) return now;
  return utcNow();
}

// Collect mutable references to every string reachable in the record so the
// longest ones can be shortened in place (required fields stay present).
function collectStringSlots(container, slots = []) {
  if (Array.isArray(container)) {
    container.forEach((item, index) => {
      if (typeof item === "string")
        slots.push({ get: () => container[index], set: (value) => (container[index] = value) });
      else collectStringSlots(item, slots);
    });
  } else if (container && typeof container === "object") {
    for (const key of Object.keys(container)) {
      const inner = container[key];
      if (typeof inner === "string")
        slots.push({ get: () => container[key], set: (value) => (container[key] = value) });
      else collectStringSlots(inner, slots);
    }
  }
  return slots;
}

// Serialize the record to one newline-terminated line, truncating its longest
// string fields (after redaction) until it fits MAX_LINE_BYTES. Never rejects:
// if even fully-truncated strings cannot fit, the (over-bound) represented
// record is returned so no record is ever dropped.
function fitLine(record) {
  const encode = () => `${JSON.stringify(record)}\n`;
  let line = encode();
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) return line;
  const slots = collectStringSlots(record);
  const truncated = new Set();
  while (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
    let chosen = null;
    for (const slot of slots) {
      if (truncated.has(slot)) continue;
      if (chosen === null || slot.get().length > chosen.get().length) chosen = slot;
    }
    if (chosen === null) break;
    const original = chosen.get();
    let low = 0;
    let high = original.length;
    let keep = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      chosen.set(original.slice(0, mid) + TRUNCATION_MARKER(original.length - mid));
      if (Buffer.byteLength(encode(), "utf8") <= MAX_LINE_BYTES) {
        keep = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    chosen.set(
      keep >= 0
        ? original.slice(0, keep) + TRUNCATION_MARKER(original.length - keep)
        : TRUNCATION_MARKER(original.length),
    );
    truncated.add(chosen);
    line = encode();
  }
  return line;
}

// True when the log ends mid-line, as a crashed or short writer leaves it.
function hasTornTail(fd) {
  const { size } = fstatSync(fd);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
}

// Exactly one append write per record. A short write is a hard error: a torn
// line must surface, never be silently retried into an interleaving. After a
// torn tail the same write first closes the fragment's line, so this record is
// not glued onto it, and flags the record so the verifier can tell that
// fragment apart from other corruption.
function writeLine(target, record) {
  mkdirSync(dirname(target), { recursive: true });
  const fd = openSync(target, "a+", 0o644);
  try {
    const torn = hasTornTail(fd);
    if (torn) record.tornTailBefore = true;
    const buffer = Buffer.from(`${torn ? "\n" : ""}${fitLine(record)}`, "utf8");
    const bytesWritten = writeSync(fd, buffer);
    if (bytesWritten !== buffer.length)
      throw new Error(`short write to trace log: wrote ${bytesWritten} of ${buffer.length} bytes`);
  } finally {
    closeSync(fd);
  }
}

async function writeTrace(entry, { file, now, kind, fixture } = {}) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry))
    throw new TypeError("trace entry must be an object");
  const ts = entry.ts ?? resolveNow(now);
  if (!isUtc(ts))
    throw new TypeError("trace entry ts must be a UTC ISO-8601 timestamp ending in Z");
  for (const field of REQUIRED_FIELDS) {
    if (typeof entry[field] !== "string" || entry[field].length === 0)
      throw new TypeError(`trace entry is missing required field: ${field}`);
  }
  const isFixture = fixture ?? entry.fixture ?? process.env.CSM_TRACE_FIXTURE === "1";
  const label = entry.label ?? (isFixture ? "fixture" : "production");
  if (!TRACE_LABELS.includes(label))
    throw new TypeError(`trace entry label must be one of: ${TRACE_LABELS.join(", ")}`);
  // What JSON would write is taken before redaction, so `redact` is given strings,
  // numbers, booleans, null, arrays and plain objects, and no `toJSON` of the
  // caller's runs after it. A cycle or a BigInt throws here, before the log is
  // opened.
  const plain = JSON.parse(JSON.stringify({ ...entry, ts, kind, label }) ?? "null");
  if (plain === null || typeof plain !== "object" || Array.isArray(plain))
    throw new TypeError("trace entry must serialize to an object");
  const record = redact(plain, false, true);
  delete record.tornTailBefore; // set only by writeLine
  const target = resolve(
    file ??
      repoLogPath(process.cwd(), {
        configured: await resolveTraceLogPath({ root: process.cwd(), env: process.env }),
      }),
  );
  writeLine(target, record);
  return { file: target, entry: record };
}

// Bounded retention: shift the active log to .1 (and older generations up to
// maxGenerations), dropping the ones beyond the cap. Loss-less append is a
// writer property; rotation is an explicit, caller-invoked maintenance step, so
// reads never observe a torn line.
export function rotateTraceLog(
  target,
  { maxBytes = DEFAULT_ROTATION_BYTES, maxGenerations = DEFAULT_ROTATION_GENERATIONS } = {},
) {
  if (!Number.isInteger(maxGenerations) || maxGenerations < 1)
    throw new TypeError("maxGenerations must be an integer >= 1");
  const path = resolve(target);
  if (!existsSync(path)) return { rotated: false, generations: 0, file: path };
  if (statSync(path).size < maxBytes) return { rotated: false, generations: 0, file: path };
  const oldest = `${path}.${maxGenerations}`;
  if (existsSync(oldest)) unlinkSync(oldest);
  for (let gen = maxGenerations - 1; gen >= 1; gen -= 1) {
    const src = `${path}.${gen}`;
    if (existsSync(src)) renameSync(src, `${path}.${gen + 1}`);
  }
  renameSync(path, `${path}.1`);
  return { rotated: true, generations: maxGenerations, file: path };
}

export function appendTrace(entry, options = {}) {
  return writeTrace(entry, { ...options, kind: entry?.kind ?? "action" });
}

export function recordDecision(entry, options = {}) {
  return writeTrace(entry, { ...options, kind: "decision" });
}
