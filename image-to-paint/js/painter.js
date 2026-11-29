// High-fidelity multi-layer paint-to-completion engine:
// 1. Perceptual redmean color distance + edge/detail saliency weighting
// 2. Scale-matched 2D integral-image error + Top-K candidate search with adaptive shrinking
// 3. Closed-form least-squares optimal paint color (c*) over each stroke's alpha footprint
// 4. Fast 8x8 tile-indexed micro-completion layer for near pixel-level mirroring

import {
  clamp01,
  hexToRgb,
  parseBrushScript,
  rgbToHex,
  sampleBezier,
} from "./dsl.js?v=5";

export const PAINT_LAYERS = [
  { id: 1, name: "Underpainting Wash", sizeMax: 84, sizeMin: 46, defaultBrush: "soft", fillBg: true },
  { id: 2, name: "Broad Forms", sizeMax: 44, sizeMin: 24, defaultBrush: "soft", fillBg: false },
  { id: 3, name: "Midtone Structure", sizeMax: 23, sizeMin: 13, defaultBrush: "round", fillBg: false },
  { id: 4, name: "Contour & Edges", sizeMax: 12, sizeMin: 6.5, defaultBrush: "round", fillBg: false },
  { id: 5, name: "Fine Details & Highlights", sizeMax: 6.0, sizeMin: 2.6, defaultBrush: "round", fillBg: false },
];

export const POLISH_LAYER = {
  id: 6,
  name: "Finishing Polish",
  sizeMax: 8.5,
  sizeMin: 3.2,
  defaultBrush: "round",
  fillBg: false,
  micro: false,
};

export const MICRO_POLISH_LAYER = {
  id: 7,
  name: "Pixel-Fine Finishing",
  sizeMax: 4.2,
  sizeMin: 1.7,
  defaultBrush: "round",
  fillBg: false,
  micro: true,
};

export const QUALITY_PRESETS = {
  sketch: {
    label: "Quick Sketch",
    layerStrokes: [35, 50, 70, 95, 110],
    polishStrokes: 0,
    microStrokes: 0,
    targetSimilarity: 91.5,
  },
  full: {
    label: "Full Painting",
    layerStrokes: [50, 85, 140, 220, 340],
    polishStrokes: 550,
    microStrokes: 2400,
    targetSimilarity: 97.8,
  },
  complete: {
    label: "Complete Masterpiece",
    layerStrokes: [60, 110, 210, 420, 750],
    polishStrokes: 1400,
    microStrokes: 9000,
    targetSimilarity: 99.0,
  },
};

export const BRUSH_MEDIUMS = {
  oil: { label: "Oil Paint", opacity: 0.92, earlyStyle: "soft", detailStyle: "round", forceDab: false },
  acrylic: { label: "Crisp Acrylic", opacity: 0.98, earlyStyle: "round", detailStyle: "round", forceDab: false },
  watercolor: { label: "Soft Watercolor", opacity: 0.68, earlyStyle: "soft", detailStyle: "soft", forceDab: false },
  pointillism: { label: "Pointillism", opacity: 0.94, earlyStyle: "round", detailStyle: "round", forceDab: true },
};

const GRID_NAMES = [
  ["top-left", "top-center", "top-right"],
  ["mid-left", "center", "mid-right"],
  ["bottom-left", "bottom-center", "bottom-right"],
];

const SPEED_CONFIG = {
  cinematic: { pxPerFrame: 4, maxBatch: 1, microBatch: 1 },
  normal: { pxPerFrame: 14, maxBatch: 1, microBatch: 3 },
  fast: { pxPerFrame: 38, maxBatch: 4, microBatch: 24 },
  turbo: { pxPerFrame: 95, maxBatch: 14, microBatch: 65 },
  instant: { pxPerFrame: 999999, maxBatch: 9999, microBatch: 9999 },
};

export function fitDimensions(origW, origH, maxW = 640, maxH = 480) {
  const ow = Math.max(1, Math.round(origW));
  const oh = Math.max(1, Math.round(origH));
  const scale = Math.min(maxW / ow, maxH / oh, 1.0);
  let w = Math.max(160, Math.round(ow * scale));
  let h = Math.max(160, Math.round(oh * scale));
  w = Math.min(maxW, Math.max(160, w - (w % 2)));
  h = Math.min(maxH, Math.max(160, h - (h % 2)));
  return [w, h];
}

function perceptualSqErr(r1, g1, b1, r2, g2, b2) {
  const rm = (r1 + r2) * 0.5;
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return ((2.0 + rm / 256.0) * dr * dr + 4.0 * dg * dg + (2.0 + (255.0 - rm) / 256.0) * db * db) / 9.0;
}

export function computeMetricsAndHeatmap(targetCanvas, liveCanvas, diffCanvas = null) {
  const w = targetCanvas.width;
  const h = targetCanvas.height;
  const tCtx = targetCanvas.getContext("2d", { willReadFrequently: true });
  const cCtx = liveCanvas.getContext("2d", { willReadFrequently: true });
  const tData = tCtx.getImageData(0, 0, w, h).data;
  const cData = cCtx.getImageData(0, 0, w, h).data;

  let diffCtx = null;
  let heatImg = null;
  let hData = null;
  if (diffCanvas) {
    diffCanvas.width = w;
    diffCanvas.height = h;
    diffCtx = diffCanvas.getContext("2d");
    heatImg = diffCtx.createImageData(w, h);
    hData = heatImg.data;
  }

  const rowBounds = [0, Math.floor(h / 3), Math.floor((2 * h) / 3), h];
  const colBounds = [0, Math.floor(w / 3), Math.floor((2 * w) / 3), w];
  const cellSum = new Float64Array(9);
  const cellCount = new Int32Array(9);

  let sumAbs = 0;
  let sumSq = 0;
  const totalChannels = w * h * 3;

  for (let y = 0; y < h; y++) {
    const gr = y < rowBounds[1] ? 0 : y < rowBounds[2] ? 1 : 2;
    for (let x = 0; x < w; x++) {
      const gc = x < colBounds[1] ? 0 : x < colBounds[2] ? 1 : 2;
      const idx = (y * w + x) * 4;
      const dr = Math.abs(tData[idx] - cData[idx]);
      const dg = Math.abs(tData[idx + 1] - cData[idx + 1]);
      const db = Math.abs(tData[idx + 2] - cData[idx + 2]);

      sumAbs += dr + dg + db;
      sumSq += dr * dr + dg * dg + db * db;

      const cell = gr * 3 + gc;
      cellSum[cell] += dr + dg + db;
      cellCount[cell] += 3;

      if (hData) {
        const v = Math.min(1.0, ((dr + dg + db) / 765.0) * 2.5);
        hData[idx] = Math.max(0, Math.min(255, Math.round(Math.min(1, v * 2.2) * 255)));
        hData[idx + 1] = Math.max(0, Math.min(255, Math.round(Math.min(1, Math.max(0, (v - 0.35) * 2.0)) * 255)));
        hData[idx + 2] = Math.max(
          0,
          Math.min(255, Math.round(Math.min(1, v < 0.45 ? v * 1.4 : Math.max(0, (v - 0.72) * 3.5)) * 255)),
        );
        hData[idx + 3] = 255;
      }
    }
  }

  if (diffCtx && heatImg) {
    diffCtx.putImageData(heatImg, 0, 0);
    diffCtx.save();
    diffCtx.strokeStyle = "rgba(120, 120, 140, 0.75)";
    diffCtx.lineWidth = 1;
    for (const frac of [1 / 3, 2 / 3]) {
      const lx = Math.round(w * frac) + 0.5;
      const ly = Math.round(h * frac) + 0.5;
      diffCtx.beginPath();
      diffCtx.moveTo(lx, 0);
      diffCtx.lineTo(lx, h);
      diffCtx.stroke();
      diffCtx.beginPath();
      diffCtx.moveTo(0, ly);
      diffCtx.lineTo(w, ly);
      diffCtx.stroke();
    }
    diffCtx.restore();
  }

  const mae = sumAbs / totalChannels;
  const rmse = Math.sqrt(sumSq / totalChannels);
  const psnr = rmse < 1e-6 ? 100.0 : 20.0 * Math.log10(255.0 / rmse);
  const similarityPct = Math.max(0.0, Math.min(100.0, 100.0 * (1.0 - mae / 255.0)));

  const gridErrors = {};
  const pairs = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const cell = r * 3 + c;
      const errPct = cellCount[cell] > 0 ? Number((((cellSum[cell] / cellCount[cell]) / 255.0) * 100.0).toFixed(2)) : 0;
      const name = GRID_NAMES[r][c];
      gridErrors[name] = errPct;
      pairs.push([name, errPct]);
    }
  }
  pairs.sort((a, b) => b[1] - a[1]);

  return {
    mae: Number(mae.toFixed(3)),
    rmse: Number(rmse.toFixed(3)),
    psnr: Number(psnr.toFixed(3)),
    similarity_pct: Number(similarityPct.toFixed(2)),
    grid_errors: gridErrors,
    worst_regions: pairs.slice(0, 3).map((p) => p[0]),
  };
}

// --- High-Speed In-Memory Precision Layer Planner ---
export class PainterSession {
  constructor(targetCanvas, liveCanvas, saliencyBoost = 1.6) {
    this.w = targetCanvas.width;
    this.h = targetCanvas.height;
    this.saliencyBoost = Number.isFinite(Number(saliencyBoost)) ? Math.max(0, Number(saliencyBoost)) : 1.6;

    const tCtx = targetCanvas.getContext("2d", { willReadFrequently: true });
    this.targetData = new Uint8ClampedArray(tCtx.getImageData(0, 0, this.w, this.h).data);
    this.simData = new Uint8ClampedArray(this.w * this.h * 4);
    this.errMap = new Float32Array(this.w * this.h);
    this.integralErr = new Float64Array((this.w + 1) * (this.h + 1));

    const len = this.w * this.h;
    const gray = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const p = i * 4;
      gray[i] = 0.299 * this.targetData[p] + 0.587 * this.targetData[p + 1] + 0.114 * this.targetData[p + 2];
    }
    this.gx = new Float32Array(len);
    this.gy = new Float32Array(len);
    this.saliency = new Float32Array(len);
    for (let y = 0; y < this.h; y++) {
      const ym = Math.max(0, y - 1);
      const yp = Math.min(this.h - 1, y + 1);
      for (let x = 0; x < this.w; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(this.w - 1, x + 1);
        const idx = y * this.w + x;
        const dx = (gray[y * this.w + xp] - gray[y * this.w + xm]) * (xp === xm ? 1 : 0.5);
        const dy = (gray[yp * this.w + x] - gray[ym * this.w + x]) * (yp === ym ? 1 : 0.5);
        this.gx[idx] = dx;
        this.gy[idx] = dy;
        const mag = Math.hypot(dx, dy);
        this.saliency[idx] = 1.0 + this.saliencyBoost * Math.min(1.0, mag / 55.0);
      }
    }

    this.syncFromCanvas(liveCanvas);
  }

  syncFromCanvas(liveCanvas) {
    const cCtx = liveCanvas.getContext("2d", { willReadFrequently: true });
    const src = cCtx.getImageData(0, 0, this.w, this.h).data;
    this.simData.set(src);
    this._recomputeErrMap();
  }

  _recomputeErrMap() {
    const len = this.w * this.h;
    for (let i = 0; i < len; i++) {
      const p = i * 4;
      this.errMap[i] = perceptualSqErr(
        this.targetData[p],
        this.targetData[p + 1],
        this.targetData[p + 2],
        this.simData[p],
        this.simData[p + 1],
        this.simData[p + 2],
      );
    }
  }

  _currentSimPct() {
    const len = this.w * this.h;
    let sumAbs = 0;
    for (let i = 0; i < len; i++) {
      const p = i * 4;
      sumAbs +=
        Math.abs(this.targetData[p] - this.simData[p]) +
        Math.abs(this.targetData[p + 1] - this.simData[p + 1]) +
        Math.abs(this.targetData[p + 2] - this.simData[p + 2]);
    }
    const mae = sumAbs / (len * 3);
    return Math.max(0.0, Math.min(100.0, 100.0 * (1.0 - mae / 255.0)));
  }

  _rebuildIntegralErr(useSaliency) {
    const stride = this.w + 1;
    const sat = this.integralErr;
    sat.fill(0);
    for (let y = 0; y < this.h; y++) {
      let rowSum = 0;
      const errRow = y * this.w;
      const satRow = (y + 1) * stride;
      const prevRow = y * stride;
      for (let x = 0; x < this.w; x++) {
        const idx = errRow + x;
        const val = useSaliency ? this.errMap[idx] * this.saliency[idx] : this.errMap[idx];
        rowSum += val;
        sat[satRow + x + 1] = sat[prevRow + x + 1] + rowSum;
      }
    }
  }

  _boxMeanErr(cx, cy, halfBox) {
    const x0 = Math.max(0, cx - halfBox);
    const y0 = Math.max(0, cy - halfBox);
    const x1 = Math.min(this.w, cx + halfBox + 1);
    const y1 = Math.min(this.h, cy + halfBox + 1);
    const area = (x1 - x0) * (y1 - y0);
    if (area <= 0) return 0;
    const stride = this.w + 1;
    const sat = this.integralErr;
    const sum = sat[y1 * stride + x1] - sat[y0 * stride + x1] - sat[y1 * stride + x0] + sat[y0 * stride + x0];
    return sum / area;
  }

  _sampleMedianBg() {
    const rs = [];
    const gs = [];
    const bs = [];
    const pushPx = (x, y) => {
      const i = (y * this.w + x) * 4;
      rs.push(this.targetData[i]);
      gs.push(this.targetData[i + 1]);
      bs.push(this.targetData[i + 2]);
    };
    for (let x = 0; x < this.w; x += 2) {
      pushPx(x, 0);
      pushPx(x, this.h - 1);
    }
    for (let y = 0; y < this.h; y += 2) {
      pushPx(0, y);
      pushPx(this.w - 1, y);
    }
    rs.sort((a, b) => a - b);
    gs.sort((a, b) => a - b);
    bs.sort((a, b) => a - b);
    const mid = Math.floor(rs.length / 2);
    return rgbToHex(rs[mid], gs[mid], bs[mid]);
  }

  _fillSim(hex) {
    const { r, g, b } = hexToRgb(hex);
    const len = this.w * this.h;
    for (let i = 0; i < len; i++) {
      const p = i * 4;
      this.simData[p] = r;
      this.simData[p + 1] = g;
      this.simData[p + 2] = b;
      this.simData[p + 3] = 255;
      this.errMap[i] = perceptualSqErr(
        this.targetData[p],
        this.targetData[p + 1],
        this.targetData[p + 2],
        r,
        g,
        b,
      );
    }
  }

  _buildStrokeStamps(points, radius) {
    const pxPts = points.map((pt) => ({ x: pt.x * this.w, y: pt.y * this.h }));
    const stamps = [];
    if (pxPts.length === 1) {
      stamps.push({ x: pxPts[0].x, y: pxPts[0].y });
    } else {
      const stepDist = Math.max(0.85, radius * 0.42);
      for (let i = 1; i < pxPts.length; i++) {
        const x0 = pxPts[i - 1].x;
        const y0 = pxPts[i - 1].y;
        const x1 = pxPts[i].x;
        const y1 = pxPts[i].y;
        const dist = Math.hypot(x1 - x0, y1 - y0);
        const steps = Math.max(1, Math.ceil(dist / stepDist));
        for (let s = 0; s <= steps; s++) {
          if (i > 1 && s === 0) continue;
          const t = s / steps;
          stamps.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t });
        }
      }
    }
    return stamps;
  }

  _traceContourPoints(cx, cy, pxSize, layerId, attemptSeed, forceDab, maxSegs = 2) {
    if (forceDab || pxSize < 1.35) {
      return [{ x: clamp01((cx + 0.5) / this.w), y: clamp01((cy + 0.5) / this.h) }];
    }
    const layerRatio = Math.max(0.14, 1.0 - (layerId - 1) * 0.15);
    const lengthPx = Math.max(pxSize * 1.35, Math.min(this.w, this.h) * 0.12 * layerRatio);
    let tx = -this.gy[cy * this.w + cx];
    let ty = this.gx[cy * this.w + cx];
    const norm = Math.hypot(tx, ty);
    if (norm < 1e-3) {
      const angle = (attemptSeed * 0.61803398875) * Math.PI;
      tx = Math.cos(angle);
      ty = Math.sin(angle);
    } else {
      tx /= norm;
      ty /= norm;
    }

    const stepLen = layerId >= 6
      ? Math.max(1.2, pxSize * 1.45)
      : Math.max(1.4, lengthPx / (maxSegs + 1));
    const cp = (cy * this.w + cx) * 4;
    const tr0 = this.targetData[cp];
    const tg0 = this.targetData[cp + 1];
    const tb0 = this.targetData[cp + 2];
    const colorDist = (ix, iy) => {
      const p = (iy * this.w + ix) * 4;
      return Math.hypot(this.targetData[p] - tr0, this.targetData[p + 1] - tg0, this.targetData[p + 2] - tb0);
    };

    const forwardPts = [];
    let fx = cx;
    let fy = cy;
    let fcx = tx;
    let fcy = ty;
    for (let s = 0; s < maxSegs; s++) {
      const nx = Math.max(0, Math.min(this.w - 1, fx + fcx * stepLen));
      const ny = Math.max(0, Math.min(this.h - 1, fy + fcy * stepLen));
      const ix = Math.round(nx);
      const iy = Math.round(ny);
      if (colorDist(ix, iy) > 34.0) break;
      forwardPts.push({ x: nx, y: ny });
      fx = nx;
      fy = ny;
      const ntx = -this.gy[iy * this.w + ix];
      const nty = this.gx[iy * this.w + ix];
      const nn = Math.hypot(ntx, nty);
      if (nn > 1e-3 && ntx * fcx + nty * fcy > 0) {
        fcx = ntx / nn;
        fcy = nty / nn;
      }
    }

    const backwardPts = [];
    let bx = cx;
    let by = cy;
    for (let s = 0; s < maxSegs; s++) {
      const nx = Math.max(0, Math.min(this.w - 1, bx - tx * stepLen));
      const ny = Math.max(0, Math.min(this.h - 1, by - ty * stepLen));
      const ix = Math.round(nx);
      const iy = Math.round(ny);
      if (colorDist(ix, iy) > 34.0) break;
      backwardPts.push({ x: nx, y: ny });
      bx = nx;
      by = ny;
    }

    const orderedPx = [...backwardPts.reverse(), { x: cx, y: cy }, ...forwardPts];
    return orderedPx.map((p) => ({ x: clamp01((p.x + 0.5) / this.w), y: clamp01((p.y + 0.5) / this.h) }));
  }

  _evaluateCandidate(points, pxSize, opacity, isSoft, useSaliency) {
    const radius = Math.max(0.6, pxSize / 2);
    const stamps = this._buildStrokeStamps(points, radius);
    let minX = this.w - 1;
    let maxX = 0;
    let minY = this.h - 1;
    let maxY = 0;
    const pad = Math.ceil(radius) + 1;

    for (const s of stamps) {
      minX = Math.min(minX, Math.floor(s.x) - pad);
      maxX = Math.max(maxX, Math.ceil(s.x) + pad);
      minY = Math.min(minY, Math.floor(s.y) - pad);
      maxY = Math.max(maxY, Math.ceil(s.y) + pad);
    }
    minX = Math.max(0, minX);
    maxX = Math.min(this.w - 1, maxX);
    minY = Math.max(0, minY);
    maxY = Math.min(this.h - 1, maxY);
    if (minX > maxX || minY > maxY) return null;

    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const alphaMask = new Float32Array(bw * bh);
    const outerR = radius + 0.5;
    const outerR2 = outerR * outerR;

    for (const st of stamps) {
      const sx0 = Math.max(minX, Math.floor(st.x - outerR));
      const sx1 = Math.min(maxX, Math.ceil(st.x + outerR));
      const sy0 = Math.max(minY, Math.floor(st.y - outerR));
      const sy1 = Math.min(maxY, Math.ceil(st.y + outerR));
      for (let py = sy0; py <= sy1; py++) {
        const dy = py + 0.5 - st.y;
        const dy2 = dy * dy;
        const rowOff = (py - minY) * bw;
        for (let px = sx0; px <= sx1; px++) {
          const dx = px + 0.5 - st.x;
          const d2 = dx * dx + dy2;
          if (d2 <= outerR2) {
            const dist = Math.sqrt(d2);
            let stampAlpha;
            if (isSoft) {
              const distNorm = Math.min(1.0, dist / radius);
              stampAlpha = opacity * Math.max(0, 1.0 - distNorm * distNorm);
            } else {
              const cov = Math.max(0, Math.min(1.0, radius + 0.5 - dist));
              stampAlpha = opacity * cov;
            }
            const mIdx = rowOff + (px - minX);
            if (stampAlpha > alphaMask[mIdx]) alphaMask[mIdx] = stampAlpha;
          }
        }
      }
    }

    let numR = 0;
    let numG = 0;
    let numB = 0;
    let denom = 0;
    for (let py = minY; py <= maxY; py++) {
      const rowOff = (py - minY) * bw;
      for (let px = minX; px <= maxX; px++) {
        const a = alphaMask[rowOff + (px - minX)];
        if (a <= 0.005) continue;
        const p = (py * this.w + px) * 4;
        const inv = 1.0 - a;
        numR += a * (this.targetData[p] - inv * this.simData[p]);
        numG += a * (this.targetData[p + 1] - inv * this.simData[p + 1]);
        numB += a * (this.targetData[p + 2] - inv * this.simData[p + 2]);
        denom += a * a;
      }
    }
    if (denom < 1e-4) return null;

    const cr = Math.max(0, Math.min(255, Math.round(numR / denom)));
    const cg = Math.max(0, Math.min(255, Math.round(numG / denom)));
    const cb = Math.max(0, Math.min(255, Math.round(numB / denom)));
    const colorHex = rgbToHex(cr, cg, cb);

    let deltaErr = 0;
    for (let py = minY; py <= maxY; py++) {
      const rowOff = (py - minY) * bw;
      for (let px = minX; px <= maxX; px++) {
        const a = alphaMask[rowOff + (px - minX)];
        if (a <= 0.005) continue;
        const pix = py * this.w + px;
        const p = pix * 4;
        const inv = 1.0 - a;
        const nr = this.simData[p] * inv + cr * a;
        const ng = this.simData[p + 1] * inv + cg * a;
        const nb = this.simData[p + 2] * inv + cb * a;

        const afterErr = perceptualSqErr(
          this.targetData[p],
          this.targetData[p + 1],
          this.targetData[p + 2],
          nr,
          ng,
          nb,
        );
        const weight = useSaliency ? this.saliency[pix] : 1.0;
        deltaErr += (this.errMap[pix] - afterErr) * weight;
      }
    }

    if (deltaErr <= 0) return null;
    return { deltaErr, colorHex, cr, cg, cb, minX, maxX, minY, maxY, bw, alphaMask, points };
  }

  _commitCandidate(cand) {
    const { cr, cg, cb, minX, maxX, minY, maxY, bw, alphaMask } = cand;
    for (let py = minY; py <= maxY; py++) {
      const rowOff = (py - minY) * bw;
      for (let px = minX; px <= maxX; px++) {
        const a = alphaMask[rowOff + (px - minX)];
        if (a <= 0.005) continue;
        const pix = py * this.w + px;
        const p = pix * 4;
        const inv = 1.0 - a;
        const nr = Math.round(this.simData[p] * inv + cr * a);
        const ng = Math.round(this.simData[p + 1] * inv + cg * a);
        const nb = Math.round(this.simData[p + 2] * inv + cb * a);
        this.simData[p] = nr;
        this.simData[p + 1] = ng;
        this.simData[p + 2] = nb;
        this.errMap[pix] = perceptualSqErr(
          this.targetData[p],
          this.targetData[p + 1],
          this.targetData[p + 2],
          nr,
          ng,
          nb,
        );
      }
    }
  }

  _findTopKPeaks(halfBox, stride, jx, jy, k = 12, minSepPx = 4) {
    const peaks = [];
    const minSep2 = minSepPx * minSepPx;

    for (let y = jy; y < this.h; y += stride) {
      for (let x = jx; x < this.w; x += stride) {
        const err = this._boxMeanErr(x, y, halfBox);
        if (err < 10.0) continue;
        if (peaks.length >= k && err <= peaks[peaks.length - 1].err) continue;

        let tooClose = false;
        for (let i = 0; i < peaks.length; i++) {
          const dx = peaks[i].x - x;
          const dy = peaks[i].y - y;
          if (dx * dx + dy * dy < minSep2) {
            tooClose = true;
            if (err > peaks[i].err) {
              peaks[i] = { x, y, err };
              peaks.sort((a, b) => b.err - a.err);
            }
            break;
          }
        }
        if (tooClose) continue;

        peaks.push({ x, y, err });
        peaks.sort((a, b) => b.err - a.err);
        if (peaks.length > k) peaks.pop();
      }
    }
    return peaks;
  }

  planLayer(layerDef, maxStrokes, mediumKey = "oil") {
    if (layerDef.micro) {
      return this.planMicroLayer(layerDef, maxStrokes, 99.5, mediumKey);
    }

    const medium = BRUSH_MEDIUMS[mediumKey] || BRUSH_MEDIUMS.oil;
    const scale = this.w / 800.0;
    const commands = [];
    const useSaliency = layerDef.id >= 3;

    if (layerDef.fillBg) {
      const bgHex = this._sampleMedianBg();
      commands.push({ op: "fill_bg", color: bgHex });
      this._fillSim(bgHex);
    }

    this._rebuildIntegralErr(useSaliency);

    let lastColor = null;
    let lastSize = null;
    let lastStyle = null;
    let acceptedStrokes = 0;
    let skippedStreak = 0;
    const maxAttempts = Math.round(maxStrokes * 1.4);

    for (let attempt = 0; attempt < maxAttempts && acceptedStrokes < maxStrokes; attempt++) {
      const frac = acceptedStrokes / Math.max(1, maxStrokes - 1);
      let canonSize = Number((layerDef.sizeMax - (layerDef.sizeMax - layerDef.sizeMin) * frac).toFixed(1));
      let pxSize = Math.max(1.4, canonSize * scale);
      const style = layerDef.id <= 2 ? medium.earlyStyle : medium.detailStyle;
      const opacity = medium.opacity;
      const isSoft = style === "soft";

      if (acceptedStrokes > 0 && acceptedStrokes % 24 === 0) {
        this._rebuildIntegralErr(useSaliency);
      }

      const halfBox = Math.max(1, Math.round(pxSize * 0.55));
      const stride = Math.max(2, Math.min(10, Math.floor(pxSize * 0.45)));
      const jx = (attempt * 7) % stride;
      const jy = (attempt * 13) % stride;
      const minSep = Math.max(3, pxSize * 0.65);

      const peaks = this._findTopKPeaks(halfBox, stride, jx, jy, 12, minSep);
      if (!peaks.length) break;

      let bestCand = null;
      let chosenSize = canonSize;

      for (let pIdx = 0; pIdx < peaks.length; pIdx++) {
        const pk = peaks[pIdx];
        const pts = this._traceContourPoints(pk.x, pk.y, pxSize, layerDef.id, attempt + pIdx, medium.forceDab);
        const cand = this._evaluateCandidate(pts, pxSize, opacity, isSoft, useSaliency);
        if (cand && (!bestCand || cand.deltaErr > bestCand.deltaErr)) {
          bestCand = cand;
        }
      }

      if (!bestCand && canonSize > 2.6) {
        const shrunkCanon = Number(Math.max(1.6, canonSize * 0.55).toFixed(1));
        const shrunkPx = Math.max(1.3, shrunkCanon * scale);
        for (let pIdx = 0; pIdx < Math.min(6, peaks.length); pIdx++) {
          const pk = peaks[pIdx];
          const dabPts = [{ x: clamp01((pk.x + 0.5) / this.w), y: clamp01((pk.y + 0.5) / this.h) }];
          const cand = this._evaluateCandidate(dabPts, shrunkPx, opacity, isSoft, useSaliency);
          if (cand && (!bestCand || cand.deltaErr > bestCand.deltaErr)) {
            bestCand = cand;
            chosenSize = shrunkCanon;
          }
        }
      }

      if (!bestCand) {
        skippedStreak++;
        if (skippedStreak > 16) break;
        continue;
      }

      skippedStreak = 0;
      this._commitCandidate(bestCand);
      acceptedStrokes++;

      if (bestCand.colorHex !== lastColor) {
        commands.push({ op: "set_color", color: bestCand.colorHex });
        lastColor = bestCand.colorHex;
      }
      if (lastSize !== chosenSize || lastStyle !== style) {
        commands.push({ op: "set_brush", size: chosenSize, opacity, style });
        lastSize = chosenSize;
        lastStyle = style;
      }
      const normPts = bestCand.points;
      if (normPts.length === 1) {
        commands.push({ op: "dab", x: normPts[0].x, y: normPts[0].y });
      } else {
        commands.push({ op: "stroke", points: normPts });
      }
    }

    return {
      critique: `Layer ${layerDef.id} (${layerDef.name}): ${acceptedStrokes} strokes.`,
      plan: `Brush ${layerDef.sizeMin}-${layerDef.sizeMax}px.`,
      commands,
      strokeCount: acceptedStrokes,
    };
  }

  /**
   * Fast 8x8 tile-indexed micro-completion layer: locates highest-error 8x8 tiles,
   * picks exact peak pixels inside them, traces ultra-fine strokes or dabs with c*,
   * and incrementally refreshes only touched tiles until targetSimilarity is reached.
   */
  planMicroLayer(layerDef, maxStrokes, targetSimilarity = 99.0, mediumKey = "oil") {
    const medium = BRUSH_MEDIUMS[mediumKey] || BRUSH_MEDIUMS.oil;
    const scale = this.w / 800.0;
    const tileCols = Math.ceil(this.w / 8);
    const tileRows = Math.ceil(this.h / 8);
    const tileErr = new Float32Array(tileCols * tileRows);

    const recomputeTile = (tx, ty) => {
      const x0 = tx * 8;
      const y0 = ty * 8;
      const x1 = Math.min(this.w, x0 + 8);
      const y1 = Math.min(this.h, y0 + 8);
      let sum = 0;
      for (let py = y0; py < y1; py++) {
        const row = py * this.w;
        for (let px = x0; px < x1; px++) {
          const idx = row + px;
          sum += this.errMap[idx] * this.saliency[idx];
        }
      }
      tileErr[ty * tileCols + tx] = sum;
    };

    for (let ty = 0; ty < tileRows; ty++) {
      for (let tx = 0; tx < tileCols; tx++) {
        recomputeTile(tx, ty);
      }
    }

    const commands = [];
    let lastColor = null;
    let lastSize = null;
    let lastStyle = null;
    let acceptedStrokes = 0;
    const tileCooldown = new Int32Array(tileCols * tileRows);

    for (let step = 0; step < maxStrokes * 1.35 && acceptedStrokes < maxStrokes; step++) {
      if (acceptedStrokes > 0 && acceptedStrokes % 160 === 0) {
        if (this._currentSimPct() >= targetSimilarity) break;
      }

      // Find highest-error tile not on cooldown
      let bestTile = -1;
      let bestTileErr = 4.0;
      for (let t = 0; t < tileErr.length; t++) {
        if (tileCooldown[t] > step) continue;
        if (tileErr[t] > bestTileErr) {
          bestTileErr = tileErr[t];
          bestTile = t;
        }
      }
      if (bestTile === -1) break;

      const tx = bestTile % tileCols;
      const ty = Math.floor(bestTile / tileCols);
      const x0 = tx * 8;
      const y0 = ty * 8;
      const x1 = Math.min(this.w, x0 + 8);
      const y1 = Math.min(this.h, y0 + 8);

      let bestX = x0;
      let bestY = y0;
      let peakErr = -1;
      for (let py = y0; py < y1; py++) {
        const row = py * this.w;
        for (let px = x0; px < x1; px++) {
          const idx = row + px;
          const e = this.errMap[idx] * this.saliency[idx];
          if (e > peakErr) {
            peakErr = e;
            bestX = px;
            bestY = py;
          }
        }
      }
      if (peakErr < 4.0) {
        tileErr[bestTile] = 0;
        continue;
      }

      const frac = acceptedStrokes / Math.max(1, maxStrokes - 1);
      const canonSize = Number((layerDef.sizeMax - (layerDef.sizeMax - layerDef.sizeMin) * frac).toFixed(2));
      const pxSize = Math.max(1.15, canonSize * scale);
      const opacity = mediumKey === "watercolor" ? 0.85 : 1.0;
      const style = "round";

      const pts = this._traceContourPoints(bestX, bestY, pxSize, layerDef.id, step, medium.forceDab, 2);
      let cand = this._evaluateCandidate(pts, pxSize, opacity, false, true);
      let chosenSize = canonSize;

      if (!cand) {
        chosenSize = 1.55;
        const dabPts = [{ x: clamp01((bestX + 0.5) / this.w), y: clamp01((bestY + 0.5) / this.h) }];
        cand = this._evaluateCandidate(dabPts, Math.max(1.15, chosenSize * scale), 1.0, false, true);
      }

      if (!cand) {
        tileCooldown[bestTile] = step + 10;
        continue;
      }

      this._commitCandidate(cand);
      acceptedStrokes++;

      const tx0 = Math.floor(cand.minX / 8);
      const tx1 = Math.floor(cand.maxX / 8);
      const ty0 = Math.floor(cand.minY / 8);
      const ty1 = Math.floor(cand.maxY / 8);
      for (let rty = ty0; rty <= ty1; rty++) {
        for (let rtx = tx0; rtx <= tx1; rtx++) {
          recomputeTile(rtx, rty);
        }
      }

      if (cand.colorHex !== lastColor) {
        commands.push({ op: "set_color", color: cand.colorHex });
        lastColor = cand.colorHex;
      }
      if (lastSize !== chosenSize || lastStyle !== style) {
        commands.push({ op: "set_brush", size: chosenSize, opacity, style });
        lastSize = chosenSize;
        lastStyle = style;
      }
      if (cand.points.length === 1) {
        commands.push({ op: "dab", x: cand.points[0].x, y: cand.points[0].y });
      } else {
        commands.push({ op: "stroke", points: cand.points });
      }
    }

    return {
      critique: `Layer ${layerDef.id} (${layerDef.name}): ${acceptedStrokes} fine strokes.`,
      plan: `Ultra-fine detail completion (${layerDef.sizeMin}-${layerDef.sizeMax}px).`,
      commands,
      strokeCount: acceptedStrokes,
    };
  }
}

// --- 60 FPS Multi-Style Virtual Paintbrush Renderer ---
export class BrushRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { willReadFrequently: true });
    this.cursorEl = opts.cursorEl || null;
    this.cursorRingEl = opts.cursorRingEl || null;
    this.showCursor = opts.showCursor ?? true;
    this.getSpeed = opts.getSpeed || (() => "fast");
    this.onCommand = opts.onCommand || null;
    this.onStroke = opts.onStroke || null;
    this.onHud = opts.onHud || null;

    this.paused = false;
    this.aborted = false;
    this._pauseWaiters = [];
    this.strokeCount = 0;
    this.brush = {
      color: "#000000",
      size: 16,
      opacity: 1.0,
      style: "round",
      rngState: 1337,
    };
  }

  _nextRand() {
    this.brush.rngState = (this.brush.rngState * 1664525 + 1013904223) >>> 0;
    return this.brush.rngState / 4294967296;
  }

  resetControls() {
    this.paused = false;
    this.aborted = false;
    this._resumeAll();
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this._resumeAll();
  }

  abort() {
    this.aborted = true;
    this.paused = false;
    this._resumeAll();
    this.updateCursor(0, 0, false);
  }

  _resumeAll() {
    while (this._pauseWaiters.length) {
      const fn = this._pauseWaiters.shift();
      fn();
    }
  }

  _waitIfPaused() {
    if (!this.paused || this.aborted) return Promise.resolve();
    return new Promise((resolve) => this._pauseWaiters.push(resolve));
  }

  _nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  clear(hex = "#FFFFFF") {
    this.ctx.save();
    this.ctx.globalAlpha = 1.0;
    this.ctx.fillStyle = hex;
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.restore();
    if (hex === "#FFFFFF") {
      this.strokeCount = 0;
      if (this.onStroke) this.onStroke(0);
    }
  }

  updateCursor(xPx, yPx, visible = true) {
    if (!this.cursorEl || !this.cursorRingEl) return;
    if (!visible || !this.showCursor) {
      this.cursorEl.style.display = "none";
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width) return;
    const scaleX = rect.width / this.canvas.width;
    const scaleY = rect.height / this.canvas.height;
    const ringPx = Math.max(6, this.brush.size * scaleX);
    this.cursorEl.style.display = "block";
    this.cursorEl.style.left = `${xPx * scaleX}px`;
    this.cursorEl.style.top = `${yPx * scaleY}px`;
    this.cursorRingEl.style.width = `${ringPx}px`;
    this.cursorRingEl.style.height = `${ringPx}px`;
    this.cursorRingEl.style.borderColor = this.brush.color;
  }

  stamp(x, y, angle) {
    const scale = this.canvas.width / 800.0;
    const pxSize = Math.max(1.0, this.brush.size * scale);
    const radius = Math.max(0.65, pxSize / 2);
    const isEraser = this.brush.style === "eraser";
    const rgb = hexToRgb(isEraser ? "#FFFFFF" : this.brush.color);
    const colorStr = `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;

    this.ctx.save();
    if (this.brush.style === "round" || isEraser) {
      this.ctx.globalAlpha = isEraser ? 1.0 : this.brush.opacity;
      this.ctx.fillStyle = colorStr;
      this.ctx.beginPath();
      this.ctx.arc(x, y, radius, 0, Math.PI * 2);
      this.ctx.fill();
    } else if (this.brush.style === "soft") {
      const grad = this.ctx.createRadialGradient(x, y, 0, x, y, radius);
      grad.addColorStop(0.0, `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${this.brush.opacity})`);
      grad.addColorStop(0.55, `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${this.brush.opacity * 0.55})`);
      grad.addColorStop(1.0, `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0)`);
      this.ctx.fillStyle = grad;
      this.ctx.beginPath();
      this.ctx.arc(x, y, radius, 0, Math.PI * 2);
      this.ctx.fill();
    } else if (this.brush.style === "flat") {
      this.ctx.translate(x, y);
      this.ctx.rotate(angle + Math.PI / 6);
      this.ctx.globalAlpha = this.brush.opacity;
      this.ctx.fillStyle = colorStr;
      const bw = pxSize * 1.15;
      const bh = Math.max(2, pxSize * 0.38);
      this.ctx.fillRect(-bw / 2, -bh / 2, bw, bh);
    } else if (this.brush.style === "airbrush") {
      const count = Math.max(10, Math.round(pxSize * 1.1));
      this.ctx.fillStyle = colorStr;
      this.ctx.globalAlpha = Math.max(0.04, this.brush.opacity * 0.25);
      for (let i = 0; i < count; i++) {
        const theta = this._nextRand() * Math.PI * 2;
        const r = Math.sqrt(this._nextRand()) * radius;
        const px = x + Math.cos(theta) * r;
        const py = y + Math.sin(theta) * r;
        const dotR = Math.max(0.8, pxSize * 0.05);
        this.ctx.beginPath();
        this.ctx.arc(px, py, dotR, 0, Math.PI * 2);
        this.ctx.fill();
      }
    }
    this.ctx.restore();
  }

  paintSegment(x0, y0, x1, y1) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dist = Math.hypot(dx, dy);
    const angle = Math.atan2(dy, dx);
    const scale = this.canvas.width / 800.0;
    const pxSize = Math.max(1.0, this.brush.size * scale);
    const step = Math.max(0.85, pxSize * (this.brush.style === "soft" ? 0.18 : 0.22));
    const steps = Math.max(1, Math.ceil(dist / step));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      this.stamp(x0 + dx * t, y0 + dy * t, angle);
    }
  }

  async _animateStroke(pxPts, speedKey) {
    if (!pxPts.length) return;
    this.stamp(pxPts[0].x, pxPts[0].y, 0);

    const cfg = SPEED_CONFIG[speedKey] || SPEED_CONFIG.fast;
    if (cfg.pxPerFrame >= 99999) {
      for (let i = 1; i < pxPts.length; i++) {
        this.paintSegment(pxPts[i - 1].x, pxPts[i - 1].y, pxPts[i].x, pxPts[i].y);
      }
      return;
    }

    this.updateCursor(pxPts[0].x, pxPts[0].y, true);
    for (let i = 1; i < pxPts.length; i++) {
      if (this.aborted) return;
      await this._waitIfPaused();
      const x0 = pxPts[i - 1].x;
      const y0 = pxPts[i - 1].y;
      const x1 = pxPts[i].x;
      const y1 = pxPts[i].y;
      const dist = Math.hypot(x1 - x0, y1 - y0);
      let traveled = 0;
      let prevX = x0;
      let prevY = y0;

      while (traveled < dist) {
        if (this.aborted) return;
        await this._waitIfPaused();
        const curCfg = SPEED_CONFIG[this.getSpeed()] || cfg;
        if (curCfg.pxPerFrame >= 99999) {
          this.paintSegment(prevX, prevY, x1, y1);
          break;
        }
        traveled = Math.min(dist, traveled + curCfg.pxPerFrame);
        const t = dist > 0 ? traveled / dist : 1;
        const nx = x0 + (x1 - x0) * t;
        const ny = y0 + (y1 - y0) * t;
        this.paintSegment(prevX, prevY, nx, ny);
        this.updateCursor(nx, ny, true);
        prevX = nx;
        prevY = ny;
        await this._nextFrame();
      }
    }
  }

  async executeProgram(program, label = "Painting") {
    const commands = program.commands || [];
    const total = commands.length;
    let frameBatch = 0;

    for (let i = 0; i < total; i++) {
      if (this.aborted) break;
      await this._waitIfPaused();
      const cmd = commands[i];
      const speedKey = this.getSpeed();
      const cfg = SPEED_CONFIG[speedKey] || SPEED_CONFIG.fast;
      const batchLimit = this.brush.size <= 3.0 ? cfg.microBatch : cfg.maxBatch;

      if (this.onCommand) this.onCommand(cmd, i, total, label);

      if (cmd.op === "fill_bg" && cmd.color) {
        this.brush.color = cmd.color.toUpperCase();
        this.clear(this.brush.color);
        this.strokeCount += 1;
        if (this.onStroke) this.onStroke(this.strokeCount);
        if (this.onHud) this.onHud(this.brush);
        if (cfg.pxPerFrame < 99999) await this._nextFrame();
      } else if (cmd.op === "set_color" && cmd.color) {
        this.brush.color = cmd.color.toUpperCase();
        if (this.onHud) this.onHud(this.brush);
      } else if (cmd.op === "set_brush") {
        if (cmd.size != null) this.brush.size = cmd.size;
        if (cmd.opacity != null) this.brush.opacity = cmd.opacity;
        if (cmd.style != null) this.brush.style = cmd.style;
        if (this.onHud) this.onHud(this.brush);
      } else if (cmd.op === "dab" && cmd.x != null && cmd.y != null) {
        const px = cmd.x * this.canvas.width;
        const py = cmd.y * this.canvas.height;
        this.stamp(px, py, 0);
        this.updateCursor(px, py, cfg.pxPerFrame < 99999);
        this.strokeCount += 1;
        if (this.onStroke) this.onStroke(this.strokeCount);
        if (cfg.pxPerFrame < 99999) {
          frameBatch++;
          if (frameBatch >= batchLimit) {
            frameBatch = 0;
            await this._nextFrame();
          }
        }
      } else if ((cmd.op === "stroke" || cmd.op === "bezier") && cmd.points) {
        const normPts = cmd.op === "bezier" ? sampleBezier(cmd.points, 20) : cmd.points;
        const pxPts = normPts.map((pt) => ({
          x: pt.x * this.canvas.width,
          y: pt.y * this.canvas.height,
        }));
        const isSmallFast = batchLimit > 1 && this.brush.size <= 16;
        if (isSmallFast) {
          this.stamp(pxPts[0].x, pxPts[0].y, 0);
          for (let j = 1; j < pxPts.length; j++) {
            this.paintSegment(pxPts[j - 1].x, pxPts[j - 1].y, pxPts[j].x, pxPts[j].y);
          }
          const last = pxPts[pxPts.length - 1];
          this.updateCursor(last.x, last.y, true);
          frameBatch++;
          if (frameBatch >= batchLimit) {
            frameBatch = 0;
            await this._nextFrame();
          }
        } else {
          await this._animateStroke(pxPts, speedKey);
        }
        this.strokeCount += 1;
        if (this.onStroke) this.onStroke(this.strokeCount);
      }
    }
    this.updateCursor(0, 0, false);
  }
}

// --- Gemini Interactions API Planner ---
const GEMINI_SYSTEM_INSTRUCTION = `You are a master painter writing virtual paintbrush code to recreate a target image on a digital canvas.

COORDINATE SYSTEM & BRUSH DSL:
- Coordinates are normalized in [0.0, 1.0]: (0.0, 0.0) is top-left, (1.0, 1.0) is bottom-right.
- Commands are flat JSON objects in \`commands\`:
  - {"op": "fill_bg", "color": "#RRGGBB"} — flood-fill entire canvas (best used as first command of Round 1).
  - {"op": "set_color", "color": "#RRGGBB"} — select active paint hex color.
  - {"op": "set_brush", "size": <1..200>, "opacity": <0.05..1.0>, "style": "round"|"soft"|"flat"|"airbrush"|"eraser"} — configure brush tip (size is relative to an 800px wide canvas).
  - {"op": "stroke", "points": [{"x": ..., "y": ...}, ...]} — drag virtual paintbrush smoothly through 2+ points.
  - {"op": "bezier", "points": [{"x": ..., "y": ...}, ...]} — smooth quadratic (3 pts) or cubic (4 pts) curved brushstroke.
  - {"op": "dab", "x": ..., "y": ...} — single circular paint stamp at (x, y).

PAINTERLY STRATEGY:
- Early rounds: Lay down background color (\`fill_bg\`) and large blocking shapes/gradients (\`size\` 45-140).
- Middle rounds: Build mid-tone masses, silhouettes, shadows, and main forms (\`size\` 14-48).
- Final rounds: Add crisp highlights, edges, fine details, and local corrections (\`size\` 3-16).
- Always match colors directly from the target image and stay within max command budget.`;

const BRUSH_PROGRAM_JSON_SCHEMA = {
  type: "object",
  properties: {
    critique: { type: "string" },
    plan: { type: "string" },
    commands: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["fill_bg", "set_color", "set_brush", "stroke", "bezier", "dab"] },
          color: { type: ["string", "null"] },
          size: { type: ["number", "null"] },
          opacity: { type: ["number", "null"] },
          style: { type: ["string", "null"], enum: ["round", "soft", "flat", "airbrush", "eraser", null] },
          points: {
            type: ["array", "null"],
            items: {
              type: "object",
              properties: { x: { type: "number" }, y: { type: "number" } },
              required: ["x", "y"],
            },
          },
          x: { type: ["number", "null"] },
          y: { type: ["number", "null"] },
        },
        required: ["op"],
      },
    },
  },
  required: ["critique", "plan", "commands"],
};

function dataUrlToB64(dataUrl) {
  return dataUrl.split(",", 2)[1] || "";
}

function extractInteractionOutputText(data) {
  if (typeof data.output_text === "string" && data.output_text.trim()) {
    return data.output_text;
  }
  const steps = Array.isArray(data.steps) ? data.steps : [];
  let collected = "";
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step && step.type === "model_output" && Array.isArray(step.content)) {
      const parts = step.content
        .filter((c) => c && c.type === "text" && typeof c.text === "string")
        .map((c) => c.text);
      if (parts.length) collected = parts.join("") + collected;
    } else if (collected) {
      break;
    }
  }
  return collected;
}

export async function planGeminiRound({
  apiKey,
  model,
  stylePrompt,
  roundIdx,
  totalRounds,
  maxCommands,
  metrics,
  historySummary,
  targetCanvas,
  liveCanvas,
  diffCanvas,
}) {
  if (!apiKey) {
    throw new Error("Please enter your GEMINI_API_KEY in Settings (or switch Planner to In-Browser Complete).");
  }
  const parts = [
    `Painting Round ${roundIdx} of ${totalRounds}.`,
    `Canvas aspect: ${liveCanvas.width}x${liveCanvas.height}.`,
    `Emit at most ${maxCommands} commands in \`commands\`.`,
  ];
  if (stylePrompt) parts.push(`Artistic style guidance: ${stylePrompt}`);
  if (metrics) {
    parts.push(`Current similarity: ${metrics.similarity_pct.toFixed(2)}% | MAE: ${metrics.mae.toFixed(2)} | PSNR: ${metrics.psnr.toFixed(2)} dB.`);
    parts.push(`Highest-error 3x3 regions: ${metrics.worst_regions.join(", ")}.`);
    parts.push(`3x3 error map (%): ${JSON.stringify(metrics.grid_errors)}`);
  }
  if (historySummary) parts.push(`Previous rounds summary:\n${historySummary}`);
  if (roundIdx === 1) {
    parts.push("Image 1 is the TARGET image. The canvas starts blank white. Emit Round 1 blocking strokes starting with fill_bg.");
  } else {
    parts.push("Image 1 is TARGET. Image 2 is CURRENT painted canvas. Image 3 is ERROR HEATMAP (bright yellow = largest error; 3x3 grid shown).");
  }

  const input = [
    { type: "text", text: parts.join("\n") },
    { type: "image", data: dataUrlToB64(targetCanvas.toDataURL("image/png")), mime_type: "image/png" },
  ];
  if (roundIdx > 1) {
    input.push({ type: "image", data: dataUrlToB64(liveCanvas.toDataURL("image/png")), mime_type: "image/png" });
    input.push({ type: "image", data: dataUrlToB64(diffCanvas.toDataURL("image/png")), mime_type: "image/png" });
  }

  const res = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      model: model || "gemini-4-hydrogen",
      store: false,
      system_instruction: GEMINI_SYSTEM_INSTRUCTION,
      input,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: BRUSH_PROGRAM_JSON_SCHEMA,
      },
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || data?.message || `Gemini API error (${res.status})`);
  }
  const rawText = extractInteractionOutputText(data);
  if (!rawText) throw new Error("Gemini returned an empty response.");
  const program = parseBrushScript(rawText);
  if (program.commands.length > maxCommands) {
    program.commands = program.commands.slice(0, maxCommands);
  }
  return program;
}

// --- Built-in Sample Image Generators ---
export function createSampleDataUrl(kind) {
  const off = document.createElement("canvas");
  off.width = 640;
  off.height = 480;
  const c = off.getContext("2d");

  if (kind === "sunset") {
    const sky = c.createLinearGradient(0, 0, 0, 310);
    sky.addColorStop(0, "#1d2b53");
    sky.addColorStop(0.55, "#c85a53");
    sky.addColorStop(1, "#f7b267");
    c.fillStyle = sky;
    c.fillRect(0, 0, 640, 310);

    c.fillStyle = "#ffe58f";
    c.beginPath();
    c.arc(335, 195, 52, 0, Math.PI * 2);
    c.fill();

    c.fillStyle = "#483459";
    c.beginPath();
    c.moveTo(0, 300);
    c.quadraticCurveTo(170, 210, 360, 285);
    c.quadraticCurveTo(500, 215, 640, 285);
    c.lineTo(640, 320);
    c.lineTo(0, 320);
    c.closePath();
    c.fill();

    const lake = c.createLinearGradient(0, 310, 0, 480);
    lake.addColorStop(0, "#2b4263");
    lake.addColorStop(1, "#142030");
    c.fillStyle = lake;
    c.fillRect(0, 310, 640, 170);

    c.fillStyle = "#f7b267";
    c.fillRect(290, 330, 90, 8);
    c.fillRect(305, 355, 60, 6);
    c.fillRect(318, 378, 34, 5);

    c.fillStyle = "#16202a";
    c.beginPath();
    c.moveTo(0, 340);
    c.quadraticCurveTo(130, 315, 250, 480);
    c.lineTo(0, 480);
    c.closePath();
    c.fill();
  } else if (kind === "stilllife") {
    const bg = c.createLinearGradient(0, 0, 640, 340);
    bg.addColorStop(0, "#2f3e46");
    bg.addColorStop(1, "#52796f");
    c.fillStyle = bg;
    c.fillRect(0, 0, 640, 335);

    const table = c.createLinearGradient(0, 335, 0, 480);
    table.addColorStop(0, "#b07d56");
    table.addColorStop(1, "#6f4528");
    c.fillStyle = table;
    c.fillRect(0, 335, 640, 145);

    c.fillStyle = "rgba(25, 18, 12, 0.38)";
    c.beginPath();
    c.ellipse(355, 388, 130, 26, 0, 0, Math.PI * 2);
    c.fill();

    const vase = c.createRadialGradient(280, 215, 15, 305, 255, 115);
    vase.addColorStop(0, "#f4e9cd");
    vase.addColorStop(0.55, "#457b9d");
    vase.addColorStop(1, "#1d3557");
    c.fillStyle = vase;
    c.beginPath();
    c.moveTo(275, 140);
    c.bezierCurveTo(220, 200, 215, 325, 265, 372);
    c.lineTo(355, 372);
    c.bezierCurveTo(405, 325, 400, 200, 345, 140);
    c.closePath();
    c.fill();

    c.fillStyle = "#a8dadc";
    c.beginPath();
    c.ellipse(310, 140, 36, 10, 0, 0, Math.PI * 2);
    c.fill();

    c.strokeStyle = "#84a98c";
    c.lineWidth = 5;
    c.beginPath(); c.moveTo(302, 136); c.quadraticCurveTo(265, 78, 232, 62); c.stroke();
    c.beginPath(); c.moveTo(314, 136); c.quadraticCurveTo(348, 72, 385, 58); c.stroke();
    c.fillStyle = "#e76f51";
    c.beginPath(); c.arc(230, 62, 18, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#f4a261";
    c.beginPath(); c.arc(386, 58, 22, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#e9c46a";
    c.beginPath(); c.arc(312, 52, 16, 0, Math.PI * 2); c.fill();

    const orange1 = c.createRadialGradient(392, 346, 6, 405, 360, 42);
    orange1.addColorStop(0, "#ffd166");
    orange1.addColorStop(0.6, "#f77f00");
    orange1.addColorStop(1, "#9e2a2b");
    c.fillStyle = orange1;
    c.beginPath();
    c.arc(405, 360, 40, 0, Math.PI * 2);
    c.fill();

    const lemon = c.createRadialGradient(212, 364, 5, 222, 376, 34);
    lemon.addColorStop(0, "#fff3b0");
    lemon.addColorStop(0.7, "#f4d35e");
    lemon.addColorStop(1, "#b5830b");
    c.fillStyle = lemon;
    c.beginPath();
    c.ellipse(222, 376, 36, 26, -0.2, 0, Math.PI * 2);
    c.fill();
  } else {
    c.fillStyle = "#f4f1ea";
    c.fillRect(0, 0, 640, 480);
    c.fillStyle = "#e63946";
    c.beginPath();
    c.arc(210, 190, 95, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "#1d3557";
    c.fillRect(320, 85, 210, 210);
    c.fillStyle = "#ffb703";
    c.beginPath();
    c.moveTo(110, 410);
    c.lineTo(280, 230);
    c.lineTo(440, 410);
    c.closePath();
    c.fill();
    c.fillStyle = "#2a9d8f";
    c.beginPath();
    c.arc(485, 360, 75, 0, Math.PI * 2);
    c.fill();
  }
  return off.toDataURL("image/png");
}
