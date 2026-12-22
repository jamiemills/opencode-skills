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
  return value.replace(EMBEDDED_URL_RE, (m) => redactUrl(m));
}

// Credential headers quoted in prose. redactPairs stops at the first space, so
// on its own it removes only the scheme word and leaves the credential behind.
// Group 1 is a quote around the whole header, group 3 the separator. The
// separator is one of:
//   - ":" or "=", after the closing quote and/or bracket of the name;
//   - "," between a quoted name and a quoted value (array form);
//   - blanks only, when what follows looks like a scheme and a credential.
const AUTHORIZATION_RE =
  /(["'`]?)\b((?:proxy-)?authorization)((?:\\*["'`])?\]?\s*[:=]\s*|\\*["'`]\]?\s*,\s*(?=\\*["'`])|[ \t]+(?=(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk|oauth|aws4-hmac-sha256)[ \t]+(?:(?=[A-Za-z._~-]*[0-9+/=_])[A-Za-z0-9._~+/=-]{8,}|[A-Za-z0-9._~+/=-]{16,})|(?:[A-Za-z][\w-]*[ \t]+)?(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}))/gi;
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
function redactAuthorizationHeaders(value) {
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

const HEADER_NAME_RE = /^(?:(?:proxy-)?authorization|(?:set-)?cookie)$/i;

export function redactTelemetry(value, key = "") {
  if (typeof value === "string") {
    if (key && SENSITIVE_KEY.test(key)) return "[REDACTED]";
    if (/^\s*[{[]/.test(value)) {
      try {
        return JSON.stringify(redactTelemetry(JSON.parse(value)));
      } catch {}
    }
    const redacted = redactPairs(redactAuthSchemes(redactQueryParams(redactProse(value))));
    return redactUrl(redacted);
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
