---
name: csm-bdd-tdd
description: Mutate a CSM plan into a BDD+TDD package — spec and test designs. Use ONLY on explicit BDD/TDD requests; never implements.
---

# CSM BDD+TDD

## Progress Tracker

Progress tracking is ON by default for every invocation. Create and maintain a
versioned `csm-skill-progress/1` JSON record via `lib/progress-tracker.mjs` (update it only through `node lib/progress-tracker.mjs update <record> M<id>=<status>[:<fraction>]`, which derives `overallPercent` and normalizes statuses — never hand-edit the JSON); it supplements this skill's lifecycle,
artifacts, permissions, receipts, and evidence and never replaces them.
Declare 3–6 milestones before work begins, each with a positive weight; weights
must total exactly 100%.

Render one overall horizontal bar and one horizontal milestone row as work advances:

```text
TASK PROGRESS  [████████████████░░░░░░░░░░░░] 53%
Milestones
[Specify ✓ 20%] [Red ✓ 15%] [Green ▶ 45%] [Verify ○ 20%]
```

The milestone row has no per-milestone progress bars. Use `✓` complete, `▶` active, and `○` pending. Calculate `completed_weight + active_weight × verified_fraction` using named checkpoints actually completed by this skill. Retries retain one logical item and weight and never add credit. If scope cannot be estimated honestly, emit `TASK PROGRESS  not estimated` and keep it indeterminate. Unknown, skipped, cancelled, blocked, failed, and incomplete work is never silently complete. For a scope change, record old/new scope, reason, and revised weights before recalculating; discarded work gets no retroactive credit. `--quiet-progress` suppresses tracker bars and milestone text only; it never disables tracking, changes JSON state, hides blockers, or suppresses required lifecycle, safety, receipt, or evidence output. `--progress` is never required to activate tracking. At every state transition and at SAVED/COMPLETE/BLOCKED/PAUSED, render the bar and persist the record via `node lib/progress-tracker.mjs update ...` to `.agents/progress/<date>-<goal-slug>-<run-id>-progress.json`, indexed in `.agents/README.md`.

Take a plan produced by `csm-plan` and transform it into a strict BDD + TDD package: a formal spec, executable behavior scenarios (BDD, outside-in), unit test designs (TDD, inside-out), and a **new mutated CSM plan file** whose tasks are traceable to approved scenarios and drive red → green → refactor during a future `csm-build` run. This skill specifies and plans only — it never builds.

## Tmux Session Bootstrap

Run first — before `INTAKE`, any pipeline tool use, or any other section. Not a pipeline state.

1. Derive a tmux-safe `<goal-slug>` from the invocation's goal and prompt: lowercase, hyphen-separated, concise, and stable for this run. The session name is `csm-bdd-tdd-<goal-slug>`.
2. If already in tmux (`TMUX` env set, or `tmux display-message -p '#session_name'` succeeds), rename the current session to `csm-bdd-tdd-<goal-slug>` with `tmux rename-session -t "$(tmux display-message -p '#S')" "csm-bdd-tdd-<goal-slug>"`, unless the user explicitly forbade renaming or chose another multiplexer. If renaming fails, note it and continue in the existing session.
3. If this invocation is already inside an agent session — `CSM_AGENT_SESSION_EXEC=1` or any other `CSM_AGENT_SESSION_*` marker is set, i.e. it is not an interactive human CLI, do not start a detached session and do not end the invocation: skip this step and step 4 and continue the pipeline workflow in-process (the step 2 rename may still apply). Otherwise, if not in tmux, and the user did not forbid tmux or choose another multiplexer, write the original request to a mode-600 temporary prompt file, then launch it without shell interpolation: `tmux new-session -d -s "$session" -- <agent-cli> run --prompt-file "$prompt_file"`; verify the launched invocation received the exact request before ending this invocation.
4. Print the active session name and attach command: `tmux attach-session -t csm-bdd-tdd-<goal-slug>`. Only if a new detached session was launched and no agent-session marker is set (an interactive human CLI) end the invocation — tmux does the mutation from the start; when this invocation is already inside an agent session — `CSM_AGENT_SESSION_EXEC=1` or any other `CSM_AGENT_SESSION_*` marker is set, i.e. it is not an interactive human CLI, never end the invocation and continue the pipeline workflow in-process instead.
5. When tmux is unavailable, forbidden, or a different multiplexer was chosen, note that and continue into the pipeline workflow without renaming or starting tmux.

## Repository Norms

**NORMS.md is entirely optional.** If a `NORMS.md` file produced by `csm-scan` exists in the repo, load its testing and convention norms before generating the BDD/TDD spec package. If not present or not authentic, skip — use standard BDD/TDD defaults, nothing is blocked.

### Detection and validation

Same rules as csm-build: user reference → git-root/NORMS.md → cwd/NORMS.md. Authenticity requires either "Generated by csm-scan" or "## Repository Overview". If absent, warn "NORMS.md found but does not appear to be csm-scan output — conventions may not be accurate". If stale (>30 days), warn. Nothing is blocked.

### Integration

When NORMS.md is loaded:

- **Testing conventions**: Use the detected test framework, naming patterns, and file locations from NORMS.md when designing unit test structures
- **Code conventions**: Reference naming rules and import patterns in the spec's "repository conventions" section
- **Architecture**: Use detected module boundaries and layers when designing component-level tests
- **Traceability**: Link spec scenarios to NORMS.md conventions where applicable
- If no NORMS.md is found, continue with standard BDD/TDD defaults — no blocking

## Activation Boundary

- Activate only when the user's current message explicitly asks to apply BDD/TDD to an existing CSM plan, convert a plan to behavior-driven form, or generate executable specs from a plan.
- This is a specification-and-planning skill. It never writes production or implementation code, never invokes `csm-build`, and never transitions a plan out of `NOT_STARTED`.
- The only allowed writes are the specs folder (spec, features, harness stubs, test designs, validation reports), the new mutated plan file, and one appended pointer line at the end of the source plan directing readers to the mutated plan. The source plan is otherwise never modified.
- `SAVED` is the terminal state. Display the mutated plan path, specs folder path, and validation results, then stop without asking whether to start work.

## Inputs

1. **Source plan**: path supplied by the user; otherwise locate under `.agents/plans/` at the repository root, considering only base plans (non-BDD `*-csm.md` files) — never mutate an existing BDD/TDD mutation. If a BDD/TDD mutation already exists for the selected base plan, ask whether to re-mutate (producing the next version). If multiple plausible base plans exist, ask; do not guess.
2. **Specs folder**: path supplied in the prompt; otherwise `<git-root>/specs/<goal-slug>/`, resolved from the repository's git root rather than the caller's current working directory. All spec artifacts live under it and all paths recorded in the mutated plan are repository-relative (for example, `specs/<goal-slug>/spec.md`). If the resolved folder already contains artifacts for a different plan, ask before proceeding. Record the git-root-relative path in the mutated plan unambiguously.
3. Read the complete source plan, applicable repository instructions, and referenced evidence before writing anything.

## Non-Negotiable Rules

- **No implementation code** in this phase — only specs, scenarios, harness stubs, test designs, and the plan.
- **No scenario** unless it states one behavior, in business language, with concrete data.
- **No task** unless it is traceable to an approved scenario.
- **No approval** unless validation passes and strictness checks show the scenarios are not superficial.
- **No broad context dumps**: every subagent receives only the minimum artifacts its step requires.
- **BDD defines what** (outside-in; acceptance), **TDD defines how** (inside-out; unit-level design). Every unit test design must ultimately serve a scenario.
- **No production code before a failing unit test exists for it** — the mutated plan must encode this red → green → refactor order into every task's actions for the build phase.
- This phase ends at the mutated plan; build happens later in a separate, explicit `csm-build` invocation.

## Safety And Isolation

- The write allowlist is exactly: the specs folder, the new mutated plan file, and a single appended pointer line in the source plan. Never otherwise modify the source plan, project source, configuration, dependencies, or real data.
- Scenario execution may run only specs-folder code (runner + step-definition stubs). Never build or execute project implementation code to validate scenarios.
- Prefer the repository's existing BDD tooling if already installed. Do not install dependencies into the project or system. If no usable runner exists, write framework-agnostic feature files and stubs, mark executability as unverified in the validation report, and record it as an open question for the user.
- Use only synthetic or copied read-only data in scenarios and stubs. Never point scenario execution at real databases, services, credentials, or persistent state.
- Scale ceremony to plan size: small plans may be processed primarily by the primary agent; large plans use parallel subagents per feature or scenario group.

### Subagent Resilience

Fallback ladder when a pipeline subagent (SPEC, SCENARIOS, VALIDATE, TEST_DESIGN) fails — journal every incident in `specs/control.md`, never silently:

1. Minimal-prompt retry of the same agent.
2. Re-dispatch with narrowed scope.
3. Fresh agent.
4. Primary completion of the spec/validation work, with a recorded independence caveat when the primary agent fills in for an independent agent.
5. On quota-type failures (429, rate-limit, out-of-credits, billing) do NOT run the retry ladder — one short backoff retry for transient signals only; hard exhaustion surfaces to the primary agent for pause/stop. Context exhaustion is harness-managed (automatic compaction); if it still occurs it is a non-quota fatal surfaced to the primary, never the retry ladder.

## Interface

- Consumes: a validated JSON `csm-plan/1` descriptor and optional registered JSON norms artifact; legacy `NORMS.md` and Markdown plans, specs, scenarios, and projections are rejected as machine inputs unless explicitly reconstructed by a human
- Produces: `specs/<goal-slug>/package.json` validated by `csm-bdd-tdd/schemas/package.schema.json`, with typed control, scenario, and test-design records, plus a JSON `*-bdd-csm.json` plan descriptor with a typed supersession pointer; Gherkin/Markdown are disposable projections
- The typed supersession pointer is stored in the JSON plan descriptor; legacy Markdown supersession is migration-required history only.
- Hands off: the mutated JSON plan and package wait for an explicit csm-build invocation (human-mediated); legacy Markdown remains read-only history
- Never invokes: csm-browse, csm-build, csm-grill, csm-plan, csm-review, csm-scan, csm-upload, csm-make-tests, csm-review-python, csm-ddd, csm-autoresearch

## Pipeline

`INTAKE -> SPEC -> SCENARIOS -> VALIDATE -> TEST_DESIGN -> MUTATE_PLAN -> VERIFY -> SAVED -> STOP`

At INTAKE, check the base plan's `format:` marker (e.g. `format: csm-plan/1`); on an unknown version, stop and report incompatibility rather than guessing.

Transitions from `VALIDATE` or `VERIFY` may return to `SPEC`, `SCENARIOS`, or `TEST_DESIGN` when artifacts are wrong or superficial. Continue until the gate passes or a genuine user decision blocks progress.

Record every pipeline transition in `<git-root>/specs/<goal-slug>/control.md` (state, timestamp, artifact status, next action) as it happens. On start, if `control.md` already exists in the resolved specs folder, resume from its recorded state instead of restarting. When quota stops a mutation mid-pipeline, `Status: paused` and `Next transition: PAUSED -> RECOVER` are valid control values and the resume rule above covers continuation — same rules as csm-build's `## Pause On Quota`.

### 1. INTAKE

1. Read the source plan; extract the goal, acceptance criteria, design, tasks, and discovered requirements.
2. Resolve and create the specs folder. Record its path for the plan.
3. Classify size: small plans may run SPEC through TEST_DESIGN primarily in the primary agent; larger plans fan out to parallel subagents with narrow context.

### 2. SPEC (Spec Agent)

Produce `specs/spec.md` with: Objective, Scope, Out of scope, Glossary, Assumptions, Constraints, Acceptance criteria, Open questions, Risks.

Rules: define terms before using them; state constraints in testable language; identify unresolved assumptions explicitly; no implementation details; keep it short enough for agents to process reliably.

### 3. SCENARIOS (Scenario Agent)

Produce `specs/features/*.feature` using Gherkin. Parallelize per feature or capability; each subagent receives only the spec and glossary.

```gherkin
Feature: <business capability>
  As a <role>
  I want <capability>
  So that <benefit>

  Background:
    Given <shared precondition>

  Scenario: <single behavior>
    Given <concrete precondition>
    When <single action>
    Then <observable result>
    And <additional observable result>
```

Rules: one behavior and one action per scenario; concrete examples, never placeholders; `Then` observable from the outside; `Scenario Outline` only for true permutations; business language only; include negative cases; assign each scenario a stable id (e.g., `auth-001`).

### 4. VALIDATE (Validation Agent)

1. Create `specs/test-harness/` with runner configuration and step-definition stubs — stubs only, no implementation.
2. Execute every scenario. Each must run and **fail for the right reason**: a failing behavior assertion or unimplemented stub, never a broken harness. A scenario that passes before implementation means the spec is wrong — rewrite it.
3. Strictness (mutation) check: where feasible, temporarily mutate a stub to exhibit the correct behavior and confirm the scenario goes green, then revert. This proves the scenario is wired correctly and capable of detecting behavior. A scenario no stub mutation can turn green is superficial or broken — reject or rewrite it.
4. Record the report in `specs/validation/`: per-scenario execution result, failure reason, and mutation result.

### 5. TEST_DESIGN (Test Design Agent)

For each approved scenario, identify the units of code the build will need and write unit test designs under `specs/tests/design/*.md` or `*.yaml`. Parallelize per scenario; each subagent receives one scenario, the spec, and the template.

Markdown template:

```text
Test: <test name, named by behavior not function>
Scenario: <linked scenario id>
Purpose: <what behavior this test validates>

Given:
  - <precondition>
When:
  - <action>
Then:
  - <expected result>

TDD Approach:
  1. Write test for this behavior (red)
  2. Implement minimum code to pass (green)
  3. Refactor while keeping test green
  4. Repeat for next behavior
```

YAML template:

```yaml
test_id: <test-id>
scenario_id: <scenario-id>
purpose: <what behavior this test validates>
given:
  - <precondition>
when:
  - <action>
then:
  - <expected result>
tdd_approach:
  - Write test for this behavior (red)
  - Implement minimum code to pass (green)
  - Refactor while keeping test green
  - Repeat for next behavior
```

Rules: one assertion focus per test; fast, isolated, deterministic by design; mock or stub external dependencies; document the red → green → refactor approach without implementing; do not over-test trivial code (no vanity coverage).

### 6. MUTATE_PLAN (Primary Agent)

1. Write a new JSON BDD/TDD plan descriptor at the repository root under `.agents/plans/<date>-<goal-slug>-<run-id>-bdd-csm.json`. Never overwrite the source plan or an existing BDD descriptor; on re-runs use a new run ID and refuse any terminal collision. Do not migrate the BDD package or build state in this phase.
2. Use the required `csm-plan` document structure — same sections, with the task block below derived from the base template (Spike candidate intentionally dropped for BDD plans; Scenario and Unit test designs added) — so `csm-build` consumes it without new machinery, with these additions:
   - Open the plan, immediately after the title, with a provenance line: `> This is a BDD/TDD plan based upon an earlier plan. See <source plan path>.` This is the plan's only reference to the source plan — do not repeat it in Control or elsewhere.
   - **How To Execute** and **Control** must both state `Specs folder: <git-root-relative path>`; every task references scenario and test-design paths under it.
   - Carry Control policy values forward from the source plan (e.g., `Commits: disabled`) unless the user directs otherwise; set a fresh Plan ID, `Current CSM state: NOT_STARTED`, and `Cycle: 0`.
   - Tasks derive from approved scenarios only: one task per scenario unless scenarios are tightly coupled.
   - A **Traceability** section mapping: scenario id + feature file → task id → unit test design ids + files.
   - Keep the plan optimized for agentic execution: preserve the full cyclic state machine contract (Control with `Current CSM state: NOT_STARTED`, cycle counter, Progress Journal, and every csm-build-required task field) so a future `csm-build` session can run `RECOVER -> VALIDATE -> SELECT -> DISPATCH -> INTEGRATE -> VERIFY -> REVIEW -> REPAIR -> CHECKPOINT` cycles without improvisation; and maximize safe parallelism — an Execution Graph naming explicit dependencies, the critical path, and the largest genuinely independent parallel groups, with disjoint write scopes inside each group. Enforce BDD/TDD ordering within each task (failing tests first, scenario last) without inventing false dependencies between tasks; scenario tasks with disjoint scopes belong in the same parallel group even across features.
3. Task block format (all csm-build fields preserved):

```markdown
1. [pending] <task title>
   - Task ID: T001
   - Scenario: <scenario id> (<feature file path under specs folder>)
   - Depends on: none
   - Parallel group: G1
   - Risk: low | standard | high (flag security, data, destructive, or public-interface impact)
   - Owned scope: <non-overlapping files/components>
   - Not in scope: <explicit exclusions and do-not-touch items>
   - Actions: TDD cycle — (1) write failing unit tests from designs <test ids/paths> (red); (2) implement the minimum code to pass them (green); (3) refactor while keeping tests green; (4) make scenario <id> pass end-to-end
   - Unit test designs: <test ids and paths under specs folder>
   - Acceptance signal: <exact command running scenario <id> plus its unit tests; expected: all pass>
   - Validation: <supporting checks, cheapest first, with expected results>
   - Acceptance evidence: <recorded runner output for the scenario and its unit tests>
   - Repair attempts: 0
   - Recovery note: <how to detect partial work and resume safely>
```

4. Record supersession in the new JSON descriptor, using a typed pointer containing the source JSON plan path and the mutated JSON plan path. Do not create or update a Markdown supersession pointer. Legacy Markdown plans may retain their historical pointer, but it is migration-required and is never machine input:

```json
---
{"type":"csm-plan-supersession/1","source":"<source JSON plan path>","target":"<mutated JSON plan path>","reason":"bdd-tdd"}
```

The source JSON plan is immutable. If a legacy Markdown projection contains a `Superseded for BDD/TDD` line, leave it as history and require migration before machine consumption.

### 7. VERIFY

The primary agent personally verifies the whole package; do not delegate this gate:

- every source-plan acceptance criterion is covered by at least one scenario;
- every scenario maps to one or more tasks; every task maps back to exactly one scenario or a tightly bound group; every unit test design maps to a task; every artifact references its sources by id and path;
- all scenarios execute and fail for the right reason; strictness (mutation) results are recorded and acceptable;
- no implementation code exists anywhere in the specs folder or the mutated plan;
- the mutated plan opens with the provenance line naming the source plan, the specs folder path is recorded and correct, and all csm-build-required task fields are present;
- the Execution Graph names explicit dependencies, the critical path, and parallel groups whose member tasks have disjoint write scopes, so csm-build can dispatch maximum safe parallelism;
- the source plan is unchanged except for the single appended pointer line, which names the correct mutated-plan path and specs folder.

Hard rejects (validation gate):

- scenario passes before implementation → the spec is wrong;
- no stub mutation can turn a scenario green → the scenario is too weak;
- scenario cannot be mapped to a task → planning is incomplete;
- task with no scenario → reject it;
- task with no unit test design → reject it;
- unit test design not following the TDD approach → reject it.

Address every issue; cycle back to `SCENARIOS` or `TEST_DESIGN` as needed.

### 8. SAVED

Before display, write the machine package at `specs/<goal-slug>/package.json` with `writeBddPackage(path, createBddPackage(overrides), { root })` from `csm-bdd-tdd/lib/package.mjs`; build the overrides from the base plan artifact (`artifactId`, `runId`, `path`, `digest`), the resolved `specs/<goal-slug>/` paths, and the approved scenarios/test-designs/traceability, and validate with `validateBddPackage` against `csm-bdd-tdd/schemas/package.schema.json`. A package that fails validation, or whose `sourcePlan` lineage does not match the base plan, blocks the save — never ship the demo defaults. Validation also refuses a scenario with no test design of its own, a trace that cites another scenario's test ID or path, and an acceptance criterion that no scenario lists in `criteria`; `writeBddPackage` refuses the all-zero placeholder digest.

Commit only when the user explicitly authorizes a commit in the current invocation; otherwise do not invoke Git commit. When authorized, define the owned pathset as the specs folder, mutated plan, and source plan pointer, verify the staged and post-commit pathsets, and use `git commit --only -- <owned paths>` with no bare `git commit`. Unrelated staged paths must remain outside the commit and must not be cleared. Never push unless explicitly requested. If the working directory is not a git repository, skip the commit and note why.

Display: the mutated plan path, specs folder path, scenario and task counts, validation summary (execution + strictness), the commit hash or the reason the commit was skipped, `ready` or `blocked` status, and any user decisions required. State explicitly that no implementation was started and that execution requires a separate, explicit `csm-build` invocation naming the **new** plan. Then stop.

## Specs Folder Contract

```text
<git-root>/specs/<goal-slug>/ (or prompt-specified repository-relative location)
  control.md               pipeline journal: state, progress, resume point
  spec.md                  formal intent and constraints
  features/*.feature       executable behavior specs (BDD)
  test-harness/            runner config + step-definition stubs (no implementation)
  tests/design/*.md|yaml   unit test designs (TDD)
  validation/              scenario execution + strictness reports
  package.json             machine package (createBddPackage/writeBddPackage) consumed by csm-build
```

File rules: one file type, one purpose; stable filenames; no mixed concerns; human-readable first, machine-parseable second; diff-friendly; no implementation code anywhere in this phase.

## Subagent Context Scoping

- Pass each subagent only the current artifact plus directly dependent artifacts.
- Do not attach historical discussion unless it changes the result; do not pass the whole repository when one file is enough; summarize long inputs into bullet facts; prefer structured data over prose.
- Artifact assignments: Spec Agent ← source plan goal/criteria + glossary; Scenario Agent ← spec + glossary; Validation Agent ← feature files + harness; Test Design Agent ← one scenario + spec + template; Planning (primary) ← approved features + test designs + validation report + source plan.

## Anti-Patterns

- Large, vague spec files.
- Scenarios describing internals instead of observable behavior.
- Multiple behaviors in one scenario; placeholders instead of concrete data.
- Tasks with no traceability; freeform subagent prompts with no output contract.
- Mixed spec, plan, and code in one file.
- Passing the entire plan or repository to every subagent.
- Accepting scenarios that pass before code exists.
- Skipping the strictness (mutation) check or accepting a scenario no stub can turn green.
- Writing implementation code in this phase, or writing unit test designs that follow code instead of driving it.
- Over-testing trivial code (vanity coverage).
- Doing TDD while ignoring BDD (losing business alignment), or vice versa.
- Tasks that describe build output without the red → green → refactor order.

## Done Criteria

- Formal spec complete; scenarios executable; all fail before implementation for the right reason; strictness checks recorded and acceptable.
- Unit test designs complete for all scenarios, following the documented TDD approach, traceable to scenarios.
- Tasks derived from approved scenarios only, each with attached test designs, TDD-ordered actions, and a runnable acceptance signal.
- Traceability complete: intention → spec → scenarios → tasks → test designs.
- New mutated plan saved (source plan unchanged except the appended pointer line), specs folder path recorded in it, full validation gate passed, and context minimized for the build phase.

## Jev Advisory Ranking

Jev may provide ADVISORY rankings for this conditional skill; the rankings
NEVER gate routing, alter a verdict, or touch any acceptance, security, or
completion gate. The layer is off by default and observational, so absent or
disabled behavior is unchanged.

## Optional Jev Advisory

When Jev is opted in (`--use-jev` / request-2 decision block), the VALIDATE
strictness check may consult the `bdd-tdd-validation-verdict` advisory point
through the `csm-orchestrate` consult seam. The primary VERIFY gate, hard
rejects, and scenario/mutation execution remain deterministic authorities and
the fallback; absent or disabled behavior is unchanged.
