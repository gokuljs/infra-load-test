package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const maxEchoBodyBytes = 64 * 1024

type inflightMetrics struct {
	mu      sync.Mutex
	current int
	peak    int
}

func (m *inflightMetrics) wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			next.ServeHTTP(w, r)
			return
		}

		m.mu.Lock()
		m.current++
		if m.current > m.peak {
			m.peak = m.current
		}
		m.mu.Unlock()

		defer func() {
			m.mu.Lock()
			m.current--
			m.mu.Unlock()
		}()
		next.ServeHTTP(w, r)
	})
}

func (m *inflightMetrics) writeJSON(w io.Writer) error {
	m.mu.Lock()
	sample := struct {
		Kind    string `json:"kind"`
		Current int    `json:"current"`
		Peak    int    `json:"peak"`
	}{Kind: "inflight", Current: m.current, Peak: m.peak}
	m.peak = m.current
	m.mu.Unlock()

	return json.NewEncoder(w).Encode(sample)
}

func newHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", staticResponse("application/json", `{"status":"ok"}`))
	mux.HandleFunc("GET /api/ping", staticResponse("text/plain; charset=utf-8", "pong"))
	mux.HandleFunc("GET /api/json", staticResponse("application/json", `{"message":"ok"}`))
	mux.HandleFunc("GET /api/payload", staticResponse("application/octet-stream", strings.Repeat("x", 1024)))
	mux.HandleFunc("POST /api/echo", echo)
	return mux
}

func staticResponse(contentType, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", contentType)
		_, _ = io.WriteString(w, body)
	}
}

func echo(w http.ResponseWriter, r *http.Request) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || (mediaType != "application/json" && mediaType != "text/plain") {
		http.Error(w, "expected application/json", http.StatusUnsupportedMediaType)
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxEchoBodyBytes))
	var limitError *http.MaxBytesError
	if errors.As(err, &limitError) {
		http.Error(w, "request body exceeds 64 KiB", http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil || mediaType != "application/json" || !utf8.Valid(body) || !json.Valid(body) {
		http.Error(w, "expected a JSON object", http.StatusBadRequest)
		return
	}

	body = bytes.TrimSpace(body)
	if body[0] != '{' {
		http.Error(w, "expected a JSON object", http.StatusBadRequest)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(body)
}

func listenAddress(host, port string) (string, error) {
	if host == "" {
		host = "127.0.0.1"
	}
	if port == "" {
		port = "3000"
	}
	portNumber, err := strconv.Atoi(port)
	if err != nil || portNumber < 1 || portNumber > 65535 {
		return "", errors.New("PORT must be an integer between 1 and 65535")
	}
	return net.JoinHostPort(host, strconv.Itoa(portNumber)), nil
}

func run() error {
	address, err := listenAddress(os.Getenv("HOST"), os.Getenv("PORT"))
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	handler := newHandler()
	if os.Getenv("INFLIGHT_METRICS_ENABLED") == "1" {
		metrics := &inflightMetrics{}
		handler = metrics.wrap(handler)
		ticker := time.NewTicker(5 * time.Second)
		stopReporting := make(chan struct{})
		reportingDone := make(chan struct{})
		go func() {
			defer close(reportingDone)
			for {
				select {
				case <-ticker.C:
					if err := metrics.writeJSON(os.Stdout); err != nil {
						log.Printf("write in-flight metrics: %v", err)
					}
				case <-stopReporting:
					return
				}
			}
		}()
		defer func() {
			ticker.Stop()
			close(stopReporting)
			<-reportingDone
			if err := metrics.writeJSON(os.Stdout); err != nil {
				log.Printf("write final in-flight metrics: %v", err)
			}
		}()
	}

	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       75 * time.Second,
	}
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- server.Serve(listener)
	}()
	log.Printf("HTTP server listening on %s", listener.Addr())

	select {
	case err := <-serveDone:
		return fmt.Errorf("serve HTTP: %w", err)
	case <-ctx.Done():
		stop()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("shut down HTTP server: %w", err)
		}
		return nil
	}
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
