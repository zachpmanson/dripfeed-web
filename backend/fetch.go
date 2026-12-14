package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"
)

const (
	maxFeedURL  = 2048
	maxFeedBody = 2 << 20
)

var (
	errFeedURLUserinfo  = errors.New("expected an HTTP(S) feed URL without credentials")
	errFeedRedirects    = errors.New("too many feed redirects")
	errPrivateRedirect  = errors.New("private feed redirected outside its HTTPS origin")
	errFeedEncoding     = errors.New("feed used an unsupported content encoding")
	errFeedBodyTooLarge = errors.New("response body exceeds byte limit")
	errFeedDNS          = errors.New("feed DNS lookup failed or returned too many addresses")
	errFeedAddress      = errors.New("feed DNS includes a non-public address")
	errFeedConnect      = errors.New("could not connect to public feed address")
	errFeedTLS          = errors.New("feed TLS certificate verification failed")
	errFeedTimeout      = errors.New("feed request timed out")
)

type feedHTTPStatus int

func (s feedHTTPStatus) Error() string { return fmt.Sprintf("feed returned HTTP %d", s) }

func feedURL(raw string) (*url.URL, error) {
	if raw == "" || len(raw) > maxFeedURL {
		return nil, errors.New("feed URL must be 1–2048 bytes")
	}
	u, err := url.Parse(raw)
	if err == nil && u.User != nil {
		return nil, errFeedURLUserinfo
	}
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Opaque != "" {
		return nil, errors.New("expected an HTTP(S) feed URL without credentials")
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	port := "80"
	if u.Scheme == "https" {
		port = "443"
	}
	if (u.Port() != "" && u.Port() != port) || strings.HasSuffix(u.Host, ":") {
		return nil, errors.New("feed URL must use the standard scheme port")
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Is6() != strings.HasPrefix(u.Host, "[") || !publicIP(ip) {
			return nil, errors.New("feed URL address is invalid or not public")
		}
		host = ip.Unmap().String()
		if ip.Unmap().Is6() {
			host = "[" + host + "]"
		}
	} else {
		if !publicHostname(host) || strings.HasPrefix(u.Host, "[") {
			return nil, errors.New("expected a public feed hostname")
		}
	}
	u.Host = host
	u.Fragment, u.RawFragment = "", ""
	if u.Path == "" {
		u.Path = "/"
	}
	if len(u.String()) > maxFeedURL {
		return nil, errors.New("feed URL exceeds 2048 bytes after normalization")
	}
	return u, nil
}

func publicHostname(host string) bool {
	if !strings.Contains(host, ".") || len(host) > 253 {
		return false
	}
	for _, blocked := range []string{"localhost", "local", "internal", "home.arpa", "onion", "invalid", "test", "example"} {
		if host == blocked || strings.HasSuffix(host, "."+blocked) {
			return false
		}
	}
	for label := range strings.SplitSeq(host, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, ch := range label {
			if !(ch >= 'a' && ch <= 'z' || ch >= '0' && ch <= '9' || ch == '-') {
				return false
			}
		}
	}
	return true
}

var specialNetworks = []netip.Prefix{
	// IPv4 IANA special-purpose allocations (including globally reachable exceptions).
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.31.196.0/24"), netip.MustParsePrefix("192.52.193.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("192.175.48.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/3"),
	// Within IPv6 global unicast space, reject special, transition, and documentation ranges.
	netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("2620:4f:8000::/48"),
	netip.MustParsePrefix("3fff::/20"),
}

var globalIPv6 = netip.MustParsePrefix("2000::/3")

func publicIP(ip netip.Addr) bool {
	if ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || (ip.Is6() && !globalIPv6.Contains(ip)) {
		return false
	}
	for _, blocked := range specialNetworks {
		if blocked.Contains(ip) {
			return false
		}
	}
	return true
}

type resolver func(context.Context, string, string) ([]netip.Addr, error)
type connector func(context.Context, string, string) (net.Conn, error)

func publicDial(lookup resolver, connect connector) connector {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil || (port != "80" && port != "443") {
			return nil, errors.New("invalid feed dialing address")
		}
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		ips := []netip.Addr{}
		if ip, err := netip.ParseAddr(host); err == nil {
			ips = append(ips, ip)
		} else {
			if !publicHostname(host) {
				return nil, errors.New("invalid feed hostname")
			}
			// Resolve an absolute name (no local search suffixes) once per hop. The
			// dial below receives only a checked literal, never a second DNS lookup.
			ips, err = lookup(ctx, "ip", host+".")
			if err != nil || len(ips) == 0 || len(ips) > 32 {
				return nil, errFeedDNS
			}
		}
		for _, ip := range ips {
			if !publicIP(ip) {
				return nil, errFeedAddress
			}
		}
		for _, ip := range ips[:min(4, len(ips))] {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			attempt, finish := context.WithTimeout(ctx, 1250*time.Millisecond)
			conn, err := connect(attempt, network, net.JoinHostPort(ip.Unmap().String(), port))
			finish()
			if err == nil {
				return conn, nil
			}
		}
		return nil, errFeedConnect
	}
}

// Prefer the synchronous Go LookupHost path for interactive requests. Unlike
// LookupNetIP's shared lookup (or a libc lookup), DNS I/O does not outlive this call.
func interactiveLookup(ctx context.Context, _, host string) ([]netip.Addr, error) {
	addrs, err := (&net.Resolver{PreferGo: true}).LookupHost(ctx, host)
	if err != nil || len(addrs) > 32 {
		return nil, errors.New("interactive DNS lookup failed or returned too many addresses")
	}
	ips := make([]netip.Addr, 0, len(addrs))
	for _, addr := range addrs {
		ip, err := netip.ParseAddr(addr)
		if err != nil {
			return nil, err
		}
		ips = append(ips, ip)
	}
	return ips, nil
}

// Transport can detach connection setup from the request context. Hold the
// slot until DNS, TCP, and (for HTTPS) the verified handshake actually finish,
// with a deadline independent of when the handler gives up waiting.
func limitedDial(dial connector, slots chan struct{}, timeout time.Duration, secure bool) connector {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			return nil, errImageBusy
		}
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		conn, err := dial(ctx, network, address)
		if err != nil || !secure {
			return conn, err
		}
		host, _, _ := net.SplitHostPort(address) // Already validated by publicDial.
		client := tls.Client(conn, &tls.Config{ServerName: host})
		if err := client.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, err
		}
		return client, nil
	}
}

type validators struct{ ETag, LastModified string }
type fetched struct {
	Body          []byte
	ContentType   string
	URL           *url.URL
	NotModified   bool
	Validators    validators
	PollNotBefore int64
}

type fetcher func(context.Context, string, validators) (fetched, error)

type fetchProfile struct {
	accept     string
	kinds      []string
	timeout    time.Duration
	maxBody    int
	wholeHTTPS bool
	iconSite   bool // Website discovery only: restrict redirects to the site and its www alias.
}

var (
	feedProfile = fetchProfile{accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.1", timeout: 12 * time.Second, maxBody: maxFeedBody}
	htmlProfile = fetchProfile{accept: "text/html", kinds: []string{"text/html"}, timeout: 5 * time.Second, maxBody: maxPageHTML}
)

func safeFetcher(lookup resolver, connect connector) fetcher {
	return rssFetcher{newFeedTransport(lookup, connect)}.request(nil)
}

func articleFetcher(lookup resolver, connect connector, origin string, slots chan struct{}) fetcher {
	return resourceFetcher(lookup, connect, htmlProfile, origin, slots)
}

// Interactive fetches share setup slots and never use feed credentials.
func resourceFetcher(lookup resolver, connect connector, profile fetchProfile, origin string, slots chan struct{}) fetcher {
	transport := newFeedTransport(lookup, connect)
	dial := transport.DialContext
	transport.DialContext = limitedDial(dial, slots, profile.timeout, false)
	transport.DialTLSContext = limitedDial(dial, slots, profile.timeout, true)
	return pinnedFetcher(transport, profile, origin, nil)
}

func pinnedFetcher(transport http.RoundTripper, profile fetchProfile, origin string, credentials *feedCredentials) fetcher {
	app, _ := url.Parse(origin)
	appHost := ""
	if app != nil {
		appHost = strings.TrimSuffix(strings.ToLower(app.Hostname()), ".")
		if ip, err := netip.ParseAddr(appHost); err == nil {
			appHost = ip.Unmap().String()
		}
	}
	isFeed := profile.kinds == nil
	validate := func(raw string) (*url.URL, error) {
		u, err := feedURL(raw)
		if err == nil && ((!isFeed && u.Hostname() == appHost) || (profile.wholeHTTPS && u.Scheme != "https")) {
			return nil, errors.New("resource site is not allowed")
		}
		return u, err
	}
	setHeaders := func(req *http.Request) {
		req.Header.Set("User-Agent", "Dripfeed/1.0")
		if credentials != nil {
			req.SetBasicAuth(credentials.username, credentials.password)
		}
		req.Header.Set("Accept", profile.accept)
		if !isFeed {
			req.Header.Set("Accept-Encoding", "identity")
		}
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   profile.timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errFeedRedirects
			}
			u, err := validate(req.URL.String())
			if err != nil {
				return err
			}
			if profile.iconSite && !iconRedirectAllowed(via[0].URL, u) {
				return errors.New("favicon discovery redirected outside the website")
			}
			if credentials != nil && (u.Scheme != "https" || u.Host != via[0].URL.Host) {
				return errPrivateRedirect
			}
			if via[len(via)-1].URL.Scheme == "https" && u.Scheme != "https" {
				return errors.New("feed redirected from HTTPS to HTTP")
			}
			req.URL, req.Host = u, u.Host
			// Drop even the automatic Referer and validators; the next URL did not
			// issue them and the Referer could include a private query token.
			req.Header = http.Header{}
			setHeaders(req)
			return nil
		},
	}
	return func(ctx context.Context, raw string, previous validators) (fetched, error) {
		u, err := validate(raw)
		if err != nil {
			return fetched{}, err
		}
		if credentials != nil && u.Scheme != "https" {
			return fetched{}, errors.New("feed credentials require an HTTPS URL")
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return fetched{}, errors.New("invalid feed request")
		}
		setHeaders(req)
		if isFeed && credentials == nil && previous.ETag != "" {
			req.Header.Set("If-None-Match", previous.ETag)
		}
		if isFeed && credentials == nil && previous.LastModified != "" {
			req.Header.Set("If-Modified-Since", previous.LastModified)
		}
		resp, err := client.Do(req)
		if errors.Is(err, errImageBusy) {
			return fetched{}, errImageBusy
		}
		if err != nil {
			if credentials != nil {
				var dns *net.DNSError
				var cert *tls.CertificateVerificationError
				var network net.Error
				switch {
				case errors.Is(err, errPrivateRedirect):
					return fetched{}, errPrivateRedirect
				case errors.Is(err, errFeedRedirects):
					return fetched{}, errFeedRedirects
				case errors.As(err, &network) && network.Timeout():
					return fetched{}, errFeedTimeout
				case errors.Is(err, errFeedDNS), errors.As(err, &dns):
					return fetched{}, errFeedDNS
				case errors.Is(err, errFeedAddress):
					return fetched{}, errFeedAddress
				case errors.Is(err, errFeedConnect):
					return fetched{}, errFeedConnect
				case errors.As(err, &cert):
					return fetched{}, errFeedTLS
				}
			}
			return fetched{}, errors.New("feed request failed (network, timeout, or URL policy)")
		}
		defer resp.Body.Close()
		result := fetched{URL: resp.Request.URL}
		if isFeed {
			result.PollNotBefore = pollNotBefore(resp.StatusCode, resp.Header, time.Now())
		}
		if isFeed && credentials == nil && resp.Request.Response == nil {
			result.Validators = validators{ETag: shortHeader(resp.Header.Get("ETag")), LastModified: shortHeader(resp.Header.Get("Last-Modified"))}
			if resp.StatusCode == http.StatusNotModified && previous != (validators{}) {
				result.NotModified = true
				if result.Validators.ETag == "" {
					result.Validators.ETag = previous.ETag
				}
				if result.Validators.LastModified == "" {
					result.Validators.LastModified = previous.LastModified
				}
				return result, nil
			}
		}
		if resp.StatusCode != http.StatusOK {
			if credentials != nil && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
				return fetched{}, errFeedAuthRejected
			}
			return fetched{PollNotBefore: result.PollNotBefore}, feedHTTPStatus(resp.StatusCode)
		}
		if enc := resp.Header.Values("Content-Encoding"); len(enc) > 0 && (len(enc) != 1 || !strings.EqualFold(enc[0], "identity")) {
			return fetched{}, errFeedEncoding
		}
		if !isFeed {
			kind := resp.Header.Get("Content-Type")
			var err error
			if !profile.wholeHTTPS {
				kind, _, err = mime.ParseMediaType(kind)
			}
			if err != nil || !slices.Contains(profile.kinds, kind) || len(resp.Header.Values("Content-Type")) != 1 {
				return fetched{}, errors.New("response used an unsupported content type")
			}
			result.ContentType = resp.Header.Get("Content-Type")
		}
		if resp.ContentLength > int64(profile.maxBody) {
			return fetched{}, errFeedBodyTooLarge
		}
		if profile.wholeHTTPS {
			if len(resp.Header.Values("Content-Range")) != 0 || resp.Uncompressed {
				return fetched{}, errors.New("expected a whole identity response")
			}
			result.Body, err = readCompleteBody(resp.Body, resp.ContentLength, profile.maxBody)
			if err == nil && (len(resp.Trailer.Values("Content-Range")) != 0 || len(resp.Trailer.Values("Content-Encoding")) != 0) {
				return fetched{}, errors.New("expected a whole identity response")
			}
			return result, err
		}
		result.Body, err = io.ReadAll(io.LimitReader(resp.Body, int64(profile.maxBody)+1))
		if err != nil {
			return fetched{}, errors.New("could not read feed body")
		}
		if len(result.Body) > profile.maxBody {
			return fetched{}, errFeedBodyTooLarge
		}
		return result, nil
	}
}

func newFeedTransport(lookup resolver, connect connector) *http.Transport {
	return &http.Transport{
		// No proxy, cookie jar, ambient credentials, or TLS overrides.
		DialContext:            publicDial(lookup, connect),
		DisableKeepAlives:      true, // Re-resolve and validate each hop, including redirects to the same host.
		DisableCompression:     true,
		TLSHandshakeTimeout:    4 * time.Second,
		ResponseHeaderTimeout:  6 * time.Second,
		MaxResponseHeaderBytes: 32 << 10,
	}
}

// The private entry point is used only for subscription polling.
type rssFetcher struct{ transport http.RoundTripper }

func (f rssFetcher) private(ctx context.Context, raw string, credentials feedCredentials) (fetched, error) {
	if !credentials.valid() {
		return fetched{}, errFeedCredentials
	}
	return f.request(&credentials)(ctx, raw, validators{})
}

func (f rssFetcher) request(credentials *feedCredentials) fetcher {
	return pinnedFetcher(f.transport, feedProfile, "", credentials)
}

func shortHeader(s string) string {
	if len(s) > 512 {
		return ""
	}
	return s
}
