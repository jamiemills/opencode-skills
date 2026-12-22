// csm-build must verify a norms artifact the way csm-scan produces it (X-C-2).
import assert from "node:assert/strict";
import test from "node:test";

import { resolveBuildInputs } from "../csm-build/lib/state.mjs";
import { createNormsArtifact, NORMS_PRODUCER_DESCRIPTOR } from "../csm-scan/lib/scan/norms.mjs";
import { digest } from "../lib/schema-runtime/index.mjs";
import { normsFixture } from "./fixtures/json-migration/replay-fixtures.mjs";

const genuine = () =>
  createNormsArtifact({
    generated: "2026-12-22",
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
  });

const resolveNorms = async (norms) => (await resolveBuildInputs({ norms })).results.norms;

test("X-C-2: csm-build accepts a genuine csm-scan norms artifact", async () => {
  const result = await resolveNorms(genuine());
  assert.equal(result.status, "resolved", JSON.stringify(result.code));
});

test("X-C-2: csm-build refuses a tampered or differently hashed norms artifact", async () => {
  const tampered = { ...genuine(), crossObservations: [{ added: true }] };
  assert.equal((await resolveNorms(tampered)).code, "digest-mismatch");
  const { artifactDigest: _drop, ...body } = genuine();
  const keyRemoved = { ...body, artifactDigest: digest(body) };
  assert.equal((await resolveNorms(keyRemoved)).code, "digest-mismatch");
});

test("X-C-2: the replay fixture uses the producer's digest form", async () => {
  const value = normsFixture();
  assert.equal(value.artifactDigest, digest({ ...value, artifactDigest: null }));
});
