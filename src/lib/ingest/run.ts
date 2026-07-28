// ---------------------------------------------------------------------------
// One import run: pick a strategy, read the site, fold the result into what we
// hold, and write down what happened.
//
// The rule that shapes this file: a run either produces a catalogue or it
// produces an error, and an error changes no artwork. §13 asks that a site
// being briefly unreachable must not empty a gallery, and the only reliable
// way to guarantee that is to never reach the reconcile step without data.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { assertHostAllowed, BlockedAddressError } from "../net/safe-fetch";
import { STRATEGIES } from "../strategies";
import type { StrategyContext } from "../strategies/types";
import type { Gallery, ImportRun } from "../model/types";
import type { Store } from "../store/types";
import { reconcile } from "./reconcile";

export interface RunOptions {
  allowPrivate?: boolean;
  minHostIntervalMs?: number;
  /** Skip the conditional request — used when re-reading after a parser change. */
  ignoreEtag?: boolean;
  now?: string;
}

export interface RunOutcome {
  run: ImportRun;
  gallery: Gallery;
}

/**
 * §7: five consecutive failures and the artist gets an email and the polling
 * interval grows. The counter lives on the gallery; sending the mail is the
 * scheduler's job, which does not exist yet.
 */
export const SYNC_FAILURE_THRESHOLD = 5;

export async function runImport(
  store: Store,
  gallery: Gallery,
  options: RunOptions = {}
): Promise<RunOutcome> {
  const now = options.now ?? new Date().toISOString();
  const run = await store.createImportRun({
    id: randomUUID(),
    galleryId: gallery.id,
    startedAt: now,
    itemsFound: 0,
    itemsCreated: 0,
    itemsUpdated: 0,
    itemsRemoved: 0,
    itemsProtected: 0,
    status: "failed",
  });

  const fail = async (reason: string, notes?: string[]): Promise<RunOutcome> => {
    const failed = await store.updateImportRun(run.id, {
      finishedAt: new Date().toISOString(),
      status: "failed",
      errorLog: reason,
      ...(notes?.length && { notes }),
    });
    const updated = await store.updateGallery(gallery.id, {
      syncErrorCount: gallery.syncErrorCount + 1,
    });
    return { run: failed, gallery: updated };
  };

  // Before anything opens a socket. A refusal here is a decision we made, not
  // a site that is down, and it should read that way in the run log.
  try {
    await assertHostAllowed(new URL(gallery.siteUrl).hostname, options.allowPrivate);
  } catch (error) {
    return fail(error instanceof BlockedAddressError ? error.message : String(error));
  }

  const context: StrategyContext = {
    domain: gallery.domain,
    origin: gallery.siteUrl,
    ...(gallery.lastEtag && !options.ignoreEtag && { etag: gallery.lastEtag }),
    ...(options.allowPrivate !== undefined && { allowPrivate: options.allowPrivate }),
    ...(options.minHostIntervalMs !== undefined && {
      minHostIntervalMs: options.minHostIntervalMs,
    }),
  };

  const attempted: string[] = [];
  for (const strategy of STRATEGIES) {
    const result = await strategy.run(context);

    if (result.outcome === "not-applicable") {
      attempted.push(`${strategy.id}: ${result.reason}`);
      continue;
    }

    if (result.outcome === "error") {
      // The strategy applies but could not read the site. Falling through to a
      // lower-confidence strategy would be worse than stopping: it would import
      // a guessed catalogue over a good one.
      return fail(`${strategy.id}: ${result.reason}`, attempted);
    }

    if (result.outcome === "not-modified") {
      const finished = await store.updateImportRun(run.id, {
        finishedAt: new Date().toISOString(),
        strategyUsed: strategy.id,
        status: "success",
        notes: ["site reported no change since the last run"],
      });
      const updated = await store.updateGallery(gallery.id, {
        lastSyncAt: now,
        syncErrorCount: 0,
      });
      return { run: finished, gallery: updated };
    }

    // --- outcome === "ok" ---------------------------------------------------
    for (const raw of result.raw) {
      // §5: kept apart from the parsed result, so a better parser can re-read
      // everything we have ever fetched instead of asking sites to resend it.
      await store.saveRawPayload({
        id: randomUUID(),
        galleryId: gallery.id,
        fetchedAt: now,
        url: raw.url,
        ...(raw.contentType && { contentType: raw.contentType }),
        ...(raw.etag && { etag: raw.etag }),
        body: raw.body,
      });
    }

    const existing = await store.listArtworks(gallery.id);
    const plan = reconcile(existing, result.artworks, { galleryId: gallery.id, now });

    await store.saveArtworks([...plan.creates, ...plan.updates, ...plan.removals]);
    for (const [artworkId, images] of plan.imagesByArtwork) {
      await store.replaceImages(artworkId, images);
    }

    const notes = [...(result.notes ?? []), ...plan.notes];
    for (const edit of plan.protectedEdits) {
      notes.push(`kept the artist's edits to ${edit.fields.join(", ")} on "${edit.sourceId}"`);
    }

    // A site that listed works and had every one of them refused is not a
    // successful import, however cleanly it failed. Reporting it as success
    // would leave the artist looking at an empty gallery and a green tick.
    const rejectedEverything = result.artworks.length === 0 && (result.skipped ?? 0) > 0;
    const status = rejectedEverything ? "needs_review" : plan.status;
    if (rejectedEverything) {
      notes.unshift(`read the site but kept none of its ${result.skipped} entries`);
    }

    const finished = await store.updateImportRun(run.id, {
      finishedAt: new Date().toISOString(),
      strategyUsed: strategy.id,
      itemsFound: result.artworks.length,
      itemsCreated: plan.creates.length,
      itemsUpdated: plan.updates.length,
      itemsRemoved: plan.removals.length,
      itemsProtected: plan.protectedEdits.length,
      status,
      ...(notes.length && { notes }),
    });

    const etag = result.raw[0]?.etag;
    const updated = await store.updateGallery(gallery.id, {
      // The site is authoritative for its own name. What is stored before the
      // first successful read is the domain standing in for one, and keeping
      // that would leave every gallery named after its DNS. When the cabinet
      // lets an artist override these, they need the same per-field protection
      // artworks already have — see Artwork.editedFields.
      name: result.gallery.name,
      ...(result.gallery.description && { description: result.gallery.description }),
      ...(result.gallery.creatorName && { creatorName: result.gallery.creatorName }),
      ...(result.gallery.contactUrl && { contactUrl: result.gallery.contactUrl }),
      ...(result.gallery.contactEmail && { contactEmail: result.gallery.contactEmail }),
      ...(result.gallery.permissions && { permissions: result.gallery.permissions }),
      importStrategy: strategy.id,
      lastSyncAt: now,
      syncErrorCount: 0,
      ...(etag && { lastEtag: etag }),
    });

    return { run: finished, gallery: updated };
  }

  return fail(
    `no strategy could read ${gallery.domain}`,
    attempted.length ? attempted : undefined
  );
}
