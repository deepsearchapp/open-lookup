import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { readCertificate } from "../src/core/certificate.js";
import { fetchText } from "../src/core/http.js";
import { lookupDomain } from "../src/lookups/domain.js";

const CLI = "dist/cli.js";
const VIN = "1HGCM82633A004352";
const isSupported = process.allowedNodeEnvironmentFlags.has("--use-env-proxy");
const withProxy = { skip: isSupported ? false : "this version of Node.js can't use a proxy" };

/** A proxy that refuses every site, or never answers. */
async function startProxy(t: TestContext, { isSilent = false } = {}) {
  const asked: string[] = [];
  const server = createServer().on("connect", ({ url }, socket) => {
    asked.push(url!);
    socket.on("error", () => {});
    t.after(() => socket.destroy());
    if (!isSilent) socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close());
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, asked, address, env: { ...process.env, HTTPS_PROXY: address } };
}

/** Lets this process behave as if it had been started behind a proxy. */
function setProxy(t: TestContext, address: string) {
  Object.assign(process.env, { HTTPS_PROXY: `http://${address}`, NODE_USE_ENV_PROXY: "1" });
  t.after(() => {
    delete process.env.HTTPS_PROXY;
    delete process.env.NODE_USE_ENV_PROXY;
  });
}

function run(args: string[], env: NodeJS.ProcessEnv, input = "") {
  return new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, args, { env, timeout: 15_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
    child.stdin!.end(input);
  });
}

const refusal = (status: number) => new TypeError("fetch failed", { cause: new Error(`Proxy response (${status}) !== 200 when HTTP Tunneling`) });
const mockDns = (t: TestContext, answers: Record<string, unknown>) => {
  for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
    t.mock.method(Resolver.prototype, method, async () => {
      if (!answers[method]) throw Object.assign(new Error("query ENOTFOUND"), { code: "ENOTFOUND" });
      return answers[method];
    });
  }
};

describe("behind a proxy", () => {
  it("names each site that the proxy blocks", withProxy, async (t) => {
    const { asked, env } = await startProxy(t);
    const { code, stdout, stderr } = await run([CLI, "company", "Acme", "--compact"], env);
    assert.deepEqual({ code, stderr }, { code: 1, stderr: "" });
    const failed = JSON.parse(stdout).meta.sourcesFailed.map(({ error }: { error: string }) => error).sort();
    const sites = ["api.github.com", "api.gleif.org", "www.sec.gov"];
    assert.deepEqual(failed, sites.map((site) => `a proxy blocked the request to ${site}`));
    assert.deepEqual([...new Set(asked)].sort(), sites.map((site) => `${site}:443`));
  });

  it("starts the MCP server", withProxy, async (t) => {
    const { env } = await startProxy(t);
    const clientInfo = { name: "proxy-test", version: "1.0.0" };
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lookup_vin", arguments: { vin: VIN } } },
    ];
    const { code, stdout } = await run([CLI, "mcp"], env, messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
    assert.equal(code, 0);
    assert.match(stdout, /a proxy blocked the request to vpic\.nhtsa\.dot\.gov.*"id":2/);
  });

  it("ends after its answer even if the proxy never gives one", withProxy, async (t) => {
    const { env } = await startProxy(t, { isSilent: true });
    const { code, stdout } = await run([CLI, "vin", VIN, "--timeout", "500", "--compact"], env);
    assert.equal(code, 0);
    assert.match(stdout, /"Request timed out after 500ms"/);
  });

  it("leaves nothing running when it's stopped", { skip: withProxy.skip || process.platform === "win32" }, async (t) => {
    const { server, env } = await startProxy(t, { isSilent: true });
    const child = spawn(process.execPath, [CLI, "vin", VIN], { env });
    await once(server, "connect", { signal: AbortSignal.timeout(5_000) });
    child.kill("SIGKILL");
    // The output stays open as long as any process can write to it.
    await once(child, "close", { signal: AbortSignal.timeout(5_000) });
  });

  it("says so if this version of Node.js can't use it", { skip: isSupported }, async (t) => {
    const { asked, env } = await startProxy(t);
    const { code, stderr } = await run([CLI, "phone", "+1 415 555 0100"], env);
    assert.deepEqual({ code, asked }, { code: 0, asked: [] });
    // Windows doesn't tell https_proxy from HTTPS_PROXY.
    assert.match(stderr, /^Node\.js v\S+ can't use https_proxy\. If requests fail, update Node\.js\.\n$/i);
  });

  it("recognizes an answer of the proxy in place of the site", async () => {
    for (const [headers, answer] of [
      [{ "x-deny-reason": "host_not_allowed" }, /^Error: a proxy blocked the request to site\.example$/],
      [{ "x-proxy-error": "blocked-by-allowlist" }, /^Error: a proxy blocked the request to site\.example$/],
    ] as const) {
      const fetch = async () => new Response("no", { status: 403, headers });
      await assert.rejects(fetchText("https://site.example/a", { fetch }), answer);
    }
    const refusedBySite = await fetchText("https://site.example/a", { fetch: async () => new Response("no", { status: 403 }) });
    assert.equal(refusedBySite.status, 403);
  });

  it("names the site that a redirect leads to if the proxy blocks only that one", async () => {
    const fetch = async (url: unknown, init?: RequestInit) => {
      if (init?.redirect === "manual" && String(url) === "https://old.example/a") {
        return new Response(null, { status: 301, headers: { location: "https://new.example/a" } });
      }
      throw refusal(403);
    };
    await assert.rejects(fetchText("https://old.example/a", { fetch }), /blocked the request to new\.example$/);
    const unreachable = async () => {
      throw refusal(502);
    };
    await assert.rejects(fetchText("https://old.example/a", { fetch: unreachable }), /^Error: the proxy answered HTTP 502$/);
  });

  it("asks for DNS records over HTTPS", async (t) => {
    setProxy(t, "127.0.0.1:9");
    mockDns(t, {});
    const records: Record<string, Array<{ type: number; data: string }>> = {
      A: [{ type: 5, data: "alias.example." }, { type: 1, data: "192.0.2.1" }],
      MX: [{ type: 15, data: "10 aspmx.l.google.com." }],
      NS: [{ type: 2, data: "ns1.acme.example." }],
      TXT: [{ type: 16, data: "v=spf1 -all" }],
      CAA: [{ type: 257, data: '0 issue "letsencrypt.org"' }],
    };
    const fetch = async (input: unknown) => {
      const { host, searchParams } = new URL(String(input));
      if (host !== "dns.google") return new Response("", { status: 404 });
      const isDmarc = searchParams.get("name") === "_dmarc.acme.example";
      return Response.json(isDmarc ? { Status: 3 } : { Status: 0, Answer: records[searchParams.get("type")!] });
    };
    const { data, evidence, warnings } = await lookupDomain("acme.example", { fetch });
    const { a, aaaa, mx, ns, spf, dmarc, caa, mailProviderHint } = data.dns;
    assert.deepEqual({ a, aaaa, ns, spf, dmarc, mailProviderHint }, {
      a: ["192.0.2.1"],
      aaaa: [],
      ns: ["ns1.acme.example"],
      spf: "v=spf1 -all",
      dmarc: null,
      mailProviderHint: "Google Workspace",
    });
    assert.deepEqual(mx, [{ priority: 10, exchange: "aspmx.l.google.com" }]);
    assert.deepEqual(caa, [{ critical: 0, tag: "issue", value: "letsencrypt.org" }]);
    assert.equal(evidence.find(({ source }) => source === "dns")?.url, "https://dns.google/query?name=acme.example");
    assert.match(warnings.join(), /no DMARC/);
  });

  it("uses the DNS of the network if the proxy blocks that, but only for the records it has", async (t) => {
    setProxy(t, "127.0.0.1:9");
    const fetch = async () => new Response("", { status: 403, headers: { "x-deny-reason": "host_not_allowed" } });
    mockDns(t, { resolve4: ["192.0.2.1"] });
    const some = await lookupDomain("acme.example", { fetch });
    assert.deepEqual(some.data.dns.a, ["192.0.2.1"]);
    assert.match(some.warnings.join(), /no answer for AAAA, MX, NS, TXT, DMARC, CAA/);

    mockDns(t, {});
    const none = await lookupDomain("acme.example", { fetch });
    assert.equal(none.status, "error");
    assert.equal(none.meta.sourcesFailed.find(({ source }) => source === "dns")?.error, "a proxy blocked the request to dns.google");
  });

  it("reads certificates through it", withProxy, async (t) => {
    const refusing = await startProxy(t);
    setProxy(t, refusing.address);
    await assert.rejects(readCertificate("acme.example", { timeoutMs: 5_000 }), /^Error: a proxy blocked the request to acme\.example$/);
    assert.deepEqual(refusing.asked, ["acme.example:443"]);

    const silent = await startProxy(t, { isSilent: true });
    setProxy(t, silent.address);
    await assert.rejects(readCertificate("acme.example", { timeoutMs: 50 }), /no answer in time/);
  });

  it("checks the age of a domain for Scam Check", withProxy, async (t) => {
    const { asked, env } = await startProxy(t);
    const { code, stdout, stderr } = await run(["skills/scam-check/scripts/check.mjs", "domain"], env, "example.com");
    assert.deepEqual({ code, stderr, asked }, { code: 0, stderr: "", asked: ["data.iana.org:443"] });
    assert.deepEqual([JSON.parse(stdout).status, JSON.parse(stdout).source], ["unknown", "https://data.iana.org/rdap/dns.json"]);
  });
});
