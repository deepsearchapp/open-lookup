import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { describe, it, type TestContext } from "node:test";
import { readPage } from "../src/core/html.js";
import { lookupDomain } from "../src/lookups/domain.js";

const read = (html: string | Uint8Array, type = "text/html") =>
  readPage(typeof html === "string" ? new TextEncoder().encode(html) : html, type, "https://acme.example/de/");

describe("reading a home page", () => {
  it("decodes the characters in titles and descriptions once", () => {
    const page = read(`<title>Caf&eacute; Acme &#8211; Nic&#039;s &#x1F355; &amp;amp; Co&#146;s</title>
      <meta name="description" content="Fish &amp; Chips&nbsp;&hellip; &unknown;">`);
    assert.equal(page.title, "Café Acme – Nic's 🍕 &amp; Co’s");
    assert.equal(page.description, "Fish & Chips … &unknown;");
  });

  it("reads attributes with either quote, without quotes and in any order", () => {
    const quoted = read(`<meta content="World's largest 'Acme' > store" name='Description'><link href='/home?a=1&amp;b=2' rel="Canonical nofollow">`);
    assert.equal(quoted.description, "World's largest 'Acme' > store");
    assert.equal(quoted.canonicalUrl, "https://acme.example/home?a=1&b=2");
    const minified = read(`<title>A</title><meta name=description content=Acme><link rel=canonical href=https://acme.example/>`);
    assert.deepEqual(minified, { title: "A", description: "Acme", canonicalUrl: "https://acme.example/" });
    assert.equal(read(`<title></title><meta property="og:description" content="Shared">`).description, "Shared");
  });

  it("only takes the page's own title", () => {
    const page = read(`<!-- <title>Old</title> --><script>document.write("<title>Script</title>")</script>
      <body data-x="<title>Attribute</title>"><svg><title>Facebook</title></svg><title>Acme</title><title>Second</title>`);
    assert.equal(page.title, "Acme");
    assert.equal(read("<svg><title>Logo</title></svg>").title, null);
  });

  it("decodes pages that are not in UTF-8", () => {
    const windows = Uint8Array.of(0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, 0xcc, 0xe8, 0xf0, 0x3c, 0x2f, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e);
    assert.equal(read(windows, "text/html; charset=windows-1251").title, "Мир");
    const quote = Uint8Array.from(windows, (byte, i) => (i === 8 ? 0x92 : byte));
    assert.equal(read(quote).title, "Ì’ð");

    const meta = new TextEncoder().encode('<meta charset="gbk"><title>');
    assert.equal(read(Uint8Array.from([...meta, 0xc4, 0xe3, 0xba, 0xc3, 0x3c, 0x2f, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e])).title, "你好");

    // Servers often name the wrong character set for a page in UTF-8.
    assert.equal(read("<title>Türen</title>", "text/html; charset=iso-8859-1").title, "Türen");
    assert.equal(read("<title>Türen</title>", "text/html; charset=nonsense").title, "Türen");
    const cut = new TextEncoder().encode("<title>Türen</title>é").slice(0, -1);
    assert.equal(read(cut, "text/html; charset=iso-8859-1").title, "Türen");
  });
});

interface Answer {
  status?: number;
  body?: string;
  type?: string;
  url?: string;
  error?: string;
}

/** A web where only the given addresses answer. */
function web(t: TestContext, pages: Record<string, Answer>, addresses = ["192.0.2.1"]) {
  for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
    t.mock.method(Resolver.prototype, method, async () => (method === "resolve4" ? addresses : []));
  }
  const asked: string[] = [];
  const accepts: Record<string, string | null> = {};
  const answer: typeof fetch = async (input, init) => {
    const url = String(input);
    if (/rdap\.org|crt\.sh/.test(url)) return new Response("", { status: 404 });
    asked.push(url);
    accepts[url] = new Headers(init?.headers).get("accept");
    const page = pages[url];
    if (!page || page.error) throw new TypeError("fetch failed", { cause: { code: page?.error ?? "ENOTFOUND" } });
    const res = new Response(page.body ?? "", { status: page.status ?? 200, headers: { "content-type": page.type ?? "text/html" } });
    Object.defineProperty(res, "url", { value: page.url ?? url });
    return res;
  };
  return { fetch: answer, asked, accepts };
}

describe("finding the home page of a domain", () => {
  it("looks at www. and without HTTPS when the plain address fails", async (t) => {
    const www = web(t, {
      "https://www.acme.example": { body: "<title>Acme</title>" },
      "http://www.acme.example": { body: "<title>Acme without HTTPS</title>" },
      "https://www.acme.example/llms.txt": { body: "# Acme", type: "text/plain" },
    });
    const res = await lookupDomain("acme.example", www);
    assert.equal(res.candidates[0]?.label, "acme.example (Acme)");
    assert.equal(res.candidates[0]?.url, "https://www.acme.example");
    assert.match(res.candidates[0]?.summary ?? "", /HTTP 200/);
    assert.equal(res.data.webSignals.reachable, true);
    assert.equal(res.data.webSignals.hasLlmsTxt, true);
    assert.ok(res.warnings.includes("https://acme.example could not be read (ENOTFOUND). The home page is from https://www.acme.example."));

    const plain = await lookupDomain("acme.example", web(t, {
      "https://acme.example": { error: "CERT_HAS_EXPIRED" },
      "http://acme.example": { body: "<title>Acme</title>" },
    }));
    assert.equal(plain.data.webSignals.finalUrl, "http://acme.example");
    assert.ok(plain.warnings.includes("https://acme.example could not be read (CERT_HAS_EXPIRED). The home page is from http://acme.example."));
  });

  it("asks for other addresses only if the domain is in DNS and the first one fails", async (t) => {
    const up = web(t, { "https://acme.example": { body: "<title>Acme</title>" } });
    await lookupDomain("acme.example", up);
    assert.deepEqual(up.asked.filter((url) => !url.endsWith(".txt")), ["https://acme.example"]);
    assert.match(up.accepts["https://acme.example"] ?? "", /^text\/html/);

    const gone = web(t, { "https://www.acme.example": {} }, []);
    const res = await lookupDomain("acme.example", gone);
    assert.deepEqual(gone.asked, ["https://acme.example"]);
    assert.equal(res.data.webSignals.reachable, false);
    assert.ok(res.meta.sourcesFailed.some(({ source, error }) => source === "web-head" && error === "ENOTFOUND"));
  });

  it("never takes an error page for the home page", async (t) => {
    const res = await lookupDomain("acme.example", web(t, {
      "https://acme.example": { status: 403, body: '<title>Just a moment...</title><meta name="description" content="Checking">' },
    }));
    assert.equal(res.candidates[0]?.label, "acme.example");
    const { title, description, status, reachable } = res.data.webSignals;
    assert.deepEqual([title, description, status, reachable], [null, null, 403, true]);
    assert.ok(res.warnings.includes('The home page answered HTTP 403 ("Just a moment..."), so its title and description are unknown.'));

    const down = await lookupDomain("acme.example", web(t, { "https://acme.example": { status: 503 } }));
    assert.match(down.candidates[0]?.summary ?? "", /HTTP 503/);
    assert.ok(down.warnings.includes("The home page answered HTTP 503, so its title and description are unknown."));
  });

  it("says when the home page is on another site", async (t) => {
    const moved = await lookupDomain("acme.example", web(t, {
      "https://acme.example": { body: "<title>Slots and Poker</title>", url: "https://www.casino.example/en" },
    }));
    assert.equal(moved.candidates[0]?.label, "acme.example");
    assert.ok(moved.candidates[0]?.signals.includes("Redirects to casino.example"));
    assert.match(moved.summary, /redirects to casino\.example/);

    for (const url of ["https://www.acme.example/", "https://shop.acme.example/"]) {
      const own = await lookupDomain("acme.example", web(t, { "https://acme.example": { body: "<title>Acme</title>", url } }));
      assert.equal(own.candidates[0]?.label, "acme.example (Acme)", url);
      assert.doesNotMatch(own.summary, /redirects/);
    }
  });
});
