/** The cars that nobody should drive until their Takata air bag is repaired. */
export const TAKATA_LIST_URL = "https://www.nhtsa.gov/takata-recall-spotlight/do-not-drive-warning";
export const TAKATA_LIST_READ = "2027-01-01";

/**
 * The cars on that page, in its order, under the model names of NHTSA's VIN decoder.
 * The site refuses automated requests, so a person or an agent has to compare this list with the page.
 */
const TAKATA_LIST: Array<[make: string, names: string[], first: number, last: number, which?: "certain"]> = [
  ["ACURA", ["TL"], 2002, 2003],
  ["ACURA", ["CL"], 2003, 2003],
  ["BMW", ["323I", "323CI", "325I", "325CI", "325XI", "328I", "328CI", "330I", "330CI", "330XI", "M3", "M3CI"], 2000, 2005, "certain"],
  // The 2006 sedans and wagons are of the next generation, which isn't on the page.
  ["BMW", ["325CI", "330CI", "M3", "M3CI"], 2006, 2006, "certain"],
  ["BMW", ["525I", "528I", "530I", "540I", "M5"], 2000, 2003, "certain"],
  ["BMW", ["X5"], 2000, 2004, "certain"],
  ["CHRYSLER", ["ASPEN"], 2007, 2009],
  ["CHRYSLER", ["300", "300C"], 2005, 2015],
  ["DODGE", ["DAKOTA"], 2005, 2011],
  ["DODGE", ["MAGNUM"], 2005, 2010],
  ["DODGE", ["CHARGER"], 2005, 2015],
  ["DODGE", ["CHALLENGER"], 2005, 2014],
  ["DODGE", ["DURANGO"], 2004, 2009],
  ["DODGE", ["RAM", "RAM CHASSIS CAB"], 2003, 2008],
  // The page doesn't say "certain" here, but NHTSA has no such recall for the Ram 1500 of these years.
  ["DODGE", ["RAM", "RAM CHASSIS CAB"], 2009, 2010, "certain"],
  ["FORD", ["RANGER"], 2004, 2011, "certain"],
  ["FORD", ["GT"], 2005, 2006],
  ["FORD", ["MUSTANG"], 2005, 2014],
  ["FORD", ["FUSION"], 2006, 2012],
  ["LINCOLN", ["MKZ", "ZEPHYR"], 2006, 2012],
  ["MERCURY", ["MILAN"], 2006, 2012],
  ["FORD", ["EDGE"], 2007, 2010],
  ["LINCOLN", ["MKX"], 2007, 2010],
  ["HONDA", ["ACCORD", "CIVIC"], 2001, 2002],
  ["HONDA", ["CR-V", "ODYSSEY"], 2002, 2002],
  ["HONDA", ["PILOT"], 2003, 2003],
  ["INFINITI", ["QX4"], 2002, 2003, "certain"],
  ["JEEP", ["WRANGLER"], 2007, 2016],
  ["MAZDA", ["B-SERIES"], 2004, 2009, "certain"],
  ["MAZDA", ["MAZDA6"], 2003, 2013],
  ["MAZDA", ["MAZDASPEED6"], 2006, 2007],
  ["MAZDA", ["RX-8"], 2004, 2011],
  ["MAZDA", ["MPV"], 2004, 2006],
  ["MAZDA", ["CX-7"], 2007, 2012],
  ["MAZDA", ["CX-9"], 2007, 2015],
  ["MITSUBISHI", ["RAIDER"], 2006, 2009],
  ["NISSAN", ["SENTRA"], 2002, 2006, "certain"],
  ["NISSAN", ["PATHFINDER"], 2002, 2004, "certain"],
  ["PONTIAC", ["VIBE"], 2003, 2004, "certain"],
  ["TOYOTA", ["RAV4"], 2004, 2005, "certain"],
  ["TOYOTA", ["COROLLA", "COROLLA MATRIX", "MATRIX"], 2003, 2004, "certain"],
];

/** Whether that page names all cars of a model and year, or only certain ones. */
export function takataAdvice(make: string, model: string, modelYear: string): "all" | "certain" | null {
  const entry = TAKATA_LIST.find(
    ([listed, names, first, last]) =>
      listed === make.toUpperCase() && names.includes(model.toUpperCase()) && Number(modelYear) >= first && Number(modelYear) <= last,
  );
  return entry ? (entry[4] ?? "all") : null;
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
