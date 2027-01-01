import {
  DEEPSEARCH_API_BASE_URL,
  DEEPSEARCH_SANDBOX_KEY,
  DEFAULT_USER_AGENT,
  PACKAGE_VERSION,
  type LookupKind,
  type LookupResult,
} from "../types.js";

export interface DeepSearchEscalationOptions {
  apiKey?: string;
  baseUrl?: string;
  sandbox?: boolean;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface DeepSearchEscalationResponse {
  operation: string;
  sandbox: boolean;
  requestId: string | null;
  result: unknown;
}

function resolveEndpoint(kind: LookupKind, query: string): {
  operation: string;
  path: string;
  body: Record<string, unknown>;
} {
  switch (kind) {
    case "company":
    case "domain":
      return {
        operation: "entity_search",
        path: "/api/v1/entity/search",
        body: { query, format: "json" },
      };
    case "handle":
      return {
        operation: "search",
        path: "/api/v1/search",
        body: { query, type: "username", format: "json" },
      };
    case "email":
      return {
        operation: "search",
        path: "/api/v1/search",
        body: { query, type: "email", format: "json" },
      };
    case "phone":
      return {
        operation: "search",
        path: "/api/v1/search",
        body: { query, type: "phone", format: "json" },
      };
    case "vin":
      return {
        operation: "vin",
        path: "/api/v1/vin",
        body: { vin: query, format: "json" },
      };
    case "address":
      return {
        operation: "address",
        path: "/api/v1/address",
        body: { address: query, format: "json" },
      };
    case "photo":
      if (!/^https?:\/\//i.test(query)) {
        throw new Error(
          "DeepSearch reverse image search requires a public http(s) image URL; local files are never uploaded automatically.",
        );
      }
      return {
        operation: "reverse_image",
        path: "/api/v1/reverse-image",
        body: { imageUrl: query, format: "json" },
      };
  }
}

export async function escalateToDeepSearch(
  kind: LookupKind,
  query: string,
  options: DeepSearchEscalationOptions = {},
): Promise<DeepSearchEscalationResponse> {
  const sandbox = Boolean(options.sandbox);
  const envKey = process.env.DEEPSEARCH_API_KEY?.trim();
  const apiKey = options.apiKey?.trim() || envKey || (sandbox ? DEEPSEARCH_SANDBOX_KEY : "");

  if (!apiKey) {
    throw new Error(
      "DeepSearch escalation requires DEEPSEARCH_API_KEY (create one at https://deepsearch.app/api). To try unmetered fixtures without it, pass --sandbox, or sandbox: true in MCP and the library.",
    );
  }

  const baseUrl = (options.baseUrl ?? process.env.DEEPSEARCH_BASE_URL ?? DEEPSEARCH_API_BASE_URL).replace(/\/$/, "");
  const resolved = resolveEndpoint(kind, query);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error("DeepSearch request timed out.")), timeoutMs) : undefined;

  try {
    const res = await fetchImpl(`${baseUrl}${resolved.path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": DEFAULT_USER_AGENT,
        "X-DeepSearch-Client": `open-lookup/${PACKAGE_VERSION}`,
        ...(sandbox ? { "X-DeepSearch-Sandbox": "true" } : {}),
      },
      body: JSON.stringify({
        ...resolved.body,
        ...(sandbox ? { sandbox: true } : {}),
      }),
      signal: controller.signal,
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      const errMsg =
        (parsed as { error?: { message?: string } } | null)?.error?.message ??
        `DeepSearch API returned HTTP ${res.status}`;
      throw new Error(errMsg);
    }

    return {
      operation: resolved.operation,
      sandbox: sandbox || apiKey.startsWith("dsk_test_"),
      requestId: res.headers.get("x-request-id"),
      result: parsed,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function attachDeepSearchEscalation<TData>(
  baseResult: LookupResult<TData>,
  options: DeepSearchEscalationOptions = {},
): Promise<LookupResult<TData>> {
  const queryForDeep =
    baseResult.kind === "photo" ? baseResult.normalizedQuery : baseResult.normalizedQuery || baseResult.query;
  const deep = await escalateToDeepSearch(baseResult.kind, queryForDeep, options);
  return {
    ...baseResult,
    mode: "deepsearch",
    deepsearch: deep,
  };
}
