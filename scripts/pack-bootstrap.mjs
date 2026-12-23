#!/usr/bin/env node
"use strict";

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { O_CREAT, O_NOFOLLOW, O_RDONLY, O_TRUNC, O_WRONLY } from "node:constants";
import {
  chmod,
  mkdir,
  mkdtemp,
  lstat,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import skillManifest from "../bootstrap/skill-manifest.json" with { type: "json" };
import { keep, makeSessionTempDir, unregister } from "./lib/temp-registry.mjs";

const execFileAsync = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bootstrapDir = join(root, "bootstrap");
const fixedTime = new Date("2026-08-18T00:00:00.000Z");
const skillDirs = skillManifest.skills;

function assertSkillManifest() {
  if (
    skillManifest.schema !== "csm-skill-manifest/1" ||
    skillManifest.version !== 1 ||
    skillManifest.contentDigest !== "sha256" ||
    !skillManifest.compatibility ||
    !skillManifest.permissions ||
    !skillManifest.entrypoints ||
    !skillManifest.eval ||
    !skillManifest.trace ||
    new Set(skillManifest.skills).size !== skillManifest.skills.length
  )
    throw new Error("skill manifest is malformed");
  return true;
}

assertSkillManifest();

const mapping = {
  skills: skillDirs.map((name) => ({
    src: join(name, "SKILL.md"),
    dest: join("payload", "skills", name, "SKILL.md"),
  })),
  supportingFiles: [
    {
      src: join("csm-scan", "scripts", "scan.mjs"),
      dest: join("payload", "skills", "csm-scan", "scripts", "scan.mjs"),
    },
    {
      src: join("csm-scan", "lib", "config.mjs"),
      dest: join("payload", "skills", "csm-scan", "lib", "config.mjs"),
    },
    {
      srcDir: join("csm-scan", "lib", "scan"),
      destDir: join("payload", "skills", "csm-scan", "lib", "scan"),
    },
    {
      srcDir: join("csm-scan", "schemas"),
      destDir: join("payload", "skills", "csm-scan", "schemas"),
    },
    {
      src: join("csm-ddd", "scripts", "ddd.mjs"),
      dest: join("payload", "skills", "csm-ddd", "scripts", "ddd.mjs"),
    },
    {
      src: join("csm-ddd", "producer.json"),
      dest: join("payload", "skills", "csm-ddd", "producer.json"),
    },
    {
      srcDir: join("csm-ddd", "lib", "ddd"),
      destDir: join("payload", "skills", "csm-ddd", "lib", "ddd"),
    },
    {
      srcDir: join("csm-ddd", "schemas"),
      destDir: join("payload", "skills", "csm-ddd", "schemas"),
    },
    {
      src: join("csm-upload", "scripts", "upload.mjs"),
      dest: join("payload", "skills", "csm-upload", "scripts", "upload.mjs"),
    },
    {
      srcDir: join("csm-browse", "lib"),
      destDir: join("payload", "skills", "csm-browse", "lib"),
    },
    {
      srcDir: join("csm-browse", "schemas"),
      destDir: join("payload", "skills", "csm-browse", "schemas"),
    },
    {
      srcDir: join("csm-upload", "lib"),
      destDir: join("payload", "skills", "csm-upload", "lib"),
    },
    {
      srcDir: join("csm-upload", "schemas"),
      destDir: join("payload", "skills", "csm-upload", "schemas"),
    },
    {
      srcDir: join("csm-make-tests", "references"),
      destDir: join("payload", "skills", "csm-make-tests", "references"),
    },
    {
      srcDir: join("csm-make-tests", "schemas"),
      destDir: join("payload", "skills", "csm-make-tests", "schemas"),
    },
    {
      srcDir: join("csm-make-tests", "lib"),
      destDir: join("payload", "skills", "csm-make-tests", "lib"),
    },
    {
      src: join("csm-make-tests", "producer.json"),
      dest: join("payload", "skills", "csm-make-tests", "producer.json"),
    },
    {
      srcDir: join("csm-review-python", "artifact"),
      destDir: join("payload", "skills", "csm-review-python", "artifact"),
    },
    {
      srcDir: join("csm-autoresearch", "lib"),
      destDir: join("payload", "skills", "csm-autoresearch", "lib"),
    },
    {
      srcDir: join("csm-autoresearch", "schemas"),
      destDir: join("payload", "skills", "csm-autoresearch", "schemas"),
    },
    {
      src: join("csm-orchestrate", "index.mjs"),
      dest: join("payload", "skills", "csm-orchestrate", "index.mjs"),
    },
    {
      src: join("csm-orchestrate", "capabilities.json"),
      dest: join("payload", "skills", "csm-orchestrate", "capabilities.json"),
    },
    {
      src: join("csm-orchestrate", "decision-points.json"),
      dest: join("payload", "skills", "csm-orchestrate", "decision-points.json"),
    },
    {
      srcDir: join("csm-orchestrate", "lib"),
      destDir: join("payload", "skills", "csm-orchestrate", "lib"),
    },
    {
      srcDir: join("csm-orchestrate", "schemas"),
      destDir: join("payload", "skills", "csm-orchestrate", "schemas"),
    },
    {
      srcDir: join("csm-orchestrate", "output"),
      destDir: join("payload", "skills", "csm-orchestrate", "output"),
    },
    {
      srcDir: join("csm-bdd-tdd", "schemas"),
      destDir: join("payload", "skills", "csm-bdd-tdd", "schemas"),
    },
    {
      srcDir: join("csm-grill", "schemas"),
      destDir: join("payload", "skills", "csm-grill", "schemas"),
    },
    {
      srcDir: join("csm-bdd-tdd", "lib"),
      destDir: join("payload", "skills", "csm-bdd-tdd", "lib"),
    },
    {
      srcDir: join("csm-grill", "lib"),
      destDir: join("payload", "skills", "csm-grill", "lib"),
    },
    {
      srcDir: join("csm-plan", "lib"),
      destDir: join("payload", "skills", "csm-plan", "lib"),
    },
    {
      srcDir: join("csm-plan", "schemas"),
      destDir: join("payload", "skills", "csm-plan", "schemas"),
    },
    {
      srcDir: join("csm-build", "lib"),
      destDir: join("payload", "skills", "csm-build", "lib"),
    },
    {
      srcDir: join("csm-build", "schemas"),
      destDir: join("payload", "skills", "csm-build", "schemas"),
    },
    {
      src: join("csm-deep-research", "research-producer.json"),
      dest: join("payload", "skills", "csm-deep-research", "research-producer.json"),
    },
    {
      srcDir: join("csm-deep-research", "lib"),
      destDir: join("payload", "skills", "csm-deep-research", "lib"),
    },
    {
      srcDir: join("csm-deep-research", "schemas"),
      destDir: join("payload", "skills", "csm-deep-research", "schemas"),
    },
    {
      src: join("csm-review", "producer.json"),
      dest: join("payload", "skills", "csm-review", "producer.json"),
    },
    {
      srcDir: join("csm-review", "lib"),
      destDir: join("payload", "skills", "csm-review", "lib"),
    },
    {
      srcDir: join("csm-review", "schemas"),
      destDir: join("payload", "skills", "csm-review", "schemas"),
    },
    {
      src: join("csm-review-python", "producer.json"),
      dest: join("payload", "skills", "csm-review-python", "producer.json"),
    },
    {
      srcDir: join("csm-review-python", "lib"),
      destDir: join("payload", "skills", "csm-review-python", "lib"),
    },
    {
      srcDir: join("csm-review-python", "schemas"),
      destDir: join("payload", "skills", "csm-review-python", "schemas"),
    },
    {
      src: join("csm-autoresearch", "producer.json"),
      dest: join("payload", "skills", "csm-autoresearch", "producer.json"),
    },
    {
      src: join("csm-autoresearch", "scripts", "evaluate.mjs"),
      dest: join("payload", "skills", "csm-autoresearch", "scripts", "evaluate.mjs"),
    },
  ],
  helperBins: [],
  metadata: [
    { src: "LICENSE", dest: "LICENSE" },
    { src: "lib/progress-tracker.mjs", dest: join("payload", "lib", "progress-tracker.mjs") },
    { srcDir: "schemas", destDir: join("payload", "schemas") },
    { srcDir: join("lib", "config"), destDir: join("payload", "lib", "config") },
    { srcDir: join("lib", "schema-runtime"), destDir: join("payload", "lib", "schema-runtime") },
    {
      srcDir: join("lib", "compatibility-runtime"),
      destDir: join("payload", "lib", "compatibility-runtime"),
    },
    { srcDir: join("lib", "publication"), destDir: join("payload", "lib", "publication") },
    { srcDir: join("lib", "render-model"), destDir: join("payload", "lib", "render-model") },
    {
      srcDir: join("lib", "render-markdown"),
      destDir: join("payload", "lib", "render-markdown"),
    },
    { srcDir: join("lib", "render-html"), destDir: join("payload", "lib", "render-html") },
    {
      srcDir: join("lib", "artifact-resolver"),
      destDir: join("payload", "lib", "artifact-resolver"),
    },
    {
      srcDir: join("lib", "consumer-adapters"),
      destDir: join("payload", "lib", "consumer-adapters"),
    },
    {
      srcDir: join("lib", "durable-json"),
      destDir: join("payload", "lib", "durable-json"),
    },
    {
      srcDir: join("lib", "digest-taxonomy"),
      destDir: join("payload", "lib", "digest-taxonomy"),
    },
  ],
};

const decisions = [
  "csm-browse runtime closure excluded: chrome-remote-interface and jimp are external dependencies; the skill ships as SKILL.md guidance only and its dependency setup remains a separate documented step",
  "csm-scan scripts plus the lib/scan closure and csm-upload scripts are bundled as supporting files: dependency-free node built-ins code",
  "helperBins ships empty in 0.1.0: optional runtime helpers stay out until each has a dependency-free closure",
  "csm-make-tests references/ bundled as supporting files: dependency-free markdown depth files loaded on demand by the skill",
  "csm-autoresearch lib/schemas/evaluator helper bundled as dependency-free supporting files; generated sandbox and live provider capabilities remain gated",
  "package.json and payload-index.json are not indexed: the manifest is audit-checked and the index cannot contain its own digest; both are bound by the recorded tarball shasum",
];

const FIXTURE_KEY_FINGERPRINT = "b37f525affc870505af1b92034ab44837d06372b6bea27cc24aed14d09d40209";
const FIXTURE_KEY_DER = "MCowBQYDK2VwAyEATcWR27WU2b6rIfJuqGlgPt89KHz5OX6tSibHg8wn/48=";

function validateReleaseKeyring(keyring) {
  const fixtureKey = keyring?.keys?.some(
    (key) =>
      (typeof key.id === "string" && /fixture/i.test(key.id)) ||
      key.fingerprint === FIXTURE_KEY_FINGERPRINT ||
      key.public_key_der_base64 === FIXTURE_KEY_DER,
  );
  if (
    keyring?.production_use !== true ||
    keyring?.environment === "test-fixture-only" ||
    fixtureKey
  ) {
    const error = new Error(
      "release pack refused: bootstrap/keyring.json is non-production or contains fixture markers",
    );
    error.code = "RELEASE_KEYRING";
    throw error;
  }
  return true;
}

async function assertReleaseKeyring() {
  const keyring = JSON.parse(await readFile(join(bootstrapDir, "keyring.json"), "utf8"));
  validateReleaseKeyring(keyring);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const modeOf = (mode) => (mode & 0o777).toString(8).padStart(4, "0");
const toPosix = (value) => value.split(sep).join("/");
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

async function assertNoSymlinkPath(path, label = "destination") {
  const absolute = resolve(path);
  let current = sep;
  for (const component of absolute.split(sep).filter(Boolean)) {
    current = join(current, component);
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new Error(`pack refused: symlinked ${label} path component: ${current}`);
    } catch (err) {
      if (err?.code === "ENOENT") return true;
      throw err;
    }
  }
  return true;
}

// A caller may spell the output root through a root-owned system link (macOS
// /tmp and /var). This is the trusted-system-symlink rule of lib/durable-json,
// restated because the packer runs without installed dependencies. Every other
// link is refused; the returned path holds none, so all later checks are strict.
// Change this together with isTrustedSystemSymlink in lib/durable-json.
async function canonicalOutputRoot(path) {
  const pending = resolve(path).split(sep).filter(Boolean);
  let current = sep;
  while (pending.length > 0) {
    const next = join(current, pending.shift());
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (error.code === "ENOENT") return join(next, ...pending);
      throw error;
    }
    if (!info.isSymbolicLink()) {
      current = next;
      continue;
    }
    const parent = current === sep ? await lstat(sep) : null;
    if (parent === null || info.uid !== 0 || parent.uid !== 0 || parent.mode & 0o022)
      throw new Error(`pack refused: symlinked output root path component: ${next}`);
    current = await realpath(next);
  }
  return current;
}

async function walk(dir, prefix = "") {
  const out = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const rel = prefix ? join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(join(dir, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
    else throw new Error(`pack refused: not a regular file: ${join(dir, entry.name)}`);
  }
  return out;
}

// The shippable set is git's tracked set, never a filesystem walk: an ignored
// or scratch file in a source directory must not reach the published tarball.
async function gitFiles(selection, paths) {
  // Ambient variables (hooks set them) must not point git at another tree.
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", root, "ls-files", "-z", ...selection, "--", ...paths.map(toPosix)],
      { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 },
    );
    return [...new Set(stdout.split("\0").filter(Boolean))];
  } catch (error) {
    throw new Error(`pack refused: cannot list tracked sources in ${root}: ${error.message}`, {
      cause: error,
    });
  }
}

// Every component below the checkout root must be real, and the leaf a regular
// file: a symlinked or vanished source is an error, never a silent omission.
async function assertRegularSource(rel) {
  let current = root;
  let info;
  for (const component of rel.split("/")) {
    current = join(current, component);
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw new Error(`pack refused: tracked source is missing: ${rel}`, { cause: error });
    }
    if (info.isSymbolicLink())
      throw new Error(`pack refused: symlinked source path: ${rel} (at ${current})`);
  }
  if (!info.isFile()) throw new Error(`pack refused: source is not a regular file: ${rel}`);
}

const reportedExclusions = new Set();
// Finder metadata is never a source, whether or not git ignores it.
const isNoise = (rel) => rel === ".DS_Store" || rel.endsWith("/.DS_Store");

// Returns the tracked files under `paths` (repo-relative). Untracked files that
// git does not ignore refuse the pack, because they may be new sources someone
// forgot to add; ignored files are left out and named on stderr.
// scripts/check-suite.mjs mappedSources applies the same source set; change both together.
async function listSources(paths) {
  const [tracked, untracked, ignored] = await Promise.all([
    gitFiles(["--cached"], paths),
    gitFiles(["--others", "--exclude-standard"], paths),
    gitFiles(["--others", "--ignored", "--exclude-standard"], paths),
  ]);
  const unknown = untracked.filter((rel) => !isNoise(rel));
  if (unknown.length > 0)
    throw new Error(
      `pack refused: untracked files in mapped sources (git add them, or remove them): ${unknown.join(", ")}`,
    );
  for (const rel of ignored) {
    if (isNoise(rel) || reportedExclusions.has(rel)) continue;
    reportedExclusions.add(rel);
    console.warn(`pack: not packing git-ignored file: ${rel}`);
  }
  return tracked.filter((rel) => !isNoise(rel));
}

async function expandMapping() {
  const items = Object.entries(mapping).flatMap(([className, list]) =>
    list.map((item) => ({ className, item })),
  );
  const tracked = await listSources(items.map(({ item }) => item.srcDir ?? item.src));
  const entries = [];
  for (const { className, item } of items) {
    if (item.srcDir) {
      const prefix = `${toPosix(item.srcDir)}/`;
      // A symlink standing where the directory should be is tracked as itself.
      if (tracked.includes(toPosix(item.srcDir))) await assertRegularSource(toPosix(item.srcDir));
      const files = tracked.filter((rel) => rel.startsWith(prefix)).toSorted();
      if (files.length === 0) throw new Error(`pack refused: no tracked sources in ${item.srcDir}`);
      for (const file of files) {
        await assertRegularSource(file);
        const rel = file.slice(prefix.length);
        entries.push({ className, src: join(item.srcDir, rel), dest: join(item.destDir, rel) });
      }
    } else {
      if (!tracked.includes(toPosix(item.src)))
        throw new Error(`pack refused: source is not tracked: ${item.src}`);
      await assertRegularSource(toPosix(item.src));
      entries.push({ className, src: item.src, dest: item.dest });
    }
  }
  return entries;
}

function rewritePayloadSpecifier(specifier, destination) {
  const rewritten = specifier
    .replace(/^\.\.\/\.\.\/\.\.\/\.\.\/lib\//, "../../../../../lib/")
    .replace(/^\.\.\/\.\.\/\.\.\/lib\//, "../../../../lib/")
    .replace(/^\.\.\/\.\.\/lib\//, "../../../lib/")
    .replace(/^\.\.\/\.\.\/csm-ddd\//, "../../skills/csm-ddd/");
  if (
    destination.includes("payload/skills/csm-orchestrate/") &&
    specifier.startsWith("../../csm-ddd/")
  )
    return specifier;
  return rewritten;
}

function payloadData(data, destination) {
  const normalized = destination.split(sep).join("/");
  const rewritten = normalized.includes("payload/skills/");
  const sharedRuntime = normalized.includes("payload/lib/");
  if ((!rewritten && !sharedRuntime) || !normalized.endsWith(".mjs")) return data;
  const text = data.toString("utf8");
  const rewriteMatch = (match, prefix, quote, specifier) =>
    `${prefix}${quote}${rewritePayloadSpecifier(specifier, normalized)}${quote}`;
  return Buffer.from(
    text
      .replace(
        /(\b(?:import|export)\s+(?:[^"';]*?\s+from\s+)?)(["'])(\.\.?\/[^"']+)\2/g,
        rewriteMatch,
      )
      .replace(/(\bimport\s*\(\s*)(["'])(\.\.?\/[^"']+)\2/g, rewriteMatch),
  );
}

async function entryFor(packageDir, dest) {
  const target = join(packageDir, dest);
  const [data, info] = await Promise.all([readFile(target), stat(target)]);
  return { path: toPosix(dest), sha256: sha256(data), bytes: data.length, mode: modeOf(info.mode) };
}

async function copyVerified(source, destination, { rewrite = true } = {}) {
  await assertNoSymlinkPath(destination);
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isFile())
    throw new Error(`pack refused: source is not a regular file: ${source}`);
  const sourceHandle = await open(source, O_RDONLY | O_NOFOLLOW);
  try {
    const openedInfo = await sourceHandle.stat();
    if (openedInfo.dev !== sourceInfo.dev || openedInfo.ino !== sourceInfo.ino)
      throw new Error(`pack refused: source changed before copy: ${source}`);
    const sourceData = await sourceHandle.readFile();
    const data = rewrite ? payloadData(sourceData, destination) : sourceData;
    const finalInfo = await sourceHandle.stat();
    if (
      finalInfo.dev !== openedInfo.dev ||
      finalInfo.ino !== openedInfo.ino ||
      finalInfo.size !== sourceData.length
    )
      throw new Error(`pack refused: source changed during copy: ${source}`);

    const destinationHandle = await open(
      destination,
      O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW,
      0o644,
    );
    try {
      await destinationHandle.writeFile(data);
    } finally {
      await destinationHandle.close();
    }
    await assertNoSymlinkPath(destination);
    await chmod(destination, sourceInfo.mode & 0o777);
  } finally {
    await sourceHandle.close();
  }
}

async function buildIndex(entries, targetBootstrapDir, packageDir) {
  // L20: the manifest is the single version source — a hand-synced literal
  // here used to drift from bootstrap/package.json until tests caught it.
  const pkgManifest = JSON.parse(await readFile(join(targetBootstrapDir, "package.json"), "utf8"));
  const classes = { skills: [], supportingFiles: [], helperBins: [], metadata: [] };
  for (const className of Object.keys(classes)) {
    classes[className] = (
      await Promise.all(
        entries
          .filter((entry) => entry.className === className)
          .map((entry) => entryFor(packageDir, entry.dest)),
      )
    ).toSorted(byPath);
  }
  const index = {
    schema: "csm-payload-index/1",
    package: {
      name: pkgManifest.name,
      version: pkgManifest.version,
      bin: "csm-skills-bootstrap",
    },
    generatedBy: "scripts/pack-bootstrap.mjs",
    decisions,
    fixedBin: await entryFor(packageDir, join("bin", "csm-skills-bootstrap.js")),
    classes,
  };
  const indexPath = join(targetBootstrapDir, "payload-index.json");
  await assertNoSymlinkPath(indexPath);
  await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

async function pruneEmptyDirs(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await pruneEmptyDirs(join(dir, entry.name));
      if ((await readdir(join(dir, entry.name))).length === 0) await rmdir(join(dir, entry.name));
    }
  }
}

async function verifyPayloadParity({ outputRoot = bootstrapDir } = {}) {
  const targetPackageDir = join(resolve(outputRoot), "package");
  const entries = await expandMapping();
  for (const entry of entries) {
    const source = payloadData(await readFile(join(root, entry.src)), entry.dest);
    const generated = await readFile(join(targetPackageDir, entry.dest));
    if (sha256(source) !== sha256(generated) || !source.equals(generated))
      throw new Error(`pack refused: generated payload mismatch: ${entry.dest}`);
  }
  return true;
}

async function syncPayload({ outputRoot = bootstrapDir } = {}) {
  const targetBootstrapDir = await canonicalOutputRoot(outputRoot);
  const packageDir = join(targetBootstrapDir, "package");
  await assertNoSymlinkPath(packageDir, "destination");
  const entries = await expandMapping();
  await mkdir(packageDir, { recursive: true });
  for (const entry of entries) {
    const destination = join(packageDir, entry.dest);
    await assertNoSymlinkPath(dirname(destination), "destination");
    await mkdir(dirname(destination), { recursive: true });
    await copyVerified(join(root, entry.src), destination);
    await chmod(destination, 0o644);
  }
  const desired = new Set([
    ...entries.map((entry) => entry.dest),
    join("bin", "csm-skills-bootstrap.js"),
  ]);
  for (const rel of await walk(packageDir))
    if (!desired.has(rel)) await rm(join(packageDir, rel), { force: true });
  await pruneEmptyDirs(packageDir);
  const fixedBin = join(packageDir, "bin", "csm-skills-bootstrap.js");
  await assertNoSymlinkPath(fixedBin);
  await chmod(fixedBin, 0o755);
  const index = await buildIndex(entries, targetBootstrapDir, packageDir);
  await verifyPayloadParity({ outputRoot: targetBootstrapDir });
  return index;
}

async function copyTree(src, dest) {
  for (const rel of await walk(src)) {
    const destination = join(dest, rel);
    await assertNoSymlinkPath(dirname(destination), "destination");
    await mkdir(dirname(destination), { recursive: true });
    await copyVerified(join(src, rel), destination, { rewrite: false });
  }
}

async function fixDirTimes(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await fixDirTimes(join(dir, entry.name));
  }
  await utimes(dir, fixedTime, fixedTime);
}

async function fixTimes(dir) {
  for (const rel of await walk(dir)) await utimes(join(dir, rel), fixedTime, fixedTime);
  await fixDirTimes(dir);
}

function parseTar(gzip) {
  const data = gunzipSync(gzip);
  const entries = [];
  let offset = 0;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const size =
      parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim() || "0", 8) ||
      0;
    const mode =
      parseInt(header.subarray(100, 108).toString("utf8").replace(/\0.*$/, "").trim() || "0", 8) ||
      0;
    const type = String.fromCharCode(header[156]);
    const fullName = prefix ? `${prefix}/${name}` : name;
    if (fullName) entries.push({ name: fullName, size, mode, type });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// Removing a registered pack directory also removes its registry entry, after
// the directory so that a failed removal stays visible to `cleanup`.
async function removeStaging(dir) {
  await rm(dir, { recursive: true, force: true });
  unregister(dir, root);
}

async function packBootstrapOnce({ outputRoot = bootstrapDir, holdStaging = false } = {}) {
  const targetBootstrapDir = await canonicalOutputRoot(outputRoot);
  const packageDir = join(targetBootstrapDir, "package");
  await mkdir(targetBootstrapDir, { recursive: true });
  if (targetBootstrapDir !== bootstrapDir) {
    await copyVerified(
      join(bootstrapDir, "package.json"),
      join(targetBootstrapDir, "package.json"),
    );
    await copyTree(join(bootstrapDir, "package", "bin"), join(packageDir, "bin"));
  }
  await syncPayload({ outputRoot: targetBootstrapDir });
  // Both directories are registered under the canonical /tmp (itself a symlink
  // on macOS), so a killed pack leaves something `wt-session cleanup` can reap.
  let dir;
  let cache;
  try {
    dir = makeSessionTempDir("pack", { root });
    cache = makeSessionTempDir("pack-cache", { root });
    await copyVerified(join(targetBootstrapDir, "package.json"), join(dir, "package.json"));
    await copyVerified(
      join(targetBootstrapDir, "payload-index.json"),
      join(dir, "payload-index.json"),
    );
    await copyTree(packageDir, dir);
    await fixTimes(dir);
    const { stdout } = await execFileAsync("npm", ["pack", "--json"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, NPM_CONFIG_CACHE: cache },
    });
    const filename = JSON.parse(stdout.slice(stdout.indexOf("["), stdout.lastIndexOf("]") + 1))[0]
      .filename;
    const tarball = resolvePackTarball(dir, filename);
    const data = await readFile(tarball);
    // The staging directory now belongs to the caller. Only a caller that will
    // remove or keep it itself (the CLI) holds the registration.
    if (!holdStaging) unregister(dir, root);
    return { dir, tarball, sha256: sha256(data), bytes: data.length, entries: parseTar(data) };
  } catch (err) {
    // F-065-e: never leak an unowned copy of the payload in /tmp on a failed
    // pack. The staging dir is the documented success-path return value, but
    // on failure it holds nothing worth keeping — remove it before rethrowing
    // (guarded so a cleanup error cannot mask the original failure).
    if (dir !== undefined) await removeStaging(dir).catch(() => {});
    throw err;
  } finally {
    if (cache !== undefined) await removeStaging(cache).catch(() => {});
  }
}

function resolvePackTarball(stagingDir, filename) {
  if (typeof filename !== "string" || filename.length === 0)
    throw new Error("pack refused: npm returned no tarball filename");
  const staging = resolve(stagingDir);
  const tarball = resolve(staging, filename);
  if (!tarball.startsWith(`${staging}${sep}`))
    throw new Error("pack refused: tarball filename escapes staging directory");
  return tarball;
}

// The packer may write its own bootstrap/ mirror, but nowhere else in the sources.
function assertOutputRootOutsideSources(targetBootstrapDir) {
  if (targetBootstrapDir === root)
    throw new Error("pack refused: output root cannot be the canonical source root");
  if (targetBootstrapDir !== bootstrapDir && targetBootstrapDir.startsWith(`${root}${sep}`))
    throw new Error(
      "pack refused: output root must be the canonical bootstrap directory or external to the canonical source root",
    );
}

// Packing regenerates the shared committed payload/index before staging. Keep
// concurrent callers from observing one another's partially regenerated state.
let packQueue = Promise.resolve();

// S2/A3: fail-fast CROSS-PROCESS pack lock at <outputRoot>/.pack-lock
// (ledger-style EEXIST claim with inode-guarded release — never auto-takeover
// and never routed through durable-json acquireLock, F-033/F-077/F-102 open).
// The lock lives OUTSIDE package/ + payload-index.json + the tar staging dirs
// and is gitignored. A stale lock (crashed holder) fails the next pack with a
// clear message naming the path; removal is manual, documented in the error.
const PACK_LOCK = ".pack-lock";
const PACK_LOCK_FORMAT = "csm-pack-lock/1";

function resolvePackRoot(options) {
  return resolve(options.outputRoot);
}

async function acquirePackLock(outputRoot) {
  const lockPath = join(outputRoot, PACK_LOCK);
  await mkdir(outputRoot, { recursive: true });
  const claim = {
    format: PACK_LOCK_FORMAT,
    token: createHash("sha256")
      .update(`${process.pid}-${Date.now()}-${Math.random()}`)
      .digest("hex")
      .slice(0, 16),
    pid: process.pid,
    createdAt: new Date().toISOString(),
  };
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o644);
  } catch (error) {
    if (error.code === "EEXIST") {
      let heldBy = "";
      try {
        heldBy = (await readFile(lockPath, "utf8")).trim().replaceAll("\n", " ") || "(empty)";
      } catch {
        heldBy = "(unreadable)";
      }
      throw new Error(
        `pack refused: another pack is already running — lock ${lockPath} held by ${heldBy}; wait for it to finish, or remove the stale lock only when that process is dead`,
        { cause: error },
      );
    }
    throw error;
  }
  const { ino } = await handle.stat();
  await handle.writeFile(`${JSON.stringify(claim, null, 2)}\n`);
  return {
    lockPath,
    claim,
    async release() {
      try {
        const current = await lstat(lockPath).catch(() => null);
        if (current !== null && current.ino === ino) await rm(lockPath, { force: true });
      } finally {
        await handle.close();
      }
    },
  };
}

async function runWithPackLock(options) {
  const lock = await acquirePackLock(resolvePackRoot(options));
  try {
    return await packBootstrapOnce(options);
  } finally {
    await lock.release();
  }
}

// A library caller that names no output root gets a private, disposable one:
// only an explicit outputRoot (the CLI passes bootstrap/) may rewrite a mirror.
async function runPack(options) {
  if (options.outputRoot !== undefined) {
    // Checked before the lock: taking it creates the output root.
    const target = await canonicalOutputRoot(options.outputRoot);
    assertOutputRootOutsideSources(target);
    return runWithPackLock({ ...options, outputRoot: target });
  }
  const outputRoot = await mkdtemp(join(await realpath(tmpdir()), "csm-pack-root-"));
  try {
    return await runWithPackLock({ ...options, outputRoot });
  } finally {
    await rm(outputRoot, { recursive: true, force: true });
  }
}

function packBootstrap(options = {}) {
  const run = packQueue.then(
    () => runPack(options),
    () => runPack(options),
  );
  packQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function main() {
  const release = process.argv.includes("--release");
  if (release) await assertReleaseKeyring();
  // The staged tarball is only kept when someone is going to publish or inspect
  // it; every other run (regen, determinism checks) removes it.
  const keepStaging = release || process.argv.includes("--keep-staging");
  const outputArg = process.argv.find((arg) => arg.startsWith("--output-root="));
  const outputRoot = outputArg ? outputArg.slice("--output-root=".length) : bootstrapDir;
  const {
    dir,
    tarball,
    sha256: pkgSha256,
    bytes,
    entries,
  } = await packBootstrap({ outputRoot, holdStaging: true });
  const files = entries.filter((entry) => entry.type === "0" || entry.type === "\0");
  // A kept tarball must outlive this process: `cleanup` then leaves it alone.
  if (keepStaging) keep(dir, root);
  else await removeStaging(dir);
  console.log(`tarball: ${keepStaging ? tarball : "(removed; --keep-staging retains it)"}`);
  console.log(`sha256: ${pkgSha256}`);
  console.log(`bytes: ${bytes}`);
  console.log(`files: ${files.length}`);
  console.log(`workdir: ${dir}${keepStaging ? "" : " (removed)"}`);
}

let isMain = false;
if (process.argv[1]) {
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const invoked = realpathSync(resolve(process.argv[1]));
    isMain = self === invoked;
  } catch {
    isMain = false;
  }
}
if (isMain) await main();

export {
  assertReleaseKeyring,
  copyVerified,
  decisions,
  expandMapping,
  listSources,
  mapping,
  packBootstrap,
  parseTar,
  payloadData,
  resolvePackTarball,
  syncPayload,
  verifyPayloadParity,
  skillManifest,
  validateReleaseKeyring,
  walk,
};
