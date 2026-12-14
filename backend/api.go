package main

import (
	"bytes"
	"context"
	"crypto/cipher"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type invalid string

func (e invalid) Error() string { return string(e) }

type endpoint func(http.ResponseWriter, *http.Request) (any, error)

func newAPI(db *sql.DB, origin string, feedKey cipher.AEAD) http.Handler {
	return newAPIWithThumbnails(db, origin, feedKey, false)
}

func newAPIWithThumbnails(db *sql.DB, origin string, feedKey cipher.AEAD, hosted bool) http.Handler {
	dial := (&net.Dialer{}).DialContext
	// Keep the shared DNS/TCP/TLS ceiling even with playback enabled.
	slots := make(chan struct{}, 10)
	host := localPreviewHost(origin)
	if hosted {
		host = httpsOriginHost(origin)
	}
	var thumbnail fetcher
	if host != "" {
		thumbnail = imageFetcher(interactiveLookup, dial, origin, thumbnailRasterProfile, slots)
	}
	return apiWithThumbnailHost(db, origin, feedKey, articleFetcher(interactiveLookup, dial, origin, slots),
		imageFetcher(interactiveLookup, dial, origin, articleRasterProfile, slots),
		feedIconFetcher(interactiveLookup, dial, origin, slots),
		resourceFetcher(interactiveLookup, dial, playbackProfile, origin, slots), thumbnail, host)
}

func localPreviewHost(origin string) string {
	u, err := url.Parse(origin)
	if err == nil && (u.Scheme == "http" || u.Scheme == "https") && origin == u.Scheme+"://"+u.Host {
		switch u.Hostname() {
		case "localhost", "127.0.0.1", "::1":
			return u.Host
		}
	}
	return ""
}

func httpsOriginHost(origin string) string {
	u, err := url.Parse(origin)
	if err == nil && u.Scheme == "https" && u.Hostname() != "" && origin == "https://"+u.Host {
		return u.Host
	}
	return ""
}

func apiWithMedia(db *sql.DB, origin string, feedKey cipher.AEAD, fetchHTML, fetchImage, fetchIcon, fetchPlayback, fetchThumbnail fetcher) http.Handler {
	return apiWithThumbnailHost(db, origin, feedKey, fetchHTML, fetchImage, fetchIcon, fetchPlayback, fetchThumbnail, localPreviewHost(origin))
}

func apiWithThumbnailHost(db *sql.DB, origin string, feedKey cipher.AEAD, fetchHTML, fetchImage, fetchIcon, fetchPlayback, fetchThumbnail fetcher, host string) http.Handler {
	fulltext := fulltextService{db: db, fetch: fetchHTML, active: make(map[int64]bool)}
	images := articleImageService{db: db, fetch: fetchImage, fulltext: &fulltext,
		active: make(map[int64]bool), recent: make(map[int64]time.Time)}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/feeds/{id}/icon", feedIcons(db, fetchIcon).serve(origin, "feed icon", true))
	if fetchThumbnail != nil && host != "" {
		exactHost := func(handle http.HandlerFunc) http.HandlerFunc {
			return func(w http.ResponseWriter, r *http.Request) {
				if r.Host != host {
					http.NotFound(w, r)
					return
				}
				handle(w, r)
			}
		}
		compact, newspaper := articleThumbnails(db, fetchThumbnail)
		mux.HandleFunc("GET /api/v1/articles/{id}/thumbnail", exactHost(compact.serve(origin, "article thumbnail", false)))
		mux.HandleFunc("GET /api/v1/articles/{id}/thumbnail/large", exactHost(newspaper.serve(origin, "article thumbnail", false)))
		mux.HandleFunc("GET /api/v1/newspaper-thumbnails", exactHost(func(w http.ResponseWriter, r *http.Request) {
			if !positiveSameOrigin(r, origin) {
				problem(w, http.StatusForbidden, "cross-origin request not allowed")
				return
			}
			w.WriteHeader(http.StatusNoContent)
		}))
	}
	playback := playbackService{db: db, fetch: fetchPlayback}
	mux.HandleFunc("POST /api/v1/articles/{id}/playback", playback.serve(origin))
	register := func(pattern string, status int, handle endpoint) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			result, err := handle(w, r)
			if err != nil {
				var bad invalid
				var con conflict
				switch {
				case errors.As(err, &bad):
					problem(w, http.StatusBadRequest, bad.Error())
				case errors.As(err, &con):
					problem(w, http.StatusConflict, con.Error())
				case errors.Is(err, errImageBusy):
					problem(w, http.StatusServiceUnavailable, errImageBusy.Error())
				case errors.Is(err, errImageUnavailable):
					problem(w, http.StatusUnprocessableEntity, errImageUnavailable.Error())
				case errors.Is(err, errFulltextBusy):
					problem(w, http.StatusServiceUnavailable, errFulltextBusy.Error())
				case errors.Is(err, errFulltextUnavailable):
					problem(w, http.StatusUnprocessableEntity, errFulltextUnavailable.Error())
				case errors.Is(err, errFeedKeyUnavailable):
					problem(w, http.StatusServiceUnavailable, "private feeds are unavailable: service key not configured or unusable")
				case errors.Is(err, errNotFound):
					problem(w, http.StatusNotFound, "not found")
				default:
					log.Printf("API error on %s: %v", pattern, err)
					problem(w, http.StatusInternalServerError, "internal server error")
				}
				return
			}
			if status == http.StatusNoContent {
				w.WriteHeader(status)
			} else {
				writeJSON(w, status, result)
			}
		})
	}
	register("GET /api/v1/folders", 200, func(_ http.ResponseWriter, r *http.Request) (any, error) {
		return listFolders(r.Context(), db)
	})
	register("GET /api/v1/feeds", 200, func(_ http.ResponseWriter, r *http.Request) (any, error) {
		return listFeeds(r.Context(), db)
	})
	folderWrite := func(w http.ResponseWriter, r *http.Request) (any, error) {
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		var name string
		if _, err := readObject(w, r, map[string]any{"name": &name}); err != nil {
			return nil, err
		}
		name = strings.TrimSpace(name)
		if name == "" || len(name) > 200 {
			return nil, invalid("name must be 1–200 UTF-8 bytes")
		}
		return saveFolder(r.Context(), db, folder{ID: id, Name: name})
	}
	register("POST /api/v1/folders", 201, folderWrite)
	register("PATCH /api/v1/folders/{id}", 200, folderWrite)
	register("DELETE /api/v1/folders/{id}", 204, remove(db, deleteFolder))

	feedWrite := func(w http.ResponseWriter, r *http.Request) (any, error) {
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		var edit feedEdit
		fields := map[string]any{"title": &edit.Title, "folder_id": &edit.FolderID, "full_text_enabled": &edit.FullTextEnabled}
		var credentials feedCredentials
		if id == 0 {
			if r.URL.RawQuery != "" {
				return nil, invalid("feed creation does not accept query parameters")
			}
			fields["url"] = &edit.URL
			fields["credentials"] = &credentials
		}
		keys, err := readObject(w, r, fields)
		if err != nil {
			return nil, err
		}
		if edit.Title != nil && len(*edit.Title) > 200 {
			return nil, invalid("title must be at most 200 UTF-8 bytes")
		}
		if edit.FolderID != nil && *edit.FolderID <= 0 {
			return nil, invalid("folder_id must be positive or null")
		}
		if id == 0 {
			u, err := feedURL(edit.URL)
			if err != nil {
				return nil, invalid(err.Error())
			}
			edit.URL = u.String()
			if keys["credentials"] {
				if u.Scheme != "https" {
					return nil, invalid("feed credentials require an HTTPS URL")
				}
				edit.credentials = &credentials
				edit.feedKey = feedKey
			}
		}
		edit.SetFolder = keys["folder_id"]
		return saveFeed(r.Context(), db, id, edit)
	}
	register("POST /api/v1/feeds", 201, feedWrite)
	register("PATCH /api/v1/feeds/{id}", 200, feedWrite)
	register("DELETE /api/v1/feeds/{id}", 204, remove(db, deleteFeed))
	register("POST /api/v1/import/opml", 200, opmlImport(db, feedKey))
	register("POST /api/v1/feeds/{id}/read", 204, func(w http.ResponseWriter, r *http.Request) (any, error) {
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		var read bool
		if _, err := readObject(w, r, map[string]any{"read": &read}); err != nil {
			return nil, err
		}
		if !read {
			return nil, invalid("read must be true")
		}
		return nil, markFeedRead(r.Context(), db, id)
	})

	register("GET /api/v1/articles", 200, func(_ http.ResponseWriter, r *http.Request) (any, error) {
		f, err := parseHistory(r)
		if err != nil {
			return nil, err
		}
		items, err := history(r.Context(), db, f)
		if err != nil {
			return nil, err
		}
		p := articlePage{Articles: items}
		if len(items) == f.Limit {
			p.Articles = items[:len(items)-1]
			p.NextBefore = &p.Articles[len(p.Articles)-1].ID
		}
		return p, nil
	})
	register("GET /api/v1/articles/{id}", 200, func(_ http.ResponseWriter, r *http.Request) (any, error) {
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		return getArticle(r.Context(), db, id)
	})
	register("POST /api/v1/articles/{id}/fulltext", 200, func(w http.ResponseWriter, r *http.Request) (any, error) {
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		if _, err := queryParams(r); err != nil {
			return nil, err
		}
		if _, err := readObject(w, r, nil); err != nil {
			return nil, err
		}
		return fulltext.get(r.Context(), id)
	})
	register("POST /api/v1/articles/{id}/images", 200, func(w http.ResponseWriter, r *http.Request) (any, error) {
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		if _, err := queryParams(r); err != nil {
			return nil, err
		}
		var extracted bool
		if _, err := readObject(w, r, map[string]any{"fulltext": &extracted}); err != nil {
			return nil, err
		}
		return images.get(r.Context(), id, extracted)
	})
	register("PATCH /api/v1/articles/{id}", 200, func(w http.ResponseWriter, r *http.Request) (any, error) {
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		var edit articleEdit
		if _, err := readObject(w, r, map[string]any{
			"read": &edit.Read, "starred": &edit.Starred,
			"bookmark": &edit.Bookmark, "reader_bookmark": &edit.ReaderBookmark,
		}); err != nil {
			return nil, err
		}
		if edit.Bookmark != nil && (*edit.Bookmark < 0 || *edit.Bookmark > 100) {
			return nil, invalid("bookmark must be an integer from 0 to 100")
		}
		if edit.ReaderBookmark != nil && (*edit.ReaderBookmark < 0 || *edit.ReaderBookmark > 100) {
			return nil, invalid("reader_bookmark must be an integer from 0 to 100")
		}
		return updateArticle(r.Context(), db, id, edit)
	})
	register("GET /api/v1/bootstrap", 200, func(_ http.ResponseWriter, r *http.Request) (any, error) {
		q, err := queryParams(r, "recent")
		if err != nil {
			return nil, err
		}
		recent, err := number(q, "recent", 5, 0, 10)
		if err != nil {
			return nil, err
		}
		return bootstrap(r.Context(), db, int(recent))
	})
	register("GET /api/v1/changes", 200, func(_ http.ResponseWriter, r *http.Request) (any, error) {
		q, err := queryParams(r, "after", "limit")
		if err != nil {
			return nil, err
		}
		after, err := number(q, "after", 0, 0, maxID)
		if err != nil {
			return nil, err
		}
		limit, err := number(q, "limit", 100, 1, 200)
		if err != nil {
			return nil, err
		}
		return changes(r.Context(), db, after, int(limit))
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if values := r.Header.Values("Origin"); len(values) != 0 &&
				(len(values) != 1 || origin == "" || values[0] != origin) {
				problem(w, http.StatusForbidden, "origin not allowed")
				return
			}
			if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
				problem(w, http.StatusForbidden, "cross-origin request not allowed")
				return
			}
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

type articlePage struct {
	Articles   []article `json:"articles"`
	NextBefore *int64    `json:"next_before"`
}

type changePage struct {
	Changes      []change        `json:"changes"`
	Cursor       int64           `json:"cursor"`
	HasMore      bool            `json:"has_more"`
	UnreadCounts map[int64]int64 `json:"unread_counts"`
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func problem(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func remove(db *sql.DB, delete func(context.Context, *sql.DB, int64) error) endpoint {
	return func(_ http.ResponseWriter, r *http.Request) (any, error) {
		if r.ContentLength != 0 {
			return nil, invalid("DELETE does not accept a body")
		}
		id, err := optionalPathID(r)
		if err != nil {
			return nil, err
		}
		return nil, delete(r.Context(), db, id)
	}
}

func readObject(w http.ResponseWriter, r *http.Request, fields map[string]any) (map[string]bool, error) {
	kind, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	charset, hasCharset := params["charset"]
	if err != nil || kind != "application/json" || len(r.Header.Values("Content-Type")) != 1 ||
		(len(params) != 0 && (len(params) != 1 || !hasCharset || !strings.EqualFold(charset, "utf-8"))) {
		return nil, invalid("expected Content-Type: application/json")
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<10))
	if err != nil || !utf8.Valid(data) {
		return nil, invalid("expected a UTF-8 JSON body of at most 8 KiB")
	}
	return decodeObject(data, fields)
}

func decodeObject(data []byte, fields map[string]any) (map[string]bool, error) {
	d := json.NewDecoder(bytes.NewReader(data))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return nil, invalid("expected a JSON object")
	}
	keys := make(map[string]bool)
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return nil, invalid("invalid JSON key")
		}
		key, ok := t.(string)
		if !ok || fields[key] == nil || keys[key] {
			return nil, invalid("unknown or duplicate JSON key")
		}
		keys[key] = true
		var raw json.RawMessage
		if err := d.Decode(&raw); err != nil || (key != "folder_id" && string(raw) == "null") || json.Unmarshal(raw, fields[key]) != nil {
			return nil, invalid("invalid JSON field: " + key)
		}
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') || (fields != nil && len(keys) == 0) {
		return nil, invalid("unexpected JSON object")
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, invalid("unexpected data after JSON object")
	}
	return keys, nil
}

func optionalPathID(r *http.Request) (int64, error) {
	if raw := r.PathValue("id"); raw != "" {
		id, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || id <= 0 || strconv.FormatInt(id, 10) != raw {
			return 0, invalid("invalid ID")
		}
		return id, nil
	}
	return 0, nil // Collection POST.
}

func queryParams(r *http.Request, allowed ...string) (url.Values, error) {
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, invalid("invalid query")
	}
	for key, items := range values {
		ok := false
		for _, a := range allowed {
			ok = ok || a == key
		}
		if !ok || len(items) != 1 {
			return nil, invalid("unknown or duplicate query parameter")
		}
	}
	return values, nil
}

const maxID = 1<<63 - 1

func number(q url.Values, key string, def, min, max int64) (int64, error) {
	if !q.Has(key) {
		return def, nil
	}
	s := q.Get(key)
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < min || n > max || strconv.FormatInt(n, 10) != s {
		return 0, invalid(fmt.Sprintf("%s must be an integer from %d to %d", key, min, max))
	}
	return n, nil
}

func parseHistory(r *http.Request) (f historyFilter, err error) {
	q, err := queryParams(r, "before", "feed_id", "folder_id", "read", "starred", "bookmarked", "limit")
	if err != nil {
		return f, err
	}
	limit, err := number(q, "limit", 50, 1, 100)
	if err != nil {
		return f, err
	}
	f.Limit = int(limit) + 1
	if f.Before, err = number(q, "before", 0, 1, maxID); err != nil {
		return f, err
	}
	if f.FeedID, err = number(q, "feed_id", 0, 1, maxID); err != nil {
		return f, err
	}
	if f.Root = q.Get("folder_id") == "root"; !f.Root {
		if f.FolderID, err = number(q, "folder_id", 0, 1, maxID); err != nil {
			return f, err
		}
	}
	flag := func(key string) (*bool, error) {
		switch q.Get(key) {
		case "true":
			b := true
			return &b, nil
		case "false":
			b := false
			return &b, nil
		default:
			if q.Has(key) {
				return nil, invalid(key + " must be true or false")
			}
			return nil, nil
		}
	}
	if f.Read, err = flag("read"); err != nil {
		return f, err
	}
	if f.Starred, err = flag("starred"); err != nil {
		return f, err
	}
	f.Bookmarked, err = flag("bookmarked")
	return
}
