"""Table rows from a local PDF, via pdfplumber (the optional `tables` extra).

Lightweight by design: pdfplumber reads ruled tables from the PDF's own drawing
and text operators, with no model weights and no network. It does not OCR
scanned pages and can miss tables drawn without rules. Those are the cases a
layout model (e.g. docling) would cover; see docs/local-evidence.md for why it
is not the default here.

Limits are errors, not truncation: a partial table list would look complete.
"""

import os
import stat

from . import bounds
from .bounds import InputError


class TablesUnavailable(RuntimeError):
    """The `tables` extra is not installed. Exit code 3, like missing models."""


def _clean(cell):
    return " ".join(str(cell).split()) if cell is not None else ""


def extract_tables(path):
    if not os.path.isabs(path):
        raise InputError("path must be absolute")
    # One open, with O_NOFOLLOW, and every check on that descriptor: no window
    # between checking the path and reading it.
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except OSError as e:
        if os.path.islink(path):
            raise InputError("path is a symlink; a symlink as the final path component is refused") from None
        raise InputError(f"path is not a regular file: {e.strerror}") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise InputError("path is not a regular file")
        fh = os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise
    try:
        if st.st_size > bounds.MAX_PDF_BYTES:
            raise InputError(f"PDF is {st.st_size} bytes (max {bounds.MAX_PDF_BYTES})")
        if fh.read(5) != b"%PDF-":
            raise InputError("file is not a PDF (no %PDF- header)")
        fh.seek(0)
        return _extract(fh)
    finally:
        fh.close()


def _extract(fh):
    try:
        import pdfplumber
    except ImportError:
        raise TablesUnavailable(
            "table extraction is not installed; run `uv sync --frozen --extra tables` in local-evidence/"
        ) from None

    tables, rows_total = [], 0
    with pdfplumber.open(fh) as pdf:
        if len(pdf.pages) > bounds.MAX_PDF_PAGES:
            raise InputError(f"PDF has {len(pdf.pages)} pages (max {bounds.MAX_PDF_PAGES})")
        for pno, page in enumerate(pdf.pages, start=1):
            for tno, table in enumerate(page.extract_tables()):
                rows = [[_clean(c) for c in row] for row in table]
                rows_total += len(rows)
                if rows_total > bounds.MAX_TABLE_ROWS:
                    raise InputError(f"PDF has more than {bounds.MAX_TABLE_ROWS} table rows")
                tables.append({"page": pno, "index": tno, "rows": rows})
            page.close()
        pages = len(pdf.pages)
    return {"tables": tables, "pages_scanned": pages}
