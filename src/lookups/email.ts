import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, fetchText, nowIso, receiptFromHttp, sha256Hex } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupOptions,
  type LookupResult,
} from "../types.js";
import { queryDns } from "./domain.js";

const ROLE_LOCAL_PARTS = new Set([
  "admin", "administrator", "billing", "contact", "dev", "founders", "hello", "help",
  "hr", "info", "jobs", "legal", "mail", "marketing", "media", "news", "noreply",
  "no-reply", "office", "ops", "press", "privacy", "sales", "security", "support", "team",
]);

const FREE_WEBMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com",
  "fastmail.com", "hey.com", "aol.com", "gmx.com", "yandex.com", "zohomail.com",
]);

const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com", "temp-mail.org",
  "yopmail.com", "trashmail.com", "sharklasers.com", "getnada.com", "throwawaymail.com",
  "dispostable.com", "maildrop.cc", "fakeinbox.com",
]);

export interface EmailLookupData {
  email: string;
  validSyntax: boolean;
  localPart: string | null;
  domain: string | null;
  classification: {
    isRoleAddress: boolean;
    isFreeWebmail: boolean;
    isDisposable: boolean;
    isCorporateCandidate: boolean;
  };
  domainMail: {
    hasMx: boolean;
    mxHosts: string[];
    mailProviderHint: string | null;
    spf: string | null;
    dmarc: string | null;
  };
  gravatar: {
    sha256: string;
    profileFound: boolean;
    avatarExists: boolean;
    displayName: string | null;
    profileUrl: string | null;
    aboutMe: string | null;
    accounts: Array<{ shortname: string; url: string }>;
  } | null;
  openPgp: {
    keyFound: boolean;
    keyUrl: string | null;
  };
}

interface GravatarJsonResponse {
  entry?: Array<{
    displayName?: string;
    profileUrl?: string;
    aboutMe?: string;
    accounts?: Array<{ shortname?: string; url?: string }>;
  }>;
}

export async function lookupEmail(
  rawEmail: string,
  options: LookupOptions = {},
): Promise<LookupResult<EmailLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const normalized = rawEmail.trim().toLowerCase();
  const warnings: string[] = [];
  const unknowns: string[] = [
    "MX records prove the domain accepts mail, not that this specific mailbox exists or is actively monitored.",
    "Public keyless checks never query breach databases or private inbox providers.",
  ];

  const match = /^([^\s@]+)@([^\s@]+\.[^\s@]{2,})$/.exec(normalized);
  if (!match) {
    warnings.push(`"${rawEmail}" is not a syntactically valid email address.`);
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "email",
      query: rawEmail,
      normalizedQuery: normalized,
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary: `Invalid email syntax "${rawEmail}".`,
      candidates: [],
      data: {
        email: normalized,
        validSyntax: false,
        localPart: null,
        domain: null,
        classification: {
          isRoleAddress: false,
          isFreeWebmail: false,
          isDisposable: false,
          isCorporateCandidate: false,
        },
        domainMail: { hasMx: false, mxHosts: [], mailProviderHint: null, spf: null, dmarc: null },
        gravatar: null,
        openPgp: { keyFound: false, keyUrl: null },
      },
      warnings,
      unknowns,
      evidence: [],
      meta: collector.meta(startedAt),
    };
  }

  const localPart = match[1]!;
  const domain = match[2]!;
  const emailSha256 = sha256Hex(normalized);
  const isRoleAddress = ROLE_LOCAL_PARTS.has(localPart.split("+")[0]!);
  const isFreeWebmail = FREE_WEBMAIL_DOMAINS.has(domain);
  const isDisposable = DISPOSABLE_DOMAINS.has(domain);
  const isCorporateCandidate = !isFreeWebmail && !isDisposable;

  if (isDisposable) {
    warnings.push(`Domain "${domain}" is a known disposable email service.`);
  }
  if (isRoleAddress) {
    warnings.push(`Local part "${localPart}" is a shared/role address rather than a personal inbox.`);
  }

  const evidenceIds: string[] = [];

  const [dnsRes, gravatarJsonRes, gravatarAvatarRes, pgpRes] = await Promise.all([
    queryDns(domain, collector, options),
    (async () => {
      const url = `https://gravatar.com/${emailSha256}.json`;
      collector.recordQuery("gravatar-profile");
      try {
        const res = await fetchJson<GravatarJsonResponse>(url, options);
        if (res.ok && res.data?.entry?.[0]) {
          collector.recordSuccess("gravatar-profile");
          return res;
        }
        if (res.status === 404) {
          collector.recordSuccess("gravatar-profile");
          return null;
        }
        collector.recordFailure("gravatar-profile", `HTTP ${res.status}`);
        return null;
      } catch (err) {
        collector.recordFailure("gravatar-profile", errorMessage(err));
        return null;
      }
    })(),
    (async () => {
      const url = `https://gravatar.com/avatar/${emailSha256}?d=404`;
      collector.recordQuery("gravatar-avatar");
      try {
        const res = await fetchText(url, { ...options, method: "HEAD" });
        if (res.ok || res.status === 404) {
          collector.recordSuccess("gravatar-avatar");
          return res.ok ? res : null;
        }
        collector.recordFailure("gravatar-avatar", `HTTP ${res.status}`);
        return null;
      } catch (err) {
        collector.recordFailure("gravatar-avatar", errorMessage(err));
        return null;
      }
    })(),
    (async () => {
      const url = `https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(normalized)}`;
      collector.recordQuery("openpgp-keyserver");
      try {
        const res = await fetchText(url, { ...options, method: "HEAD" });
        if (res.ok || res.status === 404) {
          collector.recordSuccess("openpgp-keyserver");
          return res.ok ? res : null;
        }
        collector.recordFailure("openpgp-keyserver", `HTTP ${res.status}`);
        return null;
      } catch (err) {
        collector.recordFailure("openpgp-keyserver", errorMessage(err));
        return null;
      }
    })(),
  ]);

  if (dnsRes.evId) evidenceIds.push(dnsRes.evId);

  const entry = gravatarJsonRes?.data?.entry?.[0];
  let gravatarEvId: string | null = null;
  if (gravatarJsonRes && entry) {
    gravatarEvId = collector.add(
      receiptFromHttp(
        "gravatar-profile",
        gravatarJsonRes,
        "verified",
        `Public Gravatar profile: ${entry.displayName ?? "unnamed"}`,
      ),
    );
    evidenceIds.push(gravatarEvId);
  } else if (gravatarAvatarRes) {
    gravatarEvId = collector.add(
      receiptFromHttp("gravatar-avatar", gravatarAvatarRes, "verified", "Public Gravatar avatar exists", "http-head"),
    );
    evidenceIds.push(gravatarEvId);
  }

  let pgpEvId: string | null = null;
  if (pgpRes) {
    pgpEvId = collector.add(
      receiptFromHttp("openpgp-keyserver", pgpRes, "verified", "Verified public OpenPGP key found", "http-head"),
    );
    evidenceIds.push(pgpEvId);
  }

  const mxHosts = dnsRes.data.mx.map((m) => m.exchange);
  const hasMx = mxHosts.length > 0;
  const { nullMx } = dnsRes.data;
  const mxUnknown = dnsRes.unanswered.includes("MX");
  if (nullMx) {
    warnings.push(`Domain "${domain}" publishes a null MX record, which says that it accepts no email.`);
  } else if (mxUnknown) {
    warnings.push(`DNS gave no answer for the MX records of "${domain}", so it is unknown whether it accepts email.`);
  } else if (!hasMx) {
    warnings.push(`Domain "${domain}" has no MX records and may not accept incoming email.`);
  }
  const missing = (sources: string[]) => (collector.failures(sources).length > 0 ? "not checked" : "none");

  const gravatarAccounts = (entry?.accounts ?? [])
    .filter((a): a is { shortname: string; url: string } => Boolean(a.shortname && a.url))
    .slice(0, 10);

  const signals: string[] = [
    hasMx
      ? `Domain accepts mail (${dnsRes.data.mailProviderHint ?? mxHosts[0]})`
      : nullMx ? "Domain accepts no mail (null MX)" : mxUnknown ? "MX records not checked" : "No MX records on domain",
    isDisposable ? "Disposable domain" : isFreeWebmail ? "Free webmail domain" : "Custom/corporate domain",
  ];
  if (isRoleAddress) signals.push("Role/shared address");
  if (entry) signals.push(`Public Gravatar profile: ${entry.displayName ?? entry.profileUrl}`);
  else if (gravatarAvatarRes) signals.push("Public Gravatar avatar registered");
  if (pgpRes) signals.push("Verified key on keys.openpgp.org");

  const candidates: CandidateIdentity[] = [
    {
      id: `email:${normalized}`,
      label: entry?.displayName ? `${entry.displayName} <${normalized}>` : normalized,
      kind: "email",
      confidence: hasMx ? (entry || pgpRes ? 0.9 : 0.72) : 0.35,
      summary: signals.join(" · "),
      identifiers: {
        email: normalized,
        domain,
        hasMx,
        mailProvider: dnsRes.data.mailProviderHint,
        gravatarFound: Boolean(entry || gravatarAvatarRes),
        openPgpFound: Boolean(pgpRes),
        isDisposable,
        isRoleAddress,
      },
      signals,
      evidenceIds,
      url: entry?.profileUrl ?? (pgpRes ? `https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(normalized)}` : undefined),
    },
  ];

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "email",
    query: rawEmail,
    normalizedQuery: normalized,
    retrievedAt: nowIso(),
    mode: "free-public",
    status: hasMx || entry || pgpRes ? "ok" : "partial",
    summary: `${normalized}: ${hasMx ? `MX active (${dnsRes.data.mailProviderHint ?? mxHosts[0]})` : nullMx ? "domain accepts no mail (null MX)" : mxUnknown ? "MX not checked" : "no MX"}, Gravatar ${entry ? `profile "${entry.displayName ?? "found"}"` : gravatarAvatarRes ? "avatar found" : missing(["gravatar-profile", "gravatar-avatar"])}, OpenPGP ${pgpRes ? "key found" : missing(["openpgp-keyserver"])}.`,
    candidates,
    data: {
      email: normalized,
      validSyntax: true,
      localPart,
      domain,
      classification: {
        isRoleAddress,
        isFreeWebmail,
        isDisposable,
        isCorporateCandidate,
      },
      domainMail: {
        hasMx,
        mxHosts,
        mailProviderHint: dnsRes.data.mailProviderHint,
        spf: dnsRes.data.spf,
        dmarc: dnsRes.data.dmarc,
      },
      gravatar: {
        sha256: emailSha256,
        profileFound: Boolean(entry),
        avatarExists: Boolean(gravatarAvatarRes),
        displayName: entry?.displayName ?? null,
        profileUrl: entry?.profileUrl ?? null,
        aboutMe: entry?.aboutMe ?? null,
        accounts: gravatarAccounts,
      },
      openPgp: {
        keyFound: Boolean(pgpRes),
        keyUrl: pgpRes ? `https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(normalized)}` : null,
      },
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "For public profiles and sourced person research linked to this email, escalate to DeepSearch.",
      command: `open-lookup email "${normalized}" --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}
