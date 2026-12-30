import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mockIpc, startChat } from './ipc'

// Opt-in. Compare the released build and the current one with identical
// viewports, input, decode and scrolling. Report only private test renderers.
test('long image transcript allocation and release', async ({ page, browser, browserName }) => {
  test.skip(process.platform !== 'darwin' || !process.env.PT_IMAGE_AUDIT)
  test.setTimeout(90000)
  const log = browserName === 'chromium' ? await page.context().newCDPSession(page) : undefined
  const system = log ? await browser.newBrowserCDPSession() : undefined
  const measure = async () => {
    if (!log || !system) {
      // Run alone with --workers=1. Never attribute another browser's web process.
      const rows = execFileSync('ps', ['-Ae', '-o', 'rss=,comm='], { encoding: 'utf8' })
        .split('\n')
        .filter((v) => /ms-playwright\/webkit-.*WebContent\.Development$/.test(v))
      if (rows.length !== 1) throw Error('Need a single private Playwright WebKit renderer')
      return {
        rssKiB: parseInt(rows[0].trim()),
        urls: await page.evaluate(() => (window as any).urlCount()),
      }
    }
    await log.send('HeapProfiler.collectGarbage')
    const { usedSize, backingStorageSize } = await log.send('Runtime.getHeapUsage')
    const { processInfo } = await system.send('SystemInfo.getProcessInfo')
    const pids = processInfo.filter((p) => p.type === 'renderer').map((p) => p.id)
    const rss = pids.reduce(
      (n, pid) =>
        n + Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })),
      0,
    )
    return {
      rssKiB: rss,
      heap: usedSize,
      buffers: backingStorageSize,
      urls: await page.evaluate(() => (window as any).urlCount()),
    }
  }
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any,
      urls = new Set<string>()
    const create = URL.createObjectURL.bind(URL),
      drop = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = (file) => {
      const k = create(file)
      urls.add(k)
      return k
    }
    URL.revokeObjectURL = (k) => {
      urls.delete(k)
      drop(k)
    }
    w.urlCount = () => urls.size
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 420
    const ctx = canvas.getContext('2d')!
    ctx.font = 'bold 52px sans-serif'
    w.pictures = {}
    for (let i = 0; i < 90; i++) {
      ctx.fillStyle = 'hsl(' + i * 3 + ' 60% 40%)'
      ctx.fillRect(0, 0, 640, 420)
      ctx.fillStyle = 'white'
      ctx.fillText('PaneTide  ' + i, 32, 224)
      w.pictures['qa' + i] = canvas.toDataURL('image/png').split(',')[1]
    }
  })
  const before = await measure()
  await page.evaluate(() => {
    const w = window as any
    for (let i = 0; i < 90; i++)
      w.emitChat({
        type: 'item',
        kind: 'userMessage',
        id: 'qa' + i,
        turnId: 't' + i,
        text: '图片 ' + i,
        images: [{ id: 'qa' + i, name: 'qa' + i + '.png' }],
      })
  })
  const logArea = page.locator('.thread-main .thread-log')
  await expect(logArea.locator('.pt-thumbnail')).toHaveCount(90)
  const travel = async () => {
    for (let i = 0; i <= 18; i++) {
      await logArea.evaluate((el, i) => {
        el.scrollTop = (1 - i / 18) * (el.scrollHeight - el.clientHeight)
      }, i)
      await page.waitForTimeout(165)
    }
    await expect(logArea.locator('.pt-thumbnail :is(img,canvas:not([hidden]))').first()).toBeVisible()
    await page.waitForTimeout(990)
  }
  await travel()
  const first = await measure()
  await travel()
  const second = await measure()
  const later = []
  for (let i = 2; i < Number(process.env.PT_IMAGE_ROUNDS || 2); i++) {
    await travel()
    later.push(await measure())
  }
  const reads = await page.evaluate(() => (window as any).imageReads.length)
  await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
  await page.evaluate(() => window.dispatchEvent(new Event('panetide:memory-pressure')))
  await expect(logArea.locator('.pt-thumbnail')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).urlCount())).toBe(0)
  const parked = await measure()
  expect(await page.evaluate(() => (window as any).imageReads.length)).toBe(reads)
  await page.keyboard.press('Escape')
  await expect(logArea.locator('.pt-thumbnail')).toHaveCount(90)
  await expect(logArea.locator('.pt-thumbnail :is(img,canvas:not([hidden]))').first()).toBeVisible()
  const resumedReads = (await page.evaluate(() => (window as any).imageReads.length)) - reads
  expect(resumedReads).toBeGreaterThan(0)
  expect(resumedReads).toBeLessThan(90)
  console.log(
    'PT-MEM',
    JSON.stringify({
      name: process.env.PT_IMAGE_AUDIT,
      before,
      first,
      second,
      later,
      reads,
      parked,
      resumedReads,
    }),
  )
})
