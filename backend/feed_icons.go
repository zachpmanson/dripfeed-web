package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"sync"
	"time"
)

type iconEntry struct {
	raw   string
	asset raster
	until time.Time
}

type iconService struct {
	db    *sql.DB
	fetch fetcher

	mu      sync.Mutex
	cache   map[int64]iconEntry
	pending map[int64]chan struct{}
}

func (s *iconService) get(ctx context.Context, id int64) (raster, error) {
	lookup := func() (string, error) {
		var raw string
		err := found(s.db.QueryRowContext(ctx, `SELECT icon_url FROM feeds WHERE id=?`, id).Scan(&raw))
		if err == nil && raw == "" {
			err = errNotFound
		}
		return raw, err
	}
	for {
		raw, err := lookup()
		if err != nil {
			return raster{}, err
		}
		s.mu.Lock()
		if cached := s.cache[id]; cached.raw == raw && time.Now().Before(cached.until) {
			s.mu.Unlock()
			if len(cached.asset.Data) == 0 {
				return raster{}, errNotFound
			}
			return cached.asset, nil
		}
		if done := s.pending[id]; done != nil {
			s.mu.Unlock()
			select {
			case <-ctx.Done():
				return raster{}, errNotFound
			case <-done:
				continue
			}
		}
		if len(s.pending) >= 6 {
			s.mu.Unlock()
			return raster{}, errImageBusy
		}
		done := make(chan struct{})
		s.pending[id] = done
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			delete(s.pending, id)
			close(done)
			s.mu.Unlock()
		}()
		asset := fetchRaster(ctx, s.fetch, raw, iconRasterProfile, iconRasterProfile.output)
		if latest, err := lookup(); err != nil || latest != raw {
			return raster{}, errNotFound
		}
		ttl := time.Hour
		if len(asset.Data) == 0 {
			ttl = 5 * time.Minute
		}
		s.mu.Lock()
		if _, ok := s.cache[id]; !ok && len(s.cache) >= catalogLimit {
			var oldest time.Time
			var oldestID int64
			for key, cached := range s.cache {
				if oldest.IsZero() || cached.until.Before(oldest) {
					oldestID, oldest = key, cached.until
				}
			}
			delete(s.cache, oldestID)
		}
		s.cache[id] = iconEntry{raw: raw, asset: asset, until: time.Now().Add(ttl)}
		s.mu.Unlock()
		if len(asset.Data) == 0 {
			return raster{}, errNotFound
		}
		return asset, nil
	}
}

func (s *iconService) serve(origin string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		// Go's GET pattern includes HEAD, which must not trigger publisher work.
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			problem(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		site, caller := r.Header.Values("Sec-Fetch-Site"), r.Header.Values("Origin")
		if (len(site) != 0 && (len(site) != 1 || site[0] != "same-origin")) ||
			(len(caller) != 0 && (len(caller) != 1 || origin == "" || caller[0] != origin)) {
			problem(w, http.StatusForbidden, "cross-origin request not allowed")
			return
		}
		id, err := optionalPathID(r)
		if _, queryErr := queryParams(r); err != nil || queryErr != nil {
			problem(w, http.StatusBadRequest, "invalid feed icon request")
			return
		}
		asset, err := s.get(r.Context(), id)
		switch {
		case err == nil:
			w.Header().Set("Content-Type", asset.MIME)
			_, _ = w.Write(asset.Data)
		case errors.Is(err, errNotFound):
			problem(w, http.StatusNotFound, "feed icon unavailable")
		case errors.Is(err, errImageBusy):
			problem(w, http.StatusServiceUnavailable, errImageBusy.Error())
		default:
			problem(w, http.StatusInternalServerError, "feed icon unavailable")
		}
	}
}
