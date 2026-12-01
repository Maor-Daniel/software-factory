import { neutralizeForBrief } from "../pipeline/brief";

/** Text of another party as a block quote, with the headings and fences that could cut a brief short made harmless. It marks the text as data. */
export const quote = (text: string): string =>
  neutralizeForBrief(text)
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
