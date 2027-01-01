import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { lookupPhoto } from "../src/lookups/photo.js";

const BYTE = 1;
const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const UNDEFINED = 7;
type Tag = [tag: number, type: number, value: string | number[] | Buffer];

const camera: Tag[] = [
  [0x010f, ASCII, "Canon"],
  [0x0110, ASCII, "EOS R5"],
];
const taken: Tag[] = [
  [0x9003, ASCII, "2024:05:01 01:30:00"],
  [0x9011, ASCII, "+03:00"],
];
const deadSea: Tag[] = [
  [1, ASCII, "N"],
  [2, RATIONAL, [31, 1, 30, 1, 0, 1]],
  [3, ASCII, "E"],
  [4, RATIONAL, [35, 1, 28, 1, 0, 1]],
  [5, BYTE, [1]],
  [6, RATIONAL, [430, 1]],
];

/** Exif data: a TIFF header, the main directory, and the Exif and GPS directories it points to. */
function tiff(main: Tag[], exif: Tag[] = [], gps: Tag[] = []): Buffer {
  const directories: Tag[][] = [[...main, [0x8769, LONG, [0]], [0x8825, LONG, [0]]], exif, gps];
  const starts: number[] = [];
  let end = 8;
  for (const directory of directories) {
    starts.push(end);
    end += 6 + directory.length * 12;
  }
  const head = Buffer.alloc(end);
  head.write("II*\0", "latin1");
  head.writeUInt32LE(8, 4);
  const values: Buffer[] = [];
  directories.forEach((directory, d) => {
    head.writeUInt16LE(directory.length, starts[d]!);
    directory.forEach(([tag, type, value], i) => {
      const entry = starts[d]! + 2 + i * 12;
      const pointer = tag === 0x8769 ? starts[1]! : tag === 0x8825 ? starts[2]! : null;
      const size = { [SHORT]: 2, [LONG]: 4, [RATIONAL]: 4 }[type] ?? 1;
      const data =
        typeof value === "string" ? Buffer.from(`${value}\0`, "latin1") : Buffer.isBuffer(value) ? value : Buffer.alloc(value.length * size);
      if (Array.isArray(value)) value.forEach((n, at) => data.writeUIntLE(pointer ?? n, at * size, size));
      head.writeUInt16LE(tag, entry);
      head.writeUInt16LE(type, entry + 2);
      head.writeUInt32LE(data.length / (type === RATIONAL ? 8 : size), entry + 4);
      if (data.length <= 4) data.copy(head, entry + 8);
      else {
        head.writeUInt32LE(end, entry + 8);
        values.push(data);
        end += data.length;
      }
    });
  });
  return Buffer.concat([head, ...values]);
}

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function jpeg(...segments: [marker: number, data: Buffer][]): Buffer {
  const size = Buffer.from([8, 1, 0xe0, 2, 0x80, 1, 1, 0x11, 0]);
  const all: [number, Buffer][] = [...segments, [0xc0, size], [0xda, Buffer.from([1, 1, 0, 0, 63, 0])]];
  const parts = all.map(([marker, data]) => Buffer.concat([Buffer.from([0xff, marker]), u32(data.length + 2).subarray(2), data]));
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...parts, Buffer.from([0xff, 0xd9])]);
}

function exifJpeg(...directories: Parameters<typeof tiff>): Buffer {
  return jpeg([0xe1, Buffer.concat([Buffer.from("Exif\0\0"), tiff(...directories)])]);
}

function xmpJpeg(properties: string): Buffer {
  return jpeg([0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xmp(properties)}`)]);
}

function xmp(properties: string): string {
  return `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description ${properties}/></rdf:RDF></x:xmpmeta>`;
}

function png(...chunks: [type: string, data: Buffer][]): Buffer {
  const all: [string, Buffer][] = [["IHDR", Buffer.concat([u32(640), u32(480), Buffer.from([8, 2, 0, 0, 0])])], ...chunks, ["IEND", Buffer.alloc(0)]];
  const parts = all.map(([type, data]) => Buffer.concat([u32(data.length), Buffer.from(type), data, Buffer.alloc(4)]));
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), ...parts]);
}

function webp(...chunks: [type: string, data: Buffer][]): Buffer {
  const all: [string, Buffer][] = [["VP8X", Buffer.from([8, 0, 0, 0, 0x7f, 2, 0, 0xdf, 1, 0])], ...chunks];
  const chunk = (type: string, ...data: Buffer[]) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(Buffer.concat(data).length);
    return Buffer.concat([Buffer.from(type), size, ...data]);
  };
  const parts = all.map(([type, data]) => Buffer.concat([chunk(type, data), Buffer.alloc(data.length % 2)]));
  return chunk("RIFF", Buffer.from("WEBP"), ...parts);
}

function box(type: string, ...content: (Buffer | string)[]): Buffer {
  const data = Buffer.concat(content.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
  return Buffer.concat([u32(data.length + 8), Buffer.from(type), data]);
}

/** A 640 by 480 HEIC file whose second item is its Exif data. */
function heic(brands: string, exif: Buffer, ...after: Buffer[]): Buffer {
  const item = Buffer.concat([u32(6), Buffer.from("Exif\0\0"), exif]);
  const ftyp = box("ftyp", "heic\0\0\0\0", brands);
  const meta = (offset: number) =>
    box(
      "meta",
      "\0\0\0\0",
      box("pitm", "\0\0\0\0\0\x01"),
      box("iinf", "\0\0\0\0\0\x02", box("infe", "\x02\0\0\0\0\x01\0\0hvc1\0"), box("infe", "\x02\0\0\0\0\x02\0\0Exif\0")),
      box("iprp", box("ipco", box("ispe", "\0\0\0\0", u32(640), u32(480))), box("ipma", "\0\0\0\0\0\0\0\x01\0\x01\x01\x01")),
      box("iloc", "\0\0\0\0\x44\0\0\x01\0\x02\0\0\0\x01", u32(offset), u32(item.length)),
    );
  const offset = ftyp.length + meta(0).length + 8;
  return Buffer.concat([ftyp, meta(offset), box("mdat", item), ...after]);
}

function cbor(value: unknown): Buffer {
  const head = (major: number, n: number) =>
    n < 24 ? Buffer.from([(major << 5) | n]) : Buffer.concat([Buffer.from([(major << 5) | 26]), u32(n)]);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = Object.entries(value as object);
  return Buffer.concat([head(5, entries.length), ...entries.flat().map(cbor)]);
}

/** Content Credentials: labelled boxes inside labelled boxes. */
function labelled(label: string, ...content: Buffer[]): Buffer {
  return box("jumb", box("jumd", Buffer.alloc(16), `\x03${label}\0`), ...content);
}

function credentials(claim: object, actions: unknown): Buffer {
  return labelled(
    "c2pa",
    labelled(
      "urn:uuid:1",
      labelled("c2pa.assertions", labelled("c2pa.actions", box("cbor", cbor(actions)))),
      labelled("c2pa.claim", box("cbor", cbor(claim))),
    ),
  );
}

const madeByAi = credentials(
  { claim_generator: "Test_Paint/2.1", signature: "self#jumbf=c2pa.signature" },
  {
    actions: [
      {
        action: "c2pa.created",
        softwareAgent: { name: "Test Model", version: "5" },
        digitalSourceType: "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia",
      },
    ],
  },
);

async function inspect(bytes: Buffer, name = "photo") {
  const dir = await mkdtemp(join(tmpdir(), "open-lookup-photo-"));
  try {
    await writeFile(join(dir, name), bytes);
    return await lookupPhoto(join(dir, name));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("photo metadata", () => {
  it("gives the local time a photo was taken, whatever the computer's time zone is", async () => {
    const { exif } = (await inspect(exifJpeg([...camera, [0x0132, ASCII, "2024:05:02 09:00:00"]], taken))).data;
    assert.equal(exif.dateTimeOriginal, "2024-05-01T01:30:00+03:00");
    assert.equal(exif.modifyDate, "2024-05-02T09:00:00");
  });

  it("does not make up a date when the camera's clock was never set", async () => {
    const zeros = await inspect(exifJpeg(camera, [[0x9003, ASCII, "0000:00:00 00:00:00"]]));
    assert.equal(zeros.data.exif.dateTimeOriginal, null);
    const blank = await inspect(exifJpeg(camera, [[0x9003, ASCII, "    :  :     :  :  "]]));
    assert.equal(blank.data.exif.dateTimeOriginal, null);
  });

  it("keeps an impossible date as the file has it", async () => {
    for (const date of ["2001:12:00 00:00:00", "2024:05:01 25:61:00"]) {
      const { exif } = (await inspect(exifJpeg(camera, [[0x9003, ASCII, date]]))).data;
      assert.equal(exif.dateTimeOriginal, date);
    }
  });

  it("does not present the date a file was made as the date a photo was taken", async () => {
    const res = await inspect(xmpJpeg('xmp:CreateDate="2026-01-10T18:32:59+02:00"'));
    assert.equal(res.data.exif.dateTimeOriginal, null);
    assert.equal(res.data.exif.createDate, "2026-01-10T18:32:59+02:00");
    assert.ok(!res.candidates[0]!.signals.some((signal) => signal.startsWith("Captured")));
  });

  it("shows an altitude below sea level as negative", async () => {
    for (const reference of [1, 3]) {
      const position = deadSea.map((tag): Tag => (tag[0] === 5 ? [5, BYTE, [reference]] : tag));
      const { gps } = (await inspect(exifJpeg(camera, taken, position))).data.exif;
      assert.deepEqual(gps, { latitude: 31.5, longitude: 35 + 28 / 60, altitude: -430 });
    }
  });

  it("reports no location when the camera left the coordinates empty", async () => {
    const empty: Tag[] = [
      [1, ASCII, "N"],
      [2, RATIONAL, [0, 0, 0, 0, 0, 0]],
      [3, ASCII, "E"],
      [4, RATIONAL, [0, 0, 0, 0, 0, 0]],
    ];
    const res = await inspect(exifJpeg(camera, taken, empty));
    assert.equal(res.data.exif.gps, null);
    assert.equal(res.candidates[0]!.identifiers.hasGps, false);
    assert.deepEqual(res.warnings, []);
  });

  it("finds a location, author and copyright that are only in XMP", async () => {
    const properties =
      'exif:GPSLatitude="48,53.5N" exif:GPSLongitude="21,2.5W" exif:GPSAltitude="1204/10" dc:creator="Ada" dc:rights="&#169; Ada &amp; Co"';
    const { exif } = (await inspect(xmpJpeg(properties))).data;
    assert.deepEqual(exif.gps, { latitude: 48 + 53.5 / 60, longitude: -(21 + 2.5 / 60), altitude: 120.4 });
    assert.equal(exif.artist, "Ada");
    assert.equal(exif.copyright, "© Ada & Co");
  });

  it("reads the metadata of WebP files", async () => {
    const { data } = await inspect(webp(["EXIF", tiff(camera, taken, deadSea)], ["XMP ", Buffer.from(xmp('dc:creator="Ada"'))]));
    assert.equal(data.width, 640);
    assert.equal(data.exif.model, "EOS R5");
    assert.equal(data.exif.gps?.latitude, 31.5);
    assert.equal(data.exif.artist, "Ada");
  });

  it("reads the XMP of GIF files", async () => {
    const filler = Buffer.from([1, ...Array.from({ length: 256 }, (_, i) => 255 - i), 0]);
    const gif = [Buffer.from("GIF89a\x80\x02\xe0\x01\0\0\0\x21\xff\x0bXMP DataXMP", "latin1"), Buffer.from(xmp('xmp:CreatorTool="Paint"')), filler];
    const { data } = await inspect(Buffer.concat([...gif, Buffer.from(";")]));
    assert.deepEqual([data.width, data.height], [640, 480]);
    assert.equal(data.exif.software, "Paint");
  });

  it("reads iPhone photos, including the longer file header that iOS 26 writes", async () => {
    for (const brands of ["mif1MiHBMiHEMiPrmiafheictmap", "mif1MiHBMiHAheixMiHEMiPrheicmiaftmap"]) {
      const res = await inspect(heic(brands, tiff(camera, taken, deadSea)));
      assert.equal(res.status, "ok");
      assert.deepEqual([res.data.format, res.data.width, res.data.height], ["heic", 640, 480]);
      assert.equal(res.data.exif.model, "EOS R5");
      assert.equal(res.data.exif.gps?.latitude, 31.5);
    }
  });

  it("reads TIFF files, also when their IPTC record is stored as numbers", async () => {
    const size: Tag[] = [
      [0x0100, LONG, [640]],
      [0x0101, SHORT, [480]],
    ];
    const { data } = await inspect(tiff([...size, ...camera, [0x83bb, LONG, [0x50021c, 0x41030000]]], taken, deadSea));
    assert.deepEqual([data.width, data.height], [640, 480]);
    assert.equal(data.exif.model, "EOS R5");
    assert.equal(data.exif.gps?.latitude, 31.5);
  });

  it("reads the Exif data that ImageMagick stores as text in a PNG", async () => {
    const profile = `\nexif\n    999\n${Buffer.concat([Buffer.from("Exif\0\0"), tiff(camera, taken, deadSea)]).toString("hex").replace(/.{72}/g, "$&\n")}\n`;
    const chunk = Buffer.concat([Buffer.from("Raw profile type exif\0\0"), deflateSync(profile)]);
    const { data } = await inspect(png(["zTXt", chunk]));
    assert.equal(data.exif.model, "EOS R5");
    assert.equal(data.exif.gps?.latitude, 31.5);
  });

  it("finds the location in the video of a motion photo", async () => {
    const video = (place: string) => Buffer.concat([box("ftyp", "mp42\0\0\0\0isom"), box("moov", box("udta", box("\xa9xyz", "\0\x12\x15\xc7", place)))]);
    const samsung = video("+48.4565+035.0719/");
    const stripped = Buffer.concat([jpeg(), samsung]);
    for (const [bytes, altitude] of [
      [stripped, null],
      [heic("mif1heic", tiff(camera), box("mpvd", samsung)), null],
      [Buffer.concat([jpeg(), video("+48.4565+035.0719-012.5/")]), -12.5],
    ] as const) {
      const { data, warnings } = await inspect(bytes);
      assert.deepEqual(data.exif.gps, { latitude: 48.4565, longitude: 35.0719, altitude });
      assert.equal(data.hasVideo, true);
      assert.ok(warnings.some((warning) => /where the photo was taken: near 48\.46, 35\.07\. .*also from the video in it/.test(warning)));
      assert.ok(warnings.some((warning) => /motion photo/.test(warning)));
    }

    const both = await inspect(Buffer.concat([exifJpeg(camera, taken, deadSea), samsung]));
    assert.equal(both.data.exif.gps?.latitude, 31.5);
    assert.match(both.warnings[0] ?? "", /near 31\.50, 35\.47\. .*also from the video in it/);

    const nowhere = await inspect(Buffer.concat([exifJpeg(camera, taken, deadSea), video("+00.0000+000.0000/")]));
    assert.match(nowhere.warnings[0] ?? "", /can read the exact coordinates\. Before/);
    const plain = await inspect(exifJpeg(camera, taken, deadSea));
    assert.equal(plain.data.hasVideo, false);
    assert.equal(plain.warnings.length, 1);
  });

  it("gives exact coordinates only in the data", async () => {
    const res = await inspect(exifJpeg(camera, taken, deadSea));
    assert.ok(res.candidates[0]?.signals.includes("GPS: near 31.50, 35.47"));
    assert.doesNotMatch(JSON.stringify({ ...res, data: null }), /35\.46/);
    assert.match(JSON.stringify(res.data), /35\.46/);
  });

  it("names the place that the metadata gives", async () => {
    const named = await inspect(xmpJpeg('Iptc4xmpCore:Location="Mala Strana" photoshop:City="Praha 1" photoshop:Country="&#x10c;esk&#xe1; republika"'));
    assert.equal(named.data.exif.place, "Mala Strana, Praha 1, Česká republika");
    assert.ok(named.candidates[0]?.signals.includes("Place: Mala Strana, Praha 1, Česká republika"));
    const field = (id: number, text: string) => Buffer.concat([Buffer.from([0x1c, 2, id, 0, text.length]), Buffer.from(text)]);
    const fields = Buffer.concat([field(90, "Geneva"), field(101, "Switzerland")]);
    const iptc = jpeg([0xed, Buffer.concat([Buffer.from("Photoshop 3.0\x008BIM\x04\x04\0\0", "latin1"), u32(fields.length), fields])]);
    assert.equal((await inspect(iptc)).data.exif.place, "Geneva, Switzerland");
    assert.equal((await inspect(exifJpeg(camera))).data.exif.place, null);
  });

  it("says when metadata could not be read instead of reporting none", async () => {
    const damaged = tiff(camera, taken, deadSea);
    damaged.writeUInt16LE(99, 12);
    const res = await inspect(jpeg([0xe1, Buffer.concat([Buffer.from("Exif\0\0"), damaged])]));
    assert.equal(res.status, "partial");
    assert.match(res.summary, /EXIF not readable.*GPS unknown/);
    assert.ok(res.warnings.some((warning) => warning.includes("could not be read")));
    assert.equal(res.meta.sourcesFailed.length, 1);
  });

  it("says when a file is cut off, but accepts what phones add after its end", async () => {
    const files = { jpeg: exifJpeg(camera), png: png(["eXIf", tiff(camera)]), webp: webp(["EXIF", tiff(camera)]) };
    for (const [format, bytes] of Object.entries(files)) {
      assert.equal((await inspect(bytes)).status, "ok", format);
      assert.equal((await inspect(Buffer.concat([bytes, Buffer.from('PEg_Info{"genAIType":8}SEFHk')]))).status, "ok", format);
      const cut = await inspect(bytes.subarray(0, 60));
      assert.equal(cut.status, "partial", format);
      assert.match(cut.summary, /GPS unknown/);
    }
  });
});

describe("Content Credentials and AI hints", () => {
  /** A JPEG segment holds at most 64 KB, so credentials are split and each part repeats the box header. */
  const segment = (part: number, data: Buffer): [number, Buffer] => [
    0xeb,
    Buffer.concat([Buffer.from("JP\0\x01"), u32(part), ...(part > 1 ? [madeByAi.subarray(0, 8)] : []), data]),
  ];
  const isoBox = box("uuid", Buffer.from("d8fec3d61b0e483c92975828877ec481", "hex"), "\0\0\0\0manifest\0", Buffer.alloc(8), madeByAi);
  const files: Record<string, Buffer> = {
    jpeg: jpeg(segment(1, madeByAi.subarray(0, 60)), segment(2, madeByAi.subarray(60))),
    png: png(["caBX", madeByAi]),
    webp: webp(["C2PA", madeByAi]),
    heic: heic("mif1heic", tiff(camera), isoBox),
    tiff: tiff([...camera, [0xcd41, UNDEFINED, madeByAi]]),
    gif: Buffer.concat([
      Buffer.from("GIF89a\x01\0\x01\0\0\0\0\x21\xff\x0bC2PA_GIF\x01\0\0", "latin1"),
      ...Array.from({ length: Math.ceil(madeByAi.length / 255) }, (_, i) => {
        const part = madeByAi.subarray(i * 255, i * 255 + 255);
        return Buffer.concat([Buffer.from([part.length]), part]);
      }),
      Buffer.from([0, 0x3b]),
    ]),
  };

  for (const [format, bytes] of Object.entries(files)) {
    it(`reads who made the image and how from ${format}`, async () => {
      const { data } = await inspect(bytes);
      assert.equal(data.format, format);
      assert.equal(data.c2pa.detected, true);
      assert.deepEqual(data.c2pa.claimGenerators, ["Test_Paint/2.1"]);
      assert.deepEqual(data.c2pa.softwareAgents, ["Test Model/5"]);
      assert.deepEqual(data.digitalSourceTypes, ["trainedAlgorithmicMedia"]);
      assert.deepEqual(data.aiMetadataHints, { C2PA: "trainedAlgorithmicMedia" });
    });
  }

  it("reads the credentials of Microsoft's first images, which only describe the image", async () => {
    const store = credentials({ claim_generator: "Microsoft Responsible AI/1.0" }, [
      { action: "c2pa.created", description: "AI Generated Image", softwareAgent: "Bing Image Creator" },
    ]);
    const { data } = await inspect(png(["caBX", store]));
    assert.deepEqual(data.c2pa.softwareAgents, ["Bing Image Creator"]);
    assert.deepEqual(data.aiMetadataHints, { C2PA: "AI Generated Image" });
  });

  it("does not take the letters c2pa in other data for Content Credentials", async () => {
    const res = await inspect(xmpJpeg('GDepth:Data="wQVnJO1UIOCGIJ7cjNfQnjbwc2paPGfN8OWm"'));
    assert.equal(res.data.c2pa.detected, false);
    assert.deepEqual(res.warnings, []);
  });

  it("does not count ordinary editing software or image text as an AI hint", async () => {
    const edited = await inspect(exifJpeg([...camera, [0x0131, ASCII, "Adobe Photoshop CS6 (Windows)"]]));
    assert.deepEqual(edited.data.aiMetadataHints, {});
    assert.equal(edited.data.exif.software, "Adobe Photoshop CS6 (Windows)");
    const text = (keyword: string, value: string): [string, Buffer] => ["tEXt", Buffer.from(`${keyword}\0${value}`)];
    const converted = await inspect(
      png(text("Software", "GIMP 2.10"), text("Description", "Imagen de la plaza"), text("exif:thumbnail:Compression", "6")),
    );
    assert.deepEqual(converted.data.aiMetadataHints, {});
  });

  it("keeps a camera's own source type out of the AI hints", async () => {
    const { data } = await inspect(
      xmpJpeg('Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture"'),
    );
    assert.deepEqual(data.digitalSourceTypes, ["digitalCapture"]);
    assert.deepEqual(data.aiMetadataHints, {});
  });

  it("finds the AI labels that generators write into other fields", async () => {
    const google = await inspect(xmpJpeg('photoshop:Credit="Made with Google AI"'));
    assert.deepEqual(google.data.aiMetadataHints, { Credit: "Made with Google AI" });

    const prompt = "a lighthouse\nSteps: 25, Sampler: Euler a, CFG scale: 7";
    const comment = Buffer.concat([Buffer.from("UNICODE\0"), Buffer.from(prompt, "utf16le").swap16()]);
    const stableDiffusion = await inspect(webp(["EXIF", tiff([], [[0x9286, UNDEFINED, comment]])]));
    assert.deepEqual(stableDiffusion.data.aiMetadataHints, { UserComment: prompt });

    const flux = await inspect(exifJpeg([[0x0131, ASCII, "AI generated;txt2img;flux"]]));
    assert.deepEqual(flux.data.aiMetadataHints, { Software: "AI generated;txt2img;flux" });

    const signed = credentials({ claim_generator: "c2pa-tool/0.1.0" }, { actions: [{ action: "c2pa.created", softwareAgent: "Dreamina/7.5.0" }] });
    const dreamina = await inspect(png(["caBX", signed]));
    assert.deepEqual(dreamina.data.aiMetadataHints, { C2PA: "Dreamina/7.5.0" });
  });

  it("finds the label that China requires in AI images in each place the standard allows", async () => {
    const label = '{"Label":"1","ContentProducer":"Test & Co"}';
    const escaped = label.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const property = xmp("").replace("/></rdf:RDF>", `><TC260:AIGC>${escaped}</TC260:AIGC></rdf:Description></rdf:RDF>`);
    const inXmp = await inspect(png(["iTXt", Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${property}`)]));
    assert.deepEqual(inXmp.data.aiMetadataHints, { AIGC: label });

    const inText = await inspect(png(["tEXt", Buffer.from(`AIGC\0${label}`)]));
    assert.deepEqual(inText.data.aiMetadataHints, { AIGC: label });

    const comment = `{"AIGC":${label}}`;
    const inComment = await inspect(exifJpeg([], [[0x9286, UNDEFINED, Buffer.from(`ASCII\0\0\0${comment}`)]]));
    assert.deepEqual(inComment.data.aiMetadataHints, { UserComment: comment });
  });
});

describe("files that are not complete images", () => {
  const respond = (body: Buffer | string, type: string) => ({ fetch: async () => new Response(body, { headers: { "content-type": type } }) });

  it("does not present a web page as a photo", async () => {
    const page = "<!doctype html><title>File:Example.jpg</title><p>c2pa";
    const res = await lookupPhoto("https://example.com/wiki/File:Example.jpg", respond(page, "text/html"));
    assert.equal(res.status, "error");
    assert.match(res.summary, /is a web page, not an image/);
    assert.deepEqual(res.candidates, []);
    assert.equal(res.data.c2pa.detected, false);
  });

  it("does not present other files as photos either", async () => {
    const res = await inspect(Buffer.from("just some notes"), "notes.jpg");
    assert.equal(res.status, "error");
    assert.match(res.summary, /^notes\.jpg is not an image this tool can read/);
    assert.deepEqual(res.candidates, []);
  });

  it("never gives the hash of a file it only downloaded in part", async () => {
    const image = Buffer.concat([exifJpeg(camera), Buffer.alloc(2000)]);
    const options = respond(image, "image/jpeg");
    const cut = await lookupPhoto("https://example.com/large.jpg", { ...options, maxBytes: 1000 });
    assert.equal(cut.status, "error");
    assert.match(cut.summary, /larger than/);
    assert.equal(cut.data.sha256, "");
    const whole = await lookupPhoto("https://example.com/large.jpg", options);
    assert.equal(whole.data.sha256, createHash("sha256").update(image).digest("hex"));
  });

  it("reads remote images of more than 15 MB in full", async () => {
    const image = Buffer.concat([exifJpeg(camera), Buffer.alloc(16 * 1024 * 1024)]);
    const res = await lookupPhoto("https://example.com/large.jpg", respond(image, "image/jpeg"));
    assert.equal(res.status, "ok");
    assert.equal(res.data.byteLength, image.length);
    assert.equal(res.data.sha256, createHash("sha256").update(image).digest("hex"));
  });
});
