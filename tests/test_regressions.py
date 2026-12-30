"""Checks with known answers, for bugs that parity alone cannot catch.

tests/parity_check.py proves the two parsers agree; this proves they are right.

    python tests/test_regressions.py
"""

from __future__ import annotations

import asyncio
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi import HTTPException, UploadFile  # noqa: E402

from routers import files  # noqa: E402
from services import parser, storage  # noqa: E402


def load(name: str) -> dict:
    path = ROOT / "tests" / "fixtures" / name
    dump = parser.parse(storage.read_text(path))
    return {t.name: (t, *parser.read_rows(dump, t, 0, 100)) for t in dump.tables}


class MySQL(unittest.TestCase):
    def setUp(self) -> None:
        self.tables = load("mysql-names-and-comments.sql")

    def test_no_phantom_tables(self) -> None:
        self.assertEqual(list(self.tables), ["cache", "unquoted", "big"])

    def test_keyword_columns_and_comments(self) -> None:
        table, columns, rows, total = self.tables["cache"]
        self.assertEqual(columns, ["key", "value", "index", "period"])
        self.assertEqual(rows, [["alpha", "one", 7, 1], ["beta", "it's 'two'", 8, -2]])
        self.assertEqual(total, 2)
        self.assertEqual(table.primary_key, ["key"])
        self.assertEqual([c.name for c in table.columns if c.is_unique], [])

    def test_unquoted_keyword_columns(self) -> None:
        _, columns, rows, _ = self.tables["unquoted"]
        self.assertEqual(columns, ["key", "index", "body"])
        self.assertEqual(rows[1], ["#2", 2, "a -- b /* c"])
        self.assertEqual(len(rows), 2)

    def test_large_numbers_keep_every_digit(self) -> None:
        self.assertEqual(
            self.tables["big"][2],
            [["9007199254740993", "007"], [9007199254740992, 7], ["-9223372036854775808", 0]],
        )


class Postgres(unittest.TestCase):
    def test_copy_blocks(self) -> None:
        tables = load("postgres-copy.sql")
        self.assertEqual(list(tables), ["people", "empty_table", "files"])
        table, columns, rows, total = tables["people"]
        self.assertEqual(columns, ["id", "key", "note"])
        self.assertEqual(
            rows,
            [
                ["1", "ann", "it's; \"fine\""],
                ["2", "bob", None],
                ["3", "C:\\dir", "line\nbreak\tand tab"],
                ["4", "", "-- not a comment"],
            ],
        )
        self.assertEqual((total, table.primary_key), (4, ["id"]))
        self.assertEqual(tables["empty_table"][3], 0)
        self.assertEqual(
            tables["files"][2],
            [[1, "C:\\", "plain backslash"], [2, "tab\there, it's", "after"]],
        )

    def test_backslash_without_a_header(self) -> None:
        self.assertEqual(load("standard-backslash.sql")["win"][2], [[1, "C:\\"], [2, "next"]])


class Storage(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        patcher = mock.patch.object(storage, "SQL_DIR", self.folder)
        patcher.start()
        self.addCleanup(patcher.stop)

    def upload(self, name: str, data: bytes) -> dict:
        return asyncio.run(files.upload_file(UploadFile(io.BytesIO(data), filename=name)))

    def test_failed_upload_keeps_the_stored_file(self) -> None:
        self.upload("a.sql", b"first")
        with mock.patch.object(files, "MAX_UPLOAD_BYTES", 10):
            with self.assertRaises(HTTPException) as caught:
                self.upload("a.sql", b"x" * 11)
        self.assertEqual(caught.exception.status_code, 413)
        self.assertEqual((self.folder / "a.sql").read_bytes(), b"first")
        self.assertEqual([p.name for p in self.folder.iterdir()], ["a.sql"])

    def test_upload_replaces_a_file_when_it_succeeds(self) -> None:
        self.upload("a.sql", b"first")
        self.upload("a.sql", b"second")
        self.assertEqual((self.folder / "a.sql").read_bytes(), b"second")

    def test_names_with_spaces_open(self) -> None:
        for name in ("my dump (1).sql", "données.sql"):
            (self.folder / name).write_text("x")
            self.assertTrue(storage.safe_path(name).is_file())
        self.assertEqual(len(storage.list_files()), 2)

    def test_unsafe_names_are_refused(self) -> None:
        for name in ("../a.sql", "..\\a.sql", "a/b.sql", "c:a.sql", ".sql", ".a.sql", "",
                     "NUL.sql", "con.sql", "a\0.sql", "a.exe", "/etc/a.sql"):
            with self.subTest(name=name), self.assertRaises(storage.StorageError):
                storage.safe_path(name)


if __name__ == "__main__":
    unittest.main()
