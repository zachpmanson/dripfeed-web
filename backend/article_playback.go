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

// MP4 walks only the known container path to a sample table, with a shared
// box budget. Unknown boxes are opaque, not recursively scanned.
type mp4Parser struct {
	ctx   context.Context
	boxes int
}

func (p *mp4Parser) next(b []byte) (kind string, payload, rest []byte) {
	p.boxes++
	if p.ctx.Err() != nil || p.boxes > 256 || len(b) < 8 {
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

func (p *mp4Parser) children(b []byte, wanted map[string][]byte) bool {
	for len(b) > 0 {
		kind, payload, rest := p.next(b)
		if kind == "" {
			return false
		}
		if old, ok := wanted[kind]; ok {
			if old != nil {
				return false
			}
			wanted[kind] = payload
		}
		b = rest
	}
	return true
}

func completeMP4(ctx context.Context, b []byte) bool {
	p := mp4Parser{ctx: ctx}
	length := len(b)
	kind, ftyp, b := p.next(b)
	if kind != "ftyp" || len(ftyp) < 8 || len(ftyp) > 256 || len(ftyp)%4 != 0 {
		return false
	}
	switch string(ftyp[:4]) {
	case "isom", "iso2", "mp41", "mp42", "avc1", "M4V ":
	default:
		return false
	}
	var moov []byte
	var start, end uint64 // Absolute mdat payload bounds, not including its header.
	for len(b) > 0 {
		kind, payload, rest := p.next(b)
		switch kind {
		case "", "ftyp", "moof", "mfra":
			return false
		case "moov":
			if moov != nil || len(payload) == 0 {
				return false
			}
			moov = payload
		case "mdat":
			if end != 0 || len(payload) == 0 {
				return false
			}
			end = uint64(length - len(rest))
			start = end - uint64(len(payload))
		}
		b = rest
	}
	if moov == nil || end == 0 {
		return false
	}
	var movieHeader, track bool
	for len(moov) > 0 {
		kind, payload, rest := p.next(moov)
		switch kind {
		case "", "mvex":
			return false
		case "mvhd":
			if movieHeader || !mp4Timescale(payload, 100, 112) {
				return false
			}
			movieHeader = true
		case "trak":
			if !p.sampleTrack(payload, start, end) {
				return false
			}
			track = true
		}
		moov = rest
	}
	return movieHeader && track && p.boxes <= 256 && ctx.Err() == nil
}

func mp4Timescale(b []byte, v0, v1 int) bool {
	return len(b) >= v0 && b[0] == 0 && binary.BigEndian.Uint32(b[12:]) != 0 ||
		len(b) >= v1 && b[0] == 1 && binary.BigEndian.Uint32(b[20:]) != 0
}

func (p *mp4Parser) sampleTrack(b []byte, start, end uint64) bool {
	track := map[string][]byte{"tkhd": nil, "mdia": nil}
	if !p.children(b, track) {
		return false
	}
	h := track["tkhd"]
	if !(len(h) >= 84 && h[0] == 0 || len(h) >= 96 && h[0] == 1) {
		return false
	}
	media := map[string][]byte{"mdhd": nil, "hdlr": nil, "minf": nil}
	if !p.children(track["mdia"], media) || !mp4Timescale(media["mdhd"], 24, 36) || len(media["hdlr"]) < 24 {
		return false
	}
	var entryMin int
	switch string(media["hdlr"][8:12]) {
	case "vide":
		entryMin = 78
	case "soun":
		entryMin = 28
	default:
		return false
	}
	info := map[string][]byte{"stbl": nil, "dinf": nil}
	if !p.children(media["minf"], info) {
		return false
	}
	refs := p.selfContainedReferences(info["dinf"])
	if refs == 0 {
		return false
	}
	table := map[string][]byte{"stsd": nil, "stts": nil, "stsc": nil, "stsz": nil, "stco": nil, "co64": nil}
	if !p.children(info["stbl"], table) || (table["stco"] == nil) == (table["co64"] == nil) {
		return false
	}
	d := table["stsd"]
	if len(d) < 8 || binary.BigEndian.Uint32(d) != 0 {
		return false
	}
	descriptions := binary.BigEndian.Uint32(d[4:])
	if descriptions == 0 || descriptions > 256 {
		return false
	}
	d = d[8:]
	for i := uint32(0); i < descriptions; i++ {
		kind, payload, rest := p.next(d)
		if kind == "" || len(payload) < entryMin {
			return false
		}
		if ref := binary.BigEndian.Uint16(payload[6:]); ref == 0 || uint32(ref) > refs {
			return false
		}
		d = rest
	}
	if len(d) != 0 {
		return false
	}
	return p.sampleChunks(table, descriptions, start, end)
}

// Accept only local data references. Every track and sample description in
// the returned file must be self-contained, including unused descriptions.
func (p *mp4Parser) selfContainedReferences(b []byte) uint32 {
	info := map[string][]byte{"dref": nil}
	if !p.children(b, info) {
		return 0
	}
	d := info["dref"]
	if len(d) < 8 || binary.BigEndian.Uint32(d) != 0 {
		return 0
	}
	count := binary.BigEndian.Uint32(d[4:])
	if count == 0 || count > 256 {
		return 0
	}
	d = d[8:]
	for i := uint32(0); i < count; i++ {
		kind, payload, rest := p.next(d)
		// A version-zero URL entry with only the self-contained flag has
		// no location string: its samples come from this file.
		if kind != "url " || len(payload) != 4 || binary.BigEndian.Uint32(payload) != 1 {
			return 0
		}
		d = rest
	}
	if len(d) != 0 {
		return 0
	}
	return count
}

// Exact payload lengths fence all table reads. The file/body cap bounds every
// table and every positive-size sample even for a constant-size sample table.
func mp4Table(b []byte, width uint64) []byte {
	if len(b) < 8 || binary.BigEndian.Uint32(b) != 0 {
		return nil
	}
	n := uint64(binary.BigEndian.Uint32(b[4:]))
	if n == 0 || n*width != uint64(len(b)-8) {
		return nil
	}
	return b[8:]
}

func (p *mp4Parser) sampleChunks(table map[string][]byte, descriptions uint32, start, end uint64) bool {
	sizes := table["stsz"]
	if len(sizes) < 12 || binary.BigEndian.Uint32(sizes) != 0 {
		return false
	}
	fixed := uint64(binary.BigEndian.Uint32(sizes[4:]))
	samples := uint64(binary.BigEndian.Uint32(sizes[8:]))
	sizes = sizes[12:]
	if samples == 0 || samples > end-start || (fixed == 0 && samples*4 != uint64(len(sizes))) ||
		(fixed != 0 && (len(sizes) != 0 || fixed*samples > end-start)) {
		return false
	}
	times := mp4Table(table["stts"], 8)
	chunks := mp4Table(table["stsc"], 12)
	offsets, width := mp4Table(table["stco"], 4), 4
	if table["co64"] != nil {
		offsets, width = mp4Table(table["co64"], 8), 8
	}
	if times == nil || chunks == nil || offsets == nil || binary.BigEndian.Uint32(chunks) != 1 {
		return false
	}
	var timed uint64
	var duration bool
	for i := 0; i < len(times); i += 8 {
		if i%4096 == 0 && p.ctx.Err() != nil {
			return false
		}
		count := binary.BigEndian.Uint32(times[i:])
		timed += uint64(count)
		duration = duration || binary.BigEndian.Uint32(times[i+4:]) != 0
		if count == 0 || timed > samples {
			return false
		}
	}
	if timed != samples || !duration {
		return false
	}
	var consumed, perChunk, total uint64
	for chunk := uint32(1); len(offsets) > 0; chunk++ {
		if chunk%1024 == 0 && p.ctx.Err() != nil {
			return false
		}
		if len(chunks) != 0 && binary.BigEndian.Uint32(chunks) == chunk {
			perChunk = uint64(binary.BigEndian.Uint32(chunks[4:]))
			if entry := binary.BigEndian.Uint32(chunks[8:]); perChunk == 0 || entry == 0 || entry > descriptions {
				return false
			}
			chunks = chunks[12:]
		}
		if perChunk > samples-consumed {
			return false
		}
		size := fixed * perChunk
		if fixed == 0 {
			for i := uint64(0); i < perChunk; i++ {
				if i%1024 == 0 && p.ctx.Err() != nil {
					return false
				}
				n := binary.BigEndian.Uint32(sizes)
				if n == 0 {
					return false
				}
				size += uint64(n)
				sizes = sizes[4:]
			}
		}
		var offset uint64
		if width == 4 {
			offset = uint64(binary.BigEndian.Uint32(offsets))
		} else {
			offset = binary.BigEndian.Uint64(offsets)
		}
		total += size
		if offset < start || offset > end || size > end-offset || total > end-start {
			return false
		}
		consumed += perChunk
		offsets = offsets[width:]
	}
	return len(chunks) == 0 && consumed == samples
}
