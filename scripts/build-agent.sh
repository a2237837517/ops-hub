#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../agent"

GO_BIN="${GO_BIN:-/usr/local/go/bin/go}"
if ! command -v "$GO_BIN" >/dev/null 2>&1; then
  GO_BIN="go"
fi

# Windows 必须用 Go 1.20.14 构建。
# Go 1.21+ 的运行时依赖 bcryptprimitives.dll!ProcessPrng，Windows 7 / Server 2008 R2
# 没有这个导出，二进制会在启动时直接失败（服务安装不上、手动运行也没输出）。
# 详见 docs/pitfalls.md「Windows 7 / Server 2008 R2 必须用 Go 1.20 构建」。
WINDOWS_TOOLCHAIN="${WINDOWS_TOOLCHAIN:-go1.20.14}"

export CGO_ENABLED=0
export GOPROXY="${GOPROXY:-https://goproxy.cn,direct}"
OUT_DIR="$(cd .. && pwd)/dist/agent"
mkdir -p "$OUT_DIR"

echo "==> go mod tidy (toolchain $WINDOWS_TOOLCHAIN)"
GOTOOLCHAIN="$WINDOWS_TOOLCHAIN" "$GO_BIN" mod tidy

build() {
  local goos="$1"
  local goarch="$2"
  local output="$3"
  local toolchain="${4:-}"
  echo "==> build $goos/$goarch -> $output${toolchain:+ (toolchain $toolchain)}"
  if [ -n "$toolchain" ]; then
    GOTOOLCHAIN="$toolchain" GOOS="$goos" GOARCH="$goarch" "$GO_BIN" build \
      -trimpath \
      -ldflags "-s -w" \
      -o "$OUT_DIR/$output" \
      .
  else
    GOOS="$goos" GOARCH="$goarch" "$GO_BIN" build \
      -trimpath \
      -ldflags "-s -w" \
      -o "$OUT_DIR/$output" \
      .
  fi
}

# Linux 保持默认 Go（当前构建机为 1.24）；Windows 固定 1.20.14 兼容老系统。
build windows amd64 "ops-agent-windows-amd64.exe" "$WINDOWS_TOOLCHAIN"
build windows 386   "ops-agent-windows-386.exe"   "$WINDOWS_TOOLCHAIN"
build linux   amd64 "ops-agent-linux-amd64"
build linux   arm64 "ops-agent-linux-arm64"
build linux   386   "ops-agent-linux-386"

# 构建后自检：Windows 产物必须真的是 Go 1.20.x，防止脚本/环境变化后悄悄退回新版 Go。
verify_windows_go() {
  local file="$1"
  local got
  got="$("$GO_BIN" version -m "$OUT_DIR/$file" | awk 'NR==1 {print $2}')"
  case "$got" in
    "$WINDOWS_TOOLCHAIN"*) echo "    OK $file: $got" ;;
    *)
      echo "ERROR: $file 由 $got 构建，必须是 $WINDOWS_TOOLCHAIN（Win7/Server 2008 R2 兼容）" >&2
      exit 1
      ;;
  esac
}
echo "==> verify Windows toolchain"
verify_windows_go "ops-agent-windows-amd64.exe"
verify_windows_go "ops-agent-windows-386.exe"

echo
echo "构建完成，输出目录: $OUT_DIR"
ls -lh "$OUT_DIR"
