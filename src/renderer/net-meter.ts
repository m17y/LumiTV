import { useEffect, useRef, useState } from 'react'
import { NET_SAMPLE_BYTES, type NetSample } from '../shared/netmeter'

/** hls.js 报上来的真实分片统计：免费、精确，有它就不用再花流量去探。 */
export interface HlsNetSample {
  /** 取样时刻（performance.now()） */
  at: number
  rttMs: number
  bytesPerSecond?: number
}

/** 超过这么久没有新分片，就认为 hls.js 这一路没有新读数了 */
export const HLS_SAMPLE_FRESH_MS = 12_000
/** 多久量一次 */
export const NET_METER_TICK_MS = 4_000

export interface NetMeterReading {
  /** 字节/秒 */
  speed?: number
  /** 这个速度只是下限（线路快到量不准了） */
  speedFloor?: boolean
  /** 毫秒 */
  latency?: number
}

export interface NetMeterOptions {
  enabled: boolean
  /** 正在播放：暂停时不量速度，免得白花流量去读一个没人看的数 */
  playing?: boolean
  /** 量哪条线路：播放器当前这一集的地址 */
  url?: string
  /** hls.js 最近一次分片统计（Apple 手机上走原生播放，没有这一路） */
  sample?: { current?: HlsNetSample }
}

/** 老读数不要一下子跳没，也不要让一次抖动定住整屏数字。 */
const blend = (previous: number | undefined, next: number, weight: number) =>
  previous === undefined ? next : previous * (1 - weight) + next * weight

/**
 * 播放器右下角读数的取数逻辑。
 * 延迟每次都用一次只取 1 字节的请求量——那才是这条线路此刻的往返时间；
 * 速度优先用 hls.js 已经下过的分片统计（不额外花流量），没有这一路才去探 32 KB。
 */
export function useNetMeter({ enabled, playing = true, url, sample }: NetMeterOptions): NetMeterReading {
  const [reading, setReading] = useState<NetMeterReading>({})
  const smoothed = useRef<NetMeterReading>({})

  useEffect(() => {
    if (!enabled) {
      smoothed.current = {}
      setReading({})
      return
    }
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined

    const apply = (next: NetMeterReading) => {
      const previous = smoothed.current
      const merged: NetMeterReading = {
        ...(next.speed === undefined ? previous.speed === undefined ? {} : { speed: previous.speed, speedFloor: previous.speedFloor } : { speed: blend(previous.speed, next.speed, 0.6), speedFloor: next.speedFloor }),
        ...(next.latency === undefined ? previous.latency === undefined ? {} : { latency: previous.latency } : { latency: blend(previous.latency, next.latency, 0.5) }),
      }
      smoothed.current = merged
      setReading(merged)
    }

    let misses = 0

    const measure = async () => {
      const probe = window.lumi?.netmeter
      if (!probe || !url) return
      const fresh = sample?.current !== undefined && performance.now() - sample.current.at < HLS_SAMPLE_FRESH_MS
      // 延迟：1 字节就够，问的是往返时间不是带宽。
      const latencySample = await probe.probe(url, { bytes: 1 }).catch(() => null)
      const latency = latencySample?.rttMs
      const live = sample?.current
      if (fresh && live) {
        misses = 0
        apply({ latency, speed: live.bytesPerSecond })
        return
      }
      // 暂停时量速度没有意义（也白花流量），只留着延迟。
      const speedSample: NetSample | null = playing
        // 没有 hls.js 的统计（Apple 手机走原生播放）才多花 32 KB 量一次速度。
        ? await probe.probe(url, { bytes: NET_SAMPLE_BYTES }).catch(() => null)
        : null
      if (latency === undefined && !speedSample) {
        // 连续量不到就别把旧数字挂在那儿当成现在：读数归零，显示「—」。
        if (++misses >= 3) {
          smoothed.current = {}
          setReading({})
        }
        return
      }
      misses = 0
      apply({ latency, speed: speedSample?.bytesPerSecond, speedFloor: speedSample?.speedFloor })
    }

    const tick = async () => {
      if (!active) return
      try {
        await measure()
      } finally {
        if (active) timer = setTimeout(() => void tick(), NET_METER_TICK_MS)
      }
    }

    void tick()
    return () => {
      active = false
      if (timer) clearTimeout(timer)
    }
  }, [enabled, playing, url, sample])

  return reading
}

/** 字节/秒 → 给人看的速度。用 MB/s 而不是 Mbps：这是下载速度，不是线路套餐。 */
export function netSpeedLabel(bytesPerSecond: number | undefined, floor = false): string | undefined {
  if (bytesPerSecond === undefined || !Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return undefined
  const prefix = floor ? '≥ ' : ''
  if (bytesPerSecond >= 1024 * 1024) return `${prefix}${(bytesPerSecond / 1024 / 1024).toFixed(bytesPerSecond >= 10 * 1024 * 1024 ? 0 : 1)} MB/s`
  if (bytesPerSecond >= 1024) return `${prefix}${Math.round(bytesPerSecond / 1024)} KB/s`
  return `${prefix}${Math.round(bytesPerSecond)} B/s`
}

/** 毫秒 → 给人看的延迟 */
export function latencyLabel(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined
  return `${Math.round(ms)} ms`
}
