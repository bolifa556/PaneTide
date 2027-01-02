import { tabInPopover } from './shortcuts'
import { InlineError } from './Feedback'
import { useAnnotation, AnnotationLayer } from './chat/AnnotationLayer'
import type { Annotation } from './chat/annotations'
import { ScanLine } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { ChevronLeft, ChevronRight, Download, Copy, Check, X, Minus, Plus, Maximize } from 'lucide-react'
import { useState, useRef, useEffect, useLayoutEffect } from 'react'
import { invoke } from '@tauri-apps/api/core'
import './preview.css'

export async function savePicture(file: File) {
  await invoke('save_preview', await file.arrayBuffer(), {
    headers: { 'x-filename': btoa(String.fromCharCode(...new TextEncoder().encode(file.name))) },
  })
}
export async function copyPicture(file: Promise<File>) {
  // WebKit needs the clipboard call itself to stay inside the user gesture.
  const png = file.then(async (original) => {
    if (original.type === 'image/png') return original
    const bitmap = await createImageBitmap(original)
    const canvas = document.createElement('canvas')
    try {
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
      return await new Promise<Blob>((ok, no) =>
        canvas.toBlob((b) => (b ? ok(b) : no(Error('图片格式不可用'))), 'image/png'),
      )
    } finally {
      bitmap.close()
      canvas.width = canvas.height = 0
    }
  })
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
}

export function ImagePreview({
  files,
  load,
  initial,
  close,
  annotations,
  annotate,
}: {
  files: (File | string)[]
  load?: (index: number, signal: AbortSignal) => Promise<File>
  initial: number
  annotations?: (Annotation[] | undefined)[]
  annotate?: (file: File, marks: Annotation[]) => void
  close: () => void
}) {
  // This shared viewer has no Radix trigger. Capture the focused thumbnail
  // once so closing the portal does not drop keyboard navigation onto body.
  const [attempt, retry] = useState(0)
  const [copied, copiedNow] = useState<File>()
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => copiedNow(undefined), 1400)
    return () => clearTimeout(timer)
  }, [copied])
  const [opener] = useState(() => document.activeElement)
  const [index, select] = useState(initial),
    [url, setURL] = useState(''),
    [error, setError] = useState('')
  const [loaded, received] = useState<{ index: number; file: File }>()
  const editing = useAnnotation()
  const marking = !!editing.marks
  const [size, measure] = useState([0, 0])
  const marks = editing.marks ?? annotations?.[index] ?? []
  const source = files[index]
  const file = typeof source === 'string' ? (loaded?.index === index ? loaded.file : undefined) : source
  const name = typeof source === 'string' ? source : source.name
  const loader = useRef(load)
  loader.current = load
  const pic = useRef<HTMLImageElement>(null),
    stage = useRef<HTMLDivElement>(null),
    percent = useRef<HTMLButtonElement>(null)
  const point = useRef({ x: 0, y: 0, scale: 1 }),
    drag = useRef<{ x: number; y: number } | null>(null)
  const [hidden, hide] = useState(false)
  const timer = useRef(0)
  const wake = () => {
    hide(false)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => hide(true), 2200)
  }
  useLayoutEffect(() => {
    drag.current = null
    if (!file) {
      setURL('')
      setError('')
      received(undefined)
      let active = true
      const reader = new AbortController()
      void loader.current?.(index, reader.signal).then(
        (f) => {
          if (active) received({ index, file: f })
        },
        () => {
          if (active) setError('原图不可用')
        },
      )
      return () => {
        active = false
        reader.abort()
      }
    }
    point.current = { x: 0, y: 0, scale: 1 }
    const src = URL.createObjectURL(file)
    setURL(src)
    setError('')
    wake()
    return () => {
      clearTimeout(timer.current)
      URL.revokeObjectURL(src)
    }
  }, [file, index, attempt])
  useEffect(() => () => clearTimeout(timer.current), [])
  const change = (by: number) => {
    select((i) => Math.min(files.length - 1, Math.max(0, i + by)))
    wake()
  }
  const zoom = (amount: number, x = 0, y = 0, dx = 0, dy = 0) => {
    const image = pic.current,
      area = stage.current
    if (!image || !area || !image.naturalWidth) return
    const p = point.current
    const fit = Math.min(
      1,
      area.clientWidth / image.naturalWidth,
      area.clientHeight / image.naturalHeight,
    )
    const scale = Math.max(fit, Math.min(10, amount || fit)),
      ratio = scale / p.scale
    const clamp = (v: number, n: number) => Math.sign(v) * Math.min(Math.abs(v), Math.max(0, n / 2))
    p.x = clamp(x + (p.x - x) * ratio + dx, image.naturalWidth * scale - area.clientWidth)
    p.y = clamp(y + (p.y - y) * ratio + dy, image.naturalHeight * scale - area.clientHeight)
    p.scale = scale
    image.parentElement!.style.transform =
      scale === 1 && !p.x && !p.y
        ? 'none'
        : 'translate(' + p.x + 'px,' + p.y + 'px) scale(' + scale + ')'
    image.style.visibility = 'visible'
    if (percent.current) percent.current.textContent = Math.round(scale * 100) + '%'
  }
  useEffect(() => {
    const el = stage.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      zoom(
        point.current.scale * Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.003)),
        e.clientX - r.left - r.width / 2,
        e.clientY - r.top - r.height / 2,
      )
    }
    el.addEventListener('wheel', wheel, { passive: false })
    const obs = new ResizeObserver(() => zoom(0))
    obs.observe(el)
    let base = 1
    const gesture = (e: Event) => {
      e.preventDefault()
      if (e.type === 'gesturestart') base = point.current.scale
      else zoom(base * (e as Event & { scale: number }).scale)
    }
    el.addEventListener('gesturestart', gesture)
    el.addEventListener('gesturechange', gesture)
    return () => {
      obs.disconnect()
      el.removeEventListener('wheel', wheel)
      el.removeEventListener('gesturestart', gesture)
      el.removeEventListener('gesturechange', gesture)
    }
  }, [])
  const save = async () => {
    if (!file) return
    try {
      await savePicture(file)
    } catch (e) {
      setError(String(e))
    }
  }
  const copy = async () => {
    if (!file) return
    try {
      await copyPicture(Promise.resolve(file))
      copiedNow(file)
      setError('')
    } catch {
      setError('无法复制图片')
    }
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v) marking ? editing.cancel() : close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Content
          className="image-viewer"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            // Leave the first action focused for keyboard users only. With
            // the mouse, keep Tab navigation inside the viewer itself.
            if (opener?.matches('button:focus-visible,[role=button]:focus-visible')) return
            e.preventDefault()
            if (e.target instanceof HTMLElement) e.target.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            if (
              opener instanceof HTMLElement &&
              opener.isConnected &&
              document.activeElement === document.body &&
              !document.querySelector('.image-viewer')
            )
              opener.focus({ preventScroll: true })
          }}
          data-idle={(!marking && hidden) || undefined}
          data-marking={marking || undefined}
          onPointerMove={wake}
          onKeyDownCapture={(e) => {
            wake()
            if (!marking && e.key === 'Tab') return tabInPopover(e)
            if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
            e.preventDefault()
            e.stopPropagation()
            if (marking) editing.cancel()
            else close()
          }}
          onClick={(e) => {
            if (!marking && e.target === e.currentTarget) close()
          }}
          onKeyDown={(e) => {
            if (marking) {
              if (e.target instanceof HTMLInputElement) return
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
                e.preventDefault()
                editing.step(e.shiftKey)
              }
              return
            }
            if (e.key === 'ArrowLeft') change(-1)
            else if (e.key === 'ArrowRight') change(1)
            else if (e.metaKey || e.ctrlKey) {
              if (e.key === 'c') void copy()
              else if (e.key === 's') void save()
              else return
            } else return
            e.preventDefault()
          }}
        >
          <header>
            <Dialog.Title data-hint={name}>{name}</Dialog.Title>
            {files.length > 1 && (
              <span>
                {index + 1} / {files.length}
              </span>
            )}
            {marking && file ? (
              <div className="pt-mark-decisions">
                <button onClick={editing.cancel}>取消</button>
                <button
                  onClick={() => {
                    annotate?.(file, marks)
                    editing.cancel()
                    wake()
                  }}
                >
                  完成
                </button>
              </div>
            ) : (
              <>
                {!!annotate && !!file && (
                  <button
                    disabled={!!error}
                    aria-label="标注图片"
                    data-hint="标注图片"
                    onClick={() => editing.start(marks)}
                  >
                    <ScanLine />
                  </button>
                )}
                <button disabled={!file} aria-label="保存原图" onClick={() => void save()}>
                  <Download />
                </button>
                <button
                  disabled={!file}
                  aria-label="复制图片"
                  data-hint="复制图片"
                  onClick={() => void copy()}
                >
                  {file && copied === file ? <Check /> : <Copy />}
                </button>
                <Dialog.Close aria-label="关闭预览">
                  <X />
                </Dialog.Close>
              </>
            )}
          </header>
          <div
            className="image-stage"
            ref={stage}
            onClick={(e) => {
              if (!marking && e.target === e.currentTarget) close()
            }}
          >
            <div className="pt-image-sheet">
              <img
                ref={pic}
                key={url}
                src={url || undefined}
                alt={name}
                draggable={false}
                onLoad={(e) => {
                  measure([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])
                  zoom(0)
                }}
                onError={() => setError('图片无法显示')}
                onDoubleClick={() => zoom(point.current.scale === 1 ? 0 : 1)}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId)
                  drag.current = { x: e.clientX, y: e.clientY }
                }}
                onPointerMove={(e) => {
                  if (!drag.current) return
                  zoom(point.current.scale, 0, 0, e.clientX - drag.current.x, e.clientY - drag.current.y)
                  drag.current = { x: e.clientX, y: e.clientY }
                }}
                onLostPointerCapture={() => (drag.current = null)}
              />
              <AnnotationLayer
                width={size[0]}
                height={size[1]}
                marks={marks}
                controller={editing.controller}
              />
            </div>
          </div>
          {!marking && index > 0 && (
            <button className="prev" aria-label="上一张" onClick={() => change(-1)}>
              <ChevronLeft />
            </button>
          )}
          {!marking && index < files.length - 1 && (
            <button className="next" aria-label="下一张" onClick={() => change(1)}>
              <ChevronRight />
            </button>
          )}
          {!file && !error && <p role="status">正在读取原图…</p>}
          {error && (
            <InlineError className="preview-error" message={error}>
              {!file && <button onClick={() => retry((x) => x + 1)}>重试</button>}
            </InlineError>
          )}
          {marking ? (
            editing.toolbar
          ) : (
            <footer>
              <button aria-label="缩小" onClick={() => zoom(point.current.scale / 1.25)}>
                <Minus />
              </button>
              <button ref={percent} onClick={() => zoom(1)}>
                100%
              </button>
              <button aria-label="放大" onClick={() => zoom(point.current.scale * 1.25)}>
                <Plus />
              </button>
              <button aria-label="适应窗口" onClick={() => zoom(0)}>
                <Maximize />
              </button>
            </footer>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
