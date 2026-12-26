const HISTORY_KEY = 'palex_palette_history';
const LEGACY_HISTORY_KEY = 'colorify_palette_history';
const MAX_HISTORY_ITEMS = 20;
const MASTER_COLOR_COUNT = 12;
const BOARD_RGB = { red: 32, green: 49, blue: 47 };
const COUNT_WORDS = {
  1: 'One',
  2: 'Two',
  3: 'Three',
  4: 'Four',
  5: 'Five',
  6: 'Six',
  7: 'Seven',
  8: 'Eight',
  9: 'Nine',
  10: 'Ten',
  11: 'Eleven',
  12: 'Twelve'
};

let activeLoadId = 0;
const copyFeedbackTimers = new WeakMap();
const PIXEL_ART_MAX_COLORS = 128;
const PIXEL_ART_MAX_PIXELS = 16777216;
const PIXEL_ART_ALPHA_THRESHOLD = 30;
const pixelArtInfoCache = new WeakMap();

const state = {
  image: null,
  imageUrl: null,
  imageName: '',
  allColors: [],
  colors: [],
  colorCount: 5,
  algorithm: 'original',
  isHistoryPalette: false,
  history: [],
  previewStyle: 'dashboard',
  gradient: {
    type: 'linear',
    count: 2,
    direction: '90deg',
    colorIndexes: []
  }
};

const elements = {
  uploadView: document.querySelector('#uploadView'),
  resultView: document.querySelector('#resultView'),
  resultContent: document.querySelector('#resultContent'),
  analysisState: document.querySelector('#analysisState'),
  dropZone: document.querySelector('#dropZone'),
  choosePictureButton: document.querySelector('#choosePictureButton'),
  examplePaletteGrid: document.querySelector('#examplePaletteGrid'),
  fileInput: document.querySelector('#fileInput'),
  errorMessage: document.querySelector('#errorMessage'),
  abstractErrorMessage: document.querySelector('#abstractErrorMessage'),
  imagePreview: document.querySelector('#imagePreview'),
  imageName: document.querySelector('#imageName'),
  imageDimensions: document.querySelector('#imageDimensions'),
  imagePreviewPanel: document.querySelector('#imagePreviewPanel'),
  resultStatus: document.querySelector('#resultStatus'),
  resultTitle: document.querySelector('#resultTitle'),
  restoredNote: document.querySelector('#restoredNote'),
  paletteGrid: document.querySelector('#paletteGrid'),
  resetButton: document.querySelector('#resetButton'),
  copyCssButton: document.querySelector('#copyCssButton'),
  historyList: document.querySelector('#historyList'),
  historyEmpty: document.querySelector('#historyEmpty'),
  clearHistoryButton: document.querySelector('#clearHistoryButton'),
  historyConfirm: document.querySelector('#historyConfirm'),
  confirmClearButton: document.querySelector('#confirmClearButton'),
  cancelClearButton: document.querySelector('#cancelClearButton'),
  uiPreviewSection: document.querySelector('#uiPreviewSection'),
  previewStage: document.querySelector('#previewStage'),
  previewColorDots: document.querySelector('#previewColorDots'),
  gradientSection: document.querySelector('#gradientSection'),
  gradientStage: document.querySelector('#gradientStage'),
  gradientColorSelectors: document.querySelector('#gradientColorSelectors'),
  gradientSelectionHint: document.querySelector('#gradientSelectionHint'),
  gradientDirectionGroup: document.querySelector('#gradientDirectionGroup'),
  gradientCssOutput: document.querySelector('#gradientCssOutput'),
  copyGradientButton: document.querySelector('#copyGradientButton'),
  shuffleGradientButton: document.querySelector('#shuffleGradientButton'),
  swapGradientButton: document.querySelector('#swapGradientButton')
};

function notifyStateChange() {
  document.dispatchEvent(new CustomEvent('palex:change', {
    detail: { colors: state.colors }
  }));
}

function showError(message) {
  elements.errorMessage.textContent = message;
  elements.errorMessage.hidden = false;
  if (elements.abstractErrorMessage) {
    elements.abstractErrorMessage.textContent = message;
    elements.abstractErrorMessage.hidden = false;
  }
}

function clearError() {
  elements.errorMessage.textContent = '';
  elements.errorMessage.hidden = true;
  if (elements.abstractErrorMessage) {
    elements.abstractErrorMessage.textContent = '';
    elements.abstractErrorMessage.hidden = true;
  }
}

function loadPaletteHistory() {
  try {
    const currentRaw = localStorage.getItem(HISTORY_KEY);
    if (currentRaw === null) {
      const legacyRaw = localStorage.getItem(LEGACY_HISTORY_KEY);
      if (legacyRaw !== null) {
        const parsedLegacy = JSON.parse(legacyRaw);
        state.history = Array.isArray(parsedLegacy)
          ? parsedLegacy.filter(isValidHistoryItem).slice(0, MAX_HISTORY_ITEMS)
          : [];
        localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
        localStorage.removeItem(LEGACY_HISTORY_KEY);
        renderPaletteHistory();
        return;
      }
    }
    const stored = JSON.parse(currentRaw || '[]');
    state.history = Array.isArray(stored) ? stored.filter(isValidHistoryItem).slice(0, MAX_HISTORY_ITEMS) : [];
  } catch {
    state.history = [];
  }
  renderPaletteHistory();
}

function isValidHistoryItem(item) {
  return item && Array.isArray(item.colors) && item.colors.length > 0 && item.colors.every(isValidHex)
    && Number.isInteger(item.count) && item.count > 0 && item.count <= 12
    && (!item.algorithm || ['original', 'kmeans', 'median-cut'].includes(item.algorithm))
    && typeof item.fileName === 'string' && Number.isFinite(item.createdAt);
}

function isValidHex(value) {
  return typeof value === 'string' && /^#[0-9A-F]{6}$/i.test(value);
}

function savePaletteToHistory(fileName) {
  const colors = state.allColors.map(color => color.hex);
  const count = Math.min(state.colorCount, colors.length);
  const algorithm = state.algorithm;
  const latest = state.history[0];
  if (latest && latest.count === count
    && (latest.algorithm || 'original') === algorithm
    && latest.colors.join(',') === colors.join(',')) return;

  state.history.unshift({
    colors,
    count,
    algorithm,
    fileName: fileName || 'Untitled image',
    createdAt: Date.now()
  });
  state.history = state.history.slice(0, MAX_HISTORY_ITEMS);
  persistHistory();
  renderPaletteHistory();
}

function updateDisplayedColors() {
  state.colors = state.allColors.slice(0, state.colorCount);
}

function updateCountButtons() {
  document.querySelectorAll('[data-count]').forEach(button => {
    const count = Number(button.dataset.count);
    const isSelected = count === state.colorCount;
    const isDisabled = state.isHistoryPalette && count > state.allColors.length;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
    button.disabled = isDisabled;
    button.classList.toggle('disabled', isDisabled);
  });
}

function updateAlgorithmButtons() {
  document.querySelectorAll('[data-algorithm]').forEach(button => {
    const algorithm = button.dataset.algorithm;
    const isSelected = algorithm === state.algorithm;
    const isDisabled = state.isHistoryPalette && algorithm !== state.algorithm;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
    button.disabled = isDisabled;
    button.classList.toggle('disabled', isDisabled);
  });
}

function truncateFilenameMiddle(name, maxLength = 28) {
  if (!name) return 'your picture';
  if (name.length <= maxLength) return name;
  const tailLength = Math.min(12, Math.floor((maxLength - 1) / 2));
  const headLength = maxLength - 1 - tailLength;
  return `${name.slice(0, headLength)}…${name.slice(-tailLength)}`;
}

function updateResultTitle() {
  if (!elements.resultTitle) return;
  const count = state.colors.length || state.colorCount;
  const countLabel = COUNT_WORDS[count] || String(count);
  const colorWord = count === 1 ? 'color' : 'colors';
  const fullName = state.imageName || 'your picture';
  const displayName = truncateFilenameMiddle(fullName, 28);
  elements.resultTitle.textContent = `${countLabel} ${colorWord} from ${displayName}`;
  elements.resultTitle.title = fullName;
}

function renderPaletteHistory() {
  elements.historyList.innerHTML = state.history.map((item, index) => {
    const visibleColors = item.colors.slice(0, item.count);
    const displayedCount = Math.min(item.count, item.colors.length);
    const colorWord = displayedCount === 1 ? 'color' : 'colors';
    return `
    <div class="history-item">
      <button class="history-restore" type="button" data-history-index="${index}" aria-label="Restore palette from ${escapeHtml(item.fileName)}">
        <span class="history-strip">${visibleColors.map(color => `<span style="background-color: ${color}" aria-hidden="true"></span>`).join('')}</span>
        <span class="history-item-info">
          <strong>${escapeHtml(item.fileName)}</strong>
          <span class="history-item-meta">${displayedCount} ${colorWord}, <time datetime="${new Date(item.createdAt).toISOString()}">${formatHistoryDate(item.createdAt)}</time></span>
        </span>
      </button>
      <button class="history-delete button-quiet" type="button" data-delete-history="${index}" aria-label="Remove ${escapeHtml(item.fileName)}">Remove</button>
    </div>
  `;
  }).join('');
  elements.historyEmpty.hidden = state.history.length > 0;
  elements.clearHistoryButton.hidden = state.history.length === 0;
}

function escapeHtml(value) {
  return value.replace(/[&<>'"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]));
}

function formatHistoryDate(timestamp) {
  const date = new Date(timestamp);
  const now = Date.now();
  const elapsed = now - timestamp;
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (elapsed >= 0 && elapsed < 60 * 1000) return 'Just now';
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const startOfYesterday = new Date(startOfToday);
  startOfYesterday.setDate(startOfYesterday.getDate() - 1);
  if (timestamp >= startOfToday.getTime() && timestamp <= now) return `Today, ${time}`;
  if (timestamp >= startOfYesterday.getTime() && timestamp < startOfToday.getTime()) return `Yesterday, ${time}`;
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

function hexToRgb(hex) {
  const value = hex.slice(1);
  return {
    red: parseInt(value.slice(0, 2), 16),
    green: parseInt(value.slice(2, 4), 16),
    blue: parseInt(value.slice(4, 6), 16),
    hex: hex.toUpperCase(),
    weight: 0
  };
}

function restorePalette(index) {
  const item = state.history[index];
  if (!item) return;
  activeLoadId += 1;
  if (state.imageUrl) URL.revokeObjectURL(state.imageUrl);
  state.image = null;
  state.imageUrl = null;
  state.imageName = item.fileName;
  elements.imagePreview.removeAttribute('src');
  elements.imagePreview.alt = '';
  updateImagePreviewPixelArt(null);
  elements.imageName.textContent = '';
  elements.imageDimensions.textContent = '';
  elements.imagePreviewPanel.hidden = true;
  elements.resultContent.classList.add('without-image');
  if (elements.restoredNote) elements.restoredNote.hidden = false;
  elements.resultStatus.textContent = `Restored from history: ${item.fileName}`;
  state.allColors = item.colors.map(hexToRgb);
  state.colorCount = item.count;
  state.algorithm = item.algorithm || 'original';
  state.isHistoryPalette = true;
  updateDisplayedColors();
  updateResultTitle();
  updateCountButtons();
  updateAlgorithmButtons();
  renderPalette();
  renderPreview();
  resetGradient(state.colors);
  elements.uploadView.hidden = true;
  elements.resultView.hidden = false;
  elements.analysisState.hidden = true;
  elements.resultContent.hidden = false;
  notifyStateChange();
}

function deleteHistoryItem(index) {
  state.history.splice(index, 1);
  if (!state.history.length) elements.historyConfirm.hidden = true;
  persistHistory();
  renderPaletteHistory();
}

function clearPaletteHistory() {
  state.history = [];
  try {
    localStorage.removeItem(HISTORY_KEY);
    localStorage.removeItem(LEGACY_HISTORY_KEY);
  } catch {
    // History is optional; clearing the in-memory list is still useful.
  }
  elements.historyConfirm.hidden = true;
  renderPaletteHistory();
}

function persistHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
  } catch {
    // History is optional; the current palette remains available in memory.
  }
}

function handleFile(file) {
  clearError();
  if (!file) return;
  const validTypes = ['image/png', 'image/jpeg', 'image/webp'];
  const hasValidExtension = (!file.type || file.type === 'image/jpg') && /\.(png|jpe?g|webp)$/i.test(file.name);
  if (!validTypes.includes(file.type) && !hasValidExtension) {
    showError('Please choose a PNG, JPG, or WEBP image.');
    return;
  }
  loadImage(file);
}

function loadImage(file) {
  const loadId = ++activeLoadId;
  const imageUrl = URL.createObjectURL(file);
  const image = new Image();
  image.onload = () => {
    if (loadId !== activeLoadId) {
      URL.revokeObjectURL(imageUrl);
      return;
    }
    if (state.imageUrl) URL.revokeObjectURL(state.imageUrl);
    state.image = image;
    state.imageUrl = imageUrl;
    state.imageName = file.name;
    state.algorithm = 'original';
    state.isHistoryPalette = false;
    elements.resultStatus.textContent = 'Palette extracted';
    if (elements.restoredNote) elements.restoredNote.hidden = true;
    updateCountButtons();
    updateAlgorithmButtons();
    elements.imagePreview.src = imageUrl;
    updateImagePreviewPixelArt(null);
    elements.imagePreviewPanel.hidden = false;
    elements.resultContent.classList.remove('without-image');
    elements.imagePreview.alt = `${file.name} preview`;
    elements.imageName.textContent = file.name;
    elements.imageDimensions.textContent = `${image.naturalWidth} × ${image.naturalHeight}`;
    elements.uploadView.hidden = true;
    elements.resultView.hidden = false;
    elements.resultContent.hidden = true;
    elements.analysisState.hidden = false;
    // Let the loading state paint before doing canvas work.
    requestAnimationFrame(() => {
      if (loadId !== activeLoadId) return;
      const extracted = extractColorsByAlgorithm(image, state.algorithm, MASTER_COLOR_COUNT);
      if (!extracted.length) {
        resetApp();
        showError('No visible colors were found in this image. Try an image with opaque pixels.');
        return;
      }
      state.allColors = extracted;
      updateDisplayedColors();
      updateResultTitle();
      renderPalette();
      renderPreview();
      resetGradient(state.colors);
      savePaletteToHistory(file.name);
      updateImagePreviewPixelArt(image);
      elements.analysisState.hidden = true;
      elements.resultContent.hidden = false;
      notifyStateChange();
    });
  };
  image.onerror = () => {
    URL.revokeObjectURL(imageUrl);
    if (loadId === activeLoadId) showError('This image could not be loaded. Try a different file.');
  };
  image.src = imageUrl;
}

function getPixelArtInfo(image) {
  if (!image || !image.naturalWidth || !image.naturalHeight) return null;
  if (pixelArtInfoCache.has(image)) return pixelArtInfoCache.get(image);

  let result = null;
  try {
    const naturalWidth = image.naturalWidth;
    const naturalHeight = image.naturalHeight;
    const maxDimension = 160;
    const scale = Math.min(1, maxDimension / Math.max(naturalWidth, naturalHeight));
    const preWidth = Math.max(1, Math.round(naturalWidth * scale));
    const preHeight = Math.max(1, Math.round(naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = preWidth;
    canvas.height = preHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) {
      pixelArtInfoCache.set(image, null);
      return null;
    }

    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, preWidth, preHeight);
    const preData = context.getImageData(0, 0, preWidth, preHeight).data;
    const preColors = new Set();
    for (let index = 0; index < preData.length; index += 4) {
      if (preData[index + 3] < PIXEL_ART_ALPHA_THRESHOLD) continue;
      preColors.add((preData[index] << 16) | (preData[index + 1] << 8) | preData[index + 2]);
      if (preColors.size > PIXEL_ART_MAX_COLORS) {
        pixelArtInfoCache.set(image, null);
        return null;
      }
    }

    let fullData = preData;
    if (preWidth !== naturalWidth || preHeight !== naturalHeight) {
      if (naturalWidth * naturalHeight > PIXEL_ART_MAX_PIXELS) {
        pixelArtInfoCache.set(image, null);
        return null;
      }
      canvas.width = naturalWidth;
      canvas.height = naturalHeight;
      context.imageSmoothingEnabled = false;
      context.drawImage(image, 0, 0, naturalWidth, naturalHeight);
      fullData = context.getImageData(0, 0, naturalWidth, naturalHeight).data;
    }

    const colorCounts = new Map();
    let countedPixels = 0;
    for (let index = 0; index < fullData.length; index += 4) {
      if (fullData[index + 3] < PIXEL_ART_ALPHA_THRESHOLD) continue;
      countedPixels += 1;
      const key = (fullData[index] << 16) | (fullData[index + 1] << 8) | fullData[index + 2];
      const previousCount = colorCounts.get(key);
      if (previousCount !== undefined) {
        colorCounts.set(key, previousCount + 1);
      } else {
        if (colorCounts.size >= PIXEL_ART_MAX_COLORS) {
          pixelArtInfoCache.set(image, null);
          return null;
        }
        colorCounts.set(key, 1);
      }
    }

    if (colorCounts.size > 0 && colorCounts.size <= Math.max(16, countedPixels / 8)) {
      const colors = [];
      for (const [key, weight] of colorCounts) {
        colors.push({
          red: (key >> 16) & 255,
          green: (key >> 8) & 255,
          blue: key & 255,
          weight
        });
      }
      colors.sort((first, second) => second.weight - first.weight);
      result = { colors };
    }
  } catch {
    result = null;
  }

  pixelArtInfoCache.set(image, result);
  return result;
}

function updateImagePreviewPixelArt(image) {
  const info = image ? getPixelArtInfo(image) : null;
  if (info) {
    const k = Math.floor(Math.min(632 / image.naturalWidth, 432 / image.naturalHeight));
    if (k >= 2) {
      elements.imagePreview.classList.add('is-pixel-art');
      elements.imagePreview.style.setProperty('--pixel-width', `${image.naturalWidth * k}px`);
      return;
    }
  }
  elements.imagePreview.classList.remove('is-pixel-art');
  elements.imagePreview.style.removeProperty('--pixel-width');
}

function snapToExactColors(colors, exactColors, requestedCount = colors.length) {
  const used = new Set();
  const snapped = [];

  for (const color of colors) {
    if (used.size >= exactColors.length) break;
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let index = 0; index < exactColors.length; index += 1) {
      if (used.has(index)) continue;
      const distance = calculateColorDistance(color, exactColors[index]);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    }
    if (bestIndex === -1) break;
    used.add(bestIndex);
    const exact = exactColors[bestIndex];
    snapped.push({
      red: exact.red,
      green: exact.green,
      blue: exact.blue,
      weight: exact.weight,
      hex: rgbToHex(exact.red, exact.green, exact.blue)
    });
  }

  const targetCount = Math.min(requestedCount, exactColors.length);
  if (snapped.length < targetCount) {
    const remaining = exactColors
      .map((color, index) => ({ color, index }))
      .filter(entry => !used.has(entry.index))
      .sort((first, second) => second.color.weight - first.color.weight);
    for (const entry of remaining) {
      if (snapped.length >= targetCount) break;
      const exact = entry.color;
      snapped.push({
        red: exact.red,
        green: exact.green,
        blue: exact.blue,
        weight: exact.weight,
        hex: rgbToHex(exact.red, exact.green, exact.blue)
      });
    }
  }

  return snapped;
}

function sampleImagePixels(image) {
  const pixelArtInfo = getPixelArtInfo(image);
  if (pixelArtInfo) {
    let totalWeight = 0;
    for (const color of pixelArtInfo.colors) {
      totalWeight += color.weight;
    }
    const samples = [];
    for (const color of pixelArtInfo.colors) {
      const repeats = Math.max(1, Math.round((color.weight / totalWeight) * 12000));
      for (let i = 0; i < repeats; i += 1) {
        samples.push({ red: color.red, green: color.green, blue: color.blue });
      }
    }
    return samples;
  }

  const maxDimension = 160;
  const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height).data;
  const samples = [];
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 12000)));

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const index = (y * width + x) * 4;
      if (pixels[index + 3] < 30) continue;
      samples.push({ red: pixels[index], green: pixels[index + 1], blue: pixels[index + 2] });
    }
  }
  return samples;
}

function extractColorsByAlgorithm(image, algorithm, count) {
  let result;
  switch (algorithm) {
    case 'kmeans':
      result = extractColorsKMeans(image, count);
      break;
    case 'median-cut':
      result = extractColorsMedianCut(image, count);
      break;
    case 'original':
    default:
      result = extractColorsOriginal(image, count);
      break;
  }
  const pixelArtInfo = getPixelArtInfo(image);
  return pixelArtInfo ? snapToExactColors(result, pixelArtInfo.colors, count) : result;
}

function createMedianCutBox(pixels) {
  return { pixels, ...getMedianCutBoxStats(pixels) };
}

function extractColorsMedianCut(image, requestedCount) {
  const samples = sampleImagePixels(image);
  if (!samples.length) return [];

  const boxes = [createMedianCutBox(samples)];
  while (boxes.length < requestedCount) {
    let selectedBoxIndex = -1;
    let selectedScore = 0;

    for (let boxIndex = 0; boxIndex < boxes.length; boxIndex += 1) {
      const box = boxes[boxIndex];
      if (box.pixels.length < 2 || box.range === 0) continue;
      const score = box.range * Math.sqrt(box.pixels.length);
      if (score > selectedScore) {
        selectedBoxIndex = boxIndex;
        selectedScore = score;
      }
    }

    if (selectedBoxIndex === -1) break;
    const box = boxes[selectedBoxIndex];
    box.pixels.sort((first, second) => second[box.channel] - first[box.channel]);
    const splitIndex = Math.floor(box.pixels.length / 2);
    if (splitIndex <= 0 || splitIndex >= box.pixels.length) break;
    boxes.splice(
      selectedBoxIndex,
      1,
      createMedianCutBox(box.pixels.slice(0, splitIndex)),
      createMedianCutBox(box.pixels.slice(splitIndex))
    );
  }

  const representatives = boxes.map(box => {
    let red = 0;
    let green = 0;
    let blue = 0;
    for (const pixel of box.pixels) {
      red += pixel.red;
      green += pixel.green;
      blue += pixel.blue;
    }
    return {
      red: Math.max(0, Math.min(255, Math.round(red / box.pixels.length))),
      green: Math.max(0, Math.min(255, Math.round(green / box.pixels.length))),
      blue: Math.max(0, Math.min(255, Math.round(blue / box.pixels.length))),
      weight: box.pixels.length
    };
  }).sort((first, second) => second.weight - first.weight);

  const unique = [];
  for (const color of representatives) {
    if (unique.some(existing => calculateColorDistance(existing, color) < 18)) continue;
    unique.push({ ...color, hex: rgbToHex(color.red, color.green, color.blue) });
    if (unique.length === requestedCount) break;
  }
  return unique;
}

function getMedianCutBoxStats(pixels) {
  let minRed = 255;
  let maxRed = 0;
  let minGreen = 255;
  let maxGreen = 0;
  let minBlue = 255;
  let maxBlue = 0;
  for (const pixel of pixels) {
    minRed = Math.min(minRed, pixel.red);
    maxRed = Math.max(maxRed, pixel.red);
    minGreen = Math.min(minGreen, pixel.green);
    maxGreen = Math.max(maxGreen, pixel.green);
    minBlue = Math.min(minBlue, pixel.blue);
    maxBlue = Math.max(maxBlue, pixel.blue);
  }
  const ranges = { red: maxRed - minRed, green: maxGreen - minGreen, blue: maxBlue - minBlue };
  const channel = Object.keys(ranges).sort((first, second) => ranges[second] - ranges[first])[0];
  return { channel, range: ranges[channel] };
}

function findNearestCentroid(sample, centroids) {
  let nearestCluster = 0;
  let nearestDistance = Infinity;
  for (let cluster = 0; cluster < centroids.length; cluster += 1) {
    const centroid = centroids[cluster];
    const red = sample.red - centroid.red;
    const green = sample.green - centroid.green;
    const blue = sample.blue - centroid.blue;
    const distance = red * red + green * green + blue * blue;
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestCluster = cluster;
    }
  }
  return nearestCluster;
}

function extractColorsKMeans(image, requestedCount) {
  const samples = sampleImagePixels(image);
  if (!samples.length) return [];

  const maxClusters = Math.min(requestedCount, samples.length);
  const centroids = [{ ...samples[Math.floor(samples.length / 2)] }];
  while (centroids.length < maxClusters) {
    let farthestSample = null;
    let farthestDistance = 0;
    for (const sample of samples) {
      let minDistance = Infinity;
      for (const centroid of centroids) {
        const red = sample.red - centroid.red;
        const green = sample.green - centroid.green;
        const blue = sample.blue - centroid.blue;
        const distance = red * red + green * green + blue * blue;
        if (distance < minDistance) minDistance = distance;
      }
      if (minDistance > farthestDistance) {
        farthestDistance = minDistance;
        farthestSample = sample;
      }
    }
    if (!farthestSample || farthestDistance === 0) break;
    centroids.push({ ...farthestSample });
  }

  const clusterCount = centroids.length;
  const maxIterations = 15;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    const sums = Array.from({ length: clusterCount }, () => ({ red: 0, green: 0, blue: 0, count: 0 }));

    for (const sample of samples) {
      const nearestCluster = findNearestCentroid(sample, centroids);
      const sum = sums[nearestCluster];
      sum.red += sample.red;
      sum.green += sample.green;
      sum.blue += sample.blue;
      sum.count += 1;
    }

    let largestChange = 0;
    for (let cluster = 0; cluster < clusterCount; cluster += 1) {
      const sum = sums[cluster];
      const previous = centroids[cluster];
      const next = sum.count === 0
        ? samples[(cluster * 7919 + iteration * 104729) % samples.length]
        : {
          red: sum.red / sum.count,
          green: sum.green / sum.count,
          blue: sum.blue / sum.count
        };
      const change = Math.abs(previous.red - next.red) + Math.abs(previous.green - next.green) + Math.abs(previous.blue - next.blue);
      largestChange = Math.max(largestChange, change);
      centroids[cluster] = { ...next };
    }
    if (largestChange < 0.5) break;
  }

  const populations = new Array(clusterCount).fill(0);
  for (const sample of samples) {
    populations[findNearestCentroid(sample, centroids)] += 1;
  }

  const results = centroids.map((centroid, cluster) => ({
    red: Math.max(0, Math.min(255, Math.round(centroid.red))),
    green: Math.max(0, Math.min(255, Math.round(centroid.green))),
    blue: Math.max(0, Math.min(255, Math.round(centroid.blue))),
    weight: populations[cluster]
  })).sort((first, second) => second.weight - first.weight);

  const unique = [];
  for (const color of results) {
    if (unique.some(existing => calculateColorDistance(existing, color) < 18)) continue;
    unique.push({ ...color, hex: rgbToHex(color.red, color.green, color.blue) });
    if (unique.length === requestedCount) break;
  }
  return unique;
}

function extractColorsOriginal(image, requestedCount) {
  const samples = sampleImagePixels(image);
  const buckets = new Map();

  for (const sample of samples) {
    const bucketRed = Math.min(255, Math.round(sample.red / 16) * 16);
    const bucketGreen = Math.min(255, Math.round(sample.green / 16) * 16);
    const bucketBlue = Math.min(255, Math.round(sample.blue / 16) * 16);
    const key = `${bucketRed},${bucketGreen},${bucketBlue}`;
    const bucket = buckets.get(key) || { redSum: 0, greenSum: 0, blueSum: 0, weight: 0 };
    bucket.redSum += sample.red;
    bucket.greenSum += sample.green;
    bucket.blueSum += sample.blue;
    bucket.weight += 1;
    buckets.set(key, bucket);
  }

  const candidates = [...buckets.values()].map(bucket => ({
    red: Math.max(0, Math.min(255, Math.round(bucket.redSum / bucket.weight))),
    green: Math.max(0, Math.min(255, Math.round(bucket.greenSum / bucket.weight))),
    blue: Math.max(0, Math.min(255, Math.round(bucket.blueSum / bucket.weight))),
    weight: bucket.weight
  })).sort((a, b) => b.weight - a.weight);
  const selected = [];
  // Take frequent colors first, while enforcing visual separation.
  for (const candidate of candidates) {
    if (selected.every(color => calculateColorDistance(color, candidate) >= 34)) {
      selected.push(candidate);
      if (selected.length === requestedCount) break;
    }
  }
  // Small or very monochrome images may not have enough separated buckets.
  for (const candidate of candidates) {
    if (selected.length === requestedCount) break;
    if (!selected.includes(candidate)) selected.push(candidate);
  }
  return selected.map(color => ({ ...color, hex: rgbToHex(color.red, color.green, color.blue) }));
}

function calculateColorDistance(first, second) {
  const redMean = (first.red + second.red) / 2;
  const red = first.red - second.red;
  const green = first.green - second.green;
  const blue = first.blue - second.blue;
  return Math.sqrt(((512 + redMean) * red * red) / 256 + 4 * green * green + ((767 - redMean) * blue * blue) / 256);
}

function rgbToHex(red, green, blue) {
  return `#${[red, green, blue].map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

function rgbToHsl(red, green, blue) {
  red /= 255; green /= 255; blue /= 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  let hue = 0;
  let saturation = 0;
  const lightness = (max + min) / 2;
  const delta = max - min;
  if (delta) {
    saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    switch (max) {
      case red: hue = (green - blue) / delta + (green < blue ? 6 : 0); break;
      case green: hue = (blue - red) / delta + 2; break;
      default: hue = (red - green) / delta + 4;
    }
    hue /= 6;
  }
  const degrees = Math.round(hue * 360);
  const percentSaturation = Math.round(saturation * 100);
  const percentLightness = Math.round(lightness * 100);
  return {
    label: `HSL ${degrees}°, ${percentSaturation}%, ${percentLightness}%`,
    value: `hsl(${degrees}, ${percentSaturation}%, ${percentLightness}%)`
  };
}

function getRelativeLuminance(color) {
  const channels = [color.red, color.green, color.blue].map(channel => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function getColorSaturation(color) {
  const values = [color.red, color.green, color.blue].map(channel => channel / 255);
  return Math.max(...values) - Math.min(...values);
}

function getContrastRatio(first, second) {
  const firstLuminance = getRelativeLuminance(first);
  const secondLuminance = getRelativeLuminance(second);
  const lighter = Math.max(firstLuminance, secondLuminance);
  const darker = Math.min(firstLuminance, secondLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function pickContrastingColor(backgroundColor, preferredCandidates = []) {
  for (const candidate of preferredCandidates) {
    if (candidate && getContrastRatio(candidate, backgroundColor) >= 4.5) return candidate;
  }
  const lightFallback = hexToRgb('#F1EEE7');
  const darkFallback = hexToRgb('#11110F');
  return getContrastRatio(lightFallback, backgroundColor) >= getContrastRatio(darkFallback, backgroundColor)
    ? lightFallback
    : darkFallback;
}

function getPreviewColors(colors) {
  if (!colors.length) return null;
  const ranked = colors.map(color => ({ ...color, luminance: getRelativeLuminance(color), saturation: getColorSaturation(color) }));
  const lightest = [...ranked].sort((first, second) => second.luminance - first.luminance)[0];
  const darkest = [...ranked].sort((first, second) => first.luminance - second.luminance)[0];
  const isDark = darkest.luminance < 0.45 && (lightest.luminance - darkest.luminance > 0.2 || darkest.luminance < 0.25);
  const background = isDark ? darkest : lightest;
  const textCandidates = [...ranked].sort((first, second) => getContrastRatio(second, background) - getContrastRatio(first, background));
  const textCandidate = textCandidates[0];
  const text = getContrastRatio(textCandidate, background) >= 4.5 ? textCandidate : pickContrastingColor(background);
  const surfaceCandidates = [...ranked].sort((first, second) => {
    const firstDistance = Math.abs(first.luminance - background.luminance);
    const secondDistance = Math.abs(second.luminance - background.luminance);
    return firstDistance - secondDistance;
  });
  const surface = surfaceCandidates.find(color => color.hex !== background.hex && getContrastRatio(color, background) > 1.15) || background;
  const accentCandidates = [...ranked].sort((first, second) => second.saturation - first.saturation);
  const accent = accentCandidates.find(color => color.hex !== background.hex && getContrastRatio(color, background) >= 2) || accentCandidates[0];
  const secondary = accentCandidates.find(color => color.hex !== accent.hex && color.hex !== background.hex) || accent;
  const accentText = pickContrastingColor(accent, [background, text]);
  const secondaryText = pickContrastingColor(secondary, [background, text]);
  const surfaceText = getContrastRatio(text, surface) >= 4.5
    ? text
    : pickContrastingColor(surface, [text, background, ...textCandidates]);
  const mutedText = [...ranked]
    .filter(color => color.hex !== text.hex && color.hex !== background.hex && getContrastRatio(color, background) >= 4.5)
    .sort((first, second) => getContrastRatio(first, background) - getContrastRatio(second, background))[0] || text;
  const surfaceMuted = [...ranked]
    .filter(color => color.hex !== surfaceText.hex && color.hex !== surface.hex && getContrastRatio(color, surface) >= 4.5)
    .sort((first, second) => getContrastRatio(first, surface) - getContrastRatio(second, surface))[0] || surfaceText;
  const positive = getContrastRatio(accent, surface) >= 4.5
    ? accent
    : ([...accentCandidates].find(color => getContrastRatio(color, surface) >= 4.5) || surfaceText);
  const neutral = getContrastRatio(secondary, surface) >= 4.5
    ? secondary
    : surfaceMuted;
  const accentOnBg = getContrastRatio(accent, background) >= 4.5
    ? accent
    : ([...accentCandidates].find(color => getContrastRatio(color, background) >= 4.5) || text);
  const dot = getContrastRatio(secondary, surface) >= 3
    ? secondary
    : getContrastRatio(accent, surface) >= 3
      ? accent
      : surfaceText;
  const bar = getContrastRatio(accent, surface) >= 2.5 ? accent : surfaceText;
  const border = surfaceCandidates.find(color => color.hex !== background.hex && getContrastRatio(color, background) >= 1.2)
    || { hex: background.luminance < 0.179 ? 'rgba(241, 238, 231, 0.2)' : 'rgba(17, 17, 15, 0.2)' };
  return {
    background,
    surface,
    text,
    mutedText,
    surfaceText,
    surfaceMuted,
    positive,
    neutral,
    accentOnBg,
    dot,
    bar,
    border,
    accent,
    secondary,
    accentText,
    secondaryText,
    colors: ranked
  };
}

function previewStyleProperties(roles) {
  return Object.entries({
    '--preview-bg': roles.background.hex,
    '--preview-surface': roles.surface.hex,
    '--preview-text': roles.text.hex,
    '--preview-muted': roles.mutedText.hex,
    '--preview-surface-text': roles.surfaceText.hex,
    '--preview-surface-muted': roles.surfaceMuted.hex,
    '--preview-positive': roles.positive.hex,
    '--preview-neutral': roles.neutral.hex,
    '--preview-accent-on-bg': roles.accentOnBg.hex,
    '--preview-dot': roles.dot.hex,
    '--preview-bar': roles.bar.hex,
    '--preview-border': roles.border.hex,
    '--preview-accent': roles.accent.hex,
    '--preview-secondary': roles.secondary.hex,
    '--preview-accent-text': roles.accentText.hex,
    '--preview-secondary-text': roles.secondaryText.hex
  }).map(([property, value]) => `${property}:${value}`).join(';');
}

function renderPreview() {
  const roles = getPreviewColors(state.colors);
  if (!roles) {
    elements.uiPreviewSection.hidden = true;
    return;
  }
  elements.uiPreviewSection.hidden = false;
  elements.previewStage.style.cssText = previewStyleProperties(roles);
  if (elements.previewColorDots) {
    elements.previewColorDots.innerHTML = state.colors.slice(0, 6).map(color => `<i style="background:${color.hex}"></i>`).join('');
  }
  elements.previewStage.className = `preview-stage preview-${state.previewStyle}`;
  elements.previewStage.innerHTML = state.previewStyle === 'landing'
    ? renderLandingPreview()
    : state.previewStyle === 'card' ? renderCardPreview() : renderDashboardPreview();
}

function findMostDifferentPair(colors) {
  if (!colors.length) return [];
  if (colors.length === 1) return [0];
  let bestPair = [0, 1];
  let bestDistance = -1;
  for (let i = 0; i < colors.length; i += 1) {
    for (let j = i + 1; j < colors.length; j += 1) {
      const distance = calculateColorDistance(colors[i], colors[j]);
      if (distance > bestDistance) {
        bestDistance = distance;
        bestPair = [i, j];
      }
    }
  }
  return bestPair;
}

function resetGradient(colors) {
  state.gradient.count = 2;
  state.gradient.colorIndexes = findMostDifferentPair(colors);
  ensureGradientColorCount();
  renderGradient();
}

function ensureGradientColorCount() {
  while (state.gradient.colorIndexes.length < state.gradient.count && state.colors.length) {
    state.gradient.colorIndexes.push(state.gradient.colorIndexes[0] ?? 0);
  }
}

function getGradientColors() {
  return state.gradient.colorIndexes.map(index => state.colors[index]).filter(Boolean);
}

function generateGradient() {
  const colors = getGradientColors();
  if (!colors.length) return '';
  const stops = colors.map(color => color.hex).join(', ');
  return state.gradient.type === 'radial'
    ? `radial-gradient(circle, ${stops})`
    : `linear-gradient(${state.gradient.direction}, ${stops})`;
}

function getGradientCSS() {
  return `background: ${generateGradient()};`;
}

function renderGradient() {
  const hasPalette = state.colors.length > 0;
  elements.gradientSection.hidden = !hasPalette;
  if (!hasPalette) return;
  const gradient = generateGradient();
  const isRadial = state.gradient.type !== 'linear';
  elements.gradientStage.style.background = gradient;
  elements.gradientStage.className = `gradient-stage gradient-${state.gradient.type}`;
  elements.gradientCssOutput.textContent = getGradientCSS();
  elements.gradientDirectionGroup.hidden = false;
  elements.gradientDirectionGroup.classList.toggle('is-disabled', isRadial);
  elements.gradientDirectionGroup.setAttribute('aria-disabled', String(isRadial));
  if (elements.gradientSelectionHint) {
    elements.gradientSelectionHint.textContent = `Select ${state.gradient.count} colors`;
  }
  document.querySelectorAll('[data-gradient-type]').forEach(button => {
    const isSelected = button.dataset.gradientType === state.gradient.type;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  });
  document.querySelectorAll('[data-gradient-count]').forEach(button => {
    const isSelected = Number(button.dataset.gradientCount) === state.gradient.count;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  });
  document.querySelectorAll('[data-gradient-direction]').forEach(button => {
    const isSelected = button.dataset.gradientDirection === state.gradient.direction;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
    button.disabled = isRadial;
    button.setAttribute('aria-disabled', String(isRadial));
  });
  renderGradientColorSelectors();
}

function renderGradientColorSelectors() {
  elements.gradientColorSelectors.innerHTML = state.gradient.colorIndexes.map((selectedIndex, slot) => `
    <div class="gradient-color-row"><span>Color ${slot + 1}</span><div>${state.colors.map((color, index) => `<button type="button" class="gradient-swatch ${index === selectedIndex ? 'selected' : ''}" data-gradient-slot="${slot}" data-gradient-color="${index}" aria-label="Use ${color.hex} for color ${slot + 1}" style="background:${color.hex}"></button>`).join('')}</div><span class="gradient-color-hex">${state.colors[selectedIndex]?.hex || ''}</span></div>
  `).join('');
}

function selectGradientColor(slot, colorIndex) {
  if (!state.colors[colorIndex]) return;
  state.gradient.colorIndexes[slot] = colorIndex;
  renderGradient();
}

function shuffleGradient() {
  if (!state.colors.length) return;
  const previousKey = `${state.gradient.direction}|${state.gradient.colorIndexes.join(',')}`;
  const directions = [...document.querySelectorAll('[data-gradient-direction]')].map(button => button.dataset.gradientDirection);
  const targetLength = Math.min(state.gradient.count, state.colors.length);
  let nextIndexes = state.gradient.colorIndexes;
  let nextDirection = state.gradient.direction;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const pool = state.colors.map((color, index) => index);
    for (let index = pool.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      [pool[index], pool[swapIndex]] = [pool[swapIndex], pool[index]];
    }
    nextIndexes = pool.slice(0, targetLength);
    while (nextIndexes.length < state.gradient.count) nextIndexes.push(nextIndexes[0] ?? 0);
    if (state.gradient.type === 'linear' && directions.length) {
      nextDirection = directions[Math.floor(Math.random() * directions.length)];
    }
    if (state.colors.length <= 1 || `${nextDirection}|${nextIndexes.join(',')}` !== previousKey) break;
  }

  state.gradient.colorIndexes = nextIndexes;
  state.gradient.direction = nextDirection;
  renderGradient();
}

function swapGradientColors() {
  state.gradient.colorIndexes.reverse();
  renderGradient();
}

function applyGradientPreset(preset) {
  if (!state.colors.length) return;
  const analyzed = state.colors.map((color, index) => {
    const luminance = getRelativeLuminance(color);
    const saturation = getColorSaturation(color);
    const warmth = (color.red - color.blue) / 255 + saturation * 0.6;
    return { index, luminance, saturation, warmth };
  });
  const byDarkest = [...analyzed].sort((first, second) => first.luminance - second.luminance).map(item => item.index);
  const byLightest = [...byDarkest].reverse();
  const bySoft = [...analyzed]
    .sort((first, second) => (first.saturation - Math.abs(first.luminance - 0.65) * 0.4) - (second.saturation - Math.abs(second.luminance - 0.65) * 0.4))
    .map(item => item.index);
  const byVibrant = [...analyzed].sort((first, second) => second.saturation - first.saturation).map(item => item.index);
  const byWarmest = [...analyzed].sort((first, second) => second.warmth - first.warmth).map(item => item.index);
  const byCoolest = [...byWarmest].reverse();

  const pickUnique = orderedLists => {
    const chosen = [];
    for (const list of orderedLists) {
      const next = list.find(index => !chosen.includes(index));
      if (next !== undefined) chosen.push(next);
      if (chosen.length === state.gradient.count) break;
    }
    return chosen;
  };

  let ordered;
  switch (preset) {
    case 'soft':
      ordered = pickUnique([bySoft, byLightest, byDarkest]);
      break;
    case 'contrast':
      ordered = pickUnique([byDarkest, byLightest, byVibrant]);
      break;
    case 'sunset':
      ordered = pickUnique([byWarmest, byWarmest, byCoolest]);
      break;
    case 'deep':
    default:
      ordered = pickUnique([byDarkest, byDarkest, byVibrant]);
      break;
  }

  state.gradient.colorIndexes = ordered;
  ensureGradientColorCount();
  renderGradient();
}

function showCopyFeedback(labelElement, stateElement = labelElement, message = 'Copied!') {
  if (!labelElement.dataset.originalLabel) {
    labelElement.dataset.originalLabel = labelElement.textContent;
  }
  const previousTimer = copyFeedbackTimers.get(labelElement);
  if (previousTimer) {
    window.clearTimeout(previousTimer);
  } else {
    const rect = stateElement.getBoundingClientRect();
    if (rect.width > 0) {
      stateElement.style.minWidth = `${Math.ceil(rect.width)}px`;
    }
  }
  labelElement.textContent = message;
  stateElement.classList.toggle('copied', message === 'Copied!');
  const timerId = window.setTimeout(() => {
    labelElement.textContent = labelElement.dataset.originalLabel;
    stateElement.classList.remove('copied');
    stateElement.style.minWidth = '';
    copyFeedbackTimers.delete(labelElement);
  }, 1400);
  copyFeedbackTimers.set(labelElement, timerId);
}

async function copyGradientCSS() {
  const copied = await copyText(getGradientCSS());
  const label = elements.copyGradientButton.querySelector('span');
  showCopyFeedback(label, elements.copyGradientButton, copied ? 'Copied!' : 'Copy failed');
}

const MOCK_ICONS = {
  bell: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
  plus: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  down: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14m0 0-5-5m5 5 5-5"/></svg>',
  right: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14m0 0-5-5m5 5-5 5"/></svg>',
  upRight: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7m0 0H9m8 0v8"/></svg>'
};

function renderDashboardPreview() {
  return `<div class="mock-window" inert aria-hidden="true">
    <aside class="mock-sidebar"><div class="mock-logo"><span></span>northstar</div><nav><a class="active">Overview</a><a>Projects</a><a>Calendar</a><a>Settings</a></nav><div class="mock-user"><b>AM</b><span>Avery Morgan<small>Pro account</small></span></div></aside>
    <div class="mock-content"><header class="mock-topbar"><span class="mock-mobile-logo">northstar</span><div class="mock-search">Search anything <b>/</b></div><button class="mock-icon">${MOCK_ICONS.bell}</button><b class="mock-avatar">AM</b></header><div class="mock-main"><div class="mock-welcome"><div><span class="mock-kicker">Monday, October 21</span><h3>Welcome back, Avery</h3><p>Here is what is happening across your workspace.</p></div><button class="mock-button">New project ${MOCK_ICONS.plus}</button></div><div class="mock-stats"><div><small>Active visitors</small><strong>2,481</strong><span class="positive">+12.8%</span></div><div><small>Projects shipped</small><strong>84</strong><span class="positive">+8.2%</span></div><div><small>Team progress</small><strong>92%</strong><span class="neutral">On track</span></div></div><div class="mock-lower"><div class="mock-chart"><div class="mock-section-title"><b>Weekly activity</b><span>Last 7 days ${MOCK_ICONS.down}</span></div><div class="chart-bars">${[46, 70, 54, 88, 63, 78, 96].map((height, index) => `<i style="height:${height}%;opacity:${index === 6 ? 1 : .46 + index * .07}"></i>`).join('')}</div><div class="chart-labels"><span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span></div></div><div class="mock-activity"><div class="mock-section-title"><b>Recent activity</b><span>View all</span></div><p><i></i> Brand system updated <small>2m</small></p><p><i></i> New project created <small>1h</small></p><p><i></i> Invite sent to team <small>3h</small></p></div></div></div></div>
  </div>`;
}

function renderLandingPreview() {
  return `<div class="mock-window landing-window" inert aria-hidden="true"><header class="landing-nav"><div class="mock-logo"><span></span>northstar</div><nav><a>Work</a><a>Studio</a><a>About</a></nav><button class="mock-outline">Get started ${MOCK_ICONS.upRight}</button></header><div class="landing-main"><span class="mock-kicker">Independent digital studio</span><h3>Ideas that move<br><span class="mock-accent">people forward.</span></h3><p>We build thoughtful identities and digital experiences for ambitious teams with something to say.</p><button class="mock-button">Explore our work ${MOCK_ICONS.right}</button><div class="landing-features"><div><b>01</b><strong>Strategy</strong><span>Make the right thing first.</span></div><div><b>02</b><strong>Design</strong><span>Make it impossible to ignore.</span></div><div><b>03</b><strong>Systems</strong><span>Make it last and grow.</span></div></div></div><footer class="landing-footer"><span>Selected work / 2024</span><span>Scroll to discover ${MOCK_ICONS.down}</span></footer></div>`;
}

function renderCardPreview() {
  return `<div class="mock-window card-window" inert aria-hidden="true"><header class="card-nav"><div class="mock-logo"><span></span>northstar</div><span>Collection 04 / 12</span><button class="mock-icon">${MOCK_ICONS.upRight}</button></header><div class="product-card"><div class="product-art"><span>Field<br>notes</span><i></i><b>04</b></div><div class="product-copy"><div><span class="mock-kicker">The essentials</span><h3>Make room<br>for better ideas.</h3><p>A considered collection of tools for the curious and creatively restless.</p></div><div class="product-meta"><span class="mock-tag">New collection</span><button class="mock-button">View details ${MOCK_ICONS.right}</button></div></div></div><footer class="card-footer"><span>Designed for everyday use</span><span>northstar / 2024</span></footer></div>`;
}

function createColorCardElement(color, index, paintOrder) {
  const hsl = rgbToHsl(color.red, color.green, color.blue);
  const brushIndex = (index % 6) + 1;
  const isLowContrast =
    getContrastRatio(color, BOARD_RGB) < 1.5 ||
    getRelativeLuminance(color) < getRelativeLuminance(BOARD_RGB);
  const card = document.createElement('div');
  card.className = 'color-card';
  card.dataset.cardHex = color.hex;
  if (paintOrder !== null) {
    card.classList.add('is-painting');
    card.style.setProperty('--paint-delay', `${paintOrder * 55}ms`);
  }
  card.innerHTML = `
    <div class="swatch-wrap${isLowContrast ? ' is-low-contrast' : ''}" style="--swatch-brush: var(--brush-${brushIndex})">
      <div class="swatch" style="background-color: ${color.hex}" data-swatch-hex="${color.hex}" aria-label="Color swatch ${color.hex}"></div>
    </div>
    <div class="color-info">
      <button class="hex-button" type="button" data-copy-color="${color.hex}" aria-label="Copy ${color.hex}">${color.hex}</button>
      <div class="color-values">
        <button class="format-button" type="button" data-copy-color="rgb(${color.red}, ${color.green}, ${color.blue})">RGB ${color.red}, ${color.green}, ${color.blue}</button>
        <button class="format-button" type="button" data-copy-color="${hsl.value}">${hsl.label}</button>
      </div>
      <button class="copy-button button-quiet" type="button" data-copy-color="${color.hex}">Copy</button>
    </div>
  `;
  return card;
}

function renderPalette({ countChangeOnly = false } = {}) {
  const layoutCount = state.colors.length <= 3 ? 3 : state.colors.length === 4 ? 8 : state.colors.length === 5 ? 5 : state.colors.length <= 8 ? 8 : 12;
  elements.paletteGrid.className = `palette-grid count-${layoutCount}`;

  if (countChangeOnly) {
    const existingCards = [...elements.paletteGrid.children];
    while (existingCards.length > state.colors.length) {
      existingCards.pop().remove();
    }
    let paintOrder = 0;
    state.colors.forEach((color, index) => {
      const existing = existingCards[index];
      if (existing && existing.dataset.cardHex === color.hex) {
        existing.classList.remove('is-painting');
        existing.style.removeProperty('--paint-delay');
        return;
      }
      const freshCard = createColorCardElement(color, index, paintOrder);
      paintOrder += 1;
      if (existing) {
        existing.replaceWith(freshCard);
      } else {
        elements.paletteGrid.appendChild(freshCard);
      }
    });
    return;
  }

  elements.paletteGrid.textContent = '';
  const fragment = document.createDocumentFragment();
  state.colors.forEach((color, index) => {
    fragment.appendChild(createColorCardElement(color, index, index));
  });
  elements.paletteGrid.appendChild(fragment);
}

async function copyColor(hex, button) {
  const copied = await copyText(hex);
  showCopyFeedback(button, button, copied ? 'Copied!' : 'Copy failed');
}

function generateCssVariables() {
  return `:root {\n${state.colors.map((color, index) => `  --color-${index + 1}: ${color.hex};`).join('\n')}\n}`;
}

async function copyCssVariables() {
  const copied = await copyText(generateCssVariables());
  const label = elements.copyCssButton.querySelector('span');
  showCopyFeedback(label, elements.copyCssButton, copied ? 'Copied!' : 'Copy failed');
}

async function copyText(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand below.
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

function resetApp() {
  activeLoadId += 1;
  if (state.imageUrl) URL.revokeObjectURL(state.imageUrl);
  state.image = null;
  state.imageUrl = null;
  state.imageName = '';
  state.allColors = [];
  state.colors = [];
  state.algorithm = 'original';
  state.isHistoryPalette = false;
  elements.resultStatus.textContent = 'Palette extracted';
  if (elements.restoredNote) elements.restoredNote.hidden = true;
  updateCountButtons();
  updateAlgorithmButtons();
  elements.fileInput.value = '';
  elements.imagePreview.removeAttribute('src');
  elements.imagePreview.alt = '';
  updateImagePreviewPixelArt(null);
  elements.paletteGrid.innerHTML = '';
  elements.previewStage.innerHTML = '';
  elements.uiPreviewSection.hidden = true;
  elements.gradientStage.style.background = '';
  elements.gradientSection.hidden = true;
  elements.resultView.hidden = true;
  elements.resultContent.hidden = true;
  elements.uploadView.hidden = false;
  clearError();
  notifyStateChange();
}

function handlePaletteGridClick(event) {
  const button = event.target.closest('[data-copy-color]');
  if (button) {
    copyColor(button.dataset.copyColor, button);
    return;
  }
  const swatch = event.target.closest('.swatch');
  if (swatch && swatch.dataset.swatchHex) {
    const card = swatch.closest('.color-card');
    const feedbackTarget = card ? card.querySelector('.copy-button') : null;
    if (feedbackTarget) {
      copyColor(swatch.dataset.swatchHex, feedbackTarget);
    } else {
      copyText(swatch.dataset.swatchHex);
    }
  }
}

elements.dropZone.addEventListener('click', () => elements.fileInput.click());
if (elements.choosePictureButton) {
  elements.choosePictureButton.addEventListener('click', () => elements.fileInput.click());
}
elements.dropZone.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); elements.fileInput.click(); }
});
elements.fileInput.addEventListener('change', event => {
  handleFile(event.target.files[0]);
  event.target.value = '';
});
['dragenter', 'dragover'].forEach(eventName => elements.dropZone.addEventListener(eventName, event => {
  event.preventDefault();
  elements.dropZone.classList.add('dragging');
}));
['dragleave', 'drop'].forEach(eventName => elements.dropZone.addEventListener(eventName, event => {
  event.preventDefault();
  elements.dropZone.classList.remove('dragging');
}));
elements.dropZone.addEventListener('drop', event => handleFile(event.dataTransfer.files[0]));
elements.paletteGrid.addEventListener('click', handlePaletteGridClick);
if (elements.examplePaletteGrid) {
  elements.examplePaletteGrid.addEventListener('click', handlePaletteGridClick);
}
elements.gradientColorSelectors.addEventListener('click', event => {
  const swatch = event.target.closest('[data-gradient-slot]');
  if (swatch) selectGradientColor(Number(swatch.dataset.gradientSlot), Number(swatch.dataset.gradientColor));
});
document.querySelectorAll('[data-gradient-type]').forEach(button => button.addEventListener('click', () => {
  state.gradient.type = button.dataset.gradientType;
  renderGradient();
}));
document.querySelectorAll('[data-gradient-count]').forEach(button => button.addEventListener('click', () => {
  state.gradient.count = Number(button.dataset.gradientCount);
  const available = state.colors.map((color, index) => index);
  state.gradient.colorIndexes = state.gradient.colorIndexes.slice(0, state.gradient.count);
  available.forEach(index => {
    if (state.gradient.colorIndexes.length < state.gradient.count && !state.gradient.colorIndexes.includes(index)) state.gradient.colorIndexes.push(index);
  });
  ensureGradientColorCount();
  renderGradient();
}));
document.querySelectorAll('[data-gradient-direction]').forEach(button => button.addEventListener('click', () => {
  if (button.disabled) return;
  state.gradient.direction = button.dataset.gradientDirection;
  renderGradient();
}));
document.querySelectorAll('[data-gradient-preset]').forEach(button => button.addEventListener('click', () => applyGradientPreset(button.dataset.gradientPreset)));
elements.shuffleGradientButton.addEventListener('click', shuffleGradient);
elements.swapGradientButton.addEventListener('click', swapGradientColors);
elements.copyGradientButton.addEventListener('click', copyGradientCSS);
elements.historyList.addEventListener('click', event => {
  const deleteButton = event.target.closest('[data-delete-history]');
  if (deleteButton) {
    event.stopPropagation();
    deleteHistoryItem(Number(deleteButton.dataset.deleteHistory));
    return;
  }
  const historyItem = event.target.closest('[data-history-index]');
  if (historyItem) restorePalette(Number(historyItem.dataset.historyIndex));
});
elements.clearHistoryButton.addEventListener('click', () => { elements.historyConfirm.hidden = false; });
elements.cancelClearButton.addEventListener('click', () => { elements.historyConfirm.hidden = true; });
elements.confirmClearButton.addEventListener('click', clearPaletteHistory);
document.querySelectorAll('[data-count]').forEach(button => button.addEventListener('click', () => {
  if (button.disabled) return;
  state.colorCount = Number(button.dataset.count);
  updateCountButtons();
  if (state.image && state.algorithm !== 'original') {
    state.allColors = extractColorsByAlgorithm(state.image, state.algorithm, state.colorCount);
  }
  updateDisplayedColors();
  updateResultTitle();
  renderPalette({ countChangeOnly: true });
  renderPreview();
  resetGradient(state.colors);
  notifyStateChange();
}));
document.querySelectorAll('[data-algorithm]').forEach(button => button.addEventListener('click', () => {
  if (state.isHistoryPalette && button.dataset.algorithm !== state.algorithm) return;
  state.algorithm = button.dataset.algorithm;
  updateAlgorithmButtons();
  if (state.image) {
    const targetCount = state.algorithm === 'original' ? MASTER_COLOR_COUNT : state.colorCount;
    state.allColors = extractColorsByAlgorithm(state.image, state.algorithm, targetCount);
    updateDisplayedColors();
    updateResultTitle();
    renderPalette();
    renderPreview();
    resetGradient(state.colors);
    if (state.colors.length) savePaletteToHistory(state.imageName);
    notifyStateChange();
  }
}));
document.querySelectorAll('[data-preview-style]').forEach(button => button.addEventListener('click', () => {
  state.previewStyle = button.dataset.previewStyle;
  document.querySelectorAll('[data-preview-style]').forEach(item => {
    const isSelected = item === button;
    item.classList.toggle('selected', isSelected);
    item.setAttribute('aria-pressed', String(isSelected));
  });
  renderPreview();
}));
elements.copyCssButton.addEventListener('click', copyCssVariables);
elements.resetButton.addEventListener('click', resetApp);
loadPaletteHistory();
