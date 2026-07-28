# Art Connect

A gallery connects the site it already has. We read the catalogue from that site,
show it here, and send every visitor back to the artist's own page.

No re-uploading, no re-typing descriptions, no second catalogue to keep in step —
and nothing to unwind if the artist walks away, because we hold a copy, not the
original.

```
artist types their domain
  → we read /.well-known/gallery-connect.json
  → we show what we found                     ← before asking for anything
  → artist proves the domain is theirs        ← four ways, any one of them
  → gallery is published at /g/<slug>
```

## Running it

```bash
npm install
npm run dev      # http://localhost:3000
npm run check    # typecheck + lint + test + build
```

Nothing is required to start. Three variables matter in a real deployment:

| Variable | Purpose |
| --- | --- |
| `SYNC_SECRET` | Bearer token for `POST /api/sync`. Without it that endpoint refuses to run rather than letting anyone make us fetch every connected site. |
| `ART_CONNECT_DATA` | Where the JSON store lives. Defaults to `data/store.json`. |
| `ALLOW_PRIVATE_ADDRESSES` | **Development only.** Permits connecting to private addresses and plain http, so you can point this at a gallery on your own machine. Leave it unset anywhere real — see below. |

### Seeing it work end to end

Run Duke&Lume as the artist's site. `localtest.me` is a public domain that
resolves to 127.0.0.1, which gives the local server a name the connector will
accept:

```bash
# in the Duke-lume checkout
GALLERY_CONNECT_BASE_URL=http://localtest.me:3000 PORT=3000 npm start

# here
ALLOW_PRIVATE_ADDRESSES=1 SYNC_SECRET=dev PORT=3100 npm start
```

Open <http://localhost:3100>, enter `http://localtest.me:3000`, and its 39 works
appear. To get through verification, restart Duke&Lume with the token this app
issued in `GALLERY_CONNECT_VERIFICATION_TOKEN` — the manifest then carries the
proof and there is nothing else to install.

## How it is put together

| Path | What it does |
| --- | --- |
| `src/lib/net/` | Every outbound request. Address rules, size and time caps, redirect limit, per-host rate limit. |
| `src/lib/strategies/` | One module per way of reading a site, tried in order. `gallery-connect` is the only one so far. |
| `src/lib/ingest/` | Running an import and folding the result into what we already hold. |
| `src/lib/verify/` | The four proofs of domain ownership. |
| `src/lib/store/` | The storage seam, and a JSON-file implementation of it. |
| `src/lib/model/types.ts` | What we store. |

Adding a reader for Shopify, WordPress, JSON-LD or a sitemap crawl is a new file
in `strategies/` and one line in `strategies/index.ts`. Nothing in the core moves.

## The parts that are load-bearing

**Nothing opens a socket except `safeFetch`.** The product is "give us a URL and
we will fetch it", which is the textbook setup for SSRF. The name is resolved
once, every returned address is checked, and the connection is made to an address
that has already been cleared — so a DNS server cannot answer differently the
second time. Every redirect hop is re-checked, because a perfectly ordinary URL
can point the next hop at `169.254.169.254`.

The check is on the resolved address, never on how the hostname looks.
`localtest.me` is a public, externally-registered domain that resolves to
127.0.0.1; anything filtering hostname text lets it straight through.

**A failed read changes no artwork.** An import either produces a catalogue or
produces an error, and there is no path from an error to the reconcile step. A
site that is briefly down, or answers `200` with an error page, must never empty
a gallery — so removals are also held back when more than half a catalogue
disappears in one run, and the run is flagged for a human instead.

**Nothing is deleted.** A work that leaves the artist's site gets
`status = 'removed'` and disappears from view. If it comes back, it comes back
with its history.

**Matching is on `source_id` and nothing else.** Match on a title and the first
time an artist renames a work you get a duplicate instead of an update.

**Artist edits survive a sync, per field.** The brief asks for an
`edited_by_artist` flag; this stores the set of fields the artist changed
instead. A single boolean has a failure mode worth avoiding — correct one price
and the work would never receive another update from your own site again.

## What is not here yet

- **The image pipeline.** Images are still hot-linked from the artist's host,
  which loads their hosting and breaks on their next redesign. Downloading,
  resizing and serving our own copies is the next piece of work.
- **Readers for Shopify, WordPress, JSON-LD and sitemaps.** Only sites
  publishing a manifest can be connected today.
- **The artist's cabinet.** Nothing can be corrected by hand yet, so
  `editedFields` is enforced but never populated.
- **Postgres.** The store is a JSON file: single process, no indexes, no
  transactions. Fine for a handful of galleries, wrong the moment ingest runs on
  more than one worker.
- **A real scheduler.** `POST /api/sync` runs every gallery inside one request.
  It has the behaviour that matters — conditional requests, no removals on a
  failed fetch — so moving it into a worker is a change of scheduling, not logic.
- **Catalogue search, filters, and the admin queue.**
- **Re-verification and the 14-day grace period.** Tokens expire and the
  30-day interval is defined, but nothing runs the clock yet.

## The manifest

The format is specified in the Duke&Lume repository, at `docs/gallery-connect.md`.
`tests/fixtures/duke-lume.manifest.json` is a real one, captured verbatim, and
the tests read it rather than a hand-written mock.
