// Sanitized reporter and error boundary — T224.
//
// Owned by T224. The diagnostic surface for the CLI and the canonical pipeline.
//
//   - `sanitizeText` applies the `REDACTIONS` patterns, then the T206
//     `assertPrivacySafe` gate, and returns `[redacted]` for a result the gate
//     rejects. Patterns can miss a value.
//   - `createReporter` passes each line through `sanitize`; its `error` and
//     `warning` methods write to stderr.
//   - `installSanitizedStdio` wraps `process.stdout.write` and
//     `process.stderr.write` with `sanitize`, so later calls to those two
//     (for example the survey banner) pass through it. It returns a restore
//     function.
//   - `printCliError` in `scripts/scan.mjs` holds the stderr write saved before
//     the guard and goes round it. It prints the argument, path and
//     configuration errors and the `--verbose` notices, the trace path among
//     them.
//   - `formatError` gives the error name and the sanitized message, without the
//     stack.
//
// ESM only. Zero npm deps. node: builtins only. The module never performs
// filesystem, network, or child-process access itself.

import { assertPrivacySafe } from "../shared/privacy.mjs";
import { SECRET_TOKEN_FAMILIES, spanMatcher } from "../shared/token-families.mjs";

export const REDACTED = "[redacted]";

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const POSIX_ABSOLUTE =
  /(^|[\s"'=(])\/(?!\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%+-]+)*/g;
const POSIX_DOUBLE_SLASH =
  /(^|[\s"'=(])\/\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%+-]+)*/g;
const WINDOWS_ABSOLUTE = /(^|[\s"'=(])[A-Za-z]:[\\/][^\s"'<>]*/g;
const UNC_PATH = /(^|[\s"'=(])(?:\\\\|\\\\\\\\)[^\\\s]+(?:\\|\\\\)[^\s"'<>]+/g;
const SECRET =
  /(?:-----BEGIN[ ](?:RSA |EC |OPENSSH )?PRIVATE[ ]KEY-----|\b(?:bearer|password|passwd|secret|token|api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|session)\s*[:=]\s*\S+|\b[a-z][a-z0-9_-]*_token\s*[:=]\s*\S+|\b(?:gh[opusr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b)/gi;
const URL_CREDENTIAL = /\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@/gi;
const OWNER_IDENTITY = /(^|[\s"'])@[A-Za-z0-9][A-Za-z0-9_-]{1,38}\b/g;
const COMMIT_SUBJECT = /^(?:commit subject|subject):\s*\S/gi;

// The patterns of `REDACTIONS` are applied in order; each returns a literal
// replacement. See SKILL.md,
// "What span redaction hides, and what it does not".
const REDACTIONS = Object.freeze([
  (text) => text.replace(URL_CREDENTIAL, REDACTED),
  (text) => text.replace(EMAIL, REDACTED),
  (text) => text.replace(SECRET, REDACTED),
  // F-025: span redaction for the deep scanner's token families (JWT, Slack,
  // Stripe, NPM, GitHub, AWS, ...), one replacement per match of
  // `SECRET_TOKEN_FAMILIES`. See SKILL.md,
  // "What span redaction hides, and what it does not".
  ...SECRET_TOKEN_FAMILIES.map(
    ({ re }) =>
      (text) =>
        text.replace(spanMatcher(re), REDACTED),
  ),
  (text) => text.replace(COMMIT_SUBJECT, REDACTED),
  (text) => text.replace(POSIX_DOUBLE_SLASH, (_match, boundary) => `${boundary}${REDACTED}`),
  (text) => text.replace(UNC_PATH, (_match, boundary) => `${boundary}${REDACTED}`),
  (text) => text.replace(WINDOWS_ABSOLUTE, (_match, boundary) => `${boundary}${REDACTED}`),
  (text) => text.replace(POSIX_ABSOLUTE, (_match, boundary) => `${boundary}${REDACTED}`),
  (text) => text.replace(OWNER_IDENTITY, (_match, boundary) => `${boundary}${REDACTED}`),
]);

export function sanitizeText(value) {
  const text = String(value);
  if (text.length === 0) return text;
  let result = text;
  for (const redact of REDACTIONS) {
    result = redact(result);
  }
  try {
    assertPrivacySafe(result);
    return result;
  } catch {
    return REDACTED;
  }
}

// Scoped package references (`@scope/pkg`, `@scope/pkg@spec`, and bare scope
// labels like `@typescript-eslint`) are legitimate structured content, which the
// OWNER_IDENTITY pattern also matches. `sanitizeStructuredText` masks those spans,
// calls `sanitizeText` on the remainder, restores the spans, then calls the
// secret-shaped redactions on the restored text, masked spans (e.g.
// `@evil/ghp_...`) included. See SKILL.md,
// "What span redaction hides, and what it does not".
const SCOPED_PACKAGE_NAME = /@[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~-]*)?/g;
const SCOPED_NAME_PLACEHOLDER = /\u0000(\d+)\u0000/g;

export function sanitizeStructuredText(value) {
  const text = String(value);
  if (text.length === 0) return text;
  const spans = [];
  const masked = text.replace(SCOPED_PACKAGE_NAME, (match) => {
    spans.push(match);
    return `\u0000${spans.length - 1}\u0000`;
  });
  let result = sanitizeText(masked);
  result = result.replace(
    SCOPED_NAME_PLACEHOLDER,
    (_match, index) => spans[Number(index)] ?? REDACTED,
  );
  let secretCleaned = result
    .replace(URL_CREDENTIAL, REDACTED)
    .replace(EMAIL, REDACTED)
    .replace(SECRET, REDACTED);
  for (const { re } of SECRET_TOKEN_FAMILIES) {
    secretCleaned = secretCleaned.replace(spanMatcher(re), REDACTED);
  }
  return secretCleaned;
}

export function formatError(error) {
  if (error === null || error === undefined) return "Scan failed: unknown error";
  const name = typeof error?.name === "string" && error.name.length > 0 ? error.name : "Error";
  const message = typeof error?.message === "string" ? error.message : String(error);
  return `${name}: ${sanitizeText(message)}`;
}

function isGuarded(stream, guard) {
  return typeof stream?.write === "function" && stream.write === guard;
}

function guardWrite(stream, sanitize) {
  if (stream === null || stream === undefined || typeof stream.write !== "function") return null;
  const originalWrite = stream.write.bind(stream);
  const guarded = function guardedWrite(chunk, encoding, callback) {
    let enc = encoding;
    let cb = callback;
    if (typeof enc === "function") {
      cb = enc;
      enc = undefined;
    }
    const text = Buffer.isBuffer(chunk) ? chunk.toString(enc || "utf8") : String(chunk);
    return originalWrite(sanitize(text), enc, cb);
  };
  return {
    guarded,
    restore: () => {
      stream.write = originalWrite;
    },
  };
}

/**
 * Wrap `process.stdout.write` and `process.stderr.write` so that their text goes
 * through `sanitize`. Returns a `restore()` function.
 */
export function installSanitizedStdio({
  out = process.stdout,
  err = process.stderr,
  sanitize = sanitizeText,
} = {}) {
  const restored = [];
  const install = (stream) => {
    if (!isGuarded(stream, sanitize)) {
      const wrapped = guardWrite(stream, sanitize);
      if (wrapped !== null) {
        stream.write = wrapped.guarded;
        restored.push(wrapped.restore);
      }
    }
  };
  install(out);
  install(err);
  return Object.freeze({
    restore() {
      for (const restore of restored.splice(0)) restore();
    },
  });
}

/**
 * Create a diagnostic reporter bound to the given streams. Each method passes one
 * line through `sanitize` and writes it; `error` writes to stderr.
 */
export function createReporter({
  out = process.stdout,
  err = process.stderr,
  sanitize = sanitizeText,
} = {}) {
  const writeOut = (line) => {
    out.write(`${sanitize(String(line))}\n`);
  };
  const writeErr = (line) => {
    err.write(`${sanitize(String(line))}\n`);
  };
  return Object.freeze({
    info(line) {
      writeOut(line);
    },
    phase(line) {
      writeOut(line);
    },
    progress(line) {
      writeOut(line);
    },
    observation(line) {
      writeOut(line);
    },
    note(line) {
      writeOut(line);
    },
    inferred(line) {
      writeOut(line);
    },
    coverage(line) {
      writeOut(line);
    },
    error(line) {
      writeErr(line);
    },
    warning(line) {
      writeErr(line);
    },
  });
}

export const DEFAULT_REPORTER = createReporter();
