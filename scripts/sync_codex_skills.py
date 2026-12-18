#!/usr/bin/env python3
"""Generate and verify Codex's repository-local skill discovery mirror.

The canonical sources remain in skills/. The mirror contains copies under
.agents/skills/, which Codex scans for repository-scoped skills.
"""
from __future__ import annotations

import argparse
import filecmp
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "skills"
MIRROR = ROOT / ".agents" / "skills"


def skill_folders() -> list[Path]:
    return sorted(path.parent for path in SOURCE.glob("*/SKILL.md"))


def expected_files() -> dict[Path, Path]:
    files: dict[Path, Path] = {}
    for folder in skill_folders():
        for source in folder.rglob("*"):
            if source.is_file():
                files[source.relative_to(SOURCE)] = source
    return files


def sync(files: dict[Path, Path]) -> int:
    expected = set(files)
    if MIRROR.is_dir():
        existing = {
            path.relative_to(MIRROR): path
            for path in MIRROR.rglob("*")
            if path.is_file()
        }
        for relative in sorted(set(existing) - expected):
            existing[relative].unlink()
        for directory in sorted(MIRROR.rglob("*"), key=lambda item: len(item.parts), reverse=True):
            if directory.is_dir():
                try:
                    directory.rmdir()
                except OSError:
                    pass
    for relative, source in files.items():
        destination = MIRROR / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.is_file() and filecmp.cmp(source, destination, shallow=False):
            continue
        shutil.copyfile(source, destination)
    return len(files)

def check(files: dict[Path, Path]) -> int:
    problems: list[str] = []
    expected = set(files)
    actual = {
        path.relative_to(MIRROR)
        for path in MIRROR.rglob("*")
        if path.is_file()
    } if MIRROR.is_dir() else set()
    for relative in sorted(expected - actual):
        problems.append(f"missing generated file: .agents/skills/{relative.as_posix()}")
    for relative in sorted(actual - expected):
        problems.append(f"stale generated file: .agents/skills/{relative.as_posix()}")
    for relative in sorted(expected & actual):
        if not filecmp.cmp(files[relative], MIRROR / relative, shallow=False):
            problems.append(f"out-of-sync generated file: .agents/skills/{relative.as_posix()}")
    for problem in problems:
        print(f"ERROR: {problem}")
    if problems:
        print(f"FAILED: Codex mirror has {len(problems)} issue(s). Run python scripts/sync_codex_skills.py --sync.")
        return 1
    print(f"PASS: .agents/skills mirrors {len(skill_folders())} canonical skills ({len(files)} files).")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--sync", action="store_true", help="copy canonical skills into .agents/skills")
    mode.add_argument("--check", action="store_true", help="fail if the generated mirror is missing or stale")
    args = parser.parse_args()
    files = expected_files()
    if not files:
        print("ERROR: no canonical skill files found under skills/", file=sys.stderr)
        return 1
    if args.sync:
        count = sync(files)
        print(f"Generated .agents/skills from {len(skill_folders())} canonical skills ({count} files).")
        return 0
    return check(files)


if __name__ == "__main__":
    raise SystemExit(main())
