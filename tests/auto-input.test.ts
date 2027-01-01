import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectLookupKind } from "../src/core/detect.js";
import { lookupAuto } from "../src/lookups/auto.js";

const EXAMPLES = {
  address: [
    "221B Baker Street, London",
    "West End Road, Ruislip, London",
    "Anderson Hall, Manhattan, KS, 66506",
    "Dorchester Brewing Company, 1250 Massachusetts Avenue, Boston, MA 02125",
    "54 Quai de la Rapée, 75012 Paris",
    "Josefstädter Straße 24-26",
    "Kattenburgerplein 1, Amsterdam",
    "Via Accademia delle Scienze 5, Torino",
    "Głogowska 14, Poznań",
    "İstiklal Caddesi 171 Tomtom 34430 Beyoğlu İstanbul",
    "г. Краснодар, ул. Калинина, 13",
    "東京都墨田区押上一丁目1番1号",
    "48.8584, 2.2945",
    "40.7570 -73.9859",
  ],
  company: [
    "6600 PORT RD, LLC",
    "Projekt Hauptstraße 5 GmbH & Co. KG",
    "CRM Series Seller 2027, LLC - Series B",
    "Forever 21, Inc.",
    "Phillips 66",
    "Dr Pepper",
    "7-Eleven",
    "T-Mobile",
    "Mercedes-Benz",
    "3M",
  ],
  phone: ["tel:+1-415-555-2671;ext=5", "+1 415-555-2671 ext. 5", "+49 30/1234567", "(415) 555‑2671"],
  handle: ["jane_doe99", "yyx990803", "deepseek-ai"],
};

describe("input for auto", () => {
  for (const [kind, inputs] of Object.entries(EXAMPLES)) {
    it(`recognizes ${kind} examples`, () => {
      for (const input of inputs) assert.equal(detectLookupKind(input).kind, kind, input);
    });
  }

  it("takes the address out of a mail link", () => {
    const { kind, normalized } = detectLookupKind("mailto:Jane@Example.com?subject=Hello");
    assert.deepEqual([kind, normalized], ["email", "jane@example.com"]);
  });

  it("says that IP addresses are not covered", async () => {
    for (const input of ["185.199.108.153", "2606:4700:4700::1111", "http://8.8.8.8/dns"]) {
      const { result } = await lookupAuto(input);
      assert.equal(result.status, "error", input);
      assert.match(result.summary, /is an IP address/, input);
    }
  });

  it("tells links to an account from links to a site or an image", () => {
    for (const input of ["https://github.com/ada/notes", "https://github.com/ada/notes/blob/main/README.md", "x.com/ada", "https://x.com/ada/status/1"]) {
      assert.equal(detectLookupKind(input).kind, "handle", input);
    }
    for (const input of ["https://github.com", "https://github.com/pricing", "https://ada.github.io/", "https://www.linkedin.com/company/ada", "stripe.com/pricing"]) {
      assert.equal(detectLookupKind(input).kind, "domain", input);
    }
    for (const input of ["https://github.com/ada.png", "https://github.com/ada/notes/raw/main/cover.jpg?raw=true"]) {
      assert.equal(detectLookupKind(input).kind, "photo", input);
    }
  });
});

describe("a name that no company has", () => {
  const network = (gleif: number): typeof fetch => async (input) => {
    const { hostname, pathname } = new URL(String(input));
    if (hostname === "api.gleif.org") return new Response('{"data":[]}', { status: gleif });
    if (pathname.endsWith("company_tickers.json")) return new Response("{}");
    if (pathname === "/users/ada") return new Response('{"login":"ada","name":"Ada Lovelace"}');
    return new Response("null", { status: 404 });
  };

  it("is looked up as a username", async () => {
    const { detection, result } = await lookupAuto("ada", { fetch: network(200) });
    assert.deepEqual([detection.kind, result.kind, result.status], ["handle", "handle", "ok"]);
    assert.match(detection.reason, /No company matched/);
    assert.equal(result.candidates[0]?.label, "Ada Lovelace (github: @ada)");
  });

  it("stays a company if there is no such username, or a registry gave no answer", async () => {
    assert.equal((await lookupAuto("nobody", { fetch: network(200) })).result.status, "not_found");
    const { detection, result } = await lookupAuto("ada", { fetch: network(503) });
    assert.deepEqual([detection.kind, result.status], ["company", "partial"]);
  });
});
