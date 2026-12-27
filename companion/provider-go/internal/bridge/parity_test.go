package bridge

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Dav-14/t3code-voice/provider/internal/routing"
)

const testNonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const testBoot = "T3VOICE:" + testNonce + "\nRespond only with OK. Do not use any tools."

func fixtureBridge(t *testing.T) (*Bridge, *bytes.Buffer, *bytes.Buffer) {
	t.Helper()
	var in, out bytes.Buffer
	b := newBridge(nil, &in, &out)
	b.full = true
	return b, &in, &out
}
func initialParams(tid, text string) msg {
	return msg{"threadId": tid, "cwd": Project, "approvalPolicy": routing.Policy(), "sandboxPolicy": msg{"type": "dangerFullAccess"}, "input": []any{msg{"type": "text", "text": text}}}
}
func knownThread(b *Bridge, tid string, resume bool) {
	method := "thread/start"
	if resume {
		method = "thread/resume"
	}
	b.fromT3(msg{"id": json.Number("1"), "method": method, "params": msg{"cwd": Project}})
	b.fromCodex(msg{"id": json.Number("1"), "result": msg{"thread": msg{"id": tid, "cwd": Project, "path": "synthetic-rollout"}}})
}
func bootstrapStart(b *Bridge, tid, text string) {
	b.fromT3(msg{"id": json.Number("2"), "method": "turn/start", "params": initialParams(tid, text)})
}
func bootstrapAck(b *Bridge) {
	b.fromCodex(msg{"id": json.Number("2"), "result": msg{"turn": msg{"id": "bootstrap"}}})
}
func bootstrapDone(b *Bridge, tid, turn, status string) {
	b.fromCodex(msg{"method": "turn/completed", "params": msg{"threadId": tid, "turn": msg{"id": turn, "status": status}}})
}
func listenerForBridge(t *testing.T, b *Bridge) *net.UnixListener {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "vp-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	b.socketDir = dir
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(dir, testNonce+".sock"), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		l.Close()
		for _, c := range b.calls {
			c.disconnect()
		}
	})
	return l
}
func acceptReady(t *testing.T, l *net.UnixListener) net.Conn {
	t.Helper()
	l.SetDeadline(time.Now().Add(5 * time.Second))
	c, err := l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	line, err := bufio.NewReader(c).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var m msg
	if json.Unmarshal(line, &m) != nil || m["type"] != "ready" {
		t.Fatalf("bad ready: %s", line)
	}
	return c
}

func TestBootstrapRequiresMatchingAcceptedCompletedTurn(t *testing.T) {
	for _, scenario := range []string{"rejected", "unrelated", "superseded", "failed", "confirmed"} {
		t.Run(scenario, func(t *testing.T) {
			b, _, _ := fixtureBridge(t)
			l := listenerForBridge(t, b)
			knownThread(b, "call", false)
			bootstrapStart(b, "call", testBoot)
			if len(b.boot) != 1 {
				t.Fatal("valid marker not armed")
			}
			switch scenario {
			case "rejected":
				b.fromCodex(msg{"id": json.Number("2"), "error": msg{"code": -1}})
				bootstrapDone(b, "call", "bootstrap", "completed")
			case "unrelated":
				bootstrapAck(b)
				bootstrapDone(b, "call", "other", "completed")
				bootstrapDone(b, "call", "bootstrap", "completed")
			case "superseded":
				b.fromT3(msg{"id": json.Number("3"), "method": "turn/start", "params": msg{"threadId": "call"}})
				bootstrapAck(b)
				bootstrapDone(b, "call", "bootstrap", "completed")
			case "failed":
				bootstrapAck(b)
				bootstrapDone(b, "call", "bootstrap", "failed")
			case "confirmed":
				bootstrapAck(b)
				bootstrapDone(b, "call", "bootstrap", "completed")
			}
			if scenario != "confirmed" {
				if b.calls["call"] != nil {
					t.Fatal("unconfirmed call attached")
				}
				return
			}
			if b.calls["call"] == nil {
				t.Fatal("confirmed call not attached")
			}
			c := acceptReady(t, l)
			c.Close()
			bootstrapDone(b, "call", "bootstrap", "completed")
			if len(b.calls) != 1 {
				t.Fatal("duplicate completion changed call")
			}
		})
	}
}

func TestBootstrapRejectsWrongPolicyAndNonexactMarker(t *testing.T) {
	for name, change := range map[string]func(msg){
		"cwd": func(p msg) { p["cwd"] = "/elsewhere" }, "reviewer": func(p msg) { p["approvalsReviewer"] = "guardian_subagent" }, "approval": func(p msg) { p["approvalPolicy"] = "never" }, "sandbox": func(p msg) { p["sandboxPolicy"] = msg{"type": "readOnly"} }, "marker": func(p msg) { p["input"] = []any{msg{"type": "text", "text": testBoot + "!"}} },
	} {
		t.Run(name, func(t *testing.T) {
			b, _, _ := fixtureBridge(t)
			knownThread(b, "call", false)
			p := initialParams("call", testBoot)
			change(p)
			b.fromT3(msg{"id": json.Number("2"), "method": "turn/start", "params": p})
			if len(b.boot) != 0 {
				t.Fatal("unsafe bootstrap armed")
			}
			if _, fresh := b.fresh["call"]; fresh {
				t.Fatal("fresh authorization was retained")
			}
		})
	}
}

func TestResumeRequiresExactLoadedThreadAndUsesFreshSegment(t *testing.T) {
	b, _, _ := fixtureBridge(t)
	l := listenerForBridge(t, b)
	tid := "00000000-0000-0000-0000-000000000123"
	knownThread(b, tid, true)
	makeMarker := func(target string) string {
		return "T3VOICE-RESUME:" + testNonce + ":" + target + "\nRespond only with OK. Do not use any tools."
	}
	bootstrapStart(b, tid, makeMarker("00000000-0000-0000-0000-000000000999"))
	if len(b.boot) != 0 {
		t.Fatal("mismatched thread armed")
	}
	bootstrapStart(b, tid, makeMarker(tid))
	if len(b.boot) != 1 {
		t.Fatal("matched resume not armed")
	}
	bootstrapAck(b)
	bootstrapDone(b, tid, "bootstrap", "completed")
	c := b.calls[tid]
	if c == nil || c.segment == "" || c.segment == tid {
		t.Fatal("resume did not create an isolated segment")
	}
	conn := acceptReady(t, l)
	conn.Close()
}

func TestApprovalsAndUnrelatedNotificationsRemainT3Traffic(t *testing.T) {
	b, _, _, _ := synthetic(t)
	for _, m := range []msg{{"id": json.Number("22"), "method": "item/commandExecution/requestApproval", "params": msg{"threadId": "id"}}, {"method": "thread/realtime/sdp", "params": msg{"threadId": "other", "sdp": "v=0"}}, {"method": "turn/completed", "params": msg{"threadId": "other"}}, {"id": json.Number("19"), "result": msg{}}} {
		if !b.fromCodex(m) {
			t.Fatalf("T3 traffic swallowed: %v", m)
		}
	}
	if b.fromCodex(msg{"id": "voice-" + strings.Repeat("a", 32), "result": msg{}}) {
		t.Fatal("late private response leaked")
	}
}

func TestRealtimeErrorStopsCallButUnrelatedErrorDoesNot(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	if !b.fromCodex(msg{"method": "thread/realtime/error", "params": msg{"threadId": "other"}}) {
		t.Fatal("unrelated error swallowed")
	}
	if c.stopping {
		t.Fatal("other thread stopped call")
	}
	if b.fromCodex(msg{"method": "thread/realtime/error", "params": msg{"threadId": "id"}}) {
		t.Fatal("private realtime error leaked")
	}
	if !c.stopping {
		t.Fatal("realtime error did not stop call")
	}
	var request msg
	if json.Unmarshal(bytes.TrimSpace(in.Bytes()), &request) != nil || request["method"] != "thread/realtime/stop" {
		t.Fatalf("missing stop: %s", in.Bytes())
	}
	if c.deadline != nil {
		c.deadline.Stop()
	}
}

func TestLateAcknowledgementAfterHangupInterruptsOnlyAcknowledgedTurn(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	b.fromCodex(msg{"method": "turn/started", "params": msg{"threadId": "id", "turn": msg{"id": "native"}}})
	b.fromCodex(msg{"method": "thread/realtime/itemAdded", "params": msg{"threadId": "id", "item": msg{"type": "handoff_request", "handoff_id": "h", "item_id": "h", "input_transcript": "fixture"}}})
	b.fromCodex(msg{"id": json.Number("1"), "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": "native", "tool": routing.Route, "arguments": msg{}, "callId": "tool"}})
	b.fromCodex(msg{"method": "turn/completed", "params": msg{"threadId": "id", "turn": msg{"id": "native", "status": "completed"}}})
	pending := str((<-c.out)["id"])
	p := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+pending)
	p["turnTrigger"] = "user"
	if b.fromT3(msg{"id": json.Number("24"), "method": "turn/start", "params": p}) != routing.Accept {
		t.Fatal("request rejected")
	}
	b.fromCodex(msg{"method": "turn/started", "params": msg{"threadId": "id", "turn": msg{"id": "unknown"}}})
	c.stop(false)
	c.event("thread/realtime/closed", msg{})
	if b.calls["id"] != nil {
		t.Fatal("call retained")
	}
	if !b.fromCodex(msg{"id": json.Number("24"), "result": msg{"turn": msg{"id": "real"}}}) {
		t.Fatal("T3 response swallowed")
	}
	var interrupted []string
	for _, line := range bytes.Split(bytes.TrimSpace(in.Bytes()), []byte("\n")) {
		var m msg
		if json.Unmarshal(line, &m) == nil && m["method"] == "turn/interrupt" {
			interrupted = append(interrupted, str(obj(m["params"])["turnId"]))
		}
	}
	if len(interrupted) != 1 || interrupted[0] != "real" {
		t.Fatalf("wrong interrupt targets: %v", interrupted)
	}
}

func TestTwoAuthorizedHandoffsProduceSingleOrderedBatch(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.turnsEnabled = true
	c.turns.Live = true
	b.fromCodex(msg{"method": "turn/started", "params": msg{"threadId": "id", "turn": msg{"id": "native"}}})
	add := func(id, text string) {
		b.fromCodex(msg{"method": "thread/realtime/itemAdded", "params": msg{"threadId": "id", "item": msg{"type": "handoff_request", "handoff_id": id, "item_id": id, "input_transcript": text}}})
	}
	tool := func(id string) {
		b.fromCodex(msg{"id": id, "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": "native", "tool": routing.Route, "arguments": msg{}, "callId": id}})
	}
	add("one", "review API")
	tool("first")
	add("two", "review logs")
	add("two", "duplicate")
	tool("second")
	b.fromCodex(msg{"method": "turn/completed", "params": msg{"threadId": "id", "turn": msg{"id": "native", "status": "completed"}}})
	pending := str((<-c.out)["id"])
	p := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+pending)
	p["turnTrigger"] = "user"
	m := msg{"id": json.Number("24"), "method": "turn/start", "params": p}
	if b.fromT3(m) != routing.Accept {
		t.Fatal("batch rejected")
	}
	work := str(obj(p["input"].([]any)[0])["text"])
	lines := strings.Split(work, "\n")
	var batch []string
	if json.Unmarshal([]byte(lines[len(lines)-1]), &batch) != nil || len(batch) != 2 || batch[0] != "review API" || batch[1] != "review logs" {
		t.Fatalf("wrong batch %q", work)
	}
	if len(c.out) != 0 {
		t.Fatal("batch was dispatched more than once")
	}
}

func TestOverlappingNativeTurnsFailClosed(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	b.fromCodex(msg{"method": "turn/started", "params": msg{"threadId": "id", "turn": msg{"id": "native"}}})
	b.fromCodex(msg{"method": "thread/realtime/itemAdded", "params": msg{"threadId": "id", "item": msg{"type": "handoff_request", "handoff_id": "h", "item_id": "h", "input_transcript": "fixture"}}})
	b.fromCodex(msg{"id": json.Number("1"), "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": "native", "tool": routing.Route, "arguments": msg{}, "callId": "tool"}})
	b.fromCodex(msg{"method": "turn/started", "params": msg{"threadId": "id", "turn": msg{"id": "other"}}})
	b.fromCodex(msg{"method": "turn/completed", "params": msg{"threadId": "id", "turn": msg{"id": "native", "status": "interrupted"}}})
	b.fromCodex(msg{"method": "turn/completed", "params": msg{"threadId": "id", "turn": msg{"id": "other", "status": "completed"}}})
	if !c.stopping || c.turns.Live || len(c.out) != 0 {
		t.Fatal("overlapping turns dispatched work")
	}
	if !strings.Contains(in.String(), "thread/realtime/stop") {
		t.Fatal("call was not stopped")
	}
	if c.deadline != nil {
		c.deadline.Stop()
	}
}

func TestArchiveClosedRequestsReadOnceAndExportsOffReader(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.archive = true
	b.log = func(string) {}
	started, release := make(chan struct{}), make(chan struct{})
	calls := 0
	b.enqueue = func(id, path string, incomplete bool, segment string) error {
		calls++
		if id != "id" || path != "rollout" || incomplete || segment != "" {
			t.Errorf("wrong archive input")
		}
		close(started)
		<-release
		return nil
	}
	c.path = "rollout"
	c.event("thread/realtime/closed", msg{})
	c.event("thread/realtime/closed", msg{})
	var requests []msg
	for _, line := range bytes.Split(bytes.TrimSpace(in.Bytes()), []byte("\n")) {
		var req msg
		if json.Unmarshal(line, &req) == nil {
			requests = append(requests, req)
		}
	}
	if len(requests) != 1 || requests[0]["method"] != "thread/read" {
		t.Fatalf("expected one read: %s", in.Bytes())
	}
	if b.fromCodex(msg{"id": requests[0]["id"], "result": msg{"thread": msg{"path": "rollout"}}}) {
		t.Fatal("private read leaked")
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("export did not run")
	}
	if b.calls["id"] == nil {
		t.Fatal("reader blocked or call closed before export")
	}
	close(release)
	select {
	case f := <-b.events:
		f(b)
	case <-time.After(5 * time.Second):
		t.Fatal("no export completion")
	}
	if calls != 1 || b.calls["id"] != nil || len(b.pending) != 0 {
		t.Fatalf("incorrect archive finalization calls=%d pending=%v", calls, b.pending)
	}
	if c.deadline != nil && c.deadline.Stop() {
		t.Fatal("deadline remained active")
	}
	closed := <-c.out
	if closed["type"] != "closed" || closed["reason"] != "closed" {
		t.Fatal(closed)
	}
}

func TestStopCleansPendingAndSuppressesPrivateLateReplies(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.archive = true
	b.request(c, "thread/realtime/start", msg{})
	c.stop(false)
	c.stop(true)
	var ids []any
	for _, line := range bytes.Split(bytes.TrimSpace(in.Bytes()), []byte("\n")) {
		var req msg
		if json.Unmarshal(line, &req) == nil {
			ids = append(ids, req["id"])
		}
	}
	if len(ids) != 2 {
		t.Fatalf("stop should be requested once, got %d", len(ids))
	}
	c.finish(true)
	c.disconnect()
	if len(b.calls) != 0 || len(b.pending) != 0 {
		t.Fatalf("leaked state: %v", b.pending)
	}
	for _, id := range ids {
		if b.fromCodex(msg{"id": id, "result": msg{}}) {
			t.Fatal("late private reply leaked")
		}
	}
	closed := <-c.out
	if closed["reason"] != "failed" {
		t.Fatal(closed)
	}
}

func TestLegacyCallPassesWakeButRejectsVoiceMarker(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.turnsEnabled = false
	wake := msg{"id": json.Number("27"), "method": "turn/start", "params": msg{"threadId": "id", "turnTrigger": "automation", "cwd": Project, "approvalPolicy": routing.Policy(), "sandboxPolicy": msg{"type": "dangerFullAccess"}, "input": []any{msg{"type": "text", "text": "synthetic result"}}}}
	b.forward(wake, nil)
	var sent msg
	if json.Unmarshal(in.Bytes(), &sent) != nil || sent["method"] != "turn/start" || c.stopping {
		t.Fatal("legacy wake did not pass through")
	}
	p := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+strings.Repeat("b", 32))
	p["turnTrigger"] = "user"
	if b.fromT3(msg{"id": json.Number("28"), "method": "turn/start", "params": p}) != routing.Reject {
		t.Fatal("legacy call accepted Voice work marker")
	}
}

func TestHangupRejectsDeferredMarkerAndLateRoutingTool(t *testing.T) {
	b, c, in, out := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	event := func(method string, p msg) { p["threadId"] = "id"; b.fromCodex(msg{"method": method, "params": p}) }
	handoff := func(id string) {
		event("thread/realtime/itemAdded", msg{"item": msg{"type": "handoff_request", "handoff_id": id, "item_id": id, "input_transcript": "synthetic"}})
	}
	tool := func(turn, id string) {
		b.fromCodex(msg{"id": id, "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": turn, "tool": routing.Route, "arguments": msg{}, "callId": id}})
	}
	event("turn/started", msg{"turn": msg{"id": "first"}})
	handoff("one")
	tool("first", "tool-one")
	event("turn/completed", msg{"turn": msg{"id": "first", "status": "completed"}})
	pending := str((<-c.out)["id"])
	event("turn/started", msg{"turn": msg{"id": "second"}})
	handoff("two")
	tool("second", "tool-two")
	p := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+pending)
	p["turnTrigger"] = "user"
	m := msg{"id": json.Number("24"), "method": "turn/start", "params": p}
	if b.fromT3(m) != routing.Defer {
		t.Fatal("marker not held during second routing turn")
	}
	c.stop(false)
	var rejection msg
	if json.Unmarshal(out.Bytes(), &rejection) != nil || rejection["error"] == nil {
		t.Fatalf("held marker not rejected: %s", out.Bytes())
	}
	if b.fromT3(m) != routing.Reject {
		t.Fatal("marker replay accepted after hangup")
	}
	before := in.Len()
	tool("second", "late")
	var late msg
	if json.Unmarshal(bytes.TrimSpace(in.Bytes()[before:]), &late) != nil || obj(late["result"])["success"] != false {
		t.Fatalf("late tool accepted: %s", in.Bytes()[before:])
	}
	var interrupts []string
	for _, line := range bytes.Split(bytes.TrimSpace(in.Bytes()), []byte("\n")) {
		var req msg
		if json.Unmarshal(line, &req) == nil && req["method"] == "turn/interrupt" {
			interrupts = append(interrupts, str(obj(req["params"])["turnId"]))
		}
	}
	if len(interrupts) != 1 || interrupts[0] != "second" {
		t.Fatalf("wrong interrupt targets %v", interrupts)
	}
	if c.deadline != nil {
		c.deadline.Stop()
	}
}

func TestWakeDuringRoutingKeepsPendingRequestAndItsOwnInput(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	event := func(method string, p msg) bool {
		p["threadId"] = "id"
		return b.fromCodex(msg{"method": method, "params": p})
	}
	if event("turn/started", msg{"turn": msg{"id": "native"}}) {
		t.Fatal("native start leaked")
	}
	event("thread/realtime/itemAdded", msg{"item": msg{"type": "handoff_request", "handoff_id": "h", "item_id": "h", "input_transcript": "current task"}})
	b.fromCodex(msg{"id": "tool", "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": "native", "tool": routing.Route, "arguments": msg{}, "callId": "tool"}})
	p := initialParams("id", "delegated result")
	p["turnTrigger"] = "automation"
	wake := msg{"id": json.Number("27"), "method": "turn/start", "params": p}
	if b.fromT3(wake) != routing.Defer {
		t.Fatal("wake did not wait for routing")
	}
	if event("turn/completed", msg{"turn": msg{"id": "native", "status": "completed"}}) {
		t.Fatal("native completion leaked")
	}
	var last msg
	for _, line := range bytes.Split(bytes.TrimSpace(in.Bytes()), []byte("\n")) {
		_ = json.Unmarshal(line, &last)
	}
	if last["method"] != "turn/start" || obj(last["params"])["turnTrigger"] != "automation" {
		t.Fatalf("wake not forwarded: %v", last)
	}
	b.fromCodex(msg{"id": json.Number("27"), "result": msg{"turn": msg{"id": "wake"}}})
	if !event("turn/started", msg{"turn": msg{"id": "wake"}}) {
		t.Fatal("T3 wake start hidden")
	}
	if !event("turn/completed", msg{"turn": msg{"id": "wake", "status": "completed"}}) {
		t.Fatal("T3 wake completion hidden")
	}
	select {
	case m := <-c.out:
		pending := str(m["id"])
		work := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+pending)
		work["turnTrigger"] = "user"
		if b.fromT3(msg{"id": json.Number("28"), "method": "turn/start", "params": work}) != routing.Accept {
			t.Fatal("work lost after wake")
		}
		text := str(obj(work["input"].([]any)[0])["text"])
		if !strings.Contains(text, "current task") || strings.Contains(text, "delegated result") {
			t.Fatal("wake input mixed into work")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("pending work not dispatched")
	}
}

func TestDeniedHeldMarkerIsRejectedAndNeverReplayed(t *testing.T) {
	b, c, in, out := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	event := func(method string, p msg) { p["threadId"] = "id"; b.fromCodex(msg{"method": method, "params": p}) }
	handoff := func(id string) {
		event("thread/realtime/itemAdded", msg{"item": msg{"type": "handoff_request", "handoff_id": id, "item_id": id, "input_transcript": "synthetic private request"}})
	}
	tool := func(turn, id string) {
		b.fromCodex(msg{"id": id, "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": turn, "tool": routing.Route, "arguments": msg{}, "callId": id}})
	}
	event("turn/started", msg{"turn": msg{"id": "first"}})
	handoff("one")
	tool("first", "tool-one")
	event("turn/completed", msg{"turn": msg{"id": "first", "status": "completed"}})
	pending := str((<-c.out)["id"])
	event("turn/started", msg{"turn": msg{"id": "second"}})
	handoff("two")
	tool("second", "tool-two")
	p := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+pending)
	p["turnTrigger"] = "user"
	held := msg{"id": json.Number("24"), "method": "turn/start", "params": p}
	if b.fromT3(held) != routing.Defer {
		t.Fatal("marker not held")
	}
	before := in.Len()
	if !c.accept(msg{"type": "turnDenied", "id": pending}) {
		t.Fatal("denial not accepted")
	}
	event("turn/completed", msg{"turn": msg{"id": "second", "status": "completed"}})
	if b.fromT3(held) != routing.Reject {
		t.Fatal("timed-out marker replayed")
	}
	var rejection msg
	if json.Unmarshal(out.Bytes(), &rejection) != nil || rejection["error"] == nil {
		t.Fatalf("held request not rejected: %s", out.Bytes())
	}
	if c.stopping || !c.turns.Live || len(c.out) != 0 {
		t.Fatal("denial stopped call or dispatched work")
	}
	for _, line := range bytes.Split(bytes.TrimSpace(in.Bytes()[before:]), []byte("\n")) {
		var req msg
		if json.Unmarshal(line, &req) == nil && req["method"] == "turn/start" {
			t.Fatal("work forwarded after denial")
		}
	}
}

func TestActiveWorkSteerIsNotDispatchedOrReused(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	event := func(method string, p msg) bool {
		p["threadId"] = "id"
		return b.fromCodex(msg{"method": method, "params": p})
	}
	handoff := func(id, text string) {
		event("thread/realtime/itemAdded", msg{"item": msg{"type": "handoff_request", "handoff_id": id, "item_id": id, "input_transcript": text}})
	}
	tool := func(turn, id string) {
		b.fromCodex(msg{"id": id, "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": turn, "tool": routing.Route, "arguments": msg{}, "callId": id}})
	}
	event("turn/started", msg{"turn": msg{"id": "native"}})
	handoff("one", "first")
	tool("native", "tool-one")
	event("turn/completed", msg{"turn": msg{"id": "native", "status": "completed"}})
	pending := str((<-c.out)["id"])
	p := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+pending)
	p["turnTrigger"] = "user"
	if b.fromT3(msg{"id": json.Number("24"), "method": "turn/start", "params": p}) != routing.Accept {
		t.Fatal("work not accepted")
	}
	b.fromCodex(msg{"id": json.Number("24"), "result": msg{"turn": msg{"id": "work"}}})
	event("turn/started", msg{"turn": msg{"id": "work"}})
	handoff("two", "already admitted")
	before := in.Len()
	tool("work", "tool-two")
	var reply msg
	if json.Unmarshal(bytes.TrimSpace(in.Bytes()[before:]), &reply) != nil || obj(reply["result"])["success"] != false {
		t.Fatal("active steer requested duplicate routing")
	}
	event("turn/completed", msg{"turn": msg{"id": "work", "status": "completed"}})
	if m := <-c.out; m["type"] != "turnStarted" {
		t.Fatal(m)
	}
	if m := <-c.out; m["type"] != "turnEnded" {
		t.Fatal(m)
	}
	if len(c.out) != 0 {
		t.Fatal("steer dispatched again")
	}
	event("turn/started", msg{"turn": msg{"id": "next"}})
	handoff("two", "already admitted")
	before = in.Len()
	tool("next", "tool-three")
	if json.Unmarshal(bytes.TrimSpace(in.Bytes()[before:]), &reply) != nil || obj(reply["result"])["success"] != false {
		t.Fatal("previous steer replayed")
	}
}

func TestResultWakeDoesNotConsumePendingVoiceMarker(t *testing.T) {
	b, c, _, _ := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	event := func(method string, p msg) bool {
		p["threadId"] = "id"
		return b.fromCodex(msg{"method": method, "params": p})
	}
	event("turn/started", msg{"turn": msg{"id": "native"}})
	event("thread/realtime/itemAdded", msg{"item": msg{"type": "handoff_request", "handoff_id": "one", "item_id": "one", "input_transcript": "current task"}})
	b.fromCodex(msg{"id": "tool", "method": "item/tool/call", "params": msg{"threadId": "id", "turnId": "native", "tool": routing.Route, "arguments": msg{}, "callId": "tool"}})
	event("turn/completed", msg{"turn": msg{"id": "native", "status": "completed"}})
	pending := str((<-c.out)["id"])
	work := initialParams("id", "T3VOICE-WORK:"+testNonce+":"+pending)
	work["turnTrigger"] = "user"
	marker := msg{"id": json.Number("24"), "method": "turn/start", "params": work}
	wakeP := initialParams("id", "delegated result")
	wakeP["turnTrigger"] = "automation"
	wake := msg{"id": json.Number("27"), "method": "turn/start", "params": wakeP}
	if b.fromT3(wake) != passthrough {
		t.Fatal("wake did not pass through")
	}
	b.fromCodex(msg{"id": json.Number("27"), "result": msg{"turn": msg{"id": "wake"}}})
	if !event("turn/started", msg{"turn": msg{"id": "wake"}}) || !event("turn/completed", msg{"turn": msg{"id": "wake", "status": "completed"}}) {
		t.Fatal("wake lifecycle hidden")
	}
	if len(c.out) != 0 {
		t.Fatal("wake emitted voice work")
	}
	if b.fromT3(marker) != routing.Accept {
		t.Fatal("wake consumed pending marker")
	}
	text := str(obj(work["input"].([]any)[0])["text"])
	if !strings.Contains(text, "current task") || strings.Contains(text, "delegated result") {
		t.Fatal("wake input contaminated voice work")
	}
}

func TestInvalidCodexStreamHelper(t *testing.T) {
	if os.Getenv("VOICE_INVALID_STREAM_HELPER") == "1" {
		_, _ = os.Stdout.Write([]byte("not-json\n"))
		os.Exit(0)
	}
}
func TestMalformedCodexRPCFailsClosedWithoutForwarding(t *testing.T) {
	t.Setenv("VOICE_INVALID_STREAM_HELPER", "1")
	input, writer := io.Pipe()
	defer writer.Close()
	var output bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- run(os.Args[0], []string{"-test.run=^TestInvalidCodexStreamHelper$"}, input, &output, nil)
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("invalid child RPC treated as successful")
		}
		if output.Len() != 0 {
			t.Fatalf("invalid child RPC forwarded %q", output.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("invalid child RPC did not terminate bridge")
	}
}

type failOutput struct{ err error }

func (w failOutput) Write([]byte) (int, error) { return 0, w.err }
func TestClientOutputFailureStopsTheChild(t *testing.T) {
	t.Setenv("VOICE_BRIDGE_HELPER", "1")
	input, writer := io.Pipe()
	defer writer.Close()
	sentinel := errors.New("synthetic write failure")
	done := make(chan error, 1)
	go func() {
		done <- run(os.Args[0], []string{"-test.run=^TestHelperProcess$"}, input, failOutput{sentinel}, nil)
	}()
	if _, err := io.WriteString(writer, "{\"id\":1,\"method\":\"other\"}\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, sentinel) {
			t.Fatalf("write failure hidden: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("child not stopped on output failure")
	}
}

func TestDuplicateHandoffAtLimitDoesNotConsumeAnotherSlot(t *testing.T) {
	b, c, in, _ := synthetic(t)
	c.started = true
	c.turnsEnabled = true
	c.turns.Live = true
	handoff := func(id string) {
		b.fromCodex(msg{"method": "thread/realtime/itemAdded", "params": msg{"threadId": "id", "item": msg{"type": "handoff_request", "handoff_id": id, "item_id": id, "input_transcript": "synthetic"}}})
	}
	for i := 0; i < 256; i++ {
		handoff(strconv.Itoa(i))
	}
	if c.stopping {
		t.Fatal("call stopped before limit")
	}
	before := in.Len()
	handoff("255")
	if c.stopping || in.Len() != before {
		t.Fatal("duplicate handoff consumed another slot")
	}
	handoff("256")
	if !c.stopping || c.turns.Live {
		t.Fatal("distinct handoff after limit did not stop call")
	}
	if c.deadline != nil {
		c.deadline.Stop()
	}
}
