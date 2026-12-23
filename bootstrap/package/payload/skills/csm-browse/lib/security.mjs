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

// Two classes of names. SENSITIVE_KEY is unanchored, so that it also matches
// camelCase names (apiToken, passwordHint); it judges object keys and pair
// names. URL_CREDENTIAL_PARAM holds exact parameter names (OAuth code and state,
// sig, sid and the like); its anchors leave look-alikes (keynote, codes) alone.
// Where each is applied, and what that hides, is shown by the examples in
// csm-browse/SKILL.md, "What redaction hides, and what it does not".
const URL_CREDENTIAL_PARAM = /^(code|key|sig|(x-(amz|goog)-)?signature|mac|jwt|sid|state)$/i;

// For callers that write a URL into a message that may be redacted again. In a
// string that does not parse as a URL, replacing a parameter can stop the line
// rules from reading the rest (a password before `;token=x`), so for such a
// string the result is joined with what those rules leave of it.
export function redactUrl(value) {
  if (typeof value !== "string") return value;
  const parts = redactLate(redactUrlParts(value));
  return URL.canParse(value) ? parts : shownByBoth(parts, redactTelemetry(value));
}

// Writes the query that `url.searchParams.set(key, "[REDACTED]")` for each
// credential key, taken in order, used to leave: the first pair of each such
// name holds the marker, its later pairs are gone, every other pair stays. It
// reads the pairs once; a `set` per name read the whole list again each time. A
// query with no such name is not written again.
function markCredentialParams(url, isCredential) {
  const pairs = [];
  const marked = new Set();
  for (const [key, value] of url.searchParams) {
    if (!isCredential(key)) pairs.push([key, value]);
    else if (!marked.has(key)) {
      marked.add(key);
      pairs.push([key, "[REDACTED]"]);
    }
  }
  if (marked.size === 0) return;
  url.search = new URLSearchParams(pairs).toString();
  // One `set` of a name that is marked already changes no pair, and it writes
  // the URL the way each `set` did: on Node 22 that drops the spaces at the end
  // of a path such as `x:a ?sid=1`, which assigning `url.search` keeps.
  const [first] = marked;
  url.searchParams.set(first, "[REDACTED]");
}

function redactUrlParts(value) {
  try {
    const url = new URL(value);
    markCredentialParams(url, (key) => SENSITIVE_KEY.test(key) || URL_CREDENTIAL_PARAM.test(key));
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
  // The prefix class holds '?' for a ?name= pair with no '&' before it, and the
  // value class leaves '?' out so that a value stops before the next one.
  // urlKeyClass is passed for URL fragments, whose pair names are exact words;
  // without it a name such as the `code` in "Exit code: 1" is judged by
  // SENSITIVE_KEY alone.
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
// redactPairs' `key: value` pair scan would take it as one value (`ws:` as a
// name, `//host/x?token=...` as its value). So each embedded URL that the
// pattern finds is redacted on its own first.
const EMBEDDED_URL_RE = /\b(?:https?|wss?|ftp):\/\/[^\s<>"']+/gi;

function redactProse(value) {
  return value.replace(EMBEDDED_URL_RE, (m) => redactUrlParts(m));
}

// Credential headers quoted in prose. redactPairs stops at the first space, so
// on its own it removes the scheme word and leaves what follows. Group 1 is a
// quote around the whole header, group 3 the separator.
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

// The scheme word does not say where the credential ends, so the match is not
// cut at a space. Page text reaches this, and a line can hold any number of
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

// Further rules. They run after the ones above, because a value removed early
// can be the word a later rule goes by ("Bearer", "authorization").

// A credential named in plain prose, with no ":" or "=" ("got token x"). Narrow
// on purpose: it asks for a long value with a digit in it.
const PROSE_CREDENTIAL_RE =
  /(?<![A-Za-z0-9])((?:token|password|secret|api[ \t_-]?key)(?:[ \t]+(?:is|was))?[ \t]+)(?=[A-Za-z._~+/=-]{0,256}[0-9])[A-Za-z0-9._~+/=-]{16,}/gi;

// A literal \u0026 is an "&" that was never unescaped: it separates pairs.
const ESCAPED_QUERY_PARAM_RE =
  /(&amp;|\\u0026|[?&#])([A-Za-z][\w-]*)=((?:(?!\\u0026)[^&#;,\s?"'`<>])+)/gi;
// The same pair after a URL was re-serialised, which encodes it.
const ENCODED_QUERY_PARAM_RE = /(%5Cu0026)([A-Za-z][\w-]*)%3D((?:(?!%5Cu0026)[^&#\s"'`<>])+)/gi;
// A quoted value, after the marker redactUrl left if it cut the URL at that
// quote. The names listed here match; another parameter's quoted value is left
// to the pair scans, which look inside it.
const QUOTED_QUERY_PARAM_RE =
  /(&amp;|\\u0026|[?&#])(code|key|sig|(?:x-(?:amz|goog)-)?signature|mac|jwt|sid|state)=(?:%5BREDACTED%5D)?(?:"[^"\r\n]*"|'[^'\r\n]*')/gi;
// A quoted value given to a bare sig or signature. Other URL-only names (code,
// state, key) are ordinary words in prose and are not matched here.
const QUOTED_SIGNATURE_RE = /\b(sig|signature)([ \t]*[=:][ \t]*)(["'])[^"'\r\n]*\3/gi;

// The pair scan in redactPairs consumes the value of every pair, so in
// "Error: token=x" the harmless "Error:" takes the pair behind it. A second
// scan over its output reads "key:" or "key=" alone, and takes the value when
// the key is in one of the two classes it was given.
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

// The rules one after another. Exported for the tests.
export function redactChain(value) {
  const redacted = redactPairs(redactAuthSchemes(redactQueryParams(redactProse(value))));
  // Once before the URL pass, which would encode quotes and spaces, and once
  // on what it leaves in a fragment.
  return redactLate(redactUrlParts(redactLate(redacted)));
}

// ---- Frozen copy: the string rules as they were before the T025 change ----
// Do not change anything from here to the end of the frozen copy, and add no
// rule to it: new rules go into redactChain. It is a floor only:
// redactTelemetry joins what it and redactChain leave.
// It shares one helper with the rules above, markCredentialParams, which
// redactUrlBefore calls, and no pattern: a change to that helper changes this
// floor too.

const SENSITIVE_KEY_BEFORE =
  /(pass(word)?|token|secret|api[-_]?key|auth|cookie|credential|session)/i;

const URL_CREDENTIAL_PARAM_BEFORE = /^(code|key|sig|(x-(amz|goog)-)?signature|mac|jwt|sid|state)$/i;

function redactUrlBefore(value) {
  if (typeof value !== "string") return value;
  try {
    const url = new URL(value);
    markCredentialParams(
      url,
      (key) => SENSITIVE_KEY_BEFORE.test(key) || URL_CREDENTIAL_PARAM_BEFORE.test(key),
    );
    if (url.hash)
      url.hash = `#${redactPairsBefore(url.hash.slice(1), URL_CREDENTIAL_PARAM_BEFORE)}`;
    if (url.username || url.password) {
      url.username = "";
      url.password = "[REDACTED]";
    }
    return url.toString();
  } catch {
    return value;
  }
}

function redactPairsBefore(value, urlKeyClass = null) {
  return value.replace(
    /(^|[&#;,\s?])([A-Za-z][\w-]*(?:[.:][\w-]+)?)\s*([=:])\s*("[^"]*"|'[^']*'|[^&#;,\s?]+)/gi,
    (whole, prefix, key, separator, _secret) =>
      SENSITIVE_KEY_BEFORE.test(key) || (urlKeyClass !== null && urlKeyClass.test(key))
        ? `${prefix}${key}${separator}[REDACTED]`
        : whole,
  );
}

const QUERY_PARAM_BEFORE_RE = /(&amp;|[?&#])([A-Za-z][\w-]*)=([^&#;,\s?"'`<>]+)/g;

function redactQueryParamsBefore(value) {
  return value.replace(QUERY_PARAM_BEFORE_RE, (whole, prefix, key, secret) =>
    URL_CREDENTIAL_PARAM_BEFORE.test(key) && !secret.startsWith("%5BREDACTED%5D")
      ? `${prefix}${key}=[REDACTED]`
      : whole,
  );
}

const EMBEDDED_URL_BEFORE_RE = /\b(?:https?|wss?|ftp):\/\/[^\s<>"']+/gi;

function redactProseBefore(value) {
  return value.replace(EMBEDDED_URL_BEFORE_RE, (m) => redactUrlBefore(m));
}

const AUTHORIZATION_BEFORE_RE =
  /(["'`]?)\b((?:proxy-)?authorization)((?:\\*["'`])?\]?\s*[:=]\s*|\\*["'`]\]?\s*,\s*(?=\\*["'`])|[ \t]+(?=(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk|oauth|aws4-hmac-sha256)[ \t]+(?:(?=[A-Za-z._~-]*[0-9+/=_])[A-Za-z0-9._~+/=-]{8,}|[A-Za-z0-9._~+/=-]{16,})|(?:[A-Za-z][\w-]*[ \t]+)?(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}))/gi;
const QUOTED_SCHEME_BEFORE_RE =
  /^(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk|oauth|custom)$/i;
const COOKIE_HEADER_BEFORE_RE =
  /\b((?:set-)?cookie\s*:\s*)(?:(?!\bcookie[^\S\r\n]*(?::[^\S\r\n]*)?[\r\n])[^\r\n"'=])*(=[^\r\n"']*)?/gi;
const SCHEME_CREDENTIAL_BEFORE_RE =
  /\b(bearer|basic)(:["']?|\s*:\s+["']?|\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi;
const CREDENTIAL_SHAPE_BEFORE_RE = /[0-9_~+/=]|[a-z][A-Z]|\.[A-Za-z]/;

function closingQuoteBefore(line, start, quote) {
  let end = line.indexOf(quote, start);
  while (end > start && line[end - 1] === "\\") end = line.indexOf(quote, end + quote.length);
  if (end < 0) return -1;
  let last = end - 1;
  while (last >= start && /\s/.test(line[last])) last -= 1;
  if (last >= start && line[last] === "=") return -1;
  const next = line[end + quote.length];
  return next === undefined || /[\s,;}\])>&|]/.test(next) ? end : -1;
}

function redactAuthorizationHeadersBefore(value) {
  const header = new RegExp(AUTHORIZATION_BEFORE_RE);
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
      while (nextBreak && nextBreak.index < match.index) {
        lineStart = lineBreak.lastIndex;
        nextBreak = lineBreak.exec(value);
      }
      lineBreak.lastIndex = start;
      lineEnd = lineBreak.exec(value)?.index ?? value.length;
      lineBreak.lastIndex = nextBreak ? nextBreak.index + nextBreak[0].length : value.length;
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
    let end = quote ? closingQuoteBefore(line, start + opening.length, quote) : -1;
    if (
      opening &&
      end >= 0 &&
      /[ \t]/.test(line[end + quote.length] ?? "") &&
      end - start <= 24 &&
      QUOTED_SCHEME_BEFORE_RE.test(line.slice(start + opening.length, end))
    ) {
      end = -1;
    }
    out += `${value.slice(copied, start)}${opening}[REDACTED]`;
    copied = end < 0 ? lineEnd : end;
    header.lastIndex = copied;
  }
  return out + value.slice(copied);
}

function redactAuthSchemesBefore(value) {
  const bare = /^\s*(bearer|basic)(?::|\s)\s*[A-Za-z0-9._~+/-]{8,}=*\s*$/i.test(value);
  return redactAuthorizationHeadersBefore(value)
    .replace(COOKIE_HEADER_BEFORE_RE, (whole, prefix, pairs) =>
      pairs === undefined ? whole : `${prefix}[REDACTED]`,
    )
    .replace(SCHEME_CREDENTIAL_BEFORE_RE, (whole, scheme, space, credential) =>
      bare || /^:["']?$/.test(space) || CREDENTIAL_SHAPE_BEFORE_RE.test(credential)
        ? `${scheme}${space}[REDACTED]`
        : whole,
    );
}

// Exported for the test that pins this copy to the old behaviour.
export function redactBefore(value) {
  return redactUrlBefore(
    redactPairsBefore(redactAuthSchemesBefore(redactQueryParamsBefore(redactProseBefore(value)))),
  );
}

// ---- End of the frozen copy ----

const PIECE_RE = /\[REDACTED\]|%5BREDACTED%5D|[A-Za-z0-9]+|[^]/g;
const RESYNC = 64;

// Joins two redactions of one text. It walks `second` piece by piece and keeps a
// piece where `first` has it too, further on than the last one kept and at most
// RESYNC pieces ahead; everything else becomes a marker. So an unbroken stretch
// of the result between markers occurs in both. Where `first` runs on for more
// than that with text `second` does not have, the two may not be lined up
// again, and what follows is then replaced, readable text included.
export function shownByBoth(first, second) {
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

const MARKER = "[REDACTED]";

// Makes one result from two values, from their parts up. `answer` answers for a
// pair at once ({ out }) or names its pairs of parts and how to build from their
// results ({ pairs, build }). The stack is a list, not the call stack: a logged
// value can be nested more deeply than calls can go.
function descend(a, b, answer) {
  const first = answer(a, b);
  if (!first.pairs) return first.out;
  const stack = [{ ...first, done: [] }];
  for (;;) {
    const top = stack.at(-1);
    if (top.done.length < top.pairs.length) {
      const next = answer(...top.pairs[top.done.length]);
      if (next.pairs) stack.push({ ...next, done: [] });
      else top.done.push(next.out);
    } else {
      const out = top.build(top.done);
      stack.pop();
      if (stack.length === 0) return out;
      stack.at(-1).done.push(out);
    }
  }
}

const isObject = (value) => Boolean(value) && typeof value === "object";

// Two objects, or two arrays, with the same keys.
function sameShape(a, b) {
  const keys = Object.keys(a);
  return (
    Array.isArray(a) === Array.isArray(b) &&
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k))
  );
}

// An array or an object, as `like` is, with `values` under `keys`.
function rebuilt(like, keys, values) {
  if (!Array.isArray(like)) return Object.fromEntries(keys.map((k, at) => [k, values[at]]));
  const out = Array.from({ length: like.length });
  for (const [at, k] of keys.entries()) out[k] = values[at];
  return out;
}

// Whether two results of redactValue are equal, part by part.
function sameValue(a, b) {
  return descend(a, b, (x, y) => {
    if (Object.is(x, y)) return { out: true };
    if (!isObject(x) || !isObject(y) || !sameShape(x, y)) return { out: false };
    return {
      pairs: Object.keys(x).map((k) => [x[k], y[k]]),
      build: (done) => done.every(Boolean),
    };
  });
}

function parsedJson(text) {
  if (!/^\s*[{[]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Equal parts stay. Two texts that are both JSON are joined as values, two
// other texts by `strings`. Parts of different kinds or keys are the marker.
// One descent: no call here compares a whole subtree first.
function joinValues(a, b, strings) {
  return descend(a, b, (x, y) => {
    if (Object.is(x, y)) return { out: x };
    if (typeof x === "string" && typeof y === "string") {
      const [p, q] = [parsedJson(x), parsedJson(y)];
      const joined = p === undefined || q === undefined ? strings(x, y) : joinParsed(p, q, strings);
      return { out: joined };
    }
    if (!isObject(x) || !isObject(y) || !sameShape(x, y)) return { out: MARKER };
    const keys = Object.keys(x);
    return { pairs: keys.map((k) => [x[k], y[k]]), build: (done) => rebuilt(x, keys, done) };
  });
}

// Two parsed texts, joined and written again. JSON.parse reads a text nested
// more deeply than JSON.stringify can write; the fallback for such a text is the
// marker alone, which shows nothing of it.
function joinParsed(x, y, strings) {
  try {
    return JSON.stringify(joinValues(x, y, strings));
  } catch {
    return MARKER;
  }
}

// `next` with every part that differs from `last` replaced by the marker, and
// with it the `value` beside a `name` that differs, and the second item of a
// two-item list whose first is a text that differs: a further application could
// still hide those. One descent: each part answers whether it is the same, so
// whether a `name` differs comes from its own visit. Where `next` has no `name`
// of its own, the two names are compared directly.
export function withoutUnsettled(last, next) {
  return descend(last, next, (was, is) => {
    if (Object.is(was, is)) return { out: { out: is, same: true } };
    if (!isObject(was) || !isObject(is)) return { out: { out: MARKER, same: false } };
    const keys = Object.keys(is);
    return {
      pairs: keys.map((k) => [was[k], is[k]]),
      build: (done) => {
        const values = done.map((part) => part.out);
        if (Array.isArray(is)) {
          const pairMoved =
            is.length === 2 && typeof is[0] === "string" && !Object.is(was[0], is[0]);
          if (pairMoved) values[1] = MARKER;
        } else {
          const name = keys.indexOf("name");
          const nameMoved = name === -1 ? was.name !== is.name : !done[name].same;
          if (nameMoved && keys.includes("value")) values[keys.indexOf("value")] = MARKER;
        }
        return {
          out: rebuilt(is, keys, values),
          same: sameShape(was, is) && done.every((part) => part.same),
        };
      },
    };
  }).out;
}

// The walk with one rule set is applied to the whole value until the whole value
// stops changing: a second application can hide what the first left, in a text
// or in the `value` beside a `name` that the first one rewrote. At most
// SETTLE_ROUNDS applications are made. If the last of them still changes
// something, what it changed is replaced by the marker, even where one more
// application would change nothing.
const SETTLE_ROUNDS = 8;

function settle(rules, value, key) {
  const seen = new Map();
  const once = (text) => {
    let out = seen.get(text);
    if (out === undefined) seen.set(text, (out = rules(text)));
    return out;
  };
  let last = value;
  let next = redactValue(value, key, once);
  for (let round = 1; round < SETTLE_ROUNDS && !sameValue(last, next); round += 1) {
    last = next;
    next = redactValue(last, key, once);
  }
  return withoutUnsettled(last, next);
}

const HEADER_NAME_RE = /^(?:(?:proxy-)?authorization|(?:set-)?cookie)$/i;

// What this hides and what it leaves is shown by example in one place:
// csm-browse/SKILL.md, "What redaction hides, and what it does not".
// Each rule set walks the value as it arrived, again and again (settle), and the
// two results are joined. The collectors redact a payload with this and then
// the whole entry again; fields they put in the entry itself, such as the
// errorText of a failed request, are redacted once.
// One call here shows nothing that two calls with either rule set alone hid:
//   - two applications of a rule set are among those settle makes, whole value
//     by whole value, so a `name` that starts to mark its `value`, or stops,
//     does so here as it did there;
//   - a further application shows no more than the one before it;
//   - the join shows no more than either settled value.
// The second step is an assumption: an application does not bring back text it
// was given without. It was compared on generated inputs, not proved; a URL can
// come out re-encoded.
export function redactTelemetry(value, key = "") {
  return joinValues(settle(redactChain, value, key), settle(redactBefore, value, key), shownByBoth);
}

// The walk over a logged value; `rules` is applied to the strings that the walk
// neither replaces nor parses as JSON.
function redactValue(value, key, rules) {
  if (typeof value === "string") {
    if (key && SENSITIVE_KEY.test(key)) return "[REDACTED]";
    if (/^\s*[{[]/.test(value)) {
      try {
        return JSON.stringify(redactValue(JSON.parse(value), "", rules));
      } catch {}
    }
    return rules(value);
  }
  if (Array.isArray(value)) {
    // A header as a [name, value] pair.
    if (value.length === 2 && typeof value[0] === "string" && HEADER_NAME_RE.test(value[0]))
      return [value[0], "[REDACTED]"];
    return value.map((item) => redactValue(item, "", rules));
  }
  if (!value || typeof value !== "object") return value;
  const namedSensitive = typeof value.name === "string" && SENSITIVE_KEY.test(value.name);
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      namedSensitive && k === "value" ? "[REDACTED]" : redactValue(v, k, rules),
    ]),
  );
}
