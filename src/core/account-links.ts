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
  const address = shortAddress(url);
  for (const [platform, pattern] of PROFILE_ADDRESSES) {
    const account = pattern.exec(address)?.[1];
    if (account) return { platform, account };
  }
  return null;
}

/** "github.com/ada" for "https://www.github.com/ada/?tab=repositories". */
export function shortAddress(url: string): string {
  return url
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/#.*$/, "")
    .replace(/\?(?!id=).*$/, "")
    .replace(/\/$/, "");
}

/** What a link leads to, if that belongs to an account: a profile, a repository, a model or a post. */
export interface LinkedAccount {
  /** Null for sites that the handle lookup doesn't check. */
  platform: HandlePlatform | null;
  account: string;
  /** The address of the account, such as "x.com/ada". */
  address: string;
}

/** Addresses below an account and profiles on sites that are not checked, without the sites' own pages. The group is the account name. */
const ACCOUNT_PAGES: Array<[HandlePlatform | null, RegExp]> = [
  [
    "github",
    /^github\.com\/(?:(?:orgs|sponsors)\/)?(?!(?:about|advisories|apps|blog|collections|contact|customer-stories|enterprise|events|explore|features|issues|join|login|marketplace|new|notifications|orgs|pricing|pulls|readme|resources|search|security|settings|signup|solutions|sponsors|stars|team|topics|trending)(?:\/|$))([\w-]+)(?:\/.*)?$/di,
  ],
  [
    "huggingface",
    /^huggingface\.co\/(?:(?:datasets|spaces)\/(?=[^/]+\/))?(?!(?:blog|chat|datasets|docs|enterprise|join|learn|login|models|papers|posts|pricing|settings|spaces|tasks)(?:\/|$))([\w.-]+)(?:\/.*)?$/di,
  ],
  ["bluesky", /^bsky\.app\/profile\/([\w.-]+)(?:\/.*)?$/di],
  [null, /^(?:mobile\.)?(?:x|twitter)\.com\/(?!(?:explore|hashtag|home|i|intent|login|search|settings|share)(?:\/|$))(\w+)(?:\/.*)?$/di],
  [null, /^instagram\.com\/(?!(?:accounts|explore|p|reels?|stories|tv)(?:\/|$))([\w.]+)(?:\/.*)?$/di],
  [null, /^(?:\w+\.)?linkedin\.com\/in\/([\w-]+)(?:\/.*)?$/di],
  [null, /^(?:m\.)?youtube\.com\/(?:c|user)\/([\w.-]+)(?:\/.*)?$/di],
  // Mastodon, YouTube, TikTok, Threads, Medium and others
  [null, /^[a-z\d.-]+\.[a-z]+\/@([\w.-]+)(?:\/.*)?$/di],
];

/** The account that a link belongs to, with or without https://, or null for any other text. */
export function accountBehind(link: string): LinkedAccount | null {
  const address = shortAddress(link.trim());
  for (const [platform, pattern] of ACCOUNT_PAGES) {
    const match = pattern.exec(address);
    if (match) return { platform, account: match[1]!, address: address.slice(0, match.indices![1]![1]) };
  }
  const profile = /^(?:github\.com|huggingface\.co)\/|\.github\.io$/i.test(address) ? null : accountAt(address);
  return profile && !profile.account.includes(":") ? { ...profile, address } : null;
}

/** Whether two addresses lead to the same account on a site that is not checked. */
export function isSameAccount(a: string, b: string): boolean {
  const key = (url: string) =>
    shortAddress(url)
      .toLowerCase()
      .replace(/^(?:mobile\.)?(?:x|twitter)\.com\//, "x.com/")
      .replace(/^\w\w\.linkedin\.com\//, "linkedin.com/")
      .replace("/@", "/");
  return key(a) === key(b);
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
