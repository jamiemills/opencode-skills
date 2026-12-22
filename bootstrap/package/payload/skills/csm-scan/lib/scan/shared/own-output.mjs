// The scanner's own output is not part of the repository it describes (F-19):
// a second run would otherwise count the first run's artifact and differ.
//
// Two ways to recognise it: the `--out` path of the running pipeline, and the
// content of a csm-envelope norms artifact (an earlier run, any file name). A
// file that merely has the same name is an ordinary repository file.

import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { boundedBytes } from "./artifacts.mjs";

const outputScope = new AsyncLocalStorage();

// The head of the canonical envelope: `artifact` sorts first and is flat.
const ENVELOPE_HEAD = /^\uFEFF?\s*\{\s*"artifact"\s*:\s*\{([^{}]*)\}/;
const NORMS_KIND = /"kind"\s*:\s*"norms"/;
const SCAN_OWNER = /"owner"\s*:\s*"csm-scan"/;
const HEAD_BYTES = 4096;

// The unredacted `--verbose` trace, written beside `--out`.
const DEBUG_TRACE = /^\.csm-scan-debug-[^/]*\.log$/;

function canonical(path) {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return resolve(path);
  }
}

/** Run `task` with `outPath` treated as the scanner's own output. */
export function withOwnOutput(outPath, task) {
  if (typeof outPath !== "string" || outPath.length === 0) return task();
  return outputScope.run(canonical(resolve(outPath)), task);
}

async function isNormsArtifact(path) {
  try {
    const { bytes } = await boundedBytes(path, HEAD_BYTES);
    const head = ENVELOPE_HEAD.exec(bytes.toString("utf8"));
    return head !== null && NORMS_KIND.test(head[1]) && SCAN_OWNER.test(head[1]);
  } catch {
    return false;
  }
}

/** The paths of `files` (relative to `repoPath`) that are not scanner output. */
export async function withoutOwnOutput(repoPath, files) {
  const out = outputScope.getStore() ?? null;
  let root = null;
  const kept = [];
  for (const file of files) {
    if (DEBUG_TRACE.test(basename(file))) continue;
    if (out !== null && basename(file) === basename(out)) {
      root ??= canonical(join(resolve(repoPath), "_")).slice(0, -2);
      if (join(root, file) === out) continue;
    }
    if (/\.json$/i.test(file) && (await isNormsArtifact(join(repoPath, file)))) continue;
    kept.push(file);
  }
  return kept;
}
