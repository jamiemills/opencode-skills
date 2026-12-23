import { chmod, lstat, mkdir, open, stat } from "node:fs/promises";
import { constants as fsConstants, lstatSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isTrustedSystemSymlink } from "../../../lib/durable-json/index.mjs";

const UID = typeof process.getuid === "function" ? process.getuid() : userInfo().uid;
const CONTAINER_SESSION_PREFIX = "/config/csm-browse/sessions/";

export function defaultSessionsRoot() {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && isAbsolute(runtime)) return join(runtime, "csm-browse");
  return join(homedir(), ".local", "state", "csm-browse");
}

// macOS reaches /tmp and /var through root-owned links directly under "/".
// Only those are followed (the shared durable-json rule); the ownership checks
// then apply to the link target. Every other symlink stays a symlink and is
// rejected by the caller.
async function ancestorInfo(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink() && isTrustedSystemSymlink(path, info, await lstat("/")))
    return stat(path);
  return info;
}

function ancestorInfoSync(path) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() && isTrustedSystemSymlink(path, info, lstatSync("/")))
    return statSync(path);
  return info;
}

// F-016: the ancestor walks run on every secureWrite/secureAppend, so the
// checks are promise-based (same ordering guarantees as the former sync
// lstat chain — each ancestor is still verified before the no-follow open).
async function assertOwnedDirectory(path, allowStickyShared = false) {
  let info;
  try {
    info = await lstat(path);
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  const stickyShared = (info.mode & 0o7777) === 0o1777;
  if (!info.isDirectory() || (info.uid !== UID && !(allowStickyShared && stickyShared))) {
    throw new Error(`Unsafe csm-browse runtime root: ${path} must be a user-owned directory`);
  }
}

async function assertSafeAncestors(path) {
  const parts = resolve(path).split("/");
  let current = parts[0] || "/";
  for (const part of parts.slice(1, -1)) {
    current = join(current, part);
    let info;
    try {
      info = await ancestorInfo(current);
    } catch (err) {
      if (err.code === "ENOENT") break;
      throw err;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Unsafe csm-browse path ancestor: ${current}`);
    }
    // Safe ancestors: user-owned dirs; sticky-shared dirs (e.g. /tmp); and
    // root-owned non-writable system dirs (e.g. /, /run, /run/user — the
    // parents of the canonical systemd XDG_RUNTIME_DIR). Group/world-writable
    // non-sticky ancestors are attacker-controllable and always rejected.
    const stickySharedDir = (info.mode & 0o7777) === 0o1777;
    const rootOwnedNonWritable = info.uid === 0 && (info.mode & 0o022) === 0;
    if (info.uid !== UID && !stickySharedDir && !rootOwnedNonWritable) {
      throw new Error(`Unsafe csm-browse path ancestor: ${current}`);
    }
  }
}

// Hardened chmod for a directory we own: open with O_DIRECTORY|O_NOFOLLOW and
// fchmod through the descriptor, so a symlink swapped in between an lstat
// check and the chmod (the leaf TOCTOU) is refused instead of followed. Node
// does not expose openat-style directory handles, but O_DIRECTORY gives the
// same no-follow guarantee for the descriptor itself.
async function chmodOwnedNoFollow(path, mode) {
  const flags = fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
  const fh = await open(path, flags);
  try {
    const info = await fh.stat();
    if (info.uid !== UID) throw new Error(`Unsafe csm-browse path: ${path}`);
    await fh.chmod(mode);
  } finally {
    await fh.close();
  }
}

export async function ensurePrivateDir(path) {
  await assertSafeAncestors(path);
  const target = resolve(path);
  const parts = target.split("/");
  let current = parts[0] || "/";
  for (const part of parts.slice(1)) {
    current = join(current, part);
    try {
      const info = await ancestorInfo(current);
      if (info.isSymbolicLink()) throw new Error(`Refusing symlink directory: ${current}`);
      // Same three-bucket ancestor rule as assertSafeAncestors: user-owned,
      // sticky-shared (e.g. /tmp), or root-owned non-writable system dirs.
      const stickySharedDir = (info.mode & 0o7777) === 0o1777;
      const rootOwnedNonWritable = info.uid === 0 && (info.mode & 0o022) === 0;
      if (info.uid !== UID && !stickySharedDir && !rootOwnedNonWritable) {
        throw new Error(`Unsafe csm-browse path ancestor: ${current}`);
      }
      // Only harden directories we own; system ancestors are never modified.
      if (info.uid !== UID) continue;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      // Leaf creation via mkdir is the one non-atomic step (mkdir has no
      // no-follow flag), and it races only while the parent is still the
      // shared/sticky root or is being created; the O_NOFOLLOW re-open below
      // re-verifies ownership before hardening, so a symlink that appears in
      // that window is refused rather than followed.
      await mkdir(current, { mode: 0o700 });
    }
    try {
      await chmodOwnedNoFollow(current, 0o700);
    } catch (err) {
      // macOS refuses chmod on its own per-user temp directories even though
      // the user owns them. Hardening an ancestor is best effort when nobody
      // else can write to it; the target itself must still end up private.
      if (err.code !== "EPERM" || current === target) throw err;
      if ((await lstat(current)).mode & 0o022) throw err;
    }
  }
  await assertOwnedDirectory(target);
  return path;
}

export async function validateRuntimeRootSelection(path) {
  await assertSafeAncestors(path);
  const parent =
    resolve(path) === "/" ? "/" : resolve(path).split("/").slice(0, -1).join("/") || "/";
  let info;
  try {
    info = await ancestorInfo(parent);
  } catch (err) {
    if (err.code === "ENOENT")
      throw new Error(`Unsafe csm-browse runtime root parent: ${parent} does not exist`, {
        cause: err,
      });
    throw err;
  }
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error(`Unsafe csm-browse runtime root parent: ${parent}`);
  // Same three-bucket rule as assertSafeAncestors: user-owned, sticky-shared
  // (e.g. /tmp), or root-owned non-writable system dirs (e.g. /run/user, the
  // parent of the canonical systemd XDG_RUNTIME_DIR).
  const stickySharedDir = (info.mode & 0o7777) === 0o1777;
  const rootOwnedNonWritable = info.uid === 0 && (info.mode & 0o022) === 0;
  if (info.uid !== UID && !stickySharedDir && !rootOwnedNonWritable) {
    throw new Error(
      `Unsafe csm-browse runtime root parent: ${parent} must be user-owned, sticky-shared, or root-owned non-writable`,
    );
  }
  return path;
}

// Sync on purpose: assertRuntimeRoot runs at startup (constants load) and in
// sessionDir(), whose sync signature is relied on by many callers. The hot
// write path (secureWrite/secureAppend/ensurePrivateFile/ensurePrivateDir)
// uses the async checks above instead.
export function assertRuntimeRoot(path) {
  const parent =
    resolve(path) === "/" ? "/" : resolve(path).split("/").slice(0, -1).join("/") || "/";
  let parentInfo;
  try {
    parentInfo = ancestorInfoSync(parent);
  } catch (err) {
    if (err.code === "ENOENT")
      throw new Error(`Unsafe csm-browse runtime root parent: ${parent} does not exist`, {
        cause: err,
      });
    throw err;
  }
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory())
    throw new Error(`Unsafe csm-browse runtime root parent: ${parent}`);
  const stickySharedParent = (parentInfo.mode & 0o7777) === 0o1777;
  const rootOwnedNonWritableParent = parentInfo.uid === 0 && (parentInfo.mode & 0o022) === 0;
  if (parentInfo.uid !== UID && !stickySharedParent && !rootOwnedNonWritableParent) {
    throw new Error(`Unsafe csm-browse runtime root parent: ${parent}`);
  }
  const parts = resolve(path).split("/");
  let current = parts[0] || "/";
  for (const part of parts.slice(1, -1)) {
    current = join(current, part);
    let info;
    try {
      info = ancestorInfoSync(current);
    } catch (err) {
      if (err.code === "ENOENT") break;
      throw err;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Unsafe csm-browse path ancestor: ${current}`);
    }
    const stickySharedDir = (info.mode & 0o7777) === 0o1777;
    const rootOwnedNonWritable = info.uid === 0 && (info.mode & 0o022) === 0;
    if (info.uid !== UID && !stickySharedDir && !rootOwnedNonWritable) {
      throw new Error(`Unsafe csm-browse path ancestor: ${current}`);
    }
  }
  const rootInfo = lstatSync(path);
  const stickyShared = (rootInfo.mode & 0o7777) === 0o1777;
  if (
    !rootInfo.isDirectory() ||
    (rootInfo.uid !== UID && !stickyShared) ||
    (rootInfo.mode & 0o777) !== 0o700 ||
    rootInfo.uid !== UID
  ) {
    throw new Error(`Unsafe csm-browse runtime root: ${path} must be mode 0700 and user-owned`);
  }
}

export async function prepareRuntimeRoot(path) {
  await assertSafeAncestors(path);
  await ensurePrivateDir(path);
  assertRuntimeRoot(path);
  return path;
}

export function assertContained(path, parent) {
  const rel = relative(resolve(parent), resolve(path));
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    resolve(path) === resolve(parent)
  ) {
    throw new Error(`Path escapes csm-browse root: ${path}`);
  }
  return path;
}

export function validateContainerSessionDir(path, sid = null) {
  if (
    typeof path !== "string" ||
    !/^\/config\/csm-browse\/sessions\/[a-z0-9][a-z0-9_-]{0,40}$/.test(path) ||
    (sid && path !== `${CONTAINER_SESSION_PREFIX}${sid}`)
  ) {
    throw new Error(`Unsafe container session path: ${path}`);
  }
  return path;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

function assertLoopbackEndpoint(value, key) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid session ${key}`);
  }
  if (!LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password || !url.port) {
    throw new Error(`Invalid session ${key}: loopback host and explicit port required`);
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid session ${key}: unexpected port`);
  }
  return url;
}

export function validateState(state, sid = null) {
  if (!state || typeof state !== "object" || Array.isArray(state))
    throw new Error("Invalid session state");
  if (sid !== null && state.sid !== undefined && state.sid !== sid)
    throw new Error("Session state sid mismatch");
  if (state.wsUrl !== undefined) {
    const url = assertLoopbackEndpoint(state.wsUrl, "wsUrl", state.publicPort);
    if (url.protocol !== "ws:") throw new Error("Invalid session wsUrl");
  }
  if (state.cdpUrl !== undefined) {
    const url = assertLoopbackEndpoint(state.cdpUrl, "cdpUrl", state.publicPort);
    if (url.protocol !== "http:") throw new Error("Invalid session cdpUrl");
  }
  if (state.wsUrl && state.cdpUrl && new URL(state.wsUrl).port !== new URL(state.cdpUrl).port)
    throw new Error("Invalid session CDP endpoint port mismatch");
  if (state.token !== undefined) {
    if (typeof state.token !== "string" || !TOKEN_RE.test(state.token))
      throw new Error("Invalid session token");
    // Fail closed: a persisted token must be embedded — and identical — in
    // every URL the session exposes. A URL missing the token (or carrying a
    // stale rotated one) is never silently accepted.
    for (const key of ["wsUrl", "cdpUrl"]) {
      if (state[key] === undefined) continue;
      const embedded = new URL(state[key]).searchParams.get("token");
      if (embedded !== state.token) {
        throw new Error(`Invalid session ${key}: token mismatch`);
      }
    }
  }
  if (
    state.tokenGeneration !== undefined &&
    (!Number.isInteger(state.tokenGeneration) || state.tokenGeneration < 1)
  ) {
    throw new Error("Invalid session tokenGeneration");
  }
  for (const key of ["internalPort", "publicPort"]) {
    if (
      state[key] !== undefined &&
      (!Number.isInteger(state[key]) || state[key] < 1024 || state[key] > 65535)
    ) {
      throw new Error(`Invalid session ${key}`);
    }
  }
  if (state.profileDir !== undefined)
    validateContainerSessionDir(state.profileDir, state.sid ?? sid);
  if (state.sessionDir !== undefined && sid !== null) {
    if (
      resolve(state.sessionDir) !==
      resolve(join(process.env.CSM_BROWSE_SESSIONS_ROOT || defaultSessionsRoot(), sid))
    ) {
      throw new Error("Invalid sessionDir containment");
    }
  }
  return state;
}

export async function secureWrite(path, data, options = {}) {
  // Node does not expose Linux openat-style directory handles here. Ancestors
  // are checked before the no-follow open; a hostile rename after that check
  // remains outside the guarantee and is deliberately not called race-free.
  await assertSafeAncestors(path);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW;
  const fh = await open(path, flags, 0o600);
  try {
    await fh.chmod(0o600);
    await fh.writeFile(data, options.encoding ? { encoding: options.encoding } : undefined);
  } finally {
    await fh.close();
  }
}

export async function secureAppend(path, data) {
  await assertSafeAncestors(path);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW;
  const fh = await open(path, flags, 0o600);
  try {
    await fh.chmod(0o600);
    await fh.writeFile(data);
  } finally {
    await fh.close();
  }
}

export async function ensurePrivateFile(path) {
  await assertSafeAncestors(path);
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile() || info.uid !== UID)
    throw new Error(`Unsafe csm-browse state file: ${path}`);
  await chmod(path, 0o600);
}

const SENSITIVE_KEY = /(pass(word)?|token|secret|api[-_]?key|auth|cookie|credential|session)/i;

// F4-06 class split: SENSITIVE_KEY is the UNANCHORED object-key/prose class —
// its substring semantics catch camelCase keys (apiToken, passwordHint) but
// must never grow URL-only credential words, because it also drives
// redactPairs' prose pair scan and redactTelemetry's recursive object-key
// walk: widening it would redact exitCode/statusCode/state/signal
// diagnostics. URL_CREDENTIAL_PARAM is the ANCHORED exact-token class for
// credential param names (OAuth code/state, key, sig/signature, mac, jwt,
// sid) that appear as standalone query/fragment keys; it is consumed by
// redactUrl and, only for a "?key=" or "&key=" pair, by redactQueryParams —
// never by other prose or by object-key redaction — and its anchors keep look-alike
// params (?keynote=, ?codes=) readable.
const URL_CREDENTIAL_PARAM = /^(code|key|sig|(x-(amz|goog)-)?signature|mac|jwt|sid|state)$/i;

export function redactUrl(value) {
  if (typeof value !== "string") return value;
  return redactLate(redactUrlParts(value));
}

function redactUrlParts(value) {
  try {
    const url = new URL(value);
    for (const key of url.searchParams.keys()) {
      if (SENSITIVE_KEY.test(key) || URL_CREDENTIAL_PARAM.test(key))
        url.searchParams.set(key, "[REDACTED]");
    }
    if (url.hash) url.hash = `#${redactPairs(url.hash.slice(1), URL_CREDENTIAL_PARAM)}`;
    if (url.username || url.password) {
      url.username = "";
      url.password = "[REDACTED]";
    }
    return url.toString();
  } catch {
    return value;
  }
}

function redactPairs(value, urlKeyClass = null) {
  // Prefix class includes '?' so a LONE ?token= (no preceding '&') inside
  // prose or a bare URL is caught as a pair; the secret class excludes '?' so
  // a value like 'a=1?token=SECRET' redacts the token pair instead of being
  // swallowed whole, and 'token=SECRET?more' cannot eat the next key.
  // urlKeyClass is passed ONLY by redactUrl's fragment pass (fragment pair
  // keys are exact tokens); prose callers omit it so pair keys like the
  // `code` in "Exit code: 1" are judged by SENSITIVE_KEY alone.
  return value.replace(
    /(^|[&#;,\s?])([A-Za-z][\w-]*(?:[.:][\w-]+)?)\s*([=:])\s*("[^"]*"|'[^']*'|[^&#;,\s?]+)/gi,
    (whole, prefix, key, separator, _secret) =>
      SENSITIVE_KEY.test(key) || (urlKeyClass !== null && urlKeyClass.test(key))
        ? `${prefix}${key}${separator}[REDACTED]`
        : whole,
  );
}

// "?sig=" and "&sig=" are query parameters even in a URL with no scheme or
// host, where redactUrl cannot parse them.
const QUERY_PARAM_RE = /(&amp;|[?&#])([A-Za-z][\w-]*)=([^&#;,\s?"'`<>]+)/g;

function redactQueryParams(value) {
  return value.replace(QUERY_PARAM_RE, (whole, prefix, key, secret) =>
    // redactUrl has already encoded its own marker in an absolute URL.
    URL_CREDENTIAL_PARAM.test(key) && !secret.startsWith("%5BREDACTED%5D")
      ? `${prefix}${key}=[REDACTED]`
      : whole,
  );
}

// A scheme-ful URL embedded in prose is not a single parseable string, and
// redactPairs' `key: value` pair scan would swallow it whole (e.g. `ws:` as a
// non-sensitive key eating `//host/x?token=SECRET`). Extract each embedded
// URL and redact it individually so a prose-embedded ?token= is never missed.
const EMBEDDED_URL_RE = /\b(?:https?|wss?|ftp):\/\/[^\s<>"']+/gi;

function redactProse(value) {
  return value.replace(EMBEDDED_URL_RE, (m) => redactUrlParts(m));
}

// Credential headers quoted in prose. redactPairs stops at the first space, so
// on its own it removes only the scheme word and leaves the credential behind.
// Group 1 is a quote around the whole header, group 3 the separator. The
// separator is one of:
//   - ":" or "=", after the closing quote and/or bracket of the name;
//   - "," between a quoted name and a quoted value (array form);
//   - blanks only, when what follows looks like a scheme and a credential; a
//     closing bracket of the name may come first.
const AUTHORIZATION_RE =
  /(["'`]?)\b((?:proxy-)?authorization)((?:\\*["'`])?\]?\s*[:=]\s*|\\*["'`]\]?\s*,\s*(?=\\*["'`])|\]?[ \t]+(?=(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk|oauth|aws4-hmac-sha256)[ \t]+(?:(?=[A-Za-z._~-]*[0-9+/=_])[A-Za-z0-9._~+/=-]{8,}|[A-Za-z0-9._~+/=-]{16,})|(?:[A-Za-z][\w-]*[ \t]+)?(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}))/gi;
// A quoted value that is only a scheme word: the credential follows the quote.
const QUOTED_SCHEME_RE =
  /^(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk|oauth|custom)$/i;
// The "=" part is optional so that a failed run is consumed once, not rescanned
// from every "cookie:" inside it. The run stops before a header whose separator
// crosses a line break, because that one can still match.
const COOKIE_HEADER_RE =
  /\b((?:set-)?cookie\s*:\s*)(?:(?!\bcookie[^\S\r\n]*(?::[^\S\r\n]*)?[\r\n])[^\r\n"'=])*(=[^\r\n"']*)?/gi;
const SCHEME_CREDENTIAL_RE = /\b(bearer|basic)(:["']?|\s*:\s+["']?|\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi;
// Distinguishes a credential from the next English word ("basic authentication").
const CREDENTIAL_SHAPE_RE = /[0-9_~+/=]|[a-z][A-Z]|\.[A-Za-z]/;

// Where the quoted value that starts at `start` closes, or -1 when nothing
// proves where it ends. A quote that may open a parameter (`response="`) or
// that has more text glued to it is not proof.
function closingQuote(line, start, quote) {
  let end = line.indexOf(quote, start);
  // An escaped quote belongs to the value.
  while (end > start && line[end - 1] === "\\") end = line.indexOf(quote, end + quote.length);
  if (end < 0) return -1;
  let last = end - 1;
  while (last >= start && /\s/.test(line[last])) last -= 1;
  if (last >= start && line[last] === "=") return -1;
  const next = line[end + quote.length];
  return next === undefined || /[\s,;}\])>&|]/.test(next) ? end : -1;
}

// Any scheme can carry a credential, so the whole header value is removed: to
// the closing quote when the value or header is visibly quoted, otherwise to the
// end of the line. Page text reaches this, and a line can hold any number of
// headers, so it is a single forward scan: no recursion, no rescanning.
function redactAuthorizationHeaders(value, spans = null) {
  const header = new RegExp(AUTHORIZATION_RE);
  const openingQuote = /\\*["'`]/y;
  const lineBreak = /\r\n|\r|\n/g;
  const indentation = /[ \t]*/y;
  const continuation = /(?:\r\n|\r|\n)([ \t]+)(?=\S)[^\r\n]*/y;
  const indentAt = (index) => {
    indentation.lastIndex = index;
    return indentation.exec(value)[0].length;
  };
  let out = "";
  let copied = 0;
  let lineStart = 0;
  let lineEnd = -1;
  let line = "";
  lineBreak.lastIndex = 0;
  let nextBreak = lineBreak.exec(value);
  for (let match = header.exec(value); match; match = header.exec(value)) {
    const [, outer, , separator] = match;
    const start = header.lastIndex;
    if (start > lineEnd) {
      // Both cursors only move forwards.
      while (nextBreak && nextBreak.index < match.index) {
        lineStart = lineBreak.lastIndex;
        nextBreak = lineBreak.exec(value);
      }
      lineBreak.lastIndex = start;
      lineEnd = lineBreak.exec(value)?.index ?? value.length;
      lineBreak.lastIndex = nextBreak ? nextBreak.index + nextBreak[0].length : value.length;
      // A folded header value continues on lines indented further than it.
      const indent = indentAt(lineStart);
      continuation.lastIndex = lineEnd;
      for (let more = continuation.exec(value); more; more = continuation.exec(value)) {
        if (more[1].length <= indent) break;
        lineEnd = continuation.lastIndex;
      }
      line = value.slice(0, lineEnd);
    }
    openingQuote.lastIndex = start;
    const opening = openingQuote.exec(line)?.[0] ?? "";
    const quote = opening || (/^\\*["'`]/.test(separator) ? "" : outer);
    let end = quote ? closingQuote(line, start + opening.length, quote) : -1;
    if (
      opening &&
      end >= 0 &&
      /[ \t]/.test(line[end + quote.length] ?? "") &&
      end - start <= 24 &&
      QUOTED_SCHEME_RE.test(line.slice(start + opening.length, end))
    ) {
      end = -1;
    }
    out += `${value.slice(copied, start)}${opening}[REDACTED]`;
    // The rest of the line may hold another Authorization header.
    copied = end < 0 ? lineEnd : end;
    header.lastIndex = copied;
    spans?.push([start + opening.length, copied]);
  }
  return out + value.slice(copied);
}

function redactAuthSchemes(value) {
  // A string that is nothing but a scheme and a value is a credential.
  const bare = /^\s*(bearer|basic)(?::|\s)\s*[A-Za-z0-9._~+/-]{8,}=*\s*$/i.test(value);
  return redactAuthorizationHeaders(value)
    .replace(COOKIE_HEADER_RE, (whole, prefix, pairs) =>
      pairs === undefined ? whole : `${prefix}[REDACTED]`,
    )
    .replace(SCHEME_CREDENTIAL_RE, (whole, scheme, space, credential) =>
      // "Bearer:x" with nothing between is a header form, not a sentence.
      bare || /^:["']?$/.test(space) || CREDENTIAL_SHAPE_RE.test(credential)
        ? `${scheme}${space}[REDACTED]`
        : whole,
    );
}

// Rules that see what the ones above do not. They run after all of those,
// because a value removed early can be the word a later rule goes by
// ("Bearer", "authorization"): run last, they can only remove more.

// A credential named in plain prose, with no ":" or "=" ("got token x"). Narrow
// on purpose: only a value of 16 or more token characters that holds a digit.
const PROSE_CREDENTIAL_RE =
  /(?<![A-Za-z0-9])((?:token|password|secret|api[ \t_-]?key)(?:[ \t]+(?:is|was))?[ \t]+)(?=[A-Za-z._~+/=-]{0,256}[0-9])[A-Za-z0-9._~+/=-]{16,}/gi;

// A literal \u0026 is an "&" that was never unescaped: it separates pairs.
const ESCAPED_QUERY_PARAM_RE =
  /(&amp;|\\u0026|[?&#])([A-Za-z][\w-]*)=((?:(?!\\u0026)[^&#;,\s?"'`<>])+)/gi;
// The same pair after a URL was re-serialised, which encodes it.
const ENCODED_QUERY_PARAM_RE = /(%5Cu0026)([A-Za-z][\w-]*)%3D((?:(?!%5Cu0026)[^&#\s"'`<>])+)/gi;
// A quoted value, after the marker redactUrl left if it cut the URL at that
// quote. Only credential names match, so that another parameter's quoted value
// is still searched for the pairs inside it.
const QUOTED_QUERY_PARAM_RE =
  /(&amp;|\\u0026|[?&#])(code|key|sig|(?:x-(?:amz|goog)-)?signature|mac|jwt|sid|state)=(?:%5BREDACTED%5D)?(?:"[^"\r\n]*"|'[^'\r\n]*')/gi;
// A quoted value given to a bare sig or signature. Other URL-only names (code,
// state, key) are ordinary words in prose and are not matched here.
const QUOTED_SIGNATURE_RE = /\b(sig|signature)([ \t]*[=:][ \t]*)(["'])[^"'\r\n]*\3/gi;

// The pair scan in redactPairs consumes the value of every pair, sensitive or not, so in
// "Error: token=x" the harmless "Error:" swallows the pair behind it. A second
// scan over its output reads only "key:" or "key=", and takes a value only for
// a sensitive key. It only replaces text, so it cannot expose anything.
const NESTED_PAIR_KEY_RE =
  /(?<=^|\\u0026|[&#;,\s?:=]|[:=][ \t]*["'])([A-Za-z][\w-]*(?:[.:][\w-]+)?)\s*[=:]\s*/gi;
const PAIR_VALUE_RE = /"[^"]*"|'[^']*'|(?:(?!\\u0026)[^&#;,\s?])+/y;

function redactNestedPairs(value, urlKeyClass = null) {
  const head = new RegExp(NESTED_PAIR_KEY_RE);
  const held = new RegExp(PAIR_VALUE_RE);
  let out = "";
  let copied = 0;
  for (let match = head.exec(value); match; match = head.exec(value)) {
    const key = match[1];
    if (!SENSITIVE_KEY.test(key) && !urlKeyClass?.test(key)) continue;
    held.lastIndex = head.lastIndex;
    const secret = held.exec(value)?.[0];
    if (secret === undefined || secret.startsWith("%5BREDACTED%5D")) continue;
    // In label="Password:" the quote after the separator closes the outer
    // value; it does not open one for this key.
    const before = value[match.index - 1];
    if ((before === '"' || before === "'") && secret.startsWith(before)) continue;
    out += `${value.slice(copied, head.lastIndex)}[REDACTED]`;
    copied = held.lastIndex;
    head.lastIndex = copied;
  }
  return out + value.slice(copied);
}

// Two shapes the other pair scans do not see: a quoted key (JSON or an object
// literal inside other text, its quotes perhaps backslash-escaped), and a pair
// straight after "(", "[", "{" or "|". Like the scan above, this one only
// replaces values.
const WRAPPED_PAIR_KEY_RE =
  /(?<!\\)(\\*)(["'])([\w.:-]+)\1\2\s*[=:]\s*|(?<=[([{|])([A-Za-z][\w-]*(?:[.:][\w-]+)?)\s*[=:]\s*/g;
// An unquoted value also ends at a closing bracket or a pipe.
const WRAPPED_VALUE_RE = /(?:(?!\\u0026)[^&#;,\s?)\]}|])+/y;
const VALUE_QUOTE_RE = /\\*["']/y;

// Where the text of a quoted value ends: at the matching quote, escaped as
// deeply as the opening one, or else at the end of the line.
function quotedValueEnd(value, from, depth, quote) {
  const stop = /["'\r\n]/g;
  stop.lastIndex = from;
  for (let found = stop.exec(value); found; found = stop.exec(value)) {
    if (found[0] === "\r" || found[0] === "\n") return found.index;
    if (found[0] !== quote) continue;
    let slashes = 0;
    while (found.index - slashes > from && value[found.index - slashes - 1] === "\\") slashes += 1;
    if (slashes % (2 * (depth + 1)) === depth) return found.index - depth;
  }
  return value.length;
}

function redactWrappedPairs(value) {
  const head = new RegExp(WRAPPED_PAIR_KEY_RE);
  const openingQuote = new RegExp(VALUE_QUOTE_RE);
  const unquoted = new RegExp(WRAPPED_VALUE_RE);
  let out = "";
  let copied = 0;
  for (let match = head.exec(value); match; match = head.exec(value)) {
    const key = match[3] ?? match[4];
    if (!SENSITIVE_KEY.test(key)) continue;
    let start = head.lastIndex;
    let end = start;
    openingQuote.lastIndex = start;
    const opening = openingQuote.exec(value)?.[0];
    if (opening) {
      start += opening.length;
      end = quotedValueEnd(value, start, opening.length - 1, opening.at(-1));
    } else if (value[start] !== "[" && value[start] !== "{") {
      // An object or array is not one value; "[REDACTED]" is left as it is.
      unquoted.lastIndex = start;
      const secret = unquoted.exec(value)?.[0] ?? "";
      if (/^(?:%[0-9A-F]{2}|["'])*(?:\[|%5B)REDACTED/i.test(secret)) continue;
      end = start + secret.length;
      // Quotes at the end belong to the surrounding text.
      while (end > start && `"'\\`.includes(value[end - 1])) end -= 1;
      // "(auth.js:12:5)" is a stack frame, not a credential.
      if (key.includes(".") && match[0] === `${key}:` && /^\d+(?::\d+)?$/.test(secret)) continue;
    }
    if (end === start) continue;
    out += `${value.slice(copied, start)}[REDACTED]`;
    copied = end;
    head.lastIndex = end;
  }
  return out + value.slice(copied);
}

// In a URL fragment the URL-only names are keys too.
function redactFragments(value) {
  const scan = (url) => {
    const hash = url.indexOf("#") + 1;
    if (hash === 0) return url;
    return url.slice(0, hash) + redactNestedPairs(url.slice(hash), URL_CREDENTIAL_PARAM);
  };
  return URL.canParse(value) ? scan(value) : value.replace(EMBEDDED_URL_RE, scan);
}

function redactLate(value) {
  const params = value
    .replace(PROSE_CREDENTIAL_RE, "$1[REDACTED]")
    .replace(QUOTED_SIGNATURE_RE, "$1$2$3[REDACTED]$3")
    .replace(QUOTED_QUERY_PARAM_RE, "$1$2=[REDACTED]")
    .replace(ESCAPED_QUERY_PARAM_RE, (whole, prefix, key, secret) =>
      URL_CREDENTIAL_PARAM.test(key) && !secret.startsWith("%5BREDACTED%5D")
        ? `${prefix}${key}=[REDACTED]`
        : whole,
    )
    .replace(ENCODED_QUERY_PARAM_RE, (whole, prefix, key, secret) =>
      (URL_CREDENTIAL_PARAM.test(key) || SENSITIVE_KEY.test(key)) &&
      !secret.startsWith("%5BREDACTED%5D")
        ? `${prefix}${key}%3D%5BREDACTED%5D`
        : whole,
    );
  return redactWrappedPairs(redactNestedPairs(redactFragments(params)));
}

// The rules above and below run one after another, so what one removes can be
// what a later one goes by: a value taken as "token: password:" left the
// password after it, and a URL password holding "token: x@host" lost the "@"
// that marks it. So before that chain, every rule is also run by itself over the
// text as it arrived, and everything any of them would hide is hidden. A label
// that is another label's value counts too. Each scan moves only forwards.
const PAIR_HEAD_RE = /(?<=^|[&#;,\s?])([A-Za-z][\w-]*(?:[.:][\w-]+)?)\s*[=:]\s*/g;
const PAIR_RUN_RE = /[^&#;,\s?]+/y;
const NESTED_RUN_RE = /(?:(?!\\u0026)[^&#;,\s?])+/y;
const SCHEME_HEAD_RE = /\b(bearer|basic)(:["']?|\s*:\s+["']?|\s+)(?=[A-Za-z0-9._~+/-]{8})/gi;
const SCHEME_RUN_RE = /[A-Za-z0-9._~+/-]+=*/y;
const ENCODED_MARKER = "%5BREDACTED%5D";

// Where the run that starts at a given place ends. A later start inside the same
// run ends where it did, so no character is read twice.
function runEnds(text, pattern) {
  const run = new RegExp(pattern);
  let end = -1;
  return (from) => {
    if (from < end) return end;
    run.lastIndex = from;
    if (!run.test(text)) return from;
    end = run.lastIndex;
    return end;
  };
}

// The value of a pair: to its closing quote if it has one, else the run.
function pairValueEnds(text, pattern) {
  const runEnd = runEnds(text, pattern);
  const next = { '"': -1, "'": -1 };
  return (from) => {
    const quote = text[from];
    if (quote !== '"' && quote !== "'") return runEnd(from);
    if (next[quote] <= from) {
      const found = text.indexOf(quote, from + 1);
      next[quote] = found < 0 ? text.length : found;
    }
    return next[quote] < text.length ? next[quote] + 1 : runEnd(from);
  };
}

// redactPairs, redactNestedPairs and the fragment passes.
function pairSpans(text, spans, { head, run, urlKeyClass = null, offset = 0, nested = false }) {
  const valueEnd = pairValueEnds(text, run);
  for (const match of text.matchAll(head)) {
    const key = match[1];
    if (!SENSITIVE_KEY.test(key) && !urlKeyClass?.test(key)) continue;
    const start = match.index + match[0].length;
    if (nested) {
      const before = text[match.index - 1];
      if (text.startsWith(ENCODED_MARKER, start)) continue;
      // In label="Password:" the quote closes the outer value.
      if ((before === '"' || before === "'") && text[start] === before) continue;
    }
    spans.push([offset + start, offset + valueEnd(start)]);
  }
}

function wrappedSpans(text, spans) {
  const openingQuote = new RegExp(VALUE_QUOTE_RE);
  const runEnd = runEnds(text, WRAPPED_VALUE_RE);
  let quotedTo = 0;
  for (const match of text.matchAll(WRAPPED_PAIR_KEY_RE)) {
    const key = match[3] ?? match[4];
    if (!SENSITIVE_KEY.test(key)) continue;
    let start = match.index + match[0].length;
    openingQuote.lastIndex = start;
    const opening = openingQuote.exec(text)?.[0];
    let end = start;
    if (opening) {
      // As in the rule itself, a name inside a quoted value opens no other, so
      // no stretch is searched for a closing quote twice.
      if (match.index < quotedTo) continue;
      start += opening.length;
      end = quotedValueEnd(text, start, opening.length - 1, opening.at(-1));
      quotedTo = end;
    } else if (text[start] !== "[" && text[start] !== "{") {
      end = runEnd(start);
      const secret = text.slice(start, Math.min(end, start + 64));
      if (/^(?:%[0-9A-F]{2}|["'])*(?:\[|%5B)REDACTED/i.test(secret)) continue;
      // Quotes at the end belong to the surrounding text.
      while (end > start && `"'\\`.includes(text[end - 1])) end -= 1;
      // "(auth.js:12:5)" is a stack frame, not a credential.
      if (key.includes(".") && match[0] === `${key}:`) {
        if (/^\d+(?::\d+)?$/.test(text.slice(start, runEnd(start)))) continue;
      }
    }
    spans.push([start, end]);
  }
}

// Bearer and Basic. A later head inside an earlier value is judged as well.
function schemeSpans(text, spans) {
  const bare = /^\s*(bearer|basic)(?::|\s)\s*[A-Za-z0-9._~+/-]{8,}=*\s*$/i.test(text);
  const runEnd = runEnds(text, SCHEME_RUN_RE);
  const shape = new RegExp(CREDENTIAL_SHAPE_RE, "g");
  let measured = -1;
  let lastShape = -1;
  for (const match of text.matchAll(SCHEME_HEAD_RE)) {
    const start = match.index + match[0].length;
    const end = runEnd(start);
    if (end !== measured) {
      measured = end;
      lastShape = -1;
      const value = text.slice(start, end);
      shape.lastIndex = 0;
      for (let found = shape.exec(value); found; found = shape.exec(value)) {
        lastShape = start + found.index;
        shape.lastIndex = found.index + 1;
      }
    }
    if (bare || /^:["']?$/.test(match[2]) || lastShape >= start) spans.push([start, end]);
  }
}

// What redactUrlParts removes from a URL, as places in the text that held it:
// the user and password, the named query values and the fragment pairs.
function urlSpans(value, offset, spans) {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  const colon = value.indexOf(":") + 1;
  if (url.username || url.password) {
    const skip = /[/\\\t\r\n]*/y;
    skip.lastIndex = colon;
    skip.test(value);
    const start = skip.lastIndex;
    const special = /^(?:https?|wss?|ftp|file):$/.test(url.protocol);
    const ends = special ? /[/\\?#]/g : /[/?#]/g;
    ends.lastIndex = start;
    const authority = value.slice(start, ends.exec(value)?.index ?? value.length);
    const at = authority.lastIndexOf("@");
    if (at >= 0) spans.push([offset + start, offset + start + at]);
  }
  const hash = value.indexOf("#");
  const beforeHash = hash < 0 ? value : value.slice(0, hash);
  const query = beforeHash.indexOf("?");
  if (query >= 0) {
    let at = query + 1;
    for (const pair of beforeHash.slice(at).split("&")) {
      const equals = pair.indexOf("=");
      if (equals >= 0) {
        const name = new URLSearchParams(pair.slice(0, equals)).keys().next().value ?? "";
        if (SENSITIVE_KEY.test(name) || URL_CREDENTIAL_PARAM.test(name))
          spans.push([offset + at + equals + 1, offset + at + pair.length]);
      }
      at += pair.length + 1;
    }
  }
  if (hash >= 0) {
    for (const head of [PAIR_HEAD_RE, NESTED_PAIR_KEY_RE]) {
      pairSpans(value.slice(hash + 1), spans, {
        head,
        run: NESTED_RUN_RE,
        urlKeyClass: URL_CREDENTIAL_PARAM,
        offset: offset + hash + 1,
      });
    }
  }
}

// Each rule that is one pattern, with where its secret starts and how much
// follows it, or null when the rule leaves that match alone.
const tail = (match, secret) => [match[0].length - secret.length, 0];
const MATCH_RULES = [
  [
    QUERY_PARAM_RE,
    (m) =>
      URL_CREDENTIAL_PARAM.test(m[2]) && !m[3].startsWith(ENCODED_MARKER) ? tail(m, m[3]) : null,
  ],
  [
    ESCAPED_QUERY_PARAM_RE,
    (m) =>
      URL_CREDENTIAL_PARAM.test(m[2]) && !m[3].startsWith(ENCODED_MARKER) ? tail(m, m[3]) : null,
  ],
  [
    ENCODED_QUERY_PARAM_RE,
    (m) =>
      (URL_CREDENTIAL_PARAM.test(m[2]) || SENSITIVE_KEY.test(m[2])) &&
      !m[3].startsWith(ENCODED_MARKER)
        ? tail(m, m[3])
        : null,
  ],
  // These two look again from inside their match: a name can sit in the quoted
  // value of another. Each value ends at the next quote, so this stays linear.
  [QUOTED_QUERY_PARAM_RE, (m) => [m[1].length + m[2].length + 1, 0], true],
  [QUOTED_SIGNATURE_RE, (m) => [m[1].length + m[2].length + 1, 1], true],
  [PROSE_CREDENTIAL_RE, (m) => [m[1].length, 0]],
  [COOKIE_HEADER_RE, (m) => (m[2] === undefined ? null : [m[1].length, 0])],
];

function redactAloneRules(value) {
  const spans = [];
  urlSpans(value, 0, spans);
  for (const match of value.matchAll(EMBEDDED_URL_RE)) urlSpans(match[0], match.index, spans);
  for (const [pattern, secretOf, again] of MATCH_RULES) {
    const scan = new RegExp(pattern);
    for (let match = scan.exec(value); match; match = scan.exec(value)) {
      const at = secretOf(match);
      if (at) spans.push([match.index + at[0], match.index + match[0].length - at[1]]);
      if (again) scan.lastIndex = match.index + 1;
    }
  }
  redactAuthorizationHeaders(value, spans);
  schemeSpans(value, spans);
  pairSpans(value, spans, { head: PAIR_HEAD_RE, run: PAIR_RUN_RE });
  pairSpans(value, spans, { head: NESTED_PAIR_KEY_RE, run: NESTED_RUN_RE, nested: true });
  wrappedSpans(value, spans);

  spans.sort((a, b) => a[0] - b[0]);
  let out = "";
  let copied = 0;
  for (let index = 0; index < spans.length;) {
    const [start] = spans[index];
    let [, end] = spans[index];
    for (index += 1; index < spans.length && spans[index][0] <= end; index += 1)
      end = Math.max(end, spans[index][1]);
    if (end <= start) continue;
    // Quotes, backslashes and line breaks stay: the chain reads them to find
    // where a value ends, and none of them is the secret.
    const hidden = value.slice(start, end).replace(/[^"'`\\\r\n]+/g, "[REDACTED]");
    out += value.slice(copied, start) + hidden;
    copied = end;
  }
  return out + value.slice(copied);
}

// The rules one after another.
function redactChain(value) {
  const early = redactPairs(redactAuthSchemes(redactQueryParams(redactProse(value))));
  // Once before the URL pass, which would encode quotes and spaces, and once
  // on what it leaves in a fragment.
  const late = redactLate(early);
  const chained = redactLate(redactUrlParts(late));
  // A string that parses as one URL loses its line breaks, so one value can run
  // over several lines. The marker the first late pass writes can end that
  // parse, so the URL pass is also run without it.
  if (late === early || !URL.canParse(early)) return chained;
  return shownByBoth(chained, redactUrlParts(early));
}

const PIECE_RE = /\[REDACTED\]|%5BREDACTED%5D|[A-Za-z0-9]+|[^]/g;
const RESYNC = 64;

// The text of `second` that `first` shows too, in order, with a marker wherever
// either has something the other does not. Every unbroken stretch of it is an
// unbroken stretch of both, so it shows nothing that either of them hides.
function shownByBoth(first, second) {
  const a = first.match(PIECE_RE) ?? [];
  const b = second.match(PIECE_RE) ?? [];
  const marker = "[REDACTED]";
  let out = "";
  let at = 0;
  let marked = false;
  const mark = () => {
    if (!marked) out += marker;
    marked = true;
  };
  for (let index = 0; index < b.length; index += 1) {
    let found = -1;
    for (let j = at; j < a.length && j <= at + RESYNC; j += 1) {
      // To skip ahead takes two pieces in a row, so a lone space cannot.
      if (a[j] === b[index] && (j === at || a[j + 1] === b[index + 1])) {
        found = j;
        break;
      }
    }
    if (found < 0 || b[index] === marker) mark();
    else {
      if (found > at) mark();
      out += b[index];
      marked = false;
    }
    if (found >= 0) at = found + 1;
  }
  return out;
}

// Both what the chain hides and what any rule hides on its own. The second needs
// its own run of the chain, over a text with those secrets already gone: a
// removal can change what the chain goes by, so neither run is enough alone.
function redactString(value) {
  const chained = redactChain(value);
  const floored = redactAloneRules(value);
  if (floored === value) return chained;
  const rest = redactChain(floored);
  return rest === chained ? chained : shownByBoth(chained, rest);
}

const HEADER_NAME_RE = /^(?:(?:proxy-)?authorization|(?:set-)?cookie)$/i;

// What this hides and what it leaves is shown by example in one place:
// csm-browse/SKILL.md, "What redaction hides, and what it does not".
export function redactTelemetry(value, key = "") {
  if (typeof value === "string") {
    if (key && SENSITIVE_KEY.test(key)) return "[REDACTED]";
    if (/^\s*[{[]/.test(value)) {
      try {
        return JSON.stringify(redactTelemetry(JSON.parse(value)));
      } catch {}
    }
    return redactString(value);
  }
  if (Array.isArray(value)) {
    // A header as a [name, value] pair.
    if (value.length === 2 && typeof value[0] === "string" && HEADER_NAME_RE.test(value[0]))
      return [value[0], "[REDACTED]"];
    return value.map((item) => redactTelemetry(item));
  }
  if (!value || typeof value !== "object") return value;
  const namedSensitive = typeof value.name === "string" && SENSITIVE_KEY.test(value.name);
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      namedSensitive && k === "value" ? "[REDACTED]" : redactTelemetry(v, k),
    ]),
  );
}
