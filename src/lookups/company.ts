import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, nowIso, receiptFromHttp } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type CompanyLookupOptions,
  type LookupOptions,
  type LookupResult,
} from "../types.js";
import { isDomainName, nameInDomain, normalizeDomain } from "../core/domain-name.js";
import { lookupDomain, type DomainLookupData } from "./domain.js";

export interface GleifEntityRecord {
  lei: string;
  legalName: string;
  jurisdiction: string | null;
  status: string | null;
  category: string | null;
  legalAddress: string | null;
  headquartersAddress: string | null;
  initialRegistrationDate: string | null;
  lastUpdateDate: string | null;
  url: string;
  evidenceId: string;
}

export interface SecCompanyRecord {
  cik: string;
  ticker: string;
  title: string;
  sic: string | null;
  sicDescription: string | null;
  stateOfIncorporation: string | null;
  entityType: string | null;
  website: string | null;
  recentFilings: Array<{
    form: string;
    filingDate: string;
    accessionNumber: string;
  }>;
  url: string;
  evidenceId: string;
}

export interface GitHubOrgRecord {
  login: string;
  name: string | null;
  description: string | null;
  blog: string | null;
  location: string | null;
  isVerified: boolean;
  publicRepos: number;
  followers: number;
  createdAt: string | null;
  url: string;
  evidenceId: string;
}

export interface CompanyLookupData {
  query: string;
  gleifEntities: GleifEntityRecord[];
  secFilers: SecCompanyRecord[];
  githubOrgs: GitHubOrgRecord[];
  domainSummary: DomainLookupData | null;
}

interface SecTickerEntry {
  cik_str: number;
  ticker: string;
  title: string;
}

let cachedSecTickers: { fetchedAt: number; url: string; sha256: string; entries: SecTickerEntry[] } | null = null;

export async function lookupCompany(
  rawQuery: string,
  options: CompanyLookupOptions = {},
): Promise<LookupResult<CompanyLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const trimmed = rawQuery.trim();
  const limit = Math.max(1, Math.min(20, options.limit ?? 5));
  const warnings: string[] = [];
  const unknowns: string[] = [
    "Private companies without US SEC filings or a Legal Entity Identifier (LEI) may not appear in SEC EDGAR or GLEIF.",
    "Distinct legal entities sharing a brand name across jurisdictions (e.g. US vs EU subsidiaries) are kept separate; verify the exact jurisdiction and registration ID before relying on one entity.",
  ];

  if (!trimmed) {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "company",
      query: rawQuery,
      normalizedQuery: "",
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary: "Company query cannot be empty.",
      candidates: [],
      data: { query: "", gleifEntities: [], secFilers: [], githubOrgs: [], domainSummary: null },
      warnings: ["Provide a company name, stock ticker, or legal entity name."],
      unknowns,
      evidence: [],
      meta: collector.meta(startedAt),
    };
  }

  const queryDomain = isDomainName(normalizeDomain(trimmed)) ? normalizeDomain(trimmed) : null;
  const inferredDomain = options.domain ? normalizeDomain(options.domain) : queryDomain;
  const searchTerm = queryDomain ? nameInDomain(queryDomain) : trimmed;

  const [gleifEntities, secFilers, githubOrgs, domainLookupRes] = await Promise.all([
    queryGleif(searchTerm, limit, collector, options),
    querySecEdgar(searchTerm, limit, collector, options),
    queryGitHubOrgs(searchTerm, collector, options),
    inferredDomain ? lookupDomain(inferredDomain, options) : Promise.resolve(null),
  ]);

  let domainSummary: DomainLookupData | null = null;
  if (domainLookupRes) {
    const { sourcesSucceeded, sourcesFailed } = domainLookupRes.meta;
    for (const source of sourcesSucceeded) collector.recordSuccess(source);
    for (const { source, error } of sourcesFailed) collector.recordFailure(source, error);
    if (domainLookupRes.status === "error") warnings.push(domainLookupRes.summary);
  }
  if (domainLookupRes && domainLookupRes.status !== "error") {
    domainSummary = domainLookupRes.data;
    for (const ev of domainLookupRes.evidence) {
      collector.add({
        source: ev.source,
        url: ev.url,
        fetchedAt: ev.fetchedAt,
        method: ev.method,
        status: ev.status,
        sha256: ev.sha256,
        confidence: ev.confidence,
        excerpt: ev.excerpt,
      });
    }
  }

  const candidates: CandidateIdentity[] = [];

  for (const sec of secFilers) {
    candidates.push({
      id: `sec:CIK${sec.cik}`,
      label: `${sec.title} (${sec.ticker} · US SEC CIK ${sec.cik})`,
      kind: "company",
      confidence: 0.94,
      summary: [
        sec.sicDescription ? `Industry: ${sec.sicDescription}` : null,
        sec.stateOfIncorporation ? `State: ${sec.stateOfIncorporation}` : null,
        sec.recentFilings.length > 0
          ? `Latest filing: ${sec.recentFilings[0]!.form} (${sec.recentFilings[0]!.filingDate})`
          : null,
      ]
        .filter(Boolean)
        .join(" · ") || `US SEC reporting company (${sec.ticker}).`,
      identifiers: {
        registry: "SEC EDGAR",
        cik: sec.cik,
        ticker: sec.ticker,
        sic: sec.sic,
        stateOfIncorporation: sec.stateOfIncorporation,
      },
      signals: [
        `SEC Ticker: ${sec.ticker}`,
        ...(sec.sicDescription ? [`SIC: ${sec.sicDescription}`] : []),
        ...(sec.recentFilings.slice(0, 3).map((f) => `${f.form} filed ${f.filingDate}`)),
      ],
      evidenceIds: [sec.evidenceId],
      url: sec.url,
    });
  }

  for (const ent of gleifEntities) {
    candidates.push({
      id: `gleif:${ent.lei}`,
      label: `${ent.legalName}${ent.jurisdiction ? ` (${ent.jurisdiction})` : ""}`,
      kind: "company",
      confidence: 0.91,
      summary: [
        `LEI ${ent.lei}`,
        ent.status ? `Status: ${ent.status}` : null,
        ent.headquartersAddress ?? ent.legalAddress,
      ]
        .filter(Boolean)
        .join(" · "),
      identifiers: {
        registry: "GLEIF",
        lei: ent.lei,
        jurisdiction: ent.jurisdiction,
        status: ent.status,
      },
      signals: [
        `GLEIF Legal Entity Identifier: ${ent.lei}`,
        ...(ent.jurisdiction ? [`Jurisdiction: ${ent.jurisdiction}`] : []),
        ...(ent.status ? [`Entity status: ${ent.status}`] : []),
      ],
      evidenceIds: [ent.evidenceId],
      url: ent.url,
    });
  }

  for (const org of githubOrgs) {
    candidates.push({
      id: `github-org:${org.login}`,
      label: `${org.name ?? org.login} (GitHub @${org.login})`,
      kind: "company",
      confidence: org.isVerified ? 0.88 : 0.72,
      summary: [
        org.description,
        `${org.publicRepos} public repos`,
        org.isVerified ? "verified domain" : null,
      ]
        .filter(Boolean)
        .join(" · "),
      identifiers: {
        registry: "GitHub",
        org: org.login,
        verified: org.isVerified,
        blog: org.blog,
        location: org.location,
      },
      signals: [
        `GitHub Org: @${org.login}`,
        `${org.publicRepos} public repositories`,
        ...(org.isVerified ? ["GitHub verified domain"] : []),
        ...(org.blog ? [`Website: ${org.blog}`] : []),
      ],
      evidenceIds: [org.evidenceId],
      url: org.url,
    });
  }

  if (candidates.length > 1) {
    warnings.push(
      `Found ${candidates.length} distinct corporate/registry candidates across sources. Confirm jurisdiction and registration ID before assuming they are the same legal entity.`,
    );
  }

  const registries = ["sec-edgar", "gleif-lei", "github-org", ...(domainLookupRes ? ["rdap", "dns"] : [])];
  const emptyStatus = collector.emptyStatus(registries);
  const status = candidates.length > 0 || domainLookupRes?.status === "ok" ? "ok" : emptyStatus;
  const summary =
    (candidates.length > 0
      ? `Found ${secFilers.length} SEC filer(s), ${gleifEntities.length} GLEIF legal entity record(s), and ${githubOrgs.length} GitHub org(s) for "${trimmed}".`
      : emptyStatus === "error"
        ? `Could not check "${trimmed}" in any registry.`
        : `No SEC EDGAR, GLEIF LEI, or GitHub org records matched "${trimmed}".`) + collector.notChecked(registries);

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "company",
    query: rawQuery,
    normalizedQuery: trimmed,
    retrievedAt: nowIso(),
    mode: "free-public",
    status,
    summary,
    candidates,
    data: {
      query: trimmed,
      gleifEntities,
      secFilers,
      githubOrgs,
      domainSummary,
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "For private companies, executive context, and synthesized sourced dossiers across the open web, escalate to DeepSearch.",
      command: `open-lookup company "${trimmed}" --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}

interface GleifApiResponse {
  data?: Array<{
    id?: string;
    attributes?: {
      lei?: string;
      entity?: {
        legalName?: { name?: string };
        jurisdiction?: string;
        status?: string;
        category?: string;
        legalAddress?: { addressLines?: string[]; city?: string; region?: string; country?: string };
        headquartersAddress?: { addressLines?: string[]; city?: string; region?: string; country?: string };
      };
      registration?: {
        initialRegistrationDate?: string;
        lastUpdateDate?: string;
      };
    };
  }>;
}

async function queryGleif(
  query: string,
  limit: number,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<GleifEntityRecord[]> {
  const fetchSize = Math.max(limit, 25);
  const url = `https://api.gleif.org/api/v1/lei-records?filter[entity.legalName]=${encodeURIComponent(query)}&page[size]=${fetchSize}`;
  collector.recordQuery("gleif-lei");
  try {
    const res = await fetchJson<GleifApiResponse>(url, {
      ...options,
      headers: { Accept: "application/vnd.api+json" },
    });
    if (!res.ok || !res.data) {
      collector.recordFailure("gleif-lei", `HTTP ${res.status}`);
      return [];
    }
    collector.recordSuccess("gleif-lei");
    const rows = res.data.data ?? [];
    if (rows.length === 0) return [];

    const evId = collector.add(
      receiptFromHttp("gleif-lei", res, "official", `${rows.length} GLEIF LEI legal entity record(s) matched "${query}"`),
    );

    const qLower = query.toLowerCase().trim();
    const records = rows
      .map((row): GleifEntityRecord | null => {
        const lei = row.attributes?.lei ?? row.id;
        const legalName = row.attributes?.entity?.legalName?.name;
        if (!lei || !legalName) return null;
        return {
          lei,
          legalName,
          jurisdiction: row.attributes?.entity?.jurisdiction ?? null,
          status: row.attributes?.entity?.status ?? null,
          category: row.attributes?.entity?.category ?? null,
          legalAddress: formatGleifAddress(row.attributes?.entity?.legalAddress),
          headquartersAddress: formatGleifAddress(row.attributes?.entity?.headquartersAddress),
          initialRegistrationDate: row.attributes?.registration?.initialRegistrationDate ?? null,
          lastUpdateDate: row.attributes?.registration?.lastUpdateDate ?? null,
          url: `https://search.gleif.org/#/record/${encodeURIComponent(lei)}`,
          evidenceId: evId,
        };
      })
      .filter((x): x is GleifEntityRecord => Boolean(x));

    records.sort((a, b) => scoreGleifRecord(b, qLower) - scoreGleifRecord(a, qLower));
    return records.slice(0, limit);
  } catch (err) {
    collector.recordFailure("gleif-lei", errorMessage(err));
    return [];
  }
}

function scoreGleifRecord(record: GleifEntityRecord, qLower: string): number {
  const name = record.legalName.toLowerCase().replace(/[.,]/g, "").trim();
  let score = 0;
  if (name === qLower) score += 100;
  else if (new RegExp(`^${escapeRegExp(qLower)}\\s+(?:inc|llc|corp|corporation|ltd|limited|company|co|plc|gmbh|bv|sa|holdings|payments|technologies)\\b`).test(name)) {
    score += 90;
  } else if (name.startsWith(`${qLower} `)) {
    score += 50;
  } else if (name.includes(qLower)) {
    score += 20;
  }
  if (/\b\d{2,}\b/.test(name)) score -= 25; // deprioritize numbered SPV entities like "Stripe 158"
  if (record.status === "ACTIVE") score += 15;
  return score;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatGleifAddress(
  addr: { addressLines?: string[]; city?: string; region?: string; country?: string } | undefined,
): string | null {
  if (!addr) return null;
  const parts = [...(addr.addressLines ?? []), addr.city, addr.region, addr.country].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}

interface SecSubmissionsResponse {
  cik?: string;
  name?: string;
  tickers?: string[];
  sic?: string;
  sicDescription?: string;
  stateOfIncorporation?: string;
  entityType?: string;
  website?: string;
  filings?: {
    recent?: {
      form?: string[];
      filingDate?: string[];
      accessionNumber?: string[];
    };
  };
}

async function querySecEdgar(
  query: string,
  limit: number,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<SecCompanyRecord[]> {
  // SEC EDGAR requires a plain "AppName ContactEmail" User-Agent without URLs/parentheses.
  const secOptions: LookupOptions = {
    ...options,
    userAgent: options.userAgent ?? "DeepSearch open-lookup support@deepsearch.app",
  };
  collector.recordQuery("sec-edgar");
  try {
    const tickersUrl = "https://www.sec.gov/files/company_tickers.json";
    let entries: SecTickerEntry[];
    let tickersSha: string;
    const now = Date.now();
    if (cachedSecTickers && !secOptions.fetch && now - cachedSecTickers.fetchedAt < 30 * 60_000) {
      entries = cachedSecTickers.entries;
      tickersSha = cachedSecTickers.sha256;
    } else {
      const res = await fetchJson<Record<string, SecTickerEntry>>(tickersUrl, {
        ...secOptions,
        maxBytes: 4_000_000,
      });
      if (!res.ok || !res.data) {
        collector.recordFailure("sec-edgar", `HTTP ${res.status}`);
        return [];
      }
      entries = Object.values(res.data);
      tickersSha = res.sha256;
      if (!secOptions.fetch) {
        cachedSecTickers = { fetchedAt: now, url: res.finalUrl, sha256: res.sha256, entries };
      }
    }

    collector.recordSuccess("sec-edgar");
    const qLower = query.toLowerCase();
    const qUpper = query.toUpperCase();

    const scored = entries
      .map((entry) => {
        const titleLower = entry.title.toLowerCase();
        const tickerUpper = entry.ticker.toUpperCase();
        let score = 0;
        if (tickerUpper === qUpper) score = 100;
        else if (titleLower === qLower) score = 95;
        else if (titleLower.startsWith(`${qLower} `) || titleLower.startsWith(`${qLower},`) || titleLower.startsWith(`${qLower}.`)) score = 85;
        else if (titleLower.includes(` ${qLower} `) || titleLower.endsWith(` ${qLower}`)) score = 70;
        else if (qLower.length >= 4 && titleLower.includes(qLower)) score = 55;
        return { entry, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(limit, 3));

    if (scored.length === 0) return [];

    // Fetch SEC submissions details for the top matches (max 2 to stay polite and fast)
    const detailed = await Promise.all(
      scored.slice(0, 2).map(async ({ entry }): Promise<SecCompanyRecord> => {
        const cik = String(entry.cik_str).padStart(10, "0");
        const subUrl = `https://data.sec.gov/submissions/CIK${cik}.json`;
        try {
          const subRes = await fetchJson<SecSubmissionsResponse>(subUrl, {
            ...secOptions,
            maxBytes: 2_000_000,
          });
          if (subRes.ok && subRes.data) {
            const recent = subRes.data.filings?.recent;
            const forms = recent?.form ?? [];
            const dates = recent?.filingDate ?? [];
            const accessions = recent?.accessionNumber ?? [];
            const recentFilings: SecCompanyRecord["recentFilings"] = [];
            for (let i = 0; i < Math.min(forms.length, 25) && recentFilings.length < 5; i++) {
              const form = forms[i];
              if (form && ["10-K", "10-Q", "8-K", "20-F", "S-1", "DEF 14A"].includes(form)) {
                recentFilings.push({
                  form,
                  filingDate: dates[i] ?? "",
                  accessionNumber: accessions[i] ?? "",
                });
              }
            }
            const evId = collector.add(
              receiptFromHttp(
                "sec-edgar",
                subRes,
                "official",
                `SEC CIK ${cik} (${entry.ticker}): ${subRes.data.name ?? entry.title}`,
              ),
            );
            return {
              cik,
              ticker: entry.ticker,
              title: subRes.data.name ?? entry.title,
              sic: subRes.data.sic ?? null,
              sicDescription: subRes.data.sicDescription ?? null,
              stateOfIncorporation: subRes.data.stateOfIncorporation ?? null,
              entityType: subRes.data.entityType ?? null,
              website: subRes.data.website || null,
              recentFilings,
              url: `https://www.sec.gov/edgar/browse/?CIK=${cik}`,
              evidenceId: evId,
            };
          }
        } catch {
          // fallback to ticker entry alone
        }

        const evId = collector.add({
          source: "sec-edgar",
          url: tickersUrl,
          fetchedAt: nowIso(),
          method: "http-get",
          status: 200,
          sha256: tickersSha,
          confidence: "official",
          excerpt: `SEC ticker registry match: ${entry.title} (${entry.ticker}, CIK ${cik})`,
        });

        return {
          cik,
          ticker: entry.ticker,
          title: entry.title,
          sic: null,
          sicDescription: null,
          stateOfIncorporation: null,
          entityType: null,
          website: null,
          recentFilings: [],
          url: `https://www.sec.gov/edgar/browse/?CIK=${cik}`,
          evidenceId: evId,
        };
      }),
    );

    return detailed;
  } catch (err) {
    collector.recordFailure("sec-edgar", errorMessage(err));
    return [];
  }
}

async function queryGitHubOrgs(
  query: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<GitHubOrgRecord[]> {
  const slug = query.toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (!slug) return [];
  collector.recordQuery("github-org");
  try {
    const res = await fetchJson<{
      login?: string;
      name?: string | null;
      description?: string | null;
      blog?: string | null;
      location?: string | null;
      is_verified?: boolean;
      public_repos?: number;
      followers?: number;
      created_at?: string;
      html_url?: string;
    }>(`https://api.github.com/orgs/${encodeURIComponent(slug)}`, {
      ...options,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) {
      collector.recordSuccess("github-org");
      return [];
    }
    if (!res.ok || !res.data?.login) {
      collector.recordFailure("github-org", `HTTP ${res.status}`);
      return [];
    }
    collector.recordSuccess("github-org");
    const evId = collector.add(
      receiptFromHttp(
        "github-org",
        res,
        "official",
        `GitHub Org @${res.data.login} (${res.data.public_repos ?? 0} public repos, verified=${Boolean(res.data.is_verified)})`,
      ),
    );
    return [
      {
        login: res.data.login,
        name: res.data.name ?? null,
        description: res.data.description ?? null,
        blog: res.data.blog || null,
        location: res.data.location ?? null,
        isVerified: Boolean(res.data.is_verified),
        publicRepos: res.data.public_repos ?? 0,
        followers: res.data.followers ?? 0,
        createdAt: res.data.created_at ?? null,
        url: res.data.html_url ?? `https://github.com/${res.data.login}`,
        evidenceId: evId,
      },
    ];
  } catch (err) {
    collector.recordFailure("github-org", errorMessage(err));
    return [];
  }
}
