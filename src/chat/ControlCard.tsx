import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  createContext,
  useContext,
  type ReactNode,
} from 'react'
import { invoke } from '@tauri-apps/api/core'
import {
  ArrowUpRight,
  Globe,
  Monitor,
  MousePointer2,
  Pause,
  Play,
  Square,
  TerminalSquare,
} from 'lucide-react'
import { ImagePreview } from '../ImagePreview'
import { Arrow, Reveal } from '../Disclosure'
import { Folds } from './viewState'
import { activityKind, activityTitle, type ActivityGroup } from './controlStream'
import './controlCard.css'

export const ControlContext = createContext<{
  visible: boolean
  paused: boolean
  title?: string
  stop: () => void
}>({ visible: false, paused: false, stop: () => {} })
type Frame = { url: string; ratio: number; file: File; pointer?: number[] }
type Badge = { icon: string; name: string }
const badges = new Map<string, Promise<Badge | undefined>>()
function icon(bundle: string) {
  if (!badges.has(bundle)) {
    if (badges.size >= 24) badges.delete(badges.keys().next().value!)
    badges.set(
      bundle,
      invoke<Badge>('control_badge', { bundle, activate: false }).catch(() => {
        badges.delete(bundle)
        return undefined
      }),
    )
  }
  return badges.get(bundle)!
}
async function decode(image: string, text: string) {
  const data = Uint8Array.from(atob(image), (c) => c.charCodeAt(0))
  const file = new File([data], '操作预览.jpg', { type: 'image/jpeg' })
  const url = URL.createObjectURL(file)
  try {
    const pic = new Image()
    pic.src = url
    await pic.decode()
    let pointer: number[] | undefined
    try {
      const v = JSON.parse(text)
      if (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(n) && n >= 0 && n <= 1))
        pointer = v
    } catch {
      /* Older senders may return only the dimensions. */
    }
    return { pic, frame: { url, file, ratio: pic.width / pic.height, pointer } }
  } catch (e) {
    URL.revokeObjectURL(url)
    throw e
  }
}
function thumbnail(image: HTMLImageElement) {
  const canvas = document.createElement('canvas')
  canvas.width = 120
  canvas.height = 80
  try {
    const scale = Math.max(120 / image.width, 80 / image.height)
    const w = image.width * scale,
      h = image.height * scale
    canvas.getContext('2d')!.drawImage(image, (120 - w) / 2, (80 - h) / 2, w, h)
    return canvas.toDataURL('image/jpeg', 0.72)
  } finally {
    canvas.width = canvas.height = 0
  }
}
export function ControlCard({ group, children }: { group: ActivityGroup; children: ReactNode }) {
  const { visible, paused, title, stop } = useContext(ControlContext)
  const folds = useContext(Folds)
  const el = useRef<HTMLElement>(null)
  const [badge, setBadge] = useState<Badge>()
  const [inView, seen] = useState(false)
  const [picture, setPicture] = useState<Frame>()
  const [hold, setHold] = useState(false)
  const [show, expand] = useState(false)
  const [inspect, enlarge] = useState(false)
  const [unavailable, fail] = useState(false)
  const [openError, report] = useState(false)
  const last = group.actions.at(-1)!
  const kind = activityKind(last)
  const desktop = kind === 'desktop'
  const terminal = kind === 'terminal'
  const handoff = last.state === 'handoff' && !group.settled
  const ended = !!group.settled
  const pending = !ended && last.state === 'running'
  const open = show || !!(folds?.hit && (group.attached.includes(folds.hit) || group.id === folds.hit))
  const isPrivate =
    last.state === 'handoff' ||
    [
      'browser_fill',
      'browser_key',
      'browser_upload',
      'browser_close',
      'browser_release',
      'desktop_key',
      'desktop_fill',
      'desktop_release',
      'desktop_minimize',
    ].includes(last.tool)
  const canSee = visible && inView && !ended && !isPrivate && !hold && !paused
  const app = badge?.name || group.app
  const previous = useRef(0)
  const [thumb, setThumb] = useState(group.thumb)
  useEffect(() => {
    if (!last.app || !visible || !inView) return
    let alive = true
    void icon(last.app).then((b) => {
      if (alive) setBadge(b)
    })
    return () => {
      alive = false
    }
  }, [last.app, visible, inView])
  useEffect(() => {
    if (!visible) return
    const anchor = el.current!
    const io = new IntersectionObserver(([e]) => seen(e.isIntersecting), {
      root: anchor.closest('.thread-log'),
    })
    io.observe(anchor)
    const hidden = () => {
      if (document.hidden) seen(false)
      else {
        io.unobserve(anchor)
        io.observe(anchor)
      }
    }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      io.disconnect()
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [visible])
  useEffect(() => {
    if (!picture) return
    return () => URL.revokeObjectURL(picture.url)
  }, [picture])
  useLayoutEffect(() => {
    if (isPrivate || (paused && !ended)) {
      setThumb(undefined)
      group.thumb = undefined
    }
    if (!canSee && !inspect) setPicture(undefined)
    if (!visible || paused || isPrivate || ended || !inView) enlarge(false)
  }, [canSee, inspect, isPrivate, ended, paused, visible, inView, group])
  useEffect(() => {
    const ticket = last.ticket
    if (!canSee || !ticket || terminal) return
    let active = true
    const timer = setTimeout(
      async () => {
        if (document.hidden || !active || !el.current?.getClientRects().length) return
        previous.current = Date.now()
        delete last.ticket
        try {
          const reply = await invoke<{ image: string; text: string }>('control_frame', {
            ticket,
            chat: last.chatId,
          })
          if (!active || !reply?.image) return
          const { pic, frame } = await decode(reply.image, reply.text)
          if (!active || document.hidden) {
            URL.revokeObjectURL(frame.url)
            return
          }
          fail(false)
          setPicture(frame)
          group.thumb = thumbnail(pic)
          setThumb(group.thumb)
        } catch {
          if (active) {
            setPicture(undefined)
            group.thumb = undefined
            setThumb(undefined)
            fail(true)
          }
        }
      },
      Math.max(0, previous.current + 1020 - Date.now()),
    )
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [canSee, last.id, last.state, terminal, group])
  const run = async () => {
    try {
      await invoke('control_badge', { bundle: last.app, activate: true })
    } catch {
      report(true)
    }
  }
  const Icon = terminal ? TerminalSquare : desktop ? Monitor : Globe
  const finished =
    last.state === 'handoff' && ended
      ? '操作已暂停'
      : last.state === 'failed'
        ? '操作未完成'
        : last.state === 'stopped'
          ? '操作已停止'
          : ended
            ? terminal
              ? '终端操作已结束'
              : desktop
                ? '电脑操作已结束'
                : '浏览器操作已结束'
            : undefined
  const label = handoff ? '等待你接管' : finished || (!pending && title) || activityTitle(last)
  const info = terminal
    ? last.target
    : ended
      ? last.target || group.device
      : [
          handoff ? '请手动处理后继续' : paused ? '预览已暂停' : hold ? '已暂停预览' : '正在使用 ' + app,
          group.device,
          unavailable && !isPrivate && !hold ? '暂无画面' : '',
        ]
          .filter(Boolean)
          .join(' · ')
  const showPhoto = picture && canSee && !terminal
  return (
    <section
      ref={el}
      className="pt-app-card"
      data-message={group.id}
      data-ended={ended || undefined}
      data-kind={kind}
    >
      <div className="pt-card-head">
        <button className="pt-card-title" aria-expanded={open} onClick={() => expand(!open)}>
          {badge?.icon ? (
            <img className="pt-app-icon" alt="" src={'data:image/png;base64,' + badge.icon} />
          ) : (
            <Icon size={18} />
          )}
          <div>
            <strong className={!handoff && !finished && !paused && !hold ? 'pt-shine' : undefined}>
              {label}
            </strong>
            {info && <small>{info}</small>}
          </div>
          <Arrow open={open} />
        </button>
        {ended && thumb ? (
          <img className="pt-app-thumb" src={thumb} alt="最后一次操作缩略图" />
        ) : handoff && last.app && !last.remote ? (
          <button className="pt-app-front" onClick={run}>
            {openError ? '请手动打开' : desktop ? '前往应用' : '前往浏览器'}
            <ArrowUpRight size={13} />
          </button>
        ) : (
          !ended &&
          !handoff && (
            <div className="pt-card-actions">
              {!terminal && (picture || hold) && (
                <button
                  aria-label={hold ? '继续预览' : '暂停预览'}
                  title={hold ? '继续预览' : '暂停预览'}
                  onClick={() => setHold(!hold)}
                >
                  {hold ? <Play size={13} /> : <Pause size={13} />}
                </button>
              )}
              <button
                aria-label="停止当前任务"
                title="停止当前任务"
                disabled={paused}
                onClick={() => {
                  if (pending && !last.remote)
                    void invoke('plugin_stop', { id: last.id }).catch(() => {})
                  stop()
                }}
              >
                <Square size={11} fill="currentColor" />
              </button>
            </div>
          )
        )}
      </div>
      {showPhoto && (
        <button
          className="pt-live-frame"
          aria-label="放大操作预览"
          onClick={() => enlarge(true)}
          style={{ aspectRatio: String(Math.max(0.8, Math.min(2.7, picture.ratio))) }}
        >
          <img src={picture.url} alt={app + ' 操作预览'} />
          {picture.pointer && picture.ratio >= 0.8 && picture.ratio <= 2.7 && (
            <span
              className="pt-ui-pointer"
              style={{ left: picture.pointer[0] * 100 + '%', top: picture.pointer[1] * 100 + '%' }}
            >
              {/(?:click|press|choose)$/.test(last.tool) && <i key={last.id} />}
              <MousePointer2 fill="#15171c" stroke="#fff" size={19} />
            </span>
          )}
        </button>
      )}
      {inspect && picture && (
        <ImagePreview files={[picture.file]} initial={0} close={() => enlarge(false)} />
      )}
      <Reveal open={open}>
        <div className="pt-card-steps">
          {group.actions.map((e) => (
            <div className="pt-card-step" key={e.id}>
              <span>{activityTitle(e)}</span>
              <small>
                {e.state === 'running'
                  ? ended
                    ? '已结束'
                    : '执行中'
                  : e.state === 'failed'
                    ? '失败'
                    : e.state === 'handoff'
                      ? '等待接管'
                      : e.state === 'stopped'
                        ? '已停止'
                        : '已完成'}
              </small>
            </div>
          ))}
          {children}
        </div>
      </Reveal>
    </section>
  )
}
