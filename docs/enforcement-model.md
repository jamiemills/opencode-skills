# In-loop completion enforcement model

A csm session must not end while work in its own durable record is still
outstanding. That is the failure this model removes: a run that stops with
pending tasks because the primary agent judged itself finished. The three layers
below apply to csm-plan, csm-build, and csm-review. csm-orchestrate implements a
narrower, deterministic check on phase failure only (see section 2). opencode has no
Stop hook, so the decision cannot be enforced from outside the loop. Enforcement
therefore lives **inside each csm skill's loop**, once per cycle, and is
per-run.

The model is three layers. The first two make the decision independent and
auditable; the third makes it mechanically unavoidable.

## 1. The three layers

### Per-cycle independent evaluator

At every loop cycle (each forward transition, back-edge, or checkpoint), the
skill dispatches a **fresh evaluator subagent that did not author the current
state**. The evaluator reads only durable state — the goal/acceptance contract
and the record's Control, journal, and task statuses — never chat history, and
must find its own citations in the record. It returns exactly one verdict from
the shared contract:

```
csm-evaluator-contract/1: continue | complete | blocked   (evidence required)
```

The contract is frozen in each skill (`EVALUATOR_CONTRACT` in
`csm-plan/lib/plan.mjs` and `csm-review/lib/loop-closure.mjs`).
`csm-orchestrate/lib/recovery.mjs` also declares a `RUN_EVALUATOR_CONTRACT`, but
no evaluator subagent is dispatched for it (see section 2).

The evaluator's **dispatch** is feasible; its **efficacy** is a CONDITIONAL GO —
independent obedience has not been demonstrated (`docs/enforcement-evaluator-spike.md`).
The deterministic guard below, not the verdict's authority, therefore carries the
enforcement weight.

### Binding receipt

The verdict is not prose. It becomes a typed, content-bound receipt and is
**journaled before the lifecycle cursor advances**; a cycle without a journaled
receipt does not count as evaluated. Receipt digests use the schema-runtime
digest. A non-passing verdict cannot advance to terminal. The receipt must be
digest-intact and evaluated for this record in its current cycle.

Receipts are content digests, not signatures, and journals carry no hash chain:
anyone who can write a record can create a receipt or rewrite its history, so
neither proves who evaluated it.

Where the completion requirement is enforced:

- **csm-plan**: in `closePlan`, `appendPlanJournal` and `writePlanArtifact`.
  `validatePlanArtifact` does not check the receipt, so a passing validation is
  not proof of completion; it does refuse a complete `csm-plan/2` record with no
  tasks or a non-terminal task unless its first journal event is dated before
  `2026-10-01T00:00:00Z`. New csm-plan receipts bind the task list
  (`inputs.tasksDigest`, `spikeCandidate` excluded); receipts without it are
  accepted as before. `appendPlanJournal` refuses `COMPLETE` while tasks are
  open or active (both revisions), and on `csm-plan/2` without a passing receipt
  for this plan, journaled with it. `writePlanArtifact` refuses a new complete
  `csm-plan/2` record with open tasks, no tasks, or no passing receipt; `/1`
  records and drafts are unaffected. A plan with no tasks is never complete
  (`closePlan` refuses it with `empty-plan`).
- **csm-build**: `transitionBuildState` cannot take a `/2` build to `COMPLETE`
  (`completion-gate-required`); only `completeBuild` can, and it ignores
  `requireEvaluator: false` on `/2`. A `/1` transition to `COMPLETE` runs the
  loop guard. Receipts must be digest-intact, carry the same run id and be
  current. `validateBuildState` requires a `complete` verdict only for `/2`
  records whose first journal event is on or after `2026-10-01T00:00:00Z`. A
  `csm-build-state/2` record whose first journal event is before that instant is
  also not held to the journal chain rules, or to the rule that a journal may
  not continue past `COMPLETE` or `SUPERSEDED`;
  the timestamp is self-declared.
- **csm-review**: the loop guard fails on a missing or unknown schema revision,
  a `VERIFIED` claim without a findings array, an unrecognised
  `verificationStatus`, a closure lacking any of `format`, `disposition`,
  `status`, `action` or `evidence`, and a `VERIFIED` record whose
  `verificationStatus.unresolved` is not an empty array.

Separately, the completion-evidence check
(`scripts/lib/completion-evidence.mjs`) compares each completed task's
`executionReceipt` with its `acceptanceSignal`; it compares the command only when
the signal quotes something in backticks.
`scripts/validate-plan-lineage.mjs` applies it to `csm-plan/2` records, except
those it can date before `2026-09-17T00:00:00Z`.
When an acceptance signal names several separately quoted commands, the
completion-evidence check accepts a receipt for any one of them. Commands chained
inside one pair of backticks (`` `make a && make b` ``) count as one command:
only a receipt for the whole chain is accepted. Write one command per signal to
require that command.
The completion-evidence check fails closed on a command it cannot recognise,
such as a subshell, a variable used as the program, or an unlisted program named
beside a listed one with no option or "run" wording to mark it as a command.
It recognises a quoted command when the first word, not counting `!` and
`NAME=value` words, is a program in its `PROGRAMS` list, or a script path that
starts `./`, `scripts/` or `bin/`, or ends `.sh` or `.bash`. It splits words at
spaces and does not read shell quoting, so a leading assignment with a quoted
space (`FOO="a b" make t`) can hide the program. A subshell (`(make t)`), a
quoted program name (`"make" t`) or punctuation stuck to the program
(`make; echo ok`) also does not meet that rule, and neither does a path or a
wrapper before a listed program (`/usr/bin/make t`, `env make t`); the check may
refuse these. Write each command in its own pair of backticks, start it with the
program or script path, keep spaces out of leading assignments, and put no
backtick inside it.

### Deterministic loop guard (the fallback)

A deterministic, status-only guard reads the same durable record and exits
non-zero while any work remains. It is run _inside the loop_ — each cycle and
immediately before any terminal action — never in the Makefile or CI. It fails
closed: an unreadable or malformed record is treated as not-done, never done.
The guard carries the enforcement weight, so completion never depends on a model
choosing to obey a verdict (see `docs/enforcement-evaluator-spike.md`).

Outstanding work is any non-terminal task, a non-empty `control.activeTasks`, or
a non-terminal lifecycle status. Terminal task statuses are
`complete | completed | done | closed | superseded | abandoned | skipped |
verified`; `blocked` is deliberately **not** terminal — it is outstanding work
that must surface to the user, never a silent close.

## 2. Scope: the covered skills

| Skill      | Per-cycle guard command                                            | Receipt / contract                                            |
| ---------- | ------------------------------------------------------------------ | ------------------------------------------------------------- |
| csm-plan   | `node csm-plan/lib/loop-evaluator.mjs guard --record <plan>`       | `csm-plan-evaluator-receipt/1`, `csm-evaluator-contract/1`    |
| csm-build  | `node csm-build/lib/loop-guard.mjs --record <state> --plan <plan>` | `csm-evaluator-receipt/1`, descriptor `evaluator-verdict/<v>` |
| csm-review | `node csm-review/lib/loop-closure.mjs --record <report>`           | `csm-evaluator-receipt/1`, `csm-review-closure/1`             |

csm-orchestrate has no per-cycle independent evaluator, no journaled evaluator
receipt, and no loop guard; its failure-path check is described below.

- **csm-plan** — the guard runs in DRAFT through any closure; `closePlan`
  refuses without a journaled, content-bound `verdict: complete` receipt and a
  clear task predicate. The evaluator also lints acceptance signals, but only
  narrowly: it refuses the `Either ... OR ...` pattern and the `OR
record/defer/waive/skip` escape-hatch pattern. It does **not** reject every
  use of "or", so a signal describing a legitimate disjunction outside those two
  forms is not caught. A genuine deferral becomes a `blocked` task carrying the
  user decision it waits on.
- **csm-build** — each cycle ends with an independent verdict journaled via
  `recordEvaluatorReceipt`; `assertCompletionGate` requires both the guard's
  exit `0` and a `complete` verdict receipt before `COMPLETE`. A `/2` build
  cannot reach `COMPLETE` without a receipt.
- **csm-review** — the evaluator checkpoint gates every forward and back-edge
  transition. A `VERIFIED` save requires (a) a `complete` receipt journaled with
  the transition (process-enforced) and (b) a zero loop-guard exit over the exact
  record revision; a zero exit over a `VERIFIED` record already implies
  `canSaveVerified` (every finding carries a closed remediation-closure/
  disposition link), so it is not a separate machine check. A non-zero guard
  forbids `VERIFIED`; the review may still terminate honestly as
  `INCOMPLETE`/`BLOCKED`. Frozen `/1` review records remain readable and are
  tolerated: mandatory closure applies only to the additive `/2` revision (or a
  finding that already carries a `closure` object), so reverting a `/2` writer
  cannot invalidate an existing `/1` record.
- **csm-orchestrate** — every phase passes through its deterministic technical
  and functional gates and review acceptance. In addition, only when a phase
  fails, `evaluateRunRemainder` (`csm-orchestrate/lib/recovery.mjs`) computes a
  verdict from the failure and the pending work. It is a pure function, not an
  independent evaluator:
  - it records the abandoned work as a `csm-orchestrate-supersession/1` pointer
    in the cursor store, in telemetry, and (when the run stops there) on the run
    result. If the cursor-store write fails, the run emits a `telemetry_loss`
    event and carries on; the pointer is not guaranteed to be durable;
  - the pointer is labelled `resumable`, but that label does not guarantee that
    a resume can continue the run: resume classification applies its own rules
    and blocks a child with a durable failed record;
  - it may direct at most one bounded remainder phase within the caller's
    `remainderPolicy`. The default is `maxRemainders: 0`, and
    `scripts/run-orchestrator.mjs` passes no policy, so none is directed unless a
    library caller asks for it. Without a remainder, the failed phase ends the
    run as `FAILED`, `BLOCKED`, or `INCOMPLETE`. With one, the pending work
    still runs, but the run ends with the original failure's status (or earlier
    on a later gate) and the final review is skipped. Nothing reads the pointer.

csm-orchestrate remains the single coordination entry point. This enforcement
adds **no new acceptance authority**: the evaluator and guard constrain each
skill's own loop and save gate, per run, and never approve or accept external
work.

### No-mock-only rule (manual, not machine-enforced)

csm-review carries a prose checklist rule for live/durable paths: any adapter,
transport, provider, or durable writer MUST have at least one **live or
contract-fixture** test exercising the real wire/disk shape (serialized bytes,
request/response payloads, or on-disk format); a **mock-only** test for such a
path is a defect finding. This rule is deliberately **MANUAL**: its evidence is
the reviewer's cited test file at the pinned SHA, not a schema check, guard
exit, or CI predicate. Nothing in this model — evaluator receipts, the
deterministic loop guard, or `check-suite` — verifies it, so it never blocks a
save and its residual risk is disclosed in the review's Methodology.

## 3. Additive `/2` dual-revision compatibility

The enforcement revisions are **new immutable schema ids**, never edits to the
old ones. `/1` stays byte-frozen history.

| Artifact        | Frozen id               | Additive id             | Schema file                                             |
| --------------- | ----------------------- | ----------------------- | ------------------------------------------------------- |
| plan            | `csm-plan/1`            | `csm-plan/2`            | `csm-plan/schemas/csm-plan.v2.schema.json`              |
| build state     | `csm-build-state/1`     | `csm-build-state/2`     | `csm-build/schemas/state.v2.schema.json`                |
| review findings | `csm-review-findings/1` | `csm-review-findings/2` | `csm-review/schemas/csm-review-findings.v2.schema.json` |

`/2` adds only the enforcement-relevant fields on top of `/1`: a typed
`supersession` pointer plus a terminal `superseded` status for plan and build
state, and a mandatory `closure` record (`csm-review-closure/1`) for review
findings. A `/1` record rejects those additions and is never silently upgraded;
it validates under `/1` and fails under `/2`, and vice versa.

Every reader **accepts both revisions** and selects by the record's own
`schema` id, while each writer emits one revision by default (`/1` unless the
caller asks for `/2`). Readers are revision-agnostic; producers choose. Unknown
revisions fail closed. This is what lets the rollout proceed repo-by-repo
without a flag day. The full consumer list, the byte-frozen guarantee, and the
two-directional validation proof are in `docs/enforcement-compatibility.md`.

## 4. Non-disruption guarantees

The skills are used live by other agents in other repositories, so the rollout
must not perturb concurrent runs.

### Worktree-isolated rollout

Implementation and corpus migration happen in a dedicated `wt/<slug>` worktree
(one goal per worktree). Each worktree has its own index and staging area, so
sibling sessions cannot sweep each other's files into commits and the
conformance gate runs against the worktree's own corpus. The main checkout
stays on `main`; worktree branches merge serially and the gate is re-run after
each merge. Enabling the enforcement in-repo therefore never changes the skills
another session is running from the shared checkout.

### No global lock

Enforcement state is never coordinated through a process-global mutex or a
shared lock file. `writePlanArtifact` persists via `atomicWrite`
(`O_EXCL` + `link`/`rename`) and reads are lock-free; transitions derive a
`structuredClone`, mutate only the clone, and return it, so callers' objects are
never mutated and no two runs share mutable references. The only locks in the
shared runtime sit beside their own append target or pack output root, not in
the skills directory. N concurrent invocations do not serialize.

### Per-run-local state

Enforcement is scoped to the run's own durable record and passed by value. A
per-artifact collision between two writers to the _same_ path still resolves to
one winner (`EEXIST` -> `collision`) — that is a conflict on one artifact, not
global serialization — but distinct runs proceed independently. `tests/
enforcement-parallel-safety.test.mjs` proves the per-run-local model and
concurrent non-serialization; `tests/plan-build-v1-compat.test.mjs` pins the
frozen `/1` contract.

### In-loop precommit gate

A commit is the point where in-loop work becomes shared, so csm-build at
`CHECKPOINT` and csm-plan at `SAVE` must run `make precommit` before any
authorized commit. `precommit` exercises the fast CI gates in order — `make fmt`,
`make regen-check`, `node scripts/check-suite.mjs`,
`pnpm exec oxlint --deny-warnings`, then the core worktree/trace/state unit
suites — so the fast gate is exercised before the commit. The full `make test`
stays CI-only; `precommit` is the bounded, fast subset the loop can afford every
cycle. `make ci-mirror` runs the full Repository-gates sequence (including
`make test`) for use outside the per-cycle loop.

## 5. Rollout

The order is fixed by dependency, and each step is independently mergeable:

1. **Schemas + readers + corpus first.** The additive `/2` schemas, the
   dual-revision readers, and the migrated corpus land before any loop change,
   so the new record shapes are readable everywhere they are written (T002,
   T003, T004).
2. **One skill at a time.** csm-plan, csm-build, csm-review, and
   csm-orchestrate are changed in file-disjoint tasks (T005-T008), each
   independently testable. The csm-plan, csm-build, and csm-review loops carry
   their own guard/receipt tests; csm-orchestrate carries tests for its
   failure-path remainder and supersession record instead.
3. **Serialized regeneration.** The `bootstrap/package/**` mirrors and
   `csm-orchestrate/capabilities.json` are regenerated only by the serialized
   integration tasks, never hand-edited (T011/T012).
4. **Integration acceptance + docs.** The acceptance suite and this model land
   last, once the per-skill behavior is in place (T009, T010).

Because `/1` remains valid and readers accept both, a step can be merged — or
held back — without a flag day or a coordinated global cutover.

## 6. Per-task rollback

Rollback is per task, not per release, because each task's writer and its
readers land together:

1. **Revert only that task's commit.** A misbehaving `/2` writer is reverted on
   its own; sibling tasks are unaffected.
2. **`/1` readers are preserved on purpose.** Every consumer still reads `/1`,
   so reverting a `/2` writer cannot strand or corrupt an existing `/1` record;
   a reverted producer simply emits `/1` again.
3. **No data migration is required to roll back.** `/2` records are additive and
   the terminal `superseded` status is only produced by `/2` writers; a reverted
   tree still reads them through the dual-revision readers until the successor
   task is restored.
4. **Payload mirrors roll back with the serialized task.** The
   `bootstrap/package/**` mirrors and `csm-orchestrate/capabilities.json` are
   regenerated by the serialized integration tasks, so a source rollback is
   followed by a regeneration rather than a hand edit.

The compatibility and parallel-safety tests are the rollback guard: if a future
change mutates the frozen `/1` bytes, upgrades a `/1` record on read, or
introduces a shared lock, the gate fails before the change can reach the live
skills directory.

## 7. Validation

```sh
node scripts/check-suite.mjs
node --test tests/plan-build-v1-compat.test.mjs tests/enforcement-parallel-safety.test.mjs
```

`check-suite` is the conformance gate; the two test files pin the frozen `/1`
contract and the per-run-local, lock-free behavior. The evaluator spike's
feasibility findings and residual uncertainty are recorded in
`docs/enforcement-evaluator-spike.md`.
