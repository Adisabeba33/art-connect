import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { galleryConnectStrategy } from "@/lib/strategies/gallery-connect";
import { resetRateLimits } from "@/lib/net/rate-limit";
import { manifestServer, startServer, type TestServer } from "./helpers/server";

/** The real document Duke&Lume publishes, captured verbatim. */
const DUKE_LUME = JSON.parse(
  readFileSync(new URL("./fixtures/duke-lume.manifest.json", import.meta.url), "utf8")
) as Record<string, unknown>;

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
  resetRateLimits();
});

/**
 * The manifest is served from a local port but declares dukelume.com URLs,
 * which is exactly how the strategy sees the world: the domain the artist
 * connected and the origin we fetch from are separate inputs.
 */
async function read(body: unknown, options: { etag?: string; domain?: string } = {}) {
  server = await startServer(manifestServer(body, options.etag ?? '"v1"'));
  return galleryConnectStrategy.run({
    domain: options.domain ?? "dukelume.com",
    origin: server.origin,
    allowPrivate: true,
    minHostIntervalMs: 0,
  });
}

describe("reading a real manifest", () => {
  it("reads Duke&Lume's catalogue whole", async () => {
    const result = await read(DUKE_LUME);
    expect(result.outcome).toBe("ok");
    if (result.outcome !== "ok") return;

    expect(result.artworks).toHaveLength(39);
    expect(result.gallery.name).toBe("Duke&Lume");
    expect(result.gallery.permissions?.storeImages).toBe(true);

    for (const artwork of result.artworks) {
      expect(artwork.sourceId).toBeTruthy();
      expect(artwork.canonicalUrl).toMatch(/^https:\/\/dukelume\.com\/artwork\//);
      expect(artwork.title).toBeTruthy();
      // Declared data, read rather than inferred — nothing for the artist to
      // correct, which is the entire argument for the format.
      expect(artwork.confidence).toBe(1);
      expect(artwork.contentHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("keeps the raw response for re-parsing later (§5)", async () => {
    const result = await read(DUKE_LUME);
    if (result.outcome !== "ok") throw new Error("expected ok");
    expect(result.raw).toHaveLength(1);
    expect(JSON.parse(result.raw[0]!.body)).toEqual(DUKE_LUME);
    expect(result.raw[0]!.etag).toBe('"v1"');
  });

  it("carries prices and availability across", async () => {
    const result = await read(DUKE_LUME);
    if (result.outcome !== "ok") throw new Error("expected ok");
    const sovereign = result.artworks.find((a) => a.sourceId === "the-sovereign");
    expect(sovereign?.availability).toBe("for_sale");
    // "priced, ask us" is a statement, and distinct from saying nothing.
    expect(sovereign?.priceVisibility).toBe("on_request");
    expect(sovereign?.priceAmount).toBeUndefined();
    expect(sovereign?.images[0]?.role).toBe("primary");
  });

  it("hashes the same document to the same values twice", async () => {
    const first = await read(DUKE_LUME);
    const second = await read(DUKE_LUME);
    if (first.outcome !== "ok" || second.outcome !== "ok") throw new Error("expected ok");
    expect(first.artworks.map((a) => a.contentHash)).toEqual(
      second.artworks.map((a) => a.contentHash)
    );
  });
});

describe("conditional requests", () => {
  it("reports not-modified rather than an empty catalogue on 304", async () => {
    server = await startServer(manifestServer(DUKE_LUME, '"v1"'));
    const result = await galleryConnectStrategy.run({
      domain: "dukelume.com",
      origin: server.origin,
      etag: '"v1"',
      allowPrivate: true,
      minHostIntervalMs: 0,
    });
    // The distinction that keeps §13 honest: "nothing changed" must never be
    // representable as "the artist deleted everything".
    expect(result.outcome).toBe("not-modified");
    expect(server.requests[0]?.headers["if-none-match"]).toBe('"v1"');
  });
});

describe("refusing what it should", () => {
  it("moves on when there is no manifest", async () => {
    server = await startServer((_req, res) => res.writeHead(404).end("nope"));
    const result = await galleryConnectStrategy.run({
      domain: "example.com",
      origin: server.origin,
      allowPrivate: true,
      minHostIntervalMs: 0,
    });
    expect(result.outcome).toBe("not-applicable");
  });

  it("moves on when the response is not a manifest", async () => {
    expect((await read("<html>not json</html>")).outcome).toBe("not-applicable");
    expect((await read({ hello: "world" })).outcome).toBe("not-applicable");
  });

  it("stops at a major version it does not understand", async () => {
    // Guessing at a format that has redefined its fields is worse than
    // declining — it would import confidently wrong data.
    const result = await read({ ...DUKE_LUME, gallery_connect: "1.0" });
    expect(result.outcome).toBe("error");
  });

  it("refuses works that claim a URL on another domain", async () => {
    const result = await read({
      gallery_connect: "0.1",
      gallery: { name: "Thief", url: "https://thief.example" },
      artworks: [
        {
          source_id: "stolen",
          title: "Someone else's work",
          canonical_url: "https://dukelume.com/artwork/the-sovereign",
          status: "published",
        },
        {
          source_id: "mine",
          title: "Their own work",
          canonical_url: "https://thief.example/art/1",
          status: "published",
        },
      ],
      artworks_count: 2,
    }, { domain: "thief.example" });

    if (result.outcome !== "ok") throw new Error("expected ok");
    expect(result.artworks.map((a) => a.sourceId)).toEqual(["mine"]);
    expect(result.notes?.join(" ")).toMatch(/not on thief\.example/);
  });

  it("keeps the first of a repeated source_id instead of storing both", async () => {
    const result = await read({
      gallery_connect: "0.1",
      gallery: { name: "Twice", url: "https://twice.example" },
      artworks: [
        { source_id: "a", title: "First", canonical_url: "https://twice.example/1" },
        { source_id: "a", title: "Second", canonical_url: "https://twice.example/2" },
      ],
      artworks_count: 2,
    }, { domain: "twice.example" });

    if (result.outcome !== "ok") throw new Error("expected ok");
    expect(result.artworks).toHaveLength(1);
    expect(result.artworks[0]!.title).toBe("First");
    expect(result.notes?.join(" ")).toMatch(/repeated source_id/);
  });

  it("drops an entry missing any of the three load-bearing fields", async () => {
    const result = await read({
      gallery_connect: "0.1",
      gallery: { name: "Partial", url: "https://partial.example" },
      artworks: [
        { title: "No id", canonical_url: "https://partial.example/1" },
        { source_id: "b", canonical_url: "https://partial.example/2" },
        { source_id: "c", title: "No url" },
        { source_id: "d", title: "Fine", canonical_url: "https://partial.example/4" },
      ],
      artworks_count: 4,
    }, { domain: "partial.example" });

    if (result.outcome !== "ok") throw new Error("expected ok");
    expect(result.artworks.map((a) => a.sourceId)).toEqual(["d"]);
  });

  it("refuses a float price rather than rounding one nobody chose", async () => {
    const result = await read({
      gallery_connect: "0.1",
      gallery: { name: "Floaty", url: "https://floaty.example" },
      artworks: [
        {
          source_id: "a",
          title: "Mispriced",
          canonical_url: "https://floaty.example/1",
          price: { amount: 1200.5, currency: "usd", visibility: "public" },
        },
      ],
      artworks_count: 1,
    }, { domain: "floaty.example" });

    if (result.outcome !== "ok") throw new Error("expected ok");
    expect(result.artworks[0]!.priceAmount).toBeUndefined();
    expect(result.artworks[0]!.priceCurrency).toBe("USD");
    expect(result.notes?.join(" ")).toMatch(/non-integer price/);
  });

  it("strips scripts out of description_html and drops javascript: image URLs", async () => {
    const result = await read({
      gallery_connect: "0.1",
      gallery: { name: "Hostile", url: "https://hostile.example" },
      artworks: [
        {
          source_id: "a",
          title: "Payload",
          canonical_url: "https://hostile.example/1",
          description_html:
            '<p>Real text</p><script>fetch("/steal")</script><img src=x onerror=alert(1)>',
          images: [
            { role: "primary", url: "javascript:alert(1)" },
            { role: "additional", url: "https://cdn.example/ok.jpg" },
          ],
        },
      ],
      artworks_count: 1,
    }, { domain: "hostile.example" });

    if (result.outcome !== "ok") throw new Error("expected ok");
    const artwork = result.artworks[0]!;
    expect(artwork.descriptionHtml).toBe("<p>Real text</p>");
    expect(artwork.descriptionHtml).not.toMatch(/script|onerror/i);
    // Images may live on a CDN, so they are not held to the same-site rule —
    // but they still have to be fetchable over http(s).
    expect(artwork.images.map((i) => i.sourceUrl)).toEqual(["https://cdn.example/ok.jpg"]);
  });
});
