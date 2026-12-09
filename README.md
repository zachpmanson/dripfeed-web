# Dripfeed Web — native preview

A Vite/React RSS reader for the [native Go + SQLite API](backend/README.md). It
uses only the same-origin `/api/v1` API. Keep this preview on its own origin and
point it at a separate SQLite file. **There is no automatic migration** of
Nextcloud logins, subscriptions, articles, ratings, or read/star state. Use the
old reader to export subscriptions for reference and add the desired feeds here.
The preview can export native subscriptions and folders as OPML; it cannot import OPML.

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
  when the body is not cached. Remote inline images/media are not fetched;
  safe outbound links are available. Close any tabs running the earlier preview
  before upgrading its local cache; older cached bodies will be fetched again.
- Select **Full article** in the reader to try extracting prose from the
  publisher’s page. Right-click a feed (or focus it and press Shift+F10), then
  choose **Feed settings** to try automatically on explicit opens. Unavailable
  pages leave the **Feed excerpt** intact. Success is cached server-side
  separately from feed content; the extraction is not part of polling or
  newspaper previews.
- Read/unread and star/unstar are explicit server writes. The mirror is updated
  from the change log after confirmation. **Mark all as read** in a feed's menu
  marks its entire stored history read without fetching older entries or changing
  stars. Manual Refresh and background sync check for remote updates. Refresh does not force a feed poll. A new tab needs
  a successful API check before showing cached data.
- Add/rename/move/delete subscriptions, and create/rename/delete empty folders.
  Feed polling is asynchronous. A failed poll is shown in the feed row tooltip.
  Password-protected HTTPS feeds can supply a write-only Basic Auth pair in Add
  Feed when the server has a [feed key](backend/README.md#password-protected-rss).
  Server favicons, manual feed polling, and folder-wide or global mark-all-read
  are not available in this preview.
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
