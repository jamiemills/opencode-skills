# Completion supervisor runbook (opencode continuation plugin)

Operator-facing runbook for the optional, **off by default** opencode
continuation supervisor. The supervisor is a pair of files —
`scripts/opencode-plugin/csm-continue.js` (the plugin wrapper) and
`scripts/opencode-plugin/csm-continue-core.mjs` (the pure decision core) — that
re-enter an active csm-build run when work remains. This document covers what it
does, how to opt in, how to kill it, its budget and no-progress stops, the
mandatory pilot before any rollout, success criteria, rollback, and the
explicitly **unverified** re-entry mechanism.

## Overview

When the opencode host emits a `session.idle` event, the plugin
(`CsmContinuePlugin`) locates the active run's durable record and injects **at
most one bounded continuation prompt per idle**. It does not run the skill's
loop guard. It computes a status-only readiness mirror of it
(`evaluateReadiness`) over the record and its paired plan: it answers "is work
left?", never "is the evidence good?".

Every path is fail-closed and never throws into the host. It is not silent once
a run has been located: decisions and failures are appended to the trace log at
`.agents/logs/trace.jsonl` of the main repository root (when `.agents` exists),
or to an absolute `CSM_TRACE_LOG`. With no run, nothing happens.

The plugin decides, in precedence order (`decideContinuation`):

1. kill switch: `stop` (`kill-switch`);
2. a `csm-build-state/*` record of a revision other than `/1` or `/2`: `stop`
   (`unknown-revision`, fail closed);
3. readiness `exitCode === 0`: `stop` (`no-work-remaining`);
4. `blocked`/`paused` record: `pause` (`blocked-or-paused`);
5. any other readiness code: `stop` (`guard-unrecognized`, fail closed);
6. otherwise budget and progress checks, else `continue` (`work-remaining`).

A live build state whose plan cannot be read, or is not this run's plan, counts
as work remaining. It is continued, within the same budget, with a prompt that
says "Its source plan could not be read".

The supervisor is **OFF by default**. Nothing installs it automatically: the
installer never runs on import and, without `--apply`, is a read-only dry run.
Until it is explicitly opted in it is not present in the plugin directory and
has no effect.

## Opt-in

Opt in only with an explicit `--apply`. Dry-run first to see the plan, then
apply:

```
node scripts/install-opencode-plugin.mjs --dry-run
node scripts/install-opencode-plugin.mjs --apply
```

The default target is `~/.config/opencode/plugins`
(`DEFAULT_TARGET` in `scripts/install-opencode-plugin.mjs`). The installer
writes the **full dependency set** — `csm-continue.js` and
`csm-continue-core.mjs` — together, because the wrapper imports the core by
relative path; both must land or the import breaks (`PLUGIN_FILES`). A second `--apply` is a
byte-identical no-op (unchanged files are skipped, not rewritten). Override with
`--target` / `--source` if needed. The installer prints a machine-readable JSON
summary on stdout.

## Kill switches

Two switches force the supervisor off; both are evaluated first and never
escalate (`decideContinuation`):

- `CSM_CONTINUE_KILL` — set to any truthy value (`1`, `true`, …). Values in
  `{"", "0", "false", "no", "off", "null", "undefined"}` are treated as off, so
  any other non-empty value kills continuation.
- `CSM_CONTINUE_MODE=off` — mode switch; exactly `off` (case-insensitive) stops
  continuation.

Either switch produces `stop` with reason `kill-switch`, so no continuation
prompt is injected. These switches are read fresh from the environment on every
idle, so they take effect without reinstalling.

## Budget and no-progress stop

Two further bounds stop a run that is not making forward progress:

- **Budget.** The default budget is **5** continuations
  (`DEFAULT_MAX_CONTINUES`). Override it with `CSM_CONTINUE_MAX` (a non-negative
  integer; a missing, negative, or non-numeric value falls back to the default).
  When `continues >= maxContinues` the core returns `stop`
  (`budget-exhausted`).
- **Unchanged-digest stop.** Before each continuation the wrapper computes
  `progressDigest` over the record (without its path annotations) and the plan's
  tasks. If it equals the digest recorded at the previous continuation, nothing
  has changed and the core returns `stop` (`no-progress`).

The budget and last digest are held per run (its `runId`, else the tail of the
record path) in `<dir>/.agents/state/csm-continue.json`, so they survive a
restart; delete the file to reset them. A state file that exists but cannot be
read, or whose continuation count is present but is not a non-negative integer,
stops the run (`budget-state-unreadable`). The budget is reserved before
the prompt is dispatched, and concurrent idles of one session are coalesced. A
failed dispatch still spends budget, but may be retried. A missing
`client.session.prompt` is traced and nothing is sent.

The active record is found as described under "Activation and discovery". A
`CSM_CONTINUE_RECORD` or `active.json` that cannot be read does not fall back to
discovery: it is traced as `record-unreadable` and nothing is sent.

`node scripts/csm-continue.mjs` prints the decision the plugin would take next,
including the persisted budget; `--record` and `--plan` are optional.

## Mandatory pilot

**No rollout without the pilot.** Run exactly **ONE real plan** through the
supervisor with the plugin installed and tracing enabled, and count
**stops-per-run**.

- **Measurement.** For the single piloted run, `stops-per-run` is the number of
  supervisor decisions with `action: "stop"` whose reason is **not**
  `no-work-remaining` — i.e. premature stops: `budget-exhausted`,
  `no-progress`, `guard-unrecognized`, `record-unreadable`,
  `budget-state-unreadable`, `unknown-revision`, or `kill-switch`. A legitimate
  `no-work-remaining` stop is the expected terminal condition and is **not**
  counted. Record the run's decisions (from the plugin/trace output or by
  replaying `node scripts/csm-continue.mjs --record <record> --plan <plan>`),
  plus whether the plan actually reached completion.
- **NO-GO threshold.** The pilot is **NO-GO** if `stops-per-run` does not reach
  **0**, or if a **runaway loop** occurs (the supervisor re-enters on an
  unchanged digest without stopping, or the continuation count exceeds
  `CSM_CONTINUE_MAX`). GO requires `stops-per-run === 0` and exactly one
  `no-work-remaining` stop after the plan is genuinely complete.

Do not scale the supervisor to any other run until this single-plan pilot is GO.

## Success criteria

All of the following must hold before the supervisor leaves pilot status:

- `stops-per-run === 0` on the piloted real plan, with no runaway loop.
- The piloted plan reaches genuine completion; the terminal supervisor decision
  is `no-work-remaining` and no continuation is injected afterwards.
- The kill switches take effect: `CSM_CONTINUE_KILL=1` (or
  `CSM_CONTINUE_MODE=off`) yields `stop` / `kill-switch` and zero prompts.
- The budget and no-progress stops fire as specified (`budget-exhausted` at
  `CSM_CONTINUE_MAX`; `no-progress` on an unchanged digest).
- The **re-entry mechanism** below is verified end-to-end.

## Rollback

Disable the supervisor by deleting the two installed files from the plugin
directory. This fully removes the opt-in and requires no restart of the host
plugin loader beyond a normal restart:

```
rm ~/.config/opencode/plugins/csm-continue.js ~/.config/opencode/plugins/csm-continue-core.mjs
```

If a non-default `--target` was used, delete both files from that target
directory instead. The repo sources under `scripts/opencode-plugin/` are
unaffected and can be reinstalled with `--apply`.

## Re-entry mechanism is UNVERIFIED end-to-end

The re-entry mechanism is **UNVERIFIED** until the mandatory pilot passes. The
two load-bearing assumptions below have not been proven end-to-end by this
repository; they are a spike the pilot must settle:

1. **Does `session.idle` fire at turn completion?** The plugin subscribes to
   `session.idle`; it is unverified that the host emits
   it at the moment a turn completes, rather than at some other point.
2. **Does `client.session.prompt` re-enter without deadlock?** The plugin
   injects the continuation with `client.session.prompt`
   (`injectContinuation`); it is unverified that calling it from inside the
   `session.idle` handler re-enters the session cleanly rather than deadlocking.

Treat every behavior above as unproven until the pilot demonstrates both firing
and deadlock-free re-entry on a real plan, and no rollout, promotion, or
documentation claim may assert the mechanism works before then.

## Activation and discovery (T015)

The supervisor is inert until it finds a live run. Resolution order:

1. `CSM_CONTINUE_RECORD` (explicit path, relative to the session directory) — bypasses freshness.
2. `.agents/csm-build-state/active.json` (explicit convention) — bypasses freshness.
3. Auto-discovery of the **newest non-terminal** `.agents/csm-build-state/*.json` that was **updated within `CSM_CONTINUE_FRESH_MS`** (default 6h). The update time is the newest journal event timestamp or `completion.verifiedAt` in the record, not the file time; records older than the window, or more than 5 minutes in the future, are ignored.

The paired plan is resolved (`resolvePlanPath`) from `record.planPath`, then the `inputs[]` entry named `plan`, then `provenance.sourcePlan` as a relative `.json` path; failing those, the `.agents/plans/*-csm.json` whose `artifactId` equals `provenance.sourcePlan`, else one with the record's `runId`. Set the freshness window with `CSM_CONTINUE_FRESH_MS` (milliseconds).

## Pilot result (2026-09-28, GO/NO-GO)

A live pilot was run with `opencode run` 1.18.32 and the installed plugin:

- **`session.idle` fires** at turn completion — confirmed by a project probe plugin (`session.idle` observed exactly once per turn).
- **`client.session.prompt` re-enters the session** — an idle-triggered injection resolved and produced a **second** `session.idle` (a new turn ran).
- **BUT the injected turn is racy under `opencode run`:** a handler that performed a couple of awaited record reads before injecting was torn down before the prompt promise settled (no resolution, no error, no second turn). Non-interactive `opencode run` can exit as soon as the first turn completes.

**Verdict: PARTIAL / NO-GO for `opencode run` as the sole mechanism.** The supervisor is acceptable for an interactive/TUI session that stays alive, but automated csm-build runs (which launch via `opencode run`) must use the **external re-invocation driver** as the reliable path: re-run the build while `node csm-build/lib/loop-guard.mjs --record <state> --plan <plan>` exits `2` (the `scripts/lib/agent-session-executor.mjs` resumable path). Treat the plugin as an opportunistic helper, not the completion guarantee.
