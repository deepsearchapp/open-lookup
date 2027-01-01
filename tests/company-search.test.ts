import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { describe, it, type TestContext } from "node:test";
import { lookupCompany } from "../src/lookups/company.js";

interface Entity {
  name: string;
  parent?: boolean;
  also?: string;
  formerly?: string;
}

const gleif = (entities: Entity[], total = entities.length) =>
  new Response(JSON.stringify({
    meta: { pagination: { total } },
    data: entities.map(({ name, parent, also, formerly }) => ({
      id: name,
      attributes: {
        lei: name,
        entity: {
          legalName: { name },
          status: "ACTIVE",
          otherNames: [
            ...(also ? [{ name: also, type: "ALTERNATIVE_LANGUAGE_LEGAL_NAME" }] : []),
            ...(formerly ? [{ name: formerly, type: "PREVIOUS_LEGAL_NAME" }] : []),
          ],
        },
      },
      relationships: parent ? { "ultimate-children": {} } : {},
    })),
  }));

/** GLEIF ignores accents, but it takes the dot of "İ" for a part of the word. */
const wordsOf = (text: string) =>
  [...text.toLowerCase()].map((letter) => (letter === "ı" ? "i" : letter.normalize("NFKD")[0])).join("").split(/[\s."]+/).filter(Boolean);

/** GLEIF only finds an entity if one of its names has every word of a searched name. Commas separate the searched names. */
const matches = (searched: string) => ({ name, also = "", formerly = "" }: Entity) =>
  searched.split(",").some((one) => [name, also, formerly].some((known) => wordsOf(one).every((word) => wordsOf(known).includes(word))));

/**
 * Answers without the network. "main" are the oldest current companies in GLEIF and "closest" the closest names.
 * Entities in "registered" are in both, but only if GLEIF would find them. "owner" is who registered acme.example.
 */
async function search(
  query: string,
  { main = [], closest = [], registered = [], total, filers = [], failing = false, domain, owner }: {
    main?: Entity[];
    closest?: Entity[];
    registered?: Entity[];
    total?: number;
    filers?: Array<[ticker: string, title: string, cik: number]>;
    failing?: boolean;
    domain?: string;
    owner?: string;
  },
) {
  const urls: URL[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    urls.push(url);
    if (url.hostname === "api.gleif.org") {
      const found = registered.filter(matches(url.searchParams.get("filter[entity.names]") ?? ""));
      if (!url.searchParams.has("filter[registration.status]")) return gleif([...closest, ...found], total);
      return failing ? new Response("", { status: 503 }) : gleif([...main, ...found]);
    }
    if (url.hostname === "data.iana.org") return Response.json({ services: [[["example"], ["https://rdap.example/"]]] });
    if (url.href === "https://rdap.example/domain/acme.example") {
      const registrant = { roles: ["registrant"], vcardArray: ["vcard", [["org", {}, "text", owner]]] };
      return Response.json({
        ldhName: "acme.example",
        events: [{ eventAction: "registration", eventDate: "2001-02-03" }],
        entities: owner ? [registrant] : [],
      });
    }
    if (!url.pathname.endsWith("company_tickers.json")) return new Response("", { status: 404 });
    return new Response(JSON.stringify(filers.map(([ticker, title, cik_str]) => ({ ticker, title, cik_str }))));
  };
  const result = await lookupCompany(query, { fetch, ...(domain ? { domain } : {}) });
  return {
    result,
    names: result.data.gleifEntities.map(({ legalName }) => legalName),
    filers: result.data.secFilers.map(({ title }) => title),
    searched: urls.filter(({ hostname }) => hostname === "api.gleif.org").map(({ searchParams }) => searchParams.get("filter[entity.names]")),
    githubPaths: urls.filter(({ hostname }) => hostname === "api.github.com").map(({ pathname }) => pathname),
  };
}

const smallCompanies = ["ACME", "ACME FABRICS", "ACME EXPORTS", "ACME TREE", "ACME 12", "ACME INN"].map((name) => ({ name }));

describe("company names in GLEIF", () => {
  it("puts the main company of a group before small companies with a closer name", async () => {
    const main = [{ name: "The Acme Company", parent: true }, { name: "Acme Bank LLC" }, { name: "Royal Acme N.V.", parent: true }];
    const { names, result } = await search("Acme", { main, closest: smallCompanies, total: 413 });
    assert.deepEqual(names, ["The Acme Company", "Royal Acme N.V.", "ACME", "Acme Bank LLC", "ACME FABRICS"]);
    assert.ok(result.candidates[0]?.signals.includes("Parent company of a group"));
    assert.match(result.warnings.join(), /GLEIF has 413 entities that match "Acme", and this shows 5/);
  });

  it("puts a company first if the query is its full legal name", async () => {
    const main = [{ name: "Acme Motors S.r.l.", parent: true }, { name: "ACME S.R.L." }];
    assert.equal((await search("Acme S.r.l.", { main })).names[0], "ACME S.R.L.");
    assert.equal((await search("Acme", { main })).names[0], "Acme Motors S.r.l.");
  });

  it("finds a company by its name in another language, and puts former names lower", async () => {
    const main = [{ name: "Moved Away Inc.", formerly: "Acme Cloud Inc." }, { name: "アクメ株式会社", also: "Acme Corporation" }];
    const { names, result } = await search("Acme", { main, closest: [{ name: "Beta Acme Ltd" }] });
    assert.deepEqual(names, ["アクメ株式会社", "Beta Acme Ltd", "Moved Away Inc."]);
    assert.ok(result.candidates[0]?.signals.includes("Also known as: Acme Corporation"));
    assert.ok(result.candidates[2]?.signals.includes("Formerly: Acme Cloud Inc."));
  });

  it("finds a full name that GLEIF has with another spelling of its legal form", async () => {
    const registered = [{ name: "ACME PUBLIC LIMITED COMPANY" }, { name: '"ZAKŁAD" SPÓŁKA AKCYJNA' }, { name: "NORDISK AKTIEBOLAG" }];
    const first = async (query: string) => (await search(query, { registered })).names[0];
    for (const query of ["Acme", "Acme plc", "Acme P.L.C.", "Acme Public Limited Company"]) assert.equal(await first(query), registered[0]!.name, query);
    assert.equal(await first("Zakład S.A."), registered[1]!.name);
    assert.equal(await first("Nordisk AB"), registered[2]!.name);
  });

  it("searches once more without the legal form only if the full name isn't there", async () => {
    const registered = [{ name: "ACME LIMITED" }, { name: "Acme Trading Limited" }];
    assert.deepEqual((await search("Acme Limited", { registered })).searched, ["Acme Limited,Acme,Acme.com", "Acme Limited"]);
    assert.deepEqual((await search("Acme Trading", { registered })).searched, ["Acme Trading", "Acme Trading"]);
    assert.deepEqual((await search("Acme Tools Ltd", { registered })).searched, ["Acme Tools Ltd,Acme Tools", "Acme Tools Ltd", "Acme Tools"]);
  });

  it("finds a Turkish name, which GLEIF has with a dotted capital İ", async () => {
    const registered = [{ name: "TÜRKİYE İŞ BANKASI ANONİM ŞİRKETİ" }, { name: "DSM Grup Danışmanlık İletişim ve Satış Ticaret Anonim Şirketi" }, { name: "PETKIM PETROKIMYA" }];
    for (const [query, name] of [
      ["Türkiye İş Bankası", registered[0]!.name],
      ["TÜRKİYE İŞ BANKASI A.Ş.", registered[0]!.name],
      ["Turkiye Is Bankasi", registered[0]!.name],
      ["DSM GRUP DANIŞMANLIK İLETİŞİM VE SATIŞ TİCARET A.Ş.", registered[1]!.name],
      ["PETKİM PETROKİMYA", registered[2]!.name],
    ] as const) {
      assert.deepEqual((await search(query, { registered })).names, [name], query);
    }
  });

  it("only tries the spellings with İ if nothing else fits, and not too many of them", async () => {
    assert.equal((await search("Mini", { registered: [{ name: "MINI LIMITED" }] })).searched.length, 2);
    assert.deepEqual((await search("Mini", {})).searched[2]?.split(","), ["Mİnİ", "Mİni", "Minİ"]);
    assert.equal((await search("Initial Mining Limited Divisions International", {})).searched[2]?.split(",").length, 31);
  });

  it("puts a company first if the query is its full name in another language, or its former one", async () => {
    const renamed = [{ name: "Acme Cloud GmbH" }, { name: "AC LIMITED", formerly: "ACME CLOUD LIMITED" }];
    assert.equal((await search("Acme Cloud Limited", { main: renamed })).names[0], "AC LIMITED");
    const translated = [{ name: "ACME LEAF, LLC" }, { name: "アクメ株式会社", also: "Acme Corporation Public Company Limited" }];
    assert.equal((await search("Acme Corporation Public Company Limited", { main: translated })).names[0], "アクメ株式会社");
  });

  it("ignores accents, special letters and punctuation", async () => {
    assert.equal((await search("Acmé", { main: [{ name: "Acme Tools" }, { name: "ACME, S.A." }] })).names[0], "ACME, S.A.");
    assert.equal((await search("Aecmo", { main: [{ name: "Aecmo Tools" }, { name: "ÆCMØ A/S" }] })).names[0], "ÆCMØ A/S");
  });

  it("does not pass on characters that have a meaning in a GLEIF filter", async () => {
    assert.deepEqual((await search("Acme, Inc.", {})).searched, ["Acme  Inc.,Acme,Acme.com", "Acme  Inc.", "Acme"]);
    assert.deepEqual((await search("!Acme", {})).searched, ["Acme,Acme.com", "Acme"]);
  });

  it("searches initials in both spellings, and takes no name such as J.Acme for a domain", async () => {
    const { names, searched } = await search("J.Acme", { main: [{ name: "J. Acme Group, LLC" }], closest: [{ name: "Jacobs Inc." }] });
    assert.deepEqual(names.slice(0, 1), ["J. Acme Group, LLC"]);
    assert.deepEqual(searched, ["J.Acme,J. Acme", "J.Acme,J. Acme"]);
    assert.deepEqual((await search("J.A. Acme", {})).searched[0], "J.A. Acme,J.A.Acme,J. A. Acme");
  });

  it("keeps the results of one search and reports the other if it fails", async () => {
    const { names, result } = await search("Acme", { closest: [{ name: "ACME" }], failing: true });
    assert.deepEqual(names, ["ACME"]);
    assert.deepEqual(result.meta.sourcesFailed.filter(({ source }) => source === "gleif-lei"), [{ source: "gleif-lei", error: "HTTP 503" }]);
  });
});

describe("company names in SEC EDGAR and GitHub", () => {
  it("lists a company with several tickers once", async () => {
    const filers: Array<[string, string, number]> = [["ACMA", "Acme Inc.", 1], ["ACMB", "Acme Inc.", 1], ["ACF", "Acme Foods Inc.", 2]];
    assert.deepEqual((await search("Acme", { filers })).filers, ["Acme Inc.", "Acme Foods Inc."]);
  });

  it("matches whole words, without accents and punctuation", async () => {
    const filers: Array<[string, string, number]> = [["PAC", "Pacmex Inc", 1], ["ACM", "ACME COM INC", 2]];
    assert.deepEqual((await search("Acmé.com, Inc.", { filers })).filers, ["ACME COM INC"]);
    assert.deepEqual((await search("Acme", { filers })).filers, ["ACME COM INC"]);
    assert.deepEqual((await search("Acm", { filers: [["PAC", "Pacmex Inc", 1]] })).filers, []);
  });

  it("ignores the state or country that the SEC adds to a name", async () => {
    const filers: Array<[string, string, number]> = [["ACH", "Acme Holdings Inc.", 1], ["ACM", "ACME INC /DE/", 2]];
    assert.deepEqual((await search("Acme", { filers })).filers, ["ACME INC /DE/", "Acme Holdings Inc."]);
    assert.deepEqual((await search("Acme", { filers: [["ACH", "Acme Holdings Inc.", 1], ["ACM", "Acme AB /ADR", 2]] })).filers[0], "Acme AB /ADR");
  });

  it("writes a GitHub name in ASCII, or skips it", async () => {
    assert.deepEqual((await search("Acmé", {})).githubPaths, ["/orgs/acme"]);
    assert.deepEqual((await search("Ørsted", {})).githubPaths, ["/orgs/orsted"]);
    assert.deepEqual((await search("Acme Газ", {})).githubPaths, []);
  });
});

describe("company behind a website", () => {
  const website = (t: TestContext, query: string, { domain = "acme.example", ...answers }: Parameters<typeof search>[1]) => {
    for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
      t.mock.method(Resolver.prototype, method, async () => []);
    }
    return search(query, { ...answers, domain });
  };
  const named = (owner: string) => `Has the name in the certificate or registration of acme.example: ${owner}`;

  it("is found by its legal name, even if the brand leads to others", async (t) => {
    const registered = [{ name: "SHOPPY LIMITED" }, { name: "ACME GROUP ANONİM ŞİRKETİ" }];
    const { names, result } = await website(t, "Shoppy", { registered, owner: "Acme Group A.Ş." });
    assert.deepEqual(names, ["ACME GROUP ANONİM ŞİRKETİ", "SHOPPY LIMITED"]);
    assert.deepEqual(result.candidates.map(({ signals }) => signals.includes(named("Acme Group A.Ş."))), [true, false]);
    assert.ok(result.unknowns.some((note) => /can also be a parent company/.test(note)));
    assert.ok(!result.warnings.some((warning) => /certificate or registration/.test(warning)));
  });

  it("comes after a large company with the searched name, which can be its parent", async (t) => {
    const registered = [{ name: "Acme Bank" }, { name: "Acme Web GmbH" }, { name: "Acme AG", parent: true }];
    const filers: Array<[string, string, number]> = [["ACF", "Acme Foods Inc.", 1], ["ACM", "Acme Inc.", 2]];
    const { result, searched } = await website(t, "Acme", { registered, filers, owner: "ACME Web" });
    const labels = result.candidates.map(({ label }) => label.replace(/ \(.*/, ""));
    assert.deepEqual(labels, ["Acme Inc.", "Acme AG", "Acme Web GmbH", "Acme Foods Inc.", "Acme Bank"]);
    assert.ok(result.candidates[2]?.signals.includes(named("ACME Web")));
    assert.equal(searched.length, 2, "the owner is already there");
  });

  it("is the head of a group if another company has the same name", async (t) => {
    const registered = [{ name: "Acme SA" }, { name: "ACME", parent: true }];
    assert.deepEqual((await website(t, "acmegroup", { registered, owner: "Acme sa" })).names, ["ACME", "Acme SA"]);
  });

  it("stays open if no record has its name or the website doesn't give one", async (t) => {
    const registered = [{ name: "ACME LIMITED" }];
    const warnings = async (answers: Parameters<typeof search>[1]) =>
      (await website(t, "Acme", answers)).result.warnings.filter((warning) => /SEC and GLEIF records/.test(warning)).join();
    assert.match(await warnings({ registered, owner: "Else Inc." }), /^None of .* has the name in the certificate or registration of acme\.example \("Else Inc\."\), so/);
    assert.match(await warnings({ registered }), /shows which company owns acme\.example/);
    const { result } = await website(t, "Acme", { owner: "Else Inc." });
    assert.match(result.summary, /^No .* matched "Acme"\. The certificate or registration of acme\.example names "Else Inc\."\./);
    assert.ok(!result.warnings.some((warning) => /SEC and GLEIF records/.test(warning)), "no records, nothing to doubt");
  });

  it("isn't the host that registered the domain above it", async (t) => {
    const { result } = await website(t, "Acme", { domain: "shop.acme.example", registered: [{ name: "ACME LIMITED" }], owner: "Acme" });
    assert.ok(result.warnings.some((warning) => /shows which company owns shop\.acme\.example/.test(warning)));
    assert.ok(!result.candidates.some(({ signals }) => signals.some((signal) => /certificate or registration/.test(signal))));
  });
});
