import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useIsMobile } from './use-mobile'

describe('useIsMobile', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubViewport(initial: number) {
    const listeners = new Set<() => void>()
    let width = initial
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return width <= Number(/max-width: (\d+)px/.exec(query)?.[1])
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }))
    vi.stubGlobal('innerWidth', initial)
    return {
      listeners,
      resize(next: number) {
        width = next
        vi.stubGlobal('innerWidth', next)
        listeners.forEach(listener => listener())
      },
    }
  }

  it('is true below 768 pixels and false from 768 pixels', () => {
    stubViewport(767)
    expect(renderHook(() => useIsMobile()).result.current).toBe(true)
    stubViewport(768)
    expect(renderHook(() => useIsMobile()).result.current).toBe(false)
  })

  it('follows the viewport and stops listening on unmount', () => {
    const viewport = stubViewport(1024)
    const { result, unmount } = renderHook(() => useIsMobile())
    expect(result.current).toBe(false)
    act(() => viewport.resize(500))
    expect(result.current).toBe(true)
    unmount()
    expect(viewport.listeners.size).toBe(0)
  })
})
