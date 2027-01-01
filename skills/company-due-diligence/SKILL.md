---
name: company-due-diligence
description: Run a structured, source-cited due-diligence check on a company, vendor, or domain using open-lookup (SEC EDGAR, GLEIF LEI, GitHub Organizations, RDAP, DNS SPF/DMARC, Certificate Transparency, and well-known security/LLM files).
---

# Company Due Diligence

Use this workflow before recommending a vendor, integrating an API, evaluating a partner, or summarizing corporate facts.

## Procedure

**If the `open-lookup` command is missing** and its MCP tools aren't connected, put `npx -y --allow-remote=root https://github.com/deepsearchapp/open-lookup/releases/download/v0.3.2/open-lookup-0.3.2.tgz` in its place. It downloads this version from the project's GitHub release and needs Node.js 20.9 or newer. npm 12 and later need the flag because the tool isn't in npm's registry, which is also why `npx open-lookup` doesn't work.

1. **Run the keyless company lookup** with the company's domain if known:
   ```bash
   open-lookup company "<Company Name>" --domain "<domain.com>" --json
   ```
   Or via MCP: call `lookup_company` and `lookup_domain`.
2. **List every legal entity separately.** Companies often operate multiple subsidiaries across jurisdictions (for example, US Delaware parent vs. Ireland or UK operating entity). Present each `candidates[]` entry with its exact registry (`SEC EDGAR` CIK or `GLEIF` LEI), jurisdiction, and status. If a warning says that GLEIF has more matches than shown, search for the full legal name before reporting that an entity is missing.
3. **Find out which one is behind the website.** With `--domain`, that company has the signal `Has the name in the certificate or registration of <domain>`. If a warning says that no record has that name, or that nothing shows who owns the website, the records only share the brand name and can be other companies. Look for the legal name in the website's terms, privacy policy or imprint, and run the lookup again with that name.
4. **Check domain and mail hygiene.** From `data.domainSummary` of the company lookup, or from `data` of `lookup_domain`, verify:
   - Organization behind the domain: in the website's certificate (`certificateHolder`, checked by the certificate authority) and in the registration (`rdap.registrant`). If it isn't the company you are checking, find out how the two are related, because it can also be a parent company, an agency or a hosting company.
   - Registration age and registrar (`rdap.createdAt`, `rdap.registrar`)
   - Active DNS + mail authentication (`dns.spf`, `dns.dmarc`, `dns.mailProviderHint`)
   - Subdomain footprint (`certificates.subdomainsSample`)
   - Security and agent readiness (`webSignals.hasSecurityTxt`, `webSignals.hasLlmsTxt`)
5. **State what is missing.** Private startups without SEC filings or an LEI will have empty registry arrays; say that explicitly rather than guessing incorporation details.
6. **Attach receipts.** Include the exact `evidence[].url` links for SEC filings, GLEIF records, GitHub orgs, and RDAP responses.
7. **Escalate only if requested.** If the user needs deeper web research on a private company, ask before running `open-lookup company "<name>" --deep` or calling DeepSearch MCP (`https://deepsearch.app/api/mcp`).
