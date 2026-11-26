import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type FactoryHome, nmHome } from "../src";

/**
 * A stand-in `no-mistakes` for tests. It prints canned output from files under `$NM_HOME/fake/`, so the real client code runs against
 * real captured output (fixtures/) without a daemon, an agent or a network.
 *
 *   daemon-up                         exists while the daemon "runs"
 *   status.<run>.toon                 `axi status --run <run>`  (optional status.<run>.exit for the exit code)
 *   status.<run>.nested               answer in the nested other_branch_run form, as the real tool does for another branch's run
 *   status.other.toon                 what `axi status` answers in a checkout whose branch has no run yet, when other branches have some
 *   cwd.map                           lines "<cwd> <run>" for `axi status` run in a checkout
 *   rounds.<run>.<step>.json          `axi rounds --step <step> --run <run> --json`
 *   logs.<run>.<step>.toon            `axi logs --step <step> --run <run>`
 *   init-fails                        `init` exits with an error
 *   init-registers-nothing            `init` says it worked but adds no remote
 *   calls.log                         every call, one tab separated line
 */
const SCRIPT = `#!/bin/bash
F="$NM_HOME/fake"
mkdir -p "$F"
{ printf '%s' "$PWD"; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; } >> "$F/calls.log"

flag() { # name -> value after it
  local want="$1"; shift
  while [ $# -gt 0 ]; do if [ "$1" = "$want" ]; then echo "$2"; return; fi; shift; done
}

case "$1" in
  --version) echo "no-mistakes version v1.111.0 (unknown) unknown"; exit 0 ;;
  daemon)
    case "$2" in
      # Like the real tool, which exits 0 whether the daemon runs or not and says which in words.
      status) if [ -e "$F/daemon-up" ]; then echo "  ● daemon running (pid 4242)"; exit 0; else echo "  ○ daemon not running"; exit 0; fi ;;
      run)
        if [ -e "$F/daemon-refuses" ]; then echo "daemon: cannot start" >&2; exit 1; fi
        if [ -e "$F/daemon-hangs" ]; then sleep 2; exit 0; fi
        echo $$ > "$F/daemon.pid"; touch "$F/daemon-up"
        n=0; while [ -e "$F/daemon-up" ] && [ $n -lt 300 ]; do sleep 0.2; n=$((n+1)); done; exit 0 ;;
      stop) rm -f "$F/daemon-up"; echo "daemon stopped"; exit 0 ;;
    esac ;;
  init)
    if [ -e "$F/init-fails" ]; then echo "error: init failed" >&2; exit 1; fi
    if [ -e "$F/init-registers-nothing" ]; then echo "Gate initialized"; exit 0; fi
    git remote add no-mistakes "$NM_HOME/repos/fake.git" 2>/dev/null
    echo "Gate initialized"; exit 0 ;;
  axi)
    case "$2" in
      status)
        run="$(flag --run "$@")"
        by_id="$run"
        if [ -z "$run" ]; then run="$(grep -F "$PWD " "$F/cwd.map" 2>/dev/null | head -1 | cut -d' ' -f2)"; fi
        # Like the real tool: asked from inside a git repo, or about a run of another branch, it nests the run under other_branch_run.
        nest=0
        if [ -e "$F/status.$run.nested" ] || git -C "$PWD" rev-parse --is-inside-work-tree >/dev/null 2>&1; then nest=1; fi
        if [ -z "$by_id" ] && [ -z "$run" ] && [ -e "$F/status.other.toon" ]; then run=other; nest=1; fi
        if [ -z "$run" ] || [ ! -e "$F/status.$run.toon" ]; then echo "error: \\"run \\\\\\"$run\\\\\\" not found\\""; exit 1; fi
        if [ $nest = 1 ]; then echo "current_branch: feat/somewhere-else"; sed '1s/^run:/other_branch_run:/' "$F/status.$run.toon"; else cat "$F/status.$run.toon"; fi
        if [ -e "$F/status.$run.exit" ]; then exit "$(cat "$F/status.$run.exit")"; fi
        exit 0 ;;
      rounds)
        run="$(flag --run "$@")"; step="$(flag --step "$@")"
        if [ -e "$F/rounds.$run.$step.json" ]; then cat "$F/rounds.$run.$step.json"; exit 0; fi
        echo '{"schema_version":1,"error":"no rounds recorded"}'; exit 1 ;;
      logs)
        run="$(flag --run "$@")"; step="$(flag --step "$@")"
        if [ -e "$F/logs.$run.$step.toon" ]; then cat "$F/logs.$run.$step.toon"; exit 0; fi
        echo 'error: "no log for that step"'; exit 1 ;;
    esac ;;
esac
echo "fake no-mistakes: unsupported: $*" >&2
exit 2
`;

export interface FakeNoMistakes {
  /** Put this first on PATH. */
  bin: string;
  fakeDir: string;
  put(name: string, content: string): Promise<void>;
  calls(): Promise<string[][]>;
  /** Marks the daemon as running, as if it had been started. */
  daemonUp(): Promise<void>;
  /** Ends a daemon the code under test started. Tests must call this, or the fake daemon keeps going for up to a minute. */
  daemonDown(): Promise<void>;
}

export async function fakeNoMistakes(home: FactoryHome, base: string): Promise<FakeNoMistakes> {
  const bin = path.join(base, "nm-bin");
  const fakeDir = path.join(nmHome(home), "fake");
  await mkdir(bin, { recursive: true });
  await mkdir(fakeDir, { recursive: true });
  await writeFile(path.join(bin, "no-mistakes"), SCRIPT);
  await chmod(path.join(bin, "no-mistakes"), 0o755);
  return {
    bin,
    fakeDir,
    put: (name, content) => writeFile(path.join(fakeDir, name), content),
    daemonUp: () => writeFile(path.join(fakeDir, "daemon-up"), ""),
    daemonDown: () => rm(path.join(fakeDir, "daemon-up"), { force: true }),
    async calls() {
      try {
        return (await readFile(path.join(fakeDir, "calls.log"), "utf8")).split("\n").filter(Boolean).map((l) => l.split("\t"));
      } catch {
        return [];
      }
    },
  };
}
