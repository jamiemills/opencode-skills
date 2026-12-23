import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomInt } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redactDecisionArtifact } from "../csm-orchestrate/lib/decision-adapter/artifact.mjs";
import { reconcileChildArtifacts } from "../csm-orchestrate/lib/evidence-gates.mjs";
import { redactTraceValue, environmentSecrets } from "../csm-orchestrate/lib/recovery.mjs";
import { redactPayload, redactSecretValues } from "../csm-orchestrate/lib/telemetry.mjs";
import { attestDockerWorker } from "../csm-orchestrate/lib/docker-worker-provider.mjs";
import { scrubChildEnv } from "../csm-orchestrate/lib/env-scrub.mjs";
import { consoleLine } from "../scripts/run-orchestrator.mjs";
import { appendTrace } from "../scripts/lib/trace-log.mjs";
import {
  DEFAULT_EGRESS_DRAIN_MS,
  DEFAULT_PUBLISH_TIMEOUT_MS,
} from "../csm-orchestrate/lib/verified-sandbox-runtime.mjs";
import { createNormsArtifact, NORMS_PRODUCER_DESCRIPTOR } from "../csm-scan/lib/scan/norms.mjs";
import { redactArtifactValue } from "../csm-scan/lib/scan/shared/privacy.mjs";
import { SECRET_TOKEN_FAMILIES } from "../csm-scan/lib/scan/shared/token-families.mjs";
import { writeNormsArtifact } from "../csm-scan/lib/scan/write.mjs";
import { createArtifactResolver } from "../lib/artifact-resolver/index.mjs";
import { loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(resolve(ROOT, rel), "utf8");
const registryEntries = JSON.parse(read("schemas/registry.json")).entries.length;

test("config-inventory registry count matches the live registry", () => {
  const doc = read("docs/config-inventory.md");
  assert.ok(!/\b57[- ]entry\b|\b57 entries\b/.test(doc), "the stale 57-entry count remains");
  assert.ok(doc.includes(`${registryEntries} entries`), `must state ${registryEntries} entries`);
});

test("config-inventory no longer denies the existing config resolver", () => {
  const doc = read("docs/config-inventory.md");
  assert.ok(
    !/no suite-wide configuration loader, no `\.csm-skills\.json`/.test(doc),
    "the false 'no .csm-skills.json consumer' claim remains",
  );
  assert.match(doc, /trace-config\.mjs/);
});

test("enforcement-evaluator-spike names a script that exists", () => {
  const doc = read("docs/enforcement-evaluator-spike.md");
  assert.ok(!doc.includes("scripts/loop-guard.mjs"), "names a nonexistent script");
  assert.match(doc, /csm-build\/lib\/loop-guard\.mjs/);
  assert.ok(
    existsSync(resolve(ROOT, "csm-build/lib/loop-guard.mjs")),
    "the named script must exist",
  );
});

test("config-inventory does not mislabel csm-ddd caps as a host ceiling", () => {
  const doc = read("docs/config-inventory.md");
  assert.ok(
    !/\*\*host ceiling\*\*; CLI can only shrink/.test(doc),
    "the false narrow-only host-ceiling claim remains",
  );
  assert.ok(!/Narrow-only scan caps mirroring `DEFAULT_LIMITS`/.test(doc));
  assert.match(doc, /overridable up to the schema `maximum`/);
});

test("typed-decisions does not call the registered enforcement ids unregistered", () => {
  const doc = read("docs/typed-decisions.md");
  assert.ok(
    !/none is registered in\s+`schemas\/registry\.json`/.test(doc),
    "the stale 'none is registered' line remains",
  );
});

test("Makefile .PHONY lists the documented test targets", () => {
  const phony = (read("Makefile").match(/^\.PHONY:.*$/m) ?? [""])[0];
  for (const target of [
    "test-osv-audit",
    "test-progress-tracker",
    "regen-check",
    "test-decision-live-parity",
  ]) {
    assert.ok(phony.includes(target), `.PHONY must list ${target}`);
  }
});

const flat = (rel) => read(rel).replace(/\s+/g, " ");
const has = (rel, ...patterns) => {
  const doc = flat(rel);
  for (const pattern of patterns) assert.match(doc, pattern, `${rel} must match ${pattern}`);
};
const lacks = (rel, ...patterns) => {
  const doc = flat(rel);
  for (const pattern of patterns)
    assert.doesNotMatch(doc, pattern, `${rel} must not match ${pattern}`);
};

test("A-18: trace policy docs state the Jev, unknown-value and exit-code rules", () => {
  for (const rel of ["AGENTS.md", "docs/action-traces-and-cleanup.md"])
    has(
      rel,
      /Jev[^.]*forces `?required`?[^.]*`CSM_TRACE_ENFORCE=off`/,
      /only `--no-require-trace`/,
      /case-insensitive/,
      /unknown value[^.]*`required`/,
      /`--approach`[^.]*`VERIFIED`[^.]*`REQUIRES_REVIEW`/,
    );
});

test("B-17: the publishOutput adapter contract is documented", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /publishOutput\(\{ request, output(, signal)? \}\)/,
    /outputArtifactRefs/,
    /no-artifacts/,
    /sandbox-publication-failed/,
  );
});

test("X-Ba-1: the external anchor recipe includes the anchor domain and key", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /anchorTrustDomain: "external"/,
    /workerAnchorKey/,
    /createExternalAnchor/,
  );
});

test("X-Bb-1: ledger, session, relay and redaction rules are documented", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /ledgerKey/,
    /ledgerRunId/,
    /sessionTimeoutMs/,
    /per-relay token/,
    /worker-removal-failed/,
    /invalid-target/,
  );
  has("docs/typed-decisions.md", /decision-adapter\/redaction\.mjs/, /plus `"?none"?`/);
});

test("X-E-2: the completion supervisor doc matches the supervisor's behaviour", () => {
  lacks(
    "docs/completion-supervisor.md",
    /fail-closed and silent/,
    /own deterministic loop guard/,
    /else by matching/,
    /csm-continue(-core)?\.(js|mjs):\d/,
    /install-opencode-plugin\.mjs:\d/,
  );
  has(
    "docs/completion-supervisor.md",
    /\.agents\/state\/csm-continue\.json/,
    /status-only/,
    /budget-state-unreadable/,
    /record-unreadable/,
    /provenance\.sourcePlan/,
  );
});

test("W12/doc-enforcement-model: the completion gate is described where it runs", () => {
  has(
    "docs/enforcement-model.md",
    /closePlan/,
    /appendPlanJournal/,
    /writePlanArtifact/,
    /validatePlanArtifact` does not/,
    /empty-plan/,
    /completion-gate-required/,
    /2026-10-01T00:00:00Z/,
  );
  has("docs/enforcement-compatibility.md", /completion-gate-required/);
});

test("X-D-1: cleanup, merge and reconcile docs match wt-session", () => {
  has(
    "docs/worktree-hygiene.md",
    /diverged/,
    /git stash apply <sha>/,
    /origin\/main/,
    /exits? non-zero/,
  );
  has(
    "docs/action-traces-and-cleanup.md",
    /no landed work of its own/,
    /current process directory/,
    /pack-bootstrap\.mjs/,
  );
});

test("W29/doc-action-traces: redaction, torn tails and verifier arguments", () => {
  has(
    "docs/action-traces-and-cleanup.md",
    /trigger-based/,
    /tornTailBefore/,
    /incomplete/,
    /16 MiB/,
  );
});

test("W29/readme-guard: the owned-path commit note says to format first", () => {
  has("README.md", /In that mode the formatter only checks, so format first\./);
});

test("F-12: the README does not claim incomplete searches are reported", () => {
  lacks("README.md", /incomplete searches/);
});

test("C-15: rollout docs state the measurement and pointer rules", () => {
  has(
    "docs/rollout-policy.md",
    /non-finite or negative measurements/,
    /zero control p99/,
    /only if the fenced version was (the )?active/,
    /version-fenced/,
  );
  has("docs/config-inventory.md", /negative measurements/, /only if the fenced version was/);
});

test("C-16, W01, A-03: orchestration store docs", () => {
  has(
    "docs/config-inventory.md",
    /recon:<childRunId>:<n>/,
    /`"dispatched"` is (not|non-)/,
    /StaleFenceError[^.]*without a valid token|without a valid[^.]*token[^.]*StaleFenceError/,
    /receipt-<run>-<phase>-r<N>/,
  );
  lacks("docs/config-inventory.md", /Known pre-existing orchestrator quirk/);
});

test("X-C-4, W24, W25: config-inventory cites functions and current behaviour", () => {
  lacks(
    "docs/config-inventory.md",
    /lib\/durable-json\/index\.mjs:\d/,
    /csm-upload\/scripts\/upload\.mjs:\d/,
    /csm-autoresearch\/lib\/optimizer\/index\.mjs:\d/,
    /default stop reason `"trial_budget"`/,
    /nothing invokes them yet/,
    /Exactly two run-owned artifacts/,
    /Reports are written as `csm-autoresearch-report\/2`/,
  );
  has(
    "docs/config-inventory.md",
    /candidates_exhausted/,
    /csm-autoresearch-report\/2/,
    /date the run started/,
    /created exclusively/,
    /-test-package\.json/,
    /Reports are written as `csm-autoresearch-report\/1`/,
    /blocked before its baseline was measured, which writes `csm-autoresearch-report\/2`/,
  );
  // Ground truth: /2 only when no baseline was measured.
  assert.match(
    read("csm-autoresearch/lib/optimizer/index.mjs"),
    /csm-autoresearch-report\/\$\{measured \? 1 : 2\}/,
  );
});

test("I-19: the evaluator spike quotes the current autoresearch wording", () => {
  lacks("docs/enforcement-evaluator-spike.md", /own their score/);
  has("docs/enforcement-evaluator-spike.md", /Candidates never own their evaluator/, /scoreOutput/);
});

test("W25: the evaluator spike cites sections, and its quotes are still in the sources", () => {
  const doc = "docs/enforcement-evaluator-spike.md";
  lacks(doc, /SKILL\.md:\d/, /index\.mjs:\d/, /\(`:\d/);
  has(doc, /Core Rules/);
  const autoresearch = flat("csm-autoresearch/SKILL.md");
  for (const quote of [
    "Deterministic hard gates outrank targets, LLM proposals, and LLM judges",
    "declared threshold and all hard gates pass",
  ]) {
    assert.ok(autoresearch.includes(quote), `autoresearch SKILL.md no longer says: ${quote}`);
    assert.ok(flat(doc).includes(quote), `spike no longer quotes: ${quote}`);
  }
  const verdict = "A fail verdict on any dimension routes the run to REMEDIATE";
  assert.ok(flat("csm-deep-research/SKILL.md").includes(verdict));
  assert.ok(flat(doc).includes("routes the run to REMEDIATE"));
});

test("W25: config-inventory names the callers of the skill config adapters", () => {
  const doc = "docs/config-inventory.md";
  lacks(doc, /nothing invokes (them|the adapters) yet/i, /csm-make-tests\/SKILL\.md:\d/);
  has(doc, /`scripts\/run-orchestrator\.mjs` \(`--config`\)/, /`lib\/evals\/orchestration`/);
  // Ground truth for those sentences.
  assert.match(read("scripts/run-orchestrator.mjs"), /csm-orchestrate\/lib\/config\.mjs/);
  for (const skill of ["orchestrate", "plan", "make-tests"])
    assert.ok(read("lib/evals/orchestration/index.mjs").includes(`csm-${skill}/lib/config.mjs`));
});

test("X-A-4: the typed decisions runbook cites functions, not lines", () => {
  const doc = "docs/typed-decisions-runbook.md";
  lacks(doc, /run-orchestrator\.mjs:\d/, /decision-adapter\/index\.mjs:\d/, /index\.mjs:\d/);
  lacks(doc, /\.mjs:\d/, /\(`:\d/);
  const adapter = read("csm-orchestrate/lib/decision-adapter/index.mjs");
  for (const name of [
    "killSwitchEngaged",
    "envForcesOff",
    "DEFAULT_CIRCUIT_FAILURE_THRESHOLD",
    "circuitOpen",
  ]) {
    assert.ok(adapter.includes(name), `the adapter no longer has ${name}`);
    assert.ok(read(doc).includes(`\`${name}\``), `the runbook must name ${name}`);
  }
});

test("P0C/doc-keep-staging: release docs keep the tarball where it is needed", () => {
  has("bootstrap/publication-runbook.md", /--keep-staging/, /kept by the `--release`/);
  has("bootstrap/release-checklist.md", /--keep-staging/);
});

test("X-J-2: the publishing defect list points at the regeneration targets", () => {
  lacks("PUBLISHING-DEFECTS.md", /no Make target for regeneration/);
  has("PUBLISHING-DEFECTS.md", /make regen\b/, /make regen-check/);
});

const section = (rel, from, to) => {
  const doc = read(rel);
  const start = doc.indexOf(from);
  assert.ok(start >= 0, `${rel} has no "${from}"`);
  return doc.slice(start, doc.indexOf(to, start + from.length)).replace(/\s+/g, " ");
};

test("X-XREQ2-2: the csm-scan inventory cites names, and matches the CLI", () => {
  lacks("docs/config-inventory.md", /csm-scan\/scripts\/scan\.mjs:\d/);
  const scan = section("docs/config-inventory.md", "\n## csm-scan\n", "\n## csm-upload\n");
  assert.doesNotMatch(scan, /`:\d/);
  assert.doesNotMatch(scan, /None file-based/);
  assert.match(scan, /maxRetries/);
  const source = read("csm-scan/scripts/scan.mjs");
  for (const name of ["parseArgs", "resolveVersion", "gitCommitHash", "USAGE"]) {
    assert.ok(source.includes(name), `scan.mjs no longer has ${name}`);
    assert.ok(scan.includes(`\`${name}\``), `the inventory must name ${name}`);
  }
  assert.match(source, /resolveSkillConfig\(resolved\.effective\)/);
});

// The wrapper is run from the document, so the documented fields are the tested ones.
async function documentedWrapper(dir) {
  const block = [...read("docs/dynamic-worker-runtime.md").matchAll(/```js\n([\s\S]*?)\n```/g)]
    .map((match) => match[1])
    .find((code) => code.includes("function wrapNativeRecord"));
  assert.ok(block, "docs/dynamic-worker-runtime.md must show wrapNativeRecord");
  const schemaRuntime = pathToFileURL(resolve(ROOT, "lib/schema-runtime/index.mjs")).href;
  const file = join(dir, "wrapper.mjs");
  writeFileSync(file, block.replace("../lib/schema-runtime/index.mjs", schemaRuntime));
  return (await import(pathToFileURL(file).href)).wrapNativeRecord;
}

test("X-XREQ1-1: the documented wrapper reconciles a norms record", async (t) => {
  has("docs/dynamic-worker-runtime.md", /csm-norms\/1/, /csm-browse-evidence\/1/);
  const dir = mkdtempSync(join(tmpdir(), "csm-doc-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = realpathSync(dir);
  const wrapNativeRecord = await documentedWrapper(root);
  const schemaRegistry = await loadSchemaRegistry();
  const resolver = createArtifactResolver({ root, schemaRegistry });
  const findings = {
    generated: "2026-01-01",
    repos: [
      {
        overview: { name: "r", path: "/r" },
        deep: NORMS_PRODUCER_DESCRIPTOR.dimensions.map(({ id }) => ({
          dimension: id,
          signal: "none",
          confidence: "low",
          coverage: 0,
          findings: {},
        })),
      },
    ],
  };
  await writeNormsArtifact(findings, join(root, "NORMS.json"));
  const nativeBytes = readFileSync(join(root, "NORMS.json"));
  const childRunId = "run-doc-child";
  const reconcile = (ref) =>
    reconcileChildArtifacts({
      resolver,
      schemaRegistry,
      expectedOwner: "csm-scan",
      expectedRunId: childRunId,
      artifactRefs: [ref],
    });

  const wrapped = wrapNativeRecord({
    nativeBytes,
    path: "norms-artifact.json",
    owner: "csm-scan",
    childRunId,
    artifactId: "art-doc-child-norms",
    createdAt: "2026-01-01T00:00:00Z",
  });
  writeFileSync(join(root, "norms-artifact.json"), wrapped.bytes);
  const accepted = await reconcile(wrapped.ref);
  assert.equal(accepted.status, "resolved", JSON.stringify(accepted.failures));

  // Bare, neither the file csm-scan writes nor the record inside it is bound.
  const record = createNormsArtifact(findings);
  writeFileSync(join(root, "record.json"), JSON.stringify(record));
  for (const [path, code] of [
    ["record.json", "source-run-mismatch"],
    ["NORMS.json", "ambiguous-legacy-digest"],
  ]) {
    const digestOfFile = `sha256:${createHash("sha256")
      .update(readFileSync(join(root, path)))
      .digest("hex")}`;
    const bare = await reconcile({
      ...wrapped.ref,
      schema: "csm-norms/1",
      path,
      sourceDigest: undefined,
      digest: digestOfFile,
      fileDigest: digestOfFile,
    });
    assert.equal(bare.status, "incomplete");
    assert.deepEqual(
      bare.failures.map((entry) => entry.code),
      [code],
    );
    has("docs/dynamic-worker-runtime.md", new RegExp(code));
  }
});

test("G101/processLocal-doc: resume with an in-memory artifact resolver is documented", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /On resume[^.]*child artifact resolver[^.]*`missing`[^.]*previously validated[^.]*`INCOMPLETE`/,
    /Only a resolver that declares `processLocal: true`[^.]*its own process[^.]*durable child response/,
  );
  assert.match(read("csm-orchestrate/lib/index.mjs"), /live\?\.processLocal !== true/);
});

test("G102/runtime-doc-deltas: publication, drain and worker lifetime are documented", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /publishOutput\(\{ request, output, signal \}\)/,
    /`publishTimeoutMs` \(default 60000\)/,
    /`egressDrainTimeoutMs` \(default 5000\)/,
    /`denied` \/ `session-closed`/,
    /egress-drain-incomplete/,
    /upgrade[^.]*`CONNECT` repl[^.]*refused/,
    /`forwardMaxBytes`[^.]*`max-bytes-exceeded`/,
    /process group[^.]*`SIGINT`, `SIGTERM` or `SIGHUP`, exits or is killed/,
    /handler that never yields/,
  );
  lacks("docs/dynamic-worker-runtime.md", /publishOutput\(\{ request, output \}\)/);
  assert.equal(DEFAULT_PUBLISH_TIMEOUT_MS, 60_000);
  assert.equal(DEFAULT_EGRESS_DRAIN_MS, 5_000);
  const driver = read("scripts/run-orchestrator.mjs").replace(/\n\s*\/\/\s*/g, " ");
  assert.doesNotMatch(driver, /publishOutput\(\{ request, output \}\)/);
  assert.equal(driver.match(/publishOutput\(\{ request, output, signal \}\)/g)?.length, 3);
});

test("G102/approval-doc: single-use bypass approvals are documented", () => {
  has(
    "docs/autonomy-guide.md",
    /## Plan\/request bypass approvals/,
    /each `approvalId` authorises one spawn/i,
    /\.agents\/evidence\/orchestrator\/consumed-approvals\//,
    /relative to the working directory/,
    /`approval-consumed`[^.]*`--resume`/,
    /new `approvalId` for every attempt/,
  );
  has(
    "README.md",
    /Plan execution additionally[^#]*docs\/autonomy-guide\.md#planrequest-bypass-approvals/,
  );
  assert.match(read("scripts/run-orchestrator.mjs"), /"orchestrator", "consumed-approvals"/);
});

test("G102/redaction-list-doc: both redaction lists name pass keys and Basic values", () => {
  for (const rel of ["docs/autonomy-guide.md", "docs/typed-decisions.md"])
    has(
      rel,
      /`pass`\/`passphrase`/,
      /password assignments inside strings/,
      /`Authorization: Basic`/,
    );
  // Each claim names the redactor that does it; telemetry is not one of them.
  const value = "v".repeat(12);
  const basic = `Authorization: Basic ${value}`;
  assert.equal(redactTraceValue({ passphrase: value }).passphrase, "[REDACTED]");
  assert.equal(redactTraceValue(`password=${value}`), "password=[REDACTED]");
  assert.ok(!redactTraceValue(basic).includes(value));
  assert.equal(redactPayload({ passphrase: value }).passphrase, value);
  assert.equal(redactPayload({ note: basic }).note, basic);
  assert.ok(!JSON.stringify(redactDecisionArtifact({ pass: value, note: basic })).includes(value));
  assert.equal(redactDecisionArtifact(`password=${value}`), `password=${value}`);
  has("docs/autonomy-guide.md", /telemetry redactor does not/);
  has("docs/typed-decisions.md", /artifact writer[^.]*does not[^.]*password assignments/i);
});

test("G104/merge-condition: the shapes still written in clear are listed", () => {
  const doc = "docs/action-traces-and-cleanup.md";
  // Each shape, the list that holds it and its examples there. The examples are
  // run by the R3-1 test below; a structured shape is in the JSON list.
  const shapes = [
    ["A value with no name or trigger", "traceLog", ["<value>"]],
    ["`password is VALUE`", "traceLog", ["password is <value>"]],
    ["`cookie sid=VALUE`", "traceLog", ["cookie sid=<value>"]],
    ["`password -> VALUE`", "traceLog", ["password -> <value>"]],
    ["`<password>VALUE</password>`", "traceLog", ["<password><value></password>"]],
    ["full-width colon", "traceLog", ["password\uff1a<value>"]],
    ["percent-encoded `%3D` or `%3A`", "traceLog", ["password%3D<value>", "password%3A<value>"]],
    ['`"password" "VALUE"`', "traceLog", ['"password" "<value>"']],
    ["`maxTokens`", "traceLog", ["maxTokens: <value>"]],
    ["`privateKeys`", "traceLog", ["privateKeys: <value>"]],
    ["`session_id`", "traceLog", ["session_id=<value>"]],
    [
      "more than four dotted parts or more than 64 characters",
      "traceLog",
      ["password.a.b.c.d.e=<value>", `password_${"a".repeat(65)}=<value>`],
    ],
    ["`mysql -pVALUE`", "traceLog", ["mysql -p<value>"]],
    ['`["curl", "-u", "VALUE"]`', "traceLog.json", ['["curl", "-u", "<value>"]']],
    ["lower-case `basic:`", "traceLog", ["basic: <value>"]],
    ["a value placed before the header name", "traceLog.json", ['["<value>", "Cookie"]']],
    ["a secret used as a field name", "traceLog.json", ['{"<value>": 1}']],
    ["a user token shorter than 16 characters", "traceLog", ["https://<value>@h.invalid"]],
  ];
  const lists = exampleLists(read(doc), doc);
  for (const [shape, id, examples] of shapes) {
    const clear = lists.find((list) => list.id === id && list.kind === "clear");
    for (const example of examples)
      assert.ok(clear?.examples.includes(example), `${doc} must show ${shape}: ${example}`);
  }
  has(doc, /the rest of that field is replaced with \[REDACTED\]/);
  // As `grep -c` counts it: the phrase stands whole on one line, once.
  const phrase = "the rest of that field is replaced";
  assert.equal(
    read(doc)
      .split("\n")
      .filter((line) => line.includes(phrase)).length,
    1,
  );
  assert.equal(read(doc).split(phrase).length, 2);
});

test("X-XREQ3-1: there is one redaction paragraph, with nothing lost", () => {
  const doc = read("docs/action-traces-and-cleanup.md");
  assert.equal(doc.match(/Redaction is trigger-based/g)?.length, 1);
  has(
    "docs/action-traces-and-cleanup.md",
    /URL userinfo/,
    /secret-named fields/,
    /not a guarantee/,
    /tornTailBefore/,
  );
});

test("G106/stale-citations: the ledger write is cited by function", () => {
  lacks("docs/config-inventory.md", /ledger\.mjs:\d/);
  has("docs/config-inventory.md", /`appendLedgerRow` in `csm-make-tests\/lib\/ledger\.mjs`/);
  assert.match(
    read("csm-make-tests/lib/ledger.mjs"),
    /function appendLedgerRow[\s\S]*atomicWrite\(path, content, \{ mode: 0o600 \}\)/,
  );
});

test("G107/savecursor-doc: a claimed cursor needs its token", () => {
  has(
    "docs/config-inventory.md",
    /Once a cursor is claimed[^.]*fencing token is required[^.]*equal the issued one[^.]*missing token is refused/,
    /unclaimed cursor needs none/,
  );
  assert.match(
    read("lib/orchestration-store/index.mjs"),
    /if \(fence && providedToken !== Number\(fence\.token\)\)/,
  );
});

test("G107/browse-adapter-raw-file: the binding contract is documented", () => {
  has(
    "csm-orchestrate/SKILL.md",
    /`capture` and `readLog` bindings must return a descriptor whose `path` and `digest`[^.]*JSON artifact wrapper[^.]*resolver root/,
    /`sourceDigest`[^.]*raw file/,
  );
});

test("X3-ORCH-1: durable-terminal-child is an --approach statement", () => {
  for (const rel of ["README.md", "csm-orchestrate/SKILL.md"]) {
    has(
      rel,
      /`--approach`[^.]*`durable-terminal-child`/,
      /`--plan`[^.]*`--request`[^.]*`--resume`[^.]*again[^.]*new `approvalId`[^.]*`approval-consumed`/,
    );
    lacks(rel, /`--resume`; a session that ran and ended/);
  }
  has("README.md", /\]\(docs\/autonomy-guide\.md#planrequest-bypass-approvals\)/);
});

const familiesMatching = (text) =>
  SECRET_TOKEN_FAMILIES.filter((f) => f.re.test(text)).map((f) => f.name);

const kept = (text) => assert.equal(redactArtifactValue(text), text);

test("X3-ORCH-2: the command-line password limits match the redactor", () => {
  has("csm-scan/SKILL.md", /only if the text also matches a token family/);
  const lists = exampleLists(read("csm-scan/SKILL.md"), "csm-scan");
  for (const [kind, ...examples] of [
    [
      "hidden",
      "tool --password=<value>",
      "mysql -p<value> db",
      'sh -c "tool --password <word>"',
      "tool --password <word> -h db",
      "tool --password \\<newline>  <word> extra",
      '["tool", "--password", "<word>"]',
    ],
    [
      "clear",
      "tool --password <word> extra",
      "tool --password<newline><value>",
      '"--password" "<value>"',
      "args:<newline>  - --password<newline>  - <value>",
      "mysql -p<4 digits>:<4 digits>",
    ],
  ])
    for (const example of examples)
      assert.ok(
        lists.some((list) => list.kind === kind && list.examples.includes(example)),
        `csm-scan/SKILL.md does not list as ${kind}: ${example}`,
      );
  lacks(
    "csm-scan/SKILL.md",
    /or another option\)/,
    /given to `--password` as a separate word is redacted/,
    /but are not reported as security findings/,
    /redacted whatever follows/,
    /is read as a variable reference and kept/,
    /is redacted only up to/,
  );

  const pw = "hunter";
  const long = "Abcdefghijklmnop";
  const gone = (text) =>
    assert.ok(!redactArtifactValue(text).includes(pw), `expected redacted: ${text}`);

  // Letters-only values that the text says can remain.
  for (const after of [" extra", " > log", " # note", " \\\n  --x"])
    kept(`tool --password ${pw}${after}`);
  // A closing quote or backtick around the command ends the value.
  for (const after of ['"', "'", "`", "` to start"]) gone(`tool --password ${pw}${after}`);
  gone(`sh -c "tool --password ${pw}"`);
  kept("docker run --name mysql -p3306:3306");
  kept(`tool --password \\"${pw}\\"`);
  for (const c of [".", ",", ":", "/", "?"]) kept(`tool --password ${pw}${c}x extra`);
  // Values that are not plain can remain wholly or partly.
  kept(`tool --password "$${pw}"`);
  kept(`mysql -p$${pw}`);
  kept(`tool --password {${pw}1}`);
  for (const stop of Array.from("()<>\"'`"))
    assert.ok(redactArtifactValue(`tool --password ${pw}1${stop}tail`).includes(`${stop}tail`));
  assert.ok(redactArtifactValue(`tool --password='$abc ${pw}' x`).includes(pw));
  // An email-shaped part is redacted first and can leave the rest behind.
  assert.ok(redactArtifactValue(`mysql -p@${pw}.example#tail db`).includes("#tail"));

  // Plain values that the text says are redacted.
  for (const value of [pw, ...Array.from("1!@#%^*+=~_.,:/?-", (c) => `${pw}${c}x`)]) {
    for (const text of [
      `mysql -p${value} db`,
      `tool --password=${value} extra`,
      `sh -c "tool --password=${value}"`,
      `tool --password "${value}" extra`,
      `tool --password '${value}' extra`,
      ...["", "  ", ";ls", " && ls", " | x", " --host h", " -h"].map(
        (t) => `tool --password ${value}${t}`,
      ),
    ])
      gone(text);
  }
  for (const c of Array.from("1!@#%^*+=~_")) gone(`tool --password ${pw}${c}x extra`);

  // Only spaces or tabs may separate the option from a value the text promises to redact.
  for (const gap of ["\t", "    ", " \t "]) {
    gone(`tool --password${gap}${pw}1 extra`);
    gone(`tool --password${gap}"${pw}" extra`);
  }
  gone(`"--password ${pw}1"`);
  // A `\\` continuation and quoted list text are followed; other separators are not.
  for (const value of [`${pw}1`, `"${pw}1"`, pw]) gone(`tool --password \\\n  ${value} extra`);
  gone(`CMD ["tool", "--password", "${pw}1"]`);
  gone(`["tool","--password","${pw}1"]`);
  assert.ok(!redactArtifactValue(["tool", "--password", pw]).includes(pw));
  kept(`tool --password\n${pw}1`);
  kept(`"--password" "${pw}1"`);
  kept(`'--password' ${pw}1`);
  kept(`args:\n  - --password\n  - ${pw}1`);
  // "Ends the command" needs an option that starts with an ASCII letter.
  for (const after of [" -h x", " --host x", " -H", "\t-h"]) gone(`tool --password ${pw}${after}`);
  for (const after of [" -1", " -- x", " -", " --1x", " -_x"])
    kept(`tool --password ${pw}${after}`);

  assert.deepEqual(familiesMatching(`tool --password "${long}"`), ["Generic Token"]);
  assert.deepEqual(familiesMatching(`tool --password "$${long}"`), ["Generic Token"]);
  assert.deepEqual(familiesMatching(`tool --password ${pw}1`), []);
});

const bothRedactors = (text) => redactSecretValues(redactTraceValue(text));

test("FU-109: the documented trace redaction matches redactTraceValue", () => {
  // The other two documents quote one example of each kind from the checked
  // lists and point to them.
  const lists = exampleLists(read("docs/dynamic-worker-runtime.md"), "dynamic-worker-runtime");
  const listed = (kind, example) =>
    lists.some(
      (list) =>
        list.id === "redactTraceValue" && list.kind === kind && list.examples.includes(example),
    );
  for (const rel of ["docs/typed-decisions.md", "docs/autonomy-guide.md"]) {
    has(rel, /dynamic-worker-runtime\.md#what-the-redactors-replace/);
    for (const [kind, example] of [
      ["hidden", "password: <value>"],
      ["clear", "pwd=<value>"],
    ]) {
      has(rel, new RegExp(`\`${example}\``));
      assert.ok(listed(kind, example), `${example} is not a checked ${kind} example`);
    }
  }
  // Built at run time, so that no secret-shaped literal is committed.
  const value = "v".repeat(12);
  const hidden = (text) => assert.ok(!redactTraceValue(text).includes(value), text);
  for (const name of ["password", "api_key", "token"]) hidden(`${name}: ${value}`);
  hidden(`secret=${value}`);
  hidden(`tool --token ${value}`);
  // "ordinary words after such a name are redacted too"
  assert.equal(redactTraceValue(["password", "required"].join(": ")), "password: [REDACTED]");
  // The driver's console line runs both redactors, in this order.
  has("docs/dynamic-worker-runtime.md", /`redactTraceValue` and then `redactSecretValues`/);
  for (const text of [`password: ${value}`, `token=${value}`, `secret: ${value}`])
    assert.ok(!bothRedactors(text).includes(value), text);
  for (const text of [
    ...["access_token", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "private_key"].map(
      (name) => `${name}=${value}`,
    ),
    ...["credentials", "session"].map((name) => `${name}=${value}`),
    ...["client_secret", "auth", "pass", "cookie", "jwt"].map((name) => `${name}: ${value}`),
    `pwd=${value}`,
    `token="${value}"`,
    JSON.stringify({ token: value }),
  ])
    assert.equal(bothRedactors(text), text);
  assert.ok(bothRedactors(`secret: ab ${value}`).endsWith(` ${value}`));
  // Forms that redactTraceValue leaves inside a string.
  for (const [name, separator] of [
    ["pwd", "="],
    ["pass", ": "],
  ]) {
    const text = `${name}${separator}${value}`;
    assert.equal(redactTraceValue(text), text);
  }
});

// Documents that show what a redactor or filter does as example lists. Each list
// is read from the document and run, so that none of it can drift from the code.
const REDACTION_EXAMPLE_DOCS = [
  "docs/dynamic-worker-runtime.md",
  "docs/action-traces-and-cleanup.md",
];
// The trace redactor is not exported: write one entry to a log of the test's
// own, which is removed again, and read the stored line back.
async function storedTraceLine(fields) {
  const dir = mkdtempSync(join(tmpdir(), "csm-doc-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const entry = { runId: "r", actor: "a", action: "b", target: "t", outcome: "o" };
    await appendTrace({ justification: "j", ...entry, ...fields }, { file });
    return readFileSync(file, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// Whether each id's function hid the placeholder values, or left the last one.
const judge = (output, values) => ({
  hidden: values.length > 0 && values.every((value) => !sharesRun(output, value)),
  clear: values.length > 0 && output.includes(values.at(-1)),
});
const textOutcome = (redact) => (input, values) => judge(redact(input), values);
const flagOutcome = (removed) => (input, values) => {
  const hidden = removed(input, values);
  return { hidden, clear: !hidden };
};
const envName = (input) => input.slice(0, input.indexOf("="));
const CONTAINER = {
  mounts: [],
  repoDigests: [],
  network: "none",
  networks: [],
  capDrop: ["ALL"],
  capAdd: [],
  securityOpt: ["no-new-privileges"],
  init: true,
  rootFilesystem: "read-only",
};
// The value of the named variable, repeated in a text that no pattern matches,
// on a console line and in a trace value.
const environmentOutcome = (input, values) => {
  const name = envName(input);
  const before = process.env[name];
  process.env[name] = input.slice(name.length + 1);
  try {
    const text = `got ${process.env[name]}`;
    const outputs = [consoleLine(text), redactTraceValue(text, "", environmentSecrets())];
    return {
      hidden: values.length > 0 && outputs.every((output) => !sharesRun(output, values.at(-1))),
      clear: outputs.every((output) => output.includes(values.at(-1))),
    };
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
};
const REDACTION_IDS = {
  environmentSecrets: environmentOutcome,
  consoleLine: textOutcome(consoleLine),
  redactTraceValue: textOutcome((text) => redactTraceValue(text)),
  redactSecretValues: textOutcome(redactSecretValues),
  traceLog: async (input, values) => judge(await storedTraceLine({ justification: input }), values),
  "traceLog.json": async (input, values) =>
    judge(await storedTraceLine({ detail: JSON.parse(input) }), values),
  "redactTraceValue.key": flagOutcome((key) => redactTraceValue({ [key]: "v" })[key] !== "v"),
  scrubChildEnv: flagOutcome((input) => {
    const name = envName(input);
    return !Object.hasOwn(scrubChildEnv({ [name]: input.slice(name.length + 1) }), name);
  }),
  credentialsNone: flagOutcome(
    (input) => attestDockerWorker({ ...CONTAINER, env: [input] }).credentialsNone === false,
  ),
};

const PLACEHOLDER =
  /<(?:value|(\d+) (letters and digits|capital letters and digits|hex digits|digits))>/g;
const ALPHABETS = {
  "letters and digits": "q7Zk2Wm9Xv4Rt6Yb",
  "capital letters and digits": "Q7ZK2WM9XV4RT6YB",
  "hex digits": "9f3a7c1e5b8d2064",
  digits: "8530174926",
};

// Built at run time, so that no secret-shaped literal is committed. Each
// placeholder of an example gets its own stretch of the alphabet.
function expand(example) {
  const values = [];
  const input = example.replace(PLACEHOLDER, (_, length, kind = "letters and digits") => {
    const alphabet = ALPHABETS[kind];
    const size = Number(length ?? 12);
    const from = values.length * 5;
    const value = alphabet
      .repeat(Math.ceil((from + size) / alphabet.length))
      .slice(from, from + size);
    values.push(value);
    return value;
  });
  return { input, values };
}

// True when any four characters in a row of the value are still in the output.
function sharesRun(output, value) {
  for (let at = 0; at + 4 <= value.length; at += 1)
    if (output.includes(value.slice(at, at + 4))) return true;
  return false;
}

function exampleLists(text, rel) {
  const lists = [
    ...text.matchAll(
      /^<!-- redaction-examples: (\S+) (hidden|clear) -->\n([\s\S]*?)^<!-- \/redaction-examples -->$/gm,
    ),
  ];
  const markers = text.split("<!-- redaction-examples").length - 1;
  assert.equal(lists.length, markers, `${rel}: a redaction-examples marker is malformed`);
  return lists.map(([, id, kind, body]) => {
    const lines = body.split("\n").filter((line) => line.trim() !== "");
    const examples = lines
      .filter((line) => !/^\s/.test(line))
      .map((line) => {
        const item = /^- `([^`]+)`/.exec(line);
        assert.ok(item, `${rel}: ${id} ${kind}: item without a backticked input: ${line}`);
        return item[1];
      });
    assert.ok(examples.length > 0, `${rel}: ${id} ${kind}: empty list`);
    return { id, kind, examples };
  });
}

test("R3-1: every redaction example in the documents behaves as listed", async () => {
  const wrong = [];
  for (const rel of REDACTION_EXAMPLE_DOCS) {
    const lists = exampleLists(read(rel), rel);
    assert.ok(lists.length > 0, `${rel}: no example list`);
    for (const { id, kind, examples } of lists) {
      assert.ok(Object.hasOwn(REDACTION_IDS, id), `${rel}: unknown example id ${id}`);
      for (const example of examples) {
        const { input, values } = expand(example);
        const outcome = await REDACTION_IDS[id](input, values);
        if (!outcome[kind]) wrong.push(`${id} ${kind}: ${example}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

// The names a redaction passage gives for its rules, by the file that holds them.
const REDACTION_SYMBOLS = {
  "docs/dynamic-worker-runtime.md": {
    "csm-orchestrate/lib/recovery.mjs": [
      "redactTraceValue",
      "SECRET_SHAPES",
      "PREFIXED_SHAPES",
      "ASSIGNED_VALUES",
      "SECRET_KEY",
      "redactLine",
      "redactText",
    ],
    "csm-orchestrate/lib/telemetry.mjs": ["redactSecretValues", "SECRET_VALUE_PATTERNS"],
    "csm-orchestrate/lib/decision-adapter/artifact.mjs": [
      "STRING_RULES",
      "CREDENTIAL_KEY_RE",
      "HEADER_NAME_RE",
    ],
    "csm-orchestrate/lib/index.mjs": ["redact"],
    "csm-orchestrate/lib/env-scrub.mjs": [
      "scrubChildEnv",
      "SENSITIVE_ENV_PATTERNS",
      "BENIGN_ENV_NAMES",
      "URL_USERINFO",
      "URL_PASSWORD_START",
    ],
    "csm-orchestrate/lib/docker-worker-provider.mjs": [
      "envEntryHasCredential",
      "CREDENTIAL_ENV_SEGMENTS",
      "CREDENTIAL_ENV_SUBSTRINGS",
      "BENIGN_ENV_NAMES",
      "URL_USERINFO_RE",
    ],
    "scripts/run-orchestrator.mjs": ["consoleLine"],
  },
  "docs/action-traces-and-cleanup.md": {
    "scripts/lib/trace-log.mjs": [
      "redactString",
      "redact",
      "TRIGGERS",
      "WORD",
      "SEPARATOR",
      "KEY_RE",
      "PLAIN_KEY_WORDS",
      "MAX_KEY_NAME",
      "isPlainKeyName",
      "FLAG_TOKEN",
      "FLAG_RE",
      "FLAG_ONLY_RE",
      "WORD_RE",
      "BARE_NAME_RE",
      "VALUE_KEY_RE",
      "CREDENTIAL_NAME_KEY_RE",
      "NO_VALUE_RE",
      "URL_PASSWORD_RE",
      "URL_TOKEN_RE",
      "USER_PART_RE",
      "beforeUserinfo",
      "triggerEnd",
      "isSecretFlag",
      "isSecretName",
      "isCredentialName",
      "RECORD_FIELDS",
    ],
  },
};

test("R3-1: every symbol a redaction passage names exists", () => {
  assert.deepEqual(Object.keys(REDACTION_SYMBOLS).toSorted(), REDACTION_EXAMPLE_DOCS.toSorted());
  const wrong = [];
  for (const [doc, sources] of Object.entries(REDACTION_SYMBOLS)) {
    const text = read(doc);
    for (const [source, symbols] of Object.entries(sources)) {
      const code = read(source);
      for (const symbol of symbols) {
        if (!new RegExp(`(?:const|let|function) ${symbol}\\b`).test(code))
          wrong.push(`${source} does not declare ${symbol}`);
        if (!text.includes(`\`${symbol}\``)) wrong.push(`${doc} does not name ${symbol}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("V10b: the trace passage names the plugin as a writer that does not redact", () => {
  const doc = read("docs/action-traces-and-cleanup.md").replace(/\s+/g, " ");
  assert.ok(
    doc.includes(
      "`scripts/opencode-plugin/csm-continue.js` appends with its own `appendFileSync` " +
        "to the file that `traceTarget` in the same script returns",
    ),
    "the passage no longer names the plugin as a writer that does not redact",
  );
  assert.ok(doc.includes("The function calls neither `redact` nor `redactString`"));
  assert.ok(!doc.includes("Trace records are redacted before they are written."));
  assert.ok(!doc.includes("appends to the same log"));
});

// The inputs are fixed here so that a changed one is noticed; what is written
// for each is read from the document.
test("R5-T1: the named trace inputs are written as the document says", async () => {
  const doc = read("docs/action-traces-and-cleanup.md");
  const block = /^<!-- redaction-written -->\n([\s\S]*?)^<!-- \/redaction-written -->$/m.exec(doc);
  assert.ok(block, "no redaction-written block");
  const items = block[1]
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const item = /^- In the (text|value) `([^`]+)`,.* what is written is `([^`]+)`\.$/.exec(line);
      assert.ok(item, `unreadable item: ${line}`);
      return { kind: item[1], input: item[2], written: item[3], line };
    });
  assert.deepEqual(
    items.map(({ kind, input }) => `${kind} ${input}`),
    [
      "text password: <value>, 12 tests passed",
      'value {"result": "12 tests passed", "note": "password: <value>"}',
      "text 12 tests passed",
      "value [12, true, null]",
      'value {"__proto__": 1, "b": "plain"}',
      "value new Date(0)",
      'value { toJSON: () => "password: <value>" }',
      'value new String("password: <value>")',
      'value Buffer.from("plain")',
      'value Object.assign(Object.create({ name: "Cookie" }), { value: "<value>" })',
      'value { password: "<value>", toJSON() { return { v: this.password }; } }',
    ],
  );
  assert.match(items[0].line, /the rest of that field is replaced with \[REDACTED\]/);
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const word = () =>
    Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join("");
  // The inputs that are not JSON, built from the text the document shows.
  const built = {
    "value new Date(0)": () => new Date(0),
    'value { toJSON: () => "password: <value>" }': (secret) => ({
      toJSON: () => `password: ${secret}`,
    }),
    'value new String("password: <value>")': (secret) => new String(`password: ${secret}`),
    'value Buffer.from("plain")': () => Buffer.from("plain"),
    'value Object.assign(Object.create({ name: "Cookie" }), { value: "<value>" })': (secret) =>
      Object.assign(Object.create({ name: "Cookie" }), { value: secret }),
    'value { password: "<value>", toJSON() { return { v: this.password }; } }': (secret) => ({
      password: secret,
      toJSON() {
        return { v: this.password };
      },
    }),
  };
  for (const { kind, input, written } of items) {
    for (let run = 0; run < (input.includes("<value>") ? 200 : 1); run += 1) {
      const secret = word();
      const given = input.replaceAll("<value>", secret);
      if (kind === "text") {
        const stored = JSON.parse(await storedTraceLine({ justification: given }));
        assert.equal(stored.justification, written, input);
      } else {
        const make = built[`value ${input}`];
        const detail = make ? make(secret) : JSON.parse(given);
        const stored = JSON.parse(await storedTraceLine({ detail }));
        assert.equal(JSON.stringify(stored.detail), written.replaceAll("<value>", secret), input);
      }
    }
  }
});

const namesFile = (sentence, file) =>
  sentence.includes(`\`${file}\``) || sentence.includes(`\`${file.split("/").at(-1)}\``);

// A definition sentence of a redaction passage is one that names, in backticks,
// a source file the symbol map lists for that document (by path or file name).
test("R5-T2: every name in a definition sentence is declared in the code", () => {
  const wrong = [];
  for (const [doc, sources] of Object.entries(REDACTION_SYMBOLS)) {
    const sentences = read(doc)
      .split(/\n\s*\n/)
      .flatMap((paragraph) => paragraph.replace(/\s+/g, " ").split(/(?<=\.) (?=[A-Z`])/));
    const files = Object.keys(sources);
    // Without this, a definition sentence that lost its file would be skipped
    // while another mention of the file kept the check green.
    for (const file of files)
      if (
        !sentences.some(
          (sentence) =>
            namesFile(sentence, file) && sources[file].some((s) => sentence.includes(`\`${s}\``)),
        )
      )
        wrong.push(`${doc}: no definition sentence names ${file} with one of its symbols`);
    const code = files.map(read).join("\n");
    for (const sentence of sentences.filter((s) => files.some((file) => namesFile(s, file))))
      for (const [, name] of sentence.matchAll(/`([A-Za-z_$][\w$]*)`/g))
        if (
          !new RegExp(`(?:const|let|function|class) ${name.replaceAll("$", "\\$")}\\b`).test(code)
        )
          wrong.push(`${doc}: ${name} is not declared in ${files.join(", ")}`);
  }
  assert.deepEqual(wrong, []);
});
