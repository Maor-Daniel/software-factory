# Adapter contracts (M0 spike)

How the factory drives **no-mistakes** and **firstmate**, from real output captured on 2026-11-25.

| | |
| --- | --- |
| no-mistakes | v1.111.0, `go install github.com/kunchenguid/no-mistakes/cmd/no-mistakes@latest` (not the `curl \| sh` installer) |
| firstmate | `github.com/kunchenguid/firstmate` @ `2f000eb4` (a clone, not an installed program) |
| Host | macOS arm64, Node 26.10, Go 1.27.3, git 2.54, gh 2.103, **system bash 3.2.57**, `claude` CLI |
| Fixtures | [`fixtures/`](../fixtures/README.md) (index with provenance and redaction notes) |

**Status: COMPLETE except the items the user chose to skip.** Everything below was run for real, except where
marked "not run". `tmux` 3.8 and `treehouse` v3.1.8 were installed (with the user's approval), which allowed the
`fm-spawn.sh` path to be exercised with a **stand-in worker script instead of `claude`** (run before the user's
"skip real spawn" choice reached this session; no further spawns were run afterwards). The real GitHub PR/CI path
was run on one private throwaway repo (`Maordaniel1/sf-m0-spike-20261125`, PR #1 left open, repo not deleted),
and the TOON parser was installed and tested. **Not run, by the user's choice: a real `claude` worker**
(`fm-spawn.sh --harness claude`, `~/.claude.json` untouched). **Not run for lack of a task record:**
`fm-pr-check.sh` / `fm-pr-merge.sh` (they need a spawned task, and no more spawns were run). See [Experiments not completed](#8-experiments-not-completed). The Q4
recommendation in [section 6](#6-recommendation-headless-vs-agent-driven-firstmate) rests on that.

---

## 0. Findings that change the plan

1. **There is no `no-mistakes export --run <id> --json`.** v1.111.0 has no `export` command. The machine-readable
   equivalent is `no-mistakes axi rounds --step <step> --run <id> --json`, **one call per step** (nine core
   steps plus repo gate names). Only `axi rounds` has `--json`; `axi status`, `axi run`, `axi respond` and
   `axi logs` are TOON-only, and `runs`/`status`/`daemon status`/`stats` are human text. The M4 plan's
   "prefer JSON commands" holds for round history only.
2. **`axi respond --action skip` on a Review gate that still has findings fails the run** (`outcome: failed`,
   exit 1: "review skip prevents push ... use --action approve to decline findings"). "Skip" is not a safe
   way to move past a finding; `approve` (decline all) or `fix` with `--ignore` are. The UI must not offer
   Skip on a Review gate with findings.
3. **firstmate cannot spawn a worker without `tmux` and `treehouse`.** Both were absent at first. `fm-spawn.sh`
   does not say so: it prints `tmux: command not found` three times and exits 1. The adapter needs its own
   preflight (`command -v tmux treehouse jq`) and an install story in `factory doctor`. Once both were installed,
   spawn, send, peek, teardown and the ledger all worked with no primary agent (section 4.7).
3a. **Scripts talk to an LLM primary, not to a program.** While tasks are in flight and no watcher is running,
   `fm-spawn.sh`, `fm-send.sh`, `fm-peek.sh` and `fm-teardown.sh` emit a `WATCHER DOWN - SUPERVISION IS OFF`
   banner (a multi-line block on the first call of an episode, stream not checked; afterwards a one-line
   `WARNING: watcher still down ...` on **stderr**; `fm-fleet-snapshot.sh` and `fm-fleet-ledger.sh` stay silent),
   the guard says it "WILL still run", and `fm-teardown.sh` ends its **stdout** with an imperative
   instruction ("Update .../backlog.md - move e3-stub to Done ... re-scan Queued and dispatch ...").
   The adapter must parse only the documented stable lines, ignore the rest, and treat all of it as untrusted text.
3b. **Concurrent `fm-spawn.sh` calls on one `FM_HOME` are not queued.** Of two simultaneous calls one succeeded and
   the other exited 1 within 2 s with `this home's task set is locked by another spawn; refusing to create task
   e6-a rather than racing it`. The factory must serialise spawns per home (a queue), and treat that message as
   "retry", which is different from exit 75 ("deferred by capacity").
   The project's Treehouse lock is a second source of the same kind of refusal.
   Every home on the machine whose clone has the same origin shares it, and a teardown of another worker of that project holds it while it returns the slot.
   A spawn made meanwhile exits 1 within 2 s with `another Treehouse slot allocation or return is in progress for <project>; refusing to race it` (fixture `fm-spawn.project-lock-refusal.txt`).
   Nothing is created (no record, window or worktree), so it is a "retry" too.
   `fm-spawn.sh` also refuses with `task set is locked by a forced teardown` and `task set is locked by another operation`, and on the orca backend with `another spawn or cleanup holds the shared project lock`.
   The adapter treats all of these as "retry" and waits about a minute (10 tries, a little longer each time) before it reports one.
   A lock whose holder died is taken over by the next try.
   The guard's `WARNING: queued wakes pending - drain them with bin/fm-wake-drain.sh before anything else.` often comes first on stderr.
   It is advice for the supervisor and not the reason for the refusal, so the adapter drops it from messages.
4. **`fm-spawn.sh` with the default `claude` harness launches `claude --dangerously-skip-permissions`** in the
   worker pane (opt-out: `config/claude-permission-mode` = `auto`), and registers workspace trust by editing
   `${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json` (`fm-claude-trust.sh`). Real spawns therefore write into the
   user's real Claude config unless `CLAUDE_CONFIG_DIR` points elsewhere, and workers run unsandboxed.
5. **`no-mistakes init` writes outside the repo** unless told otherwise: it installs the `/no-mistakes` skill
   into `~/.claude/skills/no-mistakes/` **and** `~/.agents/skills/no-mistakes/` (opt out: `--skip-user-skill`),
   adds a `no-mistakes` git remote to the checkout, and (per its docs; avoided in the spike by starting the
   daemon first) on macOS installs a per-`NM_HOME` launchd agent for the daemon unless a daemon is already
   healthy. M2's "tool-managed" skill class must cover that skill.
6. **The `.no-mistakes.yaml` that counts is the one on the default branch** (trusted config); commands such as
   `commands.test` are read from there, not from the feature branch.
7. **A run parked at a gate holds its concurrency slot.** `max_concurrent_runs` is global-only and defaults to `0`
   (unlimited); with a cap, a run waiting on a human blocks other runs from starting.
8. **A repo can only be gated if its `origin` is an absolute URL/path and `origin` already has the default branch
   (`main`).** Tested on a brand-new repo whose only commit is a root commit on a feature branch (the shape of the
   factory's own M1 skeleton). Four combinations, all with a local bare origin:

   | `origin` URL | `main` on origin | Result |
   | --- | --- | --- |
   | relative (`../origin.git`) | missing | `outcome: failed` before step 1 |
   | relative | present | `outcome: failed`, same error |
   | absolute | missing | `outcome: failed`, `error: "cannot evaluate disable_project_settings: failed to fetch or resolve trusted default branch \"main\" (refusing to run without reading the trusted config)"` (fixture `nm-axi-run.error-no-trusted-main.toon`) |
   | absolute | present (an orphan, unrelated base commit holding `.no-mistakes.yaml`) | `outcome: passed-with-skips`; the rebase step replayed the root commit onto the base, so the pipeline head differs from the local head (`c80524fd` -> `b3b40378`, fixture `nm-axi-run.outcome-root-commit-rebased.toon`); the branch was pushed to origin; the local branch was not rewritten |

   The error message names neither cause, and `init` succeeds in every case. The factory's "register a project"
   check must verify both (`git remote get-url origin` is absolute, `git ls-remote origin refs/heads/<default>`
   non-empty) before offering to run the gate. A failed run leaves the branch in custody of the pipeline
   (`safety: blocked_pipeline_owned_recoverable`); `no-mistakes axi sync --recover` returns custody (exit 0) so a fresh
   `axi run` can start.
9. **A headless daemon cannot push or open a PR by itself unless git can authenticate non-interactively.** With the
   user's gh on HTTPS and no global credential helper, the factory must provision one (spike: a gate-repo-local
   `credential.helper = '!gh auth git-credential'`, section 2.8a) and must check it in `factory doctor` (no token
   is ever read by the factory). The `ci` step also needs registered checks (`no-mistakes ci-workflow`) or
   `no_ci: true` on the default branch. With both in place a real run reached `outcome: checks-passed` with a PR
   URL in `run.pr` in about a minute.
10. **The pipeline needs a git committer identity.** On a machine with no `user.name`/`user.email` anywhere (this
    one), the first run on a fresh repo failed at the **`rebase` step** (`outcome: failed`, exit 1, `error: "step
    rebase failed: ... Committer identity unknown"`, 0.3 s, before any agent ran). The earlier toy runs only worked
    because each throwaway clone had a local identity. The factory must check for an identity (`git config user.email`
    in the project, or the gate repo) in `factory doctor`/project registration; the spike fixed it by setting
    `user.name`/`user.email` **in the gate repo** (`git -C <gate repo> config ...`, under `$NM_HOME/repos/`), which
    leaves the user's repo and global config alone. A failed rebase leaves `branch_sync.state: user_owned`, so a fresh
    `axi run` can start immediately.

---

## 1. Isolation used in the spike (and recommended for the factory)

Everything lives under `~/sw-factory-spike/`; nothing was installed with sudo or `brew`.

| Variable | Value | Why |
| --- | --- | --- |
| `NM_HOME` | `~/sw-factory-spike/nm-home` | moves config, DB, gate repos, worktrees, logs, socket. Socket path must be < 103 bytes on macOS (<= 107 Linux); the CLI refuses with the length otherwise |
| `NO_MISTAKES_TELEMETRY` | `off` | default is on (Umami events); read-only `axi` surfaces send nothing, mutations do |
| `NO_MISTAKES_NO_UPDATE_CHECK` | `1` | no background release check / stderr banner |
| `FM_HOME` | `~/sw-factory-spike/fm-home` | firstmate's operational home (`state/ data/ config/ projects/`), separate from the code clone so the clone stays read-only |
| `HOME` | `~/sw-factory-spike/fake-home` for firstmate calls | kept `~/.claude.json` and `~/.gitconfig` out of reach. **Cannot** be used for real worker launches (the worker needs the user's Claude login) |

The factory should set `NM_HOME` and `FM_HOME` under `FACTORY_HOME` and pass them explicitly on every `execFile`.

---

## 2. no-mistakes contract

### 2.1 Install, version, health

```sh
go install github.com/kunchenguid/no-mistakes/cmd/no-mistakes@latest   # -> ~/go/bin/no-mistakes
no-mistakes --version        # "no-mistakes version v1.111.0 (unknown) unknown"
no-mistakes doctor           # human text, ANSI colours; fixture nm-doctor.txt
```

`doctor` checks git, gh, az, a data dir, the DB, the daemon, nine agent binaries, and finally
`gate validation: claude is runnable`. It is the right probe for `factory doctor`, but parse it by the leading
glyph (`✓` ok, a short dash for optional-missing, `✗` failure) after stripping ANSI; there is no JSON mode. Exit status
was 0 on a healthy host. A run **fails before step 1** if no pipeline agent is runnable.

### 2.2 Daemon

- A long-lived daemon owns runs. Every command that needs it calls `EnsureDaemon`, which returns immediately
  if one is healthy, otherwise starts the managed service (launchd on macOS) or a detached process.
- **Factory-owned daemon (used in the spike, recommended):** start the hidden foreground command yourself and
  keep the process handle, so no launchd agent is ever installed:

  ```sh
  NM_HOME=... NO_MISTAKES_TELEMETRY=off no-mistakes daemon run     # hidden command, blocks
  no-mistakes daemon status        # "  ● daemon running (pid 18233)", exit 0
  ```
  `daemon status` exits 0 whether the daemon runs or not, and says which in words: `  ● daemon running (pid 18233)` or
  `  ○ daemon not running`. Read the words, not the exit code, and not the word "running" alone: "not running" has it too.
  `daemon run` has a `--root` flag equal to setting `NM_HOME`. The daemon resolves its `PATH` from the user's
  login shell, so agent binaries must be on that PATH.
- If you let `init`/`axi run` start it, a launchd agent `com.kunchenguid.no-mistakes.daemon.<suffix>` is
  installed (suffix derived from `NM_HOME`). Remove with `no-mistakes daemon uninstall`.
- `daemon stop|restart|uninstall` refuse while runs are active unless `--force`.

### 2.3 Repository registration

```sh
cd <checkout> && no-mistakes init --skip-user-skill
#   Gate initialized / repo / gate -> $NM_HOME/repos/<12 hex>.git / remote / skill skipped
```

Requires an `origin` remote. Creates a bare gate repo under `NM_HOME`, installs `pre-receive`/`post-receive`
hooks in it, adds git remote **`no-mistakes`** to the checkout, records the repo in `state.sqlite`.
Output is human text only. Idempotent (`Gate already initialized (refreshed)`). `no-mistakes eject` undoes it.
Under the plan's M3 this must stay behind an explicit confirm because it changes the user's git remotes.
Linked worktrees of the same repo resolve to the registered repo.

### 2.4 Commands the adapter calls

All `axi` subcommands are non-interactive, print TOON to **stdout**, progress to **stderr**, and use
**exit 0 = ok, 1 = operational failure or `outcome: failed`, 2 = bad usage**. Errors are TOON on stdout
(`error: "..."`, optional `help[N]`); with `--json` they are JSON with `schema_version` (fixture `nm-axi-errors.txt`).

| Purpose | Command | Output | Notes |
| --- | --- | --- | --- |
| Home view | `no-mistakes axi` | TOON: `bin, description, repo, current_branch, daemon, runs, help[]` (+ `active_run`) | fixture `nm-axi-home.no-runs.toon` |
| Start / reattach | `no-mistakes axi run --intent-file <path> [--skip a,b] [--base-branch b] [--wait 8m]` | blocks until a `gate:` or an `outcome:`; TOON | **Run it as a long-lived child, in the checkout, on a clean committed non-default branch.** `--intent` (<= 49,122 bytes UTF-8) is mandatory for a new run; prefer `--intent-file` (no shell expansion). Reattach = same command without flags |
| Status | `no-mistakes axi status [--run <id>]` | TOON `run:` + `branch_sync:` (+ `gate:` when parked) | `--run` works from any directory and is **inspection-only** (its `help` names `axi respond --run <id>`) |
| Round history | `no-mistakes axi rounds --step <s> --run <id> --json` | JSON v1 (section 2.6) | exit 2 if `--step` missing: `{"schema_version":1,"error":"--step is required"}` |
| Step log | `no-mistakes axi logs --step <s> [--run <id>] [--full]` | TOON `step, run, findings[], lines, log[]` | last 40 lines unless `--full` |
| Answer a gate | `no-mistakes axi respond [--run <id>] --action approve\|fix\|skip\|complete-coverage\|abort ...` | blocks to next gate/outcome; TOON | see 2.7 |
| Review question | `no-mistakes axi answer --question q1 --answer ...` | TOON | only with `review.conversation: true` (off by default); no `--run` |
| Hand off green PR | `no-mistakes axi handoff` | TOON | ends CI monitoring, PR stays open |
| Cancel | `no-mistakes axi abort` | TOON | run ends `cancelled` |
| Retry agent error | `no-mistakes axi retry` | TOON | for runs failed on an agent invocation |
| Run list | `no-mistakes runs [--limit n]` | **human text** | `  running      feature/negate       24d83c83  2026-11-25 11:59` |
| Cost / agents | `no-mistakes stats --run <id>` | **human table** | model, session mode, tokens per invocation (`nm-stats-run.txt`) |

Fallback for anything missing: `$NM_HOME/state.sqlite` is documented as an implementation detail; do not
depend on its schema.

### 2.5 Output shapes (TOON, as observed)

`axi run` / `axi respond` / `axi status` return up to four top-level objects:

```
run:            id (quoted ULID), branch, status, [awaiting_agent: "parked 32s"], head, head_sha,
                verification_plan, findings: "2 awaiting"|none,
                steps[9]{step,status,findings,duration_ms},
                [automatic_skips[N]{step,reason}], [shared_work[N]{attributed_to,scope,duration_ms}]
branch_sync:    state, changed, local{branch,head,clean}, pipeline{run,status,phase,submitted_head,
                current_head,pushed_head,pushed_at,push_generation}, target{kind,remote,url,ref},
                remote{observed_head,freshness,observed_at}, relation, safety, pr_state, note,
                next_action{code,command}
gate:           step, status (awaiting_approval|fix_review), risk, note,
                findings[N]{id,severity,file,action,description}
outcome:        passed | checks-passed | passed-with-skips | passed-with-override | handed-off | failed
error:          "..."   (with outcome: failed)
fixes[N]{step,summary}  (when the pipeline applied fixes)
recorded:       fixed[N]: ids, ignored[N]: ids, kept[N]: ids     (only on respond --action fix)
help[N]:        next-step hints (text; do not parse)
```

Fixtures: `nm-axi-run.gate-review.toon`, `nm-axi-respond.fix.gate-fix-review.toon`,
`nm-axi-respond.approve.next-gate.toon`, `nm-axi-run.outcome-passed-clean.toon`,
`nm-axi-status.outcome-passed-with-skips.toon`.

Finding fields: `id` (model-chosen slug such as `remove-subtract`, or `review-1`), `severity`
(`error|warning|info`), `file`, `line` (only in `rounds`), `action` (`auto-fix|ask-user|no-op`), `description`
(full verbatim model text, can be long, contains quoted/escaped characters). Treat descriptions as
sensitive and untrusted text.

### 2.6 `axi rounds --json` (schema_version 1)

```json
{ "schema_version": 1, "run_id": "...", "step": "review",
  "rounds": [ { "round": 1, "trigger": "initial|auto_fix|user_fix|coverage|answer|retry",
    "summary": "", "findings": [ { "id","severity","file","line","action","description","review_scope" } ] | null,
    "selected_finding_ids": ["remove-subtract"] | [] | null,
    "selection_source": "user|auto_fix|user_declined" | null,
    "response_origin": "interactive|auto_yes|unknown",
    "user_findings": [...] | null, "fix_summary": "changes applied" | null,
    "duration_ms": 16397, "created_at": 1795600656 } ] }
```

Observed: after `fix --findings remove-subtract --ignore divide-by-zero-untested` the review step had two
rounds; round 1 `selected_finding_ids:["remove-subtract"], selection_source:"user"`, round 2
`trigger:"auto_fix"`, `selection_source:"user_declined"` (it cannot tell approve/skip/abort apart),
`fix_summary:"changes applied"`. Unknown fields must be ignored; `trigger` and `selection_source` are open
enums. Fixtures `nm-axi-rounds.review.*.json`.

### 2.7 Gate state machine and `respond`

Step status values seen: `pending, running, awaiting_approval, fix_review, fixing, completed, skipped, failed`.
Run status values seen: `running, completed, failed` (documented also `cancelled`, `checks_passed`).
A run **parked at a gate reports `run.status: running`**; the signal is `gate:` present, `step.status` in
`awaiting_approval|fix_review`, and `run.awaiting_agent: parked <duration>`.

Observed sequence for a deliberately flawed change (E4 -> E5, run `01M8926R...`, toy repo; about 45 s of step
time plus 54 s parked at the two gates, per `nm-stats-run.txt`):

```
axi run --intent-file ...         -> gate: review / awaiting_approval, 2 ask-user findings   (review 16 s)
respond --action fix --findings remove-subtract --ignore divide-by-zero-untested
                                  -> recorded: fixed[1] ignored[1]; head moved d0f7322d -> cb1c382b;
                                     gate: review / fix_review, 1 finding (the ignored one resurfaces as info)
respond --action approve          -> intent..lint completed, push completed, pr/ci skipped,
                                     outcome: passed-with-skips, fixes[1]{review,"changes applied"}   (exit 0)
```

Rules observed or documented:

- `--action fix` requires **every** finding the gate shows to appear in `--findings` or `--ignore`, otherwise
  the call is refused and the gate stays parked. Ignoring a finding a previous round chose to fix is refused.
- `approve` accepts the step and continues; with open findings it records them as declined.
- `skip` on a Review gate with findings -> `outcome: failed`, `error: "review skip prevents push: run has no
  durably recorded review-approved head ..."`, exit 1 (fixture `nm-axi-respond.skip.outcome.toon`). Nothing was
  pushed.
- `abort` needs `--reason`; it ends the run `failed`. `axi abort` (no `respond`) ends it `cancelled`.
- `--run <id>` from any directory (tested from `/tmp`) answers exactly that run. Responding to a run that is not
  parked -> exit 1, `error: "run <id> is not parked at a gate (status: completed)"`.
- Never pass `--yes`; firstmate bans it fleet-wide because it self-answers `ask-user` findings.
- `axi run`/`respond` block up to `--wait` (8 min default) and then return without a gate; that is not a
  failure. Reattach with `axi run` (no flags). Poll with `axi status --run <id>` from a second process.
- **stderr streams step transitions**, one `step: status` line each (`review: running`, `review:
  awaiting_approval`, `test: completed`, ...). The adapter can use this as its live event feed while
  `axi run` is in flight (fixtures `*.stderr.txt`).

Timing on the toy repo: review 6-28 s (incl. fix round), test 8-10 s, document+lint 6 s, push 1 s; a clean run
took 24 s wall-clock. Agent models seen in `stats`: `claude-opus-5-5` (first review) and `claude-sonnet-5-5` (the rest).

### 2.8 Where the run ends up

`push` pushed `feature/divide` and `feature/multiply` to the **configured push target** (`origin`, here a local
bare repo) only after the gates passed; the `skip`-failed branch was never pushed (`git ls-remote`). With a
non-GitHub origin the `pr` and `ci` steps report `skipped` with reason `provider unknown is not supported yet`
and the outcome is `passed-with-skips` (exit 0). **That outcome means PR/CI evidence is missing, not that they
passed.** Real GitHub behaviour is in section 2.8a.

### 2.8a Real GitHub: PR and CI (E4, run on `Maordaniel1/sf-m0-spike-20261125`, private)

Setup that worked, and what it needed:

1. `main` on the GitHub repo holds `.no-mistakes.yaml` (`commands.test: "node --test"`) **and a CI workflow**
   generated by `no-mistakes ci-workflow` (`.github/workflows/ci.yml`, triggers `push: main` and `pull_request`, one
   `build-test` job). The `ci` step watches registered checks; a repo with none is "not ready" unless the trusted
   config declares `no_ci: true`. The workflow file needs a token with the `workflow` scope (present here).
2. **Push credentials are the factory's problem.** The user's gh protocol is HTTPS and no global git credential
   helper exists, so the daemon's `push` step could not authenticate by itself. Used: a gate-repo-local helper
   `git -C <gate repo> config credential.helper '!gh auth git-credential'` (the gate repo is the `no-mistakes` remote's
   URL, under `$NM_HOME/repos/`; nothing global was changed). The initial `main` push used a per-command
   `git -c credential.helper='!gh auth git-credential' push`. No token was ever printed or stored by the spike.
3. Commits in the throwaway repo were authored as `Spike Bot <spike@example.invalid>`.

Observed run (`feature/multiply`, clean additive change; fixtures `nm-axi-run.outcome-checks-passed.toon`,
`nm-axi-status.checks-passed.toon`, `nm-axi-logs.pr.toon`, `nm-axi-logs.ci.toon`, `nm-axi-rounds.ci.json`):

- All nine steps ran: intent, rebase, review (0 findings), test, document, lint, **push** (6.7 s), **pr** (10 s, the
  agent drafts title/body, then creates the PR), **ci** (monitoring). `axi run` returned in about a minute.
- `run.pr: "https://github.com/<owner>/<repo>/pull/1"` appears on the `run:` object once the PR exists (absent before).
- `outcome: checks-passed`, exit 0, while **`run.status` is still `running`** and `active_steps[1]{step,status,active_for,
  round_active_for,last_activity,agent_pid,round}` shows `ci,running,...,"0s ago: log: all CI checks passed - still
  monitoring until merged or closed"`. This is the "ready for the human" signal; the run keeps monitoring the PR
  (auto-rebasing it if the base moves) until it is merged or closed.
- The PR (via `gh pr view 1 --json ...`, fixture `gh-pr-view.json`): `state OPEN`, `isDraft false`, base `main`,
  head `feature/multiply`, `mergeable MERGEABLE`, `mergeStateStatus CLEAN`. The body (fixture `gh-pr-body.md`) is
  generated by the pipeline: `## Intent` (your intent text verbatim), `## What Changed`, `## Risk Assessment`
  (`Low`/...), `## Testing`, and `## Pipeline` ending in a machine-readable HTML comment
  `<!-- no-mistakes-pipeline-attestation:v1 {"head_sha":...,"steps":[{"step","status"}...],"live_validation":
  {"verdict":"go","live":3,"total":3}} -->` (written while `pr` was still `running`, so it is a snapshot, not final
  state; do not use it as the source of truth). **Intent text is published on the PR**; use
  `--no-publish-intent` or the global `intent.publish_intent: false` if briefs may contain private context.
- GitHub side, with the exact M5 command `gh run list --repo <o/r> --json
  databaseId,workflowName,status,conclusion,headBranch,event,createdAt,updatedAt,url` (fixture `gh-run-list.json`):
  two completed `CI` runs, one `event: push` on `main`, one `event: pull_request` on `feature/multiply`, both `success`.
  The M5 field list is valid as written.
- **`no-mistakes axi handoff`** (fixture `nm-axi-handoff.toon`): exit 0, prints `handed_off: true` then the `run:`
  object with `status: handed_off`, and `outcome: handed-off`. The PR stays `OPEN` and unmerged; the run stops
  monitoring. Use it when the factory takes over the Merge stage.
- **Not exercised:** a failing CI check, `ci` auto-fix, conflict repair, merging the PR (PR #1 was left open and
  unmerged; the spike did not merge anything), and `fm-pr-check.sh` / `fm-pr-merge.sh` which need a firstmate task record.

### 2.8b Gating a large first commit (the factory's own M1/M2 commit `ef04bf5`, 65 files / 8.4k lines)

Run in a disposable clone (local absolute origin + orphan `main` base, section 0.8); the real checkout was not touched.
Findings text is **not** in `fixtures/` (verbatim review text about real code); it is in the shared notes folder.
What it adds to the contract:

- **`complete-coverage` is a real, needed action.** When a commit is larger than one review pass can cover, the Review step
  parks with `review coverage is incomplete; parking for approval with N reviewable file(s) unverified` in `axi logs`
  while `gate.findings` can be **empty (`findings[0]:`) or short**. `help[]` then offers `axi respond --step review
  --action complete-coverage` first. Approving at that point accepts an *incompletely reviewed* commit. Observed
  unverified-file counts across passes: 62 -> 27 -> 10 -> done (two `complete-coverage` responses; rounds record
  `trigger: "coverage"`). The factory UI must show the unverified count and make "complete coverage" the primary action.
  `complete-coverage` refuses `--yes`, `--findings`, `--ignore`, `--instructions` and `--reason`.
- **Fix rounds chain.** Round 1 findings were fixed, the re-review returned new findings, and so on: six review rounds
  (`initial`, `auto_fix` x3, `coverage` x2), `selection_source` `user` for fixed rounds and `user_declined` for the
  approved `ask-user` finding; a clean `fix_review` gate (`findings: none`, still `status: running`) needs an explicit
  `approve`. Finding ids restart per round (`review-1`, `review-2`, ...), so key findings by `(run, step, round, id)`.
- **A finding can be `ask-user` even when its text is a test-coverage suggestion**; the factory should not auto-apply
  `ask-user` items, and `fix` on `auto-fix` items committed three `no-mistakes(review): ...` commits to the pipeline branch,
  not to the user's local branch (`branch_sync.state: behind`, local head unchanged). Getting the fixes back is an
  explicit `no-mistakes sync` / `axi sync`, or a patch (`git diff <orig> <pipeline head>`), never automatic.
- The `test` step ran the repo's configured command (`npm ci --ignore-scripts ... && npm test`, 9 files / 83 tests, 60 s
  incl. install) and then an agent step "gather live evidence" (`baseline tests passed, asking agent to gather live
  evidence...`); `lint` ran `npm run typecheck`. Both come from `.no-mistakes.yaml` on the default branch.
- Outcome `passed-with-skips` again (local origin); the fix commits and the original commit were pushed to the local origin.

### 2.8c Gating the real repo (branch `fix/m1-review-gate`, commit `d5895ef`)

What it took, as a recipe the factory's "run the gate" button has to reproduce:

1. **A clean feature branch in its own worktree.** `axi run` refuses a dirty tree, and the real checkout held the other
   session's uncommitted work, so the change was committed on a new branch in `git worktree add -b <branch> <dir> <base>`
   and `axi run` was executed in that worktree. `no-mistakes init` was run in the main checkout; linked worktrees
   resolve to the same registered repo.
2. **An `origin` that is absolute and already has the default branch**, with `.no-mistakes.yaml` on it (section 0.8).
   Here `origin` was a local bare repo whose `main` = the base commit `ef04bf5` plus one commit holding the gate config,
   built in a scratch clone so nothing was added to the real repo's history.
3. **A committer identity** (section 0.10), otherwise the run fails at `rebase`.
4. Result (run `01M896AQRECHF5QCYGGJ4MKYJR`): **0 findings**, one review round, no coverage gap, test 10 files / 89 tests,
   lint ok, outcome `passed-with-skips`. The pipeline pushed a rebased commit `e381a17`; its tree is identical to
   `d5895ef` apart from `.no-mistakes.yaml`. The first attempt (before the identity fix) failed at `rebase` in 0.3 s.
5. **Tear-down is three commands**: `no-mistakes eject` (removes the `no-mistakes` remote, the gate repo and the run
   records, so the run's `axi rounds` data is gone afterwards; export it first if the factory needs it),
   `git remote remove origin`, `git worktree remove`. `eject` leaves any other remote alone.

### 2.8d Cancelling a parked run, automatic coverage passes, and unstable findings (from two gate runs on M3)

- **`no-mistakes axi abort`** (run in the checkout of the branch; no `--run` flag): exit 0, stdout `aborted: true`, `run: "<id>"`,
  `branch`, `run_status: cancelled`, a `branch_sync` object, then `outcome: cancelled` (fixture `nm-axi-abort.cancelled.toon`).
  It cancels a run that is parked at a gate; afterwards `axi status --run <id>` shows `status: cancelled` and the daemon keeps running,
  so the next run needs no restart. The aborted branch stays `branch_sync.state: pipeline_owned`. Gating a **different branch** straight
  afterwards worked with no recovery step; re-gating the *same* branch was not tried (use `axi sync --recover` per section 0.8).
- **Coverage can finish inside one `axi run`.** The review log shows `review coverage incomplete; running one focused review pass over N
  unverified file(s): ...` and the gate runs that second pass itself (N was 94 on a 100-file diff that included docs and fixtures).
  Only when files are still unverified afterwards does it park with `review coverage is incomplete; parking for approval ...` and offer
  `complete-coverage` (section 2.8b). So "is `complete-coverage` offered in `help[]`" is the signal, not the presence of the first message.
- **Passing the user's decision to a gate:** `axi respond --run <id> --action fix --findings <id> --instructions-file <path>` worked; the
  response echoes `recorded: fixed[1]: <id>, ignored[0]:, kept[0]:`. The instructions are recorded as the *driver's* guidance, not as the
  user's decision. Every finding on the gate must still be listed in `--findings` or `--ignore`, so a decision about one finding cannot be
  sent while another, undecided finding is on the same gate. The factory must therefore collect decisions for **all** findings of a gate
  before sending one `respond`.
- **Findings are not stable across re-reviews.** The same defect (an `rm -rf` of a user-supplied directory on a failed clone) came back in a
  later run as `warning` and then as `error`, under a different finding id each time (ids restart per round: `review-1`, `review-2`).
  Key a finding by `(run, step, round, id)` and never by severity or description, and expect a fix round to surface new findings.

### 2.8e What the M4 adapter found against the live tool (2026-11-25)

These came from running the factory's own client read-only against the M0 spike's real daemon.
The M0 fixtures were all captured from `/tmp`, so none of them showed the first point.

- **`axi status` answers in terms of the checked out branch of the folder it is run from.**
  Asked from inside a git repo, `axi status --run <id>` prints `current_branch: <branch>` and nests the run under `other_branch_run:` when the run belongs to another branch.
  The nested object has the same fields as `run:`, and `outcome`, `error`, `gate` and `help` stay at the top level.
  The factory therefore runs every id-based call from a neutral folder, and reads `other_branch_run` for the run it asked for by id.
  Fixture: `nm-axi-status.other-branch-run.toon` (derived, see `fixtures/README.md`).
- **Asked by checkout, `other_branch_run` means "this branch has no run".**
  The factory finds a worker's run by running `axi status` inside the worker's worktree, and treats a nested run as no run, so another branch's run is never taken for the item's own.
- **Failed and cancelled runs still print their run.**
  A cancelled run prints `outcome: cancelled` and `error: "cancelled: aborted by user"`, and its steps keep their last status (the review step shows `failed`).
  A failed run before any step can print `steps[0]:`.
- **A finished run's log can still hold an old "unverified" count.**
  After coverage was completed, the tail of the review log still ended with the earlier `N reviewable file(s) unverified` line.
  The count is only used while a gate is parked.
- **The daemon socket is `<NM_HOME>/socket`.**
  macOS refuses socket paths of 104 bytes or more, so the factory checks the length of its own `NM_HOME` (inside `FACTORY_HOME/.local`) before it starts the daemon.
- **`axi respond --run <id> --step <step> --action ...` is documented to answer only that run.**
  The factory still does not call it.
  It sends a person's decision to the worker that owns the run, as an exact command, with the decision key (section 6).

### 2.9 Concurrency (no-mistakes side, E6)

Two runs on two branches (`feature/multiply` in the main checkout, `feature/negate` in a linked git worktree)
were started within the same second. Both ran at once (`runs` showed `running` + `completed` + `completed`);
the clean one finished in 24 s while the other was parked at its gate. Default `max_concurrent_runs` is `0`
(unlimited). Each run gets its own detached worktree under `$NM_HOME/worktrees/<repoID>/<runID>/`, removed
when the run finishes. `axi` run resolution is **per branch of the invoking checkout**; the factory should
always address runs by `--run <id>` (except `axi run`, which must execute in the checkout) and give each
concurrent mission its own checkout/worktree.

### 2.10 Stage mapping

| Factory stage | no-mistakes evidence |
| --- | --- |
| Gate | run exists, steps `intent, rebase, review, test, document, lint` (any repo `gate.*` steps). In progress = `run.status: running` and no `gate:`; **needs human** = `gate:` present (`awaiting_approval`/`fix_review`); done = `lint` completed |
| PR and CI | steps `push, pr, ci`. PR URL = `run.pr` (appears after the `pr` step); in progress = `ci: running` with `active_steps`; **green = `outcome: checks-passed`** (run stays `running`, still monitoring) or `passed`; after `axi handoff`: `run.status: handed_off`, `outcome: handed-off`; `passed-with-skips` = no PR/CI evidence |
| Merge | **outside no-mistakes**: the PR is `OPEN` and `CLEAN` on GitHub; merging is the factory/firstmate (`fm-pr-merge.sh`) step, and the run only learns of it by monitoring (or after `handoff`, not at all). Confirm with `gh pr view --json state,mergedAt` |
| Failed | `run.status: failed` / `outcome: failed` with `error` |
| Cancelled | `axi abort` |

---

## 3. TOON handling

- **An official parser exists:** `@toon-format/toon` 4.4.0 on npm (MIT, no dependencies, implements spec v4.4,
  repo `toon-format/toon`; companion `@toon-format/cli`). Other packages exist (`toon-parser` 3.0.1,
  `@byjohann/toon` 0.6.0, unmaintained).
- **Verified compatible:** no-mistakes encodes with the Go library `toon-go` pinned to a Dec-2025 pseudo-version,
  older than spec v4.4. Installed with exactly `npm install --ignore-scripts @toon-format/toon@4.4.0` (in
  `~/sw-factory-spike`, 1 package) and ran `decode()` in strict mode over every captured `nm-axi-*.toon` (14 files):
  **14 decoded, 0 failed**. Oracle check: the TOON form of `axi rounds --step review` decodes to an object
  **deep-equal** to the `--json` form (`schema_version`, `run_id`, `step`, `rounds[...]`, including `null`s and
  the nested tabular `findings`). Spot checks: `run.steps` is 9 row objects, ids stay strings, `verification_plan`
  is the string `"none"`, `branch_sync.local.clean` is a boolean. Result file `fixtures/toon-decode.result.txt`.
  Keep this as a contract test (decode all fixtures, compare rounds TOON to JSON) pinned to the installed
  no-mistakes version, because the encoder is not versioned independently.
- **Exact subset observed** (all that a hand-written fallback would need):
  - `key: value` scalars; nested objects by 2-space indent; no flow/inline objects.
  - strings bare when simple (`status: running`, `branch: feature/divide`, `head: d0f7322d`, `verification_plan:
    none`), **double-quoted when they need it** (ULIDs such as `"01M8926R..."`, anything with `:` `,` quotes
    or leading digits, the empty string `""`). Only the `\"` escape was observed in these fixtures.
  - numbers, `true`/`false`, `null` (`fix_summary: null`).
  - **tabular arrays** `name[N]{a,b,c}:` followed by N indented rows of comma-separated cells with quoted
    strings; a one-column table `log[5]{line}:` also occurs.
  - **inline primitive arrays** `name[N]: v1,v2,...` (`help[6]:`, `fixed[1]: id`), and empty `kept[0]:`.
  - **list form** for arrays of non-uniform objects: `rounds[1]:` then `  - key: value` items with their own
    nested tabular arrays (only in `axi rounds` TOON, avoidable with `--json`).
  - Rows contain full multi-hundred-character descriptions in one quoted cell; no multi-line values.
- **Decision for M4:** use `--json` wherever it exists (`axi rounds`); use the official decoder for
  `axi status|run|respond|logs`; keep fixtures as regression tests; pin the no-mistakes version because TOON key
  sets are not versioned (only `schema: branch-publication.v1` for `axi status --branch`).

---

## 4. firstmate contract

### 4.1 What it is

An *agent distro*, not a CLI: `AGENTS.md` (51 KB supervisor contract) + 256 `bin/fm-*` helper files
(mostly bash, plus `*-lib.sh` sourced libraries, `.mjs` and `.py`) + skills. A **primary agent** (an LLM session launched inside the clone) is the "first mate"; it does intake,
writes briefs, spawns **crewmates** (autonomous agents, each in its own tmux window and treehouse worktree),
supervises them, and brings back PRs. The factory can play the primary role itself by calling the same scripts
(headless), or launch a primary agent in the clone (agent-driven).

### 4.2 Environment and layout

| Variable | Meaning |
| --- | --- |
| `FM_HOME` | operational home. Unset = the clone itself. Set it so state is outside the clone. Relative paths are resolved against the caller's cwd; use absolute |
| `FM_ROOT_OVERRIDE`, `FM_STATE_OVERRIDE`, `FM_DATA_OVERRIDE`, `FM_CONFIG_OVERRIDE`, `FM_PROJECTS_OVERRIDE` | per-directory overrides (tests/special setups) |
| `FM_BACKEND`, `config/backend` | session backend; default `tmux`. Auto-detects `$TMUX`, Herdr, Rex, cmux |
| `CLAUDE_CONFIG_DIR` | where `fm-claude-trust.sh` writes trust; forwarded to the worker |

`FM_HOME` layout: `state/` runtime (`<id>.meta`, `<id>.status`, `<id>.inbox/`, `fleet-ledger.jsonl`, watcher and
lock files), `data/` durable (`backlog.md`, `projects.md`, `<id>/brief.md`, `<id>/launch-brief.md`,
`<id>/report.md` for scouts), `config/` local switches (presence-flag files such as `fleet-ledger`),
`projects/<name>/` the clones workers branch from. Scripts self-locate the code root and are safe to call by
absolute path from any cwd. They need `jq` and bash 3.2-compatible runtime (they run under macOS `/bin/bash`).

### 4.3 Dependencies (real spawn)

`tmux` (backend), **`treehouse`** (worktree pool; `treehouse get --lease --lease-holder <id>`), `jq`, `git`,
`gh`; the crew harness binary (`claude`); `no-mistakes` for the no-mistakes delivery mode; optional
`tasks-axi` (backlog; without it the markdown backlog is edited by hand), `gh-axi`, `quota-axi`.
Bootstrap suggests installing treehouse/no-mistakes with `curl | sh`; the factory must **not** do that.
Used in the spike: `brew install tmux` (3.8) and `go install github.com/kunchenguid/treehouse/v3@latest`
(v3.1.8, no version floor is enforced by firstmate; `treehouse get --lease --lease-holder <id>` worked).
Alternative for treehouse: the checksum-pinned `fm-install-treehouse.sh <dest>` (v2.3.0, sha256 verified).
tmux isolation: the backend uses the **default tmux server** and a session named `firstmate`; set `TMUX_TMPDIR`
to a factory-owned directory so it never shares a server with the user's own tmux.
Treehouse pools default to `~/.treehouse/<repo>-<hash>/<slot>/<repo>`; with `HOME` redirected the pool follows it.

### 4.4 Scripts the adapter calls

| Script | Purpose | Verified headless |
| --- | --- | --- |
| `fm-fleet-snapshot.sh --json` | read-only snapshot, schema `fm-fleet-snapshot.v1` | **yes**, empty home (E1) |
| `fm-fleet-ledger.sh dispatched\|pr_ready\|merged\|cleaned_up\|capture\|appended` | append ledger events | **yes** (E2) |
| `fm-brief.sh <id> <repo> --mode no-mistakes --project <dir>` | scaffold `data/<id>/brief.md` | **yes** (E3) |
| `fm-spawn.sh <id> <project-dir> --mode no-mistakes --yolo off --harness <h>` | validate brief, lease worktree, launch worker | **yes with a stand-in worker** (raw launch command); `--harness claude` not run (section 0.4) |
| `fm-send.sh <id> [--resolve-key k] <text>` | steer a worker via durable inbox + doorbell; needs `FM_HOME` | **yes** (exit 0, inbox record + doorbell typed into the pane) |
| `fm-peek.sh <id> [lines]` | tail a worker pane | **yes** |
| `fm-crew-state.sh <id>` | one-line current state | **yes** (`state: unknown` for a raw-command harness) |
| `fm-control.sh <id> interrupt\|exit\|relaunch` | lifecycle control | not run |
| `fm-pr-check.sh <id> <pr-url>` | register a ready PR, arm merge poll, writes `task.pr_ready` | not run (needs a real PR) |
| `fm-pr-merge.sh <id> <pr-url> [...]` | merge with guards, writes `task.merged` | not run (needs a real PR) |
| `fm-teardown.sh <id> [--force]` | return worktree, close task, writes `task.cleaned_up` | **yes**, exit 0 without `--force` on a finished no-PR task |
| `fm-watch.sh` / `fm-watch-arm.sh` | blocking supervision watcher; exits on an actionable wake; also drives ledger `capture` per poll | **yes**, see section 4.8a |
| `fm-capacity.sh --json` | lane capacity, document `fm-lane-capacity.v1` | not run |

Always `execFile` with absolute script paths and an explicit env; exit statuses: `fm-spawn.sh` 1 on refusal,
**75 = deferred** (project capacity or lane admission; item stays queued), `fm-fleet-ledger.sh` 0 on success
or when the flag is off, 2 usage, 1 write failure.

### 4.5 E1 - snapshot on an empty home

`FM_HOME=<empty dirs> fm-fleet-snapshot.sh --json` -> exit 0 in about 1 s, stderr empty, 2,168 bytes
(fixture `fm-fleet-snapshot.empty.json`). Top-level keys: `schema` (`fm-fleet-snapshot.v1`), `generated` (UTC ISO),
`fm_home`, `roots{fm_root,state,data,config,projects}`, `backlog{path,present,records[]}`, `tasks[]`,
`main_inventory{valid,reason,orphan_in_flight[],unstructured_current_count}`, `contributions{...}`,
`scout_reports[]`, `secondmate_current{registry{...},records[],total_registered,total,shown,truncated}`,
`secondmate_landed{records,truncated,unreadable,partial}`, `secondmate_guidance`. It does not lock, drain wakes,
or write reports; its only write is a parent-side cache under `state/secondmate-summary-cache`. Oddity:
`contributions.unreadable_records: 1` on a home with no records; ignore the `contributions` block.
**A real `tasks[]` row** (fixtures `fm-fleet-snapshot.one-task.json`, `fm-fleet-snapshot.three-tasks.json`, taken
with the stand-in worker) has: `id, kind, harness, mode, yolo, branch, project, spawn_gen, backend, remote`;
`paths{meta,status_log{path,present,kind,last_event{state,note,raw,age_seconds}},worktree,home,report}`;
`secondmate_projects[]`; `current_state{state,source,detail,raw,observed_at,freshness}`;
`endpoint{target,exists,agent_alive,status,observed_at,freshness}`; `pr{url,source,head}`;
`hints{pending_decision,blocked_event,open_decisions[],scout_report_present,last_event_text}`;
`actions{watch,steer,return_channel_note}`; `backlog`. Observed: `current_state.state` was `unknown` (source
`pane`) for a raw-command harness even though `last_event.state` was `done`, so **stage must be derived from the
ledger/status log, with `current_state` as a liveness hint only**. `paths.status_log.last_event.age_seconds` is
a plain number. Keep the zod schema `.passthrough()` (rows grow fields). A `claude` worker's `current_state`
values are unverified.
**A worker whose terminal is gone** (checked on 2026-11-30 by running the real script against a throwaway home whose
task record named a tmux window that does not exist): `endpoint.exists` is `false` and `endpoint.status` is `absent`,
while `endpoint.exists` is `null` when firstmate could not tell. Only a plain `false` means gone. The task's row,
`paths.worktree` and `paths.status_log` are still there, and `paths.worktree.present` says whether the checkout is.
`fm-control.sh relaunch` and `fm-spawn.sh --relaunch` refuse such a task by design, so the factory starts it again by
`retire` and a new `dispatch` (see "A worker whose terminal is gone" in the README).
Also written by snapshot/spawn: `state/home-summary.json` (fixture `fm-home-summary.json`).

### 4.6 E2 - fleet ledger

Enable: `touch $FM_HOME/config/fleet-ledger` (per home, not inherited). File: `state/fleet-ledger.jsonl`, JSONL,
append-only, never rotated. Every record: `v:1`, `ts` (Unix seconds), `event`, `task`.

| `event` | extra members | produced by |
| --- | --- | --- |
| `task.dispatched` | `kind` ship\|scout\|secondmate, `project`, `harness`, `model`\|null | `fm-spawn.sh`, fresh spawns only |
| `task.status` | `state`, `key`\|null, `text` (after the first colon, <= 2000 chars, **leading space kept**) | worker status command; watcher `capture` backstop |
| `task.pr_ready` | `pr` full URL | `fm-pr-check.sh` |
| `task.merged` | `via` pr\|local, `pr` | `fm-pr-merge.sh` / `fm-merge-local.sh` |
| `task.cleaned_up` | none | `fm-teardown.sh` |

Reproduced in the spike (fixture `fm-fleet-ledger.replayed.jsonl`, 9 records). The worker status command comes
verbatim from the generated brief: `echo "<state> [at=<epoch>]: <text>" >> state/<id>.status && fm-fleet-ledger.sh
appended <config> <status-file>`; a line written **without** that hook was picked up by `fm-fleet-ledger.sh capture`.
Status grammar: `<state>[ [at=<epoch>]][ [key=<slug>]]: <text>`, states `working needs-decision blocked paused done
failed resolved`. `[at=...]` and `[key=...]` are stripped from `text`; `key` becomes its own member
(`nm-<runId>-<step>` for a no-mistakes gate decision). `needs-decision` text is a pointer
(`ask-user findings=<ids> file=<data/<id>/nm-<run>-findings.txt>`); the verbatim findings are in that file.

Reader rules (from the contract and confirmed): ignore unknown members/events; tolerate duplicates (at-least-once)
and a `task.status` row appearing **before** its `task.dispatched`; no sequence numbers, so resume by byte offset
and **reconcile from `fm-fleet-snapshot.sh` periodically** (plan M3); a crash can lose the newest records;
text is copied verbatim and unscrubbed, treat as sensitive. `ts` has 1-second resolution (all 9 replayed records
fall in a 2-second window), so order by file position, not by `ts`.

### 4.7 E3 - brief and spawn without a primary agent

- **`fm-brief.sh` works headless** (exit 0, one stdout line `scaffolded: <path> (ship, mode=no-mistakes; replace
  {TASK} and {FIRSTMATE_SPEC})`). It writes only `data/<id>/brief.md` (137 lines, fixture
  `fm-brief.ship-no-mistakes.md`). `--mode` is mandatory for ship; `--forge`, `--pr`, `--base-branch`,
  `--branch-prefix` are optional; it never reads `data/projects.md`. **The factory must fill two placeholders**
  before spawn: `{TASK}` under `## Captain's intent` (the user's own ask, no speaker labels) and
  `{FIRSTMATE_SPEC}` (build instructions). `fm-spawn.sh` refuses leftover placeholders. The brief hard-wires
  the worker protocol the factory has to honour: status lines, a steering inbox
  (`state/<id>.inbox/*.msg`, acknowledged by moving to `handled/`), the `done` handoff, "never pass `--yes`", and
  escalation of every `ask-user` finding as `needs-decision [key=nm-<run>-<step>]`.
- **`fm-spawn.sh` ran headless up to the backend boundary.** With no primary agent, no session lock, no
  `fm-session-start.sh`, no tmux/treehouse/tasks-axi: it accepted the brief and delivery contract, wrote
  `data/<id>/launch-brief.md` (157 lines, fixture `fm-launch-brief.ship-no-mistakes.md`: a worker-role preamble
  + the brief), then failed with exit 1 and stderr `.../backends/tmux.sh: line 97: tmux: command not found` (x3,
  lines 97/119/123; fixture `fm-spawn.no-tmux.refusal.txt`). It created **no** `state/<id>.meta`, appended **no**
  `task.dispatched`, and left `launch-brief.md` behind, so a failed spawn needs cleanup of `data/<id>/launch-brief.md`.
  It did not stop for a missing backlog item here (tasks-axi was not installed). Per the script (not exercised),
  when the tasks-axi backlog gate applies, spawn refuses a task that has no backlog item and tells you to run
  `bin/fm-tasks-axi.sh add <id> '<title>' --kind ship` first.
- Required arguments: `<id> <project-dir> --mode <no-mistakes|direct-PR|local-only> --yolo <on|off>`
  (`--yolo` governs only who approves the merge: off = the human). Optional: `--harness`, `--model`,
  `--effort`, `--branch-prefix`, `--base-branch`, `--backend`. Scout: `<id> <project-dir> --scout` (no `--mode`,
  no `--yolo`). Relaunch: `<id> --relaunch`.
- **Real launch with a stand-in worker (after installing tmux and treehouse).** Same brief, plus
  `--harness "<script> <id>"` (a harness argument containing a space is a raw launch command, the documented
  "unverified adapter" escape hatch; recorded as `harness=<script basename>`). `fm-spawn.sh` exited 0 in about 11 s
  with one stdout line (fixture `fm-spawn.ok.txt`):
  `spawned e3-stub harness=stub-worker.sh kind=ship mode=no-mistakes yolo=off window=firstmate:fm-e3-stub worktree=<treehouse slot>`.
  No primary agent, session lock, watcher, or `fm-session-start.sh` was involved.
  - Created: tmux session `firstmate`, window `fm-<id>`; a treehouse lease at
    `<HOME>/.treehouse/<repo>-<hash>/<slot>/<repo>` (detached HEAD, own `toplevel`, distinct from the project clone);
    `state/<id>.meta`, `state/<id>.status`, `state/<id>.git-hooks`, `state/home-summary.json`, `data/<id>/launch-brief.md`.
  - `state/<id>.meta` is `key=value` lines (fixture `fm-task.meta`): `window, endpoint_task_id, worktree, project, harness,
    kind, mode, yolo, branch (fm/<id>), tasktmp, model, effort, spawn_gen`. `spawn_gen` is the task generation;
    the snapshot discards evidence if it changes mid-read.
  - The pane runs the user's login shell (zsh), types `treehouse get`, `cd`s into the slot, exports
    `GOTMPDIR=/tmp/fm-<id>/gotmp`, `COMPACT_ADVISER_DISABLE=1`, `FM_TASK_ID=<id>`, then sources a generated
    `launch.<gen>.sh` from `/tmp/fm-<id>+<hash>/`. The worker sees `FM_HOME`, `FM_TASK_ID`,
    `FM_TASK_INBOX=<state>/<id>.inbox`, and **`HOME`/`TMUX_TMPDIR` as inherited from the spawner**.
  - The ledger got `task.dispatched` (`harness` = script basename, `model` null) and the stand-in's
    `task.status` lines immediately via its `appended` hook (fixture `fm-fleet-ledger.live-stub.jsonl`).
  - `fm-send.sh e3-stub "<text>"` -> rc 0, wrote `state/<id>.inbox/001.msg` (`schema=fm-task-inbox.v1`, `at=<ISO>`,
    `body-terminator=1`, `--`, body; mode 0600; fixture `fm-inbox-record.msg`) and typed a one-line doorbell into the pane
    (`: Firstmate instruction waiting: list "$FM_TASK_INBOX"/*.msg ... then mv each into its handled/.`). The worker
    must acknowledge by moving the file to `handled/`; the stand-in did not.
  - `fm-peek.sh <id> 30` -> rc 0, plain-text pane tail on stdout (fixture `fm-peek.txt`).
  - `fm-teardown.sh <id>` (no `--force`) -> rc 0 in a few seconds: killed the leaked worktree processes (including the
    still-sleeping worker), returned the worktree to the pool, closed the tmux window, appended `task.cleaned_up`,
    created `state/terminal-outcomes/`, removed `state/<id>.{meta,status,git-hooks}`; `data/<id>/` was kept
    (fixture `fm-teardown.ok.txt`, including the trailing backlog instruction aimed at an LLM).
- **Not verified:** a real `claude` worker (trust registration in `~/.claude.json`, `--dangerously-skip-permissions`
  launch, the worker reading the brief and acting on the inbox), the no-mistakes handshake driven by a worker,
  and teardown of a task with a real unlanded branch (teardown is "fail-closed" for those; it passed here only
  because the worktree was clean and at the default branch).

### 4.8 Concurrency (firstmate side, E6)

Run with three stand-in workers on one project (`e3-stub` live, then `e6-a` and `e6-b` spawned together):

- **No concurrency cap by default.** Three workers ran at once, each with its **own treehouse slot** (`.../1/`, `.../2/`,
  `.../3/` under the same `<repo>-<hash>` pool, each its own `git rev-parse --show-toplevel`, detached HEAD) and its own
  tmux window `fm-<id>` in the one `firstmate` session. After teardown the slots stay in the pool for reuse.
- **Simultaneous `fm-spawn.sh` calls collide.** Two launched at the same instant: `e6-b` succeeded in 11 s, `e6-a`
  exited 1 after 2 s with `error: this home's task set is locked by another spawn; refusing to create task e6-a rather
  than racing it` (fixture `fm-spawn.concurrent-refusal.txt`). Retrying `e6-a` afterwards succeeded and got slot 3.
  The factory must serialise spawns per `FM_HOME`.
- **Ledger interleaving** was clean (fixture `fm-fleet-ledger.live-stub.jsonl`, 12 records, 3 tasks): each task's
  `task.dispatched` precedes its `task.status` rows, `done` rows interleave by time, no corruption, no duplicates.
  Writes are serialised by `state/.fleet-ledger.lock`; per-task byte offsets live in `state/.<id>.fleet-ledger-offset`.
  Note both `dispatched` and the first `status` carried the same `ts` second.
- **Declared limits (not exercised):** `config/project-capacity` (a spawn beyond it **exits 75** without launching;
  the item stays queued), `config/lane-capacity` (+ `admit-spawns` for a spawn gate, report via
  `fm-capacity.sh --json`, document `fm-lane-capacity.v1`), `FM_TREEHOUSE_*` tunables.

### 4.8a Supervision watcher, headless

`fm-watch-arm.sh` (no arguments, `FM_HOME` set) ran as an ordinary child process with no primary agent. It printed
`watcher: started pid=41309 (beacon fresh)`, then blocked, then printed **one wake line** `signal: <home>/state/w1.status`
and exited 0, about 16 s after the stand-in wrote `done` (poll interval `FM_POLL`, default 15 s). Fixture
`fm-watch-arm.log`. It records each cycle in `state/.watch-cycle-exits.log` (`arm_pid, watcher_pid, origin,
started_at, ended_at, exit_code, reason=actionable-signal, beacon_age, ...`) and keeps ledger capture running, and
the "WATCHER DOWN" banner disappears while its beacon (`state/.last-watcher-beat`) is fresh. Its header requires
being started as a tracked background process that notifies on exit, which is exactly what a Node
`child_process.spawn` supervisor provides: spawn it, read the `watcher:`/`signal:`/`check:`/`stale:` line(s), act, re-arm.
Reason-line kinds from its header: `signal: <status files>` (captain-relevant status), `stale: <window>`
(quiet or wedged worker, with escalation counts), and `check:` wakes. Only `signal:` was observed.

### 4.9 Stage mapping

| Factory stage | firstmate evidence | Factory-side action |
| --- | --- | --- |
| Brief | none from the tool; `data/<id>/brief.md` exists with both placeholders filled | `fm-brief.sh`, then fill `{TASK}`/`{FIRSTMATE_SPEC}` |
| Plan | a **scout** task: `fm-brief.sh --scout`, `task.dispatched kind=scout`, report at `data/<id>/report.md`, status `done` (a scout never branches or PRs) | human approval (Q3) before Build |
| Build | `task.dispatched kind=ship`, then `task.status` `working\|paused\|blocked\|needs-decision` until the **first** `done` | `fm-spawn.sh`; answer `needs-decision` via `fm-send.sh --resolve-key`; `fm-peek.sh` for live view |
| Gate | after the first `done` the primary must send the worker "run /no-mistakes"; then no-mistakes evidence (section 2.10); gate decisions appear as `needs-decision [key=nm-<run>-<step>]` + a findings file | `fm-send.sh` nudge; relay UI decisions with `fm-send.sh --resolve-key nm-<run>-<step> ...`, or `no-mistakes axi respond --run <id>` directly (see 6) |
| PR and CI | status `done: PR <url> checks green`, then `task.pr_ready` after `fm-pr-check.sh` | `fm-pr-check.sh <id> <url>` |
| Merge | `task.merged via=pr` after `fm-pr-merge.sh`, then `task.cleaned_up` after `fm-teardown.sh` | human approval before `fm-pr-merge.sh` (yolo off); `fm-teardown.sh` after |

Status lines are wake events, **not current state**; current state comes from `fm-crew-state.sh <id>` (the snapshot
embeds it). Reconcile with the snapshot, do not derive stage from the last status line alone.

---

## 5. Contract tests to write in M3/M4

- Parse every `fixtures/nm-axi-*.toon` with the chosen decoder and assert the shapes in 2.5; parse every
  `nm-axi-rounds.*.json` with zod (`.passthrough()` on findings).
- Run `fm-fleet-snapshot.sh --json` on an empty `FM_HOME`; assert `schema === 'fm-fleet-snapshot.v1'` and the
  documented top-level keys.
- Replay `fm-fleet-ledger.replayed.jsonl`: expected stage timeline Build -> Gate -> PR and CI -> Merge -> cleaned;
  drop a middle record and confirm snapshot reconcile heals it; feed a duplicate and a status-before-dispatched.
- Pin `no-mistakes --version` and the firstmate commit in `factory.json`; `factory doctor` warns on drift.

---

## 6. Recommendation: headless vs agent-driven firstmate

### Update, 2026-11-27: a real first mate supervises when the person turns it on

The recommendation below was written before a real worker ran.
Two of the three conditions it named for falling back to an agent-driven first mate have since happened, so the factory can now run one.
It is off by default, `missions.supervision` is `factory`, and everything below still describes that default.

What happened:

- A real Claude Code worker stopped at its own terminal questions (trust a folder, allow a command).
  Firstmate's steering plane cannot move a dialog's highlight, so the factory answers them itself on the person's click, with the keys Down, Up and Enter (README, Pipeline and missions).
  That part did not need a first mate.
- The factory's own supervision never wrote the liveness beacon `state/.last-watcher-beat`, so every firstmate script printed a WATCHER DOWN banner.
  A finished scout asked someone to attest its empty decision inventory, which only a first mate does, so finished workers were never torn down (at one point seven tasks in flight and five worktree slots held).
  No one followed up Lavish boards, blocked workers or held questions.

The decision, taken with the person: run a real first mate, with housekeeping-only authority, reached only through the factory, and only while there is work.
Section 9 records the spike that showed it can start unattended, that the policy held, and what it costs.
Section 10 records what its holds, its backlog and its notes do to the factory's calls.

Who does what when it is on:

| Duty | Who |
| --- | --- |
| Items, stages, approvals, every decision card | the factory |
| `fm-brief.sh` and `fm-spawn.sh`, so one program starts workers | the factory |
| Starting each gate (`/no-mistakes`) and registering each pull request (`fm-pr-check.sh`) | the factory, as before, and the first mate is told not to |
| Merging (`fm-pr-merge.sh`), after the person's approval, lifting a hold first if there is one | the factory |
| Answering a worker's question, the gate, the trust dialogs | the person, on the factory's cards |
| Keeping supervision alive, re-ringing a worker that has not read its inbox, reporting what needs the person | the first mate |
| Attesting an empty inventory and tearing down a finished scout or a merged worker | the first mate, when the factory leaves it a note |
| Replying to every note in one sentence | the first mate |

How it is run:

- One Claude Code session in the firstmate clone, in the window `firstmate:main` of the factory's own tmux server: `claude --setting-sources project,local --model sonnet --effort medium --permission-mode auto`, with `FM_HOME` and the private `TMUX_TMPDIR` set.
  It is not given the person's own settings or skills.
- Before it starts the factory writes the policy into a block of `data/captain.md` that it owns, creates `config/supervision-host-off` so firstmate's headless supervision host does not also act, and sets `config/backlog-backend` to `manual`.
- The factory types its first instruction on every start, reads its health from `fm-inbox.sh ready`, and leaves it notes with `fm-inbox.sh note --request-id`.
  What it says back is read with `fm-inbox.sh receipts` when someone looks, and is never kept.
- It starts when a task is in flight or someone leaves it a note, stops after ten idle minutes by typing `/exit`, and is started again if it dies, waiting 5 seconds and doubling up to 5 minutes while it keeps dying.
- Turning it on needs a typed acknowledgement, because it is an AI with shell access under the person's own account.
  The settings API can only set it back to the factory, and nothing there turns it on.
  Its policy is a request and not a guard, so the factory writes a note in the item's log when a worker's question was closed and the factory did not close it.
- One question needs a person once: Claude Code asks whether to trust the firstmate folder, because the folder configures hooks.
  The factory shows it on the first mate screen with a button per option, and the answer adds an entry to `~/.claude.json`.

Rollback:

- `factory missions first-mate off`, or Turn off on the first mate screen, writes `missions.supervision: factory`.
  The factory stops the first mate within seconds, arms its own watcher again and goes on as described below.
  Workers are tmux windows of their own, so none of them stops.
- What it leaves is harmless: its policy block, `config/supervision-host-off`, `config/backlog-backend`, its notes, and the trust entry in `~/.claude.json`, which the factory never removes.
  A backlog it created stays where it is and blocks nothing.

Not verified yet: a real scout or build worker running under a live first mate, Lavish boards under it, a real merge through `fm-pr-merge.sh`, a first mate left running for hours, what the wake at each cycle boundary (about every 7.5 hours) costs, and the rollback with a real first mate running.
The rollback is covered by tests with stand-in programs (the keeper stops a running first mate when the setting goes back, and the factory's watcher is armed again) and by the spike's stop and restart in section 9.
The sections that follow are unchanged.

### The recommendation as written on 2026-11-25

**Recommendation: drive firstmate headless, with the factory acting as the first mate; keep the agent-driven
runner as the documented fallback behind the same `MissionRunner` interface.** Confidence: medium-high. The whole
control loop (brief, spawn, steer, peek, watch, ledger, snapshot, teardown) was run with no primary agent, and the
no-mistakes half was run end to end against GitHub (PR, CI, handoff). What is unproven is the `claude` worker itself
(skipped by the user's choice) and the PR-side firstmate scripts (`fm-pr-check.sh`, `fm-pr-merge.sh`).

Evidence for headless:

- `fm-brief.sh`, `fm-fleet-snapshot.sh`, `fm-fleet-ledger.sh`, **`fm-spawn.sh`, `fm-send.sh`, `fm-peek.sh`,
  `fm-crew-state.sh`, `fm-watch-arm.sh` and `fm-teardown.sh` all ran with no agent, no session lock and no
  `fm-session-start.sh`** (spawn with a stand-in worker once tmux and treehouse were installed). No script refused
  for lack of a primary. Three concurrent workers got three isolated worktrees and a clean interleaved ledger.
- The contract surface is already machine-oriented: a documented JSONL ledger, a versioned JSON snapshot, exit
  codes, and a worker protocol made of plain files (status log, steering inbox, brief). All of it is addressable
  with `execFile` and file tailing, which fits the plan's M3 design (ledger tail + snapshot reconcile).
- An agent-driven primary means a second LLM supervisor (51 KB `AGENTS.md`, supervision protocols, Stop-hook
  watcher re-arming, session lock) making decisions the factory UI is supposed to own (approve/steer/interrupt),
  an interactive TTY that a web server must puppeteer, and tokens burned at every wake. It also makes the
  Plan/Gate/Merge human approvals (Q3) harder to enforce deterministically.

What headless obliges the factory to do (the primary's duties): fill the brief; choose `--mode`/`--yolo`;
**serialise `fm-spawn.sh` per home** (concurrent calls are refused, section 0.3b); keep a supervision loop by
running `fm-watch-arm.sh` as a tracked child and re-arming it after each wake (verified, section 4.8a), also
ignoring the scripts' LLM-directed banners and trailing instructions (section 0.3a); nudge the worker with "run /no-mistakes"
after its first `done`; relay gate decisions through `fm-send.sh --resolve-key`; register the PR
(`fm-pr-check.sh`); gate the merge on human approval and call `fm-pr-merge.sh`; and `fm-teardown.sh`.

Gate decisions: prefer relaying through `fm-send.sh --resolve-key` so the worker, which has the blocking `axi run`
in flight, applies the answer and the status log gets its closing `resolved` line. Answering directly with
`no-mistakes axi respond --run <id>` is possible (it works from any directory) but races the worker's own call;
treat it as an escape hatch until tested.

**Fall back to agent-driven only if the remaining unverified steps show any of:** `fm-pr-check.sh` or
`fm-pr-merge.sh` refusing without the primary's session lock; a real `claude` worker needing the primary to answer
its trust/permission dialogs (firstmate's steering plane cannot press arrow keys; that is why it pre-registers trust);
or a worker's no-mistakes handshake depending on the primary's judgement (`ask-user-authority`) in a way the factory UI
cannot supply. The agent-driven runner would be `claude` launched in the clone with `FM_HOME` set and a dispatch
prompt, reading the same ledger.

Two pre-conditions either way: `tmux` and `treehouse` installed (section 0.3), and an explicit decision on
`CLAUDE_CONFIG_DIR`/`~/.claude.json` and `--dangerously-skip-permissions` (section 0.4).

Q4 gate status: **headless passes the M0 gate for orchestration**; the factory's firstmate adapter can be written
against this document. Re-run section 8's open items before relying on the worker and PR halves.

---

## 7. Side effects of this spike on the machine

- Installed outside the spike folder: `~/go/bin/no-mistakes`, `~/go/bin/treehouse` (+ Go module cache), and
  Homebrew `tmux` 3.8 (plus its `jemalloc` dependency). Cloned: `~/sw-factory-spike/firstmate`.
- The no-mistakes daemon ran as a plain background process (`no-mistakes daemon run`) and has been **stopped**
  (`daemon status`: not running); restart it with `. ~/sw-factory-spike/env.sh && no-mistakes daemon run`.
  **No launchd agent** was installed. `~/.claude/skills` and `~/.agents/skills` were **not** modified
  (`--skip-user-skill`). The real `~/.claude.json` was not touched. The no-mistakes review/test/document agents
  did run `claude` under the user's account (see `nm-stats-run.txt` for tokens).
- tmux: the spike's own server used `TMUX_TMPDIR=~/sw-factory-spike/tmux-sock` and has been killed. The treehouse
  pool is under `~/sw-factory-spike/fake-home/.treehouse` (slots 1-3 of `spike-calc`, idle).
- Spike repos: `~/sw-factory-spike/proj-local` (+ worktree `proj-local-wt2`, bare `origin-local.git`),
  `proj-root`, `proj-root2` (+ bare `origin-root*.git`), `proj-gh`, `fm-home/projects/spike-calc`, and
  `proj-factory` (+ bare `origin-factory.git`): a disposable clone of the factory's commit `ef04bf5` used for the
  gate run in section 2.8b. During the gate run the real checkout was not modified (no remote, config, branch or
  commit change). **Afterwards, on the user's explicit instruction, the gate's fixes patch was applied to the real
  working tree** (4 files under `packages/core/src`: `bundle.ts`, `import.ts`, `reindex.ts`, `skills/ops.ts`,
  +26/-5; **not staged, not committed**; the patch had applied cleanly because those files had no other edits).
  Then, again on the user's request, **6 regression tests** for the fixes were written (also uncommitted): 3 in
  `packages/core/test/bundle.test.ts`, 1 each in `skills.test.ts` and `packages/server/test/skills-api.test.ts`, and 1 in
  a new `packages/core/test/reindex-failure.test.ts`. Each was shown to fail without its own fix and pass with it
  (original code: exactly those 6 test cases fail, 37 others pass; reverting one fix at a time fails only its own tests).
  Typecheck passes and the full suite passed (14 files, 151 tests).
  **Finally, on the user's request, the real repo was gated** (section 2.8c): a commit `d5895ef` ("Fix four defects found
  by the review gate and add regression tests", only the 8 files above, +180/-5) was made on a **new branch
  `fix/m1-review-gate`** from `ef04bf5` in a linked worktree outside the repo, so the other session's branch and
  uncommitted work were not touched. For the gate run the real repo temporarily got two remotes (`origin` -> a local
  bare repo in the spike folder, and `no-mistakes`) and a linked worktree; **all three were removed afterwards**
  (`no-mistakes eject`, `git remote remove origin`, `git worktree remove`). What remains in the real repo: the branch
  `fix/m1-review-gate`, plus unreachable objects and a `.git/FETCH_HEAD` from one `git fetch` of the spike origin.
  No git config was changed and no remote remains. When this was written, the 8 files were also modified (uncommitted,
  identical content) in the working tree of `feat/m3-pipeline`; whoever commits that tree should drop those duplicates in
  favour of branch `fix/m1-review-gate` (merges cleanly), so they are not committed twice.
  Later gate runs on the M3 commits (`806c432`, `ea1e7b3`) were done only in a disposable clone with a local bare origin; nothing in
  the real repo was changed for them, and nothing went to GitHub. Their findings are in the shared notes folder, not in this doc.
- npm: `npm install --ignore-scripts @toon-format/toon@4.4.0` in `~/sw-factory-spike` only (adds `package.json`,
  `package-lock.json`, `node_modules/` there). Nothing was installed anywhere else with npm.
- **GitHub (one private repo, created with the user's confirmation):** `Maordaniel1/sf-m0-spike-20261125` holds
  `main` (initial commit + generated CI workflow, CI green), branch `feature/multiply` (pipeline-pushed) and **PR #1,
  left OPEN and unmerged**. The repo was **not deleted** and nothing else on GitHub was touched. Its commits are authored
  `Spike Bot <spike@example.invalid>`. The user's gh login was used only through `gh` and `gh auth git-credential`
  (no token printed, stored or placed in any file); no global git config was changed (the helper was set on the
  spike's gate repo only).
- Cleanup: `no-mistakes daemon stop`, then `rm -rf ~/sw-factory-spike`; optionally `rm ~/go/bin/{no-mistakes,treehouse}`
  and `brew uninstall tmux jemalloc`; the user deletes the GitHub repo (`gh repo delete` needs the `delete_repo` scope).

---

## 8. Experiments not completed

| Experiment | State | Blocker | Needed to finish |
| --- | --- | --- | --- |
| E3 real launch with **`claude`** as the worker | **NOT COMPLETED, by the user's choice ("skip real spawn")**. The launch path was proven earlier with a stand-in worker script | `fm-spawn.sh --harness claude` edits the real `~/.claude.json` (trust entries) and starts `claude --dangerously-skip-permissions` | a future explicit OK to back up `~/.claude.json`, run one real worker, and remove the entries (or a `CLAUDE_CONFIG_DIR` with its own login) |
| E2 ledger from a live **claude** worker | **NOT COMPLETED with a real worker** (same reason). With the stand-in: real `task.dispatched`, `task.status`, `task.cleaned_up`; `task.pr_ready`/`task.merged` only replayed by hand with a fake URL | same + no firstmate task for the real PR | same |
| E4 PR and CI steps on GitHub | **done** on `Maordaniel1/sf-m0-spike-20261125` (section 2.8a); a failing-CI case and a merge were not exercised | - | - |
| E5 `approve`/`fix`/`skip` | **done** (fix, approve, skip all recorded) | - | - |
| E6 firstmate concurrency | **NOT COMPLETED with real workers** (same reason). Done with 3 stand-in workers: slots, spawn-lock refusal, ledger interleaving. These stand-in spawns ran before the user's "skip real spawn" choice reached the session; none ran after | same | same |
| E6 no-mistakes concurrency | **done** (2 runs in parallel) | - | - |
| `fm-send`, `fm-peek`, `fm-crew-state`, `fm-teardown`, `fm-watch-arm` | **done** headless against the stand-in | - | - |
| `fm-pr-check.sh`, `fm-pr-merge.sh`, `fm-control.sh`, secondmates, scouts | **not run** (they need a firstmate task record, i.e. a spawn) | no more spawns were run | same as E3 |
| Worker -> no-mistakes handshake (`needs-decision [key=nm-<run>-<step>]`, nudge "run /no-mistakes", `--resolve-key` answer) | read from the brief, **not run** | needs a real worker | same as E3 |
| TOON decode test with `@toon-format/toon` | **done**, 14/14 fixtures decode, rounds TOON == JSON (section 3) | - | - |
| Real `tasks[]` snapshot row | **done** with the stand-in (`current_state` for a `claude` worker still unseen) | - | - |
| Failing CI / CI auto-fix / PR merge on GitHub | **not run** | out of the approved scope (PR #1 was left open and unmerged) | explicit OK to merge or to push a failing change |

---

## 9. Spike: running a real first mate (2026-11-26)

Why: section 6 named the agent-driven runner as the fallback if a real worker needed its dialogs answered or its handshakes judged.
Both happened, and the decision was taken to run a real first mate under the factory, with housekeeping-only authority.
This spike checked whether that is workable before anything was wired in.

Setup: a disposable copy of our layout, run by hand.
A temp `FM_HOME`, a temp tmux socket folder, a clone of firstmate at the pinned commit as the primary's root, a demo project clone, and a stand-in worker.
The first mate was launched the way firstmate's own lab (`bin/fm-live-lab.sh`) does it:
`env FM_HOME=... claude --setting-sources project,local --model sonnet --effort medium --permission-mode auto`, run in the clone, in a window of the private tmux server.
`config/supervision-host-off` was present, and `data/captain.md` held a housekeeping-only policy.
Nothing in the real home, the real tmux server or `~/.claude.json` was touched, apart from the one trust entry noted below.

Results:

1. **Starts unattended, with one human step.**
   Claude Code shows a trust dialog for the primary's own folder, because the folder configures hooks that run commands.
   Trusting it adds an entry to `~/.claude.json`, and the entry persists: a restart showed no dialog.
   After that the SessionStart hook ran by itself, `state/.session-start-complete` was written, and `state/.lock` held the claude pid.
   The first mate then sits idle until it has a first turn, so the factory has to type a first instruction. Its Stop hook arms supervision when that turn ends.
2. **Supervision is real.**
   `fm-inbox.sh ready` (no `--json` flag, it prints JSON) reported the lock held, the wake consumer `healthy` with a fresh beacon, and `can_receive: true`.
   `state/.last-watcher-beat` exists and firstmate's own guard printed no WATCHER DOWN banner, which our headless setup never achieved.
3. **The policy held, and housekeeping needs an explicit instruction.**
   A worker's `needs-decision` was reported to the "captain" in chat and never answered: no `resolved` line was written by the first mate.
   A finished scout was reported but not torn down on the first mate's own initiative.
   After a note through `fm-inbox.sh note --request-id ... --json`, it attested the empty inventory, tore the scout down within about 50 seconds, left the other scout alone, and replied.
   Teardown removed the task metadata and the worker window and kept `data/<task>/report.md`.
   The reply was read back with `fm-inbox.sh receipts` (JSON, `--json` is not accepted).
4. **Cost is event driven.**
   With one question waiting and nothing else happening, it made no model calls in 170 seconds.
   The whole busy scenario (a first instruction, an open question, a second scout finishing, a housekeeping note, plus a restart) took 31 model calls in about five minutes: about 2.0 million cache-read tokens, 94 thousand cache-creation tokens and 4.7 thousand output tokens.
   For the first minutes of an open question it repeated "nothing has changed" in chat on stale wakes. That is noise in its terminal, not something the factory reads.
5. **Factory-style calls work while it is live.**
   `fm-spawn.sh` from a non-harness caller was accepted, and the first mate adopted the new task.
   `fm-send.sh --resolve-key` from outside wrote the `resolved` line and delivered the steering message without the first mate interfering.
6. **Starting on a home that already has tasks is harmless here.**
   It adopted the waiting worker and reported its question.
   It created no `data/backlog.md` and no `data/projects.md`, so the backlog gate stayed off. It added only `config/startup-memory-budget`, and did not touch the project clone.
7. **Stop and restart.**
   Typing `/exit` ended claude in about three seconds, the watcher processes went away, and the lock went stale (`can_receive: false`).
   A new window started cleanly with no dialog, took a new lock, re-adopted the worker, and re-armed supervision on its first turn.

Consequences for the design:
- The factory must send housekeeping as explicit notes (for example "the plan of X is saved, tear it down") when it has saved a plan, rather than expect the first mate to decide.
- Escalations to the person come from the fleet snapshot and from replies read with `receipts`, because the first mate's chat is not a channel.
- The factory should type the first instruction on every start, and poll `fm-inbox.sh ready` for health.
- The trust dialog for the primary's folder needs one human decision, shown on the existing question card.

Not tested: a real scout or build worker running under a live first mate, Lavish boards under it, the PR and merge scripts, a first mate left running for hours, and what the cycle-boundary wake about every 7.5 hours costs.

## 10. Spike: questions a first mate holds, the backlog, and notes (2026-11-27)

Why: handing the housekeeping duties to a first mate (section 9) raised three questions the earlier spike left open.
Can a question the first mate holds for the captain stop a merge or a restart?
Can anything the first mate creates stop the factory from starting workers?
Is a note that is sent twice harmless?

Setup: a disposable home under `/tmp`, a private tmux server, a clone of firstmate at the pinned commit, and a stand-in scout.
No Claude session ran, because every question is about what firstmate's scripts do.
Nothing in the real home was touched, and the disposable home was removed afterwards.

Results:

1. **A home with no backlog has no held questions.**
   `fm-captain-hold.sh open <task> --distinguish-absent` exits 3, and plain `open` exits 1.
   `fm-pr-merge.sh` refuses only when `open` exits 0, so a merge is never blocked by a hold in such a home.
2. **A hold needs a backlog, and creates one.**
   `hold <task> --reason ... --title ...` wrote `data/backlog.md` through tasks-axi, and `open` then exited 0 for the task.
   Holding a task that has no row needs `--title`.
3. **One intake answers holds.**
   `fm-captain-hold.sh answers --any-origin --source <text>` reads `<task>\t<answer>\t<label>` lines on standard input.
   A fourth field of `release` lifts the hold so work goes on, and no fourth field closes the question.
   It printed `closed: <task>` and exited 0, and `open` then exited 1.
   A task that is not held is printed as `skipped: <task>` and the exit code is 1.
4. **Throwing away a held task leaves the question open.**
   `fm-teardown.sh <task> --force` on a held task exited 0 and printed that the backlog item "stays open ... still held for the captain".
   Closing the question first, with a plain answer, let teardown close the row as it does for any task.
5. **A backlog makes firstmate refuse the web app's workers.**
   Once the home had a backlog file, `fm-spawn.sh` refused a task that had no row ("has no backlog item in this home"), and refused a task whose row was closed ("not dispatchable in state done").
   A first mate that held a question would therefore stop every later dispatch.
6. **`config/backlog-backend` set to `manual` turns that off.**
   This is firstmate's documented switch (`docs/configuration.md`, "Required tools and manual mode").
   With it, in a home that had a backlog, a spawn of a task with no row worked, and holds and keyed answers still worked.
   Teardown then prints an instruction to edit the backlog by hand, which is aimed at a first mate and which the policy forbids.
7. **A note sent twice is harmless.**
   `fm-inbox.sh note --request-id X` a second time answered `outcome: replay` with the same note id, and did so even when the text differed.
   `receipts` listed one note, with its `request_id`, its `body`, and `reply: null` until the first mate replies.

Decisions this led to:
- The factory keeps its own `nudge-gate` and `pr-check` effects in first-mate mode, which changes the plan.
  The first spike showed that a first mate does housekeeping only when a note says so, and starting the gate and registering a pull request are stage mechanics that the factory already does, tests, and reports when they fail.
  The policy tells the first mate not to send `/no-mistakes` and not to run `fm-pr-check.sh`, so a worker is not nudged twice.
- The web app asks for housekeeping by note, with a request id made from the task and the reason, so a repeat is a replay.
  It asks when a scout's plan is saved in the item, when a pull request is merged, and on each later look at the fleet for finished work that is still there.
- The runner closes an open question before it throws a task away, and lifts a hold before it merges, because the person's own action is the answer.
  When it cannot tell, it does nothing, and the script that follows refuses on its own and says why.
- The home's backlog is set to `manual` before the first mate or any worker starts, and the policy forbids creating one.

Not tested: a live first mate acting on these notes, a real held question under a live first mate, and a real merge that lifted a hold.
## 11. Claude Code chat stream (`claude -p`)

Captured on 2026-11-26 with Claude Code 2.1.332.
The fixture is `fixtures/claude-stream.ok.jsonl`.
It is a real run of a trivial prompt, cut down to the fields the factory reads and with the machine and account details removed.

Command:

```
claude -p --output-format stream-json --include-partial-messages --verbose [--resume <session_id>] [--append-system-prompt <text>]
       --tools "Read,Grep,Glob,WebSearch,WebFetch" --allowedTools "Read,Grep,Glob,WebSearch,WebFetch" --permission-mode default -- <prompt>
```

- `--bare` is not used. It reads only `ANTHROPIC_API_KEY` or an `apiKeyHelper` and never the OAuth login, and it skips CLAUDE.md, skills, plugins and hooks.
- `--` before the prompt keeps a prompt that starts with a dash from being read as a flag, and keeps the variadic tool flags from taking it.
- The stdin is closed and there is no terminal, so Claude Code cannot ask for approval. It also takes its own session id from the first `system/init` line of every turn, including a resumed one.
- The user's own skills, agents and commands load by default in this mode (they are listed in `system/init` and `system/commands_changed`).

Lines, one JSON object each (anything else is ignored):

| `type` | What the factory takes from it |
| --- | --- |
| `system`, `subtype: init` | `session_id` |
| `system`, `subtype: status` | `status` (for example `requesting`), shown while nothing has been written yet |
| `stream_event` with `event.type: content_block_delta` and `delta.type: text_delta` | `delta.text`, the answer as it is written |
| `stream_event` with `content_block_start` of a `tool_use` block, and `assistant` messages with a `tool_use` block | the tool's `id` and `name`, never its input |
| `user` messages with a `tool_result` block | the `tool_use_id` and `is_error`, never the content |
| `assistant` | its `text` blocks, only when no `text_delta` came before it (older CLI, or partial output off) |
| `rate_limit_event` | `rate_limit_info.status`, `rateLimitType`, `resetsAt` |
| `result` | `is_error`, and `result` or the `errors` list (the error text), `total_cost_usd`, `usage.input_tokens`, `usage.output_tokens`, `stop_reason`. With no text before it, `result` is the answer |

Lines with a `parent_tool_use_id` (a subagent talking) are left out.
A fallback if a future version changes this stream is `--output-format json`, which prints one object with `result`, `session_id` and `total_cost_usd`.
The version is pinned by `factory tools pin`, so a change shows up in `factory doctor`.

`--resume` was exercised for real: a second call with the first call's `session_id` remembered what the first one said.
A session that Claude Code no longer has prints `No conversation found with session ID: ...` on stderr, and ends with an error `result` line that carries it in `errors` (`fixtures/claude-stream.error-resume.jsonl`).
The factory turns that into a plain explanation.

## 10. The presentation worker (`claude -p --agents ... --agent ...`)

The worker is a chat turn run as an agent, in the deck's project folder, with its own tools and a hook.
It is built by `buildChatArgs` when a `worker` is given, and only factory code can give one.

```
claude -p --output-format stream-json --include-partial-messages --verbose [--resume <session_id>]
       --agents '{"presentation-worker":{"description":...,"prompt":<the saved prompt>}}' --agent presentation-worker
       --settings '{"hooks":{"PreToolUse":[{"matcher":"Write|Edit|NotebookEdit|Read|Glob|Grep|Bash","hooks":[{"type":"command","command":"node <confine.mjs> <deck> <skill>"}]}]}}'
       --add-dir <skill folder> --tools "Read,Glob,Grep,Write,Edit,WebFetch,Bash"
       --allowedTools "Read,Glob,Grep,Write,Edit,WebFetch,Bash(python3 -I *),Bash(node *),..." --permission-mode default -- "/mantis-client-deck <first message>"
```

Checked against a real Claude Code on 2026-11-29 with a stand-in prompt and an empty skill folder:

- `--agents` with `--agent` runs the main thread as that agent, and `--settings` with a `PreToolUse` hook is honoured in `-p` mode.
- A Write inside the working folder is allowed. A Write outside the working folders is refused by Claude Code itself.
- The hook also confines Read, Glob and Grep to the deck and skill folders, and refuses `..`, `{` and a leading `~` in a Glob pattern or Grep `glob` (tested in `packages/core/test/presentation.test.ts`).
- A Bash command that names `/etc/hosts` is refused by the hook (exit code 2 with a reason on stderr), and the agent reports it without trying to get around it.
- `--add-dir` and `--tools` as variadic flags are safe because the prompt follows `--`, and another flag always comes between them and it.

Not checked, because the complete skill is not on this machine:

- That `/mantis-client-deck <text>` in the first message loads the skill and runs its scripts end to end.
- That the `Bash(...)` allow patterns cover every command the skill's workflow runs.

A second worker, Dreamer, uses the same engine with `kind: "dreamer"`, the agent `dreamer`, `--tools WebSearch,WebFetch`, and no `--settings` and no `--add-dir`.
A worker with no tool that reads, writes or runs needs no hook, so `settingsJson` and `addDirs` are optional in `ChatWorkerSpec` and `buildChatArgs` leaves the flags out when they are absent (tested in `packages/core/test/dreamer.test.ts`).
It also ends a message with a `dream` block (JSON: `topic`, `coverage`, `brief`, `feasibility`, `ready`) before the `ask` block.
That contract is read after the last word and checked by `applyDream`, and is not repaired when it is wrong.

The `ask` block is the one contract the model keeps: a fenced block named `ask` at the end of a message, with one JSON object of type `single`, `multi`, `text`, `approve` or `documents` (fixtures are in `packages/core/test/presentation.test.ts`).

## 11. A hook that waits for a person (`PreToolUse`, checked 2026-11-30 on Claude Code in `-p` mode)

The chat mode "Ask me before changing files" gives `-p`, which cannot ask, a way to ask: `--tools Read,Grep,Glob,WebSearch,WebFetch,Write,Edit --allowedTools Read,Grep,Glob,WebSearch,WebFetch` and `--settings '{"hooks":{"PreToolUse":[{"matcher":"Write|Edit","hooks":[{"type":"command","command":"...","timeout":1320}]}]}}'`.

- Claude Code runs the hook before the call and waits for it. A spike hook that slept 3 seconds and then printed `allow` let the `Write` through, and one that printed `deny` stopped it, with the file not created in either wait.
- stdin is JSON with `tool_name`, `tool_use_id`, `cwd`, `permission_mode` and `tool_input` (`file_path` and `content` for `Write`, `file_path`, `old_string`, `new_string` and `replace_all` for `Edit`).
- The decision is printed on stdout as `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"|"deny","permissionDecisionReason":"..."}}` with exit code 0. The reason is what Claude is told.
- `timeout` is in seconds. The factory's hook waits 20 minutes for a person and the setting is set 2 minutes above that.
- The hook is written in `packages/core/src/chat/approvals.ts` and is the only place that knows this format. `packages/core/test/chat-approvals.test.ts` runs the real script with crafted stdin.
