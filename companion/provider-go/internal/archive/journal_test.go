package archive

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestJournalSerializesExportWhileHoldingLease(t *testing.T) {
	cfg, _ := fixture(t)
	j := NewJournal(cfg, threadID)
	j.now = func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) }
	if err := j.Append("user", "Salut"); err != nil {
		t.Fatal(err)
	}
	if err := j.Append("assistant", "Bonjour"); err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	err := j.Submit(func() {
		path := filepath.Join(cfg.CallsRoot, "sessions", threadID+".live")
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			result <- readErr
			return
		}
		var rows []map[string]string
		for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
			var row map[string]string
			if err := json.Unmarshal([]byte(line), &row); err != nil {
				result <- err
				return
			}
			rows = append(rows, row)
		}
		if len(rows) != 2 || rows[0]["role"] != "user" || rows[1]["text"] != "Bonjour" {
			result <- errors.New("journal writes out of order")
			return
		}
		stream, openErr := os.Open(path)
		if openErr != nil {
			result <- openErr
			return
		}
		defer stream.Close()
		lockErr := syscall.Flock(int(stream.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if lockErr == nil {
			syscall.Flock(int(stream.Fd()), syscall.LOCK_UN)
			result <- errors.New("journal lease was not held")
			return
		}
		if !errors.Is(lockErr, syscall.EWOULDBLOCK) && !errors.Is(lockErr, syscall.EAGAIN) {
			result <- lockErr
			return
		}
		// The bridge may finish the call from the export callback.
		j.Close()
		result <- nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		j.Close()
		t.Fatal(err)
	}
	if err := j.Wait(); err != nil {
		t.Fatal(err)
	}
	if err := j.Append("user", "too late"); !errors.Is(err, ErrClosed) {
		t.Fatalf("late append: %v", err)
	}
	stream, err := os.Open(filepath.Join(cfg.CallsRoot, "sessions", threadID+".live"))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	if err := syscall.Flock(int(stream.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("lease not released: %v", err)
	}
	syscall.Flock(int(stream.Fd()), syscall.LOCK_UN)
}

func TestJournalRejectsOversizeWithoutLosingAlreadyQueuedWrites(t *testing.T) {
	cfg, _ := fixture(t)
	cfg.MaxSourceBytes = 512
	j := NewJournal(cfg, threadID)
	hold := make(chan struct{})
	if err := j.Submit(func() { <-hold }); err != nil {
		t.Fatal(err)
	}
	if err := j.Append("user", "first"); err != nil {
		t.Fatal(err)
	}
	if err := j.Append("assistant", strings.Repeat("x", 1024)); err == nil {
		t.Fatal("accepted oversized journal")
	}
	close(hold)
	j.Close()
	if err := j.Wait(); err == nil {
		t.Fatal("did not report size limit")
	}
	data, err := os.ReadFile(filepath.Join(cfg.CallsRoot, "sessions", threadID+".live"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "first") || strings.Contains(string(data), strings.Repeat("x", 10)) {
		t.Fatalf("unexpected journal: %s", data)
	}
}

func TestJournalDoesNotReplaceExistingOrUseInvalidIdentity(t *testing.T) {
	cfg, _ := fixture(t)
	path := filepath.Join(cfg.CallsRoot, "sessions", threadID+".live")
	if err := os.WriteFile(path, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{threadID, "../bad"} {
		j := NewJournal(cfg, id)
		if err := j.Append("user", "text"); err != nil {
			t.Fatal(err)
		}
		j.Close()
		if err := j.Wait(); err == nil {
			t.Fatalf("accepted %q", id)
		}
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "existing" {
		t.Fatalf("changed existing journal: %s %v", data, err)
	}
}
