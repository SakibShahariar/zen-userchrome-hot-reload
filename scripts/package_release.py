#!/usr/bin/env python3
"""Build and verify the installable ZIP attached to a tagged GitHub release."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "userchrome-hot-reload.uc.js",
    "hot-reload-content.sys.mjs",
    "preferences.json",
    "theme.json",
    "LICENSE",
    "README.md",
    "CHANGELOG.md",
    "docs/CONFIGURATION.md",
    "docs/TESTING.md",
)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("tag", help="Semantic version tag, e.g. v0.1.0")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Build a test archive without requiring a matching changelog section",
    )
    args = parser.parse_args()

    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", args.tag):
        parser.error("tag must use vMAJOR.MINOR.PATCH format")

    # The shipped mod reports theme.json's version to Sine and users, so a
    # release tag that disagrees with it would publish a mislabelled mod.
    # CI builds one disposable test archive with the dummy tag v0.0.0 in
    # --check mode; that tag is never a release and is exempt.
    if not (args.check and args.tag == "v0.0.0"):
        try:
            theme = json.loads((ROOT / "theme.json").read_text(encoding="utf-8"))
            theme_version = theme["version"]
        except (OSError, ValueError, KeyError, TypeError) as error:
            parser.error(f"could not read version from theme.json: {error}")
        if args.tag != f"v{theme_version}":
            parser.error(
                f"tag {args.tag} does not match theme.json version {theme_version}"
            )

    changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    if not args.check and not re.search(
        rf"^## \[{re.escape(args.tag)}\]$", changelog, re.MULTILINE
    ):
        parser.error(f"CHANGELOG.md has no section for {args.tag}")

    missing = [name for name in FILES if not (ROOT / name).is_file()]
    if missing:
        parser.error("missing release files: " + ", ".join(missing))

    dist = ROOT / "dist"
    dist.mkdir(exist_ok=True)
    archive = dist / f"zen-userchrome-hot-reload-{args.tag}.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        for name in FILES:
            bundle.write(ROOT / name, arcname=name)

    with zipfile.ZipFile(archive) as bundle:
        corrupt_member = bundle.testzip()
        if corrupt_member is not None:
            raise RuntimeError(f"archive verification failed at {corrupt_member}")
        if set(bundle.namelist()) != set(FILES):
            raise RuntimeError("archive contents do not match the declared distribution files")

    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    checksum_file = dist / "SHA256SUMS"
    expected_checksum = f"{digest}  {archive.name}\n"
    checksum_file.write_text(expected_checksum, encoding="utf-8")
    if checksum_file.read_text(encoding="utf-8") != expected_checksum:
        raise RuntimeError("checksum file verification failed")
    print(f"Created {archive.relative_to(ROOT)}")
    print(f"SHA-256 {digest}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, zipfile.BadZipFile) as error:
        print(f"release packaging failed: {error}", file=sys.stderr)
        raise SystemExit(1)
