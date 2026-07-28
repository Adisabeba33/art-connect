// The connect flow itself.
//
// §3 is explicit about the order and it matters more than it looks: the artist
// sees their works *before* being asked to prove anything. Asking for a DNS
// record from someone who has not yet seen that this works is how you lose
// them at the first step. So a gallery is created and imported while it is
// still `draft`, and verification is the step that makes it publishable.

import { randomUUID } from "node:crypto";
import type { Gallery, ImportRun } from "../model/types";
import type { Store } from "../store/types";
import { privateAddressesAllowed } from "../net/safe-fetch";
import { issueToken, tokenExpired } from "../verify";
import { normalizeDomain, uniqueSlug } from "./domain";
import { runImport, type RunOptions } from "./run";

export interface ConnectResult {
  gallery: Gallery;
  run: ImportRun;
  /** True when the domain was already connected and we re-read it. */
  existing: boolean;
}

export async function connectDomain(
  store: Store,
  input: string,
  options: RunOptions = {}
): Promise<ConnectResult> {
  // The same flag that permits private addresses permits a plain-http origin:
  // both exist only so a developer can point this at a gallery on their own
  // machine, and neither should be reachable one without the other.
  const { domain, origin, slug } = normalizeDomain(input, {
    allowInsecure: options.allowPrivate ?? privateAddressesAllowed(),
  });
  const now = options.now ?? new Date().toISOString();

  let gallery = await store.getGalleryByDomain(domain);
  const existing = gallery !== null;

  if (!gallery) {
    const taken = new Set((await store.listGalleries()).map((g) => g.slug));
    const { token, expiresAt } = issueToken(new Date(now));
    gallery = await store.createGallery({
      id: randomUUID(),
      domain,
      slug: uniqueSlug(slug, taken),
      status: "draft",
      name: domain,
      siteUrl: origin,
      verificationToken: token,
      tokenExpiresAt: expiresAt,
      syncErrorCount: 0,
      createdAt: now,
      updatedAt: now,
    });
  } else if (gallery.status === "draft" && tokenExpired(gallery, new Date(now))) {
    // §6: tokens last seven days. Someone coming back later gets a fresh one
    // rather than a silent failure against a token that can no longer pass.
    const { token, expiresAt } = issueToken(new Date(now));
    gallery = await store.updateGallery(gallery.id, {
      verificationToken: token,
      tokenExpiresAt: expiresAt,
    });
  }

  // A re-connect of an already-published gallery should not throw away the
  // ETag — the point of asking again is usually "did anything change?".
  const result = await runImport(store, gallery, options);
  return { gallery: result.gallery, run: result.run, existing };
}
