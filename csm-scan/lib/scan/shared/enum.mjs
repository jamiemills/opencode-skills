import { realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { commandBroker } from "./command.mjs";
import { isIgnoredPath } from "./ignore.mjs";
import { withoutOwnOutput } from "./own-output.mjs";

function extOf(relPath) {
  const base = relPath.split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot > 0) return base.slice(dot).toLowerCase();
  return "";
}

export function byExtension(files) {
  const counts = {};
  for (const f of files) {
    const ext = extOf(f);
    counts[ext] = (counts[ext] || 0) + 1;
  }
  return counts;
}

export function sumSizes(repoPath, files) {
  let total = 0;
  for (const f of files) {
    try {
      total += statSync(join(repoPath, f)).size;
    } catch {}
  }
  return total;
}

const TRUNCATED_CODE = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

// Names are kept byte for byte: a backslash is a separator only on Windows,
// and a leading or trailing space is part of the name.
function splitLines(stdout) {
  return stdout
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .map((line) => (sep === "\\" ? line.replaceAll(sep, "/") : line))
    .filter(Boolean)
    .toSorted();
}

const C_ESCAPES = Object.freeze({ a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 });

// `git ls-files` C-quotes any path holding non-ASCII or special bytes, as in
// "src/caf\303\251.js" (F-17). Decode it back to the real file name.
function unquoteGitPath(line) {
  if (line.length < 2 || !line.startsWith('"') || !line.endsWith('"')) return line;
  const body = line.slice(1, -1);
  const bytes = [];
  for (const [, escape, plain] of body.matchAll(/\\([0-7]{3}|.)|([^\\]+)/gsu)) {
    if (plain !== undefined) bytes.push(...Buffer.from(plain, "utf8"));
    else if (escape.length === 3) bytes.push(Number.parseInt(escape, 8));
    else bytes.push(C_ESCAPES[escape] ?? escape.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

function splitGitPaths(stdout) {
  return stdout.split("\n").filter(Boolean).map(unquoteGitPath).toSorted();
}

// A file git tracks is part of the repository even when an ignore rule matches
// it (F-10). Only regular, non-hidden files inside the root are added, matching
// what `rg --files` would list.
function ignoredButTracked(repoPath, tracked, listed) {
  const seen = new Set(listed);
  let root = null;
  return tracked.filter((path) => {
    if (seen.has(path) || isIgnoredPath(path)) return false;
    if (path.split("/").some((part) => part.startsWith("."))) return false;
    try {
      root ??= realpathSync(repoPath);
      // The real path differs when any component is a symlink, inside or out.
      const full = `${root}${sep}${path}`;
      return realpathSync(full) === join(full) && statSync(full).isFile();
    } catch {
      return false;
    }
  });
}

async function gitTrackedScope(repoPath, broker) {
  try {
    const result = await broker.execute("git:ls-files", { cwd: repoPath });
    if (!result.ok) return null;
    const files = await withoutOwnOutput(repoPath, splitGitPaths(result.stdout));
    return Object.freeze({
      available: true,
      truncated: false,
      files,
      extCounts: byExtension(files),
      totalFiles: files.length,
    });
  } catch (error) {
    const truncated = error && error.code === TRUNCATED_CODE;
    return Object.freeze({
      available: false,
      truncated,
      files: [],
      extCounts: {},
      totalFiles: 0,
    });
  }
}

export async function enumerate(repoPath, broker = commandBroker) {
  const result = await broker.execute("rg:files", { cwd: repoPath });
  const raw = result.ok || result.noMatch ? result.stdout : "";

  const listed = await withoutOwnOutput(
    repoPath,
    splitLines(raw).filter((f) => !isIgnoredPath(f)),
  );
  const gitTracked = await gitTrackedScope(repoPath, broker);
  const rescued = ignoredButTracked(repoPath, gitTracked?.files ?? [], listed);
  const files = rescued.length > 0 ? [...listed, ...rescued].toSorted() : listed;

  const extCounts = byExtension(files);
  const totalBytes = sumSizes(repoPath, files);

  return {
    ...(result.partial ? { incomplete: true } : {}),
    ...(result.ignoreRulesUnread ? { ignoreRulesUnread: true } : {}),
    files,
    extCounts,
    totalFiles: files.length,
    totalBytes,
    gitTracked,
  };
}

// Bounded hidden/gitignored enumeration (F-018): `rg --files --hidden
// --no-ignore` lists dotfiles and gitignored files the survey enumeration
// prunes. The broker command's shared ignore globs exclude .git/node_modules
// and the other ignored directories; isIgnoredPath double-guards the result.
// Consumers apply their own file-count budget. Returns `{ files, failed }` so
// a failed pass (rg error, timeout, spawn failure) is distinguishable from
// "no hidden files" — never silently report an empty list as coverage.
export async function enumerateHiddenFiles(repoPath, broker = commandBroker) {
  try {
    const result = await broker.execute("rg:files-hidden", { cwd: repoPath });
    const raw = result.ok || result.noMatch ? result.stdout : "";
    const files = await withoutOwnOutput(
      repoPath,
      splitLines(raw).filter((f) => !isIgnoredPath(f)),
    );
    const failed = !(result.ok || result.noMatch) || result.partial === true;
    return Object.freeze({ files, failed });
  } catch {
    return Object.freeze({ files: [], failed: true });
  }
}
