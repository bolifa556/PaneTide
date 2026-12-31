// Disposable integration fixture. The production manifest never has a
// pre-granted site. Only the temporary copy receives the local HTTP test grant.
import { chromium } from 'playwright'
import { createServer as http } from 'node:http'
import { createServer as unix } from 'node:net'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, mkdir, readFile, cp, rm, access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const native = process.env.PANETIDE_QA_BROWSER_EXE
const linux = process.platform === 'linux'
if (!native || (!linux && process.platform !== 'darwin'))
  throw Error('Set PANETIDE_QA_BROWSER_EXE to the desktop test build')
await access(native)
const source = resolve('src-tauri/browser')
const extension = 'chrome-extension://chiijkgnjacmdncdokgadpepkkpelcmj/'
const web = http((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' })
  res.end(
    '<title>PaneTide fixture</title><h1>项目清单</h1><p>可读摘要</p><input type="search" aria-label="搜索"><button onclick="document.querySelector(\'p\').textContent=\'找到目标\'">查找</button><button id="old">旧按钮</button><p>token: MUST_NOT_LEAK</p><div style="height:200vh"></div>',
  )
})
web.listen(0, '127.0.0.1')
await once(web, 'listening')
const url = 'http://127.0.0.1:' + web.address().port + '/'
async function test(channel) {
  const base = await mkdtemp(linux ? '/tmp/panetide-browser-' : '/private/tmp/panetide-browser-')
  const app = unix()
  let context, peer, product
  const requests = new Map()
  function frame(data) {
    const body = Buffer.from(JSON.stringify(data)),
      len = Buffer.alloc(4)
    len.writeUInt32LE(body.length)
    peer.write(Buffer.concat([len, body]))
  }
  app.on('connection', (c) => {
    let buffer = Buffer.alloc(0)
    c.on('data', (bytes) => {
      buffer = Buffer.concat([buffer, bytes])

      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE() + 4) {
        const size = buffer.readUInt32LE()
        const data = JSON.parse(buffer.subarray(4, 4 + size))
        buffer = buffer.subarray(4 + size)
        if (data.browser) {
          peer = c
          product = data.browser
          frame({ welcome: true })
        } else requests.get(data.id)?.(data)
      }
    })
  })
  const call = (key, op, args = {}, stage = 'run', expected = null, extra = {}) =>
    new Promise((ok, bad) => {
      const id = randomUUID()
      const timer = setTimeout(() => bad(Error('Timeout ' + op)), 9000)
      requests.set(id, (out) => {
        clearTimeout(timer)
        requests.delete(id)
        ok(out)
      })
      frame({ key, op, args, id, stage, expected, ...extra })
    })
  const action = async (key, op, args = {}) => {
    const probe = await call(key, op, args, 'plan')
    assert(probe.ok, op + ' plan ' + JSON.stringify(probe))
    const reply = await call(key, op, args, 'run', probe)
    assert(reply.ok, op + ' run ' + JSON.stringify(reply))
    return reply
  }
  try {
    const profile = join(base, 'profile')
    const ext = join(base, 'ext')
    const prefix = join(base, 'Library/Application Support')
    await cp(source, ext, { recursive: true })
    const manifest = JSON.parse(await readFile(join(ext, 'manifest.json'), 'utf8'))
    assert(
      !manifest.permissions.includes('debugger') &&
        !manifest.permissions.includes('cookies') &&
        !manifest.permissions.includes('alarms') &&
        !manifest.host_permissions,
    )
    manifest.host_permissions = ['http://127.0.0.1/*']
    await writeFile(join(ext, 'manifest.json'), JSON.stringify(manifest))
    for (const path of [
      profile,
      ...(linux
        ? ['google-chrome', 'google-chrome-for-testing', 'chromium'].map((v) => join(base, '.config', v))
        : []),
      join(prefix, 'Microsoft Edge'),
      join(prefix, 'Google/Chrome'),
      join(prefix, 'Chromium'),
      join(prefix, 'Google/Chrome for Testing'),
    ]) {
      const dir = join(path, 'NativeMessagingHosts')
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, 'dev.panetide.browser.json'),
        JSON.stringify({
          name: 'dev.panetide.browser',
          description: 'PaneTide disposable QA',
          type: 'stdio',
          path: native,
          allowed_origins: [extension],
        }),
      )
    }
    const local = linux ? join(base, '.panetide/desktop') : base
    if (linux) await mkdir(local, { recursive: true, mode: 0o700 })
    app.listen(join(local, 'browser.sock'))
    await once(app, 'listening')
    context = await chromium.launchPersistentContext(profile, {
      channel,
      executablePath: linux ? process.env.PANETIDE_QA_CHROME : undefined,
      headless: true,
      env: {
        ...process.env,
        HOME: base,
        PANETIDE_QA_BROWSER: base,
        ...(linux ? { XDG_CONFIG_HOME: join(base, '.config') } : {}),
      },
      args: [
        '--enable-unsafe-extension-debugging',
        '--disable-background-networking',
        '--no-first-run',
        '--disable-extensions-except=' + ext,
        '--load-extension=' + ext,
      ],
      viewport: { width: 940, height: 680 },
      colorScheme: channel === 'msedge' ? 'dark' : 'light',
    })
    context.setDefaultTimeout(5500)
    const worker =
      context.serviceWorkers().find((w) => w.url().startsWith(extension)) ||
      (await context.waitForEvent('serviceworker', { predicate: (w) => w.url().startsWith(extension) }))
    worker.on('console', (msg) => console.log('extension:', msg.text().slice(0, 200)))
    const page = context.pages()[0] || (await context.newPage())
    const panel = await context.newPage()
    panel.on('pageerror', (e) => console.log('panel', e.message))
    await page.goto(url)
    await page.bringToFront()
    await panel.goto(extension + 'popup.html')
    const snap = async (file) => {
      if (process.env.PANETIDE_TEST_SHOTS)
        await panel
          .locator('body')
          .screenshot({ path: join(process.env.PANETIDE_TEST_SHOTS, channel + '-' + file + '.png') })
    }
    await panel.waitForFunction(() => !document.querySelector('#main').disabled)
    await snap('start')
    await panel.evaluate(() => document.querySelector('#main').click())
    for (let i = 0; i < 120 && !peer; i++) await sleep(100)
    if (!peer) {
      const err = await panel.locator('body').innerText()
      throw Error('Native connection missing ' + err)
    }
    assert.equal(product, channel === 'msedge' ? 'edge' : 'chrome')
    await panel.waitForFunction(() => document.querySelector('#main').textContent === '共享当前标签页')
    await snap('link')
    await panel.evaluate(() => document.querySelector('#main').click())
    await panel.waitForFunction(() => document.querySelector('#main').textContent === '停止共享')
    await snap('shared')
    const a = 'aaaaa',
      b = 'bbbbb'
    await action(a, 'browser_attach')
    const read = await action(a, 'browser_read')
    assert(read.text.includes('项目清单') && !read.text.includes('MUST_NOT_LEAK'), read.text)
    const ref = (text) =>
      read.text
        .split('\n')
        .find((l) => l.includes(text))
        ?.split(' ')[0]
    assert.equal((await call(b, 'browser_read', {}, 'plan')).ok, false)
    await action(a, 'browser_fill', { ref: ref('搜索'), text: 'PaneTide' })
    assert.equal(await page.locator('input').inputValue(), 'PaneTide')
    const delta = await action(a, 'browser_click', { ref: ref('查找') })
    assert(delta.text.includes('找到目标') && !delta.text.includes('项目清单'), delta.text)
    await page.evaluate(() => {
      document.querySelector('#old').textContent = '新按钮'
    })
    assert.equal((await call(a, 'browser_click', { ref: ref('旧按钮') }, 'plan')).ok, false)
    await action(b, 'browser_open', { url: url + 'b' })
    await action(b, 'browser_open', { url: url + 'c' })
    const tabs = await call(b, 'browser_tabs')
    assert.equal(tabs.text.split('\n').length, 2)
    const groups = await worker.evaluate(async () =>
      (await chrome.tabGroups.query({})).map((g) => g.title),
    )
    assert(
      groups.some((g) => g.includes('bbbbb')),
      JSON.stringify(groups),
    )
    const active = await worker.evaluate(
      async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id,
    )
    assert((await call(a, 'browser_tabs')).text.includes(String(active)))
    assert(!(await call(b, 'browser_select', { tab: String(active) }, 'plan')).ok)
    const prior = await call(a, 'browser_read', {}, 'plan')
    assert(!(await call(a, 'browser_capture', {}, 'preview', prior)).ok)
    const fail = await call(a, 'browser_capture', { region: '0,0,120,80' })
    assert(!fail.ok)
    await page.fill('input', '')
    const browserControl = await context.browser().newBrowserCDPSession()
    const { targetInfos } = await browserControl.send('Target.getTargets', { filter: [{ type: 'tab' }] })
    const targetInfo = targetInfos.find((t) => t.url === url)
    assert(targetInfo, JSON.stringify(targetInfos).slice(0, 450))
    await browserControl
      .send('Extensions.triggerAction', {
        targetId: targetInfo.targetId,
        id: new URL(extension).hostname,
      })
      .catch((e) => console.log('Action', e.message))
    await sleep(400)
    const capture = await call(a, 'browser_capture', { region: '0,0,120,80' })
    console.log('Capture:', capture.ok ? capture.text : capture.error)
    assert(capture.ok, capture.error)
    {
      assert.equal(capture.text, '120 × 80')
      assert(capture.image.startsWith('/9j/'))
    }
    await sleep(1100)
    assert(
      !(await call(a, 'browser_capture', {}, 'preview', prior)).ok,
      'secret-looking content must stop passive previews',
    )
    await page.evaluate(() => {
      document.querySelectorAll('p')[1].remove()
    })
    await sleep(1100)
    const refresh = await action(a, 'browser_read')
    const clickRef = refresh.text
      .split('\n')
      .find((line) => line.includes('查找'))
      ?.split(' ')[0]
    const target = await call(a, 'browser_click', { ref: clickRef }, 'plan')
    assert(target.pointer?.length === 6, 'target position is based on a live visible control')
    const preview = await call(a, 'browser_capture', {}, 'preview', target)
    assert(preview.ok && preview.image.startsWith('/9j/'), preview.error)
    assert(Math.max(...preview.text.split(' × ').map(Number)) <= 720)
    assert.deepEqual(preview.pointer, target.pointer.slice(0, 2))
    assert(!(await call(b, 'browser_capture', {}, 'preview', target)).ok)
    assert(!(await call(a, 'browser_capture', {}, 'preview', { ...target, doc: 'stale' })).ok)
    await page.evaluate(() => {
      const input = document.createElement('input')
      input.type = 'password'
      input.value = 'DO_NOT_LEAK'
      document.body.prepend(input)
    })
    const stopped = await call(a, 'browser_read', {}, 'plan')
    assert(!stopped.ok && !JSON.stringify(stopped).includes('DO_NOT_LEAK'))
    assert(!(await call(a, 'browser_read', {}, 'plan')).ok)
    await page.evaluate(() => document.querySelector('input[type=password]').remove())
    await panel.reload()
    await panel.waitForFunction(() => document.querySelector('#main').textContent === '已处理，继续')
    await snap('paused')
    await panel.evaluate(() => document.querySelector('#main').click())
    await panel.waitForFunction(() => document.querySelector('#main').textContent === '停止共享')
    await action(a, 'browser_read')
    await page.evaluate(() => {
      document.querySelector('input').onkeydown = (e) => (document.body.dataset.pressed = e.key)
      document.querySelector('button').onmouseover = () => (document.body.dataset.hovered = 'ok')
      const box = document.createElement('section')
      box.innerHTML =
        '<select aria-label="城市"><option>北京</option><option>上海</option></select><input type="file" aria-label="上传资料"><a download="sample.txt" href="/sample.txt">下载资料</a>'
      document.body.prepend(box)
    })
    const controls = await action(a, 'browser_read')
    const idOf = (label) =>
      controls.text
        .split('\n')
        .find((s) => s.includes(label))
        ?.split(' ')[0]
    assert(controls.text.includes('北京') && controls.text.includes('上海'), controls.text)
    await action(a, 'browser_choose', { ref: idOf('城市'), label: '上海' })
    assert.equal(await page.locator('select').inputValue(), '上海')
    await action(a, 'browser_key', { ref: idOf('搜索'), key: 'ArrowDown' })
    assert.equal(await page.locator('body').getAttribute('data-pressed'), 'ArrowDown')
    await action(a, 'browser_hover', { ref: idOf('查找') })
    assert.equal(await page.locator('body').getAttribute('data-hovered'), 'ok')
    const field = { ref: idOf('上传资料') }
    const plan = await call(a, 'browser_upload', field, 'plan')
    assert(plan.ok, JSON.stringify(plan))
    assert(!(await call(a, 'browser_upload', field, 'run', plan)).ok)
    assert(!(await call(a, 'browser_click', field, 'run', plan)).ok)
    const payload = Buffer.alloc(715000, 113)
    const transfer = randomUUID()
    for (const offset of [0, 524288]) {
      const chunk = payload.subarray(offset, offset + 524288)
      const reply = await call(a, 'browser_upload', field, 'run', plan, {
        userApproved: true,
        upload: {
          id: transfer,
          size: payload.length,
          start: offset === 0,
          offset,
          done: offset > 0,
          name: 'demo.txt',
          content: chunk.toString('base64'),
        },
      })
      assert(reply.ok, JSON.stringify(reply))
    }
    assert.equal(
      await page.locator('input[type=file]').evaluate((el) => el.files[0].size),
      payload.length,
    )
    const where = { ref: idOf('下载资料') }
    const downloadPlan = await call(a, 'browser_download', where, 'plan')
    assert(downloadPlan.ok, JSON.stringify(downloadPlan))
    const downloaded = page.waitForEvent('download')
    const res = await call(a, 'browser_download', where, 'run', downloadPlan, { userApproved: true })
    assert(res.ok, JSON.stringify(res))
    assert.equal((await downloaded).suggestedFilename(), 'sample.txt')
    assert(!(await call(a, 'browser_close', {}, 'plan')).ok)
    const found = await action(a, 'browser_find', { text: '城市' })
    assert(found.text.includes('城市') && !found.text.includes('搜索'))
    const wait = action(a, 'browser_wait', { text: '等待成功', timeout: '3800' })
    await sleep(220)
    await page.evaluate(() => (document.querySelector('p').textContent = '等待成功'))
    assert((await wait).text.includes('等待成功'))
    const timeout = await call(a, 'browser_wait', { text: '不存在', timeout: '190' })
    assert(!timeout.ok)
    const task = context.pages().find((p) => p.url() === url + 'c')
    assert(task)
    const navigate = async (op) => {
      const probe = await call(b, op, {}, 'plan')
      assert(probe.ok, JSON.stringify(probe))
      const done = await call(b, op, {}, 'run', probe, { userApproved: true })
      assert(done.ok, JSON.stringify(done))
    }
    await task.goto(url + 'page')
    await navigate('browser_back')
    await task.waitForURL(url + 'c')
    await navigate('browser_forward')
    await task.waitForURL(url + 'page')
    const loaded = task.waitForEvent('load')
    await navigate('browser_reload')
    await loaded
    await navigate('browser_close')
    assert.equal((await call(b, 'browser_tabs')).text.split('\n').length, 1)
    console.log(
      channel,
      'PASS find, wait, hover, key, choice, scoped upload + download, back/forward/reload/close',
    )
    const beforeDisconnect = peer
    peer.end()
    for (let i = 0; i < 50 && peer === beforeDisconnect; i++) await sleep(100)
    assert.notEqual(peer, beforeDisconnect)
    await panel.reload()
    await panel.waitForFunction(() => document.querySelector('#main').textContent === '停止共享')
    assert.notEqual(peer, beforeDisconnect)
    await action(a, 'browser_read')
    await action(a, 'browser_release')
    assert(!(await call(a, 'browser_read', {}, 'plan')).ok)
    assert(!page.isClosed())
    await call(b, 'release_all')
    assert(!(await call(b, 'browser_read', {}, 'plan')).ok)
    const original = peer
    frame({ suspend: true })
    await sleep(1600)
    assert.equal(peer, original)
    assert.equal((await worker.evaluate(() => chrome.storage.local.get('linked'))).linked, true)
    await panel.reload()
    await panel.waitForFunction(() => document.querySelector('#status').textContent === '已连接')
    assert.notEqual(peer, original)
    frame({ revoke: true })
    await sleep(300)
    assert(!(await worker.evaluate(() => chrome.storage.local.get('linked'))).linked)
    await panel.reload()
    await panel.waitForFunction(() => document.querySelector('#status').textContent === '未连接')
    console.log(
      channel,
      'PASS native messaging · attach · read · fill · click · change detection · two conversations · background group · paused verification · crop · reconnect · release · suspend · revoke',
    )
  } finally {
    if (context) await context.close()
    peer?.destroy()
    app.close()
    await rm(base, { force: true, recursive: true })
  }
}
try {
  for (const channel of linux ? ['chromium'] : ['msedge', 'chromium']) await test(channel)
} finally {
  web.close()
}
