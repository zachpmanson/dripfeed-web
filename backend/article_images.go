package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"io"
	"mime"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	xdraw "golang.org/x/image/draw"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

const (
	maxArticleImages = 3
	maxArticleRaster = 384 << 10
	imageSlotAttr    = "data-dripfeed-image"
)

var (
	articleRasterProfile = rasterProfile{512 << 10, 4 << 20, 4096, 768, 192 << 10, 2200 * time.Millisecond}
	iconRasterProfile    = rasterProfile{128 << 10, 1 << 20, 2048, 48, 16 << 10, 2500 * time.Millisecond}
	errImageBusy         = errors.New("images are busy; try again shortly")
	errImageUnavailable  = errors.New("images are unavailable")
)

type rasterProfile struct {
	input, pixels, dimension, edge, output int
	timeout                                time.Duration
}

type raster struct {
	MIME string `json:"mime"`
	Data []byte `json:"data"`
}

func imageFetcher(lookup resolver, connect connector, origin string, p rasterProfile, slots chan struct{}) fetcher {
	return resourceFetcher(lookup, connect, fetchProfile{
		accept: "image/png, image/jpeg", kinds: []string{"image/png", "image/jpeg"}, timeout: p.timeout, maxBody: p.input,
	}, origin, slots)
}

func rasterURL(raw string, base *url.URL) string {
	u, err := feedURL(articleURL(raw, base))
	if err != nil {
		return ""
	}
	return u.String()
}

// articles.image_url is empty, a validated HTTP(S) reader enclosure URL,
// or this reserved prefix followed by a validated HTTP(S) thumbnail-only URL.
// A tagged value is not itself fetchable, including by older binaries.
const thumbnailOnlyPrefix = "thumbnail:"

func thumbnailOnlyImageURL(raw string, base *url.URL) string {
	if u := rasterURL(raw, base); u != "" {
		return thumbnailOnlyPrefix + u
	}
	return ""
}

func newspaperImageURL(stored string) string {
	return strings.TrimPrefix(stored, thumbnailOnlyPrefix)
}

func readerEnclosureURL(stored string) string {
	if strings.HasPrefix(stored, thumbnailOnlyPrefix) {
		return ""
	}
	return stored
}

func fetchRaster(ctx context.Context, fetch fetcher, raw string, p rasterProfile, output int) (raster, error) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	result, err := fetch(ctx, raw, validators{})
	if errors.Is(err, errImageBusy) {
		return raster{}, errImageBusy
	}
	if err != nil || ctx.Err() != nil || len(result.Body) > p.input {
		return raster{}, nil
	}
	kind, _, err := mime.ParseMediaType(result.ContentType)
	var config func(r io.Reader) (image.Config, error)
	var decode func(r io.Reader) (image.Image, error)
	switch {
	case err == nil && kind == "image/jpeg":
		config, decode = jpeg.DecodeConfig, jpeg.Decode
	case err == nil && kind == "image/png":
		config, decode = png.DecodeConfig, png.Decode
	default:
		return raster{}, nil
	}
	input := bytes.NewReader(result.Body)
	guarded := rasterReader{ctx, input}
	c, err := config(guarded)
	if err != nil || ctx.Err() != nil || c.Width < 1 || c.Height < 1 ||
		c.Width > p.dimension || c.Height > p.dimension || c.Width*c.Height > p.pixels {
		return raster{}, nil
	}
	input.Reset(result.Body)
	source, err := decode(guarded)
	if err != nil || ctx.Err() != nil || source.Bounds() != image.Rect(0, 0, c.Width, c.Height) {
		return raster{}, nil
	}
	large := p == newspaperRasterProfile
	edge := min(p.edge, max(c.Width, c.Height))
	for ctx.Err() == nil {
		asset, err := encodeRaster(ctx, source, kind, edge, min(output, p.output), large)
		if err == nil && ctx.Err() == nil {
			return asset, nil
		}
		// A detailed PNG can exceed the byte cap. Downsize the same decoded
		// source rather than losing the card image or fetching it again.
		if !large || !errors.Is(err, errImageUnavailable) || edge <= thumbnailRasterProfile.edge {
			break
		}
		edge = max(edge/2, thumbnailRasterProfile.edge)
	}
	return raster{}, nil
}

func encodeRaster(ctx context.Context, source image.Image, kind string, edge, limit int, smooth bool) (raster, error) {
	width, height := source.Bounds().Dx(), source.Bounds().Dy()
	largest := max(width, height)
	w, h := max(1, width*edge/largest), max(1, height*edge/largest)
	// Start with fresh 8-bit pixels, even if the publisher image fits as-is.
	// The encoder never receives publisher metadata, ancillary chunks or bytes.
	clean := image.NewNRGBA(image.Rect(0, 0, w, h))
	if edge == largest {
		draw.Draw(clean, clean.Bounds(), source, image.Point{}, draw.Src)
	} else if smooth {
		// ApproxBiLinear avoids a full intermediate float buffer per job.
		xdraw.ApproxBiLinear.Scale(clean, clean.Bounds(), source, source.Bounds(), draw.Src, nil)
	} else {
		for y := range h {
			if err := ctx.Err(); err != nil {
				return raster{}, err
			}
			for x := range w {
				clean.Set(x, y, source.At(x*width/w, y*height/h))
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return raster{}, err
	}
	encoded := rasterBuffer{ctx: ctx, limit: limit}
	var err error
	if kind == "image/jpeg" {
		err = jpeg.Encode(&encoded, clean, &jpeg.Options{Quality: 80})
	} else {
		err = (&png.Encoder{CompressionLevel: png.BestSpeed}).Encode(&encoded, clean)
	}
	if err != nil {
		return raster{}, err
	}
	return raster{MIME: kind, Data: encoded.buf.Bytes()}, nil
}

type rasterReader struct {
	ctx   context.Context
	input io.Reader
}

func (r rasterReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.input.Read(p)
}

type rasterBuffer struct {
	buf   bytes.Buffer
	ctx   context.Context
	limit int
}

func (b *rasterBuffer) Write(p []byte) (int, error) {
	if err := b.ctx.Err(); err != nil {
		return 0, err
	}
	if len(p) > b.limit-b.buf.Len() {
		return 0, errImageUnavailable
	}
	return b.buf.Write(p)
}

type imageResult struct {
	fulltext
	Images []raster `json:"images"`
}

type articleImageService struct {
	db       *sql.DB
	fetch    fetcher
	fulltext *fulltextService

	mu     sync.Mutex
	active map[int64]bool
	recent map[int64]time.Time
}

func (s *articleImageService) acquire(id int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if len(s.active) >= 2 || s.active[id] || now.Before(s.recent[id]) {
		return false
	}
	for key, until := range s.recent {
		if !now.Before(until) {
			delete(s.recent, key)
		}
	}
	if len(s.recent) >= 2*catalogLimit {
		return false
	}
	s.active[id], s.recent[id] = true, now.Add(2*time.Second)
	return true
}

func (s *articleImageService) get(ctx context.Context, id int64, extracted bool) (imageResult, error) {
	var source fulltext
	var enclosure string
	if err := found(s.db.QueryRowContext(ctx, `SELECT content,coalesce(nullif(url,''),content_base),image_url FROM articles WHERE id=?`, id).
		Scan(&source.HTML, &source.Base, &enclosure)); err != nil {
		return imageResult{}, err
	}
	if !s.acquire(id) {
		return imageResult{}, errImageBusy
	}
	defer func() {
		s.mu.Lock()
		delete(s.active, id)
		s.mu.Unlock()
	}()
	work, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if extracted {
		var err error
		source, err = s.fulltext.get(work, id)
		if err != nil {
			return imageResult{}, err
		}
		enclosure = ""
	}
	result, err := markImages(work, s.fetch, source, readerEnclosureURL(enclosure))
	if err != nil {
		return imageResult{}, err
	}
	var exists bool
	// The handler context still has time to verify ownership of a partial result.
	if err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM articles WHERE id=?)`, id).Scan(&exists); err != nil {
		return imageResult{}, err
	}
	if !exists {
		return imageResult{}, errNotFound
	}
	return result, nil
}

func markImages(ctx context.Context, fetch fetcher, source fulltext, enclosure string) (imageResult, error) {
	result := imageResult{fulltext: source, Images: []raster{}}
	if len(source.HTML) > maxFulltextHTML || !boundedTokens(ctx, []byte(source.HTML)) {
		return imageResult{}, errImageUnavailable
	}
	roots, err := html.ParseFragment(strings.NewReader(source.HTML), &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div})
	if err != nil {
		return imageResult{}, errImageUnavailable
	}
	base, _ := url.Parse(source.Base)
	seen := make(map[string]bool)
	remaining := maxArticleRaster
	var busy bool
	mark := func(node *html.Node, src, alt string) {
		node.Attr = []html.Attribute{{Key: "alt", Val: clip(alt, 2048)}}
		if len(seen) >= maxArticleImages || remaining == 0 || ctx.Err() != nil {
			return
		}
		raw := rasterURL(src, base)
		if raw == "" || seen[raw] {
			return
		}
		seen[raw] = true
		asset, err := fetchRaster(ctx, fetch, raw, articleRasterProfile, remaining)
		busy = busy || errors.Is(err, errImageBusy)
		if len(asset.Data) != 0 {
			slot := strconv.Itoa(len(result.Images))
			node.Attr = append(node.Attr, html.Attribute{Key: imageSlotAttr, Val: slot})
			remaining -= len(asset.Data)
			result.Images = append(result.Images, asset)
		}
	}
	// Preserve document order; ignore non-reader subtrees and never use srcset
	// or a publisher-supplied slot. Mirrors the relevant client sanitizer rules.
	var candidates []*html.Node
	var walk func(*html.Node, int) bool
	walk = func(node *html.Node, depth int) bool {
		if depth > maxPageDepth {
			return false
		}
		if node.Type == html.ElementNode {
			discard := node.Namespace != ""
			switch node.Data {
			case "audio", "base", "button", "embed", "form", "iframe", "input", "link", "meta", "noscript", "object", "script", "select", "style", "template", "textarea", "video":
				discard = true
			}
			if discard {
				// Keep a harmless empty node instead of serializing ignored markup.
				if node.Parent != nil {
					node.Parent.RemoveChild(node)
				} else {
					*node = html.Node{Type: html.TextNode}
				}
				return true
			}
			if node.Data == "img" {
				candidates = append(candidates, node)
			}
		}
		for child, next := node.FirstChild, (*html.Node)(nil); child != nil; child = next {
			next = child.NextSibling
			if !walk(child, depth+1) {
				return false
			}
		}
		return true
	}
	for _, root := range roots {
		if !walk(root, 0) {
			return imageResult{}, errImageUnavailable
		}
	}
	for _, node := range candidates {
		var src, alt string
		for _, attr := range node.Attr {
			switch attr.Key {
			case "src":
				if src == "" {
					src = attr.Val
				}
			case "alt":
				if alt == "" {
					alt = attr.Val
				}
			}
		}
		mark(node, src, alt)
	}
	if enclosure != "" {
		img := &html.Node{Type: html.ElementNode, Data: "img", DataAtom: atom.Img}
		mark(img, enclosure, "Attached image")
		if len(img.Attr) > 1 {
			roots = append(roots, img)
		}
	}
	if busy && len(result.Images) == 0 {
		return imageResult{}, errImageBusy
	}
	var fragment boundedHTML
	for _, root := range roots {
		if err := html.Render(&fragment, root); err != nil {
			return imageResult{}, errImageUnavailable
		}
	}
	result.HTML = fragment.String()
	return result, nil
}
