package main

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"testing"
	"time"
)

func TestPollNotBefore(t *testing.T) {
	now := time.Unix(1_800_000_000, 500_000_000).UTC()
	date := func(offset time.Duration) string { return now.Add(offset).Format(http.TimeFormat) }
	for _, tc := range []struct {
		name    string
		status  int
		headers http.Header
		want    int64
	}{
		{"429 delta", 429, http.Header{"Retry-After": {"7200"}}, now.Unix() + 7201},
		{"503 date", 503, http.Header{"Retry-After": {date(24 * time.Hour)}}, now.Unix() + 86400},
		{"past date", 429, http.Header{"Retry-After": {date(-time.Hour)}}, 0},
		{"ambiguous retry", 429, http.Header{"Retry-After": {"30", "7200"}}, 0},
		{"negative retry", 429, http.Header{"Retry-After": {"-5"}}, 0},
		{"overflow is not immediate", 429, http.Header{"Retry-After": {"999999999999999999999999"}}, now.Add(time.Duration(1<<63 - 1)).Add(time.Second - time.Nanosecond).Unix()},
		{"304 cache-control", 304, http.Header{"Cache-Control": {`private, MAX-AGE="7200"`}, "Age": {"120"}}, now.Unix() + 7081},
		{"200 apparent age", 200, http.Header{"Cache-Control": {`max-age=3600`}, "Date": {date(-time.Minute)}}, now.Unix() + 3540},
		{"expiry", 200, http.Header{"Expires": {date(time.Hour)}}, now.Unix() + 3600},
		{"max-age beats expires", 200, http.Header{"Cache-Control": {"max-age=0"}, "Expires": {date(time.Hour)}}, 0},
		{"quoted extension is not a directive", 200, http.Header{"Cache-Control": {`ext="x,max-age=86400,y"`}}, 0},
		{"shared max-age ignored", 200, http.Header{"Cache-Control": {`s-maxage=86400`}}, 0},
		{"no hint", 200, nil, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := pollNotBefore(tc.status, tc.headers, now); got != tc.want {
				t.Fatalf("got %d, want %d", got, tc.want)
			}
		})
	}
}

func TestFeedFetchRetainsTimingOnSuccessAndRateLimit(t *testing.T) {
	for _, tc := range []struct {
		headers                    string
		wantError, wantNotModified bool
	}{
		{"200 OK\r\nCache-Control: max-age=86400", false, false},
		{"304 Not Modified\r\nCache-Control: max-age=86400", false, true},
		{"429 Too Many Requests\r\nRetry-After: 86400", true, false},
		{"503 Service Unavailable\r\nRetry-After: 86400", true, false},
	} {
		f := safeFetcher(nil, pipeHTTP(t, func(_ string, _ *http.Request) string {
			return "HTTP/1.0 " + tc.headers + "\r\nContent-Length: 0\r\n\r\n"
		}))
		before := time.Now()
		got, err := f(context.Background(), "http://8.8.8.8/", validators{ETag: "fixture"})
		if (err != nil) != tc.wantError || got.NotModified != tc.wantNotModified ||
			got.PollNotBefore < before.Add(24*time.Hour).Unix() || got.PollNotBefore > time.Now().Add(24*time.Hour+time.Second).Unix() {
			t.Fatalf("did not retain timing for %q: %+v, %v", tc.headers, got, err)
		}
	}
}

func TestPollSchedulingHonorsPublisherMinimum(t *testing.T) {
	ctx := context.Background()
	db := dbForTest(t, filepath.Join(t.TempDir(), "timing.sqlite"))
	now := time.Unix(1_800_000_000, 0)
	_, key := testKey(t)
	pair := feedCredentials{username: "fixture", password: "fixture"}
	for _, tc := range []struct {
		name       string
		private    bool
		hint, want time.Duration
		err        error
	}{
		{"no publisher hint", false, 0, time.Hour, nil},
		{"short publisher hint", false, 30 * time.Minute, time.Hour, nil},
		{"publisher freshness", false, 4 * time.Hour, 4 * time.Hour, nil},
		{"private Retry-After", true, 24 * time.Hour, 24 * time.Hour, errors.New("synthetic 429")},
		{"backoff floor", false, 5 * time.Second, time.Minute, errors.New("synthetic 429")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			edit := feedEdit{URL: rssURL}
			if tc.private {
				edit.credentials, edit.feedKey = &pair, key
			}
			feed, err := saveFeed(ctx, db, 0, edit)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = deleteFeed(ctx, db, feed.ID) })
			response := fetched{Body: []byte(rssFixture)}
			if tc.hint > 0 {
				response.PollNotBefore = now.Add(tc.hint).Unix()
			}
			p := poller{db: db, now: func() time.Time { return now }, feedKey: key,
				fetch:        func(context.Context, string, validators) (fetched, error) { return response, tc.err },
				fetchPrivate: func(context.Context, string, feedCredentials) (fetched, error) { return response, tc.err }}
			if err := p.once(ctx); err != nil {
				t.Fatal(err)
			}
			var next int64
			if err := db.QueryRow(`SELECT next_poll FROM feeds WHERE id=?`, feed.ID).Scan(&next); err != nil || next != now.Add(tc.want).Unix() {
				t.Fatalf("next_poll=%d, want %d (%v)", next, now.Add(tc.want).Unix(), err)
			}
		})
	}
}
