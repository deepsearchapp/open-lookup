# AGENTS.md — Operating Guide for `open-lookup`

`open-lookup` is an MIT-licensed, zero-API-key public entity lookup CLI, TypeScript library, local stdio MCP server, and Agent Skills bundle built by [DeepSearch](https://deepsearch.app).

## Fast orientation for coding & research agents

- **Zero keys required:** Every default lookup queries free official public registries/APIs or runs 100% locally (`phone`, `photo`, VIN ISO 3779 check-digit).
- **Inspect schemas deterministically:** Run `open-lookup schema` or `open-lookup schema <command>` to inspect exact JSON Schemas for inputs and the `LookupResult` envelope.
- **Lowest-token CLI output:** Pass `--compact` for single-line minified JSON on stdout (diagnostics go to stderr).
- **MCP mode:** Run `open-lookup mcp` to expose all 9 keyless tools plus `deepsearch_escalate` over stdio.

## Architecture

- `src/types.ts` — Canonical `LookupResult<T>`, `CandidateIdentity`, `EvidenceReceipt`, and option types.
- `src/core/http.ts` — Timeout-bounded native `fetch` wrapper with descriptive `User-Agent` and SHA-256 response digests. Names the site that a proxy blocked.
- `src/core/proxy.ts` — Makes Node.js use the proxy in `HTTPS_PROXY`. `skills/scam-check/scripts/proxy.mjs` is its copy for the skill, which runs without a build.
- `src/core/https-resolver.ts` — Asks for DNS records over HTTPS, because DNS can't pass through a proxy.
- `src/core/evidence.ts` — Deduplicating `EvidenceCollector` (`ev_1..ev_n`) and source status tracker.
- `src/core/detect.ts` — Smart entity classifier for `open-lookup auto`.
- `src/core/street-address.ts` — Tells street addresses and coordinates from company names.
- `src/core/domain-name.ts` — Normalizes domains, including international names, and finds the registered part.
- `src/core/image-file.ts` — Finds the size and the metadata blocks in image files.
- `src/core/content-credentials.ts` — Reads what C2PA Content Credentials say, without verifying them.
- `src/core/format.ts` — Markdown, pretty JSON, and compact JSON formatters.
- `src/core/email-address.ts` — Finds the email addresses in a text.
- `src/core/mail-domains.ts` — Tells personal mailboxes, aliases and disposable addresses from an organization's own mail domain.
- `src/core/schemas.ts` — Self-describing JSON Schema generator.
- `src/core/nhtsa-models.ts` — Finds the model names NHTSA files a decoded vehicle's recalls and complaints under.
- `src/core/recall-advice.ts` — Finds the advice not to drive a vehicle, or to park it outside, that NHTSA's recall data doesn't flag. Compare its list with NHTSA's page before a release, because the site refuses automated requests.
- `src/lookups/*.ts` — Independent lookup modules (`company`, `handle`, `domain`, `email`, `vin`, `phone`, `address`, `photo`, `auto`).
- `src/deepsearch/client.ts` — Optional escalation client for DeepSearch's public API (`DEEPSEARCH_API_KEY` or unmetered `--sandbox`).
- `src/mcp/server.ts` — `@modelcontextprotocol/sdk` stdio MCP server (`McpServer` + `StdioServerTransport`).
- `src/doctor.ts` — Asks every site that the lookups use. Keep its list and the one under "Behind a proxy" in the README the same.
- `src/cli.ts` — CLI entry point (`bin: open-lookup`).
- `skills/*/SKILL.md` — Installable Agent Skills following the `SKILL.md` standard.

## Engineering & product invariants

1. **Zero native addons:** Keep runtime dependencies pure JS/TS so `npx` works across macOS, Linux, Windows, and containers without `node-gyp`. `scripts/bundle.mjs` puts them into `dist/`, so they belong in `devDependencies`. With `dependencies`, npm would unpack thousands of files, and the first start on Windows would take about a minute.
2. **Never silently merge identities:** Distinct corporate jurisdictions (`company`) and distinct platform accounts (`handle`) must remain separate items in `candidates[]`.
3. **Every claim needs a receipt:** Attach an `EvidenceReceipt` (source, URL, timestamp, method, confidence, SHA-256 when available) for every retrieved source.
4. **Explicit `unknowns[]`:** Always state what public sources cannot prove (e.g., no NHTSA recalls ≠ clean title; matching username ≠ same human; no EXIF/C2PA ≠ unedited photo).
5. **Place-only address policy:** `lookupAddress` must never fetch, infer, or return resident or homeowner names.
6. **Local photo privacy:** `lookupPhoto` must never upload a local file to any remote endpoint.
7. **No accidental spend:** Never invoke DeepSearch's API unless the caller explicitly sets `--deep` or calls `deepsearch_escalate`.

## Development commands

```bash
npm run typecheck   # strict tsc check across src + tests
npm run build       # bundle ESM and write types + third-party licenses to dist/
npm test            # compile and run Node built-in test suite
node dist/cli.js doctor --json
```
