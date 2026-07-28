import { afterEach, describe, expect, it } from "vitest";
import { issueToken, tokenExpired, verifyOwnership, META_NAME } from "@/lib/verify";
import { resetRateLimits } from "@/lib/net/rate-limit";
import type { Gallery } from "@/lib/model/types";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
  resetRateLimits();
});

const TOKEN = "gc-testtoken-abcdefghijklmnop";

const gallery = (origin: string, token = TOKEN): Gallery => ({
  id: "g1",
  // A domain with no TXT record, so the DNS attempt fails cleanly and the
  // other three methods are what the test is actually measuring.
  domain: "example.invalid",
  slug: "example",
  status: "draft",
  name: "Example",
  siteUrl: origin,
  verificationToken: token,
  tokenExpiresAt: "2099-01-01T00:00:00.000Z",
  syncErrorCount: 0,
  createdAt: "2026-07-28T00:00:00.000Z",
  updatedAt: "2026-07-28T00:00:00.000Z",
});

const check = (origin: string, token?: string) =>
  verifyOwnership(gallery(origin, token), { allowPrivate: true, minHostIntervalMs: 0 });

describe("tokens", () => {
  it("are long, unique and expire in seven days (§6)", () => {
    const a = issueToken(new Date("2026-07-28T00:00:00.000Z"));
    const b = issueToken(new Date("2026-07-28T00:00:00.000Z"));

    expect(a.token).not.toBe(b.token);
    expect(a.token.length).toBeGreaterThan(24);
    expect(a.expiresAt).toBe("2026-08-04T00:00:00.000Z");
  });

  it("are recognised as expired once they are", () => {
    const g = gallery("https://example.invalid");
    expect(tokenExpired(g, new Date("2026-07-28T00:00:00.000Z"))).toBe(false);
    expect(tokenExpired({ ...g, tokenExpiresAt: "2026-07-01T00:00:00.000Z" })).toBe(true);
    expect(tokenExpired({ ...g, tokenExpiresAt: undefined })).toBe(true);
  });
});

describe("the four methods", () => {
  it("accepts a meta tag on the homepage", async () => {
    server = await startServer((req, res) => {
      // Only the homepage answers, so this measures the meta check rather than
      // the file check finding the same token on a catch-all page.
      if (req.url !== "/") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<html><head><meta name="${META_NAME}" content="${TOKEN}"></head><body/></html>`);
    });
    const result = await check(server.origin);
    expect(result.verified).toBe(true);
    if (result.verified) expect(result.method).toBe("meta");
  });

  it("accepts a file at /.well-known/gallery-verify", async () => {
    server = await startServer((req, res) => {
      if (req.url === "/.well-known/gallery-verify") {
        res.writeHead(200, { "Content-Type": "text/plain" }).end(`${TOKEN}\n`);
        return;
      }
      res.writeHead(404).end();
    });
    const result = await check(server.origin);
    expect(result.verified).toBe(true);
    if (result.verified) expect(result.method).toBe("file");
  });

  it("accepts a token echoed by the manifest", async () => {
    server = await startServer((req, res) => {
      if (req.url === "/.well-known/gallery-connect.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ gallery_connect: "0.1", verification: { token: TOKEN } }));
        return;
      }
      res.writeHead(404).end();
    });
    const result = await check(server.origin);
    expect(result.verified).toBe(true);
    if (result.verified) expect(result.method).toBe("manifest");
  });

  it("explains every failure, so the artist knows which one to fix", async () => {
    server = await startServer((_req, res) => res.writeHead(404).end("nope"));
    const result = await check(server.origin);

    expect(result.verified).toBe(false);
    // A bare "verification failed" is the point at which people give up.
    expect(result.attempts).toHaveLength(4);
    expect(result.attempts.map((a) => a.method).sort()).toEqual([
      "dns-txt",
      "file",
      "manifest",
      "meta",
    ]);
    for (const attempt of result.attempts) expect(attempt.detail).toBeTruthy();
  });
});

describe("what does not count as proof", () => {
  it("rejects a page that merely contains a prefix of the token", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      // Substring matching would call this verified.
      res.end(`<meta name="${META_NAME}" content="${TOKEN}-and-then-some">`);
    });
    expect((await check(server.origin)).verified).toBe(false);
  });

  it("rejects a different token in the right place", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<meta name="${META_NAME}" content="gc-someone-elses-token">`);
    });
    expect((await check(server.origin)).verified).toBe(false);
  });

  it("rejects a 404 body that happens to render as a page", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/html" }).end(`<p>${TOKEN}</p>`);
    });
    // The token is on the page, but the page is a 404 — a site that serves
    // soft-404s would otherwise verify anything.
    const result = await check(server.origin);
    expect(result.verified).toBe(false);
  });

  it("verifies nothing when no token has been issued", async () => {
    server = await startServer((_req, res) => res.writeHead(200).end("ok"));
    const g = { ...gallery(server.origin), verificationToken: undefined };
    const result = await verifyOwnership(g, { allowPrivate: true, minHostIntervalMs: 0 });
    expect(result.verified).toBe(false);
    expect(result.attempts).toHaveLength(0);
  });
});
