# Execution record: remediation of the 2026-12-22 repository review

## What this record is

This record describes how the findings of `.agents/reviews/2026-12-22-comprehensive-repo-review.md` were remediated under the plan `.agents/plans/2026-12-22-repo-review-remediation-csm.json`. The plan was written for the review base `b887628`; this record was written on 2026-12-22 and describes the code at commit `e87c88d`. The plan file is deliberately left `ready` with control state `NOT_STARTED`, because the work was not run through the `csm-build` loop and marking the plan complete would assert receipts that do not exist.

The per-task verdicts are in `.agents/evidence/completion/2026-12-22-repo-review-remediation-verdict.json`.

## Method

The plan has 37 tasks: T001 to T032 are build tasks and T033 to T037 are close-out tasks. It was executed outside the `csm-build` loop.

- Each build task was a lane in its own git worktree. A builder agent worked test-first in the lane, and a separate verifier agent checked the result. A lane was repaired until the verifier proved it.
- Lanes were merged one at a time. Each lane was rebased on `main`, the generated mirrors were regenerated, four gates were run on the result (`make fmt-check`, `make lint`, `make regen-check` and `make check`), and `main` was then fast-forwarded to that commit.
- There were 33 lanes: 3 prerequisite lanes (P0A to P0C), 29 wave lanes (W01 to W29), and W30, a dependency update added when the Linux dependency audit failed.
- Audit rounds by independent agents then examined merged `main`. Rounds r1 to r3 were followed by gap lanes (ids starting with G) that worked in the same way; the one gap from r4 was corrected directly.
- The orchestrating agent also committed some changes directly, without a lane or a lane verifier, through the same four gates. They include `ef4dba2` (test fixtures), `28e2048` and `96aa0e6` (macOS workflow), `74383ba` (a cancellation fix in `csm-autoresearch`, with a regression test), `e116455` (documentation), `33cca15` (runner policy test), `ea7718c` (one documentation sentence) and `e87c88d` (timing limits in two tests).
- Lane reports, verifier verdicts, audit write-ups and the orchestrator log, which the tables below cite, are working files and are not in the repository.

From the review base `b887628` to `e87c88d` there are 335 commits (285 without the mirror regeneration commits), changing 583 files.

The review register has 241 entries (234 distinct). The lanes hold 264 finding ids, because lead findings added during the work are included and some ids are split between two lanes. The plan tasks list 255 of those ids; the remaining nine are named under "Task-to-commit table".

## Task-to-commit table

The table covers commits `b887628..e87c88d`, without merge commits and mirror regeneration commits. A commit counts for a lane when its subject names one of the lane's finding ids, so one commit can count for more than one lane, and later gap-lane work on the same id is included. A gap lane is listed against a task only when it names one of the task's finding ids; gaps with a new id (including the one behind G490) are not tied to a task. "Verifier rounds" counts written verdicts.

| Task | Lane | Slug | Title | Findings | Verifier rounds | Commits | Gap lanes that later touched it |
| --- | --- | --- | --- | --: | --: | --: | --- |
| T001 | P0A | rr-p0-durable | Portable durable JSON and artifact resolver (macOS /proc defect, locks, appends) | 7 | 2 | 5 | G105, G107, G113 |
| T002 | P0B | rr-p0-wt-session | Worktree session tool: stop destructive sweeps, stash and prune hazards; macOS temp paths | 15 | 2 | 7 | G104, G105, G106, G203 |
| T003 | P0C | rr-p0-pack | Bootstrap packer and regen: work on macOS, pack the tracked set, stop tests rewriting the repo | 8 | 1 | 3 | none |
| T004 | W01 | rr-orch-core | Orchestrator core: resume correctness, cursor, receipts, remainder policy | 10 | 1 | 5 | G101, G106, G107, G202 |
| T005 | W02 | rr-orch-driver | Orchestrator driver and run lease: exit codes, approvals, resume, lease races | 8 | 1 | 5 | G101, G102, G106, G202 |
| T006 | W03 | rr-agent-exec | Agent-session executor and thin worker: stale outputs, env scrub, output truncation, timeouts | 6 | 2 | 6 | G102 |
| T007 | W04 | rr-orch-sandbox | Verified sandbox: session outcome, attestation, policy limits, isolation gate | 13 | 2 | 8 | G101, G102, G106 |
| T008 | W05 | rr-orch-egress | Egress broker and network: port typing, byte limits, Host header, ledger integrity | 7 | 2 | 5 | G102, G106 |
| T009 | W06 | rr-orch-decision | Decision adapter, consult redaction, phase compiler, autoresearch adapter | 6 | 2 | 6 | G102, G106 |
| T010 | W07 | rr-lib-store | Orchestration store and progress tracker | 5 | 1 | 4 | G102, G106 |
| T011 | W08 | rr-lib-rollout | Rollout canary/rollback, evals reports, consumer adapters | 5 | 1 | 4 | G106, G107 |
| T012 | W09 | rr-lib-publication | Publication, HTML rendering, compatibility runtime | 5 | 1 | 4 | G103 |
| T013 | W10 | rr-completion | Completion supervisor: continuation plugin budget, evidence gate, lineage, CLI parity | 11 | 2 | 13 | G103, G106, G107, G203 |
| T014 | W11 | rr-guards-build-review | csm-build and csm-review loop guards and state transitions | 6 | 3 | 5 | G102, G203 |
| T015 | W12 | rr-guards-plan | csm-plan loop evaluator, closure, journal digests, dependency validation | 7 | 1 | 3 | G106, G107, G113 |
| T016 | W13 | rr-check-suite | Conformance gate: tracked-file listing, orphan-test gate, corpus schema coverage, stale scripts | 6 | 2 | 7 | G105 |
| T017 | W14 | rr-scan-shared | csm-scan shared layer: safe git execution, bounded manifest reads, TOML parsing, file enumeration, secret families | 14 | 2 | 11 | G109, G110, G205, G302 |
| T018 | W15 | rr-scan-pipeline | csm-scan pipeline: NORMS.json redaction and privacy status, whole-scan aborts, CLI and plugins | 11 | 2 | 9 | G105, G106, G109, G110, G205 |
| T019 | W16 | rr-scan-data | csm-scan data dimension: SQL/ORM extraction correctness and honest failure reporting | 6 | 2 | 5 | G110 |
| T020 | W17 | rr-scan-api | csm-scan API dimension: OpenAPI, routes, CLI/exports, GraphQL, protobuf, quadratic paths | 4 | 2 | 4 | G111 |
| T021 | W18 | rr-scan-deploy | csm-scan deployment dimension: Terraform, Dockerfile, Kubernetes/Helm/Compose | 4 | 2 | 5 | G111 |
| T022 | W19 | rr-scan-arch | csm-scan architecture, conventions, git and stack dimensions | 7 | 3 | 8 | G109, G110, G205, G206 |
| T023 | W20 | rr-scan-maint | csm-scan maintainability: tokenizer string state, complexity attribution, duplicates | 9 | 2 | 10 | G110, G112 |
| T024 | W21 | rr-scan-assurance | csm-scan assurance, governance and practices dimensions | 7 | 2 | 5 | G109, G205 |
| T025 | W22 | rr-scan-ops | csm-scan operations, testing, config, documentation and security dimensions | 9 | 2 | 13 | G109, G111, G205, G206 |
| T026 | W23 | rr-browse | csm-browse: process cleanup on macOS, navigation errors, container safety, redaction, capture | 12 | 3 | 8 | G108, G204 |
| T027 | W24 | rr-upload | csm-upload: config safety, secret scan coverage, collisions, honest publication status | 8 | 2 | 4 | G108 |
| T028 | W25 | rr-autoresearch | csm-autoresearch: optimizer fairness, ledger durability, provider verdicts, budgets | 15 | 2 | 14 | G103, G106, G113, G201 |
| T029 | W26 | rr-ddd | csm-ddd: safe git execution, report redaction, graph caps, locks, clarity | 12 | 2 | 7 | G103, G204 |
| T030 | W27 | rr-small-skills | csm-make-tests ledger identity, csm-review-python, csm-deep-research, csm-grill, csm-bdd-tdd | 4 | 1 | 7 | G201, G204 |
| T031 | W28 | rr-ci-docs | Makefile and CI gates that cannot fail, orphaned tests, documentation drift | 9 | 2 | 6 | G105, G106 |
| T032 | W29 | rr-hooks-trace | Pre-commit hooks and trace log: guard correctness, formatter coverage, verifier flags, rotation, redaction | 7 | 1 | 4 | G105 |
| none (added after the plan) | W30 | rr-deps | Dependency advisories (added after the plan) | 1 | 0 | 1 | none |

Total: 33 lanes, 264 finding ids.

T033 to T037 (serial integration, documentation deltas, full gates on merged `main`, independent review, push and CI) have no lane of their own. Their evidence is in the verdict file.

### Finding ids per lane

- P0A: C-01, C-03, C-13, C-14, C-12b, L-01, L-04
- P0B: D-01, D-02, D-03, D-04, D-05, D-09, D-10, D-11, D-12, D-19, D-20a, J-05b, J-13a, L-05b, L-06
- P0C: D-07, D-08, D-20b, J-05a, J-11, J-03, L-08a, L-08b
- W01: A-01, A-03, A-04, A-05, A-12, A-13, A-14, A-16, C-05, B-20b
- W02: A-06, A-07, A-09, A-10a, A-11, A-15, A-18, J-13b
- W03: A-08, B-06, B-07, B-08, B-09, B-10
- W04: B-02, B-03, B-11, B-12, B-13, B-15, B-17, B-22, B-23, B-24, B-01b, J-06, J-08
- W05: B-01, B-04, B-05, B-14, B-16, B-18, J-07
- W06: B-19, B-20a, B-21, I-03, I-18a, L-07c
- W07: C-02, C-06, C-11, C-16, C-19a
- W08: C-04, C-07, C-15, C-17, C-18
- W09: C-08, C-09, C-10, C-12a, C-19b
- W10: E-01, E-07, E-08, E-09, E-12, E-13, E-14, E-15, E-16, E-18b, E-20a
- W11: E-02a, E-03, E-04, E-05a, E-10, E-19
- W12: E-02b, E-05b, E-06, E-17, E-18a, L-02, L-07a
- W13: D-06, D-20c, E-20c, J-12a, J-14, L-08c
- W14: F-01, F-03, F-04, F-07, F-09, F-10, F-11, F-17, F-18, G2-01, G2-03, G1-09b, G2-14a, L-03
- W15: F-02, F-05, F-06, F-08, F-12, F-13, F-14, F-15, F-16, F-19, F-20
- W16: G1-02, G1-03, G1-06, G1-14, G1-15, G1-18
- W17: G1-09a, G1-10a, G1-12, G1-13
- W18: G1-07, G1-08, G1-11, G1-19
- W19: G1-04, G1-05, G1-10b, G1-16, G1-17, G1-20, G1-21
- W20: G2-02, G2-09, G2-10, G2-11, G2-12, G2-19a, G2-20, G2-21, G2-26
- W21: G2-05, G2-06, G2-07, G2-08, G2-18, G2-24, G2-25
- W22: G2-04, G2-13, G2-14b, G2-15, G2-16, G2-17, G2-19b, G2-22, G2-23
- W23: H-03, H-04, H-05, H-08, H-09, H-10, H-11, H-12, H-13, H-14, H-15, H-19
- W24: H-02, H-06, H-07, H-16, H-17, H-18, J-04, L-07b
- W25: I-06, I-07, I-09, I-10, I-11, I-12, I-13, I-14, I-15, I-16, I-17, I-18b, I-19, I-20, L-07d
- W26: I-02, I-04, I-05, I-21, I-22, I-23, I-24, I-25, I-26, I-27, I-30, I-32
- W27: I-08, I-28, I-29, I-31
- W28: J-02, J-05c, J-10, J-12b, J-15, J-16, A-17, D-13b, L-05a
- W29: D-13, D-14, D-15, D-16, D-17, D-18, L-05c
- W30: L-09

The ids held by a lane but not listed on its plan task are L-08a and L-08b (T003), L-07c (T009), L-07a (T015), L-08c (T016), L-07b (T027), L-07d (T028), L-05c (T032) and L-09 (W30, which has no plan task). No commit subject names L-08a or L-08b; the lane report and audit round r2 record them as handled.

### Gap lanes

| Lane | Subject |
| --- | --- |
| G101 | Orchestrator core: resume, approvals, isolation gate, progress and worker state |
| G102 | Orchestrator runtime edges: sandbox egress, worker process, decision redaction and the run driver |
| G103 | Versioned schemas, completion gates and autoresearch |
| G104 | Worktree session tool, trace log and trace verifier |
| G105 | Packer, hook installer, suite checker, Makefile and CI gates |
| G106 | Documentation: every doc-only gap |
| G107 | Plan and build guards, shared libraries and csm-ddd |
| G108 | csm-browse and csm-upload |
| G109 | csm-scan secrets, redaction, containment and structure scanners |
| G110 | csm-scan pipeline: enumeration, git facts, disclosure and configuration |
| G111 | csm-scan API, data, deployment and workflow extractors |
| G112 | csm-scan tokenizer, assurance scanner and the red fixture baseline |
| G113 | csm-scan plugin loader: path policy on macOS and symlinked checkouts |
| G201 | Documentation: false report version, stale citations, undocumented artifact wrapper, one skill wording |
| G202 | Orchestrator: sandbox approval check, resume, child environment, egress row, agent-session signals |
| G203 | Tooling and guards: temp registry and cleanup, packer tests, build guards, export store |
| G204 | Skill libraries: research resume, browse capture and consent, ddd redaction, autoresearch proposer |
| G205 | csm-scan shared layer: ignore files, git hardening, omitted names, SARIF bound, secret families |
| G206 | csm-scan deep scanners: lefthook secrets, duplicate functions, Rust super paths, false action pins |
| G302 | csm-scan: lost or undisclosed results, blocked enumeration, and Markdown wording |
| G401 | Correct three false statements: resuming a failed session, command-line passwords, who can reach the self-hosted macOS runner |
| G490 | csm-ddd: Go single-import forms the remediation stopped matching |

## Audit rounds and what each found

| Round | Who | Result | Followed by |
| --- | --- | --- | --- |
| r1 | 17 auditors at `ef4dba2` | 215 gaps reported, 145 distinct | 13 lanes, G101 to G113 (G113 was added for one further gap) |
| r2 | 17 auditors at `5352a1d`, every finding examined from scratch | 40 entries: 10 gaps and 30 follow-up observations | Lanes G201 to G206 and G302, shared with r2b |
| r2b | Supplement at `79d4160`: six trace and worktree ids, and hand-offs between gap lanes | 17 entries: 15 gaps and 2 follow-up observations | As above |
| r3 | 8 auditors at `1e37aa8` | All 48 gap ids of the second gap round confirmed closed in code. Three wrong statements in documents and comments (reported under five ids) and seven minor follow-ups | G401 (the three statements) |
| r4 | 2 auditors at `1b4ed83` | Two of the three corrected statements confirmed, and the orchestrator's own commits and the gates on merged `main` found clean. One sentence about `--password <value>` in `csm-scan/SKILL.md` was still too broad (reported again as X3-ORCH-2). One minor follow-up | A direct correction of that sentence (see below) |

Two further changes followed r3. Lane G490 fixed a small regression in the Go import parser of `csm-ddd` that lane G107 had introduced and its verifier had noted. One r3 follow-up, X3-ORCH-3 (no policy test stopped another job or workflow from selecting a self-hosted runner), was fixed directly with a test in `tests/workflow-trigger-policy.test.mjs`. The other six r3 follow-ups stay open.

After r4 the remaining sentence was corrected directly, without a lane: the text now limits the statement to a value on the same line as `--password`, separated from it only by spaces or tabs, and the documentation test checks each stated case against the redactor. A closing reviewer, independent of the author, checked the corrected sentence at `818818d` (see "Verification and CI").

One more change followed the push of `818818d`. The macOS smoke run on that commit failed in one test of finding C-14, "a new live holder is waited for even if the stuck one never freed an append". The test let an append wait 100 ms for a lock holder that releases after 50 ms, and on a heavily loaded machine one retry can take longer than the 50 ms that are left. This is the likely cause; it was reproduced locally but not proven for the CI run itself. Twelve local runs under load reproduced the failure once. Commit `e87c88d` raises the limits in that test and in the last step of the test before it; it changes no product code. With the limits raised, 25 local runs under load passed, and each test still failed when the behaviour it guards was removed.

### Verifier rounds needed

The counts cover the 53 lanes merged by `1e37aa8`; G401 and G490 came later.

| Group | Lanes | One round | Two rounds | Three or more | No verdict file |
| --- | --: | --: | --: | --: | --: |
| Build wave | 33 | 9 | 20 | 3 | 1 |
| Gap round 1 | 13 | 4 | 7 | 2 | 0 |
| Gap round 2 | 7 | 5 | 1 | 1 | 0 |
| All | 53 | 18 | 28 | 6 | 1 |

The lane without a verdict file is W30. Its evidence is the Linux CI dependency audit and audit round r2.

## Items deliberately left open

"Finding" is an id from the review or one added during the work. "Gap" is an id raised by an audit.

### Still open

| Id | What stays open | Reason |
| --- | --- | --- |
| B-17 | No shipped caller supplies `publishOutput`, so a default verified-sandbox run through the orchestrator ends `no-artifacts`. Success needs a host publisher from an `.mjs` config. | Who writes each skill's artifacts is a design decision; audit r1 accepted documenting it as one of two outcomes. |
| J-06 (related limit) | An effective-isolation report that lowers the tier below the declared one also drops the declared attestation requirement. | Needed for the autoresearch trusted-local route. |
| F-12 | Claim ids, statuses, evidence ids and coverage are still not written to `NORMS.json`. Only the documents were corrected. | Adding them needs a schema change. |
| G2-01 | A file whose path the privacy gate reads as sensitive (for example two capitalised words) is not analysed. It is counted and disclosed. | The privacy gate was left unchanged. |
| I-19 | Without a host `scoreOutput` scorer, candidate code reports its own metrics. | Making a scorer mandatory would break current callers; left to the owner. |
| E-04, E-19 | Evaluator receipts are content digests, not signatures, and the journal has no hash chain. | Disclosed limit of the design chosen. |
| X-D-3 | Some secret shapes are still written to the trace log. | Each further round found contrived shapes; redaction is described as a safety net. The shapes are listed under Follow-up observations. |
| X-H-2 | Some unrelated popups inside a fixed, cookie-marked app shell are still clicked (static, relative or sticky ones, or absolute ones holding only links and buttons). | The gap named only the absolute case. |
| X-Ib-1 | UNC paths glued to a letter or digit, with mixed slashes, multiply escaped, or with a share name starting with punctuation are not redacted. | Outside the shapes the gap named. |
| X-F-2 | Command-line passwords are handled by redaction patterns only. An unquoted all-letter value followed by more text can remain in `NORMS.json`, as can any value that is not on the same line as `--password` or is a separate array element. A password is reported as a security finding only if it also matches a token family. | Redaction patterns only, by design. `csm-scan/SKILL.md` states the limits. |
| X-Ba-1 | An agent session is not stopped if its watchdog is also killed, or for processes moved to another process group. | Accepted remainder. |
| X-XREQ1-1 | `csm-scan` writes `NORMS.json` as an envelope that the default resolver refuses; a host has to wrap records. | Documented rather than changed. |
| X-G2a-2 | A `function*` generator is reported as anonymous (lines are correct). | Different cause; predates the lane. |
| X-A-4, X-XREQ2-2 | Other `file:line` citations in `docs/config-inventory.md` remain and several have drifted. | Optional under the gap note; not re-verified. |

### Recorded as not a defect

No whole finding was recorded as not a defect, and the review retracts none. These are parts of gaps and of requests one lane made to another.

| Id | Reason |
| --- | --- |
| G106/stale-citations (quotation half only) | The quoted words are present in `csm-deep-research/SKILL.md`, so only the line citation was changed. |
| L-07e ("symlinked checkout" half only) | The only production caller already passes a resolved path to the plugin loader. |
| W01/savecursor-revision-note | A note about an assumption; no change was requested. |
| W03/doc-env-scrub | The documentation change was optional and the existing sentence is still true. |
| W07/resume-reconciliation | A verifier probe showed the store already blocks the child call. |
| W11/journaled-future-cycle | Optional request; an inflated journaled cycle does not keep a verdict fresh. |
| W19/no-decorate | The git dimension strips decorations itself and the pipeline reads only the commit hash, so the flag was not needed. |
| W25/promote-callers | The host supplies candidate hashes and approval, so no caller in the repository needed changing. |
| W28/remainder-verified | A run that enters a remainder phase cannot end VERIFIED in the current code. |
| G102/in-process-adapter-message | Wording request only; the existing message is accurate and the run fails closed. |
| G103/verdict-v2-doc | No document describes the completion verdict, so none was wrong. |

W21/provider-node-limit was also recorded as not a defect in the first audit round. It was later overtaken: the related limit was raised as G112/sbom-provider-limit and fixed by lane G302.

### Deferred by a lane and closed later

These are not open. They are listed so that a deferral found in a lane's history can be traced to its end.

| Id | What the lane deferred | Closed by |
| --- | --- | --- |
| B-20b | Decision state still sent unredacted (lane W01) | Lane W06; audit r2 section Bb |
| D-20a | Temp directory registration | Gap lane G105 |
| E-09 | Binding a completion verdict to the plan digest | Gap lane G103 |
| E-14 | Loop guard accepting an unrelated plan | Gap lane G107 |
| F-03 | FIFO `package.json` still hung the scan | Gap lane G109 |
| F-09, F-11 | `NORMS.json` did not disclose git or enumeration failures | Gap lane G110 |
| F-13 | Retry setting had no consumer | Gap lanes G105 and G110 |
| F-19 | Scan counted its own output file | Gap lane G110 |
| G1-03 | Confidence not lowered on failed or partial extraction | Gap lane G110 |
| G1-19 | Block scalar sub-item (lane W18) | Gap lane G111; audit r2 section G1 |
| G2-04 | Raw package scripts and lefthook lines in output | Gap lanes G109 and G206 |
| G2-17 | Two URI and Basic-auth patterns in the shared token families | Gap lane G109 |
| I-16 | Blocked report said baseline `ok` | Gap lane G103; document corrected by G201 |
| I-32 | Proposal deduplication lost distinct paths | Gap lane G103 |
| L-02 | A test rewrote a tracked evidence file | Patch applied at integration; audit r1 and r2 section L. Its leftover temp file was fixed by gap lane G107 (X-L-6) |
| L-09 | Dependency audit not verifiable on macOS | CI run including the dependency audit passed (orchestrator log); audit r2 section L reports it closed |

## Verification and CI

### Final verification

Three independent checks cover the 37 tasks. Their per-task evidence is in the verdict file.

| Check | Commit | Scope | Result |
| --- | --- | --- | --- |
| Final verification: 14 fresh verifier agents that built and audited none of the work | `33cca15` | T001 to T036: one verdict per task, one status per finding | T001 to T035 complete. Of 255 findings, 253 fixed and 2 deferred as recorded (B-17, F-12). No blocking issue; four minor follow-ups. T036 judged incomplete at that commit |
| Closing review: one fresh reviewer | `818818d`, then `e87c88d` | The last open gap (X3-ORCH-2), the gates, and T036; then the test change in `e87c88d` | At `818818d`: gap closed, no issue found, T036 complete, on condition that the full `make test` passes in CI. At `e87c88d`: the test change found sound (slowing each refused lock attempt reproduced the failure in the earlier test, and each of the two tests still failed when the lock behaviour it covers was broken), T036 complete on the same condition for that commit, and one minor follow-up |
| Record review: one fresh reviewer | `818818d`, then `e87c88d` | T037 (push and CI) and these records | At `818818d`: T037 incomplete, because the macOS smoke run had failed, and corrections to these records, which were applied. At `e87c88d`: T037 complete, and the corrections found applied |

The final verification ran in parallel with the last fixes to save time, at a reduced depth: each original review experiment was re-run for critical and high findings, for findings an audit had reported as gaps, and for two others per task (234 experiments in all), and 139 fixes were reverted to see their regression test fail. Other findings rest on the fix commit and its passing regression test. It judged T036, the review loop itself, incomplete at `33cca15` because the three statements found by audit round r3 were still open at that commit.

The final verification did not cover what merged after `33cca15`: the documentation, comment and test changes of lane G401, the one sentence corrected after r4, and the test limits changed in `e87c88d`. The first two are covered by lane G401's own verifier, audit round r4, the closing review, the gates and CI; the last by the closing review, the gates and CI. No product code changed after `33cca15`.

### Local gates

At `1e37aa8` the four gates and all 23 `make test` targets exited 0 on macOS. The four gates were also run for each later merge. At `33cca15` the final verifier for T035 re-ran ten of the test targets with exit 0. An eleventh, `test-browse-unit`, failed on a heavily loaded machine because one recorder test timed out; that test file passed when run alone, and the whole target was not repeated. Four more targets were stopped unfinished because of load, with no failure up to then. The whole of `make test` was not run locally on the final commit `e87c88d`; on that commit it is part of the Linux CI job "Repository gates".

### CI

Two workflows run: "CI" on Linux (six jobs) and "macOS portability smoke". The smoke ran on a self-hosted macOS runner because GitHub-hosted macOS runners were not being allocated.

| Commit | CI run | macOS smoke run | Result |
| --- | --- | --- | --- |
| `96aa0e6` (review branch) | 51138469164 | 51138469231 | Green |
| `1584fab` (review branch) | 51156705559 | 51156705543 | Green |
| `3cf632e` (review branch) | 51161902933 | 51161903150 | Green |
| `1e37aa8` (review branch) | 51163449372 | 51163449510 | Green |
| `1b4ed83` (`main`) | 51185194050 | 51185194026 | Green |
| `818818d` (`main`) | 51189488436 | 51189488353 | CI green, all six jobs. macOS smoke failed: 149 tests passed and one failed (the C-14 lock-wait test described above), and the mirror check after it was skipped |
| `e87c88d` (`main`) | 51194764397 | 51194764313 | Green |

The CI statement for this work refers to the code commit `e87c88d`, not to the later commit that adds these records.

## Not exercised locally

- Docker-gated tests: Docker was not running on the development machine. Most of them run in Linux CI (jobs "Repository gates" and "Adapter integrations"). Not run there either: the five Docker tests in `csm-autoresearch/test/docker-provider.test.mjs` and the `csm-browse` test that the container bridge address refuses unauthenticated access. The "Adapter integrations" job covers the generated Docker sandbox by other tests.
- Two tests that call a live decision API (`tests/offline/decision-live-parity.test.mjs`) were skipped both locally and in CI.
- `make audit`: it is Linux only. It is verified by the CI job "Dependency audit".
- `csm-upload/scripts/upload.mjs` was never run directly. Its coverage is unit tests and `make test-upload`.
- Linux behaviour of several fixes was not checked by the local verifiers or auditors; some branches were checked by reading only.

## Follow-up observations

There are 123 observations, recorded and not fixed. Most come from verifiers, builders and auditors and were not re-tested unless marked "(checked in code)", so confirm each before acting. The name in brackets is the source: a lane's verdict or report, or an audit round. The FU numbers are assigned by this record.

### Orchestrator

- FU-001: If the step cap stops a run between a failed first attempt and its retry, resume stays blocked for good (fails closed). (W01 verdict)
- FU-002: Resume after an isolation-gate block has no test. (W01 verdict)
- FU-003: Two concurrent runs of the same run id can end one of them as an unhandled exception, without a double dispatch. (W01 verdict, G101 verdict)
- FU-004: A process killed after `worker.failed` and before its receipt can leave the worker row failed after resume, on a node with no cursor. (G101 verdict; by reading)
- FU-005: A fresh bypass start checks for the result file before taking the lease and not again, so a start overlapping the end of another run could dispatch twice. (W02 verdict; by reading)
- FU-006: `REQUIRES_REVIEW` exits 0 even when a final reviewer was supplied; documented in the driver header. (W02 verdict)
- FU-007: A receipt whose outcome status is not a string falls back to the first status instead of `blocked`. (W07 verdict)
- FU-008: A cancelled-after-dispatch result still returns the retryable status `incomplete`. (W06 verdict; not tested)
- FU-009: The driver prints only status and reason; the publish-output failure message is only in the returned result. (G102 verdict)

### Worker runtime and sandbox

- FU-010: Child environment scrubbing is a name denylist: URL userinfo with `/` in the password, and password names with no separator before `PASS`, can pass through. (W03 verdict; audit r2)
- FU-011: A grandchild that does not hold stdout outlives a successful thin worker. (W03 verdict)
- FU-012: Complete output from an agent that exits non-zero is accepted. (W03 verdict)
- FU-013: `publishOutput: null` is refused as "not a function"; only `undefined` means absent. (W04 verdict)
- FU-014: A heartbeat carrying a new attempt before "started" leaves a worker shown as failed (display only). (W04 verdict)
- FU-015: Attestation does not check `seccomp=unconfined` or `apparmor=unconfined`. (W04 report and verdict)
- FU-016: With a ledger file path, the ledger object is cached per run id, and separate processes sharing one file are not coordinated. (W04 report)
- FU-017: An upstream without a timeout gets no ledger row until it settles. (W05 verdict)
- FU-018: A `101` reply without an `Upgrade` header resolves with status 101 instead of rejecting. (G102 verdict)

### Shared libraries: durable files, store, rollout, publication

- FU-019: Lock claim and release files left after a `SIGKILL` are never swept. (P0A verdict)
- FU-020: A transient `lstat` failure is treated as a vanished lock. (P0A verdict; by reading)
- FU-021: The stuck-lock record for a path stays until an append on it succeeds, so it grows slowly in a long-lived process. (P0A verdict)
- FU-022: On Linux, a directory swapped between validation and open can still redirect a write or lock (unchanged from the base). (P0A verdict; by reading)
- FU-023: If the version replaced by the bad one is not itself known-good, rollback falls back to the last-registered known-good version, not the most recently active one. (W08 verdict)
- FU-024: Export store cleanup never removes an output that has no metadata file. (W09 verdict)
- FU-025: The publication file-name heuristic trusts a self-declared `csm-*` schema id. (W09 verdict)

### Worktree and cleanup tooling, packaging

- FU-026: A small window remains between the status check and the stash apply or reset in worktree merge. (P0B verdict)
- FU-027: With local `main` behind the remote, the guarded-path check misses changes that only the remote has. (P0B verdict)
- FU-028: `create` still sweeps a landed, clean lane, including ignored files, even if another session is in it. (P0B verdict)
- FU-029: An unknown `--remove-kept` path is refused but exits 0; `--remove-kept` with no value takes the next flag as its directory (nothing is deleted). (G203 verdict)
- FU-030: The trusted system-link rule is duplicated in the packer, and the source-set rule exists in both the suite check and the packer. (G105 and W13 verdicts)
- FU-031: The regen test runs `git init` and `git add` with the ambient git environment, so inherited `GIT_DIR` or `GIT_INDEX_FILE` could point it elsewhere. (P0C verdict; audit r2)
- FU-032: One bootstrap test ran 167 seconds under load against a 300 second limit. (P0C verdict)
- FU-033: Linux process start-time parsing for temp directory ownership was checked by reading only. (G203 verdict)

### Trace log

- FU-034: trace log redaction still writes an upper-case cookie variable with a value and no `name=`, after an empty authorisation header or key label. (G104 report and verdict)
- FU-035: trace log redaction still writes a token on the line after `Bearer` or `Basic` that is followed by a colon, or by `=` and more text. (G104 report and verdict)
- FU-036: trace log redaction still writes YAML list or mapping forms where the flag or name and the value are on separate lines. (G104 report and verdict)
- FU-037: trace log redaction still writes a bare value followed by an escaped line whose secret name sits behind a path-like prefix. (G104 report and verdict)
- FU-038: trace log redaction still writes a secret glued to a second secret name; a repeated token keyword after `Bearer`. (G104 report and verdict)
- FU-039: trace log redaction still writes header pairs with the value before the name, keys in between, an unterminated quote or an unlisted header name. (G104 report and verdict)
- FU-040: trace log redaction still writes Ruby hash-rocket syntax, and JSON nested three levels or pretty JSON encoded twice. (G104 report and verdict)
- FU-041: trace log redaction still writes names preceded by certain control, percent or terminal colour escapes. (G104 report and verdict)
- FU-042: trace log redaction still writes line continuations or real newlines between a flag and its value outside an array. (G104 report and verdict)
- FU-043: trace log redaction still writes a cookie with no `=` or `;`, cookie arrays held as JSON text, some short password key names, array values starting with `--`, and short `curl` cookie and proxy flags. (G104 report and verdict)
- FU-044: trace log redaction still writes unusual or very long first cookie names. (G104 report and verdict)
- FU-045: trace log redaction still writes a bare credentials or API-key word followed by a value in prose. (G104 report and verdict)
- FU-046: trace log redaction still writes a value-less name, scheme or flag followed by a diff-added, PowerShell environment or quoted-key password line. (G104 report and verdict)
- FU-047: trace log redaction still writes two secrets on one line joined by an unspaced pipe. (G104 report and verdict)
- FU-048: Redaction also over-redacts by design, for example the rest of a line after an unquoted cookie header. (G104 report)

### csm-scan

- FU-049: A path over 512 characters raises a string limit and marks the scanner failed. (W14 verdict)
- FU-050: The environment-secret-assignment pattern was measured as quadratic on repeated key words; the later pattern fixes do not name it. (W14 verdict; lane report G205)
- FU-051: Tracked names containing a backslash are listed twice. (W14 verdict)
- FU-052: Some vendor `ADD` statement forms still become a field, and a multi-column T-SQL `ADD` records only the first. (W16 verdict)
- FU-053: A very long repeated derive attribute takes seconds, as on the base. (W17 verdict)
- FU-054: Unterminated heredocs are quadratic, bounded by the file size cap. (W18 verdict)
- FU-055: Same-file Kubernetes references can bind to a same-named object in another namespace, as on the base. (W18 verdict)
- FU-056: Long runs of blank lines or repeated characters stay quadratic in the convention and architecture passes. (W19 verdict)
- FU-057: TypeScript optional members (`a?:`) still count as ternaries in complexity. (W20 verdict)
- FU-058: Nested lower-case `notice.md` or `copyright.md` no longer count as licences, and `LICENSE.pl` is read as Perl. (W21 verdict)
- FU-059: A `USER` line inside a heredoc counts as a user; a code fence with a backtick in its info string hides later README headings; tests under `.tox` and `build` are counted. (W22 verdict)
- FU-060: Some HTTP client declaration forms are still reported as server routes; an anchored block scalar is flagged unsupported; a quoted job id with a space before the colon is dropped. (G111 verdict)
- FU-061: Two contrived TypeScript generic forms still hide callbacks. (G112 verdict)
- FU-062: A licence file naming only the Business Source License beside an Apache mention is classified Apache-2.0. (G109 verdict)
- FU-063: The comment-density line still says "sampled" although every file is counted (checked in code). (G109 verdict)
- FU-064: Some credential forms are still published: escaped-quote authorisation headers, header set through a function call, the ApiKey scheme and some lower-case password names. (G109 verdict)
- FU-065: The console "Detection coverage" line can print 100 where the written artifact says 99. (G110 verdict)
- FU-066: An unsafe ignore file at, below or above the scan root makes the whole scan ignore version-control ignore rules (disclosed in output). (G205 report and verdict)
- FU-067: Names such as `name@2x.png` and everything under a root-level `@scope` directory are omitted from evidence reads (disclosed). (G205 report)
- FU-068: The new Google API key family also reports public browser keys. (G205 report)
- FU-069: `--password` at the end of a prose line redacts the preceding word. (G205 report)
- FU-070: A lefthook line continued with a backslash reports a redacted program name, and a block-style `run` yields no hook command entry. (G206 verdict)
- FU-071: A `crate::` path from an auto-discovered binary or example resolves against the library root. (G206 verdict)
- FU-072: A trimmed provider list shows the omitted count against the 4096-entry projection cap, so the full shortfall needs subtraction. (G302 verdict)
- FU-073: The static git prose list used by the voice gate does not include the new "unverified" sentence. (G302 verdict)

### csm-browse and csm-upload

- FU-074: "got token" followed by a value in prose, and a few other unusual credential forms, are not redacted. (W23 verdict)
- FU-075: The telemetry redaction call in the collectors is unguarded, so a throw there would end the daemon. (W23 verdict)
- FU-076: The drain call in the session daemon has no test; a click that navigates more than a second later returns early. (W23 verdict)
- FU-077: Redaction misses a signature parameter written with a Unicode escape for the ampersand, or with a quoted value. (G108 verdict)
- FU-078: The orphan-container pass in the sweep still swallows teardown errors. (G108 verdict)
- FU-079: The upload secret scan still accepts a backtick value after a bracketed password key, a plural YAML list, a netrc password without a login, and an empty string concatenated with a value. (G108 verdict)

### csm-ddd

- FU-080: Python `from logging import x` beside a local `logging.py` counts the local file as the target. (W26 verdict)
- FU-081: A rooted path marker with no trailing path is left unchanged. (G107 verdict)
- FU-082: Text redaction is quadratic on very long letter runs, as on the base. (G204 verdict)
- FU-083: UNC redaction also removes some text that is not a path, such as escaped newlines followed by words. (G204 verdict)

### csm-autoresearch

- FU-084: The Docker-related fixes are proven only against a fake `docker` command. (W25 verdict)
- FU-085: `promote()` trusts the caller's content hash and does not recompute it. (W25 verdict)
- FU-086: A malformed changed-bytes value passes the size limit. (W25 and G103 verdicts)
- FU-087: A protected path written with a leading segment and two parent references is silently ignored. (G103 verdict)
- FU-088: A redacted-path form glued to a preceding character and hyphen is not redacted. (G103 verdict)
- FU-089: `budget.timeoutMs` restarts on resume, and nothing tests the refusal of a redacted incumbent. (W25 verdict)
- FU-090: One cancellation test has a one second timeout that is tight on a loaded machine. (W25 verdict)

### csm-deep-research

- FU-091: Consumers of a research envelope no longer see the verified, created or quarantined artifact events; none was found in the repository outside tests. (G204 report)

### Build and plan guards, completion

- FU-092: `validatePlanArtifact` still accepts a hand-written complete record with open tasks, and receipts do not bind the task list; the writer refuses it. (W12 verdict)
- FU-093: `completeBuild` ignores a plan that is itself an array. (G203 verdict; by reading)
- FU-094: `findings: [null]` makes the review loop guard throw (the command line still exits 2). (W11 verdict)
- FU-095: Build records whose journal starts before 2026-10-01 skip two newer validator rules. (W11 verdict)
- FU-096: The guard message names a build-state record for any kind of record. (G203 verdict)
- FU-097: A hand-edited non-numeric continuation count in the budget state is not rejected. (W10 verdict; by reading)
- FU-098: A receipt naming any one of several backticked command fragments is accepted. (W10 verdict; by reading)
- FU-099: An unknown `/3` build state with no readable plan stops with a misleading "no work remaining" reason. (W10 verdict)
- FU-100: The completion check refuses a few command forms the base accepted (subshell, variable as program, an unlisted program beside a listed one). It fails closed. (G103 verdict)
- FU-101: Most failure results for a `/2` verdict are labelled with the `/1` schema. (G103 verdict)
- FU-102: The plan-signal checker throws on a JSON plan whose `tasks` is not iterable and hides later results. (G105 verdict)
- FU-103: Previously saved BDD packages with uncovered criteria are now rejected by `csm-build`; this is intended. (W27 verdict)

### CI, hooks and docs

- FU-104: One suite rule covers only top-level research and review JSON files; signals without backticks are not syntax-checked; the "no committed codemod is stale" test is now vacuous. (W13 verdict)
- FU-105: The docs test for owned-path commits does not catch a revert of `AGENTS.md` or the worktree hygiene document. (W28 verdict)
- FU-106: When lefthook is missing, the hook still prints its advice to use `--no-verify` (checked in code). (W29 verdict)
- FU-107: A file both staged and unstaged is not blocked on a plain commit, as before. (W29 verdict)
- FU-108: The syntax CI job fails closed on a root file name starting with `-`. (W29 verdict)
- FU-109: Two long source lines in the dynamic worker runtime document; one redaction sentence is broader than the code, which does not redact an unquoted `password:` assignment. (G201 verdict)

### Other

- FU-110: Linux was not run by any lane verifier; several branches were checked by reading only. (multiple verdicts)

### From audit round r3

- X3-G201-1: The `csm-browse` binding contract does not state the wrapper `artifactId` that the adapter requires.
- X3-G202-2: An approval whose `expiresAt` is not a full date-time makes `orchestrate()` throw instead of ending `BLOCKED`; it fails closed.
- X3-G205-1: The registered `rg:json` command always times out with the real runner; nothing in `csm-scan/lib` calls it.
- X3-G205-2: Some forms of command-line passwords are missed by redaction, and one port mapping is over-redacted.
- X3-G206-1: A block scalar under a single-quoted key with an escaped quote is still read for `uses:` pins.
- X3-G206-2: `uses:` text inside a multi-line quoted scalar is still reported as a pin.

### From audit round r4

- X4-ORCH-1: The runner allowlist test in `tests/workflow-trigger-policy.test.mjs` does not see a job-level `uses:` of a reusable workflow written in flow style or with unusual indentation, or a `runs-on` key written with an escape. No workflow here is written that way.

### From the final verification

- FV-FV01-1: `wt-session cleanup --apply` run from inside a managed linked worktree refuses that worktree with the reason "main checkout". Refusing is safe; the reason text is wrong.
- FV-FV09-1: The G1-10a timing test does not fail if only the span lookup goes back to a linear scan; it fails when the line lookup is undone as well.
- FV-FV11-1: A two-stage Dockerfile whose last stage is `FROM scratch` is reported as not multi-stage. The review base behaves the same and no finding covers it.
- FV-FV12-1: The I-19 regression test exercises the host scorer only through the generated provider; the trusted-local provider's own scorer code has no test.

### From the close-out

- CO-1: Tests with fixed waits can fail on a heavily loaded machine, and the macOS smoke runs on a self-hosted runner that shares a development machine. Two cases were seen: the C-14 lock-wait test, whose limits `e87c88d` raised, and the `csm-browse` recorder test "startRecorder launches the stubbed ffmpeg", which timed out once after its 9 s wait in the final verification and passed alone. Other tests with fixed waits were not surveyed. (CI run 51189488353; final verification)
- CO-2: The C-14 test "appends behind a stuck lock share one wait instead of each waiting" still requires eight appends to finish within 1200 ms. If each refused lock attempt takes about 120 ms longer, it fails although the lock code behaves as designed. The limit is older than `e87c88d`. (closing review)

## What this record does not claim

- No `csm-build` invocation, build state, evaluator receipt or in-loop guard run exists for this work.
- The plan's Control block and task statuses are untouched.
- The `csm-plan` evaluator would return `blocked` for this plan even with every task marked complete, because of the wording of the T017 and T036 acceptance signals.
- A verdict of `complete` in the verdict file means that the independent verifiers found each task's findings resolved or recorded as deliberately left open. It does not mean that the `csm-build` loop ran.
- The plan pins the bytes of the review file as they were before its remediation record was appended, so that pin no longer matches the file.

## Addition of 2026-12-23: the plan was closed by a verification-only csm-build run

The sections above describe the state on 2026-12-22, when the plan was still `ready` and csm-build had not run. That is still true of the work: no lane was dispatched, integrated or reviewed by csm-build.

On 2026-12-23 a csm-build run (`run-20261223-repo-review-remediation-closeout`) re-ran the gates on one commit, recorded the receipts, and closed the plan after an independent evaluator and separate reviewers judged it. Before that, acceptance signals were repaired in the plan journal: nine when the run opened, three more (T002, T015, and T036 again) after the first independent evaluator named them, and one more (T037) after the second named it. T007, T018 and T028 now exclude the open parts of B-17, F-12 and I-19, and T015 excludes a regression test that detects L-02; plan `repo-review-followups` carries all four, the last as CO-17. T003, T005, T007, T008 and T027 now say that J-03, J-13b, J-08, J-07 and J-04 were missing tests for correct code, and T002 says the same of the dirty-worktree half of J-13a. T017 and T036 were reworded because the signal lint refused them. T037 now describes the push of the verified commit: local main and origin/main were both that commit when it was pushed, and local main has since received commits of plan `repo-review-followups` that were not pushed when the plan was closed. The second evaluator also required that task T010 of that plan name CO-17, which it now does. The receipts are from a second attempt on the same commit: the first attempt failed on one test on a heavily loaded machine and is kept in the evidence file. Two independent evaluators said continue before a third said complete. A candidate closed plan was then shown to two reviewers; one of them found five receipts whose recordedAt was earlier than a run they contain and a wrong count in the completion review, so that candidate was withdrawn, the receipts were re-recorded in a further cycle judged by a fourth evaluator, a second candidate was withdrawn because the same reviewer found two wrong statements in its completion review, a third because the other reviewer found one more, and a fourth candidate, which differs from the second only in that review and in the times and digests that closing writes, was reviewed before this record was published.

The verdict of 2026-12-22 is bound to the plan before close-out and stays as history. The verdict for the closed plan is `2026-12-23-repo-review-remediation-closeout-verdict.json`.
