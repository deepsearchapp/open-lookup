/**
 * NHTSA files recalls and complaints under model names of its own, such as "C300", "SILVERADO 1500" or
 * "MODEL Y 5-SEAT". Its VIN decoder calls the same vehicles C-Class, Silverado and Model Y, and its API finds
 * nothing under a name it does not know.
 */
export interface NhtsaModel {
  make: string;
  model: string;
}

/** The fields of a decoded VIN that can turn up in a model name. */
export interface DecodedModel {
  Make?: string | null;
  Model?: string | null;
  Series?: string | null;
  Series2?: string | null;
  Trim?: string | null;
  Trim2?: string | null;
  BodyCabType?: string | null;
  ElectrificationLevel?: string | null;
}

export interface NhtsaComplaint {
  odiNumber?: number;
  dateComplaintFiled?: string;
  /** The first 11 characters, as the owner typed them. */
  vin?: string;
  components?: string;
  crash?: boolean;
  fire?: boolean;
  summary?: string;
  products?: Array<{ type?: string; productMake?: string; productModel?: string }>;
}

const words = (text: string | null | undefined): string[] => text?.toUpperCase().match(/[A-Z]+|\d+/g) ?? [];

/** 350 or 1500: the numbers that tell engines and sizes apart. */
const isSize = (word: string): boolean => /^\d{3,}$/.test(word);

/** Whether the first words of a name spell out another one: "CMAX HEV" starts with "C-Max". */
function startsWith(name: string[], start: string[]): boolean {
  const wanted = start.join("");
  let spelled = "";
  for (const word of name) {
    spelled += word;
    if (spelled.length >= wanted.length) return spelled === wanted;
  }
  return false;
}

export function uniqueModels(models: NhtsaModel[]): NhtsaModel[] {
  return [...new Map(models.map(({ make, model }) => [`${make} ${model}`.toUpperCase(), { make, model }])).values()];
}

/**
 * The names that can mean the decoded vehicle, the closest first. A name fits if the VIN explains every word of it:
 * "RX350" fits a Lexus RX with trim 350, while "MODEL Y 5-SEAT" is only possible for a Model Y.
 */
export function possibleModels(names: NhtsaModel[], decoded: DecodedModel): Array<NhtsaModel & { fits: boolean }> {
  const make = words(decoded.Make);
  const model = words(decoded.Model?.replace(/\([^)]*\)/g, " "));
  const series = words(decoded.Series);
  const known = new Set([
    ...model,
    ...series,
    ...[decoded.Series2, decoded.Trim, decoded.Trim2, decoded.BodyCabType, decoded.ElectrificationLevel].flatMap(words),
    ...(/super duty/i.test(decoded.Series ?? "") ? ["SD"] : []),
  ]);
  const sizeKnown = [...known].some(isSize);

  return uniqueModels(names)
    .flatMap((name) => {
      const all = words(name.model);
      const own = all.length > make.length && startsWith(all, make) ? all.slice(make.length) : all;
      const sizes = own.filter(isSize);
      if (sizeKnown && sizes.length > 0 && !sizes.some((size) => known.has(size))) return [];
      const unexplained = own.filter((word) => !known.has(word)).length;
      const extendsModel =
        startsWith(own, model) ||
        model.every((word) => own.includes(word)) ||
        // "3 SERIES GRAN COUPE" for a decoded 330i
        (series.at(-1) === "SERIES" && startsWith(own, series));
      if (unexplained > 0 && !extendsModel) return [];
      // "COROLLA" for a Corolla Cross is most likely another vehicle.
      const shorter = own.length < model.length && own.every((word) => model.includes(word));
      return [{ ...name, unexplained, shorter, length: own.length }];
    })
    .sort((a, b) => a.unexplained - b.unexplained || Number(a.shorter) - Number(b.shorter) || a.length - b.length)
    .map((name) => ({ make: name.make, model: name.model, fits: name.unexplained === 0 && !name.shorter }));
}

/** The vehicles a complaint is about, under the names NHTSA filed it with. */
export function complaintModels(complaint: NhtsaComplaint): NhtsaModel[] {
  return (complaint.products ?? []).flatMap(({ type, productMake, productModel }) =>
    type === "Vehicle" && productMake && productModel && productModel !== "TBD"
      ? [{ make: productMake, model: productModel }]
      : [],
  );
}

export function isAbout(complaint: NhtsaComplaint, names: NhtsaModel[]): boolean {
  const wanted = new Set(names.map(({ make, model }) => `${make} ${model}`.toUpperCase()));
  return complaintModels(complaint).some(({ make, model }) => wanted.has(`${make} ${model}`.toUpperCase()));
}

/**
 * What NHTSA calls the vehicles whose VIN starts like this one. The first 8 characters stand for the
 * manufacturer, model, body and engine. Owners sometimes pick the wrong model, so a name needs a share of them.
 */
export function modelsForVin(complaints: NhtsaComplaint[], vin: string, share: number): NhtsaModel[] {
  const start = vin.slice(0, 8);
  const alike = complaints.filter(
    (complaint) =>
      complaint.vin?.replace(/\s/g, "").slice(0, 8).toUpperCase() === start && complaintModels(complaint).length > 0,
  );
  return uniqueModels(alike.flatMap(complaintModels)).filter(
    (name) => alike.filter((complaint) => isAbout(complaint, [name])).length >= alike.length * share,
  );
}
