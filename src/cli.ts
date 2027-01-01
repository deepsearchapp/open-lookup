#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatLookupResult, type OutputFormat } from "./core/format.js";
import { errorMessage, fetchText } from "./core/http.js";
import { useProxyFromEnvironment } from "./core/proxy.js";
import { getSchemaDocument } from "./core/schemas.js";
import { attachDeepSearchEscalation } from "./deepsearch/client.js";
import { lookupAddress } from "./lookups/address.js";
import { lookupAuto } from "./lookups/auto.js";
import { lookupCompany } from "./lookups/company.js";
import { lookupDomain } from "./lookups/domain.js";
import { lookupEmail } from "./lookups/email.js";
import { ALL_HANDLE_PLATFORMS, lookupHandle } from "./lookups/handle.js";
import { lookupPhone } from "./lookups/phone.js";
import { lookupPhoto } from "./lookups/photo.js";
import { lookupVin } from "./lookups/vin.js";
import { runMcpStdioServer } from "./mcp/server.js";
import {
  DEEPSEARCH_MCP_ENDPOINT,
  PACKAGE_VERSION,
  type HandlePlatform,
  type LookupResult,
} from "./types.js";

const HELP_TEXT = `open-lookup v${PACKAGE_VERSION} — Zero-API-key public entity lookup CLI & local MCP server for AI agents.

Usage:
  open-lookup <command> <input> [options]

Lookup commands (zero API keys required):
  company <name>      SEC EDGAR + GLEIF LEI + GitHub Org (+ optional --domain)
  handle <username>   Public profiles across GitHub, HN, Bluesky, Reddit, npm, PyPI, HF, ORCID, Keybase
  domain <domain>     RDAP + DNS (A/AAAA/MX/SPF/DMARC/CAA) + certificate + crt.sh + robots/llms/security.txt
  email <address>     Syntax/role/webmail/alias/disposable + domain MX/SPF/DMARC + Gravatar + OpenPGP
  vin <17-char-vin>   ISO 3779 check-digit + NHTSA vPIC decode + NHTSA recalls & complaints
  phone <number>      100% local ITU/NANPA validation of one or more numbers, E.164, line type (0 network calls)
  address <place>     OSM Nominatim + US Census Geocoder + elevation + nearby OSM (place-only)
  photo <path|url>    Local SHA-256, dimensions, EXIF/XMP/GPS, AI labels, C2PA Content Credentials
  auto <input>        Auto-detect input type and run the right lookup

Agent & utility commands:
  mcp                 Start local stdio MCP server (for Claude Code, Codex, Cursor, Gemini CLI)
  schema [command]    Print JSON Schema for command inputs and LookupResult envelope
  doctor              Verify runtime, local parsers, and public registry reachability

Output & behavior options:
  --json              Pretty JSON to stdout
  --compact           Minified single-line JSON to stdout (lowest token count)
  --md                Citation-indexed Markdown report (default)
  --country <CC>      Default ISO 2-letter country for phone (e.g. US, GB, DE)
  --domain <host>     Cross-check domain during company lookup
  --platforms <list>  Comma-separated platforms for handle lookup
  --limit <n>         Max candidates per registry for company lookup (default 5)
  --no-nearby         Skip OSM Overpass nearby query during address lookup
  --radius <meters>   Radius in meters for address nearby context (default 400)
  --timeout <ms>      Per-source timeout in ms (default 10000, NHTSA complaints 30000)
  --max-evidence <n>  Cap evidence receipts returned
  --deep              Also escalate via DeepSearch API (uses DEEPSEARCH_API_KEY)
  --sandbox           With --deep, run against DeepSearch unmetered sandbox fixtures
  -h, --help          Show this help
  -v, --version       Print version

Exit codes:
  0   Lookup completed (including status="not_found" or "partial")
  1   Runtime/network/API error or invalid target data
  2   CLI usage or argument error

DeepSearch hosted MCP: ${DEEPSEARCH_MCP_ENDPOINT}
Repository:            https://github.com/deepsearchapp/open-lookup
`;

const LOOKUP_COMMANDS = new Set([
  "company", "handle", "username", "domain", "email", "vin", "phone", "address", "place", "photo", "image", "auto",
]);
const VALUE_FLAGS = new Set([
  "--country", "--domain", "--platforms", "--limit", "--radius", "--timeout", "--max-evidence",
]);

export interface ParsedCliArgs {
  command: string | null;
  positional: string[];
  format: OutputFormat;
  country?: string;
  domain?: string;
  platforms?: HandlePlatform[];
  limit?: number;
  includeNearby: boolean;
  radiusMeters?: number;
  timeoutMs?: number;
  maxEvidence?: number;
  deep: boolean;
  sandbox: boolean;
  help: boolean;
  version: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    command: null,
    positional: [],
    format: "markdown",
    includeNearby: true,
    deep: false,
    sandbox: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") {
      parsed.help = true;
    } else if (token === "-v" || token === "--version") {
      parsed.version = true;
    } else if (token === "--json") {
      parsed.format = "json";
    } else if (token === "--compact") {
      parsed.format = "compact";
    } else if (token === "--md" || token === "--markdown") {
      parsed.format = "markdown";
    } else if (token === "--deep") {
      parsed.deep = true;
    } else if (token === "--sandbox") {
      parsed.sandbox = true;
    } else if (token === "--no-nearby") {
      parsed.includeNearby = false;
    } else if (token === "--country" && argv[i + 1]) {
      parsed.country = argv[++i]!;
    } else if (token === "--domain" && argv[i + 1]) {
      parsed.domain = argv[++i]!;
    } else if (token === "--platforms" && argv[i + 1]) {
      const rawList = argv[++i]!
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const invalid = rawList.filter((p) => !(ALL_HANDLE_PLATFORMS as readonly string[]).includes(p));
      if (invalid.length > 0) {
        throw new UsageError(
          `Unknown platform(s): ${invalid.join(", ")}. Valid platforms: ${ALL_HANDLE_PLATFORMS.join(", ")}`,
        );
      }
      parsed.platforms = rawList as HandlePlatform[];
    } else if (token === "--limit" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new UsageError("--limit must be an integer between 1 and 20.");
      parsed.limit = n;
    } else if (token === "--radius" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (!Number.isInteger(n) || n < 50 || n > 2000) throw new UsageError("--radius must be an integer between 50 and 2000.");
      parsed.radiusMeters = n;
    } else if (token === "--timeout" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (!Number.isFinite(n) || n < 500 || n > 120_000) throw new UsageError("--timeout must be between 500 and 120000 ms.");
      parsed.timeoutMs = n;
    } else if (token === "--max-evidence" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (!Number.isInteger(n) || n < 0) throw new UsageError("--max-evidence must be a non-negative integer.");
      parsed.maxEvidence = n;
    } else if (VALUE_FLAGS.has(token)) {
      throw new UsageError(`Missing value for ${token}.`);
    } else if (token.startsWith("--")) {
      throw new UsageError(`Unknown flag: ${token}`);
    } else if (!parsed.command) {
      parsed.command = token.toLowerCase();
    } else {
      parsed.positional.push(token);
    }
  }

  return parsed;
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

async function runDoctor(format: OutputFormat): Promise<number> {
  const checks = [
    { name: "nhtsa-vpic", url: "https://vpic.nhtsa.dot.gov/api/vehicles/GetWMIsForManufacturer/honda?format=json" },
    { name: "gleif-lei", url: "https://api.gleif.org/api/v1/lei-records?page[size]=1" },
    { name: "github-api", url: "https://api.github.com/rate_limit" },
    { name: "rdap", url: "https://data.iana.org/rdap/dns.json" },
    { name: "osm-nominatim", url: "https://nominatim.openstreetmap.org/status.php?format=json" },
  ];

  const results = await Promise.all(
    checks.map(async (check) => {
      const started = Date.now();
      try {
        const res = await fetchText(check.url, { timeoutMs: 6_000, maxBytes: 16_384 });
        return {
          source: check.name,
          ok: res.ok,
          status: res.status,
          latencyMs: Date.now() - started,
        };
      } catch (err) {
        return {
          source: check.name,
          ok: false,
          status: null,
          latencyMs: Date.now() - started,
          error: errorMessage(err),
        };
      }
    }),
  );

  const report = {
    version: PACKAGE_VERSION,
    node: process.version,
    deepsearchApiKeyConfigured: Boolean(process.env.DEEPSEARCH_API_KEY?.trim()),
    deepsearchMcpEndpoint: DEEPSEARCH_MCP_ENDPOINT,
    localModules: ["phone (libphonenumber-js/max)", "photo (exifr + PNG + C2PA)", "vin (ISO 3779)"],
    publicSources: results,
  };

  if (format === "compact") {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else if (format === "json") {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = [
      `# open-lookup doctor (v${PACKAGE_VERSION})`,
      "",
      `- Node.js: \`${report.node}\``,
      `- Local modules: ${report.localModules.join(", ")}`,
      `- DeepSearch escalation key: \`${report.deepsearchApiKeyConfigured ? "configured" : "not set (optional — zero-key lookups work without it)"}\``,
      "",
      "## Public Registry Reachability",
      "",
      ...results.map(
        (r) =>
          `- **${r.source}**: ${r.ok ? "OK" : "UNREACHABLE"} (${r.status ?? r.error}, ${r.latencyMs}ms)`,
      ),
      "",
    ];
    process.stdout.write(lines.join("\n"));
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

/** Returns the exit code, or null for the MCP server, which goes on until its client leaves. */
export async function runCli(argv: string[]): Promise<number | null> {
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${errorMessage(err)}\nRun "open-lookup --help" for usage.\n`);
    return 2;
  }

  if (args.version) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return 0;
  }
  if (args.help || !args.command || args.command === "help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (args.command === "mcp") {
    await runMcpStdioServer();
    return null;
  }

  if (args.command === "schema") {
    const doc = getSchemaDocument(args.positional[0]);
    const out = args.format === "compact" ? JSON.stringify(doc) : JSON.stringify(doc, null, 2);
    process.stdout.write(`${out}\n`);
    return 0;
  }

  if (args.command === "doctor") {
    return runDoctor(args.format);
  }

  if (!LOOKUP_COMMANDS.has(args.command)) {
    process.stderr.write(`Error: unknown command "${args.command}".\nRun "open-lookup --help" for available commands.\n`);
    return 2;
  }

  const input = args.positional.join(" ").trim();
  if (!input) {
    process.stderr.write(`Error: missing input for "${args.command}".\nRun "open-lookup --help" for examples.\n`);
    return 2;
  }

  const baseOpts = {
    timeoutMs: args.timeoutMs,
    maxEvidence: args.maxEvidence,
  };

  try {
    let result: LookupResult<unknown>;
    let autoNote: string | null = null;

    switch (args.command) {
      case "company":
        result = await lookupCompany(input, { ...baseOpts, domain: args.domain, limit: args.limit });
        break;
      case "handle":
      case "username":
        result = await lookupHandle(input, { ...baseOpts, platforms: args.platforms });
        break;
      case "domain":
        result = await lookupDomain(input, baseOpts);
        break;
      case "email":
        result = await lookupEmail(input, baseOpts);
        break;
      case "vin":
        result = await lookupVin(input, baseOpts);
        break;
      case "phone":
        result = await lookupPhone(input, { ...baseOpts, defaultCountry: args.country });
        break;
      case "address":
      case "place":
        result = await lookupAddress(input, {
          ...baseOpts,
          includeNearby: args.includeNearby,
          radiusMeters: args.radiusMeters,
        });
        break;
      case "photo":
      case "image":
        result = await lookupPhoto(input, baseOpts);
        break;
      case "auto": {
        const autoRes = await lookupAuto(input, { ...baseOpts, defaultCountry: args.country });
        autoNote = `Auto-detected kind="${autoRes.detection.kind}" (${Math.round(autoRes.detection.confidence * 100)}%): ${autoRes.detection.reason}`;
        result = autoRes.result;
        break;
      }
      default:
        process.stderr.write(`Error: unknown command "${args.command}".\nRun "open-lookup --help" for available commands.\n`);
        return 2;
    }

    if (autoNote) {
      process.stderr.write(`${autoNote}\n`);
    }

    if (args.deep) {
      result = await attachDeepSearchEscalation(result, { sandbox: args.sandbox });
    }

    process.stdout.write(formatLookupResult(result, args.format));
    const unanswered = args.deep && result.meta.sourcesFailed.find(({ source }) => source === "deepsearch");
    if (unanswered) process.stderr.write(`Error: ${unanswered.error}\n`);
    return unanswered || result.status === "error" ? 1 : 0;
  } catch (err) {
    process.stderr.write(`Error: ${errorMessage(err)}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return process.argv[1].endsWith("/cli.js") || process.argv[1].endsWith("\\cli.js");
  }
}

if (isDirectExecution()) {
  await useProxyFromEnvironment();
  const code = await runCli(process.argv.slice(2));
  // A proxy can keep the connection of a request that timed out for minutes, and Node.js would wait for that.
  if (code !== null) process.stdout.write("", () => process.exit(code));
}
