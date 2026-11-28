import type { KeyValueStore } from "./search-ui";

/** The same rules the server applies to a new project, said before the button is pressed. */

export const MAX_IDEA = 4000;
const PARENT_KEY = "factory.newProject.parent";

/** Why a new project cannot have this name, or null. */
export function newProjectNameProblem(name: string): string | null {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith(".git")
    ? null
    : "A project name starts with a letter or digit and has only letters, digits, dots, dashes and underscores, up to 100 of them.";
}

/** Why this idea cannot go into the README, or null. */
export function ideaProblem(idea: string): string | null {
  return idea.length > MAX_IDEA ? `Keep it under ${MAX_IDEA} characters. It can be said in more detail later.` : null;
}

/** What pressing the button does, in order, for the person to read first. */
export function startSteps(owner: string, name: string, parent: string): string[] {
  const folder = `${parent.replace(/\/+$/, "")}/${name}`;
  return [
    `Makes the new folder ${folder}, with a README.md and a .gitignore in it.`,
    "Runs git init on a branch called main, and makes one commit named First commit.",
    `Creates the private GitHub repository ${owner}/${name} and adds it as origin.`,
    "Pushes main to it, which publishes that first commit.",
    "Adds it as a project here.",
  ];
}

export function readParent(store: KeyValueStore | null): string {
  try {
    return store?.getItem(PARENT_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveParent(store: KeyValueStore | null, parent: string): void {
  try {
    store?.setItem(PARENT_KEY, parent);
  } catch {
    // A browser that will not store anything just forgets.
  }
}
