import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accountAt, addressesIn } from "../src/core/account-links.js";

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

  it("finds addresses in a text", () => {
    assert.deepEqual(addressesIn("Site: https://ada.example/ (blog), code at github.com/ada, mail ada@engines.example. I use node.js and Pipedream.com."), [
      "https://ada.example/",
      "https://github.com/ada",
    ]);
    assert.deepEqual(addressesIn("no address here"), []);
  });
});
