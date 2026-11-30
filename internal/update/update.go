// Package update：检查更新——拉取 Gitee 最新 Release 并与当前版本比较。
// Version 由宿主（main）注入。
package update

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"datalens/internal/vercmp"
)

const (
	updateRepo         = "candysweet-cdt/CaDt-DataLens"
	updateReleaseAPI   = "https://gitee.com/api/v5/repos/" + updateRepo + "/releases/latest"
	updateReleasesPage = "https://gitee.com/" + updateRepo + "/releases"
)

var updateHTTPClient = &http.Client{Timeout: 12 * time.Second}

type UpdateInfo struct {
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion,omitempty"`
	HasUpdate      bool   `json:"hasUpdate"`
	Status         string `json:"status"`
	Title          string `json:"title,omitempty"`
	Notes          string `json:"notes,omitempty"`
	PageUrl        string `json:"pageUrl,omitempty"`
	DownloadUrl    string `json:"downloadUrl,omitempty"`
	DownloadName   string `json:"downloadName,omitempty"`
	PublishedAt    string `json:"publishedAt,omitempty"`
}

type updateRelease struct {
	TagName   string        `json:"tag_name"`
	Name      string        `json:"name"`
	Body      string        `json:"body"`
	CreatedAt string        `json:"created_at"`
	Assets    []updateAsset `json:"assets"`
}

type updateAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Version 当前编译版本（根 app_core.go 的 appVersion），用于比较新旧与 User-Agent。
	Version string
}

// check 读取 Gitee 最新 Release，并与当前编译版本比较。
// 刻意不导出：导出会随 Service 嵌入 App 被提升成前端可调绑定（守卫会红）。
func (s *Service) check() (*UpdateInfo, error) {
	return check(updateReleaseAPI, s.deps.Version)
}

func check(apiURL, current string) (*UpdateInfo, error) {
	info := &UpdateInfo{CurrentVersion: current, Status: "ok", PageUrl: updateReleasesPage}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	release, found, err := fetchLatestRelease(ctx, apiURL, current)
	if err != nil {
		return info, err
	}
	if !found {
		info.Status = "no-release"
		return info, nil
	}
	info.LatestVersion = strings.TrimSpace(release.TagName)
	if info.LatestVersion == "" {
		return info, fmt.Errorf("发布信息缺少版本号")
	}
	info.HasUpdate = vercmp.Compare(info.LatestVersion, current) > 0
	info.Title = strings.TrimSpace(release.Name)
	info.Notes = strings.TrimSpace(release.Body)
	info.PublishedAt = strings.TrimSpace(release.CreatedAt)
	info.DownloadUrl, info.DownloadName = pickInstallerAsset(release.Assets)
	return info, nil
}

func fetchLatestRelease(ctx context.Context, apiURL, version string) (*updateRelease, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "CaDt-DataLens/"+strings.TrimPrefix(version, "v"))
	resp, err := updateHTTPClient.Do(req)
	if err != nil {
		return nil, false, fmt.Errorf("无法连接 Gitee：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, false, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, false, fmt.Errorf("Gitee 返回 HTTP %d", resp.StatusCode)
	}
	var release updateRelease
	body := io.LimitReader(resp.Body, 1<<20)
	if err := json.NewDecoder(body).Decode(&release); err != nil {
		return nil, false, fmt.Errorf("解析发布信息失败：%w", err)
	}
	return &release, true, nil
}

// pickInstallerAsset 优先选择文件名带 installer 的 exe，否则取第一个 exe 资产。
func pickInstallerAsset(assets []updateAsset) (string, string) {
	bestURL, bestName := "", ""
	for _, asset := range assets {
		name := strings.TrimSpace(asset.Name)
		url := strings.TrimSpace(asset.BrowserDownloadURL)
		if url == "" || !strings.HasSuffix(strings.ToLower(name), ".exe") {
			continue
		}
		if strings.Contains(strings.ToLower(name), "installer") {
			return url, name
		}
		if bestURL == "" {
			bestURL, bestName = url, name
		}
	}
	return bestURL, bestName
}
