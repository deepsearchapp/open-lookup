import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { diagnose, formatDiagnosis } from "../src/doctor.js";

describe("open-lookup doctor", () => {
  it("asks the sites that the README names for each lookup", async (t) => {
    Object.assign(process.env, { HTTPS_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" });
    t.after(() => {
      delete process.env.HTTPS_PROXY;
      delete process.env.NODE_USE_ENV_PROXY;
    });
    const asked = (await diagnose({ fetch: async () => new Response("{}") })).publicSources;
    const [, section] = readFileSync("README.md", "utf8").split("## Behind a proxy");
    const rows = [...section!.matchAll(/^\| `(\w+)` \| (.*) \|$/gm)];
    assert.equal(rows.length, 6);
    for (const [, lookup, sites] of rows) {
      const named = [...sites!.matchAll(/`([\w-]+(?:\.[\w-]+)+)`/g)].map(([, site]) => site);
      assert.deepEqual(asked.filter(({ lookups }) => lookups.includes(lookup!)).map(({ site }) => site).sort(), named.sort(), lookup);
    }
  });

  it("names the lookups that a site is for, and what to allow if a proxy blocks it", async (t) => {
    t.mock.method(Resolver.prototype, "resolve4", async () => ["192.0.2.1"]);
    for (const method of ["resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
      t.mock.method(Resolver.prototype, method, async () => []);
    }
    const report = await diagnose({
      fetch: async (input) => {
        const { host } = new URL(String(input));
        if (host === "www.sec.gov") return new Response("", { status: 403, headers: { "x-deny-reason": "host_not_allowed" } });
        if (host === "api.gleif.org") throw new TypeError("fetch failed", { cause: { code: "ETIMEDOUT" } });
        return new Response("{}", { status: host === "www.reddit.com" ? 403 : 200 });
      },
    });
    const text = formatDiagnosis(report, "markdown").replace(/, \d+ms/g, "");
    for (const line of [
      "- **www.sec.gov** (company): blocked by a proxy",
      "- **api.gleif.org** (company): fetch failed (ETIMEDOUT)",
      "- **api.github.com** (company, handle, email): OK",
      "- **www.reddit.com** (handle): HTTP 403",
      "- **DNS** (domain, email): OK",
    ]) {
      assert.ok(text.includes(`${line}\n`), `${line}\n\n${text}`);
    }
    assert.match(text, /Allow them in the network settings: www\.sec\.gov\n$/);
    const unreachable = report.publicSources.filter(({ error }) => error).map(({ site }) => site);
    assert.deepEqual(unreachable, ["www.sec.gov", "api.gleif.org"]);
  });
});
