# 生成最小体积示例文件：pdf / zip / docx / xlsx / pptx / tar.gz / tar / gz / 7z / rar
# 全部手写最小合法结构（不经重型库的默认模板），目标：能在本应用与系统工具里正常打开
import gzip
import io
import os
import struct
import tarfile
import zipfile
import zlib

OUT = os.path.join("docs", "samples", "minimal")
os.makedirs(OUT, exist_ok=True)


def save(name: str, data: bytes) -> None:
    path = os.path.join(OUT, name)
    with open(path, "wb") as f:
        f.write(data)
    print(f"{name:22s} {len(data):6d} B")


# ---------- 通用小文本（压缩包内文件） ----------
INNER = b"hello from minimal sample\nsecond line\n"


# ---------- PDF：手写最小合法单页 ----------
def make_pdf() -> bytes:
    objs = []
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    objs.append(
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"
    )
    stream = b"BT /F1 24 Tf 72 720 Td (Hello PDF) Tj ET"
    objs.append(b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream")
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
    ).encode()
    return bytes(out)


# ---------- ZIP：单文件 ----------
def make_zip(name: str, inner_name: str, data: bytes) -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        z.writestr(inner_name, data)
    save(name, buf.getvalue())


# ---------- OOXML（docx/xlsx/pptx）：手写最小包 ----------
def ooxml_zip(parts: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for arc, data in parts.items():
            z.writestr(arc, data)
    return buf.getvalue()


CT = b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>{extra}</Types>'
RELS = b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{items}</Relationships>'


def make_docx() -> bytes:
    ct = CT.replace(
        b"{extra}",
        b'<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    )
    rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    )
    doc_rels = RELS.replace(b"{items}", b"")
    document = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        b"<w:body>"
        b'<w:p><w:r><w:t>Hello DOCX minimal</w:t></w:r></w:p>'
        b'<w:p><w:r><w:t xml:space="preserve">Second paragraph: numbers 123, table below.</w:t></w:r></w:p>'
        b"<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc>"
        b"<w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
        b'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>'
        b"</w:body></w:document>"
    )
    return ooxml_zip(
        {
            "[Content_Types].xml": ct,
            "_rels/.rels": rels,
            "word/document.xml": document,
            "word/_rels/document.xml.rels": doc_rels,
        }
    )


def make_xlsx() -> bytes:
    ct = CT.replace(
        b"{extra}",
        b'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        b'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    )
    rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    )
    wb_rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
    )
    workbook = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        b'<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'
    )
    sheet = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
        b'<row r="1"><c r="A1" t="inlineStr"><is><t>Hello XLSX</t></is></c><c r="B1"><v>42</v></c></row>'
        b'<row r="2"><c r="A2" t="inlineStr"><is><t>minimal</t></is></c><c r="B2"><v>3.14</v></c></row>'
        b"</sheetData></worksheet>"
    )
    return ooxml_zip(
        {
            "[Content_Types].xml": ct,
            "_rels/.rels": rels,
            "xl/workbook.xml": workbook,
            "xl/_rels/workbook.xml.rels": wb_rels,
            "xl/worksheets/sheet1.xml": sheet,
        }
    )


def make_pptx() -> bytes:
    ct = CT.replace(
        b"{extra}",
        b'<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
        b'<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
        b'<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>'
        b'<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>'
        b'<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    )
    rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>',
    )
    pres_rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
        b'<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    )
    presentation = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        b'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
        b'<p:sldMasterIdLst><p:sldMasterId r:id="rId2"/></p:sldMasterIdLst>'
        b'<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>'
        b'<p:sldSz cx="9144000" cy="5143500"/></p:presentation>'
    )
    slide_rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    )
    slide = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        b'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
        b"<p:cSld><p:spTree>"
        b'<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>'
        b'<p:spPr><a:xfrm><a:off x="457200" y="274320"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr>'
        b"<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Hello PPTX minimal</a:t></a:r></a:p></p:txBody></p:sp>"
        b"</p:spTree></p:cSld></p:sld>"
    )
    master_rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
        b'<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>',
    )
    master = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        b'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
        b"<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val=\"FFFFFF\"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree/></p:cSld>"
        b'<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
        b'<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>'
        b'<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>'
    )
    layout_rels = RELS.replace(
        b"{items}",
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>',
    )
    layout = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        b'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">'
        b"<p:cSld><p:spTree/></p:cSld>"
        b'<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>'
    )
    theme = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme">'
        b'<a:themeElements><a:clrScheme name="Office">'
        b'<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
        b'<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>'
        b'<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>'
        b'<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>'
        b'<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>'
        b'<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>'
        b"</a:clrScheme>"
        b'<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont>'
        b'<a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>'
        b'<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
        b'<a:lnStyleLst><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
        b'<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
        b'<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>'
        b"</a:themeElements></a:theme>"
    )
    return ooxml_zip(
        {
            "[Content_Types].xml": ct,
            "_rels/.rels": rels,
            "ppt/presentation.xml": presentation,
            "ppt/_rels/presentation.xml.rels": pres_rels,
            "ppt/slides/slide1.xml": slide,
            "ppt/slides/_rels/slide1.xml.rels": slide_rels,
            "ppt/slideMasters/slideMaster1.xml": master,
            "ppt/slideMasters/_rels/slideMaster1.xml.rels": master_rels,
            "ppt/slideLayouts/slideLayout1.xml": layout,
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels": layout_rels,
            "ppt/theme/theme1.xml": theme,
        }
    )


# ---------- TAR / TAR.GZ / GZ ----------
def make_tar(name: str, gzipped: bool) -> None:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        info = tarfile.TarInfo("hello.txt")
        info.size = len(INNER)
        info.mtime = 0
        tf.addfile(info, io.BytesIO(INNER))
    raw = buf.getvalue()
    if gzipped:
        raw = gzip.compress(raw, compresslevel=9, mtime=0)
    save(name, raw)


def make_gz() -> None:
    save("hello.txt.gz", gzip.compress(INNER, compresslevel=9, mtime=0))


# ---------- 7z：手写最小头（空归档） ----------
def make_7z() -> bytes:
    # 签名头 32B：6B 签名 + 2B 版本 + 4B CRC(StartHeader) + 20B StartHeader
    # StartHeader = NextHeaderOffset(uint64) + NextHeaderSize(uint64) + NextHeaderCRC(uint32)
    # 空归档三者皆 0。
    start_header = struct.pack("<QQI", 0, 0, 0)
    crc = zlib.crc32(start_header) & 0xFFFFFFFF
    header = b"7z\xbc\xaf\x27\x1c" + bytes([0, 4]) + struct.pack("<I", crc) + start_header
    assert len(header) == 32, len(header)
    return header


# ---------- RAR：手写最小头（空归档，RAR5） ----------
def make_rar() -> bytes:
    # 签名 8B + 主头块（type=1, flags=0, size=0）
    def vint(n: int) -> bytes:
        out = bytearray()
        while True:
            b = n & 0x7F
            n >>= 7
            if n:
                out.append(b | 0x80)
            else:
                out.append(b)
                break
        return bytes(out)

    body = vint(1) + vint(0) + vint(0)  # type, flags, size
    block = vint(len(body)) + body
    return b"Rar!\x1a\x07\x01\x00" + block


if __name__ == "__main__":
    save("hello.pdf", make_pdf())
    make_zip("hello.zip", "hello.txt", INNER)
    save("hello.docx", make_docx())
    save("hello.xlsx", make_xlsx())
    save("hello.pptx", make_pptx())
    make_tar("hello.tar", gzipped=False)
    make_tar("hello.tar.gz", gzipped=True)
    make_gz()
    save("empty.7z", make_7z())
    save("empty.rar", make_rar())
    print("done ->", OUT)
