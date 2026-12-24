package main

import (
	"bytes"
	"io"
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/transform"
)

type chunkReader struct {
	chunks [][]byte
	index  int
}

func (r *chunkReader) Read(p []byte) (int, error) {
	if r.index >= len(r.chunks) {
		return 0, io.EOF
	}
	n := copy(p, r.chunks[r.index])
	if n < len(r.chunks[r.index]) {
		r.chunks[r.index] = r.chunks[r.index][n:]
		return n, nil
	}
	r.index++
	return n, nil
}

func readAllChunks(t *testing.T, r io.Reader, bufSize int) string {
	t.Helper()
	var out bytes.Buffer
	buf := make([]byte, bufSize)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			out.Write(buf[:n])
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	return out.String()
}

func TestAutoDecodeStreamingAsciiThenGBK(t *testing.T) {
	gbk, _, err := transform.Bytes(simplifiedchinese.GBK.NewEncoder(), []byte("中文日志\n"))
	if err != nil {
		t.Fatal(err)
	}
	raw := append([]byte("=== header ===\n"), gbk...)
	// 分块发送，确保非 ASCII 出现在后续块
	chunks := [][]byte{[]byte("=== head"), []byte("er ===\n"), gbk}
	got := readAllChunks(t, newDecodedReader(&chunkReader{chunks: chunks}, "auto"), 5)
	want := "=== header ===\n中文日志\n"
	if got != want {
		t.Fatalf("got %q want %q (raw len=%d)", got, want, len(raw))
	}
}

func TestAutoDecodeUTF8SplitAcrossReads(t *testing.T) {
	text := "中文日志，测试 UTF-8 分块读取"
	raw := []byte(text)
	var chunks [][]byte
	for i := 0; i < len(raw); i += 2 {
		end := i + 2
		if end > len(raw) {
			end = len(raw)
		}
		chunks = append(chunks, raw[i:end])
	}
	got := readAllChunks(t, newDecodedReader(&chunkReader{chunks: chunks}, "auto"), 3)
	if got != text {
		t.Fatalf("got %q want %q", got, text)
	}
	if bytes.ContainsRune([]byte(got), '\uFFFD') {
		t.Fatalf("unexpected replacement char in %q", got)
	}
}

func TestAutoDecodeUTF16LEBOM(t *testing.T) {
	text := "hello 中文"
	be := []byte{0xFF, 0xFE}
	for _, r := range text {
		if r < 0x80 {
			be = append(be, byte(r), 0)
		} else {
			// UTF-16LE 编码
			v := uint16(r)
			be = append(be, byte(v), byte(v>>8))
		}
	}
	got := readAllChunks(t, newDecodedReader(bytes.NewReader(be), "auto"), 4)
	if got != text {
		t.Fatalf("got %q want %q", got, text)
	}
}
