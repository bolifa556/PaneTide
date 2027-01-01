import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'

export function SettingsTitle({
  label,
  back,
  children,
}: {
  label?: string
  back?: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    const root = node.closest('.settings')!
    const update = () => node.toggleAttribute('data-scrolled', root.scrollTop > 0)
    update()
    root.addEventListener('scroll', update, { passive: true })
    return () => root.removeEventListener('scroll', update)
  }, [])
  return (
    <div ref={ref} className="settings-title" data-tauri-drag-region>
      {children}
      {back && (
        <button className="icon back" aria-label={label} onClick={back}>
          <ArrowLeft />
        </button>
      )}
    </div>
  )
}
