// Fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns, for { old, new }, exactly the patch makefun-diff 1.0.0
// returns: one JSON string, "makefun-diff/1 old=N new=M hunks=H deleted=D
// inserted=I" and the hunks. The edit script is Myers's greedy search with
// make.fun's tie-break (a deletion wins a tie against an insertion), after
// the common prefix and the common suffix are trimmed.
//
// Speed comes from three choices, none of which changes the answer:
//   1. Lines are interned to small integers once, so the search compares
//      integers, never strings.
//   2. The search runs on typed arrays and allocates nothing per step: no
//      path objects, no per-step closures. The furthest-reach table of every
//      depth lives in one growing Int32Array, at offset d*(d+1) for depth d, so
//      the backtrack that rebuilds the script reads the same numbers the
//      forward search wrote.
//   3. The patch is built by pushing pieces into one array and joining once.
//
// Nothing is cached from one case to the next: every run() call builds its
// own tables and forgets them. The work is deterministic: same input, same
// bytes out, every time.

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds, as the patch writes them. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * Split a text into its lines and intern each one.
 * A line keeps its "\n" (the last line has none when the text does not end
 * in one). The empty text has no lines; "\n" has one, an empty line.
 * `lines` takes the strings, `ids` their integer ids, shared with the other
 * text through `map` so equal lines get equal ids.
 */
function tokenize(text, lines, ids, map) {
  const len = text.length;
  let start = 0;
  for (;;) {
    const cut = text.indexOf('\n', start);
    if (cut === -1) break;
    const line = text.slice(start, cut + 1);
    lines.push(line);
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids.push(id);
    start = cut + 1;
  }
  if (start < len) {
    const line = text.slice(start);
    lines.push(line);
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids.push(id);
  }
}

/**
 * The edit runs of the middle region, as [kind, count] pairs in order.
 * A and B are the interned middle lines. The search is Myers's greedy one:
 * for each depth d and each diagonal k = x - y from -d to d, the furthest
 * point is one old line past the (d-1)-point on k-1 (a deletion) or one new
 * line past the (d-1)-point on k+1 (an insertion), whichever reaches further
 * into the old text, the deletion when both reach the same point; a move
 * past either text's end is no candidate, and no edge diagonal is pruned.
 * From that point the path follows equal lines as far as they go. The first
 * path to reach both ends is the script.
 */
function middleRuns(A, B) {
  const N = A.length;
  const M = B.length;
  if (N === 0 && M === 0) return [];

  // hist holds every depth's furthest-reach table in one array: depth d
  // starts at d*(d+1) and holds 2d+1 entries, indexed by k + d. It grows;
  // every entry a depth needs is written before it is read. It starts big
  // and grows fourfold, so the copying stays a small share of the run.
  let hist = new Int32Array(1 << 20);
  const need = (d) => {
    const end = (d + 1) * (d + 1);
    if (end <= hist.length) return;
    let cap = hist.length;
    while (cap < end) cap *= 4;
    const grown = new Int32Array(cap);
    grown.set(hist);
    hist = grown;
  };

  // Depth 0: the snake from (0, 0).
  let x = 0;
  while (x < N && x < M && A[x] === B[x]) x++;
  need(0);
  hist[0] = x;
  if (x === N && x === M) return x > 0 ? [[KEEP, x]] : [];

  const maxD = N + M;
  let D = -1;
  let kEnd = 0;
  outer: for (let d = 1; d <= maxD; d++) {
    need(d);
    const H = hist;
    const base = d * (d + 1);
    const prevBase = (d - 1) * d;
    // The insertion source of one diagonal is the deletion source of the
    // diagonal two on, so carry it forward instead of reading it twice.
    let delSrc = -1; // no deletion source on k = -d
    let insSrc = H[prevBase - d + 1];
    for (let k = -d; k <= d; k += 2) {
      // Deletion: one old line past the (d-1)-point on k-1. Valid while the
      // line it consumes exists.
      const delX = delSrc >= 0 && delSrc < N ? delSrc + 1 : -1;
      // Insertion: one new line past the (d-1)-point on k+1. Only k < d has
      // one. Valid while the line it consumes exists: its new index is
      // insSrc - k - 1.
      const insX = k < d && insSrc >= 0 && insSrc - k <= M ? insSrc : -1;
      if (delX < 0 && insX < 0) {
        H[base + k] = -1;
      } else {
        // Further into the old text wins; a tie is the deletion's.
        let cx = delX >= insX ? delX : insX;
        let cy = cx - k;
        while (cx < N && cy < M && A[cx] === B[cy]) {
          cx++;
          cy++;
        }
        H[base + k] = cx;
        if (cx === N && k === N - M) {
          D = d;
          kEnd = k;
          break outer;
        }
      }
      delSrc = insSrc;
      insSrc = H[prevBase + k + 3];
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from (D, kEnd) at (N, M). At each depth the move is the one
  // the forward search took there, recomputed from the same two numbers;
  // the snake after it is the gap between the move's landing point and the
  // point the search reached, so no line is walked twice.
  const rev = [];
  const push = (kind, count) => {
    const last = rev[rev.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else rev.push([kind, count]);
  };
  let d = D;
  let k = kEnd;
  let px = N;
  while (d > 0) {
    const prevBase = (d - 1) * d;
    let delX = -1;
    if (k > -d) {
      const fromDel = hist[prevBase + k - 1];
      if (fromDel >= 0 && fromDel < N) delX = fromDel + 1;
    }
    let insX = -1;
    if (k < d) {
      const fromIns = hist[prevBase + k + 1];
      if (fromIns >= 0 && fromIns - k <= M) insX = fromIns;
    }
    if (delX < 0 && insX < 0) throw new Error('makefun-diff: the backtrack lost its path');
    const isDel = delX >= insX;
    const xMove = isDel ? delX : insX;
    const keep = px - xMove;
    if (keep > 0) push(KEEP, keep);
    push(isDel ? DELETE : INSERT, 1);
    if (isDel) {
      px = xMove - 1;
      k = k - 1;
    } else {
      px = xMove;
      k = k + 1;
    }
    d--;
  }
  // Depth 0's snake, from (0, 0) to the point the loop left.
  if (px > 0) push(KEEP, px);
  rev.reverse();
  return rev;
}

/** A line as the patch writes it: op, the line, and "%" on a line of its own when the line had no newline. */
function written(out, op, line) {
  if (line.charCodeAt(line.length - 1) === 10) {
    out.push(op, line);
  } else {
    out.push(op, line, '\n%\n');
  }
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const aLines = [];
  const bLines = [];
  const aIds = [];
  const bIds = [];
  tokenize(input.old, aLines, aIds, map);
  tokenize(input.new, bLines, bIds, map);
  const a = Int32Array.from(aIds);
  const b = Int32Array.from(bIds);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...middleRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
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
      for (; at < c.o; at++) written(out, '=', aLines[at]);
      for (let i = 0; i < c.dels; i++) written(out, '-', aLines[c.o + i]);
      for (let i = 0; i < c.ins; i++) written(out, '+', bLines[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(out, '=', aLines[at]);
  }
  return out.join('');
}
