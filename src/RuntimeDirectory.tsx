import { displayPath } from './devicePath'
import { InlineError } from './Feedback'
import { useEffect, useState } from 'react'
import { preferences } from './desktopStore'
import { RuntimePicker } from './FolderPicker'
import { type RuntimeLocation } from './directorySession'
import { Check, ChevronRight, LoaderCircle } from 'lucide-react'
import { Explain, Result, RuntimePanel } from './RuntimeChecks'
import { SettingLine } from './SettingLine'
import { onServer } from './routes'
import type { Report } from './RuntimeSetup'
import type { Machine } from './useStations'
import { cleanFailure } from './InstallFeedback'
import { registry } from './agents'
import type { Model } from './useWorkspace'

export function installScope(m: Model, slot: string, target: RuntimeLocation) {
  const identity =
    slot === '@device'
      ? target.route
      : [
          slot,
          m.servers.saved.find((s) => s.id === slot)?.user || m.c.workspace,
          target.native ? 'host' : target.launcher || m.c.runtimeLauncher || '',
        ]
  return 'panetide.install.' + JSON.stringify([m.profile.account, identity])
}
export function selectedDirectory(m: Model, slot: string, target: RuntimeLocation) {
  return preferences.getItem(installScope(m, slot, target) + '.runtime') || undefined
}
export function RuntimeDirectory({
  m,
  slot,
  target,
  home,
  fallback,
  onChange,
}: {
  m: Model
  slot: string
  target: RuntimeLocation
  home: string
  fallback: string
  onChange?: (directory: string) => void
}) {
  const [open, choose] = useState(false)
  const value = selectedDirectory(m, slot, target) || fallback
  return (
    <div className="runtime-position">
      <span className="check-name">
        安装位置{' '}
        <Explain label="运行环境位置">
          <b>运行组件</b>
          <span>更改位置不会迁移已安装的程序。</span>
        </Explain>
      </span>
      <button
        className="directory-row"
        data-hint={displayPath(value)}
        aria-label="选择运行环境安装位置"
        onClick={() => choose(true)}
      >
        <span>{displayPath(value)}</span>
        <ChevronRight />
      </button>
      {open && (
        <RuntimePicker
          m={m}
          slot={slot}
          destination={target}
          purpose="environment"
          initial={value || home}
          close={() => choose(false)}
          choose={async (path, where) => {
            if (!!target.native !== !!where.native) throw Error('请切换到当前运行位置再选择目录')
            preferences.setItem(installScope(m, slot, target) + '.runtime', path)
            onChange?.(path)
            choose(false)
          }}
        />
      )}
    </div>
  )
}

export function Components({ components }: { components: Report['components'] }) {
  return components?.map((v) => (
    <SettingLine
      key={v.path}
      name={
        <span className="check-name">
          {v.name}{' '}
          <Explain label={v.name}>
            <b>{v.source}</b>
            <span>{displayPath(v.path)}</span>
          </Explain>
        </span>
      }
    >
      <span className="runtime-version">{v.version}</span>
      <Check size={15} className="good" />
    </SettingLine>
  ))
}

// Expansion is user initiated. Keep only the current installation inventory
// and reuse it when switching between settings pages.
let personal: { key: string; promise: Promise<Report[]> } | undefined
export function LocalRuntime({ m, device }: { m: Model; device: Machine }) {
  const [expanded, expand] = useState(false)
  const [revision, refresh] = useState(0)
  const [result, set] = useState<{ key: string; reports?: Report[]; error?: string }>()
  const key = JSON.stringify([
    device.id,
    device.agents.map((a) => [a.key, a.version, a.problem, a.path]),
  ])
  const current = result?.key === key ? result : undefined
  const { reports, error } = current ?? {}
  const missing = [...new Set(reports?.flatMap((r) => r.missing))]
  const known = device.agents.length > 0
  const ok = !error && !missing.length && device.agents.every((a) => !a.problem)
  const target = { route: device.id }
  const fallback =
    m.stations.snapshot?.runtimeDirectory || reports?.[0]?.directory || 'PaneTide 数据目录'
  useEffect(() => {
    if (!expanded || !known) return
    let live = true
    if (personal?.key !== key) {
      personal = {
        key,
        promise: (async () => {
          const programs = device.agents.filter(
            (a) => !a.problem && a.kind !== 'custom' && 'runtime' in registry[a.kind],
          )
          const tests: Report[] = []
          // Serial calls share the install guard. Check each program's own runtime first.
          for (const program of programs.length ? programs : [undefined]) {
            tests.push(
              await onServer('@device')<Report>('program_environment', {
                destination: target,
                kind: program?.kind,
                program: program?.path,
              }),
            )
          }
          return tests
        })(),
      }
    }
    const request = personal
    void request.promise.then(
      (reports) => {
        if (live) set({ key, reports })
      },
      (e) => {
        if (request === personal) personal = undefined
        if (live) set({ key, error: cleanFailure(e) })
      },
    )
    return () => {
      live = false
    }
  }, [key, expanded, revision])
  const recheck = async () => {
    set(undefined)
    personal = undefined
    try {
      await m.stations.change({ type: 'scan' })
      refresh((n) => n + 1)
    } catch (e) {
      set({ key, error: cleanFailure(e) })
    }
  }
  const components = [
    ...new Map(reports?.flatMap((r) => (r.components || []).map((c) => [c.path, c] as const))).values(),
  ]
  return (
    <section className="env-setup">
      <RuntimePanel
        expanded={expanded}
        toggle={() => expand((v) => !v)}
        pending={!current}
        refresh={known ? () => void recheck() : undefined}
        help={
          <>
            <b>本机 Agent</b>
            <span>检查已添加的程序及其依赖。</span>
          </>
        }
        details={
          known && (
            <>
              <Components components={components} />
              {device.agents
                .filter((a) => a.problem)
                .map((a) => (
                  <SettingLine name={a.name} key={a.key} tip={a.problem}>
                    <span className="danger">需检查</span>
                  </SettingLine>
                ))}
              {missing.map((name) => (
                <SettingLine name={name} key={name}>
                  <span className="danger">缺少组件</span>
                </SettingLine>
              ))}
              {error && <InlineError className="env-error" message={error} />}
              {ok && current && !components.length && (
                <p className="runtime-note">当前程序无需额外组件</p>
              )}
            </>
          )
        }
      >
        {!known ? (
          '添加 Agent 时检查'
        ) : expanded && !current ? (
          <LoaderCircle className="spin" aria-label="检测中" />
        ) : (
          <Result ok={ok} failed={missing.length ? missing.join('、') + ' 需检查' : '需检查'} />
        )}
      </RuntimePanel>
      <RuntimeDirectory
        m={m}
        slot="@device"
        target={target}
        home={reports?.[0]?.home || '~'}
        fallback={fallback}
      />
    </section>
  )
}
