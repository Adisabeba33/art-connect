// Actions on one connected gallery: re-read it, check ownership, publish it.
// One endpoint with an `action` field, because all three are the same shape —
// a form post about a gallery that ends in a redirect back to its page.

import { runImport } from "@/lib/ingest/run";
import { getStore } from "@/lib/store/file-store";
import { verifyOwnership } from "@/lib/verify";
import { seeOther, wantsJson } from "../../http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const store = getStore();
  const gallery = await store.getGallery(id);
  if (!gallery) return new Response("no such gallery", { status: 404 });

  const form = await request.formData().catch(() => null);
  const action = String(form?.get("action") ?? "");
  const back = `/connect/${id}`;

  if (action === "resync") {
    // Ignore the stored ETag: someone pressing "read it again" wants the site
    // re-read, not to be told politely that nothing has changed.
    const { run } = await runImport(store, gallery, { ignoreEtag: true });
    return wantsJson(request) ? Response.json({ run }) : seeOther(back);
  }

  if (action === "verify") {
    const result = await verifyOwnership(gallery);
    if (result.verified) {
      const now = new Date().toISOString();
      await store.updateGallery(id, {
        status: gallery.status === "published" ? "published" : "verified",
        verificationMethod: result.method,
        // Both are kept: when ownership was first proved, and when it was last
        // confirmed. §6 re-checks every 30 days and needs the second one.
        verifiedAt: gallery.verifiedAt ?? now,
        lastVerifiedAt: now,
      });
    }
    return wantsJson(request) ? Response.json(result) : seeOther(back);
  }

  if (action === "publish") {
    // Checked here rather than only in the UI. A form post is not a promise
    // about which buttons were on screen when it was made.
    if (gallery.status !== "verified" && gallery.status !== "published") {
      return wantsJson(request)
        ? Response.json({ error: "gallery is not verified" }, { status: 409 })
        : seeOther(back);
    }
    await store.updateGallery(id, { status: "published" });
    return wantsJson(request)
      ? Response.json({ ok: true, slug: gallery.slug })
      : seeOther(`/g/${gallery.slug}`);
  }

  return new Response(`unknown action: ${action}`, { status: 400 });
}
