// Deterministic randomness for Discover: the heuristic shelves (daily seed)
// and the Discover feed (per-visit seed). Same seed -> same order, always.

// Mulberry32 -- tiny, fast, good-enough 32-bit PRNG. Returns () => [0, 1).
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fisher-Yates over a copy. `rand` is a mulberry32() stream or a seed number.
export function seededShuffle(arr, rand) {
  const r = typeof rand === "function" ? rand : mulberry32(rand);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
