import type { EvidenceReceipt, LookupSourceFailure } from "../types.js";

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
