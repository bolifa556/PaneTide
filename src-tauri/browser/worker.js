import { pageAction } from './page.js'

const host = 'dev.panetide.browser'
const product = /Edg\//.test(navigator.userAgent) ? 'edge' : 'chrome'
const state = { tabs: {}, current: {}, shared: null }
const ready = chrome.storage.session.get('bindings').then((x) => Object.assign(state, x.bindings))
const save = () => chrome.storage.session.set({ bindings: state })
const busy = new Map()
let port = null,
  connected = false
const cancelled = new Set()
const delay = (ms) => new Promise((done) => setTimeout(done, ms))
function fail(error) {
  throw new Error(error)
}
function isWeb(origin) {
  try {
    const u = new URL(origin)
    return (
      !u.username &&
      !u.password &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && u.hostname === '127.0.0.1'))
    )
  } catch {
    return false
  }
}
function badge(tabId, text) {
  chrome.action
    .setBadgeBackgroundColor({ tabId, color: text === '!' ? '#cc7632' : '#198872' })
    .catch(() => {})
  chrome.action.setBadgeText({ tabId, text }).catch(() => {})
}
async function cancelTab(tabId, release = false) {
  const id = busy.get(Number(tabId))
  if (!id && !release) return
  if (id) {
    cancelled.add(id)
    setTimeout(() => cancelled.delete(id), 30000)
  }
  await chrome.scripting
    .executeScript({
      target: { tabId: Number(tabId) },
      func: (token, clear) => {
        if (token) globalThis.__paneStop = token
        const page = globalThis.__paneDeviceSnapshot
        if (!clear || !page) return
        page.invalidate?.()
        clearTimeout(page.upload?.timer)
        delete page.upload
        page.refs.clear()
        page.lines = []
        delete globalThis.__paneDeviceSnapshot
      },
      args: [id || null, release],
    })
    .catch(() => {})
}
async function drop(id) {
  const key = state.tabs[id]?.key
  if (key && state.current[key] === Number(id)) delete state.current[key]
  if (state.shared?.id === Number(id)) state.shared = null
  delete state.tabs[id]
  badge(Number(id), '')
  await Promise.all([save(), cancelTab(id, true)])
}
async function clear() {
  const ids = new Set([...busy.keys(), ...Object.keys(state.tabs).map(Number)])
  if (state.shared) ids.add(state.shared.id)
  for (const id of Object.keys(state.tabs)) badge(Number(id), '')
  if (state.shared) badge(state.shared.id, '')
  Object.assign(state, { tabs: {}, current: {}, shared: null })
  await Promise.all([save(), ...[...ids].map((id) => cancelTab(id, true))])
}
chrome.tabs.onRemoved.addListener(async (id) => {
  await ready
  if (state.tabs[id] || state.shared?.id === id) await drop(id)
})
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (!change.url) return
  await ready
  const binding = state.tabs[tabId] || (state.shared?.id === tabId ? state.shared : null)
  if (binding && new URL(change.url).origin !== binding.origin) await drop(tabId)
})

async function inspect(tabId, binding) {
  const tab = await chrome.tabs.get(tabId)
  if (!tab.url || new URL(tab.url).origin !== binding.origin || tab.incognito) {
    await drop(tabId)
    fail('网页权限已变更，请在对应标签页重新共享')
  }
  if (binding.paused) fail('网页已暂停，请在浏览器中处理并点击继续')
  return tab
}
async function page(tabId, args) {
  const list = await chrome.scripting.executeScript({
    target: { tabId },
    func: pageAction,
    args: [args],
  })
  const reply = list[0]?.result
  if (!reply) fail('页面未响应，请检查标签页')
  if (reply.handoff) {
    if (state.tabs[tabId]) state.tabs[tabId].paused = true
    badge(tabId, '!')
    await save()
  }
  if (reply.error) fail(reply.error)
  return reply
}
async function screenshot(tab, binding, request) {
  const confirmActive = async () => {
    const current = await inspect(tab.id, binding)
    if (!current.active || current.windowId !== tab.windowId) fail('请先切换到共享标签页')
    return page(tab.id, request)
  }
  const size = await confirmActive()
  const frame = await chrome.tabs
    .captureVisibleTab(tab.windowId, { format: 'png' })
    .catch(() => fail('请切换到目标网页并点击 PaneTide 扩展授权截图'))
  const after = await confirmActive()
  if (after.doc !== size.doc || after.width !== size.width || after.height !== size.height)
    fail('窗口已变化，请重新确认')
  const bitmap = await createImageBitmap(await (await fetch(frame)).blob())
  try {
    const values = request.args.region?.split(',').map(Number) ?? [0, 0, size.width, size.height]
    const [x, y, w, h] = values
    if (
      values.length !== 4 ||
      !values.every(Number.isInteger) ||
      x < 0 ||
      y < 0 ||
      w < 1 ||
      h < 1 ||
      x + w > size.width ||
      y + h > size.height
    )
      fail('截图区域超出网页')
    const scale = Math.min(1, (request.preview?720:1280) / Math.max(w, h))
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(w * scale)),
      Math.max(1, Math.round(h * scale)),
    )
    const dx = bitmap.width / size.width,
      dy = bitmap.height / size.height
    canvas
      .getContext('2d')
      .drawImage(bitmap, x * dx, y * dy, w * dx, h * dy, 0, 0, canvas.width, canvas.height)
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: request.preview?0.68:0.75 })
    if (blob.size > 540000) fail('截图过大，请选择较小的区域')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let data = ''
    for (let i = 0; i < bytes.length; i += 8192)
      data += String.fromCharCode(...bytes.subarray(i, i + 8192))
    const pos=request.preview&&request.pointer
    const pointer=pos&&pos[2]===after.width&&pos[3]===after.height&&pos[4]===after.scrollX&&pos[5]===after.scrollY ? pos.slice(0,2):undefined
    return { text: canvas.width + ' × ' + canvas.height, image: btoa(data),pointer }
  } finally {
    bitmap.close()
  }
}
function list(key) {
  return (
    Object.entries(state.tabs)
      .filter(([, b]) => b.key === key)
      .map(
        ([id, t]) =>
          (Number(id) === state.current[key] ? '* ' : '') +
          id +
          ' ' +
          t.origin +
          (t.paused ? ' 暂停' : ''),
      )
      .join('\n') || '没有共享标签页'
  )
}
async function openTab(message) {
  const { key, args } = message
  if (!isWeb(args.url)) fail('网址不受支持')
  const origin = new URL(args.url).origin
  const grant = await chrome.permissions.contains({
    origins: [origin.startsWith('http:') ? 'http://127.0.0.1/*' : origin + '/*'],
  })
  if (!grant && !message.userApproved) fail('请在此站点点击 PaneTide 扩展，允许后台工作')
  if (Object.keys(state.tabs).length >= 32) fail('请先释放不再使用的标签页')
  const tab = await chrome.tabs.create({ active: false, url: args.url })
  if (cancelled.has(message.id)) fail('已停止，保留已打开的标签页')
  state.tabs[tab.id] = { key, origin, created: true }
  state.current[key] = tab.id
  const other = Object.entries(state.tabs).find(
    ([id, t]) => t.key === key && t.created && Number(id) !== tab.id,
  )
  let groupId
  if (other) {
    const sibling = await chrome.tabs.get(Number(other[0])).catch(() => null)
    if (sibling?.windowId === tab.windowId && sibling.groupId >= 0 && sibling.groupId === other[1].group)
      groupId = sibling.groupId
  }
  try {
    const group = await chrome.tabs.group({ tabIds: [tab.id], groupId })
    if (groupId === undefined)
      await chrome.tabGroups.update(group, { title: 'PaneTide · ' + key.slice(0, 5), color: 'cyan' })
    if (state.tabs[tab.id]) state.tabs[tab.id].group = group
  } catch {
    /* Group appearance never changes authorization. */
  }
  badge(tab.id, 'PT')
  await save()
  if (!grant)
    return { text: '已在后台打开 ' + origin + '。请切换到该网页并点击扩展授予访问权限，再读取网页。' }
  for (let i = 0; i < 34; i++) {
    if (cancelled.has(message.id) || state.tabs[tab.id]?.key !== key) fail('该网页已停止共享')
    const snapshot = await chrome.tabs.get(tab.id)
    if (snapshot.status === 'complete' && snapshot.url && new URL(snapshot.url).origin === origin) break
    await delay(100)
  }
  return { text: '已在后台打开 ' + origin + ' · ' + tab.id }
}
let lastPreview=0
async function route(message) {
  await ready
  const { op, key, args, stage, expected, id } = message
  if (op === 'release_all') {
    await clear()
    return { text: '已停止共享' }
  }
  if (op === 'browser_tabs') return { text: list(key) }
  if (op === 'browser_open') {
    if (stage === 'plan') return { origin: new URL(args.url).origin }
    if (expected && expected.origin !== new URL(args.url).origin) fail('网址已变化')
    return openTab(message)
  }
  const attach = op === 'browser_attach'
  const tabId = attach
    ? state.shared?.id
    : op === 'browser_select'
      ? Number(args.tab)
      : state.current[key]
  const binding = attach ? state.shared : state.tabs[tabId]
  if (!tabId || !binding || (!attach && binding.key !== key))
    fail('请先在浏览器扩展中共享页面，再使用 browser_attach')
  if (attach && state.tabs[tabId]?.key && state.tabs[tabId].key !== key)
    fail('这个标签页正由其他对话使用')
  if (expected && (expected.tab !== tabId || expected.origin !== binding.origin))
    fail('目标已变更，请重新确认')
  if (op === 'browser_release') {
    if (stage !== 'plan') await drop(tabId)
    return { text: '已释放标签页', origin: binding.origin, tab: tabId }
  }
  if (['browser_back', 'browser_forward', 'browser_close'].includes(op) && !binding.created)
    fail('只能操作本次任务新建的标签页')
  const tab = await inspect(tabId, binding)
  if (busy.has(tabId)) fail('此页面有未完成的操作')
  // A passive preview must never block a real operation or switch a tab.
  if(stage==='preview'){
    if(op!=='browser_capture'||!expected?.doc||binding.paused||Date.now()-lastPreview<980)fail('暂不预览')
    lastPreview=Date.now()
    const result=await screenshot(tab,binding,{op,args:{},id,preview:true,origin:binding.origin,expected:expected.doc,pointer:expected.pointer})
    if(cancelled.has(id)||state.current[key]!==tabId||state.tabs[tabId]!==binding||binding.paused)fail('页面已变化')
    return result
  }
  busy.set(tabId, id)
  try {
    const request = {
      op,
      args,
      origin: binding.origin,
      expected: expected?.doc,
      id,
      action: op,
      upload: message.upload,
      approved: message.userApproved === true,
    }
    if (stage === 'plan') {
      const probe = await page(tabId, { ...request, op: 'probe' })
      return {
        ...probe,
        cardVersion:1,
        origin: binding.origin,
        tab: tabId,
        shared: attach || binding.created === false,
      }
    }
    if (cancelled.has(id) || (attach ? state.shared : state.tabs[tabId]) !== binding)
      fail('页面已停止共享')
    if (attach || op === 'browser_select') {
      await page(tabId, { ...request, op: 'probe' })
      if (cancelled.has(id) || (attach ? state.shared : state.tabs[tabId]) !== binding)
        fail('页面已变化')
      if (attach) {
        state.tabs[tabId] = { key, origin: binding.origin, created: false }
        state.shared = null
        badge(tabId, 'PT')
      }
      state.current[key] = tabId
      await save()
      return { text: binding.origin + ' · ' + tabId }
    }
    if (['browser_back', 'browser_forward', 'browser_reload', 'browser_close'].includes(op)) {
      if (!expected?.doc || !message.userApproved) fail('请先确认本次标签页操作')
      await page(tabId, { ...request, op: 'probe' })
      if (cancelled.has(id) || state.tabs[tabId] !== binding) fail('页面已停止共享')
      if (op === 'browser_close') {
        busy.delete(tabId)
        await chrome.tabs.remove(tabId)
        if (state.tabs[tabId]) await drop(tabId)
        return { text: '已关闭本次任务的标签页' }
      }
      if (op === 'browser_reload') await chrome.tabs.reload(tabId)
      else if (op === 'browser_back') await chrome.tabs.goBack(tabId)
      else await chrome.tabs.goForward(tabId)
      return { text: '已请求页面跳转，请重新读取。若跨站跳转，需要重新共享。' }
    }
    const result =
      op === 'browser_capture' ? await screenshot(tab, binding, request) : await page(tabId, request)
    if (state.tabs[tabId] !== binding || cancelled.has(id)) fail('标签页已变更，请检查结果，勿重复操作')
    return result
  } finally {
    busy.delete(tabId)
  }
}

let retry
function connect(canRetry = true) {
  if (port) return
  clearTimeout(retry)
  const p = chrome.runtime.connectNative(host)
  port = p
  p.onDisconnect.addListener(async () => {
    void chrome.runtime.lastError
    if (p !== port) return
    const interrupted = connected
    connected = false
    port = null
    await Promise.all([...busy.keys()].map((id) => cancelTab(id)))
    // One bounded retry on a broken working connection. A closed app or
    // a missing native host must never be launched on a repeating timer.
    if (interrupted && canRetry && !port) retry = setTimeout(() => void reconnect(false), 1200)
  })
  p.onMessage.addListener(async (message) => {
    if (port !== p) return
    if (message.suspend || message.revoke) {
      clearTimeout(retry)
      connected = false
      port = null
      p.disconnect()
      if (message.revoke) await chrome.storage.local.remove('linked')
      await clear()
      return
    }
    if (message.welcome) {
      await ready
      if (message.epoch && message.epoch !== state.epoch) {
        await clear()
        state.epoch = message.epoch
        await save()
      }
      if (port === p) connected = true
      return
    }
    if (message.cancel) {
      for (const [tabId, running] of busy) if (running === message.cancel) await cancelTab(tabId)
      cancelled.add(message.cancel)
      setTimeout(() => cancelled.delete(message.cancel), 30000)
      return
    }
    canRetry = true
    let reply
    try {
      reply = { ok: true, ...(await route(message)) }
    } catch (e) {
      reply = { ok: false, error: String(e.message || '操作未完成').slice(0, 180) }
    }
    if (port === p) p.postMessage({ id: message.id, ...reply })
  })
  p.postMessage({ browser: product, version: chrome.runtime.getManifest().version })
}
async function reconnect(canRetry = true) {
  if (!port && (await chrome.storage.local.get('linked')).linked) connect(canRetry)
}
chrome.runtime.onStartup.addListener(() => void reconnect())
async function popup(msg) {
  await ready
  const id = msg.id
  if (msg.type === 'open') await reconnect()
  if (msg.type === 'stop') await drop(id)
  if (msg.type === 'resume' && state.tabs[id]) {
    state.tabs[id].paused = false
    badge(id, 'PT')
    await save()
  }
  if (msg.type === 'unlink') {
    await clear()
    await chrome.storage.local.remove('linked')
    clearTimeout(retry)
    port?.disconnect()
    port = null
    connected = false
  }
  if (msg.type === 'connect' || msg.type === 'share') {
    if (msg.type === 'share') {
      const tab = await chrome.tabs.get(id)
      if (!tab.active || !isWeb(tab.url) || tab.incognito) fail('请选择普通网页')
      if (state.tabs[id]) fail('此网页已被占用，请先停止共享')
      if (state.shared) await drop(state.shared.id)
      state.shared = { id, origin: new URL(tab.url).origin }
      badge(id, '…')
      await save()
    }
    await chrome.storage.local.set({ linked: true })
    connect()
  }
  return {
    connected,
    connecting: !!port && !connected,
    linked: !!(await chrome.storage.local.get('linked')).linked,
    shared: !!state.tabs[id] || state.shared?.id === id,
    paused: state.tabs[id]?.paused || false,
  }
}
chrome.runtime.onMessage.addListener((msg, sender, send) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false
  popup(msg).then(send, (e) => send({ error: e.message }))
  return true
})
void reconnect()
