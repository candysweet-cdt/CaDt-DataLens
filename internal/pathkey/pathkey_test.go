package pathkey

import "testing"

func TestFold(t *testing.T) {
	cases := []struct{ in, want string }{
		{"", ""},
		{"D:\\ws", "d:/ws"},
		{"d:/ws/", "d:/ws/"},
		{"C:\\Users\\Admin\\File.JSON", "c:/users/admin/file.json"},
		{"already/lower", "already/lower"}, // 快路径
		{"中文\\路径", "中文/路径"},                // 非 ASCII 不误判大写
		{"D:\\A B\\c", "d:/a b/c"},         // 空格原样保留
		{"İ", "i"},                         // 非 ASCII 大写按 unicode 简单映射（与旧实现字符串等价）
	}
	for _, c := range cases {
		if got := Fold(c.in); got != c.want {
			t.Errorf("Fold(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// TestFoldNoTrim 明确边界：Fold 不去尾斜杠、不去空白——那是调用方的口径。
func TestFoldNoTrim(t *testing.T) {
	if got := Fold(" d:/ws/ "); got != " d:/ws/ " {
		t.Errorf("Fold 不应处理首尾空白，得到 %q", got)
	}
}

func TestFoldIdempotent(t *testing.T) {
	for _, in := range []string{"D:\\A\\B/", "c:/x", "", "混合\\Path"} {
		once := Fold(in)
		if twice := Fold(once); twice != once {
			t.Errorf("Fold 不幂等：%q → %q → %q", in, once, twice)
		}
	}
}
