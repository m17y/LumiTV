import { expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const moduleUrl = pathToFileURL(resolve('src/main/console-pipes.ts')).href

it.each(['stdout', 'stderr'] as const)('keeps running when the %s log reader closes', async name => {
  const script = `
    import { Console } from 'node:console'
    await import(${JSON.stringify(moduleUrl)})
    const output = new Console({ stdout: process.stdout, stderr: process.stderr, ignoreErrors: false })
    const log = () => output.${name === 'stdout' ? 'info' : 'error'}('source unavailable')
    process.${name}.on('error', error => {
      setImmediate(() => { log(); process.send({ code: error.code, alive: true }) })
    })
    process.on('message', log)
    process.send('ready')
  `
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  })
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No response after closing the log reader')), 5000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Log writer exited with ${code}`)) })
      child.on('message', message => {
        if (message === 'ready') {
          child[name]!.destroy()
          child.send('write')
        } else {
          clearTimeout(timer)
          resolve(message)
        }
      })
    })
    expect(result).toEqual({ code: 'EPIPE', alive: true })
  } finally { child.kill() }
})

it('preserves failures unrelated to a closed console pipe', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    await import(${JSON.stringify(moduleUrl)})
    process.stdout.emit('error', Object.assign(new Error('Unexpected console failure'), { code: 'EACCES' }))
  `], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Unexpected console failure')
  expect(result.stderr).toContain('EACCES')
})
