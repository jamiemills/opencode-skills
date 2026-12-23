// Redaction and projection gaps in shared/privacy.mjs and token-families.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assertArtifactRedacted,
  projectSarif,
  projectSbom,
  redactArtifactValue,
} from "../lib/scan/shared/privacy.mjs";
import { SECRET_TOKEN_FAMILIES } from "../lib/scan/shared/token-families.mjs";
import { analyzeCommitStyle } from "../lib/scan/deep/git.mjs";
import { extractAssuranceArtifact } from "../lib/scan/deep/assurance/parsers.mjs";
import { assertFindingsPrivacy } from "../lib/scan/pipeline/run.mjs";

// Secret-shaped values are assembled at run time so none is committed.
const PW = `hunter2${"pass"}`;
const OPAQUE = "q7Zt".repeat(8);
const SLACK = [
  `${"xo"}xb-123456789012-1234567890123-${"AbCdEfGh".repeat(3)}`,
  `${"xo"}xb-1234567890-${"AbCdEfGh".repeat(3)}`,
];

test("F-02 ordinary Slack bot tokens are detected and redacted", () => {
  const family = SECRET_TOKEN_FAMILIES.find(({ name }) => name === "Slack Token");
  for (const token of SLACK) {
    assert.ok(family.re.test(token), "not detected");
    const out = redactArtifactValue(`post --with ${token} now`);
    assert.equal(out, "post --with [redacted] now");
  }
});

test("F-02 Authorization values and prefixed env keys are redacted inside scripts", () => {
  for (const [text, secret] of [
    [`curl -H 'Authorization: Bearer ${OPAQUE}' https://x.test`, OPAQUE],
    [`{"Authorization": "Bearer ${OPAQUE}"}`, OPAQUE],
    [`curl -H "Authorization: Basic ${"am9l".repeat(6)}="`, "am9lam9l"],
    [`MY_PASSWORD=${PW} node server.js`, PW],
    [`cd app && MY_PASSWORD=${PW} node server.js`, PW],
    ["MY_PASSWORD=correcthorsebattery node server.js", "correcthorse"],
    [`SERVICE_API_TOKEN="${OPAQUE}" npm start`, OPAQUE],
    [`run;DB_SECRET=${PW};echo done`, PW],
  ]) {
    const out = redactArtifactValue(text);
    assert.ok(!out.includes(secret), out);
    assert.doesNotThrow(() => assertArtifactRedacted(out));
  }
  for (const clean of [
    "MY_PASSWORD=$OTHER node server.js",
    "MAX_TOKENS=4096 node server.js",
    "Authorization: Bearer <token>",
    "Authorization: Basic authentication",
  ]) {
    assert.equal(redactArtifactValue(clean), clean);
  }
});

test("F-02 any literal Authorization value is redacted, whatever its shape", () => {
  const basic = Buffer.from(["user", "pass"].join(":")).toString("base64");
  for (const [scheme, secret] of [
    ["Bearer", `my${"secret"}${"token"}`],
    ["Bearer", `hunter${2}`],
    ["Basic", basic],
    ["token", "abc"],
    ["Bearer", "authenticationkey"],
    ["Bearer", `pa!ss${"word"}`],
  ]) {
    for (const text of [
      `curl -H 'Authorization: ${scheme} ${secret}' x`,
      `{"Authorization": "${scheme} ${secret}"}`,
      `curl -H 'Authorization: ${scheme} "${secret}"' x`,
    ]) {
      const out = redactArtifactValue(text);
      assert.ok(!out.includes(secret), out);
      assert.doesNotThrow(() => assertArtifactRedacted(out));
    }
  }
  for (const clean of [
    "Authorization: Bearer $TOKEN",
    "Authorization: Bearer ${TOKEN}",
    "Authorization: token ${{ secrets.GITHUB_TOKEN }}",
    "Authorization: Bearer $(cat token.txt)",
    'Authorization: Bearer "$TOKEN"',
    "Uses Authorization: Basic authentication.",
    "const h = { Authorization: 'Bearer ' + token };",
  ]) {
    assert.equal(redactArtifactValue(clean), clean);
  }
});

function listing(seed) {
  let text = "";
  for (let i = seed; text.length < 20_000; i += 1) {
    text += `src/module${i % 991}/file${i % 7919}.js\n`;
  }
  return text;
}

test("X-F-3 clean multi-line path text over 8192 characters is unchanged", () => {
  const wiped = [];
  for (let k = 0; k < 50; k += 1) {
    const text = listing(k * 977);
    if (redactArtifactValue(text) !== text) wiped.push(k);
  }
  assert.deepEqual(wiped, []);
});

test("X-F-3 a secret whose label and value straddle a segment is still redacted", () => {
  const filler = "a clean line of prose\n";
  for (const pad of [8150, 8170, 8180, 8190]) {
    const head = filler.repeat(Math.floor(pad / filler.length)) + "x".repeat(pad % filler.length);
    const text = `${head}\npassword:\n${OPAQUE}\n${filler.repeat(20)}`;
    assert.ok(!redactArtifactValue(text).includes(OPAQUE), `pad ${pad}`);
  }
});

const sbom = (name) => ({
  spdxVersion: "SPDX-2.3",
  packages: [{ SPDXID: "a", name, versionInfo: "20.1.0" }],
});
const sarif = (id) => ({
  version: "2.1.0",
  runs: [{ tool: { driver: { name: "ESLint", rules: [{ id }] } }, results: [{ ruleId: id }] }],
});

test("G2-05 scoped npm names are accepted as SPDX and CycloneDX package names", () => {
  assert.deepEqual(projectSbom(sbom("@types/node")).packageCoordinates, ["%40types/node@20.1.0"]);
  const cyclonedx = { bomFormat: "CycloneDX", components: [{ name: "@scope/pkg" }] };
  assert.deepEqual(projectSbom(cyclonedx).packageCoordinates, ["%40scope/pkg"]);
});

test("G2-05 scoped SARIF rule ids are accepted", () => {
  for (const id of ["@typescript-eslint/no-unused-vars", "@angular-eslint/template/no-any"]) {
    assert.deepEqual(projectSarif(sarif(id)).rules, [`%40${id.slice(1)}`]);
  }
});

test("G2-05 owner identities are still rejected", () => {
  for (const value of ["@octocat", "see @org/team", "@org/team lead", "@org/jane@corp.example"]) {
    assert.throws(() => projectSbom(sbom(value)), { name: "PrivacyError" }, value);
    assert.throws(() => projectSarif(sarif(value)), { name: "PrivacyError" }, value);
  }
  // A scoped name is only a name in a package-name or rule-id position.
  assert.throws(() => projectSbom({ components: [{ name: "a", version: "@org/team" }] }));
  assert.throws(() => projectSbom({ bomFormat: "@org/team", components: [] }));
});

test("X-G2a-3 a SARIF file with 3000 located results projects", () => {
  const result = {
    ruleId: "r",
    level: "error",
    message: { text: "m" },
    locations: [
      { physicalLocation: { artifactLocation: { uri: "a.js" }, region: { startLine: 1 } } },
    ],
  };
  const projection = projectSarif({
    version: "2.1.0",
    runs: [
      { tool: { driver: { name: "t" } }, results: Array.from({ length: 3000 }, () => result) },
    ],
  });
  assert.equal(projection.resultCount, 3000);
});

const SHAPES = [
  ["Slack App Token", `${"xa"}pp-1-A012-1234567890-${"a1b2c3d4".repeat(6)}`],
  ["OpenAI API Key", `${"sk-"}proj-${"a1B2".repeat(10)}`],
  ["Anthropic API Key", `${"sk-"}ant-api03-${"a1B2".repeat(10)}`],
  ["Google API Key", `${"AI"}za${"a1B2c".repeat(7)}`],
];

for (const [name, token] of SHAPES) {
  test(`X-F-2 ${name} is detected and redacted`, () => {
    const family = SECRET_TOKEN_FAMILIES.find((entry) => entry.name === name);
    assert.ok(family?.re.test(`key ${token}`), "not detected");
    for (const text of [`use ${token} now`, `dir_${token}`]) {
      const out = redactArtifactValue(text);
      assert.ok(!out.includes(token.slice(8)), out);
      assertArtifactRedacted(out);
    }
  });
}

test("X-F-2 command-line passwords are redacted", () => {
  for (const [text, expected] of [
    [`mysql -p${PW}`, "mysql -p[redacted]"],
    [`mysqldump -h db -u root -p${PW} app`, "mysqldump -h db -u root -p[redacted] app"],
    [
      `mysql -e "select 1; select 2" -p'my ${PW}' db`,
      `mysql -e "select 1; select 2" -p[redacted] db`,
    ],
    [`tool --password ${PW}`, "tool --password [redacted]"],
    ["tool --password correcthorse", "tool --password [redacted]"],
    ["tool --password correcthorse --user x", "tool --password [redacted] --user x"],
    [`tool --password "my ${PW}" -x`, "tool --password [redacted] -x"],
  ]) {
    const out = redactArtifactValue(text);
    assert.equal(out, expected);
    assertArtifactRedacted(out);
  }
  for (const text of [`tool --password=${PW}`, `tool --password="my ${PW}"`]) {
    const out = redactArtifactValue(text);
    assert.ok(!out.includes(PW) && !out.includes("my "), out);
  }
});

test("X-F-2 text that is not a password or key is unchanged", () => {
  for (const text of [
    "Pass the --password flag to set it",
    "--password",
    "tool --password --user x",
    "tool --password ${DB_PASS}",
    'tool --password "$DB_PASS"',
    "tool --password-stdin < file",
    "mysql -p",
    "mysql -p$DB_PASS app",
    "mysql -P 3306 -h db",
    "mysql -p app",
    "ssh -p 2222 host",
    "docker run -p8080:80 web",
    "mysql -h db && mkdir -p build/out",
    "mysql-client -pabc",
    "sk-learn sk-1234 task-ant-colony-simulation-with-many-agents",
    `risk-proj-${"a".repeat(30)}`,
  ]) {
    assert.equal(redactArtifactValue(text), text);
  }
});

// X-G2b-1: repeated prefixes must not make a match attempt per prefix.
const timed = (re, text) => {
  const start = performance.now();
  re.test(text);
  return performance.now() - start;
};

for (const [name, unit] of [
  ["JWT Token", "eyJ"],
  ["GitHub Token", "ghp_"],
  ["GitHub Token", "github_pat"],
  ["Generic Token", " "],
  ["Generic API Key", " "],
  ["Heroku API Key", " "],
  ["Docker Registry Password", " "],
  ["Slack App Token", "xapp-1-"],
  ["OpenAI API Key", "-sk-proj-"],
  ["Anthropic API Key", "-sk-ant-"],
  ["Google API Key", "-AIza"],
]) {
  test(`X-G2b-1 ${name} stays linear on repeated ${JSON.stringify(unit)}`, () => {
    const lead = {
      "Generic Token": "token",
      "Generic API Key": "api_key",
      "Heroku API Key": "heroku api key",
      "Docker Registry Password": "docker password",
    }[name];
    const { re } = SECRET_TOKEN_FAMILIES.find((entry) => entry.name === name);
    const text = (size) => (lead ?? "") + unit.repeat(Math.ceil(size / unit.length));
    const small = timed(re, text(40_000));
    const large = timed(re, text(80_000));
    // Quadratic growth is four times; the floor keeps timer noise out.
    assert.ok(large < Math.max(250, small * 3), `${small.toFixed(0)} -> ${large.toFixed(0)} ms`);
    assert.ok(timed(re, text(1024 * 1024)) < 2000);
  });
}

const familyRe = (name) => SECRET_TOKEN_FAMILIES.find((entry) => entry.name === name).re;

test("X-G2b-1 glued and prefixed JWT and GitHub tokens keep their full span", () => {
  const jwt = `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`;
  const gh = `${"gh"}p_${"x".repeat(36)}`;
  for (const [name, text, span] of [
    ["JWT Token", `prefix${jwt} end`, jwt],
    ["JWT Token", `eyJxx-${jwt}`, `eyJxx-${jwt}`],
    ["JWT Token", `a.${jwt}`, jwt],
    ["GitHub Token", `prefix${gh}`, gh],
    ["GitHub Token", `ghp_-${gh}`, gh],
    ["GitHub Token", `${"gh"}p_x: ${"y".repeat(40)}`, `${"gh"}p_x: ${"y".repeat(40)}`],
    ["GitHub Token", `ghs_ghp_old: ${"y".repeat(40)}`, `ghs_ghp_old: ${"y".repeat(40)}`],
  ]) {
    assert.equal(text.match(familyRe(name))?.[0], span, text);
  }
});

// Follow-up items: command-line forms and header/assignment forms.
const FAKE = `FAKEvalue${"1x"}`;
const WORD = `fake${"word"}`;

function assertGone(value, secret) {
  const out = redactArtifactValue(value);
  assert.ok(!JSON.stringify(out).includes(secret), `kept: ${JSON.stringify(out)}`);
  assert.doesNotThrow(() => assertArtifactRedacted(out), JSON.stringify(out));
  return out;
}

function assertKept(value) {
  assert.deepEqual(redactArtifactValue(value), value);
  assert.doesNotThrow(() => assertArtifactRedacted(value), JSON.stringify(value));
}

test("X-F-2 a value after a backslash-newline continuation is redacted", () => {
  for (const gap of [" \\\n  ", " \\\n", "\\\n  ", " \\\r\n\t", " \\\n \\\n ", "=\\\n"]) {
    for (const value of [FAKE, WORD]) {
      assertGone(`tool --password${gap}${value}`, value);
      assertGone(`tool --password${gap}${value} now`, value);
      assertGone(`tool --password${gap}'${value}' now`, value);
    }
  }
  assert.equal(
    redactArtifactValue(`tool --password \\\n  ${WORD} now`),
    "tool --password \\\n  [redacted] now",
  );
  for (const text of [
    "tool --password \\\n  --user x",
    "tool --password \\\n  $DB_PASS",
    'tool --password \\\n  "$DB_PASS"',
    "tool --password \\\n",
  ])
    assertKept(text);
});

test("X-F-2 a word closed by the surrounding quote or backtick is redacted", () => {
  for (const quote of ['"', "'", "`"]) {
    assertGone(`sh -c ${quote}tool --password ${WORD}${quote}`, WORD);
    assertGone(`run ${quote}tool --password ${WORD}${quote} to start`, WORD);
  }
  assert.equal(
    redactArtifactValue(`sh -c "tool --password ${WORD}"`),
    'sh -c "tool --password [redacted]"',
  );
  for (const text of [
    "Run `tool --password` first",
    "the --password user's choice",
    'tool --password "$DB_PASS"',
    'sh -c "tool --password $DB_PASS"',
  ])
    assertKept(text);
});

test("X-F-2 the element after '--password' in an array or list text is redacted", () => {
  for (const value of [FAKE, WORD, `my ${WORD}`, `-${FAKE}!`]) {
    const out = assertGone({ cmd: ["tool", "--password", value, "-v"] }, value);
    assert.deepEqual(out.cmd, ["tool", "--password", "[redacted]", "-v"]);
  }
  for (const text of [
    JSON.stringify(["tool", "--password", FAKE]),
    `["tool", "--password", "${WORD}"]`,
    `CMD ["tool",\n  "--password",\n  "${WORD}"\n]`,
    `run(['tool', '--password', '${WORD}'])`,
    JSON.stringify(JSON.stringify(["tool", "--password", FAKE])),
  ]) {
    assertGone(text, text.includes(FAKE) ? FAKE : WORD);
  }
  assert.equal(
    redactArtifactValue(`["tool", "--password", "${WORD}"]`),
    '["tool", "--password", "[redacted]"]',
  );
  for (const value of [
    ["--user", "--password", "--host"],
    ["--password", "-h"],
    ["--password", "$DB_PASS"],
    ["--password-stdin", "file"],
    ["--password"],
    ["--password", 7],
    '["--user", "--password", "--host"]',
    '["--password", "$DB_PASS"]',
    '["--password", password]',
  ])
    assertKept(value);
});

test("X-F-2 the verification pass rejects an unredacted array element", () => {
  assert.throws(() => assertArtifactRedacted({ cmd: ["tool", "--password", WORD] }), {
    code: "SENSITIVE_VALUE",
  });
  assert.throws(() => assertArtifactRedacted(`["--password", "${WORD}"]`), {
    code: "SENSITIVE_VALUE",
  });
});

test("X3-G205-2 more client commands, continuations and escaped quotes are redacted", () => {
  for (const client of [
    "mariadb-dump",
    "mysqlimport",
    "mariadb-admin",
    "mariadb-import",
    "mysqlcheck",
    "mariadb-check",
    "mysqlshow",
    "mysqlslap",
    "mysqlbinlog",
    "mysqlpump",
    "mysqlsh",
    "mariabackup",
    "mariadb-backup",
  ])
    assert.equal(redactArtifactValue(`${client} -p${FAKE} db`), `${client} -p[redacted] db`);
  for (const text of [
    `run: "mysql -p\\"${FAKE}\\" db"`,
    `run: "mysql -p\\"my ${FAKE}\\" db"`,
    `sh -c 'mysql -p\\'${FAKE}\\' db'`,
    `mysql -u root \\\n  -p${FAKE} db`,
    `mysql -u root \\\n-p${FAKE} db`,
    `mysql -u root \\\r\n  -h db \\\r\n  -p${FAKE} db`,
  ])
    assertGone(text, FAKE);
});

test("X3-G205-2 an attached port mapping is kept, its neighbours are not", () => {
  for (const text of [
    "docker run --name mysql -p3306:3306 img",
    "docker run --name mariadb -p3306:3306/tcp img",
    "docker run --name mysql -p3306:3306/udp",
    "docker run --name mysql -p 127.0.0.1:5432:5432 img",
    'sh -c "docker run --name mysql -p3306:3306"',
  ])
    assertKept(text);
  for (const value of ["3306", "3306:abc", "3306:3306x", "3306:3306/sctp", "1234567:1"])
    assert.equal(redactArtifactValue(`mysql -p${value} db`), "mysql -p[redacted] db");
  assert.equal(
    redactArtifactValue(`docker run --name mysql -p3306:3306 img mysql -p${FAKE}`),
    "docker run --name mysql -p3306:3306 img mysql -p[redacted]",
  );
});

test("FU-064 escaped, bracket, setter and ApiKey header forms are redacted", () => {
  for (const text of [
    `{\\"Authorization\\": \\"Bearer ${FAKE}\\"}`,
    `headers["Authorization"] = "Bearer ${FAKE}"`,
    `set("Authorization", "Bearer ${FAKE}")`,
    `Authorization: ApiKey ${FAKE}`,
    `headers.set('authorization', 'ApiKey ${FAKE}');`,
    `headers['Authorization']: \`Basic ${FAKE}\``,
  ])
    assertGone(text, FAKE);
  for (const text of [
    'set("Authorization", "Bearer " + token)',
    'headers["Authorization"] = `Bearer ${token}`',
    'headers["Authorization"] = "Bearer $TOKEN"',
    "Authorization: ApiKey <key>",
    "authorization, basic principles",
  ])
    assertKept(text);
});

test("FU-064 lower-case password names and MYSQL_PWD with a literal value are redacted", () => {
  for (const text of [
    `my_password=${FAKE}`,
    `MYSQL_PWD=${FAKE}`,
    `MY_PASSWORD=(${FAKE}`,
    `db_pwd=${FAKE}; run`,
    `app_secret="${FAKE}"`,
    `db_password = '${FAKE}'`,
    `MYSQL_PWD=${FAKE} mysql db`,
  ])
    assertGone(text, FAKE);
  for (const text of [
    "user_password=form.password",
    "user_password = form?.password;",
    "user_password=get_password()",
    "user_password=secrets['db']",
    "connect(user_password=password)",
    "user_password = password",
    "user_password=None",
    "if (user_password == stored_password) {}",
    "user_password=$DB_PASS",
    "user_password=${DB_PASS}",
    'user_password="${DB_PASS}"',
    "MYSQL_PWD=$DB_PASS",
    "MYSQL_PWD=${DB_PASS}",
    "MY_PASSWORD=($DB_PASS)",
    "MY_PASSWORD=(os.environ['X'])",
    "OLDPWD=here",
    "PWD=here",
  ])
    assertKept(text);
});

// Growth, not wall-clock: the same hostile input at two sizes, best of three.
// Fourfold input takes about fourfold time if linear and sixteenfold if
// quadratic. The floor keeps timer noise out; the ceiling only guards a hang.
function assertLinear(label, make, run) {
  const [small, large] = [50_000, 200_000].map((size) => {
    const input = make(size);
    let best = Infinity;
    for (let sample = 0; sample < 3; sample += 1) {
      const start = performance.now();
      run(input);
      best = Math.min(best, performance.now() - start);
      assert.ok(best < 30_000, `${label}: ${best.toFixed(0)} ms`);
    }
    return best;
  });
  assert.ok(
    large < Math.max(small, 20) * 8,
    `${label}: ${small.toFixed(0)} -> ${large.toFixed(0)} ms`,
  );
}

test("FU-064 redaction of each repeated prefix grows linearly", () => {
  for (const unit of [
    "Authorization: ApiKey ",
    'authorization"] = "',
    'authorization", "',
    'authorization\\": \\"',
    "my_password=",
    "a_",
    "_password",
    "MYSQL_PWD=(",
    "--password \\\n",
    '"--password", ',
    "mysql \\\n",
  ]) {
    // A longer line is redacted outright, so the line length grows with the
    // total: 2000 characters at 50,000 and 8000 at 200,000.
    const make = (size) => {
      const line = unit.repeat(Math.floor(size / 25 / unit.length));
      return `${line}\n`.repeat(25);
    };
    assertLinear(JSON.stringify(unit), make, redactArtifactValue);
  }
});

// FU-050: already fixed; this pins it.
test("FU-050 Env Secret Assignment stays linear on repeated key words", () => {
  const re = familyRe("Env Secret Assignment");
  for (const unit of ["TOKEN", "TOKEN=", "TOKEN= ", '"TOKEN=', "PASSWORD=aaaaaaaa("]) {
    const make = (size) => unit.repeat(Math.ceil(size / unit.length));
    assertLinear(JSON.stringify(unit), make, (text) => re.test(text));
  }
});

// R-V3-1: a command-line rule takes one word as the password. When that word is
// the label of another secret, the secret must not be left behind.
const LABELS = [
  "token: ",
  "password: ",
  "secret: ",
  "session: ",
  "api_key: ",
  "token = ",
  "password:\n  ",
  "token:\r\n",
  "token:\t",
  "Authorization: Bearer ",
];

test("R-V3-1 a labelled secret after a --password line continuation is redacted", () => {
  for (const option of ["--password \\\n  ", "--password=\\\n", "--password \\\r\n\t"]) {
    for (const label of LABELS) {
      for (const value of [FAKE, WORD]) {
        for (const text of [
          `tool ${option}${label}${value}`,
          `tool ${option}${label}${value} -v`,
        ]) {
          assertGone(text, value);
          assert.throws(() => assertArtifactRedacted(text), { code: "SENSITIVE_VALUE" });
        }
      }
    }
  }
  assert.equal(
    redactArtifactValue(`tool --password \\\n  token: ${FAKE} -v`),
    "tool --password \\\n  [redacted] [redacted] -v",
  );
});

test("R-V3-1 a label taken as an attached or quoted value does not expose its secret", () => {
  for (const text of [
    `mysqlsh -pAuthorization: Bearer ${FAKE}`,
    `mysql -u r \\\n  -pAuthorization: Bearer ${FAKE}`,
    `mysqlsh -p_token:'${FAKE}`,
    `mysqlsh -p--password ${FAKE}`,
    `Authorization: ApiKey MY_PASSWORD="${FAKE}"`,
    `--password x_token:\n  auth_token =${FAKE}`,
    `mysqlimport --password \\\n  secret: ${FAKE}, then run`,
  ]) {
    assertGone(text, FAKE);
    assert.throws(() => assertArtifactRedacted(text), { code: "SENSITIVE_VALUE" }, text);
  }
});

test("R-V3-1 tracing what was hidden stays linear on long hostile text", () => {
  for (const unit of [
    "--password \\\n token: ",
    "mysqlsh -pAuthorization: Bearer ",
    '"--password", "token:" ',
    'Authorization: ApiKey MY_PASSWORD="',
    "--password x1_token: ",
  ]) {
    // Lines of one length, so that only the number of lines grows.
    const line = `${unit.repeat(Math.floor(2000 / unit.length))}\n`;
    const make = (size) => line.repeat(Math.ceil(size / line.length));
    assertLinear(JSON.stringify(unit), make, redactArtifactValue);
  }
});

// R-V3-2: what SKILL.md says a lower-case password assignment leaves in clear.
const named = (value) => ["my_password", "db_pwd", "app_secret"].map((n) => `${n}=${value}`);

test("R-V3-2 the stated exceptions of a lower-case password assignment are kept", () => {
  for (const value of [
    "$OTHER",
    "get_password()",
    "form.password",
    "form?.password",
    "Vault::password",
    "cfg->password",
    "None",
    "null",
    "nil",
    "true",
    "false",
    "undefined",
    // Unquoted, with a comma, bracket or brace, or starting with `<`.
    `ab,${FAKE}`,
    `ab(${FAKE}`,
    `ab)${FAKE}`,
    `ab[${FAKE}`,
    `ab]${FAKE}`,
    `ab{${FAKE}`,
    `ab}${FAKE}`,
    `(${FAKE})`,
    `[${FAKE}]`,
    `{${FAKE}}`,
    `${FAKE}{1}`,
    `<${FAKE}`,
    `=${FAKE}`,
    `ab<${FAKE}`,
    `ab>${FAKE}`,
    // Quoted, starting with `$`, `<` or `{{`.
    `"$${FAKE}"`,
    `"<${FAKE}"`,
    `"{{${FAKE}"`,
    `'$${FAKE}'`,
    // No closing quote.
    `"${FAKE}`,
  ])
    for (const text of named(value)) assertKept(text);
  // An unquoted value ends at these; what follows stays.
  for (const end of [" ", ";", "&", "|", '"', "'", "`"]) {
    const out = redactArtifactValue(`my_password=ab${end}${FAKE}`);
    assert.equal(out, `my_password=[redacted]${end}${FAKE}`);
  }
  // Spaces around `=` need a quote; `:` is not an assignment here.
  for (const text of [
    `my_password = ${FAKE}`,
    `my_password= ${FAKE}`,
    `my_password: ${FAKE}`,
    `my_password := "${FAKE}"`,
  ])
    assertKept(text);
  // Upper-case `*_PWD` names.
  for (const value of [
    `$${FAKE}`,
    `<${FAKE}`,
    `{${FAKE}`,
    `[${FAKE}`,
    `($${FAKE})`,
    `("${FAKE}")`,
    `((${FAKE}))`,
    `(keys[${FAKE}])`,
    `(read(${FAKE}))`,
    `(env.${FAKE})`,
  ])
    assertKept(`A_PWD=${value}`);
  // The other examples SKILL.md gives: the value is still there afterwards.
  for (const text of [
    `my_password=\`${FAKE}\``,
    `my_password=get(${FAKE})`,
    `my_password=null.${FAKE}`,
    `my_password=ab ${FAKE}`,
    `A_PWD=\`${FAKE}\``,
    `A_PWD="${FAKE}`,
    `A_PWD=ab ${FAKE}`,
    `A_PWD=ab;${FAKE}`,
    `A_PWD=(b ${FAKE})`,
    `A_PWD=( ${FAKE})`,
    `A_PWD = "${FAKE}"`,
    `A_PWD: ${FAKE}`,
  ])
    assert.ok(redactArtifactValue(text).includes(FAKE), text);
});

test("R2-S1 the assignments SKILL.md says are redacted are redacted", () => {
  for (const text of [
    // After a label, whatever the value holds.
    `password: $${FAKE}`,
    `Api-Key =\n  <${FAKE}>`,
    `my-x_token=(${FAKE})`,
    // After a capital name.
    `DB_PASSWD=ab,${FAKE}`,
    `A_PWD='two ${FAKE}'`,
    `A_PWD=(${FAKE} b)`,
    // After a lower-case name.
    `my_password = "two ${FAKE}"`,
    `db_pwd='a\\'${FAKE}'`,
    `app_secret=ab$${FAKE}`,
    // A hyphen or other name character after the word: not the keyword.
    ...["None", "null", "nil", "true", "false", "undefined"].flatMap((word) => [
      `my_password=${word}-${FAKE}`,
      `my_password=${word}_${FAKE}`,
    ]),
  ])
    assertGone(text, FAKE);
  // A name that fits the label case too gets that case alone.
  for (const name of ["PASSWD", "API_TOKEN", "client_secret"])
    assert.equal(redactArtifactValue(`${name} = "two ${FAKE}"`), `[redacted] ${FAKE}"`);
});

test("R2-S2 retina image names and port-shaped -p values are kept as stated", () => {
  const at = "@";
  for (const extension of ["png", "jpg", "JPEG", "gif", "webp"]) {
    assertKept(`name${at}2x.${extension}`);
    assertKept(`name${at}2x.${extension}.`);
  }
  for (const tail of ["svg", "png.example.com", "png-a", "pngx"])
    assert.ok(!redactArtifactValue(`name${at}2x.${tail}`).includes(`name${at}`), tail);
  for (const text of ["mysql -p3306:3306", "mysql -p1234:5678", "mysql -p1:2/udp db"])
    assertKept(text);
  for (const value of ["123456:78", '"1234:5678"'])
    assert.equal(redactArtifactValue(`mysql -p${value}`), "mysql -p[redacted]");
});

// R-V3-3: the shapes SKILL.md lists as still written in clear.
test("R-V3-3 the listed credential shapes are still in clear", () => {
  const at = "@";
  for (const value of [
    ["mysql", `-p${FAKE}`],
    `["mysql","-p${FAKE}"]`,
    { "--password": FAKE },
    { password: FAKE },
    `{"password": "${FAKE}"}`,
    ...[
      "--passwd",
      "--pass",
      "--pwd",
      "--db-password",
      "--token",
      "--secret",
      "--api-key",
      "-password",
      "--PASSWORD",
    ].map((option) => `tool ${option} ${FAKE}`),
    `tool --pass=${FAKE}`,
    `tool --pwd=${FAKE}`,
    ...[
      "pwd",
      "pass",
      "DB_PASS",
      "dbPassword",
      "My_Password",
      "my_passwd",
      "my_api_key",
      "secret_key",
      "private_key",
      "aws_secret_access_key",
      "db_password_prod",
    ].map((name) => `${name}=${FAKE}`),
    `my_password: ${FAKE}`,
    // Only the first word after a label is hidden.
    `password => "${FAKE}"`,
    `password: str = "${FAKE}"`,
    `password: "horse ${FAKE}"`,
    `Authorization: AWS4 ${FAKE}`,
    `MY_PASSWORD = "${FAKE}"`,
    `MY_PASSWORD: ${FAKE}`,
    `Authorization: Digest ${FAKE}`,
    `Authorization: ${FAKE}`,
    `'Authorization' => 'Bearer ${FAKE}'`,
    `${FAKE}${at}localhost`,
    `${FAKE}${at}[192.0.2.1]`,
    `${FAKE}${at}ex\u00e4mple.com`,
    `${FAKE}%40example.com`,
    `mysqld -p${FAKE}`,
    `sshpass -p ${FAKE}`,
    `curl -u admin:${FAKE} x`,
    `redis-cli -a ${FAKE}`,
    `<password>${FAKE}</password>`,
    `Cookie: sid=${FAKE}`,
    `Bearer ${FAKE}`,
    `https://h/hooks/${FAKE}`,
    `passphrase=${FAKE}`,
    `credential=${FAKE}`,
    `openssl -passin pass:${FAKE}`,
  ]) {
    const out = redactArtifactValue(value);
    assert.ok(JSON.stringify(out).includes(FAKE), `hidden: ${JSON.stringify(value)}`);
  }
});

// CO-28: a `*_token` name and a URL are tried once in each run, with the output
// unchanged. The expected values are those of the code before that change.
test("CO-28 names and URLs late in a run are redacted as before", () => {
  const dashes = "-".repeat(5);
  // Lower case, so that only the gate pattern takes the header.
  const header = `${dashes}begin private key${dashes}`;
  for (const [input, expected] of [
    [`a-a-a-x_token=${FAKE}`, "[redacted]"],
    [`see a-b-x_token: ${FAKE} now`, "see [redacted] now"],
    [`1-a-b_token=${FAKE}`, "1-[redacted]"],
    // The header match ends inside a run, where a name may begin.
    [`${header}x-y_token=${FAKE}`, "[redacted][redacted]"],
    [`${header}_token=${FAKE}`, `[redacted]_token=${FAKE}`],
    [`a_token-a_token=${FAKE} b-b_token = ${FAKE}`, "[redacted] [redacted]"],
    ["a-a-token-a-a", "a-a-token-a-a"],
    [`http://http://h?q=${FAKE}`, "http://http://h"],
    [`a-http://h/p#${FAKE}`, "a-http://h/p"],
    [`https://h/https://i?q=${FAKE}`, "https://h/https://i"],
    // No word boundary before the first `http`, so the second one is tried.
    [`xhttp://http://h?q=${FAKE}`, "xhttp://http://h"],
    [`http://h?q=${FAKE} http://i#${FAKE}`, "http://h http://i"],
    [`HTTP://h/Http://i?${FAKE}`, "HTTP://h/Http://i"],
    [`http://h/(http://i)?q=${FAKE}`, `http://h/(http://i)?q=${FAKE}`],
    ["http://http://http://h", "http://http://http://h"],
  ])
    assert.equal(redactArtifactValue(input), expected, JSON.stringify(input));
});

// Four times the line length: about 4 times the time, up to about 8 where the
// longer lines no longer share a segment. Quadratic patterns gave about 30.
test("CO-28 redaction time grows in step with the line length", () => {
  // R4-S1: the last three end a value run of the lower-case assignment rule.
  for (const [unit, end] of [
    ["a-", ""],
    ["sk-", ""],
    ["token-", ""],
    ["http://", ""],
    ["a_pwd=", "{"],
    ["a_secret=", ","],
    ["_pwd=", "("],
  ]) {
    const measure = () => {
      const [small, large] = [2000, 8000].map((width) => {
        const line = `${unit.repeat(width).slice(0, width - 1 - end.length)}${end}\n`;
        const input = line.repeat(8);
        let best = Infinity;
        for (let sample = 0; sample < 3; sample += 1) {
          const start = performance.now();
          redactArtifactValue(input);
          best = Math.min(best, performance.now() - start);
        }
        return best;
      });
      return large / Math.max(small, 0.5);
    };
    let ratio = measure();
    if (ratio >= 16) ratio = measure();
    assert.ok(ratio < 16, `${unit}: x${ratio.toFixed(1)}`);
  }
});

// R4-S1: a value run that ends on a closing character is passed over once.
test("R4-S1 lower-case assignments around an unended value run are redacted as before", () => {
  for (const [input, expected] of [
    ["a_pwd=a_pwd=a_pwd={", "a_pwd=a_pwd=a_pwd={"],
    [`a_pwd=x{ a_pwd=${FAKE}`, "a_pwd=x{ a_pwd=[redacted]"],
    [`a_pwd={a_pwd=${FAKE}`, "a_pwd={a_pwd=[redacted]"],
    // The first name takes the second as its value; SKILL.md lists this.
    [`a_pwd=a_pwd="${FAKE}"`, `a_pwd=[redacted]"${FAKE}"`],
    [`a_pwd=a_pwd=${FAKE};b`, "a_pwd=[redacted];b"],
    [`a_pwd=a.b_pwd=${FAKE}`, "a_pwd=a.b_pwd=[redacted]"],
    [`a_pwd=a_pwd=${FAKE}{`, `a_pwd=a_pwd=${FAKE}{`],
  ])
    assert.equal(redactArtifactValue(input), expected, JSON.stringify(input));
});

// R4-S2: after a key header a name is tried again, as before CO-28. The name
// then takes `token:` as its value, so the word after it stays. This pins the
// output, not a safe result: SKILL.md lists the chained label as left in clear.
test("R4-S2 a token name straight after a lower-case key header is matched as before", () => {
  const dashes = "-".repeat(5);
  const header = `${dashes}begin private key${dashes}`;
  for (const gap of [" ", "\n"])
    assert.equal(
      redactArtifactValue(`${header}x_token=token:${gap}now`),
      `[redacted][redacted]${gap}now`,
    );
});

// R4-S3: every redaction example of SKILL.md, run through the function it is
// listed for.
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

const RUNNERS = {
  redactArtifactValue: (input) => redactArtifactValue(input),
  "redactArtifactValue.json": (input) => redactArtifactValue(JSON.parse(input)),
};

const PLACEHOLDER =
  /<(?:(value|word|address|newline|backtick)|(\d+) (letters and digits|capital letters and digits|digits))>/g;
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = UPPER.toLowerCase();
const DIGITS = "0123456789";
const LETTERS = UPPER + LOWER;
const ALPHABETS = {
  "letters and digits": LETTERS + DIGITS,
  "capital letters and digits": UPPER + DIGITS,
  digits: DIGITS,
};
const DRAWS = 200;

// A fixed seed, so that a failure repeats (mulberry32).
function seeded(seed) {
  let state = seed;
  return (bound) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % bound;
  };
}

const drawFrom = (random, alphabet, size) =>
  Array.from({ length: size }, () => alphabet[random(alphabet.length)]).join("");
const put = (text, at, char) => text.slice(0, at) + char + text.slice(at + 1);

// `<value>`: 12 letters and digits, a letter first, at least one digit. The
// first draws are the edge cases of that kind.
function secretValue(random, draw) {
  const digit = () => DIGITS[random(10)];
  const letters = (alphabet) => drawFrom(random, alphabet, 12);
  const edges = [
    () => put(letters(LETTERS), 1, digit()),
    () => put(letters(LETTERS), 11, digit()),
    () => put(letters(LETTERS), 1 + random(11), digit()),
    () => put(letters(UPPER), 1 + random(11), digit()),
    () => put(letters(LOWER), 1 + random(11), digit()),
    () => LETTERS[random(52)] + drawFrom(random, DIGITS, 11),
  ];
  if (draw < edges.length) return edges[draw]();
  const body = LETTERS[random(52)] + drawFrom(random, LETTERS + DIGITS, 11);
  return /\d/.test(body) ? body : put(body, 1 + random(11), digit());
}

// A counted kind has no rule beyond its alphabet and length. The first draws
// take one part of the alphabet only.
function countedValue(random, draw, kind, size) {
  const parts = {
    "letters and digits": [UPPER, LOWER, DIGITS, LETTERS],
    "capital letters and digits": [UPPER, DIGITS],
    digits: ["0", "9"],
  }[kind];
  return drawFrom(random, parts[draw] ?? ALPHABETS[kind], size);
}

// Built at run time, so that no secret-shaped literal is committed.
function expand(example, random, draw) {
  const values = [];
  const take = (value) => {
    values.push(value);
    return value;
  };
  const input = example.replace(PLACEHOLDER, (_, name, length, kind) => {
    if (name === "newline") return "\n";
    if (name === "backtick") return "`";
    if (name === "address")
      return [drawFrom(random, LOWER, 6), `${drawFrom(random, LOWER, 5)}.invalid`].join("@");
    if (name === "word") return take(drawFrom(random, [UPPER, LOWER][draw] ?? LETTERS, 12));
    if (name === "value") return take(secretValue(random, draw));
    return take(countedValue(random, draw, kind, Number(length)));
  });
  return { input, values };
}

function exampleLists(text) {
  const lists = [
    ...text.matchAll(
      /^<!-- redaction-examples: (\S+) (hidden|clear) -->\n([\s\S]*?)^<!-- \/redaction-examples -->$/gm,
    ),
  ];
  assert.equal(
    lists.length,
    text.split("<!-- redaction-examples").length - 1,
    "a redaction-examples marker is malformed",
  );
  assert.ok(lists.length > 0, "no example list");
  return lists.map(([, id, kind, body]) => {
    assert.ok(Object.hasOwn(RUNNERS, id), `unknown example id ${id}`);
    const examples = body
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const item = /^- `([^`]+)`/.exec(line);
        assert.ok(item, `${id} ${kind}: item without a backticked input: ${line}`);
        return item[1];
      });
    assert.ok(examples.length > 0, `${id} ${kind}: empty list`);
    return { id, kind, examples };
  });
}

// Hidden: no four characters in a row of a value remain. Clear: each is whole.
const holds = {
  hidden: (output, values) =>
    values.every((value) =>
      Array.from({ length: value.length - 3 }, (_, at) => value.slice(at, at + 4)).every(
        (run) => !output.includes(run),
      ),
    ),
  clear: (output, values) => values.every((value) => output.includes(value)),
};

// The first of the drawn values for which an example is not as listed.
function falseCase(id, kind, example) {
  const random = seeded(20261223);
  for (let draw = 0; draw < DRAWS; draw += 1) {
    const { input, values } = expand(example, random, draw);
    // An example without a secret would pass as hidden and as clear.
    if (values.length === 0) return { id, kind, example, values };
    if (!holds[kind](JSON.stringify(RUNNERS[id](input)), values))
      return { id, kind, example, values: values.map((value) => value.slice(0, 40)) };
  }
  return null;
}

function falseExamples(text) {
  return exampleLists(text).flatMap(({ id, kind, examples }) =>
    examples.map((example) => falseCase(id, kind, example)).filter(Boolean),
  );
}

// The symbols the sentence that names the code gives.
function undeclared(text) {
  const sentence = /^The definition is (.+)$/m.exec(text)?.[1];
  assert.ok(sentence, "no sentence names the code");
  const names = [...sentence.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)].map((match) => match[1]);
  assert.ok(names.length > 1, "the sentence names no symbols");
  const source = read("../lib/scan/shared/privacy.mjs");
  return names.filter(
    (name) =>
      !new RegExp(`^(?:export )?(?:const|function) ${name}\\b|^import \\{ ${name} \\}`, "m").test(
        source,
      ),
  );
}

const skill = () => read("../SKILL.md");

test("R5-S3 every redaction example in SKILL.md holds for 200 drawn values", () => {
  assert.deepEqual(falseExamples(skill()), []);
});

test("R5-S4 SKILL.md holds the three example lists", () => {
  assert.deepEqual(
    exampleLists(skill()).map(({ id, kind }) => `${id} ${kind}`),
    ["redactArtifactValue hidden", "redactArtifactValue clear", "redactArtifactValue.json hidden"],
  );
});

// The two sentences of the Privacy paragraph that give an input or name a
// message printed around the guard.
test("R5-S5 the password input SKILL.md names matches Generic Token", () => {
  const stated = /For instance, `([^`]+)` matches the `Generic Token` family/.exec(skill());
  assert.ok(stated, "SKILL.md no longer gives the input");
  const { re } = SECRET_TOKEN_FAMILIES.find(({ name }) => name === "Generic Token");
  const random = seeded(20261223);
  for (let draw = 0; draw < DRAWS; draw += 1) {
    const { input, values } = expand(stated[1], random, draw);
    assert.equal(values.length, 1);
    assert.ok(re.test(input), input);
  }
});

test("R5-S5 the CLI prints a missing repository path to stderr as typed", () => {
  const missing = `no-such-${"repository"}`;
  const cli = fileURLToPath(new URL("../scripts/scan.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "--repos", `/${missing}`], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes(`/${missing}`), result.stderr);
});

test("R4-S3 the symbols SKILL.md names are declared in privacy.mjs", () => {
  assert.deepEqual(undeclared(skill()), []);
});

// FU-069: the prose line SKILL.md quotes, with the output it states.
test("FU-069 the prose line SKILL.md quotes is written as it says", () => {
  const stated = /The prose line `([^`]+)`, for example, is written as `([^`]+)`/.exec(skill());
  assert.ok(stated, "SKILL.md no longer gives the prose example");
  assert.equal(stated[1], "see --password below");
  assert.equal(redactArtifactValue(stated[1]), stated[2]);
});

const oneExample = (kind, example) =>
  `<!-- redaction-examples: redactArtifactValue ${kind} -->\n\n- \`${example}\`\n\n<!-- /redaction-examples -->\n`;
test("R4-S3 a false example or an unknown symbol is noticed", () => {
  for (const [kind, example] of [
    ["hidden", "Bearer <value>"],
    ["clear", "password=<value>"],
    ["hidden", "password=hunter"],
  ])
    assert.deepEqual(
      falseExamples(oneExample(kind, example)).map((found) => found.example),
      [example],
    );
  assert.deepEqual(undeclared("The definition is `redactArtifactValue` and `NO_SPANS`."), [
    "NO_SPANS",
  ]);
  assert.deepEqual(undeclared("The definition is `redactArtifactValue` and `SEGMNT`."), ["SEGMNT"]);
  assert.deepEqual(undeclared("The definition is `redactArtifactValue` and `NO_SPANS2`."), [
    "NO_SPANS2",
  ]);
});

// R6: what the Privacy paragraph states, by the inputs it names.
const stated = (sentence) =>
  assert.ok(skill().includes(sentence), `SKILL.md no longer says: ${sentence}`);

test("R6-S1 analyzeCommitStyle returns what SKILL.md states for three logs", () => {
  const prefixed =
    "Conventional-style prefixes dominate: 1 of 1 commits (feat 1); task-identified prefixes 0";
  const plain = "No conventional-style or task-identified prefixes: 2 commits (plain 2)";
  stated(
    `For the log line \`1a2b3c4 feat: <word>\`, \`analyzeCommitStyle\` returns \`${prefixed}\``,
  );
  stated(`for two lines \`1a2b3c4 <word>\`, \`${plain}\`; for an empty log, \`unknown\``);
  const random = seeded(20261223);
  for (let draw = 0; draw < DRAWS; draw += 1) {
    const { input } = expand("1a2b3c4 feat: <word>", random, draw);
    assert.equal(analyzeCommitStyle([input]), prefixed, input);
    const lines = [0, 1].map(() => expand("1a2b3c4 <word>", random, draw).input);
    assert.equal(analyzeCommitStyle(lines), plain, lines.join());
  }
  assert.equal(analyzeCommitStyle([]), "unknown");
});

const LEGACY = [
  "structure",
  "stack",
  "config",
  "testing",
  "conventions",
  "git",
  "architecture",
  "documentation",
  "security",
  "operations",
];
const ENFORCED = [
  "api",
  "data",
  "deployment",
  "maintainability",
  "governance",
  "assurance",
  "practices",
];
const gate = (dimension, text, extra = {}) =>
  assertFindingsPrivacy({
    repos: [{ deep: [{ dimension, findings: { note: text } }], ...extra }],
    global: null,
  });

test("R6-S3 assertFindingsPrivacy rejects what SKILL.md says and no more for these inputs", () => {
  stated("a legacy finding `password=<value>` passes it");
  stated("not a repository's `overview` or `crossObservations`");
  const random = seeded(20261223);
  for (let draw = 0; draw < DRAWS; draw += 1) {
    const { input } = expand("password=<value>", random, draw);
    for (const dimension of LEGACY) assert.doesNotThrow(() => gate(dimension, input), input);
  }
  const path = ["", "home", "someone"].join("/");
  const secret = expand("password=<value>", random, DRAWS).input;
  for (const dimension of LEGACY) assert.throws(() => gate(dimension, path), /legacy scanner/);
  for (const dimension of ENFORCED) assert.throws(() => gate(dimension, secret), /prohibited/);
  assert.doesNotThrow(() =>
    gate("git", "clean", {
      overview: { name: path },
      crossObservations: [{ description: `${secret} ${path}` }],
    }),
  );
  assert.throws(() => assertFindingsPrivacy({ repos: [], global: { note: secret } }), /global/);
});

const sarifOf = (name, ruleId) => ({
  version: "2.1.0",
  runs: [{ tool: { driver: { name } }, results: [{ ruleId }] }],
});
const sbomOf = (component) => ({
  bomFormat: "CycloneDX",
  specVersion: "1.6",
  components: [component],
});
const extract = (path, value) =>
  extractAssuranceArtifact({ path, value, format: "json", text: JSON.stringify(value) });

test("R6-S3 the four inputs SKILL.md names give PROJECTION_FAILED and no record", () => {
  stated(
    "for a document with the tool name `two words`, the rule id `two words`, the component name `two words` or the license expression `MIT OR Apache-2.0`",
  );
  for (const [path, value] of [
    ["result.sarif", sarifOf("two words", "RULE-1")],
    ["result.sarif", sarifOf("safe-tool", "two words")],
    ["bom.cdx.json", sbomOf({ name: "two words" })],
    ["bom.cdx.json", sbomOf({ name: "pkg", licenses: [{ expression: "MIT OR Apache-2.0" }] })],
  ]) {
    const result = extract(path, value);
    assert.deepEqual(result.records, [], JSON.stringify(value));
    assert.deepEqual(
      result.diagnostics.map(({ reason }) => reason),
      ["PROJECTION_FAILED"],
    );
  }
  // The same documents without the named value give a record.
  assert.ok(extract("result.sarif", sarifOf("safe-tool", "RULE-1")).records.length > 0);
  assert.ok(extract("bom.cdx.json", sbomOf({ name: "pkg" })).records.length > 0);
});

test("R6-S2 the CLI bullet and the usage text point to the redaction section", () => {
  const section = "What span redaction hides, and what it does not";
  assert.ok(skill().includes(`\n### ${section}\n`), "the section is gone");
  const bullet = skill()
    .split("\n")
    .find((line) => line.startsWith("- **Privacy** "));
  assert.ok(bullet.includes(`[${section}](#`), bullet);
  const cli = fileURLToPath(new URL("../scripts/scan.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" }).stdout;
  assert.ok(help.replaceAll("\n", " ").includes(`see SKILL.md, section "${section}"`), help);
  for (const text of [bullet, help]) assert.ok(text.includes("can miss a value"), text);
});

// A clear example asks only that the value stays readable. These name a path on
// the host, so the whole input has to come back as it was.
test("R6-A the clear examples that hold a host path are written as they are", () => {
  const paths = exampleLists(skill())
    .filter(({ kind }) => kind === "clear")
    .flatMap(({ examples }) => examples)
    .filter((example) => /(?:\/(?:home|Users|share|server)\/|\\Users\\)<word>/.test(example));
  assert.equal(paths.length, 36);
  const random = seeded(20261223);
  for (const example of paths)
    for (let draw = 0; draw < DRAWS; draw += 1) {
      const { input } = expand(example, random, draw);
      assert.equal(redactArtifactValue(input), input, example);
    }
});
