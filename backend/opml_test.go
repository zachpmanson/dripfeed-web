package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func opmlRequest(handler http.Handler, document string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/api/v1/import/opml", strings.NewReader(document))
	r.Header.Set("Content-Type", "application/xml")
	r.Header.Set("Origin", testOrigin)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	return w
}

func TestOPMLImportMergeAndReplay(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "opml.sqlite"))
	oldFolder, err := saveFolder(ctx, db, folder{Name: "Parent"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := saveFolder(ctx, db, folder{Name: "Parent"}); err != nil {
		t.Fatal(err)
	}
	title := "Original"
	oldFeed, err := saveFeed(ctx, db, 0, feedEdit{URL: rssURL, Title: &title})
	if err != nil {
		t.Fatal(err)
	}
	p := poller{db: db, now: func() time.Time { return time.Unix(1_800_000_000, 0) },
		fetch: func(_ context.Context, raw string, _ validators) (fetched, error) {
			if raw != rssURL {
				t.Fatalf("unexpected poll: %s", raw)
			}
			u, _ := url.Parse(raw)
			return fetched{Body: []byte(rssFixture), URL: u}, nil
		}}
	if err := p.once(ctx); err != nil {
		t.Fatal(err)
	}
	old, err := bootstrap(ctx, db, 1)
	if err != nil || len(old.Articles) != 1 {
		t.Fatalf("old bootstrap: %+v %v", old, err)
	}
	flag := true
	originalArticle, err := updateArticle(ctx, db, old.Articles[0].ID, articleEdit{Read: &flag, Starred: &flag})
	if err != nil {
		t.Fatal(err)
	}
	before, err := bootstrap(ctx, db, 10)
	if err != nil {
		t.Fatal(err)
	}
	unexpected := func(context.Context, string, validators) (fetched, error) {
		t.Fatal("import invoked a fetcher")
		return fetched{}, nil
	}
	api := apiWithMedia(db, testOrigin, nil, unexpected, unexpected, unexpected, unexpected, nil)
	// Includes the exact title/folder escaping used by the web exporter,
	// plus nested, repeated, and empty folders common in other exports.
	const document = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><head><title>Ignored</title></head><body>
<outline text="Parent">
  <outline text="Do not rename" xmlUrl="HTTPS://NEWS.EXAMPLE.ORG.:443/rss#old" />
  <outline text="Parent feed" xmlUrl="https://news.example.org/parent" />
  <outline text="Fallback" title="Child &amp; &lt;news&gt;&#9;&quot;x&quot;">
    <outline text="Fallback title" title="News &amp; &lt;news&gt;&#10;&quot;x&quot; &apos;y&apos;" type="rss" xmlUrl="https://NEW.EXAMPLE.ORG.:443/feed?a=1&amp;b=2#drop" htmlUrl="https://ignore.example.org/" username="fixture" password="not-copied" />
    <outline xmlUrl="https://127.0.0.1/feed" />
  </outline>
</outline>
<outline text="Child &amp; &lt;news&gt;&#9;&quot;x&quot;"><outline xmlUrl="https://new.example.org/feed?a=1&amp;b=2" /></outline>
<outline text="Empty" />
<outline text="Note" type="note" />
<outline type="rss" text="Missing feed URL" />
<outline text="Root feed" xmlUrl="https://news.example.org/root" />
</body></opml>`
	want := opmlResult{FeedsAdded: 3, FoldersAdded: 2, DuplicateFeeds: 2, InvalidFeeds: 2, UnsupportedOutlines: 1}
	w := opmlRequest(api, document)
	var got opmlResult
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got != want {
		t.Fatalf("import: %d %s, want %+v", w.Code, w.Body, want)
	}
	after, err := bootstrap(ctx, db, 10)
	if err != nil || len(after.Folders) != 4 || len(after.Feeds) != 4 || !reflect.DeepEqual(after.Articles, before.Articles) {
		t.Fatalf("merged bootstrap: %+v %v", after, err)
	}
	if !originalArticle.Read || !originalArticle.Starred || !reflect.DeepEqual(after.Feeds[0], before.Feeds[0]) ||
		after.Feeds[0].ID != oldFeed.ID || after.Feeds[0].FolderID != nil || after.Feeds[0].Title != "Original" {
		t.Fatalf("existing records changed: %+v", after)
	}
	child := after.Folders[2]
	parentFeed, nestedFeed, rootFeed := after.Feeds[1], after.Feeds[2], after.Feeds[3]
	if child.Name != "Child & <news>\t\"x\"" || after.Folders[3].Name != "Empty" ||
		parentFeed.FolderID == nil || *parentFeed.FolderID != oldFolder.ID ||
		nestedFeed.FolderID == nil || *nestedFeed.FolderID != child.ID || rootFeed.FolderID != nil ||
		nestedFeed.Title != "News & <news>\n\"x\" 'y'" || nestedFeed.URL != "https://new.example.org/feed?a=1&b=2" ||
		nestedFeed.LastChecked != nil || nestedFeed.SourceTitle != "" || nestedFeed.FullTextEnabled {
		t.Fatalf("unexpected imported metadata: %+v", after)
	}
	var authRows, dueRows int
	if err := db.QueryRow(`SELECT (SELECT count(*) FROM feed_credentials), (SELECT count(*) FROM feeds WHERE next_poll=0)`).Scan(&authRows, &dueRows); err != nil || authRows != 0 || dueRows != 3 {
		t.Fatalf("credentials / poll queue: %d / %d (%v)", authRows, dueRows, err)
	}
	p1, err := changes(ctx, db, before.Cursor, 2)
	if err != nil || len(p1.Changes) != 2 || !p1.HasMore || p1.Changes[0].Kind != "folder" || p1.Changes[1].Kind != "folder" {
		t.Fatalf("folder change page: %+v %v", p1, err)
	}
	p2, err := changes(ctx, db, p1.Cursor, 10)
	if err != nil || len(p2.Changes) != 3 || p2.HasMore || p2.Cursor != after.Cursor {
		t.Fatalf("feed change page: %+v %v", p2, err)
	}
	for i, c := range p2.Changes {
		if c.Kind != "feed" || c.Op != "upsert" || c.ID != after.Feeds[i+1].ID || strings.Contains(string(c.Record), "not-copied") {
			t.Fatalf("feed event: %+v", c)
		}
	}
	w = opmlRequest(api, document)
	want.FeedsAdded, want.FoldersAdded, want.DuplicateFeeds = 0, 0, 5
	last, err := bootstrap(ctx, db, 10)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got != want || err != nil || last.Cursor != after.Cursor {
		t.Fatalf("repeat import: %d %s, cursor %d, error %v", w.Code, w.Body, last.Cursor, err)
	}
}

func TestOPMLImportProtectedFeeds(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "opml.sqlite"))
	_, key := testKey(t)
	api := newAPI(db, testOrigin, key)
	const protectedURL = "https://news.example.org/private?a=1&b=2"
	const raw = "HTTPS://fixture%2Duser:fixture%40pass%3A%26@NEWS.EXAMPLE.ORG.:443/private?a=1&amp;b=2#discard"
	doc := `<opml><body><outline text="Imported">
<outline xmlUrl="https://news.example.org/public"/>
<outline xmlUrl="` + raw + `" title="` + raw + `"/>
<outline xmlUrl="https://duplicate:ignored@news.example.org/private?a=1&amp;b=2"/>
</outline></body></opml>`
	want := opmlResult{FeedsAdded: 2, FoldersAdded: 1, DuplicateFeeds: 1}
	w := opmlRequest(api, doc)
	var got opmlResult
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got != want {
		t.Fatalf("import: %d %s, want %+v", w.Code, w.Body, want)
	}
	b, err := bootstrap(ctx, db, 10)
	if err != nil || len(b.Feeds) != 2 || len(b.Folders) != 1 {
		t.Fatalf("bootstrap: %+v (%v)", b, err)
	}
	private := b.Feeds[1]
	if private.URL != protectedURL || private.Title != "" || private.FolderID == nil || *private.FolderID != b.Folders[0].ID {
		t.Fatalf("protected feed metadata: %+v", private)
	}
	wantPair := feedCredentials{username: "fixture-user", password: "fixture@pass:&"}
	var sealed []byte
	if err := db.QueryRow(`SELECT sealed FROM feed_credentials WHERE feed_id = ?`, private.ID).Scan(&sealed); err != nil {
		t.Fatal(err)
	}
	if pair, err := openFeedCredentials(key, private.ID, protectedURL, sealed); err != nil || pair != wantPair {
		t.Fatal("encrypted credentials did not round-trip")
	}
	p, err := changes(ctx, db, 0, 10)
	if err != nil || len(p.Changes) != 3 {
		t.Fatalf("changes: %+v (%v)", p, err)
	}
	for _, record := range []any{b, p, got} {
		data, err := json.Marshal(record)
		if err != nil || strings.Contains(string(data), "fixture") {
			t.Fatal("credential marker in JSON or marshal failed")
		}
	}
	w = opmlRequest(newAPI(db, testOrigin, nil), doc)
	want = opmlResult{DuplicateFeeds: 3}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got != want {
		t.Fatalf("repeat import without key: %d %s, want %+v", w.Code, w.Body, want)
	}
	var after []byte
	if err := db.QueryRow(`SELECT sealed FROM feed_credentials WHERE feed_id = ?`, private.ID).Scan(&after); err != nil || string(after) != string(sealed) {
		t.Fatal("duplicate import changed existing credentials")
	}
}

func TestOPMLImportKeyFailureRollsBackMixedFile(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "opml.sqlite"))
	_, key := testKey(t)
	_, wrong := testKey(t)
	pair := feedCredentials{username: "existing", password: "fixture"}
	if _, err := saveFeed(ctx, db, 0, feedEdit{URL: rssURL, credentials: &pair, feedKey: key}); err != nil {
		t.Fatal(err)
	}
	before, err := bootstrap(ctx, db, 0)
	if err != nil {
		t.Fatal(err)
	}
	const doc = `<opml><body><outline text="Folder">
<outline xmlUrl="https://news.example.org/public"/>
<outline xmlUrl="https://fixture-user:fixture-pass@news.example.org/private"/>
</outline></body></opml>`
	for name, api := range map[string]http.Handler{
		"missing key": newAPI(db, testOrigin, nil),
		"wrong key":   newAPI(db, testOrigin, wrong),
	} {
		t.Run(name, func(t *testing.T) {
			w := opmlRequest(api, doc)
			if w.Code != 503 || strings.Contains(w.Body.String(), "fixture") {
				t.Fatalf("unusable key: %d %s", w.Code, w.Body)
			}
			after, err := bootstrap(ctx, db, 0)
			if err != nil || !reflect.DeepEqual(before, after) {
				t.Fatalf("unusable key changed the catalog or cursor: %+v (%v)", after, err)
			}
		})
	}
}

func TestOPMLAttributeWhitespaceAndLiteralReferences(t *testing.T) {
	const document = `<opml><head><title><![CDATA[&#xD800; &#0;]]>&amp;#xD800;</title></head><body>
<!-- &#xD800; &#0; -->` +
		"<outline\n title='A\tB\rC\nD\r\nE&#9;F&#xA;G&#13;H\r&#10;I &#xFFFD; &#x10000;'/>" +
		`</body></opml>`
	catalog, err := parseOPML([]byte(document))
	want := []string{"A B C D E\tF\nG\rH \nI \uFFFD \U00010000"}
	if err != nil || !reflect.DeepEqual(catalog.folders, want) {
		t.Fatalf("folders = %q, err = %v; want %q", catalog.folders, err, want)
	}
}

func TestOPMLAtSignOutsideAuthority(t *testing.T) {
	const document = `<opml><body>
<outline xmlUrl="https://fixture.example.org/person@elsewhere.example.org?to=mail@elsewhere.example.org#tag@elsewhere.example.org"/>
<outline xmlUrl="https://fixture.example.org/%ZZ?to=mail@elsewhere.example.org"/>
</body></opml>`
	catalog, err := parseOPML([]byte(document))
	want := []opmlSubscription{{url: "https://fixture.example.org/person@elsewhere.example.org?to=mail@elsewhere.example.org"}}
	if err != nil || !reflect.DeepEqual(catalog.feeds, want) || catalog.skips.InvalidFeeds != 1 {
		t.Fatalf("catalog = %+v, err = %v; want feeds %+v and one invalid feed", catalog, err, want)
	}
}

func TestOPMLImportRejectsBadDocumentsWithoutWriting(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "opml.sqlite"))
	api := newAPI(db, testOrigin, nil)
	const prefix = `<opml><body><outline text="would otherwise be created"><outline xmlUrl="https://fixture.example.org/new"/></outline>`
	const suffix = `</body></opml>`
	for _, tc := range []struct{ name, body string }{
		{"empty", ""},
		{"missing body", `<opml><head/></opml>`},
		{"duplicate body", prefix + `</body><body/></opml>`},
		{"broken close", prefix + `</opml>`},
		{"trailing root", prefix + suffix + `<opml/>`},
		{"outside text", prefix + suffix + `&#32;`},
		{"duplicate attr", prefix + `<outline text="a" text="b"/>` + suffix},
		{"missing attr space", prefix + `<outline text="a"title="b"/>` + suffix},
		{"unknown prefix", prefix + `<outline text="a" x:attr="b"/>` + suffix},
		{"bad encoding", `<?xml version="1.0" encoding="iso-8859-1"?>` + prefix + suffix},
		{"bad UTF-8", prefix + `<!--` + string([]byte{0xff}) + `-->` + suffix},
		{"bad declaration", `<?xml version="1.0" garbage?>` + prefix + suffix},
		{"stylesheet", `<?xml-stylesheet href="https://fixture.example.org/"?>` + prefix + suffix},
		{"doctype", `<!DOCTYPE opml SYSTEM "https://fixture.example.org/opml.dtd">` + prefix + suffix},
		{"entity", prefix + `<outline text="&external;"/>` + suffix},
		{"numeric control", prefix + `<outline text="&#0;"/>` + suffix},
		{"numeric noncharacter", prefix + `<outline text="&#xFFFE;"/>` + suffix},
		{"numeric above Unicode", prefix + `<outline text="&#x110000;"/>` + suffix},
		{"surrogate in attribute", prefix + `<outline text="&#xD800;"/>` + suffix},
		{"surrogate in head text", `<opml><head><title>&#57343;</title></head><body/></opml>`},
		{"include", prefix + `<outline type="include" url="https://fixture.example.org/"/>` + suffix},
		{"link", prefix + `<outline type="link" url="https://fixture.example.org/"/>` + suffix},
		{"xinclude", `<opml><head xmlns:x="http://www.w3.org/2001/XInclude"><x:include/></head><body/></opml>`},
		{"xml base", prefix + `<outline xml:base="https://fixture.example.org/"/>` + suffix},
		{"userinfo over HTTP", prefix + `<outline xmlUrl="http://fixture-user:fixture-password@fixture.example.org/feed"/>` + suffix},
		{"userinfo control character", prefix + `<outline xmlUrl="https://fixture-user:fixture%0Apassword@fixture.example.org/feed"/>` + suffix},
		{"userinfo escaped colon in username", prefix + `<outline xmlUrl="https://fixture%3Auser:fixture-password@fixture.example.org/feed"/>` + suffix},
		{"userinfo blank username", prefix + `<outline xmlUrl="https://:fixture-password@fixture.example.org/feed"/>` + suffix},
		{"userinfo over URL limit", prefix + `<outline xmlUrl="https://fixture-user:fixture-password@fixture.example.org/` + strings.Repeat("x", maxFeedURL) + `"/>` + suffix},
		{"userinfo with invalid port", prefix + `<outline xmlUrl="https://fixture-user:fixture-password@fixture.example.org:invalid/feed"/>` + suffix},
		{"userinfo with invalid path", prefix + `<outline xmlUrl="https://fixture-user:fixture-password@fixture.example.org/%ZZ"/>` + suffix},
		{"empty userinfo in relative authority", prefix + `<outline xmlUrl="//&#64;fixture.example.org/feed"/>` + suffix},
		{"oversized", prefix + strings.Repeat(" ", maxOPMLBytes) + suffix},
		{"deep", prefix + strings.Repeat(`<outline text="a">`, maxOPMLDepth) + strings.Repeat(`</outline>`, maxOPMLDepth) + suffix},
		{"many outlines", prefix + strings.Repeat(`<outline text="a"/>`, maxOPMLOutlines) + suffix},
		{"many tokens", prefix + strings.Repeat(`<!--x-->`, maxOPMLTokens) + suffix},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := opmlRequest(api, tc.body)
			if w.Code != 400 || strings.Contains(w.Body.String(), "fixture") {
				t.Fatalf("rejection: %d %s", w.Code, w.Body)
			}
		})
	}
	ctx := context.Background()
	s, err := bootstrap(ctx, db, 0)
	if err != nil || s.Cursor != 0 || len(s.Feeds) != 0 || len(s.Folders) != 0 {
		t.Fatalf("rejected inputs wrote: %+v %v", s, err)
	}
	p, err := changes(ctx, db, 0, 10)
	if err != nil || len(p.Changes) != 0 {
		t.Fatalf("rejected inputs emitted events: %+v %v", p, err)
	}
}

func TestOPMLImportGates(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "opml.sqlite"))
	api := newAPI(db, testOrigin, nil)
	for _, tc := range []struct {
		header, value, suffix string
		status                int
	}{
		{"Origin", "https://untrusted.example.org", "", 403},
		{"Sec-Fetch-Site", "same-site", "", 403},
		{"Content-Type", "text/plain", "", 400},
		{"Content-Encoding", "gzip", "", 400},
		{"Content-Type", "application/xml", "?token=fixture", 400},
	} {
		r := httptest.NewRequest("POST", "/api/v1/import/opml"+tc.suffix, strings.NewReader(`<opml><body><outline text="a"/></body></opml>`))
		r.Header.Set("Content-Type", "application/xml")
		r.Header.Set(tc.header, tc.value)
		w := httptest.NewRecorder()
		api.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("%+v: got %d %s", tc, w.Code, w.Body)
		}
	}
	s, err := bootstrap(context.Background(), db, 0)
	if err != nil || s.Cursor != 0 {
		t.Fatalf("gated requests wrote: %+v %v", s, err)
	}
}

func TestOPMLImportCatalogLimitsRollBackRowsAndEvents(t *testing.T) {
	for _, table := range []string{"folders", "feeds"} {
		t.Run(table, func(t *testing.T) {
			ctx := context.Background()
			db := dbForTest(t, filepath.Join(t.TempDir(), "opml.sqlite"))
			if err := transact(ctx, db, func(tx *sql.Tx) error {
				for i := 0; i < catalogLimit-1; i++ {
					query, value := `INSERT INTO folders(name) VALUES (?)`, fmt.Sprintf("Folder %d", i)
					if table == "feeds" {
						query, value = `INSERT INTO feeds(url) VALUES (?)`, fmt.Sprintf("https://news.example.org/feed/%d", i)
					}
					if _, err := tx.ExecContext(ctx, query, value); err != nil {
						return err
					}
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			before, err := bootstrap(ctx, db, 0)
			if err != nil {
				t.Fatal(err)
			}
			w := opmlRequest(newAPI(db, testOrigin, nil), `<opml><body>
<outline text="A"><outline xmlUrl="https://news.example.org/new1"/></outline>
<outline text="B"><outline xmlUrl="https://news.example.org/new2"/></outline>
</body></opml>`)
			if w.Code != 409 || !strings.Contains(w.Body.String(), "nothing was imported") {
				t.Fatalf("limit: %d %s", w.Code, w.Body)
			}
			after, err := bootstrap(ctx, db, 0)
			if err != nil || !reflect.DeepEqual(before, after) {
				t.Fatalf("cap changed the catalog or cursor: %+v %v", after, err)
			}
		})
	}
}
