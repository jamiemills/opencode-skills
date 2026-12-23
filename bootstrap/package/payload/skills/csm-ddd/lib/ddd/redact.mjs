"use strict";

import { SECRET_TOKEN_FAMILIES, spanMatcher } from "./token-families.mjs";

// A slash preceded by a path-segment character (or by an earlier redaction
// marker) continues a relative path; it does not start an absolute one.
const PATH_START_RE = /(?:[A-Za-z]:\\|(?<![\p{L}\p{N}/_.\-)\]+@%]|<redacted-[a-z]+>)\/(?!\/))/u;
// Well-known absolute roots are also redacted after punctuation other than "/"
// and after non-ASCII letters ("-d @/home/..."). Apart from /Users, "./" and
// "../" stay relative. ROOTED_PATH_RE needs a slash after the root name, so the
// bare import alias "@/data" stays readable ("@/data/x" does not). PATH_START_RE
// still redacts a bare "/home", unless its slash follows a letter, a digit, a
// redaction marker or one of / _ . - ) ] + @ %: "@/home" is left as is, and
// names only a system directory. ("@/app/x" is readable because "app" is not a
// listed root.)
const ROOTED_PATH_RE =
  /(?<![A-Za-z0-9/])(?:\/Users\/|(?<!(?<![\p{L}\p{N}_.-])\.{1,2})\/(?:home|root|private|tmp|var|etc|opt|usr|Volumes|mnt|srv|data|workspaces?|Library|Applications|System|nfs|builds|run|proc|nix)\/)/u;
const ABSOLUTE_PATH_RE = new RegExp(
  `(?:${PATH_START_RE.source}[^\\s"'\`,;)\\]]+|${ROOTED_PATH_RE.source}[^\\s"'\`,;)\\]]*)`,
  "gu",
);
// A file URL names a local or shared path; web URLs are left alone.
const FILE_URL_RE = /(?<![A-Za-z0-9+.-])file:\/+[^\s"'`,;)\]]+/giu;
// UNC paths: \\server\share, \\?\ and \\.\ forms, and the same with every
// backslash doubled by JSON escaping. A literal \n, \r or \t may precede one.
// Text shaped like \\x\y, including some escaped newlines and regex source, is
// redacted too; the rule errs towards removing text because a one-letter host
// name is valid.
const UNC_PATH_RE =
  /(?:(?<![\p{L}\p{N}\\])|(?<=\\[nrt]))(?:\\{4}(?:\?|[\p{L}\p{N}_.$@-]+)\\{2}|\\{2}(?:\?|[\p{L}\p{N}_.$@-]+)\\)[\p{L}\p{N}_$?{%~-][^\s"'`,;)\]]*/gu;
// Further UNC forms: after the leading backslashes, a single forward slash
// between host and share, or a share name that starts with punctuation; after
// four or more (an even number, as escaping produces), also an even number of
// backslashes between them. This runs after the other path rules, so that it
// cannot split a drive path they remove whole.
// The pattern is the definition of what counts. Some examples of text that is
// left in clear wholly or in part:
// - three, five or any other odd number of leading backslashes above one;
// - two leading backslashes and two or more backslashes as the separator
//   (\\srv\\share);
// - four or more leading backslashes and an odd number as the separator;
// - a separator of two or more characters that includes a forward slash;
// - forward slashes in front (//srv/share): it reads like a URL without a
//   scheme, or a comment;
// - a share name starting with a space, quote, apostrophe, backtick, comma,
//   semicolon, ")", "]", ":", "*", "<", ">" or "|";
// - a host name holding anything but letters, digits and _ . $ @ - (a lone "?"
//   is accepted), such as "+", "~", "%", a space, a bracketed IPv6 address or a
//   separate combining mark;
// - a path glued to a letter or digit in front, and a host with no share;
// - whatever follows a space, quote, apostrophe, backtick, comma, semicolon,
//   ")" or "]" inside a path: every path rule stops there;
// - a backslash written in another encoding, such as %5C, \u005c, \x5c,
//   &#92; or the full-width character.
const UNC_VARIANT_RE =
  /(?:(?<![\p{L}\p{N}\\])|(?<=\\[nrt]))(?:(?:\\{2}){2,}(?:\?|[\p{L}\p{N}_.$@-]+)(?:(?:\\{2})+|\/)|\\{2}(?:\?|[\p{L}\p{N}_.$@-]+)[\\/])[^\s\\/"'`,;)\]:*<>|][^\s"'`,;)\]]*/gu;
// The lookbehind allows one attempt per run of address characters, so a long run
// stays linear. An address can also start where the previous one ended, inside
// such a run, so that one position is tried with the sticky form first.
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const ADJACENT_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/y;
const SECRET_TOKEN_RE =
  /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;
// An assignment to a secret-named variable, tried at a line start (see
// redactAssignments). The lookahead finds the keyword once, so a long name stays
// linear.
const ASSIGN_SECRET_RE =
  /\s*(?=[A-Z0-9_]*?(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY))[A-Z0-9_]+\s*=\s*(.+)$/my;
const LINE_START_RE = /^/gm;
const BLANK_RUN_RE = /\s*/y;
const WEBHOOK_TOKEN_RE =
  /https?:\/\/hooks\.[^/\s]+\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9_-]{8,}/g;
const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
// "sk-" is matched alone here; redactPrefixedTokens reads what follows it.
const PREFIXED_TOKEN_RE =
  /(?<![A-Za-z0-9])(?:(sk-)|glpat-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{30,}|github_pat_[A-Za-z0-9_]{22,}|gh[pousr]_[A-Za-z0-9]{20,})/g;
const TOKEN_RUN_RE = /[A-Za-z0-9_-]*/y;
const AUTHORIZATION_RE =
  /(\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"',;]+/gi;
// Bare "Bearer x": require a digit or real length so prose is left alone.
const BEARER_RE =
  /(\bbearer\s+)(?=[A-Za-z._~+/=-]*[0-9]|[A-Za-z0-9._~+/=-]{24})[A-Za-z0-9._~+/=-]{8,}/gi;
const LABELLED_SECRET_RE =
  /((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]{0,40}["']?[ \t]*[:=][ \t]*)("[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi;
const HANDLE_RE = /@[A-Za-z0-9][A-Za-z0-9_.-]{1,63}/g;

export const PRIVACY_LIMITS = Object.freeze({
  maxStringBytes: 4096,
  maxCollectionItems: 200,
  maxDepth: 8,
});

function redactEmails(text) {
  let out = "";
  let end = 0;
  for (;;) {
    ADJACENT_EMAIL_RE.lastIndex = end;
    let match = ADJACENT_EMAIL_RE.exec(text);
    if (!match) {
      EMAIL_RE.lastIndex = end;
      match = EMAIL_RE.exec(text);
    }
    if (!match) return out + text.slice(end);
    out += `${text.slice(end, match.index)}<redacted-email>`;
    end = match.index + match[0].length;
  }
}

// An "sk-" token needs 16 or more token characters with a capital or a digit
// among them. When one "sk-" fails that, so does every later one in the same run,
// so each run is read once.
function redactPrefixedTokens(text) {
  let out = "";
  let end = 0;
  let deadEnd = 0;
  PREFIXED_TOKEN_RE.lastIndex = 0;
  for (let match; (match = PREFIXED_TOKEN_RE.exec(text));) {
    let stop = PREFIXED_TOKEN_RE.lastIndex;
    if (match[1]) {
      if (match.index < deadEnd) continue;
      TOKEN_RUN_RE.lastIndex = stop;
      const [run] = TOKEN_RUN_RE.exec(text);
      stop += run.length;
      if (run.length < 16 || !/[A-Z0-9]/.test(run)) {
        deadEnd = stop;
        continue;
      }
      PREFIXED_TOKEN_RE.lastIndex = stop;
    }
    out += `${text.slice(end, match.index)}<redacted-secret>`;
    end = stop;
  }
  return out + text.slice(end);
}

// Every line start in one run of blank lines leads to the same attempt, so only
// the first is tried: retrying each of them is quadratic.
function redactAssignments(text) {
  let out = "";
  let end = 0;
  let from = 0;
  for (;;) {
    LINE_START_RE.lastIndex = from;
    const line = LINE_START_RE.exec(text);
    if (!line) return out + text.slice(end);
    ASSIGN_SECRET_RE.lastIndex = line.index;
    const match = ASSIGN_SECRET_RE.exec(text);
    if (match) {
      const [whole, value] = match;
      const kept = whole.slice(0, whole.indexOf(value));
      out += `${text.slice(end, line.index)}${kept}<redacted-secret>`;
      end = from = ASSIGN_SECRET_RE.lastIndex;
    } else {
      BLANK_RUN_RE.lastIndex = line.index;
      BLANK_RUN_RE.exec(text);
      from = BLANK_RUN_RE.lastIndex + 1;
    }
  }
}

export function redactText(text) {
  let out = String(text);
  // Secrets go first: path, email and handle rules would otherwise consume part
  // of a value and leave the rest behind.
  out = out.replace(PRIVATE_KEY_BLOCK_RE, "<redacted-secret>");
  out = out.replace(AUTHORIZATION_RE, "$1<redacted-secret>");
  out = out.replace(BEARER_RE, "$1<redacted-secret>");
  out = redactPrefixedTokens(out);
  out = out.replace(SECRET_TOKEN_RE, "<redacted-secret>");
  for (const { re } of SECRET_TOKEN_FAMILIES) {
    out = out.replace(spanMatcher(re), "<redacted-secret>");
  }
  out = out.replace(WEBHOOK_TOKEN_RE, "<redacted-secret>");
  out = out.replace(LABELLED_SECRET_RE, "$1<redacted-secret>");
  out = out.replace(FILE_URL_RE, "<redacted-path>");
  out = out.replace(UNC_PATH_RE, "<redacted-path>");
  out = out.replace(ABSOLUTE_PATH_RE, "<redacted-path>");
  out = out.replace(UNC_VARIANT_RE, "<redacted-path>");
  out = redactEmails(out);
  out = out.replace(HANDLE_RE, "<redacted-identity>");
  return redactAssignments(out);
}

function boundedText(value, limits) {
  let text = redactText(value);
  if (Buffer.byteLength(text, "utf8") <= limits.maxStringBytes) return text;
  const suffix = "<redacted-oversize>";
  const budget = Math.max(0, limits.maxStringBytes - Buffer.byteLength(suffix, "utf8"));
  // Cut once on a character boundary: trimming one unit at a time is quadratic.
  const bytes = Buffer.from(text, "utf8");
  let end = budget;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.toString("utf8", 0, end)}${suffix}`;
}

function serializeValue(value, limits, depth, seen) {
  if (typeof value === "string") return boundedText(value, limits);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object" || depth >= limits.maxDepth || seen.has(value)) {
    return "<redacted-unsupported>";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, limits.maxCollectionItems)
      .map((item) => serializeValue(item, limits, depth + 1, seen));
  }
  const out = {};
  for (const [key, item] of Object.entries(value).slice(0, limits.maxCollectionItems)) {
    out[boundedText(key, limits)] = serializeValue(item, limits, depth + 1, seen);
  }
  seen.delete(value);
  return out;
}

// The single funnel for values that can cross into a DDD report or graph.
export function serializePrivacy(value, options = {}) {
  const limits = { ...PRIVACY_LIMITS, ...options };
  return serializeValue(value, limits, 0, new WeakSet());
}

// Artifact collections are already bounded by the scan caps. Dropping items
// here would leave claims and evidence that refer to records no longer present.
export function serializeArtifact(value) {
  return serializePrivacy(value, { maxCollectionItems: Number.MAX_SAFE_INTEGER });
}

export function containsAbsoluteRootPath(text) {
  const hit = String(text).match(/^(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|etc|opt|usr)\/)/m);
  return hit !== null;
}

export function redactEvidenceRecords(records) {
  return serializeArtifact(records);
}
