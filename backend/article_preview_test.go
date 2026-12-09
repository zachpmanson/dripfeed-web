package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/mmcdole/gofeed"
)

func TestArticlePreviewText(t *testing.T) {
	for _, tc := range []struct{ name, input, want string }{
		{"visible prose", `<script>leak()</script><style>leak</style><template>leak</template><nav>menu</nav><p>One &amp; <em>two</em><br>three</p><div hidden>secret</div><span aria-hidden="TRUE">secret</span><svg><text>vector</text></svg><p>Four<img src="https://publisher.example/pixel" alt="asset"></p>`, "One & two three Four"},
		{"malformed markup", `<p>First <b>paragraph`, "First paragraph"},
		{"decoded literal text", `<p>&lt;tag&gt; &amp;amp;</p>`, "<tag> &amp;"},
		{"input budget", `<script>` + strings.Repeat("x", maxPreviewHTML) + `</script><p>Outside the budget</p>`, ""},
		{"output budget", strings.Repeat("😀", maxExcerptRunes+1), strings.Repeat("😀", maxExcerptRunes) + "…"},
		{"inline spacing", `<p>New<em>spaper</em></p><p>Next</p>`, "Newspaper Next"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := previewText(tc.input, maxExcerptRunes); got != tc.want {
				t.Fatalf("preview = %q, want %q", got, tc.want)
			}
		})
	}
	name := strings.Repeat("李", maxAuthorBytes)
	got := previewForItem(&gofeed.Item{
		Description: `<img src="https://publisher.example/image">`,
		Content:     `<p>Body fallback</p>`,
		Authors:     []*gofeed.Person{nil, {Email: "contact@example.org"}, {Name: name}},
	})
	if got.excerpt != "Body fallback" || got.author == "" || len(got.author) > maxAuthorBytes || !utf8.ValidString(got.author) || !strings.HasPrefix(name, got.author) {
		t.Fatalf("fallback / author bound: %+v", got)
	}
}

func TestPollArticlePreviewMetadata(t *testing.T) {
	const readerBody = `<p>Reader body only <img src="https://publisher.example/asset"></p>`
	for _, tc := range []struct{ name, xml, excerpt, author string }{
		{
			"RSS", `<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>RSS</title><item><guid>1</guid>
<description><![CDATA[<p>RSS &amp; summary</p><a href="https://publisher.example/href">Read more</a>]]></description>
<dc:creator>Ada News</dc:creator><content:encoded><![CDATA[` + readerBody + `]]></content:encoded></item></channel></rss>`,
			"RSS & summary Read more", "Ada News",
		},
		{
			"Atom", `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><id>urn:feed:test</id><entry><id>urn:entry:test</id>
<summary type="html">&lt;p&gt;Atom summary&lt;/p&gt;</summary><author><name>Lee News</name><email>ignored@example.org</email><uri>https://publisher.example/author</uri></author>
<content type="html"><![CDATA[` + readerBody + `]]></content></entry></feed>`,
			"Atom summary", "Lee News",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			db := dbForTest(t, filepath.Join(t.TempDir(), "preview.sqlite"))
			s := apiForTest(t, db)
			f, err := saveFeed(ctx, db, 0, feedEdit{URL: rssURL})
			if err != nil {
				t.Fatal(err)
			}
			parsed, err := parseFeed([]byte(tc.xml))
			if err != nil {
				t.Fatal(err)
			}
			p := poller{db: db, now: time.Now}
			if err := p.record(ctx, f.ID, fetched{}, parsed, nil); err != nil {
				t.Fatal(err)
			}
			assertMetadata := func(raw json.RawMessage, read, starred bool) article {
				t.Helper()
				var got article
				if err := json.Unmarshal(raw, &got); err != nil {
					t.Fatal(err)
				}
				if got.Excerpt != tc.excerpt || got.Author != tc.author || got.Read != read || got.Starred != starred || got.FeedID != f.ID {
					t.Fatalf("unexpected metadata: %s", raw)
				}
				for _, unexpected := range []string{`"content"`, "Reader body only", "publisher.example", "ignored@example.org"} {
					if strings.Contains(string(raw), unexpected) {
						t.Fatalf("unexpected %q in metadata: %s", unexpected, raw)
					}
				}
				return got
			}
			assertList := func(path string) article {
				t.Helper()
				page := call[struct{ Articles []json.RawMessage }](t, s, "GET", path, "", 200)
				if len(page.Articles) != 1 {
					t.Fatalf("expected one article at %s: %+v", path, page)
				}
				return assertMetadata(page.Articles[0], false, false)
			}
			a := assertList("/bootstrap?recent=1")
			assertList("/articles?limit=1")
			path := fmt.Sprintf("/articles/%d", a.ID)
			assertMetadata(call[json.RawMessage](t, s, "PATCH", path, `{"read":true,"starred":true}`, 200), true, true)

			// A repeated item must not replace the body, flags or preview metadata.
			parsed.Items[0].Description, parsed.Items[0].Content = "Changed summary", "Changed body"
			parsed.Items[0].Authors = nil
			if err := p.record(ctx, f.ID, fetched{}, parsed, nil); err != nil {
				t.Fatal(err)
			}
			detail := call[articleDetail](t, s, "GET", path, "", 200)
			if detail.Content != readerBody || !detail.Read || !detail.Starred || detail.Author != tc.author || detail.Excerpt != tc.excerpt {
				t.Fatalf("detail changed: %+v", detail)
			}
			page := call[changePage](t, s, "GET", "/changes?after=0", "", 200)
			var articles int
			for _, row := range page.Changes {
				if row.Kind == "article" {
					assertMetadata(row.Record, articles > 0, articles > 0)
					articles++
				}
			}
			if articles != 2 {
				t.Fatalf("expected only insert and flag upserts, got %d", articles)
			}
		})
	}
}

func TestArticlePreviewMigrationLeavesHistoryUntouched(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v5.sqlite")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	const legacy = `{"id":1,"feed_id":1,"title":"Old","url":"","published":null,"read":true,"starred":true}`
	_, err = old.Exec(schema + unreadTotalsMigration + fulltextMigration + feedAuthMigration + mediaMigration + `
INSERT INTO feeds(id,url,etag,last_modified) VALUES(1,'https://news.example.org/rss','old-tag','old-date');
INSERT INTO articles(id,feed_id,item_key,title,url,content,is_read,starred) VALUES(1,1,'old','Old','','<p>Archived body</p>',1,1);
INSERT INTO changes(seq,kind,entity_id,op,record) VALUES(12,'article',1,'upsert','` + legacy + `');`)
	if closeErr := old.Close(); err != nil || closeErr != nil {
		t.Fatalf("could not initialize v5: %v, close: %v", err, closeErr)
	}
	db := dbForTest(t, path)
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 6 {
		t.Fatalf("expected version 6, got %d: %v", version, err)
	}
	var v validators
	if err := db.QueryRow(`SELECT etag,last_modified FROM feeds WHERE id=1`).Scan(&v.ETag, &v.LastModified); err != nil || v != (validators{ETag: "old-tag", LastModified: "old-date"}) {
		t.Fatalf("validators changed: %+v (%v)", v, err)
	}
	s := apiForTest(t, db)
	got := call[articleDetail](t, s, "GET", "/articles/1", "", 200)
	if got.Content != "<p>Archived body</p>" || !got.Read || !got.Starred || got.Excerpt != "" || got.Author != "" {
		t.Fatalf("archive changed: %+v", got)
	}
	page := call[changePage](t, s, "GET", "/changes?after=0", "", 200)
	if page.Cursor != 12 || len(page.Changes) != 1 || string(page.Changes[0].Record) != legacy {
		t.Fatalf("changes rewritten: %+v", page)
	}
}
