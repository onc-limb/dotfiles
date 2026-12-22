"""Tests for takt/build-runtime.py.

    python3 -m unittest discover -s takt/tests -p 'test_*.py'

Checks the real takt/common, takt/work and takt/private files, and (when TAKT
is installed) that TAKT's own validator accepts the generated runtime.yaml.
"""
from __future__ import annotations

import importlib.util
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

TAKT_DIR = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("build_runtime", TAKT_DIR / "build-runtime.py")
build_runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_runtime)

DENY = ["opencode", "openrouter"]
OPUS = "claude-opus-5-6[1m]"
SONNET = "claude-sonnet-5-6[1m]"
# Roles of the agora-light workflow: on Claude in every private tier.
LIGHT = {"light", "light-mini"}


def generated(env: str, deny=(), root: Path = TAKT_DIR) -> dict:
    return yaml.safe_load(build_runtime.build(env, list(deny), root))


def providers_of(doc: dict) -> set[str]:
    return {p["provider"] for p in doc["provider"]["profiles"].values()}


def strip_assignment(entry: dict, assignment: str) -> dict:
    def name(n):
        return n.removesuffix(f"@{assignment}")

    if "profile" in entry:
        return {"profile": name(entry["profile"])}
    return {"ladder": [name(n) for n in entry["ladder"]]}


class WorkEnvironment(unittest.TestCase):
    def test_builds_with_private_providers_denied(self):
        doc = generated("work", DENY)
        self.assertEqual(providers_of(doc), {"claude-sdk", "codex"})
        self.assertNotIn("assignments", doc["provider"])

    def test_text_has_no_private_provider_or_endpoint(self):
        text = build_runtime.build("work", DENY)
        for word in ("opencode", "openrouter", "base_url", "api_key"):
            self.assertNotIn(word, text)

    def test_codex_plays_the_implementer_roles(self):
        doc = generated("work", DENY)
        profiles = doc["provider"]["profiles"]
        targets = doc["provider"]["targets"]
        self.assertEqual(profiles[targets["personas"]["coder"]["profile"]]["provider"], "codex")
        for step in ("reimplement", "fix-retry"):
            self.assertEqual(profiles[targets["steps"][step]["profile"]]["provider"], "codex")
        self.assertEqual(profiles[targets["steps"]["write_tests"]["profile"]]["provider"], "claude-sdk")

    def test_planner_ladder_stays_on_opus(self):
        doc = generated("work", DENY)
        ladder = doc["provider"]["targets"]["personas"]["planner"]["ladder"]
        models = [doc["provider"]["profiles"][n]["model"] for n in ladder]
        self.assertEqual(models, [OPUS, OPUS])

    def test_selector_runs_on_haiku_and_final_gate_on_opus(self):
        for env, deny in (("work", DENY), ("private", ())):
            provider = generated(env, deny)["provider"]
            profiles, targets = provider["profiles"], provider["targets"]
            selector = targets["internal_agents"]["selector"]["profile"]
            self.assertEqual(profiles[selector]["model"], "haiku", env)
            # The final gate is routed by its persona, not by step name: when
            # adjudication is skipped it is the only judge-model check left.
            self.assertNotIn("final-gate", targets["steps"], env)
            self.assertNotIn("final-gate-direct", targets["steps"], env)
            for persona in ("supervisor", "review-adjudicator"):
                profile = targets["personas"][persona]["profile"]
                self.assertEqual(profiles[profile]["model"], OPUS, f"{env}: {persona}")

    def test_reviewers_are_routed_by_persona(self):
        targets = generated("work", DENY)["provider"]["targets"]
        self.assertNotIn("architecture-review", targets["steps"])
        for persona in ("ai-antipattern-reviewer", "coding-reviewer", "frontend-reviewer",
                        "security-reviewer", "testing-reviewer", "cqrs-es-reviewer"):
            self.assertEqual(targets["personas"][persona], {"profile": "reviewer"}, persona)
        self.assertEqual(targets["personas"]["architecture-reviewer"], {"profile": "reviewer-top"})

    def test_work_reviews_on_codex_and_keeps_planning_on_claude(self):
        provider = generated("work", DENY)["provider"]
        profiles = provider["profiles"]
        self.assertEqual(profiles["reviewer"]["provider"], "codex")
        self.assertEqual(profiles["reviewer-top"], {"provider": "codex", "model": "gpt-6.3-astra",
                                                    "options": {"reasoning_effort": "high"}})
        for role in ("planner", "planner-top", "judge", "test-designer"):
            self.assertEqual(profiles[role]["provider"], "claude-sdk", role)

    def test_private_api_reviews_with_the_same_split_as_before(self):
        profiles = generated("private")["provider"]["profiles"]
        self.assertEqual(profiles["reviewer"]["model"], SONNET)
        self.assertEqual(profiles["reviewer-top"]["model"], OPUS)

    def test_no_profile_uses_fable(self):
        # Fable is kept out of TAKT workflows: top-model judgment happens when
        # the job is written, before TAKT runs.
        for env, deny in (("work", DENY), ("private", ())):
            profiles = generated(env, deny)["provider"]["profiles"]
            for name, spec in profiles.items():
                self.assertNotIn("fable", spec["model"], f"{env}: {name}")

    def test_fable_seats_stay_marked_apart_from_opus_seats(self):
        # claude-top marks the seats to move back when a new Fable comes out,
        # even while it holds the same model as claude-high.
        for env in ("work", "private"):
            text = (TAKT_DIR / env / "profiles.yaml").read_text(encoding="utf-8")
            seats = re.findall(r"^  ([\w-]+):\n    provider: claude-sdk\n(?:    #.*\n)*    model: \*claude-top$", text, re.M)
            self.assertEqual(seats, ["planner-top"], env)
            self.assertEqual(text.count("*claude-top"), 1, env)

    def test_both_environments_and_the_fallback_use_the_same_claude_models(self):
        load = lambda rel: yaml.safe_load((TAKT_DIR / rel).read_text(encoding="utf-8"))
        models = load("work/profiles.yaml")["models"]
        self.assertEqual(models, load("private/profiles.yaml")["models"])
        for env in ("work", "private"):
            chain = load(f"{env}/config.yaml")["rate_limit_fallback"]["switch_chain"]
            self.assertEqual([e["model"] for e in chain if e["provider"] == "claude-sdk"], [models["claude-mid"]], env)

    def test_plan_review_and_the_revised_plan_run_on_opus(self):
        for env, deny in (("work", DENY), ("private", ())):
            provider = generated(env, deny)["provider"]
            steps = provider["targets"]["steps"]
            model = lambda step: provider["profiles"][steps[step]["profile"]]["model"]
            self.assertEqual(model("plan-review"), OPUS, env)
            self.assertEqual(model("plan-review-2"), OPUS, env)
            self.assertEqual(model("plan-revise"), OPUS, env)


def used_profiles(provider: dict, assignment: str | None = None) -> set[str]:
    section = provider["assignments"][assignment] if assignment else provider
    used = {section["defaults"]["profile"]}
    for kind in section["targets"].values():
        for entry in kind.values():
            used.update(entry.get("ladder", [entry.get("profile")]))
    return used


class PrivateEnvironment(unittest.TestCase):
    def test_default_assignment_is_claude_only(self):
        provider = generated("private")["provider"]
        self.assertEqual({provider["profiles"][n]["provider"] for n in used_profiles(provider)}, {"claude-sdk"})

    def test_tiers_after_the_api(self):
        self.assertEqual(set(generated("private")["provider"]["assignments"]), {"opencode", "codex"})

    def test_opencode_tier_implements_on_opencode_and_runs_the_rest_on_codex(self):
        provider = generated("private")["provider"]
        profiles = provider["profiles"]
        targets = provider["assignments"]["opencode"]["targets"]
        coder = targets["personas"]["coder"]["profile"]
        self.assertEqual(profiles[coder]["provider"], "opencode")
        for step in ("reimplement", "fix-retry"):
            self.assertEqual(profiles[targets["steps"][step]["profile"]]["provider"], "opencode", step)
        others = {n for n in used_profiles(provider, "opencode") - LIGHT
                  if n.split("@")[0] not in ("implementer", "implementer-retry")}
        self.assertEqual({profiles[n]["provider"] for n in others}, {"codex"})

    def test_codex_tier_runs_everything_on_codex(self):
        provider = generated("private")["provider"]
        used = used_profiles(provider, "codex") - LIGHT
        self.assertEqual({provider["profiles"][n]["provider"] for n in used}, {"codex"})

    def test_codex_tier_implements_with_the_work_models(self):
        work = generated("work", DENY)["provider"]["profiles"]
        private = generated("private")["provider"]["profiles"]
        for role in ("implementer", "implementer-retry"):
            self.assertEqual(private[f"{role}@codex"], work[role], role)

    def test_codex_tiers_keep_the_judgment_on_the_top_model(self):
        profiles = generated("private")["provider"]["profiles"]
        for tier in ("opencode", "codex"):
            for role in ("planner", "planner-top", "judge", "test-designer", "reviewer-top"):
                self.assertEqual(profiles[f"{role}@{tier}"]["model"], "gpt-6.3-astra", f"{tier}: {role}")

    def test_light_workflow_stays_on_sonnet_and_haiku_everywhere(self):
        for env, deny in (("work", DENY), ("private", ())):
            provider = generated(env, deny)["provider"]
            sections = {"default": provider, **provider.get("assignments", {})}
            for name, section in sections.items():
                tags = section["targets"]["tags"]
                self.assertEqual({t: provider["profiles"][e["profile"]] for t, e in tags.items()},
                                 {"light": {"provider": "claude-sdk", "model": SONNET},
                                  "light-mini": {"provider": "claude-sdk", "model": "haiku"}}, f"{env}: {name}")

    def test_no_yaml_aliases_in_the_output(self):
        text = build_runtime.build("private", [])
        self.assertNotIn("&id", text)
        self.assertNotIn("*id", text)


class Errors(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        shutil.copytree(TAKT_DIR / "common", self.root / "common")
        shutil.copytree(TAKT_DIR / "work", self.root / "work")
        shutil.copytree(TAKT_DIR / "private", self.root / "private")

    def edit(self, rel: str, fn):
        path = self.root / rel
        data = yaml.safe_load(path.read_text())
        fn(data)
        path.write_text(yaml.safe_dump(data))

    def test_deny_rejects_an_opencode_profile_in_work(self):
        self.edit("work/profiles.yaml", lambda d: d["roles"].update(worker={"provider": "opencode", "model": "opencode-go/x"}))
        with self.assertRaisesRegex(build_runtime.BuildError, "denied provider 'opencode'"):
            build_runtime.build("work", DENY, self.root)

    def test_deny_rejects_an_openrouter_model_id(self):
        self.edit("work/profiles.yaml", lambda d: d["roles"].update(worker={"provider": "claude-sdk", "model": "openrouter/x"}))
        with self.assertRaisesRegex(build_runtime.BuildError, "denied provider 'openrouter'"):
            build_runtime.build("work", DENY, self.root)

    def test_deny_rejects_base_url_options(self):
        self.edit("work/profiles.yaml", lambda d: d["roles"]["worker"].update(options={"base_url": "https://x"}))
        with self.assertRaisesRegex(build_runtime.BuildError, "base_url"):
            build_runtime.build("work", DENY, self.root)

    def test_role_missing_from_an_environment_fails(self):
        self.edit("work/profiles.yaml", lambda d: d["roles"].pop("judge"))
        with self.assertRaisesRegex(build_runtime.BuildError, "roles not defined: judge"):
            build_runtime.build("work", DENY, self.root)

    def test_internal_agent_with_a_ladder_fails(self):
        self.edit("common/targets.yaml", lambda d: d["internal_agents"].update(selector={"ladder": ["router", "worker"]}))
        with self.assertRaisesRegex(build_runtime.BuildError, "takes a role name"):
            build_runtime.build("work", DENY, self.root)

    def test_assignment_overriding_an_unknown_role_fails(self):
        self.edit("private/profiles.yaml", lambda d: d["assignments"]["opencode"].update(nobody={"provider": "opencode", "model": "m"}))
        with self.assertRaisesRegex(build_runtime.BuildError, "unknown roles: nobody"):
            build_runtime.build("private", [], self.root)


def installed_takt() -> Path | None:
    exe = shutil.which("takt", path="/opt/homebrew/bin:/usr/local/bin")
    if not exe:
        return None
    pkg = Path(exe).resolve().parents[1]
    return pkg if (pkg / "dist" / "infra" / "config" / "runtime-provider" / "policy.js").exists() else None


@unittest.skipUnless(installed_takt() and shutil.which("node"), "TAKT or node not installed")
class AcceptedByTakt(unittest.TestCase):
    def check(self, env: str, deny):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "runtime.yaml"
            path.write_text(build_runtime.build(env, list(deny)))
            result = subprocess.run(
                ["node", str(Path(__file__).with_name("validate-runtime.mjs")), str(installed_takt()), str(path)],
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout

    def test_work(self):
        self.assertIn("ok default", self.check("work", DENY))

    def test_private_with_every_tier(self):
        out = self.check("private", [])
        self.assertIn("ok default", out)
        self.assertIn("ok opencode", out)
        self.assertIn("ok codex", out)


if __name__ == "__main__":
    unittest.main()
