import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accountAt, accountBehind, addressesIn } from "../src/core/account-links.js";

describe("account links", () => {
  it("recognizes the profile address of each platform", () => {
    const profiles: Record<string, [string, string]> = {
      "https://github.com/ada": ["github", "ada"],
      "http://www.github.com/ada/?tab=repositories": ["github", "ada"],
      "https://gist.github.com/ada": ["github", "ada"],
      "https://ada.github.io/": ["github", "ada"],
      "https://news.ycombinator.com/user?id=ada": ["hackernews", "ada"],
      "https://bsky.app/profile/ada.example": ["bluesky", "ada.example"],
      "https://old.reddit.com/u/ada": ["reddit", "ada"],
      "https://www.reddit.com/user/ada/": ["reddit", "ada"],
      "https://www.npmjs.com/~ada": ["npm", "ada"],
      "https://pypi.org/user/ada/": ["pypi", "ada"],
      "https://huggingface.co/ada": ["huggingface", "ada"],
      "https://orcid.org/0000-0002-1825-0097": ["orcid", "0000-0002-1825-0097"],
      "https://keybase.io/ada/sigs/abc": ["keybase", "ada"],
    };
    for (const [url, [platform, account]] of Object.entries(profiles)) assert.deepEqual(accountAt(url), { platform, account }, url);
    for (const url of ["https://github.com/ada/notes", "https://ada.github.io/notes", "https://reddit.com/r/ada", "https://ada.example", "https://notgithub.com/ada"]) {
      assert.equal(accountAt(url), null, url);
    }
  });

  it("finds the account behind a link", () => {
    const links: Record<string, [string | null, string, string]> = {
      "https://github.com/ada/notes/issues/1": ["github", "ada", "github.com/ada"],
      "https://github.com/orgs/engines/repositories": ["github", "engines", "github.com/orgs/engines"],
      "https://huggingface.co/datasets/ada/engines": ["huggingface", "ada", "huggingface.co/datasets/ada"],
      "https://bsky.app/profile/ada.example/post/3k": ["bluesky", "ada.example", "bsky.app/profile/ada.example"],
      "https://news.ycombinator.com/user?id=ada": ["hackernews", "ada", "news.ycombinator.com/user?id=ada"],
      "x.com/ada/status/1": [null, "ada", "x.com/ada"],
      "https://uk.linkedin.com/in/ada-l/": [null, "ada-l", "uk.linkedin.com/in/ada-l"],
      "https://www.instagram.com/ada.l/?hl=en": [null, "ada.l", "instagram.com/ada.l"],
      "https://www.youtube.com/@ada/videos": [null, "ada", "youtube.com/@ada"],
      "https://mastodon.example/@ada/109": [null, "ada", "mastodon.example/@ada"],
    };
    for (const [url, [platform, account, address]] of Object.entries(links)) assert.deepEqual(accountBehind(url), { platform, account, address }, url);
    for (const url of [
      "https://github.com/topics/ada", "https://github.com/pricing", "https://ada.github.io", "https://huggingface.co/datasets/ada", "https://bsky.app/profile/did:plc:ada",
      "https://twitter.com/intent/tweet?text=ada", "https://www.instagram.com/p/ada/", "https://www.linkedin.com/company/ada", "https://www.npmjs.com/package/@ada/core", "https://ada.example/notes", "ada@engines.example",
    ]) {
      assert.equal(accountBehind(url), null, url);
    }
  });

  it("finds addresses in a text", () => {
    assert.deepEqual(addressesIn("Site: https://ada.example/ (blog), code at github.com/ada, mail ada@engines.example. I use node.js and Pipedream.com."), [
      "https://ada.example/",
      "https://github.com/ada",
    ]);
    assert.deepEqual(addressesIn("no address here"), []);
  });
});
