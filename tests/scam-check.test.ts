import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

// Run the skill exactly as installed, without a build step or live traffic.
function check(mode: string, input: string | Buffer, network = "process.exit(90)") {
  const preload = "globalThis.fetch = async (url, options) => { " + network + " }";
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(preload),
    "skills/scam-check/scripts/check.mjs", mode,
  ], { input, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

function run(mode: string, input: string | Buffer, network?: string) {
  const result = check(mode, input, network);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

describe("scam-check skill", () => {
  it("keeps email content and URL secrets local and out of output", () => {
    const email = [
      "From: Support <staff@bank.example>",
      "Reply-To: person@other.example",
      "",
      "Send your verification code 849135 immediately.",
      "https://bank.example:secret@fraud.example/private?token=abc#fragment",
    ].join("\n");
    const result = run("email", email);
    assert.ok(result.cues.includes("different From and Reply-To domains"));
    assert.ok(result.cues.includes("request for a secret"));
    assert.equal(result.links[0].host, "fraud.example");
    assert.match(result.links[0].observations.join(), /before @/);
    assert.doesNotMatch(JSON.stringify(result), /849135|staff|person|private|secret@|abc|fragment/);
  });

  it("flags delivery pressure and a short link without following it", () => {
    const result = run("text", "Final notice! Pay the delivery fee at https://bit.ly/example.");
    assert.deepEqual(result.cues, ["time pressure", "delivery fee"]);
    assert.deepEqual(result.links, [{ host: "bit.ly", observations: ["shortened link"] }]);
  });

  it("gives no safety verdict on a benign message or a warning against sharing", () => {
    const result = run("text", "Coffee tomorrow?");
    assert.deepEqual(result.cues, []);
    assert.equal(result.verdict, undefined);
    assert.deepEqual(run("text", "Never share your verification code.").cues, []);
  });

  it("distinguishes a warning from a second request for the code", () => {
    const warning = "Do not share your passcode.";
    assert.deepEqual(run("text", warning).cues, []);
    assert.deepEqual(run("text", warning + " Now send me the passcode.").cues, ["request for a secret"]);
  });

  it("normalizes IP and internationalized hosts without visiting them", () => {
    assert.equal(run("link", "http://0x7f000001/a").host, "127.0.0.1");
    assert.equal(run("link", "https://bücher.example/").host, "xn--bcher-kva.example");
    assert.equal(run("link", "bank.example.login.test/path").host, "bank.example.login.test");
  });

  it("names the site that a host only looks like", () => {
    for (const [host, other] of [
      ["bank.com-login.example", "bank.com"],
      ["www.bank.co.uk.login.example", "bank.co.uk"],
      ["login.bank.com.example.org", "bank.com"],
      ["bank.nl.login.example", "bank.nl"],
      ["bank.es-login.example", "bank.es"],
    ]) assert.deepEqual(run("link", host!).observations, [`looks like ${other} but is another site`], host);
    for (const host of [
      "login.bank.co.uk", "bank.com.be", "www.uk-bank.example", "blog.de.bank.example", "service.gov.bc.ca", "s3.ca-central-1.bank.example",
    ]) assert.deepEqual(run("link", host).observations, [], host);
  });

  it("indicates truncated lists and rejects invalid input before networking", () => {
    const result = run("text", "https://example.com ".repeat(13));
    assert.equal(result.links.length, 12);
    assert.equal(result.omitted, true);
    for (const [mode, value] of [
      ["link", "file:///etc/passwd"], ["email", ""], ["text", "x".repeat(65537)],
      ["domain", "user@example.com"], ["domain", "https://example.com/secret"],
      ["domain", "example.com?token=secret"], ["domain", "127.0.0.1"], ["auto", "secret"],
    ] as const) {
      const rejected = check(mode, value);
      assert.equal(rejected.status, 1);
      assert.equal(rejected.stdout, "");
      assert.doesNotMatch(rejected.stderr, /secret/);
    }
  });

  const registry = `
    if (options.redirect !== 'error') process.exit(91);
    if (url === 'https://data.iana.org/rdap/dns.json')
      return Response.json({ services: [[['com'], ['https://registry.example/api/']]] });
    if (url !== 'https://registry.example/api/domain/example.com') process.exit(92);
  `;
  it("reports only the registration event from the exact registry record", () => {
    const result = run("domain", "EXAMPLE.com", registry + `
      return Response.json({ldhName: 'EXAMPLE.COM', events: [
        { eventAction: 'expiration', eventDate: '2030-01-01T00:00:00Z' },
        { eventAction: 'registration', eventDate: '2000-01-01T00:00:00Z' }
      ]});
    `);
    assert.equal(result.status, "found");
    assert.equal(result.registeredAt, "2000-01-01T00:00:00.000Z");
    assert.equal(result.ageDays, Math.floor((Date.parse(result.checkedAt) - Date.UTC(2000, 0, 1)) / 86400000));
    assert.equal(result.source, "https://registry.example/api/domain/example.com");
  });

  it("asks registries that are missing from IANA's list", () => {
    const result = run("domain", "example.ch", `
      if (url === 'https://data.iana.org/rdap/dns.json') return Response.json({ services: [] });
      if (url !== 'https://rdap.nic.ch/domain/example.ch') process.exit(92);
      return Response.json({ldhName: 'example.ch', events: [{ eventAction: 'registration', eventDate: '2000-01-01' }]});
    `);
    assert.equal(result.registeredAt, "2000-01-01T00:00:00.000Z");
    assert.equal(result.source, "https://rdap.nic.ch/domain/example.ch");
  });

  it("keeps missing, mismatched and unavailable dates unknown", () => {
    for (const response of [
      "throw new Error('offline')",
      "return new Response(null, {status: 429})",
      "return Response.json({ldhName: 'example.com'})",
      "return Response.json({ldhName:'other.com',events:[{eventAction:'registration',eventDate:'2000-01-01T00:00:00Z'}]})",
    ]) {
      const result = run("domain", "example.com", registry + response);
      assert.equal(result.status, "unknown");
      assert.equal(result.ageDays, undefined);
    }
  });

  // An email as it is stored. Mail apps show its HTML part, here in base64, instead of the plain one.
  function source(html: string, headers: string[] = [], attachment = "photo.png") {
    return [
      "MIME-Version: 1.0", ...headers, 'Content-Type: multipart/mixed; boundary="outer"', "",
      "--outer", "Content-Type: multipart/alternative; boundary=inner", "",
      "--inner", "Content-Type: text/plain", "", "Not shown: https://hidden.example/", "",
      "--inner", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "",
      Buffer.from(html).toString("base64").replace(/.{76}/g, "$&\r\n"), "", "--inner--",
      "--outer", `Content-Disposition: attachment; filename="${attachment}"`, "Content-Transfer-Encoding: base64", "",
      "AAAA".repeat(30000), "--outer--", "",
    ].join("\r\n");
  }

  it("reads a whole encoded email and compares what it shows with where it leads", () => {
    const name = "=?utf-8?B?" + Buffer.from("service@bank.com").toString("base64") + "?=";
    const result = run("email", source(`<style>p { color: red }</style>
      <p>Please ver<b>ify your acc</b>ount or it will be susp&#101;nded.</p>
      <a href="https://login.fraud.example/session?user=jane-9917">www.bank.com/login</a>
      <a href="https://bank.com/help">Help</a> <a href="https://bank.com/help">Help</a> <a href="#top">Top</a>`,
    [`From: ${name} <jane@fraud.example>`, "Subject: =?utf-8?Q?Final_notice?="]));
    assert.equal(result.from, "fraud.example");
    assert.deepEqual(result.cues, [
      "sender name shows another domain", "time pressure", "threat of losing access", "request to confirm or update details",
    ]);
    assert.deepEqual(result.links, [
      { host: "login.fraud.example", observations: ["text shows www.bank.com"] },
      { host: "bank.com", observations: [] },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /jane|9917|session|service|Please/);
  });

  it("names the site inside a redirect, open hosting and buttons that write an email", () => {
    const observations = (link: string) => run("email", source(`<p>A message with enough text to read.</p>${link}`)).links[0]?.observations;
    const inside = ["contains a link to fraud.example"];
    assert.deepEqual(observations('<a href="https://mail-filter.example/?url=https%3A%2F%2Ffraud.example%2Fa&amp;data=1">Open</a>'), inside);
    assert.deepEqual(observations('<a href="https://www.google.com/amp/s/fraud.example/a">Open</a>'), inside);
    const encoded = Buffer.from("https://fraud.example/a").toString("base64url");
    assert.deepEqual(observations(`<a href="https://www.bing.com/ck/a?u=a1${encoded}">Open</a>`), inside);
    assert.deepEqual(observations('<a href="https://bank-login.web.app/">Log in</a>'), ["hosting that anyone can use"]);
    assert.deepEqual(observations('<a href="mailto:jane@mail.example?subject=Report">Report the sign-in</a>'), ["writes an email"]);
    assert.equal(observations('<a href="mailto:help@bank.example">help@bank.example</a>'), undefined);
  });

  it("compares registered domains and names risky attachments", () => {
    const cues = (headers: string[], attachment?: string) => run("email", source("<p>The report you asked for is attached.</p>", headers, attachment)).cues;
    assert.deepEqual(cues(["From: Shop <news@mail.shop.co.uk>", "Reply-To: help@shop.co.uk"]), []);
    assert.deepEqual(cues(["From: Shop <news@shop.co.uk>", "Reply-To: help@other.co.uk"]), ["different From and Reply-To domains"]);
    assert.deepEqual(cues(["From: a@shop.example"], "Invoice.pdf.html"), ["attachment that opens a web page or runs code"]);
  });

  it("repeats what the last mail server recorded about the sender", () => {
    const dmarc = (...headers: string[]) => run("email", source("<p>The report you asked for is attached.</p>", headers)).dmarc;
    const other = "Authentication-Results: mx.fraud.example; dmarc=pass header.from=bank.example";
    assert.equal(dmarc("From: a@bank.example"), null);
    assert.equal(dmarc("Authentication-Results: mx.mail.example;\r\n spf=softfail; dmarc=fail header.from=bank.example", other), "fail");
    assert.equal(dmarc("Authentication-Results: dkim.mail.example; dkim=none", other), null);
    assert.equal(dmarc("Authentication-Results: dkim.mail.example; dkim=none", "Authentication-Results: dmarc.mail.example; dmarc=none"), "none");
  });

  it("shows an encoded email as its reader sees it, without full links", () => {
    const html = '<title>Hidden</title><p>Hello Jane,</p><!-- hidden --><p>open <a href="https://fraud.example/?t=9917">your invoice</a> or https://fraud.example/?t=9917 now.</p>';
    const result = run("read", source(html, ["From: Billing <a@fraud.example>", "Subject: Invoice https://fraud.example/?t=9917"]));
    assert.equal(result.from, "Billing <a@fraud.example>");
    assert.equal(result.subject, "Invoice [fraud.example]");
    assert.equal(result.text, "Hello Jane,\n\nopen your invoice or [fraud.example] now.");
    assert.deepEqual(result.attachments, ["photo.png"]);
  });

  it("recognizes common scam stories", () => {
    for (const [text, cue] of [
      ["Hi Mum, I dropped my phone in the sink. This is my new number.", "familiar person with a new number"],
      ["Your parcel could not be delivered. Choose a new date.", "delivery problem"],
      ["You have a tax refund waiting.", "prize, refund or other money to collect"],
      ["You have an unpaid toll balance.", "fee, fine or debt to pay"],
      ["Earn £300 per day from your sofa.", "job or easy money offer"],
      ["Let's continue on WhatsApp.", "move to another chat app"],
      ["Reply Y, then exit and open the link again.", "reply needed to open the link"],
      ["A new device signed in. If this wasn't you, act on it.", "alert about something you did not do"],
      ["Please update your billing information.", "request to confirm or update details"],
      ["You have 4 undelivered messages.", "mail held back or mailbox full"],
      ["Dear jane@mail.example, your documents are ready.", "greeting by email address"],
    ]) assert.deepEqual(run("text", text!).cues, [cue], text);
  });

  it("keeps quiet on ordinary messages", () => {
    for (const text of [
      "Your parcel was left with a neighbour at 14:05.",
      "Your code is 482913. Don't share it with anyone.",
      "Fine, see you at the station. I'll pay for dinner.",
      "You won't believe who I met today.",
      "Free shipping on all orders. Gift cards available in store.",
      "We're hiring! Read about remote work in this issue.",
      "Our summer newsletter" + "\u200c\u00a0".repeat(40) + "The layer is 5 μm thick.",
    ]) assert.deepEqual(run("text", text).cues, [], text);
  });

  it("finds links as people write them", () => {
    const hosts = (text: string) => run("text", text).links.map((link: { host: string }) => link.host);
    assert.deepEqual(hosts("Pay at toll-pay.example/r/9917 or log in at secure-bank.com.Thanks"), ["toll-pay.example", "secure-bank.com"]);
    assert.deepEqual(hosts("Web:https://a.example/x, more...secure-bank.com, “https://b.example”, *https://c.example*"),
      ["a.example", "secure-bank.com", "b.example", "c.example"]);
    assert.deepEqual(hosts("https://a.example/?next=https://b.example/x"), ["a.example"]);
    assert.deepEqual(hosts("See you today.Click he.re or write to jane@bank.com, e.g. at noon."), []);
  });

  it("warns about letters from another alphabet inside a word", () => {
    assert.deepEqual(run("text", "Your \u0410pple order").cues, ["look-alike letters or reversed text"]);
    assert.deepEqual(run("text", "Привет, Apple").cues, []);
  });

  it("reads pasted, damaged and UTF-16 messages and rejects Outlook files", () => {
    const pasted = run("email", 'From: "bank.com" <a@fraud.example>\nSubject: Final notice\n\nYour card has been blocked.');
    assert.deepEqual(pasted.cues, ["sender name shows another domain", "time pressure", "threat of losing access"]);
    const cut = source("<p>Your card has been blocked.</p>".repeat(20)).replace("utf-8", "unknown").slice(0, 700);
    assert.deepEqual(run("email", cut).cues, ["threat of losing access"]);
    assert.deepEqual(run("text", Buffer.from("\ufeffYour card has been blocked.", "utf16le")).cues, ["threat of losing access"]);
    const outlook = check("email", Buffer.from("d0cf11e0a1b11ae1", "hex"));
    assert.equal(outlook.status, 1);
    assert.match(outlook.stderr, /\.eml/);
  });
});
