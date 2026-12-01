import type { DeckMeta, DeckState, PlanSlide } from "@factory/core";
import { describe, expect, it } from "vitest";
import { editsFor, moveWithinStation, planChanged, planStats, sourceLabel, sourceState, stationsOf, toggleIncluded } from "../src/slide-plan-ui";
import { needsFromYou, stepsFor } from "../src/presentation-ui";

const slide = (id: string, chapter: string, over: Partial<PlanSlide> = {}): PlanSlide => ({ id, type: "content", title: id.toUpperCase(), chapter, sources: [], included: true, ...over });
const plan = [slide("a", "Opening"), slide("b", "Where we are"), slide("c", "Opening"), slide("d", ""), slide("e", "Where we are")];

describe("the plan as a journey", () => {
  it("makes a station of each chapter in the order they first appear, and puts unplaced slides last", () => {
    const stations = stationsOf(plan);
    expect(stations.map((s) => [s.name, s.slides.map((x) => x.slide.id)])).toEqual([["Opening", ["a", "c"]], ["Where we are", ["b", "e"]], ["", ["d"]]]);
    expect(stations[0]?.slides.map((x) => x.index)).toEqual([0, 2]);
    expect(stationsOf([slide("x", "A")]).at(-1)?.name).toBe("A");
  });

  it("moves a slide only among the slides of its own station", () => {
    expect(moveWithinStation(plan, "c", -1).map((s) => s.id)).toEqual(["c", "b", "a", "d", "e"]);
    expect(moveWithinStation(plan, "a", 1).map((s) => s.id)).toEqual(["c", "b", "a", "d", "e"]);
    expect(moveWithinStation(plan, "a", -1)).toBe(plan);
    expect(moveWithinStation(plan, "e", 1)).toBe(plan);
    expect(moveWithinStation(plan, "zzz", 1)).toBe(plan);
  });

  it("sends back the order and the slides that are out, and notices a change", () => {
    const edited = toggleIncluded(moveWithinStation(plan, "c", -1), "d");
    expect(editsFor(edited)).toEqual({ order: ["c", "b", "a", "d", "e"], excluded: ["d"] });
    expect(planChanged({ slides: plan }, plan)).toBe(false);
    expect(planChanged({ slides: plan }, edited)).toBe(true);
    expect(planChanged({ slides: plan }, toggleIncluded(toggleIncluded(plan, "a"), "a"))).toBe(false);
  });

  it("tells a chosen document from one that was not chosen, and a note from both", () => {
    const picks = [{ ref: "r-aaaa", path: "x/one.md" }, { ref: "r-bbbb" }];
    expect(sourceState("sources/documents/r-aaaa/x/one.md", picks)).toBe("document");
    expect(sourceState("sources/documents/r-aaaa/x/two.md", picks)).toBe("missing");
    expect(sourceState("sources/documents/r-bbbb/anything.png", picks)).toBe("document");
    expect(sourceState("sources/documents/r-cccc/x.md", picks)).toBe("missing");
    expect(sourceState("the person", picks)).toBe("other");
    expect(sourceState("sources/documents/r-aaaax/x/one.md", picks)).toBe("missing");
    expect(sourceLabel("sources/documents/r-aaaa/x/one.md")).toBe("one.md");
    expect(sourceLabel("the person")).toBe("the person");
  });

  it("counts what needs a look, leaving out slides that are out", () => {
    const slides = [slide("a", "x", { sources: ["sources/documents/r-zzzz/f.md"] }), slide("b", "x"), slide("c", "x", { included: false })];
    expect(planStats(slides, [])).toEqual({ total: 3, included: 2, unsourced: 1, missing: 1 });
  });
});

const deck = (over: Partial<DeckMeta> = {}): DeckMeta => ({ id: "i", slug: "s", company: "A", website: "", meeting: "", date: "", language: "en", conversation: "c", brand_approved: true, template_approved: true, created_at: "x", updated_at: "x", ...over });
const state = (stage: DeckState["stage"]): DeckState => ({ stage, files: [], versions: [], working: null });

describe("what the person is asked for", () => {
  it("lists the open gate, then the plan, then missing documents, and nothing while the worker works", () => {
    expect(needsFromYou(deck(), state("plan"), { type: "approve", question: "?", gate: "plan" }, false).map((n) => n.id)).toEqual(["gate-plan", "documents"]);
    expect(needsFromYou(deck(), state("plan"), null, false).map((n) => n.id)).toEqual(["plan", "documents"]);
    expect(needsFromYou(deck({ documents: [{ ref: "r-aaaa" }] }), state("content"), null, false)).toEqual([]);
    expect(needsFromYou(deck(), state("content"), { type: "documents", question: "?" }, false).map((n) => n.id)).toEqual(["documents-ask"]);
    expect(needsFromYou(deck(), state("brand"), { type: "text", question: "?" }, false)[0]?.id).toBe("question");
    expect(needsFromYou(deck(), state("plan"), null, true)).toEqual([]);
    expect(needsFromYou(deck({ conversation: null }), state("company"), null, false)).toEqual([]);
  });

  it("has a plan step between the template and the content", () => {
    expect(stepsFor("plan").map((s) => [s.id, s.state])).toEqual([["company", "done"], ["brand", "done"], ["template", "done"], ["plan", "current"], ["content", "todo"]]);
  });
});
