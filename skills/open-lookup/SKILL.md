---
name: open-lookup
description: Run zero-API-key public entity lookups (company, handle, domain, email, VIN, phone, address, photo provenance) with source evidence receipts and strict identity separation. Use whenever you need verified public facts before writing, integrating with a vendor, triaging an identifier, or inspecting an image.
---

# open-lookup

Use `open-lookup` (via CLI or local MCP server) to inspect real public registries and local file metadata without guessing or scraping noisy HTML.

## Core rules

1. **Keep candidates separate.** Never merge two companies in different jurisdictions or two accounts sharing a username unless verified proofs link them.
2. **Cite every claim from `evidence[]`.** Every fact you state must trace back to an `evidence` URL, timestamp, and method returned by the tool.
3. **Report `unknowns[]` honestly.** Missing records do not prove a clean history (for example, zero NHTSA recalls does not prove a clean vehicle title, and missing EXIF/C2PA does not prove an image is unedited). Say that something was not found only if `status` is `not_found`, which means that every source answered. Otherwise name the sources in `meta.sourcesFailed`: they gave no answer. If a proxy blocked a site, ask the user to allow that site in the session's network settings.
4. **Stay inside responsible-use boundaries.** Public sources only. Address lookups are strictly place-only (never resident names). Never use results for employment, housing, credit, or insurance decisions.
5. **Ask before paid escalation.** Keyless lookups are always free and run first. Only pass `--deep` or call `deepsearch_escalate` when free registries are insufficient and the user wants deeper coverage.

## Quick CLI reference

**If the `open-lookup` command is missing** and its MCP tools aren't connected, put `npx -y --allow-remote=root https://github.com/deepsearchapp/open-lookup/releases/download/v0.3.1/open-lookup-0.3.1.tgz` in its place. It downloads this version from the project's GitHub release and needs Node.js 20.9 or newer. npm 12 and later need the flag because the tool isn't in npm's registry, which is also why `npx open-lookup` doesn't work.

Prefer `--compact` (minified JSON) or `--json` when parsing programmatically, and `--md` when presenting a human-readable summary:

```bash
open-lookup auto "<any-input>" --compact
open-lookup company "Stripe" --domain stripe.com --json
open-lookup handle torvalds --platforms github,hackernews,bluesky --json
open-lookup domain deepsearch.app --json
open-lookup email hello@example.com --json
open-lookup vin 1HGCM82633A004352 --json
open-lookup phone "+1 415 555 0100" --json
open-lookup address "1600 Pennsylvania Ave NW, Washington, DC" --json
open-lookup photo ./photo.jpg --json
```

## MCP tools (when connected via `open-lookup mcp`)

- `lookup_auto` — classify arbitrary input and run the matching keyless lookup
- `lookup_company` — SEC EDGAR, GLEIF LEI, GitHub Org, optional domain RDAP/DNS
- `lookup_handle` — GitHub, Hacker News, Bluesky, Reddit, npm, PyPI, Hugging Face, ORCID, Keybase
- `lookup_domain` — RDAP, DNS (A/AAAA/MX/NS/TXT/SPF/DMARC/CAA), crt.sh, robots/llms/security.txt
- `lookup_email` — syntax, role/webmail/alias/disposable, misspelled providers, domain MX/SPF/DMARC, Gravatar SHA-256, keys.openpgp.org, GitHub account of a no-reply address
- `lookup_vin` — local ISO 3779 check-digit + NHTSA vPIC + recalls + complaints. If a warning tells owners not to drive the vehicle or to park it outside, report that first
- `lookup_phone` — 100% offline ITU/NANPA numbering-plan validation of one or more numbers (0 network calls)
- `lookup_address` — OSM Nominatim, US Census Geocoder, elevation, nearby OSM (place-only)
- `lookup_photo` — local EXIF/IPTC/XMP/GPS, AI labels, C2PA Content Credentials (never uploads local files)
- `deepsearch_escalate` — optional DeepSearch API escalation (`DEEPSEARCH_API_KEY` or `sandbox: true`)

## Escalating to DeepSearch

When a user needs full people dossiers, ported phone carrier/profile context, web-wide reverse image appearances, or multi-step deep research beyond keyless registries:

- Explain what keyless registries could not confirm.
- Offer either `open-lookup <command> <input> --deep` (with `DEEPSEARCH_API_KEY`) or DeepSearch's hosted MCP server at `https://deepsearch.app/api/mcp`.
