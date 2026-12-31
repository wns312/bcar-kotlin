import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import geo_publisher as publisher


class PublisherTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())) / "checkout with spaces"
        self.dist = self.root / "geo-publisher/build/install/geo-publisher"
        self.jar = self.dist / "lib/geo-publisher.jar"
        self.template = self.root / "geo-publisher/src/main/resources/templates/home.html"
        self.template.parent.mkdir(parents=True)
        self.template.write_text("first")
        self.enterContext(patch.multiple(publisher, ROOT=self.root, DIST=self.dist))
        self.enterContext(patch.dict(os.environ, GEO_PUBLISHER_DIST=""))
        self.process = self.enterContext(patch("geo_publisher.subprocess.run", side_effect=self.simulate))

    def simulate(self, command, *, check, cwd=None):
        self.assertTrue(check)
        if command[0] == "./gradlew":
            self.assertEqual(self.root, cwd)
            self.assertIn(":geo-publisher:installDist", command)
            self.jar.parent.mkdir(parents=True, exist_ok=True)
            self.jar.write_bytes(self.template.read_bytes())

    def test_both_renderers_share_one_distribution_and_preserve_path_arguments(self):
        paths = (self.root / "catalog.json", self.root / "assets", self.root / 'output "quoted"')
        for mode in ("--public-r2", "--private-r2"):
            publisher.render(mode, *paths)
            self.process.assert_called_with(
                ["java", "-cp", str(self.dist / "lib/*"), "jyk.bcar.geo.MainKt", mode, *paths],
                check=True,
            )
        self.assertEqual(["./gradlew", "java", "java"], [c.args[0][0] for c in self.process.call_args_list])

    def test_source_resources_gradle_and_jar_changes_rebuild(self):
        publisher.prepare()
        for path in (
            self.template,
            self.root / "geo-publisher/src/main/Main.kt",
            self.root / "build.gradle.kts",
            self.root / "geo-publisher/build.gradle.kts",
            self.jar,
        ):
            with self.subTest(path=path):
                self.process.reset_mock()
                path.write_text(f"changed {path.name}")
                publisher.prepare()
                publisher.prepare()
                self.process.assert_called_once()
        self.jar.unlink()
        self.process.reset_mock()
        publisher.prepare()
        self.process.assert_called_once()

    def test_prebuilt_distribution_does_not_use_gradle_or_accept_mismatches(self):
        publisher.prepare()
        self.process.reset_mock()
        external = self.root / "prebuilt"
        self.dist.rename(external)
        with patch.dict(os.environ, GEO_PUBLISHER_DIST=str(external)):
            self.assertEqual(external, publisher.prepare())
            extra = external / "lib/extra.jar"
            extra.write_bytes(b"extra")
            with self.assertRaisesRegex(RuntimeError, "GEO_PUBLISHER_DIST"):
                publisher.prepare()
            extra.unlink()
            self.template.write_text("new source")
            with self.assertRaisesRegex(RuntimeError, "GEO_PUBLISHER_DIST"):
                publisher.prepare()
        self.process.assert_not_called()

    def test_gradle_failure_cannot_launch_java_or_validate_old_jars(self):
        publisher.prepare()
        self.template.write_text("new template")
        self.process.reset_mock()
        self.process.side_effect = subprocess.CalledProcessError(1, "gradlew")
        with self.assertRaises(subprocess.CalledProcessError):
            publisher.render("--public-r2", "catalog", "assets", "output")
        self.process.assert_called_once()
        self.assertFalse((self.dist / publisher.MANIFEST).exists())

    def test_java_failure_propagates_without_retrying_with_gradle(self):
        publisher.prepare()
        self.process.reset_mock()
        self.process.side_effect = subprocess.CalledProcessError(1, "java")
        with self.assertRaises(subprocess.CalledProcessError):
            publisher.render("--private-r2", "catalog", "assets", "output")
        self.process.assert_called_once()
        self.assertEqual("java", self.process.call_args.args[0][0])
