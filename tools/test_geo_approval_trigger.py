import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from test_geo_refresh_preview import Bucket

trigger_path = Path(__file__).resolve().parents[1] / "deploy/terraform/app/geo-refresh/trigger.py"
spec = importlib.util.spec_from_file_location("geo_trigger", trigger_path)
trigger = importlib.util.module_from_spec(spec)
with patch("boto3.client"):
    spec.loader.exec_module(trigger)


class ApprovalTriggerTest(unittest.TestCase):
    def setUp(self):
        self.bucket = Bucket()
        self.bucket.head_object = Mock(return_value={"ETag": '"current"'})
        self.builds = Mock()
        self.builds.list_builds_for_project.return_value = {"ids": []}
        self.builds.start_build.return_value = {"build": {"id": "test"}}

    def check_queue(self):
        with patch.object(trigger, "builds", self.builds):
            trigger.reconcile_approvals(self.bucket, "private", "approval-project")

    def previous_build(self, revision, complete, attempt):
        self.builds.list_builds_for_project.return_value = {"ids": ["previous"]}
        self.builds.batch_get_builds.return_value = {"builds": [{
            "buildComplete": complete,
            "environment": {"environmentVariables": [
                {"name": "GEO_APPROVAL_REVISION", "value": revision},
                {"name": "GEO_APPROVAL_ATTEMPT", "value": str(attempt)},
            ]},
        }]}

    def test_serializes_edits_and_stops_when_the_latest_release_is_live(self):
        self.previous_build("older", False, 1)
        self.check_queue()
        self.builds.start_build.assert_not_called()
        self.previous_build("older", True, 3)
        self.check_queue()
        self.builds.start_build.assert_called_once_with(
            projectName="approval-project",
            environmentVariablesOverride=[
                {"name": "GEO_APPROVAL_REVISION", "value": "current", "type": "PLAINTEXT"},
                {"name": "GEO_APPROVAL_ATTEMPT", "value": "1", "type": "PLAINTEXT"},
            ],
        )
        self.bucket.objects["geo-public/inventory/current.json"] = b'{"approvalRevision":"current"}'
        self.check_queue()
        self.builds.start_build.assert_called_once()

    def test_retries_unpublished_revision_and_reports_terminal_failure(self):
        key = "geo-public/progress/current.json"
        self.previous_build("current", True, 1)
        self.check_queue()
        self.assertEqual(2, json.loads(self.bucket.objects[key])["attempt"])
        self.previous_build("current", True, 3)
        self.check_queue()
        self.assertEqual("failed", json.loads(self.bucket.objects[key])["stage"])
        self.builds.start_build.assert_called_once()
