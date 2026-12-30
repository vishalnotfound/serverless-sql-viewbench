"""Zero-database SQL dump parser.

Parsing is split in two phases so that large dumps stay fast:

1. ``parse`` walks the file once, collecting table definitions and recording the
   *character spans* of every row found in ``INSERT`` statements and ``COPY``
   blocks. Row values are never materialised here, so a large dump costs one scan
   plus a list of int pairs.
2. ``read_rows`` slices and decodes only the tuples belonging to the requested
   page.

The scanners jump between interesting characters with compiled regexes rather
than looping character by character in Python, which keeps the single pass fast.
Strings and comments are always matched whole, so nothing inside them is ever
mistaken for SQL. ``static/worker.js`` implements the same grammar.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

# --- statement level patterns -------------------------------------------------

_IDENT = r"(?:`[^`]+`|\"[^\"]+\"|\[[^\]]+\]|[\w$]+)"
_QUALIFIED = _IDENT + r"(?:\s*\.\s*" + _IDENT + r")*"

_CREATE_HEAD = (
    r"\bCREATE\s+(?:TEMPORARY\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"
    r"(?P<create>" + _QUALIFIED + r")\s*\("
)
_INSERT_HEAD = (
    r"\bINSERT\s+(?:LOW_PRIORITY\s+|DELAYED\s+|HIGH_PRIORITY\s+|IGNORE\s+)*INTO\s+"
    r"(?P<insert>" + _QUALIFIED + r")\s*(?P<insert_columns>\([^()]*\))?\s*VALUES\s*"
)
_ALTER_HEAD = r"\bALTER\s+TABLE\s+(?:ONLY\s+)?(?P<alter>" + _QUALIFIED + r")\s+"
_COPY_HEAD = (
    r"\bCOPY\s+(?P<copy>" + _QUALIFIED + r")\s*(?P<copy_columns>\([^()]*\))?\s*"
    r"FROM\s+STDIN\b(?P<copy_options>[^;]*);"
)

# --- fragment level patterns --------------------------------------------------

_FK_RE = re.compile(
    r"FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+(" + _QUALIFIED + r")\s*(?:\(([^)]*)\))?",
    re.IGNORECASE,
)
_INLINE_REF_RE = re.compile(
    r"\bREFERENCES\s+(" + _QUALIFIED + r")\s*(?:\(([^)]*)\))?", re.IGNORECASE
)
_PK_RE = re.compile(r"PRIMARY\s+KEY\s*\(([^)]*)\)", re.IGNORECASE)
_UNIQUE_RE = re.compile(r"UNIQUE\s+(?:KEY|INDEX)?\s*\w*\s*\(([^)]*)\)", re.IGNORECASE)
_QUALIFIED_RE = re.compile(_QUALIFIED)
_IDENT_RE = re.compile(_IDENT)
_CONSTRAINT_RE = re.compile(r"^CONSTRAINT\s+" + _IDENT + r"\s+", re.IGNORECASE)
_NAME_RE = re.compile(r"(" + _IDENT + r")\s*(.*)$", re.DOTALL)
_TYPE_RE = re.compile(r"^([A-Za-z][\w ]*?)\s*(\([^)]*\))?(?:\s|$)")
_DEFAULT_RE = re.compile(r"\bDEFAULT\s+('(?:[^']|'')*'|[^\s,]+)", re.IGNORECASE)
_ADD_PK_RE = re.compile(r"ADD\s+(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY", re.IGNORECASE)

# What starts a table-level constraint rather than a column. KEY, INDEX and the
# like are also legal column names, so `KEY name (column)` has to be told apart
# from a column such as `key varchar(255)`. Quoted names never match.
_CONSTRAINT_START_RE = re.compile(
    r"(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CONSTRAINT|PERIOD\s+FOR"
    r"|(?:FULLTEXT|SPATIAL)\s+(?:KEY|INDEX))\b"
    r"|CHECK\s*\(|EXCLUDE\s*(?:USING\b|\()"
    r"|(?:KEY|INDEX|FULLTEXT|SPATIAL)\b\s*(?:" + _IDENT + r")?\s*(?:USING\s+\w+\s*)?"
    r"\((?!\s*(?:\d+\s*[,)]|MAX\s*\)|'))",
    re.IGNORECASE,
)

_NUMBER_RE = re.compile(r"^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$")
_INDEX_SIZE_RE = re.compile(r"\s*\(\s*\d+\s*\)\s*$")
_SORT_ORDER_RE = re.compile(r"\s+(ASC|DESC)$", re.IGNORECASE)
# Largest integer a browser can hold exactly; anything beyond is sent as text.
_MAX_SAFE_INTEGER = 2**53

_COPY_LINE_RE = re.compile(r"[^\n]*\n|[^\n]+$")
_COPY_END_RE = re.compile(r"^\\\.\r?$", re.MULTILINE)
_COPY_OTHER_FORMAT_RE = re.compile(r"\b(?:CSV|BINARY|DELIMITER|NULL)\b", re.IGNORECASE)


# --- dialects -----------------------------------------------------------------


class Dialect:
    """Token patterns for one flavour of SQL.

    MySQL treats a backslash inside a string as an escape. Standard SQL, which
    PostgreSQL and SQLite follow, treats it as a plain character except in
    ``E'...'`` strings, so ``'C:\\'`` is complete in one and unfinished in the other.
    Every alternative starts with a literal, which lets ``re`` skip ahead quickly.
    """

    def __init__(self, backslash_escapes: bool) -> None:
        self.backslash_escapes = backslash_escapes
        escaped = r"'[^'\\]*(?:(?:\\.|'')[^'\\]*)*'"
        if backslash_escapes:
            strings = escaped + r'|"[^"\\]*(?:(?:\\.|"")[^"\\]*)*"'
            comments = r"--[^\n]*|/\*.*?(?:\*/|\Z)|\#[^\n]*"
        else:
            strings = (
                r"'[^']*(?:''[^']*)*'"
                r'|"[^"]*(?:""[^"]*)*"'
                r"|E(?<![\w$]E)" + escaped + r"|e(?<![\w$]e)" + escaped
            )
            comments = r"--[^\n]*|/\*.*?(?:\*/|\Z)"

        names = r"`[^`]*`"
        self.rows = re.compile(
            strings + "|" + comments + r"""|\(|\)|;|'|\"""", re.DOTALL
        )
        self.values = re.compile(strings + "|" + comments + r"|\(|\)|,", re.DOTALL)
        self.ddl = re.compile(
            strings + "|" + names + "|" + comments + r"|\(|\)|,|;", re.DOTALL
        )
        self.opaque = re.compile(strings + "|" + names + "|" + comments, re.DOTALL)
        self.statement = re.compile(
            "|".join(
                [strings, names, comments, _CREATE_HEAD, _INSERT_HEAD, _ALTER_HEAD, _COPY_HEAD]
            ),
            re.DOTALL | re.IGNORECASE,
        )

    def strip_comments(self, text: str) -> str:
        return self.opaque.sub(lambda m: " " if m.group()[0] in "-/#" else m.group(), text)


_BACKSLASH = Dialect(True)
_STANDARD = Dialect(False)

_DETECT_LIMIT = 64 * 1024
_STANDARD_HEADER_RE = re.compile(
    r"PostgreSQL database dump|standard_conforming_strings\s*=\s*on|PRAGMA\s+foreign_keys"
    r"|\bCOPY\s[^;]*\bFROM\s+STDIN\b",
    re.IGNORECASE,
)
_MYSQL_HINT_RE = re.compile(
    r"`|\bENGINE\s*=|\bAUTO_INCREMENT\b|MySQL|MariaDB|/\*!\d|\\'\w", re.IGNORECASE
)
_STANDARD_HINT_RE = re.compile(
    r"\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.|[\"\[])"
    r"|pg_catalog|\bnextval\("
    # a string closing right after a lone backslash at the end of a statement
    r"|(?<!\\)(?:\\\\)*\\'\s*\)\s*;\s*(?:\n|$)",
    re.IGNORECASE,
)


def detect_dialect(content: str) -> Dialect:
    """Choose the string rules from the start of the dump; MySQL when unclear."""
    head = content[:_DETECT_LIMIT]
    if _STANDARD_HEADER_RE.search(head):
        return _STANDARD
    if _MYSQL_HINT_RE.search(head):
        return _BACKSLASH
    return _STANDARD if _STANDARD_HINT_RE.search(head) else _BACKSLASH


# --- data model ---------------------------------------------------------------


@dataclass
class Column:
    name: str
    type: str
    nullable: bool = True
    default: str | None = None
    is_pk: bool = False
    is_unique: bool = False
    auto_increment: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "type": self.type,
            "nullable": self.nullable,
            "default": self.default,
            "is_pk": self.is_pk,
            "is_unique": self.is_unique,
            "auto_increment": self.auto_increment,
        }


@dataclass
class ForeignKey:
    columns: list[str]
    ref_table: str
    ref_columns: list[str]

    def to_dict(self) -> dict[str, Any]:
        return {
            "columns": self.columns,
            "ref_table": self.ref_table,
            "ref_columns": self.ref_columns,
        }


@dataclass
class Segment:
    """The rows of one INSERT statement or COPY block."""

    columns: list[str] | None  # column order, when the statement names one
    spans: list[tuple[int, int]]
    copy: bool = False


@dataclass
class Table:
    name: str
    columns: list[Column] = field(default_factory=list)
    primary_key: list[str] = field(default_factory=list)
    foreign_keys: list[ForeignKey] = field(default_factory=list)
    row_count: int = 0
    segments: list[Segment] = field(default_factory=list, repr=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "columns": [c.to_dict() for c in self.columns],
            "primary_key": self.primary_key,
            "foreign_keys": [fk.to_dict() for fk in self.foreign_keys],
            "row_count": self.row_count,
            "column_count": len(self.columns),
        }


@dataclass
class Dump:
    tables: list[Table]
    content: str = field(repr=False, default="")
    dialect: Dialect = field(repr=False, default=_BACKSLASH)

    def table(self, name: str) -> Table | None:
        lowered = name.lower()
        for table in self.tables:
            if table.name.lower() == lowered:
                return table
        return None

    def to_dict(self) -> dict[str, Any]:
        return {
            "tables": [t.to_dict() for t in self.tables],
            "table_count": len(self.tables),
            "row_count": sum(t.row_count for t in self.tables),
        }


# --- low level scanners -------------------------------------------------------


def _unquote(name: str) -> str:
    """Strip backtick/quote/bracket delimiters and any schema qualifier."""
    name = name.strip()
    if "." in name and _QUALIFIED_RE.fullmatch(name):
        name = _IDENT_RE.findall(name)[-1]
    if len(name) >= 2 and name[0] in "`\"[":
        name = name[1:-1]
    return name.strip()


def _split_identifiers(text: str) -> list[str]:
    names = []
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        part = _INDEX_SIZE_RE.sub("", part)
        part = _SORT_ORDER_RE.sub("", part)
        names.append(_unquote(part))
    return names


def _match_paren(s: str, i: int, dialect: Dialect) -> int:
    """Given ``i`` just past an opening paren, return the index of its closer."""
    depth = 1
    for match in dialect.ddl.finditer(s, i):
        ch = s[match.start()]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return match.start()
    return len(s)


def _split_top_level(body: str, dialect: Dialect) -> list[str]:
    """Split a CREATE TABLE body on commas that are neither nested nor quoted."""
    items: list[str] = []
    start = 0
    depth = 0
    for match in dialect.ddl.finditer(body):
        ch = body[match.start()]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            items.append(body[start : match.start()])
            start = match.end()
    items.append(body[start:])
    return [item.strip() for item in items if item.strip()]


# --- CREATE TABLE -------------------------------------------------------------


def _parse_column(item: str, table: Table, dialect: Dialect) -> None:
    name_match = _NAME_RE.match(item)
    if not name_match:
        return
    name = _unquote(name_match.group(1))
    rest = name_match.group(2).strip()

    type_match = _TYPE_RE.match(rest)
    if type_match:
        col_type = type_match.group(1).strip()
        if type_match.group(2):
            col_type += type_match.group(2).replace(" ", "")
    else:
        col_type = rest.split()[0] if rest else ""

    # Words inside a COMMENT or DEFAULT string say nothing about the column.
    bare = dialect.opaque.sub(lambda m: "''" if m.group()[-1] == "'" else m.group(), rest)
    upper = bare.upper()
    column = Column(
        name=name,
        type=col_type.upper() or "?",
        nullable="NOT NULL" not in upper,
        auto_increment="AUTO_INCREMENT" in upper or "AUTOINCREMENT" in upper,
        is_pk="PRIMARY KEY" in upper,
        is_unique="UNIQUE" in upper,
    )

    default = _DEFAULT_RE.search(rest)
    if default:
        column.default = default.group(1)

    if column.is_pk and name not in table.primary_key:
        table.primary_key.append(name)

    ref = _INLINE_REF_RE.search(bare)
    if ref:
        table.foreign_keys.append(
            ForeignKey(
                columns=[name],
                ref_table=_unquote(ref.group(1)),
                ref_columns=_split_identifiers(ref.group(2) or ""),
            )
        )

    table.columns.append(column)


def _parse_constraint(item: str, table: Table) -> None:
    item = _CONSTRAINT_RE.sub("", item).strip()
    upper = item.upper()

    foreign_key = _FK_RE.search(item)
    if foreign_key:
        table.foreign_keys.append(
            ForeignKey(
                columns=_split_identifiers(foreign_key.group(1)),
                ref_table=_unquote(foreign_key.group(2)),
                ref_columns=_split_identifiers(foreign_key.group(3) or ""),
            )
        )
        return

    if upper.startswith("PRIMARY"):
        primary = _PK_RE.search(item)
        if primary:
            for name in _split_identifiers(primary.group(1)):
                if name not in table.primary_key:
                    table.primary_key.append(name)
        return

    if upper.startswith("UNIQUE"):
        unique = _UNIQUE_RE.search(item)
        if unique:
            names = set(_split_identifiers(unique.group(1)))
            for column in table.columns:
                if column.name in names:
                    column.is_unique = True


def _parse_create(body: str, name: str, dialect: Dialect) -> Table:
    table = Table(name=name)
    for item in _split_top_level(dialect.strip_comments(body), dialect):
        if _CONSTRAINT_START_RE.match(item):
            _parse_constraint(item, table)
        else:
            _parse_column(item, table, dialect)

    primary = set(table.primary_key)
    for column in table.columns:
        if column.name in primary:
            column.is_pk = True
    return table


# --- INSERT and COPY ----------------------------------------------------------


def _scan_row_spans(s: str, pos: int, dialect: Dialect) -> tuple[list[tuple[int, int]], int]:
    """Collect the span of every top-level tuple until the statement terminator.

    Returns the spans (excluding the surrounding parentheses) and the index just
    past the closing semicolon, so the caller can resume scanning from there.
    """
    spans: list[tuple[int, int]] = []
    depth = 0
    start = pos
    for match in dialect.rows.finditer(s, pos):
        at = match.start()
        ch = s[at]
        if ch == "(":
            depth += 1
            if depth == 1:
                start = at + 1
        elif ch == ")":
            if depth == 1:
                spans.append((start, at))
            if depth:
                depth -= 1
        elif ch == ";":
            if depth == 0:
                return spans, at + 1
        elif match.end() == at + 1:  # a quote that never closes
            break
    return spans, len(s)


def _scan_copy_spans(s: str, pos: int) -> tuple[list[tuple[int, int]], int]:
    """Collect the span of every line of a COPY block, up to its ``\\.`` marker."""
    start = s.find("\n", pos) + 1
    if not start:
        return [], len(s)
    marker = _COPY_END_RE.search(s, start)
    end = marker.start() if marker else len(s)
    spans = [
        (m.start(), m.end() - 1 if s[m.end() - 1] == "\n" else m.end())
        for m in _COPY_LINE_RE.finditer(s, start, end)
    ]
    return spans, marker.end() if marker else end


_ESCAPES = {
    "\\n": "\n",
    "\\r": "\r",
    "\\t": "\t",
    "\\0": "\0",
    "\\'": "'",
    '\\"': '"',
    "\\\\": "\\",
    "\\Z": "\x1a",
    "\\b": "\b",
}
_ESCAPE_RE = re.compile(r"\\.|''", re.DOTALL)

_COPY_ESCAPES = {"b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t", "v": "\v"}
_COPY_ESCAPE_RE = re.compile(r"\\(.)", re.DOTALL)


def _unescape(match: re.Match[str]) -> str:
    return _ESCAPES.get(match.group(), match.group()[1])


def _parse_copy_line(line: str) -> list[Any]:
    """Decode one line of COPY text format: tab separated, ``\\N`` for NULL."""
    return [
        None
        if value == "\\N"
        else _COPY_ESCAPE_RE.sub(lambda m: _COPY_ESCAPES.get(m.group(1), m.group(1)), value)
        for value in line.removesuffix("\r").split("\t")
    ]


def _coerce(raw: str, dialect: Dialect) -> Any:
    token = raw.strip()
    if not token:
        return None
    upper = token.upper()
    if upper == "NULL":
        return None
    if upper in ("TRUE", "FALSE"):
        return upper == "TRUE"
    escapes = dialect.backslash_escapes
    if not escapes and token[:2] in ("E'", "e'"):
        escapes = True
        token = token[1:]
    if len(token) >= 2 and token[0] == "'" and token[-1] == "'":
        inner = token[1:-1]
        if escapes and "\\" in inner:
            return _ESCAPE_RE.sub(_unescape, inner)
        return inner.replace("''", "'")
    if len(token) >= 2 and token[0] == '"' and token[-1] == '"':
        return token[1:-1].replace('""', '"')
    if _NUMBER_RE.match(token):
        # Keep the dump's own text when a number would not round-trip, so a
        # DECIMAL(10,2) of 49.00 is not displayed as 49, and an id too large for
        # a browser's numbers keeps its last digits.
        try:
            whole = int(token)
        except ValueError:
            value = float(token)
            return value if repr(value) == token else token
        return whole if str(whole) == token and abs(whole) <= _MAX_SAFE_INTEGER else token
    return token


def _parse_tuple(s: str, dialect: Dialect) -> list[Any]:
    """Decode a single ``(...)`` payload into Python values."""
    if "--" in s or "/*" in s or "#" in s:
        s = dialect.strip_comments(s)
    values: list[Any] = []
    start = 0
    depth = 0
    for match in dialect.values.finditer(s):
        ch = s[match.start()]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            values.append(_coerce(s[start : match.start()], dialect))
            start = match.end()
    values.append(_coerce(s[start:], dialect))
    return values


# --- ALTER TABLE (constraints added after the CREATE, as pg_dump does) ---------


def _alter_body(content: str, pos: int, dialect: Dialect) -> str:
    """The rest of an ALTER statement, without its comments."""
    end = len(content)
    for match in dialect.ddl.finditer(content, pos):
        if content[match.start()] == ";":
            end = match.start()
            break
    return dialect.strip_comments(content[pos:end])


def _apply_alters(alters: list[tuple[str, str]], by_name: dict[str, Table]) -> None:
    for name, body in alters:
        table = by_name.get(name.lower())
        if table is None:
            continue
        for foreign_key in _FK_RE.finditer(body):
            table.foreign_keys.append(
                ForeignKey(
                    columns=_split_identifiers(foreign_key.group(1)),
                    ref_table=_unquote(foreign_key.group(2)),
                    ref_columns=_split_identifiers(foreign_key.group(3) or ""),
                )
            )
        if _ADD_PK_RE.search(body):
            primary = _PK_RE.search(body)
            if primary:
                for name in _split_identifiers(primary.group(1)):
                    if name not in table.primary_key:
                        table.primary_key.append(name)
                names = set(table.primary_key)
                for column in table.columns:
                    if column.name in names:
                        column.is_pk = True


# --- public API ---------------------------------------------------------------


def parse(content: str) -> Dump:
    """Parse a dump into tables plus row-span indexes (one pass over the text)."""
    dialect = detect_dialect(content)
    tables: list[Table] = []
    by_name: dict[str, Table] = {}
    alters: list[tuple[str, str]] = []

    def add_rows(name: str, column_list: str | None, spans, copy: bool) -> None:
        table = by_name.get(name.lower())
        if table is None:
            # Data without a CREATE TABLE: synthesise a table so it stays visible.
            table = Table(name=name)
            tables.append(table)
            by_name[name.lower()] = table
        columns = _split_identifiers(column_list[1:-1]) if column_list else None
        if columns and not table.columns:
            table.columns = [Column(name=c, type="?") for c in columns]
        table.segments.append(Segment(columns, spans, copy))
        table.row_count += len(spans)

    pos = 0
    while match := dialect.statement.search(content, pos):
        pos = match.end()
        if match["insert"]:
            spans, pos = _scan_row_spans(content, pos, dialect)
            add_rows(_unquote(match["insert"]), match["insert_columns"], spans, copy=False)
        elif match["copy"]:
            spans, pos = _scan_copy_spans(content, pos)
            if _COPY_OTHER_FORMAT_RE.search(match["copy_options"]):
                spans = []  # not the text format pg_dump writes
            add_rows(_unquote(match["copy"]), match["copy_columns"], spans, copy=True)
        elif match["create"]:
            close = _match_paren(content, pos, dialect)
            table = _parse_create(content[pos:close], _unquote(match["create"]), dialect)
            pos = close
            key = table.name.lower()
            existing = by_name.get(key)
            if existing is not None:  # a redefinition wins, but keeps the data
                table.segments = existing.segments
                table.row_count = existing.row_count
                tables[next(i for i, t in enumerate(tables) if t is existing)] = table
            else:
                tables.append(table)
            by_name[key] = table
        elif match["alter"]:
            alters.append((_unquote(match["alter"]), _alter_body(content, pos, dialect)))

    _apply_alters(alters, by_name)
    return Dump(tables=tables, content=content, dialect=dialect)


def read_rows(
    dump: Dump,
    table: Table,
    offset: int,
    limit: int,
    query: str = "",
) -> tuple[list[str], list[list[Any]], int]:
    """Decode one page of rows. Only the requested tuples are parsed."""
    content = dump.content
    columns = [c.name for c in table.columns]
    needle = query.strip().lower()

    if needle:
        selected = [
            (segment, span)
            for segment in table.segments
            for span in segment.spans
            if needle in content[span[0] : span[1]].lower()
        ]
        total = len(selected)
        window = selected[offset : offset + limit]
    else:
        # Walk to the page by skipping whole INSERT statements, so deep pages cost
        # the same as the first one.
        total = table.row_count
        window = []
        skip = offset
        remaining = limit
        for segment in table.segments:
            spans = segment.spans
            if remaining <= 0:
                break
            if skip >= len(spans):
                skip -= len(spans)
                continue
            chunk = spans[skip : skip + remaining]
            window.extend((segment, span) for span in chunk)
            remaining -= len(chunk)
            skip = 0

    rows: list[list[Any]] = []
    for segment, (start, end) in window:
        segment_columns = segment.columns
        if segment.copy:
            values = _parse_copy_line(content[start:end])
        else:
            values = _parse_tuple(content[start:end], dump.dialect)
        if segment_columns and columns and segment_columns != columns:
            lookup = dict(zip(segment_columns, values))
            values = [lookup.get(name) for name in columns]
        elif columns:
            values = (values + [None] * len(columns))[: len(columns)]
        rows.append(values)

    if not columns and rows:  # data-only table: label columns positionally
        columns = ["col_%d" % (i + 1) for i in range(max(len(r) for r in rows))]
    return columns, rows, total
