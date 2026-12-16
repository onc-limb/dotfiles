"""Tests for bin/agent-state: the transcript link it writes for the Orca Agent Board.

Each test runs the script with a temporary HOME and no WEZTERM_PANE, so nothing reaches the real state files.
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


if __name__ == "__main__":
    unittest.main()
