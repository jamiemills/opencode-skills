"use strict";

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, rmdir, utimes } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalize, parseJson } from "../schema-runtime/index.mjs";
import { atomicWrite, readDurableJson, writeDurableJson } from "../durable-json/index.mjs";

const SHARES = new Set(["none", "markdown", "html", "both"]);
const MODES = new Set(["interactive", "non-interactive", "unknown"]);
const MEDIA = { markdown: "text/markdown", html: "text/html" };
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

// The temporaries atomicWrite leaves behind, quarantined or not.
const ORPHAN_TEMPORARY = /^output(?:\.meta)?\.tmp-/;

function isDateTime(value) {
  if (typeof value !== "string" || !DATE_TIME.test(value)) return false;
  const parsed = Date.parse(value);
  const normalized = value.length === 20 ? `${value.slice(0, -1)}.000Z` : value;
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === normalized;
}

function fail(message, code = "invalid-publication-request") {
  const error = new TypeError(message);
  error.code = code;
  throw error;
}

function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function bytesOf(value) {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
  fail("renderer output must be text or bytes", "invalid-renderer-output");
}

function schemaRef(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} is required`);
  if (
    typeof value.id !== "string" ||
    !/^[a-z][a-z0-9-]*\/[1-9][0-9]*$/.test(value.id) ||
    !Number.isInteger(value.revision) ||
    value.revision < 1 ||
    Number(value.id.slice(value.id.lastIndexOf("/") + 1)) !== value.revision ||
    Object.keys(value).length !== 2
  )
    fail(`${label} must be an immutable schema reference`);
  return { id: value.id, revision: value.revision };
}

export function validateSourceDescriptor(source) {
  if (!source || typeof source !== "object" || Array.isArray(source))
    fail("source descriptor is required");
  if (!/^art-[a-z0-9][a-z0-9-]{1,127}$/.test(source.artifactId)) fail("invalid source artifact ID");
  if (!/^sha256:[a-f0-9]{64}$/.test(source.digest)) fail("invalid source digest");
  return {
    artifactId: source.artifactId,
    digest: source.digest,
    schema: schemaRef(source.schema, "source schema"),
  };
}

export function validateProjectionDescriptor(projection) {
  if (!projection || typeof projection !== "object" || Array.isArray(projection))
    fail("projection descriptor is required", "invalid-projection");
  if (projection.schema !== "csm-projection/1")
    fail("unsupported projection descriptor", "invalid-projection");
  const allowed = new Set([
    "schema",
    "projectionId",
    "source",
    "sourceRunId",
    "sourceOwner",
    "mediaType",
    "renderer",
    "profile",
    "rendererDigest",
    "profileDigest",
    "generatedAt",
    "outputDigest",
    "status",
    "approval",
    "expiresAt",
    "location",
  ]);
  if (Object.keys(projection).some((key) => !allowed.has(key)))
    fail("projection descriptor contains an unknown field", "invalid-projection");
  if (!/^proj-[a-z0-9][a-z0-9-]{1,127}$/.test(projection.projectionId))
    fail("invalid projection ID", "invalid-projection");
  const source = validateSourceDescriptor(projection.source);
  if (!/^run-[a-z0-9][a-z0-9-]{1,127}$/.test(projection.sourceRunId)) fail("invalid source run ID");
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(projection.sourceOwner)) fail("invalid source owner");
  if (!Object.values(MEDIA).includes(projection.mediaType))
    fail("unsupported projection media type");
  const renderer = schemaRef(projection.renderer, "projection renderer");
  const profile = schemaRef(projection.profile, "projection profile");
  for (const [name, value] of [
    ["rendererDigest", projection.rendererDigest],
    ["profileDigest", projection.profileDigest],
    ["outputDigest", projection.outputDigest],
  ])
    if (!/^sha256:[a-f0-9]{64}$/.test(value)) fail(`invalid ${name}`);
  if (!isDateTime(projection.generatedAt)) fail("invalid generatedAt", "invalid-projection");
  if (projection.status !== "untrusted-presentation")
    fail("projection must be untrusted presentation");
  const approval = projection.approval;
  if (!approval || typeof approval !== "object" || Array.isArray(approval))
    fail("projection approval is required", "invalid-projection");
  if (
    Object.keys(approval).some(
      (key) => !["binding", "status", "approvedBy", "approvedAt", "expiresAt"].includes(key),
    )
  )
    fail("projection approval contains an unknown field", "invalid-projection");
  if (!new Set(["pending", "approved", "rejected", "expired"]).has(approval.status))
    fail("invalid projection approval status", "invalid-projection");
  const binding = approval.binding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding))
    fail("projection approval binding is required", "invalid-projection");
  const bindingFields = [
    "source",
    "sourceRunId",
    "sourceOwner",
    "renderer",
    "rendererDigest",
    "profile",
    "profileDigest",
    "outputDigest",
  ];
  if (
    Object.keys(binding).some((key) => !bindingFields.includes(key)) ||
    bindingFields.some((key) => !Object.hasOwn(binding, key))
  )
    fail("invalid projection approval binding", "invalid-projection");
  validateSourceDescriptor(binding.source);
  if (binding.source.digest !== source.digest) fail("approval source does not match projection");
  if (
    binding.sourceRunId !== projection.sourceRunId ||
    binding.sourceOwner !== projection.sourceOwner
  )
    fail("approval identity does not match projection");
  schemaRef(binding.renderer, "approval renderer");
  schemaRef(binding.profile, "approval profile");
  for (const [name, value] of [
    ["approval renderer digest", binding.rendererDigest],
    ["approval profile digest", binding.profileDigest],
    ["approval output digest", binding.outputDigest],
  ])
    if (!/^sha256:[a-f0-9]{64}$/.test(value)) fail(`invalid ${name}`);
  const projectionBinding = {
    source,
    sourceRunId: projection.sourceRunId,
    sourceOwner: projection.sourceOwner,
    renderer,
    rendererDigest: projection.rendererDigest,
    profile,
    profileDigest: projection.profileDigest,
    outputDigest: projection.outputDigest,
  };
  if (canonicalize(binding) !== canonicalize(projectionBinding))
    fail("approval binding does not match projection", "invalid-projection");
  if (approval.status === "approved") {
    if (typeof approval.approvedBy !== "string" || approval.approvedBy.length === 0)
      fail("approved projection requires approvedBy", "invalid-projection");
    if (!isDateTime(approval.approvedAt))
      fail("approved projection requires approvedAt", "invalid-projection");
  }
  if (
    approval.approvedBy !== undefined &&
    (typeof approval.approvedBy !== "string" || approval.approvedBy.length === 0)
  )
    fail("invalid approvedBy", "invalid-projection");
  for (const [name, value] of [
    ["expiresAt", projection.expiresAt],
    ["approvedAt", approval.approvedAt],
    ["approval expiresAt", approval.expiresAt],
  ])
    if (value !== undefined && !isDateTime(value)) fail(`invalid ${name}`, "invalid-projection");
  return { ...projection, source, renderer, profile };
}

export function resolveShare({
  interactionMode = "unknown",
  share,
  destination,
  htmlRequested = false,
} = {}) {
  if (!MODES.has(interactionMode)) interactionMode = "unknown";
  if (share !== undefined && !SHARES.has(share))
    fail("share must be none, markdown, html, or both");
  if (share !== undefined) return share;
  if (destination?.mediaType === MEDIA.html) return "html";
  if (htmlRequested) return "html";
  return interactionMode === "interactive" ? "markdown" : "none";
}

function needsHtml(share, { destination, htmlRequested = false } = {}) {
  return (
    share === "html" || share === "both" || htmlRequested || destination?.mediaType === MEDIA.html
  );
}

export function validateApproval(approval, projection, { now = new Date() } = {}) {
  let candidate;
  try {
    candidate = validateProjectionDescriptor(projection);
  } catch {
    return false;
  }
  if (!approval || approval.status !== "approved") return false;
  if (!approval.approvedBy || !isDateTime(approval.approvedAt)) return false;
  const { expiresAt } = approval;
  if (expiresAt !== undefined && (!isDateTime(expiresAt) || Date.parse(expiresAt) <= now.getTime()))
    return false;
  const expected = approval.binding;
  const actual = bindingFor(candidate);
  return canonicalize(expected) === canonicalize(actual);
}

export function bindingFor(projection) {
  const descriptor = validateProjectionDescriptor(projection);
  return {
    source: descriptor.source,
    sourceRunId: descriptor.sourceRunId,
    sourceOwner: descriptor.sourceOwner,
    renderer: descriptor.renderer,
    rendererDigest: descriptor.rendererDigest,
    profile: descriptor.profile,
    profileDigest: descriptor.profileDigest,
    outputDigest: descriptor.outputDigest,
  };
}

export function approveProjection(
  projection,
  { approvedBy, approvedAt = new Date().toISOString(), expiresAt } = {},
) {
  const descriptor = validateProjectionDescriptor(projection);
  if (typeof approvedBy !== "string" || approvedBy.length === 0) fail("approvedBy is required");
  if (expiresAt && !isDateTime(expiresAt)) fail("invalid approval expiresAt", "invalid-projection");
  return {
    binding: bindingFor(descriptor),
    status: "approved",
    approvedBy,
    approvedAt,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function safeChild(root, child) {
  if (typeof child !== "string" || child.length === 0 || isAbsolute(child))
    fail("export path must be relative", "path-containment");
  const target = resolve(root, child);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel))
    fail("export path escapes export root", "path-containment");
  return target;
}

async function assertNoSymlink(root, target) {
  const rel = relative(root, target);
  let current = root;
  for (const part of rel.split("/")) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink())
        fail("symlinked export path is not allowed", "path-containment");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
  }
}

async function assertSafeRoot(root) {
  try {
    if ((await lstat(root)).isSymbolicLink())
      fail("symlinked export root is not allowed", "path-containment");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function metadataMatchesKey(metadata, key) {
  try {
    if (
      metadata?.key !== key ||
      !/^sha256:[a-f0-9]{64}$/.test(metadata.sourceDigest) ||
      canonicalize(schemaRef(metadata.schema, "stored schema")) !== canonicalize(metadata.schema) ||
      !Object.values(MEDIA).includes(metadata.mediaType) ||
      !/^sha256:[a-f0-9]{64}$/.test(metadata.outputDigest) ||
      !isDateTime(metadata.expiresAt)
    )
      return false;
    const expectedKey = `${metadata.sourceDigest.slice(7)}/${metadata.schema.id.replaceAll("/", "-")}-${metadata.schema.revision}/${metadata.mediaType.replace("/", "-")}/${metadata.outputDigest.slice(7)}`;
    return expectedKey === key;
  } catch {
    return false;
  }
}

export class DisposableExportStore {
  constructor({ root, ttlMs = 15 * 60 * 1000, now = () => Date.now() } = {}) {
    if (!root || !isAbsolute(root)) fail("export root must be absolute", "path-containment");
    this.root = resolve(root);
    this.ttlMs = ttlMs;
    this.now = now;
  }

  async put({ sourceDigest, schema, mediaType, content, ttlMs = this.ttlMs } = {}) {
    // Checked before the disk is touched: a bad expiry must leave nothing.
    const expiry = Number.isFinite(ttlMs) ? new Date(this.now() + ttlMs) : null;
    // A year past 9999 has another spelling, which `cleanup` would never accept.
    if (expiry === null || Number.isNaN(expiry.getTime()) || !isDateTime(expiry.toISOString()))
      fail("ttlMs must be a finite number giving a valid expiry date", "invalid-ttl");
    await assertSafeRoot(this.root);
    if (!/^sha256:[a-f0-9]{64}$/.test(sourceDigest)) fail("invalid source digest");
    schemaRef(schema, "source schema");
    if (!Object.values(MEDIA).includes(mediaType)) fail("invalid media type");
    const output = bytesOf(content);
    const outputDigest = sha256(output);
    const key = `${sourceDigest.slice(7)}/${schema.id.replaceAll("/", "-")}-${schema.revision}/${mediaType.replace("/", "-")}/${outputDigest.slice(7)}`;
    const file = safeChild(this.root, `${key}/output`);
    await assertNoSymlink(this.root, file);
    const createdDirectories = [];
    for (let directory = dirname(file); directory !== this.root; directory = dirname(directory)) {
      try {
        await lstat(directory);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        createdDirectories.push(directory);
      }
    }
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    let createdOutput = false;
    let expiresAt = expiry.toISOString();
    try {
      try {
        // A disposable export is never quarantined: that would keep its content.
        await atomicWrite(file, output, {
          mode: 0o600,
          exclusive: true,
          root: this.root,
          quarantine: false,
        });
        createdOutput = true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        // The key names the content, so an intact output is this very export.
        await assertNoSymlink(this.root, file);
        // Freshen it, so a concurrent cleanup does not take it for an old orphan
        // before its metadata is written.
        const freshened = new Date(this.now());
        await utimes(file, freshened, freshened);
        if (sha256(await readFile(file)) !== outputDigest)
          fail("existing export content does not match its path", "path-integrity");
        expiresAt = await this.#retainedExpiry(`${file}.meta`, key, expiresAt);
      }
      await writeDurableJson(
        `${file}.meta`,
        { key, sourceDigest, schema, mediaType, outputDigest, expiresAt },
        { mode: 0o600, root: this.root, quarantine: false },
      );
    } catch (error) {
      // Rollback is best effort and must never replace the original error.
      if (createdOutput) await rm(file, { force: true }).catch(() => {});
      for (const directory of createdDirectories.toSorted((a, b) => b.length - a.length))
        await rmdir(directory).catch(() => {});
      throw error;
    }
    return { key, path: file, outputDigest, expiresAt };
  }

  // A repeated put never shortens the retention an earlier caller was promised.
  async #retainedExpiry(metaPath, key, requested) {
    await assertNoSymlink(this.root, metaPath);
    let metadata;
    try {
      metadata = await readDurableJson(metaPath, { root: this.root });
    } catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return requested;
      throw error;
    }
    if (!metadataMatchesKey(metadata, key)) return requested;
    return Date.parse(metadata.expiresAt) > Date.parse(requested) ? metadata.expiresAt : requested;
  }

  async get(key) {
    await assertSafeRoot(this.root);
    const file = safeChild(this.root, `${key}/output`);
    const metaPath = safeChild(this.root, `${key}/output.meta`);
    await assertNoSymlink(this.root, file);
    await assertNoSymlink(this.root, metaPath);
    let metadata;
    try {
      metadata = await readDurableJson(metaPath, { root: this.root });
    } catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
    let validMetadata = true;
    try {
      validMetadata =
        typeof metadata?.key === "string" &&
        /^sha256:[a-f0-9]{64}$/.test(metadata.sourceDigest) &&
        canonicalize(schemaRef(metadata.schema, "stored schema")) ===
          canonicalize(metadata.schema) &&
        Object.values(MEDIA).includes(metadata.mediaType) &&
        /^sha256:[a-f0-9]{64}$/.test(metadata.outputDigest) &&
        DATE_TIME.test(metadata.expiresAt) &&
        Number.isFinite(Date.parse(metadata.expiresAt));
    } catch {
      validMetadata = false;
    }
    if (!validMetadata) return null;
    if (Date.parse(metadata.expiresAt) <= this.now()) {
      await rm(metaPath, { force: true });
      await rm(file, { force: true });
      return null;
    }
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) fail("symlinked exports are not readable", "path-containment");
    const content = await readFile(file);
    const expectedKey = `${metadata.sourceDigest.slice(7)}/${metadata.schema.id.replaceAll("/", "-")}-${metadata.schema.revision}/${metadata.mediaType.replace("/", "-")}/${metadata.outputDigest.slice(7)}`;
    if (metadata.key !== key || expectedKey !== key || sha256(content) !== metadata.outputDigest)
      fail("export metadata or content does not match its path", "path-integrity");
    return { ...metadata, content };
  }

  // Remove what a failed or interrupted put left behind: temporaries, quarantine
  // copies and an output without metadata, once older than the retention time.
  // A younger file may belong to a put that is still running.
  async #removeOrphans(directory, files) {
    const present = new Set(files.map((file) => join(file.parentPath, file.name)));
    let removed = 0;
    for (const file of files) {
      if (!file.isFile()) continue;
      const path = join(file.parentPath, file.name);
      if (relative(this.root, path).split("/").length !== 5) continue;
      const orphan =
        ORPHAN_TEMPORARY.test(file.name) ||
        (file.name === "output" && !present.has(`${path}.meta`));
      if (!orphan) continue;
      await assertNoSymlink(this.root, path);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || this.now() - info.mtimeMs < this.ttlMs) continue;
      await rm(path, { force: true });
      // The count is of exports removed; temporaries are not exports.
      if (file.name === "output") removed += 1;
    }
    return removed;
  }

  async cleanup() {
    await assertSafeRoot(this.root);
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    let removed = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) fail("symlinked export path is not allowed", "path-containment");
      if (!entry.isDirectory()) continue;
      const directory = safeChild(this.root, entry.name);
      const files = await readdir(directory, { withFileTypes: true, recursive: true });
      removed += await this.#removeOrphans(directory, files);
      for (const file of files) {
        if (file.isSymbolicLink()) fail("symlinked export path is not allowed", "path-containment");
        if (!file.name.endsWith(".meta")) continue;
        const metaPath = join(file.parentPath ?? directory, file.name);
        await assertNoSymlink(this.root, metaPath);
        const relativeMetaPath = relative(this.root, metaPath).split("/");
        if (
          file.name !== "output.meta" ||
          relativeMetaPath.length !== 5 ||
          relativeMetaPath.at(-1) !== "output.meta"
        )
          continue;
        const key = relativeMetaPath.slice(0, -1).join("/");
        let metadata;
        try {
          metadata = await readDurableJson(metaPath, { root: this.root });
        } catch {
          continue;
        }
        if (!metadataMatchesKey(metadata, key) || Date.parse(metadata.expiresAt) > this.now())
          continue;
        const outputPath = safeChild(this.root, `${key}/output`);
        await assertNoSymlink(this.root, outputPath);
        let content;
        try {
          if (!(await lstat(outputPath)).isFile()) continue;
          content = await readFile(outputPath);
        } catch (error) {
          if (error.code === "ENOENT") continue;
          continue;
        }
        if (sha256(content) !== metadata.outputDigest) continue;
        await rm(outputPath, { force: true });
        await rm(metaPath, { force: true });
        removed += 1;
      }
    }
    return removed;
  }
}

// A canonical csm artifact is machine data: file names it mentions are not inputs.
// The schema id is self-declared: the file-name check catches mistakes, not a hostile producer.
function isCanonicalArtifact(node) {
  return (
    typeof node.schema === "string" &&
    /^csm-[a-z0-9-]+\/[1-9][0-9]*$/.test(node.schema) &&
    !node.schema.startsWith("csm-projection/")
  );
}

export function assertMachineInput(value) {
  if (typeof value === "string")
    fail("machine inputs must be canonical JSON, not raw text", "machine-input-rejected");
  const ancestors = new WeakSet();
  function inspect(node, key = "", inArtifact = false) {
    if (!inArtifact && key && /\.(?:md|html)$/i.test(key))
      fail("projection files are not machine inputs", "machine-input-rejected");
    if (typeof node === "string") {
      if (!inArtifact && /\.(?:md|html)$/i.test(node))
        fail("projection files are not machine inputs", "machine-input-rejected");
      return;
    }
    if (!node || typeof node !== "object") return;
    if (ancestors.has(node))
      fail("cyclic machine inputs are not allowed", "machine-input-rejected");
    ancestors.add(node);
    try {
      if (!Array.isArray(node)) {
        if (node.schema === "csm-projection/1")
          fail("projection descriptors are not machine inputs", "machine-input-rejected");
        if (node.mediaType === "text/markdown" || node.mediaType === "text/html")
          fail("projection descriptors are not machine inputs", "machine-input-rejected");
      }
      const typed = inArtifact || (!Array.isArray(node) && isCanonicalArtifact(node));
      for (const [childKey, child] of Object.entries(node)) inspect(child, childKey, typed);
    } finally {
      ancestors.delete(node);
    }
  }
  inspect(value);
  return value;
}

function machineInputPath(root, path) {
  if (typeof path !== "string" || !path || isAbsolute(path))
    throw Object.assign(new Error("path is not relative"), { code: "path-traversal" });
  const target = resolve(root, path);
  const outside = relative(resolve(root), target);
  if (!outside || outside === ".." || outside.startsWith(`..${sep}`) || isAbsolute(outside))
    throw Object.assign(new Error("path escapes input root"), { code: "path-traversal" });
  return target;
}

async function assertMachineInputFile(root, path) {
  const rootPath = resolve(root);
  const rootInfo = await lstat(rootPath);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
    throw Object.assign(new Error("machine input root must be a real directory"), {
      code: "invalid-root",
    });
  let current = rootPath;
  for (const part of relative(rootPath, path).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    if ((await lstat(current)).isSymbolicLink())
      throw Object.assign(new Error("machine input paths must not contain symlinks"), {
        code: "symlink-path",
      });
  }
  if (!(await lstat(path)).isFile())
    throw Object.assign(new Error("machine input path must be a regular file"), {
      code: "not-regular-file",
    });
}

function machineInputRejected(code, message, details = {}) {
  return Object.freeze({ status: "rejected", code, message, ...details });
}

export async function loadMachineInput(input, { root = process.cwd() } = {}) {
  if (typeof input === "string") {
    if (/\.(?:md|html?)$/i.test(input))
      return machineInputRejected(
        "migration-required",
        "legacy projections require explicit JSON reconstruction",
        {
          path: input,
          readOnly: true,
        },
      );
    if (!/\.jsonl?$/i.test(input))
      return machineInputRejected("unsupported-format", "machine inputs must be canonical JSON", {
        path: input,
      });
    try {
      const path = machineInputPath(root, input);
      await assertMachineInputFile(root, path);
      const value = parseJson(await readFile(path, "utf8"));
      assertMachineInput(value);
      return Object.freeze({ status: "loaded", value, path: input });
    } catch (error) {
      return machineInputRejected(error.code ?? "invalid-json", error.message, { path: input });
    }
  }
  if (
    input?.schema === "csm-projection/1" ||
    input?.mediaType === "text/markdown" ||
    input?.mediaType === "text/html"
  )
    return machineInputRejected(
      "projection-input",
      "projection descriptors are not machine inputs",
    );
  try {
    assertMachineInput(input);
    return Object.freeze({ status: "loaded", value: input, path: null });
  } catch (error) {
    return machineInputRejected(error.code ?? "machine-input-rejected", error.message);
  }
}

export async function publish({
  source,
  projection,
  approval,
  interactionMode = "unknown",
  share,
  destination,
  htmlRequested = false,
  renderers = {},
  store,
  now = new Date(),
  ttlMs,
} = {}) {
  const validatedSource = validateSourceDescriptor(source);
  const validatedProjection =
    projection === undefined ? undefined : validateProjectionDescriptor(projection);
  const requested = resolveShare({ interactionMode, share, destination, htmlRequested });
  const outputs = {};
  if (requested === "none") return { share: requested, outputs, persisted: false };
  if (requested === "html" || requested === "both") {
    if (!needsHtml(requested, { destination, htmlRequested }))
      fail("HTML requires an explicit request or HTML destination", "html-explicit-required");
  }
  const selected = requested === "both" ? ["markdown", "html"] : [requested];
  for (const kind of selected) {
    const render = renderers[kind];
    if (typeof render !== "function")
      fail(`renderer callback missing for ${kind}`, "renderer-required");
    const result = await render({
      source: validatedSource,
      projection: validatedProjection,
      mediaType: MEDIA[kind],
    });
    const content = result?.content ?? result?.markdown ?? result?.html ?? result;
    const bytes = bytesOf(content);
    const descriptor = validateProjectionDescriptor(result?.projection ?? projection);
    if (descriptor.source.digest !== validatedSource.digest || descriptor.mediaType !== MEDIA[kind])
      fail("renderer projection does not match request", "projection-mismatch");
    if (sha256(bytes) !== descriptor.outputDigest)
      fail("renderer output digest does not match descriptor", "output-digest-mismatch");
    if (approval && !validateApproval(approval, descriptor, { now }))
      fail("approval does not match current projection", "stale-approval");
    outputs[kind] = {
      content: typeof content === "string" ? content : bytes,
      projection: descriptor,
      outputDigest: descriptor.outputDigest,
    };
    if (store)
      outputs[kind].storage = await store.put({
        sourceDigest: validatedSource.digest,
        schema: validatedSource.schema,
        mediaType: MEDIA[kind],
        content: bytes,
        ttlMs,
      });
  }
  return { share: requested, outputs, persisted: Boolean(store) };
}

export { MEDIA };
