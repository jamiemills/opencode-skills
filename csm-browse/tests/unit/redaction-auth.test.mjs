// H-08: redacting captured evidence must remove the credential itself, not only
// the scheme word in front of it.
import test from "node:test";
import assert from "node:assert/strict";
import { redactTelemetry, redactUrl } from "../../lib/security.mjs";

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
    redactTelemetry(`Authorization: NTLM ${secret}\nAccept: text/html`).includes("text/html"),
    true,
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
