import { InlineError } from './Feedback'
import { AccessPrompt } from './AccessPrompt'
import { uploadFile } from './upload'
import { useMemo } from 'react'
import { writeText, loadFiles, writeFiles, discardDraft, type SavedDraft } from './drafts'
import { ImagePreview } from './ImagePreview'
import { CommandApproval } from './CommandApproval'
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react'
import { ArrowUp, Check, ChevronDown, LoaderCircle, Plus, Square, TriangleAlert, X } from 'lucide-react'
import type { Terminal } from '@xterm/xterm'
import { onServer, slotOf, raw } from './routes'
import { type Frame, paste, readFrame, takeLaunchAccess } from './nativeComposer'
import { atHistoryEdge, inputHistory } from './inputHistory'
import { useEditorSize, revealNative } from './composerMotion'
import { observeFooter, type FooterState } from './footerView'
import { usePermissionMenu } from './usePermissionMenu'
import { ModelPicker } from './ModelPicker'
import { AttachmentChip } from './AttachmentChip'
import './composer.css'

type Props = {
  nativeInput: boolean
  savedDraft: SavedDraft
  id: string
  channelId: string
  t: Terminal
  active: boolean
  retained: boolean
  visible: boolean
  blocked: boolean
  paused?: boolean
  setPicker?: (dismiss?: () => void) => void
  send: (data: string) => Promise<void>
}
type Attachment = { file: File; image: boolean; path?: string }
const maxFile = 32 * 1024 * 1024
const permissions: Record<string, [string, string]> = {
  'Ask for approval': ['请求批准', '编辑工作区外的文件或联网时询问'],
  'Approve for me': ['帮我批准', '由 Codex 自动审查，超时后命令不会执行'],
  'Full Access': ['完全访问权限', '可访问互联网和服务器工作环境中的所有文件'],
  'Read Only': ['只读', '编辑文件或联网前需要批准'],
}

type ChoiceProps = {
  frame: Frame
  t: Terminal
  pending: string
  onRequest: (label: string) => void
  enabled: boolean
  verified: boolean
}

function NativeChoices({ frame, t, pending, onRequest, enabled, verified }: ChoiceProps) {
  const box = useRef<HTMLDivElement>(null)
  const permission = frame.kind === 'permissions'
  const confirm = frame.kind === 'confirm-access'
  const selected = frame.choices.findIndex((c) => c.selected)
  // Reorder presentation only. Keep every item's original TUI position.
  const ordered = frame.choices.map((choice, index) => ({ choice, index }))
  if (permission)
    ordered.sort((a, b) => {
      const rank = (label: string) => (label === 'Read Only' ? -1 : label === 'Full Access' ? 1 : 0)
      return rank(a.choice.label) - rank(b.choice.label)
    })
  const [highlight, setHighlight] = useState<number>()
  const cursor = permission ? (highlight ?? selected) : selected
  const cancel = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const current = box.current?.querySelector<HTMLElement>('[data-highlighted]')
    current?.scrollIntoView({ block: 'nearest' })
  }, [frame, cursor])
  function choose(index: number) {
    if (!enabled || !verified || pending || selected < 0 || !frame.choices[index]) return
    const now = readFrame(t)
    if (
      !now ||
      now.kind !== frame.kind ||
      now.query !== frame.query ||
      now.choices.length !== frame.choices.length ||
      now.choices.some(
        (v, i) => v.label !== frame.choices[i].label || v.current !== frame.choices[i].current,
      ) ||
      now.choices.findIndex((c) => c.selected) !== selected
    )
      return
    const distance = index - selected
    if (permission || confirm) onRequest(confirm ? 'Full Access' : frame.choices[index].label)
    if (!confirm && !permission) t.focus()
    t.input((distance > 0 ? '\x1b[B' : '\x1b[A').repeat(Math.abs(distance)) + '\r')
  }

  useLayoutEffect(() => {
    if (!enabled || (!permission && !confirm)) return
    const root = t.element?.closest<HTMLElement>('.screen')
    function keys(event: globalThis.KeyboardEvent) {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
      const key = event.key
      if (confirm) {
        if (key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (!pending && readFrame(t)?.kind === 'confirm-access') t.input('\x1b')
        } else if (!(event.target instanceof HTMLButtonElement) && key !== 'Tab') {
          event.preventDefault()
          event.stopPropagation()
          cancel.current?.focus({ preventScroll: true })
        }
        return
      }
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End', 'Enter'].includes(key) && !/^[1-9]$/.test(key)) return
      event.preventDefault()
      event.stopPropagation()
      if (!ordered.length || pending) return
      if (key === 'Enter') {
        if (!event.repeat) choose(cursor)
        return
      }
      if (/^[1-9]$/.test(key)) {
        if (!event.repeat && ordered[+key - 1]) choose(ordered[+key - 1].index)
        return
      }
      const count = ordered.length
      const pos = ordered.findIndex((row) => row.index === cursor)
      const next =
        key === 'Home'
          ? 0
          : key === 'End'
            ? count - 1
            : (pos + (key === 'ArrowDown' ? 1 : -1) + count) % count
      setHighlight(ordered[next].index)
    }
    root?.addEventListener('keydown', keys, true)
    return () => root?.removeEventListener('keydown', keys, true)
  })
  if (confirm)
    return (
      <div role="alertdialog" aria-label="启用完全访问权限" className="composer-choices access-confirm">
        <AccessPrompt
          cancel={cancel}
          pending={!!pending}
          back={() => {
            if (enabled && readFrame(t)?.kind === 'confirm-access') t.input('\x1b')
          }}
          enable={() => choose(0)}
        />
      </div>
    )
  return (
    <div
      role="listbox"
      ref={box}
      className={'composer-choices ' + frame.kind}
      aria-label={permission ? '终端权限' : 'CLI 命令'}
      aria-busy={!verified || !!pending}
      onPointerDown={(e) => e.preventDefault()}
      onWheel={(e) => {
        const el = e.currentTarget
        if (
          (e.deltaY > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1) ||
          (e.deltaY < 0 && el.scrollTop <= 0)
        ) {
          if (!permission && verified && readFrame(t)?.kind === 'slash')
            t.input(e.deltaY < 0 ? '\x1b[A' : '\x1b[B')
        }
      }}
    >
      {!ordered.length && (
        <div className="catalog-loader">
          <LoaderCircle className="spin" />
          读取权限…
        </div>
      )}
      {ordered.map(({ choice: c, index: i }) => (
        <button
          type="button"
          key={c.label + i}
          role="option"
          aria-selected={verified && (permission ? c.current : c.selected)}
          data-highlighted={i === cursor || undefined}
          data-unrestricted={(permission && c.label === 'Full Access') || undefined}
          onClick={() => choose(i)}
          aria-disabled={!verified || !!pending}
          data-hint={permission ? undefined : c.detail}
        >
          {permission ? (
            <span>
              <b>{permissions[c.label]?.[0] ?? c.label}</b>
              <small>{permissions[c.label]?.[1] ?? c.detail}</small>
            </span>
          ) : (
            <>
              <b>{c.label}</b>
              <small>{c.detail}</small>
            </>
          )}
          {pending === c.label ? <LoaderCircle className="spin" /> : verified && c.current && <Check />}
        </button>
      ))}
    </div>
  )
}

export function Composer({
  nativeInput,
  savedDraft,
  id,
  channelId,
  t,
  active,
  retained,
  visible,
  blocked,
  paused,
  send,
  setPicker,
}: Props) {
  const [frame, setFrame] = useState<Frame | null>(null)
  const [access, setAccess] = useState('')
  const [pending, setPending] = useState('')
  const requestedAccess = useRef('')
  const lastNotice = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!pending) return
    const timeout = window.setTimeout(() => setPending(''), 4000)
    return () => clearTimeout(timeout)
  }, [pending])
  const recall = useMemo(
    () =>
      inputHistory(() =>
        onServer(slotOf(id))<string[]>('input_history', { chatId: raw(id), channelId }),
      ),
    [id, channelId],
  )
  const [text, setText] = useState(() => savedDraft.text)

  const [preview, setPreview] = useState<File | null>(null)
  const [items, setItems] = useState<Attachment[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [restoring, setRestoring] = useState(true)
  const lastItems = useRef(items)
  useEffect(() => {
    if (!restoring) return
    let alive = true
    void loadFiles(savedDraft.key)
      .then(({ files, text }) => {
        if (!alive) return
        if (!savedDraft.dirty) {
          savedDraft.text = text
          setText(text)
        }
        lastItems.current = files
        setItems(files)
      })
      .catch(() => {
        if (alive) setError('未能读取本机草稿')
      })
      .finally(() => {
        if (alive) setRestoring(false)
      })
    return () => {
      alive = false
    }
  }, [savedDraft.key, restoring])
  useLayoutEffect(() => {
    if (restoring || items === lastItems.current) return
    lastItems.current = items
    void writeFiles(savedDraft.key, items).catch(() => setError('附件未能保存到本机草稿'))
  }, [savedDraft.key, items, restoring])
  const [drag, setDrag] = useState(false)
  const stable = useRef<FooterState>({ frame: null, input: null })
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const live = useRef(false)
  const lock = useRef(false)
  const canAct = useRef(false)
  const focused = useRef(false)
  focused.current = active
  canAct.current = !nativeInput && visible && !blocked
  const permission = usePermissionMenu(t, nativeInput ? null : frame, active, canAct.current, pending)
  useLayoutEffect(() => {
    setPicker?.(permission.waiting ? permission.dismiss : undefined)
  })
  const isInput = !permission.waiting && frame?.kind === 'input'
  const choices =
    permission.menu ?? (frame?.kind === 'slash' || frame?.kind === 'confirm-access' ? frame : null)
  const sendKey = (data: string) => {
    if (!canAct.current || permission.waiting || !frame || readFrame(t)?.kind !== frame.kind) return
    t.input(data)
  }
  const refocus = () => {
    if (canAct.current && focused.current && live.current) {
      if (input.current && !input.current.readOnly) input.current.focus({ preventScroll: true })
      else t.focus()
    }
  }

  useLayoutEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useLayoutEffect(() => {
    if (nativeInput && t.element) {
      const root = t.element
      const host = root.parentElement!
      const old = stable.current.frame
      if (old && visible) revealNative(host, old.cut)
      root.style.removeProperty('max-height')
      root.style.removeProperty('--transcript-height')
      host.style.removeProperty('--overlap')
      stable.current = { frame: null, input: null }
      setFrame(null)
      setPending('')
      setDrag(false)
      return
    }
    if (!visible || !t.element || (paused && stable.current.frame)) return
    return observeFooter(t, stable.current, (next) => {
      if (next?.kind === 'permissions') {
        const actual = next.choices.find((c) => c.current)
        if (actual) setAccess(actual.label)
      }
      if (next?.kind === 'confirm-access') setPending('')
      if (next?.kind === 'input') {
        const initial = takeLaunchAccess(t)
        const notice = next.notice
        if (next.access) setAccess(next.access)
        else if (initial) setAccess((old) => old || initial)
        else if (notice && Object.hasOwn(permissions, notice) && notice !== lastNotice.current) {
          // An old notice can re-enter the viewport after reflow. Only an
          // explicit selection may replace a known value during that redraw.
          const resizing = (stable.current.resizingUntil ?? 0) > performance.now()
          const selected = requestedAccess.current === notice
          setAccess((old) => (old && resizing && !selected ? old : notice))
        }
        requestedAccess.current = ''
        lastNotice.current = notice
        setPending('')
      }
      setFrame(next)
    })
  }, [t, visible, nativeInput, paused])
  useLayoutEffect(() => {
    if (preview || nativeInput || !active || !visible || blocked) return
    if (permission.open) return
    if (document.querySelector('.menu[data-state=open],.approval,.model-anchor[data-state=open]')) return
    if (permission.waiting) {
      input.current?.focus({ preventScroll: true })
      return
    }
    if (frame?.kind === 'confirm-access') {
      t.element
        ?.closest('.screen')
        ?.querySelector<HTMLButtonElement>('[data-cancel]')
        ?.focus({ preventScroll: true })
    } else if (isInput) input.current?.focus({ preventScroll: true })
    else t.focus()
  }, [nativeInput, active, visible, blocked, isInput, t, frame?.kind, permission.open, restoring])
  const draft = frame?.kind === 'slash' ? frame.query : text
  useEditorSize(input, draft, !!frame, visible)
  function addFiles(files: File[]) {
    if (!files.length || busy || restoring || !isInput) return
    if (files.some((f) => f.size > maxFile)) {
      setError('单个附件不能超过 32 MB')
      return
    }
    setError('')
    setItems((old) => [
      ...old,
      ...files.map((file) => ({ file, image: /^image\/(png|jpeg|webp|gif)$/i.test(file.type) })),
    ])
    refocus()
  }
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files)
    if (files.length) {
      e.preventDefault()
      addFiles(files)
    }
  }
  const command = (value: string) => {
    if (!canAct.current || lock.current || permission.waiting) return false
    if (!live.current || readFrame(t)?.kind !== 'input') return false
    setError('')
    // The buttons use the CLI's own commands. Unrecognized menus and safety
    // confirmations are left to Codex. Only explicit user actions send Enter.
    // Adjusting a model in the open popover must not move focus outside it.
    if (!value.startsWith('/model ')) t.focus()
    t.input(paste(value) + '\r')
  }
  async function submit() {
    if (restoring) return
    if (lock.current || !canAct.current || permission.waiting || (!text.trim() && !items.length)) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      if (!live.current || !canAct.current || readFrame(t)?.kind !== 'input')
        throw Error('终端状态已变化，草稿已保留')
      const parts: string[] = []
      const files: string[] = []
      for (const a of items) {
        if (!live.current || !canAct.current) throw Error('已暂停发送，附件仍在草稿里')
        const file = a.file
        if (!a.path) {
          a.path = await uploadFile(file, id, channelId, () => !!live.current && !!canAct.current)
        }
        if (!a.path) throw Error('附件传输未完成')
        if (a.image) parts.push(paste(a.path))
        else files.push(a.path)
      }
      const message = [text, ...files].filter(Boolean).join('\n')
      if (message) parts.push(paste(message))
      const payload = parts.join('') + '\r'
      if (new TextEncoder().encode(payload).length > 512 * 1024) throw Error('输入过长，请改为附件发送')
      if (!live.current || !canAct.current || readFrame(t)?.kind !== 'input')
        throw Error('终端状态已变化，草稿已保留')
      await send(payload)
      savedDraft.text = ''
      savedDraft.dirty = true
      // Enqueue cleanup before the next edit, without holding the keyboard lock
      // while the storage process flushes the transaction.
      void discardDraft(savedDraft.key).catch(() => setError('已发送，但本机草稿未能清除'))
      recall.sent(text)
      setText('')
      lastItems.current = []
      setItems(lastItems.current)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      lock.current = false
      setBusy(false)
      requestAnimationFrame(refocus)
    }
  }
  function key(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || !isInput || lock.current) return
    if (
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey
    ) {
      const area = e.currentTarget
      const older = e.key === 'ArrowUp'
      if (!atHistoryEdge(area, older)) return
      e.preventDefault()
      void recall.step(older, text, (value) => {
        if (
          document.activeElement === area &&
          !area.readOnly &&
          live.current &&
          canAct.current &&
          focused.current &&
          !lock.current
        )
          setText(value)
      })
      return
    }
    recall.cancel()
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault()
      void submit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (error) setError('')
      else sendKey('\x1b')
    } else if (
      !text &&
      !items.length &&
      ['?', '/'].includes(e.key) &&
      !permission.waiting &&
      readFrame(t)?.kind === 'input' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      e.preventDefault()
      t.focus()
      t.input(e.key)
    } else if (e.key === 'F2') {
      e.preventDefault()
      sendKey('\x1bOQ')
    } else if (e.key === 'c' && e.ctrlKey && !text) {
      e.preventDefault()
      sendKey('\x03')
    }
  }
  // Retain draft, attachments and recall state without keeping hidden editor DOM.
  if (retained || nativeInput) return null
  if (!frame) return visible && !blocked ? <CommandApproval t={t} /> : null
  const shownAccess =
    pending && (pending !== 'Full Access' || choices?.kind === 'confirm-access') ? pending : access
  return (
    <div
      data-busy={busy || frame.busy || undefined}
      data-escape={frame.busy || permission.waiting || undefined}
      className={'compose-shell' + (drag ? ' dropping' : '')}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDrag(true)
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDrag(false)
        addFiles(Array.from(e.dataTransfer.files))
      }}
    >
      {choices && (
        <NativeChoices
          key={choices.kind}
          verified={choices.kind !== 'permissions' || permission.verified}
          frame={choices}
          t={t}
          pending={pending}
          onRequest={(label) => {
            requestedAccess.current = label
            stable.current.accessRequestedUntil =
              choices.kind === 'permissions' && label === 'Full Access'
                ? performance.now() + 4000
                : undefined
            setPending(label)
          }}
          enabled={active && visible && !blocked}
        />
      )}
      {error && (
        <InlineError className="compose-error" message={error}>
          <button type="button" aria-label="关闭提示" onClick={() => setError('')}>
            <X />
          </button>
        </InlineError>
      )}
      {preview && visible && !blocked && items.some((a) => a.file === preview) && (
        <ImagePreview
          files={items.filter((a) => a.image).map((a) => a.file)}
          initial={items.filter((a) => a.image).findIndex((a) => a.file === preview)}
          close={() => {
            setPreview(null)
            requestAnimationFrame(refocus)
          }}
        />
      )}
      <div
        className="compose-card"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault()
            refocus()
          }
        }}
      >
        {items.length > 0 && (
          <div className="compose-files">
            {items.map((a, i) => (
              <AttachmentChip
                key={i}
                item={a}
                preview={() => setPreview(a.file)}
                disabled={busy}
                remove={() => setItems((v) => v.filter((_, j) => j !== i))}
              />
            ))}
          </div>
        )}
        <textarea
          ref={input}
          className="compose-input"
          aria-label="给 Codex 发送消息"
          placeholder="让 Codex 做点什么"
          rows={1}
          spellCheck={false}
          value={draft}
          readOnly={!isInput || busy || restoring}
          aria-busy={busy || (permission.waiting && !permission.open)}
          onFocus={() => {
            if (permission.open) permission.trigger.current?.focus({ preventScroll: true })
            else if (!isInput && !permission.waiting) t.focus()
          }}
          onKeyDown={key}
          onPointerDown={recall.cancel}
          onBlur={recall.cancel}
          onCompositionStart={recall.cancel}
          onPaste={onPaste}
          onChange={(e) => {
            recall.cancel()
            if (
              e.target.value === '/' &&
              !text &&
              !items.length &&
              !permission.waiting &&
              readFrame(t)?.kind === 'input'
            ) {
              t.focus()
              t.input('/')
              return
            }
            void writeText(savedDraft, e.target.value).catch(() =>
              setError('本机草稿未保存，请检查可用空间'),
            )
            setText(e.target.value)
          }}
        />
        {!retained && (
          <div className="compose-bar">
            <input
              hidden
              type="file"
              multiple
              ref={picker}
              aria-label="附件文件"
              data-channel={channelId}
              onChange={(e) => {
                addFiles(Array.from(e.target.files || []))
                e.target.value = ''
              }}
            />
            <button
              className="compose-action add"
              type="button"
              data-hint="添加图片或文件"
              aria-label="添加图片或文件"
              disabled={busy || !isInput}
              onClick={() => picker.current?.click()}
            >
              <Plus />
            </button>
            <button
              type="button"
              ref={permission.trigger}
              className="permission-button"
              data-unrestricted={shownAccess === 'Full Access' || undefined}
              aria-busy={!!pending}
              aria-label="调整权限"
              aria-expanded={permission.open}
              disabled={busy || frame.kind === 'slash' || frame.kind === 'confirm-access'}
              onClick={() => (permission.open ? permission.dismiss() : void permission.show())}
            >
              {pending && <LoaderCircle className="spin" />}
              <span>
                {shownAccess === 'Full Access'
                  ? '完全访问'
                  : permissions[shownAccess]?.[0] || shownAccess || '查看权限'}
              </span>
              <ChevronDown />
            </button>
            <span className="spacer" />
            {frame.warning && (
              <button
                type="button"
                className="compose-action warning"
                data-hint="查看终端警告"
                aria-label="查看终端警告"
                onClick={() => sendKey('\x1bOQ')}
              >
                <TriangleAlert />
              </button>
            )}
            <ModelPicker
              id={id}
              frame={frame}
              active={active}
              disabled={
                busy || frame.kind === 'slash' || frame.kind === 'confirm-access' || !visible || blocked
              }
              covered={permission.open}
              syncing={permission.waiting}
              onOpen={permission.dismiss}
              command={command}
              refocus={refocus}
            />
            <button
              type="button"
              className="compose-send"
              aria-label={
                choices
                  ? '关闭菜单'
                  : busy
                    ? '正在发送'
                    : frame.busy && !text && !items.length
                      ? '停止生成'
                      : '发送'
              }
              disabled={
                busy ||
                blocked ||
                (permission.waiting && !permission.open) ||
                (isInput && !frame.busy && !text.trim() && !items.length)
              }
              onClick={() => {
                if (permission.open) permission.dismiss()
                else if (!isInput) sendKey(frame.kind === 'slash' ? '\x15' : '\x1b')
                else if (frame.busy && !text && !items.length) sendKey('\x1b')
                else void submit()
              }}
            >
              {choices ? (
                <X />
              ) : busy ? (
                <LoaderCircle className="spin" />
              ) : frame.busy && !text && !items.length ? (
                <Square fill="currentColor" />
              ) : (
                <ArrowUp />
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
