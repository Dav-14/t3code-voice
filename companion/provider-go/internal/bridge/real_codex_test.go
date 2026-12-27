package bridge

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// This opt-in smoke starts a real app-server with an empty isolated home.
// It does not authenticate, start a model turn, or connect to a T3 server.
func TestRealCodexInitializeAndThreadStartThroughBridge(t *testing.T) {
	binary := os.Getenv("VOICE_TEST_REAL_CODEX")
	if binary == "" {
		t.Skip("set VOICE_TEST_REAL_CODEX to run the real app-server smoke")
	}
	if !filepath.IsAbs(binary) {
		t.Fatal("VOICE_TEST_REAL_CODEX must be an absolute path")
	}
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	project := t.TempDir()
	inRead, inWrite := io.Pipe()
	outRead, outWrite := io.Pipe()
	finished := make(chan error, 1)
	configured := make(chan *Bridge, 1)
	go func() {
		err := run(binary, []string{"app-server"}, inRead, outWrite, func(b *Bridge) {
			b.project = project
			configured <- b
		})
		_ = outWrite.Close()
		finished <- err
	}()
	t.Cleanup(func() { _ = inWrite.Close(); _ = outRead.Close() })
	responses := make(chan msg, 8)
	readerError := make(chan error, 1)
	go func() {
		scan := bufio.NewScanner(outRead)
		for scan.Scan() {
			var m msg
			if err := json.Unmarshal(scan.Bytes(), &m); err != nil {
				readerError <- err
				return
			}
			if m["id"] != nil {
				responses <- m
			}
		}
		readerError <- scan.Err()
	}()
	send := func(m msg) {
		t.Helper()
		data, err := json.Marshal(m)
		if err == nil {
			_, err = inWrite.Write(append(data, '\n'))
		}
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
	}
	await := func(id float64) msg {
		t.Helper()
		deadline := time.NewTimer(30 * time.Second)
		defer deadline.Stop()
		for {
			select {
			case m := <-responses:
				if m["id"] == id {
					return m
				}
			case err := <-readerError:
				t.Fatalf("app-server closed before response: %v", err)
			case <-deadline.C:
				t.Fatal("app-server response timed out")
			}
		}
	}
	send(msg{"id": 1, "method": "initialize", "params": msg{"clientInfo": msg{"name": "voice-go-smoke", "version": "0.1.0"}, "capabilities": msg{}}})
	init := await(1)
	if init["error"] != nil || obj(init["result"])["userAgent"] == nil {
		t.Fatal("initialize failed")
	}
	send(msg{"method": "initialized"})
	send(msg{"id": 2, "method": "thread/start", "params": msg{"cwd": project, "approvalPolicy": "never", "sandbox": "read-only", "ephemeral": true}})
	started := await(2)
	thread := obj(obj(started["result"])["thread"])
	id := str(thread["id"])
	if started["error"] != nil || id == "" {
		t.Fatalf("thread/start failed: %v", obj(started["error"])["code"])
	}
	b := <-configured
	tracked := make(chan bool, 1)
	if err := b.post(func(b *Bridge) { _, ok := b.fresh[id]; tracked <- ok }); err != nil {
		t.Fatal(err)
	}
	select {
	case ok := <-tracked:
		if !ok {
			t.Fatal("Voice project thread was not tracked")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("bridge did not report tracked thread")
	}
	_ = inWrite.Close()
	select {
	case <-finished:
	case <-time.After(15 * time.Second):
		t.Fatal("app-server did not stop after stdin closed")
	}
}
