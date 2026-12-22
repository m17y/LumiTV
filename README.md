# LumiTV

跨平台影音聚合客户端：Windows / macOS / Linux 桌面、Android TV、Android 手机 / 平板、iOS / iPadOS。

> 基于 [PandaTv](https://github.com/7788dev/PandaTv)（MIT License）二次开发，原始版权声明见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 特性

- **影视聚合**：首页、剧集、电影、综艺、动漫、短剧、纪录片七个频道，支持分类浏览、搜索、收藏、观看记录
- **短剧频道**：内容取自片源的短剧分类，按 AI动漫 / 都市 / 古装 / 穿越 / 甜宠 / 重生 / 悬疑 / 反转 / 逆袭 分类浏览
- **电视直播**：内置央卫视 / 卫视频道直播源（清单远端更新），桌面、手机、电视三端都能看；分组切换，线路失效自动换线，并回退到备用源的同名频道
- **多片源**：同一部影片多线路自动切换，支持影片级 / 资源级优先级与失效降级
- **播放器**：内置播放器，支持 HLS、倍速、选集、章节、跳过片头片尾；可在设置里打开网速与延迟读数，贴片播放时右下角实时显示下载速度和响应时间
- **弹幕**：可从 B 站 / 腾讯 / 爱奇艺 / 优酷 / 芒果 拉取弹幕并叠加。开启后进播放器就自动匹配，不用手动搜；在一部剧里挑过的弹幕源会跟着这部剧的每一集，换集不用重挑
- **TV 遥控器适配**：Leanback 启动器、焦点导航、Android TV 原生界面
- **局域网投送**：手机扫电视上的二维码即可推送片源配置
- **红果短剧**：官方网页版给目录、简介和前几集试看；桌面 / 手机 / 平板可在设置里打开实验开关，直接播全集（见下）

## 下载

前往 [Releases](https://github.com/m17y/LumiTV/releases/latest) 下载对应平台的安装包。

| 平台 | 安装包 |
|---|---|
| Windows | `LumiTV-<版本>-Setup.exe` |
| macOS | `LumiTV-<版本>-mac-arm64.dmg` / `-mac-x64.dmg` |
| Linux | `LumiTV-<版本>-linux-x86_64.AppImage` / `-linux-amd64.deb` |
| Android TV | `LumiTV-TV-<版本>.apk` |
| Android 手机 | `LumiTV-Android-<版本>.apk` |
| iOS / iPadOS | `LumiTV-iOS-<版本>-unsigned.ipa` |

应用内「设置 → 关于 → 检查更新」可直接升级到最新版。

## 数据来源

应用的数据分三层，互相独立：

| 层 | 来源 | 说明 |
|---|---|---|
| 元数据（介绍 / 海报 / 榜单） | 豆瓣公开接口 | 决定「看什么」 |
| 播放源（视频流） | 仓库内 `resources/play-sources.json` 中的苹果 CMS 采集站 | 决定「能放什么」 |
| 弹幕 | B 站 / 腾讯 / 爱奇艺 / 优酷 / 芒果 | 仅弹幕，不含视频流 |

**默认线路清单是动态下发的**，不需要发版即可全网生效：

**四个镜像同时发问，谁先答用谁**——顺序重试在移动网络上一个超时就是白等 4.5 秒，
而慢的那个失败并不代表快的也失败：

```
启动 → 并发请求
      ① raw.githubusercontent.com/<repo>/<branch>/resources/play-sources.json
      ② cdn.jsdelivr.net/gh/<repo>@<branch>/resources/play-sources.json
      ③ fastly.jsdelivr.net/gh/<repo>@<branch>/resources/play-sources.json
      ④ gh-proxy.com/<直接地址>
    → 全部失败才回落到安装包内置的 resources/play-sources.json（离线兜底）
```

改清单只需编辑 `resources/play-sources.json` 并推送到 `main` 分支。

### 红果短剧（实验）

「设置 → 实验功能 → 红果实验：播全集」是**默认关闭的实验开关**，桌面、Android 手机 / 平板、iPhone / iPad 都可用（TV 没有短剧频道）。打开后，红果短剧详情页可以选任意一集，走红果 App 的签名接口取流，用接口返回的内容密钥在本机解开 CENC（cenc-aes-ctr）MP4 再播放。

- 接口来自第三方逆向项目 [openhongguo](https://github.com/beilunyang/openhongguo)（Apache-2.0），并非红果官方接口，可能随时失效；
- 要在本机解密、落盘缓存（桌面在 `userData/hongguo/cache`，手机在应用私有目录；最多约 1.5GB，7 天过期），只在当前设备可用；
- 视频流目前是 HEVC（`bytevc1`），Linux 上能否播放取决于系统解码器；
- 开关随时可以关掉，关掉后回到官方网页版的试看模式。

### 自定义源

「设置 → 线路设置」支持添加自己的接口（TVBox 接口格式），支持多线路：

```json
{
  "sites": [
    { "key": "mysite", "name": "我的线路", "type": 3, "api": "https://example.com/api.php/provide/vod/" }
  ]
}
```

## 从源码构建

需要 Node.js 24；Android 端另需 JDK 21 + Android SDK 37；iOS 端需 macOS + Xcode 16。

```bash
npm ci

npm run dev          # 桌面开发模式
npm run build        # 构建桌面产物到 out/
npm run pack         # 打成免安装 .app / 目录
npm run dist:mac:arm64   # macOS 安装包
npm run dist:win         # Windows 安装包

cd tv && ./gradlew assembleRelease       # Android TV
cd android && ./gradlew assembleRelease  # Android 手机
```

校验：

```bash
npm run typecheck
npm run check:rules
npm test
```

内置直播源里的「精选 · 手机蜂窝可用」是本仓库自己维护的清单（`resources/live/curated.m3u`）：
只收 https 线路，且每一路在生成时都拉过播放列表和第一片切片。上游清单变了就重新生成一次：

```bash
npm run live:curate -- --write   # 不带 --write 只打印统计，不覆盖文件
```

> macOS 上如果 shell 里带 `ELECTRON_RUN_AS_NODE=1`，需先 `unset ELECTRON_RUN_AS_NODE` 再 `npm run dev`，否则 Electron 会退化为纯 Node 启动并崩溃。

发版规范与品牌资源清单见 [RELEASING.md](RELEASING.md)。

## Docker

桌面版可以跑在容器里，用浏览器访问（Xvfb + x11vnc + noVNC）。适合装在 NAS 或家庭服务器上。

镜像由 GitHub Actions 构建并推送到 GHCR，支持 `linux/amd64` 与 `linux/arm64`。

```bash
docker compose up -d
```

打开 <http://localhost:6080/vnc.html> 即可看到界面。

线路、观看历史等数据保存在 `lumitv-data` 卷里，容器重建不丢。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LUMI_SCREEN` | `1600x900x24` | 虚拟屏幕分辨率 |

想自己构建而不是用现成镜像，把 `docker-compose.yml` 里的 `image:` 换成 `build: .`。

说明：

- 容器里没有 GPU，画面走软件渲染，高码率播放会更吃 CPU。
- 容器以 root 运行，因此 Electron 关闭了沙箱（`--no-sandbox`），只应在可信网络内使用。
- 只映射 `6080` 一个端口，VNC 的 5900 不对外暴露。
- 没有密码保护，noVNC 只要连得上就能操作，别直接暴露到公网。

## 免责声明

本项目是**播放器框架**，不提供、不存储、不托管任何音视频内容。

- 默认线路清单中的第三方片源由各自的第三方服务方提供和运营，与本项目及作者无合作、维护或利益关系。作者无法保证其可用性、稳定性或无广告。
- 元数据来自豆瓣公开接口，弹幕来自各视频平台公开接口，版权归各自权利人所有。
- 使用第三方接口、扩展或媒体内容时，请遵守适用法律和相应的使用条件。权利人可通过 [Issues](https://github.com/m17y/LumiTV/issues) 提交权益问题。
- 在适用法律允许的范围内，本项目及作者对第三方片源的内容、广告、外部跳转及使用产生的问题或损失不承担责任。

**请勿轻信片源中的广告或弹窗，勿点击广告链接、扫码、付款或填写个人信息。**

如果你要商用分发，请自行取得片源授权，或将产品改为「用户自带源」的纯播放器形态。

## 致谢

- [PandaTv](https://github.com/7788dev/PandaTv) —— 本项目的基础
- [TVBox](https://github.com/o0HalfLife0o/TVBoxOSC) 及其生态 —— 接口格式与解析思路
- [libmpv](https://github.com/mpv-player/mpv)、[Media3](https://github.com/androidx/media)、[hls.js](https://github.com/video-dev/hls.js) —— 播放内核

## License

[MIT](LICENSE)
