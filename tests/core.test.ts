import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCliArgs } from "../src/cli.js";
import { detectLookupKind } from "../src/core/detect.js";
import { EvidenceCollector } from "../src/core/evidence.js";
import { formatLookupResult } from "../src/core/format.js";
import { getSchemaDocument } from "../src/core/schemas.js";
import { SCHEMA_VERSION, type LookupResult } from "../src/types.js";

describe("detectLookupKind", () => {
  it("detects email addresses", () => {
    const res = detectLookupKind("Support@DeepSearch.app");
    assert.equal(res.kind, "email");
    assert.equal(res.normalized, "support@deepsearch.app");
  });

  it("detects explicit @handles", () => {
    const res = detectLookupKind("@torvalds");
    assert.equal(res.kind, "handle");
    assert.equal(res.normalized, "torvalds");
  });

  it("detects 17-character VINs", () => {
    const res = detectLookupKind("1HGCM82633A004352");
    assert.equal(res.kind, "vin");
    assert.equal(res.normalized, "1HGCM82633A004352");
  });

  it("detects phone numbers", () => {
    const res = detectLookupKind("+1 (415) 555-0100");
    assert.equal(res.kind, "phone");
  });

  it("detects bare domains and web URLs", () => {
    const bare = detectLookupKind("www.stripe.com");
    assert.equal(bare.kind, "domain");
    assert.equal(bare.normalized, "stripe.com");

    const webUrl = detectLookupKind("https://deepsearch.app/ai/mcp");
    assert.equal(webUrl.kind, "domain");
    assert.equal(webUrl.normalized, "deepsearch.app");
  });

  it("detects remote image URLs and local photo paths", () => {
    assert.equal(detectLookupKind("https://example.com/photos/shot.jpg").kind, "photo");
    assert.equal(detectLookupKind("./fixtures/sample.png").kind, "photo");
  });

  it("detects street addresses and company names", () => {
    assert.equal(detectLookupKind("1600 Pennsylvania Ave NW, Washington, DC").kind, "address");
    assert.equal(detectLookupKind("Stripe Inc").kind, "company");
  });
});

describe("EvidenceCollector", () => {
  it("deduplicates identical receipts and respects maxEvidence", () => {
    const c = new EvidenceCollector();
    const id1 = c.add({
      source: "rdap",
      url: "https://rdap.org/domain/example.com",
      fetchedAt: "2026-12-18T00:00:00.000Z",
      method: "http-get",
      status: 200,
      confidence: "official",
      excerpt: "ok",
    });
    const id2 = c.add({
      source: "rdap",
      url: "https://rdap.org/domain/example.com",
      fetchedAt: "2026-12-18T00:00:01.000Z",
      method: "http-get",
      status: 200,
      confidence: "official",
      excerpt: "ok",
    });
    const id3 = c.add({
      source: "dns",
      url: "dns://example.com",
      fetchedAt: "2026-12-18T00:00:01.000Z",
      method: "dns",
      confidence: "official",
      excerpt: "A=1",
    });
    assert.equal(id1, "ev_1");
    assert.equal(id2, "ev_1");
    assert.equal(id3, "ev_2");
    assert.equal(c.list().length, 2);
    assert.equal(c.list(1).length, 1);
  });
});

describe("formatLookupResult & schemas", () => {
  it("formats markdown, pretty json, and single-line compact json", () => {
    const sample: LookupResult<{ ok: boolean }> = {
      schemaVersion: SCHEMA_VERSION,
      kind: "domain",
      query: "example.com",
      normalizedQuery: "example.com",
      retrievedAt: "2026-12-18T00:00:00.000Z",
      mode: "free-public",
      status: "ok",
      summary: "Example domain check.",
      candidates: [
        {
          id: "domain:example.com",
          label: "example.com",
          kind: "domain",
          confidence: 0.95,
          summary: "Active DNS",
          identifiers: { domain: "example.com" },
          signals: ["SPF present"],
          evidenceIds: ["ev_1"],
          url: "https://example.com",
        },
      ],
      data: { ok: true },
      warnings: ["Sample warning"],
      unknowns: ["Sample unknown"],
      evidence: [
        {
          id: "ev_1",
          source: "dns",
          url: "dns://example.com",
          fetchedAt: "2026-12-18T00:00:00.000Z",
          method: "dns",
          confidence: "official",
        },
      ],
      meta: {
        durationMs: 12,
        sourcesQueried: ["dns"],
        sourcesSucceeded: ["dns"],
        sourcesFailed: [],
      },
    };

    const md = formatLookupResult(sample, "markdown");
    assert.match(md, /# DOMAIN Lookup: example\.com/);
    assert.match(md, /## Distinct Candidates \(1\)/);
    assert.match(md, /## Unknowns & Limits/);
    assert.match(md, /`ev_1`/);

    const compact = formatLookupResult(sample, "compact");
    assert.equal(compact.includes("\n"), false);
    assert.deepEqual(JSON.parse(compact).query, "example.com");

    const schema = getSchemaDocument("vin");
    assert.equal(schema.schemaVersion, SCHEMA_VERSION);
  });

  it("parses CLI flags cleanly and rejects unknown flags", () => {
    const parsed = parseCliArgs([
      "handle",
      "torvalds",
      "--platforms",
      "github,bluesky",
      "--compact",
      "--timeout",
      "5000",
    ]);
    assert.equal(parsed.command, "handle");
    assert.deepEqual(parsed.positional, ["torvalds"]);
    assert.deepEqual(parsed.platforms, ["github", "bluesky"]);
    assert.equal(parsed.format, "compact");
    assert.equal(parsed.timeoutMs, 5000);

    assert.throws(() => parseCliArgs(["handle", "x", "--platforms", "notarealplatform"]));
    assert.throws(() => parseCliArgs(["domain", "example.com", "--unknown-flag"]));
  });
});
