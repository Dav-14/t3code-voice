package archive

import (
	"bufio"
	"bytes"
	"encoding/json"
	"math"
	"math/rand"
	"os/exec"
	"strconv"
	"strings"
	"testing"
)

func TestPythonJSONCrossLanguage(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	values := []string{
		`null`, `true`, `false`, `0`, `-0`, `-0.0`, `1.0`, `123456789012345678901234567890`,
		`1e-7`, `1e-6`, `1e-5`, `1e-4`, `1e15`, `1e16`, `1e20`, `1e400`, `-1e400`,
		`1.2345678901234567`, `1.23e-12`, `-0.0000999999999999`,
		`"é 😀 <\n\u007f"`, `"\ud800"`, `"\udc00"`, `"\ud800\udc00"`,
		`[1.0,null,{"z":2,"b":[true,"é"],"a":3}]`,
		`{"z":1,"a":{"b":2,"a":3},"x":0,"z":5}`,
		`{"\u0061":1,"a":2,"\ud800":"\udc00"}`,
	}
	const script = `import json, sys
for line in sys.stdin:
    print(json.dumps(json.loads(line)))
`
	cmd := exec.Command(python, "-I", "-c", script)
	cmd.Stdin = strings.NewReader(strings.Join(values, "\n") + "\n")
	output, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for i, raw := range values {
		if !scanner.Scan() {
			t.Fatalf("Python result missing for %s", raw)
		}
		expected := scanner.Text()
		got, err := pythonJSON(json.RawMessage(raw))
		if err != nil {
			t.Fatalf("case %d (%s): %v", i, raw, err)
		}
		if got != expected {
			t.Errorf("case %s: Go %s, Python %s", raw, got, expected)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if scanner.Scan() {
		t.Fatal("unexpected Python result")
	}
}

func TestPythonJSONFloatRepresentations(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	random := rand.New(rand.NewSource(42))
	var values []string
	for len(values) < 5000 {
		value := math.Float64frombits(random.Uint64())
		if math.IsNaN(value) || math.IsInf(value, 0) {
			continue
		}
		values = append(values, strconv.FormatFloat(value, 'g', -1, 64))
	}
	cmd := exec.Command(python, "-I", "-c", "import json,sys\nfor line in sys.stdin: print(json.dumps(json.loads(line)))")
	cmd.Stdin = strings.NewReader(strings.Join(values, "\n") + "\n")
	output, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for _, raw := range values {
		if !scanner.Scan() {
			t.Fatalf("Python result missing for %s", raw)
		}
		got, err := pythonJSON(json.RawMessage(raw))
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if got != scanner.Text() {
			t.Fatalf("%s: Go %s, Python %s", raw, got, scanner.Text())
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
}
