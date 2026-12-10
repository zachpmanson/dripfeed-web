package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const thumbnailOrigin = "http://127.0.0.1:5173"

func thumbnailRequest(id int) *http.Request {
	r := httptest.NewRequest("GET", fmt.Sprintf("%s/api/v1/articles/%d/thumbnail", thumbnailOrigin, id), nil)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	return r
}

func TestArticleThumbnailMetadataAndRoute(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "thumbnail.sqlite"))
	const baseURL = "https://publisher.example.org/final/feed.xml"
	base, _ := url.Parse(baseURL)
	feed, err := saveFeed(ctx, db, 0, feedEdit{URL: baseURL})
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"media-rss.xml", "media-atom.xml"} {
		xml, err := os.ReadFile(filepath.Join("testdata", file))
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := parseFeed(xml)
		if err != nil {
			t.Fatal(err)
		}
		if err := (poller{db: db, now: time.Now}).record(ctx, feed.ID, fetched{URL: base}, parsed, nil); err != nil {
			t.Fatal(err)
		}
	}
	// No enclosure: the route must not inspect this article's only image.
	if _, err := db.Exec(`INSERT INTO articles(feed_id,item_key,title,url,content) VALUES (1,'inline-only','Inline','','<img src="https://publisher.example.org/inline-only.png">')`); err != nil {
		t.Fatal(err)
	}
	const enclosure = "https://publisher.example.org/final/inline.png"
	const missing = "https://publisher.example.org/final/art/attachment.jpg"
	var loads []string
	data := fixtureRaster(t, 512, 256, "image/png")
	fetch := func(_ context.Context, raw string, v validators) (fetched, error) {
		loads = append(loads, raw)
		if v != (validators{}) {
			t.Fatalf("unexpected validators: %+v", v)
		}
		if raw != enclosure {
			return fetched{}, errors.New("synthetic upstream failure: " + raw)
		}
		return fetched{ContentType: "image/png", Body: append(bytes.Clone(data), "publisher-trailer"...)}, nil
	}
	api := apiWithMedia(db, thumbnailOrigin, nil, nil, nil, nil, nil, fetch)
	serve := func(r *http.Request) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		api.ServeHTTP(w, r)
		return w
	}
	for _, path := range []string{"/bootstrap", "/articles", "/changes"} {
		w := serve(httptest.NewRequest("GET", thumbnailOrigin+"/api/v1"+path, nil))
		body := w.Body.String()
		if w.Code != 200 || strings.Count(body, `"has_thumbnail":true`) != 4 ||
			strings.Contains(body, "inline.png") || strings.Contains(body, "attachment.jpg") ||
			strings.Contains(body, "image_url") || strings.Contains(body, "ignore.png") {
			t.Fatalf("unexpected %s metadata: %d %s", path, w.Code, body)
		}
	}
	patch := httptest.NewRequest("PATCH", thumbnailOrigin+"/api/v1/articles/3", strings.NewReader(`{"starred":true}`))
	patch.Header.Set("Content-Type", "application/json")
	patched := serve(patch)
	var a article
	if err := json.Unmarshal(patched.Body.Bytes(), &a); err != nil || patched.Code != 200 || !a.HasThumbnail || !a.Starred || a.Excerpt != "RSS excerpt" || strings.Contains(patched.Body.String(), "inline.png") {
		t.Fatalf("PATCH lost metadata or leaked candidate: %d %s", patched.Code, patched.Body)
	}
	for _, tc := range []struct {
		name   string
		change func(*http.Request)
		status int
	}{
		{"bare", func(r *http.Request) { r.Header.Del("Sec-Fetch-Site") }, 403},
		{"cross-site", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403},
		{"mismatched Origin", func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:8787") }, 403},
		{"repeated site", func(r *http.Request) { r.Header.Add("Sec-Fetch-Site", "same-origin") }, 403},
		{"wrong host", func(r *http.Request) { r.Host = "reader.example.org" }, 404},
		{"HEAD", func(r *http.Request) { r.Method = http.MethodHead }, 405},
		{"POST", func(r *http.Request) { r.Method = http.MethodPost }, 405},
		{"URL override", func(r *http.Request) { r.URL.RawQuery = "url=https://fixture.invalid" }, 400},
		{"noncanonical ID", func(r *http.Request) { r.URL.Path = "/api/v1/articles/03/thumbnail" }, 400},
		{"GET body", func(r *http.Request) { r.ContentLength = 1 }, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := thumbnailRequest(3)
			tc.change(r)
			if w := serve(r); w.Code != tc.status {
				t.Fatalf("got %d, want %d", w.Code, tc.status)
			}
		})
	}
	for _, id := range []int{5, 99} {
		if w := serve(thumbnailRequest(id)); w.Code != 404 {
			t.Fatalf("served missing candidate or ID: %d %s", w.Code, w.Body)
		}
	}
	w := httptest.NewRecorder()
	apiWithMedia(db, testOrigin, nil, nil, nil, nil, nil, fetch).ServeHTTP(w, thumbnailRequest(3))
	if w.Code != 404 || len(loads) != 0 {
		t.Fatalf("non-local origin or rejected request triggered work: %d %v", w.Code, loads)
	}
	for range 2 {
		r := thumbnailRequest(3)
		r.Header.Del("Sec-Fetch-Site")
		r.Header.Set("Origin", thumbnailOrigin)
		w := serve(r)
		shape, err := png.DecodeConfig(bytes.NewReader(w.Body.Bytes()))
		if w.Code != 200 || err != nil || shape.Width != 256 || shape.Height != 128 || w.Body.Len() > 48<<10 ||
			bytes.Contains(w.Body.Bytes(), []byte("publisher-trailer")) || w.Header().Get("Content-Type") != "image/png" ||
			w.Header().Get("Cross-Origin-Resource-Policy") != "same-origin" || w.Header().Get("Cache-Control") != "no-store" ||
			w.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("unexpected generated thumbnail %d %+v %v %v", w.Code, shape, err, w.Header())
		}
		if w := serve(thumbnailRequest(4)); w.Code != 404 || strings.Contains(w.Body.String(), missing) {
			t.Fatalf("upstream failure exposed or accepted: %d %s", w.Code, w.Body)
		}
	}
	if !reflect.DeepEqual(loads, []string{enclosure, missing}) {
		t.Fatalf("unexpected target or cache miss: %v", loads)
	}
	if err := deleteFeed(ctx, db, feed.ID); err != nil {
		t.Fatal(err)
	}
	if w := serve(thumbnailRequest(3)); w.Code != 404 {
		t.Fatalf("cached bytes survived owner deletion: %d", w.Code)
	}
}

func TestHostedThumbnailsBehindHTTPSProxy(t *testing.T) {
	const origin = "https://reader.example.org"
	const host = "reader.example.org"
	const capability = "/api/v1/newspaper-thumbnails"
	const thumbnail = "/api/v1/articles/1/thumbnail"
	const candidate = "https://publisher.example.org/image.png"
	db := dbForTest(t, filepath.Join(t.TempDir(), "hosted.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url) VALUES (1,'https://publisher.example.org/rss');
INSERT INTO articles(id,feed_id,item_key,image_url,title,url,content) VALUES (1,1,'item',?,'','','')`, candidate); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{capability, thumbnail} {
		r := httptest.NewRequest("GET", origin+path, nil)
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		for _, enabled := range []bool{false, true} {
			base := origin
			if enabled {
				base = "http://" + host // An HTTP origin must never activate hosted mode.
			}
			w := httptest.NewRecorder()
			newAPIWithThumbnails(db, base, nil, enabled).ServeHTTP(w, r)
			if w.Code != 404 {
				t.Fatalf("unexpected disabled route %s: %d", path, w.Code)
			}
		}
	}
	var loads atomic.Int32
	data := fixtureRaster(t, 512, 256, "image/png")
	fetch := func(_ context.Context, raw string, _ validators) (fetched, error) {
		loads.Add(1)
		if raw != candidate {
			t.Errorf("unexpected candidate %q", raw)
			return fetched{}, errors.New("unexpected candidate")
		}
		return fetched{ContentType: "image/png", Body: data}, nil
	}
	api := apiWithThumbnailHost(db, origin, nil, nil, nil, nil, nil, fetch, httpsOriginHost(origin))
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("proxy forwarded browser credentials")
		}
		api.ServeHTTP(w, r)
	}))
	defer upstream.Close()
	target, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	front := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if user, pass, ok := r.BasicAuth(); !ok || user != "fixture" || pass != "fixture-only" {
			w.Header().Set("WWW-Authenticate", `Basic realm="fixture"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		r.Header.Del("Authorization")
		r.Header.Del("Cookie")
		proxy.ServeHTTP(w, r)
	}))
	defer front.Close()
	for _, tc := range []struct {
		name, path, method, site, requestHost string
		auth                                  bool
		status                                int
	}{
		{"anonymous capability", capability, "GET", "same-origin", host, false, 401},
		{"anonymous raster", thumbnail, "GET", "same-origin", host, false, 401},
		{"wrong host", thumbnail, "GET", "same-origin", "other.example.org", true, 404},
		{"cross-origin capability", capability, "GET", "same-site", host, true, 403},
		{"missing origin evidence", thumbnail, "GET", "", host, true, 403},
		{"cross-origin raster", thumbnail, "GET", "cross-site", host, true, 403},
		{"HEAD raster", thumbnail, "HEAD", "same-origin", host, true, 405},
		{"capability", capability, "GET", "same-origin", host, true, 204},
		{"raster", thumbnail, "GET", "same-origin", host, true, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, err := http.NewRequest(tc.method, front.URL+tc.path, nil)
			if err != nil {
				t.Fatal(err)
			}
			r.Host = tc.requestHost
			if tc.site != "" {
				r.Header.Set("Sec-Fetch-Site", tc.site)
			}
			if tc.auth {
				r.SetBasicAuth("fixture", "fixture-only")
				r.Header.Set("Cookie", "test=canary")
			}
			resp, err := front.Client().Do(r)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.status || resp.TLS == nil {
				t.Fatalf("wanted HTTPS %d, got %d", tc.status, resp.StatusCode)
			}
			if tc.status == 200 {
				shape, err := png.DecodeConfig(resp.Body)
				if err != nil || shape.Width != 256 || shape.Height != 128 || resp.Header.Get("Cache-Control") != "no-store" || loads.Load() != 1 {
					t.Fatalf("unexpected raster or fetch count: %+v %v %d", shape, err, loads.Load())
				}
			} else if loads.Load() != 0 {
				t.Fatal("unexpected publisher request")
			}
		})
	}
}

func TestArticleThumbnailConcurrencyCancellationAndTTL(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "thumbnail-cache.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url) VALUES (1,'https://publisher.example.org');
INSERT INTO articles(id,feed_id,item_key,image_url,title,url,content) VALUES
(1,1,'1','https://publisher.example.org/1.png','','',''),(2,1,'2','https://publisher.example.org/2.png','','',''),(3,1,'3','https://publisher.example.org/3.png','','','')`); err != nil {
		t.Fatal(err)
	}
	data := fixtureRaster(t, 64, 32, "image/png")
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	s := articleThumbnails(db, func(ctx context.Context, _ string, _ validators) (fetched, error) {
		select {
		case <-release:
			return fetched{Body: data, ContentType: "image/png"}, nil
		default:
			entered <- struct{}{}
			<-ctx.Done()
			return fetched{}, ctx.Err()
		}
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 2)
	for _, id := range []int64{1, 2} {
		go func() { _, err := s.get(ctx, id, 0); done <- err }()
	}
	for range 2 {
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("fetch didn't start")
		}
	}
	for _, id := range []int64{1, 3} {
		if _, err := s.get(ctx, id, 0); !errors.Is(err, errImageBusy) {
			t.Fatalf("duplicate or saturated request did not fail fast: %v", err)
		}
	}
	cancel()
	for range 2 {
		select {
		case err := <-done:
			if !errors.Is(err, errNotFound) {
				t.Fatalf("unexpected canceled fetch result: %v", err)
			}
		case <-time.After(time.Second):
			t.Fatal("fetch did not observe cancellation")
		}
	}
	close(release)
	s.capacity = 1
	if _, err := s.get(context.Background(), 1, 0); err != nil || time.Until(s.cache[1].until) < 59*time.Minute {
		t.Fatalf("request did not release slot or cache with positive TTL: %v", err)
	}
	old := s.cache[1]
	old.until = time.Now().Add(-time.Second)
	s.cache[1] = old
	s.fetch = func(context.Context, string, validators) (fetched, error) { return fetched{}, nil }
	if _, err := s.get(context.Background(), 1, 0); !errors.Is(err, errNotFound) || time.Until(s.cache[1].until) < 4*time.Minute || time.Until(s.cache[1].until) > 5*time.Minute {
		t.Fatalf("expired success not replaced with bounded negative: %v", err)
	}
	_, _ = s.get(context.Background(), 2, 0)
	if len(s.cache) != 1 || !s.cache[1].until.IsZero() {
		t.Fatal("cache capacity not enforced")
	}
}
