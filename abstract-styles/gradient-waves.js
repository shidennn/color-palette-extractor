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
    oklabToRgb,
    shiftOklabColor,
    mixOklabValues
  } = engine.core;

  const MAX_MAIN_LAYERS = 18;
  const MAX_FOLDS = 6;
  const CURVE_SAMPLES = 224;
  const GRID_STEP = 4;
  const INV_GRID_STEP = 1 / GRID_STEP;
  const LUT_SIZE = 256;
  const FALLOFF_LUT_SIZE = 1024;
  const GOLDEN_CONJ = 0.6180339887498949;
  const INV_255 = 1 / 255;

  // Continuous 1024-entry float falloff LUTs eliminate stacked-stroke stepping and inner-loop Math.exp calls.
  const SHADOW_LUT = new Float32Array(FALLOFF_LUT_SIZE);
  const GLOW_LUT = new Float32Array(FALLOFF_LUT_SIZE);
  const HALO_LUT = new Float32Array(FALLOFF_LUT_SIZE);
  const FOLD_BODY_LUT = new Float32Array(FALLOFF_LUT_SIZE);

  for (let i = 0; i < FALLOFF_LUT_SIZE; i += 1) {
    const u = i / (FALLOFF_LUT_SIZE - 1);
    const shCut = smoothstep(1.0, 0.70, u);
    SHADOW_LUT[i] = (
      0.34 * Math.exp(-Math.pow(u / 0.22, 1.45))
      + 0.66 * Math.exp(-Math.pow(u / 0.54, 2.0))
    ) * shCut;
    GLOW_LUT[i] = Math.exp(-Math.pow(u / 0.48, 1.6)) * smoothstep(1.0, 0.65, u);
    HALO_LUT[i] = Math.exp(-u * u * 3.8) * smoothstep(1.0, 0.65, u);
    FOLD_BODY_LUT[i] = Math.exp(-Math.pow(u / 0.50, 1.55)) * smoothstep(1.0, 0.68, u);
  }

  function sampleFalloff(lut, u) {
    if (u <= 0) return lut[0];
    if (u >= 1) return 0;
    const pos = u * (FALLOFF_LUT_SIZE - 1);
    const idx = pos | 0;
    const frac = pos - idx;
    return lut[idx] + (lut[idx + 1] - lut[idx]) * frac;
  }

  function oklabDist(first, second) {
    const dL = (first.L - second.L) * 1.15;
    const da = first.a - second.a;
    const db = first.b - second.b;
    return Math.sqrt(dL * dL + da * da + db * db);
  }

  function areNearComplementary(first, second) {
    return first.C > 0.045
      && second.C > 0.045
      && (first.a * second.a + first.b * second.b) < -0.004;
  }

  function mixOklabColor(first, second, amount) {
    const mixed = mixOklabValues(first, second, amount);
    const rgb = oklabToRgb(mixed.L, mixed.a, mixed.b);
    return {
      L: mixed.L,
      a: mixed.a,
      b: mixed.b,
      C: mixed.C,
      red: rgb.red,
      green: rgb.green,
      blue: rgb.blue
    };
  }

  function colorHarmonyScore(first, second) {
    const chromaNorm = Math.max(0.012, first.C * second.C);
    const cosHue = (first.a * second.a + first.b * second.b) / chromaNorm;
    const dL = Math.abs(first.L - second.L);
    const compPenalty = areNearComplementary(first, second) ? -1.4 : 0;
    return cosHue * 0.9 - Math.abs(dL - 0.16) * 0.6 + compPenalty;
  }

  // Float sRGB conversion from OKLab preserves full 32-bit float precision inside gradient LUTs.
  function oklabToSrgbFloat(L, a, ob, out, offset) {
    const targetL = clamp(L, 0, 1);
    let ca = a;
    let cb = ob;
    let lC = targetL + 0.3963377774 * ca + 0.2158037573 * cb;
    let mC = targetL - 0.1055613458 * ca - 0.0638541728 * cb;
    let sC = targetL - 0.0894841775 * ca - 1.2914855480 * cb;
    let l = lC * lC * lC;
    let m = mC * mC * mC;
    let s = sC * sC * sC;
    let r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    let g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    let b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

    if (r < 0 || r > 1 || g < 0 || g > 1 || b < 0 || b > 1) {
      let low = 0;
      let high = 1;
      for (let step = 0; step < 7; step += 1) {
        const mid = (low + high) * 0.5;
        const am = ca * mid;
        const bm = cb * mid;
        lC = targetL + 0.3963377774 * am + 0.2158037573 * bm;
        mC = targetL - 0.1055613458 * am - 0.0638541728 * bm;
        sC = targetL - 0.0894841775 * am - 1.2914855480 * bm;
        l = lC * lC * lC;
        m = mC * mC * mC;
        s = sC * sC * sC;
        const cr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
        const cg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
        const cbLin = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
        if (cr >= 0 && cr <= 1 && cg >= 0 && cg <= 1 && cbLin >= 0 && cbLin <= 1) {
          low = mid;
          r = cr;
          g = cg;
          b = cbLin;
        } else {
          high = mid;
        }
      }
      ca *= low;
      cb *= low;
      lC = targetL + 0.3963377774 * ca + 0.2158037573 * cb;
      mC = targetL - 0.1055613458 * ca - 0.0638541728 * cb;
      sC = targetL - 0.0894841775 * ca - 1.2914855480 * cb;
      l = lC * lC * lC;
      m = mC * mC * mC;
      s = sC * sC * sC;
      r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
      g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
      b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
    }

    const rc = clamp(r, 0, 1);
    const gc = clamp(g, 0, 1);
    const bc = clamp(b, 0, 1);
    out[offset] = (rc <= 0.0031308 ? 12.92 * rc : 1.055 * Math.pow(rc, 1 / 2.4) - 0.055) * 255;
    out[offset + 1] = (gc <= 0.0031308 ? 12.92 * gc : 1.055 * Math.pow(gc, 1 / 2.4) - 0.055) * 255;
    out[offset + 2] = (bc <= 0.0031308 ? 12.92 * bc : 1.055 * Math.pow(bc, 1 / 2.4) - 0.055) * 255;
  }

  // Build 256-entry Float32 RGBA lookup table interpolated strictly in OKLab for zero-banding float gradients.
  function buildOklabLut(stops) {
    const lut = new Float32Array(LUT_SIZE * 4);
    const lastStop = stops.length - 1;
    let seg = 0;

    for (let i = 0; i < LUT_SIZE; i += 1) {
      const t = i / (LUT_SIZE - 1);
      while (seg < lastStop - 1 && t > stops[seg + 1].offset) {
        seg += 1;
      }
      const a = stops[seg];
      const b = stops[seg + 1];
      const span = Math.max(1e-5, b.offset - a.offset);
      const frac = clamp((t - a.offset) / span, 0, 1);
      const mixed = frac === 0
        ? a.color
        : (frac === 1 ? b.color : mixOklabValues(a.color, b.color, frac));
      const o = i * 4;
      oklabToSrgbFloat(mixed.L, mixed.a, mixed.b, lut, o);
      lut[o + 3] = clamp(lerp(a.alpha, b.alpha, frac), 0, 1);
    }
    return lut;
  }

  function ensureCrestSeparation(crest, behind, minDist, isAllDark, isAllLight) {
    if (oklabDist(crest, behind) >= minDist) return crest;
    let dir;
    if (isAllDark) {
      dir = behind.L < 0.28 ? 1 : -1;
    } else if (isAllLight) {
      dir = behind.L > 0.78 ? -1 : 1;
    } else {
      dir = behind.L < 0.52 ? 1 : -1;
    }
    const maxL = isAllLight ? 0.955 : (isAllDark ? 0.66 : 0.945);
    const minL = isAllDark ? 0.05 : 0.06;

    let best = crest;
    let bestDist = oklabDist(crest, behind);
    for (let step = 1; step <= 10; step += 1) {
      const targetL = clamp(crest.L + dir * step * 0.024, minL, maxL);
      const chromaScale = targetL < crest.L ? 1.03 : 0.96;
      const cand = shiftOklabColor(crest, targetL - crest.L, chromaScale);
      const dist = oklabDist(cand, behind);
      if (dist > bestDist) {
        best = cand;
        bestDist = dist;
      }
      if (dist >= minDist) return cand;
    }
    return best;
  }

  function buildPaletteSwatches(palette) {
    const entries = palette.entries;
    const entryCount = entries.length;
    const dominant = entries[0];

    if (entryCount === 1) {
      let deltas;
      let scales;
      if (dominant.L < 0.30) {
        deltas = [0.0, 0.09, 0.19, 0.29, -0.07];
        scales = [1.0, 1.04, 1.02, 0.95, 0.92];
      } else if (dominant.L > 0.72) {
        deltas = [0.0, -0.09, -0.19, -0.30, 0.04];
        scales = [1.0, 1.05, 1.06, 1.02, 0.94];
      } else {
        deltas = [0.0, 0.12, -0.12, 0.23, -0.22];
        scales = [1.0, 0.98, 1.03, 0.93, 0.97];
      }
      const swatches = [];
      for (let i = 0; i < deltas.length; i += 1) {
        const targetL = clamp(dominant.L + deltas[i], 0.04, 0.955);
        swatches.push(shiftOklabColor(dominant, targetL - dominant.L, scales[i]));
      }
      return { swatches, originalCount: 1 };
    }

    if (entryCount === 2) {
      const secondary = entries[1];
      const deepDom = shiftOklabColor(
        dominant,
        dominant.L > 0.62 ? -0.18 : (dominant.L < 0.26 ? 0.14 : -0.13),
        1.03
      );
      const liftSec = shiftOklabColor(
        secondary,
        secondary.L > 0.72 ? -0.14 : 0.13,
        0.97
      );
      const swatches = [dominant, secondary, deepDom, liftSec];
      if (!areNearComplementary(dominant, secondary)) {
        swatches.push(mixOklabColor(dominant, secondary, 0.45));
      }
      return { swatches, originalCount: 2 };
    }

    let minL = 1;
    for (let i = 0; i < entryCount; i += 1) {
      if (entries[i].L < minL) minL = entries[i].L;
    }
    const needsDarkLift = palette.isAllDark && minL < 0.15;
    const swatches = [];
    for (let i = 0; i < entryCount; i += 1) {
      let item = entries[i];
      if (needsDarkLift) {
        const targetL = 0.15 + (item.L / 0.42) * 0.28;
        item = shiftOklabColor(item, targetL - item.L, 1.03);
      }
      swatches.push(item);
    }
    return { swatches, originalCount: entryCount };
  }

  function buildSlotColorSchedule(swatches, originalCount, seed) {
    const schedRng = createRng(hashSeed(seed, 'gw-slot-colors'));
    const count = swatches.length;
    const schedule = new Int32Array(MAX_MAIN_LAYERS);

    const heroOrder = [];
    heroOrder.push(0);
    if (count > 1) heroOrder.push(1);
    if (count > 2) heroOrder.push(2);
    if (count > 3 && originalCount >= 4) {
      heroOrder.push(3);
    } else {
      heroOrder.push(0);
    }

    for (let i = 0; i < 4; i += 1) {
      schedule[i] = heroOrder[i] % count;
    }

    const remaining = [];
    for (let c = 0; c < originalCount; c += 1) {
      let seen = false;
      for (let i = 0; i < 4; i += 1) {
        if (schedule[i] === c) {
          seen = true;
          break;
        }
      }
      if (!seen) remaining.push(c);
    }

    const weights = new Float32Array(count);
    let totalW = 0;
    const decay = count <= 3 ? 0.65 : 0.75;
    for (let i = 0; i < count; i += 1) {
      weights[i] = Math.pow(decay, i);
      totalW += weights[i];
    }

    let remCursor = 0;
    for (let slot = 4; slot < MAX_MAIN_LAYERS; slot += 1) {
      if (remCursor < remaining.length) {
        schedule[slot] = remaining[remCursor];
        remCursor += 1;
      } else {
        const roll = schedRng() * totalW;
        let acc = 0;
        let pick = 0;
        for (let i = 0; i < count; i += 1) {
          acc += weights[i];
          if (roll <= acc) {
            pick = i;
            break;
          }
        }
        schedule[slot] = pick;
      }
    }

    return schedule;
  }

  function buildColorPlan(palette, activeLayers, flow, seed) {
    const moodRng = createRng(hashSeed(seed, 'gw-mood'));
    const { swatches, originalCount } = buildPaletteSwatches(palette);
    const slotSchedule = buildSlotColorSchedule(swatches, originalCount, seed);
    const dominant = swatches[0];
    const secondary = swatches.length > 1 ? swatches[1] : swatches[0];

    const moodRoll = moodRng();
    let mood;
    if (palette.isAllDark) {
      mood = moodRoll < 0.62 ? 1 : 2;
    } else if (palette.isAllLight) {
      mood = moodRoll < 0.62 ? 0 : 2;
    } else {
      mood = moodRoll < 0.38 ? 0 : (moodRoll < 0.72 ? 1 : 2);
    }

    let skyTop;
    let skyMid;
    let skyHorizon;
    const skyAccent = colorHarmonyScore(dominant, secondary) > -0.35 ? secondary : dominant;

    if (palette.isAllDark) {
      skyTop = shiftOklabColor(palette.globalShadow, -0.02, 0.90);
      skyMid = shiftOklabColor(dominant, mood === 1 ? -0.05 : 0.04, 0.94);
      skyHorizon = shiftOklabColor(skyAccent, mood === 1 ? 0.14 : 0.22, 0.96);
    } else if (palette.isAllLight) {
      const topL = clamp(dominant.L + 0.045, 0.74, 0.955);
      skyTop = shiftOklabColor(dominant, topL - dominant.L, 0.78);
      skyMid = shiftOklabColor(dominant, clamp(dominant.L - 0.02, 0.65, 0.93) - dominant.L, 0.92);
      skyHorizon = shiftOklabColor(skyAccent, clamp(skyAccent.L - 0.08, 0.56, 0.90) - skyAccent.L, 1.02);
    } else if (mood === 0) {
      const topTarget = clamp(Math.max(dominant.L + 0.24, 0.74), 0.70, 0.945);
      skyTop = shiftOklabColor(dominant, topTarget - dominant.L, 0.58);
      skyMid = shiftOklabColor(dominant, clamp(topTarget - 0.10, 0.56, 0.89) - dominant.L, 0.78);
      const horBase = mixOklabColor(dominant, skyAccent, 0.35);
      skyHorizon = shiftOklabColor(horBase, clamp(horBase.L + 0.14, 0.54, 0.91) - horBase.L, 0.88);
    } else if (mood === 1) {
      const topTarget = clamp(Math.min(dominant.L - 0.18, 0.22), 0.055, 0.26);
      skyTop = shiftOklabColor(dominant, topTarget - dominant.L, 0.88);
      skyMid = shiftOklabColor(dominant, clamp(topTarget + 0.08, 0.10, 0.36) - dominant.L, 0.95);
      skyHorizon = shiftOklabColor(skyAccent, clamp(Math.max(skyAccent.L * 0.72, topTarget + 0.17), 0.22, 0.66) - skyAccent.L, 0.96);
    } else {
      skyTop = shiftOklabColor(dominant, dominant.L > 0.55 ? -0.14 : -0.06, 0.92);
      skyMid = dominant;
      const horBase = mixOklabColor(dominant, skyAccent, 0.42);
      skyHorizon = shiftOklabColor(horBase, clamp(horBase.L + 0.16, 0.40, 0.90) - horBase.L, 0.94);
    }

    const skyBloom = shiftOklabColor(
      skyHorizon,
      palette.isAllLight ? 0.035 : (palette.isAllDark ? 0.15 : 0.10),
      0.88
    );

    const layerCount = activeLayers.length;
    const primarySwatchIdx = new Int32Array(layerCount);
    const swatchUsedCount = new Int32Array(swatches.length);

    for (let i = 0; i < layerCount; i += 1) {
      const swIdx = slotSchedule[activeLayers[i].slotId];
      primarySwatchIdx[i] = swIdx;
      swatchUsedCount[swIdx] += 1;
    }

    const guaranteedPassages = new Array(layerCount);
    for (let i = 0; i < layerCount; i += 1) {
      guaranteedPassages[i] = [];
    }

    for (let c = 0; c < originalCount; c += 1) {
      if (swatchUsedCount[c] > 0) continue;
      let bestLayer = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < layerCount; i += 1) {
        const loadPenalty = guaranteedPassages[i].length * 0.85;
        const score = colorHarmonyScore(swatches[primarySwatchIdx[i]], swatches[c]) - loadPenalty;
        if (score > bestScore) {
          bestScore = score;
          bestLayer = i;
        }
      }
      guaranteedPassages[bestLayer].push(c);
    }

    const recipes = new Array(layerCount);
    let prevDeepColor = skyHorizon;

    for (let i = 0; i < layerCount; i += 1) {
      const depthFrac = layerCount > 1 ? i / (layerCount - 1) : 0.5;
      const swIdx = primarySwatchIdx[i];
      const baseRaw = swatches[swIdx];

      let depthShiftL = 0;
      let depthChroma = 1.0;
      if (mood === 0) {
        depthShiftL = lerp(0.08, -0.09, depthFrac);
        depthChroma = lerp(0.86, 1.04, depthFrac);
      } else if (mood === 1) {
        depthShiftL = lerp(-0.04, 0.08, depthFrac);
        depthChroma = lerp(0.92, 1.05, depthFrac);
      } else {
        depthShiftL = lerp(0.05, -0.05, depthFrac);
        depthChroma = lerp(0.90, 1.04, depthFrac);
      }

      if (palette.isAllDark) {
        depthShiftL = lerp(0.04, 0.14, depthFrac);
      } else if (palette.isAllLight) {
        depthShiftL = lerp(-0.02, -0.14, depthFrac);
        depthChroma = lerp(0.96, 1.08, depthFrac);
      }

      const baseTargetL = clamp(baseRaw.L + depthShiftL, 0.06, palette.isAllLight ? 0.93 : 0.92);
      const midColor = shiftOklabColor(baseRaw, baseTargetL - baseRaw.L, depthChroma);

      let partnerIdx = swIdx;
      let bestPartnerScore = -Infinity;
      for (let c = 0; c < swatches.length; c += 1) {
        if (c === swIdx) continue;
        const sc = colorHarmonyScore(baseRaw, swatches[c]);
        if (sc > bestPartnerScore) {
          bestPartnerScore = sc;
          partnerIdx = c;
        }
      }
      const hasHarmonicPartner = partnerIdx !== swIdx && !areNearComplementary(baseRaw, swatches[partnerIdx]);
      const partnerColor = hasHarmonicPartner ? swatches[partnerIdx] : baseRaw;

      const guaranteed = guaranteedPassages[i];
      const crestLift = palette.isAllDark
        ? lerp(0.11, 0.18, depthFrac)
        : (palette.isAllLight ? 0.045 : lerp(0.09, 0.14, depthFrac));
      const deepDrop = palette.isAllLight
        ? -lerp(0.14, 0.22, depthFrac)
        : (palette.isAllDark ? -0.09 : -lerp(0.10, 0.16, depthFrac));

      let crestBase = hasHarmonicPartner
        ? mixOklabColor(midColor, partnerColor, 0.22)
        : midColor;
      if (guaranteed.length >= 3) {
        crestBase = mixOklabColor(midColor, swatches[guaranteed[2]], 0.68);
      }
      const rawCrestL = clamp(crestBase.L + crestLift, 0.08, palette.isAllLight ? 0.955 : 0.945);
      let crestColor = shiftOklabColor(crestBase, rawCrestL - crestBase.L, 0.96);

      const minSep = palette.isAllLight ? 0.11 : (palette.isAllDark ? 0.115 : 0.125);
      crestColor = ensureCrestSeparation(crestColor, prevDeepColor, minSep, palette.isAllDark, palette.isAllLight);

      const deepBase = hasHarmonicPartner
        ? mixOklabColor(midColor, partnerColor, 0.26)
        : midColor;
      const rawDeepL = clamp(deepBase.L + deepDrop, 0.035, palette.isAllLight ? 0.84 : 0.86);
      const deepColor = shiftOklabColor(deepBase, rawDeepL - deepBase.L, palette.isAllLight ? 1.06 : 1.02);

      let alongLightColor;
      let alongShadeColor;
      let alongLightAlpha = lerp(0.24, 0.72, flow);
      let alongShadeAlpha = lerp(0.24, 0.50, flow);

      if (guaranteed.length >= 1) {
        const accentA = swatches[guaranteed[0]];
        alongLightColor = shiftOklabColor(
          accentA,
          palette.isAllLight ? 0.02 : (palette.isAllDark ? 0.10 : 0.04),
          0.98
        );
        alongLightAlpha = Math.max(alongLightAlpha, 0.82);
      } else {
        const lightSrc = hasHarmonicPartner ? mixOklabColor(crestColor, partnerColor, 0.35) : crestColor;
        const boostL = palette.isAllDark ? 0.14 : (palette.isAllLight ? 0.04 : 0.10);
        alongLightColor = shiftOklabColor(
          lightSrc,
          clamp(lightSrc.L + boostL, 0.12, palette.isAllLight ? 0.96 : 0.95) - lightSrc.L,
          0.94
        );
      }

      if (guaranteed.length >= 2) {
        alongShadeColor = swatches[guaranteed[1]];
        alongShadeAlpha = Math.max(alongShadeAlpha, 0.80);
      } else {
        const shadeSrc = hasHarmonicPartner ? mixOklabColor(deepColor, partnerColor, 0.38) : deepColor;
        alongShadeColor = shiftOklabColor(
          shadeSrc,
          clamp(shadeSrc.L - (palette.isAllLight ? 0.09 : 0.07), 0.03, 0.82) - shadeSrc.L,
          1.02
        );
      }

      const rimTargetL = palette.isAllLight
        ? clamp(crestColor.L + 0.065, 0.84, 0.965)
        : (palette.isAllDark
          ? clamp(Math.max(crestColor.L + 0.24, 0.44), 0.40, 0.84)
          : clamp(Math.max(crestColor.L + 0.17, 0.62), 0.56, 0.945));
      const rimColor = shiftOklabColor(crestColor, rimTargetL - crestColor.L, palette.isAllLight ? 0.72 : 0.80);

      const shadowAnchor = mixOklabColor(palette.globalShadow, prevDeepColor, 0.38);
      const shadowTargetL = palette.isAllLight
        ? clamp(prevDeepColor.L - 0.28, 0.22, 0.60)
        : (palette.isAllDark
          ? clamp(Math.min(prevDeepColor.L - 0.14, 0.05), 0.02, 0.08)
          : clamp(Math.min(shadowAnchor.L - 0.10, prevDeepColor.L - 0.20), 0.025, 0.26));
      const shadowColor = shiftOklabColor(shadowAnchor, shadowTargetL - shadowAnchor.L, 0.92);

      const shadowStrength = palette.isAllLight
        ? lerp(0.24, 0.38, depthFrac)
        : (palette.isAllDark ? lerp(0.32, 0.52, depthFrac) : lerp(0.26, 0.44, depthFrac));

      const acrossLut = buildOklabLut([
        { offset: 0, color: crestColor, alpha: 1 },
        { offset: 0.44, color: midColor, alpha: 1 },
        { offset: 1, color: deepColor, alpha: 1 }
      ]);

      const alongLut = buildOklabLut([
        { offset: 0, color: alongLightColor, alpha: alongLightAlpha },
        { offset: 0.52, color: midColor, alpha: 0 },
        { offset: 1, color: alongShadeColor, alpha: alongShadeAlpha }
      ]);

      const crestLut = buildOklabLut([
        { offset: 0, color: alongLightColor, alpha: 1 },
        { offset: 0.56, color: crestColor, alpha: 0.80 },
        { offset: 1, color: crestColor, alpha: 0.45 }
      ]);

      const rimRgb = new Float32Array(3);
      const shadowRgb = new Float32Array(3);
      oklabToSrgbFloat(rimColor.L, rimColor.a, rimColor.b, rimRgb, 0);
      oklabToSrgbFloat(shadowColor.L, shadowColor.a, shadowColor.b, shadowRgb, 0);

      recipes[i] = {
        crestColor,
        midColor,
        alongLightColor,
        rimRgb,
        shadowRgb,
        acrossLut,
        alongLut,
        crestLut,
        shadowStrength,
        depthFrac
      };

      prevDeepColor = mixOklabColor(midColor, deepColor, 0.45);
    }

    const backdropLut = buildOklabLut([
      { offset: 0, color: skyTop, alpha: 1 },
      { offset: 0.54, color: skyMid, alpha: 1 },
      { offset: 1, color: skyHorizon, alpha: 1 }
    ]);
    const skyBloomRgb = new Float32Array(3);
    oklabToSrgbFloat(skyBloom.L, skyBloom.a, skyBloom.b, skyBloomRgb, 0);

    return {
      backdropLut,
      skyBloomRgb,
      recipes
    };
  }

  function createMacroComposition(virtualW, virtualH, distortion, flow, seed) {
    const rng = createRng(hashSeed(seed, 'gw-comp'));
    const archetype = Math.floor(rng() * 5);

    const angleBucket = rng();
    const angleSign = rng() < 0.5 ? -1 : 1;
    let baseAngle;
    if (angleBucket < 0.56) {
      baseAngle = angleSign * (0.16 + rng() * 0.42);
    } else if (angleBucket < 0.86) {
      baseAngle = angleSign * (0.58 + rng() * 0.44);
    } else {
      baseAngle = (rng() - 0.5) * 0.28;
    }
    if (rng() < 0.35) {
      baseAngle += Math.PI;
    }

    const cosA = Math.cos(baseAngle);
    const sinA = Math.sin(baseAngle);
    const halfW = virtualW * 0.5;
    const halfH = virtualH * 0.5;
    const refDim = Math.sqrt(virtualW * virtualH);
    const invRef = 1 / refDim;

    const spanS = 0.5 * (Math.abs(virtualW * cosA) + Math.abs(virtualH * sinA));
    const spanT = 0.5 * (Math.abs(virtualW * sinA) + Math.abs(virtualH * cosA));

    const archSign = rng() < 0.5 ? -1 : 1;
    const overturnDir = rng() < 0.5 ? -1 : 1;
    const lightSide = rng() < 0.5 ? -1 : 1;
    const lightSkew = 0.32 + rng() * 0.40;

    // Sky-side unit vector (-t) in canvas coordinates is (sinA, -cosA).
    const skyAngle = Math.atan2(-cosA, sinA);
    const lightAngle = skyAngle + lightSide * lightSkew;
    const lightX = Math.cos(lightAngle);
    const lightY = Math.sin(lightAngle);

    const rawShX = sinA * 0.92 - lightSide * cosA * 0.38;
    const rawShY = -cosA * 0.92 - lightSide * sinA * 0.38;
    const shLen = Math.hypot(rawShX, rawShY) || 1;
    const shadowDirX = rawShX / shLen;
    const shadowDirY = rawShY / shLen;

    const macroSPhase1 = rng() * Math.PI * 2;
    const macroSPhase2 = rng() * Math.PI * 2;
    const macroBendPhase1 = rng() * Math.PI * 2;
    const macroBendPhase2 = rng() * Math.PI * 2;
    const macroSCurlPhase = rng() * Math.PI * 2;

    const baseSFreq1 = 1.65 + rng() * 0.75;
    const baseSFreq2 = 2.95 + rng() * 0.95;
    const baseBendFreq1 = 1.35 + rng() * 0.65;
    const baseBendFreq2 = 2.55 + rng() * 0.85;
    const baseSCurlFreq = 2.15 + rng() * 0.85;

    const spacingMode = rng() < 0.48 ? 0 : (rng() < 0.78 ? 1 : 2);
    const skyOpenFrac = archetype === 4
      ? (0.31 + rng() * 0.07)
      : (0.23 + rng() * 0.10);
    const fgEndFrac = 0.58 + rng() * 0.12;
    const tiltFanSign = rng() < 0.5 ? -1 : 1;
    const bloomOffsetS = lightSide * (0.22 + rng() * 0.26) * spanS;

    // Preserve 0..0.5 behavior while ramping dramatically above 0.5 into large sweeping S-curves and overhangs.
    const dCurve = Math.pow(distortion, 1.08);
    const hiDist = smoothstep(0.42, 1.0, distortion);
    const hiMacro = hiDist > 0 ? hiDist * Math.sqrt(hiDist) : 0;
    const flowFreqScale = lerp(1.16, 0.84, flow);

    let archWeight = 0.85;
    let sWeight = 0.85;
    let bendWeight = 0.85;
    let tiltBoost = 1.0;

    if (archetype === 0) {
      archWeight = 0.55;
      sWeight = 0.95;
      bendWeight = 0.95;
    } else if (archetype === 1) {
      archWeight = 1.48;
      sWeight = 0.62;
      bendWeight = 0.55;
    } else if (archetype === 2) {
      archWeight = 0.72;
      sWeight = 0.75;
      bendWeight = 0.82;
      tiltBoost = 1.55;
    } else if (archetype === 3) {
      archWeight = 0.52;
      sWeight = 1.42;
      bendWeight = 1.25;
    } else {
      archWeight = 1.22;
      sWeight = 0.78;
      bendWeight = 0.78;
    }

    let macroS1 = refDim * (lerp(0.015, 0.21, dCurve) * sWeight + 0.22 * hiMacro * (0.72 + 0.34 * sWeight));
    let macroS2 = refDim * (lerp(0.0, 0.055, Math.pow(distortion, 1.4)) * sWeight);
    let macroArch = refDim * lerp(0.032, 0.165, Math.pow(distortion, 0.92)) * archWeight * archSign;
    let macroArchHi = refDim * 0.10 * hiMacro * archWeight * archSign;
    let macroBend1 = refDim * (lerp(0.014, 0.165, dCurve) * bendWeight + 0.15 * hiMacro * (0.72 + 0.34 * bendWeight));
    let macroBend2 = refDim * (lerp(0.0, 0.048, Math.pow(distortion, 1.35)) * bendWeight);
    let macroSCurl = refDim * (lerp(0.0, 0.085, Math.pow(distortion, 1.45)) * sWeight + 0.14 * hiMacro * (0.72 + 0.36 * sWeight));

    const hiFreqBoost = lerp(1.0, 0.90, hiMacro);
    const macroSFreq1 = baseSFreq1 * flowFreqScale * hiFreqBoost;
    const macroSFreq2 = baseSFreq2 * flowFreqScale;
    const macroBendFreq1 = baseBendFreq1 * flowFreqScale * lerp(1.0, 0.92, hiMacro);
    const macroBendFreq2 = baseBendFreq2 * flowFreqScale;
    const macroSCurlFreq = baseSCurlFreq * flowFreqScale * hiFreqBoost;

    // Bound per-stage Jacobian shear at high distortion so broad S-curves stay bold without compounding into cusps.
    if (hiDist > 0) {
      const alphaLimit = lerp(0.55, 0.80, hiMacro);
      const rawMaxAlpha = (Math.abs(macroS1) * macroSFreq1 + Math.abs(macroS2) * macroSFreq2) * invRef;
      if (rawMaxAlpha > alphaLimit) {
        const sScale = alphaLimit / rawMaxAlpha;
        macroS1 *= sScale;
        macroS2 *= sScale;
      }

      const betaLimit = lerp(0.55, 0.74, hiMacro);
      const rawMaxBeta = (
        Math.abs(macroArch) * 1.351
        + Math.abs(macroArchHi) * 1.486
        + Math.abs(macroBend1) * macroBendFreq1
        + Math.abs(macroBend2) * macroBendFreq2
      ) * invRef;
      if (rawMaxBeta > betaLimit) {
        const bScale = betaLimit / rawMaxBeta;
        macroArch *= bScale;
        macroArchHi *= bScale;
        macroBend1 *= bScale;
        macroBend2 *= bScale;
      }

      const gammaLimit = lerp(0.38, 0.64, hiMacro);
      const rawMaxGamma = Math.abs(macroSCurl) * macroSCurlFreq * invRef;
      if (rawMaxGamma > gammaLimit) {
        macroSCurl *= gammaLimit / rawMaxGamma;
      }
    }

    const maxMacroShiftS = Math.abs(macroS1) + Math.abs(macroS2) + Math.abs(macroSCurl);
    const maxMacroShiftT = (Math.abs(macroArch) + Math.abs(macroArchHi)) * 1.45
      + Math.abs(macroBend1) + Math.abs(macroBend2);
    const sExtent = spanS + refDim * 0.85 + maxMacroShiftS * 1.15;

    // Composition of three bounded 1D shears (det J = 1 everywhere) creates bold S-curves with zero self-crossings.
    function applyMacroWarp(s, t, out) {
      const tn = t * invRef;
      const sA = s
        + macroS1 * Math.sin(tn * macroSFreq1 + macroSPhase1)
        + macroS2 * Math.sin(tn * macroSFreq2 + macroSPhase2);

      const sn = sA * invRef;
      const snSq = sn * sn;
      const archVal = (1 - Math.exp(-0.62 * snSq)) * 2 - 0.65;
      const hiArchVal = macroArchHi !== 0 ? ((1 - Math.exp(-0.75 * snSq)) * 2 - 0.34) : 0;
      const tB = t
        + macroArch * archVal
        + macroArchHi * hiArchVal
        + macroBend1 * Math.sin(sn * macroBendFreq1 + macroBendPhase1)
        + macroBend2 * Math.sin(sn * macroBendFreq2 + macroBendPhase2);

      const tbn = tB * invRef;
      const sC = sA + macroSCurl * Math.sin(tbn * macroSCurlFreq + macroSCurlPhase);
      out[0] = sC;
      out[1] = tB;
    }

    function warpToCanvas(s, t, out) {
      applyMacroWarp(s, t, out);
      const ws = out[0];
      const wt = out[1];
      out[0] = halfW + ws * cosA - wt * sinA;
      out[1] = halfH + ws * sinA + wt * cosA;
    }

    return {
      baseAngle,
      cosA,
      sinA,
      halfW,
      halfH,
      refDim,
      invRef,
      spanS,
      spanT,
      sExtent,
      maxMacroShiftS,
      maxMacroShiftT,
      hiDist,
      overturnDir,
      lightSide,
      lightX,
      lightY,
      shadowDirX,
      shadowDirY,
      spacingMode,
      skyOpenFrac,
      fgEndFrac,
      tiltFanSign,
      tiltBoost,
      bloomOffsetS,
      warpToCanvas
    };
  }

  // Pre-generate all 18 layer slots and 6 secondary fold slots once per seed so sliders never reshuffle.
  function createLayerSpecs(seed) {
    const layerRng = createRng(hashSeed(seed, 'gw-layers'));
    const depthOffset = layerRng();
    const sharedPhase1 = layerRng() * Math.PI * 2;
    const sharedPhase2 = layerRng() * Math.PI * 2;

    const heroDepths = [0.07, 0.34, 0.62, 0.89];
    const mainSpecs = new Array(MAX_MAIN_LAYERS);

    for (let slot = 0; slot < MAX_MAIN_LAYERS; slot += 1) {
      let depthU;
      if (slot < 4) {
        depthU = clamp(heroDepths[slot] + (layerRng() - 0.5) * 0.08, 0.02, 0.96);
      } else {
        const raw = (depthOffset + (slot - 3) * GOLDEN_CONJ) % 1;
        depthU = 0.03 + raw * 0.93;
      }

      const isHero = slot < 4;
      const swellCount = 5;
      const swells = new Array(swellCount);
      for (let m = 0; m < swellCount; m += 1) {
        const band = ((m + 0.5) / swellCount) * 2.15 - 1.075;
        swells[m] = {
          pos: band + (layerRng() - 0.5) * 0.28,
          width: 0.135 + layerRng() * 0.115,
          amp: 0.45 + layerRng() * 0.78
        };
      }

      mainSpecs[slot] = {
        slotId: slot,
        depthU,
        ampFactor: isHero ? (0.94 + layerRng() * 0.32) : (0.64 + layerRng() * 0.44),
        overturnFactor: 0.72 + layerRng() * 0.56,
        tiltJitter: (layerRng() - 0.5) * 0.16,
        phase1Off: (layerRng() - 0.5) * Math.PI * 2,
        phase2Off: (layerRng() - 0.5) * Math.PI * 2,
        sharedPhase1,
        sharedPhase2,
        phase3: layerRng() * Math.PI * 2,
        freq1: 1.85 + layerRng() * 0.75,
        freq2: 3.15 + layerRng() * 1.15,
        freq3: 4.55 + layerRng() * 1.45,
        noiseOx: (layerRng() - 0.5) * 40,
        noiseOy: (layerRng() - 0.5) * 40,
        litCenterFrac: (layerRng() - 0.5) * 0.58,
        litIntensityBoost: 0.82 + layerRng() * 0.34,
        swells
      };
    }

    const foldRng = createRng(hashSeed(seed, 'gw-folds'));
    const foldSpecs = new Array(MAX_FOLDS);
    for (let f = 0; f < MAX_FOLDS; f += 1) {
      foldSpecs[f] = {
        targetDepthU: 0.16 + ((f + 0.35 + (foldRng() - 0.5) * 0.22) / MAX_FOLDS) * 0.74,
        centerFrac: (foldRng() - 0.5) * 0.92,
        halfSpanBase: 0.28 + foldRng() * 0.20,
        offsetFrac: 0.28 + foldRng() * 0.34,
        heightScale: 0.34 + foldRng() * 0.28,
        tiltDelta: (foldRng() - 0.5) * 0.08,
        toneSign: foldRng() < 0.55 ? 1 : -1,
        phase: foldRng() * Math.PI * 2,
        freq: 2.6 + foldRng() * 1.4
      };
    }

    return { mainSpecs, foldSpecs };
  }

  function mapDepthProgress(depthU, spacingMode) {
    if (spacingMode === 0) {
      return Math.pow(depthU, 1.28);
    }
    if (spacingMode === 1) {
      const centered = depthU - 0.5;
      return clamp(0.5 + Math.sign(centered) * Math.pow(Math.abs(centered) * 2, 0.80) * 0.5, 0, 1);
    }
    return clamp(depthU + 0.065 * Math.sin(depthU * Math.PI * 2), 0, 1);
  }

  // Relax vertices where the midpoint quadratic B-spline minimum radius of curvature falls below targetR.
  // Uses chord-length weighted Laplacian convex combinations (variation-diminishing, zero overshoot).
  function relaxCrestCurvature(cx, cy, targetR) {
    const n = cx.length;
    if (n < 3 || targetR <= 0) return;

    const tmpX = new Float32Array(n);
    const tmpY = new Float32Array(n);
    tmpX[0] = cx[0];
    tmpY[0] = cy[0];
    tmpX[n - 1] = cx[n - 1];
    tmpY[n - 1] = cy[n - 1];

    const maxPasses = 64;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      let adjusted = false;

      for (let i = 1; i < n - 1; i += 1) {
        const px = cx[i];
        const py = cy[i];
        const ax = cx[i - 1];
        const ay = cy[i - 1];
        const bx = cx[i + 1];
        const by = cy[i + 1];

        const e0x = px - ax;
        const e0y = py - ay;
        const e1x = bx - px;
        const e1y = by - py;
        const l0Sq = e0x * e0x + e0y * e0y;
        const l1Sq = e1x * e1x + e1y * e1y;

        let weight = 0;
        if (l0Sq > 1e-6 && l1Sq > 1e-6) {
          const dx = e1x - e0x;
          const dy = e1y - e0y;
          const dSq = dx * dx + dy * dy;
          let tStar = 0;
          if (dSq > 1e-6) {
            tStar = -(e0x * dx + e0y * dy) / dSq;
            if (tStar < 0) tStar = 0;
            else if (tStar > 1) tStar = 1;
          }
          const vx = e0x + tStar * dx;
          const vy = e0y + tStar * dy;
          const vSq = vx * vx + vy * vy;
          const num = vSq * Math.sqrt(vSq);
          const den = Math.abs(e0x * e1y - e0y * e1x);
          const dot = e0x * e1x + e0y * e1y;
          const lProd = Math.sqrt(l0Sq * l1Sq);

          if (dot < -0.5 * lProd || (den > 1e-6 && num < targetR * den)) {
            const ratio = (den > 1e-6 && dot >= -0.5 * lProd) ? (num / (targetR * den)) : 0;
            weight = clamp((1 - ratio) * 0.65, 0.08, 0.45);
          }
        }

        if (weight > 0) {
          const l0 = Math.sqrt(l0Sq);
          const l1 = Math.sqrt(l1Sq);
          const invSum = 1 / (l0 + l1);
          const mx = (ax * l1 + bx * l0) * invSum;
          const my = (ay * l1 + by * l0) * invSum;
          tmpX[i] = px + (mx - px) * weight;
          tmpY[i] = py + (my - py) * weight;
          adjusted = true;
        } else {
          tmpX[i] = px;
          tmpY[i] = py;
        }
      }

      if (!adjusted) break;
      cx.set(tmpX);
      cy.set(tmpY);
    }
  }

  // Arc-length subdivision of the midpoint quadratic B-spline keeps visible segments <= 5.5 virtual units even on tight S-overhangs.
  function subdivideSmoothCurve(cx, cy, uVals, auxVals, virtualW, virtualH, subdivPad) {
    const n = cx.length;
    const outX = [];
    const outY = [];
    const outU = [];
    const outAux = [];

    outX.push(cx[0]);
    outY.push(cy[0]);
    outU.push(uVals[0]);
    outAux.push(auxVals[0]);

    for (let i = 1; i < n - 1; i += 1) {
      const ax = (cx[i - 1] + cx[i]) * 0.5;
      const ay = (cy[i - 1] + cy[i]) * 0.5;
      const bx = cx[i];
      const by = cy[i];
      const mx = (cx[i] + cx[i + 1]) * 0.5;
      const my = (cy[i] + cy[i + 1]) * 0.5;

      const au = (uVals[i - 1] + uVals[i]) * 0.5;
      const mu = (uVals[i] + uVals[i + 1]) * 0.5;
      const aAux = (auxVals[i - 1] + auxVals[i]) * 0.5;
      const mAux = (auxVals[i] + auxVals[i + 1]) * 0.5;

      const minX = Math.min(ax, bx, mx);
      const maxX = Math.max(ax, bx, mx);
      const minY = Math.min(ay, by, my);
      const maxY = Math.max(ay, by, my);
      const nearFrame = maxX >= -subdivPad && minX <= virtualW + subdivPad
        && maxY >= -subdivPad && minY <= virtualH + subdivPad;

      let steps = 1;
      if (nearFrame) {
        const approxLen = Math.hypot(bx - ax, by - ay) + Math.hypot(mx - bx, my - by);
        steps = clamp(Math.ceil(approxLen / 5.0), 1, 18);
      }

      if (i === 1) {
        outX.push(ax);
        outY.push(ay);
        outU.push(au);
        outAux.push(aAux);
      }

      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        const omt = 1 - t;
        const qx = omt * omt * ax + 2 * omt * t * bx + t * t * mx;
        const qy = omt * omt * ay + 2 * omt * t * by + t * t * my;
        outX.push(qx);
        outY.push(qy);
        outU.push(au + (mu - au) * t);
        outAux.push(aAux + (mAux - aAux) * t);
      }
    }

    outX.push(cx[n - 1]);
    outY.push(cy[n - 1]);
    outU.push(uVals[n - 1]);
    outAux.push(auxVals[n - 1]);

    return {
      px: Float32Array.from(outX),
      py: Float32Array.from(outY),
      pu: Float32Array.from(outU),
      pAux: Float32Array.from(outAux)
    };
  }

  // Precompute per-segment geometry and Bærentzen–Aanæs angle-weighted vertex pseudonormals for exact SDF signs.
  function buildSegmentData(px, py) {
    const vertCount = px.length;
    const segCount = vertCount - 1;
    const segAx = new Float32Array(segCount);
    const segAy = new Float32Array(segCount);
    const segDx = new Float32Array(segCount);
    const segDy = new Float32Array(segCount);
    const segInvLenSq = new Float32Array(segCount);
    const segNx = new Float32Array(segCount);
    const segNy = new Float32Array(segCount);

    for (let s = 0; s < segCount; s += 1) {
      const ax = px[s];
      const ay = py[s];
      const dx = px[s + 1] - ax;
      const dy = py[s + 1] - ay;
      const lenSq = dx * dx + dy * dy;
      const len = Math.sqrt(lenSq) || 1;
      segAx[s] = ax;
      segAy[s] = ay;
      segDx[s] = dx;
      segDy[s] = dy;
      segInvLenSq[s] = lenSq > 1e-8 ? 1 / lenSq : 0;
      segNx[s] = dy / len;
      segNy[s] = -dx / len;
    }

    const vertNx = new Float32Array(vertCount);
    const vertNy = new Float32Array(vertCount);
    vertNx[0] = segNx[0];
    vertNy[0] = segNy[0];
    vertNx[vertCount - 1] = segNx[segCount - 1];
    vertNy[vertCount - 1] = segNy[segCount - 1];
    for (let v = 1; v < vertCount - 1; v += 1) {
      const nx = segNx[v - 1] + segNx[v];
      const ny = segNy[v - 1] + segNy[v];
      const nLen = Math.hypot(nx, ny);
      if (nLen > 1e-5) {
        vertNx[v] = nx / nLen;
        vertNy[v] = ny / nLen;
      } else {
        vertNx[v] = segNx[v];
        vertNy[v] = segNy[v];
      }
    }

    return {
      vertCount,
      segCount,
      segAx,
      segAy,
      segDx,
      segDy,
      segInvLenSq,
      segNx,
      segNy,
      vertNx,
      vertNy
    };
  }

  function buildWaveGeometry(comp, specs, virtualW, virtualH, complexity, distortion, flow, seed) {
    const noiseWave = createSimplex2D(createRng(hashSeed(seed, 'gw-noise-wave')));
    const noiseSec = createSimplex2D(createRng(hashSeed(seed, 'gw-noise-sec')));

    const exactMain = lerp(4, MAX_MAIN_LAYERS, Math.pow(complexity, 0.94));
    const fullMain = Math.floor(exactMain);
    const fracMain = exactMain - fullMain;
    const mainCount = clamp(fracMain > 0.015 ? fullMain + 1 : fullMain, 4, MAX_MAIN_LAYERS);

    const tStart = -comp.spanT * (1 - comp.skyOpenFrac * 2);
    const tEnd = comp.spanT * comp.fgEndFrac;
    const tRange = Math.max(240, tEnd - tStart);

    const active = [];
    for (let slot = 0; slot < mainCount; slot += 1) {
      const spec = specs.mainSpecs[slot];
      const emergence = (slot === mainCount - 1 && fracMain > 0.015 && mainCount > 4)
        ? smoothstep(0, 1, fracMain)
        : 1;
      const mappedDepth = mapDepthProgress(spec.depthU, comp.spacingMode);
      const targetT = tStart + mappedDepth * tRange;
      active.push({
        spec,
        slotId: spec.slotId,
        depthU: spec.depthU,
        targetT,
        tBase: targetT,
        emergence
      });
    }
    active.sort((a, b) => a.targetT - b.targetT);

    for (let i = 0; i < active.length; i += 1) {
      if (active[i].emergence < 0.999) {
        const startFrom = i < active.length - 1
          ? active[i + 1].targetT + 26
          : comp.spanT + 140;
        active[i].tBase = lerp(startFrom, active[i].targetT, active[i].emergence);
      }
    }

    const hiDist = comp.hiDist;
    const avgGap = tRange / Math.max(1, active.length - 1);
    const distAmpScale = lerp(0.24, 1.18, Math.pow(distortion, 0.94)) + 0.14 * hiDist;
    const compAmpScale = lerp(1.06, 0.56, Math.pow(complexity, 0.78));
    const baseAmp = comp.refDim * 0.098 * distAmpScale * compAmpScale;

    const flowWidthScale = hiDist > 0
      ? lerp(0.56, 2.05, flow) * (1 + 0.48 * hiDist * (1 - flow))
      : lerp(0.56, 2.05, flow);
    const localWeight = lerp(1.0, 0.24, flow);
    const contWeight = lerp(0.14, 1.0, smoothstep(0.02, 0.94, flow));
    const flowFreqScale = lerp(1.52, 0.62, flow);
    const phaseCoherence = lerp(0.16, 0.78, flow);
    const noiseDepthScale = lerp(1.45, 0.34, flow);
    const secWaveGain = lerp(0.0, 0.24, Math.pow(complexity, 1.1));
    const rawOverturnGain = lerp(0.0, 1.88, Math.pow(distortion, 1.32)) + 0.35 * hiDist;
    const maxOverturnProd = hiDist > 0 ? lerp(2.10, 0.92, smoothstep(0.0, 0.55, hiDist)) : 2.10;
    const tiltDistScale = hiDist > 0
      ? lerp(0.62, 1.32, distortion) * comp.tiltBoost * (1 + 0.12 * hiDist)
      : lerp(0.62, 1.32, distortion) * comp.tiltBoost;
    const maxTilt = hiDist > 0 ? lerp(0.22, 0.20, hiDist) : 0.22;
    const targetCrestRadius = hiDist > 0 ? comp.refDim * 0.064 * smoothstep(0.0, 0.35, hiDist) : 0;

    const stepU = (comp.sExtent * 2) / (CURVE_SAMPLES - 1);
    const uCoords = new Float32Array(CURVE_SAMPLES);
    for (let j = 0; j < CURVE_SAMPLES; j += 1) {
      uCoords[j] = -comp.sExtent + j * stepU;
    }

    const taperStartUn = (comp.spanS + comp.maxMacroShiftS * 0.95) * comp.invRef + 0.16;
    const layerHeights = new Array(active.length);
    const layerTilts = new Float32Array(active.length);
    const preWarpT = new Array(active.length);

    for (let i = 0; i < active.length; i += 1) {
      const item = active[i];
      const spec = item.spec;
      const depthFrac = active.length > 1 ? i / (active.length - 1) : 0.5;
      const hArr = new Float32Array(CURVE_SAMPLES);
      const tArr = new Float32Array(CURVE_SAMPLES);

      const fanTilt = comp.tiltFanSign * lerp(-0.115, 0.115, depthFrac) * tiltDistScale;
      const tilt = clamp(fanTilt + spec.tiltJitter * 0.85 * tiltDistScale, -maxTilt, maxTilt);
      layerTilts[i] = tilt;

      const phase1 = spec.sharedPhase1 + spec.phase1Off * (1 - phaseCoherence);
      const phase2 = spec.sharedPhase2 + spec.phase2Off * (1 - phaseCoherence);
      const amp = baseAmp * spec.ampFactor * lerp(0.86, 1.14, depthFrac);

      let meanH = 0;
      let coreSamples = 0;
      for (let j = 0; j < CURVE_SAMPLES; j += 1) {
        const u = uCoords[j];
        const un = u * comp.invRef;

        let localH = 0;
        for (let m = 0; m < spec.swells.length; m += 1) {
          const sw = spec.swells[m];
          const d = (un - sw.pos) / (sw.width * flowWidthScale);
          if (d > -3.2 && d < 3.2) {
            localH += sw.amp * Math.exp(-d * d);
          }
        }

        const contH = 0.56 * Math.sin(un * spec.freq1 * flowFreqScale + phase1)
          + 0.25 * Math.sin(un * spec.freq2 * flowFreqScale + phase2)
          + 0.34 * noiseWave(un * 0.86 * flowFreqScale + spec.noiseOx, spec.depthU * noiseDepthScale * 2.2 + spec.noiseOy);

        let secH = 0;
        if (secWaveGain > 0.002) {
          secH = secWaveGain * (
            0.62 * Math.sin(un * spec.freq3 + spec.phase3)
            + 0.38 * noiseSec(un * 1.65 + spec.noiseOx * 0.5, spec.depthU * 2.8 + spec.noiseOy * 0.5)
          );
        }

        const raw = (localWeight * localH + contWeight * contH) / Math.max(0.65, localWeight + contWeight * 0.85) + secH;
        hArr[j] = raw;
        if (Math.abs(u) <= comp.spanS) {
          meanH += raw;
          coreSamples += 1;
        }
      }

      if (coreSamples > 0) meanH /= coreSamples;

      for (let j = 0; j < CURVE_SAMPLES; j += 1) {
        const u = uCoords[j];
        const absUn = Math.abs(u * comp.invRef);
        const excess = Math.max(0, absUn - taperStartUn);
        const outerTaper = 1 / (1 + excess * excess * 4.5);
        const hVal = (hArr[j] - meanH) * amp * outerTaper;
        hArr[j] = hVal;
        tArr[j] = item.tBase + u * Math.sin(tilt) - hVal * Math.cos(tilt);
      }

      layerHeights[i] = hArr;
      preWarpT[i] = tArr;
    }

    // Gentle continuous visibility guarantee so no fully active layer is completely buried by front layers.
    const minClearance = clamp(avgGap * 0.52, 16, 48);
    const visScanSpan = comp.spanS * 0.82 + comp.maxMacroShiftS * 0.35;
    for (let i = active.length - 2; i >= 0; i -= 1) {
      const em = active[i].emergence;
      if (em < 0.05) continue;
      const myT = preWarpT[i];
      const myH = layerHeights[i];

      let bestClearance = -Infinity;
      let bestU = 0;
      for (let j = 0; j < CURVE_SAMPLES; j += 1) {
        const u = uCoords[j];
        if (Math.abs(u) > visScanSpan) continue;
        let frontMinT = Infinity;
        for (let k = i + 1; k < active.length; k += 1) {
          if (active[k].emergence < 0.5) continue;
          if (preWarpT[k][j] < frontMinT) frontMinT = preWarpT[k][j];
        }
        const clearance = frontMinT - myT[j];
        if (clearance > bestClearance) {
          bestClearance = clearance;
          bestU = u;
        }
      }

      const targetClear = minClearance * em;
      if (bestClearance < targetClear) {
        const lift = targetClear - bestClearance;
        const lobeSigma = comp.spanS * 0.56;
        const invTwoSigSq = 1 / (2 * lobeSigma * lobeSigma);
        const cosT = Math.cos(layerTilts[i]);
        for (let j = 0; j < CURVE_SAMPLES; j += 1) {
          const du = uCoords[j] - bestU;
          const addH = lift * Math.exp(-du * du * invTwoSigSq);
          myH[j] += addH;
          myT[j] -= addH * cosT;
        }
      }
    }

    const tmp = [0, 0];
    const warpPad = 140;
    const layers = new Array(active.length);

    for (let i = 0; i < active.length; i += 1) {
      const item = active[i];
      const spec = item.spec;
      const hArr = layerHeights[i];
      const tilt = layerTilts[i];
      const cosTilt = Math.cos(tilt);
      const sinTilt = Math.sin(tilt);

      let maxSlope = 0.01;
      for (let j = 1; j < CURVE_SAMPLES; j += 1) {
        const slope = Math.abs((hArr[j] - hArr[j - 1]) / stepU);
        if (slope > maxSlope) maxSlope = slope;
      }
      const effOverturn = Math.min(rawOverturnGain * spec.overturnFactor, maxOverturnProd / Math.max(0.38, maxSlope));

      const s2Arr = new Float32Array(CURVE_SAMPLES);
      const t2Arr = new Float32Array(CURVE_SAMPLES);
      const cx = new Float32Array(CURVE_SAMPLES);
      const cy = new Float32Array(CURVE_SAMPLES);
      const elev = new Float32Array(CURVE_SAMPLES);

      let minS2 = Infinity;
      let maxS2 = -Infinity;
      let maxT2 = -Infinity;
      let minH = Infinity;
      let maxH = -Infinity;

      for (let j = 0; j < CURVE_SAMPLES; j += 1) {
        const u = uCoords[j];
        const hVal = hArr[j];
        if (hVal < minH) minH = hVal;
        if (hVal > maxH) maxH = hVal;

        const tFlat = -hVal;
        const s1 = u + comp.overturnDir * effOverturn * hVal;
        const s2 = s1 * cosTilt - tFlat * sinTilt;
        const t2 = s1 * sinTilt + tFlat * cosTilt + item.tBase;

        s2Arr[j] = s2;
        t2Arr[j] = t2;
        if (s2 < minS2) minS2 = s2;
        if (s2 > maxS2) maxS2 = s2;
        if (t2 > maxT2) maxT2 = t2;

        comp.warpToCanvas(s2, t2, tmp);
        cx[j] = tmp[0];
        cy[j] = tmp[1];
      }

      const hSpan = Math.max(1e-3, maxH - minH);
      for (let j = 0; j < CURVE_SAMPLES; j += 1) {
        elev[j] = (hArr[j] - minH) / hSpan;
      }

      if (targetCrestRadius > 0) {
        relaxCrestCurvature(cx, cy, targetCrestRadius);
      }

      const sub = subdivideSmoothCurve(cx, cy, uCoords, elev, virtualW, virtualH, 240);
      const segData = buildSegmentData(sub.px, sub.py);

      // Compute smooth sunlit crest rim intensity along the subdivided spline vertices.
      const vertCount = segData.vertCount;
      const rawRim = new Float32Array(vertCount);
      const vertRim = new Float32Array(vertCount);
      const litCenter = (comp.lightSide * 0.24 + spec.litCenterFrac * 0.55) * comp.spanS;
      const litHalfSpan = lerp(0.28, 1.12, Math.pow(flow, 0.82)) * comp.spanS;
      const dotLow = lerp(0.38, 0.05, flow);
      const dotHigh = lerp(0.92, 0.68, flow);
      const peakMin = lerp(0.38, 0.02, flow);
      const streamPow = lerp(1.35, 0.72, flow);
      const peakBlend = lerp(0.20, 0.78, flow);

      let visStart = vertCount;
      let visEnd = -1;
      for (let k = 0; k < vertCount; k += 1) {
        const px = sub.px[k];
        const py = sub.py[k];
        if (px >= -warpPad && px <= virtualW + warpPad && py >= -warpPad && py <= virtualH + warpPad) {
          if (k < visStart) visStart = k;
          if (k > visEnd) visEnd = k;
        }
        const dot = segData.vertNx[k] * comp.lightX + segData.vertNy[k] * comp.lightY;
        const sunCatch = smoothstep(dotLow, dotHigh, dot);
        const uDist = Math.abs(sub.pu[k] - litCenter) / litHalfSpan;
        const streamEnv = uDist >= 1 ? 0 : Math.pow(0.5 + 0.5 * Math.cos(uDist * Math.PI), streamPow);
        const peakMod = lerp(smoothstep(peakMin, 0.92, sub.pAux[k]), 1.0, peakBlend);
        rawRim[k] = clamp(sunCatch * streamEnv * peakMod, 0, 1);
      }

      // Three-pass binomial smooth guarantees silky fade-in and fade-out of the thin crest light edge.
      let srcRim = rawRim;
      let dstRim = vertRim;
      for (let pass = 0; pass < 3; pass += 1) {
        for (let k = 0; k < vertCount; k += 1) {
          const prev = k > 0 ? srcRim[k - 1] : srcRim[k];
          const next = k < vertCount - 1 ? srcRim[k + 1] : srcRim[k];
          dstRim[k] = prev * 0.25 + srcRim[k] * 0.5 + next * 0.25;
        }
        if (pass < 2) {
          const swap = srcRim;
          srcRim = dstRim;
          dstRim = swap;
        }
      }

      // Build warped closing polygon perimeter well outside the canvas for exact scanline inside/outside sign.
      const closeRightS = maxS2 + 320 + comp.maxMacroShiftS * 0.5;
      const closeLeftS = minS2 - 320 - comp.maxMacroShiftS * 0.5;
      const closeBottomT = Math.max(comp.spanT + comp.refDim * 0.95 + comp.maxMacroShiftT * 1.15, maxT2 + 420);
      const closePtsX = [];
      const closePtsY = [];

      const lastT = t2Arr[CURVE_SAMPLES - 1];
      const firstT = t2Arr[0];

      comp.warpToCanvas(closeRightS, lastT, tmp);
      closePtsX.push(tmp[0]);
      closePtsY.push(tmp[1]);

      const sideSteps = 10;
      for (let s = 1; s <= sideSteps; s += 1) {
        const frac = s / sideSteps;
        comp.warpToCanvas(closeRightS, lerp(lastT, closeBottomT, frac), tmp);
        closePtsX.push(tmp[0]);
        closePtsY.push(tmp[1]);
      }

      const bottomSteps = 18;
      for (let s = 1; s <= bottomSteps; s += 1) {
        const frac = s / bottomSteps;
        comp.warpToCanvas(lerp(closeRightS, closeLeftS, frac), closeBottomT, tmp);
        closePtsX.push(tmp[0]);
        closePtsY.push(tmp[1]);
      }

      for (let s = 1; s <= sideSteps; s += 1) {
        const frac = s / sideSteps;
        comp.warpToCanvas(closeLeftS, lerp(closeBottomT, firstT, frac), tmp);
        closePtsX.push(tmp[0]);
        closePtsY.push(tmp[1]);
      }

      const ringCount = vertCount + closePtsX.length;
      const ringX = new Float32Array(ringCount);
      const ringY = new Float32Array(ringCount);
      ringX.set(sub.px, 0);
      ringY.set(sub.py, 0);
      for (let c = 0; c < closePtsX.length; c += 1) {
        ringX[vertCount + c] = closePtsX[c];
        ringY[vertCount + c] = closePtsY[c];
      }

      // Align across/along gradient vectors to the actual visible crest chord.
      let gxAxis = Math.cos(comp.baseAngle + tilt * 0.65);
      let gyAxis = Math.sin(comp.baseAngle + tilt * 0.65);
      if (visStart < visEnd) {
        const chordX = sub.px[visEnd] - sub.px[visStart];
        const chordY = sub.py[visEnd] - sub.py[visStart];
        const chordLen = Math.hypot(chordX, chordY);
        if (chordLen > 40 && (chordX * comp.cosA + chordY * comp.sinA) > 0) {
          gxAxis = chordX / chordLen;
          gyAxis = chordY / chordLen;
        }
      }
      const nxAxis = -gyAxis;
      const nyAxis = gxAxis;

      let crestMinDepth = Infinity;
      let crestMaxDepth = -Infinity;
      let crestMinAlong = Infinity;
      let crestMaxAlong = -Infinity;
      const scanStart = visStart <= visEnd ? visStart : 0;
      const scanEnd = visStart <= visEnd ? visEnd : vertCount - 1;
      for (let k = scanStart; k <= scanEnd; k += 1) {
        const dx = sub.px[k] - comp.halfW;
        const dy = sub.py[k] - comp.halfH;
        const along = dx * gxAxis + dy * gyAxis;
        const depth = dx * nxAxis + dy * nyAxis;
        if (depth < crestMinDepth) crestMinDepth = depth;
        if (depth > crestMaxDepth) crestMaxDepth = depth;
        if (along < crestMinAlong) crestMinAlong = along;
        if (along > crestMaxAlong) crestMaxAlong = along;
      }

      const nextBaseT = i < active.length - 1 ? active[i + 1].tBase : comp.spanT * 1.08;
      const bandThickness = clamp((nextBaseT - item.tBase) * 1.95, avgGap * 1.45, comp.spanT * 0.82);

      // Precompute exact linear gradient projection constants in virtual canvas space.
      const acrossStartDepth = crestMinDepth - 8;
      const acrossEndDepth = Math.max(crestMaxDepth + bandThickness * 0.58, crestMinDepth + bandThickness);
      const acrossSpan = Math.max(1, acrossEndDepth - acrossStartDepth);
      const acrossDx = nxAxis / acrossSpan;
      const acrossDy = nyAxis / acrossSpan;
      const acrossBase = -(comp.halfW * acrossDx + comp.halfH * acrossDy) - acrossStartDepth / acrossSpan;

      const alongSpan = Math.max(comp.spanS * 0.96, (crestMaxAlong - crestMinAlong) * 0.52);
      const alongCenter = (crestMinAlong + crestMaxAlong) * 0.5;
      const midDepth = (acrossStartDepth + acrossEndDepth) * 0.5;
      const dirSign = comp.lightSide;
      const lx0 = comp.halfW + gxAxis * (alongCenter + dirSign * alongSpan) + nxAxis * (midDepth - bandThickness * 0.22);
      const ly0 = comp.halfH + gyAxis * (alongCenter + dirSign * alongSpan) + nyAxis * (midDepth - bandThickness * 0.22);
      const lx1 = comp.halfW + gxAxis * (alongCenter - dirSign * alongSpan) + nxAxis * (midDepth + bandThickness * 0.22);
      const ly1 = comp.halfH + gyAxis * (alongCenter - dirSign * alongSpan) + nyAxis * (midDepth + bandThickness * 0.22);
      const lVecX = lx1 - lx0;
      const lVecY = ly1 - ly0;
      const lInvLenSq = 1 / Math.max(1, lVecX * lVecX + lVecY * lVecY);
      const alongDx = lVecX * lInvLenSq;
      const alongDy = lVecY * lInvLenSq;
      const alongBase = -(lx0 * alongDx + ly0 * alongDy);

      layers[i] = {
        slotId: item.slotId,
        spec,
        tBase: item.tBase,
        emergence: item.emergence,
        s2Arr,
        t2Arr,
        px: sub.px,
        py: sub.py,
        segData,
        vertRim,
        ringX,
        ringY,
        acrossDx,
        acrossDy,
        acrossBase,
        alongDx,
        alongDy,
        alongBase,
        bandThickness,
        avgGap,
        folds: []
      };
    }

    // Build secondary folds attached smoothly to parent layers as complexity increases.
    const exactFolds = complexity < 0.08 ? 0 : lerp(0, MAX_FOLDS, (complexity - 0.08) / 0.92);
    const fullFolds = Math.floor(exactFolds);
    const fracFold = exactFolds - fullFolds;
    const foldCount = clamp(fracFold > 0.02 ? fullFolds + 1 : fullFolds, 0, MAX_FOLDS);

    for (let f = 0; f < foldCount; f += 1) {
      const fSpec = specs.foldSpecs[f];
      const fEmergence = (f === foldCount - 1 && fracFold > 0.02) ? smoothstep(0, 1, fracFold) : 1;

      let parentIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < layers.length; i += 1) {
        const d = Math.abs(active[i].depthU - fSpec.targetDepthU);
        if (d < bestDist) {
          bestDist = d;
          parentIdx = i;
        }
      }

      const parent = layers[parentIdx];
      const centerU = fSpec.centerFrac * comp.spanS * 0.85;
      const halfSpan = fSpec.halfSpanBase * comp.spanS * lerp(0.76, 1.38, flow);
      const nextGap = parentIdx < layers.length - 1
        ? Math.max(24, layers[parentIdx + 1].tBase - parent.tBase)
        : Math.max(85, comp.spanT * 0.34);

      const offsetT = clamp(nextGap * fSpec.offsetFrac, 18, 125);
      const rawRidgeLift = clamp(nextGap * fSpec.heightScale, 10, 58) * lerp(0.55, 1.25, distortion);
      const ridgeLift = Math.min(rawRidgeLift, offsetT * 0.72);
      const foldOverturn = lerp(0, 0.55, distortion) + 0.20 * hiDist;

      const foldSamples = 96;
      const fcx = new Float32Array(foldSamples);
      const fcy = new Float32Array(foldSamples);
      const fu = new Float32Array(foldSamples);
      const fEnv = new Float32Array(foldSamples);

      for (let k = 0; k < foldSamples; k += 1) {
        const frac = k / (foldSamples - 1);
        const u = centerU + (frac * 2 - 1) * halfSpan;
        const env = Math.pow(0.5 + 0.5 * Math.cos((frac * 2 - 1) * Math.PI), 1.55);
        fu[k] = u;
        fEnv[k] = env;

        const pos = clamp((u + comp.sExtent) / stepU, 0, CURVE_SAMPLES - 1.0001);
        const idx0 = Math.floor(pos);
        const tFrac = pos - idx0;
        const ps2 = lerp(parent.s2Arr[idx0], parent.s2Arr[idx0 + 1], tFrac);
        const pt2 = lerp(parent.t2Arr[idx0], parent.t2Arr[idx0 + 1], tFrac);

        const ripple = 0.25 * Math.sin(u * comp.invRef * fSpec.freq + fSpec.phase);
        const localLift = ridgeLift * env * (1 + ripple);
        const fs2 = ps2 + comp.overturnDir * localLift * foldOverturn;
        const ft2 = pt2 + offsetT + (u - centerU) * Math.sin(fSpec.tiltDelta) - localLift;

        comp.warpToCanvas(fs2, ft2, tmp);
        fcx[k] = tmp[0];
        fcy[k] = tmp[1];
      }

      if (targetCrestRadius > 0) {
        relaxCrestCurvature(fcx, fcy, targetCrestRadius);
      }

      const fSub = subdivideSmoothCurve(fcx, fcy, fu, fEnv, virtualW, virtualH, 160);
      const fSeg = buildSegmentData(fSub.px, fSub.py);
      const fVertSun = new Float32Array(fSeg.vertCount);
      const sunLow = lerp(0.35, 0.05, flow);
      for (let k = 0; k < fSeg.vertCount; k += 1) {
        const dot = fSeg.vertNx[k] * comp.lightX + fSeg.vertNy[k] * comp.lightY;
        fVertSun[k] = smoothstep(sunLow, 0.88, dot);
      }

      parent.folds.push({
        px: fSub.px,
        py: fSub.py,
        segData: fSeg,
        vertEnv: fSub.pAux,
        vertSun: fVertSun,
        emergence: fEmergence,
        bodyDepth: clamp(nextGap * 0.68, 28, 120),
        shadowReach: clamp(nextGap * 0.34, 14, 48),
        toneSign: fSpec.toneSign
      });
    }

    return layers;
  }

  // Exact half-open scanline polygon rasterization onto the coarse grid handles any overhanging S-curve cleanly.
  function rasterizePolygonInsideGrid(ringX, ringY, gw, gh, insideGrid, scanBuf) {
    insideGrid.fill(0);
    const m = ringX.length;
    const cap = scanBuf.length;

    for (let gy = 0; gy < gh; gy += 1) {
      const y = gy * GRID_STEP + 1e-4;
      let count = 0;

      for (let e = 0; e < m; e += 1) {
        const eNext = e + 1 < m ? e + 1 : 0;
        const y0 = ringY[e];
        const y1 = ringY[eNext];
        if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
          if (count < cap) {
            scanBuf[count] = ringX[e] + ((y - y0) / (y1 - y0)) * (ringX[eNext] - ringX[e]);
            count += 1;
          }
        }
      }

      // Insertion sort tiny crossing array (typically 2-6 crossings).
      for (let a = 1; a < count; a += 1) {
        const val = scanBuf[a];
        let b = a - 1;
        while (b >= 0 && scanBuf[b] > val) {
          scanBuf[b + 1] = scanBuf[b];
          b -= 1;
        }
        scanBuf[b + 1] = val;
      }

      const rowOff = gy * gw;
      for (let p = 0; p + 1 < count; p += 2) {
        const gx0 = Math.max(0, Math.ceil(scanBuf[p] * INV_GRID_STEP));
        const gx1 = Math.min(gw - 1, Math.floor(scanBuf[p + 1] * INV_GRID_STEP));
        for (let gx = gx0; gx <= gx1; gx += 1) {
          insideGrid[rowOff + gx] = 1;
        }
      }
    }
  }

  // Bounded 4-pass Danielsson 8SED propagates exact segment indices and sub-cell squared distances across the coarse grid.
  function runBoundedSegmentEdt(segData, originX, originY, gw, gh, maxBand, d2Grid, segGrid) {
    const segCount = segData.segCount;
    const { segAx, segAy, segDx, segDy, segInvLenSq } = segData;
    const gridCount = gw * gh;

    d2Grid.fill(1e12);
    segGrid.fill(-1);

    const minVx = originX - maxBand - 12;
    const maxVx = originX + (gw - 1) * GRID_STEP + maxBand + 12;
    const minVy = originY - maxBand - 12;
    const maxVy = originY + (gh - 1) * GRID_STEP + maxBand + 12;

    // 1. Seed every segment into its directly overlapping coarse grid cells.
    for (let s = 0; s < segCount; s += 1) {
      const ax = segAx[s];
      const ay = segAy[s];
      const dx = segDx[s];
      const dy = segDy[s];
      const bx = ax + dx;
      const by = ay + dy;
      const sMinX = ax < bx ? ax : bx;
      const sMaxX = ax > bx ? ax : bx;
      const sMinY = ay < by ? ay : by;
      const sMaxY = ay > by ? ay : by;
      if (sMaxX < minVx || sMinX > maxVx || sMaxY < minVy || sMinY > maxVy) continue;

      const gx0 = clamp(Math.floor((sMinX - originX) * INV_GRID_STEP) - 1, 0, gw - 1);
      const gx1 = clamp(Math.ceil((sMaxX - originX) * INV_GRID_STEP) + 1, 0, gw - 1);
      const gy0 = clamp(Math.floor((sMinY - originY) * INV_GRID_STEP) - 1, 0, gh - 1);
      const gy1 = clamp(Math.ceil((sMaxY - originY) * INV_GRID_STEP) + 1, 0, gh - 1);
      const invLenSq = segInvLenSq[s];

      for (let gy = gy0; gy <= gy1; gy += 1) {
        const vy = originY + gy * GRID_STEP;
        const rowOff = gy * gw;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          const vx = originX + gx * GRID_STEP;
          const rx = vx - ax;
          const ry = vy - ay;
          let t = (rx * dx + ry * dy) * invLenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          const ex = rx - t * dx;
          const ey = ry - t * dy;
          const d2 = ex * ex + ey * ey;
          const idx = rowOff + gx;
          if (d2 < d2Grid[idx]) {
            d2Grid[idx] = d2;
            segGrid[idx] = s;
          }
        }
      }
    }

    const maxPropD2 = (maxBand + 16) * (maxBand + 16);
    const nearCheckD2 = maxPropD2 * 1.18;

    function relaxCell(idx, vx, vy, candSeg) {
      if (candSeg < 0) return;
      let curSeg = segGrid[idx];
      if (candSeg === curSeg) return;
      let bestD2 = d2Grid[idx];

      const dx = segDx[candSeg];
      const dy = segDy[candSeg];
      const rx = vx - segAx[candSeg];
      const ry = vy - segAy[candSeg];
      let t = (rx * dx + ry * dy) * segInvLenSq[candSeg];
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const ex = rx - t * dx;
      const ey = ry - t * dy;
      const d2 = ex * ex + ey * ey;
      if (d2 >= nearCheckD2) return;

      if (d2 < bestD2 && d2 < maxPropD2) {
        bestD2 = d2;
        curSeg = candSeg;
      }

      // Check immediate adjacent polyline segments so smooth curved Voronoi regions never lag during sweeps.
      if (candSeg > 0) {
        const sPrev = candSeg - 1;
        if (sPrev !== curSeg) {
          const pdx = segDx[sPrev];
          const pdy = segDy[sPrev];
          const prx = vx - segAx[sPrev];
          const pry = vy - segAy[sPrev];
          let pt = (prx * pdx + pry * pdy) * segInvLenSq[sPrev];
          if (pt < 0) pt = 0;
          else if (pt > 1) pt = 1;
          const pex = prx - pt * pdx;
          const pey = pry - pt * pdy;
          const pd2 = pex * pex + pey * pey;
          if (pd2 < bestD2 && pd2 < maxPropD2) {
            bestD2 = pd2;
            curSeg = sPrev;
          }
        }
      }
      if (candSeg + 1 < segCount) {
        const sNext = candSeg + 1;
        if (sNext !== curSeg) {
          const ndx = segDx[sNext];
          const ndy = segDy[sNext];
          const nrx = vx - segAx[sNext];
          const nry = vy - segAy[sNext];
          let nt = (nrx * ndx + nry * ndy) * segInvLenSq[sNext];
          if (nt < 0) nt = 0;
          else if (nt > 1) nt = 1;
          const nex = nrx - nt * ndx;
          const ney = nry - nt * ndy;
          const nd2 = nex * nex + ney * ney;
          if (nd2 < bestD2 && nd2 < maxPropD2) {
            bestD2 = nd2;
            curSeg = sNext;
          }
        }
      }

      if (curSeg !== segGrid[idx]) {
        d2Grid[idx] = bestD2;
        segGrid[idx] = curSeg;
      }
    }

    // 2. Sweep top-to-bottom (forward + reverse horizontal).
    for (let gy = 0; gy < gh; gy += 1) {
      const vy = originY + gy * GRID_STEP;
      const rowOff = gy * gw;
      const prevRow = rowOff - gw;
      for (let gx = 0; gx < gw; gx += 1) {
        const idx = rowOff + gx;
        const vx = originX + gx * GRID_STEP;
        let nb;
        if (gx > 0) {
          nb = segGrid[idx - 1];
          if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
        }
        if (gy > 0) {
          nb = segGrid[prevRow + gx];
          if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
          if (gx > 0) {
            nb = segGrid[prevRow + gx - 1];
            if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
          }
          if (gx + 1 < gw) {
            nb = segGrid[prevRow + gx + 1];
            if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
          }
        }
      }
      for (let gx = gw - 2; gx >= 0; gx -= 1) {
        const idx = rowOff + gx;
        const nb = segGrid[idx + 1];
        if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, originX + gx * GRID_STEP, vy, nb);
      }
    }

    // 3. Sweep bottom-to-top (reverse + forward horizontal).
    for (let gy = gh - 1; gy >= 0; gy -= 1) {
      const vy = originY + gy * GRID_STEP;
      const rowOff = gy * gw;
      const nextRow = rowOff + gw;
      for (let gx = gw - 1; gx >= 0; gx -= 1) {
        const idx = rowOff + gx;
        const vx = originX + gx * GRID_STEP;
        let nb;
        if (gx + 1 < gw) {
          nb = segGrid[idx + 1];
          if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
        }
        if (gy + 1 < gh) {
          nb = segGrid[nextRow + gx];
          if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
          if (gx + 1 < gw) {
            nb = segGrid[nextRow + gx + 1];
            if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
          }
          if (gx > 0) {
            nb = segGrid[nextRow + gx - 1];
            if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, vx, vy, nb);
          }
        }
      }
      for (let gx = 1; gx < gw; gx += 1) {
        const idx = rowOff + gx;
        const nb = segGrid[idx - 1];
        if (nb >= 0 && nb !== segGrid[idx]) relaxCell(idx, originX + gx * GRID_STEP, vy, nb);
      }
    }

    return gridCount;
  }

  function exactSignedDistToSingleSeg(vx, vy, segData, s, outParam) {
    const dx = segData.segDx[s];
    const dy = segData.segDy[s];
    const rx = vx - segData.segAx[s];
    const ry = vy - segData.segAy[s];
    let t = (rx * dx + ry * dy) * segData.segInvLenSq[s];
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const ex = rx - t * dx;
    const ey = ry - t * dy;
    const dist = Math.sqrt(ex * ex + ey * ey);

    let pnx;
    let pny;
    if (t <= 0) {
      pnx = segData.vertNx[s];
      pny = segData.vertNy[s];
    } else if (t >= 1) {
      pnx = segData.vertNx[s + 1];
      pny = segData.vertNy[s + 1];
    } else {
      pnx = segData.segNx[s];
      pny = segData.segNy[s];
    }
    if (outParam) outParam[0] = t;
    return (ex * pnx + ey * pny) > 0 ? -dist : dist;
  }

  function prepareFoldField(fold, parentRecipe, tilesX, tilesY, flow) {
    const em = fold.emergence;
    if (em <= 0.02) return null;

    const { px, py, segData, vertEnv, vertSun } = fold;
    const maxBand = Math.max(fold.bodyDepth, fold.shadowReach * 1.4) + 12;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < px.length; i += 1) {
      if (px[i] < minX) minX = px[i];
      if (px[i] > maxX) maxX = px[i];
      if (py[i] < minY) minY = py[i];
      if (py[i] > maxY) maxY = py[i];
    }

    const tx0 = clamp(Math.floor((minX - maxBand) * INV_GRID_STEP), 0, tilesX - 1);
    const tx1 = clamp(Math.ceil((maxX + maxBand) * INV_GRID_STEP) - 1, 0, tilesX - 1);
    const ty0 = clamp(Math.floor((minY - maxBand) * INV_GRID_STEP), 0, tilesY - 1);
    const ty1 = clamp(Math.ceil((maxY + maxBand) * INV_GRID_STEP) - 1, 0, tilesY - 1);
    if (tx0 > tx1 || ty0 > ty1) return null;

    const fgw = (tx1 - tx0) + 2;
    const fgh = (ty1 - ty0) + 2;
    const fCount = fgw * fgh;
    const fD2 = new Float32Array(fCount);
    const fSeg = new Int32Array(fCount);
    const fSdf = new Float32Array(fCount);
    const fEnv = new Float32Array(fCount);
    const fSun = new Float32Array(fCount);

    const originX = tx0 * GRID_STEP;
    const originY = ty0 * GRID_STEP;
    runBoundedSegmentEdt(segData, originX, originY, fgw, fgh, maxBand, fD2, fSeg);

    const foldSentinel = maxBand + 32;
    const paramTmp = [0];
    for (let gy = 0; gy < fgh; gy += 1) {
      const vy = originY + gy * GRID_STEP;
      const rowOff = gy * fgw;
      for (let gx = 0; gx < fgw; gx += 1) {
        const idx = rowOff + gx;
        const s = fSeg[idx];
        if (s < 0) {
          fSdf[idx] = foldSentinel;
          fEnv[idx] = 0;
          fSun[idx] = 0;
        } else {
          const vx = originX + gx * GRID_STEP;
          fSdf[idx] = exactSignedDistToSingleSeg(vx, vy, segData, s, paramTmp);
          const t = paramTmp[0];
          fEnv[idx] = vertEnv[s] + (vertEnv[s + 1] - vertEnv[s]) * t;
          fSun[idx] = vertSun[s] + (vertSun[s + 1] - vertSun[s]) * t;
        }
      }
    }

    const foldCol = fold.toneSign > 0
      ? mixOklabColor(parentRecipe.crestColor, parentRecipe.alongLightColor, 0.45)
      : mixOklabColor(parentRecipe.midColor, parentRecipe.crestColor, 0.55);
    const foldRgb = new Float32Array(3);
    oklabToSrgbFloat(foldCol.L, foldCol.a, foldCol.b, foldRgb, 0);

    return {
      tx0,
      tx1,
      ty0,
      ty1,
      fgw,
      fSdf,
      fSeg,
      fEnv,
      fSun,
      segData,
      vertEnv,
      vertSun,
      foldRgb,
      shadowRgb: parentRecipe.shadowRgb,
      rimRgb: parentRecipe.rimRgb,
      shadowReach: fold.shadowReach * 1.35,
      bodyDepth: fold.bodyDepth * 1.25,
      shadowStrength: parentRecipe.shadowStrength * 0.52 * em,
      bodyStrength: lerp(0.32, 0.52, flow) * em,
      rimAlpha: lerp(0.34, 0.64, flow) * em,
      rimMax: lerp(1.1, 2.2, flow),
      candSegs: new Int32Array(32)
    };
  }

  function gatherTileCandidates(s00, s10, s01, s11, segCount, candSegs, candStamp, stampId) {
    let count = 0;
    const corners = [s00, s10, s01, s11];
    for (let c = 0; c < 4; c += 1) {
      const cs = corners[c];
      if (cs < 0) continue;
      const lo = cs > 2 ? cs - 2 : 0;
      const hi = cs + 2 < segCount ? cs + 2 : segCount - 1;
      for (let s = lo; s <= hi; s += 1) {
        if (candStamp[s] !== stampId) {
          candStamp[s] = stampId;
          candSegs[count] = s;
          count += 1;
        }
      }
    }
    return count;
  }

  function evalExactCandidates(vx, vy, segData, candSegs, candCount, outResult) {
    const { segAx, segAy, segDx, segDy, segInvLenSq, segNx, segNy, vertNx, vertNy } = segData;
    let bestD2 = 1e12;
    let bestSeg = 0;
    let bestT = 0;
    let bestEx = 0;
    let bestEy = 0;

    for (let c = 0; c < candCount; c += 1) {
      const s = candSegs[c];
      const dx = segDx[s];
      const dy = segDy[s];
      const rx = vx - segAx[s];
      const ry = vy - segAy[s];
      let t = (rx * dx + ry * dy) * segInvLenSq[s];
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const ex = rx - t * dx;
      const ey = ry - t * dy;
      const d2 = ex * ex + ey * ey;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestSeg = s;
        bestT = t;
        bestEx = ex;
        bestEy = ey;
      }
    }

    let pnx;
    let pny;
    if (bestT <= 0) {
      pnx = vertNx[bestSeg];
      pny = vertNy[bestSeg];
    } else if (bestT >= 1) {
      pnx = vertNx[bestSeg + 1];
      pny = vertNy[bestSeg + 1];
    } else {
      pnx = segNx[bestSeg];
      pny = segNy[bestSeg];
    }
    const dist = Math.sqrt(bestD2);
    outResult[0] = (bestEx * pnx + bestEy * pny) > 0 ? -dist : dist;
    outResult[1] = bestSeg;
    outResult[2] = bestT;
  }

  function sampleBilinearGrid(grid, gw, gh, vx, vy) {
    const gx = clamp(vx * INV_GRID_STEP, 0, gw - 1.0001);
    const gy = clamp(vy * INV_GRID_STEP, 0, gh - 1.0001);
    const x0 = gx | 0;
    const y0 = gy | 0;
    const fx = gx - x0;
    const fy = gy - y0;
    const i00 = y0 * gw + x0;
    const top = grid[i00] + (grid[i00 + 1] - grid[i00]) * fx;
    const bot = grid[i00 + gw] + (grid[i00 + gw + 1] - grid[i00 + gw]) * fx;
    return top + (bot - top) * fy;
  }

  function applyFoldAtPixel(fold, vx, vy, fx, fy, fi00, fgw, scale, pxV, rgbOut, foldCandSegs, foldCandCount, exactTmp) {
    const fSdf = fold.fSdf;
    const fEnv = fold.fEnv;
    const fSun = fold.fSun;

    const topEnv = fEnv[fi00] + (fEnv[fi00 + 1] - fEnv[fi00]) * fx;
    const botEnv = fEnv[fi00 + fgw] + (fEnv[fi00 + fgw + 1] - fEnv[fi00 + fgw]) * fx;
    let env = topEnv + (botEnv - topEnv) * fy;
    if (env <= 0.004) return;

    const topSdf = fSdf[fi00] + (fSdf[fi00 + 1] - fSdf[fi00]) * fx;
    const botSdf = fSdf[fi00 + fgw] + (fSdf[fi00 + fgw + 1] - fSdf[fi00 + fgw]) * fx;
    let sdf = topSdf + (botSdf - topSdf) * fy;

    const topSun = fSun[fi00] + (fSun[fi00 + 1] - fSun[fi00]) * fx;
    const botSun = fSun[fi00 + fgw] + (fSun[fi00 + fgw + 1] - fSun[fi00 + fgw]) * fx;
    let sun = topSun + (botSun - topSun) * fy;

    if (foldCandCount > 0 && sdf > -5.5 && sdf < 5.5) {
      evalExactCandidates(vx, vy, fold.segData, foldCandSegs, foldCandCount, exactTmp);
      sdf = exactTmp[0];
      const fs = exactTmp[1];
      const ft = exactTmp[2];
      env = fold.vertEnv[fs] + (fold.vertEnv[fs + 1] - fold.vertEnv[fs]) * ft;
      sun = fold.vertSun[fs] + (fold.vertSun[fs + 1] - fold.vertSun[fs]) * ft;
      if (env <= 0.004) return;
    }

    let r = rgbOut[0];
    let g = rgbOut[1];
    let b = rgbOut[2];

    const fCov = smoothstep(-0.62 * pxV, 0.62 * pxV, sdf);

    // 1. Soft cast shadow behind the fold ridge.
    if (fCov < 0.999) {
      const localShReach = fold.shadowReach * env;
      const dOut = sdf < 0 ? -sdf : 0;
      if (localShReach > 0.5 && dOut < localShReach) {
        const aSh = fold.shadowStrength * env * sampleFalloff(SHADOW_LUT, dOut / localShReach) * (1 - fCov);
        if (aSh > 0.0005) {
          r += (fold.shadowRgb[0] - r) * aSh;
          g += (fold.shadowRgb[1] - g) * aSh;
          b += (fold.shadowRgb[2] - b) * aSh;
        }
      }
    }

    // 2. Luminous sculpted fold slope fading seamlessly into the parent wave.
    if (fCov > 0.001) {
      const dIn = sdf > 0 ? sdf : 0;
      const localDepth = fold.bodyDepth * env;
      if (localDepth > 0.5 && dIn < localDepth) {
        const aBody = fold.bodyStrength * env * sampleFalloff(FOLD_BODY_LUT, dIn / localDepth) * fCov;
        if (aBody > 0.0005) {
          r += (fold.foldRgb[0] - r) * aBody;
          g += (fold.foldRgb[1] - g) * aBody;
          b += (fold.foldRgb[2] - b) * aBody;
        }
      }

      // 3. Delicate tapered light edge along the sunlit crest of the secondary fold.
      const rimW = fold.rimMax * env * sun;
      if (rimW > 0.04 && dIn < rimW + pxV * 1.5) {
        const subPx = rimW * scale < 1 ? rimW * scale : 1;
        const effW = rimW > pxV ? rimW : pxV;
        const rimMask = smoothstep(effW + 0.55 * pxV, Math.max(0, effW - 0.55 * pxV), dIn);
        const aRim = fold.rimAlpha * subPx * rimMask * fCov;
        if (aRim > 0.0005) {
          r += (fold.rimRgb[0] - r) * aRim;
          g += (fold.rimRgb[1] - g) * aRim;
          b += (fold.rimRgb[2] - b) * aRim;
        }
      }
    }

    rgbOut[0] = r;
    rgbOut[1] = g;
    rgbOut[2] = b;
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

    // Snap sub-thousandth float noise from width / scale so 1600x1000, 3200x2000 and 3840x2400 match identically.
    const virtualW = Math.round(vw * 1000) / 1000;
    const virtualH = Math.round(vh * 1000) / 1000;
    const invScale = 1 / scale;
    const pxV = invScale;

    const comp = createMacroComposition(virtualW, virtualH, distortion, flow, seed);
    const specs = createLayerSpecs(seed);
    if (!(await slicer.maybeYield())) return false;

    const layers = buildWaveGeometry(comp, specs, virtualW, virtualH, complexity, distortion, flow, seed);
    if (!(await slicer.maybeYield())) return false;

    const colorPlan = buildColorPlan(palette, layers, flow, seed);
    if (!(await slicer.maybeYield())) return false;

    const pixelCount = width * height;
    const accRgb = new Float32Array(pixelCount * 3);
    const remAlpha = new Float32Array(pixelCount);
    remAlpha.fill(1);

    const tilesX = Math.max(1, Math.ceil(virtualW * INV_GRID_STEP));
    const tilesY = Math.max(1, Math.ceil(virtualH * INV_GRID_STEP));
    const gw = tilesX + 1;
    const gh = tilesY + 1;
    const gridCount = gw * gh;

    const tilePxX = new Int32Array(tilesX + 1);
    for (let tx = 0; tx <= tilesX; tx += 1) {
      tilePxX[tx] = Math.min(width, Math.round(tx * GRID_STEP * scale));
    }
    tilePxX[tilesX] = width;

    const tilePxY = new Int32Array(tilesY + 1);
    for (let ty = 0; ty <= tilesY; ty += 1) {
      tilePxY[ty] = Math.min(height, Math.round(ty * GRID_STEP * scale));
    }
    tilePxY[tilesY] = height;

    const tileDone = new Uint8Array(tilesX * tilesY);
    const insideGrid = new Uint8Array(gridCount);
    const d2Grid = new Float32Array(gridCount);
    const sdfGrid = new Float32Array(gridCount);
    const segGrid = new Int32Array(gridCount);
    const rimGrid = new Float32Array(gridCount);
    const scanBuf = new Float32Array(128);

    const candSegs = new Int32Array(32);
    let candStamp = new Int32Array(2048);
    let stampCounter = 1;
    const exactTmp = [0, 0, 0];
    const foldRgbTmp = [0, 0, 0];
    const paramTmp = [0];

    // Front-to-back tile-culled pure-float compositing avoids occluded overdraw and eliminates all intermediate quantization.
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      if (!(await slicer.maybeYield())) return false;

      const layer = layers[i];
      const recipe = colorPlan.recipes[i];
      const segData = layer.segData;
      const vertRim = layer.vertRim;

      if (candStamp.length < segData.segCount) {
        candStamp = new Int32Array(segData.segCount + 256);
      }

      const fade = smoothstep(0.15, 0.95, layer.emergence);
      const rimFade = smoothstep(0.18, 0.95, layer.emergence);
      const shadowReach = clamp(layer.avgGap * 0.56, 22, 68) * lerp(0.76, 1.18, recipe.depthFrac);
      const shadowOuter = shadowReach * 1.35;
      const shadowStrength = recipe.shadowStrength * fade;
      const shOff = shadowReach * 0.24;
      const shOffX = comp.shadowDirX * shOff;
      const shOffY = comp.shadowDirY * shOff;
      const shadowTileSkip = -(shadowOuter / 0.72 + GRID_STEP + 4);

      const crestReach = clamp(layer.bandThickness * 0.54, 36, 165) * lerp(0.84, 1.28, flow);
      const crestOuter = crestReach * 1.25;
      const crestStrength = lerp(0.34, 0.62, flow);

      const depthScale = lerp(0.78, 1.20, recipe.depthFrac);
      const coreThickness = lerp(1.40, 3.30, flow) * depthScale;
      const haloThickness = coreThickness * lerp(2.8, 5.6, flow);
      const haloOuter = haloThickness * 1.45;
      const coreAlpha = clamp(lerp(0.38, 0.86, flow) * layer.spec.litIntensityBoost, 0.15, 0.90) * rimFade;
      const haloAlpha = coreAlpha * lerp(0.26, 0.46, flow);

      const exactInMargin = Math.max(4.5, coreThickness * 1.35 + pxV * 2 + 2);
      const exactOutMargin = Math.max(3.5, pxV * 2 + 2.5);
      const glowAndHaloOuter = Math.max(crestOuter, haloOuter) + 4;
      const maxBand = Math.max(shadowOuter * 1.75 + 12, glowAndHaloOuter);
      const farSentinel = maxBand + 32;

      rasterizePolygonInsideGrid(layer.ringX, layer.ringY, gw, gh, insideGrid, scanBuf);
      runBoundedSegmentEdt(segData, 0, 0, gw, gh, maxBand, d2Grid, segGrid);

      const haloOuterSq = (haloOuter + 10) * (haloOuter + 10);
      for (let gy = 0; gy < gh; gy += 1) {
        const vy = gy * GRID_STEP;
        const rowOff = gy * gw;
        for (let gx = 0; gx < gw; gx += 1) {
          const idx = rowOff + gx;
          const s = segGrid[idx];
          if (s < 0) {
            sdfGrid[idx] = insideGrid[idx] ? farSentinel : -farSentinel;
            rimGrid[idx] = 0;
          } else {
            const d2 = d2Grid[idx];
            if (d2 < 64) {
              // Within 8 virtual units of the crest, exact pseudonormal sign matches Case 5 bit-for-bit.
              const vx = gx * GRID_STEP;
              sdfGrid[idx] = exactSignedDistToSingleSeg(vx, vy, segData, s, paramTmp);
              if (sdfGrid[idx] >= -4 && d2 < haloOuterSq) {
                const t = paramTmp[0];
                rimGrid[idx] = vertRim[s] + (vertRim[s + 1] - vertRim[s]) * t;
              } else {
                rimGrid[idx] = 0;
              }
            } else {
              const dist = Math.sqrt(d2);
              const inside = insideGrid[idx] === 1;
              sdfGrid[idx] = inside ? dist : -dist;
              if (inside && d2 < haloOuterSq) {
                const vx = gx * GRID_STEP;
                const dx = segData.segDx[s];
                const dy = segData.segDy[s];
                let t = ((vx - segData.segAx[s]) * dx + (vy - segData.segAy[s]) * dy) * segData.segInvLenSq[s];
                if (t < 0) t = 0;
                else if (t > 1) t = 1;
                rimGrid[idx] = vertRim[s] + (vertRim[s + 1] - vertRim[s]) * t;
              } else {
                rimGrid[idx] = 0;
              }
            }
          }
        }
      }

      // Precompute cropped continuous distance fields for any secondary folds attached to this layer.
      const prepFolds = [];
      for (let f = 0; f < layer.folds.length; f += 1) {
        const pf = prepareFoldField(layer.folds[f], recipe, tilesX, tilesY, flow);
        if (pf) {
          if (candStamp.length < pf.segData.segCount) {
            candStamp = new Int32Array(pf.segData.segCount + 256);
          }
          prepFolds.push(pf);
        }
      }
      const hasFolds = prepFolds.length > 0;
      const tileFolds = [];
      const tileFoldMeta = [];

      const acrossLut = recipe.acrossLut;
      const alongLut = recipe.alongLut;
      const crestLut = recipe.crestLut;
      const rimRgb = recipe.rimRgb;
      const shadowRgb = recipe.shadowRgb;
      const acrossDx = layer.acrossDx;
      const acrossDy = layer.acrossDy;
      const acrossBase = layer.acrossBase;
      const alongDx = layer.alongDx;
      const alongDy = layer.alongDy;
      const alongBase = layer.alongBase;
      const invShadowOuter = 1 / Math.max(1, shadowOuter);
      const invCrestOuter = 1 / Math.max(1, crestOuter);
      const lutMax = LUT_SIZE - 1;

      for (let ty = 0; ty < tilesY; ty += 1) {
        if ((ty & 15) === 0 && !(await slicer.maybeYield())) return false;

        const py0 = tilePxY[ty];
        const py1 = tilePxY[ty + 1];
        if (py0 >= py1) continue;
        const tileRowOff = ty * tilesX;
        const gridRow0 = ty * gw;
        const gridRow1 = gridRow0 + gw;
        const tileOriginY = ty * GRID_STEP;

        for (let tx = 0; tx < tilesX; tx += 1) {
          const tileIdx = tileRowOff + tx;
          if (tileDone[tileIdx]) continue;

          const px0 = tilePxX[tx];
          const px1 = tilePxX[tx + 1];
          if (px0 >= px1) continue;

          const c00 = gridRow0 + tx;
          const c10 = c00 + 1;
          const c01 = gridRow1 + tx;
          const c11 = c01 + 1;

          const s00 = sdfGrid[c00];
          const s10 = sdfGrid[c10];
          const s01 = sdfGrid[c01];
          const s11 = sdfGrid[c11];

          let minSdf = s00 < s10 ? s00 : s10;
          if (s01 < minSdf) minSdf = s01;
          if (s11 < minSdf) minSdf = s11;

          let maxSdf = s00 > s10 ? s00 : s10;
          if (s01 > maxSdf) maxSdf = s01;
          if (s11 > maxSdf) maxSdf = s11;

          // Case 1: Completely outside wave and outside its cast shadow -> skip tile.
          if (maxSdf < shadowTileSkip) continue;

          const tileOriginX = tx * GRID_STEP;

          // Collect only secondary folds that genuinely affect this tile.
          tileFolds.length = 0;
          tileFoldMeta.length = 0;
          if (hasFolds && maxSdf > -exactOutMargin) {
            for (let f = 0; f < prepFolds.length; f += 1) {
              const pf = prepFolds[f];
              if (tx < pf.tx0 || tx > pf.tx1 || ty < pf.ty0 || ty > pf.ty1) continue;
              const fi00 = (ty - pf.ty0) * pf.fgw + (tx - pf.tx0);
              const fgw = pf.fgw;
              const eMax = Math.max(pf.fEnv[fi00], pf.fEnv[fi00 + 1], pf.fEnv[fi00 + fgw], pf.fEnv[fi00 + fgw + 1]);
              if (eMax <= 0.004) continue;
              const fs00 = pf.fSdf[fi00];
              const fs10 = pf.fSdf[fi00 + 1];
              const fs01 = pf.fSdf[fi00 + fgw];
              const fs11 = pf.fSdf[fi00 + fgw + 1];
              const fMin = Math.min(fs00, fs10, fs01, fs11);
              const fMax = Math.max(fs00, fs10, fs01, fs11);
              if (fMax < -pf.shadowReach - 4 || fMin > pf.bodyDepth + 4) continue;
              let fCandCount = 0;
              if (fMin < 6 && fMax > -6) {
                stampCounter += 1;
                if (stampCounter >= 1000000000) {
                  candStamp.fill(0);
                  stampCounter = 1;
                }
                fCandCount = gatherTileCandidates(
                  pf.fSeg[fi00],
                  pf.fSeg[fi00 + 1],
                  pf.fSeg[fi00 + fgw],
                  pf.fSeg[fi00 + fgw + 1],
                  pf.segData.segCount,
                  pf.candSegs,
                  candStamp,
                  stampCounter
                );
              }
              tileFolds.push(pf);
              tileFoldMeta.push(fi00, fCandCount);
            }
          }
          const tileFoldCount = tileFolds.length;

          // Case 2: Deep inside opaque wave body (away from crest glow, rim, and edge).
          if (minSdf > glowAndHaloOuter) {
            for (let y = py0; y < py1; y += 1) {
              const vy = (y + 0.5) * invScale;
              const fy = tileFoldCount > 0 ? clamp((vy - tileOriginY) * INV_GRID_STEP, 0, 1) : 0;
              const rowBase = y * width;
              const aRow = acrossBase + vy * acrossDy;
              const lRow = alongBase + vy * alongDy;

              for (let x = px0; x < px1; x += 1) {
                const pIdx = rowBase + x;
                const rem = remAlpha[pIdx];
                if (rem <= 0.0005) continue;

                const vx = (x + 0.5) * invScale;
                let ta = aRow + vx * acrossDx;
                ta = ta <= 0 ? 0 : (ta >= 1 ? lutMax : ta * lutMax);
                const ai = ta | 0;
                const af = ta - ai;
                const ao = ai * 4;
                const ao1 = ai < lutMax ? ao + 4 : ao;
                let r = acrossLut[ao] + (acrossLut[ao1] - acrossLut[ao]) * af;
                let g = acrossLut[ao + 1] + (acrossLut[ao1 + 1] - acrossLut[ao + 1]) * af;
                let b = acrossLut[ao + 2] + (acrossLut[ao1 + 2] - acrossLut[ao + 2]) * af;

                let tl = lRow + vx * alongDx;
                tl = tl <= 0 ? 0 : (tl >= 1 ? lutMax : tl * lutMax);
                const li = tl | 0;
                const lf = tl - li;
                const lo = li * 4;
                const lo1 = li < lutMax ? lo + 4 : lo;
                const al = alongLut[lo + 3] + (alongLut[lo1 + 3] - alongLut[lo + 3]) * lf;
                if (al > 0.0005) {
                  const lr = alongLut[lo] + (alongLut[lo1] - alongLut[lo]) * lf;
                  const lg = alongLut[lo + 1] + (alongLut[lo1 + 1] - alongLut[lo + 1]) * lf;
                  const lb = alongLut[lo + 2] + (alongLut[lo1 + 2] - alongLut[lo + 2]) * lf;
                  r += (lr - r) * al;
                  g += (lg - g) * al;
                  b += (lb - b) * al;
                }

                if (tileFoldCount > 0) {
                  const fx = clamp((vx - tileOriginX) * INV_GRID_STEP, 0, 1);
                  foldRgbTmp[0] = r;
                  foldRgbTmp[1] = g;
                  foldRgbTmp[2] = b;
                  for (let f = 0; f < tileFoldCount; f += 1) {
                    applyFoldAtPixel(
                      tileFolds[f],
                      vx,
                      vy,
                      fx,
                      fy,
                      tileFoldMeta[f * 2],
                      tileFolds[f].fgw,
                      scale,
                      pxV,
                      foldRgbTmp,
                      tileFolds[f].candSegs,
                      tileFoldMeta[f * 2 + 1],
                      exactTmp
                    );
                  }
                  r = foldRgbTmp[0];
                  g = foldRgbTmp[1];
                  b = foldRgbTmp[2];
                }

                const o3 = pIdx * 3;
                accRgb[o3] += rem * r;
                accRgb[o3 + 1] += rem * g;
                accRgb[o3 + 2] += rem * b;
                remAlpha[pIdx] = 0;
              }
            }
            tileDone[tileIdx] = 1;
            continue;
          }

          // Case 3: Fully inside opaque wave body within crest glow / soft silk halo band (away from crisp edge).
          if (minSdf > exactInMargin) {
            const r00 = rimGrid[c00];
            const r10 = rimGrid[c10];
            const r01 = rimGrid[c01];
            const r11 = rimGrid[c11];
            const hasTileRim = (r00 + r10 + r01 + r11) > 0.01 && minSdf < haloOuter;

            for (let y = py0; y < py1; y += 1) {
              const vy = (y + 0.5) * invScale;
              const fy = clamp((vy - tileOriginY) * INV_GRID_STEP, 0, 1);
              const rowBase = y * width;
              const aRow = acrossBase + vy * acrossDy;
              const lRow = alongBase + vy * alongDy;
              const sLeft = s00 + (s01 - s00) * fy;
              const sRight = s10 + (s11 - s10) * fy;
              const rLeft = r00 + (r01 - r00) * fy;
              const rRight = r10 + (r11 - r10) * fy;

              for (let x = px0; x < px1; x += 1) {
                const pIdx = rowBase + x;
                const rem = remAlpha[pIdx];
                if (rem <= 0.0005) continue;

                const vx = (x + 0.5) * invScale;
                const fx = clamp((vx - tileOriginX) * INV_GRID_STEP, 0, 1);
                const dIn = sLeft + (sRight - sLeft) * fx;

                let ta = aRow + vx * acrossDx;
                ta = ta <= 0 ? 0 : (ta >= 1 ? lutMax : ta * lutMax);
                const ai = ta | 0;
                const af = ta - ai;
                const ao = ai * 4;
                const ao1 = ai < lutMax ? ao + 4 : ao;
                let r = acrossLut[ao] + (acrossLut[ao1] - acrossLut[ao]) * af;
                let g = acrossLut[ao + 1] + (acrossLut[ao1 + 1] - acrossLut[ao + 1]) * af;
                let b = acrossLut[ao + 2] + (acrossLut[ao1 + 2] - acrossLut[ao + 2]) * af;

                let tl = lRow + vx * alongDx;
                tl = tl <= 0 ? 0 : (tl >= 1 ? lutMax : tl * lutMax);
                const li = tl | 0;
                const lf = tl - li;
                const lo = li * 4;
                const lo1 = li < lutMax ? lo + 4 : lo;
                const al = alongLut[lo + 3] + (alongLut[lo1 + 3] - alongLut[lo + 3]) * lf;
                if (al > 0.0005) {
                  const lr = alongLut[lo] + (alongLut[lo1] - alongLut[lo]) * lf;
                  const lg = alongLut[lo + 1] + (alongLut[lo1 + 1] - alongLut[lo + 1]) * lf;
                  const lb = alongLut[lo + 2] + (alongLut[lo1 + 2] - alongLut[lo + 2]) * lf;
                  r += (lr - r) * al;
                  g += (lg - g) * al;
                  b += (lb - b) * al;
                }

                if (dIn < crestOuter) {
                  const ca = crestLut[lo + 3] + (crestLut[lo1 + 3] - crestLut[lo + 3]) * lf;
                  const aGlow = crestStrength * ca * sampleFalloff(GLOW_LUT, dIn * invCrestOuter);
                  if (aGlow > 0.0005) {
                    const cr = crestLut[lo] + (crestLut[lo1] - crestLut[lo]) * lf;
                    const cg = crestLut[lo + 1] + (crestLut[lo1 + 1] - crestLut[lo + 1]) * lf;
                    const cb = crestLut[lo + 2] + (crestLut[lo1 + 2] - crestLut[lo + 2]) * lf;
                    r += (cr - r) * aGlow;
                    g += (cg - g) * aGlow;
                    b += (cb - b) * aGlow;
                  }
                }

                if (hasTileRim && dIn < haloOuter) {
                  const rimVal = rLeft + (rRight - rLeft) * fx;
                  if (rimVal > 0.015) {
                    const haloW = haloThickness * rimVal * 1.45;
                    if (haloW > 0.5 && dIn < haloW) {
                      const aHalo = haloAlpha * smoothstep(0.015, 0.14, rimVal) * sampleFalloff(HALO_LUT, dIn / haloW);
                      if (aHalo > 0.0005) {
                        r += (rimRgb[0] - r) * aHalo;
                        g += (rimRgb[1] - g) * aHalo;
                        b += (rimRgb[2] - b) * aHalo;
                      }
                    }
                  }
                }

                if (tileFoldCount > 0) {
                  foldRgbTmp[0] = r;
                  foldRgbTmp[1] = g;
                  foldRgbTmp[2] = b;
                  for (let f = 0; f < tileFoldCount; f += 1) {
                    applyFoldAtPixel(
                      tileFolds[f],
                      vx,
                      vy,
                      fx,
                      fy,
                      tileFoldMeta[f * 2],
                      tileFolds[f].fgw,
                      scale,
                      pxV,
                      foldRgbTmp,
                      tileFolds[f].candSegs,
                      tileFoldMeta[f * 2 + 1],
                      exactTmp
                    );
                  }
                  r = foldRgbTmp[0];
                  g = foldRgbTmp[1];
                  b = foldRgbTmp[2];
                }

                const o3 = pIdx * 3;
                accRgb[o3] += rem * r;
                accRgb[o3 + 1] += rem * g;
                accRgb[o3 + 2] += rem * b;
                remAlpha[pIdx] = 0;
              }
            }
            tileDone[tileIdx] = 1;
            continue;
          }

          // Case 4: Fully outside wave body, inside continuous soft cast shadow band.
          if (maxSdf < -exactOutMargin) {
            if (shadowStrength <= 0.002) continue;
            const sr = shadowRgb[0];
            const sg = shadowRgb[1];
            const sb = shadowRgb[2];

            for (let y = py0; y < py1; y += 1) {
              const vy = (y + 0.5) * invScale;
              const fy = clamp((vy - tileOriginY) * INV_GRID_STEP, 0, 1);
              const rowBase = y * width;
              const sLeft = s00 + (s01 - s00) * fy;
              const sRight = s10 + (s11 - s10) * fy;

              for (let x = px0; x < px1; x += 1) {
                const pIdx = rowBase + x;
                const rem = remAlpha[pIdx];
                if (rem <= 0.0005) continue;

                const vx = (x + 0.5) * invScale;
                const fx = clamp((vx - tileOriginX) * INV_GRID_STEP, 0, 1);
                const sdf = sLeft + (sRight - sLeft) * fx;
                const sdfShifted = sampleBilinearGrid(sdfGrid, gw, gh, vx - shOffX, vy - shOffY);
                const dSh = -sdf * 0.72 + (sdfShifted < 0 ? -sdfShifted * 0.28 : 0);
                if (dSh >= shadowOuter) continue;

                const aSh = shadowStrength * sampleFalloff(SHADOW_LUT, dSh * invShadowOuter);
                if (aSh <= 0.0005) continue;

                const w = rem * aSh;
                const o3 = pIdx * 3;
                accRgb[o3] += w * sr;
                accRgb[o3 + 1] += w * sg;
                accRgb[o3 + 2] += w * sb;
                remAlpha[pIdx] = rem * (1 - aSh);
              }
            }
            continue;
          }

          // Case 5: Narrow-band crest edge & thin light rim tile -> exact per-pixel segment SDF for crisp sub-pixel AA.
          stampCounter += 1;
          if (stampCounter >= 1000000000) {
            candStamp.fill(0);
            stampCounter = 1;
          }
          const candCount = gatherTileCandidates(
            segGrid[c00],
            segGrid[c10],
            segGrid[c01],
            segGrid[c11],
            segData.segCount,
            candSegs,
            candStamp,
            stampCounter
          );

          const sr = shadowRgb[0];
          const sg = shadowRgb[1];
          const sb = shadowRgb[2];
          let allOpaque = true;

          for (let y = py0; y < py1; y += 1) {
            const vy = (y + 0.5) * invScale;
            const fy = clamp((vy - tileOriginY) * INV_GRID_STEP, 0, 1);
            const rowBase = y * width;
            const aRow = acrossBase + vy * acrossDy;
            const lRow = alongBase + vy * alongDy;
            const sLeft = s00 + (s01 - s00) * fy;
            const sRight = s10 + (s11 - s10) * fy;

            for (let x = px0; x < px1; x += 1) {
              const pIdx = rowBase + x;
              const rem = remAlpha[pIdx];
              if (rem <= 0.0005) continue;

              const vx = (x + 0.5) * invScale;
              const fx = clamp((vx - tileOriginX) * INV_GRID_STEP, 0, 1);
              let sdf;
              let rimVal = 0;

              if (candCount > 0) {
                evalExactCandidates(vx, vy, segData, candSegs, candCount, exactTmp);
                sdf = exactTmp[0];
                const es = exactTmp[1];
                const et = exactTmp[2];
                rimVal = vertRim[es] + (vertRim[es + 1] - vertRim[es]) * et;
              } else {
                sdf = sLeft + (sRight - sLeft) * fx;
              }

              const cov = smoothstep(-0.62 * pxV, 0.62 * pxV, sdf);

              let wr = 0;
              let wg = 0;
              let wb = 0;

              if (cov > 0.0005) {
                const dIn = sdf > 0 ? sdf : 0;

                let ta = aRow + vx * acrossDx;
                ta = ta <= 0 ? 0 : (ta >= 1 ? lutMax : ta * lutMax);
                const ai = ta | 0;
                const af = ta - ai;
                const ao = ai * 4;
                const ao1 = ai < lutMax ? ao + 4 : ao;
                wr = acrossLut[ao] + (acrossLut[ao1] - acrossLut[ao]) * af;
                wg = acrossLut[ao + 1] + (acrossLut[ao1 + 1] - acrossLut[ao + 1]) * af;
                wb = acrossLut[ao + 2] + (acrossLut[ao1 + 2] - acrossLut[ao + 2]) * af;

                let tl = lRow + vx * alongDx;
                tl = tl <= 0 ? 0 : (tl >= 1 ? lutMax : tl * lutMax);
                const li = tl | 0;
                const lf = tl - li;
                const lo = li * 4;
                const lo1 = li < lutMax ? lo + 4 : lo;
                const al = alongLut[lo + 3] + (alongLut[lo1 + 3] - alongLut[lo + 3]) * lf;
                if (al > 0.0005) {
                  const lr = alongLut[lo] + (alongLut[lo1] - alongLut[lo]) * lf;
                  const lg = alongLut[lo + 1] + (alongLut[lo1 + 1] - alongLut[lo + 1]) * lf;
                  const lb = alongLut[lo + 2] + (alongLut[lo1 + 2] - alongLut[lo + 2]) * lf;
                  wr += (lr - wr) * al;
                  wg += (lg - wg) * al;
                  wb += (lb - wb) * al;
                }

                if (dIn < crestOuter) {
                  const ca = crestLut[lo + 3] + (crestLut[lo1 + 3] - crestLut[lo + 3]) * lf;
                  const aGlow = crestStrength * ca * sampleFalloff(GLOW_LUT, dIn * invCrestOuter);
                  if (aGlow > 0.0005) {
                    const cr = crestLut[lo] + (crestLut[lo1] - crestLut[lo]) * lf;
                    const cg = crestLut[lo + 1] + (crestLut[lo1 + 1] - crestLut[lo + 1]) * lf;
                    const cb = crestLut[lo + 2] + (crestLut[lo1 + 2] - crestLut[lo + 2]) * lf;
                    wr += (cr - wr) * aGlow;
                    wg += (cg - wg) * aGlow;
                    wb += (cb - wb) * aGlow;
                  }
                }

                // Soft silk halo and crisp analytically-antialiased thin sunlit crest edge.
                if (rimVal > 0.015 && rimFade > 0.01) {
                  const haloW = haloThickness * rimVal * 1.45;
                  if (haloW > 0.5 && dIn < haloW) {
                    const aHalo = haloAlpha * smoothstep(0.015, 0.14, rimVal) * sampleFalloff(HALO_LUT, dIn / haloW);
                    if (aHalo > 0.0005) {
                      wr += (rimRgb[0] - wr) * aHalo;
                      wg += (rimRgb[1] - wg) * aHalo;
                      wb += (rimRgb[2] - wb) * aHalo;
                    }
                  }
                  const coreW = coreThickness * Math.pow(rimVal, 0.85);
                  if (coreW > 0.04 && dIn < coreW + pxV * 1.5) {
                    const subPx = coreW * scale < 1 ? coreW * scale : 1;
                    const effW = coreW > pxV ? coreW : pxV;
                    const coreMask = smoothstep(effW + 0.55 * pxV, Math.max(0, effW - 0.55 * pxV), dIn);
                    const aCore = coreAlpha * subPx * coreMask;
                    if (aCore > 0.0005) {
                      wr += (rimRgb[0] - wr) * aCore;
                      wg += (rimRgb[1] - wg) * aCore;
                      wb += (rimRgb[2] - wb) * aCore;
                    }
                  }
                }

                if (tileFoldCount > 0) {
                  foldRgbTmp[0] = wr;
                  foldRgbTmp[1] = wg;
                  foldRgbTmp[2] = wb;
                  for (let f = 0; f < tileFoldCount; f += 1) {
                    applyFoldAtPixel(
                      tileFolds[f],
                      vx,
                      vy,
                      fx,
                      fy,
                      tileFoldMeta[f * 2],
                      tileFolds[f].fgw,
                      scale,
                      pxV,
                      foldRgbTmp,
                      tileFolds[f].candSegs,
                      tileFoldMeta[f * 2 + 1],
                      exactTmp
                    );
                  }
                  wr = foldRgbTmp[0];
                  wg = foldRgbTmp[1];
                  wb = foldRgbTmp[2];
                }
              }

              let aSh = 0;
              if (cov < 0.9995 && shadowStrength > 0.002) {
                const dOut = sdf < 0 ? -sdf : 0;
                const sdfShifted = sampleBilinearGrid(sdfGrid, gw, gh, vx - shOffX, vy - shOffY);
                const dSh = dOut * 0.72 + (sdfShifted < 0 ? -sdfShifted * 0.28 : 0);
                if (dSh < shadowOuter) {
                  aSh = shadowStrength * sampleFalloff(SHADOW_LUT, dSh * invShadowOuter);
                }
              }

              const invCov = 1 - cov;
              const emitR = cov * wr + invCov * aSh * sr;
              const emitG = cov * wg + invCov * aSh * sg;
              const emitB = cov * wb + invCov * aSh * sb;
              const nextRem = rem * invCov * (1 - aSh);

              const o3 = pIdx * 3;
              accRgb[o3] += rem * emitR;
              accRgb[o3 + 1] += rem * emitG;
              accRgb[o3 + 2] += rem * emitB;
              remAlpha[pIdx] = nextRem;
              if (nextRem > 0.0005) allOpaque = false;
            }
          }

          if (allOpaque) tileDone[tileIdx] = 1;
        }
      }
    }

    // Composite continuous float sky backdrop and radial dusk bloom into all remaining visible pixels.
    if (!(await slicer.maybeYield())) return false;

    const firstLayerT = layers.length > 1
      ? Math.min(layers[0].tBase, layers[1].tBase)
      : layers[0].tBase;
    const depthAxisX = -comp.sinA;
    const depthAxisY = comp.cosA;
    const skyStartT = -comp.spanT * 1.04;
    const horizonT = clamp(firstLayerT + comp.spanT * 0.26, skyStartT + 120, comp.spanT * 0.85);
    const skySpan = Math.max(1, horizonT - skyStartT);
    const skyDx = depthAxisX / skySpan;
    const skyDy = depthAxisY / skySpan;
    const skyBase = -(comp.halfW * skyDx + comp.halfH * skyDy) - skyStartT / skySpan;

    const bloomT = clamp(firstLayerT - comp.spanT * 0.08, -comp.spanT * 0.92, comp.spanT * 0.55);
    const bloomX = comp.halfW + comp.cosA * comp.bloomOffsetS + depthAxisX * bloomT;
    const bloomY = comp.halfH + comp.sinA * comp.bloomOffsetS + depthAxisY * bloomT;
    const bloomRadius = comp.refDim * 0.88;
    const invBloomRadius = 1 / Math.max(1, bloomRadius);
    const backdropLut = colorPlan.backdropLut;
    const bloomRgb = colorPlan.skyBloomRgb;
    const bloomR = bloomRgb[0];
    const bloomG = bloomRgb[1];
    const bloomB = bloomRgb[2];
    const lutMax = LUT_SIZE - 1;

    for (let ty = 0; ty < tilesY; ty += 1) {
      if ((ty & 31) === 0 && !(await slicer.maybeYield())) return false;
      const py0 = tilePxY[ty];
      const py1 = tilePxY[ty + 1];
      if (py0 >= py1) continue;
      const tileRowOff = ty * tilesX;

      for (let tx = 0; tx < tilesX; tx += 1) {
        if (tileDone[tileRowOff + tx]) continue;
        const px0 = tilePxX[tx];
        const px1 = tilePxX[tx + 1];

        for (let y = py0; y < py1; y += 1) {
          const vy = (y + 0.5) * invScale;
          const dyB = vy - bloomY;
          const dyBSq = dyB * dyB;
          const sRow = skyBase + vy * skyDy;
          const rowBase = y * width;

          for (let x = px0; x < px1; x += 1) {
            const pIdx = rowBase + x;
            const rem = remAlpha[pIdx];
            if (rem <= 0.0005) continue;

            const vx = (x + 0.5) * invScale;
            let ts = sRow + vx * skyDx;
            ts = ts <= 0 ? 0 : (ts >= 1 ? lutMax : ts * lutMax);
            const si = ts | 0;
            const sf = ts - si;
            const so = si * 4;
            const so1 = si < lutMax ? so + 4 : so;
            let br = backdropLut[so] + (backdropLut[so1] - backdropLut[so]) * sf;
            let bg = backdropLut[so + 1] + (backdropLut[so1 + 1] - backdropLut[so + 1]) * sf;
            let bb = backdropLut[so + 2] + (backdropLut[so1 + 2] - backdropLut[so + 2]) * sf;

            const dxB = vx - bloomX;
            const distNorm = Math.sqrt(dxB * dxB + dyBSq) * invBloomRadius;
            if (distNorm < 1) {
              const tB = 1 - distNorm;
              const aBloom = 0.40 * tB * tB * (0.45 + 0.55 * tB);
              br += (bloomR - br) * aBloom;
              bg += (bloomG - bg) * aBloom;
              bb += (bloomB - bb) * aBloom;
            }

            const o3 = pIdx * 3;
            accRgb[o3] += rem * br;
            accRgb[o3 + 1] += rem * bg;
            accRgb[o3 + 2] += rem * bb;
          }
        }
      }
    }

    // Single final 8-bit quantization pass with zero-mean monochrome triangular-PDF fine grain dither.
    if (!(await slicer.maybeYield())) return false;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    const img = ctx.createImageData(width, height);
    const out = img.data;

    const grainSeed = hashSeed(seed, 'gw-grain');
    const seedOffX = (grainSeed & 0xffff) | 0;
    const seedOffY = ((grainSeed >>> 16) & 0xffff) | 0;
    const seedMix = hashSeed(seed, 'gw-grain-mix') | 0;
    const grainAmp = 1.85;

    for (let y = 0; y < height; y += 1) {
      if ((y & 63) === 0 && !(await slicer.maybeYield())) return false;
      const ym = Math.imul(y + seedOffY, 0x165667b1) ^ seedMix;
      let o3 = y * width * 3;
      let o4 = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        let h = (Math.imul(x + seedOffX, 0x27d4eb2d) ^ ym) | 0;
        h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
        h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
        h ^= h >>> 16;

        const d = (((h & 255) + ((h >>> 8) & 255)) * INV_255 - 1) * grainAmp;

        const rf = accRgb[o3] + d;
        const gf = accRgb[o3 + 1] + d;
        const bf = accRgb[o3 + 2] + d;
        out[o4] = rf <= 0 ? 0 : (rf >= 255 ? 255 : (rf + 0.5) | 0);
        out[o4 + 1] = gf <= 0 ? 0 : (gf >= 255 ? 255 : (gf + 0.5) | 0);
        out[o4 + 2] = bf <= 0 ? 0 : (bf >= 255 ? 255 : (bf + 0.5) | 0);
        out[o4 + 3] = 255;
        o3 += 3;
        o4 += 4;
      }
    }

    if (!(await slicer.maybeYield())) return false;
    ctx.putImageData(img, 0, 0);

    return Boolean(await slicer.maybeYield());
  }

  engine.registerStyle('gradient-waves', {
    label: 'Gradient Waves',
    draw
  });
})();
