import type { HandlePlatform } from "../types.js";

/** An address that a profile links to. */
export interface ProfileLink {
  url: string;
  /** Whether the owner proved with a signature on Keybase that it is theirs. */
  proven: boolean;
  /** For a platform with a profile in this result: whether the address is that profile (true) or another account (false). */
  listed: boolean | null;
}

/** Profile addresses without https://, www. and a slash at the end. The group is the account name. */
const PROFILE_ADDRESSES: Array<[HandlePlatform, RegExp]> = [
  ["github", /^(?:gist\.)?github\.com\/([\w-]+)$/i],
  ["github", /^([\w-]+)\.github\.io$/i],
  ["hackernews", /^news\.ycombinator\.com\/user\?id=([\w-]+)$/i],
  ["bluesky", /^bsky\.app\/profile\/([\w.:-]+)$/i],
  ["reddit", /^(?:old\.)?reddit\.com\/u(?:ser)?\/([\w-]+)$/i],
  ["npm", /^npmjs\.com\/~([\w.-]+)$/i],
  ["pypi", /^pypi\.org\/user\/([\w.-]+)$/i],
  ["huggingface", /^huggingface\.co\/([\w.-]+)$/i],
  ["orcid", /^orcid\.org\/([\dX-]{19})$/i],
  ["keybase", /^keybase\.io\/(\w+)(?:\/.*)?$/i],
];

/** The platform and account name in a profile address, or null for any other address. */
export function accountAt(url: string): { platform: HandlePlatform; account: string } | null {
  const address = url
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/#.*$/, "")
    .replace(/\?(?!id=).*$/, "")
    .replace(/\/$/, "");
  for (const [platform, pattern] of PROFILE_ADDRESSES) {
    const account = pattern.exec(address)?.[1];
    if (account) return { platform, account };
  }
  return null;
}

/** Every web address in a text, and profile addresses such as github.com/ada without https://. */
export function addressesIn(text: string): string[] {
  const found = new Set<string>();
  for (const [token] of text.matchAll(/(?<![\w@./-])(?:https?:\/\/)?[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:[/?][^\s<>"')\]]*)?/gi)) {
    const address = token.replace(/[.,;:!?]+$/, "");
    if (/^https?:\/\//i.test(address)) found.add(address);
    else if (accountAt(address)) found.add(`https://${address}`);
  }
  return [...found];
}
