import { describe, expect, test } from 'bun:test'
import { clampPopoverOffset } from '../../resources/functions/location-picker'
import { templatePage } from '../support/template-page'

const { answers, render, settle } = await templatePage()

describe('LocationPicker viewport clamping', () => {
  test('shifts the dialog left when an inline label pushes the trigger off-center on a 320px viewport', () => {
    const anchor = { left: 85.58, right: 255.58 }
    const panelWidth = 296
    const shift = clampPopoverOffset(anchor, panelWidth, 320)
    const renderedLeft = anchor.left + shift
    const renderedRight = renderedLeft + panelWidth
    expect(shift).toBeLessThan(0)
    expect(renderedLeft).toBeGreaterThanOrEqual(0)
    expect(renderedRight).toBeLessThanOrEqual(320)
  })

  test('keeps desktop popovers left-aligned under the trigger when room allows', () => {
    expect(clampPopoverOffset({ left: 100, right: 260 }, 320, 1280)).toBe(0)
  })

  test('shifts right-edge desktop popovers inward so they never clip off the viewport', () => {
    const anchor = { left: 1080, right: 1240 }
    const shift = clampPopoverOffset(anchor, 320, 1280)
    expect(anchor.left + shift + 320).toBeLessThanOrEqual(1280)
    expect(anchor.left + shift).toBeGreaterThanOrEqual(0)
  })

  test('handles narrow viewports where the panel matches the full viewport width', () => {
    const anchor = { left: 60, right: 200 }
    const shift = clampPopoverOffset(anchor, 280, 280)
    expect(anchor.left + shift).toBe(0)
    expect(anchor.left + shift + 280).toBe(280)
  })

  test('applies computed horizontal offset on open inside LocationPicker.stx', async () => {
    answers(() => Response.json({ data: [] }))
    await render('<main><LocationPicker currentCity="Los Angeles" currentCountry="US" targetPath="/" /></main>')
    await settle()

    const root = document.querySelector<HTMLElement>('[data-testid="global-location-picker"]')!
    const trigger = root.querySelector<HTMLButtonElement>('button')!

    const originalClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
    let proto = Object.getPrototypeOf(root)
    while (proto && !Object.hasOwn(proto, 'getBoundingClientRect'))
      proto = Object.getPrototypeOf(proto)
    const originalRect = proto ? Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect') : undefined

    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, get: () => 320 })
    if (proto) {
      Object.defineProperty(proto, 'getBoundingClientRect', {
        configurable: true,
        writable: true,
        value(this: HTMLElement) {
          if (this.getAttribute?.('data-testid') === 'global-location-picker')
            return { left: 85.58, right: 255.58, top: 80, bottom: 124, width: 170, height: 44, x: 85.58, y: 80, toJSON: () => ({}) } as DOMRect
          if (this.getAttribute?.('role') === 'dialog')
            return { left: 85.58, right: 381.58, top: 132, bottom: 400, width: 296, height: 268, x: 85.58, y: 132, toJSON: () => ({}) } as DOMRect
          return originalRect?.value ? originalRect.value.call(this) : ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
        },
      })
    }

    try {
      trigger.click()
      await settle(40)
      const dialog = root.querySelector<HTMLElement>('[role="dialog"]')!
      expect(dialog).toBeTruthy()
      const leftPx = Number.parseFloat(dialog.style.left)
      expect(leftPx).toBeCloseTo(-73.58, 1)
      expect(85.58 + leftPx).toBeGreaterThanOrEqual(0)
      expect(85.58 + leftPx + 296).toBeLessThanOrEqual(320)
    }
    finally {
      if (originalClientWidth)
        Object.defineProperty(document.documentElement, 'clientWidth', originalClientWidth)
      else
        delete (document.documentElement as unknown as Record<string, unknown>).clientWidth
      if (proto && originalRect)
        Object.defineProperty(proto, 'getBoundingClientRect', originalRect)
    }
  })
})
