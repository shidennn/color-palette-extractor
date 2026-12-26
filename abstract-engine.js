(() => {
  'use strict';

  const FLUID_REF_WIDTH = 1600;
  const FLUID_REF_HEIGHT = 1000;
  const FLUID_REF_AREA = FLUID_REF_WIDTH * FLUID_REF_HEIGHT;
  const FLUID_MARGIN = 240;
  const FLUID_REF_PAD_WIDTH = FLUID_REF_WIDTH + FLUID_MARGIN * 2;
  const FLUID_REF_PAD_HEIGHT = FLUID_REF_HEIGHT + FLUID_MARGIN * 2;
  const FLUID_REF_GRID_WIDTH = 340;
  const FLUID_REF_GRID_HEIGHT = 240;

  const IMAGE_MAX_LONG_SIDE = 1400;
  const IMAGE_FIELD_MAX_LONG = 480;
  const YIELD_BUDGET_MS = 12;

  const DEFAULT_COLOR = { red: 48, green: 76, blue: 112 };

  const F2 = 0.5 * (Math.sqrt(3) - 1);
  const G2 = (3 - Math.sqrt(3)) / 6;
  const SIMPLEX_SCALE = 98.5;

  // 16 isotropic unit gradient vectors avoid axis-aligned grid bias.
  const GRAD_X = new Float32Array(16);
  const GRAD_Y = new Float32Array(16);
  for (let i = 0; i < 16; i += 1) {
    const angle = (i * Math.PI * 2) / 16;
    GRAD_X[i] = Math.cos(angle);
    GRAD_Y[i] = Math.sin(angle);
  }

  // 4x4 Bayer matrix normalized to [-0.5, 0.5) for deterministic anti-banding dither.
  const BAYER_4X4 = new Float32Array([
    0, 8, 2, 10,
    12, 4, 14, 6,
    3, 11, 1, 9,
    15, 7, 13, 5
  ].map(value => value / 16 - 0.5));

  const EXP_LUT_SIZE = 1024;
  const EXP_LUT_MAX = 12;
  const EXP_LUT_SCALE = (EXP_LUT_SIZE - 1) / EXP_LUT_MAX;
  const EXP_LUT = new Float32Array(EXP_LUT_SIZE);
  for (let i = 0; i < EXP_LUT_SIZE; i += 1) {
    EXP_LUT[i] = Math.exp(-i / EXP_LUT_SCALE);
  }

  // Plastic constant R2 quasi-random sequence keeps stratified coverage uniform for any prefix N.
  const R2_A1 = 1 / 1.324717957244746;
  const R2_A2 = R2_A1 * R2_A1;

  // Catmull-Rom 1D cubic weights for 4x upsampling (t = 0.25, 0.5, 0.75).
  const CR_WEIGHTS = [
    [-0.0703125, 0.8671875, 0.2265625, -0.0234375],
    [-0.0625, 0.5625, 0.5625, -0.0625],
    [-0.0234375, 0.2265625, 0.8671875, -0.0703125]
  ];

  function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function clamp(value, min, max) {
    return value < min ? min : (value > max ? max : value);
  }

  function lerp(first, second, amount) {
    return first + (second - first) * amount;
  }

  function smoothstep(edge0, edge1, value) {
    const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function fastNegExp(value) {
    if (value <= 0) return 1;
    if (value >= EXP_LUT_MAX) return 0;
    const position = value * EXP_LUT_SCALE;
    const index = position | 0;
    const fraction = position - index;
    return EXP_LUT[index] + (EXP_LUT[index + 1] - EXP_LUT[index]) * fraction;
  }

  function clampSlider(value, fallback = 50) {
    if (value === null || value === undefined || value === '') return fallback;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return clamp(Math.round(numeric), 0, 100);
  }

  function normalizeSeed(value, fallback = 42) {
    if (value === null || value === undefined || value === '') return fallback;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return clamp(Math.round(numeric), 0, 999999);
  }

  function parseHexFallback(hex) {
    if (typeof hex !== 'string') return null;
    const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (!match) return null;
    const raw = match[1];
    return {
      red: parseInt(raw.slice(0, 2), 16),
      green: parseInt(raw.slice(2, 4), 16),
      blue: parseInt(raw.slice(4, 6), 16)
    };
  }

  function normalizePalette(colors) {
    const valid = [];
    if (Array.isArray(colors)) {
      for (let i = 0; i < colors.length && valid.length < 12; i += 1) {
        const entry = colors[i];
        if (!entry || typeof entry !== 'object') continue;
        const hasRgb = entry.red !== null && entry.red !== undefined && entry.red !== ''
          && entry.green !== null && entry.green !== undefined && entry.green !== ''
          && entry.blue !== null && entry.blue !== undefined && entry.blue !== '';
        let red = hasRgb ? Number(entry.red) : NaN;
        let green = hasRgb ? Number(entry.green) : NaN;
        let blue = hasRgb ? Number(entry.blue) : NaN;
        if (!Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue)) {
          const parsed = parseHexFallback(entry.hex);
          if (!parsed) continue;
          red = parsed.red;
          green = parsed.green;
          blue = parsed.blue;
        }
        valid.push({
          red: clamp(Math.round(red), 0, 255),
          green: clamp(Math.round(green), 0, 255),
          blue: clamp(Math.round(blue), 0, 255)
        });
      }
    }
    if (!valid.length) {
      valid.push({ red: DEFAULT_COLOR.red, green: DEFAULT_COLOR.green, blue: DEFAULT_COLOR.blue });
    }
    return valid;
  }

  function validateTargetCanvas(canvas) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new TypeError('AbstractEngine requires a valid target HTMLCanvasElement.');
    }
  }

  function commitCanvas(targetCanvas, offscreenCanvas, width, height) {
    if (targetCanvas.width !== width) targetCanvas.width = width;
    if (targetCanvas.height !== height) targetCanvas.height = height;
    const context = targetCanvas.getContext('2d');
    if (!context) throw new Error('Unable to acquire 2D rendering context on target canvas.');
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.globalCompositeOperation = 'source-over';
    context.globalAlpha = 1;
    context.imageSmoothingEnabled = true;
    context.clearRect(0, 0, width, height);
    context.drawImage(offscreenCanvas, 0, 0);
  }

  function computeImageOutputSize(naturalWidth, naturalHeight) {
    const longSide = Math.max(naturalWidth, naturalHeight);
    const targetLong = Math.min(IMAGE_MAX_LONG_SIDE, longSide);
    if (naturalWidth >= naturalHeight) {
      const width = Math.max(2, targetLong);
      const height = Math.max(2, Math.round((naturalHeight / naturalWidth) * targetLong));
      return { width, height };
    }
    const height = Math.max(2, targetLong);
    const width = Math.max(2, Math.round((naturalWidth / naturalHeight) * targetLong));
    return { width, height };
  }

  function createTimeSlicer(signal, budgetMs = YIELD_BUDGET_MS) {
    let lastYield = nowMs();
    let channel = typeof MessageChannel === 'function' ? new MessageChannel() : null;

    function yieldToBrowser() {
      return new Promise(resolve => {
        if (channel) {
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(null);
        } else {
          setTimeout(resolve, 0);
        }
      });
    }

    return {
      isAborted() {
        return Boolean(signal && signal.aborted);
      },
      async maybeYield() {
        if (signal && signal.aborted) return false;
        if (nowMs() - lastYield >= budgetMs) {
          await yieldToBrowser();
          lastYield = nowMs();
          if (signal && signal.aborted) return false;
        }
        return true;
      },
      dispose() {
        if (channel) {
          channel.port1.onmessage = null;
          channel.port1.close();
          channel.port2.close();
          channel = null;
        }
      }
    };
  }

  // Separate deterministic streams via Murmur-style avalanche mixing of seed and label.
  function hashSeed(baseSeed, label) {
    let hash = (baseSeed ^ 0x9e3779b9) >>> 0;
    for (let i = 0; i < label.length; i += 1) {
      hash = Math.imul(hash ^ label.charCodeAt(i), 0x85ebca6b);
      hash = (hash ^ (hash >>> 13)) >>> 0;
    }
    hash = Math.imul(hash ^ (hash >>> 16), 0xc2b2ae35);
    return (hash ^ (hash >>> 16)) >>> 0;
  }

  function createRng(seedValue) {
    let state = seedValue >>> 0;
    return function nextRandom() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function createSimplexTables(rng) {
    const permutation = new Uint8Array(512);
    const permutationMod16 = new Uint8Array(512);
    const base = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) base[i] = i;
    for (let i = 255; i > 0; i -= 1) {
      const swapIndex = Math.floor(rng() * (i + 1));
      const temp = base[i];
      base[i] = base[swapIndex];
      base[swapIndex] = temp;
    }
    for (let i = 0; i < 512; i += 1) {
      const value = base[i & 255];
      permutation[i] = value;
      permutationMod16[i] = value & 15;
    }
    return { permutation, permutationMod16 };
  }

  function createSimplex2D(rng) {
    const { permutation, permutationMod16 } = createSimplexTables(rng);

    return function noise2D(xin, yin) {
      const skew = (xin + yin) * F2;
      const cellI = Math.floor(xin + skew);
      const cellJ = Math.floor(yin + skew);
      const unskew = (cellI + cellJ) * G2;
      const x0 = xin - (cellI - unskew);
      const y0 = yin - (cellJ - unskew);

      let i1 = 0;
      let j1 = 1;
      if (x0 > y0) {
        i1 = 1;
        j1 = 0;
      }

      const x1 = x0 - i1 + G2;
      const y1 = y0 - j1 + G2;
      const x2 = x0 - 1 + 2 * G2;
      const y2 = y0 - 1 + 2 * G2;

      const ii = cellI & 255;
      const jj = cellJ & 255;
      const gi0 = permutationMod16[ii + permutation[jj]];
      const gi1 = permutationMod16[ii + i1 + permutation[jj + j1]];
      const gi2 = permutationMod16[ii + 1 + permutation[jj + 1]];

      let sum = 0;
      let t0 = 0.5 - x0 * x0 - y0 * y0;
      if (t0 > 0) {
        t0 *= t0;
        sum += t0 * t0 * (GRAD_X[gi0] * x0 + GRAD_Y[gi0] * y0);
      }

      let t1 = 0.5 - x1 * x1 - y1 * y1;
      if (t1 > 0) {
        t1 *= t1;
        sum += t1 * t1 * (GRAD_X[gi1] * x1 + GRAD_Y[gi1] * y1);
      }

      let t2 = 0.5 - x2 * x2 - y2 * y2;
      if (t2 > 0) {
        t2 *= t2;
        sum += t2 * t2 * (GRAD_X[gi2] * x2 + GRAD_Y[gi2] * y2);
      }

      return SIMPLEX_SCALE * sum;
    };
  }

  // Analytical C2 derivative of 2D Simplex noise yields an exact divergence-free curl field.
  function createSimplex2DGrad(rng) {
    const { permutation, permutationMod16 } = createSimplexTables(rng);

    return function grad2D(xin, yin, out) {
      const skew = (xin + yin) * F2;
      const cellI = Math.floor(xin + skew);
      const cellJ = Math.floor(yin + skew);
      const unskew = (cellI + cellJ) * G2;
      const x0 = xin - (cellI - unskew);
      const y0 = yin - (cellJ - unskew);

      let i1 = 0;
      let j1 = 1;
      if (x0 > y0) {
        i1 = 1;
        j1 = 0;
      }

      const x1 = x0 - i1 + G2;
      const y1 = y0 - j1 + G2;
      const x2 = x0 - 1 + 2 * G2;
      const y2 = y0 - 1 + 2 * G2;

      const ii = cellI & 255;
      const jj = cellJ & 255;
      const gi0 = permutationMod16[ii + permutation[jj]];
      const gi1 = permutationMod16[ii + i1 + permutation[jj + j1]];
      const gi2 = permutationMod16[ii + 1 + permutation[jj + 1]];

      let dx = 0;
      let dy = 0;

      const t0 = 0.5 - x0 * x0 - y0 * y0;
      if (t0 > 0) {
        const gx0 = GRAD_X[gi0];
        const gy0 = GRAD_Y[gi0];
        const dot0 = gx0 * x0 + gy0 * y0;
        const t0Cube = t0 * t0 * t0;
        dx += t0Cube * (t0 * gx0 - 8 * x0 * dot0);
        dy += t0Cube * (t0 * gy0 - 8 * y0 * dot0);
      }

      const t1 = 0.5 - x1 * x1 - y1 * y1;
      if (t1 > 0) {
        const gx1 = GRAD_X[gi1];
        const gy1 = GRAD_Y[gi1];
        const dot1 = gx1 * x1 + gy1 * y1;
        const t1Cube = t1 * t1 * t1;
        dx += t1Cube * (t1 * gx1 - 8 * x1 * dot1);
        dy += t1Cube * (t1 * gy1 - 8 * y1 * dot1);
      }

      const t2 = 0.5 - x2 * x2 - y2 * y2;
      if (t2 > 0) {
        const gx2 = GRAD_X[gi2];
        const gy2 = GRAD_Y[gi2];
        const dot2 = gx2 * x2 + gy2 * y2;
        const t2Cube = t2 * t2 * t2;
        dx += t2Cube * (t2 * gx2 - 8 * x2 * dot2);
        dy += t2Cube * (t2 * gy2 - 8 * y2 * dot2);
      }

      out[0] = SIMPLEX_SCALE * dx;
      out[1] = SIMPLEX_SCALE * dy;
    };
  }

  // Supports fractional octave counts so detail sliders fade higher harmonics in smoothly.
  function fbm2D(noise, x, y, octaves, persistence = 0.5, lacunarity = 2.02) {
    let sum = 0;
    let amplitude = 1;
    let frequency = 1;
    let norm = 0;
    const fullOctaves = Math.floor(octaves);
    for (let octave = 0; octave < fullOctaves; octave += 1) {
      sum += amplitude * noise(x * frequency, y * frequency);
      norm += amplitude;
      amplitude *= persistence;
      frequency *= lacunarity;
    }
    const remainder = octaves - fullOctaves;
    if (remainder > 0.001) {
      const partialAmplitude = amplitude * remainder;
      sum += partialAmplitude * noise(x * frequency, y * frequency);
      norm += partialAmplitude;
    }
    return sum / norm;
  }

  function srgbToLinear(channel) {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function linearToSrgbByte(value) {
    const clamped = clamp(value, 0, 1);
    const srgb = clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return clamp(Math.round(srgb * 255), 0, 255);
  }

  function rgbToOklab(red, green, blue) {
    const r = srgbToLinear(red);
    const g = srgbToLinear(green);
    const b = srgbToLinear(blue);

    const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
    const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
    const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

    const lCube = Math.cbrt(l);
    const mCube = Math.cbrt(m);
    const sCube = Math.cbrt(s);

    const L = 0.2104542553 * lCube + 0.7936177850 * mCube - 0.0040720468 * sCube;
    const a = 1.9779984951 * lCube - 2.4285922050 * mCube + 0.4505937099 * sCube;
    const ob = 0.0259040371 * lCube + 0.7827717662 * mCube - 0.8086757660 * sCube;
    return { L, a, b: ob, C: Math.hypot(a, ob), red, green, blue };
  }

  function oklabToLinearRgb(L, a, ob) {
    const lCube = L + 0.3963377774 * a + 0.2158037573 * ob;
    const mCube = L - 0.1055613458 * a - 0.0638541728 * ob;
    const sCube = L - 0.0894841775 * a - 1.2914855480 * ob;

    const l = lCube * lCube * lCube;
    const m = mCube * mCube * mCube;
    const s = sCube * sCube * sCube;

    return {
      r: +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      b: -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    };
  }

  function isLinearInGamut(rgb) {
    return rgb.r >= 0 && rgb.r <= 1 && rgb.g >= 0 && rgb.g <= 1 && rgb.b >= 0 && rgb.b <= 1;
  }

  function oklabToRgb(L, a, ob) {
    const targetL = clamp(L, 0, 1);
    let linear = oklabToLinearRgb(targetL, a, ob);
    // Preserve hue and lightness by scaling chroma into sRGB gamut when lightening/darkening.
    if (!isLinearInGamut(linear)) {
      let low = 0;
      let high = 1;
      for (let step = 0; step < 7; step += 1) {
        const mid = (low + high) * 0.5;
        const candidate = oklabToLinearRgb(targetL, a * mid, ob * mid);
        if (isLinearInGamut(candidate)) {
          low = mid;
          linear = candidate;
        } else {
          high = mid;
        }
      }
      linear = oklabToLinearRgb(targetL, a * low, ob * low);
    }
    return {
      red: linearToSrgbByte(linear.r),
      green: linearToSrgbByte(linear.g),
      blue: linearToSrgbByte(linear.b)
    };
  }

  function shiftOklabColor(color, deltaL, chromaScale = 1) {
    const nextL = clamp(color.L + deltaL, 0.025, 0.98);
    const nextA = color.a * chromaScale;
    const nextB = color.b * chromaScale;
    const rgb = oklabToRgb(nextL, nextA, nextB);
    return {
      L: nextL,
      a: nextA,
      b: nextB,
      C: Math.hypot(nextA, nextB),
      red: rgb.red,
      green: rgb.green,
      blue: rgb.blue
    };
  }

  function mixOklabValues(first, second, amount) {
    let t = clamp(amount, 0, 1);
    // Steepen transitions between vivid near-complementary pairs to avoid wide muddy grey bands.
    const chromaDot = first.a * second.a + first.b * second.b;
    if (chromaDot < -0.006 && first.C > 0.05 && second.C > 0.05) {
      t = t < 0.5
        ? 0.5 * Math.pow(2 * t, 1.38)
        : 1 - 0.5 * Math.pow(2 * (1 - t), 1.38);
    }
    const L = lerp(first.L, second.L, t);
    const a = lerp(first.a, second.a, t);
    const b = lerp(first.b, second.b, t);
    return { L, a, b, C: Math.hypot(a, b) };
  }

  function rgbaString(color, alpha) {
    return `rgba(${color.red},${color.green},${color.blue},${alpha.toFixed(3)})`;
  }

  function mirrorCoord(value, maxIndex) {
    if (maxIndex <= 0) return 0;
    if (value >= 0 && value <= maxIndex) return value;
    const period = maxIndex * 2;
    let wrapped = value % period;
    if (wrapped < 0) wrapped += period;
    return wrapped > maxIndex ? period - wrapped : wrapped;
  }

  // =========================================================================
  // FLUID ARTWORK ENGINE (renderFluid — paper marbling architecture)
  // =========================================================================

  function buildFluidPalette(rawColors) {
    const entries = rawColors.map(color => rgbToOklab(color.red, color.green, color.blue));

    let minL = 1;
    let maxL = 0;
    let sumL = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i];
      if (item.L < minL) minL = item.L;
      if (item.L > maxL) maxL = item.L;
      sumL += item.L;
    }
    const meanL = sumL / entries.length;
    const isAllDark = maxL < 0.42;
    const isAllLight = minL > 0.68;
    const contrastSpan = maxL - minL;

    // Give all-dark, all-light, and low-contrast palettes stronger tonal relief without altering hues.
    const highlightDelta = isAllDark
      ? clamp(0.28 + (0.42 - maxL) * 0.28, 0.28, 0.38)
      : (isAllLight ? 0.11 : (contrastSpan < 0.22 && meanL < 0.55 ? 0.24 : 0.17));
    const shadowDelta = isAllLight
      ? -clamp(0.25 + (minL - 0.68) * 0.30, 0.25, 0.36)
      : (isAllDark ? -0.14 : (contrastSpan < 0.22 && meanL >= 0.55 ? -0.23 : -0.16));

    // Dominant-weighted cumulative distribution (index 0 covers the largest area).
    const weights = new Float32Array(entries.length);
    const cdf = new Float32Array(entries.length);
    let totalWeight = 0;
    const decay = entries.length <= 3 ? 0.68 : 0.74;
    for (let i = 0; i < entries.length; i += 1) {
      const weight = Math.pow(decay, i);
      weights[i] = weight;
      totalWeight += weight;
    }
    let running = 0;
    for (let i = 0; i < entries.length; i += 1) {
      running += weights[i] / totalWeight;
      cdf[i] = running;
    }
    cdf[entries.length - 1] = 1;

    // Construct harmonious base liquid tones anchored strictly in the dominant colors.
    const primary = entries[0];
    let baseDeep;
    let baseMid;
    let baseHigh;

    if (entries.length === 1) {
      if (primary.L < 0.3) {
        baseDeep = shiftOklabColor(primary, -0.09, 0.92);
        baseMid = shiftOklabColor(primary, 0.08, 1.04);
        baseHigh = shiftOklabColor(primary, 0.28, 1.0);
      } else if (primary.L > 0.74) {
        baseDeep = shiftOklabColor(primary, -0.28, 1.06);
        baseMid = shiftOklabColor(primary, -0.11, 1.02);
        baseHigh = shiftOklabColor(primary, 0.04, 0.94);
      } else {
        baseDeep = shiftOklabColor(primary, -0.19, 0.98);
        baseMid = primary;
        baseHigh = shiftOklabColor(primary, 0.19, 0.96);
      }
    } else if (entries.length === 2) {
      const secondary = entries[1];
      const darkAnchor = primary.L <= secondary.L ? primary : secondary;
      const lightAnchor = secondary.L >= primary.L ? secondary : primary;
      baseDeep = shiftOklabColor(darkAnchor, shadowDelta * (isAllLight ? 0.95 : 0.72), 0.96);
      baseMid = primary;
      baseHigh = shiftOklabColor(lightAnchor, highlightDelta * (isAllDark ? 0.82 : 0.48), 0.98);
    } else {
      const secondary = entries[1];
      const tertiary = entries[2];
      const deepestDominant = primary.L <= secondary.L ? primary : secondary;
      baseDeep = shiftOklabColor(deepestDominant, shadowDelta * (isAllLight ? 0.92 : 0.68), 0.95);
      baseMid = primary;
      const mixedUpper = mixOklabValues(secondary, tertiary, 0.35);
      const upperL = isAllDark
        ? clamp(mixedUpper.L + highlightDelta * 0.65, 0.05, 0.96)
        : (isAllLight ? clamp(mixedUpper.L + 0.04, 0.05, 0.975) : mixedUpper.L);
      const upperRgb = oklabToRgb(upperL, mixedUpper.a, mixedUpper.b);
      baseHigh = { L: upperL, a: mixedUpper.a, b: mixedUpper.b, C: mixedUpper.C, ...upperRgb };
    }

    // Expanded tonal swatches for 1-color palettes so layers have rich sculptural depth.
    const workingColors = entries.length === 1
      ? [
        primary,
        shiftOklabColor(primary, primary.L > 0.72 ? -0.18 : 0.16, 1.02),
        shiftOklabColor(primary, primary.L < 0.32 ? 0.28 : -0.20, 0.98),
        shiftOklabColor(primary, primary.L > 0.72 ? -0.32 : 0.30, 0.95)
      ]
      : entries;

    let darkest = entries[0];
    let brightest = entries[0];
    for (let i = 1; i < entries.length; i += 1) {
      if (entries[i].L < darkest.L) darkest = entries[i];
      if (entries[i].L + entries[i].C * 0.4 > brightest.L + brightest.C * 0.4) {
        brightest = entries[i];
      }
    }

    const globalShadow = shiftOklabColor(darkest, shadowDelta * 1.15, 0.92);
    const globalGlow = shiftOklabColor(brightest, highlightDelta * 1.08, 0.94);

    return {
      entries,
      workingColors,
      cdf,
      baseDeep,
      baseMid,
      baseHigh,
      globalShadow,
      globalGlow,
      highlightDelta,
      shadowDelta,
      isAllDark,
      isAllLight
    };
  }

  function pickWeightedColor(palette, roll) {
    const { workingColors, cdf, entries } = palette;
    if (entries.length === 1) {
      const idx = Math.min(workingColors.length - 1, Math.floor(roll * workingColors.length));
      return workingColors[idx];
    }
    for (let i = 0; i < cdf.length; i += 1) {
      if (roll <= cdf[i]) return entries[i];
    }
    return entries[entries.length - 1];
  }

  function buildFluidGeometry(width, height) {
    const scale = Math.sqrt((width * height) / FLUID_REF_AREA);
    const vw = width / scale;
    const vh = height / scale;
    const padPxMargin = Math.max(1, Math.round(FLUID_MARGIN * scale));
    const padPxW = width + padPxMargin * 2;
    const padPxH = height + padPxMargin * 2;
    const padVw = padPxW / scale;
    const padVh = padPxH / scale;
    const gw = Math.max(16, Math.round((padVw / FLUID_REF_PAD_WIDTH) * (FLUID_REF_GRID_WIDTH - 1)) + 1);
    const gh = Math.max(16, Math.round((padVh / FLUID_REF_PAD_HEIGHT) * (FLUID_REF_GRID_HEIGHT - 1)) + 1);
    const extentX = vw / FLUID_REF_WIDTH;
    const extentY = vh / FLUID_REF_HEIGHT;
    const refAspect = FLUID_REF_WIDTH / FLUID_REF_HEIGHT;
    const elongation = Math.max(vw / vh, vh / vw) / refAspect;
    const countScale = elongation > 1 ? 1 + (elongation - 1) * 0.65 : 1;
    const lengthScale = Math.max(1, Math.max(vw, vh) / FLUID_REF_WIDTH);
    return {
      width,
      height,
      scale,
      vw,
      vh,
      padPxMargin,
      padPxW,
      padPxH,
      padVw,
      padVh,
      gw,
      gh,
      extentX,
      extentY,
      elongation,
      countScale,
      lengthScale
    };
  }

  // Smooth undistorted composition field (independent of distortion) keeps all ribbons silky and laminar.
  async function createFluidCompositionField(seed, geom, slicer) {
    const fieldRng = createRng(hashSeed(seed, 'fluid-field'));
    const noiseA = createSimplex2D(fieldRng);
    const noiseB = createSimplex2D(fieldRng);

    const { vw, vh, padVw, padVh, gw, gh, extentX, extentY, elongation } = geom;

    const archetype = Math.floor(fieldRng() * 4);
    const quadrant = Math.floor(fieldRng() * 4);
    const sweepAngle = quadrant * (Math.PI * 0.5) + 0.24 + fieldRng() * (Math.PI * 0.5 - 0.48);
    const cosA = Math.cos(sweepAngle);
    const sinA = Math.sin(sweepAngle);

    const focalU = (fieldRng() - 0.5) * (0.52 * extentX);
    const focalV = (fieldRng() - 0.5) * (0.34 * extentY);
    const phase1 = fieldRng() * Math.PI * 2;
    const phase2 = fieldRng() * Math.PI * 2;
    const spinSign = fieldRng() < 0.5 ? -1 : 1;
    const bendU = focalU + (fieldRng() - 0.5) * (0.38 * extentX);
    const bendV = focalV + (fieldRng() - 0.5) * (0.28 * extentY);
    const arcCenterU = (fieldRng() < 0.5 ? -1 : 1) * (0.68 + fieldRng() * 0.42) * extentX;
    const arcCenterV = (fieldRng() < 0.5 ? -1 : 1) * (0.52 + fieldRng() * 0.38) * extentY;

    const ox1 = (fieldRng() - 0.5) * 40;
    const oy1 = (fieldRng() - 0.5) * 40;
    const ox2 = (fieldRng() - 0.5) * 40;
    const oy2 = (fieldRng() - 0.5) * 40;

    const lightAngle = sweepAngle + Math.PI * 0.46 + (fieldRng() - 0.5) * 0.45;
    const lightX = Math.cos(lightAngle);
    const lightY = Math.sin(lightAngle);

    // Reserve one calm atmospheric zone opposite the focal current even at high complexity.
    const calmSide = fieldRng() < 0.5 ? 1 : -1;
    const calmU = clamp(focalU - sinA * calmSide * (0.56 * extentX), -0.68 * extentX, 0.68 * extentX);
    const calmV = clamp(focalV + cosA * calmSide * (0.42 * extentY), -0.42 * extentY, 0.42 * extentY);

    function evalMacroPotential(u, v) {
      const rx = u * cosA + v * sinA;
      const ry = -u * sinA + v * cosA;
      switch (archetype) {
        case 0:
          return ry + 0.24 * Math.sin(rx * 1.95 + phase1);
        case 1:
          return Math.hypot(u - arcCenterU, v - arcCenterV) * 1.1 + 0.14 * ry;
        case 2:
          return 0.40 * Math.sin(ry * 2.0 + phase1) + 0.16 * Math.cos(rx * 1.55 + phase2) + 0.48 * ry;
        default: {
          const du = u - bendU;
          const dv = v - bendV;
          return 0.68 * ry + spinSign * 0.30 * Math.exp(-(du * du + dv * dv) * 1.85);
        }
      }
    }

    const focalPsi = evalMacroPotential(focalU, focalV);
    const absSinA = Math.abs(sinA);
    const absCosA = Math.abs(cosA);
    const crossSpan = absSinA * (vw / (2 * FLUID_REF_HEIGHT)) + absCosA * (vh / (2 * FLUID_REF_HEIGHT));
    const refCrossSpan = absSinA * (FLUID_REF_WIDTH / (2 * FLUID_REF_HEIGHT)) + absCosA * 0.5;
    const bandScale = Math.max(1, crossSpan / refCrossSpan, elongation > 1 ? 1 + (elongation - 1) * 0.45 : 1);
    const focalBand = 0.29 * bandScale;

    const cellCount = gw * gh;
    const psiGrid = new Float32Array(cellCount);
    const toneGrid = new Float32Array(cellCount);
    const vxGrid = new Float32Array(cellCount);
    const vyGrid = new Float32Array(cellCount);
    const shadeGrid = new Float32Array(cellCount);

    const halfPadW = padVw * 0.5;
    const halfPadH = padVh * 0.5;
    const invH = 1 / FLUID_REF_HEIGHT;

    for (let gy = 0; gy < gh; gy += 1) {
      if ((gy & 31) === 0 && !(await slicer.maybeYield())) return null;
      const py = (gy / (gh - 1)) * padVh;
      const v = (py - halfPadH) * invH;
      const rowOffset = gy * gw;
      for (let gx = 0; gx < gw; gx += 1) {
        const px = (gx / (gw - 1)) * padVw;
        const u = (px - halfPadW) * invH;
        const macroPsi = evalMacroPotential(u, v);

        // Gentle low-frequency drift only (equivalent to smooth distortion 5..8).
        const f1 = noiseA(u * 1.05 + ox1, v * 1.05 + oy1);
        const f2 = noiseB(u * 1.9 + ox2, v * 1.9 + oy2);

        const idx = rowOffset + gx;
        psiGrid[idx] = macroPsi + 0.105 * f1 + 0.022 * f2;
        const rawTone = 0.28 * f1 + 0.34 * (macroPsi - focalPsi);
        toneGrid[idx] = 0.5 + 0.5 * Math.tanh(rawTone * 1.35);
      }
    }

    const du = (padVw * invH) / (gw - 1);
    const dv = (padVh * invH) / (gh - 1);
    const invTwoDu = 1 / (2 * du);
    const invTwoDv = 1 / (2 * dv);

    for (let gy = 0; gy < gh; gy += 1) {
      const ym = gy > 0 ? gy - 1 : 0;
      const yp = gy < gh - 1 ? gy + 1 : gh - 1;
      const rowOffset = gy * gw;
      for (let gx = 0; gx < gw; gx += 1) {
        const xm = gx > 0 ? gx - 1 : 0;
        const xp = gx < gw - 1 ? gx + 1 : gw - 1;
        const dPsiDx = (psiGrid[rowOffset + xp] - psiGrid[rowOffset + xm]) * invTwoDu;
        const dPsiDy = (psiGrid[yp * gw + gx] - psiGrid[ym * gw + gx]) * invTwoDv;

        const curlX = dPsiDy;
        const curlY = -dPsiDx;
        const mag = Math.hypot(curlX, curlY);
        const idx = rowOffset + gx;
        if (mag > 1e-4) {
          vxGrid[idx] = curlX / mag;
          vyGrid[idx] = curlY / mag;
        } else {
          vxGrid[idx] = cosA;
          vyGrid[idx] = sinA;
        }
        // Broad gentle silk shading derived strictly from the smooth macro field.
        shadeGrid[idx] = clamp((dPsiDx * lightX + dPsiDy * lightY) * 0.13, -1, 1);
      }
    }

    function sampleVelocity(px, py, out) {
      const fx = clamp((px / padVw) * (gw - 1), 0, gw - 1);
      const fy = clamp((py / padVh) * (gh - 1), 0, gh - 1);
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const x1 = x0 < gw - 1 ? x0 + 1 : x0;
      const y1 = y0 < gh - 1 ? y0 + 1 : y0;
      const tx = fx - x0;
      const ty = fy - y0;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      const i00 = y0 * gw + x0;
      const i10 = y0 * gw + x1;
      const i01 = y1 * gw + x0;
      const i11 = y1 * gw + x1;

      const vx = vxGrid[i00] * w00 + vxGrid[i10] * w10 + vxGrid[i01] * w01 + vxGrid[i11] * w11;
      const vy = vyGrid[i00] * w00 + vyGrid[i10] * w10 + vyGrid[i01] * w01 + vyGrid[i11] * w11;
      const len = Math.sqrt(vx * vx + vy * vy);
      if (len > 1e-4) {
        out[0] = vx / len;
        out[1] = vy / len;
      } else {
        out[0] = cosA;
        out[1] = sinA;
      }
    }

    function placementScore(px, py) {
      const u = (px - halfPadW) * invH;
      const v = (py - halfPadH) * invH;
      const delta = (evalMacroPotential(u, v) - focalPsi) / focalBand;
      const focal = Math.exp(-delta * delta);
      const dcu = u - calmU;
      const dcv = v - calmV;
      const calmMask = 1 - 0.84 * Math.exp(-(dcu * dcu + dcv * dcv) / 0.17);
      return focal * calmMask;
    }

    return {
      gw,
      gh,
      padVw,
      padVh,
      toneGrid,
      shadeGrid,
      lightX,
      lightY,
      focalViewX: vw * 0.5 + focalU * FLUID_REF_HEIGHT,
      focalViewY: vh * 0.5 + focalV * FLUID_REF_HEIGHT,
      calmViewX: vw * 0.5 + calmU * FLUID_REF_HEIGHT,
      calmViewY: vh * 0.5 + calmV * FLUID_REF_HEIGHT,
      sampleVelocity,
      placementScore
    };
  }

  async function renderFluidBase(targetCtx, field, palette, slicer) {
    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = field.gw;
    baseCanvas.height = field.gh;
    const baseCtx = baseCanvas.getContext('2d');
    if (!baseCtx) throw new Error('Unable to acquire 2D rendering context for base layer.');
    const imageData = baseCtx.createImageData(field.gw, field.gh);
    const data = imageData.data;

    const shadeStrength = palette.isAllDark ? 0.065 : (palette.isAllLight ? 0.06 : 0.055);

    for (let gy = 0; gy < field.gh; gy += 1) {
      if ((gy & 31) === 0 && !(await slicer.maybeYield())) {
        baseCanvas.width = 0;
        baseCanvas.height = 0;
        return false;
      }
      const rowOffset = gy * field.gw;
      const bayerRow = (gy & 3) * 4;
      for (let gx = 0; gx < field.gw; gx += 1) {
        const idx = rowOffset + gx;
        const tone = clamp(field.toneGrid[idx], 0, 1);

        let mixed;
        if (tone < 0.52) {
          mixed = mixOklabValues(palette.baseDeep, palette.baseMid, smoothstep(0, 0.52, tone));
        } else {
          mixed = mixOklabValues(palette.baseMid, palette.baseHigh, smoothstep(0.52, 1, tone));
        }

        const litL = clamp(mixed.L + field.shadeGrid[idx] * shadeStrength, 0.02, 0.98);
        const rgb = oklabToRgb(litL, mixed.a, mixed.b);
        const dither = BAYER_4X4[bayerRow + (gx & 3)] * 1.5;

        const out = idx * 4;
        data[out] = clamp(Math.round(rgb.red + dither), 0, 255);
        data[out + 1] = clamp(Math.round(rgb.green + dither), 0, 255);
        data[out + 2] = clamp(Math.round(rgb.blue + dither), 0, 255);
        data[out + 3] = 255;
      }
    }

    baseCtx.putImageData(imageData, 0, 0);
    targetCtx.imageSmoothingEnabled = true;
    targetCtx.imageSmoothingQuality = 'high';
    targetCtx.drawImage(baseCanvas, 0, 0, field.padVw, field.padVh);
    baseCanvas.width = 0;
    baseCanvas.height = 0;
    return true;
  }

  function traceFluidSpine(field, startX, startY, stepCount, stepLen, dirSign, outX, outY) {
    const maxHalf = Math.floor((outX.length - 1) / 2);
    const half = Math.min(Math.floor(stepCount / 2), maxHalf);
    const total = half * 2 + 1;
    const vel = [0, 0];
    const midVel = [0, 0];
    const pad = 180;
    const maxX = field.padVw + pad;
    const maxY = field.padVh + pad;

    const backX = new Float32Array(half + 1);
    const backY = new Float32Array(half + 1);
    let cx = startX;
    let cy = startY;
    backX[0] = cx;
    backY[0] = cy;
    let backCount = 0;

    for (let i = 1; i <= half; i += 1) {
      field.sampleVelocity(cx, cy, vel);
      field.sampleVelocity(cx - vel[0] * dirSign * stepLen * 0.5, cy - vel[1] * dirSign * stepLen * 0.5, midVel);
      cx -= midVel[0] * dirSign * stepLen;
      cy -= midVel[1] * dirSign * stepLen;
      backX[i] = cx;
      backY[i] = cy;
      backCount = i;
      if (cx < -pad || cx > maxX || cy < -pad || cy > maxY) break;
    }

    let writeIndex = 0;
    for (let i = backCount; i >= 0; i -= 1) {
      outX[writeIndex] = backX[i];
      outY[writeIndex] = backY[i];
      writeIndex += 1;
    }

    cx = startX;
    cy = startY;
    for (let i = 1; i <= half; i += 1) {
      field.sampleVelocity(cx, cy, vel);
      field.sampleVelocity(cx + vel[0] * dirSign * stepLen * 0.5, cy + vel[1] * dirSign * stepLen * 0.5, midVel);
      cx += midVel[0] * dirSign * stepLen;
      cy += midVel[1] * dirSign * stepLen;
      outX[writeIndex] = cx;
      outY[writeIndex] = cy;
      writeIndex += 1;
      if (cx < -pad || cx > maxX || cy < -pad || cy > maxY) break;
    }

    return Math.min(writeIndex, total);
  }

  function buildAndFillRibbonPath(ctx, spineX, spineY, count, halfWidth, taperExp, waveAmp, wavePhase, offsetNormal, shiftX, shiftY, buffers) {
    if (count < 4) return;
    const { leftX, leftY, rightX, rightY } = buffers;
    const last = count - 1;

    for (let i = 1; i < last; i += 1) {
      const tx = spineX[i + 1] - spineX[i - 1];
      const ty = spineY[i + 1] - spineY[i - 1];
      const tLen = Math.hypot(tx, ty) || 1;
      const nx = -ty / tLen;
      const ny = tx / tLen;

      const s = i / last;
      const taper = Math.pow(Math.sin(Math.PI * s), taperExp);
      const wave = 1 + waveAmp * Math.sin(Math.PI * 2 * s + wavePhase);
      let w = halfWidth * taper * wave;

      // Clamp ribbon width against local bend radius so wide veils never self-intersect.
      const prevDx = spineX[i] - spineX[i - 1];
      const prevDy = spineY[i] - spineY[i - 1];
      const nextDx = spineX[i + 1] - spineX[i];
      const nextDy = spineY[i + 1] - spineY[i];
      const prevLen = Math.hypot(prevDx, prevDy) || 1;
      const nextLen = Math.hypot(nextDx, nextDy) || 1;
      const cosTurn = clamp((prevDx * nextDx + prevDy * nextDy) / (prevLen * nextLen), -1, 1);
      const turnAngle = Math.acos(cosTurn);
      if (turnAngle > 0.1) {
        const safeWidth = (0.76 * ((prevLen + nextLen) * 0.5)) / turnAngle;
        if (w > safeWidth) w = safeWidth;
      }

      const cx = spineX[i] + nx * (offsetNormal * halfWidth * taper) + shiftX;
      const cy = spineY[i] + ny * (offsetNormal * halfWidth * taper) + shiftY;
      leftX[i] = cx + nx * w;
      leftY[i] = cy + ny * w;
      rightX[i] = cx - nx * w;
      rightY[i] = cy - ny * w;
    }

    const startX = spineX[0] + shiftX;
    const startY = spineY[0] + shiftY;
    const endX = spineX[last] + shiftX;
    const endY = spineY[last] + shiftY;

    ctx.beginPath();
    ctx.moveTo(startX, startY);
    for (let i = 1; i < last - 1; i += 1) {
      ctx.quadraticCurveTo(leftX[i], leftY[i], (leftX[i] + leftX[i + 1]) * 0.5, (leftY[i] + leftY[i + 1]) * 0.5);
    }
    ctx.quadraticCurveTo(leftX[last - 1], leftY[last - 1], endX, endY);
    for (let i = last - 1; i > 1; i -= 1) {
      ctx.quadraticCurveTo(rightX[i], rightY[i], (rightX[i] + rightX[i - 1]) * 0.5, (rightY[i] + rightY[i - 1]) * 0.5);
    }
    ctx.quadraticCurveTo(rightX[1], rightY[1], startX, startY);
    ctx.closePath();
    ctx.fill();
  }

  // Multi-pass feathered veil eliminates hard posterized polygon edges on broad ribbons.
  function drawFeatheredVeil(ctx, spineX, spineY, count, halfWidth, taperExp, wavePhase, troughColor, coreColor, crestColor, lightSide, peakAlpha, layers, buffers) {
    const widths = layers >= 5 ? [1.58, 1.28, 1.0, 0.72, 0.42] : [1.36, 1.04, 0.72, 0.36];
    const alphas = layers >= 5 ? [0.11, 0.17, 0.24, 0.26, 0.22] : [0.16, 0.28, 0.32, 0.26];
    const offsets = layers >= 5 ? [-0.14, -0.05, 0.04, 0.14, 0.26] : [-0.10, 0.02, 0.12, 0.26];

    for (let pass = 0; pass < widths.length; pass += 1) {
      const color = pass === 0
        ? troughColor
        : (pass === widths.length - 1 ? crestColor : coreColor);
      ctx.fillStyle = rgbaString(color, peakAlpha * alphas[pass]);
      buildAndFillRibbonPath(
        ctx,
        spineX,
        spineY,
        count,
        halfWidth * widths[pass],
        taperExp + pass * 0.04,
        0.10,
        wavePhase,
        lightSide * offsets[pass],
        0,
        0,
        buffers
      );
    }
  }

  function pickFluidAnchor(field, rng, focusCandidates, marginInset) {
    let bestX = field.padVw * 0.5;
    let bestY = field.padVh * 0.5;
    let bestScore = -1;
    const insetX = Math.min(marginInset, field.padVw * 0.45);
    const insetY = Math.min(marginInset, field.padVh * 0.45);
    const minX = insetX;
    const maxX = field.padVw - insetX;
    const minY = insetY;
    const maxY = field.padVh - insetY;
    for (let c = 0; c < focusCandidates; c += 1) {
      const x = minX + rng() * (maxX - minX);
      const y = minY + rng() * (maxY - minY);
      const score = field.placementScore(x, y);
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
        bestY = y;
      }
    }
    return { x: bestX, y: bestY };
  }

  // Large soft blooms anchor flow = 0 and provide atmospheric depth under parallel streams.
  async function drawFluidBlooms(ctx, field, geom, palette, complexityNorm, flowNorm, seed, slicer, buffers) {
    const bloomsRng = createRng(hashSeed(seed, 'fluid-shapes'));
    const colorCount = palette.entries.length;
    const minBlooms = Math.max(5, Math.min(colorCount, 8));
    const bloomCount = Math.round((minBlooms + 10 * complexityNorm) * geom.countScale);
    const spineX = buffers.spineX;
    const spineY = buffers.spineY;

    const cloudW = Math.max(1, Math.round(geom.padVw * 0.5));
    const cloudH = Math.max(1, Math.round(geom.padVh * 0.5));
    const cloudCanvas = document.createElement('canvas');
    cloudCanvas.width = cloudW;
    cloudCanvas.height = cloudH;
    const cloudCtx = cloudCanvas.getContext('2d');
    if (!cloudCtx) throw new Error('Unable to acquire 2D rendering context for bloom layer.');
    cloudCtx.scale(cloudW / geom.padVw, cloudH / geom.padVh);

    const bloomEmphasis = 1.28 - 0.36 * flowNorm;

    for (let i = 0; i < bloomCount; i += 1) {
      if ((i & 3) === 0 && !(await slicer.maybeYield())) {
        cloudCanvas.width = 0;
        cloudCanvas.height = 0;
        return false;
      }

      // Fixed RNG tuple per bloom preserves smooth slider evolution.
      const focusCandidates = i < 2 ? 2 : 3;
      const pos = pickFluidAnchor(field, bloomsRng, focusCandidates, 120);
      const sizeRoll = bloomsRng();
      const lengthRoll = bloomsRng();
      const colorRoll = bloomsRng();
      const blendRoll = bloomsRng();
      const phaseRoll = bloomsRng() * Math.PI * 2;
      const dirSign = bloomsRng() < 0.5 ? 1 : -1;

      const primaryColor = i < colorCount
        ? palette.entries[i]
        : pickWeightedColor(palette, colorRoll);
      const partnerColor = pickWeightedColor(palette, blendRoll);
      const mixedLab = mixOklabValues(primaryColor, partnerColor, i < colorCount ? 0.12 * blendRoll : 0.26 * blendRoll);
      const mixedRgb = oklabToRgb(mixedLab.L, mixedLab.a, mixedLab.b);
      const bloomColor = { ...mixedLab, ...mixedRgb };
      const lightColor = shiftOklabColor(bloomColor, palette.highlightDelta * 0.58, 0.95);

      const stepCount = Math.round(lerp(8, 52, flowNorm) * (0.72 + 0.56 * lengthRoll) * geom.lengthScale);
      const stepLen = lerp(18, 22, flowNorm);
      const count = traceFluidSpine(field, pos.x, pos.y, stepCount, stepLen, dirSign, spineX, spineY);
      if (count < 4) continue;

      const baseRadius = (210 + sizeRoll * 220) * (1.16 - 0.34 * flowNorm) * (1.06 - 0.16 * complexityNorm);
      const puffCount = Math.max(4, Math.min(11, Math.round(lerp(5, 10, flowNorm))));
      const puffStride = Math.max(1, Math.floor((count - 2) / puffCount));

      for (let k = 1; k < count - 1; k += puffStride) {
        const s = k / (count - 1);
        const env = Math.pow(Math.sin(Math.PI * s), 0.52);
        const radius = baseRadius * env * (0.88 + 0.16 * Math.sin(s * 5 + phaseRoll));
        if (radius < 28) continue;

        const peakAlpha = (0.14 + 0.08 * (1 - flowNorm)) * bloomEmphasis;
        const grad = cloudCtx.createRadialGradient(spineX[k], spineY[k], radius * 0.06, spineX[k], spineY[k], radius);
        grad.addColorStop(0, rgbaString(bloomColor, peakAlpha));
        grad.addColorStop(0.42, rgbaString(bloomColor, peakAlpha * 0.58));
        grad.addColorStop(0.75, rgbaString(lightColor, peakAlpha * 0.18));
        grad.addColorStop(1, rgbaString(bloomColor, 0));
        cloudCtx.fillStyle = grad;
        cloudCtx.beginPath();
        cloudCtx.arc(spineX[k], spineY[k], radius, 0, Math.PI * 2);
        cloudCtx.fill();
      }
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cloudCanvas, 0, 0, geom.padVw, geom.padVh);
    cloudCanvas.width = 0;
    cloudCanvas.height = 0;
    return true;
  }

  // Parallel silk ribbon bundles with dramatic width hierarchy (broad veils, medium satin, hair-fine).
  async function drawFluidRibbonBundles(ctx, field, geom, palette, complexityNorm, flowNorm, seed, slicer, buffers) {
    const bundleRng = createRng(hashSeed(seed, 'fluid-ribbons'));
    const colorCount = palette.entries.length;
    const bundleCount = Math.round((3 + 8 * complexityNorm) * geom.countScale);
    const maxBundles = Math.max(11, Math.ceil(11 * geom.countScale));
    const maxSiblingsPerBundle = 14;
    const spineX = buffers.spineX;
    const spineY = buffers.spineY;
    const vel = [0, 0];

    const mediumPerBundle = Math.round(lerp(1, 5, complexityNorm) * lerp(0.45, 1.0, flowNorm));
    const finePerBundle = Math.round(lerp(1, 8, complexityNorm) * smoothstep(0.06, 0.92, flowNorm));
    const streamVisibility = 0.54 + 0.46 * Math.pow(flowNorm, 0.72);

    // Pre-draw fixed RNG descriptors for every possible bundle so sliders evolve smoothly.
    const bundles = [];
    for (let b = 0; b < maxBundles; b += 1) {
      const focusCandidates = b < 2 ? 4 : (b < 7 ? 3 : 2);
      const anchor = pickFluidAnchor(field, bundleRng, focusCandidates, 160);
      const spreadRoll = bundleRng();
      const lengthRoll = bundleRng();
      const dirSign = bundleRng() < 0.5 ? 1 : -1;

      const siblings = [];
      for (let s = 0; s < maxSiblingsPerBundle; s += 1) {
        siblings.push({
          laneRoll: (bundleRng() - 0.5) * 2,
          alongRoll: (bundleRng() - 0.5) * 2,
          widthRoll: bundleRng(),
          lengthRoll: bundleRng(),
          opacityRoll: bundleRng(),
          colorRoll: bundleRng(),
          blendRoll: bundleRng(),
          shadeRoll: bundleRng(),
          phase: bundleRng() * Math.PI * 2
        });
      }

      bundles.push({
        anchor,
        spreadRoll,
        lengthRoll,
        dirSign,
        siblings
      });
    }

    // Pass 1: Broad feathered veils form luminous flowing bodies (short soft veils at flow = 0 -> full streams at 100).
    for (let b = 0; b < bundleCount; b += 1) {
      if ((b & 1) === 0 && !(await slicer.maybeYield())) return false;
      const bundle = bundles[b];
      field.sampleVelocity(bundle.anchor.x, bundle.anchor.y, vel);
      const nx = -vel[1];
      const ny = vel[0];
      const lightSide = (nx * field.lightX + ny * field.lightY) >= 0 ? 1 : -1;

      const veilCount = b < 3 || complexityNorm > 0.35 ? 2 : 1;
      for (let v = 0; v < veilCount; v += 1) {
        const sib = bundle.siblings[v];
        const domIndex = (b + v) % Math.min(3, palette.workingColors.length);
        const baseColor = v === 0 && b < Math.min(3, palette.workingColors.length)
          ? palette.workingColors[domIndex]
          : pickWeightedColor(palette, sib.colorRoll);

        const partner = pickWeightedColor(palette, sib.shadeRoll);
        const mixed = mixOklabValues(baseColor, partner, 0.22 * sib.blendRoll);
        const rgb = oklabToRgb(mixed.L, mixed.a, mixed.b);
        const veilColor = { ...mixed, ...rgb };
        const troughColor = shiftOklabColor(veilColor, palette.shadowDelta * 0.82, 0.96);
        const crestColor = shiftOklabColor(veilColor, palette.highlightDelta * 0.78, 0.96);

        const lateralOffset = sib.laneRoll * (60 + bundle.spreadRoll * 95);
        const alongOffset = sib.alongRoll * (110 * geom.lengthScale);
        const startX = bundle.anchor.x + nx * lateralOffset + vel[0] * alongOffset;
        const startY = bundle.anchor.y + ny * lateralOffset + vel[1] * alongOffset;

        const stepLen = lerp(11.5, 13.5, flowNorm);
        const stepCount = Math.round(lerp(34, 184, Math.pow(flowNorm, 0.88)) * (0.76 + 0.44 * bundle.lengthRoll) * geom.lengthScale);
        const count = traceFluidSpine(field, startX, startY, stepCount, stepLen, bundle.dirSign, spineX, spineY);
        if (count < 5) continue;

        const approxLen = (count - 1) * stepLen;
        const rawHalfWidth = (78 + sib.widthRoll * 74) * lerp(1.18, 0.88, flowNorm);
        const halfWidth = Math.min(rawHalfWidth, approxLen * 0.28);
        const taperExp = lerp(0.85, 1.12, flowNorm);
        const peakAlpha = (0.34 + 0.24 * sib.opacityRoll) * lerp(0.76, 1.0, flowNorm);

        drawFeatheredVeil(
          ctx, spineX, spineY, count, halfWidth, taperExp, sib.phase,
          troughColor, veilColor, crestColor, lightSide, peakAlpha, 5, buffers
        );
      }
    }

    // Pass 2: Medium parallel satin ribbons + guaranteed visible ribbons for every single palette color.
    const guaranteedPerColor = [];
    for (let c = 0; c < colorCount; c += 1) {
      guaranteedPerColor.push(c);
    }
    let nextGuaranteed = 0;

    for (let b = 0; b < bundleCount; b += 1) {
      if ((b & 1) === 0 && !(await slicer.maybeYield())) return false;
      const bundle = bundles[b];
      field.sampleVelocity(bundle.anchor.x, bundle.anchor.y, vel);
      const nx = -vel[1];
      const ny = vel[0];
      const lightSide = (nx * field.lightX + ny * field.lightY) >= 0 ? 1 : -1;
      const bundleSpread = 52 + bundle.spreadRoll * 110;

      // Ensure every palette color gets assigned to a bundle slot even at complexity = 0.
      const remainingBundles = bundleCount - b;
      const neededGuaranteed = Math.ceil((guaranteedPerColor.length - nextGuaranteed) / remainingBundles);
      const countForBundle = Math.max(mediumPerBundle, neededGuaranteed);

      for (let m = 0; m < countForBundle && m + 2 < maxSiblingsPerBundle; m += 1) {
        const sib = bundle.siblings[2 + m];
        const isGuaranteed = nextGuaranteed < guaranteedPerColor.length;
        const colorIndex = isGuaranteed ? guaranteedPerColor[nextGuaranteed] : -1;
        if (isGuaranteed) nextGuaranteed += 1;

        const baseColor = isGuaranteed
          ? palette.entries[colorIndex]
          : pickWeightedColor(palette, sib.colorRoll);
        let ribbonColor = baseColor;
        if (!isGuaranteed && palette.workingColors.length > 1 && sib.blendRoll < 0.36) {
          const partner = pickWeightedColor(palette, sib.shadeRoll);
          const mixed = mixOklabValues(baseColor, partner, sib.blendRoll * 0.5);
          const rgb = oklabToRgb(mixed.L, mixed.a, mixed.b);
          ribbonColor = { ...mixed, ...rgb };
        }

        const troughColor = shiftOklabColor(ribbonColor, palette.shadowDelta * (0.72 + 0.28 * sib.shadeRoll), 0.96);
        const crestColor = shiftOklabColor(ribbonColor, palette.highlightDelta * (0.74 + 0.32 * sib.shadeRoll), 0.96);

        const lateralOffset = sib.laneRoll * bundleSpread;
        const alongOffset = sib.alongRoll * (140 * geom.lengthScale);
        const startX = bundle.anchor.x + nx * lateralOffset + vel[0] * alongOffset;
        const startY = bundle.anchor.y + ny * lateralOffset + vel[1] * alongOffset;

        const stepLen = lerp(10.5, 13.0, flowNorm);
        const stepCount = Math.round(lerp(28, 192, Math.pow(flowNorm, 0.86)) * (0.72 + 0.52 * sib.lengthRoll) * geom.lengthScale);
        const count = traceFluidSpine(field, startX, startY, stepCount, stepLen, bundle.dirSign, spineX, spineY);
        if (count < 5) continue;

        const approxLen = (count - 1) * stepLen;
        const domWidthScale = isGuaranteed
          ? lerp(1.18, 0.72, colorIndex / Math.max(1, colorCount - 1))
          : 1;
        // At flow = 0, widen into soft broad veils instead of tight hard streaks.
        const rawHalfWidth = (18 + sib.widthRoll * 26) * domWidthScale * lerp(1.65, 0.88, flowNorm);
        const halfWidth = Math.min(rawHalfWidth, approxLen * 0.24);
        const taperExp = lerp(0.92, 1.18, flowNorm);
        const peakAlpha = (isGuaranteed ? 0.64 : 0.48) * (0.78 + 0.36 * sib.opacityRoll) * streamVisibility;

        // Soft directional under-shadow only for defined streams (subtle at low flow).
        if (flowNorm > 0.15) {
          const shadowOff = 4 + halfWidth * 0.18;
          ctx.fillStyle = rgbaString(palette.globalShadow, peakAlpha * 0.14 * flowNorm);
          buildAndFillRibbonPath(
            ctx, spineX, spineY, count, halfWidth * 1.18, taperExp, 0.08, sib.phase,
            0, -field.lightX * shadowOff, -field.lightY * shadowOff, buffers
          );
        }

        drawFeatheredVeil(
          ctx, spineX, spineY, count, halfWidth, taperExp, sib.phase,
          troughColor, ribbonColor, crestColor, lightSide, peakAlpha, flowNorm < 0.3 ? 5 : 4, buffers
        );
      }
    }

    // Pass 3: Hair-fine parallel silk threads ride along the bundle flanks (fade away near flow = 0).
    if (finePerBundle > 0) {
      const fineAlphaScale = smoothstep(0.06, 0.85, flowNorm);
      for (let b = 0; b < bundleCount; b += 1) {
        if ((b & 1) === 0 && !(await slicer.maybeYield())) return false;
        const bundle = bundles[b];
        field.sampleVelocity(bundle.anchor.x, bundle.anchor.y, vel);
        const nx = -vel[1];
        const ny = vel[0];
        const bundleSpread = 44 + bundle.spreadRoll * 105;

        for (let f = 0; f < finePerBundle; f += 1) {
          const sib = bundle.siblings[(6 + f) % maxSiblingsPerBundle];
          const source = pickWeightedColor(palette, sib.colorRoll);
          const fineColor = sib.shadeRoll > 0.55
            ? shiftOklabColor(source, palette.highlightDelta * 0.72, 0.96)
            : source;

          const lateralOffset = (sib.laneRoll + ((f & 1) ? 0.14 : -0.14)) * bundleSpread;
          const alongOffset = sib.alongRoll * (170 * geom.lengthScale);
          const startX = bundle.anchor.x + nx * lateralOffset + vel[0] * alongOffset;
          const startY = bundle.anchor.y + ny * lateralOffset + vel[1] * alongOffset;

          const stepLen = lerp(10, 12.5, flowNorm);
          const stepCount = Math.round(lerp(42, 198, flowNorm) * (0.7 + 0.55 * sib.lengthRoll) * geom.lengthScale);
          const count = traceFluidSpine(field, startX, startY, stepCount, stepLen, bundle.dirSign, spineX, spineY);
          if (count < 5) continue;

          const halfWidth = 1.1 + sib.widthRoll * 4.4;
          const alpha = (0.28 + 0.42 * sib.opacityRoll) * fineAlphaScale;

          // Subtle soft halo around hair-fine ribbon so it stays silky after marbling.
          ctx.fillStyle = rgbaString(fineColor, alpha * 0.22);
          buildAndFillRibbonPath(ctx, spineX, spineY, count, halfWidth * 2.1, 1.18, 0.06, sib.phase, 0, 0, 0, buffers);
          ctx.fillStyle = rgbaString(fineColor, alpha);
          buildAndFillRibbonPath(ctx, spineX, spineY, count, halfWidth, 1.26, 0.05, sib.phase, 0, 0, 0, buffers);
        }
      }
    }

    return true;
  }

  // Fine luminous highlight strands along the focal currents (virtually absent at flow = 0).
  async function drawFluidHighlightStrands(ctx, field, geom, palette, complexityNorm, flowNorm, seed, slicer, buffers) {
    const strandRng = createRng(hashSeed(seed, 'fluid-strands'));
    const strandActivity = smoothstep(0.08, 0.95, flowNorm);
    const strandCount = Math.round((4 + 40 * complexityNorm) * strandActivity * geom.countScale);
    if (strandCount <= 0) return true;

    const spineX = buffers.spineX;
    const spineY = buffers.spineY;

    for (let i = 0; i < strandCount; i += 1) {
      if ((i & 7) === 0 && !(await slicer.maybeYield())) return false;
      const pos = pickFluidAnchor(field, strandRng, 4, 170);
      const colorRoll = strandRng();
      const lengthRoll = strandRng();
      const widthRoll = strandRng();
      const alphaRoll = strandRng();
      const phaseRoll = strandRng() * Math.PI * 2;
      const dirSign = strandRng() < 0.5 ? 1 : -1;

      const sourceColor = i < palette.entries.length
        ? palette.entries[i]
        : pickWeightedColor(palette, colorRoll);
      const glintColor = shiftOklabColor(sourceColor, palette.highlightDelta * 1.18, 0.92);

      const stepLen = lerp(10, 12.6, flowNorm);
      const stepCount = Math.round(lerp(46, 198, flowNorm) * (0.68 + 0.56 * lengthRoll) * geom.lengthScale);
      const count = traceFluidSpine(field, pos.x, pos.y, stepCount, stepLen, dirSign, spineX, spineY);
      if (count < 5) continue;

      const halfWidth = 0.95 + widthRoll * 2.1;
      const strandAlpha = (0.24 + 0.46 * alphaRoll) * strandActivity;

      ctx.fillStyle = rgbaString(glintColor, strandAlpha * 0.22);
      buildAndFillRibbonPath(ctx, spineX, spineY, count, halfWidth * 2.5, 1.2, 0.05, phaseRoll, 0, 0, 0, buffers);
      ctx.fillStyle = rgbaString(glintColor, strandAlpha);
      buildAndFillRibbonPath(ctx, spineX, spineY, count, halfWidth, 1.32, 0.04, phaseRoll, 0, 0, 0, buffers);
    }

    return true;
  }

  // Separable 4x Catmull-Rom upsampler turns a coarse advection map into a C1-smooth fine map.
  function upsampleWarpMap4x(coarse, fine, cw, ch) {
    const fw = (cw - 1) * 4 + 1;
    const fh = (ch - 1) * 4 + 1;
    const mid = new Float32Array(fw * ch);

    for (let y = 0; y < ch; y += 1) {
      const srcRow = y * cw;
      const dstRow = y * fw;
      for (let x = 0; x < cw - 1; x += 1) {
        const p1 = coarse[srcRow + x];
        const p2 = coarse[srcRow + x + 1];
        const p0 = x > 0 ? coarse[srcRow + x - 1] : 2 * p1 - p2;
        const p3 = x + 2 < cw ? coarse[srcRow + x + 2] : 2 * p2 - p1;
        const out = dstRow + x * 4;
        mid[out] = p1;
        for (let k = 0; k < 3; k += 1) {
          const w = CR_WEIGHTS[k];
          mid[out + k + 1] = w[0] * p0 + w[1] * p1 + w[2] * p2 + w[3] * p3;
        }
      }
      mid[dstRow + fw - 1] = coarse[srcRow + cw - 1];
    }

    for (let x = 0; x < fw; x += 1) {
      for (let y = 0; y < ch - 1; y += 1) {
        const p1 = mid[y * fw + x];
        const p2 = mid[(y + 1) * fw + x];
        const p0 = y > 0 ? mid[(y - 1) * fw + x] : 2 * p1 - p2;
        const p3 = y + 2 < ch ? mid[(y + 2) * fw + x] : 2 * p2 - p1;
        const baseY = y * 4;
        fine[baseY * fw + x] = p1;
        for (let k = 0; k < 3; k += 1) {
          const w = CR_WEIGHTS[k];
          fine[(baseY + k + 1) * fw + x] = w[0] * p0 + w[1] * p1 + w[2] * p2 + w[3] * p3;
        }
      }
      fine[(fh - 1) * fw + x] = mid[(ch - 1) * fw + x];
    }
  }

  function sampleRgbaMirrored(data, width, height, x, y, out) {
    const maxX = width - 1;
    const maxY = height - 1;
    const mx = clamp(mirrorCoord(x, maxX), 0, maxX);
    const my = clamp(mirrorCoord(y, maxY), 0, maxY);
    const x0 = Math.floor(mx);
    const y0 = Math.floor(my);
    const x1 = x0 < maxX ? x0 + 1 : maxX;
    const y1 = y0 < maxY ? y0 + 1 : maxY;
    const tx = mx - x0;
    const ty = my - y0;
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;
    const row0 = y0 * width;
    const row1 = y1 * width;
    const i00 = (row0 + x0) * 4;
    const i10 = (row0 + x1) * 4;
    const i01 = (row1 + x0) * 4;
    const i11 = (row1 + x1) * 4;
    out[0] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
    out[1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
    out[2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
  }

  // Continuous, invertible paper-marbling warp via multi-step RK2 backward advection in curl noise.
  async function applyFluidMarblingWarp(padCanvas, outCtx, geom, distortionNorm, seed, slicer) {
    const { width, height, scale, vw, vh, padVw, padVh, padPxW, padPxH, padPxMargin } = geom;

    if (distortionNorm <= 0.001) {
      outCtx.imageSmoothingEnabled = true;
      outCtx.imageSmoothingQuality = 'high';
      outCtx.drawImage(
        padCanvas,
        padPxMargin, padPxMargin, width, height,
        0, 0, width, height
      );
      return true;
    }

    const warpRng = createRng(hashSeed(seed, 'fluid-warp'));
    const gradA = createSimplex2DGrad(warpRng);
    const gradB = createSimplex2DGrad(warpRng);

    // 1 to 2.5 broad features across the canvas; second octave fades in gently at higher distortion.
    const freq1 = 1.05 + warpRng() * 0.35;
    const freq2 = freq1 * 2.05;
    const ox1 = (warpRng() - 0.5) * 50;
    const oy1 = (warpRng() - 0.5) * 50;
    const ox2 = (warpRng() - 0.5) * 50;
    const oy2 = (warpRng() - 0.5) * 50;

    // Unnormalized curl preserves div(v) = 0 everywhere (area-preserving, singularity-free swirls).
    const amp1 = 1 / 2.4;
    const oct2Weight = 0.46 * smoothstep(0.24, 1.0, distortionNorm);
    const amp2 = oct2Weight / 2.4;

    const rawTime = 0.34 * Math.pow(distortionNorm, 1.15);
    // Trim top-end integration time slightly above distortion 55 so 100 stays folded without shredding.
    const totalTime = rawTime * (1 - 0.13 * smoothstep(0.55, 1.0, distortionNorm));
    const steps = Math.round(5 + 14 * distortionNorm);
    const dt = totalTime / steps;

    const g1 = [0, 0];
    const g2 = [0, 0];
    function evalCurlVelocity(u, v, out) {
      gradA(u * freq1 + ox1, v * freq1 + oy1, g1);
      let vx = g1[1] * amp1;
      let vy = -g1[0] * amp1;
      if (amp2 > 0.0005) {
        gradB(u * freq2 + ox2, v * freq2 + oy2, g2);
        vx += g2[1] * amp2;
        vy += -g2[0] * amp2;
      }
      out[0] = vx;
      out[1] = vy;
    }

    const cCellsX = Math.max(8, Math.round(vw / 8));
    const cCellsY = Math.max(8, Math.round(vh / 8));
    const cw = cCellsX + 1;
    const ch = cCellsY + 1;
    const coarseX = new Float32Array(cw * ch);
    const coarseY = new Float32Array(cw * ch);
    const v1 = [0, 0];
    const v2 = [0, 0];
    const invH = 1 / FLUID_REF_HEIGHT;
    const halfW = vw * 0.5;
    const halfH = vh * 0.5;
    const halfPadW = padVw * 0.5;
    const halfPadH = padVh * 0.5;

    function integratePoint(px, py, out) {
      let u = (px - halfW) * invH;
      let v = (py - halfH) * invH;
      for (let step = 0; step < steps; step += 1) {
        evalCurlVelocity(u, v, v1);
        evalCurlVelocity(u - v1[0] * dt * 0.5, v - v1[1] * dt * 0.5, v2);
        u -= v2[0] * dt;
        v -= v2[1] * dt;
      }
      out[0] = halfPadW + u * FLUID_REF_HEIGHT;
      out[1] = halfPadH + v * FLUID_REF_HEIGHT;
    }

    const advected = [0, 0];
    for (let gy = 0; gy < ch; gy += 1) {
      if ((gy & 7) === 0 && !(await slicer.maybeYield())) return false;
      const py = (gy / (ch - 1)) * vh;
      const rowOffset = gy * cw;
      for (let gx = 0; gx < cw; gx += 1) {
        const px = (gx / (cw - 1)) * vw;
        integratePoint(px, py, advected);
        const idx = rowOffset + gx;
        coarseX[idx] = advected[0];
        coarseY[idx] = advected[1];
      }
    }

    if (!(await slicer.maybeYield())) return false;

    const fw = cCellsX * 4 + 1;
    const fh = cCellsY * 4 + 1;
    const fineX = new Float32Array(fw * fh);
    const fineY = new Float32Array(fw * fh);
    upsampleWarpMap4x(coarseX, fineX, cw, ch);
    upsampleWarpMap4x(coarseY, fineY, cw, ch);

    if (!(await slicer.maybeYield())) return false;

    // Detect coarse cells with high corner-to-corner stretch (> 2.4 source units / output unit),
    // dilate by one cell, and replace interpolated fine points with exact RK2 trajectories.
    const rawMask = new Uint8Array(cCellsX * cCellsY);
    const coarseStep = Math.max(vw / cCellsX, vh / cCellsY);
    const edgeLimitSq = (2.4 * coarseStep) * (2.4 * coarseStep);
    const diagLimitSq = edgeLimitSq * 2;
    let anyHighShear = false;

    for (let gy = 0; gy < cCellsY; gy += 1) {
      const r0 = gy * cw;
      const r1 = (gy + 1) * cw;
      const mRow = gy * cCellsX;
      for (let gx = 0; gx < cCellsX; gx += 1) {
        const x00 = coarseX[r0 + gx];
        const y00 = coarseY[r0 + gx];
        const x10 = coarseX[r0 + gx + 1];
        const y10 = coarseY[r0 + gx + 1];
        const x01 = coarseX[r1 + gx];
        const y01 = coarseY[r1 + gx];
        const x11 = coarseX[r1 + gx + 1];
        const y11 = coarseY[r1 + gx + 1];

        const topSq = (x10 - x00) * (x10 - x00) + (y10 - y00) * (y10 - y00);
        const botSq = (x11 - x01) * (x11 - x01) + (y11 - y01) * (y11 - y01);
        const leftSq = (x01 - x00) * (x01 - x00) + (y01 - y00) * (y01 - y00);
        const rightSq = (x11 - x10) * (x11 - x10) + (y11 - y10) * (y11 - y10);
        const diag1Sq = (x11 - x00) * (x11 - x00) + (y11 - y00) * (y11 - y00);
        const diag2Sq = (x10 - x01) * (x10 - x01) + (y10 - y01) * (y10 - y01);

        if (topSq > edgeLimitSq || botSq > edgeLimitSq || leftSq > edgeLimitSq
          || rightSq > edgeLimitSq || diag1Sq > diagLimitSq || diag2Sq > diagLimitSq) {
          rawMask[mRow + gx] = 1;
          anyHighShear = true;
        }
      }
    }

    const fineStepX = vw / (fw - 1);
    const fineStepY = vh / (fh - 1);

    if (anyHighShear) {
      const dilatedMask = new Uint8Array(cCellsX * cCellsY);
      // Coarse-vertex blend weights equal 1 around core high-shear cells and 0 on the outer
      // boundary of the 1-cell dilation ring, guaranteeing a C0-seamless transition.
      const blendGrid = new Float32Array(cw * ch);

      for (let gy = 0; gy < cCellsY; gy += 1) {
        const mRow = gy * cCellsX;
        for (let gx = 0; gx < cCellsX; gx += 1) {
          if (!rawMask[mRow + gx]) continue;
          const yMin = gy > 0 ? gy - 1 : 0;
          const yMax = gy + 1 < cCellsY ? gy + 1 : cCellsY - 1;
          const xMin = gx > 0 ? gx - 1 : 0;
          const xMax = gx + 1 < cCellsX ? gx + 1 : cCellsX - 1;
          for (let ny = yMin; ny <= yMax; ny += 1) {
            const dRow = ny * cCellsX;
            for (let nx = xMin; nx <= xMax; nx += 1) {
              dilatedMask[dRow + nx] = 1;
            }
          }
          blendGrid[gy * cw + gx] = 1;
          blendGrid[gy * cw + gx + 1] = 1;
          blendGrid[(gy + 1) * cw + gx] = 1;
          blendGrid[(gy + 1) * cw + gx + 1] = 1;
        }
      }

      for (let fy = 0; fy < fh; fy += 1) {
        if ((fy & 7) === 0 && !(await slicer.maybeYield())) return false;
        const gy = Math.min(cCellsY - 1, fy >> 2);
        const ty = (fy - gy * 4) * 0.25;
        const oneMinusTy = 1 - ty;
        const dRow = gy * cCellsX;
        const bRow0 = gy * cw;
        const bRow1 = (gy + 1) * cw;
        const fRow = fy * fw;
        const py = fy * fineStepY;
        const isCoarseRow = (fy & 3) === 0;

        for (let fx = 0; fx < fw; fx += 1) {
          if (isCoarseRow && (fx & 3) === 0) continue;
          const gx = Math.min(cCellsX - 1, fx >> 2);
          if (!dilatedMask[dRow + gx]) continue;

          const tx = (fx - gx * 4) * 0.25;
          const w = (blendGrid[bRow0 + gx] * (1 - tx) + blendGrid[bRow0 + gx + 1] * tx) * oneMinusTy
            + (blendGrid[bRow1 + gx] * (1 - tx) + blendGrid[bRow1 + gx + 1] * tx) * ty;
          if (w <= 0.001) continue;

          integratePoint(fx * fineStepX, py, advected);
          const fIdx = fRow + fx;
          if (w >= 0.999) {
            fineX[fIdx] = advected[0];
            fineY[fIdx] = advected[1];
          } else {
            fineX[fIdx] += (advected[0] - fineX[fIdx]) * w;
            fineY[fIdx] += (advected[1] - fineY[fIdx]) * w;
          }
        }
      }
    }

    if (!(await slicer.maybeYield())) return false;

    const padCtx = padCanvas.getContext('2d', { willReadFrequently: true });
    if (!padCtx) throw new Error('Unable to acquire 2D context for marbling source readback.');
    const padData = padCtx.getImageData(0, 0, padPxW, padPxH).data;
    const outImage = outCtx.createImageData(width, height);
    const outData = outImage.data;
    const sample = [0, 0, 0];

    const cellsX = fw - 1;
    const cellsY = fh - 1;
    const invTwoFineStepX = 0.5 / fineStepX;
    const invTwoFineStepY = 0.5 / fineStepY;
    const invCellOutX = cellsX / width;
    const invCellOutY = cellsY / height;
    const yieldMask = scale > 1.4 ? 1 : 7;

    for (let cy = 0; cy < cellsY; cy += 1) {
      if ((cy & yieldMask) === 0 && !(await slicer.maybeYield())) return false;
      const yStart = cy === 0 ? 0 : Math.ceil((cy * height) / cellsY);
      const yEnd = cy === cellsY - 1 ? height : Math.ceil(((cy + 1) * height) / cellsY);
      if (yStart >= yEnd) continue;

      const fRow0 = cy * fw;
      const fRow1 = (cy + 1) * fw;

      for (let cx = 0; cx < cellsX; cx += 1) {
        const xStart = cx === 0 ? 0 : Math.ceil((cx * width) / cellsX);
        const xEnd = cx === cellsX - 1 ? width : Math.ceil(((cx + 1) * width) / cellsX);
        if (xStart >= xEnd) continue;

        const i00 = fRow0 + cx;
        const i10 = i00 + 1;
        const i01 = fRow1 + cx;
        const i11 = i01 + 1;

        const sx00 = fineX[i00];
        const sx10 = fineX[i10];
        const sx01 = fineX[i01];
        const sx11 = fineX[i11];
        const sy00 = fineY[i00];
        const sy10 = fineY[i10];
        const sy01 = fineY[i01];
        const sy11 = fineY[i11];

        // SVD of the 2x2 cell Jacobian gives exact principal stretch axes for anisotropic sampling.
        const jxx = ((sx10 - sx00) + (sx11 - sx01)) * invTwoFineStepX;
        const jyx = ((sy10 - sy00) + (sy11 - sy01)) * invTwoFineStepX;
        const jxy = ((sx01 - sx00) + (sx11 - sx10)) * invTwoFineStepY;
        const jyy = ((sy01 - sy00) + (sy11 - sy10)) * invTwoFineStepY;

        const gramE = jxx * jxx + jyx * jyx;
        const gramG = jxy * jxy + jyy * jyy;
        const gramF = jxx * jxy + jyx * jyy;
        const trace = gramE + gramG;
        const diff = gramE - gramG;
        const disc = Math.sqrt(diff * diff + 4 * gramF * gramF);
        const sigma1Sq = 0.5 * (trace + disc);
        const sigma2Sq = Math.max(0, 0.5 * (trace - disc));

        let nMajor = 1;
        let nMinor = 1;
        let p1x = 0;
        let p1y = 0;
        let p2x = 0;
        let p2y = 0;

        if (sigma1Sq > 1.32) {
          const sigma1 = Math.sqrt(sigma1Sq);
          const sigma2 = Math.sqrt(sigma2Sq);
          nMajor = clamp(Math.ceil(sigma1 * 1.15), 2, 12);
          nMinor = sigma2 > 1.18 ? clamp(Math.ceil(sigma2 * 1.05), 2, 3) : 1;

          const theta = 0.5 * Math.atan2(2 * gramF, diff);
          const u1x = Math.cos(theta);
          const u1y = Math.sin(theta);
          p1x = jxx * u1x + jxy * u1y;
          p1y = jyx * u1x + jyy * u1y;
          p2x = -jxx * u1y + jxy * u1x;
          p2y = -jyx * u1y + jyy * u1x;
        }

        const invSamples = 1 / (nMajor * nMinor);

        for (let y = yStart; y < yEnd; y += 1) {
          const rawTy = y * invCellOutY - cy;
          const ty = rawTy < 0 ? 0 : (rawTy > 1 ? 1 : rawTy);
          const oneMinusTy = 1 - ty;
          const outRowOffset = y * width;

          for (let x = xStart; x < xEnd; x += 1) {
            const rawTx = x * invCellOutX - cx;
            const tx = rawTx < 0 ? 0 : (rawTx > 1 ? 1 : rawTx);
            const oneMinusTx = 1 - tx;
            const sx = ((sx00 * oneMinusTx + sx10 * tx) * oneMinusTy + (sx01 * oneMinusTx + sx11 * tx) * ty) * scale;
            const sy = ((sy00 * oneMinusTx + sy10 * tx) * oneMinusTy + (sy01 * oneMinusTx + sy11 * tx) * ty) * scale;

            let r = 0;
            let g = 0;
            let b = 0;

            if (nMajor === 1) {
              sampleRgbaMirrored(padData, padPxW, padPxH, sx, sy, sample);
              r = sample[0];
              g = sample[1];
              b = sample[2];
            } else if (nMinor === 1) {
              for (let k = 0; k < nMajor; k += 1) {
                const a1 = (k + 0.5) / nMajor - 0.5;
                sampleRgbaMirrored(
                  padData, padPxW, padPxH,
                  sx + a1 * p1x,
                  sy + a1 * p1y,
                  sample
                );
                r += sample[0];
                g += sample[1];
                b += sample[2];
              }
              r *= invSamples;
              g *= invSamples;
              b *= invSamples;
            } else {
              for (let m = 0; m < nMinor; m += 1) {
                const a2 = (m + 0.5) / nMinor - 0.5;
                const baseX = sx + a2 * p2x;
                const baseY = sy + a2 * p2y;
                for (let k = 0; k < nMajor; k += 1) {
                  const a1 = (k + 0.5) / nMajor - 0.5;
                  sampleRgbaMirrored(
                    padData, padPxW, padPxH,
                    baseX + a1 * p1x,
                    baseY + a1 * p1y,
                    sample
                  );
                  r += sample[0];
                  g += sample[1];
                  b += sample[2];
                }
              }
              r *= invSamples;
              g *= invSamples;
              b *= invSamples;
            }

            const dst = (outRowOffset + x) * 4;
            outData[dst] = clamp(Math.round(r), 0, 255);
            outData[dst + 1] = clamp(Math.round(g), 0, 255);
            outData[dst + 2] = clamp(Math.round(b), 0, 255);
            outData[dst + 3] = 255;
          }
        }
      }
    }

    outCtx.putImageData(outImage, 0, 0);
    return true;
  }

  // Soft post-warp directional light, shadow counterweight, and fine anti-banding grain.
  function applyFluidAtmosphere(ctx, field, geom, palette, seed) {
    const { width, height, scale, vw, vh } = geom;
    const diagScale = Math.hypot(vw, vh) / Math.hypot(FLUID_REF_WIDTH, FLUID_REF_HEIGHT);

    ctx.save();
    ctx.scale(scale, scale);

    const lightMinX = Math.min(180, vw * 0.25);
    const lightMaxX = Math.max(vw - 180, vw * 0.75);
    const lightMinY = Math.min(140, vh * 0.25);
    const lightMaxY = Math.max(vh - 140, vh * 0.75);
    const lightCx = clamp(field.focalViewX + field.lightX * 220, lightMinX, lightMaxX);
    const lightCy = clamp(field.focalViewY + field.lightY * 160, lightMinY, lightMaxY);
    const lightGrad = ctx.createRadialGradient(lightCx, lightCy, 60, lightCx, lightCy, 960 * diagScale);
    const glowAlpha = palette.isAllLight ? 0.08 : (palette.isAllDark ? 0.16 : 0.12);
    lightGrad.addColorStop(0, rgbaString(palette.globalGlow, glowAlpha));
    lightGrad.addColorStop(0.55, rgbaString(palette.globalGlow, glowAlpha * 0.32));
    lightGrad.addColorStop(1, rgbaString(palette.globalGlow, 0));
    ctx.fillStyle = lightGrad;
    ctx.fillRect(0, 0, vw, vh);

    const shadowMinX = Math.min(120, vw * 0.25);
    const shadowMaxX = Math.max(vw - 120, vw * 0.75);
    const shadowMinY = Math.min(100, vh * 0.25);
    const shadowMaxY = Math.max(vh - 100, vh * 0.75);
    const shadowCx = clamp(field.calmViewX, shadowMinX, shadowMaxX);
    const shadowCy = clamp(field.calmViewY, shadowMinY, shadowMaxY);
    const shadowGrad = ctx.createRadialGradient(shadowCx, shadowCy, 80, shadowCx, shadowCy, 1180 * diagScale);
    const shadowAlpha = palette.isAllDark ? 0.18 : (palette.isAllLight ? 0.17 : 0.20);
    shadowGrad.addColorStop(0, rgbaString(palette.globalShadow, shadowAlpha));
    shadowGrad.addColorStop(0.58, rgbaString(palette.globalShadow, shadowAlpha * 0.36));
    shadowGrad.addColorStop(1, rgbaString(palette.globalShadow, 0));
    ctx.fillStyle = shadowGrad;
    ctx.fillRect(0, 0, vw, vh);

    ctx.restore();

    const grainRng = createRng(hashSeed(seed, 'fluid-grain'));
    const grainSize = 256;
    const grainCanvas = document.createElement('canvas');
    grainCanvas.width = grainSize;
    grainCanvas.height = grainSize;
    const grainCtx = grainCanvas.getContext('2d');
    if (grainCtx) {
      const grainData = grainCtx.createImageData(grainSize, grainSize);
      const pixels = grainData.data;
      for (let i = 0; i < grainSize * grainSize; i += 1) {
        const value = Math.floor(grainRng() * 256);
        const offset = i * 4;
        pixels[offset] = value;
        pixels[offset + 1] = value;
        pixels[offset + 2] = value;
        pixels[offset + 3] = 255;
      }
      grainCtx.putImageData(grainData, 0, 0);

      // Apply grain at 1:1 device pixels so high-res exports keep fine texture without blocky tiles.
      const pattern = ctx.createPattern(grainCanvas, 'repeat');
      if (pattern) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 0.016;
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, width, height);
        ctx.restore();
      }
    }
    grainCanvas.width = 0;
    grainCanvas.height = 0;
  }

  async function renderFluid(options = {}) {
    const {
      canvas,
      colors,
      complexity = 50,
      distortion = 50,
      flow = 50,
      seed = 42,
      signal,
      width = FLUID_REF_WIDTH,
      height = FLUID_REF_HEIGHT
    } = options;

    validateTargetCanvas(canvas);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new RangeError('AbstractEngine.renderFluid requires positive integer width and height.');
    }
    if (signal && signal.aborted) return false;

    const cleanColors = normalizePalette(colors);
    const complexityNorm = clampSlider(complexity, 50) / 100;
    const distortionNorm = clampSlider(distortion, 50) / 100;
    const flowNorm = clampSlider(flow, 50) / 100;
    const cleanSeed = normalizeSeed(seed, 42);
    const geom = buildFluidGeometry(width, height);

    const slicer = createTimeSlicer(signal);
    const padCanvas = document.createElement('canvas');
    const offscreen = document.createElement('canvas');
    try {
      const palette = buildFluidPalette(cleanColors);
      const field = await createFluidCompositionField(cleanSeed, geom, slicer);
      if (!field) return false;

      padCanvas.width = geom.padPxW;
      padCanvas.height = geom.padPxH;
      const padCtx = padCanvas.getContext('2d');
      if (!padCtx) throw new Error('Unable to acquire 2D rendering context for padded fluid canvas.');
      padCtx.setTransform(geom.scale, 0, 0, geom.scale, 0, 0);

      const okBase = await renderFluidBase(padCtx, field, palette, slicer);
      if (!okBase) return false;

      const maxSpinePoints = Math.ceil(240 * geom.lengthScale);
      const buffers = {
        spineX: new Float32Array(maxSpinePoints),
        spineY: new Float32Array(maxSpinePoints),
        leftX: new Float32Array(maxSpinePoints),
        leftY: new Float32Array(maxSpinePoints),
        rightX: new Float32Array(maxSpinePoints),
        rightY: new Float32Array(maxSpinePoints)
      };

      const okBlooms = await drawFluidBlooms(padCtx, field, geom, palette, complexityNorm, flowNorm, cleanSeed, slicer, buffers);
      if (!okBlooms) return false;

      const okRibbons = await drawFluidRibbonBundles(padCtx, field, geom, palette, complexityNorm, flowNorm, cleanSeed, slicer, buffers);
      if (!okRibbons) return false;

      const okStrands = await drawFluidHighlightStrands(padCtx, field, geom, palette, complexityNorm, flowNorm, cleanSeed, slicer, buffers);
      if (!okStrands) return false;

      offscreen.width = width;
      offscreen.height = height;
      const outCtx = offscreen.getContext('2d');
      if (!outCtx) throw new Error('Unable to acquire 2D rendering context for output canvas.');

      const okWarp = await applyFluidMarblingWarp(padCanvas, outCtx, geom, distortionNorm, cleanSeed, slicer);
      padCanvas.width = 0;
      padCanvas.height = 0;
      if (!okWarp) return false;

      if (!(await slicer.maybeYield())) return false;
      applyFluidAtmosphere(outCtx, field, geom, palette, cleanSeed);

      if (slicer.isAborted()) return false;
      commitCanvas(canvas, offscreen, width, height);
      return true;
    } finally {
      padCanvas.width = 0;
      padCanvas.height = 0;
      offscreen.width = 0;
      offscreen.height = 0;
      slicer.dispose();
    }
  }

  // =========================================================================
  // IMAGE ABSTRACTION ENGINE (renderImage)
  // =========================================================================

  async function prepareOpaqueImageBuffer(image, width, height, naturalWidth, naturalHeight, useCoverCrop, slicer) {
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = width;
    tempCanvas.height = height;
    let raw;
    try {
      const tempCtx = tempCanvas.getContext('2d', { willReadFrequently: true });
      if (!tempCtx) throw new Error('Unable to acquire 2D context for image sampling.');
      tempCtx.imageSmoothingEnabled = true;
      tempCtx.imageSmoothingQuality = 'high';
      if (useCoverCrop) {
        const srcAspect = naturalWidth / naturalHeight;
        const dstAspect = width / height;
        let sx = 0;
        let sy = 0;
        let sw = naturalWidth;
        let sh = naturalHeight;
        if (srcAspect > dstAspect) {
          sw = naturalHeight * dstAspect;
          sx = (naturalWidth - sw) * 0.5;
        } else if (srcAspect < dstAspect) {
          sh = naturalWidth / dstAspect;
          sy = (naturalHeight - sh) * 0.5;
        }
        tempCtx.drawImage(image, sx, sy, sw, sh, 0, 0, width, height);
      } else {
        tempCtx.drawImage(image, 0, 0, width, height);
      }
      raw = tempCtx.getImageData(0, 0, width, height).data;
    } finally {
      tempCanvas.width = 0;
      tempCanvas.height = 0;
    }

    const pixelCount = width * height;
    const rgb = new Float32Array(pixelCount * 3);

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let aSum = 0;
    let hasTransparency = false;

    for (let i = 0; i < pixelCount; i += 1) {
      if ((i & 65535) === 0 && !(await slicer.maybeYield())) return null;
      const idx = i * 4;
      const alpha = raw[idx + 3];
      if (alpha < 255) hasTransparency = true;
      if (alpha > 0) {
        const w = alpha / 255;
        rSum += raw[idx] * w;
        gSum += raw[idx + 1] * w;
        bSum += raw[idx + 2] * w;
        aSum += w;
      }
    }

    if (!hasTransparency) {
      for (let i = 0; i < pixelCount; i += 1) {
        if ((i & 65535) === 0 && !(await slicer.maybeYield())) return null;
        const src = i * 4;
        const dst = i * 3;
        rgb[dst] = raw[src];
        rgb[dst + 1] = raw[src + 1];
        rgb[dst + 2] = raw[src + 2];
      }
      return rgb;
    }

    // Derive a calm neutral backdrop from the image's average opaque color.
    let bgR = 128;
    let bgG = 126;
    let bgB = 122;
    if (aSum > 0) {
      const avgR = rSum / aSum;
      const avgG = gSum / aSum;
      const avgB = bSum / aSum;
      const lum = 0.2126 * avgR + 0.7152 * avgG + 0.0722 * avgB;
      bgR = avgR * 0.45 + lum * 0.55;
      bgG = avgG * 0.45 + lum * 0.55;
      bgB = avgB * 0.45 + lum * 0.55;
    }

    for (let i = 0; i < pixelCount; i += 1) {
      if ((i & 65535) === 0 && !(await slicer.maybeYield())) return null;
      const src = i * 4;
      const dst = i * 3;
      const alpha = raw[src + 3] / 255;
      const invAlpha = 1 - alpha;
      rgb[dst] = raw[src] * alpha + bgR * invAlpha;
      rgb[dst + 1] = raw[src + 1] * alpha + bgG * invAlpha;
      rgb[dst + 2] = raw[src + 2] * alpha + bgB * invAlpha;
    }
    return rgb;
  }

  // Row-major separable O(1) box blur builds a texture-suppressed guide without column-stride cache misses.
  async function boxBlurRgbGuide(srcBuf, dstBuf, width, height, radius, slicer) {
    const rH = Math.min(radius, width - 1);
    const rV = Math.min(radius, height - 1);
    const pR = new Float64Array(width + 1);
    const pG = new Float64Array(width + 1);
    const pB = new Float64Array(width + 1);
    const maxX = width - 1;
    const maxY = height - 1;
    const rowStride = width * 3;

    for (let y = 0; y < height; y += 1) {
      if ((y & 31) === 0 && !(await slicer.maybeYield())) return false;
      const row = y * rowStride;
      pR[0] = 0;
      pG[0] = 0;
      pB[0] = 0;
      for (let x = 0; x < width; x += 1) {
        const idx = row + x * 3;
        pR[x + 1] = pR[x] + srcBuf[idx];
        pG[x + 1] = pG[x] + srcBuf[idx + 1];
        pB[x + 1] = pB[x] + srcBuf[idx + 2];
      }
      for (let x = 0; x < width; x += 1) {
        const left = x - rH > 0 ? x - rH : 0;
        const right = x + rH < maxX ? x + rH : maxX;
        const inv = 1 / (right - left + 1);
        const idx = row + x * 3;
        dstBuf[idx] = (pR[right + 1] - pR[left]) * inv;
        dstBuf[idx + 1] = (pG[right + 1] - pG[left]) * inv;
        dstBuf[idx + 2] = (pB[right + 1] - pB[left]) * inv;
      }
    }

    if (rV <= 0) return true;

    const ringSize = rV + 1;
    const ring = new Float32Array(ringSize * rowStride);
    const sums = new Float64Array(rowStride);
    for (let y = 0; y <= rV; y += 1) {
      const row = y * rowStride;
      for (let k = 0; k < rowStride; k += 1) {
        sums[k] += dstBuf[row + k];
      }
    }

    for (let y = 0; y < height; y += 1) {
      if ((y & 31) === 0 && !(await slicer.maybeYield())) return false;
      const curRow = y * rowStride;
      const saveSlot = (y % ringSize) * rowStride;
      const top = y - rV > 0 ? y - rV : 0;
      const bottom = y + rV < maxY ? y + rV : maxY;
      const inv = 1 / (bottom - top + 1);

      for (let k = 0; k < rowStride; k += 1) {
        ring[saveSlot + k] = dstBuf[curRow + k];
        dstBuf[curRow + k] = sums[k] * inv;
      }

      if (y - rV >= 0) {
        const dropSlot = ((y - rV) % ringSize) * rowStride;
        for (let k = 0; k < rowStride; k += 1) {
          sums[k] -= ring[dropSlot + k];
        }
      }
      if (y + 1 + rV <= maxY) {
        const addRow = (y + 1 + rV) * rowStride;
        for (let k = 0; k < rowStride; k += 1) {
          sums[k] += dstBuf[addRow + k];
        }
      }
    }

    return true;
  }

  // Gastal & Oliveira O(1)-per-pixel edge-preserving recursive Domain Transform filter (supports optional guide).
  async function applyDomainTransformFilter(buf, guideBuf, width, height, sigmaS, sigmaR, iterations, slicer) {
    const ratio = sigmaS / Math.max(1, sigmaR);
    const rowDist = new Float32Array(width);
    const colDist = new Float32Array(width * height);
    const iterNorm = Math.sqrt(Math.pow(4, iterations) - 1);

    for (let iter = 0; iter < iterations; iter += 1) {
      const sigmaH = sigmaS * Math.sqrt(3) * Math.pow(2, iterations - 1 - iter) / iterNorm;
      const invSigmaH = Math.SQRT2 / Math.max(0.08, sigmaH);
      const edgeSrc = iter === 0 && guideBuf ? guideBuf : buf;

      // Horizontal pass.
      for (let y = 0; y < height; y += 1) {
        if ((y & 31) === 0 && !(await slicer.maybeYield())) return false;
        const rowBase = y * width * 3;
        for (let x = 1; x < width; x += 1) {
          const idx = rowBase + x * 3;
          const prev = idx - 3;
          const diff = (
            Math.abs(edgeSrc[idx] - edgeSrc[prev])
            + Math.abs(edgeSrc[idx + 1] - edgeSrc[prev + 1])
            + Math.abs(edgeSrc[idx + 2] - edgeSrc[prev + 2])
          ) * 0.33333334;
          rowDist[x] = (1 + ratio * diff) * invSigmaH;
        }
        for (let x = 1; x < width; x += 1) {
          const v = fastNegExp(rowDist[x]);
          const idx = rowBase + x * 3;
          const prev = idx - 3;
          buf[idx] += v * (buf[prev] - buf[idx]);
          buf[idx + 1] += v * (buf[prev + 1] - buf[idx + 1]);
          buf[idx + 2] += v * (buf[prev + 2] - buf[idx + 2]);
        }
        for (let x = width - 2; x >= 0; x -= 1) {
          const v = fastNegExp(rowDist[x + 1]);
          const idx = rowBase + x * 3;
          const next = idx + 3;
          buf[idx] += v * (buf[next] - buf[idx]);
          buf[idx + 1] += v * (buf[next + 1] - buf[idx + 1]);
          buf[idx + 2] += v * (buf[next + 2] - buf[idx + 2]);
        }
      }

      // Vertical pass (kept row-major for sequential cache access).
      const rowStride = width * 3;
      for (let y = 1; y < height; y += 1) {
        if ((y & 31) === 0 && !(await slicer.maybeYield())) return false;
        const distRow = y * width;
        const curRow = y * rowStride;
        const aboveRow = curRow - rowStride;
        for (let x = 0; x < width; x += 1) {
          const c = curRow + x * 3;
          const a = aboveRow + x * 3;
          const diff = (
            Math.abs(edgeSrc[c] - edgeSrc[a])
            + Math.abs(edgeSrc[c + 1] - edgeSrc[a + 1])
            + Math.abs(edgeSrc[c + 2] - edgeSrc[a + 2])
          ) * 0.33333334;
          colDist[distRow + x] = (1 + ratio * diff) * invSigmaH;
        }
      }

      for (let y = 1; y < height; y += 1) {
        if ((y & 31) === 0 && !(await slicer.maybeYield())) return false;
        const distRow = y * width;
        const curRow = y * rowStride;
        const aboveRow = curRow - rowStride;
        for (let x = 0; x < width; x += 1) {
          const v = fastNegExp(colDist[distRow + x]);
          const c = curRow + x * 3;
          const a = aboveRow + x * 3;
          buf[c] += v * (buf[a] - buf[c]);
          buf[c + 1] += v * (buf[a + 1] - buf[c + 1]);
          buf[c + 2] += v * (buf[a + 2] - buf[c + 2]);
        }
      }

      for (let y = height - 2; y >= 0; y -= 1) {
        if ((y & 31) === 0 && !(await slicer.maybeYield())) return false;
        const distRow = (y + 1) * width;
        const curRow = y * rowStride;
        const belowRow = curRow + rowStride;
        for (let x = 0; x < width; x += 1) {
          const v = fastNegExp(colDist[distRow + x]);
          const c = curRow + x * 3;
          const b = belowRow + x * 3;
          buf[c] += v * (buf[b] - buf[c]);
          buf[c + 1] += v * (buf[b + 1] - buf[c + 1]);
          buf[c + 2] += v * (buf[b + 2] - buf[c + 2]);
        }
      }
    }

    return true;
  }

  function boxBlurSeparable(grid, temp, width, height, radius) {
    if (radius <= 0) return;
    const prefix = new Float64Array(Math.max(width, height) + 1);

    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      prefix[0] = 0;
      for (let x = 0; x < width; x += 1) {
        prefix[x + 1] = prefix[x] + grid[row + x];
      }
      for (let x = 0; x < width; x += 1) {
        const left = x - radius > 0 ? x - radius : 0;
        const right = x + radius < width - 1 ? x + radius : width - 1;
        temp[row + x] = (prefix[right + 1] - prefix[left]) / (right - left + 1);
      }
    }

    for (let x = 0; x < width; x += 1) {
      prefix[0] = 0;
      for (let y = 0; y < height; y += 1) {
        prefix[y + 1] = prefix[y] + temp[y * width + x];
      }
      for (let y = 0; y < height; y += 1) {
        const top = y - radius > 0 ? y - radius : 0;
        const bottom = y + radius < height - 1 ? y + radius : height - 1;
        grid[y * width + x] = (prefix[bottom + 1] - prefix[top]) / (bottom - top + 1);
      }
    }
  }

  async function buildImageNoiseField(width, height, distortionNorm, detailNorm, seed, slicer) {
    const longSide = Math.max(width, height);
    const fieldScale = Math.min(1, IMAGE_FIELD_MAX_LONG / longSide);
    const fw = Math.max(2, Math.min(width, Math.round(width * fieldScale)));
    const fh = Math.max(2, Math.min(height, Math.round(height * fieldScale)));
    const cellCount = fw * fh;

    const fieldRng = createRng(hashSeed(seed, 'image-field'));
    const noiseA = createSimplex2D(fieldRng);
    const noiseB = createSimplex2D(fieldRng);

    const ox1 = (fieldRng() - 0.5) * 60;
    const oy1 = (fieldRng() - 0.5) * 60;
    const ox2 = (fieldRng() - 0.5) * 60;
    const oy2 = (fieldRng() - 0.5) * 60;
    const ox3 = (fieldRng() - 0.5) * 60;
    const oy3 = (fieldRng() - 0.5) * 60;
    const ox4 = (fieldRng() - 0.5) * 60;
    const oy4 = (fieldRng() - 0.5) * 60;
    const ox5 = (fieldRng() - 0.5) * 60;
    const oy5 = (fieldRng() - 0.5) * 60;

    const dispX = new Float32Array(cellCount);
    const dispY = new Float32Array(cellCount);
    const psi = new Float32Array(cellCount);
    const noiseFlowX = new Float32Array(cellCount);
    const noiseFlowY = new Float32Array(cellCount);

    const patternFreq = 1.55 + detailNorm * 4.2;
    const warpAmp = 0.25 + distortionNorm * 0.92;
    const dispAmp = longSide * 0.145 * Math.pow(distortionNorm, 1.15);
    const invLong = 1 / longSide;
    const fbmOctaves = 1 + detailNorm;
    const fbmPersist = 0.52;

    for (let gy = 0; gy < fh; gy += 1) {
      if ((gy & 31) === 0 && !(await slicer.maybeYield())) return null;
      const py = (gy / (fh - 1)) * (height - 1);
      const v = (py - height * 0.5) * invLong;
      const rowOffset = gy * fw;
      for (let gx = 0; gx < fw; gx += 1) {
        const px = (gx / (fw - 1)) * (width - 1);
        const u = (px - width * 0.5) * invLong;

        const sx = u * patternFreq;
        const sy = v * patternFreq;
        const qx = noiseA(sx + ox1, sy + oy1);
        const qy = noiseB(sx + ox2, sy + oy2);
        const wx = sx + warpAmp * qx;
        const wy = sy + warpAmp * qy;

        const idx = rowOffset + gx;
        if (dispAmp > 0) {
          dispX[idx] = fbm2D(noiseA, wx + ox3, wy + oy3, fbmOctaves, fbmPersist) * dispAmp;
          dispY[idx] = fbm2D(noiseB, wx + ox4, wy + oy4, fbmOctaves, fbmPersist) * dispAmp;
        }
        psi[idx] = fbm2D(noiseA, wx * 0.85 + ox5, wy * 0.85 + oy5, fbmOctaves, 0.42);
      }
    }

    // Divergence-free curl of warped potential provides seamless background flow direction.
    const stepU = (width * invLong) / (fw - 1);
    const stepV = (height * invLong) / (fh - 1);
    const invTwoU = 1 / (2 * Math.max(1e-5, stepU));
    const invTwoV = 1 / (2 * Math.max(1e-5, stepV));

    for (let gy = 0; gy < fh; gy += 1) {
      const ym = gy > 0 ? gy - 1 : 0;
      const yp = gy < fh - 1 ? gy + 1 : fh - 1;
      const rowOffset = gy * fw;
      for (let gx = 0; gx < fw; gx += 1) {
        const xm = gx > 0 ? gx - 1 : 0;
        const xp = gx < fw - 1 ? gx + 1 : fw - 1;
        const dPsiDx = (psi[rowOffset + xp] - psi[rowOffset + xm]) * invTwoU;
        const dPsiDy = (psi[yp * fw + gx] - psi[ym * fw + gx]) * invTwoV;
        const cx = dPsiDy;
        const cy = -dPsiDx;
        const len = Math.hypot(cx, cy);
        const idx = rowOffset + gx;
        if (len > 1e-5) {
          noiseFlowX[idx] = cx / len;
          noiseFlowY[idx] = cy / len;
        } else {
          noiseFlowX[idx] = 1;
          noiseFlowY[idx] = 0;
        }
      }
    }

    return { fw, fh, dispX, dispY, noiseFlowX, noiseFlowY, hasDisplacement: dispAmp > 0 };
  }

  function sampleRgbFloatMirrored(buf, width, height, x, y, out) {
    const maxX = width - 1;
    const maxY = height - 1;
    const mx = clamp(mirrorCoord(x, maxX), 0, maxX);
    const my = clamp(mirrorCoord(y, maxY), 0, maxY);
    const x0 = Math.floor(mx);
    const y0 = Math.floor(my);
    const x1 = x0 < maxX ? x0 + 1 : maxX;
    const y1 = y0 < maxY ? y0 + 1 : maxY;
    const tx = mx - x0;
    const ty = my - y0;
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;
    const i00 = (y0 * width + x0) * 3;
    const i10 = (y0 * width + x1) * 3;
    const i01 = (y1 * width + x0) * 3;
    const i11 = (y1 * width + x1) * 3;
    out[0] = buf[i00] * w00 + buf[i10] * w10 + buf[i01] * w01 + buf[i11] * w11;
    out[1] = buf[i00 + 1] * w00 + buf[i10 + 1] * w10 + buf[i01 + 1] * w01 + buf[i11 + 1] * w11;
    out[2] = buf[i00 + 2] * w00 + buf[i10 + 2] * w10 + buf[i01 + 2] * w01 + buf[i11 + 2] * w11;
  }

  // Jacobian-guided adaptive supersampling prevents grainy aliasing where displacement compresses.
  async function applyImageDisplacement(srcBuf, dstBuf, width, height, noiseField, slicer) {
    const { fw, fh, dispX, dispY } = noiseField;
    const maxX = width - 1;
    const maxY = height - 1;
    const maxFx = fw - 1;
    const maxFy = fh - 1;
    const scaleX = maxFx / Math.max(1, maxX);
    const scaleY = maxFy / Math.max(1, maxY);
    const cellPxX = Math.max(1, maxX) / Math.max(1, maxFx);
    const cellPxY = Math.max(1, maxY) / Math.max(1, maxFy);

    // Precompute source-map Jacobian and max stretch on the coarse field grid.
    const cellCount = fw * fh;
    const jxxGrid = new Float32Array(cellCount);
    const jyxGrid = new Float32Array(cellCount);
    const jxyGrid = new Float32Array(cellCount);
    const jyyGrid = new Float32Array(cellCount);
    const stretchGrid = new Float32Array(cellCount);

    for (let gy = 0; gy < fh; gy += 1) {
      const ym = gy > 0 ? gy - 1 : 0;
      const yp = gy < maxFy ? gy + 1 : maxFy;
      const spanY = Math.max(1e-4, (yp - ym) * cellPxY);
      const r0 = gy * fw;
      const rM = ym * fw;
      const rP = yp * fw;
      for (let gx = 0; gx < fw; gx += 1) {
        const xm = gx > 0 ? gx - 1 : 0;
        const xp = gx < maxFx ? gx + 1 : maxFx;
        const spanX = Math.max(1e-4, (xp - xm) * cellPxX);
        const idx = r0 + gx;
        const jxx = 1 + (dispX[r0 + xp] - dispX[r0 + xm]) / spanX;
        const jyx = (dispY[r0 + xp] - dispY[r0 + xm]) / spanX;
        const jxy = (dispX[rP + gx] - dispX[rM + gx]) / spanY;
        const jyy = 1 + (dispY[rP + gx] - dispY[rM + gx]) / spanY;
        jxxGrid[idx] = jxx;
        jyxGrid[idx] = jyx;
        jxyGrid[idx] = jxy;
        jyyGrid[idx] = jyy;
        stretchGrid[idx] = Math.max(jxx * jxx + jyx * jyx, jxy * jxy + jyy * jyy);
      }
    }

    const sample = [0, 0, 0];

    for (let y = 0; y < height; y += 1) {
      if ((y & 15) === 0 && !(await slicer.maybeYield())) return false;
      const fy = y * scaleY;
      const fy0 = Math.floor(fy);
      const fy1 = fy0 < maxFy ? fy0 + 1 : maxFy;
      const fty = fy - fy0;
      const oneMinusFty = 1 - fty;
      const fRow0 = fy0 * fw;
      const fRow1 = fy1 * fw;
      const dstRow = y * width * 3;

      for (let x = 0; x < width; x += 1) {
        const fx = x * scaleX;
        const fx0 = Math.floor(fx);
        const fx1 = fx0 < maxFx ? fx0 + 1 : maxFx;
        const ftx = fx - fx0;
        const fw00 = (1 - ftx) * oneMinusFty;
        const fw10 = ftx * oneMinusFty;
        const fw01 = (1 - ftx) * fty;
        const fw11 = ftx * fty;
        const fi00 = fRow0 + fx0;
        const fi10 = fRow0 + fx1;
        const fi01 = fRow1 + fx0;
        const fi11 = fRow1 + fx1;

        const sx = x + dispX[fi00] * fw00 + dispX[fi10] * fw10 + dispX[fi01] * fw01 + dispX[fi11] * fw11;
        const sy = y + dispY[fi00] * fw00 + dispY[fi10] * fw10 + dispY[fi01] * fw01 + dispY[fi11] * fw11;
        const maxStretch = Math.max(stretchGrid[fi00], stretchGrid[fi10], stretchGrid[fi01], stretchGrid[fi11]);
        const out = dstRow + x * 3;

        if (maxStretch <= 1.15) {
          sampleRgbFloatMirrored(srcBuf, width, height, sx, sy, sample);
          dstBuf[out] = sample[0];
          dstBuf[out + 1] = sample[1];
          dstBuf[out + 2] = sample[2];
        } else {
          const jxx = jxxGrid[fi00] * fw00 + jxxGrid[fi10] * fw10 + jxxGrid[fi01] * fw01 + jxxGrid[fi11] * fw11;
          const jyx = jyxGrid[fi00] * fw00 + jyxGrid[fi10] * fw10 + jyxGrid[fi01] * fw01 + jyxGrid[fi11] * fw11;
          const jxy = jxyGrid[fi00] * fw00 + jxyGrid[fi10] * fw10 + jxyGrid[fi01] * fw01 + jxyGrid[fi11] * fw11;
          const jyy = jyyGrid[fi00] * fw00 + jyyGrid[fi10] * fw10 + jyyGrid[fi01] * fw01 + jyyGrid[fi11] * fw11;

          let r = 0;
          let g = 0;
          let b = 0;

          if (maxStretch <= 3.6) {
            for (let syi = -1; syi <= 1; syi += 2) {
              const dy = syi * 0.25;
              for (let sxi = -1; sxi <= 1; sxi += 2) {
                const dx = sxi * 0.25;
                sampleRgbFloatMirrored(srcBuf, width, height, sx + dx * jxx + dy * jxy, sy + dx * jyx + dy * jyy, sample);
                r += sample[0];
                g += sample[1];
                b += sample[2];
              }
            }
            dstBuf[out] = r * 0.25;
            dstBuf[out + 1] = g * 0.25;
            dstBuf[out + 2] = b * 0.25;
          } else {
            for (let syi = -1; syi <= 1; syi += 1) {
              const dy = syi * 0.33333334;
              for (let sxi = -1; sxi <= 1; sxi += 1) {
                const dx = sxi * 0.33333334;
                sampleRgbFloatMirrored(srcBuf, width, height, sx + dx * jxx + dy * jxy, sy + dx * jyx + dy * jyy, sample);
                r += sample[0];
                g += sample[1];
                b += sample[2];
              }
            }
            dstBuf[out] = r * 0.11111111;
            dstBuf[out + 1] = g * 0.11111111;
            dstBuf[out + 2] = b * 0.11111111;
          }
        }
      }
    }

    return true;
  }

  async function buildHybridFlowGrid(rgbBuf, width, height, noiseField, distortionNorm, flowNorm, detailNorm, resScale, slicer) {
    const { fw, fh, noiseFlowX, noiseFlowY } = noiseField;
    const cellCount = fw * fh;
    const luma = new Float32Array(cellCount);
    const maxX = width - 1;
    const maxY = height - 1;

    if (resScale > 1) {
      // Box-average each field cell footprint at high resolution so thin edges do not alias.
      const stepX = width / fw;
      const stepY = height / fh;
      for (let gy = 0; gy < fh; gy += 1) {
        if ((gy & 15) === 0 && !(await slicer.maybeYield())) return null;
        const y0 = Math.floor(gy * stepY);
        const y1 = Math.min(height, Math.max(y0 + 1, Math.floor((gy + 1) * stepY)));
        const dstRow = gy * fw;
        for (let gx = 0; gx < fw; gx += 1) {
          const x0 = Math.floor(gx * stepX);
          const x1 = Math.min(width, Math.max(x0 + 1, Math.floor((gx + 1) * stepX)));
          let sum = 0;
          let count = 0;
          for (let py = y0; py < y1; py += 1) {
            const rowBase = py * width;
            for (let px = x0; px < x1; px += 1) {
              const idx = (rowBase + px) * 3;
              sum += 0.2126 * rgbBuf[idx] + 0.7152 * rgbBuf[idx + 1] + 0.0722 * rgbBuf[idx + 2];
              count += 1;
            }
          }
          luma[dstRow + gx] = sum / (count * 255);
        }
      }
    } else {
      for (let gy = 0; gy < fh; gy += 1) {
        const sy = Math.round((gy / (fh - 1)) * maxY);
        const srcRow = sy * width;
        const dstRow = gy * fw;
        for (let gx = 0; gx < fw; gx += 1) {
          const sx = Math.round((gx / (fw - 1)) * maxX);
          const idx = (srcRow + sx) * 3;
          luma[dstRow + gx] = (0.2126 * rgbBuf[idx] + 0.7152 * rgbBuf[idx + 1] + 0.0722 * rgbBuf[idx + 2]) / 255;
        }
      }
    }

    if (!(await slicer.maybeYield())) return null;

    // Structure tensor (Jxx, Jyy, Jxy) captures dominant local edge orientation cleanly.
    const jxx = new Float32Array(cellCount);
    const jyy = new Float32Array(cellCount);
    const jxy = new Float32Array(cellCount);
    for (let gy = 0; gy < fh; gy += 1) {
      const ym = gy > 0 ? gy - 1 : 0;
      const yp = gy < fh - 1 ? gy + 1 : fh - 1;
      const rM = ym * fw;
      const r0 = gy * fw;
      const rP = yp * fw;
      for (let gx = 0; gx < fw; gx += 1) {
        const xm = gx > 0 ? gx - 1 : 0;
        const xp = gx < fw - 1 ? gx + 1 : fw - 1;
        const gxVal = (luma[rM + xp] + 2 * luma[r0 + xp] + luma[rP + xp])
          - (luma[rM + xm] + 2 * luma[r0 + xm] + luma[rP + xm]);
        const gyVal = (luma[rP + xm] + 2 * luma[rP + gx] + luma[rP + xp])
          - (luma[rM + xm] + 2 * luma[rM + gx] + luma[rM + xp]);
        const idx = r0 + gx;
        jxx[idx] = gxVal * gxVal;
        jyy[idx] = gyVal * gyVal;
        jxy[idx] = gxVal * gyVal;
      }
    }

    const fieldLong = Math.max(fw, fh);
    const blurRadius = clamp(Math.round(fieldLong * (0.024 - 0.015 * detailNorm)), 1, 12);
    const temp = new Float32Array(cellCount);
    boxBlurSeparable(jxx, temp, fw, fh, blurRadius);
    boxBlurSeparable(jyy, temp, fw, fh, blurRadius);
    boxBlurSeparable(jxy, temp, fw, fh, blurRadius);
    boxBlurSeparable(jxx, temp, fw, fh, Math.max(1, blurRadius >> 1));
    boxBlurSeparable(jyy, temp, fw, fh, Math.max(1, blurRadius >> 1));
    boxBlurSeparable(jxy, temp, fw, fh, Math.max(1, blurRadius >> 1));

    if (!(await slicer.maybeYield())) return null;

    const flow = new Float32Array(cellCount * 2);
    const edgeStrength = new Float32Array(cellCount);
    // Let strong flow pull color momentum across contours instead of staying locked inside iso-color rings.
    const maxEdgeInfluence = (0.42 + 0.48 * detailNorm) * (1 - 0.34 * distortionNorm) * (1 - 0.40 * flowNorm);
    const energyThreshold = 0.045;

    for (let i = 0; i < cellCount; i += 1) {
      const a = jxx[i];
      const b = jyy[i];
      const c = jxy[i];
      const energy = Math.sqrt(a + b);
      const edgeWeight = energy / (energy + energyThreshold);
      edgeStrength[i] = edgeWeight;

      // Minor eigenvector runs parallel to image edges; align its sign with the smooth curl field.
      const theta = 0.5 * Math.atan2(2 * c, a - b) + Math.PI * 0.5;
      let etx = Math.cos(theta);
      let ety = Math.sin(theta);
      const nvx = noiseFlowX[i];
      const nvy = noiseFlowY[i];
      if (etx * nvx + ety * nvy < 0) {
        etx = -etx;
        ety = -ety;
      }

      const mixWeight = edgeWeight * maxEdgeInfluence;
      const vx = nvx * (1 - mixWeight) + etx * mixWeight;
      const vy = nvy * (1 - mixWeight) + ety * mixWeight;
      const len = Math.hypot(vx, vy) || 1;
      const out = i * 2;
      flow[out] = vx / len;
      flow[out + 1] = vy / len;
    }

    return { fw, fh, flow, edgeStrength };
  }

  async function applyLicPass(srcBuf, dstBuf, width, height, hybridField, halfSteps, stepPx, kernelExp, slicer) {
    const { fw, fh, flow } = hybridField;
    const maxX = width - 1;
    const maxY = height - 1;
    const maxFx = fw - 1;
    const maxFy = fh - 1;
    const scaleX = maxFx / Math.max(1, maxX);
    const scaleY = maxFy / Math.max(1, maxY);
    const yieldMask = width > 1600 ? 3 : 7;

    // Raised-cosine kernel widens smoothly at higher flow so distant colors pull visibly along streams.
    const kernel = new Float32Array(halfSteps + 1);
    for (let k = 0; k <= halfSteps; k += 1) {
      kernel[k] = Math.pow(0.5 + 0.5 * Math.cos((Math.PI * k) / (halfSteps + 1)), kernelExp);
    }

    for (let y = 0; y < height; y += 1) {
      if ((y & yieldMask) === 0 && !(await slicer.maybeYield())) return false;
      const rowOffset = y * width * 3;
      const cfy = clamp(y * scaleY, 0, maxFy);
      const cfy0 = cfy | 0;
      const cfy1 = cfy0 < maxFy ? cfy0 + 1 : maxFy;
      const cfty = cfy - cfy0;
      const oneMinusCfty = 1 - cfty;
      const cfRow0 = cfy0 * fw;
      const cfRow1 = cfy1 * fw;

      for (let x = 0; x < width; x += 1) {
        const centerIdx = rowOffset + x * 3;
        let accR = srcBuf[centerIdx];
        let accG = srcBuf[centerIdx + 1];
        let accB = srcBuf[centerIdx + 2];
        let weightSum = 1;

        const cfx = clamp(x * scaleX, 0, maxFx);
        const cfx0 = cfx | 0;
        const cfx1 = cfx0 < maxFx ? cfx0 + 1 : maxFx;
        const cftx = cfx - cfx0;
        const cfw00 = (1 - cftx) * oneMinusCfty;
        const cfw10 = cftx * oneMinusCfty;
        const cfw01 = (1 - cftx) * cfty;
        const cfw11 = cftx * cfty;
        const cfi00 = (cfRow0 + cfx0) * 2;
        const cfi10 = (cfRow0 + cfx1) * 2;
        const cfi01 = (cfRow1 + cfx0) * 2;
        const cfi11 = (cfRow1 + cfx1) * 2;

        let vx0 = flow[cfi00] * cfw00 + flow[cfi10] * cfw10 + flow[cfi01] * cfw01 + flow[cfi11] * cfw11;
        let vy0 = flow[cfi00 + 1] * cfw00 + flow[cfi10 + 1] * cfw10 + flow[cfi01 + 1] * cfw01 + flow[cfi11 + 1] * cfw11;
        const vLen0 = Math.sqrt(vx0 * vx0 + vy0 * vy0);
        if (vLen0 > 1e-4) {
          vx0 /= vLen0;
          vy0 /= vLen0;
        } else {
          vx0 = 1;
          vy0 = 0;
        }

        for (let dir = -1; dir <= 1; dir += 2) {
          let cx = x;
          let cy = y;
          let mx = x;
          let my = y;
          let pvx = 0;
          let pvy = 0;

          for (let step = 1; step <= halfSteps; step += 1) {
            let vx;
            let vy;
            if (step === 1) {
              vx = vx0 * dir;
              vy = vy0 * dir;
            } else {
              const mfx = clamp(mx * scaleX, 0, maxFx);
              const mfy = clamp(my * scaleY, 0, maxFy);
              const fx0 = mfx | 0;
              const fy0 = mfy | 0;
              const fx1 = fx0 < maxFx ? fx0 + 1 : maxFx;
              const fy1 = fy0 < maxFy ? fy0 + 1 : maxFy;
              const ftx = mfx - fx0;
              const fty = mfy - fy0;
              const fw00 = (1 - ftx) * (1 - fty);
              const fw10 = ftx * (1 - fty);
              const fw01 = (1 - ftx) * fty;
              const fw11 = ftx * fty;
              const fi00 = (fy0 * fw + fx0) * 2;
              const fi10 = (fy0 * fw + fx1) * 2;
              const fi01 = (fy1 * fw + fx0) * 2;
              const fi11 = (fy1 * fw + fx1) * 2;

              vx = flow[fi00] * fw00 + flow[fi10] * fw10 + flow[fi01] * fw01 + flow[fi11] * fw11;
              vy = flow[fi00 + 1] * fw00 + flow[fi10 + 1] * fw10 + flow[fi01 + 1] * fw01 + flow[fi11 + 1] * fw11;
              const vLen = Math.sqrt(vx * vx + vy * vy);
              if (vLen > 1e-4) {
                vx /= vLen;
                vy /= vLen;
              } else {
                vx = pvx;
                vy = pvy;
              }

              if (vx * pvx + vy * pvy < 0) {
                vx = -vx;
                vy = -vy;
              }
            }
            pvx = vx;
            pvy = vy;

            cx += vx * stepPx;
            cy += vy * stepPx;

            mx = cx >= 0 && cx <= maxX ? cx : clamp(mirrorCoord(cx, maxX), 0, maxX);
            my = cy >= 0 && cy <= maxY ? cy : clamp(mirrorCoord(cy, maxY), 0, maxY);
            const sx0 = mx | 0;
            const sy0 = my | 0;
            const sx1 = sx0 < maxX ? sx0 + 1 : maxX;
            const sy1 = sy0 < maxY ? sy0 + 1 : maxY;
            const tx = mx - sx0;
            const ty = my - sy0;
            const w00 = (1 - tx) * (1 - ty);
            const w10 = tx * (1 - ty);
            const w01 = (1 - tx) * ty;
            const w11 = tx * ty;
            const row0 = sy0 * width;
            const row1 = sy1 * width;
            const i00 = (row0 + sx0) * 3;
            const i10 = (row0 + sx1) * 3;
            const i01 = (row1 + sx0) * 3;
            const i11 = (row1 + sx1) * 3;

            const kWeight = kernel[step];
            accR += (srcBuf[i00] * w00 + srcBuf[i10] * w10 + srcBuf[i01] * w01 + srcBuf[i11] * w11) * kWeight;
            accG += (srcBuf[i00 + 1] * w00 + srcBuf[i10 + 1] * w10 + srcBuf[i01 + 1] * w01 + srcBuf[i11 + 1] * w11) * kWeight;
            accB += (srcBuf[i00 + 2] * w00 + srcBuf[i10 + 2] * w10 + srcBuf[i01 + 2] * w01 + srcBuf[i11 + 2] * w11) * kWeight;
            weightSum += kWeight;
          }
        }

        const invWeight = 1 / weightSum;
        dstBuf[centerIdx] = accR * invWeight;
        dstBuf[centerIdx + 1] = accG * invWeight;
        dstBuf[centerIdx + 2] = accB * invWeight;
      }
    }

    return true;
  }

  async function drawPainterlyStrokes(ctx, rgbBuf, width, height, hybridField, distortionNorm, flowNorm, smoothnessNorm, detailNorm, seed, resScale, slicer) {
    const crispness = 1 - smoothnessNorm;
    if (crispness < 0.03 || Math.min(width, height) < 6) return true;

    const strokeRng = createRng(hashSeed(seed, 'image-strokes'));
    const offsetU = strokeRng();
    const offsetV = strokeRng();

    const longSide = Math.max(width, height);
    const shortSide = Math.min(width, height);
    const effW = width / resScale;
    const effH = height / resScale;
    const areaScale = Math.sqrt((effW * effH) / (1400 * 933));
    const baseCount = Math.round((460 + 1640 * Math.pow(detailNorm, 1.15)) * clamp(areaScale, 0.14, 1.15));
    const strokeCount = Math.max(18, baseCount);

    const { fw, fh, flow, edgeStrength } = hybridField;
    const maxX = width - 1;
    const maxY = height - 1;
    const maxFx = fw - 1;
    const maxFy = fh - 1;
    const scaleX = maxFx / Math.max(1, maxX);
    const scaleY = maxFy / Math.max(1, maxY);

    const maxHalfWidthCap = Math.max(1.2 * resScale, shortSide * 0.28);
    const baseHalfWidth = Math.min(maxHalfWidthCap, longSide * lerp(0.0135, 0.0042, detailNorm));
    const minHalfWidth = 1.1 * resScale;
    const minStepPx = 1.4 * resScale;
    const minBristleHalfWidth = 2.4 * resScale;
    const edgeStopThreshold = lerp(96, 36, detailNorm) * (1 + 0.35 * distortionNorm) * (1 + 1.5 * Math.pow(flowNorm, 1.3));
    const baseAlpha = 0.22 + 0.66 * Math.pow(crispness, 0.85);

    const maxPoints = 32;
    const spineX = new Float32Array(maxPoints);
    const spineY = new Float32Array(maxPoints);
    const buffers = {
      leftX: new Float32Array(maxPoints),
      leftY: new Float32Array(maxPoints),
      rightX: new Float32Array(maxPoints),
      rightY: new Float32Array(maxPoints)
    };

    function sampleFlowAt(px, py, out) {
      const mfx = clamp(mirrorCoord(px, maxX) * scaleX, 0, maxFx);
      const mfy = clamp(mirrorCoord(py, maxY) * scaleY, 0, maxFy);
      const fx0 = Math.floor(mfx);
      const fy0 = Math.floor(mfy);
      const fx1 = fx0 < maxFx ? fx0 + 1 : maxFx;
      const fy1 = fy0 < maxFy ? fy0 + 1 : maxFy;
      const ftx = mfx - fx0;
      const fty = mfy - fy0;
      const w00 = (1 - ftx) * (1 - fty);
      const w10 = ftx * (1 - fty);
      const w01 = (1 - ftx) * fty;
      const w11 = ftx * fty;
      const i00 = (fy0 * fw + fx0) * 2;
      const i10 = (fy0 * fw + fx1) * 2;
      const i01 = (fy1 * fw + fx0) * 2;
      const i11 = (fy1 * fw + fx1) * 2;
      const vx = flow[i00] * w00 + flow[i10] * w10 + flow[i01] * w01 + flow[i11] * w11;
      const vy = flow[i00 + 1] * w00 + flow[i10 + 1] * w10 + flow[i01 + 1] * w01 + flow[i11 + 1] * w11;
      const len = Math.hypot(vx, vy) || 1;
      out[0] = vx / len;
      out[1] = vy / len;
    }

    const vel = [0, 0];
    const backX = new Float32Array(16);
    const backY = new Float32Array(16);

    for (let i = 0; i < strokeCount; i += 1) {
      if ((i & 31) === 0 && !(await slicer.maybeYield())) return false;

      // R2 sequence plus fixed jitter keeps existing strokes stable as detail changes strokeCount.
      const jitterX = (strokeRng() - 0.5) * 0.03;
      const jitterY = (strokeRng() - 0.5) * 0.03;
      const widthRoll = strokeRng();
      const lengthRoll = strokeRng();
      const toneRoll = (strokeRng() - 0.5) * 2;
      const alphaRoll = strokeRng();
      const phaseRoll = strokeRng() * Math.PI * 2;

      const rx = (offsetU + (i + 1) * R2_A1 + jitterX + 1) % 1;
      const ry = (offsetV + (i + 1) * R2_A2 + jitterY + 1) % 1;
      const startX = rx * maxX;
      const startY = ry * maxY;

      const pxIdx = (Math.round(startY) * width + Math.round(startX)) * 3;
      const baseR = rgbBuf[pxIdx];
      const baseG = rgbBuf[pxIdx + 1];
      const baseB = rgbBuf[pxIdx + 2];

      const eFx = clamp(Math.round(startX * scaleX), 0, maxFx);
      const eFy = clamp(Math.round(startY * scaleY), 0, maxFy);
      const localEdge = edgeStrength[eFy * fw + eFx];

      // Tighten stroke width along strong edges so focal features stay crisp and recognizable.
      const passScale = i < strokeCount * 0.45 ? 1.2 : 0.76;
      const edgeScale = 1 - localEdge * 0.40 * (0.4 + 0.6 * detailNorm);
      const halfWidth = Math.max(minHalfWidth, baseHalfWidth * passScale * edgeScale * (0.68 + 0.58 * widthRoll));

      // Compact brush marks at flow = 0 (~2.1:1), medium at 50 (~5.5:1), long sweeping streaks at 100 (~11.5:1).
      const targetHalfLen = halfWidth * lerp(2.1, 11.5, Math.pow(flowNorm, 1.12)) * (0.78 + 0.44 * lengthRoll);
      const halfSteps = clamp(Math.round(lerp(4, 14, flowNorm)), 4, 14);
      const stepPx = Math.max(minStepPx, targetHalfLen / halfSteps);

      let cx = startX;
      let cy = startY;
      let pvx = 0;
      let pvy = 0;
      backX[0] = cx;
      backY[0] = cy;
      let backCount = 0;

      for (let s = 1; s <= halfSteps; s += 1) {
        sampleFlowAt(cx, cy, vel);
        let vx = -vel[0];
        let vy = -vel[1];
        if (s > 1 && vx * pvx + vy * pvy < 0) {
          vx = -vx;
          vy = -vy;
        }
        pvx = vx;
        pvy = vy;
        cx += vx * stepPx;
        cy += vy * stepPx;

        const sx = Math.round(clamp(mirrorCoord(cx, maxX), 0, maxX));
        const sy = Math.round(clamp(mirrorCoord(cy, maxY), 0, maxY));
        const sIdx = (sy * width + sx) * 3;
        const diff = (
          Math.abs(rgbBuf[sIdx] - baseR)
          + Math.abs(rgbBuf[sIdx + 1] - baseG)
          + Math.abs(rgbBuf[sIdx + 2] - baseB)
        ) * 0.33333334;
        if (s > 2 && diff > edgeStopThreshold) break;
        backX[s] = cx;
        backY[s] = cy;
        backCount = s;
      }

      let count = 0;
      for (let s = backCount; s >= 0; s -= 1) {
        spineX[count] = backX[s];
        spineY[count] = backY[s];
        count += 1;
      }

      cx = startX;
      cy = startY;
      pvx = 0;
      pvy = 0;
      for (let s = 1; s <= halfSteps; s += 1) {
        sampleFlowAt(cx, cy, vel);
        let vx = vel[0];
        let vy = vel[1];
        if (s > 1 && vx * pvx + vy * pvy < 0) {
          vx = -vx;
          vy = -vy;
        }
        pvx = vx;
        pvy = vy;
        cx += vx * stepPx;
        cy += vy * stepPx;

        const sx = Math.round(clamp(mirrorCoord(cx, maxX), 0, maxX));
        const sy = Math.round(clamp(mirrorCoord(cy, maxY), 0, maxY));
        const sIdx = (sy * width + sx) * 3;
        const diff = (
          Math.abs(rgbBuf[sIdx] - baseR)
          + Math.abs(rgbBuf[sIdx + 1] - baseG)
          + Math.abs(rgbBuf[sIdx + 2] - baseB)
        ) * 0.33333334;
        if (s > 2 && diff > edgeStopThreshold) break;
        spineX[count] = cx;
        spineY[count] = cy;
        count += 1;
      }

      if (count < 4) continue;

      const toneDelta = toneRoll * 12 * crispness;
      const strokeR = clamp(Math.round(baseR + toneDelta), 0, 255);
      const strokeG = clamp(Math.round(baseG + toneDelta), 0, 255);
      const strokeB = clamp(Math.round(baseB + toneDelta), 0, 255);
      const alpha = clamp(baseAlpha * (0.76 + 0.30 * alphaRoll), 0, 0.94);
      const taperExp = lerp(0.78, 1.08, flowNorm);

      ctx.fillStyle = `rgba(${strokeR},${strokeG},${strokeB},${alpha.toFixed(3)})`;
      buildAndFillRibbonPath(ctx, spineX, spineY, count, halfWidth, taperExp, 0.08, phaseRoll, 0, 0, 0, buffers);

      // Subtle dry-brush bristle streak along the stroke axis adds painterly texture without glossy droplet glare.
      if (crispness > 0.3 && halfWidth >= minBristleHalfWidth) {
        const bristleDelta = (toneRoll >= 0 ? 11 : -11) * crispness;
        const bR = clamp(Math.round(strokeR + bristleDelta), 0, 255);
        const bG = clamp(Math.round(strokeG + bristleDelta), 0, 255);
        const bB = clamp(Math.round(strokeB + bristleDelta), 0, 255);
        ctx.fillStyle = `rgba(${bR},${bG},${bB},${(alpha * 0.34 * crispness).toFixed(3)})`;
        buildAndFillRibbonPath(ctx, spineX, spineY, count, halfWidth * 0.26, taperExp + 0.14, 0.06, phaseRoll, 0.18, 0, 0, buffers);
      }
    }

    return true;
  }

  async function renderImage(options = {}) {
    const {
      canvas,
      image,
      distortion = 50,
      flow = 50,
      smoothness = 50,
      detail = 50,
      seed = 42,
      signal,
      width: optWidth,
      height: optHeight
    } = options;

    validateTargetCanvas(canvas);

    const hasCustomSize = optWidth !== undefined || optHeight !== undefined;
    if (hasCustomSize) {
      if (!Number.isInteger(optWidth) || !Number.isInteger(optHeight) || optWidth <= 0 || optHeight <= 0) {
        throw new RangeError('AbstractEngine.renderImage requires positive integer width and height.');
      }
    }

    if (signal && signal.aborted) return false;

    const naturalWidth = image ? (image.naturalWidth || image.width || 0) : 0;
    const naturalHeight = image ? (image.naturalHeight || image.height || 0) : 0;
    if (!image || naturalWidth <= 0 || naturalHeight <= 0) {
      throw new TypeError('AbstractEngine.renderImage requires a loaded image with positive dimensions.');
    }

    const distortionNorm = clampSlider(distortion, 50) / 100;
    const flowNorm = clampSlider(flow, 50) / 100;
    const smoothnessNorm = clampSlider(smoothness, 50) / 100;
    const detailNorm = clampSlider(detail, 50) / 100;
    const cleanSeed = normalizeSeed(seed, 42);

    const { width, height } = hasCustomSize
      ? { width: optWidth, height: optHeight }
      : computeImageOutputSize(naturalWidth, naturalHeight);
    const longSide = Math.max(width, height);
    const resScale = hasCustomSize && longSide > IMAGE_MAX_LONG_SIDE
      ? longSide / IMAGE_MAX_LONG_SIDE
      : 1;
    const slicer = createTimeSlicer(signal);
    const offscreen = document.createElement('canvas');

    try {
      let activeBuf = await prepareOpaqueImageBuffer(
        image, width, height, naturalWidth, naturalHeight, hasCustomSize, slicer
      );
      if (!activeBuf) return false;
      if (!(await slicer.maybeYield())) return false;

      let spareBuf = new Float32Array(width * height * 3);

      // At low detail, build a lightly blurred edge guide so fine texture merges into large simplified masses.
      const maxGuideRadius = Math.round(8 * resScale);
      const guideRadius = detailNorm < 0.85
        ? clamp(Math.round(longSide * 0.005 * Math.pow(1 - detailNorm, 1.4)), 0, maxGuideRadius)
        : 0;
      let guideBuf = null;
      if (guideRadius >= 1 && Math.min(width, height) >= 4) {
        const okGuide = await boxBlurRgbGuide(activeBuf, spareBuf, width, height, guideRadius, slicer);
        if (!okGuide) return false;
        guideBuf = spareBuf;
      }

      const sigmaS = Math.max(1.5 * resScale, longSide * lerp(0.056, 0.0045, detailNorm) * (0.84 + 0.46 * smoothnessNorm));
      const sigmaR = lerp(142, 22, Math.pow(detailNorm, 0.72)) * (0.82 + 0.44 * smoothnessNorm);
      const okFilter = await applyDomainTransformFilter(activeBuf, guideBuf, width, height, sigmaS, sigmaR, 3, slicer);
      guideBuf = null;
      if (!okFilter) return false;

      let noiseField = await buildImageNoiseField(width, height, distortionNorm, detailNorm, cleanSeed, slicer);
      if (!noiseField) return false;

      if (noiseField.hasDisplacement) {
        const okDisp = await applyImageDisplacement(activeBuf, spareBuf, width, height, noiseField, slicer);
        if (!okDisp) return false;
        const swap = activeBuf;
        activeBuf = spareBuf;
        spareBuf = swap;
      }

      let hybridField = await buildHybridFlowGrid(
        activeBuf, width, height, noiseField, distortionNorm, flowNorm, detailNorm, resScale, slicer
      );
      noiseField = null;
      if (!hybridField) return false;

      // Cascaded 1-to-2-pass LIC ramps smoothly from none (0) through medium (50) to long sweeping streaks (100).
      if (flowNorm > 0.005) {
        const scaleFactor = Math.max(0.45, Math.max(24, longSide) / 1400);
        const pass1Radius = lerp(0.8, 13.5, Math.min(1, flowNorm / 0.42)) * scaleFactor;
        // The detail to be smeared grows with the output, so a few extra steps are enough to avoid ghosting.
        const licStepScale = 1 + (resScale - 1) * 0.25;
        const pass1HalfSteps = clamp(
          Math.ceil((pass1Radius * licStepScale) / (2.25 * resScale)),
          2,
          Math.round(6 * licStepScale)
        );
        const pass1StepPx = pass1Radius / pass1HalfSteps;
        const okLic1 = await applyLicPass(activeBuf, spareBuf, width, height, hybridField, pass1HalfSteps, pass1StepPx, 1.0, slicer);
        if (!okLic1) return false;
        let swap = activeBuf;
        activeBuf = spareBuf;
        spareBuf = swap;

        if (flowNorm > 0.22) {
          const upperFlow = (flowNorm - 0.22) / 0.78;
          const pass2Radius = lerp(10.0, 96.0, Math.pow(upperFlow, 1.35)) * scaleFactor;
          const pass2HalfSteps = Math.round(clamp(Math.round(lerp(3, 7, upperFlow)), 3, 7) * licStepScale);
          const pass2StepPx = pass2Radius / pass2HalfSteps;
          const pass2KernelExp = lerp(0.95, 0.50, upperFlow);
          const okLic2 = await applyLicPass(activeBuf, spareBuf, width, height, hybridField, pass2HalfSteps, pass2StepPx, pass2KernelExp, slicer);
          if (!okLic2) return false;
          const pass2Blend = smoothstep(0.22, 0.38, flowNorm);
          if (pass2Blend < 0.999) {
            const totalFloats = width * height * 3;
            const invBlend = 1 - pass2Blend;
            for (let i = 0; i < totalFloats; i += 1) {
              if ((i & 262143) === 0 && !(await slicer.maybeYield())) return false;
              spareBuf[i] = activeBuf[i] * invBlend + spareBuf[i] * pass2Blend;
            }
          }
          swap = activeBuf;
          activeBuf = spareBuf;
          spareBuf = swap;
        }
      }

      // Release the second full-resolution float buffer before polish and canvas output.
      spareBuf = null;

      // Smoothly ramp an extra silky polish pass above smoothness 55 with zero step discontinuity.
      if (smoothnessNorm > 0.55) {
        const polishAmount = (smoothnessNorm - 0.55) / 0.45;
        const polishSigmaS = lerp(0.15 * resScale, Math.max(2.0 * resScale, longSide * 0.012), polishAmount);
        const okPolish = await applyDomainTransformFilter(
          activeBuf,
          null,
          width,
          height,
          polishSigmaS,
          26 + 30 * polishAmount,
          1,
          slicer
        );
        if (!okPolish) return false;
      }

      offscreen.width = width;
      offscreen.height = height;
      const ctx = offscreen.getContext('2d');
      if (!ctx) throw new Error('Unable to acquire 2D rendering context for offscreen canvas.');

      let imageData = ctx.createImageData(width, height);
      const outPixels = imageData.data;
      for (let y = 0; y < height; y += 1) {
        if ((y & 63) === 0 && !(await slicer.maybeYield())) return false;
        const rowPx = y * width;
        for (let x = 0; x < width; x += 1) {
          const i = rowPx + x;
          const src = i * 3;
          const dst = i * 4;
          outPixels[dst] = clamp(Math.round(activeBuf[src]), 0, 255);
          outPixels[dst + 1] = clamp(Math.round(activeBuf[src + 1]), 0, 255);
          outPixels[dst + 2] = clamp(Math.round(activeBuf[src + 2]), 0, 255);
          outPixels[dst + 3] = 255;
        }
      }
      ctx.putImageData(imageData, 0, 0);
      imageData = null;

      const okStrokes = await drawPainterlyStrokes(
        ctx, activeBuf, width, height, hybridField,
        distortionNorm, flowNorm, smoothnessNorm, detailNorm, cleanSeed, resScale, slicer
      );
      activeBuf = null;
      hybridField = null;
      if (!okStrokes) return false;

      if (slicer.isAborted()) return false;
      commitCanvas(canvas, offscreen, width, height);
      return true;
    } finally {
      offscreen.width = 0;
      offscreen.height = 0;
      slicer.dispose();
    }
  }

  const styleRegistry = new Map([
    ['fluid', { id: 'fluid', label: 'Fluid', background: false, draw: null }]
  ]);

  function registerStyle(id, definition) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) {
      throw new TypeError('AbstractEngine.registerStyle requires a non-empty string id.');
    }
    if (cleanId === 'fluid') {
      throw new Error("AbstractEngine.registerStyle cannot overwrite built-in style 'fluid'.");
    }
    if (!definition || typeof definition !== 'object') {
      throw new TypeError('AbstractEngine.registerStyle requires a style definition object.');
    }
    const cleanLabel = typeof definition.label === 'string' ? definition.label.trim() : '';
    if (!cleanLabel) {
      throw new TypeError('AbstractEngine.registerStyle requires a non-empty string label.');
    }
    if (typeof definition.draw !== 'function') {
      throw new TypeError('AbstractEngine.registerStyle requires a draw function.');
    }
    styleRegistry.set(cleanId, {
      id: cleanId,
      label: cleanLabel,
      background: Boolean(definition.background),
      draw: definition.draw
    });
  }

  function listStyles() {
    return Array.from(styleRegistry.values(), ({ id, label, background }) => ({ id, label, background }));
  }

  async function renderPalette(options = {}) {
    const {
      canvas,
      style = 'fluid',
      colors,
      background,
      complexity = 50,
      distortion = 50,
      flow = 50,
      seed = 42,
      signal,
      width = FLUID_REF_WIDTH,
      height = FLUID_REF_HEIGHT
    } = options;

    validateTargetCanvas(canvas);

    const styleEntry = typeof style === 'string' ? styleRegistry.get(style) : null;
    if (!styleEntry) {
      throw new Error(`Unknown AbstractEngine palette style: '${String(style)}'.`);
    }

    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new RangeError('AbstractEngine.renderPalette requires positive integer width and height.');
    }

    if (style === 'fluid') {
      return renderFluid({
        canvas,
        colors,
        complexity,
        distortion,
        flow,
        seed,
        signal,
        width,
        height
      });
    }

    if (signal && signal.aborted) return false;

    let orderedColors = colors;
    if (
      styleEntry.background
      && Array.isArray(colors)
      && Number.isInteger(background)
      && background > 0
      && background < colors.length
    ) {
      orderedColors = [
        colors[background],
        ...colors.slice(0, background),
        ...colors.slice(background + 1)
      ];
    }

    const cleanColors = normalizePalette(orderedColors);
    const complexityNorm = clampSlider(complexity, 50) / 100;
    const distortionNorm = clampSlider(distortion, 50) / 100;
    const flowNorm = clampSlider(flow, 50) / 100;
    const cleanSeed = normalizeSeed(seed, 42);

    const scale = Math.sqrt((width * height) / FLUID_REF_AREA);
    const vw = width / scale;
    const vh = height / scale;

    const slicer = createTimeSlicer(signal);
    try {
      const palette = buildFluidPalette(cleanColors);

      const offscreen = document.createElement('canvas');
      offscreen.width = width;
      offscreen.height = height;
      const offCtx = offscreen.getContext('2d');
      if (!offCtx) throw new Error('Unable to acquire 2D rendering context for offscreen canvas.');
      offCtx.setTransform(1, 0, 0, 1, 0, 0);

      const ok = await styleEntry.draw(offCtx, {
        width,
        height,
        scale,
        vw,
        vh,
        palette,
        complexity: complexityNorm,
        distortion: distortionNorm,
        flow: flowNorm,
        seed: cleanSeed,
        slicer
      });

      if (!ok || slicer.isAborted()) return false;
      commitCanvas(canvas, offscreen, width, height);
      return true;
    } finally {
      slicer.dispose();
    }
  }

  const core = {
    clamp,
    lerp,
    smoothstep,
    hashSeed,
    createRng,
    createSimplex2D,
    createSimplex2DGrad,
    fbm2D,
    rgbToOklab,
    oklabToRgb,
    shiftOklabColor,
    mixOklabValues,
    rgbaString,
    pickWeightedColor,
    mirrorCoord,
    sampleRgbaMirrored
  };

  window.AbstractEngine = {
    renderFluid,
    renderImage,
    registerStyle,
    listStyles,
    renderPalette,
    core
  };
})();
