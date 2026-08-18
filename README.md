# SQL Dump Viewbench

Browse and visualise SQL dump files without importing them into a database.
Drop in a `.sql` dump and get the table list, the actual rows, and an
interactive entity-relationship diagram — parsed on the fly, in memory.

## Features

- **Zero-database parser** — reads `CREATE TABLE`, `INSERT`, and `ALTER TABLE`
  statements straight from the file. Works with mysqldump, pg_dump and SQLite
  output, including backtick/quoted identifiers, multi-row inserts, explicit
  column lists, and escaped strings.
- **Data grid** — server-paginated rows with primary/foreign key markers, a
  full-table substring search, and adjustable page sizes.
- **Interactive ERD** — a custom SVG diagram with pan, zoom, draggable tables,
  neighbour highlighting, focus search, and self-reference loops. No charting
  library, no CDN.
- **Structure view** — columns with types, nullability and defaults, plus what a
  table references and what references it.
- **Fast on big dumps** — one indexing pass per file, then every page is a slice.
  A 45 MB / 500k-row dump parses in a few seconds and pages in ~30 ms after that,
  including the last page.

## Running locally

```bash
pip install -r requirements.txt
uvicorn app:app --reload
```

Then open <http://localhost:8000>. `sql/sample.sql` is included to try it out.

## Layout

```
app.py             FastAPI app: routers, static files, HTML template
config.py          Settings, all overridable by environment variable
routers/files.py   List, upload and delete dumps
routers/tables.py  Schema and paginated table data
services/parser.py SQL parser and row indexer
services/storage.py Safe path handling and file IO
services/cache.py  LRU of parsed dumps, keyed by path + mtime + size
templates/         Jinja2 page rendered by FastAPI
static/            Stylesheet and client script
sql/               Dump storage
```

## Configuration

| Variable        | Default    | Purpose                                        |
| --------------- | ---------- | ---------------------------------------------- |
| `SQL_DIR`       | `./sql`    | Where dumps are stored                         |
| `MAX_UPLOAD_MB` | `256`      | Upload size limit                              |
| `CACHE_SIZE`    | `2`        | Parsed dumps kept in memory (each holds the file text) |

## API

| Method   | Path                                       | Description                    |
| -------- | ------------------------------------------ | ------------------------------ |
| `GET`    | `/api/files`                               | List stored dumps              |
| `POST`   | `/api/files/upload`                        | Upload a dump                  |
| `DELETE` | `/api/files/{filename}`                    | Delete a dump                  |
| `GET`    | `/api/files/{filename}/schema`             | Tables, keys, counts, relations |
| `GET`    | `/api/files/{filename}/tables/{table}`     | Rows — `page`, `page_size`, `q` |

Interactive API docs are at `/api/docs`.

## Notes

- Parsing is textual, so it never executes any SQL in the dump.
- Uploads are restricted to `.sql`, `.txt` and `.dump`, and filenames are
  validated against path traversal.
- Dumps are cached in memory by file mtime and size; editing a file on disk
  re-parses it on the next request.
- On hosts with an ephemeral filesystem (Render's free plan, for example),
  uploaded dumps disappear on redeploy. Attach a persistent disk and point
  `SQL_DIR` at it to keep them.
