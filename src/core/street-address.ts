/** Matches with or without a dot and a space after each letter, as in "L.L.C." and "s. r. o." */
const ABBREVIATIONS =
  "inc llc llp lp ltd ltda lda corp plc pty pte pvt gmbh mbh ag kg kgaa ohg ug gbr ev sas sarl sci spa srl sl slu bv oy oyj aps asa sro spzoo kft zrt nyrt doo uab sia mb bhd tbk";
const LEGAL_FORMS = [
  ...ABBREVIATIONS.split(" ").map((form) => form.split("").join("\\.? ?")),
  "s\\.a", "n\\.v", "a\\.[sş]", "[as]/[as]", "(?<!, ?)co", "company", "corporation", "incorporated", "limited", "holdings?", "trust", "funds?", "etf", "partners(?:hip)?",
  "foundation", "stiftung", "ооо", "оао", "зао", "пао", "ао", "е?оод", "е?ад",
];
/** At the end, or before a dash, comma, slash or bracket: "6600 Port Rd, LLC" and "Seller 2027, LLC - Series B" are companies. */
const LEGAL_FORM = new RegExp(
  `(?:^|[\\s,.])(?:${LEGAL_FORMS.join("|")})\\.?(?:["”»)]?$|\\s*[-,/(])|株式会社|有限会社|合同会社|公司|주식회사|\\(株\\)`,
  "iu",
);

const STREET_WORDS = [
  "street", "st", "avenue", "ave?", "boulevard", "blvd", "road", "rd", "drive", "dr", "lane", "ln", "way", "court", "ct", "place", "pl", "parkway", "pkwy", "circle", "cir",
  "terrace", "ter", "highway", "hwy", "suite", "ste", "square", "sq", "crescent", "close", "row", "quay", "esplanade", "floor",
  "rue", "quai", "all[ée]es?", "chemin", "impasse", "via", "viale", "piazza", "piazzale", "corso", "largo", "vicolo", "calle", "avenida", "avda", "paseo", "plaza", "carrer",
  "rua", "praça", "travessa", "estrada", "ul", "ulica", "al", "aleja", "aleje", "plac", "n[áa]m[ěe]st[íi]", "utca", "sokak", "soka[ğg][ıiİ]", "sok", "cadde", "caddes[ıiİ]", "cad",
  "улица", "ул", "проспект", "пр", "площадь", "пл", "набережная", "наб", "вулиця", "вул", "οδ[όο]ς", "λεωφ",
];
const STREET_NAME = new RegExp(`(?<![\\p{L}\\d])(?:${STREET_WORDS.join("|")})(?![\\p{L}\\d])`, "iu");

/** Languages that end the street name with the word for it and put the number right after: "Lindengracht 162", "公園路98號". */
const STREET_ENDINGS = "stra(?:ß|ss)e|str|platz|allee|gasse|weg|ufer|damm|markt|hof|straat|laan|plein|gracht|kade|gatan|v[äa]gen|torget|gade|vej|gata|veien|katu|tie";
const NUMBERED_STREET = new RegExp(`(?:${STREET_ENDINGS})\\.? \\d{1,4}(?!\\d)|[都道府県市区町村路街]\\S*\\d|\\d(?:丁目|番)`, "iu");

const HOUSE_NUMBER = /(?<![\p{L}\d.])\d{1,6}[a-z]?(?![\p{L}\d])/iu;

/** A US state with its ZIP code, or a postcode of the United Kingdom or Canada. */
const POSTCODE =
  /\b(?:A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY]),? \d{5}(?:-\d{4})?\b|\b[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2}\b|\b[A-Z]\d[A-Z] \d[A-Z]\d\b/;

const COORDINATES = /^(-?\d{1,2}\.\d+)[\s,]+(-?\d{1,3}\.\d+)$/;

export function isCoordinates(input: string): boolean {
  const [, latitude, longitude] = COORDINATES.exec(input) ?? [];
  return latitude !== undefined && Math.abs(Number(latitude)) <= 90 && Math.abs(Number(longitude)) <= 180;
}

export function isStreetAddress(input: string): boolean {
  if (POSTCODE.test(input)) return true;
  if (LEGAL_FORM.test(input)) return false;
  if (NUMBERED_STREET.test(input)) return true;
  const numbered = HOUSE_NUMBER.test(input);
  return input.includes(",") ? numbered || STREET_NAME.test(input) : numbered && STREET_NAME.test(input);
}
