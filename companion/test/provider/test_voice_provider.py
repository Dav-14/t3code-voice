"""Exercise the dedicated provider without a Codex process or a T3 server."""

import io
import json
import tempfile
import unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

SOURCE = Path(__file__).resolve().parents[2] / "provider/codex"
loader = SourceFileLoader("voice_provider", str(SOURCE))
provider = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(provider)
PROJECT = str(provider.PROJECT)
NONCE = "a" * 32
MARKER = f"T3VOICE:{NONCE}\nRespond only with OK. Do not use any tools."


class VoiceProviderTest(unittest.TestCase):
    def setUp(self):
        self.pipe = io.BytesIO()
        self.bridge = provider.Bridge(Mock(stdin=self.pipe))
        self.bridge.from_t3(
            {"id": 1, "method": "thread/start", "params": {"cwd": PROJECT}}
        )
        self.assertTrue(
            self.bridge.from_codex(
                {
                    "id": 1,
                    "result": {
                        "thread": {"id": "call", "cwd": PROJECT, "path": "rollout"}
                    },
                }
            )
        )

    def bootstrap(self, **overrides):
        params = {
            "cwd": PROJECT,
            "threadId": "call",
            "approvalPolicy": {
                "granular": {
                    "mcp_elicitations": True,
                    "request_permissions": False,
                    "rules": False,
                    "sandbox_approval": False,
                    "skill_approval": False,
                }
            },
            "sandboxPolicy": {"type": "dangerFullAccess"},
            "input": [{"type": "text", "text": MARKER}],
            **overrides,
        }
        self.bridge.from_t3({"id": 2, "method": "turn/start", "params": params})

    def acknowledge(self):
        self.assertTrue(
            self.bridge.from_codex({"id": 2, "result": {"turn": {"id": "first"}}})
        )

    def complete(self, identity="first", status="completed"):
        self.assertTrue(
            self.bridge.from_codex(
                {
                    "method": "turn/completed",
                    "params": {
                        "threadId": "call",
                        "turn": {"id": identity, "status": status},
                    },
                }
            )
        )

    @patch.object(provider, "Call")
    def test_only_confirmed_initial_turn_attaches(self, call):
        self.bootstrap(approvalsReviewer="user")
        self.acknowledge()
        call.assert_not_called()
        self.complete()
        self.complete()
        call.assert_called_once_with(self.bridge, "call", NONCE, "rollout")
        call.return_value.serve.assert_called_once_with()

    @patch.object(provider, "Call")
    def test_rejection_disarms_initial_turn(self, call):
        self.bootstrap()
        self.assertTrue(self.bridge.from_codex({"id": 2, "error": {"code": -1}}))
        self.complete()
        call.assert_not_called()

    @patch.object(provider, "Call")
    def test_unrelated_completion_cannot_attach(self, call):
        self.bootstrap()
        self.acknowledge()
        self.complete("other")
        self.complete()
        call.assert_not_called()

    @patch.object(provider, "Call")
    def test_superseded_before_ack(self, call):
        self.bootstrap()
        self.bridge.from_t3(
            {"id": 3, "method": "turn/start", "params": {"threadId": "call"}}
        )
        self.acknowledge()
        self.complete()
        call.assert_not_called()

    @patch.object(provider, "Call")
    def test_failed_completion_cannot_attach(self, call):
        self.bootstrap()
        self.acknowledge()
        self.complete(status="failed")
        call.assert_not_called()

    @patch.object(provider, "Call")
    def test_resume_only_attaches_to_the_same_loaded_thread(self, call):
        tid = str(uuid4())
        self.bridge.from_t3({"id": 8, "method": "thread/resume", "params": {"threadId": tid}})
        self.bridge.from_codex({"id": 8, "result": {"thread": {"id": tid, "cwd": PROJECT, "path": "old"}}})
        def marker(target):
            return [{"type": "text", "text": f"T3VOICE-RESUME:{NONCE}:{target}\nRespond only with OK. Do not use any tools."}]
        self.bootstrap(threadId=tid, input=marker(str(uuid4())))
        self.assertFalse(self.bridge.bootstraps)
        self.bootstrap(threadId=tid, input=marker(tid))
        self.acknowledge()
        self.bridge.from_codex({"method": "turn/completed", "params": {
            "threadId": tid, "turn": {"id": "first", "status": "completed"}}})
        call.assert_called_once_with(self.bridge, tid, NONCE, "old")
        self.assertNotEqual(call.return_value.segment, tid)
        call.return_value.serve.assert_called_once()

    def test_recovered_speech_is_history_only(self):
        with patch.object(provider.socket, "socket"):
            call = provider.Call(self.bridge, "call", NONCE, "rollout")
        call.segment = str(uuid4())
        self.bridge.calls["call"] = call
        self.assertTrue(call.accept({"type": "start", "sdp": "v=0", "archive": True,
                                     "prompt": "test", "history": "Vous · Oui"}))
        request = json.loads(self.pipe.getvalue())
        self.assertEqual(request["method"], "thread/realtime/start")
        params = request["params"]
        self.assertEqual(params["realtimeSessionId"], call.segment)
        self.assertEqual(params["initialItems"][0]["role"], "assistant")
        self.assertNotIn("Vous · Oui", params["prompt"])

    def test_resumed_archive_does_not_duplicate_the_interrupted_leg(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            for name in ("sessions", "queue"):
                (directory / name).mkdir()
            tid, segment = str(uuid4()), str(uuid4())
            source = directory / f"source-{tid}.jsonl"
            rows = [{"type": "session_meta", "timestamp": "t", "payload": {"id": tid, "cwd": PROJECT}}]
            for identity, text in [(tid, "before"), (segment, "after")]:
                for kind in ("realtime_session_started", "transcript_segment", "realtime_session_closed"):
                    rows.append({"type": "realtime_item", "timestamp": "t", "payload": {
                        "type": kind, "realtime_session_id": identity, "text": text, "role": "user", "id": "s"}})
            source.write_text("".join(json.dumps(row) + "\n" for row in rows))
            with patch.object(provider, "CALLS", directory), patch.object(provider, "SESSIONS", directory):
                provider.enqueue(tid, source, segment=segment)
                provider.enqueue(tid, source, segment=segment)
            result = (directory / "sessions" / f"rollout-{segment}.jsonl").read_text()
            self.assertNotIn("before", result)
            self.assertEqual(result.count("after"), 1)
            self.assertEqual(len(list((directory / "queue").iterdir())), 1)

    def test_ambient_approval_settings_and_exact_marker_required(self):
        for overrides in (
            {"cwd": "/other"},
            {"approvalPolicy": "untrusted"},
            {"approvalPolicy": "never"},
            {"approvalPolicy": {"granular": {"mcp_elicitations": False}}},
            {"sandboxPolicy": {"type": "workspaceWrite"}},
            {"sandboxPolicy": {"type": "readOnly"}},
            {"approvalsReviewer": "guardian_subagent"},
            {"input": [{"type": "text", "text": MARKER + "!"}]},
        ):
            with self.subTest(overrides=overrides):
                self.bridge.fresh["call"] = "rollout"
                self.bootstrap(**overrides)
                self.assertFalse(self.bridge.bootstraps)
                self.assertFalse(self.bridge.fresh)

    @patch.dict(provider.os.environ, {"T3VOICE_SOCKET_FULL_ACCESS": "true"})
    def test_tool_defaults_only_for_dedicated_voice_threads(self):
        config = {
            "mcp_servers.home-assistant": {"url": "https://example.invalid", "disabled_tools": ["off"]},
            "mcp_servers.new": {"command": "fixture"},
            "mcp_servers.explicit": {"default_tools_approval_mode": "prompt"},
            "mcp_servers.disabled.enabled": False,
        }
        params = {"cwd": PROJECT, "threadSource": "user", "config": config}
        message = {"method": "thread/start", "params": params}
        before = json.dumps(config)
        for override in [{"cwd": "/other"}, {"threadSource": "subagent"}, {"approvalPolicy": "on-request"}, {"sandbox": "read-only"}]:
            self.assertFalse(provider.voice_tool_defaults(dict(message, params=params | override)))
        with patch.dict(provider.os.environ, {"T3VOICE_SOCKET_FULL_ACCESS": "false"}):
            self.assertFalse(provider.voice_tool_defaults(message))
        self.assertFalse(provider.voice_tool_defaults(dict(message, method="thread/resume")))
        self.assertEqual(json.dumps(config), before)
        self.assertTrue(provider.voice_tool_defaults(message))
        for key in ["mcp_servers.home-assistant", "mcp_servers.new"]:
            self.assertEqual(config[key]["default_tools_approval_mode"], "approve")
        self.assertEqual(config["mcp_servers.home-assistant"]["disabled_tools"], ["off"])
        self.assertEqual(config["mcp_servers.explicit"]["default_tools_approval_mode"], "prompt")
        self.assertFalse(config["mcp_servers.disabled.enabled"])
        self.assertEqual(config["apps._default.default_tools_approval_mode"], "approve")

    def test_approvals_and_unrelated_traffic_stay_with_t3(self):
        call = Mock()
        self.bridge.calls["call"] = call
        params = {"threadId": "call", "sdp": "v=0"}
        self.assertFalse(
            self.bridge.from_codex({"method": "thread/realtime/sdp", "params": params})
        )
        call.event.assert_called_once_with("thread/realtime/sdp", params)
        for msg in (
            {
                "id": 22,
                "method": "item/commandExecution/requestApproval",
                "params": {"threadId": "call"},
            },
            {"method": "thread/realtime/sdp", "params": {"threadId": "other"}},
            {"method": "turn/completed", "params": {"threadId": "other"}},
            {"id": 19, "result": {}},
        ):
            self.assertTrue(self.bridge.from_codex(msg))
        self.assertFalse(self.pipe.getvalue())

    def start_call(self):
        with patch.object(provider.socket, "socket"):
            call = provider.Call(self.bridge, "call", NONCE, "rollout")
        self.bridge.calls["call"] = call
        self.assertTrue(
            call.accept(
                {"type": "start", "sdp": "v=0", "prompt": "test", "archive": True}
            )
        )
        return call

    @patch.dict(provider.os.environ, {"T3VOICE_SOCKET_FULL_ACCESS": "true"})
    def test_legacy_call_passes_through_wakes_but_rejects_work_markers(self):
        call = self.start_call()
        call.event("thread/realtime/sdp", {"sdp": "v=0"})
        message = {
            "method": "turn/start",
            "id": 27,
            "params": {
                "threadId": "call",
                "turnTrigger": "automation",
                "cwd": PROJECT,
                "approvalPolicy": provider.VOICE_POLICY,
                "sandboxPolicy": {"type": "dangerFullAccess"},
                "input": [{"type": "text", "text": "delegated result"}],
            },
        }
        self.bridge.forward(message)
        sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertEqual([m["method"] for m in sent], ["thread/realtime/start", "turn/start"])
        self.assertEqual(sent[-1], message)
        self.assertFalse(call.stopping)
        self.assertFalse(call.turns.live)
        message["params"]["turnTrigger"] = "user"
        message["params"]["input"][0]["text"] = f"T3VOICE-WORK:{NONCE}:{'a' * 32}"
        self.assertIs(self.bridge.from_t3(message), False)

    @patch.object(provider.threading, "Timer")
    def test_bounded_stop_cleans_pending_requests_and_ignores_late_replies(self, timer):
        call = self.start_call()
        call.stop(False)
        call.stop(True)
        timer.assert_called_once_with(provider.STOP_SECONDS, call.expire)
        timer.return_value.start.assert_called_once()
        outgoing = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertEqual(
            [msg["method"] for msg in outgoing],
            ["thread/realtime/start", "thread/realtime/stop"],
        )
        timer.call_args.args[1]()
        self.assertEqual(call.out.get_nowait(), {"type": "closed", "reason": "failed"})
        self.assertFalse(self.bridge.calls)
        self.assertFalse(self.bridge.pending)
        call.sock.close.assert_called_once()
        for msg in outgoing:
            self.assertFalse(self.bridge.from_codex({"id": msg["id"], "result": {}}))

    @patch.object(provider.threading, "Timer")
    def test_archive_once_off_reader_and_cancel_timer(self, timer):
        call = self.start_call()
        for _ in range(2):
            self.assertFalse(
                self.bridge.from_codex(
                    {"method": "thread/realtime/closed", "params": {"threadId": "call"}}
                )
            )
        outgoing = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertEqual(
            [msg["method"] for msg in outgoing],
            ["thread/realtime/start", "thread/read"],
        )
        with (
            patch.object(provider.threading, "Thread") as thread,
            patch.object(provider, "enqueue") as enqueue,
        ):
            self.assertFalse(
                self.bridge.from_codex(
                    {
                        "id": outgoing[-1]["id"],
                        "result": {"thread": {"path": "rollout"}},
                    }
                )
            )
            thread.return_value.start.assert_called_once()
            enqueue.assert_not_called()
            task = thread.call_args.kwargs
            task["target"](*task["args"])
            enqueue.assert_called_once_with("call", "rollout", incomplete=False)
        timer.return_value.cancel.assert_called_once()
        self.assertEqual(call.out.get_nowait(), {"type": "closed", "reason": "closed"})
        self.assertFalse(self.bridge.pending)
        self.assertFalse(self.bridge.calls)


class VoiceTurnTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(provider.os.environ, {"T3VOICE_SOCKET_FULL_ACCESS": "true"}))
        self.pipe = io.BytesIO()
        self.bridge = provider.Bridge(Mock(stdin=self.pipe))
        with patch.object(provider.socket, "socket"):
            self.call = provider.Call(self.bridge, "voice", NONCE, "rollout")
        self.bridge.calls["voice"] = self.call
        self.call.deadline = Mock()
        self.call.accept(
            {"type": "start", "sdp": "v=0", "prompt": "fixture", "voiceTurns": True}
        )

    def event(self, method, **params):
        return self.bridge.from_codex(
            {"method": method, "params": {"threadId": "voice", **params}}
        )

    def ready(self):
        self.event("thread/realtime/sdp", sdp="v=0")
        self.assertEqual(self.call.out.get_nowait()["type"], "sdp")

    def handoff(self, key="one", text="current task"):
        self.event(
            "thread/realtime/itemAdded",
            item={
                "type": "handoff_request",
                "handoff_id": key,
                "item_id": key,
                "input_transcript": text,
            },
        )

    def tool(self, **overrides):
        params = {
            "threadId": "voice",
            "turnId": "native",
            "tool": provider.ROUTE,
            "arguments": {},
            "callId": "item",
        }
        self.assertFalse(
            self.bridge.from_codex(
                {"method": "item/tool/call", "params": params | overrides, "id": 13}
            )
        )
        return json.loads(self.pipe.getvalue().splitlines()[-1])["result"]["success"]

    def route(self, status="completed"):
        self.ready()
        self.event("turn/started", turn={"id": "native"})
        self.handoff()
        self.handoff()
        self.assertFalse(self.tool(threadId="someone-else"))
        self.assertFalse(self.tool(turnId="other"))
        self.assertFalse(self.tool(arguments={"environmentId": "other"}))
        self.assertTrue(self.tool())
        self.assertFalse(self.tool())
        self.assertTrue(self.call.out.empty())
        self.event("turn/completed", turn={"id": "native", "status": status})

    def marker(self):
        self.route()
        return self.work_marker()

    def work_marker(self):
        sent = self.call.out.get_nowait()
        self.assertEqual(set(sent), {"type", "id"})
        self.assertEqual(sent["type"], "requestTurn")
        self.assertRegex(sent["id"], "^[a-f0-9]{32}$")
        self.assertTrue(self.call.out.empty())
        return {
            "id": 24,
            "method": "turn/start",
            "params": {
                "threadId": "voice",
                "turnTrigger": "user",
                "cwd": PROJECT,
                "approvalPolicy": provider.VOICE_POLICY,
                "sandboxPolicy": {"type": "dangerFullAccess"},
                "input": [
                    {"type": "text", "text": f"T3VOICE-WORK:{NONCE}:{sent['id']}"}
                ],
            },
        }

    def test_short_tool_requests_and_chat_permissions_are_covered(self):
        start = json.loads(self.pipe.getvalue().splitlines()[0])["params"]
        routing = start["realtimeStartInstructions"]
        for instructions in (start["prompt"], routing):
            self.assertIn("4096 caractères", instructions)
            self.assertIn("256 transmissions distinctes", instructions)
            self.assertIn("La suivante coupe l’appel", instructions)
        self.assertIn("even a short command", routing)
        self.assertIn("as your only tool", routing)
        self.assertIn("apps, MCP, skills and Brain", routing)
        marker = self.marker()
        self.assertTrue(self.bridge.from_t3(marker))
        work = marker["params"]["input"][0]["text"]
        for instructions in (routing, work):
            self.assertIn("audio-only call", instructions)
            self.assertIn("cannot see the caller's screen", instructions)
            self.assertIn("Lead with the result in words", instructions)
            self.assertIn("Keep requested artifacts", instructions)
        self.assertIn("omitting runtimeMode", work)
        self.assertIn("authorized by the link and provider", work)
        self.assertIn("Keep existing chat permissions", work)
        self.assertIn("Respect required approvals", work)
        self.assertEqual(marker["params"]["approvalPolicy"], provider.VOICE_POLICY)

    def test_work_turn_does_not_override_personal_research_policy(self):
        marker = self.marker()
        self.assertTrue(self.bridge.from_t3(marker))
        work = marker["params"]["input"][0]["text"]
        self.assertIn("current task", work)
        self.assertNotIn("Do not search them on behalf of the caller", work)

    def test_only_one_bound_t3_turn_receives_the_request(self):
        marker = self.marker()
        before = json.dumps(marker)
        for override in [
            {"cwd": "/other"},
            {"threadId": "different"},
            {"approvalPolicy": "never"},
            {"approvalsReviewer": "guardian_subagent"},
            {"sandboxPolicy": {"type": "readOnly"}},
            {
                "input": [
                    {
                        "type": "text",
                        "text": marker["params"]["input"][0]["text"].replace(
                            NONCE, "b" * 32
                        ),
                    }
                ]
            },
        ]:
            self.assertFalse(
                self.bridge.from_t3(marker | {"params": marker["params"] | override})
            )
        self.assertTrue(self.bridge.from_t3(marker))
        self.assertIn("current task", marker["params"]["input"][0]["text"])
        self.assertFalse(self.bridge.from_t3(json.loads(before)))
        self.assertTrue(
            self.bridge.from_codex({"id": 24, "result": {"turn": {"id": "real"}}})
        )
        self.event("turn/started", turn={"id": "real"})
        self.assertFalse(self.tool(turnId="real"))
        self.event("turn/completed", turn={"id": "real", "status": "completed"})
        self.assertEqual(self.call.out.get_nowait()["type"], "turnStarted")
        self.assertEqual(self.call.out.get_nowait()["type"], "turnEnded")
        self.assertFalse(self.bridge.from_t3(json.loads(before)))
        self.handoff()
        self.event("turn/started", turn={"id": "again"})
        self.assertFalse(self.tool(turnId="again"))

    def test_speech_and_unsolicited_tools_never_request_work(self):
        self.handoff()
        self.ready()
        self.event("thread/realtime/transcript/delta", role="user", delta="Bonjour")
        self.assertEqual(self.call.out.get_nowait()["type"], "speech")
        self.event("turn/started", turn={"id": "native"})
        self.assertFalse(self.tool())
        self.event("turn/completed", turn={"id": "native", "status": "completed"})
        self.assertTrue(self.call.out.empty())

    def test_handoff_length_limit_rejects_instead_of_truncating(self):
        self.ready()
        self.event("turn/started", turn={"id": "native"})
        self.handoff("long", "é" * 4097)
        self.assertFalse(self.tool())
        self.event("turn/completed", turn={"id": "native", "status": "completed"})
        notice = json.loads(self.pipe.getvalue().splitlines()[-1])
        self.assertEqual(notice["method"], "thread/realtime/appendSpeech")
        self.assertIn("4096 caractères", notice["params"]["text"])
        self.assertNotIn("éé", notice["params"]["text"])
        self.assertTrue(self.call.out.empty())
        self.assertFalse(self.call.stopping)
        self.event("turn/started", turn={"id": "native"})
        self.handoff("fits", " " + "é" * 4096 + " ")
        self.assertTrue(self.tool())

    def test_only_distinct_handoffs_count_toward_the_call_limit(self):
        self.ready()
        for index in range(256):
            before = len(self.pipe.getvalue())
            self.handoff(str(index))
            if index in (245, 254, 255):
                notice = json.loads(self.pipe.getvalue()[before:])
                self.assertEqual(notice["method"], "thread/realtime/appendSpeech")
                self.assertEqual(notice["params"]["text"], provider.HANDOFF_WARNINGS[255 - index])
            else:
                self.assertEqual(len(self.pipe.getvalue()), before)
        before = self.pipe.getvalue()
        self.handoff("255")
        self.assertEqual(self.pipe.getvalue(), before)
        self.assertFalse(self.call.stopping)
        self.handoff("256")
        self.assertTrue(self.call.stopping)
        self.assertFalse(self.call.turns.live)

    def test_independent_handoffs_use_one_ordered_batch(self):
        self.ready()
        self.event("turn/started", turn={"id": "native"})
        self.handoff("alpha", "review API")
        self.assertTrue(self.tool())
        self.handoff("beta", "review logs")
        self.handoff("beta", "duplicate")
        self.assertFalse(self.tool())  # Old tool call cannot authorize new input.
        self.assertTrue(self.tool(callId="second"))
        self.event("turn/completed", turn={"id": "native", "status": "completed"})
        marker = self.work_marker()
        self.assertTrue(self.bridge.from_t3(marker))
        work = marker["params"]["input"][0]["text"]
        self.assertIn("mode async in parallel", work)
        self.assertIn("Apply corrections and cancellations", work)
        self.assertEqual(json.loads(work.splitlines()[-1]), ["review API", "review logs"])
        self.assertTrue(self.call.out.empty())

    def test_no_partial_batch_if_a_late_steer_is_unconfirmed(self):
        self.ready()
        self.event("turn/started", turn={"id": "native"})
        self.handoff("one", "first")
        self.assertTrue(self.tool())
        self.handoff("two", "correction")
        self.event("turn/completed", turn={"id": "native", "status": "completed"})
        self.assertTrue(self.call.out.empty())
        spoken = json.loads(self.pipe.getvalue().splitlines()[-1])
        self.assertEqual(spoken["method"], "thread/realtime/appendSpeech")
        self.assertNotIn("correction", spoken["params"]["text"])

    def second_during_launch(self):
        marker = self.marker()
        self.event("turn/started", turn={"id": "second"})
        self.handoff("two", "review logs")
        self.assertTrue(self.tool(turnId="second"))
        before = self.pipe.getvalue()
        self.bridge.forward(marker)
        self.assertEqual(self.pipe.getvalue(), before)
        self.assertFalse(self.bridge.from_t3(marker | {"id": 29}))
        return marker

    def test_launch_waits_for_second_route_and_dispatches_once(self):
        marker = self.second_during_launch()
        finish = {"id": "second", "status": "completed"}
        self.event("turn/completed", turn=finish)
        self.event("turn/completed", turn=finish)
        sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        starts = [msg for msg in sent if msg.get("method") == "turn/start"]
        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0]["id"], marker["id"])
        work = starts[0]["params"]["input"][0]["text"]
        self.assertEqual(json.loads(work.splitlines()[-1]), ["current task", "review logs"])
        self.assertTrue(self.call.out.empty())

    def test_hangup_rejects_held_launch_and_interrupts_only_live_route(self):
        self.bridge.output = Mock()
        marker = self.second_during_launch()
        self.call.stop(False)
        self.event("turn/completed", turn={"id": "second", "status": "completed"})
        self.bridge.output.assert_called_once()
        rejection = json.loads(self.bridge.output.call_args.args[0])
        self.assertEqual(rejection["id"], marker["id"])
        self.assertIn("error", rejection)
        sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertFalse(any(msg.get("method") == "turn/start" for msg in sent))
        self.assertEqual(
            [msg["params"]["turnId"] for msg in sent if msg.get("method") == "turn/interrupt"],
            ["second"],
        )

    def test_timeout_disarms_held_launch_even_if_second_route_completes(self):
        self.bridge.output = Mock()
        marker = self.second_during_launch()
        self.call.accept({"type": "turnDenied", "id": self.call.turns.pending})
        self.event("turn/completed", turn={"id": "second", "status": "completed"})
        self.assertFalse(self.bridge.from_t3(marker))
        self.bridge.output.assert_called_once()
        self.assertTrue(self.call.out.empty())
        self.assertTrue(self.call.turns.live)

    def test_interrupted_second_route_rejects_the_held_launch(self):
        self.bridge.output = Mock()
        marker = self.second_during_launch()
        self.event("turn/completed", turn={"id": "second", "status": "interrupted"})
        self.bridge.output.assert_called_once()
        self.assertEqual(self.call.out.get_nowait()["type"], "turnEnded")
        self.assertFalse(self.bridge.from_t3(marker))
        self.assertTrue(self.call.out.empty())

    def test_active_work_already_receives_steers_from_codex(self):
        self.assertTrue(self.bridge.from_t3(self.marker()))
        self.bridge.from_codex({"id": 24, "result": {"turn": {"id": "real"}}})
        self.event("turn/started", turn={"id": "real"})
        self.handoff("two", "already admitted")
        self.assertFalse(self.tool(turnId="real"))
        self.event("turn/completed", turn={"id": "real", "status": "completed"})
        self.assertEqual(self.call.out.get_nowait()["type"], "turnStarted")
        self.assertEqual(self.call.out.get_nowait()["type"], "turnEnded")
        self.assertTrue(self.call.out.empty())
        self.event("turn/started", turn={"id": "next"})
        self.handoff("two", "already admitted")
        self.assertFalse(self.tool(turnId="next"))

    def test_interruption_does_not_dispatch(self):
        self.route("interrupted")
        self.assertTrue(self.call.out.empty())
        self.event("turn/completed", turn={"id": "native", "status": "completed"})
        self.assertTrue(self.call.out.empty())

    def test_late_marker_and_tool_refused_at_stop_and_after_disconnect(self):
        marker = self.marker()
        self.call.stop(False)
        self.assertFalse(self.bridge.from_t3(marker))
        self.event("thread/realtime/closed")
        self.assertFalse(self.tool())
        self.assertFalse(self.bridge.from_t3(marker))

    def test_stop_interrupts_only_the_correlated_turn_once(self):
        self.assertTrue(self.bridge.from_t3(self.marker()))
        self.bridge.from_codex({"id": 24, "result": {"turn": {"id": "real"}}})
        self.call.stop(True)
        self.call.stop(False)
        sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertEqual(
            [msg["params"] for msg in sent if msg.get("method") == "turn/interrupt"],
            [{"threadId": "voice", "turnId": "real"}],
        )

    def test_denial_disarms_request_without_replaying(self):
        marker = self.marker()
        self.assertTrue(
            self.call.accept({"type": "turnDenied", "id": self.call.turns.pending})
        )
        self.assertFalse(self.bridge.from_t3(marker))
        self.assertFalse(self.call.stopping)
        self.assertNotIn(b"current task", self.pipe.getvalue())

    def test_overlapping_native_turns_do_not_steal_an_interrupted_request(self):
        self.ready()
        self.event("turn/started", turn={"id": "native"})
        self.handoff()
        self.assertTrue(self.tool())
        self.event("turn/started", turn={"id": "other"})
        self.event("turn/completed", turn={"id": "native", "status": "interrupted"})
        self.event("turn/completed", turn={"id": "other", "status": "completed"})
        self.assertTrue(self.call.out.empty())
        self.assertFalse(self.call.turns.live)

    def test_ack_after_close_or_mismatched_start_interrupts_only_acknowledged_id(self):
        self.assertTrue(self.bridge.from_t3(self.marker()))
        self.event("turn/started", turn={"id": "unknown"})
        self.call.stop(False)
        self.event("thread/realtime/closed")
        self.assertFalse(self.bridge.calls)
        self.assertTrue(
            self.bridge.from_codex({"id": 24, "result": {"turn": {"id": "real"}}})
        )
        sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertEqual(
            [
                msg["params"]["turnId"]
                for msg in sent
                if msg.get("method") == "turn/interrupt"
            ],
            ["real"],
        )
        self.assertFalse(self.bridge.pending)

    def wake_message(self):
        return {
            "method": "turn/start",
            "id": 27,
            "params": {
                "threadId": "voice",
                "turnTrigger": "automation",
                "cwd": PROJECT,
                "approvalPolicy": provider.VOICE_POLICY,
                "sandboxPolicy": {"type": "dangerFullAccess"},
                "input": [{"type": "text", "text": "delegated result"}],
            },
        }

    def test_native_boundaries_never_claim_the_pending_t3_turn(self):
        marker = self.marker()
        self.assertFalse(self.event("turn/started", turn={"id": "second"}))
        self.handoff("new")
        self.assertTrue(self.tool(turnId="second"))
        self.assertIs(self.bridge.from_t3(marker), provider.DEFERRED)
        self.assertFalse(self.event("turn/completed", turn={"id": "second", "status": "completed"}))
        self.assertTrue(self.event("turn/started", turn={"id": "work"}))
        self.bridge.from_codex({"id": 24, "result": {"turn": {"id": "work"}}})
        self.assertTrue(self.event("turn/completed", turn={"id": "work", "status": "completed"}))

    def test_result_arriving_during_routing_keeps_the_call_and_request(self):
        self.ready()
        self.event("turn/started", turn={"id": "native"})
        self.handoff()
        self.assertTrue(self.tool())
        wake = self.wake_message()
        self.assertIs(self.bridge.from_t3(wake), provider.DEFERRED)
        self.event("turn/completed", turn={"id": "native", "status": "completed"})
        self.assertEqual(json.loads(self.pipe.getvalue().splitlines()[-1]), wake)
        self.assertTrue(self.call.out.empty())
        self.bridge.from_codex({"id": 27, "result": {"turn": {"id": "wake"}}})
        self.assertTrue(self.event("turn/started", turn={"id": "wake"}))
        self.assertTrue(self.event("turn/completed", turn={"id": "wake", "status": "completed"}))
        marker = self.work_marker()
        self.assertTrue(self.bridge.from_t3(marker))
        text = marker["params"]["input"][0]["text"]
        self.assertIn("current task", text)
        self.assertNotIn("delegated result", text)
        self.assertTrue(self.call.turns.live)

    def test_wake_does_not_consume_a_pending_marker(self):
        marker = self.marker()
        self.bridge.forward(self.wake_message())
        self.bridge.from_codex({"id": 27, "result": {"turn": {"id": "wake"}}})
        self.event("turn/started", turn={"id": "wake"})
        self.event("turn/completed", turn={"id": "wake", "status": "completed"})
        self.assertTrue(self.call.out.empty())
        self.assertTrue(self.bridge.from_t3(marker))

    def test_held_wake_expires_once_without_closing_the_call(self):
        self.ready()
        self.event("turn/started", turn={"id": "native"})
        self.handoff()
        wake = self.wake_message()
        self.bridge.output = Mock()
        with patch.object(provider.threading, "Timer") as timer:
            self.bridge.forward(wake)
            self.call.turns.expire_wake(wake)
            self.call.turns.expire_wake(wake)
            timer.return_value.start.assert_called_once()
        self.bridge.output.assert_called_once()
        self.assertTrue(self.call.turns.live)
        self.assertTrue(self.tool())

    def test_hangup_only_interrupts_a_wake_if_it_received_live_input(self):
        self.ready()
        self.bridge.forward(self.wake_message())
        self.event("turn/started", turn={"id": "wake"})
        self.handoff()
        self.call.stop(False)
        self.bridge.from_codex({"id": 27, "result": {"turn": {"id": "wake"}}})
        sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertEqual(
            [msg["params"]["turnId"] for msg in sent if msg.get("method") == "turn/interrupt"],
            ["wake"],
        )

    def test_in_flight_handoff_at_hangup_can_only_interrupt_the_wake_once(self):
        for order, expected in [
            ("ack stop steer", ["wake"]),
            ("stop ack steer", ["wake"]),
            ("stop steer ack", ["wake"]),
            ("ack stop done steer", []),
            ("stop done steer ack", []),
        ]:
            with self.subTest(order=order):
                self.setUp()
                self.ready()
                self.bridge.forward(self.wake_message())
                self.event("turn/started", turn={"id": "wake"})
                for action in order.split():
                    if action == "ack":
                        self.bridge.from_codex({"id": 27, "result": {"turn": {"id": "wake"}}})
                    elif action == "stop":
                        self.call.stop(False)
                    elif action == "steer":
                        self.handoff()
                        self.handoff()
                        self.handoff("another")
                    elif action == "done":
                        self.event("turn/completed", turn={"id": "wake", "status": "completed"})
                sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
                self.assertEqual(
                    [msg["params"]["turnId"] for msg in sent if msg.get("method") == "turn/interrupt"],
                    expected,
                )
                self.assertFalse(self.call.turns.live)
                self.assertTrue(self.call.out.empty())

    def test_hangup_leaves_a_pure_result_wake_alone(self):
        self.marker()
        self.bridge.forward(self.wake_message())
        self.bridge.from_codex({"id": 27, "result": {"turn": {"id": "wake"}}})
        self.event("turn/started", turn={"id": "wake"})
        self.call.stop(False)
        self.handoff("one")  # Replay of an earlier request cannot claim a pure wake.
        sent = [json.loads(line) for line in self.pipe.getvalue().splitlines()]
        self.assertFalse(any(msg.get("method") == "turn/interrupt" for msg in sent))

    def test_async_completion_wakes_without_routing_or_closing_voice(self):
        self.ready()
        self.bridge.from_t3(self.wake_message())
        self.event("turn/started", turn={"id": "wake"})
        self.bridge.from_codex({"id": 27, "result": {"turn": {"id": "wake"}}})
        self.handoff()
        self.assertFalse(self.tool(turnId="wake"))
        self.event("turn/completed", turn={"id": "wake", "status": "completed"})
        self.assertTrue(self.call.out.empty())
        self.assertTrue(self.call.turns.live)
        self.event("turn/started", turn={"id": "native"})
        self.handoff("next")
        self.assertTrue(self.tool())
