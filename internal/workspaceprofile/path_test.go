package workspaceprofile

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestSharedPathVectors(t *testing.T) {
	content, err := os.ReadFile("../../testdata/workspace-profile-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Profile Profile
		Paths   []struct {
			Raw          string
			Purpose      Purpose
			Code         PathCode
			Supported    bool
			RootID       string
			RelativePath string
		}
		Alias []struct {
			Name     string
			Occupied []string
			Expected string
		}
	}
	if err := json.Unmarshal(content, &cases); err != nil {
		t.Fatal(err)
	}
	for _, v := range cases.Paths {
		t.Run(v.Raw, func(t *testing.T) {
			got, code := Parse(cases.Profile, v.Raw, v.Purpose, v.Supported)
			if code != v.Code || got.RootID != v.RootID || got.RelativePath != v.RelativePath {
				t.Fatalf("got %+v / %s; want root=%s path=%s code=%s", got, code, v.RootID, v.RelativePath, v.Code)
			}
			if code == OK {
				path := got.ActualRoot + "/" + got.RelativePath
				back, backCode := CandidateFromCanonicalPath(cases.Profile, strings.ToUpper(path[:1])+path[1:], v.Purpose)
				if backCode != OK || back != got {
					t.Fatalf("inverse lookup: %+v / %s", back, backCode)
				}
				ref := got.Reference
				rev := cases.Profile
				rev.Roots = []Member{rev.Roots[1], rev.Roots[0]}
				reopened, code := ResolveReference(rev, ref, v.Purpose)
				if code != OK || reopened != got || got.ProjectRoot != "D:/code/web" || got.IsMajor != (got.RootID == "r1") {
					t.Fatalf("lost round trip/major identity: %+v / %s", reopened, code)
				}
			}
		})
	}
	for _, v := range cases.Alias {
		if got := SuggestAlias(v.Name, v.Occupied); got != v.Expected {
			t.Errorf("%s: got %s, want %s", v.Name, got, v.Expected)
		}
	}
}

func TestRetiredMemberCannotRetargetReference(t *testing.T) {
	p := Profile{ID: "w", Major: "major", Roots: []Member{{"major", "web", "A:/web"}, {"replacement", "api-2", "B:/api"}}}
	if _, code := ResolveReference(p, Reference{"w", "retired", "a.txt"}, File); code != StaleReference {
		t.Fatalf("stale identity reported as %s", code)
	}
	if _, code := ResolveReference(p, Reference{"prior", "replacement", "a.txt"}, File); code != StaleReference {
		t.Fatalf("stale profile reported as %s", code)
	}
}

func TestMissingAliasDiagnostics(t *testing.T) {
	p := Profile{RetiredAliases: []string{"Old"}}
	if MissingAliasCode(p, "old") != RetiredAlias || MissingAliasCode(p, "other") != UnknownAlias {
		t.Fatal("owner diagnostics must distinguish missing aliases")
	}
}
