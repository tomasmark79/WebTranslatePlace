#!/usr/bin/env python3
"""Build browser-specific packages from the shared extension sources."""

import argparse
import json
from pathlib import Path
import shutil
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent.parent
TARGETS = ("chrome", "firefox", "safari", "epiphany", "thunderbird")
RUNTIME_FILES = (
    "background.js", "content.js", "selection.js", "api-settings.js", "languages.js", "popup.js", "popup.html", "popup.css",
    "icons/icon16.png", "icons/icon32.png", "icons/icon48.png", "icons/icon128.png",
)


def make_manifest(target):
    manifest = json.loads((ROOT / "manifests/base.json").read_text(encoding="utf-8"))
    manifest.update(json.loads((ROOT / "manifests" / f"{target}.json").read_text(encoding="utf-8")))
    if target in ("epiphany", "thunderbird"):
        manifest["permissions"] += manifest.pop("host_permissions")
        manifest["browser_action"] = manifest.pop("action")
    if target == "thunderbird":
        manifest.pop("content_scripts")
        manifest["compose_action"] = manifest["browser_action"].copy()
        manifest["message_display_action"] = manifest["browser_action"].copy()
    return manifest


def build(target, output_root):
    manifest = make_manifest(target)
    runtime_files = RUNTIME_FILES + (("thunderbird-background.js", "thunderbird-compose.js", "thunderbird-message.js")
                                     if target == "thunderbird" else ())
    output_root.mkdir(parents=True, exist_ok=True)
    output = output_root / target
    # Recreate only this generated target, so removed sources cannot linger.
    with tempfile.TemporaryDirectory(prefix=f".{target}-", dir=output_root) as staging:
        stage = Path(staging)
        shutil.copyfile(ROOT / "LICENSE", stage / "LICENSE")
        for name in runtime_files:
            destination = stage / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / "src" / name, destination)
        (stage / "manifest.json").write_text(
            json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
        suffix = "xpi" if target in ("epiphany", "thunderbird") else "zip"
        for old_ext in ("zip", "xpi"):
            for old_archive in output_root.glob(f"webtranslateplace-{target}-*.{old_ext}"):
                old_archive.unlink()
        package = output_root / f'webtranslateplace-{target}-{manifest["version"]}.{suffix}'
        with ZipFile(package, "w", ZIP_DEFLATED) as archive:
            for name in sorted(("manifest.json", "LICENSE", *runtime_files)):
                # Fixed metadata makes identical sources produce identical archives.
                info = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                info.compress_type = ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                archive.writestr(info, (stage / name).read_bytes())
        if output.exists():
            shutil.rmtree(output)
        shutil.copytree(stage, output)
    print(package)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", nargs="*", metavar="TARGET",
                        help="chrome, firefox, safari, epiphany or thunderbird (default: all)")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist",
                        help="Directory for generated extensions and archives")
    args = parser.parse_args()
    targets = args.targets or list(TARGETS)
    for target in targets:
        if target not in TARGETS:
            parser.error(f"Unknown target: {target}")
    output_root = args.output_dir.resolve()
    # Never allow cleanup of a generated target to replace source directories.
    if output_root == ROOT or output_root in ROOT.parents or output_root == ROOT / "src":
        parser.error("Output directory must not replace the project or its sources")
    for target in dict.fromkeys(targets):
        build(target, output_root)


if __name__ == "__main__":
    main()
