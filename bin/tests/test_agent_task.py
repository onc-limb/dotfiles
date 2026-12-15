"""Tests for bin/agent-task (starts a task's agent in a git worktree and writes its ledger entry).

Fake `git`, `orca`, `claude-auto` and `codex-auto` come first on PATH. The fake git records each
call and hands it to the real git, so the repositories in the temporary directory are real.
The fake orca and agents only record how they were called; nothing reaches Orca or an agent.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from datetime import datetime
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "agent-task"
REAL_GIT = shutil.which("git")

LEDGER_KEYS = {
    "paneKey",
    "terminalHandle",
    "root",
    "project",
    "slug",
    "name",
    "worktreePath",
    "branch",
    "agent",
    "createdAt",
}

# Every fake appends one JSON line to $FAKE_LOG_DIR/<name>.jsonl.
FAKE_RECORDER = textwrap.dedent(
    """\
    import json, os, sys
    def record(name, extra=None):
        entry = {"argv": sys.argv[1:], "cwd": os.getcwd(), "pid": os.getpid(),
                 "agentProfile": os.environ.get("AGENT_PROFILE")}
        entry.update(extra or {})
        with open(os.path.join(os.environ["FAKE_LOG_DIR"], name + ".jsonl"), "a") as log:
            log.write(json.dumps(entry) + "\\n")
    """
)

FAKE_GIT = FAKE_RECORDER + textwrap.dedent(
    """\
    record("git")
    real = os.environ["REAL_GIT"]
    os.execv(real, [real, *sys.argv[1:]])
    """
)

FAKE_ORCA = FAKE_RECORDER + textwrap.dedent(
    """\
    ledger_dir = os.environ.get("FAKE_EXPECT_LEDGER_DIR", "")
    listing = sorted(os.listdir(ledger_dir)) if ledger_dir and os.path.isdir(ledger_dir) else None
    record("orca", {"ledgerListing": listing})
    sys.exit(int(os.environ.get("FAKE_ORCA_EXIT", "0")))
    """
)

# Like orca above, the agents record whether the ledger was already written and what the ledger directory held.
FAKE_AGENT = FAKE_RECORDER + textwrap.dedent(
    """\
    ledger_dir = os.environ.get("FAKE_EXPECT_LEDGER_DIR", "")
    listing = sorted(os.listdir(ledger_dir)) if ledger_dir and os.path.isdir(ledger_dir) else None
    record(os.path.basename(sys.argv[0]), {"ledgerListing": listing})
    sys.exit(0)
    """
)


def git(*args, cwd=None):
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Example",
        "GIT_AUTHOR_EMAIL": "example@example.com",
        "GIT_COMMITTER_NAME": "Example",
        "GIT_COMMITTER_EMAIL": "example@example.com",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    return subprocess.run(
        [REAL_GIT, *args], cwd=cwd, env=env, check=True, capture_output=True, text=True
    ).stdout.strip()


class AgentTaskCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.root = self.tmp / "example-root"
        self.projects = self.root / "projects"
        self.projects.mkdir(parents=True)
        self.project = self.projects / "example-project"
        self.worktrees = self.root / "worktrees"
        self.ledger_dir = self.tmp / "ledger"
        self.logs = self.tmp / "logs"
        self.logs.mkdir()
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        for name, body in (
            ("git", FAKE_GIT),
            ("orca", FAKE_ORCA),
            ("claude-auto", FAKE_AGENT),
            ("codex-auto", FAKE_AGENT),
        ):
            path = bin_dir / name
            path.write_text(f"#!{sys.executable}\n" + body)
            path.chmod(0o755)
        base_env = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith("ORCA_")
            and key not in ("AGENT_PROFILE", "AGENT_BOARD_LEDGER_DIR")
        }
        self.env = {
            **base_env,
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "HOME": str(self.home),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "REAL_GIT": REAL_GIT,
            "FAKE_LOG_DIR": str(self.logs),
            "FAKE_EXPECT_LEDGER_DIR": str(self.ledger_dir),
            "ORCA_AGENT_PANE": "tab-1:leaf-2",
            "ORCA_TERMINAL_HANDLE": "term_x",
            "ORCA_WORKTREE_ID": f"repo-1::{self.root}",
            "AGENT_BOARD_LEDGER_DIR": str(self.ledger_dir),
        }

    # --- fixtures -------------------------------------------------------------

    def make_clone(self):
        """example-project as a clone whose origin/HEAD points at origin/main."""
        upstream = self.tmp / "upstream"
        git("init", "-q", "-b", "main", str(upstream))
        (upstream / "README.md").write_text("example\n")
        git("add", "README.md", cwd=upstream)
        git("commit", "-q", "-m", "init", cwd=upstream)
        git("clone", "-q", str(upstream), str(self.project))
        return upstream

    def make_local_repo(self):
        """example-project as a repository without a remote (no origin/HEAD)."""
        git("init", "-q", "-b", "trunk", str(self.project))
        (self.project / "README.md").write_text("example\n")
        git("add", "README.md", cwd=self.project)
        git("commit", "-q", "-m", "init", cwd=self.project)

    def worktree_path(self, slug="login-fix"):
        return self.worktrees / "example-project" / slug

    # --- running and reading records -----------------------------------------

    def run_task(self, *args, env=None):
        proc = subprocess.Popen(
            [sys.executable, str(SCRIPT), *args],
            env=env or self.env,
            cwd=self.tmp,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        stdout, stderr = proc.communicate(timeout=60)
        self.last_pid = proc.pid
        return subprocess.CompletedProcess(proc.args, proc.returncode, stdout, stderr)

    def records(self, name):
        path = self.logs / f"{name}.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line]

    def worktree_adds(self):
        return [r["argv"] for r in self.records("git") if "worktree" in r["argv"] and "add" in r["argv"]]

    def read_ledger(self, directory=None, name="tab-1-leaf-2.json"):
        return json.loads(((directory or self.ledger_dir) / name).read_text())

    def assert_launched(self, result, agent="claude-auto"):
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.records(agent)
        self.assertEqual(len(calls), 1, f"{agent} should be started once")
        return calls[0]


class Refuse(AgentTaskCase):
    """AC-1: bad environment or arguments stop before anything is created."""

    PROJECT_NOT_GIT_CHECKOUT = "not a git checkout"

    def assert_refused(self, result, reason):
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(reason, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertFalse(self.worktrees.exists(), "worktrees/ must not be created")
        self.assertFalse(self.ledger_dir.exists(), "the ledger directory must not be created")
        self.assertFalse((self.home / ".local").exists(), "the default ledger directory must not be created")
        self.assertEqual(self.worktree_adds(), [])
        self.assertEqual(self.records("orca"), [])
        self.assertEqual(self.records("claude-auto"), [])
        self.assertEqual(self.records("codex-auto"), [])

    def test_refuses_when_each_orca_variable_is_missing(self):
        self.make_clone()
        for key in ("ORCA_AGENT_PANE", "ORCA_TERMINAL_HANDLE", "ORCA_WORKTREE_ID"):
            with self.subTest(missing=key):
                env = {k: v for k, v in self.env.items() if k != key}
                result = self.run_task("example-project", "login-fix", env=env)
                self.assert_refused(result, key)

    def test_refuses_a_malformed_worktree_id(self):
        self.make_clone()
        for workspace in ("repo-1", "repo-1::relative/path", f"::{self.root}"):
            with self.subTest(workspace=workspace):
                result = self.run_task(
                    "example-project", "login-fix", env={**self.env, "ORCA_WORKTREE_ID": workspace}
                )
                self.assert_refused(result, "ORCA_WORKTREE_ID")

    def test_refuses_slugs_outside_lowercase_digits_and_hyphens(self):
        self.make_clone()
        for slug in ("Login_Fix", "login/fix", "login fix", "login.fix", "", "-bad", "--force"):
            with self.subTest(slug=slug):
                # "--" lets a slug that looks like an option reach the check, as git would get it.
                self.assert_refused(self.run_task("example-project", "--", slug), "slug")

    def test_accepts_lowercase_digits_and_hyphens_in_the_slug(self):
        self.make_clone()
        result = self.run_task("example-project", "login-fix-2")
        self.assert_launched(result)
        self.assertTrue(self.worktree_path("login-fix-2").is_dir())

    def test_refuses_a_project_that_does_not_exist(self):
        self.assert_refused(self.run_task("example-project", "login-fix"), self.PROJECT_NOT_GIT_CHECKOUT)

    def test_refuses_a_project_directory_that_is_not_a_git_repository(self):
        self.project.mkdir()
        self.assert_refused(self.run_task("example-project", "login-fix"), self.PROJECT_NOT_GIT_CHECKOUT)

    def test_refuses_a_project_that_is_not_one_path_element(self):
        self.make_clone()
        for project in ("../projects/example-project", ".", "..", "projects/example-project"):
            with self.subTest(project=project):
                self.assert_refused(self.run_task(project, "login-fix"), "single directory name")

    def test_refuses_a_pane_key_with_a_slash(self):
        self.make_clone()
        env = {**self.env, "ORCA_AGENT_PANE": "tab-1/../leaf-2"}
        self.assert_refused(self.run_task("example-project", "login-fix", env=env), "must not contain a slash")

    def test_refuses_a_git_option_as_the_base(self):
        self.make_clone()
        result = self.run_task("example-project", "login-fix", "--base=--detach")
        self.assert_refused(result, "--base")

class Worktree(AgentTaskCase):
    """AC-2: create with -b, reuse, use an existing branch, default base, no Orca workspace."""

    def test_creates_the_worktree_with_a_new_branch_from_origin_head(self):
        self.make_clone()
        result = self.run_task("example-project", "login-fix")
        self.assert_launched(result)
        path = self.worktree_path()
        self.assertEqual(
            self.worktree_adds(),
            [["-C", str(self.project), "worktree", "add", "--no-track", "-b", "login-fix", str(path), "origin/main"]],
        )
        self.assertEqual(git("branch", "--show-current", cwd=path), "login-fix")
        upstream = subprocess.run(["git", "rev-parse", "--abbrev-ref", "@{upstream}"], cwd=path,
                                  capture_output=True, text=True)
        self.assertNotEqual(upstream.returncode, 0, "the new branch must not track origin/main")

    def test_falls_back_to_head_without_origin_head(self):
        self.make_local_repo()
        result = self.run_task("example-project", "login-fix")
        self.assert_launched(result)
        self.assertEqual(
            self.worktree_adds(),
            [["-C", str(self.project), "worktree", "add", "--no-track", "-b", "login-fix", str(self.worktree_path()), "HEAD"]],
        )

    def test_uses_the_base_option(self):
        self.make_local_repo()
        git("branch", "release", cwd=self.project)
        result = self.run_task("example-project", "login-fix", "--base", "release")
        self.assert_launched(result)
        self.assertEqual(self.worktree_adds()[0][-1], "release")
        self.assertIn("-b", self.worktree_adds()[0])

    def test_uses_an_existing_branch_without_minus_b(self):
        self.make_clone()
        git("branch", "login-fix", cwd=self.project)
        result = self.run_task("example-project", "login-fix")
        self.assert_launched(result)
        adds = self.worktree_adds()
        self.assertEqual(len(adds), 1)
        self.assertNotIn("-b", adds[0])
        self.assertEqual(adds[0][:4], ["-C", str(self.project), "worktree", "add"])
        self.assertIn(str(self.worktree_path()), adds[0])
        self.assertIn("login-fix", adds[0][adds[0].index(str(self.worktree_path())) + 1 :])
        self.assertEqual(git("branch", "--show-current", cwd=self.worktree_path()), "login-fix")

    def test_reuses_an_existing_worktree_without_adding(self):
        self.make_clone()
        path = self.worktree_path()
        path.parent.mkdir(parents=True)
        git("-C", str(self.project), "worktree", "add", "-q", "-b", "login-fix", str(path), "origin/main")
        result = self.run_task("example-project", "login-fix")
        call = self.assert_launched(result)
        self.assertEqual(self.worktree_adds(), [])
        self.assertEqual(os.path.realpath(call["cwd"]), os.path.realpath(path))

    def test_does_not_launch_in_an_unrelated_checkout_at_the_task_path(self):
        self.make_clone()
        git("init", "-q", "-b", "login-fix", str(self.worktree_path()))
        result = self.run_task("example-project", "login-fix")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("project worktree", result.stderr)
        self.assertEqual(self.worktree_adds(), [])
        self.assertFalse(self.ledger_dir.exists())
        self.assertEqual(self.records("orca"), [])
        self.assertEqual(self.records("claude-auto"), [])

    def test_does_not_create_an_orca_workspace(self):
        self.make_clone()
        self.assert_launched(self.run_task("example-project", "login-fix", "--name", "Login fix"))
        orca_calls = [r["argv"] for r in self.records("orca")]
        self.assertTrue(orca_calls)
        self.assertTrue(all(argv[:2] == ["terminal", "rename"] for argv in orca_calls), orca_calls)


class Ledger(AgentTaskCase):
    """AC-3: one ledger entry, its place, name and contents, written atomically before the launch."""

    def test_writes_all_fields_named_after_the_pane_key(self):
        self.make_clone()
        call = self.assert_launched(self.run_task("example-project", "login-fix", "--name", "Login fix"))
        self.assertEqual(sorted(os.listdir(self.ledger_dir)), ["tab-1-leaf-2.json"])
        ledger = self.read_ledger()
        self.assertEqual(set(ledger), LEDGER_KEYS)
        self.assertEqual(ledger["paneKey"], "tab-1:leaf-2")
        self.assertEqual(ledger["terminalHandle"], "term_x")
        self.assertEqual(ledger["root"], str(self.root))
        self.assertEqual(ledger["project"], "example-project")
        self.assertEqual(ledger["slug"], "login-fix")
        self.assertEqual(ledger["name"], "Login fix")
        self.assertEqual(ledger["worktreePath"], str(self.worktree_path()))
        self.assertEqual(ledger["branch"], "login-fix")
        self.assertEqual(ledger["agent"], "claude")
        self.assertIsInstance(datetime.fromisoformat(ledger["createdAt"]), datetime)
        # Written before the agent started, with no temporary file left behind.
        self.assertEqual(call["ledgerListing"], ["tab-1-leaf-2.json"])

    def test_name_defaults_to_the_slug_and_agent_records_codex(self):
        self.make_clone()
        self.assert_launched(self.run_task("example-project", "login-fix", "--agent", "codex"), "codex-auto")
        ledger = self.read_ledger()
        self.assertEqual(ledger["name"], "login-fix")
        self.assertEqual(ledger["agent"], "codex")

    def test_default_directory_is_under_home_local_state(self):
        self.make_clone()
        default_dir = self.home / ".local" / "state" / "agent-board" / "tasks"
        for label, env in (
            ("unset", {k: v for k, v in self.env.items() if k != "AGENT_BOARD_LEDGER_DIR"}),
            ("empty", {**self.env, "AGENT_BOARD_LEDGER_DIR": ""}),
        ):
            with self.subTest(variable=label):
                shutil.rmtree(default_dir, ignore_errors=True)
                result = self.run_task("example-project", "login-fix", env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(sorted(os.listdir(default_dir)), ["tab-1-leaf-2.json"])
                self.assertEqual(self.read_ledger(default_dir)["paneKey"], "tab-1:leaf-2")
        self.assertFalse(self.ledger_dir.exists())

    def test_replaces_the_same_pane_by_rename_and_keeps_other_panes(self):
        self.make_clone()
        self.ledger_dir.mkdir()
        other = self.ledger_dir / "tab-1-leaf-1.json"
        other_text = json.dumps({"paneKey": "tab-1:leaf-1", "name": "other"})
        other.write_text(other_text)
        same = self.ledger_dir / "tab-1-leaf-2.json"
        same.write_text(json.dumps({"paneKey": "tab-1:leaf-2", "name": "old"}))
        old_inode = same.stat().st_ino
        self.assert_launched(self.run_task("example-project", "login-fix"))
        self.assertEqual(other.read_text(), other_text)
        self.assertEqual(self.read_ledger()["name"], "login-fix")
        # A rename puts a new file in place; writing into the old file would keep its inode.
        self.assertNotEqual(same.stat().st_ino, old_inode)
        self.assertEqual(sorted(os.listdir(self.ledger_dir)), ["tab-1-leaf-1.json", "tab-1-leaf-2.json"])


class Launch(AgentTaskCase):
    """AC-4: rename the tab (failure is fine), then exec the agent in the worktree."""

    def test_renames_the_terminal_after_writing_the_ledger(self):
        self.make_clone()
        self.assert_launched(self.run_task("example-project", "login-fix", "--name", "Login fix"))
        self.assertEqual(
            [r["argv"] for r in self.records("orca")],
            [["terminal", "rename", "--terminal", "term_x", "--title", "Login fix"]],
        )
        self.assertEqual(self.records("orca")[0]["ledgerListing"], ["tab-1-leaf-2.json"])

    def test_rename_failure_does_not_stop_the_launch(self):
        self.make_clone()
        env = {**self.env, "FAKE_ORCA_EXIT": "1"}
        result = self.run_task("example-project", "login-fix", env=env)
        self.assert_launched(result)
        self.assertEqual(len(self.records("orca")), 1)

    def test_missing_orca_command_does_not_stop_the_launch(self):
        self.make_clone()
        (self.tmp / "bin" / "orca").unlink()
        bare_path = f"{self.tmp / 'bin'}:/usr/bin:/bin"
        env = {**self.env, "PATH": bare_path}
        self.assert_launched(self.run_task("example-project", "login-fix", env=env))

    def test_execs_claude_auto_in_the_worktree_without_arguments(self):
        self.make_clone()
        call = self.assert_launched(self.run_task("example-project", "login-fix"))
        self.assertEqual(call["argv"], [])
        self.assertEqual(os.path.realpath(call["cwd"]), os.path.realpath(self.worktree_path()))
        # exec keeps the process: the agent runs as the process that was started.
        self.assertEqual(call["pid"], self.last_pid)
        self.assertIsNone(call["agentProfile"])
        self.assertEqual(self.records("codex-auto"), [])

    def test_codex_runs_codex_auto(self):
        self.make_clone()
        call = self.assert_launched(self.run_task("example-project", "login-fix", "--agent", "codex"), "codex-auto")
        self.assertEqual(os.path.realpath(call["cwd"]), os.path.realpath(self.worktree_path()))
        self.assertEqual(self.records("claude-auto"), [])

    def test_prompt_is_the_first_argument_without_a_shell(self):
        self.make_clone()
        prompt = "fix the login; echo $HOME && 'quoted' \"double\""
        call = self.assert_launched(self.run_task("example-project", "login-fix", "--prompt", prompt))
        self.assertEqual(call["argv"], [prompt])

    def test_unknown_agent_is_refused(self):
        self.make_clone()
        result = self.run_task("example-project", "login-fix", "--agent", "other")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.worktrees.exists())
        self.assertFalse(self.ledger_dir.exists())


if __name__ == "__main__":
    unittest.main()
