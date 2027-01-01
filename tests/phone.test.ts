import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupPhone } from "../src/lookups/phone.js";

async function numbersIn(text: string, defaultCountry?: string): Promise<unknown[]> {
  const res = await lookupPhone(text, { defaultCountry });
  return res.candidates.map(({ identifiers }) => identifiers.e164);
}

describe("reading phone numbers", () => {
  it("reads every number in a text that holds several", async () => {
    assert.deepEqual(await numbersIn("+34 914295280;+34 914296380"), ["+34914295280", "+34914296380"]);
    assert.deepEqual(await numbersIn("+49 30 2270 / +49 30 2271"), ["+49302270", "+49302271"]);
    assert.deepEqual(await numbersIn("+1 202-456-1111 or 202-456-1414"), ["+12024561111", "+12024561414"]);
    assert.deepEqual(await numbersIn("0113911068;0113911049", "RS"), ["+381113911068", "+381113911049"]);
    assert.deepEqual(await numbersIn("Tel. 030/22770001 Fax 030/22770002", "DE"), ["+493022770001", "+493022770002"]);
    assert.deepEqual(await numbersIn("Telefon: 030 / 22770001 Telefax: 030 / 22770002", "DE"), ["+493022770001", "+493022770002"]);
    assert.deepEqual(await numbersIn("+49 30 2270, 030 2270"), ["+49302270"]);

    const res = await lookupPhone("+49 30 2270 / +49 30 2271");
    assert.equal(res.status, "ok");
    assert.equal(res.data.e164, "+49302270");
    assert.match(res.summary, /^2 phone numbers/);
    assert.ok(res.warnings.some((warning) => warning.includes("The data describes +49 30 2270")));
  });

  it("does not guess the area code of a number that lacks it", async () => {
    const res = await lookupPhone("030 22770001, 22770002", { defaultCountry: "DE" });
    assert.deepEqual(res.candidates.map(({ identifiers }) => identifiers.e164), ["+493022770001"]);
    assert.equal(res.status, "partial");
    assert.ok(res.warnings.some((warning) => warning.includes('Could not read "22770002"')));
  });

  it("reads numbers that are spelled with letters", async () => {
    assert.deepEqual(await numbersIn("1-800-FLOWERS", "US"), ["+18003569377"]);
    assert.deepEqual(await numbersIn("+1 800 GOT-MILK"), ["+18004686455"]);
    assert.deepEqual(await numbersIn("Call 202-456-1111 today", "US"), ["+12024561111"]);
    assert.deepEqual(await numbersIn("Zimmer 12, Haus B"), []);
  });

  it("reads 00 as the international prefix and wide characters as digits", async () => {
    assert.deepEqual(await numbersIn("0044 20 7219 3000"), ["+442072193000"]);
    assert.deepEqual(await numbersIn("00 1 202 456 1111"), ["+12024561111"]);
    assert.deepEqual(await numbersIn("＋８１ ３－５２５３－１１１１"), ["+81352531111"]);
  });

  it("reads Mexican mobile numbers written with the 1 that was dropped in 2019", async () => {
    assert.deepEqual(await numbersIn("+52 1 985 858 0246"), ["+529858580246"]);
  });

  it("keeps the extension", async () => {
    const { data } = await lookupPhone("+1 202 456 1111 ext. 123");
    assert.equal(data.e164, "+12024561111");
    assert.equal(data.extension, "123");
  });

  it("accepts UK as a country and names a code that is none", async () => {
    assert.deepEqual(await numbersIn("020 7219 3000", "uk"), ["+442072193000"]);
    const wrong = await lookupPhone("020 7219 3000", { defaultCountry: "XX" });
    assert.equal(wrong.status, "error");
    assert.match(wrong.summary, /^"XX" is not a country code/);
    const unneeded = await lookupPhone("+44 20 7219 3000", { defaultCountry: "XX" });
    assert.equal(unneeded.status, "ok");
    assert.ok(unneeded.warnings.some((warning) => warning.includes('"XX" is not a country code')));
  });

  it("explains why digits are no complete phone number instead of making one up", async () => {
    const emergency = await lookupPhone("911", { defaultCountry: "US" });
    assert.equal(emergency.status, "not_found");
    assert.equal(emergency.data.e164, null);
    assert.deepEqual(emergency.candidates, []);
    assert.match(emergency.summary, /"911" is not a complete phone number.*Emergency/);
    assert.equal((await lookupPhone("116117", { defaultCountry: "DE" })).data.e164, null);
    assert.match((await lookupPhone("5207 3344", { defaultCountry: "MX" })).summary, /too few digits.*area code may be missing/);
    assert.match((await lookupPhone("+47 227114202")).summary, /too many digits/);
  });

  it("offers DeepSearch only for a number", async () => {
    assert.equal((await lookupPhone("+1 415 555 0100")).escalation?.command, 'open-lookup phone "+14155550100" --deep');
    assert.equal((await lookupPhone("12")).escalation, undefined);
  });

  it("flags the numbers that regulators keep for films and books", async () => {
    const reserved = { "+44 20 7946 0958": "Ofcom", "+44 7700 900123": "Ofcom", "+49 30 23125123": "Bundesnetzagentur", "+33 1 99 00 12 34": "Arcep", "+61 491 570 006": "ACMA" };
    for (const [text, regulator] of Object.entries(reserved)) {
      const res = await lookupPhone(text);
      assert.equal(res.data.reservedForFictionBy, regulator, text);
      assert.ok(res.warnings.some((warning) => warning.startsWith(`${regulator} keeps ${text} for films`)), text);
      assert.equal(res.candidates[0]!.confidence, 0.6);
    }
    for (const text of ["+44 20 7219 3000", "+49 30 2270", "+33 1 42 92 81 00", "+61 2 9374 4000", "+1 202 456 1111"]) {
      assert.equal((await lookupPhone(text)).data.reservedForFictionBy, null, text);
    }
  });

  it("says that American numbers don't show what kind of line they are", async () => {
    assert.ok((await lookupPhone("+1 202 456 1111")).unknowns.some((unknown) => unknown.includes("VoIP")));
    assert.ok(!(await lookupPhone("+44 20 7219 3000")).unknowns.some((unknown) => unknown.includes("VoIP")));
  });
});
