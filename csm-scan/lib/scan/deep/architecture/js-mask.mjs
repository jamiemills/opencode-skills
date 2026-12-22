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

// Index of the "/" closing the regex literal opened at `start`, or -1 when the
// line ends first (so the "/" was not a regex literal after all).
function regexEnd(chars, start) {
  let inClass = false;
  for (let i = start + 1; i < chars.length; i++) {
    const char = chars[i];
    if (char === "\n" || char === "\r") return -1;
    if (char === "\\") i++;
    else if (inClass) inClass = char !== "]";
    else if (char === "[") inClass = true;
    else if (char === "/") return i;
  }
  return -1;
}

export function maskJsComments(content) {
  const chars = String(content).split("");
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
      const end = regexEnd(chars, i);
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
