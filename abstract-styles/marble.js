(() => {
  'use strict';

  const engine = window.AbstractEngine;
  if (!engine || typeof engine.registerStyle !== 'function' || !engine.core) {
    return;
  }

  const {
    clamp,
    lerp,
    smoothstep,
    hashSeed,
    createRng,
    createSimplex2D,
    shiftOklabColor
  } = engine.core;

  const TILE_SIZE = 256;
  const TILE_MASK = TILE_SIZE - 1;
  const WARP_TILE_SPAN = 220;
  const GRAIN_TILE_SPAN = 140;

  // Virtual units: sampling step of the vein curves, lookup cell size, largest stretch of the rock frame.
  const STRAND_STEP = 2;
  const CELL_U = 8;
  const CELL_F = 8;
  const MAX_STRETCH = 2.6;

  const SRGB_LUT_SIZE = 4096;
  const SRGB_LUT_MAX = SRGB_LUT_SIZE - 1;
  const EXP_LUT_SIZE = 1024;
  const EXP_LUT_MAX = 12;
  const EXP_LUT_SCALE = (EXP_LUT_SIZE - 1) / EXP_LUT_MAX;

  // 4x4 Bayer matrix normalized to [-0.5, 0.5) prevents subtle stone-gradient banding.
  const BAYER_4X4 = new Float32Array([
    0, 8, 2, 10,
    12, 4, 14, 6,
    3, 11, 1, 9,
    15, 7, 13, 5
  ].map(value => value / 16 - 0.5));

  const SRGB_SQRT_LUT = new Float32Array(SRGB_LUT_SIZE);
  for (let i = 0; i < SRGB_LUT_SIZE; i += 1) {
    const t = i / SRGB_LUT_MAX;
    const linear = t * t;
    const srgb = linear <= 0.0031308
      ? 12.92 * linear
      : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
    SRGB_SQRT_LUT[i] = clamp(srgb * 255, 0, 255);
  }

  const EXP_LUT = new Float32Array(EXP_LUT_SIZE);
  for (let i = 0; i < EXP_LUT_SIZE; i += 1) {
    EXP_LUT[i] = Math.exp(-i / EXP_LUT_SCALE);
  }

  function fastNegExp(value) {
    if (value <= 0) return 1;
    if (value >= EXP_LUT_MAX) return 0;
    const pos = value * EXP_LUT_SCALE;
    const idx = pos | 0;
    return EXP_LUT[idx] + (EXP_LUT[idx + 1] - EXP_LUT[idx]) * (pos - idx);
  }

  function linearToSrgbFloat(value) {
    if (value <= 0) return 0;
    if (value >= 1) return 255;
    const pos = Math.sqrt(value) * SRGB_LUT_MAX;
    const idx = pos | 0;
    if (idx >= SRGB_LUT_MAX) return 255;
    return SRGB_SQRT_LUT[idx] + (SRGB_SQRT_LUT[idx + 1] - SRGB_SQRT_LUT[idx]) * (pos - idx);
  }

  function oklabToLinearOut(L, a, ob, out) {
    const targetL = clamp(L, 0.025, 0.975);
    let lC = targetL + 0.3963377774 * a + 0.2158037573 * ob;
    let mC = targetL - 0.1055613458 * a - 0.0638541728 * ob;
    let sC = targetL - 0.0894841775 * a - 1.2914855480 * ob;
    let l = lC * lC * lC;
    let m = mC * mC * mC;
    let s = sC * sC * sC;
    let r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    let g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    let b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

    if (r < 0 || r > 1 || g < 0 || g > 1 || b < 0 || b > 1) {
      let lo = 0;
      let hi = 1;
      for (let step = 0; step < 6; step += 1) {
        const mid = (lo + hi) * 0.5;
        const ca = a * mid;
        const cb = ob * mid;
        lC = targetL + 0.3963377774 * ca + 0.2158037573 * cb;
        mC = targetL - 0.1055613458 * ca - 0.0638541728 * cb;
        sC = targetL - 0.0894841775 * ca - 1.2914855480 * cb;
        l = lC * lC * lC;
        m = mC * mC * mC;
        s = sC * sC * sC;
        const cr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
        const cg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
        const cbv = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
        if (cr >= 0 && cr <= 1 && cg >= 0 && cg <= 1 && cbv >= 0 && cbv <= 1) {
          lo = mid;
          r = cr;
          g = cg;
          b = cbv;
        } else {
          hi = mid;
        }
      }
      if (lo === 0) {
        r = g = b = targetL * targetL * targetL;
      }
    }

    out[0] = clamp(r, 0, 1);
    out[1] = clamp(g, 0, 1);
    out[2] = clamp(b, 0, 1);
  }

  function oklabDist(first, second) {
    const dL = (first.L - second.L) * 1.15;
    const da = first.a - second.a;
    const db = first.b - second.b;
    return Math.sqrt(dL * dL + da * da + db * db);
  }

  function ensureMarbleContrast(color, bodyBase, minDist, preferDir) {
    if (oklabDist(color, bodyBase) >= minDist) return color;
    const primaryDir = preferDir !== 0
      ? preferDir
      : (bodyBase.L > 0.54 ? -1 : 1);

    let best = color;
    let bestDist = oklabDist(color, bodyBase);
    for (let pass = 0; pass < 2; pass += 1) {
      const dir = pass === 0 ? primaryDir : -primaryDir;
      for (let step = 1; step <= 18; step += 1) {
        const nextL = color.L + dir * step * 0.022;
        if (nextL < 0.045 || nextL > 0.955) break;
        const cScale = dir < 0 ? 1.04 : 0.95;
        const candidate = shiftOklabColor(color, nextL - color.L, cScale);
        const dist = oklabDist(candidate, bodyBase);
        if (dist > bestDist) {
          best = candidate;
          bestDist = dist;
        }
        if (dist >= minDist) return candidate;
      }
    }
    return best;
  }

  function mixLabClean(l0, a0, b0, c0, l1, a1, b1, c1, amount, out) {
    let t = clamp(amount, 0, 1);
    // Steepen near-complementary transitions so mineral blends never sit in muddy grey.
    const dot = a0 * a1 + b0 * b1;
    if (dot < -0.005 && c0 > 0.045 && c1 > 0.045) {
      t = t < 0.5
        ? 0.5 * Math.pow(2 * t, 1.42)
        : 1 - 0.5 * Math.pow(2 * (1 - t), 1.42);
    }
    out[0] = l0 + (l1 - l0) * t;
    out[1] = a0 + (a1 - a0) * t;
    out[2] = b0 + (b1 - b0) * t;
  }

  // Very saturated colours on dark stone read as neon paint; pull them a little towards the body.
  function settleIntoStone(color, body) {
    const amount = 0.24 * smoothstep(0.12, 0.24, color.C) * (1 - smoothstep(0.42, 0.70, body.L));
    const L = lerp(color.L, body.L, amount);
    const a = lerp(color.a, body.a, amount);
    const b = lerp(color.b, body.b, amount);
    return { L, a, b, C: Math.hypot(a, b) };
  }

  function buildMarblePalette(palette, seed) {
    const rng = createRng(hashSeed(seed, 'marble-colors'));
    const entries = palette.entries;
    const count = entries.length;
    const dominant = entries[0];
    const isAllDark = palette.isAllDark;
    const isAllLight = palette.isAllLight;

    let minL = 1;
    let maxL = 0;
    for (let i = 0; i < count; i += 1) {
      if (entries[i].L < minL) minL = entries[i].L;
      if (entries[i].L > maxL) maxL = entries[i].L;
    }
    const lSpan = Math.max(0.05, maxL - minL);

    let bodyBase = dominant;
    if (dominant.L > 0.945) {
      bodyBase = shiftOklabColor(dominant, 0.945 - dominant.L, 1.0);
    } else if (dominant.L < 0.06) {
      bodyBase = shiftOklabColor(dominant, 0.06 - dominant.L, 0.96);
    }

    const isLightStone = bodyBase.L >= 0.52;
    const preferDir = isAllDark ? 1 : (isAllLight ? -1 : (isLightStone ? -1 : 1));

    const cloudColor = count === 1
      ? shiftOklabColor(bodyBase, isLightStone ? -0.055 : 0.072, 1.04)
      : entries[1];

    // Keep complementary or extreme-contrast cloud zones subtle so the calm body stays clean.
    const cloudDot = bodyBase.a * cloudColor.a + bodyBase.b * cloudColor.b;
    const cloudDist = oklabDist(bodyBase, cloudColor);
    const cloudTintMax = (cloudDot < -0.005 || cloudDist > 0.48) ? 0.15 : 0.19;

    const candidates = [];
    if (count > 1) {
      for (let i = 1; i < count; i += 1) {
        let item = entries[i];
        if (isAllDark) {
          const norm = (item.L - minL) / lSpan;
          const targetL = clamp(0.32 + norm * 0.34, 0.30, 0.68);
          item = shiftOklabColor(item, targetL - item.L, item.C > 0.012 ? 1.06 : 1.0);
        } else if (isAllLight) {
          const norm = (item.L - minL) / lSpan;
          const targetL = clamp(0.44 + norm * 0.28, 0.42, 0.74);
          item = shiftOklabColor(item, targetL - item.L, item.C > 0.01 ? 1.15 : 1.0);
        }
        const minC = isAllLight ? 0.13 : 0.15;
        candidates.push(ensureMarbleContrast(item, bodyBase, minC, preferDir));
      }
    }

    // Main vein = palette colour with the strongest lightness contrast to the dominant body.
    let mainCandIdx = 0;
    let mainVein;
    if (count === 1) {
      mainVein = shiftOklabColor(bodyBase, isLightStone ? -0.26 : 0.32, isLightStone ? 1.04 : 0.92);
    } else {
      let bestScore = -Infinity;
      for (let i = 0; i < candidates.length; i += 1) {
        const rawDL = Math.abs(entries[i + 1].L - bodyBase.L);
        const adjDL = Math.abs(candidates[i].L - bodyBase.L);
        const score = rawDL * 1.0 + adjDL * 0.35 + (i === 0 ? 0.015 : 0);
        if (score > bestScore) {
          bestScore = score;
          mainCandIdx = i;
        }
      }
      mainVein = ensureMarbleContrast(candidates[mainCandIdx], bodyBase, 0.20, preferDir);
    }
    mainVein = settleIntoStone(mainVein, bodyBase);
    if (oklabDist(mainVein, bodyBase) < 0.18) {
      mainVein = ensureMarbleContrast(mainVein, bodyBase, 0.18, preferDir);
    }

    const mainPoolLight = shiftOklabColor(
      mainVein,
      mainVein.L < 0.84 ? 0.082 : 0.036,
      mainVein.C > 0.01 ? 0.90 : 1.0
    );
    const mainSeamDark = shiftOklabColor(
      mainVein,
      mainVein.L > 0.24 ? -0.115 : -0.055,
      mainVein.C > 0.01 ? 1.06 : 1.0
    );

    // Metallic accent runs inside or along the edge of main veins.
    let metalCandIdx = -1;
    let metallicBase;
    if (count === 1) {
      metallicBase = shiftOklabColor(
        bodyBase,
        isLightStone ? -0.17 : 0.35,
        bodyBase.C > 0.012 ? 1.15 : 1.0
      );
    } else if (count === 2) {
      metallicBase = shiftOklabColor(
        mainVein,
        mainVein.L < 0.62 ? 0.13 : -0.13,
        mainVein.C > 0.012 ? 1.12 : 1.0
      );
    } else {
      let bestScore = -Infinity;
      for (let i = 0; i < candidates.length; i += 1) {
        if (i === mainCandIdx) continue;
        const c = candidates[i];
        const warmBonus = Math.max(0, c.b * 1.5 + c.a * 0.7);
        const sepFromMain = Math.min(oklabDist(c, mainVein), 0.35);
        const score = c.C * 1.9 + warmBonus * 0.9 + sepFromMain * 0.65 + (i >= 1 ? 0.035 : 0) + rng() * 0.015;
        if (score > bestScore) {
          bestScore = score;
          metalCandIdx = i;
        }
      }
      metallicBase = ensureMarbleContrast(candidates[metalCandIdx], bodyBase, 0.17, preferDir);
    }

    const metallicDark = shiftOklabColor(
      metallicBase,
      metallicBase.L > 0.34 ? -0.18 : -0.10,
      metallicBase.C > 0.01 ? 1.08 : 1.0
    );
    const metallicLight = shiftOklabColor(
      metallicBase,
      metallicBase.L < 0.80 ? 0.19 : 0.10,
      metallicBase.C > 0.01 ? 0.84 : 1.0
    );

    // Branches, companions and stains share all remaining palette colours (up to 12).
    const regionSwatches = [];

    if (count === 1) {
      const s0 = shiftOklabColor(bodyBase, isLightStone ? -0.16 : 0.20, 1.02);
      const s1 = shiftOklabColor(bodyBase, isLightStone ? -0.33 : 0.38, 0.94);
      regionSwatches.push(s0, s1);
    } else if (count === 2) {
      const s1 = shiftOklabColor(mainVein, isLightStone ? 0.075 : -0.075, 0.96);
      regionSwatches.push(mainVein, s1);
    } else {
      for (let i = 0; i < candidates.length; i += 1) {
        if (i === mainCandIdx) continue;
        regionSwatches.push(settleIntoStone(candidates[i], bodyBase));
      }
    }

    return {
      bodyBase,
      cloudColor,
      cloudTintMax,
      mainVein,
      mainPoolLight,
      mainSeamDark,
      metallicBase,
      metallicDark,
      metallicLight,
      regionSwatches
    };
  }

  // Seamless periodic 2D gradient noise tiles for sub-grid mineral tooth and crystalline grain.
  function createNoiseTiles(seed) {
    const rng = createRng(hashSeed(seed, 'marble-tile'));

    function buildPeriodicTile(octaves) {
      const tile = new Float32Array(TILE_SIZE * TILE_SIZE);
      for (let o = 0; o < octaves.length; o += 1) {
        const period = octaves[o][0];
        const weight = octaves[o][1];
        const count = period * period;
        const gx = new Float32Array(count);
        const gy = new Float32Array(count);
        for (let i = 0; i < count; i += 1) {
          const ang = rng() * Math.PI * 2;
          gx[i] = Math.cos(ang);
          gy[i] = Math.sin(ang);
        }
        const scale = period / TILE_SIZE;
        const amp = weight * 1.414;
        for (let y = 0; y < TILE_SIZE; y += 1) {
          const fy = y * scale;
          const y0 = fy | 0;
          const y1 = y0 + 1 < period ? y0 + 1 : 0;
          const dy = fy - y0;
          const v = dy * dy * dy * (dy * (dy * 6 - 15) + 10);
          const r0 = y0 * period;
          const r1 = y1 * period;
          const dstRow = y * TILE_SIZE;
          for (let x = 0; x < TILE_SIZE; x += 1) {
            const fx = x * scale;
            const x0 = fx | 0;
            const x1 = x0 + 1 < period ? x0 + 1 : 0;
            const dx = fx - x0;
            const u = dx * dx * dx * (dx * (dx * 6 - 15) + 10);
            const i00 = r0 + x0;
            const i10 = r0 + x1;
            const i01 = r1 + x0;
            const i11 = r1 + x1;
            const nx0 = lerp(gx[i00] * dx + gy[i00] * dy, gx[i10] * (dx - 1) + gy[i10] * dy, u);
            const nx1 = lerp(gx[i01] * dx + gy[i01] * (dy - 1), gx[i11] * (dx - 1) + gy[i11] * (dy - 1), u);
            tile[dstRow + x] += (nx0 + (nx1 - nx0) * v) * amp;
          }
        }
      }
      return tile;
    }

    const warpX = buildPeriodicTile([[6, 0.68], [14, 0.32]]);
    const warpY = buildPeriodicTile([[6, 0.68], [14, 0.32]]);
    const grain = buildPeriodicTile([[14, 0.54], [32, 0.46]]);
    return { warpX, warpY, grain };
  }

  function createGeology(virtualW, virtualH, distortion, seed) {
    const rng = createRng(hashSeed(seed, 'marble-geo'));
    const halfW = virtualW * 0.5;
    const halfH = virtualH * 0.5;
    const refDim = Math.sqrt(virtualW * virtualH);
    const diagHalf = 0.5 * Math.hypot(virtualW, virtualH);

    // Diagonal foliation angle avoiding rigid horizontal or vertical axes.
    const quad = Math.floor(rng() * 4);
    const mainAngle = quad * (Math.PI * 0.5) + 0.34 + rng() * 0.84;
    const cosA = Math.cos(mainAngle);
    const sinA = Math.sin(mainAngle);

    const halfAlong = Math.abs(halfW * cosA) + Math.abs(halfH * sinA);
    const halfAcross = Math.abs(halfW * sinA) + Math.abs(halfH * cosA);

    // Broad oblique light vector for the soft +-0.02 L polish gradient.
    const lightAngle = mainAngle + (rng() < 0.5 ? 1 : -1) * (0.72 + rng() * 0.48);
    const lightX = Math.cos(lightAngle);
    const lightY = Math.sin(lightAngle);

    // Fault offsets activate in the upper half of distortion.
    const faultPower = smoothstep(0.45, 1.0, distortion);
    const faultWidth = lerp(16.0, 4.4, faultPower);
    const invFaultWidth = 1 / faultWidth;
    const faultCount = 3;
    const faults = [];
    for (let k = 0; k < faultCount; k += 1) {
      const fSide = (k & 1) === 0 ? 1 : -1;
      const fAng = mainAngle + fSide * (0.78 + rng() * 0.50);
      const ftx = Math.cos(fAng);
      const fty = Math.sin(fAng);
      const fnx = -fty;
      const fny = ftx;
      const baseOff = ((k - 1) * 0.27 + (rng() - 0.5) * 0.14) * refDim;
      const slipDir = rng() < 0.5 ? 1 : -1;
      const maxSlip = (k === 0 ? 74 : (k === 1 ? 54 : 38)) * (0.82 + rng() * 0.36);
      faults.push({
        ftx,
        fty,
        fnx,
        fny,
        offset: baseOff,
        slip: slipDir * maxSlip * faultPower,
        wobbleAmp: (9 + rng() * 14) * (0.35 + 0.65 * faultPower),
        wobbleFreq: 0.0040 + rng() * 0.0024,
        wobblePhase: rng() * Math.PI * 2
      });
    }

    function applyFaultShear(vx, vy, out) {
      if (faultPower <= 0.001) {
        out[0] = vx;
        out[1] = vy;
        return;
      }
      let cx = vx - halfW;
      let cy = vy - halfH;
      for (let k = 0; k < faultCount; k += 1) {
        const f = faults[k];
        const along = cx * f.ftx + cy * f.fty;
        const sd = cx * f.fnx + cy * f.fny - f.offset
          + Math.sin(along * f.wobbleFreq + f.wobblePhase) * f.wobbleAmp;
        const shift = Math.tanh(sd * invFaultWidth) * f.slip;
        cx -= f.ftx * shift;
        cy -= f.fty * shift;
      }
      out[0] = cx + halfW;
      out[1] = cy + halfH;
    }

    return {
      halfW,
      halfH,
      diagHalf,
      cosA,
      sinA,
      halfAlong,
      halfAcross,
      lightX,
      lightY,
      applyFaultShear
    };
  }

  function catmullRomWeights(t, out) {
    const t2 = t * t;
    const t3 = t2 * t;
    out[0] = -0.5 * t3 + t2 - 0.5 * t;
    out[1] = 1.5 * t3 - 2.5 * t2 + 1.0;
    out[2] = -1.5 * t3 + 2.0 * t2 + 0.5 * t;
    out[3] = 0.5 * t3 - 0.5 * t2;
  }

  function buildCubicXTable(width, gridSize) {
    const i0 = new Int32Array(width);
    const i1 = new Int32Array(width);
    const i2 = new Int32Array(width);
    const i3 = new Int32Array(width);
    const w0 = new Float32Array(width);
    const w1 = new Float32Array(width);
    const w2 = new Float32Array(width);
    const w3 = new Float32Array(width);
    const tmp = [0, 0, 0, 0];
    const maxG = gridSize - 1;
    const invW = 1 / width;

    for (let x = 0; x < width; x += 1) {
      const fx = ((x + 0.5) * invW) * maxG;
      const idx = clamp(Math.floor(fx), 0, gridSize - 2);
      catmullRomWeights(fx - idx, tmp);
      i0[x] = idx > 0 ? idx - 1 : 0;
      i1[x] = idx;
      i2[x] = idx + 1;
      i3[x] = idx + 2 < gridSize ? idx + 2 : maxG;
      w0[x] = tmp[0];
      w1[x] = tmp[1];
      w2[x] = tmp[2];
      w3[x] = tmp[3];
    }
    return { i0, i1, i2, i3, w0, w1, w2, w3 };
  }

  // Every vein is a curve F = center(u) in one shared warped rock frame (u along the veins, F across).
  // Lines in a nearly linear field cannot close into rings or break into islands, and branches start
  // exactly on their parent, so the network stays connected for every seed.
  function createStrands(geo, pal, complexity, distortion, flow, seed) {
    const { diagHalf, halfAlong, halfAcross } = geo;
    const span = diagHalf + 260;
    const count = Math.ceil((span * 2) / STRAND_STEP) + 1;
    const noise = createSimplex2D(createRng(hashSeed(seed, 'marble-strand-noise')));
    const jag = lerp(0.35, 1.25, distortion);

    const colorRng = createRng(hashSeed(seed, 'marble-strand-color'));
    const swatches = pal.regionSwatches.slice();
    let swatchCursor = Math.floor(colorRng() * swatches.length);
    function nextSwatch() {
      swatchCursor = (swatchCursor + 1) % swatches.length;
      return swatches[swatchCursor];
    }

    function createStrand(kind, color) {
      return {
        kind,
        color,
        center: new Float32Array(count),
        left: new Float32Array(count),
        right: new Float32Array(count),
        alpha: new Float32Array(count),
        slope: new Float32Array(count),
        first: 0,
        last: count - 1
      };
    }

    // Slanted curves are measured perpendicular to themselves, not along F.
    function finishStrand(strand) {
      const c = strand.center;
      for (let i = 0; i < count; i += 1) {
        const a = i > 0 ? i - 1 : 0;
        const b = i < count - 1 ? i + 1 : count - 1;
        const g = (c[b] - c[a]) / ((b - a) * STRAND_STEP);
        strand.slope[i] = 1 / Math.sqrt(1 + g * g);
      }
      return strand;
    }

    // Independent outlines on both sides give the irregular, chipped look of mineral fillings.
    function edgeNoise(u, row) {
      return 1 + jag * (noise(u * (1 / 58), row) * 0.34 + noise(u * (1 / 21), row + 5.3) * 0.20);
    }

    const mains = [];
    const mainRng = createRng(hashSeed(seed, 'marble-mains'));
    const sideSign = mainRng() < 0.5 ? 1 : -1;
    const slots = [
      (mainRng() - 0.5) * 0.36,
      sideSign * (0.24 + mainRng() * 0.14),
      -sideSign * (0.52 + mainRng() * 0.16),
      sideSign * (0.62 + mainRng() * 0.16),
      -sideSign * (0.84 + mainRng() * 0.10)
    ];
    const mainStart = [-1, 0.04, 0.28, 0.52, 0.74];
    const mainSize = [1, 0.54, 0.72, 0.48, 0.42];
    const richness = lerp(0.72, 1.42, complexity);
    // Without a common current the systems cross at wider angles and link into an irregular net.
    const netting = 1 - flow;

    for (let k = 0; k < slots.length; k += 1) {
      const row = 40 + mainRng() * 400;
      const drift = (mainRng() - 0.5) * lerp(0.62, 0.08, flow);
      const wander = lerp(16, 46, distortion);
      const stainSide = mainRng() < 0.5 ? 1 : -1;
      const metalRow = 500 + mainRng() * 200;
      const reveal = k === 0 ? 1 : smoothstep(mainStart[k], mainStart[k] + 0.24, complexity);
      if (reveal <= 0) continue;

      const strand = createStrand('main', pal.mainVein);
      strand.stainSide = stainSide;
      strand.stainColor = nextSwatch();
      strand.reveal = reveal;
      strand.metalPos = new Float32Array(count);
      strand.metal = new Float32Array(count);
      const size = mainSize[k] * lerp(0.55, 1, reveal) * richness;
      for (let i = 0; i < count; i += 1) {
        const u = i * STRAND_STEP - span;
        strand.center[i] = (slots[0] + (k > 0 ? slots[k] : 0)) * halfAcross * (k > 0 ? 0.92 : 1)
          + drift * u
          + noise(u * (1 / 430), row) * wander
          + noise(u * (1 / 150), row + 9.1) * wander * 0.34;
        const swell = smoothstep(0.18, 0.86, noise(u * (1 / 250), row + 21.7));
        const thick = (1.5 + 1.5 * (noise(u * (1 / 120), row + 33.4) + 1) + 15 * swell * swell) * size + 0.5;
        strand.left[i] = thick * 0.5 * edgeNoise(u, row + 51.2);
        strand.right[i] = thick * 0.5 * edgeNoise(u, row + 77.8);
        strand.alpha[i] = reveal * lerp(0.62, 1, smoothstep(-0.55, 0.15, noise(u * (1 / 210), row + 93.5)));
        strand.metalPos[i] = noise(u * (1 / 170), metalRow) * 0.72;
        strand.metal[i] = smoothstep(0.02, 0.42, noise(u * (1 / 260), metalRow + 11.6)) * reveal;
      }
      mains.push(finishStrand(strand));
    }

    // Thin companions wander around a main vein and merge with it wherever their offset passes zero.
    const companions = [];
    const companionStart = [-1, 0.20, 0.56];
    for (let k = 0; k < mains.length; k += 1) {
      const rng = createRng(hashSeed(seed, `marble-companion-${k}`));
      for (let j = 0; j < companionStart.length; j += 1) {
        const row = 700 + rng() * 300;
        const reach = 14 + rng() * 34;
        const base = (0.42 + rng() * 0.80) * richness;
        const reveal = mains[k].reveal * smoothstep(companionStart[j], companionStart[j] + 0.28, complexity);
        const color = rng() < 0.28 ? pal.mainVein : nextSwatch();
        if (reveal <= 0) continue;
        const strand = createStrand('branch', color);
        for (let i = 0; i < count; i += 1) {
          const u = i * STRAND_STEP - span;
          strand.center[i] = mains[k].center[i]
            + (noise(u * (1 / 230), row) + noise(u * (1 / 74), row + 6.6) * 0.16) * reach;
          const half = base * (0.62 + 0.75 * smoothstep(-0.2, 0.8, noise(u * (1 / 140), row + 14.2))) * lerp(0.6, 1, reveal);
          strand.left[i] = half * edgeNoise(u, row + 23.1);
          strand.right[i] = half * edgeNoise(u, row + 31.9);
          strand.alpha[i] = reveal * lerp(0.16, 0.86, smoothstep(-0.5, 0.45, noise(u * (1 / 190), row + 45.7)));
        }
        companions.push(finishStrand(strand));
      }
    }

    // Branches leave their parent in a smooth fork and thin out to nothing.
    function growBranch(parent, rng, kind, color, start, reach, halfWidth, strength) {
      const dir = rng() < 0.5 ? 1 : -1;
      const side = rng() < 0.5 ? 1 : -1;
      const steep = Math.tan(clamp(lerp(1.02, 0.24, Math.pow(flow, 0.8)) * (0.78 + rng() * 0.44), 0.12, 1.16));
      const fork = 26 + rng() * 34;
      const row = 1100 + rng() * 500;
      const wobble = lerp(9, 30, distortion);
      const strand = createStrand(kind, color);
      const origin = clamp(Math.round((start + span) / STRAND_STEP), 0, count - 1);
      const steps = Math.round(reach / STRAND_STEP);
      const base = parent.center[origin];
      for (let i = 0; i < count; i += 1) {
        const x = (i - origin) * dir * STRAND_STEP;
        if (x < 0) {
          strand.center[i] = parent.center[i];
          continue;
        }
        const u = i * STRAND_STEP - span;
        // Follow the parent first, then leave it at the branch angle.
        const leave = 1 - fastNegExp(x / fork);
        const own = base + side * steep * (x - fork * leave)
          + (noise(u * (1 / 120), row) + noise(u * (1 / 38), row + 8.8) * 0.30) * Math.min(x * 0.22, wobble);
        strand.center[i] = lerp(parent.center[i], own, smoothstep(0, fork * 2.2, x));
        const t = x / reach;
        if (t >= 1) continue;
        const half = halfWidth * Math.pow(1 - t, 0.7) * (0.72 + 0.42 * noise(u * (1 / 90), row + 19.4));
        strand.left[i] = half * edgeNoise(u, row + 27.3);
        strand.right[i] = half * edgeNoise(u, row + 35.6);
        strand.alpha[i] = strength * (1 - smoothstep(0.62, 1, t))
          * lerp(0.60, 1, smoothstep(-0.5, 0.3, noise(u * (1 / 130), row + 41.2)));
      }
      strand.first = dir > 0 ? origin : Math.max(0, origin - steps);
      strand.last = dir > 0 ? Math.min(count - 1, origin + steps) : origin;
      return finishStrand(strand);
    }

    const branches = [];
    const branchStart = [-0.24, 0.04, 0.24, 0.44, 0.62, 0.78];
    for (let k = 0; k < mains.length; k += 1) {
      const rng = createRng(hashSeed(seed, `marble-branch-${k}`));
      const phase = rng();
      for (let j = 0; j < branchStart.length; j += 1) {
        // Low-discrepancy positions keep forks from piling up in one place.
        const place = ((phase + j * 0.618) % 1) * 2 - 1;
        const reach = lerp(220, 560, rng()) * lerp(1.45, 1.05, flow);
        const half = (0.75 + 2.1 * rng() * rng()) * richness * (1 + netting * 0.45);
        const reveal = mains[k].reveal * smoothstep(branchStart[j], branchStart[j] + 0.26, complexity);
        const color = rng() < 0.22 ? pal.mainVein : nextSwatch();
        const branch = growBranch(
          mains[k], rng, 'branch', color, place * halfAlong * 0.92, reach, half * lerp(0.5, 1, reveal), reveal * 0.94
        );
        if (reveal > 0) branches.push(branch);
      }
    }

    const hairs = [];
    const hairRng = createRng(hashSeed(seed, 'marble-hair'));
    for (let j = 0; j < 22; j += 1) {
      const rng = createRng(hashSeed(seed, `marble-hair-${j}`));
      const pick = hairRng();
      const place = (hairRng() * 2 - 1) * 0.95;
      const start = (j / 22) * 0.95 - 0.12;
      const reveal = smoothstep(start, start + 0.20, complexity);
      if (reveal <= 0) continue;
      const pool = branches.length > 0 && pick > 0.42 ? branches : mains;
      const parent = pool[Math.floor(((pick * 7.31) % 1) * pool.length)];
      let at = place * halfAlong;
      if (pool === branches) {
        at = lerp(parent.first, parent.last, 0.25 + 0.4 * (place * 0.5 + 0.5)) * STRAND_STEP - span;
      }
      hairs.push(growBranch(
        parent, rng, 'hair', pal.mainVein, at, lerp(160, 460, rng()), 0.32 + rng() * 0.24, reveal * lerp(0.26, 0.52, rng())
      ));
    }

    return { span, count, mains, thin: hairs.concat(branches, companions) };
  }

  // Lookup of the thin strands near a point of the (u, F) plane, so each pixel tests only one or two.
  function buildStrandCells(strands, maxStretch) {
    const { span, count, thin } = strands;
    const cols = Math.ceil((span * 2) / CELL_U);
    const rows = Math.ceil((span * 2) / CELL_F);
    const perCol = Math.round(CELL_U / STRAND_STEP);
    const starts = new Int32Array(cols * rows + 1);
    const ranges = [];
    for (let s = 0; s < thin.length; s += 1) {
      const strand = thin[s];
      for (let col = Math.floor(strand.first / perCol); col <= Math.min(cols - 1, Math.floor(strand.last / perCol)); col += 1) {
        const i1 = Math.min(count - 1, (col + 1) * perCol);
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = col * perCol; i <= i1; i += 1) {
          if (strand.alpha[i] <= 0 && strand.alpha[Math.min(count - 1, i + 1)] <= 0) continue;
          const reach = (Math.max(strand.left[i], strand.right[i]) + 4) * maxStretch / strand.slope[i];
          lo = Math.min(lo, strand.center[i] - reach);
          hi = Math.max(hi, strand.center[i] + reach);
        }
        const r0 = Math.max(0, Math.floor((lo + span) / CELL_F));
        const r1 = Math.min(rows - 1, Math.floor((hi + span) / CELL_F));
        for (let r = r0; r <= r1; r += 1) {
          ranges.push(r * cols + col, s);
          starts[r * cols + col + 1] += 1;
        }
      }
    }
    for (let i = 0; i < cols * rows; i += 1) starts[i + 1] += starts[i];
    const fill = starts.slice();
    const items = new Int32Array(ranges.length / 2);
    for (let i = 0; i < ranges.length; i += 2) {
      items[fill[ranges[i]]] = ranges[i + 1];
      fill[ranges[i]] += 1;
    }
    return { cols, rows, starts, items };
  }

  async function buildStoneFields(virtualW, virtualH, geo, distortion, flow, seed, slicer) {
    // Nested 2:1 virtual grids (5 and 2.5 units) guarantee identical composition at any output resolution.
    const cw = Math.max(41, Math.round(virtualW / 5) + 1);
    const ch = Math.max(41, Math.round(virtualH / 5) + 1);
    const gw = (cw - 1) * 2 + 1;
    const gh = (ch - 1) * 2 + 1;
    const cTotal = cw * ch;
    const gTotal = gw * gh;

    const dxC = virtualW / (cw - 1);
    const dyC = virtualH / (ch - 1);
    const invDxC = 1 / dxC;
    const invDyC = 1 / dyC;

    // Separate deterministic noise streams per geological role.
    const warpRng = createRng(hashSeed(seed, 'marble-warp'));
    const noiseW1 = createSimplex2D(warpRng);
    const noiseW2 = createSimplex2D(warpRng);
    const noiseW3 = createSimplex2D(warpRng);
    const noiseW4 = createSimplex2D(warpRng);
    const oxW1u = (warpRng() - 0.5) * 60;
    const oyW1u = (warpRng() - 0.5) * 60;
    const oxW1v = (warpRng() - 0.5) * 60;
    const oyW1v = (warpRng() - 0.5) * 60;
    const oxW2u = (warpRng() - 0.5) * 60;
    const oyW2u = (warpRng() - 0.5) * 60;
    const oxW2v = (warpRng() - 0.5) * 60;
    const oyW2v = (warpRng() - 0.5) * 60;
    const oxW3u = (warpRng() - 0.5) * 60;
    const oyW3u = (warpRng() - 0.5) * 60;
    const oxW3v = (warpRng() - 0.5) * 60;
    const oyW3v = (warpRng() - 0.5) * 60;
    const oxW4u = (warpRng() - 0.5) * 60;
    const oyW4u = (warpRng() - 0.5) * 60;
    const oxW4v = (warpRng() - 0.5) * 60;
    const oyW4v = (warpRng() - 0.5) * 60;

    const bodyRng = createRng(hashSeed(seed, 'marble-body'));
    const noiseBody = createSimplex2D(bodyRng);
    const noiseCloud = createSimplex2D(bodyRng);
    const oxBody = (bodyRng() - 0.5) * 60;
    const oyBody = (bodyRng() - 0.5) * 60;
    const oxCloud = (bodyRng() - 0.5) * 60;
    const oyCloud = (bodyRng() - 0.5) * 60;
    // 4-octave shared warp: wavelengths ~600, ~260, ~110 (coarse grid) and ~45 (2.5-unit grid).
    const dPow = Math.pow(distortion, 0.95);
    const amp1 = lerp(34, 196, dPow);
    const amp2 = lerp(15, 90, dPow);
    const amp3 = lerp(6.5, 39, dPow);
    const amp4 = lerp(3.0, 15.5, dPow);

    // The veins use the same noise with smaller amplitudes: the frame stays monotonic across the slab,
    // so their curves bend and jitter with the stone but hardly ever fold into loops.
    const calmFlow = lerp(lerp(1.45, 0.92, distortion), 0.60, flow);
    const vein1 = lerp(26, 104, distortion) * calmFlow;
    const vein2 = lerp(7, 25, distortion) * calmFlow;
    const vein3 = lerp(2.2, 7.6, distortion);
    const vein4 = lerp(0.8, 2.6, distortion);

    const { halfW, halfH, cosA, sinA, applyFaultShear } = geo;

    // Stage 1: Smooth padded 5-unit warp field (octaves 1..3) so fault offsets stay crisp without coarse smearing.
    const pad = 22;
    const pw = cw + pad * 2;
    const ph = ch + pad * 2;
    const pTotal = pw * ph;
    const wCoarseU = new Float32Array(pTotal);
    const wCoarseV = new Float32Array(pTotal);
    const vCoarseU = new Float32Array(pTotal);
    const vCoarseV = new Float32Array(pTotal);

    for (let py = 0; py < ph; py += 1) {
      if ((py & 15) === 0 && !(await slicer.maybeYield())) return null;
      const vy = (py - pad) * dyC;
      const relY = vy - halfH;
      const row = py * pw;
      for (let px = 0; px < pw; px += 1) {
        const vx = (px - pad) * dxC;
        const relX = vx - halfW;
        const u = relX * cosA + relY * sinA;
        const v = -relX * sinA + relY * cosA;

        const d1u = noiseW1(u * (1 / 600) + oxW1u, v * (1 / 600) + oyW1u);
        const d1v = noiseW1(u * (1 / 600) + oxW1v, v * (1 / 600) + oyW1v);

        const u2 = u + amp1 * d1u * 0.32;
        const v2 = v + amp1 * d1v * 0.32;
        const d2u = noiseW2(u2 * (1 / 260) + oxW2u, v2 * (1 / 260) + oyW2u);
        const d2v = noiseW2(u2 * (1 / 260) + oxW2v, v2 * (1 / 260) + oyW2v);

        const u3 = u + amp1 * d1u * 0.22;
        const v3 = v + amp1 * d1v * 0.22;
        const d3u = noiseW3(u3 * (1 / 110) + oxW3u, v3 * (1 / 110) + oyW3u);
        const d3v = noiseW3(u3 * (1 / 110) + oxW3v, v3 * (1 / 110) + oyW3v);

        const idx = row + px;
        wCoarseU[idx] = amp1 * d1u + amp2 * d2u + amp3 * d3u;
        wCoarseV[idx] = amp1 * d1v + amp2 * d2v + amp3 * d3v;
        vCoarseU[idx] = (vein1 * d1u + vein2 * d2u) * 0.6;
        vCoarseV[idx] = vein1 * d1v + vein2 * d2v + vein3 * d3v;
      }
    }

    const maxPx = pw - 1.0001;
    const maxPy = ph - 1.0001;
    function sampleCoarseWarp(fieldU, fieldV, sx, sy, out) {
      const fx = clamp(sx * invDxC + pad, 0, maxPx);
      const fy = clamp(sy * invDyC + pad, 0, maxPy);
      const ix = fx | 0;
      const iy = fy | 0;
      const tx = fx - ix;
      const ty = fy - iy;
      const r0 = iy * pw + ix;
      const r1 = r0 + pw;
      const u0 = fieldU[r0] + (fieldU[r0 + 1] - fieldU[r0]) * tx;
      const u1 = fieldU[r1] + (fieldU[r1 + 1] - fieldU[r1]) * tx;
      const v0 = fieldV[r0] + (fieldV[r0 + 1] - fieldV[r0]) * tx;
      const v1 = fieldV[r1] + (fieldV[r1 + 1] - fieldV[r1]) * tx;
      out[0] = u0 + (u1 - u0) * ty;
      out[1] = v0 + (v1 - v0) * ty;
    }

    // Stage 2: Coarse 5-unit fields (low-frequency body fbm and cloud zones).
    const bodyLow5 = new Float32Array(cTotal);
    const cloudZone5 = new Float32Array(cTotal);
    const sheared = [0, 0];
    const warpTmp = [0, 0];

    for (let cy = 0; cy < ch; cy += 1) {
      if ((cy & 15) === 0 && !(await slicer.maybeYield())) return null;
      const vy = cy * dyC;
      const row = cy * cw;

      for (let cx = 0; cx < cw; cx += 1) {
        const vx = cx * dxC;
        const idx = row + cx;

        applyFaultShear(vx, vy, sheared);
        const sx = sheared[0];
        const sy = sheared[1];
        sampleCoarseWarp(wCoarseU, wCoarseV, sx, sy, warpTmp);

        const relX = sx - halfW;
        const relY = sy - halfH;
        const qu = relX * cosA + relY * sinA + warpTmp[0];
        const qv = -relX * sinA + relY * cosA + warpTmp[1];

        // Octaves 1..3 of the 6-octave warped stone body fbm (wavelengths ~520, ~250, ~120).
        const bx = qu * (1 / 520) + oxBody;
        const by = qv * (1 / 520) + oyBody;
        const c1 = noiseBody(bx, by);
        const c2 = noiseBody(bx * 2.08 + 11.3, by * 2.08 - 7.9);
        const c3 = noiseBody(bx * 4.33 - 4.7, by * 4.33 + 9.4);
        bodyLow5[idx] = c1 * 0.46 + c2 * 0.27 + c3 * 0.14;

        // A few large, very soft cloud zones with no outline.
        const czRaw = noiseCloud(qu * (1 / 680) + oxCloud, qv * (1 / 680) + oyCloud) * 0.74
          + noiseCloud(qu * (1 / 340) + oxCloud + 5.2, qv * (1 / 340) + oyCloud - 8.1) * 0.26;
        cloudZone5[idx] = smoothstep(0.08, 0.72, czRaw);
      }
    }

    // Stage 3: Fine 2.5-unit grid for warp octave 4 (~45 units), body octaves 4-5 and the vein frame (u, F).
    const bodyFbm = new Float32Array(gTotal);
    const uGrid = new Float32Array(gTotal);
    const fGrid = new Float32Array(gTotal);

    const dxG = virtualW / (gw - 1);
    const dyG = virtualH / (gh - 1);

    for (let gy = 0; gy < gh; gy += 1) {
      if ((gy & 7) === 0 && !(await slicer.maybeYield())) return null;
      const vy = gy * dyG;
      const cy0 = gy >> 1;
      const cy1 = (gy & 1) === 1 && cy0 + 1 < ch ? cy0 + 1 : cy0;
      const r0 = cy0 * cw;
      const r1 = cy1 * cw;
      const dstRow = gy * gw;

      for (let gx = 0; gx < gw; gx += 1) {
        const vx = gx * dxG;
        const cx0 = gx >> 1;
        const cx1 = (gx & 1) === 1 && cx0 + 1 < cw ? cx0 + 1 : cx0;
        const bLow = 0.25 * (bodyLow5[r0 + cx0] + bodyLow5[r0 + cx1] + bodyLow5[r1 + cx0] + bodyLow5[r1 + cx1]);

        applyFaultShear(vx, vy, sheared);
        const sx = sheared[0];
        const sy = sheared[1];
        sampleCoarseWarp(wCoarseU, wCoarseV, sx, sy, warpTmp);

        const relX = sx - halfW;
        const relY = sy - halfH;
        const uBase = relX * cosA + relY * sinA;
        const vBase = -relX * sinA + relY * cosA;

        // Warp octave 4 (~45 virtual units) evaluated in pre-fold coordinates to stay strictly Nyquist-safe.
        const d4u = noiseW4(uBase * (1 / 45) + oxW4u, vBase * (1 / 45) + oyW4u);
        const d4v = noiseW4(uBase * (1 / 45) + oxW4v, vBase * (1 / 45) + oyW4v);

        const qu = uBase + warpTmp[0] + amp4 * d4u;
        const qv = vBase + warpTmp[1] + amp4 * d4v;

        const idx = dstRow + gx;

        // Octaves 4 and 5 of warped body fbm (wavelengths ~58 and ~28).
        const f4 = noiseBody(qu * (1 / 58) + oxBody + 17.4, qv * (1 / 58) + oyBody - 12.1);
        const f5 = noiseBody(qu * (1 / 28) + oxBody - 21.8, qv * (1 / 28) + oyBody + 15.6);
        bodyFbm[idx] = bLow + f4 * 0.085 + f5 * 0.035;

        sampleCoarseWarp(vCoarseU, vCoarseV, sx, sy, warpTmp);
        uGrid[idx] = uBase + warpTmp[0];
        fGrid[idx] = vBase + warpTmp[1] + vein4 * d4v;
      }
    }

    // Stage 4: Inverse gradient of F turns field differences into distances in virtual units.
    const invGrid = new Float32Array(gTotal);
    for (let gy = 0; gy < gh; gy += 1) {
      if ((gy & 31) === 0 && !(await slicer.maybeYield())) return null;
      const rowM = Math.max(0, gy - 1) * gw;
      const rowP = Math.min(gh - 1, gy + 1) * gw;
      const row = gy * gw;
      for (let gx = 0; gx < gw; gx += 1) {
        const dx = (fGrid[row + Math.min(gw - 1, gx + 1)] - fGrid[row + Math.max(0, gx - 1)]) / (2 * dxG);
        const dy = (fGrid[rowP + gx] - fGrid[rowM + gx]) / (2 * dyG);
        invGrid[row + gx] = 1 / clamp(Math.hypot(dx, dy), 0.45, MAX_STRETCH);
      }
    }

    return { cw, ch, gw, gh, cloudZone5, bodyFbm, uGrid, fGrid, invGrid };
  }

  async function renderStonePixels(
    imageData, width, height, scale, geo, pal, fields, strands, tiles, complexity, distortion, slicer
  ) {
    const out = imageData.data;
    const { cw, ch, gw, gh, cloudZone5, bodyFbm, uGrid, fGrid, invGrid } = fields;
    const { warpX, warpY, grain } = tiles;
    const { span, count, mains, thin } = strands;
    const { cols, rows, starts, items } = buildStrandCells(strands, MAX_STRETCH);

    const invW = 1 / width;
    const invH = 1 / height;
    const invScale = 1 / scale;
    const gCubicX = buildCubicXTable(width, gw);
    const cX0 = new Int32Array(width);
    const cTx = new Float32Array(width);
    const gX0 = new Int32Array(width);
    const gTx = new Float32Array(width);
    for (let x = 0; x < width; x += 1) {
      const fxC = (x + 0.5) * invW * (cw - 1);
      cX0[x] = clamp(Math.floor(fxC), 0, cw - 2);
      cTx[x] = fxC - cX0[x];
      const fxG = (x + 0.5) * invW * (gw - 1);
      gX0[x] = clamp(Math.floor(fxG), 0, gw - 2);
      gTx[x] = fxG - gX0[x];
    }

    function sampleTile(tile, tx, ty) {
      const fx = Math.floor(tx);
      const fy = Math.floor(ty);
      const dx = tx - fx;
      const dy = ty - fy;
      const x0 = fx & TILE_MASK;
      const x1 = (fx + 1) & TILE_MASK;
      const r0 = (fy & TILE_MASK) * TILE_SIZE;
      const r1 = ((fy + 1) & TILE_MASK) * TILE_SIZE;
      const a = tile[r0 + x0] + (tile[r0 + x1] - tile[r0 + x0]) * dx;
      const b = tile[r1 + x0] + (tile[r1 + x1] - tile[r1 + x0]) * dx;
      return a + (b - a) * dy;
    }

    const rowCloud = new Float32Array(cw);
    const rowBody = new Float32Array(gw);
    const rowU = new Float32Array(gw);
    const rowF = new Float32Array(gw);
    const rowInv = new Float32Array(gw);

    const { bodyBase, cloudColor, cloudTintMax, mainPoolLight, mainSeamDark, metallicBase, metallicDark, metallicLight } = pal;
    const { halfW, halfH, diagHalf, lightX, lightY } = geo;

    // Quiet body mottling: +-0.035 OKLab L on light stone, up to +-0.058 on dark stone.
    const mottleAmp = lerp(0.058, 0.035, smoothstep(0.20, 0.56, bodyBase.L)) * lerp(0.62, 1.38, complexity);
    const cloudTint = cloudTintMax * lerp(0.45, 1.35, complexity);
    const warpTileScale = TILE_SIZE / WARP_TILE_SPAN;
    const grainTileScale = TILE_SIZE / GRAIN_TILE_SPAN;
    const toothAmp = lerp(1.0, 2.8, distortion);
    const edge = Math.max(0.55, 0.62 * invScale);
    const invDiagHalf = 1 / Math.max(1, diagHalf);

    const wTmp = [0, 0, 0, 0];
    const mixBuf = [0, 0, 0];
    const linOut = [0, 0, 0];
    let curL = 0;
    let curA = 0;
    let curB = 0;

    function blend(L, a, b, amount) {
      mixLabClean(curL, curA, curB, Math.hypot(curA, curB), L, a, b, Math.hypot(a, b), amount, mixBuf);
      curL = mixBuf[0];
      curA = mixBuf[1];
      curB = mixBuf[2];
    }

    for (let y = 0; y < height; y += 1) {
      if ((y & 7) === 0 && !(await slicer.maybeYield())) return false;
      const vy = (y + 0.5) * invScale;

      const fyC = (y + 0.5) * invH * (ch - 1);
      const yc0 = clamp(Math.floor(fyC), 0, ch - 2);
      const tyC = fyC - yc0;
      for (let gx = 0; gx < cw; gx += 1) {
        const i0 = yc0 * cw + gx;
        rowCloud[gx] = cloudZone5[i0] + (cloudZone5[i0 + cw] - cloudZone5[i0]) * tyC;
      }

      const fyG = (y + 0.5) * invH * (gh - 1);
      const yg1 = clamp(Math.floor(fyG), 0, gh - 2);
      const tyG = fyG - yg1;
      catmullRomWeights(tyG, wTmp);
      const gr0 = (yg1 > 0 ? yg1 - 1 : 0) * gw;
      const gr1 = yg1 * gw;
      const gr2 = gr1 + gw;
      const gr3 = (yg1 + 2 < gh ? yg1 + 2 : gh - 1) * gw;
      for (let gx = 0; gx < gw; gx += 1) {
        const j1 = gr1 + gx;
        const j2 = gr2 + gx;
        rowF[gx] = fGrid[gr0 + gx] * wTmp[0] + fGrid[j1] * wTmp[1] + fGrid[j2] * wTmp[2] + fGrid[gr3 + gx] * wTmp[3];
        rowU[gx] = uGrid[j1] + (uGrid[j2] - uGrid[j1]) * tyG;
        rowBody[gx] = bodyFbm[j1] + (bodyFbm[j2] - bodyFbm[j1]) * tyG;
        rowInv[gx] = invGrid[j1] + (invGrid[j2] - invGrid[j1]) * tyG;
      }

      const bayerRow = (y & 3) << 2;
      const lightTermY = (vy - halfH) * lightY * invDiagHalf;

      for (let x = 0; x < width; x += 1) {
        const vx = (x + 0.5) * invScale;
        const ic = cX0[x];
        const cloudZ = rowCloud[ic] + (rowCloud[ic + 1] - rowCloud[ic]) * cTx[x];
        const ig = gX0[x];
        const tg = gTx[x];
        const body = rowBody[ig] + (rowBody[ig + 1] - rowBody[ig]) * tg;
        const tileG = sampleTile(grain, vx * grainTileScale + 37.2, vy * grainTileScale + 61.4);

        // Calm mottled mineral body plus a few large, soft cloud zones.
        const bodyDeltaL = clamp((body + tileG * 0.04) * 1.18, -1, 1) * mottleAmp;
        const bodyCScale = bodyDeltaL >= 0 ? (1 - bodyDeltaL * 0.65) : (1 - bodyDeltaL * 0.45);
        curL = bodyBase.L + bodyDeltaL;
        curA = bodyBase.a * bodyCScale;
        curB = bodyBase.b * bodyCScale;
        if (cloudZ > 0.002) blend(cloudColor.L, cloudColor.a, cloudColor.b, cloudZ * cloudTint);

        const u = rowU[ig] + (rowU[ig + 1] - rowU[ig]) * tg;
        const f = rowF[gCubicX.i0[x]] * gCubicX.w0[x] + rowF[gCubicX.i1[x]] * gCubicX.w1[x]
          + rowF[gCubicX.i2[x]] * gCubicX.w2[x] + rowF[gCubicX.i3[x]] * gCubicX.w3[x];
        const inv = rowInv[ig] + (rowInv[ig + 1] - rowInv[ig]) * tg;
        const pos = clamp((u + span) / STRAND_STEP, 0, count - 1.001);
        const i = pos | 0;
        const ti = pos - i;
        const tooth = sampleTile(warpY, vx * warpTileScale, vy * warpTileScale) * toothAmp;

        // One-sided feathered stains, streaked along the veins, seat every main vein in the stone.
        for (let k = 0; k < mains.length; k += 1) {
          const s = mains[k];
          const c = s.center[i] + (s.center[i + 1] - s.center[i]) * ti;
          const d = (f - c) * inv * s.stainSide;
          if (d < -26 || d > 118) continue;
          const half = s.left[i] + s.right[i];
          const streak = 0.62 + 0.85 * sampleTile(warpX, u * 0.16 + 90 * k, (f - c) * 1.5);
          const fade = d > 0 ? fastNegExp(d / (20 + half * 1.5)) : fastNegExp(-d / 5.5);
          const amount = fade * (0.20 + 0.14 * smoothstep(2, 14, half)) * clamp(streak, 0.12, 1.25) * s.alpha[i];
          if (amount < 0.003) continue;
          const t = s.stainColor;
          blend(lerp(s.color.L, t.L, 0.72), lerp(s.color.a, t.a, 0.72), lerp(s.color.b, t.b, 0.72), amount);
        }

        // Hairlines, branches and companions.
        const cellRow = Math.floor((f + span) / CELL_F);
        if (cellRow >= 0 && cellRow < rows) {
          const cell = cellRow * cols + Math.min(cols - 1, Math.floor((pos * STRAND_STEP) / CELL_U));
          for (let q = starts[cell]; q < starts[cell + 1]; q += 1) {
            const s = thin[items[q]];
            const alpha = s.alpha[i] + (s.alpha[i + 1] - s.alpha[i]) * ti;
            if (alpha < 0.004) continue;
            const c = s.center[i] + (s.center[i + 1] - s.center[i]) * ti;
            const d = (f - c) * inv * s.slope[i] + tooth * 0.55;
            const left = s.left[i] + (s.left[i + 1] - s.left[i]) * ti;
            const right = s.right[i] + (s.right[i + 1] - s.right[i]) * ti;
            if (d < -left - edge * 2 || d > right + edge * 3) continue;
            const cover = smoothstep(-left - edge, -left + edge, d) * (1 - smoothstep(right - edge, right + edge * 2, d));
            const t = s.color;
            blend(t.L + tileG * 0.03, t.a, t.b, cover * alpha);
          }
        }

        // Main veins: opaque mineral with a cloudy interior, a darker crisp edge and a thin metallic seam.
        for (let k = 0; k < mains.length; k += 1) {
          const s = mains[k];
          const c = s.center[i] + (s.center[i + 1] - s.center[i]) * ti;
          const d = (f - c) * inv * s.slope[i] * s.stainSide + tooth;
          const left = s.left[i] + (s.left[i + 1] - s.left[i]) * ti;
          const right = s.right[i] + (s.right[i + 1] - s.right[i]) * ti;
          const thick = left + right;
          const soft = edge + Math.min(3.2, thick * 0.16);
          if (d < -left - edge * 2 || d > right + soft * 2) continue;
          const alpha = s.alpha[i] + (s.alpha[i + 1] - s.alpha[i]) * ti;
          const fill = smoothstep(-left - edge, -left + edge, d) * (1 - smoothstep(right - soft, right + soft, d))
            * alpha * clamp(0.92 + body * 0.55 + tileG * 0.22, 0.55, 1);
          if (fill < 0.004) continue;

          const across = clamp((d + left) / Math.max(0.1, thick), 0, 1);
          const wide = smoothstep(4, 14, thick);
          const lift = wide * (1 - Math.abs(across * 2 - 1)) * 0.6;
          const seam = smoothstep(2.2, 5.5, thick) * fastNegExp(Math.pow((d + left) / (0.9 + thick * 0.07), 2)) * 0.62;
          let L = s.color.L + (mainPoolLight.L - s.color.L) * lift;
          let a = s.color.a + (mainPoolLight.a - s.color.a) * lift;
          let b = s.color.b + (mainPoolLight.b - s.color.b) * lift;
          L += (mainSeamDark.L - L) * seam + tileG * 0.04 + body * 0.05;
          a += (mainSeamDark.a - a) * seam;
          b += (mainSeamDark.b - b) * seam;
          blend(L, a, b, fill);

          const metal = s.metal[i] * smoothstep(3.2, 6.5, thick);
          if (metal > 0.02) {
            const mp = s.metalPos[i] + (s.metalPos[i + 1] - s.metalPos[i]) * ti;
            const dm = Math.abs(d - (mp > 0 ? mp * right : mp * left));
            const halfM = 0.42 + 0.5 * wide;
            const cover = (1 - smoothstep(halfM - edge * 0.6, halfM + edge, dm)) * metal * fill * 0.9;
            if (cover > 0.004) {
              const shine = 0.5 + 0.5 * Math.sin(u * 0.021 + k * 2.1 + body * 3);
              const from = shine < 0.5 ? metallicDark : metallicBase;
              const to = shine < 0.5 ? metallicBase : metallicLight;
              const t = shine < 0.5 ? shine * 2 : shine * 2 - 1;
              blend(lerp(from.L, to.L, t), lerp(from.a, to.a, t), lerp(from.b, to.b, t), cover);
            }
          }
        }

        // Crystalline grain and one broad, very soft polish gradient.
        const polish = ((vx - halfW) * lightX * invDiagHalf + lightTermY) * 0.02;
        oklabToLinearOut(clamp(curL + tileG * 0.0085 + polish, 0.032, 0.965), curA, curB, linOut);
        const dither = BAYER_4X4[bayerRow + (x & 3)];
        const o = (y * width + x) * 4;
        out[o] = clamp(Math.round(linearToSrgbFloat(linOut[0]) + dither), 0, 255);
        out[o + 1] = clamp(Math.round(linearToSrgbFloat(linOut[1]) + dither), 0, 255);
        out[o + 2] = clamp(Math.round(linearToSrgbFloat(linOut[2]) + dither), 0, 255);
        out[o + 3] = 255;
      }
    }

    return true;
  }

  async function draw(ctx, options) {
    const {
      width,
      height,
      scale,
      vw,
      vh,
      palette,
      complexity,
      distortion,
      flow,
      seed,
      slicer
    } = options;

    if (!(await slicer.maybeYield())) return false;

    // Snap sub-thousandth float drift from width / scale so 1600x1000, 3200x2000 and 3840x2400 match identically.
    const virtualW = Math.round(vw * 1000) / 1000;
    const virtualH = Math.round(vh * 1000) / 1000;

    const pal = buildMarblePalette(palette, seed);
    const geo = createGeology(virtualW, virtualH, distortion, seed);
    const strands = createStrands(geo, pal, complexity, distortion, flow, seed);
    const tiles = createNoiseTiles(seed);

    if (!(await slicer.maybeYield())) return false;

    const fields = await buildStoneFields(virtualW, virtualH, geo, distortion, flow, seed, slicer);
    if (!fields) return false;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;

    const imageData = ctx.createImageData(width, height);
    const ok = await renderStonePixels(
      imageData, width, height, scale, geo, pal, fields, strands, tiles, complexity, distortion, slicer
    );
    if (!ok) return false;

    ctx.putImageData(imageData, 0, 0);
    return Boolean(await slicer.maybeYield());
  }

  engine.registerStyle('marble', {
    label: 'Marble',
    background: true,
    draw
  });
})();
