import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveConfig } from "../../../lib/config/index.mjs";
import { resolveSkillConfig } from "../lib/config.mjs";
import { runExpandedPipeline } from "../lib/scan/pipeline/run.mjs";
import { assertCanonicalOutputPath } from "../lib/scan/write.mjs";
import { commandBroker } from "../lib/scan/shared/command.mjs";
import { openVerboseTrace, createVerboseReporter } from "../lib/scan/report/verbose-trace.mjs";
import {
  createReporter,
  formatError,
  installSanitizedStdio,
} from "../lib/scan/report/reporter.mjs";

const USAGE = [
  "Usage: scan.mjs [--repos <path>...] [--out <path>] [--verbose]",
  "",
  "Scan one or more repositories and write a canonical NORMS.json artifact.",
  "With no --repos, the current working directory is scanned.",
  "With no --out, the artifact is written to NORMS.json in the current directory.",
  "",
  "Options:",
  "  --repos <path>...  Repositories to scan (default: current working directory).",
  "  --out <path>       Output file (default: NORMS.json in the current directory).",
  "  --verbose          Write an unredacted local diagnostic trace (reporter lines +",
  "                     per-stage durations) to a per-run-unique .csm-scan-debug-*.log",
  "                     next to --out (or the OS temp dir) — never to stdout. Delete it",
  "                     after debugging; it is not a report artifact. Git ignores it",
  "                     only where an ignore file lists the name.",
  "  --help             Print this usage information and exit.",
  "  --version          Print the version and exit.",
  "",
  "Redaction for privacy is by patterns, which can miss a value: see SKILL.md, section",
  '"What span redaction hides, and what it does not".',
  "Text you type can be printed on stderr as typed: an error message names a",
  "missing --repos path that way.",
].join("\n");

const USAGE_HINT = "Try 'scan.mjs --help' for usage.";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

function printStdout(line) {
  process.stdout.write(`${line}\n`);
}

function parseArgs(argv, cwd) {
  const repos = [];
  let out = null;
  let help = false;
  let version = false;
  let verbose = false;
  let emptyRepos = false;
  const errors = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--help") {
      help = true;
      i++;
    } else if (arg === "--version") {
      version = true;
      i++;
    } else if (arg === "--verbose") {
      verbose = true;
      i++;
    } else if (arg === "--repos") {
      i++;
      if (i >= argv.length || argv[i].startsWith("--")) emptyRepos = true;
      while (i < argv.length && !argv[i].startsWith("--")) {
        repos.push(argv[i]);
        i++;
      }
    } else if (arg === "--out") {
      i++;
      if (i < argv.length && !argv[i].startsWith("--")) {
        out = argv[i];
        i++;
      } else {
        errors.push("--out requires a path argument");
      }
    } else {
      errors.push(`unknown option: ${arg}`);
      i++;
    }
  }
  // An unset variable (`--repos $DIRS`) must not silently scan the cwd.
  if (emptyRepos) errors.push("--repos requires at least one path");
  return {
    repos: repos.length > 0 ? repos : [cwd],
    out: out ? resolve(cwd, out) : join(cwd, "NORMS.json"),
    help,
    version,
    verbose,
    errors,
  };
}

function validateRepos(repos) {
  const errors = [];
  for (const repo of repos) {
    let stats;
    try {
      stats = statSync(repo);
    } catch {
      errors.push(`no such directory: ${repo}`);
      continue;
    }
    if (!stats.isDirectory()) {
      errors.push(`not a directory: ${repo}`);
    }
  }
  return errors;
}

async function packageVersion() {
  try {
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );
    if (typeof manifest.version === "string" && manifest.version.length > 0) {
      return manifest.version;
    }
  } catch {
    // No package.json or no version field; fall back to the git commit hash.
  }
  return null;
}

async function gitCommitHash() {
  try {
    const result = await commandBroker.execute("git:log-oneline-50", { cwd: SCRIPT_DIR });
    const firstLine = String(result.stdout ?? "")
      .split("\n")
      .find((line) => line.trim().length > 0);
    if (firstLine === undefined) return null;
    const hash = firstLine.trim().split(/\s+/)[0];
    return /^[0-9a-f]{4,40}$/i.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

async function resolveVersion() {
  return (await packageVersion()) ?? (await gitCommitHash()) ?? "csm-scan";
}

// F-075/F-051: --verbose writes an UNREDACTED, local-only trace (never stdout —
// the sanitized stdout/stderr guards stay installed) via the registered
// special-reader module; per-stage durations come from the phase() fan-out.
// The trace file name is per-run unique (`.csm-scan-debug-<pid>-<time>.log`),
// so concurrent runs write separate files. Git ignores it only where an ignore
// file lists the name, as this repository's `.gitignore` does.
async function main() {
  const rawStderrWrite = process.stderr.write.bind(process.stderr);
  const guard = installSanitizedStdio();
  const printCliError = (line) => {
    rawStderrWrite(`${line}\n`);
  };
  const { repos, out, help, version, verbose, errors } = parseArgs(
    process.argv.slice(2),
    process.cwd(),
  );

  if (help) {
    printStdout(USAGE);
    return;
  }
  if (version) {
    printStdout(`csm-scan ${await resolveVersion()}`);
    return;
  }
  try {
    assertCanonicalOutputPath(out);
  } catch (error) {
    printCliError(JSON.stringify({ code: error.code, message: error.message, outputPath: out }));
    process.exitCode = 2;
    return;
  }
  if (errors.length > 0) {
    for (const error of errors) printCliError(error);
    printCliError(USAGE_HINT);
    process.exitCode = 2;
    return;
  }
  const pathErrors = validateRepos(repos);
  if (pathErrors.length > 0) {
    for (const error of pathErrors) printCliError(error);
    printCliError(USAGE_HINT);
    process.exitCode = 2;
    return;
  }

  // `skills["csm-scan"]` from the user config and the `.csm-skills.json` of the
  // directory the command runs in. A `--repos` target's own file is not read.
  let config;
  try {
    const resolved = await resolveConfig({ projectRoot: process.cwd() });
    config = resolveSkillConfig(resolved.effective).config;
  } catch (error) {
    printCliError(`invalid configuration (${error.code ?? "config"}): ${error.message}`);
    process.exitCode = 2;
    return;
  }

  let debug = null;
  if (verbose) {
    debug = openVerboseTrace(out);
    if (debug === null) {
      printCliError(
        "--verbose: could not open a debug trace file; continuing without verbose tracing",
      );
    } else {
      // CLI-arg carve-out: the trace path itself is a user-typed derivation,
      // so raw stderr (not the sanitized reporter) announces it.
      printCliError(`verbose trace (unredacted, local only): ${debug.path}`);
    }
  }

  const baseReporter = createReporter();
  const reporter = debug !== null ? createVerboseReporter(baseReporter, debug) : baseReporter;
  try {
    await runExpandedPipeline({ repos, out, reporter, maxRetries: config.maxRetries });
    reporter.progress(`NORMS.json written to ${out}`);
  } catch (error) {
    reporter.error(formatError(error));
    process.exitCode = 1;
  } finally {
    if (debug !== null) {
      if (typeof reporter.traceEnd === "function") reporter.traceEnd();
      await new Promise((res) => debug.stream.end(res));
    }
    guard.restore();
  }
}

main();
