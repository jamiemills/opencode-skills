import { isDeepStrictEqual } from "node:util";

import {
  assertDataOnly,
  compareAscii,
  deepFreeze,
  EVIDENCE_LIMITS,
  validateEvidenceList,
} from "../contracts/evidence.mjs";
import { SECRET_TOKEN_FAMILIES } from "./token-families.mjs";

export const PRIVACY_LIMITS = deepFreeze({
  maxDepth: 16,
  maxItems: 4096,
  maxNodes: 20_000,
  maxString: 2048,
});

// A retina asset suffix (`logo@2x.png`) is not an address; a domain that only
// starts like one (`@2x.example.com`, `@2x.png.example.com`) still is. The
// image extension must end the token.
const RETINA_IMAGE =
  /\d+x\.(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Gg][Ii][Ff]|[Ww][Ee][Bb][Pp])(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/;
const EMAIL = new RegExp(
  String.raw`\b[A-Z0-9._%+-]+@(?!${RETINA_IMAGE.source})[A-Z0-9.-]+\.[A-Z]{2,}\b`,
  "i",
);
const POSIX_ABSOLUTE =
  /(?:^|[\s"'=(])\/(?!\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%+-]+)*/;
const POSIX_DOUBLE_SLASH =
  /(?:^|[\s"'=(])\/\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%+-]+)*/;
const WINDOWS_ABSOLUTE = /(?:^|[\s"'=(])[A-Za-z]:[\\/][^\s"'<>]*/;
const UNC_PATH = /(?:^|[\s"'=(])(?:\\\\|\\\\\\\\)[^\\\s]+(?:\\|\\\\)[^\s"'<>]+/;
// After `Authorization: <scheme>` every literal is a credential, however short;
// only placeholders and the prose word "authentication" are exempt.
// A `*_token` name is tried only at its first possible start in a run of name
// characters (the lookbehind). The earlier start matches whenever a later one
// would, and ends at the same place, so no match is lost and `a-a-a-…` stays
// linear. It does not look back past a key block header: that match ends inside
// a run, where the next one may begin.
const SECRET =
  /(?:-----BEGIN[ ](?:RSA |EC |OPENSSH )?PRIVATE[ ]KEY-----|\b(?:bearer|password|passwd|secret|token|api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|session)\s*[:=]\s*\S+|\b(?=[a-z])(?<!\b[a-z](?:[a-z0-9_-](?<!PRIVATE[ ]KEY-----))*?)[a-z][a-z0-9_-]*_token\s*[:=]\s*\S+|\b(?:gh[opusr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b|authorization["']?\s*[:=]\s*["'`]?(?:bearer|basic|token)\s+(?:["'](?=[^\s"'`,;)+]))?(?!<[^<>\n]{0,64}>|\$[A-Za-z_{(]|authentication(?![A-Za-z0-9_~+/=-]))[^\s"'`\\]+)/i;
const URL_CREDENTIAL = /\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@/i;
const OWNER_IDENTITY = /(?:^|[\s"'])@[A-Za-z0-9][A-Za-z0-9_-]{1,38}\b/;
const PERSONAL_NAME = /\b[A-Z][a-z]{1,30}\s+[A-Z][a-z]{1,30}\b/;
const COMMIT_SUBJECT = /^(?:commit subject|subject):\s*\S/i;
const SENSITIVE_FIELD =
  /^(?:author|authors|codeowners?|codeFlows?|contact|contacts|credential|credentials|downloadUrl|email|emails|hash|hashes|identity|identities|message|name|owner|rawResult|serialNumber|snippet|subject|token|vcsUrl)$/i;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/@+%-]{0,255}$/;
const SCOPED_PACKAGE_NAME = /^@[A-Za-z0-9~][A-Za-z0-9._~-]*\/[A-Za-z0-9~_][A-Za-z0-9._~-]*$/;
// ESLint rule ids may nest: `@scope/plugin/rule`.
const SCOPED_RULE_ID = /^@[A-Za-z0-9~][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9~_][A-Za-z0-9._~-]*)+$/;
const SAFE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/;

export class PrivacyError extends TypeError {
  constructor(code, message) {
    super(`Privacy validation failed: ${message}`);
    this.name = "PrivacyError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new PrivacyError(code, message);
}

function boundedData(value, overrides = {}) {
  try {
    assertDataOnly(value, PrivacyError, {
      maxArray: overrides.maxArray ?? PRIVACY_LIMITS.maxItems,
      maxDepth: overrides.maxDepth ?? PRIVACY_LIMITS.maxDepth,
      maxNodes: overrides.maxNodes ?? PRIVACY_LIMITS.maxNodes,
      maxObjectKeys: overrides.maxObjectKeys ?? 256,
      maxString: overrides.maxString ?? PRIVACY_LIMITS.maxString,
    });
  } catch (error) {
    if (error instanceof PrivacyError) throw error;
    fail("INVALID_DATA", "input must contain plain bounded data");
  }
}

function sensitiveText(value) {
  return (
    EMAIL.test(value) ||
    POSIX_ABSOLUTE.test(value) ||
    POSIX_DOUBLE_SLASH.test(value) ||
    WINDOWS_ABSOLUTE.test(value) ||
    UNC_PATH.test(value) ||
    SECRET.test(value) ||
    URL_CREDENTIAL.test(value) ||
    OWNER_IDENTITY.test(value) ||
    PERSONAL_NAME.test(value) ||
    COMMIT_SUBJECT.test(value) ||
    // F-025: the redactor vocabulary is unified with the deep scanner's token
    // families (JWT, Slack, Stripe, NPM, GitHub, AWS, ...) — a family the
    // scanner detects must never pass through the sanitizer unredacted.
    SECRET_TOKEN_FAMILIES.some(({ re }) => re.test(value))
  );
}

function sensitiveNonPathText(value) {
  return (
    EMAIL.test(value) ||
    POSIX_DOUBLE_SLASH.test(value) ||
    WINDOWS_ABSOLUTE.test(value) ||
    UNC_PATH.test(value) ||
    SECRET.test(value) ||
    URL_CREDENTIAL.test(value) ||
    OWNER_IDENTITY.test(value) ||
    PERSONAL_NAME.test(value) ||
    COMMIT_SUBJECT.test(value) ||
    SECRET_TOKEN_FAMILIES.some(({ re }) => re.test(value))
  );
}

function walkStrings(value, visit) {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") visit(current);
    else if (current !== null && typeof current === "object") {
      for (const [key, child] of Object.entries(current)) {
        if (SENSITIVE_FIELD.test(key))
          fail("SENSITIVE_FIELD", "input contains a prohibited sensitive field");
        stack.push(child);
      }
    }
  }
}

export function assertPrivacySafe(value, limits) {
  boundedData(value, limits);
  walkStrings(value, (text) => {
    if (sensitiveText(text)) fail("SENSITIVE_VALUE", "input contains prohibited sensitive data");
  });
  return value;
}

// F-026: value-level privacy policy for the ten legacy dimension models.
//
// Legacy models legitimately carry keys that trip the full field policy
// (`name`, `path`, `message`, `owner`, ...), label strings that look like
// personal names ("Basic Auth URL"), bare scopes and scoped package names
// (`@typescript-eslint`, `@scope/pkg`), emails embedded in repo-relative paths
// (`docs/alice@example.test.md`), and pre-render secret shapes that the
// write-path sanitizer redacts at render time — so the full assertPrivacySafe
// gate cannot run over them. This structural gate enforces the ONE invariant
// every legacy model documents: repository-relative paths only. Absolute host
// paths (POSIX/Windows/UNC/double-slash) are rejected; underscore-prefixed
// keys are internal scanner state, never report content; everything else is
// the F-025-unified render redactor's job. Keys are never inspected; object
// shape, depth, and size still pass the node budget.
function legacySensitiveValue(text) {
  return (
    POSIX_ABSOLUTE.test(text) ||
    POSIX_DOUBLE_SLASH.test(text) ||
    WINDOWS_ABSOLUTE.test(text) ||
    UNC_PATH.test(text)
  );
}

function walkLegacyValues(value, visit) {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") visit(current);
    else if (current !== null && typeof current === "object") {
      for (const [key, child] of Object.entries(current)) {
        // F-026 allowlist: underscore-prefixed keys are internal scanner
        // working state (e.g. architecture `layers._repoPath`), never report
        // content — they are skipped so host paths stored there are not
        // treated as a report leak.
        if (key.startsWith("_")) continue;
        stack.push(child);
      }
    }
  }
}

export function assertLegacyPrivacySafe(value) {
  // NOTE: no boundedData here — legacy models can be large by design (e.g. a
  // 560-module architecture inventory with a C4 diagram), and the node budget
  // would false-positive. The value walk itself is the F-026 check; legacy
  // models are internally bounded by their scanners.
  walkLegacyValues(value, (text) => {
    if (legacySensitiveValue(text))
      fail("SENSITIVE_VALUE", "input contains prohibited sensitive data");
  });
  return value;
}

// F-02: span redaction for the persisted NORMS.json artifact. Unlike the render
// redactors it keeps ordinary text (labels, scoped names, long diagrams) and
// replaces only secret, email, URL-credential and absolute-path spans.
const global = (re) => new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);

const ABSOLUTE_PATH_SPANS = Object.freeze(
  [POSIX_DOUBLE_SLASH, UNC_PATH, WINDOWS_ABSOLUTE, POSIX_ABSOLUTE].map((re) => [
    global(re),
    // The patterns consume the boundary character before the path; keep it.
    (match) => `${/^[\s"'=(]/.test(match) ? match[0] : ""}[redacted]`,
  ]),
);

const redacted = () => "[redacted]";

// Key blocks, URL userinfo and query, and addresses: first in both lists.
const LEADING_SPANS = Object.freeze([
  [
    /-----BEGIN[ ](?:[A-Z]+ )?PRIVATE[ ]KEY-----[\s\S]*?(?:-----END[ ](?:[A-Z]+ )?PRIVATE[ ]KEY-----|$)/g,
    redacted,
  ],
  // URL userinfo (password or bare token), then query and fragment.
  [/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#"'<>\\]+@/gi, (_match, scheme) => scheme],
  // A URL is tried only where no earlier one sits in the same run of base
  // characters: that one matches whenever the later one would, over the same
  // text. A match ends before a character no base holds.
  [
    /\b(?=https?:\/\/)(?<!\bhttps?:\/\/[^\s"'<>?#)\]`]*?)(https?:\/\/[^\s"'<>?#)\]`]+)[?#][^\s"'<>)\]`]*/gi,
    (_match, base) => base,
  ],
  // `git@host:` is a transport user, not a person; `name@2x.png` is an asset.
  [
    /(?<![A-Za-z0-9._%+-])(?!git@[A-Za-z0-9.-]+:)[A-Za-z0-9._%+-]+@(?!\d+x\.)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    redacted,
  ],
]);
const SECRET_SPAN = Object.freeze([global(SECRET), redacted]);
// Token shapes, last in both lists.
const TOKEN_SPANS = Object.freeze([
  // Unanchored token shapes: file names glue `_suffix` onto a token.
  [
    /(?:gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|(?:AKIA|ASIA)[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,})/g,
    redacted,
  ],
  // "Basic Auth URL" is covered by the userinfo rule; its `[^:]+` spans prose.
  ...SECRET_TOKEN_FAMILIES.filter(({ name }) => name !== "Basic Auth URL").map(({ re }) => [
    global(re),
    redacted,
  ]),
]);

const SECRET_SPANS = Object.freeze([
  ...LEADING_SPANS,
  // X-F-2: passwords given on a command line. Not token families: they are
  // redacted, but too loose to report as findings. `mysql -p<password>` takes
  // no space (`-p dbname` prompts); quoted arguments and `\` line
  // continuations are stepped over. `-p3306:3306` is a container port mapping.
  [
    /(\b(?:mysql(?:dump|admin|import|check|show|slap|binlog|pump|sh|_upgrade)?|mariadb(?:-(?:dump|admin|import|check|show|slap|binlog|upgrade|backup))?|mariabackup)(?![\w-])(?:"[^"\n]{0,256}"|'[^'\n]{0,256}'|\\\r?\n|[^\n;&|"']){0,256}?(?:[ \t]|\\\r?\n)-p)(?!\d{1,5}:\d{1,5}(?:\/(?:tcp|udp))?(?![^\s"'`;&|<>()]))(?:"(?!\$)[^"\n]+"|'(?!\$)[^'\n]+'|\\"(?!\$)[^"\n]+?\\"|\\'(?!\$)[^'\n]+?\\'|[^\s"'`;&|<>()$[\]{}][^\s"'`;&|<>()]*)/g,
    (_match, command) => `${command}[redacted]`,
  ],
  // `--password=value`, a quoted value, a value after a `\` line continuation,
  // or a separate word that holds a digit or symbol, is closed by a quote or
  // backtick, or ends the command; "the --password flag to set" is prose.
  [
    /(--password(?:(?:=|[ \t]*)(?:\\\r?\n[ \t]*)+|=|[ \t]+(?=["']|[^\s"'`;&|]*[0-9!@#%^*+=~_]|[^\s"'`;&|]+(?:["'`](?![A-Za-z0-9_])|[ \t]*(?:$|[;&|]|-{1,2}[A-Za-z])))))(?:"(?!\$)[^"\n]+"|'(?!\$)[^'\n]+'|(?!\\\r?\n)[^\s"'`;&|<>()$[\]{}-][^\s"'`;&|<>()]*)/gm,
    (_match, option) => `${option}[redacted]`,
  ],
  // `"--password", "value"` in list text, the quotes escaped or not. Another
  // option name or a `$` reference after it is not a value.
  [
    /((\\{0,3})(["'])--password\2\3(?:\s|\\[nrt])*,(?:\s|\\[nrt])*\2\3)(?!\$|-{1,2}[A-Za-z][A-Za-z0-9-]*\2\3)(?:(?!\2\3)(?:\\[^\n]|[^\\\n]))+(?=\2\3)/g,
    (_match, lead) => `${lead}[redacted]`,
  ],
  SECRET_SPAN,
  // Header forms SECRET does not reach: escaped quotes, `headers["…"] =`,
  // `set("…", "…")` and the ApiKey scheme. Redaction only, never the gate.
  [
    /(authorization(?:\\{0,3}["'`])?(?:\]?\s*[:=]\s*(?:\\{0,3}["'`])?|(?<=["'`])\s*,\s*\\{0,3}["'`])(?:bearer|basic|token|apikey)\s+(?:\\{0,3}["'](?=[^\s"'`,;)+\\]))?)(?!<[^<>\n]{0,64}>|\$[A-Za-z_{(]|authentication(?![A-Za-z0-9_~+/=-]))[^\s"'`\\]+/gi,
    (_match, header) => `${header}[redacted]`,
  ],
  // `MY_PASSWORD=value cmd`: `\b` in SECRET fails after `_`, and a script
  // value needs no digit to be a secret.
  [
    /(?<![A-Za-z0-9_$])(?=[A-Z0-9_]*?(?:PASSWORD|PASSWD|SECRET|TOKEN|_PWD)(?![A-Z]))[A-Z0-9_]+=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`;&|$<{([][^\s"'`;&|]*|\((?![$"'()]|[A-Za-z_]\w*[.([])[^\s"'`;&|()]+)/g,
    redacted,
  ],
  // `my_password=value`: a literal only, not a `$` reference, a call or a
  // property access; spaces around `=` only before a quoted value.
  // An unquoted run that ends where a value may not (`<>{}()[],`) is taken
  // once, as `unended`, and put back as it was. A later name inside that run
  // would end there too, and no quote can follow its `=`, so none is lost and
  // `a_pwd=a_pwd=…{` stays linear.
  [
    /(?<![A-Za-z0-9_$])([a-z0-9_]*?_(?:password|pwd|secret)(?:=|[ \t]*=[ \t]*(?=["'])))(?:"(?!\$|<|\{\{)(?:\\[^\n]|[^"\\\n])+"|'(?!\$|<|\{\{)(?:\\[^\n]|[^'\\\n])+'|(?!(?:[A-Za-z_]\w*(?:\??\.|::|->)[A-Za-z_]|(?:None|null|nil|true|false|undefined)(?![\w-])))[^\s"'`;&|$<>{}()[\]=,][^\s"'`;&|<>{}()[\],]*(?:(?![^\s"'`;&|])|(?<unended>)))/g,
    (match, key, unended) => (unended === undefined ? `${key}[redacted]` : match),
  ],
  ...TOKEN_SPANS,
]);

const ARTIFACT_SPANS = Object.freeze([...SECRET_SPANS, ...ABSOLUTE_PATH_SPANS]);

// The floor: the narrower command-line and assignment rules that preceded the
// ones above. A wider rule can take the label of another secret (`token:`) as
// its value and so leave that secret in clear. Whatever these rules hide is
// therefore hidden too (see `redactOnce`). Widen SECRET_SPANS, not this list.
const FLOOR_SPANS = Object.freeze([
  ...LEADING_SPANS,
  [
    /(\b(?:mysql|mysqldump|mysqladmin|mariadb)(?![\w-])(?:"[^"\n]{0,256}"|'[^'\n]{0,256}'|[^\n;&|"']){0,256}?[ \t]-p)(?:"(?!\$)[^"\n]+"|'(?!\$)[^'\n]+'|[^\s"'`;&|<>()$[\]{}][^\s"'`;&|<>()]*)/g,
    (_match, command) => `${command}[redacted]`,
  ],
  [
    /(--password(?:=|[ \t]+(?=["']|[^\s"'`;&|]*[0-9!@#%^*+=~_]|[^\s"'`;&|]+[ \t]*(?:$|[;&|]|-{1,2}[A-Za-z]))))(?:"(?!\$)[^"\n]+"|'(?!\$)[^'\n]+'|[^\s"'`;&|<>()$[\]{}-][^\s"'`;&|<>()]*)/gm,
    (_match, option) => `${option}[redacted]`,
  ],
  SECRET_SPAN,
  [
    /(?<![A-Za-z0-9_$])(?=[A-Z0-9_]*?(?:PASSWORD|PASSWD|SECRET|TOKEN)(?![A-Z]))[A-Z0-9_]+=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`;&|$<{([][^\s"'`;&|]*)/g,
    redacted,
  ],
  ...TOKEN_SPANS,
  ...ABSOLUTE_PATH_SPANS,
]);

// CO-14: the email span above passes over every `@<n>x.` domain; all but a
// retina image are addresses. They are redacted only once the other spans have
// settled, so that the command-line, assignment, URL and path spans first see,
// and redact, the whole word around one.
const RETINA_LIKE_ADDRESS = new RegExp(
  String.raw`(?<![A-Za-z0-9._%+-])(?!git@[A-Za-z0-9.-]+:)[A-Za-z0-9._%+-]+@(?=\d+x\.)(?!${RETINA_IMAGE.source})[A-Za-z0-9.-]+\.[A-Za-z]{2,}`,
  "g",
);
const RETINA_SPANS = Object.freeze([...ARTIFACT_SPANS, [RETINA_LIKE_ADDRESS, redacted]]);

// A pattern may backtrack badly on input not tried here, and repository strings
// are unbounded. So a long string is cut into segments of whole lines, at most
// SEGMENT characters each, and a longer line is replaced outright. The seam
// check also reads the whole lines on both sides of each boundary.
//
// Three patterns were changed to try a name or a URL once in a run: the
// `*_token` name in SECRET, the URL query span, and the unquoted value of the
// lower-case assignment rule.
//
// What follows lists shapes that were tried, with what was measured. A line is
// the unit repeated a whole number of times, up to 2,000 or 8,000 characters,
// then the closing character if one is named, then a newline. Each figure is
// the time at 8,000 divided by the time at 2,000 (best of seven, a loaded
// laptop), for a string of one line and of 25 lines.
//
// Before those changes -> after them:
//   unit (closing)          1 line    25 lines
//   `a-`                    13 -> 4   27 -> 8
//   `sk-`                   14 -> 4   29 -> 8
//   `http://`               14 -> 4   28 -> 8
//   `a_pwd=` (`{`)          15 -> 4   30 -> 6
//   `a_secret=` (`,`)       15 -> 4   30 -> 6
//   `_pwd=` (`(`)           15 -> 4   30 -> 6
// Shapes those changes left as they were:
//   `a@2x.png-`             4         6
//   `mysql "<60 letters>" ` 6         12
//   `mysql"<120 letters>"`  8         15
const SEGMENT = 8192;
// Cross-line matches (`password:` then the value) are checked this far either
// side of a segment boundary.
const SEAM = 256;
const MAX_PASSES = 8;

function replaceSpans(text, spans) {
  let result = text;
  for (const [pattern, replacement] of spans) result = result.replace(pattern, replacement);
  return result;
}

// A traced text is `{ text, at }`. `at` says which input index each character
// had: a number for an untouched run starting there, so that clean text costs
// nothing, else one index per character, -1 for one a replacement wrote.
const written = (text) => ({ text, at: Array.from({ length: text.length }, () => -1) });

const indices = ({ text, at }) =>
  typeof at === "number" ? Array.from({ length: text.length }, (_, index) => at + index) : at;

const slice = ({ text, at }, start, end) => ({
  text: text.slice(start, end),
  at: typeof at === "number" ? at + start : at.slice(start, end),
});

function join(parts) {
  const text = parts.map((part) => part.text).join("");
  let next = parts[0]?.at;
  const untouched = parts.every((part) => {
    const follows = typeof part.at === "number" && part.at === next;
    next += part.text.length;
    return follows;
  });
  return { text, at: untouched ? (parts[0]?.at ?? 0) : parts.flatMap(indices) };
}

// `replaceSpans` on a traced text. Every replacement is a kept start of its
// match (a scheme, an option name; often nothing), then the marker or nothing.
function replaceTraced(traced, spans) {
  let current = traced;
  for (const [pattern, replacement] of spans) {
    // `search` costs far less than `matchAll`, which copies the pattern.
    if (current.text.search(pattern) < 0) continue;
    const parts = [];
    let done = 0;
    for (const match of current.text.matchAll(pattern)) {
      const next = replacement(...match);
      const kept = next.endsWith("[redacted]") ? next.length - "[redacted]".length : next.length;
      parts.push(slice(current, done, match.index + kept), written(next.slice(kept)));
      done = match.index + match[0].length;
    }
    current = join([...parts, slice(current, done)]);
  }
  return current;
}

// Whole lines grouped into segments; an over-long line is redacted outright.
function splitSegments(traced) {
  const result = [];
  let current = [];
  let length = 0;
  let start = 0;
  for (const raw of traced.text.split(/(?<=\n)/)) {
    const line =
      raw.length <= SEGMENT
        ? slice(traced, start, start + raw.length)
        : written(`[redacted]${raw.endsWith("\n") ? "\n" : ""}`);
    start += raw.length;
    if (length + line.text.length > SEGMENT) {
      result.push(join(current));
      current = [];
      length = 0;
    }
    current.push(line);
    length += line.text.length;
  }
  result.push(join(current));
  return result;
}

// At least SEAM characters either side of a boundary, widened to whole lines:
// a cut inside `src/foo` would read as the absolute path `/foo`.
function seamOf(before, after) {
  const start = before.lastIndexOf("\n", Math.max(0, before.length - SEAM)) + 1;
  const end = after.indexOf("\n", SEAM);
  return before.slice(start) + after.slice(0, end < 0 ? after.length : end + 1);
}

function redactPass(traced, spans) {
  if (traced.text.length <= SEGMENT) return replaceTraced(traced, spans);
  // The key-block pattern is linear and spans many lines: apply it unsplit.
  const parts = splitSegments(replaceTraced(traced, LEADING_SPANS.slice(0, 1))).map((part) =>
    replaceTraced(part, spans),
  );
  for (let index = 1; index < parts.length; index += 1) {
    const seam = seamOf(parts[index - 1].text, parts[index].text);
    if (replaceSpans(seam, spans) !== seam) return written("[redacted]");
  }
  return join(parts);
}

// Replacing one span can create the word boundary another pattern needs, so
// repeat until stable, and redact everything if that never happens.
function redactUntilStable(traced, spans) {
  let current = traced;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = redactPass(current, spans);
    if (next.text === current.text) return current;
    current = next;
  }
  return written("[redacted]");
}

// The floor takes `-p3306:3306` for a password; it is a port mapping.
const PORT_MAPPING = /^\d{1,5}:\d{1,5}(?:\/(?:tcp|udp))?$/;

// Redacts what `floor` no longer holds and `wide` still does. Spaces and `\`
// alone are not worth a marker.
function hideBelowFloor(wide, floor) {
  // An untouched floor hides nothing.
  if (typeof floor.at === "number") return wide.text;
  const shown = new Set(floor.at);
  const at = indices(wide);
  const parts = [];
  let done = 0;
  let index = 0;
  const leaked = () => at[index] >= 0 && !shown.has(at[index]);
  while (index < wide.text.length) {
    if (!leaked()) {
      index += 1;
      continue;
    }
    let first = -1;
    let last = -1;
    for (; index < wide.text.length && leaked(); index += 1) {
      if (/[\s\\]/.test(wide.text[index])) continue;
      if (first < 0) first = index;
      last = index;
    }
    if (first < 0) continue;
    const leak = wide.text.slice(first, last + 1);
    if (PORT_MAPPING.test(leak) && wide.text.startsWith("-p", first - 2)) continue;
    parts.push(wide.text.slice(done, first), "[redacted]");
    done = last + 1;
  }
  return parts.join("") + wide.text.slice(done);
}

function redactOnce(text) {
  const input = { text, at: 0 };
  let wide = redactUntilStable(input, ARTIFACT_SPANS);
  // `search` ignores the global pattern's lastIndex.
  if (wide.text.search(RETINA_LIKE_ADDRESS) >= 0) wide = redactUntilStable(wide, RETINA_SPANS);
  return hideBelowFloor(wide, redactUntilStable(input, FLOOR_SPANS));
}

function redactString(text) {
  let current = text;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = redactOnce(current);
    if (next === current) return current;
    current = next;
  }
  return "[redacted]";
}

// X-F-2: in an argument array the element after "--password" is the password,
// with the same exceptions as list text.
const NOT_A_PASSWORD = /^(?:\$|-{1,2}[A-Za-z][A-Za-z0-9-]*$)/;

function isPasswordElement(list, index) {
  const entry = list[index];
  return (
    list[index - 1] === "--password" &&
    typeof entry === "string" &&
    entry !== "" &&
    !NOT_A_PASSWORD.test(entry)
  );
}

function mapStrings(value, mapText, options) {
  const { dropKeys, mapKeys } = options;
  if (typeof value === "string") return mapText(value);
  if (Array.isArray(value))
    return value.map((entry, index) =>
      options.passwordElements && isPasswordElement(value, index)
        ? "[redacted]"
        : mapStrings(entry, mapText, options),
    );
  if (value === null || typeof value !== "object") return value;
  // Colliding redacted keys get a suffix in sorted-key order, so it is stable;
  // the copy keeps the original key order, which renderers display.
  const taken = new Set();
  const names = new Map();
  for (const key of Object.keys(value).toSorted(compareAscii)) {
    let base = mapKeys ? mapText(key) : key;
    let name = base;
    for (let index = 2; taken.has(name); index += 1) {
      name = `${base}-${index}`;
      // A suffix after a trailing label (`token=-2`) reads as a new secret.
      if (mapKeys && mapText(name) !== name) name = base = "[redacted]";
    }
    taken.add(name);
    names.set(key, name);
  }
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => !dropKeys.has(key))
      .map((key) => [
        names.get(key),
        // Internal `_` state is left alone when keys are preserved (renderers).
        !mapKeys && key.startsWith("_") ? value[key] : mapStrings(value[key], mapText, options),
      ]),
  );
}

/** Copy of `value` with sensitive spans redacted from every string and key. */
export function redactArtifactValue(value, { dropKeys = [] } = {}) {
  return mapStrings(value, redactString, {
    dropKeys: new Set(dropKeys),
    mapKeys: true,
    passwordElements: true,
  });
}

/** Copy of a legacy dimension model with absolute host paths redacted (F-05). */
export function redactAbsolutePaths(value) {
  return mapStrings(value, (text) => replaceSpans(text, ABSOLUTE_PATH_SPANS), {
    dropKeys: new Set(),
    mapKeys: false,
  });
}

/** Verification pass: throws when any string or key still holds a sensitive span. */
export function assertArtifactRedacted(value) {
  const stack = [value];
  const check = (text) => {
    if (redactString(text) !== text)
      fail("SENSITIVE_VALUE", "artifact still contains sensitive data");
  };
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") check(current);
    else if (current !== null && typeof current === "object") {
      if (
        Array.isArray(current) &&
        current.some((entry, index) => entry !== "[redacted]" && isPasswordElement(current, index))
      )
        fail("SENSITIVE_VALUE", "artifact still contains sensitive data");
      for (const [key, child] of Object.entries(current)) {
        check(key);
        stack.push(child);
      }
    }
  }
  return value;
}

export function redactText(value) {
  if (typeof value !== "string" || value.length > PRIVACY_LIMITS.maxString) {
    fail("INVALID_TEXT", "text must be a bounded string");
  }
  if (!sensitiveText(value)) return value;
  return "[redacted]";
}

export function sanitizeUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > PRIVACY_LIMITS.maxString) {
    fail("INVALID_URL", "URL must be a bounded string");
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail("INVALID_URL", "URL is invalid");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !SAFE_HOST.test(parsed.hostname)) {
    fail("UNSAFE_URL", "URL is not safe for output");
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const decodedSegments = segments.map((segment) => {
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      fail("UNSAFE_URL", "URL is not safe for output");
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("?") ||
      decoded.includes("#") ||
      !SAFE_PATH_SEGMENT.test(segment)
    ) {
      fail("UNSAFE_URL", "URL is not safe for output");
    }
    return decoded;
  });
  if (sensitiveNonPathText(`/${decodedSegments.join("/")}`)) {
    fail("UNSAFE_URL", "URL is not safe for output");
  }
  const port =
    (parsed.protocol === "http:" && parsed.port === "80") ||
    (parsed.protocol === "https:" && parsed.port === "443")
      ? ""
      : parsed.port;
  const authority = `${parsed.hostname.toLowerCase()}${port ? `:${port}` : ""}`;
  return `${parsed.protocol}//${authority}${segments.length ? `/${segments.join("/")}` : "/"}`;
}

function evidencePrivacy(record) {
  for (const field of ["locator", "matchedKey", "path"]) {
    if (sensitiveText(record[field]))
      fail("UNSAFE_EVIDENCE", "evidence contains prohibited sensitive data");
  }
  if (record.details !== null) assertPrivacySafe(record.details);
  return record;
}

export function prepareEvidenceForPersistence(records) {
  let validated;
  try {
    validated = validateEvidenceList(records);
  } catch {
    fail("INVALID_EVIDENCE", "evidence failed canonical validation");
  }
  for (const record of validated) evidencePrivacy(record);
  return deepFreeze(validated.map((record) => ({ ...record })));
}

export function serializeEvidenceForOutput(records) {
  const safe = prepareEvidenceForPersistence(records);
  const serialized = `${JSON.stringify(safe)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > EVIDENCE_LIMITS.count * 4096) {
    fail("BOUND_EXCEEDED", "serialized evidence exceeds the output length bound");
  }
  let roundTripped;
  try {
    roundTripped = JSON.parse(serialized);
  } catch {
    fail("MALFORMED", "serialized evidence is not valid JSON");
  }
  if (!isDeepStrictEqual(roundTripped, safe)) {
    fail("INVALID_SERIALIZATION", "serialized evidence does not round-trip to the persisted value");
  }
  return serialized;
}

export function createOpaqueOwnerSummary(identities) {
  boundedData(identities, {
    maxArray: PRIVACY_LIMITS.maxItems,
    maxDepth: 1,
    maxNodes: PRIVACY_LIMITS.maxItems + 1,
  });
  if (!Array.isArray(identities)) fail("INVALID_IDENTITIES", "identities must be a bounded array");
  const counts = new Map();
  for (const identity of identities) {
    if (
      typeof identity !== "string" ||
      identity.length === 0 ||
      identity.length > PRIVACY_LIMITS.maxString
    ) {
      fail("INVALID_IDENTITIES", "identities must be bounded strings");
    }
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  }
  const owners = [...counts.entries()]
    .toSorted(([left], [right]) => compareAscii(left, right))
    .map(([, count], index) => ({ label: `Owner-${String(index + 1).padStart(3, "0")}`, count }));
  return deepFreeze({
    owners,
    totalIdentities: owners.length,
    totalAssignments: identities.length,
  });
}

function safeIdentifier(value, label) {
  if (typeof value !== "string" || !SAFE_IDENTIFIER.test(value) || sensitiveText(value)) {
    fail("INVALID_IDENTIFIER", `${label} is not a safe identifier`);
  }
  return value;
}

// In a package-name or rule-id position `@scope/name` is an npm name, not an
// owner identity. It is projected percent-encoded, as in a purl, so that no
// later privacy gate reads it as a handle.
function safeScopedIdentifier(value, label, grammar) {
  if (typeof value === "string" && grammar.test(value)) {
    return `%40${safeIdentifier(value.slice(1), label)}`;
  }
  return safeIdentifier(value, label);
}

// A SARIF result with a location is a few dozen nodes, so the node budget
// follows the declared result cap instead of the default.
const SARIF_NODE_LIMIT = PRIVACY_LIMITS.maxItems * 64;

export function projectSarif(value) {
  boundedData(value, { maxNodes: SARIF_NODE_LIMIT });
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(value.runs)
  ) {
    fail("INVALID_SARIF", "SARIF must contain a bounded runs array");
  }
  if (value.runs.length > PRIVACY_LIMITS.maxItems)
    fail("BOUND_EXCEEDED", "SARIF run count exceeds the bound");
  const tools = new Set();
  const rules = new Set();
  let resultCount = 0;
  for (const run of value.runs) {
    if (run === null || typeof run !== "object" || Array.isArray(run))
      fail("INVALID_SARIF", "SARIF run is invalid");
    const driver = run.tool?.driver;
    if (driver?.name !== undefined) tools.add(safeIdentifier(driver.name, "SARIF tool"));
    for (const rule of Array.isArray(driver?.rules) ? driver.rules : []) {
      if (rule?.id !== undefined)
        rules.add(safeScopedIdentifier(rule.id, "SARIF rule", SCOPED_RULE_ID));
    }
    const results = Array.isArray(run.results) ? run.results : [];
    resultCount += results.length;
    if (resultCount > PRIVACY_LIMITS.maxItems)
      fail("BOUND_EXCEEDED", "SARIF result count exceeds the bound");
    for (const result of results) {
      if (result?.ruleId !== undefined)
        rules.add(safeScopedIdentifier(result.ruleId, "SARIF rule", SCOPED_RULE_ID));
    }
  }
  const projection = {
    format: "sarif",
    schemaVersion:
      value.version === undefined ? null : safeIdentifier(value.version, "SARIF version"),
    runCount: value.runs.length,
    resultCount,
    tools: [...tools].toSorted(compareAscii),
    rules: [...rules].toSorted(compareAscii),
  };
  assertPrivacySafe(projection);
  return deepFreeze(projection);
}

function licenseValues(component) {
  const values = [];
  for (const item of Array.isArray(component?.licenses) ? component.licenses : []) {
    const value = item?.license?.id ?? item?.expression;
    if (value !== undefined) values.push(safeIdentifier(value, "license"));
  }
  if (typeof component?.licenseConcluded === "string")
    values.push(safeIdentifier(component.licenseConcluded, "license"));
  if (typeof component?.licenseDeclared === "string")
    values.push(safeIdentifier(component.licenseDeclared, "license"));
  return values;
}

function packageCoordinate(component) {
  if (typeof component?.purl === "string") {
    if (
      !/^pkg:[A-Za-z0-9.+-]+\/[A-Za-z0-9._~@+%/-]+(?:@[A-Za-z0-9._~+%-]+)?$/.test(component.purl)
    ) {
      fail("INVALID_COORDINATE", "package coordinate is unsafe");
    }
    return safeIdentifier(component.purl, "package coordinate");
  }
  if (typeof component?.name !== "string") return null;
  const name = safeScopedIdentifier(component.name, "package name", SCOPED_PACKAGE_NAME);
  const version = component.version ?? component.versionInfo;
  return version === undefined ? name : `${name}@${safeIdentifier(version, "package version")}`;
}

export function projectSbom(value) {
  boundedData(value);
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail("INVALID_SBOM", "SBOM must be an object");
  const roots = Array.isArray(value.components)
    ? value.components
    : Array.isArray(value.packages)
      ? value.packages
      : [];
  const components = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const component = stack.pop();
    components.push(component);
    if (components.length > PRIVACY_LIMITS.maxItems)
      fail("BOUND_EXCEEDED", "SBOM component count exceeds the bound");
    if (Array.isArray(component?.components)) stack.push(...component.components);
  }
  const coordinates = new Set();
  const licenses = new Set();
  for (const component of components) {
    const coordinate = packageCoordinate(component);
    if (coordinate !== null) coordinates.add(coordinate);
    for (const license of licenseValues(component)) licenses.add(license);
  }
  const format = value.bomFormat ?? (Array.isArray(value.packages) ? "SPDX" : "CycloneDX");
  const specVersion = value.specVersion ?? value.spdxVersion ?? null;
  const projection = {
    format: safeIdentifier(format, "SBOM format"),
    specVersion:
      specVersion === null ? null : safeIdentifier(specVersion, "SBOM specification version"),
    componentCount: components.length,
    licenses: [...licenses].toSorted(compareAscii),
    packageCoordinates: [...coordinates].toSorted(compareAscii),
  };
  assertPrivacySafe(projection);
  return deepFreeze(projection);
}
