import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * A stand-in `gh` for tests, so nothing reaches GitHub. What it answers is set by files in the folder named by $GH_FAKE:
 *
 *   missing               every call says "command not found" and exits 127, like a machine that has no gh, whatever it really has installed
 *   login                 the account it is "signed in" to. Without the file `gh api user` fails, like a CLI that is not signed in.
 *   orgs                  the organisations of that account, one a line
 *   repo-exists           `repo create` fails because the name is taken
 *   repo-fails            `repo create` fails for another reason
 *   repo-no-origin        `repo create` says it worked but does not add the remote
 *   setup-fails           `auth setup-git` fails
 *   calls.log             every call, one tab separated line
 */
const SCRIPT = `#!/bin/bash
F="$GH_FAKE"
mkdir -p "$F"
{ for a in "$@"; do printf '%s\\t' "$a"; done; printf '\\n'; } >> "$F/calls.log"
if [ -e "$F/missing" ]; then echo "gh: command not found" >&2; exit 127; fi
case "$1" in
  --version) echo "gh version 2.103.3 (fake)"; exit 0 ;;
  api)
    case "$2" in
      user) if [ -e "$F/login" ]; then cat "$F/login"; exit 0; else echo "gh: To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4; fi ;;
      user/orgs) if [ -e "$F/orgs" ]; then cat "$F/orgs"; fi; exit 0 ;;
    esac ;;
  repo)
    if [ "$2" = "create" ]; then
      if [ -e "$F/repo-exists" ]; then echo "GraphQL: Name already exists on this account (createRepository)" >&2; exit 1; fi
      if [ -e "$F/repo-fails" ]; then echo "HTTP 500: Server Error" >&2; exit 1; fi
      full="$3"; src=""
      while [ $# -gt 0 ]; do if [ "$1" = "--source" ]; then src="$2"; fi; shift; done
      if [ ! -e "$F/repo-no-origin" ]; then git -C "$src" remote add origin "https://github.com/$full.git"; fi
      echo "https://github.com/$full"
      exit 0
    fi ;;
  auth)
    if [ "$2" = "setup-git" ]; then
      if [ -e "$F/setup-fails" ]; then echo "gh: no credentials to set up" >&2; exit 1; fi
      git config --global credential.https://github.com.helper '!gh auth git-credential'
      echo "Configured git credential helper for github.com"
      exit 0
    fi ;;
esac
echo "fake gh: unexpected: $*" >&2
exit 2
`;

export interface FakeGh {
  /** Put in front of the PATH of whatever should find this `gh`. */
  bin: string;
  dir: string;
  put(name: string, content?: string): Promise<void>;
  calls(): Promise<string[][]>;
}

export async function fakeGh(base: string): Promise<FakeGh> {
  const bin = path.join(base, "gh-bin");
  const dir = path.join(base, "gh-fake");
  await mkdir(bin, { recursive: true });
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(bin, "gh"), SCRIPT);
  await chmod(path.join(bin, "gh"), 0o755);
  return {
    bin,
    dir,
    async put(name, content = "") {
      await writeFile(path.join(dir, name), content);
    },
    async calls() {
      try {
        const text = await readFile(path.join(dir, "calls.log"), "utf8");
        return text.trim() === "" ? [] : text.trimEnd().split("\n").map((l) => l.split("\t").filter((x) => x !== ""));
      } catch {
        return [];
      }
    },
  };
}
