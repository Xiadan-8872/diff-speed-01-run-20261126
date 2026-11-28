// Fast drop-in for makefun-diff 1.0.0.
//
// Same answer, byte for byte: lines are cut after every "\n" (a "\r" is part
// of its line, a last line without "\n" is a line too); the common prefix is
// kept, then the common suffix of what is left; between them Myers's greedy
// search keeps, on each diagonal, the path reaching furthest into the old
// text, a deletion winning a tie against an insertion, never stepping past
// either text's end, and following every run of equal lines as far as it
// goes; the first path to reach both ends is the script. The patch header,
// hunk grouping (3 kept lines of context, runs at most 6 kept lines apart
// sharing a hunk), deletion-before-insertion ordering, and the "%" marker
// for a line that ends its text without a newline all match the reference.
//
// Speed comes from three changes of representation, not from a different
// answer:
//   1. Lines are interned once per case: every distinct line body gets one
//      small integer id, shared by both texts, so every comparison in the
//      search is one integer compare instead of a string compare. The id's
//      low bit records whether the line ends with "\n", so two lines are
//      equal exactly when their ids are equal.
//   2. The search runs on Int32Arrays. Only the furthest x reached on each
//      diagonal is kept, one row per edit count d, packed in a single flat
//      buffer (row d starts at d*(d+1)/2 and holds d+1 entries, one per
//      diagonal, indexed by j = (k+d)/2). The script is recovered by
//      walking those rows backwards and re-applying the same choice rule,
//      so no per-step path objects are ever allocated.
//   3. The patch is rendered by pushing op, line body and newline pieces
//      into one array and joining once, with no per-line concatenation.
//
// Nothing is kept between run() calls: every table and buffer is built
// fresh per case, so each case is answered alone.

const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines as integer ids, interned through the shared table. */
function tokenize(text, table, spellings) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const hasLast = parts[last] !== '';
  const out = new Int32Array(hasLast ? last + 1 : last);
  for (let i = 0; i < last; i++) {
    let base = table.get(parts[i]);
    if (base === undefined) {
      base = spellings.length;
      table.set(parts[i], base);
      spellings.push(parts[i]);
    }
    out[i] = base << 1;
  }
  if (hasLast) {
    let base = table.get(parts[last]);
    if (base === undefined) {
      base = spellings.length;
      table.set(parts[last], base);
      spellings.push(parts[last]);
    }
    out[last] = (base << 1) | 1;
  }
  return out;
}

/**
 * The edit script of a into b as runs [kind, count] (kind 0 keep, 1 delete,
 * 2 insert), in order. Runs the forward search, storing one row of furthest
 * reaches per edit count, then walks those rows backwards.
 */
function searchRuns(a, b) {
  const n = a.length;
  const m = b.length;
  // Flat V history: row d starts at d*(d+1)/2, holds d+1 entries, entry j
  // is the furthest x on diagonal k = 2j - d (-1 when unreachable).
  let cap = 1 << 20;
  let buf = new Int32Array(cap);
  const totalThrough = (d) => ((d + 1) * (d + 2)) / 2;

  // d = 0: the snake from the first lines. (The y < m check is subsumed:
  // an out-of-range Int32Array read is undefined, never equal to a line id.)
  let x = 0;
  while (x < n && a[x] === b[x]) x++;
  buf[0] = x;

  let dist = 0;
  let finalK = 0;
  if (x !== n || x !== m) {
    let prevBase = 0;
    let reached = false;
    for (let d = 1; !reached; d++) {
      if (totalThrough(d) > cap) {
        let next = cap;
        while (next < totalThrough(d)) next *= 2;
        const grown = new Int32Array(next);
        grown.set(buf);
        buf = grown;
        cap = next;
      }
      const base = prevBase + d;
      // k runs -d, -d+2, ..., d; the down candidate of step j is the up
      // candidate of step j-1, so carry it forward instead of reloading it.
      let down = -1;
      let k = -d;
      for (let j = 0; j <= d; j++, k += 2) {
        const up = j < d ? buf[prevBase + j] : -1;
        // Furthest x wins; a deletion wins a tie, so the insertion only
        // replaces it when strictly further into the old text.
        let at = -1;
        if (down !== -1 && down < n) at = down + 1;
        if (up !== -1 && up - (k + 1) < m && up > at) at = up;
        down = up;
        if (at === -1) {
          buf[base + j] = -1;
          continue;
        }
        while (at < n && a[at] === b[at - k]) at++;
        const y = at - k;
        buf[base + j] = at;
        if (at === n && y === m) {
          dist = d;
          finalK = k;
          reached = true;
          break;
        }
      }
      prevBase = base;
    }
  }

  // Backtrack: re-apply the same choice at each step, from the end.
  const revKind = [];
  const revCount = [];
  let cx = n;
  let ck = finalK;
  for (let d = dist; d >= 1; d--) {
    const prevBase = ((d - 1) * d) / 2;
    const j = (ck + d) >> 1;
    const down = j > 0 ? buf[prevBase + j - 1] : -1;
    const up = j < d ? buf[prevBase + j] : -1;
    const canDelete = down !== -1 && down < n;
    const canInsert = up !== -1 && up - (ck + 1) < m;
    let deleted;
    let preX;
    let prevX;
    let prevK;
    if (canDelete && (!canInsert || down + 1 >= up)) {
      deleted = true;
      preX = down + 1;
      prevX = down;
      prevK = ck - 1;
    } else {
      deleted = false;
      preX = up;
      prevX = up;
      prevK = ck + 1;
    }
    const snake = cx - preX;
    if (snake > 0) {
      revKind.push(KEEP);
      revCount.push(snake);
    }
    revKind.push(deleted ? DELETE : INSERT);
    revCount.push(1);
    cx = prevX;
    ck = prevK;
  }
  if (cx > 0) {
    revKind.push(KEEP);
    revCount.push(cx);
  }
  const runs = [];
  for (let i = revKind.length - 1; i >= 0; i--) {
    const kind = revKind[i];
    const count = revCount[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const table = new Map();
  const spellings = [];
  const a = tokenize(input.old, table, spellings);
  const b = tokenize(input.new, table, spellings);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...searchRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // A line as the patch writes it: its op, the line body, a newline, and "%"
  // on a line of its own when the line had none (low bit of the id set).
  const emit = (op, id) => {
    out.push(op, spellings[id >> 1], (id & 1) === 1 ? '\n%\n' : '\n');
  };
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) emit('=', a[at]);
      for (let i = 0; i < c.dels; i++) emit('-', a[c.o + i]);
      for (let i = 0; i < c.ins; i++) emit('+', b[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) emit('=', a[at]);
  }
  return out.join('');
}
