import { mentionAt, mentions, type Suggestion } from './mentions'
import { useFileDrop } from './drop'
import { TextCard } from './Paste'
import { adjust, longText, fold, unfold, type Selection, type Paste } from './editing'
import type { Rooms, Room } from './room'
import { AddMenu, ReferenceIcon, ReferenceChips, type Panel } from './AddMenu'
import { attachRef, skillRef, type Goal, type FolderSource } from './context'
import type { Skill, ContextRef } from './controls'
import { commandList } from './commands'
import { useId, useRef, useState, useLayoutEffect, type ReactNode } from 'react'
import { ArrowUp, Square, LoaderCircle, Maximize2, Minimize2 } from 'lucide-react'
import { Popover } from 'radix-ui'
import { AgentControls } from './AgentControls'
import { localizedField, codexFields, type Controls, type Settings } from './controls'
import { type Usage } from './ContextMeter'
import { ModelPicker } from '../ModelPicker'
import { speedId, effortLabels } from '../nativeComposer'
import type { Model } from '../useWorkspace'
type Props = {
  id: string
  agent: string
  model: Model
  cached?: boolean
  discover?: { pending: boolean; retry: () => void }
  hasModels?: boolean
  side?: boolean
  prompts: () => string[]
  value: string
  room: Room
  book: Rooms
  update: (v: string, kind?: string, selection?: Selection) => void
  ready: boolean
  disconnected?: boolean
  busy: boolean
  canSend: boolean
  steer?: boolean
  send: () => void
  stop: () => void
  controls?: Controls
  chooseControl?: (field: string, value: string) => void
  usage?: Usage
  settings?: Settings
  configure: (s: Settings) => void
  add?: (files: FileList | File[]) => void
  useImages?: boolean
  workspace?: FolderSource
  refs: ContextRef[]
  reference: (refs: ContextRef[]) => void
  skills?: Skill[]
  goal?: Goal
  picturesOnly?: boolean
  children?: ReactNode
  prediction?: string
  choices?: string[]
  descriptions?: Record<string, string>
  query?: () => void
  commands?: Record<string, () => void>
}
const nativeSizing = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content')
function fitEditor(el: HTMLTextAreaElement) {
  el.style.height = ''
  if (el.value && el.clientWidth) el.style.height = el.scrollHeight + 'px'
}
export function Editor({
  id,
  agent,
  model,
  side,
  prompts,
  cached,
  hasModels = true,
  discover,
  value,
  room,
  book,
  update,
  ready,
  disconnected = false,
  busy,
  canSend,
  steer,
  send,
  stop,
  settings,
  controls,
  chooseControl,
  usage,
  configure,
  add,
  useImages,
  workspace,
  refs,
  reference,
  skills,
  goal,
  picturesOnly,
  children,
  prediction,
  commands,
  choices,
  descriptions,
  query,
}: Props) {
  const editor = useRef<HTMLTextAreaElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  useFileDrop(anchor, ready && !disconnected ? add : undefined)
  const [panel, show] = useState<Panel>()
  const [expanded, expand] = useState(false)
  const [overflow, markOverflow] = useState(false)
  const toggleSize = () => {
    expand(!expanded)
    editor.current?.focus({ preventScroll: true })
  }
  const submit = () => {
    expand(false)
    send()
  }
  const pick = (...items: ContextRef[]) => reference(items.reduce(attachRef, refs))
  const actions = goal ? { ...commands, '/goal': () => show('goal') } : commands
  const history = useRef<{
    n: number
    original?: { text: string; pastes: Paste[]; refs: ContextRef[]; selection: Selection }
  }>({ n: 0 })
  const { edits, pastes } = room
  const selection = (el: HTMLTextAreaElement): Selection => [el.selectionStart, el.selectionEnd]
  useLayoutEffect(() => {
    const el = editor.current
    if (!el || !ready || !edits.restore) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(...edits.restore)
    edits.restore = undefined
  })
  useLayoutEffect(() => {
    const el = editor.current
    if (!el) return
    // Handle the platform Edit menu and track the pre-input selection even for IME.
    const before = (ev: InputEvent) => {
      if (ev.inputType === 'historyUndo' || ev.inputType === 'historyRedo') {
        ev.preventDefault()
        if (!el.disabled) book.undo(room, ev.inputType === 'historyRedo')
      } else edits.selection = selection(el)
    }
    el.addEventListener('beforeinput', before)
    return () => el.removeEventListener('beforeinput', before)
  }, [room, book, edits])
  function openText(index: number) {
    const caret = pastes[index].at + pastes[index].text.length
    book.replace(room, unfold(room, index), [caret, caret])
  }

  const [cursor, highlight] = useState(0)
  const [dismissed, dismiss] = useState<string>()
  const [focused, focus] = useState(false)
  const [composing, compose] = useState(false)
  const listId = useId()
  const [caret, moveCaret] = useState(0)
  const [ignoredAt, ignoreAt] = useState(-1)
  const suggest = ready && !disconnected && focused && !composing && dismissed !== value
  const mention = suggest && workspace ? mentionAt(value, caret, ignoredAt, refs) : undefined
  function closeSuggestions() {
    if (mention) ignoreAt(mention.at)
    dismiss(value)
  }
  const suggestions: Suggestion[] = mention
    ? mentions(model, id, mention.query, refs)
    : suggest && !pastes.length
      ? commandList(value, Object.keys(actions || {}), choices, descriptions)
      : []
  const stopping = busy && room.stopping
  const interrupt = busy && (stopping || (!room.hasText && !room.files.length && !room.refs.length))
  const selected = Math.min(cursor, suggestions.length - 1)
  const optionId = selected < 0 ? undefined : listId + '-' + selected
  useLayoutEffect(() => {
    if (optionId) document.getElementById(optionId)?.scrollIntoView({ block: 'nearest' })
  }, [optionId])
  function choose(k: string) {
    highlight(0)
    history.current.n = 0
    const chosen = suggestions.find((s) => s.key === k)?.ref
    if (chosen && mention) {
      const next = value.slice(0, mention.at) + chosen.token + ' ' + value.slice(mention.caret)
      const pos = mention.at + chosen.token.length + 1
      book.replace(
        room,
        { text: next, pastes: adjust(room, next, pos), refs: attachRef(refs, chosen) },
        [pos, pos],
      )
      dismiss(next)
      moveCaret(pos)
    } else if (actions && Object.hasOwn(actions, k)) {
      update('')
      actions[k]()
    } else {
      const matches = skills?.filter((s) => s.name === k.slice(1))
      if (matches?.length) {
        update('')
        if (matches.length === 1) pick(skillRef(matches[0]))
        else show('menu')
      } else update(k + ' ')
    }
    editor.current?.focus()
  }
  // Keep the same editor, selection and IME session when changing its size.
  // Short edits never need layout reads on current WebKit.
  useLayoutEffect(() => {
    const el = editor.current!
    if (expanded) {
      el.style.height = ''
      return
    }
    if (!nativeSizing) fitEditor(el)
    if (!value || (value.length < 24 && !value.includes('\n'))) {
      markOverflow(false)
      return
    }
    if (el.clientHeight) markOverflow(el.scrollHeight > el.clientHeight + 2)
  }, [value, expanded])
  useLayoutEffect(() => {
    const el = editor.current!
    if (expanded) return
    let width = el.clientWidth
    const watch = new ResizeObserver(() => {
      if (!el.clientHeight) return
      if (!nativeSizing && width !== el.clientWidth) {
        width = el.clientWidth
        fitEditor(el)
      }
      markOverflow(!!el.value && el.scrollHeight > el.clientHeight + 2)
    })
    watch.observe(el)
    return () => watch.disconnect()
  }, [expanded])
  return (
    <Popover.Root
      modal={false}
      open={suggestions.length > 0}
      onOpenChange={(next) => {
        if (!next) closeSuggestions()
      }}
    >
      <Popover.Anchor asChild>
        <div
          ref={anchor}
          className="thread-editor"
          data-busy={busy || undefined}
          data-composer-expanded={expanded || undefined}
          data-composer-expandable={expanded || overflow || undefined}
          data-escape={expanded || undefined}
        >
          {children}
          {ready && pastes.length > 0 && (
            <div className="pt-pastes">
              {pastes.map((p, i) => (
                <TextCard
                  key={i}
                  text={p.text}
                  edit={() => openText(i)}
                  remove={() =>
                    book.replace(
                      room,
                      { text: value, pastes: pastes.filter((_, j) => j !== i) },
                      edits.selection,
                    )
                  }
                />
              ))}
            </div>
          )}
          <ReferenceChips
            refs={refs.filter((r) => !('token' in r))}
            change={(next) => reference([...refs.filter((r) => 'token' in r), ...next])}
          />
          {(overflow || expanded) && (
            <button
              type="button"
              data-composer-expand-toggle=""
              title={expanded ? '收起编辑区 (Esc)' : '放大编辑区'}
              aria-label={expanded ? '收起编辑区' : '放大编辑区'}
              aria-expanded={expanded}
              onMouseDown={(e) => e.preventDefault()}
              onClick={toggleSize}
            >
              {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
          )}
          <textarea
            ref={editor}
            aria-autocomplete="list"
            aria-controls={optionId ? listId : undefined}
            aria-activedescendant={optionId}
            onFocus={() => focus(true)}
            onBlur={() => {
              focus(false)
              compose(false)
            }}
            onSelect={(e) => {
              edits.selection = selection(e.currentTarget)
              if (value.includes('@'))
                moveCaret(edits.selection[0] === edits.selection[1] ? edits.selection[0] : -1)
            }}
            onCompositionStart={() => {
              edits.separate()
              compose(true)
            }}
            onCompositionEnd={() => {
              edits.separate()
              compose(false)
            }}
            rows={1}
            aria-label={side ? '侧聊消息' : '消息'}
            aria-description={!composing && prediction ? '空格或 Tab 接受输入建议，Esc 忽略' : undefined}
            data-prediction={!!(!composing && prediction) || undefined}
            placeholder={
              (!composing && prediction) || (agent === 'Codex' ? '和 Codex 一起工作' : '询问 ' + agent)
            }
            disabled={!ready}
            value={value}
            onPaste={(e) => {
              if (add && e.clipboardData.files.length) {
                e.preventDefault()
                add(e.clipboardData.files)
                return
              }
              const text = e.clipboardData.getData('text/plain')
              if (longText(text) && text.trim()) {
                e.preventDefault()
                const range = selection(e.currentTarget)
                history.current = { n: 0 }
                edits.selection = range
                book.replace(room, fold(room, range, text), [range[0], range[0]])
              }
            }}
            onChange={(e) => {
              history.current.n = 0
              highlight(0)
              const input = e.nativeEvent as InputEvent
              const next = e.target.value
              const pos = e.target.selectionStart
              if (next.includes('@')) moveCaret(pos)
              // Escape applies to this mention until the trigger is removed.
              // Pasted references are plain text unless the user types a new @.
              const pasted =
                input.inputType === 'insertFromPaste' && pos > 0 ? next.lastIndexOf('@', pos - 1) : -1
              if (pasted >= edits.selection[0]) ignoreAt(pasted)
              else if (
                ignoredAt >= 0 &&
                (next[ignoredAt] !== '@' ||
                  value.slice(0, ignoredAt + 1) !== next.slice(0, ignoredAt + 1) ||
                  (edits.selection[0] <= ignoredAt && edits.selection[1] > ignoredAt))
              )
                ignoreAt(-1)
              dismiss(undefined)
              if (next.startsWith('/') && !value.startsWith('/')) query?.()
              const kind =
                composing || input.isComposing
                  ? 'ime'
                  : ['insertText', 'deleteContentForward', 'deleteContentBackward'].includes(
                        input.inputType,
                      )
                    ? input.inputType
                    : ''
              update(e.target.value, kind, selection(e.currentTarget))
            }}
            onKeyDown={(e) => {
              if (composing || e.nativeEvent.isComposing || e.keyCode === 229) return
              const key = e.key.toLowerCase()
              if ((e.metaKey || e.ctrlKey) && !e.altKey && (key === 'z' || (e.ctrlKey && key === 'y'))) {
                e.preventDefault()
                history.current = { n: 0 }
                book.undo(room, e.shiftKey || key === 'y')
                return
              }
              const field = e.currentTarget,
                h = history.current
              if (optionId && !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey) {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault()
                  highlight(
                    (selected + (e.key === 'ArrowUp' ? -1 : 1) + suggestions.length) %
                      suggestions.length,
                  )
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  choose(suggestions[selected].key)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  closeSuggestions()
                  return
                }
              }
              if (e.key === 'Escape' && expanded) {
                e.preventDefault()
                e.stopPropagation()
                expand(false)
                return
              }
              if (!e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !value && !pastes.length) {
                if (e.key === 'Escape' && (prediction || room.predictionTurn)) {
                  e.preventDefault()
                  e.stopPropagation()
                  room.dismissPrediction()
                  book.redraw()
                  return
                }
                if ((e.key === 'Tab' || e.key === ' ') && prediction && !e.repeat) {
                  e.preventDefault()
                  room.dismissPrediction()
                  update(prediction)
                  return
                }
              }
              if (
                !e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                field.selectionStart === field.selectionEnd &&
                ((e.key === 'ArrowUp' && (h.n || field.selectionStart === 0)) ||
                  (e.key === 'ArrowDown' && h.n && field.selectionEnd === value.length))
              ) {
                const list = prompts()
                if (!list.length) return
                e.preventDefault()
                if (!h.n) h.original = { text: value, pastes, refs, selection: selection(field) }
                h.n = Math.max(0, Math.min(list.length, h.n + (e.key === 'ArrowUp' ? 1 : -1)))
                if (h.n) {
                  const text = list[h.n - 1]
                  book.replace(room, { text, pastes: [] }, [text.length, text.length])
                } else if (h.original) book.replace(room, h.original, h.original.selection)
                return
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (!disconnected && !pastes.length && actions && Object.hasOwn(actions, value)) {
                  choose(value)
                  return
                }
                if (canSend) {
                  h.n = 0
                  submit()
                }
              }
            }}
          />
          <div className="pt-toolbar">
            {add && (
              <>
                <input
                  type="file"
                  disabled={!ready}
                  accept={picturesOnly ? 'image/png,image/jpeg,image/gif,image/webp' : undefined}
                  hidden
                  multiple
                  onChange={(e) => {
                    if (e.target.files) add(e.target.files)
                    e.target.value = ''
                  }}
                />
              </>
            )}
            <AddMenu
              anchor={anchor}
              model={model}
              disabled={!ready || disconnected || !!room.launch}
              panel={panel}
              show={show}
              workspace={workspace}
              skills={skills}
              refs={refs}
              select={pick}
              goal={goal}
              query={query}
              draw={add && useImages ? (file) => add([file]) : undefined}
              refocus={() => editor.current?.focus({ preventScroll: true })}
            />
            <AgentControls
              remember={!side}
              active={model.active === id}
              covered={!!model.view || !!model.popup}
              fields={settings ? codexFields(settings) : controls?.fields.map(localizedField) || []}
              perModel={controls?.perModel}
              disabled={busy || !ready || disconnected}
              saving={controls?.saving || settings?.applying}
              usage={usage}
              refocus={() => editor.current?.focus({ preventScroll: true })}
              change={(key, value) => {
                if (!settings) return chooseControl?.(key, value)
                if (key === 'mode') configure({ ...settings, mode: value, selectedMode: value })
                else configure({ ...settings, access: value, policy: value })
              }}
            >
              {discover ? (
                <button
                  className="model-trigger pending-model"
                  disabled={discover.pending || !ready || disconnected}
                  onClick={discover.retry}
                  title="重新读取模型与配置"
                >
                  {discover.pending ? '正在读取配置…' : '读取模型与配置'}
                </button>
              ) : (
                settings &&
                (!hasModels ? (
                  <span
                    className="model-trigger fixed-model pending-model"
                    title="首次发送时核对可用模型与思考强度"
                  >
                    <span>{settings.model || '自动选择'}</span>{' '}
                    <em>
                      {settings.effort === 'default'
                        ? '中'
                        : effortLabels[settings.effort] || settings.effort}
                    </em>
                  </span>
                ) : (
                  <ModelPicker
                    id={id}
                    cached={cached}
                    active={model.active === id}
                    covered={!!model.view || !!model.popup}
                    frame={settings}
                    disabled={busy || !ready || disconnected || !!settings.applying}
                    syncing={false}
                    onOpen={() => {}}
                    command={() => {}}
                    refocus={() => editor.current?.focus()}
                    selectModel={(m, effort, speed) =>
                      configure({
                        ...settings,
                        model: m.id,
                        effort,
                        speed,
                        tier: speed === 'standard' ? undefined : speedId(m, speed),
                        changed: true,
                      })
                    }
                  />
                ))
              )}
            </AgentControls>
            <button
              className="thread-send"
              onMouseDown={(e) => e.preventDefault()}
              aria-label={stopping ? '正在停止' : (interrupt ? '停止' : '发送') + (side ? '侧聊' : '')}
              title={
                stopping
                  ? '正在停止'
                  : interrupt
                    ? '停止'
                    : busy && !steer
                      ? '任务结束后发送'
                      : '发送消息'
              }
              disabled={interrupt ? stopping || !ready || disconnected : !canSend}
              onClick={() => {
                if (interrupt) return stop()
                history.current = { n: 0 }
                if (!pastes.length && actions && Object.hasOwn(actions, value)) choose(value)
                else submit()
              }}
            >
              {stopping ? (
                <LoaderCircle className="spin" size={15} />
              ) : interrupt ? (
                <Square size={12} fill="currentColor" />
              ) : (
                <ArrowUp size={18} />
              )}
            </button>
          </div>
        </div>
      </Popover.Anchor>
      {suggestions.length > 0 && (
        <Popover.Portal>
          <Popover.Content
            role="listbox"
            aria-label={mention ? '引用设备或对话' : '指令'}
            id={listId}
            className={'menu pt-commands' + (mention ? ' pt-mentions' : '')}
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={10}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => {
              if (e.target === editor.current) e.preventDefault()
            }}
          >
            {suggestions.map(({ key, hint, ref }, i) => (
              <button
                type="button"
                role="option"
                aria-selected={i === selected}
                tabIndex={-1}
                key={key}
                data-section={
                  (ref?.kind === 'chat' && suggestions[i - 1]?.ref?.kind === 'device') || undefined
                }
                id={listId + '-' + i}
                onMouseDown={(e) => e.preventDefault()}
                onPointerMove={() => highlight(i)}
                onClick={() => choose(key)}
                title={ref?.label || hint || key}
              >
                {ref && <ReferenceIcon r={ref} />}
                <span>{ref?.label || key}</span>
                {hint && <small>{hint}</small>}
              </button>
            ))}
          </Popover.Content>
        </Popover.Portal>
      )}
    </Popover.Root>
  )
}
