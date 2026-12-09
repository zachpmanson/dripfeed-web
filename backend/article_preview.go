package main

import (
	"encoding/xml"
	"mime"
	"net/mail"
	"net/url"
	"strings"
	"unicode"

	"github.com/mmcdole/gofeed"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

const (
	maxPreviewInput = 16 << 10
	maxExcerptRunes = 480
	maxAuthorBytes  = 256
)

type articlePreview struct {
	excerpt string
	author  string
}

type excerptFormat uint8

const (
	excerptSkip excerptFormat = iota
	excerptPlain
	excerptMarkup
)

type excerptFormats struct {
	summary, content excerptFormat
}

// Match the native entry/construct namespaces accepted by gofeed's Atom parser.
func nativeAtomName(name xml.Name) bool {
	switch strings.TrimSpace(name.Space) {
	case "", "http://www.w3.org/2005/Atom", "http://purl.org/atom/ns#":
		return true
	}
	return false
}

func atomExcerptFormat(attrs []xml.Attr) excerptFormat {
	var kind string
	for _, attr := range attrs {
		if attr.Name == (xml.Name{Local: "type"}) {
			kind = attr.Value
			break
		}
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	if strings.Contains(kind, "/") {
		media, _, err := mime.ParseMediaType(kind)
		if err != nil {
			return excerptSkip
		}
		kind = media
	}
	switch kind {
	case "html", "text/html", "xhtml", "application/xhtml+xml":
		return excerptMarkup
	case "", "text":
		return excerptPlain
	}
	if strings.HasPrefix(kind, "text/") && kind != "text/xml" && kind != "text/*" && !strings.HasSuffix(kind, "+xml") {
		return excerptPlain
	}
	return excerptSkip
}

func previewForItem(item *gofeed.Item, formats excerptFormats) (p articlePreview) {
	p.excerpt = formats.summary.text(item.Description)
	if p.excerpt == "" {
		p.excerpt = formats.content.text(item.Content)
	}
	for _, person := range item.Authors {
		if person != nil {
			if p.author = previewAuthor(person.Name); p.author != "" {
				return
			}
		}
	}
	// gofeed stops at the first populated RSS author source, including an
	// email-only <author>. The original DC creators are still available.
	if item.DublinCoreExt != nil {
		for _, creator := range item.DublinCoreExt.Creator {
			if p.author = previewAuthor(creator); p.author != "" {
				return
			}
		}
	}
	return
}

func previewAuthor(name string) string {
	name = clip(name, maxPreviewInput)
	if strings.ContainsRune(name, '@') {
		if address, err := mail.ParseAddress(name); err == nil {
			name = address.Name
		}
	}
	// Some feeds put contact information directly in a name/creator field.
	// Skip contact-like candidates rather than displaying them verbatim.
	for word := range strings.FieldsFuncSeq(name, previewSpace) {
		word = strings.Trim(word, `<>[](){}"',;`)
		if at := strings.IndexByte(word, '@'); at > 0 && at < len(word)-1 {
			return ""
		}
		if colon := strings.IndexByte(word, ':'); colon > 0 && colon < len(word)-1 {
			if u, err := url.Parse(word); err == nil && u.IsAbs() {
				return ""
			}
		}
	}
	text := previewProse{limit: maxAuthorBytes}
	text.write(name)
	return strings.TrimSpace(clip(text.String(), maxAuthorBytes))
}

func (format excerptFormat) text(value string) string {
	switch format {
	case excerptPlain:
		text := previewProse{limit: maxExcerptRunes}
		if !text.write(clip(value, maxPreviewInput)) {
			return text.ellipsized()
		}
		return text.String()
	case excerptMarkup:
		return previewText(value, maxExcerptRunes)
	}
	return ""
}

func previewSpace(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }

type previewProse struct {
	strings.Builder
	limit, runes int
	gap          bool
}

func (p *previewProse) write(value string) bool {
	for _, r := range value {
		if previewSpace(r) {
			p.gap = true
			continue
		}
		if p.gap && p.runes > 0 && p.runes < p.limit {
			p.WriteByte(' ')
			p.runes++
		}
		p.gap = false
		if p.runes == p.limit {
			return false
		}
		p.WriteRune(r)
		p.runes++
	}
	return true
}

func (p *previewProse) ellipsized() string {
	return strings.TrimSpace(p.String()) + "…"
}

// Parse an inert, bounded prefix. Collect only prose text nodes, never
// attributes, markup, or payloads from hidden and non-prose elements.
func previewText(fragment string, limit int) string {
	if fragment == "" {
		return ""
	}
	context := &html.Node{Type: html.ElementNode, DataAtom: atom.Div, Data: "div"}
	nodes, err := html.ParseFragment(strings.NewReader(fragment[:min(len(fragment), maxPreviewInput)]), context)
	if err != nil {
		return ""
	}
	text := previewProse{limit: limit}
	var visit func(*html.Node) bool
	visit = func(n *html.Node) bool {
		switch n.Type {
		case html.TextNode:
			return text.write(n.Data)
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
				text.gap = true
			}
			for child := n.FirstChild; child != nil; child = child.NextSibling {
				if !visit(child) {
					return false
				}
			}
			text.gap = text.gap || block
		}
		return true
	}
	for _, node := range nodes {
		if !visit(node) {
			return text.ellipsized()
		}
	}
	return text.String()
}
