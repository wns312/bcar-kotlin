"""Prepare the Kotlin distribution lazily and render GEO sites with a fresh Java process."""

import argparse
import hashlib
import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "geo-publisher/build/install/geo-publisher"
MAIN = "jyk.bcar.geo.MainKt"
MANIFEST = "geo-distribution.json"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def build_inputs():
    # Keep this separate from the release and detail cache keys. Changing only
    # the launcher must not invalidate published pages.
    paths = [
        ROOT / name
        for name in (
            "gradlew",
            "settings.gradle.kts",
            "build.gradle.kts",
            "geo-publisher/build.gradle.kts",
            "gradle.properties",
        )
    ]
    for directory in ("gradle", "buildSrc/src", "geo-publisher/src/main"):
        paths.extend((ROOT / directory).rglob("*"))
    files = [(p.relative_to(ROOT).as_posix(), digest(p)) for p in sorted(paths) if p.is_file()]
    return hashlib.sha256(json.dumps(files).encode()).hexdigest()


def jars(dist):
    lib = dist / "lib"
    if not lib.is_dir():
        return {}
    return {p.name: digest(p) for p in lib.iterdir() if p.suffix.lower() == ".jar"}


def matches(dist, inputs):
    try:
        manifest = json.loads((dist / MANIFEST).read_bytes())
    except (FileNotFoundError, ValueError):
        return False
    if not isinstance(manifest, dict) or manifest.get("inputs") != inputs:
        return False
    installed = jars(dist)
    return bool(installed) and installed == manifest.get("jars")


def prepare(*, check=False):
    inputs = build_inputs()
    # An explicitly supplied deployment is read-only. Never silently run a
    # different build or use stale classes with the current release keys.
    external = os.environ.get("GEO_PUBLISHER_DIST")
    if external and not check:
        dist = Path(external).resolve()
        if not matches(dist, inputs):
            raise RuntimeError("GEO_PUBLISHER_DIST does not match this checkout or its JAR manifest")
        return dist
    if not check and matches(DIST, inputs):
        return DIST

    print("Preparing GEO Publisher installDist", flush=True)
    marker = DIST / MANIFEST
    marker.unlink(missing_ok=True)
    tasks = [":geo-publisher:check"] if check else []
    # Force the Sync task to remove unexpected jars, even if Gradle considers
    # the previous task outputs up-to-date. Its dependencies stay incremental.
    subprocess.run(
        ["./gradlew", "--no-daemon", *tasks, ":geo-publisher:installDist", "--rerun"], cwd=ROOT, check=True
    )
    installed = jars(DIST)
    if not installed or build_inputs() != inputs:
        raise RuntimeError("Incomplete GEO distribution or source changed during installDist")
    marker.write_text(json.dumps({"inputs": inputs, "jars": installed}, sort_keys=True))
    return DIST


def render(mode, source, assets, output, *, resource_override=None):
    if mode not in ("--public-r2", "--private-r2"):
        raise ValueError("Unknown GEO publisher mode")
    classpath = str(prepare() / "lib/*")
    if resource_override is not None:
        # Staging exercises CSS/JS changes without modifying the installed JARs.
        classpath = os.pathsep.join((str(resource_override), classpath))
    subprocess.run(["java", "-cp", classpath, MAIN, mode, source, assets, output], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="run Gradle checks and install the local distribution"
    )
    parser.add_argument("--cache-key", action="store_true", help="print the build input fingerprint only")
    args = parser.parse_args()
    print(build_inputs() if args.cache_key else prepare(check=args.check))
