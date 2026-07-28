// Turning what someone typed into a domain we can work with.
//
// People paste "anna-art.com", "https://www.anna-art.com/gallery?ref=x" and
// "  ANNA-ART.COM  ". All three mean the same site, and treating them as three
// different galleries is how a catalogue ends up with duplicates before any
// artwork has been fetched.

export interface NormalizedDomain {
  /** Bare, lower-case, no www: "anna-art.com". */
  domain: string;
  /** Where to fetch from: "https://anna-art.com". */
  origin: string;
  /** Our address for them: /g/<slug>. */
  slug: string;
}

export class InvalidDomainError extends Error {}

export interface NormalizeOptions {
  /**
   * Honour a typed http:// and keep it. Off in production: a gallery served
   * over plain http cannot be protected from tampering in transit, and every
   * host that matters has had free certificates for a decade. It exists so a
   * developer can point the connector at a gallery running on their machine,
   * and is passed the same flag that permits private addresses at all.
   */
  allowInsecure?: boolean;
}

export function normalizeDomain(
  input: string,
  options: NormalizeOptions = {}
): NormalizedDomain {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) throw new InvalidDomainError("enter a domain");

  const withScheme = /^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new InvalidDomainError(`"${input}" is not a domain`);
  }

  const host = url.hostname.replace(/^www\./, "");

  // A bare label ("localhost", "intranet") is not a public site, and is also
  // the shape most internal hostnames take. The address checks would refuse it
  // later; refusing it here gives a comprehensible reason.
  if (!host.includes(".") || host.endsWith(".")) {
    throw new InvalidDomainError(`"${input}" is not a public domain`);
  }
  if (!/^[a-z0-9.-]+$/.test(host)) {
    throw new InvalidDomainError(`"${input}" contains characters a domain cannot have`);
  }

  const scheme = url.protocol === "http:" && options.allowInsecure ? "http" : "https";
  // The port belongs to the origin, never to the domain. The domain is what we
  // look up a TXT record on and what we compare an artwork's canonical_url
  // against, and ":3000" would break both.
  const port = url.port ? `:${url.port}` : "";

  return { domain: host, origin: `${scheme}://${host}${port}`, slug: slugFor(host) };
}

/**
 * Second-level labels that are part of the suffix rather than the name, so
 * "anna-art.co.uk" reads as anna-art and not anna-art-co.
 *
 * A heuristic, not the public suffix list. It is worth being clear about the
 * difference: a slug is cosmetic and collisions are handled by uniqueSlug, so
 * the cost of getting one wrong is an address that reads slightly oddly. If
 * slugs ever become identifiers anyone depends on, this needs the real list.
 */
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

/** "anna-art.com" -> "anna-art"; "studio.anna-art.co.uk" -> "studio-anna-art". */
export function slugFor(domain: string): string {
  const labels = domain.split(".");
  if (labels.length > 1) labels.pop();
  if (labels.length > 1 && SECOND_LEVEL.has(labels[labels.length - 1]!)) labels.pop();

  const slug = labels.join("-").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return slug || domain.replace(/[^a-z0-9]+/g, "-");
}

/** Appends -2, -3 … until the slug is free. */
export function uniqueSlug(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}
