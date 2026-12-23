import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dirname } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// F-003 harness: exercises the REAL check-suite gate against complete minimal
// temp corpora (repo copy excluding .git/node_modules), planting one violation
// per rule family and asserting exit codes + specific reported messages. A
// planted corpus must FAIL with its message, never exit 1 alone.
//
// J5 review R3/R8 notes: planted fixtures use top-level (column-0) fences — the
// canonical fenceMap only recognizes fences with <= 3 spaces of indent; and the
// count delta between gates is recorded in the build journal, never asserted as
// a literal here.

import { splitLines, fenceMap } from "../scripts/lib/plan-validation.mjs";
import { containsOutsideFences, githubAnchor, README_PATH_RE } from "../scripts/check-suite.mjs";
import { lintJsonPlanSignals } from "../scripts/check-plan-signals.mjs";

const REPO = path.resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_SUITE = path.join(REPO, "scripts", "check-suite.mjs");
const SYNC = path.join(REPO, "scripts", "sync-skill-boilerplate.mjs");

function excludeRel(rel) {
  if (rel === ".git" || rel === "node_modules") return false;
  if (rel.startsWith(`.git${path.sep}`) || rel.startsWith(`node_modules${path.sep}`)) return false;
  return true;
}

function trackedRels() {
  const r = spawnSync("git", ["ls-files"], { cwd: REPO, encoding: "utf8" });
  if (r.status !== 0) return null;
  return new Set(r.stdout.split("\n").filter(Boolean));
}

// Copies the TRACKED file set only (the live gate with a .git ignores
// untracked in-progress corpus drafts via F-053; a .git-less corpus must not
// re-introduce them, or the harness validates files the live gate tolerates).
function cloneInto(src, dest) {
  const tracked = fs.existsSync(path.join(src, ".git")) ? trackedRels() : null;
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (s) => {
      const rel = path.relative(src, s);
      if (!excludeRel(rel)) return false;
      if (rel === "") return true; // keep the root itself
      if (tracked !== null) {
        const relPosix = rel.split(path.sep).join("/");
        if (tracked.has(relPosix)) return true;
        for (const t of tracked) {
          if (t.startsWith(`${relPosix}/`)) return true;
        }
        return false;
      }
      return true;
    },
  });
}

// Builds a fresh temp corpus from the live repo's TRACKED set. The F-003
// corpora are .git-less (D15: no git -> the F-053 untracked filter is off ->
// planted files stay visible; tracked-only copying keeps live untracked drafts
// out — R1). Pass withGit=true only for the F-053 leg that must exercise the
// untracked-ignore.
function buildCorpus({ withGit = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-suite-"));
  cloneInto(REPO, dir);
  // The inventory is intentionally exercised before a commit in local runs.
  // Keep the corpus complete even when git ls-files cannot see this new file.
  fs.mkdirSync(path.join(dir, "bootstrap"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO, "bootstrap", "skill-manifest.json"),
    path.join(dir, "bootstrap", "skill-manifest.json"),
  );
  fs.mkdirSync(path.join(dir, "csm-scan", "test"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO, "csm-scan", "test", "privacy.test.mjs"),
    path.join(dir, "csm-scan", "test", "privacy.test.mjs"),
  );
  if (withGit) {
    const git = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    const init = git(["init", "-q"]);
    assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
    const add = git(["add", "-A"]);
    assert.equal(add.status, 0, `git add -A failed: ${add.stderr}`);
  }
  return dir;
}

// Builds a temp corpus cloned from the verified-clean pristine corpus.
function clonePristine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-suite-"));
  fs.cpSync(pristine, dir, { recursive: true });
  return dir;
}

// Builds a temp corpus cloned from the verified-clean WITH-GIT pristine corpus.
// The artifact-index (S5-index) section-membership rule is exercised only when
// git is available (F-053), so its planted cases reuse one git corpus.
function cloneGitPristine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-suite-"));
  fs.cpSync(gitPristine, dir, { recursive: true });
  return dir;
}

// Inserts a bullet line directly under the given "## <section>" heading.
function insertBulletUnderHeading(content, heading, bullet) {
  const lines = content.split("\n");
  const idx = lines.findIndex((l) => l.trim() === heading);
  assert.ok(idx >= 0, `fixture: ${heading} heading must exist`);
  lines.splice(idx + 1, 0, bullet);
  return lines.join("\n");
}

function gitRun(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), "utf8");
}

function write(dir, rel, content) {
  fs.writeFileSync(path.join(dir, rel), content, "utf8");
}

function runGate(dir) {
  return spawnSync(process.execPath, [CHECK_SUITE, "--root", dir], { encoding: "utf8" });
}

function runSync(dir, mode) {
  return spawnSync(process.execPath, [SYNC, mode, "--root", dir], { encoding: "utf8" });
}

function combined(r) {
  return `${r.stdout}${r.stderr}`;
}

function assertGateFails(dir, messageRe, label) {
  const r = runGate(dir);
  assert.notEqual(r.status, 0, `${label}: planted violation must exit non-zero\n${combined(r)}`);
  assert.match(combined(r), messageRe, `${label}: specific message expected`);
  return r;
}

let pristine = null;
let gitPristine = null;

before(() => {
  pristine = buildCorpus();
  const r = runGate(pristine);
  assert.equal(r.status, 0, `pristine corpus must be gate-clean: ${combined(r)}`);
  gitPristine = buildCorpus({ withGit: true });
  const g = runGate(gitPristine);
  assert.equal(g.status, 0, `git pristine corpus must be gate-clean: ${combined(g)}`);
});

after(() => {
  if (pristine !== null) fs.rmSync(pristine, { recursive: true, force: true });
  if (gitPristine !== null) fs.rmSync(gitPristine, { recursive: true, force: true });
});

test('clean corpus exits 0 with the "check-suite: OK" banner', () => {
  const dir = clonePristine();
  try {
    const r = runGate(dir);
    assert.equal(r.status, 0, combined(r));
    assert.match(combined(r), /check-suite: OK/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const RESEARCH_FIXTURE = ".agents/research/2026-08-20-csm-deep-research-skill-research.md";

function addResearchReference(content, id, entry) {
  const marker = "## References\n";
  assert.ok(content.includes(marker), "fixture: research references section");
  return content.replace(marker, `${marker}\n[${id}] ${entry}\n`);
}

test("research corpus: extra H2 heading fails exact document shape", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, RESEARCH_FIXTURE);
    write(dir, RESEARCH_FIXTURE, `${content}\n## Unexpected Section\n`);
    assertGateFails(dir, /requires exactly the ordered H2 sections/, "research-shape");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("research corpus: dangling inline citation fails reference resolution", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, RESEARCH_FIXTURE);
    write(dir, RESEARCH_FIXTURE, content.replace("## TL;DR", "## TL;DR\n\n[R999]"));
    assertGateFails(dir, /inline citation \[R999\] has no reference entry/, "research-citation");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("research corpus: duplicate reference IDs fail deterministically", () => {
  const dir = clonePristine();
  try {
    const content = addResearchReference(
      read(dir, RESEARCH_FIXTURE),
      "R1",
      "https://example.invalid/duplicate — retrieved 2026-08-24",
    );
    write(dir, RESEARCH_FIXTURE, content);
    assertGateFails(dir, /\[R1\] duplicate reference entry/, "research-duplicate");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("research corpus: citation-looking inline code is ignored", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, RESEARCH_FIXTURE).replace(
      "## TL;DR",
      "## TL;DR\n\nThe literal token `[R996]` is an example, not a citation.",
    );
    write(dir, RESEARCH_FIXTURE, content);
    const result = runGate(dir);
    assert.equal(result.status, 0, combined(result));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("research corpus: portable file URL reference resolves inside the corpus", () => {
  const dir = clonePristine();
  try {
    let content = read(dir, RESEARCH_FIXTURE);
    content = content.replace("## TL;DR", "## TL;DR\n\n[R995]");
    content = addResearchReference(
      content,
      "R995",
      `${pathToFileURL(path.join(dir, "README.md")).href} — retrieved 2026-08-24`,
    );
    write(dir, RESEARCH_FIXTURE, content);
    const result = runGate(dir);
    assert.equal(result.status, 0, combined(result));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("research corpus: reference without retrieval date fails provenance check", () => {
  const dir = clonePristine();
  try {
    let content = read(dir, RESEARCH_FIXTURE);
    content = content.replace("## TL;DR", "## TL;DR\n\n[R998]");
    content = addResearchReference(content, "R998", "https://example.invalid/source");
    write(dir, RESEARCH_FIXTURE, content);
    assertGateFails(dir, /\[R998\].*has no retrieval date/, "research-date");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("research corpus: missing local file reference fails local-source validation", () => {
  const dir = clonePristine();
  try {
    let content = read(dir, RESEARCH_FIXTURE);
    content = content.replace("## TL;DR", "## TL;DR\n\n[R997]");
    content = addResearchReference(
      content,
      "R997",
      "file:///definitely/missing/research-source.md — retrieved 2026-08-24",
    );
    write(dir, RESEARCH_FIXTURE, content);
    assertGateFails(dir, /\[R997\].*local source does not exist/, "research-local");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("frontmatter family: missing description exits 1 with the specific message", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, "csm-grill/SKILL.md");
    write(dir, "csm-grill/SKILL.md", content.replace(/^description:.*\n/m, ""));
    assertGateFails(dir, /csm-grill\/SKILL\.md missing frontmatter description/, "frontmatter");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('machine family: a chain state heading corrupted exits 1 with "not in the chain"', () => {
  const dir = clonePristine();
  try {
    const content = read(dir, "csm-plan/SKILL.md");
    write(dir, "csm-plan/SKILL.md", content.replace("### 1. INTAKE", "### 1. FOO"));
    assertGateFails(dir, /state headings not in the chain: FOO/, "machine");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("corpus family (plan): a marker-less plan exits 1 with the format-marker message", () => {
  const dir = clonePristine();
  try {
    write(dir, ".agents/plans/zz-plant-csm.md", "# Plant Plan\n\n## Control\n- Status: ready\n");
    assertGateFails(
      dir,
      /plan corpus \.agents\/plans\/zz-plant-csm\.md missing\/unknown format marker/,
      "corpus-plan",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function withApplicability(content, json) {
  const marker = "## Current-State Evidence\n";
  assert.ok(content.includes(marker), "fixture: plan has Current-State Evidence");
  return content.replace(marker, `${marker}\n### Applicability\n\n${json}\n`);
}

const APPLICABILITY_FIXTURE = ".agents/plans/2026-08-23-csm-plan-build-ddd-intake-csm.md";

test("applicability family: malformed, unknown-key, contradictory, and missing-obligation blocks fail", () => {
  const cases = [
    {
      name: "malformed",
      block: "```json csm-applicability/1\n{\n```",
      message: /Applicability JSON is malformed/,
    },
    {
      name: "unknown-key",
      block: `
\`\`\`json csm-applicability/1
${JSON.stringify(
  {
    format: "csm-applicability/1",
    decision: "lightweight",
    mode: "risk-first",
    matchedSignals: [],
    evidence: [],
    obligations: [],
    taskApplicability: { warranted: [], lightweight: [] },
    dddArtifacts: [],
    unresolvedRisks: [],
    bypass: { requested: false, rationale: null },
    unexpected: true,
  },
  null,
  2,
)}
\`\`\``.trim(),
      message: /Applicability has unknown key "unexpected"/,
    },
    {
      name: "contradictory",
      block: `
\`\`\`json csm-applicability/1
${JSON.stringify(
  {
    format: "csm-applicability/1",
    decision: "lightweight",
    mode: "lightweight-bypass",
    matchedSignals: ["boundary_change"],
    evidence: [],
    obligations: [],
    taskApplicability: { warranted: [], lightweight: [] },
    dddArtifacts: [],
    unresolvedRisks: [],
    bypass: { requested: true, rationale: "The boundary signal is not operative for this plan." },
  },
  null,
  2,
)}
\`\`\``.trim(),
      message: /lightweight bypass is not allowed with a matched high-consequence signal/,
    },
    {
      name: "missing-obligation",
      block: `
\`\`\`json csm-applicability/1
${JSON.stringify(
  {
    format: "csm-applicability/1",
    decision: "warranted",
    mode: "risk-first",
    matchedSignals: ["public_contract"],
    evidence: [],
    obligations: [],
    taskApplicability: { warranted: ["T1"], lightweight: [] },
    dddArtifacts: [],
    unresolvedRisks: [],
    bypass: { requested: false, rationale: null },
  },
  null,
  2,
)}
\`\`\``.trim(),
      message: /Applicability is warranted but required obligation "contract" is missing/,
    },
  ];

  for (const { name, block, message } of cases) {
    const dir = clonePristine();
    try {
      const fixtureDir = path.join(dir, "tests", "fixtures", "ddd-consumer");
      fs.mkdirSync(fixtureDir, { recursive: true });
      for (const fixtureName of ["matching-report.md", "matching-graph.json"]) {
        fs.copyFileSync(
          path.join(REPO, "tests", "fixtures", "ddd-consumer", fixtureName),
          path.join(fixtureDir, fixtureName),
        );
      }
      const content = read(dir, APPLICABILITY_FIXTURE);
      write(dir, ".agents/plans/zz-applicability-csm.md", withApplicability(content, block));
      assertGateFails(dir, message, `applicability-${name}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("applicability family: a valid lightweight bypass passes the corpus gate", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, APPLICABILITY_FIXTURE);
    const block = `
\`\`\`json csm-applicability/1
${JSON.stringify(
  {
    format: "csm-applicability/1",
    decision: "lightweight",
    mode: "lightweight-bypass",
    matchedSignals: [],
    evidence: [{ source: "plan", locator: "Goal", observation: "Documentation-only scope." }],
    obligations: [],
    taskApplicability: { warranted: [], lightweight: ["T001"] },
    dddArtifacts: [],
    unresolvedRisks: [],
    bypass: {
      requested: true,
      rationale: "Documentation-only scope has no behavioral boundary to validate.",
    },
  },
  null,
  2,
)}
\`\`\``.trim();
    write(dir, ".agents/plans/zz-lightweight-bypass-csm.md", withApplicability(content, block));
    const run = runGate(dir);
    assert.equal(run.status, 0, combined(run));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("applicability family: check-suite resolves object DDD references from repository root", () => {
  const dir = clonePristine();
  try {
    const fixtureDir = path.join(dir, "tests", "fixtures", "ddd-consumer");
    fs.mkdirSync(fixtureDir, { recursive: true });
    for (const name of ["matching-report.md", "matching-graph.json"]) {
      fs.copyFileSync(
        path.join(REPO, "tests", "fixtures", "ddd-consumer", name),
        path.join(fixtureDir, name),
      );
    }
    const content = read(dir, APPLICABILITY_FIXTURE);
    const value = {
      format: "csm-applicability/1",
      decision: "lightweight",
      mode: "risk-first",
      matchedSignals: [],
      evidence: [],
      obligations: [],
      taskApplicability: { warranted: [], lightweight: [] },
      dddArtifacts: [
        {
          report: "tests/fixtures/ddd-consumer/matching-report.md",
          graph: "tests/fixtures/ddd-consumer/matching-graph.json",
          runId: "run-consumer-fixed",
          reportRunId: "run-consumer-fixed",
          graphRunId: "run-consumer-fixed",
        },
      ],
      unresolvedRisks: [],
      bypass: { requested: false, rationale: null },
    };
    const block = `\`\`\`json csm-applicability/1\n${JSON.stringify(value, null, 2)}\n\`\`\``;
    write(dir, ".agents/plans/zz-ddd-reference-csm.md", withApplicability(content, block));
    const run = runGate(dir);
    assert.equal(run.status, 0, combined(run));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("corpus family (review): a marker-less review exits 1 with the format-marker message", () => {
  const dir = clonePristine();
  try {
    write(dir, ".agents/reviews/zz-plant-review.md", "# Plant Review\n");
    assertGateFails(
      dir,
      /review corpus \.agents\/reviews\/zz-plant-review\.md missing\/unknown format marker/,
      "corpus-review",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("boilerplate family: a drifted synced section exits 1 with the drift message", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, "csm-plan/SKILL.md");
    write(
      dir,
      "csm-plan/SKILL.md",
      content.replace("Derive a tmux-safe", "Derive a DRIFTED tmux-safe"),
    );
    assertGateFails(
      dir,
      /csm-plan\/SKILL\.md "Tmux Session Bootstrap": boilerplate drifted/,
      "boilerplate",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("README family (F-061): a TOC missing the Composition matrix entry exits 1", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, "README.md");
    write(dir, "README.md", content.replace("- [Composition matrix](#composition-matrix)\n", ""));
    assertGateFails(dir, /README\.md TOC has no entry for "## Composition matrix"/, "toc");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("README family (F-052): a fenced-only skill reference does not satisfy the prose path scan", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, "README.md");
    // Strip every prose reference to the skill (table row and any deep-dive
    // cross-links), then append a fenced-only one that must not count.
    const withoutRefs = content
      .split("\n")
      .filter((l) => !l.includes("csm-upload/SKILL.md"))
      .join("\n");
    write(
      dir,
      "README.md",
      `${withoutRefs}\n\`\`\`bash\n# fenced-only reference, must not count as a prose declaration\ncsm-upload/SKILL.md\n\`\`\`\n`,
    );
    assertGateFails(dir, /README references \d+\/\d+ skills; missing csm-upload/, "readme-fence");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("contracts family (F-052): a fenced-only needle does not satisfy the CONTRACTS declaration", () => {
  const dir = clonePristine();
  try {
    const lines = splitLines(read(dir, "csm-build/SKILL.md"));
    const patched = lines.map((l) => l.replaceAll(".agents/plans/", "plans/"));
    write(
      dir,
      "csm-build/SKILL.md",
      `${patched.join("\n")}\n\n\`\`\`bash\n# fenced-only needle, must not satisfy the contract\n.agents/plans/\n\`\`\`\n`,
    );
    assertGateFails(
      dir,
      /contract plan-save-path: consumer csm-build\/SKILL\.md lacks "\.agents\/plans\/"/,
      "contracts",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('payload-drift family: a byte mutation in a payload file exits 1 with "payload drift: DIFF"', () => {
  const dir = clonePristine();
  try {
    const rel = "bootstrap/package/payload/skills/csm-grill/SKILL.md";
    write(dir, rel, `${read(dir, rel)} `);
    assertGateFails(dir, /payload drift: DIFF csm-grill\/SKILL\.md/, "payload-drift");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("payload-index family: stale committed index fails without regeneration", () => {
  const dir = clonePristine();
  try {
    const index = JSON.parse(read(dir, "bootstrap/payload-index.json"));
    index.classes.skills[0].sha256 = "0".repeat(64);
    write(dir, "bootstrap/payload-index.json", `${JSON.stringify(index, null, 2)}\n`);
    assertGateFails(dir, /payload index: INDEX-TO-FILES digest mismatch/, "stale-index");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("payload-index family: omitted index and manifest skills fail in both directions", () => {
  const dir = clonePristine();
  try {
    const index = JSON.parse(read(dir, "bootstrap/payload-index.json"));
    index.classes.skills.pop();
    write(dir, "bootstrap/payload-index.json", `${JSON.stringify(index, null, 2)}\n`);
    assertGateFails(
      dir,
      /payload index: (FILES-TO-INDEX omitted|manifest\/index skill mismatch)/,
      "omitted-index",
    );

    const manifest = JSON.parse(read(dir, "bootstrap/skill-manifest.json"));
    manifest.skills.pop();
    write(dir, "bootstrap/skill-manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
    assertGateFails(
      dir,
      /(skill manifest\/discovery mismatch|payload index: manifest\/index skill mismatch)/,
      "omitted-manifest",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFERRED-citation family: a non-COMPLETE plan with an uncited DEFERRED task exits 1", () => {
  const dir = clonePristine();
  try {
    write(
      dir,
      ".agents/plans/zz-deferred-csm.md",
      [
        "format: csm-plan/1",
        "# Plant Plan",
        "",
        "## How To Execute",
        "Start work only through a separate, explicit csm-build invocation.",
        "",
        "## Control",
        "- Status: ready",
        "- Current CSM state: NOT_STARTED",
        "- Next transition: On a future explicit csm-build invocation, NOT_STARTED -> RECOVER",
        "",
        "## Goal",
        "Plant a DEFERRED-citation violation.",
        "",
        "## Numbered Plan",
        "1. [blocked] DEFERRED deferred task",
        "   - Task ID: P1",
        "   - Depends on: none",
      ].join("\n"),
    );
    assertGateFails(
      dir,
      /plan corpus \.agents\/plans\/zz-deferred-csm\.md: DEFERRED task 1 has no ledger citation \[DEF:<slug>\]/,
      "deferred-citation",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plan-signal family: a <...> placeholder in an acceptance signal exits 1", () => {
  const dir = clonePristine();
  try {
    write(
      dir,
      ".agents/plans/zz-signal-csm.md",
      [
        "format: csm-plan/1",
        "# Plant Plan",
        "",
        "## How To Execute",
        "x",
        "",
        "## Control",
        "- Status: ready",
        "- Current CSM state: NOT_STARTED",
        "- Next transition: On a future explicit csm-build invocation, NOT_STARTED -> RECOVER",
        "",
        "## Goal",
        "Plant a plan-signal lint violation.",
        "",
        "## Numbered Plan",
        "1. [pending] lint check",
        "   - Task ID: P1",
        "   - Acceptance signal: `node scripts/foo.mjs <bar>`",
      ].join("\n"),
    );
    assertGateFails(
      dir,
      /plan corpus \.agents\/plans\/zz-signal-csm\.md line \d+: placeholder token <bar>/,
      "plan-signal",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-050 hard-enforcement: the template-format-marker check fails on a bad marker post-prune", () => {
  const dir = clonePristine();
  try {
    const content = read(dir, "csm-plan/SKILL.md");
    write(dir, "csm-plan/SKILL.md", content.replace("format: csm-plan/1", "not-a-marker"));
    assertGateFails(
      dir,
      /csm-plan\/SKILL\.md template format marker: first line inside the "## Required Plan Document" template fence is "not-a-marker" — expected "format: csm-plan\/<n>"/,
      "template-format-marker",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-053 (D15): with a .git the untracked plant is ignored; without .git it is seen", () => {
  const dir = buildCorpus({ withGit: true });
  try {
    const rel = ".agents/reviews/zz-untracked-review.md";
    write(dir, rel, "# Plant Review\n");
    const withGitRun = runGate(dir);
    assert.equal(
      withGitRun.status,
      0,
      `untracked plant must be ignored when a .git exists\n${combined(withGitRun)}`,
    );
    assert.doesNotMatch(
      combined(withGitRun),
      /zz-untracked-review/,
      "untracked review not validated",
    );

    fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
    const noGitRun = runGate(dir);
    assert.notEqual(
      noGitRun.status,
      0,
      "without .git the planted review must be visible and fail the gate",
    );
    assert.match(
      combined(noGitRun),
      /review corpus \.agents\/reviews\/zz-untracked-review\.md missing\/unknown format marker/,
      "F-053 no-git leg message",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("artifact-index (S5-index): an artifact bullet under the WRONG section fails the gate", () => {
  const dir = cloneGitPristine();
  try {
    const readmePath = ".agents/README.md";
    const readme = read(dir, readmePath);
    const researchRel = ".agents/research/2026-08-20-csm-deep-research-skill-research.md";
    const bullet = readme
      .split("\n")
      .find((l) => l.startsWith("- `") && l.includes(`\`${path.basename(researchRel)}\``));
    assert.ok(bullet, "fixture: the research artifact has a subject bullet");
    // A second bullet for a research artifact placed under ## plans/ is a
    // mis-home: section membership maps research -> ## research/, and the
    // duplicate does NOT satisfy the rule from another section.
    write(dir, readmePath, insertBulletUnderHeading(readme, "## plans/", bullet));
    assertGateFails(
      dir,
      /bullet under ## plans\/ belongs in ## research\//,
      "artifact-index-wrong-section",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("artifact-index (S5-index): a new artifact bulleted under its mapped section passes", () => {
  const dir = cloneGitPristine();
  try {
    const rel = ".agents/evidence/zz-index-evidence-plant.json";
    write(dir, rel, "{}\n");
    gitRun(dir, ["add", rel]);
    write(
      dir,
      ".agents/README.md",
      insertBulletUnderHeading(
        read(dir, ".agents/README.md"),
        "## evidence/",
        "- `zz-index-evidence-plant.json` — 2026-09-06 — planted evidence artifact — status: reference",
      ),
    );
    const r = runGate(dir);
    assert.equal(r.status, 0, combined(r));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("artifact-index (S5-index): csm-build-state artifacts resolve via the ## builds/ section", () => {
  const dir = cloneGitPristine();
  try {
    const rel = ".agents/csm-build-state/zz-index-csm-build-state-plant.json";
    const bullet =
      "- `zz-index-csm-build-state-plant.json` — 2026-09-06 — planted csm-build-state artifact — status: reference";
    write(dir, rel, "{}\n");
    gitRun(dir, ["add", rel]);
    write(
      dir,
      ".agents/README.md",
      insertBulletUnderHeading(read(dir, ".agents/README.md"), "## builds/", bullet),
    );
    const ok = runGate(dir);
    assert.equal(
      ok.status,
      0,
      "a csm-build-state artifact resolves through ## builds/ with no ## csm-build-state/ section\n" +
        combined(ok),
    );
    // Mis-home it under ## progress/: the bullet then belongs in ## builds/.
    const withBuilds = read(dir, ".agents/README.md");
    const withoutBullet = withBuilds
      .split("\n")
      .filter((l) => !l.includes("zz-index-csm-build-state-plant.json"))
      .join("\n");
    write(
      dir,
      ".agents/README.md",
      insertBulletUnderHeading(withoutBullet, "## progress/", bullet),
    );
    assertGateFails(
      dir,
      /csm-build-state\/zz-index-csm-build-state-plant\.json bullet under ## progress\/ belongs in ## builds\//,
      "artifact-index-csm-build-state",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-069-1: sync --write fails loudly when a synced section is missing", () => {
  const dir = clonePristine();
  try {
    const lines = splitLines(read(dir, "csm-plan/SKILL.md"));
    const idx = lines.findIndex((l) => l.trim() === "## Tmux Session Bootstrap");
    assert.ok(idx >= 0, "fixture: csm-plan has a Tmux Session Bootstrap heading");
    lines.splice(idx, 1);
    write(dir, "csm-plan/SKILL.md", lines.join("\n"));

    const r = runSync(dir, "--write");
    assert.notEqual(r.status, 0, "--write must exit non-zero on a missing section");
    assert.match(
      combined(r),
      /sync-skill-boilerplate: csm-plan\/SKILL\.md is missing the synced section "## Tmux Session Bootstrap"/,
      "F-069-1 loud failure",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-069-3 regression: the offline grammar carries a real --no- negation, not a bare --no", () => {
  const grammar = JSON.parse(
    fs.readFileSync(path.join(REPO, "bootstrap", "runtime-commands.json"), "utf8"),
  );
  assert.ok(
    !grammar.offlineFlags.includes("--no"),
    'bare "--no" must not be recorded as a load-bearing flag',
  );
  const negation = grammar.offlineFlags.filter((f) => f.startsWith("--no-") && f !== "--no");
  assert.ok(negation.length >= 1, "offlineFlags must include a real --no-* negation");
  assert.ok(
    grammar.argvTemplates.offline.includes(negation[0]),
    "argvTemplates.offline must match offlineFlags",
  );
});

const fenceMask = (content) => fenceMap(splitLines(content));

test("F-054: canonical splitLines/fenceMap edge cases (top-level fences required for plants)", () => {
  assert.deepEqual(fenceMask("a\n```\nb\n```\nc"), [false, true, true, true, false]);
  assert.deepEqual(fenceMask("```\na\n```"), [true, true, true], "opening fence line is inFence");
  assert.deepEqual(
    fenceMask("    ```\na\n    ```"),
    [false, false, false],
    "4-space-indented fence does not open (J5 R3: use top-level fences in plants)",
  );
  assert.deepEqual(
    fenceMask("   ```\na\n   ```"),
    [true, true, true],
    "up-to-3-space indent opens",
  );
  assert.deepEqual(fenceMask("~~~\na\n~~~"), [true, true, true], "tilde fences open/close");
  assert.deepEqual(
    fenceMask("```js `code`\na"),
    [false, false],
    "inline-backtick opener does not open a fence",
  );
  assert.deepEqual(fenceMask("```\na\n````"), [true, true, true], "an equal-or-longer run closes");
  assert.deepEqual(
    fenceMask("````\na\n```\nb\n```"),
    [true, true, true, true, true],
    "a shorter run does not close",
  );
  assert.deepEqual(fenceMask("```\na\nb"), [true, true, true], "unclosed fence marks the rest");
  assert.deepEqual(
    fenceMask("```\r\na\r\n```"),
    [true, true, true],
    "CRLF content splits and fences identically",
  );
});

const pathMatches = (line) => [...line.matchAll(README_PATH_RE)].map((m) => m[0]);

test("F-052: containsOutsideFences / README path-class boundary / anchor generation", () => {
  assert.equal(containsOutsideFences("prose `.agents/plans/` here", ".agents/plans/"), true);
  assert.equal(
    containsOutsideFences("```\n.agents/plans/\n```", ".agents/plans/"),
    false,
    "fenced needle is not a declaration",
  );
  assert.equal(containsOutsideFences(null, "x"), false);
  assert.equal(containsOutsideFences("no needle", "x"), false);

  assert.deepEqual(
    pathMatches("see csm-browse/SKILL.md."),
    ["csm-browse/SKILL.md"],
    "sentence-ending period is not captured",
  );
  assert.deepEqual(pathMatches("csm-upload/SKILL.md and csm-scan/scripts/scan.mjs"), [
    "csm-upload/SKILL.md",
    "csm-scan/scripts/scan.mjs",
  ]);
  assert.deepEqual(pathMatches("csm-grill/"), [], "directory-only token is not a path reference");

  assert.equal(githubAnchor("The CSM workflow"), "the-csm-workflow");
  assert.equal(githubAnchor("Composition matrix"), "composition-matrix");
  assert.equal(
    githubAnchor("Development & testing"),
    "development--testing",
    "GitHub keeps one hyphen per removed-char space",
  );
  assert.equal(githubAnchor("Repository layout"), "repository-layout");
});

test("default Makefile gate includes the deterministic evaluation suite", () => {
  const makefile = fs.readFileSync(path.join(REPO, "Makefile"), "utf8");
  assert.match(makefile, /^test:.*\btest-deterministic\b/m);
  assert.match(makefile, /^test-deterministic:.*$/m);
  assert.match(
    makefile,
    /test-deterministic:[\s\S]*?node --test --test-concurrency=1 tests\/evals\/\*\.test\.mjs/,
  );
});

const signalPlan = (status, acceptanceSignal) =>
  JSON.stringify({ schema: "csm-plan/2", status, tasks: [{ taskId: "T001", acceptanceSignal }] });

test("X-E-5: the plan-signals CLI lints JSON plans", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-signals-json-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = () =>
    spawnSync(process.execPath, [path.join(REPO, "scripts", "check-plan-signals.mjs"), dir], {
      encoding: "utf8",
    });
  fs.writeFileSync(path.join(dir, "good-csm.json"), signalPlan("ready", "`node --test` exits 0"));
  fs.writeFileSync(
    path.join(dir, "old-csm.json"),
    signalPlan("complete", "`for x in; do <run-id>`"),
  );
  const clean = cli();
  assert.equal(clean.status, 0, clean.stdout);
  assert.match(clean.stdout, /1 passed, 0 failed, 1 exempt \(COMPLETE\/other\), 2 signals linted/);

  fs.writeFileSync(path.join(dir, "bad-csm.json"), signalPlan("ready", "`for x in; do <run-id>`"));
  fs.writeFileSync(path.join(dir, "torn-csm.json"), "{");
  const broken = cli();
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(
    broken.stdout,
    /FAIL bad-csm\.json:\n(?:  task T001: .*\n)*  task T001: bash -n failed/,
  );
  assert.match(broken.stdout, /FAIL torn-csm\.json:\n  unreadable/);
});

// X-L-1: below a directory with a pnpm-workspace.yaml a bare install changes the
// parent workspace instead, so this gate must never advise one (L-05).
test("X-L-1: check-suite never advises a pnpm install without --ignore-workspace", () => {
  const bare = fs
    .readFileSync(CHECK_SUITE, "utf8")
    .split("\n")
    .filter((line) => /pnpm (install|i|add)\b/.test(line) && !line.includes("--ignore-workspace"));
  assert.deepEqual(bare, []);
});

test("FU-102: a plan whose tasks is not an array is one issue and hides no later plan", (t) => {
  for (const tasks of [5, {}, "abc", null]) {
    const { issues } = lintJsonPlanSignals({ status: "ready", tasks });
    assert.deepEqual(issues, [{ message: "tasks is not an array" }], JSON.stringify(tasks));
  }
  assert.deepEqual(lintJsonPlanSignals({ status: "ready" }).issues, []);
  assert.deepEqual(lintJsonPlanSignals(null), { status: null, issues: [] });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-signals-tasks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a-csm.json"), JSON.stringify({ status: "ready", tasks: 5 }));
  fs.writeFileSync(path.join(dir, "b-csm.json"), signalPlan("ready", "`for x in; do <run-id>`"));
  const run = spawnSync(
    process.execPath,
    [path.join(REPO, "scripts", "check-plan-signals.mjs"), dir],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /FAIL a-csm\.json:\n  tasks is not an array\n/);
  assert.match(run.stdout, /FAIL b-csm\.json:\n  task T001: /);
});

test("CO-15: the gate names no task for a plan-level signal issue", (t) => {
  const dir = clonePristine();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rel = ".agents/plans/zz-tasks-csm.json";
  write(dir, rel, JSON.stringify({ status: "ready", tasks: 5 }));
  const r = assertGateFails(dir, /tasks is not an array/, "non-array tasks");
  const line = combined(r)
    .split("\n")
    .find((text) => text.includes("tasks is not an array"));
  assert.ok(line.includes(`plan corpus ${rel} acceptance signal: tasks is not an array`), line);
  assert.doesNotMatch(line, /undefined/);
});
