export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal)
}
