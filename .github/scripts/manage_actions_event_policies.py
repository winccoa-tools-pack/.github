"""Apply narrowly scoped GitHub Actions event policies from repository JSON files."""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import subprocess
import sys
from typing import Any


WORKFLOW_PATH = re.compile(r"^\.github/workflows/[A-Za-z0-9_.-]+\.ya?ml$")
EVENT_NAME = re.compile(r"^[a-z][a-z0-9_]*$")
API_VERSION = "2026-03-10"


def validate_policy(data: Any, source: str) -> dict[str, Any]:
    if not isinstance(data, dict) or set(data) != {
        "name", "target", "enforcement", "conditions", "rules"
    }:
        raise ValueError(f"{source}: expected name, target, enforcement, conditions and rules")
    if not isinstance(data["name"], str) or not data["name"].strip():
        raise ValueError(f"{source}: policy name must not be empty")
    if data["target"] != "actions" or data["enforcement"] != "active":
        raise ValueError(f"{source}: expected an active actions policy")
    conditions = data["conditions"]
    if not isinstance(conditions, dict) or set(conditions) != {"workflow_path"}:
        raise ValueError(f"{source}: expected only workflow_path conditions")
    paths = conditions["workflow_path"]
    if not isinstance(paths, dict) or set(paths) != {"include", "exclude"}:
        raise ValueError(f"{source}: expected include and exclude workflow paths")
    include = paths["include"]
    if (
        not isinstance(include, list)
        or len(include) != 1
        or not isinstance(include[0], str)
        or not WORKFLOW_PATH.fullmatch(include[0])
        or paths["exclude"] != []
    ):
        raise ValueError(f"{source}: include must name exactly one workflow file; exclude must be empty")
    rules = data["rules"]
    if not isinstance(rules, list) or len(rules) != 1 or not isinstance(rules[0], dict):
        raise ValueError(f"{source}: expected one restrict_action_events rule")
    rule = rules[0]
    if set(rule) != {"type", "parameters"} or rule["type"] != "restrict_action_events":
        raise ValueError(f"{source}: only restrict_action_events rules are managed")
    params = rule["parameters"]
    if not isinstance(params, dict) or set(params) != {"allowed_events"}:
        raise ValueError(f"{source}: expected allowed_events parameters")
    events = params["allowed_events"]
    if (
        not isinstance(events, list)
        or not events
        or any(not isinstance(event, str) or not EVENT_NAME.fullmatch(event) for event in events)
        or len(events) != len(set(events))
    ):
        raise ValueError(f"{source}: allowed_events must be a non-empty list of unique event names")
    return data


def gh_api(method: str, endpoint: str, payload: dict[str, Any] | None = None) -> Any:
    command = [
        "gh", "api", "--method", method, "-H", "Accept: application/vnd.github+json",
        "-H", f"X-GitHub-Api-Version: {API_VERSION}", endpoint,
    ]
    if payload is not None:
        command.extend(["--input", "-"])
    result = subprocess.run(
        command, input=json.dumps(payload) if payload is not None else None,
        capture_output=True, text=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(f"{method} {endpoint} failed: {result.stderr.strip()}")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"{method} {endpoint} returned invalid JSON") from error


def load_policies(root: pathlib.Path) -> list[dict[str, Any]]:
    directory = root / ".github" / "actions" / "event-policies"
    policies = []
    for path in sorted(directory.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise ValueError(f"{path}: {error}") from error
        policy = validate_policy(data, str(path))
        workflow = policy["conditions"]["workflow_path"]["include"][0]
        if not (root / workflow).is_file():
            raise ValueError(f"{path}: workflow {workflow} does not exist")
        policies.append(policy)
    names = [policy["name"] for policy in policies]
    paths = [policy["conditions"]["workflow_path"]["include"][0] for policy in policies]
    if len(set(names)) != len(names) or len(set(paths)) != len(paths):
        raise ValueError("event policy names and workflow paths must be unique")
    return policies


def list_local_policies(repo: str) -> list[dict[str, Any]]:
    policies = []
    page = 1
    while True:
        result = gh_api("GET", f"repos/{repo}/actions/policies?per_page=100&page={page}")
        if not isinstance(result, dict) or not isinstance(result.get("policies"), list):
            raise RuntimeError("Actions policy list has an unexpected shape")
        batch = result["policies"]
        policies.extend(
            item for item in batch
            if item.get("source_type") == "Repository" and item.get("source") == repo
        )
        if len(batch) < 100:
            return policies
        page += 1


def matching_plan(repo: str, desired: list[dict[str, Any]]) -> list[tuple[str, dict[str, Any], int | None]]:
    existing = [
        gh_api("GET", f"repos/{repo}/actions/policies/{summary['id']}")
        for summary in list_local_policies(repo)
    ]
    plan = []
    for policy in desired:
        name = policy["name"]
        workflow = policy["conditions"]["workflow_path"]["include"][0]
        candidates = []
        for actual in existing:
            actual_path = actual.get("conditions", {}).get("workflow_path", {}).get("include", [])
            event_rules = [rule for rule in actual.get("rules", []) if rule.get("type") == "restrict_action_events"]
            if actual.get("name") == name or (event_rules and workflow in actual_path):
                candidates.append(actual)
        if len(candidates) > 1:
            raise ValueError(f"{name}: multiple existing policies match; resolve manually")
        if not candidates:
            plan.append(("create", policy, None))
            continue
        actual = candidates[0]
        comparable = {key: actual.get(key) for key in ("name", "target", "enforcement", "conditions", "rules")}
        validate_policy(comparable, f"existing policy {actual.get('id')}")
        if comparable["conditions"] != policy["conditions"]:
            raise ValueError(f"{name}: existing policy has a different scope; resolve manually")
        if comparable["name"] != name:
            without_name = lambda item: {key: value for key, value in item.items() if key != "name"}
            if without_name(comparable) != without_name(policy):
                raise ValueError(f"{name}: another named event policy covers this workflow; resolve manually")
            plan.append(("unchanged", policy, actual["id"]))
        elif comparable == policy:
            plan.append(("unchanged", policy, actual["id"]))
        else:
            plan.append(("update", policy, actual["id"]))
    return plan


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", type=pathlib.Path, default=pathlib.Path.cwd())
    parser.add_argument("--repo", required=True, help="GitHub OWNER/REPO")
    parser.add_argument("--mode", required=True, choices=("dry-run", "apply"))
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", args.repo):
        raise ValueError("repo must be OWNER/REPO")
    policies = load_policies(args.repo_root)
    if not policies:
        print("No Actions event policies configured.")
        return
    if args.mode == "dry-run":
        print(json.dumps(policies, indent=2))
        return
    metadata = gh_api("GET", f"repos/{args.repo}")
    if not isinstance(metadata, dict) or not isinstance(metadata.get("private"), bool):
        raise RuntimeError("Repository visibility is missing from GitHub response")
    if metadata["private"]:
        print("Private repository: public-repository event exceptions are not applied.")
        return
    plan = matching_plan(args.repo, policies)
    for action, policy, policy_id in plan:
        if action == "unchanged":
            print(f"Unchanged event policy: {policy['name']} ({policy_id})")
            continue
        endpoint = f"repos/{args.repo}/actions/policies"
        if action == "update":
            endpoint += f"/{policy_id}"
        result = gh_api("PUT" if action == "update" else "POST", endpoint, policy)
        result_id = result.get("id") if isinstance(result, dict) else None
        if not result_id:
            raise RuntimeError(f"{policy['name']}: GitHub did not return a policy ID")
        actual = gh_api("GET", f"repos/{args.repo}/actions/policies/{result_id}")
        comparable = {key: actual.get(key) for key in ("name", "target", "enforcement", "conditions", "rules")}
        if comparable != policy:
            raise RuntimeError(f"{policy['name']}: read-back does not match the requested policy")
        print(f"{action.title()}d event policy: {policy['name']} ({result_id})")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError) as error:
        print(f"::error::{error}", file=sys.stderr)
        sys.exit(1)
