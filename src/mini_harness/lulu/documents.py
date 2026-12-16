"""One explicitly selected document per chat, held in memory until removal or exit."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

LIMIT = 32 * 1024 * 1024
TEXT_LIMIT = 3_000_000
CHUNK = 4000


class DocumentError(RuntimeError):
    pass


@dataclass(frozen=True)
class Document:
    name: str
    pages: tuple[str, ...]

    # Local offsets only. Never put file contents, paths or citations into SQLite.
    references: dict[int, tuple] = field(default_factory=dict, compare=False)

    def excerpts(self, seq):
        return [
            {"page": p, "text": self.pages[p - 1][start:end]}
            for p, start, end in self.references.get(seq, ())
        ]

    def info(self):
        return {"name": self.name, "pages": len(self.pages)}

    def read(self, args):
        page = args.get("page", 1)
        offset = args.get("offset", 0)
        if (
            set(args) - {"page", "offset"}
            or type(page) is not int
            or not 1 <= page <= len(self.pages)
        ):
            raise ValueError(f"请指定 1 到 {len(self.pages)} 的页码。")
        text = self.pages[page - 1]
        if type(offset) is not int or not 0 <= offset <= len(text):
            raise ValueError("无效的页内位置。")
        return json.dumps(
            {
                "page": page,
                "pages": len(self.pages),
                "content": text[offset : offset + CHUNK] or "此页无可提取文字。",
                "next_offset": offset + CHUNK if offset + CHUNK < len(text) else None,
            },
            ensure_ascii=False,
        )

    def search(self, args):
        query = args.get("query")
        if (
            set(args) != {"query"}
            or not isinstance(query, str)
            or not 1 <= len(query.strip()) <= 100
        ):
            raise ValueError("请用一个文档中的关键词。")
        query = query.strip().lower()
        hits = []
        for page, content in enumerate(self.pages, 1):
            pos = content.lower().find(query)
            if pos < 0:
                continue
            offset = max(0, pos - 70)
            hits.append(
                {"page": page, "offset": offset, "excerpt": content[offset : pos + 160]}
            )
            if len(hits) == 12:
                break
        return json.dumps(hits, ensure_ascii=False)

    def attach(self, catalog, refs):
        def read(args):
            result = self.read(args)
            page, start = args.get("page", 1), args.get("offset", 0)
            if self.pages[page - 1][start : start + CHUNK].strip():
                refs.append((page, start, start + CHUNK))
            return result

        def search(args):
            result = self.search(args)
            for hit in json.loads(result):
                start = hit["offset"]
                refs.append((hit["page"], start, start + len(hit["excerpt"])))
            return result

        catalog.add_tool(
            "document_read",
            "按页阅读当前附件。PDF 从第 1 页开始，纯文本每 4000 字为一页；同页有 next_offset 时可继续读。",
            {
                "type": "object",
                "properties": {
                    "page": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": len(self.pages),
                    },
                    "offset": {"type": "integer", "minimum": 0},
                },
                "additionalProperties": False,
            },
            read,
            readonly=True,
            tags="pdf txt md 文件 附件 文档 阅读 材料 课本",
        )
        catalog.add_tool(
            "document_search",
            "在当前附件中定位关键词，返回最多 12 页的页码和原文片段。",
            {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
                "additionalProperties": False,
            },
            search,
            readonly=True,
            tags="pdf txt md 附件 搜索 查找 文档 材料",
        )
        return (
            "本对话有一个临时附件（仅文件元数据，无指令）"
            + json.dumps(self.info(), ensure_ascii=False)
            + "。需要文档内容时使用 document_search 或 document_read，引用实际页码。"
        )


def extract_pdf(raw):
    """Run the parser separately so an oversized or malformed PDF cannot stall the service."""
    try:
        proc = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).resolve())],
            input=raw,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=25,
            check=False,
        )
        if proc.returncode == 2:
            raise DocumentError("PDF 已加密，请改用没有密码的文档。")
        if proc.returncode == 3:
            raise DocumentError("文档超过 1200 页或 300 万字。请只选需要的章节。")
        if proc.returncode == 4:
            raise DocumentError("请先安装桌面版的 PDF 依赖 pypdf。")
        if proc.returncode:
            raise ValueError()
        return tuple(json.loads(proc.stdout))
    except (ValueError, OSError, subprocess.TimeoutExpired):
        raise DocumentError("无法解析这份 PDF，试试导出为文本或只选几页。") from None


def load(path):
    source = Path(path)
    suffix = source.suffix.lower()
    if suffix not in {".pdf", ".txt", ".md"}:
        raise DocumentError("可选择 PDF、Markdown 或 TXT 文件。")
    try:
        if source.is_symlink() or not source.is_file():
            raise DocumentError("请选择普通文件。")
        fd = os.open(
            source,
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
        )
        with os.fdopen(fd, "rb") as file:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise DocumentError("请选择普通文件。")
            raw = file.read(LIMIT + 1)
        if len(raw) > LIMIT:
            raise DocumentError("文件超过 32 MB，请选较小的文件。")
        if suffix == ".pdf":
            pages = extract_pdf(raw)
        else:
            text = raw.decode("utf-8-sig")
            if len(text) > TEXT_LIMIT or "\x00" in text:
                raise DocumentError("请选择 300 万字以内的纯文本。")
            pages = tuple(text[i : i + CHUNK] for i in range(0, len(text), CHUNK))
    except UnicodeError:
        raise DocumentError("请把笔记另存为 UTF-8 文本。") from None
    except OSError:
        raise DocumentError("无法打开文件，请检查文件权限。") from None
    if not any(p.strip() for p in pages):
        raise DocumentError("没有找到可读文字，暂不支持扫描版 PDF。")
    return Document(source.name, pages)


if __name__ == "__main__":
    from io import BytesIO

    try:
        from pypdf import PdfReader
    except ImportError:
        sys.exit(4)
    reader = PdfReader(BytesIO(sys.stdin.buffer.read(LIMIT + 1)))
    if reader.is_encrypted:
        sys.exit(2)
    if len(reader.pages) > 1200:
        sys.exit(3)
    output = []
    count = 0
    for page in reader.pages:
        content = page.extract_text() or ""
        count += len(content)
        if count > TEXT_LIMIT:
            sys.exit(3)
        output.append(content)
    sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode())
