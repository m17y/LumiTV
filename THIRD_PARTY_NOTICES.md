# Third-party notices

The desktop client's optional Hongguo experimental playback bundles the Node binding of openhongguo (https://github.com/beilunyang/openhongguo), Apache License 2.0, and the Go wasm runtime license. Their notices are in src/main/hongguo/LICENSE-openhongguo.txt and GO_LICENSE.txt. This optional feature is disabled by default.

The desktop and mobile clients include JavaScript dependency notices under resources/licenses. The dependency-licenses.json file records their versions and licenses. Inter and Noto Sans SC fonts use the SIL Open Font License. The desktop and mobile Lucide artwork license is in resources/LICENSE-lucide.txt.

The Android mobile and Android TV clients bundle native dependency notices in android-native.txt and tv-native.txt, respectively.

The TVBox compatibility interfaces reference FongMi/TV, `fongmi` branch commit `cdc311120b03c310f8b475ae89108b6e178a052d`, under the Apache License 2.0. The TV JavaScript runtime bundles QuickJS and quickjs-emscripten 0.32.0 (MIT), CryptoJS 4.2.0 (MIT), and the shared DOM compatibility dependencies. Their complete notices are included in `tvbox-js/legal/runtime-licenses.txt` and the application About screen.

The shared pinyin initials dictionary is generated from pinyin-pro 3.29.5, Copyright (c) 2022-present zh-lx, MIT License. The license file is named LICENSE-pinyin-pro.txt. The title vocabulary contains public catalogue names used only to resolve search queries. Displayed metadata is retrieved from its upstream provider.

Playback source configuration and reviewed filtering ideas reference SeeWorld (见界), Copyright (c) 2026 7788dev and SeeWorld contributors, MIT License:

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

The desktop and mobile danmu implementations incorporate code from `huangxd-/danmu_api` (https://github.com/huangxd-/danmu_api) under the GNU Affero General Public License v3.0 (AGPL-3.0). PandaTv extracts and modifies the matching, platform source adapters, segment parsers and comment filtering under `src/main/danmu/`. These modifications were first published in the project source on December 2, 2026. The mobile build uses the same service with the mobile transport and codec in `src/mobile/`. The full AGPL-3.0 text is in resources/licenses/AGPL-3.0.txt.

The corresponding PandaTv source and build instructions for a distributed binary are in the source archive attached to the same tagged release at https://github.com/7788dev/PandaTv/releases. The tag identifies the release source. For a package reused from an earlier release, use the source archive from the release that first published that package version.
