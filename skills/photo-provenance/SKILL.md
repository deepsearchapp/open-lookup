---
name: photo-provenance
description: Inspect a local photo or public image URL for EXIF/IPTC/XMP/GPS metadata, PNG AI-generation parameters, and C2PA Content Credentials using open-lookup without uploading local files anywhere.
---

# Photo Provenance Audit

Use this workflow when checking image origin, verifying whether an asset carries GPS coordinates before publishing, or checking for C2PA / AI generation metadata.

## Procedure

**If the `open-lookup` command is missing** and its MCP tools aren't connected, put `npx -y --allow-remote=root https://github.com/deepsearchapp/open-lookup/releases/download/v0.3.2/open-lookup-0.3.2.tgz` in its place. It downloads this version from the project's GitHub release and needs Node.js 20.9 or newer. npm 12 and later need the flag because the tool isn't in npm's registry, which is also why `npx open-lookup` doesn't work.

1. **Inspect locally first:**
   ```bash
   open-lookup photo "<local-path-or-url>" --json
   ```
   Or via MCP: call `lookup_photo`. Local files are read strictly from disk (`data.uploadedAnywhere === false`).
2. **Say what the photo gives away before it is published or shared:**
   - **Location:** `data.exif.gps` holds exact coordinates and `data.exif.place` a place name. Warn the user, and don't repeat exact coordinates of a private place unless they ask. If `status` is `partial`, some metadata could not be read: say that the file may still hold a location.
   - **Video:** If `data.hasVideo` is true, the file also holds a short video, which can have sound.
   - **The picture itself:** The tool only reads metadata. Look at the picture for faces, house numbers, license plates, screens, papers and reflections, or ask the user to do so.
3. **Clean a copy if the user wants to share it.** Keep the original. With ExifTool, this removes all metadata except the color profile and the rotation:
   ```bash
   exiftool -all= --icc_profile:all -tagsFromFile @ -orientation -o copy.jpg photo.jpg
   ```
   Run step 1 on the copy to confirm it. Samsung's HEIC motion photos keep their video, so save such a photo as a JPEG first. The command also removes the author, copyright, Content Credentials and AI labels, so ask before you clean a photo that should keep them. On an iPhone, the user can instead tap Options in the share sheet and turn off Location.
4. **Audit provenance signals:**
   - **File identity:** `data.format`, `data.width` × `data.height`, `data.sha256`
   - **Camera / capture:** `data.exif.make`, `model`, `lensModel`, `software`, `dateTimeOriginal` (when the photo was taken) and `createDate` (when the file was made). Dates are local time and have a UTC offset only if the file gives one.
   - **C2PA Content Credentials:** `data.c2pa.detected`, `claimGenerators` (what wrote the credentials), `softwareAgents` (what made or edited the image). They are read but not verified; cryptographic trust-chain verification requires a C2PA trust-list verifier.
   - **How it was made:** `data.digitalSourceTypes`, in IPTC's terms, such as `digitalCapture` or `trainedAlgorithmicMedia`.
   - **AI generation metadata:** `data.aiMetadataHints` holds the fields that name AI, such as `DigitalSourceType`, `C2PA`, or a generator's `parameters`, `prompt` and `workflow`. `AIGC` is the label that China requires: `Label` is 1 for made by AI, 2 for possibly and 3 for suspected.
5. **Never overclaim from absence.** Most social platforms strip EXIF and C2PA headers on upload. Missing metadata proves nothing about authenticity or whether an image is AI-generated.
6. **Optional web reverse image search:** Only for a public `http(s)` image URL, and only if the user asks to find public web appearances (never facial recognition), offer `open-lookup photo "<public-url>" --deep` or DeepSearch MCP (`https://deepsearch.app/api/mcp`).
