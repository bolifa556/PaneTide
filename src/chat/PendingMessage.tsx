import { TextCard, Question } from './Paste'
import type { Paste } from './editing'
import { useState, useEffect, type ComponentProps, type ReactNode } from 'react'
import { ImagePreview } from '../ImagePreview'
import { AttachmentChip } from '../AttachmentChip'
import { previewImage } from '../previewImage'
import type { PendingFile } from '../drafts'
import type { Rooms, Room } from './room'
import type { Letter } from './delivery'
import { Paperclip } from 'lucide-react'

export function addFiles(
  rooms: Rooms,
  r: Room,
  list: FileList | File[],
  all: boolean,
  allowImages = true,
) {
  const files = pendingFiles(list, all, allowImages)
  if (typeof files === 'string') return files
  rooms.attach(r, [...r.files, ...files])
}

export function pendingFiles(list: FileList | File[], all: boolean, allowImages: boolean) {
  const added = Array.from(list).map((file) => ({
    file,
    image: /^image\/(png|jpeg|webp|gif)$/i.test(file.type),
  }))
  if (!all && added.some((f) => !f.image)) return '此 Agent 仅支持图片附件'
  if (!allowImages && added.some((f) => f.image)) return '当前模型不支持图片，请切换模型'
  // Each upload is streamed independently. The transport checks individual files.
  if (added.some((a) => a.file.size > 32 * 1024 * 1024)) return '单个附件不能超过 32 MB'
  return added
}
function Thumb({ file, show }: { file: File; show: () => void }) {
  const [url, set] = useState('')
  useEffect(() => {
    let alive = true,
      src = ''
    void previewImage(file, false, () => alive)
      .catch(() => file)
      .then((blob) => {
        if (alive && blob) {
          src = URL.createObjectURL(blob)
          set(src)
        }
      })
    return () => {
      alive = false
      if (src) URL.revokeObjectURL(src)
    }
  }, [file])
  return (
    <button onClick={show} aria-label={'预览 ' + file.name}>
      <img alt={file.name} src={url || undefined} />
    </button>
  )
}
// Radix passes a ref and context-menu props to the same root for a saved turn.
export function UserBubble({
  children,
  actions,
  pending,
  ...props
}: ComponentProps<'div'> & { actions?: ReactNode; pending?: boolean }) {
  return (
    <div {...props} className={'pt-user' + (pending ? ' pt-pending' : '')}>
      {children}
      <div className="pt-message-actions" aria-hidden={!actions || undefined}>
        {actions}
      </div>
    </div>
  )
}
export function PendingMessage({
  item,
  label,
}: {
  item: Pick<Letter, 'text' | 'files' | 'quote' | 'refs'> & { pastes?: Paste[] }
  label?: string
}) {
  const [preview, set] = useState<number>()
  const files = item.files.filter((f) => f.image).map((f) => f.file)
  return (
    <UserBubble
      pending
      aria-label="正在发送的消息"
      actions={label && <small role="status">{label}</small>}
    >
      {preview != null && (
        <ImagePreview
          files={files}
          annotations={item.files.filter((f) => f.image).map((f) => f.marks)}
          initial={preview}
          close={() => set(undefined)}
        />
      )}
      {item.refs?.some((r) => !('token' in r)) && (
        <div className="pt-ref-preview">
          {item.refs
            .filter((r) => !('token' in r))
            .map((r) => r.label)
            .join(' · ')}
        </div>
      )}
      {!!item.files.length && (
        <div className="pt-pending-files">
          {item.files.map(({ file, image }, i) =>
            image ? (
              <Thumb key={i} file={file} show={() => set(files.indexOf(file))} />
            ) : (
              <span key={i}>
                <Paperclip size={13} />
                {file.name}
              </span>
            ),
          )}
        </div>
      )}
      {item.pastes?.map((p, i) => (
        <TextCard key={i} text={p.text} />
      ))}
      {!item.quote && item.text ? (
        <Question text={item.text} />
      ) : (
        (item.text || item.quote) && (
          <div className="thread-question">
            {item.quote && <blockquote>{item.quote}</blockquote>}
            {item.text}
          </div>
        )
      )}
    </UserBubble>
  )
}
export function Attachments({
  disabled,
  files,
  save,
}: {
  disabled?: boolean
  files: PendingFile[]
  save: (files: PendingFile[]) => void
}) {
  const [preview, select] = useState<File>()
  if (!files.length) return null
  const images = files.filter((f) => f.image).map((f) => f.file)
  return (
    <div className="compose-files thread-files">
      {preview && images.includes(preview) && (
        <ImagePreview
          files={images}
          initial={images.indexOf(preview)}
          close={() => select(undefined)}
          annotations={files.filter((f) => f.image).map((f) => f.marks)}
          annotate={
            disabled
              ? undefined
              : (file, marks) =>
                  save(
                    files.map((f) =>
                      f.file === file ? { ...f, marks: marks.length ? marks : undefined } : f,
                    ),
                  )
          }
        />
      )}
      {files.map((item, index) => (
        <AttachmentChip
          disabled={disabled}
          key={item.file.name + '-' + index}
          item={item}
          preview={() => select(item.file)}
          remove={() => save(files.filter((_, i) => i !== index))}
        />
      ))}
    </div>
  )
}
