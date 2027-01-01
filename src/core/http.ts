import { createHash } from "node:crypto";
import {
  DEFAULT_USER_AGENT,
  type EvidenceConfidence,
  type EvidenceReceipt,
  type LookupOptions,
} from "../types.js";

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function nowIso(): string {
  return new Date().toISOString();
}

export interface FetchTextResult {
  ok: boolean;
  status: number;
  url: string;
  finalUrl: string;
  contentType: string;
  text: string;
  sha256: string;
  fetchedAt: string;
  headers: Headers;
}

export interface FetchJsonResult<T = unknown> {
  ok: boolean;
  status: number;
  url: string;
  finalUrl: string;
  data: T | null;
  text: string;
  sha256: string;
  fetchedAt: string;
  headers: Headers;
}

export interface FetchBytesResult {
  ok: boolean;
  status: number;
  url: string;
  finalUrl: string;
  contentType: string;
  bytes: Uint8Array;
  /** Whether the body was cut off at maxBytes. */
  truncated: boolean;
  sha256: string;
  fetchedAt: string;
  headers: Headers;
}

function buildSignal(timeoutMs: number, external?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort(external?.reason ?? new Error("Aborted"));
  if (external) {
    if (external.aborted) {
      controller.abort(external.reason ?? new Error("Aborted"));
    } else {
      external.addEventListener("abort", onAbort, { once: true });
    }
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
      : undefined;

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

/** A proxy refused the request, so the site never saw it and nothing follows about the site. */
export class BlockedError extends Error {
  constructor(host: string) {
    super(`a proxy blocked the request to ${host}`);
  }
}

/** The status with which a proxy refused to connect, from the errors of fetch and https. */
export function proxyRefusal(error: unknown): number | null {
  let reason = error;
  while (reason instanceof Error && reason.cause) reason = reason.cause;
  const message = reason instanceof Error ? reason.message : "";
  const [, status, other] = /^Proxy response \((\d+)\)|^Failed to establish tunnel .* HTTP\/[\d.]+ (\d+)/.exec(message) ?? [];
  return Number(status ?? other) || null;
}

/** Like fetch, but says so if a proxy refuses the site or answers in its place. */
export async function request(url: string, init: RequestInit, fetchImpl = globalThis.fetch): Promise<Response> {
  const response = await fetchImpl(url, init).catch(async (error: unknown) => {
    const status = proxyRefusal(error);
    if (status === 403) throw new BlockedError(await blockedHost(url, init.signal, fetchImpl));
    throw status ? new Error(`the proxy answered HTTP ${status}`) : error;
  });
  const isFromProxy = ["x-deny-reason", "x-proxy-error"].some((name) => response.headers.has(name));
  if (response.status !== 403 || !isFromProxy) return response;
  await response.body?.cancel();
  throw new BlockedError(new URL(response.url || url).host);
}

/** The error doesn't say whether the proxy refused this address or one that it redirects to. */
async function blockedHost(url: string, signal: RequestInit["signal"], fetchImpl: typeof fetch, hops = 5): Promise<string> {
  const headers = { "User-Agent": DEFAULT_USER_AGENT };
  const response = await fetchImpl(url, { method: "HEAD", redirect: "manual", headers, signal }).catch(() => null);
  const next = response?.headers.get("location");
  return next && hops > 0 ? blockedHost(new URL(next, url).href, signal, fetchImpl, hops - 1) : new URL(url).host;
}

export async function fetchText(
  url: string,
  options: LookupOptions & {
    method?: "GET" | "HEAD" | "POST";
    body?: string;
    headers?: Record<string, string>;
    maxBytes?: number;
  } = {},
): Promise<FetchTextResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? 2_000_000;
  const { signal, cleanup } = buildSignal(timeoutMs, options.signal);

  try {
    const init: RequestInit = {
      method: options.method ?? "GET",
      body: options.body,
      redirect: "follow",
      headers: {
        "User-Agent": options.userAgent ?? DEFAULT_USER_AGENT,
        Accept: "application/json, text/plain, text/html;q=0.8, */*;q=0.5",
        ...options.headers,
      },
      signal,
    };
    const res = await request(url, init, options.fetch);

    const fetchedAt = nowIso();
    let text = "";
    if ((options.method ?? "GET") !== "HEAD" && res.body) {
      const { bytes } = await readBoundedBytes(res, maxBytes);
      text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
    return {
      ok: res.ok,
      status: res.status,
      url,
      finalUrl: res.url || url,
      contentType: res.headers.get("content-type") ?? "",
      text,
      sha256: sha256Hex(text),
      fetchedAt,
      headers: res.headers,
    };
  } finally {
    cleanup();
  }
}

export async function fetchJson<T = unknown>(
  url: string,
  options: LookupOptions & {
    headers?: Record<string, string>;
    maxBytes?: number;
  } = {},
): Promise<FetchJsonResult<T>> {
  const res = await fetchText(url, {
    ...options,
    headers: {
      Accept: "application/json",
      ...options.headers,
    },
  });
  let data: T | null = null;
  if (res.text.trim().length > 0) {
    try {
      data = JSON.parse(res.text) as T;
    } catch {
      data = null;
    }
  }
  return {
    ok: res.ok,
    status: res.status,
    url: res.url,
    finalUrl: res.finalUrl,
    data,
    text: res.text,
    sha256: res.sha256,
    fetchedAt: res.fetchedAt,
    headers: res.headers,
  };
}

export async function fetchBytes(
  url: string,
  options: LookupOptions & {
    headers?: Record<string, string>;
    maxBytes?: number;
  } = {},
): Promise<FetchBytesResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBytes = options.maxBytes ?? 15 * 1024 * 1024;
  const { signal, cleanup } = buildSignal(timeoutMs, options.signal);

  try {
    const init: RequestInit = {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": options.userAgent ?? DEFAULT_USER_AGENT,
        ...options.headers,
      },
      signal,
    };
    const res = await request(url, init, options.fetch);
    const fetchedAt = nowIso();
    const { bytes, truncated } = await readBoundedBytes(res, maxBytes);
    return {
      ok: res.ok,
      status: res.status,
      url,
      finalUrl: res.url || url,
      contentType: res.headers.get("content-type") ?? "",
      bytes,
      truncated,
      sha256: sha256Hex(bytes),
      fetchedAt,
      headers: res.headers,
    };
  } finally {
    cleanup();
  }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = Math.max(0, maxBytes - total);
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, truncated };
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const reason = failureReason(error);
  return reason === error.message ? reason : `${error.message} (${reason})`;
}

/** Node says only "fetch failed" and keeps the reason, such as CERT_HAS_EXPIRED, in the cause. */
export function failureReason(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: string; message?: string } | undefined) : undefined;
  return cause?.code || cause?.message || (error instanceof Error ? error.message : String(error));
}

export function receiptFromHttp(
  source: string,
  res: Pick<FetchTextResult, "finalUrl" | "fetchedAt" | "status" | "sha256">,
  confidence: EvidenceConfidence,
  excerpt?: string,
  method: "http-get" | "http-head" | "http-post" = "http-get",
): Omit<EvidenceReceipt, "id"> {
  return {
    source,
    url: res.finalUrl,
    fetchedAt: res.fetchedAt,
    method,
    status: res.status,
    sha256: res.sha256,
    confidence,
    ...(excerpt ? { excerpt } : {}),
  };
}
