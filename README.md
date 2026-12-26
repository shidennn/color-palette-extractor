# Palex

[![Palex: a drawing of a red house by a lake with its five colors painted below it](share.png)](https://shidennn.github.io/palex/)

Palex gets the color palette out of a picture. Drop in a drawing or a photo, copy the colors as HEX, RGB, HSL or CSS variables, and carry on with your own work. You can also turn the palette into gradients and abstract art.

**[Open Palex](https://shidennn.github.io/palex/)**

Everything runs in the browser. Your pictures are not uploaded anywhere.

## Features

**Palette**

- 3, 5, 8 or 12 colors from a PNG, JPG or WEBP picture
- Three ways to pick them: Original (most common distinct colors), K-Means and Median Cut
- Click a color to copy it, or copy the whole palette as CSS variables
- Pixel art is detected automatically and gives the exact colors used in the picture (PNG works best)
- The last 20 palettes are saved in your browser

**Preview and gradient**

- See your palette on a sample dashboard, landing page or card
- Build linear or radial gradients from 2 or 3 colors, with presets and eight directions, and copy the CSS

**Abstract Art**

- Palette Mode draws new artwork from your colors in seven styles: Fluid, Flow, Gradient Waves, Nebula, Organic Blobs, Geometric and Marble
- Image Mode repaints your picture with flowing brush strokes
- Every artwork has a seed, so the same colors, settings and seed give the same result
- PNG export up to 4K, including desktop and phone wallpaper sizes

## Run it locally

There is nothing to install or build. Download the repository and open `index.html` in a browser. It works offline too.

```
git clone https://github.com/shidennn/palex.git
```

## Project structure

| File | What it does |
| --- | --- |
| `index.html` | Both pages, Palette and Abstract Art |
| `script.js` | Picture loading, color extraction, history, UI preview, gradients |
| `abstract.js` | Abstract Art controls and PNG export |
| `abstract-engine.js` | Drawing engine, Fluid style and Image Mode |
| `abstract-styles/` | The other six styles, one file each |
| `ui.js` | Sliders, animated switches, logo colors |
| `style.css`, `paint.css` | Layout and looks, font and brush shapes |

Written in plain HTML, CSS and JavaScript, with no frameworks or libraries.

## Credits

The typeface is [Bricolage Grotesque](https://github.com/ateliertriay/bricolage), used under the [SIL Open Font License](fonts/OFL.txt).
