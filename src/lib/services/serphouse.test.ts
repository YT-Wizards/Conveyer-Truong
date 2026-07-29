import { describe, it, expect } from "vitest";
import { parseSerphouseImages, serphouseFullSize, parseOgImage } from "./visual-source";

/**
 * SERPHouse bing-image parsing. The item shape and envelope here are pinned from
 * a LIVE response (2026-07-28): { results: { results: [ { position, title,
 * original, source_url } ] } }, with `original` an HTML-entity-escaped
 * th.bing.com cache URL (small w/h crop) and some items missing `original`
 * entirely. The parser must dig out the array, rewrite Bing cache URLs to their
 * NATIVE size (the cache stores only ~474px thumbs — an oversized box request
 * returns a white-padded canvas, never the original; see visual-source.ts), and
 * drop junk items rather than throw.
 */
describe("serphouseFullSize", () => {
  it("strips ALL params from a th.bing.com URL — native cache size, no padded box", () => {
    expect(
      serphouseFullSize("https://th.bing.com/th/id/OIP.abc123?w=287&amp;h=180&amp;c=7&amp;r=0&amp;o=7&amp;pid=1.7&amp;rm=3")
    ).toBe("https://th.bing.com/th/id/OIP.abc123");
  });

  it("only decodes entities on a non-Bing URL — never rewrites someone else's params", () => {
    expect(serphouseFullSize("https://example.com/photo.jpg?a=1&amp;b=2")).toBe("https://example.com/photo.jpg?a=1&b=2");
  });
});

describe("parseSerphouseImages", () => {
  const item = {
    position: 1,
    title: "Ancient Roman Colosseum",
    original: "https://th.bing.com/th/id/OIP.b_cQSwFOty0CnARgdXOjhAHaEK?w=287&amp;h=180&amp;c=7&amp;pid=1.7",
    source_url: "https://example.com/colosseum-page",
  };

  it("parses the live results.results array envelope, rewriting the Bing URL to native size", () => {
    const hits = parseSerphouseImages({ status: "success", msg: "", results: { results: [item] } });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      kind: "image",
      url: "https://th.bing.com/th/id/OIP.b_cQSwFOty0CnARgdXOjhAHaEK",
      thumbUrl: "https://th.bing.com/th/id/OIP.b_cQSwFOty0CnARgdXOjhAHaEK?w=287&h=180&c=7&pid=1.7",
      sourceUrl: "https://example.com/colosseum-page",
    });
  });

  it("accepts a flat results array or an images array as fallback envelopes", () => {
    expect(parseSerphouseImages({ results: [item] })).toHaveLength(1);
    expect(parseSerphouseImages({ images: [item] })).toHaveLength(1);
  });

  it("passes a direct (non-Bing) original through untouched", () => {
    const hits = parseSerphouseImages({ results: { results: [{ position: 2, original: "https://example.com/full.jpg", source_url: "https://example.com/p" }] } });
    expect(hits[0].url).toBe("https://example.com/full.jpg");
    expect(hits[0].thumbUrl).toBe("https://example.com/full.jpg");
  });

  it("drops items without a usable http(s) original instead of throwing", () => {
    // The live Google-image SERP returned original:"" on every item; bing-image
    // returns it empty on ~1 in 5. Both must be skipped, as must data: URIs.
    const hits = parseSerphouseImages({
      results: { results: [{ position: 1, original: "" }, { original: "data:image/png;base64,xxx" }, { title: "no url" }, item, null] },
    });
    expect(hits).toHaveLength(1);
  });

  it("drops watermarked stock-agency pages (their previews carry watermarks)", () => {
    const stock = (host: string) => ({
      position: 1,
      original: "https://th.bing.com/th/id/OIP.stock?w=287&amp;h=180",
      source_url: `https://${host}/some-photo`,
    });
    for (const host of ["www.dreamstime.com", "www.alamy.com", "www.istockphoto.com", "www.shutterstock.com", "stock.adobe.com", "www.gettyimages.com"]) {
      expect(parseSerphouseImages({ results: { results: [stock(host)] } })).toHaveLength(0);
    }
    // Not fooled by lookalikes; keeps ordinary sites.
    expect(parseSerphouseImages({ results: { results: [stock("myalamy.example.com")] } })).toHaveLength(1);
    expect(parseSerphouseImages({ results: { results: [stock("www.nps.gov")] } })).toHaveLength(1);
  });

  it("returns [] for empty, malformed or unexpected payloads", () => {
    for (const payload of [null, undefined, {}, { results: null }, { results: { results: "nope" } }, "junk", 42]) {
      expect(parseSerphouseImages(payload)).toEqual([]);
    }
  });
});

describe("parseOgImage", () => {
  it("extracts og:image with property before content", () => {
    expect(parseOgImage(`<head><meta property="og:image" content="https://example.com/full.jpg"/></head>`))
      .toBe("https://example.com/full.jpg");
  });

  it("extracts og:image with content before property, decoding entities", () => {
    expect(parseOgImage(`<meta content="https://example.com/a.jpg?x=1&amp;y=2" property="og:image">`))
      .toBe("https://example.com/a.jpg?x=1&y=2");
  });

  it("accepts twitter:image and og:image:secure_url variants", () => {
    expect(parseOgImage(`<meta name="twitter:image" content="https://example.com/t.jpg">`)).toBe("https://example.com/t.jpg");
    expect(parseOgImage(`<meta property="og:image:secure_url" content="https://example.com/s.jpg">`)).toBe("https://example.com/s.jpg");
  });

  it("returns null when absent or non-http", () => {
    expect(parseOgImage(`<meta property="og:image" content="/relative.jpg">`)).toBeNull();
    expect(parseOgImage(`<head><title>nothing</title></head>`)).toBeNull();
  });
});
