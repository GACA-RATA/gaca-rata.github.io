// Georgia-Carolina Council RATA — group scoring engine.
// Pure image math; no DOM. Every function works on {width, height, data}
// (RGBA Uint8ClampedArray), so it runs in the browser and in Node tests.
//
// Pipeline
//   1. Find the target sheet against the backer (a colored board behind it).
//   2. Square the sheet up (perspective correction) so an angled photo
//      measures the same as a straight-on one.
//   3. Find holes: pixels where the bench shows through the paper, either in
//      its own color or as a dark spot (the bench in shadow under the paper),
//      judged against the paper right around them. Printed lines and numbers
//      are shaved off, and the coin and solid black bullseyes are cut out.
//      A coin that looks oval straightens out any stretch left in the picture.
//   4. Scale: clean single holes have a known size (caliber), so their size in
//      pixels gives pixels-per-inch. A known sheet size is the cross-check and
//      the fallback when every hole in the group is torn together.
//   5. Place shot centers (fitting true-size circles into ragged holes),
//      split holes into groups, and measure each group.

export const COINS = {
  dime: { label: "Dime", diaIn: 0.705 },
  quarter: { label: "Quarter", diaIn: 0.955 },
};

// Coins an instructor can lay on the board beside the target as a size reference.
export const COIN_SIZES = { quarter: 0.955, dime: 0.705, nickel: 0.835, penny: 0.75 };

export const CALIBERS = [
  { id: "22lr", label: ".22 LR", diaIn: 0.223 },
  { id: "9mm", label: "9mm", diaIn: 0.355 },
  { id: "177", label: ".177 pellet", diaIn: 0.177 },
  { id: "38", label: ".38 / .357", diaIn: 0.357 },
  { id: "45", label: ".45 ACP", diaIn: 0.452 },
];

// ---------------------------------------------------------------- color

function ycc(r, g, b) {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  return [y, b - y, r - y];
}
// Brightness counts half as much as color so uneven light on the backer
// matters less than its hue.
function cdist(a, b) {
  const dy = 0.5 * (a[0] - b[0]);
  const d1 = a[1] - b[1];
  const d2 = a[2] - b[2];
  return Math.sqrt(dy * dy + d1 * d1 + d2 * d2);
}
function median(arr) {
  if (!arr.length) return NaN;
  const s = Float64Array.from(arr).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---------------------------------------------------------------- resize

export function downscale(img, maxEdge) {
  const k = Math.min(1, maxEdge / Math.max(img.width, img.height));
  if (k === 1) return { img, k: 1 };
  const w = Math.max(1, Math.round(img.width * k));
  const h = Math.max(1, Math.round(img.height * k));
  const out = new Uint8ClampedArray(w * h * 4);
  const sx = img.width / w;
  const sy = img.height / h;
  const src = img.data;
  const W = img.width;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.min(img.height, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.min(W, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        let p = (yy * W + x0) * 4;
        for (let xx = x0; xx < x1; xx += 1, p += 4) {
          r += src[p]; g += src[p + 1]; b += src[p + 2]; n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return { img: { width: w, height: h, data: out }, k };
}

// ---------------------------------------------------------------- colors of paper and backer

function estimateColors(img) {
  const { width: w, height: h, data } = img;
  // Paper: brighter half of the middle of the photo.
  const center = [];
  for (let y = Math.floor(h * 0.3); y < h * 0.7; y += 2)
    for (let x = Math.floor(w * 0.3); x < w * 0.7; x += 2) {
      const p = (y * w + x) * 4;
      center.push(ycc(data[p], data[p + 1], data[p + 2]));
    }
  const ymed = median(center.map((c) => c[0]));
  const bright = center.filter((c) => c[0] >= ymed);
  const paper = [0, 1, 2].map((i) => median(bright.map((c) => c[i])));

  // Backer: the outer band of the photo, keeping the pixels least like paper.
  const band = [];
  const bw = Math.max(2, Math.round(Math.min(w, h) * 0.04));
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2) {
      if (x >= bw && x < w - bw && y >= bw && y < h - bw) continue;
      const p = (y * w + x) * 4;
      band.push(ycc(data[p], data[p + 1], data[p + 2]));
    }
  // ignore very dark pixels (gaps between bench boards, shadows): holes show the
  // surface itself, not the gaps
  const lit = band.filter((c) => c[0] > paper[0] * 0.3);
  const pool = lit.length > band.length * 0.15 ? lit : band;
  pool.sort((a, b) => cdist(b, paper) - cdist(a, paper));
  const far = pool.slice(0, Math.max(10, Math.floor(pool.length * 0.3)));
  const backer = [0, 1, 2].map((i) => median(far.map((c) => c[i])));
  return { paper, backer };
}

// ---------------------------------------------------------------- connected regions

function largestComponent(mask, w, h) {
  const label = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  let best = -1, bestArea = 0, id = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i] !== -1) continue;
    let sp = 0, area = 0;
    stack[sp++] = i; label[i] = id;
    while (sp) {
      const q = stack[--sp]; area++;
      const x = q % w, y = (q / w) | 0;
      if (x > 0 && mask[q - 1] && label[q - 1] === -1) { label[q - 1] = id; stack[sp++] = q - 1; }
      if (x < w - 1 && mask[q + 1] && label[q + 1] === -1) { label[q + 1] = id; stack[sp++] = q + 1; }
      if (y > 0 && mask[q - w] && label[q - w] === -1) { label[q - w] = id; stack[sp++] = q - w; }
      if (y < h - 1 && mask[q + w] && label[q + w] === -1) { label[q + w] = id; stack[sp++] = q + w; }
    }
    if (area > bestArea) { bestArea = area; best = id; }
    id++;
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (label[i] === best) out[i] = 1;
  return { mask: out, area: bestArea };
}

// ---------------------------------------------------------------- geometry

function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  up.pop(); lo.pop();
  return lo.concat(up);
}
function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) { const p = q[i], n = q[(i + 1) % q.length]; a += p[0] * n[1] - n[0] * p[1]; }
  return Math.abs(a) / 2;
}
function maxAreaQuad(hull) {
  const n = hull.length;
  if (n < 4) return null;
  // start from the four extreme points, then improve one corner at a time
  const score = [(p) => -(p[0] + p[1]), (p) => p[0] - p[1], (p) => p[0] + p[1], (p) => p[1] - p[0]];
  let idx = score.map((f) => { let bi = 0; for (let i = 1; i < n; i++) if (f(hull[i]) > f(hull[bi])) bi = i; return bi; });
  idx.sort((a, b) => a - b);
  let best = polyArea(idx.map((i) => hull[i]));
  for (let iter = 0; iter < 20; iter++) {
    let improved = false;
    for (let k = 0; k < 4; k++) {
      for (let c = 0; c < n; c++) {
        if (idx.includes(c)) continue;
        const t = idx.slice(); t[k] = c; t.sort((a, b) => a - b);
        const a = polyArea(t.map((i) => hull[i]));
        if (a > best + 1e-9) { best = a; idx = t; improved = true; }
      }
    }
    if (!improved) break;
  }
  return idx.map((i) => hull[i]);
}
function orderCorners(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const s = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let start = 0;
  for (let i = 1; i < 4; i++) if (s[i][0] + s[i][1] < s[start][0] + s[start][1]) start = i;
  return [0, 1, 2, 3].map((i) => s[(start + i) % 4]); // TL, TR, BR, BL (y down)
}
function fitLine(pts) {
  const n = pts.length;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= n; my /= n;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) { const dx = p[0] - mx, dy = p[1] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { px: mx, py: my, dx: Math.cos(th), dy: Math.sin(th) };
}
function intersect(a, b) {
  const det = a.dx * -b.dy - a.dy * -b.dx;
  if (Math.abs(det) < 1e-9) return null;
  const t = ((b.px - a.px) * -b.dy - (b.py - a.py) * -b.dx) / det;
  return [a.px + t * a.dx, a.py + t * a.dy];
}

// Corners of the sheet in full-resolution photo coordinates.
export function findSheet(img) {
  const { img: sm, k } = downscale(img, 900);
  const { width: w, height: h, data } = sm;
  const { paper, backer } = estimateColors(sm);
  const sep = cdist(paper, backer);
  const T = sep * 0.5;
  // The sheet is the big area that looks like paper: closer to the paper's color
  // than the background's, and not dark. Dark gaps between bench boards, shadows
  // and other dark things beside the target don't count, so they can't join the sheet.
  const mask = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const c = ycc(data[p], data[p + 1], data[p + 2]);
    if (cdist(c, backer) > T && cdist(c, paper) < cdist(c, backer) && c[0] > paper[0] * 0.55) mask[i] = 1;
  }
  const comp = largestComponent(mask, w, h);
  const warnings = [];
  if (sep < 40) warnings.push("The paper and what's under it look alike. Lay the target on the wood bench or a colored board.");
  if (Math.hypot(backer[1], backer[2]) < 25)
    warnings.push("What's under the target looks gray or black. Holes in black print are easier to find on wood or a colored board.");
  if (comp.area < w * h * 0.08) return { ok: false, warnings: ["Could not find the target sheet. Lay it flat on the bench with some wood showing on every side."], paper, backer };

  // edge pixels of the sheet region: left-most and right-most per row, top/bottom per column
  const edge = [];
  for (let y = 0; y < h; y++) {
    let l = -1, r = -1;
    for (let x = 0; x < w; x++) if (comp.mask[y * w + x]) { if (l < 0) l = x; r = x; }
    if (l >= 0) { edge.push([l, y]); edge.push([r, y]); }
  }
  for (let x = 0; x < w; x++) {
    let t = -1, b = -1;
    for (let y = 0; y < h; y++) if (comp.mask[y * w + x]) { if (t < 0) t = y; b = y; }
    if (t >= 0) { edge.push([x, t]); edge.push([x, b]); }
  }
  const hull = convexHull(edge);
  let quad = maxAreaQuad(hull);
  if (!quad) return { ok: false, warnings: ["Could not find the corners of the target sheet."], paper, backer };
  quad = orderCorners(quad);

  // refine: fit a straight line to the edge pixels along each side (ignoring the ends)
  const lines = [];
  for (let s = 0; s < 4; s++) {
    const a = quad[s], b = quad[(s + 1) % 4];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
    const tol = Math.max(2, L * 0.012);
    const near = edge.filter((p) => {
      const vx = p[0] - a[0], vy = p[1] - a[1];
      const t = vx * ux + vy * uy;
      const d = Math.abs(vx * uy - vy * ux);
      return t > L * 0.12 && t < L * 0.88 && d < tol;
    });
    lines.push(near.length > 10 ? fitLine(near) : { px: a[0], py: a[1], dx: ux, dy: uy });
  }
  const refined = [];
  for (let s = 0; s < 4; s++) {
    const p = intersect(lines[(s + 3) % 4], lines[s]);
    refined.push(p && Math.hypot(p[0] - quad[s][0], p[1] - quad[s][1]) < Math.min(w, h) * 0.05 ? p : quad[s]);
  }
  const corners = refined.map((p) => [(p[0] + 0.5) / k - 0.5, (p[1] + 0.5) / k - 0.5]);
  const touches = corners.some((p) => p[0] < 2 / k || p[1] < 2 / k || p[0] > img.width - 1 - 2 / k || p[1] > img.height - 1 - 2 / k);
  if (touches) warnings.push("The sheet runs off the edge of the photo. Step back so all four corners show.");
  return { ok: true, corners, paper, backer, warnings };
}

// ---------------------------------------------------------------- perspective

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) return null;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}
// Homography H with H * [u v 1] ~ [x y 1] for the 4 pairs src(u,v) -> dst(x,y).
export function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = src[i], [x, y] = dst[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  }
  const h = solve(A, b);
  return h ? [...h, 1] : null;
}
export function applyH(H, x, y) {
  const d = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / d, (H[3] * x + H[4] * y + H[5]) / d];
}

function sideLengths(c) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return { w: (d(c[0], c[1]) + d(c[3], c[2])) / 2, h: (d(c[0], c[3]) + d(c[1], c[2])) / 2 };
}

// Square the sheet up into a w x h image (rect -> photo mapping with supersampling).
export function warp(img, corners, w, h) {
  const dst = [[0, 0], [w, 0], [w, h], [0, h]];
  const H = homography(dst, corners); // output -> photo
  const { w: sw, h: shh } = sideLengths(corners);
  const ss = Math.max(sw / w, shh / h) > 1.6 ? 2 : 1;
  return warpH(img, H, w, h, ss);
}

// Fill a w×h image by sampling the photo at H·(x, y). `fill` (optional) gives a
// color for output pixels that fall off the sheet: (x, y) -> [r,g,b] or null.
export function warpH(img, H, w, h, ss = 1, fill = null) {
  const out = new Uint8ClampedArray(w * h * 4);
  const src = img.data, W = img.width, Hh = img.height;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const f = fill && fill(x + 0.5, y + 0.5);
      if (f) { out[o] = f[0]; out[o + 1] = f[1]; out[o + 2] = f[2]; out[o + 3] = 255; continue; }
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < ss; sy++)
        for (let sx = 0; sx < ss; sx++) {
          const ox = x + (sx + 0.5) / ss, oy = y + (sy + 0.5) / ss;
          const d = H[6] * ox + H[7] * oy + H[8];
          let px = (H[0] * ox + H[1] * oy + H[2]) / d - 0.5;
          let py = (H[3] * ox + H[4] * oy + H[5]) / d - 0.5;
          px = Math.max(0, Math.min(W - 1.001, px)); py = Math.max(0, Math.min(Hh - 1.001, py));
          const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0;
          const p00 = (y0 * W + x0) * 4, p10 = p00 + 4, p01 = p00 + W * 4, p11 = p01 + 4;
          const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
          r += src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11;
          g += src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11;
          b += src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11;
        }
      const n = ss * ss;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}
function mul3(A, B) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j];
  return C;
}

// ---------------------------------------------------------------- holes

export function holeBlobs(rect, backer, paper) {
  const { width: w, height: h, data } = rect;
  const dark = [paper[0] * 0.12, 0, 0];
  const T = 0.5 * Math.min(cdist(paper, backer), cdist(dark, backer));
  const raw = new Uint8Array(w * h);
  const m = Math.round(Math.min(w, h) * 0.012);
  for (let y = m; y < h - m; y++)
    for (let x = m; x < w - m; x++) {
      const p = (y * w + x) * 4;
      if (cdist(ycc(data[p], data[p + 1], data[p + 2]), backer) < T) raw[y * w + x] = 1;
    }
  // remove single-pixel specks (a pixel stays if at least 2 of its 4 neighbors agree)
  const mask = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!raw[i]) continue;
      if (raw[i - 1] + raw[i + 1] + raw[i - w] + raw[i + w] >= 2) mask[i] = 1;
    }
  const label = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  const blobs = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i] !== -1) continue;
    const id = blobs.length;
    const px = [];
    let sp = 0;
    stack[sp++] = i; label[i] = id;
    let sx = 0, sy = 0, minX = w, maxX = 0, minY = h, maxY = 0;
    while (sp) {
      const q = stack[--sp];
      const x = q % w, y = (q / w) | 0;
      px.push(q); sx += x; sy += y;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && mask[q - 1] && label[q - 1] === -1) { label[q - 1] = id; stack[sp++] = q - 1; }
      if (x < w - 1 && mask[q + 1] && label[q + 1] === -1) { label[q + 1] = id; stack[sp++] = q + 1; }
      if (y > 0 && mask[q - w] && label[q - w] === -1) { label[q - w] = id; stack[sp++] = q - w; }
      if (y < h - 1 && mask[q + w] && label[q + w] === -1) { label[q + w] = id; stack[sp++] = q + w; }
    }
    const n = px.length;
    if (n < 12) continue;
    const cx = sx / n, cy = sy / n;
    let sxx = 0, syy = 0, sxy = 0;
    for (const q of px) { const dx = (q % w) - cx, dy = ((q / w) | 0) - cy; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    sxx /= n; syy /= n; sxy /= n;
    const tr = sxx + syy, det = sxx * syy - sxy * sxy;
    const disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
    const a = 2 * Math.sqrt(l1), b = 2 * Math.sqrt(l2); // semi-axes of the equivalent ellipse
    blobs.push({
      id, px, area: n, cx: cx + 0.5, cy: cy + 0.5,
      sxx, syy, sxy, ratio: b / a, fill: n / (Math.PI * a * b), eqDia: 2 * Math.sqrt(n / Math.PI),
      minX, maxX, minY, maxY,
    });
  }
  return { blobs, mask, w, h };
}

// Pick out clean, single, round holes — the ones whose size we can trust.
function singleHoles(blobs, expectPx) {
  let c = blobs.filter((b) => b.ratio > 0.75 && b.fill > 0.88 && b.fill < 1.12);
  if (expectPx) c = c.filter((b) => b.eqDia > expectPx * 0.7 && b.eqDia < expectPx * 1.3);
  if (!c.length) return [];
  // largest set of holes that agree in size within ±25%, ties go to smaller
  let best = [];
  for (const ref of c) {
    const g = c.filter((b) => b.eqDia > ref.eqDia * 0.8 && b.eqDia < ref.eqDia * 1.25);
    if (g.length > best.length || (g.length === best.length && median(g.map((x) => x.eqDia)) < median(best.map((x) => x.eqDia)))) best = g;
  }
  // a lone "hole" with no sheet size to check against is accepted only if round and full
  return best;
}

// ---------------------------------------------------------------- placing shots inside ragged holes

function fitCircles(blob, k, rPx, w) {
  const pad = Math.ceil(rPx) + 2;
  const x0 = blob.minX - pad, y0 = blob.minY - pad;
  const gw = blob.maxX - blob.minX + 1 + 2 * pad, gh = blob.maxY - blob.minY + 1 + 2 * pad;
  const inBlob = new Uint8Array(gw * gh);
  for (const q of blob.px) { const x = (q % w) - x0, y = ((q / w) | 0) - y0; inBlob[y * gw + x] = 1; }
  // start: k-means on the blob pixels, seeded with far-apart points
  const pts = blob.px.map((q) => [(q % w) + 0.5, ((q / w) | 0) + 0.5]);
  let C = [[blob.cx, blob.cy]];
  while (C.length < k) {
    let bi = 0, bd = -1;
    for (let i = 0; i < pts.length; i += 3) {
      let d = Infinity; for (const c of C) d = Math.min(d, (pts[i][0] - c[0]) ** 2 + (pts[i][1] - c[1]) ** 2);
      if (d > bd) { bd = d; bi = i; }
    }
    C.push(pts[bi].slice());
  }
  for (let it = 0; it < 8 && k > 1; it++) {
    const s = C.map(() => [0, 0, 0]);
    for (const p of pts) {
      let bi = 0, bd = Infinity;
      C.forEach((c, i) => { const d = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2; if (d < bd) { bd = d; bi = i; } });
      s[bi][0] += p[0]; s[bi][1] += p[1]; s[bi][2]++;
    }
    C = C.map((c, i) => (s[i][2] ? [s[i][0] / s[i][2], s[i][1] / s[i][2]] : c));
  }
  // refine: move true-size circles so they cover the hole and as little paper as possible
  const r2 = rPx * rPx;
  const cost = (Cs) => {
    let e = 0;
    for (let y = 0; y < gh; y++)
      for (let x = 0; x < gw; x++) {
        const X = x + x0 + 0.5, Y = y + y0 + 0.5;
        let cov = false;
        for (const c of Cs) if ((X - c[0]) ** 2 + (Y - c[1]) ** 2 <= r2) { cov = true; break; }
        if (cov !== !!inBlob[y * gw + x]) e++;
      }
    return e;
  };
  let cur = cost(C);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (let step = rPx / 2; step >= 0.5; step /= 2) {
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (let i = 0; i < C.length; i++)
        for (const [dx, dy] of dirs) {
          const T = C.map((c) => c.slice()); T[i][0] += dx * step; T[i][1] += dy * step;
          const e = cost(T);
          if (e < cur) { cur = e; C = T; moved = true; }
        }
      if (!moved) break;
    }
  }
  return C;
}

// ---------------------------------------------------------------- group math (inches)

function mec(points) {
  // smallest circle around the points (Welzl, iterative)
  const P = points.map((p) => [p.x, p.y]);
  for (let i = P.length - 1; i > 0; i--) { const j = Math.floor(((i * 2654435761) % 4294967296) / 4294967296 * (i + 1)); [P[i], P[j]] = [P[j], P[i]]; }
  const circ2 = (a, b) => ({ x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, r: Math.hypot(a[0] - b[0], a[1] - b[1]) / 2 });
  const circ3 = (a, b, c) => {
    const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    if (Math.abs(d) < 1e-12) {
      const cs = [circ2(a, b), circ2(a, c), circ2(b, c)];
      return cs.reduce((m, x) => (x.r > m.r ? x : m));
    }
    const A = a[0] ** 2 + a[1] ** 2, B = b[0] ** 2 + b[1] ** 2, Cc = c[0] ** 2 + c[1] ** 2;
    const x = (A * (b[1] - c[1]) + B * (c[1] - a[1]) + Cc * (a[1] - b[1])) / d;
    const y = (A * (c[0] - b[0]) + B * (a[0] - c[0]) + Cc * (b[0] - a[0])) / d;
    return { x, y, r: Math.hypot(a[0] - x, a[1] - y) };
  };
  const inside = (c, p) => Math.hypot(p[0] - c.x, p[1] - c.y) <= c.r + 1e-9;
  if (!P.length) return { x: 0, y: 0, r: 0 };
  let c = { x: P[0][0], y: P[0][1], r: 0 };
  for (let i = 1; i < P.length; i++) {
    if (inside(c, P[i])) continue;
    c = { x: P[i][0], y: P[i][1], r: 0 };
    for (let j = 0; j < i; j++) {
      if (inside(c, P[j])) continue;
      c = circ2(P[i], P[j]);
      for (let k = 0; k < j; k++) if (!inside(c, P[k])) c = circ3(P[i], P[j], P[k]);
    }
  }
  return c;
}

// shots: [{x, y}] in inches. holeDiaIn: diameter of one hole on the paper.
export function groupMetrics(shots, holeDiaIn) {
  const n = shots.length;
  const rh = holeDiaIn / 2;
  if (!n) return { n: 0 };
  let es = 0, pair = null;
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const d = Math.hypot(shots[i].x - shots[j].x, shots[i].y - shots[j].y);
      if (d > es) { es = d; pair = [i, j]; }
    }
  const cx = shots.reduce((s, p) => s + p.x, 0) / n, cy = shots.reduce((s, p) => s + p.y, 0) / n;
  const meanRadius = shots.reduce((s, p) => s + Math.hypot(p.x - cx, p.y - cy), 0) / n;
  const c = mec(shots);
  const dimeR = COINS.dime.diaIn / 2, quarterR = COINS.quarter.diaIn / 2;
  return {
    n,
    spreadIn: es, // center to center
    outsideIn: n ? es + holeDiaIn : 0, // edge to edge
    pair,
    center: { x: cx, y: cy },
    meanRadiusIn: meanRadius,
    circle: c,
    // Dime club: a dime covers every hole completely.
    dime: { pass: c.r + rh <= dimeR + 1e-9, marginIn: dimeR - (c.r + rh) },
    // Merit badge: a quarter touches every hole.
    quarter: { pass: c.r <= quarterR + rh + 1e-9, marginIn: quarterR + rh - c.r },
  };
}

// ---------------------------------------------------------------- the whole thing

/**
 * img: full-resolution photo {width, height, data}
 * opts: {
 *   caliberIn: nominal bullet diameter (in),
 *   holeFactor: hole on paper ÷ bullet diameter (default 1),
 *   shotsPerGroup: expected shots per group (default 5),
 *   sheet: {w, h} in inches if the sheet size is known, else null,
 *   corners: optional [[x,y] x4] (TL, TR, BR, BL) to skip auto sheet finding,
 *   ppi: working resolution of the squared-up image (default 120)
 * }
 */
export function analyze(img, opts) {
  const caliberIn = opts.caliberIn;
  const holeIn = caliberIn * (opts.holeFactor || 1);
  const perGroup = opts.shotsPerGroup || 5;
  const sheet = opts.sheet && opts.sheet.w > 0 && opts.sheet.h > 0 ? opts.sheet : null;
  const warnings = [];

  const found = findSheet(img);
  const colors = { paper: found.paper, backer: found.backer };
  let corners = opts.corners || (found.ok ? found.corners : null);
  if (!opts.corners) warnings.push(...found.warnings);
  if (!corners) return { ok: false, stage: "sheet", warnings, colors };

  // size of the squared-up image
  const sl = sideLengths(corners);
  let aspect; // width ÷ height of the sheet
  if (sheet) {
    const landscape = sl.w > sl.h;
    const long = Math.max(sheet.w, sheet.h), short = Math.min(sheet.w, sheet.h);
    aspect = landscape ? long / short : short / long;
  } else aspect = sl.w / sl.h;
  // work at about opts.ppi pixels per inch; without a sheet size, guess the scale from the photo size
  const targetPpi = opts.ppi || 120;
  let outW, outH;
  const sizeFor = (asp) => {
    if (sheet) {
      const wIn = asp >= 1 ? Math.max(sheet.w, sheet.h) : Math.min(sheet.w, sheet.h);
      outW = Math.round(wIn * targetPpi); outH = Math.round(outW / asp);
    } else {
      const longPx = Math.min(1800, Math.max(sl.w, sl.h));
      if (asp >= 1) { outW = Math.round(longPx); outH = Math.round(longPx / asp); }
      else { outH = Math.round(longPx); outW = Math.round(longPx * asp); }
    }
  };
  sizeFor(aspect);
  let rect = warp(img, corners, outW, outH);
  let det = holeBlobs(rect, colors.backer, colors.paper);
  let sheetPpi = sheet ? outW / (aspect >= 1 ? Math.max(sheet.w, sheet.h) : Math.min(sheet.w, sheet.h)) : null;
  let singles = singleHoles(det.blobs, sheetPpi ? holeIn * sheetPpi : null);

  // Without a known sheet size the squared-up image can be a little stretched.
  // Round holes tell us by how much: fix the stretch and redo.
  if (!sheet && singles.length >= 2) {
    const s = median(singles.map((b) => Math.sqrt(b.syy / b.sxx)));
    if (Math.abs(s - 1) > 0.008 && Math.abs(s - 1) < 0.35) {
      aspect = aspect * s;
      sizeFor(aspect);
      rect = warp(img, corners, outW, outH);
      det = holeBlobs(rect, colors.backer, colors.paper);
      singles = singleHoles(det.blobs, null);
    }
  }

  // Scale
  const holePpi = singles.length ? median(singles.map((b) => b.eqDia)) / holeIn : null;
  // the usual scale: clean holes, or the sheet size when holes are torn together
  let basePpi = null, baseSource = null;
  // The sheet size is geometry, so when holes and sheet disagree by more than 6% the sheet wins.
  const holesAgree = !sheetPpi || !holePpi || Math.abs(holePpi - sheetPpi) / sheetPpi <= 0.06;
  if (holePpi && (singles.length >= 3 || !sheetPpi) && holesAgree) { basePpi = holePpi; baseSource = "holes"; }
  else if (sheetPpi) { basePpi = sheetPpi; baseSource = "sheet"; }
  // a coin on the paper (or beside it), measured in the same squared-up plane as the sheet
  let coin = null, Hcur = homography([[0, 0], [outW, 0], [outW, outH], [0, outH]], corners), rounded = null;
  let bg = localPaperY(rect);
  if (opts.coin && COIN_SIZES[opts.coin]) {
    const dia = COIN_SIZES[opts.coin];
    const guess = sheetPpi || null; // hole sizes are too rough on real photos to guess the coin size from
    let ce = findCoinEllipse(rect, colors, bg, dia, guess);
    let closeUp = false;
    if (!ce && guess) {
      // Not the size the sheet says: a close-up, where the "sheet" found is
      // just the part of the paper in the photo. Look for a coin of any size.
      ce = findCoinEllipse(rect, colors, bg, dia, null);
      if (ce && Math.abs((2 * ce.r) / dia - guess) / guess > 0.25) closeUp = true;
      else ce = null;
    }
    // A coin that looks oval means the squared-up picture is still stretched a
    // little (sheet edge hidden, wrong sheet size, a close-up taken at an angle).
    // Stretch the picture back so the coin is round, and measure again.
    if (ce && ce.a / ce.b > 1.012) {
      const { A, Ai } = roundingMap(ce);
      const W0 = rect.width, H0 = rect.height;
      const mapF = ([x, y]) => [A[0] * (x - ce.cx) + A[1] * (y - ce.cy) + ce.cx, A[2] * (x - ce.cx) + A[3] * (y - ce.cy) + ce.cy];
      const cs = [[0, 0], [W0, 0], [W0, H0], [0, H0]].map(mapF);
      const ox = Math.min(...cs.map((c) => c[0])), oy = Math.min(...cs.map((c) => c[1]));
      const W1 = Math.round(Math.max(...cs.map((c) => c[0])) - ox), H1 = Math.round(Math.max(...cs.map((c) => c[1])) - oy);
      if (W1 * H1 < 9e6) {
        // new pixel (u, v) -> old squared-up pixel -> photo
        const tx = ox - ce.cx, ty = oy - ce.cy;
        const Minv = [Ai[0], Ai[1], Ai[0] * tx + Ai[1] * ty + ce.cx, Ai[2], Ai[3], Ai[2] * tx + Ai[3] * ty + ce.cy, 0, 0, 1];
        const pr = colors.paper[2] + colors.paper[0], pb = colors.paper[1] + colors.paper[0];
        const pg = (colors.paper[0] - 0.299 * pr - 0.114 * pb) / 0.587;
        const paperRGB = [pr, pg, pb];
        const fill = (u, v) => {
          const x = Minv[0] * u + Minv[1] * v + Minv[2], y = Minv[3] * u + Minv[4] * v + Minv[5];
          return x < 0 || y < 0 || x > W0 || y > H0 ? paperRGB : null;
        };
        const Hn = mul3(Hcur, Minv);
        const { w: sw, h: shh } = sideLengths(corners);
        const ss = Math.max(sw / outW, shh / outH) > 1.6 ? 2 : 1;
        const r2 = warpH(img, Hn, W1, H1, ss, fill);
        const bg2 = localPaperY(r2);
        const ncx = ce.cx - ox, ncy = ce.cy - oy;
        const ce2 = findCoinEllipse(r2, colors, bg2, dia, (2 * ce.r) / dia, (x, y) => Math.hypot(x - ncx, y - ncy) > ce.r * 0.5);
        if (ce2 && ce2.a / ce2.b < ce.a / ce.b) {
          rounded = { was: ce.a / ce.b };
          rect = r2; bg = bg2; Hcur = Hn; ce = ce2; outW = W1; outH = H1;
          det = holeBlobs(rect, colors.backer, colors.paper);
          singles = singleHoles(det.blobs, sheetPpi ? holeIn * sheetPpi : null);
        }
      }
    }
    if (ce) {
      const outline = [];
      for (let i = 0; i < 48; i++) {
        const t = (i / 48) * Math.PI * 2;
        outline.push(applyH(Hcur, ce.cx + ce.r * Math.cos(t), ce.cy + ce.r * Math.sin(t)));
      }
      coin = { ppi: (2 * ce.r) / dia, dPx: 2 * ce.r, rms: ce.rms, outline, onPaper: true, rect: { x: ce.cx, y: ce.cy, r: ce.r }, oval: ce.a / ce.b, rounded };
    } else coin = measureCoin(img, corners, colors, outW, outH, dia);
    if (coin && closeUp) {
      sheetPpi = null; coin.closeUp = true;
      if (baseSource === "sheet") { basePpi = null; baseSource = null; }
    }
    if (coin) {
      coin.type = opts.coin;
      if (basePpi && baseSource === "holes" && singles.length >= 3) {
        coin.diffPct = ((coin.ppi - basePpi) / basePpi) * 100;
        if (Math.abs(coin.diffPct) > 12 && Math.abs(coin.diffPct) < 40) // farther off than that, the "holes" were not clean holes
          warnings.push(`The coin measures ${Math.abs(coin.diffPct).toFixed(0)}% off from the holes. Is it really a ${opts.coin}, lying flat on the paper?`);
      } else if (sheetPpi && !rounded) {
        coin.diffPct = ((coin.ppi - sheetPpi) / sheetPpi) * 100;
        if (Math.abs(coin.diffPct) > 15)
          warnings.push(`The coin measures ${Math.abs(coin.diffPct).toFixed(0)}% off from the sheet size. Is it really a ${opts.coin}, and is the sheet size right?`);
      }
    } else warnings.push(`No ${opts.coin} found. Lay it flat on a blank part of the paper, away from the bullseyes and holes, and keep it in the photo.`);
  }
  let ppi = null, scaleSource = null;
  if (opts.forcePpi) { ppi = opts.forcePpi; scaleSource = "manual"; }
  else if (opts.scaleFrom === "coin" && coin) { ppi = coin.ppi; scaleSource = "coin"; }
  else if (basePpi) { ppi = basePpi; scaleSource = baseSource; }
  else if (coin) { ppi = coin.ppi; scaleSource = "coin"; }
  if (holePpi && sheetPpi && !opts.forcePpi) {
    const diff = Math.abs(holePpi - sheetPpi) / sheetPpi;
    if (diff > 0.06)
      warnings.push(`Hole size and sheet size disagree on the scale by ${(diff * 100).toFixed(0)}%, so the sheet size is used. Check the caliber and the sheet size.`);
  }
  if (!ppi) {
    warnings.push("No clean single hole to set the scale from. Pick the sheet size or set the scale by hand.");
    return { ok: true, stage: "scale", rect, corners, colors, warnings, groups: [], ppi: null, scaleSource: null, holeIn, singles: 0, coin, basePpi, baseSource };
  }
  if (scaleSource === "holes" && singles.length < 3 && !coin)
    warnings.push(`Scale is from ${singles.length} clean hole${singles.length === 1 ? "" : "s"}. Check it against a known size if you can.`);

  // Shots: one per clean hole, more where holes are torn together.
  const rPx = (holeIn * ppi) / 2;
  const singleArea = Math.PI * rPx * rPx;
  const maxBlob = singleArea * 40;
  // Bullseyes first (solid ones are cut out of the hole picture), then holes:
  // where the bench shows through (its color, or dark shadow under the paper).
  const fb = findBulls(rect, colors, ppi, det.mask, bg);
  const notCoin = (u) => !(coin && coin.rect && Math.hypot(u.x - coin.rect.x, u.y - coin.rect.y) < coin.rect.r + u.r * 0.5); // the coin is not a bullseye
  const bulls = fb.filter(notCoin);
  const dark = darkHoleMask(rect, colors, bg, rPx, coin && coin.rect, fb.solids.filter(notCoin));
  const both = new Uint8Array(det.w * det.h);
  // the bench-color test only works when the bench and the paper differ
  const useBacker = cdist(colors.paper, colors.backer) > 40;
  for (let i = 0; i < both.length; i++) both[i] = dark[i] | (useBacker ? det.mask[i] : 0);
  if (coin && coin.rect) { // nothing under the coin is a hole
    const { x, y, r } = coin.rect, R = r * 1.22 + 3; // and its shadow
    for (let yy = Math.max(0, Math.floor(y - R)); yy <= Math.min(det.h - 1, y + R); yy++)
      for (let xx = Math.max(0, Math.floor(x - R)); xx <= Math.min(det.w - 1, x + R); xx++)
        if ((xx + 0.5 - x) ** 2 + (yy + 0.5 - y) ** 2 <= R * R) both[yy * det.w + xx] = 0;
  }
  const blobs = blobsFromMask(both, det.w, det.h);
  // holes are hole-sized and not thin lines of print
  // holes are hole-sized, not thin lines of print, and not along the sheet's edge (shadows, curl, tape)
  const edge = Math.round(Math.min(det.w, det.h) * 0.012) + 2;
  const holes = blobs.filter((b) => b.area > singleArea * 0.3 && b.area < maxBlob && b.semiMinor > rPx * 0.45 &&
    b.minX > edge && b.minY > edge && b.maxX < det.w - 1 - edge && b.maxY < det.h - 1 - edge);
  const byRoot = new Map();
  const loose = [];
  if (bulls.length >= 2) {
    for (const b of holes) {
      let bi = -1, bd = Infinity;
      bulls.forEach((u, i) => { const d = Math.hypot(b.cx - u.x, b.cy - u.y); if (d < bd) { bd = d; bi = i; } });
      const reach = Math.max(bulls[bi].r * 1.6, bulls[bi].r + 1.0 * ppi);
      if (bd <= reach) { const key = "bull" + bi; if (!byRoot.has(key)) byRoot.set(key, []); byRoot.get(key).push(b); }
      else loose.push(b);
    }
  } else loose.push(...holes);
  // leftover holes: group those within 1.25" of each other (edge to edge)
  const gap = 1.25 * ppi;
  const parent = loose.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < loose.length; i++)
    for (let j = i + 1; j < loose.length; j++) {
      const a = loose[i], b = loose[j];
      const dx = Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX));
      const dy = Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY));
      if (Math.hypot(dx, dy) < gap) parent[find(i)] = find(j);
    }
  loose.forEach((b, i) => { const r = "loose" + find(i); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(b); });

  const groups = [];
  for (const [key, members] of byRoot.entries()) {
    // how many shots in each hole: at least one each, the rest go where the
    // torn area is biggest compared with the shots already given to it
    const k = members.map(() => 1);
    const est = members.map((b) => b.area / singleArea);
    let total = members.length;
    const want = Math.max(total, perGroup);
    // extra shots only go into holes that are clearly torn together (bigger than one hole)
    const room = want - total;
    for (let t = 0; t < room; t++) {
      let bi = -1, bv = -Infinity;
      // a group short of its shots: a hole that is too big, or stretched out of round, hides another shot
      members.forEach((b, i) => { const v = est[i] / k[i]; const torn = est[i] > 1.25 || (est[i] > 1.08 && b.ratio < 0.8); if (v > bv && torn && est[i] > k[i] * 0.45) { bv = v; bi = i; } });
      if (bi < 0) break;
      k[bi]++; total++;
    }
    const shots = [];
    members.forEach((b, i) => {
      if (k[i] === 1 && b.ratio > 0.7) shots.push({ x: b.cx, y: b.cy, auto: true });
      else for (const c of fitCircles(b, k[i], rPx, det.w)) shots.push({ x: c[0], y: c[1], auto: true });
    });
    const bull = key.startsWith("bull") ? bulls[+key.slice(4)] : null;
    groups.push({ shots, holes: members.length, likelyShots: total, bull: bull ? { x: bull.x, y: bull.y, r: bull.r } : null });
  }
  // reading order: top to bottom, left to right (rows within half an inch count as one row)
  const at = (g) => (g.bull ? [g.bull.x, g.bull.y] : [g.shots.reduce((t, p) => t + p.x, 0) / g.shots.length, g.shots.reduce((t, p) => t + p.y, 0) / g.shots.length]);
  groups.sort((a, b) => { const [ax, ay] = at(a), [bx, by] = at(b); return Math.abs(ay - by) > 0.5 * ppi ? ay - by : ax - bx; });
  for (const g of groups) if (g.shots.length !== perGroup && g.shots.length > 1)
    g.note = `Found ${g.shots.length} shots here, expected ${perGroup}. Check the markers.`;
  // A close-up scaled by the coin doesn't need the whole sheet, but the angle matters more.
  if (scaleSource === "coin" && !opts.corners && warnings.some((x) => /runs off the edge|look alike/.test(x))) {
    for (let i = warnings.length - 1; i >= 0; i--) if (/runs off the edge|look alike/.test(warnings[i])) warnings.splice(i, 1);
    if (!sheet || coin.closeUp) warnings.push(`Close-up: the ${opts.coin} sets the scale. Hold the phone flat over the paper with the ${opts.coin} close to the group.`);
  }

  return {
    ok: true, stage: "done", rect, corners, colors, warnings, groups, ppi, scaleSource,
    holePpi, sheetPpi, holeIn, singles: singles.length, rPx, bulls: bulls.length, bullList: bulls, coin, basePpi, baseSource,
  };
}

// Printed bullseyes: round dark marks (solid black centers or ring sets)
// between 0.3" and 4" across. Holes inside the black count as part of it, and
// rings that share a center are treated as one bullseye.
function findBulls(rect, colors, ppi, holeMask, bg) {
  const { width: w, height: h, data } = rect;
  const mask = new Uint8Array(w * h);
  for (let i = 0, q = 0; i < w * h; i++, q += 4) {
    const y = 0.299 * data[q] + 0.587 * data[q + 1] + 0.114 * data[q + 2];
    if (y < (bg ? bg[i] * 0.5 : colors.paper[0] * 0.5)) mask[i] = 2; // printed ink
    else if (holeMask[i]) mask[i] = 1; // a hole inside the print
  }
  const cands = [];
  for (const c of labelMask(mask, w, h, 30)) {
    const bw = c.maxX - c.minX + 1, bh = c.maxY - c.minY + 1, d = Math.max(bw, bh);
    if (d < 0.3 * ppi || d > 6 * ppi) continue;
    const n = c.px.length;
    let ink = 0; for (const q of c.px) if (mask[q] === 2) ink++;
    if (ink < 0.6 * n) continue; // mostly printed ink, so a cluster of holes isn't mistaken for a bullseye
    if (n >= 0.08 * d * d) {
      // solid: fit a circle to the outer edge, ignoring holes torn into it
      let cx = (c.minX + c.maxX + 1) / 2, cy = (c.minY + c.maxY + 1) / 2;
      const far = new Array(72).fill(null);
      for (const q of c.px) {
        const x = (q % w) + 0.5, y = ((q / w) | 0) + 0.5;
        const k = Math.floor(((Math.atan2(y - cy, x - cx) + Math.PI) / (2 * Math.PI)) * 72) % 72;
        const r = Math.hypot(x - cx, y - cy);
        if (!far[k] || r > far[k][2]) far[k] = [x, y, r];
      }
      const pts = far.filter(Boolean).map((f) => [f[0], f[1]]);
      const fc = robustCircle(pts, 0.05);
      if (!fc || fc.inliers < 0.45 || fc.cover < 0.5) continue;
      if (fc.r * 2 < 0.3 * ppi || fc.r * 2 > 4.5 * ppi) continue;
      // the disk is mostly dark
      let inside = 0, dark = 0;
      for (let y = Math.floor(fc.cy - fc.r); y <= fc.cy + fc.r; y += 2)
        for (let x = Math.floor(fc.cx - fc.r); x <= fc.cx + fc.r; x += 2) {
          if (x < 0 || y < 0 || x >= w || y >= h || (x + 0.5 - fc.cx) ** 2 + (y + 0.5 - fc.cy) ** 2 > fc.r * fc.r) continue;
          inside++; if (mask[y * w + x]) dark++;
        }
      if (!inside) continue;
      const solid = dark / inside > 0.85;
      if (dark / inside < 0.25) continue;
      cands.push({ x: fc.cx, y: fc.cy, r: fc.r, solid });
    } else {
      // a printed ring (outline circle): its pixels lie on one circle
      if (Math.min(bw, bh) / d < 0.8) continue;
      const pts = [];
      for (let i = 0; i < c.px.length; i += Math.max(1, Math.floor(c.px.length / 1500))) { const q = c.px[i]; pts.push([(q % w) + 0.5, ((q / w) | 0) + 0.5]); }
      const fc = robustCircle(pts, 0.03);
      if (!fc || fc.inliers < 0.7 || fc.cover < 0.75) continue;
      cands.push({ x: fc.cx, y: fc.cy, r: fc.r, solid: false });
    }
  }
  // Bullseyes never sit inside one another, so anything inside a bigger one is
  // part of it: its inner rings, or a piece of black cut off by torn paper.
  cands.sort((a, b) => b.r - a.r);
  const bulls = [];
  for (const c of cands) if (!bulls.some((u) => Math.hypot(u.x - c.x, u.y - c.y) < u.r)) bulls.push(c);
  // Solid black centers, also inside ring sets (A-17): from each bullseye's
  // center, the black runs out to the radius where the dark stops being solid.
  const solids = [];
  for (const u of bulls) {
    const maxR = Math.ceil(u.r), cnt = new Int32Array(maxR + 2), drk = new Int32Array(maxR + 2);
    for (let y = Math.max(0, Math.floor(u.y - maxR)); y <= Math.min(h - 1, u.y + maxR); y++)
      for (let x = Math.max(0, Math.floor(u.x - maxR)); x <= Math.min(w - 1, u.x + maxR); x++) {
        const r = Math.round(Math.hypot(x + 0.5 - u.x, y + 0.5 - u.y));
        if (r > maxR) continue;
        cnt[r]++; if (mask[y * w + x]) drk[r]++;
      }
    // the black ends where the dark stays thin for a stretch (the white gap
    // before the rings); holes punched through the black only dip it briefly
    const run = Math.max(3, Math.round(0.06 * ppi));
    let R = 0, low = 0;
    for (let r = 0; r <= maxR; r++) {
      if (cnt[r] && drk[r] / cnt[r] < 0.5) { if (++low >= run) break; }
      else { low = 0; R = r; }
    }
    if (R >= 0.12 * ppi) solids.push({ x: u.x, y: u.y, r: R + 0.5, solid: true });
  }
  bulls.solids = solids;
  return bulls;
}

// Convert a group's markers (rectified pixels) to inches and measure.
export function measureGroup(shotsPx, ppi, holeIn) {
  return groupMetrics(shotsPx.map((s) => ({ x: s.x / ppi, y: s.y / ppi })), holeIn);
}


// ---------------------------------------------------------------- coin on the board

// Finds a round, non-board object beside the sheet (not touching it), traces
// its edge in the full photo, maps the edge into the squared-up sheet plane and
// fits a circle there. Returns { ppi, dPx, rms, outline } or null.
function measureCoin(img, corners, colors, outW, outH, diaIn) {
  const { img: sm, k } = downscale(img, 900);
  const { width: w, height: h, data } = sm;
  const T = cdist(colors.paper, colors.backer) * 0.5;
  const mask = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) if (cdist(ycc(data[p], data[p + 1], data[p + 2]), colors.backer) > T) mask[i] = 1;
  const quad = corners.map((c) => [c[0] * k, c[1] * k]);
  const inside = (x, y) => { // point in the sheet outline
    let c = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const [xi, yi] = quad[i], [xj, yj] = quad[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  const label = new Int32Array(w * h).fill(-1), stack = new Int32Array(w * h);
  let best = null;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i] !== -1) continue;
    let sp = 0, n = 0, sx = 0, sy = 0, minX = w, maxX = 0, minY = h, maxY = 0;
    const px = [];
    stack[sp++] = i; label[i] = 1;
    while (sp) {
      const q = stack[--sp], x = q % w, y = (q / w) | 0;
      n++; sx += x; sy += y; px.push(q);
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && mask[q - 1] && label[q - 1] === -1) { label[q - 1] = 1; stack[sp++] = q - 1; }
      if (x < w - 1 && mask[q + 1] && label[q + 1] === -1) { label[q + 1] = 1; stack[sp++] = q + 1; }
      if (y > 0 && mask[q - w] && label[q - w] === -1) { label[q - w] = 1; stack[sp++] = q - w; }
      if (y < h - 1 && mask[q + w] && label[q + w] === -1) { label[q + w] = 1; stack[sp++] = q + w; }
    }
    if (n < 80 || n > w * h * 0.06) continue;
    if (minX <= 1 || minY <= 1 || maxX >= w - 2 || maxY >= h - 2) continue; // cut off by the photo edge
    const cx = sx / n, cy = sy / n;
    if (inside(cx, cy)) continue; // on the sheet: a hole, print, or the sheet itself
    let xx = 0, yy = 0, xy = 0;
    for (const q of px) { const dx = (q % w) - cx, dy = ((q / w) | 0) - cy; xx += dx * dx; yy += dy * dy; xy += dx * dy; }
    xx /= n; yy /= n; xy /= n;
    const tr = xx + yy, det = xx * yy - xy * xy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const a = 2 * Math.sqrt(tr / 2 + disc), b = 2 * Math.sqrt(Math.max(1e-6, tr / 2 - disc));
    const fill = n / (Math.PI * a * b);
    if (fill < 0.9 || fill > 1.1 || b / a < 0.45) continue; // a solid round (or tilted-round) shape
    if (!best || n > best.n) best = { n, cx, cy, minX, maxX, minY, maxY };
  }
  if (!best) return null;

  // trace the edge in the full-resolution photo
  const pad = 6 / k;
  const x0 = Math.max(0, Math.floor(best.minX / k - pad)), x1 = Math.min(img.width - 1, Math.ceil((best.maxX + 1) / k + pad));
  const y0 = Math.max(0, Math.floor(best.minY / k - pad)), y1 = Math.min(img.height - 1, Math.ceil((best.maxY + 1) / k + pad));
  const gw = x1 - x0 + 1, gh = y1 - y0 + 1, W = img.width, D = img.data;
  const m = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++)
    for (let x = 0; x < gw; x++) {
      const p = ((y + y0) * W + (x + x0)) * 4;
      if (cdist(ycc(D[p], D[p + 1], D[p + 2]), colors.backer) > T) m[y * gw + x] = 1;
    }
  // keep only the coin's own region (the one under its center)
  const seed = Math.round(best.cy / k - y0) * gw + Math.round(best.cx / k - x0);
  if (!m[seed]) return null;
  const keep = new Uint8Array(gw * gh), st = [seed];
  keep[seed] = 1;
  while (st.length) {
    const q = st.pop(), x = q % gw, y = (q / gw) | 0;
    for (const nq of [x > 0 ? q - 1 : -1, x < gw - 1 ? q + 1 : -1, y > 0 ? q - gw : -1, y < gh - 1 ? q + gw : -1])
      if (nq >= 0 && m[nq] && !keep[nq]) { keep[nq] = 1; st.push(nq); }
  }
  // edge pixels of the coin
  const pcx = best.cx / k, pcy = best.cy / k;
  const edge = [];
  for (let y = 0; y < gh; y++)
    for (let x = 0; x < gw; x++) {
      const q = y * gw + x;
      if (!keep[q]) continue;
      if (x === 0 || y === 0 || x === gw - 1 || y === gh - 1 || !keep[q - 1] || !keep[q + 1] || !keep[q - gw] || !keep[q + gw]) {
        let X = x + x0 + 0.5, Y = y + y0 + 0.5;
        const dx = X - pcx, dy = Y - pcy, L = Math.hypot(dx, dy) || 1;
        X += (0.5 * dx) / L; Y += (0.5 * dy) / L; // from pixel center out to the pixel's edge
        edge.push([X, Y, L]);
      }
    }
  if (edge.length < 30) return null;
  // inner edges (around glare or lettering) sit well inside the rim; drop them
  const far = median(edge.map((e) => e[2]));
  const rim = edge.filter((e) => e[2] > far * 0.8);

  // map the rim into the squared-up sheet and fit a circle (least squares)
  const H = homography(corners, [[0, 0], [outW, 0], [outW, outH], [0, outH]]);
  const pts = rim.map(([x, y]) => applyH(H, x, y));
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sz = 0, sxz = 0, syz = 0;
  for (const [x, y] of pts) { const z = x * x + y * y; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sz += z; sxz += x * z; syz += y * z; }
  const n = pts.length;
  const sol = solve([[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]], [-sxz, -syz, -sz]);
  if (!sol) return null;
  const [Dc, Ec, Fc] = sol, ccx = -Dc / 2, ccy = -Ec / 2, r = Math.sqrt(Math.max(0, ccx * ccx + ccy * ccy - Fc));
  let ss = 0;
  for (const [x, y] of pts) ss += (Math.hypot(x - ccx, y - ccy) - r) ** 2;
  const rms = Math.sqrt(ss / n);
  if (!(r > 3) || rms / r > 0.04) return null; // not a clean circle: touching something, or not a coin
  // outline back in the photo, for showing the instructor what was found
  const Hb = homography([[0, 0], [outW, 0], [outW, outH], [0, outH]], corners);
  const outline = [];
  for (let i = 0; i < 48; i++) { const t = (i / 48) * Math.PI * 2; outline.push(applyH(Hb, ccx + r * Math.cos(t), ccy + r * Math.sin(t))); }
  return { ppi: (2 * r) / diaIn, dPx: 2 * r, rms, outline, photo: { x: pcx, y: pcy } };
}


// A coin lying on the paper. In the squared-up sheet it is a true circle: a
// gray patch (darker than paper, lighter than print, no color) of about the
// expected size. Its edge is then traced along 180 lines out from its center
// and a circle fitted to the edge. Returns { ppi, dPx, rms, outline, onPaper } or null.
function measureCoinOnPaper(rect, colors, holeMask, corners, diaIn, ppiGuess) {
  const { width: w, height: h, data } = rect;
  const pY = colors.paper[0];
  const Y = new Float32Array(w * h);
  const g = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const c = ycc(data[p], data[p + 1], data[p + 2]);
    Y[i] = c[0];
    // darker than paper, lighter than print. No color test: phone white balance
    // can make a quarter look gray, blue or copper, and close to the wood color.
    if (c[0] > 0.28 * pY && c[0] < 0.88 * pY) g[i] = 1;
  }
  // shave two pixels off every edge so thin gray print edges disappear
  let cur = g;
  for (let k = 0; k < 2; k++) {
    const nx = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (cur[i] && cur[i - 1] && cur[i + 1] && cur[i - w] && cur[i + w]) nx[i] = 1;
      }
    cur = nx;
  }
  const want = ppiGuess ? diaIn * ppiGuess : null; // expected diameter in pixels
  const label = new Int32Array(w * h).fill(-1), stack = new Int32Array(w * h);
  let best = null;
  for (let i = 0; i < w * h; i++) {
    if (!cur[i] || label[i] !== -1) continue;
    let sp = 0, n = 0, minX = w, maxX = 0, minY = h, maxY = 0;
    stack[sp++] = i; label[i] = 1;
    while (sp) {
      const q = stack[--sp], x = q % w, y = (q / w) | 0;
      n++;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (cur[q - 1] && label[q - 1] === -1) { label[q - 1] = 1; stack[sp++] = q - 1; }
      if (cur[q + 1] && label[q + 1] === -1) { label[q + 1] = 1; stack[sp++] = q + 1; }
      if (cur[q - w] && label[q - w] === -1) { label[q - w] = 1; stack[sp++] = q - w; }
      if (cur[q + w] && label[q + w] === -1) { label[q + w] = 1; stack[sp++] = q + w; }
    }
    const bw = maxX - minX + 1, bh = maxY - minY + 1, d = Math.max(bw, bh) + 4;
    if (d < 24 || d > Math.min(w, h) * 0.35) continue;
    if (Math.abs(bw - bh) > 0.2 * d) continue; // round
    if (n < 0.45 * Math.PI * (d / 2) ** 2) continue; // mostly filled (glare can leave gaps)
    if (want && (d < want * 0.7 || d > want * 1.3)) continue;
    const score = want ? -Math.abs(d - want) : d;
    if (!best || score > best.score) best = { score, cx: (minX + maxX + 1) / 2, cy: (minY + maxY + 1) / 2, r: d / 2 };
  }
  if (!best) return null;

  // trace the edge: along each line out from the center, the spot where it turns from coin-gray to paper-white
  const at = (x, y) => {
    if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) return null;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
    return Y[i] * (1 - fx) * (1 - fy) + Y[i + 1] * fx * (1 - fy) + Y[i + w] * (1 - fx) * fy + Y[i + w + 1] * fx * fy;
  };
  const fit = (pts) => {
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sz = 0, sxz = 0, syz = 0;
    for (const [x, y] of pts) { const z = x * x + y * y; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sz += z; sxz += x * z; syz += y * z; }
    const sol = solve([[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, pts.length]], [-sxz, -syz, -sz]);
    if (!sol) return null;
    const cx = -sol[0] / 2, cy = -sol[1] / 2;
    return { cx, cy, r: Math.sqrt(Math.max(0, cx * cx + cy * cy - sol[2])) };
  };
  let c = { cx: best.cx, cy: best.cy, r: best.r }, pts = [];
  for (let pass = 0; pass < 2; pass++) {
    pts = [];
    const step = 0.25;
    for (let a = 0; a < 180; a++) {
      const th = (a / 180) * Math.PI * 2, ux = Math.cos(th), uy = Math.sin(th);
      let bestG = 0, bestT = null, prev = null, prevG = 0, prevPrevG = 0;
      const prof = [];
      for (let t = c.r * 0.75; t <= c.r * 1.25; t += step) prof.push([t, at(c.cx + ux * t, c.cy + uy * t)]);
      if (prof.some((q) => q[1] == null)) continue;
      for (let k = 2; k < prof.length - 2; k++) {
        const gr = (prof[k + 2][1] - prof[k - 2][1]) / (4 * step); // brighter going outward
        if (gr > bestG) { bestG = gr; bestT = k; }
      }
      if (bestT == null || bestG < pY * 0.04) continue; // no clear edge on this line (print or glare)
      // sub-pixel: parabola through the gradient around the peak
      const gAt = (k) => (prof[k + 2][1] - prof[k - 2][1]) / (4 * step);
      let off = 0;
      if (bestT > 2 && bestT < prof.length - 3) { const g0 = gAt(bestT - 1), g1 = gAt(bestT), g2 = gAt(bestT + 1), den = g0 - 2 * g1 + g2; if (den < 0) off = (0.5 * (g0 - g2)) / den; }
      const tt = prof[bestT][0] + off * step;
      pts.push([c.cx + ux * tt, c.cy + uy * tt]);
    }
    if (pts.length < 60) return null;
    let f = fit(pts);
    if (!f) return null;
    // drop edge points that disagree (a print line or glare crossing the edge) and fit again
    const res = pts.map(([x, y]) => Math.abs(Math.hypot(x - f.cx, y - f.cy) - f.r));
    const lim = Math.max(1.5, 2.5 * median(res));
    pts = pts.filter((_, i) => res[i] <= lim);
    if (pts.length < 60) return null;
    f = fit(pts);
    if (!f) return null;
    c = f;
  }
  let ss = 0;
  for (const [x, y] of pts) ss += (Math.hypot(x - c.cx, y - c.cy) - c.r) ** 2;
  const rms = Math.sqrt(ss / pts.length);
  if (!(c.r > 8) || rms / c.r > 0.03) return null;
  const Hb = homography([[0, 0], [w, 0], [w, h], [0, h]], corners);
  const outline = [];
  for (let i = 0; i < 48; i++) { const t = (i / 48) * Math.PI * 2; outline.push(applyH(Hb, c.cx + c.r * Math.cos(t), c.cy + c.r * Math.sin(t))); }
  return { ppi: (2 * c.r) / diaIn, dPx: 2 * c.r, rms, outline, onPaper: true, rect: { x: c.cx, y: c.cy, r: c.r } };
}


// ---------------------------------------------------------------- real-photo helpers
//
// Bench photos show holes as dark spots (the bench in shadow under the paper),
// not as the bench color, and the paper is never evenly lit. These helpers
// judge every pixel against the paper right around it.

// Brightness of the paper near each pixel (bright end of each block, smoothed).
export function localPaperY(rect) {
  const { width: w, height: h, data } = rect;
  const B = Math.max(16, Math.round(Math.min(w, h) / 14));
  const gw = Math.ceil(w / B), gh = Math.ceil(h / B);
  const grid = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++)
    for (let gx = 0; gx < gw; gx++) {
      const v = [];
      for (let y = gy * B; y < Math.min(h, (gy + 1) * B); y += 2)
        for (let x = gx * B; x < Math.min(w, (gx + 1) * B); x += 2) {
          const p = (y * w + x) * 4;
          v.push(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
        }
      v.sort((a, b) => a - b);
      grid[gy * gw + gx] = v[Math.floor(v.length * 0.85)] || 0;
    }
  // a block filled by print or a coin reads dark: take the brighter of it and its neighbors' median
  const sm = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++)
    for (let gx = 0; gx < gw; gx++) {
      const nb = [];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = gx + dx, y = gy + dy;
        if (x >= 0 && y >= 0 && x < gw && y < gh) nb.push(grid[y * gw + x]);
      }
      sm[gy * gw + gx] = Math.max(grid[gy * gw + gx], median(nb));
    }
  const bg = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / B - 0.5)), y0 = Math.min(gh - 2, fy | 0), ty = gh > 1 ? fy - y0 : 0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / B - 0.5)), x0 = Math.min(gw - 2, fx | 0), tx = gw > 1 ? fx - x0 : 0;
      const g = (yy, xx) => sm[Math.max(0, yy) * gw + Math.max(0, xx)];
      bg[y * w + x] = gw > 1 && gh > 1
        ? g(y0, x0) * (1 - tx) * (1 - ty) + g(y0, x0 + 1) * tx * (1 - ty) + g(y0 + 1, x0) * (1 - tx) * ty + g(y0 + 1, x0 + 1) * tx * ty
        : sm[0];
    }
  }
  return bg;
}

function labelMask(mask, w, h, minN = 1) {
  const label = new Int32Array(w * h).fill(-1), stack = new Int32Array(w * h), comps = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i] !== -1) continue;
    const id = comps.length, px = [];
    let sp = 0, minX = w, maxX = 0, minY = h, maxY = 0;
    stack[sp++] = i; label[i] = id;
    while (sp) {
      const q = stack[--sp], x = q % w, y = (q / w) | 0;
      px.push(q);
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && mask[q - 1] && label[q - 1] === -1) { label[q - 1] = id; stack[sp++] = q - 1; }
      if (x < w - 1 && mask[q + 1] && label[q + 1] === -1) { label[q + 1] = id; stack[sp++] = q + 1; }
      if (y > 0 && mask[q - w] && label[q - w] === -1) { label[q - w] = id; stack[sp++] = q - w; }
      if (y < h - 1 && mask[q + w] && label[q + w] === -1) { label[q + w] = id; stack[sp++] = q + w; }
    }
    comps.push({ px, minX, maxX, minY, maxY });
  }
  return comps.filter((c) => c.px.length >= minN);
}

// Square-window erosion / dilation (separable, so fast at any size).
function morph(mask, w, h, r, dilate) {
  if (r < 1) return mask;
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const pre = new Int32Array(w + 1);
    for (let x = 0; x < w; x++) pre[x + 1] = pre[x] + (mask[row + x] ? 1 : 0);
    for (let x = 0; x < w; x++) {
      const a = Math.max(0, x - r), b = Math.min(w, x + r + 1), n = pre[b] - pre[a];
      tmp[row + x] = dilate ? (n > 0 ? 1 : 0) : (n === b - a ? 1 : 0);
    }
  }
  const pre = new Int32Array(h + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) pre[y + 1] = pre[y] + (tmp[y * w + x] ? 1 : 0);
    for (let y = 0; y < h; y++) {
      const a = Math.max(0, y - r), b = Math.min(h, y + r + 1), n = pre[b] - pre[a];
      out[y * w + x] = dilate ? (n > 0 ? 1 : 0) : (n === b - a ? 1 : 0);
    }
  }
  return out;
}

function fillHoles(mask, w, h) {
  const out = new Uint8Array(w * h).fill(1), st = [];
  const push = (i) => { if (!mask[i] && out[i]) { out[i] = 0; st.push(i); } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (st.length) {
    const q = st.pop(), x = q % w, y = (q / w) | 0;
    if (x > 0) push(q - 1); if (x < w - 1) push(q + 1); if (y > 0) push(q - w); if (y < h - 1) push(q + w);
  }
  return out;
}

function kasa(pts) {
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sz = 0, sxz = 0, syz = 0;
  for (const [x, y] of pts) { const z = x * x + y * y; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sz += z; sxz += x * z; syz += y * z; }
  const sol = solve([[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, pts.length]], [-sxz, -syz, -sz]);
  if (!sol) return null;
  const cx = -sol[0] / 2, cy = -sol[1] / 2;
  return { cx, cy, r: Math.sqrt(Math.max(0, cx * cx + cy * cy - sol[2])) };
}
// circle fit that ignores points off the circle (holes torn into a bullseye's edge)
function robustCircle(pts, tolFrac = 0.04) {
  if (pts.length < 8) return null;
  let c = kasa(pts), keep = pts;
  for (let it = 0; it < 5 && c; it++) {
    const res = pts.map(([x, y]) => Math.abs(Math.hypot(x - c.cx, y - c.cy) - c.r));
    const lim = Math.max(1.5, tolFrac * c.r, it < 2 ? 2.5 * median(res) : 0);
    keep = pts.filter((_, i) => res[i] <= lim);
    if (keep.length < 8) return null;
    c = kasa(keep);
  }
  if (!c) return null;
  const bins = new Uint8Array(36);
  for (const [x, y] of keep) bins[Math.floor(((Math.atan2(y - c.cy, x - c.cx) + Math.PI) / (2 * Math.PI)) * 36) % 36] = 1;
  return { ...c, inliers: keep.length / pts.length, cover: bins.reduce((a, b) => a + b, 0) / 36 };
}

// Ellipse through edge points: A x² + B xy + C y² + D x + E y = 1 (points centered first).
function fitEllipse(pts, c0) {
  const P = pts.map(([x, y]) => [x - c0[0], y - c0[1]]);
  const N = [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0]], v = [0, 0, 0, 0, 0];
  for (const [x, y] of P) {
    const r = [x * x, x * y, y * y, x, y];
    for (let i = 0; i < 5; i++) { v[i] += r[i]; for (let j = 0; j < 5; j++) N[i][j] += r[i] * r[j]; }
  }
  const s = solve(N, v);
  if (!s) return null;
  const [A, B, C, D, E] = s;
  const S = [[A, B / 2], [B / 2, C]];
  const det = S[0][0] * S[1][1] - S[0][1] * S[1][0];
  if (!(det > 0) || !(A > 0)) return null;
  const cx = -(S[1][1] * D - S[0][1] * E) / (2 * det), cy = -(-S[1][0] * D + S[0][0] * E) / (2 * det);
  const k = 1 + (S[0][0] * cx * cx + 2 * S[0][1] * cx * cy + S[1][1] * cy * cy);
  const M = [S[0][0] / k, S[0][1] / k, S[1][1] / k];
  const tr = M[0] + M[2], dd = M[0] * M[2] - M[1] * M[1], disc = Math.sqrt(Math.max(0, tr * tr / 4 - dd));
  const l1 = tr / 2 + disc, l2 = tr / 2 - disc;
  if (!(l2 > 0)) return null;
  const theta = 0.5 * Math.atan2(2 * M[1], M[0] - M[2]); // direction of the short axis (largest eigenvalue)
  return { cx: cx + c0[0], cy: cy + c0[1], M, a: 1 / Math.sqrt(l2), b: 1 / Math.sqrt(l1), theta };
}
function ellipseRes(e, x, y) {
  const dx = x - e.cx, dy = y - e.cy;
  const q = Math.sqrt(e.M[0] * dx * dx + 2 * e.M[1] * dx * dy + e.M[2] * dy * dy);
  return (q - 1) * Math.sqrt(e.a * e.b);
}

// A coin lying on the paper: a solid, round patch that is not paper-colored,
// about the expected size, and not flat printed ink. Its edge is traced along
// lines out from its center and an ellipse is fitted, since a wrinkled sheet
// or a slightly wrong sheet shape leaves the coin a little oval.
export function findCoinEllipse(rect, colors, bg, diaIn, ppiGuess, excl) {
  const { width: w, height: h, data } = rect;
  const pY = colors.paper[0];
  const Y = new Float32Array(w * h), m = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const c = ycc(data[p], data[p + 1], data[p + 2]);
    Y[i] = c[0];
    const ch = Math.hypot(c[1] - colors.paper[1], c[2] - colors.paper[2]);
    if (c[0] < 0.8 * bg[i] || (ch > 26 && c[0] < 0.95 * bg[i])) m[i] = 1;
  }
  let closed = morph(morph(m, w, h, 2, true), w, h, 2, false);
  // (no hole filling: a printed circle line would fill into a disk)
  // shave off thin print touching the coin (a circle line, writing)
  const ro = Math.max(2, Math.round(Math.min(w, h) * 0.006));
  closed = morph(morph(closed, w, h, ro, false), w, h, ro, true);
  const want = ppiGuess ? diaIn * ppiGuess : null;
  const cands = [];
  for (const c of labelMask(closed, w, h, 60)) {
    const bw = c.maxX - c.minX + 1, bh = c.maxY - c.minY + 1, d = Math.max(bw, bh);
    if (want ? d < want * 0.6 || d > want * 1.5 : d < Math.min(w, h) * 0.03 || d > Math.min(w, h) * 0.35) continue;
    if (Math.min(bw, bh) / d < 0.72) continue;
    // filled area: span of each row
    const lo = new Int32Array(bh).fill(1e9), hi = new Int32Array(bh).fill(-1);
    let sy = 0, sy2 = 0, sc = 0, inkN = 0;
    for (const q of c.px) {
      const x = q % w, y = ((q / w) | 0) - c.minY;
      if (x < lo[y]) lo[y] = x; if (x > hi[y]) hi[y] = x;
      sy += Y[q]; sy2 += Y[q] * Y[q];
      const p = q * 4, cc = ycc(data[p], data[p + 1], data[p + 2]), chq = Math.hypot(cc[1], cc[2]); sc += chq;
      if (Y[q] < 0.25 * pY && chq < 11) inkN++;
    }
    if (inkN > 0.5 * c.px.length) continue; // mostly flat black: a printed dot, not a coin
    let filled = 0; for (let y = 0; y < bh; y++) if (hi[y] >= 0) filled += hi[y] - lo[y] + 1;
    const fill = filled / ((Math.PI / 4) * bw * bh);
    if (fill < 0.85 || fill > 1.12) continue;
    const n = c.px.length, mean = sy / n, sd = Math.sqrt(Math.max(0, sy2 / n - mean * mean)), chroma = sc / n;
    // flat black print (a bullseye) is very dark, even and colorless; a coin is not
    if (mean < 0.22 * pY && sd < 0.08 * pY && chroma < 12) continue;
    const cx = (c.minX + c.maxX + 1) / 2, cy = (c.minY + c.maxY + 1) / 2;
    if (excl && excl(cx, cy)) continue;
    cands.push({ cx, cy, r: d / 2, d, score: want ? -Math.abs(d - want) / want : d });
  }
  cands.sort((a, b) => b.score - a.score);
  const at = (x, y) => {
    if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) return null;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
    return Y[i] * (1 - fx) * (1 - fy) + Y[i + 1] * fx * (1 - fy) + Y[i + w] * (1 - fx) * fy + Y[i + w + 1] * fx * fy;
  };
  for (const cand of cands.slice(0, 4)) {
    let e = { cx: cand.cx, cy: cand.cy, a: cand.r, b: cand.r, M: [1 / cand.r ** 2, 0, 1 / cand.r ** 2] };
    let pts = [];
    let ok = true;
    for (let pass = 0; pass < 3 && ok; pass++) {
      pts = [];
      const step = 0.25;
      for (let k = 0; k < 180; k++) {
        const th = (k / 180) * Math.PI * 2, ux = Math.cos(th), uy = Math.sin(th);
        // radius of the current ellipse in this direction
        const q = Math.sqrt(e.M[0] * ux * ux + 2 * e.M[1] * ux * uy + e.M[2] * uy * uy), re = 1 / q;
        const prof = [];
        const lo = pass ? 0.85 : 0.7, hi = pass ? 1.15 : 1.3;
        for (let t = re * lo; t <= re * hi; t += step) prof.push([t, at(e.cx + ux * t, e.cy + uy * t)]);
        if (prof.length < 8 || prof.some((v) => v[1] == null)) continue;
        let bestG = 0, bk = -1;
        for (let j = 2; j < prof.length - 2; j++) {
          const g = (prof[j + 2][1] - prof[j - 2][1]) / (4 * step);
          if (g > bestG) { bestG = g; bk = j; }
        }
        if (bk < 0 || bestG < pY * 0.03) continue;
        const gAt = (j) => (prof[j + 2][1] - prof[j - 2][1]) / (4 * step);
        let off = 0;
        if (bk > 2 && bk < prof.length - 3) { const g0 = gAt(bk - 1), g1 = gAt(bk), g2 = gAt(bk + 1), den = g0 - 2 * g1 + g2; if (den < 0) off = (0.5 * (g0 - g2)) / den; }
        const tt = prof[bk][0] + off * step;
        pts.push([e.cx + ux * tt, e.cy + uy * tt]);
      }
      if (pts.length < 80) { ok = false; break; }
      let f = fitEllipse(pts, [e.cx, e.cy]);
      if (!f) { ok = false; break; }
      for (let it = 0; it < 2; it++) {
        const res = pts.map(([x, y]) => Math.abs(ellipseRes(f, x, y)));
        const lim = Math.max(1.2, 2.5 * median(res));
        const keep = pts.filter((_, i) => res[i] <= lim);
        if (keep.length < 80) { ok = false; break; }
        pts = keep;
        f = fitEllipse(pts, [f.cx, f.cy]);
        if (!f) { ok = false; break; }
      }
      if (!ok) break;
      e = f;
    }
    if (!ok) continue;
    const r = Math.sqrt(e.a * e.b);
    let ss = 0; for (const [x, y] of pts) ss += ellipseRes(e, x, y) ** 2;
    const rms = Math.sqrt(ss / pts.length);
    if (!(r > 8) || rms / r > 0.03 || e.a / e.b > 1.4) continue;
    if (want && (2 * r < want * 0.6 || 2 * r > want * 1.5)) continue;
    return { ...e, r, rms, n: pts.length };
  }
  return null;
}

// Map that turns the coin's ellipse into a circle of the same area: s·M^½.
function roundingMap(e) {
  const [m00, m01, m11] = e.M;
  const tr = m00 + m11, dd = m00 * m11 - m01 * m01, disc = Math.sqrt(Math.max(0, tr * tr / 4 - dd));
  const l1 = tr / 2 + disc, l2 = tr / 2 - disc;
  // eigenvector for l1
  let vx = m01, vy = l1 - m00;
  if (Math.hypot(vx, vy) < 1e-12) { vx = 1; vy = 0; }
  const L = Math.hypot(vx, vy); vx /= L; vy /= L;
  const s = Math.pow(l1 * l2, -0.25), r1 = Math.sqrt(l1) * s, r2 = Math.sqrt(l2) * s;
  // R diag(r1, r2) Rᵀ with R = [[vx, -vy], [vy, vx]]
  const A = [vx * vx * r1 + vy * vy * r2, vx * vy * (r1 - r2), vx * vy * (r1 - r2), vy * vy * r1 + vx * vx * r2];
  const dt = A[0] * A[3] - A[1] * A[2];
  const Ai = [A[3] / dt, -A[1] / dt, -A[2] / dt, A[0] / dt];
  return { A, Ai };
}

// Holes as bench photos show them: spots clearly darker than the paper around
// them (or bench-colored). Thin print — circle lines, numbers, writing — is
// shaved away by an opening a bit narrower than a hole; the coin and solid
// bullseyes are cut out.
function darkHoleMask(rect, colors, bg, rPx, coin, solidBulls) {
  const { width: w, height: h, data } = rect;
  const m = new Uint8Array(w * h);
  const mg = Math.round(Math.min(w, h) * 0.012);
  for (let y = mg; y < h - mg; y++)
    for (let x = mg; x < w - mg; x++) {
      const i = y * w + x, p = i * 4;
      const c = ycc(data[p], data[p + 1], data[p + 2]);
      const ch = Math.hypot(c[1] - colors.paper[1], c[2] - colors.paper[2]);
      if (c[0] < 0.6 * bg[i] || (ch > 30 && c[0] < 0.85 * bg[i])) m[i] = 1;
    }
  const cut = (cx, cy, r) => {
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(h - 1, Math.ceil(cy + r)); y++)
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(w - 1, Math.ceil(cx + r)); x++)
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r) m[y * w + x] = 0;
  };
  if (coin) cut(coin.x, coin.y, coin.r * 1.22 + 3);
  for (const b of solidBulls) cut(b.x, b.y, b.r + 1.5);
  const ro = Math.max(1, Math.round(rPx * 0.28));
  return morph(morph(m, w, h, ro, false), w, h, ro, true).map((v, i) => v & m[i]);
}

function blobsFromMask(mask, w, h) {
  const blobs = [];
  for (const c of labelMask(mask, w, h, 12)) {
    const px = c.px, n = px.length;
    let sx = 0, sy = 0;
    for (const q of px) { sx += q % w; sy += (q / w) | 0; }
    const cx = sx / n, cy = sy / n;
    let sxx = 0, syy = 0, sxy = 0;
    for (const q of px) { const dx = (q % w) - cx, dy = ((q / w) | 0) - cy; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    sxx /= n; syy /= n; sxy /= n;
    const tr = sxx + syy, det = sxx * syy - sxy * sxy;
    const disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
    const a = 2 * Math.sqrt(l1), b = 2 * Math.sqrt(l2);
    blobs.push({ id: blobs.length, px, area: n, cx: cx + 0.5, cy: cy + 0.5, sxx, syy, sxy, ratio: b / a, fill: n / (Math.PI * a * b), eqDia: 2 * Math.sqrt(n / Math.PI), minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY, semiMinor: b });
  }
  return blobs;
}
