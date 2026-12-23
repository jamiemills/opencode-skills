import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { IGNORE_DIRS, rgIgnoreArgs } from "./ignore.mjs";

export const COMMAND_LIMITS = Object.freeze({
  defaultMaxBytes: 1 * 1024 * 1024,
  rgFilesMaxBytes: 50 * 1024 * 1024,
  rgJsonMaxBytes: 10 * 1024 * 1024,
  gitMaxBytes: 4 * 1024 * 1024,
  // `git ls-files` scales with the repository like `rg --files` does (F-18).
  gitFilesMaxBytes: 50 * 1024 * 1024,
  defaultTimeoutMs: 10_000,
  rgFilesTimeoutMs: 30_000,
  rgJsonTimeoutMs: 30_000,
  gitTimeoutMs: 10_000,
  maxPatternLength: 256,
  // Ignore files rg may read, and the search for them.
  ignoreFileMaxBytes: 1024 * 1024,
  ignoreSearchMaxEntries: 500_000,
});

export class CommandError extends Error {
  constructor(code, commandId) {
    super(`command ${commandId ?? "(unknown)"} failed (${code})`);
    this.name = "CommandError";
    this.code = code;
    this.commandId = commandId;
  }
}

export function splitGlobArgs(entries) {
  const out = [];
  for (const s of entries) {
    const i = typeof s === "string" ? s.indexOf(" ") : -1;
    if (typeof s !== "string" || i <= 0 || i !== s.lastIndexOf(" ") || i === s.length - 1) {
      throw new TypeError(`invalid glob argument: ${JSON.stringify(s)}`);
    }
    out.push(s.slice(0, i), s.slice(i + 1));
  }
  return out;
}

const RG_GLOB_ARGS = Object.freeze(splitGlobArgs(rgIgnoreArgs()));

const ENV_KEYS = Object.freeze([
  "LC_ALL",
  "LANG",
  "GIT_OPTIONAL_LOCKS",
  "GIT_TERMINAL_PROMPT",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_PAGER",
  "PAGER",
  "NO_COLOR",
  "PATH",
]);

const ENV_OVERRIDES = Object.freeze({
  LC_ALL: "C",
  LANG: "C",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "false",
  SSH_ASKPASS: "false",
  GIT_PAGER: "cat",
  PAGER: "cat",
  NO_COLOR: "1",
});

// `git` and `rg` are started by bare name with the scanned repository as working
// directory, where an empty or relative PATH entry points. `absolutePathEntries`
// drops those entries, so the lookup reads the absolute ones alone.
function absolutePathEntries(path) {
  return path.split(delimiter).filter(isAbsolute).join(delimiter);
}

export function buildCommandEnv(hostEnv = process.env) {
  const env = {};
  for (const key of ENV_KEYS) {
    if (key in ENV_OVERRIDES) env[key] = ENV_OVERRIDES[key];
    else if (typeof hostEnv[key] === "string") env[key] = hostEnv[key];
  }
  env.PATH = absolutePathEntries(env.PATH ?? "/usr/bin:/bin");
  return Object.freeze(env);
}

const LITERAL_PATTERN = /^[A-Za-z0-9_./:@+%-]+$/;

function literalPattern(pattern) {
  if (
    typeof pattern !== "string" ||
    pattern.length === 0 ||
    pattern.length > COMMAND_LIMITS.maxPatternLength ||
    pattern.startsWith("-") ||
    !LITERAL_PATTERN.test(pattern)
  ) {
    throw new CommandError("INVALID_PATTERN", "rg:json");
  }
  return pattern;
}

const SKIPPED_DIRS = new Set(IGNORE_DIRS);
const KERNEL_FILES = /^\/(?:proc|sys|dev)\//;

const absent = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";

// "absent", "safe" (a bounded regular file) or "unsafe". Only metadata is
// read, so a FIFO or a device is never opened. `within` confines a symlink's
// target: a kernel file such as /proc/self/pagemap is "regular" and empty by
// size, yet practically endless to read.
function boundedRegularFile(path, maxBytes, within) {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > maxBytes) return "unsafe";
    const target = realpathSync(path);
    if (KERNEL_FILES.test(target)) return "unsafe";
    if (within !== undefined && !target.startsWith(`${within}${sep}`)) return "unsafe";
    return "safe";
  } catch (error) {
    // A dangling or looping symlink, and an unreadable directory, make rg's
    // own open fail at once.
    return absent(error) || error?.code === "ELOOP" || error?.code === "EACCES"
      ? "absent"
      : "unsafe";
  }
}

// `.git/info/exclude`, found as rg finds it: `.git` may be a file naming the
// real git directory, whose `commondir` file names the shared one.
function unsafeExclude(directory) {
  const dotGit = join(directory, ".git");
  let info;
  try {
    info = statSync(dotGit);
  } catch {
    return false;
  }
  let gitDir = dotGit;
  if (!info.isDirectory()) {
    if (boundedRegularFile(dotGit, 4096) !== "safe") return true;
    const pointer = readFileSync(dotGit, "utf8").match(/^gitdir: (.+?)\r?$/m);
    if (pointer === null) return false;
    gitDir = resolvePath(directory, pointer[1]);
    const commonFile = join(gitDir, "commondir");
    const common = boundedRegularFile(commonFile, 4096);
    if (common === "unsafe") return true;
    if (common === "safe") gitDir = resolvePath(gitDir, readFileSync(commonFile, "utf8").trim());
  }
  const exclude = join(gitDir, "info", "exclude");
  return boundedRegularFile(exclude, COMMAND_LIMITS.ignoreFileMaxBytes) === "unsafe";
}

function unsafeIgnoreRules(directory, within) {
  // Looked up by name, not in a listing: rg opens these even where the
  // directory cannot be listed, and whatever their case on disk.
  const ignoreFile = join(directory, ".gitignore");
  const state = boundedRegularFile(ignoreFile, COMMAND_LIMITS.ignoreFileMaxBytes, within);
  return state === "unsafe" || unsafeExclude(directory);
}

// rg opens the ignore files of every directory above its working directory too;
// `--no-ignore-parent` only drops their rules. Those inside the enclosing
// repository are confined to it, as when it is the root; higher ones are the
// host user's, whose links may lead anywhere bounded.
function unsafeAbove(root) {
  const directories = [root];
  while (dirname(directories.at(-1)) !== directories.at(-1)) {
    directories.push(dirname(directories.at(-1)));
  }
  const top = directories.findIndex((directory) => existsSync(join(directory, ".git")));
  return directories
    .slice(1)
    .some((directory, above) =>
      unsafeIgnoreRules(directory, above < top ? directories[top] : undefined),
    );
}

/**
 * True when rg could read an ignore file without a bound: a `.gitignore` or
 * `.git/info/exclude` that is not a bounded regular file (rg reads them itself,
 * so a FIFO stalls it and /dev/zero grows it without limit), at, below or above
 * `root`. Also true when the bounded search below it could not finish.
 */
export function hasUnsafeIgnoreFile(root, maxEntries = COMMAND_LIMITS.ignoreSearchMaxEntries) {
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    return false; // rg fails on such a root itself
  }
  if (unsafeAbove(realRoot)) return true;
  const pending = [realRoot];
  let seen = 0;
  while (pending.length > 0) {
    const directory = pending.pop();
    if (unsafeIgnoreRules(directory, realRoot)) return true;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    seen += entries.length;
    if (seen > maxEntries) return true;
    for (const entry of entries) {
      // Symlinked directories are not followed, as rg does not follow them.
      if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) {
        pending.push(join(directory, entry.name));
      }
    }
  }
  return false;
}

function gitCommand(argv, maxBytes = COMMAND_LIMITS.gitMaxBytes) {
  return {
    executable: "git",
    buildArgv: () => [...argv],
    exitPolicy: "git",
    outputPolicy: { maxBytes, encoding: "utf8" },
    timeoutMs: COMMAND_LIMITS.gitTimeoutMs,
  };
}

const COMMANDS = Object.freeze({
  "rg:files": {
    executable: "rg",
    readsIgnoreFiles: true,
    buildArgv: () => ["--files", ...RG_GLOB_ARGS],
    exitPolicy: "rg",
    outputPolicy: { maxBytes: COMMAND_LIMITS.rgFilesMaxBytes, encoding: "utf8" },
    timeoutMs: COMMAND_LIMITS.rgFilesTimeoutMs,
  },
  // Bounded hidden/gitignored enumeration for the secret-scanning pass (F-018).
  // `--hidden --no-ignore` surfaces dotfiles and gitignored files the survey
  // enumeration prunes; the shared ignore globs (RG_GLOB_ARGS) still exclude
  // .git, node_modules, and the other ignored directories.
  "rg:files-hidden": {
    executable: "rg",
    buildArgv: () => ["--files", "--hidden", "--no-ignore", ...RG_GLOB_ARGS],
    exitPolicy: "rg",
    outputPolicy: { maxBytes: COMMAND_LIMITS.rgFilesMaxBytes, encoding: "utf8" },
    timeoutMs: COMMAND_LIMITS.rgFilesTimeoutMs,
  },
  "rg:json": {
    executable: "rg",
    readsIgnoreFiles: true,
    // Without a path, rg searches the open standard input instead.
    buildArgv: (options) => ["--json", ...RG_GLOB_ARGS, "--", literalPattern(options.pattern), "."],
    exitPolicy: "rg",
    outputPolicy: { maxBytes: COMMAND_LIMITS.rgJsonMaxBytes, encoding: "utf8" },
    timeoutMs: COMMAND_LIMITS.rgJsonTimeoutMs,
  },
  "git:rev-parse-toplevel": gitCommand(["rev-parse", "--show-toplevel"]),
  "git:rev-parse-abbrev-head": gitCommand(["rev-parse", "--abbrev-ref", "HEAD"]),
  "git:log-oneline-50": gitCommand(["log", "--oneline", "-50"]),
  "git:log-oneline-200": gitCommand(["log", "--oneline", "-200"]),
  "git:ls-files": gitCommand(["ls-files"], COMMAND_LIMITS.gitFilesMaxBytes),
  "git:branch-list": gitCommand(["branch", "-a"]),
  "git:symbolic-ref-origin-head": gitCommand(["symbolic-ref", "refs/remotes/origin/HEAD"]),
  "git:config-remote-origin-url": gitCommand(["config", "--get", "remote.origin.url"]),
  "git:shortlog-summary": gitCommand(["shortlog", "-s", "-n", "HEAD"]),
});

function makeResult(id, definition, argv, outcome, extra) {
  return Object.freeze({
    id,
    executable: definition.executable,
    argv,
    status: outcome.status,
    ok: extra.ok,
    noMatch: extra.noMatch,
    stdout: outcome.stdout ?? "",
    stderr: outcome.stderr ?? "",
    ...(extra.partial ? { partial: true } : {}),
  });
}

// EPERM (1) and EACCES (13) on individual entries. An empty listing is never
// accepted: an unreadable repository root must still fail closed.
const RG_ACCESS_ERROR = /\(os error (?:1|13)\)$/;

function onlyAccessErrors(outcome) {
  const lines = String(outcome.stderr ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    Boolean(outcome.stdout) && lines.length > 0 && lines.every((line) => RG_ACCESS_ERROR.test(line))
  );
}

function interpret(id, definition, argv, outcome) {
  const status = outcome.status;
  if (definition.exitPolicy === "rg") {
    if (status === 0)
      return makeResult(id, definition, argv, outcome, { ok: true, noMatch: false });
    if (status === 1)
      return makeResult(id, definition, argv, outcome, { ok: false, noMatch: true });
    if (status === 2 && onlyAccessErrors(outcome)) {
      // Some entries could not be opened but the rest were listed (F-11):
      // hand back what was found, marked partial, instead of failing the scan.
      return makeResult(id, definition, argv, outcome, {
        ok: true,
        noMatch: false,
        partial: true,
      });
    }
    throw new CommandError("RG_FAILURE", id);
  }
  return makeResult(id, definition, argv, outcome, { ok: status === 0, noMatch: status !== 0 });
}

function sanitizeError(error, id) {
  if (error instanceof CommandError) return error;
  let code = typeof error?.code === "string" ? error.code : "";
  if (!code) code = error?.killed ? "KILLED" : "RUN_FAILURE";
  return new CommandError(code, id);
}

// The scanned repository is untrusted data, and git executes programs named by
// its local config (F-01). Command-line `-c` outranks every config file, so
// these switch off each config-driven program the registered read-only commands
// can reach, and refuse implicitly discovered (embedded) bare repositories.
const GIT_HARDENING_ARGS = Object.freeze([
  "--no-pager",
  ...[
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.sshCommand=false",
    "safe.bareRepository=explicit",
    "log.showSignature=false",
    "gpg.program=false",
    "gpg.openpgp.program=false",
    "gpg.ssh.program=false",
    "gpg.x509.program=false",
    // Settings that change the text the classifiers read (G1-16).
    "color.ui=false",
    "color.branch=false",
    // Outranks color.ui for `git log`.
    "color.diff=false",
    "column.ui=never",
    "i18n.logOutputEncoding=UTF-8",
  ].flatMap((setting) => ["-c", setting]),
]);

// A partial clone would otherwise fetch missing objects on demand, running
// whatever transport the repository config names. An empty allow-list outranks
// any `protocol.*.allow` setting.
const GIT_HARDENING_ENV = Object.freeze({ GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });

// Files must not be hidden from the scan by `.ignore`/`.rgignore` files, by
// ignore files above the scan root, or by the host user's global ignore (F-10).
const RG_HARDENING_ARGS = Object.freeze([
  "--no-ignore-parent",
  "--no-ignore-dot",
  "--no-ignore-global",
]);

const KILL_GRACE_MS = 2_000;

function defaultRun(executable, argv, options) {
  const { cwd, env, timeout, signal, outputPolicy } = options;
  const maxBytes = outputPolicy?.maxBytes ?? COMMAND_LIMITS.defaultMaxBytes;
  const encoding = outputPolicy?.encoding ?? "utf8";
  const isGit = executable === "git";
  const hardening = isGit ? GIT_HARDENING_ARGS : executable === "rg" ? RG_HARDENING_ARGS : [];
  // An empty PATH makes the lookup read the working directory, so a PATH left
  // with no absolute entry is reported as a missing tool without a spawn.
  if (env?.PATH === "") {
    return Promise.reject(
      Object.assign(new Error(`spawn ${executable} ENOENT`), { code: "ENOENT" }),
    );
  }
  return new Promise((resolve, reject) => {
    const timers = [];
    let abandoned = false;
    const child = execFile(
      executable,
      [...hardening, ...argv],
      {
        cwd,
        env: isGit ? { ...env, ...GIT_HARDENING_ENV } : env,
        signal,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: maxBytes,
        encoding,
      },
      (error, stdout, stderr) => {
        for (const timer of timers) clearTimeout(timer);
        if (abandoned) {
          // The pipes were cut: whatever was read is not the whole output.
          reject(
            Object.assign(new Error(`${executable} timed out`), {
              killed: true,
              signal: error?.signal ?? "SIGKILL",
            }),
          );
          return;
        }
        if (error === null) {
          resolve({ status: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        if (typeof error.code === "number") {
          resolve({ status: error.code, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        reject(error);
      },
    );
    // The timeout is enforced here, not with execFile's `timeout` option (L-03):
    // that option destroys the output pipes before signalling, so when the event
    // loop is busy and the timer fires after the child has already exited 0, the
    // truncated output is reported as a success. Signalling alone leaves the
    // pipes to drain, and a child that was really killed still reports an error.
    if (timeout > 0) {
      timers.push(
        setTimeout(() => {
          child.kill("SIGTERM");
          timers.push(
            setTimeout(() => {
              child.kill("SIGKILL");
              // A grandchild still holding the pipes would delay the result
              // for as long as it lives (X-F-4).
              abandoned = true;
              child.stdout?.destroy();
              child.stderr?.destroy();
            }, KILL_GRACE_MS),
          );
        }, timeout),
      );
    }
  });
}

export const defaultRunner = Object.freeze({ run: defaultRun });

export function createCommandBroker({ runner } = {}) {
  const run =
    typeof runner === "function"
      ? runner
      : runner && typeof runner.run === "function"
        ? runner.run
        : defaultRunner.run;
  return Object.freeze({
    async execute(id, options = {}) {
      if (typeof id !== "string" || !(id in COMMANDS)) {
        throw new CommandError("UNKNOWN_COMMAND", id);
      }
      const definition = COMMANDS[id];
      const { cwd, signal } = options;
      let argv;
      let ignoreRulesUnread = false;
      try {
        argv = definition.buildArgv(options);
        if (definition.readsIgnoreFiles && typeof cwd === "string") {
          ignoreRulesUnread = hasUnsafeIgnoreFile(cwd);
          // Listing files the rules would hide is safe; reading them is not.
          if (ignoreRulesUnread) argv = [argv[0], "--no-ignore-vcs", ...argv.slice(1)];
        }
      } catch (error) {
        throw sanitizeError(error, id);
      }
      // Extensible copy: Node's spawn injects NODE_V8_COVERAGE into the child
      // env object when the parent runs under coverage instrumentation, which
      // throws on the frozen whitelist object (F-025). The copy carries the
      // same reduced deterministic content; only the coverage temp-dir
      // variable may be added by Node itself.
      const env = { ...buildCommandEnv(process.env) };
      let outcome;
      try {
        outcome = await run(definition.executable, argv, {
          cwd,
          env,
          timeout: definition.timeoutMs,
          signal,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          outputPolicy: { maxBytes: definition.outputPolicy.maxBytes, encoding: "utf8" },
        });
      } catch (error) {
        throw sanitizeError(error, id);
      }
      const result = interpret(id, definition, argv, outcome);
      return ignoreRulesUnread ? Object.freeze({ ...result, ignoreRulesUnread }) : result;
    },
  });
}

export const commandBroker = createCommandBroker();
