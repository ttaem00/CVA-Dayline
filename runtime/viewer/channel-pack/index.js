const RAW_CHANNEL_PACK = globalThis.DAYLINE_CHANNEL_PACK ?? (await import('./pack-data.js')).default;

export const SKIN_PRESETS = Object.freeze({
  default: Object.freeze({
    id: 'default',
    label: '기본 웜 앰버',
    accentColor: '#9b4315',
    surfaceTint: '',
    intensity: 'subtle',
    defaultTheme: 'light',
    radius: 'balanced',
    density: 'comfortable',
    iconStyle: 'duotone',
    heroPattern: 'sunburst',
  }),
  'warm-amber': Object.freeze({
    id: 'warm-amber',
    label: '웜 앰버',
    accentColor: '#c96408',
    surfaceTint: '#f6d59e',
    intensity: 'subtle',
    defaultTheme: 'light',
    radius: 'balanced',
    density: 'comfortable',
    iconStyle: 'duotone',
    heroPattern: 'sunburst',
  }),
  'ocean-breeze': Object.freeze({
    id: 'ocean-breeze',
    label: '오션 브리즈',
    accentColor: '#0284c7',
    surfaceTint: '#c9e9fb',
    intensity: 'subtle',
    defaultTheme: 'light',
    radius: 'soft',
    density: 'comfortable',
    iconStyle: 'line',
    heroPattern: 'sparkles',
  }),
  'forest-mint': Object.freeze({
    id: 'forest-mint',
    label: '포레스트 민트',
    accentColor: '#059669',
    surfaceTint: '#ccefe2',
    intensity: 'subtle',
    defaultTheme: 'light',
    radius: 'soft',
    density: 'comfortable',
    iconStyle: 'soft-chip',
    heroPattern: 'notebook',
  }),
  'berry-rose': Object.freeze({
    id: 'berry-rose',
    label: '베리 로즈',
    accentColor: '#be185d',
    surfaceTint: '#f7d5e4',
    intensity: 'subtle',
    defaultTheme: 'light',
    radius: 'bubble',
    density: 'airy',
    iconStyle: 'soft-chip',
    heroPattern: 'sparkles',
  }),
  'violet-night': Object.freeze({
    id: 'violet-night',
    label: '바이올렛 나이트',
    accentColor: '#7c3aed',
    surfaceTint: '#d8cef9',
    intensity: 'subtle',
    defaultTheme: 'dark',
    radius: 'soft',
    density: 'comfortable',
    iconStyle: 'duotone',
    heroPattern: 'sparkles',
  }),
  'monochrome-ink': Object.freeze({
    id: 'monochrome-ink',
    label: '모노크롬 잉크',
    accentColor: '#334155',
    surfaceTint: '#dbe2ec',
    intensity: 'subtle',
    defaultTheme: 'light',
    radius: 'sharp',
    density: 'compact',
    iconStyle: 'line',
    heroPattern: 'minimal',
  }),
});

const SKIN_INTENSITIES = new Set(['subtle', 'vivid']);
const SKIN_DEFAULT_THEMES = new Set(['light', 'dark', 'system']);
const SKIN_RADII = new Set(['sharp', 'balanced', 'soft', 'bubble']);
const SKIN_DENSITIES = new Set(['compact', 'comfortable', 'airy']);
const SKIN_ICON_STYLES = new Set(['duotone', 'line', 'soft-chip']);
const SKIN_HERO_PATTERNS = new Set(['sunburst', 'sparkles', 'notebook', 'minimal']);

function normalizeHexColor(raw, fallback = '') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'none' || s === 'auto') return fallback;
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return fallback;
}

function hexToRgb(hex) {
  const h = normalizeHexColor(hex, '#808080').slice(1);
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex(r, g, b) {
  const c = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function mixRgb(rgbA, rgbB, weightB) {
  const t = Math.max(0, Math.min(1, weightB));
  return [
    rgbA[0] + (rgbB[0] - rgbA[0]) * t,
    rgbA[1] + (rgbB[1] - rgbA[1]) * t,
    rgbA[2] + (rgbB[2] - rgbA[2]) * t,
  ];
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  if (s === 0) {
    const v = l * 255;
    return [v, v, v];
  }
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    hue2rgb(p, q, h + 1 / 3) * 255,
    hue2rgb(p, q, h) * 255,
    hue2rgb(p, q, h - 1 / 3) * 255,
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex);
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function wcagContrastRatio(hexA, hexB) {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

function clampColorForContrast(baseHex, surfaces, { darken = true, minRatio = 4.65 } = {}) {
  const [h, s, origL] = rgbToHsl(...hexToRgb(baseHex));
  const sat = Math.min(0.88, Math.max(0.08, s));
  const worstRatio = (hex) => Math.min(...surfaces.map((bg) => wcagContrastRatio(hex, bg)));
  const startHex = rgbToHex(...hslToRgb(h, s, origL));
  if (worstRatio(startHex) >= minRatio) return startHex;
  let lo = darken ? 0.04 : origL;
  let hi = darken ? origL : 0.96;
  let best = darken ? '#111827' : '#f8fafc';
  for (let i = 0; i < 18; i += 1) {
    const mid = (lo + hi) / 2;
    const cand = rgbToHex(...hslToRgb(h, sat, mid));
    if (worstRatio(cand) >= minRatio) {
      best = cand;
      if (darken) lo = mid;
      else hi = mid;
    } else {
      if (darken) hi = mid;
      else lo = mid;
    }
  }
  return best;
}

export function normalizePackSkin(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const presetKey = typeof src.preset === 'string' && Object.hasOwn(SKIN_PRESETS, src.preset.trim().toLowerCase())
    ? src.preset.trim().toLowerCase()
    : 'default';
  const preset = SKIN_PRESETS[presetKey];
  const accentColor = normalizeHexColor(src.accentColor, preset.accentColor);
  const hasExplicitTint = src.surfaceTint !== undefined;
  const surfaceTint = hasExplicitTint
    ? normalizeHexColor(src.surfaceTint, '')
    : preset.surfaceTint;
  const intensity = SKIN_INTENSITIES.has(String(src.intensity || '').trim().toLowerCase())
    ? String(src.intensity).trim().toLowerCase()
    : preset.intensity;
  const defaultTheme = SKIN_DEFAULT_THEMES.has(String(src.defaultTheme || '').trim().toLowerCase())
    ? String(src.defaultTheme).trim().toLowerCase()
    : preset.defaultTheme;
  const radius = SKIN_RADII.has(String(src.radius || '').trim().toLowerCase())
    ? String(src.radius).trim().toLowerCase()
    : preset.radius;
  const density = SKIN_DENSITIES.has(String(src.density || '').trim().toLowerCase())
    ? String(src.density).trim().toLowerCase()
    : preset.density;
  const iconStyle = SKIN_ICON_STYLES.has(String(src.iconStyle || '').trim().toLowerCase())
    ? String(src.iconStyle).trim().toLowerCase()
    : preset.iconStyle;
  const heroPattern = SKIN_HERO_PATTERNS.has(String(src.heroPattern || '').trim().toLowerCase())
    ? String(src.heroPattern).trim().toLowerCase()
    : preset.heroPattern;
  return {
    version: 1,
    preset: presetKey,
    accentColor,
    surfaceTint,
    intensity,
    defaultTheme,
    radius,
    density,
    iconStyle,
    heroPattern,
    ...(src.managerLocked === true ? { managerLocked: true } : {}),
  };
}

export function isDefaultPackSkin(raw = null) {
  const s = normalizePackSkin(raw);
  const d = SKIN_PRESETS.default;
  return s.preset === 'default'
    && s.accentColor === d.accentColor
    && s.surfaceTint === d.surfaceTint
    && s.intensity === d.intensity
    && s.defaultTheme === d.defaultTheme
    && s.radius === d.radius
    && s.density === d.density
    && s.iconStyle === d.iconStyle
    && s.heroPattern === d.heroPattern;
}

export function resolveAccessibleSkinPalette(raw = null) {
  const skin = normalizePackSkin(raw);
  const accentRgb = hexToRgb(skin.accentColor);
  const tintRgb = skin.surfaceTint ? hexToRgb(skin.surfaceTint) : accentRgb;
  const isVivid = skin.intensity === 'vivid';

  // "subtle" (default) preserves the neutral warm-paper diary aesthetic (2~4% page/paper tint),
  // letting accentColor, tabs, badges, icons, radii, spacing, and pastel hero express identity.
  const pageLight = isVivid
    ? rgbToHex(...mixRgb([252, 251, 249], tintRgb, skin.surfaceTint ? 0.14 : 0.05))
    : rgbToHex(...mixRgb([250, 248, 243], tintRgb, skin.surfaceTint ? 0.035 : 0.025));
  const paperLight = isVivid
    ? rgbToHex(...mixRgb([255, 255, 255], tintRgb, skin.surfaceTint ? 0.05 : 0.02))
    : rgbToHex(...mixRgb([255, 254, 252], tintRgb, skin.surfaceTint ? 0.018 : 0.012));
  const softLight = isVivid
    ? rgbToHex(...mixRgb([244, 242, 239], tintRgb, skin.surfaceTint ? 0.24 : 0.11))
    : rgbToHex(...mixRgb([244, 241, 236], tintRgb, skin.surfaceTint ? 0.07 : 0.045));
  const lineLight = isVivid
    ? rgbToHex(...mixRgb([214, 209, 202], tintRgb, skin.surfaceTint ? 0.28 : 0.15))
    : rgbToHex(...mixRgb([216, 211, 203], tintRgb, skin.surfaceTint ? 0.11 : 0.07));
  const lineSoftLight = isVivid
    ? rgbToHex(...mixRgb([232, 228, 222], tintRgb, skin.surfaceTint ? 0.22 : 0.11))
    : rgbToHex(...mixRgb([233, 229, 222], tintRgb, skin.surfaceTint ? 0.08 : 0.05));

  const pageDark = isVivid
    ? rgbToHex(...mixRgb([18, 23, 33], tintRgb, skin.surfaceTint ? 0.09 : 0.05))
    : rgbToHex(...mixRgb([19, 23, 31], tintRgb, skin.surfaceTint ? 0.035 : 0.022));
  const paperDark = isVivid
    ? rgbToHex(...mixRgb([25, 33, 47], tintRgb, skin.surfaceTint ? 0.10 : 0.06))
    : rgbToHex(...mixRgb([26, 32, 43], tintRgb, skin.surfaceTint ? 0.04 : 0.028));
  const softDark = isVivid
    ? rgbToHex(...mixRgb([36, 46, 63], tintRgb, skin.surfaceTint ? 0.13 : 0.08))
    : rgbToHex(...mixRgb([36, 44, 58], tintRgb, skin.surfaceTint ? 0.06 : 0.04));
  const lineDark = isVivid
    ? rgbToHex(...mixRgb([54, 67, 86], tintRgb, skin.surfaceTint ? 0.14 : 0.08))
    : rgbToHex(...mixRgb([55, 65, 82], tintRgb, skin.surfaceTint ? 0.07 : 0.045));
  const lineSoftDark = isVivid
    ? rgbToHex(...mixRgb([43, 55, 72], tintRgb, skin.surfaceTint ? 0.12 : 0.06))
    : rgbToHex(...mixRgb([44, 53, 68], tintRgb, skin.surfaceTint ? 0.055 : 0.035));

  const accentTextLight = clampColorForContrast(skin.accentColor, [pageLight, paperLight, softLight], { darken: true, minRatio: 4.7 });
  const accentTextDark = clampColorForContrast(skin.accentColor, [pageDark, paperDark, softDark], { darken: false, minRatio: 4.7 });
  const accentTextLightRgb = hexToRgb(accentTextLight);
  const accentTextDarkRgb = hexToRgb(accentTextDark);

  const accentFillLight = skin.accentColor;
  const accentOnFillLight = wcagContrastRatio('#ffffff', accentFillLight) >= wcagContrastRatio('#18181b', accentFillLight) ? '#ffffff' : '#18181b';
  const accentFillDark = clampColorForContrast(skin.accentColor, [paperDark], { darken: false, minRatio: 4.5 });
  const accentOnFillDark = wcagContrastRatio('#141923', accentFillDark) >= wcagContrastRatio('#ffffff', accentFillDark) ? '#141923' : '#ffffff';

  const accentSoftLight = isVivid
    ? rgbToHex(...mixRgb([255, 255, 255], accentRgb, 0.16))
    : rgbToHex(...mixRgb([255, 254, 252], accentRgb, 0.11));
  const accentSoftDark = isVivid
    ? rgbToHex(...mixRgb(hexToRgb(paperDark), accentRgb, 0.24))
    : rgbToHex(...mixRgb(hexToRgb(paperDark), accentRgb, 0.18));

  const heroLightStart = isVivid
    ? rgbToHex(...mixRgb([255, 255, 255], tintRgb, skin.surfaceTint ? 0.34 : 0.18))
    : rgbToHex(...mixRgb([255, 254, 252], tintRgb, skin.surfaceTint ? 0.14 : 0.09));
  const heroLightMid = isVivid
    ? rgbToHex(...mixRgb([255, 255, 255], accentRgb, 0.20))
    : rgbToHex(...mixRgb([255, 254, 252], accentRgb, 0.09));
  const heroLightEnd = isVivid
    ? rgbToHex(...mixRgb([255, 255, 255], accentRgb, 0.34))
    : rgbToHex(...mixRgb([255, 254, 252], accentRgb, 0.16));
  const heroDarkStart = isVivid
    ? rgbToHex(...mixRgb([20, 28, 42], accentRgb, 0.18))
    : rgbToHex(...mixRgb([20, 26, 36], accentRgb, 0.11));
  const heroDarkMid = isVivid
    ? rgbToHex(...mixRgb([28, 37, 54], tintRgb, 0.14))
    : rgbToHex(...mixRgb([26, 33, 45], tintRgb, 0.08));
  const heroDarkEnd = isVivid
    ? rgbToHex(...mixRgb([18, 25, 38], accentRgb, 0.24))
    : rgbToHex(...mixRgb([19, 24, 34], accentRgb, 0.14));

  const heroInkLight = wcagContrastRatio('#1f2329', heroLightMid) >= 4.5 ? '#1f2329' : '#111827';
  const heroInkSoftLight = clampColorForContrast('#444b55', [heroLightStart, heroLightMid, heroLightEnd], { darken: true, minRatio: 4.6 });

  const heroWaveLight = isVivid
    ? rgbToHex(...mixRgb([255, 255, 255], accentRgb, 0.24))
    : rgbToHex(...mixRgb([255, 254, 252], accentRgb, 0.14));
  const heroCloudLight = isVivid
    ? rgbToHex(...mixRgb([255, 255, 255], tintRgb, skin.surfaceTint ? 0.18 : 0.08))
    : rgbToHex(...mixRgb([255, 254, 252], tintRgb, skin.surfaceTint ? 0.08 : 0.05));
  const heroWaveDark = isVivid
    ? rgbToHex(...mixRgb(hexToRgb(paperDark), accentRgb, 0.28))
    : rgbToHex(...mixRgb(hexToRgb(paperDark), accentRgb, 0.16));
  const heroCloudDark = isVivid
    ? rgbToHex(...mixRgb(hexToRgb(softDark), tintRgb, 0.18))
    : rgbToHex(...mixRgb(hexToRgb(softDark), tintRgb, 0.10));

  const pageLightRgb = hexToRgb(pageLight);
  const paperDarkRgb = hexToRgb(paperDark);
  const heatLight = [0.18, 0.38, 0.64, 0.90].map((w) => rgbToHex(...mixRgb(pageLightRgb, hexToRgb(accentFillLight), w)));
  const heatDark = [0.22, 0.42, 0.68, 0.92].map((w) => rgbToHex(...mixRgb(paperDarkRgb, hexToRgb(accentFillDark), w)));

  const radiusMap = {
    sharp: { card: '8px', chip: '4px', btn: '5px', hero: '10px', modal: '10px' },
    balanced: { card: '16px', chip: '8px', btn: '10px', hero: '24px', modal: '20px' },
    soft: { card: '22px', chip: '12px', btn: '12px', hero: '28px', modal: '24px' },
    bubble: { card: '28px', chip: '999px', btn: '999px', hero: '34px', modal: '28px' },
  };
  const densityMap = {
    compact: { gap: '7px', pad: '9px 11px', headH: '54px', sectionGap: '14px', wrapPad: '12px', chipPad: '3px 8px' },
    comfortable: { gap: '12px', pad: '14px 16px', headH: '64px', sectionGap: '22px', wrapPad: '16px', chipPad: '5px 11px' },
    airy: { gap: '18px', pad: '19px 23px', headH: '74px', sectionGap: '30px', wrapPad: '22px', chipPad: '7px 14px' },
  };

  return {
    skin,
    active: !isDefaultPackSkin(skin),
    light: {
      page: pageLight,
      paper: paperLight,
      soft: softLight,
      line: lineLight,
      lineSoft: lineSoftLight,
      accentText: accentTextLight,
      accentTextRgb: accentTextLightRgb.map(Math.round).join(', '),
      accentFill: accentFillLight,
      accentOnFill: accentOnFillLight,
      accentSoft: accentSoftLight,
      heroStart: heroLightStart,
      heroMid: heroLightMid,
      heroEnd: heroLightEnd,
      heroWave: heroWaveLight,
      heroCloud: heroCloudLight,
      heroInk: heroInkLight,
      heroInkSoft: heroInkSoftLight,
      heat: heatLight,
      themeColor: rgbToHex(...mixRgb([255, 255, 255], accentRgb, 0.28)),
      contrast: {
        paper: wcagContrastRatio(accentTextLight, paperLight),
        soft: wcagContrastRatio(accentTextLight, softLight),
        onFill: wcagContrastRatio(accentOnFillLight, accentFillLight),
      },
    },
    dark: {
      page: pageDark,
      paper: paperDark,
      soft: softDark,
      line: lineDark,
      lineSoft: lineSoftDark,
      accentText: accentTextDark,
      accentTextRgb: accentTextDarkRgb.map(Math.round).join(', '),
      accentFill: accentFillDark,
      accentOnFill: accentOnFillDark,
      accentSoft: accentSoftDark,
      heroStart: heroDarkStart,
      heroMid: heroDarkMid,
      heroEnd: heroDarkEnd,
      heroWave: heroWaveDark,
      heroCloud: heroCloudDark,
      heroInk: '#f5f7fb',
      heroInkSoft: '#c8d2e1',
      heat: heatDark,
      themeColor: pageDark,
      contrast: {
        paper: wcagContrastRatio(accentTextDark, paperDark),
        soft: wcagContrastRatio(accentTextDark, softDark),
        onFill: wcagContrastRatio(accentOnFillDark, accentFillDark),
      },
    },
    radius: radiusMap[skin.radius] || radiusMap.balanced,
    density: densityMap[skin.density] || densityMap.comfortable,
  };
}

export function buildSkinTokensCss(raw = null) {
  const palette = resolveAccessibleSkinPalette(raw);
  if (!palette.active) {
    return '/* Default DAYLINE skin: no overrides applied. */\n';
  }
  const { light, dark, radius, density, skin } = palette;
  return `/* Generated declarative DAYLINE skin tokens (preset: ${skin.preset}, intensity: ${skin.intensity}) */
:root[data-skin-active="true"] {
  --dl-accent: ${light.accentText};
  --dl-accent-rgb: ${light.accentTextRgb};
  --dl-accent-fill: ${light.accentFill};
  --dl-accent-on-fill: ${light.accentOnFill};
  --dl-accent-soft: ${light.accentSoft};
  --dl-page: ${light.page};
  --dl-paper: ${light.paper};
  --dl-soft: ${light.soft};
  --dl-line: ${light.line};
  --dl-line-soft: ${light.lineSoft};
  --dl-hero-start: ${light.heroStart};
  --dl-hero-mid: ${light.heroMid};
  --dl-hero-end: ${light.heroEnd};
  --dl-hero-wave: ${light.heroWave};
  --dl-hero-cloud: ${light.heroCloud};
  --dl-hero-ink: ${light.heroInk};
  --dl-hero-ink-soft: ${light.heroInkSoft};
  --dl-heat-1: ${light.heat[0]};
  --dl-heat-2: ${light.heat[1]};
  --dl-heat-3: ${light.heat[2]};
  --dl-heat-4: ${light.heat[3]};
  --dl-radius-card: ${radius.card};
  --dl-radius-chip: ${radius.chip};
  --dl-radius-btn: ${radius.btn};
  --dl-radius-hero: ${radius.hero};
  --dl-radius-modal: ${radius.modal};
  --dl-gap: ${density.gap};
  --dl-card-pad: ${density.pad};
  --dl-head-h: ${density.headH};
  --dl-section-gap: ${density.sectionGap};
  --dl-wrap-pad: ${density.wrapPad};
  --dl-chip-pad: ${density.chipPad};
}
:root[data-skin-active="true"][data-theme="dark"] {
  --dl-accent: ${dark.accentText};
  --dl-accent-rgb: ${dark.accentTextRgb};
  --dl-accent-fill: ${dark.accentFill};
  --dl-accent-on-fill: ${dark.accentOnFill};
  --dl-accent-soft: ${dark.accentSoft};
  --dl-page: ${dark.page};
  --dl-paper: ${dark.paper};
  --dl-soft: ${dark.soft};
  --dl-line: ${dark.line};
  --dl-line-soft: ${dark.lineSoft};
  --dl-hero-start: ${dark.heroStart};
  --dl-hero-mid: ${dark.heroMid};
  --dl-hero-end: ${dark.heroEnd};
  --dl-hero-wave: ${dark.heroWave};
  --dl-hero-cloud: ${dark.heroCloud};
  --dl-hero-ink: ${dark.heroInk};
  --dl-hero-ink-soft: ${dark.heroInkSoft};
  --dl-heat-1: ${dark.heat[0]};
  --dl-heat-2: ${dark.heat[1]};
  --dl-heat-3: ${dark.heat[2]};
  --dl-heat-4: ${dark.heat[3]};
}
/* 1-2. Calendar (/) & Cafe Gate (/cafe.html) */
:root[data-skin-active="true"] body.home,
:root[data-skin-active="true"] body.cafe {
  --page: var(--dl-page);
  --paper: var(--dl-paper);
  --tint: var(--dl-soft);
  --border: var(--dl-line);
  --accent: var(--dl-accent);
  --warm: var(--dl-accent-soft);
  --yellow: var(--dl-accent-soft);
  --cham-orange: var(--dl-accent-fill);
  --cham-accent-text: var(--dl-accent);
  --canvas: var(--dl-page);
  --surface: var(--dl-paper);
  --surface-soft: var(--dl-soft);
  --line: var(--dl-line);
  --grid-line: var(--dl-line-soft);
}
:root[data-skin-active="true"] #header,
:root[data-skin-active="true"] .mast header { min-height: var(--dl-head-h); }
:root[data-skin-active="true"] #header .brand span b,
:root[data-skin-active="true"] .mast .brand b,
:root[data-skin-active="true"][data-theme="dark"] #header .brand span b { color: var(--dl-accent); }
:root[data-skin-active="true"] #header .nav {
  background: var(--dl-soft);
  border-color: var(--dl-line);
  color: var(--dl-hero-ink-soft);
  border-radius: var(--dl-radius-btn);
}
:root[data-skin-active="true"] #header .nav > * { border-radius: var(--dl-radius-chip); }
:root[data-skin-active="true"] #header .nav > :hover {
  background: color-mix(in srgb, var(--dl-paper) 75%, transparent);
  color: var(--ink);
}
:root[data-skin-active="true"] #header .nav > .current {
  background: var(--dl-paper);
  color: var(--dl-accent);
  border-color: var(--dl-accent);
  box-shadow: 0 1px 3px rgba(var(--dl-accent-rgb), 0.16);
}
:root[data-skin-active="true"][data-theme="dark"] #header .nav > .current {
  background: var(--dl-accent-soft);
  color: var(--dl-accent);
  border-color: var(--dl-accent);
}
:root[data-skin-active="true"] .mast .icon,
:root[data-skin-active="true"] .mast .small,
:root[data-skin-active="true"] .cal-tools button,
:root[data-skin-active="true"] .view-choice,
:root[data-skin-active="true"] .view-choice button { border-radius: var(--dl-radius-btn); }
:root[data-skin-active="true"] .cal-tools button:hover:not(:disabled) {
  background: var(--dl-accent-soft);
  border-color: var(--dl-accent);
}
:root[data-skin-active="true"] .mast .wday,
:root[data-skin-active="true"] #calendar,
:root[data-skin-active="true"] #app-install-entry,
:root[data-skin-active="true"] .notification-panel,
:root[data-skin-active="true"] .calendar-stage .sheet,
:root[data-skin-active="true"] .calendar-stage .archive-result { border-radius: var(--dl-radius-card); }
:root[data-skin-active="true"] #day-details-dialog,
:root[data-skin-active="true"] #calendar-subscribe-dialog,
:root[data-skin-active="true"] #app-install-dialog,
:root[data-skin-active="true"] #notification-guide { border-radius: var(--dl-radius-modal); }
:root[data-skin-active="true"] .mast .wday { padding: var(--dl-card-pad); }
:root[data-skin-active="true"] #week { margin-top: var(--dl-section-gap); }
:root[data-skin-active="true"] #calendar-section { margin-top: var(--dl-section-gap); padding-top: var(--dl-section-gap); }
:root[data-skin-active="true"] #week-grid { gap: var(--dl-gap); }
:root[data-skin-active="true"] .mast .wday.now {
  background: linear-gradient(115deg, var(--dl-hero-mid), var(--dl-hero-end));
  border-color: var(--dl-accent-fill);
  box-shadow: 0 3px 0 rgba(var(--dl-accent-rgb), 0.22);
}
:root[data-skin-active="true"] .mast .wday.now,
:root[data-skin-active="true"] .mast .wday.now .what,
:root[data-skin-active="true"] .mast .wday.now .wdate,
:root[data-skin-active="true"] .mast .wday.now .wdate :is(span, b) { color: var(--dl-hero-ink); }
:root[data-skin-active="true"] .mast .wday.now em {
  background: var(--dl-accent-fill);
  color: var(--dl-accent-on-fill);
  border-radius: var(--dl-radius-chip);
}
:root[data-skin-active="true"] .mast .wday:hover:not(:disabled) {
  border-color: var(--dl-accent);
  box-shadow: 0 4px 10px rgba(var(--dl-accent-rgb), 0.14);
}
:root[data-skin-active="true"] #week-label svg {
  color: var(--dl-accent);
  fill: var(--dl-accent-soft);
}
:root[data-skin-active="true"][data-theme="dark"] #week-label svg { fill: none; }
:root[data-skin-active="true"] .alert-eyebrow svg { color: var(--dl-accent); }
:root[data-skin-active="true"] [aria-checked="true"] .toggle-track { background: var(--dl-accent-fill); }
:root[data-skin-active="true"] .primary,
:root[data-skin-active="true"] .goto-official,
:root[data-skin-active="true"] #app-install-open,
:root[data-skin-active="true"] .calendar-stage .archive-search-submit,
:root[data-skin-active="true"] .calendar-stage .archive-options-apply {
  background: var(--dl-accent-fill);
  color: var(--dl-accent-on-fill);
  border-color: var(--dl-accent);
  border-radius: var(--dl-radius-btn);
}
:root[data-skin-active="true"] .primary:hover,
:root[data-skin-active="true"] .goto-official:hover,
:root[data-skin-active="true"] #app-install-open:hover {
  background: var(--dl-accent-fill);
  filter: brightness(1.06);
}
:root[data-skin-active="true"] .archive-discovery-filters .archive-filter-toggle[aria-pressed="true"] {
  background: var(--dl-accent-fill);
  color: var(--dl-accent-on-fill);
  border-color: var(--dl-accent);
  border-radius: var(--dl-radius-chip);
}
:root[data-skin-active="true"] #app-install-dialog .app-install-devices > button[aria-pressed="true"] {
  background: var(--dl-accent-soft);
  border-color: var(--dl-accent);
  color: var(--dl-accent);
}
:root[data-skin-active="true"] .mast .event em,
:root[data-skin-active="true"] .mast .wdate em,
:root[data-skin-active="true"] .mast .calendar-date em {
  background: var(--dl-accent-soft);
  color: var(--dl-accent);
  border-radius: var(--dl-radius-chip);
}
:root[data-skin-active="true"] .poster.is-default-skin {
  background: linear-gradient(118deg, var(--dl-hero-start) 0%, var(--dl-hero-mid) 52%, var(--dl-hero-end) 100%);
  border-radius: var(--dl-radius-hero);
  box-shadow: 0 5px 0 rgba(var(--dl-accent-rgb), 0.08);
}
:root[data-skin-active="true"] .poster.is-default-skin .sky {
  background: radial-gradient(rgba(var(--dl-accent-rgb), 0.14) 1.35px, transparent 1.7px) 0 0 / 13px 13px;
}
:root[data-skin-active="true"] .poster.is-default-skin .sun {
  background: repeating-conic-gradient(from 10deg at 46% 86%, rgba(255, 255, 255, 0.28) 0 9deg, transparent 9deg 19deg);
}
:root[data-skin-active="true"] .poster.is-default-skin .waves {
  background: var(--dl-hero-wave);
  border-color: color-mix(in srgb, var(--dl-hero-wave) 60%, #ffffff);
  box-shadow: 0 -8px rgba(var(--dl-accent-rgb), 0.18), 0 -11px rgba(255, 255, 255, 0.52);
}
:root[data-skin-active="true"] .poster.is-default-skin .clouds {
  background: var(--dl-hero-cloud);
  box-shadow: 0 -6px 0 rgba(var(--dl-accent-rgb), 0.12), 0 -10px 0 rgba(255, 255, 255, 0.65);
}
:root[data-skin-active="true"] .poster.is-default-skin .clouds::before,
:root[data-skin-active="true"] .poster.is-default-skin .clouds::after { background: var(--dl-hero-cloud); }
:root[data-skin-active="true"] .poster.is-default-skin .clouds::before {
  box-shadow: 8cqw 4cqw 0 -1.6cqw var(--dl-hero-cloud), 16cqw 7cqw 0 -1.3cqw var(--dl-hero-cloud);
}
:root[data-skin-active="true"] .poster.is-default-skin .clouds::after {
  box-shadow: -8cqw 5cqw 0 -1cqw var(--dl-hero-cloud), -15cqw 6cqw 0 -2.2cqw var(--dl-hero-cloud);
}
:root[data-skin-active="true"] .poster.is-default-skin .spark:nth-of-type(4) { color: var(--dl-accent-fill); }
:root[data-skin-active="true"] .poster.is-default-skin .sky i {
  color: var(--dl-accent);
  text-shadow: 0 .15cqw rgba(var(--dl-accent-rgb), 0.22);
}
:root[data-skin-active="true"] .poster.is-default-skin .ticket {
  filter: drop-shadow(0 5px rgba(var(--dl-accent-rgb), 0.26)) drop-shadow(0 4px 8px rgba(var(--dl-accent-rgb), 0.12));
}
:root[data-skin-active="true"] .poster.is-default-skin #today {
  background: linear-gradient(to bottom, var(--dl-accent-soft) 55px, var(--dl-paper) 55px);
  color: var(--dl-hero-ink);
  border-radius: var(--dl-radius-card);
  box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--dl-paper) 80%, #ffffff);
}
:root[data-skin-active="true"] .poster.is-default-skin .ticket-head { border-bottom-color: var(--dl-line); }
:root[data-skin-active="true"] .poster.is-default-skin .ticket-head b { color: var(--dl-accent); }
:root[data-skin-active="true"] .poster.is-default-skin .ticket-head time,
:root[data-skin-active="true"] .poster.is-default-skin .event-time,
:root[data-skin-active="true"] .poster.is-default-skin .note { color: var(--dl-hero-ink-soft); }
:root[data-skin-active="true"] .poster.is-default-skin .event-time svg,
:root[data-skin-active="true"] .poster.is-default-skin .event-time b { color: var(--dl-accent); }
:root[data-skin-active="true"] .poster.is-default-skin .pins::before,
:root[data-skin-active="true"] .poster.is-default-skin .pins::after {
  background: var(--dl-accent);
  border-color: color-mix(in srgb, var(--dl-accent) 70%, #111827);
  box-shadow: inset 1px 1px 0 rgba(255, 255, 255, 0.35), 0 3px 0 rgba(var(--dl-accent-rgb), 0.28);
}
:root[data-skin-active="true"] .poster.is-default-skin .ticket-arrow {
  background: var(--dl-accent-soft);
  color: var(--dl-accent);
}
:root[data-skin-active="true"] .poster.is-default-skin #today:hover .ticket-arrow {
  background: var(--dl-accent-fill);
  color: var(--dl-accent-on-fill);
}
:root[data-skin-active="true"] .poster.is-default-skin .hero-heading { color: var(--dl-hero-ink); }
:root[data-skin-active="true"] .poster.is-default-skin .hero-heading span,
:root[data-skin-active="true"] .poster.is-default-skin .hero-desc { color: var(--dl-hero-ink-soft); }
:root[data-skin-active="true"][data-skin-hero="minimal"] .poster.is-default-skin .sky { opacity: 0; }
:root[data-skin-active="true"][data-skin-hero="sparkles"] .poster.is-default-skin .sun { opacity: 0; }
:root[data-skin-active="true"][data-skin-hero="sparkles"] .poster.is-default-skin .waves { opacity: 0.25; }
:root[data-skin-active="true"][data-skin-hero="notebook"] .poster.is-default-skin .sky {
  background-image: linear-gradient(to right, rgba(var(--dl-accent-rgb), 0.12) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(var(--dl-accent-rgb), 0.12) 1px, transparent 1px);
  background-size: 24px 24px;
}
:root[data-skin-active="true"][data-skin-hero="notebook"] .poster.is-default-skin .sun,
:root[data-skin-active="true"][data-skin-hero="notebook"] .poster.is-default-skin .clouds,
:root[data-skin-active="true"][data-skin-hero="notebook"] .poster.is-default-skin .waves,
:root[data-skin-active="true"][data-skin-hero="notebook"] .poster.is-default-skin .spark,
:root[data-skin-active="true"][data-skin-hero="notebook"] .poster.is-default-skin .sky i { opacity: 0; }
/* Icon style across all 5 screens (never overrides official platform icons/logos) */
:root[data-skin-active="true"][data-skin-icon="soft-chip"] :is(.mast .icon, .icon-button, .mt-icon-btn, .carousel-nav-btn, .meet-tab) {
  background: var(--dl-accent-soft);
  color: var(--dl-accent);
  border-color: transparent;
  border-radius: var(--dl-radius-chip);
}
:root[data-skin-active="true"][data-skin-icon="line"] :is(.mast .icon, .icon-button, .mt-icon-btn, .carousel-nav-btn) {
  background: transparent;
  border: 1px solid var(--dl-line);
  border-radius: var(--dl-radius-btn);
}
:root[data-skin-active="true"][data-skin-icon="line"] :is(.mast svg:not(.solid), .icon:not(.platform-icon):not(.solid)) {
  fill: none;
}
:root[data-skin-active="true"][data-skin-icon="duotone"] :is(.mast .icon svg, #week-label svg, .icon:not(.platform-icon):not(.solid)) {
  fill: rgba(var(--dl-accent-rgb), 0.16);
}
/* 3. Period Explorer (/period/) */
:root[data-skin-active="true"] body:has(#report) {
  --bg: var(--dl-page);
  --paper: var(--dl-paper);
  --surface: var(--dl-paper);
  --soft: var(--dl-soft);
  --line: var(--dl-line);
  --line-soft: var(--dl-line-soft);
  --accent: var(--dl-accent);
  --accent-soft: var(--dl-accent-soft);
  --amber: var(--dl-accent-fill);
  --focus: var(--dl-accent);
  --heat-1: var(--dl-heat-1);
  --heat-2: var(--dl-heat-2);
  --heat-3: var(--dl-heat-3);
  --heat-4: var(--dl-heat-4);
  --heat-missing: var(--dl-soft);
  --green: var(--dl-accent);
  --green-soft: var(--dl-accent-soft);
}
:root[data-skin-active="true"] body:has(#report) .header-inner { min-height: var(--dl-head-h); }
:root[data-skin-active="true"] body:has(#report) .brand > strong > b { color: var(--dl-accent); }
:root[data-skin-active="true"] body:has(#report) .header-nav { border-radius: var(--dl-radius-btn); }
:root[data-skin-active="true"] body:has(#report) .header-nav-link { border-radius: var(--dl-radius-chip); }
:root[data-skin-active="true"] body:has(#report) .header-nav-link.is-current,
:root[data-skin-active="true"][data-theme="light"] body:has(#report) .header-nav-link.is-current {
  background: var(--dl-accent-soft);
  border-color: var(--dl-accent);
  color: var(--dl-accent);
}
:root[data-skin-active="true"] body:has(#report) .primary-button:not(.is-yt-edit-btn):not(.is-chzzk-btn) {
  background: var(--dl-accent-fill);
  color: var(--dl-accent-on-fill);
  border-radius: var(--dl-radius-btn);
}
:root[data-skin-active="true"] body:has(#report) :is(.recap-stage-banner, .explorer-hub, .atlas-spotlight, .atlas-surface, .quick-shelf, .broadcast-entry, .recap-awards-card, .paired-edit-card) {
  border-radius: var(--dl-radius-card);
}
:root[data-skin-active="true"] body:has(#report) :is(.recap-awards-dialog, #info-dialog) {
  border-radius: var(--dl-radius-modal);
}
:root[data-skin-active="true"] body:has(#report) :is(.filter-combo-trigger, .period-scope-btn, .collection-pill, .meta-chip, .row-tier-chip, .spotlight-btn, .scene-filter, .sort-switch button, .period-switch span, .map-key-btn, .recap-mode-pill, .section-jump-chip) {
  border-radius: var(--dl-radius-chip);
}
:root[data-skin-active="true"] body:has(#report) :is(.recap-stage-banner, .explorer-hub, .atlas-surface) {
  padding: var(--dl-wrap-pad);
}
:root[data-skin-active="true"] body:has(#report) :is(.time-atlas, .quick-discovery, .broadcast-section, .recap-stage-banner) {
  margin-bottom: var(--dl-section-gap);
}
:root[data-skin-active="true"] body:has(#report) :is(.broadcast-list, .quick-strip, .collection-pills, .explorer-filters, .recap-kpi-grid) {
  gap: var(--dl-gap);
}
:root[data-skin-active="true"] body:has(#report) .broadcast-row {
  padding: var(--dl-card-pad);
}
:root[data-skin-active="true"] body:has(#report) :is(.collection-pill, .spotlight-btn, .scene-filter, .sort-switch button) {
  padding: var(--dl-chip-pad);
}
/* 4. Timeline (/timeline/) */
:root[data-skin-active="true"] body:has(#mt-app) {
  --bg: var(--dl-page);
  --stage-bg: var(--dl-soft);
  --surface: var(--dl-paper);
  --surface-soft: var(--dl-soft);
  --surface-elev: var(--dl-paper);
  --cream: var(--dl-soft);
  --line: var(--dl-line);
  --accent: var(--dl-accent);
  --accent-rgb: var(--dl-accent-rgb);
  --accent-soft: var(--dl-accent-soft);
  --amber: var(--dl-accent-fill);
  --review-peach: var(--dl-accent);
}
:root[data-skin-active="true"] .mt-header { min-height: var(--dl-head-h); }
:root[data-skin-active="true"][data-theme="light"] .mt-header {
  background: var(--dl-paper);
  border-bottom-color: var(--dl-line);
}
:root[data-skin-active="true"] .mt-brand > strong > b,
:root[data-skin-active="true"] .mt-brand b { color: var(--dl-accent); }
:root[data-skin-active="true"] .mt-header-nav { border-radius: var(--dl-radius-btn); }
:root[data-skin-active="true"] .mt-nav-tab { border-radius: var(--dl-radius-chip); }
:root[data-skin-active="true"] .mt-nav-tab.is-current {
  background: var(--dl-accent-soft);
  border-color: var(--dl-accent);
  color: var(--dl-accent);
}
:root[data-skin-active="true"] body:has(#mt-app) :is(.mt-card, .mt-popover, .mt-inspector, .mt-lane-group) {
  border-radius: var(--dl-radius-card);
}
:root[data-skin-active="true"] body:has(#mt-app) :is(.mt-btn, .mt-pill, .mt-chip, .mt-filter-btn, .mt-ctrl-btn) {
  border-radius: var(--dl-radius-chip);
}
:root[data-skin-active="true"] body:has(#mt-app) :is(.mt-header-left, .mt-header-center, .mt-header-actions, .mt-lane-cards) {
  gap: var(--dl-gap);
}
:root[data-skin-active="true"] body:has(#mt-app) .mt-card { padding: var(--dl-card-pad); }
/* 5. Collab Meet (/meet/) */
:root[data-skin-active="true"] body:has(#meet-main) {
  --m-bg: var(--dl-page);
  --m-card: var(--dl-paper);
  --m-card-soft: var(--dl-soft);
  --m-line: var(--dl-line);
  --m-text: ${light.heroInk};
  --m-muted: ${light.heroInkSoft};
  --m-accent: var(--dl-accent-fill);
  background: var(--dl-page);
  color: ${light.heroInk};
}
:root[data-skin-active="true"][data-theme="dark"] body:has(#meet-main) {
  --m-text: ${dark.heroInk};
  --m-muted: #a6b7ce;
  color: ${dark.heroInk};
}
:root[data-skin-active="true"] body:has(#meet-main) .meet-card {
  border-radius: var(--dl-radius-card);
  padding: var(--dl-card-pad);
}
:root[data-skin-active="true"] body:has(#meet-main) .meet-grid,
:root[data-skin-active="true"] body:has(#meet-main) #meet-main { gap: var(--dl-gap); }
:root[data-skin-active="true"] body:has(#meet-main) .meet-pill {
  color: var(--dl-accent);
  background: var(--dl-accent-soft);
  border-color: var(--dl-accent);
  border-radius: var(--dl-radius-chip);
  padding: var(--dl-chip-pad);
}
:root[data-skin-active="true"] body:has(#meet-main) .meet-btn:not(.secondary) {
  background: var(--dl-accent-fill);
  color: var(--dl-accent-on-fill);
  border-color: var(--dl-accent);
}
:root[data-skin-active="true"] body:has(#meet-main) .meet-btn.secondary,
:root[data-skin-active="true"] body:has(#meet-main) .meet-tab,
:root[data-skin-active="true"] body:has(#meet-main) input,
:root[data-skin-active="true"] body:has(#meet-main) select,
:root[data-skin-active="true"] body:has(#meet-main) textarea {
  background: var(--dl-soft);
  color: var(--m-text);
  border-color: var(--dl-line);
  border-radius: var(--dl-radius-btn);
}
:root[data-skin-active="true"]:not([data-theme="dark"]) body:has(#meet-main) .meet-grid-wrap,
:root[data-skin-active="true"]:not([data-theme="dark"]) body:has(#meet-main) .meet-grid td.slot { background: var(--dl-paper); }
:root[data-skin-active="true"]:not([data-theme="dark"]) body:has(#meet-main) .meet-grid th,
:root[data-skin-active="true"]:not([data-theme="dark"]) body:has(#meet-main) .meet-grid td.hr { background: var(--dl-soft); color: var(--m-text); }
:root[data-skin-active="true"]:not([data-theme="dark"]) body:has(#meet-main) .meet-grid th,
:root[data-skin-active="true"]:not([data-theme="dark"]) body:has(#meet-main) .meet-grid td { border-color: var(--dl-line); }
:root[data-skin-active="true"]:not([data-theme="dark"]) body:has(#meet-main) .meet-import-box summary { color: var(--m-text); }
:root[data-skin-active="true"] body:has(#meet-main) .meet-btn { border-radius: var(--dl-radius-btn); }
`;
}

const SCORING_PROFILE_BOUNDS = {
  tauHours: [6, 72],
  shortTauHours: [6, 72],
  vodTauHours: [12, 120],
  tMinHours: [1, 24],
  refHours: [168, 240],
  maxMaturityCap: [1.0, 1.0],
  priorK: [0.05, 0.5],
  vodPriorK: [0.1, 0.8],
  maxBoostRatio: [1.0, 1.35],
  tailWeight: [0.1, 0.75],
  keyQuotaRatio: [0.15, 0.45],
  megaQuotaRatio: [0.10, 0.18],
  hitQuotaRatio: [0.34, 0.44],
  durationVsViewWeight: [0.1, 0.6],
  madFloor: [0.15, 0.6],
};

function clampProfileNum(value, min, max, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback;
}

export function normalizePackScoringProfile(raw = null) {
  if (!raw || typeof raw !== 'object') return null;
  const megaQuotaRatio = Math.round(clampProfileNum(raw.megaQuotaRatio, ...SCORING_PROFILE_BOUNDS.megaQuotaRatio, 0.14) * 1000) / 1000;
  const rawHit = clampProfileNum(raw.hitQuotaRatio, ...SCORING_PROFILE_BOUNDS.hitQuotaRatio, 0.40);
  const minHit = Math.max(SCORING_PROFILE_BOUNDS.hitQuotaRatio[0], 0.50 - megaQuotaRatio);
  const maxHit = Math.min(SCORING_PROFILE_BOUNDS.hitQuotaRatio[1], 0.58 - megaQuotaRatio);
  const hitQuotaRatio = Math.round(Math.min(maxHit, Math.max(minHit, rawHit)) * 1000) / 1000;
  return {
    version: 1,
    tauHours: clampProfileNum(raw.tauHours, ...SCORING_PROFILE_BOUNDS.tauHours, 12),
    shortTauHours: clampProfileNum(raw.shortTauHours, ...SCORING_PROFILE_BOUNDS.shortTauHours, 12),
    vodTauHours: clampProfileNum(raw.vodTauHours, ...SCORING_PROFILE_BOUNDS.vodTauHours, 24),
    tMinHours: clampProfileNum(raw.tMinHours, ...SCORING_PROFILE_BOUNDS.tMinHours, 6),
    refHours: clampProfileNum(raw.refHours, ...SCORING_PROFILE_BOUNDS.refHours, 192),
    maxMaturityCap: clampProfileNum(raw.maxMaturityCap, ...SCORING_PROFILE_BOUNDS.maxMaturityCap, 1.0),
    priorK: clampProfileNum(raw.priorK, ...SCORING_PROFILE_BOUNDS.priorK, 0.15),
    vodPriorK: clampProfileNum(raw.vodPriorK, ...SCORING_PROFILE_BOUNDS.vodPriorK, 0.35),
    maxBoostRatio: clampProfileNum(raw.maxBoostRatio, ...SCORING_PROFILE_BOUNDS.maxBoostRatio, 1.32),
    tailWeight: clampProfileNum(raw.tailWeight, ...SCORING_PROFILE_BOUNDS.tailWeight, 0.35),
    keyQuotaRatio: clampProfileNum(raw.keyQuotaRatio, ...SCORING_PROFILE_BOUNDS.keyQuotaRatio, 0.28),
    megaQuotaRatio,
    hitQuotaRatio,
    durationVsViewWeight: clampProfileNum(raw.durationVsViewWeight, ...SCORING_PROFILE_BOUNDS.durationVsViewWeight, 0.3),
    madFloor: clampProfileNum(raw.madFloor, ...SCORING_PROFILE_BOUNDS.madFloor, 0.25),
    rationale: typeof raw.rationale === 'string' ? raw.rationale.trim().slice(0, 600) : '',
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 64) : 'custom',
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : null,
  };
}

export function createEmptyChannelPack(overrides = {}) {
  const streamerIn = overrides?.streamer || {};
  const taxonomyIn = overrides?.taxonomy || {};
  const curationIn = overrides?.curation || {};
  const scoringProfileIn = overrides?.scoringProfile ?? streamerIn?.scoringProfile ?? null;
  const skinIn = overrides?.skin ?? streamerIn?.skin ?? null;
  const slug = String(streamerIn.slug || 'streamer').trim() || 'streamer';
  const basePath = String(streamerIn.basePath || '/').trim() || '/';
  return {
    schemaVersion: 1,
    ...(scoringProfileIn ? { scoringProfile: normalizePackScoringProfile(scoringProfileIn) } : {}),
    ...(skinIn && !isDefaultPackSkin(skinIn) ? { skin: normalizePackSkin(skinIn) } : {}),
    streamer: {
      schemaVersion: 1,
      slug,
      channelId: String(streamerIn.channelId || '').trim(),
      youtubeChannelId: String(streamerIn.youtubeChannelId || '').trim(),
      youtubeVodChannelId: String(streamerIn.youtubeVodChannelId || '').trim(),
      name: String(streamerIn.name || 'DAYLINE').trim(),
      shortName: String(streamerIn.shortName || streamerIn.name || 'DAYLINE').trim(),
      appTitle: String(streamerIn.appTitle || `${streamerIn.name || 'DAYLINE'} 일정`).trim(),
      basePath,
      themeStorageKey: String(streamerIn.themeStorageKey || `${slug}-dayline-theme`).trim(),
      channelPrefixPatterns: Array.isArray(streamerIn.channelPrefixPatterns) ? [...streamerIn.channelPrefixPatterns] : [],
      replayChannelTitlePatterns: Array.isArray(streamerIn.replayChannelTitlePatterns) ? [...streamerIn.replayChannelTitlePatterns] : [],
      publicOrigin: String(streamerIn.publicOrigin || '').trim(),
      cvaHomeUrl: String(streamerIn.cvaHomeUrl || 'https://ttaem.com').trim(),
      storyHubUrl: String(streamerIn.storyHubUrl || '').trim(),
      editScoringBounds: (streamerIn.editScoringBounds && typeof streamerIn.editScoringBounds === 'object')
        ? {
            viewLogMin: Number(streamerIn.editScoringBounds.viewLogMin),
            viewLogMax: Number(streamerIn.editScoringBounds.viewLogMax),
            likeLogMin: Number(streamerIn.editScoringBounds.likeLogMin),
            likeLogMax: Number(streamerIn.editScoringBounds.likeLogMax)
          }
        : null,
      daylineRepoUrl: String(streamerIn.daylineRepoUrl || 'https://github.com/ttaem00/CVA-Dayline').trim(),
      lokiRepoUrl: String(streamerIn.lokiRepoUrl || 'https://github.com/ttaem00/CVA-Loki').trim(),
      heroSticker: String(streamerIn.heroSticker || '').trim(),
      heroAlt: String(streamerIn.heroAlt || '').trim(),
      brandAvatar: String(streamerIn.brandAvatar || '').trim(),
      links: {
        chzzkUrl: String(streamerIn.links?.chzzkUrl || '').trim(),
        youtubeUrl: String(streamerIn.links?.youtubeUrl || '').trim(),
        youtubeLabel: String(streamerIn.links?.youtubeLabel || '').trim(),
        replayUrl: String(streamerIn.links?.replayUrl || '').trim(),
        replayLabel: String(streamerIn.links?.replayLabel || '').trim(),
        cafeUrl: String(streamerIn.links?.cafeUrl || '').trim(),
        cafeLabel: String(streamerIn.links?.cafeLabel || '').trim(),
      },
      heroSkin: {
        variant: streamerIn.heroSkin?.variant === 'illustrated' ? 'illustrated' : 'default',
        titleImage: String(streamerIn.heroSkin?.titleImage || '').trim(),
        actors: Array.isArray(streamerIn.heroSkin?.actors)
          ? streamerIn.heroSkin.actors
              .filter(a => a && typeof a === 'object' && typeof a.src === 'string' && a.src.trim())
              .map(a => ({
                src: a.src.trim(),
                className: String(a.className || '').trim(),
                alt: String(a.alt || '').trim(),
              }))
          : [],
      },
      cafe: {
        merchUrl: String(streamerIn.cafe?.merchUrl || '').trim(),
        videoTabLabels: {
          edited: String(streamerIn.cafe?.videoTabLabels?.edited || '').trim(),
          replays: String(streamerIn.cafe?.videoTabLabels?.replays || '').trim(),
          chzzk: String(streamerIn.cafe?.videoTabLabels?.chzzk || '').trim(),
        },
      },
      description: String(streamerIn.description || '방송 일정과 다시보기 탐색 뷰어.').trim(),
      fixtureSubjectName: String(streamerIn.fixtureSubjectName || streamerIn.name || '스트리머').trim(),
      searchHintExamples: Array.isArray(streamerIn.searchHintExamples) ? [...streamerIn.searchHintExamples] : [],
      attribution: {
        homeUrl: 'https://ttaem.com',
        daylineRepoUrl: 'https://github.com/ttaem00/CVA-Dayline',
        lokiRepoUrl: 'https://github.com/ttaem00/CVA-Loki',
        poweredByLabel: 'Powered by TTaem CVA · ttaem.com',
        daylineLabel: 'CVA-Dayline',
        lokiLabel: 'CVA-Loki',
        disclaimer: '치지직·유튜브 공개 기록 기반 비공식 일정·탐색 뷰어이며 방송 플랫폼·게임사의 공식 서비스가 아닙니다.',
        ...(streamerIn.attribution || {})
      }
    },
    taxonomy: {
      schemaVersion: 1,
      activityAliases: taxonomyIn.activityAliases && typeof taxonomyIn.activityAliases === 'object'
        ? structuredClone(taxonomyIn.activityAliases) : {},
      sharedEventHeaderPatterns: Array.isArray(taxonomyIn.sharedEventHeaderPatterns) ? [...taxonomyIn.sharedEventHeaderPatterns] : [],
      canonicalCollabIds: Array.isArray(taxonomyIn.canonicalCollabIds) ? [...taxonomyIn.canonicalCollabIds] : [],
      suppressedMicroCollabIds: Array.isArray(taxonomyIn.suppressedMicroCollabIds) ? [...taxonomyIn.suppressedMicroCollabIds] : [],
      derivedCollabIds: Array.isArray(taxonomyIn.derivedCollabIds) ? [...taxonomyIn.derivedCollabIds] : [],
      collabEventFoldMap: taxonomyIn.collabEventFoldMap && typeof taxonomyIn.collabEventFoldMap === 'object' ? { ...taxonomyIn.collabEventFoldMap } : {},
      varietyGameCollabCats: Array.isArray(taxonomyIn.varietyGameCollabCats) ? [...taxonomyIn.varietyGameCollabCats] : [],
      gonggemdongCats: Array.isArray(taxonomyIn.gonggemdongCats) ? [...taxonomyIn.gonggemdongCats] : [],
      lolTournamentEvents: Array.isArray(taxonomyIn.lolTournamentEvents) ? [...taxonomyIn.lolTournamentEvents] : [],
      nonVarietyServerIds: Array.isArray(taxonomyIn.nonVarietyServerIds) ? [...taxonomyIn.nonVarietyServerIds] : [],
      nonMcServerIds: Array.isArray(taxonomyIn.nonMcServerIds) ? [...taxonomyIn.nonMcServerIds] : [],
      timelineServerEventIds: Array.isArray(taxonomyIn.timelineServerEventIds) ? [...taxonomyIn.timelineServerEventIds] : [],
      timelineStoryEventIds: Array.isArray(taxonomyIn.timelineStoryEventIds) ? [...taxonomyIn.timelineStoryEventIds] : [],
      timelineCollabEventIds: Array.isArray(taxonomyIn.timelineCollabEventIds) ? [...taxonomyIn.timelineCollabEventIds] : [],
      timelineTournamentEventIds: Array.isArray(taxonomyIn.timelineTournamentEventIds) ? [...taxonomyIn.timelineTournamentEventIds] : [],
      derivedCollabSpecs: Array.isArray(taxonomyIn.derivedCollabSpecs) ? structuredClone(taxonomyIn.derivedCollabSpecs) : [],
      specialEventCategoryGuards: taxonomyIn.specialEventCategoryGuards && typeof taxonomyIn.specialEventCategoryGuards === 'object'
        ? { ...taxonomyIn.specialEventCategoryGuards } : {},
      editCollabCompatRules: taxonomyIn.editCollabCompatRules && typeof taxonomyIn.editCollabCompatRules === 'object'
        ? structuredClone(taxonomyIn.editCollabCompatRules) : {},
      keywordCollabTextMatchers: taxonomyIn.keywordCollabTextMatchers && typeof taxonomyIn.keywordCollabTextMatchers === 'object'
        ? { ...taxonomyIn.keywordCollabTextMatchers } : {},
      timelineMatchers: taxonomyIn.timelineMatchers && typeof taxonomyIn.timelineMatchers === 'object'
        ? { ...taxonomyIn.timelineMatchers } : {},
      storyActivityRules: taxonomyIn.storyActivityRules && typeof taxonomyIn.storyActivityRules === 'object'
        ? structuredClone(taxonomyIn.storyActivityRules) : {},
      suppressedBroadcastEventIds: Array.isArray(taxonomyIn.suppressedBroadcastEventIds)
        ? [...taxonomyIn.suppressedBroadcastEventIds] : [],
      categoryAliasAdditions: Array.isArray(taxonomyIn.categoryAliasAdditions)
        ? structuredClone(taxonomyIn.categoryAliasAdditions) : [],
      customTextCategoryRules: Array.isArray(taxonomyIn.customTextCategoryRules)
        ? structuredClone(taxonomyIn.customTextCategoryRules) : [],
      extraTalkFallbackPattern: typeof taxonomyIn.extraTalkFallbackPattern === 'string'
        ? taxonomyIn.extraTalkFallbackPattern : '',
      clauseEventMatchers: Array.isArray(taxonomyIn.clauseEventMatchers)
        ? structuredClone(taxonomyIn.clauseEventMatchers) : [],
      clauseCategoryRules: Array.isArray(taxonomyIn.clauseCategoryRules)
        ? structuredClone(taxonomyIn.clauseCategoryRules) : [],
      segmentEventRules: taxonomyIn.segmentEventRules && typeof taxonomyIn.segmentEventRules === 'object'
        ? structuredClone(taxonomyIn.segmentEventRules) : {},
      displayLabels: taxonomyIn.displayLabels && typeof taxonomyIn.displayLabels === 'object'
        ? { ...taxonomyIn.displayLabels } : { talk: '소통' },
      watchpartyActivityIds: Array.isArray(taxonomyIn.watchpartyActivityIds) ? [...taxonomyIn.watchpartyActivityIds] : [],
      watchpartyCategories: Array.isArray(taxonomyIn.watchpartyCategories) ? [...taxonomyIn.watchpartyCategories] : [],
      nonGameCategories: Array.isArray(taxonomyIn.nonGameCategories) ? [...taxonomyIn.nonGameCategories] : [],
      watchpartyTitlePatterns: Array.isArray(taxonomyIn.watchpartyTitlePatterns) ? [...taxonomyIn.watchpartyTitlePatterns] : [],
      watchpartyExcludeActivityIds: Array.isArray(taxonomyIn.watchpartyExcludeActivityIds) ? [...taxonomyIn.watchpartyExcludeActivityIds] : []
    },
    curation: {
      schemaVersion: 1,
      explicitEditCategories: curationIn.explicitEditCategories && typeof curationIn.explicitEditCategories === 'object'
        ? structuredClone(curationIn.explicitEditCategories) : {},
      excludedEditCategories: curationIn.excludedEditCategories && typeof curationIn.excludedEditCategories === 'object'
        ? structuredClone(curationIn.excludedEditCategories) : {},
      explicitEditCollabTopics: curationIn.explicitEditCollabTopics && typeof curationIn.explicitEditCollabTopics === 'object'
        ? structuredClone(curationIn.explicitEditCollabTopics) : {},
      excludedEditCollabTopics: curationIn.excludedEditCollabTopics && typeof curationIn.excludedEditCollabTopics === 'object'
        ? structuredClone(curationIn.excludedEditCollabTopics) : {},
      rejectedFalseEditRelations: curationIn.rejectedFalseEditRelations && typeof curationIn.rejectedFalseEditRelations === 'object'
        ? structuredClone(curationIn.rejectedFalseEditRelations) : {},
      inferredEpisodeVodTargets: curationIn.inferredEpisodeVodTargets && typeof curationIn.inferredEpisodeVodTargets === 'object'
        ? structuredClone(curationIn.inferredEpisodeVodTargets) : {},
      inferredPrecatalogReplayTargets: curationIn.inferredPrecatalogReplayTargets && typeof curationIn.inferredPrecatalogReplayTargets === 'object'
        ? structuredClone(curationIn.inferredPrecatalogReplayTargets) : {},
      prePlayExploreVodIds: Array.isArray(curationIn.prePlayExploreVodIds)
        ? [...new Set(curationIn.prePlayExploreVodIds.map(v => String(v || '').trim()).filter(Boolean))] : [],
      explicitVodCategories: curationIn.explicitVodCategories && typeof curationIn.explicitVodCategories === 'object'
        ? structuredClone(curationIn.explicitVodCategories) : {},
      timelineLandmarkVodIds: Array.isArray(curationIn.timelineLandmarkVodIds) ? [...curationIn.timelineLandmarkVodIds] : [],
      watchpartyVodIds: Array.isArray(curationIn.watchpartyVodIds) ? [...curationIn.watchpartyVodIds] : [],
      originalOverrideVodIds: Array.isArray(curationIn.originalOverrideVodIds) ? [...curationIn.originalOverrideVodIds] : [],
      specialBroadcastEventRules: {
        removeEventIdsByVod: {},
        addEventIdsByVod: {},
        extraEventDates: {},
        forceIgnoreTitleVodIds: [],
        ...(curationIn.specialBroadcastEventRules || {})
      },
      displayCopy: {
        storyTimelineBaseUrl: '',
        storyBoardUrl: '',
        storyPrimaryLabelFallback: '',
        storyDefaultTag: '',
        publishedStoryUnits: {},
        wutheringEpisodes: {},
        activityEpisodes: {},
        broadcasts: {},
        edits: {},
        scenes: {},
        ...(curationIn.displayCopy || {})
      },
      contextualBroadcastOverrides: curationIn.contextualBroadcastOverrides && typeof curationIn.contextualBroadcastOverrides === 'object'
        ? structuredClone(curationIn.contextualBroadcastOverrides) : {}
    }
  };
}

export function normalizeChannelPack(pack) {
  if (!pack || typeof pack !== 'object') return createEmptyChannelPack();
  return createEmptyChannelPack(pack);
}

export const DEFAULT_CHANNEL_PACK = Object.freeze(normalizeChannelPack(RAW_CHANNEL_PACK));

export function publicChannelPack(pack = DEFAULT_CHANNEL_PACK) {
  const normalized = normalizeChannelPack(pack);
  return {
    schemaVersion: normalized.schemaVersion,
    ...(normalized.skin && !isDefaultPackSkin(normalized.skin) ? { skin: normalized.skin } : {}),
    streamer: normalized.streamer,
    taxonomy: normalized.taxonomy,
    curation: {
      timelineLandmarkVodIds: normalized.curation.timelineLandmarkVodIds,
      watchpartyVodIds: normalized.curation.watchpartyVodIds,
      originalOverrideVodIds: normalized.curation.originalOverrideVodIds,
      prePlayExploreVodIds: normalized.curation.prePlayExploreVodIds,
      explicitVodCategories: normalized.curation.explicitVodCategories,
      specialBroadcastEventRules: normalized.curation.specialBroadcastEventRules,
      excludedEditCollabTopics: normalized.curation.excludedEditCollabTopics,
      explicitEditCollabTopics: normalized.curation.explicitEditCollabTopics,
      explicitEditCategories: normalized.curation.explicitEditCategories,
      excludedEditCategories: normalized.curation.excludedEditCategories,
      contextualBroadcastOverrides: normalized.curation.contextualBroadcastOverrides
    }
  };
}

export function compileRegexList(patterns, flags = '') {
  if (!Array.isArray(patterns)) return [];
  const out = [];
  for (const p of patterns) {
    if (typeof p !== 'string' || !p) continue;
    try { out.push(new RegExp(p, flags)); } catch {}
  }
  return out;
}
