package gitinfo

import (
	"errors"
	"testing"
	"time"
)

func testGrant() RepoPlanGrant {
	return RepoPlanGrant{
		SessionID: "s1", WorkspaceID: "ws1", ConfigRevision: 3,
		Action: RepoActionCommitPush, StyleRoot: `D:\ws\web`,
		Entries: []RepoPlanGrantEntry{
			{CandidateID: "c1", Name: "web", Root: `D:\ws\web`, Branch: "main",
				Remote: "origin", RemoteBranch: "main", ExpectedHead: "aaa", CommitPaths: []string{"src/a.ts"}},
			{CandidateID: "c2", Name: "api", Root: `D:\ws\api`, Branch: "main",
				Remote: "origin", RemoteBranch: "main", ExpectedHead: "bbb", CommitPaths: []string{"src/b.ts"}},
		},
	}
}

func TestRepoPlanGuardBindsWindowAndScope(t *testing.T) {
	guard := NewRepoPlanGuard(time.Minute)
	token, err := guard.Issue("winA#1", testGrant())
	if err != nil {
		t.Fatalf("签发票据失败：%v", err)
	}
	// 别的窗口不能使用该票据。
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winB#2", `D:\ws\web`, "msg", []string{"src/a.ts"}, "origin", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("跨窗口使用票据应被拒绝：%v", err)
	}
	// 未勾选的仓库不在票据里。
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winA#1", `D:\ws\docs`, "msg", []string{"src/a.ts"}, "origin", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("未勾选仓库应被拒绝：%v", err)
	}
	// 推送目标必须与冻结计划一致。
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winA#1", `D:\ws\web`, "msg", []string{"src/a.ts"}, "upstream", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("改动远端应被拒绝：%v", err)
	}
	// 提交路径集合必须与冻结计划一致（不能夹带别的文件）。
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winA#1", `D:\ws\web`, "msg", []string{"src/a.ts", "src/secret.ts"}, "origin", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("夹带路径应被拒绝：%v", err)
	}
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winA#1", `D:\ws\web`, "msg", []string{"src/a.ts"}, "origin", "main"); err != nil {
		t.Fatalf("合法请求应通过：%v", err)
	}
	// 提交权消费后不能重复提交（只重试推送不算重复提交）。
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winA#1", `D:\ws\web`, "msg2", []string{"src/a.ts"}, "origin", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("重复提交应被拒绝：%v", err)
	}
	// 推送失败可以只重试推送，成功后不可重放。
	if _, _, err := guard.AuthorizePush(token, "winA#1", `D:\ws\web`, "origin", "main"); err != nil {
		t.Fatalf("推送失败后应允许只重试推送：%v", err)
	}
	guard.RecordPush(token, `D:\ws\web`, false)
	if _, _, err := guard.AuthorizePush(token, "winA#1", `D:\ws\web`, "origin", "main"); err != nil {
		t.Fatalf("推送失败后应仍可重试：%v", err)
	}
	guard.RecordPush(token, `D:\ws\web`, true)
	if _, _, err := guard.AuthorizePush(token, "winA#1", `D:\ws\web`, "origin", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("推送成功后不得重复推送：%v", err)
	}
	// 另一仓不受本仓消费影响。
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winA#1", `D:\ws\api`, "msg", []string{"src/b.ts"}, "origin", "main"); err != nil {
		t.Fatalf("另一仓应独立授权：%v", err)
	}
}

func TestRepoPlanGuardRejectsExpiredAndMalformedPlans(t *testing.T) {
	guard := NewRepoPlanGuard(time.Minute)
	now := time.Unix(1000, 0)
	guard.now = func() time.Time { return now }
	token, err := guard.Issue("winA#1", testGrant())
	if err != nil {
		t.Fatalf("签发失败：%v", err)
	}
	now = now.Add(2 * time.Minute)
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winA#1", `D:\ws\web`, "msg", []string{"src/a.ts"}, "origin", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("过期票据应被拒绝：%v", err)
	}
	bad := testGrant()
	bad.Action = "pull"
	if _, err := guard.Issue("winA#1", bad); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("不支持的动作应被拒绝：%v", err)
	}
	bad = testGrant()
	bad.Entries[0].CommitPaths = []string{"../outside.txt"}
	if _, err := guard.Issue("winA#1", bad); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("越界提交路径应被拒绝：%v", err)
	}
	bad = testGrant()
	bad.Entries[0].Remote = ""
	if _, err := guard.Issue("winA#1", bad); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("缺少推送目标应被拒绝：%v", err)
	}
	bad = testGrant()
	bad.Entries = append(bad.Entries, bad.Entries[0])
	if _, err := guard.Issue("winA#1", bad); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("重复仓库应被拒绝：%v", err)
	}
}

func TestRepoPlanGuardCommitOnlyAndRemoteHead(t *testing.T) {
	guard := NewRepoPlanGuard(time.Minute)
	grant := testGrant()
	grant.Action = RepoActionCommit
	grant.Entries = grant.Entries[:1]
	grant.Entries[0].Remote = ""
	grant.Entries[0].RemoteBranch = ""
	token, err := guard.Issue("winA#1", grant)
	if err != nil {
		t.Fatalf("签发仅提交票据失败：%v", err)
	}
	// 仅提交计划不能推送或提交并推送。
	if _, _, err := guard.AuthorizePush(token, "winA#1", `D:\ws\web`, "origin", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("仅提交票据不应允许推送：%v", err)
	}
	if _, _, err := guard.AuthorizeCommitAndPush(token, "winB#1", `D:\ws\web`, "msg", []string{"src/a.ts"}, "", ""); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("仅提交票据不应允许提交并推送：%v", err)
	}
	if _, _, err := guard.AuthorizeCommit(token, "winA#1", `D:\ws\web`, "msg", []string{"src/a.ts"}); err != nil {
		t.Fatalf("合法仅提交应通过：%v", err)
	}
	// 远端核实同样需要票据与正确目标。
	pushGrant := testGrant()
	pushGrant.Action = RepoActionPush
	pushGrant.Entries = pushGrant.Entries[:1]
	pushGrant.Entries[0].CommitPaths = nil
	pushToken, err := guard.Issue("winA#1", pushGrant)
	if err != nil {
		t.Fatalf("签发推送票据失败：%v", err)
	}
	if _, _, err := guard.AuthorizeRemoteHead(pushToken, "winA#1", `D:\ws\web`, "upstream", "main"); !errors.Is(err, ErrRepoPlanInvalid) {
		t.Fatalf("远端核实目标不一致应被拒绝：%v", err)
	}
	if _, _, err := guard.AuthorizePush(pushToken, "winA#1", `D:\ws\web`, "origin", "main"); err != nil {
		t.Fatalf("仅推送应通过：%v", err)
	}
}
