import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileStore } from "@/lib/store/file-store";
import { runImport } from "@/lib/ingest/run";
import { resetRateLimits } from "@/lib/net/rate-limit";
import type { Gallery } from "@/lib/model/types";
import { manifestServer, startServer, type TestServer } from "./helpers/server";

const DUKE_LUME = JSON.parse(
  readFileSync(new URL("./fixtures/duke-lume.manifest.json", import.meta.url), "utf8")
) as { artworks: Array<Record<string, unknown>>; [key: string]: unknown };

let dir = "";
let store: FileStore;
let server: TestServer | null = null;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "art-connect-"));
  store = new FileStore(path.join(dir, "store.json"));
});

afterEach(async () => {
  await server?.close();
  server = null;
  resetRateLimits();
  await rm(dir, { recursive: true, force: true });
});

/**
 * The domain and the origin are separate on purpose: the gallery is dukelume.com
 * as far as its catalogue is concerned, while the bytes come from a local port.
 */
async function gallery(): Promise<Gallery> {
  return store.createGallery({
    id: "g1",
    domain: "dukelume.com",
    slug: "dukelume",
    status: "draft",
    name: "dukelume.com",
    siteUrl: server!.origin,
    syncErrorCount: 0,
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
  });
}

const run = (g: Gallery) => runImport(store, g, { allowPrivate: true, minHostIntervalMs: 0 });

describe("connecting a real gallery", () => {
  it("imports the whole catalogue in one run", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    const result = await run(await gallery());

    expect(result.run.status).toBe("success");
    expect(result.run.strategyUsed).toBe("gallery-connect");
    expect(result.run.itemsFound).toBe(39);
    expect(result.run.itemsCreated).toBe(39);
    expect(await store.listArtworks("g1")).toHaveLength(39);

    // The gallery is created named after its domain, because that is all we
    // know before reading it. A successful read has to replace that, or every
    // connected gallery ends up published under its DNS name.
    expect(result.gallery.name).toBe("Duke&Lume");
    expect(result.gallery.permissions?.attributionRequired).toBe(true);
    expect(result.gallery.lastEtag).toBe('"v1"');
  });

  it("keeps the raw response so a better parser can re-read it (§5)", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    await run(await gallery());
    const payloads = await store.listRawPayloads("g1");
    expect(payloads).toHaveLength(1);
    expect(JSON.parse(payloads[0]!.body).artworks).toHaveLength(39);
  });

  it("stores images for every work that has one", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    await run(await gallery());
    const artworks = await store.listArtworks("g1");
    const images = await store.listImages(artworks.map((a) => a.id));
    expect(images.length).toBeGreaterThanOrEqual(39);
    // Nothing has been downloaded yet — the image pipeline is the next piece.
    expect(images.every((i) => i.storageKey === undefined)).toBe(true);
  });
});

describe("running it again", () => {
  it("creates no duplicates (§13)", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    const first = await run(await gallery());
    // Second run without the ETag, so the whole document is re-read and
    // re-matched rather than short-circuited by a 304.
    const second = await runImport(store, { ...first.gallery, lastEtag: undefined }, {
      allowPrivate: true,
      minHostIntervalMs: 0,
    });

    expect(second.run.itemsCreated).toBe(0);
    expect(second.run.itemsUpdated).toBe(0);
    expect(await store.listArtworks("g1")).toHaveLength(39);
  });

  it("asks with If-None-Match and does nothing on 304 (§7)", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    const first = await run(await gallery());
    const second = await run(first.gallery);

    expect(second.run.status).toBe("success");
    expect(second.run.itemsFound).toBe(0);
    expect(server.requests.at(-1)?.headers["if-none-match"]).toBe('"v1"');
    expect(await store.listArtworks("g1")).toHaveLength(39);
  });

  it("hides a work the artist deleted, within one run (§13)", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    const first = await run(await gallery());

    const shorter = { ...DUKE_LUME, artworks: DUKE_LUME.artworks.slice(0, 38) };
    await server.close();
    server = await startServer(manifestServer(shorter, '"v2"'));

    const second = await runImport(
      store,
      { ...first.gallery, siteUrl: server.origin },
      { allowPrivate: true, minHostIntervalMs: 0 }
    );

    expect(second.run.itemsRemoved).toBe(1);
    const artworks = await store.listArtworks("g1");
    // Hidden, not deleted: 39 records, one of them removed.
    expect(artworks).toHaveLength(39);
    expect(artworks.filter((a) => a.status === "removed")).toHaveLength(1);
  });
});

describe("when the artist's site misbehaves", () => {
  it("does not empty the gallery when the site is unreachable (§13)", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    const first = await run(await gallery());
    const origin = server.origin;
    await server.close();
    server = null;

    const second = await runImport(
      store,
      { ...first.gallery, siteUrl: origin, lastEtag: undefined },
      { allowPrivate: true, minHostIntervalMs: 0 }
    );

    expect(second.run.status).toBe("failed");
    // The counter that eventually emails the artist and backs off (§7).
    expect(second.gallery.syncErrorCount).toBe(1);
    const artworks = await store.listArtworks("g1");
    expect(artworks).toHaveLength(39);
    expect(artworks.every((a) => a.status === "published")).toBe(true);
  });

  it("does not empty the gallery when the site answers 200 with nothing", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    const first = await run(await gallery());
    await server.close();

    // The nastier case: the site is up, the response is valid, and it is empty.
    server = await startServer(manifestServer({ ...DUKE_LUME, artworks: [] }, '"v2"'));
    const second = await runImport(
      store,
      { ...first.gallery, siteUrl: server.origin },
      { allowPrivate: true, minHostIntervalMs: 0 }
    );

    expect(second.run.status).toBe("needs_review");
    expect(second.run.itemsRemoved).toBe(0);
    const artworks = await store.listArtworks("g1");
    expect(artworks.every((a) => a.status === "published")).toBe(true);
    expect(second.run.notes?.join(" ")).toMatch(/held back/);
  });

  it("does not call it a success when every entry was refused", async () => {
    // A manifest claiming works on someone else's domain: read cleanly, kept
    // nothing. Reporting success would leave the artist looking at an empty
    // gallery next to a green tick and no idea why.
    server = await startServer(
      manifestServer({
        gallery_connect: "0.1",
        gallery: { name: "Elsewhere", url: "https://elsewhere.example" },
        artworks: DUKE_LUME.artworks.slice(0, 3).map((a) => ({
          ...a,
          canonical_url: String(a.canonical_url).replace(
            "https://dukelume.com",
            "https://elsewhere.example"
          ),
        })),
        artworks_count: 3,
      })
    );
    const result = await run(await gallery());

    expect(result.run.status).toBe("needs_review");
    expect(result.run.itemsFound).toBe(0);
    expect(result.run.notes?.[0]).toMatch(/kept none of its 3 entries/);
  });

  it("resets the failure count once a run succeeds", async () => {
    server = await startServer(manifestServer(DUKE_LUME));
    const g = await gallery();
    const result = await run({ ...g, syncErrorCount: 4 });
    expect(result.gallery.syncErrorCount).toBe(0);
  });
});

describe("refusing to fetch an address it should not", () => {
  it("blocks a gallery pointed at cloud metadata (§13)", async () => {
    const g = await store.createGallery({
      id: "g2",
      domain: "metadata.internal",
      slug: "metadata",
      status: "draft",
      name: "metadata",
      siteUrl: "http://169.254.169.254",
      syncErrorCount: 0,
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
    });

    const result = await runImport(store, g, { minHostIntervalMs: 0 });

    expect(result.run.status).toBe("failed");
    // The message has to say we refused, not that the site was unreachable —
    // they lead whoever reads the run log to do very different things.
    expect(result.run.errorLog).toMatch(/refusing to connect/);
    expect(result.run.strategyUsed).toBeUndefined();
  });

  it("blocks localhost (§13)", async () => {
    const g = await store.createGallery({
      id: "g3",
      domain: "localhost.test",
      slug: "local",
      status: "draft",
      name: "local",
      siteUrl: "http://127.0.0.1:9",
      syncErrorCount: 0,
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
    });

    const result = await runImport(store, g, { minHostIntervalMs: 0 });
    expect(result.run.status).toBe("failed");
    expect(result.run.errorLog).toMatch(/loopback/);
  });
});
