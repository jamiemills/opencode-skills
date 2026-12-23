"use strict";

// Redaction for decision state that is about to leave the process. It layers the
// trace redactor (broad key names) under the decision-artifact redactor (secret
// values inside strings, `Bearer` pairs, vendor key shapes, environment secret
// literals), so neither rule set is narrower on the wire than on disk.

import { redactTraceValue } from "../recovery.mjs";
import { redactDecisionArtifact, secretLiterals } from "./artifact.mjs";

export function redactDecisionState(state, { env = process.env } = {}) {
  if (state === null || state === undefined) return state;
  // Redact what would actually be serialized (toJSON applied). Throws on an
  // unserializable state so that the caller never sends it unredacted.
  const plain = JSON.parse(JSON.stringify(state));
  // The artifact redactor finds these by their exact text, so the trace
  // redactor must not leave part of one behind.
  return redactDecisionArtifact(redactTraceValue(plain, "", secretLiterals(env)), { env });
}
