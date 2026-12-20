/**
 * A tiny linear congruential generator rather than Math.random, so two people
 * running the seeder see the same demo and a screenshot keeps matching the
 * database. The returned function yields an integer in `[0, bound)`.
 */
export function seededRandom(seed: number): (bound: number) => number {
  let state = seed
  return (bound: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state % bound
  }
}
