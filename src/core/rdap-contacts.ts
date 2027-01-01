/** A contact in a registry's answer: a vCard or, from some registries, a JSContact card. */
export interface RdapEntity {
  roles?: string[];
  handle?: string;
  vcardArray?: [string, Array<[string, Record<string, unknown>, string, unknown]>];
  jscontact_card?: { kind?: string; name?: { full?: string }; organizations?: Record<string, { name?: string }> };
  publicIds?: Array<{ type?: string; identifier?: string | number }>;
  remarks?: Array<{ type?: string; description?: string[] }>;
  legalRepresentative?: string;
}

const text = (value: unknown) =>
  (typeof value === "string" && value.replaceAll("&amp;", "&").replace(/\s+/g, " ").trim()) || null;

/** A field of the vCard, such as "fn" for the name. */
function cardField({ vcardArray }: RdapEntity, key: string): string | null {
  const card = Array.isArray(vcardArray?.[1]) ? vcardArray[1] : [];
  return text([card.find((item) => item?.[0] === key)?.[3]].flat()[0]);
}

/** Registries put the name of a registrar in different fields, and some only give its number. */
export function registrarName(entity: RdapEntity): string | null {
  const [id] = entity.publicIds ?? [];
  return (
    cardField(entity, "fn") ??
    cardField(entity, "org") ??
    text(entity.jscontact_card?.name?.full) ??
    (id?.identifier ? `${id.type} ${id.identifier}` : null)
  );
}

/** What stands in place of a name that isn't published, and services that register domains under their own name. */
const HIDDEN =
  /redact|privacy|whois|withheld|\bmask(?:ed|ing)\b|\bproxy\b|undisclosed|not (?:disclosed|available|applicable)|registration private|private registration|private by design|domain (?:admin|manager|protection|trustee)|id(?:entity)? (?:protect|shield)|data protected|anonymi[sz]e|njalla|dnstination|corporate domains|temporarily set|^(?:n\/?a|none|\W+)$/i;

/** Legal forms that no surname looks like, unlike "SA" or "Co". */
const LEGAL_FORM = /[\s,.](?:inc|incorporated|llc|corp|corporation|ltd|limited|ltda|company|plc|llp|gmbh|oyj?|aktiengesellschaft|aktiebolag)\.?$/i;

/** The organization that registered a domain. Null if nobody is named, the name is hidden, or it is a person's. */
export function registrantName(entities: RdapEntity[] | undefined): string | null {
  const entity = entities?.find(({ roles }) => roles?.includes("registrant"));
  if (!entity) return null;
  const card = entity.jscontact_card;
  const name = cardField(entity, "fn") ?? text(card?.name?.full);
  // registro.br calls people organizations too. They represent themselves and have no company number.
  const isPerson = Boolean(entity.legalRepresentative) && entity.legalRepresentative === name && !entity.handle;
  const isOrganization =
    [cardField(entity, "kind"), card?.kind].includes("org") ||
    entity.remarks?.some(({ type, description }) => type === "contact type" && description?.includes("ORGANIZATION"));
  const organization =
    cardField(entity, "org") ??
    text(Object.values(card?.organizations ?? {})[0]?.name) ??
    (!isPerson && name && (isOrganization || LEGAL_FORM.test(name)) ? name : null);
  return organization && !HIDDEN.test(organization) ? organization : null;
}
