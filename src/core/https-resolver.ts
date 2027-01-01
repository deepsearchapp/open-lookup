import type { CaaRecord, MxRecord } from "node:dns";
import type { LookupOptions } from "../types.js";
import { fetchJson } from "./http.js";

/** The methods of Node's Resolver that lookups use. */
export interface DnsResolver {
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  resolveMx(name: string): Promise<MxRecord[]>;
  resolveNs(name: string): Promise<string[]>;
  resolveTxt(name: string): Promise<string[][]>;
  resolveCaa(name: string): Promise<CaaRecord[]>;
}

const RECORD_TYPES = { A: 1, NS: 2, MX: 15, TXT: 16, AAAA: 28, CAA: 257 } as const;

interface DnsAnswer {
  Status?: number;
  Answer?: Array<{ type: number; data: string }>;
}

const withoutDot = (name = "") => name.replace(/\.$/, "");

/**
 * Asks Google's public DNS over HTTPS, because DNS itself can't pass through a proxy.
 * If there is no such record, the answer is an empty list and not an error.
 */
export class HttpsResolver implements DnsResolver {
  constructor(private readonly options: LookupOptions) {}

  private async ask(name: string, type: keyof typeof RECORD_TYPES): Promise<string[]> {
    const url = `https://dns.google/resolve?${new URLSearchParams({ name, type })}`;
    const { ok, status, data } = await fetchJson<DnsAnswer>(url, this.options);
    if (!ok || !data) throw new Error(`HTTP ${status}`);
    // 0 means an answer and 3 that the name doesn't exist. Everything else is a failure.
    if (data.Status !== 0 && data.Status !== 3) throw new Error(`DNS error ${data.Status}`);
    return (data.Answer ?? []).filter((record) => record.type === RECORD_TYPES[type]).map((record) => record.data);
  }

  resolve4(name: string): Promise<string[]> {
    return this.ask(name, "A");
  }

  resolve6(name: string): Promise<string[]> {
    return this.ask(name, "AAAA");
  }

  async resolveNs(name: string): Promise<string[]> {
    return (await this.ask(name, "NS")).map(withoutDot);
  }

  async resolveTxt(name: string): Promise<string[][]> {
    return (await this.ask(name, "TXT")).map((text) => [text]);
  }

  async resolveMx(name: string): Promise<MxRecord[]> {
    return (await this.ask(name, "MX")).map((data) => {
      const [priority, exchange] = data.split(" ");
      return { priority: Number(priority), exchange: withoutDot(exchange) };
    });
  }

  async resolveCaa(name: string): Promise<CaaRecord[]> {
    return (await this.ask(name, "CAA")).flatMap((data) => {
      const [, flags, tag, value] = /^(\d+) (\w+) "(.*)"$/.exec(data) ?? [];
      return tag ? [{ critical: Number(flags), [tag]: value! }] : [];
    });
  }
}
