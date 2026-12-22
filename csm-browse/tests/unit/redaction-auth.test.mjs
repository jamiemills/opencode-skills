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
