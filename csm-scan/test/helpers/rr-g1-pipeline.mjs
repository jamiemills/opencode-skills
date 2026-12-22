// Fixtures shared by the rr-g1-pipeline-* tests.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import "./rr-g1-isolate-config.mjs";
import { runExpandedPipeline } from "../../lib/scan/pipeline/run.mjs";

export const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/scan.mjs");

export function temp(t, files = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "csm-scan-g1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

export function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@invalid", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export async function scanRepo(t, repo, options = {}) {
  const out = join(temp(t), "NORMS.json");
  const result = await runExpandedPipeline({ repos: [repo], out, ...options });
  const payload = JSON.parse(readFileSync(out, "utf8")).payload;
  const dimensions = Object.fromEntries(
    payload.repositories[0].dimensions.map((entry) => [entry.dimension, entry]),
  );
  return { ...result, payload, dimensions };
}

export function reasons(dimension) {
  return (dimension.findings.diagnostics ?? []).map(({ reason }) => reason);
}
