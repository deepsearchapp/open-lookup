import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { describe, it, type TestContext } from "node:test";
import { lookupDomain } from "../src/lookups/domain.js";

const LIST = {
  services: [
    [["example", "test"], ["https://rdap.registry.example/v1/"]],
    [["sh"], ["https://rdap.listed.example/"]],
    [["fr", "kr"], ["https://rdap.country.example/"]],
  ],
};

/** IANA's list, and registries that know the given domains. */
function registries(t: TestContext, domains: Record<string, object>) {
  for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
    t.mock.method(Resolver.prototype, method, async () => (method === "resolve4" ? ["192.0.2.1"] : []));
  }
  const asked: Array<{ url: string; accept: string | null }> = [];
  const answer: typeof fetch = async (input, init) => {
    const url = String(input);
    asked.push({ url, accept: new Headers(init?.headers).get("accept") });
    if (url === "https://data.iana.org/rdap/dns.json") return Response.json(LIST);
    return url in domains ? Response.json(domains[url]) : Response.json({ errorCode: 404 }, { status: 404 });
  };
  return { fetch: answer, asked: () => asked.filter(({ url }) => url.includes("/domain/")) };
}

const registered = { eventAction: "registration", eventDate: "2001-02-03" };

describe("registration data of a domain", () => {
  it("comes straight from the registry on IANA's list", async (t) => {
    const net = registries(t, { "https://rdap.registry.example/v1/domain/acme.example": { ldhName: "ACME.EXAMPLE", events: [registered] } });
    const res = await lookupDomain("shop.acme.example", net);
    assert.equal(res.data.rdap?.createdAt, "2001-02-03");
    assert.deepEqual(net.asked(), [
      { url: "https://rdap.registry.example/v1/domain/acme.example", accept: "application/rdap+json, application/json" },
    ]);
  });

  it("is found for endings that are missing from the list", async (t) => {
    const net = registries(t, {
      "https://rdap.nic.ch/domain/acme.ch": {
        ldhName: "acme.ch",
        events: [registered],
        nameservers: [{ ldhName: "NS1.acme.ch." }, {}],
        entities: [
          { roles: ["technical"], vcardArray: ["vcard", [["fn", {}, "text", "Somebody"]]] },
          { roles: ["registrar"] },
          { roles: ["registrar"], vcardArray: ["vcard", [["fn", {}, "text", ""], ["org", {}, "text", ["Registrar SA", "Domains"]]]] },
        ],
        notices: [
          { title: "Status Codes", links: [{ href: "https://icann.org/epp" }] },
          { title: "Acceptable Use Policy (AUP)", description: ["See the policy."], links: [{ href: "https://www.nic.ch/terms/aup/" }] },
        ],
      },
    });
    const { data } = await lookupDomain("acme.ch", net);
    assert.equal(data.rdap?.registrar, "Registrar SA");
    assert.deepEqual(data.rdap?.nameservers, ["ns1.acme.ch"]);
    assert.equal(data.rdap?.terms, "https://www.nic.ch/terms/aup/");
  });

  it("names the registrar wherever the registry does", async (t) => {
    const registrar = async (entity: object) => {
      const record = { ldhName: "acme.example", entities: [{ roles: ["registrar"], ...entity }] };
      const net = registries(t, { "https://rdap.registry.example/v1/domain/acme.example": record });
      return (await lookupDomain("acme.example", net)).data.rdap?.registrar;
    };
    assert.equal(await registrar({ vcardArray: ["vcard", [["fn", {}, "text", "Registrar Inc."]]] }), "Registrar Inc.");
    assert.equal(await registrar({ jscontact_card: { name: { full: "Registrar Ltd" } } }), "Registrar Ltd");
    assert.equal(await registrar({ publicIds: [{ type: "IANA Registrar ID", identifier: 1390 }] }), "IANA Registrar ID 1390");
    assert.equal(await registrar({ handle: "1390" }), null);
  });

  it("names the organization that registered it", async (t) => {
    const card = (fields: Record<string, unknown>) => ["vcard", Object.entries(fields).map(([key, value]) => [key, {}, "text", value])];
    const registrant = async (entity: object) => {
      const record = { ldhName: "acme.example", events: [registered], entities: [{ roles: ["registrant"], ...entity }] };
      const net = registries(t, { "https://rdap.registry.example/v1/domain/acme.example": record });
      return (await lookupDomain("acme.example", net)).data.rdap?.registrant;
    };
    for (const [name, entity] of [
      ["Acme Private Limited", { vcardArray: card({ fn: "Jane Doe", org: "Acme  Private Limited " }) }],
      ["Acme & Sons", { vcardArray: card({ fn: "", org: ["Acme &amp; Sons", "IT"] }) }],
      ["Pizzeria Acme", { vcardArray: card({ kind: "org", fn: "Pizzeria Acme" }) }],
      ["Mairie d'Acme", { vcardArray: card({ fn: "Mairie d'Acme" }), remarks: [{ type: "contact type", description: ["ORGANIZATION"] }] }],
      ["Acme Broadcasting", { jscontact_card: { kind: "org", organizations: { org: { name: "Acme Broadcasting" } } } }],
      ["Acme Inc.", { vcardArray: card({ kind: "individual", fn: "Acme Inc." }) }],
      ["Acme S/A", { vcardArray: card({ kind: "org", fn: "Acme S/A" }), handle: "01234567000189", legalRepresentative: "Acme S/A" }],
    ] as const) {
      assert.equal(await registrant(entity), name);
    }
    for (const entity of [
      { vcardArray: card({ kind: "individual", fn: "Jane Doe" }) },
      { vcardArray: card({ fn: "João Sá" }) },
      { vcardArray: card({ kind: "org", fn: "Jane Doe" }), legalRepresentative: "Jane Doe" },
      ...["REDACTED FOR PRIVACY", "Domains By Proxy, LLC", "Privacy service provided by Withheld for Privacy ehf", "Domain Administrator", "N/A"].map(
        (org) => ({ vcardArray: card({ fn: org, org }) }),
      ),
      {},
    ]) {
      assert.equal(await registrant(entity), null, JSON.stringify(entity));
    }
  });

  it("asks the registrar for the organization if the registry doesn't name it", async (t) => {
    const registry = "https://rdap.registry.example/v1/domain/acme.example";
    const registrar = "https://rdap.registrar.example/domain/ACME.EXAMPLE";
    const links = [
      { rel: "self", href: registry },
      { rel: "related", href: registrar },
    ];
    const named = {
      entities: [{ roles: ["registrant"], vcardArray: ["vcard", [["org", {}, "text", "Acme Holding AG"]]] }],
      notices: [{ title: "Terms of Use", links: [{ href: "https://registrar.example/terms" }] }],
    };
    const record = { ldhName: "acme.example", events: [registered], links };

    const net = registries(t, { [registry]: record, [registrar]: named });
    const res = await lookupDomain("acme.example", net);
    assert.equal(res.summary, "acme.example: registered by Acme Holding AG, created 2001-02-03, 1 A record(s).");
    assert.equal(res.evidence.find(({ source }) => source === "registrar")?.url, registrar);
    assert.ok(res.unknowns.includes("The registrar has terms for using this registration data: https://registrar.example/terms"));

    const silent = await lookupDomain("acme.example", registries(t, { [registry]: record }));
    assert.equal(silent.summary, "acme.example: created 2001-02-03, 1 A record(s).");
    assert.deepEqual(silent.meta.sourcesFailed.filter(({ source }) => source === "registrar"), [{ source: "registrar", error: "HTTP 404" }]);

    const known = registries(t, { [registry]: { ...record, entities: named.entities } });
    assert.equal((await lookupDomain("acme.example", known)).data.rdap?.registrant, "Acme Holding AG");
    assert.deepEqual(known.asked().map(({ url }) => url), [registry]);
  });

  it("prefers the server on the list", async (t) => {
    const net = registries(t, { "https://rdap.listed.example/domain/acme.sh": { ldhName: "acme.sh" } });
    assert.equal((await lookupDomain("acme.sh", net)).data.rdap?.ldhName, "acme.sh");
  });

  it("is unknown if the registry has no public server", async (t) => {
    const net = registries(t, {});
    const res = await lookupDomain("acme.invalid", net);
    assert.match(res.summary, /Not checked: rdap \(no RDAP service for \.invalid\)\.$/);
    assert.deepEqual(net.asked(), []);
  });

  it("is that of the domain itself if the registry also has a record of a shared ending", async (t) => {
    const net = registries(t, {
      "https://rdap.country.example/domain/gouv.fr": { ldhName: "gouv.fr", events: [{ ...registered, eventDate: "1995-01-01" }] },
      "https://rdap.country.example/domain/acme.gouv.fr": { ldhName: "acme.gouv.fr", events: [registered] },
    });
    for (const [domain, summary] of [
      ["acme.gouv.fr", "acme.gouv.fr: created 2001-02-03, 1 A record(s)."],
      ["www2.acme.gouv.fr", "www2.acme.gouv.fr: part of acme.gouv.fr, created 2001-02-03, 1 A record(s)."],
      ["other.gouv.fr", "other.gouv.fr: part of gouv.fr, created 1995-01-01, 1 A record(s)."],
    ] as const) {
      assert.equal((await lookupDomain(domain, net)).summary, summary);
    }
  });

  it("is found if the registry rejects a shared ending", async (t) => {
    const net = registries(t, { "https://rdap.country.example/domain/acme.go.kr": { ldhName: "acme.go.kr", events: [registered] } });
    const fetch: typeof net.fetch = async (input, init) =>
      String(input).endsWith("/go.kr") ? Response.json({ errorCode: 400 }, { status: 400 }) : net.fetch(input, init);
    assert.equal((await lookupDomain("acme.go.kr", { fetch })).data.rdap?.createdAt, "2001-02-03");
  });

  it("stays that of the main domain if the registry has nothing better", async (t) => {
    const net = registries(t, { "https://rdap.country.example/domain/acme.fr": { ldhName: "acme.fr", events: [registered] } });
    const answers: Record<string, () => Response> = {
      "not registered": () => Response.json({ ldhName: "shop.acme.fr", notices: [{ title: "Premium String - Not Registered" }] }),
      "too many requests": () => new Response("", { status: 429 }),
      "no connection": () => {
        throw new Error("fetch failed");
      },
    };
    for (const [reason, answer] of Object.entries(answers)) {
      const fetch: typeof net.fetch = async (input, init) => (String(input).endsWith("/shop.acme.fr") ? answer() : net.fetch(input, init));
      assert.match((await lookupDomain("shop.acme.fr", { fetch })).summary, /: part of acme\.fr, created 2001-02-03,/, reason);
    }
  });

  it("comes with the registry's terms", async (t) => {
    const text = ["Only for technical or legal purposes.", "Not for advertising."];
    const net = registries(t, {
      "https://rdap.denic.de/domain/acme.de": { ldhName: "acme.de", notices: [{ title: "Terms and Conditions of Use", description: text }] },
    });
    const res = await lookupDomain("acme.de", net);
    assert.equal(res.data.rdap?.terms, text.join(" "));
    assert.ok(res.unknowns.includes(`The registry has terms for using this registration data: ${text.join(" ")}`));
  });
});
