import type { LookupOptions } from "../types.js";
import { fetchJson } from "./http.js";

/** IANA's list of the registration data (RDAP) server of each top-level domain, see RFC 9224. */
const SERVER_LIST = "https://data.iana.org/rdap/dns.json";

/** Registries with a public server that is missing from IANA's list. */
const UNLISTED = new Map(
  Object.entries({
    "https://rdap.identitydigital.services/rdap/": "ac ag bz gi io lc me mn pr sh vc",
    "https://cctld.ru/tci-ripn-rdap/": "ru xn--p1ai",
    "https://rdap.denic.de/": "de",
    "https://rdap.nic.ch/": "ch",
    "https://rdap.nic.kz/": "kz",
    "https://rdap.nic.li/": "li",
    "https://rdap.nic.so/": "so",
    "https://rdap.nic.us/": "us",
    "https://rdap.registry.co/co/": "co",
    "https://rdap.rnids.rs/": "rs",
  }).flatMap(([server, endings]) => endings.split(" ").map((ending) => [ending, server] as const)),
);

let listed: { fetchedAt: number; servers: Map<string, string> } | null = null;

async function listedServers(options: LookupOptions): Promise<Map<string, string> | null> {
  if (listed && Date.now() - listed.fetchedAt < 24 * 60 * 60 * 1000) return listed.servers;
  const timeoutMs = Math.min(options.timeoutMs ?? 5_000, 5_000);
  const res = await fetchJson<{ services?: Array<[string[], string[]]> }>(SERVER_LIST, { ...options, timeoutMs }).catch(() => null);
  if (!res?.ok || !Array.isArray(res.data?.services)) return null;
  const servers = new Map(res.data.services.flatMap(([endings, urls]) => endings.map((ending) => [ending, urls[0]!])));
  listed = { fetchedAt: Date.now(), servers };
  return servers;
}

/** Where registries answer requests for data about domains with this ending, or null if there is no public server. */
export async function registryServer(ending: string, options: LookupOptions): Promise<string | null> {
  const servers = await listedServers(options);
  // rdap.org has the same list and passes requests on, but sometimes takes longer than a lookup can wait.
  if (!servers) return "https://rdap.org/";
  return servers.get(ending) ?? UNLISTED.get(ending) ?? null;
}
