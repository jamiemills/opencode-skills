"use strict";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { analyzeRepository } from "../lib/ddd/pipeline.mjs";
import { redactText } from "../lib/ddd/redact.mjs";
import { digest } from "../../lib/schema-runtime/index.mjs";
import {
  createNormsArtifact,
  createNormsEnvelope,
  NORMS_PRODUCER_DESCRIPTOR,
} from "../../csm-scan/lib/scan/norms.mjs";
import { tempRepo } from "./remediation-helpers.mjs";

const cli = join(import.meta.dirname, "..", "scripts", "ddd.mjs");

test("I-04 report findings are redacted like the graph", async (t) => {
  const email = ["jane.doe", "example.com"].join("@");
  const root = tempRepo(t, {
    [`owners/${email}/a.mjs`]: "export const t = 1;",
    "owners/bob/b.mjs": "export const t = 2;",
  });
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.equal(analysis.graphJson.includes(email), false);
  assert.equal(analysis.reportJson.includes(email), false);
});

const SECRETS = {
  anthropic: ["sk", "-ant-api03-", "AbCdEfGhIjKlMnOpQrStUvWx"].join(""),
  openaiProject: ["sk", "-proj-", "AbCdEfGhIjKlMnOpQrStUvWx"].join(""),
  lowercasePassword: ["pass", "word: ", "hunter2supersecret"].join(""),
  bearerHeader: ["Authorization: ", "Bearer ", "abcDEF123456789xyz"].join(""),
  bareBearer: ["use Bearer ", "abcDEF123456789xyz"].join(""),
  gitlab: ["glp", "at-", "AbCdEfGhIjKlMnOpQrSt"].join(""),
  google: ["AI", "za", "SyA1234567890abcdefghijklmnopqrstu"].join(""),
  quotedJson: ['{"client_', 'secret": "', 'zz9PluralZalpha"}'].join(""),
  pemBody: ["-----BEGIN ", "PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END ", "PRIVATE KEY-----"].join(
    "",
  ),
};
const NEEDLES = {
  anthropic: "AbCdEfGh",
  openaiProject: "AbCdEfGh",
  lowercasePassword: "hunter2",
  bearerHeader: "abcDEF123",
  bareBearer: "abcDEF123",
  gitlab: "AbCdEfGh",
  google: "1234567890",
  quotedJson: "PluralZ",
  pemBody: "MIIBVgIB",
};

for (const [name, text] of Object.entries(SECRETS)) {
  test(`I-21 ${name} secret does not survive redaction`, () => {
    assert.equal(redactText(text).includes(NEEDLES[name]), false, redactText(text));
  });
}

test("I-21 ordinary prose and identifiers are left alone", () => {
  for (const text of [
    "the bearer authentication scheme",
    "export:getToken",
    "lib/secret-store/index.mjs",
    "task-runner-configuration-loader",
  ])
    assert.equal(redactText(text), text);
});

test("I-30 relative paths are not mistaken for absolute paths", async (t) => {
  for (const path of ["__tests__/a.mjs", "pkg_/b.mjs", "./c.mjs", "a-/d.mjs", "x (old)/e.mjs"])
    assert.equal(redactText(path), path);
  assert.equal(redactText("<redacted-email>/a.mjs"), "<redacted-email>/a.mjs");
  assert.equal(redactText("see /Users/alice/x"), "see <redacted-path>");
  const root = tempRepo(t, { "__tests__/a.mjs": "export const a = 1;" });
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.deepEqual(
    analysis.graphObject.nodes.map((n) => n.label),
    ["__tests__"],
  );
  assert.equal(analysis.graphJson.includes("<redacted-path>"), false);
});

test("I-30 absolute paths glued to punctuation or non-ASCII letters are still redacted", () => {
  const path = "/Users/alice/secret.txt";
  for (const prefix of [
    "@",
    "]",
    "[x]",
    "(x)",
    ")",
    "-",
    "_",
    "+",
    "%",
    ".",
    "\u00e9",
    "<redacted-secret>",
  ])
    assert.equal(redactText(`${prefix}${path}`).includes("alice"), false, prefix);
  for (const root of ["home", "root", "private", "tmp", "var", "etc", "opt", "usr", "Volumes"])
    assert.equal(redactText(`curl -d @/${root}/x/secret.txt`), "curl -d @<redacted-path>", root);
  for (const relative of [
    "./home/index.mjs",
    "../../tmp/a.mjs",
    "__tests__/a.mjs",
    "src/home/a.mjs",
  ])
    assert.equal(redactText(relative), relative);
});

test("I-30 an absolute path in an answer never reaches the report or graph", async (t) => {
  const root = tempRepo(t, { "billing/a.mjs": "export const a = 1;" });
  const { questions } = await analyzeRepository({ root, runId: "run-x" });
  const questionFilePath = join(root, "answers.json");
  const value = "Payments; see curl -d @/Users/alice/secret-plan.txt and [x]/Users/alice/other.txt";
  writeFileSync(
    questionFilePath,
    JSON.stringify({ answers: [{ questionId: questions[0].id, value }] }),
  );
  const analysis = await analyzeRepository({ root, runId: "run-x", questionFilePath });
  assert.ok(analysis.graphJson.includes("Payments"), "the answer was applied");
  assert.equal(analysis.graphJson.includes("/Users/alice"), false);
  assert.equal(analysis.reportJson.includes("/Users/alice"), false);
});

async function normsRepo(t, mutate) {
  const artifact = createNormsArtifact({
    generated: "2026-08-26",
    global: null,
    repos: [
      {
        overview: { name: "f", path: "/x" },
        deep: NORMS_PRODUCER_DESCRIPTOR.dimensions.map(({ name }) => ({
          dimension: name,
          signal: "low",
          confidence: "observed",
          coverage: 100,
          findings: {},
        })),
      },
    ],
  });
  const envelope = await createNormsEnvelope(artifact);
  mutate?.(envelope);
  return tempRepo(t, {
    "src/a.mjs": "export const a = 1;",
    "NORMS.json": JSON.stringify(envelope),
  });
}

test("I-30 an authoritative NORMS.json is reported as authoritative", async (t) => {
  const root = await normsRepo(t);
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.equal(analysis.extraction.norms.authoritative, true);
  assert.match(analysis.reportMarkdown, /NORMS\.md: .*authoritative csm-norms\/1/);
});

test("I-30 a rejected NORMS.json is reported as rejected, not absent", async (t) => {
  const root = await normsRepo(t, (envelope) => {
    envelope.artifact.digest = digest("tampered");
  });
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.equal(analysis.extraction.norms.code, "digest-mismatch");
  assert.match(analysis.reportMarkdown, /NORMS\.md: present but rejected \(digest-mismatch\)/);
});

test("I-30 a publication failure is not described as a pre-write failure", (t) => {
  const root = tempRepo(t, { "src/a.mjs": "export const a = 1;" });
  execFileSync("mkdir", [join(root, "out")]);
  writeFileSync(join(root, "out", ".ddd-publication.lock"), "{}\n");
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "--repo",
      root,
      "--out-report",
      join(root, "out", "r.json"),
      "--out-graph",
      join(root, "out", "g.json"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /pre-write/);
  assert.match(result.stderr, /publication failed/);
});

test("X-Ib-3 remaining system roots and file URLs are redacted", () => {
  for (const root of ["System", "nfs", "builds", "run", "proc", "nix"])
    assert.equal(redactText(`curl -d @/${root}/x/secret.txt`), "curl -d @<redacted-path>", root);
  assert.equal(redactText("see (/nfs/a/b)"), "see (<redacted-path>)");
  for (const url of [
    "file:///Users/alice/x",
    "file://localhost/Users/alice/x",
    "file:///C:/Users/alice/x",
    "FILE:///home/alice/x",
    "file://fileserver/share/alice",
    "file:/Users/alice/x",
  ])
    assert.equal(redactText(`open ${url} now`).includes("alice"), false, url);
});

test("X-Ib-3 relative paths and web URLs are kept", () => {
  for (const text of [
    "./run/a.mjs",
    "../../builds/a.mjs",
    "src/proc/a.mjs",
    "docs/nix/a.md",
    "https://example.com/builds/run/1",
    "profile://settings",
  ])
    assert.equal(redactText(text), text);
});

// Built with String.raw so each backslash below is one backslash of input.
const UNC = [
  String.raw`\\srv\share\alice`,
  String.raw`\\10.0.0.1\c$\alice`,
  String.raw`\\host@SSL\dav\alice`,
  String.raw`\\?\C:\Users\alice`,
  String.raw`\\?\UNC\srv\share\alice`,
  String.raw`\\.\pipe\alice`,
];

test("X-Ib-1 UNC paths are redacted, plain and JSON-escaped", () => {
  for (const path of UNC) {
    const escaped = JSON.stringify(path).slice(1, -1);
    for (const value of [path, escaped]) {
      for (const [before, after] of [
        ["", ""],
        ["open ", " now"],
        ["(", ")"],
        ["[", "]"],
        ['"', '"'],
        ["'", "'"],
        ["path=", ","],
        ["see:", ";"],
        [String.raw`line\n`, ""],
      ]) {
        const out = redactText(`${before}${value}${after}`);
        assert.equal(out.includes("alice"), false, `${before}${value} -> ${out}`);
        assert.ok(out.includes("<redacted-path>"), out);
      }
    }
    assert.equal(redactText(`(${path})`), "(<redacted-path>)");
  }
});

test("X-Ib-1 escaped newlines, regexes, relative paths and URLs are unchanged", () => {
  for (const text of [
    String.raw`one\n\ntwo`,
    String.raw`done.\n\nNext`,
    String.raw`\d+\.\d+`,
    String.raw`^\s*\w+$`,
    String.raw`one\\n\\ntwo`,
    String.raw`done.\\n\\nNext`,
    String.raw`\\d+\\.\\d+`,
    String.raw`\\s*\\w+`,
    String.raw`src\lib\a.mjs`,
    String.raw`..\lib\a.mjs`,
    "https://example.com//a/b",
  ])
    assert.equal(redactText(text), text);
});

test("X-Ib-1 UNC matching is linear on long runs", () => {
  const started = process.hrtime.bigint();
  for (const unit of ["\\", "\\\\a", "\\\\a.", " \\\\aaaa"]) redactText(unit.repeat(20_000));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e9 < 5);
});

const seconds = (run) => {
  const started = process.hrtime.bigint();
  run();
  return Number(process.hrtime.bigint() - started) / 1e9;
};

test("FU-082 redaction stays linear on long letter runs", () => {
  // The shorter run goes first so that a quadratic pattern fails in seconds.
  for (const length of [100_000, 1_000_000]) {
    const run = "a".repeat(length);
    const took = seconds(() => assert.equal(redactText(run), run));
    assert.ok(took < 2, `${length} letters took ${took.toFixed(1)} s`);
  }
});

test("FU-082 addresses that run into each other are all redacted", () => {
  const first = ["a", "bb.co"].join("@");
  assert.equal(redactText(`${first}_x@dd.com`), "<redacted-email><redacted-email>");
  const link = ["_x", "bb.co"].join("@");
  assert.equal(redactText(`${first}${link.repeat(3)}`), "<redacted-email>".repeat(4));
  const chain = `${first}${link.repeat(50_000)}`;
  let out;
  const took = seconds(() => (out = redactText(chain)));
  assert.ok(took < 2, `a chain of addresses took ${took.toFixed(1)} s`);
  assert.equal(out.includes("@"), false);
});

test("X-Ib-1 mixed-slash, multiply escaped and punctuation-share UNC paths are redacted", () => {
  const slash = "\\";
  const run = (n) => slash.repeat(n);
  const paths = [
    `${run(2)}srv/share/alice`,
    `${run(2)}srv${slash}share/alice`,
    `${run(4)}srv/share/alice`,
    ...[8, 16].map((n) => `${run(n)}srv${run(n / 2)}share${run(n / 2)}alice`),
    ...[".hidden", "(x", "#x", "&x", "!x", "[x", "+x", "=x", "@x", "^x", "}x"].flatMap((share) =>
      [1, 2, 4].map((n) => `${run(2 * n)}srv${run(n)}${share}${run(n)}alice`),
    ),
  ];
  for (const path of paths) {
    for (const [before, after] of [
      ["", ""],
      ["open ", " now"],
      ['"', '"'],
      [`line${slash}n`, ""],
    ])
      assert.equal(redactText(`${before}${path}${after}`), `${before}<redacted-path>${after}`);
  }
  // The wider forms must not leave the drive of a drive path behind.
  assert.equal(redactText(`C:${run(4)}Users${run(4)}alice`), "<redacted-path>");
  assert.equal(redactText(`C:${run(2)}Users/alice`), "<redacted-path>");
});

test("X-Ib-1 the wider UNC forms stay linear", () => {
  const units = ["\\", "\\\\\\\\a", "\\\\a/", "/", "\\\\a\\\\", "n\\\\\\\\"];
  const took = seconds(() => {
    for (const unit of units) redactText(unit.repeat(20_000));
    redactText(`${"\\".repeat(200_000)}a`);
  });
  assert.ok(took < 5, `took ${took.toFixed(1)} s`);
});

// Time for 80,000 characters against 20,000, best of three each. Linear work
// gives about 4; quadratic work gives about 16.
function assertLinearRedaction(label, build) {
  const best = (length, enough) => {
    const text = build(length);
    let least = Infinity;
    for (let i = 0; i < 3 && least >= enough; i++)
      least = Math.min(
        least,
        seconds(() => redactText(text)),
      );
    return least;
  };
  const small = best(20_000, 0);
  const limit = 6 * Math.max(small, 0.005);
  const large = best(80_000, limit);
  assert.ok(large < limit, `${label}: ratio ${(large / small).toFixed(1)} for 4x the input`);
}

const run = (unit) => (length) => unit.repeat(Math.ceil(length / unit.length));
const assignment = ["TOKEN", "value1"].join("=");

test("CO-24 blank-line runs are redacted in linear time", () => {
  for (const unit of ["\n", "\r\n", " \n", "\t\n", " \t \n\n"]) {
    assertLinearRedaction(JSON.stringify(unit), run(unit));
    assertLinearRedaction(
      `${JSON.stringify(unit)} then an assignment`,
      (length) => `${run(unit)(length)}${assignment}`,
    );
  }
});

test("CO-24 long names and repeated token prefixes are redacted in linear time", () => {
  for (const unit of ["SECRET", "TOKEN_", "sk-", "-sk-", "a-sk-"])
    assertLinearRedaction(unit, run(unit));
});

test("CO-24 assignments and prefixed tokens are redacted as before", () => {
  const hidden = "<redacted-secret>";
  assert.equal(redactText(`a\n\n  MY_SECRET_KEY\n= x\nb`), `a\n\n  MY_SECRET_KEY\n= ${hidden}\nb`);
  assert.equal(
    redactText("\r\n\r\nMY_SECRET_KEY\n=\n\nx y\r\nz"),
    `\r\n\r\nMY_SECRET_KEY\n=\n\n${hidden}\r\nz`,
  );
  assert.equal(redactText("TOKEN=  \n\nnext"), `TOKEN=  \n\n${hidden}`);
  const token = ["sk", "-", "abcdefgh-ijklmnop_qrstuvwX"].join("");
  assert.equal(redactText(`(${token})`), `(${hidden})`);
  assert.equal(redactText(`sk-short sk-${token}`), `sk-short ${hidden}`);
});
