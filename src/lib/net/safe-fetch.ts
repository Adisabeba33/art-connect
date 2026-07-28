// ---------------------------------------------------------------------------
// The only way this service is allowed to open an outbound connection.
//
// Nothing here calls global fetch. Every request an artist's URL can cause is
// routed through safeFetch so the address checks, the size cap, the timeout,
// the redirect limit and the per-host rate limit apply uniformly — a second
// code path that "just grabs a URL quickly" is how these protections get lost.
// ---------------------------------------------------------------------------

import dns from "node:dns";
import { Agent, fetch as undiciFetch } from "undici";
import { bareHost, checkAddress, checkUrl, isIpLiteral } from "./ip-rules";
import { waitForTurn } from "./rate-limit";

export const LIMITS = {
  /** §10: bodies larger than this are refused rather than buffered. */
  maxBytes: 10 * 1024 * 1024,
  /** Whole request, including redirects. */
  timeoutMs: 30_000,
  /** §10: a chain longer than this is either a loop or someone probing. */
  maxRedirects: 3,
} as const;

/**
 * §10 asks for a User-Agent that identifies us and carries a contact. A site
 * owner who sees unexpected traffic should be able to find out who we are and
 * tell us to stop without having to guess.
 */
export const USER_AGENT =
  "ArtConnectBot/0.1 (+https://art-connect.example/bot; contact@art-connect.example)";

export class BlockedAddressError extends Error {
  readonly code = "BLOCKED_ADDRESS";
}
export class FetchLimitError extends Error {
  readonly code = "LIMIT_EXCEEDED";
}

export interface SafeFetchOptions {
  /** Dev escape hatch for pointing at a gallery on localhost. Never from user input. */
  allowPrivate?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  /** Minimum gap between requests to the same host. §10: no more than 1/sec. */
  minHostIntervalMs?: number;
  headers?: Record<string, string>;
  method?: "GET" | "HEAD";
}

export interface SafeResponse {
  status: number;
  /** Where we ended up — may differ from the request URL after redirects. */
  url: string;
  headers: Record<string, string>;
  body: string;
  bytes: number;
}

/**
 * Reads config, not user input. Kept in one function so there is a single
 * place to look when asking "could this deployment reach internal hosts?".
 */
export const privateAddressesAllowed = () =>
  process.env.ALLOW_PRIVATE_ADDRESSES === "1";

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number
) => void;

/**
 * Resolves the name, refuses if *any* returned address is non-public, and hands
 * back only the addresses it just checked.
 *
 * Validating here rather than before the request is the point. If we resolved
 * the name, approved it, and then let the socket resolve it again, a DNS server
 * could answer differently the second time — the classic rebinding trick. The
 * connection is made to an address this function has already cleared.
 *
 * Rejecting when any single address is bad (rather than filtering to the good
 * ones) is deliberate: a name that answers with one public and one private
 * address is not a name we want to be talking to at all.
 */
function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => {
    dns.lookup(bareHost(hostname), { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 4);
      const list = addresses as dns.LookupAddress[];
      if (!list.length) {
        return callback(new BlockedAddressError(`${hostname} did not resolve`), "", 4);
      }
      for (const entry of list) {
        const verdict = checkAddress(entry.address, allowPrivate);
        if (!verdict.allowed) {
          return callback(
            new BlockedAddressError(`refusing to connect to ${hostname}: ${verdict.reason}`),
            "",
            4
          );
        }
      }
      if (options.all) return callback(null, list);
      const first = list[0]!;
      return callback(null, first.address, first.family);
    });
  };
}

const agents = new Map<boolean, Agent>();
function agentFor(allowPrivate: boolean): Agent {
  let agent = agents.get(allowPrivate);
  if (!agent) {
    agent = new Agent({
      connect: { lookup: guardedLookup(allowPrivate) },
      headersTimeout: LIMITS.timeoutMs,
      bodyTimeout: LIMITS.timeoutMs,
    });
    agents.set(allowPrivate, agent);
  }
  return agent;
}

/** Streams the body, giving up the moment it passes the cap. */
async function readCapped(response: { body: unknown }, maxBytes: number) {
  const stream = response.body as ReadableStream<Uint8Array> | null;
  if (!stream) return { text: "", bytes: 0 };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        // Cancel rather than drain: the point is not to pay for the download.
        await reader.cancel();
        throw new FetchLimitError(`response body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString("utf8"), bytes };
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeResponse> {
  const allowPrivate = options.allowPrivate ?? privateAddressesAllowed();
  const maxBytes = options.maxBytes ?? LIMITS.maxBytes;
  const timeoutMs = options.timeoutMs ?? LIMITS.timeoutMs;

  const checked = checkUrl(rawUrl);
  if ("error" in checked) throw new BlockedAddressError(checked.error);

  const controller = new AbortController();
  // One budget for the whole chain. Otherwise three redirects at the per-hop
  // limit add up to three times the timeout the caller asked for.
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let url = checked.url;

    for (let hop = 0; ; hop++) {
      // A literal address is settled here rather than inside the resolver.
      // Same verdict either way, but the reason survives — and undici would
      // otherwise report a bracketed IPv6 literal as a DNS failure.
      if (isIpLiteral(url.hostname)) {
        const verdict = checkAddress(bareHost(url.hostname), allowPrivate);
        if (!verdict.allowed) {
          throw new BlockedAddressError(`refusing to connect: ${verdict.reason}`);
        }
      }

      await waitForTurn(url.hostname, options.minHostIntervalMs);

      const response = await undiciFetch(url, {
        method: options.method ?? "GET",
        redirect: "manual",
        signal: controller.signal,
        dispatcher: agentFor(allowPrivate),
        headers: { "user-agent": USER_AGENT, accept: "*/*", ...options.headers },
      });

      const headers: Record<string, string> = {};
      response.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));

      const isRedirect = response.status >= 300 && response.status < 400 && headers.location;
      if (isRedirect) {
        if (hop >= LIMITS.maxRedirects) {
          throw new FetchLimitError(`more than ${LIMITS.maxRedirects} redirects from ${rawUrl}`);
        }
        // Every hop is re-checked from scratch. A public URL redirecting to
        // http://169.254.169.254 is the whole reason the limit exists, and
        // that check has to happen on the destination, not just the origin.
        const next = checkUrl(new URL(headers.location!, url).toString());
        if ("error" in next) throw new BlockedAddressError(next.error);
        // Drain so the socket returns to the pool instead of being torn down.
        await response.body?.cancel();
        url = next.url;
        continue;
      }

      // Cheap rejection before spending bandwidth, when the server is honest
      // about the size. readCapped still enforces it if this header lies.
      const declared = Number(headers["content-length"]);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel();
        throw new FetchLimitError(`declared body of ${declared} bytes exceeds ${maxBytes}`);
      }

      const { text, bytes } = await readCapped(response, maxBytes);
      return { status: response.status, url: url.toString(), headers, body: text, bytes };
    }
  } catch (error) {
    // undici wraps a failure thrown inside lookup, so the reason we care about
    // is one or two levels down. Surfacing it matters: "blocked private
    // address" and "host unreachable" lead a user to do different things.
    const blocked = findBlocked(error);
    if (blocked) throw blocked;
    if (controller.signal.aborted) {
      throw new FetchLimitError(`request to ${rawUrl} timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks a host before any strategy runs.
 *
 * safeFetch would refuse it anyway, at connect time — this is not the security
 * boundary, it is the error message. Without it, "connect localhost" walks the
 * whole cascade and reports "no manifest found, tried 4 strategies" instead of
 * the truth, which is that we will not talk to that address at all.
 */
export async function assertHostAllowed(hostname: string, allowPrivate?: boolean): Promise<void> {
  const permit = allowPrivate ?? privateAddressesAllowed();
  const host = bareHost(hostname);

  // An address written straight into the URL needs no resolver, and going
  // through one would only obscure why it was refused.
  if (isIpLiteral(host)) {
    const verdict = checkAddress(host, permit);
    if (!verdict.allowed) throw new BlockedAddressError(`refusing to connect: ${verdict.reason}`);
    return;
  }

  const addresses = await dns.promises.lookup(host, { all: true }).catch(() => {
    throw new BlockedAddressError(`could not resolve ${hostname}`);
  });
  if (!addresses.length) throw new BlockedAddressError(`could not resolve ${hostname}`);
  for (const entry of addresses) {
    const verdict = checkAddress(entry.address, permit);
    if (!verdict.allowed) {
      throw new BlockedAddressError(`refusing to connect to ${hostname}: ${verdict.reason}`);
    }
  }
}

function findBlocked(error: unknown, depth = 0): BlockedAddressError | null {
  if (error instanceof BlockedAddressError) return error;
  if (depth > 4 || !error || typeof error !== "object") return null;
  return findBlocked((error as { cause?: unknown }).cause, depth + 1);
}
