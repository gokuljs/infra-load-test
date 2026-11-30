package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGETRoutes(t *testing.T) {
	handler := newHandler()
	for _, test := range []struct {
		path        string
		contentType string
		body        string
	}{
		{"/healthz", "application/json", `{"status":"ok"}`},
		{"/api/ping", "text/plain; charset=utf-8", "pong"},
		{"/api/json", "application/json", `{"message":"ok"}`},
		{"/api/payload", "application/octet-stream", strings.Repeat("x", 1024)},
	} {
		t.Run(test.path, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, test.path, nil))
			if response.Code != http.StatusOK || response.Header().Get("Content-Type") != test.contentType || response.Body.String() != test.body {
				t.Errorf("unexpected response: status %d, type %s, %d body bytes", response.Code, response.Header().Get("Content-Type"), response.Body.Len())
			}
		})
	}
}

func TestEcho(t *testing.T) {
	handler := newHandler()
	const envelope = `{"message":""}`
	limit := `{"message":"` + strings.Repeat("x", maxEchoBodyBytes-len(envelope)) + `"}`
	for _, test := range []struct {
		name        string
		contentType string
		body        string
		status      int
	}{
		{"object", "application/json; charset=utf-8", `{"message":"hello","data":[1,true,null]}`, http.StatusOK},
		{"exactly 64 KiB", "application/json", limit, http.StatusOK},
		{"over 64 KiB", "application/json", limit + " ", http.StatusRequestEntityTooLarge},
		{"array", "application/json", `[1,2,3]`, http.StatusBadRequest},
		{"null", "application/json", `null`, http.StatusBadRequest},
		{"scalar", "application/json", `"message"`, http.StatusBadRequest},
		{"malformed JSON", "application/json", `{"message":`, http.StatusBadRequest},
		{"trailing JSON", "application/json", `{} {}`, http.StatusBadRequest},
		{"empty body", "application/json", "", http.StatusBadRequest},
		{"plain text", "text/plain", `{}`, http.StatusBadRequest},
		{"unsupported content type", "application/octet-stream", `{}`, http.StatusUnsupportedMediaType},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/api/echo", strings.NewReader(test.body))
			request.Header.Set("Content-Type", test.contentType)
			if test.status == http.StatusRequestEntityTooLarge {
				// The read limit must work even when the client omits Content-Length.
				request.ContentLength = -1
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != test.status {
				t.Fatalf("status %d, want %d", response.Code, test.status)
			}
			if test.status == http.StatusOK && (response.Header().Get("Content-Type") != "application/json" || response.Body.String() != test.body) {
				t.Error("successful response did not echo the JSON object")
			}
		})
	}
}

func TestListenAddress(t *testing.T) {
	if address, err := listenAddress("", ""); err != nil || address != "127.0.0.1:3000" {
		t.Fatalf("default address = %q, error = %v", address, err)
	}
	if address, err := listenAddress("0.0.0.0", "8080"); err != nil || address != "0.0.0.0:8080" {
		t.Fatalf("configured address = %q, error = %v", address, err)
	}
	for _, port := range []string{"0", "-1", "65536", "http"} {
		if _, err := listenAddress("", port); err == nil {
			t.Errorf("accepted invalid port %q", port)
		}
	}
}

func TestInflightMetrics(t *testing.T) {
	metrics := &inflightMetrics{}
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	done := make(chan struct{}, 2)
	handler := metrics.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		<-release
		w.WriteHeader(http.StatusOK)
	}))

	for range 2 {
		go func() {
			handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/ping", nil))
			done <- struct{}{}
		}()
	}
	<-entered
	<-entered
	assertInflightSample(t, metrics, 2, 2)

	release <- struct{}{}
	<-done
	assertInflightSample(t, metrics, 1, 2)

	release <- struct{}{}
	<-done
	assertInflightSample(t, metrics, 0, 1)
	assertInflightSample(t, metrics, 0, 0)
}

func TestInflightMetricsExcludeHealthCheck(t *testing.T) {
	metrics := &inflightMetrics{}
	handler := metrics.wrap(newHandler())
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/healthz", nil))
	assertInflightSample(t, metrics, 0, 0)
}

func assertInflightSample(t *testing.T, metrics *inflightMetrics, current, peak int) {
	t.Helper()
	var output bytes.Buffer
	if err := metrics.writeJSON(&output); err != nil {
		t.Fatalf("write JSON sample: %v", err)
	}
	var sample struct {
		Kind    string `json:"kind"`
		Current int    `json:"current"`
		Peak    int    `json:"peak"`
	}
	if err := json.Unmarshal(output.Bytes(), &sample); err != nil {
		t.Fatalf("decode JSON sample: %v", err)
	}
	if sample.Kind != "inflight" || sample.Current != current || sample.Peak != peak {
		t.Errorf("sample = %+v, want kind=inflight current=%d peak=%d", sample, current, peak)
	}
}
