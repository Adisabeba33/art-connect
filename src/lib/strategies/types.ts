// ---------------------------------------------------------------------------
// The strategy interface. §9.2: adding a CMS is a new module and no change to
// the core.
//
// The cascade in §5 runs these in order and stops at the first that succeeds.
// Each one answers two questions — can I read this site, and what did I find —
// and is otherwise free to work however that platform demands.
// ---------------------------------------------------------------------------

import type { ParsedArtwork, ParsedGallery } from "../model/types";

export interface StrategyContext {
  /** Bare domain the artist typed, e.g. "anna-art.com". */
  domain: string;
  /** Origin to fetch from, e.g. "https://anna-art.com". */
  origin: string;
  /** ETag from our last successful run, for a conditional request (§7). */
  etag?: string;
  allowPrivate?: boolean;
  minHostIntervalMs?: number;
}

/** §5: the raw response is kept so a better parser can re-read it later. */
export interface RawCapture {
  url: string;
  contentType?: string;
  etag?: string;
  body: string;
}

export type StrategyResult =
  /** Read the site and produced a catalogue. */
  | {
      outcome: "ok";
      gallery: ParsedGallery;
      artworks: ParsedArtwork[];
      raw: RawCapture[];
      /**
       * Entries the site listed that we would not accept. Reported separately
       * from `artworks.length` so that reading a site and keeping none of it
       * cannot be mistaken for reading a site that has nothing on it.
       */
      skipped?: number;
      notes?: string[];
    }
  /**
   * The site is unchanged since `etag`. Distinct from "ok with zero artworks",
   * which would look like the artist deleted everything (§7).
   */
  | { outcome: "not-modified" }
  /** This strategy does not apply here. The cascade moves on. */
  | { outcome: "not-applicable"; reason: string }
  /**
   * The strategy applies but the fetch failed. The cascade may move on, but
   * the caller must not read this as an empty catalogue — a site that is
   * briefly down must never empty a gallery (§7, §13).
   */
  | { outcome: "error"; reason: string };

export interface Strategy {
  /** Stable id, stored on the gallery and shown in import runs. */
  readonly id: string;
  readonly label: string;
  /** Lower runs first. Mirrors the numbering in §5. */
  readonly priority: number;
  run(context: StrategyContext): Promise<StrategyResult>;
}
