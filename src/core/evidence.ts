import type { EvidenceReceipt, LookupResult, LookupSourceFailure } from "../types.js";

export class EvidenceCollector {
  private readonly items: EvidenceReceipt[] = [];
  private readonly queried = new Set<string>();
  private readonly succeeded = new Set<string>();
  private readonly failed: LookupSourceFailure[] = [];

  recordQuery(source: string): void {
    this.queried.add(source);
  }

  recordSuccess(source: string): void {
    this.queried.add(source);
    this.succeeded.add(source);
  }

  recordFailure(source: string, error: string): void {
    this.queried.add(source);
    this.failed.push({ source, error });
  }

  /** The failures of these sources, in the order given. Nothing follows from a source's silence. */
  failures(sources: readonly string[]): LookupSourceFailure[] {
    return sources.flatMap((source) => this.failed.filter((failure) => failure.source === source));
  }

  /** " Not checked: rdap (HTTP 429)." for the end of a summary, or an empty string. */
  notChecked(sources: readonly string[]): string {
    const failed = this.failures(sources);
    return failed.length > 0 ? ` Not checked: ${failed.map(({ source, error }) => `${source} (${error})`).join(", ")}.` : "";
  }

  /** Status of a lookup without a match. It is only "not_found" if every one of these sources answered. */
  emptyStatus(sources: readonly string[]): "not_found" | "partial" | "error" {
    const silent = sources.filter((source) => this.failures([source]).length > 0).length;
    if (silent === 0) return "not_found";
    return silent < sources.length ? "partial" : "error";
  }

  add(receipt: Omit<EvidenceReceipt, "id">): string {
    const existing = this.items.find(
      (item) =>
        item.source === receipt.source &&
        item.url === receipt.url &&
        item.method === receipt.method &&
        item.excerpt === receipt.excerpt,
    );
    if (existing) return existing.id;
    const id = `ev_${this.items.length + 1}`;
    this.items.push({ id, ...receipt });
    return id;
  }

  list(maxEvidence?: number): EvidenceReceipt[] {
    if (typeof maxEvidence === "number" && maxEvidence >= 0) {
      return this.items.slice(0, maxEvidence);
    }
    return [...this.items];
  }

  meta(startedAtMs: number): {
    durationMs: number;
    sourcesQueried: string[];
    sourcesSucceeded: string[];
    sourcesFailed: LookupSourceFailure[];
  } {
    return {
      durationMs: Math.max(0, Date.now() - startedAtMs),
      sourcesQueried: [...this.queried],
      sourcesSucceeded: [...this.succeeded],
      sourcesFailed: [...this.failed],
    };
  }
}

/** Keep the first receipts and remove citations to the omitted ones, so every cited id resolves. */
export function capEvidence<T>(result: LookupResult<T>, maxEvidence?: number): LookupResult<T> {
  if (maxEvidence === undefined || !(maxEvidence >= 0) || result.evidence.length <= maxEvidence) return result;
  const evidence = result.evidence.slice(0, maxEvidence);
  const kept = new Set(evidence.map((receipt) => receipt.id));
  const omitted = result.evidence.length - evidence.length;
  return {
    ...result,
    candidates: result.candidates.map((candidate) => ({
      ...candidate,
      evidenceIds: candidate.evidenceIds.filter((id) => kept.has(id)),
    })),
    warnings: [
      ...result.warnings,
      `Evidence limit omitted ${omitted} receipt(s). Raise or remove it to see every source.`,
    ],
    evidence,
  };
}

export function buildEscalationHint(input: {
  reason: string;
  command: string;
}): {
  available: boolean;
  configured: boolean;
  reason: string;
  command: string;
  mcpEndpoint: string;
  docsUrl: string;
} {
  return {
    available: true,
    configured: Boolean(process.env.DEEPSEARCH_API_KEY?.trim()),
    reason: input.reason,
    command: input.command,
    mcpEndpoint: "https://deepsearch.app/api/mcp",
    docsUrl: "https://deepsearch.app/api/docs",
  };
}
