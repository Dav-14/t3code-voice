package bridge

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// This opt-in smoke starts a real local app-server with an empty isolated home.
// It does not authenticate, start a model turn, or connect to a T3 server.
func TestRealCodexInitializeThroughBridge(t *testing.T) {
	binary := os.Getenv("VOICE_TEST_REAL_CODEX")
	if binary == "" {
		t.Skip("set VOICE_TEST_REAL_CODEX to run the real app-server smoke")
	}
	if !filepath.IsAbs(binary) {
		t.Fatal("VOICE_TEST_REAL_CODEX must be an absolute path")
	}
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	inRead, inWrite := io.Pipe()
	outRead, outWrite := io.Pipe()
	finished := make(chan error, 1)
	go func() {
		err := Run(binary, []string{"app-server"}, inRead, outWrite)
		_ = outWrite.Close()
		finished <- err
	}()
	t.Cleanup(func() { _ = inWrite.Close(); _ = outRead.Close() })
	request := `{"id":1,"method":"initialize","params":{"clientInfo":{"name":"voice-go-smoke","version":"0.1.0"},"capabilities":{}}}` + "\n"
	if _, err := io.WriteString(inWrite, request); err != nil {
		t.Fatal(err)
	}
	reply := make(chan error, 1)
	go func() {
		scan := bufio.NewScanner(outRead)
		reported := false
		for scan.Scan() {
			var m map[string]any
			if err := json.Unmarshal(scan.Bytes(), &m); err != nil {
				reply <- err
				return
			}
			if !reported && m["id"] == float64(1) {
				if m["error"] != nil || obj(m["result"])["userAgent"] == nil {
					reply <- fmt.Errorf("initialize failed")
				} else {
					reply <- nil
				}
				reported = true
			}
		}
		if !reported {
			reply <- fmt.Errorf("app-server closed before initialize response")
		}
	}()
	select {
	case err := <-reply:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("app-server initialize timed out")
	}
	_ = inWrite.Close()
	select {
	case <-finished:
	case <-time.After(15 * time.Second):
		t.Fatal("app-server did not stop after stdin closed")
	}
}
