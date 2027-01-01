import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Folder,
  FileText,
  MessageSquare,
  Server,
  Monitor,
  PenLine,
  Plus,
  Puzzle,
  Sparkles,
  Target,
  X,
} from 'lucide-react'
import { Popover } from 'radix-ui'
import type { Model } from '../useWorkspace'
import { FolderPicker } from '../FolderPicker'
import { directorySession } from '../directorySession'
import type { ContextRef, Skill } from './controls'
import type { Rooms } from './room'
import { groupSkills, refKey, skillRef, refTarget, type FolderSource, type Goal } from './context'
import './addMenu.css'

const Sketch = lazy(() => import('./Sketch'))
export function DraftGoal({ rooms, disabled }: { rooms: Rooms; disabled: boolean }) {
  const text = rooms.main.draftGoal
  return (
    <div className="thread-goal">
      <Target size={14} />
      <span title={text}>目标 · {text}</span>
      <button
        type="button"
        className="icon small"
        aria-label="清除对话目标"
        disabled={disabled}
        onClick={() => rooms.setDraftGoal()}
      >
        <X size={14} />
      </button>
    </div>
  )
}
type Panel = 'menu' | 'goal' | { plugin: string }
type Props = {
  anchor: RefObject<HTMLDivElement | null>
  model: Model
  disabled: boolean
  skills?: Skill[]
  goal?: Goal
  workspace?: FolderSource
  draw?: (f: File) => void
  refs: ContextRef[]
  select: (...items: ContextRef[]) => void
  query?: () => void
  panel?: Panel
  show: (view?: Panel) => void
  refocus: () => void
}
export function Folders({
  workspace,
  model,
  select,
  close,
}: Pick<Props, 'model' | 'select'> & { workspace: FolderSource; close: () => void }) {
  const [w, setSource] = useState(workspace)
  const c = model.servers.get(w.slot)?.c ?? model.servers.machine
  const session = useMemo(
    () => directorySession(c.device.route, w.slot, w.device),
    [w.slot, w.device, c.device.route],
  )
  useEffect(() => () => session.close(), [session])
  const target = refTarget(model, w)
  async function choose(items: { path: string; file: boolean }[]) {
    if (!target) throw Error('此设备已断开连接')
    select(
      ...items.map(({ path: name, file }): ContextRef => ({
        kind: file ? 'file' : 'folder',
        name,
        label: name.split(/[\\/]/).at(-1) || name,
        target,
        workspace: w.workspace,
      })),
    )
    close()
  }
  return (
    <FolderPicker
      key={w.device ? '@' + w.device : w.slot}
      m={{ ...model, c }}
      initial={w.initial}
      boundary={w.root}
      device={w.device}
      purpose="reference"
      source={{
        slot: w.slot,
        select: (key) => {
          if (key === (workspace.device ? '@' + workspace.device : workspace.slot))
            return setSource(workspace)
          if (key.startsWith('@'))
            setSource({ slot: '', device: key.slice(1), initial: '~', workspace: false })
          else {
            const server = model.servers.get(key)
            if (server) setSource({ slot: key, initial: server.c.hostHome || '~', workspace: false })
          }
        },
      }}
      session={session}
      choose={(name) => choose([{ path: name, file: false }])}
      chooseMany={choose}
      close={close}
    />
  )
}
export function ReferenceIcon({ r }: { r: ContextRef }) {
  switch (r.kind) {
    case 'file':
      return <FileText />
    case 'folder':
      return <Folder />
    case 'chat':
      return <MessageSquare />
    case 'device':
      return r.target.type === 'server' ? <Server /> : <Monitor />
    default:
      return <Sparkles />
  }
}
export function ReferenceChips({
  refs,
  change,
}: {
  refs: ContextRef[]
  change: (refs: ContextRef[]) => void
}) {
  if (!refs.length) return null
  return (
    <div className="pt-refs">
      {refs.map((r) => (
        <button
          key={refKey(r)}
          type="button"
          title={('target' in r && r.target ? r.target.label + ' · ' : '') + r.name}
          aria-label={'移除 ' + r.label}
          onClick={() => change(refs.filter((item) => item !== r))}
        >
          <ReferenceIcon r={r} />
          <span>{r.label}</span>
          <X />
        </button>
      ))}
    </div>
  )
}
function Objective({ goal, close }: { goal: Goal; close: () => void }) {
  const [text, set] = useState(goal.objective || '')
  const submit = (extra: object) => {
    goal.write({ op: 'goal', ...extra })
    close()
  }
  return (
    <form
      className="pt-objective"
      onSubmit={(e) => {
        e.preventDefault()
        if (text.trim()) submit({ objective: text.trim() })
      }}
    >
      <label>
        对话目标
        <textarea
          aria-label="对话目标"
          autoFocus
          rows={2}
          value={text}
          placeholder="希望完成什么？"
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <div>
        {goal.objective && (
          <>
            <button type="button" onClick={() => submit({ action: 'clear' })}>
              清除
            </button>
            {!goal.draft && (
              <button
                type="button"
                onClick={() => submit({ status: goal.status === 'active' ? 'paused' : 'active' })}
              >
                {goal.status === 'active' ? '暂停' : '继续'}
              </button>
            )}
          </>
        )}
        <span className="spacer" />
        <button type="button" onClick={close}>
          取消
        </button>
        <button
          type="submit"
          className="primary"
          disabled={!text.trim() || text.trim() === goal.objective}
        >
          保存
        </button>
      </div>
    </form>
  )
}
export function AddMenu({
  anchor,
  model,
  disabled,
  skills,
  goal,
  workspace,
  draw,
  refs,
  select,
  query,
  panel,
  show,
  refocus,
}: Props) {
  const [picker, pick] = useState<'draw' | 'folder'>()
  const [el, setElement] = useState<HTMLDivElement | null>(null)
  const { independent, plugins } = useMemo(() => groupSkills(skills || []), [skills])
  const close = () => show(undefined)
  const finish = () => {
    pick(undefined)
    requestAnimationFrame(refocus)
  }
  const canOpen = workspace || draw || goal || skills?.length || query
  const plugin = typeof panel === 'object' ? plugins.get(panel.plugin) : undefined
  useLayoutEffect(() => {
    if (!panel || !el) return
    if (!el.contains(document.activeElement)) el.scrollTop = 0
    const edge = () => {
      el.dataset.more = String(el.scrollTop + el.clientHeight < el.scrollHeight - 2)
    }
    const editor = anchor.current
    const greeting = editor?.closest('.new-chat')?.querySelector<HTMLElement>('.draft-greeting')
    const heading = greeting?.querySelector('h2')
    const measure = () => {
      edge()
      if (editor && heading)
        greeting?.toggleAttribute(
          'data-covered',
          editor.getBoundingClientRect().top - el.offsetHeight - 12 <
            heading.getBoundingClientRect().bottom,
        )
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    if (greeting) observer.observe(greeting)
    el.addEventListener('scroll', edge, { passive: true })
    measure()
    return () => {
      greeting?.removeAttribute('data-covered')
      el.removeEventListener('scroll', edge)
      observer.disconnect()
    }
  }, [anchor, el, panel, skills])
  useEffect(() => {
    if (disabled || model.view || model.popup) close()
  }, [disabled, model.view, model.popup])
  if (!canOpen) return null
  function item(s: Skill, group = false) {
    const r = skillRef(s),
      key = refKey(r)
    return (
      <button
        type="button"
        key={key}
        onClick={() => {
          select(r)
          close()
        }}
      >
        {group ? <Puzzle color={s.color} /> : <Sparkles color={s.color} />}
        <span>{group ? s.plugin : s.label}</span>
        <small>{(group && s.pluginDescription) || s.description}</small>
        {refs.some((t) => refKey(t) === key) && <Check className="pt-add-tail" />}
      </button>
    )
  }
  return (
    <>
      <Popover.Root
        open={!!panel && !disabled}
        onOpenChange={(v) => {
          show(v ? 'menu' : undefined)
          if (v) query?.()
        }}
      >
        <Popover.Anchor virtualRef={anchor} />
        <Popover.Trigger
          className="icon pt-add-trigger"
          aria-label="添加附件"
          title="添加"
          disabled={disabled}
        >
          <Plus size={19} />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            ref={setElement}
            className="menu pt-add-menu"
            side="top"
            align="start"
            sideOffset={5}
            collisionPadding={8}
            collisionBoundary={anchor.current?.closest('.thread-main,.thread-companion') || undefined}
            onOpenAutoFocus={(e) => {
              e.preventDefault()
              ;(e.currentTarget as HTMLElement)
                ?.querySelector<HTMLElement>('textarea,button')
                ?.focus({ preventScroll: true })
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              if (!picker && document.activeElement === document.body) refocus()
            }}
            onKeyDown={(e) => {
              if (e.target instanceof HTMLTextAreaElement) return
              if (
                e.key === 'ArrowRight' &&
                e.target instanceof HTMLButtonElement &&
                e.target.hasAttribute('aria-haspopup')
              ) {
                e.preventDefault()
                e.target.click()
                return
              }
              if (e.key === 'ArrowLeft' && panel !== 'menu') {
                e.preventDefault()
                show('menu')
                return
              }
              if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
              const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
              if (!buttons.length) return
              e.preventDefault()
              const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
              buttons[(buttons.length + at + (e.key === 'ArrowDown' ? 1 : -1)) % buttons.length].focus()
            }}
          >
            {panel === 'goal' && goal ? (
              <Objective goal={goal} close={close} />
            ) : plugin ? (
              <>
                <button className="pt-add-back" onClick={() => show('menu')}>
                  <ArrowLeft />
                  <span>{plugin[0]?.plugin}</span>
                </button>
                {plugin.map((s) => item(s))}
              </>
            ) : (
              <>
                {workspace && (
                  <button
                    onClick={() => {
                      close()
                      pick('folder')
                    }}
                  >
                    <Folder />
                    <span>引用文件</span>
                  </button>
                )}
                {goal && (
                  <button onClick={() => show('goal')}>
                    <Target />
                    <span>目标</span>
                    <small>{goal.objective || '设置对话目标'}</small>
                  </button>
                )}
                {draw && (
                  <button
                    className="pt-add-sketch"
                    onClick={() => {
                      close()
                      pick('draw')
                    }}
                  >
                    <PenLine />
                    <span>绘图</span>
                    <small>绘制草图</small>
                  </button>
                )}
                {plugins.size > 0 && <div className="pt-add-label">插件</div>}
                {[...plugins].map(([id, items]) =>
                  items.length === 1 ? (
                    item(items[0], true)
                  ) : (
                    <button key={id} aria-haspopup="menu" onClick={() => show({ plugin: id })}>
                      <Puzzle color={items[0].color} />
                      <span>{items[0].plugin}</span>
                      <small>{items[0].pluginDescription}</small>
                      <ChevronRight className="pt-add-tail" />
                    </button>
                  ),
                )}
                {!!independent.length && <div className="pt-add-label">技能</div>}
                {independent.map((s) => item(s))}
              </>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {picker === 'folder' && workspace && (
        <Folders model={model} workspace={workspace} select={select} close={finish} />
      )}
      {picker === 'draw' && draw && (
        <Suspense fallback={null}>
          <Sketch add={draw} close={finish} />
        </Suspense>
      )}
    </>
  )
}
export type { Panel }
