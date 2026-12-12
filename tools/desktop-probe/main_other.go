//go:build !windows

package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Fprintln(os.Stderr, "desktop-probe 只支持 Windows。")
	os.Exit(1)
}
