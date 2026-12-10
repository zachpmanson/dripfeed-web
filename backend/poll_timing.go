package main

import (
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Bound arithmetic, not the normal retry window: a valid large delta must not
// wrap into an immediate request. A saturated delta defers for about 292 years.
func pollDelta(raw string) (time.Duration, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.IndexFunc(raw, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return 0, false
	}
	n, err := strconv.ParseUint(raw, 10, 64)
	if err != nil || n > math.MaxInt64/uint64(time.Second) {
		return time.Duration(math.MaxInt64), true
	}
	return time.Duration(n) * time.Second, true
}

func onlyHeader(h http.Header, key string) string {
	if values := h.Values(key); len(values) == 1 {
		return strings.TrimSpace(values[0])
	}
	return ""
}

func cacheMaxAge(h http.Header) (time.Duration, bool) {
	var maxAge time.Duration
	var found bool
	for _, line := range h.Values("Cache-Control") {
		quoted, escaped, start := false, false, 0
		for i := 0; i <= len(line); i++ {
			if i == len(line) || line[i] == ',' && !quoted {
				key, value, ok := strings.Cut(line[start:i], "=")
				start = i + 1
				if !ok || !strings.EqualFold(strings.TrimSpace(key), "max-age") {
					continue
				}
				value = strings.TrimSpace(value)
				if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
					value = value[1 : len(value)-1]
				}
				if delta, ok := pollDelta(value); ok {
					maxAge, found = max(maxAge, delta), true
				}
				continue
			}
			switch {
			case escaped:
				escaped = false
			case line[i] == '\\' && quoted:
				escaped = true
			case line[i] == '"':
				quoted = !quoted
			}
		}
	}
	return maxAge, found
}

// Only response timing is retained. Never propagate arbitrary upstream headers
// to logs, the API, or other requests. Return an epoch second rounded up.
func pollNotBefore(status int, h http.Header, now time.Time) int64 {
	var until time.Time
	switch status {
	case http.StatusTooManyRequests, http.StatusServiceUnavailable:
		value := onlyHeader(h, "Retry-After")
		if delay, ok := pollDelta(value); ok {
			until = now.Add(delay)
		} else {
			until, _ = http.ParseTime(value)
		}
	case http.StatusOK, http.StatusNotModified:
		date, dateErr := http.ParseTime(onlyHeader(h, "Date"))
		age, _ := pollDelta(onlyHeader(h, "Age"))
		if dateErr == nil {
			age = max(age, now.Sub(date))
		}
		freshness, hasMaxAge := cacheMaxAge(h)
		if !hasMaxAge {
			expires, err := http.ParseTime(onlyHeader(h, "Expires"))
			if err != nil {
				return 0
			}
			if dateErr != nil {
				date = now
			}
			freshness = expires.Sub(date)
		}
		if freshness > age {
			until = now.Add(freshness - age)
		}
	}
	if !until.After(now) {
		return 0
	}
	return until.Add(time.Second - time.Nanosecond).Unix()
}
