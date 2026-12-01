# Fixtures (M0 spike)

Real output captured on 2026-11-25 from no-mistakes **v1.111.0** and firstmate commit **2f000eb4**
(macOS arm64, Node 26.10, Go 1.27.3, system bash 3.2.57). Contracts that use them are in
[`docs/adapter-contracts.md`](../docs/adapter-contracts.md).

## Redaction

- `/Users/<name>` is rewritten to `<HOME>`, the user's email/username to `<EMAIL>`/`<USER>`, the machine hostname to `<HOST>`, and the GitHub login/node id to `<GH_USER>`/`<GH_NODE_ID>`.
  Repo identity inside the spike commits was a neutral `Spike Bot <spike@example.invalid>`.
- No token, key or credential was ever printed or stored. A grep for `ghp_`, `sk-ant`, `AKIA`,
  private-key headers, `password`, `secret` and `token` over this folder is clean.
- no-mistakes finding text and firstmate status text are **verbatim model/worker output**. These
  fixtures come from a toy `calc.js` project, so they are safe to commit. Output captured from a real
  project must be treated as sensitive and must not be added here.

## Provenance

`real` = produced by the tool's own code path in this spike. `replayed` = the real producer script was
invoked by hand (not by a live worker). `derived` = trimmed or reformatted from a real capture.

| File | Provenance | What it shows |
| --- | --- | --- |
| `nm-doctor.txt` | real | `no-mistakes doctor` on a fresh `NM_HOME` |
| `nm-axi-run.gate-review.toon` (+ `.stderr.txt`) | real | `axi run` blocked at the first Review gate, 2 `ask-user` findings (stdout TOON, stderr progress lines) |
| `nm-axi-status.gate-review.toon` | real | `axi status` for the current branch while parked at that gate |
| `nm-axi-status-byrun.gate-review.toon` | real | `axi status --run <id>`: same run, inspection-only help text |
| `nm-axi-home.no-runs.toon` | real | bare `no-mistakes axi` home view in a freshly initialised repo |
| `nm-axi-errors.txt` | real | error shapes: unknown run (exit 1), respond on a non-parked run (exit 1), `rounds` without `--step` (exit 2, JSON) |
| `nm-axi-rounds.review.gate.json` / `.toon` | real | `axi rounds --step review --run <id> --json` (JSON contract v1) and the TOON form |
| `nm-axi-logs.review.gate.toon` | real | `axi logs --step review` at the gate |
| `nm-axi-respond.fix.gate-fix-review.toon` (+ `.stderr.txt`) | real | `respond --action fix --findings X --ignore Y` -> parked at a `fix_review` gate, `recorded:` echo |
| `nm-axi-respond.approve.next-gate.toon` (+ `.stderr.txt`) | real | `respond --action approve` -> run `completed`, `outcome: passed-with-skips` |
| `nm-axi-respond.skip.outcome.toon` | real | `respond --run <id> --action skip` on a Review gate with findings -> `outcome: failed` (exit 1) |
| `nm-axi-run.error-no-trusted-main.toon` | real | `axi run` failing before step 1: origin has no default branch (steps empty, `outcome: failed`, `branch_sync.next_action.code: recover_custody`) |
| `nm-axi-run.outcome-root-commit-rebased.toon` | real | root commit on a feature branch gated against an orphan `main` base: `passed-with-skips`, head differs from local head |
| `nm-axi-run.outcome-checks-passed.toon` | real (GitHub) | `axi run` on a real private repo: `run.pr` URL, `outcome: checks-passed`, `active_steps` while `ci` monitors |
| `nm-axi-status.checks-passed.toon`, `nm-axi-logs.pr.toon`, `nm-axi-logs.ci.toon`, `nm-axi-rounds.ci.json` | real (GitHub) | status/logs/rounds for the same run's `pr` and `ci` steps |
| `nm-axi-abort.cancelled.toon` | real | `axi abort` on a run parked at a `fix_review` gate: `aborted: true`, `run_status: cancelled`, `outcome: cancelled` |
| `nm-axi-handoff.toon` | real (GitHub) | `axi handoff`: `handed_off: true`, `status: handed_off`, `outcome: handed-off`, PR still open |
| `gh-pr-view.json`, `gh-pr-body.md`, `gh-run-list.json` | real (GitHub) | `gh pr view` / the pipeline-written PR body / the M5 `gh run list` command's JSON |
| `gh-run-list.with-titles.json` | real (GitHub) | `gh run list --json` with the run title added (`displayTitle`), from the same throwaway repo. This is the field list the Activity screen asks for |
| `gh-pr-list.json` | real (GitHub) | `gh pr list --state ... --json` with the fields the Changes screen asks for, one open, one merged and one closed pull request from a public repository. Names are redacted |
| `gh-pr-files.json` | real (GitHub) | `gh api repos/OWNER/NAME/pulls/N/files` for the merged pull request above, with the `patch` text |
| `toon-decode.result.txt` | real | output of decoding every `nm-axi-*.toon` with `@toon-format/toon` 4.4.0 (14/14 ok; rounds TOON deep-equals JSON) |
| `nm-axi-run.outcome-passed-clean.toon` | real | clean run, no findings, straight to `outcome: passed-with-skips` |
| `nm-axi-status.outcome-passed-with-skips.toon` | real | `axi status --run <id>` after completion |
| `nm-axi-status.other-branch-run.toon` | derived | the toy run above as `axi status --run <id>` prints it from inside a git repo on another branch: `current_branch:` and the run nested under `other_branch_run:`. The shape was confirmed on a live run on 2026-11-25. The capture itself is not kept, because it came from a real project |
| `nm-axi-rounds.review.final.json`, `nm-axi-rounds.test.final.json` | real | rounds after the fix: `selection_source` `user` / `user_declined`, `fix_summary` |
| `nm-axi-logs.test.toon` | real | `axi logs --step test` |
| `nm-runs.txt`, `nm-runs.concurrent.txt`, `nm-status.txt` | real | human-text `runs` / `status` (no machine format) |
| `nm-stats-run.txt` | real | `no-mistakes stats --run <id>`: per-invocation agent/model/tokens |
| `fm-fleet-snapshot.empty.json` | real | `fm-fleet-snapshot.sh --json` on an empty home (E1) |
| `fm-brief.ship-no-mistakes.md` | real | `fm-brief.sh` scaffold, placeholders still unfilled (E3) |
| `fm-launch-brief.ship-no-mistakes.md` | real | `data/<id>/launch-brief.md` written by `fm-spawn.sh` before it failed (E3) |
| `fm-spawn.no-tmux.refusal.txt` | real | exact stderr/exit of `fm-spawn.sh` with no tmux/treehouse (E3) |
| `fm-fleet-ledger.replayed.jsonl` | replayed | ledger after one task's lifecycle (E2). Status lines went through the worker's own command from the brief; `dispatched`/`pr_ready`/`merged`/`cleaned_up` were direct `fm-fleet-ledger.sh` calls with a **fake** PR URL (`example/throwaway`) |
| `fm-spawn.ok.txt` | real | stdout of a successful `fm-spawn.sh` (stand-in worker, tmux + treehouse installed) |
| `fm-spawn.concurrent-refusal.txt` | real | the loser of two simultaneous `fm-spawn.sh` calls on one home (exit 1, "task set is locked by another spawn") |
| `fm-spawn.project-lock-refusal.txt` | real | `fm-spawn.sh` for a scout while a live process holds the project's Treehouse lock, in a throwaway home (exit 1 after 2 s, nothing created). A teardown or spawn of the same origin causes the same refusal. The path is redacted to `<fm-home>` |
| `fm-task.meta` | real | `state/<id>.meta` (`key=value`) written by spawn |
| `fm-fleet-ledger.live-stub.jsonl` | real (stand-in worker) | 12 ledger records from three concurrent tasks: real `dispatched`, `status` via the worker hook, `cleaned_up` from teardown. **Worker was a stand-in script, not `claude`**; no `pr_ready`/`merged` |
| `fm-fleet-snapshot.one-task.json`, `fm-fleet-snapshot.three-tasks.json` | real (stand-in worker) | snapshots with live `tasks[]` rows |
| `claude-stream.ok.jsonl` | derived | `claude -p --output-format stream-json --include-partial-messages --verbose` for a trivial prompt (Claude Code 2.1.332, 2026-11-26), cut down to the fields the chat parser reads, with the machine, folder and account details removed |
| `claude-stream.error-resume.jsonl` | derived | the same command with `--resume` of a session that does not exist: an error `result` line whose reason is in `errors`. Cut down the same way |
| `fm-home-summary.json` | real | `state/home-summary.json` written during spawn |
| `fm-inbox-record.msg` | real | `state/<id>.inbox/001.msg` from `fm-send.sh` (`schema=fm-task-inbox.v1`) |
| `fm-peek.txt`, `fm-crew-state.txt` | real | `fm-peek.sh` pane tail (includes the WATCHER DOWN banner) and `fm-crew-state.sh` line |
| `fm-teardown.ok.txt` | real | stdout/stderr of `fm-teardown.sh` (note the trailing LLM-directed backlog instruction) |
| `claude-stream.read-only.jsonl` | real (trimmed) | `claude -p --output-format stream-json --verbose` for a read-only task: init, a `Read` tool call, its result, the answer and the final `result` line. Hook, MCP and rate-limit lines and the usage blocks are removed, and the folder is `/work` |
| `fm-watch-arm.log` | real | `fm-watch-arm.sh` headless: `watcher: started`, then `signal: <status file>`, exit 0 |
| `claude-p-skill-draft.json` | real | `claude -p --output-format json --json-schema ...` for the skill generator (claude 2.1.x, sonnet): the answer is a JSON string in `result` (session id redacted) |

## Not captured yet

`task.pr_ready` / `task.merged` from real `fm-pr-check.sh` / `fm-pr-merge.sh`, a failing-CI run, a merged PR, and
anything produced by a real `claude` worker (the live-spawn fixtures above used a stand-in script; the user chose to skip a real spawn).
See "Experiments not completed" in the contracts doc.
