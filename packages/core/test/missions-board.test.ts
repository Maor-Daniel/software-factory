import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BOARD_URL, findBoard, parseSource } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const TASK = "w-0a1b2c3d-plan";
const ID = "0bd6e5b739cdc365";
const PAGE = "/work/scratch/lav/plan.html";

/** What firstmate writes when a worker arms a board. The paths are made up. */
const source = (over: { adapter?: string; task?: string; argv?: string[] } = {}) =>
  [
    `adapter=${over.adapter ?? "lavish"}`,
    "kind=task-owned",
    `owner_task=${over.task ?? TASK}`,
    `argc=${(over.argv ?? ["/fm/bin/fm-procevent-lavish.sh", "poll", PAGE]).length}`,
    "argv:",
    ...(over.argv ?? ["/fm/bin/fm-procevent-lavish.sh", "poll", PAGE]),
    "",
  ].join("\n");

const session = (over: Record<string, unknown> = {}) => ({
  file: PAGE,
  url: `http://127.0.0.1:4387/session/${ID}?token=x#top`,
  status: "open",
  updated_at: "2026-11-26T14:00:00.000Z",
  prompts: [{ text: "notes the person sent" }],
  ...over,
});

async function setup(opts: { sources?: Record<string, string>; sessions?: Record<string, unknown> | null; stateText?: string } = {}) {
  const base = await tempDir();
  const fmHome = path.join(base, "fm-home");
  const lavishDir = path.join(base, "home", ".lavish-axi");
  await mkdir(path.join(fmHome, "state", "procevent"), { recursive: true });
  await mkdir(lavishDir, { recursive: true });
  for (const [name, text] of Object.entries(opts.sources ?? { [`lavish-${ID}.source`]: source() })) {
    await writeFile(path.join(fmHome, "state", "procevent", name), text);
  }
  if (opts.stateText !== undefined) await writeFile(path.join(lavishDir, "state.json"), opts.stateText);
  else if (opts.sessions !== null) await writeFile(path.join(lavishDir, "state.json"), JSON.stringify({ sessions: opts.sessions ?? { a: session() } }));
  const env = { HOME: path.join(base, "home") };
  return { base, fmHome, lavishDir, env, find: (task = TASK, e: NodeJS.ProcessEnv = env) => findBoard({ fmHome, task, env: e }) };
}

describe("parseSource", () => {
  it("reads the adapter, the owning task and the page out of what firstmate wrote", () => {
    expect(parseSource(source())).toEqual({ adapter: "lavish", task: TASK, page: PAGE });
  });

  it("finds the page among other arguments, and ignores an argument that is not an absolute page", () => {
    const argv = ["/fm/bin/fm-procevent-lavish.sh", "poll", PAGE, "--agent-reply-file", "/tmp/reply.txt"];
    expect(parseSource(source({ argv })).page).toBe(PAGE);
    expect(parseSource(source({ argv: ["x.sh", "poll", "relative/plan.html"] })).page).toBeNull();
    expect(parseSource(source({ argv: ["x.sh", "poll", "/work/notes.txt"] })).page).toBeNull();
  });

  it("gives nothing for text that is not a record, and does not take a field from inside the argument list", () => {
    expect(parseSource("")).toEqual({ adapter: null, task: null, page: null });
    expect(parseSource("garbage\nmore garbage")).toEqual({ adapter: null, task: null, page: null });
    const sneaky = source({ argv: ["/fm/bin/x.sh", "owner_task=w-ffffffff-plan", "adapter=other", PAGE] });
    expect(parseSource(sneaky)).toMatchObject({ adapter: "lavish", task: TASK });
  });
});

describe("BOARD_URL", () => {
  it("accepts only a local Lavish address", () => {
    expect(BOARD_URL.test(`http://127.0.0.1:4387/session/${ID}`)).toBe(true);
    for (const bad of [
      `https://127.0.0.1:4387/session/${ID}`,
      `http://localhost:4387/session/${ID}`,
      `http://127.0.0.1.evil.example:4387/session/${ID}`,
      `http://evil.example/http://127.0.0.1:4387/session/${ID}`,
      `http://user@127.0.0.1:4387/session/${ID}`,
      `http://127.0.0.1:4387/session/${ID}/extra`,
      `http://127.0.0.1:4387/session/${ID.toUpperCase()}`,
      `http://127.0.0.1:4387/session/`,
      `http://127.0.0.1:4387/${ID}`,
      `http://127.0.0.1/session/${ID}`,
      `http://127.0.0.1:4387/session/${ID}\\njavascript:alert(1)`,
      `javascript:alert(1)`,
      "",
    ]) {
      expect(BOARD_URL.test(bad), bad).toBe(false);
    }
  });
});

describe("findBoard", () => {
  it("finds the open page the task armed, with the address and the page's name, and drops anything after the address", async () => {
    const ctx = await setup();
    expect(await ctx.find()).toEqual({ url: `http://127.0.0.1:4387/session/${ID}`, page: "plan.html" });
  });

  it("finds nothing for another task, or when the record is not Lavish's", async () => {
    const ctx = await setup();
    expect(await ctx.find("w-ffffffff-plan")).toBeNull();
    const other = await setup({ sources: { [`lavish-${ID}.source`]: source({ adapter: "other" }) } });
    expect(await other.find()).toBeNull();
  });

  it("finds nothing for a page that is not open, or a session of a different page", async () => {
    for (const sessions of [
      { a: session({ status: "ended" }) },
      { a: session({ status: "closed" }) },
      { a: session({ status: undefined }) },
      { a: session({ file: "/work/scratch/lav/other.html" }) },
      { a: session({ file: 42 }) },
      { a: session({ url: 42 }) },
    ]) {
      const ctx = await setup({ sessions });
      expect(await ctx.find(), JSON.stringify(sessions).slice(0, 60)).toBeNull();
    }
  });

  it("matches the page by its path, however the path is written", async () => {
    const ctx = await setup({ sessions: { a: session({ file: "/work/scratch/./lav/../lav/plan.html" }) } });
    expect(await ctx.find()).toMatchObject({ page: "plan.html" });
  });

  it("matches the page when firstmate's record writes its path in a roundabout way too", async () => {
    const ctx = await setup({ sources: { [`lavish-${ID}.source`]: source({ argv: ["/fm/bin/x.sh", "poll", "/work/scratch/./lav/../lav/plan.html"] }) } });
    expect(await ctx.find()).toMatchObject({ page: "plan.html" });
  });

  it("never hands back an address that is not a local Lavish one, even when the session says so", async () => {
    for (const url of ["https://evil.example/session/" + ID, `http://127.0.0.1.evil.example:4387/session/${ID}`, "javascript:alert(1)", `http://127.0.0.1:4387/session/${ID}/x`, ""]) {
      const ctx = await setup({ sessions: { a: session({ url }) } });
      expect(await ctx.find(), url).toBeNull();
    }
  });

  it("takes the most recently updated of several open pages the task armed", async () => {
    const second = "/work/scratch/lav/plan-2.html";
    const ctx = await setup({
      sources: {
        [`lavish-${ID}.source`]: source(),
        "lavish-aaaa1111bbbb2222.source": source({ argv: ["/fm/bin/x.sh", "poll", second] }),
      },
      sessions: {
        a: session({ updated_at: "2026-11-26T14:00:00.000Z" }),
        b: session({ file: second, url: "http://127.0.0.1:4387/session/aaaa1111bbbb2222", updated_at: "2026-11-26T15:00:00.000Z" }),
        c: session({ file: second, url: "http://127.0.0.1:4387/session/cccc3333dddd4444", updated_at: "2026-11-26T13:00:00.000Z" }),
      },
    });
    expect(await ctx.find()).toEqual({ url: "http://127.0.0.1:4387/session/aaaa1111bbbb2222", page: "plan-2.html" });
  });

  it("finds nothing when there is nothing to read, or what there is cannot be read", async () => {
    expect(await (await setup({ sessions: null })).find()).toBeNull(); // Lavish has no session file
    expect(await (await setup({ stateText: "not json" })).find()).toBeNull();
    expect(await (await setup({ stateText: "null" })).find()).toBeNull();
    expect(await (await setup({ stateText: JSON.stringify({ sessions: "x" }) })).find()).toBeNull();
    expect(await (await setup({ stateText: JSON.stringify({ sessions: { a: null, b: 7, c: "s" } }) })).find()).toBeNull();
    expect(await (await setup({ sources: {} })).find()).toBeNull(); // nothing was armed

    const base = await tempDir();
    expect(await findBoard({ fmHome: path.join(base, "no-such-home"), task: TASK, env: { HOME: base } })).toBeNull();
  });

  it("ignores files in the record folder that are not a Lavish board's record", async () => {
    for (const name of ["notes.txt", "other.source", "lavish-xyz.source", "lavish-.source", `lavish-${ID}.last-launch`, `lavish-${ID}.source.bak`, `x-lavish-${ID}.source`]) {
      const ctx = await setup({ sources: { [name]: source() } });
      expect(await ctx.find(), name).toBeNull();
    }
    const ok = await setup({ sources: { [`lavish-${ID}.source`]: source(), "notes.txt": source() } });
    expect(await ok.find()).toMatchObject({ page: "plan.html" });
  });

  it("uses the folder LAVISH_AXI_STATE_DIR names, as Lavish does, and the home folder's otherwise", async () => {
    const ctx = await setup({ sessions: null });
    const elsewhere = path.join(ctx.base, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, "state.json"), JSON.stringify({ sessions: { a: session() } }));
    expect(await ctx.find()).toBeNull();
    expect(await ctx.find(TASK, { ...ctx.env, LAVISH_AXI_STATE_DIR: elsewhere })).toMatchObject({ page: "plan.html" });
  });

  it("treats an empty LAVISH_AXI_STATE_DIR as not set, so the home folder's records are still read", async () => {
    const ctx = await setup();
    expect(await ctx.find(TASK, { ...ctx.env, LAVISH_AXI_STATE_DIR: "" })).toMatchObject({ page: "plan.html" });
  });

  it("does not read a record or a session file that is far larger than either ever is", async () => {
    const bigSource = await setup({ sources: { [`lavish-${ID}.source`]: source() + "x".repeat(70 * 1024) } });
    expect(await bigSource.find()).toBeNull();
    const bigState = await setup({ stateText: JSON.stringify({ sessions: { a: session() } }) + " ".repeat(17 * 1024 * 1024) });
    expect(await bigState.find()).toBeNull();
  });

  it("does not return the notes the person sent, or anything else the session holds", async () => {
    const ctx = await setup();
    const board = await ctx.find();
    expect(Object.keys(board ?? {}).sort()).toEqual(["page", "url"]);
    expect(JSON.stringify(board)).not.toContain("notes the person sent");
    expect(JSON.stringify(board)).not.toContain("token");
  });
});
