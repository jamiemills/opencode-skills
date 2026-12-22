// Manifest and config reads are bounded and stay inside the repository: a FIFO
// must not hang the scan, and a symlink must not publish an outside file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanupFixture, makeFixture, runScanner } from "./harness.mjs";

const CLI = fileURLToPath(new URL("../scripts/scan.mjs", import.meta.url));
const deep = (name) => fileURLToPath(new URL(`../lib/scan/deep/${name}.mjs`, import.meta.url));

function scanCli(files, prepare) {
  const dir = fs.realpathSync(makeFixture("rr-g1-reads", files));
  const out = path.join(dir, "..", `${path.basename(dir)}-out`);
  try {
    fs.mkdirSync(out);
    prepare(dir, out);
    const artifact = path.join(out, "NORMS.json");
    const run = spawnSync(process.execPath, [CLI, "--repos", dir, "--out", artifact], {
      encoding: "utf-8",
      timeout: 90_000,
      killSignal: "SIGKILL",
    });
    return {
      status: run.status,
      signal: run.signal,
      stderr: run.stderr,
      artifact: fs.existsSync(artifact) ? fs.readFileSync(artifact, "utf-8") : "",
    };
  } finally {
    cleanupFixture(dir);
    cleanupFixture(out);
  }
}

const SOURCE = { "src/a.js": "export const a = 1;\n", "src/lib.rs": "pub fn f() {}\n" };

test("F-03 a FIFO manifest does not hang the scan", () => {
  const run = scanCli(
    { ...SOURCE, "Cargo.toml": '[workspace]\nmembers = ["m"]\n', "m/src/lib.rs": "\n" },
    (dir) => {
      for (const name of ["package.json", "pyproject.toml", "m/Cargo.toml"]) {
        execFileSync("mkfifo", [path.join(dir, name)]);
      }
    },
  );
  assert.equal(run.signal, null, "the scan was killed: it blocked on a FIFO");
  assert.equal(run.status, 0, run.stderr);
});

test("F-03 an oversized package.json is not read", () => {
  const huge = `{"name":"oversizedmarker","x":"${"a".repeat(5 * 1024 * 1024)}"}`;
  const run = scanCli({ ...SOURCE, "package.json": huge }, () => {});
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!run.artifact.includes("oversizedmarker"));
});

test("F-07 symlinked manifests publish nothing from outside the repository", () => {
  const outside = {
    "package.json": JSON.stringify({
      name: "OUTSIDENAME",
      main: "OUTSIDEMAIN.js",
      scripts: { test: "OUTSIDESCRIPT" },
    }),
    "pyproject.toml":
      '[project]\nname = "x"\n[project.optional-dependencies]\nOUTSIDEGROUP = ["OUTSIDEOPT"]\n[tool.pyright]\ntypeCheckingMode = "OUTSIDEMODE"\n',
    "Cargo.toml": '[package]\nname = "OUTSIDECRATE"\n',
    "tsconfig.json": '{"compilerOptions":{"paths":{"@o/*":["src/*"]}}}',
  };
  const run = scanCli(
    { "src/a.py": "x = 1\n", "src/a.ts": "import '@o/a';\n", "src/lib.rs": "\n" },
    (dir, out) => {
      for (const [name, content] of Object.entries(outside)) {
        fs.writeFileSync(path.join(out, name), content);
        fs.symlinkSync(path.join(out, name), path.join(dir, name));
      }
    },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.artifact.match(/OUTSIDE[A-Z]*/g), null);
});

test("F-07 a tsconfig symlinked outside the repository defines no alias", async () => {
  const dir = makeFixture("rr-g1-alias", {
    "package.json": '{"name":"x"}',
    "src/a.ts": "import '@o/b';\n",
    "src/b.ts": "export {};\n",
  });
  const out = makeFixture("rr-g1-alias-out", {
    "tsconfig.json": '{"compilerOptions":{"paths":{"@o/*":["src/*"]}}}',
  });
  try {
    fs.symlinkSync(path.join(out, "tsconfig.json"), path.join(dir, "tsconfig.json"));
    const result = await runScanner(deep("architecture"), dir, {
      files: ["package.json", "src/a.ts", "src/b.ts"],
    });
    assert.deepEqual(result.findings.importGraph.graph["src/a.ts"] ?? [], []);
  } finally {
    cleanupFixture(dir);
    cleanupFixture(out);
  }
});

test("W14/containment-args every well-known read in these scanners is contained", () => {
  for (const name of ["architecture", "documentation", "stack", "architecture/canonical"]) {
    const source = fs.readFileSync(deep(name), "utf-8");
    assert.ok(!source.includes("readFileSync("), `${name}: raw read`);
    for (const call of source.matchAll(
      /(?<!function )\b(readBoundedFile|readJsonc|readFile)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g,
    )) {
      assert.match(
        call[2],
        /containmentRoot|repoPath\s*,?\s*$|,\s*repoPath\b|,\s*root\b/,
        `${name}: ${call[0]}`,
      );
    }
  }
});
