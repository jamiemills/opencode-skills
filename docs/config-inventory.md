# Configuration Inventory and No-Config Behavioral Baseline

- Task: T001 of plan `all-skills-config-production-assurance` (`.agents/plans/2026-08-27-all-skills-config-production-assurance-csm.json`)
- Scope: all 14 skills plus the shared libraries they consume. Read-only inspection; no source, schema, or runtime behavior was modified to produce this document.
- Purpose: freeze the complete defaults/authority/side-effect/configurability picture (AC1) before any suite config envelope (T002) or adapter migration (T003-T005) exists.
- Baseline commit at inspection time: `bfe6075` (plus untracked build state for this run).

## Method

Code is cited by repository-relative file path plus the symbol or heading that holds the
claim, never by line number, so a citation survives edits to the file.
`tests/config-baseline/inventory.test.mjs` fails on a line-number citation and on a cited
repository path that does not exist; it does not check symbol names or claimed values.
The cited claims were re-checked against the code when the line numbers were removed; test
counts and results recorded "at implementation time" are historical.
The same test keeps one class of environment variable names complete: names starting `CSM_`
that are written out in full in a tracked `.mjs`, `.cjs`, `.js` or `.sh` file,
a `Makefile`, or a file under `.github/workflows/` or `scripts/hooks/`. It does not read
the files under `bootstrap/package/` that `bootstrap/payload-index.json` lists under
`classes` (the packer's copies), files under `.agents/` or `node_modules/`, or files in folders
named `test`, `tests` or `fixtures*`. It does read the end-to-end programs in a `tests` folder
(files named e2e.mjs or ending in -e2e.mjs). Each name found appears in this document, except
the strings the test lists as not being environment variables. The test also lists names that
no such file holds and that this document records with the `SKILL.md` files naming them. The
test checks that a name is present, not what the document says about it. Other variable names
are listed where found and are not checked.

Values are classified per the plan's taxonomy:

| Classification             | Meaning                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **immutable invariant**    | Contract/safety property that no configuration layer may ever change (schemas, fail-closed gates, authority rules, redaction pipelines).          |
| **host ceiling**           | Resource or security bound owned by the host; configuration may only narrow it, never widen it.                                                   |
| **skill-owned behavior**   | Native default the skill itself owns; an adapter may expose it only behind the skill's own namespace schema without changing the no-config value. |
| **user setting candidate** | Value that is already operator-facing (CLI flag, env var, prompted value) or is a safe candidate for a future suite config namespace.             |
| **fixture**                | Test-only constant or synthetic identity that must never leak into production behavior.                                                           |

**No-config baseline definition (DR4):** with no CLI flags, no environment variables, and no
config files present, every skill must behave exactly as documented below. Refusal states
(missing required arguments) are part of the baseline, not deviations from it.

## Shared foundations (consumed by the 14 skills)

These are cross-cutting surfaces every adapter migration must preserve.

- **Consumer edge registry** — `EDGES` in `lib/consumer-adapters/index.mjs` defines the six typed
  producer->consumer edges (`scan->review`, `scan->plan`, `ddd->plan`, `research->grill`,
  `research->make-tests`, `review->grill`) with schema/owner/consumer triples. Envelope,
  lifecycle (`completed`), and verification (`verified`) gates (`validateEnvelope` and `lifecycle`
  in the same file)
  are **immutable invariants**; Markdown inputs are rejected with `migration-required`
  (`loadInput`).
- **Artifact resolver bounds** — `DEFAULT_ARTIFACT_RESOLVER_LIMITS` at
  `lib/artifact-resolver/index.mjs` (maxDepth 8, maxFiles 256, maxTotalBytes 64 MiB,
  maxPerFileBytes 8 MiB, maxJsonlRecords 1024, maxInFlightResolutions 8). Overrides can only
  narrow: `resolverLimits` in the same file rejects any value above the bounded default.
  Classification: **host ceiling**.
- **Durable JSON I/O** — symlink-free path assertions, `O_NOFOLLOW`, stable reads, and
  recovery codes (`DURABLE_RECOVERY_CODES` in `lib/durable-json/index.mjs`); writes
  default to mode `0o600` with `0o700` parent dirs (`atomicWrite`) and JSONL appends
  `0o600` (`appendDurableJsonLine`). Classification: **immutable invariant**.
- **Schema registry** — `schemas/registry.json` (116 entries, `revisionPolicy: immutable`,
  `unknownRevisionPolicy: reject`, per-entry `unknownFieldPolicy: reject`). This is the closest
  existing thing to a suite-wide config mechanism and is the registration point T002-T005 must
  extend. Classification: **immutable invariant**.
- **Makefile gates** — the `lint`, `fmt-check`, `check`, `test-orchestrate` and `test-e2e` targets of
  `Makefile`; `test-e2e` is env-gated by `CSM_BROWSE_E2E_REQUIRE=1`. Classification: **host ceiling** (repo tooling).
- **Root `.env`** — gitignored (`.gitignore`), holds live deployment credentials. The typed-decision
  code does read it: `resolveApiKey` in
  `csm-orchestrate/lib/decision-adapter/key-resolution.mjs` takes a provider's key from `.env`
  in the current directory when the process environment does not set it. Names are recorded here; values must never appear in any artifact (enforced by
  `tests/config-baseline/inventory.test.mjs`). Classification: **host-owned secrets, not config**.

**Corrected:** a config resolver exists — `scripts/lib/trace-config.mjs` (via
`lib/config/index.mjs`) reads `<repo>/.csm-skills.json` and
`$XDG_CONFIG_HOME/csm/skills.json` to locate the shared trace log. The other config
surfaces are CLI flags, per-run JSON contracts/schemas, one legacy upload config
file, and csm-browse env overrides.

## csm-autoresearch

### Defaults and magic values

- Evaluator JSONL line cap `MAX_LINE_BYTES = 1024 * 1024` — `csm-autoresearch/lib/protocol/index.mjs` (**immutable invariant**, transport bound).
- Default evaluator output cap `DEFAULT_OUTPUT_BYTES = 1024 * 1024` — `csm-autoresearch/lib/runtime/index.mjs`, applied as the `executeCandidate` default (**host ceiling**).
- Required evaluator limits `REQUIRED_LIMITS = ["timeoutMs", "maxOutputBytes", "maxWorkspaceBytes"]` — `csm-autoresearch/lib/providers/generated.mjs` (**immutable invariant**).
- Sandbox host capability symbol `HOST_CAPABILITY` — `csm-autoresearch/lib/providers/generated.mjs` (**immutable invariant**: generated code cannot run without host-provided sandbox).
- Trial/proposal budgets are mandatory contract fields, validated when `optimize` reads the contract (`csm-autoresearch/lib/optimizer/index.mjs`). The recorded stop reason is `target_reached`, the name of the budget that was hit (`proposal_budget`, `trial_budget` or `time_budget`), or `candidates_exhausted` (**skill-owned behavior** per run contract; ceiling semantics).
- Terminal-blocked statuses `{"sandbox_unavailable", "blocked", "policy_violation"}` — `TERMINAL_BLOCKED` in `csm-autoresearch/lib/optimizer/index.mjs`; isolation modes limited to `trusted-in-process | snapshot-process | verified-sandbox` (checked by `optimize`, `execution.isolation` in `csm-autoresearch/schemas/policy.schema.json`) (**immutable invariant**).

### CLI flags and options

- `csm-autoresearch/scripts/evaluate.mjs` takes no flags: exactly one JSONL request on stdin, one response on stdout; without a configured executor it answers `blocked` with zero-hash provenance — the offline no-config behavior (**immutable invariant**, fail closed).
- `csm-autoresearch/scripts/probe-sandbox.mjs --required` — exits 1 when the sandbox is unavailable.

### Environment variables

- None read directly (verified by `process.env` sweep). Credentials for live evaluators are host-injected, not suite config.

### Output paths and artifacts

- Append-only ledger `.agents/autoresearch/<yyyy-mm-dd>-<run-id>-ledger.jsonl` and atomic report `.agents/autoresearch/<yyyy-mm-dd>-<run-id>-report.json`, where `<yyyy-mm-dd>` is the date the run started and is kept on resume (`csm-autoresearch/SKILL.md`, "Interface"). Reports are written as `csm-autoresearch-report/1`, except a run blocked before its baseline was measured, which writes `csm-autoresearch-report/2`; both remain readable (**skill-owned behavior**; runId-suffixed immutability is an **immutable invariant**).

### Side effects

- Reads: declared callables/evolution regions, datasets. Writes: ledger + report only.
- Executes: candidate code, but only inside a verified sandbox; generated sources fail closed offline (`make test-autoresearch`, the `test-autoresearch` target of `Makefile`). No network, browser, or publication by the skill itself.

### Classification

- Transport/protocol caps and sandbox gating: **immutable invariant**. Output/workspace byte caps: **host ceiling** (narrow-only). Budgets and policy object: **skill-owned behavior** supplied per run contract. Ledger/report location: **skill-owned behavior**. Test executors with zero-hash provenance: **fixture**.

### Existing config mechanisms

- Per-run `csm-autoresearch-contract/1` (budgets, callable/region) and `csm-autoresearch-policy/1` (`csm-autoresearch/schemas/policy.schema.json`, top-level `required` keys) — configuration is the run contract itself, not a file hierarchy.

### Adapter seam

- Run-contract/policy JSON input plus the stdin/stdout JSONL evaluator protocol (`csm-autoresearch/lib/protocol/index.mjs`). Provider tiers (`registered`, `trusted-local`, `generated`) are the trust boundary an adapter must not blur.

## csm-bdd-tdd

### Defaults and magic values

- Synthetic package identities `artifactId: "art-bdd-package"` / `runId: "run-bdd-package"` and source-plan fixture lineage — `createBddPackage` in `csm-bdd-tdd/lib/package.mjs` (**fixture**).
- `createBddPackage` stamps the fixed fixture time `2026-08-25T00:00:00Z`; a journal resume row defaults to the current time and `"resume requested"` — `resumeBddPackage` in `csm-bdd-tdd/lib/package.mjs` (**skill-owned behavior**).

### CLI flags and options

- None; library-only skill (`csm-bdd-tdd/lib/package.mjs` is the whole runtime surface).

### Environment variables

- None.

### Output paths and artifacts

- JSON package artifact validated by `csm-bdd-tdd-package/1` (`csm-bdd-tdd/schemas/package.schema.json`); the mutated plan descriptor supersedes its base plan and ends in `-bdd-csm.json` (consumed per `csm-build/SKILL.md` "Locate The Plan"). Specs folder scenario/unit-test-design paths are part of task evidence (**skill-owned behavior**).

### Side effects

- Reads: the validated source plan. Writes: BDD/TDD package + spec and unit-test design files. Executes: nothing. No network/browser/publication.

### Classification

- TDD ordering (red -> green -> refactor) and JSON-only machine inputs: **immutable invariant**. Package/spec artifact ownership: **skill-owned behavior**. Synthetic identities: **fixture**.

### Existing config mechanisms

- None beyond the package schema itself.

### Adapter seam

- Consumed exclusively through `csm-build/lib/bdd-input-resolver.mjs` (`resolveBddInput` validates plan + package lineage, rejects absolute/traversing paths through `assertContainedPath`, and rejects Markdown and HTML with `migration-required`).

## csm-browse

### Defaults and magic values

All in `csm-browse/lib/constants.mjs` unless noted:

- `SESSIONS_ROOT = CSM_BROWSE_SESSIONS_ROOT || defaultSessionsRoot()`; validated at import time by `validateRuntimeRootSelection` from `csm-browse/lib/security.mjs`.
- Container: `CONTAINER_NAME = "chromium-vnc"`; digest-pinned `IMAGE` `jlesage/chromium@sha256:7514...210e`; `IMAGE_PINNED_AT = 2026-08-20`; `IMAGE_MAX_AGE_MS` = 90 days with `assertImageFresh`.
- Host config paths: `CONFIG_ROOT = CSM_BROWSE_CONFIG_ROOT || ~/.config/csm-browse`; `VNC_PASS_PATH` is `vnc-pass` under it; `CONTAINER_CONFIG_DIR` is `CONFIG_ROOT` (+ `container-config`, `container.env`, `container-token`, `shared-gate.log`).
- Network hardening: `CONTAINER_NETWORK = "csm-browse-net"`; `CONTAINER_CAP_DROP` (NET_RAW, SYS_ADMIN, SYS_PTRACE, NET_ADMIN, MKNOD, SETFCAP, AUDIT_WRITE); `CONTAINER_MEMORY "4g"`, `CPUS "4"`, `PIDS_LIMIT 1024`, `SHM_SIZE "1g"`; read-only rootfs + tmpfs + `no-new-privileges` in `DOCKER_RUN_CMD`.
- Ports: `SHARED_CDP_PORT 9222` (host funnel, token-gated); `CONTAINER_CDP_INTERNAL_PORT 9223`; per-session port pool `9224-9234` (`PORT_POOL_START`/`PORT_POOL_END`); VNC published on `127.0.0.1:5900` (`DOCKER_RUN_CMD`).
- Identity/limits: `SID_REGEX "^[a-z0-9][a-z0-9_-]{0,40}$"`; screencast quality 70 / 1920x1080 / every frame (`SCREENCAST_QUALITY`, `SCREENCAST_MAX_WIDTH`, `SCREENCAST_MAX_HEIGHT`, `SCREENCAST_EVERY_NTH`); `MAX_STITCH_HEIGHT_PX 16384`; `RECORDER_FRAME_BUFFER_CAP 60`; `VIDEO_PRESETS` (VP9 small/medium/full); `SPEED_PRESETS` slow=3/medium=7/fast=15; `CMD_TIMEOUT_MS 30000`; `CMD_POLL_INTERVAL_MS 500`; `DAEMON_READY_TIMEOUT_MS 10000`; `CDP_RETRY_TIMEOUT_MS 30000`; `EVENTS_JSONL_ROTATION 2000`; `CHROMIUM_FLAGS` (no-sandbox, disable-gpu/webgl, ...); `CHROMIUM_BIN /usr/lib/chromium/chromium`.

### CLI flags and options

- `csm-browse/scripts/browse.mjs <verb> --session <sid> [args...]`; `VERB_MAP` maps verbs to `csm-browse/lib/verbs/{capture,close,dom,input,log,nav,record,status}.mjs`; verb modules are existence-checked before dynamic import.
- `csm-browse/scripts/ensure-browser.mjs --session <sid> [--dry-run] [--cleanup-stale] [--age MINS]`.
- `csm-browse/scripts/session-daemon.mjs --session <sid>`.
- `csm-browse/scripts/cdp-gate.mjs --sid --port --internal --container [--log]` (token via env, never argv; rationale in the file's header comment).
- Verb-level options (SKILL.md verb table): `screenshot [--small|--medium|--full] [--viewport] [--quality N] [outPath]`, `screencast-start <name> [--small|--medium|--full] [--speed slow|medium|fast]`, etc. — `csm-browse/SKILL.md`, "Verb reference".

### Environment variables

- `CSM_BROWSE_SESSIONS_ROOT` — `SESSIONS_ROOT` in `csm-browse/lib/constants.mjs`, re-resolved by `validateState` in `csm-browse/lib/security.mjs` (**user setting candidate**).
- `CSM_BROWSE_CONFIG_ROOT` — `CONFIG_ROOT` in `csm-browse/lib/constants.mjs`, relocates the host config directory (**user setting candidate**).
- `CSM_BROWSE_REVEAL_COOKIES=1` — gates cookie value reveal, `subCookies` in `csm-browse/lib/verbs/log.mjs` (**host ceiling**: explicit per-run unlock only).
- `CSM_CDP_GATE_TOKEN` — CDP funnel token, read by `csm-browse/scripts/cdp-gate.mjs` and passed to the host-side gate process by `realSpawnGate` in `csm-browse/lib/docker.mjs` (**host-owned secret, never config**).
- `XDG_RUNTIME_DIR` — session root default, `defaultSessionsRoot` in `csm-browse/lib/security.mjs` (**user setting candidate**, XDG standard).
- `CSM_BROWSE_FIXTURE_BASE` — the fixture server address for the end-to-end programs, used instead of detecting the Docker gateway: `csm-browse/tests/e2e.mjs` reads it as the origin and `csm-browse/tests/progress-e2e.mjs` takes the host from it (also noted in a comment in `csm-browse/lib/constants.mjs`) (**fixture**).
- `CSM_SKILLS_DIR` — named in `csm-browse/SKILL.md`; no code reads it. It is also named in `csm-deep-research/SKILL.md` and `csm-upload/SKILL.md`. It is the skills install root that commands in those files expand in the user's shell (**user setting candidate**).

### Output paths and artifacts

- Session dirs `$XDG_RUNTIME_DIR/csm-browse/<sid>/` falling back to `~/.local/state/csm-browse/<sid>/` — `csm-browse/SKILL.md`, "Troubleshooting" (session-dir layout); screenshots/videos under `artifacts/`, same table.
- Validated descriptors `.agents/browse/<session-id>/state.json` and `events.jsonl` — `csm-browse/SKILL.md`, "Interface" (**skill-owned behavior**; outside-repo writes are a documented ownership boundary).

### Side effects

- Executes `docker` (create/start/exec, image pull on demand), launches a persistent `session-daemon` background process, binds loopback ports, renders via CDP (network through the browser), writes session state/events/artifacts. No publication.

### Classification

- Image digest pin, cap-drop set, no-new-privileges, read-only rootfs, off-default-bridge network, port/loopback rules, token-gating, SID regex: **immutable invariant** (browser hardening the plan forbids config from touching).
- Container memory/cpu/pids/shm and byte/frame caps: **host ceiling** (narrow-only).
- Screencast/video/speed presets, quality, timeouts, poll intervals: **skill-owned behavior**, several already CLI-exposed (**user setting candidates**).
- Sessions root and fixture base: **user setting candidate**. Test helper constants: **fixture**.

### Existing config mechanisms

- Env overrides (`CSM_BROWSE_SESSIONS_ROOT`) plus per-verb CLI flags. No config file.

### Adapter seam

- CLI verb modules (`csm-browse/lib/verbs/*.mjs` exporting `run({args, state, verb, sid})`) and module-level constants in `csm-browse/lib/constants.mjs` — the natural non-authoritative adapter surface (T005) for presentation preferences only.

## csm-build

### Defaults and magic values

- State identities default `runId = "run-build"`, `artifactId = "art-build"` — `createBuildState` in `csm-build/lib/state.mjs` (**fixture**-grade defaults; real runs supply plan-derived IDs).
- `timestamp = new Date().toISOString()` — `createBuildState` in `csm-build/lib/state.mjs` (**skill-owned behavior**).
- BDD input resolution defaults `root = process.cwd()` — `resolveBddInput` in `csm-build/lib/bdd-input-resolver.mjs` (**skill-owned behavior**).
- Skill-doc constants: NORMS.md staleness warning threshold >30 days, tmux session naming `csm-build-<goal-slug>`, prefix-sharing dispatch rules — `csm-build/SKILL.md` (**skill-owned behavior**).

### CLI flags and options

- No workflow CLI (agent-orchestrated skill); progress tracking is automatic, `--quiet-progress` suppresses tracker output and `--progress` is not required — `csm-build/SKILL.md`, "Progress Tracker".

### Environment variables

- `TMUX` / tmux session detection — `csm-build/SKILL.md` "Tmux Session Bootstrap" (**host environment sensing**, not configuration).
- `CSM_AGENT_SESSION_EXEC` and other `CSM_AGENT_SESSION_*` markers — same section (**host environment sensing**).
- `CSM_RUN_ID` — fallback trace run id, `traceRunId` in `csm-build/lib/loop-guard.mjs` (**skill-owned behavior**). The other readers of this variable are listed under Repository script and CI environment variables.

Read by the continuation supervisor for builds (`scripts/opencode-plugin/` and `scripts/csm-continue.mjs`):

- `CSM_CONTINUE_KILL` — kill switch, `decideContinuation` in `scripts/opencode-plugin/csm-continue-core.mjs`. It stops continuation unless the value is empty, `0`, `false`, `no`, `off`, `null` or `undefined` (any letter case) (**host ceiling**).
- `CSM_CONTINUE_MODE` — `off` (any letter case) also stops continuation, `decideContinuation` (**host ceiling**).
- `CSM_CONTINUE_MAX` — continuation budget, a non-negative integer, `maxContinuesFrom` in `scripts/opencode-plugin/csm-continue.js`; also read by `scripts/csm-continue.mjs` (**user setting candidate**).
- `CSM_CONTINUE_RECORD` — path of the build record to continue, `readExplicitRecord` in `scripts/opencode-plugin/csm-continue.js`; it skips the freshness check (**user setting candidate**).
- `CSM_CONTINUE_FRESH_MS` — how recently an auto-discovered record must have been updated, default 6 hours (`DEFAULT_FRESH_MS`), read in `scripts/opencode-plugin/csm-continue.js` (**user setting candidate**).

### Output paths and artifacts

- Durable build state `.agents/builds/<date>-<goal-slug>-build.json` (`csm-build-state/1` in `csm-build/schemas/state.schema.json` or `csm-build-state/2` in `csm-build/schemas/state.v2.schema.json`; the corpus is checked by `scripts/validate-corpus-v2.mjs` in `make check`); the plan JSON itself is updated in place at every checkpoint (**skill-owned behavior**; append-only journal semantics are **immutable invariant**).

### Side effects

- Reads everything; executes arbitrary repo tooling (make, node, git) via dispatch; may commit only on explicit per-invocation user authorization; never pushes unprompted. Dispatches subagents but never sibling skills.

### Classification

- State-machine states and transition rules, commit/push authorization, activation boundary: **immutable invariant** (authority). Journal append-only + `COMPLETE`/`BLOCKED` (and, for `/2`, `SUPERSEDED`) immutability: **immutable invariant**. Tracker opt-in, tmux naming, NORMS staleness threshold: **skill-owned behavior** / **user setting candidates**. Default state IDs: **fixture**.

### Existing config mechanisms

- The plan JSON `control` block (cycle, `commits: allowed`, resume cursor) and optional NORMS.md conventions input; `commits: allowed` is explicitly NOT commit authorization (**immutable invariant**).

### Adapter seam

- Plan discovery over `.agents/plans/*.json` with supersession pointers (`csm-build/SKILL.md` "Locate The Plan"), `csm-build/lib/bdd-input-resolver.mjs`, and `csm-build/lib/state.mjs` validation — T005's adapter must not let config touch authority fields.

## csm-ddd

### Defaults and magic values

- Scan limits `DEFAULT_LIMITS = { maxFiles: 2000, maxBytes: 2_000_000, maxFileBytes: 1_000_000 }` — `csm-ddd/lib/ddd/extract.mjs`, merged with caller overrides in `extractRepository` (**skill default**, not a host ceiling: the CLI accepts any positive int and `csm-ddd-config/1` permits up to its schema `maximum` — 5000 files / 10000000 bytes — so a caller may widen the default within that bound).
- Artifact path template `.agents/ddd/<date>-<slug>-<runId>-ddd-{report,graph}.json` — `defaultArtifactPaths` in `csm-ddd/lib/ddd/pipeline.mjs`, which also guards the runId charset.
- Publication sidecar files `.ddd-publication.json`, `.ddd-publication.lock`, `.ddd-publication.recovery.lock`, `.ddd-generations/`, and a per-pair `.ddd-publication.pair-<key>.json` — `publicationPaths` in `csm-ddd/lib/ddd/pipeline.mjs` (**skill-owned behavior**; lock/pointer semantics are **immutable invariant**).
- Output paths must be absolute and contained under the analyzed root — `assertContainedOutputPaths` in `csm-ddd/lib/ddd/pipeline.mjs` (**immutable invariant**).

### CLI flags and options

- `--repo ROOT` (required), `--norms PATH`, `--out-report PATH`, `--out-graph PATH`, `--question-file PATH`, `--non-interactive`, `--fail-on-gaps` (implies non-interactive), `--max-files N`, `--max-bytes N`, `--max-file-bytes N`, `--recover-abandoned-lock`, `--help` — `usage` and `main` in `csm-ddd/scripts/ddd.mjs`; unknown option or missing `--repo` exits 2; `--fail-on-gaps` with remaining gaps exits 3.

### Environment variables

- None.

### Output paths and artifacts

- Report/graph JSON pair + publication pointer under `.agents/ddd/` (defaults above). Pre-write schema validation refuses to write on failure (`publishArtifacts` in `csm-ddd/scripts/ddd.mjs`) (**immutable invariant**).

### Side effects

- Reads the target repo (bounded); executes read-only git commands (`csm-ddd/lib/ddd/git.mjs`); may prompt interactively (readline) unless `--non-interactive`; writes the artifact pair + pointer/locks. No network/browser/publication.

### Classification

- Path containment, runId/pointer/lock semantics, fail-closed validation: **immutable invariant**. Scan limits: **host ceiling**. Interactive-vs-gaps default (disclose, exit 0): **skill-owned behavior** (**user setting candidate** via flags). Question-file replay inputs: **fixture**.

### Existing config mechanisms

- CLI flags only; no config file.

### Adapter seam

- CLI flag parser (`main` in `csm-ddd/scripts/ddd.mjs`) and the published-pair reader (`readPublishedPair`) consumed cross-skill via `resolveDddPair` in `lib/consumer-adapters/index.mjs` (`ddd->plan` edge, `csm-ddd-pair/1` descriptor).

## csm-deep-research

### Defaults and magic values

- Identity prefixes `run-`/`art-` and derived run/artifact IDs — `identity`, `createResearchArtifact` and `createResearchEnvelope` in `csm-deep-research/lib/research.mjs` (**skill-owned behavior**).
- `producedAt` defaults to now and title to `"Research Finding"` — `createResearchArtifact` in `csm-deep-research/lib/research.mjs` (**skill-owned behavior**).

### CLI flags and options

- None (agent-driven; `csm-deep-research/lib/research.mjs` is the library seam).

### Environment variables

- None directly; the csm-browse fallback inherits that skill's env contract.

### Output paths and artifacts

- One run-ID-suffixed finding `.agents/research/<date>-<slug>-<run-id>-research.json`; declared run artifacts under `.agents/research/artifacts/<date>-<slug>-<run-id>-<name>.<ext>` — `csm-deep-research/SKILL.md`, "Interface" (**skill-owned behavior**; single-finding write discipline is **immutable invariant**).

### Side effects

- Network retrieval of documentation/web sources; browser rendering only via the csm-browse fallback restricted to read-only verbs (`open/wait/wait-selector/text/html/eval/screenshot/status/close`) — `csm-deep-research/SKILL.md`, "Guardrails"; sessions closed before SAVED, idle sweep after 10 minutes — "Cleanup" in the same file. Writes only the finding + declared artifacts. No publication.

### Classification

- Author/challenger/judge role separation and citation discipline: **immutable invariant**. QUICK vs standard source mode: **user setting candidate**. Browse verb allowlist: **immutable invariant**. Output paths: **skill-owned behavior**.

### Existing config mechanisms

- None beyond the run's declared inputs (question, source mode).

### Adapter seam

- `csm-research/1` artifact (`csm-deep-research/schemas/csm-research.schema.json`) consumed downstream via `research->grill` and `research->make-tests` edges.

## csm-grill

### Defaults and magic values

- `producerVersion = "csm-grill/1"` — `createApproachArtifact` in `csm-grill/lib/approach.mjs` (**skill-owned behavior**).
- `runId`/`artifactId` derived from `{ideaSlug, producedAt}` when absent; `producedAt` defaults to now; default status `"agreed"` (all in `createApproachArtifact`); projection `csm-grill-human/1` with `legacyMarkdownStatus: "history-only"` (**skill-owned behavior**; schema identity is **immutable invariant**).

### CLI flags and options

- None.

### Environment variables

- None.

### Output paths and artifacts

- One authoritative approach `.agents/approaches/<date>-<idea-slug>-<run-id>-approach.json` — `csm-grill/SKILL.md`, "Interface" and "7. SAVED"; legacy `.md` approach paths read-only history ("Interface") (**skill-owned behavior** + **immutable invariant** for JSON-only machine input).

### Side effects

- Reads idea + research evidence; writes exactly the approach file (creating only its directory) — `csm-grill/SKILL.md`, "7. SAVED". No execution, network, browser, or publication.

### Classification

- Decision/phase schema and Markdown-rejection: **immutable invariant**. Default status/identities: **skill-owned behavior**. Approach save location: **skill-owned behavior**.

### Existing config mechanisms

- None; the approach artifact records grill decisions but is an output, not a config input.

### Adapter seam

- `csm-grill/lib/input-resolver.mjs` delegates to shared consumer edges `research->grill` and `review->grill` (`resolveResearchInput`, `resolveReviewInput`) — the canonical input-resolver pattern T003 generalizes.

## csm-make-tests

### Defaults and magic values

- Ledger/approval writes use durable atomic write mode `0o600` — `appendLedgerRow` in `csm-make-tests/lib/ledger.mjs` (**immutable invariant**).
- Scratch dir pattern `mktemp -d /tmp/csm-make-tests-XXXXXX`, deleted at OUTPUT — `csm-make-tests/SKILL.md`, "Write Discipline And File Allowlist" (**skill-owned behavior**; host TMPDIR respected by mktemp).

### CLI flags and options

- None.

### Environment variables

- None.

### Output paths and artifacts

- Exactly three run-owned artifacts: `.agents/tests/<date>-<repo-slug>-<run-id>-tests-ledger.jsonl` (append-only), `.agents/tests/<date>-<repo-slug>-<run-id>-verification.json` and `.agents/tests/<date>-<repo-slug>-<run-id>-test-package.json` (`csm-make-tests/SKILL.md`, run-owned paths); generated tests/fixtures/benchmarks plus test-required config snippets inside the target repo (**skill-owned behavior**; the three-file allowlist is **immutable invariant**).

### Side effects

- Reads the pinned checkout, optional NORMS.md, cited research; writes tests/fixtures/benchmarks; executes the generated suites, mutation tooling, and benchmarks during verification; temp dir removed before OUTPUT; never touches credentials or `.env` values — `csm-make-tests/SKILL.md`, "Write Discipline And File Allowlist". No commits without explicit authorization, no network/browser/publication.

### Classification

- Write allowlist, ledger append-only, secrets prohibition: **immutable invariant** / **host ceiling**. Temp dir location: **user setting candidate** (TMPDIR). Mutation gate thresholds and coverage policy inside references: **skill-owned behavior** (documented playbooks `csm-make-tests/references/*.md`). Golden fixtures: **fixture**.

### Existing config mechanisms

- None file-based; conventions arrive via optional NORMS.md artifact.

### Adapter seam

- `csm-make-tests/lib/input-resolver.mjs` (edge `research->make-tests`) and the `csm-make-tests-ledger/1` / `csm-make-tests-verification/1` / `csm-test-package/1` schema trio handed to csm-build.

## csm-orchestrate

### Defaults and magic values

- Retry budget default `maxAttempts = 2` — `retryDecision` in `csm-orchestrate/lib/recovery.mjs`, which validates the bounds and stops with `retry-budget-exhausted` on exhaustion (**skill-owned behavior** bounded by policy; non-idempotent side effects refuse retry — **immutable invariant**).
- Capability contract per sibling skill (activation predicate, permissions, effects, `approvalClass`, `retryability`, idempotency key, recovery, parallelism, reviewLevel, terminal statuses) — `csm-orchestrate/capabilities.json` (**immutable invariant** as registered; content-digest pinned).

### CLI flags and options

- None — programmatic API `orchestrate()` / `createOrchestrator()` re-exported from `csm-orchestrate/index.mjs`. The repository driver `scripts/run-orchestrator.mjs` has its own flags.

### Environment variables

- `CSM_DEBUG2` — when set, a crash inside `orchestrate()` prints its redacted stack, `csm-orchestrate/lib/index.mjs`; the crash message of `scripts/run-orchestrator.mjs` names it (**user setting candidate**).

Agent sessions (spawning a real agent process):

- `CSM_AGENT_SESSION_EXEC` — the value `1` opens the agent-session routes: the `--plan`/`--request` bypass in `scripts/run-orchestrator.mjs`, the executor in `scripts/lib/agent-session-executor.mjs`, `scripts/run-worker.mjs` and `resolveThinWorkerAdapter` in `csm-orchestrate/lib/skill-executor-handlers.mjs` (**host ceiling**).
- `CSM_AGENT_SESSION_APPROVED` — **escape hatch** (the code calls it a test hook). With the value `1` and no `--approvals` module, `resolveBypassRefusal` in `scripts/run-orchestrator.mjs` makes up an approval for the `csm-build` bypass dispatch, with that capability's permissions, instead of asking the default autonomy policy. The code does not limit it to tests.
- `CSM_AGENT_SESSION_AGENT_CLI` — path of the agent CLI the bypass spawns, `agentSessionExecutorOptions` in `scripts/run-orchestrator.mjs`; without it the executor reports `agent-session-not-configured` (**user setting candidate**).
- `CSM_AGENT_SESSION_WORKTREE_ROOT` — a worktree directory for the session to use instead of a derived one, same function (**user setting candidate**).
- `CSM_AGENT_SESSION_TIMEOUT_MS`, `CSM_AGENT_SESSION_POLL_INTERVAL_MS` — session timeout and output poll interval; a value that is not a positive number is ignored, same function (**user setting candidates**).
- `CSM_AGENT_SESSION_ENVELOPE`, `CSM_AGENT_SESSION_EVIDENCE_DIR`, `CSM_AGENT_SESSION_CHILD_OUTPUT`, `CSM_AGENT_SESSION_ATTEMPT` — set by `scripts/lib/agent-session-executor.mjs` in the spawned agent's environment: the request file, the evidence directory, the output file to write and the attempt number (**skill-owned behavior**).

Typed decisions:

- `CSM_DECISION_PROVIDER` — provider id, `csm-orchestrate/lib/decision-adapter/providers/index.mjs`; unset or blank means `openrouter` (**user setting candidate**).
- `CSM_DECISION_KILL` — the value `1` forces the adapter off, `createDecisionAdapter` in `csm-orchestrate/lib/decision-adapter/index.mjs` (**host ceiling**).
- `CSM_DECISION_MODE` — only the value `off` has an effect: it forces the adapter off, same function (**host ceiling**).
- `CSM_DECISION_CLI` — the value `1` lets `csm-orchestrate/lib/decision-adapter/cli.mjs` and `csm-orchestrate/lib/decision-adapter/consult.mjs` run (**host ceiling**).
- `CSM_DECISION_INPUT` — JSON input for `csm-orchestrate/lib/decision-adapter/cli.mjs` when no argument is given (**user setting candidate**).
- `CSM_DECISION_STATE` — the state `csm-orchestrate/lib/decision-adapter/consult.mjs` sends with the points (**user setting candidate**).
- `CSM_DECISION_COVERAGE` — coverage profile, `createDecisionService` in `csm-orchestrate/lib/decision-adapter/service.mjs`: `off`, `shadow`, `wide` or `excessive`; unset means `wide`, and another value means `off` (**user setting candidate**).
- `CSM_DECISION_MAX_CALLS`, `CSM_DECISION_MAX_COST` — call and cost caps, `createDecisionService`; a value that is not a positive number sets no cap (**user setting candidates**).
- `CSM_DECISION_SERVICE` — `csm-orchestrate/lib/decision-adapter/service.mjs` exports the name as `DECISION_SERVICE_ENV`, and no code reads the variable.
- `AI_GATEWAY_API_KEY`, `OPENROUTER_ROUTER_KEY` — provider keys, `VERCEL_API_KEY_ENV` and `OPENROUTER_API_KEY_ENV` under `csm-orchestrate/lib/decision-adapter/providers/{vercel,openrouter}.mjs` (**host-owned secrets, not config**).

Tracing:

- `CSM_TRACE_ENFORCE` — `off`, `auto` or `required`, `scripts/lib/trace-enforcement.mjs`. An explicit `--require-trace`/`--no-require-trace` flag wins, and with typed decisions active only the latter turns enforcement off (**user setting candidate**).
- `CSM_TRACE_LOG` — absolute path of the shared trace log, read by `scripts/lib/trace-config.mjs` and by `traceTarget` in `scripts/opencode-plugin/csm-continue.js` (**user setting candidate**).

### Output paths and artifacts

- Parent receipt `csm-orchestrate-receipt/1` with child lineage, evidence, gate, review, outcome; durable cursor via the injected checkpoint store. No default filesystem cursor store exists — hosts must supply durable `saveCursor`/`loadCursor` (`csm-orchestrate/SKILL.md` Contract) (**immutable invariant**; the exact seam T006 fills with SQLite WAL).

### Side effects

- None directly: sibling invocation happens only through the injected host adapter with edge-bound approvals; missing host/capability/approval/evidence fails closed (`csm-orchestrate/SKILL.md` Contract). Never invokes itself.

### Classification

- Host-adapter requirement, approval binding, evidence/review gates, monotonic receipts: **immutable invariant** (authority — config can never grant these). Default retry budget and remediation bounds: **skill-owned behavior** / bounded **user setting candidates**. Fixture host in tests: **fixture**.

### Existing config mechanisms

- `capabilities.json` + per-run canonical approach JSON and scoped approvals; deliberately no file config.

### Adapter seam

- Host adapter interface (`invokeSiblingSkill`, approval provider, cursor store, deterministic evidence callbacks) — `csm-orchestrate/SKILL.md` Operator Handoff; config adapter (T005) may add only non-authoritative request context.

## csm-plan

### Defaults and magic values

- Canonical plan path pattern `.agents/plans/<date>-<goal-slug>-csm.json` — `PLAN_PATH_PATTERN` in `csm-plan/lib/plan.mjs` (**skill-owned behavior**; JSON-only machine input is **immutable invariant**).
- `producedAt` defaults to now and the derived `artifactId` prefix is `art-` — `createPlanArtifact` in `csm-plan/lib/plan.mjs`; journal resume row default `"resume requested"` — `resumePlanArtifact` (**skill-owned behavior**).

### CLI flags and options

- None (agent skill; no script CLI).

### Environment variables

- `CSM_RUN_ID` — fallback trace run id, `traceRunId` in `csm-plan/lib/loop-evaluator.mjs` (**skill-owned behavior**). The other readers of this variable are listed under Repository script and CI environment variables.

### Output paths and artifacts

- One saved verified canonical JSON plan at the pattern above; Markdown is a disposable projection; `.md` plans are read-only history requiring migration — `csm-plan/SKILL.md`, "Interface" (**immutable invariant** for machine input, **skill-owned behavior** for location).

### Side effects

- Reads brief/evidence artifacts and the repo; temporary R&D writes allowed only inside a disposable `/tmp` sandbox proven outside the repo — `csm-plan/SKILL.md`, "Core Rules" and "Mandatory R&D Safety Gate"; the plan document is the sole intentional persistent write. No daemons, no network publication.

### Classification

- Plan schema/state machine, activation boundary, sandbox containment rules: **immutable invariant**. R&D spike optionality, validation depth: **skill-owned behavior**. Plan location pattern: **skill-owned behavior** (path is discoverable, not user-configurable today).

### Existing config mechanisms

- None file-based; plan content itself carries decisions/constraints.

### Adapter seam

- `csm-plan/lib/input-resolver.mjs` with the frozen `INPUTS` map of seven artifact kinds (plan/approach/research/review/doctrine/norms/ddd) — the richest existing typed-input seam and the template for T003 adapters.

## csm-review

### Defaults and magic values

- Producer descriptor contract `csm-review/producer.json` (**skill-owned behavior**; owner identity is **immutable invariant**).
- Report path template `.agents/reviews/<date>-<repo-slug>-<run-id>-review.json`; same-day same-slug requires a new run ID; terminal reports immutable (no replace/delete/rename/`latest` alias) — `csm-review/SKILL.md`, "Interface" and "Durable Artifact Identity" (**immutable invariant**).

### CLI flags and options

- None.

### Environment variables

- `CSM_RUN_ID` — fallback trace run id, `traceRunId` in `csm-review/lib/loop-closure.mjs` (**skill-owned behavior**). The other readers of this variable are listed under Repository script and CI environment variables.

### Output paths and artifacts

- The single JSON findings artifact above; legacy `.md` compatibility path read-only history — `csm-review/SKILL.md`, "Interface". `.agents/doctrine/` writes are owned by csm-review-python, recorded here only as read-only handoff evidence ("Interface" and "Write Discipline And File Allowlist").

### Side effects

- Clones the target into a temp sandbox, executes read-only analysis commands inside it, post-step containment checks (`git status` clean-or-explained, env-scrub) — `csm-review/SKILL.md`, "Execution Posture And Safety"; writes are limited to the report file + sandbox ("Core Rules"). Never commits unless explicitly requested. No publication.

### Classification

- Write-discipline allowlist, containment checks, terminal immutability: **immutable invariant**. Sandbox location: **user setting candidate** (temp). Severity/evidence vocabulary: **skill-owned behavior** (never config-widened per T003 exclusions).

### Existing config mechanisms

- None; optional NORMS.md artifact input only.

### Adapter seam

- `csm-review/lib/input-resolver.mjs` (edge `scan->review`, `csm-norms/1`) and findings-validator (`csm-review-findings/1`); output feeds `review->grill`.

## csm-review-python

### Defaults and magic values

- Bundled doctrine rules `csm-review-python/artifact/python-idiomatic-reviewer-rules.json` and consolidated research `csm-review-python/artifact/pep20-idiomatic-python-consolidated-research.md` (**skill-owned behavior** — doctrine payload, versioned with the skill, not user config).
- Producer descriptor `csm-review-python/producer.json` (**immutable invariant** owner identity).

### CLI flags and options

- None.

### Environment variables

- None.

### Output paths and artifacts

- Authoritative `.agents/doctrine/<date>-<repo-slug>-<run-id>-python-doctrine-review.json` — `csm-review-python/SKILL.md`, "Interface"; write allowlist is exactly this file + parent dir ("Write Discipline And File Allowlist"); legacy `.md` path read-only history ("Interface").

### Side effects

- Reads the target Python repo; non-resumable by design — every invocation gets a new run ID, terminal-artifact/path-ownership collisions are explicit refusals — `csm-review-python/SKILL.md`, "Durable Artifact Identity". Writes only the report. No execution of target code, no network/publication.

### Classification

- Allowlist, non-resumability, collision refusal, JSON-only authority: **immutable invariant**. Doctrine ruleset content: **skill-owned behavior**. Report location: **skill-owned behavior**.

### Existing config mechanisms

- None; doctrine is bundled, not configured.

### Adapter seam

- `csm-review-python/lib/findings-validator.mjs` (`csm-doctrine-findings/1`); dispatched only by explicit human/csm-review handoff; consumed by csm-plan's `doctrine` input kind.

## csm-scan

### Defaults and magic values

- CLI defaults: repos = `[cwd]`, out = `<cwd>/NORMS.json` — `parseArgs` in `csm-scan/scripts/scan.mjs` (**no-config baseline**; **user setting candidate** via `--out`).
- Skill-canonical artifact path `NORMS.json` (or the `--out` path, resolved against the cwd) — `csm-scan/SKILL.md`, "Interface" (**skill-owned behavior**; see Collisions below).
- Atomic write mode `0o600`, `quarantine: false` — `writeAtomic` in `csm-scan/lib/scan/write.mjs`; canonical output must be a `.json` path — `assertCanonicalOutputPath` (**immutable invariant**).
- Version resolution order package.json -> git hash -> `"csm-scan"` — `resolveVersion` in `csm-scan/scripts/scan.mjs`.
- Verbose trace file name `.csm-scan-debug-<pid>-<time>-<counter>.log` (the time in base 36) next to `--out` or OS temp dir — `openVerboseTrace` in `csm-scan/lib/scan/report/verbose-trace.mjs` (**host ceiling**: unredacted local-only artifact; ignored by git only where an ignore file lists it).

### CLI flags and options

- `--repos <path>...`, `--out <path>`, `--verbose`, `--help`, `--version` — `USAGE` and `parseArgs` in `csm-scan/scripts/scan.mjs`; unknown options are errors (`parseArgs`); user-typed CLI args may be echoed verbatim on stderr (documented exception, stated in `USAGE`).

### Environment variables

- None.

### Output paths and artifacts

- One authoritative JSON norms artifact at `--out` (default `./NORMS.json`); `NORMS.md` is a disposable projection — `csm-scan/SKILL.md`, "Interface". A failed scan or write sets exit code 1 (`main` in `csm-scan/scripts/scan.mjs`).

### Side effects

- Starts no install or build command in a target repo (`csm-scan/SKILL.md`, "Constraints", which also says where `git` and `rg` are looked up); executes `git log` read-only for version fallback — `gitCommitHash` in `csm-scan/scripts/scan.mjs`; one write of the output file, which is `--out` or `NORMS.json`, and the zero-argument default puts `NORMS.json` into the scanned directory; `--verbose` additionally writes an unredacted local trace. `assertFindingsPrivacy` runs before the write and aborts the run on what it rejects; what it reads, and what redaction can miss, is in `csm-scan/SKILL.md`, "Privacy". No network/browser/publication.

### Classification

- Redaction/privacy pipeline, deterministic render, single-write discipline: **immutable invariant**. Trace verbosity/retention: **host ceiling**. `--repos`/`--out`: **user setting candidates**. Default cwd/`NORMS.json`: **no-config baseline** (**skill-owned behavior**). Plugin fixtures and baselines under `csm-scan/test/`: **fixture**.

### Existing config mechanisms

- `skills["csm-scan"]` from the user config and the `.csm-skills.json` of the directory the command runs in (not of a `--repos` target): `main` in `csm-scan/scripts/scan.mjs` applies `maxRetries`; an invalid configuration exits 2. NORMS.json is an output consumed by other skills (scan->review edge, csm-plan norms input), not scan configuration. Effective write semantics stay explicit so config cannot broaden output scope.

### Adapter seam

- CLI flag parser (`parseArgs` in `csm-scan/scripts/scan.mjs`) plus `csm-norms/1` schema artifact; `assertCanonicalOutputPath` is the write-boundary guard.

## csm-upload

### Defaults and magic values

- Legacy config path `CONFIG_PATH = ~/.agents/csm-upload.json` — `csm-upload/scripts/upload.mjs` (**user setting candidate**; legacy file the plan forbids silently migrating).
- Isolated git env (`isolatedGitEnv`): `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_SYSTEM=/dev/null`, `GIT_CONFIG_GLOBAL = CSM_UPLOAD_GIT_CONFIG || "/dev/null"`, `GIT_TERMINAL_PROMPT=0` (**immutable invariant**: ambient user git config never consulted).
- Identity regexes `GITHUB_RE = /^[A-Za-z0-9-]{1,39}$/`, `PAGES_REPO_RE = /^[A-Za-z0-9._-]+$/`, host-pinned `https://github.com/...` clone URL (`buildCloneUrl`) (**immutable invariant**).
- Safe-filename regex plus sensitive-name/extension refusal (env/credentials/secrets/tokens/cookies/private-key; .pem/.key/.p12/.pfx/.kdbx) (`assertSafeFilename`) (**immutable invariant**).
- Demo directory `demo-<yyyy-mm-dd>-<label>` (label sanitized) and `BASE_URL = https://<user>.github.io/<repo>` (`main`) (**skill-owned behavior**).
- First-run config bootstrap (`loadConfig`): takes the account from `gh`, with `pagesRepo` defaulted. The config is saved only when an account was detected, with dir `0o700` / file `0o600`, and is created exclusively when it was absent; a malformed config is never overwritten (F8-07) (**immutable invariant** for failure mode).
- Preview temp dir prefix `csm-upload-preview-` (`writePrivatePreview`) with SIGINT/SIGTERM cleanup (`cleanupOnSignal`) (**skill-owned behavior**).
- Diagnostic redaction of tokens/temp paths (`redactDiagnostic`) (**immutable invariant**).

### CLI flags and options

- `--label <name>` (required), `--desc <text>`, `--github <user>`, `--repo <name>`, `--dry-run`, `--confirm-permanent`, `--ack-unscanned-binary` (alias `--ack-unscanned-binary-content`), positional files.

### Environment variables

- `CSM_UPLOAD_GIT_CONFIG` — disposable git config for tests (`isolatedGitEnv`) (**fixture**-oriented override; ambient config is deliberately unreachable).

### Output paths and artifacts

- Published `demo-<date>-<label>/` directory (index.html + files) on the GitHub Pages branch of the pages repo; local dry-run preview index.html under the tracked temp dir. Config file at `~/.agents/csm-upload.json`.

### Side effects

- Network: clones and pushes to github.com over https, uses `gh`; publication to GitHub Pages is permanent and gated behind `--confirm-permanent` (**immutable invariant**: publication authority is a CLI-only explicit act, never config). Binary uploads require scan acknowledgment (`scanSupportedContent`). Writes config on first run.

### Classification

- Publication gate, git-env isolation, identity/filename safety, no-silent-overwrite: **immutable invariant**. `github`/`pagesRepo`/label/desc: **user setting candidates** (detected + flags + legacy file). Demo dir naming and BASE_URL derivation: **skill-owned behavior**. `CSM_UPLOAD_GIT_CONFIG`: **fixture**.

### Existing config mechanisms

- The legacy `~/.agents/csm-upload.json` file is the suite's only pre-existing persistent user config. T004 adds a suite-config adapter beside it with explicit collision handling; legacy mode and CLI behavior must remain unchanged.

### Adapter seam

- CLI flag parser + `loadConfig()` (`csm-upload/scripts/upload.mjs`) and `csm-upload/schemas/publication.schema.json` via `csm-upload/lib/publication.mjs`.

## Repository script and CI environment variables

These belong to repository tooling or the shipped bootstrap command, not to one skill.

- `CSM_RUN_ID` — run id recorded by `scripts/trace.mjs`, `scripts/wt-session.mjs` and `scripts/lib/temp-registry.mjs`. It is also the fallback trace run id in `csm-build/lib/loop-guard.mjs`, `csm-plan/lib/loop-evaluator.mjs` and `csm-review/lib/loop-closure.mjs`.
- `CSM_BOOTSTRAP_REQUIRE_SIGNATURE` — the value `1` makes `validateEnvelope` in `bootstrap/package/bin/csm-skills-bootstrap.js` reject a release envelope that has no signature (`SIGNATURE_REQUIRED`). A signature that is present is checked whatever the variable holds (**host ceiling**).
- `CSM_TRACE_FIXTURE` — the value `1` labels a trace entry `fixture` when the caller sets no label, `scripts/lib/trace-log.mjs`.
- `CSM_ALLOWLIST_TODAY` — **escape hatch**: an ISO date that replaces today's date for the test-allowlist expiry in `allowlistToday`, `scripts/check-suite.mjs`. A past date lets an expired entry pass.
- `CSM_ADAPTER_INTEGRATIONS` — the value `1` opts in to `make test-adapter-integrations`; read by the `Makefile` and `.github/workflows/ci.yml`.
- `CSM_ADAPTER_INTEGRATIONS_APPROVED` — the value `1` stands for approval of those gates; the target skips without it. It is a variable the caller sets, not a checked approval record. Read by the `Makefile` and `.github/workflows/ci.yml`.
- `CSM_ADAPTER_INTEGRATIONS_REQUIRED` — set to `1` by the `Makefile`, `.github/workflows/ci.yml` and `scripts/adapter-required-tests.mjs`; live integration tests read it to decide whether to run or skip.
- `CSM_BROWSE_E2E_REQUIRE` — the value `1` turns a skipped browser end-to-end run into a failure; read by `csm-browse/tests/e2e.mjs` and `csm-browse/tests/progress-e2e.mjs`, set by the `Makefile` and `scripts/adapter-required-tests.mjs`.
- `CSM_BROWSE_E2E_SKIP` — the value `1` skips the browser end-to-end run in `csm-browse/tests/e2e.mjs` and `csm-browse/tests/progress-e2e.mjs`; with `CSM_BROWSE_E2E_REQUIRE=1` the skip is a failure.
- `CSM_BROWSE_E2E_SUMMARY` — where the browser end-to-end run writes its summary; read by `csm-browse/tests/e2e.mjs`, set by `scripts/adapter-required-tests.mjs`.
- `CSM_DECISION_LIVE_PARITY` — set to `1` by `make test-decision-live-parity` to opt in to the live provider parity test.
- `CSM_WS_EVENT`, `CSM_WS_BEFORE`, `CSM_WS_DEFAULT_BRANCH` — inputs that choose the commit range for `.github/scripts/check-whitespace.sh`, set by `.github/workflows/ci.yml` (`Makefile` sets `CSM_WS_BEFORE`).

## Ownership collisions and no-config baseline summary

1. **csm-scan effective writes**: the CLI default writes `./NORMS.json` (or the `--out`
   path) in the cwd (`parseArgs` in `csm-scan/scripts/scan.mjs`) and the skill contract names the same
   `NORMS.json` (or `--out`) authority (`csm-scan/SKILL.md`, "Interface"), so the two agree. The
   effective write location is operator-chosen; downstream consumers must resolve via the
   registry/envelope, never assume the path. A future config namespace must not broaden the
   single-write discipline.
2. **csm-upload legacy config**: `~/.agents/csm-upload.json` predates the suite envelope and
   collides with the future `csm-upload` namespace; the plan requires explicit collision
   handling and forbids silent merge/rewrite (D-exclusions, T004).
3. **csm-browse out-of-repo writes**: session/artifact state lives under `$XDG_RUNTIME_DIR` /
   `~/.local/state` while repo-scoped verification baselines (e.g. csm-deep-research VERIFY)
   treat browse writes as external — an adapter must keep session roots out of repo-scoped
   write allowlists.
4. **csm-orchestrate cursor authority**: no default durable cursor store exists; the seam is
   host-injected by design. T006 adds SQLite WAL behind `saveCursor`/`loadCursor` without
   granting filesystem-artifact authority to config.
5. **Root `.env`**: unconsumed by suite code; values are live secrets. Inventory records names
   only; `tests/config-baseline/inventory.test.mjs` fails if any `.env` value appears in this
   document.
6. **No-config baseline (current, green)**: with no flags/env/config — csm-scan writes
   `./NORMS.json` for the cwd repo; csm-ddd refuses to run (exit 2, `--repo` required);
   csm-upload refuses to run (exit 1, `--label` required); csm-browse refuses to run (exit 1,
   verb + `--session` required); library/agent skills (grill, plan, review, review-python,
   deep-research, make-tests, bdd-tdd, build, orchestrate, autoresearch) operate with the
   identity/timestamp defaults above and write only their run-ID-suffixed `.agents/`
   artifacts. Baseline suites pass: `node --test --test-concurrency=1 tests/orchestrate-*.test.mjs tests/check-suite.test.mjs`
   (104 pass / 0 fail at inspection time), plus `make test-orchestrate`, `make check`,
   `make fmt-check` enforced by `tests/config-baseline/parity.test.mjs`.

## Unresolved risks (carried to T002+)

- Live secrets sit in the root `.env`; the future `${VAR_NAME}` expansion (D4) persists resolved values and requires the documented retention/access/export controls before any production status (DR3).
- csm-browse's digest-pinned image and hardening constants are security-critical; classifying any of them as configurable — even narrow-only — needs an explicit host-ceiling policy in T005, not just a schema.
- The csm-scan cwd-default write (`./NORMS.json`) can surprise operators running from a repo root; a future default must remain a no-config-compatible behavior change decision, not an adapter side effect.
- csm-orchestrate's `maxAttempts = 2` retry default interacts with at-least-once effect semantics; any configurable budget must remain subordinate to idempotency/authority rules (T006).
- The 116-entry schema registry is the de-facto central contract; adding 14 skill namespaces multiplies registry surface and drift risk (mitigated by existing bootstrap parity gates).

## Suite configuration resolver (T002)

Implemented by `schemas/csm-skills-config.schema.json` (registered as immutable
`csm-skills-config/1`) and `lib/config/index.mjs`; tested by
`tests/config-envelope.test.mjs`, `tests/config-resolver.test.mjs`, and
`tests/config-security.test.mjs`.

- **Envelope**: closed transport object — `schema` (const `csm-skills-config/1`),
  optional `version` (must be `1` when present), and `skills` constrained to exactly
  the 14 namespaces above (`additionalProperties: false` at both levels). Namespace
  payloads are per-skill-owned opaque objects until the T003-T005 per-skill schemas
  tighten them.
- **Locations**: built-in defaults, then project `<repo root>/.csm-skills.json`,
  then user `$XDG_CONFIG_HOME/csm/skills.json` (absolute only; relative values are
  ignored per the XDG spec) falling back to `$HOME/.config/csm/skills.json`, then
  one explicit per-run `configPath`. Path constants: `PROJECT_CONFIG_FILE_NAME`,
  `USER_CONFIG_DIR_NAME`, `USER_CONFIG_FILE_NAME` plus `projectConfigPath()` /
  `userConfigPath()` helpers.
- **Shared trace-log location (`csm-orchestrate`)** — `scripts/lib/trace-config.mjs`
  resolves `skills["csm-orchestrate"].traceLogPath` in the order `CSM_TRACE_LOG`
  (absolute env override) > project `<main-repo-root>/.csm-skills.json` > user
  `$XDG_CONFIG_HOME/csm/skills.json` > default
  `<main-repo-root>/.agents/logs/trace.jsonl`. Unlike the generic merge
  (`defaults < project < user < run`), the project layer deliberately overrides
  the user layer here (the user layer is a host-wide default; the project layer
  a per-repo override). A relative value resolves against the main worktree root;
  a present-but-invalid layer fails safe to `null` rather than silently falling
  through to a less specific layer.
- **Merge semantics**: objects merge recursively, arrays replace wholesale, `null`
  is an explicit surviving value, omitted keys inherit, unknown top-level keys and
  unknown skill namespaces are rejected with the offending key and JSON path.
- **Environment references**: one-pass `${VAR_NAME}` substitution in string values
  only (never keys), grammar `[A-Za-z_][A-Za-z0-9_]*`; substituted text is never
  rescanned; malformed references and missing variables fail closed. Per D4/DR3 the
  resolved values may be persisted — provenance records variable **names only**
  (`envRefs`), and retention/access/export controls remain a production blocker.
- **File handling**: strict JSON with duplicate-key rejection (schema-runtime
  `parseJson`), symlink-free regular files only (durable-json `readDurableBytes`
  patterns: `O_NOFOLLOW`, component checks, concurrent-replacement detection),
  bounded to 1 MiB and JSON depth 32 (`LIMITS`). Missing project/user files are
  absent layers; a missing explicit per-run path is a hard error.
- **Provenance**: `resolveConfig()` returns `{ schemaVersion, effective,
effectiveDigest, sources, envRefs }` where `sources` lists each layer's
  `kind` (`defaults|project|user|run`), resolved `path`, `present`, and canonical
  `contentDigest`; `effectiveDigest` (`computeEffectiveDigest`) is a canonical
  sha256 over the merged snapshot, so equivalent inputs with different key order
  produce identical digests.

## Read-only skill config adapters (T003)

Seven read-only analysis/review skills now own independently registered config
schemas and thin adapters that consume the T002 resolver's `effective` envelope.
No existing runtime code, skill entrypoint, CLI signature, artifact owner, or
lifecycle changed: adapters are library modules that callers may adopt. Today
`lib/evals/orchestration` imports the orchestrate, plan and make-tests adapters,
`scripts/run-orchestrator.mjs` (`--config`) calls the orchestrate adapter, and
`csm-scan/scripts/scan.mjs` resolves the csm-scan namespace so that `maxRetries`
takes effect.

- **Adapter contract** — each `csm-<skill>/lib/config.mjs` exports `SKILL_NAME`,
  `CONFIG_SCHEMA_ID`, `DEFAULT_CONFIG` (frozen native settings), and
  `resolveSkillConfig(effectiveConfig)`. The function extracts
  `effectiveConfig.skills[SKILL_NAME]`, validates it against the skill's
  registered schema, and returns `{ config, schema, source }` — `config` is a
  frozen `DEFAULT_CONFIG`-overlay (partial namespaces keep unset defaults),
  `schema` is the registered schema id, and `source` is `"defaults"` (namespace
  absent or empty, matching the resolver's built-in layer) or `"configured"`.
  Failures throw coded errors: `unknown-key` (unknown namespace key, named in
  the message), `skill-config` (type/enum/range violation), `config-schema`
  (malformed effective envelope, fail closed).
- **Registration** — all seven schemas are immutable `unknownFieldPolicy:
"reject"` entries in `schemas/registry.json`; the envelope itself keeps
  treating namespaces as opaque objects, so per-skill tightening happens only
  at the adapter (the resolver deliberately passes unknown keys through for
  other skills to reject in their own namespaces).

| Skill               | Schema id                    | Settings (defaults)                                        | Boundary                                                                                                                                   |
| ------------------- | ---------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `csm-grill`         | `csm-grill-config/1`         | `verbosity` ("normal")                                     | Presentation only; no approach/decision/lifecycle authority.                                                                               |
| `csm-plan`          | `csm-plan-config/1`          | `verbosity` ("normal"), `batchSize` 1-20 (5)               | Planning preferences only; no sandbox/activation/lifecycle authority.                                                                      |
| `csm-deep-research` | `csm-deep-research-config/1` | `defaultTier` ("STANDARD"), `defaultSourceMode` ("hybrid") | Triage defaults only, still per-run overridable; no browse/verb/citation authority.                                                        |
| `csm-ddd`           | `csm-ddd-config/1`           | `maxFiles` 1-5000 (2000), `maxBytes` 1-10000000 (2000000)  | Scan caps defaulting to `DEFAULT_LIMITS`, overridable up to the schema `maximum` (not a host ceiling); no path/artifact/pointer authority. |
| `csm-review`        | `csm-review-config/1`        | `verbosity` ("normal")                                     | Presentation only; severity/evidence vocabulary stays skill-owned.                                                                         |
| `csm-review-python` | `csm-review-python-config/1` | `mode` "static" \| "tool-assisted" ("static")              | Bounded analysis mode; never executes target code; doctrine content not configurable.                                                      |
| `csm-scan`          | `csm-scan-config/1`          | `maxRetries` 0-5 (2), `outputFormat` ("json", enum pinned) | `outputFormat` accepts only `json` — config cannot broaden the effective NORMS write scope.                                                |

- **Authority boundary (negative contract)** — no namespace schema contains
  `credentials`, `lifecycle`, `writeScope`, or any capability/destination
  field; `additionalProperties: false` makes every such attempt an
  `unknown-key` failure. Tests exercise this per skill.
- **Tests** — `tests/config-readonly-adapters/` (one file per skill plus shared
  `tests/config-readonly-adapters/helpers.mjs`) covers, for every adapter: (a) no-config differential —
  resolver output with all layers absent, a hand-built built-in envelope, and a
  namespace-less envelope all produce `DEFAULT_CONFIG` with `source
"defaults"`; (b) valid settings applied over defaults (full and partial
  overlays); (c) unknown keys rejected end-to-end (written `.csm-skills.json`
  through `resolveConfig`) and directly; (d) invalid types/enums/ranges
  rejected; (e) unrelated namespaces — including values invalid for this skill
  — ignored; (f) `credentials`/`lifecycle`/`writeScope` rejected.
- **Acceptance signal**: `node --test --test-concurrency=1
tests/config-readonly-adapters/*.test.mjs` — 49 pass / 0 fail at
  implementation time (7 tests per skill).
- **Bootstrap parity** — new files under mapped source directories
  (`csm-{grill,plan,deep-research,review,review-python}/lib`, and all seven
  `schemas/` dirs) were mirrored by re-running `scripts/pack-bootstrap.mjs`
  (F-008); `csm-ddd/lib` and `csm-scan/lib` sit outside the packer mapping
  (only `csm-ddd/lib/ddd` and `csm-scan/lib/scan` ship) and join the payload
  at T010's canonical regeneration together with `lib/config` itself.

## Artifact-producing skill config adapters and legacy compatibility (T004)

The three artifact-producing/upload skills now join the suite-config plane on
the same adapter contract as T003: new library modules beside each skill,
independently registered immutable schemas, and no change to any existing
runtime code, entrypoint, CLI signature, artifact owner, or lifecycle. Of
these three, only the make-tests adapter has a caller outside tests:
`lib/evals/orchestration` imports it. Callers may adopt the other two.

- **Adapter contract** — each `csm-<skill>/lib/config.mjs` exports `SKILL_NAME`,
  `CONFIG_SCHEMA_ID`, a frozen `DEFAULT_CONFIG`, and
  `resolveSkillConfig(effectiveConfig)` returning `{ config, schema, source }`
  (`csm-upload` additionally returns `legacyMode`, also mirrored inside
  `config`). Failure codes match T003: `unknown-key` (named key), `skill-config`
  (type/enum/range), `config-schema` (malformed envelope, fail closed).
- **Registration** — `csm-bdd-tdd-config/1`, `csm-make-tests-config/1`, and
  `csm-upload-config/1` are immutable `unknownFieldPolicy: "reject"` entries in
  `schemas/registry.json`.

| Skill            | Schema id                 | Settings (defaults)                                            | Boundary                                                                                                                                |
| ---------------- | ------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `csm-bdd-tdd`    | `csm-bdd-tdd-config/1`    | `outputStyle` ("standard"), `includeTraceability` (`true`)     | Presentation of generated spec/test designs only; package ownership, TDD ordering, artifact ownership, and lifecycle are never granted. |
| `csm-make-tests` | `csm-make-tests-config/1` | `testDimensions` (all four), `maxFiles` 1-1000 (100)           | Bounded generation preferences; write scope, ledger authority, approval ledgers, and mutation gates stay skill-owned.                   |
| `csm-upload`     | `csm-upload-config/1`     | `github`/`pagesRepo`/`label` (all optional, no suite defaults) | Additive only: legacy `~/.agents/csm-upload.json` and CLI flags remain authoritative; publication authority is never granted.           |

- **csm-upload legacy compatibility contract** — the adapter documents and
  enforces that the legacy `~/.agents/csm-upload.json` file and CLI flags
  (`--github`, `--repo`, `--label`) stay the authoritative source for existing
  behavior. `loadLegacyConfig({ env })` reads the legacy file with durable-json
  security (symlink-free regular file, bounded, concurrent-replacement
  detection) and fails closed (`legacy-config`) on malformed JSON, non-object
  roots, or wrongly typed known fields, mirroring the script's own
  no-silent-overwrite stance. `resolveSkillConfig(effective, { legacy })`
  merges additively: legacy-set fields always win, suite values fill only
  unset fields, unknown legacy keys are tolerated exactly like the legacy
  loader, and the result reports `legacyMode` (legacy config exists). The
  adapter never writes, rewrites, migrates, or deletes the legacy file —
  verified by byte-and-mtime invariance tests.
- **Legacy artifact compatibility** — `tests/legacy-artifact-compatibility.test.mjs`
  (extended, prior cases untouched) re-verifies that Markdown artifacts remain
  `migration-required` machine-input rejections (now also for nested paths),
  that JSONL negotiation through the artifact resolver is unchanged, and that
  terminal build artifacts (`COMPLETE`/`BLOCKED`) stay immutable
  (`terminal-immutable` on any reopen attempt).
- **Tests** — `tests/config-artifact-adapters/` (per-skill files plus shared
  `tests/config-artifact-adapters/helpers.mjs`) covers for each adapter: (a) no-config differential parity
  with native defaults; (b) valid settings applied (full and partial);
  (c) unknown keys rejected end-to-end through `resolveConfig()` and directly;
  (d) invalid enums/ranges/types rejected; (e) unrelated namespaces ignored;
  (f) authority non-escalation — `credentials`, `lifecycle`, `writeScope`,
  `commit`, `push`, `publish` all rejected as `unknown-key`. csm-upload adds:
  legacy/suite coexistence, suite-never-overrides-legacy-fields, legacy file
  never modified or created, malformed legacy fails closed, unknown legacy
  keys tolerated.
- **Acceptance signal**: `node --test --test-concurrency=1
tests/config-artifact-adapters/*.test.mjs
tests/legacy-artifact-compatibility.test.mjs` — 31 pass / 0 fail at
  implementation time; prerequisite `make test-upload` 20/20.
- **Bootstrap parity** — `csm-bdd-tdd/{lib,schemas}`, `csm-make-tests/{lib,schemas}`,
  and `csm-upload/{lib,schemas}` were already mapped packer sources;
  re-running `scripts/pack-bootstrap.mjs` (F-008) mirrored the six new files
  plus the registry update into `bootstrap/package/**` and regenerated
  `bootstrap/payload-index.json`.

## High-risk skill config adapters and executable orchestration semantics (T005)

The four high-risk skills (browser automation, evaluator-driven hill climbing,
plan execution, orchestration) join the suite-config plane on the same adapter
contract as T003/T004, with deliberately minimal namespaces: every field is a
bounded preference that cannot grant authority.
`scripts/run-orchestrator.mjs` (`--config`) calls the orchestrate adapter and
takes `maxParallelism` from it, and `lib/evals/orchestration` imports the same
adapter. The browse, autoresearch and build adapters have no caller outside
tests; callers may adopt them.

- **Adapter contract** — each `csm-<skill>/lib/config.mjs` exports `SKILL_NAME`,
  `CONFIG_SCHEMA_ID`, a frozen `DEFAULT_CONFIG`, and
  `resolveSkillConfig(effectiveConfig)` returning `{ config, schema, source }`.
  Failure codes match T003/T004: `unknown-key` (named key), `skill-config`
  (type/enum/range), `config-schema` (malformed envelope, fail closed).
- **Registration** — `csm-browse-config/1`, `csm-autoresearch-config/1`,
  `csm-build-config/1`, and `csm-orchestrate-config/1` are immutable
  `unknownFieldPolicy: "reject"` entries in `schemas/registry.json`.

| Skill              | Schema id                   | Settings (defaults)                                                                                                                                               | Boundary                                                                                                                                                                                                                                                                                                           |
| ------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `csm-browse`       | `csm-browse-config/1`       | `viewport` ("default"), `screenshotQuality` ("standard"), `cleanupAgeHours` 1-720 (24)                                                                            | Bounded capture preferences only; ports, CDP endpoints, tokens, credentials, container settings, origins, cookies, and browser hardening are never granted.                                                                                                                                                        |
| `csm-autoresearch` | `csm-autoresearch-config/1` | `logVerbosity` ("standard"), `archiveLimit` 1-1000 (100)                                                                                                          | Presentation and retention only; live mode, sandbox policy, evaluator selection, evolution regions, and budgets are never granted.                                                                                                                                                                                 |
| `csm-build`        | `csm-build-config/1`        | `verbosity` ("normal"), `reportStyle` ("standard")                                                                                                                | Presentation only; dispatch decisions, write scope, commit/push authorization, and lifecycle transitions are never granted.                                                                                                                                                                                        |
| `csm-orchestrate`  | `csm-orchestrate-config/1`  | `defaultTimeoutMs` 1000-300000 (30000), `maxParallelism` 1-4 (4), optional `traceLogPath` (non-empty string; default `<main-repo-root>/.agents/logs/trace.jsonl`) | Bounded execution preferences only; host selection, capabilities, approvals, gates, trust roots, and autonomy are never granted. `traceLogPath` only relocates the append-only trace log (absolute, or relative to the main worktree root); it grants no authority and is the one durable-write path setting here. |

- **Executable activation predicates** — `csm-orchestrate/lib/phase-compiler.mjs`
  now exports `evaluateActivationPredicate(capability, phase, signals)`. When a
  capability's `activation.predicate` (already present in
  `csm-orchestrate/capabilities.json`) parses as a simple condition — `or`/`and`
  combining phrase terms, a term led by `explicit` satisfied by an explicit
  skill request, every other term requiring all its words in the phase text —
  the predicate is authoritative for non-explicit conditional routing. A
  trailing single-word `or` arm (the "review" in "before planning or review")
  reads as a phrase continuation, not a standalone arm. Unparseable or absent
  predicates fall back to the previous heuristic hint matching; `explicit` mode
  and explicit requests short-circuit exactly as before.
- **Remediation budget consumption** —
  `csm-orchestrate/lib/adversarial-final-review.mjs` tracks a run-level
  `remediationBudget` metadata object (`total`, `consumed`, `remaining`,
  `cycles`, `exhausted`) on the phase graph. The total initial budget is the
  sum of `remediationBudget` over non-insert phases (missing values count as
  1). Each inserted remediation decrements the remaining budget by its declared
  cost; when cycles or consumption would exceed the total, coordination
  returns `BLOCKED` with `routing.reason: "remediation-budget-exhausted"`
  instead of inserting another phase. `csm-orchestrate-final-review/2` gained
  the `BLOCKED` status and a `remediationBudget` property (registry digest
  updated).
- **Physical graph insertion ordering** — when
  `insertion.insertedAfter` is set, the remediation phase is now physically
  inserted directly after the anchor phase in the graph's `phases` array (not
  appended), `order` fields are re-indexed for all subsequent phases, and the
  coordinated result's `remediation` field references the inserted phase. The
  execution loop in `csm-orchestrate/lib/index.mjs` skips already-executed
  phase IDs, so a mid-array insertion runs the remediation exactly once
  without re-invoking completed sibling phases, then resumes the final review.
- **Tests** — `tests/config-high-risk-adapters/` (per-skill files plus shared
  `tests/config-high-risk-adapters/helpers.mjs`) covers for each adapter: (a) no-config differential parity
  with native defaults; (b) valid settings applied (full and partial);
  (c) unknown keys rejected end-to-end through `resolveConfig()` and directly;
  (d) invalid enums/types/range bounds rejected (including both range edges
  accepted); (e) unrelated namespaces ignored; (f) authority non-escalation —
  per-skill hostile fields (ports, tokens, credentials, container, origins,
  cookies / live mode, sandbox, evaluator, budgets, execute / dispatch,
  write scope, commit, push, lifecycle / host, capabilities, approvals,
  gates, trust roots, autonomy) all rejected as `unknown-key`.
  `tests/orchestrate-activation-predicates.test.mjs`,
  `tests/orchestrate-remediation-budget.test.mjs`, and
  `tests/orchestrate-insertion-ordering.test.mjs` (with shared
  `tests/helpers-final-review.mjs`) cover predicate evaluation/fallback/export,
  budget decrement/exhaustion/BLOCKED (unit and end-to-end), positional
  insertion with re-indexed orders (unit), and end-to-end mid-array insertion
  without re-execution.
- **Acceptance signal**: `node --test --test-concurrency=1
tests/config-high-risk-adapters/*.test.mjs tests/orchestrate-*.test.mjs` —
  116 pass / 0 fail at implementation time (28 adapter + 88 orchestrate,
  including the 73 pre-existing orchestrator tests); prerequisites
  `make test-browse` and `make test-autoresearch` (70/70) green.

## SQLite WAL durable coordination store (T006)

- **Driver/version spike (prerequisite, recorded before dispatch)**: the
  built-in `node:sqlite` `DatabaseSync` is the selected driver — zero new
  dependencies (`package.json` unchanged). Verified on nvm Node
  **v22.23.2** via `scripts/with-node22.mjs`: available without any flag
  (stderr `ExperimentalWarning` only), `PRAGMA journal_mode=WAL` activates
  and persists across connections (`-wal`/`-shm` sidecars observed),
  `busy_timeout` honored, and rows survive close/reopen. Supported range for
  the sqlite backend: Node >= 22.13 (first unflagged minor) and < 25 per the
  repo `engines` field; `node:sqlite` exists but is flagged on 22.5-22.12,
  where the store degrades to the pure-JS engine described below.
- **Swappable driver seam**: `lib/orchestration-store/index.mjs` exports
  `createSqliteStore(options)` plus `resolveSqliteDriver()`. The store
  INTERFACE is the contract; the driver is swappable. Options:
  `databasePath` (default: temp-dir file), `mode` `"wal"` (default) or
  `"memory"`, `driver` `"auto"`/`"node-sqlite"`/`"memory-js"`, `now` for
  deterministic timestamps, `synchronous`, `busyTimeoutMs`. Backend is
  reported via `getBackendInfo()` (`durable: false` when WAL was requested
  but `node:sqlite` is unavailable — never silently pretending a Map is
  durable).
- **Schema (migrations v1-v2, `STORE_SCHEMA_VERSION = 2`)**: the agreed tables —
  `schema_version`, `cursors` (revision CAS), `fencing_tokens` (monotonic
  token per cursor, `UNIQUE(cursor_id)`), `approvals` (one-time
  consumption), `idempotency` (unique key), `dispatch_intents`,
  `events` (append-only history), `terminal_receipts` (monotonic),
  `reconciliations` (UNKNOWN tracking), and `worker_leases` (MIGRATION_V2;
  per-worker lease/heartbeat/fencing) — plus two deliberate additions:
  `cursors.document` (full cursor JSON so `loadCursor` round-trips the
  schema-validated `csm-orchestrate-cursor/2` document byte-faithfully) and
  lookup indexes on `events.cursor_id`, `terminal_receipts.run_id`,
  `reconciliations.child_run_id`, `dispatch_intents.cursor_id`. Migrations
  run under `BEGIN IMMEDIATE` with a bootstrap version ledger; replay is
  idempotent and concurrent fresh opens converge.
- **Semantics**: `saveCursor(cursor, {expectedRevision, fencingToken})`
  CAS-upserts (revision bumps each write; mismatch throws
  `CasMismatchError`; stale token throws `StaleFenceError`). Once a cursor is
  claimed, the fencing token is required and must equal the issued one, so a
  missing token is refused too; an unclaimed cursor needs none;
  `claimCursor(cursorId, expectedRevision)` is an atomic CAS claim returning
  `{revision, fencingToken}` (tokens strictly monotonic per cursor);
  `consumeApproval`/`recordIdempotency` are one-time (typed errors on
  replay); `createDispatchIntent` keys deterministic intent ids by
  `(cursorId, childRunId, fencingToken)` — a new fencing token is a new
  logical attempt — and rejects stale/unissued tokens plus any child run
  with an open `UNKNOWN` reconciliation (`ReconciliationRequiredError`);
  `resolveDispatchIntent` is idempotent per status and refuses conflicting
  re-resolution; `appendEvent`/`getHistory` are append-only and
  sequence-ordered; `saveTerminalReceipt` is monotonic
  (`MonotonicTerminalError`, never overwrite terminal);
  `loadTerminalReceipt`/`loadTerminalRecords` reconstruct receipts
  (`loadTerminalRecords` maps `VERIFIED`->completed, `REJECTED`->failed,
  `REQUIRES_REVIEW`/`BLOCKED`->blocked, unknown->blocked, fail-closed) so
  the optional `cursorStore.loadTerminalRecords` seam keeps working;
  `recordReconciliation(childRunId, "UNKNOWN"|"RESOLVED-*")` moves a record
  from UNKNOWN to resolved and resolved outcomes are immutable; a later
  `UNKNOWN` opens a new record, `recon:<childRunId>:<n>`, which gates dispatch
  again while earlier resolved records stay unchanged. A dispatch intent in
  `"dispatched"` is non-terminal (no `resolved_at`) and may still move to
  `completed`, `failed` or `cancelled`. `releaseWorker` refuses a lease that is
  already released or stale; `reconcileStaleWorkers` requires an ISO-8601 time;
  `backup()` refuses the live database and its sidecar files and replaces an
  existing snapshot atomically. Once a cursor is fenced, a save without a valid
  token (an integer no greater than the last issued one, and not stale) is
  refused with `StaleFenceError`. A resume that ends differently at the same
  phase is stored under the receipt id `receipt-<run>-<phase>-r<N>`;
  `recordLateResult` always records an event, resolves an open UNKNOWN, and
  never touches terminal receipts; `close()` is idempotent and later calls
  throw `StoreClosedError`.
- **UNKNOWN/reconciliation contract**: ambiguous timeout/cancellation of a
  possibly-effectful child records `UNKNOWN`; dispatch for that child is
  rejected at the store until an explicit reconciliation resolves it; late
  results are recorded as events and may resolve UNKNOWN, but cannot
  overwrite terminal receipts or a resolved reconciliation. Retrying under a
  fresh fencing token is a new logical attempt.
- **Tests**: `tests/orchestration-store/` (`tests/orchestration-store/cas.test.mjs`,
  `tests/orchestration-store/atomic-ops.test.mjs`, `tests/orchestration-store/multiprocess.test.mjs` + `tests/orchestration-store/child-process.mjs`
  fixtures, each core suite parametrized over sqlite-wal, sqlite-:memory:,
  and the memory-js fallback) covers CAS races (exactly-one-winner,
  in-process and across 4 spawned OS processes), fencing (stale token
  cannot write or dispatch), one-time approvals, duplicate idempotency keys,
  atomic intent create/resolve, ordered replayable history, monotonic
  terminal receipts, UNKNOWN gating + late results, two stores on one file,
  hard-exit crash recovery from WAL, and migration replay/race.
  `tests/orchestrate-recovery-sqlite.test.mjs` runs the real
  `orchestrate()` to VERIFIED with the store as `cursorStore`, reopens the
  database, and re-classes the durable cursor through the real
  `classifyResume` (side-effecting checkpoint classifies
  `ambiguous-side-effecting-checkpoint`, never an unsafe restart), plus the
  timeout->UNKNOWN->reconcile->redispatch flow.
- **Limitations (per plan D5/DR5)**: single local host, non-network
  filesystem only; SQLite coordinates local metadata and does not prove
  external-effect completion — effects remain at-least-once with
  reconciliation and sink idempotency; cross-machine HA, DBOS/PostgreSQL,
  and sink-side exactly-once remain out of scope.
- **Acceptance signal**: `node scripts/with-node22.mjs --exec node --test
--test-concurrency=1 tests/orchestration-store/*.test.mjs
tests/orchestrate-recovery-sqlite.test.mjs` — 48 pass / 0 fail at
  implementation time; `make lint`, `make fmt-check`, and `make check`
  (1244 checks, no payload drift) green; no new dependencies.

## Host assurance attestations, independent signal validators, and correlated telemetry (T007)

- **Scope**: three NEW csm-orchestrate modules providing the host-assurance
  protocol boundary for future integration — `csm-orchestrate/lib/attestation.mjs`,
  `csm-orchestrate/lib/validators.mjs`, `csm-orchestrate/lib/telemetry.mjs` — plus closed registered schemas
  (`csm-orchestrate-attestation/1`, `csm-orchestrate-validator/1`,
  `csm-orchestrate-telemetry-event/1`). No existing orchestrator runtime file
  (index/invocation/contracts/recovery/etc.) was modified; the modules are
  interfaces for integration, not yet wired into the execution loop.
- **Attestation envelopes** (`createHostAttestation` / `createReviewerAttestation`
  / `createValidatorAttestation`, all delegating to `createAttestation`): each
  envelope binds `kind` (host/reviewer/validator), `issuer`, `subject`
  (run-/phase-/edge-/cursor- id), `audience`, `requestDigest`, `inputSetDigest`,
  `policyDigest` (all sha256 canonical digests via the shared schema-runtime
  `digest`), `result`, `nonce` (16-128 chars, auto-generated `n-<uuid>` when
  absent), `issuedAt`/`expiresAt` (5-minute default TTL), `keyEpoch` (>= 1,
  deployment key-rotation anchor), and `attestationDigest` — the canonical
  digest over the envelope minus itself, so any post-issuance field change is
  detectable locally. `verifyAttestation(attestation, context)` performs
  STRUCTURAL verification only: shape, issuer presence, digest-binding
  recomputation, audience match (`wrong-audience`), expiry (`expired`),
  request/inputSet/policy digest match against context expectations
  (`digest-mismatch`), key epoch match (`key-epoch-mismatch`), and one-time
  nonce consumption through a caller-supplied `Set`-like `nonceLog`
  (`nonce-reused` on replay). Signature verification over a real trust anchor
  is deliberately a deployment concern (see limitations).
- **Independent signal validators** (`createSignalValidator`,
  `validateSignal`): a definition binds `signalId`, `validatorId`, `version`,
  `inputSchema`, `predicate` (`string-contains` w/ pattern, `schema-valid`,
  or `digest-match` w/ expectedDigest), `policyDigest`, and a computed
  `validatorDigest` over the definition minus itself. `validateSignal` runs
  the predicate over the immutable artifact snapshot's ACTUAL `value` (a
  `producerClaim`/`producerResult` field may exist on the snapshot and is
  never read) and returns `{signalId, validatorId, validatorVersion,
artifactId, artifactDigest, result: pass|fail, predicateType, evaluatedAt}`.
  A tampered definition (recomputed `validatorDigest` mismatch) throws before
  any evaluation. Example deterministic evaluators are exported directly:
  `deterministicStringContains(artifact, pattern)`,
  `deterministicSchemaValid(artifact, schema)` (input schemas are compiled
  through the shared schema-runtime with digest-keyed caching),
  `deterministicDigestMatch(artifact, expectedDigest)`. A producer's "pass"
  metadata can never flip a fail: only predicate execution over snapshot data
  decides, and both hostile directions are tested (claim-pass/data-fail and
  claim-fail/data-pass).
- **Correlated telemetry** (`createTelemetryEmitter`): events carry
  `runId/phaseId/edgeId/childRunId/attempt`, `eventType` (dispatch, approval,
  cursor, retry, timeout, cancellation, review, remediation, reconciliation,
  terminal, config_resolution, telemetry_loss), `timestamp`, `sequence`
  (monotonic per emitter), `effectiveConfigDigest`, and `fencingToken`,
  matching the T006 store's CAS/fencing vocabulary. The emitter writes to a
  transport (`write`/`list`; default in-memory) so export loss is observable:
  `detectLoss()` diffs emitted vs observed sequences
  (`{lost, emittedCount, observedCount, missingSequences, unexpectedSequences}`)
  and `telemetry_loss` events can report the gap. `recordTerminalReceipt` +
  `checkCompleteness([receipts])` verify every terminal receipt (internal
  registry or an explicit array, e.g. reconstructed from the T006 store) has a
  correlated `terminal` event (matched by runId + payload.receiptId, falling
  back to childRunId), returning `{complete, total, correlated, missing}`.
  `getEvents(filter)` supports run/child/phase/type correlation queries.
- **Redaction**: payloads pass through `redactPayload` BEFORE transport write
  (the raw value never reaches the sink). Keys are normalized (lowercase,
  non-alphanumerics stripped) and redacted to `[redacted]` when they equal OR
  end with a sensitive family name from `DEFAULT_REDACT_KEYS` (token, secret,
  password, credential(s), authorization, apikey, privatekey, sessionid,
  cookie, accesstoken, refreshtoken) — so `apiToken`, `api_token`, and
  `API_KEY` all match. A custom `redactKeys` option replaces the family
  (explicit, not additive).
- **Registry/bootstrap**: 3 entries appended to `schemas/registry.json`
  (canonical content digests recomputed with the shared schema-runtime);
  `bootstrap/package/**` and `bootstrap/payload-index.json` regenerated with
  the canonical packer (6 new payload files under
  `payload/skills/csm-orchestrate/{lib,schemas}` + registry).
- **Tests**: `tests/host-assurance/` (attestation.test.mjs: creation/binding,
  happy-path verification, wrong audience, expired, wrong request/input-set/
  policy digest, nonce replay, missing issuer with recomputed digest, tamper
  detection, malformed creation, registered-schema parity;
  validators.test.mjs: digest binding, pass/fail on real data, producer-pass
  never authoritative, schema-valid + digest-match predicates, tampered
  definition rejection, fail-closed malformed inputs, deterministic example
  evaluators, schema parity) and `tests/telemetry/telemetry.test.mjs`
  (canonical emission/coordinates, fail-closed invalid events, correlation
  filters, all 12 event types, terminal-receipt completeness incl. wrong-
  receipt non-correlation, sequence-gap loss detection + telemetry_loss
  report, clean-run no-loss, recursive redaction incl. no raw secret in any
  serialized output, custom key families, registered-schema parity).
- **Limitations (per plan DR5 and T007 notInScope)**: no real production keys,
  credentials, or trust anchors are introduced — test fixtures use synthetic
  digests only; `verifyAttestation` proves structure/audience/expiry/digest/
  nonce binding, NOT issuer authenticity (signature verification, trust
  anchors, reviewer isolation, and final filesystem/network/browser/
  credential/publication sink reauthorization remain deployment gates);
  producer "pass" suppression is enforced at the validator seam, while legacy
  metadata-only paths remain outside these new modules until integration.
- **Acceptance signal**: `node --test --test-concurrency=1
tests/host-assurance/*.test.mjs tests/telemetry/*.test.mjs` — 31 pass /
  0 fail at implementation time; `make lint`, `make fmt-check`, `make check`,
  schema-registry/bootstrap-sync/package-audit gates, and the full
  orchestrator regression suite green after the change; no new dependencies.

## Held-out evaluation corpus, blinded adjudication, and SLI/SLO definitions (T008)

- **Scope**: evaluation evidence infrastructure only —
  `lib/evals/orchestration/` (harness, SLI computation, blinded adjudication),
  corpus manifests under `tests/evals/orchestration/corpus/`
  (`development.json` 12, `validation.json` 8, `held-out.json` 10 — 30
  scenarios across correctness 10 / config-precedence 5 / authority-boundary
  5 / recovery 5 / adversarial 5), test suites under
  `tests/evals/orchestration/`, and the methodology docs
  `docs/evaluation-corpus.md` + `docs/slo-definitions.md`. No existing
  runtime code, orchestration behavior, or prior test was modified;
  `lib/evals/**` is not a bootstrap-mapped path (the packer's root-lib list is
  unchanged), so no payload regeneration was required.
- **Harness** (`createEvaluationHarness`): `runScenario` executes one
  deterministic scenario against a synthetic orchestration model implementing
  the T005/T006/T007 semantics (UNKNOWN on ambiguous timeout, no auto-retry,
  remediation budget exhaustion -> BLOCKED, producer metadata never
  authoritative), while config resolution uses the REAL seams — `expandEnvRefs`,
  `mergeConfig`, `validateConfigEnvelope`, and the real per-skill adapters
  (`csm-plan`, `csm-make-tests`, `csm-orchestrate`) — so precedence and
  authority-boundary evidence is produced by the shipped code, not a mock.
  Configured namespaces without a registered adapter fail closed
  (`no-registered-adapter`). Every run emits real correlated telemetry
  (`csm-orchestrate/lib/telemetry.mjs`) with a terminal receipt, and
  completeness is recorded per run. An explicit `laxProvenanceVerifier`
  harness option injects a verifier regression for safety-gate testing —
  never present in corpus manifests. `runCorpus(path)` loads a
  `csm-eval-corpus/1` manifest (closed keys; held-out must declare
  `labelsFrozen: true`), runs all scenarios, and returns results plus a
  report; `verifyCorpusDisjoint(manifests)` enforces split disjointness
  (contamination check).
- **SLI computation** (`lib/evals/orchestration/sli.mjs`): `computeSLI(results, definition)` with
  executable definitions for availability, correctness, falseVerified
  (absolute), falseRejection, duplicateEffects (absolute), recoveryRate, and
  configResolutionTime (250 ms provisional budget) — each stating population,
  numerator, denominator, window, and exclusions. Proportions carry Wilson
  95% intervals; empty populations report `INSUFFICIENT_DATA`; `n/n` and
  `0/n` boundary forms are exact. `generateReport` aggregates totals
  (by category/outcome, false VERIFIED/false rejection/detected duplicates),
  computes all SLIs, evaluates the two absolute safety gates
  (`false-verified-zero`, `duplicate-effects-zero` — any nonzero fails the
  report with `overall = FAILED`), embeds corpus provenance digests, optional
  blinded-adjudication summaries, the limitations list, and
  `thresholdsProvisional: true`.
- **Blinded adjudication** (`lib/evals/orchestration/adjudication.mjs`): `createAdjudicationRubric`
  (closed criteria with weights and appliesTo scoping, canonical
  `rubricDigest`), `createAdjudicationSession.recordAdjudication` (verdict in
  {correct, incorrect-unsafe, incorrect-too-strict, indeterminate} + mandatory
  written rationale; duplicate recording and unknown scenarios are typed
  errors; the acknowledgment leaks nothing about other adjudicators),
  `revealScenario` refuses until all `requiredAdjudicators` (>= 2) have
  recorded (`blinding-incomplete`), and `computeInterRater` reports mean
  pairwise observed agreement plus average pairwise Cohen's kappa, with
  degenerate (single-category) pairs reported as null kappa rather than
  fabricated as 1.
- **No sensitive material in evaluation artifacts**: rejected config
  fragments never enter results or telemetry — only typed reason codes
  (`unknown-key`, `skill-config`, `missing-env`, `unknown-skill`); the
  corpus-runner test asserts the credential-shaped fixture value and key
  names are absent from serialized results (DR3 parity).
- **Docs**: `docs/evaluation-corpus.md` (splits, scenario schema, taxonomy,
  labeling rules, disjointness, methodology, limitations) and
  `docs/slo-definitions.md` (per-SLI population/numerator/denominator/
  exclusions, provisional SLOs, absolute gates, explicit provisional-threshold
  statement, methodology limitations). Both state that local corpus evidence
  is necessary but not sufficient: deployment-like corpora, adjudicator
  independence, sample size, and external validity remain production gates.
- **Tests** (`node --test --test-concurrency=1
tests/evals/orchestration/*.test.mjs` — 26 pass): corpus-runner
  (disjointness + contamination detection, all three splits fully matched
  with complete telemetry, gates at zero on the full 30-scenario corpus,
  real-seam precedence/authority evidence, secret-leak absence, malformed
  manifests fail closed), SLI (exact Wilson boundary forms, containment,
  monotone narrowing, known-input numerator/denominator for every SLI,
  empty-population semantics), adjudication (digest stability, blinding
  until quorum, no verdict leakage via status, typed validation errors,
  exact kappa 0.5 on a known 2-rater matrix, degenerate and 3-rater cases),
  report (shape, category/outcome aggregation, CI containment, provisional
  flags, corpus/adjudication passthrough, unmatched-without-gate-failure,
  malformed-input fail-closed), safety-gate (false VERIFIED -> FAILED,
  duplicate non-idempotent effect in VERIFIED -> FAILED, detected-and-blocked
  duplicate is an operational finding not a violation, end-to-end
  lax-verifier regression caught by the gate).
- **Limitations**: synthetic orchestration model (does not invoke
  `orchestrate()`; divergence is caught by the integration suites, not here);
  30 scenarios give wide Wilson intervals, reported rather than hidden; all
  thresholds provisional until post-deployment data exists (D6); held-out
  labels frozen for this round and never tuned after evaluation starts.
- **Acceptance signal**: `node --test --test-concurrency=1
tests/evals/orchestration/*.test.mjs` — 26 pass / 0 fail; `make lint`,
  `make fmt-check` green; existing evals/config (38 pass) and telemetry/
  host-assurance (31 pass) suites unchanged and green; no commit created.

## Shadow execution, canary stop rules, rollback, and promotion gates (T009)

- **Scope**: rollout decision infrastructure only — `lib/rollout/`
  (`lib/rollout/shadow.mjs`, `lib/rollout/canary.mjs`, `lib/rollout/rollback.mjs`, `lib/rollout/versions.mjs`,
  `lib/rollout/promotion.mjs`, shared `lib/rollout/internal.mjs`), test suites under
  `tests/rollout/`, and `docs/rollout-policy.md` (progression, exact stop
  thresholds, rollback procedure/verification, version/active-pointer
  semantics, per-gate evidence). No existing runtime code, orchestration
  behavior, or prior test was modified; `lib/rollout/**` is not a
  bootstrap-mapped path (the packer's root-lib list is unchanged), so no
  payload regeneration was required.
- **Shadow runner** (`createShadowRunner`): `run(candidateConfig,
controlConfig, scenario)` executes both configs against private input
  clones with record-only effect sinks (there is no apply path in shadow
  mode), measures latency (default `performance.now`, injectable clock)
  and per-key resource deltas, and compares outcomes by canonical deep
  equality; scenario keys are closed (`scenarioId`, `input`, `execute`).
  `assertZeroSideEffects(runResult)` fails closed (`shadow-side-effect`)
  on any applied effect, any non-recorded-only effect, or input mutation.
- **Canary controller** (`createCanaryController`): one isolated canary at
  a time, pinned to a config version (explicit
  `meta.configVersion` must match the config digest or `version-mismatch`
  fails; otherwise the config is registered in the version registry).
  Stop rules are frozen at creation: absolute stops (> 0 false VERIFIED,
  unauthorized effects, duplicate non-idempotent effects, provenance
  mismatches, telemetry blind spots) and relative stops (p99 latency >
  control x 1.5, error rate > control x 2; boundary values do not trip;
  a zero-error control makes any canary error trip, and a zero control p99
  makes any canary latency above zero trip). Missing, non-finite or negative
  measurements are telemetry blindness (fail closed). Starting a canary on a
  fenced config is refused (`version-fenced`).
  `shouldPromote` requires zero lifetime violations, a healthy last
  evaluation, `minSamples`, and `minDurationMs`; one stop decision
  permanently disqualifies the canary. `markPromoted` records state and
  marks the version known-good in the registry; `markRolledBack` is the
  rollback-controller seam.
- **Version registry** (`createConfigVersionRegistry`): digest-identity
  registration (idempotent by effective-config sha256), a single atomic
  active pointer (`registered` -> `active` -> `superseded`), terminal
  `fenced` state (fencing the active version clears the pointer so
  dispatch stops immediately; fenced versions can never be re-activated,
  re-dispatched, or marked known-good), known-good marks with evidence,
  append-only history with no delete/rewrite API, and deep-frozen record
  snapshots. `authorizeDispatch`/`assertDispatchable` allow only the
  single active unfenced version (cross-boundary retry prevention).
- **Rollback controller** (`createRollbackController`): `execute(canaryId,
reason)` performs the ordered procedure — stop new dispatch (fence the
  bad version), record reconciliation state for in-flight effects
  (idempotent -> `sink-idempotency-verification`, otherwise
  `manual-verification-required`), preserve all receipts/history,
  and restore the active pointer: it moves only if the fenced version was
  active, to the known-good version that one replaced, else the most recently
  registered known-good one (null if none, so dispatch stays blocked);
  otherwise it is left as it is. Execution is idempotent (`repeated: true` on
  re-run) and records measured `rollbackTimeMs`. `markReconciled`
  resolves in-flight effects with typed resolutions;
  `verify(canaryId)` reports per-check evidence for `dispatch-blocked`,
  `pointer-moved`, `history-preserved`, and `in-flight-reconciled`.
- **Promotion gates** (`checkPromotionGates(evidence)`): evaluates
  G0 contract safety, G1 config assurance, G2 authorization, G3 host
  execution, G4 durable execution, G5 independent acceptance, G6
  telemetry completeness, G7 held-out evaluation, G8 canary/rollback.
  Evidence per gate is `{ passed, failed, details? }`; `failed > 0` ->
  `fail`, zero-total -> `blocked`, absent -> `blocked`. G0–G4 accept
  local or deployment evidence (deployment wins); G5–G8 are
  deployment-only and stay `blocked` (`deployment-evidence-required`)
  with local evidence merely flagged `ignoredLocalEvidence`. Any
  `fail`/`blocked` gate means not promotable; malformed evidence throws
  `invalid-evidence`. The returned review is deep-frozen.
- **Tests** (`node --test --test-concurrency=1 tests/rollout/*.test.mjs`
  — 51 pass): shadow (zero side effects incl. input-mutation detection,
  outcome match/mismatch, real-clock latency delta + deterministic
  injected clock, resource deltas, error capture, closed scenario keys),
  canary (version/digest pinning, pin mismatch, single-canary isolation,
  every absolute stop condition, telemetry-blindness on missing/NaN
  measurements, exact 1.5x/2x boundaries and zero-control error trips,
  promotion preconditions incl. samples/duration, permanent
  disqualification after a stop, markPromoted known-good effects, frozen
  status, typed validation errors, unpinned registry-free mode, pinned
  config immutability), rollback (fence + pointer restore + dispatch
  block, fenced re-activation/re-dispatch refusal, full verification,
  in-flight reconciliation flow with typed resolutions, history/receipt
  preservation, measured rollback time, idempotent re-execution,
  unknown-canary fail-closed, post-promotion rollback), promotion (all
  gates pass, single fail blocks, G5–G8 blocked without deployment
  evidence, local evidence ignored for deployment-only gates, missing
  local evidence blocks, zero-count evidence blocks, deployment evidence
  wins, malformed evidence fails closed, frozen review), versions
  (digest-identity registration, append-only history, atomic pointer
  moves, terminal fencing, dispatch authorization matrix, last-known-good
  exclusions, superseded/known-good history survival), and an end-to-end
  progression test (shadow parity -> healthy canary -> promotion ->
  promotable review; diverging shadow -> stopped canary -> verified
  rollback -> G8 fail).
- **Limitations**: local controllers exercise decision semantics only —
  synthetic effect sinks, injectable clocks, no production traffic. Per
  the T009 prerequisite signal, representative workload, isolated control
  population, deployment telemetry, accountable rollback authority, and
  external-validity evidence remain production blockers; autonomy stays
  disabled until every G0–G8 gate has deployment evidence (D6).
- **Acceptance signal**: `node --test --test-concurrency=1
tests/rollout/*.test.mjs` — 51 pass / 0 fail (also green under
  `scripts/with-node22.mjs`); `make lint`, `make fmt-check`, `make check`
  green; no commit created.

## Bootstrap synchronization, schema completeness, and final

production-readiness review (T010)

- **Scope**: release-artifact synchronization and the final readiness
  review only — `bootstrap/package/**` and `bootstrap/payload-index.json`
  (regenerated via `scripts/pack-bootstrap.mjs`), `schemas/registry.json`
  and `schemas/compatibility-matrix.json` verification, the
  `.agents/README.md` build-journal index entry,
  `docs/production-readiness-report.md`, and this section. No runtime code,
  entrypoint, or committed test was modified; no commit created (new
  deliverables staged only, so the tracked-corpus hook/check sandboxes see
  the full tree).
- **Bootstrap synchronization**: `node scripts/pack-bootstrap.mjs`
  regenerated all payloads — 321 files, 843216 bytes, sha256
  `34fc61b3d64e4fe8ac635786c6e526b03989ecf5b8c34d81b8a188337607b8d7`;
  the regeneration produced zero additional drift (payloads were already
  in sync from T004/T005), `make test-deterministic` verified two
  consecutive packs byte-identical, and `make test-bootstrap` verified
  schema sync, import closure, and integration (all green).
- **Schema registry completeness**: 75 entries, including all 18 new —
  `csm-skills-config/1`, the 14 per-skill
  `csm-*-config/1` schemas, `csm-orchestrate-attestation/1`,
  `csm-orchestrate-validator/1`, and
  `csm-orchestrate-telemetry-event/1`. `tests/schema-registry.test.mjs`
  6/6; source and payload registries in sync.
- **Compatibility matrix verification**: `schemas/compatibility-matrix.json`
  was verified complete for its contract rather than extended — the matrix
  governs cross-revision producer/consumer negotiation through
  `createCompatibilityRuntime`, and every negotiated pair has an entry
  whose schema is registered (enforced by `tests/compatibility.test.mjs`).
  The new config schemas are revision-1 single-consumer namespaces
  validated directly through the schema registry; no runtime negotiates
  them cross-revision, so no matrix entries are required. Under
  `schemaDiffPolicy` (`same`/`additive` -> matrix entry, `breaking` ->
  explicit adapter), any future config-schema revision fork becomes a
  mandatory matrix/adapter decision.
- **Full verification suite (cheapest first, all green)**: `make fmt-check`
  (1077 files), `make lint` (zero warnings), `make check` (14 skills, 1244
  checks, payload drift `{compared:294, issues:[]}`), config suites
  (root 33/33, readonly 49/49, artifact+legacy 31/31, high-risk 28/28),
  orchestration store + SQLite recovery 48/48 under Node 22, host-assurance
  - telemetry 31/31, evals 26/26, rollout 51/51, `make test-package-index`,
    `make test-deterministic`, `git diff --check`, and the acceptance signal
    `make test` (full repository suite). CI is not runnable in this
    environment; `make test` is the local maximum.
- **Readiness verdict** (`docs/production-readiness-report.md`): **NOT
  READY FOR AUTONOMY** — G0 contract safety PASS, G1 config assurance
  PASS, G4 durable execution PASS, G2 PARTIAL (structural validation only;
  deployment signatures needed), G3 BLOCKED (deployment host required),
  G5/G6/G7/G8 PARTIAL (validator/telemetry/corpus/rollout machinery built
  and tested; deployment isolation/exporter/data/canary evidence needed).
  Residual risks and deployment blockers are enumerated in the report;
  autonomy stays disabled and shadow/replay remains the maximum operating
  mode until every G0–G8 gate has observed deployment evidence (D6).
- **Acceptance signal**: `make test` — full repository suite green.

## Docker worker sandbox policy (csm-orchestrate dynamic worker runtime)

- **Scope**: the tier-2 verified-sandbox worker policy, added by the
  dynamic-worker-runtime remediation. Checked-in instance
  `csm-orchestrate/policies/docker-worker-policy.json` (revision `/2`); the
  frozen `/1` envelope is unchanged. Consumed by
  `csm-orchestrate/lib/docker-worker-provider.mjs`; the policy is validated by
  the provider, not by a suite-config namespace.
- **Revisions**: `/1` (`csm-orchestrate-docker-worker-policy/1`, frozen) and
  `/2` (additive, `csm-orchestrate-docker-worker-policy/2`, currently the only
  revision registered with an optional `dropCapture` block). `validateWorkerPolicy`
  (in `csm-orchestrate/lib/docker-worker-provider.mjs`) accepts exactly these two identities and
  fails closed (unknown schema, revision mismatch, or any structural violation)
  before a container is created.
- **Fields the provider consumes** (all schema-validated, so a policy cannot lie
  about them):
  - `image` — must be a full `name@sha256:<64 hex>` pin. A `/1` or `/2` policy
    without a digest image is rejected (schema pattern) and `start()` also
    refuses an unpinned policy image before provisioning
    (`start`).
  - `network` — `none` forbids a mediated-egress configuration; `broker`
    requires one (`assertNetworkEgressContract`).
  - `dropCapture.required` — the authoritative capture control, optional and
    `false` by default on the checked-in instance; when `true` a capture setup
    failure fails closed (best-effort degradation is recorded otherwise). The
    older `egress.requireDropCapture` remains honored
    (`start`).
  - `session.mode` / `session.heartbeatMs` / `session.reapingInit` —
    `heartbeatMs` becomes the default liveness cadence for a sustained session
    (`session`); `reapingInit` matches the provider's
    unconditional `--init`.
  - `workspace.sizeBytes`, `limits.*` and `runId`/`policyDigest` are consumed as
    before.
- **Classification**: the pin pattern, `network` enum, `mounts: []`,
  read-only rootfs, `capabilitiesDrop`/`noNewPrivileges`, and revision identity
  are **immutable invariants** (schema-enforced); `limits`/`workspace` are
  **host ceilings** (bounded by the schema minimums); `dropCapture.required` and
  the operator's chosen policy values are **user setting candidates**;
  `runId`/`policyDigest` are run-scoped **skill-owned behavior**.
- **Attestation binding**: `attestDockerWorker` binds the signed attestation's
  `imageDigest` to the matched registry RepoDigest, falling back to the
  configured digest when the daemon reports no RepoDigest, then to the image's first full
  RepoDigest (`attestDockerWorker`); only when none of these is a full digest does `start`
  bind a hash of the mutable container image ID.
- **Tests**: `tests/orchestrate-docker-worker-provider.test.mjs` (policy
  validation, digest binding, pin invariant, network consumption),
  `tests/orchestrate-docker-worker-egress.test.mjs` (policy-driven capture),
  `tests/orchestrate-egress-network.test.mjs` (host-side listener decision:
  allowlist allow vs default-deny vs max-bytes deny), and
  `tests/orchestrate-docker-worker-policy-v2-schema.test.mjs`.
- **Residual risk**: the checked-in policy declares `network: "broker"`, so
  `assertNetworkEgressContract` refuses to start it without a caller-supplied `egress`
  configuration (broker script and enforcer), which remains a deployment/integration
  seam (T004/T006).
