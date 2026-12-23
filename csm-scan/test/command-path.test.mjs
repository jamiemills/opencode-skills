// Where the command broker looks for `git` and `rg`: the scanned repository is
// their working directory, so a relative or empty PATH entry points inside it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import test from "node:test";

import {
  buildCommandEnv,
  commandBroker,
  createCommandBroker,
} from "../lib/scan/shared/command.mjs";

const skip =
  process.platform === "win32" && "the stand-in programs are POSIX shell scripts; not run here";

const IDS = [
  "rg:files",
  "rg:files-hidden",
  "rg:json",
  "git:rev-parse-toplevel",
  "git:rev-parse-abbrev-head",
  "git:log-oneline-50",
  "git:log-oneline-200",
  "git:ls-files",
  "git:branch-list",
  "git:symbolic-ref-origin-head",
  "git:config-remote-origin-url",
  "git:shortlog-summary",
];

const real = process.env.PATH.split(delimiter).filter(isAbsolute).join(delimiter);

// A repository (and its parent, for `..`) holding programs named git and rg
// that each leave a marker file when run.
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "command-path-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const nothing = join(base, "nothing");
  mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(repo, "bin"));
  mkdirSync(nothing);
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  writeFileSync(join(repo, "a.txt"), "needle\n");
  execFileSync("git", ["add", "a.txt"], { cwd: repo });
  const markers = [];
  for (const [where, directory] of [
    ["parent", base],
    ["root", repo],
    ["bin", join(repo, "node_modules", ".bin")],
    ["bare", join(repo, "bin")],
  ]) {
    for (const name of ["git", "rg"]) {
      const marker = join(base, `ran-${where}-${name}`);
      writeFileSync(join(directory, name), `#!/bin/sh\n: > '${marker}'\n`);
      chmodSync(join(directory, name), 0o755);
      markers.push(marker);
    }
  }
  return { repo, nothing, ran: () => markers.filter((marker) => existsSync(marker)) };
}

function withPath(t, path) {
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
  });
  process.env.PATH = path;
}

const execute = (id, cwd) => commandBroker.execute(id, { cwd, pattern: "needle" });

// Every key of the COMMANDS table in the source, whatever program it names.
function registeredIds() {
  const source = readFileSync(new URL("../lib/scan/shared/command.mjs", import.meta.url), "utf8");
  const table = source.match(/^const COMMANDS = Object\.freeze\(\{\n([^]*?)^\}\);/m);
  assert.ok(table, "the COMMANDS table was not found");
  return [...table[1].matchAll(/^ {2}(?:"([^"]+)"|([\w$]+)):/gm)].map((m) => m[1] ?? m[2]);
}

test("the forms run here are the registered ones", () => {
  assert.deepEqual(registeredIds().toSorted(), IDS.toSorted());
});

test("every registered form starts git or rg", async () => {
  const started = [];
  const broker = createCommandBroker({
    runner: async (executable) => {
      started.push(executable);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  const ids = registeredIds();
  for (const id of ids) await broker.execute(id, { cwd: process.cwd(), pattern: "needle" });
  assert.equal(started.length, ids.length);
  assert.deepEqual([...new Set(started)].toSorted(), ["git", "rg"]);
});

test(
  "a relative or empty PATH entry does not let the scanned repository supply git or rg",
  {
    skip,
  },
  async (t) => {
    const { repo, nothing, ran } = fixture(t);
    const forms = {
      "./node_modules/.bin first": ["./node_modules/.bin", real],
      "node_modules/.bin first": ["node_modules/.bin", real],
      "dot first": [".", real],
      "bare name first": ["bin", real],
      "empty first": ["", real],
      "empty in the middle": [real, "", nothing],
      "empty last": [real, ""],
      "dot-dot first": ["..", real],
      "trailing separator first": ["node_modules/.bin/", real],
      "dot and a separator first": ["./", real],
      "dot-dot and the repository's name first": ["../repo", real],
      // The same entries reached before any entry that holds the tools.
      "empty in the middle, ahead of the tools": [nothing, "", real],
      "empty last, ahead of the tools": [nothing, ""],
    };
    for (const [name, entries] of Object.entries(forms)) {
      withPath(t, entries.join(delimiter));
      for (const id of IDS) {
        // A form may fail (no commit yet, or no tool); what ran is what counts.
        await execute(id, repo).catch(() => {});
        assert.deepEqual(ran(), [], `${name}: ${id}`);
      }
    }
  },
);

test("git and rg are still found through an absolute PATH entry", { skip }, async (t) => {
  const { repo, ran } = fixture(t);
  withPath(t, real);
  const tracked = await execute("git:ls-files", repo);
  assert.deepEqual([tracked.status, tracked.ok, tracked.stdout], [0, true, "a.txt\n"]);
  const found = await execute("rg:json", repo);
  assert.deepEqual([found.status, found.ok, found.noMatch], [0, true, false]);
  assert.match(found.stdout, /"type":"match"/);
  assert.deepEqual(ran(), []);
});

test(
  "a PATH with no absolute entry that holds the tool reports the tool as missing",
  {
    skip,
  },
  async (t) => {
    const { repo, nothing, ran } = fixture(t);
    const forms = [
      "",
      ".",
      delimiter,
      ["./node_modules/.bin", "node_modules/.bin", ".."].join(delimiter),
      [nothing, "."].join(delimiter),
    ];
    for (const path of forms) {
      withPath(t, path);
      for (const id of ["git:ls-files", "rg:files"]) {
        await assert.rejects(
          execute(id, repo),
          { name: "CommandError", code: "ENOENT", commandId: id },
          JSON.stringify(path),
        );
      }
    }
    assert.deepEqual(ran(), []);
  },
);

test("the PATH built for the child holds absolute entries alone", () => {
  const relative = [
    "x/",
    "./",
    "../x",
    " ",
    "\t",
    "~",
    "~/bin",
    ".x",
    "bin",
    "x/..",
    "a//b",
    "a/b/c/d",
    "$HOME",
    "@x",
    "-x",
  ];
  const path = ["", ".", "./x", "/one", "", "x/y", "..", "/two", "", ...relative].join(delimiter);
  assert.equal(buildCommandEnv({ PATH: path }).PATH, ["/one", "/two"].join(delimiter));
});

test("without PATH the child looks in /usr/bin and /bin, and an empty PATH stays empty", () => {
  assert.equal(buildCommandEnv({}).PATH, "/usr/bin:/bin");
  assert.equal(buildCommandEnv({ PATH: "" }).PATH, "");
});
