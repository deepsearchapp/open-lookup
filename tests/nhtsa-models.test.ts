import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { modelsForVin, possibleModels, type DecodedModel, type NhtsaComplaint } from "../src/core/nhtsa-models.js";

/** Runs possibleModels on NHTSA's names for one make. Names that fit come back with a "=". */
function possible(decoded: DecodedModel, names: string[]): string[] {
  const make = decoded.Make ?? "";
  return possibleModels(names.map((model) => ({ make, model })), decoded).map(({ model, fits }) => (fits ? `=${model}` : model));
}

describe("possibleModels", () => {
  it("knows the engine or size in NHTSA's name from the decoded trim or series", () => {
    assert.deepEqual(
      possible({ Make: "LEXUS", Model: "RX", Trim: "350" }, ["ES350", "RX350", "RX450H", "NX200T"]),
      ["=RX350"],
    );
    assert.deepEqual(
      possible({ Make: "CHEVROLET", Model: "Silverado", Series: "1500" }, ["SILVERADO 1500 LTD", "SILVERADO 1500", "SILVERADO 2500"]),
      ["=SILVERADO 1500", "SILVERADO 1500 LTD"],
    );
    assert.deepEqual(
      possible({ Make: "GMC", Model: "Sierra HD", Series: "2500" }, ["SIERRA 1500", "SIERRA 2500"]),
      ["=SIERRA 2500"],
    );
    assert.deepEqual(
      possible({ Make: "FORD", Model: "F-250", Series: "Super Duty - Single Rear Wheel" }, ["F-150", "F-250 SUPERCAB", "F-250 SD"]),
      ["=F-250 SD", "F-250 SUPERCAB"],
    );
  });

  it("accepts longer names of the same model", () => {
    assert.deepEqual(possible({ Make: "TESLA", Model: "Model Y" }, ["MODEL 3", "MODEL Y 5-SEAT", "MODEL Y  7-SEAT"]), [
      "MODEL Y 5-SEAT",
      "MODEL Y  7-SEAT",
    ]);
    assert.deepEqual(possible({ Make: "FORD", Model: "C-Max" }, ["CMAX HEV", "FUSION HEV"]), ["CMAX HEV"]);
    assert.deepEqual(possible({ Make: "RAM", Model: "1500" }, ["RAM 1500 CREW CAB", "RAM 2500 CREW CAB"]), ["RAM 1500 CREW CAB"]);
    assert.deepEqual(
      possible({ Make: "BMW", Model: "330i", Series: "3-Series" }, ["3 SERIES", "3 SERIES GRAN COUPE", "4 SERIES"]),
      ["=3 SERIES", "3 SERIES GRAN COUPE"],
    );
    assert.deepEqual(
      possible({ Make: "MINI", Model: "Hardtop", Series: "Cooper S" }, ["COOPER S HARDTOP", "JCW HARDTOP", "COOPER S PACEMAN"]),
      ["=COOPER S HARDTOP", "JCW HARDTOP"],
    );
  });

  it("does not take a shorter name for the same model", () => {
    assert.deepEqual(possible({ Make: "TOYOTA", Model: "Corolla Cross" }, ["COROLLA", "COROLLA CROSS"]), ["=COROLLA CROSS", "COROLLA"]);
    assert.deepEqual(possible({ Make: "JEEP", Model: "Grand Cherokee" }, ["CHEROKEE", "GRAND CHEROKEE"]), ["=GRAND CHEROKEE", "CHEROKEE"]);
  });
});

describe("modelsForVin", () => {
  it("takes the names of vehicles whose VIN starts the same, but not one owner's mistake", () => {
    const complaint = (vin: string, productModel: string): NhtsaComplaint => ({
      vin,
      products: [
        { type: "Vehicle", productMake: "KIA", productModel },
        { type: "Tire", productMake: "HANKOOK", productModel: "KINERGY" },
      ],
    });
    const complaints = [
      ...Array.from({ length: 30 }, () => complaint("KNDJP3A55F7", "SOUL")),
      complaint(" kndjp3a51f7", "SOUL EV"),
      complaint("KNDJX3AE5F7", "SOUL EV"),
      { vin: "KNDJP3A55F7" },
    ];
    assert.deepEqual(modelsForVin(complaints, "KNDJP3A59F7000000", 0.05), [{ make: "KIA", model: "SOUL" }]);
    assert.deepEqual(modelsForVin(complaints, "KNDJP3A59F7000000", 0.01).map(({ model }) => model), ["SOUL", "SOUL EV"]);
    assert.deepEqual(modelsForVin(complaints, "5YJYGAEE3MF000000", 0.05), []);
  });
});
