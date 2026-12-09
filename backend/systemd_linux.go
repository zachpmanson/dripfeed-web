package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"syscall"
)

func systemdListener() (net.Listener, error) {
	pid, fds := os.Getenv("LISTEN_PID"), os.Getenv("LISTEN_FDS")
	for _, name := range []string{"LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"} {
		_ = os.Unsetenv(name)
	}
	if pid != strconv.Itoa(os.Getpid()) || fds != "1" {
		return nil, errors.New("need LISTEN_PID for this process and LISTEN_FDS=1")
	}

	const fd = 3 // systemd starts passing descriptors at fd 3.
	accepting, err := syscall.GetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_ACCEPTCONN)
	if err != nil || accepting != 1 {
		return nil, errors.New("fd 3 must be a listening Unix stream socket")
	}
	file := os.NewFile(fd, "systemd socket")
	defer file.Close() // net.FileListener duplicates the inherited descriptor.
	listener, err := net.FileListener(file)
	if err != nil {
		return nil, fmt.Errorf("open inherited fd 3: %w", err)
	}
	if listener.Addr().Network() != "unix" {
		listener.Close()
		return nil, errors.New("fd 3 must be a listening Unix stream socket")
	}
	// A Unix listener created by net.FileListener does not unlink on close;
	// systemd owns the socket path across service restarts.
	return listener, nil
}
