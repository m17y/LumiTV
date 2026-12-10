# LumiTV 二开运维手册

> 本仓库基于 [PandaTv](https://github.com/7788dev/PandaTv)（MIT）二次开发。
> 原始版权声明保留在 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`，请勿删除。

---

## 1. 改品牌 / 改仓库地址：只需动两个文件

| 端 | 文件 | 作用 |
|---|---|---|
| 桌面 + 手机（Electron / WebView） | `src/shared/brand.ts` | 仓库 slug、更新地址、默认片源清单地址 |
| Android TV + 手机原生壳 | `tv/app/src/main/java/app/panda/tv/Brand.kt` | 同上（Kotlin 版本） |

两个文件内容一一对应，**改一处必须同步改另一处**。

当前默认值：

```ts
APP_NAME   = 'LumiTV'
REPO_OWNER = 'lumitv'      // ← 换成你的 GitHub 用户名 / 组织
REPO_NAME  = 'LumiTV'      // ← 换成你的仓库名
DEFAULT_BRANCH = 'main'    // ← 片源清单所在分支
```

`ARTIFACT_PREFIX` 同时决定了更新检查时识别的安装包文件名前缀，
必须和 `package.json` 的 `artifactName`、`.github/workflows/release.yml` 的资产名保持一致。

### 品牌视觉资源

改名字不会自动换图，下面四类资源需要你用自己的设计稿替换（当前是生成的占位版）：

| 资源 | 路径 | 规格 |
|---|---|---|
| 界面左上角 Logo | `src/renderer/brand/logo-mark.svg` | 64×64 viewBox，透明背景 |
| 桌面应用图标 | `resources/app-icon.png` | 1024×1024 |
| TV 启动器图标 | `tv/app/src/main/res/mipmap-{mdpi,hdpi,xhdpi,xxhdpi}/ic_launcher.png` | 48/72/96/144 |
| TV 横幅 | `tv/app/src/main/res/drawable-xhdpi/tv_banner.png` | 320×180（Leanback 规范） |

> `android/` 手机端沿用同一套 `mipmap` 命名，改的时候别漏。

---

## 2. 自动更新是怎么工作的

三端逻辑一致，都是「查 GitHub Releases → 用正则挑出属于本平台的资产 → 校验 sha256 → 下载 → 安装」：

| 端 | 实现文件 | 触发入口 |
|---|---|---|
| 桌面（Win/macOS/Linux） | `src/main/updates.ts` | 设置 → 关于 → 检查更新 |
| 手机 / 平板 | `src/mobile/updates.ts` + `android/.../MobileUpdater.kt` | 我的 → 关于 → 检查更新 |
| Android TV | `tv/app/src/main/java/app/panda/tv/data/TvUpdates.kt` | 首页 → 关于 → 检查更新 |

关键行为：

- 只认 **非 draft、非 prerelease** 的 Release；
- 版本号从资产文件名里解析，并和当前 `versions.json` 的版本比较，**更大**才提示；
- 下载优先走 `https://gh-proxy.com/` 镜像，失败自动回退 GitHub 直连；
- 校验 `sha256`，不一致直接丢弃；
- 资产 URL 必须位于 `https://github.com/<你的slug>/releases/download/` 下，否则视为不可信。

---

## 3. 发版命名规则（不合规就不会触发更新）

版本号格式固定 `主.次.修订`（如 `1.0.0`），三端各自独立但写在同一份 `versions.json`。

| 平台 | 资产文件名 | 正则（等价） |
|---|---|---|
| Windows | `LumiTV-1.0.0-Setup.exe` | `^LumiTV-\d+\.\d+\.\d+-Setup\.exe$` |
| macOS arm64 | `LumiTV-1.0.0-mac-arm64.dmg` | `^LumiTV-…-mac-(arm64\|x64\|universal)\.dmg$` |
| macOS x64 | `LumiTV-1.0.0-mac-x64.dmg` | 同上 |
| Linux AppImage | `LumiTV-1.0.0-linux-x86_64.AppImage` | `^LumiTV-…-linux-(x86_64\|x64\|arm64)\.AppImage$` |
| Linux deb | `LumiTV-1.0.0-linux-amd64.deb` | `^LumiTV-…-linux-(x64\|amd64\|arm64)\.deb$` |
| Android TV | `LumiTV-TV-1.0.0.apk` | `^LumiTV-TV-(\d+\.\d+\.\d+)\.apk$` |
| Android 手机 | `LumiTV-Android-1.0.0.apk` | `^LumiTV-Android-(\d+\.\d+\.\d+)\.apk$` |
| iOS / iPadOS | `LumiTV-iOS-1.0.0-unsigned.ipa` | `^LumiTV-iOS-(\d+\.\d+\.\d+)-unsigned\.ipa$` |

> ⚠️ **两个坑**
> 1. **带 `-unsigned` 的 APK 不会被更新识别**。CI 在未配置签名密钥时会产出
>    `LumiTV-TV-1.0.0-unsigned.apk`，这个名字**匹配不上**更新正则。
>    正式发版必须配置签名，让资产名是不带后缀的 `LumiTV-TV-1.0.0.apk`。
> 2. 资产名里的版本号必须和 tag/正文一致，否则用户更新到旧版本会反复提示。

---

## 4. 视频源怎么"由我们控制"

App 启动时会去远端拉一份**默认片源清单**，拉不到才用安装包里内置的那份。
所以**换源不需要重新发版**，改一个 JSON 推到 GitHub 就全端生效。

### 链路

```
启动
 ├─ 1. 拉 https://cdn.jsdelivr.net/gh/<slug>@<branch>/resources/play-sources.json
 ├─ 2. 失败 → 回退 https://raw.githubusercontent.com/<slug>/<branch>/resources/play-sources.json
 └─ 3. 仍失败 → 用内置 resources/play-sources.json（离线兜底）
```

### 操作

1. 编辑仓库里的 `resources/play-sources.json`；
2. `version` 加 1（客户端据此判断是否需要替换本地缓存）；
3. 提交并推到 `DEFAULT_BRANCH`（默认 `main`）；
4. 用户下次启动生效。

### jsDelivr 缓存

`@main` 分支文件在 jsDelivr 上最长缓存 **12 小时**。要立刻生效：

```bash
curl https://purge.jsdelivr.net/gh/<owner>/<repo>@main/resources/play-sources.json
```

或者直接把 `src/shared/brand.ts` / `Brand.kt` 里的 `SOURCE_RULES_URL`
换成自己的对象存储 / CDN 地址（这样就不受 jsDelivr 缓存和可用性影响）。

### 字段说明

```jsonc
{
  "version": 8,              // 递增，客户端据此决定是否替换缓存
  "verifiedAt": "2026-12-10",// 人工校验日期，仅展示/审计用
  "maxDropRatio": 0.15,      // 允许的源失效率上界
  "foreignBlockMaxSeconds": 60,
  "sources": [
    {
      "key": "my-a",         // 唯一标识
      "name": "我的线路 A",   // 展示名
      "api": "https://example.com/api.php/provide/vod",
      "enabled": true,
      "priority": 1,         // 越小越优先
      "adPaths": [],         // 需要过滤的广告字段路径
      "fingerprints": []     // 内容指纹
    }
  ]
}
```

> ⚠️ **内置兜底文件也要换**：`resources/play-sources.json` 目前仍是上游
> 那套苹果 CMS 采集站清单（量子/魔都/非凡…）。这些站点**没有授权**，
> 商用分发有侵权风险。请替换成自有或已获授权的源，或清空 `sources` 数组，
> 把产品做成「用户自带源」的播放器外壳。

---

## 5. 首次发版流程

```bash
# 1. 改品牌与仓库地址
vi src/shared/brand.ts
vi tv/app/src/main/java/app/panda/tv/Brand.kt

# 2. 定版本号
vi versions.json          # 三端都从 1.0.0 起
npm run versions:sync     # 写回 package.json / gradle

# 3. 本地验证
npm run typecheck
npm run check:rules
npm test
npm run test:release

# 4. 打 tag 触发发布流水线
git tag v1.0.0
git push origin main --tags
```

发版后在 Releases 页面**逐个核对资产名**是否符合上面的表——名字错一个字符，
对应平台的自动更新就永久失效，而且用户端不会报错（只是"已是最新版本"）。

---

## 6. 改完之后各端的构建命令

| 目标 | 命令 | 前置条件 |
|---|---|---|
| 桌面 dev | `npm run dev` | Node 24 |
| 桌面安装包 | `npm run dist` | Node 24 |
| 手机/平板 Web 包 | `npm run build:mobile` | Node 24 |
| Android TV | `cd tv && ./gradlew assembleRelease` | JDK 21 + Android SDK 37 |
| Android 手机 | `cd android && ./gradlew assembleRelease` | 同上 |

> 当前开发机只有 JDK 17 且未安装 Android SDK，**TV/手机 APK 无法在本机构建**，
> 需要装 Android Studio 或走 CI。

---

## 7. 合规提醒

TVBox 系生态的默认源多为盗版采集站，Google Play 与国内应用商店均不接受此类应用。
商用前务必确认：

- 片源为自有版权、已获授权，或产品定位为「用户自带源」的纯播放器；
- 不要内置 `disguised`（伪装上架）变体；
- 保留 MIT 声明与「基于 PandaTv 二次开发」的署名。
