"use strict";

// The decision CLIs redact what they send (B-20a) and run through a symlinked
// checkout (X-C-1); the redactors cover the remaining secret shapes (X-Bb-3,
// W06, W01).
import { scrubChildEnv } from "../csm-orchestrate/lib/env-scrub.mjs";
import { attestDockerWorker } from "../csm-orchestrate/lib/docker-worker-provider.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runDecisionCli } from "../csm-orchestrate/lib/decision-adapter/cli.mjs";
import { redactDecisionArtifact } from "../csm-orchestrate/lib/decision-adapter/artifact.mjs";
import { redactDecisionState } from "../csm-orchestrate/lib/decision-adapter/redaction.mjs";
import {
  createTraceEvent,
  environmentSecrets,
  redactTraceValue,
  redactLine,
} from "../csm-orchestrate/lib/recovery.mjs";
import { redactSecretValues } from "../csm-orchestrate/lib/telemetry.mjs";
import { consoleLine as driverLine } from "../scripts/run-orchestrator.mjs";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

// Secret-shaped values are assembled at runtime so no literal is committed.
const KEY = ["sk", "live", "abcdef0123456789"].join("-");

const questions = { p: { type: "noul", instructions: "x" } };

test("B-20a: the decision CLI sends only redacted state", async () => {
  const bodies = [];
  await runDecisionCli({
    env: { OPENROUTER_ROUTER_KEY: "k".repeat(24) },
    argv: [
      JSON.stringify({ pointId: "p", state: { apiKey: KEY, note: `Bearer ${KEY}` }, questions }),
    ],
    write: () => {},
    fetchImpl: async (_url, options) => {
      bodies.push(options.body);
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /REDACTED/);
  assert.ok(!bodies[0].includes(KEY), "no planted value leaves the process");
});

for (const name of ["cli.mjs", "consult.mjs"])
  test(`X-C-1: ${name} behaves the same through a symlinked checkout path`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "g1-link-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await symlink(repoRoot, join(dir, "checkout"));
    // A provider with no key: no request leaves the process.
    const env = { PATH: process.env.PATH, CSM_DECISION_CLI: "1" };
    const run = async (root) => {
      const script = join(root, "csm-orchestrate", "lib", "decision-adapter", name);
      const { stdout } = await exec(process.execPath, [script], { cwd: dir, env });
      return JSON.parse(stdout);
    };
    const real = await run(repoRoot);
    const linked = await run(join(dir, "checkout"));
    assert.equal(linked.ok, real.ok);
    assert.equal(linked.ok, false);
  });

const SECRET = ["hunter", "2-very-secret"].join("");
const BASIC = Buffer.from(`user:${SECRET}`).toString("base64");
const onWire = (value) => JSON.stringify(redactDecisionState(value, { env: {} }));
const inTrace = (value) => JSON.stringify(redactTraceValue(value));

test("X-Bb-3: password assignments and pass keys never leave or reach a trace", () => {
  const leaks = [
    { x: `password=${SECRET}` },
    { x: `run DB_PASSWORD=${SECRET} make` },
    { x: `export PGPASSWORD="${SECRET} with space"` },
    { x: `MYSQL_PWD='${SECRET}'` },
    { x: JSON.stringify({ password: SECRET }) },
    { x: JSON.stringify({ user: "u", pass: `a"${SECRET}` }) },
    { x: JSON.stringify(JSON.stringify({ passphrase: SECRET })) },
    { x: `https://h.example/?u=1&password=${SECRET}&n=2` },
    { pass: SECRET },
    { passphrase: SECRET },
    { db_pass: SECRET },
  ];
  for (const [index, value] of leaks.entries()) {
    assert.ok(!onWire(value).includes(SECRET), `wire ${index}: ${onWire(value)}`);
    assert.ok(!inTrace(value).includes(SECRET), `trace ${index}: ${inTrace(value)}`);
  }
});

test("X-Bb-3: ordinary words are left alone", () => {
  // A word after `password:` is taken for the password (D23).
  const prose = "tests pass: 12, password: required";
  const redacted = "tests pass: 12, password: [REDACTED]";
  assert.equal(redactTraceValue(prose), redacted);
  assert.equal(redactDecisionState(prose, { env: {} }), redacted);
  const value = {
    bypass: "on",
    passed: 12,
    compass: "north",
    a: "bypass=1 compass=north passed=3 surpass: yes",
    b: "tests pass: 12",
    c: JSON.stringify({ bypass: "x", passed: "y", compass: "z" }),
    d: "PWD=/home/u OLDPWD=/tmp",
  };
  assert.deepEqual(redactTraceValue(value), value);
  assert.deepEqual(redactDecisionState(value, { env: {} }), value);
});

const FORMS = {
  "unquoted password colon": (value) => [
    `password: ${value}`,
    `passwd:${value} then exit`,
    `DB_PASSWORD : ${value}`,
    `DB_PASS: ${value}`,
    `passphrase: "${value} with space"`,
  ],
  "token flag": (value) => [
    `login --token ${value} --verbose`,
    `login --token=${value}`,
    `login --auth-token "${value}"`,
    `login --token '${value}'`,
  ],
  "api_key colon": (value) => [
    `api_key: ${value}`,
    `apiKey:${value}`,
    `X-API-Key: ${value}`,
    JSON.stringify({ api_key: value }),
    JSON.stringify(JSON.stringify({ apikey: value })),
  ],
};

for (const [form, build] of Object.entries(FORMS))
  test(`FU-109: the ${form} form loses its value`, () => {
    for (const text of build(SECRET)) {
      assert.ok(!inTrace({ text }).includes(SECRET), `trace: ${inTrace({ text })}`);
      assert.ok(!onWire({ text }).includes(SECRET), `wire: ${onWire({ text })}`);
    }
  });

test("FU-109: a flag or a name that only contains token or api_key is left alone", () => {
  for (const text of [
    "run --token-file path/to/file",
    "run --token --verbose",
    "the token was rotated",
    "api_key_env: PROVIDER_VARIABLE",
    "surpass: yes, first pass: done",
  ])
    assert.equal(redactTraceValue(text), text);
  // The console's name pattern reads on to the next line, so its word goes.
  assert.equal(
    redactTraceValue("Enter the password:\nthen wait"),
    "Enter the password:\n[REDACTED] wait",
  );
});

test("X-Bb-3: the new patterns stay linear", () => {
  const long = [
    "password=".repeat(20_000),
    `password="${"\\a".repeat(100_000)}`,
    `pass${"\\".repeat(200_000)}`,
    `authorization${" ".repeat(200_000)}`,
    "authorization\\\\\\\\".repeat(20_000),
    "password:".repeat(20_000),
    "api_key:".repeat(20_000),
    `api_key${"\\".repeat(200_000)}`,
    "--token ".repeat(20_000),
    "--a".repeat(100_000),
    `--${"a-".repeat(100_000)}`,
  ];
  const started = process.hrtime.bigint();
  for (const text of long) {
    redactTraceValue(text);
    redactDecisionState(text, { env: {} });
  }
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsed < 4000, `took ${elapsed}ms`);
});

test("W06: Basic credentials as a header pair and in doubly escaped JSON", () => {
  const header = `Basic ${BASIC}`;
  for (const value of [
    { x: ["Authorization", header] },
    { x: [["proxy-authorization", header]] },
    { x: ["Host", "h.example", "Authorization", header] },
    { x: JSON.stringify(["Authorization", header]) },
    { x: JSON.stringify(JSON.stringify({ Authorization: header })) },
  ])
    assert.ok(!onWire(value).includes(BASIC), onWire(value));
});

test("W01: a trace redacts Authorization: Basic", () => {
  for (const text of [
    `Authorization: Basic ${BASIC}`,
    JSON.stringify({ Authorization: `Basic ${BASIC}` }),
  ])
    assert.ok(!inTrace({ text }).includes(BASIC), inTrace({ text }));
  assert.equal(redactTraceValue("Basic understanding"), "Basic understanding");
});

// Credential words are joined at run time, so that no line here reads as one.
const PASSWORD = ["pass", "word"].join("");
const API_KEY = ["api", "key"].join("_");
const FAKE = ["fake", "value", "c09"].join("-");
const flag = (...words) => `--${words.join("-")}`;
const hidden = (text) => {
  assert.ok(!inTrace({ text }).includes(FAKE), `trace: ${inTrace({ text })}`);
  assert.ok(!onWire({ text }).includes(FAKE), `wire: ${onWire({ text })}`);
};

test("CO-9: the api_key equals form loses its value", () => {
  for (const name of [API_KEY, API_KEY.replace("_", "-"), API_KEY.replace("_", "")])
    for (const text of [
      `${name}=${FAKE}`,
      `${name} = ${FAKE} then exit`,
      `${name}="${FAKE} with space"`,
      `${name}='${FAKE}'`,
      `"${name}"=${FAKE}`,
      `https://h.example/?${name}=${FAKE}&page=2`,
      JSON.stringify(`export PROVIDER_${name.toUpperCase()}="${FAKE}"`),
    ])
      hidden(text);
});

test("CO-9: the other credential flags lose their value", () => {
  for (const name of [
    flag(PASSWORD),
    flag("passwd"),
    flag("passphrase"),
    flag("secret"),
    flag("api", "key"),
    flag("db", PASSWORD),
    flag("client", "secret"),
  ])
    for (const text of [
      `login ${name} ${FAKE} --verbose`,
      `login ${name}=${FAKE}`,
      `login ${name} "${FAKE} with space"`,
      `login ${name}='${FAKE}'`,
    ])
      hidden(text);
});

test("CO-9: ordinary text next to the credential words is left alone", () => {
  for (const text of [
    `run ${flag(PASSWORD, "file")} x`,
    `run ${flag("secret")}ary bob`,
    `${API_KEY}s documented`,
    `run ${flag("token")} --verbose`,
    `run ${flag(PASSWORD)} --verbose`,
    `run ${flag("client", "secret", "file")}=path`,
    `the ${API_KEY} was rotated`,
  ])
    assert.equal(redactTraceValue(text), text);
});

test("CO-9: one match never uncovers what another form hides", () => {
  for (const text of [
    // A quoted value longer than the bound ends inside a later assignment.
    `${API_KEY}: "${"a".repeat(4080)} ${PASSWORD}=${FAKE}"`,
    `${flag("secret")} "${"a".repeat(4080)} ${PASSWORD}=${FAKE}"`,
    // One form's value is the next one's name.
    `${PASSWORD}=${API_KEY}: "${FAKE}"`,
    `${API_KEY}=${flag("token")} ${FAKE}`,
    `${PASSWORD}: ${flag("secret")} ${FAKE}`,
  ]) {
    const out = redactTraceValue(text);
    assert.ok(!out.includes(FAKE.slice(-5)), out.slice(-80));
  }
});

test("CO-9: the prefixed patterns grow linearly", () => {
  const units = [`${API_KEY}=`, `${API_KEY}="`, `${flag("secret")} `, "--a-", `${PASSWORD}: "`];
  const timed = (count) => {
    const texts = units.map((unit) => unit.repeat(count));
    const started = process.hrtime.bigint();
    for (const text of texts) redactTraceValue(text);
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  timed(1000);
  const small = timed(10_000);
  const large = timed(40_000);
  // Four times the input: quadratic time would be about sixteen times as long.
  assert.ok(large < Math.max(small, 25) * 10, `${small}ms then ${large}ms`);
});

test("CO-9: a scheme word taken as a value does not uncover its token on the wire", () => {
  const scheme = ["Bear", "er"].join("");
  for (const start of [
    `${PASSWORD}: `,
    `${PASSWORD}=`,
    `${API_KEY}=`,
    `${API_KEY}: `,
    `${flag(PASSWORD)} `,
    `${flag("token")} `,
  ]) {
    const text = `${start}${scheme} ;${FAKE}`;
    assert.ok(!onWire({ text }).includes(FAKE), `wire: ${onWire({ text })}`);
  }
});

test("CO-9: one form's value does not swallow the next form's name", () => {
  hidden(`${API_KEY}=${API_KEY}": ${FAKE}`);
  hidden(`${flag("secret")}=${flag("token")} ${FAKE}`);
});

test("CO-9: a value that ends before a Basic token still hides it on the wire", () => {
  const header = ["authori", "zation, Bas", "ic"].join("");
  const text = `${API_KEY}='x ${header}\n${FAKE}`;
  assert.ok(!onWire({ text }).includes(FAKE), `wire: ${onWire({ text })}`);
});

// Scheme words with no value near them: every pair is checked against every
// value found elsewhere in the text, and none of them covers it.
const PAIR_UNITS = {
  Basic: `${["authori", "zation"].join("")}: ${["Bas", "ic"].join("")} abcdefghij ${PASSWORD}=y `,
  Bearer: `${["Bear", "er"].join("")} abc ${PASSWORD}=y `,
};

for (const [scheme, unit] of Object.entries(PAIR_UNITS))
  test(`CO-9: many ${scheme} pairs beside many values grow about linearly`, () => {
    const best = (count) => {
      const text = unit.repeat(count);
      const samples = [1, 2, 3].map(() => {
        const started = process.hrtime.bigint();
        redactTraceValue(text);
        return Number(process.hrtime.bigint() - started) / 1e6;
      });
      return Math.min(...samples);
    };
    best(1000);
    const small = best(10_000);
    const large = best(40_000);
    const detail = `${small}ms then ${large}ms`;
    assert.ok(large < Math.max(small, 10) * 8, detail);
    // Only a guard against a hang.
    assert.ok(large < 60_000, detail);
  });

test("CO-9: after := or => it is the value that is hidden", () => {
  for (const name of [PASSWORD, "passphrase", `DB_${PASSWORD.toUpperCase()}`, "DB_PASS", API_KEY])
    for (const operator of [":=", "=>"])
      for (const text of [
        `${name} ${operator} ${FAKE}`,
        `${name}${operator}${FAKE}`,
        `${name} ${operator} "${FAKE} with space"`,
        `"${name}" ${operator} '${FAKE}'`,
      ])
        hidden(text);
  assert.equal(redactTraceValue(`${PASSWORD} := ${FAKE}`), `${PASSWORD} := [REDACTED]`);
  // The `>` of `=>` goes under the marker, as it may belong to the value.
  assert.equal(redactTraceValue(`${API_KEY} => "${FAKE}"`), `${API_KEY} =[REDACTED]"`);
});

test("CO-9: no marker stands for an operator alone", () => {
  for (const text of [
    `if ${API_KEY} === other`,
    `${PASSWORD} := `,
    `${API_KEY} => `,
    `${PASSWORD}: =`,
  ])
    assert.equal(redactTraceValue(text), text);
});

test("CO-9: a flag with a spaced operator hides the value, not the operator", () => {
  for (const name of [flag("token"), flag("secret"), flag("db", PASSWORD)])
    for (const operator of ["=", ":=", "=>"]) {
      hidden(`run ${name} ${operator} ${FAKE}`);
      const kept = operator === "=>" ? "=" : `${operator} `;
      assert.equal(redactTraceValue(`${name} ${operator} ${FAKE}`), `${name} ${kept}[REDACTED]`);
    }
});

test("CO-9: a value that begins with an operator character stays wholly hidden", () => {
  const names = [PASSWORD, "passphrase", "pass", `db_${"pwd"}`, `"${PASSWORD}"`, flag(PASSWORD)];
  const separators = ["=", " =", " = ", '="'];
  const starts = [">", ">>", "=", "==", ":", "-", "<", "!", "=>", ":=", "->"];
  const value = "Zq7k9mK2";
  for (const name of names)
    for (const separator of separators)
      for (const start of starts) {
        const planted = start + value;
        const out = redactTraceValue(`x ${name}${separator}${planted} tail`);
        // Neither the value nor its first characters may show.
        assert.ok(!out.includes(value) && !out.includes(planted.slice(0, start.length + 2)), out);
      }
  for (const start of starts) {
    const out = redactTraceValue(`x "${PASSWORD}":=${start}${value} tail`);
    assert.ok(!out.includes(value) && !out.includes(`=${start}`), out);
  }
});

test("CO-9: an operator character that was hidden on its own stays hidden", () => {
  for (const operator of [">", "=", ":", "<", "!"])
    assert.equal(redactTraceValue(`pass=${operator}`), "pass=[REDACTED]");
});

// The string rule this one replaced ran each shape in turn, on what the one
// before left. Kept here as the oracle: whatever it hid must stay hidden. Of its
// bare shapes only `Bearer` and the URL password are copied, as no text below
// has another.
const OLD_ASSIGNMENT = String.raw`(?:passw(?:or)?d|passphrase|(?<![A-Za-z])pass|[_-]pwd)(?:(?:\\{0,16}["'])?\s{0,8}=|\\{0,16}["']\s{0,8}:)\s{0,8}`;
const OLD_BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const OLD_URL_PASSWORD = /(?<=:\/\/[^/\s:@]{1,256}:)[^/\s@]{1,512}(?=@)/g;
const OLD_PREFIXED = [
  /(authorization(?:\\{0,16}["'])?\s{0,8}[:=]\s{0,8}(?:\\{0,16}["'])?Basic\s{1,8})[A-Za-z0-9+/=_-]{8,}/gi,
  ...[
    String.raw`")(?:\\.|[^"\\\n]){1,4096}`,
    String.raw`')[^'\n]{1,4096}`,
    String.raw`\\{1,16}["'])[^"'\\\n]{1,4096}`,
    String.raw`)[^\s"'\\&;]{1,4096}`,
  ].map((value) => new RegExp(`(${OLD_ASSIGNMENT}${value}`, "gi")),
];
const oldRule = (text) =>
  OLD_PREFIXED.reduce(
    (current, shape) => current.replace(shape, "$1[REDACTED]"),
    text.replace(OLD_BEARER, "[REDACTED]").replace(OLD_URL_PASSWORD, "[REDACTED]"),
  );

test("CO-27: a value hidden by replacing shape after shape stays hidden", () => {
  const scheme = ["post", "gres://user:"].join("");
  const [first, second, third] = ["Q1first", "Q2second", "Q3third"];
  const quoted = `${scheme}pass='${first}C:\\Users\\u\\${PASSWORD}": "${second}+q='{"secret:=${third})`;
  const late = `${PASSWORD}="${PASSWORD}='" export ${PASSWORD}='${second})é${["Authori", "zation"].join("")}="DB_${PASSWORD.toUpperCase()}:=${third}?q@h.invalid`;
  for (const [text, value] of [
    [quoted, third],
    [late, second],
  ]) {
    assert.ok(!oldRule(text).includes(value), oldRule(text));
    assert.ok(!redactTraceValue(text).includes(value), redactTraceValue(text));
  }
});

test("CO-27: a name hidden only by the old rule takes its value from the console", () => {
  const text = `${PASSWORD}='A ${PASSWORD}": "B='{"x ${API_KEY}=\n${FAKE}`;
  const line = redactSecretValues(redactTraceValue(text));
  assert.ok(!line.includes(FAKE), line);
});

// Seeded, so that a failure repeats.
const randomFrom = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const withoutMarkers = (output) => output.replaceAll("[REDACTED]", "");

// How a position hidden by the old rule is told apart in the output:
// - each value is made of characters that occur once in the whole text, so such
//   a character is in an output exactly when its position was kept;
// - both rules only cut spans out and put markers in, so with the markers taken
//   out, what is kept now must be a subsequence of what was kept before.
test("CO-27: nothing the old rule hid is written by the present one", () => {
  const random = randomFrom(27);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const names = [PASSWORD, "pass", "passphrase", `DB_${PASSWORD.toUpperCase()}`];
  const fragments = [
    ...names.flatMap((name) =>
      ["='", '="', '": "', ":=", "=", "': '", '\\": \\"'].map((separator) => name + separator),
    ),
    '"',
    "'",
    '\\"',
    " ",
    " ",
    "\n",
    "&",
    ";",
    "{",
    "x ",
    `://u:`,
    "@h.invalid ",
  ];
  let hidByOld = 0;
  for (let round = 0; round < 6000; round += 1) {
    let code = 0x4e00;
    const planted = [];
    let text = "";
    for (let part = 4 + Math.floor(random() * 10); part > 0; part -= 1) {
      text += pick(fragments);
      if (random() < 0.5) continue;
      const value = String.fromCharCode(code++, code++, code++);
      planted.push(...value);
      text += value;
    }
    const before = oldRule(text);
    const after = redactTraceValue(text);
    const shown = planted.filter((char) => after.includes(char) && !before.includes(char));
    assert.deepEqual(shown, [], `${round}: ${JSON.stringify([text, before, after])}`);
    const [now, then] = [withoutMarkers(after), withoutMarkers(before)];
    let found = 0;
    for (let index = 0; found < now.length && index < then.length; index += 1)
      if (now[found] === then[index]) found += 1;
    assert.equal(found, now.length, `${round}: ${JSON.stringify([text, before, after])}`);
    if (before !== text) hidByOld += 1;
  }
  assert.ok(hidByOld > 3000, `only ${hidByOld} texts had anything to hide`);
});

const consoleLine = (text) => redactSecretValues(redactTraceValue(text));
const wireText = (text, env = {}) => redactDecisionState(text, { env });

test("CO-27b: a name the trace rule hides still takes its value from the console", () => {
  const scheme = ["Bear", "er"].join("");
  for (const text of [
    // The name is another name's value.
    `${flag("token")} secret = ${FAKE}`,
    // The space that ended the value before the name is hidden.
    `${API_KEY}=> z&token= ${FAKE}`,
    // So is the separator a value would have started after.
    `passwd:,\\authorization= ${FAKE}`,
    // The console takes a Bearer token first, and its space goes with it.
    `${PASSWORD}:,&${scheme} s:token= ${FAKE}`,
    `${scheme} ${API_KEY}: ${API_KEY}: ${FAKE}`,
  ]) {
    const line = consoleLine(text);
    assert.ok(!line.includes(FAKE), `${JSON.stringify(text)} ${line}`);
  }
});

test("CO-27b: a word the trace rule hides still takes its token from the wire", () => {
  const scheme = ["Bear", "er"].join("");
  for (const text of [
    // The scheme word is a value.
    `${PASSWORD}=${scheme} ${scheme} ${FAKE}`,
    // The hidden value held the space that ended the token.
    `${scheme} pass="x "${FAKE}`,
    // A later name's value holds the scheme word.
    `apikey=${scheme} passwd =\\${scheme}\n${FAKE}`,
  ]) {
    const out = wireText(`${text} then exit`);
    assert.ok(!out.includes(FAKE), `${JSON.stringify(text)} ${out}`);
    // Only the words around the value go, not the rest of the string.
    assert.ok(out.endsWith(" then exit"), out);
  }
});

test("CO-27b: an environment secret is never left in part on the wire", () => {
  const parts = ["Q1first;", "Q2second ", "Q3third"];
  const env = { [`DB_${PASSWORD.toUpperCase()}`]: parts.join("") };
  for (const text of [
    `db ${flag(PASSWORD)} ${parts.join("")}`,
    `${API_KEY}: ${parts.join("")}`,
    `${PASSWORD}=${parts.join("")}`,
    { x: [`login ${flag("secret")} ${parts.join("")} now`] },
  ]) {
    const out = JSON.stringify(redactDecisionState(text, { env }));
    for (const part of ["Q1first", "Q2second", "Q3third"]) assert.ok(!out.includes(part), out);
  }
});

test("CO-27b: nothing the old rule hid from the console or the wire is written", () => {
  const random = randomFrom(2727);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const scheme = ["Bear", "er"].join("");
  const fragments = [
    PASSWORD,
    "pass",
    "token",
    "secret",
    "apikey",
    "authorization",
    "credential",
    `${PASSWORD}=`,
    `${PASSWORD}: `,
    `${scheme} `,
    `${scheme} `,
    "Basic ",
    "--token ",
    "=",
    ":",
    "=>",
    " ",
    " ",
    "\n",
    ",",
    ";",
    "&",
    '"',
    "'",
    "\\",
    ".",
  ];
  const outputs = [
    [consoleLine, (text) => redactSecretValues(oldRule(text))],
    [(text) => wireText(text), (text) => redactDecisionArtifact(oldRule(text), { env: {} })],
  ];
  for (let round = 0; round < 20_000; round += 1) {
    let code = 0x4e00;
    const planted = [];
    let text = "";
    for (let part = 2 + Math.floor(random() * 12); part > 0; part -= 1) {
      text += pick(fragments);
      if (random() < 0.8) continue;
      const value = String.fromCharCode(code++, code++);
      planted.push(...value);
      text += value;
    }
    for (const [present, old] of outputs) {
      const [after, before] = [present(text), old(text)];
      const shown = planted.filter((char) => after.includes(char) && !before.includes(char));
      assert.deepEqual(shown, [], `${round}: ${JSON.stringify([text, before, after])}`);
    }
  }
});

// The run loop's `redact` (index.mjs), whose text later stages redact again.
const runLoopText = (text) => redactSecretValues(redactTraceValue(text));

test("CO-27c: an environment secret is hidden whole by the first stage that sees it", (t) => {
  const parts = ["Q1first;", "Q2second ", "Q3third"];
  const name = `DB_${PASSWORD.toUpperCase()}`;
  const before = process.env[name];
  process.env[name] = parts.join("");
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
  const text = `token: ${parts.join("")} then exit`;
  const line = driverLine(text);
  const record = createTraceEvent({
    runId: "run-co27c",
    phaseId: "phase-co27c",
    event: "node.failed",
    data: { message: text },
  });
  for (const out of [line, wireText(line, process.env), JSON.stringify(record.data)])
    for (const part of ["Q1first", "Q2second", "Q3third"]) assert.ok(!out.includes(part), out);
});

test("CO-27c: a value past a line break stays hidden after the run loop", () => {
  const scheme = ["Bear", "er"].join("");
  const text = `${scheme} pass=x"${scheme} --token\n${FAKE}`;
  const line = driverLine(runLoopText(text));
  assert.ok(!line.includes(FAKE), line);
});

test("CO-27c: where the two Bearer patterns end apart, the longer one decides", () => {
  const text = `${["Bear", "er"].join("")} ab:${FAKE} then exit`;
  for (const out of [wireText(driverLine(text)), wireText(runLoopText(text))]) {
    assert.ok(!out.includes(FAKE), out);
    assert.ok(out.endsWith(" then exit"), out);
  }
});

// The claim is for these 3000 seeded strings only. A second redaction of redacted
// text can show what one redaction of the first text hides.
test("CO-27c: on strings of these fragments a second stage shows nothing it hides alone", () => {
  const random = randomFrom(2703);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const scheme = ["Bear", "er"].join("");
  const fragments = [
    PASSWORD,
    "token",
    "secret",
    `${PASSWORD}=`,
    `${PASSWORD}: `,
    `${scheme} `,
    "Basic ",
    "--token ",
    "--api-key\n",
    "=",
    ":",
    " ",
    "\n",
    ",",
    ";",
    "&",
    '"',
    "'",
    "\\",
    "x",
  ];
  const stages = { trace: redactTraceValue, line: driverLine, wire: (text) => wireText(text) };
  let checked = 0;
  for (let round = 0; round < 3000; round += 1) {
    let code = 0x4e00;
    const planted = [];
    let text = "";
    for (let part = 2 + Math.floor(random() * 8); part > 0; part -= 1) {
      text += pick(fragments);
      if (random() < 0.7) continue;
      const value = String.fromCharCode(code++, code++);
      planted.push(...value);
      text += value;
    }
    const alone = Object.entries(stages).map(([name, stage]) => [name, stage, stage(text)]);
    for (const [first, , once] of alone)
      for (const [second, stage, direct] of alone) {
        const twice = stage(once);
        const shown = planted.filter((char) => twice.includes(char) && !direct.includes(char));
        assert.deepEqual(shown, [], `${first} then ${second}: ${JSON.stringify([text, twice])}`);
        checked += 1;
      }
  }
  assert.equal(checked, 27_000);
});

test("CO-27c: a very short value in the environment does not take ordinary text", () => {
  const env = { API_TOKEN: "a", DB_SECRET: "abcd" };
  assert.deepEqual(
    environmentSecrets(env).map(({ name }) => name),
    ["DB_SECRET"],
  );
});

// docs/typed-decisions.md and docs/autonomy-guide.md give `pwd=<value>` as the
// example that is left in clear, so no sink may hide it.
test("CO-27c: the documents' clear example is left in clear at every sink", () => {
  const text = `pwd=${"v".repeat(12)}`;
  const record = createTraceEvent({
    runId: "run-co27c",
    phaseId: "phase-co27c",
    event: "node.failed",
    data: { message: text },
  });
  assert.equal(record.data.message, text);
  assert.equal(redactTraceValue(text), text);
  assert.equal(runLoopText(text), text);
  assert.equal(driverLine(text), text);
  assert.equal(driverLine(runLoopText(text)), text);
  assert.equal(wireText(text), text);
  assert.equal(wireText(runLoopText(text)), text);
});

test("CO-27c: pieces an earlier stage left of a secret it did not know go on the wire", () => {
  const name = `DB_${PASSWORD.toUpperCase()}`;
  const [head, middle, tail] = ["Qhead11", "Qmiddle22", "Qtail33"];
  const env = { [name]: `${head} ${middle} ${tail}` };
  const [marker, named] = [["[REDAC", "TED]"].join(""), ["[reda", "cted]"].join("")];
  // The start before a marker, the end after one and a middle between two.
  for (const text of [
    `${head} ${marker} then exit`,
    `${named} ${tail} then exit`,
    `x ${marker}${middle}[REDACTED:key] then exit`,
  ]) {
    const out = wireText(text, env);
    for (const part of [head, middle, tail]) assert.ok(!out.includes(part), out);
    assert.ok(out.endsWith(" then exit"), out);
  }
  // The earlier stages themselves, which cut the value at its quote.
  const value = `${head}"${middle} ${tail}`;
  const text = `${API_KEY}  ${value} then exit`;
  const earlier = [
    runLoopText(`${flag(PASSWORD)} ${value} then exit`),
    redactTraceValue(`${flag(PASSWORD)} ${value} then exit`),
    driverLine(`${flag(PASSWORD)} ${value} then exit`),
    runLoopText(text),
  ];
  for (const state of earlier) {
    const out = wireText(state, { [name]: value });
    for (const part of [head, middle, tail]) assert.ok(!out.includes(part), `${state} ${out}`);
  }
});

// A limit: a piece shorter than four characters is not told apart from other
// text.
test("CO-27c: a piece of a secret shorter than four characters is left", () => {
  const env = { [`DB_${PASSWORD.toUpperCase()}`]: "Qz7 and a long rest" };
  const text = `Qz7${["[REDAC", "TED]"].join("")}`;
  assert.equal(wireText(text, env), text);
});

test("CO-27c: a secret whose line break a console line made a space is still found", () => {
  const env = { [`DB_${PASSWORD.toUpperCase()}`]: "Qfirst1\nQsecond2" };
  const out = wireText(`${driverLine("got Qfirst1\nQsecond2")} then exit`, env);
  assert.equal(out, "got [REDACTED] then exit");
});

// A value of the kind a placeholder names, as docs/dynamic-worker-runtime.md
// defines it. The first draws are the edge cases.
const drawValue = (random, placeholder, draw) => {
  const [lower, upper, digits] = [
    "abcdefghijklmnopqrstuvwxyz",
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "0123456789",
  ];
  const given = placeholder.match(/^<(\d+) (capital )?letters and digits>$/);
  if (!given) assert.equal(placeholder, "<value>", "an example names an undefined kind");
  const capital = Boolean(given?.[2]);
  const letters = capital ? upper : lower + upper;
  const length = given ? Number(given[1]) : draw === 0 ? 8 : 8 + Math.floor(random() * 33);
  const from = (alphabet, count) =>
    Array.from({ length: count }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
  const any = () => from(letters + digits, length);
  const edges = [
    any,
    () => from(digits, 1) + from(letters + digits, length - 1),
    () => from(letters + digits, length - 1) + from(digits, 1),
    () => from(letters, length - 1) + from(digits, 1),
    () => from(digits, 1) + from(letters, length - 1),
    () => from(upper, length),
    () => from(capital ? upper : lower, length),
    () => from(digits, length),
    () => from(letters, length),
  ];
  return (edges[draw] ?? any)();
};

// Provider-key prefixes that are letters only. A drawn value starts with each,
// unless the document excludes it from the kind.
const KEY_PREFIXES =
  "AIza AKIA ASIA sk rk pk gw gsk xai ghp gho ghs ghr githubpat xoxb glpat dckr pypi npm hf eyJ".split(
    " ",
  );

// The draws that start with a prefix: at the length of an access key, in its
// alphabet, and at the longest length of the kind.
const prefixed = (random, placeholder, prefix, short) => {
  const given = placeholder.match(/^<(\d+) (capital )?letters and digits>$/);
  const length = given ? Number(given[1]) : short ? 20 : 40;
  const alphabet =
    short || given?.[2]
      ? "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
      : "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const start = given?.[2] ? prefix.toUpperCase() : prefix;
  const rest = Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]);
  return (start + rest.join("")).slice(0, length);
};

const holdsFor = {
  text: (redact) => (kind, text, values) => {
    const out = redact(text);
    if (kind === "clear") return out.includes(values.at(-1));
    return values.every((value) =>
      Array.from({ length: value.length - 3 }, (_, at) => value.slice(at, at + 4)).every(
        (piece) => !out.includes(piece),
      ),
    );
  },
  flag: (removed) => (kind, text) => removed(text) === (kind === "hidden"),
};

const namedVariable = (text) => [
  text.slice(0, text.indexOf("=")),
  text.slice(text.indexOf("=") + 1),
];

const environmentHolds = (kind, text) => {
  const [name, value] = namedVariable(text);
  const before = process.env[name];
  process.env[name] = value;
  try {
    const outputs = [
      driverLine(`got ${value}`),
      redactTraceValue(`got ${value}`, "", environmentSecrets()),
    ];
    return outputs.every((out) => out.includes(value) === (kind === "clear"));
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
};

test("CO-27c: the redaction examples hold for drawn values of the defined kind", async () => {
  const document = await readFile(
    fileURLToPath(new URL("../docs/dynamic-worker-runtime.md", import.meta.url)),
    "utf8",
  );
  const exception = /no value of either\s+starts with ([^.]*)\./.exec(document)?.[1] ?? "";
  const excluded = [...exception.matchAll(/`(\w+)`/g)].map((match) => match[1]);
  const container = {
    mounts: [],
    repoDigests: [],
    network: "none",
    networks: [],
    capDrop: ["ALL"],
    capAdd: [],
    securityOpt: ["no-new-privileges"],
    init: true,
    rootFilesystem: "read-only",
  };
  const stages = {
    consoleLine: holdsFor.text(driverLine),
    redactTraceValue: holdsFor.text(redactTraceValue),
    redactSecretValues: holdsFor.text(redactSecretValues),
    environmentSecrets: environmentHolds,
    scrubChildEnv: holdsFor.flag((text) => {
      const [name, value] = namedVariable(text);
      return !Object.hasOwn(scrubChildEnv({ [name]: value }), name);
    }),
    credentialsNone: holdsFor.flag(
      (text) => attestDockerWorker({ ...container, env: [text] }).credentialsNone === false,
    ),
  };
  const lists = document.matchAll(
    /^<!-- redaction-examples: (\S+) (hidden|clear) -->\n([\s\S]*?)^<!-- \/redaction-examples -->$/gm,
  );
  const random = randomFrom(2709);
  const failures = [];
  const ran = new Set();
  for (const [, id, kind, body] of lists) {
    const holds = stages[id];
    if (!holds) continue;
    ran.add(`${id} ${kind}`);
    for (const [, example] of body.matchAll(/^- `(.*)`$/gm)) {
      const draws = Array.from({ length: 200 }, (_, draw) => ({ draw }));
      for (const prefix of KEY_PREFIXES.filter((each) => !excluded.includes(each)))
        draws.push({ prefix, short: true }, { prefix, short: false });
      for (const { draw, prefix, short } of draws) {
        const values = [];
        const text = example.replace(/<[^<>]*>/g, (placeholder) => {
          const value = prefix
            ? prefixed(random, placeholder, prefix, short)
            : drawValue(random, placeholder, draw);
          values.push(
            excluded.some((start) => value.startsWith(start)) ? `q${value.slice(1)}` : value,
          );
          return values.at(-1);
        });
        assert.ok(values.length > 0, `${example} has no placeholder`);
        if (!holds(kind, text, values)) {
          failures.push(`${id} ${kind} ${example} ${prefix ?? `draw ${draw}`}`);
          break;
        }
      }
    }
  }
  assert.equal(ran.size, 12);
  assert.deepEqual(failures, []);
});

// Why the kind leaves these prefixes out: such a value is replaced where the
// other values of the kind are left.
test("CO-27c: a value shaped like a provider key is replaced in a clear example", () => {
  const body = "Q7ZK2WM9XV4RT6YB".repeat(3);
  for (const value of [
    `AIza${body.slice(0, 20)}`,
    `AKIA${body.slice(0, 16)}`,
    `ASIA${body.slice(0, 16)}`,
  ])
    for (const redact of [driverLine, redactTraceValue])
      assert.ok(!redact(`pwd=${value}`).includes(value), value);
});

// What a piece rule leaves: the middle of a secret after one marker, with no
// second marker behind it.
test("CO-27c: a piece beside one marker is replaced only at an end of the secret", () => {
  const env = { [`DB_${PASSWORD.toUpperCase()}`]: "Qfirst1Qsecond2Qthird3" };
  const marker = ["[REDAC", "TED]"].join("");
  assert.equal(wireText(`${marker}Qthird3 x`, env), `${marker}${marker} x`);
  assert.equal(wireText(`${marker}Qsecond2 x`, env), `${marker}Qsecond2 x`);
  // A middle piece that is all of the text on one side of the marker stays too.
  assert.equal(wireText(`${marker}Qsecond2`, env), `${marker}Qsecond2`);
  assert.equal(wireText(`Qsecond2${marker}`, env), `Qsecond2${marker}`);
  assert.equal(wireText(`${marker}Qsecond2${marker}`, env), `${marker}${marker}${marker}`);
});

test("CO-27c: the console line finds a secret that holds a line break", (t) => {
  const name = `DB_${PASSWORD.toUpperCase()}`;
  const before = process.env[name];
  process.env[name] = "Qfirst1\nQsecond2";
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
  assert.equal(driverLine("got Qfirst1\nQsecond2 then exit"), "got [REDACTED] then exit");
});

// Every `eyJ` of a run was a start that read to the run's end. The bound is far
// above the linear time, and far below what the quadratic pattern took.
test("CO-27c: a run dense in token starts stays linear", () => {
  const text = "eyJ-".repeat(100_000);
  for (const [sink, redact] of [
    ["trace", redactTraceValue],
    ["wire", (value) => wireText(value)],
    ["artifact", (value) => redactDecisionArtifact(value, { env: {} })],
  ]) {
    const start = performance.now();
    assert.equal(redact(text), text);
    const taken = performance.now() - start;
    assert.ok(taken < 5_000, `${sink}: ${Math.round(taken)} ms`);
  }
});

// Each backslash of a run was a start that read to the run's end. The fixed code
// takes a few milliseconds; the quadratic pattern took seconds.
test("CO-27c: a long run of backslashes stays linear in the console line", () => {
  const run = `${"\\".repeat(100_000)}x`;
  const escapedQuotes = '\\"'.repeat(50_000);
  for (const [sink, redact] of [
    ["redactLine", redactLine],
    ["consoleLine", driverLine],
  ]) {
    for (const text of [run, escapedQuotes]) {
      const start = performance.now();
      redact(text);
      const taken = performance.now() - start;
      assert.ok(taken < 1_500, `${sink}: ${Math.round(taken)} ms`);
    }
  }
  assert.equal(redactLine(run), run);
  assert.equal(redactLine(escapedQuotes), escapedQuotes);
});

// A backslash before a quote is an escape. Taken as the console's "value" of
// `authorization:`, its loss ended a later quoted value at that quote.
test("CO-27c: the console line keeps a backslash that escapes a quote", () => {
  const scheme = ["authori", "zation"].join("");
  const text = `${scheme}: \\"${FAKE}`;
  for (const first of [driverLine(text), redactTraceValue(text)]) {
    const out = driverLine(`${API_KEY}="${first}"}`);
    assert.ok(!out.includes(FAKE), `${first} ${out}`);
  }
});

// A header name given as an array item decides the next item. A stage that
// changed the name first, for a secret that is part of the word, let that item
// through.
test("CO-27c: a header name in an array still hides the item after it", (t) => {
  const header = ["authori", "zation"].join("");
  const name = `DB_${PASSWORD.toUpperCase()}`;
  t.after(() => delete process.env[name]);
  for (const given of [header, `Proxy-${header.toUpperCase()}`]) {
    for (const part of [given.slice(0, 4), given.slice(-6), given]) {
      process.env[name] = part;
      const value = { pair: [given, FAKE] };
      const record = createTraceEvent({
        runId: "run-ab",
        phaseId: "phase-ab",
        event: "x",
        data: value,
      }).data;
      // The record keeps the name as written.
      assert.equal(record.pair[0], given);
      const env = { [name]: part };
      for (const out of [
        redactDecisionState(value, { env }),
        redactDecisionState(record, { env }),
        redactDecisionState(record, { env: {} }),
        redactDecisionState(redactDecisionState(value, { env }), { env }),
      ])
        assert.ok(!JSON.stringify(out).includes(FAKE), `${part} ${JSON.stringify(out)}`);
    }
  }
});

test("CO-27c: redactLine leaves a backslash run that stands before a quote", () => {
  const value = ["Qv", "bnMkLpOiUy"].join("");
  assert.equal(redactLine(`token=\\"${value}`), `token=\\"${value}`);
  for (const quote of ['"', "'"]) {
    for (const run of ["\\", "\\\\", "\\\\\\"]) {
      const line = `token=${run}${quote}${value}`;
      assert.equal(redactLine(line), line, JSON.stringify(line));
    }
  }
  assert.equal(redactLine(`token=\\${value}`), "[redacted]");
});
