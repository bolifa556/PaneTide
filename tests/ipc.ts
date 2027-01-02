import { dockRight } from './dockRight'
import type { Page } from '@playwright/test'
// The selected navigation item toggles the top-level settings page.
export async function leaveSettings(page: Page) {
  await page.locator('.settings:not(.server-entry)').waitFor()
  await page.locator('.nav-actions.tools button[aria-pressed=true]').click()
}
// Isolated local frontend fixture. Rust's opt-in integration tests exercise real OpenSSH and Codex.
export async function mockIpc(page: Page) {
  await page.addInitScript(() => {
    const hosts = [
      { alias: 'devbox', user: 'dev', host: 'dev.example.com', identity: '~/.ssh/key', port: 22 },
      { alias: 'work', host: 'work.example.com', port: 2200, user: 'studio', identity: '' },
    ]
    const device = {
      id: 'local',
      route: 'qa-route',
      name: 'MacBook Pro',
      workspace: 'dev',
      platform: 'macos',
      lastSeen: Date.now(),
    }
    const projects = ['PaneTide设计', '客户端体验优化', '文档站点', '桌面工作区', '开发文档'].map(
      (name, i) => ({ id: 'p' + i, name, path: '~/projects/' + name }),
    )
    const chats = [
      '调研并设计远程 Codex 入口',
      '训练日志检查',
      '梳理文档站点架构',
      '自动部署流程',
      '项目文档',
      '整理回归测试',
      '浏览器控制',
      '登录兼容性',
      '打包检查',
      '远程工作区',
      '界面排版',
      '代码审查',
    ].map((name, i) => ({
      id: 'chat' + i,
      thread: i === 0 ? '00000000-0000-4000-a000-000000000001' : undefined,
      name,
      projectId: projects[i % 5].id as string | null,
      cwd: projects[i % 5].path,
      agent: 'codex',
      created: Date.now() - i * 2000,
      updated: Date.now() - i * 2000,
      archived: false,
    }))
    const personalWorkspace = '/home/dev/PaneTide/dev/workspace'
    const folders: Record<string, string[]> = {
      '/home/dev': [
        'Documents',
        'Downloads',
        'PaneTide',
        'Project',
        'Scripts',
        'Websites',
        'Workspace',
        '.ssh',
      ],
      [personalWorkspace]: ['Archive', 'Design', 'Desktop', 'Experiments', 'Notes', 'Web'],
      '/home/dev/Project': ['Artboard', 'Docs', 'PaneTide', 'Website'],
      '/': ['etc', 'home', 'usr', 'var'],
    }
    const primary = {
      defaultWorkspace: personalWorkspace,
      account: 'dev',
      version: 1,
      devices: [{ ...device }, { ...device, name: 'Mac mini', id: 'remote' }],
      projects,
      chats,
      instructions: '',
    }
    const profiles = new Map<string, typeof primary>()
    const targets = new Map<string, any>()
    let id = 0
    const counter = {
      attach: 0,
      detach: 0,
      resize: 0,
      writes: [] as string[],
      takeover: [] as boolean[],
    }
    const callbacks = new Map<number, Function>()
    const channels = new Map<string, number[]>()
    const mainCaps = {
      link: true,
      online: false,
      installed: {} as Record<string, any>,
      version: '0.8.0',
      outdated: [] as string[],
      folder: null as null | string,
      folderUnavailable: false,
      syncPending: false,
    }
    const events = new Map<string, Set<number>>()
    const caps = mainCaps
    const scopedCaps = new Map<string, typeof caps>()
    Object.assign(caps, JSON.parse(sessionStorage.getItem('mockPlugins') || '{}'), { online: false })
    const w = window as any
    w.populateChats = (size: number) => {
      for (let i = chats.length; i < size; i++)
        chats.push({ ...chats[1], id: 'chat' + i, name: '历史对话' + i, updated: Date.now() - i * 2000 })
    }
    w.attempts = 0
    w.localOperations = []
    w.emitPane = (event: string, payload: any) => {
      if (event === 'panetide-receipt') {
        const { id, tool } = payload
        w.localOperations.unshift({ ...payload, n: w.localOperations.length + 1 })
        payload = { id, tool, route: payload.route ?? device.route, saved: true }
      }
      events.get(event)?.forEach((handler) => callbacks.get(handler)?.({ event, payload, id: handler }))
    }
    w.decisions = []
    w.stopped = []

    w.disconnectPlugin = () => {
      caps.online = false
    }
    w.stats = counter
    w.attachments = []
    const menuModels = () => {
      const models = [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3-Astra',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          defaultEffort: 'medium',
          speeds: w.speeds ?? [{ id: 'priority', name: 'Fast' }],
          description: 'Our most capable and intuitive model.',
        },
        {
          id: 'test-next',
          images: false,
          name: w.modelName ?? 'Test Next',
          efforts: ['low', 'high'],
          defaultEffort: 'low',
          speeds: [],
          description: 'Different model from the active server.',
        },
      ]
      for (let i = 0; i < (w.extraModels || 0); i++)
        models.push({ ...models[1], id: 'extra-' + i, name: 'Test model ' + i })
      return w.testModels || models
    }
    const previewMenu = (params: any, models: unknown[]) => {
      if (!params.inspect) return models
      ;(w.menuReads ??= []).push(params.project || 'default')
      if (w.menuError) throw 'menu unavailable'
      const skills = w.menuSkills?.[params.project || 'default'] || []
      return {
        models,
        settings: {
          profiles: ['read', 'workspace', 'auto', 'full'],
          modes: [
            { value: 'default', label: 'Default' },
            { value: 'plan', label: 'Plan' },
          ],
        },
        caps: { images: true, files: true, goal: w.noGoals !== true, skills: true },
        skills,
        commands: skills.map((s: any) => s.name),
      }
    }
    w.modelCalls = 0
    w.catalogRevision = 'r1'
    const cached = () => {
      const snapshot = JSON.parse(sessionStorage.getItem('sharedModels') ?? 'null')
      return snapshot?.revision === w.catalogRevision
        ? snapshot
        : { scope: 'provider', revision: w.catalogRevision }
    }
    const streams = new Map<string, (s: string) => void>()
    const repaints = new Map<string, (columns: number, rows: number) => void>()
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
    w.__TAURI_INTERNALS__ = {
      transformCallback: (fn: Function) => {
        callbacks.set(++id, fn)
        return id
      },
      unregisterCallback: (i: number) => callbacks.delete(i),
      invoke: async (cmd: string, args: any = {}, opts?: any) => {
        if (
          ['station_open', 'attach', 'model_catalog', 'upload_attachment'].includes(cmd) ||
          (cmd === 'update_profile' && ['newChat', 'split'].includes(args.change.type)) ||
          (cmd === 'station_index' && args.input.op === 'save')
        )
          (w.launchCalls ??= []).push(cmd)
        const header = opts?.headers?.['x-panetide-server']
        const slot = header === '00000000-0000-0000-0000-000000000000' ? '' : header || ''
        if (slot && !scopedCaps.has(slot))
          scopedCaps.set(slot, {
            ...mainCaps,
            installed: {},
            online: false,
            link: true,
          })
        const caps = scopedCaps.get(slot) ?? mainCaps
        const key = 'mockConnection' + slot
        if (slot && !profiles.has(slot)) profiles.set(slot, structuredClone(primary))
        const profile = profiles.get(slot) ?? primary
        if (slot)
          (w.routed ??= []).push({
            cmd,
            slot,
            chat: args.request?.chatId ?? args.chatId,
            change: args.change,
          })
        switch (cmd) {
          case 'update_health':
            return false
          case 'update_check':
            w.checksPane = (w.checksPane || 0) + 1
            if (w.updateError) throw w.updateError
            return w.appRelease
          case 'update_download':
            w.appDownloads = (w.appDownloads || 0) + 1
            return await new Promise((ok, no) => {
              w.finishUpdate = ok
              w.cancelUpdate = no
            })
          case 'update_cancel':
            w.cancelUpdate?.('已取消下载')
            return
          case 'update_restart':
            if (w.appRestartError) throw w.appRestartError
            w.appRestart = args
            return
          case 'window_ready':
            w.revealed = document.querySelector('.app, .account-gate, .launch-error')?.className
            return
          case 'plugin:window|is_maximized':
            return !!w.windowMaximized
          case 'plugin:window|minimize':
          case 'plugin:window|toggle_maximize':
          case 'plugin:window|close':
            ;(w.windowOps ??= []).push([cmd, args.label])
            if (cmd.endsWith('toggle_maximize')) {
              w.windowMaximized = !w.windowMaximized
              window.dispatchEvent(new Event('resize'))
            }
            return
          case 'check_component':
            w.displayChecks = (w.displayChecks || 0) + 1
            return w.displayChanged
          case 'remember_theme':
            return
          case 'local_status':
            if (w.entryFailure) throw w.entryFailure
            return {
              active: !w.locked,
              platform: w.desktopPlatform || device.platform,
            }
          case 'local_account':
            w.accountRequest = args
            if (w.loginError) throw w.loginError
            w.locked = false
            return
          case 'desktop_info':
            if (w.desktopBarrier) await w.desktopBarrier
            return {
              deviceId: device.id,
              deviceName: device.name,
              platform: w.desktopPlatform || device.platform,
              last: null,
            }
          case 'available_agents':
            return {
              agents: w.agents ?? [
                {
                  kind: 'codex',
                  name: 'Codex',
                  version: '0.180.0',
                  path: '/usr/bin/codex',
                  problem: '',
                },
                {
                  kind: 'claude',
                  name: 'Claude Code',
                  version: '2.1.0',
                  path: '/usr/bin/claude',
                  problem: '',
                },
              ],
            }
          case 'diagnose':
            return (
              w.diagnosis ?? {
                program: true,
                codex: true,
                login: true,
                tmux: true,
                directory: true,
                sandbox: 'ok',
              }
            )
          case 'program_environment': {
            const home = slot === '@device' ? '/Users/test' : '/home/studio'
            ;(w.environmentChecks ??= []).push({ ...args, slot })
            if (w.environmentDown && !args.destination.native) throw Error('Docker 未启动')
            if (args.confirm) {
              if (w.runtimeFault && !args.confirm.directory.endsWith('/Runtimes'))
                throw Error(w.runtimeFault)
              w.installedEnvironment = args.confirm.directory
              w.missingTools = []
            }
            return {
              route: args.destination.route,
              home,
              directory: home + '/.panetide/environment',
              components: w.runtimeComponents,
              missing: w.missingTools ?? [],
            }
          }
          case 'environment_setup': {
            const command = w.noSudo ? 'sudo -n /usr/bin/apt-get install --no-remove -y tmux' : null
            if (args.confirm) {
              if (args.route !== slot + 'route' || args.confirm.command !== command)
                throw Error('unexpected confirmation')
              w.installedEnvironment = args.confirm.directory
              w.installedBy = slot
              if (w.noSudo) throw Error('sudo: a password is required')
              w.installedEnv = true
            }
            return {
              route: slot + 'route',
              home: '/home/studio',
              directory: '/home/studio/.panetide/environment',
              components: w.runtimeComponents,
              missing: w.installedEnv || !w.direct ? [] : w.noSudo ? ['tmux'] : ['Python 3', 'Node.js'],
              command: w.installedEnv || !w.direct ? null : command,
            }
          }
          case 'change_ssh_key':
            w.savedKey = args.path
            return
          case 'ssh_reply':
            w.respond?.(args.value)
            return
          case 'inspect_host':
            w.lastInspection = { ...args.target, passwordSent: args.sshPassword === 'example' }
            w.inspectionsHost = (w.inspectionsHost || 0) + 1
            return {
              direct: !!w.direct && !w.installedEnv,
              setup: w.hostMissing
                ? {
                    route: 'test-route',
                    home: '/home/studio',
                    directory: '/home/studio/.panetide/environment',
                    missing: ['Python 3'],
                  }
                : undefined,
            }
          case 'register_program':
          case 'remove_program': {
            const stored = JSON.parse(sessionStorage.getItem(key)!)
            const account = profile as any
            account.instances ??= { ['Codex:' + stored.target.codex]: stored.instance }
            if (cmd === 'register_program') {
              const ref =
                (args.native ? 'host/' : '') +
                args.kind[0].toUpperCase() +
                args.kind.slice(1) +
                ':' +
                args.path
              account.instances[ref] ??= crypto.randomUUID()
              w.agents ??= [
                {
                  kind: stored.agent,
                  name: 'Codex',
                  path: stored.target.codex,
                  version: '0.180.0',
                  problem: '',
                },
              ]
              w.agents.push({
                kind: args.kind,
                native: args.native,
                name: args.kind === 'codex' ? 'Codex' : args.kind,
                path: args.path,
                version: '0.180.0',
                problem: '',
              })
              w.registered = {
                ...(args.native ? { native: true } : {}),
                slot,
                instance: account.instances[ref],
                path: args.path,
                route: args.route,
              }
            } else {
              ;(account.disabled ??= []).push(args.instance)
            }
            stored.profile = structuredClone(account)
            sessionStorage.setItem(key, JSON.stringify(stored))
            return stored
          }
          case 'reserve_server':
            return
          case 'close_server':
            ;(w.closedSlots ??= []).push(args.id)
            if (args.forget)
              sessionStorage.removeItem(
                'mockConnection' + (args.id.startsWith('00000000-') ? '' : args.id),
              )
            return
          case 'drag_window':
            w.windowDrags = (w.windowDrags || 0) + 1
            return
          case 'server_ping':
            return w.serverPing ?? 18
          case 'ssh_alive':
            return !w.deadMaster
          case 'bootstrap':
            // Reconstruct the server state, not just the boot response. The
            // next preferences write must not discard chats saved before reload.
            if (!w.deadMaster && profile.version === 1) {
              const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null')
              if (stored?.profile) Object.assign(profile, structuredClone(stored.profile))
            }
            if (w.mockInstances) Object.assign(profile, { instances: w.mockInstances })
            if (w.blankAccount)
              profile.chats = JSON.parse(sessionStorage.getItem(key) ?? 'null')?.profile?.chats || []
            if (w.testChallenge && sessionStorage.getItem(key)) {
              if (args.quiet) return { hosts, last: null, restoreError: '需要验证身份' }
              w.authCount = (w.authCount || 0) + 1
              const ok = await new Promise((resolve) => {
                w.respond = (text: string) => resolve(text === '12345678')
                w.emitPane('ssh-challenge', { id: 'otp', host: 'devbox', prompt: 'Verification code:' })
              })
              if (!ok) throw Error('验证已取消或超时')
            }
            w.bootstrapCount = (w.bootstrapCount || 0) + 1
            if (w.deadMaster) {
              const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null')
              if (stored) {
                stored.device.route += 'renewed'
                stored.profile = structuredClone(profile)
                sessionStorage.setItem(key, JSON.stringify(stored))
              }
              if (w.authWait) await new Promise((r) => setTimeout(r, w.authWait))
            }
            w.deadMaster = false
            return {
              deviceId: device.id,
              deviceName: device.name,
              hosts,
              localUser: 'dev',
              last: null,
              connection:
                w.restoreError || w.offline?.includes(slot)
                  ? undefined
                  : JSON.parse(sessionStorage.getItem(key) ?? 'null'),
              restoreError: w.restoreError,
            }
          case 'plugin:event|listen': {
            const listeners = events.get(args.event) ?? new Set<number>()
            listeners.add(args.handler)
            events.set(args.event, listeners)
            return args.handler
          }
          case 'plugin:event|unlisten':
            events.get(args.event)?.delete(args.eventId)
            return
          case 'server_launcher':
            return (w.launcher = args.value ?? w.launcher ?? 'auto')
          case 'direct_open': {
            if (w.scanError) throw w.scanError
            return {
              workspace: 'studio',
              runtime: w.mixed ? 'managed' : undefined,
              runtimeError: w.environmentDown ? 'Docker 未启动' : undefined,
              agents: w.agents ?? [
                {
                  name: 'Codex',
                  kind: 'codex',
                  version: '0.180.0',
                  path: args.options.path || '/usr/bin/codex',
                  problem: '',
                },
              ],
              root: '/home/dev/Project',
              runtimeHome: '/home/dev',
            }
          }
          case 'document_editors':
            return ['VS Code', 'Zed']
          case 'document_action':
            ;(w.documentCalls ??= []).push(args.request)
            if (w.fileError) throw w.fileError
            if (args.request.action === 'image') {
              if (w.pendingPreview)
                await new Promise((resolve) => {
                  w.previewDone = resolve
                })
              if (w.oversized) return { size: 40 * 1024 * 1024, stamp: 'image' }
              return Uint8Array.from(
                atob(
                  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLzWQAAAABJRU5ErkJggg==',
                ),
                (s) => s.charCodeAt(0),
              ).buffer
            }
            if (args.request.action === 'save' && w.slowDownload) {
              callbacks.get(args.progress.id)?.({ message: { bytes: 524288, total: 2097152 }, index: 0 })
              await new Promise((resolve) => (w.previewDone = resolve))
              throw '已取消'
            }
            if (args.request.action === 'contents') return new TextEncoder().encode('远程内容').buffer
            if (args.request.action === 'read')
              return { data: btoa('preview-only'), size: w.slowDownload ? 2097152 : 12, stamp: 'test' }
            if (args.request.action === 'stat')
              return { data: '', size: 17 * 1024 * 1024 * 1024, stamp: 'test' }
            return
          case 'cancel_document':
            w.lastCancel = args.transfer
            w.previewDone?.()
            return
          case 'open_web_link':
            w.openedWebLink = args.url
            return
          case 'login': {
            targets.set(slot, args.request.target)
            if (!slot) w.server = args.request.target
            profile.account = slot ? 'studio' : 'dev'
            if (w.serverError) throw w.serverError
            const chosen = w.agents?.find((a: any) => !a.problem) ?? w.agents?.[0]
            const empty = w.agents?.length === 0
            if (empty) {
              profile.chats = []
              Object.assign(profile, { instances: {} })
            }
            if (w.mockInstances) Object.assign(profile, { instances: w.mockInstances })
            if (w.sharedProfile) Object.assign(profile, w.sharedProfile)
            const options = {
              kind: chosen?.kind ?? 'codex',
              path: empty ? '' : (chosen?.path ?? '/usr/bin/codex'),
              native: chosen?.native,
            }
            if (w.structuredHistory)
              Object.assign(profile.chats[0], {
                agent: w.structuredHistory,
                structured: true,
                created: 100000,
                name: w.testName || profile.chats[0].name,
              })
            if (w.blankAccount) profile.chats = []
            if (w.extraChats && chats.length === 12) {
              for (let i = 0; i < w.extraChats; i++)
                chats.push({
                  ...chats[1],
                  id: 'extra-chat-' + i,
                  name: '长列表对话 ' + i,
                  updated: Date.now() - 600000 - i,
                })
            }
            const connection = {
              detectedAgents: w.agents,
              instance: empty ? undefined : slot || '00000000-0000-4000-a000-000000000005',
              agent: options.kind,
              runtimeLauncher: w.mixed ? '/home/dev/Agent-remote/bin/enter' : undefined,
              target: {
                ...targets.get(slot),
                codex: options.path,
                launcher: options.native || slot || w.directFolders ? '' : '~/Agent-remote/bin/enter',
                root: '/home/dev/Project',
              },
              device: { ...device, route: slot || device.route },
              catalog: empty ? undefined : cached(),
              personalWorkspace,
              profile: structuredClone(profile),
              workspace: slot ? 'studio' : 'dev',
              codexVersion: 'codex-cli 0.180.0',
              runtimeHome: '/home/dev',
              hostHome: '/home/dev',
            }
            sessionStorage.setItem(key, JSON.stringify(connection))
            return connection
          }
          case 'logout':
            sessionStorage.removeItem(key)
            return
          case 'resume_transport':
            w.resumeTransport = args.id
            return
          case 'attach': {
            ;(w.bindings ??= []).push(args.workspace)
            counter.attach++
            ;(w.openRequests ??= []).push(args.request)
            channels.set(args.request.channelId, [args.data.id, args.exit.id])
            counter.takeover.push(args.request.takeover)
            if (args.structured) {
              if (w.attachBarrier) await w.attachBarrier
              if (w.refuseLaunch) {
                callbacks.get(args.exit.id)?.({ message: w.refuseLaunch, index: 0 })
                return
              }
              if (w.keepOpening) return
              let index = 0
              const emit = (event: unknown) => {
                const bytes = new TextEncoder().encode(JSON.stringify(event) + '\n')
                for (const part of [bytes.slice(0, -3), bytes.slice(-3)]) {
                  callbacks.get(args.data.id)?.({ message: part.buffer, index: index++ })
                }
              }
              w.lastChatChannel = args.request.channelId
              w.emitChat = emit
              w.exitChat = (code = 255) => callbacks.get(args.exit.id)?.({ message: code, index: 0 })
              if (w.transcript) for (const event of w.transcript) emit(event)
              emit({ type: 'ready' })
              if (w.liveFields) emit({ type: 'controls', fields: w.liveFields })
              if (w.modelWait) emit({ type: 'modelsPending', state: w.modelWait })
              else
                emit({
                  type: 'loaded',
                  capabilities:
                    w.liveFields || (w.agents?.length && w.agents[0].kind !== 'codex')
                      ? { nativeDelete: w.nativeDelete }
                      : {
                          recoverable: true,
                          itemOutput: true,
                          nativeDelete: w.nativeDelete,
                          steer: true,
                          images: true,
                          files: true,
                          skills: true,
                          goal: true,
                          sideChat: true,
                          fork: true,
                        },
                  config:
                    w.liveFields || (w.agents?.length && w.agents[0].kind !== 'codex')
                      ? undefined
                      : {
                          model: 'GPT-5.5',
                          effort: 'high',
                          access: 'workspace',
                          profiles: ['read', 'workspace', 'auto', 'full'],
                          mode: 'default',
                          modes: [
                            { value: 'default', label: 'Default' },
                            { value: 'plan', label: 'Plan' },
                          ],
                        },
                })
              streams.set(args.request.channelId, (s) => {
                const msg = JSON.parse(s)
                ;(w.inputs ??= []).push({ ...msg })
                if (w.onInput?.(msg, emit)) return
                if (msg.op === 'models') {
                  w.modelCalls++
                  emit({ type: 'models', models: w.catalogFailure ? [] : menuModels() })
                  return
                }
                if (msg.op === 'permission')
                  emit({
                    type: 'permission',
                    side: msg.side,
                    target: msg.target,
                    access: msg.access,
                    confirmed: true,
                  })
                if (msg.op === 'configure') {
                  w.agentControl = msg
                  if (!w.agents?.length || w.agents[0].kind === 'codex')
                    emit({
                      type: 'permission',
                      mode: msg.value,
                      confirmed: true,
                      side: msg.side,
                      target: msg.target,
                    })
                }
                if (msg.op === 'image') {
                  ;(w.imageReads ??= []).push(msg.id)
                  const data = w.pictures?.[msg.id]
                  if (!data) return emit({ type: 'image', request: msg.request, failed: true })
                  for (let i = 0; i < data.length; i += 12288)
                    emit({
                      type: 'image',
                      request: msg.request,
                      mime: 'image/png',
                      data: data.slice(i, i + 12288),
                      done: i + 12288 >= data.length,
                    })
                }
                if (msg.op === 'skills')
                  emit({
                    type: 'commands',
                    side: msg.side,
                    target: msg.target,
                    skills: [
                      { name: 'daily-review', label: 'Daily review', description: '检查今天的改动' },
                      { name: 'deploy-preview', label: 'deploy-preview' },
                      { name: 'quick-notes', label: 'quick-notes' },
                    ],
                    commands: ['daily-review', 'deploy-preview', 'daily-review', 'quick-notes'],
                    descriptions: {
                      'daily-review': '检查今天的改动',
                      'deploy-preview': '生成预览',
                      'quick-notes': '记录要点',
                    },
                  })
                if (msg.op === 'inspect')
                  emit({
                    type: 'summary',
                    requestId: msg.requestId,
                    id: msg.id,
                    name: 'Orion',
                    status: 'active',
                    entries: [
                      { id: 'i1', kind: 'userMessage', text: '核对构建目录' },
                      { id: 'i2', kind: 'agentMessage', text: '目录检查完毕。' },
                    ],
                  })
                if (msg.op === 'sides' && w.sideRows) emit({ type: 'sides', rows: w.sideRows })
                if (msg.op === 'side' && msg.action === 'release') return
                if (msg.op === 'side') {
                  emit({
                    type: 'selected',
                    tab: msg.tab,
                    id: msg.text ? 's1' : msg.id || '',
                    name: msg.text,
                    created: !!msg.text,
                  })
                  if (!msg.text && !msg.id) return
                  emit({
                    type: 'loaded',
                    side: true,
                    target: msg.text ? 's1' : msg.id,
                    capabilities: { steer: true, images: true, files: true, skills: true },
                    config: {
                      model: 'GPT-5.5',
                      effort: 'high',
                      access: 'workspace',
                      profiles: ['read', 'workspace', 'auto', 'full'],
                      mode: 'default',
                      modes: [
                        { value: 'default', label: 'Default' },
                        { value: 'plan', label: 'Plan' },
                      ],
                    },
                  })
                  if (!msg.text) return
                  msg.side = true
                  msg.target = 's1'
                  msg.op = 'send'
                }
                if (msg.side && msg.op === 'send') {
                  emit({
                    type: 'item',
                    side: true,
                    target: msg.target,
                    id: 'su',
                    kind: 'userMessage',
                    text: msg.text,
                  })
                  emit({ type: 'accepted', side: true, target: msg.target, requestId: msg.requestId })
                  emit({
                    type: 'item',
                    side: true,
                    target: msg.target,
                    id: 'sa',
                    kind: 'agentMessage',
                    text: '这条回复只出现在当前侧聊中。',
                  })
                  emit({ type: 'done', side: true, target: msg.target, status: 'completed' })
                } else if (msg.op === 'send') {
                  emit({ type: 'working' })
                  emit({ type: 'item', id: 'u', kind: 'userMessage', text: msg.text })
                  emit({ type: 'accepted', requestId: msg.requestId })
                  emit({ type: 'delta', id: 'a', text: '可以。**当前项目**' })
                  emit({ type: 'delta', id: 'a', text: '的工作区已连接。' })
                  emit({ type: 'approval', id: 1, title: '执行命令', text: 'pwd' })
                } else if (msg.op === 'decide') {
                  emit({ type: 'resolved', id: msg.id })
                  emit({ type: 'done', status: 'completed' })
                }
              })
              return
            }
            if (w.channelFull > 0) {
              w.channelFull--
              callbacks.get(args.data.id)?.({
                message: new TextEncoder().encode(
                  'mux_client_request_session: session request failed: Session open refused by peer\r\n',
                ).buffer,
                index: 0,
              })
              setTimeout(() => callbacks.get(args.exit.id)?.({ message: 255, index: 0 }), 40)
              return
            }
            w.exitPty = () => callbacks.get(args.exit.id)?.({ message: 255, index: 0 })
            const code = w.startupExits?.shift()
            if (code) {
              callbacks.get(args.exit.id)?.({ message: code, index: 0 })
              return
            }
            const s =
              '\x1b[1;34m >_\x1b[0m OpenAI Codex (v0.180.0)\r\n    ~/Project\r\n\r\nGPT-6 · 独立终端 · ' +
              args.request.chatId
            if (w.keepOpening) return
            if (w.openingDelay) await new Promise((resolve) => setTimeout(resolve, w.openingDelay))
            const cb = callbacks.get(args.data.id)
            let seq = 0
            const stream = (s: string) =>
              cb?.({ message: new TextEncoder().encode(s).buffer, index: seq++ })
            if (w.compose) {
              if (w.launchAccess) stream('\x1b]8783;panetide-access=' + w.launchAccess + '\x07')
              let columns = args.request.cols,
                rows = args.request.rows
              const compose = (prompt: string, options: string[] = []) => {
                const rule = '─'.repeat(Math.max(8, Math.min(56, columns - 1)))
                const lines = [
                  '  >_ OpenAI Codex (v0.180.0)',
                  '     ~/Project',
                  '',
                  ...(w.fullRows
                    ? Array.from({ length: Math.max(0, rows - 12) }, (_, i) => 'history line ' + i)
                    : []),
                  '› 帮我看一下刚才的改动。',
                  '',
                  '• 已整理好当前工作区的改动。',
                  '',
                  ...options,
                  '',
                  rule,
                  '› ' +
                    (prompt || '\x1b[2m' + 'Ask Codex to do anything'.slice(0, columns - 2) + '\x1b[0m'),
                  rule,
                  (w.legacyStatus
                    ? '  GPT-6.3 Astra medium · ~/Project'
                    : '  Read Only · Ask for approval · GPT-6.3 Astra medium'
                  ).slice(0, columns),
                ].slice(-rows)
                stream(
                  '\x1b[2J\x1b[H' +
                    '\x1b]0;PaneTide:GPT-6.3 Astra medium\x07' +
                    lines.join('\r\n') +
                    '\x1b[' +
                    (lines.length - 2) +
                    ';' +
                    (3 + prompt.length) +
                    'H',
                )
              }
              const echo = (data: string) => {
                if (data === 'confirmation')
                  stream('\x1b[2J\x1b[H  Allow this command?\r\n› 1. Yes\r\n  2. No')
                else if (data === '/') {
                  if (w.splitSlash) compose('/')
                  const paint = () =>
                    compose('/', [
                      '› /future       supplied by today’s CLI',
                      '  /status       show session information',
                    ])
                  if (w.splitSlash) window.setTimeout(paint, 55)
                  else paint()
                } else if (data.includes('/permissions')) {
                  const intro = w.splitConfirm ? '  >_ OpenAI Codex\r\n     ~/Project\r\n\r\n' : ''
                  stream(
                    '\x1b[2J\x1b[H' +
                      intro +
                      '  Update Model Permissions\r\n  1. Ask for approval      Standard\r\n  2. Approve for me        Review\r\n  3. Full Access           Can edit files\r\n› 4. Read Only (current)   Needs approval\r\n  enter select · esc back',
                  )
                } else if (data === '\x1b[A\r') {
                  if (w.splitConfirm) {
                    stream('\x1b[4;1H\x1b[J')
                    window.setTimeout(
                      () =>
                        stream('\x1b[4;1H  Enable full access?\r\n  When Codex runs with full access,'),
                      80,
                    )
                  }
                  const paint = () =>
                    stream(
                      '\x1b[2J\x1b[H──────────  Enable full access?   ─────────\r\n› Ask Code  When Codex runs with full access, it can edit any file on your\r\n──────────  computer and run commands with network, without your approval.\r\n            Exercise caution when enabling full access. This significantly\r\n            increases the risk of data loss, leaks, or unexpected behavior.\r\n\r\n          › 1. Yes, continue anyway  Apply full access for this session\r\n            2. Cancel                Go back without enabling full access\r\n            enter select · esc back',
                    )
                  if (w.splitConfirm) window.setTimeout(paint, 130)
                  else paint()
                } else if (data === '\x1b[A'.repeat(3) + '\r') {
                  w.confirmChoice = () =>
                    compose('', [
                      '• Permission selection requested: Ask for approval',
                      '',
                      '  Local  ^x b cycle',
                    ])
                  if (!w.deferChoice) w.confirmChoice()
                } else if (data === '\r')
                  compose('', ['• Permissions updated to Full Access', '', '  Local  ^x b cycle'])
                else compose('')
              }
              if (w.resizeEcho)
                repaints.set(args.request.channelId, (next, height) => {
                  columns = next
                  rows = height
                  compose('')
                })
              streams.set(args.request.channelId, echo)
              w.echo = echo
              w.terminalOutput = stream
              compose('')
            } else {
              w.terminalOutput = stream
              stream(s)
            }
            return
          }
          case 'detach':
            if (args.drain) (w.removalTrace ??= []).push('release')
            counter.detach++
            // Match Tauri Channel's end message when the Rust sender drops.
            for (const key of channels.get(args.id) || []) callbacks.delete(key)
            channels.delete(args.id)
            streams.delete(args.id)
            repaints.delete(args.id)
            return
          case 'input_history':
            ;(w.inputReads ??= []).push(args)
            if (w.recallDelay) await new Promise((resolve) => setTimeout(resolve, w.recallDelay))
            return w.inputs?.[args.chatId] ?? []
          case 'terminal_history':
            w.historyCalls = (w.historyCalls || 0) + 1
            if (!w.historyRows) throw 'history unavailable'
            if (w.historyDelay) await new Promise((resolve) => setTimeout(resolve, w.historyDelay))
            return w.historyRows
          case 'resize_terminal':
            counter.resize++
            ;(w.resizeLog ??= []).push({ ...args, at: performance.now() })
            if (w.resizeDelay) {
              w.inFlight = (w.inFlight || 0) + 1
              w.peakInFlight = Math.max(w.peakInFlight || 0, w.inFlight)
              await new Promise((resolve) => setTimeout(resolve, w.resizeDelay))
              w.inFlight--
            }
            repaints.get(args.id)?.(args.cols, args.rows)
            return
          case 'ack_terminal':
          case 'stop_terminal':
            return
          case 'draft_models':
            w.draftCalls = (w.draftCalls || 0) + 1
            if (w.menus?.[args.instance]) {
              w.acpDraftCalls = (w.acpDraftCalls || 0) + 1
              return w.menus[args.instance]
            }
            return previewMenu(args, w.noPreview ? [] : menuModels())
          case 'model_catalog': {
            w.modelCalls++
            if (w.catalogFailure) throw 'disconnected'
            const models = menuModels()
            const snapshot = { scope: 'provider', revision: w.catalogRevision, models }
            sessionStorage.setItem('sharedModels', JSON.stringify(snapshot))
            return snapshot
          }
          case 'save_preview': {
            const name = atob(opts.headers['x-filename'])
            w.savedImage = {
              name: new TextDecoder().decode(Uint8Array.from(name, (c) => c.charCodeAt(0))),
              bytes: Array.from(new Uint8Array(args)),
            }
            return
          }
          case 'upload_attachment':
            if (w.uploadBarrier) await w.uploadBarrier
            if (w.uploadFailure) throw w.uploadFailure
            if (w.captureImage) w.pictureBytes = args.slice(0)
            w.attachments.push({ bytes: args.byteLength, ...opts?.headers })
            if (+opts.headers['x-offset'] + args.byteLength < +opts.headers['x-length']) return ''
            return (
              '/home/dev/.panetide/tmp/uploads/test/' +
              new TextDecoder().decode(
                Uint8Array.from(atob(opts.headers['x-filename']), (c) => c.charCodeAt(0)),
              )
            )
          case 'write_terminal':
            counter.writes.push(args.data)
            if (
              (w.deferPermissions && args.data.includes('/permissions')) ||
              (w.deferCancel && args.data === '\x1b')
            ) {
              w.deliverMenu = () => streams.get(args.id)?.(args.data)
            } else streams.get(args.id)?.(args.data)
            return
          case 'close_directory':
            w.closedPicker = args.picker
            return
          case 'installation_folders': {
            const r = args.request
            ;(w.installFolders ??= []).push({ ...args, slot })
            const folders = r.create ? [r.create] : ['Apps', 'Runtimes']
            return {
              path: r.path.replace(/^~/, args.destination.native ? '/home/studio' : '/root'),
              folders,
              writable: true,
              count: folders.length,
            }
          }
          case 'managed_agent': {
            ;(w.managedQueries ??= []).push({ key: args.key, uninstall: args.uninstall, slot })
            if (args.uninstall && w.removeFault) throw w.removeFault
            return !!w.managedProgram && w.managedProgram === args.key
          }
          case 'agent_updates': {
            ;(w.updateCalls ??= []).push({ slot, ...args })
            if (args.version && w.updateError) throw w.updateError
            const rows = w.updateRows ?? {}
            if (args.version) {
              const p = w.localPrograms?.find((p: any) => p.key === args.key)
              if (p) p.version = args.version
              rows[args.key] = {
                source: 'managed',
                current: args.version,
                latest: args.version,
                newer: false,
                updated: true,
              }
            }
            return structuredClone(args.key ? { [args.key]: rows[args.key] } : rows)
          }
          case 'agent_setup': {
            const { kind, action, directory, environment } = args.request
            ;(w.setupCalls ??= []).push({
              ...(args.destination.native ? { native: true } : {}),
              kind,
              action,
              directory,
              environment,
              slot,
              route: args.destination.route,
            })
            const home = slot === '@device' ? '/Users/test' : '/home/studio'
            if (action === 'credential') return { authorized: true }
            if (action === 'status') return { authorized: !!w.loggedIn }
            if (action === 'install' && w.installError) throw w.installError
            const parent = directory || home + '/PaneTide/agents',
              env = environment || home + '/PaneTide/environment'
            if (action === 'install' && w.holdInstall) {
              callbacks.get(args.progress.id)?.({
                message: {
                  component: kind,
                  stage: 'download',
                  bytes: 61865984,
                  total: 100000000,
                  speed: 4901000,
                },
                index: 0,
              })
              await new Promise<void>((resolve) => {
                w.finishDownload = resolve
              })
            }
            if (action === 'install' && w.failedLate) throw w.failedLate
            const installed = action === 'install' || w.mockInstall?.[kind] === parent
            if (action === 'install') {
              ;(w.mockInstall ??= {})[kind] = parent
            }

            return {
              kind,
              home,
              version: kind === 'qoder' ? '1.2.7' : '0.180.0',
              directory: parent,
              environment: env,
              installed,
              conflictTarget: w.environmentConflict && !env.endsWith('/Runtimes') ? 'environment' : null,
              conflict:
                (!directory && w.installConflict) ||
                (w.environmentConflict && !env.endsWith('/Runtimes'))
                  ? '目录已存在或内容有变，请另选位置'
                  : null,
              missing: !installed && w.needNode ? ['Node.js 24.24.0 与 npm'] : [],
              programPath: parent + '/' + kind + '/' + kind,
              environmentPath: env + '/node-24.24.0',
            }
          }
          case 'agent_account': {
            ;(w.accountActions ??= []).push(args)
            if (w.accountError && args.action === 'logout') throw w.accountError
            w.outKeys ??= []
            const programs = w.linkedKeys ?? [args.key]
            if (args.action === 'logout') w.outKeys = programs
            if (args.action === 'refresh' && w.loggedIn) w.outKeys = []
            return { active: !w.outKeys.includes(args.key), programs }
          }
          case 'agent_authorize': {
            w.lastAuth = args.source
            const buf = new TextEncoder().encode(
              args.kind === 'codex'
                ? JSON.stringify({ code: 'TEST-1234', url: 'https://auth.openai.com/codex/device' }) +
                    '\n'
                : 'Visit https://example.com/device to finish signing in.',
            )
            callbacks.get(args.data.id)?.({ message: buf.buffer, index: 0 })
            w.completeSignIn = (ok: boolean) => {
              w.loggedIn = ok
              callbacks.get(args.exit.id)?.({ message: ok ? 0 : 1, index: 0 })
            }
            return
          }
          case 'browse_program':
            ;(w.programRequests ??= []).push(args)
            if (args.request.find) {
              if (w.findBarrier) await w.findBarrier
              return w.findMatches ?? { codex: ['/usr/bin/codex'], qoder: ['/usr/bin/qoderclicn'] }
            }
            if (!args.choose && args.request.path === '/opt/tools/codex') {
              return {
                path: '/opt/tools',
                selected: 'codex',
                files: ['codex'],
                folders: ['codex'],
                count: 1,
                writable: false,
              }
            }
            if (w.mixed) {
              if (w.environmentDown && !args.native) throw Error('Docker 未启动')
              if (w.slowPicker && !args.native) await new Promise((resolve) => setTimeout(resolve, 300))
              const dir = args.request.path.replace(/^~/, args.native ? '/home/studio' : '/root')
              if (args.choose) return dir
              const folder = args.native ? 'host-tools' : 'container-tools'
              return {
                path: dir,
                folders: [folder, 'codex'],
                files: ['codex'],
                count: 2,
                writable: false,
              }
            }
            if (args.request.path === '/Applications' && args.choose)
              return [
                '/Applications/Codex.app/Contents/Resources/codex',
                '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
              ]
            return args.choose
              ? args.request.path
              : {
                  path: args.request.path,
                  files: ['codex'],
                  folders: ['codex', 'tools'],
                  count: 2,
                  writable: false,
                }
          case 'device_folders':
          case 'browse_directory': {
            ;(w.folderReads ??= []).push(args)
            if (w.folderDelay) await new Promise((resolve) => setTimeout(resolve, w.folderDelay))
            const r = args.request
            const path = r.path.replace(/^~/, '/home/dev')
            if (r.project)
              return { path: '/home/dev/PaneTide/dev/projects/' + r.project, exists: !!w.projectExists }
            const current = folders[path] ?? (folders[path] = [])
            if (path === '/etc') throw '没有访问或新建权限'
            if (r.create) {
              if (current.includes(r.create)) throw '同名文件或文件夹已存在'
              current.push(r.create)
            }
            const visible = current.filter(
              (n) =>
                (!n.startsWith('.') || r.hidden) &&
                n.toLowerCase().includes((r.filter || '').toLowerCase()),
            )
            const files = r.includeFiles
              ? ['README.md', '构建清单.csv'].filter((n) =>
                  n.toLowerCase().includes((r.filter || '').toLowerCase()),
                )
              : []
            return {
              path,
              folders: [...visible, ...files],
              files,
              count: visible.length + files.length,
              writable: true,
            }
          }
          case 'native_busy':
            return !!w.desktopBusy
          case 'terminal_status':
            return w.backgroundStatus ?? {}
          case 'sync_threads':
            if (args.manual && w.removeFromOtherDevice && w.registered?.slot === slot) {
              const conn = JSON.parse(sessionStorage.getItem(key)!)
              const account = profile as any
              account.disabled = [conn.instance]
              account.chats = account.chats.filter((h: any) => h.instance === w.registered.instance)
              account.version++
              conn.instance = w.registered.instance
              conn.target.codex = w.registered.path
              conn.profile = structuredClone(account)
              sessionStorage.setItem(key, JSON.stringify(conn))
              w.removeFromOtherDevice = false
              return { connection: conn }
            }
            return {
              profile: structuredClone(profile),
              catalog: args.revision === w.catalogRevision ? null : cached(),
            }
          case 'check_removal':
            ;(w.checkedRemovals ??= []).push(args)
            if (w.blockRemoval === args.chatId) throw '对话正在使用'
            return
          case 'delete_companion':
            ;(w.removedSides ??= []).push(args)
            if (w.offlineSide) throw '设备离线'
            w.sideRows = w.sideRows?.filter((x: any) => x.id !== args.child)
            return
          case 'delete_chat': {
            if (w.deletionGate) await w.deletionGate
            ;(w.removalTrace ??= []).push('delete')
            w.deleteCalls = (w.deleteCalls || 0) + 1
            ;(w.deletions ??= []).push(args)
            if (w.deleteError) throw w.deleteError
            if (w.failDeleteAt === w.deleteCalls) throw '测试设备连接已断开'
            if (w.failDelete) throw '此对话正在另一台设备上使用'
            w.deleted = args
            profile.chats = profile.chats.filter((h) => h.id !== args.chatId)
            profile.version++
            return structuredClone(profile)
          }
          case 'update_profile': {
            const c = args.change
            if (c.type === 'preferences') {
              Object.assign(profile, { choices: { ...(profile as any).choices, ...c.choices } })
              if (c.prompt) Object.assign(profile, { prompt_at: c.prompt[0], instructions: c.prompt[1] })
              w.sentChoices = c
            }
            if (c.type === 'move') {
              const h = profile.chats.find((h) => h.id === c.id)!
              h.projectId = c.project
            }
            if (c.type === 'split' || c.type === 'newChat') {
              if (w.createError) throw w.createError
              if (w.createBarrier) await w.createBarrier
              ;(w.created ??= []).push(structuredClone(c.chat))
              c.type = 'chat'
            }
            if (c.type === 'removeProject') {
              w.projectDelete = c
              profile.projects = profile.projects.filter((p) => p.id !== c.id)
              for (const chat of profile.chats) if (chat.projectId === c.id) chat.projectId = null
            }
            if (c.type === 'workspace') profile.defaultWorkspace = c.path
            if (c.type === 'chat' || c.type === 'project') {
              const list: any[] = c.type === 'chat' ? profile.chats : profile.projects
              const item = c[c.type]
              const i = list.findIndex((x) => x.id === item.id)
              if (i === -1) list.push(item)
              else list[i] = item
            }
            if (c.type === 'renameDevice')
              Object.assign(
                profile.devices.find((d) => d.id === c.id)!,
                { name: c.name },
              )
            if (c.type === 'forget') profile.devices = profile.devices.filter((d) => d.id !== c.id)
            if (c.type === 'instructions') profile.instructions = c.text
            profile.version++
            return structuredClone(profile)
          }
          case 'control_appearance':
            return
          case 'window_opacity':
            w.windowOpacity = args.percent
            return
          case 'window_material':
            w.glass = args.glass
            return
          case 'plugin_history': {
            if (args.route !== (slot === '@device' ? device.id : slot || device.route))
              throw 'stale route'
            const { query, plugin } = args
            const { text, status, before, limit, tools } = query
            if (w.failHistory) throw '本机操作记录暂不可用'
            const label = profile.devices[0].name
            const matches = w.localOperations.filter(
              (entry: any) =>
                entry.tool.startsWith(plugin + '_') &&
                Date.now() - entry.time < 3 * 86400000 &&
                (!before || entry.n < before) &&
                (!status || entry.status === status) &&
                ((!entry.title && tools.includes(entry.tool)) ||
                  [
                    entry.title,
                    entry.project,
                    entry.from || label,
                    entry.reason,
                    ...Object.values(entry.args ?? {}),
                  ].some((v: any) => v?.toLowerCase().includes(text.toLowerCase()))),
            )
            if (w.slowHistory === text) await new Promise((r) => setTimeout(r, 460))
            return {
              items: structuredClone(matches.slice(0, limit)),
              next: matches.length > limit ? matches[limit - 1].n : null,
            }
          }
          case 'network_relay': {
            if (args.url && !/^https:\/\/[a-z0-9.:-]+\/?$/.test(args.url)) throw '请输入 HTTPS 中继地址'
            w.relay = args.url
            w.publicRelay = args.public
            return
          }
          case 'station_pair': {
            if (args.action === 'cancel') {
              if (args.session === w.pairing?.session) w.pairing = null
            } else if (args.action === 'join') {
              if (args.code !== '3124NRZTF74M') throw '请输入完整的配对码'
              const pairing = {
                session: args.session,
                mode: 'join',
                code: args.code,
                expires: Date.now() + 600000,
                checking: true,
                name: 'Mac mini',
              }
              w.pairing = pairing
              setTimeout(() => {
                if (w.pairing !== pairing) return
                w.stations = [
                  {
                    id: 'other',
                    name: 'Mac mini',
                    platform: 'macos',
                    cpu: 'aarch64',
                    online: true,
                    path: '局域网直连',
                    latency: 4,
                    agents: [
                      {
                        kind: 'claude',
                        name: 'Claude Code',
                        version: '2.1',
                        problem: '',
                        key: 'demo',
                      },
                    ],
                    capabilities: ['browser'],
                  },
                ]
                w.pairing = null
                w.emitPane('station-change', {})
              }, 650)
            } else if (args.action === 'forget') w.stations = []
            else if (args.action === 'offer' || args.action === 'renew') {
              w.pairing = {
                session: args.session,
                mode: 'offer',
                code: args.action === 'renew' ? '6821-PH7D-2WKM' : '3124-K7MT-9QDP',
                expires: Date.now() + 600000,
              }
            } else throw '未知操作'
            return
          }
          case 'network_check':
            return 0
          case 'device_quota':
            ;(w.quotaDevices ??= []).push([args.device, args.key])
            return w.deviceMeters?.[args.key] ?? {}
          case 'server_quota':
            w.quotaLookups = (w.quotaLookups || 0) + 1
            if (w.quotaBarrier) await w.quotaBarrier
            return (
              w.quotaData ?? { email: 'alex@example.com', meters: [{ period: 'week', remaining: 86 }] }
            )
          case 'removed_chats':
            w.removedCheck = args.ids
            if (args.nativeOnly) {
              w.purgeCheck = args.ids
              return { purged: w.confirmPurged || [] }
            }
            return w.confirmRemoved || []
          case 'sync_history': {
            if (w.exchange) return w.exchange(args)
            return false
          }
          case 'library_file':
            if (w.attachmentUnavailable) throw Error('missing')
            return w.fixtureAttachment?.slice(0) ?? new ArrayBuffer(0)
          case 'library_query': {
            const q = args.query
            if (q.op === 'claimMessage') {
              const item = w.incoming?.[q.requestId]
              if (item) delete w.incoming[q.requestId]
              return item
            }
            if (['reportMessage', 'finishReference', 'cancelWait'].includes(q.op)) {
              ;(w.reports ??= []).push(q)
              return true
            }
            if (q.op === 'reference') {
              w.references = q
              return true
            }
            if (q.op === 'move') {
              w.movedHistory = q.name + '/conversations'
              return w.movedHistory
            }
            const key = 'library:' + q.chat + ':' + (q.room || '')
            const state = JSON.parse(sessionStorage.getItem(key) || '{"turns":[],"revision":0}')
            if (q.op === 'delete' || q.op === 'removeRoom') {
              sessionStorage.removeItem(key)
              return
            }
            if (q.op === 'rooms') {
              const prefix = 'library:' + q.chat + ':'
              return Object.keys(sessionStorage)
                .filter((k) => k.startsWith(prefix))
                .map((k) => ({
                  id: k.slice(prefix.length),
                  meta: JSON.parse(sessionStorage.getItem(k)!).meta,
                }))
            }
            if (q.op === 'search') {
              const found: Record<string, any[]> = {}
              for (const id of q.chats) {
                const prefix = 'library:' + id + ':'
                for (const key of Object.keys(sessionStorage).filter((key) => key.startsWith(prefix))) {
                  const room = key.slice(prefix.length)
                  if (/^(worker|draft):/.test(room)) continue
                  const list = JSON.parse(sessionStorage.getItem(key)!).turns
                  for (const block of list)
                    for (const e of block.items)
                      if (
                        ['userMessage', 'agentMessage'].includes(e.kind) &&
                        e.text?.toLowerCase().includes(q.query)
                      )
                        (found[id] ??= []).push({
                          id: e.id,
                          room,
                          turn: e.turnId,
                          snippet: e.text,
                          count: e.text.toLowerCase().split(q.query).length - 1,
                          user: e.kind === 'userMessage',
                        })
                }
              }
              return found
            }
            if (q.op === 'write') {
              let turns = state.turns
              const extra = []
              if (q.replace) turns = []
              if (q.until)
                turns = turns.slice(
                  0,
                  turns.findIndex((b: any) => b.id === q.until),
                )
              for (const t of q.turns || []) {
                const n = turns.findIndex((v: any) => v.id === t.id)
                if (n >= 0) turns[n] = t
                else if (q.prepend) extra.push(t)
                else turns.push(t)
              }
              if (extra.length)
                turns.splice(
                  Math.max(
                    0,
                    turns.findIndex((v: any) => v.id === q.beforeTurn),
                  ),
                  0,
                  ...extra,
                )
              sessionStorage.setItem(
                key,
                JSON.stringify({
                  ...state,
                  turns,
                  complete: q.complete ?? state.complete,
                  meta: { ...state.meta, ...q.meta },
                  revision: state.revision + 1,
                }),
              )
              return null
            }
            const end =
                q.beforeTurn != null
                  ? Math.max(
                      0,
                      state.turns.findIndex((entry: any) => entry.id === q.beforeTurn),
                    )
                  : (q.before ?? state.turns.length),
              begin = Math.max(0, end - (q.limit || 30))
            return { ...state, turns: state.turns.slice(begin, end), before: begin || null }
          }
          case 'usage_local':
          case 'usage_remote':
            return {
              path: cmd === 'usage_local' ? '/Users/dev/.panetide/desktop' : '/home/dev/.panetide',
              ...(cmd === 'usage_local'
                ? {
                    history: 650000,
                    historyPath: w.movedHistory || '/Users/dev/.panetide/desktop/conversations',
                  }
                : {}),
              bytes: 2080000,
              cache: 12400,
              plugins: 1200000,
              runtime: 23640,
            }
          case 'station_snapshot':
            return {
              username: 'dev',
              privateNetwork: w.privateNetwork,
              noRelay: w.noRelay,
              transit: w.transit,
              local: {
                id: device.id,
                platform: 'macos',
                cpu: 'aarch64',
                name: localStorage.getItem('mock.station.name') || device.name,
                capabilities: [],
                agents: w.localPrograms ?? JSON.parse(localStorage.getItem('mock.programs') || '[]'),
                shareAgents: !!w.share,
              },
              directory: w.folder || '/Users/test',
              runtimeDirectory: '/Users/test/.panetide/desktop/environment',
              peers: structuredClone(w.stations || []),
              servers: w.serverDirectory || [],
              pairing: w.pairing,
              network: {
                installed: !!w.network,
                running: false,
                available: true,
                version: '1.0.0',
                relay: w.relay,
                public: w.publicRelay,
              },
              instructions: w.instructions ?? null,
              choices: w.choices || {},
              modified: w.modified || 0,
            }
          case 'station_edit': {
            const { type, value, text, path, kind, enabled } = args.change
            if (type === 'preferences') {
              w.choices = { ...w.choices, ...args.change.choices }
              if (args.change.prompt) [w.modified, w.instructions] = args.change.prompt
            }
            if (type === 'rename') localStorage.setItem('mock.station.name', value)
            if (type === 'directory') w.folder = value
            if (type === 'transit') w.transit = enabled
            if (type === 'network') w.privateNetwork = args.change.private
            if (type === 'serverRelay') w.noRelay = enabled ? [] : [args.change.id]
            if (type === 'share') w.share = enabled
            if (type === 'instructions') {
              w.instructions = text
              w.modified = (w.modified || 0) + 1
            }
            if (type === 'removeProgram') {
              const old = w.localPrograms ?? JSON.parse(localStorage.getItem('mock.programs') || '[]')
              w.localPrograms = old.filter((p: any) => p.key !== args.change.key)
              localStorage.setItem('mock.programs', JSON.stringify(w.localPrograms))
            }
            if (type === 'program')
              w.localPrograms = [
                { kind, path, name: 'Codex', version: '0.180.0', problem: '', key: 'codex' },
              ]
            return
          }
          case 'station_index': {
            if (args.input.op?.startsWith('server')) (w.sharedInspections ??= []).push(args.input.op)
            if (args.input.op === 'serverInfo') return w.sharedDetails
            if (args.input.op === 'serverRuntime') return w.sharedDetails?.runtime
            if (args.input.op === 'serverUsage') return w.sharedDetails?.usage
            if (args.input.op === 'serverPing') {
              const ssh = w.sharedDetails?.latency
              const link = w.stations?.find((d: any) => d.id === args.device)?.latency
              if (ssh != null && link != null)
                await new Promise((resolve) => setTimeout(resolve, ssh + link))
              return ssh
            }
            if (args.input.op === 'checkRemove') return
            if (args.input.op === 'removedChats')
              return args.input.ids.filter((id: string) => w.personalDelete?.id === id)
            if (args.input.op === 'lease') {
              if (!w.lease) return { state: 'closed' }
              return w.lease(args.input)
            }
            if (args.input.op === 'models')
              return w.deviceModels || previewMenu(args.input, menuModels())
            if (w.historyFixture && !w.projectsFixture)
              w.projectsFixture = [
                {
                  id: '43d527ac-1adf-4e5d-a0f3-bd44b1449c31',
                  name: 'Desktop 项目',
                  path: '/Projects/Example',
                  device: args.device,
                },
              ]
            if (args.input.op === 'projects' && args.input.program.startsWith('ssh:'))
              return w.remoteProjectRows ?? []
            if (args.input.op === 'projects')
              return {
                enabled: !!w.importHistory,
                projects: w.importHistory ? (w.projectsFixture ?? []) : [],
              }
            if (args.input.op === 'nativeWrite') {
              const { action, id, name, path } = args.input
              if (!w.importHistory) throw '关闭同步'
              if (action === 'update')
                Object.assign(
                  w.projectsFixture.find((p: any) => p.id === id),
                  { name, ...(path ? { path } : {}) },
                )
              if (action === 'remove' || action === 'hide') {
                w.projectsFixture = w.projectsFixture.filter((p: any) => p.id !== id)
                w.fixtureDest = ''
              }
              if (action === 'create') w.projectsFixture.push({ id, name, path, device: args.device })
              if (action === 'rename') w.fixtureName = name
              if (action === 'move') w.fixtureDest = id ?? ''
              return { id }
            }
            if (args.input.op === 'sync') {
              if (args.input.mode === 'enable') w.importHistory = true
              if (args.input.mode === 'disable') w.importHistory = false
              return { enabled: !!w.importHistory, count: w.importHistory ? 3 : 0 }
            }
            const key = 'station.test.' + args.device + args.input.program
            const rows = JSON.parse(localStorage.getItem(key) || '{}')
            if (w.importHistory && w.historyFixture && args.input.op === 'list')
              rows.fixture = {
                id: '1b17b33f-4929-4d27-8e23-0f8e5786bc52',
                imported: true,
                name: w.fixtureName ?? '桌面原生对话',
                created: Date.now(),
                updated: Date.now(),
                sourceProject: w.fixtureDest ?? '43d527ac-1adf-4e5d-a0f3-bd44b1449c31',
                cwd: '/Projects/Example',
              }
            if (args.input.op === 'list')
              return Object.values(rows).sort((a: any, b: any) => a.id.localeCompare(b.id))
            if (args.input.op === 'save' && w.stationError) throw w.stationError
            if (args.input.op === 'save' && w.stationBarrier) await w.stationBarrier
            if (args.input.op === 'save')
              rows[args.input.id] = { ...args.input, created: Date.now(), updated: Date.now() }
            else {
              w.personalDelete = args.input
              delete rows[args.input.id]
            }
            localStorage.setItem(key, JSON.stringify(rows))
            return
          }
          case 'station_open':
            if (w.localPrograms) localStorage.setItem('mock.programs', JSON.stringify(w.localPrograms))
            w.stationUse = args
            return
          case 'check_local_cleanup':
            if (w.keepLocal) throw '这台 Mac 有其他 PaneTide 账号，卸载时会保留本机数据。'
            return
          case 'uninstall_desktop':
            w.uninstallRequest = args
            throw '测试未执行卸载'
          case 'plugin_inventory': {
            if (args.action === 'install' && w.installError) throw new Error(w.installError)
            const localPackages = (w.localPackages ??= JSON.parse(
              sessionStorage.getItem('localPackages') || '{}',
            ))
            const preparing = (w.preparing ??= JSON.parse(
              sessionStorage.getItem('mockPreparing') || '{}',
            ))
            const kind = args.plugin
            if (args.action === 'install') {
              const defaults = {
                browser: '',
                browsers: [] as string[],
                terminalEnabled: kind === 'terminal',
                foreground: false,
                capture: false,
                apps: {},
                sites: {},
              }
              if (kind === 'terminal') localPackages[kind] = defaults
              else {
                if (kind === 'browser' && !w.noDefaultBrowser) {
                  defaults.browser = 'edge'
                  defaults.browsers = ['edge']
                }
                preparing[kind] = defaults
              }
            }
            if (args.action === 'configure')
              (preparing[kind] ? preparing : localPackages)[kind] = structuredClone(args.options)
            if (args.action === 'verify') {
              if (w.verifyError) throw w.verifyError
              if (
                !preparing[kind] ||
                (kind === 'browser'
                  ? !w.browserConnected
                  : w.accessibility === false)
              )
                throw '尚未授权'
              localPackages[kind] = preparing[kind]
              delete preparing[kind]
            }
            if (args.action === 'uninstall') {
              delete localPackages[args.plugin]
              delete preparing[args.plugin]
              w.localOperations = w.localOperations.filter(
                (entry: any) => !entry.tool.startsWith(args.plugin + '_'),
              )
            }
            sessionStorage.setItem('mockPreparing', JSON.stringify(preparing))
            sessionStorage.setItem('localPackages', JSON.stringify(localPackages))
            for (const s of [mainCaps, ...scopedCaps.values()]) {
              s.installed = structuredClone(localPackages)
              if (args.action === 'uninstall') delete s.installed[args.plugin]
            }
            sessionStorage.setItem('mockPlugins', JSON.stringify(mainCaps))
            return {
              ...structuredClone(mainCaps),
              installed: structuredClone(localPackages),
              preparing: structuredClone(preparing),
              online: true,
            }
          }
          case 'plugin_state':
            caps.installed = structuredClone(
              w.localPackages ?? JSON.parse(sessionStorage.getItem('localPackages') || '{}'),
            )
            return structuredClone(caps)
          case 'plugin_connect':
            w.attempts++
            if (w.failConnect) throw '连接中断'
            caps.online = caps.link
            return structuredClone(caps)
          case 'decide':
            w.decisions.push(args)
            return
          case 'control_badge':
            if (args.activate) w.frontApp = args.bundle
            return { name: args.bundle === 'edge' ? 'Edge' : '文本编辑' }
          case 'control_frame':
            ;(w.frameCalls ??= []).push(args.ticket)
            if (w.frameDelay) await w.frameDelay
            return { image: w.previewFrame, text: '[0.45,0.30]' }
          case 'plugin_stop':
            w.stopped.push(args.id)
            return
          case 'terminal_control':
            if (args.action === 'test') (w.verifiedRoutes ??= []).push({ slot, route: args.route })
            return { shell: '/bin/zsh', enabled: true, verified: args.action === 'test' }
          case 'browser_control':
            ;(w.browserReads ??= []).push(args.action)
            if (args.action === 'refresh') return { connected: w.browserConnected ? ['edge'] : [] }
            if (args.action !== 'status' && args.action !== 'refresh') w.browserAction = args.action
            return {
              browsers: ['edge', 'chrome'],
              connected: w.browserConnected ? ['edge'] : [],
              folder: '/test/Browser/PaneTide',
            }
          case 'desktop_control':
            if (args.action !== 'refresh' && args.action !== 'status') w.desktopAction = args.action
            return {
              accessibility: w.accessibility !== false,
              screen: !!w.screenAccess,
              canCapture: true,
              applications: [
                { id: 'com.apple.calculator', name: '计算器', running: true },
                { id: 'com.apple.TextEdit', name: '文本编辑', running: false },
              ],
            }
          case 'plugin:dialog|open':
            return '/tmp/panetide-test-key'
          default:
            throw Error('unhandled ' + cmd)
        }
      },
    }
  })
}

// A new page is local until its first send. Tests of an already established
// channel complete one empty fixture turn through the production submit path.
export async function startChat(page: Page, wait = true) {
  const input = page.locator('.pane.active .new-chat textarea')
  await input.fill('建立测试连接')
  await page.evaluate(() => {
    const w = window as any
    w.bootstrapCount ??= 0
    const previous = w.onInput
    w.onInput = (msg: any, emit: (event: unknown) => void) => {
      if (msg.op === 'send' && msg.text === '建立测试连接') {
        w.onInput = previous
        w.bootstrapCount++
        w.inputs = w.inputs.filter((i: any) => i.requestId !== msg.requestId)
        emit({ type: 'accepted', requestId: msg.requestId })
        emit({ type: 'done', status: 'completed' })
        return true
      }
      return previous?.(msg, emit)
    }
  })
  const count = await page.evaluate(() => (window as any).bootstrapCount)
  await input.press('Enter')
  await page.locator('.pane.active .new-chat').waitFor({ state: 'detached' })
  if (wait) await page.waitForFunction((before) => (window as any).bootstrapCount === before + 1, count)
}
export async function splitLegacy(page: Page, bottom = false) {
  // Use existing PTY history for legacy TUI tests. New Codex chats are structured.
  for (const id of ['chat5', 'chat10', 'chat4', 'chat3', 'chat2', 'chat1']) {
    if (await page.locator('.pane[data-id="' + id + '"]').count()) continue
    const row = page.locator('[data-chat="' + id + '"]').first()
    if (!(await row.isVisible())) continue
    await dockRight(page, row, bottom)
    await page.locator('.pane[data-id="' + id + '"]').waitFor()
    return
  }
  throw Error('no unused native fixture chat')
}
