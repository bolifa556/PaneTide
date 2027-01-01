import { test, expect } from '@playwright/test'
import { mockIpc, startChat } from './ipc'

// Compare identical synthetic output on a release web bundle. CDP reports JS
// and backing buffers only, never present those as macOS process footprint.
test('warm conversations keep drafts and connections through UI parking, then release recoverable sessions after three days', async ({
  page,
  browserName,
}) => {
  const rounds = process.env.PANETIDE_MEMORY_SOAK === 'yes' ? 4 : 1
  test.setTimeout(120000 * rounds)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await mockIpc(page)
  await page.clock.install()
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.evaluate(() => {
    Object.assign(window, { compose: true, fullRows: true, resizeEcho: true })
  })
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('[data-chat="chat0"]').first().click()
  const cdp = browserName === 'chromium' ? await page.context().newCDPSession(page) : null
  const report = async (label: string) => {
    if (!cdp) return
    await cdp.send('HeapProfiler.collectGarbage')
    const { usedSize, backingStorageSize } = await cdp.send('Runtime.getHeapUsage')
    console.log(label, {
      js: usedSize,
      buffers: backingStorageSize,
      nodes: (await cdp.send('Memory.getDOMCounters')).nodes,
    })
  }
  const stats = () => page.evaluate(() => (window as any).stats)
  const active = page.locator('.active .compose-input, .active .thread-main textarea')
  const count = process.env.PANETIDE_MEMORY_SOAK === 'yes' ? 50 : 6
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < count; i++) {
      if (i) await page.locator('.nav-actions button').first().click()
      if (i) await startChat(page)
      await expect(page.locator('.retained-terminal')).toHaveCount(i)
      await expect(active).toBeEditable()
      await page.evaluate((structured) => {
        const w = window as any
        const output = ('• simulated terminal output ' + '.'.repeat(60) + '\r\n').repeat(275)
        for (let j = 0; j < 2; j++) {
          if (structured)
            w.emitChat({ type: 'item', id: 'a' + j, kind: 'agentMessage', text: output + '已整理好' })
          else w.terminalOutput(output)
        }
        if (!structured) w.echo('input')
      }, i > 0)
      await expect(page.locator(i ? '.pane .thread-main' : '.pane .xterm-rows')).toContainText(
        '已整理好',
      )
      await active.fill('draft ' + i)
      if (!i) await report('single')
    }
    await report('retained')
    await page.locator('[data-chat="chat0"]').last().click()
    await expect(active).toHaveValue('draft 0')
    const prior = round * (count - 1)
    expect(await stats()).toMatchObject({ attach: prior + count, detach: prior })
    await page.clock.fastForward(3 * 60 * 60_000 + 1000)
    await page.evaluate(() => window.dispatchEvent(new Event('panetide-wake')))
    expect(await stats()).toMatchObject({ attach: prior + count, detach: prior })
    await page.clock.fastForward(69 * 60 * 60_000 + 1000)
    await page.evaluate(() => window.dispatchEvent(new Event('panetide-wake')))
    await expect.poll(stats).toMatchObject({ attach: prior + count, detach: prior + count - 1 })
    await expect(page.locator('.retained-terminal')).toHaveCount(0)
    await expect(page.locator('.termhost')).toHaveCount(1)
    await expect(active).toHaveValue('draft 0')
    await report('expired')
  }
  expect(errors).toEqual([])
})
