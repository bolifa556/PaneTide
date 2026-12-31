// Palette indexes are stable on disk. The presentation order is independent.
export const displayOrder = [3, 4, 2, 0, 1] as const
export const themes = [
  {
    key: 'nebula',
    name: '星云',
    p: '#101116',
    s: '#15161f',
    surface: '#1d1e29',
    line: '#2d2e3b',
    f: '#f2f3f9',
    sub: '#c2c3d1',
    muted: '#9697ac',
    accent: '#bba6ff',
    link: '#7abaff',
    good: '#78e7c4',
    light: false,
  },
  {
    key: 'ocean',
    name: '潮汐',
    p: '#0c181c',
    s: '#0e2024',
    surface: '#182c31',
    line: '#273c40',
    f: '#ebfbfc',
    sub: '#c0d7d8',
    muted: '#86a7ae',
    accent: '#6eead1',
    link: '#77cafa',
    good: '#84e0b4',
    light: false,
  },
  {
    key: 'dawn',
    name: '晨雾',
    p: '#fcf9f5',
    s: '#f3ede6',
    surface: '#fffdfb',
    line: '#e7dcd4',
    f: '#2c2624',
    sub: '#625550',
    muted: '#846f68',
    accent: '#a53c25',
    link: '#005db8',
    good: '#196943',
    light: true,
  },
  {
    key: 'gpt-light',
    name: '浅色',
    p: '#ffffff',
    s: '#fbfbfb',
    surface: '#ffffff',
    line: '#ececed',
    f: '#1a1c1f',
    sub: '#505153',
    muted: '#98999a',
    accent: '#1a1c1f',
    link: '#0169cc',
    message: { bg: '#e8f3fe', fg: '#0c274a' },
    code: '#f7f7f7',
    selection: '#539af859',
    good: '#0b7249',
    light: true,
  },
  {
    key: 'gpt-dark',
    name: '深色',
    p: '#181818',
    s: '#171717',
    surface: '#282828',
    line: '#2b2b2b',
    f: '#dfdfdf',
    sub: '#bcbcbc',
    muted: '#8b8b8b',
    accent: '#ffffff',
    link: '#66b5ff',
    message: { bg: '#173e76', fg: '#f6fafe' },
    code: '#242424',
    selection: '#3a83f799',
    good: '#8dddb3',
    light: false,
  },
] as const
export const scenes = [
  {
    name: '星云',
    css: 'radial-gradient(ellipse at 78% 125%,#ff8ac7,transparent 48%),radial-gradient(ellipse at 102% 66%,#693ffa,transparent 53%),linear-gradient(137deg,#111636 15%,#6040d6 48%,#ae86ff 54%,#252551 65%)',
  },
  {
    name: '深海',
    css: 'radial-gradient(ellipse at 30% 128%,#1bd1a8,transparent 66%),linear-gradient(154deg,#011c31 24%,#18506e 45%,#5ecadc 47%,#152952 66%)',
  },
  {
    name: '日暮',
    css: 'radial-gradient(ellipse at 71% 102%,#fc8648,transparent 70%),linear-gradient(38deg,#2f1c38 10%,#a55472 44%,#ffcc89 72%,#ffeecc)',
  },
  { name: '纯色', css: 'none' },
]
export const fonts = ['系统等宽', 'Menlo', 'SF Mono', 'Cascadia Code', 'JetBrains Mono', 'Consolas']
export type Look = {
  theme: number
  scene: number
  opacity: number
  windowOpacity: number
  blur: number
  font: string
  size: number
  line: number
  compact: boolean
  motion: boolean
}
export const defaults: Look = {
  theme: 3,
  scene: 3,
  opacity: 84,
  windowOpacity: 100,
  blur: 0,
  font: fonts[0],
  size: 14,
  line: 1.23,
  compact: false,
  motion: true,
}
export function fontStack(f: string) {
  return (
    (f === fonts[0] ? '' : '"' + f + '", ') +
    'ui-monospace, Menlo, Consolas, "Liberation Mono", monospace'
  )
}
export const wallpaperFilter = (blur: number) => (blur ? 'blur(var(--wall-blur))' : 'none')
// The native Windows display installer consumes these same tokens before
// WebView2 is available. Keep it independent of the DOM and user data.
export function displayPalette(t: (typeof themes)[number]) {
  return {
    panel: t.surface,
    fg: t.f,
    sub: t.sub,
    accent: t.accent,
    'on-accent': 'message' in t ? t.p : t.light ? '#fff' : '#12121b',
    danger: t.light ? '#b33131' : '#ff9b9e',
  }
}
export function applyLook(p: Look, overrides: Overrides = savedOverrides()) {
  const s = document.documentElement.style,
    t = themes[p.theme] || themes[defaults.theme]
  const desktop = 'message' in t ? t : undefined
  const vars = {
    bg: t.p,
    link: t.link,
    // Clear these overrides on a theme switch so other palettes derive their own tones.
    'message-bg': desktop?.message.bg ?? '',
    'message-fg': desktop?.message.fg ?? '',
    'code-bg': desktop?.code ?? '',
    selection: desktop?.selection ?? '',
    sidebar: t.s,
    ...displayPalette(t),
    'card-glaze': t.light ? '#ffffffae' : '#ffffff12',
    'card-rim': t.light ? '#0000001c' : '#ffffff21',
    'card-light': t.light ? '#ffffff8a' : '#ffffff09',
    input: t.surface,
    line: t.line,
    muted: t.muted,
    good: t.good,
    hover: t.light ? '#0000000c' : '#ffffff0e',
    soft: desktop
      ? 'color-mix(in srgb,var(--fg) 6%,transparent)'
      : 'color-mix(in srgb,var(--accent) 13%,transparent)',
    wallpaper: scenes[p.scene]?.css || 'none',
    alpha: (p.scene === 3 ? 100 : p.opacity) + '%',
    'wall-blur': (p.scene < 3 || p.scene === 4 ? p.blur : 0) + 'px',
    'wall-filter': wallpaperFilter(p.scene < 3 || p.scene === 4 ? p.blur : 0),
  }
  const layer = overrides[t.key]
  for (const [k, v] of Object.entries(vars)) {
    const replacement = layer?.[k]
    s.setProperty(
      '--' + k,
      typeof replacement === 'string' && /^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(replacement)
        ? replacement
        : v,
    )
  }
  s.colorScheme = t.light ? 'light' : 'dark'
  document.documentElement.dataset.theme = t.key
  document.documentElement.dataset.surface =
    p.scene === 5 ? 'glass' : p.scene === 3 ? 'solid' : p.scene === 4 ? 'image' : 'wallpaper'
  document.documentElement.dataset.motion = String(p.motion)
}

// Optional color overrides live outside the bundled theme definitions. Never
// rewrite this layer on upgrade. New keys always inherit from the built-ins.
export type Overrides = Partial<Record<(typeof themes)[number]['key'], Record<string, string>>>
let layer: Overrides | undefined
function savedOverrides(): Overrides {
  if (!layer) {
    try {
      layer = JSON.parse(localStorage.getItem('PaneTide.paletteOverrides') || '{}') || {}
    } catch {
      layer = {}
    }
  }
  return layer || {}
}
