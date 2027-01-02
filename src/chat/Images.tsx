import { InlineError } from '../Feedback'
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { imageStream, type Picture } from './pictureStream'
export { imageStream, type Picture, type ImagePacket } from './pictureStream'
import { ImageOff, LoaderCircle } from 'lucide-react'
import { ContextMenu as Menu } from 'radix-ui'
import { ImagePreview, savePicture, copyPicture } from '../ImagePreview'

// A pair of observers per scroll container, not per image. A nearby
// thumbnail can be promoted without queuing a second transfer.
type Watch = (value: boolean, near: boolean) => void
function observers(root: Element) {
  const callbacks = new Map<Element, Watch>()
  const observe = (near: boolean) =>
    new IntersectionObserver(
      (entries) => {
        for (const e of entries) callbacks.get(e.target)?.(e.isIntersecting, near)
      },
      { root, rootMargin: near ? '180px 0px' : '0px' },
    )
  const near = observe(true),
    visible = observe(false)
  return (node: Element, cb: Watch) => {
    callbacks.set(node, cb)
    near.observe(node)
    visible.observe(node)
    return () => {
      callbacks.delete(node)
      near.unobserve(node)
      visible.unobserve(node)
      if (!callbacks.size) sets.delete(root)
    }
  }
}
const sets = new WeakMap<Element, ReturnType<typeof observers>>()
function watchNode(el: Element, callback: Watch) {
  const root = el.closest('.thread-log') || document.documentElement
  let watch = sets.get(root)
  if (!watch) {
    watch = observers(root)
    sets.set(root, watch)
  }
  return watch(el, callback)
}

type Source = ReturnType<typeof imageStream>
type Selection = { pictures: Picture[]; index: number }
const ImageSource = createContext<{
  chat?: string
  evict: Source['evict']
  watch: Source['watch']
  promote: Source['promote']
  read: Source['read']
  thumbnail: Source['thumbnail']
  open: (selection: Selection) => void
} | null>(null)

// A reply may complete or refresh the tool group while its picture is open.
// Keep the selected sequence stable until the viewer closes.
export function ConversationImages({ source, children }: { source: Source; children: ReactNode }) {
  const [selection, select] = useState<Selection>()
  useEffect(() => {
    const stop = source.watch((v) => {
      if (!v) select(undefined)
    })
    return () => {
      stop()
    }
  }, [source])
  const context = useMemo(
    () => ({
      chat: source.chat,
      read: source.read,
      thumbnail: source.thumbnail,
      evict: source.evict,
      watch: source.watch,
      promote: source.promote,
      open: select,
    }),
    [source],
  )
  return (
    <ImageSource.Provider value={context}>
      {children}
      {selection && (
        <ImagePreview
          files={selection.pictures.map((p) => p.name)}
          load={(i, signal) => source.read(selection.pictures[i], signal)}
          initial={selection.index}
          close={() => select(undefined)}
        />
      )}
    </ImageSource.Provider>
  )
}

function frameFor(w = 0, h = 0) {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return
  const scale = Math.min(1, 196 / w, 162 / h)
  const width = Math.max(32, Math.round(w * scale)),
    height = Math.max(32, Math.round(h * scale))
  return { width, aspectRatio: width + '/' + height }
}

function Thumbnail({ pic, open }: { pic: Picture; open: () => void }) {
  const node = useRef<HTMLButtonElement>(null)
  const initial = frameFor(pic.width, pic.height)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [painted, show] = useState(false)
  const [attempt, reload] = useState(0)
  const [fault, explain] = useState('')
  const [failed, fail] = useState(false)
  const source = useContext(ImageSource)
  useEffect(() => {
    const target = canvas.current
    if (!source || !target) return
    let nearby = false,
      inView = false,
      shown = false,
      drawn = false
    let timer = 0,
      request: AbortController | undefined
    const release = () => {
      if (drawn) {
        target.width = target.height = 0
        drawn = false
        show(false)
      }
    }
    const update = () => {
      clearTimeout(timer)
      if (!shown || !(nearby || inView)) {
        request?.abort()
        request = undefined
        // Give a short reversal of scroll direction a chance to reuse a thumb.
        if (drawn && shown) timer = window.setTimeout(release, 600)
        else release()
        return
      }
      if (drawn) return
      if (request) {
        if (inView) source.promote(pic.id)
        return
      }
      timer = window.setTimeout(
        () => {
          request = new AbortController()
          const { signal } = request
          void source
            .thumbnail(pic, signal, inView ? 1 : 0)
            .then(async (f) => {
              if (signal.aborted || !f) return
              const bitmap = await createImageBitmap(f)
              try {
                if (signal.aborted || !node.current) return
                const { width: w, height: h } = bitmap
                target.width = w
                target.height = h
                const ctx = target.getContext('2d', { willReadFrequently: true })
                if (!ctx) throw Error()
                ctx.drawImage(bitmap, 0, 0)
                const measured = frameFor(w, h)!
                node.current.style.width = measured.width + 'px'
                node.current.style.aspectRatio = measured.aspectRatio
                node.current.dataset.sized = 'true'
                drawn = true
                fail(false)
                show(true)
              } finally {
                bitmap.close()
              }
            })
            .catch(() => {
              if (!signal.aborted) fail(true)
            })
        },
        inView ? 12 : 120,
      )
    }
    const stop = watchNode(node.current!, (v, near) => {
      if (near) nearby = v
      else inView = v
      update()
    })
    const unwatch = source.watch((v) => {
      shown = v
      update()
    })
    return () => {
      stop()
      unwatch()
      clearTimeout(timer)
      request?.abort()
      target.width = target.height = 0
    }
  }, [source, pic.id, attempt])

  function retry() {
    fail(false)
    show(false)
    source?.evict(pic.id)
    reload((n) => n + 1)
  }
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger asChild disabled={failed || !painted}>
        <button
          type="button"
          className="pt-thumbnail"
          ref={node}
          disabled={!painted && !failed}
          aria-busy={(!painted && !failed) || undefined}
          data-sized={!!initial || undefined}
          style={initial}
          data-hint={failed ? '点击重试' : pic.name}
          aria-label={failed ? '重试读取 ' + pic.name : '预览 ' + pic.name}
          onClick={failed ? retry : open}
        >
          <canvas role="img" aria-label={pic.name} width={0} height={0} ref={canvas} hidden={!painted} />
          {failed ? (
            <span>
              <ImageOff size={16} />
              原图不可用
            </span>
          ) : (
            !painted && (
              <span>
                <LoaderCircle className="spin" size={14} />
              </span>
            )
          )}
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu">
          <Menu.Item onSelect={open}>预览</Menu.Item>
          <Menu.Item
            onSelect={() => {
              if (source) void copyPicture(source.read(pic)).catch(() => explain('无法复制图片'))
            }}
          >
            复制图片
          </Menu.Item>
          <Menu.Item
            onSelect={() => {
              if (source)
                void source
                  .read(pic)
                  .then(savePicture)
                  .catch(() => explain('无法保存原图'))
            }}
          >
            保存原图
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
      {fault && (
        <InlineError className="thread-state" message={fault}>
          <button type="button" aria-label="关闭提示" onClick={() => explain('')}>
            关闭
          </button>
        </InlineError>
      )}
    </Menu.Root>
  )
}

export function useImageChat() {
  return useContext(ImageSource)?.chat
}
export function Gallery({ pictures }: { pictures: Picture[] }) {
  const source = useContext(ImageSource)
  if (!source || !pictures.length) return null
  return (
    <div className="pt-images">
      {pictures.map((pic, i) =>
        pic.id.startsWith('preview-image:') ? (
          <button
            key={pic.id}
            disabled
            className="pt-thumbnail"
            aria-label="图片"
            style={frameFor(pic.width, pic.height)}
          />
        ) : (
          <Thumbnail key={pic.id} pic={pic} open={() => source.open({ pictures, index: i })} />
        ),
      )}
    </div>
  )
}
