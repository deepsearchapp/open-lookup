import { readEmailAddresses } from "../core/email-address.js";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchJson, fetchText, nowIso, receiptFromHttp, sha256Hex } from "../core/http.js";
import { knownMailDomain, knownMailServer, misspelledMailDomain, parentIn, type MailDomainUse } from "../core/mail-domains.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupOptions,
  type LookupResult,
} from "../types.js";
import { queryDns } from "./domain.js";

/** Names of shared inboxes in several languages, taken from the addresses of real businesses. */
const ROLE_LOCAL_PARTS = new Set(`
  admin administrator billing contact dev founders hello help hr info jobs legal mail marketing media news noreply
  no-reply office ops press privacy sales security support team
  abuse accounts bar bistro book booking bookings cafe careers catering clinic contactus customercare customerservice
  donotreply email enquiries enquiry events feedback frontdesk gallery helpdesk hey hi hotel inbox information
  inquiries inquiry library manager museum online order orders pizza postmaster pr reception reservation reservations
  restaurant sale school secretary service shop stay store studio tickets web webmaster webshop welcome
  ahoi anfrage anmeldung apotheke beratung bestellung bibliothek buecherei buero empfang galerie gemeinde
  geschaeftsstelle hallo kanzlei kontakt kundendienst kundenservice moin ordination post poststelle praxis redaktion
  reservierung rezeption salon sekretariat servus termin verein verkauf vertrieb verwaltung vorstand werkstatt
  willkommen
  accueil administration agence atelier bibliotheque bienvenue billetterie bonjour boutique client commercial
  communication courrier direction infos librairie mairie mediatheque resa sav secretariat serviceclient
  amministrazione biblioteca ciao commerciale direzione libreria museo posta prenotazioni protocollo segreteria
  servizioclienti
  administracion atencionalcliente atendimento clientes clinica colegio comercial contacto contato correo direccion
  escuela faleconosco geral hola informacion pedidos recepcion reservas restaurante secretaria tienda vendas ventas
  administratie balie bestuur bibliotheek directie klantenservice reserveringen secretariaat verkoop
  boka bokning butik butiken hej kundservice kundtjanst restaurang
  biblioteka biuro bok fundacja gabinet kancelaria muzeum parafia poczta przedszkole przychodnia recepcja redakcja
  rejestracja restauracja rezerwacja rezerwacje serwis sklep szkola zamowienia
  eshop kancelar lekarna obchod objednavky ordinace podatelna prodejna recepce restaurace rezervace servis skola
  foglalas iroda kapcsolat recepcio rendeles titkarsag ugyfelszolgalat vevoszolgalat
  bilgi destek iletisim rezervasyon satis zakaz
`.trim().split(/\s+/));

/** These also show a shared inbox as a part of the name, for example in "info.berlin". */
const ROLE_PARTS = new Set(["admin", "booking", "contact", "info", "kontakt", "office", "praxis", "reservation", "reservations", "service", "support"]);

/** A public list with new domains almost every day. PyPI uses it to refuse sign-ups. */
const DISPOSABLE_LIST =
  "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf";
const DISPOSABLE_LIST_SOURCE = "disposable-email-domains";

const PLATFORM_NAMES = { github: "GitHub", gitlab: "GitLab" } as const;

const USE_SIGNALS: Record<MailDomainUse["kind"], string> = {
  mailbox: "Personal mailbox",
  alias: "Alias that hides the real address",
  disposable: "Disposable address",
  misspelled: "Misspelled domain",
};

export interface EmailLookupData {
  email: string;
  validSyntax: boolean;
  localPart: string | null;
  domain: string | null;
  classification: {
    isRoleAddress: boolean;
    /** A personal mailbox from a webmail service or an internet provider. */
    isFreeWebmail: boolean;
    isDisposable: boolean;
    /** The address stands for a real one that it hides, for example "...@privaterelay.appleid.com". */
    isAlias: boolean;
    isCorporateCandidate: boolean;
    /** What gave away a mailbox, an alias, a disposable address or a misspelled domain. */
    reason: string | null;
  };
  /** The account that a no-reply address of GitHub or GitLab belongs to. */
  account: {
    platform: "github" | "gitlab";
    /** The name that GitHub gives for the ID, otherwise the name in the address. */
    username: string;
    id: number | null;
    displayName: string | null;
    url: string;
    /** Null if this was not checked. */
    exists: boolean | null;
  } | null;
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
  const addresses = readEmailAddresses(rawEmail);
  const address = addresses.length === 1 ? addresses[0] : undefined;
  const normalized = address?.address ?? rawEmail.trim().toLowerCase();
  const warnings: string[] = [];
  const unknowns: string[] = [
    "MX records prove the domain accepts mail, not that this specific mailbox exists or is actively monitored.",
    "Public keyless checks never query breach databases or private inbox providers.",
  ];

  if (!address) {
    const several = addresses.length > 1 && `Found ${addresses.length} email addresses. Look up one at a time.`;
    warnings.push(
      several
        ? `Addresses in the text: ${addresses.slice(0, 10).map((a) => a.address).join(", ")}`
        : `"${rawEmail}" is not a syntactically valid email address.`,
    );
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "email",
      query: rawEmail,
      normalizedQuery: normalized,
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary: several || `Invalid email syntax "${rawEmail}".`,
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
          isAlias: false,
          isCorporateCandidate: false,
          reason: null,
        },
        account: null,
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

  const { localPart, domain } = address;
  const emailSha256 = sha256Hex(normalized);
  const mailbox = localPart.split("+")[0]!;
  const isRoleAddress = ROLE_LOCAL_PARTS.has(mailbox) || mailbox.split(/[._-]/).some((part) => ROLE_PARTS.has(part));
  const known = knownMailDomain(domain);

  if (isRoleAddress) {
    warnings.push(`"${mailbox}" is usually a shared inbox. On a person's own domain it can also be their personal address.`);
  }

  const evidenceIds: string[] = [];

  const [dnsRes, listed, { account, evId: accountEvId }, gravatarJsonRes, gravatarAvatarRes, pgpRes] = await Promise.all([
    queryDns(domain, collector, options),
    known ? null : queryDisposableList(domain, collector, options),
    queryNoReplyAccount(normalized, collector, options),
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

  evidenceIds.push(...[dnsRes.evId, listed?.evId, accountEvId].filter((id) => typeof id === "string"));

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
  const noDns = !dnsRes.evId && dnsRes.unanswered.length === 0;
  if (nullMx) {
    warnings.push(`Domain "${domain}" publishes a null MX record, which says that it accepts no email.`);
  } else if (mxUnknown) {
    warnings.push(`DNS gave no answer for the MX records of "${domain}", so it is unknown whether it accepts email.`);
  } else if (noDns) {
    warnings.push(`Domain "${domain}" has no DNS records, so it can't receive email.`);
  } else if (!hasMx) {
    warnings.push(`Domain "${domain}" has no MX records and may not accept incoming email.`);
  }

  const use = known ?? knownMailServer(mxHosts) ?? (mxUnknown ? null : misspelledMailDomain(domain)) ?? listed?.use ?? null;
  if (use && use.kind !== "mailbox") warnings.push(use.reason);
  const listFailure = collector.failures([DISPOSABLE_LIST_SOURCE])[0];
  if (listFailure && !use) {
    warnings.push(`The list of disposable domains could not be read (${listFailure.error}), so "${domain}" may be one that is missed here.`);
  }
  if (account?.exists === false) {
    const missing = account.id === null ? `named "${account.username}"` : `with the ID ${account.id}`;
    warnings.push(`GitHub shows no account ${missing}. It was deleted${account.id === null ? ", renamed" : ""} or hidden.`);
  } else if (account?.id === null) {
    unknowns.push(`This address has no account ID. The name "${account.username}" may belong to someone else by now.`);
  }
  const confirmedName = account && account.id !== null ? account.displayName : null;
  const accountText = account && `${PLATFORM_NAMES[account.platform]} account ${account.username}${confirmedName ? ` (${confirmedName})` : ""}`;
  const missing = (sources: string[]) => (collector.failures(sources).length > 0 ? "not checked" : "none");

  const gravatarAccounts = (entry?.accounts ?? [])
    .filter((a): a is { shortname: string; url: string } => Boolean(a.shortname && a.url))
    .slice(0, 10);

  const signals: string[] = [
    hasMx
      ? `Domain accepts mail (${dnsRes.data.mailProviderHint ?? mxHosts[0]})`
      : nullMx ? "Domain accepts no mail (null MX)" : mxUnknown ? "MX records not checked" : "No MX records on domain",
  ];
  if (use) signals.push(USE_SIGNALS[use.kind]);
  else if (!noDns) signals.push("Custom/corporate domain");
  if (accountText) signals.push(accountText);
  if (isRoleAddress) signals.push("Role/shared address");
  if (entry) signals.push(`Public Gravatar profile: ${entry.displayName ?? entry.profileUrl}`);
  else if (gravatarAvatarRes) signals.push("Public Gravatar avatar registered");
  if (pgpRes) signals.push("Verified key on keys.openpgp.org");

  const displayName = entry?.displayName ?? confirmedName;
  const candidates: CandidateIdentity[] = [
    {
      id: `email:${normalized}`,
      label: displayName ? `${displayName} <${normalized}>` : normalized,
      kind: "email",
      confidence: (account?.exists && account.id !== null) || (hasMx && (entry || pgpRes)) ? 0.9 : hasMx || account?.exists ? 0.72 : 0.35,
      summary: signals.join(" · "),
      identifiers: {
        email: normalized,
        domain,
        hasMx,
        mailProvider: dnsRes.data.mailProviderHint,
        gravatarFound: Boolean(entry || gravatarAvatarRes),
        openPgpFound: Boolean(pgpRes),
        isDisposable: use?.kind === "disposable",
        isRoleAddress,
        ...(account && { [account.platform]: account.username }),
      },
      signals,
      evidenceIds,
      url: entry?.profileUrl ?? account?.url ?? (pgpRes ? `https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(normalized)}` : undefined),
    },
  ];

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "email",
    query: rawEmail,
    normalizedQuery: normalized,
    retrievedAt: nowIso(),
    mode: "free-public",
    status: hasMx || entry || pgpRes || account?.exists ? "ok" : "partial",
    summary: `${normalized}: ${use ? `${USE_SIGNALS[use.kind].toLowerCase()}, ` : ""}${accountText ? `${accountText}, ` : ""}${hasMx ? `MX active (${dnsRes.data.mailProviderHint ?? mxHosts[0]})` : nullMx ? "domain accepts no mail (null MX)" : mxUnknown ? "MX not checked" : "no MX"}, Gravatar ${entry ? `profile "${entry.displayName ?? "found"}"` : gravatarAvatarRes ? "avatar found" : missing(["gravatar-profile", "gravatar-avatar"])}, OpenPGP ${pgpRes ? "key found" : missing(["openpgp-keyserver"])}.`,
    candidates,
    data: {
      email: normalized,
      validSyntax: true,
      localPart,
      domain,
      classification: {
        isRoleAddress,
        isFreeWebmail: use?.kind === "mailbox",
        isDisposable: use?.kind === "disposable",
        isAlias: use?.kind === "alias",
        isCorporateCandidate: !use && !noDns,
        reason: use?.reason ?? null,
      },
      account,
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

/** Looks for the domain on the public list. The whole list is fetched, so the request does not reveal the domain. */
async function queryDisposableList(
  domain: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{ use: MailDomainUse; evId: string } | null> {
  collector.recordQuery(DISPOSABLE_LIST_SOURCE);
  try {
    const res = await fetchText(DISPOSABLE_LIST, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 3_500, 3_500) });
    const listed = new Set(res.text.split(/\s+/));
    if (!res.ok || !listed.has("mailinator.com")) {
      collector.recordFailure(DISPOSABLE_LIST_SOURCE, res.ok ? "unexpected answer" : `HTTP ${res.status}`);
      return null;
    }
    collector.recordSuccess(DISPOSABLE_LIST_SOURCE);
    const name = parentIn(domain, listed);
    if (!name) return null;
    const reason = `"${name}" is on the public list of disposable email domains.`;
    return { use: { kind: "disposable", reason }, evId: collector.add(receiptFromHttp(DISPOSABLE_LIST_SOURCE, res, "verified", reason)) };
  } catch (err) {
    collector.recordFailure(DISPOSABLE_LIST_SOURCE, errorMessage(err));
    return null;
  }
}

/**
 * The account in "583231+octocat@users.noreply.github.com" or "1-sytses@users.noreply.gitlab.com". GitHub's older
 * addresses have no ID. With one, GitHub also finds an account that has been renamed since.
 */
async function queryNoReplyAccount(
  email: string,
  collector: EvidenceCollector,
  options: LookupOptions,
): Promise<{ account: EmailLookupData["account"]; evId: string | null }> {
  const [, digits, username, platform] =
    /^(?:(\d+)\+)?([^+]+)@users\.noreply\.(github)\.com$/.exec(email) ??
    /^(\d+)-(.+)@users\.noreply\.(gitlab)\.com$/.exec(email) ??
    [];
  if (!username) return { account: null, evId: null };
  const id = digits ? Number(digits) : null;
  const account = { id, username, displayName: null, exists: null };
  if (platform === "gitlab") return { account: { ...account, platform, url: `https://gitlab.com/${username}` }, evId: null };

  const source = "github-account";
  const named = { ...account, platform: "github" as const, url: `https://github.com/${username}` };
  collector.recordQuery(source);
  try {
    const res = await fetchJson<{ login?: string; name?: string | null; html_url?: string }>(
      `https://api.github.com/${id === null ? `users/${encodeURIComponent(username)}` : `user/${id}`}`,
      { ...options, headers: { Accept: "application/vnd.github+json" } },
    );
    if (res.status !== 404 && (!res.ok || !res.data?.login)) {
      collector.recordFailure(source, `HTTP ${res.status}`);
      return { account: named, evId: null };
    }
    collector.recordSuccess(source);
    if (!res.data?.login) return { account: { ...named, exists: false }, evId: null };
    const { login, name, html_url } = res.data;
    return {
      account: { ...named, username: login, displayName: name ?? null, url: html_url ?? `https://github.com/${login}`, exists: true },
      evId: collector.add(receiptFromHttp(source, res, "official", `GitHub account ${login}${id === null ? "" : ` has the ID ${id}`}`)),
    };
  } catch (err) {
    collector.recordFailure(source, errorMessage(err));
    return { account: named, evId: null };
  }
}
