# Experimental Go Voice provider

This is the earlier Go port retained for investigation alongside the Python
provider in `../provider/codex`. It is not included in the runtime image. The
app-server entry point refuses calls until the implementation has been reviewed
and proven equivalent in a real T3 Voice call. Do not remove the guard based on
unit tests alone.

To compare implementations, distinguish runtime code from tests and fixtures:
this snapshot contains about 2,190 lines of Go runtime and helper code and
3,000 lines of Go tests; the Python provider has about 1,085 lines, plus its
separate tests. These totals count all lines, including comments and blanks.
Different structure and coverage make line counts a starting point for review,
not a quality verdict.

Run `go test -race ./...` and `go vet ./...` from this directory. The opt-in
real Codex initialization and thread-start test requires setting
`VOICE_TEST_REAL_CODEX` to an absolute Codex executable and uses a temporary
home and project. It does not exercise audio or a model turn.
