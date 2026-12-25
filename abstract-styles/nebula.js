(() => {
  'use strict';

  const engine = window.AbstractEngine;
  if (!engine || typeof engine.registerStyle !== 'function' || !engine.core) {
    return;
  }

  const {
    clamp, lerp, smoothstep, hashSeed, createRng, createSimplex2D, shiftOklabColor
  } = engine.core;

  const MAX_STARS = 420;
  const R2_A1 = 1 / 1.324717957244746;
  const R2_A2 = R2_A1 * R2_A1;
  const LACUNARITY = 2.02;
  const TILE_SIZE = 256;
  const TILE_MASK = TILE_SIZE - 1;
  const TILE_SPAN = 154;
  const SRGB_LUT_SIZE = 4096;
  const SRGB_LUT_MAX = SRGB_LUT_SIZE - 1;
  const EXP_LUT_SIZE = 1024;
  const EXP_LUT_MAX = 10;
  const EXP_LUT_SCALE = (EXP_LUT_SIZE - 1) / EXP_LUT_MAX;
  const REMAP_LUT_SIZE = 1024;
  const REMAP_MIN = -1.2;
  const REMAP_MAX = 1.2;
  const REMAP_SCALE = (REMAP_LUT_SIZE - 1) / (REMAP_MAX - REMAP_MIN);

  // 4x4 Bayer matrix normalized to [-0.5, 0.5) eliminates dark-gradient quantization banding.
  const BAYER_4X4 = new Float32Array([
    0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5
  ].map(value => value / 16 - 0.5));

  // Sqrt-indexed linear-to-sRGB LUT preserves precision in deep shadows without per-pixel Math.pow.
  const SRGB_SQRT_LUT = new Float32Array(SRGB_LUT_SIZE);
  for (let i = 0; i < SRGB_LUT_SIZE; i += 1) {
    const t = i / SRGB_LUT_MAX;
    const linear = t * t;
    const srgb = linear <= 0.0031308
      ? 12.92 * linear
      : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
    SRGB_SQRT_LUT[i] = clamp(srgb * 255, 0, 255);
  }

  const LINEAR_BYTE_LUT = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const c = i / 255;
    LINEAR_BYTE_LUT[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  const EXP_LUT = new Float32Array(EXP_LUT_SIZE);
  for (let i = 0; i < EXP_LUT_SIZE; i += 1) {
    EXP_LUT[i] = Math.exp(-i / EXP_LUT_SCALE);
  }

  function linearToSrgbFloat(value) {
    if (value <= 0) return 0;
    if (value >= 1) return 255;
    const pos = Math.sqrt(value) * SRGB_LUT_MAX;
    const idx = pos | 0;
    if (idx >= SRGB_LUT_MAX) return 255;
    return SRGB_SQRT_LUT[idx] + (SRGB_SQRT_LUT[idx + 1] - SRGB_SQRT_LUT[idx]) * (pos - idx);
  }

  function fastNegExp(value) {
    if (value <= 0) return 1;
    if (value >= EXP_LUT_MAX) return 0;
    const pos = value * EXP_LUT_SCALE;
    const idx = pos | 0;
    return EXP_LUT[idx] + (EXP_LUT[idx + 1] - EXP_LUT[idx]) * (pos - idx);
  }

  function colorToLinear(color) {
    return {
      r: LINEAR_BYTE_LUT[color.red],
      g: LINEAR_BYTE_LUT[color.green],
      b: LINEAR_BYTE_LUT[color.blue]
    };
  }

  function oklabToLinearOut(L, a, ob, out, offset) {
    const targetL = clamp(L, 0, 1);
    let lC = targetL + 0.3963377774 * a + 0.2158037573 * ob;
    let mC = targetL - 0.1055613458 * a - 0.0638541728 * ob;
    let sC = targetL - 0.0894841775 * a - 1.2914855480 * ob;
    let l = lC * lC * lC;
    let m = mC * mC * mC;
    let s = sC * sC * sC;
    let r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    let g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    let b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

    // Preserve hue and lightness by binary-scaling chroma back inside sRGB gamut when needed.
    if (r < 0 || r > 1 || g < 0 || g > 1 || b < 0 || b > 1) {
      let lo = 0;
      let hi = 1;
      for (let step = 0; step < 7; step += 1) {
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

    out[offset] = clamp(r, 0, 1);
    out[offset + 1] = clamp(g, 0, 1);
    out[offset + 2] = clamp(b, 0, 1);
  }

  function catmullRomWeights(t, out) {
    const t2 = t * t;
    const t3 = t2 * t;
    out[0] = -0.5 * t3 + t2 - 0.5 * t;
    out[1] = 1.5 * t3 - 2.5 * t2 + 1.0;
    out[2] = -1.5 * t3 + 2.0 * t2 + 0.5 * t;
    out[3] = 0.5 * t3 - 0.5 * t2;
  }

  function cubicBSplineWeights(t, out) {
    const t2 = t * t;
    const t3 = t2 * t;
    const omt = 1 - t;
    out[0] = (omt * omt * omt) * (1 / 6);
    out[1] = (3 * t3 - 6 * t2 + 4) * (1 / 6);
    out[2] = (-3 * t3 + 3 * t2 + 3 * t + 1) * (1 / 6);
    out[3] = t3 * (1 / 6);
  }

  function buildCubicXTable(width, gridSize, weightFn) {
    const i0 = new Int32Array(width);
    const i1 = new Int32Array(width);
    const i2 = new Int32Array(width);
    const i3 = new Int32Array(width);
    const w0 = new Float32Array(width);
    const w1 = new Float32Array(width);
    const w2 = new Float32Array(width);
    const w3 = new Float32Array(width);
    const wTmp = [0, 0, 0, 0];
    const maxG = gridSize - 1;
    const invW = 1 / width;

    for (let x = 0; x < width; x += 1) {
      const fx = ((x + 0.5) * invW) * maxG;
      const idx = clamp(Math.floor(fx), 0, gridSize - 2);
      weightFn(fx - idx, wTmp);
      i0[x] = idx > 0 ? idx - 1 : 0;
      i1[x] = idx;
      i2[x] = idx + 1;
      i3[x] = idx + 2 < gridSize ? idx + 2 : maxG;
      w0[x] = wTmp[0];
      w1[x] = wTmp[1];
      w2[x] = wTmp[2];
      w3[x] = wTmp[3];
    }
    return { i0, i1, i2, i3, w0, w1, w2, w3 };
  }

  function buildRemapLut(edge0, edge1, power) {
    const lut = new Float32Array(REMAP_LUT_SIZE);
    for (let i = 0; i < REMAP_LUT_SIZE; i += 1) {
      const x = REMAP_MIN + (i / (REMAP_LUT_SIZE - 1)) * (REMAP_MAX - REMAP_MIN);
      lut[i] = Math.pow(smoothstep(edge0, edge1, x), power);
    }
    return lut;
  }

  function sampleRemapLut(lut, x) {
    const pos = (x - REMAP_MIN) * REMAP_SCALE;
    if (pos <= 0) return lut[0];
    if (pos >= REMAP_LUT_SIZE - 1) return lut[REMAP_LUT_SIZE - 1];
    const idx = pos | 0;
    return lut[idx] + (lut[idx + 1] - lut[idx]) * (pos - idx);
  }

  // Seamless periodic 2D gradient noise tile (C2 quintic fade) for the finest 1-2 per-pixel octaves.
  function createTileableNoiseTile(seed, complexity) {
    const rng = createRng(hashSeed(seed, 'nebula-tile'));
    const tile = new Float32Array(TILE_SIZE * TILE_SIZE);

    function addPeriodicOctave(period, weight) {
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

    const secondOct = lerp(0.18, 0.44, complexity);
    const invNorm = 1 / (1 + secondOct);
    addPeriodicOctave(16, invNorm);
    addPeriodicOctave(32, secondOct * invNorm);
    return tile;
  }

  function buildNebulaPalette(palette, complexity, seed) {
    const colorRng = createRng(hashSeed(seed, 'nebula-colors'));
    const entries = palette.entries;
    const count = entries.length;
    const dominant = entries[0];
    const isLight = palette.isAllLight;
    const isDark = palette.isAllDark;

    let darkest = dominant;
    let lightest = dominant;
    let maxC = 0;
    let minL = 1;
    let maxL = 0;
    for (let i = 0; i < count; i += 1) {
      const c = entries[i];
      if (c.L < darkest.L) darkest = c;
      if (c.L > lightest.L) lightest = c;
      if (c.C > maxC) maxC = c.C;
      if (c.L < minL) minL = c.L;
      if (c.L > maxL) maxL = c.L;
    }

    // Use all palette entries; first five keep their exact original roles, weights and biases.
    const rawPicked = [];
    if (count === 1) {
      const shifts = isLight
        ? [[clamp(dominant.L - 0.16, 0.56, 0.72), 1.26], [clamp(dominant.L - 0.27, 0.44, 0.62), 1.32], [clamp(dominant.L - 0.07, 0.66, 0.80), 1.12]]
        : (isDark
          ? [[0.48, 1.08], [0.38, 1.05], [0.60, 1.02]]
          : [[clamp(dominant.L, 0.40, 0.74), 1.04], [clamp(dominant.L - 0.13, 0.26, 0.62), 1.06], [clamp(dominant.L + 0.15, 0.52, 0.84), 0.98]]);
      for (let i = 0; i < 3; i += 1) {
        const cScale = dominant.C > 0.01 ? shifts[i][1] : 1.0;
        rawPicked.push(shiftOklabColor(dominant, shifts[i][0] - dominant.L, cScale));
      }
    } else {
      for (let i = 0; i < count; i += 1) rawPicked.push(entries[i]);
    }

    const lSpan = Math.max(0.05, maxL - minL);
    const usedCount = rawPicked.length;
    const baseCount = Math.min(usedCount, 5);
    const extraSpan = Math.max(1, usedCount - 6);
    const baseWeights = usedCount <= 3 ? [1.0, 0.66, 0.48] : [1.0, 0.70, 0.54, 0.44, 0.40];
    const compReveal = count === 1
      ? [1.0, lerp(0.32, 1.0, smoothstep(0.0, 0.40, complexity)), smoothstep(0.08, 0.60, complexity)]
      : [
        1.0,
        lerp(0.08, 1.0, smoothstep(0.0, 0.30, complexity)),
        smoothstep(0.04, 0.46, complexity),
        smoothstep(0.12, 0.64, complexity),
        smoothstep(0.20, 0.78, complexity)
      ];

    const usedColors = new Array(usedCount);
    for (let i = 0; i < usedCount; i += 1) {
      const item = rawPicked[i];
      let mapped = item;
      if (count > 1) {
        if (isDark) {
          const targetL = 0.39 + ((item.L - minL) / lSpan) * 0.25;
          mapped = shiftOklabColor(item, targetL - item.L, item.C > 0.01 ? 1.08 : 1.0);
        } else if (isLight) {
          const targetL = clamp(item.L - lerp(0.16, 0.26, (item.L - 0.68) / 0.32), 0.48, 0.72);
          mapped = shiftOklabColor(item, targetL - item.L, item.C > 0.008 ? 1.28 : 1.0);
        } else {
          const targetL = clamp(item.L, item.C > 0.025 ? 0.40 : 0.30, 0.82);
          if (Math.abs(targetL - item.L) > 0.004) {
            mapped = shiftOklabColor(item, targetL - item.L, targetL > item.L + 0.01 ? 1.06 : 1.0);
          }
        }
      }
      const isExtra = i >= 5;
      const extraT = isExtra ? (i - 5) / extraSpan : 0;
      const wBase = isExtra ? lerp(0.36, 0.28, extraT) : baseWeights[i];
      const reveal = isExtra ? smoothstep(lerp(0.10, 0.24, extraT), 0.50, complexity) : compReveal[i];
      usedColors[i] = {
        L: mapped.L,
        a: mapped.a,
        b: mapped.b,
        C: mapped.C,
        weight: wBase * reveal,
        bias: i === 0
          ? 0.26
          : (isExtra
            ? lerp(-0.11, -0.15, extraT)
            : lerp(-0.02, -0.10, (i - 1) / Math.max(1, baseCount - 1)))
      };
    }

    // Warm or dominant palette anchor for dust absorption (never dead black).
    let dustAnchor = dominant;
    let warmScore = -Infinity;
    for (let i = 0; i < baseCount; i += 1) {
      const c = usedColors[i];
      const score = c.a * 1.15 + c.b * 0.75 + (i === 0 ? 0.06 : 0);
      if (score > warmScore) {
        warmScore = score;
        dustAnchor = c;
      }
    }
    const dustMixA = dominant.a * 0.56 + dustAnchor.a * 0.44;
    const dustMixB = dominant.b * 0.56 + dustAnchor.b * 0.44;
    const dustMixC = Math.hypot(dustMixA, dustMixB);

    const tmp = [0, 0, 0];
    let bgCenter;
    let bgOuter;
    let dustShade;
    let coreTint;

    if (isLight) {
      const bgAnchor = lightest.C > 0.008 ? lightest : dominant;
      const bgL = clamp(Math.max(lightest.L + 0.025, 0.915), 0.905, 0.945);
      bgCenter = colorToLinear(shiftOklabColor(bgAnchor, bgL - bgAnchor.L, 0.42));
      bgOuter = colorToLinear(shiftOklabColor(dominant, clamp(bgL - 0.055, 0.84, 0.895) - dominant.L, 0.65));

      const dChroma = dustMixC > 0.008 ? 1.18 : 1.0;
      oklabToLinearOut(clamp(minL - 0.34, 0.37, 0.48), dustMixA * dChroma, dustMixB * dChroma, tmp, 0);
      dustShade = { r: tmp[0], g: tmp[1], b: tmp[2] };

      oklabToLinearOut(0.955, usedColors[0].a * 0.24, usedColors[0].b * 0.24, tmp, 0);
      coreTint = { r: tmp[0], g: tmp[1], b: tmp[2] };
    } else {
      const spaceAnchor = darkest.C >= 0.018 ? darkest : (dominant.C >= 0.018 ? dominant : darkest);
      const spaceL = isDark
        ? clamp(darkest.L * 0.28, 0.032, 0.056)
        : clamp(Math.min(darkest.L * 0.34, 0.088), 0.048, 0.088);
      const sChroma = spaceAnchor.C > 0.012 ? 0.90 : 0;
      bgCenter = colorToLinear(shiftOklabColor(spaceAnchor, spaceL - spaceAnchor.L, sChroma));
      bgOuter = colorToLinear(shiftOklabColor(spaceAnchor, Math.max(0.026, spaceL * 0.64) - spaceAnchor.L, sChroma * 0.85));

      const dustL = isDark ? 0.13 : clamp(spaceL + 0.085, 0.135, 0.185);
      const dChroma = dustMixC > 0.012 ? 1.05 : 0;
      oklabToLinearOut(dustL, dustMixA * dChroma, dustMixB * dChroma, tmp, 0);
      dustShade = { r: tmp[0], g: tmp[1], b: tmp[2] };

      let coreAnchor = usedColors[0];
      let bestCore = -Infinity;
      for (let i = 0; i < baseCount; i += 1) {
        const sc = usedColors[i].L * 0.8 + usedColors[i].C * 1.1 - i * 0.03;
        if (sc > bestCore) {
          bestCore = sc;
          coreAnchor = usedColors[i];
        }
      }
      oklabToLinearOut(isDark ? 0.89 : 0.935, coreAnchor.a * 0.24, coreAnchor.b * 0.24, tmp, 0);
      coreTint = { r: tmp[0], g: tmp[1], b: tmp[2] };
    }

    const starColors = [];
    for (let i = 0; i < usedCount; i += 1) {
      const src = usedColors[i];
      const sc = maxC > 0.015 ? (0.28 + 0.24 * colorRng()) : 0;
      oklabToLinearOut(isLight ? 0.975 : 0.93, src.a * sc, src.b * sc, tmp, 0);
      starColors.push({ r: tmp[0], g: tmp[1], b: tmp[2] });
    }
    starColors.push({ r: coreTint.r, g: coreTint.g, b: coreTint.b });

    return { isLight, isDark, isChromatic: maxC > 0.022, usedColors, bgCenter, bgOuter, dustShade, coreTint, starColors };
  }

  function createComposition(virtualW, virtualH, complexity, flow, seed) {
    const rng = createRng(hashSeed(seed, 'nebula-comp'));
    const halfW = virtualW * 0.5;
    const halfH = virtualH * 0.5;
    const refDim = Math.sqrt(virtualW * virtualH);
    const invRef = 1 / refDim;

    const isBand = rng() < 0.52;
    const bandAngle = (rng() < 0.5 ? 0 : Math.PI) + (rng() - 0.5) * 1.15 + (rng() < 0.5 ? 0.35 : -0.35);
    const cosB = Math.cos(bandAngle);
    const sinB = Math.sin(bandAngle);
    const bandOffset = (rng() < 0.5 ? 1 : -1) * (0.10 + rng() * 0.11);
    const bandSigma = 0.26 + rng() * 0.07;
    const bandCurveAmp = (rng() < 0.5 ? 1 : -1) * (0.09 + rng() * 0.09);
    const bandPhase = rng() * Math.PI * 2;
    const bandAlongShift = (rng() - 0.5) * 0.26;

    const massU = (rng() < 0.5 ? -1 : 1) * (0.11 + rng() * 0.13);
    const massV = (rng() < 0.5 ? -1 : 1) * (0.07 + rng() * 0.11);
    const massRx = 0.42 + rng() * 0.09;
    const massRy = 0.29 + rng() * 0.08;
    const lobe2U = clamp(-massU * 0.82 + (rng() - 0.5) * 0.22, -0.42, 0.42);
    const lobe2V = clamp(-massV * 0.55 + (rng() - 0.5) * 0.20, -0.34, 0.34);
    const lobe2Rx = 0.28 + rng() * 0.08;
    const lobe2Ry = 0.22 + rng() * 0.07;
    const lobe2Weight = lerp(0.12, 0.72, smoothstep(0.05, 0.85, complexity));

    const flowAngle = bandAngle + (rng() - 0.5) * 0.65;
    const cosF = Math.cos(flowAngle);
    const sinF = Math.sin(flowAngle);
    const aspect = lerp(1.0, 2.5, flow);
    const invSqrtAspect = 1 / Math.sqrt(aspect);
    const sqrtAspect = Math.sqrt(aspect);

    let c1x;
    let c1y;
    let c2x;
    let c2y;
    if (isBand) {
      const a1 = bandAlongShift + (rng() - 0.5) * 0.24;
      const p1 = bandOffset - bandCurveAmp * Math.sin(a1 * 2.1 + bandPhase) + (rng() - 0.5) * 0.08;
      c1x = clamp((a1 * cosB - p1 * sinB) * refDim, -halfW * 0.58, halfW * 0.58);
      c1y = clamp((a1 * sinB + p1 * cosB) * refDim, -halfH * 0.54, halfH * 0.54);
      const a2 = a1 + (a1 > 0 ? -1 : 1) * (0.34 + rng() * 0.18);
      const p2 = bandOffset - bandCurveAmp * Math.sin(a2 * 2.1 + bandPhase) + (rng() - 0.5) * 0.10;
      c2x = clamp((a2 * cosB - p2 * sinB) * refDim, -halfW * 0.64, halfW * 0.64);
      c2y = clamp((a2 * sinB + p2 * cosB) * refDim, -halfH * 0.60, halfH * 0.60);
    } else {
      c1x = clamp((massU + (rng() - 0.5) * 0.10) * refDim, -halfW * 0.55, halfW * 0.55);
      c1y = clamp((massV + (rng() - 0.5) * 0.08) * refDim, -halfH * 0.52, halfH * 0.52);
      c2x = clamp((lobe2U + (rng() - 0.5) * 0.10) * refDim, -halfW * 0.62, halfW * 0.62);
      c2y = clamp((lobe2V + (rng() - 0.5) * 0.08) * refDim, -halfH * 0.58, halfH * 0.58);
    }

    const core1R = 235 + rng() * 65;
    const core2R = 185 + rng() * 60;
    const core1Strength = 1.48 + rng() * 0.24;
    const core2Strength = smoothstep(0.14, 0.86, complexity) * (0.95 + rng() * 0.30);
    const c1u = c1x * cosF + c1y * sinF;
    const c1v = -c1x * sinF + c1y * cosF;
    const c2u = c2x * cosF + c2y * sinF;
    const c2v = -c2x * sinF + c2y * cosF;
    const calmMix = lerp(0.52, 0.0, smoothstep(0.0, 0.65, complexity));
    const flowStretch = lerp(1.0, 1.24, flow);

    function evalEnvelope(cx, cy, bendX, bendY) {
      const bu = cx * invRef + bendX;
      const bv = cy * invRef + bendY;
      let macro;
      if (isBand) {
        const along = (bu * cosB + bv * sinB) / flowStretch;
        const across = -bu * sinB + bv * cosB - bandOffset + bandCurveAmp * Math.sin(along * 2.1 + bandPhase);
        const cross = Math.exp(-(across * across) / (2 * bandSigma * bandSigma));
        const fade = 0.52 + 0.48 * Math.exp(-((along - bandAlongShift) * (along - bandAlongShift)) / 0.58);
        macro = cross * fade;
      } else {
        const d1u = bu - massU;
        const d1v = bv - massV;
        const r1a = (d1u * cosB + d1v * sinB) / (massRx * flowStretch);
        const r1p = (-d1u * sinB + d1v * cosB) / massRy;
        const m1 = Math.exp(-(r1a * r1a + r1p * r1p));
        const d2u = bu - lobe2U;
        const d2v = bv - lobe2V;
        const r2a = (d2u * cosB + d2v * sinB) / (lobe2Rx * flowStretch);
        const r2p = (-d2u * sinB + d2v * cosB) / lobe2Ry;
        const m2 = Math.exp(-(r2a * r2a + r2p * r2p)) * lobe2Weight;
        macro = 1 - (1 - m1) * (1 - m2 * 0.88);
      }

      if (calmMix > 0.001) {
        const cu = bu - c1x * invRef;
        const cv = bv - c1y * invRef;
        return clamp(lerp(macro, Math.exp(-(cu * cu + cv * cv) / 0.16) * 0.94, calmMix), 0, 1);
      }
      return clamp(macro, 0, 1);
    }

    return {
      halfW, halfH, refDim, invRef, cosF, sinF, invSqrtAspect, sqrtAspect,
      c1x, c1y, c2x, c2y, c1u, c1v, c2u, c2v, core1R, core2R, core1Strength, core2Strength, evalEnvelope
    };
  }

  function blurChannel3Pass(channel, scratch, w, h, rad) {
    const inv = 1 / (rad * 2 + 1);
    const lastX = w - 1;
    const lastRow = (h - 1) * w;
    for (let pass = 0; pass < 3; pass += 1) {
      for (let y = 0; y < h; y += 1) {
        const row = y * w;
        let sum = channel[row] * (rad + 1);
        for (let k = 1; k <= rad; k += 1) sum += channel[row + (k < w ? k : lastX)];
        for (let x = 0; x < w; x += 1) {
          scratch[row + x] = sum * inv;
          const addX = x + rad + 1;
          const subX = x - rad;
          sum += channel[row + (addX < w ? addX : lastX)] - channel[row + (subX > 0 ? subX : 0)];
        }
      }
      for (let x = 0; x < w; x += 1) {
        let sum = scratch[x] * (rad + 1);
        for (let k = 1; k <= rad; k += 1) sum += scratch[(k < h ? k * w : lastRow) + x];
        for (let y = 0; y < h; y += 1) {
          channel[y * w + x] = sum * inv;
          const addY = y + rad + 1;
          const subY = y - rad;
          sum += scratch[(addY < h ? addY * w : lastRow) + x] - scratch[(subY > 0 ? subY * w : 0) + x];
        }
      }
    }
  }

  async function buildFields(virtualW, virtualH, comp, pal, complexity, distortion, flow, seed, slicer) {
    // Odd coarse dimensions ensure 8-unit, 4-unit, and 2-unit grids nest at exact 2:1 ratios.
    const cw = Math.max(33, Math.round(virtualW / 8) * 2 + 1);
    const ch = Math.max(33, Math.round(virtualH / 8) * 2 + 1);
    const fw = (cw - 1) * 2 + 1;
    const fh = (ch - 1) * 2 + 1;
    const bw = ((cw - 1) >> 1) + 1;
    const bh = ((ch - 1) >> 1) + 1;
    const cTotal = cw * ch;

    const warpRng = createRng(hashSeed(seed, 'nebula-warp'));
    const noiseWarp1 = createSimplex2D(warpRng);
    const noiseWarp2 = createSimplex2D(warpRng);
    const oxW1x = (warpRng() - 0.5) * 60;
    const oyW1x = (warpRng() - 0.5) * 60;
    const oxW1y = (warpRng() - 0.5) * 60;
    const oyW1y = (warpRng() - 0.5) * 60;
    const oxW2x = (warpRng() - 0.5) * 60;
    const oyW2x = (warpRng() - 0.5) * 60;
    const oxW2y = (warpRng() - 0.5) * 60;
    const oyW2y = (warpRng() - 0.5) * 60;
    const oxEnv1 = (warpRng() - 0.5) * 60;
    const oyEnv1 = (warpRng() - 0.5) * 60;
    const oxEnv2 = (warpRng() - 0.5) * 60;
    const oyEnv2 = (warpRng() - 0.5) * 60;

    const cloudRng = createRng(hashSeed(seed, 'nebula-cloud'));
    const noiseCloud = createSimplex2D(cloudRng);
    const noiseDust = createSimplex2D(cloudRng);
    const oxCloud = (cloudRng() - 0.5) * 60;
    const oyCloud = (cloudRng() - 0.5) * 60;
    const oxDust = (cloudRng() - 0.5) * 60;
    const oyDust = (cloudRng() - 0.5) * 60;

    const emitRng = createRng(hashSeed(seed, 'nebula-emission'));
    const noiseEmit = createSimplex2D(emitRng);
    const usedColors = pal.usedColors;
    const colorCount = usedColors.length;
    const baseColorCount = Math.min(colorCount, 5);
    const extraCount = colorCount - baseColorCount;
    const emitOx = new Float32Array(colorCount);
    const emitOy = new Float32Array(colorCount);
    const emitFreq = new Float32Array(colorCount);
    for (let i = 0; i < colorCount; i += 1) {
      emitOx[i] = (emitRng() - 0.5) * 80;
      emitOy[i] = (emitRng() - 0.5) * 80;
      emitFreq[i] = 1 / (i === 0 ? lerp(740, 880, emitRng()) : lerp(520, 740, emitRng()));
    }

    const w1Amp = lerp(90, 220, distortion);
    const w2Amp = lerp(15, 50, distortion);
    const w2Along = w2Amp * lerp(1.0, 1.32, flow);
    const w2Across = w2Amp * lerp(1.0, 0.74, flow);

    const gainD = lerp(0.42, 0.57, complexity);
    const dW = [1, gainD, gainD ** 2, gainD ** 3, gainD ** 4, gainD ** 5];
    const invDNorm = 1 / (dW[0] + dW[1] + dW[2] + dW[3] + dW[4] + dW[5]);
    const cd0 = dW[0] * invDNorm;
    const cd1 = dW[1] * invDNorm;
    const cd2 = dW[2] * invDNorm;
    const cd3 = dW[3] * invDNorm;
    const cd4 = dW[4] * invDNorm;
    const cd5 = dW[5] * invDNorm;

    const gainS = lerp(0.45, 0.54, complexity);
    const sW = [1, gainS, gainS ** 2, gainS ** 3, gainS ** 4];
    const invSNorm = 1 / (sW[0] + sW[1] + sW[2] + sW[3] + sW[4]);
    const cs0 = sW[0] * invSNorm;
    const cs1 = sW[1] * invSNorm;
    const cs2 = sW[2] * invSNorm;
    const cs3 = sW[3] * invSNorm;
    const cs4 = sW[4] * invSNorm;
    const ridgeMix = lerp(0.28, 0.58, distortion);

    const remapDLut = buildRemapLut(lerp(-0.34, -0.10, distortion), lerp(0.56, 0.36, distortion), lerp(1.16, 1.82, distortion));
    const remapSLut = buildRemapLut(lerp(-0.30, -0.06, distortion), lerp(0.68, 0.44, distortion), lerp(1.15, 1.65, distortion));
    const dustK = lerp(0.55, 2.55, Math.pow(complexity, 0.85));

    // Coarse 4-unit buffers; stops4 packs [deepRGB, midRGB, tintRGB] (9 floats per cell).
    const qax4 = new Float32Array(cTotal);
    const qay4 = new Float32Array(cTotal);
    const env4 = new Float32Array(cTotal);
    const light4 = new Float32Array(cTotal);
    const dLow4 = new Float32Array(cTotal);
    const sLow4 = new Float32Array(cTotal);
    const stops4 = new Float32Array(cTotal * 9);

    const {
      halfW, halfH, cosF, sinF, invSqrtAspect, sqrtAspect,
      c1u, c1v, c2u, c2v, core1R, core2R, core1Strength, core2Strength
    } = comp;
    const invCore1R2 = 1 / (core1R * core1R);
    const invCore2R2 = 1 / (core2R * core2R);
    const hasCore2 = core2Strength > 0.005;
    const invCw = 1 / (cw - 1);
    const invCh = 1 / (ch - 1);
    const f1 = LACUNARITY;
    const f2 = LACUNARITY * LACUNARITY;
    const isLight = pal.isLight;
    const isDark = pal.isDark;
    const eSq = new Float32Array(baseColorCount);

    function writeStops(mixL, mixA, mixB, sOff) {
      if (isLight) {
        const deepL = clamp(mixL + 0.10, 0.66, 0.80);
        const tintL = clamp(mixL + 0.17, 0.74, 0.87);
        oklabToLinearOut(deepL, mixA * 1.08, mixB * 1.08, stops4, sOff);
        oklabToLinearOut(mixL, mixA, mixB, stops4, sOff + 3);
        oklabToLinearOut(tintL, mixA * 0.78, mixB * 0.78, stops4, sOff + 6);
      } else {
        const deepL = isDark ? clamp(mixL * 0.48, 0.14, 0.32) : clamp(mixL * 0.54, 0.16, 0.42);
        const tintL = clamp(mixL + (isDark ? 0.18 : 0.16), 0.62, 0.88);
        oklabToLinearOut(deepL, mixA * 1.12, mixB * 1.12, stops4, sOff);
        oklabToLinearOut(mixL, mixA, mixB, stops4, sOff + 3);
        oklabToLinearOut(tintL, mixA * 0.86, mixB * 0.86, stops4, sOff + 6);
      }
    }

    for (let gy = 0; gy < ch; gy += 1) {
      if ((gy & 7) === 0 && !(await slicer.maybeYield())) return null;
      const cy = gy * invCh * virtualH - halfH;
      const row = gy * cw;

      for (let gx = 0; gx < cw; gx += 1) {
        const cx = gx * invCw * virtualW - halfW;
        const idx = row + gx;

        const u = cx * cosF + cy * sinF;
        const v = -cx * sinF + cy * cosF;

        const w1x = u * (1 / 700);
        const w1y = v * (1 / 700);
        const dx1 = noiseWarp1(w1x + oxW1x, w1y + oyW1x) * 0.58
          + noiseWarp1(w1x * f1 + oxW1x + 7.3, w1y * f1 + oyW1x - 5.1) * 0.28
          + noiseWarp1(w1x * f2 + oxW1x - 4.2, w1y * f2 + oyW1x + 9.4) * 0.14;
        const dy1 = noiseWarp1(w1x + oxW1y, w1y + oyW1y) * 0.58
          + noiseWarp1(w1x * f1 + oxW1y - 6.7, w1y * f1 + oyW1y + 4.9) * 0.28
          + noiseWarp1(w1x * f2 + oxW1y + 8.1, w1y * f2 + oyW1y - 3.6) * 0.14;

        const u1 = u + w1Amp * dx1;
        const v1 = v + w1Amp * dy1;
        const w2x = u1 * (1 / 180);
        const w2y = v1 * (1 / 180);
        const dx2 = noiseWarp2(w2x + oxW2x, w2y + oyW2x) * 0.69
          + noiseWarp2(w2x * f1 + oxW2x + 5.7, w2y * f1 + oyW2x - 8.3) * 0.31;
        const dy2 = noiseWarp2(w2x + oxW2y, w2y + oyW2y) * 0.69
          + noiseWarp2(w2x * f1 + oxW2y - 7.1, w2y * f1 + oyW2y + 6.2) * 0.31;

        const qu = u1 + w2Along * dx2;
        const qv = v1 + w2Across * dy2;
        const qax = qu * invSqrtAspect;
        const qay = qv * sqrtAspect;
        qax4[idx] = qax;
        qay4[idx] = qay;

        const ex = cx * (1 / 680);
        const ey = cy * (1 / 680);
        const bendX = (noiseWarp1(ex + oxEnv1, ey + oyEnv1) * 0.68
          + noiseWarp1(ex * f1 + oxEnv1 + 3.1, ey * f1 + oyEnv1 - 2.7) * 0.32) * 0.18;
        const bendY = (noiseWarp1(ex + oxEnv2, ey + oyEnv2) * 0.68
          + noiseWarp1(ex * f1 + oxEnv2 - 4.4, ey * f1 + oyEnv2 + 5.2) * 0.32) * 0.18;
        env4[idx] = comp.evalEnvelope(cx, cy, bendX, bendY);

        // Irregular core illumination measured in warped coordinates.
        const r1u = qu - c1u;
        const r1v = qv - c1v;
        const r1Sq = r1u * r1u + r1v * r1v;
        let light = 0.40 + core1Strength / (1 + r1Sq * invCore1R2);
        let coreCond = 0.16 / (1 + r1Sq * (1 / (220 * 220)));
        if (hasCore2) {
          const r2u = qu - c2u;
          const r2v = qv - c2v;
          const r2Sq = r2u * r2u + r2v * r2v;
          light += core2Strength / (1 + r2Sq * invCore2R2);
          coreCond += 0.10 * (core2Strength / (1 + r2Sq * (1 / (190 * 190))));
        }
        light4[idx] = light;

        const cxN = qax * (1 / 650) + oxCloud;
        const cyN = qay * (1 / 650) + oyCloud;
        dLow4[idx] = noiseCloud(cxN, cyN) * cd0
          + noiseCloud(cxN * f1, cyN * f1) * cd1
          + noiseCloud(cxN * f2, cyN * f2) * cd2
          + coreCond;

        const sxN = qax * (1 / 380) + oxDust;
        const syN = qay * (1 / 380) + oyDust;
        sLow4[idx] = noiseDust(sxN, syN) * cs0 + noiseDust(sxN * f1, syN * f1) * cs1;

        if (extraCount === 0) {
          // Smooth per-colour emission fields -> w_i = E_i^2 / sum(E^2) -> OKLab mix + chroma restore.
          let sumESq = 0;
          for (let i = 0; i < baseColorCount; i += 1) {
            const wCol = usedColors[i].weight;
            if (wCol <= 1e-4) {
              eSq[i] = 0;
              continue;
            }
            const ef = emitFreq[i];
            const exN = qax * ef + emitOx[i];
            const eyN = qay * ef + emitOy[i];
            const nE = noiseEmit(exN, eyN) * 0.62
              + noiseEmit(exN * f1, eyN * f1) * 0.28
              + noiseEmit(exN * f2, eyN * f2) * 0.10;
            const xE = nE + usedColors[i].bias;
            const ei = 0.5 * (xE + Math.sqrt(xE * xE + 0.06)) * wCol;
            const ei2 = ei * ei;
            eSq[i] = ei2;
            sumESq += ei2;
          }

          const invSum = sumESq > 1e-12 ? 1 / sumESq : 0;
          let mixL = 0;
          let mixA = 0;
          let mixB = 0;
          let meanC = 0;
          for (let i = 0; i < baseColorCount; i += 1) {
            const wi = eSq[i] * invSum;
            const col = usedColors[i];
            mixL += wi * col.L;
            mixA += wi * col.a;
            mixB += wi * col.b;
            meanC += wi * col.C;
          }

          // Smoothly restore chroma to w-weighted mean without singular hue flips near zero.
          const curC = Math.hypot(mixA, mixB);
          if (meanC > curC && curC > 1e-5) {
            const smoothGate = curC / Math.sqrt(curC * curC + 0.00025);
            const boost = 1 + (Math.min(meanC / curC, 2.0) - 1) * smoothGate;
            mixA *= boost;
            mixB *= boost;
          }

          writeStops(mixL, mixA, mixB, idx * 9);
        }
      }
    }

    if (extraCount > 0) {
      // Place extra colours (index >= 5) as well-separated local accent clouds inside visible gas.
      const accentRng = createRng(hashSeed(seed, 'nebula-accents'));
      const stride = Math.max(2, Math.round(Math.min(cw, ch) / 36));
      const xStart = Math.max(1, Math.round(cw * 0.10));
      const xEnd = Math.min(cw - 2, Math.round(cw * 0.90));
      const yStart = Math.max(1, Math.round(ch * 0.10));
      const yEnd = Math.min(ch - 2, Math.round(ch * 0.90));
      const candX = [];
      const candY = [];
      const candQ = [];
      let maxQ = 0;

      for (let gy = yStart; gy <= yEnd; gy += stride) {
        const row = gy * cw;
        for (let gx = xStart; gx <= xEnd; gx += stride) {
          const idx = row + gx;
          const env = env4[idx];
          const dEst = env > 0.004 ? sampleRemapLut(remapDLut, dLow4[idx]) * env : 0;
          const lEst = dEst * light4[idx];
          const q = smoothstep(0.18, 0.58, env)
            * smoothstep(0.12, 0.42, dEst)
            * smoothstep(0.18, 0.48, lEst)
            * (1 - 0.72 * smoothstep(1.05, 1.55, lEst));
          if (q > 0.05) {
            candX.push(qax4[idx]);
            candY.push(qay4[idx]);
            candQ.push(q);
            if (q > maxQ) maxQ = q;
          }
        }
      }

      if (candX.length < extraCount) {
        candX.length = 0;
        candY.length = 0;
        candQ.length = 0;
        maxQ = 0;
        for (let gy = yStart; gy <= yEnd; gy += stride) {
          const row = gy * cw;
          for (let gx = xStart; gx <= xEnd; gx += stride) {
            const idx = row + gx;
            const q = Math.max(0.01, env4[idx]);
            candX.push(qax4[idx]);
            candY.push(qay4[idx]);
            candQ.push(q);
            if (q > maxQ) maxQ = q;
          }
        }
      }

      const candCount = candX.length;
      const minDist = new Float32Array(candCount);
      minDist.fill(Infinity);
      const topPool = [];
      const qFloor = maxQ * 0.72;
      for (let c = 0; c < candCount; c += 1) {
        if (candQ[c] >= qFloor) topPool.push(c);
      }

      const sigma = comp.refDim * lerp(0.066, 0.050, clamp((extraCount - 1) / 6, 0, 1));
      const accX = new Float32Array(extraCount);
      const accY = new Float32Array(extraCount);
      const accCos = new Float32Array(extraCount);
      const accSin = new Float32Array(extraCount);
      const accInvRx = new Float32Array(extraCount);
      const accInvRy = new Float32Array(extraCount);
      const accGain = new Float32Array(extraCount);
      const accPerpA = new Float32Array(extraCount);
      const accPerpB = new Float32Array(extraCount);

      for (let k = 0; k < extraCount; k += 1) {
        let bestC = 0;
        if (k === 0) {
          bestC = topPool.length > 0 ? topPool[Math.floor(accentRng() * topPool.length)] : 0;
        } else {
          let bestScore = -1;
          for (let c = 0; c < candCount; c += 1) {
            const score = minDist[c] * Math.pow(candQ[c], 0.85);
            if (score > bestScore) {
              bestScore = score;
              bestC = c;
            }
          }
        }

        const cxA = candX[bestC];
        const cyA = candY[bestC];
        accX[k] = cxA;
        accY[k] = cyA;
        for (let c = 0; c < candCount; c += 1) {
          const dist = Math.hypot(candX[c] - cxA, candY[c] - cyA);
          if (dist < minDist[c]) minDist[c] = dist;
        }

        const ang = accentRng() * Math.PI;
        accCos[k] = Math.cos(ang);
        accSin[k] = Math.sin(ang);
        const ellip = 1.0 + accentRng() * 0.38;
        const sqrtE = Math.sqrt(ellip);
        accInvRx[k] = 1 / (sigma * sqrtE);
        accInvRy[k] = sqrtE / sigma;

        const i = 5 + k;
        const col = usedColors[i];
        const wRatio = col.weight / 0.32;
        accGain[k] = 10.0 * wRatio * wRatio;

        // Tangent to OKLab hue disk; pick side aligned with neighbouring palette hues.
        if (col.C > 1e-4) {
          let pa = -col.b / col.C;
          let pb = col.a / col.C;
          let alignScore = 0;
          for (let j = 0; j < colorCount; j += 1) {
            if (j === i || usedColors[j].C < 0.015) continue;
            const dotJ = (col.a * usedColors[j].a + col.b * usedColors[j].b) / (col.C * usedColors[j].C);
            if (dotJ < 0.5) {
              alignScore += (pa * usedColors[j].a + pb * usedColors[j].b) * (0.6 + 0.4 * Math.max(0, dotJ + 0.5));
            }
          }
          if (alignScore < 0) {
            pa = -pa;
            pb = -pb;
          }
          accPerpA[k] = pa;
          accPerpB[k] = pb;
        }
      }

      for (let gy = 0; gy < ch; gy += 1) {
        if ((gy & 7) === 0 && !(await slicer.maybeYield())) return null;
        const row = gy * cw;

        for (let gx = 0; gx < cw; gx += 1) {
          const idx = row + gx;
          const qax = qax4[idx];
          const qay = qay4[idx];

          let baseSumESq = 0;
          for (let i = 0; i < baseColorCount; i += 1) {
            const wCol = usedColors[i].weight;
            if (wCol <= 1e-4) {
              eSq[i] = 0;
              continue;
            }
            const ef = emitFreq[i];
            const exN = qax * ef + emitOx[i];
            const eyN = qay * ef + emitOy[i];
            const nE = noiseEmit(exN, eyN) * 0.62
              + noiseEmit(exN * f1, eyN * f1) * 0.28
              + noiseEmit(exN * f2, eyN * f2) * 0.10;
            const xE = nE + usedColors[i].bias;
            const ei = 0.5 * (xE + Math.sqrt(xE * xE + 0.06)) * wCol;
            const ei2 = ei * ei;
            eSq[i] = ei2;
            baseSumESq += ei2;
          }

          const invBaseSum = baseSumESq > 1e-12 ? 1 / baseSumESq : 0;
          let mixL = 0;
          let mixA = 0;
          let mixB = 0;
          let meanC = 0;
          for (let i = 0; i < baseColorCount; i += 1) {
            const wi = eSq[i] * invBaseSum;
            const col = usedColors[i];
            mixL += wi * col.L;
            mixA += wi * col.a;
            mixB += wi * col.b;
            meanC += wi * col.C;
          }

          const curC = Math.hypot(mixA, mixB);
          if (meanC > curC && curC > 1e-5) {
            const smoothGate = curC / Math.sqrt(curC * curC + 0.00025);
            const boost = 1 + (Math.min(meanC / curC, 2.0) - 1) * smoothGate;
            mixA *= boost;
            mixB *= boost;
          }

          if (baseSumESq > 1e-12) {
            let accSum = 0;
            let accL = 0;
            let accA = 0;
            let accB = 0;
            let accMeanC = 0;
            let perpA = 0;
            let perpB = 0;
            for (let k = 0; k < extraCount; k += 1) {
              const gain = accGain[k];
              if (gain <= 1e-4) continue;
              const dx = qax - accX[k];
              const dy = qay - accY[k];
              const du = (dx * accCos[k] + dy * accSin[k]) * accInvRx[k];
              const dv = (-dx * accSin[k] + dy * accCos[k]) * accInvRy[k];
              const d2 = du * du + dv * dv;
              if (d2 >= 16.0) continue;
              const i = 5 + k;
              const ef = emitFreq[i];
              const nMod = noiseEmit(qax * ef + emitOx[i], qay * ef + emitOy[i]);
              const effD2 = d2 * clamp(1 + 0.32 * nMod, 0.68, 1.35);
              if (effD2 >= 12.0) continue;
              const rel = gain * Math.exp(-effD2);
              if (rel <= 1e-4) continue;
              const col = usedColors[i];
              accSum += rel;
              accL += rel * col.L;
              accA += rel * col.a;
              accB += rel * col.b;
              accMeanC += rel * col.C;
              perpA += rel * accPerpA[k];
              perpB += rel * accPerpB[k];
            }

            if (accSum > 1e-5) {
              const invAcc = 1 / accSum;
              accL *= invAcc;
              accA *= invAcc;
              accB *= invAcc;
              accMeanC *= invAcc;
              const accCurC = Math.hypot(accA, accB);
              if (accMeanC > accCurC && accCurC > 1e-5) {
                const ag = accCurC / Math.sqrt(accCurC * accCurC + 0.00025);
                const ab = 1 + (Math.min(accMeanC / accCurC, 2.5) - 1) * ag;
                accA *= ab;
                accB *= ab;
              }

              const t = accSum / (1 + accSum);
              const baseA = mixA;
              const baseB = mixB;
              const baseC = Math.hypot(baseA, baseB);
              const finalC = Math.hypot(accA, accB);
              mixL += (accL - mixL) * t;
              mixA = baseA + (accA - baseA) * t;
              mixB = baseB + (accB - baseB) * t;
              meanC += (accMeanC - meanC) * t;

              // Gently arc around the hue disk for opposing hues so soft melts never turn grey.
              const pLen = Math.hypot(perpA, perpB);
              if (baseC > 0.012 && finalC > 0.012 && pLen > 1e-5) {
                const dot = (baseA * accA + baseB * accB) / (baseC * finalC);
                if (dot < 0) {
                  const oppose = smoothstep(0.0, 1.0, -dot);
                  const chromGate = smoothstep(0.012, 0.045, baseC) * smoothstep(0.012, 0.045, finalC);
                  const bump = 4 * t * (1 - t) * oppose * chromGate * 0.36 * meanC;
                  const invP = 1 / pLen;
                  mixA += perpA * invP * bump;
                  mixB += perpB * invP * bump;
                }
              }

              const totalCurC = Math.hypot(mixA, mixB);
              if (meanC > totalCurC && totalCurC > 1e-5) {
                const sg = totalCurC / Math.sqrt(totalCurC * totalCurC + 0.00025);
                const boost = 1 + (Math.min(meanC / totalCurC, 3.0) - 1) * sg;
                mixA *= boost;
                mixB *= boost;
              }
            }
          }

          writeStops(mixL, mixA, mixB, idx * 9);
        }
      }
    }

    // Fine 2-unit grid: exact 2:1 C1 upsample of coarse fields + mid/fine octaves (wavelength >= 19).
    const dRaw2 = new Float32Array(fw * fh);
    const sRaw2 = new Float32Array(fw * fh);
    const rowQax = new Float32Array(cw);
    const rowQay = new Float32Array(cw);
    const rowEnv = new Float32Array(cw);
    const rowDLow = new Float32Array(cw);
    const rowSLow = new Float32Array(cw);

    const f3 = f2 * LACUNARITY;
    const f4 = f3 * LACUNARITY;
    const f5 = f4 * LACUNARITY;
    const invRidgeW = 1 / 0.18;

    function upsampleRowY(src, fy, dst) {
      if ((fy & 1) === 0) {
        const r = (fy >> 1) * cw;
        for (let gx = 0; gx < cw; gx += 1) dst[gx] = src[r + gx];
      } else {
        const gy = fy >> 1;
        const rm = (gy > 0 ? gy - 1 : 0) * cw;
        const r0 = gy * cw;
        const r1 = (gy + 1) * cw;
        const rp = (gy + 2 < ch ? gy + 2 : ch - 1) * cw;
        for (let gx = 0; gx < cw; gx += 1) {
          dst[gx] = -0.0625 * src[rm + gx] + 0.5625 * src[r0 + gx] + 0.5625 * src[r1 + gx] - 0.0625 * src[rp + gx];
        }
      }
    }

    for (let fy = 0; fy < fh; fy += 1) {
      if ((fy & 7) === 0 && !(await slicer.maybeYield())) return null;
      upsampleRowY(qax4, fy, rowQax);
      upsampleRowY(qay4, fy, rowQay);
      upsampleRowY(env4, fy, rowEnv);
      upsampleRowY(dLow4, fy, rowDLow);
      upsampleRowY(sLow4, fy, rowSLow);

      const dstRow = fy * fw;
      for (let fx = 0; fx < fw; fx += 1) {
        const gx = fx >> 1;
        let qax;
        let qay;
        let env;
        let dBase;
        let sBase;

        if ((fx & 1) === 0) {
          qax = rowQax[gx];
          qay = rowQay[gx];
          env = rowEnv[gx];
          dBase = rowDLow[gx];
          sBase = rowSLow[gx];
        } else {
          const xm = gx > 0 ? gx - 1 : 0;
          const x1 = gx + 1;
          const xp = gx + 2 < cw ? gx + 2 : cw - 1;
          qax = -0.0625 * rowQax[xm] + 0.5625 * rowQax[gx] + 0.5625 * rowQax[x1] - 0.0625 * rowQax[xp];
          qay = -0.0625 * rowQay[xm] + 0.5625 * rowQay[gx] + 0.5625 * rowQay[x1] - 0.0625 * rowQay[xp];
          env = -0.0625 * rowEnv[xm] + 0.5625 * rowEnv[gx] + 0.5625 * rowEnv[x1] - 0.0625 * rowEnv[xp];
          dBase = -0.0625 * rowDLow[xm] + 0.5625 * rowDLow[gx] + 0.5625 * rowDLow[x1] - 0.0625 * rowDLow[xp];
          sBase = -0.0625 * rowSLow[xm] + 0.5625 * rowSLow[gx] + 0.5625 * rowSLow[x1] - 0.0625 * rowSLow[xp];
        }

        const dstIdx = dstRow + fx;
        if (env <= 0.002) {
          dRaw2[dstIdx] = dBase;
          sRaw2[dstIdx] = sBase;
          continue;
        }

        const cxN = qax * (1 / 650) + oxCloud;
        const cyN = qay * (1 / 650) + oyCloud;
        dRaw2[dstIdx] = dBase
          + noiseCloud(cxN * f3, cyN * f3) * cd3
          + noiseCloud(cxN * f4, cyN * f4) * cd4
          + noiseCloud(cxN * f5, cyN * f5) * cd5;

        const sxN = qax * (1 / 380) + oxDust;
        const syN = qay * (1 / 380) + oyDust;
        // Smooth C-infinity ridge on one mid octave gives soft filament dust lanes without creases.
        const n2 = noiseDust(sxN * f2, syN * f2);
        const rn = n2 * invRidgeW;
        const ridge = (1 / (1 + rn * rn) - 0.28) * 1.2;
        sRaw2[dstIdx] = sBase
          + (n2 * (1 - ridgeMix) + ridge * ridgeMix) * cs2
          + noiseDust(sxN * f3, syN * f3) * cs3
          + noiseDust(sxN * f4, syN * f4) * cs4;
      }
    }

    if (!(await slicer.maybeYield())) return null;

    // Wide cheap bloom of bright parts on the 8-unit grid via 3-pass separable box blur.
    const bTotal = bw * bh;
    const bloomR = new Float32Array(bTotal);
    const bloomG = new Float32Array(bTotal);
    const bloomB = new Float32Array(bTotal);
    const bloomTmp = new Float32Array(bTotal);
    const { coreTint, dustShade, bgCenter } = pal;

    for (let by = 0; by < bh; by += 1) {
      const gy = by * 2;
      const cRow = gy * cw;
      const fRow = gy * 2 * fw;
      const bRow = by * bw;
      for (let bx = 0; bx < bw; bx += 1) {
        const gx = bx * 2;
        const cIdx = cRow + gx;
        const env = env4[cIdx];
        if (env <= 0.004) continue;

        const fIdx = fRow + gx * 2;
        const D = sampleRemapLut(remapDLut, dRaw2[fIdx]) * env;
        if (D <= 0.01) continue;

        const L = D * light4[cIdx];
        const sOff = cIdx * 9;
        const t1 = 1 - fastNegExp(L * 4.2);
        let r = bgCenter.r + (stops4[sOff] - bgCenter.r) * t1;
        let g = bgCenter.g + (stops4[sOff + 1] - bgCenter.g) * t1;
        let b = bgCenter.b + (stops4[sOff + 2] - bgCenter.b) * t1;
        if (L > 0.18) {
          const t2 = smoothstep(0.18, 0.92, L);
          r += (stops4[sOff + 3] - r) * t2;
          g += (stops4[sOff + 4] - g) * t2;
          b += (stops4[sOff + 5] - b) * t2;
        }
        if (L > 0.68) {
          const t3 = smoothstep(0.68, 1.48, L);
          r += (stops4[sOff + 6] - r) * t3;
          g += (stops4[sOff + 7] - g) * t3;
          b += (stops4[sOff + 8] - b) * t3;
        }
        if (L > 1.38) {
          const t4 = smoothstep(1.38, 2.28, L) * 0.78;
          r += (coreTint.r - r) * t4;
          g += (coreTint.g - g) * t4;
          b += (coreTint.b - b) * t4;
        }

        const S = sampleRemapLut(remapSLut, sRaw2[fIdx]) * D * (1.35 - 0.35 * D);
        const T = fastNegExp(dustK * (isLight ? 0.62 : 1.0) * S);
        if (isLight) {
          r = dustShade.r + (r - dustShade.r) * T;
          g = dustShade.g + (g - dustShade.g) * T;
          b = dustShade.b + (b - dustShade.b) * T;
          const glow = smoothstep(0.85, 1.85, L);
          if (glow > 0.002) {
            bloomR[bRow + bx] = r * glow;
            bloomG[bRow + bx] = g * glow;
            bloomB[bRow + bx] = b * glow;
          }
        } else {
          const dWgt = (1 - T) * Math.min(1, L * 1.35);
          r = bgCenter.r + (r - bgCenter.r) * T + dustShade.r * dWgt;
          g = bgCenter.g + (g - bgCenter.g) * T + dustShade.g * dWgt;
          b = bgCenter.b + (b - bgCenter.b) * T + dustShade.b * dWgt;
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const bright = smoothstep(0.14, 0.72, lum) * 0.65 + smoothstep(0.48, 1.12, lum) * 0.35;
          if (bright > 0.002) {
            bloomR[bRow + bx] = r * bright;
            bloomG[bRow + bx] = g * bright;
            bloomB[bRow + bx] = b * bright;
          }
        }
      }
    }

    blurChannel3Pass(bloomR, bloomTmp, bw, bh, 10);
    if (!(await slicer.maybeYield())) return null;
    blurChannel3Pass(bloomG, bloomTmp, bw, bh, 10);
    if (!(await slicer.maybeYield())) return null;
    blurChannel3Pass(bloomB, bloomTmp, bw, bh, 10);

    return {
      cw, ch, fw, fh, bw, bh, qax4, qay4, env4, light4, stops4,
      dRaw2, sRaw2, bloomR, bloomG, bloomB, remapDLut, remapSLut, dustK
    };
  }

  function sampleGridBilinear(grid, w, h, gx, gy) {
    const x0 = clamp(Math.floor(gx), 0, w - 1);
    const y0 = clamp(Math.floor(gy), 0, h - 1);
    const x1 = x0 < w - 1 ? x0 + 1 : x0;
    const y1 = y0 < h - 1 ? y0 + 1 : y0;
    const tx = clamp(gx - x0, 0, 1);
    const ty = clamp(gy - y0, 0, 1);
    const r0 = y0 * w;
    const r1 = y1 * w;
    return lerp(lerp(grid[r0 + x0], grid[r0 + x1], tx), lerp(grid[r1 + x0], grid[r1 + x1], tx), ty);
  }

  async function renderPixels(
    imageData, width, height, virtualW, virtualH, comp, fields, fineTile, pal, complexity, distortion, slicer
  ) {
    const out = imageData.data;
    const {
      cw, ch, fw, fh, bw, bh, qax4, qay4, env4, light4, stops4,
      dRaw2, sRaw2, bloomR, bloomG, bloomB, remapDLut, remapSLut, dustK
    } = fields;

    const cX = buildCubicXTable(width, cw, cubicBSplineWeights);
    const fX = buildCubicXTable(width, fw, catmullRomWeights);
    const bX0 = new Int32Array(width);
    const bX1 = new Int32Array(width);
    const bTx = new Float32Array(width);
    const invW = 1 / width;
    const invH = 1 / height;
    const maxBx = bw - 1;
    const maxBy = bh - 1;
    for (let x = 0; x < width; x += 1) {
      const fxB = ((x + 0.5) * invW) * maxBx;
      const ib0 = clamp(Math.floor(fxB), 0, bw - 2);
      bX0[x] = ib0;
      bX1[x] = ib0 + 1;
      bTx[x] = fxB - ib0;
    }

    const rowQax = new Float32Array(cw);
    const rowQay = new Float32Array(cw);
    const rowEnv = new Float32Array(cw);
    const rowLight = new Float32Array(cw);
    const rowStops = new Float32Array(cw * 9);
    const rowDRaw = new Float32Array(fw);
    const rowSRaw = new Float32Array(fw);
    const rowBloomR = new Float32Array(bw);
    const rowBloomG = new Float32Array(bw);
    const rowBloomB = new Float32Array(bw);

    const { isLight, isChromatic, bgCenter, bgOuter, dustShade, coreTint } = pal;
    const { halfW, halfH, invRef } = comp;
    const tileScaleD = TILE_SIZE / TILE_SPAN;
    const tileScaleS = TILE_SIZE / (TILE_SPAN * 1.18);
    const fineAmpD = lerp(0.016, 0.044, complexity) * lerp(0.85, 1.25, distortion);
    const fineAmpS = lerp(0.014, 0.038, complexity) * lerp(0.85, 1.25, distortion);
    const dustKR = isLight ? dustK * 0.62 : (isChromatic ? dustK * 0.86 : dustK);
    const dustKG = isLight ? dustK * 0.66 : dustK;
    const dustKB = isLight ? dustK * 0.72 : (isChromatic ? dustK * 1.16 : dustK);
    const bloomGain = isLight ? 0.16 : 0.34;
    const knee = isLight ? 0.88 : 0.80;
    const cap = isLight ? 0.985 : 0.965;
    const invHead = 1 / (cap - knee);
    const wTmp = [0, 0, 0, 0];
    const maxCy = ch - 1;
    const maxFy = fh - 1;

    for (let y = 0; y < height; y += 1) {
      if ((y & 7) === 0 && !(await slicer.maybeYield())) return false;
      const vNorm = (y + 0.5) * invH;

      const fyC = vNorm * maxCy;
      const yc1 = clamp(Math.floor(fyC), 0, ch - 2);
      cubicBSplineWeights(fyC - yc1, wTmp);
      const cw0 = wTmp[0];
      const cw1 = wTmp[1];
      const cw2 = wTmp[2];
      const cw3 = wTmp[3];
      const cr0 = (yc1 > 0 ? yc1 - 1 : 0) * cw;
      const cr1 = yc1 * cw;
      const cr2 = (yc1 + 1) * cw;
      const cr3 = (yc1 + 2 < ch ? yc1 + 2 : maxCy) * cw;

      for (let gx = 0; gx < cw; gx += 1) {
        const i0 = cr0 + gx;
        const i1 = cr1 + gx;
        const i2 = cr2 + gx;
        const i3 = cr3 + gx;
        rowQax[gx] = qax4[i0] * cw0 + qax4[i1] * cw1 + qax4[i2] * cw2 + qax4[i3] * cw3;
        rowQay[gx] = qay4[i0] * cw0 + qay4[i1] * cw1 + qay4[i2] * cw2 + qay4[i3] * cw3;
        rowEnv[gx] = env4[i0] * cw0 + env4[i1] * cw1 + env4[i2] * cw2 + env4[i3] * cw3;
        rowLight[gx] = light4[i0] * cw0 + light4[i1] * cw1 + light4[i2] * cw2 + light4[i3] * cw3;
        const s0 = i0 * 9;
        const s1 = i1 * 9;
        const s2 = i2 * 9;
        const s3 = i3 * 9;
        const dOff = gx * 9;
        for (let k = 0; k < 9; k += 1) {
          rowStops[dOff + k] = stops4[s0 + k] * cw0 + stops4[s1 + k] * cw1 + stops4[s2 + k] * cw2 + stops4[s3 + k] * cw3;
        }
      }

      const fyF = vNorm * maxFy;
      const yf1 = clamp(Math.floor(fyF), 0, fh - 2);
      catmullRomWeights(fyF - yf1, wTmp);
      const fw0 = wTmp[0];
      const fw1 = wTmp[1];
      const fw2 = wTmp[2];
      const fw3 = wTmp[3];
      const fr0 = (yf1 > 0 ? yf1 - 1 : 0) * fw;
      const fr1 = yf1 * fw;
      const fr2 = (yf1 + 1) * fw;
      const fr3 = (yf1 + 2 < fh ? yf1 + 2 : maxFy) * fw;
      for (let gx = 0; gx < fw; gx += 1) {
        rowDRaw[gx] = dRaw2[fr0 + gx] * fw0 + dRaw2[fr1 + gx] * fw1 + dRaw2[fr2 + gx] * fw2 + dRaw2[fr3 + gx] * fw3;
        rowSRaw[gx] = sRaw2[fr0 + gx] * fw0 + sRaw2[fr1 + gx] * fw1 + sRaw2[fr2 + gx] * fw2 + sRaw2[fr3 + gx] * fw3;
      }

      const fyB = vNorm * maxBy;
      const yb0 = clamp(Math.floor(fyB), 0, bh - 2);
      const bty = fyB - yb0;
      const br0 = yb0 * bw;
      const br1 = (yb0 + 1) * bw;
      for (let bx = 0; bx < bw; bx += 1) {
        rowBloomR[bx] = bloomR[br0 + bx] + (bloomR[br1 + bx] - bloomR[br0 + bx]) * bty;
        rowBloomG[bx] = bloomG[br0 + bx] + (bloomG[br1 + bx] - bloomG[br0 + bx]) * bty;
        rowBloomB[bx] = bloomB[br0 + bx] + (bloomB[br1 + bx] - bloomB[br0 + bx]) * bty;
      }

      const vNormCoord = (vNorm * virtualH - halfH) * invRef;
      const vSq2 = vNormCoord * vNormCoord;
      const bayerRow = (y & 3) * 4;
      const outRow = y * width * 4;

      for (let x = 0; x < width; x += 1) {
        const u = ((x + 0.5) * invW * virtualW - halfW) * invRef;
        const vign = clamp((u * u + vSq2) * 1.45, 0, 1);
        const bgR = bgCenter.r + (bgOuter.r - bgCenter.r) * vign;
        const bgG = bgCenter.g + (bgOuter.g - bgCenter.g) * vign;
        const bgB = bgCenter.b + (bgOuter.b - bgCenter.b) * vign;
        let r = bgR;
        let g = bgG;
        let b = bgB;

        const cj0 = cX.i0[x];
        const cj1 = cX.i1[x];
        const cj2 = cX.i2[x];
        const cj3 = cX.i3[x];
        const ck0 = cX.w0[x];
        const ck1 = cX.w1[x];
        const ck2 = cX.w2[x];
        const ck3 = cX.w3[x];
        const env = rowEnv[cj0] * ck0 + rowEnv[cj1] * ck1 + rowEnv[cj2] * ck2 + rowEnv[cj3] * ck3;

        if (env > 0.003) {
          const qax = rowQax[cj0] * ck0 + rowQax[cj1] * ck1 + rowQax[cj2] * ck2 + rowQax[cj3] * ck3;
          const qay = rowQay[cj0] * ck0 + rowQay[cj1] * ck1 + rowQay[cj2] * ck2 + rowQay[cj3] * ck3;

          const tdx = qax * tileScaleD;
          const tdy = qay * tileScaleD;
          const ixD = Math.floor(tdx);
          const iyD = Math.floor(tdy);
          const fxD = tdx - ixD;
          const fyD = tdy - iyD;
          const dx0 = ixD & TILE_MASK;
          const dx1 = (dx0 + 1) & TILE_MASK;
          const dy0 = (iyD & TILE_MASK) << 8;
          const dy1 = ((iyD + 1) & TILE_MASK) << 8;
          const nD0 = fineTile[dy0 + dx0] + (fineTile[dy0 + dx1] - fineTile[dy0 + dx0]) * fxD;
          const nD1 = fineTile[dy1 + dx0] + (fineTile[dy1 + dx1] - fineTile[dy1 + dx0]) * fxD;
          const fineD = nD0 + (nD1 - nD0) * fyD;

          const fj0 = fX.i0[x];
          const fj1 = fX.i1[x];
          const fj2 = fX.i2[x];
          const fj3 = fX.i3[x];
          const fk0 = fX.w0[x];
          const fk1 = fX.w1[x];
          const fk2 = fX.w2[x];
          const fk3 = fX.w3[x];

          const dRaw = rowDRaw[fj0] * fk0 + rowDRaw[fj1] * fk1 + rowDRaw[fj2] * fk2 + rowDRaw[fj3] * fk3 + fineD * fineAmpD;
          const D = sampleRemapLut(remapDLut, dRaw) * env;

          if (D > 0.001) {
            const light = rowLight[cj0] * ck0 + rowLight[cj1] * ck1 + rowLight[cj2] * ck2 + rowLight[cj3] * ck3;
            const L = D * light;
            const p0 = cj0 * 9;
            const p1 = cj1 * 9;
            const p2 = cj2 * 9;
            const p3 = cj3 * 9;

            const deepR = rowStops[p0] * ck0 + rowStops[p1] * ck1 + rowStops[p2] * ck2 + rowStops[p3] * ck3;
            const deepG = rowStops[p0 + 1] * ck0 + rowStops[p1 + 1] * ck1 + rowStops[p2 + 1] * ck2 + rowStops[p3 + 1] * ck3;
            const deepB = rowStops[p0 + 2] * ck0 + rowStops[p1 + 2] * ck1 + rowStops[p2 + 2] * ck2 + rowStops[p3 + 2] * ck3;
            const t1 = 1 - fastNegExp(L * 4.2);
            r += (deepR - r) * t1;
            g += (deepG - g) * t1;
            b += (deepB - b) * t1;

            if (L > 0.18) {
              const t2 = smoothstep(0.18, 0.92, L);
              const midR = rowStops[p0 + 3] * ck0 + rowStops[p1 + 3] * ck1 + rowStops[p2 + 3] * ck2 + rowStops[p3 + 3] * ck3;
              const midG = rowStops[p0 + 4] * ck0 + rowStops[p1 + 4] * ck1 + rowStops[p2 + 4] * ck2 + rowStops[p3 + 4] * ck3;
              const midB = rowStops[p0 + 5] * ck0 + rowStops[p1 + 5] * ck1 + rowStops[p2 + 5] * ck2 + rowStops[p3 + 5] * ck3;
              r += (midR - r) * t2;
              g += (midG - g) * t2;
              b += (midB - b) * t2;

              if (L > 0.68) {
                const t3 = smoothstep(0.68, 1.48, L);
                const tintR = rowStops[p0 + 6] * ck0 + rowStops[p1 + 6] * ck1 + rowStops[p2 + 6] * ck2 + rowStops[p3 + 6] * ck3;
                const tintG = rowStops[p0 + 7] * ck0 + rowStops[p1 + 7] * ck1 + rowStops[p2 + 7] * ck2 + rowStops[p3 + 7] * ck3;
                const tintB = rowStops[p0 + 8] * ck0 + rowStops[p1 + 8] * ck1 + rowStops[p2 + 8] * ck2 + rowStops[p3 + 8] * ck3;
                r += (tintR - r) * t3;
                g += (tintG - g) * t3;
                b += (tintB - b) * t3;

                if (L > 1.38) {
                  const t4 = smoothstep(1.38, 2.28, L) * 0.78;
                  r += (coreTint.r - r) * t4;
                  g += (coreTint.g - g) * t4;
                  b += (coreTint.b - b) * t4;
                }
              }
            }

            // Decorrelated fine tile lookup for dust via 90-degree axis swap + offset.
            const tsx = (qay + 73) * tileScaleS;
            const tsy = (-qax + 41) * tileScaleS;
            const ixS = Math.floor(tsx);
            const iyS = Math.floor(tsy);
            const fxS = tsx - ixS;
            const fyS = tsy - iyS;
            const sx0 = ixS & TILE_MASK;
            const sx1 = (sx0 + 1) & TILE_MASK;
            const sy0 = (iyS & TILE_MASK) << 8;
            const sy1 = ((iyS + 1) & TILE_MASK) << 8;
            const nS0 = fineTile[sy0 + sx0] + (fineTile[sy0 + sx1] - fineTile[sy0 + sx0]) * fxS;
            const nS1 = fineTile[sy1 + sx0] + (fineTile[sy1 + sx1] - fineTile[sy1 + sx0]) * fxS;
            const fineS = nS0 + (nS1 - nS0) * fyS;

            const sRaw = rowSRaw[fj0] * fk0 + rowSRaw[fj1] * fk1 + rowSRaw[fj2] * fk2 + rowSRaw[fj3] * fk3 + fineS * fineAmpS;
            const S = sampleRemapLut(remapSLut, sRaw) * D * (1.35 - 0.35 * D);
            if (S > 0.002) {
              const tR = fastNegExp(dustKR * S);
              const tG = fastNegExp(dustKG * S);
              const tB = fastNegExp(dustKB * S);
              if (isLight) {
                r = dustShade.r + (r - dustShade.r) * tR;
                g = dustShade.g + (g - dustShade.g) * tG;
                b = dustShade.b + (b - dustShade.b) * tB;
              } else {
                const lGate = L < 0.74 ? L * 1.35 : 1;
                r = bgR + (r - bgR) * tR + dustShade.r * (1 - tR) * lGate;
                g = bgG + (g - bgG) * tG + dustShade.g * (1 - tG) * lGate;
                b = bgB + (b - bgB) * tB + dustShade.b * (1 - tB) * lGate;
              }
            }
          }
        }

        const bi0 = bX0[x];
        const bi1 = bX1[x];
        const btx = bTx[x];
        const blR = rowBloomR[bi0] + (rowBloomR[bi1] - rowBloomR[bi0]) * btx;
        const blG = rowBloomG[bi0] + (rowBloomG[bi1] - rowBloomG[bi0]) * btx;
        const blB = rowBloomB[bi0] + (rowBloomB[bi1] - rowBloomB[bi0]) * btx;
        if (isLight) {
          const blLift = clamp((blR + blG + blB) * 0.333 * bloomGain, 0, 0.22);
          r += (coreTint.r - r) * blLift;
          g += (coreTint.g - g) * blLift;
          b += (coreTint.b - b) * blLift;
        } else {
          r += blR * bloomGain;
          g += blG * bloomGain;
          b += blB * bloomGain;
        }

        const peak = r > g ? (r > b ? r : b) : (g > b ? g : b);
        if (peak > knee) {
          const excess = peak - knee;
          const uEx = excess * invHead;
          const gain = (knee + excess / Math.sqrt(1 + uEx * uEx)) / peak;
          r *= gain;
          g *= gain;
          b *= gain;
        }

        const dither = BAYER_4X4[bayerRow + (x & 3)];
        const dst = outRow + x * 4;
        out[dst] = clamp(Math.round(linearToSrgbFloat(r) + dither), 0, 255);
        out[dst + 1] = clamp(Math.round(linearToSrgbFloat(g) + dither), 0, 255);
        out[dst + 2] = clamp(Math.round(linearToSrgbFloat(b) + dither), 0, 255);
        out[dst + 3] = 255;
      }
    }

    return true;
  }

  function generateStars(virtualW, virtualH, comp, pal, seed) {
    const starRng = createRng(hashSeed(seed, 'nebula-stars'));
    const clusterCount = 4 + Math.floor(starRng() * 3);
    const clusters = new Array(clusterCount);
    const core1Vx = comp.c1x + comp.halfW;
    const core1Vy = comp.c1y + comp.halfH;
    const core2Vx = comp.c2x + comp.halfW;
    const core2Vy = comp.c2y + comp.halfH;

    for (let c = 0; c < clusterCount; c += 1) {
      const cx = c === 0
        ? clamp(core1Vx + (starRng() - 0.5) * comp.refDim * 0.26, 30, virtualW - 30)
        : (c === 1
          ? clamp(core2Vx + (starRng() - 0.5) * comp.refDim * 0.30, 30, virtualW - 30)
          : virtualW * (0.08 + starRng() * 0.84));
      const cy = c === 0
        ? clamp(core1Vy + (starRng() - 0.5) * comp.refDim * 0.26, 30, virtualH - 30)
        : (c === 1
          ? clamp(core2Vy + (starRng() - 0.5) * comp.refDim * 0.30, 30, virtualH - 30)
          : virtualH * (0.08 + starRng() * 0.84));
      clusters[c] = { cx, cy, spread: comp.refDim * (0.095 + starRng() * 0.11) };
    }

    const offsetU = starRng();
    const offsetV = starRng();
    const starColors = pal.starColors;
    const colorCount = starColors.length;
    const stars = new Array(MAX_STARS);

    for (let i = 0; i < MAX_STARS; i += 1) {
      const clusterRoll = starRng();
      const clusterPick = Math.floor(starRng() * clusterCount);
      const gx = (starRng() + starRng() + starRng() - 1.5) * 0.85;
      const gy = (starRng() + starRng() + starRng() - 1.5) * 0.85;
      const jitterX = (starRng() - 0.5) * 0.04;
      const jitterY = (starRng() - 0.5) * 0.04;
      const magRoll = starRng();
      const depthRoll = starRng();
      const colorRoll = starRng();
      const brightJitter = starRng();

      let vx;
      let vy;
      if (clusterRoll < 0.22) {
        const cl = clusters[clusterPick];
        vx = cl.cx + gx * cl.spread;
        vy = cl.cy + gy * cl.spread;
        if (vx < 4 || vx > virtualW - 4 || vy < 4 || vy > virtualH - 4) {
          vx = clamp(((vx % virtualW) + virtualW) % virtualW, 4, virtualW - 4);
          vy = clamp(((vy % virtualH) + virtualH) % virtualH, 4, virtualH - 4);
        }
      } else {
        vx = 4 + ((offsetU + (i + 1) * R2_A1 + jitterX + 1) % 1) * (virtualW - 8);
        vy = 4 + ((offsetV + (i + 1) * R2_A2 + jitterY + 1) % 1) * (virtualH - 8);
      }

      const tier = Math.pow(magRoll, 4.0);
      let rVirt;
      let brightness;
      let haloRadius = 0;
      let haloStrength = 0;
      if (tier < 0.25) {
        const t = tier / 0.25;
        rVirt = lerp(0.55, 0.90, t);
        brightness = lerp(0.22, 0.58, t) * (0.84 + 0.32 * brightJitter);
      } else if (tier < 0.86) {
        const t = (tier - 0.25) / 0.61;
        rVirt = lerp(0.90, 1.56, t);
        brightness = lerp(0.58, 1.26, t) * (0.86 + 0.28 * brightJitter);
      } else {
        const t = (tier - 0.86) / 0.14;
        rVirt = lerp(1.56, 2.42, t);
        brightness = lerp(1.26, 2.10, t) * (0.88 + 0.24 * brightJitter);
        haloRadius = rVirt * lerp(2.8, 4.3, t);
        haloStrength = lerp(0.12, 0.26, t);
      }

      const color = starColors[Math.min(colorCount - 1, Math.floor(colorRoll * colorCount))];
      stars[i] = {
        vx, vy, rVirt, brightness, haloRadius, haloStrength,
        isForeground: depthRoll > 0.84, r: color.r, g: color.g, b: color.b
      };
    }

    return stars;
  }

  async function renderStars(
    imageData, width, height, scale, virtualW, virtualH, stars, fields, pal, complexity, slicer
  ) {
    const out = imageData.data;
    const { cw, ch, fw, fh, env4, dRaw2, sRaw2, remapDLut, remapSLut, dustK } = fields;
    const { isLight, dustShade } = pal;

    const exactCount = lerp(55, 395, Math.pow(complexity, 1.05));
    const fullCount = Math.min(MAX_STARS, Math.ceil(exactCount));
    const fadeBand = 16;

    for (let i = 0; i < fullCount; i += 1) {
      if ((i & 63) === 0 && !(await slicer.maybeYield())) return false;

      const star = stars[i];
      const prefixFade = i > exactCount - fadeBand ? smoothstep(exactCount, exactCount - fadeBand, i) : 1;
      if (prefixFade <= 0.01) continue;

      const uNorm = star.vx / virtualW;
      const vNorm = star.vy / virtualH;
      const envHere = sampleGridBilinear(env4, cw, ch, uNorm * (cw - 1), vNorm * (ch - 1));
      const dHere = envHere > 0.004
        ? sampleRemapLut(remapDLut, sampleGridBilinear(dRaw2, fw, fh, uNorm * (fw - 1), vNorm * (fh - 1))) * envHere
        : 0;
      const sHere = dHere > 0.002
        ? sampleRemapLut(remapSLut, sampleGridBilinear(sRaw2, fw, fh, uNorm * (fw - 1), vNorm * (fh - 1))) * dHere * (1.35 - 0.35 * dHere)
        : 0;

      const opticalDepth = star.isForeground
        ? (dustK * sHere * 0.14 + dHere * 0.12)
        : (dustK * sHere * 1.15 + dHere * 0.65);
      const extinction = fastNegExp(opticalDepth);
      const vis = extinction * prefixFade;
      if (vis < 0.05) continue;

      const cx = uNorm * width - 0.5;
      const cy = vNorm * height - 0.5;
      const idealSigma = star.rVirt * scale * 0.58;
      const coreSigma = Math.max(0.55, idealSigma);
      const fluxScale = idealSigma < coreSigma ? (idealSigma / coreSigma) * (idealSigma / coreSigma) : 1;
      const coreGain = star.brightness * vis * fluxScale;
      const invTwoCoreSq = 1 / (2 * coreSigma * coreSigma);

      const hasHalo = star.haloRadius > 0;
      const haloSigma = hasHalo ? Math.max(coreSigma * 2.2, star.haloRadius * scale * 0.42) : 0;
      const invTwoHaloSq = hasHalo ? 1 / (2 * haloSigma * haloSigma) : 0;
      const haloGain = hasHalo ? star.haloStrength * vis * (0.45 + 0.55 * extinction) : 0;

      const boundR = Math.ceil(hasHalo ? haloSigma * 3.1 : coreSigma * 3.2);
      const xMin = Math.max(0, Math.floor(cx - boundR));
      const xMax = Math.min(width - 1, Math.ceil(cx + boundR));
      const yMin = Math.max(0, Math.floor(cy - boundR));
      const yMax = Math.min(height - 1, Math.ceil(cy + boundR));

      if (isLight) {
        const mistCover = clamp(sHere * 0.8 + dHere * 0.45, 0, 1);
        const glintAura = (1 - mistCover * 0.65) * 0.22 * Math.min(1, coreGain * 0.85);
        const auraSigma = coreSigma * 1.95;
        const invTwoAuraSq = 1 / (2 * auraSigma * auraSigma);

        for (let py = yMin; py <= yMax; py += 1) {
          const dySq = (py - cy) * (py - cy);
          const rowOff = py * width * 4;
          const bayerRow = (py & 3) * 4;
          for (let px = xMin; px <= xMax; px += 1) {
            const dSq = (px - cx) * (px - cx) + dySq;
            const coreP = Math.exp(-dSq * invTwoCoreSq);
            const haloP = hasHalo ? Math.exp(-dSq * invTwoHaloSq) : 0;
            const auraP = glintAura > 0.01 ? Math.exp(-dSq * invTwoAuraSq) : 0;
            if (coreP < 0.004 && haloP < 0.004 && auraP < 0.004) continue;

            const dst = rowOff + px * 4;
            let r = LINEAR_BYTE_LUT[out[dst]];
            let g = LINEAR_BYTE_LUT[out[dst + 1]];
            let b = LINEAR_BYTE_LUT[out[dst + 2]];
            if (auraP > 0.004) {
              const aMix = clamp(auraP * glintAura * (1 - coreP * 0.85), 0, 0.28);
              r += (dustShade.r - r) * aMix;
              g += (dustShade.g - g) * aMix;
              b += (dustShade.b - b) * aMix;
            }
            const sparkle = clamp(coreP * coreGain * 0.90 + haloP * haloGain * 0.55, 0, 0.94);
            r += (star.r - r) * sparkle;
            g += (star.g - g) * sparkle;
            b += (star.b - b) * sparkle;

            const dither = BAYER_4X4[bayerRow + (px & 3)];
            out[dst] = clamp(Math.round(linearToSrgbFloat(r) + dither), 0, 255);
            out[dst + 1] = clamp(Math.round(linearToSrgbFloat(g) + dither), 0, 255);
            out[dst + 2] = clamp(Math.round(linearToSrgbFloat(b) + dither), 0, 255);
          }
        }
      } else {
        for (let py = yMin; py <= yMax; py += 1) {
          const dySq = (py - cy) * (py - cy);
          const rowOff = py * width * 4;
          const bayerRow = (py & 3) * 4;
          for (let px = xMin; px <= xMax; px += 1) {
            const dSq = (px - cx) * (px - cx) + dySq;
            const coreP = Math.exp(-dSq * invTwoCoreSq);
            const haloP = hasHalo ? Math.exp(-dSq * invTwoHaloSq) : 0;
            const intensity = coreP * coreGain + haloP * haloGain;
            if (intensity < 0.003) continue;

            const dst = rowOff + px * 4;
            let r = LINEAR_BYTE_LUT[out[dst]] + star.r * intensity;
            let g = LINEAR_BYTE_LUT[out[dst + 1]] + star.g * intensity;
            let b = LINEAR_BYTE_LUT[out[dst + 2]] + star.b * intensity;

            const peak = r > g ? (r > b ? r : b) : (g > b ? g : b);
            if (peak > 0.76) {
              const excess = peak - 0.76;
              const cap = 0.97 - 0.76;
              const ratio = (0.76 + excess / Math.sqrt(1 + (excess / cap) * (excess / cap))) / peak;
              r *= ratio;
              g *= ratio;
              b *= ratio;
            }

            const dither = BAYER_4X4[bayerRow + (px & 3)];
            out[dst] = clamp(Math.round(linearToSrgbFloat(r) + dither), 0, 255);
            out[dst + 1] = clamp(Math.round(linearToSrgbFloat(g) + dither), 0, 255);
            out[dst + 2] = clamp(Math.round(linearToSrgbFloat(b) + dither), 0, 255);
          }
        }
      }
    }

    return true;
  }

  async function draw(ctx, options) {
    const { width, height, scale, vw, vh, palette, complexity, distortion, flow, seed, slicer } = options;
    if (!(await slicer.maybeYield())) return false;

    const virtualW = Math.round(vw * 1000) / 1000;
    const virtualH = Math.round(vh * 1000) / 1000;

    const pal = buildNebulaPalette(palette, complexity, seed);
    const comp = createComposition(virtualW, virtualH, complexity, flow, seed);
    const fineTile = createTileableNoiseTile(seed, complexity);
    const stars = generateStars(virtualW, virtualH, comp, pal, seed);
    const fields = await buildFields(virtualW, virtualH, comp, pal, complexity, distortion, flow, seed, slicer);
    if (!fields) return false;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;

    const imageData = ctx.createImageData(width, height);
    if (!(await renderPixels(imageData, width, height, virtualW, virtualH, comp, fields, fineTile, pal, complexity, distortion, slicer))) {
      return false;
    }
    if (!(await renderStars(imageData, width, height, scale, virtualW, virtualH, stars, fields, pal, complexity, slicer))) {
      return false;
    }

    ctx.putImageData(imageData, 0, 0);
    return Boolean(await slicer.maybeYield());
  }

  engine.registerStyle('nebula', { label: 'Nebula', draw });
})();
