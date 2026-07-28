import { afterEach, describe, expect, it } from "vitest";
import { BlockedAddressError, FetchLimitError, safeFetch } from "@/lib/net/safe-fetch";
import { resetRateLimits } from "@/lib/net/rate-limit";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
  resetRateLimits();
});

/** Local servers are private addresses, so these need the dev escape hatch. */
const local = { allowPrivate: true, minHostIntervalMs: 0 } as const;

describe("safeFetch refuses what it should", () => {
  it("blocks localhost and cloud metadata by default (§13)", async () => {
    for (const url of [
      "http://localhost:3000/",
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
    ]) {
      await expect(safeFetch(url, { minHostIntervalMs: 0 }), url).rejects.toBeInstanceOf(
        BlockedAddressError
      );
    }
  });

  it("blocks non-http schemes before resolving anything", async () => {
    await expect(safeFetch("file:///etc/passwd")).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("judges the address a name resolves to, not how the name looks", async () => {
    // The point of the whole guard. "localtest.me" is a public, ordinary,
    // externally-registered domain — and it resolves to 127.0.0.1. Anything
    // that blocklists hostname *text* waves this straight through, which is
    // why §10 asks for the check to happen after resolution.
    //
    // Needs working DNS. If this ever fails with "could not resolve" rather
    // than a loopback refusal, that is the environment, not the guard.
    await expect(
      safeFetch("http://localtest.me/", { minHostIntervalMs: 0 })
    ).rejects.toThrow(/loopback/);
  });

  it("does not allow private addresses unless the deployment says so", () => {
    // The guard is only as good as its default. If this ever flips, every test
    // above starts passing for the wrong reason.
    expect(process.env.ALLOW_PRIVATE_ADDRESSES).not.toBe("1");
  });
});

describe("safeFetch limits", () => {
  it("refuses a body over the cap even when the server does not declare one", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      // Chunked, so there is no content-length to reject on. The cap has to
      // hold while streaming or a slow-loris of a body sails straight through.
      const chunk = "x".repeat(64 * 1024);
      for (let i = 0; i < 40; i++) res.write(chunk);
      res.end();
    });
    await expect(
      safeFetch(server.origin, { ...local, maxBytes: 512 * 1024 })
    ).rejects.toBeInstanceOf(FetchLimitError);
  });

  it("rejects early when content-length already exceeds the cap", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Length": "5000000" });
      res.end("x".repeat(100));
    });
    await expect(
      safeFetch(server.origin, { ...local, maxBytes: 1024 })
    ).rejects.toThrow(/declared body/);
  });

  it("stops after three redirects (§10)", async () => {
    server = await startServer((req, res) => {
      const n = Number((req.url ?? "/0").slice(1)) || 0;
      res.writeHead(302, { Location: `/${n + 1}` }).end();
    });
    await expect(safeFetch(`${server.origin}/0`, local)).rejects.toThrow(/redirects/);
  });

  it("follows a redirect within the limit and reports where it landed", async () => {
    server = await startServer((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { Location: "/end" }).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" }).end("arrived");
    });
    const response = await safeFetch(`${server.origin}/start`, local);
    expect(response.status).toBe(200);
    expect(response.body).toBe("arrived");
    expect(response.url).toBe(`${server.origin}/end`);
  });

  it("re-checks the destination of every redirect, not just the first URL", async () => {
    // The reason a redirect *limit* is not the whole answer: a perfectly
    // ordinary public URL can point the next hop somewhere we refuse to go.
    server = await startServer((_req, res) => {
      res.writeHead(302, { Location: "file:///etc/passwd" }).end();
    });
    await expect(safeFetch(server.origin, local)).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("times out instead of hanging", async () => {
    server = await startServer(() => {
      /* never responds */
    });
    await expect(
      safeFetch(server.origin, { ...local, timeoutMs: 300 })
    ).rejects.toBeInstanceOf(FetchLimitError);
  });

  it("identifies itself with a contactable User-Agent (§10)", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
    });
    await safeFetch(server.origin, local);
    const ua = String(server.requests[0]?.headers["user-agent"] ?? "");
    expect(ua).toContain("ArtConnectBot");
    expect(ua).toMatch(/contact|@|https?:/);
  });
});
