(() => {
  'use strict';

  const BOARD_COLOR = { red: 32, green: 49, blue: 47 };
  const PAPER_COLOR = { red: 243, green: 239, blue: 228 };
  const FALLBACK_PAINT_1 = '#d9a24e';
  const FALLBACK_PAINT_2 = '#c24a35';

  /* ========================================================================
     A) Gliding Thumb for Segmented Groups
     ======================================================================== */

  const GLIDE_SELECTOR = [
    '.site-nav',
    '.count-control',
    '.algorithm-control',
    '.preview-style-control',
    '.gradient-segmented',
    '.direction-control',
    '.abstract-mode-tabs',
    '#abstractStyleGroup'
  ].join(', ');

  const activeItemSelector = [
    ':scope > .selected',
    ':scope > [aria-pressed="true"]',
    ':scope > [aria-selected="true"]',
    ':scope > [aria-current="page"]'
  ].join(', ');

  const glideInstances = [];

  function initGlidingThumb(container) {
    if (!container || container.dataset.glideInit === 'true') return;
    container.dataset.glideInit = 'true';

    const thumb = document.createElement('span');
    thumb.className = 'glide-thumb is-instant';
    thumb.setAttribute('aria-hidden', 'true');
    container.insertBefore(thumb, container.firstChild);

    let hasMeasured = false;
    let rafId = 0;

    function observeContainer() {
      mutationObserver.observe(container, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['class', 'aria-pressed', 'aria-selected', 'aria-current']
      });
    }

    function ensureThumb() {
      if (thumb.parentNode !== container) {
        mutationObserver.disconnect();
        container.insertBefore(thumb, container.firstChild);
        observeContainer();
      }
    }

    function place(instant) {
      ensureThumb();
      const active = container.querySelector(activeItemSelector);
      const containerRect = container.getBoundingClientRect();

      if (!active || containerRect.width === 0 || containerRect.height === 0) {
        thumb.classList.remove('is-visible');
        hasMeasured = false;
        return;
      }

      const activeRect = active.getBoundingClientRect();
      if (activeRect.width === 0 || activeRect.height === 0) {
        thumb.classList.remove('is-visible');
        hasMeasured = false;
        return;
      }

      const x = activeRect.left - containerRect.left - container.clientLeft;
      const y = activeRect.top - containerRect.top - container.clientTop;
      const shouldBeInstant = instant || !hasMeasured;

      if (shouldBeInstant) {
        thumb.classList.add('is-instant');
      } else {
        thumb.classList.remove('is-instant');
      }

      thumb.style.width = `${activeRect.width}px`;
      thumb.style.height = `${activeRect.height}px`;
      thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      thumb.classList.add('is-visible');
      container.classList.add('has-glide-thumb');

      if (shouldBeInstant) {
        // Force style flush so subsequent moves animate cleanly.
        void thumb.offsetWidth;
        thumb.classList.remove('is-instant');
      }

      hasMeasured = true;
    }

    function schedulePlace(instant) {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        place(instant);
      });
    }

    const mutationObserver = new MutationObserver(() => {
      schedulePlace(false);
    });

    observeContainer();

    if (typeof ResizeObserver === 'function') {
      const resizeObserver = new ResizeObserver(() => {
        schedulePlace(!hasMeasured);
      });
      resizeObserver.observe(container);
    }

    place(true);
    glideInstances.push({ place, schedulePlace });
  }

  function initAllGlidingThumbs() {
    document.querySelectorAll(GLIDE_SELECTOR).forEach(initGlidingThumb);
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      glideInstances.forEach(instance => instance.place(true));
    });
  }

  window.addEventListener('resize', () => {
    glideInstances.forEach(instance => instance.schedulePlace(true));
  });

  /* ========================================================================
     B) Painted Sliders
     ======================================================================== */

  const sliderEntries = [];

  function syncSlider(slider, input) {
    const min = input.min === '' ? 0 : Number(input.min);
    const max = input.max === '' ? 100 : Number(input.max);
    const value = Number(input.value);
    const ratio = max === min ? 0 : Math.min(1, Math.max(0, (value - min) / (max - min)));
    slider.style.setProperty('--value', String(ratio));
  }

  function initSliders() {
    document.querySelectorAll('.slider').forEach(slider => {
      const input = slider.querySelector('input[type="range"]');
      if (!input) return;

      const row = slider.closest('.abstract-slider-row');
      let pointerDown = false;

      slider.classList.add('is-instant');
      syncSlider(slider, input);
      window.requestAnimationFrame(() => {
        slider.classList.remove('is-instant');
      });

      const handlePointerUp = () => {
        if (!pointerDown) return;
        pointerDown = false;
        slider.classList.remove('is-active', 'is-dragging');
        if (row) row.classList.remove('is-active');
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerUp);
        window.removeEventListener('pointermove', handlePointerMove);
      };

      const handlePointerMove = () => {
        if (pointerDown) {
          slider.classList.add('is-dragging');
        }
      };

      input.addEventListener('pointerdown', () => {
        if (input.disabled || input.closest('fieldset:disabled')) return;
        pointerDown = true;
        slider.classList.add('is-active');
        if (row) row.classList.add('is-active');
        window.addEventListener('pointermove', handlePointerMove, { passive: true });
        window.addEventListener('pointerup', handlePointerUp);
        window.addEventListener('pointercancel', handlePointerUp);
      });

      input.addEventListener('input', () => syncSlider(slider, input));
      input.addEventListener('change', () => syncSlider(slider, input));

      sliderEntries.push({ slider, input });
    });
  }

  function syncAllSliders() {
    sliderEntries.forEach(({ slider, input }) => syncSlider(slider, input));
  }

  document.addEventListener('palex:sliders-sync', syncAllSliders);

  /* ========================================================================
     C) Palette Tint (--paint-1 and --paint-2 on :root)
     ======================================================================== */

  function parseHexColor(hex) {
    if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
    const raw = hex.slice(1);
    return {
      red: parseInt(raw.slice(0, 2), 16),
      green: parseInt(raw.slice(2, 4), 16),
      blue: parseInt(raw.slice(4, 6), 16)
    };
  }

  function toHex(color) {
    return `#${[color.red, color.green, color.blue]
      .map(value => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0'))
      .join('')}`;
  }

  function relativeLuminance(color) {
    const [r, g, b] = [color.red, color.green, color.blue].map(channel => {
      const normalized = channel / 255;
      return normalized <= 0.03928
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    });
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
  }

  function contrastRatio(first, second) {
    const l1 = relativeLuminance(first);
    const l2 = relativeLuminance(second);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
  }

  function colorDistance(first, second) {
    const redMean = (first.red + second.red) / 2;
    const dr = first.red - second.red;
    const dg = first.green - second.green;
    const db = first.blue - second.blue;
    return Math.sqrt(
      ((512 + redMean) * dr * dr) / 256 +
      4 * dg * dg +
      ((767 - redMean) * db * db) / 256
    );
  }

  function mixColors(first, second, amount) {
    return {
      red: Math.round(first.red + (second.red - first.red) * amount),
      green: Math.round(first.green + (second.green - first.green) * amount),
      blue: Math.round(first.blue + (second.blue - first.blue) * amount)
    };
  }

  function ensureBoardContrast(color, minContrast = 2.2) {
    if (contrastRatio(color, BOARD_COLOR) >= minContrast) return color;
    for (let step = 1; step <= 20; step += 1) {
      const candidate = mixColors(color, PAPER_COLOR, step / 20);
      if (contrastRatio(candidate, BOARD_COLOR) >= minContrast) return candidate;
    }
    return PAPER_COLOR;
  }

  function pickPaletteTints(rawColors) {
    if (!Array.isArray(rawColors) || !rawColors.length) {
      return [FALLBACK_PAINT_1, FALLBACK_PAINT_2];
    }

    const parsed = rawColors
      .map(entry => {
        if (!entry) return null;
        if (typeof entry === 'string') return parseHexColor(entry);
        if (Number.isFinite(entry.red) && Number.isFinite(entry.green) && Number.isFinite(entry.blue)) {
          return { red: entry.red, green: entry.green, blue: entry.blue };
        }
        return parseHexColor(entry.hex);
      })
      .filter(Boolean);

    if (!parsed.length) {
      return [FALLBACK_PAINT_1, FALLBACK_PAINT_2];
    }

    const readable = parsed.filter(color => contrastRatio(color, BOARD_COLOR) >= 2.2);
    const paint1 = readable[0] || ensureBoardContrast(parsed[0], 2.2);

    let paint2 = readable.find(color => colorDistance(color, paint1) >= 65) || null;

    if (!paint2) {
      const distinctRaw = parsed.find(color => colorDistance(color, paint1) >= 60);
      if (distinctRaw) {
        paint2 = ensureBoardContrast(distinctRaw, 2.2);
      }
    }

    if (!paint2) {
      const mostDifferent = [...parsed].sort(
        (first, second) => colorDistance(second, paint1) - colorDistance(first, paint1)
      )[0];
      if (mostDifferent && colorDistance(mostDifferent, paint1) >= 25) {
        paint2 = ensureBoardContrast(mostDifferent, 2.2);
      } else {
        paint2 = mixColors(paint1, PAPER_COLOR, 0.45);
      }
    }

    return [toHex(paint1), toHex(paint2)];
  }

  function applyPaletteTints(colors) {
    const [paint1, paint2] = pickPaletteTints(colors);
    document.documentElement.style.setProperty('--paint-1', paint1);
    document.documentElement.style.setProperty('--paint-2', paint2);
  }

  document.addEventListener('palex:change', event => {
    const colors = event && event.detail && Array.isArray(event.detail.colors)
      ? event.detail.colors
      : [];
    applyPaletteTints(colors);
  });

  /* ========================================================================
     Boot
     ======================================================================== */

  initAllGlidingThumbs();
  initSliders();
  applyPaletteTints([]);
})();
