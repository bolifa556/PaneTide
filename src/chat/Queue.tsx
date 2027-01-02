import { ContextMenu } from 'radix-ui'
import { useState } from 'react'
import { Arrow, Reveal } from '../Disclosure'
import {
  MessageSquarePlus,
  Check,
  GripVertical,
  Pencil,
  Play,
  X,
  Paperclip,
  CircleAlert,
} from 'lucide-react'
import { ImagePreview } from '../ImagePreview'
import { type Delivery, type Letter } from './delivery'

type Change = (
  id: string,
  action: 'start' | 'delete' | 'move' | 'update',
  details?: { to?: number; text?: string },
) => void
export function Queue({
  delivery,
  native,
  editNative,
  change,
  idle,
  enabled,
  exclude,
  moveSide,
  resume,
  steerTurn,
}: {
  delivery: Delivery
  native: import('./room').Room['nativeQueue']
  editNative: (id: string, value?: string) => void
  change?: Change
  idle?: boolean
  enabled: boolean
  exclude?: Letter
  moveSide?: (m: Letter) => void
  resume?: (m: Letter) => void
  steerTurn?: string
}) {
  const [collapsed, collapse] = useState(false)
  const rows = delivery.rows.filter((m) => m !== exclude && m.state !== 'sending')
  const upstream = native.filter((n) => !delivery.rows.some((l) => l.id === n.requestId))
  if (!rows.length && !upstream.length) return null
  const multi = rows.length + upstream.length > 1
  const folded = multi && collapsed && rows.every((m) => m.state === 'queued')
  return (
    <section className="pt-outbox" aria-label="待发送消息">
      {multi && (
        <button className="pt-queue-head" aria-expanded={!folded} onClick={() => collapse(!folded)}>
          <Arrow open={!folded} />
          待发送 · {rows.length + upstream.length}
          {[...rows, ...upstream].some((m) => m.revision !== undefined) && ' · 编辑中'}
        </button>
      )}
      <Reveal open={!folded}>
        <div className="pt-queue-items">
          {upstream.map((item) => (
            <Row
              key={'native:' + item.id}
              delivery={delivery}
              m={{ id: item.id, text: item.text, state: 'queued', files: [], revision: item.revision }}
              enabled={enabled && !!change}
              multi={native.length > 1 && !!change}
              native={{
                index: native.indexOf(item),
                editable: !!item.editable,
                edit: editNative,
                change,
                idle: !!idle && item === native[0],
              }}
            />
          ))}
          {rows.map((m) => (
            <Row
              key={m.id}
              {...{ delivery, m, enabled, multi: multi && !exclude, resume, steerTurn, moveSide }}
            />
          ))}
        </div>
      </Reveal>
    </section>
  )
}
function Row({
  delivery,
  native,
  resume,
  steerTurn,
  m,
  moveSide,
  enabled,
  multi,
}: {
  delivery: Delivery
  native?: {
    index: number
    editable: boolean
    idle: boolean
    edit: (id: string, value?: string) => void
    change?: Change
  }
  resume?: (m: Letter) => void
  steerTurn?: string
  m: Letter
  moveSide?: (m: Letter) => void
  enabled: boolean
  multi: boolean
}) {
  const value = m.revision
  const edit = (next?: string) => (native ? native.edit(m.id, next) : delivery.edit(m.id, next))
  const transferType = native ? 'application/x-panetide-native-letter' : 'application/x-panetide-letter'
  const move = (id: string, to: number) =>
    native ? native.change?.(id, 'move', { to }) : delivery.move(id, to)
  const index = native ? native.index : delivery.rows.indexOf(m)
  const [preview, show] = useState(false)
  const [confirm, check] = useState(false)
  const images = m.files.filter((f) => f.image).map((f) => f.file)
  const queued = m.state === 'queued',
    uncertain = m.state === 'uncertain'
  const title =
    m.problem || (uncertain ? '请先核对对话记录' : m.state === 'paused' ? '已暂停' : '本轮结束后发送')
  const save = () => {
    if (value === undefined || (!value.trim() && !m.files.length && !m.refs?.length)) return
    if (native) {
      if (!native.change) return
      if (value === m.text) return edit()
      native.change(m.id, 'update', { text: value })
    } else delivery.update(m.id, value)
  }
  const row = (
    <div
      className="pt-letter"
      data-native={native ? 'true' : undefined}
      data-state={m.state}
      data-hint={title}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(transferType)) e.preventDefault()
      }}
      onDrop={(e) => {
        const id = e.dataTransfer.getData(transferType)
        if (id) {
          e.preventDefault()
          move(id, index)
        }
      }}
    >
      {preview && (
        <ImagePreview
          files={images}
          annotations={m.files.filter((f) => f.image).map((f) => f.marks)}
          initial={0}
          close={() => show(false)}
        />
      )}
      {multi && queued ? (
        <button
          aria-label="调整顺序"
          data-hint="拖动排序或使用上下方向键"
          draggable
          onDragStart={(e) => e.dataTransfer.setData(transferType, m.id)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault()
              move(m.id, index + (e.key === 'ArrowUp' ? -1 : 1))
            }
          }}
        >
          <GripVertical size={14} />
        </button>
      ) : !queued ? (
        <CircleAlert size={14} />
      ) : (
        <span className="pt-queued-label">{native ? '已排队' : '等待发送'}</span>
      )}
      {m.files.length > 0 && (
        <button
          className="pt-letter-files"
          data-hint={m.files.map((f) => f.file.name).join('\n')}
          disabled={!images.length}
          onClick={() => show(true)}
        >
          <Paperclip size={13} />
          {m.files.length}
        </button>
      )}
      {value !== undefined ? (
        <textarea
          autoFocus
          rows={2}
          aria-label="编辑排队消息"
          readOnly={!!native && !native.change}
          value={value}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              edit()
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              save()
            }
          }}
        />
      ) : (
        <div className="pt-letter-snapshot">
          <span>
            {[
              m.origin && '来自「' + m.origin.title + '」',
              ...(m.refs || []).filter((r) => !('token' in r)).map((r) => r.label),
              m.text || m.files[0]?.file.name,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {!queued && (
            <small>
              {uncertain ? '发送待确认 · ' : ''}
              {title}
            </small>
          )}
        </div>
      )}
      {value !== undefined ? (
        <>
          <button
            aria-label="保存排队消息"
            disabled={
              !!(native && !native.change) || (!value.trim() && !m.files.length && !m.refs?.length)
            }
            onClick={save}
          >
            <Check size={15} />
          </button>
          <button aria-label="放弃编辑" onClick={() => edit(undefined)}>
            <X size={15} />
          </button>
        </>
      ) : (
        <>
          {m.files.some((f) => f.missing) ? (
            <button aria-label="移除缺失附件" onClick={() => delivery.removeMissing(m.id)}>
              移除缺失附件
            </button>
          ) : (
            !queued &&
            !m.origin && (
              <button
                aria-label={uncertain ? '确认后重发' : '继续发送'}
                disabled={!enabled}
                onClick={() =>
                  uncertain && !confirm ? check(true) : resume ? resume(m) : delivery.resume(m.id)
                }
              >
                {uncertain ? confirm ? '确认重发' : '重发' : <Play size={14} />}
              </button>
            )
          )}
          {native?.idle && native.change && (
            <button aria-label="继续发送" onClick={() => native.change?.(m.id, 'start')}>
              <Play size={14} />
            </button>
          )}
          {queued &&
            !m.origin &&
            enabled &&
            steerTurn &&
            !delivery.pending &&
            !m.files.some((f) => f.missing) &&
            (delivery.rows[0] !== m || !m.expectedTurnId) && (
              <button
                aria-label="立即发送"
                data-hint="立即发送"
                onClick={() => delivery.prioritize(m.id, steerTurn)}
              >
                <Play size={14} />
              </button>
            )}
          {!m.origin && (!native || (native.change && native.editable)) && (
            <button aria-label="编辑消息" onClick={() => edit(m.text)}>
              <Pencil size={14} />
            </button>
          )}
          {(!native || native.change) && (
            <button
              aria-label={queued ? '取消排队' : '移除待发送消息'}
              onClick={() => (native ? native.change?.(m.id, 'delete') : delivery.remove(m.id))}
            >
              <X size={15} />
            </button>
          )}
        </>
      )}
    </div>
  )
  if (m.origin || !moveSide || !queued || m.expectedTurnId || value !== undefined) return row
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{row}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className="menu"
          collisionPadding={8}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <ContextMenu.Item onSelect={() => moveSide(m)}>
            <MessageSquarePlus size={15} />
            移至新侧聊草稿
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  )
}
