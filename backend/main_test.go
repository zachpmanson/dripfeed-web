package main

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoopbackStartupAndCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	path := filepath.Join(t.TempDir(), "reader.sqlite")
	if err := run(ctx, "0.0.0.0:0", path, testOrigin, ""); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("non-loopback bind should be rejected: %v", err)
	}
	if err := run(ctx, "127.0.0.1:0", path, testOrigin+"/", ""); err == nil || !strings.Contains(err.Error(), "origin") {
		t.Fatalf("non-origin setting should be rejected: %v", err)
	}
	if err := run(ctx, "127.0.0.1:0", path, testOrigin, ""); err != nil {
		t.Fatalf("startup followed by shutdown: %v", err)
	}
}
