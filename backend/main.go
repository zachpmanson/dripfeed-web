package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	address := flag.String("listen", "127.0.0.1:8787", "loopback IP and port")
	systemdSocket := flag.Bool("systemd-socket", false, "use a single systemd-inherited Unix stream listener instead of -listen")
	path := flag.String("db", "dripfeed.sqlite", "SQLite database file")
	origin := flag.String("origin", "", "exact public browser origin, e.g. https://feeds.example.org; empty disables Origin-bearing writes")
	feedKeyFile := flag.String("feed-key-file", "", "private file containing a raw 32-byte feed credential key")
	hostedThumbnails := flag.Bool("hosted-thumbnails", false, "allow newspaper thumbnails on the exact HTTPS origin behind an authenticated proxy")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	if *systemdSocket {
		err = runSystemd(ctx, *path, *origin, *feedKeyFile, *hostedThumbnails)
	} else {
		err = runServer(ctx, *address, *path, *origin, *feedKeyFile, nil, *hostedThumbnails)
	}
	if err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(ctx context.Context, address, path, origin, feedKeyFile string) error {
	return runServer(ctx, address, path, origin, feedKeyFile, nil, false)
}

func runSystemd(ctx context.Context, path, origin, feedKeyFile string, hostedThumbnails bool) error {
	listener, err := systemdListener()
	if err != nil {
		return fmt.Errorf("-systemd-socket: %w", err)
	}
	return runServer(ctx, "", path, origin, feedKeyFile, listener, hostedThumbnails)
}

func runServer(ctx context.Context, address, path, origin, feedKeyFile string, listener net.Listener, hostedThumbnails bool) error {
	var addr netip.AddrPort
	if listener != nil {
		defer listener.Close()
	} else {
		var err error
		addr, err = netip.ParseAddrPort(address)
		if err != nil || !addr.Addr().IsLoopback() || addr.Addr().Zone() != "" {
			return errors.New("-listen must be a loopback IP and port")
		}
	}
	if origin != "" {
		u, err := url.Parse(origin)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || origin != u.Scheme+"://"+u.Host {
			return errors.New("-origin must be an exact HTTP(S) origin without credentials, path, query, or fragment")
		}
	}
	if hostedThumbnails && httpsOriginHost(origin) == "" {
		return errors.New("-hosted-thumbnails requires an exact HTTPS -origin")
	}
	db, err := openDB(path)
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer db.Close()
	if listener == nil {
		listener, err = net.Listen("tcp", addr.String())
		if err != nil {
			return err
		}
		defer listener.Close()
	}
	feedKey, keyErr := loadFeedKey(feedKeyFile)
	if feedKeyFile != "" && keyErr != nil {
		log.Print("feed credential key file is unusable; private feeds are disabled")
	}
	srv := &http.Server{
		Handler:           newAPIWithThumbnails(db, origin, feedKey, hostedThumbnails),
		ReadHeaderTimeout: 4 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	dialer := &net.Dialer{}
	rss := rssFetcher{newFeedTransport(net.DefaultResolver.LookupNetIP, dialer.DialContext)}
	p := poller{db: db, fetch: rss.request(nil), fetchPrivate: rss.private, feedKey: feedKey, now: time.Now}
	workerCtx, cancelWorker := context.WithCancel(ctx)
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		p.run(workerCtx)
	}()
	defer func() {
		cancelWorker()
		<-workerDone
	}()
	serverDone := make(chan error, 1)
	go func() { serverDone <- srv.Serve(listener) }()
	if addr.IsValid() {
		log.Printf("Dripfeed listening at http://%s (no local authentication)", listener.Addr())
	} else {
		log.Printf("Dripfeed serving HTTP on inherited Unix socket %s (no backend authentication)", listener.Addr())
	}
	select {
	case err := <-serverDone:
		_ = srv.Close()
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		shutdownErr := srv.Shutdown(shutdownCtx)
		if shutdownErr != nil {
			_ = srv.Close()
		}
		serveErr := <-serverDone
		if shutdownErr != nil {
			return shutdownErr
		}
		if !errors.Is(serveErr, http.ErrServerClosed) {
			return serveErr
		}
		return nil
	}
}
