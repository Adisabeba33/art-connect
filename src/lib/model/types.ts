// ---------------------------------------------------------------------------
// What we store. Follows §8 of the brief.
//
// §9 asks that the internal model stay publishable — that it could become the
// open format later without a rewrite. So the rule here is: a field either
// describes the artwork as the world would see it, or it is bookkeeping that
// is clearly separated (sync counters, verification tokens, our own slug). No
// half-private fields buried among the public ones.
// ---------------------------------------------------------------------------

export type GalleryStatus = "draft" | "verified" | "published" | "suspended";
export type VerificationMethod = "dns-txt" | "file" | "meta" | "manifest";
export type ArtworkStatus = "published" | "hidden" | "removed";
export type Availability = "for_sale" | "sold" | "reserved" | "not_for_sale";
export type PriceVisibility = "public" | "on_request";

export interface Gallery {
  id: string;
  domain: string;
  /** Our address for them: /g/<slug>. Ours to assign, never taken from the site. */
  slug: string;
  ownerUserId?: string;
  status: GalleryStatus;

  name: string;
  description?: string;
  siteUrl: string;
  creatorName?: string;
  contactUrl?: string;
  contactEmail?: string;

  /** What the gallery said we may do with its images. Absent = conservative. */
  permissions?: {
    index?: boolean;
    storeImages?: boolean;
    displayImages?: boolean;
    attributionRequired?: boolean;
  };

  verificationMethod?: VerificationMethod;
  verificationToken?: string;
  /** §6: a token is good for seven days. */
  tokenExpiresAt?: string;
  verifiedAt?: string;
  /** §6: re-checked every 30 days, because domains change hands. */
  lastVerifiedAt?: string;

  importStrategy?: string;
  lastSyncAt?: string;
  /** §7: five in a row and we email the artist and back off. */
  syncErrorCount: number;
  /** ETag from the last successful fetch, for conditional requests. */
  lastEtag?: string;

  createdAt: string;
  updatedAt: string;
}

export interface Artwork {
  id: string;
  galleryId: string;
  /**
   * The id on the artist's own site. §8 calls this out as load-bearing and it
   * is: match on anything else and the first rename becomes a duplicate.
   */
  sourceId: string;
  /** The work's page on the artist's site — where a visitor is sent. */
  canonicalUrl: string;

  title: string;
  descriptionHtml?: string;
  descriptionText?: string;
  year?: number;

  /** Verbatim from the site. Kept even after we normalise, so we can re-derive. */
  mediumRaw?: string;
  mediumNormalized?: string;
  artform?: string;
  support?: string;

  height?: number;
  width?: number;
  depth?: number;
  unit?: string;

  /** §8: integer minor units. Never a float. */
  priceAmount?: number;
  priceCurrency?: string;
  priceVisibility?: PriceVisibility;

  availability?: Availability;
  status: ArtworkStatus;

  /** 0–1. Below 0.8 the cabinet asks the artist to look at it. */
  confidence: number;

  /**
   * §8 asks for an `edited_by_artist` flag so a sync cannot overwrite a manual
   * correction. Stored per field instead of as one boolean, because the
   * boolean has a failure mode worth avoiding: an artist who fixes one price
   * would freeze the entire record, and every later change on their own site —
   * new description, new photograph, marked sold — would stop reaching us.
   * Per field, we protect exactly what they touched. `editedByArtist` is
   * derived from this for anything that wants the simple answer.
   */
  editedFields: string[];

  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

export const editedByArtist = (a: Pick<Artwork, "editedFields">) => a.editedFields.length > 0;

export interface Image {
  id: string;
  artworkId: string;
  role: "primary" | "additional";
  /** Where it lives on the artist's site. */
  sourceUrl: string;
  /** Where our copy lives, once the image pipeline exists. Unset until then. */
  storageKey?: string;
  width?: number;
  height?: number;
  contentHash?: string;
  altText?: string;
  position: number;
}

export type ImportStatus = "success" | "failed" | "needs_review";

export interface ImportRun {
  id: string;
  galleryId: string;
  startedAt: string;
  finishedAt?: string;
  strategyUsed?: string;
  itemsFound: number;
  itemsCreated: number;
  itemsUpdated: number;
  itemsRemoved: number;
  /** Skipped because the artist had edited them. Worth showing, not hiding. */
  itemsProtected: number;
  status: ImportStatus;
  errorLog?: string;
  notes?: string[];
}

/**
 * §5: the raw response, kept apart from the parsed result. When the parser
 * improves we have to re-read everything we ever fetched, and without this
 * that is simply not possible.
 */
export interface RawPayload {
  id: string;
  galleryId: string;
  fetchedAt: string;
  url: string;
  contentType?: string;
  etag?: string;
  body: string;
}

/**
 * What a strategy produces: an artwork as read from the site, before it is
 * matched against anything we already hold.
 */
export interface ParsedArtwork {
  sourceId: string;
  canonicalUrl: string;
  title: string;
  descriptionHtml?: string;
  descriptionText?: string;
  year?: number;
  mediumRaw?: string;
  artform?: string;
  height?: number;
  width?: number;
  depth?: number;
  unit?: string;
  priceAmount?: number;
  priceCurrency?: string;
  priceVisibility?: PriceVisibility;
  availability?: Availability;
  /** A site may state a work is gone rather than just dropping it. */
  status: "published" | "removed";
  confidence: number;
  contentHash: string;
  images: Array<Omit<Image, "id" | "artworkId">>;
}

export interface ParsedGallery {
  name: string;
  siteUrl: string;
  description?: string;
  creatorName?: string;
  contactUrl?: string;
  contactEmail?: string;
  permissions?: Gallery["permissions"];
  /** A token echoed by the site, which verifies it in the same breath (§6). */
  verificationToken?: string;
}
