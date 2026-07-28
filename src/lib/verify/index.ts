// ---------------------------------------------------------------------------
// Proving that whoever is connecting a domain actually controls it (§6).
//
// All four methods are offered, and that is not padding: an artist on Wix has
// no DNS panel, an artist on a locked-down Squarespace plan cannot add a file,
// and someone whose site is managed by a designer may not be able to touch the
// template either. Offering one method means turning away the people least able
// to move their site — which is the audience this whole product exists for.
// ---------------------------------------------------------------------------

import dns from "node:dns/promises";
import { randomBytes } from "node:crypto";
import { safeFetch } from "../net/safe-fetch";
import { MANIFEST_PATH } from "../strategies/gallery-connect";
import type { Gallery, VerificationMethod } from "../model/types";

export const DNS_PREFIX = "_gallery-verify";
export const FILE_PATH = "/.well-known/gallery-verify";
export const META_NAME = "gallery-verify";

/** §6: a token is good for seven days. */
export const TOKEN_TTL_DAYS = 7;
/** §6: re-checked every 30 days, because a domain can change hands. */
export const RECHECK_INTERVAL_DAYS = 30;
/** §6: after which an unverified gallery drops out of the catalogue. */
export const GRACE_PERIOD_DAYS = 14;

/**
 * 24 random bytes. Long enough that finding it in a page is proof rather than
 * coincidence — which is what lets the file and meta checks be a simple search
 * of the response instead of an exact parse.
 */
export function issueToken(now = new Date()): { token: string; expiresAt: string } {
  const expiresAt = new Date(now.getTime() + TOKEN_TTL_DAYS * 86_400_000);
  return {
    token: `gc-${randomBytes(24).toString("base64url")}`,
    expiresAt: expiresAt.toISOString(),
  };
}

export const tokenExpired = (gallery: Gallery, now = new Date()): boolean =>
  !gallery.tokenExpiresAt || new Date(gallery.tokenExpiresAt).getTime() < now.getTime();

export interface Attempt {
  method: VerificationMethod;
  ok: boolean;
  detail: string;
}

export type VerificationResult =
  | { verified: true; method: VerificationMethod; attempts: Attempt[] }
  | { verified: false; attempts: Attempt[] };

export interface VerifyOptions {
  allowPrivate?: boolean;
  minHostIntervalMs?: number;
}

/**
 * Whole-token match against the words of a response.
 *
 * Substring matching would be enough to fool: a page that happens to echo a
 * query string could carry a prefix of the token. Splitting on whitespace and
 * requiring an exact element means the site has to contain the token itself.
 */
const containsToken = (body: string, token: string) =>
  body.split(/[\s"'<>=]+/).some((word) => word === token);

async function viaDns(domain: string, token: string): Promise<Attempt> {
  const name = `${DNS_PREFIX}.${domain}`;
  try {
    const records = await dns.resolveTxt(name);
    // A long TXT value arrives split into 255-character chunks, which the
    // resolver hands back as an array to be joined — not as separate records.
    const values = records.map((chunks) => chunks.join(""));
    if (values.some((value) => value.trim() === token)) {
      return { method: "dns-txt", ok: true, detail: `${name} matches` };
    }
    return {
      method: "dns-txt",
      ok: false,
      detail: values.length ? `${name} exists but holds a different value` : `${name} is empty`,
    };
  } catch {
    return { method: "dns-txt", ok: false, detail: `no TXT record at ${name}` };
  }
}

async function viaFile(origin: string, token: string, options: VerifyOptions): Promise<Attempt> {
  const url = new URL(FILE_PATH, origin).toString();
  try {
    const response = await safeFetch(url, {
      ...options,
      // The file holds a token. Anything larger than this is not that file.
      maxBytes: 64 * 1024,
    });
    if (response.status !== 200) {
      return { method: "file", ok: false, detail: `${FILE_PATH} responded ${response.status}` };
    }
    return containsToken(response.body, token)
      ? { method: "file", ok: true, detail: `${FILE_PATH} matches` }
      : { method: "file", ok: false, detail: `${FILE_PATH} does not contain the token` };
  } catch (error) {
    return { method: "file", ok: false, detail: (error as Error).message };
  }
}

/**
 * Looks for <meta name="gallery-verify" content="…"> without a full parse.
 *
 * A tag search by regex is normally a bad idea, but the thing being matched is
 * a 24-byte random value we issued. A malformed page cannot accidentally
 * contain it, so the failure mode is a missed tag — the artist tries another
 * method — rather than a false proof of ownership.
 */
async function viaMeta(origin: string, token: string, options: VerifyOptions): Promise<Attempt> {
  try {
    const response = await safeFetch(origin, { ...options, maxBytes: 5 * 1024 * 1024 });
    if (response.status !== 200) {
      return { method: "meta", ok: false, detail: `the homepage responded ${response.status}` };
    }
    const head = response.body.slice(0, 500_000);
    const tags = head.match(/<meta\b[^>]*>/gi) ?? [];
    for (const tag of tags) {
      if (!new RegExp(`name\\s*=\\s*["']?${META_NAME}["']?`, "i").test(tag)) continue;
      if (containsToken(tag, token)) {
        return { method: "meta", ok: true, detail: "the meta tag matches" };
      }
      return { method: "meta", ok: false, detail: "the meta tag holds a different value" };
    }
    return { method: "meta", ok: false, detail: "no gallery-verify meta tag on the homepage" };
  } catch (error) {
    return { method: "meta", ok: false, detail: (error as Error).message };
  }
}

/**
 * The manifest itself can carry the token, which costs the artist nothing: the
 * file they already publish becomes the proof, and the 30-day re-check needs no
 * second artefact kept alive beside it.
 */
async function viaManifest(
  origin: string,
  token: string,
  options: VerifyOptions
): Promise<Attempt> {
  const url = new URL(MANIFEST_PATH, origin).toString();
  try {
    const response = await safeFetch(url, { ...options, maxBytes: 10 * 1024 * 1024 });
    if (response.status !== 200) {
      return { method: "manifest", ok: false, detail: `the manifest responded ${response.status}` };
    }
    const json = JSON.parse(response.body) as { verification?: { token?: unknown } };
    return json?.verification?.token === token
      ? { method: "manifest", ok: true, detail: "the manifest carries the token" }
      : { method: "manifest", ok: false, detail: "the manifest carries no matching token" };
  } catch (error) {
    return { method: "manifest", ok: false, detail: (error as Error).message };
  }
}

/**
 * Runs every method and reports all of them.
 *
 * Stopping at the first success would be cheaper, but an artist whose DNS has
 * not propagated needs to see *why* each method failed to know which one to
 * fix — and a bare "verification failed" is exactly the point at which people
 * give up on connecting.
 */
export async function verifyOwnership(
  gallery: Gallery,
  options: VerifyOptions = {}
): Promise<VerificationResult> {
  const token = gallery.verificationToken;
  if (!token) return { verified: false, attempts: [] };

  const attempts = await Promise.all([
    viaDns(gallery.domain, token),
    viaFile(gallery.siteUrl, token, options),
    viaMeta(gallery.siteUrl, token, options),
    viaManifest(gallery.siteUrl, token, options),
  ]);

  const success = attempts.find((a) => a.ok);
  return success ? { verified: true, method: success.method, attempts } : { verified: false, attempts };
}

/** What the cabinet shows the artist, in the order most people can act on. */
export function instructionsFor(gallery: Gallery) {
  const token = gallery.verificationToken ?? "";
  return [
    {
      method: "meta" as const,
      title: "Add a meta tag",
      note: "Works on Wix, Squarespace and anything else with a header-code field.",
      value: `<meta name="${META_NAME}" content="${token}">`,
      where: "In the <head> of your homepage.",
    },
    {
      method: "file" as const,
      title: "Upload a file",
      note: "Good if you can add files but not edit the template.",
      value: token,
      where: `A file at ${gallery.siteUrl}${FILE_PATH} containing exactly this.`,
    },
    {
      method: "dns-txt" as const,
      title: "Add a DNS record",
      note: "Survives a site rebuild. Needs access to your domain registrar.",
      value: token,
      where: `A TXT record on ${DNS_PREFIX}.${gallery.domain}.`,
    },
    {
      method: "manifest" as const,
      title: "Put it in your manifest",
      note: "Nothing extra to maintain — the file you already publish proves it.",
      value: `"verification": { "token": "${token}" }`,
      where: `At the top level of ${gallery.siteUrl}${MANIFEST_PATH}.`,
    },
  ];
}
