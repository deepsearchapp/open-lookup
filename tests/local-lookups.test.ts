import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { lookupPhone } from "../src/lookups/phone.js";
import {
  detectC2paMarkers,
  detectImageFormat,
  extractPngTextChunks,
  lookupPhoto,
  parseImageDimensions,
} from "../src/lookups/photo.js";
import { lookupVin, validateVin } from "../src/lookups/vin.js";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildSyntheticPng(options: {
  width: number;
  height: number;
  textChunks?: Record<string, string>;
  includeC2paBox?: boolean;
}): Uint8Array {
  const chunks: Uint8Array[] = [];
  // PNG signature
  chunks.push(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  function addChunk(type: string, data: Uint8Array) {
    const buf = new Uint8Array(12 + data.length);
    const view = new DataView(buf.buffer);
    view.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
    buf.set(data, 8);
    // CRC left zeroed for parser unit test
    chunks.push(buf);
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, options.width, false);
  ihdrView.setUint32(4, options.height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  addChunk("IHDR", ihdr);

  for (const [k, v] of Object.entries(options.textChunks ?? {})) {
    const payload = Buffer.concat([Buffer.from(k, "latin1"), Buffer.from([0]), Buffer.from(v, "latin1")]);
    addChunk("tEXt", new Uint8Array(payload));
  }

  if (options.includeC2paBox) {
    addChunk("caBX", new Uint8Array(Buffer.from("jumbc2paclaim_generator=TestSigner/1.0", "latin1")));
  }

  addChunk("IEND", new Uint8Array());
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

describe("lookupPhone (100% local)", () => {
  it("validates US numbers and flags NANPA 555-01XX fictitious drama numbers", async () => {
    const res = await lookupPhone("+1 415 555 0100");
    assert.equal(res.status, "ok");
    assert.equal(res.data.e164, "+14155550100");
    assert.equal(res.data.country, "US");
    assert.equal(res.data.isFictitiousNanpa, true);
    assert.equal(res.data.networkCallsMade, 0);
    assert.ok(res.warnings.some((w) => w.includes("555-0100")));
  });

  it("parses national numbers with defaultCountry and identifies toll-free numbers", async () => {
    const res = await lookupPhone("800-555-0199", { defaultCountry: "US" });
    assert.equal(res.data.e164, "+18005550199");
    assert.equal(res.data.isTollFree, true);
    assert.equal(res.candidates.length, 1);
  });

  it("handles unparseable strings gracefully", async () => {
    const res = await lookupPhone("not-a-phone");
    assert.equal(res.status, "not_found");
    assert.equal(res.data.valid, false);
    assert.equal(res.candidates.length, 0);
  });
});

describe("validateVin & lookupVin", () => {
  it("validates ISO 3779 check digits accurately", () => {
    const good = validateVin("1HGCM82633A004352");
    assert.equal(good.lengthOk, true);
    assert.equal(good.charactersOk, true);
    assert.equal(good.checkDigitValid, true);
    assert.equal(good.expectedCheckDigit, "3");

    const badDigit = validateVin("1HGCM82603A004352");
    assert.equal(badDigit.checkDigitValid, false);
    assert.equal(badDigit.expectedCheckDigit, "3");

    const forbiddenChar = validateVin("1HGCM82633A00435O");
    assert.equal(forbiddenChar.charactersOk, false);
  });

  it("decodes vehicle + recalls + complaints via mocked NHTSA endpoints", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("DecodeVinValuesExtended")) {
        return makeJsonResponse({
          Results: [
            {
              Make: "HONDA",
              Model: "Accord",
              ModelYear: "2003",
              Trim: "EX",
              BodyClass: "Sedan/Saloon",
              FuelTypePrimary: "Gasoline",
              PlantCountry: "UNITED STATES (USA)",
              ErrorCode: "0",
            },
          ],
        });
      }
      if (url.includes("recallsByVehicle")) {
        return makeJsonResponse({
          Count: 1,
          results: [
            {
              NHTSACampaignNumber: "16V344000",
              ReportReceivedDate: "2016-05-19",
              Component: "AIR BAGS",
              Summary: "Takata inflator recall.",
            },
          ],
        });
      }
      if (url.includes("complaintsByVehicle")) {
        return makeJsonResponse({
          count: 2,
          results: [{ odiNumber: 12345, components: "TRANSMISSION", crash: false, fire: false }],
        });
      }
      return makeJsonResponse({}, 404);
    };

    const res = await lookupVin("1HGCM82633A004352", { fetch: mockFetch });
    assert.equal(res.status, "ok");
    assert.equal(res.data.vehicle?.make, "HONDA");
    assert.equal(res.data.vehicle?.model, "Accord");
    assert.equal(res.data.recallsCount, 1);
    assert.equal(res.data.complaintsCount, 2);
    assert.equal(res.candidates.length, 1);
    assert.ok(res.evidence.length >= 3);
    assert.ok(res.unknowns.some((u) => u.includes("title status")));
  });
});

describe("lookupPhoto (100% local inspection)", () => {
  it("extracts PNG dimensions, AI text chunks, and C2PA markers locally without network", async () => {
    const png = buildSyntheticPng({
      width: 1024,
      height: 768,
      textChunks: {
        parameters: "studio portrait, Steps: 25, Sampler: Euler",
        Software: "ComfyUI",
      },
      includeC2paBox: true,
    });

    assert.equal(detectImageFormat(png), "png");
    assert.deepEqual(parseImageDimensions(png, "png"), { width: 1024, height: 768 });
    assert.equal(extractPngTextChunks(png).Software, "ComfyUI");
    assert.equal(detectC2paMarkers(png).detected, true);

    const dir = await mkdtemp(join(tmpdir(), "open-lookup-photo-"));
    try {
      const filePath = join(dir, "synthetic.png");
      await writeFile(filePath, png);

      const res = await lookupPhoto(filePath);
      assert.equal(res.status, "ok");
      assert.equal(res.data.sourceType, "local-file");
      assert.equal(res.data.uploadedAnywhere, false);
      assert.equal(res.data.format, "png");
      assert.equal(res.data.width, 1024);
      assert.equal(res.data.height, 768);
      assert.equal(res.data.c2pa.detected, true);
      assert.ok(res.data.aiMetadataHints.parameters?.includes("Steps: 25"));
      assert.equal(res.candidates.length, 1);
      assert.equal(res.data.sha256.length, 64);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
