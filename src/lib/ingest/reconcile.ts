// ---------------------------------------------------------------------------
// Folding a freshly-read catalogue into the one we already hold.
//
// Three of the acceptance criteria in §13 are decided entirely in this file:
//   - a repeat sync creates no duplicates and overwrites no manual correction
//   - a work removed from the artist's site disappears here within a day
//   - the artist's site being briefly unreachable never empties their gallery
//
// It is deliberately pure. Given the same inputs it produces the same plan and
// touches nothing, so the awkward cases — an empty manifest, a renamed work, a
// price the artist fixed by hand — are ordinary unit tests rather than
// something you can only observe by breaking a real gallery.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import type { Artwork, Image, ParsedArtwork } from "../model/types";

/** Fields a sync may write, and therefore fields an artist can protect. */
const SYNCED_FIELDS = [
  "title",
  "descriptionHtml",
  "descriptionText",
  "year",
  "mediumRaw",
  "artform",
  "height",
  "width",
  "depth",
  "unit",
  "priceAmount",
  "priceCurrency",
  "priceVisibility",
  "availability",
  "canonicalUrl",
] as const;

export type SyncedField = (typeof SYNCED_FIELDS)[number];

export interface ReconcileOptions {
  galleryId: string;
  now?: string;
  /**
   * How much of a catalogue may vanish in one run before we stop trusting it.
   *
   * A manifest that suddenly lists nothing is far more often a half-finished
   * deploy, a CDN serving an error page as 200, or a plugin that broke than it
   * is an artist deleting their life's work. Past this share the removals are
   * held back and the run is marked for a human, which costs a day of staleness
   * in the rare real case and saves the entire gallery in the common false one.
   */
  removalGuardRatio?: number;
  /** Below this many stored works the ratio is noise, so the guard stays off. */
  removalGuardMinimum?: number;
}

export interface ReconcilePlan {
  creates: Artwork[];
  updates: Artwork[];
  /** Kept, not deleted — status flipped to "removed" (§7). */
  removals: Artwork[];
  unchanged: number;
  /** What a sync wanted to change and did not, because the artist had. */
  protectedEdits: Array<{ sourceId: string; fields: string[] }>;
  /** Images for created works, keyed by artwork id. */
  imagesByArtwork: Map<string, Image[]>;
  status: "success" | "needs_review";
  notes: string[];
}

const imagesFor = (artworkId: string, parsed: ParsedArtwork): Image[] =>
  parsed.images.map((image) => ({ ...image, id: randomUUID(), artworkId }));

function toNewArtwork(parsed: ParsedArtwork, galleryId: string, now: string): Artwork {
  return {
    id: randomUUID(),
    galleryId,
    sourceId: parsed.sourceId,
    canonicalUrl: parsed.canonicalUrl,
    title: parsed.title,
    ...(parsed.descriptionHtml && { descriptionHtml: parsed.descriptionHtml }),
    ...(parsed.descriptionText && { descriptionText: parsed.descriptionText }),
    ...(parsed.year !== undefined && { year: parsed.year }),
    ...(parsed.mediumRaw && { mediumRaw: parsed.mediumRaw }),
    ...(parsed.artform && { artform: parsed.artform }),
    ...(parsed.height !== undefined && { height: parsed.height }),
    ...(parsed.width !== undefined && { width: parsed.width }),
    ...(parsed.depth !== undefined && { depth: parsed.depth }),
    ...(parsed.unit && { unit: parsed.unit }),
    ...(parsed.priceAmount !== undefined && { priceAmount: parsed.priceAmount }),
    ...(parsed.priceCurrency && { priceCurrency: parsed.priceCurrency }),
    ...(parsed.priceVisibility && { priceVisibility: parsed.priceVisibility }),
    ...(parsed.availability && { availability: parsed.availability }),
    status: parsed.status === "removed" ? "removed" : "published",
    confidence: parsed.confidence,
    editedFields: [],
    contentHash: parsed.contentHash,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Copies synced fields across, skipping any the artist has taken ownership of.
 * Returns the merged record and the names of the fields it left alone.
 */
function merge(existing: Artwork, parsed: ParsedArtwork, now: string) {
  const incoming = toNewArtwork(parsed, existing.galleryId, now);
  const protectedFields: string[] = [];
  const next: Artwork = { ...existing };

  for (const field of SYNCED_FIELDS) {
    if (existing.editedFields.includes(field)) {
      // §8: the artist corrected this. A parser does not get to undo that.
      if (existing[field] !== incoming[field]) protectedFields.push(field);
      continue;
    }
    (next[field] as Artwork[SyncedField]) = incoming[field];
  }

  next.confidence = parsed.confidence;
  // A work that had been marked removed and is listed again is simply back.
  next.status = parsed.status === "removed" ? "removed" : "published";
  // The hash records which version of the source we have already folded in —
  // not a hash of what we store. Storing the incoming hash even when a
  // protected field kept us from applying part of it is what stops the next
  // run from seeing the same diff again, forever.
  next.contentHash = parsed.contentHash;
  next.updatedAt = now;

  return { next, protectedFields };
}

export function reconcile(
  existing: Artwork[],
  incoming: ParsedArtwork[],
  options: ReconcileOptions
): ReconcilePlan {
  const now = options.now ?? new Date().toISOString();
  const guardRatio = options.removalGuardRatio ?? 0.5;
  const guardMinimum = options.removalGuardMinimum ?? 5;

  const bySourceId = new Map(existing.map((a) => [a.sourceId, a]));
  const seen = new Set<string>();

  const creates: Artwork[] = [];
  const updates: Artwork[] = [];
  const protectedEdits: ReconcilePlan["protectedEdits"] = [];
  const imagesByArtwork = new Map<string, Image[]>();
  const notes: string[] = [];
  let unchanged = 0;

  for (const parsed of incoming) {
    seen.add(parsed.sourceId);
    const current = bySourceId.get(parsed.sourceId);

    // Matching on source_id and nothing else is what keeps a retitled work an
    // update instead of a second copy sitting beside the original.
    if (!current) {
      const created = toNewArtwork(parsed, options.galleryId, now);
      creates.push(created);
      imagesByArtwork.set(created.id, imagesFor(created.id, parsed));
      continue;
    }

    if (current.contentHash === parsed.contentHash && current.status !== "removed") {
      unchanged++;
      continue;
    }

    const { next, protectedFields } = merge(current, parsed, now);
    updates.push(next);
    imagesByArtwork.set(next.id, imagesFor(next.id, parsed));
    if (protectedFields.length) {
      protectedEdits.push({ sourceId: parsed.sourceId, fields: protectedFields });
    }
  }

  // Anything we hold that the site no longer lists. Kept and hidden, never
  // deleted: a work that comes back should come back with its history.
  const missing = existing.filter((a) => !seen.has(a.sourceId) && a.status !== "removed");

  const total = existing.filter((a) => a.status !== "removed").length;
  const guardTriggered =
    total >= guardMinimum && missing.length > 0 && missing.length / total > guardRatio;

  if (guardTriggered) {
    notes.push(
      `held back ${missing.length} of ${total} removals — more than ${Math.round(
        guardRatio * 100
      )}% of the catalogue disappeared in one run, which is more likely a broken ` +
        `response than a deletion. Nothing was removed; this run needs a look.`
    );
    return {
      creates,
      updates,
      removals: [],
      unchanged,
      protectedEdits,
      imagesByArtwork,
      status: "needs_review",
      notes,
    };
  }

  const removals = missing.map((a) => ({
    ...a,
    status: "removed" as const,
    updatedAt: now,
  }));

  return {
    creates,
    updates,
    removals,
    unchanged,
    protectedEdits,
    imagesByArtwork,
    status: "success",
    notes,
  };
}
