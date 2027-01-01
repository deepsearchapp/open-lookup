/** The cars that nobody should drive until their Takata air bag is repaired. */
export const TAKATA_LIST_URL = "https://www.nhtsa.gov/takata-recall-spotlight/do-not-drive-warning";
export const TAKATA_LIST_READ = "2027-01-01";

/**
 * The cars on that page whose recalls carry no such advice in NHTSA's data. The recalls of all others do.
 * The site refuses automated requests, so a person or an agent has to compare this list with the page.
 */
const TAKATA_LIST: Array<{ make: string; models: string[]; years: [first: number, last: number]; certain?: true }> = [
  { make: "ACURA", models: ["TL"], years: [2002, 2003] },
  { make: "ACURA", models: ["CL"], years: [2003, 2003] },
  { make: "HONDA", models: ["ACCORD", "CIVIC"], years: [2001, 2002] },
  { make: "HONDA", models: ["CR-V", "ODYSSEY"], years: [2002, 2002] },
  { make: "HONDA", models: ["PILOT"], years: [2003, 2003] },
  { make: "INFINITI", models: ["QX4"], years: [2002, 2003], certain: true },
  { make: "NISSAN", models: ["PATHFINDER"], years: [2002, 2004], certain: true },
  { make: "PONTIAC", models: ["VIBE"], years: [2003, 2004], certain: true },
  { make: "TOYOTA", models: ["COROLLA", "COROLLA MATRIX", "MATRIX"], years: [2003, 2004], certain: true },
];

/** Whether that page names all cars of a model and year, or only certain ones. */
export function takataAdvice(make: string, model: string, modelYear: string): "all" | "certain" | null {
  const entry = TAKATA_LIST.find(
    ({ make: listed, models, years: [first, last] }) =>
      listed === make.toUpperCase() && models.includes(model.toUpperCase()) && Number(modelYear) >= first && Number(modelYear) <= last,
  );
  if (!entry) return null;
  return entry.certain ? "certain" : "all";
}

// "Owners of these vehicles" are those of a model named before, and maybe not of this one.
const OWNERS = "\\b(?:owners?|customers?|drivers?|operators?)\\b(?! of (?:these|those|such)\\b)";
const NOT_DRIVE = new RegExp(
  `${OWNERS}[^.;]{0,90}?\\b(?:not (?:to )?drive|not be driven|stop driving)\\b(?! (?:with|in|at|over|faster|through)\\b)`,
  "i",
);
const PARK_OUTSIDE = new RegExp(`${OWNERS}[^.;]{0,120}?\\bpark\\b[^.;]{0,60}?\\b(?:outside|outdoors|away from)\\b`, "i");

/** The sentences that tell owners not to drive or to park outside. Some recalls say so without NHTSA's flag for it. */
export function adviceInText(texts: Array<string | null | undefined>): { doNotDrive: string | null; parkOutside: string | null } {
  const sentences = texts.flatMap((text) => text?.replace(/\s+/g, " ").trim().split(/(?<=[.!?]) /) ?? []);
  const say = (advice: RegExp): string | null => sentences.find((sentence) => advice.test(sentence)) ?? null;
  return { doNotDrive: say(NOT_DRIVE), parkOutside: say(PARK_OUTSIDE) };
}
