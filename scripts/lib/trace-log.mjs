"use strict";
// Append-only UTC trace log (JSONL). appendTrace/recordDecision write exactly
// one JSON object per line with the durable schema fields
// ts/runId/actor/action/target/justification/outcome, plus a `kind` marker
// ("action" for traces, "decision" for decisions). Timestamps are always UTC
// (ISO-8601 ending in Z); a non-UTC caller-supplied ts is refused. Every record
// is redacted for credential-shaped values before it is written. Redaction is
// pattern-based, so it is a safety net and not a licence to trace secrets.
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

// Credential-shaped values: authorization headers, `Bearer <token>`, secret
// `name=value` / `"name": "value"` pairs, secret CLI flags, URL userinfo, and
// values held under a secret-named field. The value is always replaced, never
// persisted. Each pattern may only start at a token boundary, which keeps
// matching linear on long inputs.
const REDACTED = "[REDACTED]";
// A boundary also follows the two characters of an escaped newline, return or
// tab (JSON or printf text), whose letter would otherwise hide it.
const ESCAPE = String.raw`(?<=\\[nrtfv])`;
// Whitespace as it appears in logged text: real, or escaped at any depth of
// encoding. GAP is the form for places that stay on one real line. A repetition
// of either must not touch another one that can eat a backslash.
const ESCAPED_SPACE = String.raw`\\+[nrtfv]`;
const SPACE = String.raw`(?:\s|${ESCAPED_SPACE})`;
const GAP = String.raw`(?:[ \t]|${ESCAPED_SPACE})`;
// The guards are used in case-sensitive patterns too.
const anyCase = (words) => words.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const SECRET_FLAG = `--[A-Za-z0-9-]*(?:${anyCase("token|secret|password|passwd|passphrase|pwd|cookie|api-?key|access-key|private-key|client-key|secret-key")})`;
// A name with no value on its own line must not take the next line's secret
// name (or flag) as that value: the name's own pattern would then never run and
// its secret would stay. Placed where a value may follow whitespace, this
// refuses to cross a line break, real or escaped, onto such a name. The break
// prefix cannot eat a break, which keeps matching linear. A trailing `=` is not
// a separator here, as it pads base64 values.
const LINE_BREAK = String.raw`(?:[ \t\f\v]|\\+[tfv])*(?:[\r\n]|\\+[nr])`;
const NAME_END = String.raw`(?:\\?["'])?[ \t]*(?::|=(?!=|(?:\\?["'])?(?:[,;&}\]]|[ \t]*(?:$|[\r\n]|\\+[nr]))))`;
const notNextName = (names) =>
  String.raw`(?!${LINE_BREAK}${SPACE}*(?:\\?["'])?(?:${SECRET_FLAG}(?![A-Za-z0-9-])|(?:${names})${NAME_END}))`;
// The names the assignment patterns redact, exactly. "key" counts only as a
// whole word, after a separator or a known qualifier, or as a camel-case `Key`,
// so "monkey: banana" is left alone.
const QUALIFIED_KEY = `(?:[_.-]|${anyCase("api|access|private|secret|auth|client|ssh|signing|encryption|account|master")})${anyCase("key")}`;
const LONG_NAMES = `${anyCase("token|secret|password|passwd|passphrase|[_-]pwd")}|${QUALIFIED_KEY}`;
const SHORT_NAMES = anyCase("key|pwd");
const CAMEL_NAME = "[A-Za-z0-9_.-]*[a-z0-9]Key";
const ASSIGNMENT_NAME = `[A-Za-z0-9_.-]*(?:${LONG_NAMES})|${SHORT_NAMES}`;
const SECRET_NAMES = `${ASSIGNMENT_NAME}|${CAMEL_NAME}`;
const NOT_NEXT_NAME = notNextName(SECRET_NAMES);
// Bearer and Authorization run before the cookie pass, so they must leave a
// header's name too. The other patterns must not: `COOKIE=x` is only theirs.
const HEADER_NAMES = anyCase("(?:set-)?cookies?|(?:proxy-)?authorization");
const NOT_NEXT_HEADER = notNextName(`${SECRET_NAMES}|${HEADER_NAMES}`);
// Nor is a next line a credential when it opens with another scheme, a URL, a
// `Header-Name: ` or a `name=value`: taking that word would hide the secret
// after it. No token has those shapes: its `=` is padding at the end.
const NEXT_LINE_SHAPES = [
  `${anyCase("bearer")}(?![A-Za-z0-9._~+/-])`,
  "[A-Za-z][A-Za-z0-9+.-]*://",
  String.raw`[A-Z][a-z]*(?:-[A-Za-z][a-z0-9]*)*:(?=[ \t])`,
  String.raw`[A-Za-z_][A-Za-z0-9_.-]*=+(?:\\*["'])?(?![=\s,;}\]"'\\]|$)`,
].join("|");
const NOT_NEXT_OTHER = String.raw`(?!${LINE_BREAK}${SPACE}*(?:${NEXT_LINE_SHAPES}))`;
// Nor may a quoted value be the next secret key: `"--password",\n"pwd": "x"`.
const NOT_A_KEY = String.raw`(?!\\?["'](?:${SECRET_NAMES}|${HEADER_NAMES})\\?["']${SPACE}*:)`;
const BEARER_RE = new RegExp(
  String.raw`(?:\b|${ESCAPE})Bearer${NOT_NEXT_HEADER}${NOT_NEXT_OTHER}${SPACE}+[A-Za-z0-9._~+/-]+=*`,
  "gi",
);
const AUTH_HEADER_RE = new RegExp(
  String.raw`(?:(?<![A-Za-z0-9])|${ESCAPE})((?:Proxy-)?Authorization(?:\\?["'])?${SPACE}*[:=]${SPACE}*(?:\\?["'])?(?:Basic|Bearer|Token|ApiKey)${NOT_NEXT_HEADER}${NOT_NEXT_OTHER}${SPACE}+)([^\s,;"'\\]+)`,
  "gi",
);
// A bare value ends where the next escaped line opens with a secret name or
// flag, perhaps after some punctuation: running on would consume that name, its
// own pattern would never run and its secret would stay. The gap before the name
// is narrow and cannot eat a line break, which keeps matching linear.
const NEXT_SECRET = String.raw`(?<!\\)\\+(?:[nr](?:\\+t)*|t)(?:\$[A-Za-z]{1,16}:|[^A-Za-z0-9_.\s,;&}"'\\-]{0,8})(?:\\?["'])?(?:${SECRET_FLAG}(?![A-Za-z0-9-])|(?:${SECRET_NAMES})${NAME_END})`;
// A quoted (possibly JSON-escaped) value, else a bare run.
const VALUE = String.raw`(\\"[^"\\\r\n]*(?:\\[^"\r\n][^"\\\r\n]*)*\\"|"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|(?:\\?["'])?(?:[^\s,;&}"'\\]+|(?!${NEXT_SECRET})\\)+)`;
const SEPARATOR = String.raw`((?:\\?["'])?${SPACE}*[:=]${NOT_NEXT_NAME}${SPACE}*)`;
const START = String.raw`(?:(?<![A-Za-z0-9_.-])|${ESCAPE})`;
const ASSIGNMENT_RE = new RegExp(`${START}(${ASSIGNMENT_NAME})${SEPARATOR}${VALUE}`, "g");
const CAMEL_KEY_RE = new RegExp(`${START}(${CAMEL_NAME})${SEPARATOR}${VALUE}`, "g");
const FLAG_RE = new RegExp(
  String.raw`(?:(?<![A-Za-z0-9-])|${ESCAPE})(${SECRET_FLAG})${NOT_NEXT_NAME}(${GAP}+)(?!-|${ESCAPED_SPACE})${VALUE}`,
  "g",
);
// A secret flag and its value as neighbouring array elements in JSON text.
const QUOTED = String.raw`(\\"(?!--)[^"\\\r\n]*(?:\\[^"\r\n][^"\\\r\n]*)*\\"|"(?!--)[^"\\]*(?:\\.[^"\\]*)*"|'(?!--)[^'\\]*(?:\\.[^'\\]*)*')`;
const FLAG_ELEMENT_RE = new RegExp(
  String.raw`(?:(?<![A-Za-z0-9-])|${ESCAPE})(${SECRET_FLAG})((?:\\?["'])${SPACE}*,${SPACE}*)${NOT_A_KEY}${QUOTED}`,
  "gi",
);
// A header's name and value as two quoted neighbours: `["Cookie", "a=1"]`, or
// `{"name": "Cookie", "value": "a=1"}`. See isHeaderValue for the unlabelled form.
const HEADER_NAME = "(?:(?:Set-)?Cookie|(?:Proxy-)?Authorization)";
const HEADER_PAIR_RE = new RegExp(
  String.raw`((\\?["'])${HEADER_NAME}\2${SPACE}*,${SPACE}*(\2value\2${SPACE}*:${SPACE}*)?(?:b(?=["']))?)${NOT_A_KEY}${QUOTED}(?=((?:${SPACE}*,)?${SPACE}*[\])}])?)`,
  "gi",
);
const HEADER_ONLY_RE = new RegExp(`^${HEADER_NAME}$`, "i");
const FLAG_ONLY_RE = new RegExp(`^${SECRET_FLAG}$`, "i");
// A Cookie header or field: a quoted value, else (first pair `name=` or
// `name;`) the whole header, whatever quotes or backslashes it holds.
const COOKIE_PREFIX = String.raw`(?:(?<![A-Za-z0-9])|${ESCAPE})((?:Set-)?Cookies?(?:\\?["'])?${SPACE}*[:=]${SPACE}*)`;
// What starts a header rather than a lone value. A name holding unusual
// characters is bounded, since `:` lets the next `cookie:` sit inside it.
const HEADER_START = [
  String.raw`[^\s;=,:"'\\{\[]+[ \t]*[=;]`,
  String.raw`[^\s;="'\\{\[][^\s;=]{0,256}[ \t]*[=;]`,
  String.raw`;|=[^=\s]`,
  String.raw`(?:"[^"\\\r\n]*"|'[^'\\\r\n]*')${GAP}*[;=]`,
  // A first pair holding spaces or colons, told apart by a `; name=` after it.
  String.raw`[^\s;="'\\{\[][^;\r\n"'\\]{0,256};${GAP}*[^\s;=,"'\\]{1,64}${GAP}*=`,
  // A first name the block pass below has already replaced.
  String.raw`\[REDACTED\][^\s;="'\\]{0,256}${GAP}*[=;]`,
].join("|");
const COOKIE_RE = new RegExp(
  String.raw`${COOKIE_PREFIX}(?:(?=${HEADER_START})|${NOT_A_KEY}(\\"[^"\\\r\n]*\\"|"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'))`,
  "gi",
);
// What may follow the quote that closes a string holding a header. A `;` may
// not: it follows a quoted cookie value.
const AFTER_STRING_RE = /(?=[\s,]|$)|[)\]}]+(?=[\s,"'\\]|$)/y;
// A cookies field holding an object or array, written as JSON text.
const COOKIE_BLOCK_RE = new RegExp(String.raw`${COOKIE_PREFIX}(?=[\[{])`, "gi");
const URL_PASSWORD_RE = /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/?#@:"']*:)[^\s/?#"']+@/gi;
const URL_TOKEN_RE = /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"']{16,}@/gi;
const SECRET_FIELD_RE =
  /(?:token|secret|password|passwd|passphrase|authorization|cookies?|(?:api|access|private|secret|auth|client|ssh|signing|encryption|account|master)[_.-]?key)$|(?:^|[_.-])pwd$/i;

function redactValue(value) {
  for (const quote of ['\\"', '"', "'"]) {
    if (value.length >= quote.length * 2 && value.startsWith(quote) && value.endsWith(quote))
      return `${quote}${REDACTED}${quote}`;
  }
  return REDACTED;
}

// Index just past the bracket closing the block that opens at `start`, or the
// end of the text when it never closes (the rest is then redacted). `escaped`
// marks JSON that is itself inside a JSON string, so its quotes read `\"`.
function blockEnd(text, start, escaped) {
  let depth = 0;
  let quote = "";
  let slashes = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    const delimits = escaped ? slashes % 4 === 1 : slashes % 2 === 0;
    slashes = 0;
    if (char === '"' || char === "'") {
      if (delimits && (quote === "" || quote === char)) quote = quote === "" ? char : "";
    } else if (quote === "") {
      if (char === "[" || char === "{") depth += 1;
      else if ((char === "]" || char === "}") && (depth -= 1) === 0) return index + 1;
    }
  }
  return text.length;
}

function redactCookieBlocks(text) {
  let out = "";
  let done = 0;
  for (const match of text.matchAll(COOKIE_BLOCK_RE)) {
    const start = match.index + match[0].length;
    if (start < done) continue;
    const escaped = match[1].includes('\\"');
    out += text.slice(done, start) + REDACTED;
    done = blockEnd(text, start, escaped);
  }
  return out + text.slice(done);
}

// Where a header starting at `start` ends: at the quote closing the string it
// sits in (`quote`, after `level` backslashes), else at the end of the line.
function headerEnd(text, start, quote, level) {
  let slashes = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\r" || char === "\n") return index;
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    if (char === quote && (level === 0 ? slashes % 2 === 0 : slashes % 4 === level)) {
      AFTER_STRING_RE.lastIndex = index + 1;
      if (AFTER_STRING_RE.test(text)) return index - level;
    }
    slashes = 0;
  }
  return text.length;
}

function redactCookieHeaders(text) {
  let out = "";
  let done = 0;
  for (const match of text.matchAll(COOKIE_RE)) {
    const [whole, prefix, quoted] = match;
    if (match.index < done) continue;
    const start = match.index + prefix.length;
    out += text.slice(done, start);
    if (quoted !== undefined) {
      out += redactValue(quoted);
      done = match.index + whole.length;
      continue;
    }
    // A quote before the name opens a string, unless the name is a quoted key.
    const before = text[match.index - 1];
    const inString = (before === '"' || before === "'") && !/["']/.test(prefix);
    const level = inString && text[match.index - 2] === "\\" ? 1 : 0;
    out += REDACTED;
    done = headerEnd(text, start, inString ? before : "", level);
  }
  return out + text.slice(done);
}

const replacePair = (_match, name, separator, value) => `${name}${separator}${redactValue(value)}`;

// Whether the unlabelled neighbour of a header name is its value rather than
// another entry of a list of names. A cookie holds `=`; an Authorization value
// names a scheme or `closes` the pair.
function isHeaderValue(name, value, closes) {
  if (/cookie/i.test(name)) return value.includes("=");
  if (HEADER_ONLY_RE.test(value)) return false;
  return closes || /^(?:Basic|Bearer|Token|ApiKey)\s/i.test(value);
}

function replaceHeaderPair(match, prefix, quote, valueKey, value, closing) {
  const inner = value.slice(quote.length, -quote.length);
  const secret = valueKey !== undefined || isHeaderValue(prefix, inner, closing !== undefined);
  return secret ? `${prefix}${redactValue(value)}` : match;
}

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

// The name may begin with the letter of an escape, as in `\nprimaryKey`.
function replaceKeyPair(match, name, separator, value, offset, text) {
  const escaped = text[offset - 1] === "\\" && /^[nrtfv]/.test(name);
  const plain =
    isPlainKeyName(name) ||
    (escaped &&
      !/secret|token|passw|auth|private|api/i.test(name) &&
      isPlainKeyName(name.slice(1)));
  return plain ? match : replacePair(match, name, separator, value);
}

function redactString(value) {
  const text = redactCookieBlocks(value.replace(HEADER_PAIR_RE, replaceHeaderPair))
    .replace(AUTH_HEADER_RE, (_match, prefix) => `${prefix}${REDACTED}`)
    .replace(BEARER_RE, `Bearer ${REDACTED}`);
  return redactCookieHeaders(text)
    .replace(FLAG_ELEMENT_RE, replacePair)
    .replace(FLAG_RE, replacePair)
    .replace(ASSIGNMENT_RE, replaceKeyPair)
    .replace(CAMEL_KEY_RE, replaceKeyPair)
    .replace(URL_PASSWORD_RE, `$1${REDACTED}@`)
    .replace(URL_TOKEN_RE, `$1${REDACTED}@`);
}

// `secret` is set once a field name marks its whole value as a credential.
// Booleans and null stay: they carry no secret.
function redact(value, secret = false) {
  if (typeof value === "string") {
    if (!secret) return redactString(value);
    return value.length > 0 ? REDACTED : value;
  }
  if (secret && typeof value === "number") return REDACTED;
  if (Array.isArray(value))
    return value.map((item, index) => {
      // `["--token", value]`: the flag marks the element after it.
      const flag = value[index - 1];
      const marked =
        typeof flag === "string" &&
        FLAG_ONLY_RE.test(flag) &&
        !(typeof item === "string" && item.startsWith("--"));
      // `["Cookie", value]`, or raw headers: names at even indexes.
      const paired =
        index % 2 === 1 &&
        typeof flag === "string" &&
        HEADER_ONLY_RE.test(flag) &&
        (typeof item !== "string" || isHeaderValue(flag, item, value.length === 2));
      return redact(item, secret || marked || paired);
    });
  if (value && typeof value === "object") {
    const out = {};
    const isHeader = [value.name, value.key].some(
      (name) => typeof name === "string" && HEADER_ONLY_RE.test(name),
    );
    for (const [key, inner] of Object.entries(value))
      out[key] = redact(
        inner,
        secret || SECRET_FIELD_RE.test(key) || (isHeader && key === "value"),
      );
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
  const record = redact({ ...entry, ts, kind, label });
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
