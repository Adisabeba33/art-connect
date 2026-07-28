// The storage seam.
//
// §14 puts PostgreSQL in the stack and that is where this is going — the model
// in model/types.ts is already table-shaped. Everything above this interface is
// written against it rather than against a database, so the swap is one new
// implementation and no changes to ingest, reconcile or the pages.

import type {
  Artwork,
  Gallery,
  Image,
  ImportRun,
  RawPayload,
} from "../model/types";

export interface Store {
  createGallery(gallery: Gallery): Promise<Gallery>;
  getGallery(id: string): Promise<Gallery | null>;
  getGalleryByDomain(domain: string): Promise<Gallery | null>;
  getGalleryBySlug(slug: string): Promise<Gallery | null>;
  listGalleries(): Promise<Gallery[]>;
  updateGallery(id: string, patch: Partial<Gallery>): Promise<Gallery>;

  listArtworks(galleryId: string): Promise<Artwork[]>;
  saveArtworks(artworks: Artwork[]): Promise<void>;

  listImages(artworkIds: string[]): Promise<Image[]>;
  /** Images are a projection of the source, so a sync replaces them wholesale. */
  replaceImages(artworkId: string, images: Image[]): Promise<void>;

  createImportRun(run: ImportRun): Promise<ImportRun>;
  updateImportRun(id: string, patch: Partial<ImportRun>): Promise<ImportRun>;
  listImportRuns(galleryId: string, limit?: number): Promise<ImportRun[]>;

  saveRawPayload(payload: RawPayload): Promise<void>;
  listRawPayloads(galleryId: string, limit?: number): Promise<RawPayload[]>;
}
