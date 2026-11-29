package filehash

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// 已知测试向量（RFC 6234 / RFC 1321 口径）+ 空文件向量，锁四种算法的正确性。
func TestComputeFileHashKnownVectors(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "abc.txt")
	if err := os.WriteFile(path, []byte("abc"), 0o600); err != nil {
		t.Fatalf("写入测试文件失败: %v", err)
	}
	result, err := (&Service{}).ComputeFileHash(path, []string{"MD5", "SHA1", "SHA256", "SHA512"})
	if err != nil {
		t.Fatalf("ComputeFileHash 失败: %v", err)
	}
	want := map[string]string{
		"md5":    "900150983cd24fb0d6963f7d28e17f72",
		"sha1":   "a9993e364706816aba3e25717850c26c9cd0d89d",
		"sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		"sha512": "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
	}
	if len(result.Hashes) != len(want) {
		t.Fatalf("哈希数量 %d，应 %d", len(result.Hashes), len(want))
	}
	for name, hexWant := range want {
		if got := result.Hashes[name]; got != hexWant {
			t.Errorf("%s = %s，应 %s", name, got, hexWant)
		}
	}
	if result.Size != 3 {
		t.Errorf("Size = %d，应 3", result.Size)
	}
	if result.Path != path {
		t.Errorf("Path = %s，应 %s", result.Path, path)
	}
	if result.ElapsedMs < 0 {
		t.Errorf("ElapsedMs = %d，不应为负", result.ElapsedMs)
	}
}

func TestComputeFileHashEmptyFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "empty.bin")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatalf("写入测试文件失败: %v", err)
	}
	result, err := (&Service{}).ComputeFileHash(path, []string{"md5", "sha256"})
	if err != nil {
		t.Fatalf("ComputeFileHash 失败: %v", err)
	}
	if result.Hashes["md5"] != "d41d8cd98f00b204e9800998ecf8427e" {
		t.Errorf("空文件 md5 = %s", result.Hashes["md5"])
	}
	if result.Hashes["sha256"] != "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" {
		t.Errorf("空文件 sha256 = %s", result.Hashes["sha256"])
	}
	if result.Size != 0 {
		t.Errorf("Size = %d，应 0", result.Size)
	}
}

// 流式口径：内容超过 io.Copy 单缓冲（32KB）也能算对——用确定性重复内容构造 ~2MB。
func TestComputeFileHashStreamedLargeContent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "large.bin")
	var builder strings.Builder
	for i := 0; i < 128*1024; i++ {
		builder.WriteString("CaDt-DataLens")
	}
	content := builder.String() // ~1.66 MB
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("写入测试文件失败: %v", err)
	}
	result, err := (&Service{}).ComputeFileHash(path, []string{"sha256"})
	if err != nil {
		t.Fatalf("ComputeFileHash 失败: %v", err)
	}
	// 对照：同内容直接经标准库现算一遍（不复制实现，只交叉验证流式读盘）
	digest := sha256HexForTest([]byte(content))
	if result.Hashes["sha256"] != digest {
		t.Errorf("大内容 sha256 = %s，应 %s", result.Hashes["sha256"], digest)
	}
	if result.Size != int64(len(content)) {
		t.Errorf("Size = %d，应 %d", result.Size, len(content))
	}
}

func TestComputeFileHashDefaultAlgorithmWhenEmpty(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "x.txt")
	if err := os.WriteFile(path, []byte("abc"), 0o600); err != nil {
		t.Fatalf("写入测试文件失败: %v", err)
	}
	result, err := (&Service{}).ComputeFileHash(path, nil)
	if err != nil {
		t.Fatalf("空算法清单应默认 SHA-256 而非报错: %v", err)
	}
	if _, ok := result.Hashes["sha256"]; !ok {
		t.Fatalf("默认应只算 sha256，实际 keys = %v", sortedHashKeysForTest(result.Hashes))
	}
	if len(result.Hashes) != 1 {
		t.Errorf("默认清单应只有 1 项，实际 %d", len(result.Hashes))
	}
}

func TestComputeFileHashErrors(t *testing.T) {
	svc := &Service{}
	dir := t.TempDir()

	if _, err := svc.ComputeFileHash(filepath.Join(dir, "missing.txt"), []string{"sha256"}); err == nil {
		t.Error("文件不存在应报错")
	} else if !strings.Contains(err.Error(), "无法读取文件") {
		t.Errorf("错误信息应可读，得到: %v", err)
	}

	if _, err := svc.ComputeFileHash(dir, []string{"sha256"}); err == nil {
		t.Error("目录路径应报错")
	} else if !strings.Contains(err.Error(), "是目录") {
		t.Errorf("错误信息应说明目录，得到: %v", err)
	}

	if _, err := svc.ComputeFileHash("", []string{"sha256"}); err == nil {
		t.Error("空路径应报错")
	}

	if _, err := svc.ComputeFileHash(dir, []string{"crc32"}); err == nil {
		t.Error("未知算法应报错")
	} else if !strings.Contains(err.Error(), "不支持的算法") {
		t.Errorf("错误信息应列出可用算法，得到: %v", err)
	}
}

func TestNormalizeAlgorithmsDedupeAndOrder(t *testing.T) {
	got, err := normalizeAlgorithms([]string{" SHA512 ", "sha1", "sha1", "", "SHA-256"})
	if err == nil {
		t.Fatalf("sha256 拼写带连字符应报错: %v", err)
	}
	got, err = normalizeAlgorithms([]string{" SHA512 ", "sha1", "sha1", "", "sha256"})
	if err != nil {
		t.Fatalf("normalizeAlgorithms 失败: %v", err)
	}
	want := []string{"sha512", "sha1", "sha256"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("归一化结果 %v，应 %v（去重 + 保序）", got, want)
	}
}

// sha256HexForTest：测试内直接用标准库现算（与被测代码同库不同路径，交叉验证）。
func sha256HexForTest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// sortedHashKeysForTest：测试内本地排序（原 SortedHashKeys 死导出已删，审查 P2）。
func sortedHashKeysForTest(hashes map[string]string) []string {
	keys := make([]string, 0, len(hashes))
	for key := range hashes {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
