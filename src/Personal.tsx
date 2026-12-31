import { UpdateLine, useUpdateLock } from './AppUpdate'
import { flushDrafts } from './drafts'
import { invoke } from '@tauri-apps/api/core'
import { ChevronRight, Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'
import { Check, LoaderCircle, Pencil } from 'lucide-react'
import { type Model } from './useWorkspace'
import { SettingLine } from './SettingLine'
import { Explain } from './RuntimeChecks'

// Do not merge instructions across unrelated SSH accounts on upgrade.
export function PersonalSettings({ m, openKeys }: { m: Model; openKeys: () => void }) {
  const info = m.stations.snapshot
  const [draft, setDraft] = useState<{ text: string; expected: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const legacy = new Map(
    m.servers.list
      .filter((x) => !x.c.direct && x.c.profile.instructions.trim())
      .map((x) => [x.c.profile.instructions, m.servers.name(x.id)]),
  )
  if (!info) return <p className="quiet">{m.stations.error || '正在读取设置…'}</p>
  const previous = info.instructions === null && legacy.size > 0
  const initial = info.instructions ?? (legacy.size === 1 ? [...legacy.keys()][0] : '')
  function edit(text: string) {
    setDraft({ text, expected: info!.modified })
    setError('')
  }
  function cancel() {
    if (!busy) {
      setDraft(null)
      setError('')
    }
  }
  async function submit() {
    if (!draft || busy) return
    setBusy(true)
    try {
      await m.stations.change({ type: 'instructions', ...draft })
      cancelSaved()
    } catch (e) {
      setError(String(e))
      void m.stations.refresh()
    } finally {
      setBusy(false)
    }
  }
  function cancelSaved() {
    setDraft(null)
    setError('')
    m.setToast('已保存个人提示词')
  }
  return (
    <section className="personal">
      <div className="server-heading">
        <h3 className="check-name">
          个人提示词
          <Explain label="个人提示词">
            <b>新对话开始时提供一次</b>
            <span>用于支持此功能的 Agent。已有对话保留原来的上下文，临时 SSH 终端不注入提示词。</span>
          </Explain>
        </h3>
        {!draft && (
          <button className="remote-action" aria-label="编辑个人提示词" onClick={() => edit(initial)}>
            <Pencil />
            编辑
          </button>
        )}
      </div>
      {!draft ? (
        <button className="personal-preview" aria-label="个人提示词内容" onClick={() => edit(initial)}>
          {info.instructions || (
            <span>
              {previous
                ? '当前沿用服务器原有提示词。点击设置一份通用提示词。'
                : '例如，默认用中文回复，修改后运行测试。'}
            </span>
          )}
        </button>
      ) : (
        <form
          className="instructions"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Escape') {
              e.stopPropagation()
              cancel()
            }
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              void submit()
            }
          }}
        >
          <textarea
            aria-label="个人提示词"
            autoFocus
            value={draft.text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            disabled={busy}
            rows={6}
            maxLength={1900}
            placeholder="希望 Agent 如何配合你工作？"
          />
          {previous && legacy.size > 1 && (
            <div className="previous-prompts">
              从已有提示词载入
              {[...legacy].map(([text, name]) => (
                <button
                  key={text}
                  type="button"
                  disabled={busy}
                  className="secondary"
                  onClick={() => edit(text)}
                >
                  {name}
                </button>
              ))}
            </div>
          )}
          {error && (
            <div role="alert" className="danger">
              {error}
            </div>
          )}
          {info.modified !== draft.expected && (
            <div className="previous-prompts">
              其他设备已更新提示词
              <button type="button" onClick={() => edit(initial)}>
                查看最新内容
              </button>
              <button type="button" onClick={() => edit(draft.text)}>
                保留草稿
              </button>
            </div>
          )}
          <div className="actions">
            <small>{draft.text.length} / 1900</small>
            <button className="secondary" type="button" onClick={cancel} disabled={busy}>
              取消
            </button>
            {(draft.text.trim() !== (info.instructions ?? '') || previous) && (
              <button className="primary" disabled={busy || draft.expected !== info.modified}>
                {busy ? <LoaderCircle className="spin" /> : <Check />}保存
              </button>
            )}
          </div>
        </form>
      )}
      <p className="quiet">
        {info.instructions === null && previous
          ? '设置通用提示词后，原有内容仍保留在各自的服务器上。'
          : '用于新建的对话。修改后，已有对话不受影响。'}
      </p>
      <h3>通用</h3>
      <div className="remote-card">
        <button className="directory-row" onClick={openKeys}>
          键盘快捷键
          <span />
          <ChevronRight />
        </button>
      </div>
      <LocalAccount m={m} />
      <Uninstall device={info.local.id} trash={m.keys.mac ? '废纸篓' : '回收站'} />
    </section>
  )
}

function PasswordField({ old }: { old: boolean }) {
  const [visible, toggle] = useState(false)
  const label = old ? '当前密码' : '新密码'
  const action = (visible ? '隐藏' : '显示') + label
  return (
    <div className="field">
      <input
        name={old ? 'old' : 'password'}
        type={visible ? 'text' : 'password'}
        autoFocus={old}
        autoComplete={old ? 'current-password' : 'new-password'}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-label={label}
        placeholder={label}
      />
      <button
        type="button"
        className="icon"
        aria-label={action}
        title={action}
        aria-pressed={visible}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => toggle(!visible)}
      >
        {visible ? <EyeOff /> : <Eye />}
      </button>
    </div>
  )
}
function LocalAccount({ m }: { m: Model }) {
  const [mode, select] = useState<'password' | 'logout' | null>(null)
  const [busy, set] = useState(false),
    [error, fail] = useState('')
  const cancel = () => {
    select(null)
    fail('')
  }
  async function run(form: HTMLFormElement) {
    if (!mode || busy) return
    const f = new FormData(form)
    set(true)
    fail('')
    try {
      if (mode === 'logout') await flushDrafts()
      await invoke('local_account', {
        action: mode,
        username: m.stations.snapshot?.username ?? '',
        old: f.get('old'),
        password: f.get('password') ?? '',
      })
      if (mode === 'password') {
        cancel()
        m.setToast('已修改本机密码')
      }
    } catch (e) {
      fail(String(e))
    } finally {
      set(false)
    }
  }
  return (
    <>
      <h3>账户</h3>
      <div className="remote-card local-account">
        {!mode ? (
          <>
            <button className="directory-row" onClick={() => select('password')}>
              修改本机密码
              <span />
              <ChevronRight />
            </button>
            <button className="directory-row" onClick={() => select('logout')}>
              退出登录
              <span />
              <ChevronRight />
            </button>
          </>
        ) : (
          <form
            onKeyDown={(e) => {
              if (e.key === 'Escape') cancel()
            }}
            onSubmit={(e) => {
              e.preventDefault()
              void run(e.currentTarget)
            }}
          >
            {mode === 'password' ? (
              <>
                <PasswordField old />
                <PasswordField old={false} />
              </>
            ) : (
              <p>退出将断开本机连接并返回登录页。</p>
            )}
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <div className="connection-actions">
              <button type="button" disabled={busy} className="secondary" onClick={cancel}>
                取消
              </button>
              <button className="primary" disabled={busy}>
                {mode === 'logout' ? '退出登录' : '保存'}
              </button>
            </div>
          </form>
        )}
      </div>
    </>
  )
}
export function KeyList({ m }: { m: Model }) {
  const { label } = m.keys
  return (
    <div className="remote-card key-list">
      {[
        ['新建对话', label('N')],
        ['搜索聊天、项目和设备', label('K')],
        ['在对话中查找', m.keys.mac ? '⌘F' : 'Ctrl+F'],
        ['折叠侧栏', label('B')],
        ['放大或还原', label('Enter')],
        ['移出当前面板', label('W')],
        ['按位置聚焦', label('1 … 9')],
        ['外观设置', label(',')],
        ['返回或取消', 'Esc'],
      ].map(([a, b]) => (
        <div className="setting-line" key={a}>
          {a}
          <kbd>{b}</kbd>
        </div>
      ))}
    </div>
  )
}
function Uninstall({ device, trash }: { device: string; trash: string }) {
  const updating = useUpdateLock()
  const [confirm, ask] = useState(false)
  const [purge, clear] = useState(false)
  const [retained, retain] = useState('')
  const [busy, work] = useState(false)
  const [error, report] = useState('')
  async function preview() {
    if (busy) return
    work(true)
    try {
      await invoke('check_local_cleanup', { device })
      retain('')
    } catch (e) {
      retain(String(e).replace(/^Error: /, ''))
    } finally {
      work(false)
      ask(true)
    }
  }
  function cancel() {
    if (busy) return
    ask(false)
    clear(false)
    report('')
  }
  async function uninstall() {
    if (busy) return
    work(true)
    report('')
    try {
      await flushDrafts()
      await invoke('uninstall_desktop', { device, purge: purge && !retained })
    } catch (e) {
      report(String(e).replace(/^Error: /, ''))
    } finally {
      work(false)
    }
  }
  return (
    <>
      <h3>应用</h3>
      <div
        className="remote-card app-uninstall"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && confirm) {
            e.preventDefault()
            e.stopPropagation()
            cancel()
          }
        }}
      >
        <UpdateLine disabled={confirm || busy} />
        {confirm ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void uninstall()
            }}
          >
            <b>卸载 PaneTide？</b>
            <p>应用将退出并移到{trash}。服务器、项目文件和 Agent 原生记录会保留。</p>
            {retained ? (
              <p className="quiet">{retained}</p>
            ) : (
              <label className="purge-choice">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={purge}
                  onChange={(e) => clear(e.target.checked)}
                />
                同时移除本机设置、草稿、插件和登录信息
              </label>
            )}
            {error && (
              <div className="form-failure" role="alert">
                {error}
              </div>
            )}
            <div className="connection-actions">
              <button autoFocus type="button" disabled={busy} className="secondary" onClick={cancel}>
                取消
              </button>
              <button type="submit" disabled={busy} className="primary destructive">
                {busy && <LoaderCircle className="spin" />}确认卸载
              </button>
            </div>
          </form>
        ) : (
          <SettingLine
            name={
              <span className="check-name">
                卸载 PaneTide
                <Explain label="卸载 PaneTide">
                  <b>仅此设备</b>
                  <span>移到{trash}并退出，默认保留本机数据。</span>
                </Explain>
              </span>
            }
          >
            <button
              className="remote-action danger"
              disabled={busy || updating}
              onClick={() => void preview()}
            >
              卸载
            </button>
          </SettingLine>
        )}
      </div>
    </>
  )
}
