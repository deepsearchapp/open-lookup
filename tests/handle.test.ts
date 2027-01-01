import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupHandle } from "../src/lookups/handle.js";
import type { HandlePlatform } from "../src/types.js";

interface Answers {
  github?: { blog?: string; bio?: string; accounts?: string[]; requestsLeft?: number };
  hackernews?: string;
  bluesky?: { handle?: string; did?: string; description?: string };
  keybase?: Array<{ service_url: string; state?: number }>;
  npm?: string[];
  huggingface?: { path: string; body: unknown };
  orcid?: string[];
}

/** Looks up "ada" with these answers. A platform without an answer has no such profile. */
async function lookUp(answers: Answers, handle = "ada") {
  const requests: string[] = [];
  const json = (body: unknown, headers = {}) => new Response(JSON.stringify(body), { headers });
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    const { github, hackernews, bluesky, keybase, npm, huggingface, orcid } = answers;
    if (url.endsWith("/social_accounts") && github) return json((github.accounts ?? []).map((account) => ({ provider: "generic", url: account })));
    if (url.includes("api.github.com") && github) return json({ login: "ada", blog: github.blog, bio: github.bio }, { "x-ratelimit-remaining": String(github.requestsLeft ?? 59) });
    if (url.includes("firebaseio.com")) return json(hackernews === undefined ? null : { id: "ada", about: hackernews });
    if (url.includes("bsky.app") && bluesky) return json({ handle: "ada.bsky.social", ...bluesky });
    if (url.includes("keybase.io")) return json({ them: [keybase ? { basics: { username: "ada" }, proofs_summary: { all: keybase } } : null] });
    if (url.includes("npmjs.org")) return json({ total: npm?.length ?? 0, objects: (npm ?? []).map((repository, i) => ({ package: { name: `package-${i}`, links: { repository } } })) });
    if (huggingface && url.includes(huggingface.path)) return json(huggingface.body);
    if (url.includes("pub.orcid.org") && orcid) return json({ name: {}, "researcher-urls": { "researcher-url": orcid.map((value) => ({ url: { value } })) } });
    return new Response("{}", { status: 404 });
  };
  const platforms: HandlePlatform[] = ["github", "hackernews", "bluesky", "npm", "huggingface", "orcid", "keybase"];
  const res = await lookupHandle(handle, { platforms: platforms.filter((platform) => platform !== "orcid" || answers.orcid), fetch });
  const links = Object.fromEntries(res.data.profiles.map(({ platform, links: found }) => [platform, found]));
  const hints = res.data.crossLinkHints.map(({ basis, platforms: linked, sharedDomain }) => [basis, ...linked, ...(sharedDomain ? [sharedDomain] : [])].join(" "));
  return { res, links, hints, requests };
}

describe("links between profiles with the same username", () => {
  it("shows which profiles a Keybase signature proves to belong together", async () => {
    const { res, links, hints } = await lookUp({
      github: {},
      hackernews: "",
      keybase: [
        { service_url: "https://github.com/Ada", state: 1 },
        { service_url: "https://news.ycombinator.com/user?id=ada", state: 2 },
        { service_url: "https://ada.example", state: 1 },
      ],
    });
    assert.deepEqual(hints, ["signed_proof keybase github"]);
    assert.deepEqual(links.keybase, [
      { url: "https://github.com/Ada", proven: true, listed: true },
      { url: "https://ada.example", proven: true, listed: null },
    ]);
    assert.match(res.summary, /Cross-link hints: keybase proves github\./);
    assert.deepEqual(res.warnings, []);
  });

  it("warns when an owner proves or lists another account than the one found", async () => {
    const { res, links, hints } = await lookUp({
      github: { accounts: ["https://bsky.app/profile/ada.example"] },
      bluesky: {},
      keybase: [{ service_url: "https://github.com/ada-lovelace", state: 1 }],
    });
    assert.deepEqual(hints, []);
    assert.deepEqual(links.github, [{ url: "https://bsky.app/profile/ada.example", proven: false, listed: false }]);
    assert.deepEqual(res.warnings, [
      "The owner of github @ada says that https://bsky.app/profile/ada.example is theirs, so github @ada and bluesky @ada.bsky.social may belong to two different people.",
      "The owner of keybase @ada proved with a signature that https://github.com/ada-lovelace is theirs, so keybase @ada and github @ada may belong to two different people.",
    ]);
  });

  it("knows a Bluesky account by its permanent ID", async () => {
    const accounts = ["https://bsky.app/profile/did:plc:ada123"];
    assert.deepEqual((await lookUp({ github: { accounts }, bluesky: { did: "did:plc:ada123" } })).hints, ["one_way_link github bluesky"]);
    assert.equal((await lookUp({ github: { accounts }, bluesky: { did: "did:plc:other" } })).res.warnings.length, 1);
  });

  it("tells links in both directions from links in one", async () => {
    const mutual = await lookUp({ github: { accounts: ["https://bsky.app/profile/ada.bsky.social"] }, bluesky: { description: "Code: github.com/ada" } });
    assert.deepEqual(mutual.hints, ["mutual_links github bluesky"]);
    const oneWay = await lookUp({ github: {}, bluesky: { description: "Code: https://github.com/ada." } });
    assert.deepEqual(oneWay.hints, ["one_way_link bluesky github"]);
    assert.match(oneWay.res.data.crossLinkHints[0]!.note, /^bluesky @ada\.bsky\.social links to github @ada, but not the other way around/);
  });

  it("reads all of a Hacker News text, and takes no project for the owner's account", async () => {
    const text = `${"I like engines. ".repeat(30)}<p>Code: https:&#x2F;&#x2F;github.com&#x2F;ada<p>I help with https:&#x2F;&#x2F;github.com&#x2F;engines&#x2F;analytical`;
    const { hints, links } = await lookUp({ github: {}, hackernews: text });
    assert.deepEqual(hints, ["one_way_link hackernews github"]);
    assert.deepEqual(links.hackernews, [
      { url: "https://github.com/ada", proven: false, listed: true },
      { url: "https://github.com/engines/analytical", proven: false, listed: null },
    ]);
    const employer = await lookUp({ github: {}, hackernews: "I work at https://github.com/engines" });
    assert.deepEqual([employer.hints, employer.res.warnings], [[], []]);
  });

  it("links npm packages to the GitHub account that they come from", async () => {
    const own = await lookUp({ github: {}, npm: ["git+https://github.com/engines/core.git", "git+https://github.com/ada/notes.git"] });
    assert.deepEqual(own.hints, ["one_way_link npm github"]);
    const others = await lookUp({ github: {}, npm: ["git+https://github.com/engines/core.git"] });
    assert.deepEqual(others.hints, []);
  });

  it("links profiles that name the same account elsewhere", async () => {
    const { res, hints } = await lookUp({ github: { accounts: ["https://x.com/ada_l"] }, keybase: [{ service_url: "https://twitter.com/Ada_L", state: 1 }] });
    assert.deepEqual(hints, ["shared_account github keybase"]);
    assert.equal(res.data.crossLinkHints[0]!.sharedAccount, "twitter.com/ada_l");
    assert.match(res.summary, /Cross-link hints: github and keybase share twitter\.com\/ada_l\./);
    const different = await lookUp({ github: { accounts: ["https://x.com/ada_l"] }, keybase: [{ service_url: "https://twitter.com/ada_b", state: 1 }] });
    assert.deepEqual(different.hints, []);
  });

  it("does not link people because they have pages on the same site", async () => {
    const pages = await lookUp({ github: { blog: "https://blog.example/@ada" }, bluesky: { description: "https://blog.example/@other-ada" } });
    assert.deepEqual(pages.hints, []);
    const same = await lookUp({ github: { blog: "https://blog.example/@ada" }, bluesky: { description: "https://blog.example/@ada/" } });
    assert.deepEqual(same.hints, ["shared_domain github bluesky blog.example"]);
  });

  it("keeps the last GitHub requests of the hour for looking up profiles", async () => {
    const early = await lookUp({ github: { accounts: ["https://mastodon.example/@ada"], requestsLeft: 20 } });
    assert.deepEqual(early.links.github, [{ url: "https://mastodon.example/@ada", proven: false, listed: null }]);
    const late = await lookUp({ github: { accounts: ["https://mastodon.example/@ada"], requestsLeft: 19 } });
    assert.ok(!late.requests.some((url) => url.endsWith("/social_accounts")));
    assert.equal(late.res.data.profilesFound, 1);
    assert.ok(late.res.meta.sourcesFailed.some(({ source }) => source === "github-social-accounts"));
  });

  it("starts with the profile that a link leads to", async () => {
    const huggingface = { path: "/api/users/ada/", body: { user: "ada", fullname: "Ada" } };
    const { res } = await lookUp({ github: {}, huggingface }, "https://huggingface.co/ada/engine");
    assert.deepEqual(res.data.profiles.map(({ platform }) => platform), ["huggingface", "github"]);
    assert.equal(res.normalizedQuery, "ada");
    const gone = await lookUp({ hackernews: "" }, "github.com/ada");
    assert.match(gone.res.summary, /Found 1 .* hackernews\. There is no account at github\.com\/ada\./);
  });

  it("says which profiles link back to an account on another site", async () => {
    const answers: Answers = { hackernews: "", bluesky: {}, keybase: [{ service_url: "https://twitter.com/Ada", state: 1 }] };
    const { res } = await lookUp(answers, "https://x.com/ada/status/1");
    assert.equal(res.data.profiles[0]!.platform, "keybase");
    assert.match(res.summary, /x\.com\/ada itself is not checked, but keybase @ada links to it\./);
    const stranger = await lookUp({ github: { accounts: ["https://x.com/ada_l"] } }, "https://x.com/ada");
    assert.match(stranger.res.summary, /x\.com\/ada itself is not checked, and no profile found links to it\./);
  });

  it("looks up usernames that start with an underscore", async () => {
    const { res, requests } = await lookUp({ hackernews: "" }, "_ada_");
    assert.equal(res.status, "ok");
    assert.ok(requests.some((url) => url.includes("/user/_ada_.json")));
  });

  it("counts Hacker News as checked for a name that can't exist there", async () => {
    const fetch: typeof globalThis.fetch = async () => new Response('{"error":"Invalid path: Invalid token in path"}', { status: 400 });
    const res = await lookupHandle("ada.example", { platforms: ["hackernews"], fetch });
    assert.equal(res.status, "not_found");
    assert.deepEqual(res.data.platformsChecked, ["hackernews"]);
  });

  it("finds organizations on Hugging Face", async () => {
    const { res } = await lookUp({ huggingface: { path: "/api/organizations/ada/", body: { name: "ada", fullname: "Ada Labs", numModels: 3 } } });
    assert.equal(res.data.profiles[0]?.displayName, "Ada Labs");
    assert.equal(res.data.profiles[0]?.metrics.type, "Organization");
  });

  it("lists the websites of an ORCID record", async () => {
    const { links } = await lookUp({ orcid: ["https://ada.example/papers"] }, "0000-0002-1825-0097");
    assert.deepEqual(links.orcid, [{ url: "https://ada.example/papers", proven: false, listed: null }]);
  });
});
