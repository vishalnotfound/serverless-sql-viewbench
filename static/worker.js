/* SQL Dump Viewbench - indexing worker.
 *
 * Runs off the main thread and never loads the dump into memory. One "table of
 * contents" pass records where every statement lives; after that, a page costs
 * only the bytes behind the rows on screen.
 *
 * The scanner works on raw bytes. ASCII delimiters can never appear inside a
 * UTF-8 multi-byte sequence (continuation bytes are all >= 0x80), so this is
 * safe without decoding; only rows that get displayed are decoded.
 *
 * services/parser.py implements the same grammar; tests/ compares the two.
 */
"use strict";

var QUOTE = 39, DQUOTE = 34, BTICK = 96, BSLASH = 92, SEMI = 59;
var DASH = 45, HASH = 35, SLASH = 47, STAR = 42, NL = 10, OPEN = 40, CLOSE = 41;
var CR = 13, DOT = 46;

var M_CODE = 0, M_STRING = 1, M_LINE = 2, M_BLOCK = 3, M_COPY = 4;

// Progress through the "\\." line that ends a COPY block.
var C_INSIDE = 0, C_LINE_START = 1, C_SLASH = 2, C_DOT = 3, C_HEADER = 4;

var CHUNK = 8 * 1024 * 1024;    // 8MB x4 concurrent measured fastest
var READ_AHEAD = 4;
var HEAD_LIMIT = 64 * 1024;     // bytes kept to identify a statement
var DDL_LIMIT = 1024 * 1024;    // bytes kept for CREATE / ALTER bodies
var ROW_WINDOW = 256 * 1024;    // first read when fetching a page
var MAX_WINDOW = 64 * 1024 * 1024;
var DETECT_LIMIT = 64 * 1024;   // bytes read to recognise the SQL dialect
var CHECKPOINT_CAP = 200000;    // per table; stride grows to stay under this
var SEARCH_CAP = 20000;         // matches collected before a search stops

var file = null;
var tables = [];
var byName = Object.create(null);
var cursors = Object.create(null);   // table -> Map(page -> position)
var searches = Object.create(null);  // table + query -> matching row spans
var cancelled = Object.create(null);

/* MySQL treats a backslash inside a string as an escape. Standard SQL, which
 * PostgreSQL and SQLite follow, treats it as a plain character except in
 * E'...' strings, so 'C:\\' is complete in one and unfinished in the other. */
var backslashEscapes = true;

var decoder = new TextDecoder("utf-8");
var encoder = new TextEncoder();

// ---------------------------------------------------------------- utilities

function lower(value) { return String(value).toLowerCase(); }

function unquote(name) {
  name = String(name).trim();
  if (name.indexOf(".") !== -1 && QUALIFIED_ONLY.test(name)) {
    var parts = name.match(new RegExp(IDENT, "g"));
    name = parts[parts.length - 1];
  }
  if (name.length >= 2 && (name[0] === "`" || name[0] === '"' || name[0] === "[")) {
    name = name.slice(1, -1);
  }
  return name.trim();
}

function splitIdentifiers(text) {
  var out = [];
  String(text).split(",").forEach(function (part) {
    part = part.trim().replace(/\s*\(\s*\d+\s*\)\s*$/, "").replace(/\s+(ASC|DESC)$/i, "");
    if (part) out.push(unquote(part));
  });
  return out;
}

function byteLength(text) { return encoder.encode(text).length; }

function readBytes(start, end) {
  return file.slice(start, end).arrayBuffer().then(function (buffer) {
    return new Uint8Array(buffer);
  });
}

// Sequential chunks with several reads in flight; concurrency measured at
// roughly 1.75x the throughput of sequential reads.
function chunkReader(start, end) {
  var pos = start;
  var queue = [];
  function push() {
    if (pos >= end) return;
    var from = pos;
    var to = Math.min(pos + CHUNK, end);
    pos = to;
    queue.push({ base: from, promise: readBytes(from, to) });
  }
  for (var i = 0; i < READ_AHEAD; i++) push();
  return function next() {
    if (!queue.length) return null;
    var item = queue.shift();
    push();
    return item.promise.then(function (bytes) {
      return { base: item.base, bytes: bytes };
    });
  };
}

// ---------------------------------------------------------------- dialect

var STANDARD_HEADER = /PostgreSQL database dump|standard_conforming_strings\s*=\s*on|PRAGMA\s+foreign_keys|\bCOPY\s[^;]*\bFROM\s+STDIN\b/i;
var MYSQL_HINT = /`|\bENGINE\s*=|\bAUTO_INCREMENT\b|MySQL|MariaDB|\/\*!\d|\\'\w/i;
// The last case is a string closing right after a lone backslash at the end of
// a statement.
var STANDARD_HINT = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.|["[])|pg_catalog|\bnextval\(|(?<!\\)(?:\\\\)*\\'\s*\)\s*;\s*(?:\n|$)/i;

// Choose the string rules from the start of the dump; MySQL when unclear.
function detectBackslashEscapes(head) {
  if (STANDARD_HEADER.test(head)) return false;
  return MYSQL_HINT.test(head) || !STANDARD_HINT.test(head);
}

// ---------------------------------------------------------------- TOC scanner

function newScanState() {
  return {
    mode: M_CODE,
    quote: 0,
    carryBackslashes: 0,
    pendingQuote: false,   // chunk ended on a possible closing quote
    pendingByte: 0,        // chunk ended on the '-' or '/' of a comment marker
    pendingStar: false,    // chunk ended on the '*' of a closing comment marker
    escaping: true,        // whether backslashes escape in the current string
    last: 0,               // the final two bytes of the previous chunk
    beforeLast: 0,
    copy: null,            // the COPY block being read
    copyStage: C_HEADER,
    lineStart: 0,
    stmtStart: -1,
    pieces: null,
    captured: 0,
    limit: HEAD_LIMIT,
    from: 0,
    capturing: false,
  };
}

function beginStatement(state, offset, absolute) {
  state.stmtStart = absolute;
  state.pieces = [];
  state.captured = 0;
  state.limit = HEAD_LIMIT;
  state.from = offset;
  state.capturing = true;
}

function capture(state, bytes, upto) {
  if (!state.capturing) { state.from = upto; return; }
  var room = state.limit - state.captured;
  if (room <= 0) { state.capturing = false; state.from = upto; return; }
  var to = Math.min(upto, state.from + room);
  if (to > state.from) {
    state.pieces.push(bytes.slice(state.from, to));
    state.captured += to - state.from;
    // Once the head is known, DDL is worth keeping in full.
    if (state.pieces.length === 1 && state.limit === HEAD_LIMIT &&
        /^\s*(CREATE|ALTER)\b/i.test(decoder.decode(state.pieces[0].subarray(0, 32)))) {
      state.limit = DDL_LIMIT;
    }
  }
  state.from = upto;
}

function capturedText(state) {
  if (!state.pieces || !state.pieces.length) return "";
  if (state.pieces.length === 1) return decoder.decode(state.pieces[0]);
  var merged = new Uint8Array(state.captured);
  var at = 0;
  state.pieces.forEach(function (piece) { merged.set(piece, at); at += piece.length; });
  return decoder.decode(merged);
}

/* Walk one chunk, calling onStatement(start, semicolon, text) per statement.
 * Comments and quoted strings are honoured, so a ';' or an apostrophe inside
 * them never terminates a statement early. */
function scanChunk(bytes, base, state, onStatement) {
  var n = bytes.length;
  var i = 0;

  if (state.pendingQuote) {                    // resolve a quote left hanging
    state.pendingQuote = false;
    if (bytes[0] === state.quote) i = 1;       // doubled -> still inside
    else state.mode = M_CODE;
  }
  if (state.pendingByte) {                     // resolve a split comment marker
    var previous = state.pendingByte;
    state.pendingByte = 0;
    if (previous === DASH && bytes[0] === DASH) { state.mode = M_LINE; i = 1; }
    else if (previous === SLASH && bytes[0] === STAR) { state.mode = M_BLOCK; i = 1; }
  }
  if (state.pendingStar) {                     // resolve a split comment end
    state.pendingStar = false;
    if (bytes[0] === SLASH) { state.mode = M_CODE; i = 1; }
  }
  state.from = 0;                              // the resolved byte is still captured

  while (i < n) {
    if (state.mode === M_STRING) {
      var q = bytes.indexOf(state.quote, i);
      if (q < 0) {
        var run = 0, tail = n - 1;
        while (tail >= 0 && bytes[tail] === BSLASH) { run++; tail--; }
        state.carryBackslashes = run + (tail < 0 ? state.carryBackslashes : 0);
        i = n;
        break;
      }
      if (state.escaping) {
        var slashes = 0, k = q - 1;
        while (k >= 0 && bytes[k] === BSLASH) { slashes++; k--; }
        if (k < 0) slashes += state.carryBackslashes;
        state.carryBackslashes = 0;
        if (slashes % 2 === 1) { i = q + 1; continue; }
      }
      state.carryBackslashes = 0;
      if (q + 1 < n) {
        if (bytes[q + 1] === state.quote) { i = q + 2; continue; }   // doubled
        state.mode = M_CODE;
        i = q + 1;
        continue;
      }
      state.pendingQuote = true;               // decide on the next chunk
      i = n;
      break;
    }

    if (state.mode === M_LINE) {
      var nl = bytes.indexOf(NL, i);
      if (nl < 0) { i = n; break; }
      state.mode = M_CODE;
      i = nl + 1;
      continue;
    }

    if (state.mode === M_BLOCK) {
      var star = bytes.indexOf(STAR, i);
      if (star < 0) { i = n; break; }
      if (star + 1 >= n) { state.pendingStar = true; i = n; break; }
      if (bytes[star + 1] === SLASH) { state.mode = M_CODE; i = star + 2; continue; }
      i = star + 1;
      continue;
    }

    if (state.mode === M_COPY) {
      if (state.copyStage === C_INSIDE || state.copyStage === C_HEADER) {
        var eol = bytes.indexOf(NL, i);
        if (eol < 0) { i = n; break; }
        i = eol + 1;
        state.lineStart = base + i;
        if (state.copyStage === C_HEADER) state.copy.start = state.lineStart;
        state.copyStage = C_LINE_START;
        continue;
      }
      var c = bytes[i];
      if (state.copyStage === C_LINE_START && c === BSLASH) { state.copyStage = C_SLASH; i++; }
      else if (state.copyStage === C_SLASH && c === DOT) { state.copyStage = C_DOT; i++; }
      else if (state.copyStage === C_DOT && (c === NL || c === CR)) {
        finishCopy(state, state.lineStart);
        state.from = i;
      } else state.copyStage = C_INSIDE;       // an ordinary row, re-read from here
      continue;
    }

    var b = bytes[i];

    // Comments are recognised before a statement can open, otherwise a comment
    // sitting above a statement becomes part of it and anchored patterns such
    // as /^\s*CREATE/ stop matching.
    if (b === DASH) {
      if (i + 1 >= n) { state.pendingByte = DASH; i = n; break; }
      if (bytes[i + 1] === DASH) { state.mode = M_LINE; i += 2; continue; }
    } else if (b === SLASH) {
      if (i + 1 >= n) { state.pendingByte = SLASH; i = n; break; }
      if (bytes[i + 1] === STAR) { state.mode = M_BLOCK; i += 2; continue; }
    } else if (b === HASH && backslashEscapes) {
      state.mode = M_LINE;
      i++;
      continue;
    }

    if (state.stmtStart < 0 && b > 32) beginStatement(state, i, base + i);

    if (b === QUOTE || b === DQUOTE || b === BTICK) {
      state.mode = M_STRING;
      state.quote = b;
      state.escaping = b !== BTICK && (backslashEscapes || (b === QUOTE && isEscapePrefix(
        i > 0 ? bytes[i - 1] : state.last,
        i > 1 ? bytes[i - 2] : i === 1 ? state.last : state.beforeLast)));
      i++;
    } else if (b === SEMI) {
      capture(state, bytes, i);
      if (state.stmtStart >= 0) {
        state.copy = onStatement(state.stmtStart, base + i, capturedText(state)) || null;
        if (state.copy) { state.mode = M_COPY; state.copyStage = C_HEADER; }
      }
      state.stmtStart = -1;
      state.capturing = false;
      state.pieces = null;
      i++;
      state.from = i;
    } else {
      i++;
    }
  }

  capture(state, bytes, n);
  state.from = 0;
  state.beforeLast = n > 1 ? bytes[n - 2] : state.last;
  state.last = bytes[n - 1];
}

// The E in E'...' turns backslash escapes on in standard SQL, unless it is only
// the last letter of a longer word.
function isEscapePrefix(byte, before) {
  return (byte === 69 || byte === 101) && !(
    (before >= 48 && before <= 57) || (before >= 65 && before <= 90) ||
    (before >= 97 && before <= 122) || before === 95 || before === 36);
}

function finishCopy(state, end) {
  var block = state.copy;
  state.copy = null;
  state.mode = M_CODE;
  if (block.skip || !(end > block.start)) return;
  block.table.spans.push({ start: block.start, end: end, columns: block.columns, copy: true });
  block.table.bytes += end - block.start;
}

// ---------------------------------------------------------------- DDL parsing

var IDENT = "(?:`[^`]+`|\"[^\"]+\"|\\[[^\\]]+\\]|[\\w$]+)";
var QUALIFIED = IDENT + "(?:\\s*\\.\\s*" + IDENT + ")*";
var QUALIFIED_ONLY = new RegExp("^" + QUALIFIED + "$");
var CREATE_RE = new RegExp("^\\s*CREATE\\s+(?:TEMPORARY\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(" + QUALIFIED + ")\\s*\\(", "i");
var INSERT_RE = new RegExp("^\\s*INSERT\\s+(?:LOW_PRIORITY\\s+|DELAYED\\s+|HIGH_PRIORITY\\s+|IGNORE\\s+)*INTO\\s+(" + QUALIFIED + ")\\s*(\\([^()]*\\))?\\s*VALUES\\s*", "i");
var ALTER_RE = new RegExp("^\\s*ALTER\\s+TABLE\\s+(?:ONLY\\s+)?(" + QUALIFIED + ")\\s+", "i");
var COPY_RE = new RegExp("^\\s*COPY\\s+(" + QUALIFIED + ")\\s*(\\([^()]*\\))?\\s*FROM\\s+STDIN\\b([\\s\\S]*)$", "i");
var COPY_OTHER_FORMAT_RE = /\b(?:CSV|BINARY|DELIMITER|NULL)\b/i;
var CONSTRAINT_PREFIX = new RegExp("^CONSTRAINT\\s+" + IDENT + "\\s+", "i");
var COLUMN_HEAD = new RegExp("^(" + IDENT + ")\\s*([\\s\\S]*)$");
/* What starts a table-level constraint rather than a column. KEY, INDEX and the
 * like are also legal column names, so `KEY name (column)` has to be told apart
 * from a column such as `key varchar(255)`. Quoted names never match. */
var CONSTRAINT_START = new RegExp(
  "^(?:(?:PRIMARY\\s+KEY|FOREIGN\\s+KEY|UNIQUE|CONSTRAINT|PERIOD\\s+FOR" +
  "|(?:FULLTEXT|SPATIAL)\\s+(?:KEY|INDEX))\\b" +
  "|CHECK\\s*\\(|EXCLUDE\\s*(?:USING\\b|\\()" +
  "|(?:KEY|INDEX|FULLTEXT|SPATIAL)\\b\\s*(?:" + IDENT + ")?\\s*(?:USING\\s+\\w+\\s*)?" +
  "\\((?!\\s*(?:\\d+\\s*[,)]|MAX\\s*\\)|')))", "i");
var PK_RE = /PRIMARY\s+KEY\s*\(([^)]*)\)/i;
var UNIQUE_RE = /UNIQUE\s+(?:KEY|INDEX)?\s*\w*\s*\(([^)]*)\)/i;
var TYPE_RE = /^([A-Za-z][\w ]*?)\s*(\([^)]*\))?(?:\s|$)/;
var DEFAULT_RE = /\bDEFAULT\s+('(?:[^']|'')*'|[^\s,]+)/i;
var ADD_PK_RE = /ADD\s+(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY/i;

function foreignKeyRe() {
  return new RegExp("FOREIGN\\s+KEY\\s*\\(([^)]*)\\)\\s*REFERENCES\\s+(" + QUALIFIED + ")\\s*(?:\\(([^)]*)\\))?", "ig");
}
function inlineRefRe() {
  return new RegExp("\\bREFERENCES\\s+(" + QUALIFIED + ")\\s*(?:\\(([^)]*)\\))?", "i");
}

// Given the index of an opening quote, the index just past its closing one.
function skipString(text, i) {
  var quote = text[i];
  var escapes = quote !== "`" && (backslashEscapes || (quote === "'" && i > 0 &&
    isEscapePrefix(text.charCodeAt(i - 1), i > 1 ? text.charCodeAt(i - 2) : 0)));
  for (i++; i < text.length; i++) {
    if (escapes && text[i] === "\\") i++;
    else if (text[i] === quote) {
      if (quote !== "`" && text[i + 1] === quote) i++;
      else return i + 1;
    }
  }
  return text.length;
}

function isQuote(c) { return c === "'" || c === '"' || c === "`"; }

// The index just past a comment starting at i, or i when there is none.
function skipComment(text, i) {
  var end = i;
  if ((text[i] === "-" && text[i + 1] === "-") || (text[i] === "#" && backslashEscapes)) {
    end = text.indexOf("\n", i);
  } else if (text[i] === "/" && text[i + 1] === "*") {
    end = text.indexOf("*/", i + 2);
    if (end >= 0) end += 2;
  }
  return end < 0 ? text.length : end;
}

function stripComments(text) {
  var out = "", kept = 0, i = 0;
  while (i < text.length) {
    if (isQuote(text[i])) { i = skipString(text, i); continue; }
    var end = skipComment(text, i);
    if (end === i) { i++; continue; }
    out += text.slice(kept, i) + " ";
    kept = i = end;
  }
  return out + text.slice(kept);
}

// Empty every '...' string, so words inside one say nothing about a column.
function blankStrings(text) {
  var out = "", kept = 0, i = 0;
  while (i < text.length) {
    if (!isQuote(text[i])) { i++; continue; }
    var end = skipString(text, i);
    if (text[i] === "'") { out += text.slice(kept, i) + "''"; kept = end; }
    i = end;
  }
  return out + text.slice(kept);
}

function splitTopLevel(body) {
  var items = [];
  var depth = 0, start = 0, i = 0;
  while (i < body.length) {
    var c = body[i];
    if (isQuote(c)) { i = skipString(body, i); continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) { items.push(body.slice(start, i)); start = i + 1; }
    i++;
  }
  items.push(body.slice(start));
  return items.map(function (item) { return item.trim(); }).filter(Boolean);
}

function matchParen(text, i) {
  var depth = 1;
  while (i < text.length) {
    var c = text[i];
    if (isQuote(c)) { i = skipString(text, i); continue; }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (!depth) return i; }
    i++;
  }
  return text.length;
}

function blankTable(name) {
  return {
    name: name,
    columns: [],
    primary_key: [],
    foreign_keys: [],
    row_count: null,
    spans: [],
    bytes: 0,
    checkpoints: null,
    stride: 0,
  };
}

function parseColumn(item, table) {
  var head = COLUMN_HEAD.exec(item);
  if (!head) return;
  var name = unquote(head[1]);
  var rest = (head[2] || "").trim();
  var typeMatch = TYPE_RE.exec(rest);
  var type = typeMatch
    ? (typeMatch[1] || "").trim() + (typeMatch[2] ? typeMatch[2].replace(/\s+/g, "") : "")
    : (rest.split(/\s+/)[0] || "");
  var bare = blankStrings(rest);
  var upper = bare.toUpperCase();

  var column = {
    name: name,
    type: (type || "?").toUpperCase(),
    nullable: upper.indexOf("NOT NULL") === -1,
    default: null,
    is_pk: upper.indexOf("PRIMARY KEY") !== -1,
    is_unique: upper.indexOf("UNIQUE") !== -1,
    auto_increment: upper.indexOf("AUTO_INCREMENT") !== -1 || upper.indexOf("AUTOINCREMENT") !== -1,
  };
  var def = DEFAULT_RE.exec(rest);
  if (def) column.default = def[1];
  if (column.is_pk && table.primary_key.indexOf(name) === -1) table.primary_key.push(name);

  var ref = inlineRefRe().exec(bare);
  if (ref) {
    table.foreign_keys.push({
      columns: [name],
      ref_table: unquote(ref[1]),
      ref_columns: splitIdentifiers(ref[2] || ""),
    });
  }
  table.columns.push(column);
}

function parseConstraint(item, table) {
  var stripped = item.replace(CONSTRAINT_PREFIX, "").trim();
  var fkRe = foreignKeyRe();
  var fk = fkRe.exec(stripped);
  if (fk) {
    table.foreign_keys.push({
      columns: splitIdentifiers(fk[1]),
      ref_table: unquote(fk[2]),
      ref_columns: splitIdentifiers(fk[3] || ""),
    });
    return;
  }
  if (/^PRIMARY/i.test(stripped)) {
    var pk = PK_RE.exec(stripped);
    if (pk) {
      splitIdentifiers(pk[1]).forEach(function (name) {
        if (table.primary_key.indexOf(name) === -1) table.primary_key.push(name);
      });
    }
    return;
  }
  if (/^UNIQUE/i.test(stripped)) {
    var unique = UNIQUE_RE.exec(stripped);
    if (unique) {
      var names = splitIdentifiers(unique[1]);
      table.columns.forEach(function (column) {
        if (names.indexOf(column.name) !== -1) column.is_unique = true;
      });
    }
  }
}

function parseCreate(text) {
  text = stripComments(text);
  var head = CREATE_RE.exec(text);
  if (!head) return null;
  var table = blankTable(unquote(head[1]));
  var bodyStart = head.index + head[0].length;
  var body = text.slice(bodyStart, matchParen(text, bodyStart));

  splitTopLevel(body).forEach(function (item) {
    if (CONSTRAINT_START.test(item)) parseConstraint(item, table);
    else parseColumn(item, table);
  });

  table.columns.forEach(function (column) {
    if (table.primary_key.indexOf(column.name) !== -1) column.is_pk = true;
  });
  return table;
}

function applyAlter(text) {
  text = stripComments(text);
  var head = ALTER_RE.exec(text);
  if (!head) return;
  var table = byName[lower(unquote(head[1]))];
  if (!table) return;
  var body = text.slice(head.index + head[0].length);

  var fkRe = foreignKeyRe();
  var fk;
  while ((fk = fkRe.exec(body))) {
    table.foreign_keys.push({
      columns: splitIdentifiers(fk[1]),
      ref_table: unquote(fk[2]),
      ref_columns: splitIdentifiers(fk[3] || ""),
    });
  }
  if (ADD_PK_RE.test(body)) {
    var pk = PK_RE.exec(body);
    if (pk) {
      splitIdentifiers(pk[1]).forEach(function (name) {
        if (table.primary_key.indexOf(name) === -1) table.primary_key.push(name);
      });
      table.columns.forEach(function (column) {
        if (table.primary_key.indexOf(column.name) !== -1) column.is_pk = true;
      });
    }
  }
}

function ensureTable(name) {
  var key = lower(name);
  if (!byName[key]) {
    byName[key] = blankTable(name);
    tables.push(byName[key]);
  }
  return byName[key];
}

// Rows arriving for a table with no known columns name them, if they can.
function adoptColumns(table, columns) {
  if (!columns || table.columns.length) return;
  table.columns = columns.map(function (name) {
    return { name: name, type: "?", nullable: true, default: null,
             is_pk: false, is_unique: false, auto_increment: false };
  });
}

// Returns a block for the scanner to fill when the statement opens COPY data.
function handleStatement(start, semicolon, text) {
  if (/^\s*CREATE\b/i.test(text)) {
    var parsed = parseCreate(text);
    if (!parsed) return;
    var key = lower(parsed.name);
    var existing = byName[key];
    if (existing) {                       // keep any data already indexed
      parsed.spans = existing.spans;
      parsed.bytes = existing.bytes;
      tables[tables.indexOf(existing)] = parsed;
    } else {
      tables.push(parsed);
    }
    byName[key] = parsed;
    return;
  }

  var insert = INSERT_RE.exec(text);
  if (insert) {
    var table = ensureTable(unquote(insert[1]));
    var prefix = text.slice(0, insert.index + insert[0].length);
    var payloadStart = start + byteLength(prefix);
    var columns = insert[2] ? splitIdentifiers(insert[2].slice(1, -1)) : null;
    adoptColumns(table, columns);
    table.spans.push({ start: payloadStart, end: semicolon, columns: columns });
    table.bytes += semicolon - payloadStart;
    return;
  }

  var copy = COPY_RE.exec(text);
  if (copy) {
    var target = ensureTable(unquote(copy[1]));
    var names = copy[2] ? splitIdentifiers(copy[2].slice(1, -1)) : null;
    adoptColumns(target, names);
    // Only the text format is read, which is the one pg_dump writes.
    return { table: target, columns: names, start: Infinity, skip: COPY_OTHER_FORMAT_RE.test(copy[3]) };
  }

  if (/^\s*ALTER\b/i.test(text)) applyAlter(text);
}

// ---------------------------------------------------------------- row reading

/* Find complete row tuples inside [from, to) of a loaded window. Returns the
 * spans plus the offset just past the last complete tuple, so a caller can
 * resume there without carrying scanner state between reads. */
function findTuples(bytes, base, from, to, limit) {
  var spans = [];
  var i = from - base;
  var hi = Math.min(bytes.length, to - base);
  var complete = from;

  while (i < hi && spans.length < limit) {
    while (i < hi && bytes[i] !== OPEN) i = skipCommentBytes(bytes, i, hi);
    if (i >= hi) break;
    var start = i + 1;
    var depth = 1, quote = 0, escapes = true, j = start;
    while (j < hi) {
      var b = bytes[j];
      if (quote) {
        if (b === BSLASH && escapes) { j += 2; continue; }
        if (b === quote) {
          if (j + 1 < hi && bytes[j + 1] === quote) { j += 2; continue; }
          quote = 0;
        }
      } else if (b === QUOTE || b === DQUOTE) {
        quote = b;
        escapes = backslashEscapes ||
          (b === QUOTE && isEscapePrefix(bytes[j - 1], bytes[j - 2]));
      } else if (b === OPEN) depth++;
      else if (b === CLOSE) { depth--; if (!depth) break; }
      else if (b === DASH || b === SLASH || b === HASH) {
        j = skipCommentBytes(bytes, j, hi);
        continue;
      }
      j++;
    }
    if (j >= hi) break;                    // tuple truncated by this window
    spans.push([base + start, base + j]);
    complete = base + j + 1;
    i = j + 1;
  }
  return { spans: spans, next: complete };
}

// The index just past the comment at i, or past the single byte when none is.
function skipCommentBytes(bytes, i, hi) {
  var b = bytes[i], end;
  if ((b === DASH && bytes[i + 1] === DASH) || (b === HASH && backslashEscapes)) {
    end = bytes.indexOf(NL, i);
    return end < 0 || end >= hi ? hi : end + 1;
  }
  if (b === SLASH && bytes[i + 1] === STAR) {
    end = i + 2;
    while (end + 1 < hi && !(bytes[end] === STAR && bytes[end + 1] === SLASH)) end++;
    return end + 1 < hi ? end + 2 : hi;
  }
  return i + 1;
}

// The lines of a COPY block inside [from, to). `last` marks the final window,
// whose closing line may have no newline after it.
function findLines(bytes, base, from, to, last) {
  var spans = [];
  var i = from - base;
  var hi = Math.min(bytes.length, to - base);
  while (i < hi) {
    var nl = bytes.indexOf(NL, i);
    if (nl < 0 || nl >= hi) {
      if (last) { spans.push([base + i, base + hi]); i = hi; }
      break;
    }
    spans.push([base + i, base + nl]);
    i = nl + 1;
  }
  return { spans: spans, next: base + i };
}

var ESCAPES = { n: "\n", r: "\r", t: "\t", "0": "\0", Z: "\x1a", b: "\b" };

function coerce(raw) {
  var token = raw.trim();
  if (!token) return null;
  var upper = token.toUpperCase();
  if (upper === "NULL") return null;
  if (upper === "TRUE" || upper === "FALSE") return upper === "TRUE";
  var escapes = backslashEscapes;
  if (!escapes && /^e'/i.test(token)) { escapes = true; token = token.slice(1); }
  if (token.length >= 2 && token[0] === "'" && token[token.length - 1] === "'") {
    var inner = token.slice(1, -1);
    if (!escapes) return inner.replace(/''/g, "'");
    return inner.replace(/\\([\s\S])|''/g, function (match, ch) {
      if (ch === undefined) return "'";
      return Object.prototype.hasOwnProperty.call(ESCAPES, ch) ? ESCAPES[ch] : ch;
    });
  }
  if (token.length >= 2 && token[0] === '"' && token[token.length - 1] === '"') {
    return token.slice(1, -1).replace(/""/g, '"');
  }
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(token)) {
    var value = Number(token);
    // Keep the dump's text when it would not round-trip, so DECIMAL(10,2)
    // 49.00 is not displayed as 49 and a huge id keeps its last digits.
    if (Number.isInteger(value) && Math.abs(value) > 9007199254740992) return token;
    return String(value) === token ? value : token;
  }
  return token;
}

function parseTuple(text) {
  if (/--|\/\*|#/.test(text)) text = stripComments(text);
  var values = [];
  var depth = 0, start = 0, i = 0;
  while (i < text.length) {
    var c = text[i];
    if (c === "'" || c === '"') { i = skipString(text, i); continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) { values.push(coerce(text.slice(start, i))); start = i + 1; }
    i++;
  }
  values.push(coerce(text.slice(start)));
  return values;
}

var COPY_ESCAPES = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

// One line of COPY text format: tab separated, with \N for NULL.
function parseCopyLine(text) {
  return text.replace(/\r$/, "").split("\t").map(function (value) {
    if (value === "\\N") return null;
    return value.replace(/\\([\s\S])/g, function (match, ch) {
      return Object.prototype.hasOwnProperty.call(COPY_ESCAPES, ch) ? COPY_ESCAPES[ch] : ch;
    });
  });
}

function decodeRow(bytes, insertSpan, columns) {
  var text = decoder.decode(bytes);
  return alignRow(insertSpan.copy ? parseCopyLine(text) : parseTuple(text),
    insertSpan.columns, columns);
}

function alignRow(values, segmentColumns, columns) {
  if (segmentColumns && columns.length) {
    var same = segmentColumns.length === columns.length &&
      segmentColumns.every(function (name, i) { return name === columns[i]; });
    if (!same) {
      var lookup = Object.create(null);
      segmentColumns.forEach(function (name, i) { lookup[name] = values[i]; });
      return columns.map(function (name) {
        return Object.prototype.hasOwnProperty.call(lookup, name) ? lookup[name] : null;
      });
    }
  }
  if (columns.length) {
    var out = values.slice(0, columns.length);
    while (out.length < columns.length) out.push(null);
    return out;
  }
  return values;
}

// Case-insensitive byte search, folding ASCII only. `needle` is lower-cased.
function foldedIndexOf(bytes, needle, from, to) {
  var first = needle[0];
  var length = needle.length;
  for (var i = from; i + length <= to; i++) {
    var b = bytes[i];
    if (b >= 65 && b <= 90) b += 32;
    if (b !== first) continue;
    var hit = true;
    for (var j = 1; j < length; j++) {
      var c = bytes[i + j];
      if (c >= 65 && c <= 90) c += 32;
      if (c !== needle[j]) { hit = false; break; }
    }
    if (hit) return i;
  }
  return -1;
}

/* Walk a table's data, invoking visit(span, bytes, base, insertSpan, spanIndex)
 * per row tuple. Reading resumes at tuple boundaries, so no scanner state has
 * to cross reads. Returning false from visit stops the walk. */
async function walkRows(table, startSpan, startOffset, visit, shouldStop) {
  var spanIndex = startSpan;
  var offset = startOffset;

  while (spanIndex < table.spans.length) {
    var span = table.spans[spanIndex];
    var from = Math.max(offset || span.start, span.start);
    var window = ROW_WINDOW;

    while (from < span.end) {
      if (shouldStop && shouldStop()) return { spanIndex: spanIndex, offset: from, stopped: true };
      var to = Math.min(from + window, span.end);
      var bytes = await readBytes(from, to);
      var found = span.copy
        ? findLines(bytes, from, from, to, to >= span.end)
        : findTuples(bytes, from, from, to, Infinity);

      for (var i = 0; i < found.spans.length; i++) {
        if (visit(found.spans[i], bytes, from, span, spanIndex) === false) {
          return { spanIndex: spanIndex, offset: found.spans[i][1] + 1, stopped: true };
        }
      }

      if (!found.spans.length) {
        if (to >= span.end || window >= MAX_WINDOW) break;
        window *= 4;                        // a single row larger than the window
        continue;
      }
      window = ROW_WINDOW;
      from = found.next;
    }

    spanIndex++;
    offset = 0;
  }
  return { spanIndex: spanIndex, offset: 0, stopped: false };
}

// ---------------------------------------------------------------- page serving

function cursorMap(table) {
  var key = lower(table.name);
  if (!cursors[key]) cursors[key] = { 1: { spanIndex: 0, offset: 0 } };
  return cursors[key];
}

function nearestCursor(table, page) {
  var map = cursorMap(table);
  var best = 1;
  Object.keys(map).forEach(function (key) {
    var value = Number(key);
    if (value <= page && value > best) best = value;
  });
  return { page: best, position: map[best] };
}

// A checkpoint lands us near a row without scanning from the table's start.
function checkpointFor(table, rowIndex) {
  if (!table.checkpoints || !table.stride) return null;
  var slot = Math.floor(rowIndex / table.stride);
  if (slot >= table.checkpoints.length) slot = table.checkpoints.length - 1;
  if (slot < 0) return null;
  return {
    row: slot * table.stride,
    spanIndex: table.checkpointSpans[slot],
    offset: table.checkpoints[slot],
  };
}

async function readPage(table, page, pageSize) {
  var target = (page - 1) * pageSize;

  // Start from whichever known position is closest to the target row: a
  // checkpoint from the background index, or the cursor left by an earlier page.
  var cursor = nearestCursor(table, page);
  var start = {
    row: (cursor.page - 1) * pageSize,
    spanIndex: cursor.position.spanIndex,
    offset: cursor.position.offset,
  };
  var checkpoint = checkpointFor(table, target);
  if (checkpoint && checkpoint.row > start.row) start = checkpoint;

  var columns = table.columns.map(function (column) { return column.name; });
  var index = start.row;
  var rows = [];
  var firstByte = null, lastByte = null;
  var endPosition = null;

  await walkRows(table, start.spanIndex, start.offset, function (span, bytes, base, insertSpan, spanIndex) {
    if (index >= target) {
      if (firstByte === null) firstByte = span[0];
      rows.push(decodeRow(bytes.subarray(span[0] - base, span[1] - base), insertSpan, columns));
      lastByte = span[1];
      if (rows.length >= pageSize) {
        endPosition = { spanIndex: spanIndex, offset: span[1] + 1 };
        index++;
        return false;
      }
    }
    index++;
    return true;
  });

  return {
    rows: rows,
    endPosition: endPosition,
    bytesRead: firstByte === null ? 0 : lastByte - firstByte,
    reachedEnd: endPosition === null,
    rowsSeen: index,
  };
}

async function searchRows(table, needleText, id) {
  var key = lower(table.name) + " " + needleText;
  if (searches[key]) return searches[key];

  var needle = encoder.encode(needleText.toLowerCase());
  var matches = [];
  var scanned = 0;
  var lastPost = Date.now();

  await walkRows(table, 0, 0, function (span, bytes, base, insertSpan) {
    scanned = span[1];
    if (foldedIndexOf(bytes, needle, span[0] - base, span[1] - base) !== -1) {
      matches.push({ span: span, source: insertSpan });
      if (matches.length >= SEARCH_CAP) return false;
    }
    var now = Date.now();
    if (now - lastPost > 300) {
      lastPost = now;
      self.postMessage({ t: "searchProgress", id: id, scanned: scanned, total: file.size, found: matches.length });
    }
    return true;
  }, function () { return cancelled[id]; });

  searches[key] = matches;
  return matches;
}

async function rowsFor(message) {
  var table = byName[lower(message.table)];
  if (!table) throw new Error("Table not found");
  var pageSize = message.pageSize;
  var page = Math.max(1, message.page);
  var columns = table.columns.map(function (column) { return column.name; });
  var query = (message.query || "").trim();

  var rows = [];
  var total = null;
  var estimated = null;
  var exact = false;
  var hasMore = false;

  if (query) {
    var matches = await searchRows(table, query, message.id);
    total = matches.length;
    exact = matches.length < SEARCH_CAP;
    var slice = matches.slice((page - 1) * pageSize, page * pageSize);
    for (var i = 0; i < slice.length; i++) {
      var bytes = await readBytes(slice[i].span[0], slice[i].span[1]);
      rows.push(decodeRow(bytes, slice[i].source, columns));
    }
    hasMore = page * pageSize < total;
  } else {
    var result = await readPage(table, page, pageSize);
    rows = result.rows;
    hasMore = !result.reachedEnd;

    if (table.row_count !== null) {
      total = table.row_count;
      exact = true;
    } else if (result.reachedEnd) {          // walked off the end: count is known
      total = result.rowsSeen;
      exact = true;
      table.row_count = total;
    } else if (table.bytes && rows.length && result.bytesRead) {
      // No exact count yet, so approximate from the bytes this page occupied.
      estimated = Math.max(rows.length, Math.round(table.bytes / (result.bytesRead / rows.length)));
    }

    if (result.endPosition) cursorMap(table)[page + 1] = result.endPosition;
  }

  return {
    table: table.name,
    columns: columns,
    column_meta: table.columns,
    primary_key: table.primary_key,
    foreign_keys: table.foreign_keys,
    rows: rows,
    page: page,
    page_size: pageSize,
    total_rows: total,
    estimated_rows: estimated,
    total_pages: total === null ? null : Math.max(1, Math.ceil(total / pageSize)),
    filtered: !!query,
    exact: exact,
    has_more: hasMore,
    capped: !!query && !exact,
  };
}

// Count rows and record checkpoints for one table only.
async function buildIndex(message) {
  var table = byName[lower(message.table)];
  if (!table) return;
  if (table.checkpoints) {
    self.postMessage({ t: "indexed", id: message.id, table: table.name, row_count: table.row_count });
    return;
  }

  var stride = 1000;
  var offsets = [];
  var spanIds = [];
  var count = 0;
  var lastPost = Date.now();

  await walkRows(table, 0, 0, function (span, bytes, base, insertSpan, spanIndex) {
    if (count % stride === 0) {
      offsets.push(insertSpan.copy ? span[0] : span[0] - 1);   // a tuple's paren
      spanIds.push(spanIndex);
      if (offsets.length > CHECKPOINT_CAP) {      // halve resolution, keep memory flat
        var thinnedOffsets = [], thinnedSpans = [];
        for (var i = 0; i < offsets.length; i += 2) {
          thinnedOffsets.push(offsets[i]);
          thinnedSpans.push(spanIds[i]);
        }
        offsets = thinnedOffsets;
        spanIds = thinnedSpans;
        stride *= 2;
      }
    }
    count++;
    var now = Date.now();
    if (now - lastPost > 300) {
      lastPost = now;
      self.postMessage({ t: "indexProgress", id: message.id, table: table.name, rows: count });
    }
    return true;
  }, function () { return cancelled[message.id]; });

  if (cancelled[message.id]) return;
  table.row_count = count;
  table.stride = stride;
  table.checkpoints = Float64Array.from(offsets);
  table.checkpointSpans = Int32Array.from(spanIds);
  self.postMessage({ t: "indexed", id: message.id, table: table.name, row_count: count });
}

// ---------------------------------------------------------------- protocol

function tableSummary(table) {
  return {
    name: table.name,
    columns: table.columns,
    primary_key: table.primary_key,
    foreign_keys: table.foreign_keys,
    row_count: table.row_count,
    column_count: table.columns.length,
    data_bytes: table.bytes,
    indexed: !!table.checkpoints,
  };
}

function schemaPayload(partial, scanned) {
  var known = Object.create(null);
  tables.forEach(function (table) { known[lower(table.name)] = true; });
  var relations = [];
  tables.forEach(function (table) {
    table.foreign_keys.forEach(function (fk) {
      relations.push({
        from_table: table.name,
        to_table: fk.ref_table,
        columns: fk.columns,
        ref_columns: fk.ref_columns,
        resolved: !!known[lower(fk.ref_table)],
      });
    });
  });
  return {
    tables: tables.map(tableSummary),
    relations: relations,
    table_count: tables.length,
    row_count: tables.reduce(function (sum, t) { return sum + (t.row_count || 0); }, 0),
    partial: partial,
    scanned: scanned,
    total: file ? file.size : 0,
  };
}

async function open(message) {
  file = message.file;
  tables = [];
  byName = Object.create(null);
  cursors = Object.create(null);
  searches = Object.create(null);

  backslashEscapes = detectBackslashEscapes(
    decoder.decode(await readBytes(0, Math.min(DETECT_LIMIT, file.size))));
  var state = newScanState();
  var next = chunkReader(0, file.size);
  var scanned = 0;
  var lastPost = 0;
  var pending;

  while ((pending = next())) {
    var chunk = await pending;
    scanChunk(chunk.bytes, chunk.base, state, handleStatement);
    scanned = chunk.base + chunk.bytes.length;
    var now = Date.now();
    if (now - lastPost > 250) {
      lastPost = now;
      self.postMessage({ t: "progress", schema: schemaPayload(true, scanned) });
    }
  }
  // A block whose "\\." line is the very end of the file, or is missing.
  if (state.copy) finishCopy(state, state.copyStage === C_DOT ? state.lineStart : file.size);
  self.postMessage({ t: "schema", id: message.id, schema: schemaPayload(false, file.size) });
}

self.onmessage = function (event) {
  var message = event.data;

  if (message.t === "cancel") { cancelled[message.id] = true; return; }

  var work;
  if (message.t === "open") work = open(message);
  else if (message.t === "rows") {
    work = rowsFor(message).then(function (payload) {
      self.postMessage({ t: "rows", id: message.id, payload: payload });
    });
  } else if (message.t === "index") work = buildIndex(message);
  else return;

  work.catch(function (error) {
    self.postMessage({ t: "error", id: message.id, message: String((error && error.message) || error) });
  });
};
