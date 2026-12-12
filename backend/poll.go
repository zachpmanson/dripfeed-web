package main

import (
	"bytes"
	"context"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"io"
	"log"
	"mime"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/mmcdole/gofeed"
	"github.com/mmcdole/gofeed/extensions"
	"github.com/mmcdole/gofeed/rss"
	"golang.org/x/net/html/charset"
)

const (
	pollInterval = time.Hour
	pollBatch    = 16
	maxItems     = 200
	pollTick     = 15 * time.Second
)

type pendingFeed struct {
	ID  int64
	URL string
	validators
}

type poller struct {
	db           *sql.DB
	fetch        fetcher
	fetchPrivate func(context.Context, string, feedCredentials) (fetched, error)
	feedKey      cipher.AEAD
	now          func() time.Time
}

func (p poller) run(ctx context.Context) {
	tick := time.NewTicker(pollTick)
	defer tick.Stop()
	for ctx.Err() == nil {
		if err := p.once(ctx); err != nil && ctx.Err() == nil {
			log.Printf("polling database error: %v", err)
		}
		select {
		case <-tick.C:
		case <-ctx.Done():
			return
		}
	}
}

func (p poller) once(ctx context.Context) error {
	// The subscriptions table is the durable queue. No request starts a worker;
	// one loop polls at most one feed at a time, in due-time order.
	for range pollBatch {
		var f pendingFeed
		var isPrivate bool
		var sealed []byte
		err := p.db.QueryRowContext(ctx, `SELECT f.id,f.url,f.etag,f.last_modified,c.feed_id IS NOT NULL,c.sealed
FROM feeds f LEFT JOIN feed_credentials c ON c.feed_id=f.id
WHERE f.next_poll<=? ORDER BY f.next_poll,f.id LIMIT 1`, p.now().Unix()).
			Scan(&f.ID, &f.URL, &f.ETag, &f.LastModified, &isPrivate, &sealed)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var response fetched
		var fetchErr error
		if isPrivate {
			response, fetchErr = p.pollPrivate(ctx, f, sealed)
		} else {
			response, fetchErr = p.fetch(ctx, f.URL, f.validators)
		}
		var parsed *parsedFeed
		if fetchErr == nil && !response.NotModified {
			parsed, fetchErr = parseFeed(response.Body)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := p.record(ctx, f.ID, response, parsed, fetchErr); err != nil {
			return err
		}
	}
	return nil
}

func (p poller) pollPrivate(ctx context.Context, f pendingFeed, sealed []byte) (fetched, error) {
	credentials, err := openFeedCredentials(p.feedKey, f.ID, f.URL, sealed)
	if err != nil || p.fetchPrivate == nil {
		return fetched{}, errFeedKeyUnavailable
	}
	response, err := p.fetchPrivate(ctx, f.URL, credentials)
	if err != nil {
		return fetched{PollNotBefore: response.PollNotBefore}, privatePollError(err)
	}
	response.Validators = validators{}
	if response.URL != nil {
		// A fragment-only article link would otherwise inherit the upstream
		// query, which may carry a token added by an authenticated redirect.
		base := *response.URL
		base.RawQuery, base.ForceQuery = "", false
		response.URL = &base
	}
	return response, nil
}

// Only fixed messages and numeric HTTP statuses can reach the feed record.
// Discard even the outer message of a recognized wrapped error.
func privatePollError(err error) error {
	for _, safe := range []error{
		errFeedAuthRejected, errPrivateRedirect, errFeedRedirects, errFeedEncoding,
		errFeedBodyTooLarge, errFeedDNS, errFeedAddress, errFeedConnect, errFeedTLS, errFeedTimeout,
	} {
		if errors.Is(err, safe) {
			return safe
		}
	}
	var status feedHTTPStatus
	if errors.As(err, &status) && status >= 100 && status <= 599 {
		return status
	}
	return errors.New("private feed request failed")
}

// Use only the RSS channel's declared image, not a logo inferred from
// description markup, podcast art, or a channel-level attachment.
type channelImageTranslator struct{ gofeed.DefaultRSSTranslator }

func (t *channelImageTranslator) Translate(raw any) (*gofeed.Feed, error) {
	feed, err := t.DefaultRSSTranslator.Translate(raw)
	if err == nil && raw.(*rss.Feed).Image == nil {
		feed.Image = nil
	}
	return feed, err
}

type parsedFeed struct {
	*gofeed.Feed
	atomFormats []excerptFormats
}

func parseFeed(body []byte) (*parsedFeed, error) {
	// The feed parser supports recursive extension elements. Bound XML nesting
	// before passing untrusted XML to it, and disallow directives (e.g. DTDs).
	if len(body) > maxFeedBody {
		return nil, errors.New("feed body exceeds 2 MiB")
	}
	d := xml.NewDecoder(bytes.NewReader(body))
	d.CharsetReader = charset.NewReaderLabel
	d.Entity = xml.HTMLEntity
	depth, roots, attributes := 0, 0, 0
	// gofeed decodes Atom text constructs but drops their types from the
	// translated items. Record the types during the existing XML preflight.
	var atomFormats []excerptFormats
	var atomRoot, atomEntry bool
	atomEntries := 0
	// The downstream parser copies in-scope namespaces per element.
	var namespaces [65]int
	namespaceWork := 0
	for count := 0; ; count++ {
		token, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, errors.New("feed is not valid XML")
		}
		if count >= 50000 {
			return nil, errors.New("feed XML has too many tokens")
		}
		switch token := token.(type) {
		case xml.StartElement:
			if depth == 0 {
				roots++
				if roots != 1 {
					return nil, errors.New("feed XML must have a single root")
				}
			}
			depth++
			if depth == len(namespaces) {
				return nil, errors.New("feed XML is nested too deeply")
			}
			attributes += len(token.Attr)
			if len(token.Attr) > 64 || attributes > 30000 {
				return nil, errors.New("feed XML has too many attributes")
			}
			namespaces[depth] = namespaces[depth-1]
			for _, attr := range token.Attr {
				switch {
				case attr.Name.Space == "http://www.w3.org/XML/1998/namespace" && attr.Name.Local == "base":
					// The feed library expands the base into every relative URL before
					// we can limit output size; don't enable unbounded expansion.
					return nil, errors.New("feed XML uses unsupported xml:base")
				case attr.Name.Space == "xmlns" || attr.Name == (xml.Name{Local: "xmlns"}):
					namespaces[depth]++
				}
			}
			namespaceWork += namespaces[depth]
			if namespaceWork > 200000 {
				return nil, errors.New("feed XML has too many in-scope namespace bindings")
			}
			switch {
			case depth == 1:
				atomRoot = strings.EqualFold(token.Name.Local, "feed")
			case atomRoot && depth == 2:
				atomEntry = nativeAtomName(token.Name) && strings.EqualFold(token.Name.Local, "entry")
				if atomEntry {
					atomEntries++
					if atomEntries <= maxItems {
						atomFormats = append(atomFormats, excerptFormats{})
					}
				}
			case depth == 3 && atomEntry && atomEntries <= maxItems && nativeAtomName(token.Name):
				// The active native entry's direct children only. Like gofeed,
				// a later duplicate construct wins.
				formats := &atomFormats[atomEntries-1]
				switch strings.ToLower(token.Name.Local) {
				case "summary":
					formats.summary = atomExcerptFormat(token.Attr)
				case "content":
					formats.content = atomExcerptFormat(token.Attr)
				}
			}
		case xml.EndElement:
			depth--
		case xml.Directive:
			return nil, errors.New("feed XML contains a directive")
		case xml.CharData:
			if depth == 0 && len(bytes.TrimSpace(bytes.TrimPrefix(token, []byte("\xef\xbb\xbf")))) > 0 {
				return nil, errors.New("feed XML has data outside its root")
			}
		}
	}
	parser := gofeed.NewParser()
	parser.RSSTranslator = &channelImageTranslator{gofeed.DefaultRSSTranslator{DisableContentImageScan: true}}
	parsed, err := parser.Parse(bytes.NewReader(body))
	if err != nil || parsed == nil || (parsed.FeedType != "rss" && parsed.FeedType != "atom") {
		return nil, errors.New("could not parse RSS or Atom feed")
	}
	if parsed.FeedType != "atom" || len(parsed.Items) != atomEntries {
		atomFormats = nil
	}
	return &parsedFeed{Feed: parsed, atomFormats: atomFormats}, nil
}

func (p poller) record(ctx context.Context, id int64, response fetched, parsed *parsedFeed, fetchErr error) error {
	checked := p.now().Unix()
	// Parse only the bounded incoming batch, before taking the DB connection.
	var previews []articlePreview
	if fetchErr == nil && parsed != nil {
		previews = make([]articlePreview, min(len(parsed.Items), maxItems))
		for i := range previews {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			var formats excerptFormats
			if parsed.FeedType == "rss" {
				formats = excerptFormats{summary: excerptMarkup, content: excerptMarkup}
			} else if i < len(parsed.atomFormats) {
				formats = parsed.atomFormats[i]
			}
			previews[i] = previewForItem(parsed.Items[i], formats)
		}
	}
	return transact(ctx, p.db, func(tx *sql.Tx) error {
		var fails int
		var previousIcon string
		if err := tx.QueryRowContext(ctx, `SELECT failures,icon_url FROM feeds WHERE id=?`, id).Scan(&fails, &previousIcon); err != nil {
			if errors.Is(err, sql.ErrNoRows) { // Deleted during fetch; the old ID is never reused.
				return nil
			}
			return err
		}
		if fetchErr != nil {
			fails = min(fails+1, 7)
			delay := min(time.Minute<<uint(fails-1), time.Hour)
			f, err := scanFeed(tx.QueryRowContext(ctx, `UPDATE feeds SET last_checked=?,poll_error=?,failures=?,next_poll=?
WHERE id=? RETURNING `+feedCols, checked, clip(fetchErr.Error(), 200), fails, max(checked+int64(delay.Seconds()), response.PollNotBefore), id))
			if err != nil {
				return err
			}
			return f.log(ctx, tx)
		}
		var sourceTitle, iconURL *string
		if parsed != nil {
			title := clip(parsed.Title, 200)
			sourceTitle = &title
			icon := ""
			if parsed.Image != nil {
				icon = rasterURL(parsed.Image.URL, response.URL)
			}
			if icon == "" {
				icon = faviconSite(parsed.Link, response.URL)
			}
			iconURL = &icon
			// Standard feeds normally list newest first; insert in reverse order
			// so those entries also land first in ID-ordered history.
			for i := len(previews) - 1; i >= 0; i-- {
				if err := insertItem(ctx, tx, id, parsed.Items[i], response.URL, previews[i]); err != nil {
					return err
				}
			}
		} else if response.NotModified && previousIcon == "" {
			// Existing feeds can start discovery without clearing their validators.
			icon := faviconSite("", response.URL)
			iconURL = &icon
		}
		f, err := scanFeed(tx.QueryRowContext(ctx, `UPDATE feeds SET last_checked=?,last_success=?,poll_error='',failures=0,
next_poll=?,etag=?,last_modified=?,source_title=coalesce(?,source_title),
icon_revision=icon_revision+CASE WHEN coalesce(?,icon_url)<>icon_url THEN 1 ELSE 0 END,
icon_url=coalesce(?,icon_url) WHERE id=? RETURNING `+feedCols,
			checked, checked, max(checked+int64(pollInterval.Seconds()), response.PollNotBefore), response.Validators.ETag, response.Validators.LastModified, sourceTitle, iconURL, iconURL, id))
		if err != nil {
			return err
		}
		return f.log(ctx, tx)
	})
}

func insertItem(ctx context.Context, tx *sql.Tx, feedID int64, item *gofeed.Item, base *url.URL, preview articlePreview) error {
	var published *int64
	if item.PublishedParsed != nil {
		value := item.PublishedParsed.Unix()
		published = &value
	}
	content := item.Content
	if content == "" {
		content = item.Description
	}
	link := articleURL(item.Link, base)
	key := "id:" + strings.TrimSpace(item.GUID)
	if key == "id:" {
		switch {
		case link != "":
			key = "url:" + link
		case item.Title != "" || item.Published != "":
			key = "title-date:" + item.Title + "\x00" + item.Published
		default:
			key = "text:" + content
		}
	}
	hash := sha256.Sum256([]byte(key))
	itemKey := hex.EncodeToString(hash[:])
	imageURL, attachment := itemMedia(item, base)
	contentBase := ""
	if link == "" && base != nil {
		u := *base
		u.RawQuery, u.ForceQuery = "", false
		contentBase = articleURL(u.String(), nil)
	}
	a, err := scanArticle(tx.QueryRowContext(ctx, `INSERT INTO articles(feed_id,item_key,title,url,published,content,content_base,image_url,attachment_url,excerpt,author)
SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM articles WHERE feed_id=? AND item_key=?)
RETURNING `+articleReturning, feedID, itemKey, clip(item.Title, 512), link, published,
		clip(content, 64<<10), contentBase, imageURL, attachment, preview.excerpt, preview.author, feedID, itemKey))
	if errors.Is(err, errNotFound) {
		return nil // No update to (or change log for) an existing item.
	}
	if err != nil {
		return err
	}
	return a.log(ctx, tx)
}

// Only look at explicit media declarations, not the parser's inferred Item.Image.
func itemMedia(item *gofeed.Item, base *url.URL) (imageURL, attachment string) {
	consider := func(raw, declared, medium string) {
		kind, _, _ := mime.ParseMediaType(declared)
		if declared == "" && medium != "" {
			kind = medium + "/"
		}
		switch {
		case imageURL == "" && (kind == "image/jpeg" || kind == "image/png" || kind == "image/"):
			imageURL = rasterURL(raw, base)
		case attachment == "" && (strings.HasPrefix(kind, "audio/") || strings.HasPrefix(kind, "video/")):
			attachment = articleURL(raw, base)
		}
	}
	for _, enclosure := range item.Enclosures {
		consider(enclosure.URL, enclosure.Type, "")
	}
	// gofeed maps the Media RSS namespace to "media" regardless of prefix.
	media := item.Extensions["media"]
	considerMedia := func(entries []ext.Extension) {
		for _, content := range entries {
			consider(content.Attrs["url"], content.Attrs["type"], content.Attrs["medium"])
		}
	}
	considerMedia(media["content"])
	for _, group := range media["group"] {
		considerMedia(group.Children["content"])
	}
	if imageURL == "" {
		imageURL = mediaThumbnailImageURL(media, base)
	}
	return
}

func mediaThumbnailImageURL(media map[string][]ext.Extension, base *url.URL) string {
	firstValid := func(thumbnails []ext.Extension) string {
		for _, thumbnail := range thumbnails {
			if u := thumbnailOnlyImageURL(thumbnail.Attrs["url"], base); u != "" {
				return u
			}
		}
		return ""
	}
	// gofeed buckets children by local name; order is retained within each slice.
	inScope := func(children map[string][]ext.Extension) string {
		if u := firstValid(children["thumbnail"]); u != "" {
			return u
		}
		for _, content := range children["content"] {
			if u := firstValid(content.Children["thumbnail"]); u != "" {
				return u
			}
		}
		return ""
	}
	if u := inScope(media); u != "" {
		return u
	}
	for _, group := range media["group"] {
		if u := inScope(group.Children); u != "" {
			return u
		}
	}
	return ""
}

func articleURL(raw string, base *url.URL) string {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || raw == "" {
		return ""
	}
	if base != nil {
		u = base.ResolveReference(u)
	}
	if (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil || len(u.String()) > maxFeedURL {
		return ""
	}
	return u.String()
}

func clip(s string, size int) string {
	s = strings.ToValidUTF8(s, "\uFFFD")
	if len(s) <= size {
		return s
	}
	for !utf8.RuneStart(s[size]) {
		size--
	}
	return s[:size]
}
