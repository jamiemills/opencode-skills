# Dynamic Worker Runtime

The bounded worker runtime lets skills declare a decomposition and worker
policy; the orchestrator may accept a model-proposed worker set after runtime
validation and compile it into ordinary `csm-orchestrate-phase/2` route nodes.
All acceptance authority (cursor, child attempts, dispatch intents/fencing,
terminal receipt, evidence and review gates) stays with csm-orchestrate.

## Entry points

- `csm-orchestrate` remains the single coordination entry point.
- `scripts/run-worker.mjs` is a **thin, child-side** worker entry. It runs
  exactly one invocation and returns a raw child result; it compiles no phases,
  owns no cursor/receipt/gate, and accepts no work. It is env-gated by
  `CSM_AGENT_SESSION_EXEC=1` and fail-closed when disabled or without a handler.
- `scripts/lib/agent-session-executor.mjs` remains the out-of-process executor
  for csm-build-owned skills. A complete, valid child output is accepted even
  when the agent CLI then exits non-zero, because the output file is the
  contract.
- `scripts/run-orchestrator.mjs --verified-sandbox <config.json|config.mjs>`
  wires the tier-2 runtime from the driver (N1): the loaded config is passed
  through to `orchestrate()`'s `verifiedSandboxRuntime`, so a verified-sandbox
  node dispatches through the live provider/broker/listener without the API
  caller hand-supplying per-request plumbing. A `.json` path is a plain config;
  a `.mjs` path default-exports the config so function fields (`provider`,
  `forward`, `sandboxExecutor`, `publishOutput`) can be supplied. An enabled
  config that cannot be constructed resolves fail-closed (never a silent
  unmediated sandbox). Failure messages that the driver prints to stderr, and
  its crash line, pass through `redactTraceValue` and then `redactSecretValues`
  (`csm-orchestrate/lib/telemetry.mjs`). Text that the run loop records or
  returns passes through the same two.

  `redactTraceValue` (`csm-orchestrate/lib/recovery.mjs`) looks, inside a
  string, for these: tokens known by shape (for example `Bearer ...`, `sk-...`,
  GitHub and npm tokens, AWS key ids, JWTs and private key blocks); a URL
  password after a user name; the value after `Basic` in an `authorization`
  header; the value after a `password` or `passphrase` name with `=` or `:`,
  including an unquoted password or api_key value written after a colon; after
  `pass=`; and the value that follows a `--token`, `--password`, `--secret` or
  `--api-key` flag.

  `redactSecretValues` looks for a few shapes with no name (`Bearer`, `sk-...`,
  AWS key ids and private key blocks) and for an unquoted value after `=` or `:`
  when the name is the whole word `token`, `secret`, `password`, `passwd`,
  `api_key`, `apikey`, `authorization` or `credential`. It replaces the name and
  the value with `[redacted]`, taking the value up to the first space, comma,
  semicolon or quote.

  Everything else is printed. For example, the driver's line prints `V` in
  `access_token=V`, `GITHUB_TOKEN=V`, `client_secret: V`,
  `AWS_SECRET_ACCESS_KEY=V`, `private_key=V`, `credentials=V`, `auth: V`,
  `pwd=V`, `pass: V`, `cookie: V`, `session=V`, `jwt: V`, `token="V"`,
  `{"token":"V"}`, the second word of `secret: ab V`, a URL token with no colon
  (`https://<token>@host`) that has no known shape, and a URL password that
  contains `/`.

  `redactTraceValue` on its own, as other callers may use it, hides less, since
  the second redactor does not run. Inside a string it keeps, for example:
  `token=`, `token:`, `secret=` and `"token":` (the token and secret names are
  read after a `--` flag, not as assignments, though a token of a known shape
  such as `Bearer ...` is still hidden); a bare `pass:` and `pwd=`; in the
  name-and-value forms, what lies past the first 4,096 characters of a value,
  what follows the first space, `;`, `&`, quote or backslash of an unquoted
  value, and a value with more than 8 spaces before it; run-together names such
  as `dbpass=`, and `passcode`, `password_1` and `passwords`; a URL password
  when the user name is empty or when the password contains `/` or is over 512
  characters, and the part of a password after an `@`; and a URL token with no
  colon (`https://<token>@host`) unless it has a known token shape. A value under
  a credential-named object key is hidden whole.

- **Publishing a sandbox result.** `publishOutput({ request, output, signal })`
  returns `{ outputArtifactRefs, evidence }` (both arrays). There is no default
  publisher, and a `.json` config cannot supply one, so without it a sandbox run
  ends `no-artifacts`. It runs only for a `completed` sandbox result, after the
  drift, drop-capture and trust gates. `orchestrate()` validates the returned
  refs; refs claimed by the worker are not forwarded. Its `signal` covers the
  run's abort signal and `publishTimeoutMs` (default 60000), and the call is
  raced against both. A publisher that throws, returns a malformed value, is
  aborted or exceeds the bound gives status `failed` with
  `sandbox-publication-failed`, and the worker container is stopped. A
  `publishOutput` that is null or absent means no publisher; any other value
  that is not a function is refused with `verified-sandbox-config`. An `.mjs`
  config can pass `createSandboxOutputPublisher({ artifactRoot })` from
  `csm-orchestrate/lib/sandbox-output-publisher.mjs` as `publishOutput`; it
  writes the output and a host-published `csm-artifact/1` record of it under
  `artifactRoot` and never overwrites either. `artifactRoot` must be absolute,
  and the run's artifact resolver must be rooted there. The optional
  `outputName` (default `ledger`) must be a `csm-artifact/1` artifact output
  that the skill declares; a skill that declares another schema is refused. The
  record holds what the sandbox worker reported: publishing does not verify it.

### Thin child entry packaging requirement (T005)

`scripts/run-worker.mjs` is a **dev-checkout** path and is **not part of the
packaged payload**. The npm payload is generated by `scripts/pack-bootstrap.mjs`,
which maps only skill payload files under `bootstrap/package/payload/**`; it
ships no `scripts/` tree, so a packaged install cannot run the thin child entry.
Running the thin worker therefore requires the dev checkout — invoke
`CSM_AGENT_SESSION_EXEC=1 node scripts/run-worker.mjs --invocation <file>
--handler <module>` — or a caller-supplied `workerScript` passed to
`createThinWorkerAdapter` / `resolveThinWorkerAdapter`. Shipping the entry inside
the payload would require a new `scripts/pack-bootstrap.mjs` mapping (that script
is not payload-indexed) plus a payload regen and a resolution check; that is the
larger change and is deferred. The requirement is enforced by the T005 check in
`tests/orchestrate-live-isolation.test.mjs`, which fails if the documented
requirement or the dev entry regresses, or if the packaged payload starts
shipping the entry without this section being updated.

## Reconciling child artifacts

On resume, a child artifact resolver that answers `missing` for a previously
validated artifact makes the run `INCOMPLETE`. Only a resolver that declares
`processLocal: true`, meaning it holds artifacts in its own process, falls back
to the durable child response.

The native outputs of csm-scan (`csm-norms/1`) and csm-browse
(`csm-browse-evidence/1`) cannot be reconciled directly. Neither record carries
a `sourceRunId`, so `reconcileChildArtifacts` with the resolver from
`createArtifactResolver` cannot bind it to the child run and refuses it with
`source-run-mismatch`. The `NORMS.json` file that csm-scan writes holds the
norms record inside a `csm-envelope/1`, and the default resolver refuses that
file too, with `ambiguous-legacy-digest`. The host wraps the native file in a
`csm-artifact/1` JSON
record under the resolver root:

- `artifact`: `artifactId`, `kind`, `owner` (the child skill), `runId` (the
  child run), `digest` (of the other identity fields), `createdAt`, `revision`;
- `contentType`, `location` (the wrapper's path) and `lifecycleStatus`;
- `sourceRunId`: the child run;
- `sourceDigest`: the native file's digest. For browse evidence that is the
  captured file, the record's `digest`;
- `payloadDigest` and `descriptorDigest`.

The ref names the wrapper: its `path` and file digest, with `schema`
`csm-artifact/1` and the same `owner`, `sourceRunId` and `artifactId`. The
resolver does not reopen the native file, so the host computes `sourceDigest`
from the bytes it wraps.

```js
import { createHash } from "node:crypto";
import { digest } from "../lib/schema-runtime/index.mjs";

const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function wrapNativeRecord({ nativeBytes, path, owner, childRunId, artifactId, createdAt }) {
  const identity = {
    artifactId,
    kind: "evidence",
    owner,
    runId: childRunId,
    createdAt,
    revision: 1,
  };
  const record = {
    schema: "csm-artifact/1",
    artifact: { ...identity, digest: digest(identity) },
    contentType: "application/json",
    location: path,
    lifecycleStatus: "active",
    sourceRunId: childRunId,
    sourceDigest: sha256(nativeBytes),
  };
  record.payloadDigest = digest(record);
  record.descriptorDigest = digest(record);
  const bytes = `${JSON.stringify(record)}\n`;
  const fileDigest = sha256(bytes);
  return {
    bytes, // write these to `path` under the resolver root
    ref: {
      evidenceId: artifactId.replace(/^art-/, "ev-"),
      artifactId,
      kind: "technical",
      owner,
      schema: "csm-artifact/1",
      sourceRunId: childRunId,
      sourceDigest: record.sourceDigest,
      path,
      digest: fileDigest,
      fileDigest,
    },
  };
}
```

The `csm-browse` adapter's `capture` and `readLog` bindings must return a
descriptor that points at such a wrapper; see `csm-orchestrate/SKILL.md`. For
`csm-browse`, the wrapper's `sourceRunId` follows the native record instead of
the general rule above. The wrapper's
`artifactId` must be `art-`, the native runId without `run-`, a hyphen and the
evidenceId without `evidence-`, cut to 140 characters, and its `sourceRunId`
must be the descriptor's runId.

## Isolation tiers

| Tier   | Isolation         | Workspace | Network         | Credentials                | Attestation        | Status                                                                                                                                                                                                                                                                        |
| ------ | ----------------- | --------- | --------------- | -------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tier-1 | hardened worktree | worktree  | disabled        | none                       | none               | implemented                                                                                                                                                                                                                                                                   |
| tier-2 | verified sandbox  | tmpfs     | broker-mediated | host-mediated (opaque ref) | required, periodic | **implemented: Docker provider + periodic re-attestation + dual-homed broker + host-side policy-bound listener + durable anchored egress chain + credential injection + real NFLOG per-drop capture + sustained session + live isolation wiring (gap-remediation T001–T005)** |

Tier-1 scrubs credential-shaped environment keys and kills the worker's process
group on timeout, on abort and when the worker writes too much output. The
process group also ends when the parent gets `SIGINT`, `SIGTERM` or `SIGHUP`,
exits or is killed; a handler that never yields delays the last case, because
the worker cannot notice that its parent has gone. An agent session is ended
the same way through a separate watchdog process, so processes it moves into
another process group, and a session whose watchdog is also killed, are not
stopped. The worker's process group is ended on every outcome, success
included, so a helper that must outlive the run has to leave the group itself.
Tier-1 also drops names with a segment ending in PASS, apart from a short
benign list such as BYPASS and COMPASS, and values that carry URL userinfo; the
scrub is a denylist and is not complete, and a password made of up to five
digits followed by a slash (or by `?` or `#`) cannot be told from a port.

Tier-2 is a build-shaped Docker sandbox (provider + re-attestation) that stages
a repo copy into a tmpfs, runs a sustained
multi-round-trip NDJSON worker session, re-attests on a cadence through the live
`createReattestationMonitor`, and fails closed on drift. Resource envelopes are
versioned (`csm-orchestrate-docker-worker-policy/1` frozen; `/2` adds
`dropCapture`; checked-in instance at
`csm-orchestrate/policies/docker-worker-policy.json`).

**Live enforcement (T001).** A long-lived live worker is attested once at
`provider.start`; the verified-sandbox runtime then starts
`createReattestationMonitor` for every started worker and re-observes the frozen
controls on the cadence resolved from `policy.attestation.cadenceMs` (falling
back to `reattestationCadenceMs`, then a 60 s default). The monitor stops on
teardown, and on drift or an inspect error it kills the worker, aborts the
sandbox executor and the runtime surfaces a typed
`verified-sandbox-attestation-drift` failure. Extra network interfaces,
`Privileged`, `CapAdd` and `no-new-privileges:false` all count as drift.
Attestation also refuses a worker whose security options set seccomp or
apparmor to unconfined; an unconfined default set for the whole Docker daemon
is not visible there. A failed
`docker rm` is reported as `worker-removal-failed`, with
`teardown: { removed: false, reason }` on the result or error; egress resources
are still released. The monitor is no
longer library-only: the live dispatch path is now its production caller (the
decision-gate probe is not the only caller).

The `credentialsNone` control passes, under a harmless variable name, a URL
holding a token with no colon (`https://<token>@host`) and a URL password
containing `/`. The child environment scrub (`scrubChildEnv`) drops both from
the host environment handed to child processes, except a password that starts
with up to five digits and a `/`; it does not act on the container environment
that the control reads.

## Egress and immutable logging

The egress **policy/audit core** is implemented in
`csm-orchestrate/lib/egress-broker.mjs`: a default-deny evaluator over
`csm-orchestrate-egress-policy/1`, a keyed (HMAC) hash-chained
`csm-orchestrate-egress-event/1` ledger with a `verifyEgressChain` auditor, and
broker emission of correlated `egress.decision` telemetry with
`targetHost`/`targetOrigin` (credentials only as an opaque `credentialRef`).

Durability and anchoring have since landed: `createEgressLedger({ filePath,
publishAnchor, readAnchor })` fsync-appends the chain, reloads and re-verifies
it (binding `runId`, tolerating a torn tail, rejecting a malformed interior
line), and fails closed if the persisted head does not match `readAnchor` or if
`publishAnchor` fails.

Configuration rules for a runtime built from a config:

- `ledgerFilePath` requires `ledgerKey` (otherwise `verified-sandbox-config`),
  because a persisted chain can only be re-verified with the key that wrote it.
  The file is bound to one run id (a later run with another id is refused as
  belonging to a different run) unless `ledgerRunId` is set. Without
  `ledgerKey`, a key is generated once per runtime.
- A ledger file has one writer: two processes appending to the same file fork
  the chain, and the next load refuses it.
- `policy.limits.sessionTimeoutMs` is both the default and the ceiling for the
  worker session; a caller may only shorten it.
- A relay bound beyond loopback requires a per-relay token, sent as an
  authentication line (`CSM_EGRESS_RELAY_AUTH <token>`). The generated relay
  script adds it, and a custom relay script reads it from `relay.authToken`.
  A loopback relay needs none.
- The listener accepts only canonical targets: an integer or decimal-string
  port, an origin-form path and any method except `CONNECT`. Anything else is
  refused and recorded as `invalid-target`, with `invalid.invalid` and port
  65535 where a value is unusable.
- `maxBytes` counts the measured request body plus response body bytes, not
  headers or paths. These worker-supplied headers are dropped: `connection`,
  `content-length`, `expect`, `forwarded`, `host`, `keep-alive`,
  `proxy-authorization`, `proxy-connection`, `te`, `trailer`,
  `transfer-encoding`, `upgrade` and `x-forwarded-host`.
- Requests in flight when the session ends get `egressDrainTimeoutMs`
  (default 5000) to finish and are then aborted; each writes a `denied` /
  `session-closed` ledger row. If one still does not settle after a second wait
  of the same length, the run fails with `egress-drain-incomplete`.
- Without an entry `timeoutMs` or `forwardTimeoutMs`, a request's row is written
  only when it settles or is aborted after the session, so a host process killed
  meanwhile leaves no row.
- HTTP upgrade and `CONNECT` replies are refused by the default forwarder. A response
  over the smaller of what the rule's `maxBytes` budget still allows and
  `forwardMaxBytes` is recorded `max-bytes-exceeded`.

### Trust boundary and final-sink re-authorization (T003 / g3-ruling)

The keyed head is **external to the worker sandbox** — the worker never holds
the key, so it cannot recompute the chain — but it is **not external to the OS
user**: the anchor key and the anchor sink are host-process functions, so a
compromised process running as the same OS user can forge the chain. A trust
anchor _beyond_ the OS-user boundary needs out-of-process key custody (KMS/HSM,
a remote append-only sink, or equivalent), which this personal-suite has no
dependency for. Per the original goal's g3-ruling and
`.agents/docs/g3-ruling.md`, that boundary is **deferred, not silently
claimed**.

The anchor is a pluggable contract (`createExternalAnchor`, `createFailClosedAnchor`,
`resolveEgressAnchor`; `publishAnchor`/`readAnchor` remain primitive callbacks)
with an explicit `trustDomain` of `os-user-bound` (default) or `external`:

- **Fail-closed default.** A ledger with no anchor resolves to a fail-closed
  anchor: `ledger.trustBoundary()` reports `hostExternal: false`, and
  `requireAnchor: true` makes `append` throw `egress anchor unavailable` rather
  than degrade to an unanchored chain. The frozen `/1` record field
  `anchor.external: true` marks only that the record carries a keyed head; the
  authoritative host-boundary signal is `trustBoundary()`.
- **Final-sink re-authorization.** Before a caller accepts a terminal sink
  (the run's last persisted record, a terminal receipt, or any finalizing
  sink), `ledger.authorizeFinalSink({ requireHostExternal = true,
acceptedTrustDomain, sink })` re-verifies the whole chain, re-reads the
  anchor, and reconciles it against the local head. It returns `authorized:
false` with a typed reason (`chain-invalid`, `chain-empty`,
  `anchor-not-external-to-host`, `anchor-unavailable`, `anchor-mismatch`) on any
  failure. `acceptedTrustDomain` is authoritative over `requireHostExternal`:
  `external` requires a host-external, readable, matching anchor;
  `os-user-bound` takes the in-process keyed head as the anchor when no sink is
  configured (the recorded g3-ruling boundary) while still failing closed on a
  broken or mismatched sink. By default it refuses an OS-user-bounded anchor; a
  personal-suite caller may pass `requireHostExternal: false` to accept an
  OS-user-bounded _sink_ explicitly — a recorded deviation, never a silent one.
- **Worker attestation.** `createDockerWorkerProvider({ anchorTrustDomain })`
  defaults to `os-user-bound` (the anchor key is generated in-process) and
  exposes `trustBoundary()`; `provider.reauthorizeAttestation({ doc,
requireHostExternal = true })` re-verifies the keyed attestation head and
  fails closed on a non-external anchor. The frozen worker-attestation
  `anchor.external` field is again only external-to-worker.

**Live enforcement (T002).** The live verified-sandbox runtime invokes both
checks on its terminal path: after every mediated egress decision and
network-layer drop is recorded and before the runtime returns, it calls
`ledger.authorizeFinalSink({ acceptedTrustDomain })` for the egress chain and
`provider.reauthorizeAttestation({ doc, requireHostExternal })` for the worker
attestation. The accepted domain defaults to the recorded `os-user-bound`
g3-ruling boundary; declaring `anchorTrustDomain: "external"` or supplying a
host-external anchor (a `trustAnchor` provider, or a host-external worker
provider) forces `external` and a host-external authorization. An empty egress
chain has no sink to finalize and is recorded as `no-egress-decisions`. The
runtime records the accepted boundary on the result as
`trust: { domain, hostExternal, authorized, reason, sink, attestation }` so an
accepted OS-user-bound sink is observable rather than silent, and raises a typed
`verified-sandbox-trust-anchor` error (`scope`, `reason`, `domain`) when the
anchor is unavailable or mismatched. This is the live wiring the dwrr-compliance
finding flagged as missing (`authorizeFinalSink`/`reauthorizeAttestation` had no
live caller).

**Isolation-evidence anchor path (N1 follow-up / T003).** A self-provided
verified-sandbox claim is admitted only when its evidence object names a
recognized evidence kind (`worker-attestation` or `provider-attestation`; any
other kind fails closed) and is bound to a host mechanism. The Docker worker
provider binds its host-held anchor key into `evidenceVerifier()`, and the
in-process executor adapter prefers that provider verifier over any
caller-supplied `isolationVerifier` for `worker-attestation` evidence; the
csm-autoresearch generated route keeps its own provider-owned
`provider-attestation` verifier. The live `createLiveVerifiedSandboxRuntime`
object passes the provider's `evidenceVerifier()` and `trustBoundary()` through
(from T003), so the adapter reaches the host-held verifier on the default path
from a constructed runtime — a caller wiring
`orchestrate({ verifiedSandboxRuntime })` (or
`createInProcessExecutorAdapter({ sandboxRuntime: runtime })`) no longer has to
reach into a raw `{ provider }` config, and the runtime verifier wins over any
caller-carried brand. When the provider exposes no host material the passthrough
returns `null` and the gate falls back to the evidence-carried verifier. Every
anchor on this path — the worker attestation key, the provider verifier, and the
egress ledger key — is **OS-user-bound** in-process, not host-external: a
same-OS-user host process can still forge them, and a host-external anchor
remains deferred (see the g3-ruling boundary above). This path is deliberately
_not_ claimed to be host-external anchoring.

**Residual risk:** within the OS-user boundary, the egress chain and worker
attestation remain forgeable by a same-user host process. This is accepted for
single-operator, local, personal-suite use and is the deployment gate recorded
in the g3-ruling; supplying an `external` anchor provider (and setting
`anchorTrustDomain: "external"`) is the intended remediation when the trust
model widens. The config needs all three parts, listed under "Consequence"
below; declaring the domain alone is refused.

### Host-external anchor scope decision (T001, 2026-09-17)

**Decision (recorded scope decision):** a trust anchor beyond the OS-user
boundary is **not implemented** and is **out of personal-suite scope**. The
accepted boundary is the recorded `os-user-bound` g3-ruling boundary. Basis:
plan assumption A2 in
`.agents/plans/2026-09-14-dynamic-worker-runtime-remainder-closure-csm.json`
(authorizing T001 to resolve as a recorded scope decision) plus the recorded
`g3-ruling` decision — no separate sign-off artifact exists beyond those. It is
never a silent downgrade, and never a claim stronger than delivered.

**What is provided.** The host-external anchor _interface_ is live:
`createExternalAnchor({ publish, read })` plus `trustAnchor` / `anchorTrustDomain`
wiring on `createEgressLedger` and `createVerifiedSandboxRuntime`, with
`createFailClosedAnchor` as the default. If a host-external anchor is required
(`anchorTrustDomain: "external"`, a host-external provider boundary, or
`requireHostExternal: true`) and none is configured, readable, or matching, the
live terminal gate fails closed with the typed `verified-sandbox-trust-anchor`
error and reason `anchor-not-external-to-host`, `anchor-unavailable`, or
`anchor-mismatch`. There is no fallback to the OS-user-bounded chain.

**Spike evidence (2026-09-17, this host, `/tmp` sandbox, before wiring).** Every
candidate local transport was probed and is not a separate trust root:

- `systemd-creds encrypt` fails as the OS user with
  `Failed to determine local credential host secret: Permission denied` — the
  host credential secret is root-only, so it cannot anchor an unprivileged user.
- A root-owned key inside a Docker container was read back by the same OS user
  via `docker exec` (`-rw------- root root` then `cat` succeeded): Docker group
  membership is root-equivalent for that same user, so a container is not a
  distinct trust root.
- `useradd` fails (`Permission denied`), and `/var/lib` and `/etc` are not
  writable — a second OS user or a root-owned trust root needs privilege the
  suite does not hold.
- `gcloud` is authenticated but has no project; a Cloud KMS/HSM anchor would add
  an external dependency and mutate an external service, which is outside
  personal-suite scope and not approved.

**Consequence.** A genuinely host-external anchor needs external infrastructure
(a cloud KMS/HSM with a project, a remote append-only sink on a separate host, or
hardware) plus explicit approval to widen the trust model. When that lands, the
config must supply all of:

- `trustAnchor`: `createExternalAnchor({ publish, read })`, which is marked
  `hostExternal: true`;
- `anchorTrustDomain: "external"`;
- `workerAnchorKey`: a caller-held worker attestation key. The provider refuses
  the external domain without it ("external anchor trust domain requires a
  caller-supplied anchorKey"). The built-in provider takes it from this
  setting; an injected `provider` carries its own key.

The live gate will then require and verify the anchor.
Until then the boundary stays OS-user-bound and is observable as such
(`trustBoundary().hostExternal === false`; the frozen record field
`anchor.external` marks only external-to-the-_worker_, never external-to-the-OS-user).

Network enforcement is wired (`csm-orchestrate/lib/egress-network.mjs`): the
worker attaches only to the broker-only internal network; the broker is
dual-homed onto a second (egress) network so only the broker reaches upstream.
A host-side policy-bound listener (`createEgressBrokerListener`) evaluates
policy, enforces limits, injects credentials only on allow, and proxies allowed
requests. Real network-layer drops are sourced via a baked `NET_ADMIN` helper
(blackhole `csm0` route + scoped `-o csm0` NFLOG+DROP) yielding per-drop
`{dest_ip,dest_port}` fed to `recordDrop`; capture degradation is observable and
fails closed only when the policy requires it. The provider/broker are wired
into `executeNode` behind a mode-aware effective-isolation gate (enabled by
default; unknown isolation refused), preserving the trusted-in-process
`csm-autoresearch` route. A report lowers the declared isolation tier, and with
it the declared attestation requirement, only when it sets `required`
explicitly; a report that only names a weaker isolation is held to the declared
tier and refused. See the recorded decision gate at
`.agents/evidence/dynamic-worker-runtime/decision-gate.json`.

**Deterministic, freshness-explicit evidence (T004).** The checked-in
`decision-gate.json` is a deterministic hermetic baseline, not a live
observation: it is generated from the hermetic probes with a fixed `generatedAt`
and carries explicit `mode: "hermetic"` plus
`freshness: { kind: "baseline", mode, generatedAt }`. A `freshness.kind` of
`observed` marks a fresh run. `runDecisionGate({ freshnessKind })` records the
kind, and the test suite writes every hermetic/live run to a throwaway temp path
and asserts the tracked baseline is byte-identical before and after a run, so
evidence freshness no longer depends on the runner (Docker vs non-Docker). The
tracked baseline is regenerated once with the hermetic probes; `mode: "live"`
artifacts remain available for live runs but are never checked in.

**Opt-in live capture (T004).** Recording live evidence is an explicit operator
opt-in: `runLiveDecisionGate()` runs the live probes and writes the artifact to a
**generated, freshness-marked path** —
`decision-gate-live-<timestamp>.json` under
`.agents/evidence/dynamic-worker-runtime/` — with `freshness.kind: "live"` and
`mode: "live"`. It never writes the tracked `decision-gate.json` baseline (a
different filename), so normal and CI runs leave the baseline byte-identical.
When the Docker daemon is unreachable the opt-in fails closed with a typed
`live-evidence-unavailable` error instead of recording a misleading artifact,
and injected probes (hermetic/test composition) skip that preflight. The test
suite never calls it against the baseline path: it exercises the opt-in against
throwaway temp directories and asserts the baseline is byte-identical before and
after.

## Observability and Anthropic id mapping

Worker lifecycle is emitted on `csm-orchestrate-telemetry-event/2` and folded on
demand (with sequence rehydration) into a `csm-worker-projection/1` table; it is
observational and never acceptance authority. Non-blocking mapping to Anthropic
Claude Code identifiers:

| CSM            | Anthropic Claude Code                |
| -------------- | ------------------------------------ |
| `runId`        | session / `workflow.run_id` (`wf_…`) |
| `taskId`       | workflow task / phase item           |
| `workerId`     | `agent_id`                           |
| `invocationId` | agent invocation                     |
| `toolId`       | `tool_use_id`                        |

Anthropic caps (concurrent agents, agents per run, items per pipeline) are
version-dependent policy inputs, not constants.

### Version-qualified identifiers

Both sides of the table above are version-qualified: the CSM schemas carry
their own suffixes (`csm-orchestrate-telemetry-event/2`,
`csm-worker-projection/1`, `csm-orchestrate-phase/2`, frozen policy `/1` vs
`/2`), and the Anthropic Claude Code field set is gated on the runtime version.
Map the qualifiers and the worker lifecycle explicitly so a projection never
reads a mapping as a constant:

| CSM identifier / lifecycle                                                  | CSM qualifier                        | Anthropic workflow / agent field                                                                           | Version basis                                                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `runId`                                                                     | `csm-orchestrate-telemetry-event/2`  | workflow run (`workflow.run_id`, `wf_…`); OTel correlates workflow runs                                    | workflow run; availability is plan/API-gated and features carry per-version gates [R1]; OTel tracing is beta [R4] |
| `taskId`                                                                    | `csm-orchestrate-phase/2` route node | workflow task / pipeline item (**inference** — no vendor field name documented)                            | [R1][R2]                                                                                                          |
| `workerId`                                                                  | `csm-orchestrate-telemetry-event/2`  | SDK subagent `agent_id`; OTel correlates parent/child agents                                               | [R3][R4]                                                                                                          |
| `invocationId`                                                              | `csm-orchestrate-telemetry-event/2`  | Agent SDK agent-loop invocation (**inference**)                                                            | [R5]                                                                                                              |
| `toolId`                                                                    | `csm-orchestrate-telemetry-event/2`  | `tool_use_id`; OTel correlates tool-use IDs                                                                | [R4]                                                                                                              |
| worker lifecycle (`worker.started` … `worker.replayed`)                     | `csm-worker-projection/1` states     | workflow phase / agent status shown by the run view; lifecycle callbacks via hooks (OTel/hook correlation) | [R1][R6][R4]                                                                                                      |
| caps (concurrent agents, agents per run, items per pipeline, nesting depth) | policy input, not a constant         | version- and configuration-dependent limits                                                                | [R2][R3]                                                                                                          |

**Re-verification status.** Re-verified read-only on **2026-09-14** against the
live vendor pages (previous retrieval 2026-09-13). Those pages still
version-gate individual features and still state no single minimum Claude Code
version for dynamic workflows, so this section asserts **no** version number:
the rows above are observational, non-gating, and not a stable contract.

**Re-verify on Claude Code updates.** When Claude Code, the Agent SDK, or the
monitoring surface changes — or at least when a citation below stops matching the
live page — re-open [R1]–[R6], confirm each vendor field name is still current,
update the retrieval date in this status block, and run
`node scripts/check-anthropic-mapping.mjs`. The check fails if this section loses
its dated re-verification status, loses its version-gate language, or
reintroduces a known-unsupported pinned version; it never requires a specific
version number. Never replace the dated re-verification status with an
unqualified version number.

Basis (re-verified 2026-09-14; vendor docs are current and explicitly version-gated):

- [R1] Claude Code — Dynamic workflows: <https://code.claude.com/docs/en/workflows>
  (the current page states dynamic workflows are available on paid plans, the
  Anthropic API, Amazon Bedrock, Google Cloud's Agent Platform, and Microsoft
  Foundry, and it version-gates individual features; it states no single
  minimum-version baseline for dynamic workflows).
- [R2] Claude Code — Workflows, behavior and limits:
  <https://code.claude.com/docs/en/workflows#behavior-and-limits>.
- [R3] Claude Agent SDK — Subagents:
  <https://code.claude.com/docs/en/agent-sdk/subagents>.
- [R4] Claude Code — Monitoring usage (OpenTelemetry; distributed tracing beta):
  <https://code.claude.com/docs/en/monitoring-usage>.
- [R5] Claude Agent SDK — Agent loop:
  <https://code.claude.com/docs/en/agent-sdk/agent-loop>.
- [R6] Claude Code — Workflows, watch the run:
  <https://code.claude.com/docs/en/workflows#watch-the-run>.

Rows marked **inference** are not named by the cited vendor documentation. The
whole correspondence is non-gating, observational only, and must be re-checked
per Claude Code version (procedure and check above). Source lineage: the
claim-level evidence for these
citations is the deep-research finding
`.agents/research/2026-08-27-claude-code-dynamic-workflows-skills-20260827t120000z-d7e8f9a0b1c2-research.json`
(claims K4, K8) and its OSS-expansion sibling.

## Spike evidence (T001/T002)

Recorded from the csm-build hard-gate spikes (2026-09-12); see plan
`2026-09-12-dynamic-worker-runtime-csm.json` and build journal.

- **T001 build-shaped sandbox:** the frozen isolation controls instantiate
  exactly (`HostConfig.Mounts=[]`, `ReadonlyRootfs=true`, `NetworkMode=none`,
  `CapDrop=["ALL"]`, `no-new-privileges`), and a repo tree can be staged via
  `docker exec -i … tar -xf -` without adding a mount. `noexec` blocks direct
  execution of workspace files but `node /workspace/*.mjs` runs. A long-lived
  NDJSON worker round-trips over one `docker exec -i`. **However** the frozen
  64 MiB / 32-pid limits OOM on a build and a filled tmpfs wedges the container.
  Empirically verified on this host (4 CPU, ~4.4 GiB available): 1 GiB memory /
  512 pids supports a 768 MB allocation, a 100-child fan-out, and a 400 MB
  workspace without wedging; **recommendation: 2 GiB / 512 pids / `--init`
  reaper**, encoded in `docker-worker-policy`.
- **T002 egress:** a proxy-only internal Docker network with a dual-homed
  default-deny broker blocks direct, DNS, UDP/QUIC, and IPv6 bypasses and
  mediates allowed `CONNECT host:port` traffic; kernel-dropped direct attempts
  are invisible to an app-level broker, so network-layer logging is required for
  complete coverage. A hash chain detects edits but an unkeyed head is forgeable
  by a host writer, so the head must be keyed/signed and anchored outside the
  worker trust domain. `url`/`uri` keys are redacted by telemetry; egress
  targets must use `targetHost`/`targetOrigin`.

## Concurrency policy

Parallel fan-out is **read-only-only by design**: `classifyConcurrency`
(`csm-orchestrate/lib/recovery.mjs`) yields `parallel-independent-read-only`
only for dependency-free, side-effect-free nodes, and `selectParallelBatch`
caps the batch by `maxParallelism` and per-skill bounds. Policy-permitted
writable admission is deliberately **deferred**; writable workers run serially
unless a future plan implements bounded, approved writable concurrency. This
records the T011/T019 decision.

**Writable parallel workers deferred (T002).** Per-worker worktrees plus
serialized merges were spiked, but the wiring is **deferred**. The per-node
child-identity prerequisite **has since landed** (T010: `childRunIdForNode`
gives each node a distinct, bounded identity), so what remains is a run-scoped
integration authority that owns the serialized merge and regeneration. Until
that lands, the read-only-only `classifyConcurrency` policy above stays in force
and writable nodes serialize; the deferral is recorded here rather than left as
silent debt.

## Spike commands (T001/T002)

```sh
# T001 — frozen boundary inspect (mounts[], read-only rootfs, network none)
docker create --network none --read-only \
  --tmpfs /workspace:rw,noexec,nosuid,nodev,size=67108864 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --pids-limit 32 --memory 67108864 --cpu-quota 100000 \
  node:22-bookworm-slim sleep 600
docker inspect <id> --format 'Mounts={{json .Mounts}} RO={{.HostConfig.ReadonlyRootfs}} Net={{.HostConfig.NetworkMode}}'
# stage a repo tree without a mount
tar -cf - --owner=0 --group=0 -C <tree> . | docker exec -i <id> sh -c 'tar --no-same-owner -xf - -C /workspace'
# long-lived NDJSON worker over one exec
docker exec -i <id> node /workspace/worker.mjs

# T002 — proxy-only internal network + default-deny broker
docker network create --internal t002-egress
docker run -d --name t002-proxy --network t002-egress <proxy-image>
docker run -d --name t002-worker --network t002-egress <worker-image> sleep 100000
docker exec t002-worker node -e 'require("net").connect(443,"1.1.1.1").on("error",e=>console.log(e.code))'  # ENETUNREACH
```

## T006 concurrency stress

The T006 flake/parity fix is backed by a recorded concurrency stress run:
`.agents/evidence/dynamic-worker-runtime/t006-stress.log`. It captures one
baseline and two 3-way concurrent `make test-orchestrate` batches (7 runs
total) with per-run exit codes and TAP counts — 7/7 green, 0 failures, 8
environment-gated skips each. No assertion is quarantined.

## Findings ledger

The durable mapping of every adversarial-review finding to its remediation
status and task lives in `docs/dynamic-worker-runtime-findings-ledger.md`.
