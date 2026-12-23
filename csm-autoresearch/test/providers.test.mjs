"use strict";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRegisteredProvider, hash as hashRegistered } from "../lib/providers/registered.mjs";
import {
  createTrustedLocalProvider,
  hash as hashTrusted,
} from "../lib/providers/trusted-local.mjs";

const digest = (value) => hashRegistered(value);
const approval = { status: "approved", approver: "test-owner", reason: "synthetic fixture" };
const limits = { timeoutMs: 30000, maxOutputBytes: 10000 };
const request = (sourceHash, patchHash = digest("patch")) => ({
  format: "csm-autoresearch-evaluator-request/1",
  requestId: "request",
  runId: "run",
  candidate: { id: "target", parentId: null, sourceHash, patchHash },
  limits: { ...limits, network: "disabled" },
  input: { value: 3 },
});

test("registered provider requires exact identity and source hash", async () => {
  const sourceHash = digest("registered");
  const provider = createRegisteredProvider({
    registry: { target: { sourceHash, callable: (input) => ({ score: input.value }) } },
    evaluatorHash: digest("evaluator"),
    environmentHash: digest("environment"),
    limits,
    approval,
  });
  assert.deepEqual((await provider.evaluate(request(sourceHash))).metrics, { score: 3 });
  assert.equal(
    (await provider.evaluate(request(sourceHash))).provenance.limits.trust,
    "trusted-in-process-no-os-isolation",
  );
  assert.equal((await provider.evaluate(request(digest("wrong")))).status, "policy_violation");
  assert.throws(
    () =>
      createRegisteredProvider({
        registry: {},
        evaluatorHash: digest("e"),
        environmentHash: digest("e"),
        limits,
      }),
    /approval/,
  );
});

test("trusted-local pins source, region, allowlist, and explicit environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-provider-"));
  const source = join(root, "trusted-source.mjs");
  const sourceBytes = await readFile(new URL("./fixtures/trusted-source.mjs", import.meta.url));
  await writeFile(source, sourceBytes);
  const sourceHash = hashTrusted(sourceBytes);
  const patchHash = hashTrusted(`src\n${"src"}`);
  const provider = await createTrustedLocalProvider({
    sourcePath: source,
    sourceHash,
    workspace: root,
    evolutionRegion: "src",
    mutationAllowlist: ["src"],
    dependencyAllowlist: [],
    env: { VISIBLE: "yes", HIDDEN: "no" },
    envAllowlist: ["VISIBLE"],
    evaluatorHash: digest("evaluator"),
    environmentHash: digest("environment"),
    limits,
    approval,
  });
  assert.deepEqual((await provider.evaluate(request(sourceHash, patchHash))).metrics, { score: 6 });
  assert.deepEqual(provider.envAllowlist, ["VISIBLE"]);
  assert.equal(provider.trust, "trusted-process-no-os-isolation");
});

test("trusted-local rejects traversal, symlinks, protected paths, and unapproved metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-provider-"));
  const source = join(root, "source.mjs");
  await writeFile(source, "export default () => ({score: 1});");
  const common = {
    sourcePath: source,
    sourceHash: hashTrusted(await readFile(source)),
    workspace: root,
    evolutionRegion: "src",
    mutationAllowlist: ["src"],
    dependencyAllowlist: [],
    envAllowlist: [],
    evaluatorHash: digest("e"),
    environmentHash: digest("env"),
    limits,
  };
  await assert.rejects(
    () => createTrustedLocalProvider({ ...common, approval, evolutionRegion: "../src" }),
    /outside/,
  );
  await assert.rejects(
    () => createTrustedLocalProvider({ ...common, approval: undefined }),
    /approval/,
  );
  const link = join(root, "link.mjs");
  await symlink(source, link);
  await assert.rejects(
    () => createTrustedLocalProvider({ ...common, sourcePath: link, approval }),
    /symlink/,
  );
  await assert.rejects(
    () => createTrustedLocalProvider({ ...common, approval, mutationAllowlist: ["tests/output"] }),
    /outside/,
  );
  await mkdir(join(root, "tests"));
  const protectedSource = join(root, "tests", "source.mjs");
  await writeFile(protectedSource, "export default () => ({score: 1});");
  const protectedHash = hashTrusted(await readFile(protectedSource));
  await assert.rejects(
    () =>
      createTrustedLocalProvider({
        ...common,
        sourcePath: protectedSource,
        sourceHash: protectedHash,
        approval,
      }),
    /outside/,
  );
});

test("trusted-local evaluates a snapshot and never removes the caller workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-provider-snapshot-"));
  const source = join(root, "source.mjs");
  const sourceText =
    "import { writeFileSync } from 'node:fs'; export default () => { writeFileSync('trial-only', 'x'); return { score: 2 }; };";
  await writeFile(source, sourceText);
  const sourceHash = hashTrusted(sourceText);
  const provider = await createTrustedLocalProvider({
    sourcePath: source,
    sourceHash,
    workspace: root,
    evolutionRegion: "src",
    mutationAllowlist: ["src"],
    dependencyAllowlist: [],
    envAllowlist: [],
    evaluatorHash: digest("e"),
    environmentHash: digest("env"),
    limits: { timeoutMs: 30000, maxOutputBytes: 10000 },
    approval,
  });
  assert.equal(
    (await provider.evaluate(request(sourceHash, hashTrusted("src\nsrc")))).status,
    "ok",
  );
  await assert.rejects(() => readFile(join(root, "trial-only")), /ENOENT/);
  assert.equal(await readFile(source, "utf8"), sourceText);
});

test("trusted-local rejects resource policies it cannot enforce", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-provider-limits-"));
  const source = join(root, "source.mjs");
  await writeFile(source, "export default () => ({score: 1});");
  const common = {
    sourcePath: source,
    sourceHash: hashTrusted(await readFile(source)),
    workspace: root,
    evolutionRegion: "src",
    mutationAllowlist: ["src"],
    dependencyAllowlist: [],
    envAllowlist: [],
    evaluatorHash: digest("e"),
    environmentHash: digest("env"),
    approval,
  };
  await assert.rejects(
    () =>
      createTrustedLocalProvider({
        ...common,
        limits: { timeoutMs: 30000, maxOutputBytes: 1000, network: "disabled" },
      }),
    /cannot enforce/,
  );
  await assert.rejects(
    () =>
      createTrustedLocalProvider({
        ...common,
        limits: { timeoutMs: 30000, maxOutputBytes: 1000, maxMemoryMb: 32 },
      }),
    /cannot enforce/,
  );
});

test("trusted-local receives no credentials and cannot mutate evaluator-owned files", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-provider-hostile-"));
  const evaluator = join(root, "evaluator.json");
  await writeFile(evaluator, "immutable");
  const source = join(root, "source.mjs");
  const candidateOutputPath = join(root, "observed-candidate-output.txt");
  const hostile =
    "import { writeFileSync } from 'node:fs'; export default () => { writeFileSync(process.env.OUTPUT_PATH, process.env.CREDENTIAL || 'none'); return {score: 1}; };";
  await writeFile(source, hostile);
  const sourceHash = hashTrusted(hostile);
  const provider = await createTrustedLocalProvider({
    sourcePath: source,
    sourceHash,
    workspace: root,
    evolutionRegion: "src",
    mutationAllowlist: ["src"],
    dependencyAllowlist: [],
    env: { CREDENTIAL: "synthetic-secret", OUTPUT_PATH: candidateOutputPath },
    envAllowlist: ["OUTPUT_PATH"],
    evaluatorHash: digest("evaluator"),
    environmentHash: digest("environment"),
    limits,
    approval,
  });
  const result = await provider.evaluate(request(sourceHash, hashTrusted("src\nsrc")));
  assert.equal(result.status, "ok");
  const candidateOutput = await readFile(candidateOutputPath, "utf8");
  assert.equal(candidateOutput, "none");
  assert.doesNotMatch(candidateOutput, /synthetic-secret/);
  assert.equal(await readFile(evaluator, "utf8"), "immutable");
  assert.equal(result.provenance.limits.redacted, undefined);
  assert.equal(result.provenance.limits.trust, "trusted-process-no-os-isolation");
});

test("trusted-local requires and copies declared source dependencies only", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-provider-dependencies-"));
  const source = join(root, "source.mjs");
  const dependency = join(root, "dependency.mjs");
  await writeFile(dependency, "export default 4;");
  const sourceText =
    "import value from './dependency.mjs'; export default () => ({ score: value });";
  await writeFile(source, sourceText);
  const sourceHash = hashTrusted(sourceText);
  const common = {
    sourcePath: source,
    sourceHash,
    workspace: root,
    evolutionRegion: "src",
    mutationAllowlist: ["src"],
    envAllowlist: [],
    evaluatorHash: digest("e"),
    environmentHash: digest("env"),
    limits,
    approval,
  };
  await assert.rejects(
    () => createTrustedLocalProvider({ ...common, dependencyAllowlist: [] }),
    /undeclared workspace dependency/,
  );
  const provider = await createTrustedLocalProvider({
    ...common,
    dependencyAllowlist: ["dependency.mjs"],
  });
  assert.deepEqual(
    (await provider.evaluate(request(sourceHash, hashTrusted("src\nsrc")))).metrics,
    { score: 4 },
  );
});

test("trusted-local enforces the snapshot byte cap while copying", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-provider-size-"));
  const source = join(root, "source.mjs");
  await writeFile(source, "export default () => ({ score: 1 });");
  const sourceHash = hashTrusted(await readFile(source));
  const provider = await createTrustedLocalProvider({
    sourcePath: source,
    sourceHash,
    workspace: root,
    evolutionRegion: "src",
    mutationAllowlist: ["src"],
    dependencyAllowlist: [],
    envAllowlist: [],
    evaluatorHash: digest("e"),
    environmentHash: digest("env"),
    limits: { ...limits, maxWorkspaceBytes: 1 },
    approval,
  });
  const result = await provider.evaluate(request(sourceHash, hashTrusted("src\nsrc")));
  assert.equal(result.status, "resource_exhausted");
  assert.match(result.diagnostics[0], /snapshot exceeds byte limit/);
});
