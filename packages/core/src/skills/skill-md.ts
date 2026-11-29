import { parse } from "yaml";

export interface SkillMeta {
  name: string | null;
  description: string | null;
  /** Empty when SKILL.md is usable as a skill. */
  problems: string[];
  /** False when the frontmatter says `user-invocable: false`: Claude may use it, but a person cannot call it with a slash. */
  userInvocable?: boolean;
}

export const MAX_SKILL_MD_BYTES = 256 * 1024;

/** Check the YAML frontmatter every skill needs: a name (matching its folder) and a description. */
export function parseSkillMd(text: string, expectedName?: string): SkillMeta {
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text.replace(/\r\n/g, "\n"));
  if (!match) {
    return { name: null, description: null, problems: ["SKILL.md needs YAML frontmatter between --- lines"] };
  }

  let front: unknown;
  try {
    front = parse(match[1] as string);
  } catch (err) {
    const first = (err as Error).message.split("\n")[0] ?? "parse error";
    return {
      name: null,
      description: null,
      problems: [`frontmatter is not valid YAML: ${first}. Wrap values that contain a colon in quotes`],
    };
  }
  if (front === null || typeof front !== "object" || Array.isArray(front)) {
    return { name: null, description: null, problems: ["frontmatter must be a YAML mapping"] };
  }

  const fields = front as Record<string, unknown>;
  const name = typeof fields.name === "string" && fields.name.trim() !== "" ? fields.name.trim() : null;
  const description =
    typeof fields.description === "string" && fields.description.trim() !== "" ? fields.description.trim() : null;

  const problems: string[] = [];
  if (!name) problems.push("frontmatter is missing a name");
  if (!description) problems.push("frontmatter is missing a description");
  if (name && expectedName !== undefined && name !== expectedName) {
    problems.push(`frontmatter name "${name}" does not match the folder name "${expectedName}"`);
  }
  return { name, description, problems, userInvocable: fields["user-invocable"] !== false };
}
