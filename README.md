# Software Factory

A local web app that manages agent skills, runs coding missions through [firstmate](https://github.com/kunchenguid/firstmate), and gates changes through [no-mistakes](https://github.com/kunchenguid/no-mistakes).
It also shows per-repo activity, keeps a library of design references, and keeps everything in one folder you can export to another machine.

**Status:** milestones M1 (skeleton, export/import, doctor, web shell), M2 (skills manager), M3 (projects, pipeline, missions), M4 (the no-mistakes gate view), M5 (the Claude account), M6 (activity), M7 (references) and M8 (export and settings, hardening, packaging).
The adapters follow `docs/adapter-contracts.md`, which comes from the M0 spike and its real captured output in `fixtures/`.

## Quick start

Requires Node 22.13 or newer (it uses the built-in `node:sqlite`).

```bash
npm install
npm run build                      # builds the web UI into packages/web/dist
npm run factory -- init            # creates ~/.software-factory (or use --home DIR or $FACTORY_HOME)
npm run factory -- doctor          # checks git, gh, no-mistakes, claude, firstmate
npm run factory -- serve           # prints a URL ending in #token=... so open that exact URL
npm run factory -- open            # in another terminal: opens the running factory in your browser, already signed in
```

### Redeploy after a merge

When you run the factory from a checkout and a change has been merged, **Settings > Redeploy** brings the running server up to date.
It pulls the latest code from origin (fast-forward only, and switch it off with "Pull the latest from origin first"), runs `npm ci` only if `node_modules` is behind `package-lock.json`, builds the web UI, and restarts the server.
A checkout with uncommitted changes, with no upstream or that has diverged from it is refused before anything changes.
A step that fails stops the job and leaves the running server alone, with the output of the failed step on screen.
A restart ends running presentation workers and chat or Dreamer answers that are still being written, and the dialog says so before the click.
Pressing the button is your approval to run the code in the checkout, so it takes no path or command from the page.

The restarted server runs in the background, detached from the terminal that started the first one.
Its log is in `FACTORY_HOME/.local/logs/serve-<time>.log`, and its pid in `FACTORY_HOME/.local/serve.pid`.
Stop it with `npm run factory -- stop`.
The package installed with npx has no checkout, so the card says it is not available there.

`serve` binds to `127.0.0.1` only.
The token after `#` authorises the browser.
It is stored in `FACTORY_HOME/.secret/token` (mode 0600) and is never exported.

- The page keeps the token in the browser after the first visit, so the plain address works afterwards, in any tab and after a restart.
- `factory open` finds the port, checks that it is this home's factory that answers, and opens the address with the token for you.
  `factory open --print` prints the address instead.
- If the server turns the token down, because it was changed or the address belongs to another factory, the page forgets it and says how to get a new one.
- To change the token, delete `FACTORY_HOME/.secret/token` and start the factory again.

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
The Skills screen in the web UI does the same, plus showing diffs, and the things below.

Reading and editing:

- `SKILL.md` and any other Markdown file can be read as it will look (Preview) or as text.
  The reader draws a tree of plain data, so nothing in a file can add markup or run a script.
  HTML in a file is shown as the text it is, a link is only followed if it is http, https or mailto, and a picture is shown as its description, because the page never fetches an address a file names.
- The Files tab lists every file of a skill.
  Click one to read it.
  In the factory's own copy a text file can be changed, a new file can be added (folders are made as needed), and a file can be deleted.
  A skill that only sits in a skill folder is shown read only, and is adopted first to be changed.
- Edits stay in the factory until you install them, and a skill with unsaved edits cannot be installed.
- File names are plain (letters, digits, dots, dashes and underscores, no hidden names, at most six folders deep), a file is at most 256 KiB of text, and a skill at most 500 files and 5 MiB.
  Text with a secret in it is refused, because a secret kept in the factory would stop every export.

Adding skills:

- New skill writes one from scratch: a name, when the agent should use it, and the instructions.
  It is made in the factory, for the tab you are on (global, or a project), and it is not installed until you install it.
- Add skills, from a folder, copies a skill folder on this machine into the factory.
  Its name comes from its `SKILL.md`, and the folder itself is never changed.
- Add skills, from GitHub, takes a public repository as `owner/name` or a github.com address, with a branch and folder if you give a `/tree/<branch>/<folder>` address.
  It looks for folders with a `SKILL.md`, lists them with what they say they are, and imports the ones you choose after you tick that they are instructions written by someone else.
  It uses a shallow `git clone` over https only, with no password prompt and no repository hook, into a temporary folder that is removed afterwards.
  Only github.com is accepted, nothing is installed or run, and a skill that already exists, has no valid `SKILL.md`, has a link inside it or has a secret in it is skipped with the reason.

How the factory treats what it finds in a skill folder:

- Skills it installed are tracked by content hash, so an edit made outside the factory shows up as drift.
- Symlinks are left alone and shown as linked (for example skills that another tool links in from `~/.agents/skills`).
- Skills owned by other tools (such as `no-mistakes`) and app-managed folders (such as `synced`) are shown read-only.
- Overwriting anything the factory did not write itself always needs an explicit confirmation.

## Pipeline and missions

A work item moves through six stages: Brief, Plan, Build, Gate, PR and CI, Merge.
You approve entering Build (the plan) and entering Merge.
Which stages need approval is set in `config/stages.yaml`.
In the item dialog the plan is shown as a picture by default: a count of files, steps, risks and checks, then the steps, the files touched grouped by module, the risks and open questions, and how to check it.
A Markdown tab shows the plan as it was written, and a plan that cannot be read into parts is shown only that way.

The factory runs coding missions by acting as the first mate of [firstmate](https://github.com/kunchenguid/firstmate).
It calls firstmate's helper scripts itself, with no primary agent, as the M0 spike verified.

```bash
npm run factory -- missions status                 # what is missing: firstmate, tmux, treehouse, jq, the agent
npm run factory -- missions setup                  # fetch firstmate at the commit the contract was verified against
npm run factory -- missions enable-real-workers --yes   # read the warning it prints first
npm run factory -- items list
```

Everything above can also be done from the UI.
The Projects page has an Add project button, which registers a git checkout the same way as `factory project add`.
The Pipeline page always shows its stages, even with no projects, and says what is missing.
When firstmate is not installed it has a Set up firstmate button.

Things to know:

- A worker that asks a question or reports it is blocked shows a "waiting for your answer" card in the item, with the question as plain text, quick replies (Yes, No, Continue) and a box for your own words.
  The answer is delivered to the worker's inbox, wrapped as the captain's answer, and closes the worker's decision key when it opened one.
  The question is worker text, so it is kept in memory only, clipped to 2 KB, and never written to events, exports or the live event stream.
  After a restart it is read again from the firstmate snapshot.
  The nav shows how many items wait for you, and the browser tab title carries the same count.
  A permission prompt inside the worker's own terminal is not covered by this: it still needs the terminal.
- `missions setup` is a deliberate step, because firstmate is third-party code that the factory will run.
  The button asks first, and shows where it downloads from, which commit and into which folder.
  It only downloads after you tick that you understand, and two clicks at once start one download.
- Adding a project needs the full path of the checkout, or one that starts with `~/`, and the checkout needs an `origin` remote.
  A password in a remote address is dropped, and the checkout itself is never edited.
  A repository with no remote cannot be added, because the factory tells repositories apart by their remote address and its last stages open a pull request there.
  The error says whether the repository has no remote at all or only remotes with other names, and gives the `git remote add` or `git remote rename` command to run.
- The Browse button next to the path finds the checkout by going through the folders of this machine, so nothing has to be typed.
  It opens at the path that is typed, or at your home folder, and marks the folders that are git checkouts with a Select button.
  Picking one only fills in the path, and nothing is registered until Add project is pressed.
  It lists folder names only: no file is opened and no file is shown.
  A folder that cannot be a project says why under the list, and a button that is only greyed out is never left unexplained.
  A folder that is not in any git repository says to run `git init`, make a first commit and add a remote.
  A folder inside a checkout says which checkout holds it and has a button to go there.
  Typing the path of a folder that is not a git repository gives the same words and commands as the error.
  Folders that start with a dot are left out until you tick Show hidden folders, and a list of more than 1000 folders is cut short and says so.
  On a Mac, Desktop, Documents, Downloads and the disks under `/Volumes` are listed but not looked into, because the system asks you for permission the first time anything does.
  Opening one of them is your choice, and then it is looked into as usual.
- The steps that turn a folder into a project can be done from the screen instead of a terminal.
  Each one says exactly what it will do, asks first, and runs `git` or `gh` with a list of arguments and never a shell.
  The commands have no input and no terminal, so one that wants to ask something, such as ssh asking for a passphrase, fails at once instead of waiting in the terminal the factory was started from.
  The gate readiness checks are run the same way.
  None of them forces anything, and the GitHub ones use the GitHub CLI's own sign-in.
  - Make it a git repository: for a folder that is not one.
    It lists the files that would go into the first commit, leaving out what `.gitignore` leaves out, and then runs `git init` on a branch called main, `git add -A` and one commit named First commit.
    It refuses a folder with something that looks like a secret in a file it would commit, a file over 50 MB, more than 20000 files, a git repository inside it (git would keep only an empty link to it), your home folder, a folder inside a checkout, a bare repository, and a machine where git has no name and email.
    The secret scan reads text files up to the size limit, including UTF-16, and says how many binary files it did not look into.
    A rule in git's settings that adds a name and email only inside certain folders, such as one for a work folder, is allowed for.
    If the commit fails it removes the `.git` it made.
  - Create a private GitHub repo: for a repository with no origin.
    It creates a private repository under your account or an organisation you belong to, and adds it as origin.
    It does not push, and a public repository cannot be chosen.
  - Push the default branch: for a project whose origin does not have its default branch yet.
    It sends that one branch from the project's checkout and sets its upstream.
    It refuses when origin already has the branch, or when origin is no longer the address the project was added with, and it never forces.
  - Set git name and email, and Set up GitHub sign-in: for a machine where git has neither.
    These change your global git settings in `~/.gitconfig`, which the dialog says.
  In the Add project dialog, pressing Add project on a folder that is not a repository, or has no origin, offers the step that is missing and carries on once it is done.
  On the Projects screen a failing readiness check has the matching button under it, and the list checks again afterwards.
  The same steps are `GET /api/git/init-preview`, `POST /api/git/init`, `GET /api/github/owners`, `POST /api/git/create-repo`, `POST /api/projects/<name>/git/push`, `GET` and `POST /api/git/identity` and `POST /api/git/credentials`.
  They need the token, and every one that changes something needs a plain `{"acknowledge": true}`.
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

## The review gate

Every item has a Gate tab that shows its [no-mistakes](https://github.com/kunchenguid/no-mistakes) run.
It lists the steps with their status, the findings the review made, the rounds so far, the end of the step's log and the outcome.
Everything the tool or a model wrote is shown as plain text.

```bash
npm run factory -- gate daemon status       # is the factory's no-mistakes daemon running
npm run factory -- gate daemon start
npm run factory -- gate daemon stop         # refuses while runs are active, --force ends them
```

How it works:

- Install no-mistakes yourself with `go install github.com/kunchenguid/no-mistakes/cmd/no-mistakes@latest`, and `missions status` tells you if it is missing.
- The factory gives no-mistakes its own home in `.local/nm-home` and runs its own daemon, so its runs stay apart from your own use of the tool.
  Workers inherit that home.
- The daemon is started before the first gated build and keeps running if the server restarts.
  The factory never lets the tool start a daemon itself, because on macOS that installs a launchd agent outside the factory's home.
- Before a gated build starts, the factory checks the clone it keeps in `.local/fm-home/projects`.
  Origin must be an absolute URL or path and already have the default branch, and git must have a committer name and email.
  A missing credential helper for an https origin is only a warning.
  The Projects screen shows the same checks.
- Then it runs `no-mistakes init --skip-user-skill` in that clone, and never in your own checkout.
- Each failing readiness check names the command that fixes it, shown as code on the Projects screen.
- The Projects screen has a Set up the gate button for a project whose gate is not ready or not set up yet, so none of this has to wait for the first build.
  It says what it will do and asks first.
  Then it does what a build would do, in the factory's own folders: it makes the clone, copies your git name and email into it when only your checkout has them, starts the factory's daemon and runs `no-mistakes init` in the clone.
  It never pushes, never edits your checkout and never changes your own git settings.
  A check that only you can fix, such as a missing origin or a branch that was never pushed, stays marked as failing, and the result says so.
  The same step is `POST /api/projects/<name>/gate/setup`, which needs the token and a plain `{"acknowledge": true}`.
- Workers run the gate through the `/no-mistakes` skill.
  `missions status` says whether it is in your skill folder, and `no-mistakes init` without `--skip-user-skill` installs it.
- The factory never reads or stores a git credential.
  For an https origin, git needs its own credential helper so the push step can sign in.

Deciding at a gate:

- When a worker holds a gate decision, the Gate tab asks for one choice per finding: fix it or decline it.
  Declining every finding is an approval.
- The factory sends the choice to the worker as an exact command to run, together with the decision key.
  It checks every finding id against the run first, and only plain slug ids can be put in a command.
  Anything else has to be answered in the terminal.
- It never answers a run itself, because that would race the worker that owns it.
- Skip is not offered, because on a review gate with findings it fails the whole run.
- When the review did not look at every file, "Review the remaining files" is the main action.
  Approving then needs you to say that you accept an incomplete review.
- The run id is kept in the item's `gate.json`, so the gate stays readable after the worker's checkout is gone.
  The run data itself lives in `.local` and is not exported.
- When a run ends and the worker pushes again, the tab follows the item to its newest run.

## The Claude account

The base case is Claude Code on your claude.ai subscription.
Every worker and every agent the gate runs uses it, and they use whatever your account holds, such as your global `CLAUDE.md` and skills.

```bash
npm run factory -- claude status                  # the sign-in, what the account holds, what the factory carries
npm run factory -- claude adopt claude-md         # copy a file from the account into the factory
npm run factory -- claude pull agent:reviewer     # take the account's edited file into the factory
npm run factory -- claude install agent:reviewer  # write a factory file into the account
npm run factory -- claude uninstall agent:reviewer
npm run factory -- claude plugins record          # write down which plugins are installed
```

The Claude account page does the same, with a diff for every file.

Reading and editing on that page:

- A file opens as it will look (Preview) or as text, the same reader as for skills, so nothing in a file can add markup or run a script.
- Adopt and edit copies a file from the account into the factory and opens it ready to edit.
  The account's own file is not changed until you install, and a file with unsaved edits cannot be installed or replaced.
- New file writes an agent, a slash command or, when there is none, a `CLAUDE.md` from scratch.
  An agent needs a description that says when Claude should use it, and the factory writes the name and description as the frontmatter Claude Code needs.
  A command's description is optional, and a `/` in its name puts it in a folder.
  It is made in the factory and is not installed until you install it.
  A name that is not plain, text with a secret in it, a file the factory or the account already has, and anything over 256 KiB are refused with the reason.

The sign-in:

- The factory asks `claude auth status` who Claude Code is signed in as.
  It never reads a credential file, and it never keeps your email or organisation.
- A worker is only started when Claude Code is signed in.
  A sign-in that is not the subscription is a warning, because it still works.
- These variables move runs off the subscription: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` and `CLAUDE_CODE_USE_FOUNDRY`.
  The factory removes them from the environment of workers and of the gate, and the page names the ones that are set and never their values.
  Set `FACTORY_KEEP_API_ENV=1` if you really do run the agents on an API key.

What it carries:

- The global `CLAUDE.md`, agents (`agents/NAME.md`) and slash commands (`commands/PATH.md`).
  The factory keeps its copies in `FACTORY_HOME/claude`, which is exported, so they can be installed on a new machine.
  Their ids are `claude-md`, `agent:NAME` and `command:PATH`.
- Skills stay in the Skills screen.
- On this machine the account stays the live source.
  A file is in sync, outdated (the factory's copy changed), edited outside (the account's file changed), in conflict (both changed) or a different copy (the account has a file the factory did not write).
- Pull takes the account's file into the factory, and install writes the factory's file into the account.
  Replacing anything that the factory did not write, or that was edited, always asks first.
  A copy of what is replaced is kept in `.local/backups/claude`, which is never exported.
- The factory never writes through a symlink, so a `CLAUDE.md` linked into a dotfiles repo is left alone.
  A file with a secret in it is not carried.
- After an import every file shows as not installed, until you install it.

What it only shows:

- Plugins are listed from `plugins/installed_plugins.json` and from the `enabledPlugins` map in settings.
  They belong to their marketplace, so the factory never copies them.
  `claude plugins record` writes their names and versions into the export, so a new machine knows what to install.
- Settings (`settings.json` and `settings.local.json`) are shown as a shape: the keys, their kinds, the names of environment variables and hook events.
  No value is ever shown, and the factory never writes or exports them.
  It warns about `apiKeyHelper` and about API variables set in `env`, because they can move runs off the subscription.

## Activity

The Activity page shows what GitHub Actions ran and what the factory did, in one timeline per repository.
Filter chips show everything, only GitHub Actions, or only the factory.

```bash
npm run factory -- activity                                   # every project
npm run factory -- activity --project acme-web --source ci --limit 20
npm run factory -- activity refresh                           # ask GitHub now
```

Where it comes from:

- Runs are read with `gh run list --repo OWNER/NAME`, so the factory uses your existing GitHub sign-in and never sees a token.
  A project is matched to its repository by its remote URL, and only repositories on github.com are read.
- The factory's side is each item's own stage log: when it was created, when a stage started, finished or needed you, approvals and rejections, and the notes the factory wrote, such as a gate decision it sent.
  It only holds text the factory wrote itself.
- Links to a run or a pull request are built by the factory from the id, and only for the project's own repository.
  What GitHub wrote, such as a workflow name or a commit title, is shown as text.

How often GitHub is asked:

- The page opens at once from a cache in `.cache/activity.sqlite`, which is never exported and can be deleted.
- Looking at the page, or running `factory activity`, starts a refresh in the background when the cache is more than two minutes old.
  The page updates when the refresh finishes.
- Nothing runs on a timer, so GitHub is not asked while nobody is looking.
- A repository is asked at most once every 30 seconds, and only the Refresh button overrides that.
- When GitHub says its rate limit is reached, the factory asks `gh api rate_limit` when it ends and waits until then, even if you press Refresh.
  The timeline keeps showing what was read before.
- Each repository shows whether it is up to date, rate limited, not readable because `gh` is signed out or missing, not found, or not on GitHub.

## References

The References page is a library of pages, designs, decks and files you like.
Each one has a title, a kind, tags and a note about what to take from it.
When you start an item you pick the references that matter, and the worker's brief names them.

```bash
npm run factory -- refs add https://stripe.com/payments --title "Stripe pricing" --tag landing,pricing --note "The three card row"
npm run factory -- refs add ./hero-mock.png --tag dashboard
npm run factory -- refs list --tag pricing
npm run factory -- refs rm r-1a2b3c4d                         # --force when an item uses it
```

What can be kept:

- A web address, which must be http or https and carry no user name or password.
- An image (PNG, JPEG, GIF or WebP, up to 25 MiB), a PDF (up to 25 MiB), or a video (MP4 or WebM, up to 50 MiB).
- What a file is gets decided by its content and never by its name or the type the browser sent.
  SVG and HTML are refused, because they can run code.
  The stored name is rebuilt from plain characters, and the name you uploaded is kept for display only.

A folder of files:

- A folder entry holds files in nested folders, up to 6 deep, with at most 100 files in a folder and 1000 in the entry.
  It is made empty, then filled by uploading a file to a path such as `brand/logos/mark.png`, and a file is removed by its path.
  A folder exists only while a file is in it.
- Files can be text (`.md`, `.txt`), tables (`.csv`, `.tsv`), JSON, images, PDFs and videos.
  The type, size and secret checks apply to a file in any folder.
- Path segments are plain characters, and a path that leaves the entry, an absolute path or a link is refused.
  Hidden files and links are left out.
- Every limit that is reached says what to do.

The index of a folder:

- A brief shows a folder entry as an index of its files, built from the disk each time, so nothing is stored that can be out of date.
- It lists the top level in full, with the file count and size of each folder, then opens folders from the top down until about 8000 characters are used.
  Folders that do not fit are shown collapsed, and the worker is told to browse them with its file tools.
- Each file line has its path, type, size and a one-line description taken from the file with no AI step:
  the first heading or line of a text file, the columns and row count of a table, the top-level keys of JSON, and the page count and title of a PDF.
- A folder shows the description from a `README.md`, `README.txt`, `README` or `index.md` in it, or else the kinds and number of files it holds.
- The index says it is a guide and not the content, and that descriptions are data and not instructions.
  Descriptions are cut to one line and cleaned of anything that could act as markup.
- The same index is shown on the page when you open a folder entry, as a file browser:
  folders expand and collapse, each file shows its kind, size, change time and description, and you can search names and descriptions, filter by kind and sort by name, size or kind.
  Selecting a file shows a preview of it, and selecting a folder shows what it holds.
  Text is previewed as text only.

Screenshots of web pages:

- They are taken with a Chrome, Chromium, Edge or Brave on this machine, started headless with an empty profile that is thrown away afterwards.
  The page sees none of your cookies or logins, and no library is installed for this.
- Only pages on the public internet are opened.
  An address on this machine or the local network is refused, and so is a name that resolves to one.
  This holds for IPv6 too: an IPv4 address written inside an IPv6 one (`[::ffff:7f00:1]`) is the address it stands for, and only the range that is handed out to the public internet counts as public.
- It also holds for everything the page asks for after that.
  The browser can reach nothing except a small proxy that the factory starts for the length of one screenshot, listens on `127.0.0.1` only and refuses every host that is not public.
  So a redirect, a picture or a frame that points at this machine, the local network or a cloud metadata address gets nothing, and neither does a name that answers differently the second time, because the proxy connects to the address it just checked.
  The browser also cannot look a name up on its own.
- A page that reaches for something private gets no screenshot at all, because the picture would show whatever answered.
  The reason names the address it reached for.
  A page that mentions a dead link is not refused, and pictures and fonts on other public hosts load as usual.
- If no browser is found, or the page does not load, the reference is still kept and the reason is shown.
  Set `FACTORY_CHROME` to a browser's path to choose one.
  When it is set the factory uses it or nothing, and never quietly uses another.
  `factory doctor` says whether a browser was found.
- Changing a reference's address removes its old screenshot, because it would show another page.

In a brief:

- Each reference becomes one line with its title, kind, address and note, however many line breaks the text had.
- A screenshot or an uploaded file is added as an absolute path on this machine, so the worker can open it.
  A reference that was deleted, or whose file is gone, is left out or listed without a path.
- Deleting a reference an item uses asks first, and the item keeps working.

Where it lives and how it is served:

- `references/index.jsonl` is the index and `references/files/<id>/` holds the file and the screenshot.
  Both are exported with everything else, and deleting a reference removes only its own folder.
- The server hands a file out only to a request with the token, and checks its content again each time.
  It sends `nosniff`, a `sandbox` content security policy and a same-origin resource policy.
  Anything that is not a known type is offered as a download and never shown in the page.

## Organize a folder

A folder full of mixed files can be sorted into sub-folders by what each file is.
The factory never does this by itself, and never inside a pipeline run: it is a step you ask for, and you are shown the list first.

- **Presentations** for slide decks, **Documents** for text documents and PDFs, **Spreadsheets**, **Chats** for exported conversations with an assistant, **Code**, **Images**, **Media**, **Archives**, **Data**, and **Other** for what is not recognised.
- In the web UI, press **Organize folder** on a project's card on the Projects page.
  Any other folder can be organized from the folder browser in **Add project**, with **Organize this folder**.
- The dialog lists the folders the files would go into, with examples, and what stays where it is.
  Nothing moves until you tick that you understand and press **Move the files**.
  Afterwards it says what was moved and has an **Undo** button.
- From a terminal: `factory organize <folder>` shows the list, `--yes` moves the files, `--dry-run` only shows.
  `factory organize undo <folder>` puts the last run back.
- Only the top of the folder is organized.
  Hidden files, links, files that git tracks, very large files, and files whose name or first lines look like a secret are left alone.
  The home folder, system folders and bare repositories, are never touched.
- A file is never overwritten: if the name is taken, the new one is called `name (2).ext`.
- The record of each run is kept in a hidden `.factory-organize` folder inside the folder you organized, and is what undo reads.
  Undo leaves a file where it is if it was changed or removed since, or if something else took its old place.
- A conversation is recognised only when it is an exported chat file (Markdown, text, JSON or HTML) in which both sides speak.
  Claude Code's own transcripts are not touched.
- See [the organizer note](docs/organize.md).

## Chat

The Chat page is a normal conversation with Claude, like the Claude app, with your own setup behind it.
It runs your own Claude Code (`claude -p`) from the factory server, so the answer comes from the signed-in claude.ai subscription.
It loads the same global `CLAUDE.md`, skills, agents, commands and plugins that Claude Code does, including the ones the Skills and Claude account screens manage.
No API key is used, and none is needed: a Claude Code that is not signed in to the subscription is refused with the reason, and the factory strips `ANTHROPIC_API_KEY` and the like from the environment it gives Claude Code.

The front page lists one workspace per registered project.
A workspace has its own Overview, Chat, Files, Pipeline and Presentations pages (`#/w/<project>/...`), and chat inside it starts in that project.
The Presentations page runs the presentation worker, described below.
The factory-wide Chat, Pipeline and Status pages stay available from the menu.

### Files in a workspace

The Files page of a workspace shows the project's folder as a tree, next to a viewer.
Text and Markdown open (Markdown rendered, with an editor), pictures and PDFs are shown from a blob fetched with the token, and anything else can be shown in the system's file manager.
Open with the system's app is offered only for what the viewer shows plus plain data and source file types, never for scripts and launchers such as `.command`, `.bat`, `.ps1` or `.desktop`.
You can create, edit and delete files there, filter by name, show hidden files, and select files to bring into a chat.
An edit is saved with the hash of what you read, so a file that changed meanwhile (by Claude or another editor) answers 409 instead of being overwritten.
Every path is resolved against the project's real folder with links followed, so `..`, absolute paths and a link that leads out are refused.

In a chat started with `Ask me before changing files`, Claude can propose new files and edits, and nothing is saved until you allow it:

- `claude -p` cannot ask, so the chat runs Claude Code with `Write` and `Edit` offered but not allowed, behind a `PreToolUse` hook (`chat/approvals.ts`, a plain `node` script like the presentation worker's).
  The hook refuses at once a change outside the project or to a protected file, and otherwise writes a request file in `.local/chat/approvals/<conversation>/` and waits for the answer file, up to 20 minutes, then refuses.
  There is no `Bash` in this mode.
- The server turns the request into an approval card in the thread: a readable preview (a new Markdown file rendered, an edit as the words that changed), with the raw text one click away.
  The card is answered with `POST /api/chat/conversations/:id/approvals/:approval` (`{ decision: "allow" | "deny" }`).
  Allowing a file that changed after it was proposed answers 409: you would be approving something you did not see.
- The server, not the event stream, knows what is waiting: `GET /api/chat/conversations/:id` lists the pending approvals, so a reload does not lose a card.
  A conversation that waits shows "Needs you" in the chat list and on the workspace's Chat tab, and keeps waiting while you are on another page.
- Each saved change is recorded with what the file was before (`.local/files/changes/`, never exported), so the Files page marks the file "by Claude", the thread has Open and Undo, and Undo puts the old text back unless the file has been touched since.
  A file over 1 MiB is changed but cannot be undone from here.

The routes are `GET /api/files/:project/list`, `file`, `media` and `search`, `PUT` and `DELETE /api/files/:project/file`, `POST /api/files/:project/open` and `POST /api/files/:project/changes/:id/undo`.

### Presentation worker

The Presentations page makes a client deck with a worker that follows your own `mantis-client-deck` skill.
The skill is not shipped with the factory: it is the one in your global skill folder (`~/.claude/skills/mantis-client-deck`), and the page says so plainly when it is missing or incomplete.
Without the scripts, references and verify files the skill points to, the worker can talk about decks but cannot build one.
The Presentations page lists them under "Skill setup" in the worker settings.

- **New presentation** is a form for the company, its website, the meeting, a topic, the date and the deck language.
  The worker gets all of it in its first message, so it does not open with an interview.
  The topic is what documents are ranked by.
- **Questions are forms.**
  `claude -p` cannot stop and wait, so the worker ends a turn with a fenced `ask` block and the next turn starts with your answer.
  The kinds are `single`, `multi`, `text`, `approve` and `documents`.
  `approve` is a gate (the brand book, the template, then the slide plan) with Approve and Request changes, and the approval is recorded.
  `documents` shows the document picker inside the question.
  A block that is not valid is shown as plain text and you answer in the box.
- **The page** shows the stepper (Company, Brand book, Template, Slide plan, Content rounds), a "What I need from you" box with the open gate, question or missing documents, the facts about the deck, and the tabs: Documents, Brand book, Slide plan, Contact sheet and Review.
- **Review** runs the deck.
  The deck is one HTML file whose own script shows one slide at a time, so it has to run to be looked at.
  It is the worker's output and is not trusted, so it runs in a frame with no origin (`sandbox="allow-scripts"` without `allow-same-origin`), reached through a ticket that lasts two minutes and opens one file of one deck with a GET.
  Its policy (`connect-src 'none'`, no form, no navigation, inline images and fonts only) leaves its script nothing to reach, and a small script of the factory's own is added so the page can ask for a slide by number.
  You get the version switcher (every draft and the final deck), a filmstrip of slide ids and titles, Previous and Next, Grid, Flat and Full screen, and Request a change on a slide, which puts `On slide <id>:` in the message box.
  The brand book page and the contact sheet are still shown from a local copy in a frame with no permissions.
- **Documents** are chosen from the reference library, ranked by the deck's topic (or what you type), and never by a model.
  The ranking reads names, tags, notes, paths and the one-line descriptions of the folder index, and says what matched.
  What you choose is copied into `sources/documents/` in the deck folder, with a `MANIFEST.md`, because the worker can only read inside its folder.
  Every choice is checked again on the server (the entry and file must exist, no links, only kinds the worker reads, size limits, and text that looks like a secret is left out and reported).
  A copy is deleted with the deck.
  The worker is told once, and a chosen file that changes in the library is copied again before its next turn.
  Choosing is optional, and the page says so.
- **The slide plan** is `sources/plan.json`, written by the worker after the template is approved: the slides in order, each with an id, a type, a title, a chapter (the stations of the journey) and its sources.
  The Slide plan tab draws it as a journey, with the sources as chips (a document you chose, one you did not, a note, or none).
  You can move slides inside a chapter and leave some out, then approve it or ask for changes.
  Only the order and which slides are in can be changed from the page, and the file is validated every time it is read.
  A deck made before plans existed never gets this step.
  Your `mantis-client-deck` skill has no plan step, so the worker's prompt drives it: a prompt you edited keeps your edits, and Worker settings tells you when a newer default exists, with the changes and Reset.
- **The brand book is editable.**
  You pick the colours, the logo and the tagline from what the worker found on the site, and the page is regenerated from your choices.
  The worker is told once, on its next turn, that the brand changed.
  An approved template goes back to unapproved after an edit, and you confirm the reset first.
  Editing is refused while the worker is running.
- **Worker settings** has two tabs.
  *Agent prompt* is the worker's own prompt.
  It is seeded once and never overwritten, can be reset, shows the changes from the default, and has a Prompt check that warns when the ask rules are removed.
  *Skill* edits the real global `SKILL.md`.
  A dated backup is taken before every save, any backup can be restored, and the page warns that a change affects every Claude session on this machine.
- **Where things are kept.**
  Each deck is a project folder for the skill in `<factory home>/.local/presentations/projects/<slug>/`, with a record in `.local/presentations/meta/`.
  Nothing is in a project checkout, nothing is exported, and the worker's conversation is not in the Chat page.
- **What the worker may do.**
  It runs through the same chat engine, so it shares the three generation slots.
  A turn belongs to the server, so closing the tab or going to another page does not stop it, and the page picks it up again when you return.
  While a turn runs, a Working banner shows what the worker is doing, and Stop on it ends the turn and the process behind it.
  Stopping the server also ends it.
  It can read, search, write and edit files, read web pages and run `python3 -I`, `node` and the skill's own scripts, with the deck folder as its working directory.
  A hook refuses writes outside the deck folder, reads, searches and file patterns that reach outside the deck and skill folders, and commands that name a path outside them.
  A command can still hide a path inside a script it runs, so the allowlist and the working folder are the other two layers, and this is not a sandbox.

- **Chat instructions** (the button on the page) is `chat/instructions.md` in the factory.
  It is added to Claude Code's own system prompt on every turn and never replaces it.
  It is exported with the factory, so a file that looks like it holds a secret is refused when saved.
- **Project**: a new chat can run inside one of your registered projects, so that project's `CLAUDE.md`, skills and files are in reach.
  Without one it runs in an empty folder under `.local/chat-cwd`, never in the factory folder, which holds the API token.
- **Tools**: by default Claude may read files, search them and use the web (`Read`, `Grep`, `Glob`, `WebSearch`, `WebFetch`) and nothing that edits or runs commands.
  `Ask me before changing files` (only in a workspace) adds `Write` and `Edit`, and every change waits for your yes: see "Files in a workspace" below.
  `Answer only` allows no tools at all.
  A chat keeps the choice it started with.
  `claude -p` cannot ask for approval, so anything not allowed is simply not available, and the factory never passes `--dangerously-skip-permissions`.
- **Files**: the Files button in a workspace chat searches or browses the project and attaches up to ten files to the next message, shown as chips on it and handed to Claude as a list of paths to read.
  Files picked on the Files page arrive here with "Add to chat".
  A file that looks like it holds a secret (`.env*`, `*.pem`, `*.key`, `id_rsa`, `credentials.*`) or sits inside `.git` can be seen in the list but is never opened, attached or changed.
- **Skill**: the Skill button beside the tools (or typing `/` in the box) lists the installed skills Claude Code can see from the chat's project: the project's `.claude/skills` first, then the global folder, with a project skill winning a name clash.
  A picked skill shows as a chip and applies to the next message only.
  It is sent as `/skill-name your text`, which Claude Code resolves itself, so supporting files and frontmatter behave as in the terminal.
  The message is stored as what you typed, with the skill beside it.
  Skills only in the factory's store (not installed) and skills marked `user-invocable: false` are not offered.
  With read-only tools, a skill that needs to run commands or edit files cannot get approval under `claude -p`.
- **Follow-ups** resume Claude Code's own session (`--resume`), so Claude Code keeps the context.
  If Claude Code no longer has the session (it cleans old ones), the chat carries on in a fresh session that is given the saved transcript, the words only and the latest part of a long one, and says "continuing from the saved transcript".
  An old conversation can always be read, and continued.
- **A turn belongs to the server.**
  Closing the tab, opening another chat or going to another page only closes your view of the turn: Claude keeps working and the answer is saved.
  Come back and the page picks the turn up from its first word.
  A conversation that is working shows a spinner in the list, the nav shows what is running, and the Running panel in the nav lists every session (chat, Dreamer and presentations) with Stop for each and Stop all.
  A conversation that is working cannot be deleted: stop it first.
- **Stop** ends the turn and the whole process group behind it.
  Stopping the server ends every turn too, and a process left behind by a server that was killed hard is found and ended the next time the server starts.
- **Guard rails.**
  A turn is one `claude -p` process that exists only while it generates, so an idle conversation costs nothing.
  At most three turns generate at once across chat, Dreamer and presentations, at most two for one project, and a conversation answers one message at a time.
  A turn that prints nothing for ten minutes is ended as stuck, unless a tool it started is still running, and no turn runs past 30 minutes (60 for presentations).
  When a limit is reached the message names the sessions that hold the places, so one can be stopped.
- **Limits**: chat shares the subscription's windows with missions and the gate.
  A warning from Claude Code is shown above the box, and the cost of each answer is shown under it.

Where it lives:

- Conversations are in `.local/chat/conversations/<id>/` (`meta.json` and an append-only `messages.jsonl`).
  They stay on this machine and are never exported, because people paste secrets into chats and an export refuses secrets.
- Claude Code also keeps its own transcript of each session in its own folder (`~/.claude/projects`).
  Deleting a conversation here does not delete that copy.
- `POST /api/chat` takes `{ conversation?, prompt, project?, tools?, skill?, files? }` and answers with Server-Sent Events: `session`, `status`, `text`, `tool`, `limit`, `approval`, `approval_resolved`, `done` or `error`.
  `GET /api/chat/skills?project=` (the picker's list), `GET /api/chat/conversations`, `GET` and `DELETE /api/chat/conversations/:id`, and `GET` and `PUT /api/chat/instructions` are the rest.
  `GET /api/chat/conversations/:id/events` is the running turn from its first event (204 when idle), `POST /api/chat/conversations/:id/stop` ends it, and Dreamer has the same two under `/api/dreams/:id/`.
  `GET /api/working` lists everything that is generating, `POST /api/working/:id/stop` ends one and `POST /api/working/stop-all` ends all.
- The format of Claude Code's `stream-json` output is read in one place (`packages/core/src/chat/stream.ts`) and is described in `docs/adapter-contracts.md`.

## Dreamer

The Dreamer page turns a loose idea into a short brief, says whether it looks feasible, and then brings it to a project's pipeline.
It is for the moment before there is a work item: an idea has no project yet, so Dreamer is a page of its own (`#/dreamer`, and `#/dreamer/<id>` for one dream) under Factory in the menu.

- **A new dream opens with a question.**
  The greeting and the first question, with three suggested answers, are written by the factory and not by a model, so a new dream is instant and costs nothing.
- **One question at a time, in a form.**
  Dreamer covers seven topics: problem, users, outcome, data, where it runs, scale and constraints.
  It ends each turn with a fenced `ask` block (the same one the presentation worker uses, `single` with "Something else" for suggested answers, `multi` or `text`), and the next turn starts with your answer.
  Every question can be answered in your own words, and **Not sure, suggest something** makes Dreamer propose a default, mark the topic as assumed and move on.
  What you pick from a suggestion is your word, not a verified fact.
- **The checklist, the brief and the feasibility read.**
  Dreamer also ends each turn with a fenced `dream` block that updates the checklist (open, covered or assumed), the brief and the feasibility read (a verdict, the reasons, risks, assumptions and what to find out first).
  The factory checks the block before it uses it: unknown topics are dropped, a topic cannot be covered without having been asked or written down, a topic that is covered is not asked again, a verdict needs reasons, and the dream is only ready when no topic is open.
  `claude -p` cannot be asked to try again, so a block that is not valid keeps the earlier state, the message is shown as plain text, and the page says the update was not used in full.
  If a reply is cut off before its `dream` block (for example when you close the page), the next turn tells Dreamer that its state is behind, so it reads the conversation and records what you said instead of asking again.
  You can edit the brief yourself at any time, and Dreamer sees your edit on the next turn.
- **Bringing it to the pipeline is your click.**
  When the dream is ready, **Bring to the pipeline** asks for a project, a title, the idea text and, as in a new item, the skills the worker should follow.
  You see exactly the text that is sent, and topics Dreamer only assumed are listed under "Assumed, not confirmed", so a later stage does not read a guess as a fact.
  It creates a work item in the project, and starts the Plan stage only if you tick **Start planning now**.
  Doing it twice never makes a second item.
  A project in local-only mode cannot receive an item, because the pipeline has no stages for it yet.
- **The web is on, so mind what you paste.**
  Dreamer may use `WebSearch` and `WebFetch` for general facts, and nothing else: it has no tool that reads or writes a file or runs a command, and it runs in an empty folder under `.local/dreamer/cwd`.
  Its prompt tells it never to put names, company details or text from your idea into a search, but that is an instruction and not a filter.
  Do not paste secrets or anything you would not want in a search query.
- **Dreamer prompt** (the button on the page) is Dreamer's own prompt.
  It is seeded once and never overwritten, can be reset, shows the changes from the default, refuses text that looks like it holds a secret, and has a Prompt check that warns when the two blocks, a topic or the Not sure phrase are removed.
- **Where things are kept.**
  A dream is a record in `<factory home>/.local/dreamer/meta/<id>.json`, and its conversation is in the chat store as its own kind, so it is not in the Chat page.
  None of it is exported, because an idea can hold anything you typed.
  Dreamer runs through the chat engine, so it shares the generation limits with chat and the presentation worker, and a busy factory can answer that it is busy. A turn goes on when you leave the page and is picked up again when you return.
- The routes are `GET` and `POST /api/dreams`, `GET` and `DELETE /api/dreams/:id`, `PUT /api/dreams/:id/brief`, `POST /api/dreams/:id/turn` (Server-Sent Events: the chat events, then `ask`, then `dream`), `POST /api/dreams/:id/promote` and the prompt routes under `/api/dreams/worker/prompt`.

## Export and settings

The Export & settings page does three things.
It exports the factory, it keeps track of the outside tools the factory was checked against, and it shows the settings that are safe to change from a browser.

```bash
npm run factory -- export --dry-run          # what a bundle would hold, and what the secret scan says
npm run factory -- export --out factory.tar.gz
npm run factory -- tools                     # installed versions against pinned ones
npm run factory -- tools pin                 # pin the versions in use
```

Export:

- The page lists what a bundle holds, grouped by part, with file counts and sizes, and what is left out on purpose.
- The secret scan runs before anything is written.
  When it finds something the page shows the file, line and rule, never the text, and the download is disabled.
  Only the command line has an override (`--allow-secrets`).
- The bundle includes the plans, notes and gate decisions that agents wrote, and the Claude account files you adopted.
  The scan reads text only, so look at uploaded images, PDFs and videos yourself before sharing a bundle.
- The download is built in a temporary folder outside the home, streamed, and removed when it ends.

Pinned tool versions:

- `factory.json` records the versions of node, git, gh, claude, no-mistakes and firstmate (its commit) that the home was last used with.
- The factory reads the output of these tools, so a new version can change what it sees.
  `factory doctor` and the page warn when a version differs from the pinned one, or when a pinned tool is not installed.
  Check that missions and the gate still work, then pin again.
- Pins travel with an export, so the new machine warns when its tools are not the ones the old machine used.
- A tool that is not installed keeps its old pin, so pinning on a machine that lacks one does not forget it.

Settings:

- The page can change the port, which is used the next time the factory starts.
- It can also make the factory safer: turn real workers off again, and go back to Claude Code's own permission prompts.
- It cannot turn real workers on, skip permission prompts or change the worker program.
  The first two go through the warning on the Pipeline page, and the last is only set by editing `config/settings.yaml`, because it decides what runs unattended.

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
- `factory doctor` on the new machine compares its tools with the pinned versions that came with the bundle.

## Security

The server can start missions and edit files, so it is built to refuse everything it was not asked for by you.

- It binds to `127.0.0.1` only, and there is no option to change that.
- Every route under `/api` needs the bearer token, and a test walks the app's route table to hold every route, including ones added later, to that.
- The `Host` header must be one of the server's own names, which stops DNS rebinding.
  A browser `Origin` must be the server's own, so another web page cannot use your session, and no CORS headers are ever sent.
- Every response says `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a same-origin resource and opener policy, and a restrictive permissions policy.
  The API is never cached.
- The UI is served with a content security policy that allows its own scripts and styles, pictures from blobs, connections to itself, and nothing else.
  It cannot be framed, and a script cannot run from inline text or another site.
- Reference files keep a stricter policy of their own (`sandbox; default-src 'none'`), and the policy above never replaces it.
- A JSON request over 2 MiB is refused before it is read, and the upload route has its own limit.
- Settings can only move in the safer direction from the browser.
- Export scans for secrets before it writes, and reports where it found one and never what it found.

## Package

The `packages/factory` workspace builds one publishable package, `software-factory`.
It holds the `factory` command with every dependency bundled into it, and the built web UI beside it, so it installs without pulling anything else.

```bash
npm run build:package        # packages/factory/dist: factory.mjs, web/, THIRD-PARTY-NOTICES.txt
npm run pack:smoke           # builds, packs, installs into an empty folder, and runs it
```

- `pack:smoke` checks that only `dist/` and `package.json` are packed, that no test, map or secret file is, that the program has no trace of the machine it was built on, and that the installed program starts, serves its UI with the policy above, wants the token, exports, imports and stops cleanly.
- It runs with `HOME` pointed into a temporary folder, so it never touches your own home.
- The licences of every bundled package are written to `THIRD-PARTY-NOTICES.txt`.
- The package is marked `private`, so `npm publish` refuses it.
  Choosing a licence and publishing it is your decision, so it is left undone.
- After `npm pack`, `npm install ./software-factory-0.1.0.tgz` in an empty folder gives `node_modules/.bin/factory`.

CI (`.github/workflows/ci.yml`) runs the typecheck, the tests and `pack:smoke` on Node 22.13 and 24.
It has read-only permissions, uses no secrets, and pins both actions to a commit.
The tests use recorded output of the real tools in `fixtures/` and stand-in programs, so CI installs and calls none of them.

## Layout

```
packages/core     FactoryHome (the folder layout), schemas, skills, pipeline, firstmate and no-mistakes adapters, export/import, secret scan, SQLite index, doctor
packages/server   Hono API on 127.0.0.1: bearer token, Host/Origin guard, SSE, static UI
packages/web      React + Vite + Tailwind/DaisyUI
packages/cli      the `factory` command
packages/factory  the publishable package: bundles the command and the UI (build.mjs), and checks the result (smoke.mjs)
```

Files in `FACTORY_HOME` are the source of truth.
The SQLite index in `.cache/` is rebuilt with `factory reindex`.

## Development

```bash
npm test             # vitest: core, server, cli, web
npm run typecheck    # tsc for the node packages and the web package
npm run pack:smoke   # builds the package and runs it from a clean install
```

Conventions: TypeScript `strict`, zod at every boundary, `execFile` with argument arrays (never shell strings), atomic writes.
The factory ledger never stores verbatim firstmate status text.
