#!/bin/sh
set -eu

SCREEN="${LUMI_SCREEN:-1600x900x24}"

Xvfb :99 -screen 0 "$SCREEN" -nolisten tcp -ac &
for _ in $(seq 1 60); do [ -S /tmp/.X11-unix/X99 ] && break; sleep 0.2; done

x11vnc -display :99 -forever -shared -nopw -rfbport 5900 -noxdamage -quiet &
websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 &

# 容器里没有 GPU，也拿不到 user namespace，沙箱与硬件加速都需要显式关掉。
exec /opt/electron/electron /app \
  --no-sandbox --disable-setuid-sandbox \
  --disable-gpu --disable-software-rasterizer \
  --disable-dev-shm-usage
