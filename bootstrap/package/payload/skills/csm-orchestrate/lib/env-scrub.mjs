"use strict";

// T018: child processes inherit the host environment; scrub credential-shaped
// keys so a compromised worker cannot read deployment secrets. Kept in the
// packaged `lib/` tree so it has a closed payload import graph.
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
  // Also run together, as in DBPASS or DISCORDWEBHOOK. A list, not any "pass",
  // so that names such as BYPASS stay.
  /(db|database|admin|root|user|smtp|mail|ftp|ssh|mysql|redis|sudo)pass($|[^a-z0-9])/i,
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
// user:password@ or a token alone before the @.
const URL_USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/?#@\s]+@/i;
// A password containing "/", "?" or "#". Digits followed by one of those are a
// port, so that "host:4873/@scope" stays.
const URL_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/?#@\s:]*:(?!\d{1,5}(?:[/?#]|$))[^@\s]*@/i;

export function scrubChildEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base ?? {})) {
    if (value === undefined) continue;
    if (URL_USERINFO.test(String(value)) || URL_PASSWORD.test(String(value))) continue;
    if (!BENIGN_ENV_NAMES.has(key) && SENSITIVE_ENV_PATTERNS.some((pattern) => pattern.test(key)))
      continue;
    env[key] = value;
  }
  return env;
}

export { SENSITIVE_ENV_PATTERNS };
