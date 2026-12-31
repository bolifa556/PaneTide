import { test, expect, type Page } from '@playwright/test'
import { mockIpc } from './ipc'
async function shot(page: Page, name: string) {
  if (process.env.PT_REVIEW && test.info().project.name === 'chromium') {
    await page.mouse.move(3, 3)
    await page.waitForTimeout(320)
    await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
  }
}
test('empty SSH connection needs no agent and registers one later', async ({ page }) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    ;(window as any).agents = []
  })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.locator('.server-row')).toHaveCount(1)
  await expect(page.locator('.server-entry,.agent-picker')).toHaveCount(0)
  await shot(page, 'connected')
  await page.locator('.server-row').click()
  await expect(page.getByText('尚未添加 Agent')).toBeVisible()
  await page.getByRole('button', { name: '添加 Agent', exact: true }).click()
  await expect(page.locator('.catalog-row')).toHaveCount(6)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
})
test('empty new chat opens local catalog without a disabled editor', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await expect(page.locator('.welcome-add')).toBeVisible()
  await shot(page, 'empty-servers')
  await page.locator('.nav-actions>button').first().click()
  await expect(page.locator('.draft-greeting')).toContainText('添加 Agent 以开始对话')
  await expect(page.locator('.thread-main textarea,.chat-agent')).toHaveCount(0)
  await shot(page, 'empty-draft')
  await page.locator('.draft-greeting button').click()
  await expect(page.locator('.catalog-row')).toHaveCount(6)
})
test('matching SSH profile exchanges independent choices without a route or a second login', async ({
  page,
}) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    const id = '00000000-0000-4000-a000-000000000005'
    const program = 'ssh:' + id
    const row = { author: id, program, at: 10 }
    Object.assign(window, {
      sharedProfile: {
        prompt_at: 20,
        instructions: '同步测试',
        choices: {
          default: row,
          ['agent:' + program]: {
            ...row,
            settings: { model: 'gpt-5', access: 'full', speed: 'standard', effort: 'medium' },
          },
        },
      },
      choices: { default: { ...row, at: 11, program: '' } },
    })
  })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.locator('.server-row')).toHaveCount(1)
  await expect.poll(() => page.evaluate(() => (window as any).instructions)).toBe('同步测试')
  await expect
    .poll(() => page.evaluate(() => (window as any).sentChoices?.choices?.default?.at))
    .toBe(11)
  expect(await page.evaluate(() => Object.keys((window as any).choices))).toContain(
    'agent:ssh:00000000-0000-4000-a000-000000000005',
  )
  await page.locator('.server-row').click()
  await shot(page, 'details')
})
test('server launcher is edited only in environment details without changing the active connection', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.locator('.server-row').first().click()
  await page.locator('.inspect-runtime').click()
  const input = page.getByLabel('服务器启动器')
  await expect(input).toHaveValue('auto')
  await input.fill('~/tools/bin/enter')
  await input.press('Enter')
  await expect.poll(() => page.evaluate(() => (window as any).launcher)).toBe('~/tools/bin/enter')
  expect(await page.evaluate(() => (window as any).inspectionsHost)).toBe(1)
  await shot(page, 'launcher')
})
