// Regression tests for the import-graph defects G1-04, G1-05, G1-10b, G1-20
// and G1-21(a).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withFixture, makeFixture, cleanupFixture } from "./harness.mjs";
import { scan, analyzeGraphFacts } from "../lib/scan/deep/architecture.mjs";

async function graphOf(name, files) {
  return withFixture(name, files, async (dir) => {
    const result = await scan(dir);
    return result.findings.importGraph.graph;
  });
}

const deps = (graph, file) => [...(graph[file] || [])].toSorted();

test("G1-04: directory, '.' and '..' specifiers resolve to the directory index", async () => {
  const graph = await graphOf("rr-dirindex", {
    "package.json": '{"name":"x","type":"module"}',
    "src/main.js": "import a from './utils';\nrequire('./lib');\n",
    "src/utils/index.js": "export default 1;\n",
    "src/lib/index.js": "export default 2;\n",
    "src/pkg/index.js": "export default 3;\n",
    "src/pkg/self.js": "import p from '.';\n",
    "src/pkg/sub/up.js": "import p from '..';\n",
    // A sibling file named like the directory must not win over '.'.
    "src/pkg.js": "export default 4;\n",
  });
  assert.deepEqual(deps(graph, "src/main.js"), ["src/lib/index.js", "src/utils/index.js"]);
  assert.deepEqual(deps(graph, "src/pkg/self.js"), ["src/pkg/index.js"]);
  assert.deepEqual(deps(graph, "src/pkg/sub/up.js"), ["src/pkg/index.js"]);
});

test("G1-04: TypeScript NodeNext .js/.mjs/.cjs specifiers resolve to TS sources", async () => {
  const graph = await graphOf("rr-nodenext", {
    "package.json": '{"name":"x"}',
    "tsconfig.json": "{}",
    "src/main.ts":
      "import {a} from './util.js';\nimport b from './m.mjs';\nimport c from './c.cjs';\nimport d from './view.jsx';\nimport e from './real.js';\n",
    "src/util.ts": "export const a = 1;\n",
    "src/m.mts": "export default 1;\n",
    "src/c.cts": "export default 1;\n",
    "src/view.tsx": "export default 1;\n",
    "src/real.js": "export default 1;\n",
    "src/real.ts": "export default 1;\n",
  });
  assert.deepEqual(deps(graph, "src/main.ts"), [
    "src/c.cts",
    "src/m.mts",
    "src/util.ts",
    "src/view.tsx",
  ]);
});

test("G1-05: parenthesized Python imports keep every name, comments included", async () => {
  const graph = await graphOf("rr-pyparens", {
    "pyproject.toml": '[project]\nname="p"\n',
    "pkg/__init__.py": "",
    "pkg/a.py": "from pkg import (\n    b,  # noqa (see\n    c,\n)\n",
    "pkg/m.py": "from . import (b, c, d)\n",
    "pkg/n.py": "from . import (  # noqa\n    c,\n    d,\n)\n",
    "pkg/b.py": "x=1\n",
    "pkg/c.py": "x=1\n",
    "pkg/d.py": "x=1\n",
  });
  assert.deepEqual(deps(graph, "pkg/a.py"), ["pkg/b.py", "pkg/c.py"]);
  assert.deepEqual(deps(graph, "pkg/m.py"), ["pkg/b.py", "pkg/c.py", "pkg/d.py"]);
  assert.deepEqual(deps(graph, "pkg/n.py"), ["pkg/c.py", "pkg/d.py"]);
});

test("G1-05: submodule imports fabricate no __init__ self-loop or cycle", async () => {
  const files = {
    "pyproject.toml": '[project]\nname="p"\n',
    "pkg/__init__.py": "from . import a\nfrom . import VERSION\n",
    "pkg/a.py": "from . import b\n",
    "pkg/b.py": "from pkg import c\n",
    "pkg/c.py": "from . import VERSION\n",
    "cli.py": "from pkg import b\n",
  };
  await withFixture("rr-pyinit", files, async (dir) => {
    const facts = await analyzeGraphFacts(dir, {});
    assert.deepEqual(facts.selfLoops, []);
    const graph = (await scan(dir)).findings.importGraph.graph;
    assert.deepEqual(deps(graph, "pkg/__init__.py"), ["pkg/a.py"]);
    assert.deepEqual(deps(graph, "pkg/a.py"), ["pkg/b.py"]);
    assert.deepEqual(deps(graph, "pkg/b.py"), ["pkg/c.py"]);
    // A name that is not a submodule still depends on the package itself.
    assert.deepEqual(deps(graph, "pkg/c.py"), ["pkg/__init__.py"]);
    // An importer outside the package still depends on the package.
    assert.deepEqual(deps(graph, "cli.py"), ["pkg/__init__.py", "pkg/b.py"]);
  });
});

test("G1-05: Rust grouped use declarations produce edges", async () => {
  const graph = await graphOf("rr-rustgroups", {
    "Cargo.toml": '[package]\nname="r"\nversion="0.1.0"\n',
    "src/lib.rs": "mod a;\nmod b;\nmod c;\nmod d;\nmod e;\n",
    "src/a.rs": "use crate::{b::Thing, c};\n",
    "src/b.rs": "use crate::a::X;\n",
    "src/c.rs": "",
    "src/d.rs": "pub use crate::{\n    b::{self, Thing}, // keep; really\n    c as other,\n};\n",
    "src/e.rs": "use super::{b::Thing, c};\nuse self::{inner::Y};\nmod inner;\n",
    "src/e/inner.rs": "use super::super::{a};\n",
  });
  assert.deepEqual(deps(graph, "src/a.rs"), ["src/b.rs", "src/c.rs"]);
  assert.deepEqual(deps(graph, "src/d.rs"), ["src/b.rs", "src/c.rs"]);
  assert.deepEqual(deps(graph, "src/e.rs"), ["src/b.rs", "src/c.rs", "src/e/inner.rs"]);
});

test("G1-10b: semicolon-less export lines parse in linear time", async () => {
  const files = {
    "package.json": '{"name":"x"}',
    "src/c.js": `import b from './b'\n${"export const a = 1\n".repeat(40000)}`,
    "src/b.js": "export default 1\n",
  };
  await withFixture("rr-quadratic", files, async (dir) => {
    const started = performance.now();
    const graph = (await scan(dir)).findings.importGraph.graph;
    const elapsed = performance.now() - started;
    assert.deepEqual(deps(graph, "src/c.js"), ["src/b.js"]);
    // Quadratic parsing takes well over 10s on this input; linear is far under.
    assert.ok(elapsed < 6000, `scan took ${Math.round(elapsed)}ms`);
  });
});

test("G1-10b: a preceding semicolon-less 'export type' does not swallow the next import", async () => {
  const graph = await graphOf("rr-typeswallow", {
    "package.json": '{"name":"x"}',
    "tsconfig.json": "{}",
    "src/a.ts": "export type N = number\nimport b from './b'\nimport type { T } from './t'\n",
    "src/b.ts": "export default 1\n",
    "src/t.ts": "export type T = 1\n",
  });
  assert.deepEqual(deps(graph, "src/a.ts"), ["src/b.ts"]);
});

test("G1-20: config symlinks that leave the repository are not read", async () => {
  const outside = makeFixture("rr-outside", {
    "contracts.ini":
      "[importlinter:contract:1]\nname = OUTSIDE-SECRET-NAME\ntype = forbidden\nsource_modules =\n    outside.module\nforbidden_modules =\n    x\n",
    "architecture.toml": '[[layers]]\nname = "OUTSIDE-LAYER-NAME"\nmodules = ["m"]\n',
  });
  try {
    await withFixture("rr-symlink", { "src/a.js": "1\n" }, async (dir) => {
      fs.symlinkSync(path.join(outside, "contracts.ini"), path.join(dir, ".importlinter"));
      fs.symlinkSync(path.join(outside, "architecture.toml"), path.join(dir, "architecture.toml"));
      const { findings } = await scan(dir);
      assert.equal(findings.importContracts, undefined);
      assert.equal(findings.canonical, undefined);
      assert.doesNotMatch(JSON.stringify(findings), /OUTSIDE/);
    });
  } finally {
    cleanupFixture(outside);
  }
});

test("G1-21: quotes inside regex literals do not revive commented-out imports", async () => {
  const graph = await graphOf("rr-regexquote", {
    "package.json": '{"name":"x"}',
    "src/main.js": [
      "const q = s.replace(/'/g, '');",
      "// const old = require('./dead');",
      "/* import('./dead2') */",
      'if (/["`]/.test(s)) x = a / 2; // require("./dead")',
      "return /[/']/.test(s);",
      "// require('./dead')",
      "const ratio = (a) / b; const r = require('./live');",
      "",
    ].join("\n"),
    "src/dead.js": "",
    "src/dead2.js": "",
    "src/live.js": "",
  });
  assert.deepEqual(deps(graph, "src/main.js"), ["src/live.js"]);
});

// Inputs that made an earlier `use` pattern backtrack exponentially (the first
// two) or quadratically (the third).
const RUST_HOSTILE = {
  "prose 'use' line in a block comment": `/*\nuse of this\n${"// see the note here\n".repeat(7)}*/\n`,
  "comment run after an unterminated use": `use x ${"/* a */ ".repeat(27)}\n`,
  "many unterminated use lines": "use a\n".repeat(40000),
  "long blank run inside a use tree": `use crate::{a${" ".repeat(200000)}};\n`,
};

for (const [name, source] of Object.entries(RUST_HOSTILE)) {
  test(`G1-05: Rust use parsing is linear: ${name}`, async () => {
    const files = {
      "Cargo.toml": '[package]\nname="r"\nversion="0.1.0"\n',
      "src/lib.rs": "mod a;\nmod b;\n",
      "src/a.rs": `${source}use crate::b::X;\n`,
      "src/b.rs": "",
    };
    await withFixture("rr-rustlinear", files, async (dir) => {
      const started = performance.now();
      const graph = (await scan(dir)).findings.importGraph.graph;
      const elapsed = performance.now() - started;
      assert.ok(deps(graph, "src/a.rs").includes("src/b.rs"));
      assert.ok(elapsed < 5000, `scan took ${Math.round(elapsed)}ms`);
    });
  });
}

test("G1-05: Rust use declarations in comments and strings produce no edges", async () => {
  const graph = await graphOf("rr-rustmasked", {
    "Cargo.toml": '[package]\nname="r"\nversion="0.1.0"\n',
    "src/lib.rs": "mod a;\nmod b;\nmod c;\n",
    "src/a.rs":
      '/*\nuse crate::c;\n/* nested */\nuse crate::c;\n*/\nconst S: &str = "\nuse crate::c;\n";\n/* x */ pub(crate) use crate::b;\n',
    "src/b.rs": "",
    "src/c.rs": "",
  });
  assert.deepEqual(deps(graph, "src/a.rs"), ["src/b.rs"]);
});

test("G1-10b: unclosed regex-like text on one long line is masked in linear time", async () => {
  const files = {
    "package.json": '{"name":"x"}',
    "src/a.js": `x${"=/[".repeat(80000)}\nimport b from './b'\n`,
    "src/b.js": "export default 1\n",
  };
  await withFixture("rr-regexline", files, async (dir) => {
    const started = performance.now();
    const graph = (await scan(dir)).findings.importGraph.graph;
    const elapsed = performance.now() - started;
    assert.deepEqual(deps(graph, "src/a.js"), ["src/b.js"]);
    assert.ok(elapsed < 5000, `scan took ${Math.round(elapsed)}ms`);
  });
});

test("X-G1-1: every leading Rust super goes up one module and stops at the crate root", async () => {
  const graph = await graphOf("rr-rustsuper", {
    "Cargo.toml": '[package]\nname = "r"\n',
    "src/lib.rs": "mod a;\nmod b;\nmod e;\nuse super::stray;\n",
    "src/a.rs": "",
    "src/b/mod.rs": "mod d;\nmod f;\nmod g;\nmod h;\nmod i;\n",
    "src/b/d.rs": "use super::super::a::Q;\n",
    "src/b/f.rs": "use super::super::{a, e::Z};\n",
    "src/b/g.rs": "use self::super::super::a::Q;\n",
    "src/b/h.rs": "use super::super::super::stray::Q;\n",
    "src/b/i.rs": "use self::super::d::Q;\n",
    "src/e/mod.rs": "use super::super::stray::Q;\nuse super::a::Q;\n",
    "src/e.rs": "",
    "stray.rs": "",
  });
  assert.deepEqual(deps(graph, "src/b/d.rs"), ["src/a.rs"]);
  assert.deepEqual(deps(graph, "src/b/f.rs"), ["src/a.rs", "src/e.rs"]);
  assert.deepEqual(deps(graph, "src/b/g.rs"), ["src/a.rs"]);
  assert.deepEqual(deps(graph, "src/b/h.rs"), []);
  assert.deepEqual(deps(graph, "src/b/i.rs"), ["src/b/d.rs"]);
  assert.deepEqual(deps(graph, "src/e/mod.rs"), ["src/a.rs"]);
  assert.equal(deps(graph, "src/lib.rs").includes("stray.rs"), false);
});

test("X-G1-1: super never leaves a [[bin]] crate that is not a module of the outer one", async () => {
  const graph = await graphOf("rr-rustbin", {
    "Cargo.toml": '[package]\nname = "r"\n[[bin]]\nname = "t"\npath = "src/bin/t/main.rs"\n',
    "src/lib.rs": "",
    "src/bin/y.rs": "fn main() {}\n",
    "src/bin/t/main.rs": "mod x;\nmod z;\n",
    "src/bin/t/x.rs": "use super::super::y::Q;\n",
    "src/bin/t/z.rs": "use super::x::Q;\n",
  });
  assert.deepEqual(deps(graph, "src/bin/t/x.rs"), []);
  assert.deepEqual(deps(graph, "src/bin/t/z.rs"), ["src/bin/t/x.rs"]);
});

test("X-G1-1: super climbs past a [[bin]] directory that is also a library module", async () => {
  const graph = await graphOf("rr-rustbinmod", {
    "Cargo.toml": '[package]\nname = "r"\n[[bin]]\nname = "t"\npath = "src/cli/main.rs"\n',
    "src/lib.rs": "mod a;\nmod cli;\n",
    "src/a.rs": "",
    "src/cli/mod.rs": "mod run;\n",
    "src/cli/main.rs": "fn main() {}\n",
    "src/cli/run.rs": "use super::super::a::Q;\n",
  });
  assert.deepEqual(deps(graph, "src/cli/run.rs"), ["src/a.rs"]);
});

test("X-G1-1: two supers inside an inline mod block give no wrong edge", async () => {
  const graph = await graphOf("rr-rustinline", {
    "Cargo.toml": '[package]\nname = "r"\n',
    "src/lib.rs": "mod b;\nmod error;\n",
    "src/error.rs": "",
    "src/b/mod.rs": "mod d;\nmod error;\nmod f;\n",
    "src/b/error.rs": "",
    "src/b/d.rs": "mod tests {\n    use super::super::error::E;\n}\n",
    "src/b/f.rs":
      "pub(crate) mod t {\n    fn g() { let _ = '}'; }\n    use self::super::super::error::E;\n}\nuse super::super::error::E;\n",
  });
  assert.deepEqual(deps(graph, "src/b/d.rs"), []);
  // The statement after the block is outside it again.
  assert.deepEqual(deps(graph, "src/b/f.rs"), ["src/error.rs"]);
});

test("X-G1-1: excess supers stay inside an auto-discovered crate", async () => {
  const graph = await graphOf("rr-rustauto", {
    "Cargo.toml": '[package]\nname = "r"\n',
    "src/lib.rs": "mod a;\n",
    "src/a.rs": "",
    "src/bin/y.rs": "fn main() {}\n",
    "src/bin/z.rs": "use super::super::a::Q;\n",
    "src/bin/t/main.rs": "mod x;\nmod v;\nmod w;\n",
    "src/bin/t/v.rs": "use super::super::super::a::Q;\n",
    "src/bin/t/w.rs": "use super::x::Q;\n",
    "src/bin/t/x.rs": "use super::super::y::Q;\n",
    "examples/y.rs": "fn main() {}\n",
    "examples/t/main.rs": "mod x;\n",
    "examples/t/x.rs": "use super::super::y::Q;\n",
    "benches/y.rs": "fn main() {}\n",
    "benches/common/h.rs": "use self::super::super::y::Q;\n",
  });
  for (const file of [
    "src/bin/z.rs",
    "src/bin/t/v.rs",
    "src/bin/t/x.rs",
    "examples/t/x.rs",
    "benches/common/h.rs",
  ])
    assert.deepEqual(deps(graph, file), [], file);
  // A single super is resolved as before.
  assert.deepEqual(deps(graph, "src/bin/t/w.rs"), ["src/bin/t/x.rs"]);
});

test("X-G1-1: a main.rs inside a library module does not stop super", async () => {
  const graph = await graphOf("rr-rustmainmod", {
    "Cargo.toml": '[package]\nname = "r"\n',
    "src/lib.rs": "mod a;\nmod cli;\n",
    "src/a.rs": "",
    "src/cli/mod.rs": "mod main;\nmod run;\n",
    "src/cli/main.rs": "",
    "src/cli/run.rs": "use super::super::a::Q;\n",
  });
  assert.deepEqual(deps(graph, "src/cli/run.rs"), ["src/a.rs"]);
});

test("FU-071 crate:: in an auto-discovered binary resolves in that binary", async () => {
  const graph = await graphOf("rr-rustautocrate", {
    "Cargo.toml": '[package]\nname = "r"\n',
    "src/lib.rs": "mod m;\nmod util;\n",
    "src/util.rs": "",
    "src/m.rs": "use crate::util::a;\n",
    "src/bin/tool/main.rs": "mod util;\nuse crate::util::a;\nfn main() {}\n",
    "src/bin/tool/util.rs": "",
    "src/bin/tool/deep/x.rs": "use crate::util::a;\n",
    "src/bin/one.rs": "use crate::util::a;\nfn main() {}\n",
    "src/bin/two.rs": "use crate::shared::a;\nfn main() {}\n",
    "src/bin/shared/mod.rs": "use crate::util::a;\n",
  });
  assert.deepEqual(deps(graph, "src/bin/tool/main.rs"), ["src/bin/tool/util.rs"]);
  assert.deepEqual(deps(graph, "src/bin/tool/deep/x.rs"), ["src/bin/tool/util.rs"]);
  assert.deepEqual(deps(graph, "src/bin/one.rs"), []);
  assert.deepEqual(deps(graph, "src/bin/two.rs"), ["src/bin/shared/mod.rs"]);
  assert.deepEqual(deps(graph, "src/bin/shared/mod.rs"), []);
  assert.deepEqual(deps(graph, "src/m.rs"), ["src/util.rs"]);
});

test("FU-071: a src/bin directory that is a library module keeps the library root", async () => {
  const graph = await graphOf("rr-rustbinlib", {
    "Cargo.toml": '[package]\nname = "r"\n',
    "src/lib.rs": "mod bin;\nmod util;\n",
    "src/util.rs": "",
    "src/bin/mod.rs": "mod x;\n",
    "src/bin/x.rs": "use crate::util::a;\n",
  });
  assert.deepEqual(deps(graph, "src/bin/x.rs"), ["src/util.rs"]);
});
