---
name: photo-provenance
description: Inspect a local photo or public image URL for EXIF/IPTC/XMP/GPS metadata, PNG AI-generation parameters, and C2PA Content Credentials using open-lookup without uploading local files anywhere.
---

# Photo Provenance Audit

Use this workflow when checking image origin, verifying whether an asset carries GPS coordinates before publishing, or checking for C2PA / AI generation metadata.

## Procedure

**If the `open-lookup` command is missing** and its MCP tools aren't connected, put `npx -y --allow-remote=root https://github.com/deepsearchapp/open-lookup/releases/download/v0.2.3/open-lookup-0.2.3.tgz` in its place. This needs Node.js 20.9 or newer. The tool isn't on npm, so `npx open-lookup` doesn't work.

1. **Inspect locally first:**
   ```bash
   open-lookup photo "<local-path-or-url>" --json
   ```
   Or via MCP: call `lookup_photo`. Local files are read strictly from disk (`data.uploadedAnywhere === false`).
2. **Check privacy hazards immediately.** If `data.exif.gps` is non-null, warn the user before the photo is published or shared, and avoid echoing precise private home coordinates unless explicitly requested. If `status` is `partial`, some metadata could not be read: say that the file may still hold a location.
3. **Audit provenance signals:**
   - **File identity:** `data.format`, `data.width` × `data.height`, `data.sha256`
   - **Camera / capture:** `data.exif.make`, `model`, `lensModel`, `software`, `dateTimeOriginal` (when the photo was taken) and `createDate` (when the file was made). Dates are local time and have a UTC offset only if the file gives one.
   - **C2PA Content Credentials:** `data.c2pa.detected`, `claimGenerators` (what wrote the credentials), `softwareAgents` (what made or edited the image). They are read but not verified; cryptographic trust-chain verification requires a C2PA trust-list verifier.
   - **How it was made:** `data.digitalSourceTypes`, in IPTC's terms, such as `digitalCapture` or `trainedAlgorithmicMedia`.
   - **AI generation metadata:** `data.aiMetadataHints` holds the fields that name AI, such as `DigitalSourceType`, `C2PA`, or a generator's `parameters`, `prompt` and `workflow`. `AIGC` is the label that China requires: `Label` is 1 for made by AI, 2 for possibly and 3 for suspected.
4. **Never overclaim from absence.** Most social platforms strip EXIF and C2PA headers on upload. Missing metadata proves nothing about authenticity or whether an image is AI-generated.
5. **Optional web reverse image search:** Only for a public `http(s)` image URL, and only if the user asks to find public web appearances (never facial recognition), offer `open-lookup photo "<public-url>" --deep` or DeepSearch MCP (`https://deepsearch.app/api/mcp`).
