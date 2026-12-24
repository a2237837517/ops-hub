package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"
)

var (
	utf8BOM    = []byte{0xEF, 0xBB, 0xBF}
	utf16LEBOM = []byte{0xFF, 0xFE}
	utf16BEBOM = []byte{0xFE, 0xFF}
)

// autoDecodeReader 在流式输出里自动判断 UTF-8 / GBK / UTF-16。
//
// 旧实现只看前 4KB：命令开头是 ASCII、后面才出现中文（GBK）时会被误判成 UTF-8，
// 后半段中文全部乱码。这里改成状态机：
//   - 纯 ASCII 直接原样输出，不等待、不缓冲；
//   - 遇到非 ASCII 后先判断是完整 UTF-8 还是 GBK，再切换解码器；
//   - UTF-8 模式下把不完整的末尾字节保留到下一次 Read，避免把中文切两半。
type autoDecodeReader struct {
	src   io.Reader
	mode  string // "" / "utf8" / "gbk" / "stream"
	raw   []byte
	out   []byte
	tail  []byte
	trans io.Reader
	eof   bool
}

func newAutoDecodeReader(r io.Reader) io.Reader {
	return &autoDecodeReader{src: r}
}

func (a *autoDecodeReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		if len(a.out) > 0 {
			n := copy(p, a.out)
			a.out = a.out[n:]
			return n, nil
		}

		switch a.mode {
		case "stream":
			return a.trans.Read(p)

		case "utf8":
			if n, err := a.readUTF8(p); n > 0 || err != nil {
				return n, err
			}
			// 继续读，直到有完整字符或 EOF

		default:
			n, err := a.readUndecided()
			if len(a.out) > 0 {
				continue
			}
			if err != nil {
				return n, err
			}
			if n > 0 {
				continue
			}
		}
	}
}

func (a *autoDecodeReader) readUndecided() (int, error) {
	if len(a.raw) == 0 && !a.eof {
		buf := make([]byte, 32*1024)
		n, err := a.src.Read(buf)
		if n > 0 {
			a.raw = append(a.raw, buf[:n]...)
		}
		if err == io.EOF {
			a.eof = true
		} else if err != nil {
			return 0, err
		}
		if n == 0 && !a.eof {
			return 0, nil
		}
	}

	// 处理 BOM
	if hasPrefix(a.raw, utf16LEBOM) || hasPrefix(a.raw, utf16BEBOM) {
		order := unicode.LittleEndian
		if hasPrefix(a.raw, utf16BEBOM) {
			order = unicode.BigEndian
		}
		rest := a.raw[2:]
		a.raw = nil
		a.mode = "stream"
		a.trans = transform.NewReader(io.MultiReader(bytes.NewReader(rest), a.src), unicode.UTF16(order, unicode.UseBOM).NewDecoder())
		return 0, nil
	}
	if hasPrefix(a.raw, utf8BOM) {
		rest := a.raw[len(utf8BOM):]
		a.raw = nil
		a.mode = "utf8"
		a.tail = rest
		return 0, nil
	}

	// 找第一个非 ASCII 字节：前面的 ASCII 在 UTF-8 和 GBK 中完全一致，可直接输出。
	firstNonASCII := -1
	for i, b := range a.raw {
		if b >= 0x80 {
			firstNonASCII = i
			break
		}
	}
	if firstNonASCII < 0 {
		a.out = append(a.out, a.raw...)
		a.raw = nil
		if a.eof {
			return len(a.out), io.EOF
		}
		return len(a.out), nil
	}
	if firstNonASCII > 0 {
		a.out = append(a.out, a.raw[:firstNonASCII]...)
		a.raw = append(a.raw[:0:0], a.raw[firstNonASCII:]...)
		return len(a.out), nil
	}

	// 开头就是非 ASCII：判断是不是完整/未完成的 UTF-8。
	// 如果数据不够判定，继续从源读，但最多等到 EOF 或 4 字节；避免 UTF-8 中文被截断。
	for {
		state := classifyUTF8(a.raw)
		if state == "invalid" {
			// 确定为 GBK（或其他非 UTF-8 中文编码）
			rest := a.raw
			a.raw = nil
			a.mode = "stream"
			a.trans = transform.NewReader(io.MultiReader(bytes.NewReader(rest), a.src), simplifiedchinese.GBK.NewDecoder())
			return 0, nil
		}
		if state == "valid" && (len(a.raw) >= 4 || a.eof || bytes.IndexByte(a.raw, '\n') >= 0) {
			a.mode = "utf8"
			a.tail = a.raw
			a.raw = nil
			return 0, nil
		}
		if a.eof {
			// 不够 4 字节且未判定：按 UTF-8 原样输出（常见于单个 ASCII/短中文片段）
			if state == "valid" {
				a.mode = "utf8"
				a.tail = a.raw
				a.raw = nil
				return 0, nil
			}
			// 未完成的多字节序列：按 GBK 尝试解码，失败再原样输出
			rest := a.raw
			a.raw = nil
			a.mode = "stream"
			a.trans = transform.NewReader(bytes.NewReader(rest), simplifiedchinese.GBK.NewDecoder())
			return 0, nil
		}
		buf := make([]byte, 32*1024)
		n, err := a.src.Read(buf)
		if n > 0 {
			a.raw = append(a.raw, buf[:n]...)
			continue
		}
		if err == io.EOF {
			a.eof = true
			continue
		}
		if err != nil {
			return 0, err
		}
	}
}

func (a *autoDecodeReader) readUTF8(p []byte) (int, error) {
	for {
		if len(a.tail) > 0 {
			data := a.tail
			i := 0
			for i < len(data) {
				r, size := utf8.DecodeRune(data[i:])
				if r == utf8.RuneError && size == 1 {
					if data[i] < 0x80 {
						i++
						continue
					}
					if isIncompleteUTF8Tail(data[i:]) && !a.eof {
						break
					}
					// EOF 或非法字节：原样输出，避免卡住
					i++
					continue
				}
				i += size
			}
			if i == 0 {
				if a.eof {
					i = len(data)
				} else {
					// 只剩不完整字符，继续读下一块
					i = 0
				}
			}
			if i > 0 {
				n := copy(p, data[:i])
				if n < i {
					a.tail = append([]byte(nil), data[n:]...)
				} else {
					a.tail = append([]byte(nil), data[i:]...)
				}
				if a.eof && len(a.tail) == 0 {
					return n, io.EOF
				}
				return n, nil
			}
		}
		if a.eof {
			return 0, io.EOF
		}
		buf := make([]byte, 32*1024)
		n, err := a.src.Read(buf)
		if n > 0 {
			a.tail = append(a.tail, buf[:n]...)
		}
		if err == io.EOF {
			a.eof = true
		} else if err != nil {
			return 0, err
		}
	}
}

func classifyUTF8(data []byte) string {
	if len(data) == 0 {
		return "incomplete"
	}
	for i := 0; i < len(data); {
		b := data[i]
		if b < 0x80 {
			i++
			continue
		}
		r, size := utf8.DecodeRune(data[i:])
		if r == utf8.RuneError && size == 1 {
			if isIncompleteUTF8Tail(data[i:]) {
				return "incomplete"
			}
			return "invalid"
		}
		i += size
	}
	return "valid"
}

func isIncompleteUTF8Tail(b []byte) bool {
	if len(b) == 0 {
		return true
	}
	first := b[0]
	var need int
	switch {
	case first >= 0xC2 && first <= 0xDF:
		need = 2
	case first >= 0xE0 && first <= 0xEF:
		need = 3
	case first >= 0xF0 && first <= 0xF4:
		need = 4
	default:
		return false
	}
	if len(b) >= need {
		return false
	}
	for _, c := range b[1:] {
		if c&0xC0 != 0x80 {
			return false
		}
	}
	return true
}

func hasPrefix(data, prefix []byte) bool {
	return len(data) >= len(prefix) && bytes.Equal(data[:len(prefix)], prefix)
}

func newDecodedReader(r io.Reader, explicit string) io.Reader {
	br := bufio.NewReaderSize(r, 16*1024)
	enc := strings.ToLower(strings.TrimSpace(explicit))
	if enc != "" && enc != "auto" {
		if dec := decoderFor(enc); dec != nil {
			return transform.NewReader(br, dec)
		}
	}
	return newAutoDecodeReader(br)
}

func decoderFor(name string) *encoding.Decoder {
	switch strings.ToLower(name) {
	case "utf-8", "utf8":
		return encoding.Nop.NewDecoder()
	case "gbk":
		return simplifiedchinese.GBK.NewDecoder()
	case "gb18030":
		return simplifiedchinese.GB18030.NewDecoder()
	case "utf-16le", "utf16le":
		return unicode.UTF16(unicode.LittleEndian, unicode.UseBOM).NewDecoder()
	case "utf-16be", "utf16be":
		return unicode.UTF16(unicode.BigEndian, unicode.UseBOM).NewDecoder()
	default:
		return nil
	}
}

func validUTF8Prefix(buf []byte) bool {
	// 末尾可能是被截断的多字节字符，先退到字符边界再判断
	end := len(buf)
	for i := 0; i < 4 && end > 0; i++ {
		if utf8.Valid(buf[:end]) {
			return true
		}
		if buf[end-1]&0xC0 == 0x80 || buf[end-1] >= 0xC0 {
			end--
			continue
		}
		break
	}
	return utf8.Valid(buf[:end])
}

func decodeBytes(data []byte, explicit string) (string, string, error) {
	if explicit != "" && explicit != "auto" {
		if dec := decoderFor(explicit); dec != nil {
			out, _, err := transform.Bytes(dec, data)
			return string(out), explicit, err
		}
	}
	if bytes.HasPrefix(data, utf16LEBOM) || bytes.HasPrefix(data, utf16BEBOM) {
		order := unicode.LittleEndian
		if bytes.HasPrefix(data, utf16BEBOM) {
			order = unicode.BigEndian
		}
		out, _, err := transform.Bytes(unicode.UTF16(order, unicode.UseBOM).NewDecoder(), data)
		return string(out), "utf-16le", err
	}
	if bytes.HasPrefix(data, utf8BOM) {
		data = data[len(utf8BOM):]
	}
	if utf8.Valid(data) {
		return string(data), "utf-8", nil
	}
	out, _, err := transform.Bytes(simplifiedchinese.GBK.NewDecoder(), data)
	if err != nil {
		return string(data), "binary", fmt.Errorf("decode failed: %w", err)
	}
	return string(out), "gbk", nil
}

func encodeText(text, encodingName string) ([]byte, error) {
	switch strings.ToLower(strings.TrimSpace(encodingName)) {
	case "", "utf-8", "utf8":
		return []byte(text), nil
	case "utf-8-bom", "utf8bom":
		// PowerShell 5.1 默认按 ANSI 读无 BOM 文件，中文脚本必须带 BOM
		return append([]byte{0xEF, 0xBB, 0xBF}, []byte(text)...), nil
	case "gbk":
		out, _, err := transform.Bytes(simplifiedchinese.GBK.NewEncoder(), []byte(text))
		return out, err
	case "gb18030":
		out, _, err := transform.Bytes(simplifiedchinese.GB18030.NewEncoder(), []byte(text))
		return out, err
	case "utf-16le", "utf16le":
		out, _, err := transform.Bytes(unicode.UTF16(unicode.LittleEndian, unicode.IgnoreBOM).NewEncoder(), []byte(text))
		return out, err
	default:
		return nil, fmt.Errorf("unsupported encoding: %s", encodingName)
	}
}

func trimToLastNewline(data []byte) ([]byte, int) {
	for i := len(data) - 1; i >= 0; i-- {
		if data[i] == '\n' {
			return data[:i+1], i + 1
		}
	}
	return data, len(data)
}
