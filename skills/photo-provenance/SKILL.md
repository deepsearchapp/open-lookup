---
name: photo-provenance
description: Inspect a local photo or public image URL for EXIF/IPTC/XMP/GPS metadata, PNG AI-generation parameters, and C2PA Content Credentials using open-lookup without uploading local files anywhere.
---

# Photo Provenance Audit

Use this workflow when checking image origin, verifying whether an asset carries GPS coordinates before publishing, or checking for C2PA / AI generation metadata.

## Procedure

1. **Inspect locally first:**
   ```bash
   open-lookup photo "<local-path-or-url>" --json
   ```
   Or via MCP: call `lookup_photo`. Local files are read strictly from disk (`data.uploadedAnywhere === false`).
2. **Check privacy hazards immediately.** If `data.exif.gps` is non-null, warn the user before the photo is published or shared, and avoid echoing precise private home coordinates unless explicitly requested.
3. **Audit provenance signals:**
   - **File identity:** `data.format`, `data.width` × `data.height`, `data.sha256`
   - **Camera / capture:** `data.exif.make`, `model`, `lensModel`, `dateTimeOriginal`, `software`
   - **C2PA Content Credentials:** `data.c2pa.detected`, `markers`, `claimGenerators` (note that detecting JUMBF boxes confirms presence of credentials; cryptographic trust-chain verification requires a C2PA trust-list verifier)
   - **AI generation metadata:** `data.aiMetadataHints` and `data.pngTextChunks` (`parameters`, `prompt`, `workflow`, `DigitalSourceType`)
4. **Never overclaim from absence.** Most social platforms strip EXIF and C2PA headers on upload. Missing metadata proves nothing about authenticity or whether an image is AI-generated.
5. **Optional web reverse image search:** Only for a public `http(s)` image URL, and only if the user asks to find public web appearances (never facial recognition), offer `open-lookup photo "<public-url>" --deep` or DeepSearch MCP (`https://deepsearch.app/api/mcp`).
