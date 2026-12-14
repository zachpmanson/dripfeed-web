package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func faviconURL(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil {
		panic(err)
	}
	return u
}

func TestFaviconCandidateAndLinks(t *testing.T) {
	feed := faviconURL("https://feeds.example.org/private/rss?token=not-retained")
	if got := faviconSite("https://site.example.org/blog?another=secret", feed); got != "site:https://site.example.org/" {
		t.Fatalf("unexpected site candidate: %q", got)
	}
	if got := faviconSite("https://user:pass@site.example.org/", feed); got != "site:https://feeds.example.org/" {
		t.Fatalf("expected sanitized feed-origin fallback: %q", got)
	}
	final := faviconURL("https://site.example.org/blog/")
	body := []byte(`<head><base href="https://other.example.org/">
<link rel="icon" href="https://other.example.org/icon.png">
<link rel="apple-touch-icon" href="/touch.png">
<link rel="SHORTCUT ICON" href="favicon.png"></head>`)
	if got := linkedFavicons(body, final); len(got) != 1 || got[0] != "https://site.example.org/blog/favicon.png" {
		t.Fatalf("unexpected linked favicon: %q", got)
	}
	if got := linkedFavicons([]byte(`<body><link rel="icon" href="/wrong.png">`), final); len(got) != 0 {
		t.Fatal("looked for icons outside head")
	}
}

func TestIconRedirectScope(t *testing.T) {
	for _, tc := range []struct {
		from, to string
		want     bool
	}{
		{"http://example.co.uk", "https://www.example.co.uk", true},
		{"https://www.example.org", "https://example.org", true},
		{"https://example.org", "http://www.example.org", false},
		{"https://example.org", "https://images.example.org", false},
		{"https://example.org", "https://www.example.org.evil.org", false},
		{"https://github.io", "https://www.github.io", false},
		{"https://8.8.8.8", "https://www.8.8.8.8", false},
	} {
		if iconRedirectAllowed(faviconURL(tc.from), faviconURL(tc.to)) != tc.want {
			t.Errorf("unexpected redirect decision: %s → %s", tc.from, tc.to)
		}
	}
}

func TestFaviconWWWAndAlternateRaster(t *testing.T) {
	const root = "https://www.example.org/"
	page := func(context.Context, string, validators) (fetched, error) {
		return fetched{URL: faviconURL(root), Body: []byte(`<head>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/missing.png"><link rel="icon" href="/missing.png">
<link rel="icon" href="/favicon-96x96.png" type="image/png">
<link rel="shortcut icon" href="/favicon.ico"></head>`)}, nil
	}
	var loads []string
	icon := func(_ context.Context, raw string, _ validators) (fetched, error) {
		loads = append(loads, raw)
		if raw != root+"favicon-96x96.png" {
			return fetched{}, errNotFound
		}
		return fetched{URL: faviconURL(raw), ContentType: "image/png", Body: fixtureRaster(t, 96, 96, "image/png")}, nil
	}
	fetch := discoverFeedIcon(nil, page, icon)
	asset, err := fetchRaster(t.Context(), fetch, "site:https://example.org/", iconRasterProfile, iconRasterProfile.output)
	if err != nil || len(asset.Data) == 0 || !reflect.DeepEqual(loads, []string{root + "missing.png", root + "favicon-96x96.png"}) {
		t.Fatalf("failed alternate icon discovery: %v, loads %v", err, loads)
	}
}

func TestFeedIconDiscoveryFallback(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "favicons.sqlite"))
	feed, err := saveFeed(ctx, db, 0, feedEdit{URL: "https://feeds.example.org/rss"})
	if err != nil {
		t.Fatal(err)
	}
	p := poller{db: db, now: time.Now}
	parsed, err := parseFeed([]byte(`<rss version="2.0"><channel><title>Example</title><link>https://site.example.org/blog?q=discard</link><description>Example</description></channel></rss>`))
	if err != nil {
		t.Fatal(err)
	}
	response := fetched{URL: faviconURL(feed.URL)}
	if err := p.record(ctx, feed.ID, response, parsed, nil); err != nil {
		t.Fatal(err)
	}
	var loads []string
	data := fixtureRaster(t, 64, 32, "image/png")
	container := make([]byte, 22, 22+len(data))
	binary.LittleEndian.PutUint16(container[2:], 1)
	binary.LittleEndian.PutUint16(container[4:], 1)
	container[6], container[7] = 64, 32
	binary.LittleEndian.PutUint32(container[14:], uint32(len(data)))
	binary.LittleEndian.PutUint32(container[18:], 22)
	container = append(container, data...)
	fetch := discoverFeedIcon(
		func(context.Context, string, validators) (fetched, error) {
			t.Fatal("site fallback sent to declared-image fetcher")
			return fetched{}, nil
		},
		func(_ context.Context, raw string, _ validators) (fetched, error) {
			loads = append(loads, raw)
			return fetched{URL: faviconURL(raw), Body: []byte(`<head><link rel="icon" href="/missing.png"></head>`)}, nil
		},
		func(_ context.Context, raw string, _ validators) (fetched, error) {
			loads = append(loads, raw)
			if strings.HasSuffix(raw, "/missing.png") {
				return fetched{}, errors.New("not found")
			}
			return fetched{URL: faviconURL(raw), Body: container, ContentType: "image/x-icon"}, nil
		},
	)
	api := apiWithMedia(db, testOrigin, nil, nil, nil, fetch, nil, nil)
	for range 2 {
		r := httptest.NewRequest("GET", testOrigin+"/api/v1/feeds/1/icon?revision=1", nil)
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		w := httptest.NewRecorder()
		api.ServeHTTP(w, r)
		shape, err := png.DecodeConfig(bytes.NewReader(w.Body.Bytes()))
		if w.Code != http.StatusOK || err != nil || shape.Width != 48 || shape.Height != 24 {
			t.Fatalf("not a bounded PNG: HTTP %d, %+v, %v", w.Code, shape, err)
		}
	}
	if want := []string{"https://site.example.org/", "https://site.example.org/missing.png", "https://site.example.org/favicon.ico"}; !reflect.DeepEqual(loads, want) {
		t.Fatalf("unexpected fetch or repeat after caching: %v", loads)
	}
}
