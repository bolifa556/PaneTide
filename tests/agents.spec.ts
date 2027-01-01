import { test, expect, type Page } from '@playwright/test'
import { mockIpc, startChat } from './ipc'
test.beforeEach(async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await expect(page.locator('.welcome-add')).toBeVisible()
})
async function shot(page: Page, name: string) {
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    if (name !== 'default-agent') await page.mouse.move(10, 80)
    await page.waitForTimeout(320)
    await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
  }
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function local(page: Page) {
  await page.locator('.welcome-local').click()
  await button(page, '添加 Agent').click()
}
async function folderActions(page: Page) {
  const footer = page.locator('.folder-picker footer')
  const rect = (await footer.boundingBox())!
  const make = (await footer.getByRole('button', { name: '新建文件夹' }).boundingBox())!
  const choose = (await footer.getByRole('button', { name: '选择', exact: true }).boundingBox())!
  const cancel = (await footer.getByRole('button', { name: '取消', exact: true }).boundingBox())!
  expect(make.x - rect.x).toBeCloseTo(18, 0)
  expect(rect.x + rect.width - choose.x - choose.width).toBeCloseTo(18, 0)
  expect(choose.x - cancel.x - cancel.width).toBeCloseTo(9, 0)
  expect(cancel.x - make.x - make.width).toBeGreaterThan(40)
  await expect(footer.locator('.folder-find')).toHaveCount(0)
}
test('install paths are on target, dependency is conditional and the official sign-in must finish', async ({
  page,
}) => {
  await local(page)
  await expect(page.locator('.catalog-row')).toHaveCount(6)
  await shot(page, 'catalog')
  await button(page, '添加 Codex').click()
  await button(page, 'Codex 关联已有应用说明').hover()
  await expect(page.getByRole('tooltip')).toContainText('选择 Agent 应用')
  await page.evaluate(() => {
    ;(window as any).needNode = true
  })
  await button(page, '下载并授权 Codex').click()
  await expect(button(page, '选择环境位置')).toHaveCount(0)
  await expect(page.locator('.agent-install')).not.toContainText('Node.js')
  await shot(page, 'install')
  await button(page, '选择安装位置').click()
  await expect(page.locator('.folder-picker')).toContainText('Apps')
  await folderActions(page)
  await shot(page, 'folder-install')
  await button(page, '新建文件夹').click()
  await page.getByLabel('新文件夹名称').fill('我的应用')
  await page.getByLabel('新文件夹名称').press('Enter')
  await expect(page.locator('.folder-info')).toContainText('我的应用')
  await button(page, '选择').click()
  await expect(button(page, '选择安装位置')).toContainText('我的应用/codex')
  expect(
    await page.evaluate(() => (window as any).setupCalls.every((x: any) => x.action === 'plan')),
  ).toBe(true)
  await button(page, '下载并授权').click()
  await expect(page.getByLabel('Codex 设备授权')).toContainText('TEST-1234')
  const call = await page.evaluate(() =>
    (window as any).setupCalls.find((x: any) => x.action === 'install'),
  )
  expect(call).toMatchObject({
    directory: '/Users/test/我的应用',
    environment: '/Users/test/PaneTide/environment',
    slot: '@device',
  })
  await expect(page.locator('.agent-line')).toHaveCount(0)
  await shot(page, 'login-vendor')
  await button(page, '打开浏览器').click()
  await expect
    .poll(() => page.evaluate(() => (window as any).openedWebLink))
    .toBe('https://auth.openai.com/codex/device')
  await page.evaluate(() => (window as any).completeSignIn(false))
  await expect(page.getByRole('alert')).toContainText('未完成授权')
  await expect(page.locator('.agent-line')).toHaveCount(0)
  await button(page, '授权').click()
  await expect(page.getByLabel('Codex 设备授权')).toContainText('TEST-1234')
  await page.evaluate(() => (window as any).completeSignIn(true))
  await expect(page.locator('.agent-line')).toHaveAttribute('title', /我的应用\/codex\/codex/)
  await shot(page, 'installed')
  expect(
    await page.evaluate(() => (window as any).setupCalls.filter((x: any) => x.action === 'install')),
  ).toHaveLength(1)
})
test('healthy environment skips setup, failed installation keeps the chosen path', async ({ page }) => {
  await local(page)
  await button(page, '添加 Antigravity').click()
  await button(page, '下载并授权 Antigravity').click()
  await expect(button(page, '选择安装位置')).toBeVisible()
  await expect(button(page, '选择环境位置')).toHaveCount(0)
  await page.evaluate(() => {
    ;(window as any).installError = '安装包校验失败，已取消安装'
  })
  await button(page, '下载并授权').click()
  await expect(page.getByRole('alert')).toContainText('校验失败')
  await expect(button(page, '选择安装位置')).toContainText('antigravity')
  await expect(page.locator('.agent-line')).toHaveCount(0)
  await button(page, '更换 Agent').click()
  await button(page, '添加 Codex').click()
  await button(page, '关联已有应用 Codex').click()
  await button(page, '选择').click()
  await page
    .locator('.program-results')
    .getByText(/ChatGPT.app/)
    .click()
  await expect(page.locator('.agent-line')).toHaveAttribute('title', /ChatGPT\.app/)
})
test('first server setup uses the SSH runtime and its own installation directory', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).agents = []
    ;(window as any).loggedIn = true
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.locator('.server-row').first().click()
  await button(page, '添加 Agent').click()
  await expect(page.locator('.catalog-row')).toHaveCount(6)
  await shot(page, 'catalog-server')
  await button(page, '添加 Codex').click()
  await button(page, '下载并授权 Codex').click()
  await expect(button(page, '选择安装位置')).toContainText('/home/studio/')
  await button(page, '选择安装位置').click()
  await page.locator('.folder-picker').getByText('Apps', { exact: true }).click()
  await button(page, '选择').click()
  await expect(button(page, '选择安装位置')).toContainText('/home/studio/Apps')
  await button(page, '下载并授权').click()
  await expect(page.locator('.agent-picker')).toHaveCount(0)
  const calls = await page.evaluate(() => (window as any).setupCalls)
  expect(calls).toContainEqual(expect.objectContaining({ action: 'install' }))
  expect(calls.every((r: any) => r.slot !== '@device' && r.route === (r.slot || 'qa-route'))).toBe(true)
})

test('one SSH connection keeps multiple instances and a stable account default', async ({ page }) => {
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  await page.evaluate(() => {
    ;(window as any).loggedIn = true
  })
  await page.getByText('添加 Agent', { exact: true }).click()
  await button(page, '添加 Codex').click()
  await button(page, '下载并授权 Codex').click()
  await button(page, '下载并授权').click()
  await expect(page.locator('.agent-line')).toHaveCount(2)
  await expect(page.locator('.agent-check')).toHaveCount(0)
  const registered = await page.evaluate(() => (window as any).registered)
  const lines = page.locator('.agent-entry')
  await expect(page.getByRole('switch', { name: '允许个人设备复用此连接' })).toHaveCount(0)
  await lines.last().locator('.agent-line').click()
  await expect(lines.last().getByRole('switch', { name: '允许个人设备使用此 Agent' })).toHaveCount(0)
  await expect(lines.last().getByLabel('复制程序路径')).toBeVisible()
  await expect(lines.last()).toContainText(registered.path)
  await expect(lines.last()).not.toContainText('找不到程序')
  await shot(page, 'agent-instance')
  await button(page, '返回服务器列表').click()
  await button(page, '返回工作区').click()
  await button(page, '选择 Agent 新建对话').click()
  const main = page.locator('.agent-options')
  const items = main.locator('[role=group] [role=menuitem]')
  await expect(items).toHaveCount(2)
  await expect(items.last()).toContainText('Codex · PaneTide')
  await expect(items.last()).toHaveAttribute('title', /agents\/codex\/codex$/)
  await expect
    .poll(() =>
      main
        .locator('img')
        .evaluateAll((icons: HTMLImageElement[]) =>
          icons.every((icon) => icon.complete && icon.naturalWidth > 0),
        ),
    )
    .toBe(true)
  await expect(main).not.toContainText('管理 Agent')
  const favorite = main.getByRole('menuitemcheckbox').last()
  await items.last().hover()
  await expect(favorite).toHaveCSS('opacity', '1')
  await favorite.click()
  await expect(favorite).toBeChecked()
  await expect(main).toBeVisible()
  await expect(page.locator('.new-chat')).toHaveCount(0)
  await favorite.press('Space')
  await expect(favorite).not.toBeChecked()
  await favorite.press('Enter')
  await expect(favorite).toBeChecked()
  await shot(page, 'default-agent')
  await page.keyboard.press('Escape')
  await button(page, '新建对话').first().click()
  await startChat(page)
  await expect
    .poll(() => page.evaluate(() => (window as any).created?.at(-1)?.instance))
    .toBe(registered.instance)
  await button(page, '选择 Agent 新建对话').click()
  await items.first().click()
  await startChat(page)
  await expect
    .poll(() => page.evaluate(() => (window as any).created?.at(-1)?.instance))
    .not.toBe(registered.instance)
  await button(page, '新建对话').first().click()
  await startChat(page)
  await expect
    .poll(() => page.evaluate(() => (window as any).created?.at(-1)?.instance))
    .toBe(registered.instance)
})

test('an occupied target offers another directory and never overwrites', async ({ page }) => {
  await local(page)
  await page.evaluate(() => {
    ;(window as any).installConflict = true
  })
  await button(page, '添加 Codex').click()
  await button(page, '下载并授权 Codex').click()
  await expect(page.getByRole('alert')).toContainText('请另选位置')
  await expect(button(page, '下载并授权')).toBeDisabled()
  await button(page, '选择安装位置').click()
  await page.locator('.folder-picker').getByText('Apps', { exact: true }).click()
  await button(page, '选择').click()
  await expect(button(page, '下载并授权')).toBeEnabled()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await button(page, '下载并授权').click()
  await expect(page.getByLabel('Codex 设备授权')).toBeVisible()
  await button(page, '取消登录').click()
  await expect(page.locator('.agent-line')).toHaveCount(0)
  expect(
    await page.evaluate(() => (window as any).setupCalls.filter((r: any) => r.action === 'install')),
  ).toEqual([
    expect.objectContaining({
      directory: '/Users/test/Apps',
      environment: '/Users/test/PaneTide/environment',
    }),
  ])
})

test('Agent catalog remains legible with all themes at the minimum settings width', async ({ page }) => {
  test.setTimeout(60000)
  await page.setViewportSize({ width: 780, height: 660 })
  for (const theme of ['星云', '潮汐', '晨雾', '浅色', '深色']) {
    await button(page, '外观设置').first().click()
    await page.getByText(theme, { exact: true }).click()
    await button(page, '设备管理').first().click()
    await page.locator('.station-row').first().click()
    if (!(await page.locator('.agent-catalog').count())) await button(page, '添加 Agent').click()
    await expect(page.locator('.install-trigger')).toHaveCount(6)
    await page.locator('.agent-catalog').scrollIntoViewIfNeeded()
    for (const sel of ['.agent-catalog', '.catalog-row', '.install-trigger']) {
      const fits = await page
        .locator(sel)
        .evaluateAll((rows) => rows.every((r) => r.scrollWidth <= r.clientWidth + 1))
      expect(fits, theme + sel).toBeTruthy()
    }
    await shot(page, 'list-' + theme)
    await button(page, '添加 DeepSeek Harness').click()
    await expect(page.locator('.agent-choice .check-help')).toHaveCount(2)
    await shot(page, 'dropdown-' + theme)
    await button(page, 'DeepSeek Harness 关联已有应用说明').hover()
    await expect(page.getByRole('tooltip')).toContainText('选择 Agent 应用')
    await expect
      .poll(() =>
        page.locator('.check-tip').evaluate((el) => {
          const menu = document.querySelector('.install-options')!.getBoundingClientRect()
          const tip = el.getBoundingClientRect()
          return (
            tip.right <= menu.left - 6 && tip.top >= 8 && tip.left >= 8 && tip.bottom <= innerHeight - 8
          )
        }),
      )
      .toBe(true)
    if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
      await page.waitForTimeout(180)
      await page.screenshot({ path: process.env.PT_REVIEW + '/help-' + theme + '.png' })
    }
    await button(page, '下载并授权 DeepSeek Harness').click()
    await expect(button(page, '选择安装位置')).toBeEnabled()
    await expect(page.locator('.agent-install')).toBeVisible()
    await page.locator('.agent-install').scrollIntoViewIfNeeded()
    await shot(page, 'install-' + theme)
    expect(
      await page.locator('.agent-install').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true)
    await page.locator('.settings-title .back').click()
  }
})

test('first server missing Python can choose runtime with no second SSH handshake', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, { hostMissing: true, missingTools: ['Python 3'], agents: [] })
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.getByText('配置运行环境')).toBeVisible()
  await expect(button(page, '使用临时模式')).toBeVisible()
  await shot(page, 'bootstrap')
  await button(page, '选择环境位置').click()
  await page.locator('.folder-picker').getByText('Runtimes', { exact: true }).click()
  await button(page, '选择').click()
  await expect(button(page, '选择环境位置')).toContainText('/home/studio/Runtimes')
  expect(await page.evaluate(() => (window as any).installedEnvironment)).toBeUndefined()
  await button(page, '安装并继续').click()
  await expect(page.locator('.server-row')).toHaveCount(1)
  expect(
    await page.evaluate(() => [(window as any).inspectionsHost, (window as any).installedEnvironment]),
  ).toEqual([1, '/home/studio/Runtimes'])
})
test('Desktop association can prepare a private runtime without installing another Codex', async ({
  page,
}) => {
  await local(page)
  await page.evaluate(() => {
    ;(window as any).missingTools = ['Node.js']
  })
  await button(page, '添加 Codex').click()
  await button(page, '关联已有应用 Codex').click()
  await expect(page.getByText('配置运行环境')).toHaveCount(0)
  await expect(page.locator('.folder-picker')).toBeVisible()
  expect(await page.evaluate(() => (window as any).installedEnvironment)).toBeFalsy()
  await button(page, '选择').click()
  await page
    .locator('.program-results')
    .getByText(/ChatGPT.app/)
    .click()
  await expect(page.locator('.agent-line')).toHaveAttribute('title', /ChatGPT\.app/)
  expect(
    await page.evaluate(() => [(window as any).installedEnvironment, (window as any).setupCalls ?? []]),
  ).toEqual(['/Users/test/.panetide/environment', []])
})

test('removing the first program elsewhere changes the active list and keeps a live second chat', async ({
  page,
}) => {
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  await page.evaluate(() => {
    ;(window as any).loggedIn = true
  })
  await page.getByText('添加 Agent', { exact: true }).click()
  await button(page, '添加 Codex').click()
  await button(page, '下载并授权 Codex').click()
  await button(page, '下载并授权').click()
  await expect(page.locator('.agent-line')).toHaveCount(2)
  const active = await page.evaluate(() => (window as any).registered)
  await button(page, '返回服务器列表').click()
  await button(page, '返回工作区').click()
  await button(page, '选择 Agent 新建对话').click()
  const rows = page.locator('.agent-options [role=group] [role=menuitem]')
  await rows.last().click()
  await startChat(page)
  const draft = page.locator('.pane.active .thread-main textarea')
  await draft.fill('第二个实例的草稿')
  const attached = await page.evaluate(() => {
    ;(window as any).removeFromOtherDevice = true
    return (window as any).stats.attach
  })
  await button(page, '同步历史').click()
  await expect.poll(() => page.evaluate(() => (window as any).removeFromOtherDevice)).toBe(false)
  await expect(draft).toHaveValue('第二个实例的草稿')
  await button(page, '选择 Agent 新建对话').click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toHaveAttribute('title', active.path)
  await page.keyboard.press('Escape')
  expect(await page.evaluate(() => (window as any).stats.attach)).toEqual(attached)
  await button(page, '新建对话').first().click()
  await startChat(page)
  await expect
    .poll(() => page.evaluate(() => (window as any).created?.at(-1)?.instance))
    .toBe(active.instance)
})

test('add agent is a child page and restores device scroll without reconnecting', async ({ page }) => {
  await page.setViewportSize({ width: 862, height: 560 })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  const pageBody = page.locator('.settings')
  const add = button(page, '添加 Agent')
  await expect(add).toBeVisible()
  await add.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(300)
  const pos = await pageBody.evaluate((el) => el.scrollTop)
  expect(pos).toBeGreaterThan(20)
  await add.click()
  await expect(page.getByRole('heading', { name: '添加 Agent' })).toBeVisible()
  await expect(page.locator('.agent-line')).toHaveCount(0)
  await expect(page.locator('.catalog-row')).toHaveCount(6)
  await expect(pageBody).toHaveJSProperty('scrollTop', 0)
  await button(page, '添加 Codex').click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.catalog-row')).toHaveCount(6)
  await page.keyboard.press('Escape')
  await expect(page.locator('.agent-line').first()).toBeVisible()
  await expect.poll(() => pageBody.evaluate((el) => el.scrollTop)).toBe(pos)
})

test('manual updates use the selected registration only, offer recovery and never probe on entry', async ({
  page,
}) => {
  await page.setViewportSize({ width: 780, height: 660 })
  await page.addInitScript(() => {
    const w = window as any
    w.localPrograms = [
      {
        key: 'q',
        kind: 'qoder',
        name: 'Qoder CN',
        path: '/Users/test/Apps/qoder/qoder',
        version: '1.2.6',
        problem: '',
      },
      {
        key: 'b',
        kind: 'codex',
        name: 'Codex',
        path: '/Applications/ChatGPT.app/Contents/MacOS/codex',
        version: '0.180.0',
        problem: '',
      },
      {
        key: 'c',
        kind: 'codex',
        name: 'Codex',
        path: '/opt/homebrew/bin/codex',
        version: '0.179.0',
        problem: '',
      },
    ]
    w.updateRows = {
      q: { source: 'managed', latest: '1.2.7', current: '1.2.6', newer: true },
      b: { source: 'desktop', current: '0.180.0' },
      c: { source: 'external', current: '0.179.0', latest: '0.180.0', newer: true },
    }
  })
  await page.reload()
  await page.locator('.welcome-local').click()
  await expect(page.locator('.agent-line')).toHaveCount(3)
  await page.locator('.agent-line').nth(1).click()
  await expect(page.locator('.program-details')).toContainText('随桌面应用更新')
  expect(await page.evaluate(() => (window as any).updateCalls)).toBeUndefined()
  await button(page, '检查更新').click()
  await expect(page.locator('.update-available')).toHaveCount(2)
  await page.locator('.agent-line').nth(1).click()
  await page.locator('.agent-line').first().click()
  await expect(page.locator('.agent-entry').first().locator('.update-line')).toContainText('1.2.7')
  await shot(page, 'updates')
  await page.evaluate(() => {
    ;(window as any).updateError = '此 Agent 正在使用，请关闭相关对话后重试'
  })
  await button(page, '更新').click()
  await expect(page.getByRole('alert')).toContainText('正在使用')
  await expect(page.locator('.agent-line').first()).toContainText('1.2.6')
  await page.evaluate(() => {
    ;(window as any).updateError = null
  })
  await button(page, '重新检查').click()
  await button(page, '更新').click()
  await expect(page.locator('.agent-entry').first().locator('.update-line')).toContainText(
    '已更新至 v1.2.7',
  )
  await page.locator('.agent-line').last().click()
  await button(page, '前往官网').click()
  await expect.poll(() => page.evaluate(() => (window as any).openedWebLink)).toContain('openai/codex')
  await expect(button(page, '更新')).toHaveCount(0)
  const calls = await page.evaluate(() => (window as any).updateCalls)
  expect(calls.map((v: any) => [v.key || '', v.version || ''])).toEqual([
    ['', ''],
    ['q', '1.2.7'],
    ['q', ''],
    ['q', '1.2.7'],
  ])
  expect(
    calls.every(
      (v: any) => v.slot === '@device' && v.destination.route === 'local' && !v.path && !v.url,
    ),
  ).toBe(true)
  await page.locator('.update-line').last().scrollIntoViewIfNeeded()
  await shot(page, 'updates-external')
  for (const line of await page.locator('.update-line').all()) {
    expect(await line.evaluate((el) => el.scrollWidth <= el.clientWidth + 9)).toBe(true)
  }
})
test('manual updates reuse SSH and never install into an external program', async ({ page }) => {
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  await page.locator('.agent-line').first().click()
  await page.evaluate(() => {
    ;(window as any).updateRows = {
      '00000000-0000-4000-a000-000000000005': {
        source: 'external',
        current: '0.179.0',
        latest: '0.180.0',
        newer: true,
      },
    }
  })
  expect(await page.evaluate(() => (window as any).updateCalls)).toBeUndefined()
  await page.locator('.program-details').getByText('检查更新').click()
  await expect(button(page, '前往官网')).toBeVisible()
  await expect(button(page, '更新')).toHaveCount(0)
  const calls = await page.evaluate(() => (window as any).updateCalls)
  expect(calls[0].slot).not.toBe('@device')
  expect(calls[0].destination.route).toBe('qa-route')
  expect(calls[0].version).toBeFalsy()
  await shot(page, 'updates-ssh')
})

test('installation explanations stay clear of both actions and within the viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 780, height: 660 })
  await local(page)
  await button(page, '添加 Codex').click()
  const menu = page.locator('.install-options')
  for (const [i, name] of ['下载并授权', '关联已有应用'].entries()) {
    const info = button(page, 'Codex ' + name + '说明')
    await info.hover()
    await expect(page.getByRole('tooltip')).toBeVisible()
    await page.waitForTimeout(180)
    const bounds = await page.locator('.check-tip').evaluate((el) => {
      const a = el.getBoundingClientRect(),
        b = document.querySelector('.install-options')!.getBoundingClientRect()
      return {
        gap: Math.max(b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom),
        safe: Math.min(a.left, a.top, innerWidth - a.right, innerHeight - a.bottom),
        tipZ: getComputedStyle(el).zIndex,
        menuZ: getComputedStyle(document.querySelector('.install-options')!).zIndex,
      }
    })
    console.log('install-help', name, bounds)
    if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit')
      await page.screenshot({ path: process.env.PT_REVIEW + '/install-explain-' + i + '.png' })
    expect(bounds.gap).toBeGreaterThanOrEqual(6)
    expect(bounds.safe).toBeGreaterThanOrEqual(9)
    expect(Number(bounds.tipZ)).toBeGreaterThan(Number(bounds.menuZ))
    await expect(menu.getByRole('button', { name: name + ' Codex' })).toBeEnabled()
    await menu.getByRole('button', { name: name + ' Codex' }).hover()
  }
  await button(page, 'Codex 关联已有应用说明').focus()
  await expect(page.getByRole('tooltip')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tooltip')).toHaveCount(0)
})

test('manual agent search keeps the original folder and filter on no results', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).findMatches = {}
  })
  await local(page)
  await button(page, '添加 Qoder CN').click()
  await button(page, '关联已有应用 Qoder CN').click()
  const filter = page.getByPlaceholder('搜索当前目录')
  await filter.fill('Code')
  await button(page, '自动查找 Qoder CN').click()
  await expect(page.locator('.folder-picker [role=alert]')).toContainText('常用位置未找到程序')
  await expect(filter).toHaveValue('Code')
  await expect(page.locator('.program-results')).toHaveCount(0)
  await shot(page, 'program-empty')
  await button(page, '清空搜索').click()
  await expect(filter).toHaveValue('')
  await expect(page.locator('.folder-picker [role=alert]')).toHaveCount(0)
})
test('same server path on host and Docker has distinct programs, common search and no second login', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).mixed = true
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  await button(page, '添加 Agent').click()
  await button(page, '添加 Codex').click()
  await button(page, '关联已有应用 Codex').click()
  const picker = page.locator('.folder-picker')
  await expect(picker.getByText('container-tools')).toBeVisible()
  await shot(page, 'program-docker')
  await picker.getByText('服务器').click()
  await expect(picker.getByText('host-tools')).toBeVisible()
  await expect(picker.getByText('container-tools')).toHaveCount(0)
  await expect(button(page, '后退')).toBeDisabled()
  await shot(page, 'program-host')
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).programRequests.filter((p: any) => p.request.find).length),
    )
    .toBe(0)
  const find = button(page, '自动查找 Codex')
  await expect(picker.locator('header .folder-find')).toBeVisible()
  await expect(button(page, '新建文件夹')).toHaveCount(0)
  const left = (await find.boundingBox())!,
    close = (await button(page, '关闭目录选择器').boundingBox())!
  expect(close.x - left.x - left.width).toBeCloseTo(10, 0)
  await page.evaluate(() => {
    const w = window as any
    w.findBarrier = new Promise((r) => {
      w.releaseFind = r
    })
  })
  await find.click()
  const searching = button(page, '正在查找')
  await expect(searching).toBeDisabled()
  await expect(searching.locator('.spin')).toBeVisible()
  await expect(picker.locator('footer .spin')).toHaveCount(0)
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).programRequests.filter((v: any) => v.request.find).length),
    )
    .toBe(2)
  await shot(page, 'program-looking')
  await page.evaluate(() => (window as any).releaseFind())
  await expect(picker.locator('.bundle-choice')).toHaveCount(2)
  await expect(picker.locator('aside [aria-pressed=true]')).toHaveCount(0)
  await shot(page, 'program-search')
  await button(page, '返回目录').click()
  await expect(picker.getByText('host-tools')).toBeVisible()
  await find.click()
  await expect(picker.locator('.bundle-choice')).toHaveCount(2)
  expect(
    await page.evaluate(() => (window as any).programRequests.filter((v: any) => v.request.find).length),
  ).toBe(2)
  await picker.locator('.bundle-choice').filter({ hasText: '服务器' }).click()
  await expect(page.locator('.agent-line')).toHaveCount(2)
  const registration = await page.evaluate(() => (window as any).registered)
  expect(registration.native).toBe(true)
  expect(registration.path).toBe('/usr/bin/codex')
  expect(await page.evaluate(() => (window as any).environmentChecks.at(-1).destination.native)).toBe(
    true,
  )
  await button(page, '添加 Agent').click()
  await button(page, '添加 Qoder CN').click()
  await button(page, '下载并授权 Qoder CN').click()
  await expect(button(page, '选择安装位置')).toBeVisible()
  expect(await page.evaluate(() => (window as any).setupCalls.at(-1).native)).toBe(true)
  await button(page, '选择安装位置').click()
  await expect(picker.locator('aside [aria-pressed=true]')).toHaveText('服务器')
  await picker.getByText('启动环境').click()
  await picker.getByText('Apps', { exact: true }).click()
  await button(page, '选择').click()
  await expect(button(page, '选择安装位置')).toContainText('/root/Apps')
  expect(await page.evaluate(() => (window as any).environmentChecks.at(-1).destination.native)).toBe(
    false,
  )
  await button(page, '更换 Agent').click()
  await page.keyboard.press('Escape')
  await button(page, '返回服务器列表').click()
  await button(page, '返回工作区').click()
  await button(page, '选择 Agent 新建对话').click()
  await expect(page.locator('.agent-options')).toContainText('Codex · 启动环境')
  await expect(page.locator('.agent-options')).toContainText('Codex · 服务器')
  await page.locator('.program-option [role=menuitem]').filter({ hasText: '服务器' }).click()
  await startChat(page)
  await expect
    .poll(() => page.evaluate(() => (window as any).created.at(-1).instance))
    .toBe(registration.instance)
  await page.locator('.pane .agent-stamp').hover()
  await expect(page.locator('.agent-detail')).not.toContainText('服务器')
  await shot(page, 'host-chat')
})

test('vendor logout is scoped, cancellable, verifies status and signs back into the same installation', async ({
  page,
}) => {
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  const row = page.locator('.agent-entry').first()
  await expect(row).toContainText('本周剩余 86%')
  await expect(button(page, '检查更新')).toHaveCount(0)
  const head = row.locator('.agent-line')
  const panel = row.locator('.fold-panel')
  await head.hover()
  const box = (await head.boundingBox())!
  await page.mouse.move(box.x + 2, box.y + box.height / 2)
  await page.mouse.down()
  await expect(head).toHaveCSS('cursor', 'default')
  await expect(panel).toHaveCSS('border-radius', '12px')
  await expect(head).toHaveCSS('box-shadow', 'none')
  await expect(panel).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  expect((await head.boundingBox())?.width).toBe(box.width)
  await page.mouse.up()
  await expect(panel).toHaveAttribute('data-open', 'true')
  await expect(row.locator('.program-edit')).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await expect(button(page, '退出账号')).toBeVisible()
  await shot(page, 'agent-controls')
  const path = (await row.locator('.program-path').boundingBox())!
  const copy = (await row.locator('.program-path svg').boundingBox())!
  const text = (await row.locator('.program-path code').boundingBox())!
  const trash = (await row.locator('.program-remove').boundingBox())!
  expect(Math.abs(path.y + path.height / 2 - trash.y - trash.height / 2)).toBeLessThan(1)
  expect(copy.x - text.x - text.width).toBeLessThan(11)
  expect(trash.x).toBeGreaterThan(copy.x + copy.width)
  await button(page, '退出账号').click()
  await expect(row).toContainText('共享此登录')
  await row.getByText('取消', { exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).accountActions.map((p: any) => p.action)))
    .toEqual(['status'])
  await page.evaluate(() => {
    ;(window as any).accountError = '此 Agent 正在使用，请关闭相关对话后重试'
  })
  await button(page, '退出账号').click()
  await shot(page, 'agent-logout')
  await button(page, '确认退出').click()
  await expect(row.getByRole('alert')).toContainText('正在使用')
  await expect(row).toContainText('alex@example.com')
  await page.evaluate(() => {
    ;(window as any).accountError = null
  })
  await button(page, '确认退出').click()
  await expect(row).toContainText('未登录')
  await expect(row).not.toContainText('alex@example.com')
  const actions = await page.evaluate(() => (window as any).accountActions)
  expect(actions.every((a: any) => a.key && !a.path && a.destination.route === 'qa-route')).toBe(true)
  await shot(page, 'agent-signed-out')
  await button(page, '登录账号').click()
  await expect(page.getByText('TEST-1234')).toBeVisible()
  expect(await page.evaluate(() => (window as any).lastAuth)).toEqual({ registered: actions[0].key })
  await page.evaluate(() => (window as any).completeSignIn(true))
  await expect(button(page, '退出账号')).toBeVisible()
  await expect(row).toContainText('alex@example.com')
  await expect(page.locator('.agent-line')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).updateCalls)).toBeUndefined()
  await row.locator('.agent-line').click()
  await expect(row.locator('.program-details')).toHaveCount(0)
  await expect(row.locator('.program-edit')).toHaveCSS('transform', 'none')
})
test('unsupported sign-out is absent, Desktop warns about shared login and the narrow action row stays in bounds', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as any).localPrograms = [
      {
        kind: 'qoder',
        key: 'q',
        path: '/usr/local/bin/qoder',
        name: 'Qoder CN',
        version: '1.2.6',
        problem: '',
      },
      {
        kind: 'codex',
        key: 'd',
        path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        name: 'Codex',
        version: '0.180.0',
        problem: '',
      },
    ]
  })
  await page.reload()
  await page.locator('.welcome-local').click()
  await page.setViewportSize({ width: 760, height: 666 })
  const rows = page.locator('.agent-line')
  await rows.first().click()
  await expect(button(page, '退出账号')).toHaveCount(0)
  await rows.last().click()
  await expect(button(page, '退出账号')).toBeVisible()
  await expect(rows.last()).not.toContainText('桌面应用内置')
  await expect(page.locator('.program-path code').last()).toContainText('ChatGPT.app')
  await expect(page.locator('.program-path').last()).toBeInViewport()
  await button(page, '退出账号').click()
  await shot(page, 'agent-narrow')
  await expect(page.locator('.agent-entry').last()).toContainText('共享此登录的 Codex Desktop')
  for (const e of await page.locator('.program-details,.update-options').all())
    expect(await e.evaluate((x) => x.scrollWidth - x.clientWidth)).toBeLessThan(2)
})

test('local default folder uses the common picker with inline errors, keyboard and no application removal', async ({
  page,
}) => {
  await page.locator('.welcome-local').click()
  await expect(button(page, '卸载')).toHaveCount(0)
  await page.getByText('默认工作目录', { exact: false }).first().click()
  const picker = page.locator('.folder-picker')
  await expect(picker.locator('h2')).toHaveText('选择默认目录')
  await page.keyboard.press('Meta+l')
  await page.getByLabel('目录路径').fill('/etc')
  await page.getByLabel('目录路径').press('Enter')
  await expect(picker.getByRole('alert')).toContainText('权限')
  await page.getByLabel('目录路径').fill('/Users/test')
  await page.getByLabel('目录路径').press('Enter')
  await folderActions(page)
  await button(page, '新建文件夹').click()
  await page.getByLabel('新文件夹名称').fill('Design')
  await page.getByLabel('新文件夹名称').press('Enter')
  await expect(picker.getByRole('option', { name: 'Design' })).toHaveAttribute('aria-selected', 'true')
  await shot(page, 'device-folder')
  await button(page, '选择').click()
  await expect(page.locator('.directory-row').filter({ hasText: '默认工作目录' })).toContainText(
    '/Users/test/Design',
  )
})

test('program location change keeps one picker and ignores late reads, keyboard only confirms the highlighted file', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { mixed: true, slowPicker: true })
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  await button(page, '添加 Agent').click()
  await button(page, '添加 Codex').click()
  await button(page, '关联已有应用 Codex').click()
  const picker = page.locator('.folder-picker')
  const original = await picker.elementHandle()
  await picker.getByText('服务器').click()
  await expect(picker.getByText('host-tools')).toBeVisible()
  await picker.locator('.folder-list').focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(picker.locator('.folder-path')).toContainText('host-tools')
  await page.keyboard.press('Meta+[')
  await expect(picker.locator('.folder-path')).not.toContainText('host-tools')
  await page.keyboard.press('Meta+]')
  await expect(picker.locator('.folder-path')).toContainText('host-tools')
  await page.keyboard.press('Meta+l')
  const address = page.getByLabel('目录路径')
  await address.fill('/opt/tools/codex')
  await address.press('Enter')
  await expect(picker.locator('.folder-entry[aria-selected=true]')).toHaveText('codex')
  await page.waitForTimeout(340)
  await expect(picker.locator('.folder-info')).toContainText('/opt/tools/codex')
  expect(await original!.evaluate((el) => el.isConnected)).toBeTruthy()
  expect(await page.evaluate(() => (window as any).programRequests.some((s: any) => s.choose))).toBe(
    false,
  )
  await picker.locator('.folder-list').focus()
  await page.keyboard.press('Meta+Enter')
  await expect(page.locator('.agent-line')).toHaveCount(2)
  const matches = await page.evaluate(() => (window as any).programRequests.filter((s: any) => s.choose))
  expect(matches).toHaveLength(1)
  expect(matches[0]).toMatchObject({ native: true, request: { path: '/opt/tools/codex' } })
})
test('expanded controls, plugin list and local uninstall fit all five themes with one wallpaper', async ({
  page,
}) => {
  test.setTimeout(80000)
  await page.setViewportSize({ width: 780, height: 652 })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  const fits = async (selector: string, theme: string) => {
    const el = page.locator(selector)
    await expect(el.first()).toBeVisible()
    await expect
      .poll(
        () => el.evaluateAll((list) => list.every((row) => row.scrollWidth <= row.clientWidth + 1)),
        { message: theme + ' ' + selector },
      )
      .toBe(true)
  }
  for (const theme of ['星云', '晨雾', '潮汐', '浅色', '深色']) {
    await button(page, '外观设置').first().click()
    await page.getByText(theme, { exact: true }).click()
    if (theme === '晨雾') {
      await page.locator('.backgrounds [type=file]').setInputFiles('src-tauri/icons/icon.png')
      await expect(page.getByLabel('本机壁纸', { exact: true })).toHaveAttribute('aria-pressed', 'true')
    }
    await button(page, '设备管理').first().click()
    await page.locator('.server-name').first().click()
    const row = page.locator('.agent-line').first()
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click()
    await expect(button(page, '退出账号')).toBeVisible()
    await fits('.agent-entry, .program-details, .agent-actions, .program-title', theme)
    await row.scrollIntoViewIfNeeded()
    await shot(page, 'expanded-' + theme)
    await button(page, '插件管理').first().click()
    await expect(page.locator('.plugin')).toHaveCount(4)
    await fits('.plugin, .plugin-name', theme)
    await shot(page, 'plugins-' + theme)
    await page.getByLabel('浏览器控制详情').click()
    await expect(page.locator('.plugin')).toHaveCount(0)
    await page.locator('.profile-nav>button').first().click()
    const app = page.locator('.app-uninstall')
    await app.getByText('卸载', { exact: true }).click()
    await expect(app.getByRole('checkbox')).not.toBeChecked()
    await fits('.app-uninstall', theme)
    await app.scrollIntoViewIfNeeded()
    await shot(page, 'uninstall-' + theme)
    await app.getByText('取消', { exact: true }).click()
  }
})

test('a stopped Docker environment leaves the host available on first association without silently choosing it', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { mixed: true, environmentDown: true, agents: [] })
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.locator('.server-name').first()).toBeVisible()
  await expect(page.locator('.catalog-row')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).environmentChecks)).toBeUndefined()
  await page.locator('.server-name').first().click()
  await button(page, '添加 Agent').click()
  await button(page, '添加 Codex').click()
  await button(page, '关联已有应用 Codex').click()
  const message = page.locator('.catalog-row:first-child + .catalog-error')
  await expect(message).toContainText('Docker 未启动')
  await shot(page, 'runtime-offline')
  await message.getByRole('button', { name: '切换到服务器' }).click()
  await expect(page.locator('.folder-picker aside [aria-pressed=true]')).toHaveText('服务器')
  await expect(page.getByText('host-tools')).toBeVisible()
  await page.keyboard.press('Escape')
  expect(
    await page.evaluate(() => (window as any).environmentChecks.map((s: any) => s.destination.native)),
  ).toEqual([false, true])
  expect(await page.evaluate(() => (window as any).inspectionsHost)).toBe(1)
})
test('failed preflight explains the failure alongside the chosen program and changes location in place', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).mixed = true
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await button(page, '设备管理').click()
  await page.locator('.server-name').first().click()
  await button(page, '添加 Agent').click()
  await page.evaluate(() => {
    ;(window as any).environmentDown = true
  })
  await button(page, '添加 Codex').click()
  await button(page, '关联已有应用 Codex').click()
  const alert = page.locator('.catalog-row:first-child + .catalog-error')
  await expect(alert).toContainText('Docker 未启动')
  await expect(alert).not.toContainText('Error:')
  await shot(page, 'runtime-retry')
  await alert.getByRole('button', { name: '切换到服务器' }).click()
  await expect(page.locator('.folder-picker aside [aria-pressed=true]')).toHaveText('服务器')
  await page.keyboard.press('Escape')
  await expect(page.locator('.catalog-error')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).inspectionsHost)).toBe(1)
})
test('revisit agent detail uses one account status and quota lookup', async ({ page }) => {
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  for (let n = 0; n < 2; n++) {
    await button(page, '设备管理').click()
    if (await page.locator('.server-name').first().isVisible())
      await page.locator('.server-name').first().click()
    const row = page.locator('.agent-entry').first()
    await expect(row).toContainText('本周剩余 86%')
    await row.locator('.agent-line').click()
    await expect(button(page, '退出账号')).toBeVisible()
    await button(page, '外观设置').click()
  }
  const counters = await page.evaluate(() => {
    const w = window as any
    return [w.quotaLookups, w.accountActions?.length, w.updateCalls?.length || 0]
  })
  expect(counters).toEqual([1, 1, 0])
})

test('remove only offers an opt-in uninstall for a verified managed program, and preserves the row on failure', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.localPrograms = [
      {
        key: 'pkg',
        kind: 'qoder',
        name: 'Qoder CN',
        version: '1.2.7',
        problem: '',
        path: '/Users/test/PaneTide/agents/qoder/qoder',
      },
      {
        key: 'manual',
        kind: 'codex',
        name: 'Codex',
        version: '0.180.0',
        problem: '',
        path: '/opt/codex',
      },
    ]
    w.managedProgram = 'pkg'
    w.deviceModels = {
      caps: { images: true },
      controls: {
        fields: [{ field: 'model', value: 'auto', choices: [{ value: 'auto', label: 'Auto' }] }],
      },
    }
  })
  await page.reload()
  await page.setViewportSize({ width: 770, height: 655 })
  await page.locator('.welcome-local').click()
  const rows = page.locator('.agent-entry')
  await expect(rows).toHaveCount(2)
  await rows.last().locator('.agent-line').click()
  expect(await page.evaluate(() => (window as any).managedQueries)).toBeUndefined()
  await rows.last().getByRole('button', { name: '移除', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).managedQueries?.length)).toBe(1)
  await expect(rows.last().getByText('同时卸载程序')).toHaveCount(0)
  await rows.last().getByText('取消', { exact: true }).click()
  await rows.last().locator('.agent-line').click()
  await rows.first().locator('.agent-line').click()
  await rows.first().getByRole('button', { name: '移除', exact: true }).click()
  const box = page.getByLabel('同时卸载程序')
  await expect(box).toBeVisible()
  await expect(box).not.toBeChecked()
  await box.check()
  await expect(button(page, '卸载并移除')).toBeVisible()
  await rows.first().scrollIntoViewIfNeeded()
  await shot(page, 'agent-remove')
  expect(
    await page.locator('.confirm-program').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThan(2)
  await page.evaluate(() => {
    ;(window as any).removeFault = '程序仍在运行，请关闭后重试'
  })
  await button(page, '卸载并移除').click()
  await expect(rows.first().getByRole('alert')).toContainText('程序仍在运行')
  await expect(rows).toHaveCount(2)
  await rows.first().getByText('取消', { exact: true }).click()
  await expect
    .poll(() =>
      rows
        .first()
        .locator('.program-remove')
        .evaluate((button) => {
          const row = button.closest('.agent-entry')!.getBoundingClientRect()
          return button.getBoundingClientRect().right <= row.right
        }),
    )
    .toBeTruthy()
  await rows.first().getByRole('button', { name: '移除', exact: true }).click()
  await expect(box).toBeVisible()
  await expect(box).not.toBeChecked()
  await button(page, '确认移除').click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('Codex')
  expect(
    await page.evaluate(() => (window as any).managedQueries.filter((x: any) => x.uninstall)),
  ).toEqual([{ key: 'pkg', uninstall: true, slot: '@device' }])
})
