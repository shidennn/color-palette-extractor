const ABSTRACT_DEBOUNCE_MS = 250;
const ABSTRACT_MAX_SEED = 999999;
const ABSTRACT_PALETTE_PREVIEW_AREA = 1600000;
const ABSTRACT_IMAGE_PREVIEW_LONG_SIDE = 1400;
const ABSTRACT_MAX_UPSCALED_SIDE = 8192;
const ABSTRACT_EXPORT_ERROR_MESSAGE = 'Could not export at this size. Try a smaller size.';
const ABSTRACT_EXPORT_CROP_HINT = 'The photo is cropped to fit from the centre.';
const ABSTRACT_DOWNLOAD_ICON = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4"/><path d="M5 19h14"/></svg>';

const ABSTRACT_WALLPAPER_GROUPS = [
  {
    label: 'Desktop wallpaper',
    options: [
      { id: 'desktop-fhd', label: 'Full HD · 1920 × 1080', width: 1920, height: 1080, isWallpaper: true },
      { id: 'desktop-qhd', label: 'QHD · 2560 × 1440', width: 2560, height: 1440, isWallpaper: true },
      { id: 'desktop-uw', label: 'Ultrawide · 3440 × 1440', width: 3440, height: 1440, isWallpaper: true },
      { id: 'desktop-4k', label: '4K · 3840 × 2160', width: 3840, height: 2160, isWallpaper: true }
    ]
  },
  {
    label: 'Phone wallpaper',
    options: [
      { id: 'phone-fhd-plus', label: 'Full HD+ · 1080 × 2400', width: 1080, height: 2400, isWallpaper: true },
      { id: 'phone-qhd-plus', label: 'QHD+ · 1440 × 3120', width: 1440, height: 3120, isWallpaper: true }
    ]
  }
];

const ABSTRACT_EXPORT_GROUPS = {
  palette: [
    {
      label: 'Artwork',
      options: [
        { id: 'palette-preview', label: 'Preview · 1600 × 1000', width: 1600, height: 1000, isPreview: true },
        { id: 'palette-large', label: 'Large · 3200 × 2000', width: 3200, height: 2000 },
        { id: 'palette-xlarge', label: 'Extra large · 3840 × 2400', width: 3840, height: 2400 }
      ]
    },
    ...ABSTRACT_WALLPAPER_GROUPS
  ],
  image: [
    {
      label: 'Photo ratio',
      options: [
        { id: 'image-preview', label: 'Preview size', isPreview: true, isPhotoRatio: true },
        { id: 'image-2k', label: '2K · 2560 px long side', longSide: 2560, isPhotoRatio: true },
        { id: 'image-4k', label: '4K · 3840 px long side', longSide: 3840, isPhotoRatio: true }
      ]
    },
    ...ABSTRACT_WALLPAPER_GROUPS
  ]
};

function createRandomSeed(previousSeed = null) {
  let nextSeed = Math.floor(Math.random() * (ABSTRACT_MAX_SEED + 1));
  if (previousSeed !== null && nextSeed === previousSeed) {
    nextSeed = (nextSeed + 1) % (ABSTRACT_MAX_SEED + 1);
  }
  return nextSeed;
}

function clampAbstractInteger(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

const abstractState = {
  page: 'palette',
  mode: 'palette',
  imageRef: null,
  imageRefId: 0,
  palette: {
    style: 'fluid',
    background: null,
    complexity: 50,
    distortion: 45,
    flow: 60,
    seed: createRandomSeed(),
    seedInputInvalid: false,
    hasArtwork: false,
    outdated: true,
    rendering: false,
    error: '',
    renderedSeed: null,
    renderedStyle: null,
    renderedKey: null,
    renderedParams: null,
    inFlightKey: null,
    lastDataKey: '',
    exportSize: 'palette-preview',
    renderToken: 0,
    abortController: null,
    debounceTimer: null
  },
  image: {
    distortion: 40,
    flow: 50,
    smoothness: 35,
    detail: 60,
    seed: createRandomSeed(),
    seedInputInvalid: false,
    hasArtwork: false,
    outdated: true,
    rendering: false,
    error: '',
    renderedSeed: null,
    renderedKey: null,
    renderedParams: null,
    inFlightKey: null,
    exportSize: 'image-preview',
    renderToken: 0,
    abortController: null,
    debounceTimer: null
  },
  export: {
    active: false,
    mode: null,
    token: 0,
    abortController: null,
    label: '',
    error: ''
  }
};

let renderedExportSelectMode = null;
let renderedBackgroundPaletteKey = null;
let cachedImageModeSource = null;

const abstractElements = {
  palettePage: document.querySelector('#palettePage'),
  abstractPage: document.querySelector('#abstractPage'),
  navLinks: [...document.querySelectorAll('.site-nav [data-page]')],
  modeTabs: [...document.querySelectorAll('[data-abstract-mode]')],
  changeImageButton: document.querySelector('#abstractChangeImage'),
  fileInput: document.querySelector('#abstractFileInput'),
  dropZone: document.querySelector('#abstractDropZone'),
  emptyNote: document.querySelector('#abstractEmptyNote'),
  canvasFrame: document.querySelector('#abstractCanvasFrame'),
  paletteCanvas: document.querySelector('#abstractPaletteCanvas'),
  imageCanvas: document.querySelector('#abstractImageCanvas'),
  status: document.querySelector('#abstractStatus'),
  controlsFieldset: document.querySelector('#abstractControlsFieldset'),
  palettePanel: document.querySelector('#abstractPalettePanel'),
  imagePanel: document.querySelector('#abstractImagePanel'),
  paletteStrip: document.querySelector('#abstractPaletteStrip'),
  styleGroup: document.querySelector('#abstractStyleGroup'),
  styleButtons: [],
  backgroundGroup: document.querySelector('#abstractBackgroundGroup'),
  backgroundOptions: document.querySelector('#abstractBackgroundOptions'),
  backgroundButtons: [],
  imageThumb: document.querySelector('#abstractImageThumb'),
  imageName: document.querySelector('#abstractImageName'),
  complexity: document.querySelector('#abstractComplexity'),
  complexityValue: document.querySelector('#abstractComplexityValue'),
  paletteDistortion: document.querySelector('#abstractPaletteDistortion'),
  paletteDistortionValue: document.querySelector('#abstractPaletteDistortionValue'),
  paletteFlow: document.querySelector('#abstractPaletteFlow'),
  paletteFlowValue: document.querySelector('#abstractPaletteFlowValue'),
  paletteSeed: document.querySelector('#abstractPaletteSeed'),
  imageDistortion: document.querySelector('#abstractImageDistortion'),
  imageDistortionValue: document.querySelector('#abstractImageDistortionValue'),
  imageFlow: document.querySelector('#abstractImageFlow'),
  imageFlowValue: document.querySelector('#abstractImageFlowValue'),
  imageSmoothness: document.querySelector('#abstractImageSmoothness'),
  imageSmoothnessValue: document.querySelector('#abstractImageSmoothnessValue'),
  imageDetail: document.querySelector('#abstractImageDetail'),
  imageDetailValue: document.querySelector('#abstractImageDetailValue'),
  imageSeed: document.querySelector('#abstractImageSeed'),
  randomSeedButtons: [...document.querySelectorAll('[data-random-seed]')],
  generateButton: document.querySelector('#abstractGenerateButton'),
  regenerateButton: document.querySelector('#abstractRegenerateButton'),
  exportSize: document.querySelector('#abstractExportSize'),
  exportHint: document.querySelector('#abstractExportHint'),
  downloadButton: document.querySelector('#abstractDownloadButton')
};

function scaleToLongSide(sourceWidth, sourceHeight, longSide) {
  const maxSide = Math.max(sourceWidth, sourceHeight);
  if (!Number.isFinite(maxSide) || maxSide <= 0) return null;
  const scale = longSide / maxSide;
  return {
    width: Math.max(2, Math.round(sourceWidth * scale)),
    height: Math.max(2, Math.round(sourceHeight * scale))
  };
}

function getImageModeSource(image, targetWidth, targetHeight) {
  if (!image) return image;
  if (cachedImageModeSource && cachedImageModeSource.image !== image) {
    cachedImageModeSource = null;
  }
  if (typeof getPixelArtInfo !== 'function' || !getPixelArtInfo(image)) {
    return image;
  }
  const naturalWidth = image.naturalWidth;
  const naturalHeight = image.naturalHeight;
  if (!naturalWidth || !naturalHeight || !targetWidth || !targetHeight) {
    return image;
  }
  const maxK = Math.floor(Math.min(
    ABSTRACT_MAX_UPSCALED_SIDE / naturalWidth,
    ABSTRACT_MAX_UPSCALED_SIDE / naturalHeight
  ));
  let k = Math.min(
    Math.ceil(Math.max(targetWidth / naturalWidth, targetHeight / naturalHeight)),
    maxK
  );
  if (k < 2) return image;

  if (cachedImageModeSource && cachedImageModeSource.image === image && cachedImageModeSource.k === k) {
    return cachedImageModeSource.canvas;
  }

  cachedImageModeSource = null;
  while (k >= 2) {
    const width = naturalWidth * k;
    const height = naturalHeight * k;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) {
        k = k > 8 ? Math.floor(k / 2) : k - 1;
        continue;
      }
      context.imageSmoothingEnabled = false;
      context.drawImage(image, 0, 0, width, height);
      cachedImageModeSource = { image, k, canvas };
      return canvas;
    } catch {
      k = k > 8 ? Math.floor(k / 2) : k - 1;
    }
  }
  return image;
}

function greatestCommonDivisor(a, b) {
  return b === 0 ? a : greatestCommonDivisor(b, a % b);
}

function getExportOptionsForMode(mode) {
  return ABSTRACT_EXPORT_GROUPS[mode].flatMap(group => group.options);
}

function getSelectedExportOption(mode) {
  const options = getExportOptionsForMode(mode);
  const selectedId = abstractState[mode].exportSize;
  return options.find(option => option.id === selectedId) || options[0];
}

function getModeExportSize(mode) {
  const option = getSelectedExportOption(mode);
  if (option.isPhotoRatio) {
    if (option.isPreview || !hasModeData('image')) return null;
    return scaleToLongSide(state.image.naturalWidth, state.image.naturalHeight, option.longSide);
  }
  return { width: option.width, height: option.height };
}

function getModePreviewSize(mode) {
  const option = getSelectedExportOption(mode);
  if (mode === 'image') {
    if (option.isPreview) return null;
    if (option.isPhotoRatio) {
      if (!hasModeData('image')) return null;
      return scaleToLongSide(state.image.naturalWidth, state.image.naturalHeight, ABSTRACT_IMAGE_PREVIEW_LONG_SIDE);
    }
    return scaleToLongSide(option.width, option.height, ABSTRACT_IMAGE_PREVIEW_LONG_SIDE);
  }
  // An exact integer ratio keeps the composition identical between preview and export.
  const divisor = greatestCommonDivisor(option.width, option.height);
  const ratioWidth = option.width / divisor;
  const ratioHeight = option.height / divisor;
  const multiple = Math.round(Math.sqrt(ABSTRACT_PALETTE_PREVIEW_AREA / (ratioWidth * ratioHeight)));
  return { width: ratioWidth * multiple, height: ratioHeight * multiple };
}

function formatDimensions(width, height) {
  return `${width} × ${height}`;
}

function populateExportSizeOptions(mode) {
  const select = abstractElements.exportSize;
  if (!select) return;
  if (renderedExportSelectMode !== mode) {
    select.textContent = '';
    ABSTRACT_EXPORT_GROUPS[mode].forEach(group => {
      const optgroup = document.createElement('optgroup');
      optgroup.label = group.label;
      group.options.forEach(entry => {
        const option = document.createElement('option');
        option.value = entry.id;
        option.textContent = entry.label;
        optgroup.appendChild(option);
      });
      select.appendChild(optgroup);
    });
    renderedExportSelectMode = mode;
  }
  const selected = getSelectedExportOption(mode);
  abstractState[mode].exportSize = selected.id;
  select.value = selected.id;
}

function updateExportHint() {
  const hint = abstractElements.exportHint;
  if (!hint) return;
  const mode = abstractState.mode;
  const option = getSelectedExportOption(mode);
  let text = '';
  if (mode === 'image') {
    if (option.isWallpaper) {
      text = ABSTRACT_EXPORT_CROP_HINT;
    } else if (option.isPhotoRatio && !option.isPreview) {
      const exportSize = getModeExportSize('image');
      if (exportSize) text = `${formatDimensions(exportSize.width, exportSize.height)} px`;
    }
  }
  hint.textContent = text;
  hint.hidden = text === '';
}

function cancelActiveExport(clearError = true) {
  const exportState = abstractState.export;
  exportState.token += 1;
  if (exportState.abortController) {
    exportState.abortController.abort();
    exportState.abortController = null;
  }
  exportState.active = false;
  exportState.mode = null;
  exportState.label = '';
  if (clearError) exportState.error = '';
}

function getPageFromHash() {
  return window.location.hash === '#abstract' ? 'abstract' : 'palette';
}

function getModeCanvas(mode) {
  return mode === 'image' ? abstractElements.imageCanvas : abstractElements.paletteCanvas;
}

function getModeSeedInput(mode) {
  return mode === 'image' ? abstractElements.imageSeed : abstractElements.paletteSeed;
}

function hasModeData(mode) {
  if (mode === 'image') {
    return Boolean(state.image && state.image.naturalWidth > 0 && state.image.naturalHeight > 0);
  }
  return Array.isArray(state.colors) && state.colors.length > 0;
}

function getEnginePaletteColors() {
  if (!Array.isArray(state.colors)) return [];
  return state.colors.slice(0, 12);
}

function getBackgroundPaletteKey() {
  const colors = getEnginePaletteColors();
  if (!colors.length) return '';
  return colors.map(color => color.hex).join('|');
}

function getPaletteDataKey() {
  if (!Array.isArray(state.colors) || !state.colors.length) return '';
  return state.colors.map(color => `${color.red},${color.green},${color.blue},${color.hex}`).join('|');
}

function getModeRenderKey(mode) {
  const modeState = abstractState[mode];
  const previewSize = getModePreviewSize(mode);
  const sizeKey = previewSize ? `${previewSize.width}x${previewSize.height}` : 'auto';
  if (mode === 'image') {
    return `${abstractState.imageRefId}::${modeState.distortion}|${modeState.flow}|${modeState.smoothness}|${modeState.detail}|${modeState.seed}|${sizeKey}`;
  }
  const baseKey = `${getPaletteDataKey()}::${modeState.style}|${modeState.complexity}|${modeState.distortion}|${modeState.flow}|${modeState.seed}|${sizeKey}`;
  if (!styleSupportsBackground(modeState.style)) return baseKey;
  const backgroundIndex = getEffectiveBackgroundIndex(modeState.style);
  return `${baseKey}|bg:${backgroundIndex === null ? 'auto' : backgroundIndex}`;
}

function clearDebounceTimer(mode) {
  const modeState = abstractState[mode];
  if (modeState.debounceTimer) {
    window.clearTimeout(modeState.debounceTimer);
    modeState.debounceTimer = null;
  }
}

function abortModeRender(mode) {
  const modeState = abstractState[mode];
  clearDebounceTimer(mode);
  modeState.renderToken += 1;
  if (modeState.abortController) {
    modeState.abortController.abort();
    modeState.abortController = null;
  }
  modeState.rendering = false;
  modeState.inFlightKey = null;
}

function clearModeArtwork(mode) {
  const modeState = abstractState[mode];
  const canvas = getModeCanvas(mode);
  if (abstractState.export.mode === mode) cancelActiveExport(true);
  abortModeRender(mode);
  modeState.hasArtwork = false;
  modeState.outdated = true;
  modeState.error = '';
  modeState.renderedSeed = null;
  if (mode === 'palette') modeState.renderedStyle = null;
  modeState.renderedKey = null;
  modeState.renderedParams = null;
  const context = canvas.getContext('2d');
  if (context) context.clearRect(0, 0, canvas.width, canvas.height);
  canvas.width = 0;
  canvas.height = 0;
}

function getAvailableStyles() {
  if (window.AbstractEngine && typeof window.AbstractEngine.listStyles === 'function') {
    const styles = window.AbstractEngine.listStyles();
    if (Array.isArray(styles) && styles.length) return styles;
  }
  return [{ id: 'fluid', label: 'Fluid' }];
}

function getStyleLabel(styleId) {
  const match = getAvailableStyles().find(entry => entry.id === styleId);
  return match ? match.label : styleId;
}

function styleSupportsBackground(styleId) {
  const match = getAvailableStyles().find(entry => entry.id === styleId);
  return Boolean(match && match.background === true);
}

function getEffectiveBackgroundIndex(styleId = abstractState.palette.style, colors = getEnginePaletteColors()) {
  if (!styleSupportsBackground(styleId)) return null;
  const selectedHex = abstractState.palette.background;
  if (selectedHex === null) return null;
  const index = colors.findIndex(color => color.hex === selectedHex);
  return index >= 0 ? index : null;
}

function updateBackgroundGroupVisibility() {
  if (!abstractElements.backgroundGroup) return;
  abstractElements.backgroundGroup.hidden = !styleSupportsBackground(abstractState.palette.style);
}

function syncBackgroundSelection() {
  const colors = getEnginePaletteColors();
  const selectedHex = abstractState.palette.background;
  const selectedIndex = selectedHex === null
    ? -1
    : colors.findIndex(color => color.hex === selectedHex);
  const isAuto = selectedIndex === -1;

  abstractElements.backgroundButtons.forEach(button => {
    const buttonIndex = button.dataset.abstractBackgroundIndex;
    const isSelected = buttonIndex === 'auto'
      ? isAuto
      : Number(buttonIndex) === selectedIndex;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  });
}

function renderBackgroundControls() {
  updateBackgroundGroupVisibility();
  const container = abstractElements.backgroundOptions;
  if (!container) return;

  const paletteKey = getBackgroundPaletteKey();
  if (paletteKey !== renderedBackgroundPaletteKey) {
    const colors = getEnginePaletteColors();
    container.textContent = '';

    const autoButton = document.createElement('button');
    autoButton.type = 'button';
    autoButton.className = 'abstract-bg-auto';
    autoButton.dataset.abstractBackgroundIndex = 'auto';
    autoButton.textContent = 'Auto';
    autoButton.setAttribute('aria-label', 'Automatic background');
    autoButton.addEventListener('click', () => setPaletteBackground(null));
    container.appendChild(autoButton);

    const buttons = [autoButton];
    colors.forEach((color, index) => {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'abstract-bg-swatch';
      swatch.dataset.abstractBackgroundIndex = String(index);
      swatch.style.backgroundColor = color.hex;
      const label = `Background ${color.hex}`;
      swatch.setAttribute('aria-label', label);
      swatch.title = label;
      swatch.addEventListener('click', () => setPaletteBackground(color.hex));
      container.appendChild(swatch);
      buttons.push(swatch);
    });

    abstractElements.backgroundButtons = buttons;
    renderedBackgroundPaletteKey = paletteKey;
  }

  syncBackgroundSelection();
}

function updatePaletteCanvasAriaLabel() {
  const label = getStyleLabel(abstractState.palette.style).toLowerCase();
  abstractElements.paletteCanvas.setAttribute('aria-label', `Generated ${label} abstract artwork`);
}

function syncStyleButtons() {
  const activeStyle = abstractState.palette.style;
  abstractElements.styleButtons.forEach(button => {
    const isSelected = button.dataset.abstractStyle === activeStyle;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  });
  updateBackgroundGroupVisibility();
  updatePaletteCanvasAriaLabel();
}

function renderStyleButtons() {
  const container = abstractElements.styleGroup;
  if (!container) return;
  const styles = getAvailableStyles();
  if (!styles.some(entry => entry.id === abstractState.palette.style)) {
    abstractState.palette.style = styles[0].id;
  }
  container.textContent = '';
  abstractElements.styleButtons = styles.map(entry => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.abstractStyle = entry.id;
    button.textContent = entry.label;
    button.addEventListener('click', () => setPaletteStyle(entry.id));
    container.appendChild(button);
    return button;
  });
  syncStyleButtons();
}

function syncControlsFromState() {
  syncStyleButtons();
  renderBackgroundControls();
  abstractElements.complexity.value = String(abstractState.palette.complexity);
  abstractElements.complexityValue.textContent = String(abstractState.palette.complexity);
  abstractElements.paletteDistortion.value = String(abstractState.palette.distortion);
  abstractElements.paletteDistortionValue.textContent = String(abstractState.palette.distortion);
  abstractElements.paletteFlow.value = String(abstractState.palette.flow);
  abstractElements.paletteFlowValue.textContent = String(abstractState.palette.flow);
  abstractElements.paletteSeed.value = String(abstractState.palette.seed);

  abstractElements.imageDistortion.value = String(abstractState.image.distortion);
  abstractElements.imageDistortionValue.textContent = String(abstractState.image.distortion);
  abstractElements.imageFlow.value = String(abstractState.image.flow);
  abstractElements.imageFlowValue.textContent = String(abstractState.image.flow);
  abstractElements.imageSmoothness.value = String(abstractState.image.smoothness);
  abstractElements.imageSmoothnessValue.textContent = String(abstractState.image.smoothness);
  abstractElements.imageDetail.value = String(abstractState.image.detail);
  abstractElements.imageDetailValue.textContent = String(abstractState.image.detail);
  abstractElements.imageSeed.value = String(abstractState.image.seed);
  document.dispatchEvent(new CustomEvent('palex:sliders-sync'));
}

function renderPaletteStrip() {
  const hasPalette = hasModeData('palette');
  abstractElements.paletteStrip.classList.toggle('is-empty', !hasPalette);
  if (!hasPalette) {
    abstractElements.paletteStrip.innerHTML = '<span class="abstract-palette-empty">No palette loaded</span>';
    return;
  }
  abstractElements.paletteStrip.innerHTML = state.colors
    .map(color => `<span style="background-color: ${color.hex}" title="${color.hex}" aria-hidden="true"></span>`)
    .join('');
}

function renderImageSummary() {
  if (!hasModeData('image')) {
    abstractElements.imageThumb.removeAttribute('src');
    abstractElements.imageThumb.alt = '';
    abstractElements.imageThumb.hidden = true;
    abstractElements.imageName.textContent = 'No picture loaded';
    return;
  }
  const source = state.imageUrl || state.image.src || '';
  if (source) {
    abstractElements.imageThumb.src = source;
    abstractElements.imageThumb.alt = state.imageName ? `${state.imageName} thumbnail` : 'Uploaded picture thumbnail';
    abstractElements.imageThumb.hidden = false;
  } else {
    abstractElements.imageThumb.removeAttribute('src');
    abstractElements.imageThumb.alt = '';
    abstractElements.imageThumb.hidden = true;
  }
  abstractElements.imageName.textContent = state.imageName || 'Uploaded picture';
}

function canDownloadMode(mode) {
  const modeState = abstractState[mode];
  const canvas = getModeCanvas(mode);
  return hasModeData(mode)
    && modeState.hasArtwork
    && !modeState.rendering
    && !modeState.outdated
    && !modeState.seedInputInvalid
    && modeState.renderedSeed !== null
    && modeState.renderedParams !== null
    && (mode !== 'palette' || modeState.renderedStyle !== null)
    && canvas.width > 0
    && canvas.height > 0;
}

function setDownloadButtonMode(isExporting) {
  const button = abstractElements.downloadButton;
  if (button.dataset.exporting === String(isExporting)) return;
  button.dataset.exporting = String(isExporting);
  button.innerHTML = isExporting
    ? '<span>Cancel export</span>'
    : `${ABSTRACT_DOWNLOAD_ICON}<span>Download PNG</span>`;
}

function updateAbstractStatusAndActions() {
  const mode = abstractState.mode;
  const modeState = abstractState[mode];
  const exportState = abstractState.export;
  const hasData = hasModeData(mode);
  const isExporting = exportState.active && exportState.mode === mode;

  abstractElements.controlsFieldset.disabled = !hasData;
  setDownloadButtonMode(isExporting);
  abstractElements.downloadButton.disabled = isExporting ? false : !canDownloadMode(mode);

  const errorMessage = !modeState.rendering && !isExporting ? (modeState.error || exportState.error) : '';
  abstractElements.status.classList.toggle('is-error', Boolean(hasData && errorMessage));
  if (!hasData) {
    abstractElements.status.textContent = '';
  } else if (isExporting) {
    abstractElements.status.innerHTML = `<span class="loader" aria-hidden="true"></span><span>Rendering ${exportState.label}...</span>`;
  } else if (modeState.rendering) {
    abstractElements.status.innerHTML = '<span class="loader" aria-hidden="true"></span><span>Generating...</span>';
  } else if (errorMessage) {
    abstractElements.status.textContent = errorMessage;
  } else {
    abstractElements.status.textContent = '';
  }
}

function updateAbstractView() {
  const mode = abstractState.mode;
  const hasData = hasModeData(mode);
  const isRestoredWithoutImage = mode === 'image' && !hasData && hasModeData('palette');

  abstractElements.modeTabs.forEach(tab => {
    const isSelected = tab.dataset.abstractMode === mode;
    tab.classList.toggle('selected', isSelected);
    tab.setAttribute('aria-selected', String(isSelected));
    tab.tabIndex = isSelected ? 0 : -1;
  });

  abstractElements.palettePanel.hidden = mode !== 'palette';
  abstractElements.imagePanel.hidden = mode !== 'image';
  abstractElements.changeImageButton.hidden = !hasModeData('image');

  abstractElements.dropZone.hidden = hasData;
  abstractElements.emptyNote.hidden = !isRestoredWithoutImage;
  abstractElements.canvasFrame.hidden = !hasData;
  abstractElements.paletteCanvas.hidden = !hasData || mode !== 'palette';
  abstractElements.imageCanvas.hidden = !hasData || mode !== 'image';

  renderPaletteStrip();
  renderBackgroundControls();
  renderImageSummary();
  populateExportSizeOptions(mode);
  updateExportHint();
  updateAbstractStatusAndActions();
}

function scheduleModeRender(mode) {
  clearDebounceTimer(mode);
  const modeState = abstractState[mode];
  if (abstractState.page !== 'abstract' || abstractState.mode !== mode || !hasModeData(mode)) return;
  modeState.debounceTimer = window.setTimeout(() => {
    modeState.debounceTimer = null;
    if (abstractState.page !== 'abstract' || abstractState.mode !== mode || !hasModeData(mode)) return;
    if (modeState.seedInputInvalid) return;
    startModeRender(mode);
  }, ABSTRACT_DEBOUNCE_MS);
}

async function startModeRender(mode) {
  if (abstractState.page !== 'abstract' || !hasModeData(mode)) return;
  const modeState = abstractState[mode];
  const canvas = getModeCanvas(mode);

  if (abstractState.export.mode === mode) {
    cancelActiveExport(true);
  } else if (abstractState.mode === mode) {
    abstractState.export.error = '';
  }

  abortModeRender(mode);

  const token = modeState.renderToken;
  const controller = new AbortController();
  modeState.abortController = controller;
  modeState.rendering = true;
  modeState.error = '';

  const seed = modeState.seed;
  const style = mode === 'palette' ? modeState.style : null;
  const previewSize = getModePreviewSize(mode);
  const renderKey = getModeRenderKey(mode);
  modeState.inFlightKey = renderKey;

  let renderParams;
  if (mode === 'image') {
    renderParams = {
      image: state.image,
      distortion: modeState.distortion,
      flow: modeState.flow,
      smoothness: modeState.smoothness,
      detail: modeState.detail,
      seed
    };
  } else {
    const colors = getEnginePaletteColors().map(({ red, green, blue, hex }) => ({ red, green, blue, hex }));
    const background = getEffectiveBackgroundIndex(style, colors);
    renderParams = {
      style,
      colors,
      complexity: modeState.complexity,
      distortion: modeState.distortion,
      flow: modeState.flow,
      seed,
      background
    };
  }

  updateAbstractStatusAndActions();

  try {
    if (!window.AbstractEngine) {
      throw new Error('AbstractEngine is not available.');
    }

    const sizeOptions = previewSize ? { width: previewSize.width, height: previewSize.height } : {};
    let rendered;
    if (mode === 'image') {
      const targetSize = previewSize || scaleToLongSide(
        state.image.naturalWidth,
        state.image.naturalHeight,
        ABSTRACT_IMAGE_PREVIEW_LONG_SIDE
      );
      const targetWidth = targetSize ? targetSize.width : state.image.naturalWidth;
      const targetHeight = targetSize ? targetSize.height : state.image.naturalHeight;
      rendered = await window.AbstractEngine.renderImage({
        canvas,
        ...renderParams,
        image: getImageModeSource(renderParams.image, targetWidth, targetHeight),
        ...sizeOptions,
        signal: controller.signal
      });
    } else {
      rendered = await window.AbstractEngine.renderPalette({
        canvas,
        ...renderParams,
        ...sizeOptions,
        signal: controller.signal
      });
    }

    if (token !== modeState.renderToken || controller.signal.aborted) return;

    modeState.abortController = null;
    modeState.rendering = false;
    modeState.inFlightKey = null;

    if (rendered) {
      modeState.hasArtwork = true;
      modeState.renderedSeed = seed;
      if (mode === 'palette') modeState.renderedStyle = style;
      modeState.renderedKey = renderKey;
      modeState.renderedParams = renderParams;
      modeState.outdated = getModeRenderKey(mode) !== renderKey;
      modeState.error = '';
    }
  } catch {
    if (token !== modeState.renderToken || controller.signal.aborted) return;
    modeState.abortController = null;
    modeState.rendering = false;
    modeState.inFlightKey = null;
    modeState.error = 'Could not generate artwork. Try adjusting settings or generating again.';
  }

  if (abstractState.mode === mode) {
    updateAbstractStatusAndActions();
  }
}

function maybeRenderActiveMode() {
  if (abstractState.page !== 'abstract') return;
  const mode = abstractState.mode;
  const modeState = abstractState[mode];
  if (!hasModeData(mode) || modeState.seedInputInvalid) return;
  const currentKey = getModeRenderKey(mode);
  if (modeState.rendering) {
    if (modeState.inFlightKey === currentKey) return;
    startModeRender(mode);
    return;
  }
  if (!modeState.hasArtwork || modeState.outdated || currentKey !== modeState.renderedKey) {
    startModeRender(mode);
  }
}

function setActivePage(page) {
  const nextPage = page === 'abstract' ? 'abstract' : 'palette';
  const changed = abstractState.page !== nextPage;
  abstractState.page = nextPage;

  abstractElements.palettePage.hidden = nextPage !== 'palette';
  abstractElements.abstractPage.hidden = nextPage !== 'abstract';

  abstractElements.navLinks.forEach(link => {
    const isActive = link.dataset.page === nextPage;
    if (isActive) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  });

  if (nextPage !== 'abstract') {
    cancelActiveExport(true);
    clearDebounceTimer('palette');
    clearDebounceTimer('image');
    return;
  }

  updateAbstractView();
  if (changed || !abstractState[abstractState.mode].hasArtwork || abstractState[abstractState.mode].outdated) {
    maybeRenderActiveMode();
  }
}

function setActiveMode(mode) {
  const nextMode = mode === 'image' ? 'image' : 'palette';
  if (abstractState.mode === nextMode) return;
  cancelActiveExport(true);
  clearDebounceTimer(abstractState.mode);
  abstractState.mode = nextMode;
  updateAbstractView();
  maybeRenderActiveMode();
}

function handlePalexChange() {
  const nextPaletteKey = getPaletteDataKey();
  const hasPalette = hasModeData('palette');
  const hasImage = hasModeData('image');

  if (!hasPalette) {
    abstractState.palette.lastDataKey = '';
    abstractState.palette.background = null;
    clearModeArtwork('palette');
  } else if (nextPaletteKey !== abstractState.palette.lastDataKey) {
    if (abstractState.export.mode === 'palette') cancelActiveExport(true);
    abstractState.palette.lastDataKey = nextPaletteKey;
    if (abstractState.palette.background !== null
      && !getEnginePaletteColors().some(color => color.hex === abstractState.palette.background)) {
      abstractState.palette.background = null;
    }
    abstractState.palette.outdated = true;
    abstractState.palette.error = '';
    abortModeRender('palette');
  }

  if (!hasImage) {
    abstractState.imageRef = null;
    cachedImageModeSource = null;
    clearModeArtwork('image');
  } else if (state.image !== abstractState.imageRef) {
    if (abstractState.export.mode === 'image') cancelActiveExport(true);
    cachedImageModeSource = null;
    abstractState.imageRef = state.image;
    abstractState.imageRefId += 1;
    abstractState.image.outdated = true;
    abstractState.image.error = '';
    abortModeRender('image');
  }

  if (abstractState.page === 'abstract') {
    updateAbstractView();
    maybeRenderActiveMode();
  }
}

function syncModeAfterSettingChange(mode, scheduleIfOutdated = true) {
  const modeState = abstractState[mode];
  const currentKey = getModeRenderKey(mode);
  const isUpToDate = modeState.hasArtwork && !modeState.seedInputInvalid && currentKey === modeState.renderedKey;
  modeState.outdated = !isUpToDate;

  if (!isUpToDate && abstractState.export.mode === mode) {
    cancelActiveExport(true);
  }

  if (isUpToDate) {
    modeState.error = '';
    abortModeRender(mode);
  } else if (modeState.rendering && modeState.inFlightKey === currentKey) {
    clearDebounceTimer(mode);
  } else if (scheduleIfOutdated) {
    scheduleModeRender(mode);
  }

  updateAbstractStatusAndActions();
}

function commitPaletteSelectionChange() {
  syncModeAfterSettingChange('palette', false);

  const modeState = abstractState.palette;
  if (!modeState.outdated || modeState.seedInputInvalid) return;
  if (abstractState.page !== 'abstract' || abstractState.mode !== 'palette' || !hasModeData('palette')) return;
  if (modeState.rendering && modeState.inFlightKey === getModeRenderKey('palette')) return;
  startModeRender('palette');
}

function setPaletteStyle(nextStyle) {
  if (abstractState.palette.style === nextStyle) return;
  if (!getAvailableStyles().some(entry => entry.id === nextStyle)) return;
  abstractState.palette.style = nextStyle;
  syncStyleButtons();
  commitPaletteSelectionChange();
}

function setPaletteBackground(nextHex) {
  const normalizedHex = nextHex === null ? null : String(nextHex);
  if (normalizedHex !== null && !getEnginePaletteColors().some(color => color.hex === normalizedHex)) return;
  if (abstractState.palette.background === normalizedHex) return;
  abstractState.palette.background = normalizedHex;
  syncBackgroundSelection();
  commitPaletteSelectionChange();
}

function bindSlider(mode, key, input, output) {
  input.addEventListener('input', () => {
    const value = clampAbstractInteger(input.value, 0, 100, abstractState[mode][key]);
    abstractState[mode][key] = value;
    output.textContent = String(value);
    syncModeAfterSettingChange(mode, true);
  });
}

function normalizeSeedInput(mode) {
  const modeState = abstractState[mode];
  const input = getModeSeedInput(mode);
  const raw = input.value.trim();

  if (raw === '' || input.validity.badInput || !Number.isFinite(Number(raw))) {
    modeState.seed = clampAbstractInteger(modeState.seed, 0, ABSTRACT_MAX_SEED, 0);
  } else {
    modeState.seed = clampAbstractInteger(raw, 0, ABSTRACT_MAX_SEED, modeState.seed);
  }

  modeState.seedInputInvalid = false;
  input.value = String(modeState.seed);
  syncModeAfterSettingChange(mode, false);
}

function bindSeedInput(mode) {
  const input = getModeSeedInput(mode);

  input.addEventListener('input', () => {
    const modeState = abstractState[mode];
    const raw = input.value.trim();

    if (raw === '' || input.validity.badInput || !Number.isFinite(Number(raw))) {
      modeState.seedInputInvalid = true;
      if (abstractState.export.mode === mode) cancelActiveExport(true);
      clearDebounceTimer(mode);
      updateAbstractStatusAndActions();
      return;
    }

    modeState.seedInputInvalid = false;
    modeState.seed = clampAbstractInteger(raw, 0, ABSTRACT_MAX_SEED, modeState.seed);
    syncModeAfterSettingChange(mode, true);
  });

  const handleNormalize = () => {
    const modeState = abstractState[mode];
    normalizeSeedInput(mode);
    if (modeState.outdated && !modeState.debounceTimer) {
      if (!modeState.rendering || modeState.inFlightKey !== getModeRenderKey(mode)) {
        scheduleModeRender(mode);
      }
    }
  };

  input.addEventListener('change', handleNormalize);
  input.addEventListener('blur', handleNormalize);
}

function applyRandomSeed(mode, immediate) {
  const modeState = abstractState[mode];
  const input = getModeSeedInput(mode);
  const nextSeed = createRandomSeed(modeState.seed);
  if (abstractState.export.mode === mode) cancelActiveExport(true);
  modeState.seed = nextSeed;
  modeState.seedInputInvalid = false;
  input.value = String(nextSeed);
  modeState.outdated = true;
  updateAbstractStatusAndActions();

  if (!hasModeData(mode) || abstractState.page !== 'abstract' || abstractState.mode !== mode) return;
  if (immediate) {
    startModeRender(mode);
  } else {
    scheduleModeRender(mode);
  }
}

function handleExportSizeChange() {
  const mode = abstractState.mode;
  const previousKey = getModeRenderKey(mode);
  abstractState[mode].exportSize = abstractElements.exportSize.value;
  cancelActiveExport(true);
  updateExportHint();

  const nextKey = getModeRenderKey(mode);
  if (previousKey === nextKey) {
    updateAbstractStatusAndActions();
    return;
  }

  syncModeAfterSettingChange(mode, false);
  const modeState = abstractState[mode];
  if (!modeState.outdated || modeState.seedInputInvalid) return;
  if (abstractState.page !== 'abstract' || abstractState.mode !== mode || !hasModeData(mode)) return;
  if (modeState.rendering && modeState.inFlightKey === nextKey) return;
  startModeRender(mode);
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(blob => resolve(blob), 'image/png');
    } catch (error) {
      reject(error);
    }
  });
}

function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

function getExportFilename(mode, option, exportSize) {
  const seed = abstractState[mode].renderedSeed;
  const prefix = mode === 'image' ? 'palex-image' : `palex-${abstractState.palette.renderedStyle}`;
  if (option.isPreview || !exportSize) {
    return `${prefix}-${seed}.png`;
  }
  return `${prefix}-${seed}-${exportSize.width}x${exportSize.height}.png`;
}

async function downloadCurrentArtwork() {
  const mode = abstractState.mode;
  if (!canDownloadMode(mode)) return;

  const canvas = getModeCanvas(mode);
  const option = getSelectedExportOption(mode);
  const exportSize = getModeExportSize(mode);
  const filename = getExportFilename(mode, option, exportSize);
  const exportState = abstractState.export;

  if (!exportSize || (exportSize.width === canvas.width && exportSize.height === canvas.height)) {
    cancelActiveExport(true);
    const token = exportState.token;
    const controller = new AbortController();
    exportState.mode = mode;
    exportState.abortController = controller;
    updateAbstractStatusAndActions();

    try {
      const blob = await canvasToBlob(canvas);
      if (token !== exportState.token || controller.signal.aborted) return;
      if (!blob) throw new Error('Canvas export returned empty blob.');
      triggerBlobDownload(blob, filename);
    } catch {
      if (token !== exportState.token || controller.signal.aborted) return;
      exportState.error = ABSTRACT_EXPORT_ERROR_MESSAGE;
      if (abstractState.mode === mode && abstractState.page === 'abstract') {
        updateAbstractStatusAndActions();
      }
    } finally {
      if (token === exportState.token) {
        exportState.abortController = null;
        exportState.mode = null;
      }
    }
    return;
  }

  const renderParams = abstractState[mode].renderedParams;
  if (!renderParams) return;

  cancelActiveExport(true);
  const token = exportState.token;
  const controller = new AbortController();
  exportState.active = true;
  exportState.mode = mode;
  exportState.abortController = controller;
  exportState.label = formatDimensions(exportSize.width, exportSize.height);
  updateAbstractStatusAndActions();

  const detachedCanvas = document.createElement('canvas');
  try {
    if (!window.AbstractEngine) {
      throw new Error('AbstractEngine is not available.');
    }

    let rendered;
    if (mode === 'image') {
      rendered = await window.AbstractEngine.renderImage({
        canvas: detachedCanvas,
        ...renderParams,
        image: getImageModeSource(renderParams.image, exportSize.width, exportSize.height),
        width: exportSize.width,
        height: exportSize.height,
        signal: controller.signal
      });
    } else {
      rendered = await window.AbstractEngine.renderPalette({
        canvas: detachedCanvas,
        ...renderParams,
        width: exportSize.width,
        height: exportSize.height,
        signal: controller.signal
      });
    }

    if (!rendered || token !== exportState.token || controller.signal.aborted) return;

    const blob = await canvasToBlob(detachedCanvas);
    if (token !== exportState.token || controller.signal.aborted) return;
    if (!blob) throw new Error('Canvas export returned empty blob.');

    triggerBlobDownload(blob, filename);
  } catch {
    if (token !== exportState.token || controller.signal.aborted) return;
    exportState.error = ABSTRACT_EXPORT_ERROR_MESSAGE;
  } finally {
    detachedCanvas.width = 0;
    detachedCanvas.height = 0;
    if (token === exportState.token) {
      exportState.abortController = null;
      exportState.active = false;
      exportState.mode = null;
      exportState.label = '';
      if (abstractState.mode === mode && abstractState.page === 'abstract') {
        updateAbstractStatusAndActions();
      }
    }
  }
}

function handleDownloadButtonClick() {
  if (abstractState.export.active && abstractState.export.mode === abstractState.mode) {
    cancelActiveExport(true);
    updateAbstractStatusAndActions();
    return;
  }
  downloadCurrentArtwork();
}

function openAbstractFilePicker() {
  abstractElements.fileInput.value = '';
  abstractElements.fileInput.click();
}

abstractElements.modeTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => setActiveMode(tab.dataset.abstractMode));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = abstractElements.modeTabs;
    let nextIndex = index;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
    if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = tabs.length - 1;
    tabs[nextIndex].focus();
    setActiveMode(tabs[nextIndex].dataset.abstractMode);
  });
});

abstractElements.changeImageButton.addEventListener('click', openAbstractFilePicker);
abstractElements.dropZone.addEventListener('click', openAbstractFilePicker);
abstractElements.dropZone.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    openAbstractFilePicker();
  }
});
abstractElements.fileInput.addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  handleFile(file);
});

['dragenter', 'dragover'].forEach(eventName => abstractElements.dropZone.addEventListener(eventName, event => {
  event.preventDefault();
  abstractElements.dropZone.classList.add('dragging');
}));
['dragleave', 'drop'].forEach(eventName => abstractElements.dropZone.addEventListener(eventName, event => {
  event.preventDefault();
  abstractElements.dropZone.classList.remove('dragging');
}));
abstractElements.dropZone.addEventListener('drop', event => handleFile(event.dataTransfer.files[0]));

bindSlider('palette', 'complexity', abstractElements.complexity, abstractElements.complexityValue);
bindSlider('palette', 'distortion', abstractElements.paletteDistortion, abstractElements.paletteDistortionValue);
bindSlider('palette', 'flow', abstractElements.paletteFlow, abstractElements.paletteFlowValue);
bindSlider('image', 'distortion', abstractElements.imageDistortion, abstractElements.imageDistortionValue);
bindSlider('image', 'flow', abstractElements.imageFlow, abstractElements.imageFlowValue);
bindSlider('image', 'smoothness', abstractElements.imageSmoothness, abstractElements.imageSmoothnessValue);
bindSlider('image', 'detail', abstractElements.imageDetail, abstractElements.imageDetailValue);

bindSeedInput('palette');
bindSeedInput('image');

abstractElements.randomSeedButtons.forEach(button => {
  button.addEventListener('click', () => applyRandomSeed(button.dataset.randomSeed, false));
});

abstractElements.generateButton.addEventListener('click', () => {
  const mode = abstractState.mode;
  normalizeSeedInput(mode);
  if (hasModeData(mode)) startModeRender(mode);
});

abstractElements.regenerateButton.addEventListener('click', () => {
  applyRandomSeed(abstractState.mode, true);
});

abstractElements.exportSize.addEventListener('change', handleExportSizeChange);
abstractElements.downloadButton.addEventListener('click', handleDownloadButtonClick);

document.addEventListener('palex:change', handlePalexChange);
window.addEventListener('hashchange', () => setActivePage(getPageFromHash()));

renderStyleButtons();
syncControlsFromState();
if (hasModeData('palette')) abstractState.palette.lastDataKey = getPaletteDataKey();
if (hasModeData('image')) {
  abstractState.imageRef = state.image;
  abstractState.imageRefId = 1;
}
setActivePage(getPageFromHash());
