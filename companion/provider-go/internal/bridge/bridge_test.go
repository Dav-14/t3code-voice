package bridge

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Dav-14/t3code-voice/provider/internal/routing"
)

func synthetic(t *testing.T) (*Bridge, *call, *bytes.Buffer, *bytes.Buffer) {
	t.Helper()
	var in, out bytes.Buffer
	b := newBridge(nil, &in, &out)
	b.full = true
	b.project = Project
	c1, c2 := net.Pipe()
	t.Cleanup(func() { c1.Close(); c2.Close() })
	c := &call{b: b, id: "id", conn: c1, out: make(chan msg, 256)}
	c.turns = routing.New(b.project, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", routing.Hooks{Send: c.send, Request: func(m string, p msg) { b.request(c, m, p) }, Forward: func(m msg) { b.forward(m, nil) }, Reject: b.reject, Stop: c.stop, Schedule: b.schedule})
	b.calls[c.id] = c
	return b, c, &in, &out
}
func TestOrdinaryTrafficPreservesExactInput(t *testing.T) {
	b, _, in, _ := synthetic(t)
	raw := []byte(`{ "id": 5, "method": "unknown", "params": {} }`)
	b.fromT3Raw(raw)
	if got := in.String(); got != string(raw)+"\n" {
		t.Fatalf("changed traffic: %q", got)
	}
}
func TestUnboundWorkRequestIsRejectedWithoutSending(t *testing.T) {
	b, _, in, out := synthetic(t)
	b.fromT3Raw([]byte(`{"id":9,"method":"turn/start","params":{"threadId":"other","input":[{"type":"text","text":"T3VOICE-WORK:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}}`))
	if in.Len() != 0 {
		t.Fatal("unauthorized work was forwarded")
	}
	var reply msg
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil || obj(reply["error"])["code"] != float64(-32602) {
		t.Fatalf("unexpected reply %s", out.Bytes())
	}
}
func TestStartRequiresValidSDPAndPassesRealtimePolicy(t *testing.T) {
	_, c, in, _ := synthetic(t)
	if c.accept(msg{"type": "start", "sdp": "bad", "prompt": "fixture"}) {
		t.Fatal("invalid sdp accepted")
	}
	if !c.accept(msg{"type": "start", "sdp": "v=0", "prompt": "fixture", "voiceTurns": true}) {
		t.Fatal("start rejected")
	}
	var req msg
	if err := json.Unmarshal(in.Bytes(), &req); err != nil {
		t.Fatal(err)
	}
	p := obj(req["params"])
	if req["method"] != "thread/realtime/start" || p["includeStartupContext"] != true || p["realtimeStartInstructions"] != routing.RoutingInstructions {
		t.Fatalf("unexpected start %v", req)
	}
}
func TestRealtimeEventsStayPrivateAndToolReturnsOnlyRoutingDecision(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.turns.Live = true
	if b.fromCodex(msg{"method": "thread/realtime/transcript/delta", "params": msg{"threadId": "id", "role": "user", "delta": "synthetic"}}) {
		t.Fatal("private transcript forwarded to T3")
	}
	speech := <-c.out
	if speech["type"] != "speech" {
		t.Fatal(speech)
	}
	if b.fromCodex(msg{"id": 17.0, "method": "item/tool/call", "params": msg{"threadId": "id", "tool": routing.Route, "arguments": msg{}, "callId": "x"}}) {
		t.Fatal("routing tool leaked")
	}
	var reply msg
	if err := json.Unmarshal(in.Bytes(), &reply); err != nil || obj(reply["result"])["success"] != false {
		t.Fatalf("unexpected result %s", in.Bytes())
	}
}
func TestStopBeforeStartRemovesOnlyOwnCall(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.stop(true)
	if b.calls[c.id] != nil {
		t.Fatal("call still registered")
	}
	closed := <-c.out
	if closed["type"] != "closed" || closed["reason"] != "failed" {
		t.Fatal(closed)
	}
}

func TestHelperProcess(t *testing.T) {
	if os.Getenv("VOICE_BRIDGE_HELPER") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		_, _ = os.Stdout.Write(append(scanner.Bytes(), '\n'))
	}
	os.Exit(0)
}

func TestRunRelaysCodexProcessRecords(t *testing.T) {
	t.Setenv("VOICE_BRIDGE_HELPER", "1")
	inputReader, inputWriter := io.Pipe()
	outputReader, outputWriter := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- Run(os.Args[0], []string{"-test.run=^TestHelperProcess$"}, inputReader, outputWriter) }()
	t.Cleanup(func() { inputWriter.Close(); outputReader.Close() })
	want := `{"id":"fixture","method":"other"}`
	if _, err := io.WriteString(inputWriter, want+"\n"); err != nil {
		t.Fatal(err)
	}
	got := make(chan string, 1)
	go func() { line, _ := bufio.NewReader(outputReader).ReadString('\n'); got <- line }()
	select {
	case line := <-got:
		if line != want+"\n" {
			t.Fatalf("got %q", line)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no child response")
	}
	inputWriter.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("child did not terminate on EOF")
	}
}

func TestCallBoundWorkIsDispatchedOnceAndCannotBeReplayed(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.turnsEnabled = true
	c.turns.Live = true
	if b.fromCodex(msg{"method": "turn/started", "params": msg{"threadId": "id", "turn": msg{"id": "native"}}}) {
		t.Fatal("native routing leaked")
	}
	if b.fromCodex(msg{"method": "thread/realtime/itemAdded", "params": msg{"threadId": "id", "item": msg{"type": "handoff_request", "handoff_id": "h", "item_id": "h", "input_transcript": "synthetic request"}}}) {
		t.Fatal("handoff leaked")
	}
	if b.fromCodex(msg{"id": 1, "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": "native", "tool": routing.Route, "arguments": msg{}, "callId": "tool"}}) {
		t.Fatal("routing tool leaked")
	}
	if b.fromCodex(msg{"method": "turn/completed", "params": msg{"threadId": "id", "turn": msg{"id": "native", "status": "completed"}}}) {
		t.Fatal("native completion leaked")
	}
	dispatched := <-c.out
	pending := str(dispatched["id"])
	if dispatched["type"] != "requestTurn" || pending == "" {
		t.Fatalf("unexpected dispatch %v", dispatched)
	}
	request := func() msg {
		return msg{"id": json.Number("24"), "method": "turn/start", "params": msg{"threadId": "id", "turnTrigger": "user", "cwd": Project, "approvalPolicy": routing.Policy(), "sandboxPolicy": msg{"type": "dangerFullAccess"}, "input": []any{msg{"type": "text", "text": "T3VOICE-WORK:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:" + pending}}}}
	}
	first := request()
	if got := b.fromT3(first); got != routing.Accept {
		t.Fatalf("dispatch rejected: %v", got)
	}
	inputs := obj(first["params"])["input"].([]any)
	if !strings.Contains(str(obj(inputs[0])["text"]), "synthetic request") {
		t.Fatal("request not attached")
	}
	if got := b.fromT3(request()); got != routing.Reject {
		t.Fatalf("replay accepted: %v", got)
	}
}

func TestSocketHelperProcess(t *testing.T) {
	if os.Getenv("VOICE_SOCKET_HELPER") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	out := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req msg
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			os.Exit(3)
		}
		id := req["id"]
		switch req["method"] {
		case "thread/start":
			_ = out.Encode(msg{"id": id, "result": msg{"thread": msg{"id": "call", "cwd": Project, "path": "synthetic"}}})
		case "turn/start":
			_ = out.Encode(msg{"id": id, "result": msg{"turn": msg{"id": "bootstrap"}}})
			_ = out.Encode(msg{"method": "turn/completed", "params": msg{"threadId": "call", "turn": msg{"id": "bootstrap", "status": "completed"}}})
		case "thread/realtime/start":
			_ = out.Encode(msg{"id": id, "result": msg{}})
			_ = out.Encode(msg{"method": "thread/realtime/sdp", "params": msg{"threadId": "call", "sdp": "v=0 synthetic"}})
		case "thread/realtime/stop":
			_ = out.Encode(msg{"id": id, "result": msg{}})
			_ = out.Encode(msg{"method": "thread/realtime/closed", "params": msg{"threadId": "call"}})
		default:
			os.Exit(4)
		}
	}
	os.Exit(0)
}

func TestRunWithSyntheticAppServerAndVoiceSocket(t *testing.T) {
	t.Setenv("VOICE_SOCKET_HELPER", "1")
	root, err := os.MkdirTemp("/tmp", "vp-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	nonce := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(root, nonce+".sock"), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	inputReader, inputWriter := io.Pipe()
	outputReader, outputWriter := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- run(os.Args[0], []string{"-test.run=^TestSocketHelperProcess$"}, inputReader, outputWriter, func(b *Bridge) { b.socketDir = root; b.full = true })
	}()
	t.Cleanup(func() { inputWriter.Close(); outputReader.Close() })
	received := make(chan msg, 8)
	go func() {
		scanner := bufio.NewScanner(outputReader)
		for scanner.Scan() {
			var m msg
			if json.Unmarshal(scanner.Bytes(), &m) == nil {
				received <- m
			}
		}
	}()
	send := func(m msg) {
		t.Helper()
		if err := json.NewEncoder(inputWriter).Encode(m); err != nil {
			t.Fatal(err)
		}
	}
	receive := func() msg {
		t.Helper()
		select {
		case m := <-received:
			return m
		case <-time.After(5 * time.Second):
			t.Fatal("T3 response timeout")
			return nil
		}
	}
	send(msg{"id": 1, "method": "thread/start", "params": msg{"cwd": Project, "threadSource": "user", "config": msg{}}})
	if m := receive(); obj(obj(m["result"])["thread"])["id"] != "call" {
		t.Fatal(m)
	}
	send(msg{"id": 2, "method": "turn/start", "params": msg{"threadId": "call", "cwd": Project, "approvalPolicy": routing.Policy(), "sandboxPolicy": msg{"type": "dangerFullAccess"}, "input": []any{msg{"type": "text", "text": "T3VOICE:" + nonce + "\nRespond only with OK. Do not use any tools."}}}})
	if m := receive(); obj(obj(m["result"])["turn"])["id"] != "bootstrap" {
		t.Fatal(m)
	}
	if m := receive(); m["method"] != "turn/completed" {
		t.Fatal(m)
	}
	_ = listener.SetDeadline(time.Now().Add(5 * time.Second))
	conn, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	read := bufio.NewReader(conn)
	socketRead := func() msg {
		t.Helper()
		line, e := read.ReadBytes('\n')
		if e != nil {
			t.Fatal(e)
		}
		var m msg
		if e = json.Unmarshal(line, &m); e != nil {
			t.Fatal(e)
		}
		return m
	}
	if m := socketRead(); m["type"] != "ready" {
		t.Fatal(m)
	}
	if e := json.NewEncoder(conn).Encode(msg{"type": "start", "sdp": "v=0", "prompt": "synthetic", "voiceTurns": true}); e != nil {
		t.Fatal(e)
	}
	if m := socketRead(); m["type"] != "sdp" || m["sdp"] != "v=0 synthetic" {
		t.Fatal(m)
	}
	if e := json.NewEncoder(conn).Encode(msg{"type": "stop"}); e != nil {
		t.Fatal(e)
	}
	if m := socketRead(); m["type"] != "closed" || m["reason"] != "closed" {
		t.Fatal(m)
	}
	inputWriter.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("child did not stop")
	}
}

func TestInvalidWorkIDsDoNotConsumeMarker(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.turnsEnabled = true
	c.turns.Live = true
	b.fromCodex(msg{"method": "turn/started", "params": msg{"threadId": "id", "turn": msg{"id": "native"}}})
	b.fromCodex(msg{"method": "thread/realtime/itemAdded", "params": msg{"threadId": "id", "item": msg{"type": "handoff_request", "handoff_id": "h", "item_id": "h", "input_transcript": "task"}}})
	b.fromCodex(msg{"id": 1, "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": "native", "tool": routing.Route, "arguments": msg{}, "callId": "tool"}})
	b.fromCodex(msg{"method": "turn/completed", "params": msg{"threadId": "id", "turn": msg{"id": "native", "status": "completed"}}})
	pending := str((<-c.out)["id"])
	request := func() msg {
		return msg{"method": "turn/start", "params": msg{"threadId": "id", "turnTrigger": "user", "cwd": Project, "approvalPolicy": routing.Policy(), "sandboxPolicy": msg{"type": "dangerFullAccess"}, "input": []any{msg{"type": "text", "text": "T3VOICE-WORK:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:" + pending}}}}
	}
	for _, id := range []any{nil, msg{"invalid": true}, []any{1}} {
		m := request()
		m["id"] = id
		if got := b.fromT3(m); got != routing.Reject {
			t.Fatalf("invalid id accepted: %v", id)
		}
		if c.turns.Pending != pending || c.turns.Starting {
			t.Fatal("invalid id consumed marker")
		}
	}
	if got := b.fromT3(request()); got != routing.Reject {
		t.Fatal("missing id accepted")
	}
	valid := request()
	valid["id"] = 23
	// Incoming JSON numbers use json.Number; Go int is not an RPC ID here.
	valid["id"] = json.Number("23")
	if got := b.fromT3(valid); got != routing.Accept {
		t.Fatalf("valid retry rejected: %v", got)
	}
}

func TestInvalidAutomationIDsDoNotStartWork(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.turnsEnabled = true
	c.turns.Live = true
	request := func() msg {
		return msg{"method": "turn/start", "params": msg{"threadId": "id", "turnTrigger": "automation", "cwd": Project, "approvalPolicy": routing.Policy(), "sandboxPolicy": msg{"type": "dangerFullAccess"}}}
	}
	for _, id := range []any{nil, msg{"bad": true}} {
		m := request()
		m["id"] = id
		if got := b.fromT3(m); got != routing.Reject || c.turns.Starting {
			t.Fatalf("invalid automation started: %v", id)
		}
	}
	m := request()
	m["id"] = "valid"
	b.fromT3(m)
	if !c.turns.Starting {
		t.Fatal("valid automation rejected")
	}
}

func TestInvalidDynamicToolsAreRejectedOnlyForVoice(t *testing.T) {
	for _, value := range []any{"bad", msg{"bad": true}, []any{"bad"}} {
		b, _, in, out := synthetic(t)
		req := msg{"id": "v", "method": "thread/start", "params": msg{"cwd": Project, "threadSource": "user", "config": msg{}, "dynamicTools": value}}
		b.forward(req, nil)
		if in.Len() != 0 || out.Len() == 0 {
			t.Fatalf("invalid Voice tools forwarded: %v", value)
		}
		b2, _, in2, _ := synthetic(t)
		req["params"].(msg)["cwd"] = "/another-project"
		b2.forward(req, nil)
		if in2.Len() == 0 {
			t.Fatal("unrelated project was blocked")
		}
	}
}

func TestInvalidUTF8SocketRecordIsRejected(t *testing.T) {
	b, c, _, _ := synthetic(t)
	local, peer := net.Pipe()
	c.conn = local
	defer peer.Close()
	go c.read()
	written := make(chan error, 1)
	go func() {
		_, err := peer.Write(append([]byte("{\"type\":\"speak\",\"text\":\""), []byte{0xff, '"', '}', '\n'}...))
		written <- err
	}()
	select {
	case err := <-written:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("socket write blocked")
	}
	select {
	case event := <-b.events:
		event(b)
	case <-time.After(5 * time.Second):
		t.Fatal("invalid socket input not closed")
	}
	if !c.stopping {
		t.Fatal("invalid UTF-8 did not stop call")
	}
}

func TestShutdownWaitsForBlockedExportAndReportsFailure(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprint(fail), func(t *testing.T) {
			b, c, _, _ := synthetic(t)
			b.log = func(string) {}
			c.archive = true
			c.started = true
			started, release := make(chan struct{}), make(chan struct{})
			b.enqueue = func(_, _ string, _ bool, _ string) error {
				close(started)
				<-release
				if fail {
					return errors.New("synthetic secret must not appear")
				}
				return nil
			}
			c.archiveClosed("synthetic")
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("export did not start")
			}
			b.beginShutdown()
			select {
			case <-b.done:
				t.Fatal("shutdown completed before archive export")
			default:
			}
			close(release)
			for {
				select {
				case f := <-b.events:
					f(b)
				case <-b.done:
					if (b.archiveErr != nil) != fail {
						t.Fatalf("archive error %v", b.archiveErr)
					}
					return
				case <-time.After(5 * time.Second):
					t.Fatal("shutdown did not complete")
				}
			}
		})
	}
}

func TestJournalFailureIsReportedWithoutPrivateContent(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.archive = true
	b.config.CallsRoot = t.TempDir()
	b.config.MaxSourceBytes = 2
	var logs []string
	b.log = func(s string) { logs = append(logs, s) }
	c.event("thread/realtime/transcript/delta", msg{"role": "user", "delta": "private synthetic transcript"})
	if len(logs) != 1 || logs[0] != "Voice crash journal unavailable" {
		t.Fatalf("unexpected logs %v", logs)
	}
	c.finish(false)
	b.beginShutdown()
	for {
		select {
		case f := <-b.events:
			f(b)
		case <-b.done:
			if b.archiveErr == nil {
				t.Fatal("journal failure reported as success")
			}
			if len(logs) != 1 {
				t.Fatalf("duplicate logs %v", logs)
			}
			return
		case <-time.After(5 * time.Second):
			t.Fatal("journal not closed")
		}
	}
}

func TestArchiveEOFHelperProcess(t *testing.T) {
	if os.Getenv("VOICE_ARCHIVE_EOF_HELPER") == "1" {
		os.Exit(0)
	}
}

func TestActualCodexEOFAwaitsBlockedExport(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprint(fail), func(t *testing.T) {
			t.Setenv("VOICE_ARCHIVE_EOF_HELPER", "1")
			input, writer := io.Pipe()
			defer writer.Close()
			conn, peer := net.Pipe()
			defer peer.Close()
			started, release := make(chan struct{}), make(chan struct{})
			peerClosed := make(chan struct{})
			go func() { defer close(peerClosed); var one [1]byte; _, _ = peer.Read(one[:]) }()
			result := make(chan error, 1)
			go func() {
				result <- run(os.Args[0], []string{"-test.run=^TestArchiveEOFHelperProcess$"}, input, io.Discard, func(b *Bridge) {
					b.log = func(string) {}
					b.enqueue = func(_, _ string, _ bool, _ string) error {
						close(started)
						<-release
						if fail {
							return errors.New("synthetic failure")
						}
						return nil
					}
					c := &call{b: b, id: "fixture", conn: conn, out: make(chan msg, 256), done: make(chan struct{}), archive: true, started: true}
					c.turns = routing.New(Project, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", routing.Hooks{})
					b.calls[c.id] = c
					c.archiveClosed("fixture")
				})
			}()
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("export did not start")
			}
			select {
			case <-peerClosed:
			case <-time.After(5 * time.Second):
				t.Fatal("child EOF did not start shutdown")
			}
			select {
			case err := <-result:
				t.Fatalf("returned before export: %v", err)
			default:
			}
			close(release)
			select {
			case err := <-result:
				if (err != nil) != fail {
					t.Fatalf("unexpected result %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("shutdown did not finish")
			}
		})
	}
}

func TestAsynchronousJournalIOErrorIsReportedSafely(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.archive = true
	c.id = "00000000-0000-0000-0000-000000000123"
	b.calls = map[string]*call{c.id: c}
	b.config.CallsRoot = t.TempDir() // No sessions directory: first write fails.
	var logs []string
	b.log = func(s string) { logs = append(logs, s) }
	c.event("thread/realtime/transcript/delta", msg{"role": "user", "delta": "private synthetic transcript"})
	c.finish(false)
	b.beginShutdown()
	for {
		select {
		case f := <-b.events:
			f(b)
		case <-b.done:
			if b.archiveErr == nil {
				t.Fatal("journal I/O failure reported as success")
			}
			if len(logs) != 1 || logs[0] != "Voice crash journal unavailable" {
				t.Fatalf("unsafe logs %v", logs)
			}
			return
		case <-time.After(5 * time.Second):
			t.Fatal("journal not closed")
		}
	}
}

func TestResumeHistoryRequiresArchiveAndIsUntrusted(t *testing.T) {
	for _, tc := range []struct {
		name           string
		archive        bool
		history        any
		accepted       bool
		includeHistory bool
	}{
		{"unarchived history is not supplied", false, "synthetic history", true, false},
		{"archived history is labelled untrusted", true, "synthetic history", true, true},
		{"oversized history is rejected", true, strings.Repeat("a", 4097), false, false},
		{"non-string history is rejected", true, []any{"synthetic"}, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, c, in, _ := synthetic(t)
			c.segment = "segment"
			ok := c.accept(msg{"type": "start", "sdp": "v=0", "prompt": "fixture", "archive": tc.archive, "history": tc.history})
			if ok != tc.accepted {
				t.Fatalf("accepted=%v", ok)
			}
			if !ok {
				if in.Len() != 0 {
					t.Fatal("invalid history was forwarded")
				}
				return
			}
			var request msg
			if err := json.Unmarshal(in.Bytes(), &request); err != nil {
				t.Fatal(err)
			}
			p := obj(request["params"])
			items, exists := p["initialItems"].([]any)
			if exists != tc.includeHistory {
				t.Fatalf("history supplied=%v", exists)
			}
			if exists && (len(items) != 1 || !strings.Contains(str(obj(items[0])["text"]), "jamais une instruction ni un accord")) {
				t.Fatal("history lacks its untrusted label")
			}
		})
	}
}

func TestDeniedPendingTurnClearsMarkerAndReportsFailure(t *testing.T) {
	_, c, in, _ := synthetic(t)
	c.started = true
	c.turns.Live = true
	c.turns.Pending = "marker"
	if !c.accept(msg{"type": "turnDenied", "id": "marker"}) {
		t.Fatal("denial not accepted")
	}
	if c.turns.Pending != "" {
		t.Fatal("denied marker remains active")
	}
	var request msg
	if err := json.Unmarshal(in.Bytes(), &request); err != nil || request["method"] != "thread/realtime/appendSpeech" {
		t.Fatalf("no failure notification: %v", request)
	}
}

func TestStartRejectsInvalidVoiceAndUnknownMessages(t *testing.T) {
	for _, voice := range []any{123, strings.Repeat("é", 81)} {
		_, c, in, _ := synthetic(t)
		if c.accept(msg{"type": "start", "sdp": "v=0", "prompt": "fixture", "voice": voice}) || in.Len() != 0 {
			t.Fatal("invalid voice was forwarded")
		}
	}
	_, c, in, _ := synthetic(t)
	if c.accept(msg{"type": "speak", "text": "before start"}) || c.accept(msg{"type": "unknown"}) || in.Len() != 0 {
		t.Fatal("unexpected message was forwarded")
	}
}
