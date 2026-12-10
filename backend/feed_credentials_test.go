package main

import (
	"bytes"
	"context"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testFeedUser = "feed-user-fixture-5df"
const testFeedPass = "feed-pass-fixture-92c"

func testKey(t *testing.T) (string, cipher.AEAD) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "service.key")
	key := make([]byte, 32)
	rand.Read(key)
	if err := os.WriteFile(path, key, 0600); err != nil {
		t.Fatal(err)
	}
	aead, err := loadFeedKey(path)
	if err != nil {
		t.Fatal(err)
	}
	return path, aead
}

func TestFeedKeyFilePolicy(t *testing.T) {
	path, _ := testKey(t)
	for _, bad := range []string{"", path + ".missing", filepath.Dir(path)} {
		if aead, err := loadFeedKey(bad); aead != nil || err != errFeedKeyUnavailable {
			t.Fatal("missing or non-regular key accepted")
		}
	}
	if err := os.Chmod(path, 0640); err != nil {
		t.Fatal(err)
	}
	if aead, err := loadFeedKey(path); aead != nil || err != errFeedKeyUnavailable {
		t.Fatal("group-readable key accepted")
	}
	if err := os.Chmod(path, 0400); err != nil {
		t.Fatal(err)
	}
	if _, err := loadFeedKey(path); err != nil {
		t.Fatal("owner-read-only key rejected")
	}
	for _, n := range []int{0, 31, 33, 256} {
		wrongSize := filepath.Join(t.TempDir(), "wrong-size")
		if err := os.WriteFile(wrongSize, make([]byte, n), 0600); err != nil {
			t.Fatal(err)
		}
		if aead, err := loadFeedKey(wrongSize); aead != nil || err != errFeedKeyUnavailable {
			t.Fatalf("accepted key of length %d", n)
		}
	}
}

func serveFixture(t *testing.T, api http.Handler, method, path, body string, want int) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, "/api/v1"+path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", testOrigin)
	// Deliberately not stripped here, unlike at Caddy. It must never be used
	// as the feed pair (even if proxy stripping were misconfigured).
	r.SetBasicAuth("browser-user-fixture", "browser-pass-fixture")
	w := httptest.NewRecorder()
	api.ServeHTTP(w, r)
	if w.Code != want || w.Header().Get("WWW-Authenticate") != "" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%s %s: got status %d, wanted %d; missing or unexpected security headers", method, path, w.Code, want)
	}
	return w
}

func TestStrictFeedCredentials(t *testing.T) {
	_, key := testKey(t)
	db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
	api := newAPI(db, testOrigin, key)
	for _, body := range []string{
		`null`, `[]`, `true`, `"x"`, `{}`, `{"password":""}`, `{"username":"user"}`,
		`{"username":"user","password":null}`, `{"username":"user","password":false}`,
		`{"username":0,"password":"pass"}`, `{"username":null,"password":"pass"}`,
		`{"username":"user","password":"pass","header":"anything"}`,
		`{"Username":"user","password":"pass"}`,
		`{"username":"user","usernam\u0065":"y","password":"pass"}`,
		`{"username":"user","password":"pass","password":"z"}`,
		`{"username":"","password":"pass"}`, `{"username":"U\u003aN","password":"pass"}`,
		`{"username":"user\u007f","password":"pass"}`, `{"username":"user","password":"\u0085"}`,
		`{"username":"user","password":"\r\n"}`, `{"username":"user\ud800","password":"pass"}`,
		`{"username":"user\udc00","password":"pass"}`, `{"username":"user","password":"\ud800\u1000"}`,
		fmt.Sprintf(`{"username":%q,"password":""}`, strings.Repeat("é", 129)),
		fmt.Sprintf(`{"username":"user","password":%q}`, strings.Repeat("a", 1025)),
		fmt.Sprintf(`{"username":"user","password":%q}`, strings.Repeat("a", 8<<10)),
	} {
		serveFixture(t, api, "POST", "/feeds", fmt.Sprintf(`{"url":%q,"credentials":%s}`, rssURL, body), 400)
	}
	pair := `,"credentials":{"username":"user","password":""}`
	for _, u := range []string{"http://news.example.org/rss", "https://user:pass@news.example.org/rss"} {
		serveFixture(t, api, "POST", "/feeds", fmt.Sprintf(`{"url":%q%s}`, u, pair), 400)
	}
	serveFixture(t, api, "POST", "/feeds?username=user", fmt.Sprintf(`{"url":%q%s}`, rssURL, pair), 400)
	serveFixture(t, api, "POST", "/feeds", fmt.Sprintf(`{"url":%q%s%s}`, rssURL, pair, pair), 400)
	if got := serveFixture(t, api, "GET", "/feeds", "", 200).Body.String(); got != "[]\n" {
		t.Fatal("a rejected request created a subscription")
	}
	serveFixture(t, api, "POST", "/feeds", fmt.Sprintf(`{"url":%q%s}`, rssURL, pair), 201)
	serveFixture(t, api, "PATCH", "/feeds/1", `{"credentials":{"username":"new","password":""}}`, 400)
	serveFixture(t, api, "POST", "/feeds", fmt.Sprintf(`{"url":%q,"credentials":{"username":"\ud83d\ude00\ufffd","password":%q}}`, atomURL, strings.Repeat("x", 1024)), 201)
}

func TestProtectedFeedCreateRejectsWrongKeyAfterRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "reader.sqlite")
	keyFile, key := testKey(t)
	db := dbForTest(t, path)
	protected := func(raw string) string {
		return fmt.Sprintf(`{"url":%q,"credentials":{"username":%q,"password":%q}}`, raw, testFeedUser, testFeedPass)
	}
	serveFixture(t, newAPI(db, testOrigin, key), "POST", "/feeds", protected(rssURL), 201)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	reopened := dbForTest(t, path)
	_, wrongKey := testKey(t) // Independently generated, mode-correct 32-byte key file.
	api := newAPI(reopened, testOrigin, wrongKey)
	serveFixture(t, api, "POST", "/feeds", protected(atomURL), 503)
	var feeds, pairs, changes int
	if err := reopened.QueryRow(`SELECT (SELECT count(*) FROM feeds),
(SELECT count(*) FROM feed_credentials), (SELECT count(*) FROM changes)`).Scan(&feeds, &pairs, &changes); err != nil {
		t.Fatal(err)
	}
	if feeds != 1 || pairs != 1 || changes != 1 {
		t.Fatalf("wrong-key create changed durable state: %d feeds, %d pairs, %d changes", feeds, pairs, changes)
	}
	serveFixture(t, api, "POST", "/feeds", `{"url":"http://public.example.org/rss"}`, 201)
	serveFixture(t, api, "GET", "/feeds", "", 200)
	if err := reopened.Close(); err != nil {
		t.Fatal(err)
	}

	restored := dbForTest(t, path)
	key, err := loadFeedKey(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	serveFixture(t, newAPI(restored, testOrigin, key), "POST", "/feeds", protected(atomURL), 201)
}

func TestPrivatePollUsesQueryFreeArticleBase(t *testing.T) {
	const body = `<rss version="2.0"><channel><title>News</title>
<item><title>Fragment</title><link>#story</link></item>
<item><title>Relative path</title><link>news</link></item>
<item><title>Explicit query</title><link>?edition=2</link></item>
</channel></rss>`
	const finalURL = "https://news.example.org/redirected/feed.xml?upstream=fixture-only"
	for _, private := range []bool{true, false} {
		t.Run(fmt.Sprintf("private=%t", private), func(t *testing.T) {
			_, key := testKey(t)
			db := dbForTest(t, filepath.Join(t.TempDir(), "reader.sqlite"))
			api := newAPI(db, testOrigin, key)
			create := `{"url":"` + rssURL + `"}`
			if private {
				create = `{"url":"` + rssURL + `","credentials":{"username":"fixture","password":""}}`
			}
			serveFixture(t, api, "POST", "/feeds", create, 201)
			final, err := url.Parse(finalURL)
			if err != nil {
				t.Fatal(err)
			}
			response := fetched{Body: []byte(body), URL: final}
			p := poller{db: db, now: time.Now, feedKey: key,
				fetch:        func(context.Context, string, validators) (fetched, error) { return response, nil },
				fetchPrivate: func(context.Context, string, feedCredentials) (fetched, error) { return response, nil },
			}
			if err := p.once(context.Background()); err != nil {
				t.Fatal(err)
			}
			fragment := finalURL + "#story"
			if private {
				fragment = "https://news.example.org/redirected/feed.xml#story"
			}
			for _, route := range []string{"/articles", "/changes?after=0"} {
				out := serveFixture(t, api, "GET", route, "", 200).Body.String()
				for _, want := range []string{fragment, "https://news.example.org/redirected/news", "https://news.example.org/redirected/feed.xml?edition=2"} {
					if !strings.Contains(out, `"url":"`+want+`"`) {
						t.Errorf("%s missing resolved article URL %s", route, want)
					}
				}
				if private && strings.Contains(out, "fixture-only") {
					t.Errorf("%s contains the upstream query canary", route)
				}
			}
			if final.String() != finalURL {
				t.Fatal("ingestion mutated the original fetch URL")
			}
		})
	}
}

func TestFeedCredentialsMigrationRestartAndArtifacts(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "reader.sqlite")
	// Create genuine v1 data before the new openDB runs its migration.
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := old.Exec(schema + `INSERT INTO feeds(url,title) VALUES ('http://public.example.org/rss','Old public feed');`); err != nil {
		old.Close()
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	keyFile, key := testKey(t)
	db := dbForTest(t, path)
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 6 {
		t.Fatalf("expected schema version 5, got %d: %v", version, err)
	}
	var logs bytes.Buffer
	logger := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(logger)
	body := fmt.Sprintf(`{"url":%q,"credentials":{"username":%q,"password":%q}}`, rssURL, testFeedUser, testFeedPass)
	noKey := newAPI(db, testOrigin, nil)
	serveFixture(t, noKey, "POST", "/feeds", body, 503)
	serveFixture(t, noKey, "POST", "/feeds", `{"url":"https://public.example.org/atom"}`, 201)
	api := newAPI(db, testOrigin, key)
	secret := feedCredentials{testFeedUser, testFeedPass}
	forbidden := []string{testFeedUser, testFeedPass, base64.StdEncoding.EncodeToString([]byte(testFeedUser + ":" + testFeedPass)), "browser-user-fixture", "browser-pass-fixture"}
	assertAbsent := func(data string, where string) {
		t.Helper()
		for _, token := range forbidden {
			if strings.Contains(data, token) {
				t.Fatalf("credential material found in %s", where)
			}
		}
	}
	created := serveFixture(t, api, "POST", "/feeds", body, 201)
	serveFixture(t, api, "POST", "/feeds", body, 409)
	assertAbsent(created.Body.String(), "creation output")
	var sealed []byte
	if err := db.QueryRow(`SELECT sealed FROM feed_credentials WHERE feed_id=3`).Scan(&sealed); err != nil {
		t.Fatal(err)
	}
	assertAbsent(string(sealed), "encrypted row")
	if bytes.Equal(sealed, secret.seal(key, 3, rssURL)) {
		t.Fatal("same plaintext reused ciphertext")
	}
	for _, other := range []struct {
		id  int64
		url string
	}{{2, rssURL}, {3, atomURL}} {
		if _, err := openFeedCredentials(key, other.id, other.url, sealed); err == nil {
			t.Fatal("ciphertext accepted for a different subscription")
		}
	}
	if _, err := openFeedCredentials(key, 3, rssURL, nil); err == nil {
		t.Fatal("empty ciphertext accepted")
	}
	forbidden = append(forbidden, base64.StdEncoding.EncodeToString(sealed), hex.EncodeToString(sealed))
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	reopened := dbForTest(t, path)
	now := time.Unix(1_800_000_000, 0)
	var privateCalls, publicCalls int
	p := poller{db: reopened, now: func() time.Time { return now },
		fetch: func(_ context.Context, raw string, _ validators) (fetched, error) {
			if raw == rssURL {
				t.Fatal("private feed fell back to an anonymous request")
			}
			publicCalls++
			u, _ := url.Parse(raw)
			return fetched{Body: []byte(atomFixture), URL: u}, nil
		},
		fetchPrivate: func(_ context.Context, raw string, c feedCredentials) (fetched, error) {
			if raw != rssURL || c != secret {
				t.Fatal("private fetch did not use its configured pair")
			}
			privateCalls++
			switch privateCalls {
			case 1:
				return fetched{}, fmt.Errorf("upstream challenge %s: %w", testFeedPass, errFeedAuthRejected)
			case 2:
				return fetched{}, fmt.Errorf("upstream error %s", testFeedUser)
			case 3:
				return fetched{}, fmt.Errorf("upstream error %s: %w", testFeedPass, feedHTTPStatus(429))
			default:
				u, _ := url.Parse(raw)
				return fetched{Body: []byte(rssFixture), URL: u, Validators: validators{ETag: testFeedPass}}, nil
			}
		},
	}
	api = newAPI(reopened, testOrigin, key)
	checkPoll := func(wantStatus string, wantNext time.Duration, wantPublic, wantPrivate int) {
		t.Helper()
		if err := p.once(ctx); err != nil {
			t.Fatal(err)
		}
		var status, etag string
		var next int64
		if err := reopened.QueryRow(`SELECT poll_error,next_poll,etag FROM feeds WHERE id=3`).Scan(&status, &next, &etag); err != nil {
			t.Fatal(err)
		}
		if status != wantStatus || next != now.Add(wantNext).Unix() || privateCalls != wantPrivate || publicCalls != wantPublic || etag != "" {
			t.Fatalf("unexpected poll outcome: next=%d public calls=%d private calls=%d status matched=%t no validator=%t",
				next, publicCalls, privateCalls, status == wantStatus, etag == "")
		}
		now = now.Add(wantNext)
	}
	checkPoll(errFeedKeyUnavailable.Error(), time.Minute, 2, 0)
	_, p.feedKey = testKey(t) // Valid file, wrong key. No network for the private feed.
	checkPoll(errFeedKeyUnavailable.Error(), 2*time.Minute, 2, 0)
	p.feedKey, err = loadFeedKey(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	checkPoll(errFeedAuthRejected.Error(), 4*time.Minute, 2, 1)
	checkPoll("private feed request failed", 8*time.Minute, 2, 2)
	checkPoll("feed returned HTTP 429", 16*time.Minute, 2, 3)
	checkPoll("", pollInterval, 2, 4)
	for _, route := range []string{"/feeds", "/bootstrap", "/changes?after=0", "/articles", "/articles/4"} {
		result := serveFixture(t, api, "GET", route, "", 200)
		assertAbsent(result.Body.String(), route)
		for _, internal := range []string{`"credentials"`, `"username"`, `"password"`, `"sealed"`} {
			if strings.Contains(result.Body.String(), internal) {
				t.Fatal("private schema leaked into API")
			}
		}
	}
	serveFixture(t, api, "DELETE", "/feeds/3", "", 204)
	var count int
	if err := reopened.QueryRow(`SELECT count(*) FROM feed_credentials`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("credential row did not cascade: %v", err)
	}
	assertAbsent(logs.String(), "server logs")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	assertAbsent(string(raw), "SQLite file")
}
