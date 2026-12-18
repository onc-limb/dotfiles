"""Tests for bin/agent-state: where it records the transcript of an agent.

BoardTranscriptLinkTest covers the link it writes for the Orca Agent Board (no WEZTERM_PANE);
PaneTranscriptTest covers the transcript field of the WezTerm pane state file read by the Agent Board TUI
in ols's board/tui/ (a made-up WEZTERM_PANE). Each test runs the script with a temporary HOME and without
AGENT_HOME, so nothing reaches the real state files.
"""
import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "agent-state"


class BoardTranscriptLinkTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.links = Path(self.home.name) / ".local/state/agent-board/transcripts"

    def run_hook(self, payload, tool="claude", pane="tab-1:pane-1", **env):
        environ = {k: v for k, v in os.environ.items() if k not in ("WEZTERM_PANE", "ORCA_PANE_KEY", "CLAUDE_CODE_ENTRYPOINT")}
        environ.update(HOME=self.home.name, **env)
        if pane:
            environ["ORCA_PANE_KEY"] = pane
        subprocess.run([str(SCRIPT), "hook", tool], input=json.dumps(payload), text=True, env=environ, check=True,
                       capture_output=True)

    def link(self, pane="tab-1:pane-1"):
        path = self.links / (hashlib.sha256(pane.encode()).hexdigest()[:32] + ".json")
        return json.loads(path.read_text()) if path.exists() else None

    def payload(self, session="s-1", path="/tmp/example/s-1.jsonl", event="UserPromptSubmit"):
        return {"hook_event_name": event, "session_id": session, "transcript_path": path, "prompt": "hello"}

    def test_records_the_transcript_of_an_orca_pane(self):
        self.run_hook(self.payload())
        link = self.link()
        self.assertEqual(
            {k: link[k] for k in ("paneKey", "sessionId", "transcriptPath")},
            {"paneKey": "tab-1:pane-1", "sessionId": "s-1", "transcriptPath": "/tmp/example/s-1.jsonl"},
        )
        self.assertEqual(oct(os.stat(self.links).st_mode & 0o777), "0o700")
        files = list(self.links.iterdir())
        self.assertEqual(oct(os.stat(files[0]).st_mode & 0o777), "0o600")

    def test_a_new_session_in_the_pane_replaces_the_link(self):
        self.run_hook(self.payload())
        self.run_hook(self.payload(session="s-2", path="/tmp/example/s-2.jsonl", event="SessionStart"))
        self.assertEqual(self.link()["transcriptPath"], "/tmp/example/s-2.jsonl")

    def test_writes_nothing_outside_orca_or_for_other_agents(self):
        self.run_hook(self.payload(), pane=None)
        self.run_hook(self.payload(), tool="codex")
        self.run_hook(self.payload(), CLAUDE_CODE_ENTRYPOINT="sdk-cli")
        self.run_hook(self.payload(path="relative/s-1.jsonl"))
        self.assertFalse(self.links.exists() and any(self.links.iterdir()))


class PaneTranscriptTest(unittest.TestCase):
    PANE = "7"

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.state = Path(self.home.name) / ".local/state/agents" / f"{self.PANE}.json"
        self.links = Path(self.home.name) / ".local/state/agent-board/transcripts"

    def run_agent_state(self, args, payload, **env):
        hidden = ("WEZTERM_PANE", "ORCA_PANE_KEY", "ORCA_WORKTREE_ID", "CLAUDE_CODE_ENTRYPOINT", "AGENT_HOME")
        environ = {k: v for k, v in os.environ.items() if k not in hidden}
        environ.update(HOME=self.home.name, WEZTERM_PANE=self.PANE, **env)
        subprocess.run([str(SCRIPT), *args], input=json.dumps(payload), text=True, env=environ, check=True,
                       capture_output=True)

    def run_hook(self, payload, tool="claude", **env):
        self.run_agent_state(["hook", tool], payload, **env)

    def pane_state(self):
        return json.loads(self.state.read_text())

    def prompt(self, path="/tmp/example/s-1.jsonl", session="s-1"):
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": session, "prompt": "fix login"}
        if path is not None:
            payload["transcript_path"] = path
        return payload

    def test_claude_hook_writes_the_transcript_field(self):
        self.run_hook(self.prompt())
        data = self.pane_state()
        self.assertEqual(data["transcript"], "/tmp/example/s-1.jsonl")
        # the fields the state file already had are still written
        self.assertEqual((data["tool"], data["state"], data["task"], data["pane"]), ("claude", "working", "fix login", 7))

    def test_codex_hook_writes_the_transcript_field(self):
        self.run_hook(self.prompt(path="/tmp/example/rollout-1.jsonl"), tool="codex")
        self.run_hook({"hook_event_name": "PreToolUse", "session_id": "s-1",
                       "transcript_path": ["invalid"]}, tool="codex")
        data = self.pane_state()
        self.assertEqual(data["transcript"], "/tmp/example/rollout-1.jsonl")
        self.assertEqual(data["tool"], "codex")

    def test_a_hook_without_a_transcript_path_keeps_the_previous_value(self):
        self.run_hook(self.prompt())
        self.run_hook({"hook_event_name": "PreToolUse", "session_id": "s-1", "tool_name": "Bash",
                       "tool_input": {"command": "npm test"}})
        self.run_hook(self.prompt(path=""))
        self.run_hook(self.prompt(path=None))
        data = self.pane_state()
        self.assertEqual(data["transcript"], "/tmp/example/s-1.jsonl")
        self.assertEqual(data["state"], "working")

    def test_a_new_transcript_path_replaces_the_field(self):
        self.run_hook(self.prompt())
        self.run_hook(self.prompt(path="/tmp/example/s-2.jsonl", session="s-2"))
        self.assertEqual(self.pane_state()["transcript"], "/tmp/example/s-2.jsonl")

    def test_the_status_line_does_not_write_the_transcript_field(self):
        self.run_agent_state(["statusline"], {"session_id": "s-1", "transcript_path": "/tmp/example/s-1.jsonl",
                                              "model": {"display_name": "Example"}})
        data = self.pane_state()
        self.assertNotIn("transcript", data)
        self.assertEqual(data["model"], "Example")

    def test_a_wezterm_pane_writes_no_orca_link(self):
        self.run_hook(self.prompt())
        self.assertTrue(self.state.exists())
        self.assertFalse(self.links.exists() and any(self.links.iterdir()))


if __name__ == "__main__":
    unittest.main()
