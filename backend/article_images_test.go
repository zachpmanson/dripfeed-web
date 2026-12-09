package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func fixtureRaster(t *testing.T, w, h int, mime string) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	img.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 160})
	var b bytes.Buffer
	var err error
	if mime == "image/jpeg" {
		err = jpeg.Encode(&b, img, nil)
	} else {
		err = png.Encode(&b, img)
	}
	if err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestFeedMediaFixturesAndOwnerRoutes(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "media.sqlite"))
	pngFixture := fixtureRaster(t, 112, 56, "image/png")
	base, _ := url.Parse("http://publisher.example.org/final/feed.xml?private=query")
	var requests []string
	var extractions int
	mediaFetch := func(_ context.Context, raw string, v validators) (fetched, error) {
		if v != (validators{}) {
			t.Errorf("unexpected validators: %v", v)
		}
		requests = append(requests, raw)
		return fetched{ContentType: "image/png", Body: pngFixture}, nil
	}
	s := httptest.NewServer(apiWithMedia(db, testOrigin, nil, func(_ context.Context, raw string, _ validators) (fetched, error) {
		extractions++
		if raw != "http://publisher.example.org/final/stories/report" {
			t.Errorf("unexpected page URL %q", raw)
		}
		page := fixturePage()
		page.Body = bytes.ReplaceAll(page.Body, []byte("https://ignored.example.org/pixel"), []byte("media/river.png"))
		return page, nil
	}, mediaFetch, mediaFetch, nil, nil))
	t.Cleanup(s.Close)
	for i, file := range []string{"media-rss.xml", "media-atom.xml"} {
		record, err := saveFeed(ctx, db, 0, feedEdit{URL: fmt.Sprintf("http://publisher.example.org/feed%d", i)})
		if err != nil {
			t.Fatal(err)
		}
		xml, err := os.ReadFile(filepath.Join("testdata", file))
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := parseFeed(xml)
		if err != nil {
			t.Fatal(err)
		}
		if err := (poller{db: db, now: time.Now}).record(ctx, record.ID, fetched{URL: base}, parsed, nil); err != nil {
			t.Fatal(err)
		}
	}
	before := call[snapshot](t, s, "GET", "/bootstrap", "", 200)
	encoded, _ := json.Marshal(before)
	if len(before.Feeds) != 2 || before.Feeds[0].IconRevision != 1 || before.Feeds[1].IconRevision != 1 {
		t.Fatalf("no declared feed icons: %+v", before.Feeds)
	}
	for _, private := range []string{"inline.png", "art/icon.png", "brand/icon.png", "audio/story.mp3", "/movie.mp4", "content_base", "attachment_url"} {
		if strings.Contains(string(encoded), private) {
			t.Errorf("bootstrap leaked detail/candidate %q", private)
		}
	}
	if len(requests) != 0 {
		t.Fatal("polled or bootstrapped assets")
	}
	for _, tc := range []struct {
		id               int
		base, attachment string
		want             []string
	}{
		{1, "/final/feed.xml", "", []string{"/final/art/direct.jpg"}},
		{2, "/final/feed.xml", "/final/movie/story.mp4", []string{"/final/separate.png", "/final/art/group.png"}},
		{3, "", "/final/audio/story.mp3", []string{"/final/inline.png"}},
		{4, "", "/final/video/movie.mp4", []string{"/final/art/attachment.jpg"}},
	} {
		prefix := "http://publisher.example.org"
		full := func(p string) string {
			if p == "" {
				return ""
			}
			return prefix + p
		}
		path := fmt.Sprintf("/articles/%d", tc.id)
		detail := call[articleDetail](t, s, "GET", path, "", 200)
		if detail.ContentBase != full(tc.base) || detail.Attachment != full(tc.attachment) {
			t.Fatalf("unexpected detail %+v", detail)
		}
		start := len(requests)
		got := call[imageResult](t, s, "POST", path+"/images", `{"fulltext":false}`, 200)
		for i := range tc.want {
			tc.want[i] = full(tc.want[i])
		}
		if !reflect.DeepEqual(requests[start:], tc.want) || len(got.Images) != len(tc.want) || strings.Contains(got.HTML, `src=`) {
			t.Fatalf("image result count %d, HTML %s, requests %v, expected %v", len(got.Images), got.HTML, requests[start:], tc.want)
		}
	}
	// A normal fulltext request may extract markup, but it must not fetch media.
	start := len(requests)
	plain := call[fulltext](t, s, "POST", "/articles/3/fulltext", `{}`, 200)
	if extractions != 1 || len(requests) != start || !strings.Contains(plain.HTML, "River photo") {
		t.Fatalf("ordinary extraction requested subresources: %v", requests)
	}
	// Expire the per-article cooldown in the test via a different handler over the same DB.
	cached := httptest.NewServer(apiWithMedia(db, testOrigin, nil, nil, mediaFetch, mediaFetch, nil, nil))
	defer cached.Close()
	extracted := call[imageResult](t, cached, "POST", "/articles/3/images", `{"fulltext":true}`, 200)
	if len(extracted.Images) != 1 || len(requests) != start+1 || requests[start] != "http://publisher.example.org/redirected/media/river.png" || extracted.Base != plain.Base {
		t.Fatalf("extracted media did not use cached final base: html %s, base %s, requests %v", extracted.HTML, extracted.Base, requests[start:])
	}
	start = len(requests)
	for _, tc := range []struct {
		path, body string
		status     int
	}{
		{"/articles/0/images", `{"fulltext":false}`, 400},
		{"/articles/999/images", `{"fulltext":false}`, 404},
		{"/articles/3/images?url=https://elsewhere.invalid/", `{"fulltext":false}`, 400},
		{"/articles/3/images", `{"fulltext":false,"url":"https://elsewhere.invalid/"}`, 400},
		{"/articles/3/images", `{"fulltext":true,"fulltext":false}`, 400},
		{"/articles/3/images", `{"fulltext":null}`, 400},
		{"/articles/3/images", `{}`, 400},
	} {
		call[any](t, s, "POST", tc.path, tc.body, tc.status)
	}
	if len(requests) != start {
		t.Fatal("invalid requests started media fetches")
	}
	after := call[snapshot](t, s, "GET", "/bootstrap", "", 200)
	if !reflect.DeepEqual(before, after) {
		t.Fatal("media changed reader metadata or cursor")
	}
}

func TestMarkImagesCapsAttemptsAndKeepsPartialResults(t *testing.T) {
	body := `<base href="https://ignored.example.org/"><p>` +
		`<svg><image href="https://ignored.example.org/svg"/></svg><template><img src="template.png"></template>` +
		`<img data-dripfeed-image="0" src="http://127.0.0.1/img" alt="Denied">` +
		`<img src="data:image/png;base64,raw" alt="Data">` +
		`<img srcset="large.png 2x" alt="No src">` +
		`<img src="one.png" alt="First"><img src="one.png#dup" alt="Repeated">` +
		`<img src="two.png" alt="Failed"><img src="three.jpg" alt="Third">` +
		`<img src="four.png" alt="Over quota"></p>`
	pngFixture := fixtureRaster(t, 20, 10, "image/png")
	jpgFixture := fixtureRaster(t, 20, 10, "image/jpeg")
	var calls []string
	fetch := func(_ context.Context, raw string, _ validators) (fetched, error) {
		calls = append(calls, raw)
		switch {
		case strings.HasSuffix(raw, "/one.png"):
			return fetched{Body: pngFixture, ContentType: "image/png"}, nil
		case strings.HasSuffix(raw, "/three.jpg"):
			return fetched{Body: jpgFixture, ContentType: "image/jpeg"}, nil
		default:
			return fetched{}, errImageBusy
		}
	}
	base := "http://publisher.example.org/section/"
	result, err := markImages(context.Background(), fetch, fulltext{HTML: body, Base: base + "story"}, base+"one.png")
	if err != nil || len(result.Images) != 2 || !reflect.DeepEqual(calls, []string{base + "one.png", base + "two.png", base + "three.jpg"}) {
		t.Fatalf("unexpected result: %s, %v; requests %v", result.HTML, err, calls)
	}
	if strings.Contains(result.HTML, "src=") || strings.Count(result.HTML, imageSlotAttr) != 2 || strings.Contains(result.HTML, "Attached image") {
		t.Fatalf("invalid slots or duplicate enclosure: %s", result.HTML)
	}
	for _, alt := range []string{"Denied", "Data", "No src", "Repeated", "Failed", "Over quota"} {
		if !strings.Contains(result.HTML, alt) {
			t.Errorf("alt %q missing in %s", alt, result.HTML)
		}
	}
	if _, err := markImages(context.Background(), fetch, fulltext{HTML: `<img src="two.png">`, Base: base}, ""); !errors.Is(err, errImageBusy) {
		t.Fatalf("expected saturation with no images, got %v", err)
	}
}

func TestRasterRejectsOversizeWrongFormatAndOutputAndStripsPublisherData(t *testing.T) {
	pngFixture := fixtureRaster(t, 72, 36, "image/png")
	oversize := bytes.Clone(pngFixture)
	binary.BigEndian.PutUint32(oversize[16:20], 4096)
	binary.BigEndian.PutUint32(oversize[20:24], 4096)
	binary.BigEndian.PutUint32(oversize[29:33], crc32.ChecksumIEEE(oversize[12:29]))
	for _, tc := range []struct {
		name, mime string
		data       []byte
		budget     int
	}{
		{"declared SVG", "image/svg+xml", pngFixture, 1024},
		{"mismatch", "image/jpeg", pngFixture, 1024},
		{"truncated raster", "image/png", pngFixture[:35], 1024},
		{"oversize dimensions", "image/png", oversize, 1024},
		{"oversize wire", "image/png", make([]byte, iconRasterProfile.input+1), 1024},
		{"oversize result", "image/png", pngFixture, 32},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fetch := func(context.Context, string, validators) (fetched, error) {
				return fetched{Body: tc.data, ContentType: tc.mime}, nil
			}
			if asset, _ := fetchRaster(context.Background(), fetch, "stored", iconRasterProfile, tc.budget); len(asset.Data) != 0 {
				t.Fatalf("accepted %s as %s", tc.name, asset.MIME)
			}
		})
	}
	ctx := context.Background()
	fetch := func(context.Context, string, validators) (fetched, error) {
		return fetched{Body: append(pngFixture, []byte("publisher-canary")...), ContentType: "image/png"}, nil
	}
	a, _ := fetchRaster(ctx, fetch, "stored", iconRasterProfile, iconRasterProfile.output)
	c, err := png.DecodeConfig(bytes.NewReader(a.Data))
	if err != nil || a.MIME != "image/png" || c.Width != 48 || c.Height != 24 || bytes.Contains(a.Data, []byte("publisher-canary")) || bytes.Equal(a.Data, pngFixture) {
		t.Fatalf("invalid generated raster: %dx%d, %s, %v", c.Width, c.Height, a.MIME, err)
	}
}

func TestImageProfileUsesCheckedRedirectHeadersMIMEAndByteBudget(t *testing.T) {
	const host = "http://publisher.example.org/"
	pngFixture := fixtureRaster(t, 1, 1, "image/png")
	lookup := func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
	}
	for _, tc := range []struct {
		path, header, data string
		ok                 bool
	}{
		{"redirect", "Content-Type: image/png\r\n", string(pngFixture), true},
		{"app", "", "", false},
		{"local", "", "", false},
		{"invalid", "Content-Type: image/svg+xml\r\n", "<svg/>", false},
		{"encoded", "Content-Type: image/png\r\nContent-Encoding: gzip\r\n", "datum", false},
		{"large", "Content-Type: image/png\r\n", strings.Repeat("x", iconRasterProfile.input+1), false},
	} {
		t.Run(tc.path, func(t *testing.T) {
			var requests atomic.Int32
			fetch := imageFetcher(lookup, pipeHTTP(t, func(address string, req *http.Request) string {
				requests.Add(1)
				if req.Header.Get("Accept") != "image/png, image/jpeg" || req.Header.Get("Accept-Encoding") != "identity" || req.Method != "GET" || address != "8.8.8.8:80" {
					t.Errorf("unexpected request %s %v", address, req)
				}
				for _, h := range []string{"Authorization", "Cookie", "Referer", "If-None-Match", "If-Modified-Since", "Origin"} {
					if req.Header.Get(h) != "" {
						t.Errorf("outbound %s header: %s", h, req.Header.Get(h))
					}
				}
				switch req.URL.Path {
				case "/redirect":
					return "HTTP/1.0 302 Found\r\nLocation: http://cdn.example.org/image\r\nSet-Cookie: secret=canary\r\n\r\n"
				case "/app":
					return "HTTP/1.0 302 Found\r\nLocation: http://READER.example.org./api/v1/bootstrap\r\n\r\n"
				case "/local":
					return "HTTP/1.0 302 Found\r\nLocation: http://127.0.0.1/\r\n\r\n"
				}
				return "HTTP/1.0 200 OK\r\n" + tc.header + "\r\n" + tc.data
			}), testOrigin, iconRasterProfile, make(chan struct{}, 1))
			result, err := fetch(context.Background(), host+tc.path+"?private=canary", validators{ETag: "secret", LastModified: "secret"})
			if tc.ok && (err != nil || !bytes.Equal(result.Body, pngFixture) || requests.Load() != 2 || result.Validators != (validators{})) ||
				!tc.ok && (err == nil || len(result.Body) > 0 || requests.Load() != 1) {
				t.Fatalf("unexpected outcome: error=%v, bytes=%d, dials=%d", err, len(result.Body), requests.Load())
			}
		})
	}
}

func TestIconRouteCoalescesAndCachesPositiveNegativeAndChecksScope(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "icons.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url,icon_url,icon_revision) VALUES
(1, 'http://one.example.org/feed', 'http://one.example.org/a.png', 1),
(2, 'http://two.example.org/feed', 'http://two.example.org/a.png', 1),
(3, 'http://three.example.org/feed', '', 0)`); err != nil {
		t.Fatal(err)
	}
	data := fixtureRaster(t, 100, 100, "image/jpeg")
	var loads atomic.Int32
	entered := make(chan struct{}, 8)
	release := make(chan struct{})
	api := apiWithMedia(db, testOrigin, nil, nil, nil, func(_ context.Context, raw string, _ validators) (fetched, error) {
		loads.Add(1)
		entered <- struct{}{}
		<-release
		if strings.Contains(raw, "two.example.org") {
			return fetched{}, errors.New("publisher unavailable with WWW-Authenticate")
		}
		return fetched{ContentType: "image/jpeg", Body: append(bytes.Clone(data), []byte("PUBLISHER-BYTES")...)}, nil
	}, nil, nil)
	req := func(method, path, site, origin string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/v1/feeds/"+path, nil)
		if site == "duplicate" {
			r.Header["Sec-Fetch-Site"] = []string{"same-origin", "same-origin"}
			site = ""
		}
		if origin == "duplicate" {
			r.Header["Origin"] = []string{testOrigin, testOrigin}
			origin = ""
		}
		if site != "" {
			r.Header.Set("Sec-Fetch-Site", site)
		}
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		r.Header.Set("Authorization", "Basic unwanted-app-credential")
		r.Header.Set("Cookie", "canary=fixture")
		w := httptest.NewRecorder()
		api.ServeHTTP(w, r)
		return w
	}
	for _, tc := range []struct {
		method, path, site, origin string
		status                     int
	}{
		{"GET", "1/icon?revision=1", "", "", 403},
		{"GET", "1/icon?revision=1", "none", "", 403},
		{"GET", "1/icon?revision=1", "cross-site", testOrigin, 403},
		{"GET", "1/icon?revision=1", "same-site", "", 403},
		{"GET", "1/icon?revision=1", "same-origin", "https://different.example.org", 403},
		{"GET", "1/icon?revision=1", "duplicate", testOrigin, 403},
		{"GET", "1/icon?revision=1", "same-origin", "duplicate", 403},
		{"GET", "0/icon?revision=1", "same-origin", "", 400},
		{"GET", "1/icon", "same-origin", "", 400},
		{"GET", "1/icon?revision=0", "same-origin", "", 400},
		{"GET", "1/icon?revision=1&revision=2", "same-origin", "", 400},
		{"GET", "1/icon?revision=1&url=x", "same-origin", "", 400},
		{"GET", "1/icon?revision=2", "same-origin", "", 404},
		{"GET", "3/icon?revision=1", "same-origin", "", 404},
		{"HEAD", "1/icon?revision=1", "", "", 405},
	} {
		if got := req(tc.method, tc.path, tc.site, tc.origin); got.Code != tc.status || got.Header().Get("Cross-Origin-Resource-Policy") != "same-origin" {
			t.Errorf("guard %v returned %d %v", tc, got.Code, got.Header())
		}
	}
	if loads.Load() != 0 {
		t.Fatal("guard started publisher work")
	}
	done := make(chan *httptest.ResponseRecorder, 2)
	go func() { done <- req("GET", "1/icon?revision=1", "same-origin", "") }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("fixture fetch didn't start")
	}
	go func() { done <- req("GET", "1/icon?revision=1", "", testOrigin) }()
	close(release)
	for range 2 {
		got := <-done
		shape, err := jpeg.DecodeConfig(got.Body)
		if got.Code != 200 || err != nil || shape.Width != 48 || got.Header().Get("Content-Type") != "image/jpeg" ||
			got.Header().Get("Cache-Control") != "no-store" || got.Header().Get("X-Content-Type-Options") != "nosniff" ||
			got.Header().Get("Set-Cookie") != "" || bytes.Contains(got.Body.Bytes(), []byte("PUBLISHER-BYTES")) {
			t.Fatalf("invalid icon %d, %v, %v, %v", got.Code, got.Header(), shape, err)
		}
	}
	for range 2 {
		got := req("GET", "2/icon?revision=1", "same-origin", "")
		body, _ := io.ReadAll(got.Body)
		if got.Code != 404 || strings.Contains(string(body), "WWW-Authenticate") {
			t.Fatalf("invalid negative response: %d %s", got.Code, body)
		}
	}
	if loads.Load() != 2 {
		t.Fatalf("unexpected loads: %d", loads.Load())
	}
	// The same URL can be current again after an intervening revision.
	if _, err := db.Exec(`UPDATE feeds SET icon_revision=3 WHERE id<=2`); err != nil {
		t.Fatal(err)
	}
	if got := req("GET", "1/icon?revision=1", "same-origin", ""); got.Code != 404 || loads.Load() != 2 {
		t.Fatal("stale revision served a cached raster or started a fetch")
	}
	if got := req("GET", "1/icon?revision=3", "", testOrigin); got.Code != 200 || loads.Load() != 3 {
		t.Fatal("updated revision did not invalidate cached raster")
	}
	if got := req("GET", "2/icon?revision=3", "", testOrigin); got.Code != 404 || loads.Load() != 4 {
		t.Fatal("updated revision did not invalidate negative cache")
	}
}

func TestArticleMediaCapsConcurrentWorkAndChecksOwnerAfterFetch(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "media-capacity.sqlite"))
	seedFulltext(t, db, 3)
	if _, err := db.Exec(`UPDATE articles SET content='<p>Excerpt</p><img src="image.png" alt="Image">'`); err != nil {
		t.Fatal(err)
	}
	data := fixtureRaster(t, 20, 10, "image/png")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	s := articleImageService{db: db, active: map[int64]bool{}, recent: map[int64]time.Time{}, fetch: func(ctx context.Context, _ string, _ validators) (fetched, error) {
		started <- struct{}{}
		select {
		case <-release:
			return fetched{ContentType: "image/png", Body: data}, nil
		case <-ctx.Done():
			return fetched{}, ctx.Err()
		}
	}}
	done := make(chan error, 2)
	for _, id := range []int64{1, 2} {
		go func() { _, err := s.get(ctx, id, false); done <- err }()
	}
	for range 2 {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	for _, id := range []int64{1, 3} {
		if _, err := s.get(ctx, id, false); !errors.Is(err, errImageBusy) {
			t.Fatalf("capacity did not bound ID %d: %v", id, err)
		}
	}
	if _, err := db.Exec(`DELETE FROM articles WHERE id=2`); err != nil {
		t.Fatal(err)
	}
	close(release)
	var successes, removed int
	for range 2 {
		switch err := <-done; err {
		case nil:
			successes++
		case errNotFound:
			removed++
		default:
			t.Fatal(err)
		}
	}
	if successes != 1 || removed != 1 {
		t.Fatalf("expected only existing owner to succeed; got %d success, %d not found", successes, removed)
	}
	if _, err := s.get(ctx, 1, false); !errors.Is(err, errImageBusy) {
		t.Fatalf("expected per-article cooldown: %v", err)
	}
}

func TestRasterDeadlinePropagatesToFetch(t *testing.T) {
	p := iconRasterProfile
	p.timeout = 15 * time.Millisecond
	asset, _ := fetchRaster(context.Background(), func(ctx context.Context, _ string, _ validators) (fetched, error) {
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("fetch does not have a deadline")
		}
		<-ctx.Done()
		return fetched{}, ctx.Err()
	}, "stored URL", p, p.output)
	if len(asset.Data) != 0 {
		t.Fatal("deadline returned an asset")
	}
}

func TestFeedIconDiscoveryDoesNotScrapeDescriptions(t *testing.T) {
	parsed, err := parseFeed([]byte(`<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
<title>Without declared channel image</title><description><![CDATA[<img src="https://cdn.example.org/pixel.png">]]></description>
<itunes:image href="art/podcast.png"/></channel></rss>`))
	if err != nil || parsed.Image != nil {
		t.Fatalf("unexpected RSS icon candidate: %+v (%v)", parsed, err)
	}
	parsed, err = parseFeed([]byte(`<feed xmlns="http://www.w3.org/2005/Atom">
<title>Declared logo</title><id>urn:feed:logo</id><logo>brand/logo.png</logo></feed>`))
	if err != nil || parsed.Image == nil || parsed.Image.URL != "brand/logo.png" {
		t.Fatalf("expected Atom logo: %+v (%v)", parsed, err)
	}
}

func TestIconRouteRechecksRevisionAndDoesNotCacheSaturation(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "icon-revision.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url,icon_url,icon_revision) VALUES
(1, 'http://one.example.org/feed', 'http://one.example.org/a.png', 1)`); err != nil {
		t.Fatal(err)
	}
	data := fixtureRaster(t, 20, 20, "image/png")
	loads := 0
	api := apiWithMedia(db, testOrigin, nil, nil, nil, func(ctx context.Context, _ string, _ validators) (fetched, error) {
		loads++
		switch loads {
		case 1:
			// The URL returns to its initial value while its request is in flight.
			if _, err := db.ExecContext(ctx, `UPDATE feeds SET icon_revision=3 WHERE id=1`); err != nil {
				t.Fatal(err)
			}
		case 2:
			return fetched{}, errImageBusy
		}
		return fetched{ContentType: "image/png", Body: data}, nil
	}, nil, nil)
	for _, tc := range []struct{ revision, status, loads int }{
		{1, 404, 1}, {1, 404, 1}, {3, 503, 2}, {3, 200, 3}, {3, 200, 3},
	} {
		r := httptest.NewRequest("GET", fmt.Sprintf("/api/v1/feeds/1/icon?revision=%d", tc.revision), nil)
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		w := httptest.NewRecorder()
		api.ServeHTTP(w, r)
		if w.Code != tc.status || loads != tc.loads {
			t.Fatalf("rev %d: status %d, loads %d (wanted %d, %d)", tc.revision, w.Code, loads, tc.status, tc.loads)
		}
	}
}
