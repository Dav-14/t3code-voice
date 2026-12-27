package archive

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// pythonJSON reproduces the default Python json.loads/json.dumps representation
// for fields that the Python provider copies without a type restriction.
// Object insertion order and replacement of duplicate keys match Python dicts.
func pythonJSON(raw json.RawMessage) (string, error) {
	if !json.Valid(raw) || !utf8.Valid(raw) {
		return "", errors.New("invalid json field")
	}
	p := pythonJSONParser{data: raw}
	result, err := p.value(0)
	if err != nil {
		return "", err
	}
	p.space()
	if p.offset != len(p.data) {
		return "", errors.New("trailing json")
	}
	return result, nil
}

type pythonJSONParser struct {
	data   []byte
	offset int
}

func (p *pythonJSONParser) space() {
	for p.offset < len(p.data) {
		switch p.data[p.offset] {
		case ' ', '\n', '\r', '\t':
			p.offset++
		default:
			return
		}
	}
}

func (p *pythonJSONParser) value(depth int) (string, error) {
	if depth > 900 {
		return "", errors.New("json nesting exceeds limit")
	}
	p.space()
	if p.offset >= len(p.data) {
		return "", errors.New("missing json value")
	}
	switch p.data[p.offset] {
	case '"':
		return p.stringValue()
	case '{':
		return p.object(depth + 1)
	case '[':
		return p.array(depth + 1)
	default:
		start := p.offset
		for p.offset < len(p.data) && !bytes.ContainsRune([]byte(",]} \t\r\n"), rune(p.data[p.offset])) {
			p.offset++
		}
		token := string(p.data[start:p.offset])
		if token == "true" || token == "false" || token == "null" {
			return token, nil
		}
		return pythonNumber(token)
	}
}

func (p *pythonJSONParser) array(depth int) (string, error) {
	p.offset++
	p.space()
	var values []string
	for p.offset < len(p.data) && p.data[p.offset] != ']' {
		value, err := p.value(depth)
		if err != nil {
			return "", err
		}
		values = append(values, value)
		p.space()
		if p.data[p.offset] == ',' {
			p.offset++
			p.space()
		} else {
			break
		}
	}
	if p.offset >= len(p.data) || p.data[p.offset] != ']' {
		return "", errors.New("invalid json array")
	}
	p.offset++
	return "[" + strings.Join(values, ", ") + "]", nil
}

func (p *pythonJSONParser) object(depth int) (string, error) {
	p.offset++
	p.space()
	type entry struct{ key, value string }
	var values []entry
	index := make(map[string]int)
	for p.offset < len(p.data) && p.data[p.offset] != '}' {
		key, err := p.stringValue()
		if err != nil {
			return "", err
		}
		p.space()
		if p.offset >= len(p.data) || p.data[p.offset] != ':' {
			return "", errors.New("invalid json object")
		}
		p.offset++
		value, err := p.value(depth)
		if err != nil {
			return "", err
		}
		if i, ok := index[key]; ok {
			values[i].value = value
		} else {
			index[key] = len(values)
			values = append(values, entry{key, value})
		}
		p.space()
		if p.data[p.offset] == ',' {
			p.offset++
			p.space()
		} else {
			break
		}
	}
	if p.offset >= len(p.data) || p.data[p.offset] != '}' {
		return "", errors.New("invalid json object")
	}
	p.offset++
	parts := make([]string, 0, len(values))
	for _, v := range values {
		parts = append(parts, v.key+": "+v.value)
	}
	return "{" + strings.Join(parts, ", ") + "}", nil
}

func (p *pythonJSONParser) stringValue() (string, error) {
	if p.offset >= len(p.data) || p.data[p.offset] != '"' {
		return "", errors.New("invalid json string")
	}
	p.offset++
	var out strings.Builder
	out.WriteByte('"')
	writeRune := func(r rune) { encoded := pyString(string(r)); out.WriteString(encoded[1 : len(encoded)-1]) }
	for p.offset < len(p.data) {
		c := p.data[p.offset]
		p.offset++
		if c == '"' {
			out.WriteByte('"')
			return out.String(), nil
		}
		if c != '\\' {
			if c < utf8.RuneSelf {
				writeRune(rune(c))
				continue
			}
			r, n := utf8.DecodeRune(p.data[p.offset-1:])
			p.offset += n - 1
			writeRune(r)
			continue
		}
		if p.offset >= len(p.data) {
			return "", errors.New("invalid json escape")
		}
		escaped := p.data[p.offset]
		p.offset++
		switch escaped {
		case '"', '\\', '/':
			writeRune(rune(escaped))
		case 'b':
			writeRune('\b')
		case 'f':
			writeRune('\f')
		case 'n':
			writeRune('\n')
		case 'r':
			writeRune('\r')
		case 't':
			writeRune('\t')
		case 'u':
			value, err := p.hex4()
			if err != nil {
				return "", err
			}
			if value >= 0xd800 && value <= 0xdbff && p.offset+6 <= len(p.data) && p.data[p.offset] == '\\' && p.data[p.offset+1] == 'u' {
				next, parseErr := strconv.ParseUint(string(p.data[p.offset+2:p.offset+6]), 16, 16)
				if parseErr == nil && next >= 0xdc00 && next <= 0xdfff {
					p.offset += 6
					writeRune(utf16.DecodeRune(rune(value), rune(next)))
					continue
				}
			}
			if value >= 0xd800 && value <= 0xdfff {
				fmt.Fprintf(&out, `\u%04x`, value)
			} else {
				writeRune(rune(value))
			}
		default:
			return "", errors.New("invalid json escape")
		}
	}
	return "", errors.New("unterminated json string")
}

func (p *pythonJSONParser) hex4() (uint64, error) {
	if p.offset+4 > len(p.data) {
		return 0, errors.New("invalid unicode escape")
	}
	value, err := strconv.ParseUint(string(p.data[p.offset:p.offset+4]), 16, 16)
	p.offset += 4
	return value, err
}

func pythonNumber(token string) (string, error) {
	if !strings.ContainsAny(token, ".eE") {
		if len(strings.TrimPrefix(token, "-")) > 4300 {
			return "", errors.New("integer exceeds Python limit")
		}
		if token == "-0" {
			return "0", nil
		}
		return token, nil
	}
	value, err := strconv.ParseFloat(token, 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return "", err
	}
	if math.IsInf(value, 1) {
		return "Infinity", nil
	}
	if math.IsInf(value, -1) {
		return "-Infinity", nil
	}
	scientific := strconv.FormatFloat(value, 'e', -1, 64)
	pos := strings.LastIndexByte(scientific, 'e')
	exponent, err := strconv.Atoi(scientific[pos+1:])
	if err != nil {
		return "", err
	}
	if exponent >= -4 && exponent < 16 {
		fixed := strconv.FormatFloat(value, 'f', -1, 64)
		if !strings.Contains(fixed, ".") {
			fixed += ".0"
		}
		return fixed, nil
	}
	return scientific, nil
}
