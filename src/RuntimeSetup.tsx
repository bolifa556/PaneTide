import { useState } from 'react'
import { ChevronRight, FolderOpen, LoaderCircle } from 'lucide-react'
import { environmentName } from './agents'
import { RuntimePicker } from './FolderPicker'
import { type RuntimeLocation } from './directorySession'
import { Explain } from './RuntimeChecks'
import { cleanFailure, Failure, locationProblem } from './InstallFeedback'
import { onServer } from './routes'
import type { Model } from './useWorkspace'
import type { Agent } from './types'
import './agentCatalog.css'

export type Report = {
  route: string
  home: string
  directory: string
  missing: string[]
  components?: { name: string; version: string; source: string; path: string }[]
  command?: string | null
}

type Target = { m: Model; slot: string; destination: RuntimeLocation }
export function LocationField({
  m,
  slot,
  destination,
  home,
  path,
  program,
  invalid,
  disabled,
  choose,
}: Target & {
  home: string
  path: string
  program?: boolean
  invalid?: boolean
  disabled?: boolean
  choose: (parent: string, location: RuntimeLocation) => Promise<void> | void
}) {
  const [picker, pick] = useState(false)
  const label = program ? '安装位置' : '环境位置'
  return (
    <div className="catalog-location">
      <span>
        {label}
        <Explain label={label}>
          <b>{label}</b>
          <span>
            {program
              ? '程序放在所选目录内的独立版本文件夹，保留其他文件。'
              : '依赖放在所选目录内，由 PaneTide 使用，不更改系统环境。'}
          </span>
        </Explain>
      </span>
      <button
        type="button"
        aria-label={'选择' + label}
        className="catalog-folder"
        aria-invalid={invalid || undefined}
        title={path}
        disabled={disabled}
        onClick={() => pick(true)}
      >
        <FolderOpen size={15} />
        <b dir="auto">{path}</b>
        <ChevronRight size={14} />
      </button>
      {picker && (
        <RuntimePicker
          m={m}
          slot={slot}
          destination={destination}
          purpose={program ? 'install' : 'environment'}
          initial={home}
          choose={async (parent, next) => {
            await choose(parent, next)
            pick(false)
          }}
          close={() => pick(false)}
        />
      )}
    </div>
  )
}

export function RuntimeSetup({
  m,
  slot,
  destination,
  report,
  kind,
  program,
  initialError,
  onDirectory,
  back,
  done,
  temporary,
  switchLocation,
  initialFolder,
  host,
}: Target & {
  report: Report
  initialFolder?: string
  initialError?: string
  program?: string
  onDirectory?: (path: string) => void
  kind?: Agent
  back: () => void
  done: () => void | Promise<void>
  temporary?: () => void
  switchLocation?: (target: RuntimeLocation, path?: string) => Promise<void>
  host?: string
}) {
  const [path, change] = useState(initialFolder ?? report.directory)
  const [busy, set] = useState(false)
  const [error, fail] = useState(initialError || '')
  const privateTools = report.missing.filter((v) => v !== 'tmux')
  const manual = report.missing.includes('tmux') && !report.command
  const [admin, manualInstall] = useState(false)
  async function run() {
    if (busy) return
    fail('')
    set(true)
    try {
      const confirm =
        manual || admin
          ? undefined
          : { missing: report.missing, directory: path, command: report.command }
      const next = await onServer(slot)<Report>('program_environment', {
        destination,
        kind,
        program,
        confirm,
      })
      if (next.missing.length) throw Error('仍缺少 ' + next.missing.join('、') + '，请返回后重新检测。')
      if (privateTools.length && confirm) onDirectory?.(path)
      await done()
    } catch (e) {
      const text = cleanFailure(e)
      if (report.command && /sudo:.*(password|terminal|tty|密码)|not in the sudoers/i.test(text)) {
        manualInstall(true)
        fail('需要管理员授权。请在服务器终端运行上方命令。')
      } else fail(text)
    } finally {
      set(false)
    }
  }
  return (
    <div className="agent-install">
      {host && (
        <div className="server-line">
          <i />
          <span>已连接 · {host}</span>
          <button type="button" disabled={busy} onClick={back}>
            切换服务器
          </button>
        </div>
      )}
      <div className="catalog-header">
        <strong>配置运行环境</strong>
        {switchLocation && environmentName(destination.runtime) && (
          <button
            type="button"
            className="remote-action"
            disabled={busy}
            title={'切换到' + environmentName(destination.runtime, !destination.native)}
            onClick={async () => {
              set(true)
              try {
                await switchLocation({ ...destination, native: !destination.native })
              } catch (e) {
                fail(cleanFailure(e))
              } finally {
                set(false)
              }
            }}
          >
            {environmentName(destination.runtime, destination.native)} · 切换
          </button>
        )}
        {!host && (
          <button type="button" className="remote-action" disabled={busy} onClick={back}>
            更换 Agent
          </button>
        )}
      </div>
      {!!privateTools.length && (
        <>
          <p className="quiet">缺少 {privateTools.join('、')}，安装后继续。</p>
          <LocationField
            m={m}
            slot={slot}
            destination={destination}
            home={report.home}
            path={path}
            invalid={locationProblem(error)}
            disabled={busy}
            choose={(p, next) => {
              if (switchLocation && !!next.native !== !!destination.native)
                return switchLocation(next, p)
              change(p)
              fail('')
            }}
          />
        </>
      )}
      {report.missing.includes('tmux') && (
        <div className="env-plan">
          <p>
            {manual
              ? '请在服务器安装 tmux，再重新检测。'
              : '服务器需要 tmux 保持终端运行，将使用系统包管理器安装。'}
          </p>
          {report.command && (
            <div className="env-code">
              <code>{admin ? report.command.replace(/^sudo -n /, 'sudo ') : report.command}</code>
            </div>
          )}
        </div>
      )}
      {error && (
        <Failure
          error={error}
          device={host || (slot === '@device' ? '本机' : undefined)}
          stage="configure"
          component={report.missing.join('、')}
          location={privateTools.length ? path : undefined}
        />
      )}
      <div className="catalog-footer">
        {busy ? (
          <span role="status" className="catalog-status">
            <LoaderCircle className="spin" size={14} />
            正在准备环境
          </span>
        ) : (
          <>
            {temporary && (
              <button type="button" className="secondary" onClick={temporary}>
                使用临时模式
              </button>
            )}
            <button type="button" className="primary" onClick={() => void run()}>
              {manual || admin ? '重新检测' : '安装并继续'}
            </button>
          </>
        )}
      </div>
    </div>
  )
}
