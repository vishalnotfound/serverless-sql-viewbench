"""SQL Dump Viewbench - browse and visualise SQL dumps without a database."""

from __future__ import annotations

import os

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from config import STATIC_DIR, TEMPLATES_DIR
from routers.files import router as files_router
from routers.tables import router as tables_router

app = FastAPI(title="SQL Dump Viewbench", docs_url="/api/docs", redoc_url=None)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
templates = Jinja2Templates(directory=str(TEMPLATES_DIR))


def asset(name: str) -> str:
    """URL of a static file, stamped so browsers never reuse an outdated copy."""
    return f"/static/{name}?v={(STATIC_DIR / name).stat().st_mtime_ns}"


templates.env.globals["asset"] = asset

app.include_router(files_router)
app.include_router(tables_router)


@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    return templates.TemplateResponse(request, "index.html")


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host="0.0.0.0", port=int(os.environ.get("PORT", 8000)))
