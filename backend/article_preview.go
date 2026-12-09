package main

import (
	"strings"
	"unicode"

	"github.com/mmcdole/gofeed"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

const (
	maxPreviewHTML  = 16 << 10
	maxExcerptRunes = 480
	maxAuthorBytes  = 256
)

type articlePreview struct {
	excerpt string
	author  string
}

func previewForItem(item *gofeed.Item) (p articlePreview) {
	p.excerpt = previewText(item.Description, maxExcerptRunes)
	if p.excerpt == "" && item.Content != item.Description {
		p.excerpt = previewText(item.Content, maxExcerptRunes)
	}
	for _, person := range item.Authors {
		if person != nil {
			// Only display a name, never contact metadata or the author's URI.
			name := previewText(person.Name, maxAuthorBytes)
			if p.author = strings.TrimSpace(clip(name, maxAuthorBytes)); p.author != "" {
				break
			}
		}
	}
	return
}

// Parse an inert, bounded prefix. Collect only prose text nodes, never
// attributes, markup, or payloads from hidden and non-prose elements.
func previewText(fragment string, limit int) string {
	if fragment == "" {
		return ""
	}
	context := &html.Node{Type: html.ElementNode, DataAtom: atom.Div, Data: "div"}
	nodes, err := html.ParseFragment(strings.NewReader(fragment[:min(len(fragment), maxPreviewHTML)]), context)
	if err != nil {
		return ""
	}
	var text strings.Builder
	runes, gap := 0, false
	var visit func(*html.Node) bool
	visit = func(n *html.Node) bool {
		switch n.Type {
		case html.TextNode:
			for _, r := range n.Data {
				if unicode.IsSpace(r) || unicode.IsControl(r) {
					gap = true
					continue
				}
				if gap && runes > 0 && runes < limit {
					text.WriteByte(' ')
					runes++
				}
				gap = false
				if runes == limit {
					return false
				}
				text.WriteRune(r)
				runes++
			}
		case html.ElementNode:
			if n.Namespace != "" {
				return true
			}
			switch n.DataAtom {
			case atom.Script, atom.Style, atom.Template, atom.Noscript, atom.Iframe, atom.Object, atom.Embed,
				atom.Nav, atom.Footer, atom.Aside, atom.Form, atom.Audio, atom.Video, atom.Title:
				return true
			}
			for _, attr := range n.Attr {
				if attr.Key == "hidden" || (attr.Key == "aria-hidden" && strings.EqualFold(strings.TrimSpace(attr.Val), "true")) {
					return true
				}
			}
			block := false
			switch n.DataAtom {
			case atom.P, atom.Div, atom.Br, atom.Hr, atom.Li, atom.H1, atom.H2, atom.H3, atom.H4, atom.H5, atom.H6,
				atom.Blockquote, atom.Section, atom.Article, atom.Tr, atom.Td, atom.Th, atom.Pre, atom.Figcaption:
				block = true
				gap = true
			}
			for child := n.FirstChild; child != nil; child = child.NextSibling {
				if !visit(child) {
					return false
				}
			}
			gap = gap || block
		}
		return true
	}
	for _, node := range nodes {
		if !visit(node) {
			return strings.TrimSpace(text.String()) + "…"
		}
	}
	return text.String()
}
