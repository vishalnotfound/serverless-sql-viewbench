"""Dump file storage: listing, safe path resolution, upload and delete."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from config import ALLOWED_SUFFIXES, SQL_DIR

# Characters Windows or a path would treat specially, plus control characters.
_UNSAFE_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_RESERVED_NAME = re.compile(r"^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)\s*(?:\.|$)", re.IGNORECASE)


class StorageError(Exception):
    """Raised when a request names a file that cannot be served."""


def safe_path(filename: str) -> Path:
    """Resolve a user supplied name inside SQL_DIR, refusing traversal."""
    name = Path(filename).name
    if (
        not name
        or name != filename
        or name.startswith(".")
        or _UNSAFE_CHARS.search(name)
        or _RESERVED_NAME.match(name)
    ):
        raise StorageError("Invalid file name")
    if not name.lower().endswith(ALLOWED_SUFFIXES):
        raise StorageError("Unsupported file type")
    path = (SQL_DIR / name).resolve()
    if path.parent != SQL_DIR.resolve():
        raise StorageError("Invalid file name")
    return path


def describe(path: Path) -> dict[str, Any]:
    stat = path.stat()
    return {
        "name": path.name,
        "size": stat.st_size,
        "modified": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
    }


def is_servable(path: Path) -> bool:
    """Whether a file in SQL_DIR can be opened by name, so is worth listing."""
    try:
        return path.is_file() and safe_path(path.name).is_file()
    except StorageError:
        return False


def list_files() -> list[dict[str, Any]]:
    files = [describe(path) for path in SQL_DIR.iterdir() if is_servable(path)]
    files.sort(key=lambda f: f["name"].lower())
    return files


def read_text(path: Path) -> str:
    if not path.is_file():
        raise StorageError("File not found")
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as handle:
        return handle.read()


def delete(path: Path) -> None:
    if not path.is_file():
        raise StorageError("File not found")
    path.unlink()
