package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func playbackMP3() []byte {
	// Two synthetic 128 kbps, 44.1 kHz Layer III frames.
	frame := make([]byte, 417)
	copy(frame, []byte{0xff, 0xfb, 0x90, 0xc0})
	return bytes.Repeat(frame, 2)
}

func playbackBox(kind string, payload []byte) []byte {
	box := binary.BigEndian.AppendUint32(nil, uint32(8+len(payload)))
	return append(append(box, kind...), payload...)
}

func TestPlaybackSignatures(t *testing.T) {
	mp3 := playbackMP3()
	id3 := []byte{'I', 'D', '3', 4, 0, 0, 0, 0, 0, 0}
	ftyp := playbackBox("ftyp", []byte("isom\x00\x00\x00\x00isom"))
	mdat := playbackBox("mdat", []byte{1})
	track := playbackBox("trak", playbackBox("free", nil))
	stub := bytes.Join([][]byte{ftyp, mdat, playbackBox("moov", track)}, nil)
	mp4, err := os.ReadFile("testdata/playback.mp4") // Also decoded by Chromium in the native smoke.
	if err != nil {
		t.Fatal(err)
	}
	position := func(kind string) int {
		t.Helper()
		i := bytes.Index(mp4, []byte(kind))
		if i < 4 {
			t.Fatalf("fixture does not contain a %s box", kind)
		}
		return i
	}
	change := func(kind string, offset int, field string) []byte {
		b := bytes.Clone(mp4)
		copy(b[position(kind)+offset:], field)
		return b
	}
	withMovieExtends := append(bytes.Clone(mp4), playbackBox("mvex", nil)...)
	movie := position("moov") - 4 // Fixture has a trailing movie box.
	binary.BigEndian.PutUint32(withMovieExtends[movie:], uint32(len(withMovieExtends)-movie))
	for _, tc := range []struct {
		name, kind string
		body       []byte
		ok         bool
	}{
		{"mp3", "audio/mpeg", mp3, true},
		{"id3 then frames", "audio/mpeg", append(bytes.Clone(id3), mp3...), true},
		{"only id3", "audio/mpeg", id3, false},
		{"single frame", "audio/mpeg", mp3[:417], false},
		{"truncated frame", "audio/mpeg", mp3[:len(mp3)-1], false},
		{"spoofed document", "audio/mpeg", []byte("<svg></svg>"), false},
		{"real MP4 trailing index", "video/mp4", mp4, true},
		{"empty track stub", "video/mp4", stub, false},
		{"truncated index", "video/mp4", mp4[:len(mp4)-1], false},
		{"ftyp only", "video/mp4", ftyp, false},
		{"fragmented movie", "video/mp4", withMovieExtends, false},
		{"fragment box", "video/mp4", append(bytes.Clone(mp4), playbackBox("moof", nil)...), false},
		{"short nested box", "video/mp4", change("minf", -4, "\x00\x00\x00\x07"), false},
		{"missing sample description", "video/mp4", change("stsd", 0, "free"), false},
		{"missing data reference", "video/mp4", change("dref", 0, "free"), false},
		{"reference not marked self-contained", "video/mp4", change("url ", 4, "\x00\x00\x00\x00"), false},
		{"sample description references missing entry", "video/mp4", change("stsd", 26, "\x00\x02"), false},
		{"empty sample table", "video/mp4", change("stsz", 12, "\x00\x00\x00\x00"), false},
		{"inconsistent timing count", "video/mp4", change("stts", 12, "\x00\x00\x00\x01"), false},
		{"chunk in header", "video/mp4", change("stco", 12, "\x00\x00\x00\x08"), false},
		{"chunk runs past mdat", "video/mp4", change("stsz", 16, "\x00\x00\x10\x00"), false},
		{"overflow box", "video/mp4", append(bytes.Clone(mp4), []byte("\x00\x00\x00\x01free\xff\xff\xff\xff\xff\xff\xff\xff")...), false},
		{"wrong MIME", "application/octet-stream", mp4, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := playbackSignature(context.Background(), tc.kind, tc.body); got != tc.ok {
				t.Fatalf("accepted = %v, want %v", got, tc.ok)
			}
		})
	}
}

func TestPlaybackCompleteBody(t *testing.T) {
	for _, tc := range []struct{ size, declared, read, success int }{
		{9, 9, 9, 9}, {8, -1, 8, 8}, {16, -1, 16, 16},
		{0, 0, 0, 0}, {55, -1, 17, 0}, {20, 20, 0, 0}, {8, 10, 8, 0}, {16, 10, 11, 0},
	} {
		body := bytes.NewReader(make([]byte, tc.size))
		b, err := readCompleteBody(body, int64(tc.declared), 16)
		if len(b) != tc.success || (err == nil) != (tc.success != 0) || tc.size-body.Len() != tc.read {
			t.Fatalf("case %+v: got %d bytes, read %d, err %v", tc, len(b), tc.size-body.Len(), err)
		}
	}
}

const playbackPath = "/api/v1/articles/1/playback"
const storedMedia = "https://media.example.org/track?fixture=secret"

func playbackRequest(method, path, body string, headers http.Header) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Origin", testOrigin)
	r.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		r.Header[k] = v
	}
	return r
}

func TestPlaybackRouteAdmissionAndOwnership(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "playback.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url) VALUES(1,'https://feed.example.org/rss')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO articles(id,feed_id,item_key,title,url,content,attachment_url) VALUES
		(1,1,'media','Media','','',?), (2,1,'markup','Markup','','<video src="https://media.example.org/raw"></video>','')`, storedMedia); err != nil {
		t.Fatal(err)
	}
	loads := 0
	fetch := func(ctx context.Context, raw string, v validators) (fetched, error) {
		loads++
		d, ok := ctx.Deadline()
		if raw != storedMedia || v != (validators{}) || !ok || time.Until(d) > 6*time.Second {
			t.Errorf("wrong candidate, validators or deadline: %v %v %v", raw, v, d)
		}
		if loads == 2 {
			if _, err := db.Exec(`UPDATE articles SET attachment_url='https://media.example.org/changed' WHERE id=1`); err != nil {
				t.Fatal(err)
			}
		}
		return fetched{Body: playbackMP3(), ContentType: "audio/mpeg"}, nil
	}
	api := apiWithMedia(db, testOrigin, nil, nil, nil, nil, fetch, nil)
	for _, tc := range []struct {
		name, method, path, body string
		headers                  http.Header
		want                     int
	}{
		{"get", "GET", playbackPath, "", nil, 405},
		{"head", "HEAD", playbackPath, "", nil, 405},
		{"options", "OPTIONS", playbackPath, "", nil, 405},
		{"missing origin despite metadata", "POST", playbackPath, `{}`, http.Header{"Origin": nil, "Sec-Fetch-Site": {"same-origin"}}, 403},
		{"null origin", "POST", playbackPath, `{}`, http.Header{"Origin": {"null"}}, 403},
		{"wrong port", "POST", playbackPath, `{}`, http.Header{"Origin": {testOrigin + ":8043"}}, 403},
		{"duplicate origin", "POST", playbackPath, `{}`, http.Header{"Origin": {testOrigin, testOrigin}}, 403},
		{"same-site conflict", "POST", playbackPath, `{}`, http.Header{"Sec-Fetch-Site": {"same-site"}}, 403},
		{"duplicate mode", "POST", playbackPath, `{}`, http.Header{"Sec-Fetch-Mode": {"same-origin", "same-origin"}}, 403},
		{"bad destination", "POST", playbackPath, `{}`, http.Header{"Sec-Fetch-Dest": {"video"}}, 403},
		{"leading zero", "POST", "/api/v1/articles/01/playback", `{}`, nil, 400},
		{"escaped digit", "POST", "/api/v1/articles/%31/playback", `{}`, nil, 400},
		{"bare query", "POST", playbackPath + "?", `{}`, nil, 400},
		{"query URL", "POST", playbackPath + "?url=ignored", `{}`, nil, 400},
		{"body URL", "POST", playbackPath, `{"url":"https://media.example.org/raw"}`, nil, 400},
		{"empty body", "POST", playbackPath, "", nil, 400},
		{"range", "POST", playbackPath, `{}`, http.Header{"Range": {"bytes=0-"}}, 400},
		{"if-range", "POST", playbackPath, `{}`, http.Header{"If-Range": {`"tag"`}}, 400},
		{"raw markup only", "POST", "/api/v1/articles/2/playback", `{}`, nil, 404},
		{"missing article", "POST", "/api/v1/articles/99/playback", `{}`, nil, 404},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			api.ServeHTTP(w, playbackRequest(tc.method, tc.path, tc.body, tc.headers))
			if w.Code != tc.want || loads != 0 {
				t.Fatalf("got %d (want %d), publisher calls %d", w.Code, tc.want, loads)
			}
		})
	}
	w := httptest.NewRecorder()
	apiWithMedia(db, "", nil, nil, nil, nil, fetch, nil).ServeHTTP(w, playbackRequest("POST", playbackPath, `{}`, nil))
	if w.Code != 403 || loads != 0 {
		t.Fatalf("accepted with no origin configured: %d", w.Code)
	}
	w = httptest.NewRecorder()
	api.ServeHTTP(w, playbackRequest("POST", playbackPath, `{}`, http.Header{
		"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"same-origin"}, "Sec-Fetch-Dest": {"empty"},
		"Cookie": {"fixture=reader-cookie"}, "Authorization": {"Basic fixture"},
	}))
	want := http.Header{
		"Cache-Control": {"no-store"}, "X-Content-Type-Options": {"nosniff"},
		"Content-Type": {"audio/mpeg"}, "Content-Length": {"834"},
		"Cross-Origin-Resource-Policy": {"same-origin"}, "Content-Disposition": {"attachment"},
		"Content-Security-Policy": {"sandbox; default-src 'none'"},
	}
	if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), playbackMP3()) || !reflect.DeepEqual(w.Header(), want) {
		t.Fatalf("bad binary reply: status %d, length %d, headers %v", w.Code, w.Body.Len(), w.Header())
	}
	w = httptest.NewRecorder()
	api.ServeHTTP(w, playbackRequest("POST", playbackPath, `{}`, nil))
	if w.Code != 404 || loads != 2 || strings.Contains(w.Body.String(), "secret") {
		t.Fatalf("stale candidate status %d, loads %d, reply %s", w.Code, loads, w.Body)
	}
}

type playbackTransport func(*http.Request) (*http.Response, error)

func (f playbackTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestPlaybackTransportPolicy(t *testing.T) {
	for _, tc := range []struct {
		name, initial, target string
		status                int
		extra                 http.Header
		hops                  int
		ok                    bool
	}{
		{"https redirect", storedMedia, "https://cdn.example.org/second", 200, http.Header{"Set-Cookie": {"publisher=secret"}, "Www-Authenticate": {"Basic"}, "Etag": {`"tag"`}}, 2, true},
		{"initial HTTP", "http://media.example.org/track", "", 200, nil, 0, false},
		{"downgrade", storedMedia, "http://cdn.example.org/track", 200, nil, 1, false},
		{"app host", storedMedia, "https://Reader.Example.OrG.:443/secret", 200, nil, 1, false},
		{"wrong port", storedMedia, "https://cdn.example.org:444/track", 200, nil, 1, false},
		{"private mapped literal", storedMedia, "https://[::ffff:192.168.1.1]/track", 200, nil, 1, false},
		{"credentials", storedMedia, "https://user:secret@cdn.example.org/track", 200, nil, 1, false},
		{"partial", storedMedia, "", 206, nil, 1, false},
		{"range header", storedMedia, "", 200, http.Header{"Content-Range": {"bytes 0-833/900"}}, 1, false},
		{"compressed", storedMedia, "", 200, http.Header{"Content-Encoding": {"gzip"}}, 1, false},
		{"duplicate MIME", storedMedia, "", 200, http.Header{"Content-Type": {"audio/mpeg", "audio/mpeg"}}, 1, false},
		{"generic MIME", storedMedia, "", 200, http.Header{"Content-Type": {"application/octet-stream"}}, 1, false},
		{"upstream challenge", storedMedia, "", 401, http.Header{"Www-Authenticate": {"Basic realm=publisher"}}, 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hops := 0
			transport := playbackTransport(func(r *http.Request) (*http.Response, error) {
				hops++
				if r.Method != "GET" || r.URL.Scheme != "https" || !reflect.DeepEqual(r.Header, http.Header{
					"User-Agent": {"Dripfeed/1.0"}, "Accept": {"audio/mpeg, video/mp4"}, "Accept-Encoding": {"identity"},
				}) || (hops > 1 && r.URL.RawQuery != "") {
					t.Errorf("unexpected hop %s, headers %v", r.URL, r.Header)
				}
				if hops == 1 && tc.target != "" {
					return &http.Response{StatusCode: 302, Request: r, Header: http.Header{"Location": {tc.target}, "Set-Cookie": {"fixture=secret"}}, Body: http.NoBody}, nil
				}
				h := http.Header{"Content-Type": {"audio/mpeg"}}
				for k, v := range tc.extra {
					h[k] = v
				}
				return &http.Response{StatusCode: tc.status, Header: h, Request: r, ContentLength: 834, Body: io.NopCloser(bytes.NewReader(playbackMP3()))}, nil
			})
			asset, err := pinnedFetcher(transport, playbackProfile, testOrigin, nil)(context.Background(), tc.initial, validators{ETag: "private", LastModified: "private"})
			if hops != tc.hops || (err == nil) != tc.ok || (tc.ok && (!bytes.Equal(asset.Body, playbackMP3()) || asset.Validators != (validators{}))) {
				t.Fatalf("hops %d, size %d, err %v", hops, len(asset.Body), err)
			}
		})
	}
}

func TestPlaybackUsesCheckedConnectionSetup(t *testing.T) {
	for _, mixed := range []bool{false, true} {
		dials := 0
		lookup := func(_ context.Context, network, host string) ([]netip.Addr, error) {
			if network != "ip" || host != "media.example.org." {
				t.Errorf("unexpected DNS request: %v %v", network, host)
			}
			ips := []netip.Addr{netip.MustParseAddr("2606:4700::1111")}
			if mixed {
				ips = append(ips, netip.MustParseAddr("::ffff:127.0.0.1"))
			}
			return ips, nil
		}
		connect := func(_ context.Context, _, address string) (net.Conn, error) {
			dials++
			if address != "[2606:4700::1111]:443" {
				t.Errorf("non-pinned dial: %s", address)
			}
			return nil, errors.New("synthetic dial failure")
		}
		_, err := resourceFetcher(lookup, connect, playbackProfile, testOrigin, make(chan struct{}, 1))(context.Background(), storedMedia, validators{})
		if err == nil || (mixed && dials != 0) || (!mixed && dials != 1) {
			t.Fatalf("mixed DNS = %v, dials %d, err %v", mixed, dials, err)
		}
	}
}

func TestPlaybackSlotsAndGlobalStartRate(t *testing.T) {
	s := playbackService{}
	now := time.Unix(100, 0)
	if !s.acquire(1, now) || s.acquire(1, now) || !s.acquire(2, now) || s.acquire(3, now) {
		t.Fatal("initial burst or active slot policy violated")
	}
	s.release(1)
	s.release(2)
	if s.acquire(3, now.Add(4999*time.Millisecond)) || !s.acquire(3, now.Add(5*time.Second)) {
		t.Fatal("unexpected global refill")
	}
	s.release(3)
	if s.acquire(4, now.Add(5*time.Second)) || !s.acquire(4, now.Add(10*time.Second)) {
		t.Fatal("global refill granted more than one token per interval")
	}
}

func TestPlaybackCancellationReleasesSlot(t *testing.T) {
	db := dbForTest(t, filepath.Join(t.TempDir(), "playback.sqlite"))
	if _, err := db.Exec(`INSERT INTO feeds(id,url) VALUES(1,'https://feed.example.org/rss');
		INSERT INTO articles(id,feed_id,item_key,title,url,content,attachment_url) VALUES
		(1,1,'media','Media','','','https://media.example.org/track')`); err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{}, 1)
	s := playbackService{db: db, fetch: func(ctx context.Context, _ string, _ validators) (fetched, error) {
		entered <- struct{}{}
		<-ctx.Done()
		return fetched{}, ctx.Err()
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	r := playbackRequest("POST", playbackPath, `{}`, nil).WithContext(ctx)
	r.SetPathValue("id", "1")
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.serve(testOrigin)(w, r)
	}()
	select {
	case <-entered:
	case <-done:
		t.Fatalf("did not start playback: %v", w.Code)
	case <-ctx.Done():
		t.Fatal("timed out waiting for publisher work")
	}
	busy := httptest.NewRecorder()
	duplicate := playbackRequest("POST", playbackPath, `{}`, nil)
	duplicate.SetPathValue("id", "1")
	s.serve(testOrigin)(busy, duplicate)
	if busy.Code != 503 {
		t.Fatalf("in-flight duplicate got %v", busy.Code)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("playback did not stop on cancellation")
	}
	if w.Code != 422 || !s.acquire(1, time.Now()) {
		t.Fatalf("cancelled status %v or slot not released", w.Code)
	}
	s.release(1)
}
