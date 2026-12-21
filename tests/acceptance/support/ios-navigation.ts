import type { SimulatorStep } from '@stacksjs/mobile/testing'

export function openIosDestination(label: string, fromHome: boolean): SimulatorStep[] {
  if (fromHome) {
    return [
      { command: 'tapid', text: 'craft-search-dock-leading' },
      { command: 'tapexact', text: label },
    ]
  }
  return [{ command: 'tab', text: label }]
}
