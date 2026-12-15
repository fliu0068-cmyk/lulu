import json

import pytest
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from mini_harness.lulu import documents, service


def write_pdf(path, password=None, blank=False):
    writer = PdfWriter()
    for value in ["Intro", "Project code is CARNELIAN"]:
        page = writer.add_blank_page(width=400, height=300)
        if blank:
            continue
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})}
        )
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 14 Tf 25 200 Td ({value}) Tj ET".encode())
        page[NameObject("/Contents")] = stream
    if password:
        writer.encrypt(password)
    writer.write(path)


def test_extract_real_pdf(tmp_path):
    path = tmp_path / "study.pdf"
    write_pdf(path)
    doc = documents.load(path)
    assert doc.info() == {"name": "study.pdf", "pages": 2}
    assert "CARNELIAN" in json.loads(doc.read({"page": 2}))["content"]
    assert json.loads(doc.search({"query": "code"}))[0]["page"] == 2
    with pytest.raises(ValueError):
        doc.read({"page": 3})
    write_pdf(path, password="sample")
    with pytest.raises(documents.DocumentError, match="加密"):
        documents.load(path)
    write_pdf(path, blank=True)
    with pytest.raises(documents.DocumentError, match="可读"):
        documents.load(path)


def test_attachment_is_temporary_and_isolated(tmp_path, monkeypatch):
    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    db = service.database(tmp_path / "d.db")
    tmp = {}

    def run(method, value=None):
        return service.handle(
            db, {"method": method, "value": value}, None, None, attachments=tmp
        )

    path = tmp_path / "课堂.md"
    path.write_text("x" * 4000 + "复习 JMM")
    assert run("setDocument", str(path)) == {"name": path.name, "pages": 2}
    path.write_text("文件已换")

    def model(messages, catalog, status, memory, **kwargs):
        assert str(tmp_path) not in memory and "复习" not in memory
        result = catalog.call(
            "tool_call", {"name": "document_read", "args": {"page": 2}}
        )
        return json.loads(result)["content"]

    monkeypatch.setattr(service, "reply", model)
    reply = run("send", "第二页")
    assert reply["content"] == "复习 JMM"
    assert reply["sources"] == [{"page": 2, "text": "复习 JMM"}]
    assert run("history")[-1]["sources"] == reply["sources"]
    run("switchSession")
    assert run("documentInfo") is None
    run("switchSession", 1)
    assert run("documentInfo")["pages"] == 2
    assert run("removeDocument") is None
    assert "sources" not in run("history")[-1]
    assert not tmp
    run("setDocument", str(path))
    run("deleteSession", 1)
    assert not tmp
    db.close()


def test_unsupported_document(tmp_path):
    for name, raw in [
        ("a.pdf", b"nonsense"),
        ("a.txt", b"\xff"),
        ("a.md", b""),
        ("a.png", b"none"),
    ]:
        p = tmp_path / name
        p.write_bytes(raw)
        with pytest.raises(documents.DocumentError):
            documents.load(p)
