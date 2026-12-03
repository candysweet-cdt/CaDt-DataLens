package fileio

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"datalens/internal/chardec"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/transform"
)

func TestSaveFilePreservesEolAndBom(t *testing.T) {
	cases := []struct {
		name    string
		content string
		eol     string
		bom     bool
		want    string
	}{
		{"lf", "{\n  \"a\": 1\n}", "lf", false, "{\n  \"a\": 1\n}"},
		{"crlf", "{\n  \"a\": 1\n}", "crlf", false, "{\r\n  \"a\": 1\r\n}"},
		{"crlf-input-normalized", "{\r\n  \"a\": 1\r\n}", "crlf", false, "{\r\n  \"a\": 1\r\n}"},
		{"bom", "{\"a\":1}", "lf", true, "\xEF\xBB\xBF{\"a\":1}"},
		{"crlf-bom", "{\n\"a\":1\n}", "crlf", true, "\xEF\xBB\xBF{\r\n\"a\":1\r\n}"},
	}
	files := &Files{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "test.json")
			if err := files.SaveFile(path, tc.content, tc.eol, tc.bom, "utf-8"); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if string(raw) != tc.want {
				t.Fatalf("got %q, want %q", raw, tc.want)
			}
		})
	}
}

func TestOpenFileDetectsEolBomLarge(t *testing.T) {
	files := &Files{}
	path := filepath.Join(t.TempDir(), "test.json")
	raw := append([]byte{0xEF, 0xBB, 0xBF}, []byte("{\r\n\"a\":1\r\n}")...)
	if err := os.WriteFile(path, raw, 0644); err != nil {
		t.Fatal(err)
	}
	data, err := files.OpenFile(path, "utf-8")
	if err != nil {
		t.Fatal(err)
	}
	if data.Enc != "utf-8" {
		t.Fatalf("expected enc utf-8, got %q", data.Enc)
	}
	if !data.HasBom || data.Eol != "crlf" || data.Large {
		t.Fatalf("bad detection: %+v", data)
	}
	if data.Content != "{\r\n\"a\":1\r\n}" {
		t.Fatalf("bom not stripped: %q", data.Content)
	}
	if data.Name != "test.json" {
		t.Fatalf("bad name: %s", data.Name)
	}
}

func TestOpenFileBinaryBytes(t *testing.T) {
	files := &Files{}
	path := filepath.Join(t.TempDir(), "sample.bin")
	raw := append([]byte("CaDt binary sample\n"), 0x00, 0x01, 0x02)
	if err := os.WriteFile(path, raw, 0644); err != nil {
		t.Fatal(err)
	}
	data, err := files.OpenFile(path, "utf-8")
	if err != nil {
		t.Fatal(err)
	}
	if !data.Binary || data.Enc != "binary" || data.HexShown != int64(len(raw)) {
		t.Fatalf("expected binary file data, got %+v", data)
	}
	if !strings.HasPrefix(data.Content, "00000000  ") || strings.HasPrefix(data.Content, "//") {
		t.Fatalf("unexpected hex content: %q", data.Content)
	}
}

func TestReadImageAsDataURL(t *testing.T) {
	const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	raw, err := base64.StdEncoding.DecodeString(pngBase64)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "pixel.png")
	if err := os.WriteFile(path, raw, 0644); err != nil {
		t.Fatal(err)
	}
	files := &Files{}
	data, err := files.OpenFile(path, "utf-8")
	if err != nil {
		t.Fatal(err)
	}
	if !data.Image || !data.Binary {
		t.Fatalf("expected image binary data, got %+v", data)
	}
	url, err := files.ReadImageAsDataURL(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(url, "data:image/png;base64,") {
		t.Fatalf("unexpected data url: %.32s", url)
	}
	textPath := filepath.Join(dir, "note.txt")
	if err := os.WriteFile(textPath, []byte("not an image"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := files.ReadImageAsDataURL(textPath); err == nil {
		t.Fatal("expected error for non-image file")
	}
}

func TestSaveFileEmptyPath(t *testing.T) {
	files := &Files{}
	if err := files.SaveFile("", "{}", "lf", false, "utf-8"); err == nil {
		t.Fatal("expected error for empty path")
	}
}

func TestGbkEncodeDecode(t *testing.T) {
	files := &Files{}
	path := filepath.Join(t.TempDir(), "gbk.json")
	raw, err := chardec.EncodeString("{\n  \"名字\": \"时空纪元\"\n}\n", "gbk")
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte("时空纪元")) {
		t.Fatal("expected gbk bytes, got utf-8")
	}
	if err := os.WriteFile(path, raw, 0644); err != nil {
		t.Fatal(err)
	}
	data, err := files.OpenFile(path, "gbk")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(data.Content, "时空纪元") {
		t.Fatalf("gbk decode failed: %q", data.Content)
	}
	if data.Enc != "gbk" {
		t.Fatalf("expected enc gbk, got %q", data.Enc)
	}
	auto, err := files.OpenFile(path, "auto")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(auto.Content, "时空纪元") {
		t.Fatalf("auto decode failed: %q", auto.Content)
	}
	if auto.Enc != "gbk" {
		t.Fatalf("expected auto enc gbk, got %q", auto.Enc)
	}
	out := filepath.Join(t.TempDir(), "out.json")
	if err := files.SaveFile(out, data.Content, "lf", false, "gbk"); err != nil {
		t.Fatal(err)
	}
	saved, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	back, _, err := transform.Bytes(simplifiedchinese.GBK.NewDecoder(), saved)
	if err != nil {
		t.Fatal(err)
	}
	if string(back) != data.Content {
		t.Fatalf("gbk roundtrip mismatch: %q vs %q", back, data.Content)
	}
}

func TestCheckEncoding(t *testing.T) {
	files := &Files{}
	cases := []struct {
		content string
		enc     string
		want    bool
	}{
		{"时空纪元", "utf-8", true},
		{"时空纪元", "gbk", true},
		{"时空纪元", "gb18030", true},
		{"时空纪元", "iso-8859-1", false},
		{"时空纪元", "us-ascii", false},
		{"plain ascii", "us-ascii", true},
		{"café", "iso-8859-1", true},
	}
	for _, c := range cases {
		if got := files.CheckEncoding(c.content, c.enc); got != c.want {
			t.Fatalf("CheckEncoding(%q, %s) = %v, want %v", c.content, c.enc, got, c.want)
		}
	}
}

func TestOpenImageAsHex(t *testing.T) {
	dir := t.TempDir()
	img := filepath.Join(dir, "pic.png")
	raw := []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0x0D, 'I', 'H', 'D', 'R'}
	if err := os.WriteFile(img, raw, 0644); err != nil {
		t.Fatal(err)
	}
	files := &Files{}
	data, err := files.OpenFile(img, "auto")
	if err != nil {
		t.Fatal(err)
	}
	if !data.Binary || data.Enc != "binary" {
		t.Fatalf("image opened as binary=%v enc=%q", data.Binary, data.Enc)
	}
	if !strings.Contains(data.Content, "89 50 4e 47") || !strings.Contains(data.Content, "PNG") {
		t.Fatalf("unexpected hex dump: %q", data.Content)
	}

	txt := filepath.Join(dir, "note.any")
	if err := os.WriteFile(txt, []byte("hello"), 0644); err != nil {
		t.Fatal(err)
	}
	data, err = files.OpenFile(txt, "auto")
	if err != nil {
		t.Fatal(err)
	}
	if data.Binary || data.Content != "hello" {
		t.Fatalf("text fallback binary=%v content=%q", data.Binary, data.Content)
	}
}

func TestOpenFileDetectsDirectory(t *testing.T) {
	dir := t.TempDir()
	data, err := (&Files{}).OpenFile(dir, "auto")
	if err != nil {
		t.Fatal(err)
	}
	if !data.IsDir || data.Name == "" || data.Path != dir {
		t.Fatalf("OpenFile(dir) = %+v", data)
	}
}
