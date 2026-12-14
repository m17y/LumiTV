# syntax=docker/dockerfile:1

# ---------- 构建：产出 out/、resources/ 与 Electron 二进制 ----------
FROM node:24-bookworm-slim AS build
WORKDIR /app

# Electron 45 没有 postinstall，二进制要显式下载；默认走国内镜像，可用 --build-arg 覆盖。
ARG ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
ENV ELECTRON_MIRROR=${ELECTRON_MIRROR}

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
# 只构建桌面产物；versions:sync 要同步 iOS/Android 工程版本号，构建上下文里没有那些工程。
RUN npx electron-vite build

RUN node node_modules/electron/install.js && test -x node_modules/electron/dist/electron

# ---------- 运行：Electron + Xvfb + x11vnc + noVNC ----------
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    ELECTRON_DISABLE_SECURITY_WARNINGS=1 \
    LUMI_SCREEN=1600x900x24

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates tini xvfb x11vnc novnc websockify \
      libgtk-3-0 libnss3 libnspr4 libasound2 libgbm1 libdrm2 \
      libx11-6 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 \
      libxkbcommon0 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 \
      libcairo2 libpango-1.0-0 libxss1 libxtst6 libcups2 \
      fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app/out ./out
COPY --from=build /app/resources ./resources
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules/electron/dist /opt/electron
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

EXPOSE 6080
VOLUME ["/root/.config/LumiTV"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
