package reading

// 通用文档文本提取测试（P0）：zip / tar 现场构造夹具，不提交二进制。

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"
)

func buildZipFixture(t *testing.T, name string, files map[string]string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for fileName, content := range files {
		w, err := zw.Create(fileName)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func extract(t *testing.T, path string) *ReadingDocumentText {
	t.Helper()
	doc, err := (&Reader{}).ExtractDocumentText(path)
	if err != nil {
		t.Fatalf("ExtractDocumentText(%s): %v", path, err)
	}
	return doc
}

const xlsxWorkbook = `<?xml version="1.0"?>
<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="数据" sheetId="1" r:id="rId1"/><sheet name="空表" sheetId="2" r:id="rId2"/></sheets>
</workbook>`

const xlsxWorkbookRels = `<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`

const xlsxSharedStrings = `<?xml version="1.0"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<si><t>姓名</t></si>
<si><r><t>张</t></r><r><t>三</t></r><rPh><t>zhang</t></rPh></si>
</sst>`

const xlsxSheet1 = `<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>年龄</t></is></c></row>
<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>30</v></c></row>
<row r="3"><c r="A3" t="b"><v>1</v></c><c r="B3" t="e"><v>#DIV/0!</v></c></row>
</sheetData></worksheet>`

func TestExtractDocumentTextXlsx(t *testing.T) {
	path := buildZipFixture(t, "book.xlsx", map[string]string{
		"xl/workbook.xml":            xlsxWorkbook,
		"xl/_rels/workbook.xml.rels": xlsxWorkbookRels,
		"xl/sharedStrings.xml":       xlsxSharedStrings,
		"xl/worksheets/sheet1.xml":   xlsxSheet1,
		"docProps/core.xml":          `<?xml version="1.0"?><coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>季度数据</dc:title></coreProperties>`,
	})
	doc := extract(t, path)
	if doc.Kind != "xlsx" || doc.Title != "季度数据" {
		t.Fatalf("kind/title = %q/%q", doc.Kind, doc.Title)
	}
	for _, want := range []string{
		"Excel 工作簿（2 个工作表）",
		"## 数据（3 行 × 2 列）",
		"姓名\t年龄",
		"张三\t30",
		"TRUE\t#DIV/0!",
	} {
		if !strings.Contains(doc.Text, want) {
			t.Errorf("文本缺少 %q：\n%s", want, doc.Text)
		}
	}
	if strings.Contains(doc.Text, "zhang") {
		t.Errorf("注音 rPh 不应出现在文本里：\n%s", doc.Text)
	}
}

const pptxPresentation = `<?xml version="1.0"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst>
</p:presentation>`

const pptxPresentationRels = `<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`

func pptxSlide(titles ...string) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>`)
	for _, title := range titles {
		b.WriteString(`<a:p><a:r><a:t>` + title + `</a:t></a:r></a:p>`)
	}
	b.WriteString(`</p:spTree></p:cSld></p:sld>`)
	return b.String()
}

func TestExtractDocumentTextPptx(t *testing.T) {
	path := buildZipFixture(t, "deck.pptx", map[string]string{
		"ppt/presentation.xml":            pptxPresentation,
		"ppt/_rels/presentation.xml.rels": pptxPresentationRels,
		"ppt/slides/slide1.xml":           pptxSlide("封面标题", "副标题"),
		"ppt/slides/slide2.xml":           pptxSlide("第二页要点"),
	})
	doc := extract(t, path)
	if doc.Kind != "pptx" {
		t.Fatalf("kind = %q", doc.Kind)
	}
	for _, want := range []string{"PowerPoint 演示文稿（2 页）", "## 第 1 页", "封面标题", "副标题", "## 第 2 页", "第二页要点"} {
		if !strings.Contains(doc.Text, want) {
			t.Errorf("文本缺少 %q：\n%s", want, doc.Text)
		}
	}
}

func TestExtractDocumentTextDocx(t *testing.T) {
	path := buildTestDocx(t, map[string]string{
		"word/document.xml": docxTestDocument,
		"docProps/core.xml": `<?xml version="1.0"?><coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试文档</dc:title></coreProperties>`,
	})
	doc := extract(t, path)
	if doc.Kind != "docx" || doc.Title != "测试文档" {
		t.Fatalf("kind/title = %q/%q", doc.Kind, doc.Title)
	}
	for _, want := range []string{"# 第一章 起点", "正文第一段。继续写。", "| 角色 | 年龄 |", "| 沈世安 | 17 |", "〔图片〕"} {
		if !strings.Contains(doc.Text, want) {
			t.Errorf("文本缺少 %q：\n%s", want, doc.Text)
		}
	}
}

func TestExtractDocumentTextZipListing(t *testing.T) {
	path := buildZipFixture(t, "bundle.zip", map[string]string{
		"a.txt":    "hello",
		"dir/b.md": "# b",
	})
	doc := extract(t, path)
	if doc.Kind != "zip" {
		t.Fatalf("kind = %q", doc.Kind)
	}
	for _, want := range []string{"ZIP 压缩包（2 项）", "[F] a.txt", "[F] dir/b.md"} {
		if !strings.Contains(doc.Text, want) {
			t.Errorf("文本缺少 %q：\n%s", want, doc.Text)
		}
	}
}

func buildTarFixture(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, entry := range []struct {
		name    string
		content string
		dir     bool
	}{
		{name: "docs/", dir: true},
		{name: "docs/readme.md", content: "# hi"},
		{name: "data.csv", content: "a,b"},
	} {
		hdr := &tar.Header{Name: entry.name, Mode: 0o644, Size: int64(len(entry.content))}
		if entry.dir {
			hdr.Mode = 0o755
			hdr.Typeflag = tar.TypeDir
			hdr.Size = 0
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if !entry.dir {
			if _, err := tw.Write([]byte(entry.content)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestExtractDocumentTextTar(t *testing.T) {
	path := buildTarFixture(t, "bundle.tar")
	doc := extract(t, path)
	if doc.Kind != "tar" {
		t.Fatalf("kind = %q", doc.Kind)
	}
	for _, want := range []string{"TAR 压缩包（3 项）", "[D] docs/", "[F] docs/readme.md", "[F] data.csv"} {
		if !strings.Contains(doc.Text, want) {
			t.Errorf("文本缺少 %q：\n%s", want, doc.Text)
		}
	}
}

func TestExtractDocumentTextTarGz(t *testing.T) {
	raw, err := os.ReadFile(buildTarFixture(t, "inner.tar"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "bundle.tar.gz")
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	doc := extract(t, path)
	if doc.Kind != "gz" || !strings.Contains(doc.Text, "docs/readme.md") {
		t.Fatalf("tar.gz 未识别为 tar 清单：kind=%q text=%s", doc.Kind, doc.Text)
	}
}

func TestExtractDocumentTextGzipSingleFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "note.txt.gz")
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write([]byte("just text")); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	doc := extract(t, path)
	if doc.Kind != "gz" || !strings.Contains(doc.Text, "单文件") || !strings.Contains(doc.Text, "note.txt") {
		t.Fatalf("kind=%q text=%s", doc.Kind, doc.Text)
	}
}

func TestExtractDocumentTextUnsupported(t *testing.T) {
	path := filepath.Join(t.TempDir(), "plain.txt")
	if err := os.WriteFile(path, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Reader{}).ExtractDocumentText(path); err == nil {
		t.Fatal("纯文本不该走文档提取")
	}
	if _, err := (&Reader{}).ExtractDocumentText(t.TempDir()); err == nil {
		t.Fatal("目录应当报错")
	}
}

func TestXlsxColIndex(t *testing.T) {
	cases := map[string]int{"A1": 0, "B2": 1, "Z9": 25, "AA1": 26, "AB12": 27, "": -1}
	for ref, want := range cases {
		if got := xlsxColIndex(ref); got != want {
			t.Errorf("xlsxColIndex(%q) = %d, want %d", ref, got, want)
		}
	}
}

func TestTextBudgetTruncates(t *testing.T) {
	b := newTextBudget(12)
	b.writeLine("12345")
	b.writeLine("67890")
	b.writeLine("x")
	text, trunc := b.finish()
	if !trunc {
		t.Fatal("应标记截断")
	}
	if text != "12345\n67890" {
		t.Fatalf("text = %q", text)
	}
}

func buildZipBytesFixture(t *testing.T, name string, files map[string][]byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for fileName, content := range files {
		w, err := zw.Create(fileName)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func utf16LEBytes(s string) []byte {
	out := []byte{0xFF, 0xFE}
	for _, unit := range utf16.Encode([]rune(s)) {
		out = append(out, byte(unit), byte(unit>>8))
	}
	return out
}

func TestExtractDocumentTextXlsxSkippedSheetWarns(t *testing.T) {
	path := buildZipFixture(t, "warn.xlsx", map[string]string{
		"xl/workbook.xml": xlsxWorkbook,
		// 只给 rId1 关系：rId2（空表）拿不到目标，必须留 warning 而不是静默跳过
		"xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
		"xl/worksheets/sheet1.xml":   xlsxSheet1,
	})
	doc := extract(t, path)
	joined := strings.Join(doc.Warnings, "；")
	if !strings.Contains(joined, "空表") || !strings.Contains(joined, "已跳过") {
		t.Fatalf("关系条目缺失的工作表应留 warning：%v", doc.Warnings)
	}
}

func TestExtractDocumentTextXlsxSanitizesCells(t *testing.T) {
	sheet := `<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>a&#9;b</t></is></c><c r="B1" t="inlineStr"><is><t>c&#10;d</t></is></c></row>
</sheetData></worksheet>`
	path := buildZipFixture(t, "tabbed.xlsx", map[string]string{
		"xl/workbook.xml":            `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
		"xl/worksheets/sheet1.xml":   sheet,
	})
	doc := extract(t, path)
	if !strings.Contains(doc.Text, "## 数据（1 行 × 2 列）") {
		t.Fatalf("表头应保持 1 行 × 2 列：\n%s", doc.Text)
	}
	if !strings.Contains(doc.Text, "a b\tc d") {
		t.Fatalf("单元格里的制表符/换行应折成空格：\n%s", doc.Text)
	}
}

func TestExtractDocumentTextTarBudgetTruncated(t *testing.T) {
	path := filepath.Join(t.TempDir(), "big.tar")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(f)
	longName := strings.Repeat("n", 150)
	for i := 0; i < 1500; i++ { // 1500 项 < 2000 项上限，行长约 170 字符 → 触发字符预算
		hdr := &tar.Header{Name: fmt.Sprintf("%s-%04d.txt", longName, i), Mode: 0o644, Size: 0}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	doc := extract(t, path)
	if !doc.Truncated {
		t.Fatal("输出超过字符预算时应标记 Truncated")
	}
	if len(doc.Warnings) == 0 {
		t.Fatal("预算截断应留 warning")
	}
}

func TestExtractDocumentTextXlsxUTF16Workbook(t *testing.T) {
	workbook := `<?xml version="1.0" encoding="UTF-16"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>`
	rels := `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
	path := buildZipBytesFixture(t, "utf16.xlsx", map[string][]byte{
		"xl/workbook.xml":            utf16LEBytes(workbook),
		"xl/_rels/workbook.xml.rels": []byte(rels),
		"xl/worksheets/sheet1.xml":   []byte(xlsxSheet1),
	})
	doc := extract(t, path)
	if !strings.Contains(doc.Text, "## 数据") {
		t.Fatalf("UTF-16 声明的 workbook 应能解析：\n%s", doc.Text)
	}
}
