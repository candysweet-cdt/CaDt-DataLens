package reading

// 通用文档文本提取（P0，方案见 docs/unfinished-plans/format-preview-and-ai-extraction.md）：
// docx / xlsx / pptx 出结构化纯文本，zip / tar / gz / bz2 出条目清单。
// 只读、零依赖（archive/zip + archive/tar + compress/gzip + compress/bzip2 + encoding/xml）。
// 供 AI 的 read_file 读取二进制文档；解压上限与 reading_docx.go 同一套口径。

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"bytes"
	"compress/bzip2"
	"compress/gzip"
	"encoding/xml"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf16"
)

const (
	docExtractMaxFileBytes  int64  = 64 << 20  // 输入文件上限
	docExtractMaxEntryBytes int64  = 50 << 20  // 单条目解压上限
	docExtractMaxTotalBytes uint64 = 200 << 20 // 全包解压总量上限
	docExtractMaxChars             = 200_000   // 输出文本上限（字符）
	docExtractMaxEntries           = 2000      // 压缩包条目清单上限
	xlsxMaxSheets                  = 20        // 工作表数上限
	xlsxMaxRows                    = 2000      // 单表行数上限
	xlsxMaxCols                    = 100       // 单表列数上限
	xlsxMaxSharedStrings           = 100_000   // 共享字符串表上限
	pptxMaxSlides                  = 200       // 幻灯片数上限
)

// ReadingDocumentText ExtractDocumentText 的返回结构。
type ReadingDocumentText struct {
	Kind      string   `json:"kind"` // docx / xlsx / pptx / zip / tar / gz / bz2
	Title     string   `json:"title,omitempty"`
	Text      string   `json:"text"`
	Truncated bool     `json:"truncated"`
	Warnings  []string `json:"warnings,omitempty"`
}

// ExtractDocumentText 按内容嗅探格式并提取文本（文档）或条目清单（压缩包）。
// 扩展名只用于 .tar 这类无魔数的格式；其余一律看魔数与 zip 内部结构。
func (s *Reader) ExtractDocumentText(path string) (*ReadingDocumentText, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, fmt.Errorf("没有文件路径")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return nil, fmt.Errorf("这是目录，不是文档")
	}
	if info.Size() > docExtractMaxFileBytes {
		return nil, fmt.Errorf("文件超过 %d MB，拒绝提取文本", docExtractMaxFileBytes>>20)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	head := make([]byte, 8)
	n, _ := io.ReadFull(f, head)
	_ = f.Close()
	switch {
	case n >= 4 && bytes.Equal(head[:4], []byte{'P', 'K', 0x03, 0x04}):
		return extractZipDocument(path)
	case n >= 3 && head[0] == 0x1F && head[1] == 0x8B:
		return extractGzipDocument(path)
	case n >= 3 && string(head[:3]) == "BZh":
		return extractBzip2Document(path)
	case strings.EqualFold(filepath.Ext(path), ".tar"):
		return extractTarDocument(path)
	}
	return nil, fmt.Errorf("不支持的文档类型（支持 docx / xlsx / pptx / zip / tar / gz / bz2）")
}

// ===== zip 家族（docx / xlsx / pptx / 普通 zip） =====

func extractZipDocument(path string) (*ReadingDocumentText, error) {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return nil, fmt.Errorf("无法读取压缩包：%w", err)
	}
	defer zr.Close()
	var total uint64
	files := make(map[string]*zip.File, 16)
	for _, file := range zr.File {
		total += file.UncompressedSize64
		if total > docExtractMaxTotalBytes {
			return nil, fmt.Errorf("压缩包解压后体积超过 %d MB，已拒绝", docExtractMaxTotalBytes>>20)
		}
		if len(files) < docExtractMaxEntries && isOfficeEntry(file.Name) {
			files[file.Name] = file
		}
	}
	switch {
	case files["word/document.xml"] != nil:
		return extractDocxText(path)
	case files["xl/workbook.xml"] != nil:
		return extractXlsxText(files)
	case files["ppt/presentation.xml"] != nil:
		return extractPptxText(files)
	}
	return listZipEntries(zr.File), nil
}

func extractDocxText(path string) (*ReadingDocumentText, error) {
	blocks, title, _, err := readDocxContent(path)
	if err != nil {
		return nil, err
	}
	out := &ReadingDocumentText{Kind: "docx", Title: title}
	budget := newTextBudget(docExtractMaxChars)
	for _, b := range blocks {
		switch {
		case b.Kind == "table":
			for i, row := range b.Rows {
				cells := make([]string, len(row.Cells))
				for j, c := range row.Cells {
					cells[j] = strings.ReplaceAll(c, "\n", " ")
				}
				budget.writeLine("| " + strings.Join(cells, " | ") + " |")
				if i == 0 {
					sep := make([]string, len(row.Cells))
					for j := range sep {
						sep[j] = "---"
					}
					budget.writeLine("| " + strings.Join(sep, " | ") + " |")
				}
			}
		case b.Kind == "image":
			budget.writeLine("〔图片〕")
		case strings.HasPrefix(b.Kind, "h"):
			budget.writeLine(strings.Repeat("#", b.Level) + " " + b.Text)
		default:
			budget.writeLine(b.Text)
		}
	}
	out.Text, out.Truncated = budget.finish()
	if out.Truncated {
		out.Warnings = append(out.Warnings, "输出超过长度上限，已截断")
	}
	return out, nil
}

// extractXlsxText 解析工作簿：sheet 顺序与名称、共享字符串、单元格值（公式取缓存值）。
func extractXlsxText(files map[string]*zip.File) (*ReadingDocumentText, error) {
	shared, err := zipParse(files, "xl/sharedStrings.xml", parseSharedStrings)
	if err != nil && files["xl/sharedStrings.xml"] != nil {
		return nil, err
	}
	sheets, err := zipParse(files, "xl/workbook.xml", parseXlsxWorkbook)
	if err != nil {
		return nil, err
	}
	rels, err := zipParse(files, "xl/_rels/workbook.xml.rels", parseXlsxRels)
	if err != nil {
		return nil, err
	}
	out := &ReadingDocumentText{Kind: "xlsx", Title: zipCoreTitle(files)}
	if len(shared) >= xlsxMaxSharedStrings {
		out.Warnings = append(out.Warnings, fmt.Sprintf("共享字符串表超过 %d 条，超出部分的单元格显示为空", xlsxMaxSharedStrings))
	}
	budget := newTextBudget(docExtractMaxChars)
	budget.writeLine(fmt.Sprintf("Excel 工作簿（%d 个工作表）", len(sheets)))
	shown := 0
	for _, sheet := range sheets {
		if shown >= xlsxMaxSheets {
			budget.writeLine(fmt.Sprintf("…（共 %d 个工作表，只显示前 %d 个）", len(sheets), xlsxMaxSheets))
			out.Truncated = true
			break
		}
		target := rels[sheet.RelID]
		if target == "" {
			out.Warnings = append(out.Warnings, fmt.Sprintf("工作表 %q 缺少关系条目，已跳过", sheet.Name))
			continue
		}
		target = strings.TrimPrefix(target, "/")
		if !strings.HasPrefix(target, "xl/") {
			target = "xl/" + target
		}
		rows, trunc, err := zipParseRows(files, target, func(r io.Reader) ([][]string, bool, error) {
			return parseXlsxSheet(r, shared)
		})
		if err != nil {
			out.Warnings = append(out.Warnings, fmt.Sprintf("工作表 %q 读取失败（%v），已跳过", sheet.Name, err))
			continue
		}
		if rows == nil {
			out.Warnings = append(out.Warnings, fmt.Sprintf("工作表 %q 没有数据行", sheet.Name))
			continue
		}
		shown++
		cols := 0
		for _, row := range rows {
			if len(row) > cols {
				cols = len(row)
			}
		}
		budget.writeLine("")
		budget.writeLine(fmt.Sprintf("## %s（%d 行 × %d 列）", sheet.Name, len(rows), cols))
		for _, row := range rows {
			cells := make([]string, len(row))
			for i, c := range row {
				cells[i] = sanitizeCell(c)
			}
			budget.writeLine(strings.Join(cells, "\t"))
		}
		if trunc {
			out.Truncated = true
			budget.writeLine(fmt.Sprintf("…（该表超过 %d 行 / %d 列，已截断）", xlsxMaxRows, xlsxMaxCols))
		}
	}
	budget.writeLine("")
	budget.writeLine("（日期 / 时间单元格按原始序列号显示）")
	var budgetTrunc bool
	out.Text, budgetTrunc = budget.finish()
	out.Truncated = out.Truncated || budgetTrunc
	if out.Truncated {
		out.Warnings = append(out.Warnings, "输出超过上限，已截断")
	}
	return out, nil
}

// extractPptxText 按 presentation.xml 的页序解析每页文字。
func extractPptxText(files map[string]*zip.File) (*ReadingDocumentText, error) {
	order, err := zipParse(files, "ppt/presentation.xml", parsePptxSlideOrder)
	if err != nil {
		return nil, err
	}
	rels, err := zipParse(files, "ppt/_rels/presentation.xml.rels", parseXlsxRels)
	if err != nil {
		return nil, err
	}
	out := &ReadingDocumentText{Kind: "pptx", Title: zipCoreTitle(files)}
	budget := newTextBudget(docExtractMaxChars)
	budget.writeLine(fmt.Sprintf("PowerPoint 演示文稿（%d 页）", len(order)))
	for i, relID := range order {
		if i >= pptxMaxSlides {
			budget.writeLine(fmt.Sprintf("…（共 %d 页，只显示前 %d 页）", len(order), pptxMaxSlides))
			out.Truncated = true
			break
		}
		target := rels[relID]
		if target == "" {
			out.Warnings = append(out.Warnings, fmt.Sprintf("第 %d 页缺少关系条目，已跳过", i+1))
			continue
		}
		target = strings.TrimPrefix(target, "/")
		if !strings.HasPrefix(target, "ppt/") {
			target = "ppt/" + target
		}
		lines, err := zipParse(files, target, parsePptxSlide)
		if err != nil {
			out.Warnings = append(out.Warnings, fmt.Sprintf("第 %d 页读取失败（%v），已跳过", i+1, err))
			continue
		}
		budget.writeLine("")
		budget.writeLine(fmt.Sprintf("## 第 %d 页", i+1))
		for _, line := range lines {
			budget.writeLine(line)
		}
	}
	var pptxTrunc bool
	out.Text, pptxTrunc = budget.finish()
	out.Truncated = out.Truncated || pptxTrunc
	if out.Truncated {
		out.Warnings = append(out.Warnings, "输出超过上限，已截断")
	}
	return out, nil
}

func listZipEntries(entries []*zip.File) *ReadingDocumentText {
	out := &ReadingDocumentText{Kind: "zip"}
	budget := newTextBudget(docExtractMaxChars)
	budget.writeLine(fmt.Sprintf("ZIP 压缩包（%d 项）", len(entries)))
	for i, f := range entries {
		if i >= docExtractMaxEntries {
			budget.writeLine(fmt.Sprintf("…（共 %d 项，只列前 %d 项）", len(entries), docExtractMaxEntries))
			out.Truncated = true
			break
		}
		if strings.HasSuffix(f.Name, "/") {
			budget.writeLine("[D] " + f.Name)
		} else {
			budget.writeLine(fmt.Sprintf("[F] %s（%s）", f.Name, humanBytes(int64(f.UncompressedSize64))))
		}
	}
	text, budgetTrunc := budget.finish()
	out.Text = text
	if budgetTrunc {
		out.Truncated = true
	}
	if out.Truncated {
		out.Warnings = append(out.Warnings, "条目过多或输出超过长度上限，已截断")
	}
	return out
}

// ===== tar / gz / bz2 =====

func extractTarDocument(path string) (*ReadingDocumentText, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return listTarEntries(f, "tar")
}

func extractGzipDocument(path string) (*ReadingDocumentText, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, fmt.Errorf("无法解压 gzip：%w", err)
	}
	defer gz.Close()
	br := bufio.NewReader(gz)
	peek, _ := br.Peek(512)
	if isTarHeader(peek) {
		return listTarEntries(br, "gz")
	}
	name := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	out := &ReadingDocumentText{Kind: "gz"}
	budget := newTextBudget(docExtractMaxChars)
	budget.writeLine("GZIP 压缩文件（单文件，非 tar 包）")
	budget.writeLine(fmt.Sprintf("[F] %s（解压后 %s）", name, humanBytes(countLimited(br, docExtractMaxFileBytes))))
	budget.writeLine("提示：需要内容请解压后读取。")
	text, budgetTrunc := budget.finish()
	out.Text = text
	if budgetTrunc {
		out.Truncated = true
		out.Warnings = append(out.Warnings, "输出超过长度上限，已截断")
	}
	return out, nil
}

func extractBzip2Document(path string) (*ReadingDocumentText, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	br := bufio.NewReader(bzip2.NewReader(f))
	peek, _ := br.Peek(512)
	if isTarHeader(peek) {
		return listTarEntries(br, "bz2")
	}
	out := &ReadingDocumentText{Kind: "bz2"}
	budget := newTextBudget(docExtractMaxChars)
	budget.writeLine("BZIP2 压缩文件（单文件，非 tar 包）")
	budget.writeLine("提示：需要内容请解压后读取。")
	text, budgetTrunc := budget.finish()
	out.Text = text
	if budgetTrunc {
		out.Truncated = true
		out.Warnings = append(out.Warnings, "输出超过长度上限，已截断")
	}
	return out, nil
}

func listTarEntries(r io.Reader, kind string) (*ReadingDocumentText, error) {
	out := &ReadingDocumentText{Kind: kind}
	budget := newTextBudget(docExtractMaxChars)
	tr := tar.NewReader(r)
	count := 0
	var total uint64
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			if count == 0 {
				return nil, fmt.Errorf("不是有效的 tar 包：%w", err)
			}
			break
		}
		count++
		total += uint64(hdr.Size)
		if total > docExtractMaxTotalBytes {
			return nil, fmt.Errorf("压缩包解压后体积超过 %d MB，已拒绝", docExtractMaxTotalBytes>>20)
		}
		if count > docExtractMaxEntries {
			out.Truncated = true
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			budget.writeLine("[D] " + hdr.Name)
		default:
			budget.writeLine(fmt.Sprintf("[F] %s（%s）", hdr.Name, humanBytes(hdr.Size)))
		}
	}
	if count == 0 {
		return nil, fmt.Errorf("不是有效的 tar 包")
	}
	text, budgetTrunc := budget.finish()
	out.Text = fmt.Sprintf("TAR 压缩包（%d 项）\n", count) + text
	if budgetTrunc {
		out.Truncated = true
	}
	if out.Truncated {
		out.Warnings = append(out.Warnings, "条目过多或输出超过长度上限，已截断")
	}
	return out, nil
}

func isTarHeader(peek []byte) bool {
	if len(peek) < 265 {
		return false
	}
	return string(peek[257:262]) == "ustar"
}

// countLimited 数出解压后字节数（只数不存），超过 cap 即停。
func countLimited(r io.Reader, cap int64) int64 {
	n, _ := io.Copy(io.Discard, io.LimitReader(r, cap+1))
	return n
}

// ===== 各格式的 XML 解析 =====

// newXMLDecoder 统一处理非 UTF-8 输入：先按 BOM 把 UTF-16 流转成 UTF-8（encoding/xml
// 读 XML 声明时是按字节读的，直接喂 UTF-16 会解析失败），再装 CharsetReader 兜住
// Latin-1 这类单字节声明——不装的话 encoding/xml 直接报 unsupported charset，整次提取硬失败。
func newXMLDecoder(r io.Reader) *xml.Decoder {
	src, transcoded := decodeBOMReader(r)
	d := xml.NewDecoder(src)
	d.CharsetReader = func(label string, input io.Reader) (io.Reader, error) {
		if transcoded {
			return input, nil // 声明里的 encoding 已由 BOM 转码处理，继续按 UTF-8 读
		}
		return documentCharsetReader(label, input)
	}
	return d
}

func decodeBOMReader(r io.Reader) (io.Reader, bool) {
	br := bufio.NewReader(r)
	head, err := br.Peek(2)
	if err != nil || len(head) < 2 {
		return br, false
	}
	switch {
	case head[0] == 0xFF && head[1] == 0xFE:
		return utf16Stream(br, false), true
	case head[0] == 0xFE && head[1] == 0xFF:
		return utf16Stream(br, true), true
	}
	return br, false
}

func utf16Stream(br *bufio.Reader, bigEndian bool) io.Reader {
	raw, err := io.ReadAll(br)
	if err != nil {
		return strings.NewReader("")
	}
	return strings.NewReader(decodeUTF16(raw, bigEndian))
}

func documentCharsetReader(label string, input io.Reader) (io.Reader, error) {
	name := strings.ToLower(strings.TrimSpace(label))
	switch name {
	case "", "utf-8", "utf8", "us-ascii", "ascii":
		return input, nil
	case "iso-8859-1", "latin1", "latin-1", "windows-1252":
		raw, err := io.ReadAll(input)
		if err != nil {
			return nil, err
		}
		var b strings.Builder
		b.Grow(len(raw))
		for _, c := range raw {
			b.WriteRune(rune(c))
		}
		return strings.NewReader(b.String()), nil
	case "utf-16", "utf-16le", "utf-16be":
		raw, err := io.ReadAll(input)
		if err != nil {
			return nil, err
		}
		return strings.NewReader(decodeUTF16(raw, strings.HasSuffix(name, "be"))), nil
	}
	return nil, fmt.Errorf("不支持的字符集 %q（请另存为 UTF-8 后重试）", label)
}

func decodeUTF16(raw []byte, bigEndian bool) string {
	if len(raw) >= 2 {
		switch {
		case raw[0] == 0xFE && raw[1] == 0xFF:
			bigEndian, raw = true, raw[2:]
		case raw[0] == 0xFF && raw[1] == 0xFE:
			bigEndian, raw = false, raw[2:]
		}
	}
	units := make([]uint16, 0, len(raw)/2)
	for i := 0; i+1 < len(raw); i += 2 {
		if bigEndian {
			units = append(units, uint16(raw[i])<<8|uint16(raw[i+1]))
		} else {
			units = append(units, uint16(raw[i+1])<<8|uint16(raw[i]))
		}
	}
	return string(utf16.Decode(units))
}

// sanitizeCell 把制表符与换行折成空格：xlsx 的行按 \t 分列、按 \n 分行，
// 单元格自带这些字符会把整张表的列与行错位（前端 doc-sheets.ts 按同一套协议切分）。
func sanitizeCell(s string) string {
	if !strings.ContainsAny(s, "\t\r\n") {
		return s
	}
	return strings.Map(func(r rune) rune {
		switch r {
		case '\t', '\r', '\n':
			return ' '
		}
		return r
	}, s)
}

// isOfficeEntry 只收 Office 家族会引用的条目：清单本来就走 zr.File 全量，
// 全量建 map 会随条目数线性膨胀（64 MB 的 zip 能塞进约百万条目）。
func isOfficeEntry(name string) bool {
	return strings.HasPrefix(name, "word/") || strings.HasPrefix(name, "xl/") ||
		strings.HasPrefix(name, "ppt/") || strings.HasPrefix(name, "docProps/")
}

type xlsxSheet struct {
	Name  string
	RelID string
}

// parseXlsxWorkbook 读 <sheets><sheet name r:id>。
func parseXlsxWorkbook(r io.Reader) ([]xlsxSheet, error) {
	decoder := newXMLDecoder(r)
	var sheets []xlsxSheet
	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("workbook.xml 解析失败：%w", err)
		}
		se, ok := tok.(xml.StartElement)
		if !ok || se.Name.Local != "sheet" {
			continue
		}
		sheet := xlsxSheet{Name: attrVal(se, "name")}
		for _, attr := range se.Attr {
			if attr.Name.Local == "id" && strings.Contains(attr.Name.Space, "relationships") {
				sheet.RelID = strings.TrimSpace(attr.Value)
			}
		}
		if sheet.Name != "" {
			sheets = append(sheets, sheet)
		}
	}
	if len(sheets) == 0 {
		return nil, fmt.Errorf("workbook.xml 没有工作表")
	}
	return sheets, nil
}

// parseXlsxRels 读 Relationship Id → Target（_rels 文件通用）。
func parseXlsxRels(r io.Reader) (map[string]string, error) {
	decoder := newXMLDecoder(r)
	rels := map[string]string{}
	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("rels 解析失败：%w", err)
		}
		se, ok := tok.(xml.StartElement)
		if !ok || se.Name.Local != "Relationship" {
			continue
		}
		id := attrVal(se, "Id")
		target := attrVal(se, "Target")
		if id != "" && target != "" {
			rels[id] = target
		}
	}
	return rels, nil
}

// parseSharedStrings 读 <si> 的文本（拼接富文本 run，跳过注音 rPh）。
func parseSharedStrings(r io.Reader) ([]string, error) {
	decoder := newXMLDecoder(r)
	var out []string
	var cur strings.Builder
	inSi, inT, inRPh := false, false, 0
	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("sharedStrings.xml 解析失败：%w", err)
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "si":
				inSi = true
				cur.Reset()
			case "rPh":
				inRPh++
			case "t":
				if inSi {
					inT = true
				}
			}
		case xml.CharData:
			if inSi && inT && inRPh == 0 {
				cur.WriteString(string(t))
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inT = false
			case "rPh":
				if inRPh > 0 {
					inRPh--
				}
			case "si":
				out = append(out, cur.String())
				if len(out) >= xlsxMaxSharedStrings {
					return out, nil
				}
				inSi = false
			}
		}
	}
	return out, nil
}

// parseXlsxSheet 读 sheetData 单元格；公式取 <v> 缓存值，日期不做序列号换算。
func parseXlsxSheet(r io.Reader, shared []string) ([][]string, bool, error) {
	decoder := newXMLDecoder(r)
	var rows [][]string
	var row []string
	col := 0
	cellType := ""
	inV, inT := false, false
	var vText, tText strings.Builder
	truncated := false
	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, truncated, fmt.Errorf("sheet 解析失败：%w", err)
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "row":
				row = nil
				col = 0
			case "c":
				cellType = attrVal(t, "t")
				if ref := attrVal(t, "r"); ref != "" {
					if idx := xlsxColIndex(ref); idx >= 0 {
						col = idx
					}
				}
				vText.Reset()
				tText.Reset()
			case "v":
				inV = true
			case "t":
				inT = true
			}
		case xml.CharData:
			if inV {
				vText.WriteString(string(t))
			} else if inT {
				tText.WriteString(string(t))
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "v":
				inV = false
			case "t":
				inT = false
			case "c":
				if col < xlsxMaxCols {
					for len(row) < col {
						row = append(row, "")
					}
					if len(row) == col {
						row = append(row, "")
					}
					row[col] = xlsxCellValue(cellType, vText.String(), tText.String(), shared)
				} else {
					truncated = true
				}
				col++
			case "row":
				if len(rows) >= xlsxMaxRows {
					return rows, true, nil
				}
				rows = append(rows, row)
			}
		}
	}
	return rows, truncated, nil
}

func xlsxCellValue(cellType, v, inline string, shared []string) string {
	switch cellType {
	case "s":
		if idx, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && idx >= 0 && idx < len(shared) {
			return shared[idx]
		}
		return ""
	case "inlineStr":
		return inline
	case "str":
		return v
	case "b":
		if strings.TrimSpace(v) == "1" {
			return "TRUE"
		}
		return "FALSE"
	case "e":
		// 错误单元格的 <v> 本身就以 # 开头（#DIV/0! / #N/A），不再补前缀
		return strings.TrimSpace(v)
	default:
		return v
	}
}

func xlsxColIndex(ref string) int {
	idx := 0
	for i := 0; i < len(ref); i++ {
		ch := ref[i]
		switch {
		case ch >= 'A' && ch <= 'Z':
			idx = idx*26 + int(ch-'A'+1)
		case ch >= 'a' && ch <= 'z':
			idx = idx*26 + int(ch-'a'+1)
		default:
			return idx - 1
		}
	}
	return idx - 1
}

// parsePptxSlideOrder 读 <p:sldIdLst> 的 r:id 顺序。
func parsePptxSlideOrder(r io.Reader) ([]string, error) {
	decoder := newXMLDecoder(r)
	var order []string
	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("presentation.xml 解析失败：%w", err)
		}
		se, ok := tok.(xml.StartElement)
		if !ok || se.Name.Local != "sldId" {
			continue
		}
		for _, attr := range se.Attr {
			if attr.Name.Local == "id" && strings.Contains(attr.Name.Space, "relationships") {
				order = append(order, strings.TrimSpace(attr.Value))
			}
		}
	}
	return order, nil
}

// parsePptxSlide 按段落聚合 <a:t> 文本。
func parsePptxSlide(r io.Reader) ([]string, error) {
	decoder := newXMLDecoder(r)
	var lines []string
	var para strings.Builder
	inT, inPara := false, false
	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("slide 解析失败：%w", err)
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "p":
				inPara = true
				para.Reset()
			case "t":
				inT = true
			}
		case xml.CharData:
			if inT {
				para.WriteString(string(t))
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inT = false
			case "p":
				if inPara {
					if text := strings.TrimSpace(para.String()); text != "" {
						lines = append(lines, text)
					}
					inPara = false
				}
			}
		}
	}
	return lines, nil
}

// ===== zip 读取辅助 =====

// zipParse 解析 zip 里的一个 XML 条目；条目缺失或超上限时返回错误。
func zipParse[T any](files map[string]*zip.File, name string, parse func(io.Reader) (T, error)) (T, error) {
	var zero T
	f := files[name]
	if f == nil {
		return zero, fmt.Errorf("缺少 %s", name)
	}
	if f.UncompressedSize64 > uint64(docExtractMaxEntryBytes) {
		return zero, fmt.Errorf("%s 超过 %d MB", name, docExtractMaxEntryBytes>>20)
	}
	rc, err := f.Open()
	if err != nil {
		return zero, err
	}
	defer rc.Close()
	return parse(io.LimitReader(rc, docExtractMaxEntryBytes+1))
}

// zipParseRows 同 zipParse，但解析器额外返回 truncated。
func zipParseRows[T any](files map[string]*zip.File, name string, parse func(io.Reader) (T, bool, error)) (T, bool, error) {
	var zero T
	f := files[name]
	if f == nil {
		return zero, false, fmt.Errorf("缺少 %s", name)
	}
	if f.UncompressedSize64 > uint64(docExtractMaxEntryBytes) {
		return zero, false, fmt.Errorf("%s 超过 %d MB", name, docExtractMaxEntryBytes>>20)
	}
	rc, err := f.Open()
	if err != nil {
		return zero, false, err
	}
	defer rc.Close()
	return parse(io.LimitReader(rc, docExtractMaxEntryBytes+1))
}

// zipCoreTitle 读 docProps/core.xml 的 dc:title。
func zipCoreTitle(files map[string]*zip.File) string {
	f := files["docProps/core.xml"]
	if f == nil || f.UncompressedSize64 > uint64(docExtractMaxEntryBytes) {
		return ""
	}
	rc, err := f.Open()
	if err != nil {
		return ""
	}
	defer rc.Close()
	title, _ := parseDocxCore(io.LimitReader(rc, docExtractMaxEntryBytes+1))
	return title
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/float64(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(n)/float64(1<<10))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

// ===== 文本预算 =====

// textBudget 限制输出字符数，超限停写并置 truncated。
type textBudget struct {
	b         strings.Builder
	max       int
	used      int
	truncated bool
}

func newTextBudget(max int) *textBudget { return &textBudget{max: max} }

func (t *textBudget) writeLine(s string) {
	if t.truncated {
		return
	}
	n := len([]rune(s)) + 1
	if t.used+n > t.max {
		t.truncated = true
		return
	}
	t.b.WriteString(s)
	t.b.WriteByte('\n')
	t.used += n
}

func (t *textBudget) finish() (string, bool) {
	return strings.TrimRight(t.b.String(), "\n"), t.truncated
}
