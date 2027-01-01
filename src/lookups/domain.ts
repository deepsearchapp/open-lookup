import { Resolver } from "node:dns/promises";
import { isDomainName, normalizeDomain, registeredNames } from "../core/domain-name.js";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, fetchText, nowIso, receiptFromHttp, type FetchTextResult } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupOptions,
  type LookupResult,
} from "../types.js";
import { readCertificate, type CertificateHolder } from "../core/certificate.js";
import { registrantName, registrarName, type RdapEntity } from "../core/rdap-contacts.js";
import { registryServer } from "../core/registries.js";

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

export function inferMailProvider(mxHosts: string[]): string | null {
  const joined = mxHosts.join(" ").toLowerCase();
  if (joined.includes("google.com") || joined.includes("googlemail.com")) return "Google Workspace";
  if (joined.includes("outlook.com") || joined.includes("protection.outlook.com")) return "Microsoft 365";
  if (joined.includes("protonmail.ch")) return "Proton Mail";
  if (joined.includes("messagingengine.com")) return "Fastmail";
  if (joined.includes("zoho.com") || joined.includes("zoho.eu")) return "Zoho Mail";
  if (joined.includes("cloudflare.net")) return "Cloudflare Email Routing";
  if (joined.includes("improvmx.com")) return "ImprovMX";
  if (joined.includes("amazonses.com")) return "Amazon SES";
  if (joined.includes("mimecast.com")) return "Mimecast";
  if (joined.includes("pphosted.com")) return "Proofpoint";
  return null;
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
      summary: `Invalid domain name "${rawDomain}".`,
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
  const [rdapResult, dnsResult, crtResult, webResult] = await Promise.all([
    queryRdap(domain, collector, options),
    queryDns(domain, collector, options),
    queryCrtSh(domain, collector, options),
    queryWebSignals(domain, collector, options),
  ]);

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
    unknowns[0] =
      "The organization that registered a domain or holds its certificate can also be a parent company, an IT subsidiary, an agency or a hosting company.";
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

  const signals: string[] = [];
  if (partOf) signals.push(`Subdomain, ${partOf}`);
  if (holder) signals.push(`Website certificate issued to: ${holder}`);
  if (registrant) signals.push(`Registered by: ${registrant}`);
  if (rdapResult.data?.registrar) signals.push(`Registrar: ${rdapResult.data.registrar}`);
  if (rdapResult.data?.createdAt) signals.push(`Created: ${rdapResult.data.createdAt.slice(0, 10)}`);
  if (dnsResult.data.mailProviderHint) signals.push(`Mail: ${dnsResult.data.mailProviderHint}`);
  if (dnsResult.data.nullMx) signals.push("Null MX: accepts no mail");
  if (dnsResult.data.spf) signals.push("SPF present");
  if (dnsResult.data.dmarc) signals.push("DMARC present");
  if (webResult.data.hasLlmsTxt) signals.push("Publishes /llms.txt");
  if (webResult.data.hasSecurityTxt) signals.push("Publishes /.well-known/security.txt");
  if (crtResult.data && crtResult.data.subdomainsSample.length > 0) {
    signals.push(`${crtResult.data.subdomainsSample.length} CT subdomain sample(s)`);
  }

  const candidates: CandidateIdentity[] = hasAnySignal
    ? [
        {
          id: `domain:${domain}`,
          label: webResult.data.title ? `${domain} (${webResult.data.title})` : domain,
          kind: "domain",
          confidence: 0.96,
          summary: [
            partOf,
            holder ? `Certificate issued to ${holder}` : null,
            registrant ? `Registered by ${registrant}` : null,
            rdapResult.data?.registrar ? `Registrar ${rdapResult.data.registrar}` : null,
            rdapResult.data?.createdAt ? `registered ${rdapResult.data.createdAt.slice(0, 10)}` : null,
            dnsResult.data.mailProviderHint ? `mail via ${dnsResult.data.mailProviderHint}` : null,
            webResult.data.reachable ? `HTTP ${webResult.data.status}` : "web unreachable",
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
          dnsResult.data.mailProviderHint ? `mail ${dnsResult.data.mailProviderHint}` : null,
          dnsResult.data.nullMx ? "accepts no mail" : null,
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

/** "unanswered" lists the queries that failed, for example on a timeout. "No such record" is an answer. */
export async function queryDns(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions = {},
): Promise<{ data: DomainLookupData["dns"]; evId: string | null; unanswered: DnsQuery[] }> {
  collector.recordQuery("dns");
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  const timer = setTimeout(cancel, options.timeoutMs ?? 10_000);
  options.signal?.addEventListener("abort", cancel, { once: true });
  const answers = await Promise.allSettled([
    resolver.resolve4(domain),
    resolver.resolve6(domain),
    resolver.resolveMx(domain),
    resolver.resolveNs(domain),
    resolver.resolveTxt(domain),
    resolver.resolveTxt(`_dmarc.${domain}`),
    resolver.resolveCaa(domain),
  ]);
  clearTimeout(timer);
  options.signal?.removeEventListener("abort", cancel);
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
        url: `dns://${domain}`,
        fetchedAt: nowIso(),
        method: "dns",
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

async function queryWebSignals(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{ data: DomainLookupData["webSignals"]; evIds: string[] }> {
  const baseUrl = `https://${domain}`;
  const evIds: string[] = [];
  const shortOpts: LookupOptions = {
    ...options,
    timeoutMs: Math.min(options.timeoutMs ?? 6_000, 6_000),
  };

  collector.recordQuery("web-head");
  const [homeRes, robotsRes, llmsRes, securityRes] = await Promise.allSettled([
    fetchText(baseUrl, { ...shortOpts, maxBytes: 200_000 }),
    fetchText(`${baseUrl}/robots.txt`, { ...shortOpts, maxBytes: 200_000 }),
    fetchText(`${baseUrl}/llms.txt`, { ...shortOpts, maxBytes: 200_000 }),
    fetchText(`${baseUrl}/.well-known/security.txt`, { ...shortOpts, maxBytes: 200_000 }),
  ]);

  let reachable = false;
  let finalUrl: string | null = null;
  let status: number | null = null;
  let title: string | null = null;
  let description: string | null = null;
  let canonicalUrl: string | null = null;

  if (homeRes.status === "fulfilled") {
    collector.recordSuccess("web-head");
    reachable = homeRes.value.status > 0 && homeRes.value.status < 500;
    finalUrl = homeRes.value.finalUrl;
    status = homeRes.value.status;
    if (homeRes.value.contentType.includes("html") || homeRes.value.text.includes("<title")) {
      title = extractHtmlTitle(homeRes.value.text);
      description = extractMetaContent(homeRes.value.text, "description") ?? extractMetaContent(homeRes.value.text, "og:description");
      canonicalUrl = extractCanonicalLink(homeRes.value.text);
    }
    evIds.push(
      collector.add(
        receiptFromHttp(
          "web-head",
          homeRes.value,
          "verified",
          title ? `Title: "${title}"` : `HTTP ${homeRes.value.status}`,
        ),
      ),
    );
  } else {
    collector.recordFailure("web-head", errorMessage(homeRes.reason));
  }

  const hasRobotsTxt = isTextFile(robotsRes);
  const hasLlmsTxt = isTextFile(llmsRes);
  const hasSecurityTxt = isTextFile(securityRes);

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
      reachable,
      finalUrl,
      status,
      title,
      description,
      canonicalUrl,
      hasRobotsTxt,
      hasLlmsTxt,
      hasSecurityTxt,
    },
    evIds,
  };
}

function extractHtmlTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match ? decodeHtmlEntities(match[1]!).replace(/\s+/g, " ").trim().slice(0, 180) || null : null;
}

function extractMetaContent(html: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:name|property)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return decodeHtmlEntities(m[1]).replace(/\s+/g, " ").trim().slice(0, 260);
  }
  return null;
}

function extractCanonicalLink(html: string): string | null {
  const m = /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i.exec(html);
  return m?.[1]?.trim() ?? null;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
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
