import Link from "next/link";
import { getStore } from "@/lib/store/file-store";

export const dynamic = "force-dynamic";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const galleries = await getStore().listGalleries();

  return (
    <main className="wrap narrow">
      <h1>Connect the site you already have</h1>
      <p className="lede">
        Type your domain. We read your works from your own site and show them here —
        no re-uploading, no re-typing descriptions, no second catalogue to keep in
        step. Every work links back to your page, and you can disconnect at any time.
      </p>

      {error && <p className="notice bad">{error}</p>}

      <form className="connect" action="/api/connect" method="post">
        <input
          type="text"
          name="domain"
          placeholder="anna-art.com"
          aria-label="Your domain"
          autoComplete="url"
          required
        />
        <button type="submit">Read my site</button>
      </form>

      <p className="footnote" style={{ marginTop: 18 }}>
        We look for a Gallery Connect manifest at{" "}
        <code>/.well-known/gallery-connect.json</code>. Readers for Shopify,
        WordPress, JSON-LD and sitemap crawling come next — until then, a site
        without a manifest will not be found.
      </p>

      {galleries.length > 0 && (
        <>
          <h2>Connected</h2>
          <ul className="galleries">
            {galleries.map((gallery) => (
              <li key={gallery.id}>
                <div style={{ flex: 1 }}>
                  <Link
                    href={
                      gallery.status === "published"
                        ? `/g/${gallery.slug}`
                        : `/connect/${gallery.id}`
                    }
                  >
                    {gallery.name}
                  </Link>
                  <div style={{ fontSize: 13, color: "var(--muted)" }}>{gallery.domain}</div>
                </div>
                <span className="status">{gallery.status}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
