function handleConsolePipeError(error: NodeJS.ErrnoException): void {
  // A detached launcher can close its log reader while the app is still running.
  if (error.code !== 'EPIPE') throw error
}

process.stdout.on('error', handleConsolePipeError)
process.stderr.on('error', handleConsolePipeError)
