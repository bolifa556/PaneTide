import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FolderClosed,
  ImagePlus,
  Minus,
  Plus,
  RotateCcw,
  ShieldCheck,
  SquarePen,
  TerminalSquare,
  Trash2,
} from 'lucide-react'
import type { Model } from './useWorkspace'
import { SettingChoice, SettingLine } from './SettingLine'
import { Arrow, Reveal } from './Disclosure'
import {
  defaults,
  displayOrder,
  fonts,
  lookProperties,
  scenes,
  selectTheme,
  setWindowOpacity,
  themes,
  wallpaperFilter,
  type Look,
} from './preferences'
import './appearance.css'

function updateFill(field: HTMLInputElement) {
  field.style.setProperty(
    '--fill',
    ((field.valueAsNumber - +field.min) / (+field.max - +field.min)) * 100 + '%',
  )
}

// The preview is painted directly at screen cadence. React and localStorage
// only see a final preference on release, not every sample of a long drag.
function BackgroundSlider({ m, field }: { m: Model; field: 'opacity' | 'blur' | 'windowOpacity' }) {
  const alpha = field === 'opacity'
  const windowAlpha = field === 'windowOpacity'
  const label = windowAlpha ? '窗口不透明度' : alpha ? '背景强度' : '背景模糊'
  const unit = field === 'blur' ? 'px' : '%'
  const prop = alpha ? '--alpha' : '--wall-blur'
  const original = alpha ? 100 - m.saved.look.opacity : m.saved.look[field]
  const input = useRef<HTMLInputElement>(null)
  const output = useRef<HTMLOutputElement>(null)
  const dragging = useRef(false)
  const track = useRef({ left: 0, width: 1 })
  const frame = useRef(0)
  const paint = () => {
    frame.current = 0
    if (!input.current || !output.current) return
    updateFill(input.current)
    const value = input.current.value + unit
    output.current.value = value
    preview(Number(input.current.value))
  }
  const preview = (v: number) => {
    if (windowAlpha) return setWindowOpacity(v)
    document.documentElement.style.setProperty(prop, (alpha ? 100 - v : v) + unit)
    if (!alpha) document.documentElement.style.setProperty('--wall-filter', wallpaperFilter(v))
  }
  // WebKit delegates native thumb drags to the OS, which can defer input
  // until release. Capture the track once and sample the latest position.
  const updateAt = (x: number) => {
    const el = input.current
    if (!el || !dragging.current) return
    const { left, width } = track.current
    const fraction = Math.max(0, Math.min(1, (x - left - 8) / Math.max(1, width - 16)))
    el.value = String(Math.round(+el.min + fraction * (+el.max - +el.min)))
    if (!frame.current) frame.current = requestAnimationFrame(paint)
  }
  const clear = () => {
    cancelAnimationFrame(frame.current)
    frame.current = 0
    if (input.current) delete input.current.dataset.sliding
    dragging.current = false
  }
  useLayoutEffect(() => {
    if (input.current) {
      input.current.value = String(original)
      updateFill(input.current)
    }
    if (output.current) output.current.value = original + unit
    return () => {
      if (dragging.current) {
        clear()
        preview(original)
      }
    }
  }, [original, field, unit])
  function finish(cancel: boolean) {
    if (!input.current || !dragging.current) return
    clear()
    if (cancel) input.current.value = String(original)
    paint()
    const next = Number(input.current.value)
    if (next !== original)
      m.prefs({ [field]: alpha ? 100 - next : next, ...(windowAlpha ? {} : { customScene: true }) })
  }
  return (
    <div className="setting-line surface-range" data-field={field}>
      <div>{label}</div>
      <div className="val">
        <input
          type="range"
          ref={input}
          aria-label={label}
          min={windowAlpha ? 50 : 0}
          max={field === 'blur' ? 32 : alpha ? 75 : 100}
          step={1}
          defaultValue={original}
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return
            e.preventDefault()
            e.currentTarget.focus({ preventScroll: true })
            track.current = e.currentTarget.getBoundingClientRect()
            dragging.current = true
            e.currentTarget.dataset.sliding = 'true'
            e.currentTarget.setPointerCapture(e.pointerId)
            updateAt(e.clientX)
          }}
          onPointerMove={(e) => updateAt(e.clientX)}
          onChange={(e) => {
            if (!dragging.current) m.prefs({ [field]: Number(e.currentTarget.value) })
            else if (!frame.current) frame.current = requestAnimationFrame(paint)
          }}
          onPointerUp={(e) => {
            updateAt(e.clientX)
            finish(false)
          }}
          onLostPointerCapture={() => finish(false)}
          onPointerCancel={() => finish(true)}
          onBlur={() => finish(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && dragging.current) {
              e.stopPropagation()
              finish(true)
            }
          }}
        />
        <output ref={output} />
      </div>
    </div>
  )
}
type Props = { m: Model }
function Choice<K extends string>({
  name,
  options,
  value,
  choose,
}: {
  name: string
  options: Record<K, string>
  value: K
  choose: (value: K) => void
}) {
  const keys = Object.keys(options) as K[]
  return (
    <SettingLine name={name}>
      <div
        role="group"
        aria-label={name}
        className="surface-tabs"
        style={{ '--selected': keys.indexOf(value) } as CSSProperties}
      >
        {keys.map((k) => (
          <button key={k} aria-pressed={k === value} onClick={() => choose(k)}>
            {options[k]}
          </button>
        ))}
      </div>
    </SettingLine>
  )
}

function Group({
  m,
  name,
  fields,
  children,
  fold = false,
}: Props & { name: string; fields: (keyof Look)[]; children: ReactNode; fold?: boolean }) {
  const [open, toggle] = useState(!fold)
  const initial = selectTheme(defaults, m.look.theme)
  const changed = fields.some((key) => m.look[key] !== initial[key])
  const reset = () => m.prefs(Object.fromEntries(fields.map((k) => [k, initial[k]])))
  const content = <div className="look-lines">{children}</div>
  return (
    <section className="look-group">
      <div className="look-heading">
        <h3>
          {fold ? (
            <button aria-expanded={open} onClick={() => toggle(!open)}>
              <Arrow open={open} />
              {name}
            </button>
          ) : (
            name
          )}
        </h3>
        {changed && open && (
          <button className="icon" aria-label={'重置' + name} data-hint={'重置' + name} onClick={reset}>
            <RotateCcw />
          </button>
        )}
      </div>
      {fold ? <Reveal open={open}>{content}</Reveal> : content}
    </section>
  )
}

function Preview({ look, active }: { look: Look; active: boolean }) {
  return (
    <div
      className="theme-preview"
      data-sample={themes[look.theme].key}
      data-scene={look.scene}
      style={active ? (lookProperties(look) as CSSProperties) : undefined}
      aria-hidden="true"
    >
      <div className="look-window">
        <div className="sample-rail">
          <div>
            <i className="brand-mark" />
            PaneTide
          </div>
          <span>
            <SquarePen /> 新建对话
          </span>
          <small>项目</small>
          <span>
            <FolderClosed />
            我的项目
          </span>
          <span className="sample-current">检查最近的改动</span>
          <span>整理开发文档</span>
        </div>
        <div className="sample-chat">
          <div className="sample-heading">
            <i className="sample-agent" />
            {'检查最近的改动'} <ChevronDown />
          </div>
          <div className="sample-thread">
            <span className="sample-bubble">检查一下最近的改动</span>
            <span className="sample-tool">
              <TerminalSquare /> 已运行命令 <ChevronRight />
            </span>
            <div className="sample-answer">
              <Check />{' '}
              <span>
                <code>npm test</code> 已完成，12 项测试全部通过。
              </span>
            </div>
            <div className="sample-entry">
              <span>继续对话</span>
              <div>
                <Plus />
                <ShieldCheck />
                只读<span>GPT</span>
                <i>
                  <ArrowUp />
                </i>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
function ThemeStrip({ m }: Props) {
  const [hover, preview] = useState<number>()
  const l = m.look
  const show = hover == null ? l : selectTheme(l, hover)
  return (
    <>
      <Preview look={show} active={hover !== undefined && hover !== l.theme} />
      <div className="look-heading">
        <h3>主题</h3>
      </div>
      <div className="themes" onPointerLeave={() => preview(undefined)}>
        {displayOrder.map((i) => {
          const t = themes[i]
          return (
            <button
              key={t.key}
              aria-pressed={i === l.theme}
              onPointerEnter={(e) => {
                if (e.pointerType === 'mouse') preview(i)
              }}
              onPointerLeave={() => preview(undefined)}
              onFocus={(e) => {
                if (e.currentTarget.matches(':focus-visible')) preview(i)
              }}
              onBlur={() => preview(undefined)}
              onClick={() => {
                preview(undefined)
                m.prefs(selectTheme(l, i))
              }}
            >
              <span
                className="thumbnail"
                data-scene={selectTheme(l, i).scene}
                aria-hidden
                style={lookProperties(selectTheme(l, i)) as CSSProperties}
              >
                <i />
                <b />
                <span className="mini-message" />
                <span className="mini-input" />
                {i === l.theme && (
                  <em>
                    <Check />
                  </em>
                )}
              </span>
              {t.name}
            </button>
          )
        })}
      </div>
    </>
  )
}

// Test only the local candidates the application supports. No font enumeration
// permission or remote font request is required.
let readingFonts: Promise<string[]> | undefined
function FontChoice({ m }: { m: Model }) {
  const [available, set] = useState<string[]>([])
  useEffect(() => {
    let live = true
    const names = [
      'PingFang SC',
      'Hiragino Sans GB',
      'Songti SC',
      'Microsoft YaHei UI',
      'Microsoft YaHei',
      'DengXian',
      'Noto Sans CJK SC',
      'Noto Serif CJK SC',
      'Source Han Sans SC',
      'Source Han Serif SC',
      'Inter',
      'Segoe UI',
      'Helvetica Neue',
      'Arial',
    ]
    readingFonts ??= Promise.all(
      names.map(async (name) => {
        try {
          await new FontFace('PaneTideCheck', 'local("' + name + '")').load()
          return name
        } catch {
          return ''
        }
      }),
    ).then((list) => list.filter(Boolean))
    void readingFonts.then((list) => {
      if (live) set(list)
    })
    return () => {
      live = false
    }
  }, [])
  const labels: Record<string, string> = {
    'PingFang SC': '苹方',
    'Hiragino Sans GB': '冬青黑体',
    'Songti SC': '宋体',
    'Microsoft YaHei UI': '微软雅黑 UI',
    'Microsoft YaHei': '微软雅黑',
    DengXian: '等线',
    'Noto Sans CJK SC': 'Noto Sans 简体中文',
    'Noto Serif CJK SC': 'Noto Serif 简体中文',
    'Source Han Sans SC': '思源黑体',
    'Source Han Serif SC': '思源宋体',
  }
  return (
    <SettingLine name="聊天字体">
      <SettingChoice
        label="聊天字体"
        value={m.look.chatFont}
        options={Object.fromEntries([defaults.chatFont, ...available].map((f) => [f, labels[f] || f]))}
        onChange={(chatFont) => m.prefs({ chatFont })}
      />
    </SettingLine>
  )
}

export function Appearance({ m, openFonts }: Props & { openFonts: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const l = m.look
  const wallpaper = l.scene < 3 || l.scene === 4
  const setScene = (scene: number) =>
    m.prefs({ scene, customScene: true, ...(scene < 3 || scene === 4 ? { lastWall: scene } : {}) })
  const spacing = { compact: '紧凑', standard: '标准', relaxed: '宽松' }
  return (
    <div className="look-settings">
      <ThemeStrip m={m} />
      <Group m={m} name="背景" fields={['scene', 'lastWall', 'customScene', 'opacity', 'blur']}>
        <Choice
          name="背景样式"
          value={wallpaper ? 'wall' : l.scene === 5 ? 'glass' : 'solid'}
          options={{
            solid: '纯色',
            wall: '壁纸',
            glass: m.localDevice.platform === 'linux' ? '半透明' : '毛玻璃',
          }}
          choose={(key) =>
            setScene(
              key === 'solid'
                ? 3
                : key === 'glass'
                  ? 5
                  : l.lastWall === 4 && !m.wallpaper.url
                    ? 0
                    : l.lastWall,
            )
          }
        />
        {wallpaper && (
          <SettingLine name="壁纸">
            <div className="backgrounds">
              {scenes.slice(0, 3).map((s, i) => (
                <button
                  key={i}
                  aria-pressed={l.scene === i}
                  data-hint={s.name}
                  aria-label={s.name}
                  onClick={() => setScene(i)}
                  style={{ background: s.css === 'none' ? 'var(--panel)' : s.css }}
                />
              ))}
              {m.wallpaper.url && (
                <button
                  data-hint="本机壁纸"
                  aria-label="本机壁纸"
                  aria-pressed={l.scene === 4}
                  style={{ background: 'url(' + m.wallpaper.url + ') center/cover' }}
                  onClick={() => setScene(4)}
                />
              )}
              <input
                type="file"
                hidden
                accept="image/png,image/jpeg,image/webp"
                ref={input}
                onChange={async (e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file && (await m.wallpaper.choose(file))) setScene(4)
                }}
              />
              <button
                aria-label="选择本地背景图片"
                data-hint="选择本地背景图片"
                onClick={() => input.current?.click()}
              >
                <ImagePlus />
              </button>
              {m.wallpaper.url && (
                <button
                  aria-label="清除本机壁纸"
                  data-hint="清除本机壁纸"
                  onClick={async () => {
                    if (await m.wallpaper.choose(null))
                      m.prefs({ lastWall: 0, ...(l.scene === 4 ? { scene: 3 } : {}) })
                  }}
                >
                  <Trash2 />
                </button>
              )}
            </div>
          </SettingLine>
        )}
        {l.scene !== 3 && <BackgroundSlider field="opacity" m={m} />}
        {wallpaper && <BackgroundSlider field="blur" m={m} />}
      </Group>
      <Group m={m} name="文字与排版" fields={['chatFont', 'chatSize', 'spacing', 'measure']}>
        <FontChoice m={m} />
        <SettingLine name="聊天字号">
          <div className="font-step">
            <button
              aria-label="减小聊天字号"
              disabled={l.chatSize <= 13}
              onClick={() => m.prefs({ chatSize: l.chatSize - 1 })}
            >
              <Minus />
            </button>
            <output>{l.chatSize} px</output>
            <button
              aria-label="增大聊天字号"
              disabled={l.chatSize >= 22}
              onClick={() => m.prefs({ chatSize: l.chatSize + 1 })}
            >
              <Plus />
            </button>
          </div>
        </SettingLine>
        <Choice
          name="行间距"
          value={l.spacing}
          options={spacing}
          choose={(spacing) => m.prefs({ spacing })}
        />
        <Choice
          name="正文宽度"
          value={l.measure}
          options={{ medium: '适中', standard: '标准', wide: '宽屏' }}
          choose={(measure) => m.prefs({ measure })}
        />
        <button className="look-next" onClick={openFonts}>
          代码与终端字体
          <ChevronRight />
        </button>
      </Group>
      <Group m={m} name="界面" fields={['density', 'motion']}>
        <Choice
          name="侧栏密度"
          value={l.density}
          options={spacing}
          choose={(density) => m.prefs({ density })}
        />
        <SettingLine name="界面动效">
          <button
            role="switch"
            aria-label="界面动效"
            aria-checked={l.motion}
            className="switch"
            onClick={() => m.prefs({ motion: !l.motion })}
          >
            <i />
          </button>
        </SettingLine>
      </Group>
      <Group m={m} name="高级设置" fields={['windowOpacity']} fold>
        <BackgroundSlider m={m} field="windowOpacity" />
      </Group>
    </div>
  )
}

export function CodeTypography({ m }: Props) {
  const l = m.look
  const range = (key: 'size' | 'line', label: string, min: number, max: number, step: number) => (
    <SettingLine name={label}>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={l[key]}
        style={{ '--fill': ((l[key] - min) / (max - min)) * 100 + '%' } as CSSProperties}
        onChange={(e) => m.prefs({ [key]: e.target.valueAsNumber })}
      />
      <output>
        {l[key]}
        {key === 'size' ? ' px' : ''}
      </output>
    </SettingLine>
  )
  return (
    <div className="look-settings">
      <pre className="type-sample" style={{ fontSize: l.size, lineHeight: l.line }}>
        <span>$ </span>npm test{'\n'}
        <span>✓</span> 12 项测试全部通过{'\n'}
        <span>✓</span> Done in 0.86s
      </pre>
      <Group m={m} name="等宽字体" fields={['font', 'line', 'size']}>
        <SettingLine name="字体">
          <SettingChoice
            label="字体"
            value={l.font}
            options={Object.fromEntries(fonts.map((f) => [f, f]))}
            onChange={(font) => m.prefs({ font })}
          />
        </SettingLine>
        {range('size', '终端字号', 11, 21, 1)}
        {range('line', '终端行距', 1, 1.65, 0.01)}
      </Group>
    </div>
  )
}
