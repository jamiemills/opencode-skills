// Rust comment and literal masking, shared by the architecture and conventions
// scanners.
//
// ESM only. Zero npm deps. Read-only.

const RUST_TOKEN_RE = /\/\/[^\n]*|\/\*|(?<![A-Za-z0-9_])[bc]?r(#*)"|"|'(?:\\.[^'\n]*|[^\\'\n])'/g;
const RUST_BLOCK_RE = /\/\*|\*\//g;
const RUST_STRING_RE = /\\[\s\S]|"/g;

function rustLiteralEnd(content, match) {
  const [token, hashes] = match;
  const bodyStart = match.index + token.length;
  if (hashes !== undefined) {
    const end = content.indexOf(`"${hashes}`, bodyStart);
    return end < 0 ? content.length : end + hashes.length + 1;
  }
  if (token === "/*") {
    let depth = 1;
    RUST_BLOCK_RE.lastIndex = bodyStart;
    let block;
    while (depth > 0 && (block = RUST_BLOCK_RE.exec(content))) depth += block[0] === "/*" ? 1 : -1;
    return depth > 0 ? content.length : RUST_BLOCK_RE.lastIndex;
  }
  if (token === '"') {
    RUST_STRING_RE.lastIndex = bodyStart;
    let part;
    while ((part = RUST_STRING_RE.exec(content))) {
      if (part[0] === '"') return RUST_STRING_RE.lastIndex;
    }
    return content.length;
  }
  return bodyStart; // line comment or char literal: the token is complete
}

// Blank out comments (block comments nest) and string/char literals, so words
// inside them are not read as code. Each becomes one space followed by the
// newlines it spanned, so line-anchored patterns still work. Lifetimes (`'a`)
// are left alone.
export function maskRustCommentsAndStrings(content) {
  const tokenRe = new RegExp(RUST_TOKEN_RE);
  let out = "";
  let copied = 0;
  let match;
  while ((match = tokenRe.exec(content))) {
    const end = rustLiteralEnd(content, match);
    const newlines = content.slice(match.index, end).replace(/[^\n]+/g, "");
    out += `${content.slice(copied, match.index)} ${newlines}`;
    copied = end;
    tokenRe.lastIndex = end;
  }
  return out + content.slice(copied);
}
