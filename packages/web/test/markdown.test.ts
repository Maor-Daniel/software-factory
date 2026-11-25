import { describe, expect, it } from "vitest";
import { type Block, type Inline, parseInline, parseMarkdown, safeHref } from "../src/markdown";

const text = (s: string): Inline => ({ t: "text", text: s });
const inline = (s: string) => parseInline(s);

/** Everything a tree says, as plain text, so a test can see what a person would read. */
function plain(nodes: Inline[]): string {
  return nodes.map((n) => (n.t === "text" || n.t === "code" ? n.text : plain(n.children))).join("");
}

describe("safeHref", () => {
  it("lets through web and mail addresses, written the way a browser would", () => {
    expect(safeHref("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(safeHref("http://example.com")).toBe("http://example.com/");
    expect(safeHref("mailto:me@example.com")).toBe("mailto:me@example.com");
    expect(safeHref("  https://example.com  ")).toBe("https://example.com/");
  });
  it("refuses anything that could run, load or reach somewhere else", () => {
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\nscript:alert(1)", "data:text/html,<script>1</script>", "vbscript:x", "file:///etc/passwd", "ftp://example.com", "//evil.example/x", "/relative/path", "#anchor", "", "   ", "https://exa mple.com", "blob:https://x/y", "https://\u0000evil.example", "jav&#x61;script:alert(1)", "tel:123"]) {
      expect(safeHref(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("inline", () => {
  it("reads code, emphasis, strong text and deleted text, nested", () => {
    expect(inline("a `b` c")).toEqual([text("a "), { t: "code", text: "b" }, text(" c")]);
    expect(inline("**bold** and *em* and ~~gone~~")).toEqual([{ t: "strong", children: [text("bold")] }, text(" and "), { t: "em", children: [text("em")] }, text(" and "), { t: "del", children: [text("gone")] }]);
    expect(inline("__bold__ _em_")).toEqual([{ t: "strong", children: [text("bold")] }, text(" "), { t: "em", children: [text("em")] }]);
    expect(inline("**bold *and em***")).toEqual([{ t: "strong", children: [text("bold "), { t: "em", children: [text("and em")] }] }]);
  });

  it("keeps what is inside code exactly as it is, and code with backticks in it", () => {
    expect(inline("`**not bold** <b>`")).toEqual([{ t: "code", text: "**not bold** <b>" }]);
    expect(inline("`` a ` b ``")).toEqual([{ t: "code", text: "a ` b" }]);
    expect(inline("`unclosed")).toEqual([text("`unclosed")]);
    expect(plain(inline("a `x_y_z` b"))).toBe("a x_y_z b");
  });

  it("does not take a mark that has nothing to close it, or one in the middle of a word", () => {
    for (const s of ["2 * 3 * 4", "snake_case_name", "a_b_c and d_e", "a_b_ c", "snake_case_ x", "**unclosed", "*", "**", "__", "_ _", "a * b", "~~ not ~~"]) {
      expect(plain(inline(s)), s).toBe(s);
      expect(inline(s).every((n) => n.t === "text"), s).toBe(true);
    }
  });

  it("reads a backslash as an escape for a mark, and leaves it alone before anything else", () => {
    expect(inline("\\*not em\\* and \\`not code\\`")).toEqual([text("*not em* and `not code`")]);
    expect(inline("path\\to\\file")).toEqual([text("path\\to\\file")]);
  });

  it("makes a link from a web address, with its text read as text with marks, and shows any other address as plain text", () => {
    expect(inline("see [the **docs**](https://example.com/x) now")).toEqual([text("see "), { t: "link", href: "https://example.com/x", children: [text("the "), { t: "strong", children: [text("docs")] }] }, text(" now")]);
    expect(inline("[a](https://example.com \"title\")")).toEqual([{ t: "link", href: "https://example.com/", children: [text("a")] }]);
    expect(inline("[a](<https://example.com/x y>)")).toEqual([text("a")]); // a space cannot go in an address
    expect(inline("[x](https://en.wikipedia.org/wiki/A_(b))")).toEqual([{ t: "link", href: "https://en.wikipedia.org/wiki/A_(b)", children: [text("x")] }]);
    for (const bad of ["[click](javascript:alert(1))", "[click](JAVASCRIPT:alert(1))", "[click](data:text/html;base64,AAAA)", "[click](//evil.example)", "[click](/local)", "[click]( javascript:alert(1) )"]) {
      const nodes = inline(bad);
      expect(nodes.some((n) => n.t === "link"), bad).toBe(false);
      expect(plain(nodes), bad).toBe("click");
    }
    expect(inline("<https://example.com/a>")).toEqual([{ t: "link", href: "https://example.com/a", children: [text("https://example.com/a")] }]);
    expect(inline("<javascript:alert(1)>")).toEqual([text("<javascript:alert(1)>")]);
  });

  it("shows a picture as its description and never as something to fetch", () => {
    expect(inline("![a diagram](https://tracker.example/pixel.png)")).toEqual([text("[image: a diagram]")]);
    expect(inline("![](https://tracker.example/pixel.png)")).toEqual([text("[image]")]);
    for (const n of parseMarkdown("![x](https://tracker.example/p.png)\n\n[![badge](https://img.example/b.svg)](https://example.com)").flatMap((b) => (b.t === "paragraph" ? b.children : []))) {
      expect(JSON.stringify(n)).not.toContain("img.example/b.svg\"");
    }
  });

  it("shows HTML as the text it is", () => {
    const nodes = inline("<script>alert(1)</script> <img src=x onerror=alert(1)> <b>x</b>");
    expect(nodes.every((n) => n.t === "text")).toBe(true);
    expect(plain(nodes)).toBe("<script>alert(1)</script> <img src=x onerror=alert(1)> <b>x</b>");
  });
});

describe("blocks", () => {
  const blocks = (s: string): Block[] => parseMarkdown(s);

  it("reads headings, paragraphs and rules", () => {
    const got = blocks("# Title\n\nFirst line\nsecond line\n\n## Sub ##\n\n---\n\n###### Six\n\n####### seven");
    expect(got.map((b) => b.t)).toEqual(["heading", "paragraph", "heading", "rule", "heading", "paragraph"]);
    expect(got[0]).toMatchObject({ t: "heading", level: 1, children: [text("Title")] });
    expect(got[1]).toMatchObject({ t: "paragraph", children: [text("First line second line")] });
    expect(got[2]).toMatchObject({ level: 2, children: [text("Sub")] });
    expect(got[4]).toMatchObject({ level: 6 });
    expect(plain((got[5] as { children: Inline[] }).children)).toBe("####### seven");
  });

  it("reads fenced code as it is, with its language, and an unclosed fence runs to the end", () => {
    expect(blocks("```ts\nconst a = 1;\n\n  indented <b>\n```\nafter")).toEqual([{ t: "code", lang: "ts", text: "const a = 1;\n\n  indented <b>" }, { t: "paragraph", children: [text("after")] }]);
    expect(blocks("~~~\n# not a heading\n~~~")).toEqual([{ t: "code", lang: "", text: "# not a heading" }]);
    expect(blocks("````\n```\ninner\n```\n````")).toEqual([{ t: "code", lang: "", text: "```\ninner\n```" }]);
    expect(blocks("```\nnever closed\nstill code")).toEqual([{ t: "code", lang: "", text: "never closed\nstill code" }]);
  });

  it("reads lists, with items that run on, nest, hold code and carry on after a blank line", () => {
    const got = blocks("- one\n- two\n  carries on\n  - nested a\n  - nested b\n- three\n\n1. first\n2. second\n\n3) numbered from three");
    expect(got.map((b) => b.t)).toEqual(["list", "list", "list"]);
    const first = got[0] as Extract<Block, { t: "list" }>;
    expect(first.ordered).toBe(false);
    expect(first.items).toHaveLength(3);
    expect(plain((first.items[1]?.[0] as { children: Inline[] }).children)).toBe("two carries on");
    expect(first.items[1]?.[1]).toMatchObject({ t: "list", ordered: false });
    expect((first.items[1]?.[1] as Extract<Block, { t: "list" }>).items).toHaveLength(2);
    expect(got[1]).toMatchObject({ ordered: true, start: 1 });
    expect(got[2]).toMatchObject({ ordered: true, start: 3 });

    const loose = blocks("- item\n\n  ```sh\n  npm test\n  ```\n\n- next") as [Extract<Block, { t: "list" }>];
    expect(loose[0].items).toHaveLength(2);
    expect(loose[0].items[0]?.map((b) => b.t)).toEqual(["paragraph", "code"]);
    // A different bullet starts another list.
    expect(blocks("- a\n- b\n+ c").map((b) => b.t)).toEqual(["list", "list"]);
    expect((blocks("- a\n- b\n- c")[0] as Extract<Block, { t: "list" }>).items).toHaveLength(3);
  });

  it("reads quotes, which can hold other blocks", () => {
    const got = blocks("> # Quoted\n> text\n>\n> - item") as [Extract<Block, { t: "quote" }>];
    expect(got[0].blocks.map((b) => b.t)).toEqual(["heading", "paragraph", "list"]);
  });

  it("reads tables, with their alignment, short rows and escaped bars", () => {
    const got = blocks("| Name | Count | Note |\n|:--|--:|:-:|\n| a | 1 | x \\| y |\n| b |\n\nafter") as [Extract<Block, { t: "table" }>, Block];
    expect(got[0].align).toEqual(["left", "right", "center"]);
    expect(got[0].head.map(plain)).toEqual(["Name", "Count", "Note"]);
    expect(got[0].rows.map((r) => r.map(plain))).toEqual([["a", "1", "x | y"], ["b", "", ""]]);
    expect(got[1].t).toBe("paragraph");
    // Two bars and a line of dashes below are not a table when the columns do not match.
    expect(blocks("a | b\n--|--|--\n").some((b) => b.t === "table")).toBe(false);
    expect(blocks("just a | in text\nnext line").map((b) => b.t)).toEqual(["paragraph"]);
  });

  it("reads the frontmatter at the top of a skill as its own block, and only at the very top", () => {
    const got = blocks("---\nname: my-skill\ndescription: \"Use when: asked\"\nlong: first\n  second\n---\n\n# Body\n");
    expect(got[0]).toEqual({ t: "frontmatter", entries: [{ key: "name", value: "my-skill" }, { key: "description", value: "Use when: asked" }, { key: "long", value: "first second" }] });
    expect(got[1]).toMatchObject({ t: "heading" });
    expect(blocks("text\n\n---\nname: x\n---\n").some((b) => b.t === "frontmatter")).toBe(false);
    expect(blocks("---\nnever closed\n").some((b) => b.t === "frontmatter")).toBe(false);
  });

  it("reads Windows line endings and tabs the same as any other", () => {
    expect(blocks("# A\r\n\r\n- x\r\n\t- y\r\n")).toEqual(blocks("# A\n\n- x\n    - y\n"));
  });

  it("never turns text into anything but plain data: no markup, no script and no style can come out of it", () => {
    const evil = "# <img src=x onerror=alert(1)>\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) ![y](javascript:alert(2))\n\n```html\n<script>alert(3)</script>\n```\n\n| <b>a</b> |\n|--|\n| <i>b</i> |\n";
    const json = JSON.stringify(parseMarkdown(evil));
    // The tree has only the node types above, and the dangerous text is in strings that are drawn as text.
    expect(json).not.toMatch(/"href":"javascript/i);
    const kinds = new Set<string>();
    JSON.stringify(parseMarkdown(evil), (k, v) => {
      if (k === "t") kinds.add(v);
      return v;
    });
    expect([...kinds].sort()).toEqual(["code", "heading", "link", "paragraph", "table", "text"].filter((k) => kinds.has(k)));
    expect([...kinds].every((k) => ["code", "heading", "paragraph", "table", "text", "link", "strong", "em", "del", "quote", "list", "rule", "frontmatter"].includes(k))).toBe(true);
    expect(json).not.toContain('"href"');
  });
});

describe("hostile input", () => {
  it("handles deep nesting, long runs and unbalanced marks quickly, and never throws", () => {
    const nasty = [
      "[".repeat(5000),
      "[a](".repeat(2000),
      "*".repeat(10000),
      "**_".repeat(3000),
      "`".repeat(5000),
      `${"> ".repeat(500)}deep`,
      `${"> ".repeat(20000)}deep`,
      Array.from({ length: 500 }, (_, i) => `${"  ".repeat(i % 20)}- item`).join("\n"),
      `${"- ".repeat(300)}x`,
      "|".repeat(5000),
      `|${"a|".repeat(3000)}\n|${"-|".repeat(3000)}\n|${"b|".repeat(3000)}`,
      "![".repeat(3000),
      "<".repeat(5000),
      "\\".repeat(5001),
      "a\n".repeat(20000),
      `${"[".repeat(500)}x${"](https://a.example)".repeat(500)}`,
      `${"[".repeat(10000)}x${"](https://a.example)".repeat(10000)}`,
      `${"*a ".repeat(4000)}b${" a*".repeat(4000)}`,
      `${"_x ".repeat(4000)}y${" x_".repeat(4000)}`,
    ];
    for (const s of nasty) {
      const t0 = performance.now();
      expect(() => parseMarkdown(s)).not.toThrow();
      expect(performance.now() - t0, s.slice(0, 20)).toBeLessThan(2000);
    }
  });

  it("survives random text made of the characters that mean something, and only ever makes known kinds of node", () => {
    const alphabet = ["*", "_", "`", "[", "]", "(", ")", "!", "#", ">", "-", "|", ":", "\n", " ", "  ", "\t", "\\", "~", "<", ">", "a", "1.", "https://x.example", "```", "---"];
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const allowed = new Set(["text", "code", "strong", "em", "del", "link", "heading", "paragraph", "quote", "list", "rule", "table", "frontmatter"]);
    for (let n = 0; n < 400; n++) {
      const s = Array.from({ length: 5 + Math.floor(rnd() * 120) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
      let tree: Block[] = [];
      expect(() => {
        tree = parseMarkdown(s);
      }, JSON.stringify(s)).not.toThrow();
      // Whatever came out is made of the known kinds of node, and every address in it is one that is safe to follow.
      JSON.stringify(tree, (k, v) => {
        if (k === "t") expect(allowed.has(v), `${v} from ${JSON.stringify(s)}`).toBe(true);
        if (k === "href") expect(safeHref(v), `${v} from ${JSON.stringify(s)}`).toBe(v);
        return v;
      });
    }
  });
});
