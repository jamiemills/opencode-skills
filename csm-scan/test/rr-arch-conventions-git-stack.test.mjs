// Regression tests for G1-16 (git), G1-17 (conventions) and G1-21(b) (stack).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { withFixture } from "./harness.mjs";
import { scan as scanConventions } from "../lib/scan/deep/conventions.mjs";
import { analyzeCommitStyle, scan as scanGit } from "../lib/scan/deep/git.mjs";
import { scan as scanStack } from "../lib/scan/deep/stack.mjs";

async function conventionsOf(name, files, languages, all) {
  return withFixture(name, files, async (dir) => {
    const overview = {
      languages,
      ecosystems: { primary: all[0], all },
      files: Object.keys(files).toSorted(),
    };
    return (await scanConventions(dir, overview)).findings;
  });
}

test("G1-16: breaking-change '!' prefixes are conventional", () => {
  assert.equal(
    analyzeCommitStyle(["a1 feat!: drop v1", "b2 feat(api)!: x", "c3 fix!: y", "d4 docs: z"]),
    "Conventional-style prefixes dominate: 4 of 4 commits (feat 2, docs 1, fix 1); task-identified prefixes 0",
  );
});

test("G1-16: log.decorate output does not change commit classification", async () => {
  await withFixture("rr-decorate", { "a.txt": "1\n" }, async (dir) => {
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]
          .concat(["-c", "tag.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
          .concat(args),
        { cwd: dir, stdio: "pipe" },
      );
    git("init", "-q", "-b", "main");
    git("add", "a.txt");
    git("commit", "-q", "-m", "fix: one");
    git("branch", "other");
    git("tag", "v1");
    git("commit", "-q", "--allow-empty", "-m", "feat: two");
    git("config", "log.decorate", "short");
    const { findings } = await scanGit(dir, {});
    assert.match(findings.commitStyle, /2 of 2 commits \(feat 1, fix 1\)/);
  });
});

test("G1-17: TypeScript async methods are counted, prose in comments is not", async () => {
  const findings = await conventionsOf(
    "rr-async",
    {
      "src/b.ts": [
        "// handles async requests (slowly)",
        "export class S {",
        "  async load() {",
        "    await this.x();",
        "  }",
        "  private async save(): Promise<void> {}",
        "  static async *stream<T>() {}",
        "  async [Symbol.asyncDispose]() {}",
        "}",
        "export async function f() {}",
        "export const g = async () => 1;",
        "export const h = async <T,>(x: T) => x;",
        "",
      ].join("\n"),
    },
    ["TypeScript"],
    ["typescript"],
  );
  assert.equal(findings.asyncUsage.byEcosystem.typescript.async, 7);
});

test("G1-17: unsafe usage covers every Rust file and ignores comments and strings", async () => {
  const files = {
    "src/a.rs": [
      "// this is not unsafe, see SAFETY",
      "/* unsafe /* nested unsafe */ unsafe */",
      'const S: &str = "unsafe {";',
      'const R: &str = r#"a " unsafe fn"#;',
      "const Q: char = '\"';",
      "fn id<'a>(x: &'a str) -> &'a str { x }",
      "",
    ].join("\n"),
  };
  for (let i = 0; i < 60; i++) files[`src/m${String(i).padStart(3, "0")}.rs`] = `fn g${i}() {}\n`;
  files["src/zz.rs"] = "pub fn h() { unsafe { x() } }\n";
  const findings = await conventionsOf("rr-unsafe", files, ["Rust"], ["rust"]);
  assert.equal(findings.unsafeCount.count, 1);
  assert.equal(findings.unsafeCount.kinds.block, 1);
});

test("G1-17: error-handling and symbol counts are not capped at 40 files", async () => {
  const files = {};
  for (let i = 0; i < 45; i++) {
    files[`src/m${String(i).padStart(3, "0")}.js`] = `function fn${i}A() { throw new Error(); }\n`;
  }
  const findings = await conventionsOf("rr-caps", files, ["JavaScript"], ["javascript"]);
  assert.equal(findings.errorHandling.counts.throw, 45);
  assert.equal(findings.symbolNaming.total, 45);
});

test("G1-17: rustdoc above attributes counts as documented", async () => {
  const findings = await conventionsOf(
    "rr-rustdoc",
    {
      "src/l.rs": [
        "/// Doc.",
        "#[derive(Debug)]",
        "pub struct A;",
        "",
        "/// Doc.",
        "#[inline]",
        "pub fn f() {}",
        "",
        "/// Doc.",
        "#[cfg_attr(",
        '    feature = "x",',
        "    derive(Clone)",
        ")]",
        "pub struct B;",
        "",
        "#[inline]",
        "pub fn undocumented() {}",
        "",
      ].join("\n"),
    },
    ["Rust"],
    ["rust"],
  );
  assert.match(findings.docstrings.coverage.Rust, /\(3\/4 items/);
});

test("G1-17: destructured require() counts as CommonJS", async () => {
  const findings = await conventionsOf(
    "rr-cjs",
    {
      "src/a.js": [
        "const { a } = require('a');",
        "const [b] = require('b');",
        "const {",
        "  c = 1,",
        "  d,",
        "} = require('c');",
        "",
      ].join("\n"),
    },
    ["JavaScript"],
    ["javascript"],
  );
  assert.equal(findings.importStyle.cjsCount, 3);
  assert.equal(findings.importStyle.type, "CJS (require/module.exports)");
});

test("G1-21: every compose file name marks the stack as using docker", async () => {
  for (const name of ["compose.yaml", "compose.yml", "docker-compose.yml"]) {
    await withFixture(
      "rr-compose",
      { "package.json": '{"name":"x"}', [name]: "services:\n  a:\n    image: nginx:1\n" },
      async (dir) => {
        const { findings } = await scanStack(dir, {});
        assert.equal(findings.docker, true, name);
      },
    );
  }
});

test("G1-17: only the #[doc = ...] attribute form is documentation", async () => {
  const findings = await conventionsOf(
    "rr-docattr",
    {
      "src/l.rs": [
        "#[doc(hidden)]",
        "pub fn a() {}",
        "",
        '#[doc(alias = "z")]',
        "pub fn b() {}",
        "",
        "#[doc(",
        "    hidden",
        ")]",
        "pub fn c() {}",
        "",
        '#[doc = "Real."]',
        "#[doc(hidden)]",
        "pub fn d() {}",
        "",
        '#[doc = concat!("Real",',
        '    " too.")]',
        "pub fn e() {}",
        "",
      ].join("\n"),
    },
    ["Rust"],
    ["rust"],
  );
  assert.match(findings.docstrings.coverage.Rust, /\(2\/5 items/);
});

test("G1-17: async method matching is linear on hostile lines", async () => {
  const files = {
    "src/a.js": `${"async x<".repeat(40000)}\n`,
    "src/b.js": `${"async [".repeat(40000)}\n`,
    "src/c.js": `async /*${" ".repeat(100000)}*/ ;\nasync function f() {}\n`,
  };
  const started = performance.now();
  const findings = await conventionsOf("rr-asynclinear", files, ["JavaScript"], ["javascript"]);
  const elapsed = performance.now() - started;
  assert.equal(findings.asyncUsage.byEcosystem.javascript.async, 1);
  assert.ok(elapsed < 5000, `scan took ${Math.round(elapsed)}ms`);
});

test("G1-16: decoration stripping is linear on a hostile unclosed subject", () => {
  const subject = `(${Array(28).fill("HEAD").join(", ")} x y`;
  const started = performance.now();
  const style = analyzeCommitStyle([`a1 ${subject}`, "b2 (HEAD -> main, HEAD, tag: v1) feat: z"]);
  const elapsed = performance.now() - started;
  assert.match(style, /1 of 2 commits \(feat 1\)/);
  assert.ok(elapsed < 1000, `took ${Math.round(elapsed)}ms`);
});

test("G1-17: rustdoc detection is linear when item lines end in an unmatched bracket", async () => {
  const files = { "src/lib.rs": `${"pub fn a() {} // ]\n".repeat(20000)}pub fn z() {}\n` };
  const started = performance.now();
  const findings = await conventionsOf("rr-rustdoclinear", files, ["Rust"], ["rust"]);
  const elapsed = performance.now() - started;
  assert.match(findings.docstrings.coverage.Rust, /\(0\/20001 items/);
  assert.ok(elapsed < 6000, `scan took ${Math.round(elapsed)}ms`);
});

test("G1-17: rustdoc above a long multi-line attribute still counts", async () => {
  const src = [
    "/// Documented.",
    "#[cfg_attr(",
    '    feature = "x",',
    "    derive(",
    ...Array(150).fill("        Debug,"),
    "    )",
    ")]",
    "pub struct S;",
    "",
  ].join("\n");
  const findings = await conventionsOf("rr-rustdoclong", { "src/lib.rs": src }, ["Rust"], ["rust"]);
  assert.match(findings.docstrings.coverage.Rust, /\(1\/1 items/);
});
