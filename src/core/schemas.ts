import { SCHEMA_VERSION, type LookupKind } from "../types.js";

export const LOOKUP_RESULT_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "OpenLookupResult",
  description: "Canonical sourced lookup envelope returned by open-lookup CLI, library, and MCP tools.",
  type: "object",
  required: [
    "schemaVersion",
    "kind",
    "query",
    "normalizedQuery",
    "retrievedAt",
    "mode",
    "status",
    "summary",
    "candidates",
    "data",
    "warnings",
    "unknowns",
    "evidence",
    "meta",
  ],
  properties: {
    schemaVersion: { const: SCHEMA_VERSION },
    kind: {
      type: "string",
      enum: ["company", "handle", "domain", "email", "vin", "phone", "address", "photo"],
    },
    query: { type: "string" },
    normalizedQuery: { type: "string" },
    retrievedAt: { type: "string", format: "date-time" },
    mode: { type: "string", enum: ["free-public", "deepsearch"] },
    status: { type: "string", enum: ["ok", "partial", "not_found", "error"] },
    summary: { type: "string" },
    candidates: {
      type: "array",
      description: "Distinct candidate entities; open-lookup never silently merges two identities.",
      items: {
        type: "object",
        required: ["id", "label", "kind", "confidence", "summary", "identifiers", "signals", "evidenceIds"],
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          kind: { type: "string" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          summary: { type: "string" },
          identifiers: { type: "object" },
          signals: { type: "array", items: { type: "string" } },
          evidenceIds: { type: "array", items: { type: "string" } },
          url: { type: "string" },
        },
      },
    },
    data: { type: "object" },
    warnings: { type: "array", items: { type: "string" } },
    unknowns: {
      type: "array",
      description: "Explicit statement of what public sources cannot prove or did not contain.",
      items: { type: "string" },
    },
    evidence: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "source", "url", "fetchedAt", "method", "confidence"],
        properties: {
          id: { type: "string" },
          source: { type: "string" },
          url: { type: "string" },
          fetchedAt: { type: "string", format: "date-time" },
          method: { type: "string", enum: ["http-get", "http-head", "http-post", "dns", "tls", "local"] },
          status: { type: "integer" },
          sha256: { type: "string" },
          confidence: { type: "string", enum: ["official", "verified", "inferred", "unverified"] },
          excerpt: { type: "string" },
        },
      },
    },
    deepsearch: {
      type: "object",
      description: "DeepSearch's answer, if --deep or deep asked for it. The summary, candidates and data describe only the free sources.",
      required: ["operation", "query", "sandbox", "requestId", "result"],
      properties: {
        operation: { type: "string" },
        query: { type: "string", description: "What DeepSearch was asked about." },
        sandbox: { type: "boolean", description: "True if the answer is a fixture and says nothing about the query." },
        requestId: { type: ["string", "null"] },
        result: { description: "The answer as the DeepSearch API sent it." },
      },
    },
    meta: {
      type: "object",
      required: ["durationMs", "sourcesQueried", "sourcesSucceeded", "sourcesFailed"],
      properties: {
        durationMs: { type: "integer", minimum: 0 },
        sourcesQueried: { type: "array", items: { type: "string" } },
        sourcesSucceeded: { type: "array", items: { type: "string" } },
        sourcesFailed: {
          type: "array",
          items: {
            type: "object",
            required: ["source", "error"],
            properties: {
              source: { type: "string" },
              error: { type: "string" },
            },
          },
        },
      },
    },
  },
} as const;

export const COMMAND_INPUT_SCHEMAS: Record<LookupKind | "auto", Record<string, unknown>> = {
  company: {
    command: "open-lookup company <name>",
    sources: ["SEC EDGAR (company_tickers + submissions)", "GLEIF LEI API", "GitHub Organizations API", "Optional Domain RDAP/DNS"],
    input: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Company name, ticker, or legal entity name" },
        domain: { type: "string", description: "Website domain of the company. Marks the record with the name in the website's certificate or registration" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
      },
    },
  },
  handle: {
    command: "open-lookup handle <username>",
    sources: ["GitHub", "Hacker News", "Bluesky", "Reddit", "npm", "PyPI", "Hugging Face", "ORCID", "Keybase"],
    input: {
      type: "object",
      required: ["handle"],
      properties: {
        handle: { type: "string", description: "Username/handle (with or without leading @), or a link to a profile, repository or post" },
        platforms: {
          type: "array",
          items: {
            type: "string",
            enum: ["github", "hackernews", "bluesky", "reddit", "npm", "pypi", "huggingface", "orcid", "keybase"],
          },
        },
      },
    },
  },
  domain: {
    command: "open-lookup domain <domain>",
    sources: ["RDAP (the domain's registry and registrar)", "DNS (A/AAAA/MX/NS/TXT/SPF/DMARC/CAA)", "Website certificate (TLS)", "crt.sh CT Logs", "robots.txt / llms.txt / security.txt", "HTML metadata"],
    input: {
      type: "object",
      required: ["domain"],
      properties: {
        domain: { type: "string", description: "Domain name or full URL" },
      },
    },
  },
  email: {
    command: "open-lookup email <address>",
    sources: ["Local syntax, role, webmail and alias checks", "Public list of disposable domains (disposable-email-domains)", "Domain MX/SPF/DMARC DNS", "Gravatar SHA-256 profile/avatar", "keys.openpgp.org", "GitHub (only for its no-reply addresses)"],
    input: {
      type: "object",
      required: ["email"],
      properties: {
        email: { type: "string", format: "email" },
      },
    },
  },
  vin: {
    command: "open-lookup vin <17-char-vin>",
    sources: ["Local ISO 3779 check-digit validation", "NHTSA vPIC DecodeVinValuesExtended", "NHTSA model names for the make and year", "NHTSA Recalls API", "NHTSA Complaints API", "NHTSA's Do Not Drive list for Takata air bags (comes with open-lookup)"],
    input: {
      type: "object",
      required: ["vin"],
      properties: {
        vin: { type: "string", minLength: 17, maxLength: 17 },
      },
    },
  },
  phone: {
    command: "open-lookup phone <number> [--country US]",
    sources: ["Local libphonenumber-js ITU/NANPA metadata (zero network requests)"],
    input: {
      type: "object",
      required: ["phone"],
      properties: {
        phone: { type: "string", description: "Phone number, or a text with several numbers" },
        defaultCountry: { type: "string", description: "Optional ISO 3166-1 alpha-2 country code (e.g. US, GB, DE)" },
      },
    },
  },
  address: {
    command: "open-lookup address <street-or-place>",
    sources: ["OpenStreetMap Nominatim", "US Census Geocoder (for US places)", "Elevation: USGS through OpenTopoData (US places), Open-Meteo elsewhere", "OpenStreetMap Overpass (nearby land-use/amenities)"],
    input: {
      type: "object",
      required: ["address"],
      properties: {
        address: { type: "string", description: "Street address or place query (place/property facts only; never resident names)" },
        includeNearby: { type: "boolean", default: true },
        radiusMeters: { type: "integer", minimum: 50, maximum: 2000, default: 400 },
      },
    },
  },
  photo: {
    command: "open-lookup photo <local-file-or-url>",
    sources: ["Local SHA-256 + format/dimension parser", "Local EXIF/IPTC/XMP/GPS (exifr)", "Local AI generation labels (XMP, Exif, PNG text)", "Local C2PA Content Credentials reader (not verified)"],
    input: {
      type: "object",
      required: ["target"],
      properties: {
        target: { type: "string", description: "Local image file path (never uploaded) or public http(s) image URL" },
        allowRemote: { type: "boolean", default: true },
      },
    },
  },
  auto: {
    command: "open-lookup auto <input>",
    sources: ["Detects input kind (photo, email, @handle, VIN, phone, domain, address, company) and runs the matching lookup"],
    input: {
      type: "object",
      required: ["input"],
      properties: {
        input: { type: "string" },
      },
    },
  },
};

export function getSchemaDocument(kind?: string): Record<string, unknown> {
  if (kind && kind in COMMAND_INPUT_SCHEMAS) {
    return {
      schemaVersion: SCHEMA_VERSION,
      command: COMMAND_INPUT_SCHEMAS[kind as LookupKind | "auto"],
      outputEnvelope: LOOKUP_RESULT_JSON_SCHEMA,
    };
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    commands: COMMAND_INPUT_SCHEMAS,
    outputEnvelope: LOOKUP_RESULT_JSON_SCHEMA,
  };
}
