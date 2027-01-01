import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { describe, it, type TestContext } from "node:test";
import { detectLookupKind } from "../src/core/detect.js";
import { lookupCompany } from "../src/lookups/company.js";
import { lookupDomain } from "../src/lookups/domain.js";

/** Without the network: RDAP knows the registered names given, and every host has an address unless it starts with "missing." */
function mockNetwork(t: TestContext, registered: string[] = []) {
  for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
    t.mock.method(Resolver.prototype, method, async (name: string) =>
      method === "resolve4" && !name.startsWith("missing.") ? ["192.0.2.1"] : [],
    );
  }
  const requests: string[] = [];
  const answer: typeof fetch = async (input) => {
    const url = decodeURIComponent(String(input));
    requests.push(url);
    if (url.startsWith("https://missing.")) throw new Error("fetch failed");
    const name = url.split("https://rdap.org/domain/")[1];
    if (!name || !registered.includes(name)) return new Response("", { status: 404 });
    const events = [{ eventAction: "registration", eventDate: "2001-02-03T00:00:00Z" }];
    return new Response(JSON.stringify({ ldhName: name.toUpperCase(), events }));
  };
  return { fetch: answer, asked: (host: string) => requests.filter((url) => url.startsWith(`https://${host}/`)) };
}

describe("international domain names", () => {
  it("are detected in either form", () => {
    for (const input of ["münchen.de", "www.MÜNCHEN.de", "münchen.de:8080", "https://münchen.de/rathaus", "xn--mnchen-3ya.de"]) {
      const { kind, normalized } = detectLookupKind(input);
      assert.deepEqual([kind, normalized], ["domain", "xn--mnchen-3ya.de"], input);
    }
    assert.equal(detectLookupKind("пример.рф").normalized, "xn--e1afmkfd.xn--p1ai");
    assert.equal(detectLookupKind("Nestlé").kind, "company");
    assert.equal(detectLookupKind("Müller & Söhne Inc.").kind, "company");
  });

  it("are looked up by their registered form", async (t) => {
    const net = mockNetwork(t, ["xn--mnchen-3ya.xn--p1ai"]);
    const res = await lookupDomain("münchen.рф", net);
    assert.equal(res.status, "ok");
    assert.equal(res.summary, "xn--mnchen-3ya.xn--p1ai: created 2001-02-03, 1 A record(s).");
  });
});

describe("subdomains", () => {
  it("show the registration of the domain that they are part of", async (t) => {
    const net = mockNetwork(t, ["acme.example"]);
    const res = await lookupDomain("https://docs.acme.example/start", net);
    assert.equal(res.summary, "docs.acme.example: part of acme.example, created 2001-02-03, 1 A record(s).");
    assert.equal(net.asked("rdap.org").length, 1);
  });

  it("do not exist just because the domain does", async (t) => {
    const res = await lookupDomain("missing.acme.example", mockNetwork(t, ["acme.example"]));
    assert.equal(res.status, "not_found");
    assert.deepEqual(res.candidates, []);
  });

  it("are told apart from names under a public suffix", async (t) => {
    const net = mockNetwork(t, ["acme.co.uk", "acme.or.jp"]);
    assert.equal((await lookupDomain("acme.co.uk", net)).summary, "acme.co.uk: created 2001-02-03, 1 A record(s).");
    assert.equal((await lookupDomain("shop.acme.co.uk", net)).summary, "shop.acme.co.uk: part of acme.co.uk, created 2001-02-03, 1 A record(s).");
    assert.equal((await lookupDomain("www2.acme.or.jp", net)).summary, "www2.acme.or.jp: part of acme.or.jp, created 2001-02-03, 1 A record(s).");
  });
});

describe("company lookup by web address", () => {
  const searched = async (t: TestContext, query: string, domain?: string) => {
    const net = mockNetwork(t);
    await lookupCompany(query, { domain, fetch: net.fetch });
    const filters = [...new URL(net.asked("api.gleif.org")[0]!).searchParams];
    return filters.find(([key]) => key.startsWith("filter[entity."))?.[1].split(",")[0];
  };

  it("searches for the name in the address", async (t) => {
    assert.equal(await searched(t, "acme.example"), "acme");
    assert.equal(await searched(t, "https://docs.acme.example/start"), "acme");
    assert.equal(await searched(t, "shop.acme.co.uk"), "acme");
    assert.equal(await searched(t, "münchen.example"), "münchen");
  });

  it("searches for the name before a shared ending", async (t) => {
    for (const address of ["acme.or.jp", "www2.acme.gob.ar", "acme.bank.in"]) assert.equal(await searched(t, address), "acme", address);
    assert.equal(await searched(t, "docs.bank.example"), "bank");
  });

  it("keeps a name that contains a dot when a domain is given", async (t) => {
    assert.equal(await searched(t, "J.P. Acme", "bank.example"), "J.P. Acme");
  });
});
