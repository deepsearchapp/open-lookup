import { inflateSync } from "node:zlib";
import { boxes, jumbfLabel, type Box } from "./content-credentials.js";

/** What an image file holds besides the picture. The blocks are only located here, not decoded. */
export interface ImageFile {
  width: number | null;
  height: number | null;
  /** Exif data, starting at its TIFF header. */
  exif: Uint8Array | null;
  xmp: Uint8Array | null;
  iptc: Uint8Array | null;
  /** The C2PA manifest store. */
  c2pa: Uint8Array | null;
  /** PNG text, by keyword. */
  text: Record<string, string>;
  /** The short video in the file of a motion photo, and the coordinates it holds, such as "+48.4565+035.0719/". */
  video: { location: string | null } | null;
  /** Why the file could only be read in part, if so. */
  problem: string | null;
}

const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const VIDEO_TYPES = /^(?:mp4\d|iso[m\d]|avc1|qt {2})$/;
const C2PA_BOX_UUID = "d8fec3d61b0e483c92975828877ec481";

export function detectImageFormat(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return "png";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "webp";
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") return "gif";
  // Olympus and Panasonic raw photos are TIFF files with a signature of their own.
  if (/^(?:II(?:\*\0|RO|RS|U\0)|MM(?:\0\*|OR))$/.test(ascii(bytes, 0, 4))) return "tiff";
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4).toLowerCase();
    if (brand.startsWith("avi")) return "avif";
    if (brand.startsWith("hei") || brand.startsWith("mif")) return "heic";
    return `isobmff(${brand})`;
  }
  return "unknown";
}

export function readImageFile(bytes: Uint8Array, format = detectImageFormat(bytes)): ImageFile {
  const file: ImageFile = {
    width: null,
    height: null,
    exif: null,
    xmp: null,
    iptc: null,
    c2pa: null,
    text: {},
    video: motionVideo(bytes),
    problem: null,
  };
  try {
    if (format === "jpeg") readJpeg(bytes, file);
    else if (format === "png") readPng(bytes, file);
    else if (format === "webp") readWebp(bytes, file);
    else if (format === "gif") readGif(bytes, file);
    else if (format === "tiff") readTiff(bytes, file);
    else if (format !== "unknown") readIsoMedia(bytes, file);
  } catch (error) {
    file.problem = error instanceof Error ? error.message : String(error);
  }
  return file;
}

/** Phones put a motion photo's video behind the picture, or into a box of their own in a HEIC file. */
function motionVideo(bytes: Uint8Array): ImageFile["video"] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // A HEIC file is a file of this kind itself, with its own type at the start.
  let start = buffer.indexOf("ftyp", 12);
  while (start >= 0 && !VIDEO_TYPES.test(ascii(bytes, start + 4, 4))) start = buffer.indexOf("ftyp", start + 4);
  if (start < 0) return null;
  const location = buffer.indexOf("\xa9xyz", start, "latin1");
  return { location: location < 0 ? null : (/^[-+.\d]+/.exec(ascii(bytes, location + 8, 40))?.[0] ?? null) };
}

function readJpeg(bytes: Uint8Array, file: ImageFile): void {
  const view = viewOf(bytes);
  const jumbf = new Map<number, Uint8Array[]>();
  let hasPicture = false;
  let offset = 2;
  while (offset + 4 < bytes.length) {
    const marker = bytes[offset + 1]!;
    if (bytes[offset] !== 0xff || marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda) {
      hasPicture = true;
      break;
    }
    const size = view.getUint16(offset + 2);
    if (size < 2) break;
    const data = bytes.subarray(offset + 4, offset + 2 + size);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (file.width === null && data.length >= 5) {
        file.height = view.getUint16(offset + 5);
        file.width = view.getUint16(offset + 7);
      }
    } else if (marker === 0xe1) {
      if (startsWith(data, "Exif\0")) file.exif ??= tiffBlock(data.subarray(6));
      else if (startsWith(data, "http://ns.adobe.com/xap/1.0/\0")) file.xmp ??= data.subarray(29);
    } else if (marker === 0xeb && startsWith(data, "JP") && data.length > 16) {
      const box = view.getUint16(offset + 6);
      const parts = jumbf.get(box) ?? [];
      const repeatedHeader = view.getUint32(offset + 12) === 1 ? 16 : 8;
      parts.push(data.subarray(parts.length ? 8 + repeatedHeader : 8));
      jumbf.set(box, parts);
    } else if (marker === 0xed && startsWith(data, "Photoshop 3.0\0")) {
      file.iptc ??= photoshopIptc(data.subarray(14));
    }
    offset += 2 + size;
  }
  for (const parts of jumbf.values()) {
    const box = Buffer.concat(parts);
    if (jumbfLabel(box) === "c2pa") file.c2pa ??= box;
  }
  if (!hasPicture) throw new Error("the JPEG file ends before the picture starts");
}

/** Finds the IPTC record among Photoshop's image resources, which JPEG files keep it in. */
function photoshopIptc(resources: Uint8Array): Uint8Array | null {
  const view = viewOf(resources);
  let offset = 0;
  while (offset + 12 <= resources.length && ascii(resources, offset, 4) === "8BIM") {
    const id = view.getUint16(offset + 4);
    const nameLength = resources[offset + 6]! + 1;
    const sizeAt = offset + 6 + nameLength + (nameLength % 2);
    if (sizeAt + 4 > resources.length) return null;
    const size = view.getUint32(sizeAt);
    if (id === 0x0404) return resources.subarray(sizeAt + 4, sizeAt + 4 + size);
    offset = sizeAt + 4 + size + (size % 2);
  }
  return null;
}

function readPng(bytes: Uint8Array, file: ImageFile): void {
  const view = viewOf(bytes);
  let offset = 8;
  // Some phones add data of their own after the last chunk.
  for (let type = ""; type !== "IEND"; ) {
    const size = offset + 12 <= bytes.length ? view.getUint32(offset) : Infinity;
    if (offset + 12 + size > bytes.length) throw new Error("the PNG file ends early");
    type = ascii(bytes, offset + 4, 4);
    const data = bytes.subarray(offset + 8, offset + 8 + size);
    if (type === "IHDR") {
      file.width = view.getUint32(offset + 8);
      file.height = view.getUint32(offset + 12);
    } else if (type === "eXIf") {
      file.exif = tiffBlock(data);
    } else if (type === "caBX") {
      file.c2pa = data;
    } else if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      try {
        addPngText(type, data, file);
      } catch (error) {
        file.problem = `a PNG text chunk is damaged (${(error as Error).message})`;
      }
    }
    offset += 12 + size;
  }
}

function addPngText(type: string, data: Uint8Array, file: ImageFile): void {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd <= 0) return;
  const keyword = ascii(data, 0, keywordEnd);
  let start = keywordEnd + 1;
  let compressed = type === "zTXt";
  if (type === "iTXt") {
    compressed = data[start] === 1;
    start = data.indexOf(0, data.indexOf(0, start + 2) + 1) + 1;
  } else if (compressed) {
    start++;
  }
  const value = compressed
    ? inflateSync(data.subarray(start), { maxOutputLength: MAX_TEXT_BYTES })
    : Buffer.from(data.subarray(start));
  const profile = keyword.match(/^Raw profile type (\w+)$/i)?.[1]?.toLowerCase();
  if (profile) {
    addRawProfile(profile, value.toString("latin1"), file);
    return;
  }
  if (keyword === "XML:com.adobe.xmp") file.xmp = value;
  file.text[keyword] = value.toString(type === "iTXt" ? "utf8" : "latin1").slice(0, 600);
}

/** ImageMagick keeps a photo's metadata in a PNG text chunk, as a name, a length and lines of hex. */
function addRawProfile(type: string, value: string, file: ImageFile): void {
  const [, , ...lines] = value.trim().split("\n");
  const block = Buffer.from(lines.join("").replace(/\s+/g, ""), "hex");
  if (startsWith(block, "http://ns.adobe.com/xap/1.0/\0")) file.xmp ??= block.subarray(29);
  else if (type === "exif" || type === "app1") file.exif ??= tiffBlock(block);
  else if (type === "xmp") file.xmp ??= block;
  else if (type === "iptc" || type === "8bim") {
    file.iptc ??= photoshopIptc(startsWith(block, "Photoshop 3.0\0") ? block.subarray(14) : block) ?? block;
  }
}

function readWebp(bytes: Uint8Array, file: ImageFile): void {
  const view = viewOf(bytes);
  const end = 8 + view.getUint32(4, true);
  let offset = 12;
  while (offset + 8 <= end) {
    const type = ascii(bytes, offset, 4);
    const start = offset + 8;
    const size = start <= bytes.length ? view.getUint32(offset + 4, true) : Infinity;
    if (start + size > bytes.length) throw new Error("the WebP file ends early");
    const data = bytes.subarray(start, start + size);
    if (type === "VP8X" && size >= 10) {
      file.width = 1 + (view.getUint32(start + 4, true) & 0xffffff);
      file.height = 1 + (view.getUint32(start + 6, true) >>> 8);
    } else if (type === "VP8 " && size >= 10) {
      file.width ??= view.getUint16(start + 6, true) & 0x3fff;
      file.height ??= view.getUint16(start + 8, true) & 0x3fff;
    } else if (type === "VP8L" && size >= 5) {
      const packed = view.getUint32(start + 1, true);
      file.width ??= 1 + (packed & 0x3fff);
      file.height ??= 1 + ((packed >>> 14) & 0x3fff);
    } else if (type === "EXIF") {
      file.exif ??= tiffBlock(data);
    } else if (type === "XMP ") {
      file.xmp ??= data;
    } else if (type === "C2PA") {
      file.c2pa ??= data;
    }
    offset = start + size + (size % 2);
  }
}

function readGif(bytes: Uint8Array, file: ImageFile): void {
  const view = viewOf(bytes);
  file.width = view.getUint16(6, true);
  file.height = view.getUint16(8, true);
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const extension = (name: string) => buffer.indexOf(`\x21\xff\x0b${name}`, 0, "latin1");
  const xmp = extension("XMP DataXMP");
  if (xmp >= 0) {
    // XMP is stored whole. A byte 1 starts the filler that ends it.
    const end = buffer.indexOf(1, xmp + 14);
    file.xmp = bytes.subarray(xmp + 14, end < 0 ? bytes.length : end);
  }
  const c2pa = extension("C2PA_GIF");
  if (c2pa >= 0) {
    const parts: Uint8Array[] = [];
    for (let offset = c2pa + 14; bytes[offset]; offset += bytes[offset]! + 1) {
      parts.push(bytes.subarray(offset + 1, offset + 1 + bytes[offset]!));
    }
    file.c2pa = Buffer.concat(parts);
  }
}

function readTiff(bytes: Uint8Array, file: ImageFile): void {
  file.exif = bytes;
  const view = viewOf(bytes);
  const little = bytes[0] === 0x49;
  const main = tiffTags(view, view.getUint32(4, little), little);
  file.xmp = main.get(700)?.data ?? null;
  file.iptc = main.get(33723)?.data ?? null;
  file.c2pa = main.get(0xcd41)?.data ?? null;
  // Canon's raw photos start with a preview that isn't marked as one, so its size would be wrong.
  if (ascii(bytes, 8, 2) === "CR") return;
  // Others mark the preview and put the full picture in a sub-directory.
  const isPreview = (tags: TiffTags) => ((tags.get(254)?.values()[0] ?? 0) & 1) === 1;
  const others = isPreview(main) ? (main.get(330)?.values() ?? []).map((offset) => tiffTags(view, offset, little)) : [];
  const picture = others.find((tags) => !isPreview(tags)) ?? main;
  file.width = picture.get(256)?.values()[0] ?? null;
  file.height = picture.get(257)?.values()[0] ?? null;
}

/** Each tag's bytes, and its first numbers. */
type TiffTags = Map<number, { data: Uint8Array; values: () => number[] }>;

function tiffTags(view: DataView, start: number, little: boolean): TiffTags {
  const tags: TiffTags = new Map();
  const count = view.getUint16(start, little);
  for (let i = 0; i < count; i++) {
    const entry = start + 2 + i * 12;
    if (entry + 12 > view.byteLength) break;
    const type = view.getUint16(entry + 2, little);
    const width = { 1: 1, 3: 2, 4: 4, 7: 1, 13: 4 }[type];
    if (!width) continue;
    const length = view.getUint32(entry + 4, little) * width;
    const at = length <= 4 ? entry + 8 : view.getUint32(entry + 8, little);
    if (at + length > view.byteLength) continue;
    tags.set(view.getUint16(entry, little), {
      data: new Uint8Array(view.buffer, view.byteOffset + at, length),
      values: () =>
        Array.from({ length: Math.min(length / width, 16) }, (_, n) =>
          width === 1 ? view.getUint8(at + n) : width === 2 ? view.getUint16(at + n * 2, little) : view.getUint32(at + n * 4, little),
        ),
    });
  }
  return tags;
}

function readIsoMedia(bytes: Uint8Array, file: ImageFile): void {
  let hasItems = false;
  for (const box of boxes(bytes)) {
    if (box.type === "meta") {
      hasItems = true;
      readIsoMeta(box.data.subarray(4), bytes, file);
    } else if (box.type === "uuid" && Buffer.from(box.data.subarray(0, 16)).toString("hex") === C2PA_BOX_UUID) {
      const purposeEnd = box.data.indexOf(0, 20);
      if (ascii(box.data, 20, purposeEnd - 20) === "manifest") file.c2pa ??= box.data.subarray(purposeEnd + 9);
    }
  }
  if (!hasItems) throw new Error("the file has no complete list of metadata items");
}

/** Reads the item list of a HEIC or AVIF file, where Exif and XMP are items beside the picture. */
function readIsoMeta(meta: Uint8Array, bytes: Uint8Array, file: ImageFile): void {
  const parts = new Map([...boxes(meta)].map((box) => [box.type, box.data]));
  const pitm = new Cursor(parts.get("pitm") ?? new Uint8Array(6));
  const primary = pitm.fullBox() === 0 ? pitm.uint(2) : pitm.uint(4);

  const properties = new Map([...boxes(parts.get("iprp") ?? new Uint8Array())].map((box) => [box.type, box.data]));
  const size = propertiesOf(primary, properties.get("ipma"), [...boxes(properties.get("ipco") ?? new Uint8Array())]).find(
    (property) => property.type === "ispe",
  );
  if (size) {
    const ispe = new Cursor(size.data.subarray(4));
    file.width = ispe.uint(4);
    file.height = ispe.uint(4);
  }

  for (const item of itemsOf(parts.get("iinf"))) {
    if (item.type === "Exif") file.exif ??= tiffBlock(itemData(item.id, parts, bytes));
    else if (item.contentType === "application/rdf+xml") file.xmp ??= itemData(item.id, parts, bytes);
  }
}

function propertiesOf(item: number, ipma: Uint8Array | undefined, all: Box[]): Box[] {
  if (!ipma) return [];
  const cursor = new Cursor(ipma);
  const version = cursor.fullBox();
  const indexSize = (ipma[3]! & 1) === 1 ? 2 : 1;
  for (let left = cursor.uint(4); left > 0; left--) {
    const id = cursor.uint(version === 0 ? 2 : 4);
    const found = Array.from({ length: cursor.uint(1) }, () => all[(cursor.uint(indexSize) & (indexSize === 2 ? 0x7fff : 0x7f)) - 1]);
    if (id === item) return found.filter((property) => property !== undefined);
  }
  return [];
}

function itemsOf(iinf: Uint8Array | undefined): { id: number; type: string; contentType: string }[] {
  if (!iinf) return [];
  const entries = boxes(iinf.subarray(iinf[0] === 0 ? 6 : 8));
  return [...entries].map(({ data }) => {
    const cursor = new Cursor(data);
    const id = cursor.fullBox() === 3 ? cursor.uint(4) : cursor.uint(2);
    cursor.uint(2);
    const [type = "", contentType = ""] = Buffer.from(cursor.rest()).toString("latin1").split("\0", 2);
    return { id, type: type.slice(0, 4), contentType };
  });
}

function itemData(item: number, parts: Map<string, Uint8Array>, bytes: Uint8Array): Uint8Array {
  const cursor = new Cursor(parts.get("iloc") ?? new Uint8Array(8));
  const version = cursor.fullBox();
  const sizes = cursor.uint(2);
  const idSize = version === 2 ? 4 : 2;
  for (let left = cursor.uint(idSize); left > 0; left--) {
    const id = cursor.uint(idSize);
    const inFile = version === 0 || (cursor.uint(2) & 15) === 0;
    cursor.uint(2);
    const base = cursor.uint((sizes >> 4) & 15);
    const extents = Array.from({ length: cursor.uint(2) }, () => {
      if (version > 0) cursor.uint(sizes & 15);
      return [base + cursor.uint(sizes >> 12), cursor.uint((sizes >> 8) & 15)] as const;
    });
    if (id !== item) continue;
    const source = inFile ? bytes : (parts.get("idat") ?? new Uint8Array());
    if (extents.some(([start, length]) => start + length > source.length)) throw new Error("the file ends early");
    return Buffer.concat(extents.map(([start, length]) => source.subarray(start, start + length)));
  }
  return new Uint8Array();
}

/** Reads big-endian numbers one after another. */
class Cursor {
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {}

  uint(size: number): number {
    if (this.at + size > this.bytes.length) throw new RangeError("the file's structure is damaged");
    let value = 0;
    for (const end = this.at + size; this.at < end; this.at++) value = value * 256 + this.bytes[this.at]!;
    return value;
  }

  /** Skips a box's version and flags, returning the version. */
  fullBox(): number {
    const version = this.uint(1);
    this.uint(3);
    return version;
  }

  rest(): Uint8Array {
    return this.bytes.subarray(this.at);
  }
}

/** Drops whatever a format puts before the TIFF header of its Exif data. Data without one is left for the decoder to reject. */
function tiffBlock(data: Uint8Array): Uint8Array | null {
  const start = ascii(data, 0, 64).search(/II\*\0|MM\0\*/);
  return data.length > 0 ? data.subarray(Math.max(start, 0)) : null;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function startsWith(bytes: Uint8Array, prefix: string): boolean {
  return ascii(bytes, 0, prefix.length) === prefix;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}
