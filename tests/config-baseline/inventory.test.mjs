import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONSUMER_EDGES } from "../../lib/consumer-adapters/index.mjs";

// T001 inventory contract: docs/config-inventory.md must exist, name all 14
// skills, carry the eight required sections per skill, and contain no secret
// values from the gitignored root .env (values are loaded at runtime only —
// they are never written into this file).

const REPO = path.resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DOC = path.join(REPO, "docs", "config-inventory.md");

const SKILLS = [
  "csm-autoresearch",
  "csm-bdd-tdd",
  "csm-browse",
  "csm-build",
  "csm-ddd",
  "csm-deep-research",
  "csm-grill",
  "csm-make-tests",
  "csm-orchestrate",
  "csm-plan",
  "csm-review",
  "csm-review-python",
  "csm-scan",
  "csm-upload",
];

const REQUIRED_SECTIONS = [
  "Defaults and magic values",
  "CLI flags and options",
  "Environment variables",
  "Output paths and artifacts",
  "Side effects",
  "Classification",
  "Existing config mechanisms",
  "Adapter seam",
];

function skillSections(content) {
  const sections = new Map();
  let current = null;
  let body = [];
  for (const line of content.split("\n")) {
    const h2 = /^## (.+)$/.exec(line);
    if (h2) {
      if (current) sections.set(current, body.join("\n"));
      current = h2[1].trim();
      body = [];
    } else if (current) {
      body.push(line);
    }
  }
  if (current) sections.set(current, body.join("\n"));
  return sections;
}

function subsectionTitles(body) {
  const titles = [];
  for (const line of body.split("\n")) {
    const h3 = /^### (.+)$/.exec(line);
    if (h3) titles.push(h3[1].trim());
  }
  return titles;
}

test("inventory document exists and is non-empty", () => {
  assert.ok(fs.existsSync(DOC), `missing ${DOC}`);
  const stat = fs.statSync(DOC);
  assert.ok(stat.size > 1000, `inventory document is suspiciously small (${stat.size} bytes)`);
});

test("inventory names all 14 skills as sections", () => {
  const content = fs.readFileSync(DOC, "utf8");
  const sections = skillSections(content);
  for (const skill of SKILLS) {
    assert.ok(
      sections.has(skill),
      `inventory must have a '## ${skill}' section (found: ${[...sections.keys()].join(", ")})`,
    );
  }
});

test("every skill section has all required subsections", () => {
  const content = fs.readFileSync(DOC, "utf8");
  const sections = skillSections(content);
  for (const skill of SKILLS) {
    const titles = subsectionTitles(sections.get(skill) ?? "");
    for (const required of REQUIRED_SECTIONS) {
      assert.ok(
        titles.includes(required),
        `section '## ${skill}' is missing '### ${required}' (has: ${titles.join(", ")})`,
      );
    }
  }
});

test("inventory contains no values from the root .env", () => {
  const envPath = path.join(REPO, ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(DOC, "utf8");
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split("\n")) {
    const parsed = /^([A-Za-z0-9_.-]+)=(.*)$/.exec(line.trim());
    if (!parsed) continue;
    const value = parsed[2].trim();
    if (value.length < 8) continue;
    assert.ok(
      !content.includes(value),
      `inventory leaks a .env value for '${parsed[1]}' (matched ${value.length} chars)`,
    );
  }
});

// Citations name a file and a symbol or heading, never a line number: line
// numbers drift with every edit to the cited file.
const LINE_CITATIONS = [
  // `file.ext:N`, `file.ext#LN`
  /[\w-]\.(?:mjs|cjs|js|ts|json|jsonl|md|yml|yaml|toml|py|sh|sql|txt)(?::|#L)\d+/g,
  /\bMakefile:\d+/g,
  // A bare `:N` shorthand. The colon must open the token, so host:port values,
  // times, ratios and `name:version` pins do not match.
  /(?<![^\s`([,;]):\d+/g,
];

function lineCitations(text) {
  return LINE_CITATIONS.flatMap((pattern) => text.match(pattern) ?? []);
}

// Which backticked strings are repository paths, and so must exist:
// every inline code span is split on whitespace (commands cite paths too); a
// token counts when it
//   - contains "/" and either ends in a source or data file extension or
//     starts with a top-level entry of this repository, or
//   - has no "/" and is `Makefile` or ends in a code extension.
// Bare data names (`state.json`, `NORMS.json`) name run artifacts and are not
// checked. Not repository paths: tokens that are absolute or hold a placeholder
// (`<...>`, `$VAR`, `~`), `./` tokens (files a run writes in its cwd) and
// `.agents/` directories (output locations; cited `.agents/` files are
// checked). `{a,b}` is expanded; `*` must match an entry.
const PATH_EXTENSION = /\.(?:mjs|cjs|js|ts|json|jsonl|md|yml|yaml|toml|py|sh)$/;
const BARE_PATH = /^(?:Makefile|[\w.-]+\.(?:mjs|cjs|js|ts|yml|yaml|py|sh))$/;

function expandBraces(token) {
  const braces = /\{([^{}]*)\}/.exec(token);
  if (!braces) return [token];
  return braces[1]
    .split(",")
    .flatMap((part) =>
      expandBraces(
        token.slice(0, braces.index) + part + token.slice(braces.index + braces[0].length),
      ),
    );
}

function citedPaths(content) {
  const topLevel = new Set(fs.readdirSync(REPO));
  const cited = new Set();
  for (const [, span] of content.matchAll(/`([^`]+)`/g)) {
    for (const word of span.split(/\s+/)) {
      const token = word.replace(/[.,;:]+$/, "");
      if (!/^[\w.@*{},/-]+$/.test(token) || token.startsWith("/")) continue;
      if (token.startsWith("./") || /^\.agents\/.*\/$/.test(token)) continue;
      for (const candidate of expandBraces(token)) {
        const isPath = candidate.includes("/")
          ? PATH_EXTENSION.test(candidate) || topLevel.has(candidate.split("/")[0])
          : BARE_PATH.test(candidate);
        if (isPath) cited.add(candidate);
      }
    }
  }
  return [...cited];
}

function pathExists(candidate) {
  let found = [REPO];
  for (const part of candidate.split("/").filter(Boolean)) {
    if (part === "**") break;
    const name = new RegExp(`^${part.replaceAll(".", "\\.").replaceAll("*", ".*")}$`);
    found = found.flatMap((directory) =>
      fs.statSync(directory).isDirectory()
        ? fs
            .readdirSync(directory)
            .filter((entry) => name.test(entry))
            .map((entry) => path.join(directory, entry))
        : [],
    );
  }
  return found.length > 0;
}

test("the line-citation guard tells citations from other colons", () => {
  for (const text of [
    "`lib/consumer-adapters/index.mjs:9-23`",
    "`csm-browse/SKILL.md:128`",
    "`schemas/registry.json:7`",
    "(`Makefile:14-15`)",
    "constants `:7`; validation",
    "handoff evidence `:84,91`.",
    "see `:46,180-181`",
    "`csm-ddd/lib/ddd/git.mjs#L12`",
  ]) {
    assert.ok(lineCitations(text).length > 0, `should be a line citation: ${text}`);
  }
  for (const text of [
    "VNC published on `127.0.0.1:5900`",
    "`http://localhost:3000`",
    "`node:22.23.2-bookworm-slim@sha256:83f4`",
    "`v22.23.2` and Node `>=22 <25`",
    "at 12:30, `2026-08-20T00:00:00Z`",
    "a ratio of 16:9",
    "| :------- | ---: |",
    "`SHARED_CDP_PORT 9222`, `maxAttempts = 2`",
  ]) {
    assert.deepEqual(lineCitations(text), [], `should not be a line citation: ${text}`);
  }
});

test("inventory cites no line numbers", () => {
  const found = lineCitations(fs.readFileSync(DOC, "utf8"));
  assert.deepEqual(found, [], `cite the symbol or heading instead: ${found.join(" ")}`);
});

test("every repository path cited by the inventory exists", () => {
  const cited = citedPaths(fs.readFileSync(DOC, "utf8"));
  assert.ok(cited.length > 100, `only ${cited.length} cited paths found; is the parser broken?`);
  const missing = cited.filter((candidate) => !pathExists(candidate));
  assert.deepEqual(missing, [], `cited paths that do not exist: ${missing.join(" ")}`);
});

// `CSM_` environment variable names: the document and the source agree. A name
// counts when it is written out in full; one assembled at run time from parts
// would not be seen.
const ENV_NAME = /(?<![A-Za-z0-9_])CSM_[A-Z0-9_]*[A-Z0-9](?![A-Za-z0-9_])/g;
const ENV_SOURCE =
  /\.(?:mjs|cjs|js|sh)$|(?:^|\/)Makefile$|^\.github\/workflows\/|^scripts\/hooks\//;
const NOT_SOURCE = /(?:^|\/)(?:node_modules|\.agents|tests?|fixtures[^/]*)\/|^bootstrap\/package\//;
const NOT_VARIABLES = new Map([
  ["CSM_BUILD_OUTPUT_SCHEMA", "an export alias in csm-build/lib/current-context.mjs"],
  ["CSM_EGRESS_DROP", "shorthand for the next name in a comment"],
  ["CSM_EGRESS_DROP_COUNT", "the comment text of an iptables rule"],
  ["CSM_EGRESS_RELAY_AUTH", "the prefix of a line on the relay connection"],
  ["CSM_EGRESS_RELAY_V1", "a marker inside the generated relay script"],
]);

function sourceEnvNames() {
  // Tracked files only, so that a stray untracked file cannot change the result.
  const files = execFileSync("git", ["ls-files", "-z", "--cached"], {
    cwd: REPO,
    encoding: "utf8",
  });
  const names = new Set();
  for (const file of files.split("\0")) {
    if (!ENV_SOURCE.test(file) || NOT_SOURCE.test(file)) continue;
    const full = path.join(REPO, file);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readFileSync(full, "utf8").match(ENV_NAME) ?? []) names.add(name);
  }
  return names;
}

test("inventory and source agree on the CSM_ environment variable names", () => {
  const source = sourceEnvNames();
  const documented = new Set(fs.readFileSync(DOC, "utf8").match(ENV_NAME));
  const missing = [...source].filter((name) => !documented.has(name) && !NOT_VARIABLES.has(name));
  assert.deepEqual(
    missing.toSorted(),
    [],
    `in the source, not in the document: ${missing.join(" ")}`,
  );
  const unknown = [...documented].filter((name) => !source.has(name));
  assert.deepEqual(
    unknown.toSorted(),
    [],
    `in the document, in no source file: ${unknown.join(" ")}`,
  );
  const stale = [...NOT_VARIABLES.keys()].filter((name) => !source.has(name));
  assert.deepEqual(stale, [], `excluded names no longer in the source: ${stale.join(" ")}`);
});

const NUMBER_WORDS = "zero one two three four five six seven eight nine ten eleven twelve".split(
  " ",
);

test("the consumer-edge passage lists exactly the registered edges", () => {
  const passage = /^- \*\*Consumer edge registry\*\*[^]*?(?=^- \*\*)/m.exec(
    fs.readFileSync(DOC, "utf8"),
  )?.[0];
  assert.ok(passage, "no 'Consumer edge registry' passage");
  const listed = [...new Set([...passage.matchAll(/`([a-z-]+->[a-z-]+)`/g)].map((m) => m[1]))];
  const registered = Object.keys(CONSUMER_EDGES);
  assert.deepEqual(listed.toSorted(), registered.toSorted());
  const stated = /defines the (\w+) typed/.exec(passage)?.[1];
  assert.equal(stated, NUMBER_WORDS[registered.length] ?? String(registered.length));
});
