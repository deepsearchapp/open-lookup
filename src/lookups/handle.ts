import { accountAt, accountBehind, addressesIn, isSameAccount, type LinkedAccount, type ProfileLink } from "../core/account-links.js";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, fetchText, nowIso, receiptFromHttp } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type HandleLookupOptions,
  type HandlePlatform,
  type LookupOptions,
  type LookupResult,
} from "../types.js";

export const ALL_HANDLE_PLATFORMS: readonly HandlePlatform[] = [
  "github",
  "hackernews",
  "bluesky",
  "reddit",
  "npm",
  "pypi",
  "huggingface",
  "orcid",
  "keybase",
] as const;

const ORCID_ID = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/i;

/** GitHub answers 60 requests an hour without a login. The last ones are kept for looking up profiles. */
const GITHUB_RESERVE = 20;

export interface PlatformProfileHit {
  platform: HandlePlatform;
  handle: string;
  exists: boolean;
  url: string;
  displayName: string | null;
  bio: string | null;
  website: string | null;
  createdAt: string | null;
  /** The accounts and websites that the profile links to. */
  links: ProfileLink[];
  metrics: Record<string, number | string | null>;
  evidenceId?: string;
}

/** What speaks for one owner of two or more profiles. Nothing here proves it, except a signed proof. */
export interface CrossLinkHint {
  basis: "signed_proof" | "mutual_links" | "one_way_link" | "shared_account" | "shared_domain";
  /** The other account that all of these profiles link to, such as twitter.com/ada. */
  sharedAccount: string | null;
  sharedDomain: string | null;
  platforms: HandlePlatform[];
  note: string;
}

export interface HandleLookupData {
  handle: string;
  platformsChecked: HandlePlatform[];
  profilesFound: number;
  profiles: PlatformProfileHit[];
  crossLinkHints: CrossLinkHint[];
}

export async function lookupHandle(
  rawHandle: string,
  options: HandleLookupOptions = {},
): Promise<LookupResult<HandleLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const link = accountBehind(rawHandle);
  const normalized = link?.account ?? rawHandle.trim().replace(/^@+/, "");
  const requested: readonly HandlePlatform[] =
    options.platforms && options.platforms.length > 0 ? options.platforms : ALL_HANDLE_PLATFORMS;
  const platforms = requested.filter((platform) => platform !== "orcid" || ORCID_ID.test(normalized));

  const warnings: string[] = [];
  if (options.platforms?.includes("orcid") && !platforms.includes("orcid")) {
    warnings.push(`ORCID was not checked, because "${normalized}" is not an ORCID iD such as 0000-0002-1825-0097.`);
  }
  const unknowns: string[] = [
    "Matching handles across different websites do NOT prove the same human owns every account — treat each profile as a distinct candidate until cross-linked by verified domains, proofs, or public links.",
    "Absence on a platform does not mean the person has no account under a different handle.",
  ];

  if (!/^[\w-][\w.-]{0,62}$/.test(normalized)) {
    warnings.push(`"${rawHandle}" contains characters that are unusual for a public username.`);
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "handle",
      query: rawHandle,
      normalizedQuery: normalized,
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary: `Invalid handle "${rawHandle}".`,
      candidates: [],
      data: {
        handle: normalized,
        platformsChecked: [],
        profilesFound: 0,
        profiles: [],
        crossLinkHints: [],
      },
      warnings,
      unknowns,
      evidence: [],
      meta: collector.meta(startedAt),
    };
  }

  const hits = await Promise.all(
    platforms.map((platform) => queryPlatform(platform, normalized, collector, options)),
  );

  const found = hits.filter((hit): hit is PlatformProfileHit => Boolean(hit && hit.exists));
  const linked = link ? found.filter((profile) => belongsTo(profile, link)) : [];
  found.sort((a, b) => Number(linked.includes(b)) - Number(linked.includes(a)));

  markListedLinks(found);
  const crossLinkHints = [...directHints(found), ...sharedLinkHints(found)];
  warnings.push(...otherAccountWarnings(found));

  const candidates: CandidateIdentity[] = found.map((profile) => {
    const signals: string[] = [`Platform: ${profile.platform}`];
    if (profile.createdAt) signals.push(`Created: ${profile.createdAt.slice(0, 10)}`);
    if (profile.website) signals.push(`Website: ${profile.website}`);
    const proven = profile.links.filter((link) => link.proven).map(({ url }) => url);
    const named = profile.links.filter((link) => !link.proven && link.url !== profile.website).map(({ url }) => url);
    if (proven.length > 0) signals.push(`Proven with a signature: ${proven.join(", ")}`);
    if (named.length > 0) signals.push(`Links to: ${named.join(", ")}`);
    for (const [k, v] of Object.entries(profile.metrics)) {
      if (v !== null && v !== undefined) signals.push(`${k}: ${v}`);
    }
    return {
      id: `profile:${profile.platform}:${profile.handle}`,
      label: profile.displayName
        ? `${profile.displayName} (${profile.platform}: @${profile.handle})`
        : `${profile.platform}: @${profile.handle}`,
      kind: "profile",
      confidence: 0.85,
      summary: profile.bio ? profile.bio.slice(0, 200) : `Public ${profile.platform} profile for ${profile.handle}.`,
      identifiers: {
        platform: profile.platform,
        handle: profile.handle,
        displayName: profile.displayName,
        website: profile.website,
        createdAt: profile.createdAt,
      },
      signals,
      evidenceIds: profile.evidenceId ? [profile.evidenceId] : [],
      url: profile.url,
    };
  });

  const sources = platforms.map((platform) => `handle-${platform}`);
  const checked = platforms.filter((platform) => collector.failures([`handle-${platform}`]).length === 0);
  const status = found.length > 0 ? "ok" : platforms.length === 0 ? "error" : collector.emptyStatus(sources);
  const summary =
    (found.length > 0
      ? `Found ${found.length} distinct public profile(s) for "${normalized}" across ${checked.length} platform(s): ${found.map((f) => f.platform).join(", ")}.${summarizeHints(crossLinkHints)}`
      : checked.length > 0
        ? `No public profiles found for "${normalized}" across ${checked.length} checked platform(s).`
        : `Could not check "${normalized}" on any platform.`) +
    (link ? aboutLink(link, linked, checked) : "") +
    collector.notChecked(sources);

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "handle",
    query: rawHandle,
    normalizedQuery: normalized,
    retrievedAt: nowIso(),
    mode: "free-public",
    status,
    summary,
    candidates,
    data: {
      handle: normalized,
      platformsChecked: checked,
      profilesFound: found.length,
      profiles: found,
      crossLinkHints,
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "For broader social coverage and disambiguated person dossiers, escalate to DeepSearch.",
      command: `open-lookup handle "${normalized}" --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}

async function queryPlatform(
  platform: HandlePlatform,
  handle: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<PlatformProfileHit | null> {
  const source = `handle-${platform}`;
  collector.recordQuery(source);
  try {
    switch (platform) {
      case "github": {
        const res = await fetchJson<{
          login?: string;
          name?: string | null;
          bio?: string | null;
          blog?: string | null;
          twitter_username?: string | null;
          html_url?: string;
          public_repos?: number;
          followers?: number;
          created_at?: string;
          type?: string;
        }>(`https://api.github.com/users/${encodeURIComponent(handle)}`, {
          ...options,
          headers: { Accept: "application/vnd.github+json" },
        });
        if (res.status === 404) {
          collector.recordSuccess(source);
          return null;
        }
        if (!res.ok || !res.data?.login) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `GitHub ${res.data.type ?? "User"} @${res.data.login} (${res.data.public_repos ?? 0} repos)`),
        );
        const website = normalizeUrlOrNull(res.data.blog);
        const twitter = res.data.twitter_username;
        const accounts = await githubAccounts(res.data.login, res.headers, collector, options);
        return {
          platform,
          handle: res.data.login,
          exists: true,
          url: res.data.html_url ?? `https://github.com/${res.data.login}`,
          displayName: res.data.name ?? null,
          bio: res.data.bio ?? null,
          website,
          createdAt: res.data.created_at ?? null,
          links: linksTo([website, twitter && `https://twitter.com/${twitter}`, ...accounts, ...addressesIn(res.data.bio ?? "")]),
          metrics: {
            type: res.data.type ?? "User",
            publicRepos: res.data.public_repos ?? 0,
            followers: res.data.followers ?? 0,
          },
          evidenceId: evId,
        };
      }

      case "hackernews": {
        const res = await fetchJson<{
          id?: string;
          karma?: number;
          created?: number;
          about?: string;
        }>(`https://hacker-news.firebaseio.com/v0/user/${encodeURIComponent(handle)}.json`, options);
        // The API refuses names with a dot, which Hacker News doesn't allow.
        if (res.status === 400) {
          collector.recordSuccess(source);
          return null;
        }
        if (!res.ok) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        if (!res.data || !res.data.id) return null;
        const createdAt = res.data.created ? new Date(res.data.created * 1000).toISOString() : null;
        const about = stripHtml(res.data.about ?? "");
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `HN user ${res.data.id} (karma ${res.data.karma ?? 0})`),
        );
        return {
          platform,
          handle: res.data.id,
          exists: true,
          url: `https://news.ycombinator.com/user?id=${encodeURIComponent(res.data.id)}`,
          displayName: null,
          bio: about ? about.slice(0, 300) : null,
          website: null,
          createdAt,
          links: linksTo(addressesIn(about)),
          metrics: { karma: res.data.karma ?? 0 },
          evidenceId: evId,
        };
      }

      case "bluesky": {
        const actor = handle.includes(".") ? handle : `${handle}.bsky.social`;
        const res = await fetchJson<{
          did?: string;
          handle?: string;
          displayName?: string;
          description?: string;
          followersCount?: number;
          postsCount?: number;
          createdAt?: string;
        }>(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`, options);
        if (res.status === 400 || res.status === 404) {
          collector.recordSuccess(source);
          return null;
        }
        if (!res.ok || !res.data?.handle) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `Bluesky @${res.data.handle} (${res.data.followersCount ?? 0} followers)`),
        );
        return {
          platform,
          handle: res.data.handle,
          exists: true,
          url: `https://bsky.app/profile/${res.data.handle}`,
          displayName: res.data.displayName ?? null,
          bio: res.data.description ?? null,
          website: null,
          createdAt: res.data.createdAt ?? null,
          links: linksTo(addressesIn(res.data.description ?? "")),
          metrics: {
            did: res.data.did ?? null,
            followers: res.data.followersCount ?? 0,
            posts: res.data.postsCount ?? 0,
          },
          evidenceId: evId,
        };
      }

      case "reddit": {
        const res = await fetchJson<{
          data?: {
            name?: string;
            created_utc?: number;
            total_karma?: number;
            subreddit?: { title?: string; public_description?: string };
          };
        }>(`https://www.reddit.com/user/${encodeURIComponent(handle)}/about.json`, options);
        if (res.status === 404) {
          collector.recordSuccess(source);
          return null;
        }
        if (!res.ok || !res.data?.data?.name) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const u = res.data.data;
        const createdAt = u.created_utc ? new Date(u.created_utc * 1000).toISOString() : null;
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `Reddit u/${u.name} (karma ${u.total_karma ?? 0})`),
        );
        return {
          platform,
          handle: u.name!,
          exists: true,
          url: `https://www.reddit.com/user/${encodeURIComponent(u.name!)}`,
          displayName: u.subreddit?.title || null,
          bio: u.subreddit?.public_description || null,
          website: null,
          createdAt,
          links: linksTo(addressesIn(u.subreddit?.public_description ?? "")),
          metrics: { totalKarma: u.total_karma ?? 0 },
          evidenceId: evId,
        };
      }

      case "npm": {
        const res = await fetchJson<{
          total?: number;
          objects?: Array<{ package?: { name?: string; links?: { homepage?: string; repository?: string } } }>;
        }>(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(`maintainer:${handle}`)}&size=50`, options);
        if (!res.ok || !res.data) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const total = res.data.total ?? 0;
        if (total === 0) return null;
        const packages = (res.data.objects ?? []).flatMap(({ package: found }) => (found?.name ? [found] : []));
        const pkgs = packages.slice(0, 5).map(({ name }) => name);
        const owners = packages.map(({ links }) => /github\.com[/:]([\w-]+)\//i.exec(links?.repository ?? "")?.[1]);
        const sameName = owners.find((owner) => owner?.toLowerCase() === handle.toLowerCase());
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `npm maintainer ~${handle} (${total} package(s): ${pkgs.slice(0, 3).join(", ")})`),
        );
        return {
          platform,
          handle,
          exists: true,
          url: `https://www.npmjs.com/~${encodeURIComponent(handle)}`,
          displayName: null,
          bio: pkgs.length > 0 ? `Maintains npm packages: ${pkgs.join(", ")}` : null,
          website: null,
          createdAt: null,
          links: linksTo([sameName && `https://github.com/${sameName}`]),
          metrics: { packages: total },
          evidenceId: evId,
        };
      }

      case "pypi": {
        // pypi.org/user/<name>/ answers scripts with a browser check and status 200, even for a name nobody has.
        const res = await fetchText("https://pypi.org/pypi", {
          ...options,
          method: "POST",
          headers: { "Content-Type": "text/xml", Accept: "text/xml" },
          body: `<?xml version="1.0"?><methodCall><methodName>user_packages</methodName><params><param><value><string>${handle}</string></value></param></params></methodCall>`,
        });
        if (!res.ok || !res.text.includes("<methodResponse>") || res.text.includes("<fault>")) {
          collector.recordFailure(source, res.ok ? "Unexpected answer" : `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const roles = res.text.matchAll(/<string>(?:Owner|Maintainer)<\/string>\s*<\/value>\s*<value>\s*<string>([^<]+)<\/string>/g);
        const pkgs = [...new Set([...roles].map((role) => role[1]!))];
        if (pkgs.length === 0) return null;
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `PyPI user ${handle} (${pkgs.length} package(s): ${pkgs.slice(0, 3).join(", ")})`, "http-post"),
        );
        return {
          platform,
          handle,
          exists: true,
          url: `https://pypi.org/user/${encodeURIComponent(handle)}/`,
          displayName: null,
          bio: `Maintains PyPI packages: ${pkgs.slice(0, 5).join(", ")}`,
          website: null,
          createdAt: null,
          links: [],
          metrics: { packages: pkgs.length },
          evidenceId: evId,
        };
      }

      case "huggingface": {
        const overview = (kind: "users" | "organizations") =>
          fetchJson<{
            user?: string;
            name?: string;
            fullname?: string;
            details?: string;
            createdAt?: string;
            numModels?: number;
            numDatasets?: number;
            numSpaces?: number;
            numFollowers?: number;
          }>(`https://huggingface.co/api/${kind}/${encodeURIComponent(handle)}/overview`, options);
        let res = await overview("users");
        if (res.status === 404) res = await overview("organizations");
        if (res.status === 404) {
          collector.recordSuccess(source);
          return null;
        }
        const name = res.data?.user ?? res.data?.name;
        if (!res.ok || !res.data || !name) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `Hugging Face @${name} (${res.data.numModels ?? 0} models)`),
        );
        return {
          platform,
          handle: name,
          exists: true,
          url: `https://huggingface.co/${encodeURIComponent(name)}`,
          displayName: res.data.fullname ?? null,
          bio: res.data.details ?? null,
          website: null,
          createdAt: res.data.createdAt ?? null,
          links: linksTo(addressesIn(res.data.details ?? "")),
          metrics: {
            type: res.data.user ? "User" : "Organization",
            models: res.data.numModels ?? 0,
            datasets: res.data.numDatasets ?? 0,
            spaces: res.data.numSpaces ?? 0,
            followers: res.data.numFollowers ?? 0,
          },
          evidenceId: evId,
        };
      }

      case "orcid": {
        const url = `https://pub.orcid.org/v3.0/${encodeURIComponent(handle.toUpperCase())}/person`;
        const res = await fetchJson<{
          name?: {
            "given-names"?: { value?: string };
            "family-name"?: { value?: string };
          };
          biography?: { content?: string };
          "researcher-urls"?: { "researcher-url"?: Array<{ url?: { value?: string } }> };
        }>(url, { ...options, headers: { Accept: "application/json" } });
        if (res.status === 404) {
          collector.recordSuccess(source);
          return null;
        }
        if (!res.ok || !res.data) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const fullName = [res.data.name?.["given-names"]?.value, res.data.name?.["family-name"]?.value]
          .filter(Boolean)
          .join(" ");
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `ORCID record ${handle.toUpperCase()} (${fullName || "unnamed"})`),
        );
        return {
          platform,
          handle: handle.toUpperCase(),
          exists: true,
          url: `https://orcid.org/${handle.toUpperCase()}`,
          displayName: fullName || null,
          bio: res.data.biography?.content ?? null,
          website: null,
          createdAt: null,
          links: linksTo((res.data["researcher-urls"]?.["researcher-url"] ?? []).map(({ url: site }) => site?.value)),
          metrics: {},
          evidenceId: evId,
        };
      }

      case "keybase": {
        const res = await fetchJson<{
          them?: Array<{
            basics?: { username?: string };
            profile?: { full_name?: string; bio?: string };
            proofs_summary?: { all?: Array<{ service_url?: string; state?: number }> };
          } | null>;
        }>(`https://keybase.io/_/api/1.0/user/lookup.json?usernames=${encodeURIComponent(handle)}`, options);
        if (!res.ok || !res.data) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const user = res.data.them?.[0];
        if (!user?.basics?.username) return null;
        // Keybase checks each proof again and again. State 1 means that the last check found it.
        const proofs = (user.proofs_summary?.all ?? []).filter(({ state }) => state === 1).map(({ service_url }) => service_url);
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `Keybase ${user.basics.username} (${proofs.length} signed proof(s))`),
        );
        return {
          platform,
          handle: user.basics.username,
          exists: true,
          url: `https://keybase.io/${encodeURIComponent(user.basics.username)}`,
          displayName: user.profile?.full_name ?? null,
          bio: user.profile?.bio ?? null,
          website: null,
          createdAt: null,
          links: [...linksTo(proofs, true), ...linksTo(addressesIn(user.profile?.bio ?? ""))],
          metrics: { verifiedProofs: proofs.length },
          evidenceId: evId,
        };
      }
    }
  } catch (err) {
    collector.recordFailure(source, errorMessage(err));
    return null;
  }
}

/** The accounts that a GitHub profile lists, such as Bluesky, Mastodon or LinkedIn. */
async function githubAccounts(
  login: string,
  profileHeaders: Headers,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<string[]> {
  const source = "github-social-accounts";
  if (Number(profileHeaders.get("x-ratelimit-remaining") ?? GITHUB_RESERVE) < GITHUB_RESERVE) {
    collector.recordFailure(source, "Skipped, because GitHub allows only a few more requests this hour");
    return [];
  }
  collector.recordQuery(source);
  try {
    const res = await fetchJson<Array<{ url?: string }>>(`https://api.github.com/users/${encodeURIComponent(login)}/social_accounts`, {
      ...options,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok || !Array.isArray(res.data)) {
      collector.recordFailure(source, `HTTP ${res.status}`);
      return [];
    }
    collector.recordSuccess(source);
    const urls = res.data.flatMap(({ url }) => (url ? [url] : []));
    if (urls.length > 0) collector.add(receiptFromHttp(source, res, "official", `GitHub @${login} lists ${urls.join(", ")}`));
    return urls;
  } catch (err) {
    collector.recordFailure(source, errorMessage(err));
    return [];
  }
}

function linksTo(urls: Array<string | null | undefined>, proven = false): ProfileLink[] {
  const unique = new Set(urls.filter((url): url is string => Boolean(url && /^https?:\/\//i.test(url))));
  return [...unique].slice(0, 20).map((url) => ({ url, proven, listed: null }));
}

const nameOf = ({ platform, handle }: PlatformProfileHit) => `${platform} @${handle}`;

/** Whether a profile is the one that a link leads to, or links back to it from another site. */
function belongsTo(profile: PlatformProfileHit, { platform, address }: LinkedAccount): boolean {
  return platform ? profile.platform === platform : profile.links.some(({ url }) => isSameAccount(url, address));
}

/** What the answer says about the link that was looked up. */
function aboutLink({ platform, address }: LinkedAccount, linked: PlatformProfileHit[], checked: HandlePlatform[]): string {
  if (platform) return linked.length === 0 && checked.includes(platform) ? ` There is no account at ${address}.` : "";
  const names = linked.map(nameOf).join(" and ");
  return ` ${address} itself is not checked, ${names ? `but ${names} link${linked.length === 1 ? "s" : ""} to it` : "and no profile found links to it"}.`;
}

/** Compares every link to an account with the profile found on that platform. */
function markListedLinks(profiles: PlatformProfileHit[]): void {
  for (const profile of profiles) {
    for (const link of profile.links) {
      const target = accountAt(link.url);
      const found = target && profiles.find(({ platform }) => platform === target.platform && platform !== profile.platform);
      if (found) link.listed = [found.handle.toLowerCase(), found.metrics.did].includes(target.account.toLowerCase());
    }
  }
}

/** Pairs of profiles of which at least one links to the other. */
function directHints(profiles: PlatformProfileHit[]): CrossLinkHint[] {
  const linkBetween = (from: PlatformProfileHit, to: PlatformProfileHit) =>
    from.links.filter(({ url, listed }) => listed && accountAt(url)!.platform === to.platform).sort((a, b) => Number(b.proven) - Number(a.proven))[0];
  const hints: CrossLinkHint[] = [];
  for (const [i, a] of profiles.entries()) {
    for (const b of profiles.slice(i + 1)) {
      const there = linkBetween(a, b);
      const back = linkBetween(b, a);
      if (!there && !back) continue;
      const [from, to] = back?.proven || !there ? [b, a] : [a, b];
      const isProven = there?.proven || back?.proven;
      hints.push({
        basis: isProven ? "signed_proof" : there && back ? "mutual_links" : "one_way_link",
        sharedAccount: null,
        sharedDomain: null,
        platforms: [from.platform, to.platform],
        note: isProven
          ? `The owner of ${nameOf(from)} proved with a signature that ${nameOf(to)} is theirs.`
          : there && back
            ? `${nameOf(from)} and ${nameOf(to)} link to each other.`
            : `${nameOf(from)} links to ${nameOf(to)}, but not the other way around.`,
      });
    }
  }
  const order = ["signed_proof", "mutual_links", "one_way_link"];
  return hints.sort((a, b) => order.indexOf(a.basis) - order.indexOf(b.basis));
}

/** Pages of one person on sites where the lookup doesn't check profiles. */
const PERSONAL_PAGE = /^(?:twitter\.com\/\w+|linkedin\.com\/in\/[^/]+|youtube\.com\/@[^/]+)$/;

/** Other accounts and websites that two or more profiles link to. */
function sharedLinkHints(profiles: PlatformProfileHit[]): CrossLinkHint[] {
  const accounts = new Map<string, Set<HandlePlatform>>();
  const sites = new Map<string, Map<HandlePlatform, string[]>>();
  for (const { platform, links } of profiles) {
    for (const { url } of links.filter(({ listed }) => !listed)) {
      const address = url.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/?(?:[?#].*)?$/, "").replace(/^x\.com\//, "twitter.com/");
      const [domain = "", ...path] = address.split("/");
      const target = accountAt(url);
      if (target || PERSONAL_PAGE.test(address)) {
        const account = target ? `${target.platform} @${target.account.toLowerCase()}` : address;
        accounts.set(account, (accounts.get(account) ?? new Set()).add(platform));
      } else if (!/^(?:github|gist\.github|twitter|bsky|reddit|linkedin|youtube)\.(?:com|app)$/.test(domain)) {
        const pages = sites.get(domain) ?? sites.set(domain, new Map()).get(domain)!;
        pages.set(platform, [...(pages.get(platform) ?? []), path.join("/")]);
      }
    }
  }
  const list = (platforms: HandlePlatform[]) => `${platforms.slice(0, -1).join(", ")} and ${platforms.at(-1)}`;
  const hints: CrossLinkHint[] = [];
  for (const [sharedAccount, linkedFrom] of accounts) {
    const platforms = [...linkedFrom];
    if (platforms.length > 1) {
      hints.push({ basis: "shared_account", sharedAccount, sharedDomain: null, platforms, note: `${list(platforms)} link to the same account, ${sharedAccount}.` });
    }
  }
  for (const [sharedDomain, pages] of sites) {
    const platforms = [...pages.keys()];
    const all = [...pages.values()].flat();
    // Two pages of one site can belong to two people, unless one profile links to the whole site.
    if (platforms.length > 1 && (all.includes("") || new Set(all).size === 1)) {
      hints.push({
        basis: "shared_domain",
        sharedAccount: null,
        sharedDomain,
        platforms,
        note: `${list(platforms)} link to ${sharedDomain}. Anyone can link to a website, so look for a second signal.`,
      });
    }
  }
  return hints;
}

/** The strongest hint for each pair of platforms, for the summary. The hints come in order of strength. */
function summarizeHints(hints: CrossLinkHint[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const { basis, sharedAccount, sharedDomain, platforms } of hints) {
    const pairs = platforms.flatMap((a, i) => platforms.slice(i + 1).map((b) => [a, b].sort().join()));
    if (pairs.every((pair) => seen.has(pair))) continue;
    for (const pair of pairs) seen.add(pair);
    const verb = { signed_proof: "proves", one_way_link: "links to", mutual_links: "and", shared_account: "and", shared_domain: "and" }[basis];
    const names = `${platforms.slice(0, -1).join(", ")} ${verb} ${platforms.at(-1)}`;
    const shared = sharedAccount ?? sharedDomain;
    parts.push(basis === "mutual_links" ? `${names} link to each other` : shared ? `${names} share ${shared}` : names);
  }
  return parts.length > 0 ? ` Cross-link hints: ${parts.join("; ")}.` : "";
}

/** Profiles whose owner proves or lists a different account on a platform than the one found under this name. */
function otherAccountWarnings(profiles: PlatformProfileHit[]): string[] {
  return profiles
    .filter(({ platform }) => platform === "keybase" || platform === "github")
    .flatMap((profile) =>
      profiles.flatMap((other) => {
        const links = profile.links.filter(({ url }) => accountAt(url)?.platform === other.platform && other !== profile);
        if (links.length === 0 || links.some(({ listed }) => listed)) return [];
        const { url, proven } = links[0]!;
        return [`The owner of ${nameOf(profile)} ${proven ? "proved with a signature that" : "says that"} ${url} is theirs, so ${nameOf(profile)} and ${nameOf(other)} may belong to two different people.`];
      }),
    );
}

function normalizeUrlOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(trimmed)) return `https://${trimmed}`;
  return null;
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x2F;/gi, "/")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}
