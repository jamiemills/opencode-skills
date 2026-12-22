import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConsumerInput } from "../lib/consumer-adapters/index.mjs";
import { digest } from "../lib/schema-runtime/index.mjs";
import {
  NORMS_PRODUCER_DESCRIPTOR,
  createNormsArtifact,
  createNormsEnvelope,
} from "../csm-scan/lib/scan/norms.mjs";

async function normsEnvelope() {
  return createNormsEnvelope(
    createNormsArtifact({
      generated: "2026-01-01",
      repos: [
        {
          overview: { name: "r", path: "/r" },
          deep: NORMS_PRODUCER_DESCRIPTOR.dimensions.map(({ id }) => ({
            dimension: id,
            signal: "none",
            confidence: "low",
            coverage: 0,
            findings: {},
          })),
        },
      ],
    }),
  );
}

test("scan->review recomputes the norms payload digest (C-04)", async () => {
  const envelope = await normsEnvelope();
  assert.equal((await resolveConsumerInput("scan->review", envelope)).status, "resolved");

  const tampered = structuredClone(envelope);
  tampered.payload.global = { injected: "tampered after signing" };
  const result = await resolveConsumerInput("scan->review", tampered);
  assert.equal(result.status, "rejected");
  assert.equal(result.code, "digest-mismatch");

  // Re-declaring the new content's digest inside the payload is not enough:
  // the envelope still names the original artifact.
  const redeclared = structuredClone(tampered);
  const { artifactDigest: _old, ...body } = redeclared.payload;
  redeclared.payload.artifactDigest = digest(body);
  assert.equal((await resolveConsumerInput("scan->review", redeclared)).code, "digest-mismatch");
});

test("scan->review still accepts the digest form that omits the artifactDigest key (C-04)", async () => {
  const envelope = await normsEnvelope();
  const { artifactDigest: _ignored, ...rest } = envelope.payload;
  envelope.payload.artifactDigest = digest(rest);
  envelope.artifact.digest = envelope.payload.artifactDigest;
  assert.equal((await resolveConsumerInput("scan->review", envelope)).status, "resolved");
});
