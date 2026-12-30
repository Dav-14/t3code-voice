package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

const testID = "00000000-0000-0000-0000-000000000123"

func setupCalls(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	for _, name := range []string{"sessions", "queue"} {
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestEnqueueCommand(t *testing.T) {
	calls := setupCalls(t)
	sourceRoot := t.TempDir()
	source := filepath.Join(sourceRoot, "rollout-"+testID+".jsonl")
	project := "/fixture/project"
	content := fmt.Sprintf(`{"type":"session_meta","timestamp":"t","payload":{"id":"%s","cwd":"%s"}}
{"type":"realtime_item","timestamp":"t","payload":{"type":"realtime_session_started","realtime_session_id":"%s"}}
{"type":"realtime_item","timestamp":"t","payload":{"type":"transcript_segment","realtime_session_id":"%s","role":"user","text":"Question","id":"one"}}
{"type":"realtime_item","timestamp":"t","payload":{"type":"realtime_session_closed","realtime_session_id":"%s"}}
`, testID, project, testID, testID, testID)
	if err := os.WriteFile(source, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	args := []string{"enqueue", "--identity", testID, "--source", source, "--sessions-root", sourceRoot, "--calls-root", calls, "--project", project}
	var stdout, stderr bytes.Buffer
	if err := run(args, strings.NewReader(""), &stdout, &stderr); err != nil {
		t.Fatalf("enqueue: %v, %s", err, stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("unexpected output: %q", stdout.String())
	}
	if _, err := os.Stat(filepath.Join(calls, "queue", testID+".json")); err != nil {
		t.Fatal(err)
	}
	bad := append([]string(nil), args...)
	bad[2] = "../bad"
	if err := run(bad, strings.NewReader(""), io.Discard, io.Discard); err == nil {
		t.Fatal("accepted invalid ID")
	}
	if err := run([]string{"enqueue"}, strings.NewReader(""), io.Discard, io.Discard); err == nil {
		t.Fatal("accepted missing args")
	}
}

func TestFixtureHelper(t *testing.T) {
	if os.Getenv("ARCHIVE_FIXTURE_TEST_HELPER") != "yes" {
		return
	}
	args := []string{"journal", "--identity", testID, "--calls-root", os.Getenv("ARCHIVE_FIXTURE_TEST_ROOT")}
	if err := run(args, os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(0)
}

func TestJournalCommandCompletes(t *testing.T) {
	calls := setupCalls(t)
	var output bytes.Buffer
	args := []string{"journal", "--identity", testID, "--calls-root", calls}
	if err := run(args, strings.NewReader("\n"), &output, io.Discard); err != nil {
		t.Fatal(err)
	}
	if output.String() != "saved\n" {
		t.Fatalf("unexpected output: %q", output.String())
	}
	file, err := os.Open(filepath.Join(calls, "sessions", testID+".live"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("lease not released after normal shutdown: %v", err)
	}
	syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
	if err := run(args, strings.NewReader("\n"), io.Discard, io.Discard); err == nil {
		t.Fatal("accepted an existing journal as a newly saved fixture")
	}
	if err := run([]string{"journal", "--identity", "../bad", "--calls-root", calls}, strings.NewReader(""), io.Discard, io.Discard); err == nil {
		t.Fatal("accepted invalid ID")
	}
	if err := run([]string{"journal"}, strings.NewReader(""), io.Discard, io.Discard); err == nil {
		t.Fatal("accepted missing args")
	}
	if err := run([]string{"unknown"}, strings.NewReader(""), io.Discard, io.Discard); err == nil {
		t.Fatal("accepted unknown command")
	}
}

func TestJournalSavedAndLeaseReleasedAfterKill(t *testing.T) {
	calls := setupCalls(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestFixtureHelper$")
	cmd.Env = append(os.Environ(), "ARCHIVE_FIXTURE_TEST_HELPER=yes", "ARCHIVE_FIXTURE_TEST_ROOT="+calls)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	}()
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || line != "saved\n" {
		t.Fatalf("journal startup: %q, %v, %s", line, err, stderr.String())
	}
	journal := filepath.Join(calls, "sessions", testID+".live")
	file, err := os.Open(journal)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
		syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		t.Fatal("journal lease not held")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil {
		t.Fatal("killed process exited successfully")
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("lease remained after process died: %v", err)
	}
	syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
}
