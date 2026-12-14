package main

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/html"
)

const prose = "The field crew followed the river through the valley, where the new footbridge made a longer walk possible. They noted the water level, counted the nesting birds, and returned to compare their observations from the last survey. "

func fixturePage() fetched {
	u, _ := url.Parse("http://publisher.example.org/redirected/story?private=canary#section")
	return fetched{URL: u, ContentType: "text/html; charset=utf-8", Body: []byte(`<html><head><title>River Notes</title><base href="https://ignored.example.org/"><link rel="canonical" href="http://canonical.example.org/"></head><body><nav>Navigation only</nav><article><h1>River Notes</h1><p>` + prose + `<a href="../map">Survey map</a> <a href="#survey">Footnote</a></p><p id="survey">` + prose + `</p><p>` + prose + `<img src="https://ignored.example.org/pixel" alt="River photo"><script>Script content</script><iframe src="https://ignored.example.org/frame"></iframe></p></article></body></html>`)}
}

func TestExtractProseFixtures(t *testing.T) {
	for _, tc := range []struct {
		name, inject, contentType string
		want                      string
	}{
		{"main article, final URL, footnotes", "", "", "River photo"},
		{"malformed markup", `<p><strong>Unclosed emphasis`, "", "Unclosed emphasis"},
		{"non-ASCII UTF-8", `<p>Résumé des relevés — 桥</p>`, "", "Résumé des relevés — 桥"},
		{"legacy charset", "<p>Caf\xe9 au bord du fleuve</p>", "text/html; charset=windows-1252", "Café au bord du fleuve"},
		{"semantic sections", `<section><blockquote>Survey notebook</blockquote><pre><code>Depth = 42</code></pre></section>`, "", "Depth = 42"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page := fixturePage()
			if tc.contentType != "" {
				page.ContentType = tc.contentType
			}
			page.Body = []byte(strings.Replace(string(page.Body), "</article>", tc.inject+"</article>", 1))
			got, err := extractProse(context.Background(), page)
			if err != nil || got.Base != "http://publisher.example.org/redirected/story" {
				t.Fatalf("result: %+v %v", got, err)
			}
			for _, text := range []string{prose, tc.want, `href="http://publisher.example.org/map"`, `href="#survey"`, `id="survey"`} {
				if !strings.Contains(got.HTML, strings.TrimSpace(text)) {
					t.Errorf("missing %q in %s", text, got.HTML)
				}
			}
			for _, text := range []string{"Navigation only", "Script content", "<iframe", `src="https://ignored.example.org/frame"`, "canonical.example.org", "canary"} {
				if strings.Contains(got.HTML, text) {
					t.Errorf("retained %q in %s", text, got.HTML)
				}
			}
		})
	}
	for name, body := range map[string]string{
		"empty": "", "JS shell": `<div>Enable JavaScript</div><script>` + strings.Repeat(prose, 8) + `</script>`,
		"attribute budget": `<div ` + distinctAttributes(65) + `><p>` + prose + `</p></div>`,
		"nested tree":      strings.Repeat(`<div>`, maxPageDepth+1) + prose + strings.Repeat(`</div>`, maxPageDepth+1),
		"token budget":     `<article><p>` + prose + `</p>` + strings.Repeat(`<!---->`, maxPageTokens) + `</article>`,
		"input budget":     strings.Repeat(`x`, maxPageHTML+1),
		"decode budget":    strings.Repeat("\x93", maxPageHTML/2),
		"output budget":    `<article><p>` + strings.Repeat(prose, 400) + `</p></article>`,
	} {
		t.Run(name, func(t *testing.T) {
			page := fixturePage()
			page.Body, page.ContentType = []byte(body), "text/html; charset=windows-1252"
			if result, err := extractProse(context.Background(), page); err != errFulltextUnavailable || result != (fulltext{}) {
				t.Fatalf("expected clean fallback, HTML length %d, err %v", len(result.HTML), err)
			}
		})
	}
}

func TestExtractProseWithLargeInlineAssets(t *testing.T) {
	page := fixturePage()
	want, err := extractProse(context.Background(), page)
	if err != nil {
		t.Fatal(err)
	}
	// A small article can arrive in over 1 MiB of publisher markup.
	assets := "<script>" + strings.Repeat("x", 700<<10) + "</script><style>" + strings.Repeat("y", 350<<10) + "</style>"
	page.Body = []byte(strings.Replace(string(page.Body), "</head>", assets+"</head>", 1))
	got, err := extractProse(context.Background(), page)
	if err != nil || got != want {
		t.Fatalf("inline assets changed extraction: %v, got %d bytes, want %d", err, len(got.HTML), len(want.HTML))
	}
}

func TestPrepareProseBoundsPageTitle(t *testing.T) {
	for _, size := range []int{maxPageTitle, maxPageTitle + 1} {
		title := strings.Repeat("t", size)
		doc, err := html.Parse(strings.NewReader(`<title>` + title + `</title><h1>Heading</h1><p>` + prose + `</p>`))
		if err != nil || !prepareProse(context.Background(), doc, 0) {
			t.Fatalf("prepare document with a title of %d bytes: %v", size, err)
		}
		var out strings.Builder
		if err := html.Render(&out, doc); err != nil {
			t.Fatal(err)
		}
		if hasTitle := strings.Contains(out.String(), "<title>"); hasTitle != (size <= maxPageTitle) {
			t.Errorf("title of %d bytes was retained: %v", size, hasTitle)
		}
		if !strings.Contains(out.String(), "<h1>Heading</h1>") {
			t.Error("unrelated heading was not preserved")
		}
	}
}

func TestArticleFetcherHTMLProfile(t *testing.T) {
	for _, tc := range []struct {
		name, redirect, response string
		want                     bool
	}{
		{"HTML redirect", "http://second.example.org/final?private=token", "200 OK\r\nContent-Type: Text/HTML; charset=utf-8\r\n\r\n<p>Fixture</p>", true},
		{"app redirect", "http://READER.example.org.:80/api/v1/bootstrap", "", false},
		{"private redirect", "http://127.0.0.1/", "", false},
		{"wrong status", "", "401 Unauthorized\r\nContent-Type: text/html\r\n\r\nprivate", false},
		{"wrong type", "", "200 OK\r\nContent-Type: application/xml\r\n\r\n<xml/>", false},
		{"missing type", "", "200 OK\r\n\r\n<html>", false},
		{"duplicate type", "", "200 OK\r\nContent-Type: text/html\r\nContent-Type: text/plain\r\n\r\n<html>", false},
		{"encoding", "", "200 OK\r\nContent-Type: text/html\r\nContent-Encoding: gzip\r\n\r\n<html>", false},
		{"declared oversize", "", fmt.Sprintf("200 OK\r\nContent-Type: text/html\r\nContent-Length: %d\r\n\r\n", maxPageHTML+1), false},
		{"streamed oversize", "", "200 OK\r\nContent-Type: text/html\r\n\r\n" + strings.Repeat("a", maxPageHTML+1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dials atomic.Int32
			lookup := func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host != "publisher.example.org." && host != "second.example.org." {
					t.Errorf("unexpected lookup for %s", host)
				}
				return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
			}
			fetch := articleFetcher(lookup, pipeHTTP(t, func(address string, r *http.Request) string {
				dials.Add(1)
				if address != "8.8.8.8:80" || r.Method != "GET" || r.Header.Get("Accept") != "text/html" || r.Header.Get("Accept-Encoding") != "identity" {
					t.Errorf("unexpected outbound request %s %s %v", address, r.Method, r.Header)
				}
				for _, h := range []string{"Authorization", "Cookie", "Referer", "If-None-Match", "If-Modified-Since", "Origin"} {
					if r.Header.Get(h) != "" {
						t.Errorf("unexpected header %s", h)
					}
				}
				if r.Host == "publisher.example.org" && tc.redirect != "" {
					return "HTTP/1.0 302 Found\r\nLocation: " + tc.redirect + "\r\nSet-Cookie: secret=fixture\r\n\r\n"
				}
				return "HTTP/1.0 " + tc.response
			}), testOrigin, make(chan struct{}, 1))
			got, err := fetch(context.Background(), "http://publisher.example.org/start?private=token", validators{ETag: "secret", LastModified: "secret"})
			if tc.want {
				if err != nil || dials.Load() != 2 || got.URL.String() != tc.redirect || string(got.Body) != "<p>Fixture</p>" {
					t.Fatalf("redirect result: %+v %v (%d dials)", got, err, dials.Load())
				}
			} else if err == nil || dials.Load() != 1 {
				t.Fatalf("unexpected fetch result: %v (%d dials)", err, dials.Load())
			}
		})
	}
}

func seedFulltext(t *testing.T, db *sql.DB, n int) {
	t.Helper()
	if _, err := db.Exec(`INSERT INTO feeds(id,url) VALUES(1,?)`, rssURL); err != nil {
		t.Fatal(err)
	}
	for i := range n {
		if _, err := db.Exec(`INSERT INTO articles(id,feed_id,item_key,title,url,content,is_read,starred)
VALUES(?,1,?,'Story',?,'Feed excerpt',1,0)`, i+1, fmt.Sprint(i+1), fmt.Sprintf("http://publisher.example.org/%d", i+1)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestFulltextAPISeparatePersistenceAndEligibility(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fulltext.sqlite")
	db := dbForTest(t, path)
	seedFulltext(t, db, 2)
	var fetches atomic.Int32
	serve := func(db *sql.DB) *httptest.Server {
		s := httptest.NewServer(apiWithMedia(db, testOrigin, nil, func(_ context.Context, raw string, _ validators) (fetched, error) {
			if fetches.Add(1) == 1 {
				return fetched{}, errImageBusy
			}
			if raw == "http://publisher.example.org/2" {
				return fetched{}, fmt.Errorf("upstream 401: secret query")
			}
			if raw != "http://publisher.example.org/1" {
				t.Errorf("unexpected stored URL %s", raw)
			}
			return fixturePage(), nil
		}, nil, nil, nil, nil))
		t.Cleanup(s.Close)
		return s
	}
	s := serve(db)
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{
		{"POST", "/articles/999/fulltext", `{}`, 404},
		{"GET", "/articles/1/fulltext", ``, 405},
		{"POST", "/articles/01/fulltext", `{}`, 400},
		{"POST", "/articles/1/fulltext?url=other", `{}`, 400},
		{"POST", "/articles/1/fulltext", `{"url":"http://caller.invalid"}`, 400},
		{"POST", "/articles/1/fulltext", `{} {}`, 400},
		{"POST", "/articles/1/fulltext", `null`, 400},
		{"POST", "/articles/1/fulltext", ``, 400},
	} {
		if tc.status == 405 {
			resp, err := s.Client().Get(s.URL + "/api/v1" + tc.path)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != tc.status {
				t.Fatalf("unexpected status %d", resp.StatusCode)
			}
		} else {
			call[any](t, s, tc.method, tc.path, tc.body, tc.status)
		}
	}
	cross := httptest.NewRequest("POST", "/api/v1/articles/1/fulltext", strings.NewReader("{}"))
	cross.Header.Set("Content-Type", "application/json")
	cross.Header.Set("Sec-Fetch-Site", "cross-site")
	response := httptest.NewRecorder()
	s.Config.Handler.ServeHTTP(response, cross)
	if response.Code != 403 || fetches.Load() != 0 {
		t.Fatalf("eligibility or origin check failed: %d %d", response.Code, fetches.Load())
	}
	before := call[articleDetail](t, s, "GET", "/articles/1", "", 200)
	busy := call[map[string]string](t, s, "POST", "/articles/1/fulltext", `{}`, 503)
	if busy["error"] != errFulltextBusy.Error() {
		t.Fatalf("unexpected saturation response: %+v", busy)
	}
	content := call[fulltext](t, s, "POST", "/articles/1/fulltext", `{}`, 200)
	problem := call[map[string]string](t, s, "POST", "/articles/2/fulltext", `{}`, 422)
	if content.HTML == "" || problem["error"] != errFulltextUnavailable.Error() {
		t.Fatalf("extraction result: %+v %+v", content, problem)
	}
	after := call[articleDetail](t, s, "GET", "/articles/1", "", 200)
	page := call[changePage](t, s, "GET", "/changes?after=0", "", 200)
	if before != after || !after.Read || after.Starred || after.Content != "Feed excerpt" || page.Cursor != 0 {
		t.Fatalf("extraction altered the original data: %+v %+v %+v", before, after, page)
	}
	s.Close()
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = dbForTest(t, path)
	s = serve(db)
	if got := call[fulltext](t, s, "POST", "/articles/1/fulltext", `{}`, 200); got != content || fetches.Load() != 3 {
		t.Fatalf("cache did not short-circuit %+v; %d fetches", got, fetches.Load())
	}
	call[any](t, s, "DELETE", "/feeds/1", "", 204)
	call[any](t, s, "POST", "/articles/1/fulltext", `{}`, 404)
	var count int
	if err := db.QueryRow(`SELECT count(*) FROM article_fulltext`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("cascade: %d %v", count, err)
	}
}

func TestFulltextServiceCapacityAndConcurrentDeletion(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "capacity.sqlite"))
	seedFulltext(t, db, 3)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	svc := fulltextService{db: db, active: make(map[int64]bool), fetch: func(ctx context.Context, _ string, _ validators) (fetched, error) {
		started <- struct{}{}
		select {
		case <-release:
			return fixturePage(), nil
		case <-ctx.Done():
			return fetched{}, ctx.Err()
		}
	}}
	done := make(chan error, 2)
	first, cancelFirst := context.WithCancel(ctx)
	defer cancelFirst()
	go func() { _, err := svc.get(first, 1); done <- err }()
	go func() { _, err := svc.get(ctx, 2); done <- err }()
	for range 2 {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	for _, id := range []int64{1, 3} {
		if _, err := svc.get(ctx, id); err != errFulltextBusy {
			t.Fatalf("capacity for %d: %v", id, err)
		}
	}
	if err := deleteFeed(ctx, db, 1); err != nil {
		t.Fatal(err)
	}
	cancelFirst()
	if err := <-done; err != errFulltextUnavailable {
		t.Fatalf("cancel: %v", err)
	}
	close(release)
	if err := <-done; err != errNotFound {
		t.Fatalf("delete while in flight: %v", err)
	}
}

func distinctAttributes(n int) string {
	var attrs strings.Builder
	for i := range n {
		fmt.Fprintf(&attrs, `data-fixture-%d="story" `, i)
	}
	return attrs.String()
}
