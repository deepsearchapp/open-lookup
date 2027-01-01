import type { LookupResult } from "../types.js";

export type OutputFormat = "markdown" | "json" | "compact";

export function formatLookupResult(result: LookupResult<unknown>, format: OutputFormat): string {
  if (format === "compact") {
    return JSON.stringify(result);
  }
  if (format === "json") {
    return JSON.stringify(result, null, 2);
  }
  return formatMarkdown(result);
}

export function formatMarkdown(result: LookupResult<unknown>): string {
  const lines: string[] = [];
  lines.push(`# ${result.kind.toUpperCase()} Lookup: ${result.query}`);
  lines.push("");
  lines.push(
    `**Status:** \`${result.status}\` · **Mode:** \`${result.mode}\` · **Retrieved:** \`${result.retrievedAt}\` · **Duration:** ${result.meta.durationMs}ms`,
  );
  lines.push("");
  lines.push(`> ${result.summary}`);

  if (result.candidates.length > 0) {
    lines.push("");
    lines.push(`## Distinct Candidates (${result.candidates.length})`);
    lines.push("");
    for (const candidate of result.candidates) {
      const refs = candidate.evidenceIds.map((id) => `\`${id}\``).join(" ");
      const conf = `${Math.round(candidate.confidence * 100)}%`;
      const linkPart = candidate.url ? ` — ${candidate.url}` : "";
      lines.push(`- **${candidate.label}** (\`${candidate.kind}\`, confidence ${conf})${linkPart} ${refs}`);
      if (candidate.summary) {
        lines.push(`  - ${candidate.summary}`);
      }
      const idPairs = Object.entries(candidate.identifiers)
        .filter(([, value]) => value !== null && value !== "" && value !== undefined)
        .map(([k, v]) => `${k}=\`${String(v)}\``);
      if (idPairs.length > 0) {
        lines.push(`  - Identifiers: ${idPairs.join(", ")}`);
      }
      if (candidate.signals.length > 0) {
        lines.push(`  - Signals: ${candidate.signals.join("; ")}`);
      }
    }
  }

  const keyFacts = extractReadableFacts(result.data);
  if (keyFacts.length > 0) {
    lines.push("");
    lines.push("## Structured Facts");
    lines.push("");
    for (const [k, v] of keyFacts) {
      lines.push(`- **${k}:** ${v}`);
    }
  }

  if (result.warnings.length > 0) {
    lines.push("");
    lines.push("## Warnings");
    lines.push("");
    for (const warning of result.warnings) {
      lines.push(`- ${warning}`);
    }
  }

  if (result.unknowns.length > 0) {
    lines.push("");
    lines.push("## Unknowns & Limits");
    lines.push("");
    for (const unknown of result.unknowns) {
      lines.push(`- ${unknown}`);
    }
  }

  if (result.evidence.length > 0) {
    lines.push("");
    lines.push(`## Evidence Receipts (${result.evidence.length})`);
    lines.push("");
    for (const receipt of result.evidence) {
      const statusPart = receipt.status !== undefined ? ` HTTP ${receipt.status}` : "";
      const hashPart = receipt.sha256 ? ` sha256:${receipt.sha256.slice(0, 12)}` : "";
      const excerptPart = receipt.excerpt ? ` — ${receipt.excerpt}` : "";
      lines.push(
        `- \`${receipt.id}\` [${receipt.source}] (${receipt.confidence}${statusPart}${hashPart}) ${receipt.url}${excerptPart}`,
      );
    }
  }

  if (result.deepsearch) {
    lines.push("");
    lines.push("## DeepSearch Escalation Result");
    lines.push("");
    lines.push(
      `- Operation: \`${result.deepsearch.operation}\` · Query: \`${result.deepsearch.query}\` · Sandbox: \`${String(result.deepsearch.sandbox)}\` · Request ID: \`${result.deepsearch.requestId ?? "n/a"}\``,
    );
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(withoutEvents(result.deepsearch.result), null, 2));
    lines.push("```");
  } else if (result.escalation) {
    lines.push("");
    lines.push("## Need Deeper Coverage?");
    lines.push("");
    lines.push(
      `${result.escalation.reason} Run \`${result.escalation.command}\` (requires \`DEEPSEARCH_API_KEY\` or \`--sandbox\`) or connect DeepSearch MCP at \`${result.escalation.mcpEndpoint}\`.`,
    );
  }

  if (result.meta.sourcesFailed.length > 0) {
    lines.push("");
    lines.push("## Source Errors");
    lines.push("");
    for (const fail of result.meta.sourcesFailed) {
      lines.push(`- \`${fail.source}\`: ${fail.error}`);
    }
  }

  return lines.join("\n") + "\n";
}

/** The API repeats its whole answer as the list of events that led to it. */
function withoutEvents(answer: unknown): unknown {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const { events: _, ...rest } = answer as Record<string, unknown>;
  return rest;
}

function extractReadableFacts(data: unknown): Array<[string, string]> {
  if (!data || typeof data !== "object") return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (key === "raw" || value === null || value === undefined) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const str = String(value).trim();
      if (str.length > 0) {
        entries.push([humanizeKey(key), str.length > 240 ? `${str.slice(0, 237)}...` : str]);
      }
    } else if (Array.isArray(value)) {
      if (value.length === 0) continue;
      if (value.every((v) => typeof v === "string" || typeof v === "number")) {
        const joined = value.slice(0, 12).join(", ");
        const suffix = value.length > 12 ? ` (+${value.length - 12} more)` : "";
        entries.push([humanizeKey(key), `${joined}${suffix}`]);
      } else {
        entries.push([humanizeKey(key), `${value.length} item(s) — use --json for full array`]);
      }
    }
  }
  return entries.slice(0, 24);
}

function humanizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase());
}
