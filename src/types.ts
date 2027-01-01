export const PACKAGE_VERSION = "0.2.1";
export const SCHEMA_VERSION = "1.0.0" as const;
export const DEFAULT_USER_AGENT = `DeepSearch-OpenLookup/${PACKAGE_VERSION} (https://github.com/deepsearchapp/open-lookup; support@deepsearch.app)`;
export const DEEPSEARCH_MCP_ENDPOINT = "https://deepsearch.app/api/mcp";
export const DEEPSEARCH_API_BASE_URL = "https://deepsearch.app";
export const DEEPSEARCH_SANDBOX_KEY = "dsk_test_deepsearch";

export type LookupKind =
  | "company"
  | "handle"
  | "domain"
  | "email"
  | "vin"
  | "phone"
  | "address"
  | "photo";

export type EvidenceConfidence = "official" | "verified" | "inferred" | "unverified";

export interface EvidenceReceipt {
  id: string;
  source: string;
  url: string;
  fetchedAt: string;
  method: "http-get" | "http-head" | "http-post" | "dns" | "tls" | "local";
  status?: number;
  sha256?: string;
  confidence: EvidenceConfidence;
  excerpt?: string;
}

export interface CandidateIdentity {
  id: string;
  label: string;
  kind: "company" | "profile" | "place" | "vehicle" | "domain" | "email" | "phone" | "photo";
  confidence: number;
  summary: string;
  identifiers: Record<string, string | number | boolean | null>;
  signals: string[];
  evidenceIds: string[];
  url?: string;
}

export interface EscalationHint {
  available: boolean;
  configured: boolean;
  reason: string;
  command: string;
  mcpEndpoint: string;
  docsUrl: string;
}

export interface LookupSourceFailure {
  source: string;
  error: string;
}

export interface LookupResult<TData = Record<string, unknown>> {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: LookupKind;
  query: string;
  normalizedQuery: string;
  retrievedAt: string;
  mode: "free-public" | "deepsearch";
  status: "ok" | "partial" | "not_found" | "error";
  summary: string;
  candidates: CandidateIdentity[];
  data: TData;
  warnings: string[];
  unknowns: string[];
  evidence: EvidenceReceipt[];
  escalation?: EscalationHint;
  deepsearch?: {
    operation: string;
    query: string;
    sandbox: boolean;
    requestId: string | null;
    result: unknown;
  };
  meta: {
    durationMs: number;
    sourcesQueried: string[];
    sourcesSucceeded: string[];
    sourcesFailed: LookupSourceFailure[];
  };
}

export interface LookupOptions {
  /** Per-request timeout in milliseconds (default: 10000, and 30000 for NHTSA's long complaint lists). */
  timeoutMs?: number;
  /** Custom fetch implementation (useful for tests or proxies). */
  fetch?: typeof globalThis.fetch;
  /** Cap the number of evidence receipts attached to the result. */
  maxEvidence?: number;
  /** Include trimmed raw payloads where supported. */
  raw?: boolean;
  /** Custom User-Agent header for polite public API requests. */
  userAgent?: string;
  /** AbortSignal for cancellation. */
  signal?: AbortSignal;
}

export interface CompanyLookupOptions extends LookupOptions {
  /** Optional known website domain to check alongside registries. */
  domain?: string;
  /** Maximum candidates returned per registry (default: 5). */
  limit?: number;
}

export type HandlePlatform =
  | "github"
  | "hackernews"
  | "bluesky"
  | "reddit"
  | "npm"
  | "pypi"
  | "huggingface"
  | "orcid"
  | "keybase";

export interface HandleLookupOptions extends LookupOptions {
  /** Subset of platforms to query. Defaults to all keyless platforms. */
  platforms?: HandlePlatform[];
}

export interface PhoneLookupOptions extends LookupOptions {
  /** Default ISO 3166-1 alpha-2 country code when no +country prefix is given (e.g. "US"). */
  defaultCountry?: string;
}

export interface AddressLookupOptions extends LookupOptions {
  /** Include nearby OpenStreetMap Overpass context (default: true). */
  includeNearby?: boolean;
  /** Radius in meters for nearby OSM context (default: 400). */
  radiusMeters?: number;
}

export interface PhotoLookupOptions extends LookupOptions {
  /** Allow fetching remote http(s) image URLs (default: true). Local paths are always read locally. */
  allowRemote?: boolean;
  /** Maximum bytes to download for remote images (default: 50 MiB). A larger image gives an error. */
  maxBytes?: number;
}
