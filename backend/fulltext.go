package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"codeberg.org/readeck/go-readability/v2"
	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
)

const (
	maxPageHTML     = 1 << 20
	maxFulltextHTML = 64 << 10
	maxPageTokens   = 5000
	maxPageDepth    = 64
	maxPageTitle    = 512 // bytes used by Readability's per-heading title comparison
)

var (
	errFulltextBusy        = errors.New("full article extraction is busy; try again shortly")
	errFulltextUnavailable = errors.New("full article is unavailable; use the feed excerpt")
)

type fulltext struct {
	HTML string `json:"html"`
	Base string `json:"base_url"`
}

type fulltextService struct {
	db    *sql.DB
	fetch fetcher

	mu     sync.Mutex
	active map[int64]bool
}

func (s *fulltextService) get(ctx context.Context, id int64) (fulltext, error) {
	var raw string
	var cached fulltext
	// An existing result needs neither a transport slot nor article flags/body.
	lookup := func() error {
		return found(s.db.QueryRowContext(ctx, `SELECT a.url,coalesce(t.html,''),coalesce(t.base_url,'')
FROM articles a LEFT JOIN article_fulltext t ON t.article_id=a.id WHERE a.id=?`, id).Scan(&raw, &cached.HTML, &cached.Base))
	}
	if err := lookup(); err != nil || cached.HTML != "" {
		return cached, err
	}
	s.mu.Lock()
	if len(s.active) >= 2 || s.active[id] {
		s.mu.Unlock()
		return fulltext{}, errFulltextBusy
	}
	s.active[id] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.active, id)
		s.mu.Unlock()
	}()
	// Another request may have completed (or the feed been deleted) between
	// the first read and acquiring the slot. Don't hold SQLite while fetching.
	if err := lookup(); err != nil || cached.HTML != "" {
		return cached, err
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	page, err := s.fetch(ctx, raw, validators{})
	if err != nil || ctx.Err() != nil {
		return fulltext{}, errFulltextUnavailable
	}
	result, err := extractProse(ctx, page)
	if err != nil {
		return fulltext{}, err
	}
	saved, err := s.db.ExecContext(ctx, `INSERT INTO article_fulltext(article_id,html,base_url)
SELECT id,?,? FROM articles WHERE id=? AND url=?`, result.HTML, result.Base, id, raw)
	if ctx.Err() != nil {
		return fulltext{}, errFulltextUnavailable
	}
	if err != nil {
		return fulltext{}, err
	}
	if n, err := saved.RowsAffected(); err != nil {
		return fulltext{}, err
	} else if n == 0 {
		return fulltext{}, errNotFound
	}
	return result, nil
}

func extractProse(ctx context.Context, page fetched) (fulltext, error) {
	if page.URL == nil || len(page.Body) > maxPageHTML || ctx.Err() != nil {
		return fulltext{}, errFulltextUnavailable
	}
	base, err := feedURL(page.URL.String())
	if err != nil {
		return fulltext{}, errFulltextUnavailable
	}
	// Never export a redirect query (which may contain a token) as a link base.
	base.RawQuery, base.ForceQuery = "", false
	reader, err := charset.NewReader(bytes.NewReader(page.Body), page.ContentType)
	if err != nil {
		return fulltext{}, errFulltextUnavailable
	}
	decoded, err := io.ReadAll(io.LimitReader(reader, maxPageHTML+1))
	if err != nil || len(decoded) > maxPageHTML || !utf8.Valid(decoded) || !boundedTokens(ctx, decoded) {
		return fulltext{}, errFulltextUnavailable
	}
	doc, err := html.Parse(bytes.NewReader(decoded))
	if err != nil || !prepareProse(ctx, doc, 0) {
		return fulltext{}, errFulltextUnavailable
	}
	parser := readability.NewParser()
	parser.MaxElemsToParse = maxPageTokens
	parser.DisableJSONLD = true
	article, err := parser.ParseAndMutate(doc, base)
	if err != nil || article.Node == nil || ctx.Err() != nil {
		return fulltext{}, errFulltextUnavailable
	}
	var prose boundedHTML
	if err := article.RenderHTML(&prose); err != nil || ctx.Err() != nil {
		return fulltext{}, errFulltextUnavailable
	}
	// The parser may return a tiny fallback (e.g. a JS shell or link to sign in).
	var text strings.Builder
	if err := article.RenderText(&text); err != nil || ctx.Err() != nil || utf8.RuneCountInString(strings.TrimSpace(text.String())) < 120 {
		return fulltext{}, errFulltextUnavailable
	}
	return fulltext{HTML: prose.String(), Base: base.String()}, nil
}

func boundedTokens(ctx context.Context, input []byte) bool {
	z := html.NewTokenizer(bytes.NewReader(input))
	for range maxPageTokens {
		if ctx.Err() != nil {
			return false
		}
		switch z.Next() {
		case html.ErrorToken:
			return z.Err() == io.EOF
		case html.StartTagToken, html.SelfClosingTagToken:
			_, more := z.TagName()
			for count := 0; more; count++ {
				if count == 64 {
					return false
				}
				_, _, more = z.TagAttr()
			}
		}
	}
	return false
}

// Bound recursion before Readability's DOM passes. The HTML parser handles
// implied/omitted end tags; a tokenizer alone can't measure real tree depth.
// Drop non-prose subtrees before extraction, not after they affect scoring.
func prepareProse(ctx context.Context, node *html.Node, depth int) bool {
	if depth > maxPageDepth || ctx.Err() != nil {
		return false
	}
	for child, next := node.FirstChild, (*html.Node)(nil); child != nil; child = next {
		next = child.NextSibling
		if child.Type == html.ElementNode {
			if child.Namespace != "" {
				node.RemoveChild(child)
				continue
			}
			switch child.Data {
			case "title":
				if !boundedPageTitle(child) {
					node.RemoveChild(child)
					continue
				}
			case "script", "style", "link", "meta", "base", "noscript", "template", "iframe", "object", "embed", "form", "audio", "video":
				node.RemoveChild(child)
				continue
			case "img":
				for _, attr := range child.Attr {
					if attr.Key == "alt" && len(attr.Val) <= maxFeedURL {
						node.InsertBefore(&html.Node{Type: html.TextNode, Data: attr.Val}, child)
						break
					}
				}
				node.RemoveChild(child)
				continue
			}
			attrs := child.Attr[:0]
			for _, attr := range child.Attr {
				if len(attr.Val) > maxFeedURL || attr.Namespace != "" {
					continue
				}
				switch attr.Key {
				case "id", "class", "name", "href", "role", "aria-hidden", "hidden", "style", "colspan", "rowspan":
					attrs = append(attrs, attr)
				}
			}
			child.Attr = attrs
		}
		if !prepareProse(ctx, child, depth+1) {
			return false
		}
	}
	return true
}

// The HTML parser gives title elements only text children. Ignore oversized
// page titles so Readability cannot repeatedly tokenize a large string for
// every heading. This title is not the article title displayed in Dripfeed.
func boundedPageTitle(title *html.Node) bool {
	budget := maxPageTitle
	for child := title.FirstChild; child != nil; child = child.NextSibling {
		budget -= len(child.Data)
		if budget < 0 {
			return false
		}
	}
	return true
}

type boundedHTML struct{ bytes.Buffer }

// Keep StringWriter bounded too: html.Render may use it directly.
func (b *boundedHTML) WriteString(s string) (int, error) {
	if len(s) > maxFulltextHTML-b.Len() {
		return 0, errFulltextUnavailable
	}
	return b.Buffer.WriteString(s)
}

func (b *boundedHTML) Write(p []byte) (int, error) {
	if len(p) > maxFulltextHTML-b.Len() {
		return 0, errFulltextUnavailable
	}
	return b.Buffer.Write(p)
}

func (b *boundedHTML) WriteByte(c byte) error {
	if b.Len() == maxFulltextHTML {
		return errFulltextUnavailable
	}
	return b.Buffer.WriteByte(c)
}
