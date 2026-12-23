// Regression tests for the maintainability tokenizer (G2-02, G2-09, G2-10,
// G2-11, G2-12, G2-20, G2-21).

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  countBranchPoints,
  countFunctionComplexity,
  tokenize,
} from "../lib/scan/deep/maintainability/tokenizer.mjs";

const functionsOf = (source, dialect) =>
  countFunctionComplexity(source, dialect).functions.map((entry) => [
    entry.functionName,
    entry.startLine,
    entry.endLine,
    entry.complexity,
  ]);

const lastLine = (source, dialect) => tokenize(source, dialect).tokens.at(-1).line;

test("G2-02: prefixed python strings do not invert string state", () => {
  for (const prefix of ["f", "r", "b", "u", "rb", "F"]) {
    const source = `def greet(name):\n    if name:\n        return ${prefix}"hello {name}"\n    return ""\n\n\ndef other(x):\n    for i in x:\n        pass\n    return "z"\n`;
    assert.deepEqual(
      functionsOf(source, "python"),
      [
        ["greet", 1, 4, 1],
        ["other", 7, 10, 1],
      ],
      prefix,
    );
  }
  const escaped = 'def f(x):\n    a = r"q\\"" \n    b = f"""t\n"""\n    if x:\n        pass\n';
  assert.deepEqual(functionsOf(escaped, "python"), [["f", 1, 6, 1]]);
});

test("G2-02: rust raw strings without hashes do not invert string state", () => {
  for (const literal of ['r"abc\\"', 'br"abc\\"', 'r#"a"b"#']) {
    const source = `fn a() {\n    let p = ${literal};\n    if p.len() > 0 { }\n}\nfn b(x: u8) {\n    if x > 0 { }\n}\n`;
    assert.deepEqual(
      functionsOf(source, "rust"),
      [
        ["a", 1, 4, 1],
        ["b", 5, 7, 1],
      ],
      literal,
    );
  }
});

const SHELL_F = "f() {\n  if true; then :; fi\n}\n";

test("G2-09: ordinary shell constructs do not swallow the rest of the file", () => {
  const cases = [
    ['d=$(date)\ncat <<EOF\nif for while case "it\nEOF\n', 5],
    ["x='C:\\'\n", 2],
    ["echo don\\'t\n", 2],
    ["let x=1<<4\n", 2],
    ["cat <<\\EOF\nit's if\nEOF\n", 4],
    ['v=$(cat <<EOF\nif "it\nEOF\n)\n', 5],
  ];
  for (const [prefix, start] of cases) {
    assert.deepEqual(functionsOf(prefix + SHELL_F, "shell"), [["f", start, start + 2, 1]], prefix);
  }
  // Arithmetic shifts are not heredocs, even when a matching line exists.
  assert.deepEqual(functionsOf(`(( a = 1<<b ))\n${SHELL_F}echo\nb\n`, "shell"), [["f", 2, 4, 1]]);
});

test("G2-10: a JSX apostrophe does not swallow the rest of the file", () => {
  const source =
    "function A() {\n  return <p>Don't panic</p>;\n}\nfunction b(x) {\n  if (x) return 1;\n}\n";
  assert.deepEqual(functionsOf(source, "javascript"), [
    ["A", 1, 3, 0],
    ["b", 4, 6, 1],
  ]);
  const twice =
    "function A() {\n  return <p>\n    can't won't {x && y}\n  </p>;\n}\nfunction b(x) {\n  if (x) return 1;\n}\n";
  assert.deepEqual(functionsOf(twice, "typescript"), [
    ["A", 1, 5, 1],
    ["b", 6, 8, 1],
  ]);
  // Real strings, including keyword-adjacent and multi-line JSX attributes, stay opaque.
  for (const literal of ["return'if'", 'x = <p title="if\n if">t</p>', "x = 'a\\\nif'"]) {
    const { tokens } = tokenize(literal, "javascript");
    assert.equal(countBranchPoints(tokens, "javascript").if, 0, literal);
  }
});

test("G2-11: multi-line strings, templates and ${} count each newline once", () => {
  const docstring = '"""a\nb\nc\nd\n"""\ndef f(x):\n    if x:\n        return 1\n    return 0\n';
  assert.deepEqual(functionsOf(docstring, "python"), [["f", 6, 9, 1]]);
  assert.equal(lastLine(docstring, "python"), 9);
  const template = "const s = `\n1\n2\n3\n`;\nfunction f(a) {\n  if (a) return 1;\n}\n";
  assert.deepEqual(functionsOf(template, "javascript"), [["f", 6, 8, 1]]);
  assert.equal(lastLine(template, "javascript"), 8);
  assert.equal(lastLine('x="a\nb\nc"\necho ${y:-\n\n}\nz\n', "shell"), 7);
  assert.equal(lastLine('let s = "a\nb";\nfoo();\n', "rust"), 3);
  const multiline = tokenize('x = f"""a\nb"""\ny\n', "python").tokens;
  assert.deepEqual(
    multiline.map((token) => token.line),
    [1, 1, 1, 3],
    "a multi-line literal is attributed to its first line",
  );
});

test("G2-12: a black-style signature does not close the python scope early", () => {
  const source =
    "def f(\n    a,\n    b,\n):\n    if a:\n        pass\n    for x in b:\n        pass\n";
  assert.deepEqual(functionsOf(source, "python"), [["f", 1, 8, 2]]);
  const method =
    'class C:\n    def f(\n        self,\n    ) -> int:\n        x = """\ncolumn zero\n"""\n        if x:\n            return 1\n\ny = 1 if 2 else 3\n';
  assert.deepEqual(functionsOf(method, "python"), [["f", 2, 9, 1]]);
});

test("G2-20: branches are attributed by token position, not by line", () => {
  const source = "function outer(a, xs) {\n  if (a && a.b) return xs.map(x => x);\n}\n";
  assert.deepEqual(functionsOf(source, "javascript"), [
    ["outer", 1, 3, 2],
    ["anonymous", 2, 2, 0],
  ]);
});

test("G2-20: semicolon-less arrows are recorded and bounded", () => {
  const source = "const f = (a) => a ? 1 : 2\nconst g = 1\nif (g) {}\n";
  assert.deepEqual(functionsOf(source, "javascript"), [["anonymous", 1, 1, 1]]);
  const wrapped = "const f = a =>\n  a &&\n  a.b\n  || 1\nif (f) {}\n";
  assert.deepEqual(functionsOf(wrapped, "javascript"), [["anonymous", 1, 4, 2]]);
});

test("G2-20: a try block after a call does not create a function", () => {
  const source = "foo(x)\ntry {\n  a()\n} catch (e) {\n}\nbar()\nlabel: {\n}\n";
  assert.deepEqual(functionsOf(source, "javascript"), []);
  assert.deepEqual(functionsOf("class A {\n  m(a): number {\n  }\n}\n", "typescript"), [
    ["m", 2, 3, 0],
  ]);
});

test("G2-20: function types do not create functions", () => {
  const source =
    "interface P {\n  a?: string;\n  onClick?: () => void;\n  get: (id: string) => Item;\n}\ntype H = (e: E) => boolean;\ntype U =\n  | ((x: X) => Y)\n  | null\nfunction f(cb: () => void) {\n  return cb;\n}\n";
  assert.deepEqual(
    functionsOf(source, "typescript").map(([name]) => name),
    ["f"],
  );
});

test("G2-20: soft keywords and non-loop `for` are not branches", () => {
  const python = tokenize(
    "import re\nmatch = re.match(p, s)\nif match:\n    case = match.case\n",
    "python",
  ).tokens;
  assert.equal(countBranchPoints(python, "python").match, 0);
  assert.equal(countBranchPoints(python, "python").case, 0);
  const real = tokenize(
    "match (a, b):\n    case [1]: pass\n    case _:\n        pass\n",
    "python",
  ).tokens;
  assert.equal(countBranchPoints(real, "python").match, 1);
  assert.equal(countBranchPoints(real, "python").case, 2);
  const rust = tokenize(
    "impl Display for Foo {}\nimpl<T> From<T> for Foo {}\nfn a<F>(f: F) where F: for<'a> Fn(&'a u8) {\n    for i in 0..2 {}\n}\n",
    "rust",
  ).tokens;
  assert.equal(countBranchPoints(rust, "rust").loop, 1);
});

test("G2-21: rust brace char literals are not braces", () => {
  const source =
    "fn a(c: char) {\n    if c == '{' { }\n}\nfn b(x: u8) {\n    if x == b'}' as u8 || x == '\\'' as u8 { }\n}\n";
  assert.deepEqual(functionsOf(source, "rust"), [
    ["a", 1, 3, 1],
    ["b", 4, 6, 2],
  ]);
});

test("G2-21: rust or-patterns are not closures", () => {
  const source =
    "fn a(c: u8) {\n    match c {\n        1 | 2 | 3 => {}\n        | 4 | 5 => {}\n        _ => {}\n    }\n    v.map(move |x| { x });\n    v.map(|x| -> u8 { x });\n}\n";
  assert.deepEqual(functionsOf(source, "rust"), [
    ["a", 1, 9, 1],
    ["anonymous", 7, 7, 0],
    ["anonymous", 8, 8, 0],
  ]);
});

test("G2-21: a rust trait method declaration opens no scope", () => {
  const source =
    "trait T {\n    fn area(&self) -> [u8; 2];\n}\nstruct S {\n    cb: fn(u8) -> u8,\n}\nfn z() -> [u8; 2] {\n}\n";
  assert.deepEqual(functionsOf(source, "rust"), [["z", 7, 8, 0]]);
});

test("G2-20: function types in any annotation position create no functions", () => {
  const branches = "  if (a) {}\n  for (;;) {}\n  return g;\n}\n";
  for (const type of [
    "() => string",
    "() => Promise<void>",
    "(x: string) => boolean",
    "((x: X) => Y) | null",
    "<T>(x: T) => T[]",
    "new () => Thing",
    "() => () => number",
    "{ run: () => string }",
    "Map<string, (x: X) => Y>",
  ]) {
    const source = `function f(a: number): ${type} {\n${branches}`;
    assert.deepEqual(functionsOf(source, "typescript"), [["f", 1, 5, 2]], type);
  }
  // The `?` of a conditional type still counts as a ternary; only scopes matter here.
  const conditional = `function f(a: number): T extends () => infer R ? R : never {\n${branches}`;
  assert.deepEqual(
    functionsOf(conditional, "typescript").map(([name, from, to]) => [name, from, to]),
    [["f", 1, 5]],
  );
  assert.deepEqual(
    functionsOf(
      "class A {\n  m(a: number): (x: string) => boolean {\n    if (a) {}\n    return g;\n  }\n}\n",
      "typescript",
    ),
    [["m", 2, 5, 1]],
  );
  assert.deepEqual(
    functionsOf("function f(xs: A[], p: (x: A) => boolean) {\n  if (xs) {}\n}\n", "typescript"),
    [["f", 1, 3, 1]],
  );
  for (const source of [
    "class A {\n  cb: (x: string) => number;\n  other?: () => string\n}\n",
    "const v = w as (a: string) => number;\n",
    "const v = w satisfies (a: string) => number;\n",
    "const f: (a: string) => number = other;\n",
    "let h: ((a: string) => number) | undefined;\n",
    "declare function g(cb: (e: Error) => boolean): void;\n",
    "const s = new Set<(e: Error) => boolean>();\n",
    "const [v, set] = useState<(() => string) | null>(null);\n",
  ]) {
    assert.deepEqual(functionsOf(source, "typescript"), [], source);
  }
});

test("G2-20: arrows after a colon that is not an annotation are still functions", () => {
  for (const source of [
    "const o = { k: (x) => x };\n",
    "const o = { a: { k: (x) => x } };\n",
    "call(p, { k: (x) => x });\n",
    "const v = c ? d : (x) => x;\n",
    "const v = c ? (d) : (x) => x;\n",
    "switch (k) {\n  case A: run((x) => x);\n}\n",
    "switch (k) {\n  default: run((x) => x);\n}\n",
    "const v = <div style={{ k: (x) => x }} />;\n",
    "const v = <p>Items: {list.map((x) => x)}</p>;\n",
    "const f = (a: number): string => a;\n",
    "const f = (a?: number) => a;\n",
  ]) {
    assert.equal(functionsOf(source, "typescript").length, 1, source);
  }
});

test("G2-20: a type alias ending in `>` does not swallow the next function", () => {
  for (const alias of [
    "type Env = Record<string, string | undefined>",
    "type P<T = () => void> = { a?: boolean } & Omit<React.Props<typeof B>, 'x'>",
    "export type M<T> = { readonly [K in keyof T]: () => T[K] }",
  ]) {
    const source = `${alias}\n\nfunction list(v: Env): string[] {\n  return v.map((e) => e);\n}\n`;
    assert.deepEqual(
      functionsOf(source, "typescript"),
      [
        ["list", 3, 5, 0],
        ["anonymous", 4, 4, 0],
      ],
      alias,
    );
  }
});

test("G2-09: nested quoting inside a double-quoted shell string does not swallow the file", () => {
  for (const line of [
    'n="$(tr -d \'"\' < f)"',
    'n="$(sed \'s/"//g\' f)"',
    'm="$(echo "don\'t")"',
    'v="${x//\'"\'/}"',
    'd="$(cd "$(dirname "$0")" && pwd)"',
    'c="$(case $x in a) echo \'"\' ;; esac)"',
    'u="${x:-it\'s}"',
    'n="$( # a " comment\n echo 1)"',
  ]) {
    const source = `${line}\n${SHELL_F}`;
    const at = line.split("\n").length;
    assert.deepEqual(functionsOf(source, "shell"), [["f", at + 1, at + 3, 1]], line);
    assert.equal(tokenize(source, "shell").truncated, false, line);
  }
  assert.deepEqual(functionsOf(`x="$(cat <<EOF\nit's ( "\nEOF\n)"\n${SHELL_F}`, "shell"), [
    ["f", 5, 7, 1],
  ]);
});

test("G2-09: the word `case` outside command position does not open a case statement", () => {
  for (const command of [
    "grep case file",
    './snake-case.sh "$1"',
    "lower-case foo",
    "echo $case",
    "echo case",
    "echo case here",
    "sed s/case/x/ f",
    "jq .case f",
    "foo --case",
    "case-tool run",
    "echo $(pwd) case x",
    "a=(case x); echo",
    "echo a 2>&1 case x",
    "echo $((case + 1))",
  ]) {
    const source = `x="$(${command})"\n${SHELL_F}`;
    assert.deepEqual(functionsOf(source, "shell"), [["f", 2, 4, 1]], command);
    assert.equal(tokenize(source, "shell").truncated, false, command);
  }
});

test("G2-09: a case statement in any command position keeps its patterns", () => {
  const statement = "case $a in b) echo '\"' ;; esac";
  for (const command of [
    statement,
    `true; ${statement}`,
    `true && ${statement}`,
    `echo b | ${statement}`,
    `(${statement})`,
    `{ ${statement}; }`,
    `if true; then ${statement}; fi`,
    `! ${statement}`,
    `g() ${statement}; g`,
    `\n  ${statement}\n`,
    "case $a in (b) echo ')\"' ;; esac",
    "case $a in b) case $a in b) echo esac ;; esac ;; c) echo '\"' ;; esac",
    "case $a in b) echo 1 ;; case) echo '\"' ;; esac",
    "case $a in esac",
  ]) {
    const source = `x="$(${command})"\n${SHELL_F}`;
    const at = source.split("\n").length - SHELL_F.split("\n").length + 1;
    assert.deepEqual(functionsOf(source, "shell"), [["f", at, at + 2, 1]], command);
    assert.equal(tokenize(source, "shell").truncated, false, command);
  }
});

test("G2-09: two heredocs announced on one line are both consumed", () => {
  const source = `cat <<A <<B\nit's\nA\n"x\nB\n${SHELL_F}`;
  assert.deepEqual(functionsOf(source, "shell"), [["f", 6, 8, 1]]);
});

test("G2-09: unterminated shell quoting is reported as truncated", () => {
  for (const open of ['a="abc\n', "a='abc\n", 'a="$(echo 1"\n']) {
    assert.equal(tokenize(open + SHELL_F, "shell").truncated, true, open);
  }
  // A later `}` would close an open `${`, so nothing may follow.
  assert.equal(tokenize("a=${x:-\n", "shell").truncated, true);
  assert.equal(tokenize(SHELL_F, "shell").truncated, false);
});

const JSX_DIALECTS = ["javascript", "typescript"];

test("X-G2a-4: a backtick or comment opener in JSX text does not hide the next function", () => {
  for (const dialect of JSX_DIALECTS) {
    for (const text of ["a ` b", "a /* b", "// don't", 'say "', "if for while"]) {
      const source = `const A = () => <p>${text}</p>;\nfunction f(a) {\n  if (a) {}\n}\n`;
      assert.deepEqual(
        functionsOf(source, dialect),
        [
          ["anonymous", 1, 1, 0],
          ["f", 2, 4, 1],
        ],
        `${dialect} ${text}`,
      );
    }
  }
});

test("G2-20: JSX text ending in ':' or 'as' does not hide the callbacks after it", () => {
  const cases = [
    "Total: {(rows ?? []).map((r) => {",
    "As: {rows[0].map((r) => {",
    "Items: {rows ? rows.map((r) => {",
    "such as {render((r) => {",
  ];
  for (const [index, open] of cases.entries()) {
    const close = index === 2 ? "  }) : null}</p>;" : "  })}</p>;";
    const source = `function f(rows) {\n  return <p>${open}\n    if (r) return 1;\n${close}\n}\n`;
    for (const dialect of JSX_DIALECTS) {
      assert.deepEqual(
        functionsOf(source, dialect).map(([name, start, , complexity]) => [
          name,
          start,
          complexity,
        ]),
        [
          ["f", 1, index === 2 ? 1 : 0],
          ["anonymous", 2, 1],
        ],
        `${dialect} ${open}`,
      );
    }
  }
});

test("G2-20: nested elements, self-closing tags and braces leave the code after JSX intact", () => {
  const source = `function A() {
  return (
    <Box.Item
      title="it's"
      {...props}
    >
      {children}
      <br />
      <p>{x ? <b>don't</b> : null}: {y}</p>
    </Box.Item>
  );
}
function f(a) {
  if (a) {}
}
`;
  assert.deepEqual(functionsOf(source, "typescript"), [
    ["A", 1, 12, 1],
    ["f", 13, 15, 1],
  ]);
});

test("G2-20: an object after a cast or '!' keeps its callbacks", () => {
  for (const head of ["const o = <any>", "const o = !", "call(<Record<string, F>>"]) {
    const source = `${head}{ k: (x) => {\n  if (x) return 1;\n} };\n`;
    assert.deepEqual(functionsOf(source, "typescript"), [["anonymous", 1, 3, 1]], head);
  }
  const literal = "{ k: (x) => {\n  if (x) {}\n} }";
  for (const [head, tail] of [
    ["f({ provide: X, useValue: <Foo>", " });"],
    ["const o = { z: <any>", " };"],
    ["const o = { a: 1, 'z': <any>", " };"],
    ["const o = a ? 1 : <any>", ";"],
    ["const o = { z: a ? 1 : <any>", " };"],
    ["const o = <any><unknown>", ";"],
    ["const o = <A><Record<string, B<C>>><unknown>", ";"],
    ["const o = !<any>", ";"],
    ["const o = { z: !!<any>", " };"],
    ["return !<any>", ";"],
    ["for (const a of <any>", ") {}"],
    ["switch (a) { case 1: <any>", " }"],
    ["switch (a) { default: <any>", " }"],
    ["else <any>", ";"],
    ["const o = 1 + <any>", ";"],
    ["g(); <any>", ";"],
    ["if (a) <any>", ";"],
  ]) {
    const callbacks = functionsOf(`${head}${literal}${tail}\n`, "typescript");
    assert.deepEqual(
      callbacks.map(([name, from, to]) => [name, from, to]),
      [["anonymous", 1, 3]],
      head,
    );
  }
  // A `>` that closes a type annotation still opens a block, not an object.
  for (const head of [
    "function f(): Foo<Bar> {",
    "const o = { m(): Foo<Bar> {",
    "const o = a ? { m(): Promise<Array<B>> {",
    "class C { m(): x is Foo<Bar> {",
  ]) {
    const source = `${head} label: for (;;) { const k = () => {}; } } };\n`;
    const names = functionsOf(source, "typescript").map(([name]) => name);
    assert.deepEqual(names.toSorted(), ["anonymous", head.includes("f()") ? "f" : "m"], head);
  }
});

test("G2-20: a '!' after an expression keyword negates the object that follows", () => {
  for (const keyword of ["return", "yield", "await", "typeof", "case", "throw", "void", "delete"]) {
    const statement = keyword === "case" ? "switch (v) { case !{" : `${keyword} !{`;
    const tail = keyword === "case" ? "}: break; }" : "};";
    const source = `function* g(v) { ${statement} k: (x) => {\n  if (x) {}\n} ${tail} }\n`;
    const callback = functionsOf(source, "typescript").find(([name]) => name === "anonymous");
    assert.deepEqual(callback, ["anonymous", 1, 3, 1], keyword);
  }
});

test("X-G2b-5: typescript optional markers are not ternaries", () => {
  const source = "function f(a?: number, b?: string, ...c: [string?]) {\n  return a;\n}\n";
  assert.deepEqual(functionsOf(source, "typescript"), [["f", 1, 3, 0]]);
  assert.equal(countBranchPoints(tokenize(source, "typescript").tokens, "typescript").ternary, 0);
  const real = "function g(a?: number) {\n  return a ? 1 : 2;\n}\n";
  assert.deepEqual(functionsOf(real, "typescript"), [["g", 1, 3, 1]]);
});

test("X-G2a-2: a destructured or object-default parameter gives one function record", () => {
  const body = "  if (a) return 1;\n  return 2;\n}\n";
  const cases = [
    ["javascript", `function g({ a }) {\n${body}`, 1, 4],
    ["javascript", `function g(a = {}) {\n${body}`, 1, 4],
    ["javascript", `function g({\n  a,\n  b = {},\n} = {}) {\n${body}`, 1, 7],
    ["javascript", `function g([{ a }, { b: { c } }]) {\n${body}`, 1, 4],
    ["javascript", `async function g({ a }) {\n${body}`, 1, 4],
    ["javascript", `function* g({ a }) {\n${body}`, 1, 4],
    ["typescript", `function g({ a }: { a: string; b?: number }) {\n${body}`, 1, 4],
    ["typescript", `function g({ a }: Props): { b: number } {\n${body}`, 1, 4],
    ["typescript", `function g<T extends { x: 1 }>({ a }: T): void {\n${body}`, 1, 4],
    ["typescript", `function g(\n  { a }: {\n    a: string;\n  },\n  o = {},\n) {\n${body}`, 1, 9],
  ];
  for (const [dialect, source, start, end, name = "g"] of cases) {
    assert.deepEqual(functionsOf(source, dialect), [[name, start, end, 1]], source);
  }
});

test("X-G2a-2: defaults that hold functions keep the outer function and its start line", () => {
  const arrow =
    "function g(\n  { a },\n  cb = () => {\n    done();\n  },\n) {\n  if (a) cb();\n}\n";
  assert.deepEqual(functionsOf(arrow, "javascript"), [
    ["g", 1, 8, 1],
    ["anonymous", 3, 5, 0],
  ]);
  const nested =
    "function g(\n  { a },\n  cb = function () {\n    done();\n  },\n) {\n  if (a) cb();\n}\n";
  assert.deepEqual(functionsOf(nested, "javascript"), [
    ["g", 1, 8, 1],
    ["anonymous", 3, 5, 0],
  ]);
});

test("X-G2a-2: multi-line arrows and methods start on their first line", () => {
  const arrow = "const g = ({\n  a,\n  b = {},\n}) => {\n  if (a) return b;\n};\n";
  assert.deepEqual(functionsOf(arrow, "javascript"), [["anonymous", 1, 6, 1]]);
  const typed =
    "const g = async ({\n  a,\n}: {\n  a: string;\n}): Promise<void> => {\n  if (a) a();\n};\n";
  assert.deepEqual(functionsOf(typed, "typescript"), [["anonymous", 1, 7, 1]]);
  const method = "class A {\n  m({\n    a,\n  }) {\n    if (a) return a;\n  }\n}\n";
  assert.deepEqual(functionsOf(method, "javascript"), [["m", 2, 6, 1]]);
});

test("X-G2a-2: a rust struct pattern parameter gives one function record", () => {
  const source = "fn g(Foo { a, .. }: Foo) -> u8 {\n    if a > 0 { }\n    a\n}\n";
  assert.deepEqual(functionsOf(source, "rust"), [["g", 1, 4, 1]]);
});

test("X-G2a-2 generator functions keep their names", () => {
  for (const dialect of ["javascript", "typescript"]) {
    for (const [source, name] of [
      ["function* gen(a) { if (a) yield a; }\n", "gen"],
      ["async function * gen2(a) { if (a) yield a; }\n", "gen2"],
      ["const x = function* named(a) { if (a) yield a; };\n", "named"],
      ["const x = function*(a) { if (a) yield a; };\n", "anonymous"],
    ]) {
      assert.deepEqual(functionsOf(source, dialect), [[name, 1, 1, 1]], `${dialect}: ${source}`);
    }
  }
});
