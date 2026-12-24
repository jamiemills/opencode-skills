# .agents/ — process artifacts index

## Durable Artifact Identity

Instruction-led durable artifacts use a validated immutable run ID, generated once per invocation or supplied explicitly, in addition to date and normalized slug. Canonical paths are `<date>-<slug>-<run-id>-<artifact-type>`. The run ID binds the git root, slug, and artifact type; date/slug alone never establish ownership. Only an exact owner-matching nonterminal artifact may resume. Terminal artifacts are immutable and replacement, deletion, renaming, and mutable `latest` aliases are refused. Same-day duplicate slugs require a new run ID, while legacy date/slug artifacts remain read-only history. Delegated research is written only by csm-deep-research; parent skills record and verify the exact handoff path but do not write, rename, delete, or replace delegated artifacts. csm-review-python exclusively owns its doctrine report.

Index of CSM process artifacts. One line per artifact: date, goal, status
(`superseded-by` only where applicable).

## plans/

- `2026-08-03-comprehensive-readme-csm.md` — 2026-08-03 — rewrite the repo README as a progressive-disclosure index — status: complete (dispatched 2026-08-19 by user direction lifting the T007 deferral; deliverable already satisfied by later README rewrites, verified against this plan's criteria with zero corrective edits)
- `2026-08-03-csm-grill-skill-csm.md` — 2026-08-03 — create the csm-grill skill — status: complete
- `2026-08-03-csm-grill-brief-conformance-csm.md` — 2026-08-03 — align csm-grill brief output with csm-plan consumption — status: complete
- `2026-08-15-csm-review-skill-csm.md` — 2026-08-15 — create the csm-review skill — status: complete
- `2026-08-15-csm-review-write-discipline-csm.md` — 2026-08-15 — harden csm-review report write discipline — status: complete
- `2026-08-15-csm-suite-improvements-csm.md` — 2026-08-15 — suite-wide improvements (performance baseline + review follow-ups) — status: complete
- `2026-08-15-csm-tmux-bootstrap-csm.md` — 2026-08-15 — detached-tmux bootstrap for the orchestration skills — status: complete
- `2026-08-16-coherence-followups-hook-rollout-csm.md` — 2026-08-16 — suite-coherence follow-ups (staged snapshots, multi-user hardening, hygiene) plus authorized pre-commit hook rollout — status: complete
- `2026-08-16-skills-remediation-csm.md` — 2026-08-16 — remediate the 77 findings of the 2026-08-15 skills review (10 phases, T001–T014) — status: complete
- `2026-08-16-suite-coherence-contracts-csm.md` — 2026-08-16 — suite coherence via executable contracts (7 tasks, P1-P4) — status: complete
- `2026-08-17-agent-agnostic-installable-skills-csm.md` — 2026-08-17 — make the eight skills installable without cloning this repository — status: complete (closed as superseded; superseded-by `2026-08-18-universal-agent-skills-bootstrap-csm.md`)
- `2026-08-18-agent-agnostic-url-npx-bootstrap-csm.md` — 2026-08-18 — one-URL npx-driven bootstrap for the skills collection — status: complete (closed as superseded; superseded-by `2026-08-18-universal-agent-skills-bootstrap-csm.md`)
- `2026-08-18-remaining-active-suite-work-csm.md` — 2026-08-18 — execute the four active remaining-suite-work tasks (CDP auth, legacy retirement, test tiers, refinements) — status: complete
- `2026-08-18-remaining-suite-work-csm.md` — 2026-08-18 — remaining non-installer suite work (CDP auth, legacy retirement, test tiers, refinements) — status: complete (closed as superseded; superseded-by `2026-08-19-consolidated-remaining-work-csm.md`; deferred records moved to the consolidated plan)
- `2026-08-18-universal-agent-skills-bootstrap-csm.md` — 2026-08-18 — any-agent skills bootstrap via one URL with a signed payload manifest — status: complete
- `2026-08-19-consolidated-remaining-work-csm.md` — 2026-08-19 — consolidate remaining work (payload refresh, CDP-auth residuals, pre-release readiness, stale-plan closure) — status: complete (closed as superseded 2026-08-20; superseded-by `2026-08-20-t010-t011-csm.md`; T001-T004/T012 done in-suite, T010/T011 completed by the combined plan; T005-T009 deferred records live in `.agents/docs/deferred.md`)
- `2026-08-20-embrace-journal-learnings-csm.md` — 2026-08-20 — embrace journal learnings — status: complete (closed as superseded 2026-08-20; superseded-by `2026-08-20-t010-t011-csm.md`; T001-T007 executed as J1-J7 by the combined plan)
- `2026-08-20-t010-t011-csm.md` — 2026-08-20 — execute the consolidated plan's T010 (68 review findings) + T011 (7 journal-learnings tasks) in one build — status: complete (16/16 tasks; check-suite 621 -> 618 checks; deferred records in `.agents/docs/deferred.md`)
- `2026-08-20-skill-suite-efficiency-resilience-csm.md` — 2026-08-20 — skill-suite efficiency and quota resilience — status: complete
- `2026-08-20-cache-token-efficiency-csm.md` — 2026-08-20 — cache maximization and token efficiency (research operationalized) — status: complete
- `2026-08-20-csm-deep-research-skill-csm.md` — 2026-08-20 — build the csm-deep-research skill (grill->plan->build, 5 phases, hostile review) — status: complete
- `2026-08-20-oxlint-lefthook-precommit-csm.md` — 2026-08-20 — oxlint + lefthook pre-commit gate + pnpm-only installs — status: complete
- `2026-08-20-lint-strictness-enforcement-csm.md` — 2026-08-20 — lint strictness: fix 979 warnings, .oxlintrc.json quality bar, three-layer enforcement — status: complete
- `2026-08-23-csm-ddd-skill-csm.md` — 2026-08-23 — build the csm-ddd skill (DDD repository analyzer) — status: complete
- `2026-08-23-csm-plan-build-ddd-intake-csm.md` — 2026-08-23 — make csm-plan/csm-build optionally consume csm-ddd artifacts via input triage — status: complete
- `2026-08-20-deep-research-browse-fallback-csm.md` — 2026-08-20 — csm-deep-research fallback to csm-browse when pages need a browser — status: complete
- `2026-08-20-tdad-verification-machinery-csm.md` — 2026-08-20 — TDAD phase 1 verification machinery in csm-build — status: ready (not started)
- `2026-08-21-deep-research-commit-on-save-csm.md` — 2026-08-21 — csm-deep-research commit-at-SAVED flow — status: complete
- `2026-08-21-review-remediation-csm.md` — 2026-08-21 — remediate the 2026-08-21 audit findings — status: complete
- `2026-08-22-csm-make-tests-skill-build-csm.md` — 2026-08-22 — build the csm-make-tests skill — status: complete
- `2026-08-22-csm-python-doctrine-review-skill-build-csm.md` — 2026-08-22 — build the csm-review-python skill — status: complete
- `2026-08-23-fix-high-medium-findings-csm.md` — 2026-08-23 — fix all high and medium findings from the 2026-08-23 review (22 tasks) — status: in_progress
- `2026-08-23-tackle-remaining-review-findings-csm.md` — 2026-08-23 — tackle the remaining low and info findings from the 2026-08-23 review — status: ready; decisions recorded
- `2026-08-24-remove-token-efficiency-csm.md` — 2026-08-24 — remove the token-efficiency flag, gate, fixtures, tests, and live documentation — status: ready
- `2026-08-24-optional-progress-tracker-csm.md` — 2026-08-24 — add an optional horizontal progress tracker to every skill except upload and browse — status: ready
- `2026-08-24-ddd-clean-code-csm-gates-csm.md` — 2026-08-24 — conditionally apply DDD and clean-code design gates in csm-plan/csm-build — status: ready
- `2026-08-24-improve-csm-deep-research-skill-csm.md` — 2026-08-24 — improve csm-deep-research evidence contract and corpus validation — status: complete
- `2026-08-24-agent-harness-remediation-csm.md` — 2026-08-24 — remediate agent-harness, skills-framework, lifecycle, runtime, packaging, evaluation, documentation, and CI findings — status: complete
- `2026-08-25-hardening-remediation-csm.md` — 2026-08-25 — remediate security, concurrency, artifact, browser/upload, CI, and release-trust findings — status: complete
- `2026-08-25-json-only-rendered-skill-outputs-csm.md` — 2026-08-25 — implement JSON-only skill outputs with compatibility-controlled Markdown/HTML projections — status: in progress (T023 contract/bootstrap synchronization)
- `2026-08-26-json-migration-hardening-remediation-csm.md` — 2026-08-26 — harden JSON migration consumer edges, integrity, concurrency, and final evidence — status: in progress
- `2026-08-23-autoresearch-evaluator-csm-csm.md` — 2026-08-23 — implement the agreed autoresearch evaluator CSM skill — status: ready
- `2026-08-27-csm-orchestrate-csm.json` — 2026-08-27 — implement csm-orchestrate outer-loop controller — status: ready
- `2026-08-27-csm-orchestrate-remediation-csm.json` — 2026-08-27 — remediate csm-orchestrate approach-review findings — status: complete
- `2026-08-28-min-viable-autonomy-csm.json` — 2026-08-28 — minimum viable safe autonomy for csm-orchestrate — status: complete
- `2026-08-28-autonomy-safety-hardening-csm.json` — 2026-08-28 — close autonomy safety gaps from adversarial research — status: ready
- `2026-08-29-findings-human-rendering-csm.json` — 2026-08-29 — complete human-facing csm-review findings Markdown/HTML projections — status: ready
- `2026-08-29-progress-tracking-runtime-csm.json` — 2026-08-29 — implement default-on cross-skill progress and orchestrator aggregation — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-08-29-all-human-rendering-optionals-csm.json` — 2026-08-29 — complete optional human rendering and projection follow-ups — status: quarantined (copied application-root plan; preserved pending provenance review)
- `2026-08-29-complete-progress-tracking-csm.json` — 2026-08-29 — complete progress tracking across skills, orchestration, and persistence — status: quarantined (copied application-root plan; preserved pending provenance review)
- `2026-08-29-durable-progress-persistence-csm.json` — 2026-08-29 — add durable browser-local progress persistence — status: quarantined (copied application-root plan; preserved pending provenance review)
- `2026-08-29-orchestrator-progress-model-csm.json` — 2026-08-29 — separate task, invocation, attempt, telemetry, and aggregate progress — status: retained historical complete plan
- `2026-08-29-progress-artifact-reconciliation-csm.json` — 2026-08-29 — reconcile copied progress artifacts and execution-root provenance — status: indexed successor/reconciliation plan
- `2026-08-29-progress-tracking-implementation-csm.json` — 2026-08-29 — implement progress tracking in the application checkout — status: superseded by `2026-08-30-progress-followups-csm.json` (terminal blocked history retained)
- `2026-08-29-skill-progress-tracking-csm.json` — 2026-08-29 — add default-on progress tracking to catalog skills — status: retained historical complete plan
- `2026-08-30-progress-followups-csm.json` — 2026-08-30 — close remaining progress-tracking operational gaps — status: superseded by `2026-09-04-skill-progress-tracker-enforcement-csm.json` (T004 outcome preserved; remaining tasks covered by the successor plan)
- `2026-08-30-patch-reliability-csm.json` — 2026-08-30 — prevent recurring patch-context failures with fail-closed editing guidance and contract tests — status: indexed active plan
- `2026-08-30-remove-opencode-csm.json` — 2026-08-30 — initial no-OpenCode executor replacement plan — status: superseded by `2026-08-30-remove-opencode-proper-csm.json`
- `2026-08-30-remove-opencode-proper-csm.json` — 2026-08-30 — implement no-OpenCode csm-orchestrate execution with original-goal parity — status: complete
- `2026-08-31-build-all-orchestrate-adapters-csm.json` — 2026-08-31 — build csm-build, csm-browse, and csm-autoresearch adapters with full orchestration proof — status: indexed active plan
- `2026-08-31-complete-all-orchestrate-adapters-csm.json` — 2026-08-31 — complete all remaining orchestrator adapters and release gates — status: ready
- `2026-08-31-remediate-browser-sandbox-release-blockers-csm.json` — 2026-08-31 — remediate browser and sandbox release blockers — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-08-31-unblock-orchestrator-release-evidence-csm.json` — 2026-08-31 — unblock orchestrator release evidence — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-08-31-docker-host-attested-sandbox-csm.json` — 2026-08-31 — implement Docker host-attested generated sandbox — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-08-31-lean-mvp-orchestrator-release-build-csm.json` — 2026-08-31 — execute lean orchestrator release build — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-09-01-close-live-evidence-ci-csm.json` — 2026-09-01 — close live evidence and CI gates — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-09-01-minimum-unblock-csm.json` — 2026-09-01 — minimum persisted-review and CI unblock — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-09-01-production-evidence-boundaries-csm.json` — 2026-09-01 — repair production evidence boundaries — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-09-02-ci-runner-unblock-csm.json` — 2026-09-02 — unblock required CI runner gates — status: in_progress
- `2026-09-03-ci-blockers-followup-csm.json` — 2026-09-03 — finish default-suite and adapter cleanup blockers — status: blocked (stale blockers cleared 2026-09-05; superseded by orchestrate-release-completion)
- `2026-09-03-npm-audit-ci-resilience-csm.json` — 2026-09-03 — add bounded npm audit retry resilience — status: superseded by `2026-09-04-replace-npm-audit-ci-gate-csm.json` (retries disproven by run 33833838983)
- `2026-09-04-replace-npm-audit-ci-gate-csm.json` — 2026-09-04 — replace npm audit CI gate with fail-closed pinned OSV audit — status: complete (run 33903446355 green on 0ec452a)
- `2026-09-04-skill-progress-tracker-enforcement-csm.json` — 2026-09-04 — enforce skill progress tracker records — status: complete (CI run 33928035357 / fa79f36 fully green)
- `2026-08-27-all-skills-config-production-assurance-csm.json` — 2026-08-27 — build all-skills configuration and production assurance — status: ready
- `2026-09-05-orchestrate-release-completion-csm.json` — 2026-09-05 — complete remaining orchestration release work (T001-T005) — status: in progress (T001-T005 executed; closure CI pending)
- `2026-09-05-defrelease-autonomy-gates-csm.json` — 2026-09-05 — prepare and gate DEF-RELEASE publication + autonomy promotion (T001-T007) — status: ready
- `2026-09-06-progress-movement-fixes-csm.json` — 2026-09-06 — plan + build (COMPLETE): mid-run percentage movement, persisted progress artifacts, rollup telemetry registration, render-on-change — status: reference
- `2026-09-06-orchestrate-skill-dispatch-enforcement-csm.json` — 2026-09-06 — plan + build (ready): skill-first dispatch enforcement in csm-orchestrate — status: reference
- `2026-09-06-parallelism-conflict-free-change-set-csm.json` — 2026-09-06 — plan (ready, NOT_STARTED) for csm-orchestrate: 11 tasks / 3 batches implementing the consolidated parallelism change set (S1-S9) with worktree execution, same-commit regen, and acceptance checks A-F — status: reference
- `2026-09-06-orchestrate-request-intake-router-csm.json` — 2026-09-06 — plan (ready, NOT_STARTED) implementing research 4e0f5da phases 1-3: request/1 envelope + intake switch, verb router deriving signals, bounded env-gated csm-build agent-session executor (T001-T007) — status: reference
- `2026-09-12-dynamic-worker-runtime-csm.json` — 2026-09-12 — plan (23 tasks across 6 phases; COMPLETE 2026-09-13, reconciled by closure T001: T014/T015/T016/T017/T021 delivered by successors 2026-09-13 broker-completion + gap-remediation; control cursor terminal): dynamic-worker runtime from the agreed grill approach (versioned contracts/capabilities, wired concurrency, worker observability + on-demand reducer, worker lease/heartbeat, hybrid validated scheduler, build-shaped sandbox + mediated egress broker with immutable logging + hardened worktree + thin child-side entry + prototype gate); hard-gated by spikes T001/T002 — status: complete
- `2026-09-12-dynamic-worker-runtime-broker-upstream-csm.json` — 2026-09-12 — plan (superseded by broker-completion; built cycle 3: T002/T003/T007 complete, T004 core landed (dual-homed broker + drop sourcing + provider wiring); T001/T008/T009 partial): 10 tasks — superseded — status: reference
- `2026-09-13-dynamic-worker-runtime-broker-completion-csm.json` — 2026-09-13 — plan (superseded/terminalized by gap-remediation; built cycle 1: T004/T005 complete; remainder delivered by gap-remediation): 6 tasks — status: reference
- `2026-09-13-dynamic-worker-runtime-gap-remediation-csm.json` — 2026-09-13 — plan (COMPLETE 2026-09-13: all 8 tasks delivered and verified; payload regen + determinism proof; docs/ledger refreshed; see gap-remediation completion record): 8 tasks — status: complete
- `2026-09-13-dynamic-worker-runtime-closure-csm.json` — 2026-09-13 — plan (COMPLETE + DELIVERED 2026-09-13; closure loop: T001-T012 built + reviewed across two iterations, F1-F6 resolved; committed + pushed origin/main; CI run 34773570070 success; final validation delivered, non-blocking residuals N2/N5): 12 tasks — lineage closure, broker least-privilege, live default-path e2e, policy/egress contract, crash-path telemetry flush, flake elimination, collectDrops hardening, independent re-review, durable delivery, lineage reconcile, AC10 prototype gate, non-blockers — status: complete
- `2026-09-13-dynamic-worker-runtime-final-residuals-csm.json` — 2026-09-13 — plan (built 2026-09-13: N5 broker-container relay, T006 drop-probe build serialization, deferred external trust anchor + final-sink re-authorization (g3-ruling), Anthropic version-qualified field mapping, worktree-hygiene guard): 5 tasks — status: reference
- `2026-09-14-dynamic-worker-runtime-compliance-remediation-csm.json` — 2026-09-14 — plan (COMPLETE 2026-09-14: live periodic re-attestation (AC6), live trust-anchor final-sink re-authorization with recorded OS-user-bound domain, isolation-gate refusal for unknown isolation regardless of adapter shape, status docs corrected): 4 tasks — status: complete
- `2026-09-14-dynamic-worker-runtime-final-work-csm.json` — 2026-09-14 — plan (COMPLETE 2026-09-14: thin child entry wired on a shipped path, host-dispatch isolation seam closed, evidence-bound isolation, deterministic decision-gate evidence, RepoDigests quirk handled, independent re-review, perf baseline, Anthropic re-verification check, worktree-hygiene remedy): 9 tasks — status: complete
- `2026-09-14-dynamic-worker-runtime-nonblocker-cleanup-csm.json` — 2026-09-14 — plan (COMPLETE 2026-09-14: N1 evidence-kind allowlist + provider-verifier precedence, N4 CLI thin-worker driver test, N6 pathless decision-gate no-rewrite, N7 registered decision-gate/prototype-gate/perf-baseline schemas): 4 tasks — status: complete
- `2026-09-14-dynamic-worker-runtime-remainder-closure-csm.json` — 2026-09-14 — plan (COMPLETE 2026-09-14: host-external anchor scope decision recorded, writable-parallel deferral + guard, provider-verifier reachability, opt-in live evidence, documented thin-entry packaging, independent final review, perf trend, mapping gate, hygiene, plus T010 per-node bounded child ids): 10 tasks — status: complete
- `2026-09-19-csm-browse-daemon-flake-csm.json` — 2026-09-19 — plan (ready, NOT_STARTED): fix the flaky/hanging csm-browse daemon unit test that hung CI — 4 tasks: reproduce+root-cause, deterministic daemon exit on CDP disconnect, leak-proof/bounded test harness, repetition+concurrency stress proof; no protocol change; worktree-isolated — status: reference
- `2026-09-14-csm-completion-fixes-csm.json` — 2026-09-14 — plan (ready, NOT_STARTED; from the agreed csm-grill approach): 13 tasks across 6 file-disjoint groups — in-loop completion enforcement for csm-build/csm-plan/csm-review/csm-orchestrate via a binding per-cycle independent evaluator + additive /2 schemas (typed supersession, terminal superseded) + dual-revision readers across ALL consumers + goal-owned corpus migration + evaluator spike/fallback + serialized payload regen (T011/T012); NON-DISRUPTIVE (worktree-isolated; /1 frozen; per-run-local, no global lock) and parallel-friendly for csm-build — status: reference
- `2026-09-12-dynamic-worker-runtime-egress-credentials-csm.json` — 2026-09-12 — plan (in_progress, CHECKPOINT cycle 1; T004 partial: credential injection + drop-record API; superseded by broker-upstream): 7 tasks — driver two-run resume + width assertions, thin adapter registration + dispatch, complete egress credential injection + drop capture + broker egress network, live egress telemetry wiring, decision gate + isolation matrix, orphan wiring + reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-network-enforcement-csm.json` — 2026-09-12 — plan (in_progress, CHECKPOINT cycle 1; T004 partial: proxy-only internal network enforcement; superseded by egress-credentials): 7 tasks — driver two-run resume + width assertions, thin adapter registration + dispatch, complete egress network enforcement (proxy-only + credentials + drop capture), live egress telemetry wiring, decision gate + isolation matrix, orphan wiring + reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-egress-live-csm.json` — 2026-09-12 — plan (in_progress, CHECKPOINT cycle 1; T004 partial: durable externally-anchored egress chain; superseded by network-enforcement): 7 tasks — driver two-run resume + width assertions, thin adapter registration + dispatch, complete egress broker (network enforcement + credentials + durable anchored chain), live egress telemetry, decision gate + isolation matrix, orphan wiring + reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-docker-network-csm.json` — 2026-09-12 — plan (in_progress, CHECKPOINT cycle 1; T004 Docker provider + T005 re-attestation complete, hardened; superseded by egress-live): 9 tasks — driver two-run resume + width assertions, thin adapter registration + dispatch, build-shaped Docker provider, periodic re-attestation, complete egress broker (network enforcement + credentials + durable anchored chain), live egress telemetry, decision gate + isolation matrix, orphan wiring + reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-sandbox-remaining-csm.json` — 2026-09-12 — plan (in_progress, CHECKPOINT cycle 1; T003 partial; superseded by docker-network): 9 remaining tasks — driver two-run resume + width assertions, thin adapter registration, build-shaped Docker provider, periodic re-attestation, complete egress broker (network enforcement + credentials + durable anchored chain), egress telemetry wiring, decision gate + isolation matrix, orphan wiring + reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-iteration-2-csm.json` — 2026-09-12 — plan (in_progress, CHECKPOINT cycle 3; superseded by sandbox-remaining): T002 complete, egress broker core landed, T001/T003/T007/T008 partial): iteration-2 completion of the dynamic-worker runtime — acceptance tests, thin adapter, tier-2 sandbox + re-attestation + egress broker, decision gate, orphan wiring, reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-sandbox-egress-csm.json` — 2026-09-12 — plan (superseded by iteration-2; T003 complete, T001/T002/T010 partial): 12 remaining tasks — driver resume/render + dynamic tests, multi-process lease + worker-lease-held tests, build-shaped Docker provider, periodic re-attestation, mediated egress broker + telemetry, decision gate + isolation matrix, thin adapter registration, driver maxParallelism test, full orphan wiring, claim reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-final-gaps-csm.json` — 2026-09-12 — plan (in_progress, CHECKPOINT cycle 1; sustained heartbeat + driver dynamic/config flags landed, T001/T002/T003 partial): final gaps after the second adversarial review — 12 tasks: driver resume/render test, driver dynamicProposal exposure, multiprocess lease test + sustained heartbeat, build-shaped Docker provider, periodic re-attestation, mediated egress broker + telemetry, decision gate + isolation matrix, thin adapter binding, driver config, full orphan wiring, status reconciliation — status: reference
- `2026-09-12-dynamic-worker-runtime-remaining-csm.json` — 2026-09-12 — plan (superseded by broker-upstream; ready, NOT_STARTED): remaining work after the completion-build adversarial review — 13 tasks: repair the T003 driver race + driver-level resume/render test, reconcile the findings ledger, integrate the scheduler and worker leases into the live loop, implement tier-2 sandbox + re-attestation + mediated egress broker + decision gate, bind the thin adapter, thread driver config, broaden the orphan-test assertion, and record the regen/commit proof — status: reference
- `2026-09-12-dynamic-worker-runtime-completion-csm.json` — 2026-09-12 — plan (superseded by broker-upstream; ready, NOT_STARTED): complete the dynamic-worker runtime after the drift-build adversarial review (9 done, 4 partial, 10 incomplete) — 16 tasks: integrate scheduler/events/reducer/leases/hooks into the live loop, implement tier-2 sandbox + re-attestation + mediated egress broker + decision gate, decide writable concurrency, record regen proof, bind the thin adapter, thread driver config, and correct the partial claims (config inventory v2, orphan-test assertion, AGENTS.md planned-tense, findings ledger) — status: reference
- `2026-09-12-dynamic-worker-runtime-drift-remediation-csm.json` — 2026-09-12 — plan (superseded by broker-upstream; ready, NOT_STARTED): remediate the drift found by two independent adversarial reviews of the dynamic-worker build — 23 tasks integrating the unwired runtime (scheduler through executeNode, worker event emission, reducer/renderer, per-worker leases, all 7 hooks), implementing tier-2 sandbox + periodic attestation + mediated egress broker with anchored log, honoring the T001/T002 spike decisions, and closing orphan-test/version/doc/decomposition drift — status: reference

- `2026-09-19-jev-optin-csm.json` — 2026-09-19 — plan (ready, NOT_STARTED; csm-plan/1): single all-phase plan for the optional, user-initiated Jev typed-decision layer (13 decisions D1-D13; 23 tasks T001-T023 across P1 foundation/shadow, P2 live opt-in + guarded routing, P3 full apply + advisory breadth, P4 hardening/observability); incorporates the 2026-09-19 re-validation adaptations (requestDigest :872, capabilities/3 + revision-aware loader, request/2 + dual-accept intake, registry/compatibility-matrix, decision-points.json packing, .agents/decisions/ index class, extended never-Jev boundary) — status: ready

- `2026-09-19-instruction-budget-talk-csm.json` — 2026-09-19 — plan ()(complete; csm-plan/1): removed the instruction/harness triggers that make CSM agents editorialise about budgets/context exhaustion/prompt length, without weakening real limits — 8 tasks: de-trigger AGENTS.md "Compaction and history", remove csm-review's "≈16k tokens", rename csm-bdd-tdd "Context Budget Rules", reclassify context-length-exceeded as harness-managed (boilerplate + csm-build + csm-plan + resume-semantics), add docs/context-management.md harness guidance, a no-budget-priming regression test, regeneration, and final verification; grounded in the 2026-09-19 instruction-budget-talk research — status: ready
- `2026-09-19-action-traces-cleanup-csm.json` — 2026-09-19 — plan (complete; csm-plan/1): 8 tasks added UTC-stamped action/decision traces, a .agents/logs index class, a durable temp/worktree registry, a fail-closed cleanup command (dry-run default), a UTC enforcement test, docs, Makefile wiring, and regen — status: complete

- `2026-09-19-shared-trace-log-csm.json` — 2026-09-19 — plan (complete; csm-plan/1): made traces go to ONE shared per-repo log that is concurrency-safe, worktree-independent (survives worktree closure), and loss-less, and make the temp/worktree registry lock-free with no lost entries — 7 tasks: a git-common-dir path resolver (absolute), single-write bounded loss-less appends, a per-entry registry with one-time atomic migration, wt-session wired to both, concurrency/durability tests, docs + retention policy, Makefile/regen — status: complete

- `2026-09-19-trace-location-config-csm.json` — 2026-09-19 — plan (complete; csm-plan/1): made the shared trace-log location config-driven — default `<main-repo-root>/.agents/logs/trace.jsonl` (not `.git`), host/user default with per-repo/project override via the CSM `csm-skills-config/1` envelope (`skills.csm-orchestrate.traceLogPath`) — 7 tasks: add the config key + registry digest, a trace-config resolver over the hardened config loader, a shared `repoMainRoot` + new default, wire trace-log/wt-session, no-loss + worktree-removal persistence tests, docs/gitignore/Makefile/regen, final verification; Jev advised the per-skill namespace — status: complete
- `2026-09-20-jev-review-judge-substitution-csm.json` — 2026-09-20 — fix the Jev typed-question integration first, then wire advisory Jev into every review/judge/adversarial skill (incl. csm-build REVIEW) on the existing opt-in — status: complete
- `2026-09-13-skills-sh-publish-csm.json` — 2026-09-13 — plan to publish the skills to skills.sh — status: reference

- `2026-09-20-session-lifecycle-enforcement-csm.json` — 2026-09-20 — plan (complete; csm-plan/1): implemented the CSM session-retrospective fixes in-loop — 11 tasks: a precommit+regen gate (T001/T002), plan-lineage validation scoped to active goals (T003), csm-plan closure fields (T004), progress validation (T005), loop-CLI trace emission adopting the existing trace-log-fix plan (T006), flaky allowlist policy (T007), session-end cleanup with a read-only leftover check (T008), no-mock-only rule (T009), clean-main merge/owned-path commits (T010), final verification (T011) — status: complete
- `2026-09-20-trace-log-fix-csm.json` — 2026-09-20 — plan (ready; csm-plan/1): fix the partially-implemented single shared trace log — automatic recording hooks, path containment, trace CLI, and hygiene — status: reference
- `2026-09-26-enforce-trace-emission-csm.json` — 2026-09-26 — plan (complete; csm-plan/1): enforce that action/decision traces are actually emitted (off|auto|required gate on both driver paths; strict when Jev is active) with a resolver-backed verifier and an optional Jev advisory verifier — status: complete
- `2026-09-26-enforcement-closure-csm.json` — 2026-09-26 — plan (complete; csm-plan/1): closed the truly-needed remaining work — 9 tasks: author+register schemas for the 7 enforcement record ids (T001), gate the canonical JSON corpus via make test-corpus (T002), resolve the 7 KNOWN_UNWIRED_TESTS and keep the orphan gate green (T003), close the stale trace-log-fix plan via closePlan (T004), decide/record Jev per-role accuracy (T005), verify telemetry resume rehydration (T006), make live proofs required or record the residual (T007), verify orchestrate first-node-failure (T008), regen + final verification (T009) — status: complete
- `2026-09-26-enforce-trace-emission-csm.json` — 2026-09-26 — plan (ready; csm-plan/1): enforce and verify that action/decision traces are actually emitted, with an optional Jev verifier — status: reference
- `2026-09-26-system-remediation-jev-embedding-csm.json` — 2026-09-26 — 36-task plan combining the validated audit and Jev deep-embedding findings; T001-T004 built+reviewed — status: in progress
- `2026-09-26-system-remediation-completion-driver-csm.json` — 2026-09-26 — driver plan: complete the system-remediation plan via csm-build loops with adversarial review and a distinct-reviewer completion verdict + CI-green gate — status: ready
- `2026-09-27-remaining-work-continuous-run-csm.json` — 2026-09-27 — continuous-run plan: finish all remaining base work (T025, T027–T036) with per-task adversarial review, a distinct-reviewer completeness verdict, and a CI-green close — status: ready
- `2026-09-28-completion-supervisor-contract-csm.json` — 2026-09-28 — plan (ready; csm-plan/1, warranted): implement the three-layer completion fix from the 2026-09-28 research finding — a host continuation supervisor (opencode session.idle plugin, off by default, pilot-gated), a durable-cursor completion-evidence gate wired into the lineage gate, and additive csm-plan/2 completionContract + continuationPolicy + task executionReceipt consumed by csm-build; 14 tasks, independently critiqued (18 findings remediated), Jev advisory only — status: reference
- `2026-12-22-repo-review-remediation-csm.json` — 2026-12-22 — plan (complete; csm-plan/2): resolve the 2026-12-22 review findings in 37 tasks: 3 prerequisite lanes, 29 parallel lanes and 5 serial integration tasks — status: complete (executed out-of-loop, then closed by a verification-only csm-build run; the open parts of B-17, F-12 and I-19 and a regression test for L-02 are carried by `2026-12-23-repo-review-followups-csm.json`; see `docs/2026-12-22-repo-review-remediation-execution-record.md`)
- `2026-12-23-repo-review-followups-csm.json` — 2026-12-23 — plan (ready; csm-plan/2): give the 139 follow-up items left by the 2026-12-22 review remediation a recorded outcome in 41 tasks: 33 lanes, 3 group integrations and 5 serial close tasks — status: ready (executed by parallel lane agents under the primary, closed by a verification-only csm-build run; recorded defaults D01 to D23 applied under the owner's instruction of 2026-12-23)

## decisions/

- `2026-09-19-jev-optin-sample.json` — 2026-09-19 — sample tracked Jev typed-decision record (csm-decision/1, noul answer, advisory routing, not applied) — status: reference

## logs/

- `2026-09-19-action-traces-cleanup-sample.jsonl` — 2026-09-19 — sample UTC-stamped action trace demonstrating the trace index class — status: reference

## docs/

- `2026-08-30-progress-followups-t002-inventory.json` — 2026-08-30 — T002 untracked artifact inventory and retention evidence — status: reference
- `csm-suite-performance-baseline-2026-08-15.md` — 2026-08-15 — performance baseline for the csm-scan suite — status: reference
- `csm-suite-review-2026-08-15.md` — 2026-08-15 — three-pass hostile review of the csm-suite-improvements build — status: reference
- `cache-token-efficiency-2026-08-20.md` — 2026-08-20 — cache maximization and token efficiency reference (DeepSeek caching, measured ratios, docs-only config block, monitor, toggle) — status: retired
- `gate-baselines.json` — 2026-08-20 — machine-recorded gate pass counts for check-suite (source for journal numbers) — status: reference
- `journal-lessons.md` — 2026-08-20 — 43 mined journal themes grouped by class with embracing mechanisms — status: reference
- `deferred.md` — 2026-08-20 — deferred-work ledger (5 carried records: CI/audit, sandbox, README plan, eval harness, publication) cited by `[DEF:<slug>]` in non-COMPLETE plans — status: reference
- `csm-ddd-token-efficiency-liability.md` — 2026-08-23 — deferred liability: csm-ddd description vs the token-efficiency budget (reconciled by WORD_BUDGET re-pin 2026-08-23) — status: retired
- `csm-deep-research-skill-review-2026-08-20.md` — 2026-08-20 — csm-review audit of the csm-deep-research skill — status: reference
- `2026-08-30-remove-opencode-proper-t001-route-coverage.json` — 2026-08-30 — route/runtime coverage inventory for no-OpenCode execution — status: blocked reference
- `rollback-descriptor-20260905.json` — 2026-09-05 — release rollback descriptor for orchestrate-release-completion (known-good f8418fd; revert order) — status: reference
- `g3-ruling.md` — 2026-09-05 — G3 evidence-source ruling question + options + recommendation — status: awaiting user ruling
- `readiness-rebaseline-decision.json` — 2026-09-05 — readiness-report re-baseline decision (scope as 2026-08-28 snapshot) — status: reference
- `2026-09-26-completion-ledger.json` — 2026-09-26 — reconciliation of the system-remediation plan (36/36 complete) — status: reference

- `2026-09-27-remaining-work-final-report.md` — 2026-09-27 — final report for the remaining-work continuous-run plan (16/16) and base plan (36/36); independent 2-reviewer verdict + CI green — status: reference
- `completion-supervisor.md` — 2026-09-28 — completion-supervisor runbook (opt-in, kill switches, budget/no-progress stop, mandatory pilot, success criteria, rollback) — status: reference
- `2026-12-22-repo-review-remediation-execution-record.md` — 2026-12-22 — execution record of the 2026-12-22 review remediation: method, task-to-commit table, audit rounds, items left open, verification, CI and follow-ups — status: reference
- `2026-12-23-repo-review-followups-execution-record.md` — 2026-12-23 — execution record of the 2026-12-23 review follow-up plan: every item with its commit, test and outcome, items added during the build, verification rounds, known limits, CI and deviations — status: reference
## reviews/

- `2026-08-15-skills-review.md` — 2026-08-15 — full adversarial review of all 8 skills (findings F-001..F-077) — status: remediated by `plans/2026-08-16-skills-remediation-csm.md`
- `2026-08-19-skills-review.md` — 2026-08-19 — adversarial review of the skills suite — status: reference
- `2026-08-21-skills-review.md` — 2026-08-21 — adversarial review of the skills suite — status: remediated by `plans/2026-08-21-review-remediation-csm.md`
- `2026-08-21-skills-review-2.md` — 2026-08-21 — follow-up review (second pass) — status: remediated by `plans/2026-08-21-review-remediation-csm.md`
- `2026-08-23-skills-review.md` — 2026-08-23 — comprehensive skills-suite review — status: reference
- `2026-08-24-opencode-skills-review.md` — 2026-08-24 — parallel full static review of skills, runtime, packaging, README, and release surfaces — status: reference
- `2026-08-25-opencode-skills-review.md` — 2026-08-25 — full static hardening review of skills, runtime, packaging, README, and release surfaces — status: reference
- `2026-08-27-csm-orchestrate-approach-review-20260827t130000z-a1b2c3d4e5f6-review.json` — 2026-08-27 — focused csm-orchestrate approach-fidelity and remediation review — status: complete
- `2026-08-29-opencode-skills-20260829t063809z-0916749aa6da-review.json` — 2026-08-29 — terminal adversarial review of the skills suite — status: retained historical review
- `2026-08-30-opencode-skills-20260830t120000z-orchestrate-review.json` — 2026-08-30 — focused csm-orchestrate host/execution-boundary review — status: incomplete review evidence
- `2026-09-06-opencode-skills-20260906t091407z-6e281cd9-review.json` — 2026-09-06 — FULL 18-dimension R0 audit at 6e281cd9: 28 findings (5 high, 15 medium, 8 low) with challenges and remediation sketches — status: reference
- `2026-12-22-comprehensive-repo-review.md` — 2026-12-22 — comprehensive 11-reviewer review at b887628: 241 register entries (234 distinct) — status: remediated outside csm-build, with two findings deferred and some parts left open (see `docs/2026-12-22-repo-review-remediation-execution-record.md`)

## research/

- `2026-08-29-progress-tracking-gaps-20260829t210000z-a7c4e91b2d6f-research.json` — 2026-08-29 — progress-tracking contract, runtime, aggregation, and persistence research — status: reference
- `2026-08-30-orchestrate-without-opencode-20260830t120000z-research.json` — 2026-08-30 — no-OpenCode executor architecture research — status: reference
- `2026-08-30-remove-opencode-plan-assurance-20260830t140000z-research.json` — 2026-08-30 — assurance review of the no-OpenCode implementation plan — status: reference
- `2026-08-31-build-all-orchestrate-adapters-20260831t040000z-research.json` — 2026-08-31 — deep research for all remaining orchestrator adapters and proof gates — status: reference
- `2026-09-05-orchestrate-release-validation-20260905t060229z-41bef79510aa-research.json` — 2026-09-05 — validate remaining orchestrator release work: build paths, completeness, necessity — status: reference (DEEP x hybrid; 4 tracks; challenge + judge PASS; verdict: list stale and incomplete, revised 9-item work list inside)
- `2026-08-31-lean-mvp-orchestrator-release-20260831t220000z-7c4d9e2a1b6f-research.json` — 2026-08-31 — lean orchestrator release research finding — status: reference
- `2026-08-29-json-renderers-human-findings-20260829t074546z-5fdd2180dc5f-research.json` — 2026-08-29 — JSON renderer and human-findings integration research — status: retained terminal research
- `2026-08-29-agentic-evals-repo-augmentation-20260829t090750z-df51a9921bc7-research.json` — 2026-08-29 — evals for agentic engineering practice and repo augmentation (taxonomy, practice, local inventory, tooling, failure modes; W1/W2/W3 change plan) — status: reference
- `2026-08-25-typed-json-interstage-payloads-research.md` — 2026-08-25 — authoritative standards and implementation guidance for typed JSON inter-stage payloads — status: reference
- `2026-08-20-csm-deep-research-skill-research.md` — 2026-08-20 — seed research document for the csm-deep-research corpus — status: reference
- `2026-08-20-characterization-testing-research.md` — 2026-08-20 — repo behavior-continuity (characterization) testing techniques — status: reference
- `2026-08-20-disney-plus-turkish-us-creative-assets-research.md` — 2026-08-20 — Disney+ Turkish and US creative assets research — status: reference
- `2026-08-20-disney-plus-uk-creative-assets-research.md` — 2026-08-20 — Disney+ UK creative assets research — status: reference
- `2026-08-20-llm-wiki-research.md` — 2026-08-20 — building and maintaining an LLM-enhanced wiki — status: reference
- `2026-08-22-characterization-skill-implementation-research.md` — 2026-08-22 — characterization-suite skill implementation research — status: reference
- `2026-08-22-clojure-to-python-llm-migration-research.md` — 2026-08-22 — deterministic LLM-driven Clojure-to-Python migration research — status: reference
- `2026-08-22-ddd-repo-analysis-refactoring-research.md` — 2026-08-22 — domain-driven repository analysis for refactoring research — status: reference
- `2026-08-22-pep20-idiomatic-python-consolidated-research.md` — 2026-08-22 — PEP 20 and idiomatic Python practice consolidated research (feeds csm-review-python doctrine) — status: reference
- `2026-08-23-llm-hill-climbing-autoresearch-skill-research.md` — 2026-08-23 — LLM-guided hill-climbing and autoresearch skill architecture — status: reference
- `2026-08-24-headless-360-salesforce-research.md` — 2026-08-24 — Salesforce Headless 360 research finding — status: reference
- `2026-08-24-improve-csm-deep-research-skill-research.md` — 2026-08-24 — evidence-backed csm-deep-research improvement research — status: reference
- `2026-08-24-agent-harness-skills-framework-review-research.md` — 2026-08-24 — agent harness and skills framework comparison with repository remediation findings — status: reference
- `2026-08-25-repo-issues-deep-research-research.md` — 2026-08-25 — deep hybrid validation of repository hardening and additional security/concurrency issues — status: reference
- `2026-08-25-agent-friendly-repository-architecture-20260825t220516z-a1b2c3d4e5f6-research.md` — 2026-08-25 — agent-friendly repository architecture research finding — status: reference
- `2026-08-26-agent-friendly-repository-architecture-20260826t095339z-a1b2c3d4e5f6-research.json` — 2026-08-26 — deeper agent-friendly repository architecture research finding — status: reference
- `2026-08-26-csm-orchestrate-skill-architecture-20260826t180032z-a1b2c3d4e5f6-research.json` — 2026-08-26 — csm-orchestrate skill architecture research finding — status: reference
- `2026-08-26-csm-orchestrate-adversarial-assurance-20260826t200041z-a1b2c3d4e5f6-research.json` — 2026-08-26 — csm-orchestrate adversarial assurance research finding — status: reference
- `2026-08-27-csm-orchestrate-approach-review-20260827t055059z-a1b2c3d4e5f6-research.json` — 2026-08-27 — csm-orchestrate approach review finding — status: reference
- `2026-08-27-claude-code-dynamic-workflows-oss-expansion-20260827t130000z-e3f4a5b6c7d8-research.json` — 2026-08-27 — Claude Code dynamic workflows OSS expansion research — status: reference
- `2026-08-27-claude-code-dynamic-workflows-skills-20260827t120000z-d7e8f9a0b1c2-research.json` — 2026-08-27 — Claude Code dynamic workflows skills research — status: reference
- `2026-08-27-csm-orchestrate-three-pass-20260827t010000z-c3d4e5f6a1b2-research.json` — 2026-08-27 — csm-orchestrate three-pass consolidated research — status: reference
- `2026-08-27-csm-orchestrate-three-pass-20260827t230000z-a1b2c3d4e5f6-research.json` — 2026-08-27 — csm-orchestrate approach-fidelity research pass 1 — status: reference
- `2026-08-27-csm-orchestrate-three-pass-20260827t234500z-b2c3d4e5f6a1-research.json` — 2026-08-27 — csm-orchestrate approach-fidelity research pass 2 — status: reference
- `2026-08-27-csm-skills-sandbox-options-20260827t140000z-f4a5b6c7d8e9-research.json` — 2026-08-27 — local sandbox options research — status: reference
- `2026-08-27-shared-all-skills-config-security-20260827t235900z-c7d8e9f0a1b2-research.md` — 2026-08-27 — shared all-skills configuration security research — status: reference
- `2026-08-28-all-skills-config-production-assurance-20260827t020000z-d4e5f6a1b2c3-research.json` — 2026-08-28 — all-skills configuration and production assurance research — status: reference
- `2026-08-28-enterprise-features-skipped-20260828t160000z-c9d0e1f2a3b4-research.json` — 2026-08-28 — enterprise features skipped by minimum viable autonomy — status: reference
- `2026-08-28-skill-standards-packaging-20260828t055549z-9b7c6d5e4f3a-research.json` — 2026-08-28 — current standards, codification, packaging, and deployment for a skill suite (concurrent-session research; index line added by the T010 synchronization dispatch to satisfy the same-commit artifact-index gate) — status: reference
- `2026-08-26-json-migration-implementation-assessment-research.md` — 2026-08-26 — JSON migration implementation assessment — status: reference
- `2026-08-20-disney-plus-turkish-creative-assets-schema.json` (under research/artifacts/) — 2026-08-20 — Disney+ Turkish creative-assets schema artifact — status: reference
- `2026-08-20-disney-plus-uk-creative-assets-schema.json` (under research/artifacts/) — 2026-08-20 — Disney+ UK creative-assets schema artifact — status: reference
- `2026-08-20-disney-plus-us-creative-assets-schema.json` (under research/artifacts/) — 2026-08-20 — Disney+ US creative-assets schema artifact — status: reference
- `2026-08-22-python-idiomatic-reviewer-rules.json` (under research/artifacts/) — 2026-08-22 — 140-rule Python idiomatic reviewer ruleset (bundled input for csm-review-python) — status: reference
- `2026-09-06-progress-tracking-not-displayed-20260906t061208z-6c2e9293a705-research.json` — 2026-09-06 — deep-research finding: why progress tracking was not displayed in cycle 6 despite the cycle-5 fix (plumbing worked; display semantics did not) — status: reference
- `2026-09-06-orchestrate-skill-dispatch-gap-research.json` — 2026-09-06 — deep-research finding: why csm-orchestrate never dispatched to real csm skills, and what changes enable skill-first routing — status: reference
- `2026-09-06-parallelism-foundations-20260906t162030z-b057b2e795cd-research.json` — 2026-09-06 — deep-research finding (DEEP, challenged + judged): how tracing/logging/JSON encoding/gates/state/worktrees work and what serializes toward (1) max parallelization of single-user work and (2) max parallel same-repo work; KF-1..KF-10 + N1-N5, findings only — status: reference
- `2026-09-06-feature-branch-worthiness-20260906t165335z-36901387fcf6-research.json` — 2026-09-06 — deep-research finding (DEEP validation + extension): parallelism-foundations validated 15/15 at HEAD; short-lived feature branches NOT worthwhile (worktrees already provide them with isolation; branch commits in main checkout re-introduce shared-tree interference); worth including C1 run lease / C3 pack lock / C4a partial-tail recovery; defer C5 compaction; AGENTS.md only-conflict claim needs correction — status: reference
- `2026-09-06-parallelism-consolidated-change-set-20260906t172253z-1b1735fe8130-research.json` — 2026-09-06 — deep-research finding (DEEP consolidation): both parallelism findings consolidated into one decision-ready change set for conflict-free max parallelism — batch 1 S8 CI filter / S7 hook config / S2 pack lock / S1 run lease / S3a partial-tail; batch 2 S6 merge guard + S3b durable loss markers; batch 3 S9 AGENTS.md hedge + S5-index section-anchored insertion; target state + residual serial spine + acceptance checks — status: reference
- `2026-09-06-orchestrate-request-router-20260906t222553z-4f3a9b2c1d8e-research.json` — 2026-09-06 — DEEP finding: csm-orchestrate universal request intake + up-front skill router (phases 0-4 change set; executor-handoff option over plan-graph compiler) — status: reference
- `2026-09-12-dynamic-worker-runtime-compatibility-20260912t124409z-90131019547b-research.json` — 2026-09-12 — DEEP hybrid compatibility re-evaluation of building an Anthropic dynamic-workers-like runtime in this repo at HEAD 717a6b9: prior 2026-08-27 finding partially overtaken (telemetry/durability/isolation/progress exist), residual gaps (task/worker/lease/heartbeat/capacity, event→snapshot reducer, unwired maxParallelism, capabilities.json missing decomposition/milestones), plus a staged change set; supersedes run-20260827t120000z-d7e8f9a0b1c2 — status: reference
- `2026-09-12-dynamic-worker-runtime-compatibility-20260912t124409z-90131019547b-compat-plan.json` (under research/artifacts/) — 2026-09-12 — machine-readable change set for the dynamic-worker runtime build (policy dims, Anthropic primitive mapping, S1-S8 stages, decision conditions, open decisions) — status: reference
- `2026-09-12-evals-skill-development-20260912t215843z-4b50ae4baacb-research.json` — 2026-09-12 — DEEP hybrid finding: evals as the development/improvement instrument for the CSM skills — existing deterministic eval substrate (30-scenario corpus, splits, Wilson CIs, hard gates, unit-tested adjudication), pervasive but unaggregated per-run judges, and the gaps (no skill harness/labeled goldens/score/version regression); staged W1 deterministic graders + goldens, W2 calibrated judges, W3 version regression — status: reference
- `2026-09-13-dwrr-compliance-20260913t230000z-dwrrcompliance-research.json` — 2026-09-13 — DEEP hybrid compliance assessment of the dynamic-worker runtime against the 2026-09-12 original research (S1-S8) and the post-grill approach/plan (D1-D10, AC1-AC10): COMPLIANT WITH CAVEATS — S1-S8, D1-D10, the six prototype decision conditions, and 9/10 ACs met; AC6 periodic re-attestation implemented but not wired live and the external trust anchor deferred (OS-user-bound); AGENTS.md stale-understated, docs overstate 'periodic' and cite an unsupported v2.1.154 — status: reference
- `2026-09-14-csm-plan-build-completion-20260914t060000z-csmplanbuildmeta-research.json` — 2026-09-14 — DEEP hybrid meta-analysis: why csm-plan/csm-build sessions stop with work remaining — ranked causes: disjunctive acceptance signals + status-only Completion Gate; canonical JSON plans and build-state records ungated; prose-only 'do not stop'; tmux bootstrap can end the invocation; missing typed supersession field; gaps vs external Stop-hook/evaluator patterns; prioritized deterministic fixes — status: reference
- `2026-09-14-csm-skills-completion-meta-20260914t080000z-csmskillsmeta-research.json` — 2026-09-14 — DEEP hybrid extension of the above to ALL 14 csm skills (imports all 14 prior claims verbatim): tmux end-invocation bootstrap in 8 skills; self-judged terminal completion; canonical JSON records ungated (only legacy Markdown + progress); csm-orchestrate terminates on first node failure; legal SAVED/INCOMPLETE forks; predecessor records orphaned; mitigations to generalize (bdd-tdd typed supersession, autoresearch evaluator, orchestrate independent review) — status: reference

- `2026-09-19-jev-optin-revalidation-20260919t150000z-jevoptinreval-research.json` — 2026-09-19 — DEEP hybrid re-validation of the agreed Jev-optin approach against main f2a654d: architecturally valid, not execution-ready — 11 adaptations after the in-loop completion enforcement (e07d84a): re-anchor requestDigest :806->872, add capabilities/3 + revision-aware loader, register request/2 + capabilities/3 in registry/compatibility-matrix, dual-accept request/2 in intake, pack decision-points.json, add .agents/decisions/ index class, extend the never-Jev boundary to evaluator/loop-guard/closure/supersession surfaces — status: reference

- `2026-09-19-jev-optin-revalidation-v2-20260919t162000z-0d9ac36d1373-research.json` — 2026-09-19 — DEEP hybrid independent re-validation of the agreed Jev-optin approach against HEAD 9314599 (4 tracks + independent challenge + judge, PASS min 0.75): two defect-class corrections — requestDigest has TWO sites (csm-orchestrate/lib/index.mjs:872 and :1225) and intake has NO runtime schema validation, so request/2 = new registered schema AND marker/field extension; one scope correction — the never-Jev boundary must enumerate the full enforcement surface (schema-registry immutability, csm-verification-status/1, build completion.commit/rollback, artifact lifecycleStatus+descriptorDigest, digest anti-fabrication, the isolation/attestation/egress/evidence-gate/adversarial-review/autonomy/dynamic-mode/validateCapabilities gates, classifyResume/retryDecision, review terminal immutability) with Jev output pinned to csm-orchestrate-decision-gate/1 class; plus an explicit pack mapping for decision-points.json, the .agents/decisions/ index class, the <500 SKILL cap headroom (~23/27 lines), and the additive dual-revision rollout order — status: reference

- `2026-09-19-instruction-budget-talk-20260919t173000z-d645b954bc62-research.json` — 2026-09-19 — STANDARD hybrid research into why the agent narrates budgets/context exhaustion/prompt length and how to stop it (3 tracks: local corpus census, model context-anxiety behaviour, harness controls; independent challenge + judge PASS): over-determined — the repo's own instructions prime limit vocabulary and name `context-length-exceeded` as a stop signal, models genuinely exhibit context anxiety/RLHF verbosity, and no real token meter is fed to the model; fix instruction + harness positively (replace AGENTS.md:19 trigger, delete `≈16k`, drop context-length-exceeded from model-facing signals, keep hard limits in code, verify compaction, show numbers to UI not model) — status: reference
- `2026-09-20-jev-review-judge-adversarial-substitution-20260920t164518z-a1f7d0eb0b48-research.json` — 2026-09-20 — where Jev can optionally replace LLM judge/challenger/adversarial-review judgment; fixes the broken typed-question integration — status: reference
- `2026-09-20-jev-review-judge-adversarial-substitution-20260920t164518z-a1f7d0eb0b48-probe-responses.json` — 2026-09-20 — raw live Jev probe responses (typed challenger/judge/adversarial-gate calls plus the shipped-shape HTTP 400) — status: reference
- `2026-09-13-skills-sh-publishing-20260913t204500z-skills-sh-publish-research.json` — 2026-09-13 — skills.sh publishing research — status: reference
- `2026-09-13-skills-sh-publish-adversarial-20260913t224500z-skills-sh-adversarial-research.json` — 2026-09-13 — adversarial review of the skills.sh publishing research — status: reference
- `2026-09-19-jev-quality-checks-20260919t175546z-9f989edaf87f-research.json` — 2026-09-19 — using Jev (TypeSafe) for code/skill/prompt quality checks — status: reference
- `2026-09-19-jev-quality-checks-20260919t175546z-9f989edaf87f-probe-responses.json` — 2026-09-19 — raw live Jev probe responses for the quality-checks research — status: reference

- `2026-09-20-csm-session-retro-20260920t220000z-32f5897cca20-research.json` — 2026-09-20 — DEEP hybrid retrospective over ~10 days of csm-plan/csm-build/csm-deep-research sessions (4 tracks + independent challenge + judge, PASS): repeating issues — commit-then-fix CI churn (9/33 runs failed, ~10-11 fixups), regen coupling (pack/payload, orphan-test, registry digest, capabilities, fmt/lint), weak plan lineage (21 plans/1 goal, 113 orphaned tasks, 22/31 plans fail readPlanArtifact on digest-mismatch), write-only repair/obligation fields (repairAttempts 0/330; 254 required vs 8 satisfied), near-empty traces (9 lines, 0 decisions, no auto-hook), batch progress records (8/37 unfinished, 8 impossible timestamps, boilerplate milestones), flaky tests (7 allowlisted suites), leftover merged worktrees/branches, and a "mock passes, live path broken" class — with a prioritized fix list (in-loop precommit gate, plan-lineage gate, mandatory repair/obligation/trace emission, regen entrypoint, session-end cleanup) — status: reference
- `2026-09-20-trace-single-log-check-20260920t205916z-425adf8d73a9-research.json` — 2026-09-20 — was the single shared trace log successfully implemented? root-cause review — status: reference
- `2026-09-20-trace-single-log-fix-20260920t213846z-30858d1762d9-research.json` — 2026-09-20 — how to fix the single shared trace log: automatic recording, hardening, and hygiene — status: reference
- `2026-09-20-trace-single-log-check-20260920t205916z-425adf8d73a9-experiments.json` (under research/artifacts/) — 2026-09-20 — csm-trace-log-experiment/1 declared run artifact — status: reference
- `2026-09-20-trace-single-log-check-20260920t205916z-425adf8d73a9-jev-diagnosis.json` (under research/artifacts/) — 2026-09-20 — csm-jev-trace-diagnosis/1 declared run artifact — status: reference
- `2026-09-20-trace-single-log-check-20260920t205916z-425adf8d73a9-jev-judge.json` (under research/artifacts/) — 2026-09-20 — csm-jev-rubric-judge/1 declared run artifact — status: reference
- `2026-09-20-trace-single-log-fix-20260920t213846z-30858d1762d9-jev-review.json` (under research/artifacts/) — 2026-09-20 — csm-jev-fix-review/1 declared run artifact — status: reference
- `2026-09-20-trace-single-log-fix-20260920t213846z-30858d1762d9-prototypes.json` (under research/artifacts/) — 2026-09-20 — csm-trace-fix-prototype/1 declared run artifact — status: reference
- `2026-09-26-csm-system-audit-run-review-20260926t132000z-8f3a2b1c-research.json` — 2026-09-26 — DEEP initial system review of skills/tools/execution — status: superseded by the validated finding
- `2026-09-26-csm-system-audit-validated-run-final-20260926t142000z-7c1d9e4b2a6f-research.json` — 2026-09-26 — adversarially validated audit findings (34 claims) — status: reference
- `2026-09-26-jev-deep-embedding-run-jev-embed-20260926t153000z-2b8e6f4a9c1d-research.json` — 2026-09-26 — deep Jev embedding + trust ladder + substitution map — status: reference
- `2026-09-28-csm-plan-build-completion-stops-run-20260928t003406z-8dd93a4d1c92-research.json` — 2026-09-28 — DEEP hybrid finding: why 2026-09-26/27 csm-plans were not built to completion and how to fix csm-plan/csm-build (turn-boundary stop; prose-only continue; status-only guard; plans never advanced past NOT_STARTED/cycle 0; bulk close-out; opencode session.idle plugin continuation supervisor; durable-cursor-as-driver; completion contract) — status: reference

## Retention

Completed plans are retained as process evidence; prune after 6 months or when
superseded. Reviews and docs are retained while their findings/numbers are
still cited (the remediation plan and baselines reference them).
Untracked process artifacts are never deleted by reconciliation: current
artifacts are indexed, historical artifacts are retained, provenance-ambiguous
copies are quarantined, and explicit supersession is recorded without changing
the source file. Deletion remains awaiting explicit authorization.

## approaches/

- `2026-08-30-fix-patch-application-reliability-approach.json` — 2026-08-30 — canonical approach for diagnosing and fixing recurring patch-context failures — status: agreed
- `2026-08-16-suite-coherence-contracts-approach.md` — 2026-08-16 — agreed approach behind the suite-coherence plan — status: complete
- `2026-08-20-csm-deep-research-skill-approach.md` — 2026-08-20 — grill approach for the csm-deep-research skill — status: complete
- `2026-08-20-tdad-verification-layer-approach.md` — 2026-08-20 — grill approach for the TDAD verification layer — status: reference (plan not started)
- `2026-08-22-csm-make-tests-approach.md` — 2026-08-22 — grill approach for the csm-make-tests skill — status: complete
- `2026-08-22-csm-python-doctrine-review-approach.md` — 2026-08-22 — grill approach for the csm-review-python skill — status: complete
- `2026-08-22-ddd-repository-analyzer-approach.md` — 2026-08-22 — grill approach for the DDD repository analyzer (became csm-ddd) — status: complete
- `2026-08-23-autoresearch-evaluator-csm-approach.md` — 2026-08-23 — agreed CSM approach for the autoresearch evaluator skill — status: agreed
- `2026-08-25-json-only-rendered-skill-outputs-approach.md` — 2026-08-25 — agreed suite-wide JSON-only outputs with Markdown/HTML projections — status: agreed
- `2026-08-26-csm-orchestrate-approach.md` — 2026-08-26 — agreed csm-orchestrate outer-loop approach — status: agreed
- `2026-08-27-all-skills-config-production-assurance-approach.md` — 2026-08-27 — agreed all-skills configuration and production-assurance approach — status: agreed
- `2026-09-12-dynamic-worker-runtime-20260912t130437z-6d456159adcc-approach.json` — 2026-09-12 — agreed grill approach for adding an Anthropic dynamic-workflows-style bounded worker runtime to the CSM suite (6 phases P1-P6: contract revisions/capabilities /2, wired concurrency, worker observability/on-demand fold, worker lease/heartbeat, hybrid model-proposed validated scheduler, isolation tiers + thin child-side worker entry + assurance); csm-plan to plan all phases — status: agreed
- `2026-09-14-csm-completion-fixes-20260914t100000z-csmcompletiongrill-approach.json` — 2026-09-14 — agreed grill approach for in-loop completion enforcement across csm-build/csm-plan/csm-review/csm-orchestrate (10 decisions D1-D10; 7 phases P1-P7: conditional tmux bootstrap, evaluator contract + /2 schemas + corpus migration, the four per-skill loop evaluators, integration acceptance); enforcement lives in the skill loops not CI; ONE csm-plan to plan all seven phases — status: agreed
- `2026-09-19-jev-optin-20260919t094754z-9a55d6438ca7-approach.json` — 2026-09-19 — agreed grill approach for an optional, user-initiated Jev (TypeSafe) typed-decision layer (13 decisions D1-D13; 4 phases P1-P4: foundation/shadow, live opt-in + guarded routing, full apply set + advisory breadth, hardening/observability); off by default, advisory + apply low-risk, fail-open to the harness model — status: agreed
- `2026-09-19-action-traces-cleanup-20260919t200000z-2d54b3767507-approach.json` — 2026-09-19 — approach (agreed; csm-approach/1): durable UTC-stamped action/decision traces plus safe interruption-proof cleanup of managed worktrees and allowlisted temp dirs (D1-D5: trace fields, UTC Z, managed-root/allowlist-only deletion, durable registry, dry-run default + refusal tracing) — status: agreed
- `2026-09-13-skills-sh-publish-20260913t231500z-skills-sh-publish-approach.json` — 2026-09-13 — approach for publishing the skills to skills.sh — status: reference

## builds/

- `2026-08-27-csm-orchestrate-remediation-build.json` — 2026-08-27 — execute csm-orchestrate remediation plan — status: complete
- `2026-08-28-all-skills-config-production-assurance-build.json` — 2026-08-28 — execute the all-skills config production-assurance plan (T001-T010 dispatch log; per-dispatch cycles recorded in the plan journal) — status: in progress
- `progress-tracking-runtime-20260829.json` — 2026-08-30 — csm-build checkpoint for cross-skill progress implementation — status: blocked at commit boundary
- `progress-followups-20260830.json` — 2026-08-30 — csm-build checkpoint for progress follow-up work — status: indexed active checkpoint
- `patch-reliability-20260830.json` — 2026-08-30 — csm-build checkpoint for patch-context reliability work — status: indexed active checkpoint
- `remove-opencode-proper-20260830.json` — 2026-08-30 — csm-build checkpoint for no-OpenCode orchestrator implementation — status: blocked at full route coverage
- `build-all-orchestrate-adapters-20260831.json` — 2026-08-31 — csm-build checkpoint for all remaining orchestrator adapters — status: indexed active checkpoint
- `complete-all-orchestrate-adapters-20260831.json` — 2026-08-31 — csm-build checkpoint for completed adapter work and release gates — status: blocked at T008 hook fixture baseline
- `remediate-browser-sandbox-release-blockers-20260831.json` — 2026-08-31 — csm-build checkpoint for browser and sandbox remediation — status: blocked at unavailable host provider
- `unblock-orchestrator-release-evidence-20260831.json` — 2026-08-31 — csm-build checkpoint for release evidence — status: blocked at browser and sandbox gates
- `docker-host-attested-sandbox-20260831.json` — 2026-08-31 — csm-build checkpoint for Docker sandbox implementation — status: in progress
- `progress-tracking-implementation-20260829.json` — 2026-08-29 — csm-build checkpoint for progress implementation — status: retained terminal blocked history
- `lean-mvp-orchestrator-release-build-20260831.json` — 2026-08-31 — csm-build checkpoint for lean orchestrator release — status: in progress
- `close-live-evidence-ci-20260901.json` — 2026-09-01 — csm-build checkpoint for live evidence and CI closure — status: blocked
- `ci-blockers-followup-20260903.json` — 2026-09-03 — csm-build checkpoint for default-suite and adapter cleanup blockers — status: blocked at npm registry audit timeout
- `npm-audit-ci-resilience-20260904.json` — 2026-09-04 — csm-build checkpoint for npm audit CI resilience — status: superseded by `replace-npm-audit-ci-gate-20260904.json`
- `replace-npm-audit-ci-gate-20260904.json` — 2026-09-04 — csm-build checkpoint for the OSV audit CI gate replacement — status: complete
- `skill-progress-tracker-enforcement-20260904.json` — 2026-09-04 — csm-build checkpoint for skill progress tracker enforcement — status: complete (shipped on fa79f36; CI run 33928035357 fully green)
- `parallelism-conflict-free-change-set-20260906.json` — 2026-09-06 — csm-build checkpoint for the parallelism conflict-free change set execution (S1-S9, T001-T011) — status: in progress
- `orchestrate-request-intake-router-20260906.json` — 2026-09-06 — csm-build checkpoint for the orchestrate request intake + router execution (T001-T007) — status: in progress
- `dynamic-worker-runtime-20260912.json` — 2026-09-12 — csm-build checkpoint for the dynamic-worker-runtime build — status: superseded by `dynamic-worker-runtime-completion-20260912.json`
- `dynamic-worker-runtime-completion-20260912.json` — 2026-09-12 — csm-build checkpoint for the dynamic-worker-runtime completion build — status: superseded by `dynamic-worker-runtime-drift-20260912.json`
- `dynamic-worker-runtime-drift-20260912.json` — 2026-09-12 — csm-build checkpoint for the dynamic-worker-runtime drift-remediation build — status: superseded by `dynamic-worker-runtime-final-gaps-20260912.json`
- `dynamic-worker-runtime-final-gaps-20260912.json` — 2026-09-12 — csm-build checkpoint for the dynamic-worker-runtime final-gaps build — status: superseded by `dynamic-worker-runtime-remaining-20260912.json`
- `dynamic-worker-runtime-remaining-20260912.json` — 2026-09-12 — csm-build checkpoint for the dynamic-worker-runtime remaining build — status: superseded by the 2026-09-13 broker-completion/gap-remediation plans
- `2026-09-28-completion-supervisor-contract-build.json` — 2026-09-28 — csm-build checkpoint for the completion-supervisor contract build — status: in progress
- `2026-12-23-repo-review-remediation-build.json` — 2026-12-23 — csm-build record of the verification-only close-out of the repo-review-remediation plan (nothing dispatched) — status: complete

## progress/

- `2026-09-04-skill-progress-tracker-enforcement-20260904t200000z-progress.json` — 2026-09-04 — csm-build invocation progress for the skill-progress-tracker-enforcement build — status: complete
- `2026-09-05-orchestrate-release-validation-progress.json` — 2026-09-05 — csm-deep-research progress record for orchestrate release validation — status: complete
- `2026-09-05-production-evidence-t002-progress.json` — 2026-09-05 — csm-build progress record for production-evidence-boundaries T002 resume — status: complete
- `2026-09-05-orchestrate-release-completion-plan-progress.json` — 2026-09-05 — csm-plan progress record for the release-completion plan — status: complete
- `2026-09-05-orchestrate-release-completion-build-progress.json` — 2026-09-05 — csm-build progress record for the release-completion build — status: active
- `2026-09-05-defrelease-autonomy-gates-plan-progress.json` — 2026-09-05 — csm-plan progress record — status: complete
- `2026-09-05-defrelease-autonomy-gates-build-progress.json` — 2026-09-05 — csm-build progress record — status: active
- `2026-09-06-parallelism-conflict-free-change-set-build-20260906T185023Z-91948e723b2f-progress.json` — 2026-09-06 — csm-build progress record for the parallelism-conflict-free-change-set build — status: active
- `2026-09-06-progress-movement-fixes-20260906T065617Z-733a9e508250-progress.json` — 2026-09-06 — csm-plan tracker for progress-movement-fixes — status: reference
- `2026-09-06-progress-movement-fixes-build-20260906T072018Z-4a21d28205cd-progress.json` — 2026-09-06 — csm-build tracker for progress-movement-fixes — status: reference
- `2026-09-06-repo-audit-run-20260906t091407z-6e281cd9-progress.json` — 2026-09-06 — csm-review tracker for the FULL repo audit — status: reference
- `2026-09-06-orchestrate-skill-dispatch-20260906t141834z-54fb1848813c-progress.json` — 2026-09-06 — csm-plan tracker for orchestrate-skill-dispatch-enforcement — status: reference
- `2026-09-06-orchestrate-request-intake-router-plan-20260906t230626z-4f3a9b2c1d8e-progress.json` — 2026-09-06 — csm-plan progress record for the orchestrate-request-intake-router plan — status: complete
- `2026-09-06-orchestrate-request-intake-router-build-20260906T232118Z-4f3a9b2c1d8e-progress.json` — 2026-09-06 — csm-build progress record for the orchestrate-request-intake-router build — status: active
- `2026-09-13-dynamic-worker-runtime-broker-upstream-20260913t080000z-progress.json` — 2026-09-13 — csm-build progress record for the dynamic-worker-runtime broker-upstream build — status: active
- `2026-09-13-dwrr-gap-remediation-plan-20260913t170000z-progress.json` — 2026-09-13 — csm-plan progress record for the dynamic-worker-runtime gap-remediation plan — status: complete
- `2026-09-12-dynamic-worker-runtime-build-20260912t131500z-progress.json` — 2026-09-12 — csm-build progress record for the dynamic-worker-runtime build — status: reference
- `2026-09-12-dwrr-drift-build-20260912t153000z-progress.json` — 2026-09-12 — csm-build progress record for the dynamic-worker-runtime drift-remediation build — status: reference
- `2026-09-13-dwrr-gap-remediation-build-20260913t180000z-progress.json` — 2026-09-13 — csm-build progress record for the dynamic-worker-runtime gap-remediation build — status: active
- `2026-09-13-dwrr-closure-build-20260913t210000z-progress.json` — 2026-09-13 — csm-build progress record for the dynamic-worker-runtime closure build — status: active
- `2026-09-26-enforce-trace-emission-20260926t092053z-8bcfa8f7bcdf-progress.json` — 2026-09-26 — csm-plan progress record for the trace-emission enforcement plan — status: complete
- `2026-09-13-dwrr-final-residuals-20260913t220000z-progress.json` — 2026-09-13 — csm-build progress record for the dynamic-worker-runtime final-residuals build — status: complete
- `2026-09-13-dwrr-compliance-20260913t230000z-dwrrcompliance-progress.json` — 2026-09-13 — csm-deep-research progress record for the dwrr-compliance assessment — status: complete
- `2026-09-14-dwrr-compliance-remediation-20260914t002000z-progress.json` — 2026-09-14 — csm-build progress record for the dwrr compliance-remediation build — status: complete
- `2026-09-14-dwrr-final-work-20260914t010000z-progress.json` — 2026-09-14 — csm-build progress record for the dwrr final-work (items 3-11) build — status: complete
- `2026-09-14-dwrr-nonblocker-cleanup-20260914t030000z-progress.json` — 2026-09-14 — csm-build progress record for the dwrr non-blocker cleanup (N1/N4/N6/N7) — status: complete
- `2026-09-14-dwrr-remainder-closure-20260914t040000z-progress.json` — 2026-09-14 — csm-build progress record for the dwrr remainder-closure build — status: complete
- `2026-09-14-csm-plan-build-completion-20260914t060000z-csmplanbuildmeta-progress.json` — 2026-09-14 — csm-deep-research progress record for the csm-plan/csm-build completion meta-analysis — status: complete
- `2026-09-14-csm-skills-completion-meta-20260914t080000z-csmskillsmeta-progress.json` — 2026-09-14 — csm-deep-research progress record for the csm-suite completion meta-analysis (extension) — status: complete
- `2026-09-14-csm-completion-fixes-grill-20260914t100000z-csmcompletiongrill-progress.json` — 2026-09-14 — csm-grill progress record for the csm completion-fixes approach — status: complete
- `2026-09-14-csm-completion-fixes-plan-20260914t110000z-csmcompletionfixesplan-progress.json` — 2026-09-14 — csm-plan progress record for the csm completion-fixes plan — status: complete
- `2026-09-19-csm-browse-daemon-flake-20260919t120500z-csmbrowsedaemonflakebuild-progress.json` — 2026-09-19 — csm-build progress record for the csm-browse daemon flake fix — status: active
- `2026-09-20-jev-review-judge-adversarial-substitution-20260920t164518z-a1f7d0eb0b48-progress.json` — 2026-09-20 — csm-deep-research progress record for the Jev review/judge substitution research — status: complete
- `2026-09-20-jev-review-judge-substitution-20260920t180000z-jevplan0001-progress.json` — 2026-09-20 — csm-plan progress record for the Jev review/judge substitution plan — status: complete
- `2026-09-20-jev-review-judge-substitution-20260920t210000z-jevbuild0001-progress.json` — 2026-09-20 — csm-build progress record for the Jev review/judge substitution build — status: complete
- `2026-09-12-evals-skill-development-20260912t215843z-4b50ae4baacb-progress.json` — 2026-09-12 — csm-deep-research progress record for the evals skill-development research — status: complete
- `2026-09-20-trace-single-log-check-20260920t205916z-425adf8d73a9-progress.json` — 2026-09-20 — progress (complete 100%): determine whether the single shared trace-log change is fully implemented — status: reference
- `2026-09-20-trace-single-log-fix-20260920t213846z-30858d1762d9-progress.json` — 2026-09-20 — progress (complete 100%): fix the partially-implemented single shared trace log — status: reference
- `2026-09-26-enforce-trace-emission-20260926t092053z-8bcfa8f7bcdf-progress.json` — 2026-09-26 — progress (complete 100%): plan enforcement + verification that traces are emitted (with a Jev verifier) — status: reference
- `2026-09-28-csm-plan-build-completion-stops-20260928t003406z-8dd93a4d1c92-progress.json` — 2026-09-28 — progress (complete 100%): why 2026-09-26/27 csm-plans were not built to completion and how to fix csm-plan/csm-build — status: reference
- `2026-09-28-completion-supervisor-contract-20260928t005145z-473df8805481-progress.json` — 2026-09-28 — progress (complete 100%): csm-plan for the three-layer completion fix (host continuation supervisor, completion-evidence gate, completion contract) — status: reference
- `2026-12-23-repo-review-remediation-closeout-progress.json` — 2026-12-23 — csm-build progress for the repo-review-remediation close-out — status: complete

## ddd/

- `2026-08-23-opencode-skills-ddd-report.md` — 2026-08-23 — csm-ddd self-analysis of this repository — status: complete
- `2026-08-23-opencode-skills-ddd-graph.json` — 2026-08-23 — graph companion of the self-analysis — status: complete
- `2026-08-23-modular-fixture-ddd-report.md` — 2026-08-23 — csm-ddd analysis of the modular test fixture — status: complete
- `2026-08-23-modular-fixture-ddd-graph.json` — 2026-08-23 — graph companion of the modular-fixture analysis — status: complete
- `2026-08-23-tangled-fixture-ddd-report.md` — 2026-08-23 — csm-ddd analysis of the tangled test fixture — status: complete
- `2026-08-23-tangled-fixture-ddd-graph.json` — 2026-08-23 — graph companion of the tangled-fixture analysis — status: complete
- `2026-08-23-csm-ddd-validation-notes.md` (under ddd/artifacts/) — 2026-08-23 — fixture-corpus + adjacency validation evidence — status: complete


## evidence/

- `run-g1-final-review.mjs` — 2026-09-05 — reproducible independent final release review for orchestrate-release-completion G1 (SHA 2f08063) — status: reference
- `review-run-7aefc81cc340ede2295111d59c67e1ee.json` — 2026-09-05 — accepted adversarial review record (csm-orchestrate-adversarial-review/2) — status: reference
- `review-artifact-run-7aefc81cc340ede2295111d59c67e1ee.json` — 2026-09-05 — review artifact record (csm-artifact/1) — status: reference
- `review-receipt-run-7aefc81cc340ede2295111d59c67e1ee.json` — 2026-09-05 — review receipt record (csm-review-receipt/1) — status: reference
- `t007-g8-drill.json` — 2026-09-05 — G8 drill evidence: 8/8 rollback stop-rule drills verified + promotion path (run-g8-drill.mjs) — status: reference
- `g7-corpus-confirmation.json` — 2026-09-05 — G7 held-out corpus confirmation (10/10 frozen labels matched; report PASSED; provisional thresholds confirmed) — status: reference
- `honest-failures-analysis.json` — 2026-09-05 — typed inventory of honest failures from quality cycles 2-3 with root causes, fixes, and verification paths — status: reference
- `progress-visibility-analysis.json` — 2026-09-05 — root-cause analysis of missing progress trackers in orchestrator runs and invoked skills, with fixes and verification paths — status: reference
- `renderer-wiring-analysis.json` — 2026-09-06 — analysis of the HTML/Markdown projection renderers (working but unused) and the driver wiring that now emits receipt.md/receipt.html per run — status: reference
- `g3-bundle.json` — 2026-09-05 — G3 local evidence bundle (host-assurance 20/20 + docker probe verified; submission deferred to ruling) — status: reference
- `t007-mvd-designation.json` — 2026-09-05 — MVD designation (this host, operator jamiemills) + evidence window procedures — status: active
- `t007-evidence-snapshot.json` — 2026-09-05 — first T007 collection: 7/9 gates pass; G6+G7 blocked with close-out paths — status: active
- `decision-gate.json` — 2026-09-13 — dynamic-worker-runtime six-condition decision gate + isolation matrix (verdict pass; live under Docker) — status: reference
- `remediation-review.json` — 2026-09-14 — independent adversarial review of the compliance remediation + final-work follow-ups (verdict deliverable) — status: reference
- `final-state-review.json` — 2026-09-14 — independent adversarial final-state review of the remainder-closure plan (verdict deliverable-with-bookkeeping) — status: reference
- `perf-baseline.json` — 2026-09-14 — dynamic-worker-runtime outcome-measurement baseline (worker start + egress decision latency; observational) — status: reference

- `closure-review.json` — 2026-09-13 — independent adversarial closure review of the gap-remediation/closure delivery — status: reference
- `t006-stress.log` — 2026-09-13 — concurrent test-orchestrate stress evidence for the flake elimination (7/7 green) — status: reference
- `prototype-gate.json` — 2026-09-13 — dynamic-worker-runtime compat-plan six prototype decision conditions (concurrent width; event ordering + idempotent replay; replay without duplicate side effects; new-field redaction; rendered worker snapshot; no receipt/cursor/evidence/gate regression; verdict pass) — status: reference
- `perf-baseline.json` — 2026-09-14 — dynamic-worker-runtime outcome-measurement baseline (live Docker sandbox worker start latency + hermetic mediated-egress decision latency; harness `scripts/bench-dwrr.mjs`) — status: reference
- `acceptance.json` — 2026-09-19 — in-loop completion-enforcement integration acceptance record (8/8 assertions pass: plan/build/review/orchestrate refuse premature termination; strict /2 corpus 0 failures; per-run-local parallel safety; mid-run /1 tolerance) — status: reference
- `final-verdict.json` — 2026-09-27 — independent multi-reviewer completion verdict (csm-completion-verdict/1) for the system-remediation plan: 2/2 reviewers complete, 36/36 tasks with evidence — status: reference
- `reviewer-A.json` — 2026-09-27 — reviewer-A independent completion verdict (all 36 task signals re-run, exit 0) — status: reference
- `reviewer-B.json` — 2026-09-27 — reviewer-B independent completion verdict (evidence-integrity/git/cross-artifact review) — status: reference
- `2026-09-28-completion-supervisor-contract-verdict.json` — 2026-09-28 — independent multi-reviewer completion verdict (csm-completion-verdict/1) for the completion-supervisor-contract plan: 2/2 reviewers complete, 14/14 tasks with evidence — status: reference
- `2026-09-28-completion-supervisor-contract-reviewer-A.json` — 2026-09-28 — reviewer-A independent completion verdict (all task signals re-run; regen-check + check-suite green) — status: reference
- `2026-09-28-completion-supervisor-contract-reviewer-B.json` — 2026-09-28 — reviewer-B independent completion verdict (aggregate suite + gate-scoping/git adversarial checks) — status: reference
- `2026-12-22-repo-review-remediation-verdict.json` — 2026-12-22 — independent multi-reviewer completion verdict (csm-completion-verdict/2) for the repo-review-remediation plan, with a per-task verdict and evidence for T001–T037; bound to the plan as it was before close-out — status: superseded by `2026-12-23-repo-review-remediation-closeout-verdict.json`
- `2026-12-23-repo-review-remediation-closeout-evidence.json` — 2026-12-23 — command receipts and evaluator verdicts of the repo-review-remediation close-out — status: reference
- `2026-12-23-repo-review-remediation-closeout-verdict.json` — 2026-12-23 — independent completion verdict (csm-completion-verdict/2) bound to the closed repo-review-remediation plan — status: reference
- `2026-12-24-repo-review-followups-lane-verification.json` — 2026-12-24 — results of the nine verifiers who checked the repo-review-followups plan again at close-out — status: reference
