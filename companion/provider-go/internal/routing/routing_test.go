package routing

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

const project = "/data/workspaces/voice-calls"
const nonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const marker = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

type recorder struct {
	sent                []Message
	requests            []Message
	forwarded, rejected []Message
	stopped             int
	expire              func()
	timerCancelled      bool
	duration            time.Duration
}

func (r *recorder) hooks() Hooks {
	return Hooks{Send: func(m Message) { r.sent = append(r.sent, m) }, Request: func(method string, m Message) {
		r.requests = append(r.requests, Message{"method": method, "params": m})
	}, Forward: func(m Message) { r.forwarded = append(r.forwarded, m) }, Reject: func(m Message) { r.rejected = append(r.rejected, m) }, Stop: func(bool) { r.stopped++ }, Schedule: func(d time.Duration, f func()) Cancel {
		r.duration = d
		r.expire = f
		return func() { r.timerCancelled = true }
	}, RandomID: func() (string, error) { return marker, nil }}
}
func turnParams() Message {
	return Message{"cwd": project, "approvalPolicy": Policy(), "sandboxPolicy": Message{"type": "dangerFullAccess"}, "turnTrigger": "user"}
}
func handoff(v *VoiceTurns, key, text string) {
	v.Observe(Message{"type": "handoff_request", "handoff_id": key, "item_id": key, "input_transcript": text})
}
func routeOne(t *testing.T, v *VoiceTurns) {
	t.Helper()
	v.Boundary("turn/started", Message{"id": "native"})
	handoff(v, "one", "ask one")
	if !v.Request(Message{"turnId": "native", "callId": "call", "arguments": Message{}}) {
		t.Fatal("routing request rejected")
	}
	v.Boundary("turn/completed", Message{"id": "native", "status": "completed"})
}
func markerMessage() Message { return Message{"id": 24, "params": turnParams()} }
func TestTurnValidation(t *testing.T) {
	p := turnParams()
	if !AllowedTurn(p, project) {
		t.Fatal("valid policy rejected")
	}
	for _, test := range []struct {
		name  string
		key   string
		value any
	}{{"other project", "cwd", "/other"}, {"different approval", "approvalPolicy", Message{}}, {"explicit wrong reviewer", "approvalsReviewer", nil}, {"sandbox", "sandboxPolicy", Message{"type": "readOnly"}}} {
		t.Run(test.name, func(t *testing.T) {
			p := turnParams()
			p[test.key] = test.value
			if AllowedTurn(p, project) {
				t.Fatal("unsafe policy accepted")
			}
		})
	}
}
func TestVoiceToolDefaultsScopedAndPreservesExplicitPolicy(t *testing.T) {
	m := Message{"method": "thread/start", "params": Message{"cwd": project, "threadSource": "user", "config": Message{"mcp_servers.one": Message{"url": "fixture", "default_tools_approval_mode": "deny"}, "mcp_servers.two": Message{"url": "fixture2"}}}}
	if VoiceToolDefaults(m, project, false) {
		t.Fatal("accepted without full access")
	}
	if !VoiceToolDefaults(m, project, true) {
		t.Fatal("valid thread rejected")
	}
	p := object(m["params"])
	c := object(p["config"])
	if object(c["mcp_servers.one"])["default_tools_approval_mode"] != "deny" || object(c["mcp_servers.two"])["default_tools_approval_mode"] != "approve" {
		t.Fatal("explicit server policy changed")
	}
	tools := p["dynamicTools"].([]any)
	if len(tools) != 1 || object(tools[0])["name"] != Route {
		t.Fatal("missing tool")
	}
	VoiceToolDefaults(m, project, true)
	if len(p["dynamicTools"].([]any)) != 1 {
		t.Fatal("duplicate tool")
	}
}
func TestOneBoundTurnAndNoReplay(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	if len(r.sent) != 1 || r.sent[0]["id"] != marker {
		t.Fatalf("unexpected dispatch: %#v", r.sent)
	}
	m := markerMessage()
	match := []string{"", nonce, marker}
	wrong := []string{"", strings.Repeat("c", 32), marker}
	if v.Consume(wrong, m) != Reject {
		t.Fatal("wrong nonce accepted")
	}
	if v.Consume(match, m) != Accept {
		t.Fatal("valid marker rejected")
	}
	inputs := object(m["params"])["input"].([]any)
	text := object(inputs[0])["text"].(string)
	if !strings.Contains(text, "Request:\nask one") || !strings.Contains(text, "audio-only call") {
		t.Fatalf("bad work input %q", text)
	}
	if v.Consume(match, markerMessage()) != Reject {
		t.Fatal("replay accepted")
	}
	v.Boundary("turn/started", Message{"id": "work"})
	v.Acknowledge(Message{"id": "work"})
	v.Boundary("turn/completed", Message{"id": "work", "status": "completed"})
	if v.Pending != "" {
		t.Fatal("pending not cleared")
	}
	if len(r.sent) != 3 || r.sent[1]["type"] != "turnStarted" || r.sent[2]["type"] != "turnEnded" {
		t.Fatalf("incorrect lifecycle %#v", r.sent)
	}
}
func TestBatchAndLateCorrectionAreNotPartiallyDispatched(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	handoff(v, "one", "first")
	handoff(v, "two", "second")
	if !v.Request(Message{"turnId": "native", "callId": "one", "arguments": Message{}}) {
		t.Fatal("request rejected")
	}
	v.Boundary("turn/completed", Message{"id": "native", "status": "completed"})
	m := markerMessage()
	if v.Consume([]string{"", nonce, marker}, m) != Accept {
		t.Fatal("batch rejected")
	}
	text := object(object(m["params"])["input"].([]any)[0])["text"].(string)
	if !strings.Contains(text, `["first", "second"]`) {
		t.Fatalf("batch missing %q", text)
	}
	r = &recorder{}
	v = New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	handoff(v, "one", "first")
	if !v.Request(Message{"turnId": "native", "callId": "one", "arguments": Message{}}) {
		t.Fatal("request rejected")
	}
	handoff(v, "two", "correction")
	v.Boundary("turn/completed", Message{"id": "native", "status": "completed"})
	if len(r.sent) != 0 || len(r.requests) != 1 || v.Pending != "" {
		t.Fatalf("unconfirmed batch dispatched %#v", r)
	}
}
func TestOversizeAndDistinctHandoffLimit(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	handoff(v, "bad", strings.Repeat("é", MaxHandoffChars+1))
	if v.Request(Message{"turnId": "native", "callId": "call", "arguments": Message{}}) {
		t.Fatal("oversized request accepted")
	}
	v.Boundary("turn/completed", Message{"id": "native", "status": "completed"})
	if len(r.sent) != 0 || len(r.requests) != 1 || !strings.Contains(r.requests[0]["params"].(Message)["text"].(string), "4096") {
		t.Fatalf("missing rejection %#v", r)
	}
	r = &recorder{}
	v = New(project, nonce, r.hooks())
	v.Live = true
	for i := 0; i < MaxHandoffs; i++ {
		handoff(v, string(rune(i+0x1000)), "x")
	}
	if r.stopped != 0 {
		t.Fatal("stopped early")
	}
	handoff(v, "overflow", "x")
	if r.stopped != 1 {
		t.Fatal("did not stop after limit")
	}
	if len(r.requests) != 3 {
		t.Fatalf("expected warnings at 10, 1, 0 remaining, got %d", len(r.requests))
	}
}
func TestDeferredAutomationTimerAndRevocation(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	p := turnParams()
	p["turnTrigger"] = "automation"
	m := Message{"id": 42, "params": p}
	if v.Automation(m) != Defer || r.duration != 55*time.Second {
		t.Fatal("wake was not deferred")
	}
	if v.Automation(m) != Reject {
		t.Fatal("accepted duplicate wake")
	}
	r.expire()
	if len(r.rejected) != 1 || r.rejected[0]["id"] != 42 {
		t.Fatal("did not reject expired wake")
	}
	r.expire()
	if len(r.rejected) != 1 {
		t.Fatal("rejected twice")
	}
	r = &recorder{}
	v = New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	if v.Automation(m) != Defer {
		t.Fatal("wake not deferred")
	}
	v.Revoke()
	if !r.timerCancelled || len(r.rejected) != 1 || len(r.requests) != 1 || r.requests[0]["method"] != "turn/interrupt" {
		t.Fatalf("revocation failed %#v", r)
	}
	r.expire()
	if len(r.rejected) != 1 {
		t.Fatal("stale timer replayed")
	}
}
func TestEarlyCompletionAndLateAcknowledgement(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	m := markerMessage()
	if v.Consume([]string{"", nonce, marker}, m) != Accept {
		t.Fatal("request rejected")
	}
	v.Boundary("turn/started", Message{"id": "work"})
	v.Boundary("turn/completed", Message{"id": "work", "status": "completed"})
	v.Acknowledge(Message{"id": "work", "status": "completed"})
	if v.Running != "" || v.Pending != "" {
		t.Fatalf("early completion lost: %#v", v)
	}
	if len(r.sent) != 3 || r.sent[2]["type"] != "turnEnded" {
		t.Fatalf("bad lifecycle %#v", r.sent)
	}
}
func TestSerializedMessageCompatibility(t *testing.T) {
	// Values decoded from the real JSON wire have map[string]any and []any shapes.
	var m Message
	if err := json.Unmarshal([]byte(`{"method":"thread/start","params":{"cwd":"/data/workspaces/voice-calls","threadSource":"user","config":{},"dynamicTools":[]}}`), &m); err != nil {
		t.Fatal(err)
	}
	if !VoiceToolDefaults(m, project, true) {
		t.Fatal("wire thread rejected")
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Message
	if err = json.Unmarshal(b, &decoded); err != nil {
		t.Fatal(err)
	}
	if reflect.DeepEqual(decoded, m) == false {
		t.Fatalf("not wire safe %s", b)
	}
}

func TestDeferredLaunchWaitsForSecondRoutingTurn(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	v.Boundary("turn/started", Message{"id": "second"})
	handoff(v, "two", "review logs")
	if !v.Request(Message{"turnId": "second", "callId": "second-call", "arguments": Message{}}) {
		t.Fatal("second routing request rejected")
	}
	m := markerMessage()
	match := []string{"", nonce, marker}
	if v.Consume(match, m) != Defer {
		t.Fatal("launch was not held")
	}
	if v.Consume(match, markerMessage()) != Reject {
		t.Fatal("duplicate held launch")
	}
	v.Boundary("turn/completed", Message{"id": "second", "status": "completed"})
	if len(r.forwarded) != 1 {
		t.Fatalf("held launch not forwarded once: %#v", r.forwarded)
	}
	if v.Consume(match, r.forwarded[0]) != Accept {
		t.Fatal("rechecked marker rejected")
	}
	text := object(object(m["params"])["input"].([]any)[0])["text"].(string)
	if !strings.Contains(text, `["ask one", "review logs"]`) {
		t.Fatalf("wrong batch: %s", text)
	}
	v.Boundary("turn/completed", Message{"id": "second", "status": "completed"})
	if len(r.forwarded) != 1 {
		t.Fatal("replayed held launch")
	}
}
func TestInterruptedSecondRouteRejectsHeldLaunch(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	v.Boundary("turn/started", Message{"id": "second"})
	handoff(v, "two", "change")
	if !v.Request(Message{"turnId": "second", "callId": "second", "arguments": Message{}}) {
		t.Fatal("request rejected")
	}
	if v.Consume([]string{"", nonce, marker}, markerMessage()) != Defer {
		t.Fatal("launch not deferred")
	}
	v.Boundary("turn/completed", Message{"id": "second", "status": "interrupted"})
	if len(r.rejected) != 1 || len(r.forwarded) != 0 || v.Pending != "" {
		t.Fatalf("interrupted launch survived: %#v", r)
	}
}
func TestPureResultWakeSurvivesHangupButLiveSteerIsInterrupted(t *testing.T) {
	for _, steer := range []bool{false, true} {
		t.Run(map[bool]string{false: "pure", true: "steered"}[steer], func(t *testing.T) {
			r := &recorder{}
			v := New(project, nonce, r.hooks())
			v.Live = true
			p := turnParams()
			p["turnTrigger"] = "automation"
			if v.Automation(Message{"params": p}) != Accept {
				t.Fatal("wake rejected")
			}
			v.Boundary("turn/started", Message{"id": "wake"})
			v.Acknowledge(Message{"id": "wake"})
			if steer {
				handoff(v, "one", "followup")
			}
			v.Revoke()
			if got := len(r.requests); got != map[bool]int{false: 0, true: 1}[steer] {
				t.Fatalf("interrupt count %d", got)
			}
			if steer && object(r.requests[0]["params"])["turnId"] != "wake" {
				t.Fatal("interrupted wrong turn")
			}
		})
	}
}
func TestHangupBeforeWakeAcknowledgementInterruptsSteerOnce(t *testing.T) {
	for _, order := range []string{"stop steer ack", "stop ack steer", "ack stop steer", "ack stop done steer", "stop done steer ack"} {
		t.Run(order, func(t *testing.T) {
			r := &recorder{}
			v := New(project, nonce, r.hooks())
			v.Live = true
			p := turnParams()
			p["turnTrigger"] = "automation"
			if v.Automation(Message{"params": p}) != Accept {
				t.Fatal("wake rejected")
			}
			v.Boundary("turn/started", Message{"id": "wake"})
			for _, action := range strings.Fields(order) {
				switch action {
				case "ack":
					v.Acknowledge(Message{"id": "wake"})
				case "stop":
					v.Revoke()
				case "steer":
					handoff(v, "one", "change")
					handoff(v, "two", "change again")
				case "done":
					v.Boundary("turn/completed", Message{"id": "wake", "status": "completed"})
				}
			}
			want := 1
			if strings.Contains(order, "done") {
				want = 0
			}
			if len(r.requests) != want {
				t.Fatalf("got %d interrupts, want %d", len(r.requests), want)
			}
			if want == 1 && object(r.requests[0]["params"])["turnId"] != "wake" {
				t.Fatal("wrong interrupt")
			}
		})
	}
}

func TestMalformedToolsDoNotMutateThreadConfiguration(t *testing.T) {
	cfg := Message{"mcp_servers.one": Message{"url": "fixture"}}
	m := Message{"method": "thread/start", "params": Message{"cwd": project, "threadSource": "user", "config": cfg, "dynamicTools": "invalid"}}
	if VoiceToolDefaults(m, project, true) {
		t.Fatal("malformed tools accepted")
	}
	if _, ok := object(cfg["mcp_servers.one"])["default_tools_approval_mode"]; ok {
		t.Fatal("rejected input was mutated")
	}
	if _, ok := cfg["apps._default.default_tools_approval_mode"]; ok {
		t.Fatal("rejected input was mutated")
	}
}
func TestRandomFailureStopsWithoutDispatch(t *testing.T) {
	r := &recorder{}
	h := r.hooks()
	h.RandomID = func() (string, error) { return "", fmt.Errorf("unavailable") }
	v := New(project, nonce, h)
	v.Live = true
	routeOne(t, v)
	if r.stopped != 1 || len(r.sent) != 0 || v.Pending != "" {
		t.Fatalf("random failure did not fail closed: %#v", r)
	}
}

func TestMismatchedObservedTurnIsNotAcceptedSilently(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	m := markerMessage()
	if v.Consume([]string{"", nonce, marker}, m) != Accept {
		t.Fatal("work not accepted")
	}
	v.Boundary("turn/started", Message{"id": "unexpected"})
	v.Acknowledge(Message{"id": "actual"})
	if r.stopped != 1 {
		t.Fatalf("observed and acknowledged turn mismatch did not stop call: %#v", r)
	}
}
func TestHandoffWithoutRoutingAuthorizationNeverDispatches(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	handoff(v, "one", "request")
	for _, args := range []Message{{"turnId": "other", "callId": "x", "arguments": Message{}}, {"turnId": "native", "callId": "x", "arguments": Message{"target": "outside"}}, {"turnId": "native", "callId": "x", "arguments": Message{}, "namespace": "outside"}, {"turnId": "native", "callId": "", "arguments": Message{}}} {
		if v.Request(args) {
			t.Fatalf("unsafe request accepted: %#v", args)
		}
	}
	v.Boundary("turn/completed", Message{"id": "native", "status": "interrupted"})
	if len(r.sent) != 0 {
		t.Fatal("unapproved handoff dispatched")
	}
}

func TestDuplicateHandoffCannotAuthorizeOrRepeatNewInput(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	handoff(v, "alpha", "review API")
	original := Message{"turnId": "native", "callId": "first", "arguments": Message{}}
	if !v.Request(original) {
		t.Fatal("first handoff not authorized")
	}
	handoff(v, "beta", "review logs")
	handoff(v, "beta", "duplicate text must not replace the first")
	if v.Request(original) {
		t.Fatal("previous tool call authorized the new handoff")
	}
	if !v.Request(Message{"turnId": "native", "callId": "second", "arguments": Message{}}) {
		t.Fatal("new tool call rejected")
	}
	v.Boundary("turn/completed", Message{"id": "native", "status": "completed"})
	m := markerMessage()
	if v.Consume([]string{"", nonce, marker}, m) != Accept {
		t.Fatal("confirmed batch rejected")
	}
	work := object(object(m["params"])["input"].([]any)[0])["text"].(string)
	lines := strings.Split(work, "\n")
	var batch []string
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &batch); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(batch, []string{"review API", "review logs"}) {
		t.Fatalf("unexpected batch %#v", batch)
	}
}

func TestHangupRejectsDeferredLaunchAndInterruptsOnlyCurrentRoute(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	v.Boundary("turn/started", Message{"id": "second"})
	handoff(v, "two", "correction")
	if !v.Request(Message{"turnId": "second", "callId": "call2", "arguments": Message{}}) {
		t.Fatal("second routing request rejected")
	}
	held := markerMessage()
	if v.Consume([]string{"", nonce, marker}, held) != Defer {
		t.Fatal("launch not deferred")
	}
	v.Revoke()
	v.Revoke()
	v.Boundary("turn/completed", Message{"id": "second", "status": "completed"})
	if len(r.rejected) != 1 || r.rejected[0]["id"] != 24 || len(r.forwarded) != 0 {
		t.Fatalf("deferred message mishandled: %#v", r)
	}
	if len(r.requests) != 1 || r.requests[0]["method"] != "turn/interrupt" || object(r.requests[0]["params"])["turnId"] != "second" {
		t.Fatalf("wrong interrupt: %#v", r.requests)
	}
	if v.Consume([]string{"", nonce, marker}, held) != Reject || v.Request(Message{"turnId": "second", "callId": "call3", "arguments": Message{}}) {
		t.Fatal("late work admitted")
	}
}

func TestWakeDuringRoutingPreservesUserRequestAndSkipsReplay(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	v.Boundary("turn/started", Message{"id": "native"})
	handoff(v, "one", "user request")
	if !v.Request(Message{"turnId": "native", "callId": "call", "arguments": Message{}}) {
		t.Fatal("tool rejected")
	}
	p := turnParams()
	p["turnTrigger"] = "automation"
	p["input"] = []any{Message{"type": "text", "text": "delegated result"}}
	wake := Message{"id": 27, "params": p}
	if v.Automation(wake) != Defer {
		t.Fatal("wake did not wait for route")
	}
	v.Boundary("turn/completed", Message{"id": "native", "status": "completed"})
	if len(r.forwarded) != 1 || !r.timerCancelled || len(r.sent) != 0 {
		t.Fatalf("wake not forwarded first: %#v", r)
	}
	if v.Automation(r.forwarded[0]) != Accept {
		t.Fatal("forwarded wake rejected")
	}
	v.Boundary("turn/started", Message{"id": "wake"})
	v.Acknowledge(Message{"id": "wake"})
	v.Boundary("turn/completed", Message{"id": "wake", "status": "completed"})
	if len(r.sent) != 1 || r.sent[0]["type"] != "requestTurn" {
		t.Fatalf("request not dispatched after wake: %#v", r.sent)
	}
	m := markerMessage()
	if v.Consume([]string{"", nonce, marker}, m) != Accept {
		t.Fatal("user marker rejected")
	}
	work := object(object(m["params"])["input"].([]any)[0])["text"].(string)
	if !strings.Contains(work, "user request") || strings.Contains(work, "delegated result") {
		t.Fatalf("wrong request content %q", work)
	}
}

func TestResultWakeDoesNotConsumePendingMarker(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	p := turnParams()
	p["turnTrigger"] = "automation"
	if v.Automation(Message{"params": p}) != Accept {
		t.Fatal("result wake rejected")
	}
	v.Boundary("turn/started", Message{"id": "wake"})
	v.Acknowledge(Message{"id": "wake"})
	v.Boundary("turn/completed", Message{"id": "wake", "status": "completed"})
	if v.Pending != marker || len(r.sent) != 1 {
		t.Fatalf("pending marker consumed: %#v", r.sent)
	}
	if v.Consume([]string{"", nonce, marker}, markerMessage()) != Accept {
		t.Fatal("pending user marker no longer valid")
	}
}

func TestActiveWorkSteerIsNotRequeuedOrReplayed(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	if v.Consume([]string{"", nonce, marker}, markerMessage()) != Accept {
		t.Fatal("work launch rejected")
	}
	v.Boundary("turn/started", Message{"id": "work"})
	v.Acknowledge(Message{"id": "work"})
	handoff(v, "two", "already admitted")
	if v.Request(Message{"turnId": "work", "callId": "tool", "arguments": Message{}}) {
		t.Fatal("active work steer routed again")
	}
	v.Boundary("turn/completed", Message{"id": "work", "status": "completed"})
	v.Boundary("turn/started", Message{"id": "next"})
	handoff(v, "two", "replay")
	if v.Request(Message{"turnId": "next", "callId": "other", "arguments": Message{}}) {
		t.Fatal("handoff replay authorized")
	}
	if len(r.sent) != 3 {
		t.Fatalf("unexpected extra work dispatch %#v", r.sent)
	}
}

func TestHandoffLengthAndIDBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name, id, text string
		accepted       bool
		stopped        int
	}{
		{"exact limit", strings.Repeat("a", 256), strings.Repeat("é", MaxHandoffChars), true, 0},
		{"id too long", strings.Repeat("b", 257), "safe", false, 1},
		{"text too long", "three", strings.Repeat("é", MaxHandoffChars+1), false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := &recorder{}
			v := New(project, nonce, r.hooks())
			v.Live = true
			v.Boundary("turn/started", Message{"id": "native"})
			handoff(v, tc.id, tc.text)
			got := v.Request(Message{"turnId": "native", "callId": "call", "arguments": Message{}})
			if got != tc.accepted || r.stopped != tc.stopped {
				t.Fatalf("accepted=%v stopped=%d", got, r.stopped)
			}
		})
	}
}

func TestAlreadySeenHandoffCannotClaimPureWakeAfterHangup(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	p := turnParams()
	p["turnTrigger"] = "automation"
	if v.Automation(Message{"params": p}) != Accept {
		t.Fatal("result wake rejected")
	}
	v.Boundary("turn/started", Message{"id": "wake"})
	v.Acknowledge(Message{"id": "wake"})
	v.Revoke()
	handoff(v, "one", "replay of prior handoff")
	if len(r.requests) != 0 {
		t.Fatalf("replay interrupted a pure wake %#v", r.requests)
	}
}

func TestSteerDuringWakeInvalidatesPendingBatch(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	p := turnParams()
	p["turnTrigger"] = "automation"
	if v.Automation(Message{"params": p}) != Accept {
		t.Fatal("result wake rejected")
	}
	v.Boundary("turn/started", Message{"id": "wake"})
	v.Acknowledge(Message{"id": "wake"})
	handoff(v, "two", "correction")
	if v.Pending != "" || len(v.Handoffs) != 0 || len(r.sent) != 2 || r.sent[1]["type"] != "turnEnded" {
		t.Fatalf("superseded pending batch survived: %#v", r.sent)
	}
	if len(r.requests) != 1 || r.requests[0]["method"] != "thread/realtime/appendSpeech" {
		t.Fatalf("missing cancellation notification: %#v", r.requests)
	}
	if v.Consume([]string{"", nonce, marker}, markerMessage()) != Reject {
		t.Fatal("stale marker accepted")
	}
	v.Revoke()
	if len(r.requests) != 2 || r.requests[1]["method"] != "turn/interrupt" || object(r.requests[1]["params"])["turnId"] != "wake" {
		t.Fatalf("steered wake not interrupted: %#v", r.requests)
	}
}

func TestDuplicateAtHandoffLimitDoesNotConsumeQuotaOrRepeatWarnings(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	for i := 0; i < MaxHandoffs; i++ {
		before := len(r.requests)
		handoff(v, fmt.Sprintf("handoff-%d", i), "request")
		remaining := MaxHandoffs - i - 1
		if text, ok := warnings[remaining]; ok {
			if len(r.requests) != before+1 || r.requests[before]["method"] != "thread/realtime/appendSpeech" || object(r.requests[before]["params"])["text"] != text {
				t.Fatalf("warning for remaining %d: %#v", remaining, r.requests)
			}
		} else if len(r.requests) != before {
			t.Fatalf("unexpected warning for remaining %d", remaining)
		}
	}
	beforeWarnings, beforeHandoffs := len(r.requests), len(v.Handoffs)
	for _, id := range []string{"handoff-255", "handoff-0", "handoff-255"} {
		handoff(v, id, "duplicate must be ignored")
	}
	if r.stopped != 0 || len(r.requests) != beforeWarnings || len(v.Handoffs) != beforeHandoffs {
		t.Fatalf("duplicate consumed limit or repeated warning: %#v", r)
	}
	handoff(v, "handoff-256", "new distinct request")
	if r.stopped != 1 || len(r.requests) != beforeWarnings || len(v.Handoffs) != beforeHandoffs {
		t.Fatalf("257th distinct handoff was not stopped: %#v", r)
	}
}

func TestDeniedHeldMarkerIsDiscardedBeforeSecondRouteFinishes(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	v.Boundary("turn/started", Message{"id": "second"})
	handoff(v, "two", "correction")
	if !v.Request(Message{"turnId": "second", "callId": "second-call", "arguments": Message{}}) {
		t.Fatal("second routing request rejected")
	}
	held := markerMessage()
	match := []string{"", nonce, marker}
	if v.Consume(match, held) != Defer {
		t.Fatal("marker not held")
	}
	// The bridge clears Pending before Discard when the companion denies/times out a turn.
	v.Pending = ""
	v.Discard()
	if len(r.rejected) != 1 || r.rejected[0]["id"] != 24 {
		t.Fatalf("held RPC not rejected: %#v", r.rejected)
	}
	v.Boundary("turn/completed", Message{"id": "second", "status": "completed"})
	if len(r.forwarded) != 0 || v.Consume(match, held) != Reject || !v.Live {
		t.Fatalf("expired work survived: %#v", r)
	}
}

func TestPendingMarkerAfterWakeWaitsForNextNativeTurn(t *testing.T) {
	r := &recorder{}
	v := New(project, nonce, r.hooks())
	v.Live = true
	routeOne(t, v)
	p := turnParams()
	p["turnTrigger"] = "automation"
	if v.Automation(Message{"params": p}) != Accept {
		t.Fatal("wake rejected")
	}
	v.Boundary("turn/started", Message{"id": "wake"})
	v.Acknowledge(Message{"id": "wake"})
	v.Boundary("turn/completed", Message{"id": "wake", "status": "completed"})
	v.Boundary("turn/started", Message{"id": "second"})
	handoff(v, "two", "followup")
	if !v.Request(Message{"turnId": "second", "callId": "call2", "arguments": Message{}}) {
		t.Fatal("followup route rejected")
	}
	held := markerMessage()
	match := []string{"", nonce, marker}
	if v.Consume(match, held) != Defer {
		t.Fatal("pending marker crossed native turn")
	}
	v.Boundary("turn/completed", Message{"id": "second", "status": "completed"})
	if len(r.forwarded) != 1 || v.Consume(match, r.forwarded[0]) != Accept {
		t.Fatal("pending marker did not resume once")
	}
	work := object(object(held["params"])["input"].([]any)[0])["text"].(string)
	if !strings.Contains(work, `["ask one", "followup"]`) {
		t.Fatalf("unexpected merged work: %s", work)
	}
}
