import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import exifr from "exifr";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchBytes, nowIso, sha256Hex } from "../core/http.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupResult,
  type PhotoLookupOptions,
} from "../types.js";

export interface PhotoLookupData {
  sourceType: "local-file" | "remote-url";
  uploadedAnywhere: false;
  byteLength: number;
  sha256: string;
  format: string;
  width: number | null;
  height: number | null;
  c2pa: {
    detected: boolean;
    markers: string[];
    claimGenerators: string[];
  };
  aiMetadataHints: Record<string, string>;
  exif: {
    make: string | null;
    model: string | null;
    lensModel: string | null;
    software: string | null;
    dateTimeOriginal: string | null;
    modifyDate: string | null;
    artist: string | null;
    copyright: string | null;
    gps: {
      latitude: number;
      longitude: number;
      altitude: number | null;
    } | null;
  };
  pngTextChunks: Record<string, string>;
}

export function detectImageFormat(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "png";
  }
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 4) === "WEBP"
  ) {
    return "webp";
  }
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")) {
    return "gif";
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return "tiff";
  }
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4).toLowerCase();
    if (brand.startsWith("avi")) return "avif";
    if (brand.startsWith("hei") || brand.startsWith("mif")) return "heic";
    return `isobmff(${brand})`;
  }
  return "unknown";
}

export function parseImageDimensions(bytes: Uint8Array, format: string): { width: number | null; height: number | null } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (format === "png" && bytes.length >= 24) {
      return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
    }
    if (format === "gif" && bytes.length >= 10) {
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    }
    if (format === "jpeg") {
      let offset = 2;
      while (offset + 4 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = bytes[offset + 1]!;
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const size = view.getUint16(offset + 2, false);
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          if (offset + 9 <= bytes.length) {
            return {
              height: view.getUint16(offset + 5, false),
              width: view.getUint16(offset + 7, false),
            };
          }
        }
        if (size < 2) break;
        offset += 2 + size;
      }
    }
    if (format === "webp" && bytes.length >= 30) {
      const chunk = ascii(bytes, 12, 4);
      if (chunk === "VP8X" && bytes.length >= 30) {
        const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
        const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
        return { width: w, height: h };
      }
      if (chunk === "VP8 " && bytes.length >= 30) {
        return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      }
      if (chunk === "VP8L" && bytes.length >= 25) {
        const b0 = bytes[21]!;
        const b1 = bytes[22]!;
        const b2 = bytes[23]!;
        const b3 = bytes[24]!;
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width, height };
      }
    }
  } catch {
    return { width: null, height: null };
  }
  return { width: null, height: null };
}

export function extractPngTextChunks(bytes: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  if (detectImageFormat(bytes) !== "png") return out;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = ascii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > bytes.length) break;

    if (type === "tEXt") {
      const chunkBytes = bytes.subarray(dataStart, dataEnd);
      const sep = chunkBytes.indexOf(0);
      if (sep > 0) {
        const key = new TextDecoder("latin1").decode(chunkBytes.subarray(0, sep));
        const val = new TextDecoder("latin1").decode(chunkBytes.subarray(sep + 1));
        out[key] = val.slice(0, 600);
      }
    } else if (type === "iTXt") {
      const chunkBytes = bytes.subarray(dataStart, dataEnd);
      const sep = chunkBytes.indexOf(0);
      if (sep > 0 && sep + 3 < chunkBytes.length) {
        const key = new TextDecoder("latin1").decode(chunkBytes.subarray(0, sep));
        const compressionFlag = chunkBytes[sep + 1];
        if (compressionFlag === 0) {
          // skip compressionFlag, compressionMethod, languageTag\0, translatedKeyword\0
          let cursor = sep + 3;
          const langEnd = chunkBytes.indexOf(0, cursor);
          if (langEnd >= 0) {
            const transEnd = chunkBytes.indexOf(0, langEnd + 1);
            if (transEnd >= 0) {
              const val = new TextDecoder("utf-8", { fatal: false }).decode(chunkBytes.subarray(transEnd + 1));
              out[key] = val.slice(0, 600);
            }
          }
        }
      }
    }
    offset = dataEnd + 4; // skip CRC
  }
  return out;
}

export function detectC2paMarkers(bytes: Uint8Array): {
  detected: boolean;
  markers: string[];
  claimGenerators: string[];
} {
  // Scan Latin-1 representation for JUMBF / C2PA signatures (c2pa, jumb, c2ma, c2cs, caBX)
  const sample = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4 * 1024 * 1024))).toString("latin1");
  const markerDefs = ["c2pa", "jumb", "c2ma", "c2cs", "c2cl", "caBX", "urn:uuid:63327061"];
  const found: string[] = [];
  for (const marker of markerDefs) {
    if (sample.includes(marker)) found.push(marker);
  }
  const detected = found.includes("c2pa") || found.includes("caBX") || (found.includes("jumb") && (found.includes("c2ma") || found.includes("c2cs")));

  const claimGenerators = new Set<string>();
  if (detected) {
    const regex = /claim_generator[^\x20-\x7e]{0,8}([\x20-\x7e]{3,80})/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(sample)) !== null && claimGenerators.size < 5) {
      const cleaned = match[1]!.replace(/[^\x20-\x7e]/g, "").trim();
      if (cleaned.length >= 3) claimGenerators.add(cleaned);
    }
  }

  return {
    detected,
    markers: found,
    claimGenerators: [...claimGenerators],
  };
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let s = "";
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    s += String.fromCharCode(bytes[offset + i]!);
  }
  return s;
}

function toIsoOrString(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function asCleanString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

export async function lookupPhoto(
  target: string,
  options: PhotoLookupOptions = {},
): Promise<LookupResult<PhotoLookupData>> {
  const startedAt = Date.now();
  const collector = new EvidenceCollector();
  const trimmed = target.trim();
  const isRemote = /^https?:\/\//i.test(trimmed);
  const warnings: string[] = [];
  const unknowns: string[] = [
    "Absence of EXIF or C2PA metadata does not prove an image is authentic or unedited — most social platforms strip metadata on upload.",
    "Local photo inspection checks binary metadata only; it does not run web-wide reverse image search.",
  ];

  let bytes: Uint8Array;
  let canonicalUrl: string;
  let label: string;
  let fetchReceiptId: string;

  if (isRemote) {
    if (options.allowRemote === false) {
      throw new Error("Remote URL fetching is disabled (allowRemote=false).");
    }
    collector.recordQuery("photo-http-fetch");
    try {
      const res = await fetchBytes(trimmed, {
        ...options,
        maxBytes: options.maxBytes ?? 15 * 1024 * 1024,
      });
      if (!res.ok) {
        collector.recordFailure("photo-http-fetch", `HTTP ${res.status}`);
        throw new Error(`Failed to fetch image URL (HTTP ${res.status}).`);
      }
      collector.recordSuccess("photo-http-fetch");
      bytes = res.bytes;
      canonicalUrl = res.finalUrl;
      label = basename(new URL(res.finalUrl).pathname) || res.finalUrl;
      fetchReceiptId = collector.add({
        source: "photo-http-fetch",
        url: res.finalUrl,
        fetchedAt: res.fetchedAt,
        method: "http-get",
        status: res.status,
        sha256: res.sha256,
        confidence: "verified",
        excerpt: `Fetched ${bytes.byteLength} bytes (${res.contentType || "unknown content-type"})`,
      });
    } catch (err) {
      collector.recordFailure("photo-http-fetch", errorMessage(err));
      return capEvidence({
        schemaVersion: SCHEMA_VERSION,
        kind: "photo",
        query: target,
        normalizedQuery: trimmed,
        retrievedAt: nowIso(),
        mode: "free-public",
        status: "error",
        summary: `Could not fetch remote image: ${errorMessage(err)}`,
        candidates: [],
        data: emptyPhotoData("remote-url"),
        warnings,
        unknowns,
        evidence: collector.list(),
        meta: collector.meta(startedAt),
      }, options.maxEvidence);
    }
  } else {
    const absPath = resolve(trimmed);
    collector.recordQuery("photo-local-file");
    try {
      const info = await stat(absPath);
      if (!info.isFile()) {
        throw new Error("Target path is not a regular file.");
      }
      const buf = await readFile(absPath);
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      canonicalUrl = `file://${absPath}`;
      label = basename(absPath);
      collector.recordSuccess("photo-local-file");
      fetchReceiptId = collector.add({
        source: "photo-local-file",
        url: canonicalUrl,
        fetchedAt: nowIso(),
        method: "local",
        sha256: sha256Hex(bytes),
        confidence: "official",
        excerpt: `Read ${bytes.byteLength} bytes locally (never uploaded)`,
      });
    } catch (err) {
      collector.recordFailure("photo-local-file", errorMessage(err));
      return capEvidence({
        schemaVersion: SCHEMA_VERSION,
        kind: "photo",
        query: target,
        normalizedQuery: absPath,
        retrievedAt: nowIso(),
        mode: "free-public",
        status: "error",
        summary: `Could not read local image file "${trimmed}": ${errorMessage(err)}`,
        candidates: [],
        data: emptyPhotoData("local-file"),
        warnings,
        unknowns,
        evidence: collector.list(),
        meta: collector.meta(startedAt),
      }, options.maxEvidence);
    }
  }

  const sha256 = sha256Hex(bytes);
  const format = detectImageFormat(bytes);
  const dims = parseImageDimensions(bytes, format);
  const pngTextChunks = extractPngTextChunks(bytes);
  const c2pa = detectC2paMarkers(bytes);

  collector.recordQuery("exifr-local");
  let rawExif: Record<string, unknown> | null = null;
  try {
    const parsed = await exifr.parse(bytes, {
      tiff: true,
      exif: true,
      gps: true,
      xmp: true,
      iptc: true,
      icc: false,
    });
    if (parsed && typeof parsed === "object") {
      rawExif = parsed as Record<string, unknown>;
    }
    collector.recordSuccess("exifr-local");
  } catch (err) {
    collector.recordFailure("exifr-local", errorMessage(err));
  }

  const latitude = typeof rawExif?.latitude === "number" ? rawExif.latitude : null;
  const longitude = typeof rawExif?.longitude === "number" ? rawExif.longitude : null;
  const altitude = typeof rawExif?.GPSAltitude === "number" ? rawExif.GPSAltitude : null;

  const exifData: PhotoLookupData["exif"] = {
    make: asCleanString(rawExif?.Make),
    model: asCleanString(rawExif?.Model),
    lensModel: asCleanString(rawExif?.LensModel),
    software: asCleanString(rawExif?.Software) ?? asCleanString(rawExif?.CreatorTool),
    dateTimeOriginal: toIsoOrString(rawExif?.DateTimeOriginal ?? rawExif?.CreateDate),
    modifyDate: toIsoOrString(rawExif?.ModifyDate),
    artist: asCleanString(rawExif?.Artist) ?? asCleanString(rawExif?.Creator),
    copyright: asCleanString(rawExif?.Copyright),
    gps:
      latitude !== null && longitude !== null
        ? { latitude, longitude, altitude }
        : null,
  };

  const aiMetadataHints: Record<string, string> = {};
  for (const [k, v] of Object.entries(pngTextChunks)) {
    const lower = k.toLowerCase();
    if (
      lower === "parameters" ||
      lower === "prompt" ||
      lower === "workflow" ||
      lower.includes("ai") ||
      lower.includes("midjourney") ||
      lower.includes("software") ||
      lower.includes("description") ||
      lower.includes("digital")
    ) {
      aiMetadataHints[k] = v;
    }
  }
  if (rawExif) {
    const digitalSourceType = asCleanString(rawExif.DigitalSourceType);
    if (digitalSourceType) {
      aiMetadataHints.DigitalSourceType = digitalSourceType;
    }
    if (exifData.software && /midjourney|dall-?e|stable diffusion|comfyui|firefly|imagen|flux|photoshop/i.test(exifData.software)) {
      aiMetadataHints.Software = exifData.software;
    }
  }

  if (exifData.gps) {
    warnings.push(
      `Embedded GPS coordinates detected (${exifData.gps.latitude.toFixed(5)}, ${exifData.gps.longitude.toFixed(5)}). Avoid sharing raw coordinates if this is a private photo.`,
    );
  }
  if (c2pa.detected) {
    warnings.push("C2PA Content Credentials JUMBF box detected. Cryptographic signature verification requires a C2PA trust-list verifier (e.g. contentcredentials.org/verify).");
  }

  const hasMeaningfulExif = Boolean(
    exifData.make ||
      exifData.model ||
      exifData.lensModel ||
      exifData.software ||
      exifData.dateTimeOriginal ||
      exifData.modifyDate ||
      exifData.artist ||
      exifData.copyright ||
      exifData.gps,
  );

  const metaEvId = collector.add({
    source: "photo-local-metadata",
    url: canonicalUrl,
    fetchedAt: nowIso(),
    method: "local",
    sha256,
    confidence: "verified",
    excerpt: `${format.toUpperCase()} ${dims.width ?? "?"}x${dims.height ?? "?"}, EXIF=${hasMeaningfulExif ? "present" : "none"}, C2PA=${c2pa.detected ? "detected" : "none"}`,
  });

  const signals: string[] = [
    `${format.toUpperCase()}${dims.width && dims.height ? ` ${dims.width}×${dims.height}` : ""} (${bytes.byteLength} bytes)`,
    `SHA-256: ${sha256.slice(0, 16)}…`,
  ];
  if (exifData.make || exifData.model) {
    signals.push(`Camera: ${[exifData.make, exifData.model].filter(Boolean).join(" ")}`);
  }
  if (exifData.dateTimeOriginal) signals.push(`Captured: ${exifData.dateTimeOriginal}`);
  if (exifData.software) signals.push(`Software: ${exifData.software}`);
  if (exifData.gps) signals.push(`GPS: ${exifData.gps.latitude.toFixed(5)}, ${exifData.gps.longitude.toFixed(5)}`);
  if (c2pa.detected) signals.push(`C2PA Content Credentials detected (${c2pa.markers.join(", ")})`);
  if (Object.keys(aiMetadataHints).length > 0) {
    signals.push(`Generation/editing metadata hints: ${Object.keys(aiMetadataHints).join(", ")}`);
  }

  const candidate: CandidateIdentity = {
    id: `photo:${sha256.slice(0, 16)}`,
    label,
    kind: "photo",
    confidence: 0.99,
    summary: signals.slice(0, 4).join(" · "),
    identifiers: {
      format,
      width: dims.width,
      height: dims.height,
      byteLength: bytes.byteLength,
      sha256,
      hasExif: hasMeaningfulExif,
      hasGps: Boolean(exifData.gps),
      hasC2pa: c2pa.detected,
    },
    signals,
    evidenceIds: [fetchReceiptId, metaEvId],
    url: isRemote ? canonicalUrl : undefined,
  };

  return capEvidence({
    schemaVersion: SCHEMA_VERSION,
    kind: "photo",
    query: target,
    normalizedQuery: canonicalUrl,
    retrievedAt: nowIso(),
    mode: "free-public",
    status: "ok",
    summary: `${label}: ${format.toUpperCase()} ${dims.width ?? "?"}×${dims.height ?? "?"}, EXIF ${hasMeaningfulExif ? "found" : "none"}, C2PA ${c2pa.detected ? "detected" : "not detected"}, GPS ${exifData.gps ? "present" : "none"}.`,
    candidates: [candidate],
    data: {
      sourceType: isRemote ? "remote-url" : "local-file",
      uploadedAnywhere: false,
      byteLength: bytes.byteLength,
      sha256,
      format,
      width: dims.width,
      height: dims.height,
      c2pa,
      aiMetadataHints,
      exif: exifData,
      pngTextChunks,
    },
    warnings,
    unknowns,
    evidence: collector.list(),
    escalation: buildEscalationHint({
      reason: "To find where a public image appears across the open web, escalate to DeepSearch reverse image search (public appearances only, never facial recognition).",
      command: isRemote ? `open-lookup photo "${canonicalUrl}" --deep` : `open-lookup photo "<public-image-url>" --deep`,
    }),
    meta: collector.meta(startedAt),
  }, options.maxEvidence);
}

function emptyPhotoData(sourceType: "local-file" | "remote-url"): PhotoLookupData {
  return {
    sourceType,
    uploadedAnywhere: false,
    byteLength: 0,
    sha256: "",
    format: "unknown",
    width: null,
    height: null,
    c2pa: { detected: false, markers: [], claimGenerators: [] },
    aiMetadataHints: {},
    exif: {
      make: null,
      model: null,
      lensModel: null,
      software: null,
      dateTimeOriginal: null,
      modifyDate: null,
      artist: null,
      copyright: null,
      gps: null,
    },
    pngTextChunks: {},
  };
}
