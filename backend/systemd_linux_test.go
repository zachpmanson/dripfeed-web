package main

import (
	"context"
	"flag"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func socketActivationCommand(t *testing.T, db, pid, fds string, file *os.File) *exec.Cmd {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSystemdSocketChild$", "--", "-systemd-socket", "-db", db)
	cmd.Env = append(cmd.Environ(), "DRIPFEED_SOCKET_TEST_CHILD=1", "LISTEN_PID="+pid, "LISTEN_FDS="+fds)
	if file != nil {
		cmd.ExtraFiles = []*os.File{file}
	}
	return cmd
}

func TestSystemdSocketChild(t *testing.T) {
	if os.Getenv("DRIPFEED_SOCKET_TEST_CHILD") != "1" {
		t.Skip("subprocess only")
	}
	if os.Getenv("LISTEN_PID") == "self" {
		t.Setenv("LISTEN_PID", strconv.Itoa(os.Getpid()))
	}
	os.Args = os.Args[2:]
	flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ExitOnError)
	main()
}

func socketActivationFile(t *testing.T, socket interface{ File() (*os.File, error) }) *os.File {
	t.Helper()
	file, err := socket.File()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file
}

func TestSystemdSocket(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "api.sock")
	socket, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	cmd := socketActivationCommand(t, filepath.Join(dir, "reader.sqlite"), "self", "1", socketActivationFile(t, socket))
	// Socket mode overrides -listen rather than opening a second listener.
	cmd.Args = append(cmd.Args, "-listen", "0.0.0.0:0")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()

	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second}
	resp, err := client.Get("http://unused/api/v1/bootstrap")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status over Unix socket: %d", resp.StatusCode)
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("graceful service shutdown: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("systemd-owned socket path lost: %v", err)
	}
	if info.Mode().Perm() != 0600 || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("systemd-owned socket mode changed: %v", info.Mode())
	}
}

func TestSystemdSocketRejectsInvalidActivation(t *testing.T) {
	tcp, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer tcp.Close()
	packet, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: filepath.Join(t.TempDir(), "packet.sock"), Net: "unixpacket"})
	if err != nil {
		t.Fatal(err)
	}
	defer packet.Close()
	fd, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	unbound := os.NewFile(uintptr(fd), "non-listening Unix stream")
	defer unbound.Close()

	for _, tc := range []struct {
		name, pid, count string
		file             *os.File
		want             string
	}{
		{"no-environment", "", "", nil, "need LISTEN_PID"},
		{"wrong-pid", "0", "1", nil, "need LISTEN_PID"},
		{"malformed-pid", "not-a-pid", "1", nil, "need LISTEN_PID"},
		{"no-count", "self", "", nil, "need LISTEN_PID"},
		{"extra-descriptor", "self", "2", nil, "need LISTEN_PID"},
		{"malformed-count", "self", "1a", nil, "need LISTEN_PID"},
		{"no-descriptor", "self", "1", nil, "fd 3 must be a listening Unix stream socket"},
		{"tcp", "self", "1", socketActivationFile(t, tcp), "fd 3 must be a listening Unix stream socket"},
		{"unix-packet", "self", "1", socketActivationFile(t, packet), "fd 3 must be a listening Unix stream socket"},
		{"not-listening", "self", "1", unbound, "fd 3 must be a listening Unix stream socket"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := filepath.Join(t.TempDir(), "reader.sqlite")
			out, err := socketActivationCommand(t, db, tc.pid, tc.count, tc.file).CombinedOutput()
			if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 || !strings.Contains(string(out), "-systemd-socket: "+tc.want) {
				t.Fatalf("expected activation error, got %v: %s", err, out)
			}
			if _, err := os.Stat(db); !os.IsNotExist(err) {
				t.Fatalf("database touched without valid activation: %v", err)
			}
		})
	}
}
