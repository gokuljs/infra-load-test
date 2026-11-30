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
	"syscall"
	"time"
	"unicode/utf8"
)

const maxEchoBodyBytes = 64 * 1024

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

	server := &http.Server{
		Handler:           newHandler(),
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
