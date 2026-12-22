# openhongguo 的 Node 绑定（vendored）

红果桌面实验的取流 SDK，来自 [beilunyang/openhongguo](https://github.com/beilunyang/openhongguo) 的 Node 绑定（Apache-2.0，见 `LICENSE-openhongguo.txt`）。Go wasm 运行时的许可见 `GO_LICENSE.txt`。

## 来源

- 基础版本：openhongguo v0.4.1（`cac5dbc`）
- 打了 PR #30 的修复：`730b6c37b0e15712dd20968438e85aa768f703d0`，`fix(sign): zero device risk flags in x-medusa/x-gorgon and retain x-medusa on playback POST`（v0.4.1 的签名会被服务端判成匿名受限，拿不到播放流和 contentKey）
- 用 Go 1.27.5 按 `bindings/node/scripts/build.mjs` 重新编了 wasm：`GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w"`

## 本目录里的文件

| 文件 | 说明 |
|---|---|
| `openhongguo.js` | 上游 `bindings/node/index.js`，改动见下 |
| `openhongguo.d.ts` | 最小类型声明（只覆盖用到的 `listEpisodes` / `resolvePlayback` / `resetDevice`） |
| `hongguo.wasm.gz` | 上游 `dist/openhongguo.wasm` 的 gzip（7.1MB → 1.9MB），加载时现场解开 |
| `wasm-exec.js` | 上游 `dist/wasm_exec.js`，提供 `globalThis.Go` |

`electron.vite.config.ts` 在 `closeBundle` 时把 `hongguo.wasm.gz` 复制到 `out/main/`，和 `tvbox.wasm` 一样。

## 对 openhongguo.js 的改动

1. 去掉 `createRequire(import.meta.url)`，main 打成 CJS 后 `__dirname` 指向 `out/main`；
2. 用 `gunzipSync(await readFile(join(__dirname, 'hongguo.wasm.gz')))` 读 wasm，不再找 `dist/openhongguo.wasm`；
3. `import './wasm-exec.js'` 提前加载 `globalThis.Go`，不依赖 `createRequire` 找 `dist/wasm_exec.js`；
4. 其他地方不改（签名、请求、重试、匿名设备档案的逻辑都保持上游原样）。

## 升级

拉上游 → 打 `bindings/node` 的补丁（若上游已合 PR #30 可直接用主干）→ 复制 `index.js` 后按上面 4 点改 → 重新 gzip wasm → 重新构建并跑 `tests/hongguo-experimental.test.ts` 和 `e2e/hongguo-experimental.live.spec.ts`。
