# syntax=docker/dockerfile:1

# ---------- 构建：产出 out/ 与 resources/ ----------
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# 只构建桌面产物；versions:sync 要同步 iOS/Android 工程版本号，容器里不需要。
RUN npx electron-vite build

# ---------- 运行：Electron + Xvfb + noVNC ----------
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    ELECTRON_DISABLE_SECURITY_WARNINGS=1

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
