import { chmod, mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FactoryHome, feedbackText, findPlanPage, firstmateHome, isApproval, openInLavish, parseLavishOutput, parsePollOutput, planTaskDir } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const URL_OK = "http://127.0.0.1:4387/session/70054418a0d21528";
const OPENED = `session:\n  file: /x/plan.html\n  url: "${URL_OK}"\n  status: opened\nnext_step: "Now run poll."\n`;
const REFUSED = `session:\n  file: /x/plan.html\n  url: "${URL_OK}"\n  status: user-ended\nnext_step: "The user explicitly ended this Lavish Editor session from the browser, so it did not reopen it."\n`;

async function newHome() {
  return FactoryHome.init(path.join(await tempDir(), "home"));
}

async function taskDir(home: FactoryHome, id = "w-aaaaaaaa") {
  const dir = planTaskDir(home, id);
  await mkdir(dir, { recursive: true });
  return dir;
}

describe("finding the plan page", () => {
  it("lives in firstmate's data folder for the plan task", async () => {
    const home = await newHome();
    expect(planTaskDir(home, "w-aaaaaaaa")).toBe(path.join(firstmateHome(home), "data", "w-aaaaaaaa-plan"));
  });

  it("finds the newest html file and ignores other files", async () => {
    const home = await newHome();
    const dir = await taskDir(home);
    await writeFile(path.join(dir, "report.md"), "r");
    await writeFile(path.join(dir, "old.html"), "<p>old</p>");
    await writeFile(path.join(dir, "plan.html"), "<p>new</p>");
    await utimes(path.join(dir, "old.html"), new Date(2020, 1, 1), new Date(2020, 1, 1));
    expect(path.basename((await findPlanPage(home, "w-aaaaaaaa")) ?? "")).toBe("plan.html");
  });

  it("says there is none when the scout wrote only a report, or has no folder at all", async () => {
    const home = await newHome();
    const dir = await taskDir(home, "w-bbbbbbbb");
    await writeFile(path.join(dir, "report.md"), "r");
    expect(await findPlanPage(home, "w-bbbbbbbb")).toBeNull();
    expect(await findPlanPage(home, "w-cccccccc")).toBeNull();
  });

  it("does not follow a link to a file outside the folder, or look in sub folders", async () => {
    const home = await newHome();
    const dir = await taskDir(home);
    const outside = path.join(await tempDir(), "secret.html");
    await writeFile(outside, "<p>not yours</p>");
    await symlink(outside, path.join(dir, "link.html"));
    await mkdir(path.join(dir, "sub"));
    await writeFile(path.join(dir, "sub", "deep.html"), "<p>deep</p>");
    expect(await findPlanPage(home, "w-aaaaaaaa")).toBeNull();
  });

  it("accepts a task folder that is a link, and does not climb out with dots", async () => {
    const home = await newHome();
    const data = path.join(firstmateHome(home), "data");
    await mkdir(data, { recursive: true });
    const elsewhere = await tempDir();
    await writeFile(path.join(elsewhere, "plan.html"), "<p>x</p>");
    await symlink(elsewhere, path.join(data, "w-dddddddd-plan"));
    // A link as the folder resolves to the other place, and a file in it is a regular file of that place: the folder is the scout's own, so this is the one case that is allowed.
    expect(await findPlanPage(home, "w-dddddddd")).not.toBeNull();
    expect(await findPlanPage(home, "../../..")).toBeNull();
  });
});

describe("reading what lavish-axi prints", () => {
  it("takes the address of an opened session", () => {
    expect(parseLavishOutput(OPENED)).toEqual({ ok: true, url: URL_OK });
  });

  it("does not use the address of a session the user ended, and gives lavish's own reason", () => {
    const r = parseLavishOutput(REFUSED);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("ended this Lavish Editor session");
  });

  it("rejects addresses that are not a local session", () => {
    for (const url of [
      "https://127.0.0.1:4387/session/70054418a0d21528",
      "http://evil.example/session/70054418a0d21528",
      "http://127.0.0.1.evil.example:4387/session/70054418a0d21528",
      "http://localhost:4387/session/70054418a0d21528",
      "http://127.0.0.1:4387/other/70054418a0d21528",
      "http://127.0.0.1:4387/session/70054418a0d21528/../x",
      "javascript:alert(1)",
    ]) {
      expect(parseLavishOutput(`session:\n  url: "${url}"\n  status: opened\n`).ok).toBe(false);
    }
    expect(parseLavishOutput("").ok).toBe(false);
  });
});

describe("opening a page with lavish-axi", () => {
  async function script(body: string) {
    const bin = path.join(await tempDir(), "lavish-axi");
    await writeFile(bin, `#!/bin/sh\n${body}\n`);
    await chmod(bin, 0o755);
    return bin;
  }

  it("runs the tool with the file as its only argument and returns the address", async () => {
    const out = path.join(await tempDir(), "args.txt");
    const bin = await script(`printf '%s\\n' "$@" > '${out}'\ncat <<'EOF'\n${OPENED}EOF`);
    expect(await openInLavish("/some/plan.html", { bin })).toBe(URL_OK);
    const { readFile } = await import("node:fs/promises");
    expect((await readFile(out, "utf8")).trim()).toBe("/some/plan.html");
  });

  it("passes the refusal on and never asks for a reopen", async () => {
    const bin = await script(`cat <<'EOF'\n${REFUSED}EOF`);
    await expect(openInLavish("/some/plan.html", { bin })).rejects.toThrow(/ended this Lavish Editor session/);
  });

  it("fails clearly when the tool is missing or fails", async () => {
    await expect(openInLavish("/some/plan.html", { bin: "/nonexistent/lavish-axi" })).rejects.toThrow(/lavish-axi failed/);
    const bin = await script(`echo boom >&2\nexit 3`);
    await expect(openInLavish("/some/plan.html", { bin })).rejects.toThrow(/boom/);
  });

  it("gives up when the tool never answers", async () => {
    const bin = await script(`sleep 30`);
    await expect(openInLavish("/some/plan.html", { bin, timeoutMs: 300 })).rejects.toThrow();
  });
});

const POLL_HEAD = "session:\n  file: /x/plan.html\n  status: feedback\n  session_ended: false\n";
const POLL_APPROVED = `${POLL_HEAD.replace("false", "true")}  ended_by: user\nprompts[1]{uid,prompt,selector,tag,text}:\n  "",approved,"",message,Freeform message\nnext_step: Stop polling.\n`;

describe("reading what lavish-axi poll printed", () => {
  it("reads an approval the person sent, and that the session ended with it", () => {
    const r = parsePollOutput(POLL_APPROVED);
    expect(r).toEqual({ kind: "feedback", ended: true, prompts: [{ text: "approved", selector: "" }] });
    if (r.kind === "feedback") expect(isApproval(r.prompts)).toBe(true);
  });

  it("reads comments, with commas and quotes inside a value and the part of the page they point at", () => {
    const out = `${POLL_HEAD}prompts[2]{uid,prompt,selector,tag,text}:\n  "","Drop step 3\\, it is risky","",message,Freeform message\n  u2,"Use a table, not prose",section.risks,annotation,Selected\n`;
    const r = parsePollOutput(out);
    expect(r).toEqual({
      kind: "feedback",
      ended: false,
      prompts: [
        { text: "Drop step 3, it is risky", selector: "" },
        { text: "Use a table, not prose", selector: "section.risks" },
      ],
    });
    if (r.kind === "feedback") {
      expect(isApproval(r.prompts)).toBe(false);
      expect(feedbackText(r.prompts)).toBe('- Drop step 3, it is risky\n- About "section.risks": Use a table, not prose');
    }
  });

  it("is an approval only when approved is all the person said", () => {
    expect(isApproval([{ text: "Approved.", selector: "" }])).toBe(true);
    expect(isApproval([{ text: "approved", selector: "h1" }])).toBe(false);
    expect(isApproval([{ text: "approved, but drop step 3", selector: "" }])).toBe(false);
    expect(isApproval([{ text: "approved", selector: "" }, { text: "also this", selector: "" }])).toBe(false);
    expect(isApproval([])).toBe(false);
  });

  it("stops listening on anything that is not feedback, so output it does not understand can never approve", () => {
    for (const out of ["", "status: browser_disconnected\n", "session:\n  status: waiting\n", "error: LISTENER_REPLACED\n", "approved\n"]) {
      expect(parsePollOutput(out)).toEqual({ kind: "stopped" });
    }
    expect(parsePollOutput(`${POLL_HEAD}next_step: nothing\n`)).toEqual({ kind: "feedback", ended: false, prompts: [] });
  });
});
