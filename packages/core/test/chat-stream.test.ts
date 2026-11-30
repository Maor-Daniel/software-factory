import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type ChatEvent, StreamParser } from "../src";

const FIXTURE = path.resolve(__dirname, "../../../fixtures/claude-stream.ok.jsonl");
const lines = (text: string) => text.split("\n").filter((l) => l.trim() !== "");

function parseAll(input: string[]): { events: ChatEvent[]; parser: StreamParser } {
  const parser = new StreamParser();
  return { events: input.flatMap((l) => parser.parse(l)), parser };
}

describe("StreamParser", () => {
  it("starts a new paragraph for the words said after a tool ran, and not before the first words", () => {
    const delta = (text: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    const textStart = JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text", text: "" } } });
    const { events } = parseAll([textStart, delta("I will write it."), textStart, delta("Done.")]);
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("I will write it.\n\nDone.");
  });

  it("reads a real captured run: session, streamed text once, limit, then done with cost", () => {
    const { events, parser } = parseAll(lines(readFileSync(FIXTURE, "utf8")));
    expect(events.map((e) => e.type)).toEqual(["session", "status", "text", "limit", "done"]);
    expect(events[0]).toMatchObject({ type: "session", session_id: "8f430ac5-69a3-4adc-92ac-135a4d1e1ca7" });
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "ok" }]);
    expect(events.find((e) => e.type === "limit")).toMatchObject({ status: "allowed", kind: "five_hour" });
    expect(events.at(-1)).toMatchObject({ type: "done", stop_reason: "end_turn", output_tokens: 4 });
    expect((events.at(-1) as { cost_usd: number }).cost_usd).toBeGreaterThan(0);
    expect(parser.hadText).toBe(true);
  });

  it("ignores junk, blank, unknown and non-object lines", () => {
    const { events } = parseAll(["", "not json", "[1,2]", "42", '{"type":"brand_new_event","x":1}', '{"type":"stream_event"}', '{"type":"system","subtype":"commands_changed"}']);
    expect(events).toEqual([]);
  });

  it("uses the finished message when no partial text came", () => {
    const { events } = parseAll([
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Hello", total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 2 } }),
    ]);
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "Hello" }]);
    expect(events.at(-1)).toMatchObject({ type: "done", cost_usd: 0.5, input_tokens: 1 });
  });

  it("falls back to the result text when nothing else carried any", () => {
    const { events } = parseAll([JSON.stringify({ type: "result", is_error: false, result: "Only here" })]);
    expect(events).toEqual([
      { type: "text", text: "Only here" },
      { type: "done", cost_usd: null, input_tokens: null, output_tokens: null, stop_reason: null },
    ]);
  });

  it("does not repeat streamed text from the finished message", () => {
    const { events } = parseAll([
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hi" }] } }),
    ]);
    expect(events).toEqual([{ type: "text", text: "Hi" }]);
  });

  it("follows a tool from start to result, once", () => {
    const start = JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "Read" } } });
    const { events } = parseAll([
      start,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read" }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "secret file text" }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t9", is_error: true }] } }),
    ]);
    expect(events).toEqual([
      { type: "tool", id: "t1", name: "Read", status: "running" },
      { type: "tool", id: "t1", name: "Read", status: "done" },
    ]);
    // What a tool read is never passed on.
    expect(JSON.stringify(events)).not.toContain("secret file text");
  });

  it("marks a failed tool", () => {
    const { events } = parseAll([
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "WebFetch" }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true }] } }),
    ]);
    expect(events.at(-1)).toEqual({ type: "tool", id: "a", name: "WebFetch", status: "failed" });
  });

  it("turns an error result into an error and no done", () => {
    const { events } = parseAll([JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "Credit balance is too low" })]);
    expect(events).toEqual([{ type: "error", code: "chat-failed", message: "Credit balance is too low" }]);
  });

  it("reads the reason of a real failed run from the errors list", () => {
    const { events } = parseAll(lines(readFileSync(path.resolve(__dirname, "../../../fixtures/claude-stream.error-resume.jsonl"), "utf8")));
    expect(events.at(-1)).toEqual({ type: "error", code: "chat-failed", message: "No conversation found with session ID: 00000000-0000-4000-8000-000000000000" });
    expect(events.some((e) => e.type === "done")).toBe(false);
  });

  it("gives a plain message for an error result with no text", () => {
    const { events } = parseAll([JSON.stringify({ type: "result", is_error: true })]);
    expect(events[0]).toMatchObject({ type: "error", message: "Claude Code stopped with an error" });
  });

  it("ignores what a subagent says", () => {
    const { events } = parseAll([
      JSON.stringify({ type: "stream_event", parent_tool_use_id: "x", event: { type: "content_block_delta", delta: { type: "text_delta", text: "inner" } } }),
    ]);
    expect(events).toEqual([]);
  });
});
