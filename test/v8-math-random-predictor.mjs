// State recovery for the Math.random sequence produced by V8 12.4
// (Node 22.24.0): xorshift128+ cached 64 at a time and consumed in reverse.
// Each output exposes the top 52 bits of state1 before that step.
// See deps/v8/src/numbers/math-random.cc RefillCache and
// deps/v8/src/base/utils/random-number-generator.h XorShift128 / ToDouble.

const MASK = (1n << 64n) - 1n;
const CACHE_SIZE = 64;

function mix(x, y) {
  let t = x & MASK;
  t = (t ^ (t << 23n)) & MASK;
  t = (t ^ (t >> 17n)) & MASK;
  t = (t ^ y) & MASK;
  t = (t ^ (y >> 26n)) & MASK;
  return t;
}

function bit(n, i) {
  return Number((n >> BigInt(i)) & 1n);
}

function invertXorShr(u, shift) {
  let v = 0n;
  for (let i = 63; i >= 0; i--) {
    const higher = i + shift < 64 ? bit(v, i + shift) : 0;
    if (bit(u, i) ^ higher) v |= 1n << BigInt(i);
  }
  return v;
}

function invertXorShl(u, shift) {
  let x = 0n;
  for (let i = 0; i < 64; i++) {
    const lower = i >= shift ? bit(x, i - shift) : 0;
    if (bit(u, i) ^ lower) x |= 1n << BigInt(i);
  }
  return x;
}

function solvePreviousState(y, result) {
  const undone = (result ^ y ^ (y >> 26n)) & MASK;
  return invertXorShl(invertXorShr(undone, 17), 23) & MASK;
}

const lowBitColumns = [];
for (let i = 0; i < 12; i++) lowBitColumns.push(mix(1n << BigInt(i), 0n) >> 12n);

function solveLowBitsOfOlderState(olderMantissa, newerMantissa, outputMantissa) {
  const produced = mix(olderMantissa << 12n, newerMantissa << 12n) >> 12n;
  const rhs = produced ^ outputMantissa;
  const equations = [];
  for (let row = 0; row < 52; row++) {
    let mask = 0;
    for (let column = 0; column < 12; column++) {
      if ((lowBitColumns[column] >> BigInt(row)) & 1n) mask |= 1 << column;
    }
    equations.push({ mask, bit: Number((rhs >> BigInt(row)) & 1n) });
  }

  const pivotOf = Array(12).fill(-1);
  let rank = 0;
  for (let column = 0; column < 12; column++) {
    let pivot = -1;
    for (let row = rank; row < 52; row++) {
      if (equations[row].mask & (1 << column)) {
        pivot = row;
        break;
      }
    }
    if (pivot < 0) continue;
    const swapped = equations[rank];
    equations[rank] = equations[pivot];
    equations[pivot] = swapped;
    for (let row = 0; row < 52; row++) {
      if (row !== rank && (equations[row].mask & (1 << column))) {
        equations[row].mask ^= equations[rank].mask;
        equations[row].bit ^= equations[rank].bit;
      }
    }
    pivotOf[column] = rank;
    rank += 1;
  }

  for (let row = rank; row < 52; row++) {
    if (equations[row].bit) return null;
  }
  if (rank < 12) return null;

  let low = 0;
  for (let column = 0; column < 12; column++) {
    if (equations[pivotOf[column]].bit) low |= 1 << column;
  }
  return low;
}

function withLowBits(mantissa, low) {
  return (mantissa << 12n) | BigInt(low);
}

function mantissaFromDouble(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleBE(value + 1);
  return buffer.readBigUInt64BE(0) & ((1n << 52n) - 1n);
}

function doubleFromMantissa(mantissa) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE((mantissa & ((1n << 52n) - 1n)) | 0x3FF0000000000000n);
  return buffer.readDoubleBE(0) - 1;
}

export function mantissaFromBase36Fraction(fraction) {
  if (!fraction || /[^0-9a-z]/.test(fraction)) return null;
  let accumulator = 0n;
  for (const character of fraction) accumulator = accumulator * 36n + BigInt(parseInt(character, 36));
  const denominator = 36n ** BigInt(fraction.length);
  const scale = 1n << 52n;
  const nearest = (accumulator * scale + denominator / 2n) / denominator;
  const target = `0.${fraction}`;
  for (let delta = -4n; delta <= 4n; delta++) {
    const candidate = nearest + delta;
    if (candidate < 0n || candidate >= scale) continue;
    if (doubleFromMantissa(candidate).toString(36) === target) return candidate;
  }
  return null;
}

function pinFour(mantissas, index) {
  const lowOlder = solveLowBitsOfOlderState(mantissas[index + 2], mantissas[index + 1], mantissas[index]);
  if (lowOlder === null) return null;
  const older = withLowBits(mantissas[index + 2], lowOlder);
  const matches = [];
  for (let lowNewer = 0; lowNewer < 4096; lowNewer++) {
    const newer = withLowBits(mantissas[index + 1], lowNewer);
    const newest = mix(older, newer);
    if ((newest >> 12n) !== mantissas[index]) continue;
    const previous = solvePreviousState(older, newer);
    if ((previous >> 12n) !== mantissas[index + 3]) continue;
    matches.push({ newest, newer, older, previous });
  }
  if (matches.length !== 1) return null;
  return matches[0];
}

function extendBackward(mantissas, index, pinned) {
  const states = new Array(mantissas.length);
  states[index] = pinned.newest;
  states[index + 1] = pinned.newer;
  states[index + 2] = pinned.older;
  states[index + 3] = pinned.previous;
  let newer = pinned.older;
  let older = pinned.previous;
  let end = index + 3;
  for (let cursor = index + 4; cursor < mantissas.length; cursor++) {
    const next = solvePreviousState(older, newer);
    if ((next >> 12n) !== mantissas[cursor]) break;
    states[cursor] = next;
    newer = older;
    older = next;
    end = cursor;
  }
  return { start: index, end, states };
}

function nextCacheMantissas(lastConsumed, previousConsumed) {
  const generated = [lastConsumed, previousConsumed];
  for (let step = 2; step < CACHE_SIZE; step++) {
    generated.push(mix(generated[step - 2], generated[step - 1]));
  }
  let state0 = generated[CACHE_SIZE - 1];
  let state1 = mix(generated[CACHE_SIZE - 2], generated[CACHE_SIZE - 1]);
  const batch = [];
  for (let step = 0; step < CACHE_SIZE; step++) {
    batch.push(state1);
    const nextState1 = mix(state0, state1);
    state0 = state1;
    state1 = nextState1;
  }
  const consumed = [];
  for (let step = CACHE_SIZE - 1; step >= 0; step--) consumed.push(batch[step] >> 12n);
  return { consumed, state0, state1 };
}

function mantissasAfterState(state0, state1, count) {
  const consumed = [];
  let s0 = state0;
  let s1 = state1;
  while (consumed.length < count) {
    const batch = [];
    for (let step = 0; step < CACHE_SIZE; step++) {
      batch.push(s1);
      const nextState1 = mix(s0, s1);
      s0 = s1;
      s1 = nextState1;
    }
    for (let step = CACHE_SIZE - 1; step >= 0 && consumed.length < count; step--) {
      consumed.push(batch[step] >> 12n);
    }
  }
  return consumed;
}

function forecastAfterChain(observedMantissas, chain, count) {
  const refilled = nextCacheMantissas(chain.states[chain.end], chain.states[chain.end - 1]);
  const alreadySeen = observedMantissas.length - chain.end - 1;
  const needed = alreadySeen + count;
  const afterBoundary = refilled.consumed.concat(
    mantissasAfterState(refilled.state0, refilled.state1, Math.max(0, needed - refilled.consumed.length)),
  );
  for (let offset = 0; offset < alreadySeen; offset++) {
    if (afterBoundary[offset] !== observedMantissas[chain.end + 1 + offset]) return null;
  }
  return afterBoundary.slice(alreadySeen, alreadySeen + count);
}

export function predictFollowingMantissas(observedMantissas, count) {
  const chains = [];
  for (let index = 0; index + 4 < observedMantissas.length; index++) {
    const pinned = pinFour(observedMantissas, index);
    if (!pinned) continue;
    const extended = extendBackward(observedMantissas, index, pinned);
    if (extended.end >= observedMantissas.length - 1) continue;
    if (extended.end - extended.start + 1 < 4) continue;
    chains.push(extended);
  }
  chains.sort((left, right) => right.end - left.end);
  for (const chain of chains) {
    const forecast = forecastAfterChain(observedMantissas, chain, count);
    if (forecast) return forecast;
  }
  return null;
}

export function suffixFromMantissa(mantissa) {
  return doubleFromMantissa(mantissa).toString(36).substring(2, 15);
}

export { mantissaFromDouble };
