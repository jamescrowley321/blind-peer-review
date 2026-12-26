import pytest

pytest.importorskip("pdfplumber")

from local_evidence import bounds  # noqa: E402
from local_evidence.bounds import InputError  # noqa: E402
from local_evidence.tables import extract_tables  # noqa: E402


def make_table_pdf(rows, col_w=120, row_h=24, x0=50, y_top=750):
    """A one-page PDF with a fully ruled grid and one text string per cell."""
    ncols = len(rows[0])
    ops = ["0.5 w"]
    width, height = ncols * col_w, len(rows) * row_h
    for i in range(len(rows) + 1):
        y = y_top - i * row_h
        ops.append(f"{x0} {y} m {x0 + width} {y} l S")
    for j in range(ncols + 1):
        x = x0 + j * col_w
        ops.append(f"{x} {y_top} m {x} {y_top - height} l S")
    for i, row in enumerate(rows):
        for j, cell in enumerate(row):
            tx, ty = x0 + j * col_w + 6, y_top - (i + 1) * row_h + 8
            ops.append(f"BT /F1 10 Tf {tx} {ty} Td ({cell}) Tj ET")
    stream = "\n".join(ops).encode()
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for n, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{n} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for o in offsets:
        out += f"{o:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


ROWS = [["Region", "Q1", "Q2"], ["North", "120", "135"], ["South", "98", "101"]]


def test_extracts_rows_from_a_ruled_table(tmp_path):
    p = tmp_path / "t.pdf"
    p.write_bytes(make_table_pdf(ROWS))
    out = extract_tables(str(p))
    assert out["pages_scanned"] == 1
    [t] = out["tables"]
    assert t["page"] == 1 and t["index"] == 0
    assert t["rows"] == ROWS


def test_refuses_a_file_that_is_not_a_pdf(tmp_path):
    p = tmp_path / "t.pdf"
    p.write_text("hello")
    with pytest.raises(InputError, match="not a PDF"):
        extract_tables(str(p))


def test_refuses_a_missing_path(tmp_path):
    with pytest.raises(InputError, match="not a regular file"):
        extract_tables(str(tmp_path / "nope.pdf"))


def test_refuses_a_relative_path():
    with pytest.raises(InputError, match="absolute"):
        extract_tables("t.pdf")


def test_refuses_an_oversized_pdf(tmp_path, monkeypatch):
    p = tmp_path / "t.pdf"
    p.write_bytes(make_table_pdf(ROWS))
    monkeypatch.setattr(bounds, "MAX_PDF_BYTES", 10)
    with pytest.raises(InputError, match="bytes"):
        extract_tables(str(p))


def test_refuses_too_many_rows_instead_of_truncating(tmp_path, monkeypatch):
    p = tmp_path / "t.pdf"
    p.write_bytes(make_table_pdf(ROWS))
    monkeypatch.setattr(bounds, "MAX_TABLE_ROWS", 2)
    with pytest.raises(InputError, match="rows"):
        extract_tables(str(p))


def test_refuses_a_symlink_even_to_a_real_pdf(tmp_path):
    real = tmp_path / "real.pdf"
    real.write_bytes(make_table_pdf(ROWS))
    link = tmp_path / "link.pdf"
    link.symlink_to(real)
    with pytest.raises(InputError, match="symlink"):
        extract_tables(str(link))


def test_refuses_a_directory_without_crashing(tmp_path):
    with pytest.raises(InputError, match="not a regular file"):
        extract_tables(str(tmp_path))
