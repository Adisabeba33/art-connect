// ---------------------------------------------------------------------------
// Which addresses this service is allowed to talk to.
//
// The whole product is "give us a URL and we will fetch it", which is the
// textbook setup for SSRF: an attacker who can steer our outbound requests can
// reach anything our network can reach and read the response back through our
// own UI. So the rule is an allow-list by exclusion — every address that is not
// plainly a public internet host is refused.
//
// This module deals only in already-resolved IP literals. Checking the
// hostname text is worthless: "localtest.me", "127.0.0.1.nip.io" and a plain
// A record pointing at 10.0.0.1 all look like ordinary names.
// ---------------------------------------------------------------------------

/** Parses dotted-quad IPv4 into a 32-bit number, or null if it is not one. */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    // Reject "01", "+1", "0x7f" and friends — some parsers accept them and
    // then disagree with each other about what they mean.
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

/** [network, prefix length, why it is blocked] */
const BLOCKED_V4: ReadonlyArray<readonly [string, number, string]> = [
  ["0.0.0.0", 8, "this network"],
  ["10.0.0.0", 8, "private network"],
  ["100.64.0.0", 10, "carrier-grade NAT"],
  ["127.0.0.0", 8, "loopback"],
  // The one that matters most: cloud instance metadata. A single successful
  // request here can hand over the credentials this service runs as.
  ["169.254.0.0", 16, "link-local / cloud metadata"],
  ["172.16.0.0", 12, "private network"],
  ["192.0.0.0", 24, "IETF protocol assignments"],
  ["192.0.2.0", 24, "documentation"],
  ["192.168.0.0", 16, "private network"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"],
];

export type AddressVerdict = { allowed: true } | { allowed: false; reason: string };

function checkIpv4(ip: string): AddressVerdict {
  const value = ipv4ToInt(ip);
  if (value === null) return { allowed: false, reason: `not a valid IPv4 address: ${ip}` };

  for (const [network, bits, why] of BLOCKED_V4) {
    const base = ipv4ToInt(network);
    if (base === null) continue;
    const mask = bits === 0 ? 0 : (-1 << (32 - bits)) >>> 0;
    if ((value & mask) >>> 0 === (base & mask) >>> 0) {
      return { allowed: false, reason: `${ip} is ${why}` };
    }
  }
  return { allowed: true };
}

/** Expands an IPv6 literal to its eight 16-bit groups, or null if malformed. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.trim().toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  // Strip a zone id ("fe80::1%eth0") — it does not change which network it is.
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);

  const halves = text.split("::");
  if (halves.length > 2) return null;

  const parse = (chunk: string): number[] | null => {
    if (!chunk) return [];
    const out: number[] = [];
    for (const group of chunk.split(":")) {
      if (group.includes(".")) {
        // Trailing embedded IPv4, as in "::ffff:127.0.0.1".
        const v4 = ipv4ToInt(group);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };

  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (!head || !tail) return null;

  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    return [...head, ...Array<number>(fill).fill(0), ...tail];
  }
  return head.length === 8 ? head : null;
}

function checkIpv6(ip: string): AddressVerdict {
  const g = ipv6Groups(ip);
  if (!g || g.length !== 8) return { allowed: false, reason: `not a valid IPv6 address: ${ip}` };

  // An IPv4-mapped or IPv4-compatible address is an IPv4 address wearing a hat.
  // ::ffff:169.254.169.254 reaches exactly the same metadata service, so it has
  // to be judged by the v4 rules rather than waved through as "some v6 host".
  const mappedPrefix = g.slice(0, 5).every((x) => x === 0);
  if (mappedPrefix && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = `${(g[6]! >> 8) & 0xff}.${g[6]! & 0xff}.${(g[7]! >> 8) & 0xff}.${g[7]! & 0xff}`;
    // ::1 is loopback; :: is unspecified. Both fall out of the v4 rules below
    // as 0.0.0.1 / 0.0.0.0, which are already blocked as "this network".
    return checkIpv4(v4);
  }

  const first = g[0]!;
  if (g.every((x) => x === 0)) return { allowed: false, reason: `${ip} is unspecified` };
  if ((first & 0xfe00) === 0xfc00) return { allowed: false, reason: `${ip} is unique-local` };
  if ((first & 0xffc0) === 0xfe80) return { allowed: false, reason: `${ip} is link-local` };
  if ((first & 0xff00) === 0xff00) return { allowed: false, reason: `${ip} is multicast` };
  if (first === 0x2001 && (g[1]! & 0xfff0) === 0x0db0) {
    return { allowed: false, reason: `${ip} is documentation` };
  }
  return { allowed: true };
}

/**
 * The single decision point. Everything that opens a socket goes through here.
 *
 * `allowPrivate` exists so a developer can point the connector at a gallery
 * running on their own machine. It is off unless someone sets it, and it is
 * never read from user input — see safe-fetch.ts.
 */
export function checkAddress(ip: string, allowPrivate = false): AddressVerdict {
  if (allowPrivate) return { allowed: true };
  return ip.includes(":") ? checkIpv6(ip) : checkIpv4(ip);
}

/**
 * URL.hostname keeps the brackets on an IPv6 literal ("[::1]"). Every consumer
 * here wants the address itself — and dns.lookup rejects the bracketed form
 * outright, which would turn "we refuse to talk to loopback" into the much less
 * useful "that name did not resolve".
 */
export const bareHost = (hostname: string) =>
  hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

/**
 * True when the host is already an address, so no DNS is involved and the
 * verdict can be reached immediately.
 */
export function isIpLiteral(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host.includes(":")) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** Only these two schemes. `file:`, `gopher:` and `data:` are not our business. */
export function checkUrl(raw: string): { url: URL } | { error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `not a URL: ${raw}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `unsupported scheme: ${url.protocol}` };
  }
  if (!url.hostname) return { error: "URL has no host" };
  return { url };
}
