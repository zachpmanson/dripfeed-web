package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	testOrigin = "https://reader.example.org"
	rssURL     = "https://news.example.org/rss"
	atomURL    = "https://news.example.org/atom"
	rssFixture = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>News</title><link>https://news.example.org</link><description>Demo</description>
<item><title>Newest</title><guid isPermaLink="false">new</guid><link>https://news.example.org/new</link><description><![CDATA[<script>alert('untrusted')</script>]]></description></item>
<item><title>Older</title><guid isPermaLink="false">old</guid><link>https://news.example.org/old</link><pubDate>Mon, 01 Jun 2026 12:00:00 GMT</pubDate></item>
</channel></rss>`
	atomFixture = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom news</title><id>urn:feed:test</id>
<entry><title>Atom article</title><id>new</id><link href="/relative"/><updated>2026-06-01T12:00:00Z</updated></entry></feed>`
)

func dbForTest(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func apiForTest(t *testing.T, db *sql.DB) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(newAPI(db, testOrigin, nil))
	t.Cleanup(s.Close)
	return s
}

func call[T any](t *testing.T, s *httptest.Server, method, path, body string, status int) (result T) {
	t.Helper()
	r, err := http.NewRequest(method, s.URL+"/api/v1"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", testOrigin)
	}
	resp, err := s.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != status {
		t.Fatalf("%s %s: wanted %d, got %d %s (read error %v)", method, path, status, resp.StatusCode, data, err)
	}
	if len(data) > 0 {
		if resp.Header.Get("Content-Type") != "application/json; charset=utf-8" || resp.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("unexpected response headers: %v", resp.Header)
		}
		if err := json.Unmarshal(data, &result); err != nil {
			t.Fatal(err)
		}
	}
	return result
}

func TestPersistentReaderAndSync(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "reader?# test.sqlite")
	db := dbForTest(t, path)
	s := apiForTest(t, db)
	f := call[folder](t, s, "POST", "/folders", `{"name":"Reading"}`, 201)
	folderPath := fmt.Sprintf("/folders/%d", f.ID)
	if renamed := call[folder](t, s, "PATCH", folderPath, `{"name":"Daily"}`, 200); renamed.ID != f.ID || renamed.Name != "Daily" {
		t.Fatalf("rename: %+v", renamed)
	}
	feed1 := call[feed](t, s, "POST", "/feeds", fmt.Sprintf(`{"url":%q,"folder_id":%d}`, rssURL, f.ID), 201)
	feed2 := call[feed](t, s, "POST", "/feeds", fmt.Sprintf(`{"url":%q}`, atomURL), 201)
	call[any](t, s, "POST", "/feeds", fmt.Sprintf(`{"url":%q}`, rssURL), 409)
	call[any](t, s, "DELETE", folderPath, "", 409)

	now := time.Unix(1_800_000_000, 0)
	var polls int
	fetch := func(_ context.Context, raw string, v validators) (fetched, error) {
		polls++
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		switch raw {
		case rssURL:
			if (polls == 1 && v.ETag != "") || (polls > 1 && v.ETag != `"v1"`) {
				t.Fatalf("unexpected validator on poll %d: %+v", polls, v)
			}
			return fetched{Body: []byte(rssFixture), URL: u, Validators: validators{ETag: `"v1"`}}, nil
		case atomURL:
			return fetched{Body: []byte(atomFixture), URL: u}, nil
		default:
			t.Fatalf("unscripted fetch: %s", raw)
			return fetched{}, nil
		}
	}
	p := poller{db: db, fetch: fetch, now: func() time.Time { return now }}
	if err := p.once(ctx); err != nil {
		t.Fatal(err)
	}
	snap := call[snapshot](t, s, "GET", "/bootstrap?recent=1", "", 200)
	if snap.Cursor == 0 || len(snap.Folders) != 1 || len(snap.Feeds) != 2 || len(snap.Articles) != 2 ||
		snap.Articles[0].Title != "Newest" || snap.Articles[1].URL != "https://news.example.org/relative" || snap.Feeds[0].SourceTitle != "News" ||
		snap.UnreadCounts[feed1.ID] != 2 || snap.UnreadCounts[feed2.ID] != 1 {
		t.Fatalf("bootstrap: %+v", snap)
	}
	initial := call[changePage](t, s, "GET", fmt.Sprintf("/changes?after=%d", snap.Cursor), "", 200)
	if len(initial.Changes) != 0 || initial.Cursor != snap.Cursor || initial.HasMore ||
		initial.UnreadCounts[feed1.ID] != 2 || initial.UnreadCounts[feed2.ID] != 1 {
		t.Fatalf("snapshot cursor not current: %+v", initial)
	}
	call[any](t, s, "GET", fmt.Sprintf("/changes?after=%d", snap.Cursor+1), "", 409)
	ap := fmt.Sprintf("/articles/%d", snap.Articles[0].ID)
	detail := call[articleDetail](t, s, "GET", ap, "", 200)
	if !strings.Contains(detail.Content, "<script>") || detail.Read || detail.Starred {
		t.Fatalf("unexpected article detail: %+v", detail)
	}
	call[article](t, s, "PATCH", ap, `{"read":true,"starred":true}`, 200)
	call[article](t, s, "PATCH", ap, `{"read":false}`, 200)

	// Reopen the DB, re-poll the same RSS/Atom upserts, and confirm persisted
	// article identities, read/star state, and sync cursor.
	s.Close()
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = dbForTest(t, path)
	s = apiForTest(t, db)
	p.db = db
	now = now.Add(pollInterval)
	if err := p.once(ctx); err != nil || polls != 4 {
		t.Fatalf("second poll: polls=%d, err=%v", polls, err)
	}
	query := fmt.Sprintf("/articles?limit=1&folder_id=%d&feed_id=%d", f.ID, feed1.ID)
	h1 := call[articlePage](t, s, "GET", query, "", 200)
	if len(h1.Articles) != 1 || h1.NextBefore == nil || h1.Articles[0].ID != detail.ID || h1.Articles[0].Read || !h1.Articles[0].Starred {
		t.Fatalf("first history page: %+v", h1)
	}
	h2 := call[articlePage](t, s, "GET", fmt.Sprintf("%s&before=%d", query, *h1.NextBefore), "", 200)
	if len(h2.Articles) != 1 || h2.NextBefore != nil || h2.Articles[0].Title != "Older" || h2.Articles[0].Published == nil {
		t.Fatalf("second history page: %+v", h2)
	}
	repolled := call[snapshot](t, s, "GET", "/bootstrap?recent=0", "", 200)
	if repolled.UnreadCounts[feed1.ID] != 2 || repolled.UnreadCounts[feed2.ID] != 1 {
		t.Fatalf("duplicate poll items must not change totals: %+v", repolled)
	}
	filtered := call[articlePage](t, s, "GET", "/articles?read=false&starred=true", "", 200)
	if len(filtered.Articles) != 1 || filtered.Articles[0].ID != detail.ID {
		t.Fatalf("read/star filters: %+v", filtered)
	}
	root := call[articlePage](t, s, "GET", "/articles?folder_id=root", "", 200)
	if len(root.Articles) != 1 || root.Articles[0].FeedID != feed2.ID {
		t.Fatalf("root filter: %+v", root)
	}
	feedPath := fmt.Sprintf("/feeds/%d", feed1.ID)
	moved := call[feed](t, s, "PATCH", feedPath, `{"folder_id":null,"title":"Renamed"}`, 200)
	if moved.FolderID != nil || moved.Title != "Renamed" || moved.LastSuccess == nil || *moved.LastSuccess != now.Unix() {
		t.Fatalf("move: %+v", moved)
	}
	call[any](t, s, "DELETE", folderPath, "", 204)
	call[any](t, s, "DELETE", feedPath, "", 204)
	call[any](t, s, "GET", ap, "", 404)
	if remaining := call[articlePage](t, s, "GET", "/articles", "", 200); len(remaining.Articles) != 1 || remaining.Articles[0].FeedID != feed2.ID {
		t.Fatalf("feed delete did not cascade: %+v", remaining)
	}

	var got []change
	cursor := snap.Cursor
	for range 10 {
		page := call[changePage](t, s, "GET", fmt.Sprintf("/changes?after=%d&limit=2", cursor), "", 200)
		if len(page.Changes) > 2 || (page.HasMore && page.UnreadCounts != nil) {
			t.Fatalf("unbounded changes: %+v", page)
		}
		for _, c := range page.Changes {
			if c.Seq <= cursor || (c.Op == "delete") != (c.Record == nil) {
				t.Fatalf("invalid change: %+v (after %d)", c, cursor)
			}
			cursor = c.Seq
			got = append(got, c)
		}
		if page.Cursor != cursor {
			t.Fatalf("invalid page cursor: %+v", page)
		}
		if !page.HasMore {
			if len(page.UnreadCounts) != 1 || page.UnreadCounts[feed2.ID] != 1 {
				t.Fatalf("feed cascade must not change surviving totals: %+v", page)
			}
			break
		}
	}
	if len(got) != 7 || got[0].Kind != "article" || got[1].Kind != "article" ||
		got[5].Kind != "folder" || got[5].Op != "delete" || got[5].ID != f.ID ||
		got[6].Kind != "feed" || got[6].Op != "delete" || got[6].ID != feed1.ID {
		t.Fatalf("changes after bootstrap: %+v", got)
	}
	final := call[snapshot](t, s, "GET", "/bootstrap?recent=0", "", 200)
	if final.Cursor != cursor || len(final.Articles) != 0 || len(final.Folders) != 0 || len(final.Feeds) != 1 ||
		len(final.UnreadCounts) != 1 || final.UnreadCounts[feed2.ID] != 1 {
		t.Fatalf("final snapshot: %+v", final)
	}
}

func TestMarkFeedReadAndUnreadSync(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	s := apiForTest(t, db)
	f := call[feed](t, s, "POST", "/feeds", fmt.Sprintf(`{"url":%q}`, rssURL), 201)
	other := call[feed](t, s, "POST", "/feeds", fmt.Sprintf(`{"url":%q}`, atomURL), 201)
	empty := call[feed](t, s, "POST", "/feeds", `{"url":"https://empty.example.org/rss"}`, 201)
	// More unread articles than one Web history page. Article 1 is an off-page
	// star; article 56 is already read; article 57 belongs to another feed.
	if _, err := db.Exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<57)
INSERT INTO articles(feed_id,item_key,title,url,content,is_read,starred)
SELECT CASE WHEN i=57 THEN ? ELSE ? END, i, 'Entry '||i, '', 'fixture', i=56, i=1 FROM n`, other.ID, f.ID); err != nil {
		t.Fatal(err)
	}
	snap := call[snapshot](t, s, "GET", "/bootstrap?recent=1", "", 200)
	if len(snap.Articles) != 2 || snap.UnreadCounts[f.ID] != 55 || snap.UnreadCounts[other.ID] != 1 {
		t.Fatalf("bounded snapshot and totals: %+v", snap)
	}
	path := fmt.Sprintf("/feeds/%d/read", f.ID)
	const body = `{"read":true}`
	for _, headers := range []map[string]string{
		{"Origin": "https://other.example.org"},
		{"Origin": testOrigin, "Sec-Fetch-Site": "cross-site"},
	} {
		r := httptest.NewRequest("POST", "/api/v1"+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		newAPI(db, testOrigin, nil).ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("untrusted request: %d %s", w.Code, w.Body)
		}
	}
	call[any](t, s, "POST", path, `{"read":false}`, 400)
	call[any](t, s, "POST", "/feeds/099/read", body, 400)
	call[any](t, s, "POST", "/feeds/99/read", body, 404)
	if _, err := db.Exec(`CREATE TRIGGER break_bulk_log BEFORE INSERT ON changes WHEN NEW.kind='feed_read'
BEGIN SELECT RAISE(ABORT, 'broken log'); END`); err != nil {
		t.Fatal(err)
	}
	call[any](t, s, "POST", path, body, 500)
	from := func(cursor int64) string { return fmt.Sprintf("/changes?after=%d&limit=50", cursor) }
	page := call[changePage](t, s, "GET", from(snap.Cursor), "", 200)
	if len(page.Changes) != 0 || page.UnreadCounts[f.ID] != 55 || page.Cursor != snap.Cursor {
		t.Fatalf("failed writes must leave state and cursor unchanged: %+v", page)
	}
	if a := call[articleDetail](t, s, "GET", "/articles/1", "", 200); a.Read {
		t.Fatalf("failed batch left an article marked read: %+v", a)
	}
	if _, err := db.Exec(`DROP TRIGGER break_bulk_log`); err != nil {
		t.Fatal(err)
	}
	call[any](t, s, "POST", path, body, 204)
	call[any](t, s, "POST", path, body, 204)                                    // already read: no additional changes
	call[any](t, s, "POST", fmt.Sprintf("/feeds/%d/read", empty.ID), body, 204) // no articles
	page = call[changePage](t, s, "GET", from(snap.Cursor), "", 200)
	if page.HasMore || len(page.Changes) != 1 || page.Cursor != snap.Cursor+1 ||
		len(page.UnreadCounts) != 1 || page.UnreadCounts[other.ID] != 1 {
		t.Fatalf("expected exactly one change and replacement totals: %+v", page)
	}
	c := page.Changes[0]
	var batch feedRead
	if err := json.Unmarshal(c.Record, &batch); err != nil || c.Seq != page.Cursor || c.Kind != "feed_read" || c.Op != "upsert" ||
		c.ID != f.ID || batch.ID != f.ID || batch.MaxArticleID != 56 || len(c.Record) != len(fmt.Sprintf(`{"id":%d,"max_article_id":56}`, f.ID)) {
		t.Fatalf("expected a compact event bounded by the newest feed article, even if it was already read: %+v, decoded %+v, err %v", c, batch, err)
	}
	if idle := call[changePage](t, s, "GET", from(page.Cursor), "", 200); idle.Cursor != page.Cursor ||
		len(idle.Changes) != 0 || len(idle.UnreadCounts) != 1 || idle.UnreadCounts[other.ID] != 1 {
		t.Fatalf("expected no advance and exact idle totals after no-op batches: %+v", idle)
	}
	if got := call[articleDetail](t, s, "GET", "/articles/1", "", 200); !got.Read || !got.Starred || got.Content != "fixture" {
		t.Fatalf("old detail must be read but otherwise intact: %+v", got)
	}
	if unread := call[articlePage](t, s, "GET", fmt.Sprintf("/articles?read=false&feed_id=%d", f.ID), "", 200); len(unread.Articles) != 0 {
		t.Fatalf("unread history after bulk read: %+v", unread)
	}
	// Later PATCHes change only the requested flag and totals follow read, not star.
	call[article](t, s, "PATCH", "/articles/1", `{"read":false}`, 200)
	if a := call[article](t, s, "PATCH", "/articles/1", `{"starred":false}`, 200); a.Read || a.Starred {
		t.Fatalf("subsequent PATCH: %+v", a)
	}
	got := call[changePage](t, s, "GET", from(page.Cursor), "", 200)
	if got.UnreadCounts[f.ID] != 1 || got.UnreadCounts[other.ID] != 1 || len(got.Changes) != 2 {
		t.Fatalf("totals after later read/star writes: %+v", got)
	}
	for i, c := range got.Changes {
		var a article
		if err := json.Unmarshal(c.Record, &a); err != nil || c.Kind != "article" || c.Op != "upsert" ||
			c.Seq != page.Cursor+int64(i)+1 || a.ID != 1 || a.Read || a.Starred != (i == 0) {
			t.Fatalf("expected ordinary ordered article change after batch: %+v, decoded %+v, err %v", c, a, err)
		}
	}
}

func TestPollFailureBackoffAndRecovery(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	s := apiForTest(t, db)
	f := call[feed](t, s, "POST", "/feeds", fmt.Sprintf(`{"url":%q}`, rssURL), 201)
	var calls int
	now := time.Unix(1_800_000_000, 0)
	p := poller{db: db, now: func() time.Time { return now }, fetch: func(_ context.Context, _ string, v validators) (fetched, error) {
		calls++
		switch calls {
		case 1:
			return fetched{}, errors.New("test network failure")
		case 2:
			return fetched{Body: []byte("<malformed"), Validators: validators{ETag: "do-not-store"}}, nil
		case 3:
			if v.ETag != "" {
				t.Fatalf("invalid response validator persisted: %+v", v)
			}
			return fetched{Body: []byte(rssFixture), Validators: validators{ETag: `"test"`}}, nil
		default:
			if v.ETag != `"test"` {
				t.Fatalf("missing validator: %+v", v)
			}
			return fetched{NotModified: true, Validators: v}, nil
		}
	}}
	for i, delay := range []time.Duration{0, time.Minute - time.Second, time.Second, time.Minute, time.Minute, pollInterval} {
		now = now.Add(delay)
		if err := p.once(ctx); err != nil {
			t.Fatal(err)
		}
		if calls != []int{1, 1, 2, 2, 3, 4}[i] {
			t.Fatalf("retry step %d: got %d fetches", i, calls)
		}
		feeds := call[[]feed](t, s, "GET", "/feeds", "", 200)
		if len(feeds) != 1 || feeds[0].ID != f.ID || feeds[0].LastChecked == nil || (feeds[0].PollError != "") != (i < 4) || (feeds[0].LastSuccess == nil) != (i < 4) {
			t.Fatalf("retry step %d: unexpected feeds %+v", i, feeds)
		}
	}
	items := call[articlePage](t, s, "GET", "/articles", "", 200)
	if len(items.Articles) != 2 {
		t.Fatalf("expected exactly two articles after recovery/304, got %+v", items)
	}
}

func TestBrowserAndJSONGuards(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	s := apiForTest(t, db)
	const good = `{"name":"test"}`
	for _, tc := range []struct {
		name, method, contentType, body, site string
		origins                               []string
		status                                int
	}{
		{name: "foreign origin", method: "POST", contentType: "application/json", body: good, origins: []string{"https://reader.example.org.bad.org"}, status: 403},
		{name: "wrong port", method: "POST", contentType: "application/json", body: good, origins: []string{testOrigin + ":8080"}, status: 403},
		{name: "null origin", method: "POST", contentType: "application/json", body: good, origins: []string{"null"}, status: 403},
		{name: "duplicate origin", method: "POST", contentType: "application/json", body: good, origins: []string{testOrigin, testOrigin}, status: 403},
		{name: "fetch metadata", method: "POST", contentType: "application/json", body: good, site: "same-site", status: 403},
		{name: "preflight", method: "OPTIONS", origins: []string{"https://other.example.org"}, status: 403},
		{name: "form", method: "POST", contentType: "text/plain", body: good, status: 400},
		{name: "trailing data", method: "POST", contentType: "application/json", body: good + ` {}`, status: 400},
		{name: "duplicate key", method: "POST", contentType: "application/json", body: `{"name":"a","name":"b"}`, status: 400},
		{name: "unknown key", method: "POST", contentType: "application/json", body: `{"NAME":"a"}`, status: 400},
		{name: "null field", method: "POST", contentType: "application/json", body: `{"name":null}`, status: 400},
		{name: "too large", method: "POST", contentType: "application/json", body: good + strings.Repeat(" ", 8192), status: 400},
		{name: "get no writes", method: "GET", body: good, status: 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, err := http.NewRequest(tc.method, s.URL+"/api/v1/folders", strings.NewReader(tc.body))
			if err != nil {
				t.Fatal(err)
			}
			if tc.contentType != "" {
				r.Header.Set("Content-Type", tc.contentType)
			}
			if tc.site != "" {
				r.Header.Set("Sec-Fetch-Site", tc.site)
			}
			for _, v := range tc.origins {
				r.Header.Add("Origin", v)
			}
			resp, err := s.Client().Do(r)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.status || resp.Header.Get("Access-Control-Allow-Origin") != "" {
				t.Fatalf("got %d with headers %v", resp.StatusCode, resp.Header)
			}
		})
	}
	folders := call[[]folder](t, s, "GET", "/folders", "", 200)
	if len(folders) != 0 {
		t.Fatalf("rejected requests changed state: %+v", folders)
	}
	native := httptest.NewRequest("POST", "/api/v1/folders", strings.NewReader(good))
	native.Header.Set("Content-Type", "application/json; charset=UTF-8")
	w := httptest.NewRecorder()
	newAPI(db, "", nil).ServeHTTP(w, native)
	if w.Code != 201 {
		t.Fatalf("native write: %d %s", w.Code, w.Body)
	}
}

func TestChangeFailureRollsBackWrite(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	s := apiForTest(t, db)
	if _, err := db.Exec(`CREATE TRIGGER break_log BEFORE INSERT ON changes BEGIN SELECT RAISE(ABORT, 'broken log'); END`); err != nil {
		t.Fatal(err)
	}
	call[any](t, s, "POST", "/folders", `{"name":"must roll back"}`, 500)
	if snap := call[snapshot](t, s, "GET", "/bootstrap", "", 200); len(snap.Folders) != 0 || snap.Cursor != 0 {
		t.Fatalf("non-atomic write: %+v", snap)
	}
}

func TestBootstrapCursorWithConcurrentWrite(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	s := apiForTest(t, db)
	for iteration := range 24 {
		name := fmt.Sprintf("concurrent-%d", iteration)
		written := make(chan error, 1)
		go func() {
			_, err := saveFolder(context.Background(), db, folder{Name: name})
			written <- err
		}()
		snap := call[snapshot](t, s, "GET", "/bootstrap", "", 200)
		if err := <-written; err != nil {
			t.Fatal(err)
		}
		present := false
		for _, f := range snap.Folders {
			present = present || f.Name == name
		}
		page := call[changePage](t, s, "GET", fmt.Sprintf("/changes?after=%d", snap.Cursor), "", 200)
		if present && len(page.Changes) == 0 {
			continue
		}
		var changed folder
		if present || len(page.Changes) != 1 || json.Unmarshal(page.Changes[0].Record, &changed) != nil || changed.Name != name {
			t.Fatalf("write must occur in snapshot or changes, not both: snapshotPresent=%v changes=%+v", present, page.Changes)
		}
	}
}

func TestFulltextMigrationKeepsPreviousChangeRows(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.sqlite")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	const legacy = `{"id":1,"url":"https://news.example.org/rss","title":"Original"}`
	if _, err := old.Exec(schema + `
INSERT INTO feeds(id,url,title) VALUES (1,'https://news.example.org/rss','Original');
INSERT INTO changes(kind,entity_id,op,record) VALUES ('feed',1,'upsert','` + legacy + `');`); err != nil {
		old.Close()
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	db := dbForTest(t, path)
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 5 {
		t.Fatalf("version %d: %v", version, err)
	}
	s := apiForTest(t, db)
	boot := call[snapshot](t, s, "GET", "/bootstrap", "", 200)
	if boot.Cursor != 1 || len(boot.Feeds) != 1 || boot.Feeds[0].FullTextEnabled {
		t.Fatalf("bootstrap: %+v", boot)
	}
	for _, body := range []string{`{"full_text_enabled":null}`, `{"full_text_enabled":"true"}`, `{"full_text_enabled":true,"full_text_enabled":false}`} {
		call[any](t, s, "PATCH", "/feeds/1", body, 400)
	}
	for i, body := range []string{`{"full_text_enabled":true}`, `{"title":"Renamed"}`, `{"full_text_enabled":false}`} {
		if f := call[feed](t, s, "PATCH", "/feeds/1", body, 200); f.FullTextEnabled != (i != 2) {
			t.Fatalf("feed change %d: %+v", i, f)
		}
	}
	page := call[changePage](t, s, "GET", "/changes?after=0", "", 200)
	if page.Cursor != 4 || len(page.Changes) != 4 || string(page.Changes[0].Record) != legacy ||
		!strings.Contains(string(page.Changes[1].Record), `"full_text_enabled":true`) ||
		!strings.Contains(string(page.Changes[3].Record), `"full_text_enabled":false`) {
		t.Fatalf("change rows: %+v", page)
	}
}

func TestMediaMigrationFromPublishedV4PreservesData(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v4.sqlite")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	_, key := testKey(t)
	credentials := feedCredentials{testFeedUser, testFeedPass}
	const privateURL = "https://private.example.org/rss"
	_, err = old.Exec(schema+unreadTotalsMigration+fulltextMigration+feedAuthMigration+`
INSERT INTO feeds(id,url,full_text_enabled,etag,last_modified,next_poll) VALUES
 (1,'`+rssURL+`',1,'old-tag','old-date',0),
 (3,'`+privateURL+`',0,'private-tag','private-date',4102444800);
INSERT INTO feed_credentials(feed_id,sealed) VALUES (3,?);
INSERT INTO articles(id,feed_id,item_key,title,url,content,is_read,starred) VALUES
 (1,1,'first','Existing','https://news.example.org/story','<img src="old.png">',1,1),
 (2,1,'second','Unread','','',0,0);
INSERT INTO article_fulltext(article_id,html,base_url)
VALUES(1,'<p>Existing alternate prose.</p>','https://news.example.org/story');
INSERT INTO changes(seq,kind,entity_id,op) VALUES (12,'feed',2,'delete');`, credentials.seal(key, 3, privateURL))
	if err != nil {
		t.Fatal(err)
	}
	var version int
	if err := old.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 4 {
		t.Fatalf("expected v4 fixture, got %d: %v", version, err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	db := dbForTest(t, path)
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 5 {
		t.Fatalf("expected v5 upgrade, got %d: %v", version, err)
	}
	var sealed []byte
	var protected validators
	if err := db.QueryRow(`SELECT c.sealed,f.etag,f.last_modified FROM feeds f
JOIN feed_credentials c ON c.feed_id=f.id WHERE f.id=3`).
		Scan(&sealed, &protected.ETag, &protected.LastModified); err != nil {
		t.Fatal(err)
	}
	if got, err := openFeedCredentials(key, 3, privateURL, sealed); err != nil || got != credentials {
		t.Fatal("upgrade did not preserve existing credentials")
	}
	if protected != (validators{}) {
		t.Fatalf("upgrade kept protected feed validators: %+v", protected)
	}
	s := apiForTest(t, db)
	boot := call[snapshot](t, s, "GET", "/bootstrap", "", 200)
	if len(boot.Feeds) != 2 || !boot.Feeds[0].FullTextEnabled || boot.Feeds[0].IconRevision != 0 ||
		boot.Cursor != 12 || len(boot.UnreadCounts) != 1 || boot.UnreadCounts[1] != 1 {
		t.Fatalf("upgrade changed snapshot: %+v", boot)
	}
	got := call[articleDetail](t, s, "GET", "/articles/1", "", 200)
	if !got.Starred || !got.Read || !strings.Contains(got.Content, "old.png") || got.Attachment != "" {
		t.Fatalf("upgrade changed detail: %+v", got)
	}
	full := call[fulltext](t, s, "POST", "/articles/1/fulltext", `{}`, 200)
	if full.HTML != "<p>Existing alternate prose.</p>" {
		t.Fatalf("upgrade changed cached fulltext: %+v", full)
	}
	fresh := validators{ETag: "new-tag", LastModified: "new-date"}
	p := poller{db: db, now: time.Now, fetch: func(_ context.Context, raw string, prior validators) (fetched, error) {
		if raw != rssURL {
			t.Fatalf("expected public feed, got %q", raw)
		}
		if prior != (validators{}) {
			t.Fatalf("first poll after migration still conditional: %+v", prior)
		}
		base, err := feedURL(raw)
		if err != nil {
			t.Fatal(err)
		}
		return fetched{Body: []byte(`<rss version="2.0"><channel><title>Unchanged feed</title>
<image><url>icon.png</url></image></channel></rss>`), URL: base, Validators: fresh}, nil
	}}
	if err := p.once(context.Background()); err != nil {
		t.Fatal(err)
	}
	reopened := dbForTest(t, path)
	var icon string
	var revision int64
	var gotValidators validators
	if err := reopened.QueryRow(`SELECT icon_url,icon_revision,etag,last_modified FROM feeds WHERE id=1`).
		Scan(&icon, &revision, &gotValidators.ETag, &gotValidators.LastModified); err != nil ||
		icon != "https://news.example.org/icon.png" || revision != 1 || gotValidators != fresh {
		t.Fatalf("reparse or reopen lost media/validators: %q rev %d %+v: %v", icon, revision, gotValidators, err)
	}
}
