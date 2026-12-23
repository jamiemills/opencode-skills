"use strict";

import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import * as taxonomy from "../../../lib/digest-taxonomy/index.mjs";
import { atomicWrite } from "../../../lib/durable-json/index.mjs";
import { digest } from "../../../lib/schema-runtime/index.mjs";

// B-17 (opt-in): a publisher for the verified sandbox, which produces no
// artifacts itself. A host passes it as `publishOutput` from an .mjs config and
// roots its artifact resolver at the same directory. The output is what the
// sandbox worker reported: publishing it records it, and does not verify it.
//
// orchestrate() accepts only an output the skill declares, so `outputName` must
// be one of its `csm-artifact/1` artifact outputs; the default is the
// csm-autoresearch ledger. A skill that declares another schema is refused.

// The child run id names the files, so it must not be able to leave the root.
const RUN_ID = /^run-([a-z0-9][a-z0-9-]{1,127})$/;

export function createSandboxOutputPublisher({ artifactRoot, outputName = "ledger" } = {}) {
  if (typeof artifactRoot !== "string" || !isAbsolute(artifactRoot))
    throw new TypeError("sandbox output publisher requires an absolute artifactRoot");
  if (typeof outputName !== "string" || outputName.length === 0)
    throw new TypeError("sandbox output publisher requires a non-empty outputName");
  // Exclusive: a file that is already there is never replaced.
  const create = (name, data) =>
    atomicWrite(join(artifactRoot, name), data, {
      root: artifactRoot,
      exclusive: true,
      quarantine: false,
    });

  return async function publishSandboxOutput({ request, output, signal } = {}) {
    const { childRunId, skill } = request ?? {};
    const id = typeof childRunId === "string" ? RUN_ID.exec(childRunId)?.[1] : undefined;
    if (!id) throw new TypeError("sandbox output publisher requires a valid childRunId");
    if (typeof skill !== "string" || skill.length === 0)
      throw new TypeError("sandbox output publisher requires the skill");
    if (output === null || output === undefined)
      throw new TypeError("sandbox output publisher has no output to publish");
    signal?.throwIfAborted();

    const outputFile = `sandbox-output-${childRunId}.json`;
    const outputBytes = Buffer.from(JSON.stringify(output));
    const sourceDigest = taxonomy.digestBytes(outputBytes);
    const path = `sandbox-artifact-${childRunId}.json`;
    const identity = {
      artifactId: `art-${id}`,
      kind: "artifact",
      owner: skill,
      runId: childRunId,
      createdAt: new Date().toISOString(),
      revision: 1,
    };
    const record = {
      schema: "csm-artifact/1",
      artifact: { ...identity, digest: digest(identity) },
      contentType: "application/json",
      location: path,
      lifecycleStatus: "active",
      sourceArtifactIds: [identity.artifactId],
      sourceRunId: childRunId,
      sourceDigest,
    };
    record.payloadDigest = taxonomy.payloadDigest(record);
    record.descriptorDigest = taxonomy.descriptorDigest(record);
    const bytes = Buffer.from(JSON.stringify(record));

    await create(outputFile, outputBytes);
    try {
      await create(path, bytes);
    } catch (error) {
      // Only the output written by this call is removed.
      await rm(join(artifactRoot, outputFile), { force: true });
      throw error;
    }
    return {
      outputArtifactRefs: [
        {
          name: outputName,
          kind: identity.kind,
          schema: record.schema,
          schemaRevision: 1,
          evidenceId: `ev-${id}`,
          artifactId: identity.artifactId,
          owner: skill,
          sourceOwner: skill,
          sourceRunId: childRunId,
          sourceDigest,
          sourceArtifactId: identity.artifactId,
          path,
          resolution: "host-published",
          digest: taxonomy.digestBytes(bytes),
        },
      ],
      evidence: [],
    };
  };
}
