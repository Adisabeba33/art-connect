// ---------------------------------------------------------------------------
// Strategy 1 — /.well-known/gallery-connect.json
//
// The only strategy that reads rather than guesses. Where the others infer a
// catalogue from whatever a theme happened to emit, this one is handed it, so
// everything it produces carries full confidence and the artist has nothing to
// correct afterwards.
//
// It is also the only strategy whose input is a document written specifically
// for us — which is exactly why it gets validated as strictly as the rest.
// Being the good path does not make it a trusted one.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { safeFetch } from "../net/safe-fetch";
import { BlockedAddressError, FetchLimitError } from "../net/safe-fetch";
import { sanitizeDescription, htmlToText } from "../html/sanitize";
import type { Availability, ParsedArtwork, ParsedGallery, PriceVisibility } from "../model/types";
import type { Strategy, StrategyContext, StrategyResult } from "./types";

export const MANIFEST_PATH = "/.well-known/gallery-connect.json";

/** §10: a hard cap on how much of someone else's document we will process. */
const LIMITS = {
  maxArtworks: 5000,
  maxImagesPerArtwork: 20,
  maxTitle: 500,
  maxDescription: 100_000,
  /** A manifest is text; 10 MB is already generous for one. */
  maxBytes: 10 * 1024 * 1024,
} as const;

const str = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

const int = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && Number.isFinite(value)
    ? value
    : undefined;

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** http(s) only, and returned normalised so equal URLs compare equal. */
function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Same host, or a subdomain of it. */
function sameSite(url: string, domain: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const base = domain.toLowerCase().replace(/^www\./, "");
    return host === base || host.endsWith(`.${base}`);
  } catch {
    return false;
  }
}

/**
 * Our hash of our normalised fields — not the `content_hash` the manifest
 * carries. The site's hash covers the site's shape, so a change it considers
 * cosmetic can still change what we store, and a site could keep it constant
 * across real edits by accident or on purpose. Computing it here means the
 * value we compare against next time describes exactly what we hold.
 */
function hashArtwork(a: Omit<ParsedArtwork, "contentHash">): string {
  const canonical = JSON.stringify([
    a.sourceId, a.canonicalUrl, a.title, a.descriptionHtml, a.descriptionText,
    a.year, a.mediumRaw, a.artform, a.height, a.width, a.depth, a.unit,
    a.priceAmount, a.priceCurrency, a.priceVisibility, a.availability, a.status,
    a.images.map((i) => [i.role, i.sourceUrl, i.width, i.height, i.altText, i.position]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

function parseArtwork(
  raw: unknown,
  domain: string,
  notes: string[]
): ParsedArtwork | null {
  if (!isRecord(raw)) return null;

  const sourceId = str(raw.source_id, 200);
  const title = str(raw.title, LIMITS.maxTitle);
  const canonicalUrl = safeUrl(raw.canonical_url);

  // The three the brief calls load-bearing. Without source_id every sync
  // creates duplicates, so an entry missing it is not worth importing.
  if (!sourceId || !title || !canonicalUrl) {
    notes.push(`skipped an entry missing source_id, title or canonical_url`);
    return null;
  }
  if (!sameSite(canonicalUrl, domain)) {
    // A manifest pointing its works at someone else's domain is either broken
    // or an attempt to claim a catalogue that is not theirs (§10).
    notes.push(`skipped "${title}": canonical_url is not on ${domain}`);
    return null;
  }

  const descriptionHtml = str(raw.description_html, LIMITS.maxDescription);
  const sanitized = descriptionHtml ? sanitizeDescription(descriptionHtml) : undefined;
  const descriptionText =
    str(raw.description_text, LIMITS.maxDescription) ??
    (sanitized ? htmlToText(sanitized) : undefined);

  const dims = isRecord(raw.dimensions) ? raw.dimensions : undefined;
  const price = isRecord(raw.price) ? raw.price : undefined;

  // §8 is explicit that a price is an integer in minor units. A float here is
  // a sign the producer did not read the format, and quietly rounding it would
  // publish a number nobody chose — so the price is dropped and flagged.
  let priceAmount = int(price?.amount);
  if (priceAmount !== undefined && priceAmount < 0) priceAmount = undefined;
  if (price?.amount !== undefined && priceAmount === undefined) {
    notes.push(`ignored a non-integer price on "${title}"`);
  }

  const year = int(raw.year);
  const images = (Array.isArray(raw.images) ? raw.images : [])
    .slice(0, LIMITS.maxImagesPerArtwork)
    .flatMap((entry, index) => {
      if (!isRecord(entry)) return [];
      const sourceUrl = safeUrl(entry.url);
      // Images legitimately live on a CDN, so they are not held to sameSite —
      // only to being fetchable over http(s).
      if (!sourceUrl) return [];
      return [
        {
          role: oneOf(entry.role, ["primary", "additional"] as const) ?? "additional",
          sourceUrl,
          width: int(entry.width),
          height: int(entry.height),
          altText: str(entry.alt, 2000),
          position: int(entry.position) ?? index,
        },
      ];
    });

  const draft: Omit<ParsedArtwork, "contentHash"> = {
    sourceId,
    canonicalUrl,
    title,
    ...(sanitized && { descriptionHtml: sanitized }),
    ...(descriptionText && { descriptionText }),
    ...(year !== undefined && year > 0 && year < 3000 && { year }),
    ...(str(raw.medium_raw, 300) && { mediumRaw: str(raw.medium_raw, 300) }),
    ...(str(raw.artform, 200) && { artform: str(raw.artform, 200) }),
    ...(num(dims?.height) && { height: num(dims?.height) }),
    ...(num(dims?.width) && { width: num(dims?.width) }),
    ...(num(dims?.depth) && { depth: num(dims?.depth) }),
    ...(oneOf(dims?.unit, ["cm", "mm", "in"] as const) && {
      unit: oneOf(dims?.unit, ["cm", "mm", "in"] as const),
    }),
    ...(priceAmount !== undefined && { priceAmount }),
    ...(str(price?.currency, 3) && { priceCurrency: str(price?.currency, 3)!.toUpperCase() }),
    ...(oneOf<PriceVisibility>(price?.visibility, ["public", "on_request"]) && {
      priceVisibility: oneOf<PriceVisibility>(price?.visibility, ["public", "on_request"]),
    }),
    ...(oneOf<Availability>(raw.availability, [
      "for_sale", "sold", "reserved", "not_for_sale",
    ]) && {
      availability: oneOf<Availability>(raw.availability, [
        "for_sale", "sold", "reserved", "not_for_sale",
      ]),
    }),
    status: oneOf(raw.status, ["published", "removed"] as const) ?? "published",
    // Declared data, read rather than inferred. This is the only strategy that
    // earns a 1 — everything below it in the cascade is guessing to some degree.
    confidence: 1,
    images,
  };

  return { ...draft, contentHash: hashArtwork(draft) };
}

function parseGallery(raw: Record<string, unknown>, origin: string): ParsedGallery {
  const g = isRecord(raw.gallery) ? raw.gallery : {};
  const contact = isRecord(g.contact) ? g.contact : {};
  const creator = isRecord(g.creator) ? g.creator : {};
  const permissions = isRecord(raw.permissions) ? raw.permissions : undefined;
  const verification = isRecord(raw.verification) ? raw.verification : undefined;

  const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);

  return {
    name: str(g.name, 300) ?? new URL(origin).hostname,
    siteUrl: safeUrl(g.url) ?? origin,
    ...(str(g.description, 5000) && { description: str(g.description, 5000) }),
    ...(str(creator.name, 300) && { creatorName: str(creator.name, 300) }),
    ...(safeUrl(contact.url) && { contactUrl: safeUrl(contact.url) }),
    ...(str(contact.email, 320) && { contactEmail: str(contact.email, 320) }),
    ...(permissions && {
      permissions: {
        index: bool(permissions.index),
        storeImages: bool(permissions.store_images),
        displayImages: bool(permissions.display_images),
        attributionRequired: bool(permissions.attribution_required),
      },
    }),
    ...(str(verification?.token, 200) && {
      verificationToken: str(verification?.token, 200),
    }),
  };
}

export const galleryConnectStrategy: Strategy = {
  id: "gallery-connect",
  label: "Gallery Connect manifest",
  priority: 1,

  async run(context: StrategyContext): Promise<StrategyResult> {
    const url = new URL(MANIFEST_PATH, context.origin).toString();

    let response;
    try {
      response = await safeFetch(url, {
        allowPrivate: context.allowPrivate,
        minHostIntervalMs: context.minHostIntervalMs,
        maxBytes: LIMITS.maxBytes,
        // §7: ask the site whether anything changed before making it send it all.
        headers: context.etag ? { "if-none-match": context.etag } : {},
      });
    } catch (error) {
      // A blocked address is a refusal we made on purpose, so it is reported
      // as such rather than as "the site is down" — the two mean different
      // things to whoever reads the import run.
      if (error instanceof BlockedAddressError || error instanceof FetchLimitError) {
        return { outcome: "error", reason: error.message };
      }
      return { outcome: "not-applicable", reason: `no manifest at ${MANIFEST_PATH}` };
    }

    if (response.status === 304) return { outcome: "not-modified" };
    if (response.status === 404) {
      return { outcome: "not-applicable", reason: `no manifest at ${MANIFEST_PATH}` };
    }
    if (response.status !== 200) {
      return { outcome: "error", reason: `manifest responded ${response.status}` };
    }

    let json: unknown;
    try {
      json = JSON.parse(response.body);
    } catch {
      return { outcome: "not-applicable", reason: "manifest is not valid JSON" };
    }
    if (!isRecord(json) || typeof json.gallery_connect !== "string") {
      return { outcome: "not-applicable", reason: "not a Gallery Connect document" };
    }

    const major = json.gallery_connect.split(".")[0];
    if (major !== "0") {
      return { outcome: "error", reason: `unsupported format version ${json.gallery_connect}` };
    }

    const notes: string[] = [];
    const entries = Array.isArray(json.artworks) ? json.artworks : [];
    if (entries.length > LIMITS.maxArtworks) {
      notes.push(`manifest listed ${entries.length} works; read the first ${LIMITS.maxArtworks}`);
    }

    const artworks: ParsedArtwork[] = [];
    const seen = new Set<string>();
    for (const entry of entries.slice(0, LIMITS.maxArtworks)) {
      const parsed = parseArtwork(entry, context.domain, notes);
      if (!parsed) continue;
      // A manifest repeating a source_id is a producer bug. Taking the first
      // and saying so beats storing two records that will fight forever.
      if (seen.has(parsed.sourceId)) {
        notes.push(`manifest repeated source_id "${parsed.sourceId}"; kept the first`);
        continue;
      }
      seen.add(parsed.sourceId);
      artworks.push(parsed);
    }

    const considered = Math.min(entries.length, LIMITS.maxArtworks);

    return {
      outcome: "ok",
      gallery: parseGallery(json, context.origin),
      artworks,
      skipped: considered - artworks.length,
      raw: [
        {
          url: response.url,
          contentType: response.headers["content-type"],
          etag: response.headers.etag,
          body: response.body,
        },
      ],
      ...(notes.length && { notes }),
    };
  },
};
