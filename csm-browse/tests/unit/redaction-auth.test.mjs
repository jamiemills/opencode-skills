// H-08: redacting captured evidence must remove the credential itself, not only
// the scheme word in front of it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectorsHook } from "../../lib/collectors.mjs";
import {
  redactBefore,
  redactChain,
  redactTelemetry,
  redactUrl,
  shownByBoth,
  withoutUnsettled,
} from "../../lib/security.mjs";

// Assembled at run time so no credential-shaped literal is committed.
const secret = ["Zm9v", "YmFyMTIz", "NDU2"].join("");

const leaks = [
  `Authorization: Bearer ${secret}`,
  `sending header Authorization: Basic ${secret}==`,
  `authorization=token ${secret}`,
  `Proxy-Authorization: Digest username="u", response="${secret}"`,
  `request used Bearer ${secret} and failed`,
  `Cookie: theme=dark; sid=${secret}`,
  `https://h.invalid/f?X-Amz-Signature=${secret}&x=1`,
  `https://h.invalid/f?X-Goog-Signature=${secret}`,
];

test("H-08 credentials do not survive redaction", () => {
  for (const line of leaks) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked: ${out}`);
    assert.match(out, /REDACTED/);
  }
  assert.ok(!redactUrl(leaks[6]).includes(secret));
});

test("H-08 a console argument that is a bare credential is redacted", () => {
  for (const value of [`Bearer ${secret}`, "Bearer abcdefghijkl"]) {
    const out = redactTelemetry({ args: [{ type: "string", value }] });
    assert.equal(out.args[0].value, "Bearer [REDACTED]");
  }
});

// Any scheme, not just the well-known ones: the whole header value goes.
const anyScheme = [
  `Authorization: Negotiate ${secret}`,
  `Authorization: NTLM ${secret}`,
  `Authorization: DPoP ${secret}`,
  `Authorization: Custom ${secret}`,
  `Authorization: GoogleLogin auth=${secret}`,
  `Authorization: AWS4-HMAC-SHA256 Credential=${secret}/2026/x, SignedHeaders=host, Signature=${secret}`,
  `Authorization: Bearer "${secret}"`,
  `Proxy-Authorization: Custom '${secret}'`,
  `headers {Authorization: Custom ${secret}}`,
  `x {"authorization":"Custom ${secret}"} y`,
  `x {"authorization":"Custom \\"${secret}\\""} y`,
  `log body={\\"Authorization\\":\\"Custom ${secret}\\"}`,
  `curl -H 'Authorization: Negotiate ${secret}' http://h.invalid`,
  `curl -H 'Authorization: Token token="${secret}"' http://h.invalid`,
  `curl -H "Authorization: Digest username="u", response="${secret}"" http://h.invalid`,
  `curl -H "Authorization: Custom "${secret}"" http://h.invalid`,
  `{"authorization": "Custom abc== ${secret}`,
];

test("H-08 no Authorization scheme leaves its credential behind", () => {
  for (const line of anyScheme) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked: ${out}`);
    assert.match(out, /REDACTED/);
  }
});

test("H-08 a quoted Authorization value ends at its closing quote", () => {
  assert.equal(
    redactTelemetry(`curl -H 'Authorization: Negotiate ${secret}' http://h.invalid/p`),
    "curl -H 'Authorization: [REDACTED]' http://h.invalid/p",
  );
  assert.equal(
    redactTelemetry(`x {"authorization":"Custom ${secret}","accept":"text/html"} y`),
    'x {"authorization":"[REDACTED]","accept":"text/html"} y',
  );
  assert.equal(
    redactTelemetry(`sent Authorization: NTLM ${secret}\nAccept: text/html`).includes("text/html"),
    true,
  );
  // A line that begins "name:" parses as one URL and loses its line break, so a
  // second application reads the rest as part of the header value.
  assert.equal(
    redactTelemetry(`Authorization: NTLM ${secret}\nAccept: text/html`),
    "authorization:[REDACTED]",
  );
});

test("H-08 thousands of quoted headers on one line are redacted without recursion", () => {
  // Page console text reaches this unguarded in the daemon: a throw ends it.
  for (const unit of [
    `'authorization: Custom ${secret}' `,
    `{"authorization":"Custom ${secret}"},`,
    `x {\\"authorization\\":\\"Custom ${secret}\\"} `,
  ]) {
    const line = unit.repeat(20000);
    const out = redactTelemetry(`text ${line}`);
    assert.ok(!out.includes(secret), "leaked");
    assert.equal(out.match(/REDACTED/g).length, 20000);
  }
});

test("H-08 a line full of cookie: without a pair is scanned once", () => {
  const run = "cookie: ".repeat(40000);
  const started = performance.now();
  assert.match(redactTelemetry(`x ${run}`), /^x cookie:/);
  assert.ok(performance.now() - started < 5000, "quadratic rescan");
  for (const line of [
    `cookie: a cookie: sid=${secret}`,
    `cookie: xcookie: sid=${secret}`,
    `cookie: ${secret},set-cookie: =`,
    `cookie: a cookie:\nsid=${secret}`,
  ]) {
    assert.ok(!redactTelemetry(line).includes(secret));
  }
});

test("H-08 ordinary prose is left alone", () => {
  for (const line of ["Basic authentication is required", "the bearer presented nothing"]) {
    assert.equal(redactTelemetry(line), line);
  }
});

test("H-08 credential parameters in relative URLs are redacted", () => {
  for (const line of [
    `GET /b/f?X-Amz-Signature=${secret}`,
    `/b/f?X-Amz-Date=1&X-Amz-Signature=${secret}&x=1`,
    `/b/f?X-Goog-Signature=${secret}`,
    `/cb?sig=${secret}`,
    `/cb?code=${secret}&next=1`,
    `/cb?a=1&state=${secret}`,
    `href="/dl?key=${secret}"`,
    `/dl?a=1&amp;sig=${secret}`,
    `GET /x?mac=${secret} and /y?jwt=${secret}&sid=${secret}`,
  ]) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked: ${out}`);
  }
  for (const line of [
    "Exit code: 1",
    "key: value",
    "state = ready",
    "What? code: 1",
    "/list?keynote=1&codes=2",
    "R&D code: 7",
  ]) {
    assert.equal(redactTelemetry(line), line);
  }
});

const otherForms = [
  `Bearer:${secret}`,
  `sent Bearer:"${secret}" upstream`,
  `Bearer: ${secret}`,
  `[authorization]: Custom ${secret}`,
  `headers["Authorization"] = "Custom ${secret}"`,
  `req.headers['authorization']: ${secret}`,
  `'authorization', 'Negotiate ${secret}'`,
  `["Authorization", "Custom ${secret}"]`,
  `authorization Negotiate ${secret}`,
  `sending authorization Bearer ${secret} now`,
  `Authorization ${secret}`,
  `authorization Custom ${secret}`,
  `Authorization: "Hawk" ${secret}`,
  `Authorization: Custom\r\n ${secret}`,
  `Authorization: Custom abc\n\t${secret}\nAccept: text/html`,
  `  Authorization: Custom\n      ${secret}`,
  `Authorization:\n ${secret}`,
  `curl -H 'Authorization: Custom\n ${secret}' http://h.invalid`,
];

test("W23 further Authorization forms leave no credential behind", () => {
  for (const line of otherForms) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked from ${JSON.stringify(line)}: ${out}`);
    assert.match(out, /REDACTED/);
  }
});

test("W23 a line that is not a continuation survives", () => {
  // The leading "x " keeps the whole string from being parsed as a URL.
  assert.match(redactTelemetry(`x Authorization: C ${secret}\nAccept: a/b`), /\nAccept: a\/b$/);
  assert.match(
    redactTelemetry(`headers\n  Authorization: C ${secret}\n  Accept: a/b`),
    /\n {2}Accept: a\/b$/,
  );
  for (const line of [
    "authorization failed for user",
    "authorization token required",
    "the authorization server returned an error",
    "note Basic: authentication is required",
  ]) {
    assert.equal(redactTelemetry(line), line);
  }
});

test("W23 large inputs of the further forms are redacted in linear time", () => {
  const units = [
    `authorization Negotiate ${secret} `,
    `[authorization]: Custom ${secret} `,
    `'authorization', 'Negotiate ${secret}' `,
    `Authorization: "Hawk" ${secret} `,
    "authorization ",
    "x-authorization x-",
    "Bearer:",
    "authorization\\\\",
  ];
  const inputs = units.map((u) => u.repeat(Math.ceil(400000 / u.length)));
  inputs.push(
    `Authorization: Custom x${"\n ".repeat(100000)}y`,
    `Authorization: a\n`.repeat(20000),
    `Authorization: a\r`.repeat(20000),
    `authorization ${" ".repeat(300000)}x`,
    `authorization ${"a".repeat(300000)}`,
    `Authorization: a${`\n ${"b".repeat(20)}`.repeat(20000)}`,
  );
  const started = performance.now();
  for (const input of inputs) redactTelemetry(input);
  assert.ok(performance.now() - started < 10000, "rescanning");
});

test("FU-074 a credential after a credential word in prose is redacted", () => {
  for (const line of [
    `x got token ${secret}`,
    `x the password is ${secret} today`,
    `x the secret was ${secret}`,
    `x api key ${secret}`,
    `x X-Api-Key ${secret}`,
    `x access_token ${secret}`,
    `[Authorization] Custom ${secret}`,
    `x headers[authorization] ${secret}`,
  ]) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked: ${out}`);
    assert.match(out, /REDACTED/);
    assert.equal(redactTelemetry(out), out, "a second pass changes nothing");
  }
  for (const line of [
    "the token is expired",
    "Exit code: 1",
    "token count 12",
    "password is required for authentication_backends",
    "[Authorization] header is missing",
  ]) {
    assert.equal(redactTelemetry(line), line);
  }
});

test("FU-074 a 200 KB repeated input is redacted in linear time", () => {
  const units = [
    "token ",
    "password is ",
    `token ${"a".repeat(40)} `,
    "api key is was ",
    "[Authorization] ",
    "authorization] x ",
  ];
  const inputs = units.map((u) => u.repeat(Math.ceil(200000 / u.length)));
  inputs.push(`token${" ".repeat(200000)}x`, `token ${"a".repeat(200000)}`);
  inputs.push(`authorization]${" ".repeat(200000)}x`);
  for (const input of inputs) {
    const started = performance.now();
    redactTelemetry(input);
    assert.ok(performance.now() - started < 2000, `slow: ${input.slice(0, 40)}`);
  }
});

const amp = "\\u0026";

test("FU-077 escaped ampersands and quoted signature values are redacted", () => {
  for (const line of [
    `https://h.invalid/a?x=1${amp}sig=${secret}`,
    `//h.invalid/a?x=1${amp}sig=${secret}`,
    `x a${amp}token=${secret}`,
    `x a${amp.toUpperCase()}sig=${secret}${amp}b=1`,
    `x a${amp}token=${secret}${amp}b=1`,
    `https://h.invalid/a?token=1&x=1${amp}sig=${secret}`,
    `x sig='${secret}'`,
    `x sig="${secret}"`,
    `x signature: "${secret}"`,
    `Error: sig='${secret}'`,
    `?sig="${secret}"`,
    `x ?sig='${secret}'`,
    `x ?code="${secret}"`,
    `https://h.invalid/a?sig="${secret}"`,
    `x https://h.invalid/a?code='${secret}' y`,
    `x ?next="/cb?sig=${secret}"`,
    `x &a='/cb?code=${secret}'`,
  ]) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked from ${line}: ${out}`);
    assert.match(out, /REDACTED/);
    assert.ok(!redactTelemetry(out).includes(secret));
  }
  // The pair after a redacted value survives.
  assert.match(redactTelemetry(`x a${amp}token=${secret}${amp}b=1`), /b=1$/);
  for (const line of [
    `/list?keynote=1${amp}codes=2`,
    "/list?keynote=abc",
    "/list?codes='abc'",
    "Exit code: '1'",
    'state="ready"',
    "key='value'",
  ]) {
    assert.equal(redactTelemetry(line), line);
  }
});

test("CO-5 a harmless pair directly before a credential pair does not hide it", () => {
  for (const line of [
    `x Error: token=${secret}`,
    `x Error: status: token=${secret}`,
    `x one: two: three: password: ${secret}`,
    `x note=token=${secret}`,
    `x a=b=token=${secret}`,
    `x a:b:token=${secret}`,
    `x Error:\ntoken=${secret}`,
    `x Error:\r\n  api_key = ${secret}`,
    `x url: password: "${secret}"`,
    `x msg="token=${secret}"`,
    `x msg: 'secret: ${secret}'`,
    `x note: "see token=${secret}" end`,
    `x a: "b" c: session='${secret}'`,
  ]) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked from ${JSON.stringify(line)}: ${out}`);
    assert.match(out, /REDACTED/);
    assert.ok(!redactTelemetry(out).includes(secret));
  }
  assert.ok(!redactUrl(`https://h.invalid/p#a=b=token=${secret}`).includes(secret));
  for (const line of [
    "Error: status: failed",
    "note: exit code: 1",
    "a=b=c and level: info: state=ready",
    'msg="status: ok" next: done',
    '<input aria-label="Password:" type="text">',
    "see http://h.invalid:8080/a:b now",
  ]) {
    // "x " keeps a line that starts "Error:" from being parsed as a URL.
    assert.equal(redactTelemetry(`x ${line}`), `x ${line}`);
  }
});

function bestTime(input) {
  let best = Infinity;
  for (let run = 0; run < 3; run++) {
    const started = performance.now();
    redactTelemetry(input);
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

test("CO-5 the pair scan grows linearly with a repeated input", () => {
  const units = ["a:", "a=", "a: ", 'a="', "a: 'x ", "token:", 'x="token="', "a:b.", "w \n"];
  for (const unit of units) {
    const small = `x ${unit.repeat(Math.ceil(50000 / unit.length))}`;
    const large = `x ${unit.repeat(Math.ceil(400000 / unit.length))}`;
    // Eight times the input: about 8 when linear, about 64 when quadratic. The
    // constant keeps timer noise on very fast cases out of the ratio.
    const ratio = bestTime(large) / (bestTime(small) + 2);
    assert.ok(ratio < 24, `${JSON.stringify(unit)} grew ${ratio.toFixed(1)}x`);
  }
});

const tokenKey = ["to", "ken"].join("");
const passKey = ["pass", "word"].join("");
const M = "[REDACTED]";

test("CO-7 quoted keys and bracketed pairs inside other text are redacted", () => {
  for (const wrap of [
    (v) => `body: {"${tokenKey}": "${v}"}`,
    (v) => `resp {"data":{"access_${tokenKey}":"${v}","n":1}}`,
    (v) => `{'${passKey}': '${v}'}`,
    (v) => `x "${tokenKey}"=${v} done`,
    (v) => `x \\"${tokenKey}\\": \\"${v}\\" done`,
    (v) => `x {\\\\\\"${tokenKey}\\\\\\": \\\\\\"${v}\\\\\\"}`,
    (v) => `call(${tokenKey}=${v}) done`,
    (v) => `x a|${tokenKey}=${v}|b`,
    (v) => `x [${tokenKey}=${v}]`,
    (v) => `x {${tokenKey}: ${v}}`,
    (v) => `x (${passKey}="${v}") done`,
    (v) => `x "x-api-key": ${v}}`,
  ]) {
    const line = wrap(secret);
    assert.equal(redactTelemetry(line, "text"), wrap(M), line);
    assert.equal(redactTelemetry(wrap(M), "text"), wrap(M), "a second pass changes nothing");
  }
  // A quoted value ends at its closing quote, not at a quote escaped inside it.
  assert.equal(
    redactTelemetry(`x {"${passKey}": "a b\\"c ${secret}", "n": 1}`),
    `x {"${passKey}": "${M}", "n": 1}`,
  );
  // With no closing quote, nothing proves where the value ends.
  assert.equal(
    redactTelemetry(`x "${tokenKey}": "a ${secret}\nnext`),
    `x "${tokenKey}": "${M}\nnext`,
  );
  // An unquoted value holding a quote is removed whole.
  assert.ok(!redactTelemetry(`x (${passKey}=ab"${secret})`).includes(secret));
});

test("CO-7 ordinary quoted keys, calls and stack frames are left alone", () => {
  for (const line of [
    'x {"name": "x", "count": 3}',
    "x f(count=3) and a|b=c [state=ready] {code: 1}",
    "x at run (auth.js:12:5)",
    "x at [session-store.mjs:40]",
    'x input[type="password"] is "hidden"',
    `x "${tokenKey}": {"n": 1}`,
    `x "${tokenKey}": ""`,
  ]) {
    assert.equal(redactTelemetry(line), line);
  }
});

test("CO-7 the wrapped pair scan grows linearly with a repeated input", () => {
  const units = [
    "\\",
    '"',
    "'a",
    '"a":',
    `"${tokenKey}":`,
    `"${tokenKey}":"`,
    `\\"${tokenKey}\\": \\"x `,
    `(${tokenKey}=`,
    "(a=",
    "|a:",
    `{${tokenKey}: "`,
    `"${tokenKey}"=a"`,
    "%5Cu0026a%3D",
    "?sig='",
    "%20'",
  ];
  for (const unit of units) {
    const small = `x ${unit.repeat(Math.ceil(50000 / unit.length))}`;
    const large = `x ${unit.repeat(Math.ceil(400000 / unit.length))}`;
    const ratio = bestTime(large) / (bestTime(small) + 2);
    assert.ok(ratio < 24, `${JSON.stringify(unit)} grew ${ratio.toFixed(1)}x`);
  }
});

test("CO-7 the extra scans do not take away the word a later rule needs", () => {
  // The scheme word is all that marks the value after it. A URL cut at a space
  // is redacted before that rule runs.
  for (const prefix of ["#n=", "#a:b:", "#(x=1&n=", "#(", "#a|"]) {
    const line = `x https://h.invalid/p${prefix}${tokenKey}=Bearer ${secret}`;
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked from ${prefix}: ${out}`);
  }
  // The same for a quoted or escaped-ampersand rule of ours.
  for (const line of [
    `x sig='authorization='${secret}'`,
    `x sig='authorization: '${secret}'`,
    `x https://h.invalid/p?q=1${amp}${tokenKey}=Bearer ${secret}`,
    `x https://h.invalid/p?q=1${amp}code=Bearer ${secret}`,
    `x https://h.invalid/p#a${amp}${tokenKey}=Bearer ${secret}`,
    `x {"${tokenKey}":"[sig="${secret}"`,
  ]) {
    const out = redactTelemetry(line);
    assert.ok(!out.includes(secret), `leaked from ${line}: ${out}`);
  }
});

// The string rules run twice over the text as it arrived, as they are now and as
// they were before the T025 change, and the result keeps what both show.
const shortValue = ["Zq7", "fake", "value", "k9"].join("-");
const passWord = ["pass", "word"].join("");
const authWord = ["author", "ization"].join("");

function assertHidden(line, value = shortValue) {
  for (const input of [line, { message: line }, [line], { a: { b: [line] } }]) {
    const out = JSON.stringify(redactTelemetry(input));
    assert.ok(!out.includes(value), `leaked from ${JSON.stringify(line)}: ${out}`);
  }
}

test("CO-26 a URL password holding a credential name and a separator stays hidden", () => {
  for (const scheme of ["pwd", "db", "https"])
    assertHidden(`${scheme}://u:${shortValue}${tokenKey}: ${tokenKey}@h.invalid/x`);
});

test("CO-26 a pair value that runs over a line break in a URL stays hidden", () => {
  assertHidden(`pwd://u:(${tokenKey}=a@h.invalid/x#pass=b\n${shortValue}`);
});

// The old rules hid these and the chain as it is now does not: the order of the
// old rules let one of them change the text so that a later one matched.
test("CO-26 what the old order of the rules hid stays hidden", () => {
  const scheme = "Bearer abcdefg1";
  for (const line of [
    `headers[${authWord}] ${scheme} ${authWord}:\nCustom ${shortValue}`,
    `app:log [${authWord}] ${scheme} #access_${tokenKey}=x\n${shortValue}`,
    `log[${authWord}] ${scheme} Proxy-${authWord}:\nNegotiate ${shortValue}`,
    `db:x#${authWord}] ${scheme} ?${tokenKey}=x\n${shortValue}`,
    `x ${authWord}] digest abcdefgh12345678 ${passWord}="a\n${shortValue}"`,
  ])
    assertHidden(line);
});

test("CO-26 a value that is another name's value is not found by either set of rules", () => {
  for (const line of [
    `basic ${passWord}=${shortValue}`,
    `${tokenKey}: ${passWord}: ${shortValue}`,
    `${tokenKey}: {"${tokenKey}": "${shortValue}"}`,
    `${passWord}: ${tokenKey}: ${shortValue}`,
  ]) {
    const out = redactTelemetry(line);
    assert.ok(out.includes(shortValue), `now hidden, so move the SKILL.md example: ${line}`);
    assert.match(out, /REDACTED/);
  }
});

// Inputs and the outputs of the code before the T025 change, taken from that
// code. "<v>" stands for a value put in at run time.
const BEFORE_ROWS = [
  ["session=<v>", "session=[REDACTED]"],
  ["d:?cookie=<v>", "d:?cookie=%5BREDACTED%5D"],
  ["s://<v>@h", "s://:%5BREDACTED%5D@h"],
  ["b:#code:<v>", "b:#code:[REDACTED]"],
  ["[ws://[::]/?key", "[ws://[::]/?key=%5BREDACTED%5D"],
  ["ws://= d", "ws://=/%20d"],
  ['authorization:"\\" <v>', "authorization:[REDACTED]"],
  ['"authorization:= "', '"authorization:[REDACTED]'],
  ['authorization:""<v>', "authorization:[REDACTED]"],
  ['"AUTHORIZATION"=7"', '"AUTHORIZATION"=[REDACTED]'],
  ['authorization="Basic",', "authorization=[REDACTED],"],
  ["Bearer:abcdefghij:", "bearer:[REDACTED]:"],
  [
    'authorization: \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"Bearer\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\" <v>',
    "authorization:[REDACTED] <v>",
  ],
  ['authorization: "x=" <v>', "authorization:[REDACTED]"],
  ['x authorization: "Digest a=" <v>" y', "x authorization:[REDACTED]"],
  ["plain words with no credential", "plain words with no credential"],
  ["Exit code: 1", "Exit code: 1"],
  ["password=<v>", "password=[REDACTED]"],
  ["x token: <v> y", "x token:[REDACTED] y"],
  ["api_key = <v>;next=1", "api_key=[REDACTED];next=1"],
  ['x password="ab <v>" done', "x password=[REDACTED] done"],
  ["x password='ab <v>'", "x password=[REDACTED]"],
  ["a=1?token=<v>?more", "a=1?token=[REDACTED]?more"],
  ["&token=<v>&page=2", "&token=[REDACTED]&page=2"],
  ["#token=<v>", "#token=[REDACTED]"],
  ["x,secret=<v>,y", "x,secret=[REDACTED],y"],
  ["Error: token=<v>", "error: token=<v>"],
  ["token: password: <v>", "token:[REDACTED] <v>"],
  ["?code=<v>", "?code=[REDACTED]"],
  ["&sig=<v>&x=1", "&sig=[REDACTED]&x=1"],
  ["#state=<v>", "#state=[REDACTED]"],
  ["&amp;key=<v>", "&amp;key=[REDACTED]"],
  ["authorization: Custom <v>", "authorization:[REDACTED]"],
  ["Proxy-authorization=<v>", "Proxy-authorization=[REDACTED]"],
  ['x authorization: "ab <v>" y', "x authorization:[REDACTED] y"],
  ["'authorization: ab <v>' next", "'authorization: [REDACTED]' next"],
  ['authorization: "Bearer" <v>', "authorization:[REDACTED]"],
  ['["authorization", "ab <v>"', '["authorization", "[REDACTED]"'],
  ["authorization Bearer <v>", "authorization [REDACTED]"],
  ["authorization Token abcdefgh1234 <v>", "authorization [REDACTED]"],
  ["[authorization] Bearer abcdefg1 <v>", "[authorization] Bearer [REDACTED] <v>"],
  ["authorization:\n  ab\n    <v>\nnext: 1", "authorization:[REDACTED]next: 1"],
  ["cookie: a=1; b=<v>", "cookie:[REDACTED]"],
  ["set-cookie: sid=<v>; Path=/", "set-cookie:[REDACTED]"],
  ["cookie: nothing here <v>", "cookie:[REDACTED] here <v>"],
  ["x Bearer <v> y", "x Bearer [REDACTED] y"],
  ["x basic <v>", "x basic [REDACTED]"],
  ["Bearer:<v>", "bearer:[REDACTED]"],
  ["basic understanding of <v>", "basic understanding of <v>"],
  ["Bearer abcdefghijkl", "Bearer [REDACTED]"],
  ["basic password=<v>", "basic [REDACTED]<v>"],
  ['token: {"token": "<v>"}', 'token:[REDACTED] "<v>"}'],
  ["https://u:<v>@h.invalid/p", "https://:%5BREDACTED%5D@h.invalid/p"],
  ["see https://h.invalid/p?token=<v>&q=1 now", "see https://h.invalid/p?token=[REDACTED]&q=1 now"],
  ["https://h.invalid/p?state=<v>", "https://h.invalid/p?state=%5BREDACTED%5D"],
  ["https://h.invalid/p#sid=<v>&a=b", "https://h.invalid/p#sid=[REDACTED]&a=b"],
  ["wss://h.invalid/p?X-Amz-Signature=<v>", "wss://h.invalid/p?X-Amz-Signature=%5BREDACTED%5D"],
  ["ftp://u:<v>@h.invalid", "ftp://:%5BREDACTED%5D@h.invalid/"],
  ["pwd://u:<v>@h.invalid/x", "pwd://:%5BREDACTED%5D@h.invalid/x"],
  ["pwd://u:<v>token: token@h.invalid/x", "pwd://:%5BREDACTED%5D@h.invalid/x"],
  ["db://u:(token=a@h.invalid/x#pass=b\n<v>", "db://:%5BREDACTED%5D@h.invalid/x#pass=[REDACTED]"],
  ["jdbc:db://u:<v>@h.invalid/x", "jdbc:db://u:<v>@h.invalid/x"],
  ["?next=%2Fcb%3Ftoken%3D<v>", "?next=%2Fcb%3Ftoken%3D<v>"],
  ["token <v>", "token <v>"],
  ["password is <v>", "password is <v>"],
  ["(token=<v>)", "(token=<v>)"],
  ["x sig='<v>'", "x sig='<v>'"],
  [
    "log[authorization] Bearer abcdefg1 Proxy-authorization:\nNegotiate <v>",
    "log[authorization] Bearer [REDACTED] Proxy-authorization:[REDACTED]",
  ],
];

test("CO-26 the frozen copy of the old rules still behaves as they did", () => {
  const value = ["Qm7Kx2", "Vd9Rb4"].join("");
  assert.ok(BEFORE_ROWS.length >= 40);
  for (const [input, expected] of BEFORE_ROWS) {
    const given = input.replaceAll("<v>", value);
    assert.equal(redactBefore(given), expected.replaceAll("<v>", value), input);
    if (!expected.includes("<v>") && given.includes(value)) assertHidden(given, value);
  }
});

// A small seeded generator, so that a failure can be repeated.
function seeded(seed) {
  let state = seed;
  return (list) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return list[Math.floor((state / 4294967296) * list.length)];
  };
}

test("CO-26 property: each form stays hidden after text that names no credential", () => {
  const value = ["Qx7v", "Lm2k", "Rt9w", "Bn4s", "Hd6j"].join("");
  const forms = [
    `${tokenKey}=${value}`,
    `{"${passWord}": "${value}"}`,
    `(${tokenKey}=${value})`,
    `Bearer ${value}`,
    `${authWord}: ${value}`,
    `cookie: a=${value}`,
    `?code=${value}`,
    `${amp}code=${value}`,
    `sig="${value}"`,
    `${passWord} is ${value}`,
    `https://u:${value}@h.invalid/x`,
    `https://h.invalid/p?state=${value}`,
    `https://h.invalid/p#sid=${value}`,
  ];
  const leads = ["", "x ", "note: ", "Error: ", "a=b ", "[info] ", "line one\n"];
  const tails = ["", " ok", "; done", "\nnext"];
  const pick = seeded(0x26ab);
  for (let round = 0; round < 1500; round += 1) {
    const input = pick(leads) + pick(leads) + pick(forms) + pick(tails);
    const out = redactTelemetry(input);
    assert.ok(!out.includes(value), `leaked from ${JSON.stringify(input)}: ${out}`);
  }
});

// `unit` repeated up to `length` characters.
const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

// `name0=1&name1=1&` and so on, up to the length asked for.
function numbered(name, length) {
  let text = "";
  for (let at = 0; text.length < length; at += 1) text += `${name}${at}=1&`;
  return text;
}

test("CO-26 redaction time grows with the length of the text, not its square", () => {
  const halves = (unit, filler) => (n) => fill(unit, n / 2) + filler.repeat(n / 2);
  const shapes = {
    "names then backslashes": halves("(auth:", "\\"),
    "names then quotes": halves("|auth:", "'"),
    "name chain": (n) => fill(`${tokenKey}: ${passWord}: `, n),
    "open quotes": (n) => fill(`${tokenKey}="`, n),
    "scheme chain": (n) => fill("basic basic:Bearer abcdefgh1 ", n),
    "cookie chain": (n) => fill("cookie: a=b cookie: ", n),
    "header chain": (n) => fill(`${authWord}] Bearer abcdefg1 `, n),
    "one long URL": (n) => `https://u:p@h/x?${fill("sid=1&", n / 2)}#${fill("sid=1&", n / 2)}`,
    "one query name many times": (n) => `https://h/x?${fill("sid=1&", n)}`,
    "many query names": (n) => `https://h/x?${numbered(tokenKey, n)}`,
    "URLs in prose": (n) => fill(`pwd://u:a ${tokenKey}: ${tokenKey}@h/x `, n),
    blanks: (n) => `${tokenKey}${" ".repeat(n)}x`,
  };
  for (const [name, shape] of Object.entries(shapes)) {
    const times = [10000, 20000, 40000, 80000].map((n) => bestTime(shape(n)));
    for (let step = 1; step < times.length; step += 1) {
      // Twice the text takes about twice the time; its square would take four.
      assert.ok(
        times[step] < times[step - 1] * 3 + 10,
        `${name}: ${times.map((t) => t.toFixed(0)).join("/")} ms`,
      );
    }
  }
});

// The query of a URL is written in one pass over its pairs. Each expected value
// is what one `set` per credential name gave for the same input.
test("CO-26 a URL's credential parameters are marked in one pass over its query", () => {
  const R = "%5BREDACTED%5D";
  const myName = `my_${tokenKey}`;
  const examples = [
    // A name's first pair holds the marker and its later pairs are gone.
    ["https://h.invalid/x?sid=1&a=b&sid=2", `https://h.invalid/x?sid=${R}&a=b`],
    // Names are compared as written, so `sid` and `SID` keep one pair each.
    [
      "https://h.invalid/x?sid=1&SID=2&a=b&sid=3&SID=4",
      `https://h.invalid/x?sid=${R}&SID=${R}&a=b`,
    ],
    // The other pairs stay where they were, repeated or not.
    [
      `https://h.invalid/x?a=1&${tokenKey}=v1&b=2&${tokenKey}=v2&code=9&b=3`,
      `https://h.invalid/x?a=1&${tokenKey}=${R}&b=2&code=${R}&b=3`,
    ],
    [`https://h.invalid/x?${myName}=v1&a=b&${myName}=v2`, `https://h.invalid/x?${myName}=${R}&a=b`],
    // A query with no credential name is not written again; one with such a name is.
    ["https://h.invalid/x?a=b&&c", "https://h.invalid/x?a=b&&c"],
    ["https://h.invalid/x?a=b&&c&sid=1", `https://h.invalid/x?a=b&c=&sid=${R}`],
    ["x:a ?b=1", "x:a ?b=1"],
  ];
  for (const [input, expected] of examples) assert.equal(redactUrl(input), expected, input);
  // The URL is written through its query object, the way `set` wrote it.
  const viaSet = new URL("x:a ?sid=1");
  viaSet.searchParams.set("sid", M);
  assert.equal(redactUrl("x:a ?sid=1"), viaSet.toString());
});

// Each value here is read back from events.jsonl. The collectors redact a
// payload and then the whole entry again; fields they put in the entry itself,
// such as errorText, are redacted once.
const bearer = "Bearer abcdefg1";
const twiceLines = [
  `app:log [${authWord}] ${bearer}&${tokenKey}=x\n${shortValue}`,
  `b:${authWord}] ${bearer} x\n${authWord}:7\n${shortValue}`,
];

// Drives the real hook with a fake client; returns the lines of events.jsonl.
async function written(events) {
  const dir = await mkdtemp(join(realpathSync(tmpdir()), "csm-browse-redaction-"));
  try {
    const handlers = {};
    const client = {
      send: async () => ({}),
      on: (event, handle) => {
        handlers[event] = handle;
      },
    };
    const collectors = await collectorsHook(client, "s", dir);
    for (const [event, params] of events) handlers[event](params);
    await collectors.drain();
    return (await readFile(join(dir, "events.jsonl"), "utf8")).trim().split("\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const consoleText = (value) => [
  "Runtime.consoleAPICalled",
  { type: "log", args: [{ type: "string", value }] },
];
const thrown = (text, properties = []) => [
  "Runtime.exceptionThrown",
  { exceptionDetails: { text, exception: { description: text, preview: { properties } } } },
];
const logged = (text) => [
  "Log.entryAdded",
  { entry: { source: "javascript", level: "info", text } },
];

// Every kind of event that carries page text.
const eventsFor = (line) =>
  written([
    consoleText(line),
    thrown(line),
    logged(line),
    ["Network.requestWillBeSent", { requestId: "1", request: { url: line } }],
    ["Network.responseReceived", { requestId: "1", response: { url: line, status: 200 } }],
    ["Network.loadingFailed", { requestId: "1", errorText: line }],
  ]);

test("CO-26 no kind of collected event writes a value that the second call hid before", async () => {
  for (const line of twiceLines) {
    const events = await eventsFor(line);
    assert.equal(events.length, 6);
    for (const event of events) assert.ok(!event.includes(shortValue), `written: ${event}`);
  }
});

// A first application rewrites each name into one that holds a credential word
// (URL parsing drops the line break or tab), so a second one hides the value.
const namesThatStartToMark = [
  "Basic:p\nass9zz9",
  "e:ws://h/coo\tkie/..",
  `s:/&sig= ${tokenKey.slice(0, 3)}\n${tokenKey.slice(3)}`,
  `http://h/sig='${tokenKey.slice(0, 3)}\t${tokenKey.slice(3)}'`,
];

test("CO-26 a value is hidden when redaction turns the name beside it into a credential word", async () => {
  for (const name of namesThatStartToMark) {
    const properties = [{ name, type: "string", value: shortValue }];
    const events = await written([
      ["Runtime.consoleAPICalled", { type: "log", args: [{ preview: { properties } }] }],
      thrown("x", properties),
      logged(JSON.stringify({ properties })),
      consoleText(JSON.stringify(properties)),
    ]);
    assert.equal(events.length, 4);
    for (const event of events) assert.ok(!event.includes(shortValue), `written: ${event}`);
  }
});

// Quoted cookie pairs lose about one pair to each application.
const quotedCookies = (count) =>
  `sent, cookie: ${Array.from({ length: count }, (_, at) => `c${at}="Qz${at}Lm7Xv2Kd"`).join("; ")}`;

test("CO-26 what still changes on the last application is replaced, and only that", async () => {
  for (const count of [8, 9, 30]) {
    const text = quotedCookies(count);
    const [event] = await written([
      ["Runtime.consoleAPICalled", { type: "log", args: [{ value: text }, { value: "kept" }] }],
    ]);
    assert.ok(!event.includes("Lm7Xv2Kd"), `${count} pairs: ${event}`);
    const { type, payload } = JSON.parse(event);
    assert.equal(type, "console");
    assert.deepEqual(payload.args, [{ value: "[REDACTED]" }, { value: "kept" }]);
    // The value beside a name, and the second of a pair, still changing.
    assert.deepEqual(redactTelemetry({ name: text, value: shortValue }), {
      name: "[REDACTED]",
      value: "[REDACTED]",
    });
    assert.deepEqual(redactTelemetry([text, shortValue]), ["[REDACTED]", "[REDACTED]"]);
  }
  assert.equal(redactTelemetry(quotedCookies(7)), "sent, cookie:[REDACTED]");
});

test("CO-26 at the last application, nothing a changing name or header could hide stays", () => {
  // The last two applications, written by hand: the rules found so far that
  // run that long all keep a credential word in the name.
  const out = withoutUnsettled(
    { list: [{ name: "a b", value: 7, note: "n" }], pair: ["x y", "v"], same: "s" },
    { list: [{ name: "ab", value: 7, note: "n" }], pair: ["xy", "v"], same: "s" },
  );
  assert.deepEqual(out, {
    list: [{ name: "[REDACTED]", value: "[REDACTED]", note: "n" }],
    pair: ["[REDACTED]", "[REDACTED]"],
    same: "s",
  });
});

test("CO-26 each rule set is applied until its own result stops changing", () => {
  // Found by search: each needs the repeated application of one of the two sets.
  // One call hides what two calls of either set alone hide.
  const found = ["Qm7Kx2", "Vd9Rb4"].join("");
  for (const input of [`cookie:""= ${found}`, `cookie:${authWord}] ${bearer}'\n=${found}`]) {
    const out = redactTelemetry(input);
    assert.ok(!out.includes(found), `${JSON.stringify(input)}: ${out}`);
  }
});

// A text the two rule sets treat differently, so that their results are joined.
const quoted = ["Qm7Kx2", "Vd9Rb4"].join("");
const queried = ["Hn5Tq8", "Wz3Lc6"].join("");
const diverging = JSON.stringify(`x sig='${quoted}' (${tokenKey}=${queried}) done`);

test("CO-26 a JSON text nested past what calls can follow is still written", async () => {
  // What one level of nesting gives. A deeper text must give the same, level for level.
  const inner = redactTelemetry(`[${diverging}]`).slice(1, -1);
  assert.ok(inner.includes("done") && !inner.includes(quoted) && !inner.includes(queried));
  // 2,500 levels are fewer than JSON.stringify can write, so the text stays
  // readable. 20,000 are more than it writes on a default stack, and this text,
  // which the two rule sets treat differently, is then the marker alone.
  for (const depth of [2500, 20000]) {
    const text = "[".repeat(depth) + diverging + "]".repeat(depth);
    const expected = depth === 2500 ? "[".repeat(depth) + inner + "]".repeat(depth) : M;
    const events = await written([consoleText(text), logged(text)]);
    assert.equal(events.length, 2, `${depth}: an event was dropped`);
    for (const line of events)
      assert.ok(!line.includes(quoted) && !line.includes(queried), `${depth}: shown`);
    const [shown, entry] = events.map((line) => JSON.parse(line).payload);
    for (const out of [shown.args[0].value, entry.text, redactTelemetry(text)])
      assert.ok(out === expected, `${depth}: ${String(out).slice(0, 60)}`);
  }
});

test("CO-26 withoutUnsettled follows a value nested past what calls can follow", () => {
  // 50,000 levels are more than calls can follow on a default stack.
  const depth = 50000;
  const nested = (leaf) => {
    let value = [leaf];
    for (let at = 0; at < depth; at += 1) value = [value];
    return value;
  };
  let out = withoutUnsettled(nested("a"), nested("b"));
  for (let at = 0; at < depth; at += 1) out = out[0];
  assert.deepEqual(out, [M]);
});

// A limit on one size: comparing whole subtrees at every level takes seconds
// here, one descent some tens of milliseconds.
test("CO-26 joining nested JSON does not compare each level with all below it", () => {
  const depth = 1000;
  const text =
    "[".repeat(depth) + "[" + "1,".repeat(100 * depth) + diverging + "]" + "]".repeat(depth);
  const start = performance.now();
  const out = redactTelemetry(text);
  const taken = performance.now() - start;
  assert.ok(out.includes("1,1,1") && !out.includes(quoted), "joined as values");
  assert.ok(taken < 1000, `${taken.toFixed(0)} ms`);

  // The same for the last two applications, which differ only at the bottom.
  const nested = (leaf) => {
    let value = [...Array.from({ length: 100 * depth }, () => 1), leaf];
    for (let at = 0; at < depth; at += 1) value = [value];
    return value;
  };
  const [last, next] = [nested("a"), nested("b")];
  const before = performance.now();
  withoutUnsettled(last, next);
  const compared = performance.now() - before;
  assert.ok(compared < 1000, `${compared.toFixed(0)} ms`);
});

test("CO-26 settled JSON texts with different keys are the marker", () => {
  // Not JSON as it arrives; the two rule sets rewrite it into different keys.
  const text = `{"":" ${tokenKey}:"" ","sig=''":"${quoted}"}`;
  assert.equal(redactTelemetry(text), '"[REDACTED]"');
});

test("CO-26 property: two calls show nothing that two calls of either rule set hide", () => {
  const value = ["Qx7v", "Lm2k", "Rt9w"].join("");
  const fronts = ["", "app:log ", "b:", "pwd:", "x ", "cookie: ", "https://u:"];
  const heads = [
    `[${authWord}] ${bearer}`,
    `${authWord}] token abcdefgh1`,
    `${authWord}: x`,
    `${tokenKey}: y`,
    "note: z",
  ];
  const mids = ["", " ", "\n", "&", "?", "#", " x", ": ", "="];
  const names = [`${tokenKey}=x`, `${authWord}:7`, `#access_${tokenKey}=x`, "cookie:>", "a:b", ""];
  const pick = seeded(0x7c1);
  let judged = 0;
  for (let round = 0; round < 4000; round += 1) {
    const input =
      pick(fronts) +
      pick(heads) +
      pick(mids) +
      pick(names) +
      pick(mids) +
      pick(names) +
      pick(mids) +
      value;
    const hiddenByOne = [redactBefore, redactChain].some(
      (rules) => !rules(rules(input)).includes(value),
    );
    if (!hiddenByOne) continue;
    judged += 1;
    const out = redactTelemetry(redactTelemetry(input));
    assert.ok(!out.includes(value), `shown for ${JSON.stringify(input)}: ${out}`);
  }
  assert.ok(judged > 1000, `${judged}`);
});

test("CO-26 property: an unbroken stretch of the joined text is in both texts", () => {
  const marker = "[REDACTED]";
  const pieces = ["aa", "bb", "cc", "-", " ", ", ", ":", marker, "%5BREDACTED%5D", "\n"];
  const pick = seeded(0x10b);
  const lengths = [0, 1, 2, 3, 5, 8, 13, 21, 90];
  const text = () => Array.from({ length: pick(lengths) }, () => pick(pieces)).join("");
  for (let round = 0; round < 3000; round += 1) {
    const first = text();
    // Half the pairs are unrelated, half differ by one cut and one insertion.
    const at = pick([0, 1, 3, 7, 20]);
    const second =
      round % 2 ? text() : first.slice(0, at) + pick(pieces) + first.slice(at + pick([0, 2, 9]));
    for (const stretch of shownByBoth(first, second).split(marker)) {
      assert.ok(
        first.includes(stretch) && second.includes(stretch),
        JSON.stringify({ first, second, stretch }),
      );
    }
  }
});

test("CO-26 a URL redacted before it is written into a line leaves nothing the line hid", () => {
  // The daemon's connect line and the fetch error: redactUrl, then the line.
  const url = `ftp://u:${shortValue}@h.invalid;${tokenKey}=true trailing`;
  for (const [before, after] of [
    ["Connecting to ", "..."],
    ["CDP HTTP 401 from ", ""],
  ]) {
    const line = redactTelemetry(`${before}${redactUrl(url)}${after}`);
    assert.ok(!line.includes(shortValue), line);
  }
});

// What a rule set shows once its text has stopped changing.
function settled(rules, input) {
  let text = input;
  for (let next = rules(text); next !== text; next = rules(text)) text = next;
  return text;
}

// The definition sentence in SKILL.md names code; the names are read from the
// document, so an added or misspelt one fails.
test("CO-26 every name in the SKILL.md definition is declared in the code", () => {
  const document = readFileSync(new URL("../../SKILL.md", import.meta.url), "utf8");
  const source = readFileSync(new URL("../../lib/security.mjs", import.meta.url), "utf8");
  const paragraph = document.split("\n").find((line) => line.startsWith("The definition is "));
  const names = [...paragraph.matchAll(/`([^`]+)`/g)].map((found) => found[1]);
  const symbols = names.filter((name) => name !== "lib/security.mjs");
  assert.equal(symbols.length, names.length - 1, "lib/security.mjs is named once");
  assert.ok(symbols.includes("redactTelemetry"));
  for (const name of symbols) {
    assert.match(name, /^\w+$/);
    const declared = new RegExp(
      `^(?:export )?(?:async )?(?:function ${name}\\(|const ${name} =)`,
      "m",
    );
    assert.match(source, declared, `not declared in lib/security.mjs: ${name}`);
  }
});

// The examples in SKILL.md say what is hidden; each is run here, on many values
// of the kind its placeholder stands for.
const LOWER = [..."abcdefghijklmnopqrstuvwxyz"];
const UPPER = LOWER.map((letter) => letter.toUpperCase());
const DIGITS = [..."0123456789"];
const RUNS = 200;

// `digits` is any run of digits; the other kinds are any run of ASCII letters
// and digits with at least one of each. Every seventh draw takes one edge case.
function drawSecret(pick, count, kind, run) {
  const chars = (from, length) => Array.from({ length }, () => pick(from));
  if (kind === "digits") return chars(DIGITS, count).join("");
  const edge = run % 7;
  const letters = edge === 5 ? UPPER : edge === 6 ? LOWER : [...LOWER, ...UPPER];
  const any = [...letters, ...DIGITS];
  const value =
    edge === 3 ? chars(letters, count) : edge === 4 ? chars(DIGITS, count) : chars(any, count);
  const at = pick([...value.keys()]);
  if (edge === 1) value[0] = pick(DIGITS);
  if (edge === 2) value[count - 1] = pick(DIGITS);
  if (edge === 3) value[at] = pick(DIGITS);
  if (edge === 4) value[at] = pick(letters);
  // One of each, without moving what an edge case has placed.
  if (!value.some((char) => DIGITS.includes(char))) value[count >> 1] = pick(DIGITS);
  if (!value.some((char) => !DIGITS.includes(char))) value[count >> 2] = pick(letters);
  return value.join("");
}

const PLACEHOLDER_RE = /<(?:(value)|(\d+) (letters and digits|digits))>/g;

// A hidden secret leaves no six characters of itself in a row; a clear one is
// there whole.
function exampleHolds(item, side, planted) {
  const out = redactTelemetry(item.replace(PLACEHOLDER_RE, planted));
  if (side === "clear") return out.includes(planted);
  return Array.from({ length: planted.length - 5 }, (_, at) => planted.slice(at, at + 6)).every(
    (part) => !out.includes(part),
  );
}

test("CO-26 every redaction example in SKILL.md holds", () => {
  const document = readFileSync(new URL("../../SKILL.md", import.meta.url), "utf8");
  const lists = [
    ...document.matchAll(
      /<!-- redaction-examples: (\S+) (hidden|clear|lost|changed) -->([\s\S]*?)<!-- \/redaction-examples -->/g,
    ),
  ];
  assert.deepEqual(
    lists.map((list) => list[2]),
    ["hidden", "clear", "lost", "changed"],
  );
  const pick = seeded(0x5ec);
  const wrong = [];
  for (const [, id, side, body] of lists.slice(0, 2)) {
    assert.equal(id, "redactTelemetry");
    const items = [...body.matchAll(/^- (`+)(.+?)\1/gm)].map((item) => item[2]);
    assert.ok(items.length > 0, `no ${side} examples`);
    assert.equal(items.length, body.match(/^- /gm).length, `unread ${side} item`);
    for (const item of items) {
      const found = [...item.matchAll(PLACEHOLDER_RE)];
      assert.equal(found.length, 1, `one placeholder in ${item}`);
      const [, value, count, kind] = found[0];
      for (let run = 0; run < RUNS; run += 1) {
        const planted = drawSecret(pick, value ? 12 : Number(count), value ? "value" : kind, run);
        if (exampleHolds(item, side, planted)) continue;
        wrong.push(`${side}: ${item} with ${planted}`);
        break;
      }
    }
  }
  assert.deepEqual(wrong, []);

  // Text that both rule sets show, and the join replaces all the same.
  const [, , lost, changed] = lists;
  assert.equal(lost[1], "redactTelemetry");
  const losses = [...lost[3].matchAll(/^- `(.+?)` loses `(.+?)`/gm)];
  const replaced = [...lost[3].matchAll(/^- `(.+?)` is written as `(.+?)`$/gm)];
  assert.ok(losses.length > 0 && replaced.length > 0, "no lost examples");
  assert.equal(losses.length + replaced.length, lost[3].match(/^- /gm).length, "unread lost item");
  for (const [, input, out] of replaced) assert.equal(redactTelemetry(input), out, input);
  for (const [, input, text] of losses) {
    for (const rules of [redactBefore, redactChain])
      assert.ok(settled(rules, input).includes(text), `a rule set hides it: ${input}`);
    assert.ok(!redactTelemetry(input).includes(text), `lost example is wrong: ${input}`);
  }

  // Inputs that are written differently, with exactly what is written.
  assert.equal(changed[1], "redactTelemetry");
  const changes = [...changed[3].matchAll(/^- `(.+?)` is written as `(.+?)`$/gm)];
  assert.ok(changes.length > 0, "no changed examples");
  assert.equal(changes.length, changed[3].match(/^- /gm).length, "unread changed item");
  for (const [, input, expected] of changes) {
    assert.notEqual(input, expected);
    assert.equal(redactTelemetry(input), expected, input);
  }
});
