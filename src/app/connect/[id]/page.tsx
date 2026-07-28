import Link from "next/link";
import { notFound } from "next/navigation";
import { getStore } from "@/lib/store/file-store";
import { instructionsFor } from "@/lib/verify";
import type { Artwork, Image } from "@/lib/model/types";

export const dynamic = "force-dynamic";

export default async function ConnectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const store = getStore();
  const gallery = await store.getGallery(id);
  if (!gallery) notFound();

  const all = await store.listArtworks(gallery.id);
  const artworks = all.filter((a) => a.status === "published");
  const images = await store.listImages(artworks.map((a) => a.id));
  const primary = new Map<string, Image>();
  for (const image of images) {
    if (image.role === "primary" && !primary.has(image.artworkId)) {
      primary.set(image.artworkId, image);
    }
  }

  const runs = await store.listImportRuns(gallery.id, 5);
  const endpoint = `/api/galleries/${gallery.id}`;
  const run = runs[0];
  const verified = gallery.status === "verified" || gallery.status === "published";
  const lowConfidence = artworks.filter((a) => a.confidence < 0.8);

  return (
    <main className="wrap">
      <h1>{gallery.name}</h1>
      <p className="lede">
        {gallery.domain} · read via {gallery.importStrategy ?? "no strategy yet"}
      </p>

      {run?.status === "failed" && (
        <p className="notice bad">Could not read the site: {run.errorLog}</p>
      )}
      {run?.status === "needs_review" && (
        <p className="notice warn">{run.notes?.join(" ")}</p>
      )}
      {artworks.length > 0 && !verified && (
        <p className="notice ok">
          Found {artworks.length} works. Nothing is public yet — confirm the domain
          is yours and you can publish.
        </p>
      )}

      <div className="stats">
        <div>
          <b>{artworks.length}</b>works
        </div>
        <div>
          <b>{all.filter((a) => a.status === "removed").length}</b>removed
        </div>
        <div>
          <b>{lowConfidence.length}</b>need checking
        </div>
        <div>
          <b>{gallery.syncErrorCount}</b>failures in a row
        </div>
      </div>

      <form action={endpoint} method="post" style={{ marginTop: 18 }}>
        <input type="hidden" name="action" value="resync" />
        <button className="secondary" type="submit">
          Read the site again
        </button>
      </form>

      {artworks.length > 0 && (
        <>
          <h2>What we found</h2>
          <ul className="grid">
            {artworks.map((artwork) => (
              <li key={artwork.id}>
                <a
                  className="card"
                  href={artwork.canonicalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Preview artwork={artwork} image={primary.get(artwork.id)} />
                  <div className="meta">
                    <div className="t">{artwork.title}</div>
                    <div className="s">
                      {[artwork.year, artwork.mediumRaw].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </>
      )}

      <h2>{verified ? "Ownership confirmed" : "Confirm the domain is yours"}</h2>
      {verified ? (
        <>
          <p className="notice ok">
            Verified via {gallery.verificationMethod}. We re-check every 30 days, so
            a domain that changes hands stops being listed as yours.
          </p>
          {gallery.status !== "published" && (
            <form action={endpoint} method="post">
              <input type="hidden" name="action" value="publish" />
              <button type="submit">Publish this gallery</button>
            </form>
          )}
          {gallery.status === "published" && (
            <p>
              Live at <Link href={`/g/${gallery.slug}`}>/g/{gallery.slug}</Link>
            </p>
          )}
        </>
      ) : (
        <>
          <p className="lede" style={{ marginBottom: 0 }}>
            Any one of these is enough. Pick whichever your setup allows — then press
            check.
          </p>
          <ul className="methods">
            {instructionsFor(gallery).map((method) => (
              <li className="method" key={method.method}>
                <h3>{method.title}</h3>
                <p>
                  {method.note} {method.where}
                </p>
                <pre>{method.value}</pre>
              </li>
            ))}
          </ul>
          <form action={endpoint} method="post" style={{ marginTop: 18 }}>
            <input type="hidden" name="action" value="verify" />
            <button type="submit">Check now</button>
          </form>
        </>
      )}

      {runs.length > 0 && (
        <>
          <h2>Import history</h2>
          <table className="runs">
            <thead>
              <tr>
                <th>Started</th>
                <th>Strategy</th>
                <th>Found</th>
                <th>New</th>
                <th>Updated</th>
                <th>Removed</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.startedAt.replace("T", " ").slice(0, 19)}</td>
                  <td>{entry.strategyUsed ?? "—"}</td>
                  <td>{entry.itemsFound}</td>
                  <td>{entry.itemsCreated}</td>
                  <td>{entry.itemsUpdated}</td>
                  <td>{entry.itemsRemoved}</td>
                  <td>{entry.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {runs[0]?.notes?.length ? (
            <ul className="notes">
              {runs[0].notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </main>
  );
}

function Preview({ artwork, image }: { artwork: Artwork; image?: Image }) {
  if (!image) {
    return <div className="frame" aria-hidden="true" />;
  }
  return (
    <div className="frame">
      {/* Hot-linked from the artist's own host, which §11 rightly says we should
          stop doing. next/image is not the fix — pointing it at arbitrary hosts
          would make this an open image proxy. The fix is the image pipeline. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={image.sourceUrl}
        alt={image.altText ?? artwork.title}
        loading="lazy"
        referrerPolicy="no-referrer"
      />
    </div>
  );
}
