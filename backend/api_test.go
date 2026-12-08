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
	s := httptest.NewServer(newAPI(db, testOrigin))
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
		snap.Articles[0].Title != "Newest" || snap.Articles[1].URL != "https://news.example.org/relative" || snap.Feeds[0].SourceTitle != "News" {
		t.Fatalf("bootstrap: %+v", snap)
	}
	initial := call[changePage](t, s, "GET", fmt.Sprintf("/changes?after=%d", snap.Cursor), "", 200)
	if len(initial.Changes) != 0 || initial.Cursor != snap.Cursor || initial.HasMore {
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
		if len(page.Changes) > 2 {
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
			break
		}
	}
	if len(got) != 7 || got[0].Kind != "article" || got[1].Kind != "article" ||
		got[5].Kind != "folder" || got[5].Op != "delete" || got[5].ID != f.ID ||
		got[6].Kind != "feed" || got[6].Op != "delete" || got[6].ID != feed1.ID {
		t.Fatalf("changes after bootstrap: %+v", got)
	}
	final := call[snapshot](t, s, "GET", "/bootstrap?recent=0", "", 200)
	if final.Cursor != cursor || len(final.Articles) != 0 || len(final.Folders) != 0 || len(final.Feeds) != 1 {
		t.Fatalf("final snapshot: %+v", final)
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
	newAPI(db, "").ServeHTTP(w, native)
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
