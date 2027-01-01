/** What an image's C2PA manifest store says about how the image was made. Nothing here is verified. */
export interface ContentCredentials {
  claimGenerators: string[];
  /** What the recorded actions name: the tools, their descriptions and IPTC's terms for the result. */
  softwareAgents: string[];
  descriptions: string[];
  digitalSourceTypes: string[];
}

export interface Box {
  type: string;
  data: Uint8Array;
}

const MAX_DEPTH = 32;

/** Reads the claims and actions of every manifest in a C2PA manifest store (a JUMBF superbox). */
export function readContentCredentials(store: Uint8Array): ContentCredentials {
  const claimGenerators = new Set<string>();
  const softwareAgents = new Set<string>();
  const descriptions = new Set<string>();
  const digitalSourceTypes = new Set<string>();
  visitContent(store, "", 0, (label, data) => {
    const kind = label.match(/^(?:c2pa\.)?(claim|actions)(?![a-z])/)?.[1];
    if (!kind) return;
    const content = decodeCbor(data);
    if (kind === "claim") {
      const claim = asRecord(content);
      const generator = text(claim.claim_generator) ?? toolName(claim.claim_generator_info);
      if (generator) claimGenerators.add(generator);
      return;
    }
    // Microsoft's first images store the list of actions without the map around it.
    for (const action of [asRecord(content).actions ?? content].flat().map(asRecord)) {
      const agent = text(action.softwareAgent) ?? toolName(action.softwareAgent);
      if (agent) softwareAgents.add(agent);
      const description = text(action.description);
      if (description) descriptions.add(description);
      const source = text(action.digitalSourceType);
      if (source) digitalSourceTypes.add(source.split("/").pop()!);
    }
  });
  return {
    claimGenerators: [...claimGenerators],
    softwareAgents: [...softwareAgents],
    descriptions: [...descriptions],
    digitalSourceTypes: [...digitalSourceTypes],
  };
}

/** The label of a JUMBF superbox, such as "c2pa" for a manifest store. */
export function jumbfLabel(superbox: Uint8Array): string | null {
  const [outer] = boxes(superbox);
  const [description] = outer?.type === "jumb" ? boxes(outer.data) : [];
  return description?.type === "jumd" ? descriptionLabel(description.data) : null;
}

function visitContent(
  bytes: Uint8Array,
  label: string,
  depth: number,
  visit: (label: string, data: Uint8Array) => void,
): void {
  if (depth > MAX_DEPTH) return;
  let current = label;
  for (const box of boxes(bytes)) {
    if (box.type === "jumd") current = descriptionLabel(box.data) ?? "";
    else if (box.type === "jumb") visitContent(box.data, "", depth + 1, visit);
    else if (box.type === "cbor") {
      try {
        visit(current, box.data);
      } catch {
        // One damaged box says nothing about the others.
      }
    }
  }
}

/** Lists the complete boxes in JUMBF or ISO media data, which share one layout. */
export function* boxes(bytes: Uint8Array): Generator<Box> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = view.getUint32(offset);
    let header = 8;
    if (size === 1 && offset + 16 <= bytes.length) {
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < header || offset + size > bytes.length) return;
    yield {
      type: Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString("latin1"),
      data: bytes.subarray(offset + header, offset + size),
    };
    offset += size;
  }
}

function descriptionLabel(data: Uint8Array): string | null {
  const hasLabel = ((data[16] ?? 0) & 2) !== 0;
  const end = data.indexOf(0, 17);
  return hasLabel && end > 17 ? Buffer.from(data.subarray(17, end)).toString("utf8") : null;
}

function decodeCbor(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stop = Symbol("stop");
  let at = 0;

  const take = (length: number): Uint8Array => {
    if (at + length > bytes.length) throw new RangeError("CBOR value runs past the end of its box");
    at += length;
    return bytes.subarray(at - length, at);
  };
  const argument = (short: number): number => {
    if (short < 24) return short;
    const start = at;
    take(2 ** (short - 24));
    if (short === 24) return view.getUint8(start);
    if (short === 25) return view.getUint16(start);
    if (short === 26) return view.getUint32(start);
    if (short === 27) return Number(view.getBigUint64(start));
    throw new Error("Unsupported CBOR length");
  };
  const items = (short: number, depth: number): unknown[] => {
    const list: unknown[] = [];
    if (short === 31) for (let item = read(depth); item !== stop; item = read(depth)) list.push(item);
    else for (let left = argument(short); left > 0; left--) list.push(read(depth));
    return list;
  };
  const read = (depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new Error("CBOR is nested too deeply");
    const head = take(1)[0]!;
    const major = head >> 5;
    const short = head & 31;
    if (major === 0) return argument(short);
    if (major === 1) return -1 - argument(short);
    if (major === 2 || major === 3) {
      const parts = short === 31 ? (items(short, depth + 1) as (Uint8Array | string)[]) : [take(argument(short))];
      if (major === 3) return parts.map((part) => (typeof part === "string" ? part : Buffer.from(part).toString("utf8"))).join("");
      return Buffer.concat(parts as Uint8Array[]);
    }
    if (major === 4) return items(short, depth + 1);
    if (major === 5) {
      const map: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      if (short === 31) for (let key = read(depth + 1); key !== stop; key = read(depth + 1)) map[String(key)] = read(depth + 1);
      else for (let left = argument(short); left > 0; left--) map[String(read(depth + 1))] = read(depth + 1);
      return map;
    }
    if (major === 6) {
      argument(short);
      return read(depth + 1);
    }
    if (short === 31) return stop;
    if (short >= 25 && short <= 27) take(2 ** (short - 24));
    else if (short === 24) take(1);
    return short === 21 ? true : short === 20 ? false : null;
  };
  return read(0);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function toolName(value: unknown): string | null {
  const tool = asRecord(Array.isArray(value) ? value[0] : value);
  const name = text(tool.name);
  const version = text(tool.version);
  return name && version ? `${name}/${version}` : name;
}
