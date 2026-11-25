# Software Factory

A local web app that manages agent skills, runs coding missions through [firstmate](https://github.com/kunchenguid/firstmate), and gates changes through [no-mistakes](https://github.com/kunchenguid/no-mistakes).
It also shows per-repo activity, keeps a library of design references, and keeps everything in one folder you can export to another machine.

**Status:** milestones M1 (skeleton, export/import, doctor, web shell), M2 (skills manager) and M3 (projects, pipeline, missions).
The no-mistakes gate view, activity and references are later milestones.
The adapters follow `docs/adapter-contracts.md`, which comes from the M0 spike and its real captured output in `fixtures/`.

## Quick start

Requires Node 22.13 or newer (it uses the built-in `node:sqlite`).

```bash
npm install
npm run build                      # builds the web UI into packages/web/dist
npm run factory -- init            # creates ~/.software-factory (or use --home DIR or $FACTORY_HOME)
npm run factory -- doctor          # checks git, gh, no-mistakes, claude, firstmate
npm run factory -- serve           # prints a URL ending in #token=...; open that exact URL
```

`serve` binds to `127.0.0.1` only.
The token after `#` authorises the browser.
It is stored in `FACTORY_HOME/.secret/token` (mode 0600) and is never exported.

## Skills

The factory keeps a canonical copy of every skill it manages under `FACTORY_HOME/skills`.
Global skills are copied into `~/.claude/skills` (or `$CLAUDE_CONFIG_DIR/skills`).
Project skills are copied into `<checkout>/.claude/skills` of a registered project.

```bash
npm run factory -- project add /path/to/repo      # register a repo (identified by its origin URL)
npm run factory -- skills list                    # everything in the global and project skill folders
npm run factory -- skills adopt lavish            # copy an existing skill into the factory
npm run factory -- skills install lavish          # copy a factory skill into a skill folder
```

Add `--project NAME` to work with a project's skills instead of the global ones.
The Skills screen in the web UI does the same, plus editing `SKILL.md` and showing diffs.

How the factory treats what it finds in a skill folder:

- Skills it installed are tracked by content hash, so an edit made outside the factory shows up as drift.
- Symlinks are left alone and shown as linked (for example skills that another tool links in from `~/.agents/skills`).
- Skills owned by other tools (such as `no-mistakes`) and app-managed folders (such as `synced`) are shown read-only.
- Overwriting anything the factory did not write itself always needs an explicit confirmation.

## Pipeline and missions

A work item moves through six stages: Brief, Plan, Build, Gate, PR and CI, Merge.
You approve entering Build (the plan) and entering Merge.
Which stages need approval is set in `config/stages.yaml`.

The factory runs coding missions by acting as the first mate of [firstmate](https://github.com/kunchenguid/firstmate).
It calls firstmate's helper scripts itself, with no primary agent, as the M0 spike verified.

```bash
npm run factory -- missions status                 # what is missing: firstmate, tmux, treehouse, jq, the agent
npm run factory -- missions setup                  # fetch firstmate at the commit the contract was verified against
npm run factory -- missions enable-real-workers --yes   # read the warning it prints first
npm run factory -- items list
```

Things to know:

- `missions setup` is a deliberate step, because firstmate is third-party code that the factory will run.
- Install `tmux`, `treehouse` and `jq` yourself (`missions status` prints the exact commands).
- Real workers are coding agents such as Claude Code that run unattended.
- Starting one edits trust entries in `~/.claude.json`, so the factory refuses to start any until you say yes.
- By default Claude Code keeps its permission prompts on.
- Set `permission_mode: skip-permissions` under `missions` in `config/settings.yaml` only if you want `--dangerously-skip-permissions`.
- Workers branch from a clone kept in `.local/fm-home/projects`, never from your own checkout.
- firstmate gets its own tmux server and its own home (`.local/fm-home`), which holds verbatim worker output and is never exported.
- Rejecting a stage stops the item until you reopen it.
  Reopen is in the item dialog and at `POST /api/items/:id/reopen`.
  Only the stage that was rejected can be reopened, and it then waits for a fresh approval.
- `missions setup` and the project clone step only remove folders they created themselves.
  A folder that was already there is left alone, and a non-empty folder that is not a git checkout is refused.
- An existing firstmate clone is used as it is.
  `missions setup` and `missions status` say when it is not at the commit the adapter was verified against.
- Each item is stored under `projects/<project>/items/<id>/` as `item.yaml`, an append-only `stages.jsonl`, `brief.md` and `plan.md`.
- The stage log only holds facts the factory wrote, never a worker's own words.
- The `harness` setting can be a raw launch command (it contains a space), which is how stand-in workers are used for testing.
  The worker finds its task id in `$FM_TASK_ID`.

## Moving to another machine

```bash
npm run factory -- export --out factory.tar.gz                          # on the old machine
npm run factory -- import factory.tar.gz --home ~/.software-factory     # on the new one (target must be empty)
npm run factory -- doctor
```

- The bundle has a `manifest.json` with a sha256 per file.
- Import verifies everything before it writes anything.
- Export runs a secret scan first and refuses if it finds a token or key (`--allow-secrets` overrides).
- Never exported: `.cache/`, `.secret/`, `.tools/` and `.local/` (index, API token, cloned tools, local checkout paths, skill install records, firstmate's home).
- Projects are identified by remote URL, and after an import the CLI lists which ones still need a local checkout.
- After an import every skill shows as not installed until you install it into the new machine's skill folders.

## Layout

```
packages/core     FactoryHome (the folder layout), schemas, skills, pipeline, firstmate adapter, export/import, secret scan, SQLite index, doctor
packages/server   Hono API on 127.0.0.1: bearer token, Host/Origin guard, SSE, static UI
packages/web      React + Vite + Tailwind/DaisyUI
packages/cli      the `factory` command
```

Files in `FACTORY_HOME` are the source of truth.
The SQLite index in `.cache/` is rebuilt with `factory reindex`.

## Development

```bash
npm test             # vitest: core, server, cli, web
npm run typecheck    # tsc for the node packages and the web package
```

Conventions: TypeScript `strict`, zod at every boundary, `execFile` with argument arrays (never shell strings), atomic writes.
The factory ledger never stores verbatim firstmate status text.
