import { preferences } from './desktopStore'
import { invoke } from '@tauri-apps/api/core'
import { defaults, themes, restoreLook, type Look } from './appearance'
export * from './appearance'
// Keep only visual preferences here. Workspace trees, credentials and
// agent choices never participate in drawing the entry screen.
const appearanceKey = 'panetide/last-appearance'
let nativeTheme: number | undefined
export function rememberAppearance(look: Look, key: string) {
  try {
    if (nativeTheme !== look.theme) {
      nativeTheme = look.theme
      void invoke('remember_theme', { theme: look.theme }).catch(() => {
        nativeTheme = undefined
      })
    }
    localStorage.setItem('PaneTide.entryTheme', String(look.theme))
    localStorage.setItem('PaneTide.entrySurface', String(look.scene === 4 ? 3 : look.scene))
    preferences.setItem(appearanceKey, JSON.stringify({ look, wall: look.scene === 4 ? key : '' }))
  } catch {
    /* A full storage quota need not interrupt live preview. */
  }
}
export function lastAppearance(): { look: Look; wall: string } {
  try {
    const item = JSON.parse(preferences.getItem(appearanceKey) || 'null')
    if (item && themes[item.look?.theme]) return { look: restoreLook(item.look), wall: item.wall || '' }
  } catch {
    /* Fall back to the built-in theme. */
  }
  try {
    const theme = Number(localStorage.getItem('PaneTide.entryTheme') ?? defaults.theme)
    const scene = Number(localStorage.getItem('PaneTide.entrySurface') ?? (theme < 3 ? theme : 3))
    return {
      look: themes[theme]
        ? { ...defaults, theme, scene: [0, 1, 2, 3, 5].includes(scene) ? scene : 3 }
        : defaults,
      wall: '',
    }
  } catch {
    return { look: defaults, wall: '' }
  }
}

let opacity = 100
export function setWindowOpacity(value: number) {
  const percent = Math.round(Math.min(100, Math.max(50, value || 100)))
  if (opacity === percent) return
  opacity = percent
  void invoke('window_opacity', { percent }).catch(() => {
    if (opacity === percent) opacity = 100
  })
}

let material = false
export async function setMaterial(glass: boolean) {
  if (material === glass) return
  material = glass
  try {
    await invoke('window_material', { glass })
  } catch (err) {
    if (material === glass) material = !glass
    throw err
  }
}

export function syncControlColors() {
  const style = document.documentElement.style
  const hex = (name: string) =>
    parseInt(
      style
        .getPropertyValue('--' + name)
        .trim()
        .slice(1, 7),
      16,
    )
  const accent = hex('accent'),
    panel = hex('panel')
  if (Number.isFinite(accent) && Number.isFinite(panel))
    void invoke('control_appearance', { light: style.colorScheme === 'light', accent, panel }).catch(
      () => {},
    )
}
