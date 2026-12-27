// Package archive exports only the voice portion of a Codex rollout.
package archive

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

const DefaultMaxSourceBytes int64 = 32 * 1024 * 1024

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Config identifies the private Codex rollout directory and export queue.
// Directories must already exist and be secured by the caller.
type Config struct {
	SessionsRoot   string
	CallsRoot      string
	Project        string
	MaxSourceBytes int64
}

func (c Config) limit() int64 {
	if c.MaxSourceBytes > 0 {
		return c.MaxSourceBytes
	}
	return DefaultMaxSourceBytes
}

// publish uses a same-filesystem hard link: readers see the entire file or none.
// Existing different content is never overwritten.
func publish(path string, data []byte) error {
	dir, err := os.MkdirTemp(filepath.Dir(path), ".voice-archive-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	stage := filepath.Join(dir, "stage")
	if err := os.WriteFile(stage, data, 0600); err != nil {
		return err
	}
	if err := os.Link(stage, path); err != nil {
		if !errors.Is(err, os.ErrExist) {
			return err
		}
		info, statErr := os.Lstat(path)
		if statErr != nil || !info.Mode().IsRegular() {
			return errors.New("conflicting archive")
		}
		old, readErr := os.ReadFile(path)
		if readErr != nil || !bytes.Equal(old, data) {
			return errors.New("conflicting archive")
		}
	}
	return nil
}

// pyString matches Python json.dumps' default ensure_ascii behavior, so retries
// remain byte-identical across the Python-to-Go migration.
func pyString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 || r >= 0x7f {
				if r <= 0xffff {
					fmt.Fprintf(&b, `\u%04x`, r)
				} else {
					r -= 0x10000
					fmt.Fprintf(&b, `\u%04x\u%04x`, 0xd800+(r>>10), 0xdc00+(r&0x3ff))
				}
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

func stringField(row map[string]json.RawMessage, key string) (string, bool) {
	raw, ok := row[key]
	if !ok || bytes.Equal(raw, []byte("null")) {
		return "", false
	}
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return "", false
	}
	return value, true
}

// Enqueue validates and filters the rollout and atomically publishes its private
// archive and queue ticket. segment, when non-empty, selects one resumed leg.
func (c Config) Enqueue(identity, path string, incomplete bool, segment string) error {
	if !uuidPattern.MatchString(identity) || path == "" {
		return errors.New("invalid thread")
	}
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || !filepath.IsAbs(c.SessionsRoot) {
		return errors.New("invalid source")
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || resolved != path {
		return errors.New("invalid source")
	}
	rel, err := filepath.Rel(c.SessionsRoot, path)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || !strings.HasSuffix(filepath.Base(path), "-"+identity+".jsonl") {
		return errors.New("invalid source")
	}
	source, err := os.Open(path)
	if err != nil {
		return err
	}
	defer source.Close()
	data, err := io.ReadAll(io.LimitReader(source, c.limit()+1))
	if err != nil {
		return err
	}
	if int64(len(data)) > c.limit() {
		return errors.New("oversized")
	}
	if !utf8.Valid(data) {
		return errors.New("invalid rollout encoding")
	}
	archiveID := identity
	if segment != "" {
		archiveID = segment
	}
	if !uuidPattern.MatchString(archiveID) {
		return errors.New("invalid archive")
	}
	var rows []string
	var lifecycle []string
	session := ""
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 4096), int(c.limit())+1)
	for scanner.Scan() {
		var row map[string]json.RawMessage
		if err := json.Unmarshal(scanner.Bytes(), &row); err != nil || row == nil {
			return errors.New("invalid rollout")
		}
		rowType, _ := stringField(row, "type")
		if rowType != "session_meta" && rowType != "realtime_item" {
			continue
		}
		var event map[string]json.RawMessage
		if err := json.Unmarshal(row["payload"], &event); err != nil || event == nil {
			return errors.New("invalid payload")
		}
		if rowType == "session_meta" {
			id, idOK := stringField(event, "id")
			cwd, _ := stringField(event, "cwd")
			timestamp, timestampOK := row["timestamp"]
			if !idOK || id != identity || cwd != c.Project || len(rows) != 0 || !timestampOK {
				return errors.New("unexpected identity")
			}
			encodedTimestamp, err := pythonJSON(timestamp)
			if err != nil {
				return err
			}
			rows = append(rows, `{"type": "session_meta", "timestamp": `+encodedTimestamp+`, "payload": {"id": `+pyString(archiveID)+`, "cwd": `+pyString(c.Project)+`}}`)
			continue
		}
		eventSession, _ := stringField(event, "realtime_session_id")
		if segment != "" && eventSession != segment {
			continue
		}
		kind, _ := stringField(event, "type")
		if kind == "realtime_session_started" || kind == "realtime_session_closed" {
			lifecycle = append(lifecycle, kind)
		}
		if kind != "realtime_session_started" && kind != "realtime_session_closed" && kind != "transcript_segment" {
			continue
		}
		if kind == "realtime_session_started" {
			session = eventSession
		}
		if session == "" || eventSession != session {
			return errors.New("unexpected voice session")
		}
		role, _ := stringField(event, "role")
		if kind == "transcript_segment" && role != "user" && role != "assistant" {
			continue
		}
		timestamp, timestampOK := row["timestamp"]
		if !timestampOK {
			return errors.New("invalid timestamp")
		}
		encodedTimestamp, err := pythonJSON(timestamp)
		if err != nil {
			return err
		}
		payload := `{"type": ` + pyString(kind) + `, "realtime_session_id": ` + pyString(session)
		if kind == "transcript_segment" {
			text, textOK := event["text"]
			id, idOK := event["id"]
			if !textOK || !idOK {
				return errors.New("invalid transcript")
			}
			encodedText, err := pythonJSON(text)
			if err != nil {
				return err
			}
			encodedID, err := pythonJSON(id)
			if err != nil {
				return err
			}
			payload += `, "role": ` + pyString(role) + `, "text": ` + encodedText + `, "id": ` + encodedID
		}
		rows = append(rows, `{"type": "realtime_item", "timestamp": `+encodedTimestamp+`, "payload": `+payload+`}}`)
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if len(rows) == 0 || len(lifecycle) != 2 || lifecycle[0] != "realtime_session_started" || lifecycle[1] != "realtime_session_closed" {
		return errors.New("incomplete voice rollout")
	}
	file := "rollout-" + archiveID + ".jsonl"
	if err := publish(filepath.Join(c.CallsRoot, "sessions", file), []byte(strings.Join(rows, "\n")+"\n")); err != nil {
		return err
	}
	ticket := `{"id": ` + pyString(archiveID) + `, "file": ` + pyString(file) + `, "cwd": ` + pyString(c.Project)
	if incomplete {
		ticket += `, "status": "incomplete"`
	}
	ticket += `}`
	return publish(filepath.Join(c.CallsRoot, "queue", archiveID+".json"), []byte(ticket))
}
