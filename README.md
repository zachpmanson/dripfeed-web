# Dripfeed Web — native preview

A Vite/React RSS reader for the [native Go + SQLite API](backend/README.md). It
uses only the same-origin `/api/v1` API. Keep this preview on its own origin and
point it at a separate SQLite file. **There is no live Nextcloud integration or
migration of logins, articles, ratings, or read/star state.** To bring over
subscriptions and folders, export an OPML file from your old reader.

## Import and export OPML

In **Settings**, choose a local **OPML file** and select **Import OPML**. It
merges subscriptions and folders; it does not replace your catalog. Existing
feeds and the first occurrence of each normalized URL win without being moved
or renamed. The result reports additions and skips. **Export OPML** downloads
native subscriptions and folders, including empty folders.

Dripfeed folders are flat. Each named OPML folder becomes a top-level folder
and feeds go in their nearest supported named folder, or at the root if there
is none. Identical folder names (case-sensitive, after trimming) merge, even
across different OPML branches. An existing exact name is reused; if several
exist, the oldest is used. Feed `title` takes precedence over `text` when
nonblank. No article or authentication fields are copied.

Only UTF-8 files up to 1 MiB are supported. Malformed files, XML directives
(including DOCTYPE), external includes/links, and explicit URL usernames or
passwords are rejected. Invalid feed addresses and unsupported outlines are
skipped. An import that would exceed the 128-feed or 128-folder catalog limit
adds nothing. Nothing is fetched during import; subscribed URLs are queued
for the normal poller. **Remove secret tokens from URL paths and queries
before importing:** they are part of the URL and can appear in exports, the
native API, and its change log. Import is unavailable in offline/read-only mode.

## Local startup

Run from the worktree in two terminals:

```sh
nix develop
cd backend
GOMAXPROCS=2 GOFLAGS=-p=2 go run . -listen 127.0.0.1:8787 \
  -db /path/to/private/native-preview.sqlite -origin http://127.0.0.1:5173
```

```sh
nix develop
pnpm install --frozen-lockfile --child-concurrency=2
pnpm dev --port 5173
```

Open `http://127.0.0.1:5173` (not `localhost`: the API checks the exact `Origin`
on browser writes). The Vite proxy targets only the local Go API; neither
listener provides local authentication. Do not reuse a live database or make
either local listener public.

On a future deployment, Caddy must protect the whole `/api` path family with
browser HTTP Basic Auth on the same HTTPS origin, strip `Authorization` before
proxying, and preserve `Origin`. See the backend routing contract. The app does
not collect or store a password. If a fetch receives 401, use **Sign in** to
open the protected API URL as a browser navigation, then reload the reader.
There is no app-level sign-out; browser-managed Basic Auth is outside the app.

Roll out the API and web bundle as a pair on the preview origin. Close any open
preview tabs, back up the stopped API's SQLite file, then start the new API so it
can backfill unread totals before serving the new bundle. Reopen with the new
bundle; clear only the preview's `dripfeed-native-v1` IndexedDB if an old bundle
may already have skipped a bulk-read change. The new bundle requires the API's
unread totals. Older bundles do not replay bulk reads and are not supported.

## Reader behavior and limits

- Use the list or newspaper, newest or rarity sort, feed/folder views and the
  dedicated unread and starred views. Rarity is based on up to 20 dated cached
  items per feed, so it may refine as more history is loaded.
- Bootstrap loads at most ten recent metadata rows per subscription. **Load more**
  requests one bounded page from the current scope (including older unread and
  starred articles). Sidebar counts include unread articles in all stored history,
  whether cached or not, as of the last caught-up sync.
  Article bodies are fetched on open, trimmed to bounded sanitized prose, and
  rendered in the isolated reader frame. The detail cache keeps up to 24 bodies;
  an evicted body is fetched again when opened. Newspaper cards show headlines
  when the body is not cached. Close any tabs running the earlier preview before
  upgrading its local cache; older cached bodies may need to be fetched again.
- Select **Full article** in the reader to try extracting prose from the
  publisher’s page. Right-click a feed (or focus it and press Shift+F10), then
  choose **Feed settings** to try automatically on explicit opens. Unavailable
  pages leave the **Feed excerpt** intact. Success is cached server-side
  separately from feed content; the extraction is not part of polling or
  newspaper previews.
- **Set Bookmark** saves your current scroll percentage online. **Return to Bookmark**
  jumps to that position, including one synced from Android. Feed excerpt and Full
  article (Android Reader Mode) have separate Bookmarks. Scrolling alone never
  saves a position. Neither button changes read or star state. Offline, you can
  still return to a cached feed Bookmark.
- When you open an article online, Dripfeed automatically loads supported PNG/JPEG
  images from the current excerpt or full article within its proxy limits. The
  browser does not request publisher images. Unsupported images keep their alt text.
  For an HTTPS feed attachment, choose **Load player** in the online reader to
  try a complete MP3 or MP4 (up to 16 MiB, fetched anonymously by Dripfeed).
  Use **Open audio/video attachment** to visit it separately if playback is
  unavailable. Nothing plays automatically; the player is discarded when you
  leave the reader. The list never requests article images.
- **Show newspaper thumbnails (online)** is off by default. It is available in
  the loopback preview and HTTPS deployments that opt in with `-hosted-thumbnails`.
  It uses feed-declared PNG/JPEG image enclosures or Media RSS image content,
  falling back to `media:thumbnail`, not inline pictures or publisher pages.
  Web previews retain up to 1,024 pixels on the longest side when available.
  Only larger newspaper cards near the viewport can request
  an image; the browser requests Dripfeed, never the publisher, but Dripfeed may
  make an anonymous publisher request. The reader, Offline mode, and a hidden
  newspaper pane do not load thumbnails. Missing, failed, or unsupported
  images leave the headline and excerpt intact. Each view tries at most 64
  article IDs once, two at a time, and keeps only those results in memory until
  navigation to another scope/layout. In-flight work is canceled on leaving the
  pane or card's near-viewport area. Older cached rows may lack the availability
  flag until replaced by bootstrap or a new article upsert.
- **Show feed icons** in Settings controls the sidebar, list and newspaper.
  When enabled, Dripfeed uses feed-declared images first and falls back to a
  favicon discovered on the feed’s website. All requests go through Dripfeed;
  missing and unsupported icons use the RSS glyph.
- Read/unread and star/unstar update this tab immediately. If a write fails,
  only that change is rolled back. If the write succeeds but sync is interrupted,
  the tab keeps showing the change until it can catch up. Sidebar unread totals
  wait for a complete server sync; only server changes update persisted flags.
  **Mark all as read** still waits for sync and marks a feed's entire stored
  history read without fetching older entries or changing stars. Manual Refresh
  and background sync check for remote updates, but do not force a feed poll.
- If the app shell loads but the initial API request cannot reach the server, a
  previously populated browser profile can read cached metadata and bodies in
  **Offline · Read-only** mode. Uncached bodies and history need a connection.
  If a new tab opens offline after an interrupted sync, the cached unread totals
  are from the last completed sync and may lag article flags. Refresh or reconnect
  to resume writes after a successful sync. Explicit denial,
  cache restore and incompatible API responses do not unlock the cache. Use a
  trusted browser profile: its IndexedDB already holds this data. This does not
  bypass Caddy for API requests or make the shell load offline.
- Add/rename/move/delete subscriptions, and create/rename/delete empty folders.
  Feed polling is asynchronous. A failed poll is shown in the feed row tooltip.
  Password-protected HTTPS feeds can supply a write-only Basic Auth pair in Add
  Feed when the server has a [feed key](backend/README.md#password-protected-rss).
  Manual feed polling and folder-wide or global mark-all-read are not available
  in this preview.
- IndexedDB `dripfeed-native-v1` and native URL item/scope IDs are separate from
  the old reader. A cursor-ahead 409 still atomically reboots the native cache
  when the mismatch is detectable. **Close all preview tabs before switching,
  restoring, or resetting the server database.** A database change while any
  preview tab remains open is unsupported. Clear only `dripfeed-native-v1` for
  the preview origin before using the replacement database, and do not reuse
  old native article links. Overlapping sequence numbers cannot identify a
  replacement database. Before production, a server generation precondition
  is desirable to fence stale requests, especially writes.

## Checks

```sh
nix develop --command bash -c 'export RAYON_NUM_THREADS=2 GOMAXPROCS=2
  pnpm test --maxWorkers=2 && pnpm typecheck && pnpm lint && pnpm format:check && pnpm build'
```

See [browser tests](tests/README.md) for the local Go + Chromium smoke and
separate component/browser checks. Nothing in this preview changes deployment
infrastructure.
