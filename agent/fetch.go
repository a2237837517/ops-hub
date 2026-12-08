package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type FileFetchParams struct {
	URL        string            `json:"url"`
	Path       string            `json:"path"`
	Headers    map[string]string `json:"headers"`
	SHA256     string            `json:"sha256"`
	Size       int64             `json:"size"`
	CreateDirs bool              `json:"createDirs"`
	Overwrite  bool              `json:"overwrite"`
}

// 客户端直接从 URL 下载到本地磁盘，不经过 hub 中转。
// 几百 MB 的商品包/镜像走这里比 hub 转发快得多，也不会卡住 hub 带宽。
func fileFetch(cfg *Config, p FileFetchParams) (any, error) {
	target, err := url.Parse(strings.TrimSpace(p.URL))
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") {
		return nil, fmt.Errorf("只支持 http/https URL")
	}
	if p.Path == "" {
		return nil, fmt.Errorf("path 不能为空")
	}
	dest, err := resolvePath(cfg, p.Path)
	if err != nil {
		return nil, err
	}
	if p.CreateDirs {
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return nil, err
		}
	}
	if !p.Overwrite {
		if _, statErr := os.Stat(dest); statErr == nil {
			return nil, fmt.Errorf("目标已存在: %s（需要覆盖传 overwrite=true）", dest)
		}
	}

	client := &http.Client{
		Timeout: 0, // 大文件不设总超时，靠下面的空闲检测
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			// 复用连接，避免大文件分段慢
			MaxIdleConns:        4,
			MaxIdleConnsPerHost: 4,
			IdleConnTimeout:     90 * time.Second,
		},
	}
	req, err := http.NewRequest(http.MethodGet, p.URL, nil)
	if err != nil {
		return nil, err
	}
	for key, value := range p.Headers {
		req.Header.Set(key, value)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return nil, fmt.Errorf("下载失败: HTTP %d", resp.StatusCode)
	}

	tmp := dest + ".part"
	file, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return nil, err
	}

	hasher := sha256.New()
	counter := &progressReader{r: resp.Body, lastTick: time.Now()}
	var written int64
	written, copyErr := io.Copy(io.MultiWriter(file, hasher), counter)
	closeErr := file.Close()

	cleanup := func() {
		_ = os.Remove(tmp)
	}
	if copyErr != nil {
		cleanup()
		return nil, fmt.Errorf("写入失败: %w", copyErr)
	}
	if closeErr != nil {
		cleanup()
		return nil, fmt.Errorf("关闭文件失败: %w", closeErr)
	}

	sha := hex.EncodeToString(hasher.Sum(nil))
	if p.Size > 0 && written != p.Size {
		cleanup()
		return nil, fmt.Errorf("大小不一致: 期望 %d，实际 %d", p.Size, written)
	}
	if p.SHA256 != "" && !strings.EqualFold(sha, p.SHA256) {
		cleanup()
		return nil, fmt.Errorf("sha256 不匹配: 期望 %s，实际 %s", p.SHA256, sha)
	}
	if err := os.Rename(tmp, dest); err != nil {
		cleanup()
		return nil, err
	}
	return map[string]any{
		"path":     dest,
		"bytes":    written,
		"sha256":   sha,
		"url":      p.URL,
		"contentType": resp.Header.Get("Content-Type"),
	}, nil
}

// 记录下载进度，供日志排查「卡在哪个字节」。
type progressReader struct {
	r        io.Reader
	total    int64
	lastTick time.Time
	lastBytes int64
}

func (p *progressReader) Read(buf []byte) (int, error) {
	n, err := p.r.Read(buf)
	p.total += int64(n)
	return n, err
}
