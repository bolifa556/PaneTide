import { InlineError } from './Feedback'
import {
  directorySession,
  programInventory,
  type Page,
  type Request,
  type RuntimeLocation,
} from './directorySession'
import { environmentName, agentTitle, type AgentKind } from './agents'
import { Box, Monitor, Server, SquareTerminal } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Dialog, DropdownMenu as Menu } from 'radix-ui'
import {
  ArrowUp,
  Check,
  ChevronDown,
  HardDrive,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FileText,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  PencilLine,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import type { Model } from './useWorkspace'
import {
  displayPath,
  childPath as join,
  parentPath as parent,
  partsOf,
  driveRoot,
  inside,
} from './devicePath'
import './folders.css'

type ProgramMatch = { path: string; native?: boolean }
// A runtime change is a new directory session. Transient reads, history and
// selections never cross environment boundaries, even at identical paths.
export function RuntimePicker({
  m,
  slot,
  destination,
  initial,
  program,
  inventory,
  purpose,
  close,
  choose,
}: {
  m: Model
  slot: string
  destination: RuntimeLocation
  initial: string
  program?: AgentKind
  inventory?: ReturnType<typeof programInventory>
  purpose: 'install' | 'environment' | 'program'
  close: () => void
  choose: (path: string, location: RuntimeLocation) => Promise<void>
}) {
  const [native, select] = useState(!!destination.native)
  const label = environmentName(destination.runtime)
  const multiple = !!label && !destination.host && slot !== '@device'
  const session = useMemo(
    () => directorySession(destination.route, slot, undefined, program, { ...destination, native }),
    [slot, destination.route, destination.launcher, destination.host, program, native],
  )
  useEffect(() => () => session.close(), [session])
  async function find() {
    const list = multiple ? [false, true] : [native]
    const replies = await Promise.allSettled(
      list.map(async (onHost) => {
        if (!program) return []
        const paths = await (inventory ?? programInventory())(
          slot,
          { ...destination, native: onHost },
          program,
        )
        return paths.map((path) => ({ path, native: onHost }))
      }),
    )
    const matches = replies.flatMap((row) => (row.status === 'fulfilled' ? row.value : []))
    if (!matches.length) {
      const error = replies.find((r) => r.status === 'rejected')
      throw Error(error?.reason || '常用位置未找到程序，请手动选择文件或安装目录')
    }
    return matches
  }
  return (
    <FolderPicker
      m={m}
      device={slot === '@device' ? destination.route : undefined}
      initial={native === !!destination.native ? initial : '~'}
      purpose={purpose}
      session={session}
      close={close}
      choose={(path, onHost = native) => choose(path, { ...destination, native: onHost })}
      runtime={multiple ? { label, native, select } : undefined}
      find={program ? { label: agentTitle(program), run: find } : undefined}
    />
  )
}

export function FolderPicker({
  runtime,
  find,
  source,
  boundary,
  chooseMany,
  device,
  session,
  m,
  initial,
  purpose,
  choose,
  close,
}: {
  device?: string
  boundary?: string
  chooseMany?: (selected: { path: string; file: boolean }[]) => Promise<void>
  source?: { slot: string; select: (s: string) => void }
  runtime?: { label: string; native: boolean; select: (host: boolean) => void }
  find?: { label: string; run: () => Promise<ProgramMatch[]> }
  session: ReturnType<typeof directorySession>
  m: Model
  initial: string
  purpose: 'history' | 'reference' | 'default' | 'project' | 'program' | 'install' | 'environment'
  choose: (path: string, native?: boolean) => Promise<void>
  close: () => void
}) {
  const server = m.c.target.host || m.c.target.alias
  const [history, setHistory] = useState({ paths: [initial], index: 0 })
  const [page, setPage] = useState<Page>()
  const [hidden, setHidden] = useState(false)
  const [filter, setFilter] = useState('')
  const [editing, setEditing] = useState(false)
  const [address, setAddress] = useState(initial)
  const [selected, setSelected] = useState('')
  const [selection, selectMany] = useState<string[]>([])
  const reference = purpose === 'reference'
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const seq = useRef(0)
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const timer = useRef(0)
  const [choices, results] = useState<ProgramMatch[]>([])
  const [pending, setPending] = useState<'choose' | 'find'>()
  const isProgramFile = (name: string) =>
    page?.files?.includes(name) || (purpose === 'program' && name.endsWith('.app'))
  const program = purpose === 'program'
  const installation = purpose === 'install' || purpose === 'environment'
  const path = page?.path ?? initial
  const top = driveRoot(path)
  const home =
    boundary ??
    (program || installation
      ? top
      : device
        ? device === m.localDevice.id
          ? top
          : (page?.home ?? '~')
        : m.c.hostHome)
  const atHome = path === home
  const up = () => {
    if (!atHome) void load({ path: parent(path) })
  }
  const [opening, setOpening] = useState('')
  const destination = selected ? join(path, selected) : path
  const locked = !!pending || creating || m.busy
  async function load(
    request: Request,
    mode: 'go' | 'replace' | 'append' | number = 'go',
    refresh = false,
  ) {
    if (locked) return
    clearTimeout(timer.current)
    const serial = ++seq.current
    const append = mode === 'append'
    const query = {
      ...(reference ? { includeFiles: true } : {}),
      hidden,
      filter: mode === 'replace' || append ? filter : '',
      ...request,
    }
    setOpening(request.path !== path ? request.path : '')
    setLoading(true)
    setError('')
    if (request.create) setCreating(true)
    try {
      if (boundary && !inside(boundary, request.path)) throw Error('请选择项目内的文件夹')
      const next = await session.read(query, refresh)
      if (boundary && !inside(boundary, next.path)) throw Error('请选择项目内的文件夹')
      if (seq.current !== serial) return
      setPage((old) =>
        append && old?.path === next.path
          ? {
              ...next,
              files: [...(old.files ?? []), ...(next.files ?? [])],
              folders: [...old.folders, ...next.folders],
            }
          : next,
      )
      setHidden(query.hidden || !!next.selected?.startsWith('.'))
      setFilter(next.selected || query.filter)
      setEditing(false)
      setDraft(null)
      if (!append) {
        setSelected(next.selected || '')
        selectMany([])
        list.current?.scrollTo(0, 0)
      }
      setHistory((old) => {
        if (typeof mode === 'number') return { ...old, index: mode }
        if (old.paths[old.index] === next.path || append) return old
        const paths = [...old.paths.slice(0, old.index + (mode === 'replace' ? 0 : 1)), next.path]
        return { paths, index: paths.length - 1 }
      })
      if (request.create) {
        setSelected(request.create)
        if (!next.folders.includes(request.create)) {
          setCreating(false)
          void load({ path: join(next.path, request.create) })
        } else
          requestAnimationFrame(() =>
            list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }),
          )
      }
    } catch (e) {
      if (serial === seq.current) setError(String(e))
    } finally {
      if (serial === seq.current) {
        setOpening('')
        setLoading(false)
        setCreating(false)
      }
    }
  }
  useLayoutEffect(() => {
    // Preserve the dialog and its backdrop when changing locations. A late
    // response from the other environment must not overwrite this view.
    setHistory({ paths: [initial], index: 0 })
    setPage(undefined)
    setSelected('')
    setDraft(null)
    setEditing(false)
    setFilter('')
    setHidden(false)
    results([])
    void load({ path: initial, initial: !boundary, hidden: false, filter: '' }, 'replace')
    return () => {
      seq.current++
      clearTimeout(timer.current)
    }
  }, [session])
  function editPath() {
    setAddress(displayPath(path))
    setEditing(true)
    setDraft(null)
  }
  function newFolder() {
    if (program || !page?.writable || loading || locked) return
    setEditing(false)
    setDraft('')
    setError('')
    setSelected('')
    list.current?.scrollTo(0, 0)
  }
  function escape(e: { preventDefault: () => void }) {
    if (choices.length) {
      e.preventDefault()
      if (locked) return
      setError('')
      results([])
      return
    }
    if (locked || editing || draft !== null || filter) {
      e.preventDefault()
      if (locked) return
      if (editing) {
        setEditing(false)
        setError('')
      } else if (draft !== null) {
        setDraft(null)
        setError('')
      } else {
        setFilter('')
        void load({ path, filter: '' }, 'replace')
      }
    }
  }
  function keydown(e: KeyboardEvent) {
    if (choices.length || e.nativeEvent.isComposing || locked) return
    if (e.metaKey || e.ctrlKey) {
      const key = e.key.toLowerCase()
      if ((key === 'g' && e.shiftKey) || key === 'l') editPath()
      else if (key === 'n' && e.shiftKey) newFolder()
      else if (key === '.' || e.code === 'Period') void load({ path, hidden: !hidden }, 'replace')
      else if (key === 'f') search.current?.focus()
      else if (key === 'arrowup') up()
      else if (key === 'enter' && !editing && draft === null) void confirm()
      else if ((key === '[' || key === ']') && !editing) {
        const next = history.index + (key === '[' ? -1 : 1)
        if (history.paths[next]) void load({ path: history.paths[next] }, next)
      } else return
      e.preventDefault()
    } else if (
      !(e.target instanceof HTMLInputElement) &&
      page &&
      list.current?.contains(e.target as Node)
    ) {
      if (e.key === 'Backspace') {
        e.preventDefault()
        up()
      }
      if (e.key === 'Enter' && selected) {
        e.preventDefault()
        if (isProgramFile(selected) || selection.length > 1) void confirm()
        else void load({ path: destination })
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const idx = page.folders.indexOf(selected) + (e.key === 'ArrowDown' ? 1 : -1)
        selectMany([])
        setSelected(page.folders[Math.max(0, Math.min(idx, page.folders.length - 1))] || '')
        requestAnimationFrame(() =>
          list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }),
        )
      }
    }
  }
  async function submit(task: () => Promise<void>, action: 'choose' | 'find' = 'choose') {
    if (locked) return
    setPending(action)
    setError('')
    try {
      await task()
    } catch (e) {
      setError(String(e).replace(/^Error: /, ''))
    } finally {
      setPending(undefined)
    }
  }
  async function confirm(value = destination) {
    if (locked || loading || !page || draft !== null || editing || value === home) return
    await submit(async () => {
      if (chooseMany) {
        return await chooseMany(
          selection.length
            ? selection.map((n) => ({ path: join(path, n), file: !!page.files?.includes(n) }))
            : [{ path: value, file: !!page.files?.some((n) => join(path, n) === value) }],
        )
      }
      if (!program) return await choose(value)
      const match = await session.resolve(value)
      if (Array.isArray(match)) results(match.map((path) => ({ path, native: runtime?.native })))
      else await choose(match)
    })
  }
  const crumbs = partsOf(path).slice(partsOf(home).length)
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v && !locked) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim folder-shade" />
        <Dialog.Content
          className={'folder-picker' + (source || runtime ? ' multi-folder' : '')}
          aria-describedby={undefined}
          onEscapeKeyDown={escape}
          onKeyDown={keydown}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            list.current?.focus()
          }}
        >
          {runtime && (
            <aside aria-label="运行位置">
              <h4>位置</h4>
              {[false, true].map((native) => (
                <button
                  type="button"
                  key={String(native)}
                  aria-pressed={!choices.length && runtime.native === native}
                  disabled={locked}
                  onClick={() => {
                    results([])
                    setError('')
                    runtime.select(native)
                  }}
                >
                  {native ? <Server /> : <Box />}
                  <span>{native ? '服务器' : runtime.label}</span>
                </button>
              ))}
            </aside>
          )}
          {source && (
            <aside aria-label="工作区位置">
              <h4>个人设备</h4>
              {m.stations.list.map((d) => (
                <button
                  type="button"
                  key={d.id}
                  disabled={!d.online || locked}
                  aria-pressed={device === d.id}
                  onClick={() => source.select('@' + d.id)}
                >
                  <Monitor />
                  <span>{d.name}</span>
                  <i />
                </button>
              ))}
              <h4>服务器</h4>
              {m.servers.saved
                .filter((s) => !s.direct)
                .map((s) => (
                  <button
                    type="button"
                    key={s.id}
                    disabled={!m.servers.get(s.id) || locked}
                    aria-pressed={!device && s.id === source.slot}
                    onClick={() => source.select(s.id)}
                  >
                    <Server />
                    <span>{s.name}</span>
                    <i />
                  </button>
                ))}
            </aside>
          )}
          <section>
            <header>
              <Dialog.Title data-hint={server}>
                {program
                  ? choices.length
                    ? '选择要添加的程序'
                    : '选择程序'
                  : purpose === 'install'
                    ? '选择安装位置'
                    : purpose === 'environment'
                      ? '选择环境位置'
                      : purpose === 'reference'
                        ? '引用文件'
                        : purpose === 'project'
                          ? '选择工作区'
                          : purpose === 'history'
                            ? '选择聊天记录存储位置'
                            : '选择默认目录'}
              </Dialog.Title>
              {program && find && !choices.length && (
                <button
                  type="button"
                  className="folder-find"
                  disabled={locked || loading}
                  aria-busy={pending === 'find'}
                  onClick={() => void submit(async () => results(await find.run()), 'find')}
                >
                  {pending === 'find' ? <LoaderCircle className="spin" /> : <Search />}
                  <span>{pending === 'find' ? '正在查找' : '自动查找 ' + find.label}</span>
                </button>
              )}
              <button className="icon" aria-label="关闭目录选择器" disabled={locked} onClick={close}>
                <X />
              </button>
            </header>
            {choices.length > 0 && (
              <div className="program-results">
                {choices.map(({ path: p, native }, i) => (
                  <button
                    className="bundle-choice"
                    key={String(native) + p}
                    disabled={locked}
                    autoFocus={i === 0}
                    onClick={() => void submit(() => choose(p, native))}
                  >
                    <SquareTerminal size={19} />
                    <span>
                      <b>{p.match(/([^/]+)\.app\//)?.[1] ?? find?.label ?? partsOf(p).at(-1)}</b>
                      <small>{p}</small>
                    </span>
                    {runtime && <em>{native ? '服务器' : runtime.label}</em>}
                  </button>
                ))}
                {error && <InlineError className="form-failure" message={error} />}
              </div>
            )}
            <div className="folder-toolbar">
              {[-1, 1].map((n) => (
                <button
                  key={n}
                  className="icon"
                  disabled={locked || !history.paths[history.index + n]}
                  aria-label={n === -1 ? '后退' : '前进'}
                  onClick={() =>
                    void load({ path: history.paths[history.index + n] }, history.index + n)
                  }
                >
                  {n === -1 ? <ChevronLeft /> : <ChevronRight />}
                </button>
              ))}
              <button
                className="icon"
                disabled={locked || atHome}
                aria-label="上一级"
                onClick={() => up()}
              >
                <ArrowUp />
              </button>
              <div className="folder-search">
                <Search />
                <input
                  ref={search}
                  placeholder="搜索当前目录"
                  disabled={locked}
                  value={filter}
                  onChange={(e) => {
                    const value = e.target.value
                    setFilter(value)
                    setSelected('')
                    setLoading(true)
                    setDraft(null)
                    seq.current++
                    clearTimeout(timer.current)
                    timer.current = window.setTimeout(
                      () => void load({ path, filter: value }, 'replace'),
                      70,
                    )
                  }}
                />
                {filter && (
                  <button
                    className="icon"
                    aria-label="清空搜索"
                    onClick={() => {
                      setFilter('')
                      void load({ path, filter: '' }, 'replace')
                    }}
                  >
                    <X />
                  </button>
                )}
              </div>
              <button
                className="icon"
                disabled={locked}
                aria-pressed={hidden}
                data-hint="显示隐藏文件夹"
                aria-label="显示隐藏文件夹"
                onClick={() => void load({ path, hidden: !hidden }, 'replace')}
              >
                {hidden ? <EyeOff /> : <Eye />}
              </button>
              <button
                className="icon"
                disabled={locked || loading}
                data-hint="刷新"
                aria-label="刷新目录"
                onClick={() => void load({ path }, 'replace', true)}
              >
                <RefreshCw className={loading ? 'spin' : ''} />
              </button>
            </div>
            {editing ? (
              <form
                className="address-edit"
                onSubmit={(e) => {
                  e.preventDefault()
                  void load({ path: address.trim() })
                }}
              >
                <input
                  autoFocus
                  onFocus={(e) => e.target.select()}
                  aria-label="目录路径"
                  spellCheck={false}
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                />
                <button className="icon" aria-label="前往目录">
                  <Check />
                </button>
              </form>
            ) : (
              <div className="folder-path" data-hint={displayPath(path)} onClick={editPath}>
                <div
                  ref={(node) => {
                    if (node) node.scrollLeft = node.scrollWidth
                  }}
                >
                  {!boundary && home === top && (page?.drives?.length ?? 0) > 1 ? (
                    <Menu.Root modal={false}>
                      <Menu.Trigger
                        aria-label="切换磁盘"
                        className="drive-choice"
                        disabled={locked}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {top}
                        <ChevronDown />
                      </Menu.Trigger>
                      <Menu.Portal>
                        <Menu.Content
                          className="menu drive-options"
                          align="start"
                          sideOffset={5}
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                        >
                          {page!.drives!.map((drive) => (
                            <Menu.Item key={drive} onSelect={() => void load({ path: drive })}>
                              <HardDrive />
                              {drive}
                              {drive.slice(0, 2).toLowerCase() === top.slice(0, 2).toLowerCase() && (
                                <Check className="end" />
                              )}
                            </Menu.Item>
                          ))}
                        </Menu.Content>
                      </Menu.Portal>
                    </Menu.Root>
                  ) : (
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        void load({ path: home })
                      }}
                    >
                      {home === top ? top : '~'}
                    </button>
                  )}
                  {crumbs.map((name, i) => (
                    <span key={i}>
                      <ChevronRight />
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void load({
                            path: join(home, ...crumbs.slice(0, i + 1)),
                          })
                        }}
                      >
                        {name}
                      </button>
                    </span>
                  ))}
                </div>
                <button aria-label="输入路径" className="icon" disabled={locked}>
                  <PencilLine />
                </button>
              </div>
            )}
            <div
              className="folder-list"
              role="listbox"
              aria-multiselectable={reference || undefined}
              aria-label="文件夹"
              ref={list}
              tabIndex={0}
              aria-busy={loading}
            >
              {draft !== null && (
                <form
                  className="folder-draft"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (!draft.trim() || creating) return
                    void load(
                      {
                        path,
                        filter: '',
                        hidden: hidden || draft.startsWith('.'),
                        create: draft.trim(),
                      },
                      'replace',
                    )
                  }}
                >
                  <Folder />
                  <input
                    autoFocus
                    aria-label="新文件夹名称"
                    placeholder="新文件夹名称"
                    disabled={creating}
                    required
                    value={draft}
                    onChange={(e) => {
                      setDraft(e.target.value)
                      setError('')
                    }}
                  />
                  <button className="icon" aria-label="确认新建" disabled={!draft.trim() || creating}>
                    {creating ? <LoaderCircle className="spin" /> : <Check />}
                  </button>
                  <button
                    className="icon"
                    type="button"
                    aria-label="取消新建"
                    disabled={creating}
                    onClick={() => {
                      setDraft(null)
                      setError('')
                    }}
                  >
                    <X />
                  </button>
                </form>
              )}
              {page?.folders.map((name) => (
                <button
                  role="option"
                  className="folder-entry"
                  key={name}
                  aria-selected={
                    opening
                      ? opening === join(path, name)
                      : selection.length
                        ? selection.includes(name)
                        : selected === name
                  }
                  disabled={locked || loading}
                  tabIndex={-1}
                  data-hint={name}
                  onClick={(e) => {
                    if (reference && page) {
                      const from = page.folders.indexOf(selected),
                        to = page.folders.indexOf(name)
                      const toggle =
                        e.metaKey || e.ctrlKey || (e.target as Element).closest('.ref-toggle')
                      const next =
                        e.shiftKey && from >= 0
                          ? page.folders.slice(Math.min(from, to), Math.max(from, to) + 1)
                          : toggle
                            ? selection.includes(name)
                              ? selection.filter((n) => n !== name)
                              : [...selection, name]
                            : [name]
                      selectMany(next)
                      setSelected(next.includes(name) ? name : next.at(-1) || '')
                    } else setSelected(name)
                    setDraft(null)
                    setError('')
                  }}
                  onDoubleClick={() =>
                    isProgramFile(name)
                      ? void confirm(join(path, name))
                      : void load({ path: join(path, name) })
                  }
                >
                  {isProgramFile(name) ? reference ? <FileText /> : <SquareTerminal /> : <Folder />}
                  <span>{name}</span>
                  {reference && (
                    <i className="ref-toggle" data-hint="多选">
                      {selection.includes(name) && <Check />}
                    </i>
                  )}
                  {!isProgramFile(name) && (
                    <ChevronRight
                      aria-label="进入目录"
                      onClick={(e) => {
                        e.stopPropagation()
                        void load({ path: join(path, name) })
                      }}
                    />
                  )}
                </button>
              ))}
              {!loading && !error && !page?.count && draft === null && (
                <div className="folder-empty">
                  <FolderOpen />
                  {filter
                    ? '没有匹配项'
                    : program
                      ? '这里没有程序或文件夹'
                      : reference
                        ? '这里还没有文件'
                        : '这里还没有文件夹'}
                </div>
              )}
              {page && page.count > page.folders.length && (
                <button
                  className="load-more"
                  disabled={loading}
                  onClick={() => void load({ path, offset: page.folders.length }, 'append')}
                >
                  显示更多（{page.folders.length} / {page.count}）
                </button>
              )}
            </div>
            {error ? (
              <InlineError className="folder-info danger" message={error} />
            ) : (
              <div className="folder-info" data-hint={opening || destination}>
                {program && !selected
                  ? device
                    ? '选择应用、程序文件或安装目录'
                    : '选择程序文件或安装目录'
                  : selection.length > 1
                    ? '已选择 ' + selection.length + ' 项'
                    : opening || destination}
              </div>
            )}
          </section>
          <footer>
            {choices.length ? (
              <>
                <span className="spacer" />
                <button
                  className="secondary"
                  disabled={locked}
                  onClick={() => {
                    results([])
                    setError('')
                  }}
                >
                  返回目录
                </button>
              </>
            ) : (
              <>
                {!program && (
                  <button
                    className="secondary"
                    disabled={!page?.writable || locked || loading}
                    onClick={newFolder}
                  >
                    <FolderPlus /> 新建文件夹
                  </button>
                )}
                <span className="spacer" />
                <button className="secondary" disabled={locked} onClick={close}>
                  取消
                </button>
                <button
                  className="primary"
                  onClick={() => void confirm()}
                  disabled={
                    !page || locked || loading || draft !== null || editing || destination === home
                  }
                >
                  {pending === 'choose' && <LoaderCircle size={14} className="spin" />}选择
                </button>
              </>
            )}
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
