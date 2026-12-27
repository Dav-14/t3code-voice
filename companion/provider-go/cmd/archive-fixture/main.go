// archive-fixture exercises the provider archive from integration tests.
// It is not part of the production provider binary.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"

	"github.com/Dav-14/t3code-voice/provider/internal/archive"
)

var sessionID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string, input io.Reader, output, diagnostic io.Writer) error {
	if len(args) == 0 {
		return errors.New("expected enqueue or journal")
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	fs.SetOutput(diagnostic)
	switch args[0] {
	case "enqueue":
		identity := fs.String("identity", "", "thread ID")
		source := fs.String("source", "", "source rollout")
		sessions := fs.String("sessions-root", "", "rollout root")
		calls := fs.String("calls-root", "", "private calls root")
		project := fs.String("project", "", "project root")
		segment := fs.String("segment", "", "optional resumed session ID")
		incomplete := fs.Bool("incomplete", false, "mark the ticket incomplete")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 0 || *identity == "" || *source == "" || *sessions == "" || *calls == "" || *project == "" {
			return errors.New("enqueue requires identity, source, sessions-root, calls-root and project")
		}
		return (archive.Config{SessionsRoot: *sessions, CallsRoot: *calls, Project: *project}).Enqueue(*identity, *source, *incomplete, *segment)
	case "journal":
		identity := fs.String("identity", "", "session ID")
		calls := fs.String("calls-root", "", "private calls root")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 0 || *identity == "" || *calls == "" {
			return errors.New("journal requires identity and calls-root")
		}
		return exerciseJournal(*identity, *calls, input, output)
	default:
		return errors.New("expected enqueue or journal")
	}
}

func exerciseJournal(identity, calls string, input io.Reader, output io.Writer) error {
	if !sessionID.MatchString(identity) {
		return errors.New("invalid fixture session ID")
	}
	path := filepath.Join(calls, "sessions", identity+".live")
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return errors.New("fixture journal already exists or is inaccessible")
	}
	j := archive.NewJournal(archive.Config{CallsRoot: calls}, identity)
	defer j.Close()
	if err := j.Append("user", "Question"); err != nil {
		return err
	}
	if err := j.Append("assistant", "Réponse 123456"); err != nil {
		return err
	}
	flushed := make(chan struct{})
	if err := j.Submit(func() { close(flushed) }); err != nil {
		return err
	}
	<-flushed
	// If either async write failed, do not claim the journal is saved.
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("fixture journal unavailable")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return errors.New("fixture journal unavailable")
	}
	scan := bufio.NewScanner(bytes.NewReader(data))
	for _, expected := range []struct{ role, text string }{{"user", "Question"}, {"assistant", "Réponse 123456"}} {
		if !scan.Scan() {
			return errors.New("fixture journal incomplete")
		}
		var row struct {
			Role string `json:"role"`
			Text string `json:"text"`
		}
		if json.Unmarshal(scan.Bytes(), &row) != nil || row.Role != expected.role || row.Text != expected.text {
			return errors.New("fixture journal incomplete")
		}
	}
	if scan.Scan() || scan.Err() != nil {
		return errors.New("fixture journal invalid")
	}
	if _, err := fmt.Fprintln(output, "saved"); err != nil {
		return err
	}
	_, err = bufio.NewReader(input).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	j.Close()
	return j.Wait()
}
