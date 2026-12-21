import type { NativeNode } from '@stacksjs/stx/native/testing'
import { expect } from 'bun:test'

export function expectReadableAction(nodes: NativeNode[], button: NativeNode, label: string) {
  const text = button.children.find(child => typeof child !== 'string' && child.type === 'Text')
  if (!text || typeof text === 'string')
    throw new Error(`Missing rendered label for ${label}`)
  return expectReadableText(nodes, text, label)
}

export function expectReadableText(nodes: NativeNode[], text: NativeNode, label: string) {
  type Color = { rgb: number[], opacity: number }
  function parseColor(hex: string): Color {
    const pairs = /^#([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})?$/i.exec(hex)
    if (!pairs)
      throw new Error(`Unexpected native color ${hex}`)
    return {
      rgb: pairs.slice(1, 4).map(pair => Number.parseInt(pair!, 16) / 255),
      opacity: Number.parseInt(pairs[4] ?? 'ff', 16) / 255,
    }
  }
  function composite(color: Color, underneath: Color): Color {
    return { rgb: color.rgb.map((channel, index) => channel * color.opacity + underneath.rgb[index]! * (1 - color.opacity)), opacity: 1 }
  }
  function paintedBackground(node: NativeNode, parents: Map<string, NativeNode>): Color {
    const paint = node.style.backgroundColor
    const color = paint && paint !== 'transparent' ? parseColor(paint) : null
    if (color?.opacity === 1)
      return color
    const parent = parents.get(node.id)
    if (!parent)
      throw new Error('The native action needs a rendered backdrop')
    const underneath = paintedBackground(parent, parents)
    return color ? composite(color, underneath) : underneath
  }
  function luminance({ rgb }: Color): number {
    const linear = rgb.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
  }

  const parents = new Map<string, NativeNode>()
  for (const parent of nodes) {
    for (const child of parent.children) {
      if (typeof child !== 'string')
        parents.set(child.id, parent)
    }
  }
  const backdrop = paintedBackground(text, parents)
  const background = luminance(backdrop)
  const foreground = luminance(composite(parseColor(text.style.color), backdrop))
  expect(text.children).toContain(label)
  expect((Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05)).toBeGreaterThanOrEqual(4.5)
  return background
}
