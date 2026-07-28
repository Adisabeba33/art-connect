// A JSON-file implementation of the Store.
//
// Chosen so the connect flow can be run and tested end to end without standing
// up Postgres first. It is honest about what it is: single-process, no
// indexes, whole file rewritten per write, no transactions. That is fine for a
// handful of galleries and unacceptable the moment ingest runs on more than
// one worker — at which point the Postgres implementation lands behind the
// same interface and nothing above it changes.
//
// Raw payloads are the one part that will need thought at that point: §5 wants
// every response kept for re-parsing later, and that is a blob column or object
// storage, not a row people expect to read.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Artwork, Gallery, Image, ImportRun, RawPayload } from "../model/types";
import type { Store } from "./types";

interface Database {
  galleries: Gallery[];
  artworks: Artwork[];
  images: Image[];
  importRuns: ImportRun[];
  rawPayloads: RawPayload[];
}

const empty = (): Database => ({
  galleries: [],
  artworks: [],
  images: [],
  importRuns: [],
  rawPayloads: [],
});

export class FileStore implements Store {
  private readonly file: string;
  private cache: Database | null = null;
  /** Serialises writes; without it two concurrent saves lose one of them. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(file = process.env.ART_CONNECT_DATA ?? "data/store.json") {
    this.file = path.resolve(file);
  }

  private async load(): Promise<Database> {
    if (this.cache) return this.cache;
    try {
      const text = await readFile(this.file, "utf8");
      this.cache = { ...empty(), ...(JSON.parse(text) as Partial<Database>) };
    } catch {
      this.cache = empty();
    }
    return this.cache;
  }

  /** Read-modify-write, one at a time. */
  private write<T>(mutate: (db: Database) => T | Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      const db = await this.load();
      const result = await mutate(db);
      await mkdir(path.dirname(this.file), { recursive: true });
      await writeFile(this.file, JSON.stringify(db, null, 2), "utf8");
      return result;
    });
    // Keep the chain alive even when a caller's mutation throws.
    this.queue = next.catch(() => undefined);
    return next;
  }

  async createGallery(gallery: Gallery): Promise<Gallery> {
    return this.write((db) => {
      db.galleries.push(gallery);
      return gallery;
    });
  }

  async getGallery(id: string): Promise<Gallery | null> {
    return (await this.load()).galleries.find((g) => g.id === id) ?? null;
  }

  async getGalleryByDomain(domain: string): Promise<Gallery | null> {
    const wanted = domain.toLowerCase();
    return (await this.load()).galleries.find((g) => g.domain === wanted) ?? null;
  }

  async getGalleryBySlug(slug: string): Promise<Gallery | null> {
    return (await this.load()).galleries.find((g) => g.slug === slug) ?? null;
  }

  async listGalleries(): Promise<Gallery[]> {
    return [...(await this.load()).galleries];
  }

  async updateGallery(id: string, patch: Partial<Gallery>): Promise<Gallery> {
    return this.write((db) => {
      const index = db.galleries.findIndex((g) => g.id === id);
      if (index === -1) throw new Error(`no gallery ${id}`);
      const updated = {
        ...db.galleries[index]!,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      db.galleries[index] = updated;
      return updated;
    });
  }

  async listArtworks(galleryId: string): Promise<Artwork[]> {
    return (await this.load()).artworks.filter((a) => a.galleryId === galleryId);
  }

  async saveArtworks(artworks: Artwork[]): Promise<void> {
    if (!artworks.length) return;
    await this.write((db) => {
      for (const artwork of artworks) {
        const index = db.artworks.findIndex((a) => a.id === artwork.id);
        if (index === -1) db.artworks.push(artwork);
        else db.artworks[index] = artwork;
      }
    });
  }

  async listImages(artworkIds: string[]): Promise<Image[]> {
    const wanted = new Set(artworkIds);
    return (await this.load()).images.filter((i) => wanted.has(i.artworkId));
  }

  async replaceImages(artworkId: string, images: Image[]): Promise<void> {
    await this.write((db) => {
      db.images = db.images.filter((i) => i.artworkId !== artworkId);
      db.images.push(...images);
    });
  }

  async createImportRun(run: ImportRun): Promise<ImportRun> {
    return this.write((db) => {
      db.importRuns.push(run);
      return run;
    });
  }

  async updateImportRun(id: string, patch: Partial<ImportRun>): Promise<ImportRun> {
    return this.write((db) => {
      const index = db.importRuns.findIndex((r) => r.id === id);
      if (index === -1) throw new Error(`no import run ${id}`);
      const updated = { ...db.importRuns[index]!, ...patch };
      db.importRuns[index] = updated;
      return updated;
    });
  }

  async listImportRuns(galleryId: string, limit = 20): Promise<ImportRun[]> {
    return (await this.load()).importRuns
      .filter((r) => r.galleryId === galleryId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);
  }

  async saveRawPayload(payload: RawPayload): Promise<void> {
    await this.write((db) => {
      db.rawPayloads.push(payload);
      // Unbounded growth is a real problem here — a daily sync of a large
      // catalogue is megabytes a day. Trimmed to the most recent few per
      // gallery until these move to object storage.
      const mine = db.rawPayloads.filter((p) => p.galleryId === payload.galleryId);
      if (mine.length > 5) {
        const drop = new Set(
          mine
            .sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt))
            .slice(0, mine.length - 5)
            .map((p) => p.id)
        );
        db.rawPayloads = db.rawPayloads.filter((p) => !drop.has(p.id));
      }
    });
  }

  async listRawPayloads(galleryId: string, limit = 5): Promise<RawPayload[]> {
    return (await this.load()).rawPayloads
      .filter((p) => p.galleryId === galleryId)
      .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
      .slice(0, limit);
  }
}

let shared: Store | null = null;
export function getStore(): Store {
  if (!shared) shared = new FileStore();
  return shared;
}
