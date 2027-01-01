import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { describe, it, type TestContext } from "node:test";
import { inferMailProvider } from "../src/lookups/domain.js";
import { lookupEmail } from "../src/lookups/email.js";

interface World {
  /** Mail servers by domain. A domain that is not listed has no DNS records. */
  mx?: Record<string, string[]>;
  /** The public list of disposable domains, or an answer in place of it. */
  list?: string[] | (() => Response | Promise<Response>);
  /** What GitHub answers by path, for example "user/583231". Everything else is unknown to it. */
  github?: Record<string, { status?: number; body: unknown }>;
}

/** Looks up an address without the network and records which web addresses were asked. */
async function lookUp(t: TestContext, email: string, { mx = {}, list = [], github = {} }: World = {}) {
  const asked: string[] = [];
  const names: string[] = [];
  const noRecord = async (name: string): Promise<never> => {
    names.push(name);
    throw Object.assign(new Error("no record"), { code: "ENODATA" });
  };
  for (const method of ["resolve4", "resolve6", "resolveNs", "resolveTxt", "resolveCaa"] as const) t.mock.method(Resolver.prototype, method, noRecord);
  t.mock.method(Resolver.prototype, "resolveMx", async (name: string) =>
    mx[name] ? mx[name].map((exchange, priority) => ({ exchange, priority })) : noRecord(name),
  );
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    asked.push(url);
    if (url.endsWith("/disposable_email_blocklist.conf")) {
      return Array.isArray(list) ? new Response(["mailinator.com", ...list, ""].join("\n")) : list();
    }
    const answer = url.startsWith("https://api.github.com/") && github[url.slice("https://api.github.com/".length)];
    return answer ? new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 }) : new Response("", { status: 404 });
  };
  const result = await lookupEmail(email, { fetch });
  const { reason, ...is } = result.data.classification;
  return { result, asked, names, reason, is: Object.entries(is).flatMap(([name, yes]) => (yes ? [name] : [])) };
}

const company = { "firm.example": ["mx.firm.example"] };

describe("reading an email address", () => {
  it("finds the address in what people paste", async (t) => {
    const hash = createHash("sha256").update("jane.doe@firm.example").digest("hex");
    for (const pasted of [
      "Jane Doe <Jane.Doe@firm.example>",
      '"Doe, Jane" <jane.doe@firm.example>;',
      "mailto:jane.doe@firm.example?subject=Hello%20you&cc=bob@firm.example",
      "E-mail: jane.doe@firm.example.",
      "“jane.doe@firm.example”,",
      "[jane.doe@firm.example](mailto:jane.doe@firm.example)",
      "jane.doe@\u200bfirm.example",
      "ｊａｎｅ．ｄｏｅ＠ｆｉｒｍ．ｅｘａｍｐｌｅ",
    ]) {
      const { result, asked } = await lookUp(t, pasted, { mx: company });
      assert.deepEqual([result.status, result.data.email, result.data.domain], ["ok", "jane.doe@firm.example", "firm.example"], pasted);
      assert.ok(asked.includes(`https://gravatar.com/${hash}.json`), pasted);
    }
  });

  it("refuses what is not an address, without asking anyone", async (t) => {
    for (const text of [
      "jane..doe@firm.example",
      ".jane@firm.example",
      "jane.@firm.example",
      "jane@bob@firm.example",
      "jane@[192.0.2.1]",
      "jane@192.0.2.1",
      "jane@fi_rm.example",
      "https://jane:secret@firm.example/",
      `${"j".repeat(65)}@firm.example`,
    ]) {
      const { result, asked, names } = await lookUp(t, text, { mx: company });
      assert.deepEqual([result.status, result.data.validSyntax, asked, names], ["error", false, [], []], text);
    }
  });

  it("asks for one address at a time", async (t) => {
    const { result, asked } = await lookUp(t, "jane@firm.example, Bob <bob@firm.example>, jane@firm.example", { mx: company });
    assert.equal(result.status, "error");
    assert.equal(result.summary, "Found 2 email addresses. Look up one at a time.");
    assert.match(result.warnings.join(), /jane@firm\.example, bob@firm\.example/);
    assert.deepEqual(asked, []);
  });

  it("asks DNS for the real name of an international domain", async (t) => {
    const { result } = await lookUp(t, "jane@münchen.example", { mx: { "xn--mnchen-3ya.example": ["mx.firm.example"] } });
    assert.deepEqual([result.status, result.data.email, result.data.domain], ["ok", "jane@münchen.example", "xn--mnchen-3ya.example"]);
  });

  it("knows shared addresses in several languages", async (t) => {
    for (const name of ["kontakt", "accueil", "reservas", "segreteria", "iletisim", "postmaster", "kundenservice", "info.berlin", "office-paris"]) {
      const { is } = await lookUp(t, `${name}@firm.example`, { mx: company });
      assert.deepEqual(is, ["isRoleAddress", "isCorporateCandidate"], name);
    }
    assert.deepEqual((await lookUp(t, "peter.post@firm.example", { mx: company })).is, ["isCorporateCandidate"]);
  });
});

describe("what a mail domain says about an address", () => {
  it("tells personal mailboxes from companies at the same provider", async (t) => {
    const mx = {
      "web.de": ["mx-ha02.web.de"],
      "hotmail.co.uk": ["eur.olc.protection.outlook.com"],
      "yahoo.fr": ["europe.mta.mail.yahoo.com"],
      "engineer.com": ["mx00.mail.com"],
      "outlook-firm.example": ["outlook-firm-example.mail.protection.outlook.com"],
      "gmail-firm.example": ["aspmx.l.google.com"],
      "yahoo-firm.example": ["mx-biz.mail.am0.yahoodns.net"],
      "gmx-firm.example": ["dhmx01.emig.gmx.net"],
    };
    for (const domain of ["web.de", "hotmail.co.uk", "yahoo.fr", "engineer.com"]) {
      const { result, is, reason } = await lookUp(t, `jane@${domain}`, { mx });
      assert.deepEqual(is, ["isFreeWebmail"], domain);
      assert.match(reason ?? "", /personal mailboxes/, domain);
      assert.match(result.summary, /: personal mailbox, MX active/, domain);
    }
    for (const domain of ["outlook-firm.example", "gmail-firm.example", "yahoo-firm.example", "gmx-firm.example"]) {
      const { is, reason } = await lookUp(t, `jane@${domain}`, { mx });
      assert.deepEqual([is, reason], [["isCorporateCandidate"], null], domain);
    }
  });

  it("recognizes disposable addresses by their mail server and by the public list", async (t) => {
    const mx = { "new-today.example": ["generator.email"], "listed.example": ["mx.listed.example"], "a.listed.example": ["mx.listed.example"], ...company };
    const list = ["listed.example"];
    const byServer = await lookUp(t, "x@new-today.example", { mx, list });
    assert.deepEqual([byServer.is, byServer.reason], [["isDisposable"], "Its mail server generator.email belongs to a disposable email service."]);
    for (const domain of ["listed.example", "a.listed.example"]) {
      const { result, is, reason } = await lookUp(t, `x@${domain}`, { mx, list });
      assert.deepEqual([is, reason], [["isDisposable"], '"listed.example" is on the public list of disposable email domains.'], domain);
      const receipt = result.evidence.find((item) => item.source === "disposable-email-domains");
      assert.ok(receipt && result.candidates[0]?.evidenceIds.includes(receipt.id), domain);
    }
    assert.deepEqual((await lookUp(t, "x@firm.example", { mx, list })).is, ["isCorporateCandidate"]);
  });

  it("does not ask for the list when the domain is known, and says when the list gave no answer", async (t) => {
    const known = await lookUp(t, "jane@gmail.com", { mx: { "gmail.com": ["gmail-smtp-in.l.google.com"] } });
    assert.ok(!known.asked.some((url) => url.includes("blocklist")));

    const signInPage = () => new Response("<html>Sign in to this network</html>");
    const offline = () => Promise.reject(new Error("offline"));
    for (const [list, error] of [[signInPage, "unexpected answer"], [offline, "offline"]] as const) {
      const { result, is } = await lookUp(t, "jane@firm.example", { mx: company, list });
      assert.deepEqual(is, ["isCorporateCandidate"]);
      assert.match(result.warnings.join(), new RegExp(`list of disposable domains could not be read \\(${error}\\)`));
      assert.deepEqual(result.meta.sourcesFailed, [{ source: "disposable-email-domains", error }]);
    }
  });

  it("does not take an alias for the address of the company that forwards it", async (t) => {
    for (const domain of ["privaterelay.appleid.com", "guest.booking.com", "jane.mozmail.com", "duck.com"]) {
      const { is, result } = await lookUp(t, `a1b2c3@${domain}`, { mx: { [domain]: ["mx.firm.example"] } });
      assert.deepEqual(is, ["isAlias"], domain);
      assert.match(result.warnings.join(), /hide the real address/, domain);
    }
  });

  it("points out a misspelled provider, but not a real country name or a similar company", async (t) => {
    const mx = ["mx.parked.example"];
    for (const [domain, meant] of [["gmial.com", "gmail.com"], ["gmal.com", "gmail.com"], ["gmail.con", "gmail.com"], ["hotmail.co", "hotmail.com"], ["outllok.com", "outlook.com"]] as const) {
      const { result, is, reason } = await lookUp(t, `jane@${domain}`, { mx: { [domain]: mx }, list: [domain] });
      assert.deepEqual([is, reason], [[], `"${domain}" looks like a misspelling of "${meant}".`]);
      assert.ok(result.warnings.includes(reason ?? ""), domain);
    }
    assert.deepEqual((await lookUp(t, "jane@hotmail.fr", { mx: { "hotmail.fr": ["eur.olc.protection.outlook.com"] } })).is, ["isFreeWebmail"]);
    for (const domain of ["grail.com", "cloud.com", "gmail.firm.example"]) {
      assert.deepEqual((await lookUp(t, `jane@${domain}`, { mx: { [domain]: mx } })).is, ["isCorporateCandidate"], domain);
    }
  });

  it("says that a domain without DNS records can't receive email", async (t) => {
    const { result, is } = await lookUp(t, "jane@gmial.example");
    assert.deepEqual(is, []);
    assert.match(result.warnings.join(), /"gmial\.example" has no DNS records, so it can't receive email/);
  });

  it("does not call the servers of personal mailboxes business products", () => {
    assert.equal(inferMailProvider(["alt1.gmail-smtp-in.l.google.com", "gmail-smtp-in.l.google.com"]), "Gmail");
    assert.equal(inferMailProvider(["eur.olc.protection.outlook.com"]), "Outlook.com");
    assert.equal(inferMailProvider(["aspmx.l.google.com"]), "Google Workspace");
    assert.equal(inferMailProvider(["firm-example.mail.protection.outlook.com"]), "Microsoft 365");
  });
});

describe("no-reply addresses of GitHub and GitLab", () => {
  const octocat = { login: "octocat", name: "The Octocat", html_url: "https://github.com/octocat" };

  it("names the GitHub account by its ID, also after it was renamed", async (t) => {
    const { result, is, asked } = await lookUp(t, "583231+old-name@users.noreply.github.com", { github: { "user/583231": { body: octocat } } });
    assert.deepEqual([result.status, is], ["ok", ["isAlias"]]);
    assert.deepEqual(result.data.account, {
      platform: "github", username: "octocat", id: 583231, displayName: "The Octocat", url: "https://github.com/octocat", exists: true,
    });
    assert.match(result.summary, /GitHub account octocat \(The Octocat\)/);
    assert.equal(result.candidates[0]?.identifiers.github, "octocat");
    assert.ok(!asked.some((url) => url.includes("/users/old-name")));
  });

  it("says that a name without an ID may have changed hands", async (t) => {
    const { result } = await lookUp(t, "octocat@users.noreply.github.com", { github: { "users/octocat": { body: octocat } } });
    assert.deepEqual([result.data.account?.id, result.data.account?.exists], [null, true]);
    assert.match(result.unknowns.join(), /no account ID\. The name "octocat" may belong to someone else/);
  });

  it("tells a deleted account from one that could not be checked", async (t) => {
    const address = "583231+octocat@users.noreply.github.com";
    const deleted = await lookUp(t, address);
    assert.equal(deleted.result.data.account?.exists, false);
    assert.match(deleted.result.warnings.join(), /GitHub shows no account with the ID 583231\. It was deleted or hidden/);

    const limited = await lookUp(t, address, { github: { "user/583231": { status: 403, body: { message: "API rate limit exceeded" } } } });
    assert.deepEqual([limited.result.data.account?.username, limited.result.data.account?.exists], ["octocat", null]);
    assert.deepEqual(limited.result.meta.sourcesFailed, [{ source: "github-account", error: "HTTP 403" }]);
  });

  it("reads the name in a GitLab address and in a bot's address", async (t) => {
    const gitlab = await lookUp(t, "42-jane-doe@users.noreply.gitlab.com");
    assert.deepEqual([gitlab.result.data.account?.platform, gitlab.result.data.account?.username, gitlab.result.data.account?.id], ["gitlab", "jane-doe", 42]);
    const bot = await lookUp(t, "49699333+dependabot[bot]@users.noreply.github.com", { github: { "user/49699333": { body: { login: "dependabot[bot]", name: null, html_url: "https://github.com/apps/dependabot" } } } });
    assert.equal(bot.result.data.account?.url, "https://github.com/apps/dependabot");
  });
});
