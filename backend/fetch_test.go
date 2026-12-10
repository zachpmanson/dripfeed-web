package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestFeedURLPolicy(t *testing.T) {
	for _, raw := range []string{
		"ftp://feeds.example.org/", "http://user:pass@feeds.example.org/", "http://feeds.example.org:443/", "https://feeds.example.org:444/",
		"http://feeds.example.org:/", "http://localhost/", "http://dev.localhost/", "http://dev.local/", "http://localhost./",
		"http://127.1.2.3/", "http://127.0.0.1./", "http://[::ffff:127.0.0.1]/", "http://[fe80::1%25en0]/",
		"http://169.254.169.254/latest/", "http://192.168.0.1/", "http://100.64.1.1/", "http://[2001:db8::1]/", "http://[64:ff9b::808:808]/",
		"http://[::ffff:8.8.8.8%25en0]/", "http://[hostname.example.org]/", "http://2606:4700::1111/", "http://8.8.8.8..",
	} {
		if _, err := feedURL(raw); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	for raw, want := range map[string]string{
		"HTTPS://Feeds.Example.ORG.:443/rss?x=1#anchor": "https://feeds.example.org/rss?x=1",
		"http://8.8.4.4:80/?x=1":                        "http://8.8.4.4/?x=1",
		"https://[2606:4700::1111]:443/rss":             "https://[2606:4700::1111]/rss",
	} {
		got, err := feedURL(raw)
		if err != nil || got.String() != want {
			t.Errorf("feedURL(%q) = %v, %v; want %s", raw, got, err, want)
		}
	}
}

func TestPublicIPPolicy(t *testing.T) {
	for _, ip := range strings.Fields(`0.0.0.1 10.0.0.1 100.127.0.1 127.0.0.1 169.254.169.254 172.31.255.255
192.0.0.9 192.0.2.1 192.31.196.1 192.52.193.1 192.88.99.1 192.168.0.1 192.175.48.1 198.19.0.1 198.51.100.1 203.0.113.1 224.1.2.3 240.0.0.1 255.255.255.255
:: ::1 ::ffff:10.0.0.1 64:ff9b::a00:1 100::1 2001::1 2001:2::1 2001:db8::1 2002::1 2620:4f:8000::1 3fff::1 fc00::1 fe80::1 ff00::1`) {
		if publicIP(netip.MustParseAddr(ip)) {
			t.Errorf("accepted non-public address: %s", ip)
		}
	}
	for _, ip := range []string{"8.8.8.8", "1.1.1.1", "::ffff:1.1.1.1", "2606:4700::1111"} {
		if !publicIP(netip.MustParseAddr(ip)) {
			t.Errorf("rejected public address: %s", ip)
		}
	}
}

// A connector that serves plain HTTP over net.Pipe. The policy still sees the
// synthetic DNS addresses and must pass checked IP literals to the connector.
func pipeHTTP(t *testing.T, reply func(string, *http.Request) string) connector {
	t.Helper()
	return pipeHTTPWithTLS(t, nil, reply)
}

func pipeHTTPWithTLS(t *testing.T, config *tls.Config, reply func(string, *http.Request) string) connector {
	t.Helper()
	var wg sync.WaitGroup
	t.Cleanup(wg.Wait)
	return func(_ context.Context, _, address string) (net.Conn, error) {
		client, server := net.Pipe()
		wg.Go(func() {
			defer server.Close()
			_ = server.SetDeadline(time.Now().Add(2 * time.Second))
			conn := server
			if config != nil {
				conn = tls.Server(server, config)
			}
			r, err := http.ReadRequest(bufio.NewReader(conn))
			if err != nil {
				return
			}
			defer r.Body.Close()
			_, _ = io.WriteString(conn, reply(address, r))
		})
		return client, nil
	}
}

func TestFetcherRedirectValidationAndHeaderIsolation(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:8888")
	t.Setenv("NO_PROXY", "")
	for _, tc := range []struct {
		name, target string
		wantLookups  int32
		wantConnects int32
	}{
		{"redirect to private literal", "http://127.0.0.1/secret", 1, 1},
		{"redirect to private DNS answer", "http://private.example.org/secret", 2, 1},
		{"redirect to nonstandard port", "http://media.example.org:8080/", 1, 1},
		{"redirect with credentials", "http://u:p@media.example.org/", 1, 1},
		{"same-host rebinding", "/rebind", 2, 1},
		{"safe public redirect", "http://media.example.org/rss", 2, 2},
		{"redirect limit", "http://loop.example.org/", 4, 4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dnsCalls, dials atomic.Int32
			lookup := func(_ context.Context, network, host string) ([]netip.Addr, error) {
				i := dnsCalls.Add(1)
				if network != "ip" {
					t.Errorf("unexpected DNS network: %s", network)
				}
				switch host {
				case "news.example.org.":
					if i > 1 {
						return []netip.Addr{netip.MustParseAddr("::ffff:127.0.0.1")}, nil
					}
					return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
				case "private.example.org.": // One private answer poisons the whole set.
					return []netip.Addr{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("10.0.0.5")}, nil
				case "media.example.org.", "loop.example.org.":
					return []netip.Addr{netip.MustParseAddr("1.1.1.1")}, nil
				default:
					return nil, fmt.Errorf("unexpected lookup for %s", host)
				}
			}
			connect := pipeHTTP(t, func(address string, r *http.Request) string {
				dials.Add(1)
				for _, h := range []string{"Authorization", "Proxy-Authorization", "Cookie", "Referer"} {
					if r.Header.Get(h) != "" {
						t.Errorf("sent outbound %s", h)
					}
				}
				if !strings.HasPrefix(r.RequestURI, "/") {
					t.Errorf("request did not use origin-form: %s", r.RequestURI)
				}
				switch r.Host {
				case "news.example.org":
					if address != "8.8.8.8:80" || r.Header.Get("If-None-Match") != `"original"` || r.Header.Get("If-Modified-Since") != "past" {
						t.Errorf("initial request: %s %v", address, r.Header)
					}
					return "HTTP/1.1 302 Found\r\nLocation: " + tc.target + "\r\nSet-Cookie: secret=token; Domain=example.org\r\nContent-Length: 0\r\n\r\n"
				case "media.example.org", "loop.example.org":
					if address != "1.1.1.1:80" || r.Header.Get("If-None-Match") != "" || r.Header.Get("If-Modified-Since") != "" {
						t.Errorf("redirect request: %s %v", address, r.Header)
					}
					if r.Host == "loop.example.org" {
						return "HTTP/1.1 302 Found\r\nLocation: /another\r\nContent-Length: 0\r\n\r\n"
					}
					return "HTTP/1.1 200 OK\r\nETag: different\r\nContent-Length: 4\r\n\r\nfeed"
				default:
					t.Errorf("connected to unexpected host %s", r.Host)
					return ""
				}
			})
			f := safeFetcher(lookup, connect)
			got, err := f(context.Background(), "http://news.example.org/rss?token=private", validators{ETag: `"original"`, LastModified: "past"})
			if tc.name == "safe public redirect" {
				if err != nil || string(got.Body) != "feed" || got.URL.String() != tc.target || got.Validators != (validators{}) {
					t.Fatalf("unexpected public response: %+v %v", got, err)
				}
			} else if err == nil {
				t.Fatal("unexpected success for rejected redirect")
			}
			if dnsCalls.Load() != tc.wantLookups || dials.Load() != tc.wantConnects {
				t.Fatalf("got %d DNS queries and %d connections", dnsCalls.Load(), dials.Load())
			}
		})
	}
}

func TestFetcherDirectPrivateDNSAndLiteral(t *testing.T) {
	f := safeFetcher(func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "internal-target.example.org." {
			t.Errorf("unexpected lookup for %s", host)
		}
		return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
	}, func(context.Context, string, string) (net.Conn, error) {
		t.Error("attempted a connection to a private address")
		return nil, fmt.Errorf("unexpected dial")
	})
	for _, u := range []string{"http://internal-target.example.org/", "http://127.0.0.1/"} {
		if _, err := f(context.Background(), u, validators{}); err == nil {
			t.Errorf("private target succeeded: %s", u)
		}
	}
}

func TestFetcherBoundsAndValidators(t *testing.T) {
	for _, tc := range []struct {
		name, response string
		want304        bool
	}{
		{"conditional 304", "HTTP/1.0 304 Not Modified\r\nETag: new\r\n\r\n", true},
		{"body declared too large", fmt.Sprintf("HTTP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n", maxFeedBody+1), false},
		{"body streamed too large", "HTTP/1.0 200 OK\r\n\r\n" + strings.Repeat("a", maxFeedBody+1), false},
		{"compressed payload", "HTTP/1.0 200 OK\r\nContent-Encoding: gzip\r\n\r\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := safeFetcher(nil, pipeHTTP(t, func(address string, r *http.Request) string {
				if address != "8.8.8.8:80" || r.Header.Get("If-None-Match") != "old" || r.Header.Get("If-Modified-Since") != "past" {
					t.Errorf("direct request: %s %v", address, r.Header)
				}
				return tc.response
			}))
			got, err := f(context.Background(), "http://8.8.8.8/", validators{ETag: "old", LastModified: "past"})
			if tc.want304 {
				if err != nil || !got.NotModified || got.Validators != (validators{ETag: "new", LastModified: "past"}) {
					t.Fatalf("conditional response: %+v %v", got, err)
				}
			} else if err == nil {
				t.Fatal("expected feed fetch to fail")
			}
		})
	}
}

func TestFetcherReadCancellation(t *testing.T) {
	deferClients := make(chan struct{})
	f := safeFetcher(nil, func(_ context.Context, _, _ string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			defer close(deferClients)
			_ = server.SetDeadline(time.Now().Add(2 * time.Second))
			if _, err := http.ReadRequest(bufio.NewReader(server)); err == nil {
				_, _ = io.WriteString(server, "HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nshort")
				var b [1]byte
				_, _ = server.Read(b[:]) // wait for the client to cancel the stalled read
			}
		}()
		return client, nil
	})
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := f(ctx, "http://8.8.8.8/", validators{}); err == nil {
		t.Fatal("stalled body succeeded")
	}
	select {
	case <-deferClients:
	case <-time.After(time.Second):
		t.Fatal("feed cancellation did not close the connection")
	}
}

func TestParseFeedRejectsUnsupportedXML(t *testing.T) {
	var attrs, namespaces strings.Builder
	for i := range 65 {
		fmt.Fprintf(&attrs, ` key%d="value"`, i)
	}
	for i := range 20 {
		fmt.Fprintf(&namespaces, ` xmlns:ns%d="urn:test:%d"`, i, i)
	}
	for _, body := range []string{
		`<rss` + attrs.String() + `><channel><title>News</title></channel></rss>`,
		`<rss` + namespaces.String() + `><channel>` + strings.Repeat(`<entry/>`, 10001) + `</channel></rss>`,
		`<feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://example.org/"><title>News</title></feed>`,
		`<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel><title>&x;</title></channel></rss>`,
		"<rss>" + strings.Repeat("<a>", 100) + strings.Repeat("</a>", 100) + "</rss>",
		"<rss>" + strings.Repeat("<a/>", 25001) + "</rss>",
		"<rss/><rss/>", "<rss>broken", `{"version":"https://jsonfeed.org/version/1.1"}`,
	} {
		if _, err := parseFeed([]byte(body)); err == nil {
			t.Errorf("accepted malformed or unsupported input (first bytes %.50s)", body)
		}
	}
}

func TestPrivateFeedTLSAndRedirectScope(t *testing.T) {
	const host = "news.example.org"
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{host, "other.example.org"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, pub, priv)
	if err != nil {
		t.Fatal(err)
	}
	trusted, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(trusted)
	serveTLS := &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: priv}}}
	for _, tc := range []struct {
		name, start, location                   string
		wantDNS, wantHTTP                       int32
		wantOK, authRejected, untrusted, rebind bool
		diagnostic                              error
	}{
		{name: "relative path", start: "/start", location: "../rss?edition=2", wantDNS: 2, wantHTTP: 2, wantOK: true},
		{name: "normalized same origin", start: "/start", location: "https://NEWS.EXAMPLE.ORG.:443/rss?edition=2", wantDNS: 2, wantHTTP: 2, wantOK: true},
		{name: "foreign host", start: "/start", location: "https://other.example.org/rss", wantDNS: 1, wantHTTP: 1, diagnostic: errPrivateRedirect},
		{name: "subdomain", start: "/start", location: "https://sub.news.example.org/rss", wantDNS: 1, wantHTTP: 1},
		{name: "nonstandard port", start: "/start", location: "https://news.example.org:8443/rss", wantDNS: 1, wantHTTP: 1},
		{name: "downgrade", start: "/start", location: "http://news.example.org/rss", wantDNS: 1, wantHTTP: 1},
		{name: "redirect with userinfo", start: "/start", location: "https://other:pair@news.example.org/rss", wantDNS: 1, wantHTTP: 1},
		{name: "rebinding rechecked", start: "/start", location: "/rss", wantDNS: 2, wantHTTP: 1, rebind: true, diagnostic: errFeedAddress},
		{name: "untrusted TLS", start: "/start", wantDNS: 1, untrusted: true, diagnostic: errFeedTLS},
		{name: "wrong TLS hostname", start: "/start", wantDNS: 1},
		{name: "private rejected", start: "/challenge", wantDNS: 1, wantHTTP: 1, authRejected: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dns, requests atomic.Int32
			const address = "8.8.8.8:443" // Synthetic DNS only; the connector uses net.Pipe.
			lookup := func(_ context.Context, network, hostname string) ([]netip.Addr, error) {
				n := dns.Add(1)
				if network != "ip" || (hostname != host+"." && hostname != "wrong.example.org.") {
					t.Errorf("unexpected lookup: %s %s", network, hostname)
				}
				if tc.rebind && n > 1 {
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				}
				return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
			}
			connect := pipeHTTPWithTLS(t, serveTLS, func(to string, r *http.Request) string {
				requests.Add(1)
				if to != address || r.Host != host {
					t.Error("request was not pinned to expected address/host")
				}
				for _, h := range []string{"Referer", "Cookie", "Proxy-Authorization", "If-None-Match", "If-Modified-Since"} {
					if r.Header.Get(h) != "" {
						t.Errorf("unexpected outbound header: %s", h)
					}
				}
				if r.URL.Path == "/article" {
					if r.Header.Get("Authorization") != "" {
						t.Error("public fetch reused private authorization")
					}
					return "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nbody"
				}
				user, pass, ok := r.BasicAuth()
				if !ok || user != testFeedUser || pass != "" {
					t.Error("expected explicit feed Basic with empty password")
				}
				switch r.RequestURI {
				case "/a/start?no-referrer=initial":
					return "HTTP/1.1 302 Found\r\nLocation: " + tc.location + "\r\nSet-Cookie: private=ignored\r\nContent-Length: 0\r\n\r\n"
				case "/rss?edition=2":
					return "HTTP/1.1 200 OK\r\nETag: " + testFeedUser + "\r\nContent-Length: 4\r\n\r\nfeed"
				case "/a/challenge?no-referrer=initial":
					return "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"" + testFeedUser + "\"\r\n\r\n" + testFeedUser
				default:
					t.Error("unexpected request path")
					return ""
				}
			})
			transport := newFeedTransport(lookup, connect)
			if !tc.untrusted {
				transport.TLSClientConfig = &tls.Config{RootCAs: roots}
			}
			f := rssFetcher{transport}
			startHost := host
			if tc.name == "wrong TLS hostname" {
				startHost = "wrong.example.org"
			}
			creds := feedCredentials{username: testFeedUser}
			if _, err := f.private(context.Background(), "http://"+host+"/rss", creds); err == nil {
				t.Fatal("private HTTP fetch accepted")
			}
			got, err := f.private(context.Background(), "https://"+startHost+"/a"+tc.start+"?no-referrer=initial", creds)
			if tc.wantOK {
				if err != nil || string(got.Body) != "feed" || got.URL.RequestURI() != "/rss?edition=2" || got.Validators != (validators{}) {
					t.Fatal("expected same-origin feed body without retained validators")
				}
			} else if err == nil || len(got.Body) != 0 || strings.Contains(err.Error(), testFeedUser) || errors.Is(err, errFeedAuthRejected) != tc.authRejected {
				t.Fatal("expected fixed error and no body")
			}
			if tc.diagnostic != nil && err != tc.diagnostic {
				t.Fatalf("unexpected sanitized diagnostic: %v", err)
			}
			if dns.Load() != tc.wantDNS || requests.Load() != tc.wantHTTP {
				t.Fatalf("got %d DNS queries and %d HTTP requests", dns.Load(), requests.Load())
			}
			if tc.wantOK {
				if _, err := f.request(nil)(context.Background(), "https://"+host+"/article", validators{}); err != nil {
					t.Fatal("public fetch on shared transport failed")
				}
			}
		})
	}
}

func TestInteractiveConnectionLimitOutlivesCanceledRequest(t *testing.T) {
	for _, stage := range []string{"DNS", "TCP", "TLS"} {
		t.Run(stage, func(t *testing.T) {
			slots := make(chan struct{}, 1)
			started := make(chan struct{})
			lookup := func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
				if stage == "DNS" {
					close(started)
					<-ctx.Done()
					return nil, ctx.Err()
				}
				return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
			}
			connect := func(ctx context.Context, _, _ string) (net.Conn, error) {
				if stage == "TCP" {
					close(started)
					<-ctx.Done()
					return nil, ctx.Err()
				}
				client, server := net.Pipe()
				t.Cleanup(func() { _ = server.Close() })
				go func() {
					// Observe that the TLS handshake actually started, then stall it.
					if _, err := io.ReadFull(server, make([]byte, 1)); err == nil {
						close(started)
					}
				}()
				return client, nil
			}
			profile := iconRasterProfile
			profile.timeout = 600 * time.Millisecond
			fetch := imageFetcher(lookup, connect, testOrigin, profile, slots)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			scheme := "http"
			if stage == "TLS" {
				scheme = "https"
			}
			done := make(chan error, 1)
			go func() {
				_, err := fetch(ctx, scheme+"://first.example.org/icon", validators{})
				done <- err
			}()
			select {
			case <-started:
			case <-time.After(2 * time.Second):
				t.Fatal("fixture did not reach " + stage)
			}
			cancel()
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("canceled request succeeded")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("canceled request did not return")
			}
			// A different transport shares the slot and cannot start DNS yet.
			other := articleFetcher(func(context.Context, string, string) ([]netip.Addr, error) {
				return nil, fmt.Errorf("fixture DNS misses")
			}, connect, testOrigin, slots)
			if _, err := other(context.Background(), "http://second.example.org/article", validators{}); !errors.Is(err, errImageBusy) {
				t.Fatalf("expected saturation while %s was still in flight: %v", stage, err)
			}
			deadline := time.Now().Add(2 * time.Second)
			for len(slots) > 0 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if len(slots) != 0 {
				t.Fatalf("%s did not release the connection slot on deadline", stage)
			}
		})
	}
}
