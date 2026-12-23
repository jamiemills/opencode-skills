// Assurance & Supply Chain dimension — static parsers.
//
// T216 owns this module. It inventories dependency manifests, lockfiles, pins,
// dependency sources, licenses, SBOM/VEX/SARIF documents, tool configuration,
// tool results, accessibility artifacts, attestations, and standards
// references from bounded static artifacts. It NEVER resolves/installs
// packages, queries advisories, executes scanners, validates signatures,
// assesses license compatibility, or emits compliance/conformance/
// compatibility/vulnerability verdicts.
//
// Hard guarantees:
//   - Results are candidate records `{ category, path, status, details }`;
//     the model validates, privacy-filters, and freezes them.
//   - Standards references join ONLY exact schema identities through the T200
//     sidecar pack (`resolveAssuranceStandard`); unknown/restricted identities
//     never produce a standard record.
//   - SARIF and SBOM use the T206 projections (`projectSarif`, `projectSbom`);
//     VEX uses a minimal metadata projection (format, spec version, statement
//     count) with NO vulnerability identifiers or verdicts.
//   - Malformed result artifacts become diagnostics; valid peer evidence is
//     preserved (per-artifact atomicity). No copied control text or sensitive
//     result content is emitted.
//   - File/record caps are enforced deterministically and disclosed.
//
// ESM only. Zero npm deps. node: builtins only (imported here: none).
//
// Source-policy note (T201): this module imports only shared parsers, the
// T206 privacy projections, the standards pack, and the assurance model; it
// never touches node:fs / node:child_process / node:process / node:vm /
// node:module.

import { parseToml } from "../../shared/parse.mjs";
import { PRIVACY_LIMITS, projectSarif, projectSbom } from "../../shared/privacy.mjs";
import { resolveAssuranceStandard } from "../../standards/assurance-pack.mjs";

const PIN_SCOPES = new Set(["lockfile", "manifest", "requirements"]);
const SOURCE_KINDS = new Set(["git", "index", "registry", "repository"]);
const ACCESSIBILITY_KINDS = new Set(["config", "statement"]);

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------

const LOCK_FILES = Object.freeze({
  "bun.lock": "bun",
  "bun.lockb": "bun",
  "Cargo.lock": "cargo",
  "composer.lock": "composer",
  "deno.lock": "deno",
  "Gemfile.lock": "gemfile",
  "go.sum": "go",
  "mix.lock": "mix",
  "npm-shrinkwrap.json": "npm",
  "package-lock.json": "npm",
  "Pipfile.lock": "pipfile",
  "pdm.lock": "pdm",
  "pnpm-lock.yaml": "pnpm",
  "poetry.lock": "poetry",
  "uv.lock": "uv",
  "yarn.lock": "yarn",
});

const TOOL_CONFIG_FILES = Object.freeze({
  ".bandit": "bandit",
  ".gitguardian.yml": "gitguardian",
  ".gitleaks.toml": "gitleaks",
  ".gitleaks.yaml": "gitleaks",
  ".gitleaksignore": "gitleaks",
  ".grype.yaml": "grype",
  ".nancy": "nancy",
  ".npmrc": "npm",
  ".osv-scanner.yml": "osv-scanner",
  ".osv-scanner.yaml": "osv-scanner",
  ".semgrep.yml": "semgrep",
  ".semgrep.yaml": "semgrep",
  ".snyk": "snyk",
  "dependency-check.properties": "dependency-check",
  "osv-scanner.toml": "osv-scanner",
  "osv-scanner.yaml": "osv-scanner",
  "safety.conf": "safety",
  "trivy.yaml": "trivy",
});

const TOOL_RESULT_FILES = Object.freeze({
  "bandit-results.json": ["bandit", "json"],
  "dependency-check-report.json": ["dependency-check", "json"],
  "gitleaks-report.json": ["gitleaks", "json"],
  "osv-scanner-results.json": ["osv-scanner", "json"],
  "semgrep-results.json": ["semgrep", "json"],
  "snyk-report.json": ["snyk", "json"],
  "snyk.json": ["snyk", "json"],
  "trivy-results.json": ["trivy", "json"],
});

const ACCESSIBILITY_FILES = Object.freeze({
  ".axe.yaml": ["config"],
  ".pa11yci.json": ["config"],
  "a11y.md": ["statement"],
  "accessibility-statement.md": ["statement"],
  "accessibility.md": ["statement"],
  "pa11y-ci.json": ["config"],
  "pa11y.json": ["config"],
  "wcag.md": ["statement"],
});

const LICENSE_STEM = /^(LICENSE|LICENCE|COPYING|COPYRIGHT|NOTICE|UNLICENSE)(?=$|[._-])/i;
const SOURCE_EXTENSION =
  /\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kts?|scala|rb|php|pl|c|h|cc|cpp|hpp|cs|mm?|swift|dart|lua|exs?|erl|cljs?|sh|bash|zsh|ps1|sql|vue|svelte|s?css|less)$/i;
// Nested pages such as `docs/copyright.md` are prose about the subject.
const PROSE_PAGE = /\.(?:md|markdown|rst|adoc|html)$/i;

// A licence file is the stem with any suffix (`-binary`, `.en.md`, `.OpenSSL`)
// except a source-code extension. A nested, lower-case "copyright"/"notice"
// documentation page does not count either.
// Accepted: nested lower-case notice/copyright markdown pages are not counted,
// and a .pl suffix is read as Perl even on a Polish licence text.
function isLicenseFile(path) {
  const base = basenameOf(path);
  const stem = base.match(LICENSE_STEM)?.[1];
  if (stem === undefined || SOURCE_EXTENSION.test(base)) return false;
  const nestedProse = path.includes("/") && PROSE_PAGE.test(base);
  return !(nestedProse && (stem === "copyright" || stem === "notice"));
}

const MANIFEST_DEEP = new Set([
  "Cargo.toml",
  "composer.json",
  "package.json",
  "pyproject.toml",
  "requirements.txt",
]);

function basenameOf(path) {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? "";
}

function extensionOf(path) {
  const base = basenameOf(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function isDeepManifest(path) {
  const base = basenameOf(path);
  if (MANIFEST_DEEP.has(base)) return true;
  if (/^requirements(?:[-._].*)?\.txt$/i.test(base)) return true;
  if (base === "requirements.txt" || base === "requirements-dev.txt") return true;
  return false;
}

/**
 * Classify a repository-relative path into an assurance artifact kind.
 * @param {string} path
 * @returns {{ kind: string, format: string }|null} `kind` is one of
 *   `manifest`, `lock`, `sbom`, `vex`, `sarif`, `configuration`,
 *   `tool_result`, `accessibility`, `attestation`, or `license`; `format` is
 *   `json` or `text`. Returns null for non-assurance paths.
 */
export function classifyAssurancePath(path) {
  const base = basenameOf(path);
  const ext = extensionOf(path);

  if (Object.hasOwn(LOCK_FILES, base)) {
    if (base === "bun.lockb") return { kind: "lock", format: "binary" };
    return {
      kind: "lock",
      format:
        base === "deno.lock" ||
        base === "Pipfile.lock" ||
        base === "composer.lock" ||
        base === "package-lock.json" ||
        base === "npm-shrinkwrap.json"
          ? "json"
          : "text",
    };
  }
  if (isDeepManifest(path))
    return { kind: "manifest", format: /\.json$/i.test(base) ? "json" : "text" };
  if (
    base === "Gemfile" ||
    base === "go.mod" ||
    base === "Pipfile" ||
    base === "setup.cfg" ||
    base === "setup.py"
  ) {
    return { kind: "manifest", format: "text" };
  }
  if (Object.hasOwn(TOOL_CONFIG_FILES, base)) return { kind: "configuration", format: "text" };
  if (Object.hasOwn(TOOL_RESULT_FILES, base)) return { kind: "tool_result", format: "text" };
  if (Object.hasOwn(ACCESSIBILITY_FILES, base)) return { kind: "accessibility", format: "text" };
  if (isLicenseFile(path)) return { kind: "license", format: "text" };

  if (
    /\.sbom\.json$/i.test(base) ||
    base === "bom.json" ||
    base === "cyclonedx.json" ||
    base === "sbom.json" ||
    /\.cdx\.json$/i.test(base) ||
    /\.spdx\.json$/i.test(base) ||
    base === "spdx.json"
  ) {
    return { kind: "sbom", format: "json" };
  }
  if (base === "openvex.json" || /\.vex\.json$/i.test(base)) return { kind: "vex", format: "json" };
  if (ext === ".sarif" || /\.sarif\.json$/i.test(base)) return { kind: "sarif", format: "json" };
  if (
    /\.intoto\.jsonl$/i.test(base) ||
    /\.att$/i.test(base) ||
    /\.attestation(?:\.json)?$/i.test(base) ||
    /\.sigstore\.json$/i.test(base)
  ) {
    return { kind: "attestation", format: "text" };
  }
  if (/^provenance(?:\.intoto)?\.jsonl?$/i.test(base))
    return { kind: "attestation", format: "json" };
  return null;
}

export function discoverAssuranceArtifacts(files) {
  return [...files].filter((path) => classifyAssurancePath(path) !== null).toSorted();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function boundedToken(value, maximum = 128) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum ||
    /[^\x20-\x7e]/.test(value) ||
    value !== value.trim()
  )
    return null;
  return value;
}

function diagnostic(path, status, reason) {
  return { path, status, reason };
}

function candidate(category, path, status, details) {
  return { category, path, status, details };
}

function safeHost(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return null;
  let candidateValue = value;
  if (candidateValue.startsWith("git+")) candidateValue = candidateValue.slice(4);
  if (candidateValue.startsWith("registry+")) candidateValue = candidateValue.slice(9);
  if (candidateValue.startsWith("ssh://")) candidateValue = candidateValue.slice(6);
  if (!/^https?:\/\//.test(candidateValue)) {
    const at = candidateValue.indexOf("@");
    const withoutUser = at === -1 ? candidateValue : candidateValue.slice(at + 1);
    const host = withoutUser.split("/")[0];
    if (/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) return host.toLowerCase();
    return null;
  }
  let parsed;
  try {
    parsed = new URL(candidateValue);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(parsed.hostname)) return null;
  return parsed.hostname.toLowerCase();
}

function sourceRecord(path, kind, rawUrl, label) {
  if (!SOURCE_KINDS.has(kind)) return null;
  const host = safeHost(rawUrl);
  if (host === null) return null;
  const details = { host, kind, label: label ?? null };
  return candidate("source", path, "observed", details);
}

const SCOPED_PACKAGE = /^@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;

// A scoped npm name is recorded in its package-URL form (`%40scope/name`). A
// literal `@scope` reads as an owner identity to the downstream privacy gates,
// which would withhold the record or abort the pipeline.
function packageToken(name) {
  return typeof name === "string" && SCOPED_PACKAGE.test(name) ? `%40${name.slice(1)}` : name;
}

function pinRecord(path, name, version, scope) {
  if (!PIN_SCOPES.has(scope)) return null;
  const packageName = packageToken(name);
  for (const value of [packageName, version]) {
    if (boundedToken(value) === null || value.includes(" ")) return null;
  }
  return candidate("pin", path, "observed", { package: packageName, scope, version });
}

// `name[extras]==version` or `===version`; wildcard versions are ranges.
const REQUIREMENT_PIN = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*===?\s*([^\s;,]+)/;

function requirementPin(path, spec, scope) {
  const match = spec.match(REQUIREMENT_PIN);
  if (match === null || match[2].includes("*")) return null;
  return pinRecord(path, match[1], match[2], scope);
}

function standardRecord(path, identity) {
  const standard = resolveAssuranceStandard(identity);
  if (standard === null) return null;
  return candidate("standard", path, "observed", {
    registryId: standard.registryId,
    editionKey: standard.editionKey,
    disposition: standard.disposition,
  });
}

// Parsers never truncate: the model alone caps each category, so that whatever
// it drops is counted and disclosed.
function pushRecord(records, value) {
  if (value !== null) records.push(value);
}

// ---------------------------------------------------------------------------
// Manifest parsers
// ---------------------------------------------------------------------------

function licenseIdentifier(value) {
  const token = String(value)
    .split(/\s+(?:AND|OR)\s+/i)[0]
    .trim();
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(token)
  )
    return null;
  return token;
}

function licenseFromDeclared(value, path, records) {
  if (typeof value === "string") {
    const id = licenseIdentifier(value);
    if (id !== null) {
      records.push(
        candidate("license", path, "observed", { declared: "manifest", identifier: id }),
      );
    }
    return;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.type === "string"
  ) {
    const id = licenseIdentifier(value.type);
    if (id !== null) {
      records.push(
        candidate("license", path, "observed", { declared: "manifest", identifier: id }),
      );
    }
  }
}

function parsePackageJson(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  records.push(
    candidate("manifest", path, "observed", { format: "package_json", ecosystem: "javascript" }),
  );
  licenseFromDeclared(value.license, path, records);
  if (Array.isArray(value.licenses)) {
    for (const entry of value.licenses) licenseFromDeclared(entry?.type ?? entry, path, records);
  }
  const buckets = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  for (const bucket of buckets) {
    const deps = value[bucket];
    if (deps === null || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec === "string" && /^(?:git\+https?|https?):\/\//.test(spec)) {
        pushRecord(records, sourceRecord(path, "git", spec, "git"));
      }
      if (typeof spec !== "string" || !EXACT_VERSION.test(spec)) continue;
      pushRecord(records, pinRecord(path, name, spec, "manifest"));
    }
  }
  return { records, diagnostics };
}

function parseRequirements(text, path) {
  const records = [];
  const diagnostics = [];
  records.push(
    candidate("manifest", path, "observed", { format: "requirements", ecosystem: null }),
  );
  const lines = String(text ?? "").split(/\r?\n/);
  for (const raw of lines) {
    let line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const hash = line.indexOf(" #");
    if (hash !== -1) line = line.slice(0, hash).trim();
    const index = line.match(
      /^(?:-i|--index-url|--extra-index-url)(?:\s*=\s*|\s+)?(https?:\/\/\S+)/,
    );
    if (index !== null) {
      if (boundedToken(index[1], 256) !== null) {
        pushRecord(records, sourceRecord(path, "index", index[1], "index"));
      }
      continue;
    }
    pushRecord(records, requirementPin(path, line, "requirements"));
  }
  return { records, diagnostics };
}

function parsePyproject(text, path) {
  const records = [];
  const diagnostics = [];
  let doc;
  try {
    doc = parseToml(text ?? "");
  } catch {
    return { records, diagnostics: [diagnostic(path, "malformed", "PARSE_UNSUPPORTED")] };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  records.push(
    candidate("manifest", path, "observed", { format: "pyproject_toml", ecosystem: "python" }),
  );
  const project = doc.project;
  if (project !== null && typeof project === "object" && !Array.isArray(project)) {
    licenseFromDeclared(project.license, path, records);
    if (Array.isArray(project.dependencies)) {
      for (const spec of project.dependencies) {
        if (typeof spec === "string") pushRecord(records, requirementPin(path, spec, "manifest"));
      }
    }
  }
  const tool = doc.tool;
  if (tool !== null && typeof tool === "object" && !Array.isArray(tool)) {
    const uv = tool.uv;
    if (
      uv !== null &&
      typeof uv === "object" &&
      !Array.isArray(uv) &&
      typeof uv["index-url"] === "string"
    ) {
      pushRecord(records, sourceRecord(path, "index", uv["index-url"], "index"));
    }
    const pip = tool.pip;
    if (
      pip !== null &&
      typeof pip === "object" &&
      !Array.isArray(pip) &&
      typeof pip["index-url"] === "string"
    ) {
      pushRecord(records, sourceRecord(path, "index", pip["index-url"], "index"));
    }
    const poetry = tool.poetry;
    if (
      poetry !== null &&
      typeof poetry === "object" &&
      !Array.isArray(poetry) &&
      poetry.license != null
    ) {
      licenseFromDeclared(poetry.license, path, records);
    }
  }
  return { records, diagnostics };
}

function parseCargoToml(text, path) {
  const records = [];
  const diagnostics = [];
  let doc;
  try {
    doc = parseToml(text ?? "");
  } catch {
    return { records, diagnostics: [diagnostic(path, "malformed", "PARSE_UNSUPPORTED")] };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  records.push(
    candidate("manifest", path, "observed", { format: "cargo_toml", ecosystem: "rust" }),
  );
  const pkg = doc.package;
  if (pkg !== null && typeof pkg === "object" && !Array.isArray(pkg)) {
    licenseFromDeclared(pkg.license, path, records);
  }
  for (const bucket of ["dependencies", "dev-dependencies", "build-dependencies"]) {
    const deps = doc[bucket];
    if (deps === null || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const [name, value] of Object.entries(deps)) {
      let version = null;
      if (typeof value === "string") {
        version = value.startsWith("=") ? value.slice(1).trim() : null;
      } else if (value !== null && typeof value === "object" && typeof value.version === "string") {
        version = value.version.startsWith("=") ? value.version.slice(1).trim() : null;
      }
      if (version !== null && EXACT_VERSION.test(version)) {
        pushRecord(records, pinRecord(path, name, version, "manifest"));
      }
    }
  }
  return { records, diagnostics };
}

function parseComposerJson(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  records.push(
    candidate("manifest", path, "observed", { format: "composer_json", ecosystem: "php" }),
  );
  licenseFromDeclared(value.license, path, records);
  if (Array.isArray(value.license)) {
    for (const entry of value.license) licenseFromDeclared(entry, path, records);
  }
  return { records, diagnostics };
}

function parseManifest({ path, text, value, _format }) {
  const base = basenameOf(path);
  if (base === "package.json") return parsePackageJson(value, path);
  if (base === "requirements.txt" || /^requirements(?:[-._].*)?\.txt$/i.test(base))
    return parseRequirements(text, path);
  if (base === "pyproject.toml") return parsePyproject(text, path);
  if (base === "Cargo.toml") return parseCargoToml(text, path);
  if (base === "composer.json") return parseComposerJson(value, path);
  const formatName = {
    Gemfile: "gemfile",
    Pipfile: "pipfile",
    "go.mod": "go_mod",
    "setup.cfg": "setup_cfg",
    "setup.py": "setup_py",
  }[base];
  if (formatName !== undefined) {
    return {
      records: [candidate("manifest", path, "observed", { format: formatName, ecosystem: null })],
      diagnostics: [],
    };
  }
  return { records: [], diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
}

// ---------------------------------------------------------------------------
// Lockfile parsers
// ---------------------------------------------------------------------------

function isMap(node) {
  return node !== null && typeof node === "object" && !Array.isArray(node);
}

function parseNpmLock(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  records.push(candidate("lock", path, "observed", { format: "npm" }));
  const add = (name, entry) => {
    let version = entry.version;
    if (typeof version !== "string") return;
    // lockfileVersion 1 records aliases as `npm:name@version` and git
    // dependencies as a URL in the version field.
    const alias = version.match(/^npm:(.+)@([^@]+)$/);
    if (alias !== null) [, name, version] = alias;
    if (/^git(?:\+[a-z]+)?:\/\//.test(version)) {
      pushRecord(records, sourceRecord(path, "git", version, "git"));
    } else if (!version.includes(":")) {
      pushRecord(records, pinRecord(path, name, version, "lockfile"));
    }
    if (typeof entry.resolved === "string") {
      pushRecord(records, sourceRecord(path, "registry", entry.resolved, "registry"));
    }
  };
  if (isMap(value.packages)) {
    for (const [key, entry] of Object.entries(value.packages)) {
      // A key outside `node_modules` is a local (workspace or linked) package.
      const marker = key.lastIndexOf("node_modules/");
      if (marker === -1 || !isMap(entry) || entry.link === true) continue;
      const installed = key.slice(marker + "node_modules/".length);
      add(typeof entry.name === "string" ? entry.name : installed, entry);
    }
  } else if (isMap(value.dependencies)) {
    const stack = [value.dependencies];
    while (stack.length > 0) {
      for (const [name, entry] of Object.entries(stack.pop())) {
        if (!isMap(entry)) continue;
        add(name, entry);
        if (isMap(entry.dependencies)) stack.push(entry.dependencies);
      }
    }
  } else if (![1, 2, 3].includes(value.lockfileVersion)) {
    diagnostics.push(diagnostic(path, "unsupported", "UNKNOWN_SCHEMA"));
  }
  return { records, diagnostics };
}

const CRATES_IO =
  /^(?:registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io\/?)$/;

function cargoSource(path, source) {
  if (source.startsWith("git+")) return sourceRecord(path, "git", source, "git");
  const label = CRATES_IO.test(source) ? "crates.io" : "registry";
  return sourceRecord(path, "registry", source.replace(/^sparse\+/, ""), label);
}

function parseCargoLock(text, path) {
  const records = [];
  const diagnostics = [];
  let doc;
  try {
    doc = parseToml(text ?? "");
  } catch {
    return { records, diagnostics: [diagnostic(path, "malformed", "PARSE_UNSUPPORTED")] };
  }
  records.push(candidate("lock", path, "observed", { format: "cargo" }));
  const packages = Array.isArray(doc.package) ? doc.package : [];
  for (const pkg of packages) {
    if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) continue;
    pushRecord(records, pinRecord(path, pkg.name, pkg.version, "lockfile"));
    if (typeof pkg.source === "string") {
      pushRecord(records, cargoSource(path, pkg.source));
    }
  }
  return { records, diagnostics };
}

const UV_LOCAL_SOURCES = Object.freeze(["directory", "editable", "virtual"]);

function parseUvLock(text, path) {
  const records = [];
  const diagnostics = [];
  let doc;
  try {
    doc = parseToml(text ?? "");
  } catch {
    return { records, diagnostics: [diagnostic(path, "malformed", "PARSE_UNSUPPORTED")] };
  }
  records.push(candidate("lock", path, "observed", { format: "uv" }));
  const packages = Array.isArray(doc.package) ? doc.package : [];
  for (const pkg of packages) {
    if (!isMap(pkg) || UV_LOCAL_SOURCES.some((kind) => typeof pkg.source?.[kind] === "string")) {
      continue;
    }
    pushRecord(records, pinRecord(path, pkg.name, pkg.version, "lockfile"));
    if (
      pkg.source !== null &&
      typeof pkg.source === "object" &&
      !Array.isArray(pkg.source) &&
      typeof pkg.source.registry === "string"
    ) {
      pushRecord(records, sourceRecord(path, "index", pkg.source.registry, "index"));
    }
  }
  return { records, diagnostics };
}

function parsePoetryLock(text, path) {
  const records = [];
  const diagnostics = [];
  let doc;
  try {
    doc = parseToml(text ?? "");
  } catch {
    return { records, diagnostics: [diagnostic(path, "malformed", "PARSE_UNSUPPORTED")] };
  }
  records.push(candidate("lock", path, "observed", { format: "poetry" }));
  const packages = Array.isArray(doc.package) ? doc.package : [];
  for (const pkg of packages) {
    if (!isMap(pkg) || ["directory", "file"].includes(pkg.source?.type)) continue;
    pushRecord(records, pinRecord(path, pkg.name, pkg.version, "lockfile"));
  }
  return { records, diagnostics };
}

function parsePipfileLock(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  records.push(candidate("lock", path, "observed", { format: "pipfile" }));
  for (const bucket of ["default", "develop"]) {
    const deps = value[bucket];
    if (deps === null || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const [name, entry] of Object.entries(deps)) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      pushRecord(records, pinRecord(path, name, entry.version, "lockfile"));
    }
  }
  if (
    value._meta !== null &&
    typeof value._meta === "object" &&
    !Array.isArray(value._meta) &&
    Array.isArray(value._meta.sources)
  ) {
    for (const source of value._meta.sources) {
      if (source !== null && typeof source === "object" && typeof source.url === "string") {
        pushRecord(records, sourceRecord(path, "index", source.url, "index"));
      }
    }
  }
  return { records, diagnostics };
}

function parseComposerLock(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  records.push(candidate("lock", path, "observed", { format: "composer" }));
  for (const bucket of ["packages", "packages-dev"]) {
    const list = value[bucket];
    if (!Array.isArray(list)) continue;
    for (const pkg of list) {
      if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) continue;
      pushRecord(records, pinRecord(path, pkg.name, pkg.version, "lockfile"));
      const distUrl = pkg.dist?.url;
      const sourceUrl = pkg.source?.url;
      const url =
        typeof distUrl === "string" ? distUrl : typeof sourceUrl === "string" ? sourceUrl : null;
      if (url !== null) pushRecord(records, sourceRecord(path, "repository", url, "repository"));
    }
  }
  return { records, diagnostics };
}

// A dependency on a directory or file of this machine, not a published package.
const LOCAL_RANGE = /^(?:(?:workspace|portal|link|file):|\.{1,2}\/|\/|~\/)/;

const YARN_PACKAGE_NAME = /^(?:@[^/@\s]+\/)?[^@\s:/]+$/;

// Read the package a top-level yarn.lock line declares, for both the classic
// (`name@range:`) and Berry (`"name@npm:range":`) forms. Returns the name,
// null for entries that are not third-party packages, or undefined when the
// line is not a recognised header.
function yarnHeader(line) {
  if (line === "__metadata:") return null;
  if (!line.endsWith(":")) return undefined;
  const spec = line.slice(0, -1).split(",")[0].trim().replace(/^"|"$/g, "");
  const at = spec.indexOf("@", 1);
  if (at === -1) return undefined;
  const range = spec.slice(at + 1);
  if (LOCAL_RANGE.test(range)) return null;
  const alias = range.match(/^npm:((?:@[^/@]+\/)?[^@]+)@/);
  const name = alias === null ? spec.slice(0, at) : alias[1];
  return YARN_PACKAGE_NAME.test(name) ? name : undefined;
}

function parseYarnLock(text, path) {
  const records = [];
  const diagnostics = [];
  records.push(candidate("lock", path, "observed", { format: "yarn" }));
  const lines = String(text ?? "").split(/\r?\n/);
  let currentName = null;
  let unrecognised = false;
  for (const line of lines) {
    if (line === "" || line.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      // Every top-level line ends the previous entry, recognised or not.
      const header = yarnHeader(line.trimEnd());
      unrecognised ||= header === undefined;
      currentName = header ?? null;
      continue;
    }
    if (currentName === null) continue;
    const version = line.match(/^ {2}version:? +"?([^"\s]+)"?\s*$/);
    if (version) {
      pushRecord(records, pinRecord(path, currentName, version[1], "lockfile"));
      continue;
    }
    const resolved = line.match(/^ {2}resolved "([^"]+)"/);
    if (resolved) {
      pushRecord(records, sourceRecord(path, "registry", resolved[1], "registry"));
    }
  }
  if (unrecognised) diagnostics.push(diagnostic(path, "unsupported", "UNRECOGNIZED_ENTRY"));
  return { records, diagnostics };
}

// `name@ref` (lockfile 6 and later) and `name/version` (lockfile 5) keys.
const PNPM_AT_KEY = /^((?:@[^/@]+\/)?[^/@]+)@(.+)$/;
const PNPM_SLASH_KEY = /^((?:@[^/@]+\/)?[^/@]+)\/(\d[^/]*)$/;
const REMOTE_REF = /^(?:https?|git(?:\+[a-z]+)?|ssh):\/\//;
const HOSTED_KEY = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^@]+\/[^@]+$/;

// Records one key of the `packages:` mapping; false when it is not understood.
function pnpmEntry(records, path, key) {
  // Drop the leading `/` of older keys and any `(peer@version)` suffix.
  const id = key.replace(/^\//, "").replace(/\(.*$/, "");
  if (LOCAL_RANGE.test(id)) return true;
  const at = PNPM_AT_KEY.exec(id);
  const slash = at === null ? PNPM_SLASH_KEY.exec(id) : null;
  if (at === null && slash === null) {
    if (!HOSTED_KEY.test(id)) return false;
    pushRecord(records, sourceRecord(path, "git", `https://${id}`, "git"));
    return true;
  }
  const name = (at ?? slash)[1];
  // Lockfile 5 appends the peer set to the version after `_`.
  const ref = at === null ? slash[2].split("_")[0] : at[2];
  if (LOCAL_RANGE.test(ref)) return true;
  if (REMOTE_REF.test(ref)) {
    pushRecord(records, sourceRecord(path, "git", ref, "git"));
    return true;
  }
  if (!EXACT_VERSION.test(ref)) return false;
  pushRecord(records, pinRecord(path, name, ref, "lockfile"));
  return true;
}

// A line reader for the block mapping pnpm writes; anything else under
// `packages:` is disclosed rather than guessed at.
function parsePnpmLock(text, path) {
  const records = [candidate("lock", path, "observed", { format: "pnpm" })];
  const diagnostics = [];
  let inPackages = false;
  let keys = 0;
  let unrecognised = false;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!line.startsWith(" ")) {
      keys = 0;
      inPackages = /^packages:\s*(?:\{\})?\s*$/.test(line);
      unrecognised ||= !inPackages && line.startsWith("packages:");
      continue;
    }
    if (!inPackages) continue;
    // Only the keys, indented by two spaces, name packages; a section that
    // starts deeper is not laid out as expected.
    if (line.startsWith("   ")) {
      unrecognised ||= keys === 0;
      continue;
    }
    keys++;
    const key = /^ {2}(?:'([^']+)'|"([^"]+)"|([^'"?\s][^\s]*(?: [^\s:]+)*)):(?: \{\})?\s*$/.exec(
      line,
    );
    if (key === null || !pnpmEntry(records, path, key[1] ?? key[2] ?? key[3])) unrecognised = true;
  }
  if (unrecognised) {
    diagnostics.push(diagnostic(path, "unsupported", "UNRECOGNIZED_ENTRY"));
  }
  return { records, diagnostics };
}

function parseLock({ path, text, value }) {
  const base = basenameOf(path);
  switch (base) {
    case "package-lock.json":
    case "npm-shrinkwrap.json":
      return parseNpmLock(value, path);
    case "Cargo.lock":
      return parseCargoLock(text, path);
    case "uv.lock":
      return parseUvLock(text, path);
    case "poetry.lock":
      return parsePoetryLock(text, path);
    case "Pipfile.lock":
      return parsePipfileLock(value, path);
    case "composer.lock":
      return parseComposerLock(value, path);
    case "yarn.lock":
      return parseYarnLock(text, path);
    case "pnpm-lock.yaml":
      return parsePnpmLock(text, path);
    case "pdm.lock":
      return {
        records: [candidate("lock", path, "observed", { format: "pdm" })],
        diagnostics: [],
      };
    case "deno.lock":
      return {
        records: [candidate("lock", path, "observed", { format: "deno" })],
        diagnostics: [],
      };
    case "go.sum":
    case "Gemfile.lock":
    case "mix.lock":
    case "bun.lock":
    case "bun.lockb":
      return {
        records: [
          candidate("lock", path, "observed", {
            format: {
              "go.sum": "go",
              "Gemfile.lock": "gemfile",
              "mix.lock": "mix",
              "bun.lock": "bun",
              "bun.lockb": "bun",
            }[base],
          }),
        ],
        diagnostics: [],
      };
    default:
      return { records: [], diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
  }
}

// ---------------------------------------------------------------------------
// SBOM / VEX / SARIF
// ---------------------------------------------------------------------------

// projectSbom bounds the node count of its whole input, which real documents
// exceed at a few hundred components. Hand it only the fields it reads, in
// batches, so every emitted value still passes its checks.
const SBOM_BATCH = 500;
const SBOM_FIELDS = Object.freeze([
  "name",
  "version",
  "versionInfo",
  "purl",
  "licenseConcluded",
  "licenseDeclared",
]);

function slimComponent(component) {
  if (component === null || typeof component !== "object") return component;
  const slim = {};
  for (const field of SBOM_FIELDS) {
    if (component[field] !== undefined) slim[field] = component[field];
  }
  if (Array.isArray(component.licenses)) {
    slim.licenses = component.licenses.map((item) => {
      const id = item?.license?.id;
      if (id !== undefined && id !== null) return { license: { id } };
      return item?.expression === undefined ? {} : { expression: item.expression };
    });
  }
  return slim;
}

function projectComponents(value, diagnostics, path) {
  const key = Array.isArray(value.components) ? "components" : "packages";
  const stack = Array.isArray(value[key]) ? [...value[key]] : [];
  const components = [];
  let total = 0;
  while (stack.length > 0) {
    const component = stack.pop();
    total++;
    if (components.length < PRIVACY_LIMITS.maxItems) components.push(slimComponent(component));
    if (Array.isArray(component?.components)) {
      for (const child of component.components) stack.push(child);
    }
  }
  const omitted = total - components.length;
  if (omitted > 0) diagnostics.push(diagnostic(path, "capped", "CAP"));
  const header = {};
  for (const field of ["bomFormat", "specVersion", "spdxVersion"]) {
    if (value[field] !== undefined) header[field] = value[field];
  }
  const coordinates = new Set();
  const licenses = new Set();
  let projection = null;
  for (let start = 0; projection === null || start < components.length; start += SBOM_BATCH) {
    projection = projectSbom({ ...header, [key]: components.slice(start, start + SBOM_BATCH) });
    for (const coordinate of projection.packageCoordinates) coordinates.add(coordinate);
    for (const license of projection.licenses) licenses.add(license);
  }
  return {
    projection: {
      ...projection,
      componentCount: total,
      licenses: [...licenses].toSorted(),
      packageCoordinates: [...coordinates].toSorted(),
    },
    omitted,
  };
}

function parseSbom(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  let format = null;
  let specVersion = null;
  let projected;
  try {
    if (value.bomFormat === "CycloneDX") {
      format = "CycloneDX";
      specVersion = typeof value.specVersion === "string" ? value.specVersion : null;
      projected = projectComponents(value, diagnostics, path);
    } else if (typeof value.spdxVersion === "string") {
      format = "SPDX";
      specVersion = value.spdxVersion;
      projected = projectComponents(value, diagnostics, path);
    } else {
      return { records, diagnostics: [diagnostic(path, "unsupported", "UNKNOWN_SCHEMA")] };
    }
  } catch {
    return { records, diagnostics: [diagnostic(path, "malformed", "PROJECTION_FAILED")] };
  }
  const { projection, omitted } = projected;
  records.push(candidate("sbom", path, "observed", { format, specVersion, projection }));
  if (format === "CycloneDX" && specVersion === "1.7") {
    pushRecord(records, standardRecord(path, "sbom:CycloneDX:1.7"));
  } else if (format === "SPDX" && specVersion === "SPDX-2.3") {
    pushRecord(records, standardRecord(path, "sbom:SPDX:SPDX-2.3"));
  }
  return omitted > 0 ? { records, diagnostics, omitted } : { records, diagnostics };
}

function parseVex(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  const context = value["@context"];
  const isOpenVex = typeof context === "string" && /openvex/i.test(context);
  if (!isOpenVex) {
    return { records, diagnostics: [diagnostic(path, "unsupported", "UNKNOWN_SCHEMA")] };
  }
  const specMatch = String(context).match(/v(\d+\.\d+(?:\.\d+)?)/);
  const specVersion = specMatch ? specMatch[1] : null;
  const statementCount = Array.isArray(value.statements) ? value.statements.length : 0;
  records.push(
    candidate("vex", path, "observed", { format: "OpenVEX", specVersion, statementCount }),
  );
  if (specVersion === "0.2.0") {
    pushRecord(records, standardRecord(path, "vex:OpenVEX:0.2.0"));
  }
  return { records, diagnostics };
}

const SARIF_BATCH = 500;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// The projection input must be plain data, which has no `undefined`.
const only = (key, value) => (value === undefined ? {} : { [key]: value });

// As for SBOMs: hand projectSarif only the fields it reads, in batches, and no
// more results than it accepts. The counts stay true and every projected value
// still passes its checks.
function projectRuns(value, diagnostics, path) {
  const runs = value?.runs;
  if (!Array.isArray(runs) || runs.length > PRIVACY_LIMITS.maxItems) {
    return { projection: projectSarif(value), omitted: 0 };
  }
  const header = value.version === undefined ? {} : { version: value.version };
  const tools = new Set();
  const rules = new Set();
  const project = (batch) => {
    const projection = projectSarif({ ...header, runs: batch });
    for (const tool of projection.tools) tools.add(tool);
    for (const rule of projection.rules) rules.add(rule);
    return projection;
  };
  let projection = project([]);
  let resultCount = 0;
  let projected = 0;
  for (const run of runs) {
    if (!isRecord(run)) project([run]);
    const driver = run.tool?.driver;
    const declared = Array.isArray(driver?.rules) ? driver.rules : [];
    const results = Array.isArray(run.results) ? run.results : [];
    resultCount += results.length;
    const taken = Math.min(results.length, PRIVACY_LIMITS.maxItems - projected);
    projected += taken;
    for (
      let start = 0;
      start === 0 || start < declared.length || start < taken;
      start += SARIF_BATCH
    ) {
      project([
        {
          tool: {
            driver: {
              ...only("name", driver?.name),
              rules: declared.slice(start, start + SARIF_BATCH).map((rule) => only("id", rule?.id)),
            },
          },
          results: results
            .slice(start, Math.min(start + SARIF_BATCH, taken))
            .map((result) => only("ruleId", result?.ruleId)),
        },
      ]);
    }
  }
  const listed = [...rules].toSorted();
  const omitted = resultCount - projected + Math.max(0, listed.length - PRIVACY_LIMITS.maxItems);
  if (omitted > 0) diagnostics.push(diagnostic(path, "capped", "CAP"));
  return {
    projection: {
      ...projection,
      runCount: runs.length,
      resultCount,
      tools: [...tools].toSorted(),
      rules: listed.slice(0, PRIVACY_LIMITS.maxItems),
    },
    omitted,
  };
}

function parseSarif(value, path) {
  const records = [];
  const diagnostics = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, diagnostics: [diagnostic(path, "malformed", "MALFORMED")] };
  }
  let projected;
  try {
    projected = projectRuns(value, diagnostics, path);
  } catch {
    return { records, diagnostics: [diagnostic(path, "malformed", "PROJECTION_FAILED")] };
  }
  const { projection, omitted } = projected;
  const version = typeof value.version === "string" ? value.version : null;
  records.push(candidate("sarif", path, "observed", { projection, version }));
  if (version === "2.1.0") {
    pushRecord(records, standardRecord(path, "sarif:2.1.0"));
  }
  return omitted > 0 ? { records, diagnostics, omitted } : { records, diagnostics };
}

// ---------------------------------------------------------------------------
// Configuration / tool results / accessibility / attestation / license
// ---------------------------------------------------------------------------

function parseConfiguration(path) {
  const base = basenameOf(path);
  const tool = TOOL_CONFIG_FILES[base];
  if (tool === undefined) {
    return { records: [], diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
  }
  return { records: [candidate("configuration", path, "observed", { tool })], diagnostics: [] };
}

function parseToolResult(path) {
  const base = basenameOf(path);
  const entry = TOOL_RESULT_FILES[base];
  if (entry === undefined) {
    return { records: [], diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
  }
  const [tool, format] = entry;
  return {
    records: [candidate("tool_result", path, "observed", { format, tool })],
    diagnostics: [],
  };
}

function parseAccessibility({ path, text, value }) {
  const base = basenameOf(path);
  const kinds = ACCESSIBILITY_FILES[base];
  const kind = kinds !== undefined ? kinds[0] : "statement";
  const records = [];
  const diagnostics = [];
  const source = typeof text === "string" ? text : typeof value === "string" ? value : "";
  const declared = /WCAG\s*2\.2\b/i.test(source) ? "wcag:2.2" : null;
  if (!ACCESSIBILITY_KINDS.has(kind)) {
    return { records, diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
  }
  records.push(candidate("accessibility", path, "observed", { declared, kind }));
  if (declared === "wcag:2.2") {
    pushRecord(records, standardRecord(path, "accessibility:WCAG:2.2"));
  }
  return { records, diagnostics };
}

function parseAttestation(path) {
  const base = basenameOf(path);
  if (/\.intoto\.jsonl$/i.test(base) || /^provenance(?:\.intoto)?\.jsonl?$/i.test(base)) {
    return {
      records: [
        candidate("attestation", path, "observed", { format: "in-toto", kind: "statement" }),
      ],
      diagnostics: [],
    };
  }
  if (/\.att$/i.test(base))
    return {
      records: [candidate("attestation", path, "observed", { format: "in-toto", kind: "link" })],
      diagnostics: [],
    };
  if (/\.attestation(?:\.json)?$/i.test(base)) {
    return {
      records: [
        candidate("attestation", path, "observed", { format: "in-toto", kind: "statement" }),
      ],
      diagnostics: [],
    };
  }
  if (/\.sigstore\.json$/i.test(base)) {
    return {
      records: [candidate("attestation", path, "observed", { format: "sigstore", kind: "bundle" })],
      diagnostics: [],
    };
  }
  return { records: [], diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
}

function parseLicense(path) {
  if (!isLicenseFile(path)) {
    return { records: [], diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
  }
  return {
    records: [candidate("license", path, "observed", { declared: "file", identifier: null })],
    diagnostics: [],
  };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Extract assurance candidate records from one bounded artifact.
 * @param {object} input - `{ path, text, value, format, kind }`.
 * @returns {{ records: object[], diagnostics: object[], omitted?: number }}
 *   Candidate records (not yet frozen; the model validates and freezes them),
 *   diagnostics, and the number of artifact entries that were not read.
 *   Never throws on content; malformed/unsupported content produces
 *   diagnostics.
 */
export function extractAssuranceArtifact({ path, text, value, format, kind = null }) {
  const effectiveKind = kind ?? classifyAssurancePath(path)?.kind ?? null;
  switch (effectiveKind) {
    case "manifest":
      return parseManifest({ path, text, value, format });
    case "lock":
      return parseLock({ path, text, value });
    case "sbom":
      return parseSbom(value, path);
    case "vex":
      return parseVex(value, path);
    case "sarif":
      return parseSarif(value, path);
    case "configuration":
      return parseConfiguration(path);
    case "tool_result":
      return parseToolResult(path);
    case "accessibility":
      return parseAccessibility({ path, text, value });
    case "attestation":
      return parseAttestation(path);
    case "license":
      return parseLicense(path);
    default:
      return { records: [], diagnostics: [diagnostic(path, "unsupported", "UNSUPPORTED")] };
  }
}
