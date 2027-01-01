/** @ts-ignore This package ships without the SDK, so its types are only there if the caller's project has them. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { attachDeepSearchEscalation, escalateToDeepSearch } from "../deepsearch/client.js";
import { lookupAddress } from "../lookups/address.js";
import { lookupAuto } from "../lookups/auto.js";
import { lookupCompany } from "../lookups/company.js";
import { lookupDomain } from "../lookups/domain.js";
import { lookupEmail } from "../lookups/email.js";
import { ALL_HANDLE_PLATFORMS, lookupHandle } from "../lookups/handle.js";
import { lookupPhone } from "../lookups/phone.js";
import { lookupPhoto } from "../lookups/photo.js";
import { lookupVin } from "../lookups/vin.js";
import { PACKAGE_VERSION, type LookupResult } from "../types.js";

function toToolResponse(result: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}

export function createOpenLookupMcpServer(): McpServer {
  const server = new McpServer({
    name: "open-lookup",
    version: PACKAGE_VERSION,
  });

  const readOnlyNetworkAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  } as const;

  const readOnlyLocalAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

  server.registerTool(
    "lookup_company",
    {
      title: "Lookup Company (Zero-Key Registries)",
      description:
        "Look up a company across official keyless public registries (SEC EDGAR, GLEIF LEI, GitHub Organizations, optional Domain RDAP/DNS). Keeps distinct legal entities and jurisdictions separate and attaches verifiable evidence receipts.",
      inputSchema: {
        query: z.string().min(1).describe("Company name, stock ticker, or legal entity name."),
        domain: z.string().optional().describe("Website domain of the company. Marks the record with the name that the website's certificate or registration gives its owner."),
        limit: z.number().int().min(1).max(20).optional().describe("Max candidates per registry (default 5)."),
        deep: z.boolean().optional().describe("Optionally also run DeepSearch entity search if DEEPSEARCH_API_KEY is configured. Counts toward the paid DeepSearch usage of that account, so ask the user first."),
        sandbox: z.boolean().optional().describe("When deep=true, use DeepSearch's unmetered public sandbox fixtures."),
      },
      annotations: readOnlyNetworkAnnotations,
    },
    async ({ query, domain, limit, deep, sandbox }) => {
      let res: LookupResult<unknown> = await lookupCompany(query, { domain, limit });
      if (deep) res = await attachDeepSearchEscalation(res, { sandbox });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    "lookup_handle",
    {
      title: "Lookup Username / Handle (Zero-Key Public APIs)",
      description:
        "Check a public handle/username across keyless JSON APIs (GitHub, Hacker News, Bluesky, Reddit, npm, PyPI, Hugging Face, ORCID, Keybase). Treats every platform match as a distinct candidate. Shows which profiles link to each other or are proven with a Keybase signature, and warns when an owner names a different account, without falsely merging identities.",
      inputSchema: {
        handle: z.string().min(1).describe("Username or handle (with or without leading @), or a link to a profile, repository or post."),
        platforms: z
          .array(z.enum(ALL_HANDLE_PLATFORMS as unknown as [string, ...string[]]))
          .optional()
          .describe("Optional subset of platforms to query."),
        deep: z.boolean().optional().describe("Optionally also run DeepSearch username search if DEEPSEARCH_API_KEY is configured. Counts toward the paid DeepSearch usage of that account, so ask the user first."),
        sandbox: z.boolean().optional().describe("When deep=true, use DeepSearch's unmetered public sandbox fixtures."),
      },
      annotations: readOnlyNetworkAnnotations,
    },
    async ({ handle, platforms, deep, sandbox }) => {
      let res: LookupResult<unknown> = await lookupHandle(handle, {
        platforms: platforms as typeof ALL_HANDLE_PLATFORMS[number][] | undefined,
      });
      if (deep) res = await attachDeepSearchEscalation(res, { sandbox });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    "lookup_domain",
    {
      title: "Lookup Domain (RDAP + DNS + CT Logs + Web Signals)",
      description:
        "Inspect a domain via RDAP registration records, DNS (A/AAAA/MX/NS/TXT/SPF/DMARC/CAA), the organization in the website's certificate, crt.sh Certificate Transparency logs, robots.txt/llms.txt/security.txt, and page metadata. Returns sourced evidence receipts.",
      inputSchema: {
        domain: z.string().min(1).describe("Domain name or URL (e.g. stripe.com or https://deepsearch.app)."),
      },
      annotations: readOnlyNetworkAnnotations,
    },
    async ({ domain }) => toToolResponse(await lookupDomain(domain)),
  );

  server.registerTool(
    "lookup_email",
    {
      title: "Lookup Email (DNS + Gravatar + OpenPGP)",
      description:
        "Check email syntax, role/webmail/alias/disposable classification, domain MX/SPF/DMARC posture, public Gravatar profile/avatar (via SHA-256), public OpenPGP keys on keys.openpgp.org, and the GitHub account of a no-reply address. Never queries breach databases.",
      inputSchema: {
        email: z.string().min(3).describe("Email address to inspect."),
        deep: z.boolean().optional().describe("Optionally also run DeepSearch email search if DEEPSEARCH_API_KEY is configured. Counts toward the paid DeepSearch usage of that account, so ask the user first."),
        sandbox: z.boolean().optional().describe("When deep=true, use DeepSearch's unmetered public sandbox fixtures."),
      },
      annotations: readOnlyNetworkAnnotations,
    },
    async ({ email, deep, sandbox }) => {
      let res: LookupResult<unknown> = await lookupEmail(email);
      if (deep) res = await attachDeepSearchEscalation(res, { sandbox });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    "lookup_vin",
    {
      title: "Lookup Vehicle VIN (ISO 3779 + NHTSA vPIC/Recalls/Complaints)",
      description:
        "Validate a 17-character VIN locally with ISO 3779 check-digit math, decode vehicle specs via official NHTSA vPIC, and fetch NHTSA consumer complaints and every safety recall, including the advice 'Do not drive' and 'Park outside'. Explicitly notes what public NHTSA records cannot prove.",
      inputSchema: {
        vin: z.string().min(11).describe("17-character Vehicle Identification Number (VIN)."),
        deep: z.boolean().optional().describe("Optionally also run DeepSearch VIN lookup if DEEPSEARCH_API_KEY is configured. Counts toward the paid DeepSearch usage of that account, so ask the user first."),
        sandbox: z.boolean().optional().describe("When deep=true, use DeepSearch's unmetered public sandbox fixtures."),
      },
      annotations: readOnlyNetworkAnnotations,
    },
    async ({ vin, deep, sandbox }) => {
      let res: LookupResult<unknown> = await lookupVin(vin);
      if (deep) res = await attachDeepSearchEscalation(res, { sandbox });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    "lookup_phone",
    {
      title: "Lookup Phone Number (100% Local ITU/NANPA Metadata)",
      description:
        "Parse, validate, and classify a phone number, or every number in a text, completely offline using libphonenumber-js/max (E.164, extension, country, line type, toll-free/VoIP/premium flags, numbers that regulators keep for fiction). Makes zero network calls.",
      inputSchema: {
        phone: z.string().min(1).describe("Phone number in E.164 or national format, or a text with several numbers."),
        defaultCountry: z.string().length(2).optional().describe("Optional ISO 3166-1 alpha-2 country code (e.g. US, GB, DE)."),
        deep: z.boolean().optional().describe("Optionally also run DeepSearch phone search if DEEPSEARCH_API_KEY is configured. Counts toward the paid DeepSearch usage of that account, so ask the user first."),
        sandbox: z.boolean().optional().describe("When deep=true, use DeepSearch's unmetered public sandbox fixtures."),
      },
      annotations: readOnlyLocalAnnotations,
    },
    async ({ phone, defaultCountry, deep, sandbox }) => {
      let res: LookupResult<unknown> = await lookupPhone(phone, { defaultCountry });
      if (deep) res = await attachDeepSearchEscalation(res, { sandbox });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    "lookup_address",
    {
      title: "Lookup Address / Place (Place-Only Context)",
      description:
        "Build a place & geography profile using OpenStreetMap Nominatim, US Census Geocoder, elevation (USGS in the US, Open-Meteo elsewhere), and nearby OSM Overpass features. Strictly place-only: never searches or returns resident names.",
      inputSchema: {
        address: z.string().min(2).describe("Street address, city, or landmark."),
        includeNearby: z.boolean().optional().describe("Query nearby OSM amenities/transit (default true)."),
        radiusMeters: z.number().int().min(50).max(2000).optional().describe("Radius in meters for nearby OSM context (default 400)."),
        deep: z.boolean().optional().describe("Optionally also run DeepSearch place report if DEEPSEARCH_API_KEY is configured. Counts toward the paid DeepSearch usage of that account, so ask the user first."),
        sandbox: z.boolean().optional().describe("When deep=true, use DeepSearch's unmetered public sandbox fixtures."),
      },
      annotations: readOnlyNetworkAnnotations,
    },
    async ({ address, includeNearby, radiusMeters, deep, sandbox }) => {
      let res: LookupResult<unknown> = await lookupAddress(address, { includeNearby, radiusMeters });
      if (deep) res = await attachDeepSearchEscalation(res, { sandbox });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    "lookup_photo",
    {
      title: "Inspect Photo Provenance (Local EXIF/XMP/PNG/C2PA)",
      description:
        "Inspect a local image file (never uploaded anywhere) or a public image URL for SHA-256 hash, format, dimensions, EXIF/IPTC/XMP/GPS metadata, AI-generation labels, and what its C2PA Content Credentials say (read, not verified).",
      inputSchema: {
        target: z.string().min(1).describe("Local file path or public http(s) image URL."),
        allowRemote: z.boolean().optional().describe("Allow fetching remote http(s) URLs (default true)."),
        deep: z.boolean().optional().describe("For remote public URLs only, optionally run DeepSearch reverse image search if DEEPSEARCH_API_KEY is configured. Counts toward the paid DeepSearch usage of that account, so ask the user first."),
        sandbox: z.boolean().optional().describe("When deep=true, use DeepSearch's unmetered public sandbox fixtures."),
      },
      annotations: readOnlyLocalAnnotations,
    },
    async ({ target, allowRemote, deep, sandbox }) => {
      let res: LookupResult<unknown> = await lookupPhoto(target, { allowRemote });
      if (deep) res = await attachDeepSearchEscalation(res, { sandbox });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    "lookup_auto",
    {
      title: "Auto-Detect & Lookup Entity",
      description:
        "Automatically detect whether an input is a local photo, image URL, email, @handle or account link, VIN, phone number, domain, street address, or company name, then run the matching keyless public lookup with evidence receipts.",
      inputSchema: {
        input: z.string().min(1).describe("Any entity string or local image path to classify and look up."),
        defaultCountry: z.string().length(2).optional().describe("Optional ISO country code if input is a local phone number."),
      },
      annotations: readOnlyNetworkAnnotations,
    },
    async ({ input, defaultCountry }) => toToolResponse(await lookupAuto(input, { defaultCountry })),
  );

  server.registerTool(
    "deepsearch_escalate",
    {
      title: "Escalate Lookup to DeepSearch API (Optional)",
      description:
        "Explicitly escalate a lookup to DeepSearch's hosted public-source API (https://deepsearch.app/api/v1) when keyless public registries are insufficient. Uses DEEPSEARCH_API_KEY from environment, which counts toward the paid usage of that account, so ask the user first. With sandbox=true it returns unmetered sandbox fixtures. Do not use for employment, housing, credit, or insurance decisions.",
      inputSchema: {
        kind: z
          .enum(["company", "handle", "domain", "email", "vin", "phone", "address", "photo"])
          .describe("Lookup kind to escalate."),
        query: z.string().min(1).describe("Entity identifier or public image URL."),
        sandbox: z.boolean().optional().describe("Use DeepSearch public sandbox fixtures without an account."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ kind, query, sandbox }) => {
      const response = await escalateToDeepSearch(kind, query, { sandbox });
      return toToolResponse(response);
    },
  );

  return server;
}

export async function runMcpStdioServer(): Promise<void> {
  const server = createOpenLookupMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
