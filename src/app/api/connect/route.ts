// Connecting a domain. The form on the homepage posts here, and so can anything
// else — it is an ordinary endpoint rather than a server action so there is one
// code path, callable from a script or a scheduler as easily as from a browser.

import { connectDomain } from "@/lib/ingest/connect";
import { getStore } from "@/lib/store/file-store";
import { seeOther, wantsJson } from "../http";

export const runtime = "nodejs";
// Reads a site over the network on every call, so there is nothing to cache.
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const form = await request.formData().catch(() => null);
  const domain = String(
    form?.get("domain") ?? new URL(request.url).searchParams.get("domain") ?? ""
  );

  try {
    const { gallery, run } = await connectDomain(getStore(), domain);
    if (wantsJson(request)) {
      return Response.json({ gallery, run }, { status: run.status === "failed" ? 502 : 200 });
    }
    // §3: the artist sees what we found before being asked to prove anything,
    // so even a failed read lands on the gallery's page rather than an error.
    return seeOther(`/connect/${gallery.id}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "could not connect that domain";
    if (wantsJson(request)) return Response.json({ error: message }, { status: 400 });
    return seeOther(`/?error=${encodeURIComponent(message)}`);
  }
}
