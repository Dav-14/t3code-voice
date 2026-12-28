package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"

	"github.com/Dav-14/t3code-voice/provider/internal/bridge"
)

// The Go port must not be used for calls until end-to-end parity is qualified.
const parityQualified = false

func main() {
	args := os.Args[1:]
	const codex = "/bin/codex"
	if len(args) == 0 || args[0] != "app-server" || contains(args, "--help") {
		if err := syscall.Exec(codex, append([]string{codex}, args...), os.Environ()); err != nil {
			fmt.Fprintln(os.Stderr, "Codex unavailable:", err)
			os.Exit(1)
		}
	}
	if !parityQualified {
		fmt.Fprintln(os.Stderr, "Voice provider Go port is not qualified for calls")
		os.Exit(1)
	}
	if err := bridge.Run(codex, args, os.Stdin, os.Stdout); err != nil {
		var exited *exec.ExitError
		if errors.As(err, &exited) && exited.ExitCode() >= 0 {
			os.Exit(exited.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "Voice provider stopped:", err)
		os.Exit(1)
	}
}
func contains(args []string, s string) bool {
	for _, a := range args {
		if a == s {
			return true
		}
	}
	return false
}
