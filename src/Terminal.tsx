import { localOS } from './devicePath'
import { expand } from './chat/editing'
import { PendingMessage } from './chat/PendingMessage'
import { StartupStatus } from './chat/WorkStatus'
import { Connecting } from './Connecting'
import { agentTitle } from './agents'
import { useNativeOccupation, noteTraffic } from './connectionHealth'
import { followMessages } from './messageRows'
import { ContextMenu as Context } from 'radix-ui'
import { openWebLink, wireLinks } from './webLinks'
import { Explain } from './RuntimeChecks'
import { LockKeyhole, Clipboard, Copy, TextSelect, ExternalLink, Link2 } from 'lucide-react'
import { footerPhase, type Activity } from './activity'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { onServer, slotOf, raw } from './routes'
import { Channel } from '@tauri-apps/api/core'
import { Terminal as Xterm, type ITheme } from '@xterm/xterm'
import { gridFit } from './gridFit'
import { FitAddon } from '@xterm/addon-fit'
import { LoaderCircle, RotateCw, Laptop, TriangleAlert } from 'lucide-react'
import { fontStack, themes, type Look } from './preferences'
import '@xterm/xterm/css/xterm.css'
import { queue } from './connectionQueue'
import { DraftQueue, discardDraft } from './drafts'
import { trackTerminalMetadata, readFrame, paste } from './nativeComposer'
import { Composer } from './Composer'
import { historyView } from './historyView'
import { dragWindow } from './windowDrag'
type Phase = 'opening' | 'ready' | 'in-use' | 'closed' | 'offline' | 'failed'
type Options = {
  draft: import('./drafts').SavedDraft
  agent: import('./types').Agent
  first: boolean
  finishLaunch: (id: string) => void
  codexStation?: boolean
  station?: boolean
  recovering?: boolean
  route: string
  offline: boolean
  issue?: string
  via?: string
  reconnect: () => void
  workspace?: import('./types').Workspace
  nativeInput: boolean
  generic: boolean
  id: string
  active: boolean
  parkedWindow: boolean
  settingsHidden: boolean
  retained: boolean
  visible: boolean
  blocked: boolean
  look: Look
  fresh: boolean
  onActivity: (id: string, value: Activity) => void
  onSubmitted: (id: string) => void
  onReady: (id: string, phase: Phase) => void
}
export const colorTheme = (look: Look): ITheme => {
  const t = themes[look.theme]
  return {
    // Keep the view transparent while answering OSC 11 with the theme RGB.
    // Native programs can derive contrast without recoloring their output.
    background: t.p + '00',
    foreground: t.f,
    cursor: t.accent,
    selectionBackground: 'selection' in t ? t.selection : t.light ? '#7856da50' : '#c2aeff4d',
    black: t.light ? '#161719' : '#464757',
    brightBlack: t.muted,
    red: t.light ? '#b32935' : '#ff838a',
    green: t.good,
    blue: t.light ? '#175494' : '#83bbff',
    magenta: t.light ? '#8d43a3' : '#cb9bff',
    cyan: t.light ? '#007078' : '#6ce3ee',
    yellow: t.light ? '#7c5200' : '#eecb7a',
    brightYellow: t.light ? '#8c5500' : '#f2cd7e',
    brightGreen: t.good,
    brightRed: t.light ? '#b5254b' : '#ff8997',
    brightBlue: t.light ? '#2462ab' : '#91bfff',
    brightCyan: t.light ? '#037274' : '#76e2ec',
    brightMagenta: t.light ? '#7839a4' : '#cc9cff',
    white: t.f,
    brightWhite: t.f,
  }
}
const BUFFER = 1024 * 512
function Recovery({
  pending,
  station,
  offline,
  issue,
  via,
  retry,
}: {
  pending: boolean
  station?: boolean
  offline: boolean
  issue?: string
  via?: string
  retry: () => void
}) {
  const [mode, show] = useState<'hidden' | 'waiting' | 'back'>('hidden')
  const elapsed = useRef(0)
  useEffect(() => {
    if (!pending) {
      const announce = elapsed.current > 0 && performance.now() - elapsed.current >= 2000
      elapsed.current = 0
      show(announce && !offline ? 'back' : 'hidden')
      if (announce) {
        const end = setTimeout(() => show('hidden'), 1200)
        return () => clearTimeout(end)
      }
      return
    }
    elapsed.current = performance.now()
    const reveal = setTimeout(() => show('waiting'), 800)
    return () => clearTimeout(reveal)
  }, [pending, offline])
  const auth = /验证|登录|凭据|验证码/.test(issue ?? '')
  const failed = offline && !pending
  if (!failed && mode === 'hidden') return null
  return (
    <div className="recovery-anchor">
      <div
        role="status"
        className="recovery-note"
        title={failed ? issue : via ? '通过 ' + via + ' 中转' : undefined}
      >
        {pending && <LoaderCircle className="spin" size={13} />}
        <span>
          {failed
            ? auth
              ? '需要验证身份'
              : '连接已断开'
            : pending
              ? station
                ? '正在恢复设备连接，输入已暂停'
                : '正在恢复连接'
              : via
                ? '已通过 ' + via + ' 连接'
                : '已重新连接'}
        </span>
        {failed && (
          <button type="button" onClick={retry}>
            {auth ? '继续连接' : '重新连接'}
          </button>
        )}
      </div>
    </div>
  )
}
function TerminalImpl(props: Options) {
  const host = useRef<HTMLDivElement>(null)
  const current = useRef(props)
  current.current = props
  const term = useRef<Xterm | null>(null)
  const channel = useRef('')
  const renderedTheme = useRef(props.look.theme)
  const lastNative = useRef(props.nativeInput)
  const review = useRef<ReturnType<typeof historyView> | undefined>(undefined)
  const selected = () => review.current?.selection() || term.current?.getSelection() || ''
  const submit = useRef<(s: string) => Promise<void>>(() => Promise.reject('终端尚未连接'))
  const fitAddon = useRef<FitAddon | null>(null)
  const painted = useRef(false)
  const [phase, setPhase] = useState<Phase>('opening')
  const [selection, setSelection] = useState(false)
  const menuText = useRef('')
  const [menuLink, setMenuLink] = useState('')
  const [linkError, setLinkError] = useState('')
  const openLink = (url: string) => {
    void openWebLink(url).catch(() => setLinkError('无法打开网页'))
  }
  useEffect(() => {
    if (!linkError) return
    const timer = window.setTimeout(() => setLinkError(''), 2600)
    return () => window.clearTimeout(timer)
  }, [linkError])
  const [why, setWhy] = useState('')
  const [attempt, setAttempt] = useState({ seq: 0, takeover: false, restarts: 0, watch: false })
  const { id, active, visible, blocked, look } = props
  const invoke = onServer(slotOf(id))
  const armed = useRef(props.first && props.generic)
  const [promptTick, checkPrompt] = useState(0)
  const [unsent, keep] = useState('')
  const initialWriting = useRef(false)
  const [initialError, warnFirst] = useState('')
  useEffect(() => {
    if (!props.generic) return
    const q = new DraftQueue(props.draft.key)
    let alive = true
    void q
      .load()
      .then((records) => {
        const row = records.find((r) => !r.key)
        if (alive) keep(row ? expand(row) : '')
      })
      .catch(() => {
        if (alive) warnFirst('本机草稿读取失败')
      })
      .finally(() => q.release())
    return () => {
      alive = false
      q.release()
    }
  }, [props.generic, props.draft.key])
  async function sendInitial(manual = false) {
    if (
      !unsent ||
      initialWriting.current ||
      attempt.watch ||
      phase !== 'ready' ||
      blocked ||
      !visible ||
      locked.current
    )
      return
    initialWriting.current = true
    armed.current = false
    try {
      await submit.current(paste(unsent) + '\r')
      keep('')
      await discardDraft(props.draft.key)
      warnFirst('')
    } catch {
      warnFirst(manual ? '发送未确认，请先核对终端' : '未确认发送，请先核对终端')
    } finally {
      initialWriting.current = false
      props.finishLaunch(id)
    }
  }
  useEffect(() => {
    if (!props.generic || !props.first) return
    if (phase === 'failed' || phase === 'closed' || phase === 'offline' || phase === 'in-use') {
      armed.current = false
      props.finishLaunch(id)
      return
    }
    if (phase !== 'ready' || !unsent || !visible || blocked || attempt.watch) return
    const t = term.current
    const timer = window.setTimeout(() => {
      if (!t || t !== term.current) return
      const buffer = t.buffer.active
      const row = buffer.baseY + buffer.cursorY
      const text = (line: number) => buffer.getLine(line)?.translateToString(true) || ''
      const idle = props.agent === 'codex' ? readFrame(t) : null
      const recognized =
        props.agent === 'claude'
          ? /^\s*❯\s*$/.test(text(row)) &&
            /^\s*─{8}/.test(text(row - 1)) &&
            /^\s*─{8}/.test(text(row + 1)) &&
            /\? for shortcuts|shift\+tab to cycle/i.test(text(row + 2) + ' ' + text(row + 3))
          : idle?.kind === 'input' && !idle.busy
      if (armed.current && recognized) void sendInitial()
      else if (!armed.current || props.agent === 'custom') props.finishLaunch(id)
    }, 120)
    return () => clearTimeout(timer)
  }, [props.first, props.generic, phase, visible, blocked, unsent, promptTick])
  const lock = useNativeOccupation(
    id,
    !!props.codexStation &&
      phase === 'ready' &&
      visible &&
      active &&
      !props.parkedWindow &&
      !props.settingsHidden,
  )
  const locked = useRef(false)
  locked.current = !!lock
  useEffect(() => {
    if (term.current && phase === 'ready') term.current.options.disableStdin = !!lock || attempt.watch
  }, [lock, attempt.watch, phase])
  const resize = useRef<() => void>(() => {})
  const fitNow = useRef<() => void>(() => {})
  const editor = () => host.current?.parentElement?.querySelector<HTMLTextAreaElement>('.compose-input')
  const focusEditor = () => {
    const area = editor()
    if (area && !area.readOnly) area.focus({ preventScroll: true })
    else term.current?.focus()
  }
  const retry = (takeover = false, watch = !takeover && attempt.watch) =>
    setAttempt((a) => ({ seq: a.seq + 1, takeover, restarts: 0, watch }))
  useEffect(() => {
    const element = host.current!
    let alive = true,
      started = false,
      ready = false,
      closed = false,
      pending = 0,
      ack = 0
    let tail = '',
      probe = 0,
      checking = false,
      interactive = false
    let lastCheck = 0,
      inspections = 0
    let sample = 0
    current.current.onActivity(id, 'opening')
    const conn = crypto.randomUUID()
    channel.current = conn
    const updatePhase = (p: Phase) => {
      if (alive) {
        setPhase(p)
        current.current.onActivity(id, p === 'ready' ? 'idle' : p)
        current.current.onReady(id, p)
      }
    }
    let lostWhileParked = false
    const resumeChannel = (e: Event) => {
      if (
        !alive ||
        !lostWhileParked ||
        current.current.parkedWindow ||
        (e as CustomEvent).detail !== slotOf(id)
      )
        return
      lostWhileParked = false
      retry()
    }
    window.addEventListener('panetide:ssh-ready', resumeChannel)
    const p = current.current.look
    renderedTheme.current = p.theme
    const t =
      term.current ??
      new Xterm({
        allowTransparency: true,
        fontFamily: fontStack(p.font),
        fontSize: p.size,
        lineHeight: p.line,
        theme: colorTheme(p),
        cursorBlink: active && visible && !blocked,
        cursorStyle: 'bar',
        // Codex already has tmux history. A second local xterm viewport
        // can scroll stale repaints and reserves a scrollbar over the text.
        scrollback: current.current.generic ? 500 : 0,
        scrollOnUserInput: true,
        disableStdin: true,
        allowProposedApi: false,
        screenReaderMode: false,
        macOptionIsMeta: false,
      })
    // No remote clipboard writes. Navigation requires an explicit user gesture.
    const fit = fitAddon.current ?? new FitAddon()
    if (!term.current) {
      t.parser.registerOscHandler(52, () => true)
      wireLinks(t, element, openLink)
      if (!current.current.generic) trackTerminalMetadata(t)
      fitAddon.current = fit
      t.loadAddon(fit)
      term.current = t
      t.open(element)
    } else {
      t.options.disableStdin = true
    }
    updatePhase('opening')
    setWhy('')
    let attached = false
    const app = element.closest<HTMLElement>('.app')
    const grid = gridFit(
      () => {
        if (!alive || closed || !current.current.visible || (started && !attached)) return
        // A rail slide has a known endpoint. Avoid remote repaints at each intermediate width.
        if (
          started &&
          (app?.hasAttribute('data-sliding-rail') || document.body.classList.contains('resizing'))
        )
          return
        if (element.clientWidth < 40 || element.clientHeight < 25) return
        return fit.proposeDimensions()
      },
      (cols, rows) => {
        // FitAddon.fit() clears every rendered row *before* xterm's next
        // paint. The public resize API keeps old glyphs until that paint.
        t.resize(cols, rows)
        if (started) return invoke<void>('resize_terminal', { id: conn, rows, cols })
      },
    )
    fitNow.current = grid.flush
    resize.current = grid.resize
    function complete(code: number) {
      if (!alive) return
      closed = true
      if (code !== 255) review.current?.clear()
      ready = false
      t.options.disableStdin = true
      if (code === 72 || tail.includes('PANETIDE_IN_USE')) {
        updatePhase('in-use')
        return
      }
      if (code === 74) {
        if (attempt.restarts < 2) {
          // The entire launch must run again. A bare tmux respawn would lose this chat's tools.
          setAttempt({
            seq: attempt.seq + 1,
            takeover: false,
            restarts: attempt.restarts + 1,
            watch: false,
          })
        } else {
          setWhy('Codex 工作区响应超时。登录仍然有效。')
          updatePhase('failed')
        }
        return
      }
      if (code === 255) {
        if (
          !current.current.station &&
          /^mux_client_request_session: session request failed: Session open refused by peer\s*$/.test(
            tail.trim(),
          )
        ) {
          t.reset()
          setWhy('SSH 通道暂时不可用，请关闭空闲终端后重试。')
          updatePhase('failed')
          return
        }
        lostWhileParked =
          current.current.parkedWindow && !current.current.generic && !current.current.station
        if (!current.current.station)
          window.dispatchEvent(new CustomEvent('panetide:ssh-check', { detail: slotOf(id) }))
        updatePhase('offline')
        return
      }
      if (code === 0) {
        updatePhase('closed')
        return
      }
      setWhy('终端退出，状态码 ' + code)
      updatePhase('failed')
    }
    function drain() {
      ack = 0
      if (pending && alive) {
        void invoke('ack_terminal', { id: conn, bytes: pending }).catch(() => {})
        pending = 0
      }
    }
    async function inspect() {
      if (checking || !alive || closed || interactive || !ready) return
      checking = true
      inspections++
      try {
        const result = await invoke<string>('recover_terminal', { id: conn })
        if (!alive || closed) return
        if (result === 'timeout') {
          release()
          complete(74)
        } else if (result === 'failed') {
          closed = true
          release()
          t.options.disableStdin = true
          setWhy('Codex 启动失败，请查看终端输出。')
          updatePhase('failed')
        } else if (result === 'running' && inspections < 7) {
          clearTimeout(probe)
          probe = window.setTimeout(inspect, 9000)
        }
      } catch {
        release()
      } finally {
        checking = false
      }
    }
    function detectStartup() {
      if (!alive || interactive || closed || !ready) return
      const buffer = t.buffer.active
      // A new inline TUI can occupy only the first few lines of a tall PTY. Resumed
      // sessions can have a full screen of history. Look at both the cursor and footer.
      const end = buffer.baseY + t.rows
      const footer = Math.max(buffer.baseY, end - 12)
      const cursor = buffer.baseY + buffer.cursorY
      const scan = (start: number, stop: number) => {
        let content = ''
        for (let i = start; i < stop; i++) {
          content += (buffer.getLine(i)?.translateToString(true) || '') + '\n'
        }
        return content
      }
      const text =
        scan(footer, end) + scan(Math.max(buffer.baseY, cursor - 6), Math.min(footer, cursor + 5))
      if (/Pane is dead|timed out \(code|routing discovery timed out/i.test(text)) {
        if (performance.now() - lastCheck > 1700) {
          lastCheck = performance.now()
          clearTimeout(probe)
          probe = window.setTimeout(inspect, 750)
        }
      } else if (
        /for agents|for commands|(?:Read Only|Workspace|Full Access) ·|GPT-\d|\/init\s+[-–]|已连接|connected|ESC to cancel/i.test(
          text,
        )
      ) {
        interactive = true
        tail = ''
        clearTimeout(probe)
        setWhy('')
        release()
      }
    }
    const onData = (buf: ArrayBuffer) => {
      if (!alive) return
      noteTraffic(slotOf(id))
      const chunk = new Uint8Array(buf)
      if (!ready && !closed) {
        if (current.current.generic || attempt.watch) {
          interactive = true
          release()
        } else probe = window.setTimeout(inspect, 24000)
        painted.current = true
        ready = true
        t.options.disableStdin = attempt.watch
        updatePhase('ready')
      }
      if (!interactive && !closed && tail.length < 2048)
        tail += new TextDecoder().decode(chunk.subarray(0, 2048))
      // xterm retains its largest UTF-32 parser buffer for the lifetime of
      // the pane. Feed oversized PTY packets as zero-copy byte views. UTF-8
      // and escape sequences can cross writes, the ACK covers the entire packet.
      const slice = 8 * 1024
      let offset = 0
      while (offset + slice < chunk.byteLength) {
        t.write(chunk.subarray(offset, offset + slice))
        offset += slice
      }
      const bytes = chunk.byteLength
      t.write(offset ? chunk.subarray(offset) : chunk, () => {
        if (!alive) return
        detectStartup()
        if (current.current.generic && current.current.first && armed.current) checkPrompt((t) => t + 1)
        if (!sample && !current.current.generic && alive && !closed) {
          sample = window.setTimeout(
            () => {
              sample = 0
              if (!alive || closed) return
              const buffer = t.buffer.active
              let footer = ''
              const y = buffer.baseY + buffer.cursorY
              for (
                let line = Math.max(buffer.baseY, y - 5);
                line < Math.min(y + 7, buffer.baseY + t.rows);
                line++
              )
                footer += (buffer.getLine(line)?.translateToString(true) || '') + '\n'
              const status = footerPhase(footer)
              if (status) current.current.onActivity(id, status)
            },
            current.current.visible ? 210 : 900,
          )
        }
        pending += bytes
        if (document.hidden && pending >= 65536) {
          clearTimeout(ack)
          drain()
        } else if (!ack) ack = window.setTimeout(drain, current.current.active ? 15 : 45)
      })
    }
    let lastWrite = Promise.resolve()
    const write = (text: string) => {
      if (locked.current || attempt.watch || !ready || !alive || closed || current.current.recovering)
        return
      // A hidden terminal still has to answer DA and cursor-position requests.
      if ((!current.current.visible || current.current.blocked) && !text.startsWith('\x1b[')) return
      if (text.length > BUFFER) {
        setWhy('粘贴内容过长，请分段发送')
        return
      }
      // Use user keystrokes only for triggering a history refresh, never a transcript.
      if (text.includes('\r')) current.current.onSubmitted(id)
      lastWrite = lastWrite.then(async () => {
        if (!alive || closed) return
        try {
          await invoke('write_terminal', { id: conn, data: text })
        } catch (e) {
          if (current.current.station && String(e).includes('输入未发送')) return
          complete(255)
        }
      })
    }
    const available = () =>
      alive && ready && !closed && !current.current.blocked && current.current.visible
    const history = historyView(
      element,
      t,
      id,
      conn,
      () => available() && !current.current.generic,
      () => current.current.settingsHidden,
    )
    review.current = history
    submit.current = (text) => {
      if (
        locked.current ||
        !alive ||
        closed ||
        !ready ||
        !current.current.visible ||
        current.current.blocked
      )
        return Promise.reject('当前终端不可用')
      history.close()
      const sent = lastWrite.then(async () => {
        if (
          !alive ||
          closed ||
          current.current.blocked ||
          current.current.recovering ||
          current.current.offline
        )
          throw Error('连接已中断')
        await invoke('write_terminal', { id: conn, data: text })
        current.current.onSubmitted(id)
      })
      lastWrite = sent.catch(() => {})
      return sent
    }
    const dataListener = t.onData((text) => {
      if (armed.current && !/^\x1b\[[?\d;]*[Rc]$/.test(text)) {
        armed.current = false
        current.current.finishLaunch(id)
      }
      if (!current.current.visible || current.current.blocked) return write(text)
      if (!/^\x1b\[[?\d;]*[Rc]$/.test(text) && history.close() && text === '\x1b') return
      write(text)
    })
    const screen = element.querySelector<HTMLElement>('.xterm-screen')!
    const surface = element.parentElement!
    const wheel = (e: WheelEvent) => {
      if (current.current.generic || e.ctrlKey || !e.deltaY) return
      // Include the padding around the transcript, without stealing wheel events
      // from editors, dropdowns, or the pane underneath another control.
      if (
        e.target !== surface &&
        !(e.target instanceof Node && element.contains(e.target)) &&
        !(e.target instanceof Element && e.target.closest('.opening'))
      )
        return
      const row = (parseFloat(screen.style.height) || element.clientHeight) / t.rows
      history.move(
        e,
        Math.max(1, row),
        alive && !closed && current.current.visible && !current.current.blocked && !ready,
      )
    }
    surface.addEventListener('wheel', wheel, { capture: true, passive: false })
    const mac = localOS() === 'macos'
    t.attachCustomKeyEventHandler((e) => {
      if (!mac && e.ctrlKey && !e.altKey && !e.metaKey) {
        const key = e.key.toLowerCase()
        // With no selection Ctrl+C must still interrupt the remote job.
        if (key === 'c' && selected()) return false
        if (key === 'v') return false
        if (e.shiftKey && key === 'a') {
          if (e.type === 'keydown') t.selectAll()
          e.preventDefault()
          return false
        }
      }
      if (e.metaKey && ['c', 'v', 'a'].includes(e.key.toLowerCase())) {
        if (e.type === 'keydown' && e.key.toLowerCase() === 'a') {
          t.selectAll()
          e.preventDefault()
        }
        return false
      }
      return true
    })
    const release = queue.schedule(current.current.active, () => {
      if (!alive) return
      const data = new Channel<ArrayBuffer>(onData)
      const exit = new Channel<number>((code) => {
        release()
        complete(code)
      })
      grid.initial()
      started = true
      void invoke('attach', {
        watch: attempt.watch,
        workspace: current.current.workspace,
        request: {
          chatId: raw(id),
          channelId: conn,
          rows: t.rows,
          cols: t.cols,
          takeover: attempt.takeover,
          fresh: attempt.seq === 0 && current.current.fresh,
        },
        data,
        exit,
      })
        .then(() => {
          if (!alive) void invoke('detach', { id: conn })
          else {
            attached = true
            grid.flush()
          }
        })
        .catch((e) => {
          release()
          if (alive) {
            setWhy(String(e))
            updatePhase('failed')
          }
        })
    })
    return () => {
      alive = false
      window.removeEventListener('panetide:ssh-ready', resumeChannel)
      release()
      history.dispose()
      review.current = undefined
      surface.removeEventListener('wheel', wheel, true)
      grid.dispose()
      clearTimeout(ack)
      clearTimeout(sample)
      clearTimeout(probe)
      if (started) void invoke('detach', { id: conn }).catch(() => {})
      dataListener.dispose()
    }
  }, [id, attempt, props.route])
  useEffect(
    () => () => {
      term.current?.dispose()
      term.current = null
      fitAddon.current = null
    },
    [id],
  )
  useEffect(() => {
    const t = term.current
    if (!visible || !t || !host.current) return
    const fit = fitNow.current
    const onscreen = () => {
      if (!document.hidden && current.current.visible) {
        fit()
        t.refresh(0, t.rows - 1)
      }
    }
    const obs = new ResizeObserver(resize.current)
    obs.observe(host.current)
    document.addEventListener('visibilitychange', onscreen)
    window.addEventListener('panetide:fit', fit)
    return () => {
      obs.disconnect()
      document.removeEventListener('visibilitychange', onscreen)
      window.removeEventListener('panetide:fit', fit)
    }
  }, [visible, attempt, props.route])
  useEffect(() => {
    const t = term.current
    if (!t || !visible) return
    if (renderedTheme.current !== look.theme) {
      t.options.theme = colorTheme(look)
      renderedTheme.current = look.theme
    }
    if (
      t.options.fontSize !== look.size ||
      t.options.lineHeight !== look.line ||
      t.options.fontFamily !== fontStack(look.font)
    )
      review.current?.clear()
    if (t.options.fontSize !== look.size) t.options.fontSize = look.size
    if (t.options.lineHeight !== look.line) t.options.lineHeight = look.line
    if (t.options.fontFamily !== fontStack(look.font)) t.options.fontFamily = fontStack(look.font)
    fitNow.current()
  }, [look.theme, look.size, look.line, look.font, visible])
  useLayoutEffect(() => {
    const t = term.current
    if (!t || props.generic || phase !== 'ready' || !visible) return
    if (lastNative.current !== props.nativeInput) review.current?.close()
    lastNative.current = props.nativeInput
    if (props.nativeInput) return
    const messages = followMessages(t)
    return () => messages.dispose()
  }, [phase, props.generic, props.nativeInput, attempt, visible, props.route])
  useEffect(() => {
    if (term.current) term.current.options.cursorBlink = active && visible && !blocked
    if (props.recovering || props.offline || phase === 'offline') return
    if ((phase !== 'ready' && phase !== 'opening') || ((!visible || blocked) && !props.settingsHidden))
      review.current?.clear()
    else if (visible && !blocked) review.current?.resumeVisible()
    if (visible && active && !blocked && phase === 'ready') {
      // A delayed first SSH packet must not dismiss a menu opened meanwhile.
      if (document.querySelector('.menu[data-state=open],.approval,.model-anchor[data-state=open]'))
        return
      focusEditor()
    } else term.current?.blur()
  }, [active, visible, blocked, phase, props.nativeInput, props.settingsHidden])
  return (
    <div className="screen">
      {linkError && (
        <div className="toast" role="status">
          {linkError}
        </div>
      )}
      <Context.Root
        modal={false}
        onOpenChange={(open) => {
          // WebKit can collapse a DOM range as focus moves into the
          // context menu. Capture the source at menu-open time.
          if (open) {
            menuText.current = menuText.current || selected()
            setSelection(!!menuText.current)
          } else menuText.current = ''
        }}
      >
        <Context.Trigger asChild>
          <div
            className="termhost"
            style={{
              visibility:
                (phase === 'opening' && !painted.current) || phase === 'in-use' ? 'hidden' : undefined,
            }}
            data-native-input={props.nativeInput || undefined}
            data-terminal={id}
            data-codex={!props.generic || undefined}
            onContextMenuCapture={(e) => {
              const history = (e.target as Element).closest<HTMLElement>('[data-web]')
              setMenuLink(
                history?.dataset.web ||
                  ((e.target as Element).closest('.history-scroll') ? '' : e.currentTarget.title),
              )
            }}
            onPointerDownCapture={(e) => {
              if (e.button === 2 || e.ctrlKey) menuText.current = selected()
              else menuText.current = ''
              const t = term.current
              if (
                !t ||
                blocked ||
                t.hasSelection() ||
                t.modes.mouseTrackingMode !== 'none' ||
                (e.target as Element).closest(
                  '.xterm-scrollable-element .scrollbar,.history-scroll,.native-approval-option',
                )
              )
                return
              const screen = host.current?.querySelector('.xterm-screen')?.getBoundingClientRect()
              if (!screen || !screen.height) return
              // Reserve the whole text run, including leading spaces and
              // wide glyphs, for native terminal selection.
              const buffer = t.buffer.active
              const y = Math.floor(((e.clientY - screen.top) * t.rows) / screen.height)
              const x = Math.floor(((e.clientX - screen.left) * t.cols) / screen.width)
              const line = y >= 0 && y < t.rows ? buffer.getLine(buffer.viewportY + y) : undefined
              if (line && line.translateToString(true, Math.max(0, x - 1))) return
              dragWindow(e)
            }}
            onClickCapture={(e) => {
              const url = (e.target as Element).closest<HTMLElement>('[data-web]')?.dataset.web
              if (url && (e.metaKey || e.ctrlKey) && !review.current?.selection()) {
                e.stopPropagation()
                openLink(url)
                return
              }
            }}
            onClick={() => {
              if (!selected() && editor() && !blocked) focusEditor()
            }}
            ref={host}
          />
        </Context.Trigger>
        <Context.Portal>
          <Context.Content
            className="menu"
            collisionPadding={8}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              if (current.current.visible && !current.current.blocked && !review.current?.selection())
                focusEditor()
            }}
          >
            {menuLink && (
              <>
                <Context.Item onSelect={() => openLink(menuLink)}>
                  <ExternalLink />
                  打开链接
                </Context.Item>
                <Context.Item
                  onSelect={() => {
                    void navigator.clipboard
                      .writeText(menuLink)
                      .catch(() => setLinkError('复制链接失败'))
                  }}
                >
                  <Link2 />
                  复制链接
                </Context.Item>
                <Context.Separator />
              </>
            )}
            <Context.Item
              disabled={!selection}
              onSelect={async () => {
                const text = menuText.current || selected()
                if (!text) return
                try {
                  await navigator.clipboard.writeText(text)
                } catch {
                  setWhy('复制失败，请使用系统复制快捷键')
                }
              }}
            >
              <Copy />
              复制
            </Context.Item>
            <Context.Item
              disabled={phase !== 'ready'}
              onSelect={async () => {
                const target = term.current
                try {
                  const text = await navigator.clipboard.readText()
                  if (
                    target === term.current &&
                    text &&
                    current.current.visible &&
                    !current.current.blocked
                  ) {
                    const area = editor()
                    if (area && !area.readOnly) {
                      // Keep the local draft and selection. Raw TUI fallback
                      // is still used for CLI menus and other agents.
                      area.setRangeText(text, area.selectionStart, area.selectionEnd, 'end')
                      area.dispatchEvent(new Event('input', { bubbles: true }))
                      area.focus({ preventScroll: true })
                    } else if (!area) target?.paste(text)
                  }
                } catch {
                  setWhy('无法读取剪贴板，请使用系统粘贴快捷键')
                }
              }}
            >
              <Clipboard />
              粘贴
            </Context.Item>
            <Context.Separator />
            <Context.Item
              onSelect={() => {
                if (!review.current?.selectAll()) term.current?.selectAll()
              }}
            >
              <TextSelect />
              全选
            </Context.Item>
          </Context.Content>
        </Context.Portal>
      </Context.Root>
      <Recovery
        pending={!!props.recovering || (phase === 'opening' && painted.current && !props.offline)}
        station={props.station}
        offline={props.offline || phase === 'offline'}
        issue={props.issue}
        via={props.via}
        retry={props.offline ? props.reconnect : () => retry()}
      />
      {lock && phase === 'ready' && (
        <div className="watch-only native-lock" role="status">
          <LockKeyhole size={14} />
          {lock}
          <Explain label="对话已锁定">
            <span>可以浏览记录。确认空闲后自动恢复输入，草稿不会自动发送。</span>
          </Explain>
        </div>
      )}
      {attempt.watch && phase === 'ready' && (
        <div className="watch-only">
          <span>只读查看</span>
          <button onClick={() => retry(true)}>接管</button>
        </div>
      )}
      {!attempt.watch &&
        !props.generic &&
        painted.current &&
        ['ready', 'offline', 'opening'].includes(phase) &&
        term.current && (
          <Composer
            nativeInput={props.nativeInput}
            savedDraft={props.draft}
            t={term.current}
            channelId={channel.current}
            id={id}
            retained={props.retained}
            visible={visible}
            active={active}
            paused={!!lock || props.recovering || props.offline || phase !== 'ready'}
            blocked={!!lock || blocked || phase !== 'ready'}
            send={submit.current}
            setPicker={review.current?.setPicker}
          />
        )}
      {phase === 'opening' &&
        !painted.current &&
        (props.first && props.generic ? (
          <div className="thread-view pt-terminal-start">
            <div className="thread-log">
              <div className="thread-column">
                {unsent && <PendingMessage item={{ text: unsent, files: [] }} />}
                <StartupStatus agent={agentTitle(props.agent)} />
              </div>
            </div>
          </div>
        ) : (
          <Connecting
            text={
              attempt.restarts
                ? '工作区响应超时，正在重试 ' + attempt.restarts + '/2'
                : '正在连接 ' + agentTitle(props.agent)
            }
          />
        ))}
      {phase === 'ready' && !!unsent && !why && !attempt.watch && (
        <div className="term-message pt-first-pty">
          <span title={unsent}>
            {initialError || '待发送'} · {unsent}
          </span>
          <button disabled={blocked} onClick={() => void sendInitial(true)}>
            发送到终端
          </button>
          <button
            onClick={() => {
              armed.current = false
              void discardDraft(props.draft.key)
                .then(() => {
                  keep('')
                  props.finishLaunch(id)
                })
                .catch(() => warnFirst('清除失败'))
            }}
          >
            丢弃
          </button>
        </div>
      )}
      {phase === 'ready' && !props.recovering && why && (
        <button className="term-message" onClick={() => setWhy('')}>
          {why} · 关闭
        </button>
      )}
      {phase === 'in-use' && (
        <div className="handoff" role="status">
          <div>
            <Laptop />
            <strong>另一台设备正在使用此对话</strong>
            <p>接管后原设备会断开，任务和草稿将保留。</p>
            {!props.station && (
              <button className="secondary" onClick={() => retry(false, true)}>
                只读查看
              </button>
            )}
            <button className="primary" onClick={() => retry(true)}>
              接管此会话
            </button>
          </div>
        </div>
      )}
      {!props.offline &&
        !props.recovering &&
        phase !== 'offline' &&
        phase !== 'ready' &&
        phase !== 'opening' &&
        phase !== 'in-use' && (
          <div className="term-message" role="status">
            {phase !== 'closed' && <TriangleAlert />}
            <span>{phase === 'closed' ? '已脱离终端' : why}</span>
            <button
              className="primary"
              onClick={() => {
                retry()
              }}
            >
              <RotateCw />
              {phase === 'closed' ? '重新打开' : '重新连接'}
            </button>
          </div>
        )}
    </div>
  )
}
export const Terminal = memo(TerminalImpl)
