// main.ts — a Rubik's Cube solver for make.fun's rubiks-cube-solver-01.
//
// Two-phase algorithm: phase 1 drives the cube into the <U, D, R2, F2, L2, B2> subgroup,
// phase 2 solves it inside that subgroup. Both phases are IDA* over precomputed coordinate
// tables (twist, flip and slice for phase 1; corner permutation, edge permutation and slice
// permutation for phase 2). Every search is bounded by a count of nodes, never by the clock
// and never by hashing, so two executions of the program write the same bytes.
//
// The tables are built once at start-up; each cube of the set is then solved with a
// deterministic node budget, and its solution is shortened for as long as that budget lasts.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const N_MOVES = 18;
const FACES = 'URFDLB';

// ---------------------------------------------------------------------------------------
// The puzzle: the six face turns as cubie permutations and orientations. Corners are
// URF UFL ULB UBR DFR DLF DBL DRB; edges are UR UF UL UB DR DF DL DB FR FL BL BR.
const BASIC_CP: readonly (readonly number[])[] = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const BASIC_CO: readonly (readonly number[])[] = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const BASIC_EP: readonly (readonly number[])[] = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], // U
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], // R
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], // F
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], // D
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], // L
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], // B
];
const BASIC_EO: readonly (readonly number[])[] = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // U
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // R
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0], // F
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

type Cube = { cp: Uint8Array; co: Uint8Array; ep: Uint8Array; eo: Uint8Array };

function solvedCube(): Cube {
  const cp = new Uint8Array(8), co = new Uint8Array(8), ep = new Uint8Array(12), eo = new Uint8Array(12);
  for (let i = 0; i < 8; i++) cp[i] = i;
  for (let i = 0; i < 12; i++) ep[i] = i;
  return { cp, co, ep, eo };
}

function cornerMul(cp: Uint8Array, co: Uint8Array, mcp: readonly number[], mco: readonly number[]): void {
  const cp2 = new Uint8Array(8), co2 = new Uint8Array(8);
  for (let to = 0; to < 8; to++) {
    const from = mcp[to];
    cp2[to] = cp[from];
    co2[to] = (co[from] + mco[to]) % 3;
  }
  cp.set(cp2); co.set(co2);
}

function edgeMul(ep: Uint8Array, eo: Uint8Array, mep: readonly number[], meo: readonly number[]): void {
  const ep2 = new Uint8Array(12), eo2 = new Uint8Array(12);
  for (let to = 0; to < 12; to++) {
    const from = mep[to];
    ep2[to] = ep[from];
    eo2[to] = (eo[from] + meo[to]) % 2;
  }
  ep.set(ep2); eo.set(eo2);
}

// The 18 moves as cubie permutations (face x 3 + power: 0 a quarter turn, 1 a half, 2 a counter-quarter).
const MOVE_CP: Uint8Array[] = [];
const MOVE_CO: Uint8Array[] = [];
const MOVE_EP: Uint8Array[] = [];
const MOVE_EO: Uint8Array[] = [];
for (let face = 0; face < 6; face++) {
  for (let power = 0; power < 3; power++) {
    const c = solvedCube();
    for (let k = 0; k <= power; k++) {
      cornerMul(c.cp, c.co, BASIC_CP[face], BASIC_CO[face]);
      edgeMul(c.ep, c.eo, BASIC_EP[face], BASIC_EO[face]);
    }
    MOVE_CP.push(c.cp);
    MOVE_CO.push(c.co);
    MOVE_EP.push(c.ep);
    MOVE_EO.push(c.eo);
  }
}

// ---------------------------------------------------------------------------------------
// Facelets: Kociemba's order (U R F D L B, nine each), parsed into cubies.
const CORNER_FACELET: readonly (readonly number[])[] = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET: readonly (readonly number[])[] = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function cubeFromFacelets(s: string): Cube | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCube();
  const seenC = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.indexOf(s[CORNER_FACELET[i][ori]] + col1 + col2);
    if (j < 0 || seenC[j]) return null;
    seenC[j] = 1;
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Uint8Array(12);
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.indexOf(a + b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.indexOf(b + a);
      o = 1;
    }
    if (j < 0 || seenE[j]) return null;
    seenE[j] = 1;
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------------------------------
// Coordinates.
const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 495;
const N_PERM8 = 40320, N_SPERM = 24;
const INVALID = 0xffff;

function twistOf(co: Uint8Array): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function flipOf(eo: Uint8Array): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}

// The 495 masks of the four slice-edge positions, lexicographically, with their indices.
const SLICE_MASK_OF = new Int16Array(N_SLICE);
const SLICE_INDEX_OF = new Int16Array(4096).fill(-1);
{
  let n = 0;
  for (let a = 0; a < 9; a++)
    for (let b = a + 1; b < 10; b++)
      for (let c = b + 1; c < 11; c++)
        for (let d = c + 1; d < 12; d++) {
          const mask = (1 << a) | (1 << b) | (1 << c) | (1 << d);
          SLICE_MASK_OF[n] = mask;
          SLICE_INDEX_OF[mask] = n;
          n++;
        }
}

function sliceOf(ep: Uint8Array): number {
  let mask = 0;
  for (let p = 0; p < 12; p++) if (ep[p] >= 8) mask |= 1 << p;
  return SLICE_INDEX_OF[mask];
}

function permRank(p: Uint8Array, n: number): number {
  let r = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    const pi = p[i];
    for (let j = i + 1; j < n; j++) if (p[j] < pi) c++;
    r = r * (n - i) + c;
  }
  return r;
}

function permUnrank(r: number, n: number, out: Uint8Array): void {
  for (let i = n - 1; i >= 0; i--) {
    out[i] = r % (n - i);
    r = (r - out[i]) / (n - i);
  }
  let avail = 0;
  for (let i = 0; i < n; i++) avail |= 1 << i;
  for (let i = 0; i < n; i++) {
    let skip = out[i];
    for (let v = 0; v < n; v++) {
      if (!(avail & (1 << v))) continue;
      if (skip === 0) {
        out[i] = v;
        avail &= ~(1 << v);
        break;
      }
      skip--;
    }
  }
}

// ---------------------------------------------------------------------------------------
// Move tables, and the pruning tables they feed.
const PHASE2_MOVES: readonly number[] = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const ALL_MOVES: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];

function buildTwistMove(): Uint16Array {
  const t = new Uint16Array(N_TWIST * N_MOVES);
  const co = new Uint8Array(8);
  for (let s = 0; s < N_TWIST; s++) {
    let x = s;
    let sum = 0;
    for (let i = 6; i >= 0; i--) {
      co[i] = x % 3;
      sum += co[i];
      x = (x - co[i]) / 3;
    }
    co[7] = (3 - (sum % 3)) % 3; // the last corner's orientation is forced by the sum
    for (let m = 0; m < N_MOVES; m++) {
      const mcp = MOVE_CP[m], mco = MOVE_CO[m];
      let v = 0;
      for (let i = 0; i < 7; i++) v = v * 3 + ((co[mcp[i]] + mco[i]) % 3);
      t[s * N_MOVES + m] = v;
    }
  }
  return t;
}

function buildFlipMove(): Uint16Array {
  const t = new Uint16Array(N_FLIP * N_MOVES);
  const eo = new Uint8Array(12);
  for (let s = 0; s < N_FLIP; s++) {
    let x = s;
    let sum = 0;
    for (let i = 10; i >= 0; i--) {
      eo[i] = x % 2;
      sum += eo[i];
      x = (x - eo[i]) / 2;
    }
    eo[11] = sum % 2;
    for (let m = 0; m < N_MOVES; m++) {
      const mep = MOVE_EP[m], meo = MOVE_EO[m];
      let v = 0;
      for (let i = 0; i < 11; i++) v = v * 2 + ((eo[mep[i]] + meo[i]) % 2);
      t[s * N_MOVES + m] = v;
    }
  }
  return t;
}

function buildSliceMove(): Uint16Array {
  const t = new Uint16Array(N_SLICE * N_MOVES);
  const ep = new Int16Array(12);
  for (let s = 0; s < N_SLICE; s++) {
    const mask = SLICE_MASK_OF[s];
    let next = 0;
    for (let p = 0; p < 12; p++) ep[p] = (mask & (1 << p)) !== 0 ? 8 + next++ : -1;
    let filled = 0;
    for (let p = 0; p < 12; p++) if (ep[p] < 0) ep[p] = filled++;
    for (let m = 0; m < N_MOVES; m++) {
      const mep = MOVE_EP[m];
      let mask2 = 0;
      for (let to = 0; to < 12; to++) if (ep[mep[to]] >= 8) mask2 |= 1 << to;
      t[s * N_MOVES + m] = SLICE_INDEX_OF[mask2];
    }
  }
  return t;
}

function buildCpMove(): Uint16Array {
  const t = new Uint16Array(N_PERM8 * N_MOVES);
  const cp = new Uint8Array(8), out = new Uint8Array(8);
  for (let s = 0; s < N_PERM8; s++) {
    permUnrank(s, 8, cp);
    for (let m = 0; m < N_MOVES; m++) {
      const mcp = MOVE_CP[m];
      for (let to = 0; to < 8; to++) out[to] = cp[mcp[to]];
      t[s * N_MOVES + m] = permRank(out, 8);
    }
  }
  return t;
}

function buildEpMove(): Uint16Array {
  const t = new Uint16Array(N_PERM8 * N_MOVES).fill(INVALID);
  const ep = new Uint8Array(8), out = new Uint8Array(8);
  for (let s = 0; s < N_PERM8; s++) {
    permUnrank(s, 8, ep);
    for (const m of PHASE2_MOVES) {
      const mep = MOVE_EP[m];
      let ok = true;
      for (let to = 0; to < 8; to++) {
        const from = mep[to];
        if (from >= 8) {
          ok = false;
          break;
        }
        out[to] = ep[from];
      }
      if (ok) t[s * N_MOVES + m] = permRank(out, 8);
    }
  }
  return t;
}

function buildSpMove(): Uint8Array {
  const t = new Uint8Array(N_SPERM * N_MOVES).fill(255);
  const sp = new Uint8Array(4), out = new Uint8Array(4);
  for (let s = 0; s < N_SPERM; s++) {
    permUnrank(s, 4, sp);
    for (const m of PHASE2_MOVES) {
      const mep = MOVE_EP[m];
      let ok = true;
      for (let k = 0; k < 4; k++) {
        const from = mep[8 + k] - 8;
        if (from < 0) {
          ok = false;
          break;
        }
        out[k] = sp[from];
      }
      if (ok) t[s * N_MOVES + m] = permRank(out, 4);
    }
  }
  return t;
}

function prune2d(sizeA: number, sizeB: number, moveA: Uint16Array, moveB: Uint16Array, moves: readonly number[], solvedA: number, solvedB: number): Uint8Array {
  const out = new Uint8Array(sizeA * sizeB).fill(255);
  const queue = new Int32Array(sizeA * sizeB);
  const start = solvedA * sizeB + solvedB;
  out[start] = 0;
  let head = 0, tail = 1;
  queue[0] = start;
  while (head < tail) {
    const s = queue[head++];
    const a = (s / sizeB) | 0;
    const b = s - a * sizeB;
    const d = out[s] + 1;
    for (let k = 0; k < moves.length; k++) {
      const m = moves[k];
      const na = moveA[a * N_MOVES + m];
      const nb = moveB[b * N_MOVES + m];
      if (na === INVALID || nb === 255) continue;
      const ns = na * sizeB + nb;
      if (out[ns] !== 255) continue;
      out[ns] = d;
      queue[tail++] = ns;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// The solver's state.
let twistMove: Uint16Array;
let flipMove: Uint16Array;
let sliceMove: Uint16Array;
let cpMove: Uint16Array;
let epMove: Uint16Array;
let spMove: Uint8Array;
let pruneTwistSlice: Uint8Array;
let pruneFlipSlice: Uint8Array;
let pruneTwistFlip: Uint8Array;
let pruneCpSp: Uint8Array;
let pruneEpSp: Uint8Array;
let SOLVED_SLICE = 0;

function initTables(): void {
  twistMove = buildTwistMove();
  flipMove = buildFlipMove();
  sliceMove = buildSliceMove();
  cpMove = buildCpMove();
  epMove = buildEpMove();
  spMove = buildSpMove();
  SOLVED_SLICE = SLICE_INDEX_OF[0b111100000000];
  pruneTwistSlice = prune2d(N_TWIST, N_SLICE, twistMove, sliceMove, ALL_MOVES, 0, SOLVED_SLICE);
  pruneFlipSlice = prune2d(N_FLIP, N_SLICE, flipMove, sliceMove, ALL_MOVES, 0, SOLVED_SLICE);
  pruneTwistFlip = prune2d(N_TWIST, N_FLIP, twistMove, flipMove, ALL_MOVES, 0, 0);
  pruneCpSp = prune2d(N_PERM8, N_SPERM, cpMove, spMove, PHASE2_MOVES, 0, 0);
  pruneEpSp = prune2d(N_PERM8, N_SPERM, epMove, spMove, PHASE2_MOVES, 0, 0);
}

const OPPOSITE = [3, 4, 5, 0, 1, 2];

let nodes = 0;
let nodeLimit = 0;
let solutionLen = 0;

const path1 = new Uint8Array(32);
const path2 = new Uint8Array(32);
const cpStack: Uint8Array[] = [];
const epStack: Uint8Array[] = [];
const scratchCp = new Uint8Array(8);
const scratchEp8 = new Uint8Array(8);
const scratchSp = new Uint8Array(4);
for (let d = 0; d <= 32; d++) {
  cpStack.push(new Uint8Array(8));
  epStack.push(new Uint8Array(12));
}

function phase2Search(cp0: number, ep0: number, sp0: number, maxDepth: number, offset: number): boolean {
  const startH = Math.max(pruneCpSp[cp0 * N_SPERM + sp0], pruneEpSp[ep0 * N_SPERM + sp0]);
  if (startH > maxDepth) return false;
  for (let limit = startH; limit <= maxDepth; limit++) {
    if (p2dfs(cp0, ep0, sp0, 0, limit, offset, -1)) {
      solutionLen = offset + limit;
      return true;
    }
    if (nodes > nodeLimit) return false;
  }
  return false;
}

function p2dfs(cp: number, ep: number, sp: number, depth: number, limit: number, offset: number, prevMove: number): boolean {
  const h = Math.max(pruneCpSp[cp * N_SPERM + sp], pruneEpSp[ep * N_SPERM + sp]);
  if (h > limit - depth) return false;
  if (depth === limit) return true;
  nodes++;
  if (nodes > nodeLimit) return false;
  for (let k = 0; k < PHASE2_MOVES.length; k++) {
    const m = PHASE2_MOVES[k];
    const face = (m / 3) | 0;
    if (prevMove >= 0) {
      const pf = (prevMove / 3) | 0;
      if (face === pf) continue;
      if (OPPOSITE[pf] === face && face < pf) continue;
    }
    const ncp = cpMove[cp * N_MOVES + m];
    const nep = epMove[ep * N_MOVES + m];
    const nsp = spMove[sp * N_MOVES + m];
    if (ncp === INVALID || nep === INVALID || nsp === 255) continue;
    path2[offset + depth] = m;
    if (p2dfs(ncp, nep, nsp, depth + 1, limit, offset, m)) return true;
    if (nodes > nodeLimit) return false;
  }
  return false;
}

function phase1Dfs(twist: number, flip: number, slice: number, depth: number, remaining: number, prevMove: number, maxTotal: number): boolean {
  if (pruneTwistSlice[twist * N_SLICE + slice] > remaining) return false;
  if (pruneFlipSlice[flip * N_SLICE + slice] > remaining) return false;
  if (pruneTwistFlip[twist * N_FLIP + flip] > remaining) return false;
  if (remaining === 0) {
    if (twist !== 0 || flip !== 0 || slice !== SOLVED_SLICE) return false;
    const cp = cpStack[depth], ep = epStack[depth];
    for (let i = 0; i < 8; i++) {
      scratchCp[i] = cp[i];
      scratchEp8[i] = ep[i];
    }
    for (let i = 0; i < 4; i++) scratchSp[i] = ep[8 + i] - 8;
    const cpR = permRank(scratchCp, 8);
    const epR = permRank(scratchEp8, 8);
    const spR = permRank(scratchSp, 4);
    return phase2Search(cpR, epR, spR, maxTotal - depth, depth);
  }
  nodes++;
  if (nodes > nodeLimit) return false;
  const curCp = cpStack[depth], curEp = epStack[depth];
  const nxtCp = cpStack[depth + 1], nxtEp = epStack[depth + 1];
  for (let m = 0; m < N_MOVES; m++) {
    const face = (m / 3) | 0;
    if (prevMove >= 0) {
      const pf = (prevMove / 3) | 0;
      if (face === pf) continue;
      if (OPPOSITE[pf] === face && face < pf) continue;
    }
    const mcp = MOVE_CP[m], mep = MOVE_EP[m];
    for (let to = 0; to < 8; to++) nxtCp[to] = curCp[mcp[to]];
    for (let to = 0; to < 12; to++) nxtEp[to] = curEp[mep[to]];
    path1[depth] = m;
    const nt = twistMove[twist * N_MOVES + m];
    const nf = flipMove[flip * N_MOVES + m];
    const ns = sliceMove[slice * N_MOVES + m];
    if (phase1Dfs(nt, nf, ns, depth + 1, remaining - 1, m, maxTotal)) return true;
    if (nodes > nodeLimit) return false;
  }
  return false;
}

function assemble(d1: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < d1; i++) out.push(path1[i]);
  for (let i = d1; i < solutionLen; i++) out.push(path2[i]);
  return out;
}

/** Any solution of at most maxTotal moves, or null when the node limit ran out first. */
function findWithin(cube: Cube, maxTotal: number, p2cap: number): number[] | null {
  const twist = twistOf(cube.co), flip = flipOf(cube.eo), slice = sliceOf(cube.ep);
  cpStack[0].set(cube.cp);
  epStack[0].set(cube.ep);
  for (let d1 = 0; d1 <= 12 && d1 < maxTotal; d1++) {
    const p2limit = Math.min(maxTotal - d1, p2cap);
    if (p2limit < 0) break;
    if (phase1Dfs(twist, flip, slice, 0, d1, -1, d1 + p2limit)) return assemble(d1);
    if (nodes > nodeLimit) return null;
  }
  return null;
}

function verify(cube: Cube, moves: readonly number[]): boolean {
  const c: Cube = { cp: cube.cp.slice(), co: cube.co.slice(), ep: cube.ep.slice(), eo: cube.eo.slice() };
  for (const m of moves) {
    cornerMul(c.cp, c.co, MOVE_CP[m], MOVE_CO[m]);
    edgeMul(c.ep, c.eo, MOVE_EP[m], MOVE_EO[m]);
  }
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

function solveWithBudget(cube: Cube, budget: number): number[] {
  nodes = 0;
  nodeLimit = budget;
  let best: number[] | null = findWithin(cube, 30, 13);
  if (best === null || !verify(cube, best)) {
    // A wider phase 2 for the first solution, in case the narrow cap found nothing.
    nodes = 0;
    best = findWithin(cube, 34, 18);
  }
  if (best === null || !verify(cube, best)) return [];
  while (nodes < nodeLimit) {
    const target = best.length - 1;
    if (target < 8) break;
    const cand = findWithin(cube, target, target);
    if (cand === null) break;
    if (!verify(cube, cand)) break;
    if (cand.length >= best.length) break;
    best = cand;
  }
  return best;
}

// ---------------------------------------------------------------------------------------
function moveName(m: number): string {
  return FACES[(m / 3) | 0] + (m % 3 === 0 ? '' : m % 3 === 1 ? '2' : "'");
}

function main(): void {
  initTables();
  const ids = readdirSync(INPUT_DIR).filter((n) => /^i\d+$/.test(n)).sort();
  const perCubeBudget = Number(process.env.MAKEFUN_NODE_BUDGET ?? '800000');
  for (const id of ids) {
    let cube: Cube | null = null;
    try {
      cube = cubeFromFacelets(readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim());
    } catch {
      cube = null;
    }
    let answer = '';
    if (cube !== null) {
      const moves = solveWithBudget(cube, perCubeBudget);
      answer = moves.map(moveName).join(' ');
    }
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), answer + '\n');
  }
}

main();
