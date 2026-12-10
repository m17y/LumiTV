export interface ClientVersion {
  version: string
  versionCode?: number
  buildNumber?: number
}

export interface VersionsConfig {
  desktop: { version: string }
  android: { version: string; versionCode: number }
  tv: { version: string; versionCode: number }
  ios: { version: string; buildNumber: number }
}

export function readVersions(directory?: string): VersionsConfig
export function syncVersions(directory?: string): VersionsConfig
export function checkVersions(directory?: string): string[]
