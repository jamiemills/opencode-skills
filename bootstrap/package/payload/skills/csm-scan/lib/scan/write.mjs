import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { atomicWrite } from "../../../../lib/durable-json/index.mjs";

import { createRenderContext, finalizeMarkdown } from "./render/base.mjs";
import { DEFAULT_EXISTING_TEN_RENDERER } from "./render/existing-ten.mjs";
import { sanitizeStructuredText, sanitizeText } from "./report/reporter.mjs";
import { createNormsArtifact, createNormsEnvelope, serializeNormsArtifact } from "./norms.mjs";

// T005 privacy cutover, R1 threading: WRITE_RENDER_CONTEXT is passed into
// every deep renderer (write.mjs render call and the pipeline's render
// registry), so all structure/stack/conventions/operations/... escapeField
// surfaces run the sanitizer. That closes the structured leak channels (dep
// names+specs, import sample lines, workflow job.if/matrix/volumes, package
// name/main) at render time. The hook is scoped-name-aware: legitimate
// `@scope/pkg@spec` dependency names and scope labels render unmangled while
// token-shaped substrings anywhere are still redacted. Script bodies remain
// dropped by the stack renderer; Path/Git render relative/basename below.
export const WRITE_RENDER_CONTEXT = createRenderContext({ privacyHook: sanitizeStructuredText });

function symlinkRefusal() {
  const error = new TypeError("output path must not contain symbolic links");
  error.code = "symlink";
  return error;
}

// F-015: apply the durable writer's symlink refusal before the scan runs. Only
// root-owned links directly under a root that nobody else can write (macOS
// /tmp, /var) are resolved; every other link in the path is refused.
export async function resolveOutputPath(outPath) {
  const absolute = resolve(outPath);
  const { root } = parse(absolute);
  const pending = absolute.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  while (pending.length > 0) {
    const next = join(current, pending.shift());
    const info = await lstat(next).catch(() => null);
    if (info === null) return resolve(next, ...pending);
    if (info.isSymbolicLink()) {
      const parent = await lstat(root);
      const system =
        dirname(next) === root && info.uid === 0 && parent.uid === 0 && !(parent.mode & 0o022);
      if (!system) throw symlinkRefusal();
      current = await realpath(next);
    } else {
      current = next;
    }
  }
  return current;
}

async function writeAtomic(target, content) {
  const outPath = await resolveOutputPath(target);
  await atomicWrite(outPath, content, { mode: 0o600, quarantine: false });
}

export async function writeNormsArtifact(findings, outPath, options = {}) {
  assertCanonicalOutputPath(outPath);
  const artifact = createNormsArtifact(findings, options);
  const envelope = await createNormsEnvelope(artifact);
  const content = serializeNormsArtifact(envelope);
  await writeAtomic(outPath, content);
  return { artifact, envelope, content };
}

export function assertCanonicalOutputPath(outPath) {
  if (typeof outPath !== "string" || !/\.json$/i.test(outPath)) {
    const error = new TypeError("csm-scan canonical output must use a .json path");
    error.code = "unsupported-output-format";
    error.outputPath = outPath ?? null;
    throw error;
  }
}

// Repo-controlled free text (overview description, cross-observation
// descriptions) keeps the full T224 sanitizer: owner handles and identities
// redact there even though the structured hook would preserve @scope shapes.
// F-024: markdownSafe additionally neutralizes the HTML-significant token set
// so repo-controlled prose cannot smuggle markup into the report.
const FREE_TEXT_RENDER_CONTEXT = createRenderContext({
  privacyHook: sanitizeText,
  markdownSafe: true,
});

const { escapeField: escapeFreeText } = FREE_TEXT_RENDER_CONTEXT;
const { escapeField: escapeStructured } = WRITE_RENDER_CONTEXT;

// Render the repository path safe for a shareable report: never a host
// absolute path. Relative inputs (including the synthetic `.`) pass through
// unchanged; absolute paths render relative to their git root when inside it
// (the root itself renders `.`) and as a bare basename otherwise.
function displayRepoPath(overview) {
  const raw = overview.path || "";
  if (raw === "" || !isAbsolute(raw)) return raw;
  const root =
    typeof overview.gitRoot === "string" && isAbsolute(overview.gitRoot) ? overview.gitRoot : null;
  if (root && (raw === root || raw.startsWith(`${root}${sep}`))) {
    return relative(root, raw) || ".";
  }
  return basename(raw) || ".";
}

function overviewSection(overview) {
  if (!overview) return "";
  const lines = [];
  lines.push("## Repository Overview");
  lines.push("");
  lines.push(`- **Name**: ${escapeStructured(overview.name || "unknown")}`);
  lines.push(`- **Path**: \`${escapeStructured(displayRepoPath(overview))}\``);
  lines.push(
    `- **Languages**: ${escapeStructured((overview.languages || []).join(", ") || "none detected")}`,
  );
  lines.push(`- **Package Manager**: ${escapeStructured(overview.packageManager || "unknown")}`);
  lines.push(`- **Total Files**: ${overview.totalFiles || 0}`);
  if (overview.gitTrackedTotalFiles != null) {
    lines.push(
      `- **Total Files (git-tracked)**: ${overview.gitTrackedTotalFiles} ` +
        "(rg-scoped enumeration excludes hidden/gitignored paths)",
    );
  }
  if (overview.isGit) {
    const rootLabel = overview.gitRoot ? basename(String(overview.gitRoot)) : "root";
    lines.push(`- **Git**: yes (${escapeStructured(rootLabel)})`);
  }
  if (overview.description)
    lines.push(`- **Description**: ${escapeFreeText(overview.description)}`);
  lines.push("");
  return lines.join("\n");
}

function crossObservationsSection(contradictions) {
  if (!Array.isArray(contradictions) || contradictions.length === 0) return "";
  const lines = [];
  lines.push("## Cross-observations");
  lines.push("");
  for (const c of contradictions) {
    lines.push(`- ${escapeFreeText(c.description || "")}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderNORMS(findings, renderer = DEFAULT_EXISTING_TEN_RENDERER) {
  if (renderer === null || renderer === undefined || typeof renderer.render !== "function") {
    throw new TypeError("renderNORMS requires a renderer with a render(deep) method");
  }
  const lines = [];
  const firstRepo = findings.repos[0];
  const firstOverview = firstRepo?.overview;
  const titleRepo = firstOverview?.name || firstRepo?.overview?.name || "unknown";

  lines.push("---");
  lines.push("format: csm-norms/1");
  lines.push("---");
  lines.push("");
  lines.push(`# NORMS — ${escapeStructured(titleRepo)}`);
  lines.push("");
  lines.push(`> Generated by csm-scan on ${findings.generated}`);
  if (findings.repos.length > 1) {
    const names = findings.repos.map((r) => r.overview?.name || "unknown").join(", ");
    lines.push(`> Scanned repos: ${escapeStructured(names)}`);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("### Coverage Basis");
  lines.push("");
  lines.push("| Basis | Meaning |");
  lines.push("|-------|---------|");
  lines.push("| `observed` | Scanner fields reported directly from repository artifacts |");
  lines.push(
    "| `inferred` | Scanner fields reported with one or more derived repository patterns |",
  );
  lines.push("| `unverified` | No top-level scanner fields reported |");
  lines.push("| `incomplete` | Part of the scan failed, was rejected or could not be seen |");
  lines.push("");
  lines.push("---");
  lines.push("");

  for (const repo of findings.repos) {
    lines.push(overviewSection(repo.overview));
    lines.push(...renderer.render(repo.deep, { context: WRITE_RENDER_CONTEXT }));

    if (Array.isArray(repo.crossObservations)) {
      const section = crossObservationsSection(repo.crossObservations);
      if (section) lines.push(section);
    } else if (findings.repos.length === 1 && findings.contradictions) {
      const section = crossObservationsSection(findings.contradictions);
      if (section) lines.push(section);
    }
  }

  if (
    findings.global !== undefined &&
    findings.global !== null &&
    typeof renderer.renderGlobal === "function"
  ) {
    const globalSection = renderer.renderGlobal(findings.global);
    if (globalSection) lines.push(globalSection);
  }

  return finalizeMarkdown(lines);
}

// Explicit projection writer. The pipeline uses renderNORMS for human-facing
// compatibility output and reserves persistence for the canonical JSON writer.
export async function writeNORMS(findings, outPath, renderer = DEFAULT_EXISTING_TEN_RENDERER) {
  const content = renderNORMS(findings, renderer);
  // F-065-b: atomic write — content lands in a same-directory temp file that is
  // renamed over the target only after the full write succeeded.
  await writeAtomic(outPath, content);
  return content;
}
