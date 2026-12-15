//go:build windows

// Synthetic test host only: no DataLens instance or production service.
package main

import (
	"datalens/internal/aichat"
	"datalens/internal/fileio"
	"fmt"
	"github.com/wailsapp/wails/v3/pkg/application"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type App struct{ done chan string }

func (a *App) FixtureDone(result string) { a.done <- result }

// Test only: the caller never controls a directory. Use real DataLens encoding,
// directory creation, checked save and byte-for-byte readback under a fresh root.
func (a *App) RoundTrip(path, contents string) bool {
	if !regexp.MustCompile("^fixture:/root/[.]cadt/answers/card-[a-z0-9-]+[.](json|svg|obj|stl|txt)$").MatchString(path) {
		return false
	}
	root, err := os.MkdirTemp(".", "workspace-")
	if err != nil {
		return false
	}
	dir := filepath.Join(root, ".cadt", "answers")
	if new(aichat.Chat).AIEnsureDir(dir) != nil {
		return false
	}
	name := filepath.Join(dir, filepath.Base(path))
	result, err := new(fileio.Files).SaveFileChecked(name, contents, "\n", false, "utf-8", "")
	if err != nil || result == nil || !result.OK || result.Conflict {
		return false
	}
	data, err := os.ReadFile(name)
	return err == nil && string(data) == contents
}
func main() {
	root, _ := os.Getwd()
	if len(os.Args) != 2 || !strings.HasPrefix(filepath.Base(root), "cadt-widget-smoke-") || filepath.Dir(root) != os.TempDir() {
		panic("private fixture only")
	}
	count := 1
	if os.Args[1] == "two" {
		count = 2
	}
	api := &App{done: make(chan string, 4)}
	app := application.New(application.Options{Name: "DataLens synthetic widgets", Services: []application.Service{application.NewService(api)},
		Assets:  application.AssetOptions{Handler: http.FileServer(http.Dir(filepath.Join(root, "site")))},
		Windows: application.WindowsOptions{WebviewUserDataPath: filepath.Join(root, "webview-"+os.Args[1]), AdditionalBrowserArgs: []string{"--disable-background-networking"}}})
	for i := 0; i < count; i++ {
		name := fmt.Sprintf("test%d", i)
		app.Window.NewWithOptions(application.WebviewWindowOptions{Name: name, Title: "DataLens fixture", URL: "/", Hidden: true, Width: 900, Height: 820})
	}
	go func() {
		defer app.Quit()
		for i := 0; i < count; i++ {
			select {
			case result := <-api.done:
				fmt.Println("WIDGET_RESULT " + result)
			case <-time.After(40 * time.Second):
				fmt.Println("native timeout")
				return
			}
		}
	}()
	if err := app.Run(); err != nil {
		panic(err)
	}
}
