import { test, expect, chromium } from '@playwright/test'
import { mockIpc } from './ipc'

test('pending text and attachments survive a browser process crash', async ({
  browserName,
  baseURL,
}, info) => {
  test.skip(browserName !== 'chromium', 'Browser.crash requires CDP')
  const home = info.outputPath('isolated-browser')
  const start = async (session: string | null) => {
    const ctx = await chromium.launchPersistentContext(home, { baseURL })
    const page = ctx.pages()[0] || (await ctx.newPage())
    await mockIpc(page)
    await page.addInitScript((s) => {
      ;(window as any).compose = true
      if (s) sessionStorage.setItem('mockConnection', s)
    }, session)
    await page.goto('/')
    return { ctx, page }
  }
  const { ctx, page } = await start(null)
  let session: string | null = null
  const draft = '中断测试\nunsent draft 🐳'
  try {
    await page.locator('.welcome-add').click()
    await page.locator('.quick-host:enabled').first().click()
    await page.getByRole('button', { name: '进入', exact: true }).click()
    await page.locator('[data-chat=chat0]').first().click()
    session = await page.evaluate(() => sessionStorage.getItem('mockConnection'))
    expect(session).toBeTruthy()
    await page.keyboard.press('Meta+n')
    const newInput = page.locator('.pane.active .new-chat textarea')
    await newInput.fill('普通新建内容')
    await page.locator('.new-chat input[type=file]').setInputFiles('src-tauri/icons/tray.png')
    await page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
    await page.getByLabel('新建对话 PaneTide设计', { exact: true }).click()
    await newInput.fill('单独保留这份项目草稿')
    await page.locator('.new-chat input[type=file]').setInputFiles('package.json')
    await page.locator('[data-chat=chat0]').first().click()
    await expect(page.locator('.pane.active .compose-input')).toBeVisible()
    // Allow Chromium to persist the simulated login and layout. There is
    // deliberately no blur, flush or clean exit after the following input.
    await page.waitForTimeout(6500)
    await page.locator('.compose-input').fill(draft)
    await page.getByLabel('附件文件').setInputFiles(['src-tauri/icons/icon.png', 'package.json'])
    await page.waitForTimeout(500)
    const cdp = await ctx.newCDPSession(page)
    const closed = ctx.waitForEvent('close', { timeout: 6000 })
    await cdp.send('Browser.crash').catch(() => {})
    await closed
  } finally {
    await ctx.close().catch(() => {})
  }
  const second = await start(session)
  try {
    await expect(second.page.locator('.compose-input')).toHaveValue(draft)
    await expect(second.page.locator('.composer-file')).toHaveCount(2)
    expect(await second.page.evaluate(() => (window as any).stats.writes.length)).toBe(0)
    const launches = await second.page.evaluate(() => (window as any).launchCalls)
    await second.page.keyboard.press('Meta+n')
    const saved = second.page.locator('.pane.active .new-chat')
    await expect(saved.locator('textarea')).toHaveValue('普通新建内容')
    await expect(saved.getByLabel('移除 tray.png')).toBeVisible()
    await second.page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
    await second.page.getByLabel('新建对话 PaneTide设计', { exact: true }).click()
    await expect(saved.locator('textarea')).toHaveValue('单独保留这份项目草稿')
    await expect(saved.getByLabel('移除 package.json')).toBeVisible()
    expect(await second.page.evaluate(() => (window as any).launchCalls)).toEqual(launches)
  } finally {
    await second.ctx.close()
  }
})
