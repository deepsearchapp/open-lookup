import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { describe, it, type TestContext } from "node:test";
import tls from "node:tls";
import { readCertificate } from "../src/core/certificate.js";
import { lookupCompany } from "../src/lookups/company.js";
import { lookupDomain } from "../src/lookups/domain.js";

type Answer = { O?: string | string[]; C?: string } | Error | "silence";

/** Websites that present a certificate with this subject, fail, or never answer. */
function websites(t: TestContext, answers: Record<string, Answer>) {
  for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
    t.mock.method(Resolver.prototype, method, async () => (method === "resolve4" ? ["192.0.2.1"] : []));
  }
  const { fetch } = globalThis;
  globalThis.fetch = async () => new Response("", { status: 404 });
  t.after(() => {
    globalThis.fetch = fetch;
  });
  const connected: string[] = [];
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions, onConnect: () => void) => {
    const { host, port, servername, rejectUnauthorized } = options;
    assert.deepEqual({ port, servername, rejectUnauthorized }, { port: 443, servername: host, rejectUnauthorized: true });
    assert.deepEqual(options.ca, tls.rootCertificates, "only public authorities count");
    connected.push(host!);
    const answer = answers[host!] ?? new Error("no such host");
    const socket = Object.assign(new EventEmitter(), {
      getPeerCertificate: () => ({ subject: answer, fingerprint256: "AB:CD:EF" }),
      destroy: (error?: Error) => {
        if (error) socket.emit("error", error);
        socket.emit("close");
      },
    });
    if (answer instanceof Error) setImmediate(() => socket.destroy(answer));
    else if (answer !== "silence") setImmediate(onConnect);
    return socket;
  });
  return connected;
}

describe("certificate of a website", () => {
  it("names the organization that it was issued to", async (t) => {
    websites(t, { "acme.example": { O: ["Acme Inc.", "Web"], C: "US" } });
    const res = await lookupDomain("acme.example");
    assert.deepEqual(res.data.certificateHolder, { organization: "Acme Inc.", country: "US" });
    assert.equal(res.summary, "acme.example: certificate issued to Acme Inc., 1 A record(s).");
    const receipt = res.evidence.find(({ source }) => source === "tls-certificate");
    assert.deepEqual([receipt?.method, receipt?.url, receipt?.sha256, receipt?.excerpt], ["tls", "https://acme.example/", "abcdef", "Certificate issued to Acme Inc. (US)"]);
    assert.ok(receipt && res.candidates[0]?.evidenceIds.includes(receipt.id));
  });

  it("is also read at www. if the main address names nobody", async (t) => {
    websites(t, { "acme.example": {}, "www.acme.example": { O: "Acme Inc." } });
    const { data } = await lookupDomain("acme.example");
    assert.deepEqual(data.certificateHolder, { organization: "Acme Inc.", country: null });
  });

  it("often names nobody", async (t) => {
    websites(t, { "acme.example": {} });
    const res = await lookupDomain("acme.example");
    assert.equal(res.data.certificateHolder, null);
    assert.ok(res.meta.sourcesSucceeded.includes("tls-certificate"));
    assert.match(res.unknowns[0]!, /hides beneficial domain ownership/);
  });

  it("only counts if it is valid for the website", async (t) => {
    const answers: Record<string, Answer> = {};
    websites(t, answers);
    for (const [message, code, error] of [
      ["Host: acme.example. is not in the cert's altnames: ...", "ERR_TLS_CERT_ALTNAME_INVALID", "certificate is for another host"],
      ["self-signed certificate; if the root CA is installed locally, try ...", "DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate"],
      ["", "ECONNREFUSED", "ECONNREFUSED"],
    ] as const) {
      answers["acme.example"] = Object.assign(new Error(message), { code });
      const res = await lookupDomain("acme.example");
      assert.equal(res.status, "ok");
      assert.equal(res.data.certificateHolder, null);
      const failed = res.meta.sourcesFailed.filter(({ source }) => source === "tls-certificate");
      assert.deepEqual(failed, [{ source: "tls-certificate", error }]);
    }
  });

  it("can name a host, and that isn't the company behind a website below it", async (t) => {
    websites(t, { "shoppy.host.example": { O: "Host Inc." } });
    globalThis.fetch = async (input) => {
      const name = new URL(String(input)).searchParams.get("filter[entity.names]")?.split(/[, ]/)[0];
      const legalName = { name: `${name} Inc.` };
      return name ? Response.json({ data: [{ attributes: { lei: name, entity: { legalName, status: "ACTIVE" } } }] }) : new Response("", { status: 404 });
    };
    const { candidates, warnings } = await lookupCompany("Shoppy", { domain: "shoppy.host.example" });
    assert.deepEqual(candidates.map(({ label }) => label), ["Shoppy Inc."]);
    assert.ok(warnings.some((warning) => /shows which company owns shoppy\.host\.example/.test(warning)));
    const host = await lookupCompany("Host", { domain: "shoppy.host.example" });
    assert.equal(host.candidates[0]?.signals[0], "Has the name in the certificate or registration of shoppy.host.example: Host Inc.");
  });

  it("is not waited for forever", async (t) => {
    websites(t, { "acme.example": "silence" });
    await assert.rejects(readCertificate("acme.example", { timeoutMs: 20 }), /no answer in time/);
    const stopped = readCertificate("acme.example", { timeoutMs: 5_000, signal: AbortSignal.timeout(20) });
    await assert.rejects(stopped, /aborted/);
  });

  it("is left alone if the caller brings its own fetch, for example for a proxy", async (t) => {
    const connected = websites(t, { "acme.example": { O: "Acme Inc." } });
    const res = await lookupDomain("acme.example", { fetch: async () => new Response("", { status: 404 }) });
    assert.equal(res.data.certificateHolder, null);
    assert.deepEqual(connected, []);
  });
});
