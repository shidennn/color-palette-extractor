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
    rgbToOklab,
    oklabToRgb,
    shiftOklabColor,
    mixOklabValues
  } = engine.core;

  const MAX_SLOTS = 30;
  const GRAD_LUT_SIZE = 64;
  const GRAD_LUT_MAX = GRAD_LUT_SIZE - 1;
  const FALLOFF_LUT_SIZE = 1024;
  const FALLOFF_LUT_MAX = FALLOFF_LUT_SIZE - 1;
  const TILE_SIZE = 16;
  const INV_255 = 1 / 255;
  const TWO_PI = Math.PI * 2;

  // Continuous 1024-entry float falloff LUTs avoid per-pixel Math.exp and prevent hard clipping edges.
  const SHADOW_LUT = new Float32Array(FALLOFF_LUT_SIZE);
  const INNER_GLOW_LUT = new Float32Array(FALLOFF_LUT_SIZE);
  const INNER_SHADE_LUT = new Float32Array(FALLOFF_LUT_SIZE);

  for (let i = 0; i < FALLOFF_LUT_SIZE; i += 1) {
    const u = i / FALLOFF_LUT_MAX;
    const cut = smoothstep(1.0, 0.72, u);
    SHADOW_LUT[i] = (
      0.38 * Math.exp(-Math.pow(u / 0.25, 1.55))
      + 0.62 * Math.exp(-Math.pow(u / 0.54, 2.0))
    ) * cut;
    // Soft cushion highlight peaks gently just inside the rim and dissolves smoothly toward the core.
    const rimRise = 0.72 + 0.28 * smoothstep(0.0, 0.16, u);
    INNER_GLOW_LUT[i] = rimRise * Math.exp(-Math.pow(u / 0.48, 1.75)) * smoothstep(1.0, 0.68, u);
    INNER_SHADE_LUT[i] = Math.exp(-Math.pow(u / 0.44, 1.85)) * smoothstep(1.0, 0.68, u);
  }

  function sampleLut(lut, u) {
    if (u <= 0) return lut[0];
    if (u >= 1) return 0;
    const pos = u * FALLOFF_LUT_MAX;
    const idx = pos | 0;
    return lut[idx] + (lut[idx + 1] - lut[idx]) * (pos - idx);
  }

  function lerpAngle(from, to, t) {
    let diff = (to - from) % TWO_PI;
    if (diff > Math.PI) diff -= TWO_PI;
    if (diff < -Math.PI) diff += TWO_PI;
    return from + diff * t;
  }

  function oklabDist(first, second) {
    const dL = first.L - second.L;
    const da = first.a - second.a;
    const db = first.b - second.b;
    return Math.sqrt(dL * dL + da * da + db * db);
  }

  function shiftOklabExact(color, deltaL, chromaScale = 1) {
    const shifted = shiftOklabColor(color, deltaL, chromaScale);
    return rgbToOklab(shifted.red, shifted.green, shifted.blue);
  }

  function clampBgColor(color) {
    if (color.L > 0.96) return shiftOklabExact(color, 0.96 - color.L, 1.0);
    if (color.L < 0.05) return shiftOklabExact(color, 0.05 - color.L, 1.0);
    return color;
  }

  function buildSingleColorTones(bgColor) {
    const roomUp = 0.955 - bgColor.L;
    const roomDown = bgColor.L - 0.055;
    const dir = roomUp >= roomDown ? 1 : -1;
    const mainRoom = dir > 0 ? roomUp : roomDown;
    const oppRoom = dir > 0 ? roomDown : roomUp;

    const deltas = [
      dir * Math.min(0.18, mainRoom * 0.44),
      oppRoom >= 0.20 ? -dir * Math.min(0.18, oppRoom * 0.72) : dir * Math.min(0.30, mainRoom * 0.62),
      dir * Math.min(0.32, mainRoom * 0.72),
      oppRoom >= 0.34 ? -dir * Math.min(0.31, oppRoom * 0.85) : dir * Math.min(0.45, mainRoom * 0.88),
      dir * Math.min(0.24, mainRoom * 0.54)
    ];
    const tones = [];
    for (let i = 0; i < deltas.length; i += 1) {
      const d = deltas[i];
      tones.push(shiftOklabExact(bgColor, d, d < 0 ? 1.03 : 0.96));
    }
    return tones;
  }

  function buildTwoColorSwatches(bgColor, secondary) {
    const roomUp = 0.955 - bgColor.L;
    const roomDown = bgColor.L - 0.055;
    const dir = roomUp >= roomDown ? 1 : -1;
    const mainRoom = dir > 0 ? roomUp : roomDown;
    const oppRoom = dir > 0 ? roomDown : roomUp;

    const bgTone1 = shiftOklabExact(bgColor, dir * Math.min(0.22, mainRoom * 0.48), dir < 0 ? 1.03 : 0.96);
    const bgTone2Delta = oppRoom >= 0.21
      ? -dir * Math.min(0.20, oppRoom * 0.74)
      : dir * Math.min(0.38, mainRoom * 0.78);
    const bgTone2 = shiftOklabExact(bgColor, bgTone2Delta, bgTone2Delta < 0 ? 1.03 : 0.95);

    const secUp = 0.955 - secondary.L;
    const secDown = secondary.L - 0.055;
    let secDir = secondary.L >= bgColor.L ? 1 : -1;
    if ((secDir > 0 && secUp < 0.12) || (secDir < 0 && secDown < 0.12)) {
      secDir = secUp >= secDown ? 1 : -1;
    }
    const secRoom = secDir > 0 ? secUp : secDown;
    let secTone1 = shiftOklabExact(secondary, secDir * Math.min(0.15, secRoom * 0.65), secDir < 0 ? 1.03 : 0.96);
    if (oklabDist(secTone1, bgColor) < 0.145) {
      const altDir = -secDir;
      const altRoom = altDir > 0 ? secUp : secDown;
      const alt = shiftOklabExact(secondary, altDir * Math.min(0.16, altRoom * 0.7), altDir < 0 ? 1.03 : 0.96);
      if (oklabDist(alt, bgColor) > oklabDist(secTone1, bgColor)) secTone1 = alt;
    }
    if (oklabDist(secTone1, bgTone1) < 0.06) {
      secTone1 = shiftOklabExact(secondary, dir * Math.min(0.30, mainRoom * 0.66), dir < 0 ? 1.03 : 0.95);
    }

    return [secondary, bgTone1, secTone1, bgTone2];
  }

  function moveColorAwayFromBg(color, bgColor, dir, minDist) {
    let best = color;
    let bestDist = oklabDist(color, bgColor);
    const startL = color.L;
    for (let step = 1; step <= 85; step += 1) {
      const targetL = startL + dir * step * 0.011;
      if (targetL < 0.045 || targetL > 0.96) break;
      const candidate = shiftOklabExact(color, targetL - startL, 1.0);
      const dist = oklabDist(candidate, bgColor);
      if (dist > bestDist) {
        best = candidate;
        bestDist = dist;
      }
      if (dist >= minDist) return candidate;
    }
    return best;
  }

  function adjustSwatchesForContrast(rawSwatches, bgColor, minDist) {
    const count = rawSwatches.length;
    const result = new Array(count);
    const placed = [];
    const needsMove = [];

    const roomUp = 0.96 - bgColor.L;
    const roomDown = bgColor.L - 0.045;
    const mainDir = roomUp >= roomDown ? 1 : -1;

    for (let i = 0; i < count; i += 1) {
      const item = rawSwatches[i];
      if (oklabDist(item, bgColor) >= minDist) {
        result[i] = item;
        placed.push({ index: i, color: item });
      } else {
        const oppDir = -mainDir;
        const oppRoom = oppDir > 0 ? roomUp : roomDown;
        const diffL = item.L - bgColor.L;
        const dir = (diffL * oppDir > 0.025 && oppRoom >= minDist + 0.10) ? oppDir : mainDir;
        needsMove.push({ index: i, raw: item, dir });
      }
    }

    if (needsMove.length === 0) return result;

    needsMove.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir === mainDir ? -1 : 1;
      return a.dir > 0 ? (a.raw.L - b.raw.L) : (b.raw.L - a.raw.L);
    });

    for (let m = 0; m < needsMove.length; m += 1) {
      const entry = needsMove[m];
      const orig = entry.raw;
      let dir = entry.dir;

      let candidate = moveColorAwayFromBg(orig, bgColor, dir, minDist);
      if (oklabDist(candidate, bgColor) < minDist) {
        const alt = moveColorAwayFromBg(orig, bgColor, -dir, minDist);
        if (oklabDist(alt, bgColor) > oklabDist(candidate, bgColor)) {
          candidate = alt;
          dir = -dir;
        }
      }

      const tooCloseToPlaced = testColor => {
        for (let p = 0; p < placed.length; p += 1) {
          const other = placed[p];
          const origDist = oklabDist(orig, rawSwatches[other.index]);
          if (origDist <= 0.01) continue;
          const reqSep = clamp(origDist * 0.9, 0.055, 0.09);
          if (oklabDist(testColor, other.color) < reqSep) return true;
        }
        return false;
      };

      if (tooCloseToPlaced(candidate)) {
        let separated = null;
        for (let pass = 0; pass < 2 && !separated; pass += 1) {
          const searchDir = pass === 0 ? dir : -dir;
          const baseL = pass === 0 ? candidate.L : bgColor.L + searchDir * minDist;
          for (let step = pass === 0 ? 1 : 0; step <= 48; step += 1) {
            const targetL = baseL + searchDir * step * 0.014;
            if (targetL < 0.045 || targetL > 0.96) break;
            const test = shiftOklabExact(orig, targetL - orig.L, 1.0);
            if (oklabDist(test, bgColor) >= minDist && !tooCloseToPlaced(test)) {
              separated = test;
              break;
            }
          }
        }
        if (separated) {
          candidate = separated;
        }
      }

      result[entry.index] = candidate;
      placed.push({ index: entry.index, color: candidate });
    }

    return result;
  }

  function areNearComplementary(first, second) {
    return first.C > 0.045
      && second.C > 0.045
      && (first.a * second.a + first.b * second.b) < -0.004;
  }

  function colorHarmonyScore(first, second) {
    const chromaNorm = Math.max(0.012, first.C * second.C);
    const cosHue = (first.a * second.a + first.b * second.b) / chromaNorm;
    const dL = Math.abs(first.L - second.L);
    const compPenalty = areNearComplementary(first, second) ? -1.6 : 0;
    return cosHue * 0.95 - Math.abs(dL - 0.14) * 0.55 + compPenalty;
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

  // Float sRGB conversion from OKLab preserves smooth fractional precision inside gradient LUTs.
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
        const cbv = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
        if (cr >= 0 && cr <= 1 && cg >= 0 && cg <= 1 && cbv >= 0 && cbv <= 1) {
          low = mid;
          r = cr;
          g = cg;
          b = cbv;
        } else {
          high = mid;
        }
      }
      if (low === 0) {
        lC = targetL;
        l = lC * lC * lC;
        r = l;
        g = l;
        b = l;
      }
    }

    const rc = clamp(r, 0, 1);
    const gc = clamp(g, 0, 1);
    const bc = clamp(b, 0, 1);
    out[offset] = (rc <= 0.0031308 ? 12.92 * rc : 1.055 * Math.pow(rc, 1 / 2.4) - 0.055) * 255;
    out[offset + 1] = (gc <= 0.0031308 ? 12.92 * gc : 1.055 * Math.pow(gc, 1 / 2.4) - 0.055) * 255;
    out[offset + 2] = (bc <= 0.0031308 ? 12.92 * bc : 1.055 * Math.pow(bc, 1 / 2.4) - 0.055) * 255;
  }

  function buildGradientLut(topColor, midColor, botColor) {
    const lut = new Float32Array(GRAD_LUT_SIZE * 3);
    for (let i = 0; i < GRAD_LUT_SIZE; i += 1) {
      const t = i / GRAD_LUT_MAX;
      let mixed;
      if (t <= 0.5) {
        mixed = mixOklabValues(topColor, midColor, t * 2);
      } else {
        mixed = mixOklabValues(midColor, botColor, (t - 0.5) * 2);
      }
      oklabToSrgbFloat(mixed.L, mixed.a, mixed.b, lut, i * 3);
    }
    return lut;
  }

  function buildColorPlan(palette) {
    const entries = palette.entries;
    const entryCount = entries.length;
    const bgColor = clampBgColor(entries[0]);

    const rawSwatches = [];
    const rawWeights = [];
    let requiredCount = 0;

    if (entryCount === 1) {
      const tones = buildSingleColorTones(bgColor);
      const weights = [1.0, 0.72, 0.56, 0.42, 0.34];
      for (let i = 0; i < tones.length; i += 1) {
        rawSwatches.push(tones[i]);
        rawWeights.push(weights[i]);
      }
    } else if (entryCount === 2) {
      const twoSwatches = buildTwoColorSwatches(bgColor, entries[1]);
      const weights = [1.0, 0.58, 0.42, 0.30];
      for (let i = 0; i < twoSwatches.length; i += 1) {
        rawSwatches.push(twoSwatches[i]);
        rawWeights.push(weights[i]);
      }
      requiredCount = twoSwatches.length;
    } else {
      const shapeCount = entryCount - 1;
      const decay = shapeCount <= 3 ? 0.68 : 0.76;
      for (let i = 1; i < entryCount; i += 1) {
        rawSwatches.push(entries[i]);
        rawWeights.push(Math.pow(decay, i - 1));
      }
      requiredCount = shapeCount;
    }

    const minContrast = 0.145;
    const swatches = adjustSwatchesForContrast(rawSwatches, bgColor, minContrast);

    const swatchCdf = new Float32Array(rawWeights.length);
    let totalW = 0;
    for (let i = 0; i < rawWeights.length; i += 1) totalW += rawWeights[i];
    let runW = 0;
    for (let i = 0; i < rawWeights.length; i += 1) {
      runW += rawWeights[i] / totalW;
      swatchCdf[i] = runW;
    }
    swatchCdf[swatchCdf.length - 1] = 1;

    function pickWeightedSwatchIndex(roll) {
      for (let i = 0; i < swatchCdf.length; i += 1) {
        if (roll <= swatchCdf[i]) return i;
      }
      return swatchCdf.length - 1;
    }

    // Find the best harmonious partner swatch for smooth metaball bridges and gradients (avoids muddy greys).
    function findHarmoniousPartner(baseIndex, preferDifferent) {
      const base = swatches[baseIndex];
      let bestIdx = baseIndex;
      let bestScore = -Infinity;
      for (let i = 0; i < swatches.length; i += 1) {
        if (preferDifferent && i === baseIndex && swatches.length > 1) continue;
        const score = colorHarmonyScore(base, swatches[i]);
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      return { index: bestIdx, score: bestScore };
    }

    const bgLightT = smoothstep(0.15, 0.85, bgColor.L);
    const bgGlow = shiftOklabExact(bgColor, lerp(0.020, 0.013, bgLightT), 0.97);
    const bgEdge = shiftOklabExact(bgColor, lerp(-0.015, -0.020, bgLightT), 0.98);

    // Soft ground-tinted shadow adapts smoothly across dark, saturated mid-tone, and light grounds.
    const shadowDrop = lerp(0.055, 0.28, smoothstep(0.08, 0.85, bgColor.L));
    const shadowChromaScale = lerp(0.85, 0.78, bgLightT);
    const shadowBase = shiftOklabExact(bgColor, -shadowDrop, shadowChromaScale);
    const shadowRgb = new Float32Array(3);
    oklabToSrgbFloat(shadowBase.L, shadowBase.a, shadowBase.b, shadowRgb, 0);

    // Translucent glass uses subtle vellum-glaze only on pale low-chroma grounds and soft lift on dark grounds.
    const glassGlazeWeight = 0.15 * smoothstep(0.58, 0.88, bgColor.L) * (1 - smoothstep(0.05, 0.14, bgColor.C));
    const glassLiftWeight = 0.10 * (1 - smoothstep(0.18, 0.55, bgColor.L));

    const bgGlowRgb = new Float32Array(3);
    const bgBaseRgb = new Float32Array(3);
    const bgEdgeRgb = new Float32Array(3);
    oklabToSrgbFloat(bgGlow.L, bgGlow.a, bgGlow.b, bgGlowRgb, 0);
    oklabToSrgbFloat(bgColor.L, bgColor.a, bgColor.b, bgBaseRgb, 0);
    oklabToSrgbFloat(bgEdge.L, bgEdge.a, bgEdge.b, bgEdgeRgb, 0);

    return {
      bgColor,
      bgLightT,
      bgGlowRgb,
      bgBaseRgb,
      bgEdgeRgb,
      shadowBase,
      shadowRgb,
      glassGlazeWeight,
      glassLiftWeight,
      swatches,
      requiredCount,
      pickWeightedSwatchIndex,
      findHarmoniousPartner
    };
  }

  function createCurrentField(virtualW, virtualH, seed) {
    const rng = createRng(hashSeed(seed, 'blobs-current'));
    const noiseA = createSimplex2D(rng);

    const archetype = Math.floor(rng() * 4);
    const flipX = rng() < 0.5 ? 1 : -1;
    const flipY = rng() < 0.5 ? 1 : -1;
    const isPortrait = virtualH > virtualW * 1.05;

    const halfW = virtualW * 0.5;
    const halfH = virtualH * 0.5;
    const refDim = Math.sqrt(virtualW * virtualH);
    const invRef = 1 / refDim;

    // Base sweep direction adapts smoothly to aspect ratio so portrait and landscape both flow naturally.
    let baseAngle = isPortrait
      ? (Math.PI * 0.5 + (rng() - 0.5) * 0.72)
      : ((rng() - 0.5) * 0.78);
    if (flipX < 0) baseAngle = Math.PI - baseAngle;
    if (flipY < 0) baseAngle = -baseAngle;

    const cosA = Math.cos(baseAngle);
    const sinA = Math.sin(baseAngle);
    const waveFreq = 1.45 + rng() * 0.65;
    const waveAmp = 0.22 + rng() * 0.14;
    const wavePhase = rng() * TWO_PI;
    const arcSide = rng() < 0.5 ? 1 : -1;
    const arcRadius = 1.35 + rng() * 0.45;
    const arcCenterU = -sinA * arcSide * arcRadius;
    const arcCenterV = cosA * arcSide * arcRadius;
    const noiseOx = (rng() - 0.5) * 32;
    const noiseOy = (rng() - 0.5) * 32;

    // Cohesive soft studio key light from upper-left or upper-right across the entire artwork.
    const lightAngle = (-Math.PI * 0.72) + (rng() < 0.5 ? 0 : Math.PI * 0.44) + (rng() - 0.5) * 0.28;
    const lightX = Math.cos(lightAngle);
    const lightY = Math.sin(lightAngle);

    // Off-center calm clearing preserves deliberate open negative space even at max complexity.
    const calmAngle = baseAngle + (rng() < 0.5 ? 1 : -1) * (Math.PI * 0.48 + (rng() - 0.5) * 0.25);
    const calmDistX = virtualW * (0.24 + rng() * 0.12);
    const calmDistY = virtualH * (0.22 + rng() * 0.12);
    const calmX = clamp(halfW + Math.cos(calmAngle) * calmDistX, virtualW * 0.16, virtualW * 0.84);
    const calmY = clamp(halfH + Math.sin(calmAngle) * calmDistY, virtualH * 0.16, virtualH * 0.84);
    const calmRx = refDim * (0.175 + rng() * 0.045);
    const calmRy = refDim * (0.145 + rng() * 0.038);

    const glowX = clamp(halfW + lightX * virtualW * 0.28, virtualW * 0.12, virtualW * 0.88);
    const glowY = clamp(halfH + lightY * virtualH * 0.28, virtualH * 0.12, virtualH * 0.88);

    function sampleAngle(px, py) {
      const u = (px - halfW) * invRef;
      const v = (py - halfH) * invRef;
      const rx = u * cosA + v * sinA;
      let angle;
      if (archetype === 1) {
        const du = u - arcCenterU;
        const dv = v - arcCenterV;
        angle = Math.atan2(dv, du) + arcSide * (Math.PI * 0.5);
      } else {
        const slope = waveAmp * waveFreq * Math.cos(rx * waveFreq + wavePhase);
        angle = baseAngle + Math.atan(slope);
      }
      const drift = noiseA(u * 0.85 + noiseOx, v * 0.85 + noiseOy) * 0.24;
      return angle + drift;
    }

    function evalCalmStrength(px, py) {
      const dx = (px - calmX) / calmRx;
      const dy = (py - calmY) / calmRy;
      const dSq = dx * dx + dy * dy;
      return Math.exp(-dSq * 1.25);
    }

    return {
      archetype,
      flipX,
      flipY,
      halfW,
      halfH,
      refDim,
      lightX,
      lightY,
      glowX,
      glowY,
      sampleAngle,
      evalCalmStrength
    };
  }

  function createHarmonicSpec(rng, lobeBias) {
    const a2 = (0.065 + rng() * 0.055) * lobeBias;
    const a3 = (0.048 + rng() * 0.048) * lobeBias;
    const a4 = (0.024 + rng() * 0.028) * lobeBias;
    const a5 = (0.008 + rng() * 0.014) * lobeBias;
    // Cap total harmonic sum <= 0.21 so the polar contour stays strictly plump and smooth everywhere.
    const total = a2 + a3 + a4 + a5;
    const scale = total > 0.21 ? 0.21 / total : 1;
    const p2 = rng() * TWO_PI;
    const p3 = rng() * TWO_PI;
    const p4 = rng() * TWO_PI;
    const p5 = rng() * TWO_PI;
    return {
      c2: a2 * scale * Math.cos(p2),
      s2: -a2 * scale * Math.sin(p2),
      c3: a3 * scale * Math.cos(p3),
      s3: -a3 * scale * Math.sin(p3),
      c4: a4 * scale * Math.cos(p4),
      s4: -a4 * scale * Math.sin(p4),
      c5: a5 * scale * Math.cos(p5),
      s5: -a5 * scale * Math.sin(p5),
      maxSum: (a2 + a3 + a4 + a5) * scale
    };
  }

  function createSubLobeBlueprints(rng, count) {
    const lobes = [];
    const baseAngle = rng() * TWO_PI;
    for (let i = 0; i < count; i += 1) {
      const sep = count === 2 ? (Math.PI * (0.72 + rng() * 0.56)) : 0;
      lobes.push({
        localAngle: baseAngle + i * sep,
        offFrac: 0.48 + rng() * 0.28,
        radFrac: 0.48 + rng() * 0.20,
        aspect: 1.04 + rng() * 0.22,
        tilt: (rng() - 0.5) * 0.8
      });
    }
    return lobes;
  }

  function buildMasterCatalog(virtualW, virtualH, current, colorPlan, seed) {
    const layoutRng = createRng(hashSeed(seed, 'blobs-layout'));
    const shapeRng = createRng(hashSeed(seed, 'blobs-shape'));
    const colorRng = createRng(hashSeed(seed, 'blobs-color'));

    const { refDim, flipX, flipY, archetype } = current;
    const swatches = colorPlan.swatches;
    const swatchCount = swatches.length;
    const requiredCount = colorPlan.requiredCount;

    // Map normalized focal coordinates with archetype-specific symmetry flips for clear seed variety.
    function placeNorm(nx, ny) {
      const fx = flipX > 0 ? nx : 1 - nx;
      const fy = flipY > 0 ? ny : 1 - ny;
      return { x: fx * virtualW, y: fy * virtualH };
    }

    const clusters = [];
    const slots = [];

    function addCluster(kind, zOrder, shadowElev, contourCount) {
      const id = clusters.length;
      clusters.push({
        id,
        kind, // 'solid' | 'glass' | 'outline'
        zOrder,
        shadowElev,
        contourCount,
        memberIndices: []
      });
      return id;
    }

    // Reserve dominant cropped anchors based on archetype so every composition opens with bold massing.
    let anchorSpecs;
    if (archetype === 0) {
      anchorSpecs = [
        { nx: 0.08 + layoutRng() * 0.10, ny: 0.78 + layoutRng() * 0.14, r: refDim * (0.255 + layoutRng() * 0.045) },
        { nx: 0.86 + layoutRng() * 0.10, ny: 0.16 + layoutRng() * 0.14, r: refDim * (0.205 + layoutRng() * 0.042) }
      ];
    } else if (archetype === 1) {
      anchorSpecs = [
        { nx: 0.12 + layoutRng() * 0.12, ny: 0.84 + layoutRng() * 0.11, r: refDim * (0.265 + layoutRng() * 0.045) },
        { nx: 0.88 + layoutRng() * 0.09, ny: 0.62 + layoutRng() * 0.18, r: refDim * (0.195 + layoutRng() * 0.042) }
      ];
    } else if (archetype === 2) {
      anchorSpecs = [
        { nx: 0.07 + layoutRng() * 0.11, ny: 0.44 + layoutRng() * 0.16, r: refDim * (0.275 + layoutRng() * 0.045) },
        { nx: 0.76 + layoutRng() * 0.14, ny: 0.80 + layoutRng() * 0.14, r: refDim * (0.185 + layoutRng() * 0.040) }
      ];
    } else {
      anchorSpecs = [
        { nx: 0.14 + layoutRng() * 0.12, ny: 0.12 + layoutRng() * 0.12, r: refDim * (0.245 + layoutRng() * 0.045) },
        { nx: 0.84 + layoutRng() * 0.12, ny: 0.84 + layoutRng() * 0.12, r: refDim * (0.215 + layoutRng() * 0.042) }
      ];
    }

    function createSlot(params) {
      const idx = slots.length;
      const harmBias = params.tier === 'satellite' ? 0.68 : (params.tier === 'dominant' ? 0.95 : 1.05);
      const lobeCount = params.tier === 'satellite'
        ? (shapeRng() < 0.35 ? 1 : 0)
        : (params.tier === 'dominant' ? 2 : (shapeRng() < 0.62 ? 2 : 1));
      const slot = {
        index: idx,
        clusterId: params.clusterId,
        tier: params.tier,
        parentSlot: params.parentSlot !== undefined ? params.parentSlot : -1,
        restX: params.x,
        restY: params.y,
        baseRadius: params.r,
        restAngle: shapeRng() * TWO_PI,
        restAspect: 1.03 + shapeRng() * (params.tier === 'dominant' ? 0.16 : 0.19),
        flowStretch: params.tier === 'dominant'
          ? (1.36 + shapeRng() * 0.28)
          : (params.tier === 'satellite' ? (1.58 + shapeRng() * 0.52) : (1.52 + shapeRng() * 0.48)),
        bendSign: shapeRng() < 0.5 ? -1 : 1,
        bendAmp: (0.08 + shapeRng() * 0.13) * (params.tier === 'satellite' ? 0.7 : 1),
        harmonics: createHarmonicSpec(shapeRng, harmBias),
        subLobes: createSubLobeBlueprints(shapeRng, lobeCount),
        pairRestAngle: params.pairRestAngle !== undefined ? params.pairRestAngle : shapeRng() * TWO_PI,
        pairSide: params.pairSide !== undefined ? params.pairSide : (shapeRng() < 0.5 ? 1 : -1),
        pairCrossFrac: (shapeRng() - 0.5) * 0.46,
        pairSepRest: 1.24 + shapeRng() * 0.18,
        pairSepFlow: 0.74 + shapeRng() * 0.20,
        gradTilt: (shapeRng() - 0.5) * 0.42,
        toneShift: (shapeRng() - 0.5) * 0.045,
        swatchIndex: params.swatchIndex,
        secondarySwatch: params.secondarySwatch !== undefined ? params.secondarySwatch : -1,
        glassAlpha: 0.58 + shapeRng() * 0.13
      };
      slots.push(slot);
      clusters[params.clusterId].memberIndices.push(idx);
      return idx;
    }

    // Slot 0 & 1: Dominant cropped anchors (always visible).
    const p0 = placeNorm(anchorSpecs[0].nx, anchorSpecs[0].ny);
    const p1 = placeNorm(anchorSpecs[1].nx, anchorSpecs[1].ny);

    const anchor0Contour = shapeRng() < 0.42 ? 1 : 0;
    const anchor1Contour = anchor0Contour === 0 && shapeRng() < 0.45 ? 1 : 0;
    const cAnchor0 = addCluster('solid', 10, 0.42, anchor0Contour);
    const cAnchor1 = addCluster('solid', 14, 0.48, anchor1Contour);

    const slot0Idx = createSlot({
      clusterId: cAnchor0,
      tier: 'dominant',
      x: p0.x,
      y: p0.y,
      r: anchorSpecs[0].r,
      swatchIndex: 0
    });

    const slot1Idx = createSlot({
      clusterId: cAnchor1,
      tier: 'dominant',
      x: p1.x,
      y: p1.y,
      r: anchorSpecs[1].r,
      swatchIndex: swatchCount > 1 ? 1 : 0
    });

    // Track placed independent positions for balanced spacing & deliberate overlaps.
    const placedCenters = [
      { x: p0.x, y: p0.y, r: anchorSpecs[0].r },
      { x: p1.x, y: p1.y, r: anchorSpecs[1].r }
    ];

    // Pick a focal point deliberately overlapping or bridging between the two dominant anchors.
    function findBalancedPoint(r, preferOverlap, allowCalmRim) {
      let bestX = virtualW * 0.5;
      let bestY = virtualH * 0.5;
      let bestScore = -Infinity;
      const padX = Math.min(virtualW * 0.11, r * 0.42);
      const padY = Math.min(virtualH * 0.11, r * 0.42);

      for (let attempt = 0; attempt < 26; attempt += 1) {
        const cx = padX + layoutRng() * (virtualW - padX * 2);
        const cy = padY + layoutRng() * (virtualH - padY * 2);
        const calm = current.evalCalmStrength(cx, cy);
        if (calm > (allowCalmRim ? 0.58 : 0.34)) continue;

        let minRatio = Infinity;
        let overlapBonus = 0;
        for (let k = 0; k < placedCenters.length; k += 1) {
          const other = placedCenters[k];
          const dist = Math.hypot(cx - other.x, cy - other.y);
          const sumR = r + other.r;
          const ratio = dist / sumR;
          if (ratio < minRatio) minRatio = ratio;
          if (preferOverlap && ratio >= 0.48 && ratio <= 0.92) {
            overlapBonus += 0.65;
          }
        }

        // Reject deeply buried piles while rewarding deliberate 20-45% overlaps or clean floating gaps.
        let score = -calm * 2.2 + overlapBonus;
        if (minRatio < 0.46) {
          score -= (0.46 - minRatio) * 6.0;
        } else if (preferOverlap) {
          score += 1.0 - Math.abs(minRatio - 0.72) * 1.4;
        } else {
          score += 1.0 - Math.abs(minRatio - 1.08) * 0.9;
        }

        // Mild preference for staying along the sweeping compositional diagonal between anchors.
        const midX = (p0.x + p1.x) * 0.5;
        const midY = (p0.y + p1.y) * 0.5;
        const distMid = Math.hypot(cx - midX, cy - midY) / refDim;
        score -= distMid * 0.35;

        if (score > bestScore) {
          bestScore = score;
          bestX = cx;
          bestY = cy;
        }
      }
      return { x: bestX, y: bestY };
    }

    // Slot 2: Hero medium focal form paired with a harmonious anchor so even at complexity=0, flow melts forms cleanly.
    const heroR = refDim * (0.118 + layoutRng() * 0.032);
    const preferredAnchorIdx = layoutRng() < 0.5 ? slot0Idx : slot1Idx;
    const heroParentSlot = preferredAnchorIdx;
    let slot2Color = swatchCount > 2 ? 2 : colorPlan.findHarmoniousPartner(slots[heroParentSlot].swatchIndex, false).index;
    let deferredContrastColor = -1;

    if (areNearComplementary(swatches[slot2Color], swatches[slots[heroParentSlot].swatchIndex])) {
      deferredContrastColor = slot2Color;
      slot2Color = colorPlan.findHarmoniousPartner(slots[heroParentSlot].swatchIndex, false).index;
    }

    const heroParent = slots[heroParentSlot];
    const heroDirToCenter = Math.atan2(virtualH * 0.5 - heroParent.restY, virtualW * 0.5 - heroParent.restX)
      + (layoutRng() - 0.5) * 0.55;
    const heroInitDist = (heroParent.baseRadius + heroR) * 1.24;
    const heroX = clamp(heroParent.restX + Math.cos(heroDirToCenter) * heroInitDist, virtualW * 0.16, virtualW * 0.84);
    const heroY = clamp(heroParent.restY + Math.sin(heroDirToCenter) * heroInitDist, virtualH * 0.16, virtualH * 0.84);

    createSlot({
      clusterId: heroParent.clusterId,
      tier: 'medium',
      parentSlot: heroParentSlot,
      x: heroX,
      y: heroY,
      r: heroR,
      pairRestAngle: heroDirToCenter,
      pairSide: Math.cos(heroDirToCenter - current.sampleAngle(heroParent.restX, heroParent.restY)) >= 0 ? 1 : -1,
      swatchIndex: slot2Color
    });
    placedCenters.push({ x: heroX, y: heroY, r: heroR });

    // Slot 3: Signature Translucent Glass overlap (always visible so every complexity level shows glass depth).
    const glass0R = refDim * (0.102 + layoutRng() * 0.030);
    const otherAnchor = heroParentSlot === slot0Idx ? slots[slot1Idx] : slots[slot0Idx];
    const gAngle = Math.atan2(virtualH * 0.5 - otherAnchor.restY, virtualW * 0.5 - otherAnchor.restX)
      + (layoutRng() - 0.5) * 0.72;
    const gDist = (otherAnchor.baseRadius + glass0R) * 0.66;
    const g0x = clamp(otherAnchor.restX + Math.cos(gAngle) * gDist, virtualW * 0.14, virtualW * 0.86);
    const g0y = clamp(otherAnchor.restY + Math.sin(gAngle) * gDist, virtualH * 0.14, virtualH * 0.86);
    const cGlass0 = addCluster('glass', 52, 0.72, 0);
    const slot3Color = deferredContrastColor >= 0
      ? deferredContrastColor
      : (swatchCount > 3 ? 3 : (swatchCount > 1 ? (otherAnchor.swatchIndex === 0 ? 1 : 0) : 2));
    createSlot({
      clusterId: cGlass0,
      tier: 'medium',
      x: g0x,
      y: g0y,
      r: glass0R,
      swatchIndex: slot3Color
    });
    placedCenters.push({ x: g0x, y: g0y, r: glass0R });

    // Track how many times each palette color is assigned so every single color in 1..12 palettes is visible.
    const usedCounts = new Int32Array(swatchCount);
    for (let i = 0; i < slots.length; i += 1) {
      usedCounts[slots[i].swatchIndex] += 1;
    }

    function pickNextColor(preferBaseIdx, requireHarmony) {
      // First ensure every required shape swatch gets its own dedicated shape.
      for (let i = 0; i < requiredCount; i += 1) {
        if (usedCounts[i] === 0) {
          if (!requireHarmony || !areNearComplementary(swatches[i], swatches[preferBaseIdx])) {
            usedCounts[i] += 1;
            return i;
          }
        }
      }
      if (requireHarmony && preferBaseIdx >= 0) {
        const roll = colorRng();
        if (roll < 0.42) {
          usedCounts[preferBaseIdx] += 1;
          return preferBaseIdx;
        }
        const partner = colorPlan.findHarmoniousPartner(preferBaseIdx, true);
        if (partner.score > -0.35) {
          usedCounts[partner.index] += 1;
          return partner.index;
        }
        usedCounts[preferBaseIdx] += 1;
        return preferBaseIdx;
      }
      const chosen = colorPlan.pickWeightedSwatchIndex(colorRng());
      usedCounts[chosen] += 1;
      return chosen;
    }

    // Slots 4..15: Medium forms, metaball families, translucent glass overlays, and occasional thin outlines.
    const mediumClusterLeaders = [];
    let outlineCount = 0;
    let contourClusters = anchor0Contour + anchor1Contour;

    for (let slotNum = 4; slotNum < 16; slotNum += 1) {
      const isMetaballChild = (slotNum === 5 || slotNum === 8 || slotNum === 11 || slotNum === 14)
        && mediumClusterLeaders.length > 0;

      if (isMetaballChild) {
        const parentSlotIdx = mediumClusterLeaders[mediumClusterLeaders.length - 1];
        const parent = slots[parentSlotIdx];
        const parentCluster = clusters[parent.clusterId];
        if (parentCluster.memberIndices.length < 3) {
          const childR = parent.baseRadius * (0.58 + layoutRng() * 0.28);
          const flowAng = current.sampleAngle(parent.restX, parent.restY);
          const side = (parentCluster.memberIndices.length % 2 === 1) ? 1 : -1;
          const restAng = flowAng + (side > 0 ? 0 : Math.PI) + (layoutRng() - 0.5) * 1.15;
          const sep = (parent.baseRadius + childR) * 1.24;
          const cx = clamp(parent.restX + Math.cos(restAng) * sep, virtualW * 0.08, virtualW * 0.92);
          const cy = clamp(parent.restY + Math.sin(restAng) * sep, virtualH * 0.08, virtualH * 0.92);
          const childColor = pickNextColor(parent.swatchIndex, true);
          createSlot({
            clusterId: parent.clusterId,
            tier: 'medium',
            parentSlot: parentSlotIdx,
            x: cx,
            y: cy,
            r: childR,
            pairRestAngle: restAng,
            pairSide: side,
            swatchIndex: childColor
          });
          placedCenters.push({ x: cx, y: cy, r: childR });
          continue;
        }
      }

      const r = refDim * lerp(0.105, 0.062, (slotNum - 4) / 12) * (0.86 + layoutRng() * 0.28);
      const isOutline = (slotNum === 7 || (slotNum === 13 && outlineCount < 2)) && outlineCount < 2 && shapeRng() < 0.72;
      const isGlass = !isOutline && (slotNum === 9 || slotNum === 12 || shapeRng() < 0.22);
      const kind = isOutline ? 'outline' : (isGlass ? 'glass' : 'solid');
      if (isOutline) outlineCount += 1;

      const pos = findBalancedPoint(r, isGlass || isOutline, false);
      const zOrder = kind === 'solid'
        ? (22 + (slotNum - 4) * 2.2)
        : (kind === 'glass' ? (54 + (slotNum - 4) * 1.8) : (72 + outlineCount * 4));
      const contour = kind === 'solid' && contourClusters < 3 && shapeRng() < 0.28
        ? (shapeRng() < 0.35 ? 2 : 1)
        : 0;
      if (contour > 0) contourClusters += 1;

      const clusterId = addCluster(kind, zOrder, kind === 'outline' ? 0.52 : (0.55 + (slotNum % 4) * 0.08), contour);
      const colIdx = pickNextColor(-1, false);
      const newIdx = createSlot({
        clusterId,
        tier: 'medium',
        x: pos.x,
        y: pos.y,
        r,
        swatchIndex: colIdx
      });
      placedCenters.push({ x: pos.x, y: pos.y, r });
      if (kind !== 'outline') {
        mediumClusterLeaders.push(newIdx);
      }
    }

    // Slots 16..29: Small tactile satellites — some orbiting independently, some budding from medium forms.
    for (let slotNum = 16; slotNum < MAX_SLOTS; slotNum += 1) {
      const r = refDim * lerp(0.044, 0.019, (slotNum - 16) / 14) * (0.82 + layoutRng() * 0.36);
      const isBudding = (slotNum === 17 || slotNum === 21 || slotNum === 25) && mediumClusterLeaders.length > 0;

      if (isBudding) {
        const parentSlotIdx = mediumClusterLeaders[(slotNum * 3) % mediumClusterLeaders.length];
        const parent = slots[parentSlotIdx];
        const parentCluster = clusters[parent.clusterId];
        if (parentCluster.memberIndices.length < 3) {
          const flowAng = current.sampleAngle(parent.restX, parent.restY);
          const side = layoutRng() < 0.5 ? 1 : -1;
          const restAng = flowAng + (side > 0 ? 0 : Math.PI) + (layoutRng() - 0.5) * 1.1;
          const sep = (parent.baseRadius + r) * 1.32;
          const cx = clamp(parent.restX + Math.cos(restAng) * sep, virtualW * 0.06, virtualW * 0.94);
          const cy = clamp(parent.restY + Math.sin(restAng) * sep, virtualH * 0.06, virtualH * 0.94);
          const colIdx = pickNextColor(parent.swatchIndex, true);
          createSlot({
            clusterId: parent.clusterId,
            tier: 'satellite',
            parentSlot: parentSlotIdx,
            x: cx,
            y: cy,
            r,
            pairRestAngle: restAng,
            pairSide: side,
            swatchIndex: colIdx
          });
          placedCenters.push({ x: cx, y: cy, r });
          continue;
        }
      }

      const allowCalmRim = slotNum === 18 || slotNum === 24;
      const pos = findBalancedPoint(r, false, allowCalmRim);
      const isGlass = shapeRng() < 0.20;
      const kind = isGlass ? 'glass' : 'solid';
      const zOrder = isGlass ? (66 + (slotNum - 16) * 0.7) : (78 + (slotNum - 16) * 0.8);
      const clusterId = addCluster(kind, zOrder, 0.36 + (slotNum % 3) * 0.06, 0);
      const colIdx = pickNextColor(-1, false);
      createSlot({
        clusterId,
        tier: 'satellite',
        x: pos.x,
        y: pos.y,
        r,
        swatchIndex: colIdx
      });
      placedCenters.push({ x: pos.x, y: pos.y, r });
    }

    // For large palettes at very low complexity (4 visible forms), weave extra shape colors into secondary gradient stops.
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (requiredCount > 4 && i < 4) {
        const extraIdx = (i + 4) % requiredCount;
        if (!areNearComplementary(swatches[slot.swatchIndex], swatches[extraIdx])) {
          slot.secondarySwatch = extraIdx;
        }
      }
      if (slot.secondarySwatch === -1) {
        const partner = colorPlan.findHarmoniousPartner(slot.swatchIndex, swatchCount > 2);
        if (partner.score > 0.15) {
          slot.secondarySwatch = partner.index;
        }
      }
    }

    return { clusters, slots };
  }

  function instantiateLayers(catalog, current, colorPlan, complexity, distortion, flow) {
    const { clusters, slots } = catalog;
    const { swatches, bgLightT, shadowBase, shadowRgb } = colorPlan;
    const { lightX, lightY } = current;

    const exactCount = lerp(4.0, MAX_SLOTS, complexity);
    const sizeCompScale = lerp(1.09, 0.91, complexity);
    const distCurve = Math.pow(distortion, 0.88);
    const lobeAmount = smoothstep(0.03, 1.0, distortion);
    const flowCurve = Math.pow(flow, 1.08);
    const mergeStrength = smoothstep(0.07, 0.96, flow);

    // First compute active geometric state for every revealed slot (parents always precede children).
    const activeBySlot = new Array(slots.length);

    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      const reveal = i < 4 ? 1 : clamp(exactCount - i, 0, 1);
      if (reveal <= 0.04) continue;
      const revealScale = reveal >= 0.999 ? 1 : smoothstep(0, 1, reveal);

      let cx = slot.restX;
      let cy = slot.restY;
      const baseR = slot.baseRadius * sizeCompScale * revealScale;
      if (baseR < 2.5) continue;
      const parentState = slot.parentSlot >= 0 ? activeBySlot[slot.parentSlot] : null;

      if (parentState) {
        const flowAng = current.sampleAngle(parentState.cx, parentState.cy);
        const alignedAng = flowAng + (slot.pairSide > 0 ? 0 : Math.PI);
        const effAng = lerpAngle(slot.pairRestAngle, alignedAng, flowCurve * 0.86);
        const tx = Math.cos(effAng);
        const ty = Math.sin(effAng);
        const nx = -ty;
        const ny = tx;

        // Extra resting separation at high distortion keeps unmerged amoebas clean at flow=0.
        const sepRest = (parentState.baseR + baseR) * (slot.pairSepRest + 0.16 * distCurve);
        const sepFlow = (parentState.baseR + baseR) * slot.pairSepFlow * lerp(1.0, 1.16, flowCurve);
        const sep = lerp(sepRest, sepFlow, flowCurve);
        const cross = slot.pairCrossFrac * Math.min(parentState.baseR, baseR) * flowCurve;
        cx = parentState.cx + tx * sep + nx * cross;
        cy = parentState.cy + ty * sep + ny * cross;
      }

      const localFlowAngle = current.sampleAngle(cx, cy);
      const theta = lerpAngle(slot.restAngle, localFlowAngle, flowCurve * 0.92);
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      const aspect = lerp(slot.restAspect, slot.flowStretch, flowCurve);
      const sqrtAspect = Math.sqrt(aspect);
      const a = baseR * sqrtAspect;
      const b = baseR / sqrtAspect;
      const bend = slot.bendSign * slot.bendAmp * (0.72 * distCurve + 0.36 * flowCurve);

      const hScale = distCurve;
      const harm = slot.harmonics;
      const w2c = harm.c2 * hScale;
      const w2s = harm.s2 * hScale;
      const w3c = harm.c3 * hScale;
      const w3s = harm.s3 * hScale;
      const w4c = harm.c4 * hScale;
      const w4s = harm.s4 * hScale;
      const w5c = harm.c5 * hScale;
      const w5s = harm.s5 * hScale;
      const hasHarmonics = hScale > 0.005;

      // Sub-lobes tuck invisibly inside the core at distortion=0 and bloom into smooth amoeba lobes as distortion rises.
      const lobes = [];
      let maxReach = Math.max(a, b) * (1 + harm.maxSum * hScale) + Math.abs(bend) * b * 0.85;
      const lobeK = baseR * lerp(0.18, 0.44, lobeAmount);

      if (lobeAmount > 0.005 && slot.subLobes.length > 0) {
        for (let l = 0; l < slot.subLobes.length; l += 1) {
          const lb = slot.subLobes[l];
          const lobeDist = baseR * lb.offFrac * lobeAmount;
          const lobeR = baseR * lerp(0.36, lb.radFrac, lobeAmount);
          const lu = Math.cos(lb.localAngle) * lobeDist * sqrtAspect;
          const lvBase = Math.sin(lb.localAngle) * lobeDist / sqrtAspect;
          const pxL = lu / a;
          const lv = lvBase + bend * (pxL * pxL - 0.3) * b;

          const lcx = cx + lu * cosT - lv * sinT;
          const lcy = cy + lu * sinT + lv * cosT;
          const lTheta = theta + lb.tilt * (1 - flowCurve * 0.65);
          const lAspect = lerp(lb.aspect, Math.max(lb.aspect, aspect * 0.76), flowCurve);
          const lSqrt = Math.sqrt(lAspect);
          const la = lobeR * lSqrt;
          const lbRad = lobeR / lSqrt;

          lobes.push({
            cx: lcx,
            cy: lcy,
            cosT: Math.cos(lTheta),
            sinT: Math.sin(lTheta),
            invA: 1 / la,
            invB: 1 / lbRad,
            minAB: Math.min(la, lbRad)
          });

          const reach = Math.hypot(lcx - cx, lcy - cy) + Math.max(la, lbRad) + lobeK * 0.25;
          if (reach > maxReach) maxReach = reach;
        }
      }

      // Build smooth OKLab gradient LUT anchored in the blob's palette color with gentle tonal shading.
      const baseCol = swatches[slot.swatchIndex];
      const colLightT = smoothstep(0.25, 0.82, baseCol.L);
      const topDelta = lerp(0.10, 0.052, colLightT);
      const botDelta = lerp(-0.055, -0.095, colLightT);
      let topCol = shiftOklabColor(baseCol, topDelta + slot.toneShift, lerp(0.96, 0.94, colLightT));
      let botCol = shiftOklabColor(baseCol, botDelta + slot.toneShift * 0.5, 1.03);

      if (slot.secondarySwatch >= 0 && slot.secondarySwatch !== slot.swatchIndex) {
        const secCol = swatches[slot.secondarySwatch];
        topCol = mixOklabColor(topCol, secCol, 0.26);
        if (topCol.L > 0.95) topCol = shiftOklabColor(topCol, 0.95 - topCol.L, 0.96);
      }

      // Order LUT from shadow side (t=0) to sunlit side (t=1) to match dot(offset, lightDir).
      const gradLut = buildGradientLut(botCol, baseCol, topCol);

      const innerLightCol = shiftOklabColor(
        topCol,
        lerp(0.19, 0.068, colLightT),
        lerp(0.90, 0.88, colLightT)
      );
      const specCol = shiftOklabColor(
        innerLightCol,
        lerp(0.085, 0.04, colLightT),
        0.82
      );
      const innerShadeCol = shiftOklabColor(
        botCol,
        lerp(-0.085, -0.115, colLightT),
        1.02
      );

      const innerLightRgb = new Float32Array(3);
      const specRgb = new Float32Array(3);
      const innerShadeRgb = new Float32Array(3);
      oklabToSrgbFloat(innerLightCol.L, innerLightCol.a, innerLightCol.b, innerLightRgb, 0);
      oklabToSrgbFloat(specCol.L, specCol.a, specCol.b, specRgb, 0);
      oklabToSrgbFloat(innerShadeCol.L, innerShadeCol.a, innerShadeCol.b, innerShadeRgb, 0);

      const gradAngle = Math.atan2(lightY, lightX) + slot.gradTilt;
      const gradSpan = Math.max(1, maxReach * 1.95);

      activeBySlot[i] = {
        reveal: revealScale,
        baseR,
        cx,
        cy,
        cosT,
        sinT,
        a,
        b,
        invA: 1 / a,
        invB: 1 / b,
        minAB: Math.min(a, b),
        bend,
        hasHarmonics,
        w2c,
        w2s,
        w3c,
        w3s,
        w4c,
        w4s,
        w5c,
        w5s,
        lobes,
        lobeK,
        maxReach,
        glassAlpha: slot.glassAlpha,
        gradDx: Math.cos(gradAngle) / gradSpan,
        gradDy: Math.sin(gradAngle) / gradSpan,
        gradLut,
        innerLightRgb,
        specRgb,
        innerShadeRgb,
        baseCol
      };
    }

    const activeLayers = [];
    for (let c = 0; c < clusters.length; c += 1) {
      const cluster = clusters[c];
      const members = [];
      for (let m = 0; m < cluster.memberIndices.length; m += 1) {
        const state = activeBySlot[cluster.memberIndices[m]];
        if (state) members.push(state);
      }
      if (members.length === 0) continue;

      let refRadius = 0;
      let minMemberR = Infinity;
      let minReveal = 1;
      for (let m = 0; m < members.length; m += 1) {
        if (members[m].baseR > refRadius) refRadius = members[m].baseR;
        if (members[m].baseR < minMemberR) minMemberR = members[m].baseR;
        if (members[m].reveal < minReveal) minReveal = members[m].reveal;
      }

      // Smooth-min merge radius grows with flow so siblings transition from separate stones to melted lava-lamp drops.
      const mergeK = members.length > 1
        ? minMemberR * lerp(0.025, 0.84, mergeStrength) * minReveal
        : 0;

      const elev = cluster.shadowElev;
      const shDist = clamp(refRadius * 0.13 + elev * 22, 10, 34);
      const shOffX = -lightX * shDist;
      const shOffY = -lightY * shDist;
      const shBlur = clamp(refRadius * 0.28 + elev * 32, 22, 78);

      let shadowStrength;
      if (cluster.kind === 'outline') {
        shadowStrength = lerp(0.22, 0.11, bgLightT);
      } else if (cluster.kind === 'glass') {
        shadowStrength = lerp(0.24, 0.14, bgLightT);
      } else {
        shadowStrength = lerp(lerp(0.32, 0.42, elev), lerp(0.16, 0.24, elev), bgLightT);
      }

      // Translucent glass casts a subtly color-tinted shadow like tinted acrylic or frosted glass.
      const layerShadowRgb = new Float32Array(3);
      if (cluster.kind === 'glass') {
        const glassTintAmount = areNearComplementary(colorPlan.bgColor, members[0].baseCol)
          ? 0.12 * bgLightT
          : lerp(0.10, 0.32, bgLightT);
        const glassShade = shiftOklabExact(members[0].baseCol, -lerp(0.10, 0.18, bgLightT), 0.88);
        const tintSh = mixOklabColor(shadowBase, glassShade, glassTintAmount);
        oklabToSrgbFloat(tintSh.L, tintSh.a, tintSh.b, layerShadowRgb, 0);
      } else {
        layerShadowRgb[0] = shadowRgb[0];
        layerShadowRgb[1] = shadowRgb[1];
        layerShadowRgb[2] = shadowRgb[2];
      }

      const leadLightT = smoothstep(0.25, 0.82, members[0].baseCol.L);
      const innerContours = [];
      if (cluster.kind === 'solid' && cluster.contourCount > 0 && refRadius > 55) {
        const leadCol = members[0].baseCol;
        const lineDir = leadCol.L > 0.56 ? -1 : 1;
        const lineCol = shiftOklabColor(leadCol, lineDir * lerp(0.22, 0.17, leadLightT), 0.85);
        const lineRgb = new Float32Array(3);
        oklabToSrgbFloat(lineCol.L, lineCol.a, lineCol.b, lineRgb, 0);

        const stepDepth = clamp(refRadius * 0.14, 16, 36);
        for (let k = 0; k < cluster.contourCount; k += 1) {
          innerContours.push({
            depth: stepDepth * (k + 1),
            halfW: k === 0 ? 1.05 : 0.82,
            alpha: k === 0 ? 0.52 : 0.34,
            r: lineRgb[0],
            g: lineRgb[1],
            b: lineRgb[2]
          });
        }
      }

      const outlineHalfW = cluster.kind === 'outline' ? clamp(refRadius * 0.018, 1.5, 2.6) : 0;
      const outlineAlpha = cluster.kind === 'outline' ? 0.84 : 1;

      const inflate = mergeK * 0.28 + outlineHalfW + 8;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let m = 0; m < members.length; m += 1) {
        const mb = members[m];
        const rPad = mb.maxReach + inflate;
        if (mb.cx - rPad < minX) minX = mb.cx - rPad;
        if (mb.cy - rPad < minY) minY = mb.cy - rPad;
        if (mb.cx + rPad > maxX) maxX = mb.cx + rPad;
        if (mb.cy + rPad > maxY) maxY = mb.cy + rPad;
      }

      const boundMinX = Math.min(minX, minX + shOffX - shBlur);
      const boundMinY = Math.min(minY, minY + shOffY - shBlur);
      const boundMaxX = Math.max(maxX, maxX + shOffX + shBlur);
      const boundMaxY = Math.max(maxY, maxY + shOffY + shBlur);

      const innerGlowW = clamp(refRadius * 0.34, 20, 96);
      const rimSpecW = clamp(refRadius * 0.065, 3.0, 12);

      activeLayers.push({
        kind: cluster.kind,
        zOrder: cluster.zOrder,
        members,
        mergeK,
        refRadius,
        shOffX,
        shOffY,
        shBlur,
        invShBlur: 1 / shBlur,
        shadowStrength,
        shadowRgb: layerShadowRgb,
        innerGlowW,
        invInnerGlowW: 1 / innerGlowW,
        invInnerShadeW: 1 / (innerGlowW * 0.78),
        rimSpecW,
        innerGlowStrength: cluster.kind === 'glass' ? 0.44 : lerp(0.32, 0.24, leadLightT),
        rimSpecStrength: cluster.kind === 'glass' ? 0.42 : 0.18,
        innerShadeStrength: lerp(0.14, 0.18, leadLightT),
        glassAlpha: members[0].glassAlpha,
        innerContours,
        outlineHalfW,
        outlineAlpha,
        minX: boundMinX,
        minY: boundMinY,
        maxX: boundMaxX,
        maxY: boundMaxY
      });
    }

    activeLayers.sort((first, second) => first.zOrder - second.zOrder);
    return activeLayers;
  }

  // Scratch buffers eliminate all per-pixel heap allocations inside the SDF inner loop.
  const primTmp = new Float32Array(3);
  const lobeTmp = new Float32Array(3);
  const blobTmp = new Float32Array(3);
  const memberWeights = new Float32Array(4);

  function evalPebble(blob, x, y, needGrad, out) {
    const dx = x - blob.cx;
    const dy = y - blob.cy;
    const u = dx * blob.cosT + dy * blob.sinT;
    const v = -dx * blob.sinT + dy * blob.cosT;

    const px = u * blob.invA;
    const vBent = blob.bend !== 0 ? v - blob.bend * (px * px - 0.3) * blob.b : v;
    const py = vBent * blob.invB;

    const rSq = px * px + py * py;
    if (rSq < 1e-10) {
      out[0] = -blob.minAB;
      if (needGrad) {
        out[1] = blob.cosT;
        out[2] = blob.sinT;
      }
      return;
    }

    const r = Math.sqrt(rSq);
    const invR = 1 / r;
    const c1 = px * invR;
    const s1 = py * invR;

    let h = 0;
    let hPrime = 0;
    let w = 0;
    if (blob.hasHarmonics && r > 0.08) {
      w = r >= 0.38 ? 1 : smoothstep(0.08, 0.38, r);
      const c2 = c1 * c1 - s1 * s1;
      const s2 = 2 * c1 * s1;
      const c3 = c2 * c1 - s2 * s1;
      const s3 = s2 * c1 + c2 * s1;
      const c4 = c3 * c1 - s3 * s1;
      const s4 = s3 * c1 + c3 * s1;
      const c5 = c4 * c1 - s4 * s1;
      const s5 = s4 * c1 + c4 * s1;

      h = blob.w2c * c2 + blob.w2s * s2
        + blob.w3c * c3 + blob.w3s * s3
        + blob.w4c * c4 + blob.w4s * s4
        + blob.w5c * c5 + blob.w5s * s5;

      hPrime = 2 * (blob.w2s * c2 - blob.w2c * s2)
        + 3 * (blob.w3s * c3 - blob.w3c * s3)
        + 4 * (blob.w4s * c4 - blob.w4c * s4)
        + 5 * (blob.w5s * c5 - blob.w5c * s5);
    }

    const fVal = r - 1 - w * h;
    const rGrad = r > 0.38 ? r : 0.38;
    const hTerm = (w * hPrime) / rGrad;
    const dFdx = c1 + hTerm * s1;
    const dFdy = s1 - hTerm * c1;

    const dFdu = (dFdx - 2 * blob.bend * px * dFdy) * blob.invA;
    const dFdv = dFdy * blob.invB;
    const gradMag = Math.sqrt(dFdu * dFdu + dFdv * dFdv);
    const invGrad = gradMag > 1e-7 ? 1 / gradMag : blob.minAB;

    out[0] = fVal * invGrad;
    if (needGrad) {
      const nu = dFdu * invGrad;
      const nv = dFdv * invGrad;
      out[1] = nu * blob.cosT - nv * blob.sinT;
      out[2] = nu * blob.sinT + nv * blob.cosT;
    }
  }

  function evalEllipse(lobe, x, y, needGrad, out) {
    const dx = x - lobe.cx;
    const dy = y - lobe.cy;
    const u = dx * lobe.cosT + dy * lobe.sinT;
    const v = -dx * lobe.sinT + dy * lobe.cosT;
    const px = u * lobe.invA;
    const py = v * lobe.invB;
    const rSq = px * px + py * py;
    if (rSq < 1e-10) {
      out[0] = -lobe.minAB;
      if (needGrad) {
        out[1] = lobe.cosT;
        out[2] = lobe.sinT;
      }
      return;
    }
    const r = Math.sqrt(rSq);
    const invR = 1 / r;
    const dFdu = (px * invR) * lobe.invA;
    const dFdv = (py * invR) * lobe.invB;
    const invGrad = 1 / Math.sqrt(dFdu * dFdu + dFdv * dFdv);
    out[0] = (r - 1) * invGrad;
    if (needGrad) {
      const nu = dFdu * invGrad;
      const nv = dFdv * invGrad;
      out[1] = nu * lobe.cosT - nv * lobe.sinT;
      out[2] = nu * lobe.sinT + nv * lobe.cosT;
    }
  }

  // Cubic polynomial smooth-min preserves C2 continuous curvature across both amoeba lobes and metaball necks.
  function evalBlob(blob, x, y, needGrad, out) {
    evalPebble(blob, x, y, needGrad, primTmp);
    let d = primTmp[0];
    let gx = primTmp[1];
    let gy = primTmp[2];

    const lobes = blob.lobes;
    const lobeCount = lobes.length;
    if (lobeCount > 0) {
      const k = blob.lobeK;
      for (let i = 0; i < lobeCount; i += 1) {
        evalEllipse(lobes[i], x, y, needGrad, lobeTmp);
        const dl = lobeTmp[0];
        const diff = d - dl;
        const absDiff = diff < 0 ? -diff : diff;
        if (absDiff >= k) {
          if (dl < d) {
            d = dl;
            if (needGrad) {
              gx = lobeTmp[1];
              gy = lobeTmp[2];
            }
          }
        } else {
          const h = (k - absDiff) / k;
          const h2 = h * h;
          const s = (h2 * h * k) * (1 / 6);
          const wL = d < dl ? 0.5 * h2 : 1 - 0.5 * h2;
          d = (d < dl ? d : dl) - s;
          if (needGrad) {
            const wM = 1 - wL;
            gx = wM * gx + wL * lobeTmp[1];
            gy = wM * gy + wL * lobeTmp[2];
          }
        }
      }
    }

    out[0] = d;
    if (needGrad) {
      out[1] = gx;
      out[2] = gy;
    }
  }

  function evalLayerDist(layer, x, y) {
    const members = layer.members;
    const count = members.length;
    evalBlob(members[0], x, y, false, blobTmp);
    let d = blobTmp[0];
    if (count === 1) return d;

    const k = layer.mergeK;
    for (let i = 1; i < count; i += 1) {
      evalBlob(members[i], x, y, false, blobTmp);
      const di = blobTmp[0];
      if (k <= 1e-4) {
        if (di < d) d = di;
      } else {
        const diff = d - di;
        const absDiff = diff < 0 ? -diff : diff;
        if (absDiff >= k) {
          if (di < d) d = di;
        } else {
          const h = (k - absDiff) / k;
          d = (d < di ? d : di) - (h * h * h * k) * (1 / 6);
        }
      }
    }
    return d;
  }

  function evalLayerFull(layer, x, y, out) {
    const members = layer.members;
    const count = members.length;
    evalBlob(members[0], x, y, true, blobTmp);
    let d = blobTmp[0];
    let gx = blobTmp[1];
    let gy = blobTmp[2];
    memberWeights[0] = 1;

    if (count > 1) {
      const k = layer.mergeK;
      for (let i = 1; i < count; i += 1) {
        evalBlob(members[i], x, y, true, blobTmp);
        const di = blobTmp[0];
        let wNew;
        if (k <= 1e-4) {
          if (di < d) {
            d = di;
            gx = blobTmp[1];
            gy = blobTmp[2];
            wNew = 1;
          } else {
            wNew = 0;
          }
        } else {
          const diff = d - di;
          const absDiff = diff < 0 ? -diff : diff;
          if (absDiff >= k) {
            if (di < d) {
              d = di;
              gx = blobTmp[1];
              gy = blobTmp[2];
              wNew = 1;
            } else {
              wNew = 0;
            }
          } else {
            const h = (k - absDiff) / k;
            const h2 = h * h;
            const s = (h2 * h * k) * (1 / 6);
            wNew = d < di ? 0.5 * h2 : 1 - 0.5 * h2;
            const wOld = 1 - wNew;
            d = (d < di ? d : di) - s;
            gx = wOld * gx + wNew * blobTmp[1];
            gy = wOld * gy + wNew * blobTmp[2];
          }
        }

        const wOld = 1 - wNew;
        for (let prev = 0; prev < i; prev += 1) {
          memberWeights[prev] *= wOld;
        }
        memberWeights[i] = wNew;
      }
    }

    const gradMag = Math.sqrt(gx * gx + gy * gy);
    const safeMag = gradMag > 0.35 ? gradMag : 0.35;
    out[0] = d / safeMag;
    if (gradMag > 1e-5) {
      const invG = 1 / gradMag;
      out[1] = gx * invG;
      out[2] = gy * invG;
    } else {
      out[1] = 0;
      out[2] = -1;
    }
  }

  function tileContainsAnyCenter(layer, tx0, ty0, tx1, ty1, pad) {
    const members = layer.members;
    for (let m = 0; m < members.length; m += 1) {
      const mb = members[m];
      if (mb.cx >= tx0 - pad && mb.cx <= tx1 + pad && mb.cy >= ty0 - pad && mb.cy <= ty1 + pad) {
        return true;
      }
      const lobes = mb.lobes;
      for (let l = 0; l < lobes.length; l += 1) {
        const lb = lobes[l];
        if (lb.cx >= tx0 - pad && lb.cx <= tx1 + pad && lb.cy >= ty0 - pad && lb.cy <= ty1 + pad) {
          return true;
        }
      }
    }
    return false;
  }

  async function renderBackground(accRgb, width, height, scale, virtualW, virtualH, current, colorPlan, slicer) {
    const invScale = 1 / scale;
    const { glowX, glowY, halfW, halfH, refDim } = current;
    const { bgGlowRgb, bgBaseRgb, bgEdgeRgb } = colorPlan;
    const invGlowR = 1 / (refDim * 0.92);
    const invEdgeR = 1 / (Math.hypot(virtualW, virtualH) * 0.62);

    const gR = bgGlowRgb[0];
    const gG = bgGlowRgb[1];
    const gB = bgGlowRgb[2];
    const bR = bgBaseRgb[0];
    const bG = bgBaseRgb[1];
    const bB = bgBaseRgb[2];
    const eR = bgEdgeRgb[0];
    const eG = bgEdgeRgb[1];
    const eB = bgEdgeRgb[2];

    for (let y = 0; y < height; y += 1) {
      if ((y & 63) === 0 && !(await slicer.maybeYield())) return false;
      const vy = (y + 0.5) * invScale;
      const dyG = vy - glowY;
      const dyGSq = dyG * dyG;
      const dyE = vy - halfH;
      const dyESq = dyE * dyE;
      let o3 = y * width * 3;

      for (let x = 0; x < width; x += 1) {
        const vx = (x + 0.5) * invScale;
        const dxG = vx - glowX;
        const tGlow = 1 - Math.min(1, Math.sqrt(dxG * dxG + dyGSq) * invGlowR);
        const wGlow = tGlow * tGlow * (3 - 2 * tGlow);

        const dxE = vx - halfW;
        const tEdge = Math.min(1, Math.sqrt(dxE * dxE + dyESq) * invEdgeR);
        const wEdge = tEdge * tEdge * 0.65;

        let r = bR + (gR - bR) * wGlow;
        let g = bG + (gG - bG) * wGlow;
        let b = bB + (gB - bB) * wGlow;

        r += (eR - r) * wEdge;
        g += (eG - g) * wEdge;
        b += (eB - b) * wEdge;

        accRgb[o3] = r;
        accRgb[o3 + 1] = g;
        accRgb[o3 + 2] = b;
        o3 += 3;
      }
    }
    return true;
  }

  async function renderLayer(accRgb, width, height, scale, layer, lightX, lightY, glassGlazeWeight, glassLiftWeight, slicer) {
    const invScale = 1 / scale;
    const pxV = invScale;
    const aaHalf = 0.65 * pxV;

    const pxMin = clamp(Math.floor(layer.minX * scale) - 1, 0, width);
    const pxMax = clamp(Math.ceil(layer.maxX * scale) + 1, 0, width);
    const pyMin = clamp(Math.floor(layer.minY * scale) - 1, 0, height);
    const pyMax = clamp(Math.ceil(layer.maxY * scale) + 1, 0, height);
    if (pxMin >= pxMax || pyMin >= pyMax) return true;

    const isSolid = layer.kind === 'solid';
    const isGlass = layer.kind === 'glass';
    const isOutline = layer.kind === 'outline';
    const members = layer.members;
    const memberCount = members.length;
    const singleMember = memberCount === 1 ? members[0] : null;
    const contours = layer.innerContours;
    const contourCount = contours.length;
    const maxContourDepth = contourCount > 0 ? contours[contourCount - 1].depth + 4 : 0;

    const shOffX = layer.shOffX;
    const shOffY = layer.shOffY;
    const shBlur = layer.shBlur;
    const invShBlur = layer.invShBlur;
    const shStrength = layer.shadowStrength;
    const sr = layer.shadowRgb[0];
    const sg = layer.shadowRgb[1];
    const sb = layer.shadowRgb[2];

    const innerGlowW = layer.innerGlowW;
    const invInnerGlowW = layer.invInnerGlowW;
    const invInnerShadeW = layer.invInnerShadeW;
    const rimSpecW = layer.rimSpecW;
    const innerGlowStrength = layer.innerGlowStrength;
    const rimSpecStrength = layer.rimSpecStrength;
    const innerShadeStrength = layer.innerShadeStrength;
    const glassAlpha = layer.glassAlpha;

    const outlineHalfW = layer.outlineHalfW;
    const effOutlineHalf = isOutline ? Math.max(outlineHalfW, 0.55 * pxV) : 0;
    const outlineSubPx = isOutline && outlineHalfW < effOutlineHalf ? outlineHalfW / effOutlineHalf : 1;
    const outlineAlpha = layer.outlineAlpha * outlineSubPx;

    const tileV = TILE_SIZE * invScale;
    const tileHalfDiag = tileV * 0.72;
    const cullPad = tileHalfDiag * 1.95;
    const interiorDepthNeeded = Math.max(innerGlowW, maxContourDepth) + cullPad;
    const bodyOuterMargin = (isOutline ? effOutlineHalf : 0) + aaHalf + cullPad;
    const shadowOuterMargin = shBlur + cullPad;

    const evalOut = new Float32Array(3);
    let tileRowCounter = 0;

    for (let ty = pyMin; ty < pyMax; ty += TILE_SIZE) {
      tileRowCounter += 1;
      if ((tileRowCounter & 1) === 0 && !(await slicer.maybeYield())) return false;
      const yEnd = ty + TILE_SIZE < pyMax ? ty + TILE_SIZE : pyMax;
      const vy0 = (ty + 0.5) * invScale;
      const vy1 = (yEnd - 0.5) * invScale;
      const vym = (vy0 + vy1) * 0.5;

      for (let tx = pxMin; tx < pxMax; tx += TILE_SIZE) {
        const xEnd = tx + TILE_SIZE < pxMax ? tx + TILE_SIZE : pxMax;
        const vx0 = (tx + 0.5) * invScale;
        const vx1 = (xEnd - 0.5) * invScale;
        const vxm = (vx0 + vx1) * 0.5;

        // 5-point coarse tile test skips empty regions and fast-paths deep solid interiors without per-pixel SDF.
        const dC = evalLayerDist(layer, vxm, vym);
        const d0 = evalLayerDist(layer, vx0, vy0);
        const d1 = evalLayerDist(layer, vx1, vy0);
        const d2 = evalLayerDist(layer, vx0, vy1);
        const d3 = evalLayerDist(layer, vx1, vy1);

        let dMin = dC;
        if (d0 < dMin) dMin = d0;
        if (d1 < dMin) dMin = d1;
        if (d2 < dMin) dMin = d2;
        if (d3 < dMin) dMin = d3;

        let dMax = dC;
        if (d0 > dMax) dMax = d0;
        if (d1 > dMax) dMax = d1;
        if (d2 > dMax) dMax = d2;
        if (d3 > dMax) dMax = d3;

        const hasCenter = tileContainsAnyCenter(layer, vx0, vy0, vx1, vy1, tileHalfDiag);

        if (!hasCenter && dMin > bodyOuterMargin) {
          const sC = evalLayerDist(layer, vxm - shOffX, vym - shOffY);
          const s0 = evalLayerDist(layer, vx0 - shOffX, vy0 - shOffY);
          const s1 = evalLayerDist(layer, vx1 - shOffX, vy0 - shOffY);
          const s2 = evalLayerDist(layer, vx0 - shOffX, vy1 - shOffY);
          const s3 = evalLayerDist(layer, vx1 - shOffX, vy1 - shOffY);
          let sMin = sC;
          if (s0 < sMin) sMin = s0;
          if (s1 < sMin) sMin = s1;
          if (s2 < sMin) sMin = s2;
          if (s3 < sMin) sMin = s3;
          if (sMin > shadowOuterMargin) {
            continue;
          }
        }

        if (isOutline && !hasCenter && dMax < -bodyOuterMargin) {
          const sC = evalLayerDist(layer, vxm - shOffX, vym - shOffY);
          const s0 = evalLayerDist(layer, vx0 - shOffX, vy0 - shOffY);
          const s1 = evalLayerDist(layer, vx1 - shOffX, vy0 - shOffY);
          const s2 = evalLayerDist(layer, vx0 - shOffX, vy1 - shOffY);
          const s3 = evalLayerDist(layer, vx1 - shOffX, vy1 - shOffY);
          let sMax = sC;
          if (s0 > sMax) sMax = s0;
          if (s1 > sMax) sMax = s1;
          if (s2 > sMax) sMax = s2;
          if (s3 > sMax) sMax = s3;
          if (sMax < -shadowOuterMargin) {
            continue;
          }
        }

        // Fast path: deep interior tile of a single-member solid blob only evaluates its smooth OKLab gradient LUT.
        if (isSolid && singleMember && !hasCenter && dMax < -interiorDepthNeeded) {
          const lut = singleMember.gradLut;
          const mCx = singleMember.cx;
          const mCy = singleMember.cy;
          const mDx = singleMember.gradDx;
          const mDy = singleMember.gradDy;
          for (let y = ty; y < yEnd; y += 1) {
            const vy = (y + 0.5) * invScale;
            const rowGrad = 0.5 + (vy - mCy) * mDy;
            let o3 = (y * width + tx) * 3;
            for (let x = tx; x < xEnd; x += 1) {
              const vx = (x + 0.5) * invScale;
              let tg = rowGrad + (vx - mCx) * mDx;
              tg = tg <= 0 ? 0 : (tg >= 1 ? GRAD_LUT_MAX : tg * GRAD_LUT_MAX);
              const gi = tg | 0;
              const gf = tg - gi;
              const go = gi * 3;
              const go1 = gi < GRAD_LUT_MAX ? go + 3 : go;
              accRgb[o3] = lut[go] + (lut[go1] - lut[go]) * gf;
              accRgb[o3 + 1] = lut[go + 1] + (lut[go1 + 1] - lut[go + 1]) * gf;
              accRgb[o3 + 2] = lut[go + 2] + (lut[go1 + 2] - lut[go + 2]) * gf;
              o3 += 3;
            }
          }
          continue;
        }

        // Exact analytic per-pixel evaluation for boundary, shadow, glass, contour, and metaball-bridge tiles.
        for (let y = ty; y < yEnd; y += 1) {
          const vy = (y + 0.5) * invScale;
          let o3 = (y * width + tx) * 3;

          for (let x = tx; x < xEnd; x += 1) {
            const vx = (x + 0.5) * invScale;
            evalLayerFull(layer, vx, vy, evalOut);
            const dNorm = evalOut[0];
            const nx = evalOut[1];
            const ny = evalOut[2];

            let cov;
            if (isOutline) {
              const distEdge = dNorm < 0 ? -dNorm : dNorm;
              cov = smoothstep(effOutlineHalf + aaHalf, Math.max(0, effOutlineHalf - aaHalf), distEdge) * outlineAlpha;
            } else {
              cov = smoothstep(aaHalf, -aaHalf, dNorm);
            }

            // Soft drop shadow cast underneath the layer (skipped inside fully opaque interiors).
            let aSh = 0;
            if ((!isSolid || cov < 0.999) && shStrength > 0.001) {
              const dSh = evalLayerDist(layer, vx - shOffX, vy - shOffY);
              if (isOutline) {
                const dShAbs = dSh < 0 ? -dSh : dSh;
                if (dShAbs < shBlur) {
                  aSh = shStrength * sampleLut(SHADOW_LUT, dShAbs * invShBlur);
                }
              } else if (dSh < shBlur) {
                aSh = dSh <= 0
                  ? shStrength
                  : shStrength * sampleLut(SHADOW_LUT, dSh * invShBlur);
              }
            }

            if (aSh <= 0.0005 && cov <= 0.0005) {
              o3 += 3;
              continue;
            }

            let dstR = accRgb[o3];
            let dstG = accRgb[o3 + 1];
            let dstB = accRgb[o3 + 2];

            if (aSh > 0.0005) {
              dstR += (sr - dstR) * aSh;
              dstG += (sg - dstG) * aSh;
              dstB += (sb - dstB) * aSh;
            }

            if (cov > 0.0005) {
              let br = 0;
              let bg = 0;
              let bb = 0;
              let ilR = 0;
              let ilG = 0;
              let ilB = 0;
              let spR = 0;
              let spG = 0;
              let spB = 0;
              let isR = 0;
              let isG = 0;
              let isB = 0;

              if (singleMember) {
                const lut = singleMember.gradLut;
                let tg = 0.5 + (vx - singleMember.cx) * singleMember.gradDx + (vy - singleMember.cy) * singleMember.gradDy;
                tg = tg <= 0 ? 0 : (tg >= 1 ? GRAD_LUT_MAX : tg * GRAD_LUT_MAX);
                const gi = tg | 0;
                const gf = tg - gi;
                const go = gi * 3;
                const go1 = gi < GRAD_LUT_MAX ? go + 3 : go;
                br = lut[go] + (lut[go1] - lut[go]) * gf;
                bg = lut[go + 1] + (lut[go1 + 1] - lut[go + 1]) * gf;
                bb = lut[go + 2] + (lut[go1 + 2] - lut[go + 2]) * gf;
                ilR = singleMember.innerLightRgb[0];
                ilG = singleMember.innerLightRgb[1];
                ilB = singleMember.innerLightRgb[2];
                spR = singleMember.specRgb[0];
                spG = singleMember.specRgb[1];
                spB = singleMember.specRgb[2];
                isR = singleMember.innerShadeRgb[0];
                isG = singleMember.innerShadeRgb[1];
                isB = singleMember.innerShadeRgb[2];
              } else {
                for (let m = 0; m < memberCount; m += 1) {
                  const wm = memberWeights[m];
                  if (wm <= 0.0005) continue;
                  const mb = members[m];
                  const lut = mb.gradLut;
                  let tg = 0.5 + (vx - mb.cx) * mb.gradDx + (vy - mb.cy) * mb.gradDy;
                  tg = tg <= 0 ? 0 : (tg >= 1 ? GRAD_LUT_MAX : tg * GRAD_LUT_MAX);
                  const gi = tg | 0;
                  const gf = tg - gi;
                  const go = gi * 3;
                  const go1 = gi < GRAD_LUT_MAX ? go + 3 : go;
                  br += (lut[go] + (lut[go1] - lut[go]) * gf) * wm;
                  bg += (lut[go + 1] + (lut[go1 + 1] - lut[go + 1]) * gf) * wm;
                  bb += (lut[go + 2] + (lut[go1 + 2] - lut[go + 2]) * gf) * wm;
                  ilR += mb.innerLightRgb[0] * wm;
                  ilG += mb.innerLightRgb[1] * wm;
                  ilB += mb.innerLightRgb[2] * wm;
                  spR += mb.specRgb[0] * wm;
                  spG += mb.specRgb[1] * wm;
                  spB += mb.specRgb[2] * wm;
                  isR += mb.innerShadeRgb[0] * wm;
                  isG += mb.innerShadeRgb[1] * wm;
                  isB += mb.innerShadeRgb[2] * wm;
                }
              }

              if (!isOutline) {
                const dIn = dNorm < 0 ? -dNorm : 0;
                const lightDot = nx * lightX + ny * lightY;

                // Tactile soft inner light wrapping the sunlit edge.
                if (dIn < innerGlowW && lightDot > -0.15) {
                  const aGlow = innerGlowStrength
                    * smoothstep(-0.15, 0.92, lightDot)
                    * sampleLut(INNER_GLOW_LUT, dIn * invInnerGlowW);
                  if (aGlow > 0.001) {
                    br += (ilR - br) * aGlow;
                    bg += (ilG - bg) * aGlow;
                    bb += (ilB - bb) * aGlow;
                  }
                }

                // Delicate rim specular catch along the lit contour.
                if (dIn < rimSpecW && lightDot > 0.12) {
                  const aSpec = rimSpecStrength
                    * smoothstep(0.12, 0.95, lightDot)
                    * smoothstep(rimSpecW, 0, dIn);
                  if (aSpec > 0.001) {
                    br += (spR - br) * aSpec;
                    bg += (spG - bg) * aSpec;
                    bb += (spB - bb) * aSpec;
                  }
                }

                // Whisper-soft underside cushion shading gives subtle pebble volume.
                if (dIn < innerGlowW * 0.78 && lightDot < 0.05) {
                  const aShade = innerShadeStrength
                    * smoothstep(0.05, -0.95, lightDot)
                    * sampleLut(INNER_SHADE_LUT, dIn * invInnerShadeW);
                  if (aShade > 0.001) {
                    br += (isR - br) * aShade;
                    bg += (isG - bg) * aShade;
                    bb += (isB - bb) * aShade;
                  }
                }

                // Crisp analytically-antialiased concentric inner contours following the exact C2 SDF.
                if (contourCount > 0 && dIn > 4 && dIn < maxContourDepth + 4) {
                  for (let k = 0; k < contourCount; k += 1) {
                    const ct = contours[k];
                    const distL = Math.abs(dIn - ct.depth);
                    const effH = ct.halfW > 0.55 * pxV ? ct.halfW : 0.55 * pxV;
                    if (distL < effH + aaHalf) {
                      const subP = ct.halfW < effH ? ct.halfW / effH : 1;
                      const cCov = smoothstep(effH + aaHalf, Math.max(0, effH - aaHalf), distL) * ct.alpha * subP;
                      if (cCov > 0.001) {
                        br += (ct.r - br) * cCov;
                        bg += (ct.g - bg) * cCov;
                        bb += (ct.b - bb) * cCov;
                      }
                    }
                  }
                }
              }

              if (isGlass) {
                const effAlpha = cov * glassAlpha;
                let outR = dstR + (br - dstR) * effAlpha;
                let outG = dstG + (bg - dstG) * effAlpha;
                let outB = dstB + (bb - dstB) * effAlpha;

                if (glassGlazeWeight > 0.001) {
                  // Subtle vellum-glaze richness on pale neutral grounds without muddying saturated surfaces.
                  const lum = (0.299 * dstR + 0.587 * dstG + 0.114 * dstB) * INV_255;
                  const glaze = glassGlazeWeight * smoothstep(0.22, 0.86, lum) * effAlpha;
                  if (glaze > 0.001) {
                    const mulR = dstR * br * INV_255;
                    const mulG = dstG * bg * INV_255;
                    const mulB = dstB * bb * INV_255;
                    outR += (mulR - outR) * glaze;
                    outG += (mulG - outG) * glaze;
                    outB += (mulB - outB) * glaze;
                  }
                }
                if (glassLiftWeight > 0.001) {
                  // Soft frosted luminosity lift on dark grounds.
                  const lift = glassLiftWeight * effAlpha;
                  const scrR = 255 - (255 - dstR) * (255 - br) * INV_255;
                  const scrG = 255 - (255 - dstG) * (255 - bg) * INV_255;
                  const scrB = 255 - (255 - dstB) * (255 - bb) * INV_255;
                  outR += (scrR - outR) * lift;
                  outG += (scrG - outG) * lift;
                  outB += (scrB - outB) * lift;
                }

                // Delicate frosted edge catch defines the translucent overlap boundary crisply.
                const dInGlass = dNorm < 0 ? -dNorm : 0;
                const edgeBand = Math.max(1.6, pxV * 1.15);
                if (dInGlass < edgeBand + aaHalf) {
                  const rimLine = smoothstep(edgeBand + aaHalf, 0, dInGlass) * cov * 0.28;
                  outR += (spR - outR) * rimLine;
                  outG += (spG - outG) * rimLine;
                  outB += (spB - outB) * rimLine;
                }

                dstR = outR;
                dstG = outG;
                dstB = outB;
              } else {
                dstR += (br - dstR) * cov;
                dstG += (bg - dstG) * cov;
                dstB += (bb - dstB) * cov;
              }
            }

            accRgb[o3] = dstR;
            accRgb[o3 + 1] = dstG;
            accRgb[o3 + 2] = dstB;
            o3 += 3;
          }
        }
      }
    }

    return true;
  }

  async function finalizeWithGrain(ctx, accRgb, width, height, seed, slicer) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;

    const img = ctx.createImageData(width, height);
    const out = img.data;

    const grainSeed = hashSeed(seed, 'blobs-grain');
    const seedOffX = (grainSeed & 0xffff) | 0;
    const seedOffY = ((grainSeed >>> 16) & 0xffff) | 0;
    const seedMix = hashSeed(seed, 'blobs-grain-mix') | 0;
    const grainAmp = 1.75;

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

        // Zero-mean monochrome triangular-PDF micro-grain prevents gradient banding and adds tactile warmth.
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

    // Snap sub-thousandth float noise from width / scale so 1600x1000, 3200x2000 and 3840x2400 match identically.
    const virtualW = Math.round(vw * 1000) / 1000;
    const virtualH = Math.round(vh * 1000) / 1000;

    const colorPlan = buildColorPlan(palette);
    const current = createCurrentField(virtualW, virtualH, seed);
    const catalog = buildMasterCatalog(virtualW, virtualH, current, colorPlan, seed);
    const layers = instantiateLayers(
      catalog, current, colorPlan, complexity, distortion, flow
    );

    if (!(await slicer.maybeYield())) return false;

    const accRgb = new Float32Array(width * height * 3);
    const bgOk = await renderBackground(
      accRgb, width, height, scale, virtualW, virtualH, current, colorPlan, slicer
    );
    if (!bgOk) return false;

    for (let i = 0; i < layers.length; i += 1) {
      if (!(await slicer.maybeYield())) return false;
      const ok = await renderLayer(
        accRgb,
        width,
        height,
        scale,
        layers[i],
        current.lightX,
        current.lightY,
        colorPlan.glassGlazeWeight,
        colorPlan.glassLiftWeight,
        slicer
      );
      if (!ok) return false;
    }

    if (!(await slicer.maybeYield())) return false;
    const finalOk = await finalizeWithGrain(ctx, accRgb, width, height, seed, slicer);
    if (!finalOk) return false;

    return Boolean(await slicer.maybeYield());
  }

  engine.registerStyle('organic-blobs', {
    label: 'Organic Blobs',
    background: true,
    draw
  });
})();
