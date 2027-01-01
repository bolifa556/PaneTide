import { test, expect, type WebSocketRoute } from '@playwright/test'
import { mockIpc } from './ipc'

import { createSocket } from 'node:dgram'
// Minimal RFC 5389 binding response for an isolated loopback STUN fixture.
const local = createSocket('udp4')
test.beforeAll(async () => {
  local.on('message', (data, from) => {
    if (data.length < 20 || data.readUInt16BE() !== 1 || data.readUInt32BE(4) !== 0x2112a442) return
    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(0x101, 0)
    reply.writeUInt16BE(12, 2)
    data.copy(reply, 4, 4, 20)
    reply.writeUInt16BE(0x20, 20)
    reply.writeUInt16BE(8, 22)
    reply.writeUInt16BE(1, 24)
    reply.writeUInt16BE(from.port ^ 0x2112, 26)
    const ip = from.address.split('.').map(Number)
    for (let i = 0; i < 4; i++) reply[i + 28] = ip[i] ^ reply[i + 4]
    local.send(reply, from.port, from.address)
  })
  await new Promise<void>((resolve) => local.bind(0, '127.0.0.1', () => resolve()))
})
test.afterAll(() => local.close())
// Simulate signaling only. ICE, DataChannel, binary transport and ordering run
// in two real browser pages. Never contact a public broker or STUN server.
for (const mode of ['manual', 'automatic', 'reverse'])
  test('cross-network pairing without TURN · ' + mode, async ({ context, page }) => {
    const automatic = mode !== 'manual'
    let reversed = false
    const peers = new Map<string, WebSocketRoute>()
    const seen: string[] = []
    await context.routeWebSocket(/wss:\/\/0\.peerjs\.com\//, (route) => {
      const id = new URL(route.url()).searchParams.get('id')!
      peers.set(id, route)
      seen.push(id)
      route.onClose(() => {
        if (peers.get(id) === route) peers.delete(id)
      })
      route.onMessage((raw) => {
        const data = JSON.parse(raw.toString())
        if (data.type === 'HEARTBEAT') return
        if (data.type === 'OFFER' && id === 'pt1-3124') reversed = true
        if (mode === 'reverse' && !reversed && data.type === 'ANSWER') return
        const remote = peers.get(data.dst)
        if (remote) remote.send(JSON.stringify({ ...data, src: id }))
        else route.send(JSON.stringify({ type: 'EXPIRE', src: data.dst }))
      })
      route.send(JSON.stringify({ type: 'OPEN' }))
    })
    await context.addInitScript((port) => {
      const core = window.RTCPeerConnection
      const w = window as any
      w.ice = []
      w.RTCPeerConnection = class extends core {
        constructor(opts: RTCConfiguration) {
          super({ ...opts, iceServers: [{ urls: 'stun:127.0.0.1:' + port }] })
          this.addEventListener('signalingstatechange', () => {
            if (this.signalingState !== 'closed') w.ice.push(JSON.stringify(opts.iceServers))
          })
        }
      }
    }, local.address().port)
    const other = await context.newPage()
    for (const p of [page, other]) {
      await mockIpc(p)
      await p.goto('/')
      await expect(p.locator('.welcome-add')).toBeVisible()
      await p.evaluate(
        ({ dial, automatic }) => {
          const w = window as any
          w.network = automatic
          w.framesSeen = []
          w.opened = 0
          const original = w.__TAURI_INTERNALS__.invoke
          w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any, options: any) => {
            if (cmd === 'rtc_open') {
              w.opened++
              w.send = (n: number) => {
                const data = new Uint8Array(16384)
                data[0] = 255
                data[16383] = n
                args.data.onmessage(data.buffer)
              }
              return
            }
            if (cmd === 'rtc_data') {
              w.framesSeen.push([args.length, args[0], args[args.length - 1]])
              return
            }
            if (cmd === 'rtc_close') return
            const value = await original(cmd, args, options)
            if (cmd === 'station_snapshot' && w.pairing && (automatic || w.pairing.direct))
              value.direct = [
                { key: 'pair-fixture', mailbox: 'pt1-3124', dial, invitation: true, automatic },
              ]
            return value
          }
        },
        { dial: p === other, automatic },
      )
      await expect(p.locator('.settings-title h1')).toHaveText('设备管理')
      await p.getByText('关联设备', { exact: true }).click()
      await p.getByText('生成配对码').click()
      if (automatic) await expect(p.locator('.pair-direct')).toHaveCount(0)
      else await expect(p.getByText('尝试跨网直连')).toBeVisible()
    }
    if (!automatic) {
      expect(seen).toHaveLength(0)
      await page.getByText('尝试跨网直连').click()
      await expect.poll(() => peers.has('pt1-3124')).toBeTruthy()
      await other.getByText('尝试跨网直连').click()
    }
    for (const p of [page, other]) {
      await expect.poll(() => p.evaluate(() => (window as any).opened), { timeout: 21000 }).toEqual(1)
      const ice = await p.evaluate(() => (window as any).ice.join(','))
      expect(ice).toContain('stun:')
      expect(ice).not.toContain('turn:')
      await p.evaluate(() => {
        for (let i = 0; i < 12; i++) (window as any).send(i)
      })
    }
    for (const p of [page, other]) {
      await expect
        .poll(() => p.evaluate(() => (window as any).framesSeen))
        .toEqual(Array.from({ length: 12 }, (_, i) => [16384, 255, i]))
    }
    if (mode === 'reverse') expect(reversed).toBe(true)
    expect(seen.join(' ')).not.toContain('NRZT')
  })

test('pairing explains automatic mode and offers relay without switching it on', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await expect(page.locator('.welcome-add')).toBeVisible()
  await page.getByText('关联设备', { exact: true }).click()
  await page.getByText('生成配对码').click()
  const line = page.locator('.pair-direct')
  await line.getByLabel('跨网直连说明').hover()
  await expect(page.getByRole('tooltip')).toContainText('在插件管理中启用「网络增强」')
  await page.evaluate(() => {
    const w = window as any
    w.network = true
    Object.assign(w.pairing, { mode: 'join', notice: '公网连接暂不可用', dialFailed: true })
    w.emitPane('station-change', {})
  })
  await expect(page.getByText('公网连接暂不可用')).toHaveCount(0)
  await expect(line).toContainText('当前网络可能限制直连')
  if (process.env.PT_REVIEW)
    await page.screenshot({ path: process.env.PT_REVIEW + '/pair-' + test.info().project.name + '.png' })
  await line.getByText('尝试中继服务').click()
  await expect(page.locator('.plugin-detail h1')).toHaveText('网络增强')
  expect(await page.evaluate(() => Boolean((window as any).publicRelay || (window as any).relay))).toBe(
    false,
  )
})
