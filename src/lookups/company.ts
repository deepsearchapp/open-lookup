import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, nowIso, receiptFromHttp } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type CompanyLookupOptions,
  type LookupOptions,
  type LookupResult,
} from "../types.js";
import { isDomainName, isNameWithInitials, nameInDomain, normalizeDomain, registeredNames } from "../core/domain-name.js";
import { lookupDomain, OWNER_CAUTION, type DomainLookupData } from "./domain.js";

/** SEC EDGAR requires a plain "AppName ContactEmail" without URLs or parentheses. */
export const SEC_USER_AGENT = "DeepSearch open-lookup support@deepsearch.app";

export interface GleifEntityRecord {
  lei: string;
  legalName: string;
  /** Trading names and names in another language or alphabet. */
  otherNames: string[];
  formerNames: string[];
  /** Other registered entities name this one as their ultimate parent. */
  isGroupParent: boolean;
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

  const queryDomain = isDomainName(normalizeDomain(trimmed)) && !isNameWithInitials(trimmed) ? normalizeDomain(trimmed) : null;
  const inferredDomain = options.domain ? normalizeDomain(options.domain) : queryDomain;
  const searchTerm = queryDomain ? nameInDomain(queryDomain) : trimmed;

  const [namedEntities, namedFilers, githubOrgs, domainLookupRes] = await Promise.all([
    queryGleif(searchTerm, limit, collector, options, warnings),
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

  // A website often names its owner, and a search for the brand doesn't find that: trendyol.com belongs to DSM Grup.
  const foundByName = [...namedFilers, ...namedEntities];
  const owners = domainSummary ? ownersOf(domainSummary, foundByName) : [];
  const ownerOf = (record: SecCompanyRecord | GleifEntityRecord) => owners.find((owner) => hasName(record, owner));
  const isOwnerFound = foundByName.some(ownerOf);
  const more = await Promise.all(
    (isOwnerFound ? [] : owners).map((owner) =>
      Promise.all([querySecEdgar(owner, limit, collector, options), queryGleif(owner, limit, collector, options, [])]),
    ),
  );
  // The owner can be a subsidiary or a new parent company, so a large company with the searched name stays before it.
  const placeOf = (record: SecCompanyRecord | GleifEntityRecord) => {
    const isFiler = "cik" in record;
    const isLarge = isFiler || record.isGroupParent;
    if (isLarge && hasName(record, searchTerm)) return 0;
    if (isFiler && record.ticker === trimmed) return 0;
    return !ownerOf(record) ? 3 : isLarge ? 1 : 2;
  };
  const inOrder = <T extends SecCompanyRecord | GleifEntityRecord>(named: T[], owned: T[]) => {
    const all = [...new Map([...named, ...owned.filter(ownerOf)].map((record) => [candidateId(record), record])).values()];
    if (owners.length > 0) all.sort((a, b) => placeOf(a) - placeOf(b));
    return all.slice(0, limit);
  };
  const secFilers = inOrder(namedFilers, more.flatMap(([filers]) => filers));
  const gleifEntities = inOrder(namedEntities, more.flatMap(([, entities]) => entities));
  const ownerSignals = (record: SecCompanyRecord | GleifEntityRecord) => {
    const owner = ownerOf(record);
    return owner ? [`Has the name in the certificate or registration of ${inferredDomain}: ${owner}`] : [];
  };

  const candidates: CandidateIdentity[] = [];

  for (const sec of secFilers) {
    candidates.push({
      id: candidateId(sec),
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
        ...ownerSignals(sec),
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
      id: candidateId(ent),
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
        ...ownerSignals(ent),
        `GLEIF Legal Entity Identifier: ${ent.lei}`,
        ...(ent.isGroupParent ? ["Parent company of a group"] : []),
        ...(ent.otherNames.length > 0 ? [`Also known as: ${ent.otherNames.slice(0, 3).join("; ")}`] : []),
        ...(ent.formerNames.length > 0 ? [`Formerly: ${ent.formerNames.slice(0, 3).join("; ")}`] : []),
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

  const records = [...secFilers, ...gleifEntities];
  if (owners.length > 0) {
    const places = new Map(records.map((record) => [candidateId(record), placeOf(record)]));
    candidates.sort((a, b) => (places.get(a.id) ?? 3) - (places.get(b.id) ?? 3));
    unknowns.push(OWNER_CAUTION);
  }
  if (domainSummary && records.length > 0 && !records.some(ownerOf)) {
    warnings.push(
      owners.length > 0
        ? `None of the SEC and GLEIF records has the name in the certificate or registration of ${inferredDomain} (${quoted(owners)}), so they can be other companies.`
        : `Neither the certificate nor the registration shows which company owns ${inferredDomain}, so the SEC and GLEIF records match by name only and can be other companies. Look for the legal name in the website's terms or privacy policy, and search for that.`,
    );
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
        : `No SEC EDGAR, GLEIF LEI, or GitHub org records matched "${trimmed}".`) +
    (owners.length > 0 ? ` The certificate or registration of ${inferredDomain} names ${quoted(owners)}.` : "") +
    collector.notChecked(registries);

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

/**
 * The organizations in a website's certificate and in the registration of its domain. A subdomain has no registration of
 * its own, and its certificate can name a host such as Netlify, Inc. That only counts if a record already has the name.
 */
function ownersOf({ domain, certificateHolder, rdap }: DomainLookupData, records: Array<SecCompanyRecord | GleifEntityRecord>): string[] {
  const isSubdomain = (rdap?.ldhName?.toLowerCase() ?? registeredNames(domain)[0]) !== domain;
  const names = [certificateHolder?.organization, isSubdomain ? null : rdap?.registrant].filter((name) => typeof name === "string");
  return names.filter(
    (name, i) =>
      coreName(name) &&
      names.findIndex((other) => isSameName(other, name)) === i &&
      (!isSubdomain || records.some((record) => hasName(record, name))),
  );
}

interface GleifApiResponse {
  meta?: { pagination?: { total?: number } };
  data?: Array<{
    id?: string;
    attributes?: {
      lei?: string;
      entity?: {
        legalName?: { name?: string };
        otherNames?: Array<{ name?: string; type?: string }>;
        transliteratedOtherNames?: Array<{ name?: string; type?: string }>;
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
    relationships?: Record<string, unknown>;
  }>;
}

// A name can lose several parts one after the other: "Public Limited Company", "GmbH & Co. KG".
const LEGAL_FORM = new RegExp(
  ` (?:${[
    "com|inc|incorporated|corp|corporation|company|co|llc|l l c|lp|l p|llp|plc|p l c|ltd|limited|unlimited|public|private|pvt|pty|pte",
    "ag|aktiengesellschaft|gmbh|m b h|se|kg|kgaa|bv|b v|nv|n v|sa|s a|societe anonyme|sas|sarl|s a r l|s ar l|srl|s r l|spa|s p a",
    "ab|ab publ|aktiebolag|as|a s|aps|oyj?|sl|s l|lda|ltda|limitada|sa de cv|s a de c v|sab de cv|s a b de c v|s de rl de cv|s de r l de c v",
    "s r o|d o o|sp z o o|spolka akcyjna|anonim sirketi|bhd|berhad|tbk|jsc|pjsc",
  ].join("|")})$`,
);

const LATIN_LETTERS: Record<string, string> = { æ: "ae", œ: "oe", ø: "o", ß: "ss", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };

/** Lower case, with accented and special Latin letters written as plain ones: "maersk" for "Mærsk". */
function plainLetters(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[æœøßłđðþı]/g, (letter) => LATIN_LETTERS[letter]!);
}

/** A name in plain letters without punctuation: "nestle s a" for "Nestlé S.A.". */
function plainName(name: string): string {
  return plainLetters(name).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** The plain name without its legal form: "nestle" for "Nestlé S.A.". */
function coreName(name: string): string {
  let core = plainName(name).replace(/^the /, "");
  while (LEGAL_FORM.test(core)) core = core.replace(LEGAL_FORM, "");
  return core;
}

/** The name as it is written, without its legal form: "Nestlé" for "Nestlé S.A.". */
function withoutLegalForm(name: string): string {
  const words = name.split(" ");
  while (words.length > 1 && coreName(words.slice(0, -1).join(" ")) === coreName(name)) words.pop();
  return words.join(" ");
}

/** The SEC adds a state, a country or "ADR" to some names: "Tailored Brands, Inc. / DE". */
function withoutState(title: string): string {
  return title.replace(/\s*\/\s*[A-Z]{2,3}\s*\/?$/, "");
}

const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(" and ");

function candidateId(record: SecCompanyRecord | GleifEntityRecord): string {
  return "cik" in record ? `sec:CIK${record.cik}` : `gleif:${record.lei}`;
}

/** Whether two names differ only in the legal form, spaces and punctuation: "VusionGroup" and "VUSION GROUP S.A.". */
function isSameName(a: string, b: string): boolean {
  return coreName(a).replaceAll(" ", "") === coreName(b).replaceAll(" ", "");
}

function hasName(record: SecCompanyRecord | GleifEntityRecord, name: string): boolean {
  const names = "cik" in record ? [withoutState(record.title)] : [record.legalName, ...record.otherNames, ...record.formerNames];
  return names.some((own) => isSameName(own, name));
}

/** 3 for the same name, 2 if a name starts with the query, 1 if it contains the query, 0 if not. Only whole words count. */
function nameFit(name: string, query: string): number {
  const [core, wanted] = [coreName(name), coreName(query)];
  if (core === wanted) return 3;
  return core.startsWith(`${wanted} `) ? 2 : ` ${core} `.includes(` ${wanted} `) ? 1 : 0;
}

/** GLEIF finds "J. Crew Group" with "J. Crew", but not with "J.Crew", so initials are searched in both spellings. */
function spellings(name: string): string[] {
  const initials = /(?<!\p{L})(\p{L}{1,2})\.\s*(?=\p{L})/gu;
  return [...new Set([name, name.replace(initials, "$1."), name.replace(initials, "$1. ")])];
}

/** GLEIF tells the Turkish "İ" from "i", so it has "TÜRKİYE İŞ BANKASI" but finds nothing for "Türkiye İş Bankası". */
function turkishSpellings(name: string): string[] {
  if (/[ğışİĞŞ]/.test(name)) {
    const small = name.toLocaleLowerCase("tr");
    const capitalized = small.replace(/(?<!\p{L})\p{L}/gu, (letter) => letter.toLocaleUpperCase("tr"));
    return [name.toLocaleUpperCase("tr"), capitalized, name.replaceAll("İ", "I")];
  }
  // Without Turkish letters every "i" can be either of them. Five give 32 spellings, so a long name loses its last words.
  const words = name.split(" ");
  while (words.join(" ").split(/i/i).length > 6) words.pop();
  const [start = "", ...rest] = words.join(" ").split(/i/i);
  return rest.reduce((all, part) => all.flatMap((known) => [`${known}İ${part}`, `${known}i${part}`]), [start]).slice(0, -1);
}

async function queryGleif(
  query: string,
  limit: number,
  collector: EvidenceCollector,
  options: LookupOptions,
  warnings: string[],
): Promise<GleifEntityRecord[]> {
  // In a GLEIF filter these characters mean "or", "not" and ranges.
  const name = query.replace(/[,!<>]|\.{2,}/g, " ").trim();
  if (!name) return [];
  // GLEIF only finds names with every word, and "HALMA PUBLIC LIMITED COMPANY" lacks a word of "Halma plc".
  const shortName = withoutLegalForm(name);
  const read = async (names: string[], filter: string, what: string) => {
    const url = `https://api.gleif.org/api/v1/lei-records?filter[entity.names]=${encodeURIComponent(names.join(","))}&${filter}`;
    const res = await fetchJson<GleifApiResponse>(url, {
      ...options,
      headers: { Accept: "application/vnd.api+json" },
    });
    if (!res.ok || !res.data) throw new Error(`HTTP ${res.status}`);
    const rows = res.data.data ?? [];
    const total = res.data.meta?.pagination?.total ?? rows.length;
    if (rows.length === 0) return { total, records: [] };
    const evidenceId = collector.add(
      receiptFromHttp("gleif-lei", res, "official", `${rows.length} of ${total} ${what} that match "${query}"`),
    );
    return { total, records: rows.map((row) => toGleifRecord(row, evidenceId)).filter((x) => x !== null) };
  };

  collector.recordQuery("gleif-lei");
  // The closest names are often small companies: "Siemens" has 681 matches, and Siemens AG is not in the first 25.
  // Large groups registered early, so the oldest current registrations include them.
  const [main, closest] = await Promise.allSettled([
    read(
      [...new Set([name, shortName])].flatMap((one) => (/[\s.]/.test(one) ? spellings(one) : [one, `${one}.com`])),
      "filter[entity.category]=GENERAL&filter[registration.status]=ISSUED&sort=registration.initialRegistrationDate&page[size]=200",
      "current companies",
    ),
    read(spellings(name), "page[size]=25", "entities"),
  ]);
  const answers = [main, closest];
  const isFound = answers.some(
    (answer) => answer.status === "fulfilled" && answer.value.records.some((record) => bestFit(record, (found) => nameFit(found, query)) >= 2.5),
  );
  const others = [...(shortName === name ? [] : spellings(shortName)), ...turkishSpellings(shortName)];
  if (!isFound && others.length > 0) answers.push(...(await Promise.allSettled([read(others, "page[size]=25", "entities")])));
  const failure = answers.find((answer) => answer.status === "rejected");
  if (failure) collector.recordFailure("gleif-lei", errorMessage(failure.reason));
  else collector.recordSuccess("gleif-lei");

  const found = new Map<string, GleifEntityRecord>();
  for (const answer of answers) {
    if (answer.status === "rejected") continue;
    for (const record of answer.value.records) if (!found.has(record.lei)) found.set(record.lei, record);
  }
  const best = [...found.values()].sort((a, b) => scoreGleifRecord(b, query) - scoreGleifRecord(a, query)).slice(0, limit);
  const total = Math.max(found.size, closest.status === "fulfilled" ? closest.value.total : 0);
  if (total > best.length) {
    warnings.push(`GLEIF has ${total} entities that match "${query}", and this shows ${best.length}. Add the legal form or more of the name to find others.`);
  }
  return best;
}

function toGleifRecord(row: NonNullable<GleifApiResponse["data"]>[number], evidenceId: string): GleifEntityRecord | null {
  const { entity, registration } = row.attributes ?? {};
  const lei = row.attributes?.lei ?? row.id;
  const legalName = entity?.legalName?.name;
  if (!lei || !legalName) return null;
  const others = [...(entity.otherNames ?? []), ...(entity.transliteratedOtherNames ?? [])];
  const isFormer = ({ type }: { type?: string }) => type === "PREVIOUS_LEGAL_NAME";
  return {
    lei,
    legalName,
    otherNames: others.filter((other) => !isFormer(other)).flatMap(({ name }) => name ?? []),
    formerNames: others.filter(isFormer).flatMap(({ name }) => name ?? []),
    isGroupParent: Boolean(row.relationships?.["ultimate-children"]),
    jurisdiction: entity.jurisdiction ?? null,
    status: entity.status ?? null,
    category: entity.category ?? null,
    legalAddress: formatGleifAddress(entity.legalAddress),
    headquartersAddress: formatGleifAddress(entity.headquartersAddress),
    initialRegistrationDate: registration?.initialRegistrationDate ?? null,
    lastUpdateDate: registration?.lastUpdateDate ?? null,
    url: `https://search.gleif.org/#/record/${encodeURIComponent(lei)}`,
    evidenceId,
  };
}

/** The best fit of a record's names. Other names count a little less than the legal name, and former names less than both. */
function bestFit({ legalName, otherNames, formerNames }: GleifEntityRecord, fitOf: (name: string) => number): number {
  return Math.max(fitOf(legalName), ...otherNames.map((name) => fitOf(name) - 0.5), ...formerNames.map((name) => fitOf(name) - 1.5));
}

/** The main company of a group goes first, unless the query is the full legal name of another one. */
function scoreGleifRecord(record: GleifEntityRecord, query: string): number {
  const isFullName = (name: string) => plainName(query) !== coreName(query) && plainName(name) === plainName(query);
  const fit = bestFit(record, (name) => (isFullName(name) ? 6 : nameFit(name, query)));
  if (fit <= 0) return 0;
  return fit + (record.isGroupParent ? 2 : 0) + (record.status === "ACTIVE" ? 0.5 : 0);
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
  const secOptions: LookupOptions = { ...options, userAgent: options.userAgent ?? SEC_USER_AGENT };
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
    const ticker = query.toUpperCase();
    // A company has one entry for each of its tickers.
    const filers = new Set<number>();
    const scored = entries
      .map((entry) => ({ entry, score: entry.ticker.toUpperCase() === ticker ? 4 : nameFit(withoutState(entry.title), query) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .filter(({ entry }) => !filers.has(entry.cik_str) && filers.add(entry.cik_str))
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
  const plain = plainLetters(query);
  const slug = plain.replace(/[^a-z0-9-]/g, "");
  // GitHub names are ASCII only, and a name without its other letters would be a different one.
  if (!slug || /[^\P{L}a-z]/u.test(plain)) return [];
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
