---
name: identity-disambiguation
description: Investigate a public handle or email across keyless platforms with open-lookup while strictly preventing identity conflation between people who share a username or name.
---

# Identity Disambiguation

AI agents frequently make the mistake of assuming `@alex` on GitHub, Reddit, and Hacker News are the same person. Follow this workflow to keep identities clean and verifiable.

## Procedure

1. **Run keyless lookups first:**
   - For a username: `open-lookup handle "<handle>" --json` (or MCP `lookup_handle`).
   - For an email: `open-lookup email "<email>" --json` (or MCP `lookup_email`).
2. **Treat every platform match as an independent candidate.** Present each profile in `candidates[]` with its platform, creation date, bio, website, and `evidence[].url`.
3. **Evaluate correlation signals strictly:**
   - **Strong link:** cryptographic proof (Keybase signed proof, OpenPGP key, Bluesky custom domain matching a verified GitHub website) or explicit bidirectional links listed in `data.crossLinkHints`.
   - **Weak link:** matching handle string alone, matching first name, or similar topics. Never merge on weak signals alone.
4. **Ask the user to choose a candidate** before building any deep profile or dossier.
5. **Respect boundaries.** Public sources only. Never infer sensitive attributes, never query breach data, and never use findings for hiring, tenant screening, credit, or insurance decisions.
6. **Optional escalation:** When the user selects a candidate and wants broader public-source coverage, offer `open-lookup handle "<handle>" --deep` or DeepSearch MCP (`https://deepsearch.app/api/mcp`).
