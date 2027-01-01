import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

// Run the skill exactly as installed, without a build step or live traffic.
function check(mode: string, input: string, network = "process.exit(90)") {
  const preload = "globalThis.fetch = async (url, options) => { " + network + " }";
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(preload),
    "skills/scam-check/scripts/check.mjs", mode,
  ], { input, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

function run(mode: string, input: string, network?: string) {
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
});
