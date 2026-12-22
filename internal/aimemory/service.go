package aimemory

// service.go: Wails binding carrier (embedded in App, methods promoted to *App).

// AIMemoryWrite writes one memory file (lock + atomic replace), returning its absolute path.
func (s *Service) AIMemoryWrite(dir string, name string, content string) (string, error) {
	return Write(dir, name, content)
}
