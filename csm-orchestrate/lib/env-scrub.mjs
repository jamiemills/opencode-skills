"use strict";

// T018: child processes inherit the host environment; scrub credential-shaped
// keys so a compromised worker cannot read deployment secrets. Kept in the
// packaged `lib/` tree so it has a closed payload import graph.
// scrubChildEnv and the patterns below are the definition of what is dropped;
// examples are in docs/dynamic-worker-runtime.md.
// Matched against the name, ignoring case. A "segment" is a run of letters and
// digits between other characters, so GIT_AUTHOR_NAME does not match "auth".
const SENSITIVE_ENV_PATTERNS = Object.freeze([
  /^GH_TOKEN$/i,
  /^AWS_/i,
  /(^|[^a-z0-9])(key|keys|secret|password|passwd|pass|pwd|pat|sk|auth|oauth|authorization|bearer|cookie|cookies|credential|credentials|creds|dsn|proxy|webhook)($|[^a-z0-9])/i,
  // Also run together with a prefix, as in GITHUBTOKEN or ACCESSTOKEN.
  /tokens?($|[^a-z0-9])/i,
  /privatekey|accesskey|signingkey|masterkey|encryptionkey/i,
  /^SSH_PRIVATE/i,
  // A segment that ends in "pass", as in DBPASS or REPLPASS, unless the whole
  // segment is an ordinary word such as BYPASS or COMPASS.
  /(?<![a-z0-9])(?!(?:by|com|encom|sur|tres|under|over|low|high|multi)pass(?![a-z0-9]))[a-z0-9]*pass(?![a-z0-9])/i,
  // Also run together, as in DISCORDWEBHOOK.
  /webhooks?($|[^a-z0-9])/i,
  // 1Password CLI session tokens, one per account, and stored sessions.
  /^OP_SESSION(_|$)/i,
  /(^|_)session_?store($|_)/i,
  // A session or its id (not every name that mentions one); the terminal's is benign.
  /^(?!TERM_SESSION_ID$)(.*[^a-z0-9])?session([^a-z0-9]?id)?$/i,
  /secret|password|passwd|passphrase|credential|apikey|authtoken|jwt|netrc|pgpass|kubeconfig|askpass/i,
  /(^|_)(database|db|redis|mongo|mongodb|postgres|postgresql|mysql|amqp|broker)_?(url|uri)($|_)/i,
  /connection_?string/i,
  /^SSH_AUTH_SOCK$/i,
  // These inject code or configuration (including auth headers) into the child.
  /^NODE_OPTIONS$/i,
  /^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/i,
]);
// The shell's working-directory variables, not passwords.
const BENIGN_ENV_NAMES = new Set(["PWD", "OLDPWD"]);
// Both kinds of URL are found anywhere in a value, as in "jdbc:postgresql://..."
// or "--registry=https://...". One scheme character is enough to ask for. The
// work stays linear in the length of the value, which every spawn pays for.
// user:password@ or a token alone before the @. Each "/" ends the scan that the
// "://" before it started, so no character is scanned twice.
const URL_USERINFO = /[a-z0-9+.-]:\/\/[^/?#@\s]+@/i;
// The start of a password containing "/", "?" or "#". One to five digits followed
// by one of those, or by the end of the word, are read as a port, so that
// "host:4873/@scope" stays.
const URL_PASSWORD_START = /[a-z0-9+.-]:\/\/[^/?#@\s:]*:(?!\d{1,5}(?:[/?#]|$))/i;

// Whether an "@" follows such a start with no whitespace between. Only the first
// start in each word is looked at: an "@" after a later one is after it too. One
// regular expression for all of it would rescan the word from every "://".
function hasUrlPassword(value) {
  return value.split(/\s+/).some((word) => {
    const start = URL_PASSWORD_START.exec(word);
    return start !== null && word.includes("@", start.index + start[0].length);
  });
}

export function scrubChildEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base ?? {})) {
    if (value === undefined) continue;
    if (URL_USERINFO.test(String(value)) || hasUrlPassword(String(value))) continue;
    if (!BENIGN_ENV_NAMES.has(key) && SENSITIVE_ENV_PATTERNS.some((pattern) => pattern.test(key)))
      continue;
    env[key] = value;
  }
  return env;
}

export { SENSITIVE_ENV_PATTERNS };
