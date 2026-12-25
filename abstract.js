const ABSTRACT_DEBOUNCE_MS = 250;
const ABSTRACT_MAX_SEED = 999999;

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
    inFlightKey: null,
    lastDataKey: '',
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
    inFlightKey: null,
    renderToken: 0,
    abortController: null,
    debounceTimer: null
  }
};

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
  downloadButton: document.querySelector('#abstractDownloadButton')
};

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

function getPaletteDataKey() {
  if (!Array.isArray(state.colors) || !state.colors.length) return '';
  return state.colors.map(color => `${color.red},${color.green},${color.blue},${color.hex}`).join('|');
}

function getModeRenderKey(mode) {
  const modeState = abstractState[mode];
  if (mode === 'image') {
    return `${abstractState.imageRefId}::${modeState.distortion}|${modeState.flow}|${modeState.smoothness}|${modeState.detail}|${modeState.seed}`;
  }
  return `${getPaletteDataKey()}::${modeState.style}|${modeState.complexity}|${modeState.distortion}|${modeState.flow}|${modeState.seed}`;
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
  abortModeRender(mode);
  modeState.hasArtwork = false;
  modeState.outdated = true;
  modeState.error = '';
  modeState.renderedSeed = null;
  if (mode === 'palette') modeState.renderedStyle = null;
  modeState.renderedKey = null;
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
}

function renderPaletteStrip() {
  if (!hasModeData('palette')) {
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
    abstractElements.imageName.textContent = 'No image loaded';
    return;
  }
  const source = state.imageUrl || state.image.src || '';
  if (source) {
    abstractElements.imageThumb.src = source;
    abstractElements.imageThumb.alt = state.imageName ? `${state.imageName} thumbnail` : 'Uploaded image thumbnail';
    abstractElements.imageThumb.hidden = false;
  } else {
    abstractElements.imageThumb.removeAttribute('src');
    abstractElements.imageThumb.alt = '';
    abstractElements.imageThumb.hidden = true;
  }
  abstractElements.imageName.textContent = state.imageName || 'Uploaded image';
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
    && (mode !== 'palette' || modeState.renderedStyle !== null)
    && canvas.width > 0
    && canvas.height > 0;
}

function updateAbstractStatusAndActions() {
  const mode = abstractState.mode;
  const modeState = abstractState[mode];
  const hasData = hasModeData(mode);

  abstractElements.controlsFieldset.disabled = !hasData;
  abstractElements.downloadButton.disabled = !canDownloadMode(mode);

  abstractElements.status.classList.toggle('is-error', Boolean(hasData && !modeState.rendering && modeState.error));
  if (!hasData) {
    abstractElements.status.textContent = '';
  } else if (modeState.rendering) {
    abstractElements.status.innerHTML = '<span class="loader" aria-hidden="true"></span><span>Generating...</span>';
  } else if (modeState.error) {
    abstractElements.status.textContent = modeState.error;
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
  renderImageSummary();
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

  abortModeRender(mode);

  const token = modeState.renderToken;
  const controller = new AbortController();
  modeState.abortController = controller;
  modeState.rendering = true;
  modeState.error = '';

  const seed = modeState.seed;
  const style = mode === 'palette' ? modeState.style : null;
  const renderKey = getModeRenderKey(mode);
  modeState.inFlightKey = renderKey;

  updateAbstractStatusAndActions();

  try {
    if (!window.AbstractEngine) {
      throw new Error('AbstractEngine is not available.');
    }

    let rendered;
    if (mode === 'image') {
      rendered = await window.AbstractEngine.renderImage({
        canvas,
        image: state.image,
        distortion: modeState.distortion,
        flow: modeState.flow,
        smoothness: modeState.smoothness,
        detail: modeState.detail,
        seed,
        signal: controller.signal
      });
    } else {
      const colors = state.colors.slice(0, 12).map(({ red, green, blue, hex }) => ({ red, green, blue, hex }));
      rendered = await window.AbstractEngine.renderPalette({
        canvas,
        style,
        colors,
        complexity: modeState.complexity,
        distortion: modeState.distortion,
        flow: modeState.flow,
        seed,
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
  clearDebounceTimer(abstractState.mode);
  abstractState.mode = nextMode;
  updateAbstractView();
  maybeRenderActiveMode();
}

function handleColorifyChange() {
  const nextPaletteKey = getPaletteDataKey();
  const hasPalette = hasModeData('palette');
  const hasImage = hasModeData('image');

  if (!hasPalette) {
    abstractState.palette.lastDataKey = '';
    clearModeArtwork('palette');
  } else if (nextPaletteKey !== abstractState.palette.lastDataKey) {
    abstractState.palette.lastDataKey = nextPaletteKey;
    abstractState.palette.outdated = true;
    abstractState.palette.error = '';
    abortModeRender('palette');
  }

  if (!hasImage) {
    abstractState.imageRef = null;
    clearModeArtwork('image');
  } else if (state.image !== abstractState.imageRef) {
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

function setPaletteStyle(nextStyle) {
  if (abstractState.palette.style === nextStyle) return;
  if (!getAvailableStyles().some(entry => entry.id === nextStyle)) return;
  abstractState.palette.style = nextStyle;
  syncStyleButtons();
  syncModeAfterSettingChange('palette', false);

  const modeState = abstractState.palette;
  if (!modeState.outdated || modeState.seedInputInvalid) return;
  if (abstractState.page !== 'abstract' || abstractState.mode !== 'palette' || !hasModeData('palette')) return;
  if (modeState.rendering && modeState.inFlightKey === getModeRenderKey('palette')) return;
  startModeRender('palette');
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

function downloadCurrentArtwork() {
  const mode = abstractState.mode;
  if (!canDownloadMode(mode)) return;

  const canvas = getModeCanvas(mode);
  const seed = abstractState[mode].renderedSeed;
  const prefix = mode === 'image' ? 'colorify-image' : `colorify-${abstractState.palette.renderedStyle}`;

  canvas.toBlob(blob => {
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `${prefix}-${seed}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  }, 'image/png');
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

abstractElements.downloadButton.addEventListener('click', downloadCurrentArtwork);

document.addEventListener('colorify:change', handleColorifyChange);
window.addEventListener('hashchange', () => setActivePage(getPageFromHash()));

renderStyleButtons();
syncControlsFromState();
if (hasModeData('palette')) abstractState.palette.lastDataKey = getPaletteDataKey();
if (hasModeData('image')) {
  abstractState.imageRef = state.image;
  abstractState.imageRefId = 1;
}
setActivePage(getPageFromHash());
