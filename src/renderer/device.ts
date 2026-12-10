import { useEffect, useState } from 'react'
import type { AppPlatform } from '../shared/api'

export type FormFactor = 'desktop' | 'tablet' | 'phone'

export function isMobilePlatform(platform: AppPlatform | undefined): boolean {
  return platform === 'ios' || platform === 'ipados' || platform === 'android'
}

export function isAppleMobile(platform: AppPlatform | undefined): boolean {
  return platform === 'ios' || platform === 'ipados'
}

export function resolveFormFactor(platform: AppPlatform, width: number, height: number): FormFactor {
  if (!isMobilePlatform(platform)) return 'desktop'
  if (platform === 'ipados') return width < 600 ? 'phone' : 'tablet'
  const shortSide = Math.min(width, height)
  // Phones stay in phone layout even in landscape (e.g. 844x390 iPhone, 915x412 Android).
  if (shortSide < 600) return 'phone'
  return 'tablet'
}

export function useDeviceLayout(platform: AppPlatform): FormFactor {
  const [formFactor, setFormFactor] = useState<FormFactor>(() => {
    if (typeof window === 'undefined') return isMobilePlatform(platform) ? 'phone' : 'desktop'
    return resolveFormFactor(platform, window.innerWidth, window.innerHeight)
  })

  useEffect(() => {
    const update = () => {
      const next = resolveFormFactor(platform, window.innerWidth, window.innerHeight)
      setFormFactor(prev => (prev === next ? prev : next))
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [platform])

  return formFactor
}
