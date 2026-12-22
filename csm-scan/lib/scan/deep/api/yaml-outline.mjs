// API Surface dimension — YAML normalisation for contract documents.
//
// The shared shallow YAML parser rejects block scalars and anchors, and stops
// without an error at multi-line scalars and compact sequences. Contract
// extraction only needs the document's keys and short values, so this module
// rewrites those forms into ones the shallow parser reads, and records which
// keys the parsed result must contain so truncation is never silent.
//
// ESM only. Pure DATA; no imports, filesystem, network or process access.

const BLOCK_HEADER = /^[|>][0-9+-]*$/;
const NODE_PROPERTIES = /^(?:[&!][^\s[\]{},]*(?:[ \t]+|$))+/;
const SEQUENCE_PREFIX = /^(?:-(?:[ \t]+|$))+/;

/** Advance quote/flow state over one fragment; returns the comment-free text. */
function scanFragment(fragment, state) {
  let index = 0;
  for (; index < fragment.length; index++) {
    const char = fragment[index];
    if (state.quote !== null) {
      if (state.quote === '"' && char === "\\") index++;
      else if (char === state.quote) {
        if (state.quote === "'" && fragment[index + 1] === "'") index++;
        else state.quote = null;
      }
      continue;
    }
    const boundary = index === 0 || /[\s[{,:]/.test(fragment[index - 1]);
    if ((char === '"' || char === "'") && boundary) state.quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(fragment[index - 1]))) break;
    else if (char === "[" || char === "{") state.depth++;
    else if (char === "]" || char === "}") state.depth--;
  }
  return fragment.slice(0, index).trimEnd();
}

/** Split `key: value`; returns null when the content is not a mapping entry. */
function splitEntry(content) {
  let start = 0;
  if (content[0] === '"' || content[0] === "'") {
    start = content.indexOf(content[0], 1) + 1;
    if (start === 0) return null;
  } else if (content[0] === "[" || content[0] === "{") {
    return null;
  }
  const colon = /:(?=[ \t]|$)/g;
  colon.lastIndex = start;
  const match = colon.exec(content);
  if (match === null) return null;
  return {
    key: content.slice(0, match.index).trim(),
    value: content.slice(match.index + 1).trim(),
  };
}

function indentOf(line) {
  let index = 0;
  while (line[index] === " ") index++;
  return index;
}

const isBlank = (line) => /^[ \t]*(?:#.*)?$/.test(line);

/**
 * Rewrite `? key` / `: value` (an explicit mapping entry with a scalar key) as
 * `key:` followed by the value at its own column. Other forms are left alone.
 */
function implicitKeys(raw) {
  for (let index = 0; index < raw.length; index++) {
    const explicit = raw[index].match(/^( *)\?[ \t]+([^\s[\]{}|>&*!?#].*)$/);
    if (explicit === null) continue;
    const key = scanFragment(explicit[2], { quote: null, depth: 0 });
    if (splitEntry(key) !== null) continue;
    let next = index + 1;
    while (next < raw.length && isBlank(raw[next])) next++;
    const indicator = `${explicit[1]}:`;
    const value = raw[next];
    if (value === undefined || !(value === indicator || value.startsWith(`${indicator} `)))
      continue;
    raw[index] = `${explicit[1]}${key}:`;
    raw[next] = value.replace(":", " ");
  }
  return raw;
}

/** Read the source into one logical entry per node line. */
function logicalLines(text) {
  const raw = implicitKeys(String(text ?? "").split(/\r?\n/));
  const lines = [];
  let index = 0;
  const skipDeeperThan = (column) => {
    while (index < raw.length && (raw[index].trim() === "" || indentOf(raw[index]) > column)) {
      index++;
    }
  };
  while (index < raw.length) {
    const source = raw[index++];
    if (isBlank(source)) continue;
    const indent = indentOf(source);
    if (source[indent] === "\t") throw new Error("YAML tab indentation is not allowed");
    const rest = source.slice(indent);
    const prefix = rest.match(SEQUENCE_PREFIX)?.[0] ?? "";
    const body = rest.slice(prefix.length);
    const entry = splitEntry(body);
    // Column that continuation lines must exceed to belong to this value.
    const owner = entry !== null ? indent + prefix.length : indent;
    let value = entry !== null ? entry.value : body;
    const anchor = value.match(NODE_PROPERTIES)?.[0].match(/&([^\s[\]{},]+)/)?.[1] ?? null;
    let alias = null;
    value = value.replace(NODE_PROPERTIES, "");
    if (value === "" || value.startsWith("#")) {
      value = "";
      // A scalar written on the following line(s) belongs to this key.
      let next = index;
      while (next < raw.length && isBlank(raw[next])) next++;
      if ((entry !== null || prefix !== "") && next < raw.length && indentOf(raw[next]) > owner) {
        const following = raw[next].trim().replace(NODE_PROPERTIES, "");
        if (
          following !== "" &&
          splitEntry(following) === null &&
          !SEQUENCE_PREFIX.test(following)
        ) {
          value = following;
          index = next + 1;
        }
      }
    }
    const state = { quote: null, depth: 0 };
    if (/^[|>]/.test(value) && BLOCK_HEADER.test(value.split("#")[0].trimEnd())) {
      value = '"block"';
      skipDeeperThan(owner);
    } else if (value.startsWith("*")) {
      alias = value.slice(1).split(/[ \t]/)[0];
      value = "null";
    } else if (/^["'[{]/.test(value)) {
      const parts = [scanFragment(value, state)];
      while ((state.quote !== null || state.depth > 0) && index < raw.length) {
        parts.push(scanFragment(raw[index++].trim(), state));
      }
      value = parts.filter(Boolean).join(" ");
    } else if (value !== "") {
      value = scanFragment(value, state);
      skipDeeperThan(owner);
    }
    lines.push({ indent, prefix, key: entry === null ? null : entry.key, value, anchor, alias });
  }
  return lines;
}

/** Indent sequences written at the same column as their parent key. */
function indentCompactSequences(lines) {
  const open = [];
  let previous = null;
  for (const line of lines) {
    const column = line.indent;
    while (open.length > 0) {
      const top = open[open.length - 1];
      if (column > top || (column === top && line.prefix !== "")) break;
      open.pop();
    }
    if (
      previous !== null &&
      line.prefix !== "" &&
      previous.key !== null &&
      previous.value === "" &&
      previous.column === column &&
      open[open.length - 1] !== column
    ) {
      open.push(column);
    }
    previous = { key: line.key, value: line.value, column: column + line.prefix.length };
    line.indent = column + 2 * open.length;
  }
}

function unquote(key) {
  return /^(["']).*\1$/s.test(key) ? key.slice(1, -1) : key;
}

/**
 * Normalise a YAML contract document.
 * @param {string} text - raw document text.
 * @returns {{ text: string, keys: string[][], merged: boolean, opaque: boolean,
 *   unread: boolean }}
 *   `keys` lists the key paths (root keys, plus two levels under
 *   `paths`/`channels`) that the parsed document must contain; `merged` is true
 *   when a merge key below one of those sections may hide entries; `opaque` is
 *   true when a path item or operation is an alias of anything other than a
 *   path item or operation, which is never evaluated; `unread` is true when an
 *   explicit (`? key`) entry could not be rewritten.
 */
export function normalizeYaml(text) {
  const lines = logicalLines(text);
  indentCompactSequences(lines);
  const keys = [];
  const stack = [];
  let merged = false;
  let opaque = false;
  let unread = false;
  // Anchor name -> depth of the path item or operation that declared it.
  const anchored = new Map();
  const output = [];
  for (const line of lines) {
    const { indent, prefix, key, value, anchor, alias } = line;
    const entry = key === null ? value : `${key}:${value === "" ? "" : ` ${value}`}`;
    output.push(`${" ".repeat(indent)}${prefix}${entry}`);
    if (/^\?(?:[ \t]|$)/.test(key ?? value)) unread = true;
    if (key === null || prefix !== "") continue;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    stack.push({ indent, key: unquote(key) });
    const section = stack[0].key;
    if (stack[0].indent !== 0) continue;
    if (section === "paths" || section === "channels") {
      if (key === "<<") merged = true;
      else if (stack.length <= 3) {
        keys.push(stack.map((item) => item.key));
        if (stack.length > 1) {
          if (anchor !== null) anchored.set(anchor, stack.length);
          if (alias !== null && anchored.get(alias) !== stack.length) opaque = true;
        }
      }
    } else if (stack.length === 1 && key !== "<<") {
      keys.push([stack[0].key]);
    }
  }
  return { text: output.join("\n"), keys, merged, opaque, unread };
}

/** True when every expected key path is present in the parsed document. */
export function hasKeyPaths(parsed, keys) {
  return keys.every((path) => {
    let node = parsed;
    for (const key of path) {
      if (node === null || typeof node !== "object" || !Object.hasOwn(node, key)) return false;
      node = node[key];
    }
    return true;
  });
}
