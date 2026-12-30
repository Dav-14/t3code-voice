package rpc

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
)

func TestReadRejectsIncompleteAndInvalidRecords(t *testing.T) {
	for _, input := range []string{`{"id":`, "not-json\n", "{\"text\":\"\xff\"}\n"} {
		called := false
		if err := Read(strings.NewReader(input), func(json.RawMessage) error { called = true; return nil }); err == nil || called {
			t.Fatalf("input %q: expected error and no delivery", input)
		}
	}
}

func TestWriterRejectsInvalidUTF8(t *testing.T) {
	var dst bytes.Buffer
	if err := NewWriter(&dst).Write(json.RawMessage("{\"text\":\"\xff\"}")); err == nil || dst.Len() != 0 {
		t.Fatal("invalid UTF-8 must not be forwarded")
	}
}

func TestReadAcceptsCompleteFinalRecordWithoutNewline(t *testing.T) {
	var got string
	if err := Read(strings.NewReader(`{"id":1}`), func(raw json.RawMessage) error { got = string(raw); return nil }); err != nil || got != `{"id":1}` {
		t.Fatalf("got %q, err %v", got, err)
	}
}

func TestReadPreservesRecordOrderAndStopsOnConsumerError(t *testing.T) {
	stop := errors.New("stop")
	var got []string
	err := Read(strings.NewReader("{\"id\":1}\n{\"id\":2}\n{\"id\":3}\n"), func(raw json.RawMessage) error {
		got = append(got, string(raw))
		if len(got) == 2 {
			return stop
		}
		return nil
	})
	if !errors.Is(err, stop) || strings.Join(got, ",") != `{"id":1},{"id":2}` {
		t.Fatalf("got %v, %v", got, err)
	}
}

func TestWriterKeepsConcurrentRecordsIntact(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf)
	var group sync.WaitGroup
	for i := 0; i < 50; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			if err := w.Write(json.RawMessage(`{"event":"ok"}`)); err != nil {
				t.Error(err)
			}
		}()
	}
	group.Wait()
	count := 0
	if err := Read(&buf, func(json.RawMessage) error { count++; return nil }); err != nil || count != 50 {
		t.Fatalf("count %d, err %v", count, err)
	}
}

type shortWriter struct{}

func (shortWriter) Write([]byte) (int, error) { return 0, nil }
func TestWriterDetectsShortWrites(t *testing.T) {
	if !errors.Is(NewWriter(shortWriter{}).Write(json.RawMessage(`{}`)), io.ErrShortWrite) {
		t.Fatal("expected short write")
	}
}
