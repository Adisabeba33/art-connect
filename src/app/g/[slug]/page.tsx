import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getStore } from "@/lib/store/file-store";
import type { Artwork, Image } from "@/lib/model/types";

export const dynamic = "force-dynamic";

async function load(slug: string) {
  const store = getStore();
  const gallery = await store.getGalleryBySlug(slug);
  // Draft and verified-but-unpublished galleries are not public, and neither
  // is a suspended one. Only what the artist actually published.
  if (!gallery || gallery.status !== "published") return null;

  const artworks = (await store.listArtworks(gallery.id)).filter(
    (a) => a.status === "published"
  );
  const images = await store.listImages(artworks.map((a) => a.id));
  return { gallery, artworks, images };
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const data = await load(slug);
  if (!data) return { title: "Not found" };
  return {
    title: data.gallery.name,
    ...(data.gallery.description && { description: data.gallery.description }),
  };
}

export default async function GalleryPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const data = await load(slug);
  if (!data) notFound();

  const { gallery, artworks, images } = data;
  const primary = new Map<string, Image>();
  for (const image of images) {
    if (image.role === "primary" && !primary.has(image.artworkId)) {
      primary.set(image.artworkId, image);
    }
  }

  return (
    <main className="wrap">
      <h1>{gallery.name}</h1>
      {gallery.description && <p className="lede">{gallery.description}</p>}

      <p style={{ marginTop: -14 }}>
        <a href={gallery.siteUrl} target="_blank" rel="noopener noreferrer">
          {gallery.domain} ↗
        </a>
      </p>

      <ul className="grid">
        {artworks.map((artwork) => (
          <li key={artwork.id}>
            {/* Every work goes to the artist's own page. That is the whole
                arrangement: we are where people find the work, their site is
                where they see it and get in touch. */}
            <a
              className="card"
              href={artwork.canonicalUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Preview artwork={artwork} image={primary.get(artwork.id)} />
              <div className="meta">
                <div className="t">{artwork.title}</div>
                <div className="s">{caption(artwork)}</div>
              </div>
            </a>
          </li>
        ))}
      </ul>

      {artworks.length === 0 && <p className="lede">Nothing published yet.</p>}

      <p className="footnote">
        Shown with permission from {gallery.creatorName ?? gallery.name} and read from{" "}
        <a href={gallery.siteUrl} target="_blank" rel="noopener noreferrer">
          {gallery.domain}
        </a>
        . {gallery.contactUrl && "Enquiries go to the artist directly."}
      </p>
    </main>
  );
}

function caption(artwork: Artwork): string {
  const parts = [artwork.year?.toString(), artwork.mediumRaw].filter(Boolean);
  if (artwork.priceVisibility === "on_request") parts.push("price on request");
  else if (artwork.priceAmount !== undefined && artwork.priceCurrency) {
    // Minor units in, major units out. The format is strict about this so the
    // display layer is the only place a decimal point ever appears.
    parts.push(
      new Intl.NumberFormat("en", {
        style: "currency",
        currency: artwork.priceCurrency,
        maximumFractionDigits: 0,
      }).format(artwork.priceAmount / 100)
    );
  }
  if (artwork.availability === "sold") parts.push("sold");
  return parts.join(" · ");
}

function Preview({ artwork, image }: { artwork: Artwork; image?: Image }) {
  if (!image) return <div className="frame" aria-hidden="true" />;
  return (
    <div className="frame">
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
