import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface TestServer {
  origin: string;
  /** Every path requested, in order. Lets a test assert on conditional requests. */
  requests: Array<{ url: string; headers: IncomingMessage["headers"] }>;
  close(): Promise<void>;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/**
 * A throwaway origin on 127.0.0.1.
 *
 * Tests that use it pass allowPrivate: true, which is the same escape hatch a
 * developer uses to point the connector at a gallery on their own machine. The
 * tests that matter for §13 do the opposite — they check that without that
 * flag, a private address is refused.
 */
export async function startServer(handler: Handler): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? "", headers: req.headers });
    handler(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      ),
  };
}

/** Serves one JSON document, with ETag support, at the manifest path. */
export function manifestServer(body: unknown, etag = '"v1"') {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (req.url !== "/.well-known/gallery-connect.json") {
      res.writeHead(404).end("not found");
      return;
    }
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag }).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", ETag: etag });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
}
