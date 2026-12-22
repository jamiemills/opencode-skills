// Single source of truth for the secret-token families shared between the
// deep security scanner (detection) and the report redactors (span redaction).
// F-025: the redaction vocabulary must never lag the scanner's detection
// vocabulary — the challenger verified `sk_live_…`, `xoxb-…`, `eyJ…` JWTs and
// `npm_…` passed through the sanitizer unredacted while the scanner detects
// exactly these families.
//
// Each entry is `{ name, re }` where `re` matches the full token span. The
// scanner uses `re.test` (presence); redactors build a per-family global
// copy for span replacement. Patterns are deliberately non-catastrophic
// (bounded literals / character classes, no nested quantifiers).
//
// ESM only. Zero npm deps. Pure DATA; no side effects on import.
export const SECRET_TOKEN_FAMILIES = Object.freeze([
  // F-003: prefix tokens accept the common env-var casings (UPPER, lower,
  // Mixed) via per-character classes while the VALUE groups stay
  // exact-case (uppercase/digits for access keys, base64 for secrets), so
  // prose like "aws access key id management" cannot match.
  {
    name: "AWS Access Key",
    // G2-03: the AKIA/ASIA key id is recognisable without an assignment.
    re: /(?:AWS|aws)[_-]?[Aa][Cc][Cc][Ee][Ss][Ss][_-]?[Kk][Ee][Yy][_-]?(?:[Ii][Dd])?["'\s:=]+([A-Z0-9]{20})|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    name: "AWS Secret Key",
    re: /(?:AWS|aws)[_-]?[Ss][Ee][Cc][Rr][Ee][Tt][_-]?(?:[Aa][Cc][Cc][Ee][Ss][Ss][_-]?)?[Kk][Ee][Yy][_-]?(?:[Ii][Dd])?["'\s:=]+([A-Za-z0-9/+=]{40})/,
  },
  // X-G2b-1: in the two families below a prefix is tried only when no earlier
  // prefix sits in the same run of token characters (the lookbehind after it).
  // The earlier one matches whenever the later one would, so no match is lost,
  // glued text is still covered, and repeated prefixes stay linear.
  {
    name: "GitHub Token",
    re: /(?:ghp|gho|ghu|ghs|ghr|github[_-]?pat)(?<!(?:ghp|gho|ghu|ghs|ghr|github[_-]?pat)[-\w]*?(?:ghp|gho|ghu|ghs|ghr|github[_-]?pat))[_-\w]*["'\s:=]+([A-Za-z0-9_]{36,})|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{36,}/,
  },
  {
    name: "Generic API Key",
    re: /(?:api[_-]?key|apikey|API_KEY)["'\s:=]+['"]([A-Za-z0-9_-]{20,})['"]/i,
  },
  {
    name: "Generic Token",
    // The closing quote may be followed by punctuation or a comment (G2-03).
    re: /(?:token|secret|password|passwd)["'\s:=]+['"]([^\s'"]{16,})['"]\s*(?:$|[;,})\]]|#|\/\/)/im,
  },
  // Unquoted `.env`, shell, Dockerfile `ENV` or compose assignment: an
  // upper-case key, no spaces around `=`, and a literal value holding a digit
  // (so code expressions such as `TOKEN=settings.token` and `${VAR}`
  // references do not match). A value followed by more text must not end in
  // `,` or a closing bracket, which is how a keyword argument ends.
  // A key starts only after whitespace, a quote or the line start, where the
  // previous value has necessarily ended: that keeps the match linear.
  {
    name: "Env Secret Assignment",
    re: /(?<![^\s"'`])(?=[A-Z0-9_]*?(?:PASSWORD|PASSWD|SECRET|TOKEN))[A-Z0-9_]+=(?=[^\s'"`]*\d)[^\s'"`$<{(=[][^\s'"`(]{7,}(?:(?=[ \t\r]*$)|(?<![,)\]}])(?=[\s"'`]))/m,
  },
  {
    name: "Private Key Header",
    re: /-----BEGIN[ ](?:(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE[ ]KEY|PGP[ ]PRIVATE[ ]KEY[ ]BLOCK)-----/,
  },
  {
    name: "JWT Token",
    re: /eyJ(?<!eyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  // One to several numeric groups: bot tokens carry two, user tokens three.
  { name: "Slack Token", re: /xox[abposr]-(?:\d+-)+[A-Za-z0-9]+/ },
  { name: "Stripe Key", re: /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{24,}/ },
  {
    name: "Heroku API Key",
    re: /[Hh][Ee][Rr][Oo][Kk][Uu][_\s-]*[Aa][Pp][Ii][_\s-]*[Kk][Ee][Yy]["'\s:=]+['"]([A-Za-z0-9_-]{16,})['"]/,
  },
  // X-F-2: a start boundary keeps words such as "task-ant-..." out.
  { name: "Slack App Token", re: /(?<![A-Za-z0-9])xapp-\d+-[A-Za-z0-9-]{10,}/ },
  { name: "OpenAI API Key", re: /(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/ },
  { name: "Anthropic API Key", re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "Google API Key", re: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35,}/ },
  { name: "MongoDB URI", re: /mongodb(?:\+srv)?:\/\/[^'"\s]+/i },
  // URI userinfo never crosses whitespace, a quote or `/`, so the match stays
  // inside one authority.
  { name: "Postgres URI", re: /postgres(?:ql)?:\/\/[^\s'"/:@]+:[^\s'"/@]+@[^'"\s]+/i },
  { name: "Redis URI", re: /redis:\/\/[^'"\s]+/i },
  { name: "Basic Auth URL", re: /https?:\/\/[^\s'"/:@]+:[^\s'"/@]+@[^'"\s]+/i },
  { name: "NPM Token", re: /npm_[A-Za-z0-9]{36}/ },
  {
    name: "Docker Registry Password",
    re: /(?:docker|registry)[_\s-]*(?:password|pass|pwd)["'\s:=]+['"]([^'"]{8,})['"]/i,
  },
]);

/**
 * Build a global-flag copy of a family regex so a single-family span
 * redaction can replace every occurrence. Preserves the original flags and
 * adds `g` (a family already carrying `g` is returned as-is).
 * @param {RegExp} re
 * @returns {RegExp}
 */
export function spanMatcher(re) {
  if (re.global) return re;
  return new RegExp(re.source, `${re.flags}g`);
}
