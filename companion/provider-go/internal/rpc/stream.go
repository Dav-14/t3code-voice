// Package rpc provides newline-delimited JSON-RPC transport for the provider.
package rpc

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"unicode/utf8"
)

// Writer serializes complete JSON-RPC records across concurrent callers.
type Writer struct {
	mu  sync.Mutex
	dst io.Writer
}

func NewWriter(dst io.Writer) *Writer { return &Writer{dst: dst} }

func (w *Writer) Write(message json.RawMessage) error {
	if len(message) == 0 || !utf8.Valid(message) || !json.Valid(message) || bytes.ContainsRune(message, '\n') {
		return errors.New("invalid RPC record")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	frame := make([]byte, len(message)+1)
	copy(frame, message)
	frame[len(message)] = '\n'
	for len(frame) > 0 {
		n, err := w.dst.Write(frame)
		if err != nil {
			return err
		}
		if n <= 0 || n > len(frame) {
			return io.ErrShortWrite
		}
		frame = frame[n:]
	}
	return nil
}

// Read dispatches records in order, including a complete final record at EOF.
// Invalid JSON ends the stream, matching the original provider's RPC pipes.
func Read(src io.Reader, consume func(json.RawMessage) error) error {
	reader := bufio.NewReader(src)
	for {
		frame, err := reader.ReadBytes('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if len(frame) == 0 && errors.Is(err, io.EOF) {
			return nil
		}
		frame = bytes.TrimSuffix(frame, []byte{'\n'})
		if !utf8.Valid(frame) || !json.Valid(frame) {
			return errors.New("invalid RPC record")
		}
		if err := consume(json.RawMessage(frame)); err != nil {
			return err
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
	}
}
