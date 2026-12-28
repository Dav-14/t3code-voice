// Package bridge connects T3's provider stream, Codex and call-bound Voice sockets.
package bridge

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/Dav-14/t3code-voice/provider/internal/archive"
	"github.com/Dav-14/t3code-voice/provider/internal/routing"
	"github.com/Dav-14/t3code-voice/provider/internal/rpc"
)

type msg = routing.Message

const Project = "/data/workspaces/voice-calls"
const SocketDir = "/run/t3-voice"

var marker = regexp.MustCompile(`^T3VOICE:([0-9a-f]{32})\nRespond only with OK\. Do not use any tools\.$`)
var resume = regexp.MustCompile(`^T3VOICE-RESUME:([0-9a-f]{32}):([0-9a-f-]{36})\nRespond only with OK\. Do not use any tools\.$`)
var privateID = regexp.MustCompile(`^voice-[0-9a-f]{32}$`)

func obj(v any) msg {
	m, _ := v.(map[string]any)
	if m == nil {
		return msg{}
	}
	return m
}
func str(v any) string { s, _ := v.(string); return s }
func randomID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
func encode(v any) json.RawMessage { b, _ := json.Marshal(v); return b }
func decode(raw json.RawMessage) msg {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var m msg
	if decoder.Decode(&m) != nil {
		return nil
	}
	return m
}
func idKey(v any) (string, bool) {
	switch v.(type) {
	case string, float64, json.Number:
		return string(encode(v)), true
	}
	return "", false
}

type pending struct {
	call   *call
	method string
}
type bootstrap struct {
	request, nonce, path string
	resumed              bool
}
type waiting struct {
	turn, nonce, path string
	resumed           bool
}
type event func(*Bridge)

const passthrough routing.Decision = -1

type Bridge struct {
	child              *exec.Cmd
	in                 *rpc.Writer
	out                *rpc.Writer
	events             chan event
	done               chan struct{}
	pending            map[string]pending
	fresh, known       map[string]string
	boot               map[string]bootstrap
	waiting            map[string]waiting
	calls              map[string]*call
	config             archive.Config
	full               bool
	project, socketDir string
	transportErr       error
	archiveErr         error
	background         int
	shuttingDown       bool
	shutdownComplete   bool
	enqueue            func(identity, path string, incomplete bool, segment string) error
	log                func(string)
}

// Run starts the Codex child, relaying records through a single serialized
// event loop. Input and output never contain diagnostic logging.
func Run(code string, args []string, input io.Reader, output io.Writer) error {
	return run(code, args, input, output, nil)
}

func run(code string, args []string, input io.Reader, output io.Writer, configure func(*Bridge)) error {
	child := exec.Command(code, args...)
	cin, err := child.StdinPipe()
	if err != nil {
		return err
	}
	cout, err := child.StdoutPipe()
	if err != nil {
		return err
	}
	child.Stderr = os.Stderr
	if err = child.Start(); err != nil {
		return err
	}
	b := newBridge(child, cin, output)
	if configure != nil {
		configure(b)
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM)
	defer signal.Stop(signals)
	go func() {
		select {
		case <-signals:
			_ = child.Process.Signal(syscall.SIGTERM)
		case <-b.done:
		}
	}()
	go func() {
		err := rpc.Read(input, func(raw json.RawMessage) error {
			cp := append(json.RawMessage(nil), raw...)
			return b.post(func(b *Bridge) { b.fromT3Raw(cp) })
		})
		b.post(func(b *Bridge) {
			if err != nil {
				b.fail(err)
			}
			_ = child.Process.Signal(syscall.SIGTERM)
		})
	}()
	go func() {
		err := rpc.Read(bufio.NewReader(cout), func(raw json.RawMessage) error {
			cp := append(json.RawMessage(nil), raw...)
			return b.post(func(b *Bridge) { b.fromCodexRaw(cp) })
		})
		if err != nil {
			b.post(func(b *Bridge) { b.fail(err) })
		}
		b.post(func(b *Bridge) { b.beginShutdown() })
	}()
	for {
		select {
		case f := <-b.events:
			f(b)
		case <-b.done:
			err := child.Wait()
			if b.transportErr != nil {
				return b.transportErr
			}
			if b.archiveErr != nil {
				return b.archiveErr
			}
			return err
		}
	}
}

func (b *Bridge) beginShutdown() {
	if b.shuttingDown {
		return
	}
	b.shuttingDown = true
	for _, c := range b.calls {
		c.finish(true)
		c.disconnect()
	}
	b.maybeCompleteShutdown()
}

func (b *Bridge) maybeCompleteShutdown() {
	if b.shuttingDown && b.background == 0 && !b.shutdownComplete {
		b.shutdownComplete = true
		close(b.done)
	}
}

func (b *Bridge) archiveFailure() {
	if b.archiveErr == nil {
		b.archiveErr = errors.New("voice archive unavailable")
	}
}

func (b *Bridge) finishedBackground(err error) {
	if err != nil {
		b.archiveFailure()
	}
	b.background--
	b.maybeCompleteShutdown()
}
func (b *Bridge) write(w *rpc.Writer, raw json.RawMessage) {
	if err := w.Write(raw); err != nil {
		b.fail(err)
	}
}
func (b *Bridge) fail(err error) {
	if b.transportErr != nil {
		return
	}
	b.transportErr = err
	if b.child != nil && b.child.Process != nil {
		_ = b.child.Process.Kill()
	}
}
func newBridge(child *exec.Cmd, cin io.Writer, out io.Writer) *Bridge {
	return &Bridge{child: child, in: rpc.NewWriter(cin), out: rpc.NewWriter(out), events: make(chan event, 512), done: make(chan struct{}), pending: map[string]pending{}, fresh: map[string]string{}, known: map[string]string{}, boot: map[string]bootstrap{}, waiting: map[string]waiting{}, calls: map[string]*call{}, project: Project, socketDir: SocketDir, full: os.Getenv("T3VOICE_SOCKET_FULL_ACCESS") == "true", config: archive.Config{SessionsRoot: "/data/.codex/sessions", CallsRoot: "/data/.local/share/t3-voice-brain/calls", Project: Project}, log: func(message string) { fmt.Fprintln(os.Stderr, message) }}
}
func (b *Bridge) post(f event) error {
	select {
	case b.events <- f:
		return nil
	case <-b.done:
		return io.EOF
	}
}
func (b *Bridge) request(c *call, method string, params msg) {
	id, err := randomID()
	if err != nil {
		c.stop(true)
		return
	}
	id = "voice-" + id
	if method != "turn/interrupt" {
		key, _ := idKey(id)
		b.pending[key] = pending{c, method}
	}
	p := msg{"threadId": c.id}
	for k, v := range params {
		p[k] = v
	}
	b.write(b.in, encode(msg{"id": id, "method": method, "params": p}))
}
func (b *Bridge) reject(m msg) {
	b.write(b.out, encode(msg{"id": m["id"], "error": msg{"code": -32602, "message": "Voice request unavailable."}}))
}
func (b *Bridge) fromT3Raw(raw json.RawMessage) {
	m := decode(raw)
	if m == nil {
		return
	}
	b.forward(m, raw)
}
func (b *Bridge) forward(m msg, raw json.RawMessage) {
	if b.invalidVoiceDynamicTools(m) {
		b.reject(m)
		return
	}
	updated := routing.VoiceToolDefaults(m, b.project, b.full)
	decision := b.fromT3(m)
	switch decision {
	case routing.Defer:
		return
	case routing.Reject:
		b.reject(m)
		return
	}
	if raw == nil || updated || decision == routing.Accept {
		raw = encode(m)
	}
	b.write(b.in, raw)
}

func (b *Bridge) invalidVoiceDynamicTools(m msg) bool {
	p := obj(m["params"])
	if !b.full || m["method"] != "thread/start" || p["cwd"] != b.project || p["threadSource"] != "user" {
		return false
	}
	if p["dynamicTools"] == nil {
		return false
	}
	tools, ok := p["dynamicTools"].([]any)
	if !ok {
		return true
	}
	for _, tool := range tools {
		if _, ok := tool.(map[string]any); !ok {
			return true
		}
	}
	return false
}
func (b *Bridge) fromT3(m msg) routing.Decision {
	p := obj(m["params"])
	method := str(m["method"])
	tid := str(p["threadId"])
	if (method == "thread/start" || method == "thread/resume") && (p["cwd"] == nil || p["cwd"] == b.project) {
		if id, ok := idKey(m["id"]); ok {
			b.pending[id] = pending{nil, method}
		}
	}
	if method == "turn/interrupt" {
		if c := b.calls[tid]; c != nil && c.turns.Native != "" && c.turns.Native == str(p["turnId"]) {
			c.turns.Requested = false
			c.turns.Handoffs = nil
		}
	}
	if method != "turn/start" {
		return passthrough
	}
	c := b.calls[tid]
	items, _ := p["input"].([]any)
	for _, item := range items {
		if strings.HasPrefix(str(obj(item)["text"]), "T3VOICE-WORK:") {
			if c == nil {
				return routing.Reject
			}
			key, ok := idKey(m["id"])
			if !ok {
				return routing.Reject
			}
			var match []string
			if len(items) == 1 && obj(items[0])["type"] == "text" {
				match = routing.WorkPattern.FindStringSubmatch(str(obj(items[0])["text"]))
			}
			decision := c.turns.Consume(match, m)
			if decision == routing.Accept {
				b.pending[key] = pending{c, "turn/start"}
			}
			return decision
		}
	}
	if c != nil {
		if !c.turnsEnabled {
			return passthrough
		}
		key, ok := idKey(m["id"])
		if !ok {
			return routing.Reject
		}
		decision := c.turns.Automation(m)
		if decision == routing.Defer {
			return decision
		}
		if decision == routing.Accept {
			b.pending[key] = pending{c, "turn/start"}
		} else {
			c.stop(true)
		}
		return passthrough
	}
	delete(b.waiting, tid)
	delete(b.boot, tid)
	path, fresh := b.fresh[tid]
	delete(b.fresh, tid)
	_, known := b.known[tid]
	if (!fresh && !known) || !routing.AllowedTurn(p, b.project) {
		return passthrough
	}
	var texts []string
	for _, it := range items {
		if obj(it)["type"] == "text" {
			s, ok := obj(it)["text"].(string)
			if !ok {
				return passthrough
			}
			texts = append(texts, s)
		}
	}
	if len(texts) != 1 {
		return passthrough
	}
	req, ok := idKey(m["id"])
	if !ok {
		return passthrough
	}
	if v := marker.FindStringSubmatch(texts[0]); fresh && len(v) == 2 {
		b.boot[tid] = bootstrap{req, v[1], path, false}
	} else if v := resume.FindStringSubmatch(texts[0]); len(v) == 3 && v[2] == tid && known {
		b.boot[tid] = bootstrap{req, v[1], b.known[tid], true}
	}
	return passthrough
}
func (b *Bridge) fromCodexRaw(raw json.RawMessage) {
	m := decode(raw)
	if m == nil {
		return
	}
	if b.fromCodex(m) {
		b.write(b.out, raw)
	}
}
func (b *Bridge) fromCodex(m msg) bool {
	id, hasID := m["id"]
	method, hasMethod := m["method"]
	if hasID && !hasMethod {
		key, ok := idKey(id)
		if !ok {
			return true
		}
		for tid, boot := range b.boot {
			if boot.request == key {
				delete(b.boot, tid)
				turn := str(obj(obj(m["result"])["turn"])["id"])
				if m["error"] == nil && turn != "" {
					b.waiting[tid] = waiting{turn, boot.nonce, boot.path, boot.resumed}
				}
				return true
			}
		}
		entry, ok := b.pending[key]
		if !ok {
			return !privateID.MatchString(str(id))
		}
		delete(b.pending, key)
		thread := obj(obj(m["result"])["thread"])
		c := entry.call
		if c == nil {
			tid := str(thread["id"])
			if thread["cwd"] == b.project && tid != "" {
				b.known[tid] = str(thread["path"])
				if entry.method == "thread/start" {
					b.fresh[tid] = str(thread["path"])
				}
			}
			return true
		}
		switch entry.method {
		case "turn/start":
			c.turns.Acknowledge(obj(obj(m["result"])["turn"]))
			return true
		case "thread/read":
			path := str(thread["path"])
			if path == "" {
				path = c.path
			}
			c.archiveClosed(path)
		default:
			if m["error"] != nil && !c.closed && entry.method != "thread/realtime/appendSpeech" && entry.method != "turn/interrupt" {
				c.finish(true)
			}
		}
		return false
	}
	p := obj(m["params"])
	tid := str(p["threadId"])
	name := str(method)
	if name == "item/tool/call" && p["tool"] == routing.Route && hasID {
		c := b.calls[tid]
		ok := c != nil && c.turns.Request(p)
		text := "Unavailable. Do not retry."
		if ok {
			text = "End this turn now. T3 has not yet started work."
		}
		b.write(b.in, encode(msg{"id": id, "result": msg{"success": ok, "contentItems": []any{msg{"type": "inputText", "text": text}}}}))
		return false
	}
	if w, ok := b.waiting[tid]; name == "turn/completed" && ok {
		delete(b.waiting, tid)
		turn := obj(p["turn"])
		if turn["id"] == w.turn && turn["status"] == "completed" {
			c, err := newCall(b, tid, w.nonce, w.path)
			if err == nil {
				if w.resumed {
					c.segment = newUUID()
					if c.segment == "" {
						c.disconnect()
						return true
					}
				}
				b.calls[tid] = c
				c.serve()
			}
		}
	} else if c := b.calls[tid]; c != nil && (name == "turn/started" || name == "turn/completed") {
		turn := obj(p["turn"])
		native := c.turns.Live && ((name == "turn/started" && !c.turns.Starting && c.turns.Running == "") || (name == "turn/completed" && c.turns.Native == str(turn["id"])))
		c.turns.Boundary(name, turn)
		if native {
			return false
		}
	}
	if strings.HasPrefix(name, "thread/realtime/") && !hasID {
		if c := b.calls[tid]; c != nil {
			c.event(name, p)
			return false
		}
	}
	return true
}
func newUUID() string {
	b := make([]byte, 16)
	if _, e := rand.Read(b); e != nil {
		return ""
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	s := hex.EncodeToString(b)
	return fmt.Sprintf("%s-%s-%s-%s-%s", s[:8], s[8:12], s[12:16], s[16:20], s[20:])
}
func socketPath(root, nonce string) (string, error) {
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(nonce) {
		return "", errors.New("invalid nonce")
	}
	return filepath.Join(root, nonce+".sock"), nil
}
func (b *Bridge) schedule(d time.Duration, f func()) routing.Cancel {
	timer := time.AfterFunc(d, func() { _ = b.post(func(*Bridge) { f() }) })
	return func() { timer.Stop() }
}
