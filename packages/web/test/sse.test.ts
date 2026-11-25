import { describe, expect, it } from "vitest";
import { SseParser } from "../src/sse";

describe("SseParser", () => {
  it("parses complete messages and ignores keep-alive comments", () => {
    const p = new SseParser();
    expect(p.push(": hi\n\nevent: ready\ndata: {}\n\n")).toEqual([{ event: "ready", data: "{}" }]);
  });

  it("holds a partial message until the rest arrives, even mid-line", () => {
    const p = new SseParser();
    expect(p.push("event: task.sta")).toEqual([]);
    expect(p.push('tus\ndata: {"a":')).toEqual([]);
    expect(p.push("1}\n\nevent: ping\ndata: {}\n\n")).toEqual([
      { event: "task.status", data: '{"a":1}' },
      { event: "ping", data: "{}" },
    ]);
  });

  it("joins multi-line data, defaults the event name and handles CRLF", () => {
    const p = new SseParser();
    expect(p.push("data: a\r\ndata: b\r\n\r\n")).toEqual([{ event: "message", data: "a\nb" }]);
  });
});
