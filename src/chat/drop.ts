import { useLayoutEffect, useRef, type RefObject } from 'react'

// One listener for the receiving room. Ignore pane, queue and text drags.
export function useFileDrop(anchor: RefObject<HTMLDivElement | null>, add?: (files: FileList) => void) {
  const handler = useRef(add)
  handler.current = add
  useLayoutEffect(() => {
    const pane = anchor.current?.closest<HTMLElement>('.thread-main,.thread-companion,.new-chat')
    if (!pane) return
    const files = (e: DragEvent) => e.dataTransfer?.types.includes('Files')
    const clear = () => {
      delete pane.dataset.fileDrop
    }
    function over(e: DragEvent) {
      if (!files(e)) return
      e.preventDefault()
      if (handler.current) {
        pane!.dataset.fileDrop = '松开以添加附件'
        e.dataTransfer!.dropEffect = 'copy'
      } else e.dataTransfer!.dropEffect = 'none'
    }
    function leave(e: DragEvent) {
      if (!e.relatedTarget || !pane!.contains(e.relatedTarget as Node)) clear()
    }
    function drop(e: DragEvent) {
      clear()
      if (!files(e)) return
      e.preventDefault()
      if (e.dataTransfer?.files.length) handler.current?.(e.dataTransfer.files)
    }
    pane.addEventListener('dragover', over)
    pane.addEventListener('dragleave', leave)
    pane.addEventListener('drop', drop)
    window.addEventListener('dragend', clear)
    return () => {
      pane.removeEventListener('dragover', over)
      pane.removeEventListener('dragleave', leave)
      pane.removeEventListener('drop', drop)
      window.removeEventListener('dragend', clear)
      clear()
    }
  }, [anchor])
}
