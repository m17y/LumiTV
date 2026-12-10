import { createRequire } from 'node:module'
import { join } from 'node:path'

// Electron 45 extracts its binary lazily on the first require('electron').
// Trigger extraction once in the main Playwright process before parallel workers
// start so concurrent launches never race on node_modules/electron/dist.
export default function globalSetup(): void {
  const require = createRequire(join(process.cwd(), 'package.json'))
  const binary = require('electron') as string
  if (!binary) throw new Error('Failed to resolve Electron binary path')
}
