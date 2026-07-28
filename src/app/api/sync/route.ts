// The nightly poll of §7, as an endpoint a scheduler can call.
//
// §4 puts this in a separate worker with a queue, and that is still right: this
// runs every gallery in sequence inside one request, which is fine for a
// handful and will time out long before it is a hundred. What it does have is
// the behaviour that matters — conditional requests, and a failed fetch that
// changes no artwork — so moving it to a worker later is a change of scheduling
// rather than of logic.

import { runImport } from "@/lib/ingest/run";
import { getStore } from "@/lib/store/file-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request) {
  // Refuse rather than run unprotected: an open endpoint that makes us fetch
  // every connected site on demand is a free amplifier for whoever finds it.
  const secret = process.env.SYNC_SECRET;
  if (!secret) {
    return Response.json({ error: "SYNC_SECRET is not configured" }, { status: 503 });
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const store = getStore();
  const galleries = await store.listGalleries();
  const results = [];

  for (const gallery of galleries) {
    const { run } = await runImport(store, gallery);
    results.push({
      domain: gallery.domain,
      status: run.status,
      found: run.itemsFound,
      created: run.itemsCreated,
      updated: run.itemsUpdated,
      removed: run.itemsRemoved,
      ...(run.errorLog && { error: run.errorLog }),
      ...(run.notes?.length && { notes: run.notes }),
    });
  }

  return Response.json({ galleries: results.length, results });
}
