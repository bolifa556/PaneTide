import { FieldError } from '../Feedback'
import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import { ContextMenu, Dialog, DropdownMenu } from 'radix-ui'
import { Copy, GitFork, LoaderCircle, MoreHorizontal, Paperclip, Pencil, Quote } from 'lucide-react'
import type { Entry } from './turnLog'
import { Gallery } from './Images'
import { Question } from './Paste'
import { CopyButton } from './CopyButton'
import { Attachments, pendingFiles, UserBubble } from './PendingMessage'
import type { PendingFile } from '../drafts'

export type Revision = {
  item: string
  head: string
  later: boolean
  files: PendingFile[]
  follow: boolean
  text: string
  dropImages?: boolean
  request?: string
  error?: string
}
export const RevisionContext = createContext<{
  draft?: Revision
  enabled: boolean
  images: boolean
  files: boolean
  begin: (item: Entry) => void
  close: () => void
  send: (item: Entry) => void
} | null>(null)
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

function InlineEditor({ item, draft }: { item: Entry; draft: Revision }) {
  const actions = useContext(RevisionContext)!
  const [text, change] = useState(draft.text)
  const [confirm, show] = useState(false)
  const [drop, remove] = useState(!!draft.dropImages)
  const field = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [files, updateFiles] = useState(draft.files)
  const [issue, warn] = useState('')
  function save(next: PendingFile[]) {
    if (draft.request) return
    warn('')
    draft.files = next
    updateFiles(next)
  }
  function attach(list: FileList) {
    const added = pendingFiles(list, actions.files, actions.images)
    if (typeof added === 'string') return warn(added)
    save([...files, ...added])
  }
  const unsupported = !actions.images && ((!drop && !!item.images?.length) || files.some((f) => f.image))
  const disabled =
    !!draft.request ||
    !actions.enabled ||
    unsupported ||
    (!drop && text === item.text && !files.length) ||
    !text.trim()
  const later = draft.later
  function submit() {
    if (disabled) return
    if (later && !confirm) return show(true)
    show(false)
    actions.send(item)
  }
  useLayoutEffect(() => {
    const input = field.current!
    input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
  }, [])
  useLayoutEffect(() => {
    const input = field.current!
    if (!CSS.supports('field-sizing', 'content')) {
      input.style.height = 'auto'
      input.style.height = input.scrollHeight + 'px'
    }
  }, [text])
  return (
    <div className="pt-revision">
      {!!item.images?.length && (
        <div className="pt-revision-images">
          {!drop && <Gallery pictures={item.images} />}
          <button
            disabled={!!draft.request}
            onClick={() => {
              draft.dropImages = !drop
              remove(!drop)
            }}
          >
            {drop ? '恢复图片' : '移除图片'}
          </button>
        </div>
      )}
      <Attachments files={files} save={save} disabled={!!draft.request} />
      <textarea
        onPaste={(e) => {
          if (!draft.request && e.clipboardData.files.length) {
            e.preventDefault()
            attach(e.clipboardData.files)
          }
        }}
        aria-label="编辑已发送消息"
        rows={1}
        ref={field}
        value={text}
        readOnly={!!draft.request}
        onChange={(e) => {
          draft.text = e.target.value
          change(draft.text)
        }}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.nativeEvent.isComposing || e.keyCode === 229 || draft.request) return
          if (e.key === 'Escape') {
            e.preventDefault()
            actions.close()
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            submit()
          }
        }}
      />
      {(issue || unsupported || draft.error) && (
        <FieldError
          className="pt-edit-fault"
          message={issue || (unsupported ? '当前模型不支持图片，请移除图片或切换模型' : draft.error)}
        />
      )}
      <div className="pt-revision-buttons">
        {(actions.files || actions.images) && (
          <>
            <input
              type="file"
              hidden
              multiple
              ref={picker}
              accept={actions.files ? undefined : 'image/png,image/gif,image/jpeg,image/webp'}
              disabled={!!draft.request}
              onChange={(e) => {
                if (e.target.files?.length) attach(e.target.files)
                e.target.value = ''
              }}
            />
            <button
              className="pt-revise-add"
              title="添加附件"
              aria-label="添加附件"
              disabled={!!draft.request}
              onClick={() => picker.current?.click()}
            >
              <Paperclip size={16} />
            </button>
          </>
        )}
        <button disabled={!!draft.request} onClick={actions.close}>
          取消
        </button>
        <button disabled={disabled} onClick={submit}>
          {draft.request ? <LoaderCircle size={14} className="spin" /> : '发送'}
        </button>
      </div>
      {confirm && (
        <Dialog.Root open onOpenChange={show}>
          <Dialog.Portal>
            <Dialog.Overlay className="scrim" />
            <Dialog.Content
              className="dialog pt-revise-dialog"
              onCloseAutoFocus={(e) => {
                e.preventDefault()
                field.current?.focus({ preventScroll: true })
              }}
            >
              <Dialog.Title>编辑这条消息？</Dialog.Title>
              <Dialog.Description>
                将替换原回复并移除后续消息。
                <br />
                已执行的操作和文件更改不会撤销。
              </Dialog.Description>
              <div className="actions">
                <Dialog.Close className="secondary">取消</Dialog.Close>
                <button className="primary" disabled={disabled} onClick={submit}>
                  编辑并发送
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </div>
  )
}

type Actions = { item: Entry; quote?: () => void; branch?: () => void }
export function UserMessage({
  item,
  quote,
  branch,
  editBranch,
  first,
}: { first: boolean; editBranch?: () => void } & Actions) {
  const edit = useContext(RevisionContext)
  const draft = edit?.draft
  if (draft && draft.item === item.id)
    return (
      <div className="pt-user" data-message={item.id}>
        <InlineEditor item={item} draft={draft} />
      </div>
    )
  const editable = first && item.editable && edit?.enabled && !draft
  const time =
    item.sentAt && item.sentAt > 0 && item.sentAt < 8640000000000000 ? new Date(item.sentAt) : null
  const body = (
    <UserBubble
      data-message={item.id}
      actions={
        item.text && (
          <>
            {time && (
              <time dateTime={time.toISOString()} title={time.toLocaleString()}>
                {clock.format(time)}
              </time>
            )}
            <CopyButton value={item.text} label="复制消息" />
            {editable && (
              <button title="编辑消息" aria-label="编辑消息" onClick={() => edit.begin(item)}>
                <Pencil size={14} />
              </button>
            )}
          </>
        )
      }
    >
      {!!item.images?.length && (
        <div className="pt-question-images">
          <Gallery pictures={item.images} />
        </div>
      )}
      {item.text && <Question id={item.id} text={item.text} />}
    </UserBubble>
  )
  if (!item.text || !(editable || branch || quote || editBranch)) return body
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger
        asChild
        onContextMenu={(event) => {
          if ((event.target as Element).closest('.pt-images')) event.preventDefault()
        }}
      >
        {body}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className="menu"
          collisionPadding={8}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <ContextMenu.Item
            onSelect={() => void navigator.clipboard.writeText(item.text).catch(() => {})}
          >
            <Copy size={14} />
            复制
          </ContextMenu.Item>
          {editable && (
            <ContextMenu.Item onSelect={() => edit.begin(item)}>
              <Pencil size={14} />
              编辑消息
            </ContextMenu.Item>
          )}
          {quote && (
            <ContextMenu.Item onSelect={quote}>
              <Quote size={14} />
              引用消息
            </ContextMenu.Item>
          )}
          {(branch || editBranch) && <ContextMenu.Separator />}
          {branch && (
            <ContextMenu.Item onSelect={branch}>
              <GitFork size={14} />
              从本轮创建分支
            </ContextMenu.Item>
          )}
          {editBranch && (
            <ContextMenu.Item onSelect={editBranch}>
              <Pencil size={14} />
              编辑并创建分支
            </ContextMenu.Item>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  )
}
export function ResponseMenu({ branch, quote }: Omit<Actions, 'item'>) {
  if (!branch && !quote) return null
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger aria-label="更多回复操作" title="更多">
        <MoreHorizontal size={15} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu"
          align="start"
          sideOffset={5}
          collisionPadding={8}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {quote && (
            <DropdownMenu.Item onSelect={quote}>
              <Quote size={14} />
              引用回复
            </DropdownMenu.Item>
          )}
          {branch && (
            <DropdownMenu.Item onSelect={branch}>
              <GitFork size={14} />
              从本轮创建分支
            </DropdownMenu.Item>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
