import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { describe, it } from "node:test";
import { inferMailProvider, lookupDomain } from "../src/lookups/domain.js";

describe("mail provider of a domain", () => {
  it("is known from the names of its mail servers", () => {
    for (const [server, provider] of [
      ["acme-example.o-v1.mx.microsoft", "Microsoft 365"],
      ["acme-example.mail.protection.partner.outlook.cn", "Microsoft 365"],
      ["mx.zoho.in", "Zoho Mail"],
      ["mxbiz1.qq.com", "Tencent Exmail"],
      ["mx3.qq.com", "QQ Mail"],
      ["mx00.ionos.co.uk", "IONOS"],
      ["MX1.MAIL.OVH.NET.", "OVHcloud"],
      ["smtpin.rzone.de", "STRATO"],
      ["mxa-0012ab34.gslb.gpphosted.com", "Proofpoint"],
      ["mx1-us1.ppe-hosted.com", "Proofpoint Essentials"],
      ["mailstream-syd.area1.cloudflare.net", "Cloudflare Email Security"],
      ["route1.mx.cloudflare.net", "Cloudflare Email Routing"],
      ["inbound-smtp.eu-west-1.amazonaws.com", "Amazon SES or WorkMail"],
    ]) {
      assert.equal(inferMailProvider([server!]), provider, server);
    }
  });

  it("is the one with the mailboxes if a filter is listed too", () => {
    assert.equal(inferMailProvider(["mx01.hornetsecurity.com", "acme-example.mail.protection.outlook.com"]), "Microsoft 365");
  });

  it("isn't taken from names that only look similar", () => {
    for (const server of ["mx.acme.example", "mx.notgoogle.com", "aspmx.l.google.com.acme.example", "ec2-203-0-113-7.compute-1.amazonaws.com"]) {
      assert.equal(inferMailProvider([server]), null, server);
    }
  });

  it("is replaced by the name of the mail server if it isn't known", async (t) => {
    const mx = [
      { exchange: "backup.mailhost.example", priority: 20 },
      { exchange: "mx1.mailhost.example", priority: 10 },
    ];
    for (const method of ["resolve4", "resolve6", "resolveMx", "resolveNs", "resolveTxt", "resolveCaa"] as const) {
      t.mock.method(Resolver.prototype, method, async () => (method === "resolveMx" ? mx : []));
    }
    const res = await lookupDomain("acme.example", { fetch: async () => new Response("", { status: 404 }) });
    assert.equal(res.summary, "acme.example: mail mx1.mailhost.example.");
    assert.ok(res.candidates[0]?.signals.includes("Mail: mx1.mailhost.example"));
    assert.equal(res.data.dns.mailProviderHint, null);
  });
});
