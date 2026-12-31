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

export interface PlatformProfileHit {
  platform: HandlePlatform;
  handle: string;
  exists: boolean;
  url: string;
  displayName: string | null;
  bio: string | null;
  website: string | null;
  createdAt: string | null;
  metrics: Record<string, number | string | null>;
  evidenceId?: string;
}

export interface CrossLinkHint {
  sharedDomain: string;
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
  const normalized = rawHandle.trim().replace(/^@+/, "");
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

  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(normalized)) {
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

  // Cross-link analysis: detect shared external domains across found profiles without falsely merging identities
  const domainMap = new Map<string, Set<HandlePlatform>>();
  for (const profile of found) {
    for (const domain of extractDomainsFromStrings([profile.website, profile.bio])) {
      if (!domainMap.has(domain)) domainMap.set(domain, new Set());
      domainMap.get(domain)!.add(profile.platform);
    }
  }
  const crossLinkHints: CrossLinkHint[] = [];
  for (const [sharedDomain, plats] of domainMap.entries()) {
    if (plats.size >= 2) {
      const list = [...plats];
      crossLinkHints.push({
        sharedDomain,
        platforms: list,
        note: `Both ${list.join(" and ")} reference ${sharedDomain} (strong correlation signal; verify domain ownership before merging).`,
      });
    }
  }

  const candidates: CandidateIdentity[] = found.map((profile) => {
    const signals: string[] = [`Platform: ${profile.platform}`];
    if (profile.createdAt) signals.push(`Created: ${profile.createdAt.slice(0, 10)}`);
    if (profile.website) signals.push(`Website: ${profile.website}`);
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
      ? `Found ${found.length} distinct public profile(s) for "${normalized}" across ${checked.length} platform(s): ${found.map((f) => f.platform).join(", ")}.${crossLinkHints.length > 0 ? ` ${crossLinkHints.length} cross-link domain hint(s).` : ""}`
      : checked.length > 0
        ? `No public profiles found for "${normalized}" across ${checked.length} checked platform(s).`
        : `Could not check "${normalized}" on any platform.`) + collector.notChecked(sources);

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
        return {
          platform,
          handle: res.data.login,
          exists: true,
          url: res.data.html_url ?? `https://github.com/${res.data.login}`,
          displayName: res.data.name ?? null,
          bio: res.data.bio ?? null,
          website: normalizeUrlOrNull(res.data.blog),
          createdAt: res.data.created_at ?? null,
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
        if (!res.ok) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        if (!res.data || !res.data.id) return null;
        const createdAt = res.data.created ? new Date(res.data.created * 1000).toISOString() : null;
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `HN user ${res.data.id} (karma ${res.data.karma ?? 0})`),
        );
        return {
          platform,
          handle: res.data.id,
          exists: true,
          url: `https://news.ycombinator.com/user?id=${encodeURIComponent(res.data.id)}`,
          displayName: null,
          bio: res.data.about ? stripHtml(res.data.about).slice(0, 300) : null,
          website: null,
          createdAt,
          metrics: { karma: res.data.karma ?? 0 },
          evidenceId: evId,
        };
      }

      case "bluesky": {
        const actor = handle.includes(".") ? handle : `${handle}.bsky.social`;
        const res = await fetchJson<{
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
          metrics: {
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
          metrics: { totalKarma: u.total_karma ?? 0 },
          evidenceId: evId,
        };
      }

      case "npm": {
        const res = await fetchJson<{
          total?: number;
          objects?: Array<{ package?: { name?: string; links?: { homepage?: string } } }>;
        }>(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(`maintainer:${handle}`)}&size=5`, options);
        if (!res.ok || !res.data) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const total = res.data.total ?? 0;
        if (total === 0) return null;
        const pkgs = (res.data.objects ?? []).map((o) => o.package?.name).filter((n): n is string => Boolean(n));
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
          metrics: { packages: pkgs.length },
          evidenceId: evId,
        };
      }

      case "huggingface": {
        const res = await fetchJson<{
          user?: string;
          fullname?: string;
          details?: string;
          numModels?: number;
          numDatasets?: number;
          numSpaces?: number;
          numFollowers?: number;
        }>(`https://huggingface.co/api/users/${encodeURIComponent(handle)}/overview`, options);
        if (res.status === 404) {
          collector.recordSuccess(source);
          return null;
        }
        if (!res.ok || !res.data?.user) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const evId = collector.add(
          receiptFromHttp(source, res, "official", `Hugging Face @${res.data.user} (${res.data.numModels ?? 0} models)`),
        );
        return {
          platform,
          handle: res.data.user,
          exists: true,
          url: `https://huggingface.co/${encodeURIComponent(res.data.user)}`,
          displayName: res.data.fullname ?? null,
          bio: res.data.details ?? null,
          website: null,
          createdAt: null,
          metrics: {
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
          metrics: {},
          evidenceId: evId,
        };
      }

      case "keybase": {
        const res = await fetchJson<{
          them?: Array<{
            basics?: { username?: string };
            profile?: { full_name?: string; bio?: string };
            proofs_summary?: { all?: Array<{ proof_type?: string; nametag?: string; service_url?: string }> };
          } | null>;
        }>(`https://keybase.io/_/api/1.0/user/lookup.json?usernames=${encodeURIComponent(handle)}`, options);
        if (!res.ok || !res.data) {
          collector.recordFailure(source, `HTTP ${res.status}`);
          return null;
        }
        collector.recordSuccess(source);
        const user = res.data.them?.[0];
        if (!user?.basics?.username) return null;
        const proofs = (user.proofs_summary?.all ?? []).map((p) => `${p.proof_type}:${p.nametag}`);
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

function normalizeUrlOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(trimmed)) return `https://${trimmed}`;
  return null;
}

function extractDomainsFromStrings(inputs: Array<string | null | undefined>): string[] {
  const domains = new Set<string>();
  const ignored = new Set(["github.com", "x.com", "twitter.com", "bsky.app", "reddit.com", "linkedin.com", "youtube.com"]);
  const regex = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;
  for (const text of inputs) {
    if (!text) continue;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const host = m[1]!.toLowerCase().replace(/^www\./, "");
      if (!ignored.has(host)) domains.add(host);
    }
  }
  return [...domains];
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
