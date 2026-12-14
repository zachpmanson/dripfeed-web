package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"mime"
	"net/netip"
	"net/url"
	"slices"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
	"golang.org/x/net/publicsuffix"
)

// A tagged internal candidate distinguishes a website from a feed-declared
// image. Feed URLs use HTTP(S), so they can't collide with this prefix.
const faviconSitePrefix = "site:"

func faviconSite(link string, feed *url.URL) string {
	if link == "" && feed != nil {
		link = feed.String()
	}
	u, err := feedURL(articleURL(link, feed))
	if err != nil && feed != nil {
		u, err = feedURL(feed.String())
	}
	if err != nil {
		return ""
	}
	return faviconSitePrefix + u.Scheme + "://" + u.Host + "/"
}

// Only redirects may cross hosts, and only between a registrable domain and
// its www alias. Never treat a shared suffix (e.g. github.io) as a site.
func iconRedirectAllowed(a, b *url.URL) bool {
	if a == nil || b == nil || (a.Scheme != b.Scheme && !(a.Scheme == "http" && b.Scheme == "https")) {
		return false
	}
	if a.Host == b.Host {
		return true
	}
	bare, alias := a.Host, b.Host
	if len(bare) > len(alias) {
		bare, alias = alias, bare
	}
	if _, err := netip.ParseAddr(bare); err == nil || alias != "www."+bare {
		return false
	}
	domain, err := publicsuffix.EffectiveTLDPlusOne(bare)
	return err == nil && domain == bare
}

var iconTypes = []string{"image/png", "image/jpeg", "image/x-icon", "image/vnd.microsoft.icon", "application/octet-stream"}

func linkedFavicons(body []byte, final *url.URL) (links []string) {
	tokens := html.NewTokenizer(bytes.NewReader(body))
	for range 1500 {
		switch tokens.Next() {
		case html.ErrorToken:
			return links
		case html.EndTagToken:
			if tokens.Token().DataAtom == atom.Head {
				return links
			}
		case html.StartTagToken, html.SelfClosingTagToken:
			tag := tokens.Token()
			if tag.DataAtom == atom.Body {
				return links
			}
			if tag.DataAtom != atom.Link {
				continue
			}
			var href, rel, kind string
			for _, attr := range tag.Attr {
				switch attr.Key {
				case "rel":
					rel = attr.Val
				case "href":
					href = attr.Val
				case "type":
					kind, _, _ = mime.ParseMediaType(attr.Val)
				}
			}
			if href == "" || (kind != "" && !slices.Contains(iconTypes, kind)) ||
				!slices.Contains(strings.Fields(strings.ToLower(rel)), "icon") {
				continue
			}
			u, err := feedURL(articleURL(href, final))
			if err != nil || u.Host != final.Host || !iconRedirectAllowed(final, u) || slices.Contains(links, u.String()) {
				continue
			}
			links = append(links, u.String())
			if len(links) == 2 {
				return links
			}
		}
	}
	return links
}

// Recognize PNG-backed ICO entries without passing arbitrary containers to the
// raster decoder. The chosen PNG undergoes the usual dimension/pixel checks.
func icoPNG(data []byte) []byte {
	if len(data) < 6 || binary.LittleEndian.Uint32(data[:4]) != 0x00010000 {
		return nil
	}
	count := int(binary.LittleEndian.Uint16(data[4:6]))
	end := 6 + count*16
	if count < 1 || count > 32 || end > len(data) {
		return nil
	}
	var best []byte
	var distance int
	for i := 6; i < end; i += 16 {
		entry := data[i : i+16]
		size := uint64(binary.LittleEndian.Uint32(entry[8:12]))
		offset := uint64(binary.LittleEndian.Uint32(entry[12:16]))
		if offset < uint64(end) || offset+size > uint64(len(data)) || size < 8 {
			continue
		}
		png := data[offset : offset+size]
		if !bytes.HasPrefix(png, []byte("\x89PNG\r\n\x1a\n")) {
			continue
		}
		edge := max(int(entry[0]), int(entry[1]))
		if entry[0] == 0 || entry[1] == 0 {
			edge = 256
		}
		d := max(edge-iconRasterProfile.edge, iconRasterProfile.edge-edge)
		if best == nil || d < distance {
			best, distance = png, d
		}
	}
	return best
}

func discoverFeedIcon(declared, page, icon fetcher) fetcher {
	return func(ctx context.Context, raw string, v validators) (fetched, error) {
		site, discover := strings.CutPrefix(raw, faviconSitePrefix)
		if !discover {
			return declared(ctx, raw, v)
		}
		root, err := feedURL(site)
		if err != nil {
			return fetched{}, errNotFound
		}
		var candidates []string
		if doc, err := page(ctx, root.String(), validators{}); err == nil && iconRedirectAllowed(root, doc.URL) {
			root = doc.URL
			candidates = linkedFavicons(doc.Body, root)
		} else if errors.Is(err, errImageBusy) {
			return fetched{}, err
		}
		fallback := root.ResolveReference(&url.URL{Path: "/favicon.ico"}).String()
		if !slices.Contains(candidates, fallback) {
			candidates = append(candidates, fallback)
		}
		for _, candidate := range candidates {
			if ctx.Err() != nil {
				break
			}
			result, err := icon(ctx, candidate, validators{})
			if errors.Is(err, errImageBusy) {
				return fetched{}, err
			}
			if err == nil && iconRedirectAllowed(root, result.URL) {
				kind, _, _ := mime.ParseMediaType(result.ContentType)
				switch kind {
				case "image/png", "image/jpeg":
					return result, nil
				case "image/x-icon", "image/vnd.microsoft.icon", "application/octet-stream":
					if data := icoPNG(result.Body); data != nil {
						result.Body, result.ContentType = data, "image/png"
						return result, nil
					}
				}
			}
		}
		return fetched{}, errNotFound
	}
}

func feedIconFetcher(lookup resolver, connect connector, origin string, slots chan struct{}) fetcher {
	const iconAccept = "image/png, image/jpeg, image/x-icon, image/vnd.microsoft.icon"
	return discoverFeedIcon(
		imageFetcher(lookup, connect, origin, iconRasterProfile, slots),
		resourceFetcher(lookup, connect, fetchProfile{accept: "text/html", kinds: []string{"text/html"}, timeout: iconRasterProfile.timeout, maxBody: 64 << 10, iconSite: true}, origin, slots),
		resourceFetcher(lookup, connect, fetchProfile{accept: iconAccept, kinds: iconTypes, timeout: iconRasterProfile.timeout, maxBody: iconRasterProfile.input, iconSite: true}, origin, slots),
	)
}
