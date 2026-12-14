//go:build windows

// Separate test-only Wails process. No DataLens profile, model provider,
// web tab, shell integration or file tool is loaded by this host.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"datalens/internal/aitransport"
	"datalens/internal/steward"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type transport struct{}

func (transport) StreamResponse(ctx context.Context, _ context.CancelCauseFunc, id string, cfg aitransport.Config, _ []aitransport.Message, _ []aitransport.ToolDef, emit aitransport.Emitter, _ int) error {
	if !cfg.BoundRoute {
		return fmt.Errorf("no pinned model")
	}
	emit(aitransport.EventChunk, aitransport.ChunkPayload{Id: id, Delta: "native mock"})
	var d aitransport.DonePayload
	_ = json.Unmarshal([]byte(`{"finishReason":"stop","statusCode":200,"usage":{"promptTokens":3,"completionTokens":2}}`), &d)
	emit(aitransport.EventDone, d)
	return nil
}

type App struct {
	svc  *steward.Service
	done chan string
}

func (a *App) StewardCommand(ctx context.Context, raw string) (string, error) {
	return a.svc.StewardCommand(ctx, raw)
}
func (a *App) FixtureDone(message string) {
	select {
	case a.done <- message:
	default:
	}
}
func owner(ctx context.Context) string {
	if w, ok := ctx.Value(application.WindowKey).(*application.WebviewWindow); ok {
		return w.Name()
	}
	return ""
}
func main() {
	if os.Getenv("CADT_STEWARD_FIXTURE") != "local-ui-test" || len(os.Args) != 2 {
		panic("temporary local fixture only")
	}
	root := os.Args[1]
	api := &App{done: make(chan string, 2)}
	api.svc = steward.New(steward.Deps{Root: func() string { return root }, Owner: owner, Transport: transport{}, Config: func() (string, error) {
		return `{"profiles":[{"id":"fixture","name":"Test","baseURL":"https://example.invalid/v1","apiKey":"not-a-key","models":[{"id":"m","model":"test-model"}]}]}`, nil
	}})
	app := application.New(application.Options{Name: "Dot UI Fixture", Services: []application.Service{application.NewService(api)},
		Assets:  application.AssetOptions{Handler: http.FileServer(http.Dir(filepath.Join(root, "site")))},
		Windows: application.WindowsOptions{WebviewUserDataPath: filepath.Join(root, "webview"), AdditionalBrowserArgs: []string{"--disable-background-networking"}}})
	for _, name := range []string{"left", "right"} {
		app.Window.NewWithOptions(application.WebviewWindowOptions{Title: "Dot test", Name: name, URL: "/", Hidden: true, Width: 900, Height: 760})
	}
	out := make(chan string, 1)
	go func() {
		defer app.Quit()
		got := map[string]bool{}
		timer := time.NewTimer(35 * time.Second)
		defer timer.Stop()
		for len(got) < 2 {
			select {
			case v := <-api.done:
				if v != "left" && v != "right" {
					out <- v
					return
				}
				got[v] = true
			case <-timer.C:
				out <- "native timeout"
				return
			}
		}
		out <- "PASS"
	}()
	if err := app.Run(); err != nil {
		panic(err)
	}
	v := <-out
	if v != "PASS" {
		panic(v)
	}
	fmt.Println("Wails WebView2 PASS: two hidden windows, shared Go ledger, model binding, singleton, rendering, keyboard send.")
}
