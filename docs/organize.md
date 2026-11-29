# The folder organizer

How a folder is sorted into sub-folders, and how to change what it does.

## What it does

`previewOrganize` looks at the files in a folder and plans a move for each one.
Nothing is changed until the plan is applied with the person's acknowledgement.
The plan is a list of moves, `from` and `to`, relative to the folder, with the kind and a short reason for each.

The kinds, and the folder each goes into by default:

| Kind | Folder | What goes there |
| --- | --- | --- |
| Presentations | `Presentations` | `pptx`, `ppt`, `key`, `odp` |
| Documents | `Documents` | `pdf`, `docx`, `doc`, `odt`, `rtf`, `txt`, `md`, `pages`, `tex`, `epub` |
| Spreadsheets | `Spreadsheets` | `xlsx`, `xls`, `ods`, `numbers`, `csv`, `tsv` |
| Chats | `Chats` | exported conversations with an assistant |
| Code | `Code` | source files, scripts, `html`, `css`, `sql`, notebooks |
| Images | `Images` | `png`, `jpg`, `gif`, `webp`, `svg`, `heic` and similar |
| Media | `Media` | audio and video |
| Archives | `Archives` | `zip`, `tar`, `gz`, `7z`, `dmg` |
| Data | `Data` | `json`, `yaml`, `xml`, `parquet`, databases, logs |
| Other | `Other` | anything else |

A file is classified by its extension.
A few text formats (`md`, `txt`, `json`, `jsonl`, `html`) are also looked into, by reading their first 8 KB, to see whether they are a saved conversation.
The text that was read is never kept or sent anywhere.

A conversation is recognised conservatively:

- JSON that has the shape of an export (`chat_messages`, `conversation_id`, `mapping` or `messages`, with a role or sender per message).
- Text in which a line starts with a human speaker (`Human:`, `User:`, `You:`) and another with an assistant (`Assistant:`, `Claude:`, `ChatGPT:`).
- A file named like a chat, in which one of those speakers appears at the start of a line.

Anything else stays in its extension's kind.
Claude Code's own session transcripts live in `~/.claude` and are never part of this.

## What it leaves alone

- Hidden files, links, and anything that is not an ordinary file.
- Files that git tracks, when the folder is inside a git checkout. When git cannot list them, the folder is refused.
- Folders: only the files at the top of the folder are organized.
- Files over 4 GiB.
- A file whose name looks like a key or credential (`id_rsa`, `*.pem`, `credentials.*`) or whose first lines match the secret rules in `secrets.ts`.
- Folders that already have the name of a kind, and the `.factory-organize` record folder.

A folder is refused outright when it is the home folder, the top of a disk, a system folder, `~/Library`, or inside a bare git repository.
A folder with more than 5000 files is refused, so that a huge folder is not half planned.

## Moving and undoing

`applyOrganize` plans again, and refuses when the new plan has a different fingerprint than the preview the person was shown.
It writes the record `.factory-organize/<id>.json` first, then renames each file and appends it to `<id>.done.jsonl` as it goes.
Runs on one folder are serialised.
It stops at the first error and reports how far it got, and what was moved can still be undone.

Nothing is overwritten.
A name that is taken, in any capitals, gets a number: `report (2).pdf`.

`undoOrganize` reads the record and puts files back, newest first.
It leaves a file alone when it is gone, when its size or time changed after it was moved, or when something else is at its old place.
It removes the folders that the run made, when they are empty, and writes `<id>.undone.json`.
Paths in a record are checked to stay inside the folder, because the record is a file the person could have edited.

## Where it is

| What | Where |
| --- | --- |
| Classifier, planner, move and undo | `packages/core/src/organize/` |
| API | `GET /api/organize/preview`, `POST /api/organize`, `GET /api/organize/history`, `POST /api/organize/undo` |
| CLI | `factory organize <folder> [--dry-run] [--yes]`, `factory organize undo <folder>` |
| Web | `OrganizeDialog.tsx`, with buttons on Projects and in the folder browser |

The API needs the token, and the two POST routes need `acknowledge: true`.

## Not done yet

A pipeline option to organize a folder as part of a work item, where the Brief stage shows the plan and the person approves it.
