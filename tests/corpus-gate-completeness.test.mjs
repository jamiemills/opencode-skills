import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

// T007: the durable build-state corpus under .agents/builds must be part of the
// validated corpus, not a blind spot. Previously only .agents/plans and
// .agents/csm-build-state were enumerated.
test("the corpus gate validates .agents/builds records", () => {
  const result = spawnSync(process.execPath, ["scripts/validate-corpus-v2.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `validator failed:\n${result.stdout}\n${result.stderr}`);
  assert.match(
    result.stdout,
    /\.agents\/builds\/2026-08-28-all-skills-config-production-assurance-build\.json/,
    "the .agents/builds record must appear in the validated corpus",
  );
  assert.match(result.stdout, /validate-corpus-v2: \d+ records, 0 failures/);
});

// J-14: research and review-findings records declare a schema, so the corpus
// gate must hold them to it. Runs the validator from a throwaway git copy.
function corpusCopy() {
  const dir = mkdtempSync(join(tmpdir(), "csm-corpus-"));
  const listed = spawnSync("git", ["ls-files", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  for (const rel of listed.stdout.split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(dir, rel));
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  return dir;
}

test("the corpus gate fails non-conforming research and review records (J-14)", () => {
  const dir = corpusCopy();
  try {
    const read = (rel) => JSON.parse(readFileSync(join(dir, rel), "utf8"));
    const put = (rel, value) => writeFileSync(join(dir, rel), JSON.stringify(value));
    const listed = (pattern) => readdirSync(join(dir, pattern)).toSorted();
    const review = `.agents/reviews/${listed(".agents/reviews").find((f) =>
      f.startsWith("2026-08-29-"),
    )}`;
    // New non-conforming files: an extra property, and no schema at all.
    put(".agents/reviews/zz-new-review.json", { ...read(review), unexpected: true });
    put(".agents/research/zz-café-research.json", { topic: "no schema" });
    // An exempted legacy record that has been edited is validated again.
    const legacy = ".agents/research/2026-09-06-orchestrate-skill-dispatch-gap-research.json";
    put(legacy, { ...read(legacy), edited: true });
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
    ])
      assert.equal(spawnSync("git", args, { cwd: dir }).status, 0);

    const result = spawnSync(process.execPath, ["scripts/validate-corpus-v2.mjs"], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(result.status, 1, result.stdout);
    const failed = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("FAIL "))
      .map((line) => line.slice(5))
      .toSorted();
    assert.deepEqual(failed, [
      legacy,
      ".agents/research/zz-café-research.json",
      ".agents/reviews/zz-new-review.json",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// FU-104: a record that declares a canonical schema is held to it wherever it
// sits under research or reviews; other supporting data is left alone.
test("the corpus gate validates declared records outside the top-level names (FU-104)", () => {
  const dir = corpusCopy();
  try {
    const put = (rel, text) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    };
    put(".agents/research/unsuffixed.json", JSON.stringify({ schema: "csm-research/1" }));
    put(".agents/reviews/sub/x.json", JSON.stringify({ schema: "csm-review-findings/1" }));
    put(".agents/research/sub/other.json", JSON.stringify({ schema: "other/1" }));
    put(".agents/research/sub/null.json", "null");
    put(".agents/reviews/sub/broken.json", "{ not json");
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
    ])
      assert.equal(spawnSync("git", args, { cwd: dir }).status, 0);

    const result = spawnSync(process.execPath, ["scripts/validate-corpus-v2.mjs"], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(result.status, 1, result.stdout);
    const failed = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("FAIL "))
      .map((line) => line.slice(5))
      .toSorted();
    assert.deepEqual(failed, [".agents/research/unsuffixed.json", ".agents/reviews/sub/x.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
