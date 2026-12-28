import copy
import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "scripts" / "manage_actions_event_policies.py"
SPEC = importlib.util.spec_from_file_location("manage_actions_event_policies", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
manager = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manager)

POLICY = {
    "name": "pr-activity-events",
    "target": "actions",
    "enforcement": "active",
    "conditions": {"workflow_path": {"include": [".github/workflows/label-pr-activities.yml"], "exclude": []}},
    "rules": [{
        "type": "restrict_action_events",
        "parameters": {"allowed_events": ["pull_request_target", "issue_comment", "schedule", "workflow_dispatch"]},
    }],
}


class EventPolicyTests(unittest.TestCase):
    def test_invalid_or_broad_policy_is_rejected(self):
        policy = copy.deepcopy(POLICY)
        policy["conditions"]["workflow_path"]["include"] = ["~ALL"]
        with self.assertRaises(ValueError):
            manager.validate_policy(policy, "test")
        policy = copy.deepcopy(POLICY)
        policy["rules"].append({"type": "restrict_actions_actors", "parameters": {}})
        with self.assertRaises(ValueError):
            manager.validate_policy(policy, "test")

    def test_load_requires_the_scoped_workflow(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            policies = root / ".github" / "actions" / "event-policies"
            policies.mkdir(parents=True)
            (policies / "policy.json").write_text(json.dumps(POLICY), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "does not exist"):
                manager.load_policies(root)
            workflow = root / ".github" / "workflows" / "label-pr-activities.yml"
            workflow.parent.mkdir()
            workflow.write_text("name: activity\n", encoding="utf-8")
            self.assertEqual(manager.load_policies(root), [POLICY])

    def test_existing_matching_policy_is_not_recreated(self):
        actual = {**copy.deepcopy(POLICY), "id": 123}
        actor = {
            "id": 55, "name": "workflow_execution",
            "conditions": {"workflow_path": {"include": ["~ALL"]}},
            "rules": [{"type": "restrict_actions_actors"}],
        }
        with patch.object(manager, "list_local_policies", return_value=[{"id": 55}, {"id": 123}]):
            with patch.object(manager, "gh_api", side_effect=[actor, actual]):
                self.assertEqual(manager.matching_plan("owner/repo", [POLICY]), [("unchanged", POLICY, 123)])

    def test_same_name_actor_policy_is_never_overwritten(self):
        actual = {
            "id": 55, "name": POLICY["name"], "target": "actions", "enforcement": "active",
            "conditions": POLICY["conditions"], "rules": [{"type": "restrict_actions_actors", "parameters": {}}],
        }
        with patch.object(manager, "list_local_policies", return_value=[{"id": 55}]):
            with patch.object(manager, "gh_api", return_value=actual):
                with self.assertRaises(ValueError):
                    manager.matching_plan("owner/repo", [POLICY])

    def test_matching_name_with_changed_events_updates_only_that_policy(self):
        actual = {**copy.deepcopy(POLICY), "id": 123}
        actual["rules"][0]["parameters"]["allowed_events"] = ["schedule"]
        with patch.object(manager, "list_local_policies", return_value=[{"id": 123}]):
            with patch.object(manager, "gh_api", return_value=actual):
                self.assertEqual(manager.matching_plan("owner/repo", [POLICY]), [("update", POLICY, 123)])

    def test_existing_equivalent_scope_under_other_name_is_adopted(self):
        actual = {**copy.deepcopy(POLICY), "name": "pilot-pr-activity-events", "id": 123}
        with patch.object(manager, "list_local_policies", return_value=[{"id": 123}]):
            with patch.object(manager, "gh_api", return_value=actual):
                self.assertEqual(manager.matching_plan("owner/repo", [POLICY]), [("unchanged", POLICY, 123)])

    def test_private_repository_is_not_modified(self):
        with patch.object(manager, "load_policies", return_value=[POLICY]):
            with patch.object(manager, "gh_api", return_value={"private": True}) as api:
                with patch.object(sys, "argv", ["manager", "--repo", "owner/repo", "--mode", "apply"]):
                    manager.main()
                api.assert_called_once_with("GET", "repos/owner/repo")

    def test_dry_run_never_calls_the_api(self):
        with patch.object(manager, "load_policies", return_value=[POLICY]):
            with patch.object(manager, "gh_api") as api:
                with patch.object(sys, "argv", ["manager", "--repo", "owner/repo", "--mode", "dry-run"]):
                    manager.main()
                api.assert_not_called()

    def test_created_policy_is_read_back(self):
        created = {**copy.deepcopy(POLICY), "id": 123}
        responses = [
            {"private": False},
            {"policies": []},
            {"id": 123},
            created,
        ]
        with patch.object(manager, "load_policies", return_value=[POLICY]):
            with patch.object(manager, "gh_api", side_effect=responses) as api:
                with patch.object(sys, "argv", ["manager", "--repo", "owner/repo", "--mode", "apply"]):
                    manager.main()
                self.assertEqual(api.call_args_list[2].args, ("POST", "repos/owner/repo/actions/policies", POLICY))
                self.assertEqual(api.call_args_list[3].args, ("GET", "repos/owner/repo/actions/policies/123"))

    def test_api_error_is_not_silenced(self):
        with patch.object(manager.subprocess, "run") as run:
            run.return_value.returncode = 1
            run.return_value.stderr = "forbidden"
            with self.assertRaisesRegex(RuntimeError, "forbidden"):
                manager.gh_api("GET", "repos/owner/repo")


if __name__ == "__main__":
    unittest.main()
