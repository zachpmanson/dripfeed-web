package main

import (
	"bytes"
	"context"
	"crypto/cipher"
	"database/sql"
	"encoding/xml"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	maxOPMLBytes    = 1 << 20
	maxOPMLDepth    = 32
	maxOPMLTokens   = 8192
	maxOPMLOutlines = 1024
	maxOPMLAttrs    = 32
)

type opmlResult struct {
	FeedsAdded          int `json:"feeds_added"`
	FoldersAdded        int `json:"folders_added"`
	DuplicateFeeds      int `json:"duplicate_feeds"`
	InvalidFeeds        int `json:"invalid_feeds"`
	UnsupportedOutlines int `json:"unsupported_outlines"`
}

type opmlSubscription struct {
	url, title, folder string
	credentials        *feedCredentials
}

type opmlCatalog struct {
	folders []string
	feeds   []opmlSubscription
	skips   opmlResult
}

func opmlImport(db *sql.DB, feedKey cipher.AEAD) endpoint {
	return func(w http.ResponseWriter, r *http.Request) (any, error) {
		kind, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || kind != "application/xml" || len(r.Header.Values("Content-Type")) != 1 ||
			(len(params) != 0 && (len(params) != 1 || !strings.EqualFold(params["charset"], "utf-8"))) {
			return nil, invalid("expected Content-Type: application/xml (UTF-8)")
		}
		if r.URL.RawQuery != "" || r.URL.ForceQuery || len(r.Header.Values("Content-Encoding")) != 0 {
			return nil, invalid("OPML import does not accept query parameters or encoded request bodies")
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxOPMLBytes))
		if err != nil {
			return nil, invalid("expected an OPML file of at most 1 MiB")
		}
		catalog, err := parseOPML(data)
		if err != nil {
			return nil, err
		}
		return mergeOPML(r.Context(), db, catalog, feedKey)
	}
}

var (
	opmlDeclaration = regexp.MustCompile(`^version[ \t\r\n]*=[ \t\r\n]*("1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?i:"utf-8"|'utf-8'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*("(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*$`)
	// encoding/xml checks names and quoted values but accepts adjacent attributes
	// without the required separating whitespace. Check the raw start tag too.
	opmlStartTag       = regexp.MustCompile(`^<[^ \t\r\n/>]+(?:[ \t\r\n]+[^ \t\r\n=/>]+[ \t\r\n]*=[ \t\r\n]*(?:"[^"]*"|'[^']*'))*[ \t\r\n]*/?>$`)
	opmlAttrWhitespace = strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ", "\t", " ")
	// Look only at the authority, independently of whether the rest of the URL parses.
	opmlUserinfo = regexp.MustCompile(`^(?:[A-Za-z][A-Za-z0-9+.-]*:)?//[^/?#]*@`)
)

func validXMLChar(r rune) bool {
	return r == '\t' || r == '\n' || r == '\r' || r >= 0x20 && r <= 0xd7ff ||
		r >= 0xe000 && r <= 0xfffd || r >= 0x10000 && r <= utf8.MaxRune
}

// RawToken checks reference syntax but replaces surrogate references with U+FFFD.
// Check the original values in start tags and ordinary character data.
func validOPMLReferences(raw []byte) bool {
	for {
		_, tail, ok := bytes.Cut(raw, []byte("&#"))
		if !ok {
			return true
		}
		digits, rest, ok := bytes.Cut(tail, []byte(";"))
		if !ok {
			return false
		}
		base := 10
		if bytes.HasPrefix(digits, []byte("x")) {
			base, digits = 16, digits[1:]
		}
		n, err := strconv.ParseUint(string(digits), base, 32)
		if err != nil || !validXMLChar(rune(n)) {
			return false
		}
		raw = rest
	}
}

func parseOPML(data []byte) (out opmlCatalog, _ error) {
	const malformed = invalid("expected a well-formed UTF-8 OPML document with one body")
	if !utf8.Valid(data) || bytes.IndexFunc(data, func(r rune) bool { return !validXMLChar(r) }) >= 0 {
		return out, malformed
	}
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	d := xml.NewDecoder(bytes.NewReader(data))
	// This decoder has no custom entities or charset reader and never fetches.
	const xmlNS = "http://www.w3.org/XML/1998/namespace"
	const xmlnsNS = "http://www.w3.org/2000/xmlns/"
	type frame struct {
		name   xml.Name
		ns     map[string]string
		folder string
		leaf   bool
	}
	var stack []frame
	var root, head, body, inHead bool
	outlines := 0
	for count := 0; ; count++ {
		start := d.InputOffset()
		// RawToken preserves prefixes. Token accepts undeclared prefixes and
		// compares expanded end tags; validate both against the bounded stack.
		token, err := d.RawToken()
		if err == io.EOF {
			break
		}
		if err != nil {
			return out, malformed
		}
		if count >= maxOPMLTokens {
			return out, invalid("OPML document has too many XML tokens")
		}
		depth := len(stack)
		raw := data[start:d.InputOffset()]
		switch token := token.(type) {
		case xml.Directive:
			return out, invalid("OPML must not contain DOCTYPE or other XML directives")
		case xml.ProcInst:
			if start != 0 || token.Target != "xml" || len(raw) < 6 ||
				!strings.ContainsRune(" \t\r\n", rune(raw[5])) || !opmlDeclaration.Match(token.Inst) {
				return out, invalid("OPML must not contain XML processing instructions other than a UTF-8 XML declaration")
			}
		case xml.CharData:
			if !bytes.HasPrefix(raw, []byte("<![CDATA[")) && !validOPMLReferences(raw) {
				return out, malformed
			}
			if !inHead {
				text := []byte(token)
				if depth == 0 {
					text = raw
				}
				if len(bytes.Trim(text, " \t\r\n")) != 0 {
					return out, malformed
				}
			}
		case xml.EndElement:
			if depth == 0 || stack[depth-1].name != token.Name {
				return out, malformed
			}
			stack = stack[:depth-1]
			if depth == 2 {
				inHead = false
			}
		case xml.StartElement:
			if depth >= maxOPMLDepth || len(token.Attr) > maxOPMLAttrs {
				return out, invalid("OPML XML is too deeply nested or has too many attributes")
			}
			if !opmlStartTag.Match(raw) || !validOPMLReferences(raw) {
				return out, malformed
			}
			if len(token.Attr) != 0 && bytes.ContainsAny(raw, "\t\r\n") {
				// Normalize before decoding so character references retain their values.
				// Outside quotes this replacement only changes tag-separating whitespace.
				d := xml.NewDecoder(strings.NewReader(opmlAttrWhitespace.Replace(string(raw))))
				decoded, err := d.RawToken()
				normalized, ok := decoded.(xml.StartElement)
				if err != nil || !ok {
					return out, malformed
				}
				token = normalized
			}
			next := frame{name: token.Name}
			for _, attr := range token.Attr {
				prefix := attr.Name.Local
				if attr.Name == (xml.Name{Local: "xmlns"}) {
					prefix = ""
				} else if attr.Name.Space != "xmlns" {
					continue
				}
				if _, exists := next.ns[prefix]; exists || prefix == "xmlns" || attr.Value == xmlnsNS ||
					(prefix == "xml") != (attr.Value == xmlNS) || (prefix != "" && attr.Value == "") {
					return out, malformed
				}
				if next.ns == nil {
					next.ns = make(map[string]string)
				}
				next.ns[prefix] = attr.Value
			}
			resolve := func(name xml.Name, attribute bool) (xml.Name, bool) {
				if strings.ContainsRune(name.Local, ':') {
					return name, false
				}
				switch {
				case name.Space == "xml":
					name.Space = xmlNS
				case name.Space == "xmlns":
					name.Space = xmlnsNS
					return name, attribute
				case attribute && name.Space == "":
					if name.Local == "xmlns" {
						name.Space = xmlnsNS
					}
				default:
					prefix := name.Space
					uri, found := next.ns[prefix]
					for i := depth - 1; !found && i >= 0; i-- {
						uri, found = stack[i].ns[prefix]
					}
					name.Space = uri
					return name, found || prefix == ""
				}
				return name, true
			}
			name, ok := resolve(token.Name, false)
			if !ok {
				return out, malformed
			}
			if name.Space == "http://www.w3.org/2001/XInclude" {
				return out, invalid("OPML must not contain external inclusions")
			}
			seen := make(map[xml.Name]bool, len(token.Attr))
			attrs := make(map[string]string, len(token.Attr))
			for _, attr := range token.Attr {
				name, ok := resolve(attr.Name, true)
				if !ok || seen[name] {
					return out, malformed
				}
				seen[name] = true
				if name == (xml.Name{Space: xmlNS, Local: "base"}) {
					return out, invalid("OPML must not contain xml:base")
				}
				if name.Space == "" {
					attrs[name.Local] = attr.Value
				}
			}
			switch {
			case depth == 0 && !root && name == (xml.Name{Local: "opml"}):
				root = true
			case depth == 1 && !head && !body && name == (xml.Name{Local: "head"}):
				head, inHead = true, true
			case depth == 1 && !body && name == (xml.Name{Local: "body"}):
				body = true
			case inHead:
				// Head metadata, such as the export timestamp, is not imported.
			case depth >= 2 && name == (xml.Name{Local: "outline"}) && !stack[depth-1].leaf:
				outlines++
				if outlines > maxOPMLOutlines {
					return out, invalid("OPML document has more than 1024 outlines")
				}
				next.folder = stack[depth-1].folder
				kind := strings.ToLower(strings.TrimSpace(attrs["type"]))
				if kind == "include" || kind == "link" {
					return out, invalid("OPML external include and link outlines are not supported")
				}
				title := attrs["title"]
				if strings.TrimSpace(title) == "" {
					title = attrs["text"]
				}
				if rawURL, hasURL := attrs["xmlUrl"]; hasURL {
					next.leaf = true
					rawURL = strings.TrimSpace(rawURL)
					entry, err := parseOPMLSubscription(rawURL, title, next.folder)
					if err != nil {
						return out, err
					}
					if entry.url == "" {
						out.skips.InvalidFeeds++
						break
					}
					out.feeds = append(out.feeds, entry)
				} else if name := strings.TrimSpace(title); (kind == "" || kind == "folder") && attrs["url"] == "" && name != "" && len(name) <= 200 {
					next.folder = name
					out.folders = append(out.folders, name)
				} else if kind == "rss" || kind == "atom" {
					next.leaf = true
					out.skips.InvalidFeeds++
				} else {
					out.skips.UnsupportedOutlines++
				}
			default:
				return out, malformed
			}
			stack = append(stack, next)
		}
	}
	if !root || !body || len(stack) != 0 {
		return out, malformed
	}
	return out, nil
}

func parseOPMLSubscription(rawURL, title, folder string) (opmlSubscription, error) {
	var credentials *feedCredentials
	const invalidProtected = invalid("OPML contains an invalid protected feed. Basic Auth credentials require a valid HTTPS feed URL; nothing was imported")
	if opmlUserinfo.MatchString(rawURL) {
		u, err := url.Parse(rawURL)
		if err != nil || u.User == nil || u.Scheme != "https" {
			return opmlSubscription{}, invalidProtected
		}
		pass, _ := u.User.Password()
		pair := feedCredentials{username: u.User.Username(), password: pass}
		if !pair.valid() {
			return opmlSubscription{}, invalidProtected
		}
		credentials = &pair
		u.User = nil
		rawURL = u.String()
		// Some exporters copy the credential-bearing URL into title/text.
		// Use the normal title fallback until the publisher is polled.
		title = ""
	}
	u, err := feedURL(rawURL)
	if err != nil {
		if credentials != nil {
			return opmlSubscription{}, invalidProtected
		}
		return opmlSubscription{}, nil // Count an invalid public feed as a skip.
	}
	if strings.TrimSpace(title) == "" || title == u.String() {
		title = ""
	}
	return opmlSubscription{url: u.String(), title: clip(title, 200), folder: folder, credentials: credentials}, nil
}

func mergeOPML(ctx context.Context, db *sql.DB, catalog opmlCatalog, feedKey cipher.AEAD) (opmlResult, error) {
	result := catalog.skips
	err := transact(ctx, db, func(tx *sql.Tx) error {
		folders, err := listFolders(ctx, tx)
		if err != nil {
			return err
		}
		feeds, err := listFeeds(ctx, tx)
		if err != nil {
			return err
		}
		folderIDs := make(map[string]int64, len(folders))
		for _, f := range folders { // ID order: reuse the oldest exact match.
			if folderIDs[f.Name] == 0 {
				folderIDs[f.Name] = f.ID
			}
		}
		urls := make(map[string]bool, len(feeds))
		for _, f := range feeds {
			urls[f.URL] = true // Existing subscriptions were already normalized.
		}
		for _, name := range catalog.folders {
			if folderIDs[name] != 0 {
				continue
			}
			if len(folders)+result.FoldersAdded >= catalogLimit {
				return conflict("OPML import would exceed the folder limit; nothing was imported")
			}
			f := folder{Name: name}
			if err := tx.QueryRowContext(ctx, `INSERT INTO folders(name) VALUES(?) RETURNING id`, name).Scan(&f.ID); err != nil {
				return err
			}
			if err := f.log(ctx, tx); err != nil {
				return err
			}
			folderIDs[name] = f.ID
			result.FoldersAdded++
		}
		keyVerified := false
		for _, entry := range catalog.feeds {
			if urls[entry.url] {
				result.DuplicateFeeds++
				continue
			}
			if len(feeds)+result.FeedsAdded >= catalogLimit {
				return conflict("OPML import would exceed the feed limit; nothing was imported")
			}
			if entry.credentials != nil && !keyVerified {
				if err := verifyFeedKey(ctx, tx, feedKey); err != nil {
					return err
				}
				keyVerified = true
			}
			var folderID *int64
			if id := folderIDs[entry.folder]; id != 0 {
				folderID = &id
			}
			f, err := scanFeed(tx.QueryRowContext(ctx, `INSERT INTO feeds(url,title,folder_id) VALUES(?,?,?) RETURNING `+feedCols,
				entry.url, entry.title, folderID))
			if err != nil {
				return err
			}
			if entry.credentials != nil {
				if err := insertFeedCredentials(ctx, tx, f, *entry.credentials, feedKey); err != nil {
					return err
				}
			}
			if err := f.log(ctx, tx); err != nil {
				return err
			}
			urls[entry.url] = true
			result.FeedsAdded++
		}
		return nil
	})
	if err != nil {
		return opmlResult{}, err
	}
	return result, nil
}
