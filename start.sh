#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

NODE_EXE="node"

# 已有本地便携版则直接用
if [ -x ".runtime/node/bin/node" ]; then
  NODE_EXE=".runtime/node/bin/node"
fi

# 系统没有 node 且没有本地便携版 → 从镜像站自动下载（兼容 Linux / macOS）
if ! command -v node >/dev/null 2>&1 && [ "$NODE_EXE" = "node" ]; then
  echo "[setup] 未检测到 Node.js，自动从镜像站下载..."
  NODE_VERSION="v22.14.0"
  OS="$(uname -s)"
  ARCH="$(uname -m)"

  case "$OS" in
    Linux)  OS_TAG="linux";  EXT="tar.xz" ;;
    Darwin) OS_TAG="darwin"; EXT="tar.gz" ;;
    *) echo "[错误] 不支持的操作系统：$OS"; exit 1 ;;
  esac

  case "$ARCH" in
    x86_64)        ARCH_TAG="x64" ;;
    aarch64|arm64) ARCH_TAG="arm64" ;;
    *) echo "[错误] 不支持的架构：$ARCH"; exit 1 ;;
  esac

  PKG_NAME="node-${NODE_VERSION}-${OS_TAG}-${ARCH_TAG}"
  RUNTIME_DIR=".runtime"
  mkdir -p "$RUNTIME_DIR"
  ARCHIVE="$RUNTIME_DIR/${PKG_NAME}.${EXT}"

  ok=""
  for url in \
    "https://registry.npmmirror.com/-/binary/node/${NODE_VERSION}/${PKG_NAME}.${EXT}" \
    "https://npmmirror.com/mirrors/node/${NODE_VERSION}/${PKG_NAME}.${EXT}" \
    "https://nodejs.org/dist/${NODE_VERSION}/${PKG_NAME}.${EXT}"; do
    echo "[setup] 尝试 $url"
    if curl -fsSL --connect-timeout 15 --max-time 600 -o "$ARCHIVE" "$url"; then
      size="$(wc -c < "$ARCHIVE" | tr -d '[:space:]')"
      if [ "${size:-0}" -gt 10000000 ]; then
        ok=1
        break
      fi
    fi
  done
  [ -n "$ok" ] || { echo "[错误] 下载失败，请手动安装 Node.js 20.10+ / 22 LTS (https://nodejs.org/)"; exit 1; }

  rm -rf "$RUNTIME_DIR/node"
  if [ "$EXT" = "tar.xz" ]; then
    tar -xJf "$ARCHIVE" -C "$RUNTIME_DIR"
  else
    tar -xzf "$ARCHIVE" -C "$RUNTIME_DIR"
  fi
  mv "$RUNTIME_DIR/$PKG_NAME" "$RUNTIME_DIR/node"
  rm -f "$ARCHIVE"
  NODE_EXE="$RUNTIME_DIR/node/bin/node"
  echo "[setup] Node.js ${NODE_VERSION} 已就绪：$NODE_EXE"
fi

echo "=================================================="
echo "  Gemini Hand Open - 本地 MCP 桥接服务启动中..."
echo "  就绪后将自动打开本地控制台"
echo "=================================================="
echo ""

exec "$NODE_EXE" client/daemon.mjs --open
