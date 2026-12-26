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
    createSimplex2DGrad,
    fbm2D,
    rgbToOklab,
    shiftOklabColor,
    rgbaString
  } = engine.core;

  // Plastic constant R2 quasi-random sequence keeps candidate prefixes evenly stratified across slider changes.
  const R2_A1 = 1 / 1.324717957244746;
  const R2_A2 = R2_A1 * R2_A1;

  const MAX_SPINE_POINTS = 420;
  const MAX_HALF_POINTS = 240;
  const GRID_CELL_SIZE = 16;
  const MIN_FIELD_MAG = 0.06;
  const FLANK_FRACS = [0.5, 0.24, 0.76, 0.12, 0.88];

  function rgbString(color) {
    return `rgb(${color.red},${color.green},${color.blue})`;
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

  function buildFlowColors(palette) {
    const entries = palette.entries;
    const entryCount = entries.length;
    const bgColor = clampBgColor(entries[0]);

    const rawSwatches = [];
    const rawWeights = [];
    let requiredCount = 0;

    if (entryCount === 1) {
      const tones = buildSingleColorTones(bgColor);
      const weights = [1.0, 0.72, 0.58, 0.44, 0.30];
      for (let i = 0; i < tones.length; i += 1) {
        rawSwatches.push(tones[i]);
        rawWeights.push(weights[i]);
      }
    } else if (entryCount === 2) {
      const twoSwatches = buildTwoColorSwatches(bgColor, entries[1]);
      const weights = [1.0, 0.56, 0.40, 0.28];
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

    // Dominant-weighted CDF over shape swatches only (never includes the background colour).
    let swatchWeightSum = 0;
    for (let i = 0; i < rawWeights.length; i += 1) {
      swatchWeightSum += rawWeights[i];
    }
    const swatchCdf = new Float32Array(rawWeights.length);
    let swatchRun = 0;
    for (let i = 0; i < rawWeights.length; i += 1) {
      swatchRun += rawWeights[i] / swatchWeightSum;
      swatchCdf[i] = swatchRun;
    }
    swatchCdf[swatchCdf.length - 1] = 1;

    // Build recurring passage intervals on [0, 1], splitting the dominant shape swatch across two passages
    // for larger palettes so the primary shape hue anchors both sides of the composition.
    const slotSwatches = [];
    const slotWeights = [];
    if (swatches.length >= 4) {
      const halfIdx = Math.ceil(swatches.length * 0.5);
      slotSwatches.push(0);
      slotWeights.push(rawWeights[0] * 0.58);
      for (let i = 1; i < halfIdx; i += 1) {
        slotSwatches.push(i);
        slotWeights.push(rawWeights[i]);
      }
      slotSwatches.push(0);
      slotWeights.push(rawWeights[0] * 0.42);
      for (let i = halfIdx; i < swatches.length; i += 1) {
        slotSwatches.push(i);
        slotWeights.push(rawWeights[i]);
      }
    } else {
      for (let i = 0; i < swatches.length; i += 1) {
        slotSwatches.push(i);
        slotWeights.push(rawWeights[i]);
      }
    }

    let totalWeight = 0;
    for (let i = 0; i < slotWeights.length; i += 1) {
      totalWeight += slotWeights[i];
    }
    const slotCdf = new Float32Array(slotWeights.length);
    const swatchMidRank = new Float32Array(swatches.length);
    const swatchSeen = new Uint8Array(swatches.length);
    let running = 0;
    for (let i = 0; i < slotWeights.length; i += 1) {
      const prev = running;
      running += slotWeights[i] / totalWeight;
      slotCdf[i] = running;
      const swIdx = slotSwatches[i];
      if (!swatchSeen[swIdx]) {
        swatchMidRank[swIdx] = (prev + running) * 0.5;
        swatchSeen[swIdx] = 1;
      }
    }
    slotCdf[slotCdf.length - 1] = 1;

    // Subtle atmospheric ground shading stays tightly anchored to the real palette background colour.
    const bgLightT = smoothstep(0.15, 0.85, bgColor.L);
    const bgGlow = shiftOklabExact(bgColor, lerp(0.018, 0.012, bgLightT), 0.97);
    const bgEdge = shiftOklabExact(bgColor, lerp(-0.014, -0.018, bgLightT), 0.98);

    function pickSwatchByRank(rank) {
      for (let i = 0; i < slotCdf.length; i += 1) {
        if (rank <= slotCdf[i]) return slotSwatches[i];
      }
      return slotSwatches[slotSwatches.length - 1];
    }

    function pickAccentSwatch(roll) {
      for (let i = 0; i < swatchCdf.length; i += 1) {
        if (roll <= swatchCdf[i]) return i;
      }
      return swatchCdf.length - 1;
    }

    const toneAmp = swatches.length <= 3 ? 0.068 : (swatches.length <= 6 ? 0.052 : 0.042);

    function resolveStrokeColor(swatchIndex, toneRoll) {
      const base = swatches[swatchIndex];
      if (toneRoll < 0.64) return base;
      const norm = (toneRoll - 0.64) / 0.36;
      const signed = (norm - 0.5) * 2;
      const deltaL = signed * toneAmp;
      let candidate = shiftOklabExact(base, deltaL, signed > 0 ? 0.97 : 1.02);
      if (oklabDist(candidate, bgColor) < minContrast * 0.92) {
        candidate = shiftOklabExact(base, -deltaL, signed < 0 ? 0.97 : 1.02);
      }
      if (oklabDist(candidate, bgColor) < minContrast * 0.92) {
        return base;
      }
      return candidate;
    }

    return {
      bgColor,
      bgGlow,
      bgEdge,
      swatches,
      requiredCount,
      swatchMidRank,
      pickSwatchByRank,
      pickAccentSwatch,
      resolveStrokeColor
    };
  }

  function createFlowField(virtualW, virtualH, distortionNorm, seed) {
    const fieldRng = createRng(hashSeed(seed, 'flow-field'));
    const gradA = createSimplex2DGrad(fieldRng);
    const gradB = createSimplex2DGrad(fieldRng);
    const calmNoise = createSimplex2D(createRng(hashSeed(seed, 'flow-calm-warp')));

    const archetype = Math.floor(fieldRng() * 5);
    const quadrant = Math.floor(fieldRng() * 4);
    const sweepAngle = quadrant * (Math.PI * 0.5) + 0.21 + fieldRng() * (Math.PI * 0.5 - 0.42);
    const cosA = Math.cos(sweepAngle);
    const sinA = Math.sin(sweepAngle);

    const phase1 = fieldRng() * Math.PI * 2;
    const phase2 = fieldRng() * Math.PI * 2;
    const spinSign = fieldRng() < 0.5 ? -1 : 1;
    const arcSide = fieldRng() < 0.5 ? -1 : 1;

    const waveFreq = 1.85 + fieldRng() * 0.85;
    const waveFreqB = 1.2 + fieldRng() * 0.6;
    const hillU = (fieldRng() - 0.5) * 0.46;
    const hillV = (fieldRng() - 0.5) * 0.32;
    const hillK = 2.2 + fieldRng() * 1.1;

    const v1U = (fieldRng() - 0.5) * 0.52;
    const v1V = (fieldRng() - 0.5) * 0.34;
    const v2U = clamp(-v1U + (fieldRng() - 0.5) * 0.35, -0.52, 0.52);
    const v2V = clamp(-v1V + (fieldRng() - 0.5) * 0.30, -0.36, 0.36);
    const v1K = 1.85 + fieldRng() * 0.75;
    const v2K = 2.05 + fieldRng() * 0.85;

    const f1 = 1.12 + fieldRng() * 0.40;
    const f2 = f1 * 1.92;
    const ox1 = (fieldRng() - 0.5) * 48;
    const oy1 = (fieldRng() - 0.5) * 48;
    const ox2 = (fieldRng() - 0.5) * 48;
    const oy2 = (fieldRng() - 0.5) * 48;

    const focalU = (fieldRng() - 0.5) * 0.38;
    const focalV = (fieldRng() - 0.5) * 0.24;

    const halfW = virtualW * 0.5;
    const halfH = virtualH * 0.5;
    const refDim = Math.sqrt(virtualW * virtualH);
    const invRef = 1 / refDim;
    const minDim = Math.min(virtualW, virtualH);

    // Continuous distortion controls smoothly bend straight sweeps into deep divergence-free curls.
    const distMacro = Math.pow(distortionNorm, 0.92);
    const distCurl = Math.pow(distortionNorm, 1.12);
    const macroWeight = lerp(1.0, 0.25, Math.pow(distortionNorm, 0.95));
    const curl1Amp = lerp(0.042, 0.62, distCurl);
    const curl2Amp = 0.23 * smoothstep(0.32, 1.0, distortionNorm);

    const arcDist = lerp(3.4, 1.08, Math.pow(distortionNorm, 0.78));
    const arcU = -sinA * arcSide * arcDist;
    const arcV = cosA * arcSide * arcDist;

    const sWaveAmp = lerp(0.055, 0.27, distMacro);
    const hillAmp = lerp(0.045, 0.34, distMacro);
    const meanderAmp = lerp(0.045, 0.26, distMacro);
    const gyreAmp1 = lerp(0.055, 0.42, distMacro);
    const gyreAmp2 = gyreAmp1 * 0.62;

    function evalMacroPsi(u, v) {
      const rx = u * cosA + v * sinA;
      const ry = -u * sinA + v * cosA;
      switch (archetype) {
        case 0:
          return ry + sWaveAmp * Math.sin(rx * waveFreq + phase1);
        case 1:
          return arcSide * Math.hypot(u - arcU, v - arcV) + 0.12 * ry;
        case 2: {
          const du = u - hillU;
          const dv = v - hillV;
          return ry + spinSign * hillAmp * Math.exp(-(du * du + dv * dv) * hillK);
        }
        case 3:
          return 0.84 * ry + meanderAmp * Math.sin(rx * waveFreq + phase1) * Math.cos(ry * waveFreqB + phase2);
        default: {
          const d1u = u - v1U;
          const d1v = v - v1V;
          const d2u = u - v2U;
          const d2v = v - v2V;
          return 0.80 * ry
            + spinSign * gyreAmp1 * Math.exp(-(d1u * d1u + d1v * d1v) * v1K)
            - spinSign * gyreAmp2 * Math.exp(-(d2u * d2u + d2v * d2v) * v2K);
        }
      }
    }

    const focalPsi = evalMacroPsi(focalU, focalV);
    const g1 = [0, 0];
    const g2 = [0, 0];

    function sampleVelocity(px, py, out) {
      const u = (px - halfW) * invRef;
      const v = (py - halfH) * invRef;
      const rx = u * cosA + v * sinA;
      const ry = -u * sinA + v * cosA;

      let dPsiDu = 0;
      let dPsiDv = 0;

      switch (archetype) {
        case 0: {
          const dDrx = sWaveAmp * waveFreq * Math.cos(rx * waveFreq + phase1);
          dPsiDu = dDrx * cosA - sinA;
          dPsiDv = dDrx * sinA + cosA;
          break;
        }
        case 1: {
          const du = u - arcU;
          const dv = v - arcV;
          const r = Math.hypot(du, dv) + 1e-4;
          dPsiDu = arcSide * (du / r) - 0.12 * sinA;
          dPsiDv = arcSide * (dv / r) + 0.12 * cosA;
          break;
        }
        case 2: {
          const du = u - hillU;
          const dv = v - hillV;
          const factor = -2 * hillK * spinSign * hillAmp * Math.exp(-(du * du + dv * dv) * hillK);
          dPsiDu = -sinA + factor * du;
          dPsiDv = cosA + factor * dv;
          break;
        }
        case 3: {
          const sA = Math.sin(rx * waveFreq + phase1);
          const cA = Math.cos(rx * waveFreq + phase1);
          const sB = Math.sin(ry * waveFreqB + phase2);
          const cB = Math.cos(ry * waveFreqB + phase2);
          const dDrx = meanderAmp * waveFreq * cA * cB;
          const dDry = 0.84 - meanderAmp * waveFreqB * sA * sB;
          dPsiDu = dDrx * cosA - dDry * sinA;
          dPsiDv = dDrx * sinA + dDry * cosA;
          break;
        }
        default: {
          const d1u = u - v1U;
          const d1v = v - v1V;
          const d2u = u - v2U;
          const d2v = v - v2V;
          const fV1 = -2 * v1K * spinSign * gyreAmp1 * Math.exp(-(d1u * d1u + d1v * d1v) * v1K);
          const fV2 = 2 * v2K * spinSign * gyreAmp2 * Math.exp(-(d2u * d2u + d2v * d2v) * v2K);
          dPsiDu = -0.80 * sinA + fV1 * d1u + fV2 * d2u;
          dPsiDv = 0.80 * cosA + fV1 * d1v + fV2 * d2v;
          break;
        }
      }

      // Curl of stream function (dPsi/dv, -dPsi/du) is exactly divergence-free, avoiding sinks/sources.
      let vx = dPsiDv * macroWeight;
      let vy = -dPsiDu * macroWeight;

      gradA(u * f1 + ox1, v * f1 + oy1, g1);
      vx += g1[1] * curl1Amp;
      vy += -g1[0] * curl1Amp;

      if (curl2Amp > 0.0005) {
        gradB(u * f2 + ox2, v * f2 + oy2, g2);
        vx += g2[1] * curl2Amp;
        vy += -g2[0] * curl2Amp;
      }

      const mag = Math.hypot(vx, vy);
      if (mag > 1e-5) {
        out[0] = vx / mag;
        out[1] = vy / mag;
      } else {
        out[0] = cosA;
        out[1] = sinA;
      }
      out[2] = mag;
    }

    // Place 1 or 2 deliberate flow-aligned calm clearings asymmetrically away from dead center.
    const calmRng = createRng(hashSeed(seed, 'flow-calm'));
    const calmCount = calmRng() < 0.34 ? 1 : 2;
    const calmZones = [];
    const primaryQuad = Math.floor(calmRng() * 4);
    const probeVel = [0, 0, 1];

    for (let z = 0; z < calmCount; z += 1) {
      const q = z === 0 ? primaryQuad : (primaryQuad ^ 3);
      const qx = (q & 1) === 0 ? (0.18 + calmRng() * 0.22) : (0.60 + calmRng() * 0.22);
      const qy = q < 2 ? (0.20 + calmRng() * 0.22) : (0.58 + calmRng() * 0.22);
      const cx = virtualW * qx;
      const cy = virtualH * qy;
      sampleVelocity(cx, cy, probeVel);

      const baseR = minDim * (z === 0 ? (0.135 + calmRng() * 0.045) : (0.095 + calmRng() * 0.032));
      const stretch = 1.48 + calmRng() * 0.36;
      calmZones.push({
        cx,
        cy,
        tx: probeVel[0],
        ty: probeVel[1],
        invAlong: 1 / (baseR * stretch),
        invAcross: 1 / (baseR * 0.72),
        ox: (calmRng() - 0.5) * 30,
        oy: (calmRng() - 0.5) * 30
      });
    }

    function evalCalmMask(px, py) {
      let peak = 0;
      for (let z = 0; z < calmZones.length; z += 1) {
        const zone = calmZones[z];
        const dx = px - zone.cx;
        const dy = py - zone.cy;
        const along = (dx * zone.tx + dy * zone.ty) * zone.invAlong;
        const across = (-dx * zone.ty + dy * zone.tx) * zone.invAcross;
        const distSq = along * along + across * across;
        if (distSq > 4.2) continue;
        const warp = 1 + 0.16 * calmNoise(px * invRef * 2.6 + zone.ox, py * invRef * 2.6 + zone.oy);
        const effSq = distSq / (warp * warp);
        const val = Math.exp(-effSq * 1.18);
        if (val > peak) peak = val;
      }
      return peak;
    }

    function evalFocalWeight(px, py) {
      const u = (px - halfW) * invRef;
      const v = (py - halfH) * invRef;
      const delta = (evalMacroPsi(u, v) - focalPsi) / 0.34;
      return Math.exp(-delta * delta);
    }

    return {
      focalX: halfW + focalU * refDim,
      focalY: halfH + focalV * refDim,
      evalMacroPsi,
      sampleVelocity,
      evalCalmMask,
      evalFocalWeight,
      invRef
    };
  }

  function createColorPassageField(virtualW, virtualH, field, seed) {
    const colorRng = createRng(hashSeed(seed, 'flow-color-field'));
    const noiseA = createSimplex2D(colorRng);
    const noiseB = createSimplex2D(colorRng);
    const oxA = (colorRng() - 0.5) * 50;
    const oyA = (colorRng() - 0.5) * 50;
    const oxB = (colorRng() - 0.5) * 50;
    const oyB = (colorRng() - 0.5) * 50;
    const psiPhase = colorRng() * Math.PI * 2;
    const freqA = 0.86 + colorRng() * 0.28;
    const freqB = 1.65 + colorRng() * 0.35;

    const halfW = virtualW * 0.5;
    const halfH = virtualH * 0.5;
    const invRef = field.invRef;

    function evalRaw(px, py) {
      const u = (px - halfW) * invRef;
      const v = (py - halfH) * invRef;
      const n1 = fbm2D(noiseA, u * freqA + oxA, v * freqA + oyA, 2.0, 0.45);
      const n2 = noiseB(u * freqB + oxB, v * freqB + oyB);
      const psiTerm = Math.sin(field.evalMacroPsi(u, v) * 1.85 + psiPhase);
      return n1 * 0.68 + psiTerm * 0.24 + n2 * 0.08;
    }

    // Empirical quantile calibration guarantees uniform [0, 1] passage coverage on every seed & aspect ratio.
    const sampleCols = 24;
    const sampleRows = 16;
    const samples = new Float32Array(sampleCols * sampleRows);
    let write = 0;
    for (let r = 0; r < sampleRows; r += 1) {
      const py = ((r + 0.5) / sampleRows) * virtualH;
      for (let c = 0; c < sampleCols; c += 1) {
        const px = ((c + 0.5) / sampleCols) * virtualW;
        samples[write] = evalRaw(px, py);
        write += 1;
      }
    }
    samples.sort();
    const sampleCount = samples.length;

    return function evalRank(px, py) {
      const value = evalRaw(px, py);
      let low = 0;
      let high = sampleCount - 1;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (samples[mid] < value) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      return low / (sampleCount - 1);
    };
  }

  // Exact continuous disk-envelope spatial hash: every circle is linked into all cells its padded
  // radius overlaps, so point queries need only inspect cells overlapping the query disk.
  function createSpatialIndex(virtualW, virtualH, margin) {
    const minX = -margin;
    const minY = -margin;
    const gridW = Math.max(1, Math.ceil((virtualW + margin * 2) / GRID_CELL_SIZE));
    const gridH = Math.max(1, Math.ceil((virtualH + margin * 2) / GRID_CELL_SIZE));
    const invCell = 1 / GRID_CELL_SIZE;

    const cellHead = new Int32Array(gridW * gridH);
    cellHead.fill(-1);

    let circleCap = 32768;
    let circleCount = 0;
    let circleX = new Float32Array(circleCap);
    let circleY = new Float32Array(circleCap);
    let circleR = new Float32Array(circleCap);

    let entryCap = 98304;
    let entryCount = 0;
    let entryCircle = new Int32Array(entryCap);
    let entryNext = new Int32Array(entryCap);

    function growCircles() {
      circleCap *= 2;
      const nx = new Float32Array(circleCap);
      const ny = new Float32Array(circleCap);
      const nr = new Float32Array(circleCap);
      nx.set(circleX);
      ny.set(circleY);
      nr.set(circleR);
      circleX = nx;
      circleY = ny;
      circleR = nr;
    }

    function growEntries() {
      entryCap *= 2;
      const nc = new Int32Array(entryCap);
      const nn = new Int32Array(entryCap);
      nc.set(entryCircle);
      nn.set(entryNext);
      entryCircle = nc;
      entryNext = nn;
    }

    function collides(qx, qy, qRadius) {
      const gx0 = clamp(Math.floor((qx - qRadius - minX) * invCell), 0, gridW - 1);
      const gx1 = clamp(Math.floor((qx + qRadius - minX) * invCell), 0, gridW - 1);
      const gy0 = clamp(Math.floor((qy - qRadius - minY) * invCell), 0, gridH - 1);
      const gy1 = clamp(Math.floor((qy + qRadius - minY) * invCell), 0, gridH - 1);

      for (let gy = gy0; gy <= gy1; gy += 1) {
        const row = gy * gridW;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          let idx = cellHead[row + gx];
          while (idx !== -1) {
            const ci = entryCircle[idx];
            const dx = qx - circleX[ci];
            const dy = qy - circleY[ci];
            const minSum = qRadius + circleR[ci];
            if (dx * dx + dy * dy < minSum * minSum) {
              return true;
            }
            idx = entryNext[idx];
          }
        }
      }
      return false;
    }

    function insertCircle(cx, cy, radius) {
      if (circleCount >= circleCap) growCircles();
      const ci = circleCount;
      circleCount += 1;
      circleX[ci] = cx;
      circleY[ci] = cy;
      circleR[ci] = radius;

      const gx0 = clamp(Math.floor((cx - radius - minX) * invCell), 0, gridW - 1);
      const gx1 = clamp(Math.floor((cx + radius - minX) * invCell), 0, gridW - 1);
      const gy0 = clamp(Math.floor((cy - radius - minY) * invCell), 0, gridH - 1);
      const gy1 = clamp(Math.floor((cy + radius - minY) * invCell), 0, gridH - 1);

      for (let gy = gy0; gy <= gy1; gy += 1) {
        const row = gy * gridW;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          if (entryCount >= entryCap) growEntries();
          const cellIdx = row + gx;
          const ei = entryCount;
          entryCount += 1;
          entryCircle[ei] = ci;
          entryNext[ei] = cellHead[cellIdx];
          cellHead[cellIdx] = ei;
        }
      }
    }

    return { collides, insertCircle };
  }

  function renderBackground(ctx, width, height, virtualW, virtualH, scale, field, flowColors) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = rgbString(flowColors.bgColor);
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);

    const radius = Math.hypot(virtualW, virtualH) * 0.68;
    const grad = ctx.createRadialGradient(
      field.focalX, field.focalY, radius * 0.06,
      field.focalX, field.focalY, radius
    );
    grad.addColorStop(0, rgbaString(flowColors.bgGlow, 1));
    grad.addColorStop(0.55, rgbaString(flowColors.bgColor, 1));
    grad.addColorStop(1, rgbaString(flowColors.bgEdge, 1));
    ctx.fillStyle = grad;
    ctx.fillRect(-2, -2, virtualW + 4, virtualH + 4);

    ctx.restore();
  }

  function applyPaperTooth(ctx, virtualW, virtualH, scale, seed) {
    if (typeof document === 'undefined') return;
    const grainRng = createRng(hashSeed(seed, 'flow-paper-grain'));
    const tileSize = 256;
    const tile = document.createElement('canvas');
    tile.width = tileSize;
    tile.height = tileSize;
    const tileCtx = tile.getContext('2d');
    if (!tileCtx) return;

    const img = tileCtx.createImageData(tileSize, tileSize);
    const data = img.data;
    for (let i = 0; i < tileSize * tileSize; i += 1) {
      // Mean-128 neutral noise under overlay adds subtle matte rag texture with zero hue or brightness shift.
      const v = clamp(Math.round(128 + (grainRng() + grainRng() - 1) * 52), 0, 255);
      const o = i * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
    tileCtx.putImageData(img, 0, 0);

    const pattern = ctx.createPattern(tile, 'repeat');
    if (!pattern) return;

    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.globalCompositeOperation = 'overlay';
    ctx.globalAlpha = 0.048;
    ctx.fillStyle = pattern;
    ctx.fillRect(-2, -2, virtualW + 4, virtualH + 4);
    ctx.restore();
  }

  function computeLocalHalfWidth(distFromStart, distFromEnd, taperLen, halfWidth, tipRatio) {
    if (tipRatio >= 0.999) return halfWidth;
    const env = smoothstep(0, taperLen, distFromStart) * smoothstep(0, taperLen, distFromEnd);
    return halfWidth * (tipRatio + (1 - tipRatio) * env);
  }

  function drawStroke(ctx, stroke, fillStyle, buffers) {
    const xs = stroke.xs;
    const ys = stroke.ys;
    const count = xs.length;
    if (count < 2) return;

    // Very fine hairlines render sharpest via smooth quadratic Bezier stroking with rounded caps.
    if (stroke.halfWidth < 2.15) {
      ctx.strokeStyle = fillStyle;
      ctx.lineWidth = stroke.halfWidth * 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(xs[0], ys[0]);
      if (count === 2) {
        ctx.lineTo(xs[1], ys[1]);
      } else {
        ctx.lineTo((xs[0] + xs[1]) * 0.5, (ys[0] + ys[1]) * 0.5);
        for (let i = 1; i < count - 1; i += 1) {
          ctx.quadraticCurveTo(xs[i], ys[i], (xs[i] + xs[i + 1]) * 0.5, (ys[i] + ys[i + 1]) * 0.5);
        }
        ctx.lineTo(xs[count - 1], ys[count - 1]);
      }
      ctx.stroke();
      return;
    }

    const { leftX, leftY, rightX, rightY, arcLen } = buffers;
    const last = count - 1;
    arcLen[0] = 0;
    for (let i = 1; i < count; i += 1) {
      arcLen[i] = arcLen[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
    }
    const totalLen = arcLen[last];
    if (totalLen < 1e-3) return;

    const halfWidth = stroke.halfWidth;
    const tipRatio = stroke.tipRatio;
    const taperLen = Math.min(totalLen * 0.24, halfWidth * 2.8 + 16);

    const startDx = xs[1] - xs[0];
    const startDy = ys[1] - ys[0];
    const startLen = Math.hypot(startDx, startDy) || 1;
    const startTheta = Math.atan2(startDy, startDx);
    const startNx = -startDy / startLen;
    const startNy = startDx / startLen;

    const endDx = xs[last] - xs[last - 1];
    const endDy = ys[last] - ys[last - 1];
    const endLen = Math.hypot(endDx, endDy) || 1;
    const endTheta = Math.atan2(endDy, endDx);
    const endNx = -endDy / endLen;
    const endNy = endDx / endLen;

    const wStart = halfWidth * tipRatio;
    const wEnd = halfWidth * tipRatio;

    leftX[0] = xs[0] + startNx * wStart;
    leftY[0] = ys[0] + startNy * wStart;
    rightX[0] = xs[0] - startNx * wStart;
    rightY[0] = ys[0] - startNy * wStart;

    for (let i = 1; i < last; i += 1) {
      const tx = xs[i + 1] - xs[i - 1];
      const ty = ys[i + 1] - ys[i - 1];
      const tLen = Math.hypot(tx, ty) || 1;
      const nx = -ty / tLen;
      const ny = tx / tLen;
      const w = computeLocalHalfWidth(arcLen[i], totalLen - arcLen[i], taperLen, halfWidth, tipRatio);
      leftX[i] = xs[i] + nx * w;
      leftY[i] = ys[i] + ny * w;
      rightX[i] = xs[i] - nx * w;
      rightY[i] = ys[i] - ny * w;
    }

    leftX[last] = xs[last] + endNx * wEnd;
    leftY[last] = ys[last] + endNy * wEnd;
    rightX[last] = xs[last] - endNx * wEnd;
    rightY[last] = ys[last] - endNy * wEnd;

    // Closed C1 quadratic B-spline flanks joined by exact tangent semicircular end caps.
    ctx.fillStyle = fillStyle;
    ctx.beginPath();
    ctx.moveTo(leftX[0], leftY[0]);
    if (count === 2) {
      ctx.lineTo(leftX[1], leftY[1]);
    } else {
      ctx.lineTo((leftX[0] + leftX[1]) * 0.5, (leftY[0] + leftY[1]) * 0.5);
      for (let i = 1; i < last; i += 1) {
        ctx.quadraticCurveTo(leftX[i], leftY[i], (leftX[i] + leftX[i + 1]) * 0.5, (leftY[i] + leftY[i + 1]) * 0.5);
      }
    }
    ctx.arc(xs[last], ys[last], wEnd, endTheta + Math.PI * 0.5, endTheta - Math.PI * 0.5, true);
    if (count === 2) {
      ctx.lineTo(rightX[0], rightY[0]);
    } else {
      ctx.lineTo((rightX[last] + rightX[last - 1]) * 0.5, (rightY[last] + rightY[last - 1]) * 0.5);
      for (let i = last - 1; i > 0; i -= 1) {
        ctx.quadraticCurveTo(rightX[i], rightY[i], (rightX[i] + rightX[i - 1]) * 0.5, (rightY[i] + rightY[i - 1]) * 0.5);
      }
    }
    ctx.arc(xs[0], ys[0], wStart, startTheta - Math.PI * 0.5, startTheta - Math.PI * 1.5, true);
    ctx.closePath();
    ctx.fill();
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

    const flowColors = buildFlowColors(palette);
    const field = createFlowField(virtualW, virtualH, distortion, seed);
    const evalColorRank = createColorPassageField(virtualW, virtualH, field, seed);

    if (!(await slicer.maybeYield())) return false;

    const traceMargin = 135;
    const seedMargin = 65;
    const spatial = createSpatialIndex(virtualW, virtualH, traceMargin + 40);

    const flowCurve = Math.pow(flow, 1.35);
    const gapScale = lerp(1.36, 0.72, complexity);
    const widthCompScale = lerp(1.26, 0.84, complexity);
    const dashCountBoost = lerp(1.42, 0.88, flow);
    const jitterAngleMax = 0.115 * (1 - flow) * (1 - flow);

    const tierConfigs = [
      {
        tier: 0,
        label: 'broad',
        r2Count: Math.round(lerp(140, 165, complexity) * lerp(1.25, 0.92, flow)),
        flankParents: null,
        flankSteps: 0,
        minHalfW: 14.5 * widthCompScale,
        maxHalfW: 31.5 * widthCompScale,
        padHalf: 5.4 * gapScale,
        tipRatio: 0.80,
        minLenFactor: lerp(1.45, 2.5, flow),
        minTargetFactor: lerp(2.25, 4.4, flow),
        absMinLen: lerp(50, 130, flow),
        lenMin: lerp(105, 740, flowCurve),
        lenMax: lerp(215, 1720, flowCurve),
        calmSeedLimit: 0.44,
        calmTraceBase: 0.50,
        accentRate: 0.08
      },
      {
        tier: 1,
        label: 'medium',
        r2Count: Math.round(lerp(90, 520, Math.pow(complexity, 0.9)) * dashCountBoost),
        flankParents: [0],
        flankSteps: complexity > 0.05 ? Math.round(lerp(2, 5, complexity)) : 2,
        minHalfW: 6.4 * lerp(1.30, 0.86, complexity),
        maxHalfW: 13.6 * lerp(1.28, 0.88, complexity),
        padHalf: 4.1 * gapScale,
        tipRatio: 0.66,
        minLenFactor: lerp(1.65, 2.9, flow),
        minTargetFactor: lerp(2.4, 4.6, flow),
        absMinLen: lerp(34, 88, flow),
        lenMin: lerp(52, 520, flowCurve),
        lenMax: lerp(112, 1380, flowCurve),
        calmSeedLimit: 0.56,
        calmTraceBase: 0.62,
        accentRate: 0.13
      },
      {
        tier: 2,
        label: 'fine',
        r2Count: complexity < 0.04
          ? 0
          : Math.round(lerp(60, 1480, Math.pow((complexity - 0.04) / 0.96, 1.12)) * dashCountBoost),
        flankParents: complexity < 0.04 ? null : [0, 1],
        flankSteps: complexity < 0.04 ? 0 : Math.round(lerp(2, 4, complexity)),
        minHalfW: 2.35 * lerp(1.18, 0.92, complexity),
        maxHalfW: 5.2 * lerp(1.18, 0.92, complexity),
        padHalf: 3.1 * gapScale,
        tipRatio: 0.48,
        minLenFactor: lerp(1.9, 3.4, flow),
        minTargetFactor: lerp(2.8, 5.2, flow),
        absMinLen: lerp(20, 56, flow),
        lenMin: lerp(28, 350, flowCurve),
        lenMax: lerp(64, 1080, flowCurve),
        calmSeedLimit: 0.66,
        calmTraceBase: 0.72,
        accentRate: 0.17
      },
      {
        tier: 3,
        label: 'hairline',
        r2Count: complexity < 0.14
          ? 0
          : Math.round(lerp(90, 2150, Math.pow((complexity - 0.14) / 0.86, 1.18)) * dashCountBoost),
        flankParents: complexity < 0.14 ? null : [0, 1, 2],
        flankSteps: complexity < 0.14 ? 0 : Math.round(lerp(1, 3, complexity)),
        minHalfW: 0.82,
        maxHalfW: 1.95,
        padHalf: 2.55 * gapScale,
        tipRatio: 1.0,
        minLenFactor: lerp(2.2, 3.8, flow),
        minTargetFactor: lerp(3.4, 6.0, flow),
        absMinLen: lerp(16, 44, flow),
        lenMin: lerp(20, 260, flowCurve),
        lenMax: lerp(48, 880, flowCurve),
        calmSeedLimit: 0.75,
        calmTraceBase: 0.81,
        accentRate: 0.21
      }
    ];

    const backX = new Float32Array(MAX_HALF_POINTS);
    const backY = new Float32Array(MAX_HALF_POINTS);
    const spineX = new Float32Array(MAX_SPINE_POINTS);
    const spineY = new Float32Array(MAX_SPINE_POINTS);
    const tempArc = new Float32Array(MAX_SPINE_POINTS);
    const vel1 = [0, 0, 1];
    const vel2 = [0, 0, 1];

    const strokes = [];
    const strokesByTier = [[], [], [], []];
    const swatchCounts = new Int32Array(flowColors.swatches.length);
    const accentAnchors = [];

    function traceAndCommit(sx, sy, cfg, widthRoll, lengthRoll, colorRoll, accentRoll, toneRoll, angleRoll, calmRoll) {
      if (field.evalCalmMask(sx, sy) > cfg.calmSeedLimit + calmRoll * 0.14) return;

      const focalBoost = cfg.tier === 0
        ? (0.86 + 0.28 * field.evalFocalWeight(sx, sy))
        : (cfg.tier === 1 ? (0.92 + 0.16 * field.evalFocalWeight(sx, sy)) : 1.0);
      const halfWidth = lerp(cfg.minHalfW, cfg.maxHalfW, widthRoll * widthRoll * 0.55 + widthRoll * 0.45) * focalBoost;
      const padHalf = cfg.padHalf;
      const queryR = halfWidth + padHalf;

      if (spatial.collides(sx, sy, queryR)) return;

      const ds = clamp(halfWidth * 0.65 + 2.2, 3.0, 7.0);
      const targetLen = Math.max(lerp(cfg.lenMin, cfg.lenMax, lengthRoll), halfWidth * 2 * cfg.minTargetFactor);
      const minLen = Math.max(halfWidth * 2 * cfg.minLenFactor, cfg.absMinLen);
      const maxTurnPerStep = ds / Math.max(1.55 * halfWidth, 8.0);
      const calmStop = cfg.calmTraceBase + calmRoll * 0.24;

      const angleOff = (angleRoll - 0.5) * 2 * jitterAngleMax;
      const cosOff = Math.cos(angleOff);
      const sinOff = Math.sin(angleOff);

      const minBoundX = -traceMargin;
      const maxBoundX = virtualW + traceMargin;
      const minBoundY = -traceMargin;
      const maxBoundY = virtualH + traceMargin;

      const selfSkip = Math.ceil((2.4 * queryR) / ds) + 2;
      const selfMinDistSq = (2.0 * queryR) * (2.0 * queryR);

      // Trace backward from seed point.
      let cx = sx;
      let cy = sy;
      backX[0] = cx;
      backY[0] = cy;
      let backCount = 0;
      let backLen = 0;
      let prevVx = 0;
      let prevVy = 0;
      let cumTurn = 0;
      const maxBackSteps = Math.min(MAX_HALF_POINTS - 1, Math.ceil((targetLen * 0.5) / ds));

      for (let step = 1; step <= maxBackSteps; step += 1) {
        field.sampleVelocity(cx, cy, vel1);
        if (vel1[2] < MIN_FIELD_MAG) break;
        const vx1 = -(vel1[0] * cosOff - vel1[1] * sinOff);
        const vy1 = -(vel1[0] * sinOff + vel1[1] * cosOff);

        field.sampleVelocity(cx + vx1 * (ds * 0.5), cy + vy1 * (ds * 0.5), vel2);
        if (vel2[2] < MIN_FIELD_MAG) break;
        const vx = -(vel2[0] * cosOff - vel2[1] * sinOff);
        const vy = -(vel2[0] * sinOff + vel2[1] * cosOff);

        if (step > 1) {
          const dot = prevVx * vx + prevVy * vy;
          if (dot < 0.25) break;
          const turn = Math.acos(clamp(dot, -1, 1));
          if (turn > maxTurnPerStep) break;
          cumTurn += turn;
          if (cumTurn > Math.PI * 1.45) break;
        }

        const nx = cx + vx * ds;
        const ny = cy + vy * ds;
        if (nx < minBoundX || nx > maxBoundX || ny < minBoundY || ny > maxBoundY) break;
        if (field.evalCalmMask(nx, ny) > calmStop) break;
        if (spatial.collides(nx, ny, queryR)) break;

        let selfHit = false;
        const checkLimit = step - selfSkip;
        for (let k = 0; k <= checkLimit; k += 2) {
          const dx = nx - backX[k];
          const dy = ny - backY[k];
          if (dx * dx + dy * dy < selfMinDistSq) {
            selfHit = true;
            break;
          }
        }
        if (selfHit) break;

        cx = nx;
        cy = ny;
        prevVx = vx;
        prevVy = vy;
        backX[step] = cx;
        backY[step] = cy;
        backCount = step;
        backLen += ds;
      }

      // Copy reversed backward trace into unified spine buffer.
      let count = 0;
      for (let i = backCount; i >= 0; i -= 1) {
        spineX[count] = backX[i];
        spineY[count] = backY[i];
        count += 1;
      }

      // Trace forward using remaining length budget so strokes blocked on one side can still sweep freely.
      cx = sx;
      cy = sy;
      if (backCount >= 1) {
        const inDx = sx - backX[1];
        const inDy = sy - backY[1];
        const inLen = Math.hypot(inDx, inDy) || 1;
        prevVx = inDx / inLen;
        prevVy = inDy / inLen;
      } else {
        prevVx = 0;
        prevVy = 0;
      }
      let fwdLen = 0;
      const remainLen = Math.max(targetLen * 0.5, targetLen - backLen);
      const maxFwdSteps = Math.min(MAX_SPINE_POINTS - count, Math.ceil(remainLen / ds));

      for (let step = 1; step <= maxFwdSteps; step += 1) {
        field.sampleVelocity(cx, cy, vel1);
        if (vel1[2] < MIN_FIELD_MAG) break;
        const vx1 = vel1[0] * cosOff - vel1[1] * sinOff;
        const vy1 = vel1[0] * sinOff + vel1[1] * cosOff;

        field.sampleVelocity(cx + vx1 * (ds * 0.5), cy + vy1 * (ds * 0.5), vel2);
        if (vel2[2] < MIN_FIELD_MAG) break;
        const vx = vel2[0] * cosOff - vel2[1] * sinOff;
        const vy = vel2[0] * sinOff + vel2[1] * cosOff;

        if (step > 1 || backCount >= 1) {
          const dot = prevVx * vx + prevVy * vy;
          if (dot < 0.25) break;
          const turn = Math.acos(clamp(dot, -1, 1));
          if (turn > maxTurnPerStep) break;
          cumTurn += turn;
          if (cumTurn > Math.PI * 2.35) break;
        }

        const nx = cx + vx * ds;
        const ny = cy + vy * ds;
        if (nx < minBoundX || nx > maxBoundX || ny < minBoundY || ny > maxBoundY) break;
        if (field.evalCalmMask(nx, ny) > calmStop) break;
        if (spatial.collides(nx, ny, queryR)) break;

        let selfHit = false;
        const checkLimit = count - 1 - selfSkip;
        for (let k = 0; k <= checkLimit; k += 2) {
          const dx = nx - spineX[k];
          const dy = ny - spineY[k];
          if (dx * dx + dy * dy < selfMinDistSq) {
            selfHit = true;
            break;
          }
        }
        if (selfHit) break;

        cx = nx;
        cy = ny;
        prevVx = vx;
        prevVy = vy;
        spineX[count] = cx;
        spineY[count] = cy;
        count += 1;
        fwdLen += ds;
      }

      const totalLen = backLen + fwdLen;
      if (count < 3 || totalLen < minLen) return;

      // Drop strokes that only barely graze the viewport border so no stubby edge crumbs appear.
      let visibleSteps = 0;
      const visPad = halfWidth;
      for (let i = 0; i < count; i += 1) {
        const px = spineX[i];
        const py = spineY[i];
        if (px >= -visPad && px <= virtualW + visPad && py >= -visPad && py <= virtualH + visPad) {
          visibleSteps += 1;
        }
      }
      const visibleLen = Math.max(0, visibleSteps - 1) * ds;
      const minVisLen = Math.min(minLen * 0.72, Math.max(halfWidth * 1.9, 20));
      if (visibleLen < minVisLen) return;

      // Commit actual tapered capsule disks into the spatial index so finer strokes hug tapered tips evenly.
      tempArc[0] = 0;
      for (let i = 1; i < count; i += 1) {
        tempArc[i] = tempArc[i - 1] + ds;
      }
      const taperLen = Math.min(totalLen * 0.24, halfWidth * 2.8 + 16);
      const commitStride = halfWidth > 14 ? 2 : 1;
      for (let i = 0; i < count; i += commitStride) {
        const localW = computeLocalHalfWidth(tempArc[i], totalLen - tempArc[i], taperLen, halfWidth, cfg.tipRatio);
        spatial.insertCircle(spineX[i], spineY[i], localW + padHalf);
      }
      if ((count - 1) % commitStride !== 0) {
        const endW = halfWidth * cfg.tipRatio;
        spatial.insertCircle(spineX[count - 1], spineY[count - 1], endW + padHalf);
      }

      const xs = new Float32Array(count);
      const ys = new Float32Array(count);
      for (let i = 0; i < count; i += 1) {
        xs[i] = spineX[i];
        ys[i] = spineY[i];
      }

      const midIdx = count >> 1;
      const midX = xs[midIdx];
      const midY = ys[midIdx];
      const rawRank = evalColorRank(midX, midY);
      const jitteredRank = clamp(rawRank + (colorRoll - 0.5) * 0.05, 0, 1);

      let swatchIndex = -1;

      // Echo nearby rare accent anchors on medium/fine strokes so minor colors form cohesive mini passages.
      if (cfg.tier >= 1 && accentAnchors.length > 0 && accentRoll < 0.34) {
        const echoRadiusSq = (halfWidth * 5 + 75) * (halfWidth * 5 + 75);
        for (let a = 0; a < accentAnchors.length; a += 1) {
          const anc = accentAnchors[a];
          if (anc.echoes >= 3) continue;
          const dx = midX - anc.x;
          const dy = midY - anc.y;
          if (dx * dx + dy * dy < echoRadiusSq) {
            swatchIndex = anc.swatchIndex;
            anc.echoes += 1;
            break;
          }
        }
      }

      // Gently seed any missing palette color once its natural rank band is approached.
      if (swatchIndex === -1 && cfg.tier >= 1 && flowColors.requiredCount > 1) {
        let bestMissing = -1;
        let bestRankDist = 0.26;
        for (let c = 0; c < flowColors.requiredCount; c += 1) {
          if (swatchCounts[c] === 0) {
            const d = Math.abs(rawRank - flowColors.swatchMidRank[c]);
            if (d < bestRankDist) {
              bestRankDist = d;
              bestMissing = c;
            }
          }
        }
        if (bestMissing !== -1) {
          swatchIndex = bestMissing;
          accentAnchors.push({ x: midX, y: midY, swatchIndex: bestMissing, echoes: 0 });
        }
      }

      if (swatchIndex === -1) {
        if (accentRoll < cfg.accentRate) {
          swatchIndex = flowColors.pickAccentSwatch(colorRoll);
        } else {
          swatchIndex = flowColors.pickSwatchByRank(jitteredRank);
        }
      }

      swatchCounts[swatchIndex] += 1;

      const stroke = {
        xs,
        ys,
        halfWidth,
        padHalf,
        tipRatio: cfg.tipRatio,
        tier: cfg.tier,
        swatchIndex,
        toneRoll,
        rawRank
      };
      strokes.push(stroke);
      strokesByTier[cfg.tier].push(stroke);
    }

    for (let t = 0; t < tierConfigs.length; t += 1) {
      const cfg = tierConfigs[t];

      // Flank-aligned pass seeds strokes parallel to wider placed bands for crisp, evenly combed ribbons.
      if (cfg.flankParents && cfg.flankSteps > 0) {
        const flankRng = createRng(hashSeed(seed, `flow-${cfg.label}-flank`));
        let ops = 0;
        const stepCount = Math.min(cfg.flankSteps, FLANK_FRACS.length);
        const focalScaleCap = cfg.tier === 1 ? 1.09 : 1.0;

        for (let s = 0; s < stepCount; s += 1) {
          const frac = FLANK_FRACS[s];
          for (let p = 0; p < cfg.flankParents.length; p += 1) {
            const parents = strokesByTier[cfg.flankParents[p]];
            const maxParents = cfg.tier === 3 ? Math.min(parents.length, 240) : parents.length;
            for (let pi = 0; pi < maxParents; pi += 1) {
              ops += 1;
              if ((ops & 31) === 0 && !(await slicer.maybeYield())) return false;

              const parent = parents[pi];
              const pCount = parent.xs.length;
              if (pCount < 5) continue;

              const idx = clamp(Math.floor(frac * (pCount - 2)) + 1, 1, pCount - 2);
              const tx = parent.xs[idx + 1] - parent.xs[idx - 1];
              const ty = parent.ys[idx + 1] - parent.ys[idx - 1];
              const tLen = Math.hypot(tx, ty);
              if (tLen < 1e-4) continue;
              const nx = -ty / tLen;
              const ny = tx / tLen;

              for (let side = -1; side <= 1; side += 2) {
                const widthRoll = flankRng();
                const lengthRoll = flankRng();
                const colorRoll = flankRng();
                const accentRoll = flankRng();
                const toneRoll = flankRng();
                const angleRoll = flankRng();
                const calmRoll = flankRng();

                const estHalfW = lerp(cfg.minHalfW, cfg.maxHalfW, widthRoll * widthRoll * 0.55 + widthRoll * 0.45) * focalScaleCap;
                const offsetDist = parent.halfWidth + estHalfW + parent.padHalf + cfg.padHalf + 1.6;
                const sx = parent.xs[idx] + nx * side * offsetDist;
                const sy = parent.ys[idx] + ny * side * offsetDist;
                if (sx < -seedMargin || sx > virtualW + seedMargin || sy < -seedMargin || sy > virtualH + seedMargin) {
                  continue;
                }
                traceAndCommit(sx, sy, cfg, widthRoll, lengthRoll, colorRoll, accentRoll, toneRoll, angleRoll, calmRoll);
              }
            }
          }
        }
      }

      // Stratified R2 pass fills remaining open channels evenly across the full frame without reshuffling.
      if (cfg.r2Count > 0) {
        const r2Rng = createRng(hashSeed(seed, `flow-${cfg.label}-r2`));
        const offsetU = r2Rng();
        const offsetV = r2Rng();
        const spanW = virtualW + seedMargin * 2;
        const spanH = virtualH + seedMargin * 2;

        for (let i = 0; i < cfg.r2Count; i += 1) {
          if ((i & 31) === 0 && !(await slicer.maybeYield())) return false;

          const jitterX = (r2Rng() - 0.5) * 0.032;
          const jitterY = (r2Rng() - 0.5) * 0.032;
          const widthRoll = r2Rng();
          const lengthRoll = r2Rng();
          const colorRoll = r2Rng();
          const accentRoll = r2Rng();
          const toneRoll = r2Rng();
          const angleRoll = r2Rng();
          const calmRoll = r2Rng();

          const rx = (offsetU + (i + 1) * R2_A1 + jitterX + 1) % 1;
          const ry = (offsetV + (i + 1) * R2_A2 + jitterY + 1) % 1;
          const sx = -seedMargin + rx * spanW;
          const sy = -seedMargin + ry * spanH;

          traceAndCommit(sx, sy, cfg, widthRoll, lengthRoll, colorRoll, accentRoll, toneRoll, angleRoll, calmRoll);
        }
      }
    }

    // Guarantee every single shape palette color is noticeably present even in 12-color low-complexity renders.
    if (flowColors.requiredCount > 1 && strokes.length >= flowColors.requiredCount) {
      for (let c = 0; c < flowColors.requiredCount; c += 1) {
        if (swatchCounts[c] > 0) continue;
        const targetRank = flowColors.swatchMidRank[c];
        let bestIdx = -1;
        let bestScore = Infinity;
        for (let i = 0; i < strokes.length; i += 1) {
          const st = strokes[i];
          if (swatchCounts[st.swatchIndex] < 2) continue;
          // Prefer a well-visible medium or broad stroke closest to this color's natural passage rank.
          const tierPenalty = st.tier === 3 ? 0.35 : (st.tier === 0 ? 0.14 : 0);
          const score = Math.abs(st.rawRank - targetRank) + tierPenalty;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
        if (bestIdx !== -1) {
          const chosen = strokes[bestIdx];
          swatchCounts[chosen.swatchIndex] -= 1;
          chosen.swatchIndex = c;
          swatchCounts[c] += 1;
        }
      }
    }

    if (!(await slicer.maybeYield())) return false;

    renderBackground(ctx, width, height, virtualW, virtualH, scale, field, flowColors);

    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;

    const drawBuffers = {
      leftX: new Float32Array(MAX_SPINE_POINTS),
      leftY: new Float32Array(MAX_SPINE_POINTS),
      rightX: new Float32Array(MAX_SPINE_POINTS),
      rightY: new Float32Array(MAX_SPINE_POINTS),
      arcLen: new Float32Array(MAX_SPINE_POINTS)
    };

    for (let i = 0; i < strokes.length; i += 1) {
      if ((i & 63) === 0 && !(await slicer.maybeYield())) {
        ctx.restore();
        return false;
      }
      const stroke = strokes[i];
      const color = flowColors.resolveStrokeColor(stroke.swatchIndex, stroke.toneRoll);
      drawStroke(ctx, stroke, rgbString(color), drawBuffers);
    }

    ctx.restore();

    if (!(await slicer.maybeYield())) return false;
    applyPaperTooth(ctx, virtualW, virtualH, scale, seed);

    return Boolean(await slicer.maybeYield());
  }

  engine.registerStyle('flow', {
    label: 'Flow',
    background: true,
    draw
  });
})();
