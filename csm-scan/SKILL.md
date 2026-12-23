---
name: csm-scan
description: Analyze repos for patterns, conventions, and norms. Never plans or implements; its scanner starts no program other than `git` and `rg`. Its scanner writes its NORMS.json (or --out) artifact, plus a debug trace with --verbose.
---

# CSM Scan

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
[Inventory ✓ 20%] [Analyze ✓ 15%] [Normalize ▶ 45%] [Publish ○ 20%]
```

The milestone row has no per-milestone progress bars. Use `✓` complete, `▶` active, and `○` pending. Calculate `completed_weight + active_weight × verified_fraction` using named checkpoints actually completed by this skill. Retries retain one logical item and weight and never add credit. If scope cannot be estimated honestly, emit `TASK PROGRESS  not estimated` and keep it indeterminate. Unknown, skipped, cancelled, blocked, failed, and incomplete work is never silently complete. For a scope change, record old/new scope, reason, and revised weights before recalculating; discarded work gets no retroactive credit. `--quiet-progress` suppresses tracker bars and milestone text only; it never disables tracking, changes JSON state, hides blockers, or suppresses required lifecycle, safety, receipt, or evidence output. `--progress` is never required to activate tracking. At every state transition and at SAVED/COMPLETE/BLOCKED/PAUSED, render the bar and persist the record via `node lib/progress-tracker.mjs update ...` to `.agents/progress/<date>-<goal-slug>-<run-id>-progress.json`, indexed in `.agents/README.md`.

Multi-ecosystem, multi-repo analysis tool. Scans one or more repositories to extract evidence across all 17 dimensions — Repository Structure, Technology Stack, Configuration, Testing, Code Conventions, Git Practices, Architecture, Documentation, Security, Operations, API Surface, Data Architecture, Deployment Topology, Maintainability, Governance & Ownership, Assurance & Supply Chain, and Development Practices — producing an authoritative JSON norms artifact. When more than one repository is scanned, the output also includes a global **Cross-repository Architecture** section. All runtime, build, test, and deployment findings come from committed static declarations; the scanner runs none of the target's build, test, runtime or deployment commands. `NORMS.md` is generated only as a human projection or retained legacy history.

## Tmux Session Bootstrap

Run first — before any scan, test, or analysis command or other sections. Not a scan step. Governs agent-driven skill sessions; direct human CLI runs of `scripts/scan.mjs` are out-of-scope.

1. Derive a tmux-safe `<goal-slug>` from the invocation's goal and prompt: lowercase, hyphen-separated, concise, and stable for this run. The session name is `csm-scan-<goal-slug>`.
2. If already in tmux (`TMUX` env set, or `tmux display-message -p '#session_name'` succeeds), rename the current session to `csm-scan-<goal-slug>` with `tmux rename-session -t "$(tmux display-message -p '#S')" "csm-scan-<goal-slug>"`, unless the user explicitly forbade renaming or chose another multiplexer. If renaming fails, note it and continue in the existing session.
3. If this invocation is already inside an agent session — `CSM_AGENT_SESSION_EXEC=1` or any other `CSM_AGENT_SESSION_*` marker is set, i.e. it is not an interactive human CLI, do not start a detached session and do not end the invocation: skip this step and step 4 and continue the scan workflow in-process (the step 2 rename may still apply). Otherwise, if not in tmux, and the user did not forbid tmux or choose another multiplexer, launch this same agent invocation in a new detached session named `csm-scan-<goal-slug>` (use a suffix such as `-2` or `-3` if that name is already taken): `tmux new-session -d -s csm-scan-<goal-slug> 'opencode run "<original scan request>"'` (adapt to the agent CLI).
4. Print the active session name and attach command: `tmux attach-session -t csm-scan-<goal-slug>`. Only if a new detached session was launched and no agent-session marker is set (an interactive human CLI) end the invocation — tmux does the scan from the start; when this invocation is already inside an agent session — `CSM_AGENT_SESSION_EXEC=1` or any other `CSM_AGENT_SESSION_*` marker is set, i.e. it is not an interactive human CLI, never end the invocation and continue the scan workflow in-process instead.
5. When tmux is unavailable, forbidden, or a different multiplexer was chosen, note that and continue into the scan workflow without renaming or starting tmux.

## When to use

- Onboarding to a new codebase
- Preparing a CSM plan for a repository
- Documenting architecture for handoff
- Auditing codebase conventions across multiple repos

## Interface

- Consumes: repository path(s). The scanner writes its output file and, with `--verbose`, a debug trace; with the zero-argument default the output file is written into the scanned directory
- Produces: one authoritative JSON norms artifact at `NORMS.json` (or the `--out` path), validated by `csm-scan/schemas/csm-norms.schema.json`; `NORMS.md` is a disposable projection or legacy history
- Hands off: the registered JSON norms artifact is consumed by csm-plan, csm-bdd-tdd, csm-build, and csm-review; Markdown projections and legacy history are never machine inputs
- Never invokes: csm-bdd-tdd, csm-browse, csm-build, csm-grill, csm-plan, csm-review, csm-upload, csm-make-tests, csm-review-python, csm-ddd, csm-autoresearch

## Dimensions

`csm-scan` reports **17 per-repository dimensions** (10 established plus 7 new) and one **global Cross-repository Architecture** section synthesized after per-repository validation:

| #   | Dimension                                  | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Repository Structure                       | ASCII directory tree with file-type counts; total-file and extension figures reported in both git-tracked and rg-scoped enumeration scopes with an explicit scope caveat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2   | Technology Stack                           | runtime, language, framework, package manager, key dependencies, and optional-dependency groups (e.g. the `dev` extra) merged into the dev-dependency table                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3   | Configuration                              | lint, format, TypeScript, build, CI config summary, plus a declared-toolchain inventory (supplementary tools declared in dependency groups/extras and tool config sections)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 4   | Testing                                    | test framework, file locations, naming patterns; test-file counting over real test modules only (fixtures/support/harness files excluded, counting rule disclosed); meta-test classification; network-guard, hypothesis-profile, property-manifest, coverage-authority, marker-lane and isolation-fixture facts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 5   | Code Conventions                           | import style, naming rules, error handling patterns, and measurement-universe-disclosed counts (async/await, docstrings, file naming, type hints over the production source tree, with the deliberate test/`__init__`/magic-method exemption); enforced agent conventions-block citation when declared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 6   | Git Practices                              | branch naming, commit conventions, templates; commit-style reported as an evidence-gated conventional-vs-task split over a 200-commit window; structured branch-pattern depth (e.g. `remediation/<date>/<id>/attempt-N`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 7   | Architecture                               | canonical declared layer model (from `quality/architecture.toml` or equivalents: exact per-layer module counts, adapter-independence groups, composition roots, seam wiring) as the primary section when present, with the heuristic import-derived module graph/C4 clearly labelled; dynamic indicators, raw fan-in/fan-out and Tarjan SCC facts, coupling aggregates and SOLID indicators                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 8   | Documentation                              | README, contribution, license, changelog, ADR, comment findings (single total-lines denominator), reference artifacts (e.g. QUALITY_GATES.md: RFC 2119 vocabulary, stable gate IDs, agent replication cards), SECURITY.md, and doc-validation toolchain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 9   | Security                                   | detected secret patterns, authentication (including first-party auth/token subsystems), validation, security controls, tooling, dependabot evidence cross-referenced from branch lists, and gitleaks allowlist/ignore context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 10  | Operations                                 | container, CI/CD, environment, health-check, monitoring, deployment findings; per-workflow action pins (SHA + version), permission asymmetry, per-job semantics (`runs-on`/`needs`/`if`/matrix/fail-fast), concurrency groups, and release-pipeline declarations (OIDC, skip-existing, triple-match)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 11  | API Surface                                | declared contracts, routes, RPC methods, events, CLI commands, public exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 12  | Data Architecture                          | declared stores, schemas, migrations, entities, keys, explicit relations, ER/data-flow edges; dialect classification requires real framework signals (e.g. Django `models.Model` inheritance + import evidence) and test/fixture paths are excluded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 13  | Deployment Topology                        | bounded static Docker/Compose/Kubernetes/Helm/Terraform/CloudFormation/serverless declarations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 14  | Maintainability                            | disclosed measurement universe, generated/vendor boundaries, lexical branch-point counts, per-function branch-complexity distributions (branch keywords plus boolean operators per function, no base of 1), exact duplicate spans, dead-code markers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 15  | Governance & Ownership                     | CODEOWNERS, policy, ADR, runbook, support, release, review, contribution, funding declarations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 16  | Assurance & Supply Chain                   | manifests, locks, pins, sources, licenses, SBOM/VEX/SARIF, tool results/configuration, accessibility, attestations, standards references                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 17  | Development Practices (`DIM-practices-v1`) | declared methodology (`CLM-practices-methodology-v1`), enforcement (`CLM-practices-enforcement-v1`), automation (`CLM-practices-automation-v1`), rituals (`CLM-practices-rituals-v1`), quality gates (`CLM-practices-quality-gates-v1`), agent workflow (`CLM-practices-agent-workflow-v1`), and style-guide (`CLM-practices-style-guide-v1`) practices — including a comprehensive **Style Guide & Conventions** block: ruff rule families (live `select` separated from the ignore record, per-file ignores merged into it), line-length and quote-style values, docstring dialect, Makefile targets (pseudo-targets excluded from the count) with the `check` toggle model and `ci-quality` membership, lefthook piped-stage pipeline semantics (stage/job counts separate, stdin ownership) and gate-threshold values from `quality/gates.conf` (real string values, e.g. `semgrepseverity`), gate `CHECK_*` toggles, opencode deny rules with semantics, plugin inventory, declared-conventions headings from AGENTS.md/CONTRIBUTING.md, exceptions-hub detection with exit-code taxonomy and HTTP status mapping; plus policy-content facts: suppression `owner:/reason:` policy and fingerprint ratchet, mutation policy (exit codes, waivers unsupported), CSM/no-BDD methodology and plan-gate removal, fuzz replay contract, policy-validation tools, analyser-contract registry, and agent-workflow plugin behaviours and enforced conventions-block rules (tokenized); the Configuration section reports pyright/mypy strict flags, Testing reports the pytest marker taxonomy and diff-cover thresholds, the Architecture Craft Assessment reports import-linter contracts, and Maintainability reports a repo-wide aggregate complexity line |

## Supported ecosystems

`csm-scan` has first-class depth for five ecosystems, driven by a single declarative descriptor table that every scanner consumes:

| Ecosystem      | Runtime (static)                                        | Manifests                                                                | Lockfiles                                                                   | PMs                            | Test frameworks                                          |
| -------------- | ------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------- |
| **Python**     | declared (`requires-python`, `.python-version`, images) | `pyproject.toml`, `setup.py`, `setup.cfg`, `requirements.txt`, `Pipfile` | `uv.lock`, `poetry.lock`, `Pipfile.lock`, `pdm.lock`                        | uv, pip, poetry, pipenv, hatch | pytest, unittest, hypothesis, nox, tox                   |
| **JavaScript** | declared (`engines`, `.nvmrc`, images)                  | `package.json`                                                           | `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `bun.lockb` | npm, yarn, pnpm, bun           | node:test, Jest, Vitest, Mocha, Playwright, Cypress, AVA |
| **TypeScript** | declared (`engines`, `.nvmrc`, images)                  | `package.json`, `tsconfig.json`                                          | (same as JavaScript)                                                        | (same as JavaScript)           | (same as JavaScript)                                     |
| **Shell**      | declared (shebangs, workflow images)                    | —                                                                        | —                                                                           | none                           | bats, shellspec, shunit2                                 |
| **Rust**       | declared (`rust-version`, images)                       | `Cargo.toml`                                                             | `Cargo.lock`                                                                | cargo                          | `cargo test`, `#[test]`                                  |

Runtime and version findings are derived only from committed manifests, version files, workflows, and container images, each carrying source evidence. Co-existing or conflicting declarations are reported together with provenance; no "actual runtime" claim is made and no host runtime probe runs.

Depth by ecosystem:

- **Python**: Resolves absolute, relative, multiline, PEP 420, and multi-package imports; normalizes Python manifests and tooling; reports symbol naming, type hints, comments, architecture, security, operations, and test processes.
- **JavaScript**: Resolves ESM/CommonJS, workspace, package-export, and internal-package imports; normalizes package metadata and tooling; reports conventions, architecture, security, operations, and test processes across Node, Bun, and Deno signals.
- **TypeScript**: Resolves runtime imports, project references, and path aliases while excluding type-only edges; reports compiler options, annotations, manifests/tooling, conventions, architecture, security, operations, and test processes.
- **Shell**: Resolves sourced and invoked scripts; distinguishes shellcheck tooling from test frameworks; reports shebang and pipefail conventions, architecture, configuration, operations, and test processes.
- **Rust**: Resolves crate, nested-module, self/super, and workspace imports; normalizes Cargo metadata; reports rustc/tooling, unsafe and error-handling conventions, architecture, security, monitoring, and inline/integration tests.

Other ecosystems (Go, Java, Ruby, …) are **recognized as stubs**: survey still enumerates their files and languages, but no first-class detector claims their source semantics. They receive **generic artifact-only evidence** (path, extension, size, manifest, lockfile, and known-artifact metadata) through the generic fallback. A declarative skill-local plugin can add bounded evidence for them; add a descriptor in `lib/scan/shared/ecosystem.mjs` to promote one to first-class.

## Pipeline

The canonical pipeline is exported once from `lib/scan/pipeline/run.mjs` and used by both the CLI and the test suite:

```text
survey -> registry-driven deep scans (17 dimensions, parallel)
       -> provider/plugin/generic evidence merge
       -> enrich + validate (expected-claim coverage, retry below threshold)
       -> global cross-repository synthesis
       -> deterministic render -> one write
```

`lib/scan/registry/dimensions.mjs` owns the ordered 17-dimension registry: canonical order, expected claim IDs, applicability predicates, retryability, provider capability, and renderer IDs. `lib/scan/render/registry.mjs` registers all 17 per-repo renderers plus the Cross-repo global renderer in dimension order and fails typed on unknown, missing, or duplicate renderers.

A shared foundation in `lib/scan/shared/` is the single source of truth that every scanner consumes — no scanner hardcodes its own language map:

| Module                    | Responsibility                                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `shared/ignore.mjs`       | Canonical ignore vocabulary (`.hypothesis`, `node_modules`, `dist`, `target`, `.cache`, `.git`, …)                |
| `shared/enum.mjs`         | File enumerator — walks the repo once through the command broker, filters ignored paths, computes real byte sizes |
| `shared/parse.mjs`        | Zero-dependency TOML and YAML parsers                                                                             |
| `shared/manifest.mjs`     | Normalized manifests, dependencies, entry points, version pins, and workspace metadata                            |
| `shared/ecosystem.mjs`    | Data-driven ecosystem descriptors (table above) + `detectEcosystems()`                                            |
| `shared/detection.mjs`    | Generic database, external API, authentication, validation, rate-limit, monitoring, and security-tool maps        |
| `shared/comments.mjs`     | Single language-aware comment metric source for conventions and documentation                                     |
| `shared/command.mjs`      | Sole production child-process owner — a broker accepting command IDs with exact `rg`/Git argv forms               |
| `shared/privacy.mjs`      | Evidence serialization, redaction, opaque identities, SARIF/SBOM projections                                      |
| `shared/artifacts.mjs`    | Bounded reads, normalized repository-relative references, search-space records                                    |
| `shared/declarations.mjs` | Static declaration extraction from supported artifacts with unsupported-construct diagnostics                     |

Deep scanners (`lib/scan/deep/*.mjs`) and the new-dimension extractors (`deep/api`, `deep/data`, `deep/deployment`, `deep/maintainability`, `deep/governance`, `deep/assurance`) consult these primitives instead of repeating language maps. Contracts live in `lib/scan/contracts/`; provider catalogs in `lib/scan/providers/`; cross-repository synthesis in `lib/scan/cross-repo/`; standards metadata in `lib/scan/standards/`; the declarative plugin loader in `lib/scan/plugins/`.

## Static command boundary

All production subprocesses go through one broker, `lib/scan/shared/command.mjs`. It accepts **command IDs**, not arbitrary executables or arguments:

- `rg --files` (with the canonical ignore-argument set)
- Read-only Git queries (`rev-parse --show-toplevel`, `rev-parse --abbrev-ref HEAD`, `log --oneline -50`, `branch -a`, `symbolic-ref refs/remotes/origin/HEAD`, `config --get remote.origin.url`, `shortlog -s -n HEAD`)

The broker also registers bounded hidden-file enumeration, `rg --json`, `git log --oneline -200`, and `git ls-files` for the scanner's deeper passes and contract tests.

Every execution uses an exact argv array, `shell: false`, a reduced environment, timeouts, output caps, disabled Git prompts/pagers, and `GIT_OPTIONAL_LOCKS=0`. Target runtime/build/test/deploy/scanner commands, shell strings, pipes, redirects, `find`, and runtime probes are absent; `rg` exit 1 means no match only after a completed bounded search. Command timeouts, truncation, and invalid output yield `unverified`/`unsupported`, never absence.

A git query that fails inside a repository (broken config, missing `HEAD`, timeout, no `git` binary) marks the facts it feeds `unverified` in the git dimension, and the git, practices, and governance dimensions record `GIT_UNAVAILABLE` or `GIT_QUERY_FAILED` in `findings.diagnostics` with an incomplete search space. A directory with no git metadata that git calls "not a git repository" is reported as not a repository. An unreadable file or directory (`ENUMERATION_INCOMPLETE`) and an unavailable git-tracked list (`GIT_TRACKED_LIST_UNAVAILABLE`) are recorded the same way in every dimension. A file whose name cannot appear in evidence (a backslash, a control character, more than 255 characters, or any name that the privacy gate reads as sensitive, such as two capitalised words, `token=...` or an `@scope` directory at the start of the path; an image suffix such as `logo@2x.png`, also `.jpg`, `.jpeg`, `.gif` or `.webp`, is not read as an email address) is left out of the evidence-backed dimensions, counted in `searchSpace.omittedCount`, and recorded as `UNREPRESENTABLE_PATH`. A `.gitignore` or `.git/info/exclude` that is not a bounded regular file (over 1 MiB, a FIFO or device, or a `.gitignore` symlink leading outside the repository), whether at, below or above the scan root, or a search below it that exceeds its bound, makes `rg` run without version-control ignore rules; every dimension records `IGNORE_RULES_UNREAD` with an incomplete search space.

Hardening, since the scanned repository is untrusted:

- `rg` runs with `--no-ignore-parent --no-ignore-dot --no-ignore-global`, so `.ignore`/`.rgignore` files, ignore files above the scan root, and the user's global ignore hide nothing.
- Git runs with `-c` overrides that switch off config-named programs (fsmonitor, hooks, SSH command, signature programs), refuse implicitly discovered bare repositories, and pin colour, column, and log-encoding output; lazy fetch and every transport are off.
- Files that git tracks are scanned even when `.gitignore` matches them.
- The scanner's own output (the `--out` path, and any file holding a csm-scan norms envelope) is not part of the file list.

## Evidence model

The claim contract (`lib/scan/contracts/dimension.mjs`, `evidence.mjs`) gives a claim a stable ID, a status, a coverage state, limitations, and admissible evidence IDs. **`NORMS.json` does not carry these records**: it holds no claim IDs, evidence IDs, claim statuses, or expected-claim coverage. Its per-dimension `coverage` is the percentage, rounded, of top-level finding fields that report something. A field does not count when it is `null` or `undefined`, or is the string "", "n/a", "not applicable", "not scanned", "unknown" or "unverified" (ignoring case and surrounding spaces); an empty list or object counts. It is 0 for a dimension with no fields and for a scanner that failed and read nothing. It is at most 99 for a partial scan (a scanner error, or an incomplete search with a rejected record or a failed Git query), and for a dimension affected by a gap in the survey: the file list or the ignore rules could not be read completely, Git-tracked files could not be listed, Git failed (for the git, practices and governance dimensions), or a file was left out because of its name. An empty field alone does not tell incomplete from absent; check the dimension's `searchSpace` and `diagnostics` where present. Expected-claim coverage totals are printed to stdout. Statuses used to compute them:

| Status           | Meaning                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `observed`       | Direct admissible static evidence                                                         |
| `inferred`       | Deterministic authored derivation with input evidence IDs                                 |
| `not_detected`   | Complete, supported, uncapped, readable search found no evidence                          |
| `unsupported`    | Applicable format/ecosystem has no approved detector                                      |
| `unverified`     | Applicable inspection was incomplete, capped, unreadable, malformed, ambiguous, or failed |
| `not_applicable` | Registry applicability predicate proven false by positive evidence                        |

Coverage counts complete eligible claims divided by all eligible claims. `not_applicable` and `unsupported` are separately counted; `unverified` remains uncovered. Evidence IDs are deterministic hashes of claim, detector, source kind, category, repository-relative path, stable locator, matched key, and details (`identityFor` in `lib/scan/contracts/evidence.mjs`).

## Privacy

The CLI run checks the assembled findings with `assertFindingsPrivacy` (`lib/scan/pipeline/run.mjs`) before `writeNormsArtifact` writes `NORMS.json`; a rejection by that check aborts the run. Of each repository it reads `deep`, not `overview` or `crossObservations`; of each `deep` entry it reads `dimension` and `findings`, so `{"dimension": "api", "findings": {}, "note": "/home/<word>"}` passes it. It also reads `findings.global`. It runs `assertPrivacySafe` on the seven `PRIVACY_ENFORCED_DIMENSIONS` (their `providerObservations` in a second call, which is made when it is an array; a value of another kind is not read by either call) and on `findings.global`, and `assertLegacyPrivacySafe` on the other ten. `assertLegacyPrivacySafe` rejects the values `/home/<word>`, `//server/<word>`, `C:\Users\<word>` and `\\server\<word>`, and a legacy finding `password=<value>` passes it. It skips the values under keys that start with an underscore: `{"_note": "/home/<word>"}` passes it. `collectProviderEvidence` (same file) calls `assertPrivacySafe` on provider and plugin observation records. Before that check, `redactAbsolutePaths` rewrites the findings of the ten legacy dimensions (Structure through Operations). For SARIF input, `projectSarif` returns the format, schema version, run and result counts, tool names and rule ids; for SBOM input, `projectSbom` returns the format, specification version, component count, licenses and package coordinates. `extractAssuranceArtifact` returns no `sarif` or `sbom` record, and a `PROJECTION_FAILED` diagnostic, for each document in the first list after this paragraph; for each document in the second list it returns such a record and no diagnostic. `createOpaqueOwnerSummary` turns CODEOWNERS owners into report-local labels such as `Owner-001`, and the git dimension reports `contributorCount`. For the log line `1a2b3c4 feat: <word>`, `analyzeCommitStyle` returns `Conventional-style prefixes dominate: 1 of 1 commits (feat 1); task-identified prefixes 0`; for two lines `1a2b3c4 <word>`, `No conventional-style or task-identified prefixes: 2 commits (plain 2)`; for an empty log, `unknown`. Secrets, addresses, URL parts and paths quoted in the remaining text are matched by patterns, which can miss one: see [What span redaction hides](#what-span-redaction-hides-and-what-it-does-not). `scripts/scan.mjs` puts `installSanitizedStdio` on stdout and stderr; what it prints with `printCliError`, such as the message for a repository path that does not exist, goes to stderr around that guard, with the path as typed. `createNormsArtifact` passes each repository's source record and dimensions, the plugin records, the cross-repository observations and the global snapshot through `redactArtifactValue`, then calls `assertLegacyPrivacySafe` and `assertArtifactRedacted`, in that order, on the assembled artifact; `privacy.status: "passed"` records that check, and a string it would still change aborts the write. Redaction does not make a password a security finding: the security dimension counts its secret findings from `SECRET_TOKEN_FAMILIES`, so a password is one only if the text also matches a token family. For instance, `tool --password "<20 letters and digits>"` matches the `Generic Token` family. The Google API Key family also matches public browser keys (for example Firebase client configuration), so such a finding needs a manual check.

<!-- projection-examples: fails -->

- `result.sarif`: `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"two words"}},"results":[{"ruleId":"RULE-1"}]}]}`
- `result.sarif`: `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"tool","rules":[{"id":"two words"}]}},"results":[{"ruleId":"RULE-1"}]}]}`
- `result.sarif`: `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"tool"}},"results":[{"ruleId":"two words"}]}]}`
- `bom.cdx.json`: `{"bomFormat":"CycloneDX","specVersion":"1.6","components":[{"name":"two words","version":"1.0.0"}]}`
- `bom.cdx.json`: `{"bomFormat":"CycloneDX","specVersion":"1.6","components":[{"name":"pkg","licenses":[{"expression":"MIT OR Apache-2.0"}]}]}`
- `bom.spdx.json`: `{"spdxVersion":"SPDX-2.3","packages":[{"name":"pkg","licenseConcluded":"MIT OR Apache-2.0"}]}`
- `bom.spdx.json`: `{"spdxVersion":"SPDX-2.3","packages":[{"name":"pkg","licenseDeclared":"MIT OR Apache-2.0"}]}`

<!-- /projection-examples -->

<!-- projection-examples: records -->

- `result.sarif`: `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"tool","rules":[{"id":"RULE-2"}]}},"results":[{"ruleId":"RULE-1"}]}]}`
- `bom.cdx.json`: `{"bomFormat":"CycloneDX","specVersion":"1.6","components":[{"name":"two words","version":"1.0.0","purl":"pkg:npm/pkg@1.0.0"}]}`
- `bom.cdx.json`: `{"bomFormat":"CycloneDX","specVersion":"1.6","components":[{"name":"pkg","licenses":[{"expression":"MIT"}]}]}`
- `bom.spdx.json`: `{"spdxVersion":"SPDX-2.3","packages":[{"name":"pkg","licenseConcluded":"MIT","licenseDeclared":"MIT"}]}`

<!-- /projection-examples -->

### What span redaction hides, and what it does not

The definition is the function `redactArtifactValue` in `lib/scan/shared/privacy.mjs`, which uses `LEADING_SPANS`, `SECRET_SPANS`, `FLOOR_SPANS`, `ABSOLUTE_PATH_SPANS`, `RETINA_SPANS`, `isPasswordElement`, `hideBelowFloor`, `SEGMENT` and `SECRET_TOKEN_FAMILIES` without its Basic Auth URL family. The result of that function is the redacted text.

In the examples `<value>` stands for the secret: 12 letters and digits (A to Z, a to z, 0 to 9) that start with a letter and hold at least one digit. `<word>` stands for 12 letters. A count gives any run of that length and kind, as in `<36 letters and digits>`, `<16 capital letters and digits>` or `<4 digits>`. `<address>` stands for a made-up email address (6 lower-case letters, `@`, 5 lower-case letters, `.invalid`), `<newline>` for a line break and `<backtick>` for a backtick. The unit tests run each example as one string, apart from the argument array in the last list, which is passed as data.

The rules also change text that holds no secret. The prose line `see --password below`, for example, is written as `see --password [redacted]`: the word after the flag is replaced, not the word before it.

Some inputs whose secret is hidden, for example:

<!-- redaction-examples: redactArtifactValue hidden -->

- `password=<value>`
- `secret: <value>`
- `api-key = <value>`
- `my_token:<value>`
- `password: $<value>`
- `épassword=<value>`
- `MY_PASSWORD=<value>`
- `A_PWD='two <value>'`
- `A_PWD=(<value>)`
- `DB_PASSWD=ab,<value>`
- `my_password=<value>`
- `my_password = "two <value>"`
- `db_pwd='<value>'`
- `app_secret=ab$<value>`
- `my_password=null-<value>`
- `my_password=None_<value>`
- `Authorization: Bearer <value>`
- `Authorization: ApiKey <value>`
- `headers["Authorization"] = "Bearer <value>"`
- `set("Authorization", "Bearer <value>")`
- `mysql -p<value> db`
- `mariadb-dump -p<value> db`
- `tool --password=<value>`
- `tool --password <value> extra`
- `tool --password "<word>" extra`
- `sh -c "tool --password <word>"`
- `tool --password <word> -h db`
- `see --password <word>`
- `tool --password \<newline>  <word> extra`
- `["tool", "--password", "<word>"]`
- `ghp_<36 letters and digits>`
- `AKIA<16 capital letters and digits>`
- `https://user:<value>@host.invalid/path`
- `https://host.invalid/path?state=<value>`
- `<value>@host.invalid`
- `<value>@2x.example.invalid`
- `see /home/<value>/notes`
- `<8200 letters and digits> <value>`

<!-- /redaction-examples -->

Some inputs whose secret is left in clear, for example:

<!-- redaction-examples: redactArtifactValue clear -->

- `secret: token: <value>`
- `my_password=db_pwd="<value>"`
- `password: my_token: <value>`
- `--password t_token: <value>`
- `A_PWD="<value> token: b"`
- `my_password="<value> token: b"`
- `A_PWD=<address>,<value>`
- `my_password=<address>:<value>`
- `client_secret = "two <value>"`
- `PASSWD="two <value>"`
- `password => "<value>"`
- `password: str = "<value>"`
- `my_password: <value>`
- `my_password = <value>`
- `my_password=<backtick><value><backtick>`
- `my_password="$<value>"`
- `my_password="<value>`
- `my_password=$<value>`
- `my_password=ab,<value>`
- `my_password=get(<value>)`
- `my_password=form.<value>`
- `my_password=null.<value>`
- `my_password=None:<value>`
- `my_password=ab <value>`
- `A_PWD=<backtick><value><backtick>`
- `A_PWD="<value>`
- `A_PWD=ab <value>`
- `A_PWD=ab;<value>`
- `A_PWD=(b <value>)`
- `A_PWD=( <value>)`
- `A_PWD = "<value>"`
- `A_PWD: <value>`
- `A_PWD=$<value>`
- `A_PWD={<value>`
- `A_PWD=($<value>)`
- `A_PWD=(env.<value>)`
- `MY_PASSWORD = "<value>"`
- `MY_PASSWORD: <value>`
- `pwd=<value>`
- `DB_PASS=<value>`
- `dbPassword=<value>`
- `My_Password=<value>`
- `my_passwd=<value>`
- `my_api_key=<value>`
- `secret_key=<value>`
- `private_key=<value>`
- `aws_secret_access_key=<value>`
- `db_password_prod=<value>`
- `passphrase=<value>`
- `credential=<value>`
- `Cookie: sid=<value>`
- `Bearer <value>`
- `Authorization: <value>`
- `Authorization: Digest <value>`
- `'Authorization' => 'Bearer <value>'`
- `mysql -p<4 digits>:<4 digits>`
- `<value>@2x.png`
- `<value>@3x.webp`
- `<value>@localhost`
- `https://user:<value>#x@host.invalid`
- `https://user:<value>?x@host.invalid`
- `https://user:<value>\x@host.invalid`
- `<value>@[192.0.2.1]`
- `<value>@exämple.invalid`
- `<value>%40host.invalid`
- `https://host.invalid/hooks/<value>`
- `{"--password": "<value>"}`
- `{"password": "<value>"}`
- `["mysql","-p<value>"]`
- `tool --passwd <value>`
- `tool --pass <value>`
- `tool --pass=<value>`
- `tool --pwd <value>`
- `tool --pwd=<value>`
- `tool --db-password <value>`
- `tool --token <value>`
- `tool --secret <value>`
- `tool --api-key <value>`
- `tool -password <value>`
- `tool --PASSWORD <value>`
- `tool --password <word> extra`
- `tool --password <word> > log`
- `tool --password <word> # note`
- `tool --password<newline><value>`
- `tool --password "$<value>"`
- `"--password" "<value>"`
- `args:<newline>  - --password<newline>  - <value>`
- `openssl -passin pass:<value>`
- `mysqld -p<value>`
- `sshpass -p <value>`
- `curl -u name:<value>`
- `redis-cli -a <value>`
- `<password><value></password>`
- `file:///home/<word>/x`
- `file:///Users/<word>/x`
- `file:///C:/Users/<word>/x`
- `file://localhost/home/<word>/x`
- `file://localhost/C:/Users/<word>/x`
- `file://host.invalid/home/<word>/x`
- `file://server/share/<word>`
- `file://///server/<word>`
- `file:/home/<word>/x`
- `file:/Users/<word>/x`
- `file:///C:\Users\<word>\x`
- `file:C:\Users\<word>\x`
- `FILE:///home/<word>/x`
- `jar:file:///home/<word>/x`
- `git+file:///home/<word>/x`
- `vscode:///home/<word>/x`
- `vscode://file/home/<word>/x`
- `sftp:///home/<word>/x`
- `ssh:///home/<word>/x`
- `smb:///home/<word>/x`
- `http:///home/<word>/x`
- `https:///home/<word>/x`
- `see:/home/<word>`
- `path:/home/<word>`
- `a,/home/<word>`
- `;/home/<word>`
- `|/home/<word>`
- `>/home/<word>`
- `[/home/<word>]`
- `{/home/<word>}`
- `</home/<word>>`
- `<backtick>/home/<word><backtick>`
- `-I/home/<word>`
- `x:C:\Users\<word>`
- `a,C:\Users\<word>`
- `<backtick>C:\Users\<word><backtick>`

<!-- /redaction-examples -->

An argument array passed as data, not as text:

<!-- redaction-examples: redactArtifactValue.json hidden -->

- `["tool", "--password", "<word>"]`

<!-- /redaction-examples -->

## Plugins

Plugins are **strict declarative JSON data** loaded only from a trusted skill-local root: `<skill root>/plugins/<plugin-id>/plugin.json`. The pipeline and CLI load them on every run; an invalid plugin aborts the run before the output file is written; with `--verbose` the debug trace is opened first and stays. The loader enforces lexical/realpath containment, direct-child layout, symlink rejection, API-version and strict-schema validation, deterministic ordering, duplicate detection, and atomic publication. Plugin JSON may contain bounded declarative artifact rules and renderer-safe labels for the **15 provider dimensions** (all dimensions except Structure and Git). It cannot contain executable hooks, imports, commands, Markdown templates, or arbitrary paths; no plugin code is evaluated. Plugin and generic observations are merged into provider-dimension findings after the deep scans, appended after (never replacing) built-in findings, and rendered with provider provenance. Removing a plugin routes the same unknown-language repository through the **generic artifact-only fallback**, which never claims source syntax, import edges, effective runtime behavior, or first-class depth.

## Standards

The standards registry records versioned metadata only: publisher, exact edition, publication date, authoritative URI, and a disposition. Unknown or restricted reuse deterministically becomes `metadata_only`; no control text is copied or stored, and no undecided disposition can reach assurance reporting. Registry entries bind a stable edition key to their exact edition and reject floating markers.

## Parser caps and disclosure

Every detector applies file, byte, record, and depth caps with deterministic truncation and visible omitted counts. Unsupported constructs (templates, anchors, macros, remote modules, dynamic identities, name-only relations) are disclosed as `unsupported`/`unverified` diagnostics and are never evaluated or turned into fabricated facts. `not_detected` is emitted only after a complete, supported, uncapped, readable search.

## Determinism

Identical immutable inputs, a fixed clock, the same plugin set, and the same repository order produce **byte-identical Markdown** with deterministic dimension, claim, provider, evidence, and edge ordering, LF line endings, and exactly one terminal newline. Unknown renderer IDs, schema violations, a rejection by `assertFindingsPrivacy` or `assertArtifactRedacted`, and an invalid plugin abort before the output file is written.

## Constraints (non-negotiable)

- **Read-only tooling**: the only programs the scanner starts are the broker's registered `rg`/Git read-only argv forms, without a shell. `git` and `rg` are looked up in the absolute entries of PATH, or in `/usr/bin:/bin` when PATH is not set (`lib/scan/shared/command.mjs`); an absolute entry that leads into a scanned repository, directly, through `..` segments or through a symbolic link, can supply either one from that repository, and the scanner does not limit what such a program does. With the zero-argument default, the output file `NORMS.json` is written into the scanned directory
- **Single authoritative output**: Publish exactly one final `NORMS.json` (or the `--out` path), validated by `csm-scan/schemas/csm-norms.schema.json`; use a same-directory temporary file plus rename for atomic publication and remove it on failure.
- **No npm imports of its own**: the modules under `csm-scan/lib` and `csm-scan/scripts` import Node.js built-ins and relative paths only. Through those paths the scanner loads the repository's shared `lib/config`, `lib/durable-json` and `lib/schema-runtime`; `lib/schema-runtime` imports `ajv` and `ajv-formats` from npm
- **No installs, no builds**: Never installs dependencies or runs build commands in scanned repos
- **Deterministic**: Fixed inputs produce byte-identical output

## Output

The JSON norms artifact contains one typed record per scanned repository with the 17 dimensions above, in canonical order, followed by the global **Cross-repository Architecture** section. Each repository also receives a **Cross-observations** record when facts from its scanned dimensions coexist in a relationship reported by enrichment. A Markdown projection may render these records for people but is not durable authority or machine input.

Enrichment metadata records factual detection coverage and the observed, inferred, unverified, unsupported, or not-applicable basis of findings. The rendered `### Coverage Basis` table summarizes observed, inferred, unverified, and incomplete top-level scanner fields; claim status vocabulary also includes unsupported and not-applicable.

## Typical workflow

1. Run `csm-scan` against the target repo(s)
2. Review the JSON norms artifact, or its explicit Markdown projection, for architecture, conventions, tooling, and the additional evidence dimensions
3. Feed findings into `csm-plan` for a new CSM plan

## CLI

`scripts/scan.mjs` is a Node CLI wrapping the same canonical pipeline the test suite exercises:

```bash
node scripts/scan.mjs [--repos <path>...] [--out <path>] [--verbose]
```

- **Zero-argument default** — with no `--repos`, the current working directory is scanned; with no `--out`, the authoritative JSON report is written to `NORMS.json` in the current working directory.
- `--repos <path>...` — one or more repository paths to scan (default: current working directory).
- `--out <path>` — authoritative JSON output file (default: `NORMS.json` in the current working directory).
- `--verbose` — write an unredacted local diagnostic trace (reporter lines + per-stage durations) to a per-run-unique `.csm-scan-debug-<pid>-<time>-<counter>.log` (the time in base 36) next to `--out` (or the OS temp dir) — never to stdout. This repository's `.gitignore` lists the name; the trace is not part of the report. Delete it after debugging.
- `--help` — print the full usage text and exit 0.
- `--version` — print the version (package.json `version`, else the git commit hash, else `csm-scan`) and exit 0.
- **Errors (exit 2)** — an unknown flag, a missing `--out` value, or a `--repos` path that is not a directory or does not exist is reported on stderr with a usage hint and the process exits with status **2**.
- `--repos` with no value is an error (exit 2), so an unset shell variable cannot silently scan the current directory. A repository named twice is scanned once.
- An unwritable `--out` path is a pipeline error with exit status **1**. A `--out` path through a symbolic link is refused before the scan starts (root-owned system links such as macOS `/tmp` are resolved).
- **Privacy** — redaction is by patterns, which can miss a value: see [What span redaction hides, and what it does not](#what-span-redaction-hides-and-what-it-does-not). Text you type can be printed on stderr as typed: an error message names a missing `--repos` path that way.

## Testing

Zero-dependency suite on `node:test`; the authoritative full run is serial because parallel mode can race filesystem-heavy fixture tests:

```bash
node --test --test-concurrency=1                                    # authoritative full suite
node --test --test-concurrency=1 test/expansion-final-acceptance.test.mjs  # T228 acceptance matrix (focused gate)
node test/scripts/run-tier.mjs s|m|l|all                           # tiered runs — partition in test/scripts/tiers.mjs
node test/scripts/coverage-gate.mjs                                # ≥88% line-coverage gate (Node ≥22)
```

`test/scripts/tiers.mjs` is the frozen, complete tier manifest; every `run-tier` invocation validates that partition before running. Record pass count + wall time at every gate run.

## Jev Advisory Ranking

Jev may provide ADVISORY rankings for this conditional skill; the rankings
NEVER gate routing, alter a verdict, or touch any acceptance, security, or
completion gate. The layer is off by default and observational, so absent or
disabled behavior is unchanged.
