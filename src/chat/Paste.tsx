import { useContext, useState } from 'react'
import { Folds } from './viewState'
import { Dialog } from 'radix-ui'
import { ScanText, ChevronRight, X, Copy, Check } from 'lucide-react'
import { longText } from './editing'

export function TextCard({
  text,
  edit,
  remove,
}: {
  text: string
  edit?: () => void
  remove?: () => void
}) {
  const [copied, set] = useState(false)
  const heading = text.slice(0, 180).replace(/\s+/g, ' ').trim() || '粘贴的文本'
  return (
    <Dialog.Root onOpenChange={() => set(false)}>
      <div className="pt-paste">
        <Dialog.Trigger className="pt-paste-open" data-hint="预览文本">
          <ScanText size={19} />
          <strong>{heading}</strong>
        </Dialog.Trigger>
        {edit ? (
          <button className="pt-paste-edit" onClick={edit}>
            <span>在文本框中显示</span>
            <ChevronRight size={13} />
          </button>
        ) : (
          <Dialog.Trigger className="pt-paste-edit">
            {text.length.toLocaleString()} 个字符
            <ChevronRight size={13} />
          </Dialog.Trigger>
        )}
        {remove && (
          <button
            className="pt-paste-remove"
            aria-label="移除粘贴的文本"
            onMouseDown={(e) => e.preventDefault()}
            onClick={remove}
          >
            <X size={12} />
          </button>
        )}
      </div>
      <Dialog.Portal>
        <Dialog.Overlay className="pt-text-shade" />
        <Dialog.Content className="pt-text-preview" aria-describedby={undefined}>
          <header>
            <Dialog.Title>粘贴的文本</Dialog.Title>
            <button
              className="icon"
              aria-label={copied ? '已复制' : '复制全文'}
              onClick={() =>
                void navigator.clipboard
                  .writeText(text)
                  .then(() => set(true))
                  .catch(() => set(false))
              }
            >
              {copied ? <Check /> : <Copy />}
            </button>
            <Dialog.Close className="icon" aria-label="关闭预览">
              <X />
            </Dialog.Close>
          </header>
          <pre tabIndex={0}>{text}</pre>
          {edit && (
            <Dialog.Close className="secondary" onClick={edit}>
              在文本框中显示
            </Dialog.Close>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function FoldedQuestion({ id, text }: { id: string; text: string }) {
  const hit = useContext(Folds)?.hit
  return hit === id ? (
    <div className="thread-question pt-find-text" tabIndex={0}>
      {text}
    </div>
  ) : (
    <TextCard text={text} />
  )
}

export function Question({ id, text }: { id?: string; text: string }) {
  return longText(text) ? (
    id ? (
      <FoldedQuestion id={id} text={text} />
    ) : (
      <TextCard text={text} />
    )
  ) : (
    <div className="thread-question">{text}</div>
  )
}
