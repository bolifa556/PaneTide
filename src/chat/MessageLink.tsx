import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Channel, invoke } from '@tauri-apps/api/core'
import { ContextMenu as Menu, Dialog } from 'radix-ui'
import {
  Check,
  File,
  Folder,
  Image as Picture,
  FileText,
  FileCode,
  FileSpreadsheet,
  FileArchive,
  Braces,
  ChevronRight,
  FolderOpen,
  Terminal,
  CodeXml,
  AppWindow,
  Download,
  X,
  Monitor,
  Server,
  LoaderCircle,
} from 'lucide-react'
import { localOS, partsOf } from '../devicePath'
import { usePeek } from '../Peek'
import { openWebLink } from '../webLinks'
import { onServer, raw, slotOf } from '../routes'
import { ImagePreview } from '../ImagePreview'
import type { Workspace } from '../types'
import { targetOf, fileKind } from './links'
import { fileGlyphs } from './fileGlyphs'
import { textPage } from './textPage'
import './files.css'

export const LinkSource = createContext<{
  local: boolean
  name: string
  chat: string
  workspace?: Workspace
  identified?: boolean
  personal?: boolean
  reachable?: boolean
  openChat?: (id: string) => void
  browse?: (path: string) => void
  reconnect?: () => void
}>({ local: false, name: '文件', chat: '' })
type Part = { size: number; data: string; stamp: string }
type Progress = { bytes: number; total: number }
type Text = { text: string; partial: boolean; offset: number; size: number; stamp: string }
const sourceCode =
  /\.(?:pyi?|rs|[cm]?[jt]sx?|sh|zsh|go|java|swift|toml|[ch](?:pp)?|rb|php|html?|css|xml|sql|lua|ipynb)$/i
const textFile = /\.(?:te?xt|md|mdx|rst|markdown|log|jsonl?|ya?ml|tex|srt|csv|tsv|ini|vue|conf|r)$/i
const quicklook = /\.(?:docx?|xlsx?|pptx?|pdf|pages|numbers|key|heic|rtf)$/i
let editors: Promise<string[]> | undefined
function available() {
  return (editors ??= invoke<string[]>('document_editors')
    .then((x) => (Array.isArray(x) ? x : []))
    .catch(() => []))
}
function Glyph({ value }: { value: string }) {
  const type = fileKind(value)
  const suffix = value.split('.').pop()?.toLowerCase() || ''
  const alias: Record<string, string> = {
    tsx: 'jsx',
    mjs: 'js',
    cjs: 'js',
    pyi: 'py',
    zsh: 'sh',
    bash: 'sh',
    markdown: 'md',
  }
  const key = alias[suffix] || suffix
  const path = Object.hasOwn(fileGlyphs, key) ? fileGlyphs[key] : null
  if (path)
    return (
      <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
        <path d={path} />
      </svg>
    )
  const Icon =
    type === 'image'
      ? Picture
      : type === 'directory'
        ? Folder
        : /^(xlsx?|csv|tsv)$/.test(suffix)
          ? FileSpreadsheet
          : /^(json|yaml|toml)$/.test(suffix)
            ? Braces
            : /^(zip|gz|tgz|tar)$/.test(suffix)
              ? FileArchive
              : type === 'pdf' || /^(docx?|pptx?|txt|tex)$/.test(suffix)
                ? FileText
                : sourceCode.test(value)
                  ? FileCode
                  : File
  return <Icon size={14} />
}
function bytes(data: string) {
  const str = atob(data),
    out = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i)
  return out
}
const format = (n: number) =>
  n < 1024
    ? n + ' 字节'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : n < 1073741824
        ? (n / 1048576).toFixed(1) + ' MB'
        : (n / 1073741824).toFixed(1) + ' GB'
type Operation = 'open' | 'copy' | 'reveal' | 'editor' | 'save' | 'preview' | 'terminal' | 'contents'
export function Link({ href, children }: { href?: string; children: ReactNode }) {
  const peek = usePeek()
  const source = useContext(LinkSource)
  const [feedback, notify] = useState('')
  const [apps, assign] = useState<string[]>([])
  const [doc, preview] = useState<Text>()
  const [picture, image] = useState<File>()
  const [size, large] = useState<number>()
  const [progress, update] = useState<Progress>()
  const [working, setWorking] = useState(false)
  const job = useRef('')
  const timer = useRef(0)
  const stop = () => {
    if (job.current) void invoke('cancel_document', { transfer: job.current }).catch(() => {})
    job.current = ''
  }
  useEffect(
    () => () => {
      clearTimeout(timer.current)
      stop()
    },
    [],
  )
  const target = targetOf(href)
  if (!target) return <span>{children}</span>
  const file = target.kind === 'file'
  const value = target.value
  const os = localOS()
  const manager = os === 'macos' ? 'Finder' : os === 'windows' ? '文件资源管理器' : '文件管理器'
  const local = file && source.local && (!target.windows || os === 'windows')
  const kind = fileKind(value)
  const canRead =
    local ||
    (file && (!target.windows || source.personal) && source.identified !== false && !!source.chat)
  const online = local || !!source.reachable
  const name = partsOf(value).pop() || value
  const textual = sourceCode.test(name) || textFile.test(name)
  const location =
    file && target.line ? ':' + target.line + (target.column ? ':' + target.column : '') : ''
  const hint = value + location
  const primary: Operation | undefined = !file
    ? 'open'
    : !canRead || !online || (!local && kind === 'directory')
      ? undefined
      : !local
        ? 'preview'
        : kind === 'image'
          ? 'preview'
          : 'open'
  const show = (s: string) => {
    clearTimeout(timer.current)
    notify(s)
    timer.current = window.setTimeout(() => notify(''), s === '已复制' ? 1500 : 5000)
  }
  const inDialog = doc !== undefined || size !== undefined
  const cancel = () => {
    stop()
    setWorking(false)
    update(undefined)
  }
  const run = async (action: Operation, editor?: string, position = 0, stamp?: string) => {
    try {
      if (action === 'copy') {
        await navigator.clipboard.writeText(value)
        show('已复制')
        return
      }
      if (!file) {
        await openWebLink(value)
        return
      }
      if (!online) {
        source.reconnect?.()
        return
      }
      if (job.current) return
      const transfer = crypto.randomUUID()
      job.current = transfer
      notify('')
      setWorking(true)
      update(undefined)
      const status = new Channel<Progress>()
      status.onmessage = (p) => {
        if (job.current === transfer) update(p)
      }
      const check = () => {
        if (job.current !== transfer) throw Error('已取消')
      }
      const call = async <T,>(op: string, offset = 0, version?: string) => {
        check()
        const v = await onServer(slotOf(source.chat))<T>('document_action', {
          request: {
            action: op,
            editor,
            chat: raw(source.chat),
            path: value,
            line: target.line,
            column: target.column,
            workspace: source.workspace,
            transfer,
            offset,
            stamp: version,
          },
          progress: status,
        })
        check()
        return v
      }
      try {
        if (action === 'contents') {
          const data = call<ArrayBuffer>('contents')
          if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write)
            await navigator.clipboard.write([
              new ClipboardItem({
                'text/plain': data.then((buf) => new Blob([buf], { type: 'text/plain' })),
              }),
            ])
          else await navigator.clipboard.writeText(new TextDecoder().decode(await data))
          show('已复制')
        } else if (action === 'save') {
          if (await call<boolean>('save', 0, doc?.stamp)) show('已保存')
        } else if (action !== 'preview' || local) {
          await call(action)
        } else if (textual) {
          const p = await call<Part>('read', position, stamp)
          const page = textPage(bytes(p.data), position, p.size)
          if (!page) {
            preview(undefined)
            large(p.size)
            return
          }
          preview({ ...page, stamp: p.stamp })
        } else if (quicklook.test(name)) {
          const meta = await call<Part | null>('quicklook')
          if (meta) large(meta.size)
        } else if (kind === 'image') {
          const data = await call<ArrayBuffer | Part>('image')
          if (data instanceof ArrayBuffer) {
            image(
              new window.File([data], name, {
                type: 'image/' + name.split('.').pop()?.toLowerCase().replace(/^jpg$/, 'jpeg'),
              }),
            )
          } else large(data.size)
        } else {
          large((await call<Part>('stat')).size)
        }
      } catch (error) {
        if (job.current === transfer) throw error
      } finally {
        if (job.current === transfer) {
          job.current = ''
          setWorking(false)
          update(undefined)
        }
      }
    } catch (e) {
      if (!/^(?:Error: )?已取消$/.test(String(e)))
        show(
          action === 'copy'
            ? '复制失败'
            : file
              ? String(e)
                  .replace(/^Error: /, '')
                  .slice(0, 110)
              : '无法打开浏览器',
        )
    }
  }
  const indicate = (button: HTMLElement) =>
    peek.show(
      button,
      () => (
        <>
          {!local && source.identified && (
            <strong>
              {source.personal ? <Monitor /> : <Server />}
              {source.name}
            </strong>
          )}
          <span>{hint}</span>
        </>
      ),
      'pt-file-hint',
    )
  const lastEditor = apps[0]
  const openMenu = (open: boolean) => {
    if (open) window.getSelection()?.removeAllRanges()
    if (open && local) void available().then(assign)
  }
  return (
    <>
      <Menu.Root modal={false} onOpenChange={openMenu}>
        <Menu.Trigger asChild>
          {file ? (
            <button
              type="button"
              className="pt-path"
              onPointerEnter={(e) => indicate(e.currentTarget)}
              onPointerLeave={peek.leave}
              onFocus={(e) => {
                if (e.currentTarget.matches(':focus-visible')) indicate(e.currentTarget)
              }}
              onBlur={peek.leave}
              onMouseDown={(e) => {
                if (e.button === 2) e.preventDefault()
              }}
              onClick={(event) => {
                if (primary) void run(primary)
                else if (canRead && online && kind === 'directory' && source.browse) source.browse(value)
                else indicate(event.currentTarget)
              }}
              aria-description={local ? hint : source.name + ' · ' + hint}
            >
              {feedback === '已复制' ? <Check size={14} /> : <Glyph value={value} />}
              {children}
            </button>
          ) : (
            <a
              href={value}
              data-hint={value}
              onClick={(e) => {
                e.preventDefault()
                void run('open')
              }}
              onAuxClick={(e) => e.preventDefault()}
            >
              {children}
            </a>
          )}
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="menu document-menu" collisionPadding={10}>
            {!file && <Menu.Item onSelect={() => void run('open')}>在浏览器中打开</Menu.Item>}
            {local && (
              <>
                <Menu.Item onSelect={() => void run('open')}>
                  {kind === 'directory' ? '打开文件夹' : '打开文件'}
                </Menu.Item>
                {kind !== 'directory' && lastEditor && (
                  <Menu.Item onSelect={() => void run('editor', lastEditor)}>
                    <CodeXml />在 {lastEditor} 中打开
                  </Menu.Item>
                )}
                <Menu.Sub>
                  <Menu.SubTrigger>
                    打开方式
                    <ChevronRight className="end" />
                  </Menu.SubTrigger>
                  <Menu.Portal>
                    <Menu.SubContent className="menu document-menu" sideOffset={3} collisionPadding={10}>
                      {kind !== 'directory' &&
                        apps.map((e) => (
                          <Menu.Item key={e} onSelect={() => void run('editor', e)}>
                            <CodeXml />
                            {e}
                          </Menu.Item>
                        ))}
                      <Menu.Item onSelect={() => void run('open')}>
                        <AppWindow />
                        默认应用
                      </Menu.Item>
                      <Menu.Item onSelect={() => void run('reveal')}>
                        <FolderOpen />
                        {manager}
                      </Menu.Item>
                      <Menu.Item onSelect={() => void run('terminal')}>
                        <Terminal />
                        终端
                      </Menu.Item>
                    </Menu.SubContent>
                  </Menu.Portal>
                </Menu.Sub>
                <Menu.Separator />
              </>
            )}
            {!local && canRead && online && kind === 'directory' && source.browse && (
              <Menu.Item onSelect={() => source.browse?.(value)}>查看文件夹</Menu.Item>
            )}
            {canRead && kind !== 'directory' && (
              <>
                <Menu.Item disabled={!online} onSelect={() => void run('preview')}>
                  快速查看
                </Menu.Item>
                <Menu.Item disabled={!online} onSelect={() => void run('save')}>
                  {local ? '另存为…' : '下载到本机…'}
                </Menu.Item>
              </>
            )}
            <Menu.Item onSelect={() => void run('copy')}>{file ? '复制路径' : '复制链接'}</Menu.Item>
            {canRead && textual && (
              <Menu.Item disabled={!online} onSelect={() => void run('contents')}>
                复制文件内容
              </Menu.Item>
            )}
            {local && (
              <Menu.Item onSelect={() => void run('reveal')}>
                在{os === 'macos' ? ' ' : ''}
                {manager}
                {os === 'macos' ? ' ' : ''}中显示
              </Menu.Item>
            )}
            {canRead && !online && (
              <>
                <Menu.Separator />
                <Menu.Item onSelect={source.reconnect}>重新连接</Menu.Item>
              </>
            )}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
      {working && !inDialog && (
        <button className="file-cancel" data-hint="取消" aria-label="取消传输" onClick={cancel}>
          <LoaderCircle className="spin" size={14} />
          {progress && format(progress.bytes) + ' / ' + format(progress.total)}
        </button>
      )}
      {feedback && !inDialog && (
        <span
          role="status"
          className={['已保存', '已复制'].includes(feedback) ? 'pt-copied' : 'pt-link-error'}
        >
          {feedback}
        </span>
      )}
      {picture && <ImagePreview files={[picture]} initial={0} close={() => image(undefined)} />}
      {inDialog && (
        <Dialog.Root
          open
          onOpenChange={(v) => {
            if (!v) {
              preview(undefined)
              large(undefined)
            }
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="document-overlay" />
            <Dialog.Content className="document-preview" data-large={!!doc} aria-describedby={undefined}>
              <header>
                <Dialog.Title>{name}</Dialog.Title>
                <button
                  aria-label="下载到本机"
                  disabled={working}
                  className="icon"
                  onClick={() => void run('save')}
                >
                  <Download />
                </button>
                <Dialog.Close className="icon" aria-label="关闭预览">
                  <X />
                </Dialog.Close>
              </header>
              <small>
                {source.name} · {format(doc?.size || size || 0)}
              </small>
              {working && (
                <div className="document-progress" role="status">
                  <progress value={progress?.bytes} max={progress?.total || 1} aria-label="传输进度" />
                  <small>
                    {progress ? format(progress.bytes) + ' / ' + format(progress.total) : '正在准备…'}
                  </small>
                  <button type="button" onClick={cancel}>
                    取消传输
                  </button>
                </div>
              )}
              {doc ? <pre key={doc.offset}>{doc.text}</pre> : <p>请下载到本机查看。</p>}
              {feedback && <small role="status">{feedback}</small>}
              {doc && (
                <footer>
                  {doc.partial && (
                    <button
                      className="secondary"
                      disabled={working}
                      onClick={() => void run('preview', undefined, doc.offset, doc.stamp)}
                    >
                      下一段
                    </button>
                  )}
                  {doc.offset > 524288 && (
                    <button className="secondary" onClick={() => void run('preview')}>
                      回到开头
                    </button>
                  )}
                </footer>
              )}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  )
}
