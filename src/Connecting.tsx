import { LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'

// The delay is visual only. It never blocks the channel or moves the transcript.
export function Connecting({ text }: { text: string }) {
  const [delayed, setDelayed] = useState(false)
  useEffect(() => {
    setDelayed(false)
    const timer = window.setTimeout(() => setDelayed(true), 8000)
    return () => clearTimeout(timer)
  }, [text])
  return (
    <div className="opening" role="status">
      <LoaderCircle className="spin" size={15} />
      {delayed ? text + '，等待响应…' : text}
    </div>
  )
}
