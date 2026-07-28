import { describe, expect, it } from "vitest";
import { reconcile } from "@/lib/ingest/reconcile";
import type { Artwork, ParsedArtwork } from "@/lib/model/types";

const NOW = "2026-07-28T00:00:00.000Z";
const GALLERY = "gallery-1";

const parsed = (over: Partial<ParsedArtwork> = {}): ParsedArtwork => ({
  sourceId: "work-1",
  canonicalUrl: "https://anna-art.com/work/1",
  title: "Morning",
  descriptionText: "A field at first light.",
  year: 2025,
  priceAmount: 120000,
  priceCurrency: "EUR",
  priceVisibility: "public",
  availability: "for_sale",
  status: "published",
  confidence: 1,
  contentHash: "hash-v1",
  images: [{ role: "primary", sourceUrl: "https://anna-art.com/1.jpg", position: 0 }],
  ...over,
});

/** Runs a first import, so tests start from a realistic stored state. */
const store = (...incoming: ParsedArtwork[]): Artwork[] => {
  const plan = reconcile([], incoming, { galleryId: GALLERY, now: NOW });
  return plan.creates;
};

describe("a repeat sync", () => {
  it("creates nothing the second time round (§13)", () => {
    const existing = store(parsed());
    const plan = reconcile(existing, [parsed()], { galleryId: GALLERY, now: NOW });

    expect(plan.creates).toHaveLength(0);
    expect(plan.updates).toHaveLength(0);
    expect(plan.removals).toHaveLength(0);
    expect(plan.unchanged).toBe(1);
  });

  it("treats a retitled work as the same work", () => {
    const existing = store(parsed());
    const plan = reconcile(
      existing,
      [parsed({ title: "Morning, revised", contentHash: "hash-v2" })],
      { galleryId: GALLERY, now: NOW }
    );

    // Matching on anything but source_id is how a rename becomes a duplicate
    // sitting next to the original, forever.
    expect(plan.creates).toHaveLength(0);
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]!.id).toBe(existing[0]!.id);
    expect(plan.updates[0]!.title).toBe("Morning, revised");
  });
});

describe("edits the artist made by hand", () => {
  it("survives a sync that would overwrite them (§8, §13)", () => {
    const existing = store(parsed());
    // The artist corrected the price in the cabinet.
    existing[0]!.priceAmount = 95000;
    existing[0]!.editedFields = ["priceAmount"];

    const plan = reconcile(
      existing,
      [parsed({ priceAmount: 120000, contentHash: "hash-v2" })],
      { galleryId: GALLERY, now: NOW }
    );

    expect(plan.updates[0]!.priceAmount).toBe(95000);
    expect(plan.protectedEdits).toEqual([{ sourceId: "work-1", fields: ["priceAmount"] }]);
  });

  it("does not freeze the rest of the record", () => {
    // The failure mode of a single edited_by_artist boolean: fix one price and
    // the work never receives another update from your own site again.
    const existing = store(parsed());
    existing[0]!.priceAmount = 95000;
    existing[0]!.editedFields = ["priceAmount"];

    const plan = reconcile(
      existing,
      [
        parsed({
          priceAmount: 120000,
          title: "Morning Light",
          availability: "sold",
          contentHash: "hash-v2",
        }),
      ],
      { galleryId: GALLERY, now: NOW }
    );

    expect(plan.updates[0]!.priceAmount).toBe(95000);
    expect(plan.updates[0]!.title).toBe("Morning Light");
    expect(plan.updates[0]!.availability).toBe("sold");
  });

  it("stops re-reporting a protected field once the source stops changing", () => {
    const existing = store(parsed());
    existing[0]!.priceAmount = 95000;
    existing[0]!.editedFields = ["priceAmount"];

    const first = reconcile(existing, [parsed({ contentHash: "hash-v2" })], {
      galleryId: GALLERY,
      now: NOW,
    });
    // The incoming hash is recorded even though part of it was not applied,
    // so the next run sees no diff instead of the same one forever.
    const second = reconcile(first.updates, [parsed({ contentHash: "hash-v2" })], {
      galleryId: GALLERY,
      now: NOW,
    });

    expect(second.updates).toHaveLength(0);
    expect(second.unchanged).toBe(1);
  });
});

describe("works that leave the artist's site", () => {
  it("is hidden, not deleted (§7)", () => {
    const existing = store(parsed({ sourceId: "a" }), parsed({ sourceId: "b" }));
    const plan = reconcile(existing, [parsed({ sourceId: "a" })], {
      galleryId: GALLERY,
      now: NOW,
    });

    expect(plan.removals).toHaveLength(1);
    expect(plan.removals[0]!.sourceId).toBe("b");
    expect(plan.removals[0]!.status).toBe("removed");
    // The record survives, so a work that comes back comes back with its history.
    expect(plan.removals[0]!.id).toBe(existing[1]!.id);
  });

  it("comes back published when the site lists it again", () => {
    const existing = store(parsed({ sourceId: "a" }));
    existing[0]!.status = "removed";

    const plan = reconcile(existing, [parsed({ sourceId: "a" })], {
      galleryId: GALLERY,
      now: NOW,
    });

    expect(plan.updates[0]!.status).toBe("published");
  });

  it("honours a manifest that says removed outright", () => {
    const existing = store(parsed({ sourceId: "a" }));
    const plan = reconcile(
      existing,
      [parsed({ sourceId: "a", status: "removed", contentHash: "hash-v2" })],
      { galleryId: GALLERY, now: NOW }
    );
    expect(plan.updates[0]!.status).toBe("removed");
  });
});

describe("the removal guard", () => {
  it("refuses to empty a gallery on one bad response (§13)", () => {
    const existing = store(
      ...["a", "b", "c", "d", "e", "f"].map((id) => parsed({ sourceId: id }))
    );

    // A half-finished deploy, a CDN serving an error page as 200, a plugin
    // that broke — all of these look exactly like this.
    const plan = reconcile(existing, [], { galleryId: GALLERY, now: NOW });

    expect(plan.removals).toHaveLength(0);
    expect(plan.status).toBe("needs_review");
    expect(plan.notes.join(" ")).toMatch(/held back 6 of 6/);
  });

  it("still applies removals below the threshold", () => {
    const existing = store(
      ...["a", "b", "c", "d", "e", "f"].map((id) => parsed({ sourceId: id }))
    );
    const remaining = ["a", "b", "c", "d"].map((id) => parsed({ sourceId: id }));

    const plan = reconcile(existing, remaining, { galleryId: GALLERY, now: NOW });

    expect(plan.removals.map((a) => a.sourceId)).toEqual(["e", "f"]);
    expect(plan.status).toBe("success");
  });

  it("stays out of the way for a gallery too small to judge", () => {
    // Two works, one removed, is 50% — a ratio that means nothing at this size.
    const existing = store(parsed({ sourceId: "a" }), parsed({ sourceId: "b" }));
    const plan = reconcile(existing, [parsed({ sourceId: "a" })], {
      galleryId: GALLERY,
      now: NOW,
    });

    expect(plan.removals).toHaveLength(1);
    expect(plan.status).toBe("success");
  });
});

describe("images", () => {
  it("are replaced wholesale for anything the sync touched", () => {
    const existing = store(parsed());
    const plan = reconcile(
      existing,
      [
        parsed({
          contentHash: "hash-v2",
          images: [
            { role: "primary", sourceUrl: "https://anna-art.com/new.jpg", position: 0 },
            { role: "additional", sourceUrl: "https://anna-art.com/detail.jpg", position: 1 },
          ],
        }),
      ],
      { galleryId: GALLERY, now: NOW }
    );

    const images = plan.imagesByArtwork.get(existing[0]!.id);
    expect(images?.map((i) => i.sourceUrl)).toEqual([
      "https://anna-art.com/new.jpg",
      "https://anna-art.com/detail.jpg",
    ]);
  });
});
