import { say } from '../../functions/i18n'

/*
 * A control's accessible name, with the dish in it, in the reader's word
 * order: "Add Pizza" reads "Pizza hinzufügen" in German, so the name goes
 * into the translation rather than being glued onto an English verb.
 */
export function addNamed(name: string): string {
  return say('cart.add_named', 'Add {name}').replace('{name}', () => name)
}
export function addOneNamed(name: string): string {
  return say('cart.add_one_named', 'One more {name}').replace('{name}', () => name)
}
export function removeNamed(name: string): string {
  return say('cart.remove_named', 'Remove {name}').replace('{name}', () => name)
}
export function removeOneNamed(name: string): string {
  return say('cart.remove_one_named', 'One fewer {name}').replace('{name}', () => name)
}
