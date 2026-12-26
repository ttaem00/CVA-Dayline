#!/usr/bin/env python3
"""Verify integrity, version parity, attribution, and leak safety of a CVA-Dayline release tree."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path, PurePosixPath

SECRET_RE = re.compile(
    "|".join((
        "BEGIN (?:RSA |EC |OPENSSH )?PRIVATE " + "KEY",
        "AIza[0-9A-Za-z_-]{35}",
        "sk-(?:proj-)?[A-Za-z0-9_-]{24,}",
        "gh[pousr]_[A-Za-z0-9]{24,}",
    ))
)

FORBIDDEN_UNMANIFESTED_TOKENS = (".env", ".sqlite", ".db", ".pem", ".key", ".tools")


def verify_release(bundle_root: str | Path) -> dict:
    root = Path(bundle_root).resolve()
    manifest_path = root / "manifest.json"
    if not manifest_path.is_file():
        raise ValueError("manifest_missing")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema") != "cva-dayline.release.v1":
        raise ValueError("manifest_schema_invalid")
    version = str(manifest.get("version") or "").strip()
    if not version:
        raise ValueError("manifest_version_missing")

    expected: set[str] = set()
    for row in manifest.get("files", []):
        rel = str(row.get("path") or "")
        parts = PurePosixPath(rel).parts
        if not parts or ".." in parts or "\\" in rel or rel in expected:
            raise ValueError(f"invalid_manifest_path:{rel}")
        target = root / rel
        if not target.is_file():
            raise ValueError(f"missing_manifested_file:{rel}")
        raw = target.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if digest != row.get("sha256") or len(raw) != row.get("bytes"):
            raise ValueError(f"digest_mismatch:{rel}")
        if target.suffix.lower() in {".js", ".mjs", ".html", ".css", ".json", ".md", ".py", ".sql", ".txt", ".svg"}:
            if SECRET_RE.search(raw.decode("utf-8", errors="replace")):
                raise ValueError(f"secret_pattern_detected:{rel}")
        expected.add(rel)

    for rel_json in (
        "runtime/package.json",
        "plugin.json",
        ".codex-plugin/plugin.json",
        ".claude-plugin/plugin.json",
        "gemini-extension.json",
    ):
        payload = json.loads((root / rel_json).read_text(encoding="utf-8"))
        if payload.get("version") != version:
            raise ValueError(f"version_mismatch:{rel_json}:{payload.get('version')}!={version}")

    for html_rel in ("index.html", "cafe.html", "period/index.html", "timeline/index.html"):
        html = (root / "runtime" / "viewer" / html_rel).read_text(encoding="utf-8")
        if 'id="cva-dayline-attribution"' not in html or "cva-logo.svg" not in html:
            raise ValueError(f"attribution_footer_missing:{html_rel}")

    actual = {
        p.relative_to(root).as_posix()
        for p in root.rglob("*")
        if p.is_file() and p.name != "manifest.json"
    }
    actual = {p for p in actual if not p.startswith(".git/")}
    extra = actual - expected
    if extra:
        for rel in sorted(extra):
            if any(tok in rel.lower() for tok in FORBIDDEN_UNMANIFESTED_TOKENS):
                raise ValueError(f"forbidden_extra_file:{rel}")
        raise ValueError(f"unmanifested_files:{','.join(sorted(extra))}")

    return {
        "status": "PASS",
        "ok": True,
        "version": version,
        "files": len(expected),
        "bundle": str(root),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", nargs="?", default=str(Path(__file__).resolve().parent))
    args = parser.parse_args(argv)
    try:
        res = verify_release(args.path)
    except Exception as exc:
        print(json.dumps({"status": "FAIL", "ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
