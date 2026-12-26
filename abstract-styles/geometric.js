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
    rgbToOklab,
    shiftOklabColor,
    rgbaString
  } = engine.core;

  const TAU = Math.PI * 2;
  const HALF_PI = Math.PI * 0.5;
  const SEAM_OVERLAP = 0.6;
  const QUARTER_CENTROID = 0.42;
  const MAX_FLOW_ARCS = 8;
  const MAX_FLOW_ECHOES = 5;
  const MAX_FLOW_BARS = 15;
  const SPLIT_THRESHOLD = 0.5;
  const MIN_SLIVER_SIZE = 12;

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

    const secDir2 = -secDir;
    const secRoom2 = secDir2 > 0 ? secUp : secDown;
    let secTone2 = secRoom2 >= 0.14
      ? shiftOklabExact(secondary, secDir2 * Math.min(0.15, secRoom2 * 0.65), secDir2 < 0 ? 1.03 : 0.96)
      : shiftOklabExact(secondary, secDir * Math.min(0.28, secRoom * 0.85), secDir < 0 ? 1.04 : 0.94);
    if (oklabDist(secTone2, bgColor) < 0.145) {
      secTone2 = shiftOklabExact(secondary, dir * Math.min(0.45, mainRoom * 0.86), dir < 0 ? 1.03 : 0.94);
    }

    return [secondary, bgTone1, secTone1, bgTone2, secTone2];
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

  // Maps a desired world-space corner apex (ax, ay) and rotation theta to the quarter-circle's
  // pivot (cx, cy) so its local apex (-r * QUARTER_CENTROID, -r * QUARTER_CENTROID) lands exactly at (ax, ay).
  function quarterCenterForApex(ax, ay, r, theta) {
    const lx = -r * QUARTER_CENTROID;
    const ly = -r * QUARTER_CENTROID;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    return {
      cx: ax - (lx * cosT - ly * sinT),
      cy: ay - (lx * sinT + ly * cosT)
    };
  }

  function buildGeometricColors(palette) {
    const entries = palette.entries;
    const entryCount = entries.length;
    const bgColor = clampBgColor(entries[0]);

    const rawSwatches = [];
    let requiredCount = 0;

    if (entryCount === 1) {
      const tones = buildSingleColorTones(bgColor);
      for (let i = 0; i < tones.length; i += 1) {
        rawSwatches.push(tones[i]);
      }
    } else if (entryCount === 2) {
      const twoSwatches = buildTwoColorSwatches(bgColor, entries[1]);
      for (let i = 0; i < twoSwatches.length; i += 1) {
        rawSwatches.push(twoSwatches[i]);
      }
      requiredCount = 2;
    } else {
      for (let i = 1; i < entryCount; i += 1) {
        rawSwatches.push(entries[i]);
      }
      requiredCount = rawSwatches.length;
    }

    const minContrast = 0.145;
    const swatches = adjustSwatchesForContrast(rawSwatches, bgColor, minContrast);

    // Dominant-weighted CDF over shape swatches for 3+ colour palettes.
    const shapeCount = swatches.length;
    const shapeCdf = new Float32Array(shapeCount);
    const decay = shapeCount <= 3 ? 0.68 : 0.74;
    let totalW = 0;
    for (let i = 0; i < shapeCount; i += 1) {
      totalW += Math.pow(decay, i);
    }
    let runningW = 0;
    for (let i = 0; i < shapeCount; i += 1) {
      runningW += Math.pow(decay, i) / totalW;
      shapeCdf[i] = runningW;
    }
    shapeCdf[shapeCount - 1] = 1;

    // Crisp drafting ink for fine hairlines, crosshairs, and delicate grid hatches:
    // tinted subtly from the ground and placed in the lightness direction with more room.
    const inkDir = (0.96 - bgColor.L) >= (bgColor.L - 0.05) ? 1 : -1;
    const targetInkL = inkDir > 0
      ? clamp(bgColor.L + 0.42, 0.72, 0.91)
      : clamp(bgColor.L - 0.42, 0.15, 0.34);
    const inkChromaScale = bgColor.C > 0.004 ? clamp(0.028 / bgColor.C, 0.12, 0.45) : 0;
    const inkColor = shiftOklabExact(bgColor, targetInkL - bgColor.L, inkChromaScale);

    // Subtle ground sheen stays very close to the real palette background colour.
    const bgLightT = smoothstep(0.15, 0.85, bgColor.L);
    const bgGlow = shiftOklabExact(bgColor, lerp(0.016, 0.011, bgLightT), 0.97);
    const bgEdge = shiftOklabExact(bgColor, lerp(-0.013, -0.017, bgLightT), 0.98);

    // Multiply overprinting mimics silkscreen ink only on pale low-chroma paper;
    // on saturated or darker grounds a translucent glaze avoids near-black mud.
    const canMultiplyOverprint = bgColor.L >= 0.84 && bgColor.C < 0.045;
    const overprintGlazeAlpha = lerp(0.76, 0.82, smoothstep(0.20, 0.82, bgColor.L));

    function pickColorIndex(roll, preferDominant) {
      if (entryCount === 1) {
        const limit = preferDominant ? 3 : swatches.length;
        return Math.min(limit - 1, Math.floor(roll * limit));
      }
      if (entryCount === 2) {
        if (preferDominant) return roll < 0.62 ? 0 : 1;
        if (roll < 0.42) return 0;
        if (roll < 0.64) return 1;
        if (roll < 0.80) return 2;
        if (roll < 0.92) return 3;
        return 4;
      }
      const target = preferDominant
        ? roll * shapeCdf[Math.min(shapeCount, 3) - 1]
        : roll;
      for (let i = 0; i < shapeCount; i += 1) {
        if (target <= shapeCdf[i]) return i;
      }
      return shapeCount - 1;
    }

    function resolveTone(swatchIndex, toneShift) {
      const base = swatches[swatchIndex % swatches.length];
      if (!toneShift || Math.abs(toneShift) < 0.005) return base;
      let candidate = shiftOklabExact(base, toneShift, toneShift < 0 ? 1.04 : 0.96);
      if (oklabDist(candidate, bgColor) < minContrast * 0.9) {
        candidate = shiftOklabExact(base, -toneShift, toneShift > 0 ? 1.04 : 0.96);
      }
      return oklabDist(candidate, bgColor) >= minContrast * 0.9 ? candidate : base;
    }

    function pickContrastingSwatch(avoidIndex, roll) {
      const count = swatches.length;
      if (count <= 1) return 0;
      const avoid = swatches[avoidIndex % count];
      let bestIdx = (avoidIndex + 1) % count;
      let bestScore = -1;
      for (let i = 0; i < count; i += 1) {
        if (i === avoidIndex) continue;
        const dist = oklabDist(avoid, swatches[i]);
        const jitter = ((i * 0.37 + roll) % 1) * 0.08;
        if (dist + jitter > bestScore) {
          bestScore = dist + jitter;
          bestIdx = i;
        }
      }
      return bestIdx;
    }

    return {
      bgColor,
      bgGlow,
      bgEdge,
      inkColor,
      swatches,
      requiredCount,
      canMultiplyOverprint,
      overprintGlazeAlpha,
      pickColorIndex,
      resolveTone,
      pickContrastingSwatch
    };
  }

  function makeRailCoords(totalLength, count, rng) {
    // Harmonic irregular module spans inspired by golden-ratio Swiss poster grids.
    const raw = [];
    let sum = 0;
    for (let i = 0; i < count; i += 1) {
      const span = 0.68 + rng() * 0.92;
      raw.push(span);
      sum += span;
    }
    const coords = [0];
    let acc = 0;
    for (let i = 0; i < count - 1; i += 1) {
      acc += (raw[i] / sum) * totalLength;
      coords.push(acc);
    }
    coords.push(totalLength);
    return coords;
  }

  function makeDistortSpec(role, rng, constructMaxAngle) {
    const randAngle = (rng() - 0.5) * 2;
    const randShift = 0.55 + rng() * 0.75;
    const shearSign = rng() < 0.5 ? 1 : -1;
    const alignAxis = rng() < 0.58;
    const eccentricAngle = rng() * TAU;

    if (role === 'hero') {
      return {
        role,
        shiftScale: 0.026 * randShift,
        angleMax: alignAxis ? constructMaxAngle * 0.45 : randAngle * 0.42,
        shearMax: shearSign * lerp(0.06, 0.14, rng()),
        eccentricAngle,
        eccentricScale: lerp(0.10, 0.24, rng())
      };
    }
    if (role === 'primary') {
      return {
        role,
        shiftScale: 0.068 * randShift,
        angleMax: alignAxis ? constructMaxAngle * 0.85 : randAngle * 0.62,
        shearMax: shearSign * lerp(0.10, 0.24, rng()),
        eccentricAngle,
        eccentricScale: lerp(0.12, 0.28, rng())
      };
    }
    if (role === 'secondary') {
      return {
        role,
        shiftScale: 0.095 * randShift,
        angleMax: alignAxis ? constructMaxAngle * 1.05 : randAngle * 0.88,
        shearMax: shearSign * lerp(0.12, 0.28, rng()),
        eccentricAngle,
        eccentricScale: lerp(0.14, 0.30, rng())
      };
    }
    return {
      role,
      shiftScale: 0.128 * randShift,
      angleMax: alignAxis ? constructMaxAngle * 1.2 : randAngle * 1.15,
      shearMax: shearSign * lerp(0.14, 0.30, rng()),
      eccentricAngle,
      eccentricScale: lerp(0.15, 0.32, rng())
    };
  }

  function makeRigidGroup(pivotX, pivotY, role, rng, constructMaxAngle) {
    return {
      kind: 'rigid',
      pivotX,
      pivotY,
      distort: makeDistortSpec(role, rng, constructMaxAngle)
    };
  }

  function makeParallelDistortSpec(role, rng, constructMaxAngle, scale) {
    const spec = makeDistortSpec(role, rng, constructMaxAngle);
    spec.angleMax = constructMaxAngle * (scale || 0.75);
    spec.shiftScale *= 0.65;
    return spec;
  }

  function buildComposition(virtualW, virtualH, colors, seed) {
    const armRng = createRng(hashSeed(seed, 'geo-armature'));
    const coreRng = createRng(hashSeed(seed, 'geo-core'));
    const subRng = createRng(hashSeed(seed, 'geo-subdiv'));
    const detailRng = createRng(hashSeed(seed, 'geo-details'));
    const distRng = createRng(hashSeed(seed, 'geo-distort'));

    const minDim = Math.min(virtualW, virtualH);
    const maxDim = Math.max(virtualW, virtualH);
    const isPortrait = virtualH > virtualW * 1.08;
    const archetype = Math.floor(armRng() * 4);
    const flipX = armRng() < 0.5;
    const flipY = armRng() < 0.5;

    // Coherent Constructivist tilt direction shared across distorted rails and wedges.
    const tiltSign = distRng() < 0.5 ? 1 : -1;
    const constructMaxAngle = tiltSign * lerp(0.32, 0.58, distRng());

    const shapes = [];
    let nextId = 0;

    function addShape(def) {
      const id = nextId;
      nextId += 1;
      shapes.push({
        id,
        reveal: def.reveal !== undefined ? def.reveal : 0,
        layer: def.layer !== undefined ? def.layer : 2,
        role: def.role || 'secondary',
        type: def.type,
        cx: def.cx,
        cy: def.cy,
        baseAngle: def.baseAngle || 0,
        swatchIndex: def.swatchIndex !== undefined ? def.swatchIndex : 0,
        swatchIndex2: def.swatchIndex2,
        toneShift: def.toneShift || 0,
        toneShift2: def.toneShift2 || 0,
        overprint: Boolean(def.overprint),
        useInk: Boolean(def.useInk),
        alpha: def.alpha !== undefined ? def.alpha : 1,
        area: def.area || 0,
        geom: def.geom,
        distort: def.distort || makeDistortSpec(def.role || 'secondary', distRng, constructMaxAngle),
        isFlow: Boolean(def.isFlow),
        flowFade: def.flowFade !== undefined ? def.flowFade : 1,
        lockColor: Boolean(def.lockColor),
        group: def.group || null,
        split: def.split || null,
        barMeta: def.barMeta || null,
        echoMeta: def.echoMeta || null,
        arcIndex: def.arcIndex !== undefined ? def.arcIndex : 0
      });
    }

    function mapX(normX) {
      return (flipX ? 1 - normX : normX) * virtualW;
    }

    function mapY(normY) {
      return (flipY ? 1 - normY : normY) * virtualH;
    }

    function mapQuad(q) {
      // Quadrant index: 0 = BR, 1 = BL, 2 = TL, 3 = TR (angle starts at q * HALF_PI).
      let dx = (q === 0 || q === 3) ? 1 : -1;
      let dy = (q === 0 || q === 1) ? 1 : -1;
      if (flipX) dx = -dx;
      if (flipY) dy = -dy;
      if (dx > 0 && dy > 0) return 0;
      if (dx < 0 && dy > 0) return 1;
      if (dx < 0 && dy < 0) return 2;
      return 3;
    }

    let focalX = mapX(0.38);
    let focalY = mapY(0.46);
    let heroR = minDim * 0.28;
    let calmX = mapX(0.79);
    let calmY = mapY(0.68);
    let calmR = minDim * 0.27;
    let mainRailX = focalX;
    let mainRailY = focalY;
    const anchorsForFlow = [];

    function inCalmCore(px, py, pad) {
      return Math.hypot(px - calmX, py - calmY) < Math.max(20, calmR - (pad || 0));
    }

    function populateCell(x0, y0, w, h, depth, maxDepth, baseReveal, isCalmCell) {
      const cx = x0 + w * 0.5;
      const cy = y0 + h * 0.5;
      const cellMin = Math.min(w, h);
      const cellMax = Math.max(w, h);

      if (isCalmCell) {
        // Reserve calm cells for breathing space; at higher complexity allow only delicate drafting accents.
        if (depth === 0 && subRng() < 0.72) {
          addShape({
            reveal: lerp(0.42, 0.78, subRng()),
            layer: 6,
            role: 'detail',
            type: 'hairline',
            cx,
            cy,
            baseAngle: 0,
            useInk: true,
            alpha: 0.30,
            area: cellMax * 1.2,
            geom: { x1: -w * 0.36, y1: 0, x2: w * 0.36, y2: 0, width: 1.0, cross: true }
          });
        }
        return;
      }

      const canSplit = depth < maxDepth && cellMin > minDim * 0.08 && cellMax > minDim * 0.12;
      if (canSplit && subRng() < (depth === 0 ? 0.78 : 0.56)) {
        const splitVertical = w > h * 1.15 ? true : (h > w * 1.15 ? false : subRng() < 0.5);
        const ratio = lerp(0.36, 0.64, subRng());
        const nextRevealA = clamp(baseReveal + lerp(0.06, 0.15, subRng()), 0.06, 0.94);
        const nextRevealB = clamp(baseReveal + lerp(0.10, 0.22, subRng()), 0.08, 0.96);
        if (splitVertical) {
          const w1 = w * ratio;
          populateCell(x0, y0, w1, h, depth + 1, maxDepth, nextRevealA, false);
          populateCell(x0 + w1, y0, w - w1, h, depth + 1, maxDepth, nextRevealB, false);
        } else {
          const h1 = h * ratio;
          populateCell(x0, y0, w, h1, depth + 1, maxDepth, nextRevealA, false);
          populateCell(x0, y0 + h1, w, h - h1, depth + 1, maxDepth, nextRevealB, false);
        }
        return;
      }

      if (inCalmCore(cx, cy, cellMin * 0.25)) return;
      if (subRng() < 0.18) return;

      const kindRoll = subRng();
      const sw1 = colors.pickColorIndex(subRng(), depth === 0);
      const sw2 = colors.pickContrastingSwatch(sw1, subRng());
      const reveal = clamp(baseReveal + depth * 0.15 + subRng() * 0.14, 0.08, 0.97);
      const role = depth === 0 ? 'secondary' : 'accent';
      const overprint = depth >= 1 && subRng() < 0.16;

      if (kindRoll < 0.18) {
        const q = Math.floor(subRng() * 4);
        const r = cellMin * lerp(0.74, 1.0, subRng());
        const ax = (q === 0 || q === 3) ? x0 : x0 + w;
        const ay = (q === 0 || q === 1) ? y0 : y0 + h;
        const theta = q * HALF_PI;
        const center = quarterCenterForApex(ax, ay, r, theta);
        addShape({
          reveal,
          layer: overprint ? 5 : 3,
          role,
          type: 'quarterCircle',
          cx: center.cx,
          cy: center.cy,
          baseAngle: theta,
          swatchIndex: sw1,
          overprint,
          area: Math.PI * r * r * 0.25,
          geom: { r }
        });
      } else if (kindRoll < 0.33) {
        const diagFlip = subRng() < 0.5;
        addShape({
          reveal,
          layer: 3,
          role,
          type: 'splitRect',
          cx,
          cy,
          baseAngle: 0,
          swatchIndex: sw1,
          swatchIndex2: sw2,
          area: w * h,
          geom: { w, h, diagFlip }
        });
      } else if (kindRoll < 0.47) {
        const r = cellMin * lerp(0.32, 0.48, subRng());
        const isRing = subRng() < 0.42;
        addShape({
          reveal,
          layer: overprint ? 5 : 3,
          role,
          type: isRing ? 'ring' : 'circle',
          cx,
          cy,
          baseAngle: 0,
          swatchIndex: sw1,
          overprint,
          area: isRing ? Math.PI * r * r * 0.48 : Math.PI * r * r,
          geom: isRing ? { rOuter: r, rInner: r * lerp(0.46, 0.70, subRng()) } : { r }
        });
      } else if (kindRoll < 0.61) {
        const r = cellMin * lerp(0.44, 0.50, subRng());
        const orient = Math.floor(subRng() * 4) * HALF_PI;
        addShape({
          reveal,
          layer: overprint ? 5 : 3,
          role,
          type: 'halfCircle',
          cx,
          cy,
          baseAngle: orient,
          swatchIndex: sw1,
          overprint,
          area: Math.PI * r * r * 0.5,
          geom: { r }
        });
      } else if (kindRoll < 0.74) {
        const horiz = w >= h;
        const barW = horiz ? w : w * lerp(0.24, 0.52, subRng());
        const barH = horiz ? h * lerp(0.24, 0.52, subRng()) : h;
        addShape({
          reveal,
          layer: overprint ? 5 : 3,
          role,
          type: 'rect',
          cx,
          cy,
          baseAngle: 0,
          swatchIndex: sw1,
          overprint,
          area: barW * barH,
          geom: { w: barW, h: barH }
        });
      } else if (kindRoll < 0.84) {
        const corner = Math.floor(subRng() * 4);
        const odd = (corner & 1) === 1;
        const triScale = lerp(0.80, 1.0, subRng());
        const triW = (odd ? h : w) * triScale;
        const triH = (odd ? w : h) * triScale;
        addShape({
          reveal,
          layer: overprint ? 5 : 3,
          role,
          type: 'triangle',
          cx,
          cy,
          baseAngle: corner * HALF_PI,
          swatchIndex: sw1,
          overprint,
          area: triW * triH * 0.5,
          geom: { w: triW, h: triH, right: true }
        });
      } else if (kindRoll < 0.92) {
        const horiz = subRng() < 0.5;
        addShape({
          reveal: clamp(reveal + 0.08, 0.22, 0.98),
          layer: 3,
          role: 'detail',
          type: 'lineGrid',
          cx,
          cy,
          baseAngle: horiz ? 0 : HALF_PI,
          swatchIndex: sw1,
          useInk: subRng() < 0.55,
          alpha: 0.78,
          area: w * h * 0.24,
          geom: {
            w: (horiz ? w : h) * 0.9,
            h: (horiz ? h : w) * 0.9,
            spacing: clamp(cellMin * 0.085, 7, 13),
            lineWidth: clamp(cellMin * 0.012, 1.1, 2.0),
            clipCircle: subRng() < 0.32
          }
        });
      } else {
        const spacing = clamp(cellMin * 0.145, 11, 22);
        const cols = clamp(Math.floor((w * 0.84) / spacing), 3, 9);
        const rows = clamp(Math.floor((h * 0.84) / spacing), 3, 9);
        addShape({
          reveal: clamp(reveal + 0.10, 0.26, 0.98),
          layer: 3,
          role: 'detail',
          type: 'dotGrid',
          cx,
          cy,
          baseAngle: 0,
          swatchIndex: sw1,
          useInk: subRng() < 0.45,
          alpha: 0.85,
          area: cols * rows * 18,
          geom: {
            cols,
            rows,
            spacing,
            dotR: clamp(spacing * 0.175, 1.9, 3.8),
            clipCircle: subRng() < 0.28
          }
        });
      }
    }

    // =========================================================================
    // ARCHETYPE 0: SWISS MODULAR GRID
    // =========================================================================
    if (archetype === 0) {
      const colCount = isPortrait ? 4 : 5;
      const rowCount = isPortrait ? 5 : 4;
      const gridX = makeRailCoords(virtualW, colCount, armRng);
      const gridY = makeRailCoords(virtualH, rowCount, armRng);

      const heroCol = flipX ? (colCount - 3) : 1;
      const heroRow = flipY ? (rowCount - 3) : 0;
      const hx0 = gridX[heroCol];
      const hx1 = gridX[heroCol + 2];
      const hy0 = gridY[heroRow];
      const hy1 = gridY[heroRow + 2];
      const hw = hx1 - hx0;
      const hh = hy1 - hy0;

      focalX = hx0 + hw * 0.5;
      focalY = hy0 + hh * 0.5;
      heroR = Math.min(hw, hh) * 0.49;

      const calmCol = flipX ? 0 : (colCount - 1);
      const calmRow = flipY ? 0 : (rowCount - 1);
      calmX = (gridX[calmCol] + gridX[calmCol + 1]) * 0.5;
      calmY = (gridY[calmRow] + gridY[calmRow + 1]) * 0.5;
      calmR = Math.min(gridX[calmCol + 1] - gridX[calmCol], gridY[calmRow + 1] - gridY[calmRow]) * 0.88;

      const heroStyle = Math.floor(coreRng() * 3);
      const swHero = 0;
      const swSecond = colors.swatches.length > 1 ? 1 : 0;
      const swThird = colors.swatches.length > 2 ? 2 : swSecond;
      const swFourth = colors.swatches.length > 3 ? 3 : swHero;
      const heroGroup = makeRigidGroup(focalX, focalY, 'hero', distRng, constructMaxAngle);

      if (heroStyle === 0) {
        addShape({
          reveal: 0,
          layer: 2,
          role: 'hero',
          type: 'splitCircle',
          cx: focalX,
          cy: focalY,
          baseAngle: coreRng() < 0.5 ? 0 : HALF_PI,
          swatchIndex: swHero,
          swatchIndex2: swSecond,
          area: Math.PI * heroR * heroR,
          geom: { r: heroR },
          lockColor: true,
          group: heroGroup
        });
      } else if (heroStyle === 1) {
        const q = mapQuad(0);
        const qr = Math.min(hw, hh) * 0.94;
        const ax = (q === 0 || q === 3) ? hx0 : hx1;
        const ay = (q === 0 || q === 1) ? hy0 : hy1;
        const theta = q * HALF_PI;
        const center = quarterCenterForApex(ax, ay, qr, theta);
        addShape({
          reveal: 0,
          layer: 2,
          role: 'hero',
          type: 'quarterCircle',
          cx: center.cx,
          cy: center.cy,
          baseAngle: theta,
          swatchIndex: swHero,
          area: Math.PI * qr * qr * 0.25,
          geom: { r: qr },
          lockColor: true,
          group: heroGroup
        });
      } else {
        addShape({
          reveal: 0,
          layer: 2,
          role: 'hero',
          type: 'nestedDisc',
          cx: focalX,
          cy: focalY,
          baseAngle: 0,
          swatchIndex: swHero,
          swatchIndex2: swSecond,
          area: Math.PI * heroR * heroR,
          geom: { rOuter: heroR, rMid: heroR * 0.62, rInner: heroR * 0.30 },
          lockColor: true,
          group: heroGroup
        });
      }

      // Primary form 2: Edge-bleeding structural beam aligned flush to a hero module boundary.
      const beamVertical = isPortrait ? (coreRng() < 0.35) : (coreRng() < 0.68);
      if (beamVertical) {
        const railCol = flipX ? heroCol : (heroCol + 2);
        const bw = clamp(minDim * lerp(0.08, 0.13, coreRng()), 72, 155);
        const bx = gridX[railCol] + (flipX ? -bw * 0.5 : bw * 0.5);
        const bTop = flipY ? gridY[1] : -24;
        const bBot = flipY ? virtualH + 24 : gridY[rowCount - 1];
        mainRailX = gridX[railCol];
        mainRailY = focalY;
        addShape({
          reveal: 0,
          layer: 2,
          role: 'primary',
          type: 'rect',
          cx: bx,
          cy: (bTop + bBot) * 0.5,
          baseAngle: 0,
          swatchIndex: swSecond,
          area: bw * (bBot - bTop),
          geom: { w: bw, h: bBot - bTop },
          group: heroGroup,
          split: {
            dx: 0,
            dy: flipY ? -1 : 1,
            minSlide: heroR * 0.28,
            maxSlide: heroR * 0.62
          }
        });
        anchorsForFlow.push({ x: bx, y: (bTop + bBot) * 0.5, r: bw * 0.55, kind: 'rect', sw: swSecond });
      } else {
        const railRow = flipY ? heroRow : (heroRow + 2);
        const bh = clamp(minDim * lerp(0.08, 0.13, coreRng()), 72, 155);
        const by = gridY[railRow] + (flipY ? -bh * 0.5 : bh * 0.5);
        const bLeft = flipX ? gridX[1] : -24;
        const bRight = flipX ? virtualW + 24 : gridX[colCount - 1];
        mainRailX = focalX;
        mainRailY = gridY[railRow];
        addShape({
          reveal: 0,
          layer: 2,
          role: 'primary',
          type: 'rect',
          cx: (bLeft + bRight) * 0.5,
          cy: by,
          baseAngle: 0,
          swatchIndex: swSecond,
          area: (bRight - bLeft) * bh,
          geom: { w: bRight - bLeft, h: bh },
          group: heroGroup,
          split: {
            dx: flipX ? -1 : 1,
            dy: 0,
            minSlide: heroR * 0.28,
            maxSlide: heroR * 0.62
          }
        });
        anchorsForFlow.push({ x: (bLeft + bRight) * 0.5, y: by, r: bh * 0.55, kind: 'rect', sw: swSecond });
      }

      // Primary form 3: Bold triangle or half-circle seated in an adjacent non-calm cell.
      const adjCol = flipX ? Math.max(0, heroCol - 1) : Math.min(colCount - 1, heroCol + 2);
      const adjRow = flipY ? Math.min(rowCount - 1, heroRow + 1) : heroRow;
      const ax0 = gridX[adjCol];
      const ay0 = gridY[adjRow];
      const aw = gridX[adjCol + 1] - ax0;
      const ah = gridY[adjRow + 1] - ay0;
      const adjCx = ax0 + aw * 0.5;
      const adjCy = ay0 + ah * 0.5;
      if (coreRng() < 0.55) {
        const q = mapQuad(1);
        const odd = (q & 1) === 1;
        addShape({
          reveal: 0,
          layer: 2,
          role: 'primary',
          type: 'triangle',
          cx: adjCx,
          cy: adjCy,
          baseAngle: q * HALF_PI,
          swatchIndex: swThird,
          area: aw * ah * 0.5,
          geom: { w: odd ? ah : aw, h: odd ? aw : ah, right: true }
        });
      } else {
        const hr = Math.min(aw, ah) * 0.49;
        addShape({
          reveal: 0,
          layer: 2,
          role: 'primary',
          type: 'halfCircle',
          cx: adjCx,
          cy: adjCy,
          baseAngle: (flipX ? Math.PI : 0) + (coreRng() < 0.5 ? 0 : HALF_PI),
          swatchIndex: swThird,
          area: Math.PI * hr * hr * 0.5,
          geom: { r: hr }
        });
      }
      anchorsForFlow.push({ x: adjCx, y: adjCy, r: Math.min(aw, ah) * 0.34, kind: 'circle', sw: swThird });

      // Primary form 4: Counterweight ring or solid disc on the opposite rail.
      const cwCol = flipX ? (colCount - 1) : 0;
      const cwRow = flipY ? 0 : (rowCount - 1);
      const cwX = (gridX[cwCol] + gridX[cwCol + 1]) * 0.5;
      const cwY = (gridY[cwRow] + gridY[cwRow + 1]) * 0.5;
      const cwR = Math.min(gridX[cwCol + 1] - gridX[cwCol], gridY[cwRow + 1] - gridY[cwRow]) * 0.42;
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: coreRng() < 0.52 ? 'ring' : 'circle',
        cx: cwX,
        cy: cwY,
        baseAngle: 0,
        swatchIndex: swFourth,
        area: Math.PI * cwR * cwR * 0.65,
        geom: { r: cwR, rOuter: cwR, rInner: cwR * 0.54 }
      });

      // Primary form 5: Crisp overprint anchor circle on a primary hero grid intersection.
      const ix = gridX[flipX ? heroCol : heroCol + 2];
      const iy = gridY[flipY ? heroRow : heroRow + 2];
      const accentR = minDim * lerp(0.056, 0.082, coreRng());
      addShape({
        reveal: 0,
        layer: 5,
        role: 'primary',
        type: 'circle',
        cx: ix,
        cy: iy,
        baseAngle: 0,
        swatchIndex: colors.swatches.length > 4 ? 4 : swThird,
        overprint: true,
        area: Math.PI * accentR * accentR,
        geom: { r: accentR }
      });

      // Populate remaining grid modules with progressive subdivisions.
      for (let r = 0; r < rowCount; r += 1) {
        for (let c = 0; c < colCount; c += 1) {
          const isHeroCell = c >= heroCol && c < heroCol + 2 && r >= heroRow && r < heroRow + 2;
          const isAdjCell = c === adjCol && r === adjRow;
          const isCwCell = c === cwCol && r === cwRow;
          if (isHeroCell || isAdjCell || isCwCell) continue;
          const isCalmCell = c === calmCol && r === calmRow;
          populateCell(
            gridX[c], gridY[r],
            gridX[c + 1] - gridX[c],
            gridY[r + 1] - gridY[r],
            0, 2,
            lerp(0.06, 0.24, subRng()),
            isCalmCell
          );
        }
      }

      // Subtle architectural grid hairlines at medium-high complexity (parallel sets move together).
      const vGridDistort = makeParallelDistortSpec('detail', distRng, constructMaxAngle, 0.65);
      const hGridDistort = makeParallelDistortSpec('detail', distRng, constructMaxAngle, 0.65);
      for (let c = 1; c < colCount; c += 1) {
        addShape({
          reveal: lerp(0.24, 0.72, detailRng()),
          layer: 1,
          role: 'detail',
          type: 'hairline',
          cx: gridX[c],
          cy: virtualH * 0.5,
          baseAngle: HALF_PI,
          useInk: true,
          alpha: 0.26,
          area: virtualH,
          geom: { x1: -virtualH * 0.48, y1: 0, x2: virtualH * 0.48, y2: 0, width: 1.0 },
          distort: vGridDistort
        });
      }
      for (let r = 1; r < rowCount; r += 1) {
        addShape({
          reveal: lerp(0.28, 0.78, detailRng()),
          layer: 1,
          role: 'detail',
          type: 'hairline',
          cx: virtualW * 0.5,
          cy: gridY[r],
          baseAngle: 0,
          useInk: true,
          alpha: 0.26,
          area: virtualW,
          geom: { x1: -virtualW * 0.48, y1: 0, x2: virtualW * 0.48, y2: 0, width: 1.0 },
          distort: hGridDistort
        });
      }
    }

    // =========================================================================
    // ARCHETYPE 1: SUPREMATIST CONSTRUCTIVIST AXIS
    // =========================================================================
    else if (archetype === 1) {
      focalX = mapX(lerp(0.34, 0.44, armRng()));
      focalY = mapY(lerp(0.42, 0.56, armRng()));
      heroR = minDim * lerp(0.25, 0.31, armRng());
      calmX = mapX(lerp(0.76, 0.85, armRng()));
      calmY = mapY(lerp(0.18, 0.32, armRng()));
      calmR = minDim * 0.29;
      mainRailX = focalX;
      mainRailY = focalY;

      const swHero = 0;
      const swWedge = colors.swatches.length > 1 ? 1 : 0;
      const swBeam = colors.swatches.length > 2 ? 2 : swWedge;
      const swSat = colors.swatches.length > 3 ? 3 : swHero;
      const dirX = flipX ? -1 : 1;
      const dirY = flipY ? -1 : 1;

      const heroGroup = makeRigidGroup(focalX, focalY, 'hero', distRng, constructMaxAngle);

      // Hero: Monumental solid or split Suprematist sun disc.
      addShape({
        reveal: 0,
        layer: 2,
        role: 'hero',
        type: coreRng() < 0.55 ? 'circle' : 'splitCircle',
        cx: focalX,
        cy: focalY,
        baseAngle: coreRng() < 0.5 ? 0 : HALF_PI,
        swatchIndex: swHero,
        swatchIndex2: swBeam,
        area: Math.PI * heroR * heroR,
        geom: { r: heroR },
        lockColor: true,
        group: heroGroup
      });

      // Primary form 2: Piercing Constructivist wedge aiming cleanly into the hero disc.
      const wedgeLen = maxDim * lerp(0.34, 0.44, coreRng());
      const wedgeBase = heroR * lerp(0.88, 1.18, coreRng());
      const wedgeHoriz = !isPortrait;
      const wedgeCx = wedgeHoriz ? focalX + dirX * (heroR * 0.55 + wedgeLen * 0.42) : focalX;
      const wedgeCy = wedgeHoriz ? focalY : focalY + dirY * (heroR * 0.55 + wedgeLen * 0.42);
      const wedgeAngle = wedgeHoriz ? (dirX > 0 ? Math.PI : 0) : (dirY > 0 ? -HALF_PI : HALF_PI);
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: 'triangle',
        cx: wedgeCx,
        cy: wedgeCy,
        baseAngle: wedgeAngle,
        swatchIndex: swWedge,
        area: wedgeLen * wedgeBase * 0.5,
        geom: { w: wedgeLen, h: wedgeBase, right: false }
      });
      anchorsForFlow.push({ x: wedgeCx, y: wedgeCy, r: wedgeBase * 0.36, kind: 'wedge', sw: swWedge });

      // Primary form 3: Long structural beam tangent to the hero rim.
      const beamThick = minDim * lerp(0.068, 0.105, coreRng());
      const beamLen = (wedgeHoriz ? virtualH : virtualW) * lerp(0.66, 0.88, coreRng());
      const beamX = wedgeHoriz ? focalX - dirX * (heroR + beamThick * 0.5) : focalX + dirX * heroR * 0.15;
      const beamY = wedgeHoriz ? focalY + dirY * heroR * 0.15 : focalY - dirY * (heroR + beamThick * 0.5);
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: 'rect',
        cx: beamX,
        cy: beamY,
        baseAngle: 0,
        swatchIndex: swBeam,
        area: beamThick * beamLen,
        geom: wedgeHoriz ? { w: beamThick, h: beamLen } : { w: beamLen, h: beamThick },
        group: heroGroup,
        split: {
          dx: wedgeHoriz ? 0 : dirX,
          dy: wedgeHoriz ? dirY : 0,
          minSlide: heroR * 0.28,
          maxSlide: heroR * 0.62
        }
      });
      anchorsForFlow.push({ x: beamX, y: beamY, r: beamThick * 0.65, kind: 'rect', sw: swBeam });

      // Primary form 4: Bold perpendicular counterweight bar.
      const crossW = minDim * lerp(0.32, 0.46, coreRng());
      const crossH = minDim * lerp(0.055, 0.085, coreRng());
      const crossX = wedgeHoriz ? focalX + dirX * heroR * 0.55 : focalX - dirX * heroR * 0.85;
      const crossY = wedgeHoriz ? focalY + dirY * (heroR + crossH * 0.5) : focalY + dirY * heroR * 0.55;
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: 'rect',
        cx: crossX,
        cy: crossY,
        baseAngle: 0,
        swatchIndex: swSat,
        area: crossW * crossH,
        geom: wedgeHoriz ? { w: crossW, h: crossH } : { w: crossH, h: crossW },
        group: heroGroup,
        split: {
          dx: wedgeHoriz ? dirX : 0,
          dy: wedgeHoriz ? 0 : dirY,
          minSlide: heroR * 0.28,
          maxSlide: heroR * 0.60
        }
      });

      // Primary form 5: Translucent overprint ring hugging the hero/wedge junction.
      const ringR = heroR * lerp(0.56, 0.72, coreRng());
      addShape({
        reveal: 0,
        layer: 5,
        role: 'primary',
        type: 'ring',
        cx: focalX + dirX * heroR * 0.42,
        cy: focalY - dirY * heroR * 0.34,
        baseAngle: 0,
        swatchIndex: colors.swatches.length > 4 ? 4 : swWedge,
        overprint: true,
        area: Math.PI * ringR * ringR * 0.42,
        geom: { rOuter: ringR, rInner: ringR * 0.68 }
      });

      // Progressive inner Constructivist core detail inside the hero at medium-high complexity.
      addShape({
        reveal: 0.36,
        layer: 3,
        role: 'secondary',
        type: 'ring',
        cx: focalX,
        cy: focalY,
        baseAngle: 0,
        swatchIndex: colors.pickContrastingSwatch(swHero, subRng()),
        area: Math.PI * heroR * heroR * 0.14,
        geom: { rOuter: heroR * 0.54, rInner: heroR * 0.42 },
        group: heroGroup,
        split: {
          dx: -dirX * 0.7071,
          dy: dirY * 0.7071,
          minSlide: heroR * 0.22,
          maxSlide: heroR * 0.46
        }
      });

      // Progressive Suprematist floating rails, wedges, half-discs, and micro-constructions.
      const railSteps = [-1.45, -1.0, -0.58, 0.55, 1.0, 1.48, 1.95];
      for (let i = 0; i < railSteps.length; i += 1) {
        const u = railSteps[i];
        const vList = [-1.05, -0.42, 0.48, 1.08];
        for (let j = 0; j < vList.length; j += 1) {
          const v = vList[j];
          const px = wedgeHoriz
            ? focalX + dirX * u * heroR * 0.92
            : focalX + dirX * v * heroR * 0.92;
          const py = wedgeHoriz
            ? focalY + dirY * v * heroR * 0.92
            : focalY + dirY * u * heroR * 0.92;
          if (px < 40 || px > virtualW - 40 || py < 40 || py > virtualH - 40) continue;
          if (inCalmCore(px, py, 20)) continue;
          if (Math.hypot(px - focalX, py - focalY) < heroR * 0.45) continue;
          if (subRng() < 0.30) continue;

          const reveal = clamp(0.08 + ((i + j * 1.7) % 7) * 0.125 + subRng() * 0.12, 0.08, 0.97);
          const sw = colors.pickColorIndex(subRng(), false);
          const swB = colors.pickContrastingSwatch(sw, subRng());
          const size = heroR * lerp(0.18, 0.52, subRng());
          const roll = subRng();
          const overprint = subRng() < 0.18;

          if (roll < 0.24) {
            addShape({
              reveal,
              layer: overprint ? 5 : 3,
              role: size > heroR * 0.34 ? 'secondary' : 'accent',
              type: 'rect',
              cx: px,
              cy: py,
              baseAngle: 0,
              swatchIndex: sw,
              overprint,
              area: size * size * 0.65,
              geom: { w: size * lerp(1.2, 2.4, subRng()), h: size * lerp(0.18, 0.42, subRng()) }
            });
          } else if (roll < 0.44) {
            addShape({
              reveal,
              layer: overprint ? 5 : 3,
              role: 'accent',
              type: subRng() < 0.55 ? 'circle' : 'ring',
              cx: px,
              cy: py,
              baseAngle: 0,
              swatchIndex: sw,
              overprint,
              area: Math.PI * size * size * 0.22,
              geom: { r: size * 0.44, rOuter: size * 0.48, rInner: size * 0.28 }
            });
          } else if (roll < 0.62) {
            addShape({
              reveal,
              layer: 3,
              role: 'secondary',
              type: 'halfCircle',
              cx: px,
              cy: py,
              baseAngle: Math.floor(subRng() * 4) * HALF_PI,
              swatchIndex: sw,
              area: Math.PI * size * size * 0.18,
              geom: { r: size * 0.56 }
            });
          } else if (roll < 0.78) {
            addShape({
              reveal,
              layer: 3,
              role: 'secondary',
              type: 'triangle',
              cx: px,
              cy: py,
              baseAngle: Math.floor(subRng() * 4) * HALF_PI,
              swatchIndex: sw,
              area: size * size * 0.38,
              geom: { w: size * 0.95, h: size * 0.75, right: subRng() < 0.6 }
            });
          } else if (roll < 0.89) {
            addShape({
              reveal: clamp(reveal + 0.12, 0.24, 0.98),
              layer: 3,
              role: 'detail',
              type: 'lineGrid',
              cx: px,
              cy: py,
              baseAngle: subRng() < 0.5 ? 0 : HALF_PI,
              swatchIndex: swB,
              useInk: subRng() < 0.5,
              alpha: 0.78,
              area: size * size * 0.2,
              geom: { w: size * 1.15, h: size * 0.85, spacing: 9, lineWidth: 1.4, clipCircle: subRng() < 0.4 }
            });
          } else {
            addShape({
              reveal: clamp(reveal + 0.14, 0.28, 0.98),
              layer: 3,
              role: 'detail',
              type: 'dotGrid',
              cx: px,
              cy: py,
              baseAngle: 0,
              swatchIndex: sw,
              useInk: subRng() < 0.4,
              alpha: 0.86,
              area: 180,
              geom: { cols: 4, rows: 4, spacing: clamp(size * 0.24, 11, 18), dotR: 2.6, clipCircle: false }
            });
          }
        }
      }

      // Fine Constructivist structural guide rails (kept parallel as one unit).
      const guideDistort = makeParallelDistortSpec('detail', distRng, constructMaxAngle, 0.72);
      for (let k = -1; k <= 1; k += 1) {
        addShape({
          reveal: lerp(0.18, 0.65, detailRng()),
          layer: 1,
          role: 'detail',
          type: 'hairline',
          cx: focalX,
          cy: focalY + k * heroR,
          baseAngle: 0,
          useInk: true,
          alpha: 0.30,
          area: maxDim,
          geom: { x1: -maxDim * 0.65, y1: 0, x2: maxDim * 0.65, y2: 0, width: 1.1, cross: k === 0 },
          distort: guideDistort
        });
      }
    }

    // =========================================================================
    // ARCHETYPE 2: BAUHAUS ARCH & TOTEM
    // =========================================================================
    else if (archetype === 2) {
      const baseLineY = mapY(lerp(0.56, 0.64, armRng()));
      const archCenterX = mapX(lerp(0.36, 0.46, armRng()));
      heroR = minDim * lerp(0.26, 0.33, armRng());
      const archUp = !flipY;

      focalX = archCenterX;
      focalY = baseLineY + (archUp ? -heroR * 0.35 : heroR * 0.35);
      calmX = mapX(lerp(0.79, 0.87, armRng()));
      calmY = mapY(lerp(0.24, 0.34, armRng()));
      calmR = minDim * 0.28;
      mainRailX = archCenterX;
      mainRailY = baseLineY;

      const swPrimary = 0;
      const swSecondary = colors.swatches.length > 1 ? 1 : 0;
      const swCounter = colors.swatches.length > 2 ? 2 : swSecondary;
      const swAccent = colors.swatches.length > 3 ? 3 : swPrimary;
      const dirX = flipX ? -1 : 1;

      // Hero: Monumental Bauhaus Arch seated flush on the baseline + exact-width full-bleed pillar.
      // Extra bottom bleed keeps the pillar anchored off-canvas when the rigid arch unit rotates.
      const pillarH = archUp ? (virtualH - baseLineY + 180) : (baseLineY + 180);
      const pillarVisH = archUp ? (virtualH - baseLineY) : baseLineY;
      const archArea = Math.PI * heroR * heroR * 0.5;
      const pillarArea = heroR * 2 * pillarVisH;
      // Assign dominant color 0 to whichever half of the monumental arch-portal covers greater area.
      const pillarSw = pillarArea >= archArea ? swPrimary : swSecondary;
      const archSw = pillarArea >= archArea ? swSecondary : swPrimary;

      const archGroup = makeRigidGroup(archCenterX, baseLineY, 'hero', distRng, constructMaxAngle);
      const archSlideSign = -dirX;
      const archDomeSplit = {
        dx: archSlideSign,
        dy: 0,
        minSlide: heroR * 2 * 0.14,
        maxSlide: heroR * 2 * 0.30
      };

      const pillarCy = archUp
        ? baseLineY + pillarH * 0.5 - SEAM_OVERLAP
        : baseLineY - pillarH * 0.5 + SEAM_OVERLAP;

      addShape({
        reveal: 0,
        layer: 2,
        role: 'hero',
        type: 'rect',
        cx: archCenterX,
        cy: pillarCy,
        baseAngle: 0,
        swatchIndex: pillarSw,
        area: pillarArea,
        geom: { w: heroR * 2, h: pillarH + SEAM_OVERLAP },
        lockColor: pillarSw === 0,
        group: archGroup
      });

      addShape({
        reveal: 0,
        layer: 2,
        role: 'hero',
        type: 'halfCircle',
        cx: archCenterX,
        cy: baseLineY,
        baseAngle: archUp ? Math.PI : 0,
        swatchIndex: archSw,
        area: archArea,
        geom: { r: heroR },
        lockColor: archSw === 0,
        group: archGroup,
        split: archDomeSplit
      });
      anchorsForFlow.push({ x: archCenterX, y: baseLineY, r: heroR * 0.45, kind: 'half', sw: archSw });

      // Primary form 3: Tangent opposing quarter-circle hugging the arch's outer vertical rail.
      const flankX = archCenterX + dirX * heroR;
      const qR = heroR * lerp(0.76, 0.96, coreRng());
      const qAngle = archUp ? (dirX > 0 ? -HALF_PI : Math.PI) : (dirX > 0 ? 0 : HALF_PI);
      const qCenter = quarterCenterForApex(flankX, baseLineY, qR, qAngle);
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: 'quarterCircle',
        cx: qCenter.cx,
        cy: qCenter.cy,
        baseAngle: qAngle,
        swatchIndex: swCounter,
        area: Math.PI * qR * qR * 0.25,
        geom: { r: qR },
        group: archGroup,
        split: {
          dx: dirX,
          dy: 0,
          minSlide: qR * 0.18,
          maxSlide: qR * 0.40,
          minAngle: dirX * 0.14,
          maxAngle: dirX * 0.30
        }
      });
      anchorsForFlow.push({ x: qCenter.cx, y: qCenter.cy, r: qR * 0.32, kind: 'circle', sw: swCounter });

      // Primary form 4: Full-bleed baseline horizon bar ending flush at the arch's outer edge.
      const hBarH = minDim * lerp(0.056, 0.090, coreRng());
      const hBarFarX = dirX > 0 ? virtualW + 140 : -140;
      const hBarW = Math.abs(hBarFarX - flankX);
      const hBarX = (flankX + hBarFarX) * 0.5;
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: 'rect',
        cx: hBarX,
        cy: baseLineY + (archUp ? hBarH * 0.5 : -hBarH * 0.5),
        baseAngle: 0,
        swatchIndex: swAccent,
        area: Math.min(hBarW, virtualW * 0.72) * hBarH,
        geom: { w: hBarW, h: hBarH },
        group: archGroup,
        split: {
          dx: dirX,
          dy: 0,
          minSlide: heroR * 0.30,
          maxSlide: heroR * 0.64
        }
      });

      // Primary form 5: Floating solar circle / concentric eye aligned on the arch's vertical spine.
      const sunR = heroR * lerp(0.30, 0.42, coreRng());
      const sunY = baseLineY + (archUp ? -heroR * 1.38 : heroR * 1.38);
      if (sunY > sunR * 0.5 && sunY < virtualH - sunR * 0.5) {
        addShape({
          reveal: 0,
          layer: 5,
          role: 'primary',
          type: coreRng() < 0.5 ? 'circle' : 'ring',
          cx: archCenterX,
          cy: sunY,
          baseAngle: 0,
          swatchIndex: colors.swatches.length > 4 ? 4 : swCounter,
          overprint: true,
          area: Math.PI * sunR * sunR,
          geom: { r: sunR, rOuter: sunR, rInner: sunR * 0.52 }
        });
      }

      // Nested inner concentric arches inside the monumental vault as complexity rises (locked to arch dome).
      const innerFracs = [0.70, 0.44, 0.22];
      for (let i = 0; i < innerFracs.length; i += 1) {
        const ir = heroR * innerFracs[i];
        addShape({
          reveal: 0.14 + i * 0.24,
          layer: 3,
          role: 'secondary',
          type: 'halfCircle',
          cx: archCenterX,
          cy: baseLineY,
          baseAngle: archUp ? Math.PI : 0,
          swatchIndex: colors.pickColorIndex(subRng(), false),
          area: Math.PI * ir * ir * 0.5,
          geom: { r: ir },
          group: archGroup,
          split: archDomeSplit
        });
      }

      // Subdivided totem blocks flanking both sides of the arch spine.
      const bandYs = [0, Math.min(baseLineY, virtualH * 0.32), baseLineY, Math.max(baseLineY, virtualH * 0.78), virtualH];
      bandYs.sort((a, b) => a - b);
      const bandXs = [0, Math.max(0, archCenterX - heroR), archCenterX, Math.min(virtualW, archCenterX + heroR), virtualW];
      bandXs.sort((a, b) => a - b);

      for (let r = 0; r < bandYs.length - 1; r += 1) {
        const y0 = bandYs[r];
        const h = bandYs[r + 1] - y0;
        if (h < minDim * 0.10) continue;
        for (let c = 0; c < bandXs.length - 1; c += 1) {
          const x0 = bandXs[c];
          const w = bandXs[c + 1] - x0;
          if (w < minDim * 0.10) continue;
          const cx = x0 + w * 0.5;
          const cy = y0 + h * 0.5;
          if (Math.hypot(cx - archCenterX, cy - baseLineY) < heroR * 0.95) continue;
          const isCalmCell = inCalmCore(cx, cy, 0);
          populateCell(x0, y0, w, h, 0, 2, lerp(0.10, 0.30, subRng()), isCalmCell);
        }
      }

      // Vertical spine and baseline drafting lines anchored to the arch unit.
      addShape({
        reveal: 0.20,
        layer: 1,
        role: 'detail',
        type: 'hairline',
        cx: archCenterX,
        cy: virtualH * 0.5,
        baseAngle: HALF_PI,
        useInk: true,
        alpha: 0.30,
        area: virtualH,
        geom: { x1: -virtualH * 0.5, y1: 0, x2: virtualH * 0.5, y2: 0, width: 1.1 },
        group: archGroup
      });
      addShape({
        reveal: 0.28,
        layer: 1,
        role: 'detail',
        type: 'hairline',
        cx: virtualW * 0.5,
        cy: baseLineY,
        baseAngle: 0,
        useInk: true,
        alpha: 0.32,
        area: virtualW,
        geom: { x1: -virtualW * 0.5, y1: 0, x2: virtualW * 0.5, y2: 0, width: 1.1, cross: true },
        group: archGroup
      });
    }

    // =========================================================================
    // ARCHETYPE 3: TANGENT ORBITAL SYSTEM
    // =========================================================================
    else {
      focalX = mapX(lerp(0.38, 0.48, armRng()));
      focalY = mapY(lerp(0.42, 0.54, armRng()));
      heroR = minDim * lerp(0.26, 0.32, armRng());
      calmX = mapX(lerp(0.80, 0.88, armRng()));
      calmY = mapY(lerp(0.74, 0.84, armRng()));
      calmR = minDim * 0.28;
      mainRailX = focalX;
      mainRailY = focalY;

      const swHero = 0;
      const swSecond = colors.swatches.length > 1 ? 1 : 0;
      const swThird = colors.swatches.length > 2 ? 2 : swSecond;
      const swFourth = colors.swatches.length > 3 ? 3 : swHero;
      const dirX = flipX ? -1 : 1;
      const dirY = flipY ? -1 : 1;

      const orbitalGroup = makeRigidGroup(focalX, focalY, 'hero', distRng, constructMaxAngle);

      // Hero: Monumental Orbital Disc or Nested Target.
      addShape({
        reveal: 0,
        layer: 2,
        role: 'hero',
        type: coreRng() < 0.52 ? 'nestedDisc' : 'splitCircle',
        cx: focalX,
        cy: focalY,
        baseAngle: coreRng() < 0.5 ? 0 : HALF_PI,
        swatchIndex: swHero,
        swatchIndex2: swSecond,
        area: Math.PI * heroR * heroR,
        geom: { r: heroR, rOuter: heroR, rMid: heroR * 0.64, rInner: heroR * 0.30 },
        lockColor: true,
        group: orbitalGroup
      });
      anchorsForFlow.push({ x: focalX, y: focalY, r: heroR * 0.55, kind: 'circle', sw: swHero });

      // Primary form 2: Giant Tangent Quarter-Circle anchored at a corner of the hero's tangent box.
      const cornerX = focalX + dirX * heroR;
      const cornerY = focalY - dirY * heroR;
      const qR = heroR * lerp(0.95, 1.24, coreRng());
      const qIdx = dirX > 0 ? (dirY > 0 ? 0 : 3) : (dirY > 0 ? 1 : 2);
      const qTheta = qIdx * HALF_PI;
      const qCenter = quarterCenterForApex(cornerX, cornerY, qR, qTheta);
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: 'quarterCircle',
        cx: qCenter.cx,
        cy: qCenter.cy,
        baseAngle: qTheta,
        swatchIndex: swSecond,
        area: Math.PI * qR * qR * 0.25,
        geom: { r: qR },
        group: orbitalGroup,
        split: {
          dx: dirX * 0.7071,
          dy: -dirY * 0.7071,
          minSlide: qR * 0.16,
          maxSlide: qR * 0.36
        }
      });

      // Primary form 3: Tangent structural bar riding flush on the hero's outer tangent line.
      const barThick = minDim * lerp(0.066, 0.10, coreRng());
      const barHoriz = !isPortrait;
      if (barHoriz) {
        const by = focalY + dirY * (heroR + barThick * 0.5);
        const bx0 = flipX ? focalX - heroR : -24;
        const bx1 = flipX ? virtualW + 24 : focalX + heroR * 1.45;
        addShape({
          reveal: 0,
          layer: 2,
          role: 'primary',
          type: 'rect',
          cx: (bx0 + bx1) * 0.5,
          cy: by,
          baseAngle: 0,
          swatchIndex: swThird,
          area: (bx1 - bx0) * barThick,
          geom: { w: bx1 - bx0, h: barThick },
          group: orbitalGroup,
          split: {
            dx: dirX,
            dy: 0,
            minSlide: heroR * 0.28,
            maxSlide: heroR * 0.60
          }
        });
        anchorsForFlow.push({ x: (bx0 + bx1) * 0.5, y: by, r: barThick * 0.6, kind: 'rect', sw: swThird });
      } else {
        const bx = focalX - dirX * (heroR + barThick * 0.5);
        const by0 = flipY ? focalY - heroR : -24;
        const by1 = flipY ? virtualH + 24 : focalY + heroR * 1.45;
        addShape({
          reveal: 0,
          layer: 2,
          role: 'primary',
          type: 'rect',
          cx: bx,
          cy: (by0 + by1) * 0.5,
          baseAngle: 0,
          swatchIndex: swThird,
          area: barThick * (by1 - by0),
          geom: { w: barThick, h: by1 - by0 },
          group: orbitalGroup,
          split: {
            dx: 0,
            dy: dirY,
            minSlide: heroR * 0.28,
            maxSlide: heroR * 0.60
          }
        });
        anchorsForFlow.push({ x: bx, y: (by0 + by1) * 0.5, r: barThick * 0.6, kind: 'rect', sw: swThird });
      }

      // Primary form 4: Right-triangle wedge locked to the opposite tangent rail.
      const triSize = heroR * lerp(0.82, 1.06, coreRng());
      const triX = focalX - dirX * (heroR + triSize * 0.5);
      const triY = focalY - dirY * (heroR * 0.45);
      addShape({
        reveal: 0,
        layer: 2,
        role: 'primary',
        type: 'triangle',
        cx: clamp(triX, triSize * 0.35, virtualW - triSize * 0.35),
        cy: clamp(triY, triSize * 0.35, virtualH - triSize * 0.35),
        baseAngle: mapQuad(2) * HALF_PI,
        swatchIndex: swFourth,
        area: triSize * triSize * 0.5,
        geom: { w: triSize, h: triSize, right: true }
      });

      // Primary form 5: Exact kissing satellite ring tangent to the hero circumference.
      const satAngle = (dirX > 0 ? -0.35 : Math.PI + 0.35) * dirY;
      const satR = heroR * lerp(0.32, 0.42, coreRng());
      const satX = focalX + Math.cos(satAngle) * (heroR + satR);
      const satY = focalY + Math.sin(satAngle) * (heroR + satR);
      addShape({
        reveal: 0,
        layer: 5,
        role: 'primary',
        type: 'ring',
        cx: satX,
        cy: satY,
        baseAngle: 0,
        swatchIndex: colors.swatches.length > 4 ? 4 : swThird,
        overprint: true,
        area: Math.PI * satR * satR * 0.5,
        geom: { rOuter: satR, rInner: satR * 0.58 },
        group: orbitalGroup,
        split: {
          dx: Math.cos(satAngle),
          dy: Math.sin(satAngle),
          minSlide: satR * 0.36,
          maxSlide: satR * 0.85
        }
      });

      // Concentric inner orbital ring accent emerging at medium complexity (concentric with hero).
      addShape({
        reveal: 0.34,
        layer: 3,
        role: 'secondary',
        type: 'arcBand',
        cx: focalX,
        cy: focalY,
        baseAngle: Math.floor(subRng() * 4) * HALF_PI,
        swatchIndex: colors.pickContrastingSwatch(swHero, subRng()),
        area: heroR * heroR * 0.16,
        geom: { rInner: heroR * 0.72, rOuter: heroR * 0.86, sweep: Math.PI },
        group: orbitalGroup,
        split: {
          dx: 0,
          dy: 0,
          minSlide: 0,
          maxSlide: 0,
          minAngle: dirX * 0.28,
          maxAngle: dirX * 0.72
        }
      });

      // Exact tangent satellite discs & subdivided tangent-grid cells as complexity grows.
      const orbitAngles = [0, HALF_PI, Math.PI, Math.PI * 1.5, Math.PI * 0.25, Math.PI * 0.75, Math.PI * 1.25, Math.PI * 1.75];
      for (let i = 0; i < orbitAngles.length; i += 1) {
        const ang = orbitAngles[i];
        const rSub = heroR * lerp(0.14, 0.32, subRng());
        const dist = heroR + rSub * (subRng() < 0.65 ? 1.0 : 2.15);
        const sx = focalX + Math.cos(ang) * dist;
        const sy = focalY + Math.sin(ang) * dist;
        if (sx < 30 || sx > virtualW - 30 || sy < 30 || sy > virtualH - 30) continue;
        if (inCalmCore(sx, sy, 10)) continue;
        const reveal = clamp(0.10 + i * 0.105 + subRng() * 0.08, 0.10, 0.95);
        const sw = colors.pickColorIndex(subRng(), false);
        const overprint = subRng() < 0.22;
        const pick = subRng();

        if (pick < 0.34) {
          addShape({
            reveal,
            layer: overprint ? 5 : 3,
            role: 'secondary',
            type: subRng() < 0.55 ? 'circle' : 'ring',
            cx: sx,
            cy: sy,
            baseAngle: 0,
            swatchIndex: sw,
            overprint,
            area: Math.PI * rSub * rSub,
            geom: { r: rSub, rOuter: rSub, rInner: rSub * 0.56 }
          });
        } else if (pick < 0.62) {
          addShape({
            reveal,
            layer: 3,
            role: 'secondary',
            type: 'halfCircle',
            cx: sx,
            cy: sy,
            baseAngle: Math.round(ang / HALF_PI) * HALF_PI,
            swatchIndex: sw,
            area: Math.PI * rSub * rSub * 0.5,
            geom: { r: rSub * 1.15 }
          });
        } else if (pick < 0.82) {
          addShape({
            reveal: clamp(reveal + 0.08, 0.20, 0.97),
            layer: 3,
            role: 'detail',
            type: 'lineGrid',
            cx: sx,
            cy: sy,
            baseAngle: (i & 1) === 0 ? 0 : HALF_PI,
            swatchIndex: sw,
            useInk: subRng() < 0.45,
            alpha: 0.82,
            area: rSub * rSub * 1.1,
            geom: { w: rSub * 2.1, h: rSub * 2.1, spacing: 9, lineWidth: 1.4, clipCircle: true }
          });
        } else {
          addShape({
            reveal: clamp(reveal + 0.10, 0.24, 0.98),
            layer: 3,
            role: 'detail',
            type: 'dotGrid',
            cx: sx,
            cy: sy,
            baseAngle: 0,
            swatchIndex: sw,
            useInk: subRng() < 0.4,
            alpha: 0.86,
            area: 160,
            geom: { cols: 4, rows: 4, spacing: clamp(rSub * 0.42, 11, 18), dotR: 2.6, clipCircle: true }
          });
        }
      }

      // 6-line tangent skeleton subdivisions in outer regions.
      const tXs = [0, clamp(focalX - heroR, 20, virtualW - 20), focalX, clamp(focalX + heroR, 20, virtualW - 20), virtualW];
      const tYs = [0, clamp(focalY - heroR, 20, virtualH - 20), focalY, clamp(focalY + heroR, 20, virtualH - 20), virtualH];
      for (let r = 0; r < 4; r += 1) {
        const y0 = tYs[r];
        const h = tYs[r + 1] - y0;
        if (h < minDim * 0.11) continue;
        for (let c = 0; c < 4; c += 1) {
          const x0 = tXs[c];
          const w = tXs[c + 1] - x0;
          if (w < minDim * 0.11) continue;
          const cx = x0 + w * 0.5;
          const cy = y0 + h * 0.5;
          if (Math.hypot(cx - focalX, cy - focalY) < heroR * 1.15) continue;
          if (subRng() < 0.30) continue;
          populateCell(x0, y0, w, h, 1, 2, lerp(0.18, 0.42, subRng()), inCalmCore(cx, cy, 0));
        }
      }

      // Outer tangent drafting lines (parallel pairs stay aligned).
      const vTanDistort = makeParallelDistortSpec('detail', distRng, constructMaxAngle, 0.65);
      const hTanDistort = makeParallelDistortSpec('detail', distRng, constructMaxAngle, 0.65);
      const tangentLines = [
        { cx: focalX - heroR, cy: virtualH * 0.5, ang: HALF_PI, span: virtualH, distort: vTanDistort },
        { cx: focalX + heroR, cy: virtualH * 0.5, ang: HALF_PI, span: virtualH, distort: vTanDistort },
        { cx: virtualW * 0.5, cy: focalY - heroR, ang: 0, span: virtualW, distort: hTanDistort },
        { cx: virtualW * 0.5, cy: focalY + heroR, ang: 0, span: virtualW, distort: hTanDistort }
      ];
      for (let i = 0; i < tangentLines.length; i += 1) {
        const tl = tangentLines[i];
        addShape({
          reveal: 0.22 + i * 0.12,
          layer: 1,
          role: 'detail',
          type: 'hairline',
          cx: tl.cx,
          cy: tl.cy,
          baseAngle: tl.ang,
          useInk: true,
          alpha: 0.26,
          area: tl.span,
          geom: { x1: -tl.span * 0.5, y1: 0, x2: tl.span * 0.5, y2: 0, width: 1.0 },
          distort: tl.distort
        });
      }
    }

    // Add 2–3 refined translucent overprint accents at medium/high complexity across all archetypes.
    const overprintSpots = [
      { x: focalX + (flipX ? -1 : 1) * heroR * 0.62, y: focalY + (flipY ? -1 : 1) * heroR * 0.56, r: heroR * 0.36, rev: 0.32 },
      { x: mainRailX, y: mainRailY + (flipY ? -1 : 1) * heroR * 0.85, r: heroR * 0.24, rev: 0.56 },
      { x: focalX - (flipX ? -1 : 1) * heroR * 0.82, y: focalY - (flipY ? -1 : 1) * heroR * 0.44, r: heroR * 0.28, rev: 0.76 }
    ];
    for (let i = 0; i < overprintSpots.length; i += 1) {
      const sp = overprintSpots[i];
      if (sp.x < 35 || sp.x > virtualW - 35 || sp.y < 35 || sp.y > virtualH - 35) continue;
      if (inCalmCore(sp.x, sp.y, 15)) continue;
      const sw = colors.pickColorIndex(detailRng(), false);
      addShape({
        reveal: sp.rev,
        layer: 5,
        role: 'accent',
        type: detailRng() < 0.62 ? 'circle' : 'halfCircle',
        cx: sp.x,
        cy: sp.y,
        baseAngle: Math.floor(detailRng() * 4) * HALF_PI,
        swatchIndex: sw,
        overprint: true,
        area: Math.PI * sp.r * sp.r * 0.85,
        geom: { r: sp.r }
      });
    }

    return {
      shapes,
      virtualW,
      virtualH,
      focalX,
      focalY,
      heroR,
      calmX,
      calmY,
      calmR,
      mainRailX,
      mainRailY,
      constructMaxAngle,
      flipX,
      flipY,
      isPortrait,
      minDim,
      anchorsForFlow,
      addShape
    };
  }

  function appendFlowShapes(comp, colors, complexity, flow, seed) {
    if (flow <= 0.015) return;

    // Separate streams per flow subsystem ensure neither flow nor complexity reshuffles other layers.
    const modeRng = createRng(hashSeed(seed, 'geo-flow-mode'));
    const arcRng = createRng(hashSeed(seed, 'geo-flow-arcs'));
    const echoRng = createRng(hashSeed(seed, 'geo-flow-echoes'));
    const ladderRng = createRng(hashSeed(seed, 'geo-flow-ladder'));

    const {
      virtualW,
      virtualH,
      focalX,
      focalY,
      heroR,
      calmX,
      calmY,
      calmR,
      constructMaxAngle,
      flipX,
      flipY,
      minDim,
      anchorsForFlow,
      addShape
    } = comp;

    const dirX = flipX ? -1 : 1;
    const dirY = flipY ? -1 : 1;
    const flowMode = Math.floor(modeRng() * 3); // 0: concentric sweeps, 1: stepped thrust, 2: hybrid arc + cascade

    // 1. Concentric Swept Arcs (radiating rigidly around a shared pivot; ordered fan only above 0.5).
    const useOuterPivot = flowMode === 2 || (flowMode === 0 && arcRng() < 0.42);
    const pivotX = useOuterPivot ? focalX - dirX * heroR * 1.15 : focalX;
    const pivotY = useOuterPivot ? focalY + dirY * heroR * 0.95 : focalY;
    const baseAim = Math.atan2(focalY - pivotY, focalX - pivotX);
    const arcBaseAngle = useOuterPivot
      ? baseAim - lerp(0.55, 0.95, arcRng())
      : (arcRng() * TAU);

    const maxArcBands = Math.round(lerp(3, MAX_FLOW_ARCS, complexity * 0.45 + 0.55));
    const exactBandCount = flow * maxArcBands;
    const startRadius = useOuterPivot ? heroR * 1.18 : heroR * 1.10;
    const bandPitch = clamp(minDim * lerp(0.054, 0.038, complexity), 28, 58);
    const arcGroupDistort = makeParallelDistortSpec('secondary', arcRng, constructMaxAngle, 0.65);
    const arcGroup = {
      kind: 'arcGroup',
      pivotX,
      pivotY,
      stepSign: flipX ? -1 : 1,
      fanAngleMax: lerp(0.08, 0.18, arcRng()),
      distort: arcGroupDistort
    };

    for (let i = 0; i < MAX_FLOW_ARCS; i += 1) {
      const sw = colors.pickColorIndex(arcRng(), i < 2);
      const thickRoll = arcRng();
      const spanRoll = arcRng();
      const angRoll = arcRng();

      const bandFade = clamp(exactBandCount - i, 0, 1);
      if (i >= maxArcBands || bandFade <= 0.02) continue;

      const thickFrac = i === 0 ? 0.52 : (i % 3 === 0 ? 0.44 : lerp(0.16, 0.34, thickRoll));
      const rInner = startRadius + i * bandPitch;
      const rOuter = rInner + bandPitch * thickFrac;
      const maxSpan = lerp(Math.PI * 0.48, Math.PI * 1.28, spanRoll);
      const sweep = maxSpan * lerp(0.28, 1.0, Math.pow(flow, 0.85)) * smoothstep(0, 1, bandFade);
      const angOff = arcBaseAngle + i * lerp(0.08, 0.22, angRoll) * (flipX ? -1 : 1);
      const isOverprint = i === 1 && flow > 0.35;

      addShape({
        reveal: 0,
        layer: i % 2 === 0 ? 1 : 4,
        role: 'secondary',
        type: 'arcBand',
        cx: pivotX,
        cy: pivotY,
        baseAngle: angOff,
        swatchIndex: sw,
        overprint: isOverprint,
        alpha: lerp(0.74, 0.96, bandFade),
        area: sweep * 0.5 * (rOuter * rOuter - rInner * rInner),
        geom: { rInner, rOuter, sweep },
        distort: arcGroupDistort,
        isFlow: true,
        flowFade: bandFade,
        group: arcGroup,
        arcIndex: i
      });
    }

    // 2. Stepped & Repeated Progressions (fewer echoes, steady spacing & size progression along a line or arc).
    const stepAngleChoices = [0, HALF_PI];
    const stepBaseAngle = flowMode === 1
      ? stepAngleChoices[Math.floor(echoRng() * 2)] + (flipX ? Math.PI : 0)
      : Math.atan2(focalY - calmY, focalX - calmX) + Math.PI;
    const stepCos = Math.cos(stepBaseAngle);
    const stepSin = Math.sin(stepBaseAngle);

    const maxAnchors = Math.min(anchorsForFlow.length, 2);
    const activeAnchors = Math.min(maxAnchors, (flow > 0.78 && complexity > 0.65) ? 2 : 1);
    const maxEchoes = Math.round(lerp(3, MAX_FLOW_ECHOES, 0.35 + complexity * 0.65));
    const exactEchoes = flow * maxEchoes;

    for (let a = 0; a < maxAnchors; a += 1) {
      const anc = anchorsForFlow[a];
      const echoSw = colors.pickContrastingSwatch(anc.sw, echoRng());
      const gapRoll = echoRng();
      const echoStyle = echoRng();
      const curveSign = echoRng() < 0.5 ? 1 : -1;
      const curveMax = lerp(0.32, 0.72, echoRng());
      const expandMax = lerp(0.18, 0.42, echoRng());
      const echoGroupDistort = makeParallelDistortSpec('accent', echoRng, constructMaxAngle, 0.55);

      if (a >= activeAnchors) continue;

      if (anc.kind === 'rect') {
        const modeRoll = echoRng();
        const barMode = modeRoll < 0.34 ? 'fan' : (modeRoll < 0.67 ? 'cascade' : 'progress');
        const fanSign = echoRng() < 0.5 ? 1 : -1;
        const cascadeSign = echoRng() < 0.5 ? 1 : -1;
        const startOffset = Math.max(anc.r * 1.25, 36);
        const startX = anc.x + stepCos * startOffset;
        const startY = anc.y + stepSin * startOffset;
        const maxBarLen = Math.max(32, anc.r * 2.25);

        const barGroup = {
          kind: 'barGroup',
          pivotX: startX,
          pivotY: startY,
          axisAngle: stepBaseAngle,
          mode: barMode,
          fanSign,
          cascadeSign,
          fanMax: barMode === 'fan' ? lerp(0.24, 0.40, echoRng()) : (barMode === 'progress' ? lerp(0.10, 0.20, echoRng()) : 0),
          cascadeMax: barMode === 'cascade' ? lerp(32, 68, echoRng()) : (barMode === 'progress' ? lerp(16, 36, echoRng()) : 0),
          spacingMax: barMode === 'progress' ? lerp(28, 62, echoRng()) : lerp(10, 26, echoRng()),
          maxHalfL: maxBarLen * 0.5,
          distort: echoGroupDistort
        };

        let cursor = 0;
        let prevW = 0;
        for (let k = 0; k < maxEchoes; k += 1) {
          const fade = clamp(exactEchoes - k, 0, 1);
          if (fade <= 0.02) continue;

          const t = maxEchoes > 1 ? k / (maxEchoes - 1) : 0;
          const bw = Math.max(10, anc.r * 0.46 * Math.pow(0.88, k));
          const bh = Math.max(26, maxBarLen * lerp(1.0, 0.58, t));
          if (k > 0) {
            cursor += (prevW + bw) * 0.5 + lerp(14, 26, t);
          }
          prevW = bw;

          const ex = startX + stepCos * cursor;
          const ey = startY + stepSin * cursor;
          if (ex < -80 || ex > virtualW + 80 || ey < -80 || ey > virtualH + 80) continue;
          if (Math.hypot(ex - calmX, ey - calmY) < calmR * 0.62) continue;

          addShape({
            reveal: 0,
            layer: 4,
            role: 'accent',
            type: 'rect',
            cx: ex,
            cy: ey,
            baseAngle: stepBaseAngle,
            swatchIndex: k % 3 === 0 ? anc.sw : echoSw,
            alpha: lerp(0.92, 0.44, t) * smoothstep(0, 1, fade),
            area: bw * bh,
            geom: { w: bw, h: bh },
            distort: echoGroupDistort,
            isFlow: true,
            flowFade: fade,
            group: barGroup,
            barMeta: { uBase: cursor, t }
          });
        }
      } else {
        const baseR = clamp(anc.r * 0.58, 18, minDim * 0.068);
        const onHeroCenter = Math.hypot(anc.x - focalX, anc.y - focalY) < heroR * 0.4;
        const startOffset = onHeroCenter
          ? heroR + baseR * 1.18
          : anc.r + baseR * 1.15;
        const startX = anc.x + stepCos * startOffset;
        const startY = anc.y + stepSin * startOffset;
        const gapFactor = lerp(1.12, 1.42, gapRoll);

        const echoGroup = {
          kind: 'echoChain',
          pivotX: startX,
          pivotY: startY,
          axisAngle: stepBaseAngle,
          curveSign,
          curveMax,
          expandMax,
          totalLen: 1,
          distort: echoGroupDistort
        };

        let cursor = 0;
        let prevR = 0;
        for (let k = 0; k < maxEchoes; k += 1) {
          const fade = clamp(exactEchoes - k, 0, 1);
          if (fade <= 0.02) continue;

          const t = maxEchoes > 1 ? k / (maxEchoes - 1) : 0;
          const rK = Math.max(9, baseR * Math.pow(0.80, k));
          if (k > 0) {
            cursor += (prevR + rK) * gapFactor;
          }
          prevR = rK;
          echoGroup.totalLen = Math.max(echoGroup.totalLen, cursor);

          const ex = startX + stepCos * cursor;
          const ey = startY + stepSin * cursor;
          if (ex < -80 || ex > virtualW + 80 || ey < -80 || ey > virtualH + 80) continue;
          if (Math.hypot(ex - calmX, ey - calmY) < calmR * 0.62) continue;

          const stepAlpha = lerp(0.92, 0.42, t) * smoothstep(0, 1, fade);
          const isRing = echoStyle < 0.34 ? true : (echoStyle < 0.68 ? false : (k % 2 === 1));

          if (echoStyle < 0.84) {
            addShape({
              reveal: 0,
              layer: 4,
              role: 'accent',
              type: isRing ? 'ring' : 'circle',
              cx: ex,
              cy: ey,
              baseAngle: 0,
              swatchIndex: k === 0 ? anc.sw : echoSw,
              alpha: stepAlpha,
              area: Math.PI * rK * rK * (isRing ? 0.45 : 1),
              geom: { r: rK, rOuter: rK, rInner: rK * 0.62 },
              distort: echoGroupDistort,
              isFlow: true,
              flowFade: fade,
              group: echoGroup,
              echoMeta: { uBase: cursor, t }
            });
          } else {
            addShape({
              reveal: 0,
              layer: 4,
              role: 'accent',
              type: 'halfCircle',
              cx: ex,
              cy: ey,
              baseAngle: stepBaseAngle + HALF_PI,
              swatchIndex: k === 0 ? anc.sw : echoSw,
              alpha: stepAlpha,
              area: Math.PI * rK * rK * 0.5,
              geom: { r: rK * 1.12 },
              distort: echoGroupDistort,
              isFlow: true,
              flowFade: fade,
              group: echoGroup,
              echoMeta: { uBase: cursor, t }
            });
          }
        }
      }
    }

    // 3. Rhythmic Graduated Bar Ladder (whole group moves as one; ordered fan/cascade/spacing, never crosses).
    const ladderHoriz = ladderRng() < 0.55;
    const ladderSw = colors.pickColorIndex(ladderRng(), false);
    const barLen = clamp(heroR * lerp(0.42, 0.72, ladderRng()), 60, 185);
    const startX = ladderHoriz
      ? focalX - dirX * heroR * 0.85
      : focalX + dirX * heroR * 1.24;
    const startY = ladderHoriz
      ? focalY - dirY * heroR * 1.18
      : focalY - dirY * heroR * 0.85;
    const stepSign = ladderHoriz ? dirX : dirY;
    const axisAngle = ladderHoriz
      ? (stepSign > 0 ? 0 : Math.PI)
      : (stepSign > 0 ? HALF_PI : -HALF_PI);
    const axisCos = Math.cos(axisAngle);
    const axisSin = Math.sin(axisAngle);

    if (flow > 0.16) {
      const ladderFlow = (flow - 0.16) / 0.84;
      const maxBars = Math.round(lerp(6, MAX_FLOW_BARS, complexity * 0.5 + 0.5));
      const exactBars = ladderFlow * maxBars;

      const modeRoll = ladderRng();
      const ladderMode = modeRoll < 0.36 ? 'fan' : (modeRoll < 0.70 ? 'cascade' : 'progress');
      const fanSign = ladderRng() < 0.5 ? 1 : -1;
      const cascadeSign = ladderRng() < 0.5 ? 1 : -1;
      const ladderDistort = makeParallelDistortSpec('detail', ladderRng, constructMaxAngle, 0.52);

      const ladderGroup = {
        kind: 'barGroup',
        pivotX: startX,
        pivotY: startY,
        axisAngle,
        mode: ladderMode,
        fanSign,
        cascadeSign,
        fanMax: ladderMode === 'fan' ? lerp(0.26, 0.42, ladderRng()) : (ladderMode === 'progress' ? lerp(0.10, 0.22, ladderRng()) : 0),
        cascadeMax: ladderMode === 'cascade' ? lerp(36, 74, ladderRng()) : (ladderMode === 'progress' ? lerp(18, 42, ladderRng()) : 0),
        spacingMax: ladderMode === 'progress' ? lerp(34, 72, ladderRng()) : lerp(12, 30, ladderRng()),
        maxHalfL: barLen * 0.5,
        distort: ladderDistort
      };

      let cursor = 0;
      for (let b = 0; b < MAX_FLOW_BARS; b += 1) {
        if (b >= maxBars) continue;

        const fade = clamp(exactBars - b, 0, 1);
        if (fade <= 0.02) continue;

        const prog = b / Math.max(1, maxBars - 1);
        const thick = lerp(13, 3.2, prog);
        const gap = lerp(9, 21, prog * prog);
        const uBase = cursor;
        const bx = startX + axisCos * uBase;
        const by = startY + axisSin * uBase;
        cursor += thick + gap;

        if (bx < 16 || bx > virtualW - 16 || by < 16 || by > virtualH - 16) continue;
        if (Math.hypot(bx - calmX, by - calmY) < calmR * 0.58) continue;

        addShape({
          reveal: 0,
          layer: 4,
          role: 'detail',
          type: 'rect',
          cx: bx,
          cy: by,
          baseAngle: axisAngle,
          swatchIndex: ladderSw,
          alpha: lerp(0.92, 0.55, prog) * smoothstep(0, 1, fade),
          area: thick * barLen,
          geom: { w: thick, h: barLen },
          distort: ladderDistort,
          isFlow: true,
          flowFade: fade,
          group: ladderGroup,
          barMeta: { uBase, t: prog }
        });
      }
    }
  }

  function enforcePaletteCoverage(activeShapes, comp, colors) {
    const requiredCount = colors.requiredCount;
    if (requiredCount <= 1) return;

    const usedArea = new Float64Array(requiredCount);
    const usedCount = new Int32Array(requiredCount);
    let totalVisibleArea = 0;

    for (let i = 0; i < activeShapes.length; i += 1) {
      const sh = activeShapes[i];
      if (sh.useInk || sh.alpha < 0.45 || sh.flowFade < 0.55 || sh.area < 320) continue;
      if (sh.swatchIndex >= 0 && sh.swatchIndex < requiredCount) {
        usedArea[sh.swatchIndex] += sh.area;
        usedCount[sh.swatchIndex] += 1;
        totalVisibleArea += sh.area;
      }
      if (sh.swatchIndex2 !== undefined && sh.swatchIndex2 >= 0 && sh.swatchIndex2 < requiredCount) {
        usedArea[sh.swatchIndex2] += sh.area * 0.45;
        usedCount[sh.swatchIndex2] += 1;
        totalVisibleArea += sh.area * 0.45;
      }
    }

    const missing = [];
    for (let c = 0; c < requiredCount; c += 1) {
      if (usedCount[c] === 0) missing.push(c);
    }

    // Re-assign non-locked secondary/accent/flow shapes first so every palette color appears naturally.
    for (let m = 0; m < missing.length; m += 1) {
      const targetColor = missing[m];
      let bestIdx = -1;
      let bestScore = -Infinity;

      for (let i = 0; i < activeShapes.length; i += 1) {
        const sh = activeShapes[i];
        if (sh.lockColor || sh.useInk || sh.role === 'hero') continue;
        if (sh.alpha < 0.65 || sh.flowFade < 0.75 || sh.area < 450) continue;
        if (sh.swatchIndex >= requiredCount || usedCount[sh.swatchIndex] < 2) continue;
        // Prefer clearly visible medium/accent shapes whose current color already has generous area.
        const areaScore = Math.min(sh.area, 18000) / 18000;
        const surplusBonus = usedCount[sh.swatchIndex] * 0.35;
        const shareBonus = (usedArea[sh.swatchIndex] / Math.max(1, totalVisibleArea)) * 0.45;
        const primaryPenalty = sh.role === 'primary' ? -0.45 : 0;
        const score = areaScore + surplusBonus + shareBonus + primaryPenalty;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }

      if (bestIdx !== -1) {
        const chosen = activeShapes[bestIdx];
        usedCount[chosen.swatchIndex] -= 1;
        usedArea[chosen.swatchIndex] = Math.max(0, usedArea[chosen.swatchIndex] - chosen.area);
        chosen.swatchIndex = targetColor;
        usedCount[targetColor] += 1;
        usedArea[targetColor] += chosen.area;
      }
    }

    // Check if any colors remain uncovered (e.g. 12-color palette at complexity = 0 with only 5 shapes).
    const stillMissing = [];
    for (let c = 0; c < requiredCount; c += 1) {
      if (usedCount[c] === 0) stillMissing.push(c);
    }

    if (stillMissing.length > 0) {
      // Integrated Bauhaus color-register strip aligned directly on the primary structural rail.
      const horiz = !comp.isPortrait;
      const chipSize = clamp(comp.minDim * 0.036, 22, 36);
      const totalLen = stillMissing.length * chipSize;
      const cx = horiz
        ? clamp(comp.focalX, totalLen * 0.5 + 36, comp.virtualW - totalLen * 0.5 - 36)
        : clamp(comp.mainRailX, 42, comp.virtualW - 42);
      const cy = horiz
        ? clamp(comp.mainRailY + (comp.flipY ? -comp.heroR - chipSize : comp.heroR + chipSize), 42, comp.virtualH - 42)
        : clamp(comp.focalY, totalLen * 0.5 + 36, comp.virtualH - totalLen * 0.5 - 36);

      activeShapes.push({
        id: 99999,
        reveal: 0,
        layer: 6,
        role: 'accent',
        type: 'registerBar',
        cx,
        cy,
        baseAngle: 0,
        swatchIndex: stillMissing[0],
        overprint: false,
        useInk: false,
        alpha: 1,
        area: totalLen * chipSize,
        geom: { colors: stillMissing, chipSize, horiz },
        distort: { role: 'accent', shiftScale: 0.055, angleMax: comp.constructMaxAngle * 0.7, shearMax: 0, eccentricAngle: 0, eccentricScale: 0 }
      });
    }
  }

  function computePointDistort(px, py, spec, comp, distortion) {
    const d1 = Math.pow(distortion, 1.05);
    const dx = px - comp.focalX;
    const dy = py - comp.focalY;
    const dist = Math.hypot(dx, dy);
    const ux = dist > 1 ? dx / dist : Math.cos(spec.eccentricAngle);
    const uy = dist > 1 ? dy / dist : Math.sin(spec.eccentricAngle);

    const shiftMag = comp.minDim * spec.shiftScale * d1;
    const axisCos = Math.cos(comp.constructMaxAngle * d1);
    const axisSin = Math.sin(comp.constructMaxAngle * d1);
    return {
      tx: px + (ux * 0.72 + axisCos * 0.28) * shiftMag,
      ty: py + (uy * 0.72 + axisSin * 0.28) * shiftMag,
      dAngle: spec.angleMax * d1,
      d1
    };
  }

  function computeDistortedTransform(shape, comp, distortion) {
    const splitFrac = distortion > SPLIT_THRESHOLD
      ? clamp((distortion - SPLIT_THRESHOLD) / (1 - SPLIT_THRESHOLD), 0, 1)
      : 0;

    if (distortion <= 0.001) {
      return {
        tx: shape.cx,
        ty: shape.cy,
        angle: shape.baseAngle,
        shear: 0,
        eccX: 0,
        eccY: 0,
        splitFrac: 0
      };
    }

    const spec = shape.distort;
    const shearDir = spec.shearMax >= 0 ? 1 : -1;
    const eccMag = splitFrac > 0 ? lerp(0.32, 0.72, splitFrac) : 0;
    const eccX = Math.cos(spec.eccentricAngle) * eccMag;
    const eccY = Math.sin(spec.eccentricAngle) * eccMag;
    const shear = splitFrac > 0 ? shearDir * lerp(0.14, 0.34, splitFrac) : 0;

    const grp = shape.group;
    if (grp) {
      const base = computePointDistort(grp.pivotX, grp.pivotY, grp.distort, comp, distortion);

      if (grp.kind === 'rigid') {
        let lx = shape.cx - grp.pivotX;
        let ly = shape.cy - grp.pivotY;
        let splitAngle = 0;
        if (splitFrac > 0 && shape.split) {
          const slide = lerp(shape.split.minSlide || 0, shape.split.maxSlide || 0, splitFrac);
          lx += (shape.split.dx || 0) * slide;
          ly += (shape.split.dy || 0) * slide;
          splitAngle = lerp(shape.split.minAngle || 0, shape.split.maxAngle || 0, splitFrac);
        }
        const cosG = Math.cos(base.dAngle);
        const sinG = Math.sin(base.dAngle);
        return {
          tx: base.tx + (lx * cosG - ly * sinG),
          ty: base.ty + (lx * sinG + ly * cosG),
          angle: shape.baseAngle + base.dAngle + splitAngle,
          shear,
          eccX,
          eccY,
          splitFrac
        };
      }

      if (grp.kind === 'barGroup' && shape.barMeta) {
        const t = shape.barMeta.t;
        const d1 = base.d1;
        // Monotonic progressive spacing, same-sign cascade, and exact non-crossing fan pivot.
        const du = grp.spacingMax * d1 * (0.35 * t + 0.65 * t * t);
        const dv = grp.cascadeSign * grp.cascadeMax * d1 * t;
        const fanAngle = grp.fanSign * grp.fanMax * d1 * t;
        const vPivot = grp.fanSign >= 0 ? grp.maxHalfL : -grp.maxHalfL;
        const uLocal = shape.barMeta.uBase + du + vPivot * Math.sin(fanAngle);
        const vLocal = dv + vPivot * (1 - Math.cos(fanAngle));

        const baseA = grp.axisAngle + base.dAngle;
        const cosB = Math.cos(baseA);
        const sinB = Math.sin(baseA);
        return {
          tx: base.tx + (uLocal * cosB - vLocal * sinB),
          ty: base.ty + (uLocal * sinB + vLocal * cosB),
          angle: baseA + fanAngle,
          shear: 0,
          eccX: 0,
          eccY: 0,
          splitFrac
        };
      }

      if (grp.kind === 'echoChain' && shape.echoMeta) {
        const d1 = base.d1;
        const s = shape.echoMeta.uBase * (1 + grp.expandMax * d1);
        const totalL = Math.max(1, grp.totalLen * (1 + grp.expandMax * d1));
        const kappa = (grp.curveSign * grp.curveMax * d1) / totalL;
        const theta = kappa * s;
        let uLocal;
        let vLocal;
        if (Math.abs(theta) < 0.004) {
          uLocal = s;
          vLocal = 0;
        } else {
          uLocal = Math.sin(theta) / kappa;
          vLocal = (1 - Math.cos(theta)) / kappa;
        }

        const baseA = grp.axisAngle + base.dAngle;
        const cosB = Math.cos(baseA);
        const sinB = Math.sin(baseA);
        return {
          tx: base.tx + (uLocal * cosB - vLocal * sinB),
          ty: base.ty + (uLocal * sinB + vLocal * cosB),
          angle: shape.baseAngle + base.dAngle + theta,
          shear: 0,
          eccX: 0,
          eccY: 0,
          splitFrac
        };
      }

      if (grp.kind === 'arcGroup') {
        const arcOffset = splitFrac > 0
          ? grp.stepSign * shape.arcIndex * grp.fanAngleMax * splitFrac
          : 0;
        return {
          tx: base.tx,
          ty: base.ty,
          angle: shape.baseAngle + base.dAngle + arcOffset,
          shear: 0,
          eccX: 0,
          eccY: 0,
          splitFrac
        };
      }
    }

    const pt = computePointDistort(shape.cx, shape.cy, spec, comp, distortion);
    return {
      tx: pt.tx,
      ty: pt.ty,
      angle: shape.baseAngle + pt.dAngle,
      shear,
      eccX,
      eccY,
      splitFrac
    };
  }

  function applyOverprintStyle(ctx, color, colors, baseAlpha, overprint) {
    if (!overprint) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = baseAlpha;
      return;
    }
    if (colors.canMultiplyOverprint && color.L > 0.28) {
      // Multiply overprinting on pale near-neutral paper mimics Swiss silkscreen/lithograph ink mixing.
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = baseAlpha * 0.86;
    } else {
      // Translucent ink glaze preserves hue clarity and depth on dark and saturated grounds.
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = baseAlpha * colors.overprintGlazeAlpha;
    }
  }

  function drawShape(ctx, shape, comp, colors, distortion, cachedTf) {
    const tf = cachedTf || computeDistortedTransform(shape, comp, distortion);
    const col1 = shape.useInk
      ? colors.inkColor
      : colors.resolveTone(shape.swatchIndex, shape.toneShift);
    const col2 = shape.swatchIndex2 !== undefined
      ? colors.resolveTone(shape.swatchIndex2, shape.toneShift2)
      : col1;

    ctx.save();
    ctx.translate(tf.tx, tf.ty);
    if (tf.angle !== 0) ctx.rotate(tf.angle);
    applyOverprintStyle(ctx, col1, colors, shape.alpha, shape.overprint);

    const g = shape.geom;

    switch (shape.type) {
      case 'circle': {
        ctx.fillStyle = rgbString(col1);
        ctx.beginPath();
        ctx.arc(0, 0, g.r, 0, TAU);
        ctx.fill();
        break;
      }

      case 'halfCircle': {
        ctx.fillStyle = rgbString(col1);
        ctx.beginPath();
        ctx.arc(0, 0, g.r, 0, Math.PI, false);
        ctx.closePath();
        ctx.fill();
        break;
      }

      case 'quarterCircle': {
        const ox = -g.r * QUARTER_CENTROID;
        const oy = -g.r * QUARTER_CENTROID;
        ctx.fillStyle = rgbString(col1);
        ctx.beginPath();
        ctx.moveTo(ox, oy);
        ctx.arc(ox, oy, g.r, 0, HALF_PI, false);
        ctx.closePath();
        ctx.fill();
        break;
      }

      case 'splitCircle': {
        if (tf.splitFrac <= 0) {
          // Up to distortion 0.5, keep both halves strictly flush inside one clipped disc.
          ctx.beginPath();
          ctx.arc(0, 0, g.r, 0, TAU);
          ctx.clip();
          ctx.fillStyle = rgbString(col1);
          ctx.fillRect(-g.r - 2, -g.r - 2, g.r * 2 + 4, g.r + 2 + SEAM_OVERLAP);
          ctx.fillStyle = rgbString(col2);
          ctx.fillRect(-g.r - 2, 0, g.r * 2 + 4, g.r + 2);
        } else {
          // Above 0.5, slide cleanly along the shared diameter by at least 14% of the diameter.
          const slide = g.r * 2 * tf.shear;
          ctx.fillStyle = rgbString(col1);
          ctx.beginPath();
          ctx.arc(-slide * 0.5, 0, g.r, Math.PI, TAU, false);
          ctx.closePath();
          ctx.fill();

          ctx.fillStyle = rgbString(col2);
          ctx.beginPath();
          ctx.arc(slide * 0.5, 0, g.r, 0, Math.PI, false);
          ctx.closePath();
          ctx.fill();
        }
        break;
      }

      case 'ring': {
        ctx.fillStyle = rgbString(col1);
        ctx.beginPath();
        ctx.arc(0, 0, g.rOuter, 0, TAU, false);
        ctx.moveTo(g.rInner, 0);
        ctx.arc(0, 0, g.rInner, 0, TAU, true);
        ctx.fill('evenodd');
        break;
      }

      case 'arcBand': {
        if (g.sweep <= 0.002) break;
        ctx.fillStyle = rgbString(col1);
        if (g.sweep >= TAU - 0.004) {
          ctx.beginPath();
          ctx.arc(0, 0, g.rOuter, 0, TAU, false);
          ctx.moveTo(g.rInner, 0);
          ctx.arc(0, 0, g.rInner, 0, TAU, true);
          ctx.fill('evenodd');
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, g.rOuter, 0, g.sweep, false);
          ctx.arc(0, 0, g.rInner, g.sweep, 0, true);
          ctx.closePath();
          ctx.fill();
        }
        break;
      }

      case 'rect': {
        ctx.fillStyle = rgbString(col1);
        ctx.fillRect(-g.w * 0.5, -g.h * 0.5, g.w, g.h);
        break;
      }

      case 'triangle': {
        const hw = g.w * 0.5;
        const hh = g.h * 0.5;
        ctx.fillStyle = rgbString(col1);
        ctx.beginPath();
        if (g.right) {
          ctx.moveTo(-hw, -hh);
          ctx.lineTo(hw, -hh);
          ctx.lineTo(-hw, hh);
        } else {
          ctx.moveTo(hw, 0);
          ctx.lineTo(-hw, -hh);
          ctx.lineTo(-hw, hh);
        }
        ctx.closePath();
        ctx.fill();
        break;
      }

      case 'splitRect': {
        const hw = g.w * 0.5;
        const hh = g.h * 0.5;
        if (tf.splitFrac <= 0) {
          ctx.beginPath();
          ctx.rect(-hw, -hh, g.w, g.h);
          ctx.clip();
          ctx.fillStyle = rgbString(col1);
          ctx.fillRect(-hw - 1, -hh - 1, g.w + 2, g.h + 2);
          ctx.fillStyle = rgbString(col2);
          ctx.beginPath();
          if (g.diagFlip) {
            ctx.moveTo(-hw, -hh);
            ctx.lineTo(hw, hh);
            ctx.lineTo(-hw, hh);
          } else {
            ctx.moveTo(hw, -hh);
            ctx.lineTo(hw, hh);
            ctx.lineTo(-hw, hh);
          }
          ctx.closePath();
          ctx.fill();
        } else {
          // Above 0.5, slide cleanly along the shared diagonal by at least 14% of its smaller dimension.
          const diagLen = Math.hypot(g.w, g.h) || 1;
          const dirX = (g.diagFlip ? g.w : -g.w) / diagLen;
          const dirY = g.h / diagLen;
          const slide = Math.min(g.w, g.h) * tf.shear;
          const ox = dirX * slide * 0.5;
          const oy = dirY * slide * 0.5;

          ctx.fillStyle = rgbString(col1);
          ctx.beginPath();
          if (g.diagFlip) {
            ctx.moveTo(-hw + ox, -hh + oy);
            ctx.lineTo(hw + ox, -hh + oy);
            ctx.lineTo(hw + ox, hh + oy);
          } else {
            ctx.moveTo(-hw + ox, -hh + oy);
            ctx.lineTo(hw + ox, -hh + oy);
            ctx.lineTo(-hw + ox, hh + oy);
          }
          ctx.closePath();
          ctx.fill();

          ctx.fillStyle = rgbString(col2);
          ctx.beginPath();
          if (g.diagFlip) {
            ctx.moveTo(-hw - ox, -hh - oy);
            ctx.lineTo(hw - ox, hh - oy);
            ctx.lineTo(-hw - ox, hh - oy);
          } else {
            ctx.moveTo(hw - ox, -hh - oy);
            ctx.lineTo(hw - ox, hh - oy);
            ctx.lineTo(-hw - ox, hh - oy);
          }
          ctx.closePath();
          ctx.fill();
        }
        break;
      }

      case 'nestedDisc': {
        const eccMidX = tf.splitFrac > 0 ? (g.rOuter - g.rMid) * tf.eccX : 0;
        const eccMidY = tf.splitFrac > 0 ? (g.rOuter - g.rMid) * tf.eccY : 0;
        const eccInX = tf.splitFrac > 0 ? (g.rOuter - g.rInner) * tf.eccX * 1.05 : 0;
        const eccInY = tf.splitFrac > 0 ? (g.rOuter - g.rInner) * tf.eccY * 1.05 : 0;

        ctx.fillStyle = rgbString(col1);
        ctx.beginPath();
        ctx.arc(0, 0, g.rOuter, 0, TAU);
        ctx.fill();

        ctx.fillStyle = rgbString(col2);
        ctx.beginPath();
        ctx.arc(eccMidX, eccMidY, g.rMid, 0, TAU);
        ctx.fill();

        ctx.fillStyle = rgbString(colors.bgColor);
        ctx.beginPath();
        ctx.arc(eccInX, eccInY, g.rInner, 0, TAU);
        ctx.fill();
        break;
      }

      case 'lineGrid': {
        const hw = g.w * 0.5;
        const hh = g.h * 0.5;
        ctx.beginPath();
        if (g.clipCircle) {
          ctx.arc(0, 0, Math.min(hw, hh), 0, TAU);
        } else {
          ctx.rect(-hw, -hh, g.w, g.h);
        }
        ctx.clip();

        ctx.strokeStyle = rgbString(col1);
        ctx.lineWidth = g.lineWidth;
        ctx.lineCap = 'butt';
        ctx.beginPath();
        for (let y = -hh + g.spacing * 0.5; y <= hh; y += g.spacing) {
          ctx.moveTo(-hw - 2, y);
          ctx.lineTo(hw + 2, y);
        }
        ctx.stroke();
        break;
      }

      case 'dotGrid': {
        const totalW = (g.cols - 1) * g.spacing;
        const totalH = (g.rows - 1) * g.spacing;
        const maxR = Math.min(totalW, totalH) * 0.52 + g.dotR;
        ctx.fillStyle = rgbString(col1);
        ctx.beginPath();
        for (let r = 0; r < g.rows; r += 1) {
          const py = -totalH * 0.5 + r * g.spacing;
          for (let c = 0; c < g.cols; c += 1) {
            const px = -totalW * 0.5 + c * g.spacing;
            if (g.clipCircle && Math.hypot(px, py) > maxR) continue;
            ctx.moveTo(px + g.dotR, py);
            ctx.arc(px, py, g.dotR, 0, TAU);
          }
        }
        ctx.fill();
        break;
      }

      case 'hairline': {
        ctx.strokeStyle = rgbString(col1);
        ctx.lineWidth = g.width;
        ctx.lineCap = 'butt';
        ctx.beginPath();
        ctx.moveTo(g.x1, g.y1);
        ctx.lineTo(g.x2, g.y2);
        if (g.cross) {
          const tick = 9;
          ctx.moveTo(0, -tick);
          ctx.lineTo(0, tick);
        }
        ctx.stroke();
        break;
      }

      case 'registerBar': {
        const count = g.colors.length;
        const s = g.chipSize;
        const total = count * s;
        for (let i = 0; i < count; i += 1) {
          const c = colors.resolveTone(g.colors[i], 0);
          ctx.fillStyle = rgbString(c);
          if (g.horiz) {
            const x = -total * 0.5 + i * s;
            const w = i < count - 1 ? s + SEAM_OVERLAP : s;
            ctx.fillRect(x, -s * 0.5, w, s);
          } else {
            const y = -total * 0.5 + i * s;
            const h = i < count - 1 ? s + SEAM_OVERLAP : s;
            ctx.fillRect(-s * 0.5, y, s, h);
          }
        }
        break;
      }

      default:
        break;
    }

    ctx.restore();
  }

  function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
    const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
    const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
    const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
    const hasNeg = (d1 < 0) || (d2 < 0) || (d3 < 0);
    const hasPos = (d1 > 0) || (d2 > 0) || (d3 > 0);
    return !(hasNeg && hasPos);
  }

  function getShapeBoundRadius(shape, tf) {
    const g = shape.geom;
    switch (shape.type) {
      case 'circle':
      case 'halfCircle':
        return g.r;
      case 'splitCircle':
        return g.r + (tf.splitFrac > 0 ? Math.abs(g.r * tf.shear) : 0);
      case 'nestedDisc':
      case 'ring':
      case 'arcBand':
        return g.rOuter;
      case 'quarterCircle':
        return g.r * 1.05;
      case 'rect':
      case 'triangle':
        return Math.hypot(g.w * 0.5, g.h * 0.5);
      case 'splitRect':
        return Math.hypot(g.w * 0.5, g.h * 0.5) + (tf.splitFrac > 0 ? Math.abs(Math.min(g.w, g.h) * tf.shear * 0.5) : 0);
      default:
        return 0;
    }
  }

  function isPointInOccluder(wx, wy, occluder, tf) {
    const dx = wx - tf.tx;
    const dy = wy - tf.ty;
    const cosA = Math.cos(-tf.angle);
    const sinA = Math.sin(-tf.angle);
    const lx = dx * cosA - dy * sinA;
    const ly = dx * sinA + dy * cosA;
    const g = occluder.geom;

    switch (occluder.type) {
      case 'circle':
        return lx * lx + ly * ly <= g.r * g.r;
      case 'nestedDisc':
        return lx * lx + ly * ly <= g.rOuter * g.rOuter;
      case 'halfCircle':
        return ly >= 0 && lx * lx + ly * ly <= g.r * g.r;
      case 'quarterCircle': {
        const ox = -g.r * QUARTER_CENTROID;
        const oy = -g.r * QUARTER_CENTROID;
        const qx = lx - ox;
        const qy = ly - oy;
        return qx >= 0 && qy >= 0 && qx * qx + qy * qy <= g.r * g.r;
      }
      case 'splitCircle': {
        if (tf.splitFrac <= 0) return lx * lx + ly * ly <= g.r * g.r;
        const half = g.r * tf.shear;
        if (ly <= 0) return (lx + half) * (lx + half) + ly * ly <= g.r * g.r;
        return (lx - half) * (lx - half) + ly * ly <= g.r * g.r;
      }
      case 'rect':
        return Math.abs(lx) <= g.w * 0.5 && Math.abs(ly) <= g.h * 0.5;
      case 'splitRect': {
        const hw = g.w * 0.5;
        const hh = g.h * 0.5;
        if (tf.splitFrac <= 0) return Math.abs(lx) <= hw && Math.abs(ly) <= hh;
        const diagLen = Math.hypot(g.w, g.h) || 1;
        const ox = ((g.diagFlip ? g.w : -g.w) / diagLen) * Math.min(g.w, g.h) * tf.shear * 0.5;
        const oy = (g.h / diagLen) * Math.min(g.w, g.h) * tf.shear * 0.5;
        if (g.diagFlip) {
          return pointInTriangle(lx, ly, -hw + ox, -hh + oy, hw + ox, -hh + oy, hw + ox, hh + oy) ||
            pointInTriangle(lx, ly, -hw - ox, -hh - oy, hw - ox, hh - oy, -hw - ox, hh - oy);
        }
        return pointInTriangle(lx, ly, -hw + ox, -hh + oy, hw + ox, -hh + oy, -hw + ox, hh + oy) ||
          pointInTriangle(lx, ly, hw - ox, -hh - oy, hw - ox, hh - oy, -hw - ox, hh - oy);
      }
      case 'triangle': {
        const hw = g.w * 0.5;
        const hh = g.h * 0.5;
        if (g.right) {
          return lx >= -hw && ly >= -hh && ((lx + hw) / g.w) + ((ly + hh) / g.h) <= 1;
        }
        return lx >= -hw && lx <= hw && Math.abs(ly) <= hh * (hw - lx) / g.w;
      }
      default:
        return false;
    }
  }

  function isSolidOccluder(shape) {
    if (shape.overprint || shape.useInk || shape.alpha < 0.85 || shape.role === 'detail') return false;
    return shape.type === 'circle' ||
      shape.type === 'halfCircle' ||
      shape.type === 'quarterCircle' ||
      shape.type === 'splitCircle' ||
      shape.type === 'nestedDisc' ||
      shape.type === 'rect' ||
      shape.type === 'splitRect' ||
      shape.type === 'triangle';
  }

  function detectSliverFromSlices(sliceVisW, stepLen) {
    let hasSliver = false;
    let i = 0;
    while (i < sliceVisW.length) {
      if (sliceVisW[i] <= 0) {
        i += 1;
        continue;
      }
      const start = i;
      let maxW = 0;
      while (i < sliceVisW.length && sliceVisW[i] > 0) {
        if (sliceVisW[i] > maxW) maxW = sliceVisW[i];
        i += 1;
      }
      const islandLen = (i - start) * stepLen;
      if (maxW < MIN_SLIVER_SIZE || islandLen < MIN_SLIVER_SIZE) {
        hasSliver = true;
        break;
      }
    }
    return hasSliver;
  }

  // Detect bars or arc bands partially hidden behind opaque arches/blocks leaving narrow wedges or spikes,
  // and promote them cleanly in front so visible remains are never thinner than MIN_SLIVER_SIZE virtual units.
  function resolveSlivers(items, distortion) {
    const occluders = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!isSolidOccluder(item.sh)) continue;
      occluders.push({
        sh: item.sh,
        tf: item.tf,
        r: getShapeBoundRadius(item.sh, item.tf)
      });
    }
    if (occluders.length === 0) return;

    let promoted = false;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const sh = item.sh;
      if (sh.useInk || sh.overprint || sh.role === 'hero' || sh.alpha < 0.45) continue;
      if (sh.type !== 'rect' && sh.type !== 'arcBand') continue;

      const tf = item.tf;
      const myR = getShapeBoundRadius(sh, tf);
      const blockers = [];
      for (let j = 0; j < occluders.length; j += 1) {
        const occ = occluders[j];
        if (occ.sh === sh) continue;
        const isAbove = occ.sh.layer > sh.layer || (occ.sh.layer === sh.layer && occ.sh.id > sh.id);
        if (!isAbove) continue;
        if (sh.group && occ.sh.group === sh.group && distortion <= SPLIT_THRESHOLD) continue;
        if (Math.hypot(tf.tx - occ.tf.tx, tf.ty - occ.tf.ty) > myR + occ.r) continue;
        blockers.push(occ);
      }
      if (blockers.length === 0) continue;

      const cosA = Math.cos(tf.angle);
      const sinA = Math.sin(tf.angle);
      let hiddenCount = 0;
      let visCount = 0;
      let maxBlockingLayer = sh.layer;
      let sliceVisW;
      let stepLen;

      if (sh.type === 'rect') {
        const g = sh.geom;
        const isWLong = g.w >= g.h;
        const longLen = isWLong ? g.w : g.h;
        const shortLen = isWLong ? g.h : g.w;
        if (shortLen < 3) continue;

        const nx = clamp(Math.round(longLen / 10), 11, 25);
        const ny = clamp(Math.round(shortLen / 8), 7, 13);
        const cellW = shortLen / ny;
        stepLen = longLen / nx;
        sliceVisW = new Float32Array(nx);

        for (let ix = 0; ix < nx; ix += 1) {
          const u = ((ix + 0.5) / nx - 0.5) * longLen;
          let minVisJ = ny;
          let maxVisJ = -1;
          for (let iy = 0; iy < ny; iy += 1) {
            const v = ((iy + 0.5) / ny - 0.5) * shortLen;
            const lx = isWLong ? u : v;
            const ly = isWLong ? v : u;
            const wx = tf.tx + (lx * cosA - ly * sinA);
            const wy = tf.ty + (lx * sinA + ly * cosA);

            let hit = false;
            for (let b = 0; b < blockers.length; b += 1) {
              if (isPointInOccluder(wx, wy, blockers[b].sh, blockers[b].tf)) {
                hit = true;
                if (blockers[b].sh.layer > maxBlockingLayer) {
                  maxBlockingLayer = blockers[b].sh.layer;
                }
                break;
              }
            }
            if (hit) {
              hiddenCount += 1;
            } else {
              visCount += 1;
              if (iy < minVisJ) minVisJ = iy;
              if (iy > maxVisJ) maxVisJ = iy;
            }
          }
          if (maxVisJ >= minVisJ) {
            sliceVisW[ix] = (maxVisJ - minVisJ + 1) * cellW;
          }
        }
      } else {
        const g = sh.geom;
        const bandW = g.rOuter - g.rInner;
        if (bandW < 3 || g.sweep <= 0.01) continue;

        const rMid = (g.rOuter + g.rInner) * 0.5;
        const arcLen = rMid * g.sweep;
        const na = clamp(Math.round(arcLen / 16), 13, 29);
        const nr = clamp(Math.round(bandW / 4), 5, 9);
        const cellW = bandW / nr;
        stepLen = arcLen / na;
        sliceVisW = new Float32Array(na);

        for (let ia = 0; ia < na; ia += 1) {
          const ang = ((ia + 0.5) / na) * g.sweep;
          const ca = Math.cos(tf.angle + ang);
          const sa = Math.sin(tf.angle + ang);
          let minVisR = nr;
          let maxVisR = -1;
          for (let ir = 0; ir < nr; ir += 1) {
            const rad = g.rInner + ((ir + 0.5) / nr) * bandW;
            const wx = tf.tx + ca * rad;
            const wy = tf.ty + sa * rad;

            let hit = false;
            for (let b = 0; b < blockers.length; b += 1) {
              if (isPointInOccluder(wx, wy, blockers[b].sh, blockers[b].tf)) {
                hit = true;
                if (blockers[b].sh.layer > maxBlockingLayer) {
                  maxBlockingLayer = blockers[b].sh.layer;
                }
                break;
              }
            }
            if (hit) {
              hiddenCount += 1;
            } else {
              visCount += 1;
              if (ir < minVisR) minVisR = ir;
              if (ir > maxVisR) maxVisR = ir;
            }
          }
          if (maxVisR >= minVisR) {
            sliceVisW[ia] = (maxVisR - minVisR + 1) * cellW;
          }
        }
      }

      if (hiddenCount > 0 && visCount > 0 && maxBlockingLayer < 4.9) {
        if (detectSliverFromSlices(sliceVisW, stepLen)) {
          sh.layer = Math.min(4.8, maxBlockingLayer + 0.02);
          promoted = true;
        }
      }
    }

    if (promoted) {
      items.sort((a, b) => (a.sh.layer - b.sh.layer) || (a.sh.id - b.sh.id));
    }
  }

  function renderBackground(ctx, width, height, virtualW, virtualH, scale, comp, colors) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = rgbString(colors.bgColor);
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const radius = Math.hypot(virtualW, virtualH) * 0.72;
    const grad = ctx.createRadialGradient(
      comp.focalX, comp.focalY, radius * 0.08,
      comp.focalX, comp.focalY, radius
    );
    grad.addColorStop(0, rgbaString(colors.bgGlow, 1));
    grad.addColorStop(0.58, rgbaString(colors.bgColor, 1));
    grad.addColorStop(1, rgbaString(colors.bgEdge, 1));
    ctx.fillStyle = grad;
    ctx.fillRect(-4, -4, virtualW + 8, virtualH + 8);
    ctx.restore();
  }

  function applyPaperGrain(ctx, virtualW, virtualH, scale, seed) {
    if (typeof document === 'undefined') return;
    const grainRng = createRng(hashSeed(seed, 'geo-paper-grain'));
    const tileSize = 256;
    const tile = document.createElement('canvas');
    tile.width = tileSize;
    tile.height = tileSize;
    const tileCtx = tile.getContext('2d');
    if (!tileCtx) return;

    const img = tileCtx.createImageData(tileSize, tileSize);
    const data = img.data;
    for (let y = 0; y < tileSize; y += 1) {
      // Very subtle horizontal cotton-rag weave paired with mean-128 neutral tooth.
      const rowWeave = (grainRng() - 0.5) * 7;
      for (let x = 0; x < tileSize; x += 1) {
        const tooth = (grainRng() + grainRng() - 1) * 44;
        const v = clamp(Math.round(128 + tooth + rowWeave), 0, 255);
        const o = (y * tileSize + x) * 4;
        data[o] = v;
        data[o + 1] = v;
        data[o + 2] = v;
        data[o + 3] = 255;
      }
    }
    tileCtx.putImageData(img, 0, 0);

    const pattern = ctx.createPattern(tile, 'repeat');
    if (!pattern) return;

    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.globalCompositeOperation = 'overlay';
    ctx.globalAlpha = 0.046;
    ctx.fillStyle = pattern;
    ctx.fillRect(-4, -4, virtualW + 8, virtualH + 8);
    ctx.restore();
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

    const colors = buildGeometricColors(palette);
    const comp = buildComposition(virtualW, virtualH, colors, seed);

    if (!(await slicer.maybeYield())) return false;

    appendFlowShapes(comp, colors, complexity, flow, seed);

    // Filter full deterministic pool by complexity threshold so the composition grows smoothly without reshuffling.
    const activeShapes = [];
    for (let i = 0; i < comp.shapes.length; i += 1) {
      const sh = comp.shapes[i];
      if (sh.reveal <= complexity + 1e-4) {
        activeShapes.push(sh);
      }
    }

    enforcePaletteCoverage(activeShapes, comp, colors);

    // Stable z-order: drafting rails -> swept arcs -> hero & primary -> subdivisions -> flow echoes -> overprints -> micro accents.
    activeShapes.sort((a, b) => (a.layer - b.layer) || (a.id - b.id));

    const renderItems = new Array(activeShapes.length);
    for (let i = 0; i < activeShapes.length; i += 1) {
      const sh = activeShapes[i];
      renderItems[i] = {
        sh,
        tf: computeDistortedTransform(sh, comp, distortion)
      };
    }

    resolveSlivers(renderItems, distortion);

    if (!(await slicer.maybeYield())) return false;

    renderBackground(ctx, width, height, virtualW, virtualH, scale, comp, colors);

    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.imageSmoothingEnabled = true;

    for (let i = 0; i < renderItems.length; i += 1) {
      if ((i & 15) === 0 && !(await slicer.maybeYield())) {
        ctx.restore();
        return false;
      }
      drawShape(ctx, renderItems[i].sh, comp, colors, distortion, renderItems[i].tf);
    }

    ctx.restore();

    if (!(await slicer.maybeYield())) return false;
    applyPaperGrain(ctx, virtualW, virtualH, scale, seed);

    return Boolean(await slicer.maybeYield());
  }

  engine.registerStyle('geometric', {
    label: 'Geometric',
    background: true,
    draw
  });
})();
