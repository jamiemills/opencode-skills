"use strict";

import { execFile } from "node:child_process";
import process from "node:process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GIT_LIMITS = Object.freeze({
  maxCommits: 500,
  maxLogBytes: 4 * 1024 * 1024,
  timeoutMs: 10_000,
  maxCoChangePairs: 50,
  maxFilesPerCommit: 50,
});

// The analysed repository's .git/config is untrusted input. Command-line `-c`
// settings outrank it, so every key that can make a read-only command start a
// program is pinned here.
const UNTRUSTED_REPO_OVERRIDES = Object.freeze(
  [
    "log.showSignature=false",
    "gpg.program=false",
    "gpg.openpgp.program=false",
    "gpg.ssh.program=false",
    "gpg.x509.program=false",
    "gpg.ssh.defaultKeyCommand=false",
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.pager=cat",
    "core.sshCommand=false",
    "core.askPass=false",
    "core.alternateRefsCommand=false",
    "credential.helper=",
    "protocol.allow=never",
  ].flatMap((setting) => ["-c", setting]),
);

function gitEnv() {
  // Inherited GIT_* variables could redirect the repository or inject config.
  const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith("GIT_") || name === "GIT_EXEC_PATH",
  );
  return {
    ...Object.fromEntries(inherited),
    // No transport at all (this outranks any protocol.<name>.allow in the
    // repository), and no on-demand fetch of objects a partial clone lacks.
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

export class GitUnavailableError extends Error {
  constructor(cause) {
    super("git unavailable or target is not a git repository");
    this.name = "GitUnavailableError";
    this.cause = cause;
  }
}

async function runGit(root, args) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["--no-pager", ...UNTRUSTED_REPO_OVERRIDES, "-C", root, ...args],
      {
        shell: false,
        timeout: GIT_LIMITS.timeoutMs,
        maxBuffer: GIT_LIMITS.maxLogBytes,
        env: gitEnv(),
      },
    );
    return stdout;
  } catch (error) {
    throw new GitUnavailableError(error);
  }
}

export async function isGitRepository(root) {
  try {
    await runGit(root, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

export async function headCommit(root) {
  const out = (await runGit(root, ["rev-parse", "HEAD"])).trim();
  return out.length > 0 ? out : null;
}

export async function commitCount(root) {
  const out = await runGit(root, ["rev-list", "--count", "HEAD"]);
  return Number(out.trim());
}

export async function authorshipSummary(root) {
  const log = await runGit(root, [
    "log",
    "--no-show-signature",
    `-n`,
    `${GIT_LIMITS.maxCommits}`,
    "--pretty=format:%an",
  ]);
  const names = log
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const total = names.length;
  let topShare = 0;
  for (const count of counts.values()) topShare = Math.max(topShare, count / Math.max(total, 1));
  return {
    commits: total,
    authors: counts.size,
    topAuthorCommitShare: Number(topShare.toFixed(2)),
  };
}

export async function coChangePairs(root) {
  return (await coChangeSummary(root)).pairs;
}

export async function coChangeSummary(root) {
  const log = await runGit(root, [
    "log",
    "--no-show-signature",
    "--no-ext-diff",
    "--no-textconv",
    `-n`,
    `${GIT_LIMITS.maxCommits}`,
    "--name-only",
    "--pretty=format:@@COMMIT@@",
  ]);
  const pairs = new Map();
  let current = [];
  let skippedBulkCommits = 0;
  // Pairing is quadratic in the files of one commit, and a bulk change carries
  // no coupling signal, so oversized commits are left out and counted.
  const flush = () => {
    const unique = [...new Set(current)].toSorted();
    if (unique.length > GIT_LIMITS.maxFilesPerCommit) skippedBulkCommits += 1;
    else emitPairs(unique, pairs);
    current = [];
  };
  for (const line of log.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "@@COMMIT@@") {
      flush();
      continue;
    }
    if (trimmed.length > 0 && !trimmed.startsWith("@@")) current.push(trimmed);
  }
  flush();
  const ranked = [...pairs.entries()]
    .map(([key, count]) => {
      const [a, b] = key.split("\u0000");
      return { a, b, count };
    })
    .toSorted((x, y) => y.count - x.count)
    .slice(0, GIT_LIMITS.maxCoChangePairs);
  return { pairs: ranked, skippedBulkCommits };
}

function emitPairs(unique, pairs) {
  for (let i = 0; i < unique.length; i += 1) {
    for (let j = i + 1; j < unique.length; j += 1) {
      const key = `${unique[i]}\u0000${unique[j]}`;
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
    }
  }
}
