package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"
)

const maxPlaybackBody = 16 << 20

var playbackProfile = fetchProfile{
	accept: "audio/mpeg, video/mp4", kinds: []string{"audio/mpeg", "video/mp4"},
	timeout: 6 * time.Second, maxBody: maxPlaybackBody, wholeHTTPS: true,
}

// Allocate once: known-size objects get an exact buffer and unknown lengths
// get one capped buffer. The EOF probe neither grows the buffer nor reads a
// large chunk past the cap. At most two such buffers are held by active loads.
func readCompleteBody(body io.Reader, declared int64, limit int) ([]byte, error) {
	invalid := errors.New("expected a complete bounded resource")
	if declared == 0 || declared > int64(limit) {
		return nil, invalid
	}
	size := limit
	if declared >= 0 {
		size = int(declared)
	}
	buf := make([]byte, size)
	n := 0
	var extra [1]byte
	for {
		remaining := buf[n:]
		if len(remaining) == 0 {
			remaining = extra[:]
		}
		read, err := body.Read(remaining)
		n += read
		if n > size || (err != nil && err != io.EOF) || (read == 0 && err == nil) {
			return nil, invalid
		}
		if err == io.EOF {
			if n == 0 || (declared >= 0 && n != size) {
				return nil, invalid
			}
			return buf[:n:n], nil
		}
	}
}

type playbackCandidate struct {
	feedID int64
	url    string
}

type playbackService struct {
	db    *sql.DB
	fetch fetcher

	mu     sync.Mutex
	active map[int64]bool
	tokens int
	refill time.Time
}

func (s *playbackService) candidate(ctx context.Context, id int64) (c playbackCandidate, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT feed_id, attachment_url FROM articles WHERE id=?`, id).Scan(&c.feedID, &c.url)
	return c, err
}

func (s *playbackService) acquire(id int64, now time.Time) bool {
	const interval = 5 * time.Second
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active[id] || len(s.active) >= 2 {
		return false
	}
	if s.active == nil {
		s.active, s.tokens, s.refill = make(map[int64]bool), 2, now
	}
	if elapsed := now.Sub(s.refill) / interval; elapsed > 0 {
		s.tokens = min(2, s.tokens+int(min(2, elapsed)))
		s.refill = s.refill.Add(elapsed * interval)
	}
	if s.tokens == 0 {
		return false
	}
	s.tokens--
	// Fractional credit must not carry over from time spent at full capacity.
	if s.tokens == 1 {
		s.refill = now
	}
	s.active[id] = true
	return true
}

func (s *playbackService) release(id int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.active, id)
}

func playbackOrigin(h http.Header, origin string) bool {
	caller := h.Values("Origin")
	if origin == "" || origin == "null" || len(caller) != 1 || caller[0] != origin {
		return false
	}
	for _, field := range [][2]string{{"Sec-Fetch-Site", "same-origin"}, {"Sec-Fetch-Mode", "same-origin"}, {"Sec-Fetch-Dest", "empty"}} {
		if v := h.Values(field[0]); len(v) != 0 && (len(v) != 1 || v[0] != field[1]) {
			return false
		}
	}
	return true
}

func (s *playbackService) serve(origin string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !playbackOrigin(r.Header, origin) {
			problem(w, http.StatusForbidden, "origin not allowed")
			return
		}
		id, err := optionalPathID(r)
		if err != nil || id <= 0 || r.URL.EscapedPath() != "/api/v1/articles/"+strconv.FormatInt(id, 10)+"/playback" ||
			r.URL.ForceQuery || r.URL.RawQuery != "" || len(r.Header.Values("Range")) != 0 || len(r.Header.Values("If-Range")) != 0 {
			problem(w, http.StatusBadRequest, "invalid playback request")
			return
		}
		ctx := r.Context()
		if deadline, ok := ctx.Deadline(); ok {
			// The server Read/WriteTimeout are backstops. The slot below also
			// covers the downstream write, not just the publisher read.
			controller := http.NewResponseController(w)
			_ = controller.SetReadDeadline(deadline)
			_ = controller.SetWriteDeadline(deadline)
		}
		if _, err := readObject(w, r, nil); err != nil {
			problem(w, http.StatusBadRequest, err.Error())
			return
		}
		unavailable := func() { problem(w, http.StatusUnprocessableEntity, "attachment playback is unavailable") }
		candidate, err := s.candidate(ctx, id)
		switch {
		case errors.Is(err, sql.ErrNoRows) || (err == nil && candidate.url == ""):
			problem(w, http.StatusNotFound, "attachment not found")
			return
		case err != nil || s.fetch == nil || ctx.Err() != nil:
			unavailable()
			return
		}
		busy := func() { problem(w, http.StatusServiceUnavailable, "playback is busy; try again shortly") }
		if !s.acquire(id, time.Now()) {
			busy()
			return
		}
		defer s.release(id)
		publisher, cancel := context.WithTimeout(ctx, playbackProfile.timeout)
		defer cancel()
		asset, err := s.fetch(publisher, candidate.url, validators{})
		if errors.Is(err, errImageBusy) {
			busy()
			return
		}
		if err != nil || !playbackSignature(publisher, asset.ContentType, asset.Body) || publisher.Err() != nil {
			unavailable()
			return
		}
		current, err := s.candidate(ctx, id)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && current != candidate) {
			problem(w, http.StatusNotFound, "attachment not found")
			return
		}
		if err != nil || ctx.Err() != nil {
			unavailable()
			return
		}
		w.Header().Set("Content-Type", asset.ContentType)
		w.Header().Set("Content-Length", strconv.Itoa(len(asset.Body)))
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("Content-Disposition", "attachment")
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
		_, _ = w.Write(asset.Body)
	}
}

// These are bounded format checks, not decoding or proof of codec support.
func playbackSignature(ctx context.Context, kind string, b []byte) bool {
	if len(b) == 0 || len(b) > maxPlaybackBody || ctx.Err() != nil {
		return false
	}
	switch kind {
	case "audio/mpeg":
		return completeMP3(ctx, b)
	case "video/mp4":
		return completeMP4(ctx, b)
	default:
		return false
	}
}

func completeMP3(ctx context.Context, b []byte) bool {
	if len(b) >= 10 && string(b[:3]) == "ID3" {
		// Common ID3v2 tags only; no footer, and trust no unbounded tag size.
		if b[3] < 2 || b[3] > 4 || b[4] == 0xff || b[5] != 0 {
			return false
		}
		size := 0
		for _, octet := range b[6:10] {
			if octet >= 128 {
				return false
			}
			size = size<<7 | int(octet)
		}
		if size > 1<<20 || size > len(b)-10 {
			return false
		}
		b = b[10+size:]
	}
	mpeg1 := [...]int{0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320}
	mpeg2 := [...]int{0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160}
	rates := [...]int{44100, 48000, 32000}
	frames, stream := 0, byte(0)
	for len(b) > 0 {
		if ctx.Err() != nil {
			return false
		}
		if len(b) == 128 && string(b[:3]) == "TAG" { // Optional trailing ID3v1.
			break
		}
		if len(b) < 4 || b[0] != 0xff || b[1]&0xe6 != 0xe2 || b[3]&3 == 2 {
			return false // Sync, Layer III, non-reserved emphasis.
		}
		version, rate, bitrate := (b[1]>>3)&3, (b[2]>>2)&3, b[2]>>4
		if version == 1 || rate == 3 || bitrate == 0 || bitrate == 15 || (frames != 0 && stream != version<<2|rate) {
			return false
		}
		stream = version<<2 | rate
		hz, kbps, factor := rates[rate], mpeg1[bitrate], 144000
		if version != 3 {
			hz, kbps, factor = hz/2, mpeg2[bitrate], 72000
			if version == 0 {
				hz /= 2
			}
		}
		size := factor*kbps/hz + int((b[2]>>1)&1)
		sideInfo := 17
		if version == 3 && b[3]>>6 != 3 {
			sideInfo = 32
		} else if version != 3 && b[3]>>6 == 3 {
			sideInfo = 9
		}
		if b[1]&1 == 0 {
			sideInfo += 2 // CRC.
		}
		if size < 4+sideInfo || size > len(b) {
			return false
		}
		frames++
		b = b[size:]
	}
	return frames >= 2
}

func completeMP4(ctx context.Context, b []byte) bool {
	boxes := 0
	next := func(b []byte) (kind string, payload, rest []byte) {
		boxes++
		if ctx.Err() != nil || boxes > 256 || len(b) < 8 {
			return "", nil, nil
		}
		size, header := uint64(binary.BigEndian.Uint32(b)), uint64(8)
		if size == 1 && len(b) >= 16 {
			size, header = binary.BigEndian.Uint64(b[8:]), 16
		}
		if size < header || size > uint64(len(b)) {
			return "", nil, nil // Reject implicit size-to-EOF as well.
		}
		return string(b[4:8]), b[header:size], b[size:]
	}
	kind, ftyp, b := next(b)
	if kind != "ftyp" || len(ftyp) < 8 || len(ftyp) > 256 || len(ftyp)%4 != 0 {
		return false
	}
	switch string(ftyp[:4]) {
	case "isom", "iso2", "mp41", "mp42", "avc1", "M4V ":
	default:
		return false
	}
	var moov, mdat bool
	for len(b) > 0 {
		kind, payload, rest := next(b)
		switch kind {
		case "", "ftyp", "moof", "mfra":
			return false
		case "moov":
			if moov {
				return false
			}
			var track bool
			for len(payload) > 0 {
				child, contents, tail := next(payload)
				if child == "" || child == "mvex" {
					return false
				}
				track = track || (child == "trak" && len(contents) >= 8)
				payload = tail
			}
			moov = track
			if !moov {
				return false
			}
		case "mdat":
			if mdat || len(payload) == 0 {
				return false
			}
			mdat = true
		}
		b = rest
	}
	return moov && mdat
}
