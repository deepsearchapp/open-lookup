import { EvidenceCollector } from "./core/evidence.js";
import type { OutputFormat } from "./core/format.js";
import { BlockedError, errorMessage, fetchText } from "./core/http.js";
import { usesProxy } from "./core/proxy.js";
import { SEC_USER_AGENT } from "./lookups/company.js";
import { queryDns } from "./lookups/domain.js";
import { DEEPSEARCH_MCP_ENDPOINT, PACKAGE_VERSION, type LookupOptions } from "./types.js";

/** The sites of each lookup, with a small request of the kind that it makes there. The README lists the same sites. */
const SITES: Array<[lookups: string, source: string, url: string]> = [
  ["company", "sec-edgar", "https://www.sec.gov/files/company_tickers.json"],
  ["company", "sec-edgar", "https://data.sec.gov/submissions/CIK0000320193.json"],
  ["company", "gleif-lei", "https://api.gleif.org/api/v1/lei-records?page[size]=1"],
  ["company, handle, email", "github-api", "https://api.github.com/users/github"],
  ["handle", "handle-hackernews", "https://hacker-news.firebaseio.com/v0/user/pg/karma.json"],
  ["handle", "handle-bluesky", "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=bsky.app"],
  ["handle", "handle-reddit", "https://www.reddit.com/user/reddit/about.json"],
  ["handle", "handle-npm", "https://registry.npmjs.org/-/v1/search?text=maintainer:npm&size=1"],
  ["handle", "handle-pypi", "https://pypi.org/pypi/pip/json"],
  ["handle", "handle-huggingface", "https://huggingface.co/api/organizations/huggingface/overview"],
  ["handle", "handle-orcid", "https://pub.orcid.org/v3.0/0000-0002-1825-0097/person"],
  ["handle", "handle-keybase", "https://keybase.io/_/api/1.0/user/lookup.json?usernames=chris&fields=basics"],
  ["domain", "rdap", "https://data.iana.org/rdap/dns.json"],
  ["domain", "rdap", "https://rdap.verisign.com/com/v1/domain/example.com"],
  ["domain", "crt-sh", "https://crt.sh/"],
  ["email", "disposable-email-domains", "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf"],
  ["email", "gravatar-avatar", "https://gravatar.com/avatar/?s=1"],
  ["email", "openpgp-keyserver", "https://keys.openpgp.org/"],
  ["vin", "nhtsa-vpic", "https://vpic.nhtsa.dot.gov/api/vehicles/GetWMIsForManufacturer/honda?format=json"],
  ["vin", "nhtsa-recalls", "https://api.nhtsa.gov/recalls/recallsByVehicle?make=honda&model=accord&modelYear=2003"],
  ["address", "osm-nominatim", "https://nominatim.openstreetmap.org/status.php?format=json"],
  ["address", "osm-overpass", "https://overpass-api.de/api/status"],
  ["address", "us-census-geocoder", "https://geocoding.geo.census.gov/geocoder/benchmarks"],
  ["address", "opentopodata-ned", "https://api.opentopodata.org/health"],
  ["address", "open-meteo-elevation", "https://api.open-meteo.com/v1/elevation?latitude=52.52&longitude=13.41"],
];

interface SourceCheck {
  source: string;
  site: string;
  lookups: string[];
  ok: boolean;
  /** The HTTP status, or null if the site couldn't be reached or is no website. */
  status: number | null;
  latencyMs: number;
  /** Why the site couldn't be reached. */
  error?: string;
  blockedByProxy?: boolean;
}

async function checkSite([lookups, source, url]: (typeof SITES)[number], options: LookupOptions): Promise<SourceCheck> {
  const check = { source, site: new URL(url).host, lookups: lookups.split(", ") };
  const userAgent = source === "sec-edgar" ? SEC_USER_AGENT : undefined;
  const started = Date.now();
  try {
    const { ok, status } = await fetchText(url, { ...options, userAgent, maxBytes: 16_384 });
    return { ...check, ok, status, latencyMs: Date.now() - started };
  } catch (err) {
    const latencyMs = Date.now() - started;
    return { ...check, ok: false, status: null, latencyMs, error: errorMessage(err), blockedByProxy: err instanceof BlockedError };
  }
}

async function checkDns(options: LookupOptions): Promise<SourceCheck> {
  const collector = new EvidenceCollector();
  const started = Date.now();
  await queryDns("example.com", collector, options);
  const error = collector.failures(["dns"])[0]?.error;
  return { source: "dns", site: "DNS", lookups: ["domain", "email"], ok: !error, status: null, latencyMs: Date.now() - started, error };
}

/** Asks every site that the lookups use, to show which of them this computer can reach. */
export async function diagnose({ timeoutMs = 6_000, ...rest }: LookupOptions = {}) {
  const options = { ...rest, timeoutMs };
  const dns = usesProxy()
    ? checkSite(["domain, email", "dns", "https://dns.google/resolve?name=example.com&type=MX"], options)
    : checkDns(options);
  return {
    version: PACKAGE_VERSION,
    node: process.version,
    usesProxy: usesProxy(),
    deepsearchApiKeyConfigured: Boolean(process.env.DEEPSEARCH_API_KEY?.trim()),
    deepsearchMcpEndpoint: DEEPSEARCH_MCP_ENDPOINT,
    localModules: ["phone (libphonenumber-js/max)", "photo (exifr + PNG + C2PA)", "vin (ISO 3779)"],
    publicSources: await Promise.all([...SITES.map((site) => checkSite(site, options)), dns]),
  };
}

export function formatDiagnosis(report: Awaited<ReturnType<typeof diagnose>>, format: OutputFormat): string {
  if (format !== "markdown") return `${JSON.stringify(report, null, format === "json" ? 2 : undefined)}\n`;
  const blocked = report.publicSources.filter((check) => check.blockedByProxy).map((check) => check.site);
  return [
    `# open-lookup doctor (v${report.version})`,
    "",
    `- Node.js: \`${report.node}\``,
    `- Proxy: ${report.usesProxy ? "used" : "not used"}`,
    `- Local modules: ${report.localModules.join(", ")}`,
    `- DeepSearch escalation key: \`${report.deepsearchApiKeyConfigured ? "configured" : "not set (optional — zero-key lookups work without it)"}\``,
    "",
    "## Public Registry Reachability",
    "",
    ...report.publicSources.map(({ site, lookups, ok, status, error, blockedByProxy, latencyMs }) => {
      const answer = ok ? "OK" : status ? `HTTP ${status}` : blockedByProxy ? "blocked by a proxy" : error;
      return `- **${site}** (${lookups.join(", ")}): ${answer}, ${latencyMs}ms`;
    }),
    "",
    ...(blocked.length > 0 ? [`A proxy blocks some of these sites. Allow them in the network settings: ${blocked.join(", ")}`, ""] : []),
  ].join("\n");
}
