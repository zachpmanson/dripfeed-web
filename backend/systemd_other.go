//go:build !linux

package main

import (
	"errors"
	"net"
)

func systemdListener() (net.Listener, error) {
	return nil, errors.New("systemd socket activation is only supported on Linux")
}
