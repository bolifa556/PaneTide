import { useState, useEffect } from 'react'
import { FileText, X } from 'lucide-react'
import { previewImage } from './previewImage'
export function AttachmentChip({
  preview,
  item,
  remove,
  disabled,
}: {
  item: { file: File; image: boolean; missing?: boolean; marks?: unknown[] }
  preview: () => void
  remove: () => void
  disabled?: boolean
}) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!item.image) return
    let current = true,
      url = ''
    void previewImage(item.file, false, () => current)
      .catch(() => item.file)
      .then((blob) => {
        if (!current || !blob) return
        url = URL.createObjectURL(blob)
        setUrl(url)
      })
    return () => {
      current = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [item.file, item.image])
  return (
    <div
      className={'composer-file' + (item.image ? ' image' : '')}
      data-missing={item.missing}
      data-hint={item.missing ? '文件缺失，请移除后重新添加' : item.file.name}
    >
      {item.image ? (
        <img
          role="button"
          tabIndex={0}
          onMouseDown={(e) => e.preventDefault()}
          onClick={preview}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              e.stopPropagation()
              preview()
            }
          }}
          src={url || undefined}
          alt={item.file.name}
        />
      ) : (
        <>
          <FileText />
          <span>{item.missing ? '缺失 · ' + item.file.name : item.file.name}</span>
        </>
      )}
      {!!item.marks?.length && <span className="pt-mark-count">{item.marks.length} 处标注</span>}
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={remove}
        disabled={disabled}
        aria-label={'移除 ' + item.file.name}
      >
        <X />
      </button>
    </div>
  )
}
