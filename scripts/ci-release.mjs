import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkVersions, readVersions, syncVersions } from './versions.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const versionPattern = /^\d+\.\d+\.\d+$/;

export function metadata(directory, tag = '') {
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'));
  const tvGradle = readFileSync(join(directory, 'tv/app/build.gradle.kts'), 'utf8');
  const wrapper = readFileSync(join(directory, 'tv/gradle/wrapper/gradle-wrapper.properties'), 'utf8');
  const versions = readVersions(directory);
  const match = (pattern, text, label) => {
    const value = text.match(pattern)?.[1];
    if (!value) throw new Error(`Missing ${label}`);
    return value;
  };
  const cleanVersion = (raw, label) => {
    const value = String(raw || '').trim().replace(/^[~^=v]+/, '');
    if (!value) throw new Error(`Missing ${label}`);
    return value;
  };
  const values = {
    desktop_version: versions.desktop.version,
    electron_version: cleanVersion(pkg.devDependencies?.electron, 'electron version'),
    electron_builder_version: cleanVersion(pkg.devDependencies?.['electron-builder'], 'electron-builder version'),
    tv_version: versions.tv.version,
    tv_version_code: String(versions.tv.versionCode),
    android_version: versions.android.version,
    android_version_code: String(versions.android.versionCode),
    ios_version: versions.ios.version,
    ios_build_number: String(versions.ios.buildNumber),
    compile_sdk: match(/compileSdk\s*=\s*(\d+)/, tvGradle, 'compileSdk'),
    build_tools: match(/buildToolsVersion\s*=\s*"([\d.]+)"/, tvGradle, 'buildToolsVersion'),
    gradle_version: match(/gradle-([\d.]+)-bin\.zip/, wrapper, 'Gradle version'),
  };
  // API 37+ SDK package IDs include the minor version (verified with sdkmanager --list).
  values.sdk_platform = `android-${values.compile_sdk}${Number(values.compile_sdk) >= 37 ? '.0' : ''}`;
  if (![values.desktop_version, values.tv_version, values.android_version, values.ios_version].every(version => versionPattern.test(version))) {
    throw new Error('Expected stable x.y.z desktop, TV, Android and iOS versions');
  }
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) throw new Error('package.json and package-lock.json versions differ');
  if (tag && tag !== `v${pkg.version}`) throw new Error(`Release tag must be v${pkg.version}; received ${tag}`);
  return values;
}

// java.util.Properties reads ISO-8859-1 and treats backslashes as escapes.
export function propertyValue(value) {
  return String(value).split('').map(character => {
    if (character === '\n') return '\\n';
    if (character === '\r') return '\\r';
    if (character === '\t') return '\\t';
    if ('\\ :=#!'.includes(character)) return '\\' + character;
    const code = character.charCodeAt(0);
    return code > 126 || code < 32 ? '\\u' + code.toString(16).padStart(4, '0') : character;
  }).join('');
}

export function prepareSigning(directory, environment, target = 'tv') {
  const subdir = target === 'android' ? 'android' : 'tv';
  const androidKeys = ['ANDROID_KEYSTORE_BASE64', 'ANDROID_STORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'];
  const tvKeys = ['TV_KEYSTORE_BASE64', 'TV_STORE_PASSWORD', 'TV_KEY_ALIAS', 'TV_KEY_PASSWORD'];
  const useAndroidSecrets = subdir === 'android' && androidKeys.every(key => Boolean(environment[key]));
  const keys = useAndroidSecrets ? androidKeys : tvKeys;
  if (keys.some(key => !environment[key])) {
    throw new Error(
      subdir === 'android'
        ? 'Android signing requires all four ANDROID_* or TV_* signing secrets'
        : 'All four TV signing secrets are required for a release',
    );
  }
  const [b64Key, storePassKey, aliasKey, keyPassKey] = keys;
  const properties = join(directory, `${subdir}/keystore.properties`);
  const keyFile = join(directory, `${subdir}/.keystore/ci-release.jks`);
  if (existsSync(properties) || existsSync(keyFile)) throw new Error('Refusing to overwrite existing signing files');
  const encoded = environment[b64Key].replace(/\s/g, '');
  const key = Buffer.from(encoded, 'base64');
  if (!key.length || key.toString('base64') !== encoded) throw new Error(`${b64Key} is invalid`);
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, key, { mode: 0o600, flag: 'wx' });
  const entries = {
    storeFile: '.keystore/ci-release.jks',
    storePassword: environment[storePassKey],
    keyAlias: environment[aliasKey],
    keyPassword: environment[keyPassKey],
  };
  writeFileSync(properties, Object.entries(entries).map(([key, value]) => `${key}=${propertyValue(value)}\n`).join(''), { mode: 0o600, flag: 'wx' });
}

export function cleanSigning(directory, target = 'tv') {
  const subdir = target === 'android' ? 'android' : 'tv';
  const properties = join(directory, `${subdir}/keystore.properties`);
  // Never delete an existing developer key or configuration, even after a failed prepare.
  if (existsSync(properties) && readFileSync(properties, 'utf8').startsWith('storeFile=.keystore/ci-release.jks\n')) {
    rmSync(properties);
    rmSync(join(directory, `${subdir}/.keystore/ci-release.jks`), { force: true });
  }
}

export function packageNames(values, signed = true) {
  return [
    `LumiTV-${values.desktop_version}-Setup.exe`,
    `LumiTV-${values.desktop_version}-linux-x86_64.AppImage`,
    `LumiTV-${values.desktop_version}-linux-amd64.deb`,
    `LumiTV-${values.desktop_version}-mac-arm64.dmg`,
    `LumiTV-${values.desktop_version}-mac-x64.dmg`,
    `LumiTV-TV-${values.tv_version}${signed ? '' : '-unsigned'}.apk`,
    `LumiTV-Android-${values.android_version}${signed ? '' : '-unsigned'}.apk`,
    `LumiTV-iOS-${values.ios_version}-unsigned.ipa`,
  ];
}

export function checksums(directory, values) {
  const expected = packageNames(values);
  const actual = readdirSync(directory).filter(name => name !== 'SHA256SUMS.txt').sort();
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) {
    throw new Error('A release must contain exactly the Windows, Linux, macOS, signed TV APK, signed Android APK and unsigned iOS IPA packages');
  }
  const lines = expected.map(name => {
    const data = readFileSync(join(directory, name));
    if (!data.length) throw new Error(`Empty release artifact: ${name}`);
    return `${createHash('sha256').update(data).digest('hex')}  ${name}\n`;
  }).join('');
  writeFileSync(join(directory, 'SHA256SUMS.txt'), lines);
  return lines;
}

// 更新检查的备用清单：GitHub 的匿名 REST 接口按 IP 每小时只给 60 次，超了就是 403。
// 这份 latest.json 作为 release 资产挂在 /releases/latest/download/latest.json 上，不占 API 额度。
export function releaseManifest(directory, values, tag, repository = 'm17y/LumiTV') {
  const assets = packageNames(values).map(name => {
    const data = readFileSync(join(directory, name));
    return {
      name,
      state: 'uploaded',
      size: data.length,
      digest: `sha256:${createHash('sha256').update(data).digest('hex')}`,
      browser_download_url: `https://github.com/${repository}/releases/download/${tag}/${name}`,
    };
  });
  const manifest = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/${repository}/releases/tag/${tag}`,
    assets,
  };
  writeFileSync(join(directory, 'latest.json'), `${JSON.stringify(manifest)}\n`);
  return manifest;
}

function main(command) {
  if (command === 'prepare') syncVersions(root);
  const values = metadata(root, process.env.LUMI_RELEASE_TAG || '');
  const output = join(root, '.tmp/ci-dist');
  switch (command) {
    case 'check-metadata': {
      const issues = checkVersions(root);
      if (issues.length) throw new Error(issues.join('\n'));
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
      console.log(JSON.stringify(values));
      break;
    }
    case 'prepare': {
      if (!process.env.GITHUB_ACTIONS) throw new Error('Registry preparation is limited to GitHub Actions');
      // Keep local mirrors intact; hosted runners use upstream registries with the same lockfile integrity hashes.
      const lockFile = join(root, 'package-lock.json');
      const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
      for (const item of Object.values(lock.packages)) {
        if (item.resolved?.startsWith('https://registry.npmmirror.com/')) item.resolved = item.resolved.replace('https://registry.npmmirror.com/', 'https://registry.npmjs.org/');
      }
      writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n');
      writeFileSync(join(root, '.npmrc'), 'registry=https://registry.npmjs.org/\n');
      for (const gradleSettings of ['tv/settings.gradle.kts', 'android/settings.gradle.kts']) {
        const settingsPath = join(root, gradleSettings);
        if (existsSync(settingsPath)) {
          writeFileSync(settingsPath, readFileSync(settingsPath, 'utf8').replace(/^.*maven\.aliyun\.com.*\r?\n/gm, ''));
        }
      }
      mkdirSync(join(root, '.tmp'), { recursive: true });
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
      console.log(JSON.stringify(values));
      break;
    }
    case 'prepare-signing':
      prepareSigning(root, process.env, 'tv');
      console.log('TV release signing files restored (credentials omitted)');
      break;
    case 'clean-signing':
      cleanSigning(root, 'tv');
      break;
    case 'prepare-signing-android':
      prepareSigning(root, process.env, 'android');
      console.log('Android mobile release signing files restored (credentials omitted)');
      break;
    case 'clean-signing-android':
      cleanSigning(root, 'android');
      break;
    case 'collect-windows': {
      const name = `LumiTV-${values.desktop_version}-Setup.exe`;
      mkdirSync(output, { recursive: true });
      copyFileSync(join(root, 'release', name), join(output, name));
      console.log(`Collected ${name}`);
      break;
    }
    case 'collect-linux': {
      mkdirSync(output, { recursive: true });
      const appImageCandidates = [
        `LumiTV-${values.desktop_version}-linux-x86_64.AppImage`,
        `LumiTV-${values.desktop_version}-linux-x64.AppImage`,
      ];
      const debCandidates = [
        `LumiTV-${values.desktop_version}-linux-amd64.deb`,
        `LumiTV-${values.desktop_version}-linux-x64.deb`,
      ];
      const appImageSrc = appImageCandidates.find(c => existsSync(join(root, 'release', c)));
      if (!appImageSrc) throw new Error(`Missing Linux AppImage package in release/ (${appImageCandidates.join(', ')})`);
      const appImageTarget = `LumiTV-${values.desktop_version}-linux-x86_64.AppImage`;
      copyFileSync(join(root, 'release', appImageSrc), join(output, appImageTarget));
      const debSrc = debCandidates.find(c => existsSync(join(root, 'release', c)));
      if (!debSrc) throw new Error(`Missing Linux deb package in release/ (${debCandidates.join(', ')})`);
      const debTarget = `LumiTV-${values.desktop_version}-linux-amd64.deb`;
      copyFileSync(join(root, 'release', debSrc), join(output, debTarget));
      console.log(`Collected ${appImageTarget}, ${debTarget}`);
      break;
    }
    case 'collect-macos': {
      mkdirSync(output, { recursive: true });
      const archFilter = process.env.LUMI_MAC_ARCH;
      const targets = archFilter
        ? [`LumiTV-${values.desktop_version}-mac-${archFilter}.dmg`]
        : [
            `LumiTV-${values.desktop_version}-mac-arm64.dmg`,
            `LumiTV-${values.desktop_version}-mac-x64.dmg`,
          ];
      for (const name of targets) {
        copyFileSync(join(root, 'release', name), join(output, name));
        console.log(`Collected ${name}`);
      }
      break;
    }
    case 'collect-tv': {
      const signed = process.env.LUMI_SIGNED_TV === 'true';
      const name = `LumiTV-TV-${values.tv_version}${signed ? '' : '-unsigned'}.apk`;
      const source = join(root, 'tv/app/build/outputs/apk/release', signed ? 'app-release.apk' : 'app-release-unsigned.apk');
      mkdirSync(output, { recursive: true });
      copyFileSync(source, join(output, name));
      console.log(`Collected ${name}`);
      break;
    }
    case 'collect-android': {
      const signed = process.env.LUMI_SIGNED_ANDROID === 'true';
      const name = `LumiTV-Android-${values.android_version}${signed ? '' : '-unsigned'}.apk`;
      const source = join(root, 'android/app/build/outputs/apk/release', signed ? 'app-release.apk' : 'app-release-unsigned.apk');
      mkdirSync(output, { recursive: true });
      copyFileSync(source, join(output, name));
      console.log(`Collected ${name}`);
      break;
    }
    case 'checksums':
      console.log(checksums(output, values));
      break;
    case 'manifest':
      releaseManifest(output, values, process.env.LUMI_RELEASE_TAG || `v${values.desktop_version}`, process.env.GITHUB_REPOSITORY || 'm17y/LumiTV');
      console.log('Wrote latest.json');
      break;
    default:
      throw new Error(`Unknown CI release command: ${command}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv[2]);
