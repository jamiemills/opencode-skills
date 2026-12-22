// Position-preserving JS/TS comment masking, shared by the architecture and
// conventions scanners. Comments become spaces; strings, templates and regex
// literals are kept (and skipped, so quotes inside them are not interpreted).
//
// ESM only. Zero npm deps. Read-only.

// Keywords after which a "/" starts a regex literal rather than a division.
const REGEX_PRECEDING_WORDS = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "delete",
  "void",
  "throw",
  "new",
  "else",
  "do",
  "instanceof",
  "yield",
  "await",
]);

// Punctuators after which a "/" starts a regex literal. "<" is left out so
// that JSX closing tags are not mistaken for one.
const REGEX_PRECEDING_PUNCTUATORS = "([{}=:,;!&|?+-*%>~^";

function regexCanStart(last, beforeLast, word, next) {
  if (!last) return true;
  if (/[\w$]/.test(last)) return REGEX_PRECEDING_WORDS.has(word);
  if (!REGEX_PRECEDING_PUNCTUATORS.includes(last)) return false;
  if ((last === "+" || last === "-") && beforeLast === last) return false; // x++ / 2
  if (last === "!" && /[\w$)\]]/.test(beforeLast)) return false; // TS x! / 2
  if (last === "}" && next === ">") return false; // JSX {...props}/>
  return true;
}

// For every position, the index of the "/" that would close a regex literal
// whose body starts there, or -1 when the line ends first. Built backwards in
// one pass, so a line full of unclosed candidates is not rescanned for each.
function regexClosers(content) {
  const outside = new Int32Array(content.length + 2).fill(-1);
  const inClass = new Int32Array(content.length + 2).fill(-1);
  for (let i = content.length - 1; i >= 0; i--) {
    const char = content[i];
    if (char === "\n" || char === "\r") continue;
    if (char === "\\") {
      if (content[i + 1] === "\n" || content[i + 1] === "\r") continue;
      outside[i] = outside[i + 2];
      inClass[i] = inClass[i + 2];
      continue;
    }
    inClass[i] = char === "]" ? outside[i + 1] : inClass[i + 1];
    if (char === "/") outside[i] = i;
    else outside[i] = char === "[" ? inClass[i + 1] : outside[i + 1];
  }
  return outside;
}

export function maskJsComments(content) {
  const text = String(content);
  const chars = text.split("");
  let closers = null;
  let state = "code";
  let escaped = false;
  // The last two significant code characters and the trailing identifier.
  let last = "";
  let beforeLast = "";
  let word = "";
  let inWord = false;
  const significant = (char) => {
    beforeLast = last;
    last = char;
  };
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    const next = chars[i + 1];
    if (state === "line-comment") {
      if (char === "\n" || char === "\r") state = "code";
      else chars[i] = " ";
      continue;
    }
    if (state === "block-comment") {
      if (char === "*" && next === "/") {
        chars[i] = " ";
        chars[i + 1] = " ";
        i++;
        state = "code";
      } else if (char !== "\n" && char !== "\r") {
        chars[i] = " ";
      }
      continue;
    }
    if (state !== "code") {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (
        (state === "single" && char === "'") ||
        (state === "double" && char === '"') ||
        (state === "template" && char === "`")
      ) {
        state = "code";
        significant(char);
      }
      continue;
    }
    if (char === "/" && next === "/") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i++;
      state = "line-comment";
      inWord = false;
      continue;
    }
    if (char === "/" && next === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i++;
      state = "block-comment";
      inWord = false;
      continue;
    }
    if (/\s/.test(char)) {
      inWord = false;
      continue;
    }
    if (char === "'") state = "single";
    else if (char === '"') state = "double";
    else if (char === "`") state = "template";
    else if (char === "/" && regexCanStart(last, beforeLast, word, next)) {
      closers ??= regexClosers(text);
      const end = closers[i + 1];
      if (end >= 0) {
        i = end;
        inWord = false;
        significant(")"); // a regex literal is an operand
        continue;
      }
    }
    if (/[\w$]/.test(char)) {
      word = inWord ? word + char : char;
      inWord = true;
    } else {
      word = "";
      inWord = false;
    }
    if (state === "code") significant(char);
  }
  return chars.join("");
}
