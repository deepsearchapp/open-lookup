import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import exifr from "exifr";
import { readContentCredentials } from "../core/content-credentials.js";
import { buildEscalationHint, EvidenceCollector, capEvidence } from "../core/evidence.js";
import { errorMessage, fetchBytes, nowIso, sha256Hex } from "../core/http.js";
import { detectImageFormat, readImageFile, type ImageFile } from "../core/image-file.js";
import {
  SCHEMA_VERSION,
  type CandidateIdentity,
  type LookupResult,
  type PhotoLookupOptions,
} from "../types.js";

export { detectImageFormat } from "../core/image-file.js";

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
    /** The tools named in the recorded actions. */
    softwareAgents: string[];
  };
  /** What the file's own metadata says it is, in IPTC's terms, such as "digitalCapture" or "trainedAlgorithmicMedia". */
  digitalSourceTypes: string[];
  /** Metadata that says the image was made or edited with AI, by field. */
  aiMetadataHints: Record<string, string>;
  exif: {
    make: string | null;
    model: string | null;
    lensModel: string | null;
    software: string | null;
    /** When the photo was taken, in local time. The UTC offset is there only if the file has one. */
    dateTimeOriginal: string | null;
    /** When this file was made or digitized. */
    createDate: string | null;
    modifyDate: string | null;
    artist: string | null;
    copyright: string | null;
    /** Where the photo was taken, from its own metadata or else from the video of a motion photo. */
    gps: {
      latitude: number;
      longitude: number;
      altitude: number | null;
    } | null;
    /** The place that the metadata names, such as "Mala Strana, Praha 1, Česká republika". */
    place: string | null;
  };
  /** The file of a motion photo also holds a short video, which can have sound. */
  hasVideo: boolean;
  pngTextChunks: Record<string, string>;
}

export function parseImageDimensions(bytes: Uint8Array, format: string): { width: number | null; height: number | null } {
  const { width, height } = readImageFile(bytes, format);
  return { width, height };
}

export function extractPngTextChunks(bytes: Uint8Array): Record<string, string> {
  return readImageFile(bytes).text;
}

export function detectC2paMarkers(bytes: Uint8Array): PhotoLookupData["c2pa"] {
  return readC2pa(readImageFile(bytes).c2pa).c2pa;
}

function readC2pa(store: Uint8Array | null) {
  const raw = Buffer.from(store ?? []).toString("latin1");
  const { claimGenerators, softwareAgents, descriptions, digitalSourceTypes } = readContentCredentials(store ?? new Uint8Array());
  const markers = ["c2pa", "jumb", "c2ma", "c2cs", "c2cl"].filter((marker) => raw.includes(marker));
  return { c2pa: { detected: store !== null, markers, claimGenerators, softwareAgents }, descriptions, digitalSourceTypes };
}

type Tags = Record<string, unknown>;

/** IPTC's names for images made with, edited with or partly made of generative AI. */
const AI_SOURCE_TYPES = ["trainedAlgorithmicMedia", "compositeWithTrainedAlgorithmicMedia", "compositeSynthetic"];
const AI_NAME = /\b(?:midjourney|dall[-·.]?e|stable[ -]diffusion|comfyui|novelai|invokeai|openai|google ai|black forest labs|dreamina|ai[ -]generated)\b/i;
const AI_SOFTWARE = new RegExp(`${AI_NAME.source}|\\b(?:firefly|imagen|flux)\\b`, "i");
const AI_TEXT_CHUNKS = ["parameters", "prompt", "workflow", "invokeai_metadata", "sd-metadata", "dream", "aigc"];

async function readMetadata(file: ImageFile): Promise<
  Pick<PhotoLookupData, "c2pa" | "exif" | "digitalSourceTypes" | "aiMetadataHints"> & { unread: string[] }
> {
  const unread = file.problem ? [file.problem] : [];
  const options = { mergeOutput: false, reviveValues: false, userComment: true, xmp: false, iptc: false };
  const decode = async (name: "exif" | "xmp" | "iptc"): Promise<Tags> => {
    const block = file[name];
    if (!block) return {};
    try {
      const tags: Tags = (await (name === "exif" ? exifr.parse(block, options) : exifr.sidecar(block, {}, name))) ?? {};
      if (Array.isArray(tags.errors)) unread.push(`${name}: ${tags.errors.map(errorMessage).join("; ").slice(0, 200)}`);
      return tags;
    } catch (error) {
      unread.push(`${name}: ${errorMessage(error).slice(0, 200)}`);
      return {};
    }
  };

  const tiff = (await decode("exif")) as Record<string, Tags | undefined>;
  const { ifd0 = {}, exif = {}, gps = {} } = tiff;
  const xmp: Tags = Object.assign({}, ...Object.values(await decode("xmp")));
  const xmpText = (name: string) => unescapeXml(plainText(xmp[name]));
  const iptc = await decode("iptc");
  const { text } = file;

  const { c2pa, descriptions, digitalSourceTypes: signedTypes } = readC2pa(file.c2pa);
  const xmpTypes = ["DigitalSourceType", "DigitalSourceFileType"].flatMap((name) => xmpText(name)?.split("/").pop() ?? []);
  const isAi = (type: string) => AI_SOURCE_TYPES.includes(type);
  const aiMetadataHints: Record<string, string> = {};
  const hint = (name: string, value: string | null, pattern: RegExp) => {
    if (value && pattern.test(value)) aiMetadataHints[name] ??= value.slice(0, 600);
  };
  for (const [keyword, value] of Object.entries(text)) {
    if (AI_TEXT_CHUNKS.includes(keyword.toLowerCase())) aiMetadataHints[keyword] = value;
  }
  if (xmpTypes.some(isAi)) aiMetadataHints.DigitalSourceType = [...new Set(xmpTypes.filter(isAi))].join(", ");
  const signedAi = [
    ...signedTypes.filter(isAi),
    ...descriptions.filter((description) => AI_NAME.test(description)),
    ...[...c2pa.softwareAgents, ...c2pa.claimGenerators].filter((tool) => AI_SOFTWARE.test(tool)),
  ];
  if (signedAi.length > 0) aiMetadataHints.C2PA = [...new Set(signedAi)].join(", ");
  // The label that China requires in AI images is an XMP property, a PNG text chunk or an Exif comment.
  hint("AIGC", xmpText("AIGC"), /./);
  hint("Software", plainText(ifd0.Software), AI_SOFTWARE);
  hint("Software", plainText(text.Software), AI_SOFTWARE);
  hint("Software", xmpText("CreatorTool"), AI_SOFTWARE);
  hint("Make", plainText(ifd0.Make), AI_NAME);
  hint("Credit", xmpText("Credit"), AI_NAME);
  hint("Source", plainText(text.Source), AI_NAME);
  hint("Description", plainText(text.Description), /\bJob ID: [0-9a-f]{8}-/);
  hint("UserComment", userComment(tiff.userComment ?? ifd0[0x9286]), new RegExp(`"AIGC"\\s*:|\\bSteps: \\d+, |${AI_NAME.source}`, "i"));

  return {
    c2pa,
    exif: {
      make: plainText(ifd0.Make) ?? xmpText("Make"),
      model: plainText(ifd0.Model) ?? xmpText("Model"),
      lensModel: plainText(exif.LensModel) ?? xmpText("LensModel"),
      software: plainText(ifd0.Software) ?? plainText(text.Software) ?? xmpText("CreatorTool"),
      dateTimeOriginal:
        isoDate(exif.DateTimeOriginal, exif.OffsetTimeOriginal) ?? isoDate(xmp.DateTimeOriginal) ?? isoDate(xmp.DateCreated),
      createDate: isoDate(exif.CreateDate, exif.OffsetTimeDigitized) ?? isoDate(xmp.CreateDate),
      modifyDate: isoDate(ifd0.ModifyDate, exif.OffsetTime) ?? isoDate(xmp.ModifyDate),
      artist: plainText(ifd0.Artist) ?? xmpText("creator") ?? plainText(iptc.Byline) ?? plainText(text.Author),
      copyright: plainText(ifd0.Copyright) ?? xmpText("rights") ?? plainText(iptc.CopyrightNotice) ?? plainText(text.Copyright),
      gps: exifPosition(gps) ?? xmpPosition(xmp) ?? videoPosition(file.video?.location),
      place: placeName(["Location", "City", "State", "Country"].map(xmpText)) ?? placeName([iptc.Sublocation, iptc.City, iptc.State, iptc.Country].map(plainText)),
    },
    digitalSourceTypes: [...new Set([...xmpTypes, ...signedTypes])],
    aiMetadataHints,
    unread,
  };
}

/** The text of a metadata value. Some cameras leave old data after the NUL that ends it. */
function plainText(value: unknown): string | null {
  if (Array.isArray(value)) return value.map(plainText).filter(Boolean).join(", ") || null;
  if (value && typeof value === "object") return plainText((value as Tags).value);
  if (typeof value !== "string" && typeof value !== "number") return null;
  return String(value).split("\0")[0]!.trim() || null;
}

function placeName(parts: Array<string | null>): string | null {
  return [...new Set(parts.filter(Boolean))].join(", ") || null;
}

/** XMP is XML, and exifr leaves its escapes in the text. */
function unescapeXml(value: string | null): string | null {
  const names: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return (
    value?.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));/gi, (escape, decimal, hex, name) => {
      const code = decimal ? Number(decimal) : parseInt(hex, 16);
      return names[name] ?? (code <= 0x10ffff ? String.fromCodePoint(code) : escape);
    }) ?? null
  );
}

/** An Exif comment starts with eight bytes that name its encoding. */
function userComment(value: unknown): string | null {
  if (!(value instanceof Uint8Array)) return plainText(value);
  const text = value.subarray(8);
  const isUtf16 = Buffer.from(value.subarray(0, 7)).toString("latin1") === "UNICODE";
  return plainText(new TextDecoder(isUtf16 ? (text[0] === 0 ? "utf-16be" : "utf-16le") : "utf-8").decode(text));
}

/** Writes a metadata date as ISO 8601. It is local time, so it gets a UTC offset only if the file has one. */
function isoDate(value: unknown, offset?: unknown): string | null {
  const raw = plainText(Array.isArray(value) ? value[0] : value);
  if (!raw || !/[1-9]/.test(raw)) return null;
  const match = raw.match(/^(\d{4})[-:/.](\d\d)[-:/.](\d\d)(?:[T ]+(\d\d:\d\d(?::\d\d)?)(?:\.\d+)?\s*(Z|[+-]\d\d:\d\d)?)?$/);
  if (!match) return raw;
  const [, year, month, day, time, zone = plainText(offset)?.match(/^(?:Z|[+-]\d\d:\d\d)$/)?.[0] ?? ""] = match;
  const date = `${year}-${month}-${day}`;
  if (new Date(`${date}T${time ?? "00:00"}Z`).toJSON()?.slice(0, 10) !== date) return raw;
  return time ? `${date}T${time}${zone}` : date;
}

type Position = NonNullable<PhotoLookupData["exif"]["gps"]>;

/** Cameras without a fix leave the coordinates empty or at zero. */
function position(latitude: number, longitude: number, altitude: number): Position | null {
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) || (latitude === 0 && longitude === 0)) return null;
  return { latitude, longitude, altitude: Number.isFinite(altitude) ? altitude : null };
}

function exifPosition(gps: Tags): Position | null {
  // Exif 3 added 2 and 3, which measure from the sea level instead of the ellipsoid.
  const isBelowSea = [1, 3].includes(Number(gps.GPSAltitudeRef));
  return position(Number(gps.latitude ?? NaN), Number(gps.longitude ?? NaN), Number(gps.GPSAltitude ?? NaN) * (isBelowSea ? -1 : 1));
}

/** XMP writes a coordinate as "48,53.3235N" and an altitude as "1204/10". */
function xmpPosition(xmp: Tags): Position | null {
  const degrees = (value: unknown): number => {
    const match = plainText(value)?.match(/^(\d+),([\d.]+)(?:,([\d.]+))?([NSEW])$/);
    if (!match) return NaN;
    const size = Number(match[1]) + Number(match[2]) / 60 + Number(match[3] ?? 0) / 3600;
    return /[SW]/.test(match[4]!) ? -size : size;
  };
  const [altitude, divisor = 1] = (plainText(xmp.GPSAltitude) ?? "NaN").split("/").map(Number);
  return position(degrees(xmp.GPSLatitude), degrees(xmp.GPSLongitude), (altitude! / divisor) * (Number(xmp.GPSAltitudeRef) === 1 ? -1 : 1));
}

/** A video writes its position as "+48.4565+035.0719/", with the altitude after it if there is one. */
function videoPosition(location: string | null | undefined): Position | null {
  const [, latitude, longitude, altitude = NaN] = location?.match(/^([+-]\d\d(?:\.\d+)?)([+-]\d{3}(?:\.\d+)?)([+-][\d.]+)?$/) ?? [];
  return position(Number(latitude), Number(longitude), Number(altitude));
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

  const failure = (normalizedQuery: string, summary: string, found: Partial<PhotoLookupData> = {}) =>
    capEvidence({
      schemaVersion: SCHEMA_VERSION,
      kind: "photo",
      query: target,
      normalizedQuery,
      retrievedAt: nowIso(),
      mode: "free-public",
      status: "error",
      summary,
      candidates: [],
      data: { ...emptyPhotoData(isRemote ? "remote-url" : "local-file"), ...found },
      warnings,
      unknowns,
      evidence: collector.list(),
      meta: collector.meta(startedAt),
    }, options.maxEvidence);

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
      const maxBytes = options.maxBytes ?? 50 * 1024 * 1024;
      const res = await fetchBytes(trimmed, { ...options, maxBytes });
      if (!res.ok) throw new Error(`Failed to fetch image URL (HTTP ${res.status}).`);
      if (res.truncated) {
        throw new Error(`The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB. Download it and pass its local path.`);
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
      return failure(trimmed, `Could not fetch remote image: ${errorMessage(err)}`);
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
      return failure(absPath, `Could not read local image file "${trimmed}": ${errorMessage(err)}`);
    }
  }

  const sha256 = sha256Hex(bytes);
  const format = detectImageFormat(bytes);
  if (format === "unknown") {
    const isWebPage = /^\s*<(?:!doctype html|html)/i.test(Buffer.from(bytes.subarray(0, 200)).toString("latin1"));
    return failure(
      canonicalUrl,
      `${label} is ${isWebPage ? "a web page, not an image" : "not an image this tool can read (JPEG, PNG, WebP, GIF, TIFF, HEIC or AVIF)"}.`,
      { byteLength: bytes.byteLength, sha256 },
    );
  }
  const file = readImageFile(bytes, format);
  const { exif: exifData, c2pa, digitalSourceTypes, aiMetadataHints, unread } = await readMetadata(file);
  collector.recordQuery("exifr-local");
  if (unread.length > 0) collector.recordFailure("exifr-local", unread.join("; "));
  else collector.recordSuccess("exifr-local");

  if (unread.length > 0) {
    warnings.push(
      `Some of the metadata could not be read (${unread.join("; ")}), so the file may hold a camera, date or location that is missing here.`,
    );
  }
  // Reports get shared too, so the exact coordinates are only in the data. Two decimals are about a kilometer.
  const near = exifData.gps ? `near ${exifData.gps.latitude.toFixed(2)}, ${exifData.gps.longitude.toFixed(2)}` : null;
  const videoHasPlace = videoPosition(file.video?.location) !== null;
  if (near) {
    warnings.push(
      `The file says where the photo was taken: ${near}. Anyone who gets the file can read the exact coordinates${videoHasPlace ? ", also from the video in it" : ""}.${isRemote ? "" : " Before you share it, remove them from a copy and check the copy again."}`,
    );
  }
  if (file.video) {
    warnings.push("This is a motion photo: the file also holds a short video, which can have sound. Whoever gets the file gets the video too.");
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
      exifData.createDate ||
      exifData.modifyDate ||
      exifData.artist ||
      exifData.copyright ||
      exifData.gps ||
      exifData.place,
  );

  const metaEvId = collector.add({
    source: "photo-local-metadata",
    url: canonicalUrl,
    fetchedAt: nowIso(),
    method: "local",
    sha256,
    confidence: "verified",
    excerpt: `${format.toUpperCase()} ${file.width ?? "?"}x${file.height ?? "?"}, EXIF=${hasMeaningfulExif ? "present" : "none"}, C2PA=${c2pa.detected ? "detected" : "none"}`,
  });

  const signals: string[] = [
    `${format.toUpperCase()}${file.width && file.height ? ` ${file.width}×${file.height}` : ""} (${bytes.byteLength} bytes)`,
    `SHA-256: ${sha256.slice(0, 16)}…`,
  ];
  if (exifData.make || exifData.model) {
    signals.push(`Camera: ${[exifData.make, exifData.model].filter(Boolean).join(" ")}`);
  }
  if (exifData.dateTimeOriginal) signals.push(`Captured: ${exifData.dateTimeOriginal}`);
  if (exifData.software) signals.push(`Software: ${exifData.software}`);
  if (near) signals.push(`GPS: ${near}`);
  if (exifData.place) signals.push(`Place: ${exifData.place}`);
  if (file.video) signals.push("Motion photo with a video inside");
  if (c2pa.detected) signals.push(`C2PA Content Credentials detected (${c2pa.markers.join(", ")})`);
  const aiHints = Object.keys(aiMetadataHints);
  if (aiHints.length > 0) signals.push(`AI metadata hints: ${aiHints.join(", ")}`);

  const candidate: CandidateIdentity = {
    id: `photo:${sha256.slice(0, 16)}`,
    label,
    kind: "photo",
    confidence: 0.99,
    summary: signals.slice(0, 4).join(" · "),
    identifiers: {
      format,
      width: file.width,
      height: file.height,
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
    status: unread.length > 0 ? "partial" : "ok",
    summary: `${label}: ${format.toUpperCase()} ${file.width ?? "?"}×${file.height ?? "?"}, EXIF ${hasMeaningfulExif ? "found" : unread.length > 0 ? "not readable" : "none"}, C2PA ${c2pa.detected ? "detected" : "not detected"}, GPS ${exifData.gps ? "present" : unread.length > 0 ? "unknown" : "none"}${aiHints.length > 0 ? `, AI hints: ${aiHints.join(", ")}` : ""}.`,
    candidates: [candidate],
    data: {
      sourceType: isRemote ? "remote-url" : "local-file",
      uploadedAnywhere: false,
      byteLength: bytes.byteLength,
      sha256,
      format,
      width: file.width,
      height: file.height,
      c2pa,
      digitalSourceTypes,
      aiMetadataHints,
      exif: exifData,
      hasVideo: file.video !== null,
      pngTextChunks: file.text,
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
    c2pa: readC2pa(null).c2pa,
    digitalSourceTypes: [],
    aiMetadataHints: {},
    exif: {
      make: null,
      model: null,
      lensModel: null,
      software: null,
      dateTimeOriginal: null,
      createDate: null,
      modifyDate: null,
      artist: null,
      copyright: null,
      gps: null,
      place: null,
    },
    hasVideo: false,
    pngTextChunks: {},
  };
}
