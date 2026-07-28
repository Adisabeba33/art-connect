// The cascade of §5: try each strategy in order, stop at the first that reads
// the site.
//
// Only strategy 1 exists so far. The others are listed in the brief and will
// slot in here as separate modules — the point of §9.2 is that adding one is a
// new file and this array, and nothing else moves.
//
//   2. Shopify        /products.json
//   3. WordPress      /wp-json/wc/store/products, /wp-json/wp/v2/posts
//   4. JSON-LD        Product / VisualArtwork / ImageObject in page markup
//   5. RSS / Atom
//   6. sitemap.xml    crawl + heuristics
//   7. CSV / Excel    manual import
//
// Order is not a preference, it is a confidence ranking. Everything below 1
// infers rather than reads, and the further down the list, the more the artist
// will have to correct afterwards.

import { galleryConnectStrategy } from "./gallery-connect";
import type { Strategy } from "./types";

export const STRATEGIES: Strategy[] = [galleryConnectStrategy].sort(
  (a, b) => a.priority - b.priority
);

export const strategyById = (id: string) => STRATEGIES.find((s) => s.id === id);

export * from "./types";
