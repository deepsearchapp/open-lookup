import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { isDomainName, normalizeDomain, registeredNames } from "../core/domain-name.js";
import { inferMailProvider } from "../core/mail-providers.js";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { readPage } from "../core/html.js";
import { BlockedError, errorMessage, failureReason, fetchBytes, fetchJson, fetchText, nowIso, receiptFromHttp, type FetchBytesResult, type FetchTextResult } from "../core/http.js";
import { HttpsResolver, type DnsResolver } from "../core/https-resolver.js";
import { usesProxy } from "../core/proxy.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupOptions,
  type LookupResult,
} from "../types.js";
import { readCertificate, type CertificateHolder } from "../core/certificate.js";
import { registrantName, registrarName, type RdapEntity } from "../core/rdap-contacts.js";
import { registryServer } from "../core/registries.js";

export { inferMailProvider };

export const OWNER_CAUTION =
  "The organization that registered a domain or holds its certificate can also be a parent company, an IT subsidiary, an agency or a hosting company.";

export interface DomainLookupData {
  domain: string;
  rdap: {
    ldhName: string | null;
    handle: string | null;
    status: string[];
    registrar: string | null;
    /** The organization that registered the domain. Null if nobody publishes it, it is hidden, or it is a person. */
    registrant: string | null;
    createdAt: string | null;
    updatedAt: string | null;
    expiresAt: string | null;
    nameservers: string[];
    /** The registry's terms for using this data: a link, or the text if there is none. */
    terms: string | null;
  } | null;
  dns: {
    a: string[];
    aaaa: string[];
    mx: Array<{ exchange: string; priority: number }>;
    /** The domain publishes a null MX record (RFC 7505), which says that it accepts no mail. */
    nullMx: boolean;
    ns: string[];
    txt: string[];
    caa: Array<{ critical: number; tag: string; value: string }>;
    spf: string | null;
    dmarc: string | null;
    mailProviderHint: string | null;
  };
  certificates: {
    totalObserved: number;
    subdomainsSample: string[];
    issuersSample: string[];
  } | null;
  /** The organization in the website's certificate. Null if the certificate only names the domain. */
  certificateHolder: CertificateHolder | null;
  webSignals: {
    reachable: boolean;
    finalUrl: string | null;
    status: number | null;
    title: string | null;
    description: string | null;
    canonicalUrl: string | null;
    hasRobotsTxt: boolean;
    hasLlmsTxt: boolean;
    hasSecurityTxt: boolean;
  };
}

interface RdapResponse {
  ldhName?: string;
  handle?: string;
  status?: string[];
  events?: Array<{ eventAction?: string; eventDate?: string }>;
  nameservers?: Array<{ ldhName?: string }>;
  entities?: RdapEntity[];
  links?: Array<{ rel?: string; href?: string }>;
  notices?: Array<{ title?: string; description?: string[]; links?: Array<{ href?: string }> }>;
}

interface CrtShRow {
  name_value?: string;
  issuer_name?: string;
}

export async function lookupDomain(
  rawDomain: string,
  options: LookupOptions = {},
): Promise<LookupResult<DomainLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const domain = normalizeDomain(rawDomain);
  const warnings: string[] = [];
  const unknowns: string[] = [
    "RDAP privacy redaction hides beneficial domain ownership for most modern registrations.",
    "DNS and CT logs show infrastructure configuration, not corporate affiliation or site trustworthiness.",
  ];

  if (!isDomainName(domain)) {
    warnings.push(`"${rawDomain}" does not look like a valid DNS domain name.`);
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "domain",
      query: rawDomain,
      normalizedQuery: domain,
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary: isIP(domain) || isIP(rawDomain.trim())
        ? `"${rawDomain}" is an IP address, and open-lookup only looks up domain names.`
        : `Invalid domain name "${rawDomain}".`,
      candidates: [],
      data: emptyDomainData(domain),
      warnings,
      unknowns,
      evidence: [],
      meta: collector.meta(startedAt),
    };
  }

  const readingCertificate = queryCertificate(domain, collector, options);
  const evidenceIds: string[] = [];

  // Run RDAP, DNS, crt.sh, and web signals in parallel
  const dns = queryDns(domain, collector, options);
  const [rdapResult, dnsResult, crtResult, webResult] = await Promise.all([
    queryRdap(domain, collector, options),
    dns,
    queryCrtSh(domain, collector, options),
    queryWebSignals(domain, collector, options, dns.then(({ evId }) => evId !== null)),
  ]);
  warnings.push(...webResult.warnings);

  evidenceIds.push(...rdapResult.evIds);
  if (dnsResult.evId) evidenceIds.push(dnsResult.evId);
  if (crtResult.evId) evidenceIds.push(crtResult.evId);
  evidenceIds.push(...webResult.evIds);
  const certificate = await readingCertificate;
  if (certificate.evId) evidenceIds.push(certificate.evId);

  const registrant = rdapResult.data?.registrant ?? null;
  const holder = certificate.holder?.organization ?? null;
  if (registrant || holder) {
    // Instead of the note that owners are usually hidden.
    unknowns[0] = OWNER_CAUTION;
  }
  if (rdapResult.data?.terms) {
    unknowns.push(`The registry has terms for using this registration data: ${rdapResult.data.terms}`);
  }
  if (rdapResult.registrarTerms) {
    unknowns.push(`The registrar has terms for using this registration data: ${rdapResult.registrarTerms}`);
  }

  const registeredName = rdapResult.data?.ldhName?.toLowerCase() ?? domain;
  const partOf = registeredName === domain ? null : `part of ${registeredName}`;
  const hasAnySignal =
    (Boolean(rdapResult.data) && !partOf) ||
    dnsResult.data.a.length > 0 ||
    dnsResult.data.aaaa.length > 0 ||
    dnsResult.data.mx.length > 0 ||
    dnsResult.data.nullMx ||
    dnsResult.data.ns.length > 0 ||
    webResult.data.reachable;
  const registries = ["rdap", "dns"];
  const emptyStatus = collector.emptyStatus(registries);

  const unanswered = dnsResult.unanswered;
  if (unanswered.length > 0) {
    warnings.push(`DNS gave no answer for ${unanswered.join(", ")}. Those records are unknown, not missing.`);
  }
  if (dnsResult.data.mx.length > 0 && !dnsResult.data.spf && !unanswered.includes("TXT")) {
    warnings.push("Domain has MX records but no SPF (v=spf1) TXT record was found.");
  }
  if (dnsResult.data.mx.length > 0 && !dnsResult.data.dmarc && !unanswered.includes("DMARC")) {
    warnings.push("Domain has MX records but no DMARC (_dmarc) TXT record was found.");
  }

  const mail = dnsResult.data.mailProviderHint ?? dnsResult.data.mx[0]?.exchange;
  const signals: string[] = [];
  if (partOf) signals.push(`Subdomain, ${partOf}`);
  if (holder) signals.push(`Website certificate issued to: ${holder}`);
  if (registrant) signals.push(`Registered by: ${registrant}`);
  if (rdapResult.data?.registrar) signals.push(`Registrar: ${rdapResult.data.registrar}`);
  if (rdapResult.data?.createdAt) signals.push(`Created: ${rdapResult.data.createdAt.slice(0, 10)}`);
  if (mail) signals.push(`Mail: ${mail}`);
  if (dnsResult.data.nullMx) signals.push("Null MX: accepts no mail");
  if (dnsResult.data.spf) signals.push("SPF present");
  if (dnsResult.data.dmarc) signals.push("DMARC present");
  if (webResult.redirectsTo) signals.push(`Redirects to ${webResult.redirectsTo}`);
  if (webResult.data.hasLlmsTxt) signals.push("Publishes /llms.txt");
  if (webResult.data.hasSecurityTxt) signals.push("Publishes /.well-known/security.txt");
  if (crtResult.data && crtResult.data.subdomainsSample.length > 0) {
    signals.push(`${crtResult.data.subdomainsSample.length} CT subdomain sample(s)`);
  }

  const candidates: CandidateIdentity[] = hasAnySignal
    ? [
        {
          id: `domain:${domain}`,
          label: webResult.data.title && !webResult.redirectsTo ? `${domain} (${webResult.data.title})` : domain,
          kind: "domain",
          confidence: 0.96,
          summary: [
            partOf,
            holder ? `Certificate issued to ${holder}` : null,
            registrant ? `Registered by ${registrant}` : null,
            rdapResult.data?.registrar ? `Registrar ${rdapResult.data.registrar}` : null,
            rdapResult.data?.createdAt ? `registered ${rdapResult.data.createdAt.slice(0, 10)}` : null,
            dnsResult.data.mailProviderHint ? `mail via ${dnsResult.data.mailProviderHint}` : null,
            webResult.data.status ? `HTTP ${webResult.data.status}` : "web unreachable",
            webResult.redirectsTo ? `redirects to ${webResult.redirectsTo}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          identifiers: {
            domain,
            certificateHolder: holder,
            registrant,
            registrar: rdapResult.data?.registrar ?? null,
            createdAt: rdapResult.data?.createdAt ?? null,
            expiresAt: rdapResult.data?.expiresAt ?? null,
            ipv4Count: dnsResult.data.a.length,
            mxCount: dnsResult.data.mx.length,
            hasSpf: Boolean(dnsResult.data.spf),
            hasDmarc: Boolean(dnsResult.data.dmarc),
            hasLlmsTxt: webResult.data.hasLlmsTxt,
          },
          signals,
          evidenceIds,
          url: webResult.data.finalUrl ?? `https://${domain}`,
        },
      ]
    : [];

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "domain",
    query: rawDomain,
    normalizedQuery: domain,
    retrievedAt: nowIso(),
    mode: "free-public",
    status: hasAnySignal ? "ok" : emptyStatus,
    summary: hasAnySignal
      ? `${domain}: ${[
          partOf,
          holder ? `certificate issued to ${holder}` : null,
          registrant ? `registered by ${registrant}` : null,
          rdapResult.data?.registrar ? `registrar ${rdapResult.data.registrar}` : null,
          rdapResult.data?.createdAt ? `created ${rdapResult.data.createdAt.slice(0, 10)}` : null,
          dnsResult.data.a.length ? `${dnsResult.data.a.length} A record(s)` : null,
          mail ? `mail ${mail}` : null,
          dnsResult.data.nullMx ? "accepts no mail" : null,
          webResult.redirectsTo ? `redirects to ${webResult.redirectsTo}` : null,
          webResult.data.hasLlmsTxt ? "llms.txt found" : null,
        ]
          .filter(Boolean)
          .join(", ") || "no registration or address details"}.${collector.notChecked(registries)}`
      : `${emptyStatus === "error" ? `Could not look up "${domain}".` : `No active RDAP, DNS, or HTTP records found for "${domain}".`}${collector.notChecked(registries)}`,
    candidates,
    data: {
      domain,
      rdap: rdapResult.data,
      dns: dnsResult.data,
      certificates: crtResult.data,
      certificateHolder: certificate.holder,
      webSignals: webResult.data,
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "For full company & entity research connected to this domain, escalate to DeepSearch.",
      command: `open-lookup company "${domain}" --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}

async function queryRdap(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{ data: DomainLookupData["rdap"]; registrarTerms?: string | null; evIds: string[] }> {
  collector.recordQuery("rdap");
  try {
    const ending = domain.split(".").at(-1)!;
    const server = await registryServer(ending, options);
    if (!server) {
      collector.recordFailure("rdap", `no RDAP service for .${ending}`);
      return { data: null, evIds: [] };
    }
    const headers = { Accept: "application/rdap+json, application/json" };
    const query = (name: string) =>
      fetchJson<RdapResponse>(`${server}domain/${encodeURIComponent(name)}`, { ...options, headers });
    const [name, longer] = registeredNames(domain);
    let res = await query(name!);
    if (longer && (res.status === 400 || res.status === 404)) {
      res = await query(longer);
    } else if (longer && res.ok && ending.length === 2) {
      // Countries' registries also have records of endings that many domains share, such as gouv.fr.
      const own = await query(longer).catch(() => null);
      if (own?.data?.events?.length) res = own;
    }
    if (!res.ok || !res.data) {
      if (res.text.includes("No RDAP service")) {
        // rdap.org's own 404 for a TLD like .it or .se. It says nothing about the domain.
        collector.recordFailure("rdap", `no RDAP service for .${ending}`);
        return { data: null, evIds: [] };
      }
      if (res.status === 404) {
        collector.recordSuccess("rdap");
        return { data: null, evIds: [] };
      }
      collector.recordFailure("rdap", `HTTP ${res.status}`);
      return { data: null, evIds: [] };
    }
    collector.recordSuccess("rdap");
    const events = res.data.events ?? [];
    const findEvent = (action: string) =>
      events.find((e) => e.eventAction?.toLowerCase() === action)?.eventDate ?? null;

    const registrar =
      (res.data.entities ?? [])
        .filter((entity) => entity.roles?.includes("registrar"))
        .map(registrarName)
        .find(Boolean) ?? null;

    const rdapData: DomainLookupData["rdap"] = {
      ldhName: res.data.ldhName ?? null,
      handle: res.data.handle ?? null,
      status: res.data.status ?? [],
      registrar,
      registrant: registrantName(res.data.entities),
      createdAt: findEvent("registration"),
      updatedAt: findEvent("last changed"),
      expiresAt: findEvent("expiration"),
      nameservers: (res.data.nameservers ?? [])
        .map((n) => n.ldhName?.toLowerCase().replace(/\.$/, ""))
        .filter((n): n is string => Boolean(n)),
      terms: termsOfUse(res.data),
    };

    const registeredBy = rdapData.registrant ? `, registered by ${rdapData.registrant}` : "";
    const evIds = [
      collector.add(
        receiptFromHttp(
          "rdap",
          res,
          "official",
          `${rdapData.registrar ?? "registrar redacted"}, created ${rdapData.createdAt?.slice(0, 10) ?? "unknown"}${registeredBy}`,
        ),
      ),
    ];
    // The registry of .com and others doesn't know who registered a domain, and links to the registrar's answer.
    const link = res.data.links?.find(({ rel, href }) => rel === "related" && /^https:.*\/domain\//i.test(href ?? ""))?.href;
    if (rdapData.registrant || !link || link.startsWith(server)) return { data: rdapData, evIds };
    const answer = await queryRegistrar(link, collector, { ...options, headers });
    if (!answer) return { data: rdapData, evIds };
    return { data: { ...rdapData, registrant: answer.registrant }, registrarTerms: answer.terms, evIds: [...evIds, answer.evId] };
  } catch (err) {
    collector.recordFailure("rdap", errorMessage(err));
    return { data: null, evIds: [] };
  }
}

async function queryRegistrar(
  url: string,
  collector: EvidenceCollector,
  options: LookupOptions & { headers: Record<string, string> },
): Promise<{ registrant: string; terms: string | null; evId: string } | null> {
  collector.recordQuery("registrar");
  try {
    const res = await fetchJson<RdapResponse>(url, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 3_500, 3_500) });
    if (!res.ok || !res.data) throw new Error(`HTTP ${res.status}`);
    collector.recordSuccess("registrar");
    const registrant = registrantName(res.data.entities);
    if (!registrant) return null;
    const evId = collector.add(receiptFromHttp("registrar", res, "official", `Registered by ${registrant}`));
    return { registrant, terms: termsOfUse(res.data), evId };
  } catch (err) {
    collector.recordFailure("registrar", errorMessage(err));
    return null;
  }
}

/** The terms for using registration data: a link, or the text if there is none. */
function termsOfUse({ notices }: RdapResponse): string | null {
  const terms = notices?.find(({ title }) => /\bterms\b|\buse\b.*\bpolicy\b/i.test(title ?? ""));
  return terms?.links?.find(({ href }) => href)?.href ?? ([terms?.description].flat().join(" ").trim() || null);
}

const DNS_QUERIES = ["A", "AAAA", "MX", "NS", "TXT", "DMARC", "CAA"] as const;
export type DnsQuery = (typeof DNS_QUERIES)[number];

const askAll = (resolver: DnsResolver, domain: string) =>
  Promise.allSettled([
    resolver.resolve4(domain),
    resolver.resolve6(domain),
    resolver.resolveMx(domain),
    resolver.resolveNs(domain),
    resolver.resolveTxt(domain),
    resolver.resolveTxt(`_dmarc.${domain}`),
    resolver.resolveCaa(domain),
  ]);

async function askDirectly(domain: string, timeoutMs: number, signal?: AbortSignal): ReturnType<typeof askAll> {
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  const timer = setTimeout(cancel, timeoutMs);
  signal?.addEventListener("abort", cancel, { once: true });
  const answers = await askAll(resolver, domain);
  clearTimeout(timer);
  signal?.removeEventListener("abort", cancel);
  return answers;
}

/** If the proxy refuses DNS over HTTPS, the network can still have a DNS of its own, as in many companies. */
async function askBehindProxy(domain: string, options: LookupOptions) {
  const overHttps = await askAll(new HttpsResolver(options), domain);
  if (overHttps.some(({ status }) => status === "fulfilled")) return { answers: overHttps, isOverHttps: true };
  const direct = await askDirectly(domain, Math.min(options.timeoutMs ?? 3_000, 3_000), options.signal);
  // That DNS may not know public names, so only the records that it has count.
  const found = direct.map((answer, i) => (answer.status === "fulfilled" && answer.value.length > 0 ? answer : overHttps[i]));
  return { answers: found as typeof overHttps, isOverHttps: false };
}

/** "unanswered" lists the queries that failed, for example on a timeout. "No such record" is an answer. */
export async function queryDns(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions = {},
): Promise<{ data: DomainLookupData["dns"]; evId: string | null; unanswered: DnsQuery[] }> {
  collector.recordQuery("dns");
  const { answers, isOverHttps } = usesProxy()
    ? await askBehindProxy(domain, options)
    : { answers: await askDirectly(domain, options.timeoutMs ?? 10_000, options.signal), isOverHttps: false };
  const [aRes, aaaaRes, mxRes, nsRes, txtRes, dmarcRes, caaRes] = answers;
  const errors = answers.map((answer) =>
    answer.status === "rejected" && !["ENODATA", "ENOTFOUND"].includes(answer.reason?.code)
      ? answer.reason?.code === "ECANCELLED" ? "no answer in time" : errorMessage(answer.reason)
      : null,
  );
  const unanswered = DNS_QUERIES.filter((_, i) => errors[i] !== null);

  const a = aRes.status === "fulfilled" ? aRes.value : [];
  const aaaa = aaaaRes.status === "fulfilled" ? aaaaRes.value : [];
  const mxRecords =
    mxRes.status === "fulfilled"
      ? [...mxRes.value].sort((x, y) => x.priority - y.priority)
      : [];
  const mx = mxRecords.filter(({ exchange }) => exchange !== "" && exchange !== ".");
  const nullMx = mxRecords.length > 0 && mx.length === 0;
  const ns = nsRes.status === "fulfilled" ? nsRes.value : [];
  const txt = txtRes.status === "fulfilled" ? txtRes.value.map((parts) => parts.join("")) : [];
  const dmarcList =
    dmarcRes.status === "fulfilled" ? dmarcRes.value.map((parts) => parts.join("")) : [];
  const caa =
    caaRes.status === "fulfilled"
      ? caaRes.value.map((item) => ({
          critical: item.critical,
          tag: item.issue ? "issue" : item.issuewild ? "issuewild" : item.iodef ? "iodef" : "other",
          value: item.issue ?? item.issuewild ?? item.iodef ?? "",
        }))
      : [];

  const spf = txt.find((record) => record.toLowerCase().startsWith("v=spf1")) ?? null;
  const dmarc = dmarcList.find((record) => record.toLowerCase().startsWith("v=dmarc1")) ?? null;
  const mailProviderHint = inferMailProvider(mx.map((m) => m.exchange));

  const anyRecord = a.length + aaaa.length + mxRecords.length + ns.length + txt.length > 0;
  if (unanswered.length < DNS_QUERIES.length) collector.recordSuccess("dns");
  else collector.recordFailure("dns", errors[0]!);

  const known = (query: DnsQuery, value: number | boolean) => (unanswered.includes(query) ? "?" : value);
  const evId = anyRecord
    ? collector.add({
        source: "dns",
        url: isOverHttps ? `https://dns.google/query?name=${domain}` : `dns://${domain}`,
        fetchedAt: nowIso(),
        method: isOverHttps ? "http-get" : "dns",
        confidence: "official",
        excerpt: `A=${known("A", a.length)}, AAAA=${known("AAAA", aaaa.length)}, MX=${nullMx ? "null" : known("MX", mx.length)}, NS=${known("NS", ns.length)}, SPF=${known("TXT", Boolean(spf))}, DMARC=${known("DMARC", Boolean(dmarc))}`,
      })
    : null;

  return {
    data: {
      a,
      aaaa,
      mx,
      nullMx,
      ns,
      txt: txt.slice(0, 20),
      caa,
      spf,
      dmarc,
      mailProviderHint,
    },
    evId,
    unanswered,
  };
}

async function queryCrtSh(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{ data: DomainLookupData["certificates"]; evId: string | null }> {
  const url = `https://crt.sh/?q=${encodeURIComponent(`%.${domain}`)}&output=json`;
  collector.recordQuery("crt-sh");
  try {
    const res = await fetchJson<CrtShRow[]>(url, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 3_500, 3_500),
      maxBytes: 1_500_000,
    });
    if (!res.ok || !Array.isArray(res.data)) {
      collector.recordFailure("crt-sh", `HTTP ${res.status}`);
      return { data: null, evId: null };
    }
    collector.recordSuccess("crt-sh");
    const subdomains = new Set<string>();
    const issuers = new Set<string>();
    for (const row of res.data) {
      if (row.name_value) {
        for (const name of row.name_value.split("\n")) {
          const clean = name.trim().toLowerCase().replace(/^\*\./, "");
          if (clean && (clean === domain || clean.endsWith(`.${domain}`))) {
            subdomains.add(clean);
          }
        }
      }
      if (row.issuer_name) {
        const cnMatch = /CN=([^,]+)/i.exec(row.issuer_name);
        issuers.add(cnMatch ? cnMatch[1]!.trim() : row.issuer_name.slice(0, 60));
      }
    }
    const subdomainsSample = [...subdomains].sort().slice(0, 25);
    const issuersSample = [...issuers].slice(0, 8);
    const evId = collector.add(
      receiptFromHttp(
        "crt-sh",
        res,
        "verified",
        `${res.data.length} CT log entry(s), ${subdomains.size} unique host(s)`,
      ),
    );
    return {
      data: {
        totalObserved: res.data.length,
        subdomainsSample,
        issuersSample,
      },
      evId,
    };
  } catch (err) {
    collector.recordFailure("crt-sh", errorMessage(err));
    return { data: null, evId: null };
  }
}

async function queryCertificate(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{ holder: CertificateHolder | null; evId: string | null }> {
  // A caller with its own fetch decides how requests travel, for example through a proxy, so don't connect directly.
  if (options.fetch) return { holder: null, evId: null };
  collector.recordQuery("tls-certificate");
  const limits = { timeoutMs: Math.min(options.timeoutMs ?? 3_500, 3_500), signal: options.signal };
  const [main, www] = await Promise.allSettled([readCertificate(domain, limits), readCertificate(`www.${domain}`, limits)]);
  const certificates = [main, www].flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
  if (main.status === "fulfilled" || certificates.length > 0) collector.recordSuccess("tls-certificate");
  else collector.recordFailure("tls-certificate", errorMessage(main.reason));
  const named = certificates.find(({ holder }) => holder);
  return { holder: named?.holder ?? null, evId: named ? collector.add(named.receipt) : null };
}

/** Many sites answer a path they don't have with an HTML page and status 200, and some refuse HEAD, so read the file. */
function isTextFile(result: PromiseSettledResult<FetchTextResult>): result is PromiseFulfilledResult<FetchTextResult> {
  if (result.status === "rejected" || !result.value.ok) return false;
  const { contentType, text } = result.value;
  return !contentType.includes("html") && text.trim() !== "" && !/^\s*<(?:!doctype|html|head|\?xml)/i.test(text);
}

const PAGE_HEADERS = { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" };

/**
 * Finds the home page. About one domain in ten gives no answer at https://<domain>
 * but has its site at "www." or only without HTTPS.
 */
async function fetchHomePage(
  domain: string,
  options: LookupOptions,
  inDns: Promise<boolean>,
): Promise<{ page: FetchBytesResult; missed: string | null }> {
  const started = Date.now();
  const read = (origin: string) => {
    // A site that never answers may hold up the lookup for about 9 seconds in all.
    const left = Math.max(started + 9_000 - Date.now(), 1_000);
    const timeoutMs = Math.min(options.timeoutMs ?? 6_000, 6_000, left);
    return fetchBytes(origin, { ...options, timeoutMs, maxBytes: 500_000, headers: PAGE_HEADERS });
  };
  try {
    return { page: await read(`https://${domain}`), missed: null };
  } catch (error) {
    // Without HTTPS, an answer of the proxy would look like one of the site.
    if (error instanceof BlockedError || !(await inDns)) throw error;
    const others = [`https://www.${domain}`, `http://${domain}`, `http://www.${domain}`];
    const answers = (await Promise.allSettled(others.map(read))).flatMap((answer) =>
      answer.status === "fulfilled" ? [answer.value] : [],
    );
    const page = answers.find(({ ok }) => ok) ?? answers[0];
    if (!page) throw error;
    return { page, missed: failureReason(error) };
  }
}

/** The host that a page is on, if it is neither the domain nor a part or parent of it. */
function otherSite(url: URL, domain: string): string | null {
  const host = url.hostname.replace(/^www\./, "");
  return host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`) ? null : host;
}

async function queryWebSignals(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions,
  inDns: Promise<boolean>,
): Promise<{
  data: DomainLookupData["webSignals"];
  redirectsTo: string | null;
  warnings: string[];
  evIds: string[];
}> {
  collector.recordQuery("web-head");
  let home: Awaited<ReturnType<typeof fetchHomePage>>;
  try {
    home = await fetchHomePage(domain, options, inDns);
  } catch (error) {
    collector.recordFailure("web-head", failureReason(error));
    return { data: emptyDomainData(domain).webSignals, redirectsTo: null, warnings: [], evIds: [] };
  }
  collector.recordSuccess("web-head");

  const { page, missed } = home;
  const landed = new URL(page.finalUrl);
  const redirectsTo = otherSite(landed, domain);
  const warnings: string[] = [];
  if (missed) {
    warnings.push(`https://${domain} could not be read (${missed}). The home page is from ${new URL(page.url).origin}.`);
  }
  let head = readPage(page.bytes, page.contentType, page.finalUrl);
  if (!page.ok) {
    // The title is the error page's, such as "Access Denied", and not the site's.
    const shown = head.title ? ` ("${head.title}")` : "";
    warnings.push(`The home page answered HTTP ${page.status}${shown}, so its title and description are unknown.`);
    head = { title: null, description: null, canonicalUrl: null };
  }

  const origin = redirectsTo ? new URL(page.url).origin : landed.origin;
  const timeoutMs = Math.min(options.timeoutMs ?? 4_000, 4_000);
  const readFile = (path: string) => fetchText(`${origin}${path}`, { ...options, timeoutMs, maxBytes: 200_000 });
  const [robotsRes, llmsRes, securityRes] = await Promise.allSettled([
    readFile("/robots.txt"),
    readFile("/llms.txt"),
    readFile("/.well-known/security.txt"),
  ]);

  const evIds = [
    collector.add(
      receiptFromHttp("web-head", page, "verified", head.title ? `Title: "${head.title}"` : `HTTP ${page.status}`),
    ),
  ];
  if (isTextFile(llmsRes)) {
    evIds.push(collector.add(receiptFromHttp("well-known-llms", llmsRes.value, "official", "Publishes /llms.txt")));
  }
  if (isTextFile(securityRes)) {
    evIds.push(
      collector.add(
        receiptFromHttp("well-known-security", securityRes.value, "official", "Publishes /.well-known/security.txt"),
      ),
    );
  }

  return {
    data: {
      reachable: page.status < 500,
      finalUrl: page.finalUrl,
      status: page.status,
      ...head,
      hasRobotsTxt: isTextFile(robotsRes),
      hasLlmsTxt: isTextFile(llmsRes),
      hasSecurityTxt: isTextFile(securityRes),
    },
    redirectsTo,
    warnings,
    evIds,
  };
}

function emptyDomainData(domain: string): DomainLookupData {
  return {
    domain,
    rdap: null,
    dns: {
      a: [],
      aaaa: [],
      mx: [],
      nullMx: false,
      ns: [],
      txt: [],
      caa: [],
      spf: null,
      dmarc: null,
      mailProviderHint: null,
    },
    certificates: null,
    certificateHolder: null,
    webSignals: {
      reachable: false,
      finalUrl: null,
      status: null,
      title: null,
      description: null,
      canonicalUrl: null,
      hasRobotsTxt: false,
      hasLlmsTxt: false,
      hasSecurityTxt: false,
    },
  };
}
