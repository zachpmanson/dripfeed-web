# Dripfeed native API (v1)

A single-user Go HTTP service with a local SQLite database. This worktree includes a same-origin native-only Web preview; see the [frontend README](../README.md) for isolated local startup. There is no automatic legacy migration.

## Run and check

From the repo root:

```sh
nix develop
cd backend
export GOFLAGS=-p=2 GOMAXPROCS=2 RAYON_NUM_THREADS=2
go test ./...
go vet ./...
go test -race ./...
go run . -listen 127.0.0.1:8787 -db dripfeed.sqlite -origin http://127.0.0.1:8787
```

`-listen` accepts only loopback IP literals. `-db` defaults to `dripfeed.sqlite`; use a persistent, service-owned directory with mode `0700` and only one server process per database. New databases are created with mode `0600`; the service does not change permissions on existing or restored files. Before starting, verify service ownership and owner-only permissions on the database and any SQLite sidecar files. Keep backups owner-only too, and stop the process before taking a file copy. With no `-origin`, writes carrying an `Origin` header are rejected; native/CLI requests without that header still work. Example local calls:

```sh
curl -H 'Content-Type: application/json' -d '{"url":"https://example.org/feed.xml"}' http://127.0.0.1:8787/api/v1/feeds
curl http://127.0.0.1:8787/api/v1/bootstrap
```

On Linux, `-systemd-socket` replaces `-listen` entirely. Run it from an
`Accept=no` systemd socket unit passing one `ListenStream=` Unix listener on
fd 3. If activation is missing or invalid, the backend exits without opening
TCP or creating a socket. The socket unit owns the path and its permissions;
for a private Caddy proxy, set `SocketMode=0600` and `SocketUser=` to Caddy's
UID. The backend neither changes the permissions nor unlinks the path. Build
with `nix build .#backend` (binary: `result/bin/dripfeed-backend`).

### SQLite upgrades and rollback

The v6-to-v7 bookmark migration runs in a transaction at startup. It scans the
article table to add the constraints and bookmark index, but leaves existing
positions unset and preserves the change log and its cursors. Stop the service
and take an owner-only backup before upgrading. A v6 binary cannot open a v7
database, and the backend does not downgrade the schema. Rolling back to v6
requires restoring the pre-upgrade backup, discarding writes since the backup,
and re-bootstrapping clients after the restore.

## HTTP API

Routes below are relative to `/api/v1`. IDs and cursors are SQLite-generated integers; dates are UTC Unix seconds or `null`. Database writes are explicit (no toggles or GET mutations). Except for OPML import, `POST` and `PATCH` require a single JSON object (`Content-Type: application/json`, up to 8 KiB); unknown/duplicate fields are rejected. `DELETE` accepts no body. Success is `200`, `201` (create), or `204` (no content). Matched route errors use `{"error":"…"}` with `400`, `403`, `404`, `409`, `422`, `500`, or `503`. Unmatched paths and methods use plain-text `404`/`405`.

| Route | Contract |
|---|---|
| `GET /folders`, `GET /feeds` | List records in ID order. |
| `GET /feeds/{id}/icon?revision=N` | Generated PNG/JPEG for a feed-declared icon. Requires `Sec-Fetch-Site: same-origin` or a matching `Origin`, and rejects conflicting headers. Missing, stale, blocked, or unsupported icons return `404`; a saturated server may return `503`. Feed metadata includes the optional `icon_revision`, not the publisher URL. |
| `POST /folders`, `PATCH /folders/{id}` | Body `{"name":"Reading"}`. Folders are flat. |
| `DELETE /folders/{id}` | Empty folders only; move or delete their feeds first (`409` otherwise). |
| `POST /import/opml` | Raw UTF-8 OPML (`Content-Type: application/xml`), up to 1 MiB, no query or content encoding. Atomically merges folders and subscriptions; see below. |
| `POST /feeds` | `{"url":"https://…","title":"Optional override","folder_id":null}`. Only `url` is required. An optional write-only `credentials` pair is described below. No query parameters. The feed is queued, not fetched on the request. URL is immutable; duplicate normalized URLs return `409`. |
| `PATCH /feeds/{id}` | Set `title` (empty uses `source_title`) and/or `folder_id` (`null` moves to root). Set `full_text_enabled` to opt in to extraction on explicit reader opens (default `false`; also accepted on create). Feed data includes `source_title`, `last_checked`, `last_success` and `poll_error` (empty on success). |
| `DELETE /feeds/{id}` | Deletes the subscription and all its articles. |
| `POST /feeds/{id}/read` | Body `{"read":true}`. Marks every unread article in the feed read atomically, preserving stars, bookmarks and bodies. Logs one `feed_read` change if anything changed. Returns `204` for both a real batch and a no-op. |
| `GET /articles` | `{articles, next_before}`; descending article ID (ingestion order, not publication date). Optional `feed_id`, `folder_id` (ID or `root`), `read=true\|false`, `starred=true\|false`, `bookmarked=true\|false`, `before` (exclusive), `limit` (default 50, max 100). `bookmarked=true` matches all stored articles with either position set, including zero; `false` matches only articles with neither position set. Reuse filters and pass `next_before` as `before` until `null`. Pages are not a read snapshot across requests. |
| `GET /articles/{id}` | Article metadata (including optional `excerpt` and `author`) plus `content`, with optional `content_base` for linkless articles and `attachment_url` for a candidate audio/video link. **All feed text, article URLs and content are untrusted.** Content may contain HTML and is only served inside JSON. Clients must sanitize before rendering HTML and decide how to handle remote resources; never inject raw content into the document. |
| `POST /articles/{id}/playback` | `{}` with positive same-origin evidence, no query or Range. Returns one checked, complete `audio/mpeg` or `video/mp4` object for the stored attachment. `404` missing, `422` unavailable, `503` busy. No upstream headers. |
| `POST /articles/{id}/fulltext` | Accepts only `{}` with no query parameters. Returns cached or newly extracted `{html, base_url}` for that stored article URL. `422` means no usable prose; `503` means extraction is busy. Treat HTML as untrusted and sanitize before rendering. |
| `POST /articles/{id}/images` | Accepts only `{"fulltext":false}` for the feed excerpt or `{"fulltext":true}` for the extracted article, no query parameters. Returns `{html,base_url,images}`; match only generated `data-dripfeed-image` indices in the untrusted HTML to the array of `{mime,data}`. Data is base64 of generated raster output. Invalid/failed images may be omitted; never render publisher `src` or `srcset`. |
| `PATCH /articles/{id}` | Set one or more of `read`, `starred`, `bookmark` and `reader_bookmark`, e.g. `{"read":true,"bookmark":25,"reader_bookmark":0}`. The response is article metadata. Omitted fields keep their values; `null` is rejected. If all supplied values are unchanged, the response is still `200` without a new change. |
| `GET /bootstrap?recent=5` | `{folders, feeds, articles, cursor, unread_counts}`. Includes `recent` article metadata records per feed (0–10, default 5, highest IDs first within each feed). The catalog, cursor and totals come from one SQLite snapshot. Fetch older metadata via history and `content` via detail. |
| `GET /changes?after=0&limit=100` | `{changes, cursor, has_more, unread_counts}`. In increasing `seq` order strictly after `after` (max 200 changes per page). `unread_counts` is `null` until a caught-up page, then comes from the same snapshot as its cursor, even if there are no changes. |

Article metadata may include `excerpt` (up to 480 Unicode code points plus a truncation ellipsis) and `author` (up to 256 UTF-8 bytes). Render both as text, not HTML. They are optional in snapshots, history, detail and article upserts. The excerpt uses feed description/summary when it yields text, otherwise feed content; the byline uses the first usable parsed author name, not its email or URI. Neither field requires contacting the publisher. Newspaper cards use the metadata, not the reader body or publisher links/media.

Article metadata also includes optional integer `bookmark` (position in the feed view) and `reader_bookmark` (position in full Reader Mode) in bootstrap, history, detail, PATCH responses and article upserts. Each position is independently set from 0 to 100 inclusive. Zero is a saved position; only a never-set position is omitted. There is no clear-to-unset operation. The last accepted edit wins per supplied field, regardless of whether the new position is higher or lower. Clients that do not use bookmarks can ignore the keys and continue to PATCH read/star state without overwriting positions. Historical upserts are not rewritten.

`unread_counts` maps feed IDs to the number of unread articles in all stored history (missing feed IDs mean zero). Replace previous totals when given a non-null map; do not derive totals from the loaded article window. The API backfills these totals once when upgrading a v1 SQLite file, then maintains them in the same transaction as article writes. Sync reads the feed totals without scanning article history.

For sync, bootstrap into a new/cleared local cache. Apply changes in `seq` order: `{seq,kind,id,op,record}` with kind `folder`, `feed`, or `article`; `upsert` replaces metadata by ID, `delete` omits `record`. A feed tombstone **also removes all cached articles for that feed**; there are no individual tombstones for that cascade. A `feed_read` event has `op: "upsert"`, the feed ID in `id`, and `record: {id, max_article_id}`. It marks only cached articles of that feed with IDs up to and including `max_article_id` read, without changing stars, bookmarks or bodies or adding cache rows. A later article upsert still wins. Apply records and save the returned `cursor` together, repeat immediately if `has_more`, otherwise poll from that cursor later. An empty page echoes `after`. A cursor ahead of the latest sequence returns `409`: discard the cache and bootstrap again. A restore that overlaps sequence numbers cannot be detected by that check; re-bootstrap after any reset or restore. The log currently has no pruning, and deleting a feed does not purge earlier metadata from it.

Use the new API and web bundle [as a pair](../README.md#local-startup) on the preview origin; older bundles ignore `feed_read`, and older APIs do not provide totals. For the web preview, close all preview tabs **before** switching, restoring, or resetting the database, then clear the preview origin's native IndexedDB cache before reopening. Leaving tabs open during a database change is unsupported. Cursor-ahead `409` still triggers rebootstrap where detectable. A server generation precondition (especially for writes) is desirable before production; it is not part of this preview protocol.

## OPML import

`POST /api/v1/import/opml` uses the standard origin and Fetch Metadata write
checks. It accepts a UTF-8 XML document (optional BOM and XML 1.0 declaration)
with an unqualified `opml` root, optional `head`, and one `body` of `outline`
elements. The document is limited to 1 MiB, 32 XML levels, 32 attributes per
element, 8,192 XML tokens, and 1,024 body outlines. DOCTYPE, other XML directives,
other processing instructions, `xml:base`, XInclude, and external `include` or
`link` outlines are rejected. No entities beyond XML's predefined and numeric
references are resolved. The importer never resolves DNS or fetches URLs.

An outline with `xmlUrl` is a subscription; URLs use the standard feed
validator and normalization. HTTPS `xmlUrl` values with `username:password@`
use HTTP Basic Auth. The importer decodes percent-escaped userinfo, removes it
from the stored URL, and encrypts the pair using the service feed key. Protected
feeds use the default title rather than importing `title`/`text`, which can
repeat the original URL. Invalid protected URLs or pairs reject the file;
other invalid feed URLs and `rss`/`atom` outlines without one count as skips.
A named outline without `xmlUrl` or a link URL, with no type or `type="folder"`,
becomes a flat folder even if empty. Use nonblank `title` before `text`; trim
folder names (1–200 UTF-8 bytes). Each subscription goes in its nearest valid
named ancestor, or the root. Unsupported or nameless outlines are counted as
skips and do not create a folder. Same exact folder names merge; the lowest
existing ID wins. Feed titles are stored up to 200 UTF-8 bytes. Missing titles
and titles that equal the normalized URL use the normal feed-title fallback.
`htmlUrl`, head metadata, standalone authentication attributes, article content,
and read/star state are not imported. Remove tokens from feed URL paths and
queries first; those components are not redacted and may be stored and exported.

The first valid occurrence of a normalized URL wins unless it is already
subscribed. Duplicates leave existing feeds (and their article history, state,
folder, title, and credentials) untouched. The response is `200` with integer
counts `feeds_added`, `folders_added`, `duplicate_feeds`, `invalid_feeds`, and
`unsupported_outlines`. A `400` document error, a `409` catalog-limit conflict,
or a `503` due to a missing or unusable key for new protected feeds writes
nothing, including no change events. New folders and feeds emit standard
upserts in the same transaction; the normal poller picks up subscriptions later.

## Newspaper thumbnails

Article metadata may include `has_thumbnail: true` when ingestion stored a
candidate. An eligible image enclosure or Media RSS image `content` takes
priority. For newly ingested articles without either, use the first valid
`media:thumbnail` URL in parser scope order: item-level thumbnails, thumbnails
in direct `media:content`, then each `media:group` (its own thumbnails before
those in its `media:content`). Like existing media handling, this uses gofeed's
`media` extension key, which supports alternate Media RSS prefixes but can
also be shared by a foreign namespace with the literal `media` prefix. Nested
elements retain only local names, and XML order across different element names
is not retained. Relative URLs resolve against the final feed URL and use the
existing raster URL checks. Body images, article pages, feed icons and
AV enclosure URLs are not fallback sources. A stored candidate indicates
availability, not a successful download; there is no second choice on fetch
failure. Candidate URLs are not included in metadata.

Thumbnail-only URLs use a reserved non-HTTP(S) `thumbnail:` prefix in the
existing SQLite `image_url` column. Only the thumbnail route unwraps them;
reader images do not use them. Thumbnail support itself needs no schema
migration or backfill, and repeated items and their existing change records
are not rewritten. For rollback after the bookmark schema upgrade, see
[SQLite upgrades and rollback](#sqlite-upgrades-and-rollback).

`GET /api/v1/articles/{id}/thumbnail` (compact, including Android) and
`GET /api/v1/articles/{id}/thumbnail/large` (web newspaper) are enabled for loopback preview origins.
For a hosted preview, enable `-hosted-thumbnails` only after verifying that the
exact HTTPS `-origin` is served behind an authenticated reverse proxy with an
isolated backend listener and public-only egress. The proxy must preserve `Host`,
`Origin` and Fetch Metadata. `GET /api/v1/newspaper-thumbnails` returns `204` when
enabled so the web app can offer its opt-in setting. All three routes require the
matching `Host` and positive same-origin Fetch Metadata or exact `Origin`
evidence. The image endpoint accepts no query or body, and HEAD does not
trigger publisher work. The route selects
only the stored candidate for that article. PNG/JPEG use the same pinned,
credential-free transport, shared setup limits, and fresh raster encoder as
reader images and feed icons. Each thumbnail has a 2.2 s fetch/encode budget,
256 KiB input, 2 Mi pixels and a 3,072 px source dimension cap. Compact output
is bounded to 256 px per edge and 48 KiB. Large output preserves up to 1,024 px
per edge without upscaling, using bilinear filtering when shrinking. If encoding
exceeds 256 KiB, it halves the edge down to 256 px within the same deadline.
The service does not retry failed fetches, rejects busy requests rather than
queueing, and permits at most two in-flight jobs across both sizes, one per ID.
The in-memory caches hold up to 128 compact and 48 large successes/misses
(one hour/five minutes), always checking the current
article and candidate; HTTP responses are `no-store`. Browser opt-in controls
when the app makes requests; it is not a substitute for proxy authentication or
listener isolation.

## Password-protected RSS

In **Add → Feed**, enable **Feed requires HTTP Basic authentication** and enter the publisher's credentials, not your Dripfeed sign-in. API writes include `"credentials":{"username":"…","password":"…"}` only on `POST /feeds`. The username is 1–256 UTF-8 bytes and cannot contain `:`; the password is 0–1024 UTF-8 bytes. Both keys are required when the pair is included. Control characters are not allowed, and whitespace is not trimmed. HTTPS feeds only. Omit the field for public feeds; neither `null` nor credential updates are supported. The app doesn't store form values in browser storage. As with other password fields, use a trusted browser profile and don't ask a password manager or devtools to save them.

Supply `-feed-key-file /path/to/service/feed.key` at startup. It must be a regular file containing exactly **32 random bytes** (not hex/base64 or newline-terminated text), readable by the service, with no group or other permissions (e.g. `0400` or `0600`). To provision a new key, run the following **once** in an owner-only directory as the service user (or provision it through your service manager's private credential facility):

```sh
(umask 077; set -C; head -c 32 /dev/urandom > feed.key)
```

The service loads the key on startup. Credential pairs are stored only as AES-256-GCM ciphertext, bound to the feed's ID and normalized URL. Keep the key separate from SQLite and its backups; back it up securely and separately for recovery. The database, backups, and browser profile still contain private feed content. A protected create returns `503` without adding a subscription if the key is missing, unusable, or cannot open every existing protected row. With no protected rows, there is no existing key to verify against. Existing protected feeds that cannot be decrypted fail polling without any anonymous retry. Public feeds work without a usable key. Restore the same key and restart after fixing key configuration; normal poll backoff still applies.

To rotate a publisher password, revoke the old pair upstream, then delete the subscription and re-add it with the new pair. **This deletes that feed's article history and read/star state**; export OPML first if you need a subscription list (it includes URLs but not credentials). Do not update rows by hand. For a compromised service key, revoke any affected publisher credentials, remove the protected subscriptions, provision a new service key and restart, then re-add the protected subscriptions. No in-place rotation or re-encryption is provided. Do not enable request-body/Authorization tracing at the proxy, service or publisher. The publisher sees the pair and controls the RSS content: it must not echo secrets into feed text or URLs.

## Caddy routing contract (future, not configured here)

Serve this API on the **same HTTPS origin** as the web app. Protect the app and both `/api` and `/api/*` (all methods, **including reads**) with the existing Caddy Basic Auth using `creds.zach` as on the Stash vhost. Do not change `/apps/*`. Preserve the full request path, `Origin`, and `Sec-Fetch-*` headers when proxying to the permission-restricted Unix socket. Caddy terminates TLS and must strip downstream `Authorization`, `Cookie`, and any proxy auth/identity headers before proxying (e.g. `header_up -Authorization`); do not log these. Do not cache, transform, or rewrite playback responses. Verify downstream deadlines and avoid buffering playback at the proxy. Set `-origin` to the exact serialized public origin, e.g. `https://feeds.example.org` without a trailing slash. There is no backend auth or CORS, so do not expose its listener or route around Basic Auth. Other local processes can access the loopback listener. If local workloads are not all trusted, use a permission-restricted Unix socket or equivalent isolation before going live.

## Polling and limits

There are at most 128 folders and 128 subscriptions. One worker picks due feeds every 15 seconds, with at most 16 polls per pass and one fetch at a time. Success schedules another poll in at least one hour. `Cache-Control: max-age`
(or `Expires` when max-age is absent) on 200/304 can extend that interval, taking
`Age` and `Date` into account. Failure retains articles and validators and uses
1–60 minute exponential backoff; a valid `Retry-After` on HTTP 429 or 503 can
extend that wait for either public or protected feeds. Direct public feed responses
support ETag and Last-Modified; validators are not forwarded across redirects. RSS/Atom ingestion considers the first 200 entries per successful response, deduplicating by per-feed GUID/Atom ID, then usable link, then a title/date or content fallback. Repeated entries keep the original content, metadata and local read/star state. Schema v6 adds empty preview defaults without parsing existing bodies, rewriting change records, or resetting feed validators. Only newly ingested articles get previews; older articles still open normally, but have no newspaper excerpt or byline.

Feed requests use standard ports with no ambient proxy, cookies, or referrer. Do not subscribe to URLs with secrets in the path or query: URLs appear in the API, change log and OPML. Only RSS polling can use the configured Basic pair, and only at the original validated HTTPS origin; same-origin path redirects work, but redirects to other origins are blocked before a connection. Authenticated polls do not store or reuse upstream validators, and their final request query is not inherited when resolving relative article links. Upstream auth failures are feed poll statuses, not browser authentication challenges. DNS answers and connected literals must be public; each of up to three redirects is rechecked, and HTTPS-to-HTTP redirects are rejected. Deadline: 12 seconds per fetch; body: 2 MiB, identity encoding only. XML depth, tokens, attributes and namespace work are bounded; feeds with `xml:base` are rejected. Tests inject synthetic feeds and synthetic DNS/connections and do not exercise public services.

## Full article extraction

Extraction uses the same pinned outbound policy as feeds, but only accepts
HTTP 200 `text/html`, identity encoding, and up to 2 MiB of HTML before and
after decoding. This allows for large inline scripts and styles, which are
discarded before extraction. Extracted HTML is still limited to 64 KiB.
It excludes the configured app host on every hop, uses a
5-second fetch deadline, and allows two concurrent uncached extractions, no
more than one per article. The 6-second operation budget is checked between
stages; it does not interrupt a synchronous parser pass. The parser runs on
bounded HTML, with a separate 512-byte document-title limit for heading
comparison. It does not run scripts or request subresources. Extraction falls
back to the feed excerpt when no usable text is found or limits are exceeded.
An HTTP 200 sign-in or consent page can look like article text; the reader
always lets you switch back to the feed excerpt. Relative links use the
checked final URL without its query or fragment; publisher-supplied
base/canonical tags are ignored.

SQLite schema v3 adds the default and a separate table for one successful
result per article. The cache survives restarts until the feed is deleted;
there is no automatic refresh or polling of full articles. Extraction does not
change feed content, article flags, or the sync cursor. Existing change-log
rows remain unchanged; older feed records without the flag mean `false`.

## Reader media

The web client loads images for the displayed body variant on explicit article
opens, not for implicit cached previews or list cards. The server uses the stored
article ID, never a client-supplied URL, and reuses cached extraction markup for
the full article. Up to three distinct image candidates are fetched (including
failures), two article requests are allowed in flight, and the same article has a
2-second minimum interval between starts. The operation has a 5-second budget;
each image has up to 2.2 seconds and 512 KiB input. Accept only declared and
matching PNG/JPEG; cap dimensions at 4096 and area at 4 Mi pixels before decode.
Re-encode fresh pixels (up to a 768px edge, 192 KiB per output, 384 KiB total).
Return partial results when possible; do not store rasters on disk or in the persistent
browser cache. Media output neither modifies article metadata nor advances sync.

Article media includes inline HTML `img src`, RSS and Atom enclosures, and Media
RSS `content` (direct or inside `group`). Inline images use the article URL or,
for new linkless items, the final feed URL; extracted images use the final page
URL. The first supported enclosure is added if not already inline. Audio/video
attachments keep an external fallback link. No SVG, GIF, `srcset` or publisher
subdocuments are proxied as article media. The v5 migration follows the v4 credential schema and keeps existing
credentials, rows, and cached prose. It clears HTTP validators once so that the
next scheduled poll can parse icon declarations even if the feed hasn't changed.
Old entries are not backfilled with enclosure metadata, and old extracted prose
has no image references.

RSS channel images and Atom logo/icon declarations are preferred. If absent,
Dripfeed uses the website origin from the feed link or the origin the feed came
from. A visible icon request can fetch up to 64 KiB of homepage HTML and try two
distinct `rel=icon` links on the final page host, skipping unsupported declared
types, then `/favicon.ico` if not already tried. Redirects can switch between a
registrable domain and its `www` alias but cannot downgrade HTTPS. PNG, JPEG and
PNG-backed ICO entries are accepted; BMP-only ICO, SVG and other formats are not.
Only generated PNG/JPEG bytes reach the browser. All icon fetches use the checked
transport (no cookies, auth, referrer, upstream headers, or unchecked redirects).
Icon limits are 2.5 seconds total, 128 KiB per image
input, a 2048px dimension and 1 Mi pixel area, and 48px / 16 KiB output. Six
unique icon loads may run concurrently; duplicate requests share work. An
in-memory cache of up to 128 entries retains successful icons for an hour and
unavailable icons for five minutes, keyed by feed and checked against its current
revision. Mounted icons retry only `503`, at most twice. Both article and icon
requests use the existing public address checks and reject the app host on all
hops. Interactive fetches share ten connection slots held through DNS, TCP, and
TLS setup, even if the browser stops waiting; setup is deadline-scoped.

Playback requires an exact configured browser `Origin` even when Fetch Metadata
is absent (if present, it must agree). Only the attachment already stored for
that article can be fetched, and it is rechecked before returning bytes. Every
hop is checked anonymous HTTPS, with no feed credentials, cookies, browser
headers, range requests, or upstream headers relayed. Expect one complete
MP3 (MPEG Layer III) or non-fragmented MP4 with a supported container brand,
exact declared MIME, matching basic signatures and at most 16 MiB. The
publisher work gets up to 6 seconds, under the 8-second API request deadline.
There are two concurrent loads (one per article), no queue, and a global start
budget of two with one replenished every five seconds. The reader uses a
memory-only Blob in native controls and seeks locally; there is no partial or
streamed playback. Signature checks do not guarantee browser codec support or
safe decoding. The manual link remains available for excluded attachments.

Before deployment, verify egress controls that prevent the service from reaching internal, platform, and operator-only destinations over either address family, including any such addresses outside private IP ranges. Monitor the DB and set a filesystem storage budget with headroom for SQLite transactions; both article history and the change log grow over time.

Not included: graph, imports/migrations from legacy services, auto-discovery, manual refresh, large or streamed media playback, content refresh for known entries, retention, or multi-user support.
