"use strict";

// The decision CLIs redact what they send (B-20a) and run through a symlinked
// checkout (X-C-1); the redactors cover the remaining secret shapes (X-Bb-3,
// W06, W01).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runDecisionCli } from "../csm-orchestrate/lib/decision-adapter/cli.mjs";
import { redactDecisionState } from "../csm-orchestrate/lib/decision-adapter/redaction.mjs";
import { redactTraceValue } from "../csm-orchestrate/lib/recovery.mjs";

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
    "Enter the password:\nthen wait",
  ])
    assert.equal(redactTraceValue(text), text);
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
