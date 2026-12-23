// Maintainability dimension — lexical tokenizer.
//
// T214 owns this module. It is a pure, bounded, dialect-aware lexical
// tokenizer for the five built-in languages (python, javascript, typescript,
// rust, shell). It strips comments and string/heredoc/template regions, emits
// deterministic normalized tokens (string literals become `STR`, numeric
// literals `NUM`), and derives a disclosed lexical branch-point approximation
// from keyword tokens. It also provides disclosed per-function scope tracking
// (brace/indent nesting) and per-function branch counting for all five
// dialects (`detectFunctionScopes`/`countFunctionComplexity`). It never parses
// semantics and never emits literal content, so it is privacy-safe by
// construction.
//
// Guarantees:
//   - Deterministic: identical `text` + `dialect` produce identical tokens.
//   - Bounded: emission stops at `MAX_TOKENS_PER_FILE` and reports
//     `truncated`; truncated files are flagged so their counts are never
//     treated as complete.
//   - Approximate by design (disclosed): regex literals, template-literal
//     `${...}` regions, shell `${...}` expansions and heredoc bodies are not
//     parsed semantically; the branch counts are keyword-token counts, not
//     semantic branch counts. Multi-char operators (`?.`, `??`, `??=`) keep
//     ternary counting limited to standalone `?` tokens.
//
// ESM only. Zero npm deps. node: builtins only (imported here: none). Pure
// DATA; no filesystem, network, child-process, or executable access.
//
// Source-policy note (T201): this module imports nothing beyond shared
// constants and never touches node:fs / node:child_process / node:process /
// node:vm / node:module, so the recurring capability gate remains closed.

export const DIALECTS = Object.freeze(["python", "javascript", "typescript", "rust", "shell"]);

export const BRANCH_CATEGORIES = Object.freeze([
  "if",
  "else",
  "switch",
  "case",
  "match",
  "ternary",
  "loop",
  "guard",
]);

export const DIALECT_EXTENSIONS = Object.freeze({
  python: [".py", ".pyi"],
  javascript: [".js", ".jsx", ".mjs", ".cjs"],
  typescript: [".ts", ".tsx", ".mts", ".cts"],
  rust: [".rs"],
  shell: [".sh", ".bash", ".zsh"],
});

export const MAX_TOKENS_PER_FILE = 16_000;

export const DIALECT_BRANCH_KEYWORDS = Object.freeze({
  python: {
    if: ["if"],
    else: ["else", "elif"],
    switch: [],
    case: ["case"],
    match: ["match"],
    ternary: [],
    loop: ["for", "while"],
    guard: [],
  },
  javascript: {
    if: ["if"],
    else: ["else"],
    switch: ["switch"],
    case: ["case"],
    match: [],
    ternary: ["?"],
    loop: ["for", "while", "do"],
    guard: [],
  },
  typescript: {
    if: ["if"],
    else: ["else"],
    switch: ["switch"],
    case: ["case"],
    match: [],
    ternary: ["?"],
    loop: ["for", "while", "do"],
    guard: [],
  },
  rust: {
    if: ["if"],
    else: ["else"],
    switch: [],
    case: [],
    match: ["match"],
    ternary: ["?"],
    loop: ["for", "while", "loop"],
    guard: [],
  },
  shell: {
    if: ["if"],
    else: ["else", "elif"],
    switch: [],
    case: ["case"],
    match: [],
    ternary: [],
    loop: ["for", "while", "until"],
    guard: [],
  },
});

export const DIALECT_BOOLEAN_OPERATORS = Object.freeze({
  python: Object.freeze(["and", "or"]),
  javascript: Object.freeze(["&&", "||"]),
  typescript: Object.freeze(["&&", "||"]),
  rust: Object.freeze(["&&", "||"]),
  shell: Object.freeze(["&&", "||"]),
});

// Control-structure keywords whose `(` ... `)` is a control guard rather than
// a function parameter list, so the method heuristic never treats `if (x) {`,
// `for (...) {`, `switch (...) {`, or `catch (...) {` as a function body.
const CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "function",
  "return",
  "typeof",
  "new",
  "delete",
  "void",
  "in",
  "of",
  "instanceof",
  "throw",
  "do",
  "else",
  "try",
  "finally",
  "case",
  "default",
  "await",
  "yield",
  "class",
  "extends",
  "export",
  "import",
]);

const MAX_FUNCTION_NAME_LENGTH = 64;
const ANONYMOUS_FUNCTION_LABEL = "anonymous";

// Identifier-ish pseudo-names that can never open a function body are rejected
// by the method heuristic (a `(` is not a name; a digit cannot start a name).
const NAME_TOKEN_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// A bounded, disclosed function-name label: repository identifiers that exceed
// the ASCII/width bounds are disclosed as the fixed `anonymous` sentinel so the
// model gate can never abort on an unusual function name.
function disclosedFunctionName(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_FUNCTION_NAME_LENGTH ||
    /[^\x20-\x7e]/.test(value)
  ) {
    return ANONYMOUS_FUNCTION_LABEL;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Per-function scope tracking and branch counting
//
// The file-level branch counts (`countBranchPoints`) and these per-function
// counts share one definition of a branch token. A function scope is opened by
// `function`/arrows/methods (javascript, typescript), `fn`/block closures
// (rust), `def` blocks (python, by logical-line indentation), and `name() {` /
// `function name {` (shell). The complexity of a scope is the count of
// branch-keyword tokens plus boolean operators (`&&`, `||`, `and`, `or`)
// inside it, with no base value of 1 (it is not McCabe cyclomatic complexity).
// Scopes are token ranges, and each token is assigned to the smallest enclosing
// range so nested functions never double-count.
// ---------------------------------------------------------------------------

function leadingWhitespace(line) {
  let index = 0;
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index++;
  return index;
}

function previousTokenValue(tokens, index) {
  return index > 0 ? tokens[index - 1].value : undefined;
}

const OPEN_BRACKETS = new Set(["(", "[", "{"]);
const CLOSE_BRACKETS = new Set([")", "]", "}"]);

// Indexes of the tokens that start a python logical line: first on their source
// line, outside every bracket, and not joined by a backslash. `def` and `class`
// are reserved, so they also reset a bracket depth left open by malformed input.
function pythonLogicalStarts(stream) {
  const starts = [];
  let depth = 0;
  let previousEnd = 0;
  for (let index = 0; index < stream.length; index++) {
    const { value, line, endLine = line } = stream[index];
    const firstOnLine = line > previousEnd;
    if (firstOnLine && (value === "def" || value === "class")) depth = 0;
    if (firstOnLine && depth === 0 && previousTokenValue(stream, index) !== "\\") {
      starts.push(index);
    }
    if (OPEN_BRACKETS.has(value)) depth++;
    else if (CLOSE_BRACKETS.has(value)) depth = Math.max(0, depth - 1);
    previousEnd = endLine;
  }
  return starts;
}

function pythonScopes(stream, source) {
  const lines = source.split(/\r?\n/);
  const starts = pythonLogicalStarts(stream);
  const logical = starts.map((start, position) => {
    const end = (starts[position + 1] ?? stream.length) - 1;
    return {
      start,
      end,
      indent: leadingWhitespace(lines[stream[start].line - 1] ?? ""),
      endLine: stream[end].endLine ?? stream[end].line,
    };
  });
  const scopes = [];
  for (let position = 0; position < logical.length; position++) {
    const header = logical[position];
    for (let index = header.start; index <= header.end; index++) {
      if (stream[index].value !== "def") continue;
      const nameToken = stream[index + 1];
      let last = header;
      for (let next = position + 1; next < logical.length; next++) {
        if (logical[next].indent <= header.indent) break;
        last = logical[next];
      }
      scopes.push({
        functionName:
          nameToken !== undefined && nameToken.line === stream[index].line
            ? disclosedFunctionName(nameToken.value)
            : ANONYMOUS_FUNCTION_LABEL,
        startLine: stream[index].line,
        endLine: last.endLine,
        startIndex: header.start,
        endIndex: last.end,
      });
      break;
    }
  }
  return scopes;
}

// A newline ends a statement (automatic semicolon insertion) only when neither
// side of the break asks for a continuation.
const CONTINUES_AFTER = new Set(
  "=> && || ?? ? : + - * / % ** = == === != !== < > <= >= & | ^ ! ~ . ?. ... ( [ { , += -= *= /= &&= ||= ??= extends typeof new await".split(
    " ",
  ),
);
const CONTINUES_BEFORE = new Set(
  ". ?. && || ?? ? : + - * / % ** = == === != !== < > <= >= & | ^ ( [ ) ] } , => instanceof in".split(
    " ",
  ),
);

function startsNewStatement(stream, index) {
  const token = stream[index];
  const previous = stream[index - 1];
  return (
    previous !== undefined &&
    token.line > (previous.endLine ?? previous.line) &&
    !CONTINUES_AFTER.has(previous.value) &&
    !CONTINUES_BEFORE.has(token.value)
  );
}

// Words that can precede the type they modify.
const TYPE_PREFIXES = new Set("keyof typeof readonly unique infer new abstract asserts".split(" "));
const ANGLE_STEPS = new Map([
  ["<", 1],
  ["<<", 2],
  [">", -1],
  [">>", -2],
  [">>>", -3],
]);
const TYPE_ARGUMENT_PUNCTUATION = new Set([",", ".", "|", "&", "?", ":", "=", "=>", "-", "..."]);
const MAX_TYPE_ARGUMENT_TOKENS = 512;
const MAX_TYPE_NESTING = 64;
// A `?` followed by one of these is an optional marker, not a ternary.
// Accepted: an optional method signature (`m?()` or `m?<T>()`) is still counted as one ternary.
const AFTER_OPTIONAL_MARK = new Set([":", ")", ",", ";", "=", ">", "]"]);
// A `{` preceded by one of these opens an object literal or pattern, not a block.
const BEFORE_OBJECT = new Set(
  "= ( , [ ? return || && ?? ... yield await default throw ||= &&= ??= == != === !== + const let var".split(
    " ",
  ),
);

function bracketMatches(stream) {
  const matches = new Map();
  const open = [];
  for (let index = 0; index < stream.length; index++) {
    const value = stream[index].value;
    if (OPEN_BRACKETS.has(value)) open.push(index);
    else if (CLOSE_BRACKETS.has(value) && open.length > 0) matches.set(open.pop(), index);
  }
  return matches;
}

// Reads typescript type expressions out of a token stream. `end(index)` is the
// index after the type that starts at `index`, or `index` when none does.
function typeReader(stream) {
  const matches = bracketMatches(stream);
  const valueAt = (index) => stream[index]?.value;
  const sameLine = (index) =>
    index > 0 && stream[index].line === (stream[index - 1].endLine ?? stream[index - 1].line);

  // Index after the `>` closing the type-argument list opened at `start`.
  const angles = (start) => {
    let depth = 0;
    const limit = Math.min(stream.length, start + MAX_TYPE_ARGUMENT_TOKENS);
    for (let index = start; index < limit; index++) {
      const value = stream[index].value;
      if (ANGLE_STEPS.has(value)) {
        depth += ANGLE_STEPS.get(value);
        if (depth <= 0) return depth === 0 ? index + 1 : start;
      } else if (OPEN_BRACKETS.has(value)) {
        const close = matches.get(index);
        if (close === undefined) return start;
        index = close;
      } else if (!TYPE_ARGUMENT_PUNCTUATION.has(value) && !NAME_TOKEN_PATTERN.test(value)) {
        return start;
      }
    }
    return start;
  };

  // `(` ... `)` before `=>` reads as a parameter list, not a grouped type.
  const isParameterList = (open, close) =>
    close === open + 1 ||
    ["...", "{", "["].includes(valueAt(open + 1)) ||
    (NAME_TOKEN_PATTERN.test(valueAt(open + 1)) &&
      [":", ",", "?", ")"].includes(valueAt(open + 2)));

  // A `{` that reads as a type literal rather than a JSX expression or block.
  const isTypeLiteral = (open) => {
    const first = valueAt(open + 1) ?? "";
    if (!NAME_TOKEN_PATTERN.test(first)) return ["}", "[", "(", "<", "-", "+"].includes(first);
    const second = valueAt(open + 2) ?? "";
    return (
      [":", "?", "(", "[", "<", ";", ",", "}"].includes(second) || NAME_TOKEN_PATTERN.test(second)
    );
  };

  const unary = (start, nesting) => {
    let index = start;
    while (TYPE_PREFIXES.has(valueAt(index)) && NAME_TOKEN_PATTERN.test(valueAt(index + 1) ?? ""))
      index++;
    if (valueAt(index) === "new" || valueAt(index) === "abstract") index++;
    if (valueAt(index) === "<") {
      const after = angles(index);
      if (after === index || valueAt(after) !== "(") return start;
      index = after;
    }
    const value = valueAt(index) ?? "";
    if (value === "(") {
      const close = matches.get(index);
      if (close === undefined) return start;
      if (valueAt(close + 1) === "=>" && isParameterList(index, close)) {
        const after = end(close + 2, nesting + 1);
        return after === close + 2 ? start : after;
      }
      index = close + 1;
    } else if (value === "{" || value === "[") {
      const close = matches.get(index);
      if (close === undefined || (value === "{" && !isTypeLiteral(index))) return start;
      index = close + 1;
    } else if (NAME_TOKEN_PATTERN.test(value)) {
      index++;
    } else if (value === "-" && valueAt(index + 1) === NUMBER_TOKEN) {
      index += 2;
    } else {
      return start;
    }
    for (;;) {
      const next = valueAt(index);
      if (next === "." && NAME_TOKEN_PATTERN.test(valueAt(index + 1) ?? "")) {
        index += 2;
      } else if (next === "<" && sameLine(index) && angles(index) !== index) {
        index = angles(index);
      } else if (
        ((next === "[" && sameLine(index)) || (next === "(" && valueAt(index - 1) === "import")) &&
        matches.has(index)
      ) {
        index = matches.get(index) + 1;
      } else {
        return index;
      }
    }
  };

  const end = (start, nesting = 0) => {
    if (nesting > MAX_TYPE_NESTING) return start;
    const lead = valueAt(start) === "|" || valueAt(start) === "&" ? start + 1 : start;
    let index = unary(lead, nesting);
    if (index === lead) return start;
    while (valueAt(index) === "|" || valueAt(index) === "&") {
      const next = unary(index + 1, nesting);
      if (next === index + 1) break;
      index = next;
    }
    if (valueAt(index) === "is") return end(index + 1, nesting + 1);
    if (valueAt(index) !== "extends") return index;
    // A constraint, or a conditional type `A extends B ? C : D`.
    const bound = end(index + 1, nesting + 1);
    if (valueAt(bound) !== "?") return bound;
    const whenTrue = end(bound + 1, nesting + 1);
    return valueAt(whenTrue) === ":" ? end(whenTrue + 1, nesting + 1) : bound;
  };

  return { end, angles };
}

// Words after which a `!` starts an expression rather than asserting a value.
const EXPRESSION_KEYWORDS = new Set(
  "return yield await typeof case throw delete void in of instanceof else do default extends".split(
    " ",
  ),
);

// A `!` that negates the value after it, not a non-null assertion.
function isNegation(stream, index) {
  if (stream[index]?.value !== "!") return false;
  const before = previousTokenValue(stream, index);
  // `value.return!` is a property, so it is still asserted.
  if (EXPRESSION_KEYWORDS.has(before)) return ![".", "?."].includes(stream[index - 2]?.value);
  return before !== ")" && before !== "]" && !NAME_TOKEN_PATTERN.test(before ?? "");
}

// Punctuation, besides BEFORE_OBJECT, after which a `<` can only open a cast.
const BEFORE_CAST = new Set("=> ) ; { } + - * / % ** & | ^ ~ < <= >= += -= *= /=".split(" "));

// True when the `>` before the `{` at `index` closes an old-style cast
// (`<any>{ ... }`, `<any><unknown>{ ... }`): the `<` sits where an expression
// starts. `expressionColons` holds the indexes of the `:` tokens that are
// followed by a value rather than a type.
// Accepted: an angle-bracket cast directly after a label or a `>` comparison
// still hides callbacks inside the object.
function followsCast(stream, index, expressionColons) {
  let depth = 0;
  const limit = Math.max(0, index - MAX_TYPE_ARGUMENT_TOKENS);
  for (let cursor = index - 1; cursor >= limit; cursor--) {
    depth -= ANGLE_STEPS.get(stream[cursor].value) ?? 0;
    if (depth !== 0) continue;
    const before = previousTokenValue(stream, cursor);
    // Another cast closes here: look in front of that one.
    if ((ANGLE_STEPS.get(before) ?? 0) < 0) continue;
    if (before === ":") return expressionColons.has(cursor - 1);
    if (isNegation(stream, cursor - 1)) return true;
    if (EXPRESSION_KEYWORDS.has(before)) return ![".", "?."].includes(stream[cursor - 2]?.value);
    return before === undefined || BEFORE_OBJECT.has(before) || BEFORE_CAST.has(before);
  }
  return false;
}

// Adds the tokens of every type annotation, `as`/`satisfies` operand and
// type-argument list to `inside`. A `:` is an annotation unless it closes a
// ternary, a `case` or statement label, or an object-literal property.
function addTypescriptAnnotationIndexes(stream, inside) {
  const types = typeReader(stream);
  const frames = [{ kind: "block", ternary: 0, isCase: false }];
  let classHeader = false;
  let colon = null;
  const expressionColons = new Set();
  const mark = (from, to) => {
    for (let index = from; index < to; index++) inside.add(index);
  };
  for (let index = 0; index < stream.length; index++) {
    if (inside.has(index)) continue;
    const value = stream[index].value;
    const previous = previousTokenValue(stream, index);
    const next = stream[index + 1]?.value;
    const frame = frames.at(-1);
    if (OPEN_BRACKETS.has(value)) {
      let kind = value;
      if (value === "{") {
        if (classHeader) kind = "class";
        else if (
          BEFORE_OBJECT.has(previous) ||
          (previous === ":" && colon === "value") ||
          (previous === "{" && frame.kind === "object") ||
          isNegation(stream, index - 1) ||
          ((ANGLE_STEPS.get(previous) ?? 0) < 0 && followsCast(stream, index, expressionColons))
        )
          kind = "object";
        else kind = "block";
        classHeader = false;
      }
      frames.push({ kind, ternary: 0, isCase: false });
    } else if (CLOSE_BRACKETS.has(value)) {
      if (frames.length > 1) frames.pop();
    } else if (value === "class") {
      classHeader = next === "{" || NAME_TOKEN_PATTERN.test(next ?? "");
    } else if (value === "?") {
      if (!AFTER_OPTIONAL_MARK.has(next)) frame.ternary++;
    } else if (value === ";") {
      frame.ternary = 0;
      frame.isCase = false;
    } else if (value === "case" || value === "default") {
      if (frame.kind === "block" && (value === "case" || next === ":")) frame.isCase = true;
    } else if (value === ":") {
      colon = "label";
      if (previous !== "?" && frame.ternary > 0) {
        frame.ternary--;
        colon = "value";
        expressionColons.add(index);
      } else if (frame.isCase) {
        frame.isCase = false;
        expressionColons.add(index);
      } else if (previous !== ")" && frame.kind === "object") {
        colon = "value";
        expressionColons.add(index);
      } else if (
        !(
          frame.kind === "block" &&
          ["for", "while", "do", "{"].includes(next) &&
          [undefined, ";", "{", "}"].includes(stream[index - 2]?.value)
        )
      ) {
        colon = "type";
        const end = types.end(index + 1);
        mark(index + 1, end);
        index = Math.max(index, end - 1);
      }
    } else if (value === "type" && NAME_TOKEN_PATTERN.test(next ?? "")) {
      let equals = index + 2;
      if (stream[equals]?.value === "<") equals = types.angles(equals);
      if (stream[equals]?.value === "=") {
        const end = types.end(equals + 1);
        mark(index, end);
        index = end - 1;
      }
    } else if (value === "as" || value === "satisfies") {
      if (previous !== undefined && previous !== "." && next !== ":") {
        const end = types.end(index + 1);
        mark(index + 1, end);
        index = Math.max(index, end - 1);
      }
    } else if (value === "<" && NAME_TOKEN_PATTERN.test(previous ?? "")) {
      const end = types.angles(index);
      if (end !== index && (stream[end]?.value === "(" || stream[end]?.value === "{")) {
        mark(index, end);
        index = end - 1;
      }
    }
  }
  return inside;
}

// Token indexes that sit inside a typescript type, where `=>` denotes a
// function type rather than a function: `interface` bodies, plus the type
// aliases and annotation positions found above.
function typescriptTypeIndexes(stream) {
  const inside = new Set();
  let region = null;
  let depth = 0;
  for (let index = 0; index < stream.length; index++) {
    const value = stream[index].value;
    if (
      region === null &&
      value === "interface" &&
      NAME_TOKEN_PATTERN.test(stream[index + 1]?.value ?? "")
    ) {
      region = { depth };
    }
    if (region !== null) inside.add(index);
    if (OPEN_BRACKETS.has(value)) depth++;
    else if (CLOSE_BRACKETS.has(value)) {
      depth--;
      const bodyClosed = value === "}" && depth === region?.depth;
      if (region !== null && (depth < region.depth || bodyClosed)) region = null;
    }
  }
  return addTypescriptAnnotationIndexes(stream, inside);
}

// `() => void` followed by one of these can only be a type annotation.
const AFTER_VOID_TYPE = new Set([undefined, ";", ",", ")", "|", "&", "=", ">", "]", "}", "{"]);

// Tokens after which a rust `|` opens a closure rather than an or-pattern.
const BEFORE_RUST_CLOSURE = new Set([
  undefined,
  "(",
  ",",
  "=",
  "{",
  "}",
  ";",
  "[",
  "=>",
  ":",
  "&",
  "&&",
  "||",
  "return",
  "move",
  "else",
]);

// Detect function scopes as token ranges (`startIndex`..`endIndex`, inclusive).
function functionScopeRanges(stream, source, dialect) {
  if (dialect === "python") return pythonScopes(stream, source);

  // Brace-based dialects (javascript, typescript, rust, shell).
  const script = dialect === "javascript" || dialect === "typescript";
  const typeIndexes = dialect === "typescript" ? typescriptTypeIndexes(stream) : new Set();
  const scopes = [];
  const opens = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const parenStack = [];
  let lastParenInfo = null;
  // `function` / `fn` / shell header waiting for its `{`.
  let pending = null;
  // Block-bodied arrow or closure waiting for its `{`.
  let pendingBlock = null;
  // Expression-bodied arrows that have not ended yet, innermost last.
  const arrows = [];
  let bar = null;

  const openScope = (header, depth) => {
    opens.push({ ...header, braceDepth: depth });
  };

  const closeScopeAt = (tokenIndex) => {
    for (let index = opens.length - 1; index >= 0; index--) {
      if (opens[index].braceDepth === braceDepth) {
        const { braceDepth: _depth, ...scope } = opens[index];
        scopes.push({ ...scope, endLine: stream[tokenIndex].line, endIndex: tokenIndex });
        opens.splice(index, 1);
        return;
      }
    }
  };

  const closeArrow = (endIndex) => {
    const arrow = arrows.pop();
    scopes.push({
      functionName: ANONYMOUS_FUNCTION_LABEL,
      startLine: arrow.startLine,
      endLine: stream[endIndex].endLine ?? stream[endIndex].line,
      startIndex: arrow.startIndex,
      endIndex,
    });
  };

  // Close every expression arrow that the token at `index` terminates.
  const endArrows = (index) => {
    const value = stream[index].value;
    while (arrows.length > 0) {
      const arrow = arrows.at(-1);
      const level = parenDepth + bracketDepth + braceDepth;
      if (CLOSE_BRACKETS.has(value) && level <= arrow.level) closeArrow(index - 1);
      else if ((value === ";" || value === ",") && level <= arrow.level) closeArrow(index);
      else if (level <= arrow.level && startsNewStatement(stream, index)) closeArrow(index - 1);
      else return;
    }
  };

  // Look back from a `{` for the nearest `)` closing a parameter list, skipping
  // return-type annotation tokens so `area(): number {` and `get value() {`
  // are recognised as method bodies. Returns -1 when no parameter list precedes
  // the brace.
  const paramCloseBeforeBrace = (index) => {
    // A typescript return type is read as a whole, whatever it contains.
    let typeStart = index;
    while (typeIndexes.has(typeStart - 1)) typeStart--;
    if (stream[typeStart - 1]?.value === ":" && stream[typeStart - 2]?.value === ")") {
      return typeStart - 2;
    }
    for (let cursor = index - 1; cursor >= 0; cursor--) {
      const value = stream[cursor].value;
      // Anything between `)` and `{` must be a `:` return-type annotation.
      if (value === ")") {
        return cursor === index - 1 || stream[cursor + 1].value === ":" ? cursor : -1;
      }
      if (value === ";" || value === "{" || value === "}" || value === "\n") return -1;
      if (
        value === ":" ||
        value === "?" ||
        value === "," ||
        value === ">" ||
        value === "<" ||
        value === "[" ||
        value === "]" ||
        value === "&" ||
        value === "|" ||
        value === "=>" ||
        value === "function"
      )
        continue;
      if (NAME_TOKEN_PATTERN.test(value) && !CONTROL_KEYWORDS.has(value)) continue;
      return -1;
    }
    return -1;
  };

  const header = (functionName, startIndex) => ({
    functionName,
    startLine: stream[startIndex].line,
    startIndex,
  });

  const namedHeader = (index) => {
    const token = stream[index];
    // `function* name` is a generator: the name follows the `*`.
    const nameToken = stream[stream[index + 1]?.value === "*" ? index + 2 : index + 1];
    const named =
      nameToken !== undefined && nameToken.line === token.line && nameToken.value !== "(";
    return header(named ? disclosedFunctionName(nameToken.value) : ANONYMOUS_FUNCTION_LABEL, index);
  };

  for (let index = 0; index < stream.length; index++) {
    const token = stream[index];
    const value = token.value;

    // Types declare no scopes. A token inside a type cannot end an arrow.
    const typed = typeIndexes.has(index);
    if (arrows.length > 0 && !(typed && typeIndexes.has(index - 1))) endArrows(index);
    if (typed) continue;

    // Shell `name() {` or `function name {`.
    if (dialect === "shell" && value === ")") {
      if (previousTokenValue(stream, index) === "(") {
        for (let cursor = index - 1; cursor >= 0; cursor--) {
          const candidate = stream[cursor].value;
          if (candidate === "(" || candidate === ")" || candidate === ";") continue;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
            pending = {
              functionName: disclosedFunctionName(candidate),
              startLine: token.line,
              startIndex: cursor,
            };
          }
          break;
        }
      }
      continue;
    }

    if (value === "(") {
      parenDepth++;
      parenStack.push({ previous: previousTokenValue(stream, index), openIndex: index });
      continue;
    }
    if (value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      lastParenInfo = parenStack.pop() ?? { previous: undefined, openIndex: index };
      continue;
    }
    if (value === "[") {
      bracketDepth++;
      continue;
    }
    if (value === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (value === "{") {
      braceDepth++;
      bar = null;
      // A `{` inside the parameter list is a pattern or default, not the body.
      if (pending !== null && !(parenDepth > pending.parenDepth)) {
        const { outer = null, parenDepth: _paren, bracketDepth: _bracket, ...head } = pending;
        openScope(head, braceDepth);
        pending = outer;
      } else if (pendingBlock !== null) {
        openScope(pendingBlock, braceDepth);
        pendingBlock = null;
      } else if (script) {
        const closeIndex = paramCloseBeforeBrace(index);
        if (
          closeIndex !== -1 &&
          lastParenInfo !== null &&
          lastParenInfo.previous !== undefined &&
          NAME_TOKEN_PATTERN.test(lastParenInfo.previous) &&
          !CONTROL_KEYWORDS.has(lastParenInfo.previous)
        ) {
          const startIndex = Math.max(0, lastParenInfo.openIndex - 1);
          openScope(header(disclosedFunctionName(lastParenInfo.previous), startIndex), braceDepth);
        }
      }
      continue;
    }
    if (value === "}") {
      closeScopeAt(index);
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (script) {
      if (value === "function") {
        // A function in a parameter default leaves the outer one waiting.
        const outer = pending !== null && parenDepth > pending.parenDepth ? pending : null;
        pending = { ...namedHeader(index), parenDepth, braceDepth, outer };
      } else if (value === "=>") {
        const next = stream[index + 1]?.value;
        if (dialect === "typescript" && next === "void") {
          if (AFTER_VOID_TYPE.has(stream[index + 2]?.value)) continue;
        }
        let typeStart = index;
        while (typeIndexes.has(typeStart - 1)) typeStart--;
        const afterParameters =
          previousTokenValue(stream, index) === ")" ||
          (typeStart < index &&
            stream[typeStart - 1]?.value === ":" &&
            stream[typeStart - 2]?.value === ")");
        const startIndex =
          afterParameters && lastParenInfo !== null
            ? lastParenInfo.openIndex
            : Math.max(0, index - 1);
        const arrow = header(ANONYMOUS_FUNCTION_LABEL, startIndex);
        if (next === "{") pendingBlock = arrow;
        else arrows.push({ ...arrow, level: parenDepth + bracketDepth + braceDepth });
      } else if (value === ";") {
        while (pending !== null && braceDepth <= pending.braceDepth) pending = pending.outer;
      }
      continue;
    }

    if (dialect === "rust") {
      // `fn(` is a function-pointer type; only `fn name` declares a function.
      if (value === "fn" && stream[index + 1]?.value !== "(") {
        pending = { ...namedHeader(index), parenDepth, bracketDepth };
      } else if (
        value === ";" &&
        pending !== null &&
        parenDepth === pending.parenDepth &&
        bracketDepth === pending.bracketDepth
      ) {
        // A bodiless trait or extern declaration.
        pending = null;
      } else if (value === "|") {
        if (bar !== null) {
          const next = stream[index + 1]?.value;
          if (next === "{" || next === "->") pendingBlock = bar;
          bar = null;
        } else if (BEFORE_RUST_CLOSURE.has(previousTokenValue(stream, index))) {
          bar = header(ANONYMOUS_FUNCTION_LABEL, index);
        }
      } else if (value === ";" || value === "=>") {
        bar = null;
      }
      continue;
    }

    if (dialect === "shell" && value === "function") {
      pending = namedHeader(index);
    }
  }

  while (arrows.length > 0) closeArrow(stream.length - 1);

  // Flush any scopes left open by truncated or malformed input, bounded by the
  // header line so an unclosed brace cannot swallow the rest of a file.
  for (const { braceDepth: _depth, ...open } of opens) {
    let endIndex = open.startIndex;
    while (endIndex + 1 < stream.length && stream[endIndex + 1].line <= open.startLine) endIndex++;
    scopes.push({ ...open, endLine: open.startLine, endIndex });
  }

  return scopes;
}

function compareScopes(left, right) {
  return (
    left.startLine - right.startLine ||
    left.endLine - right.endLine ||
    (left.functionName < right.functionName ? -1 : left.functionName > right.functionName ? 1 : 0)
  );
}

// Detect function scopes from a token stream. Returns
// `[{ functionName, startLine, endLine }]` sorted by `startLine`.
export function detectFunctionScopes(tokens, text, dialect) {
  const stream = Array.isArray(tokens) ? tokens : [];
  return functionScopeRanges(stream, String(text ?? ""), dialect)
    .toSorted(compareScopes)
    .map(({ functionName, startLine, endLine }) => ({ functionName, startLine, endLine }));
}

// Index of the smallest scope containing the token at `tokenIndex`, or -1.
function deepestScopeIndex(tokenIndex, scopes) {
  let best = -1;
  let bestSpan = Infinity;
  for (let index = 0; index < scopes.length; index++) {
    const scope = scopes[index];
    if (tokenIndex < scope.startIndex || tokenIndex > scope.endIndex) continue;
    const span = scope.endIndex - scope.startIndex;
    if (span < bestSpan) {
      best = index;
      bestSpan = span;
    }
  }
  return best;
}

// Python `match` and `case` are soft keywords: they branch only when they head
// a logical line that carries a block colon.
function pythonSoftKeywordIndexes(stream) {
  const found = new Set();
  const starts = pythonLogicalStarts(stream);
  for (let position = 0; position < starts.length; position++) {
    const start = starts[position];
    const word = stream[start].value;
    if (word !== "match" && word !== "case") continue;
    if (["=", ".", ":", ",", ")"].includes(stream[start + 1]?.value)) continue;
    const end = (starts[position + 1] ?? stream.length) - 1;
    let depth = 0;
    let colon = -1;
    for (let index = start + 1; index <= end; index++) {
      const value = stream[index].value;
      if (OPEN_BRACKETS.has(value)) depth++;
      else if (CLOSE_BRACKETS.has(value)) depth--;
      else if (value === ":" && depth === 0) colon = index;
    }
    if (word === "match" ? colon === end : colon !== -1) found.add(start);
  }
  return found;
}

// Predicate over token indexes that rejects words which spell a branch keyword
// but are not one: member names, python soft keywords used as identifiers, and
// the rust `for` of `impl X for Y` or `for<'a>`.
function branchKeywordFilter(stream, dialect) {
  const soft = dialect === "python" ? pythonSoftKeywordIndexes(stream) : null;
  const implFor = new Set();
  if (dialect === "rust") {
    let inImplHeader = false;
    for (let index = 0; index < stream.length; index++) {
      const value = stream[index].value;
      if (value === "impl") inImplHeader = true;
      else if (value === "{" || value === ";") inImplHeader = false;
      else if (value === "for" && (inImplHeader || stream[index + 1]?.value === "<")) {
        implFor.add(index);
      }
    }
  }
  return (index) => {
    const value = stream[index].value;
    const previous = previousTokenValue(stream, index);
    if (previous === "." || previous === "?.") return false;
    // `a?: number` marks an optional parameter or member.
    if (dialect === "typescript" && value === "?") {
      return !AFTER_OPTIONAL_MARK.has(stream[index + 1]?.value);
    }
    if (soft !== null && (value === "match" || value === "case")) return soft.has(index);
    return !implFor.has(index);
  };
}

/**
 * Count per-function branch complexity for one source text.
 *
 * @param {string} text - source content.
 * @param {string} dialect - one of `DIALECTS`.
 * @param {object[]} [tokens] - optional pre-tokenized stream from `tokenize`
 *   (used so the scanner counts the identical stream it tokenizes for branch
 *   points); when omitted the text is tokenized internally.
 * @returns {{ functions: object[] }} `{ functions }` where each function is
 *   `{ functionName, startLine, endLine, complexity }` sorted by `startLine`.
 *   Complexity is a disclosed lexical count of branch-keyword tokens plus
 *   boolean operators inside the function scope, with no base value of 1.
 */
export function countFunctionComplexity(text, dialect, tokens = null) {
  const stream = Array.isArray(tokens) ? tokens : tokenize(String(text ?? ""), dialect).tokens;
  const scopes = functionScopeRanges(stream, String(text ?? ""), dialect).toSorted(compareScopes);
  const branch = DIALECT_BRANCH_KEYWORDS[dialect] ?? {};
  const branchWords = new Set(Object.values(branch).flat());
  const booleanWords = new Set(DIALECT_BOOLEAN_OPERATORS[dialect] ?? []);
  const isKeyword = branchKeywordFilter(stream, dialect);
  const counts = Array.from({ length: scopes.length }, () => 0);
  for (let index = 0; index < stream.length; index++) {
    const value = stream[index].value;
    if (!booleanWords.has(value) && !(branchWords.has(value) && isKeyword(index))) continue;
    const scopeIndex = deepestScopeIndex(index, scopes);
    if (scopeIndex !== -1) counts[scopeIndex]++;
  }
  const functions = scopes.map((scope, index) => ({
    functionName: scope.functionName,
    startLine: scope.startLine,
    endLine: scope.endLine,
    complexity: counts[index],
  }));
  return { functions };
}

const IDENT = Object.freeze({
  python: { start: /[A-Za-z_]/, cont: /[A-Za-z0-9_\u0080-\uFFFF]/ },
  javascript: { start: /[A-Za-z_$]/, cont: /[A-Za-z0-9_$\u0080-\uFFFF]/ },
  typescript: { start: /[A-Za-z_$]/, cont: /[A-Za-z0-9_$\u0080-\uFFFF]/ },
  rust: { start: /[A-Za-z_]/, cont: /[A-Za-z0-9_\u0080-\uFFFF]/ },
  shell: { start: /[A-Za-z_]/, cont: /[A-Za-z0-9_\u0080-\uFFFF]/ },
});

const OPERATORS = Object.freeze({
  javascript: Object.freeze([
    ">>>=",
    "===",
    "!==",
    "**=",
    "&&=",
    "||=",
    "??=",
    ">>>",
    "<<=",
    ">>=",
    "=>",
    "==",
    "!=",
    "<=",
    ">=",
    "&&",
    "||",
    "??",
    "?.",
    "++",
    "--",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "**",
    "<<",
    ">>",
    "&=",
    "|=",
    "^=",
    "...",
  ]),
  typescript: Object.freeze([
    ">>>=",
    "===",
    "!==",
    "**=",
    "&&=",
    "||=",
    "??=",
    ">>>",
    "<<=",
    ">>=",
    "=>",
    "==",
    "!=",
    "<=",
    ">=",
    "&&",
    "||",
    "??",
    "?.",
    "++",
    "--",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "**",
    "<<",
    ">>",
    "&=",
    "|=",
    "^=",
    "...",
  ]),
  python: Object.freeze([
    "**=",
    "//=",
    "==",
    "!=",
    "<=",
    ">=",
    "->",
    ":=",
    "<<",
    ">>",
    "**",
    "//",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "&=",
    "|=",
    "^=",
    "@=",
    "...",
  ]),
  rust: Object.freeze([
    "...",
    "..=",
    "::",
    "=>",
    "->",
    "<-",
    "==",
    "!=",
    "<=",
    ">=",
    "&&",
    "||",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "<<",
    ">>",
    "&=",
    "|=",
    "^=",
    "**",
    "..",
  ]),
  shell: Object.freeze([
    ";;&",
    "<<-",
    "<<<",
    ";;",
    ";&",
    "==",
    "!=",
    "<=",
    ">=",
    "&&",
    "||",
    ">>",
    "<<",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "|=",
    "&=",
    "|&",
  ]),
});

const SHELL_COMMENT_PRECEDERS = new Set([";", "|", "&", "(", ")", "{", "}", "<", ">", " "]);

const REGEX_PREV_ALLOWED = new Set([
  undefined,
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "&",
  "|",
  "?",
  "+",
  "-",
  "*",
  "%",
  "^",
  "~",
  "&&",
  "||",
  "??",
  "=>",
  "==",
  "!=",
  "===",
  "!==",
  "&&=",
  "||=",
  "??=",
  "return",
  "case",
  "in",
  "of",
  "typeof",
  "instanceof",
  "void",
  "delete",
  "new",
  "await",
  "yield",
  "throw",
  "else",
  "do",
]);

// A JSX element can start where a regex literal can, and after these.
const BEFORE_JSX = new Set([...REGEX_PREV_ALLOWED, "}", "default"]);
const JSX_OPENING = /<(?:>|([A-Za-z_$][A-Za-z0-9_$.:-]*)(?=[\s/>{<]))/y;
const JSX_CLOSING = /<\/\s*(?:([A-Za-z_$][A-Za-z0-9_$.:-]*)\s*)?>/g;
const JSX_TEXT_END = /[<{]/g;

// Words after which a javascript quote still opens a string (`return'x'`).
const BEFORE_QUOTE_WORDS = new Set(
  "return case typeof instanceof in of void delete new await yield throw else do from import export default as extends".split(
    " ",
  ),
);
const SHELL_ESCAPABLE = new Set(["'", '"', "\\", "$", "`", "<", "#", "(", ")", "{", "}"]);
// A `#` after one of these starts a comment inside a `$( )` substitution.
const SHELL_COMMENT_STARTERS = new Set([" ", "\t", "\n", ";", "&", "|", "("]);
// The operators of `${name...}` whose word honours single quotes even inside
// double quotes (pattern removal, replacement and case modification).
const SHELL_PATTERN_EXPANSION =
  /[!#]?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*])(?:\[[^\]\n]{0,128}\])?[/#%^,]/y;
// `case` followed by the word it matches, not `case)` or a longer name.
const SHELL_CASE_HEAD = /case(?=[ \t]+[^\s|)]|[ \t]*\\\n)/y;
// Reserved words that are followed by another command.
const SHELL_COMMAND_PREFIXES = new Set([
  "then",
  "do",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "time",
]);
// `r"`, `r#"`, `br"`, `cr#"` and friends.
const RUST_RAW_PREFIX = /(?:b|c)?r(#*)"/y;
// Longest rust char escape body is `\u{10FFFF}`.
const MAX_RUST_CHAR_ESCAPE = 12;

const MAX_REGEX_LOOKAHEAD = 1024;
const MAX_IDENTIFIER_LENGTH = 128;
const STRING_TOKEN = "STR";
const NUMBER_TOKEN = "NUM";

/**
 * Map a repository-relative path to a supported dialect.
 * @param {string} path
 * @returns {string|null} dialect id or null when unsupported.
 */
export function dialectForPath(path) {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : "";
  for (const [dialect, extensions] of Object.entries(DIALECT_EXTENSIONS)) {
    if (extensions.includes(ext)) return dialect;
  }
  return null;
}

function basenameOf(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? path : path.slice(index + 1);
}

/**
 * Count branch-keyword tokens per branch category for a token stream.
 * The counts are lexical approximations and are disclosed as such.
 * @param {object[]} tokens - tokens from `tokenize`.
 * @param {string} dialect
 * @returns {object} `{ if, else, switch, case, match, ternary, loop, guard }`
 *   with bounded non-negative integer counts.
 */
export function countBranchPoints(tokens, dialect) {
  const keywords = DIALECT_BRANCH_KEYWORDS[dialect] ?? {};
  const counts = Object.fromEntries(BRANCH_CATEGORIES.map((category) => [category, 0]));
  const isKeyword = branchKeywordFilter(tokens, dialect);
  for (let index = 0; index < tokens.length; index++) {
    for (const [category, words] of Object.entries(keywords)) {
      if (words.includes(tokens[index].value) && isKeyword(index)) counts[category]++;
    }
  }
  return counts;
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v";
}

/**
 * Tokenize source text for one supported dialect.
 *
 * @param {string} text - source content.
 * @param {string} dialect - one of `DIALECTS`.
 * @returns {object} `{ tokens, truncated, dialect }` where `tokens` is a
 *   bounded array of `{ value, line }` records (`line` is the first line of the
 *   token; multi-line literals also carry `endLine`) and `truncated` is true
 *   when emission stopped at `MAX_TOKENS_PER_FILE`.
 */
export function tokenize(text, dialect) {
  const source = String(text ?? "");
  const config = IDENT[dialect];
  const operators = OPERATORS[dialect] ?? [];
  const tokens = [];
  let truncated = false;
  let i = 0;
  let line = 1;
  let lastPunct = undefined;
  let prevToken = undefined;
  const parens = [];
  // Shell heredocs announced on the current line; their bodies start after it.
  const heredocs = [];
  // Open JSX tags, child lists and `{ }` expressions, innermost last.
  const jsx = [];
  const script = dialect === "javascript" || dialect === "typescript";
  const n = source.length;

  const push = (value, endLine = line) => {
    if (tokens.length >= MAX_TOKENS_PER_FILE) {
      truncated = true;
      return false;
    }
    tokens.push(endLine === line ? { value, line } : { value, line, endLine });
    prevToken = value;
    lastPunct = value === "" ? lastPunct : value.slice(-1);
    return true;
  };

  // The single place newlines inside a consumed region are counted; the region
  // scanners below only locate its end.
  const countNewlines = (start, end) => {
    for (let index = start; index < end; index++) {
      if (source[index] === "\n") line++;
    }
  };

  // Emit one token covering `source[i, end)` and advance past it.
  const emit = (value, end) => {
    let endLine = line;
    for (let index = i; index < end - 1; index++) {
      if (source[index] === "\n") endLine++;
    }
    if (!push(value, endLine)) {
      i = n;
      return;
    }
    countNewlines(i, end);
    i = end;
    // `trackJsx` reads the character after the token.
    if (jsx.length > 0) trackJsx(value);
  };

  const skipLineComment = () => {
    while (i < n && source[i] !== "\n") i++;
  };

  // Per quote character, the offset before which a failed single-line scan has
  // already proved no closer exists, so escaped quotes are not rescanned.
  const unclosedBefore = new Map();

  // Returns the index after the closing quote. With `singleLine`, returns null
  // when an unescaped newline or the end of input comes first.
  const scanString = (quote, raw, start, singleLine = false) => {
    if (singleLine && start < (unclosedBefore.get(quote) ?? 0)) return null;
    let j = start + 1;
    while (j < n) {
      if (!raw && source[j] === "\\" && j + 1 < n) {
        j += source.startsWith("\r\n", j + 1) ? 3 : 2;
        continue;
      }
      if (source[j] === quote) return j + 1;
      if (singleLine && source[j] === "\n") break;
      j++;
    }
    if (!singleLine) return n;
    unclosedBefore.set(quote, j);
    return null;
  };

  const scanTripleString = (quote, start) => {
    let j = start + 3;
    while (j < n) {
      if (source.startsWith(quote + quote + quote, j)) return j + 3;
      j += source[j] === "\\" ? 2 : 1;
    }
    return n;
  };

  const scanRawString = (open, hashes) => {
    const close = '"' + "#".repeat(hashes);
    const found = source.indexOf(close, open + 1);
    return found === -1 ? n : found + close.length;
  };

  const scanTemplate = () => {
    let j = i + 1;
    while (j < n) {
      if (source[j] === "`") return j + 1;
      j += source[j] === "\\" ? 2 : 1;
    }
    return n;
  };

  const scanBlockComment = (nested) => {
    let depth = 1;
    let j = i + 2;
    while (j < n) {
      if (nested && source.startsWith("/*", j)) {
        depth++;
        j += 2;
        continue;
      }
      if (source.startsWith("*/", j)) {
        depth--;
        j += 2;
        if (depth === 0) return j;
        continue;
      }
      j++;
    }
    return n;
  };

  const braceFrame = (open, quoted) => {
    SHELL_PATTERN_EXPANSION.lastIndex = open;
    return { kind: "brace", quoted, pattern: quoted && SHELL_PATTERN_EXPANSION.test(source) };
  };

  // Returns the index after the shell double quote or `${` that opens at
  // `start`, or -1 when it is never closed. Nested `$( )`, `${ }`, backticks,
  // quotes and heredocs are tracked on an explicit stack.
  const scanShellNested = (start) => {
    const frames = [source[start] === '"' ? { kind: "dq" } : braceFrame(start + 2, false)];
    let j = start + (source[start] === '"' ? 1 : 2);
    while (j < n) {
      const c = source[j];
      const frame = frames.at(-1);
      const next = source[j + 1];
      if (c === "\\") {
        // A line continuation keeps the command position; an escape ends it.
        if (next !== "\n") frame.command = false;
        j += 2;
        continue;
      }
      // Whether a word starting here would be read as a command: `case` and
      // `esac` are keywords only there.
      const command = frame.command;
      if (c !== " " && c !== "\t") frame.command = false;
      if (frame.kind === "backtick") {
        if (c === "`") frames.pop();
      } else if (c === "`") {
        frames.push({ kind: "backtick" });
      } else if (c === "$" && next === "(") {
        const arithmetic = source[j + 2] === "(";
        frame.command = false;
        frames.push({ kind: "paren", depth: 0, cases: 0, command: true, heredocs: [], arithmetic });
        j += 2;
        continue;
      } else if (c === "$" && next === "{") {
        const quoted = frame.kind === "dq" || frame.quoted === true;
        frames.push(braceFrame(j + 2, quoted));
        j += 2;
        continue;
      } else if (c === '"') {
        if (frame.kind === "dq") frames.pop();
        else frames.push({ kind: "dq" });
      } else if (frame.kind === "dq") {
        // Everything else is literal between double quotes.
      } else if (c === "'" && (frame.kind === "paren" || !frame.quoted || frame.pattern)) {
        let close = j + 1;
        const escapes = source[j - 1] === "$";
        while (close < n && source[close] !== "'") {
          close += escapes && source[close] === "\\" ? 2 : 1;
        }
        if (close >= n) return -1;
        j = close;
      } else if (frame.kind === "brace") {
        if (c === "}") frames.pop();
      } else if (c === "(") {
        frame.depth++;
        frame.command = source[j - 1] !== "="; // not an array literal
      } else if (c === ")") {
        // After a case pattern or the `()` of a function definition.
        frame.command = frame.cases > 0 || source[j - 1] === "(";
        if (frame.depth > 0) frame.depth--;
        // Otherwise it may end a `case` pattern rather than the substitution.
        else if (frame.cases === 0) frames.pop();
      } else if (c === ";" || c === "{" || c === "!") {
        frame.command = c !== "!" || command;
      } else if (c === "|" || c === "&") {
        frame.command = source[j - 1] !== ">" && source[j - 1] !== "<";
      } else if (c === "#" && SHELL_COMMENT_STARTERS.has(source[j - 1])) {
        while (j < n && source[j] !== "\n") j++;
        continue;
      } else if (c === "\n") {
        frame.command = true;
        if (frame.heredocs.length > 0) {
          j = heredocBodiesEnd(j + 1, frame.heredocs);
          continue;
        }
      } else if (c === "<" && next === "<" && !frame.arithmetic && source[j + 2] !== "<") {
        const info = heredocAt(j);
        if (info !== null) {
          frame.heredocs.push(info);
          j = info.end;
          continue;
        }
        j++;
      } else if (/[A-Za-z_]/.test(c)) {
        let k = j + 1;
        while (k < n && /[A-Za-z0-9_]/.test(source[k])) k++;
        const word = source.slice(j, k);
        SHELL_CASE_HEAD.lastIndex = j;
        if (command && !frame.arithmetic && SHELL_CASE_HEAD.test(source)) frame.cases++;
        else if (word === "esac" && frame.cases > 0) {
          // `case x in esac` has no patterns.
          if (command || /\bin[ \t]+$/.test(source.slice(Math.max(0, j - 8), j))) frame.cases--;
        }
        frame.command = command && SHELL_COMMAND_PREFIXES.has(word);
        j = k;
        continue;
      }
      j++;
      if (frames.length === 0) return j;
    }
    return -1;
  };

  // Emits one literal for the shell construct at `i`. An unterminated one runs
  // to the end of the file and is reported as truncated.
  const emitShellLiteral = (end) => {
    if (end === -1 || end > n) truncated = true;
    emit(STRING_TOKEN, end === -1 || end > n ? n : end);
  };

  // A javascript quote that cannot open a string literal: it follows a word
  // that is not a keyword (JSX text such as `Don't`).
  const isTextQuote = () =>
    i > 0 && config.cont.test(source[i - 1]) && !BEFORE_QUOTE_WORDS.has(prevToken);

  // Offset after the bodies of the heredocs announced on the previous line.
  const heredocBodiesEnd = (start, pending) => {
    let offset = start;
    while (pending.length > 0 && offset < n) {
      const { delimiter, dash } = pending[0];
      const nl = source.indexOf("\n", offset);
      let content = source.slice(offset, nl === -1 ? n : nl);
      if (content.endsWith("\r")) content = content.slice(0, -1);
      if (dash) content = content.replace(/^\t+/, "");
      if (content.trimEnd() === delimiter) pending.shift();
      offset = nl === -1 ? n : nl + 1;
    }
    return offset;
  };

  // Offset of the last line matching each candidate heredoc terminator, built
  // once on first use. A `<<` with no terminator line below it is a shift.
  let terminators = null;
  const hasTerminator = (delimiter, dash, after) => {
    if (terminators === null) {
      terminators = [new Map(), new Map()];
      let offset = 0;
      for (const content of source.split("\n")) {
        terminators[0].set(content.trimEnd(), offset);
        terminators[1].set(content.replace(/^\t+/, "").trimEnd(), offset);
        offset += content.length + 1;
      }
    }
    return (terminators[dash ? 1 : 0].get(delimiter) ?? -1) > after;
  };

  const readHeredocDelimiter = (start, dash) => {
    let j = start + 2 + (dash ? 1 : 0);
    while (j < n && (source[j] === " " || source[j] === "\t")) j++;
    if (j >= n) return null;
    if (source[j] === "'" || source[j] === '"') {
      const close = source.indexOf(source[j], j + 1);
      if (close === -1) return null;
      return { delimiter: source.slice(j + 1, close), dash, end: close + 1 };
    }
    if (source[j] === "\\") j++;
    let k = j;
    while (k < n && /[A-Za-z0-9_.-]/.test(source[k])) k++;
    if (k === j) return null;
    return { delimiter: source.slice(j, k), dash, end: k };
  };

  // The heredoc opened by the `<<` at `start`, or null when it is not one.
  const heredocAt = (start) => {
    const info = readHeredocDelimiter(start, source[start + 2] === "-");
    if (info === null || info.delimiter.length === 0) return null;
    return hasTerminator(info.delimiter, info.dash, start) ? info : null;
  };

  const trackJsx = (value) => {
    const frame = jsx.at(-1);
    if (frame === undefined) return;
    if (frame.kind === "children") {
      if (value === "<") {
        // `source[i]` follows the `<`, so a `/` there starts a closing tag.
        jsx.push({ kind: "tag", closing: source[i] === "/", angles: 0, selfClosing: false });
        trackJsx(value);
      } else if (value === "{") {
        jsx.push({ kind: "expression", depth: 0 });
      }
    } else if (frame.kind === "tag") {
      if (value === "{") jsx.push({ kind: "expression", depth: 0 });
      else if (value === "<") frame.angles++;
      else if (value === "/" && source[i] === ">") frame.selfClosing = true;
      else if (value === ">") {
        frame.angles--;
        if (frame.angles > 0) return;
        jsx.pop();
        if (frame.closing) jsx.pop();
        else if (!frame.selfClosing) jsx.push({ kind: "children" });
      }
    } else if (frame.kind === "expression") {
      if (value === "{") frame.depth++;
      else if (value === "}") {
        if (frame.depth === 0) jsx.pop();
        else frame.depth--;
      }
    }
  };

  // Offset of the last closing tag per element name, built on first use. An
  // element with no closing tag below it is a cast or a type parameter list.
  let closingTags = null;
  const opensElement = () => {
    JSX_OPENING.lastIndex = i;
    const match = JSX_OPENING.exec(source);
    if (match === null) return false;
    if (closingTags === null) {
      closingTags = new Map();
      for (const found of source.matchAll(JSX_CLOSING)) {
        closingTags.set(found[1] ?? "", found.index);
      }
    }
    return (closingTags.get(match[1] ?? "") ?? -1) > i;
  };

  // Consumes JSX child text up to the next `<` or `{` as one literal, so that
  // its quotes, backticks, comment openers and words are never read as code.
  const scanJsxText = () => {
    JSX_TEXT_END.lastIndex = i;
    const found = JSX_TEXT_END.exec(source);
    if (found === null) {
      // Not an element after all: fall back to reading code.
      jsx.length = 0;
      return false;
    }
    let from = i;
    let to = found.index;
    while (from < to && /\s/.test(source[from])) from++;
    while (to > from && /\s/.test(source[to - 1])) to--;
    countNewlines(i, from);
    i = from;
    if (to > from) emit(STRING_TOKEN, to);
    countNewlines(i, found.index);
    i = Math.max(i, found.index);
    return true;
  };

  const tryRegexLiteral = () => {
    let j = i + 1;
    let inClass = false;
    while (j < n && j - i < MAX_REGEX_LOOKAHEAD) {
      const c = source[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === "\n") return null;
      if (inClass) {
        if (c === "]") inClass = false;
      } else if (c === "[") {
        inClass = true;
      } else if (c === "/") {
        let k = j + 1;
        while (k < n && /[A-Za-z]/.test(source[k])) k++;
        return k;
      }
      j++;
    }
    return null;
  };

  const numberEnd = () => {
    let j = i;
    let hex = false;
    if (source[j] === "0" && (source[j + 1] === "x" || source[j + 1] === "X")) {
      hex = true;
      j += 2;
    } else if (
      source[j] === "0" &&
      (source[j + 1] === "b" ||
        source[j + 1] === "B" ||
        source[j + 1] === "o" ||
        source[j + 1] === "O")
    ) {
      j += 2;
    }
    while (j < n && (hex ? /[0-9a-fA-F_]/.test(source[j]) : /[0-9_]/.test(source[j]))) j++;
    if (!hex && j < n && source[j] === "." && /[0-9]/.test(source[j + 1] ?? "")) {
      j++;
      while (j < n && /[0-9_]/.test(source[j])) j++;
    }
    if (j < n && (source[j] === "e" || source[j] === "E") && /[0-9+-]/.test(source[j + 1] ?? "")) {
      j++;
      if (source[j] === "+" || source[j] === "-") j++;
      while (j < n && /[0-9]/.test(source[j])) j++;
    }
    if (dialect === "rust") {
      while (j < n && /[a-zA-Z]/.test(source[j])) j++;
    }
    return j;
  };

  while (i < n) {
    const ch = source[i];

    if (jsx.at(-1)?.kind === "children") {
      if (ch === "<" || ch === "{") {
        emit(ch, i + 1);
        continue;
      }
      if (scanJsxText()) continue;
    }

    if (ch === "\n") {
      line++;
      i++;
      lastPunct = undefined;
      // A backslash joins the next line to the one that announced a heredoc.
      if (heredocs.length > 0 && source[i - 2] !== "\\") {
        const end = heredocBodiesEnd(i, heredocs);
        countNewlines(i, end);
        i = end;
      }
      continue;
    }
    if (isWhitespace(ch)) {
      lastPunct = " ";
      i++;
      continue;
    }

    // A tag ends at its own `>`, never at a `>=` or `>>` that runs into the text.
    if (ch === ">" && jsx.at(-1)?.kind === "tag") {
      emit(">", i + 1);
      continue;
    }

    // Comments ---------------------------------------------------------
    if (dialect === "python" && ch === "#") {
      skipLineComment();
      continue;
    }
    if (dialect === "shell" && ch === "#") {
      if (lastPunct === undefined || SHELL_COMMENT_PRECEDERS.has(lastPunct)) {
        skipLineComment();
        continue;
      }
    }
    if (
      (dialect === "javascript" || dialect === "typescript" || dialect === "rust") &&
      ch === "/" &&
      source[i + 1] === "/"
    ) {
      skipLineComment();
      continue;
    }
    if (
      (dialect === "javascript" || dialect === "typescript" || dialect === "rust") &&
      ch === "/" &&
      source[i + 1] === "*"
    ) {
      const end = scanBlockComment(dialect === "rust");
      countNewlines(i, end);
      i = end;
      continue;
    }

    // Rust char literals and lifetimes ---------------------------------
    if (dialect === "rust" && ch === "'") {
      // `'x'` is one code point or one escape; anything else is a lifetime.
      let close = -1;
      if (source[i + 1] === "\\") {
        const found = source.indexOf("'", i + 3);
        if (found !== -1 && found - i <= MAX_RUST_CHAR_ESCAPE) close = found;
      } else if (i + 1 < n && source[i + 1] !== "\n") {
        const after = i + 1 + String.fromCodePoint(source.codePointAt(i + 1)).length;
        if (source[after] === "'") close = after;
      }
      if (close !== -1) emit(STRING_TOKEN, close + 1);
      else emit("'", i + 1);
      continue;
    }

    // Python string prefixes -------------------------------------------
    if (dialect === "python" && /[rRbBfFuU]/.test(ch)) {
      let j = i;
      while (j < n && /[rRbBfFuU]/.test(source[j])) j++;
      const prefixed = j - i <= 2 && (source[j] === "'" || source[j] === '"');
      if (prefixed) {
        // Even in a raw literal a backslash-quote does not close the string.
        const triple = source.startsWith("'''", j) || source.startsWith('"""', j);
        emit(
          STRING_TOKEN,
          triple ? scanTripleString(source[j], j) : scanString(source[j], false, j),
        );
        continue;
      }
    }

    // Rust raw strings -------------------------------------------------
    if (dialect === "rust" && (ch === "r" || ch === "b" || ch === "c")) {
      RUST_RAW_PREFIX.lastIndex = i;
      const raw = RUST_RAW_PREFIX.exec(source);
      if (raw !== null) {
        emit(STRING_TOKEN, scanRawString(i + raw[0].length - 1, raw[1].length));
        continue;
      }
    }

    // Strings ----------------------------------------------------------
    if (dialect === "shell" && ch === '"') {
      emitShellLiteral(scanShellNested(i));
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (dialect === "python" && (source.startsWith("'''", i) || source.startsWith('"""', i))) {
        emit(STRING_TOKEN, scanTripleString(ch, i));
      } else if (
        (dialect === "javascript" || dialect === "typescript") &&
        // Only a JSX attribute value (after `=`) may span lines.
        prevToken !== "="
      ) {
        const end = isTextQuote() ? null : scanString(ch, false, i, true);
        if (end === null) emit(ch, i + 1);
        else emit(STRING_TOKEN, end);
      } else {
        // Shell single quotes take no escapes, except in `$'...'`.
        const raw = dialect === "shell" && ch === "'" && source[i - 1] !== "$";
        if (dialect === "shell") {
          const end = scanString(ch, raw, i, false);
          if (source[end - 1] !== ch || end === i + 1) truncated = true;
          emit(STRING_TOKEN, end);
        } else {
          emit(STRING_TOKEN, scanString(ch, raw, i));
        }
      }
      continue;
    }
    if ((dialect === "javascript" || dialect === "typescript") && ch === "`") {
      emit(STRING_TOKEN, scanTemplate());
      continue;
    }

    // Shell regions and expansions -------------------------------------
    if (dialect === "shell" && ch === "\\" && SHELL_ESCAPABLE.has(source[i + 1])) {
      emit(source.slice(i, i + 2), i + 2);
      continue;
    }
    if (dialect === "shell" && ch === "$") {
      if (source[i + 1] === "{") emitShellLiteral(scanShellNested(i));
      else emit("$", i + 1);
      continue;
    }
    if (dialect === "shell" && ch === "`") {
      emit("`", i + 1);
      continue;
    }
    if (dialect === "shell" && (ch === "(" || ch === ")")) {
      // Track `((` arithmetic, where `<<` is a shift rather than a heredoc.
      if (ch === ")") parens.pop();
      else parens.push(source[i + 1] === "(" || parens.at(-1) === true);
      emit(ch, i + 1);
      continue;
    }
    if (dialect === "shell" && ch === "<" && parens.at(-1) !== true) {
      const announces =
        source.startsWith("<<-", i) ||
        (source.startsWith("<<", i) &&
          source[i + 2] !== "<" &&
          source[i - 1] !== "<" &&
          source[i + 2] !== "=" &&
          source[i + 2] !== "(");
      const info = announces ? heredocAt(i) : null;
      if (info !== null) {
        heredocs.push(info);
        i = info.end;
        continue;
      }
    }

    // JSX --------------------------------------------------------------
    if (script && ch === "<" && BEFORE_JSX.has(prevToken) && opensElement()) {
      jsx.push({ kind: "tag", closing: false, angles: 0, selfClosing: false });
      emit("<", i + 1);
      continue;
    }

    // Numbers ----------------------------------------------------------
    if (
      /[0-9]/.test(ch) ||
      (dialect === "python" && ch === "." && /[0-9]/.test(source[i + 1] ?? "")) ||
      (dialect === "shell" && ch === "." && /[0-9]/.test(source[i + 1] ?? ""))
    ) {
      emit(NUMBER_TOKEN, numberEnd());
      continue;
    }

    // Identifiers and keywords -----------------------------------------
    if (config.start.test(ch)) {
      let j = i + 1;
      while (j < n && config.cont.test(source[j])) j++;
      const word = source.slice(i, j);
      const bounded =
        word.length > MAX_IDENTIFIER_LENGTH ? word.slice(0, MAX_IDENTIFIER_LENGTH) : word;
      if (push(bounded)) i = j;
      else i = n;
      continue;
    }

    // Regex literals (javascript/typescript) ---------------------------
    if (
      (dialect === "javascript" || dialect === "typescript") &&
      ch === "/" &&
      REGEX_PREV_ALLOWED.has(prevToken)
    ) {
      const end = tryRegexLiteral();
      if (end !== null) {
        i = end;
        continue;
      }
    }

    // Operators (multi-char first) -------------------------------------
    let matched = null;
    for (const operator of operators) {
      if (source.startsWith(operator, i)) {
        matched = operator;
        break;
      }
    }
    if (matched !== null) {
      emit(matched, i + matched.length);
      continue;
    }

    // Fallback single-character token ----------------------------------
    emit(ch, i + 1);
  }

  return { tokens, truncated, dialect };
}

/**
 * Convenience alias retaining the scanner-facing name.
 */
export function tokenizeText(text, dialect) {
  return tokenize(text, dialect);
}

export function sourceBasename(path) {
  return basenameOf(path);
}
