"""Tests for the shape of the shared workflows in takt/common/workflows.

    python3 -m unittest discover -s takt/tests -p 'test_*.py'

The workflows are loaded with TAKT's own loader (tests/dump-workflow.mjs), so
the checks see what TAKT sees. Skipped when TAKT or node is not installed.
"""
from __future__ import annotations

import itertools
import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

import yaml

TAKT_DIR = Path(__file__).resolve().parents[1]
WORKFLOWS = TAKT_DIR / "common" / "workflows"


def installed_takt() -> Path | None:
    exe = shutil.which("takt", path="/opt/homebrew/bin:/usr/local/bin")
    if not exe:
        return None
    pkg = Path(exe).resolve().parents[1]
    return pkg if (pkg / "dist" / "infra" / "config" / "loaders" / "workflowResolver.js").exists() else None


def load(name: str) -> dict:
    result = subprocess.run(
        ["node", str(Path(__file__).with_name("dump-workflow.mjs")), str(installed_takt()), str(WORKFLOWS / f"{name}.yaml")],
        capture_output=True, text=True, check=True,
    )
    return json.loads(result.stdout)


def step(workflow: dict, name: str) -> dict:
    return next(s for s in workflow["steps"] if s["name"] == name)


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class PlanReview(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.core = load("agora-development-core")

    def test_plan_goes_through_the_review_before_tests(self):
        self.assertEqual(step(self.core, "plan")["next"], ["plan-review", "COMPLETE", "ABORT"])
        self.assertEqual(step(self.core, "plan-review")["next"], ["write_tests", "plan-revise", "ABORT"])

    def test_at_most_one_send_back(self):
        self.assertEqual(step(self.core, "plan-revise")["next"], ["plan-review-2", "ABORT"])
        # The second review cannot send the plan back again.
        self.assertEqual(step(self.core, "plan-review-2")["next"], ["write_tests", "ABORT"])

    def test_plan_climbs_the_ladder_on_its_second_visit(self):
        self.assertEqual(step(self.core, "plan")["promotion"], [{"at": 2}])

    def test_review_steps_are_routed_by_step_name(self):
        targets = yaml.safe_load((TAKT_DIR / "common" / "targets.yaml").read_text())["steps"]
        self.assertEqual(targets["plan-review"], "judge")
        self.assertEqual(targets["plan-review-2"], "judge")
        self.assertEqual(targets["plan-revise"], "planner-top")

    def test_peer_review_is_the_capped_fork(self):
        self.assertEqual(step(self.core, "peer-review")["call"], "./agora-peer-review.yaml")


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class FixRoundCap(unittest.TestCase):
    def test_single_monitor_that_can_only_stop(self):
        monitors = load("agora-peer-review")["loopMonitors"]
        self.assertEqual(len(monitors), 1)
        monitor = monitors[0]
        self.assertEqual(monitor["cycle"], ["remediation", "reviewers", "review-adjudication"])
        self.assertEqual(monitor["ignoreSteps"], ["final-gate"])
        self.assertEqual(monitor["threshold"], 2)
        self.assertEqual(monitor["next"], ["ABORT"])

    def stop_at(self, path: list[tuple[str, str]]):
        """Index of the transition TAKT's CycleDetector stops, or None."""
        monitor = load("agora-peer-review")["loopMonitors"][0]
        monitors = [{"cycle": monitor["cycle"], "ignoreSteps": monitor["ignoreSteps"], "threshold": monitor["threshold"]}]
        result = subprocess.run(
            ["node", str(Path(__file__).with_name("cycle-probe.mjs")), str(installed_takt()),
             json.dumps(monitors), json.dumps(path)],
            capture_output=True, text=True, check=True,
        )
        return json.loads(result.stdout)

    def test_stops_right_before_the_third_fix(self):
        # (completed step, natural next step)
        path = [
            ("initial-reviewers", "review-adjudication"),
            ("review-adjudication", "remediation"),    # fix 1
            ("remediation", "reviewers"),
            ("reviewers", "review-adjudication"),
            ("review-adjudication", "remediation"),    # fix 2
            ("remediation", "reviewers"),
            ("reviewers", "review-adjudication"),
            ("review-adjudication", "remediation"),    # fix 3 would start here
        ]
        self.assertEqual(self.stop_at(path), len(path) - 1)

    def test_a_final_gate_reject_counts_as_a_round(self):
        path = [
            ("initial-reviewers", "final-gate-direct"),
            ("final-gate-direct", "review-adjudication"),
            ("review-adjudication", "remediation"),    # fix 1
            ("remediation", "reviewers"),
            ("reviewers", "review-adjudication"),
            ("review-adjudication", "final-gate"),
            ("final-gate", "remediation"),             # fix 2 (REJECT)
            ("remediation", "reviewers"),
            ("reviewers", "review-adjudication"),
            ("review-adjudication", "final-gate"),
            ("final-gate", "remediation"),             # fix 3 would start here
        ]
        self.assertEqual(self.stop_at(path), len(path) - 1)

    def test_a_ruling_with_nothing_to_fix_reaches_the_final_gate(self):
        path = [
            ("initial-reviewers", "review-adjudication"),
            ("review-adjudication", "remediation"),
            ("remediation", "reviewers"),
            ("reviewers", "review-adjudication"),
            ("review-adjudication", "remediation"),
            ("remediation", "reviewers"),
            ("reviewers", "review-adjudication"),
            ("review-adjudication", "final-gate"),     # nothing left to fix
        ]
        self.assertIsNone(self.stop_at(path))


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class FixCapInsideRemediation(unittest.TestCase):
    """At most 3 fixes in one remediation, `fix` and `fix-retry` together."""

    BUILTIN = "builtins/ja/workflows/development-remediation-dynamic.yaml"

    @classmethod
    def setUpClass(cls):
        cls.monitors = load("agora-remediation")["loopMonitors"]

    def fixes_before_the_stop(self, order: str) -> int | None:
        """Fixes that ran when TAKT stops an order (f: fix, r: fix-retry), or None."""
        names = {"f": "fix", "r": "fix-retry"}
        path, starts = [("fix-plan", "fix")], [0]
        for done, following in zip(order, order[1:]):
            path.append((names[done], "fix-verifier"))
            if following == "f":
                path += [("fix-verifier", "verification-replan"), ("verification-replan", "fix")]
            else:
                path.append(("fix-verifier", "fix-retry"))
            starts.append(len(path) - 1)
        monitors = [{k: m[k] for k in ("cycle", "ignoreSteps", "threshold")} for m in self.monitors]
        result = subprocess.run(
            ["node", str(Path(__file__).with_name("cycle-probe.mjs")), str(installed_takt()),
             json.dumps(monitors), json.dumps(path)],
            capture_output=True, text=True, check=True,
        )
        stopped = json.loads(result.stdout)
        # The transition into fix number i + 1 was stopped, so i fixes ran.
        return None if stopped is None else starts.index(stopped)

    def test_every_monitor_can_only_stop(self):
        self.assertTrue(self.monitors)
        for monitor in self.monitors:
            self.assertEqual(monitor["next"], ["ABORT"])

    def test_takts_doctor_accepts_the_monitors(self):
        # The loader does not check the judge's input reports; doctor does.
        result = subprocess.run(
            ["node", str(installed_takt() / "bin" / "takt"), "workflow", "doctor", str(WORKFLOWS / "agora-remediation.yaml")],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_three_fixes_are_always_allowed(self):
        for order in ("fff", "ffr", "frf", "frr"):
            self.assertIsNone(self.fixes_before_the_stop(order), order)

    def test_stops_before_the_fourth_fix(self):
        for order in ("ffff", "ffrf", "frff", "frfr", "frrf", "frrr"):
            self.assertEqual(self.fixes_before_the_stop(order), 3, order)

    def test_the_orders_takt_cannot_see_stop_by_the_fifth(self):
        self.assertIsNone(self.fixes_before_the_stop("fffr"))
        self.assertIsNone(self.fixes_before_the_stop("ffrr"))
        for tail in itertools.product("fr", repeat=5):
            order = "f" + "".join(tail)
            self.assertIn(self.fixes_before_the_stop(order), (3, 4, 5), order)

    def test_the_callers_use_the_capped_fork(self):
        # Read as text: these two only load in a project that has agora-design.
        for caller in ("agora-default.yaml", "agora-design-flow.yaml"):
            text = (WORKFLOWS / caller).read_text()
            self.assertEqual(re.findall(r"remediation_workflow: (\S+)", text), ["./agora-remediation.yaml"], caller)

    def test_everything_but_the_monitors_is_the_builtin(self):
        ours = yaml.safe_load((WORKFLOWS / "agora-remediation.yaml").read_text())
        builtin = yaml.safe_load((installed_takt() / self.BUILTIN).read_text())
        for key in ("name", "description", "loop_monitors", "instructions"):
            ours.pop(key, None)
            builtin.pop(key, None)
        self.assertEqual(ours, builtin)


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class AdjudicationSkip(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.review = load("agora-peer-review")

    def test_initial_approval_skips_adjudication(self):
        # COMPLETE (every reviewer approved) / needs_fix
        self.assertEqual(step(self.review, "initial-reviewers")["next"], ["final-gate-direct", "review-adjudication"])

    def test_follow_up_rounds_keep_adjudication(self):
        # After a fix, adjudication is what records that the findings are closed.
        self.assertEqual(step(self.review, "reviewers")["next"], ["review-adjudication", "review-adjudication"])

    def test_direct_gate_reject_goes_to_adjudication(self):
        # APPROVE / REJECT / BLOCKED (returns need_replan). Remediation reads
        # the ruling of review-adjudication, which has not run on this path.
        self.assertEqual(step(self.review, "final-gate-direct")["next"], ["COMPLETE", "review-adjudication", None])
        self.assertEqual(step(self.review, "final-gate")["next"], ["COMPLETE", "remediation", None])

    def test_direct_gate_is_told_there_is_no_ruling(self):
        text = (TAKT_DIR / "common" / "facets" / "instructions" / "agora-final-gate-direct.md").read_text()
        self.assertIn("レビューの裁定を経ていません", text)
        workflow = yaml.safe_load((WORKFLOWS / "agora-peer-review.yaml").read_text())
        self.assertEqual(
            workflow["instructions"]["final-gate-direct"], "../facets/instructions/agora-final-gate-direct.md"
        )
        direct = next(s for s in workflow["steps"] if s["name"] == "final-gate-direct")
        self.assertEqual(
            direct["instruction"],
            [
                {"$param": "final_gate_instruction"},
                "final-gate-direct",
                "delegated-checks",
                "minor-findings",
                "review-remediation-problem-tracking",
                "final-report",
            ],
        )

    def test_both_final_gates_write_the_final_report(self):
        # bin/takt-pr-report copies summary.md into the PR body; both gates are
        # told to end it with the order's final report. final-gate keeps the
        # instructions of TAKT's peer-review-final-gate template before it.
        text = (TAKT_DIR / "common" / "facets" / "instructions" / "agora-final-report.md").read_text()
        self.assertIn("## 最終レポート", text)
        workflow = yaml.safe_load((WORKFLOWS / "agora-peer-review.yaml").read_text())
        self.assertEqual(workflow["instructions"]["final-report"], "../facets/instructions/agora-final-report.md")
        gate = next(s for s in workflow["steps"] if s["name"] == "final-gate")
        self.assertEqual(
            gate["instruction"],
            [
                {"$param": "final_gate_instruction"},
                "delegated-checks",
                "minor-findings",
                "review-remediation-problem-tracking",
                "final-report",
            ],
        )
        direct = next(s for s in workflow["steps"] if s["name"] == "final-gate-direct")
        self.assertEqual(direct["instruction"][-1], "final-report")

    def test_both_final_gates_keep_minor_findings_out_of_fix_rounds(self):
        workflow = yaml.safe_load((WORKFLOWS / "agora-peer-review.yaml").read_text())
        self.assertEqual(
            workflow["instructions"]["minor-findings"], "../facets/instructions/agora-final-gate-minor-findings.md"
        )
        for name in ("final-gate", "final-gate-direct"):
            text = step(self.review, name)["instruction"]
            self.assertIn("この確認で新しく見つけた、軽い問題の扱い", text, name)
            self.assertIn("## 残した指摘", text, name)
            # The builtin REJECT handling stays for everything else.
            self.assertIn("未充足要件または未解消の問題があれば", text, name)


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class Callers(unittest.TestCase):
    def check(self, workflow: dict):
        calls = [s for s in workflow["steps"] if s["kind"] == "workflow_call"]
        core_calls = [s for s in calls if s["call"] == "./agora-development-core.yaml"]
        self.assertTrue(core_calls)
        self.assertNotIn("development-core", [s["call"] for s in calls])
        for call in core_calls:
            self.assertIn("agora-review-scope", call["args"]["review_policy_additions"], call["name"])
            # Reviewers and adjudication get agora's design knowledge too: review_policy does not reach them.
            self.assertIn("agora-design", call["args"]["review_policy_additions"], call["name"])
            self.assertIn("agora-fix-verification-scope", call["args"]["verification_policy"], call["name"])
            # The forks and instructions of FewerReworks.
            self.assertEqual(call["args"]["implementation_workflow"], "./agora-implement.yaml", call["name"])
            self.assertEqual(call["args"]["plan_instruction"], "agora-plan", call["name"])
            self.assertEqual(call["args"]["plan_report_format"], "agora-plan", call["name"])
            self.assertEqual(call["args"]["testing_instruction"], "agora-write-tests-first", call["name"])

    def test_agora_default(self):
        self.check(load("agora-default"))

    def test_agora_design_flow(self):
        self.check(load("agora-design-flow"))


BUILTIN_FACETS = "builtins/ja/facets"
WIRING_TEST = "releaseVerificationWiring"


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class Light(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.light = load("agora-light")

    def test_every_step_is_routed_by_exactly_one_light_tag(self):
        tags = {s["name"]: s["tags"] for s in self.light["steps"]}
        self.assertEqual(tags, {"plan": ["light"], "implement": ["light"], "review": ["light"],
                                "fix": ["light"], "report": ["light-mini"]})
        # A step name in targets.yaml would win over the tag.
        targets = yaml.safe_load((TAKT_DIR / "common" / "targets.yaml").read_text())
        self.assertEqual(set(tags) & set(targets["steps"]), set())

    def test_flow(self):
        self.assertEqual({s["name"]: s["next"] for s in self.light["steps"]}, {
            "plan": ["implement", "ABORT"],
            "implement": ["review", "ABORT"],
            "review": ["report", "fix"],
            "fix": ["review", "ABORT"],
            "report": ["COMPLETE"],
        })

    def test_stops_right_before_the_third_fix(self):
        monitor = self.light["loopMonitors"][0]
        self.assertEqual(monitor["next"], ["ABORT"])
        path = [("plan", "implement"), ("implement", "review"),
                ("review", "fix"), ("fix", "review"),    # fix 1
                ("review", "fix"), ("fix", "review"),    # fix 2
                ("review", "fix")]                       # fix 3 would start here
        monitors = [{k: monitor[k] for k in ("cycle", "ignoreSteps", "threshold")}]
        result = subprocess.run(
            ["node", str(Path(__file__).with_name("cycle-probe.mjs")), str(installed_takt()),
             json.dumps(monitors), json.dumps(path)],
            capture_output=True, text=True, check=True,
        )
        self.assertEqual(json.loads(result.stdout), len(path) - 1)


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class FewerReworks(unittest.TestCase):
    """The changes that came out of the run records (2026-11): no command for a
    test that only exists in TAKT's own repo, no replan when only
    environment-blocked checks are left, and the plan / test-design additions.

    The instructions are read as TAKT resolves them, through the facets of the
    installed config dir (a link to takt/common/facets)."""

    @classmethod
    def setUpClass(cls):
        cls.implement = load("agora-implement")
        cls.core = load("agora-development-core")
        cls.review = load("agora-peer-review")
        result = subprocess.run(
            ["node", str(Path(__file__).with_name("dump-workflow.mjs")), str(installed_takt()),
             str(Path(__file__).with_name("fixtures") / "facet-probe.yaml")],
            capture_output=True, text=True, check=True,
        )
        cls.probe = json.loads(result.stdout)

    def test_builtin_self_scan_still_names_takts_own_test(self):
        # The reason the partial is replaced. When this fails after a TAKT
        # upgrade, the replacement may no longer be needed: re-diff it.
        builtin = installed_takt() / BUILTIN_FACETS / "partials" / "instructions" / "post-edit-self-scan.md"
        self.assertIn(WIRING_TEST, builtin.read_text())

    def test_implement_and_fix_use_the_replaced_self_scan(self):
        steps = [step(self.implement, "implement"), step(self.implement, "reimplement"),
                 step(self.probe, "fix"), step(self.probe, "fix-retry")]
        for s in steps:
            self.assertNotIn(WIRING_TEST, s["instruction"], s["name"])
            self.assertIn("重複と既存の再利用の走査", s["instruction"], s["name"])
            self.assertNotIn("{{include", s["instruction"], s["name"])
            self.assertNotIn("{extends", s["instruction"], s["name"])

    def test_core_passes_the_wrapped_implement_instructions(self):
        # The core hands these to the implement workflow as args, which override
        # that workflow's defaults. With the builtin names here, real runs used
        # the builtin self scan (found in the run records of 2026-12-01/02).
        params = yaml.safe_load((TAKT_DIR / "common" / "workflows" / "agora-development-core.yaml").read_text())["subworkflow"]["params"]
        self.assertEqual(params["implementation_instruction"]["default"], "agora-implement-with-reports")
        self.assertEqual(params["reimplementation_instruction"]["default"], "agora-reimplement-with-reports")
        for caller in ("agora-default.yaml", "agora-design-flow.yaml"):
            text = (TAKT_DIR / "common" / "workflows" / caller).read_text()
            self.assertNotIn("implementation_instruction:", text, caller)

    def test_shadowed_fix_instructions_are_verbatim_copies(self):
        # apply-fix-plan / apply-fix-verification are named inside the builtin
        # remediation workflow, so they are shadowed by name. The copies only
        # move the facet to this layer (so its includes resolve here first);
        # they must not drift from the builtin.
        for name in ("apply-fix-plan.md", "apply-fix-verification.md"):
            builtin = installed_takt() / BUILTIN_FACETS / "instructions" / name
            ours = TAKT_DIR / "common" / "facets" / "instructions" / name
            self.assertEqual(ours.read_text(), builtin.read_text(), name)

    def test_only_unverifiable_checks_left_skips_the_replan(self):
        for name in ("implement", "reimplement"):
            s = step(self.implement, name)
            self.assertEqual(s["returns"].count("unverified_only"), 1, name)
            # It is asked before the general "hand it to the planner" rule.
            self.assertLess(s["returns"].index("unverified_only"), len(s["returns"]) - 2, name)
            self.assertIn("この環境で実行できない検証の扱い", s["instruction"], name)
        # COMPLETE / need_replan / unverified_only / ABORT
        self.assertEqual(step(self.core, "implement")["next"], ["peer-review", "replan", "peer-review", "replan"])
        self.assertEqual(step(self.core, "implement")["call"], "./agora-implement.yaml")

    def test_reimplement_keeps_its_step_name(self):
        # targets.yaml routes the retry model by this step name.
        targets = yaml.safe_load((TAKT_DIR / "common" / "targets.yaml").read_text())["steps"]
        self.assertIn("reimplement", targets)
        self.assertEqual([s["name"] for s in self.implement["steps"]], ["implement", "reimplement"])

    def test_final_gates_do_not_block_on_checks_the_order_delegates(self):
        for name in ("final-gate", "final-gate-direct"):
            text = step(self.review, name)["instruction"]
            self.assertIn("指示書が run の外に任せた確認の扱い", text, name)
            # The builtin handling stays for checks the order says nothing about.
            self.assertIn("外部確認待ち", text, name)

    def test_plan_has_the_sections_that_get_dropped(self):
        plan = step(self.probe, "plan")
        self.assertIn("落としやすい項目", plan["instruction"])
        for heading in ("指示書の決まりの守り方", "消す・変えるものの参照元", "範囲外の問題と設計判断の扱い",
                        "受け入れの確かめ方", "テストの作成が使う既存の資産"):
            self.assertIn(heading, plan["reportFormats"], heading)
        # Still the builtin scenario-based plan underneath.
        self.assertIn("完了契約", plan["reportFormats"])
        self.assertIn("要求シナリオ", plan["reportFormats"])
        self.assertNotIn("{{include", plan["reportFormats"])

    def test_test_design_reuses_the_plans_research(self):
        text = step(self.probe, "write_tests")["instruction"]
        self.assertIn("計画の調査をやり直さない", text)
        self.assertIn("プロダクションコードは作成・変更しないでください", text)


if __name__ == "__main__":
    unittest.main()
