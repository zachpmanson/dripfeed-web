package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"sync"
	"time"
)

type rasterCandidate struct {
	raw      string
	revision int64
}

type rasterEntry struct {
	rasterCandidate
	asset raster
	until time.Time
}

type smallRasterService struct {
	fetch              fetcher
	lookup             func(context.Context, int64) (rasterCandidate, error)
	profile            rasterProfile
	capacity, parallel int
	waitForPending     bool

	cache map[int64]rasterEntry
	*rasterJobs
}

// Sizes have separate caches but share the two-job limit and one job per ID.
type rasterJobs struct {
	mu      sync.Mutex
	pending map[int64]chan struct{}
}

func feedIcons(db *sql.DB, fetch fetcher) *smallRasterService {
	return &smallRasterService{
		fetch: fetch, profile: iconRasterProfile, capacity: catalogLimit, parallel: 6, waitForPending: true,
		cache: make(map[int64]rasterEntry), rasterJobs: &rasterJobs{pending: make(map[int64]chan struct{})},
		lookup: func(ctx context.Context, id int64) (c rasterCandidate, err error) {
			err = found(db.QueryRowContext(ctx, `SELECT icon_url,icon_revision FROM feeds WHERE id=?`, id).Scan(&c.raw, &c.revision))
			return
		},
	}
}

var thumbnailRasterProfile = rasterProfile{256 << 10, 2 << 20, 3072, 256, 48 << 10, 2200 * time.Millisecond}

var newspaperRasterProfile = rasterProfile{256 << 10, 2 << 20, 3072, 1024, 256 << 10, 2200 * time.Millisecond}

func articleThumbnails(db *sql.DB, fetch fetcher) (compact, newspaper *smallRasterService) {
	compact = &smallRasterService{
		fetch: fetch, profile: thumbnailRasterProfile, capacity: 128, parallel: 2,
		cache: make(map[int64]rasterEntry), rasterJobs: &rasterJobs{pending: make(map[int64]chan struct{})},
		lookup: func(ctx context.Context, id int64) (c rasterCandidate, err error) {
			err = found(db.QueryRowContext(ctx, `SELECT image_url FROM articles WHERE id=?`, id).Scan(&c.raw))
			c.raw = newspaperImageURL(c.raw)
			return
		},
	}
	newspaper = &smallRasterService{
		fetch: fetch, profile: newspaperRasterProfile, capacity: 48, parallel: compact.parallel,
		cache: make(map[int64]rasterEntry), rasterJobs: compact.rasterJobs, lookup: compact.lookup,
	}
	return compact, newspaper
}

func (s *smallRasterService) get(ctx context.Context, id, revision int64) (raster, error) {
	lookup := func() (rasterCandidate, error) {
		c, err := s.lookup(ctx, id)
		if err == nil && (c.raw == "" || c.revision != revision) {
			err = errNotFound
		}
		return c, err
	}
	for {
		candidate, err := lookup()
		if err != nil {
			return raster{}, err
		}
		s.mu.Lock()
		if cached := s.cache[id]; cached.rasterCandidate == candidate && time.Now().Before(cached.until) {
			s.mu.Unlock()
			if len(cached.asset.Data) == 0 {
				return raster{}, errNotFound
			}
			return cached.asset, nil
		}
		if done := s.pending[id]; done != nil {
			s.mu.Unlock()
			if !s.waitForPending {
				return raster{}, errImageBusy
			}
			select {
			case <-ctx.Done():
				return raster{}, errNotFound
			case <-done:
				continue
			}
		}
		if len(s.pending) >= s.parallel {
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
		asset, err := fetchRaster(ctx, s.fetch, candidate.raw, s.profile, s.profile.output)
		if latest, err := lookup(); err != nil || latest != candidate {
			return raster{}, errNotFound
		}
		if err != nil { // Don't negative-cache transient saturation.
			return raster{}, err
		}
		ttl := time.Hour
		if len(asset.Data) == 0 {
			ttl = 5 * time.Minute
		}
		s.mu.Lock()
		if _, ok := s.cache[id]; !ok && len(s.cache) >= s.capacity {
			var oldest time.Time
			var oldestID int64
			for key, cached := range s.cache {
				if oldest.IsZero() || cached.until.Before(oldest) {
					oldestID, oldest = key, cached.until
				}
			}
			delete(s.cache, oldestID)
		}
		s.cache[id] = rasterEntry{rasterCandidate: candidate, asset: asset, until: time.Now().Add(ttl)}
		s.mu.Unlock()
		if len(asset.Data) == 0 {
			return raster{}, errNotFound
		}
		return asset, nil
	}
}

func positiveSameOrigin(r *http.Request, origin string) bool {
	site, caller := r.Header.Values("Sec-Fetch-Site"), r.Header.Values("Origin")
	return (len(site) != 0 || len(caller) != 0) &&
		(len(site) == 0 || len(site) == 1 && site[0] == "same-origin") &&
		(len(caller) == 0 || len(caller) == 1 && origin != "" && caller[0] == origin)
}

func (s *smallRasterService) serve(origin, label string, revisioned bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		// Go's GET pattern includes HEAD, which must not trigger publisher work.
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			problem(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !positiveSameOrigin(r, origin) {
			problem(w, http.StatusForbidden, "cross-origin request not allowed")
			return
		}
		id, err := optionalPathID(r)
		var revision int64
		if err == nil && revisioned {
			q, queryErr := queryParams(r, "revision")
			var revisionErr error
			revision, revisionErr = number(q, "revision", 0, 1, maxID)
			if queryErr != nil || revisionErr != nil || revision == 0 {
				err = invalid("invalid revision")
			}
		} else if err == nil && (r.URL.RawQuery != "" || r.URL.ForceQuery || r.ContentLength != 0) {
			err = invalid("unexpected query or body")
		}
		if id == 0 || err != nil {
			problem(w, http.StatusBadRequest, "invalid "+label+" request")
			return
		}
		asset, err := s.get(r.Context(), id, revision)
		switch {
		case err == nil:
			w.Header().Set("Content-Type", asset.MIME)
			_, _ = w.Write(asset.Data)
		case errors.Is(err, errNotFound):
			problem(w, http.StatusNotFound, label+" unavailable")
		case errors.Is(err, errImageBusy):
			problem(w, http.StatusServiceUnavailable, errImageBusy.Error())
		default:
			problem(w, http.StatusInternalServerError, label+" unavailable")
		}
	}
}
