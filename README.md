# open-lookup

**Zero-API-key public entity lookup CLI, local MCP server, TypeScript library, and Agent Skills — built for AI agents by [DeepSearch](https://deepsearch.app).**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20.9](https://img.shields.io/badge/node-%3E%3D20.9-brightgreen.svg)](https://nodejs.org)
[![MCP Ready](https://img.shields.io/badge/MCP-stdio-black.svg)](#local-mcp-server)

AI agents spend thousands of tokens fetching messy HTML, guessing corporate jurisdictions, conflating people who share a username, or citing links without receipts. `open-lookup` replaces that with one structured, keyless public-registry tool that works on the first command.

Every lookup returns the same deterministic envelope (`schemaVersion: "1.0.0"`):

- **`candidates[]`** — distinct entities kept apart (never merges two legal entities in different jurisdictions or two accounts sharing a handle)
- **`evidence[]`** — verifiable receipts (`source`, `url`, `fetchedAt`, `method`, `status`, `sha256`, `confidence`)
- **`unknowns[]`** — explicit statement of what public sources did not contain and cannot prove
- **`status`** — `not_found` means that every source answered and none had a match. `meta.sourcesFailed` lists each source that gave no answer, with the reason
- **`--compact` / `--json` / `--md`** — clean stdout for scripts and agents; diagnostics on stderr; predictable exit codes (`0` ok/partial/not_found, `1` error, `2` usage)

## Try it in 10 seconds (no API key)

```bash
# Install the newest release
npm install -g --allow-remote=root https://github.com/deepsearchapp/open-lookup/releases/download/v0.3.2/open-lookup-0.3.2.tgz

# Auto-detect what an input is and inspect it
open-lookup auto "stripe.com"

# Company check across SEC EDGAR, GLEIF LEI, GitHub Org, and RDAP/DNS
open-lookup company "Apple" --domain apple.com --json

# Check a handle across 9 keyless public APIs (keeps each profile separate)
open-lookup handle torvalds --platforms github,hackernews,bluesky --compact

# Decode a VIN via ISO 3779 + NHTSA vPIC + NHTSA recalls & complaints
open-lookup vin 1HGCM82633A004352

# Inspect local photo EXIF, GPS, AI labels, and C2PA Content Credentials (never uploads the file)
open-lookup photo ./image.jpg --json
```

To run it once without installing it, put `npx -y --allow-remote=root <address>` in place of `open-lookup`, with the same address as above. npm 12 needs `--allow-remote=root` for a package from a web address, and older versions ignore it. npm 12 also warns that it blocked the `prepare` script. You can ignore that, because the release is already built.

To build it from source instead:

```bash
git clone https://github.com/deepsearchapp/open-lookup.git
cd open-lookup && npm install && npm run build
node dist/cli.js --help
```

## What works with zero API keys

| Command / MCP tool | Public sources & local engines | Key design guardrail |
| --- | --- | --- |
| `company` / `lookup_company` | SEC EDGAR (`company_tickers` + `submissions`), GLEIF LEI, GitHub Orgs, optional domain RDAP/DNS | Keeps every legal entity & jurisdiction as a separate candidate, starting with a group's parent company. With `--domain` it marks the company that the website's certificate or registration names, and warns if no record has that name |
| `handle` / `lookup_handle` | GitHub, Hacker News, Bluesky, Reddit, npm, PyPI, Hugging Face, ORCID, Keybase, by username or by a link such as `github.com/vercel/next.js` | Never merges matching usernames; `crossLinkHints` shows which profiles link to each other or are proven with a Keybase signature |
| `domain` / `lookup_domain` | RDAP from the registry of each domain, live DNS (`A/AAAA/MX/NS/TXT/SPF/DMARC/CAA`), the organization in the website's certificate, `crt.sh` CT logs, `robots.txt`/`llms.txt`/`security.txt`, page metadata | Distinguishes infrastructure configuration from corporate affiliation |
| `email` / `lookup_email` | Syntax, role/webmail/alias/disposable classification, misspelled providers, domain MX/SPF/DMARC, Gravatar SHA-256, `keys.openpgp.org`, the GitHub account of a no-reply address | Never queries breach databases or private inbox providers |
| `vin` / `lookup_vin` | Local ISO 3779 check-digit math + NHTSA vPIC decode + every NHTSA recall + NHTSA Complaints, under the model names NHTSA files them by | Warns first if NHTSA advises not to drive the model or to park it outside, also if only its website or the text of a recall says so. Notes that zero recalls never proves a clean title or accident history |
| `phone` / `lookup_phone` | 100% local `libphonenumber-js/max` (E.164, country, line type, toll-free/VoIP, numbers that regulators keep for fiction), for one or more numbers | Zero network calls; never leaks numbers to third parties |
| `address` / `lookup_address` | OSM Nominatim, US Census Geocoder, elevation (USGS via OpenTopoData in the US, Open-Meteo elsewhere), OSM Overpass nearby context | Strictly place & geography facts only — never returns resident names |
| `photo` / `lookup_photo` | Local SHA-256, format/dimensions, `exifr` (EXIF/IPTC/XMP/GPS), AI generation labels, C2PA Content Credentials (read, not verified) | Local files stay on disk (`uploadedAnywhere: false`); warns if the file says where the photo was taken, also in the video of a motion photo |
| `auto` / `lookup_auto` | Classifies local photo, image URL, email, `@handle` or account link, VIN, phone, domain, address, or company and routes automatically | Reports detection confidence and reasoning on stderr |

**To share a photo without its location,** remove the metadata from a copy, for example with [ExifTool](https://exiftool.org/), and check the copy. Open Lookup only reads files.

```bash
open-lookup photo photo.jpg
exiftool -all= --icc_profile:all -tagsFromFile @ -orientation -o copy.jpg photo.jpg
open-lookup photo copy.jpg
```

## Local MCP server

`open-lookup mcp` starts a local stdio Model Context Protocol server exposing all 9 keyless tools (annotated with `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`) plus an explicit `deepsearch_escalate` tool.

The commands below run the built package of a release, so the server starts within a few seconds, and `open-lookup` doesn't have to be installed first. Don't use `github:deepsearchapp/open-lookup` here. npm then builds the project before the first start, which can take longer than the 30 seconds that Claude Code waits for a server. To update, change the version in the address.

### Claude Code

```bash
claude mcp add open-lookup -- npx -y --allow-remote=root https://github.com/deepsearchapp/open-lookup/releases/download/v0.3.2/open-lookup-0.3.2.tgz mcp
```

### Codex CLI

```bash
codex mcp add open-lookup -- npx -y --allow-remote=root https://github.com/deepsearchapp/open-lookup/releases/download/v0.3.2/open-lookup-0.3.2.tgz mcp
```

### Cursor (`.cursor/mcp.json`) / Claude Desktop

```json
{
  "mcpServers": {
    "open-lookup": {
      "command": "npx",
      "args": [
        "-y",
        "--allow-remote=root",
        "https://github.com/deepsearchapp/open-lookup/releases/download/v0.3.2/open-lookup-0.3.2.tgz",
        "mcp"
      ]
    }
  }
}
```

## Agent Skills (`SKILL.md`)

Five focused workflows live under [`skills/`](./skills):

- [`skills/open-lookup/SKILL.md`](./skills/open-lookup/SKILL.md) — general public-source lookup & evidence citation rules
- [`skills/company-due-diligence/SKILL.md`](./skills/company-due-diligence/SKILL.md) — corporate registry + domain/mail security audit
- [`skills/identity-disambiguation/SKILL.md`](./skills/identity-disambiguation/SKILL.md) — anti-conflation playbook for handles and emails
- [`skills/photo-provenance/SKILL.md`](./skills/photo-provenance/SKILL.md) — local EXIF/GPS/PNG/C2PA inspection workflow
- [`skills/scam-check/SKILL.md`](./skills/scam-check/SKILL.md) — review suspicious emails, texts and URLs locally, with an optional domain age check

Install with the Skills CLI or copy directly into your agent's skills directory:

```bash
npx skills add deepsearchapp/open-lookup
```

To install only Scam Check, run `npx skills add deepsearchapp/open-lookup --skill scam-check`. Try asking “This text says I owe a redelivery fee. Should I open the link?”

The skill also works directly from a checkout with Node 20.9+ and no dependencies.

```sh
printf '%s' 'Final notice! Pay the delivery fee at https://bit.ly/example' | node skills/scam-check/scripts/check.mjs text
```

The local helper flags English message patterns and shows the host without opening the link. For an email saved as `.eml`, use `email < message.eml` instead. It decodes the message, finds the links behind its buttons and repeats the sender check recorded by the mail server. The helper cannot authenticate a sender or rule out fraud. Only the optional `domain` mode uses the network. It looks up the registry through IANA and sends the bare domain to that registry. Redact sensitive material before sharing it with an agent.

Or install manually (replace `~/.claude/skills` with `~/.codex/skills`, `~/.cursor/skills`, or `~/.agents/skills`):

```bash
git clone --depth 1 https://github.com/deepsearchapp/open-lookup.git /tmp/open-lookup
cp -R /tmp/open-lookup/skills/* ~/.claude/skills/
```

Agents reading this repository directly can also read [`AGENTS.md`](./AGENTS.md) and [`llms.txt`](./llms.txt), or run `open-lookup schema` to inspect the full JSON Schema of every command and output envelope.

## TypeScript library

```ts
import { lookupCompany, lookupVin, lookupPhoto, lookupAuto } from "open-lookup";

const company = await lookupCompany("Stripe", { domain: "stripe.com" });
console.log(company.candidates);
console.log(company.evidence);

const vin = await lookupVin("1HGCM82633A004352");
console.log(vin.data.vehicle, vin.data.recallsCount);

const photo = await lookupPhoto("./sample.jpg");
console.log(photo.data.c2pa, photo.data.exif.gps);
```

[Behind a proxy](#behind-a-proxy), start your program with `NODE_USE_ENV_PROXY=1`.

## Optional DeepSearch escalation

`open-lookup` is complete and standalone on free public registries. When a task needs deeper public-source coverage that keyless registries cannot answer — full people dossiers, ported phone intelligence, web-wide reverse image appearances, or multi-step deep research — you can escalate explicitly:

```bash
# Try unmetered sandbox fixtures without an account
open-lookup company "Ada Lovelace" --deep --sandbox --json

# Or run live with a DeepSearch API key (https://deepsearch.app/api)
export DEEPSEARCH_API_KEY="dsk_..."
open-lookup email "someone@example.com" --deep --json
```

The free lookup runs first, and DeepSearch's answer comes as an addition under `deepsearch`. If DeepSearch can't answer, for example because the key is missing, you keep the free result. A warning then says why, and the exit code is 1. Input that the free lookup rejects as invalid isn't sent to DeepSearch.

You can also connect DeepSearch's hosted OAuth 2.1 MCP server directly at `https://deepsearch.app/api/mcp` ([docs](https://deepsearch.app/ai/mcp)).

## Behind a proxy

Many cloud agents and company networks reach the internet only through a proxy. If `HTTPS_PROXY` is set, `open-lookup` uses that proxy, with Node.js 22.21+ or 24.5+. If the proxy blocks a site, the result names it. Where network access is limited, allow these sites first. `open-lookup doctor` shows which of them your computer can reach.

| Lookup | Sites |
| --- | --- |
| `company` | `www.sec.gov`, `data.sec.gov`, `api.gleif.org`, `api.github.com`, and those for `domain` if you add `--domain` |
| `handle` | `api.github.com`, `hacker-news.firebaseio.com`, `public.api.bsky.app`, `www.reddit.com`, `registry.npmjs.org`, `pypi.org`, `huggingface.co`, `pub.orcid.org`, `keybase.io` |
| `domain` | the domain with and without `www.`, `dns.google`, `crt.sh`, `data.iana.org`, and the domain's registry and registrar, such as `rdap.verisign.com` |
| `email` | `dns.google`, `raw.githubusercontent.com`, `gravatar.com`, `keys.openpgp.org`, and `api.github.com` for GitHub's no-reply addresses |
| `vin` | `vpic.nhtsa.dot.gov`, `api.nhtsa.gov` |
| `address` | `nominatim.openstreetmap.org`, `overpass-api.de`, `geocoding.geo.census.gov`, `api.opentopodata.org` in the US, `api.open-meteo.com` elsewhere |

DNS can't pass through a proxy. Behind one, `open-lookup` asks Google's public DNS over HTTPS instead, so Google sees the domain names that you look up. If `dns.google` is blocked, it asks the DNS of your network.

## Responsible use & limits

- **Public sources only:** `open-lookup` queries official public registries, DNS/RDAP, open platform APIs, and local files. It does not query breach dumps, private accounts, or hidden data.
- **No resident scraping:** `address` returns place, geography, elevation, census tract, and nearby public features only.
- **Not a consumer reporting agency:** Do not use `open-lookup` or DeepSearch for employment, housing, credit, or insurance decisions.
- **Polite requests:** Requests identify themselves with a descriptive `User-Agent` and bounded timeouts.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
node dist/cli.js doctor
```

## License

[MIT](./LICENSE) — built and maintained by [DeepSearch](https://deepsearch.app).
