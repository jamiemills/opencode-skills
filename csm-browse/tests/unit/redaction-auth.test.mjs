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

test("H-08 ordinary prose is left alone", () => {
  for (const line of ["Basic authentication is required", "the bearer presented nothing"]) {
    assert.equal(redactTelemetry(line), line);
  }
});
