# Action Traces and Safe Cleanup

Two operational guarantees for long-running, interruptible agent work:

1. **Traces** — durable, UTC-stamped records of the actions taken and the
   justifications for decisions, for future review.
2. **Cleanup** — safe, interruption-proof removal of temporary files and managed
   worktrees, which never performs destructive actions outside verified
   temp/managed paths.

## Traces

`scripts/lib/trace-log.mjs` appends one JSON line per action or decision to a
**single shared per-repo log**. The location is resolved by
`scripts/lib/trace-config.mjs` (config) and `scripts/lib/repo-state.mjs`
(path + worktree anchoring), in this precedence order:

1. **`CSM_TRACE_LOG`** environment variable — honoured only when it is a
   non-empty **absolute** path.
2. **Project** (per-repo) layer: `<main-repo-root>/.csm-skills.json`.
3. **User** (host) layer: `$XDG_CONFIG_HOME/csm/skills.json`
   (default `~/.config/csm/skills.json`).
4. **Default:** `<main-repo-root>/.agents/logs/trace.jsonl`.

The configured value is read from the CSM `csm-skills-config/1` envelope key
`skills["csm-orchestrate"].traceLogPath` (a non-empty string); a relative
configured path is resolved against the main worktree root, an absolute path is
used as-is. The precedence is `env > project > user > default`: the project
layer deliberately **overrides** the user layer, because the user layer is a
host-wide default and the project layer is a per-repo override. A missing,
malformed, non-CSM, or duplicate-keyed config file never throws: a
present-but-invalid layer, or a relative value that would escape the repo root,
resolves to the safe in-repo default `<main-repo-root>/.agents/logs/trace.jsonl`
(it never falls through to a less specific layer, and never writes outside the
repo). An absent layer also resolves to that default.

> **Operator warning — clone-controlled trace redirection.** The PROJECT layer
> file `<repo>/.csm-skills.json` travels with the repository, so a clone (or a
> dependency you vendored) can contain it. An **absolute** `traceLogPath` there
> redirects the append-only trace writer to any path the running user can write,
> where it can overwrite or pollute unrelated files. Treat the project layer as
> untrusted input: set an absolute `traceLogPath` only from the **user** layer
> (`$XDG_CONFIG_HOME/csm/skills.json`, default `~/.config/csm/skills.json`) or
> the **`CSM_TRACE_LOG`** environment variable, both of which the operator
> controls. A relative project value is contained under the repo root; a relative
> value that would escape (a `..` traversal) is refused and falls back to the
> in-repo default.

The default path sits at the **repo root**, deliberately **not** inside `.git`
(state/registry data stays under the common dir; see below). `repo-state.mjs`
anchors it to the **main** worktree root, so every run, agent, and linked
worktree resolves the _same_ file, and it **survives worktree removal** — a
trace written from/after a worktree still lands in that one log. Each entry
carries:

| Field           | Meaning                                  |
| --------------- | ---------------------------------------- |
| `ts`            | UTC ISO-8601 timestamp ending in `Z`     |
| `runId`         | the invoking run                         |
| `actor`         | who acted (`wt-session`, `csm-build`, …) |
| `action`        | what happened                            |
| `target`        | what it happened to                      |
| `justification` | why (for decisions, the rationale)       |
| `outcome`       | result                                   |
| `kind`          | `action` or `decision`                   |

`appendTrace(entry, { file })` and `recordDecision(entry, { file })` create the
directory, validate that `ts` is UTC (throwing on a non-UTC timestamp), apply
redaction (see below), and append. Appends are **concurrency-safe**: each
record is serialized to one line and written with exactly one `write()` on an
`O_APPEND` descriptor, which is atomic across processes on **local POSIX** (best
effort elsewhere). A record whose line would be too large is **truncated with a
`…[truncated:<n>]` marker, never dropped**. The tracked exemplar
`.agents/logs/2026-09-19-action-traces-cleanup-sample.jsonl` is indexed under the
`## logs/` class in `.agents/README.md`; runtime traces live at the repo-root
`.agents/logs/` (kept out of version control by `.gitignore`, not cloned).

Redaction is trigger-based and best effort: a safety net, not a licence to pass
secrets to the trace log. It is not a guarantee, so callers must keep
credentials out of trace fields.

`writeTrace` in `scripts/lib/trace-log.mjs` passes the record it makes from an
entry to `redact` before it writes the line, and `appendTrace` and
`recordDecision` write through `writeTrace`. The `trace` function in
`scripts/opencode-plugin/csm-continue.js` appends with its own `appendFileSync`
to the file that `traceTarget` in the same script returns, and writes nothing
when that returns none. `traceTarget` reads `CSM_TRACE_LOG` and no configuration
file, so a `traceLogPath` set there does not move the plugin's lines. The
function calls neither `redact` nor `redactString`: for a build record whose
`runId` is `password: <value>` (`<value>` as defined below), its line holds
`password: <value>` as given.

The rules are `redactString`
and `redact` in `scripts/lib/trace-log.mjs`, with `TRIGGERS`, `WORD`,
`SEPARATOR`, `KEY_RE`, `PLAIN_KEY_WORDS`, `MAX_KEY_NAME`, `isPlainKeyName`,
`FLAG_TOKEN`, `FLAG_RE`, `FLAG_ONLY_RE`, `WORD_RE`, `BARE_NAME_RE`,
`VALUE_KEY_RE`, `CREDENTIAL_NAME_KEY_RE`, `NO_VALUE_RE`, `URL_PASSWORD_RE`,
`URL_TOKEN_RE`, `USER_PART_RE`, `beforeUserinfo`, `triggerEnd`, `isSecretFlag`, `isSecretName`,
`isCredentialName` and `RECORD_FIELDS`: they decide what is replaced with `[REDACTED]`.
In the examples,
`<value>` stands for a run of 12 letters and digits, and
`<16 letters and digits>` and the like give the length of one. In a hidden
example no placeholder is left; in a clear one, the last placeholder is.

In the first two lists each input is the text of a field.

Hidden, for example:

<!-- redaction-examples: traceLog hidden -->

- `password=<value>` name and value
- `DB_PWD: <value>`
- `{"apiKey": "<value>"}`
- `"token", "<value>"`
- `:password => "<value>"`
- `userPwd=<value>`
- `credentials: <value>`
- `key: <value>`
- `tokenCount: <value>` harmless text that is lost
- `secret-scan: <value>` harmless text that is lost
- `the bearer of <value>` harmless text that is lost
- `password reset, see credentials <value>` prose
- `login --token <value>` flag
- `Authorization: Basic <value>`
- `Bearer\n<value>`
- `Ocp-Apim-Subscription-Key: <value>`
- `env.API_KEY=<value>`
- `curl -u admin:<value> https://h.invalid`
- `{"value": "<value>", "name": "Cookie"}`
- `https://u:<value>@h.invalid` URL userinfo: a password
- `https://<16 letters and digits>@h.invalid` URL userinfo: a user part
- `https://u:<value>token="ab,cd@h.invalid`

<!-- /redaction-examples -->

**Still written in clear**, for example:

<!-- redaction-examples: traceLog clear -->

- `<value>` no name
- `the token is <value>`
- `password is <value>`
- `password <value>`
- `password, <value>`
- `cookie sid=<value>`
- `env["API_KEY"] = "<value>"`
- `password[0]=<value>`
- `name: DB_PASSWORD\nvalue: <value>`
- `password for admin: <value>`
- `**password**: <value>`
- `\u0022password\u0022: <value>`
- `password+=<value>`
- `password?=<value>`
- `password!=<value>`
- `password | <value>`
- `password -> <value>`
- `<password><value></password>`
- `password%3D<value>`
- `password%3A<value>`
- `password：<value>`
- `"password" "<value>"`
- `key1=<value>`
- `keyValue=<value>`
- `myKEY: <value>`
- `primaryKey: <value>`
- `privateKeys: <value>`
- `tokens: <value>`
- `maxTokens: <value>`
- `password.a.b.c.d.e=<value>`
- `password_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=<value>`
- `tokenvalue: <value>`
- `auth: <value>`
- `pass=<value>`
- `session_id=<value>`
- `-password <value>`
- `--key <value>`
- `--auth <value>`
- `mysql -p<value>`
- `curl -uadmin:<value> https://h.invalid`
- `curl --user admin:<value> https://h.invalid`
- `Basic <value>`
- `basic: <value>`
- `Token <value>`
- `https://u:ab/<value>@h.invalid`
- `https://u:ab?<value>@h.invalid`
- `https://u:ab#<value>@h.invalid`
- `https://u:ab"<value>@h.invalid`
- `https://u:ab <value>@h.invalid`
- `https://<value>@h.invalid`
- `https://h.invalid/?sig=<value>`
- `value: <value>, name: Cookie`

<!-- /redaction-examples -->

In the next two lists each input is JSON, given as the value of a field.

Hidden, for example secret-named fields and header objects:

<!-- redaction-examples: traceLog.json hidden -->

- `{"userPwd": "<value>"}`
- `{"name": "Cookie", "value": "<value>"}`
- `{"key": "userPwd", "other": "<value>"}`
- `["--token", "<value>"]`
- `["X-API-Key", "<value>"]`
- `{"secret": {"name": "<value>", "key": "Cookie"}}` a header object under a secret-named field

<!-- /redaction-examples -->

Left in clear, for example:

<!-- redaction-examples: traceLog.json clear -->

- `{"id": "Cookie", "value": "<value>"}`
- `{"field": "password", "val": "<value>"}`
- `{"header": "Cookie", "value": "<value>"}`
- `{"Name": "password", "Value": "<value>"}`
- `{"name": "Cookie ", "value": "<value>"}`
- `["Cookie ", "<value>"]`
- `["<value>", "Cookie"]`
- `["curl", "-u", "<value>"]`
- `{"<value>": 1}`

<!-- /redaction-examples -->

Redaction can take harmless text with it. Some inputs and what is written for
them, where a text is given as a field and a value is given as JSON or, for the
last six, as JavaScript:

<!-- redaction-written -->

- In the text `password: <value>, 12 tests passed`, the rest of that field is replaced with [REDACTED]: what is written is `password: [REDACTED]`.
- In the value `{"result": "12 tests passed", "note": "password: <value>"}`, what is written is `{"result":"12 tests passed","note":"password: [REDACTED]"}`.
- In the text `12 tests passed`, what is written is `12 tests passed`.
- In the value `[12, true, null]`, what is written is `[12,true,null]`.
- In the value `{"__proto__": 1, "b": "plain"}`, what is written is `{"b":"plain"}`.
- In the value `new Date(0)`, what is written is `"1970-01-01T00:00:00.000Z"`.
- In the value `{ toJSON: () => "password: <value>" }`, what is written is `"password: [REDACTED]"`.
- In the value `new String("password: <value>")`, what is written is `"password: [REDACTED]"`.
- In the value `Buffer.from("plain")`, which holds the bytes of the text `plain`, what is written is `{"type":"Buffer","data":[112,108,97,105,110]}`.
- In the value `Object.assign(Object.create({ name: "Cookie" }), { value: "<value>" })`, whose `name` is inherited and so not part of what JSON writes, what is written is `{"value":"<value>"}`.
- In the value `{ password: "<value>", toJSON() { return { v: this.password }; } }`, whose `toJSON` gives the member another name, what is written is `{"v":"<value>"}`.

<!-- /redaction-written -->

If a previous write left a torn tail, the next record closes that line and
carries `tornTailBefore`.

> **Legacy location — no loss, never auto-deleted.** Before this default moved
> to the repo root, traces were written to
> `<git-common-dir>/csm/logs/trace.jsonl`, and an earlier design wrote per-run
> files `<main-repo-root>/.agents/logs/<date>-<runId>-trace.jsonl`. Neither is
> written now (a fresh append never touches them) and neither is **ever deleted
> or modified**. To fold any legacy records into the current log — both are
> JSONL, so plain concatenation is valid — run this once from any worktree of
> the repo:
>
> ```bash
> legacy="$(git rev-parse --path-format=absolute --git-common-dir)/csm/logs/trace.jsonl"
> dest="$(git worktree list --porcelain | awk '/^worktree /{print $2; exit}')/.agents/logs/trace.jsonl"
> mkdir -p "$(dirname "$dest")" && cat "$legacy" >> "$dest"
> ```
>
> Nothing is auto-migrated, so no trace is lost. Run the concatenation only once
> (a second run would duplicate the legacy lines).

**Retention:** the shared log is a single append-only file and grows without
bound. There is no automatic rotation; operators should archive/rotate it past a
chosen size threshold (accepted risk). Durability is best-effort (fsync-less):
tail records may be lost on power failure.

## UTC timestamps

Every durable timestamp is ISO-8601 **UTC** ending in `Z`
(`scripts/lib/utc.mjs` `utcNow()` / `isUtc()`). This is enforced by
`tests/utc-timestamps.test.mjs`.

## Cleanup

`scripts/lib/temp-registry.mjs` keeps a durable, **lock-free** registry as
per-entry files under `<git-common-dir>/csm/state/registry.d/<sha256(path)>.json`
(shared across worktrees). Each entry is one file holding its path, branch, run
id, and UTC timestamp. `scripts/wt-session.mjs` registers the managed worktrees
it creates; the packer (`scripts/pack-bootstrap.mjs`) registers its own
temporary directories. Because entries are separate files written with atomic `rename`,
concurrent sessions **cannot drop each other's entries** (no read-modify-write,
no lock). A one-time, sentinel-guarded migration imports any legacy
`.agents/state/temp-registry.json`. Because the registry is durable, an
**interrupted** session's resources remain discoverable and can be cleaned later.

Run cleanup when a session ends:

```bash
node scripts/wt-session.mjs cleanup            # dry-run (default): prints, deletes nothing
node scripts/wt-session.mjs cleanup --apply     # removes eligible resources
```

### Safety contract (fail-closed)

Cleanup removes **only**:

- registered worktrees whose path resolves under the managed worktree root,
  whose branch matches `^wt/`, that git still lists as that non-detached
  worktree, that are not the current process directory, whose status is
  available and clean, that have landed work of their own, and whose branch is
  merged into `main`; and
- registered temp dirs under the allowlist `/tmp/csm-*` or `/tmp/opencode/csm-*`
  (never the current session's own directory) whose owning process has exited
  and that were not kept on purpose.

It **refuses and skips** anything else — the main checkout, unmanaged or
detached worktrees, non-`wt/` branches, non-allowlisted paths — and never uses
`git worktree remove --force` for an unverified path. Every removal **and every
refusal** is written to the trace log. Cleanup is idempotent and tolerates
registry entries whose path no longer exists.

A registered temp directory records the process that owns it. While that
process is alive, cleanup leaves the directory alone and lists it as skipped, in
a dry run and with `--apply`. A directory kept on purpose (`pack --keep-staging`
or `--release`) is also skipped after the process exits; remove it with
`node scripts/wt-session.mjs cleanup --apply --remove-kept <dir>` (the flag may
be repeated, and the directory must still be inside the temp allowlist). A
`--remove-kept` path that names no registered temp dir exits 1, and
`--remove-kept`, `--dir`, `--root` and `--managed-root` each require a value:
one that is missing, empty or starts with `-` fails with
`wt-session: <flag> needs a value`. A registered directory that is refused or
skipped for another reason does not change the exit code.
Skips are traced as `cleanup-skip` and do not change the exit code. Entries
without an owner are removed as before.

A lane that has not started is refused with "has no landed work of its own
(not started)". The stale-resource sweep run by `create` leaves temporary
directories alone, and `prune` skips and `nuke` refusals are traced too.
The sweep run by `create` leaves, and reports, a lane that holds git-ignored
files other than `node_modules/`; `cleanup --apply` and `nuke` remove it as
before. A merged lane's worktree with no uncommitted changes and no such files
is removed by the next `create`, even if another session is working in it; a
lane whose only ignored files are in `node_modules/` directories is still swept.

`nuke` refuses a worktree of the slug that is not on `wt/<slug>` (detached HEAD,
a bisect, a stopped rebase, or another branch) and traces the refusal as
`nuke-refuse`; `--force` removes it, unsaved work included. Deleting only a
leftover branch is reported and traced as `nuke-branch`, not as a removed
worktree. `create` puts the worktree in `--dir`, else in `--managed-root`, else
in `~/csm-wt`.

## Enforcement

- `tests/trace-log.test.mjs` — trace/decision format, UTC, redaction, append-only,
  worktree persistence, and the legacy location staying unwritten.
- `tests/trace-config.test.mjs` — configured/default path resolution and precedence.
- `tests/wt-session-cleanup.test.mjs` — dry-run, eligible removal, refusal safety.
- `tests/utc-timestamps.test.mjs` — UTC timestamps across logs and journals.

## Enforcement and verification

Trace emission is gated at orchestrator completion (an audit-emission gate; it
never mutates the run receipt or adds acceptance authority):

- **Policy** — `node scripts/trace.mjs ...` writes one record; the gate decides
  whether a missing record is a failure. Values: `off` (never), `auto` (fail only
  when the run scheduled tracing but produced none; default), `required` (fail on
  any untraced run). Precedence: `--require-trace` / `--no-require-trace` >
  `CSM_TRACE_ENFORCE` > default `auto`. The environment value is
  case-insensitive, and an unknown value warns and enforces `required`. A Jev
  opt-in (a constructed decision adapter) forces `required`, even over
  `CSM_TRACE_ENFORCE=off`; only `--no-require-trace` opts out. A repo-controlled
  config file can never force enforcement off, only the host flag or environment
  can. `scripts/run-orchestrator.mjs` exits 0 for `--approach` only when the run
  ends `VERIFIED` or `REQUIRES_REVIEW`. With `--require-verified`, the driver
  exits 0 only when the run ends `VERIFIED`. The flag applies to `--approach`
  runs only; with `--plan` or `--request` it is refused before any dispatch.
- **Verifier** — `node scripts/verify-traces.mjs --run-id <id> [--file <path>]`
  resolves the same log path the writer used, scans it, and exits `0` (ok), `2`
  (not-ok), or `1` (usage/read error). The gate's own `trace-verification-failed`
  audit is excluded from matching, so recording a failure cannot satisfy the
  invariant. Unknown or repeated flags and positional arguments are rejected
  (exit `1`). Only records with all schema fields count; others are reported as
  `incomplete`, and a record found as a torn tail is reported as `torn`. There is
  no default size cap (the log is streamed); a line over 16 MiB is malformed.
- **Jev (optional)** — when the decision adapter is opted in, the advisory
  `trace-emission-verdict` point may annotate the deterministic result (persisted
  as a `trace-emission-advisory` decision trace). It never changes the exit code.
