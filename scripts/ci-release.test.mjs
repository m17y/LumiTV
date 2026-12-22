import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createPackage } from '@electron/asar';
import { metadata, propertyValue, prepareSigning, cleanSigning, packageNames, checksums, releaseManifest } from './ci-release.mjs';
import { changedTargets } from './changed-targets.mjs';

test('CI and release classification rebuild consumers of shared files', () => {
  const all = { desktop: true, tv: true, android: true, ios: true };
  const none = { desktop: false, tv: false, android: false, ios: false };
  assert.deepEqual(changedTargets(['src/contract/constants.ts']), all);
  assert.deepEqual(changedTargets(['src/main/adult.ts']), all);
  assert.deepEqual(changedTargets(['src/shared/playback-rules.ts']), all);
  assert.deepEqual(changedTargets(['src/shared/hls.ts']), all);
  assert.deepEqual(changedTargets(['src/shared/source-rules.ts']), all);
  assert.deepEqual(changedTargets(['src/shared/custom-route-address.ts']), all);
  assert.deepEqual(changedTargets(['scripts/local-source-rules.ts']), { ...none, desktop: true, tv: true });
  assert.deepEqual(changedTargets(['scripts/changed-targets.mjs']), all);
  assert.deepEqual(changedTargets(['LICENSE']), all);
  assert.deepEqual(changedTargets(['resources/third-party-sources.txt']), all);
  assert.deepEqual(changedTargets(['e2e/mobile.production.spec.ts']), { ...all, tv: false });
  assert.deepEqual(changedTargets(['android/app/build.gradle.kts']), { ...none, android: true });
  assert.deepEqual(changedTargets(['scripts/install-xcodegen.sh']), { ...none, ios: true });
  assert.deepEqual(changedTargets(['README.md']), none);
  assert.deepEqual(changedTargets([]), all);
  assert.deepEqual(changedTargets([], { allowEmpty: true }), none);
});

function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), 'lumi-release-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('the ASAR gate rejects test and script directories on the packaging host', async t => {
  const root = temporary(t);
  const tree = join(root, 'package');
  mkdirSync(join(tree, 'resources'), { recursive: true });
  writeFileSync(join(tree, 'resources/search-titles.tsv'), '# Lumi title index v1\n');
  writeFileSync(join(tree, 'resources/search-initials.json'), '{"version":1}');
  writeFileSync(join(tree, 'resources/play-sources.json'), readFileSync('resources/play-sources.json'))
  writeFileSync(join(tree, 'resources/live-sources.json'), readFileSync('resources/live-sources.json'));
  mkdirSync(join(tree, 'resources/licenses'));
  for (const path of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'resources/licenses/AGPL-3.0.txt', 'resources/third-party-sources.txt']) {
    writeFileSync(join(tree, path), readFileSync(path));
  }
  const inspect = async name => {
    const file = join(root, name + '.asar');
    await createPackage(tree, file);
    return spawnSync(process.execPath, ['scripts/asar-check.cjs', file], { encoding: 'utf8' });
  };
  assert.equal((await inspect('clean')).status, 0);
  for (const directory of ['tests', 'scripts']) {
    mkdirSync(join(tree, directory));
    writeFileSync(join(tree, directory, 'sample.txt'), 'sample');
  }
  const rejected = await inspect('extra');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /\/tests\/sample\.txt/);
  assert.match(rejected.stderr, /\/scripts\/sample\.txt/);
  writeFileSync(join(tree, 'resources/play-sources.json'), '{"sources":[]}');
  const bundled = await inspect('bundled-sources');
  assert.equal(bundled.status, 1);
  assert.match(bundled.stderr, /Missing or invalid bundled default source manifest/)
  // 直播源清单同样是首发的兜底：国内拉不到 GitHub 时只剩随包这一份。
  writeFileSync(join(tree, 'resources/play-sources.json'), readFileSync('resources/play-sources.json'))
  writeFileSync(join(tree, 'resources/live-sources.json'), '{"sources":[]}')
  const live = await inspect('bundled-live')
  assert.equal(live.status, 1)
  assert.match(live.stderr, /Missing or invalid bundled live source manifest/);
});

test('metadata matches independent desktop, TV, Android and iOS versions and the release tag', () => {
  const values = metadata(resolve('.'));
  assert.ok(values.tv_version_code);
  assert.ok(values.android_version_code);
  assert.ok(values.ios_build_number);
  assert.ok(values.gradle_version);
  assert.match(values.electron_version, /^\d+\.\d+\.\d+/);
  assert.match(values.electron_builder_version, /^\d+\.\d+\.\d+/);
  assert.match(values.android_version, /^\d+\.\d+\.\d+$/);
  assert.match(values.ios_version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(metadata(resolve('.'), `v${values.desktop_version}`), values);
  assert.throws(() => metadata(resolve('.'), 'v0.0.0'), /Release tag must be/);
  assert.throws(() => metadata(resolve('.'), 'v1.2.3; echo unsafe'), /Release tag must be/);
});

test('signing requires all secrets and rejects malformed base64 without creating files', t => {
  const directory = temporary(t);
  const environment = { TV_KEYSTORE_BASE64: 'bad!', TV_STORE_PASSWORD: 'store', TV_KEY_ALIAS: 'alias', TV_KEY_PASSWORD: 'key' };
  assert.throws(() => prepareSigning(directory, {}), /four TV signing secrets/);
  assert.throws(() => prepareSigning(directory, environment), /invalid/);
  assert.deepEqual(readdirSync(directory), []);
});

test('signing properties preserve special characters and are cleaned after use for both tv and android', t => {
  const directory = temporary(t);
  const environment = { TV_KEYSTORE_BASE64: Buffer.from('test key').toString('base64'), TV_STORE_PASSWORD: ' leading:=!#\\\n中文', TV_KEY_ALIAS: 'lumi', TV_KEY_PASSWORD: 'key' };
  prepareSigning(directory, environment, 'tv');
  assert.equal(readFileSync(join(directory, 'tv/.keystore/ci-release.jks'), 'utf8'), 'test key');
  assert.ok(readFileSync(join(directory, 'tv/keystore.properties'), 'utf8').includes(`storePassword=${propertyValue(environment.TV_STORE_PASSWORD)}\n`));
  assert.equal(propertyValue(' 中文\\\n'), '\\ \\u4e2d\\u6587\\\\\\n');
  cleanSigning(directory, 'tv');
  assert.equal(existsSync(join(directory, 'tv/keystore.properties')), false);
  assert.equal(existsSync(join(directory, 'tv/.keystore/ci-release.jks')), false);

  prepareSigning(directory, environment, 'android');
  assert.equal(readFileSync(join(directory, 'android/.keystore/ci-release.jks'), 'utf8'), 'test key');
  cleanSigning(directory, 'android');
  assert.equal(existsSync(join(directory, 'android/keystore.properties')), false);
  assert.equal(existsSync(join(directory, 'android/.keystore/ci-release.jks')), false);
});

test('preparing or cleaning CI signing never replaces a developer configuration', t => {
  const directory = temporary(t);
  mkdirSync(join(directory, 'tv'), { recursive: true });
  writeFileSync(join(directory, 'tv/keystore.properties'), 'storeFile=.keystore/release.jks\n');
  mkdirSync(join(directory, 'tv/.keystore'), { recursive: true });
  writeFileSync(join(directory, 'tv/.keystore/ci-release.jks'), 'existing key');
  const environment = { TV_KEYSTORE_BASE64: Buffer.from('new key').toString('base64'), TV_STORE_PASSWORD: 'store', TV_KEY_ALIAS: 'alias', TV_KEY_PASSWORD: 'key' };
  assert.throws(() => prepareSigning(directory, environment), /overwrite/);
  cleanSigning(directory);
  assert.equal(readFileSync(join(directory, 'tv/keystore.properties'), 'utf8'), 'storeFile=.keystore/release.jks\n');
  assert.equal(readFileSync(join(directory, 'tv/.keystore/ci-release.jks'), 'utf8'), 'existing key');
});

test('unsigned CI APKs cannot pass the release artifact gate', t => {
  const directory = temporary(t);
  const values = { desktop_version: '1.2.3', tv_version: '4.5.6', android_version: '1.2.3', ios_version: '7.8.9' };
  for (const name of packageNames(values, false)) writeFileSync(join(directory, name), 'test');
  assert.throws(() => checksums(directory, values), /signed TV APK/);
});

test('release requires all eight nonempty packages and hashes the exact bytes', t => {
  const directory = temporary(t);
  const values = { desktop_version: '1.2.3', tv_version: '4.5.6', android_version: '2.3.4', ios_version: '7.8.9' };
  const names = packageNames(values);
  const [windows, linuxAppImage, linuxDeb, macArm64, macX64, tv, android, ios] = names;
  assert.equal(android, 'LumiTV-Android-2.3.4.apk');
  assert.equal(ios, 'LumiTV-iOS-7.8.9-unsigned.ipa');
  assert.equal(linuxAppImage, 'LumiTV-1.2.3-linux-x86_64.AppImage');
  assert.equal(linuxDeb, 'LumiTV-1.2.3-linux-amd64.deb');
  assert.equal(macArm64, 'LumiTV-1.2.3-mac-arm64.dmg');
  assert.equal(macX64, 'LumiTV-1.2.3-mac-x64.dmg');
  for (const name of [windows, linuxAppImage, linuxDeb, macArm64, macX64, tv, android]) writeFileSync(join(directory, name), 'abc');
  assert.throws(() => checksums(directory, values), /unsigned iOS IPA/);
  const wrongIos = join(directory, 'LumiTV-iOS-7.8.8-unsigned.ipa');
  writeFileSync(wrongIos, 'hello');
  assert.throws(() => checksums(directory, values), /unsigned iOS IPA/);
  rmSync(wrongIos);
  writeFileSync(join(directory, ios), '');
  assert.throws(() => checksums(directory, values), { message: `Empty release artifact: ${ios}` });
  writeFileSync(join(directory, ios), 'hello');
  writeFileSync(join(directory, tv), '');
  assert.throws(() => checksums(directory, values), { message: `Empty release artifact: ${tv}` });
  writeFileSync(join(directory, tv), 'abc');
  const output = checksums(directory, values);
  assert.ok(output.includes(`ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  ${windows}\n`));
  assert.ok(output.includes(`ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  ${linuxAppImage}\n`));
  assert.ok(output.includes(`ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  ${macArm64}\n`));
  assert.ok(output.includes(`ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  ${android}\n`));
  assert.ok(output.includes(`2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  ${ios}\n`));
  assert.equal(readFileSync(join(directory, 'SHA256SUMS.txt'), 'utf8'), output);
  assert.equal(checksums(directory, values), output);
});

test('latest.json mirrors the release asset shape the update check reads', t => {
  const directory = temporary(t);
  const values = { desktop_version: '1.2.3', tv_version: '4.5.6', android_version: '2.3.4', ios_version: '7.8.9' };
  for (const name of packageNames(values)) writeFileSync(join(directory, name), name);
  const manifest = releaseManifest(directory, values, 'v1.2.3');
  const written = JSON.parse(readFileSync(join(directory, 'latest.json'), 'utf8'));
  assert.deepEqual(written, manifest);
  assert.equal(written.tag_name, 'v1.2.3');
  assert.equal(written.draft, false);
  assert.equal(written.prerelease, false);
  assert.equal(written.assets.length, 8);
  const android = written.assets.find(asset => asset.name === 'LumiTV-Android-2.3.4.apk');
  assert.equal(android.state, 'uploaded');
  assert.equal(android.size, 'LumiTV-Android-2.3.4.apk'.length);
  assert.match(android.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(android.browser_download_url, 'https://github.com/m17y/LumiTV/releases/download/v1.2.3/LumiTV-Android-2.3.4.apk');
});
