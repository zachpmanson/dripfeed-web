package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
)

func assertArticleBookmarks(t *testing.T, record json.RawMessage, bookmark, readerBookmark string) {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(record, &fields); err != nil {
		t.Fatal(err)
	}
	// An empty expectation means the key must be omitted, not null or zero.
	if string(fields["bookmark"]) != bookmark || string(fields["reader_bookmark"]) != readerBookmark {
		t.Fatalf("wanted bookmark=%q reader_bookmark=%q, got %s", bookmark, readerBookmark, record)
	}
}

func TestArticleBookmarkSync(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url) VALUES(1,'https://news.example.org/rss');
INSERT INTO articles(id,feed_id,item_key,title,url,content) VALUES(1,1,'entry','Story','','<p>Body</p>');`); err != nil {
		t.Fatal(err)
	}
	s := apiForTest(t, db)
	const path = "/articles/1"
	assertArticleBookmarks(t, call[json.RawMessage](t, s, "GET", path, "", 200), "", "")
	assertArticleBookmarks(t, call[json.RawMessage](t, s, "PATCH", path, `{"read":false,"starred":false}`, 200), "", "")

	writes := []struct {
		body, bookmark, readerBookmark string
		read, starred                  bool
	}{
		{`{"bookmark":0}`, "0", "", false, false},
		{`{"read":true,"starred":true,"reader_bookmark":100}`, "0", "100", true, true},
		{`{"bookmark":75,"reader_bookmark":0}`, "75", "0", true, true},
		{`{"bookmark":4}`, "4", "0", true, true},
		{`{"read":false}`, "4", "0", false, true},
	}
	for _, w := range writes {
		assertArticleBookmarks(t, call[json.RawMessage](t, s, "PATCH", path, w.body, 200), w.bookmark, w.readerBookmark)
	}
	for _, body := range []string{`{"bookmark":4,"reader_bookmark":0,"read":false,"starred":true}`, `{"reader_bookmark":0}`} {
		assertArticleBookmarks(t, call[json.RawMessage](t, s, "PATCH", path, body, 200), "4", "0")
	}

	for _, key := range []string{"bookmark", "reader_bookmark"} {
		for _, bad := range []string{`null`, `"20"`, `true`, `[]`, `{}`, `1.5`, `1e1`, `-1`, `101`, `9223372036854775808`} {
			call[any](t, s, "PATCH", path, fmt.Sprintf(`{"read":true,%q:%s}`, key, bad), 400)
		}
	}
	for _, body := range []string{`{"bookmark":23,"reader_bookmark":null}`, `{"bookmark":2,"bookmark":3}`, `{"bookmark":3,"position":4}`, `{}`} {
		call[any](t, s, "PATCH", path, body, 400)
	}
	call[any](t, s, "PATCH", "/articles/2", `{"bookmark":0}`, 404)

	if _, err := db.Exec(`CREATE TRIGGER reject_article_log BEFORE INSERT ON changes WHEN NEW.kind='article'
BEGIN SELECT RAISE(ABORT, 'broken log'); END`); err != nil {
		t.Fatal(err)
	}
	call[any](t, s, "PATCH", path, `{"bookmark":90,"reader_bookmark":91,"read":true}`, 500)

	detail := call[json.RawMessage](t, s, "GET", path, "", 200)
	assertArticleBookmarks(t, detail, "4", "0")
	var a articleDetail
	if err := json.Unmarshal(detail, &a); err != nil || a.Read || !a.Starred || a.Content != "<p>Body</p>" {
		t.Fatalf("unexpected detail: %s (%v)", detail, err)
	}
	snap := call[struct{ Articles []json.RawMessage }](t, s, "GET", "/bootstrap?recent=1", "", 200)
	if len(snap.Articles) != 1 {
		t.Fatalf("bootstrap articles: %s", snap.Articles)
	}
	assertArticleBookmarks(t, snap.Articles[0], "4", "0")

	page := call[changePage](t, s, "GET", "/changes?after=0", "", 200)
	if page.Cursor != int64(len(writes)) || page.HasMore || len(page.Changes) != len(writes) || page.UnreadCounts[1] != 1 {
		t.Fatalf("expected one event per effective PATCH and unchanged unread total: %+v", page)
	}
	for i, c := range page.Changes {
		w := writes[i]
		assertArticleBookmarks(t, c.Record, w.bookmark, w.readerBookmark)
		var row article
		if err := json.Unmarshal(c.Record, &row); err != nil || c.Kind != "article" || c.Op != "upsert" ||
			c.ID != 1 || c.Seq != int64(i+1) || row.ID != 1 || row.Read != w.read || row.Starred != w.starred {
			t.Fatalf("unexpected upsert: %+v, record %s (%v)", c, c.Record, err)
		}
	}
}

func TestBookmarkedHistoryPagination(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url) VALUES(1,'https://news.example.org/rss'),(2,'https://news.example.org/atom');
INSERT INTO articles(id,feed_id,item_key,title,url,content) VALUES
 (1,1,'a','a','',''),(2,1,'b','b','',''),(3,2,'c','c','',''),(4,1,'d','d','',''),(5,1,'e','e','','');`); err != nil {
		t.Fatal(err)
	}
	s := apiForTest(t, db)
	call[any](t, s, "PATCH", "/articles/2", `{"bookmark":0}`, 200)
	call[any](t, s, "PATCH", "/articles/3", `{"reader_bookmark":0,"read":true}`, 200)
	call[any](t, s, "PATCH", "/articles/5", `{"bookmark":100,"reader_bookmark":100}`, 200)

	type historyPage struct {
		Articles   []json.RawMessage `json:"articles"`
		NextBefore *int64            `json:"next_before"`
	}
	query := "/articles?bookmarked=true&limit=1"
	for _, want := range []struct {
		id                       int64
		bookmark, readerBookmark string
	}{
		{5, "100", "100"}, {3, "", "0"}, {2, "0", ""},
	} {
		p := call[historyPage](t, s, "GET", query, "", 200)
		var a article
		if len(p.Articles) != 1 || json.Unmarshal(p.Articles[0], &a) != nil || a.ID != want.id ||
			(want.id == 2 && p.NextBefore != nil) || (want.id != 2 && (p.NextBefore == nil || *p.NextBefore != a.ID)) {
			t.Fatalf("%s: unexpected page: %+v", query, p)
		}
		assertArticleBookmarks(t, p.Articles[0], want.bookmark, want.readerBookmark)
		if p.NextBefore != nil {
			query = fmt.Sprintf("/articles?bookmarked=true&limit=1&before=%d", *p.NextBefore)
		}
	}
	if p := call[articlePage](t, s, "GET", "/articles?bookmarked=false", "", 200); len(p.Articles) != 2 || p.NextBefore != nil ||
		p.Articles[0].ID != 4 || p.Articles[1].ID != 1 {
		t.Fatalf("expected only unbookmarked rows in descending order: %+v", p)
	}
	if p := call[articlePage](t, s, "GET", "/articles?bookmarked=true&read=true&feed_id=2", "", 200); len(p.Articles) != 1 || p.Articles[0].ID != 3 {
		t.Fatalf("bookmark filter did not compose with read and feed filters: %+v", p)
	}
	for _, query := range []string{"bookmarked", "bookmarked=TRUE", "bookmarked=1", "bookmarked=true&bookmarked=false"} {
		call[any](t, s, "GET", "/articles?"+query, "", 400)
	}
}

func TestBookmarkMigrationFromV6PreservesSync(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v6.sqlite")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	const legacy = `{"id":1,"feed_id":1,"title":"Old","url":"","published":null,"read":true,"starred":true,"excerpt":"Existing excerpt","author":"A. Writer","has_thumbnail":true}`
	_, err = old.Exec(schema+unreadTotalsMigration+fulltextMigration+feedAuthMigration+mediaMigration+articlePreviewMigration+`
INSERT INTO feeds(id,url,etag,last_modified) VALUES(1,'https://news.example.org/rss','old-tag','old-date');
INSERT INTO articles(id,feed_id,item_key,title,url,content,is_read,starred,excerpt,author,image_url) VALUES
 (1,1,'old','Old','','<p>Archived body</p>',1,1,'Existing excerpt','A. Writer','https://news.example.org/image.png'),
 (2,1,'unread','Unread','','',0,0,'','','');
INSERT INTO changes(seq,kind,entity_id,op,record) VALUES(12,'article',1,'upsert',?);`, []byte(legacy))
	if closeErr := old.Close(); err != nil || closeErr != nil {
		t.Fatalf("could not initialize v6: %v, close: %v", err, closeErr)
	}
	db := dbForTest(t, path)
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 7 {
		t.Fatalf("expected schema v7, got %d: %v", version, err)
	}
	var v validators
	if err := db.QueryRow(`SELECT etag,last_modified FROM feeds WHERE id=1`).Scan(&v.ETag, &v.LastModified); err != nil || v != (validators{ETag: "old-tag", LastModified: "old-date"}) {
		t.Fatalf("migration changed polling validators: %+v (%v)", v, err)
	}
	s := apiForTest(t, db)
	detail := call[json.RawMessage](t, s, "GET", "/articles/1", "", 200)
	assertArticleBookmarks(t, detail, "", "")
	var a articleDetail
	if err := json.Unmarshal(detail, &a); err != nil || !a.Read || !a.Starred || !a.HasThumbnail ||
		a.Excerpt != "Existing excerpt" || a.Author != "A. Writer" || a.Content != "<p>Archived body</p>" {
		t.Fatalf("migration changed archived article: %s (%v)", detail, err)
	}
	if p := call[articlePage](t, s, "GET", "/articles?bookmarked=true", "", 200); len(p.Articles) != 0 {
		t.Fatalf("migration marked archived articles as bookmarked: %+v", p)
	}
	before := call[changePage](t, s, "GET", "/changes?after=0", "", 200)
	if before.Cursor != 12 || len(before.Changes) != 1 || string(before.Changes[0].Record) != legacy || before.UnreadCounts[1] != 1 {
		t.Fatalf("migration changed legacy sync: %+v", before)
	}
	call[any](t, s, "PATCH", "/articles/1", `{"bookmark":0,"reader_bookmark":100}`, 200)
	s.Close()
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	s = apiForTest(t, dbForTest(t, path))
	assertArticleBookmarks(t, call[json.RawMessage](t, s, "GET", "/articles/1", "", 200), "0", "100")
	after := call[changePage](t, s, "GET", "/changes?after=12", "", 200)
	if after.Cursor != 13 || len(after.Changes) != 1 || after.Changes[0].Kind != "article" || after.UnreadCounts[1] != 1 {
		t.Fatalf("could not resume sync at the pre-upgrade cursor: %+v", after)
	}
	assertArticleBookmarks(t, after.Changes[0].Record, "0", "100")
}
