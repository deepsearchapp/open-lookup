export {
  PACKAGE_VERSION,
  SCHEMA_VERSION,
  DEFAULT_USER_AGENT,
  DEEPSEARCH_MCP_ENDPOINT,
  DEEPSEARCH_API_BASE_URL,
  DEEPSEARCH_SANDBOX_KEY,
  type LookupKind,
  type EvidenceConfidence,
  type EvidenceReceipt,
  type CandidateIdentity,
  type EscalationHint,
  type LookupSourceFailure,
  type LookupResult,
  type LookupOptions,
  type CompanyLookupOptions,
  type HandlePlatform,
  type HandleLookupOptions,
  type PhoneLookupOptions,
  type AddressLookupOptions,
  type PhotoLookupOptions,
} from "./types.js";

export { detectLookupKind, type DetectionResult } from "./core/detect.js";
export { EvidenceCollector, buildEscalationHint } from "./core/evidence.js";
export { formatLookupResult, formatMarkdown, type OutputFormat } from "./core/format.js";
export { getSchemaDocument, LOOKUP_RESULT_JSON_SCHEMA, COMMAND_INPUT_SCHEMAS } from "./core/schemas.js";

export { lookupPhone, type PhoneLookupData } from "./lookups/phone.js";
export { lookupVin, validateVin, type VinLookupData, type VinValidation } from "./lookups/vin.js";
export {
  lookupPhoto,
  detectImageFormat,
  parseImageDimensions,
  extractPngTextChunks,
  detectC2paMarkers,
  type PhotoLookupData,
} from "./lookups/photo.js";
export { normalizeDomain } from "./core/domain-name.js";
export { lookupDomain, inferMailProvider, type DomainLookupData } from "./lookups/domain.js";
export { lookupEmail, type EmailLookupData } from "./lookups/email.js";
export {
  lookupHandle,
  ALL_HANDLE_PLATFORMS,
  type HandleLookupData,
  type PlatformProfileHit,
  type CrossLinkHint,
} from "./lookups/handle.js";
export {
  lookupCompany,
  type CompanyLookupData,
  type GleifEntityRecord,
  type SecCompanyRecord,
  type GitHubOrgRecord,
} from "./lookups/company.js";
export {
  lookupAddress,
  type AddressLookupData,
  type AddressPlaceCandidate,
} from "./lookups/address.js";
export { lookupAuto, type AutoLookupResult } from "./lookups/auto.js";

export {
  escalateToDeepSearch,
  attachDeepSearchEscalation,
  type DeepSearchEscalationOptions,
  type DeepSearchEscalationResponse,
} from "./deepsearch/client.js";

export { createOpenLookupMcpServer, runMcpStdioServer } from "./mcp/server.js";
