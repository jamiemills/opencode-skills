// API Surface dimension — declaration-backed extractors.
//
// T211 owns this module. It is a pure text extractor: it consumes bounded
// artifact content (`{ path, text, value, format, ecosystem }`) and returns
// candidate operation records plus explicit diagnostics. It never probes,
// executes, or guesses endpoints.
//
// Supported literal subsets (conservative):
//   - Contracts: OpenAPI (2.0/3.x), AsyncAPI (2.x channels), GraphQL
//     Query/Mutation/Subscription fields, protobuf messages/services/rpcs,
//     WSDL portType/operation/binding/service/message declarations.
//   - Framework routes: Express/Fastify/Koa style `app.get('/path', ...)`
//     and NestJS `@Get('/path')` decorators; FastAPI `@app.get(...)` /
//     `@app.api_route(...)`; Flask `@app.route(...)`; Django `urlpatterns`
//     with `path()` literals and literal-only `re_path`/`url`; Actix attribute
//     macros and `web::resource`/`scope`/`route`; Axum `.route(...)` /
//     `.nest(...)` / `.route_service(...)`.
//   - RPC/events: protobuf `rpc` methods, WSDL `<operation>` names, GraphQL
//     operation fields, JS/TS `.emit('name')` and `CustomEvent('name')`.
//   - CLI trees: click/typer/argparse (Python), commander/yargs (JS/TS),
//     clap name/subcommands (Rust).
//   - Public exports: package.json `exports`/`main`/`module`/`types`/`bin`,
//     Python `__all__`, JS/TS `export` statements in entry files, Rust `pub`
//     items in library roots.
//
// Resolution policy: only direct literal strings and local constant aliases
// (single-file `const X = '/path'` forms) resolve to `observed`. Any other
// dynamic signature yields an `unverified` diagnostic with reason `DYNAMIC` and
// produces NO operation — name-only fixtures never create edges.
//
// False-positive guard (M1): comment/docstring strippers also track
// string/template/block-string span boundaries, and every call-syntax match
// whose start falls inside a string/comment span is rejected. Comment content
// is blanked; string content is kept (route path arguments live inside quotes)
// but its spans are tracked. GraphQL `#` comments and block strings and WSDL
// XML comments are stripped before dialect extraction, so calls embedded in
// literals or comments never become invented operations.
//
// ESM only. Zero npm deps. node: builtins only. Pure DATA; no filesystem,
// network, child-process, or executable access.
//
// Source-policy note (T201): this module imports only shared parsers and the
// API model; it never touches node:fs / node:child_process / node:process /
// node:vm / node:module, so the recurring capability gate remains closed.

import { parseYamlShallow } from "../../shared/parse.mjs";
import { API_LIMITS, isValidDetailValue, isValidSignatureToken } from "./model.mjs";
import { hasKeyPaths, normalizeYaml } from "./yaml-outline.mjs";

const ROUTE_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
  "all",
]);
const ROUTER_RECEIVERS =
  "(?:app|router|route|server|api|express|fastify|rest|[A-Za-z_$][\\w$]*(?:Router|_router|Routes))";
const PYTHON_RECEIVERS =
  "(?:app|router|api|blueprint|bp|[A-Za-z_]\\w*_(?:router|bp|app|api|blueprint))";

function basenameOf(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? path : path.slice(index + 1);
}

function extensionOf(path) {
  const base = basenameOf(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function isSafeRoutePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (!value.startsWith("/")) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  if (/[\\?#@]/.test(value)) return false;
  if (value.includes("://")) return false;
  if (!/^[\x21-\x7e]+$/.test(value)) return false;
  return true;
}

function routeIdentity(method, path) {
  return `${method}:${path}`;
}

function normalizeMethod(method) {
  if (method === null || method === undefined) return "ANY";
  const value = String(method).toUpperCase();
  return value === "GET" ||
    value === "POST" ||
    value === "PUT" ||
    value === "PATCH" ||
    value === "DELETE" ||
    value === "HEAD" ||
    value === "OPTIONS" ||
    value === "TRACE"
    ? value
    : "ANY";
}

function candidate({ category, dialect, signature, details, path, line, status = "observed" }) {
  return { category, dialect, signature, details, path, line, status };
}

function diagnostic(path, status, reason, line = null) {
  return { path, status, reason, line };
}

function contractCandidate(format, signature, version, path, line) {
  return candidate({
    category: "contract",
    dialect: format,
    signature,
    details: { format, version },
    path,
    line,
  });
}

function routeCandidate(method, pathValue, dialect, filePath, line, operationId = null, status) {
  return candidate({
    category: "route",
    dialect,
    signature: routeIdentity(normalizeMethod(method), pathValue),
    details: { method: normalizeMethod(method), operationId },
    path: filePath,
    line,
    status,
  });
}

function rpcCandidate(dialect, signature, service, method, filePath, line) {
  return candidate({
    category: "rpc",
    dialect,
    signature,
    details: { service, method },
    path: filePath,
    line,
  });
}

function eventCandidate(dialect, signature, emitter, filePath, line) {
  return candidate({
    category: "event",
    dialect,
    signature,
    details: { emitter },
    path: filePath,
    line,
  });
}

function cliCandidate(dialect, signature, command, filePath, line) {
  return candidate({
    category: "cli_command",
    dialect,
    signature,
    details: { command },
    path: filePath,
    line,
  });
}

function exportCandidate(dialect, signature, kind, moduleName, filePath, line) {
  return candidate({
    category: "public_export",
    dialect,
    signature,
    details: { kind, module: moduleName },
    path: filePath,
    line,
  });
}

function quotedTokens(value) {
  const tokens = [];
  const pattern = /(['"])([^'"]+)\1/g;
  for (const match of value.matchAll(pattern)) tokens.push(match[2]);
  return tokens;
}

// Number of entries in an ascending list whose key is <= target.
function upperBound(list, target, keyOf) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (keyOf(list[middle]) <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

// One-entry newline index so repeated lookups in one source stay logarithmic.
let newlineCache = { text: null, offsets: [] };

function lineIndexOf(text, offset) {
  if (newlineCache.text !== text) {
    const offsets = [];
    for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) offsets.push(at);
    newlineCache = { text, offsets };
  }
  return upperBound(newlineCache.offsets, offset - 1, (value) => value) + 1;
}

// ---------------------------------------------------------------------------
// Comment/docstring stripping (single, block, and triple-quoted forms)
//
// Route/RPC/event/CLI calls embedded in comments or docstrings must never
// become operations. Each stripper blanks comment content while preserving
// every newline and the character offsets of remaining source, so line numbers
// and regex matches stay stable. String/template/block-string literals are
// tracked as spans: their content is preserved (route path arguments live
// inside quotes) but every call-syntax match whose start index falls inside a
// tracked span is rejected, so calls embedded in literals never become
// invented operations.
//
// JS/TS regex literals are recognized too: a `/` that follows an
// expression-introducing token (`=`, `(`, `,`, `;`, `return`, ...) opens a
// regex literal whose quote characters are literal content. Without this a
// `'` or `"` inside a regex (e.g. `/['"]/`) is misread as string-open,
// swallowing the rest of the line and dropping real routes declared later on
// the same line. Regex content is tracked as a span so call-syntax inside it
// is rejected like any other literal.
// ---------------------------------------------------------------------------

const REGEX_PRECEDING_PUNCT = new Set([
  "(",
  "[",
  "{",
  "=",
  ":",
  ";",
  ",",
  "!",
  "&",
  "|",
  "?",
  "<",
  ">",
  "%",
  "^",
  "~",
]);
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "case",
  "delete",
  "void",
  "new",
  "in",
  "of",
  "do",
  "else",
  "if",
  "while",
  "for",
  "with",
  "switch",
  "await",
  "yield",
  "throw",
  "default",
]);

function isRegexStart(chars, index) {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(chars[cursor])) cursor--;
  if (cursor < 0) return true;
  const prev = chars[cursor];
  if (REGEX_PRECEDING_PUNCT.has(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = cursor;
    while (start >= 0 && /[A-Za-z0-9_$]/.test(chars[start])) start--;
    return REGEX_PRECEDING_KEYWORDS.has(chars.slice(start + 1, cursor + 1).join(""));
  }
  return false;
}

// `rustQuotes` treats `'` as a string opener only for character literals, so a
// lifetime (`'a`) does not hide the braces that follow it on the same line.
function stripCComments(source, allowTemplates, rustQuotes = false) {
  const chars = source.split("");
  const spans = [];
  let index = 0;
  let state = "code";
  let quote = null;
  let spanStart = -1;
  while (index < chars.length) {
    const current = chars[index];
    const next = chars[index + 1];
    if (state === "code") {
      if (current === "/" && next === "/") {
        state = "line";
        spanStart = index;
        chars[index] = " ";
        chars[index + 1] = " ";
        index += 2;
      } else if (current === "/" && next === "*") {
        state = "block";
        spanStart = index;
        chars[index] = " ";
        chars[index + 1] = " ";
        index += 2;
      } else if (current === "/" && allowTemplates && isRegexStart(chars, index)) {
        state = "regex";
        spanStart = index;
        index += 1;
      } else if (
        current === '"' ||
        (current === "'" && (!rustQuotes || next === "\\" || chars[index + 2] === "'")) ||
        (allowTemplates && current === "`")
      ) {
        state = "string";
        quote = current;
        spanStart = index;
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }
    if (state === "line") {
      chars[index] = current === "\n" ? "\n" : " ";
      if (current === "\n") {
        spans.push({ start: spanStart, end: index });
        state = "code";
        spanStart = -1;
      }
      index += 1;
      continue;
    }
    if (state === "block") {
      if (current === "*" && next === "/") {
        chars[index] = " ";
        chars[index + 1] = " ";
        spans.push({ start: spanStart, end: index + 2 });
        index += 2;
        state = "code";
        spanStart = -1;
      } else {
        chars[index] = current === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }
    if (state === "regex") {
      if (current === "\\") {
        index += 2;
      } else if (current === "/") {
        spans.push({ start: spanStart, end: index + 1 });
        state = "code";
        spanStart = -1;
        index += 1;
      } else if (current === "\n") {
        spans.push({ start: spanStart, end: index });
        state = "code";
        spanStart = -1;
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }
    if (current === "\\") {
      index += 2;
    } else if (current === quote) {
      spans.push({ start: spanStart, end: index + 1 });
      state = "code";
      quote = null;
      spanStart = -1;
      index += 1;
    } else if (current === "\n" && quote !== "`") {
      spans.push({ start: spanStart, end: index });
      state = "code";
      quote = null;
      spanStart = -1;
      index += 1;
    } else {
      index += 1;
    }
  }
  if (spanStart !== -1) spans.push({ start: spanStart, end: chars.length });
  return { source: chars.join(""), spans };
}

function stripPythonComments(source) {
  const chars = source.split("");
  const spans = [];
  let index = 0;
  let state = "code";
  let quote = null;
  let spanStart = -1;
  while (index < chars.length) {
    const current = chars[index];
    if (state === "code") {
      if (current === "#") {
        state = "line";
        spanStart = index;
        chars[index] = " ";
        index += 1;
      } else if (current === '"' || current === "'") {
        if (current === chars[index + 1] && current === chars[index + 2]) {
          state = "triple";
          quote = current;
          spanStart = index;
          chars[index] = " ";
          chars[index + 1] = " ";
          chars[index + 2] = " ";
          index += 3;
        } else {
          state = "string";
          quote = current;
          spanStart = index;
          index += 1;
        }
      } else {
        index += 1;
      }
      continue;
    }
    if (state === "line") {
      chars[index] = current === "\n" ? "\n" : " ";
      if (current === "\n") {
        spans.push({ start: spanStart, end: index });
        state = "code";
        spanStart = -1;
      }
      index += 1;
      continue;
    }
    if (state === "string") {
      if (current === "\\") {
        index += 2;
      } else if (current === quote) {
        spans.push({ start: spanStart, end: index + 1 });
        state = "code";
        quote = null;
        spanStart = -1;
        index += 1;
      } else if (current === "\n") {
        spans.push({ start: spanStart, end: index });
        state = "code";
        quote = null;
        spanStart = -1;
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }
    if (current === quote && chars[index + 1] === quote && chars[index + 2] === quote) {
      spans.push({ start: spanStart, end: index + 3 });
      chars[index] = " ";
      chars[index + 1] = " ";
      chars[index + 2] = " ";
      index += 3;
      state = "code";
      quote = null;
      spanStart = -1;
    } else {
      chars[index] = current === "\n" ? "\n" : " ";
      index += 1;
    }
  }
  if (spanStart !== -1) spans.push({ start: spanStart, end: chars.length });
  return { source: chars.join(""), spans };
}

function stripComments(source, ecosystem) {
  if (ecosystem === "python") return stripPythonComments(source);
  if (ecosystem === "rust") return stripCComments(source, false, true);
  return stripCComments(source, true);
}

// Spans are produced in source order and never overlap.
function isInsideSpan(index, spans) {
  const found = upperBound(spans, index, (span) => span.start);
  return found > 0 && index < spans[found - 1].end;
}

// Map every opening bracket outside strings/comments to its closing bracket.
function bracketPairs(source, spans) {
  const pairs = new Map();
  const open = [];
  let span = 0;
  for (let index = 0; index < source.length; index++) {
    while (span < spans.length && spans[span].end <= index) span++;
    if (span < spans.length && spans[span].start <= index) {
      index = spans[span].end - 1;
      continue;
    }
    const char = source[index];
    if (char === "(" || char === "[" || char === "{") open.push(index);
    else if (char === ")" || char === "]" || char === "}") {
      const want = char === ")" ? "(" : char === "]" ? "[" : "{";
      if (open.length > 0 && source[open[open.length - 1]] === want) pairs.set(open.pop(), index);
    }
  }
  return pairs;
}

// Text between a bracket pair with the content of nested brackets blanked, so a
// pattern only sees the outermost level. Offsets and newlines are preserved.
function outerLevel(source, open, close, pairs) {
  let out = "";
  let from = open + 1;
  for (let index = open + 1; index < close; index++) {
    const end = pairs.get(index);
    if (end === undefined) continue;
    out += source.slice(from, index + 1) + source.slice(index + 1, end).replace(/[^\n]/g, " ");
    from = end;
    index = end;
  }
  return out + source.slice(from, close);
}

function matchesIn(source, re, spans, offset = 0) {
  const results = [];
  for (const match of source.matchAll(re)) {
    const leading = match[0].length - match[0].trimStart().length;
    const contentIndex = match.index + leading;
    if (!isInsideSpan(contentIndex + offset, spans)) results.push(match);
  }
  return results;
}

/**
 * Classify a repository-relative path into an artifact kind.
 * @param {string} path
 * @returns {object} `{ kind, format, ecosystem }` where kind is one of
 *   `package_json`, `contract`, `source`, or `other`.
 */
const CONTRACT_DIR_PATTERN = /(?:^|\/)(?:contracts?|openapi|asyncapi|api|schema|spec|specs)\//;

export function classifyPath(path) {
  const base = basenameOf(path);
  const ext = extensionOf(path);
  if (base === "package.json") return { kind: "package_json", format: "json" };
  if (/^(?:openapi|swagger|asyncapi)\.(?:ya?ml|json)$/.test(base)) {
    return { kind: "contract", format: ext === ".json" ? "json" : "text", ecosystem: null };
  }
  if (ext === ".proto") return { kind: "contract", format: "text", ecosystem: null };
  if (ext === ".graphql" || ext === ".gql")
    return { kind: "contract", format: "text", ecosystem: null };
  if (ext === ".wsdl") return { kind: "contract", format: "text", ecosystem: null };
  if ([".ya", ".yaml", ".yml", ".json"].includes(ext) && CONTRACT_DIR_PATTERN.test(path)) {
    return { kind: "contract", format: ext === ".json" ? "json" : "text", ecosystem: null };
  }
  if ([".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    return { kind: "source", format: "text", ecosystem: "javascript" };
  }
  if ([".ts", ".tsx", ".mts", ".cts"].includes(ext)) {
    return { kind: "source", format: "text", ecosystem: "typescript" };
  }
  if ([".py", ".pyi"].includes(ext)) return { kind: "source", format: "text", ecosystem: "python" };
  if (ext === ".rs") return { kind: "source", format: "text", ecosystem: "rust" };
  return { kind: "other", format: "text", ecosystem: null };
}

/**
 * Detect a contract dialect from parsed content or raw text.
 * @returns {string|null} 'openapi' | 'asyncapi' | null
 */
export function detectContractKind({ text, value, format }) {
  if (format === "json" && value !== null && typeof value === "object") {
    if (value.openapi !== undefined || value.swagger !== undefined) return "openapi";
    if (value.asyncapi !== undefined) return "asyncapi";
    return null;
  }
  const source = String(text ?? "");
  if (/^[ \t]*["']?openapi["']?[ \t]*:/m.test(source)) return "openapi";
  if (/^[ \t]*["']?swagger["']?[ \t]*:/m.test(source)) return "openapi";
  if (/^[ \t]*["']?asyncapi["']?[ \t]*:/m.test(source)) return "asyncapi";
  return null;
}

function isEntrySource(path) {
  const base = basenameOf(path).toLowerCase();
  return /^(?:index|main|lib|server|app)\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py|rs)$/.test(base);
}

// ---------------------------------------------------------------------------
// Local constant alias registry (single-file literal aliases only)
// ---------------------------------------------------------------------------

function collectConstants(text, ecosystem, spans) {
  const constants = new Map();
  const source = String(text ?? "");
  const patterns = {
    javascript: {
      re: /^[ \t]*const\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"]*)\2(?:[ \t]*;)?[ \t\r]*$/gm,
      valueIndex: 3,
    },
    typescript: {
      re: /^[ \t]*const\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"]*)\2(?:[ \t]*;)?[ \t\r]*$/gm,
      valueIndex: 3,
    },
    python: { re: /^[ \t]*([A-Z][A-Z0-9_]*)\s*=\s*(['"])([^'"]*)\2[ \t\r]*$/gm, valueIndex: 3 },
    rust: {
      re: /^[ \t]*(?:const|static)\s+([A-Z_][A-Z0-9_]*)\s*:\s*&?str\s*=\s*"([^"]*)";/gm,
      valueIndex: 2,
    },
  };
  const pattern = patterns[ecosystem];
  if (!pattern) return constants;
  for (const match of matchesIn(source, pattern.re, spans)) {
    const name = match[1];
    const value = match[pattern.valueIndex];
    if (constants.size >= API_LIMITS.perFileOperations) break;
    if (!constants.has(name)) constants.set(name, value);
  }
  return constants;
}

function resolvePathArgument(raw, constants) {
  const trimmed = String(raw ?? "").trim();
  if (/^`[^`$]*`$/.test(trimmed)) return { value: trimmed.slice(1, -1), resolved: true };
  if (/^['"]/.test(trimmed)) {
    const match = trimmed.match(/^(['"])([\s\S]*?)\1$/);
    if (match) return { value: match[2], resolved: true };
    return { value: null, resolved: false };
  }
  if (/^[A-Za-z_$][\w$]*$/.test(trimmed) && constants.has(trimmed)) {
    return { value: constants.get(trimmed), resolved: true };
  }
  if (trimmed.startsWith("/") && !/\s/.test(trimmed)) {
    return { value: trimmed, resolved: true };
  }
  return { value: null, resolved: false };
}

// ---------------------------------------------------------------------------
// OpenAPI
// ---------------------------------------------------------------------------

// Parse a YAML (or JSON-in-YAML) contract. `complete` is false when the parsed
// document lost keys that the text declares.
function parseContractText(text) {
  const source = String(text ?? "");
  if (source.trimStart().startsWith("{")) {
    try {
      return { parsed: JSON.parse(source), complete: true };
    } catch {
      // flow-style YAML: handled below
    }
  }
  const normalized = normalizeYaml(source);
  if (normalized.opaque) throw new Error("YAML alias stands for an undeclared operation");
  const parsed = parseYamlShallow(normalized.text);
  const complete = !normalized.merged && !normalized.unread && hasKeyPaths(parsed, normalized.keys);
  return { parsed, complete };
}

function extractOpenApi({ text, value, format, path }) {
  const operations = [];
  const diagnostics = [];
  let parsed = value;
  if (format !== "json") {
    try {
      const document = parseContractText(text);
      parsed = document.parsed;
      if (!document.complete) {
        diagnostics.push(diagnostic(path, "unsupported", "PARSE_UNSUPPORTED"));
      }
    } catch {
      return {
        operations,
        diagnostics: [diagnostic(path, "unsupported", "PARSE_UNSUPPORTED")],
        capped: {},
      };
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { operations, diagnostics: [diagnostic(path, "unsupported", "MALFORMED")], capped: {} };
  }
  const version =
    typeof parsed.openapi === "string"
      ? parsed.openapi
      : typeof parsed.swagger === "string"
        ? parsed.swagger
        : null;
  operations.push(contractCandidate("openapi", `openapi:${basenameOf(path)}`, version, path, 1));
  const pathsValue = parsed.paths;
  if (pathsValue !== null && typeof pathsValue === "object" && !Array.isArray(pathsValue)) {
    for (const [pathName, item] of Object.entries(pathsValue)) {
      if (!isSafeRoutePath(pathName)) continue;
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        // e.g. an alias standing for the whole path item
        diagnostics.push(diagnostic(path, "unsupported", "PARSE_UNSUPPORTED"));
        continue;
      }
      for (const [method, operation] of Object.entries(item)) {
        if (!ROUTE_METHODS.has(method.toLowerCase())) continue;
        const operationId =
          operation !== null &&
          typeof operation === "object" &&
          typeof operation.operationId === "string"
            ? operation.operationId
            : null;
        operations.push(routeCandidate(method, pathName, "openapi", path, 1, operationId));
      }
    }
  }
  // `paths` that declares something but yields no route is never silent (W17).
  const declared =
    pathsValue !== undefined &&
    (pathsValue === null ||
      typeof pathsValue !== "object" ||
      Array.isArray(pathsValue) ||
      Object.keys(pathsValue).some((key) => !key.startsWith("x-")));
  if (declared && operations.length === 1 && diagnostics.length === 0) {
    diagnostics.push(diagnostic(path, "unsupported", "PARSE_UNSUPPORTED"));
  }
  return { operations, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// AsyncAPI (2.x channels publish/subscribe; 3.x unsupported diagnostics)
// ---------------------------------------------------------------------------

function extractAsyncApi({ text, value, format, path }) {
  const operations = [];
  const diagnostics = [];
  let parsed = value;
  if (format !== "json") {
    try {
      const document = parseContractText(text);
      parsed = document.parsed;
      if (!document.complete) {
        diagnostics.push(diagnostic(path, "unsupported", "PARSE_UNSUPPORTED"));
      }
    } catch {
      return {
        operations,
        diagnostics: [diagnostic(path, "unsupported", "PARSE_UNSUPPORTED")],
        capped: {},
      };
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { operations, diagnostics: [diagnostic(path, "unsupported", "MALFORMED")], capped: {} };
  }
  const version = typeof parsed.asyncapi === "string" ? parsed.asyncapi : null;
  if (typeof version === "string" && version.startsWith("3")) {
    return {
      operations: [contractCandidate("asyncapi", `asyncapi:${basenameOf(path)}`, version, path, 1)],
      diagnostics: [diagnostic(path, "unverified", "DYNAMIC")],
      capped: {},
    };
  }
  operations.push(contractCandidate("asyncapi", `asyncapi:${basenameOf(path)}`, version, path, 1));
  const channels = parsed.channels;
  if (channels !== null && typeof channels === "object" && !Array.isArray(channels)) {
    for (const [channelName, channel] of Object.entries(channels)) {
      if (channel === null || typeof channel !== "object" || Array.isArray(channel)) continue;
      if (!/^[\x21-\x7e]{1,128}$/.test(channelName) || /[\s\\?#@]/.test(channelName)) continue;
      if (channel.publish !== undefined) {
        operations.push(
          eventCandidate("asyncapi", `event:${channelName}:publish`, "publish", path, 1),
        );
      }
      if (channel.subscribe !== undefined) {
        operations.push(
          eventCandidate("asyncapi", `event:${channelName}:subscribe`, "subscribe", path, 1),
        );
      }
    }
  }
  if (operations.length === 1 && channels === undefined) {
    diagnostics.push(diagnostic(path, "unverified", "DYNAMIC"));
  }
  return { operations, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// protobuf
// ---------------------------------------------------------------------------

function braceBlocks(source, headerPattern, spans, pairs) {
  const blocks = [];
  for (const match of matchesIn(source, headerPattern, spans)) {
    const open = match.index + match[0].length - 1;
    const close = pairs.get(open);
    if (close === undefined) continue;
    blocks.push({
      name: match[1],
      open,
      close,
      startLine: lineIndexOf(source, match.index),
    });
  }
  return blocks;
}

function extractProtobuf({ text, path }) {
  const operations = [];
  const diagnostics = [];
  const { source, spans } = stripCComments(String(text ?? ""), false);
  const pairs = bracketPairs(source, spans);
  const syntax = source.match(/^[ \t]*syntax\s*=\s*"([^"]+)"/m);
  const protoVersion = syntax ? syntax[1] : null;
  operations.push(
    contractCandidate("protobuf", `protobuf:${basenameOf(path)}`, protoVersion, path, 1),
  );

  const messages = braceBlocks(source, /^[ \t]*message\s+([A-Za-z_]\w*)\s*\{/gm, spans, pairs);
  for (const block of messages) {
    operations.push(
      contractCandidate(
        "protobuf",
        `protobuf:message:${block.name}`,
        protoVersion,
        path,
        block.startLine,
      ),
    );
  }
  const enums = braceBlocks(source, /^[ \t]*enum\s+([A-Za-z_]\w*)\s*\{/gm, spans, pairs);
  for (const block of enums) {
    operations.push(
      contractCandidate(
        "protobuf",
        `protobuf:enum:${block.name}`,
        protoVersion,
        path,
        block.startLine,
      ),
    );
  }
  const services = braceBlocks(source, /^[ \t]*service\s+([A-Za-z_]\w*)\s*\{/gm, spans, pairs);
  for (const block of services) {
    operations.push(
      contractCandidate(
        "protobuf",
        `protobuf:service:${block.name}`,
        protoVersion,
        path,
        block.startLine,
      ),
    );
    const body = source.slice(block.open + 1, block.close);
    for (const match of matchesIn(body, /\brpc\s+([A-Za-z_]\w*)\s*\(/g, spans, block.open + 1)) {
      operations.push(
        rpcCandidate(
          "protobuf",
          `protobuf:rpc:${block.name}:${match[1]}`,
          block.name,
          match[1],
          path,
          lineIndexOf(source, block.open + 1 + match.index),
        ),
      );
    }
  }
  return { operations, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// GraphQL
// ---------------------------------------------------------------------------

// Blank GraphQL `#` comments, `"..."` strings and `"""..."""` block strings so
// embedded text can never be mistaken for type roots or operation fields.
// Newlines are preserved to keep line numbers stable.
function stripGraphQl(source) {
  const chars = String(source ?? "").split("");
  let index = 0;
  let state = "code";
  while (index < chars.length) {
    const current = chars[index];
    if (state === "code") {
      if (current === "#") {
        state = "line";
        chars[index] = " ";
        index += 1;
      } else if (current === '"' && chars[index + 1] === '"' && chars[index + 2] === '"') {
        state = "block-string";
        chars[index] = " ";
        chars[index + 1] = " ";
        chars[index + 2] = " ";
        index += 3;
      } else if (current === '"') {
        state = "string";
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }
    if (state === "string") {
      if (current === '"' || current === "\n") {
        state = "code";
        index += 1;
      } else {
        const width = current === "\\" ? 2 : 1;
        for (let step = 0; step < width && index < chars.length; step++) chars[index++] = " ";
      }
      continue;
    }
    if (state === "line") {
      chars[index] = current === "\n" ? "\n" : " ";
      if (current === "\n") state = "code";
      index += 1;
      continue;
    }
    if (current === "\\") {
      index += 2;
    } else if (current === '"' && chars[index + 1] === '"' && chars[index + 2] === '"') {
      chars[index] = " ";
      chars[index + 1] = " ";
      chars[index + 2] = " ";
      index += 3;
      state = "code";
    } else {
      chars[index] = current === "\n" ? "\n" : " ";
      index += 1;
    }
  }
  return chars.join("");
}

function extractGraphQl({ text, path }) {
  const operations = [];
  const diagnostics = [];
  const source = stripGraphQl(text);
  operations.push(contractCandidate("graphql", `graphql:${basenameOf(path)}`, null, path, 1));
  const pairs = bracketPairs(source, []);
  const roots = braceBlocks(
    source,
    /^[ \t]*(?:extend\s+)?type\s+(Query|Mutation|Subscription)\b(?:\s+implements(?:[\s&,]+(?!implements\b)[A-Za-z_]\w*)+)?(?:\s*@\w+(?:\s*\([^()]*\))?)*\s*\{/gm,
    [],
    pairs,
  );
  for (const block of roots) {
    const rootType = block.name;
    const method = rootType.toLowerCase();
    const fields = outerLevel(source, block.open, block.close, pairs);
    for (const field of fields.matchAll(/(?<![@\w])([A-Za-z_]\w*)\s*(?:\([ \t\r\n]*\)\s*)?:/g)) {
      operations.push(
        rpcCandidate(
          "graphql",
          `graphql:${method}:${field[1]}`,
          rootType,
          field[1],
          path,
          lineIndexOf(source, block.open + 1 + field.index),
        ),
      );
    }
  }
  const declared = source.match(
    /^[ \t]*(?:extend[ \t]+)?type[ \t]+(?:Query|Mutation|Subscription)\b/gm,
  );
  if (roots.length === 0 || roots.length < (declared?.length ?? 0)) {
    diagnostics.push(diagnostic(path, "unverified", "DYNAMIC"));
  }
  return { operations, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// WSDL
// ---------------------------------------------------------------------------

// Blank XML comments so `<operation name="...">` etc. inside them can never be
// extracted. Newlines inside comments are preserved for stable line numbers.
function stripXmlComments(source) {
  const text = String(source ?? "");
  let out = "";
  let from = 0;
  for (let open = text.indexOf("<!--"); open !== -1; open = text.indexOf("<!--", from)) {
    const close = text.indexOf("-->", open + 4);
    if (close === -1) break;
    out += text.slice(from, open) + text.slice(open, close + 3).replace(/[^\r\n]/g, " ");
    from = close + 3;
  }
  return out + text.slice(from);
}

function extractWsdl({ text, path }) {
  const operations = [];
  const diagnostics = [];
  const source = stripXmlComments(text);
  if (!/\b(?:wsdl:)?definitions\b/.test(source)) {
    return { operations, diagnostics: [diagnostic(path, "unsupported", "MALFORMED")], capped: {} };
  }
  const targetNamespace = source.match(/(?:targetNamespace|xmlns:tns)\s*=\s*"([^"]+)"/);
  const ns = targetNamespace ? targetNamespace[1] : null;
  operations.push(contractCandidate("wsdl", `wsdl:${basenameOf(path)}`, null, path, 1));
  for (const kind of ["types", "message", "portType", "binding", "service"]) {
    const pattern = new RegExp(`<(?:(?:wsdl|xsd):)?${kind}\\b[^<>]*\\bname\\s*=\\s*"([^"]+)"`, "g");
    for (const match of source.matchAll(pattern)) {
      operations.push(
        contractCandidate(
          "wsdl",
          `wsdl:${kind}:${match[1]}`,
          null,
          path,
          lineIndexOf(source, match.index),
        ),
      );
    }
  }
  const operationPattern = /<(?:(?:wsdl):)?operation\b[^<>]*\bname\s*=\s*"([^"]+)"/g;
  for (const match of source.matchAll(operationPattern)) {
    operations.push(
      rpcCandidate(
        "wsdl",
        `wsdl:operation:${match[1]}`,
        ns ?? "portType",
        match[1],
        path,
        lineIndexOf(source, match.index),
      ),
    );
  }
  return { operations, diagnostics, capped: {} };
}

// ---------------------------------------------------------------------------
// Framework routes
// ---------------------------------------------------------------------------

// Express optional parameters (`/:id?`) match with and without the segment.
function optionalVariants(pathValue, limit = 4) {
  const optional = pathValue.match(/\/:[A-Za-z_]\w*\?(?=\/|$)/);
  if (optional === null || limit === 0) return [pathValue];
  const before = pathValue.slice(0, optional.index);
  const after = pathValue.slice(optional.index + optional[0].length);
  return [
    ...optionalVariants(`${before}${after}` || "/", limit - 1),
    ...optionalVariants(`${before}${optional[0].slice(0, -1)}${after}`, limit - 1),
  ];
}

// Names bound to HTTP clients: their `.get('/x')` is a request, not a route.
const CLIENT_TYPES = [
  "AxiosInstance",
  "AxiosStatic",
  "Axios",
  "KyInstance",
  "Got",
  "HttpClient",
  "SuperAgentStatic",
];
// Explicit type arguments (`axios.create<T>()`), up to three levels deep.
const TYPE_ARGUMENTS = String.raw`(?:<(?:[^<>()\n]|<(?:[^<>()\n]|<[^<>()\n]*>)*>)*>\s*)?`;
const CLIENT_FACTORY = String.raw`(?:await\s+)?(?:axios|ky|got|wretch|ofetch|superagent)\s*\.\s*(?:create|extend|agent|url)\s*${TYPE_ARGUMENTS}\(`;
const ROUTER_FACTORY = String.raw`(?:await\s+)?(?:new\s+)?(?:express(?:\s*\.\s*Router)?|Router|[Ff]astify|Hono|OpenAPIHono|KoaRouter|Koa|require\(\s*['"](?:express|fastify)['"]\s*\)(?:\s*\.\s*Router)?)\s*${TYPE_ARGUMENTS}\(`;

function httpClientNames(source, spans) {
  const names = new Set(["axios"]);
  // The optional TypeScript annotation excludes `:`, `,`, `=` and `(` outside
  // `<...>` and `import(...)`, so a scan stops at the next binding.
  const binding = new RegExp(
    String.raw`(?<![\w$])([A-Za-z_$][\w$]*)(?:\s*[?!]?:(?:[^=;,:(){}<>\n]|<(?:[^<>=;\n]|<[^<>=;\n]*>)*>|import\([^()\n]*\))+=|\s*=)\s*${CLIENT_FACTORY}`,
    "g",
  );
  for (const match of matchesIn(source, binding, spans)) names.add(match[1]);
  // A variable, field or parameter annotated with a client type, under the
  // type's own name or the one it is imported as.
  const types = [...CLIENT_TYPES];
  const alias = new RegExp(
    String.raw`(?<![\w$])(?:${CLIENT_TYPES.join("|")})\s+as\s+([A-Za-z_$][\w$]*)`,
    "g",
  );
  for (const match of matchesIn(source, alias, spans)) types.push(match[1].replaceAll("$", "\\$"));
  const annotated = new RegExp(
    String.raw`(?<![\w$])([A-Za-z_$][\w$]*)(?:\s*[?!])?\s*:\s*(?:import\([^()\n]*\)\s*\.\s*|[A-Za-z_$][\w$]*\.)?(?:${types.join("|")})(?![\w$.])`,
    "g",
  );
  for (const match of matchesIn(source, annotated, spans)) names.add(match[1]);
  return names;
}

// Local names that come from another module: `import`, plain `require` and
// destructured `await import()` bindings, as `local -> { specifier, name }`.
function importedBindings(source, spans) {
  const bindings = new Map();
  const bind = (local, specifier, name) => {
    if (/^[A-Za-z_$][\w$]*$/.test(local)) bindings.set(local, { specifier, name });
  };
  const bindList = (list, specifier, separator) => {
    for (const entry of list.split(",")) {
      const [name, local = name] = entry
        .trim()
        .replace(/^type\s+/, "")
        .split(separator);
      bind(local, specifier, name);
    }
  };
  const statement =
    /(?<![\w$.])import\s+(?:type\s+)?(?:([A-Za-z_$][\w$]*)(?:\s*,\s*|\s+))?(?:(?:\{([^{}]*)\}|\*\s*as\s+([A-Za-z_$][\w$]*))\s*)?from\s*(['"])([^'"\n]+)\4/g;
  for (const [, fallback, list, namespace, , specifier] of matchesIn(source, statement, spans)) {
    if (fallback) bind(fallback, specifier, "default");
    if (namespace) bind(namespace, specifier, "*");
    if (list) bindList(list, specifier, /\s+as\s+/);
  }
  const required =
    /(?<![\w$.])(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^{}]*)\})\s*=\s*require\(\s*(['"])([^'"\n]+)\3\s*\)(?!\s*[.(])/g;
  for (const [, whole, list, , specifier] of matchesIn(source, required, spans)) {
    if (whole) bind(whole, specifier, "default");
    else bindList(list, specifier, /\s*:\s*/);
  }
  const awaited =
    /(?<![\w$.])(?:const|let|var)\s+\{([^{}]*)\}\s*=\s*await\s+import\(\s*(['"])([^'"\n]+)\2\s*\)(?!\s*[.(])/g;
  for (const [, list, , specifier] of matchesIn(source, awaited, spans)) {
    bindList(list, specifier, /\s*:\s*/);
  }
  return bindings;
}

/**
 * What a module exports under `name`, judged from its own declarations.
 * @param {object} input - `{ text, ecosystem, name }`; `name` is `"default"`
 *   or a named export.
 * @returns {object} `{ kind: "client" | "router" | "unknown" }`, or
 *   `{ kind: "reexport", specifier, name }` when another module declares it.
 */
export function describeExport({ text, ecosystem, name }) {
  const { source, spans } = stripComments(String(text ?? ""), ecosystem);
  const unknown = { kind: "unknown" };
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return unknown;
  const escaped = name.replaceAll("$", "\\$");
  const first = (pattern) => matchesIn(source, new RegExp(pattern, "gm"), spans)[0];
  const direct =
    name === "default"
      ? String.raw`(?:export\s+default|(?<![\w$.])module\.exports\s*=)\s*`
      : String.raw`(?<![\w$.])(?:module\.)?exports\.${escaped}\s*=\s*`;
  if (first(`${direct}${CLIENT_FACTORY}`)) return { kind: "client" };
  if (first(`${direct}${ROUTER_FACTORY}`)) return { kind: "router" };
  let local = first(String.raw`${direct}([A-Za-z_$][\w$]*)[ \t]*(?:;|$)`)?.[1];
  if (local === undefined && name !== "default") {
    local = first(String.raw`export\s+(?:const|let|var)\s+(${escaped})(?![\w$])`)?.[1];
    if (
      local === undefined &&
      first(String.raw`module\.exports\s*=\s*\{[^{}]*(?<![\w$])${escaped}\s*[,}]`)
    )
      local = name;
  }
  const lists = /export\s*(?:type\s*)?\{([^{}]*)\}(?:\s*from\s*(['"])([^'"\n]+)\2)?/g;
  for (const [, list, , specifier] of matchesIn(source, lists, spans)) {
    if (local !== undefined) break;
    for (const entry of list.split(",")) {
      const [from, as = from] = entry.trim().split(/\s+as\s+/);
      if (as !== name) continue;
      if (specifier !== undefined) return { kind: "reexport", specifier, name: from };
      local = from;
    }
  }
  if (local === undefined) return unknown;
  if (httpClientNames(source, spans).has(local)) return { kind: "client" };
  const router = String.raw`(?<![\w$.])${local.replaceAll("$", "\\$")}\s*(?::[^=;\n]*)?=\s*${ROUTER_FACTORY}`;
  if (first(router)) return { kind: "router" };
  const imported = importedBindings(source, spans).get(local);
  return imported === undefined ? unknown : { kind: "reexport", ...imported };
}

// Receiver names that only ever hold a server router.
const ROUTER_ONLY_NAME = /^(?:app|router|route)$|(?:Router|_router|Routes)$/;

function extractJavaScriptRoutes(text, path, constants, spans, resolveImport) {
  const operations = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const pairs = bracketPairs(source, spans);
  const clients = httpClientNames(source, spans);
  const imports = importedBindings(source, spans);
  // "client", "router", or "unknown" for a name imported from a module whose
  // declarations do not say. `this.api` is a member, not the import `api`.
  const receiverKind = (name, index) => {
    if (clients.has(name)) return "client";
    const imported = source[index - 1] === "." ? undefined : imports.get(name);
    if (imported === undefined) return "router";
    return resolveImport?.(imported.specifier, imported.name) ?? "unknown";
  };

  const addRoute = (methods, raw, line, certain = true) => {
    const resolved = resolvePathArgument(raw, constants);
    if (!resolved.resolved) {
      diagnostics.push(diagnostic(path, "unverified", "DYNAMIC", line));
      return;
    }
    for (const value of optionalVariants(resolved.value)) {
      if (!isSafeRoutePath(value)) {
        // `app.get('env')` is a settings read; only a path-shaped value is lost.
        if (value.startsWith("/")) {
          diagnostics.push(diagnostic(path, "unverified", "UNSUPPORTED", line));
        }
        continue;
      }
      for (const method of methods) {
        const status = certain ? "observed" : "unverified";
        operations.push(routeCandidate(method, value, "express", path, line, null, status));
      }
      if (!certain) {
        diagnostics.push(diagnostic(path, "unverified", "AMBIGUOUS_RECEIVER", line));
      }
    }
  };

  const decorator = /@\s*(Get|Post|Put|Patch|Delete|Options|Head|All)\s*\(\s*(['"])([^'"]+)\2/g;
  for (const match of matchesIn(source, decorator, spans)) {
    addRoute([match[1]], `'${match[3]}'`, lineIndexOf(source, match.index));
  }

  const call = new RegExp(
    `(?<![\\w$])(${ROUTER_RECEIVERS})\\s*\\.\\s*(get|post|put|patch|delete|head|options|all)\\s*\\(\\s*([^,()]+)`,
    "g",
  );
  for (const match of matchesIn(source, call, spans)) {
    // A registration needs a handler: a lone path argument is a client request.
    const kind = receiverKind(match[1], match.index);
    if (kind === "client" || source[match.index + match[0].length] === ")") continue;
    let certain = kind === "router" || ROUTER_ONLY_NAME.test(match[1]);
    if (!certain) {
      // An inline function argument is a handler; a client sends data.
      const open = source.indexOf("(", match.index);
      const close = pairs.get(open);
      certain =
        close !== undefined &&
        /=>|(?<![\w$])function(?![\w$])/.test(outerLevel(source, open, close, pairs));
    }
    addRoute([match[2]], match[3], lineIndexOf(source, match.index), certain);
  }

  const chained = new RegExp(
    `(?<![\\w$])${ROUTER_RECEIVERS}\\s*\\.\\s*route\\s*\\(\\s*([^,()\\s][^,()]*)\\)`,
    "g",
  );
  const link = /\s*\.\s*(get|post|put|patch|delete|head|options|all)\s*\(/y;
  for (const match of matchesIn(source, chained, spans)) {
    const methods = [];
    link.lastIndex = match.index + match[0].length;
    for (let next = link.exec(source); next !== null; next = link.exec(source)) {
      methods.push(next[1]);
      const close = pairs.get(next.index + next[0].length - 1);
      if (close === undefined) break;
      link.lastIndex = close + 1;
    }
    if (methods.length > 0) {
      addRoute(new Set(methods), match[1], lineIndexOf(source, match.index));
    }
  }

  const use = new RegExp(
    `(?<![\\w$])(${ROUTER_RECEIVERS})\\s*\\.\\s*use\\s*\\(\\s*(['"])([^'"]+)\\2`,
    "g",
  );
  for (const match of matchesIn(source, use, spans)) {
    if (receiverKind(match[1], match.index) !== "client") {
      addRoute(["ANY"], `'${match[3]}'`, lineIndexOf(source, match.index));
    }
  }
  return { operations, diagnostics };
}

function flaskMethods(methodsText) {
  const tokens = quotedTokens(methodsText ?? "");
  const methods = tokens.map((token) => normalizeMethod(token));
  return methods.length === 0 ? ["GET"] : methods;
}

// Accept `methods=` only when its opening bracket lies outside any
// string/comment span, so decorator arguments such as `doc="methods=['POST']"`
// never invent methods for the decorated path.
function methodsFromArguments(args, spans, offset) {
  const methodsMatch = args.match(/\bmethods\s*=\s*[[({]([^\])}]*)[\])}]/);
  if (!methodsMatch) return null;
  const bracketOffset = methodsMatch.index + methodsMatch[0].search(/[[({]/);
  if (isInsideSpan(bracketOffset + offset, spans)) return null;
  return flaskMethods(methodsMatch[1]);
}

function extractPythonRoutes(text, path, constants, spans) {
  const operations = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const pairs = bracketPairs(source, spans);
  const patterns = [
    {
      name: "fastapi",
      re: new RegExp(
        `@\\s*${PYTHON_RECEIVERS}\\s*\\.\\s*(get|post|put|patch|delete|options|head)\\s*\\(\\s*([^,)]+)`,
        "g",
      ),
      methodOf: (match) => match[1],
      pathOf: (match) => match[2],
    },
    {
      name: "api_route",
      re: new RegExp(`@\\s*${PYTHON_RECEIVERS}\\s*\\.\\s*api_route\\s*\\(\\s*([^,)]+)`, "g"),
      methodOf: () => "ANY",
      pathOf: (match) => match[1],
      readsMethods: true,
    },
    {
      name: "flask",
      re: new RegExp(`@\\s*${PYTHON_RECEIVERS}\\s*\\.\\s*route\\s*\\(\\s*([^,)]+)`, "g"),
      methodOf: () => "GET",
      pathOf: (match) => match[1],
      readsMethods: true,
    },
  ];
  for (const pattern of patterns) {
    for (const match of matchesIn(source, pattern.re, spans)) {
      const line = lineIndexOf(source, match.index);
      const resolved = resolvePathArgument(pattern.pathOf(match), constants);
      if (!resolved.resolved || !isSafeRoutePath(resolved.value)) {
        if (!resolved.resolved) diagnostics.push(diagnostic(path, "unverified", "DYNAMIC", line));
        continue;
      }
      const open = match.index + match[0].indexOf("(");
      const methods = pattern.readsMethods
        ? methodsFromArguments(source.slice(open, pairs.get(open) ?? open), spans, open)
        : null;
      const base = routeCandidate(
        pattern.methodOf(match),
        resolved.value,
        pattern.name,
        path,
        line,
      );
      if (
        methods === null ||
        methods.length === 0 ||
        (methods.length === 1 && methods[0] === "ANY")
      ) {
        operations.push(base);
        continue;
      }
      for (const method of methods) {
        if (method === "ANY") continue;
        operations.push({
          ...base,
          details: { method, operationId: null },
          signature: routeIdentity(method, resolved.value),
        });
      }
    }
  }
  return { operations, diagnostics };
}

function djangoPatterns(text, path, spans) {
  const operations = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const pairs = bracketPairs(source, spans);
  const statement =
    /\burlpatterns\b[ \t]*(?::[^=\n]*)?(?:\+=|=(?!=)|\.[ \t]*(?:append|extend)(?=\())/g;
  const pattern = /\b(path|re_path|url)\s*\(\s*(?:r)?(['"])([^'"]*)\2/g;
  let scanned = 0;
  for (const assignment of matchesIn(source, statement, spans)) {
    // The expression runs to the first newline outside any bracket.
    let end = assignment.index + assignment[0].length;
    while (end < source.length && source[end] !== "\n") {
      end = (pairs.get(end) ?? end) + 1;
    }
    const from = Math.max(assignment.index, scanned);
    if (end <= from) continue;
    scanned = end;
    const block = source.slice(from, end);
    for (const match of matchesIn(block, pattern, spans, from)) {
      const kind = match[1];
      const value = match[3];
      const line = lineIndexOf(source, from + match.index);
      if (kind === "path") {
        const normalized = `/${value}`.replace(/<([^>]+)>/g, "{$1}").replace(/\/+/g, "/");
        if (!isSafeRoutePath(normalized)) continue;
        operations.push(routeCandidate(null, normalized, "django", path, line));
        continue;
      }
      const withoutAnchors = value.replace(/^\^/, "").replace(/\$$/, "");
      const normalized = `/${withoutAnchors}`.replace(/\/+/g, "/");
      if (/[\\[\]()|.*+?{}]/.test(withoutAnchors) || !isSafeRoutePath(normalized)) {
        diagnostics.push(diagnostic(path, "unverified", "DYNAMIC", line));
        continue;
      }
      // `url("", include(...))` without an anchor is a prefix, not a route.
      if (withoutAnchors.length === 0 && value !== "^$") continue;
      operations.push(routeCandidate(null, normalized, "django", path, line));
    }
  }
  return { operations, diagnostics };
}

function extractRustRoutes(text, path, constants, spans) {
  const operations = [];
  const diagnostics = [];
  const source = String(text ?? "");
  const pairs = bracketPairs(source, spans);
  const patterns = [
    {
      name: "actix-macro",
      re: /#\[(get|post|put|delete|patch|head)\s*\(\s*"([^"]+)"\s*\)\]/g,
      methodOf: (match) => match[1],
      pathOf: (match) => match[2],
    },
    {
      name: "actix-route",
      re: /#\[route\s*\(\s*"([^"]+)"\s*(?:,\s*method\s*=\s*"([^"]+)")?\s*\)\]/g,
      methodOf: (match) => match[2] ?? "ANY",
      pathOf: (match) => match[1],
    },
    {
      name: "actix-resource",
      re: /web::resource\s*\(\s*"([^"]+)"\s*\)/g,
      methodOf: () => "ANY",
      pathOf: (match) => match[1],
    },
    {
      name: "actix-scope",
      re: /web::scope\s*\(\s*"([^"]+)"\s*\)/g,
      methodOf: () => "ANY",
      pathOf: (match) => match[1],
    },
    {
      name: "axum-route",
      re: /\.\s*route\s*\(\s*([^,)]+)\s*,\s*((?:[A-Za-z_]\w*::)*\s*(?:get|post|put|patch|delete|any))\s*\(/g,
      methodOf: (match) =>
        match[2]
          .split("::")
          .pop()
          .trim()
          .replace(/[^a-z]/g, "") || "any",
      pathOf: (match) => match[1],
      chained: true,
    },
    {
      name: "axum-nest",
      re: /\.\s*nest\s*\(\s*"([^"]+)"/g,
      methodOf: () => "ANY",
      pathOf: (match) => match[1],
    },
    {
      name: "axum-route-service",
      re: /\.\s*route_service\s*\(\s*"([^"]+)"\s*,/g,
      methodOf: () => "ANY",
      pathOf: (match) => match[1],
    },
  ];
  for (const pattern of patterns) {
    for (const match of matchesIn(source, pattern.re, spans)) {
      const raw = pattern.pathOf(match);
      const resolved = resolvePathArgument(raw, constants);
      const line = lineIndexOf(source, match.index);
      if (!resolved.resolved || !isSafeRoutePath(resolved.value)) {
        if (!resolved.resolved) diagnostics.push(diagnostic(path, "unverified", "DYNAMIC", line));
        continue;
      }
      const methods = [pattern.methodOf(match)];
      if (pattern.chained) {
        // Methods chained inside `.route(...)`, however many lines it spans;
        // calls nested in handler arguments are blanked out.
        const open = match.index + match[0].indexOf("(");
        const close = pairs.get(open);
        if (close !== undefined) {
          const args = outerLevel(source, open, close, pairs);
          const chain = /\.\s*(get|post|put|patch|delete|any)\s*\(/g;
          for (const link of matchesIn(args, chain, spans, open + 1)) methods.push(link[1]);
        }
      }
      for (const method of new Set(methods)) {
        operations.push(routeCandidate(method, resolved.value, pattern.name, path, line));
      }
    }
  }
  return { operations, diagnostics };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function extractEvents(text, path, spans) {
  const operations = [];
  const source = String(text ?? "");
  const patterns = [
    {
      name: "event-emitter",
      re: /\.\s*emit\s*\(\s*(['"])([^'"]+)\1/g,
      signatureOf: (match) => `event:emit:${match[2]}`,
      emitterOf: () => "emit",
    },
    {
      name: "custom-event",
      re: /new\s+CustomEvent\s*\(\s*(['"])([^'"]+)\1/g,
      signatureOf: (match) => `event:custom:${match[2]}`,
      emitterOf: () => "CustomEvent",
    },
  ];
  for (const pattern of patterns) {
    for (const match of matchesIn(source, pattern.re, spans)) {
      const name = match[2];
      if (!/^[\x21-\x7e]{1,128}$/.test(name) || /[\s\\?#@]/.test(name)) continue;
      operations.push(
        eventCandidate(
          pattern.name,
          pattern.signatureOf(match),
          pattern.emitterOf(match),
          path,
          lineIndexOf(source, match.index),
        ),
      );
    }
  }
  return operations;
}

// ---------------------------------------------------------------------------
// CLI command trees
// ---------------------------------------------------------------------------

// Name of the function a decorator applies to, stepping over stacked
// decorators such as `@click.option(...)`.
function decoratedFunction(source, from, pairs) {
  const decorator = /\s*@\s*[\w.]+[ \t]*/y;
  const definition = /\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/y;
  let at = from;
  for (;;) {
    decorator.lastIndex = at;
    if (decorator.exec(source) === null) break;
    at = decorator.lastIndex;
    if (source[at] === "(") {
      const close = pairs.get(at);
      if (close === undefined) return null;
      at = close + 1;
    }
  }
  definition.lastIndex = at;
  return definition.exec(source)?.[1] ?? null;
}

function extractPythonCli(text, path, spans) {
  const operations = [];
  const source = String(text ?? "");
  const pairs = bracketPairs(source, spans);
  const add = (name, signature, command, index) =>
    operations.push(cliCandidate(name, signature, command, path, lineIndexOf(source, index)));
  const decorated = [
    { name: "click", re: /@\s*click\.(?:group|command)\(/g },
    { name: "typer", re: /@\s*(?:app|cli|typer)\s*\.\s*command\(/g },
  ];
  for (const { name, re } of decorated) {
    for (const match of matchesIn(source, re, spans)) {
      const close = pairs.get(match.index + match[0].length - 1);
      if (close === undefined) continue;
      const command = decoratedFunction(source, close + 1, pairs);
      if (command !== null) add(name, `cli:${name}:${command}`, command, match.index);
    }
  }
  for (const match of matchesIn(source, /\.\s*add_command\s*\(\s*([A-Za-z_]\w*)\s*\)/g, spans)) {
    add("click-add", `cli:click:add:${match[1]}`, match[1], match.index);
  }
  for (const match of matchesIn(source, /\.\s*add_parser\s*\(\s*(['"])([^'"]+)\1/g, spans)) {
    add("argparse", `cli:argparse:${match[2]}`, match[2], match.index);
  }
  return operations;
}

function extractJavaScriptCli(text, path, spans) {
  const operations = [];
  const source = String(text ?? "");
  const pattern = /\.\s*command\s*\(\s*(['"])([^'"]+)\1/g;
  for (const match of matchesIn(source, pattern, spans)) {
    operations.push(
      cliCandidate(
        "commander-yargs",
        `cli:commander:${match[2]}`,
        match[2],
        path,
        lineIndexOf(source, match.index),
      ),
    );
  }
  return operations;
}

function extractRustCli(text, path, spans) {
  const operations = [];
  const source = String(text ?? "");
  // No class in the patterns below runs past a `#[`, except `[^()]*`, which
  // stops at the next parenthesis. Repeated openers stay linear.
  const namePattern = /#\[command\(((?:[^)#]|#(?!\[))*)\)\]/g;
  for (const match of matchesIn(source, namePattern, spans)) {
    const name = match[1].match(/\bname\s*=\s*"([^"]+)"/);
    if (name) {
      operations.push(
        cliCandidate(
          "clap",
          `cli:clap:${name[1]}`,
          name[1],
          path,
          lineIndexOf(source, match.index),
        ),
      );
    }
  }
  const pairs = bracketPairs(source, spans);
  // The attribute skipper also stops at the next Subcommand derive, which gets
  // its own match.
  const subcommandPattern =
    /#\[derive\((?=[^()]*Subcommand)[^()]*\)\]\s*(?:#\[(?!derive\((?=[^()]*Subcommand))(?:[^\]#]|#(?!\[))*\]\s*)*(?:pub(?:\([^()]*\))?\s+)?enum\s+[A-Za-z_]\w*(?!\w)(?:[^{};#]|#(?!\[))*\{/g;
  for (const match of matchesIn(source, subcommandPattern, spans)) {
    const open = match.index + match[0].length - 1;
    const close = pairs.get(open);
    if (close === undefined) continue;
    // Variant payloads and attribute arguments are blanked at this level.
    const body = outerLevel(source, open, close, pairs).replace(/#\[(?:[^\]#]|#(?!\[))*\]/g, " ");
    for (const item of body.split(",")) {
      const variant = item.match(/^\s*([A-Z][A-Za-z0-9_]*)\b/);
      if (variant === null) continue;
      operations.push(
        cliCandidate(
          "clap",
          `cli:clap:subcommand:${variant[1]}`,
          variant[1],
          path,
          lineIndexOf(source, match.index),
        ),
      );
    }
  }
  return operations;
}

function extractCliCommands(text, path, ecosystem, spans) {
  if (ecosystem === "python") return extractPythonCli(text, path, spans);
  if (ecosystem === "javascript" || ecosystem === "typescript")
    return extractJavaScriptCli(text, path, spans);
  if (ecosystem === "rust") return extractRustCli(text, path, spans);
  return [];
}

// ---------------------------------------------------------------------------
// Public exports
// ---------------------------------------------------------------------------

function extractJavaScriptExports(text, path, spans) {
  const operations = [];
  const source = String(text ?? "");
  const patterns = [
    /export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)/g,
    /export\s+(?:default\s+)?(?:declare\s+)?(?:const|let|var)\s+(?!enum\b)([A-Za-z_$][\w$]*)/g,
    /export\s+(?:default\s+)?(?:declare\s+)?(?:(?:abstract\s+)?class|interface|namespace|(?:const\s+)?enum)\s+(?!extends\b|implements\b)([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/g,
    /export\s+\*\s*as\s+([A-Za-z_$][\w$]*)/g,
    /export(?:\s+type)?\s*\{([^{}]*)\}/g,
  ];
  for (const pattern of patterns) {
    for (const match of matchesIn(source, pattern, spans)) {
      if (match[1] === undefined) continue;
      const names = match[1]
        .split(",")
        // `local as public` exports the public name.
        .map((entry) =>
          entry
            .split(/\s+as\s+/)
            .pop()
            .trim()
            .replace(/^type\s+/, ""),
        )
        .filter(Boolean);
      for (const name of names) {
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
        operations.push(
          exportCandidate(
            "js",
            `export:js:${name}`,
            "export",
            name,
            path,
            lineIndexOf(source, match.index),
          ),
        );
      }
    }
  }
  return operations;
}

function extractPythonExports(text, path, spans) {
  const operations = [];
  const source = String(text ?? "");
  const pattern = /__all__\s*=\s*\[([^[\]]*)\]/g;
  for (const match of matchesIn(source, pattern, spans)) {
    for (const token of quotedTokens(match[1])) {
      if (!/^[A-Za-z_][\w$]*$/.test(token)) continue;
      operations.push(
        exportCandidate(
          "python-all",
          `export:python-all:${token}`,
          "all",
          token,
          path,
          lineIndexOf(source, match.index),
        ),
      );
    }
  }
  return operations;
}

function extractRustExports(text, path, spans) {
  const operations = [];
  const source = String(text ?? "");
  const patterns = [
    { kind: "fn", re: /pub\s+(?:async\s+)?fn\s+([a-z_]\w*)/g },
    { kind: "struct", re: /pub\s+struct\s+([A-Z]\w*)/g },
    { kind: "enum", re: /pub\s+enum\s+([A-Z]\w*)/g },
    { kind: "trait", re: /pub\s+trait\s+([A-Z]\w*)/g },
    { kind: "use", re: /pub\s+use\s+([A-Za-z0-9_:]+)/g },
  ];
  for (const { kind, re } of patterns) {
    for (const match of matchesIn(source, re, spans)) {
      operations.push(
        exportCandidate(
          "rust",
          `export:rust:${kind}:${match[1]}`,
          kind,
          match[1],
          path,
          lineIndexOf(source, match.index),
        ),
      );
    }
  }
  return operations;
}

function extractPublicExports(text, path, ecosystem, spans) {
  if (ecosystem === "javascript" || ecosystem === "typescript") {
    return isEntrySource(path) ? extractJavaScriptExports(text, path, spans) : [];
  }
  if (ecosystem === "python") return extractPythonExports(text, path, spans);
  if (ecosystem === "rust") return isEntrySource(path) ? extractRustExports(text, path, spans) : [];
  return [];
}

function extractPackageExports(value, path) {
  const operations = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return operations;
  if (
    value.exports !== null &&
    typeof value.exports === "object" &&
    !Array.isArray(value.exports)
  ) {
    for (const key of Object.keys(value.exports)) {
      if (!/^[A-Za-z0-9._/:-]{1,128}$/.test(key)) continue;
      operations.push(
        exportCandidate("package-exports", `export:package:${key}`, "exports", key, path, 1),
      );
    }
  }
  for (const field of ["main", "module", "types"]) {
    if (typeof value[field] === "string" && /^[A-Za-z0-9._/:-]{1,128}$/.test(value[field])) {
      operations.push(
        exportCandidate("package-exports", `export:package:${field}`, field, value[field], path, 1),
      );
    }
  }
  if (typeof value.bin === "string") {
    const name = basenameOf(value.bin);
    if (/^[A-Za-z0-9._:-]{1,128}$/.test(name)) {
      operations.push(cliCandidate("package-bin", `cli:bin:${name}`, name, path, 1));
    }
  } else if (value.bin !== null && typeof value.bin === "object" && !Array.isArray(value.bin)) {
    for (const name of Object.keys(value.bin)) {
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(name)) continue;
      operations.push(cliCandidate("package-bin", `cli:bin:${name}`, name, path, 1));
    }
  }
  return operations;
}

// ---------------------------------------------------------------------------
// Per-file dispatch
// ---------------------------------------------------------------------------

function sanitizeCandidates(operations, path) {
  const kept = [];
  const diagnostics = [];
  for (const operation of operations) {
    const detailsValid = Object.values(operation.details).every(isValidDetailValue);
    if (!isValidSignatureToken(operation.signature) || !detailsValid) {
      diagnostics.push(diagnostic(path, "unverified", "DYNAMIC", operation.line ?? null));
      continue;
    }
    kept.push(operation);
  }
  return { operations: kept, diagnostics };
}

function finalize(operations, diagnostics, path) {
  const clean = sanitizeCandidates(operations, path);
  return boundedCollections(clean.operations, [...diagnostics, ...clean.diagnostics], path);
}

function boundedCollections(operations, diagnostics, path) {
  let capped = { contracts: false, operations: false };
  if (operations.length > API_LIMITS.perFileOperations) {
    operations.length = API_LIMITS.perFileOperations;
    capped.operations = true;
    diagnostics.push(diagnostic(path, "unverified", "CAP"));
  }
  const contracts = operations.filter(({ category }) => category === "contract").length;
  if (contracts > API_LIMITS.perFileContracts) {
    capped.contracts = true;
  }
  if (diagnostics.length > API_LIMITS.perFileDiagnostics) {
    diagnostics.length = API_LIMITS.perFileDiagnostics;
  }
  return { operations, diagnostics, capped };
}

/**
 * Extract API-surface candidate operations from one bounded artifact.
 *
 * @param {object} input - `{ path, text, value, format, ecosystem }`, and
 *   optionally `resolveImport(specifier, name)`, which answers "client",
 *   "router" or "unknown" for a binding imported by this file.
 * @returns {{ operations: object[], diagnostics: object[], capped: object }}
 *   Candidate records (not yet frozen; the model validates and freezes them),
 *   diagnostics, and per-file cap flags. Never throws on content; malformed or
 *   unsupported content produces diagnostics.
 */
export function extractApiSurface({ path, text, value, format, ecosystem, resolveImport }) {
  const classification = classifyPath(path);
  if (classification.kind === "other") {
    return {
      operations: [],
      diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")],
      capped: {},
    };
  }

  if (classification.kind === "package_json") {
    return finalize(extractPackageExports(value, path), [], path);
  }

  if (classification.kind === "contract") {
    const ext = extensionOf(path);
    if (ext === ".proto") return finalize(...splitResult(extractProtobuf({ text, path })), path);
    if (ext === ".graphql" || ext === ".gql")
      return finalize(...splitResult(extractGraphQl({ text, path })), path);
    if (ext === ".wsdl") return finalize(...splitResult(extractWsdl({ text, path })), path);
    const contractKind = detectContractKind({ text, value, format });
    if (contractKind === "openapi")
      return finalize(...splitResult(extractOpenApi({ text, value, format, path })), path);
    if (contractKind === "asyncapi")
      return finalize(...splitResult(extractAsyncApi({ text, value, format, path })), path);
    return {
      operations: [],
      diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")],
      capped: {},
    };
  }

  const stripped = stripComments(String(text ?? ""), ecosystem);
  const source = stripped.source;
  const spans = stripped.spans;
  const constants = collectConstants(source, ecosystem, spans);
  const operations = [];
  const diagnostics = [];
  if (ecosystem === "javascript" || ecosystem === "typescript") {
    const routes = extractJavaScriptRoutes(source, path, constants, spans, resolveImport);
    append(operations, routes.operations);
    append(diagnostics, routes.diagnostics);
    append(operations, extractEvents(source, path, spans));
    append(operations, extractCliCommands(source, path, ecosystem, spans));
    append(operations, extractPublicExports(source, path, ecosystem, spans));
  } else if (ecosystem === "python") {
    const routes = extractPythonRoutes(source, path, constants, spans);
    append(operations, routes.operations);
    append(diagnostics, routes.diagnostics);
    const django = djangoPatterns(source, path, spans);
    append(operations, django.operations);
    append(diagnostics, django.diagnostics);
    append(operations, extractCliCommands(source, path, ecosystem, spans));
    append(operations, extractPublicExports(source, path, ecosystem, spans));
  } else if (ecosystem === "rust") {
    const routes = extractRustRoutes(source, path, constants, spans);
    append(operations, routes.operations);
    append(diagnostics, routes.diagnostics);
    append(operations, extractCliCommands(source, path, ecosystem, spans));
    append(operations, extractPublicExports(source, path, ecosystem, spans));
  } else {
    diagnostics.push(diagnostic(path, "unsupported", "UNSUPPORTED"));
  }
  return finalize(operations, diagnostics, path);
}

// One element at a time: spreading a list the scanned file sizes into `push`
// overflows the call stack.
function append(target, items) {
  for (const item of items) target.push(item);
}

function splitResult(result) {
  return [result.operations, result.diagnostics];
}
