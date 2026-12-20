/**
 * A signal as a native screen hands it to the module that works on it.
 *
 * Screens declare their state in their own `<script client>`, where stx can
 * see it and wire the template to it, and pass the signals to the modules
 * that hold the logic (see native-group-order.ts). These are the two shapes
 * those modules ask for: one they only read, and one they also write.
 */
export type NativeReadable<T> = () => T

export interface NativeWritable<T> {
  (): T
  set: (value: T) => void
}

/**
 * The text a native TextInput holds after an edit, from its `@input` event:
 * the event's target is the input, whose `value` the host has just updated.
 * A component that does not own a field's signal says what was typed with
 * this, and the screen that owns it sets it.
 */
export function nativeInputText(event: unknown): string {
  const target = (event as { target?: { value?: unknown } } | null)?.target
  return String(target?.value ?? '')
}
