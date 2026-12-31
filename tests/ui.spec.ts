import { test, expect, type Page, type Locator } from '@playwright/test'
import { mockIpc, startChat, splitLegacy } from './ipc'
const errors: Error[] = []
test.beforeEach(async ({ page }) => {
  errors.length = 0
  page.on('pageerror', (e) => errors.push(e))
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
})
test.afterEach(() => expect(errors.map((e) => e.message)).toEqual([]))
async function chooseApp(page: Page, label: string, app: string) {
  await page.getByRole('button', { name: label, exact: true }).click()
  await page.getByRole('menuitemradio', { name: app, exact: true }).click()
}
async function reconnect(page: Page) {
  await page.locator('.server-row').click()
  await page.locator('.remote-detail').getByText('重新连接').click()
  await page.locator('.quick-host:enabled').first().click()
}
async function enter(page: Page) {
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await expect(page.locator('.app')).toBeVisible()
}
async function openFirst(page: Page) {
  await page.locator('[data-chat="chat0"]').first().click()
}
async function login(page: Page) {
  await enter(page)
  await openFirst(page)
  await expect(page.locator('.xterm-rows').first()).toContainText('OpenAI Codex')
}
async function splitChat(page: Page, bottom = false) {
  const count = await page.locator('.pane').count()
  await page.locator('.pane.active .handle').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '新建分屏' }).hover()
  await page.getByRole('menuitem', { name: bottom ? '在下方新建' : '在右侧新建' }).click()
  await expect(page.locator('.pane')).toHaveCount(count + 1)
  await startChat(page)
}
async function snap(page: Page, name: string) {
  if (process.env.PANETIDE_TEST_SHOTS && test.info().project.name === 'mac-webkit') {
    await page.waitForTimeout(180)
    await page.screenshot({ path: process.env.PANETIDE_TEST_SHOTS + '/' + name + '.png' })
  }
}
async function drag(page: Page, from: Locator, to: Locator, x: number, y: number) {
  const src = await from.boundingBox(),
    dst = await to.boundingBox()
  if (!src || !dst) throw Error('invisible source or target')
  await page.mouse.move(src.x + src.width * 0.33, src.y + src.height / 2)
  await page.mouse.down()
  await page.mouse.move(dst.x + dst.width * x, dst.y + dst.height * y, { steps: 16 })
  await page.waitForTimeout(45)
  await page.mouse.up()
  await finishLayout(page)
}
async function finishLayout(page: Page) {
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame)
    const moves = Array.from(document.querySelectorAll('.pane,.sash')).flatMap((el) =>
      el.getAnimations(),
    )
    await Promise.all(moves.map((a) => a.finished.catch(() => {})))
    await new Promise(requestAnimationFrame)
  })
}
test('login, key selection, creation confirmation and safe failure', async ({ page }) => {
  await snap(page, 'login')
  await page.getByText('切换服务器').click()
  await snap(page, 'servers')
  await page.getByLabel('地址', { exact: true }).fill('dev@dev.example.com')
  await page.getByLabel('指定 SSH 私钥').click()
  await expect(page.getByLabel('私钥文件')).toHaveValue('/tmp/panetide-test-key')
  await snap(page, 'manual')
  await page.getByText('开始连接').click()
  await expect(page.getByPlaceholder('入口账号')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '进入', exact: true })).toBeVisible()
  await snap(page, 'agents')
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await expect(page.locator('.app')).toBeVisible()
})
test('sidebar aligns the project and chat text with Desktop spacing', async ({ page }) => {
  await page.setViewportSize({ width: 1240, height: 998 })
  await login(page)
  await page.mouse.move(800, 350)
  await page.waitForTimeout(400)
  const rail = page.locator('.rail')
  const metrics = await rail.evaluate((el) => {
    const rect = (s: string) => el.querySelector(s)!.getBoundingClientRect()
    const mid = (s: string) => rect(s).y + rect(s).height / 2
    const rows = el.querySelectorAll('.nested')
    return {
      title: mid('.wordmark'),
      newChat: mid('.nav-actions button'),
      group:
        rect('.group button').x +
        parseFloat(getComputedStyle(el.querySelector('.group button')!).paddingLeft),
      project: rect('.project .nav-name span').x,
      chat: rect('.nested .nav-name span').x,
      recent: rect('.chat:not(.nested) .nav-name span').x,
      font: getComputedStyle(el.querySelector('.nested .nav-name')!).fontSize,
      row: rect('.nested').height,
      pitch: rows[1].getBoundingClientRect().y - rows[0].getBoundingClientRect().y,
      next: rect('[data-project=p1]').y - rows[rows.length - 1].getBoundingClientRect().y,
    }
  })
  console.log('Sidebar metrics', JSON.stringify(metrics))
  expect(metrics).toEqual({
    title: 68,
    newChat: 114,
    group: 13,
    project: 37,
    chat: 37,
    recent: 13,
    font: '14px',
    row: 30,
    pitch: 31,
    next: 39,
  })
  await snap(page, 'sidebar63')
})
test('active marker stays with the chat title clear of macOS window controls', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  await splitLegacy(page)
  await finishLayout(page)
  const first = page.locator('#pane-chat0 .handle')
  await first.click()
  const font = (s: string) =>
    page
      .locator(s)
      .first()
      .evaluate((el) => {
        const style = getComputedStyle(el)
        return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight]
      })
  expect(await font('.pane.active .handle span')).toEqual(await font('.chat.current .nav-name span'))
  await page.keyboard.press('Meta+b')
  await expect(page.locator('.rail-slot')).toHaveCSS('width', '0px')
  await expect(first).toHaveCSS('position', 'relative')
  const marker = () =>
    first.evaluate((el) => {
      const icon = el.parentElement!.querySelector('[aria-label="展开侧栏"]')!.getBoundingClientRect()
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el, '::before')
      return {
        x: rect.left + parseFloat(style.left),
        iconRight: icon.right,
        content: style.content,
        label: rect.left,
      }
    })
  const m = await marker()
  expect(m.content).not.toBe('none')
  expect(m.x).toBeGreaterThan(m.iconRight)
  expect(m.iconRight).toBeGreaterThan(80)
  expect(m.label - m.x).toBe(9)
  await snap(page, 'title63')
  await page.locator('.pane').last().locator('.handle').click()
  expect((await marker()).content).toBe('none')
  expect((await marker()).label).toBe(m.label)
  await page.keyboard.press('Meta+b')
  await expect(page.locator('.rail-slot')).toHaveCSS('width', '244px')
  await snap(page, 'workspace63')
})
test('project hover shows both actions, project click targets correct folder', async ({ page }) => {
  await login(page)
  const row = page.locator('[data-project="p0"]')
  await row.hover()
  await expect(row.locator('.row-tools')).toHaveCSS('opacity', '1')
  await expect(row.locator('.row-tools button')).toHaveCount(2)
  await expect(page.locator('.project-info')).toBeVisible()
  await snap(page, 'project-hover')
  await row.getByLabel(/更多操作/).click()
  await expect(page.getByText('置顶项目', { exact: true })).toBeVisible()
  await page.getByRole('menuitem', { name: '重命名项目' }).click()
  await expect(page.locator('.dialog .folder-button')).toHaveCount(0)
  await snap(page, 'project-rename')
  await page.locator('.dialog input').first().fill('远程开发')
  await page.locator('.dialog [type=submit]').click()
  await expect(row).toContainText('远程开发')
  await row.hover()
  await row.getByLabel(/新建对话/).click()
  await startChat(page)
  await expect(page.locator('.nested.current')).toContainText('新对话')
  await page.getByLabel('新增项目').click()
  await page.locator('.dialog input').first().fill('UI 验收')
  await snap(page, 'project-new')
  await page.locator('.dialog .folder-button').click()
  await page.getByRole('option', { name: 'Documents' }).click()
  await page.locator('.folder-picker').getByText('选择', { exact: true }).click()
  await page.locator('.dialog [type=submit]').click()
  await expect(page.locator('.project').last()).toContainText('UI 验收')
  const added = page.locator('.project').last()
  await added.hover()
  await added.getByLabel(/更多操作/).click()
  await page.getByRole('menuitem', { name: '移除项目' }).click()
  await expect(page.locator('.dialog')).toContainText('保留文件和对话')
  await expect(page.getByRole('checkbox')).not.toBeChecked()
  await page.locator('.dialog [type=submit]').click()
  await expect(page.locator('.project')).not.toContainText(['UI 验收'])
})
test('rearranges and resizes live panes without reattaching', async ({ page }) => {
  await login(page)
  const pane = page.locator('#pane-chat0')
  await drag(page, page.locator('.chat [data-chat="chat1"]').first(), pane, 0.92, 0.5)
  await expect(page.locator('.pane')).toHaveCount(2)
  await drag(
    page,
    page.locator('.chat [data-chat="chat2"]').first(),
    page.locator('#pane-chat1'),
    0.5,
    0.9,
  )
  await expect(page.locator('.pane')).toHaveCount(3)
  const right = page.locator('#pane-chat1')
  const left0 = (await pane.boundingBox())!
  const sash = page.locator('.sash.x').first()
  await drag(page, sash, pane, 0.76, 0.55)
  expect((await pane.boundingBox())!.width).toBeLessThan(left0.width)
  await drag(page, right.locator('.handle'), pane, 0.5, 0.5)
  expect((await right.boundingBox())!.x).toBeLessThan((await pane.boundingBox())!.x)
  await right.locator('.handle').dblclick()
  await expect(page.locator('.pane:visible')).toHaveCount(1)
  await right.locator('.handle').dblclick()
  await expect(page.locator('.pane:visible')).toHaveCount(3)
  await snap(page, 'panes')
  const stats = await page.evaluate(() => (window as any).stats)
  expect([stats.attach, stats.detach]).toEqual([3, 0])
  await page.reload()
  await expect(page.locator('.app')).toBeVisible()
  await expect(page.locator('.login-box')).toHaveCount(0)
  await expect(page.locator('.empty')).toHaveCount(0)
  await expect(page.locator('.pane')).toHaveCount(3)
  await right.locator('.handle').dblclick()
  await expect(page.locator('.pane:visible')).toHaveCount(1)
  await page.reload()
  await expect(right).toBeVisible()
  await expect(page.locator('.pane:visible')).toHaveCount(1)
  await right.locator('.handle').dblclick()
  await expect(page.locator('.pane:visible')).toHaveCount(3)
})
test('keyboard shortcuts use the input device and show all only searches the selected project', async ({
  page,
}) => {
  await login(page)
  await splitChat(page)
  await expect(page.locator('.sash.x')).toHaveCount(1)
  await splitChat(page, true)
  await expect(page.locator('.sash.y')).toHaveCount(1)
  await page.keyboard.press('Meta+1')
  await expect(page.locator('#pane-chat0')).toHaveClass(/active/)
  for (let i = 0; i < 2; i++) {
    await page.locator('[data-project="p0"]').hover()
    await page
      .locator('[data-project="p0"]')
      .getByLabel(/新建对话/)
      .click()
    await startChat(page)
    await expect(page.locator('.nav-line.nested')).toHaveCount(6)
    await expect(page.locator('.nested.current')).toContainText('新对话 ' + (6 + i))
  }
  await page.locator('.showall').click()
  await expect(page.locator('.results button')).toHaveCount(7)
  await page.getByPlaceholder('搜索此项目的聊天').fill('部署')
  await expect(page.locator('.results button')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Meta+k')
  await expect(page.locator('.results button')).toHaveCount(16)
})
test('routing retries do not replay input and another writer needs explicit takeover', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).startupExits = [74, 74, 72]
  })
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await openFirst(page)
  await expect(page.getByText('接管此会话')).toBeVisible()
  await snap(page, 'takeover')
  expect(await page.evaluate(() => (window as any).stats.takeover)).toEqual([false, false, false])
  await page.getByText('接管此会话').click()
  await expect(page.locator('.xterm-rows')).toContainText('OpenAI Codex')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  expect(await page.evaluate(() => (window as any).stats.takeover)).toEqual([false, false, false, true])
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})
test('observe a chat without sending any input before taking ownership', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).startupExits = [72]
  })
  await enter(page)
  await openFirst(page)
  await page.getByText('只读查看').click()
  await snap(page, 'watch')
  await expect(page.locator('.watch-only')).toBeVisible()
  await page.keyboard.type('ignored')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  await page.locator('.watch-only button').click()
  await expect
    .poll(() => page.evaluate(() => (window as any).stats.takeover))
    .toEqual([false, false, true])
})
test('independent settings pages, live previews and single-column plugin controls', async ({ page }) => {
  await login(page)
  await page.getByText('插件管理').click()
  await expect(page.locator('.plugin')).toHaveCount(4)
  await expect(page.locator('.board')).toHaveCSS('display', 'none')
  await expect(page.locator('.settings')).toHaveCSS('position', 'relative')
  await expect(page.locator('.plugin-search,.tiles,.hero,.tabs')).toHaveCount(0)
  await snap(page, 'plugins-off')
  await page.getByLabel('浏览器控制详情').click()
  await page.getByLabel('安装浏览器控制').click()
  await connectBrowser(page)
  await expect(
    page.locator('[data-plugin=browser][data-installed=true] .plugin-go, .plugin-removal'),
  ).toBeVisible()
  await snap(page, 'browser-plugin')
  await page.getByLabel('返回', { exact: true }).click()
  await expect(page.locator('[data-plugin=terminal]')).toHaveAttribute('data-installed', 'false')
  await snap(page, 'plugins-on')
  await page.getByText('外观设置').click()
  for (const name of ['深色', '浅色', '晨雾', '潮汐', '星云']) {
    await page.getByText(name, { exact: true }).click()
    await expect(page.locator('.themes button[aria-pressed=true]')).toHaveText(name)
  }
  await page.locator('.switch').first().click()
  await expect(page.locator('.app')).toHaveClass(/compact/)
  await page.getByText('设备管理').click()
  await page.locator('.server-name').click()
  await expect(page.locator('.settings')).toContainText('/home/dev/PaneTide/dev/workspace')
  await snap(page, 'remote')
  await page.locator('.profile-nav button').first().click()
  await page.getByLabel('编辑个人提示词').click()
  await page.getByLabel('个人提示词', { exact: true }).fill('优先使用中文')
  await snap(page, 'identity')
  await page.locator('.instructions .primary').click()
  await expect(page.locator('.toast')).toHaveText('已保存个人提示词')
  await page.keyboard.press('Escape')
  await expect(page.locator('.settings')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
})
test('keyboard, search, history, archive, logout', async ({ page }) => {
  await login(page)
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.type('sample')
  await expect.poll(() => page.evaluate(() => (window as any).stats.writes.join(''))).toContain('sample')
  await page.getByLabel('搜索聊天').click()
  await page.getByPlaceholder('搜索聊天、项目或设备').fill('部署')
  await expect(page.locator('.dialog.search .field')).toHaveCSS('flex-direction', 'row')
  await expect(page.locator('.results button')).toHaveCount(1)
  await snap(page, 'search')
  await page.locator('.results button').click()
  await expect(page.locator('.handle')).toContainText('自动部署流程')
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '归档', exact: true }).click()
  await expect(page.locator('.empty')).toBeVisible()
  await page.getByLabel('搜索聊天').click()
  await page.getByText('已归档').click()
  await page.locator('.results button').click()
  await expect(page.locator('.pane')).toHaveCount(1)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByText('清除 SSH 登录凭据', { exact: true }).click()
  await page.locator('.dialog [type=submit]').click()
  await expect(page.locator('.server-row')).toContainText('未连接')
  await page.reload()
  await expect(page.locator('.server-row')).toContainText('未连接')
  await expect(page.locator('.login-box')).toHaveCount(0)
})
test('server row shows only SSH user and shares failure state with offline details', async ({
  page,
}) => {
  await login(page)
  await page.addInitScript(() => {
    ;(window as any).restoreError = 'bash: line 1: /old/bin/enter: No such file or directory'
  })
  await page.reload()
  await page.getByText('设备管理', { exact: true }).click()
  const row = page.locator('.server-row').first()
  await expect(row.locator('small')).toHaveText('dev')
  await expect(row.locator('[data-status=failed]')).toHaveText('连接失败')
  await row.click()
  const detail = page.locator('.remote-detail')
  await expect(detail.locator('[data-status=failed]')).toHaveText('连接失败')
  await expect(detail.locator('.server-diagnostic .failure-details code')).not.toBeVisible()
  await expect(detail.locator('.server-diagnostic')).toContainText('启动环境不可用')
  await detail.getByText('查看详细信息').click()
  await expect(detail.locator('.server-diagnostic .failure-details code')).toContainText(
    '/old/bin/enter',
  )
  await expect(detail.locator('.dormant')).toContainText('Codex')
  await expect(detail.locator('.dormant button').first()).toBeDisabled()
  await snap(page, 'offline-server')
})
test('failed automatic login preserves an offline panel until the user reconnects', async ({ page }) => {
  await login(page)
  await page.addInitScript(() => {
    ;(window as any).restoreError = '登录信息已失效，请重新登录。'
  })
  await page.reload()
  await expect(page.locator('.offline-pane')).toContainText('登录信息已失效')
  await page.getByText('重试', { exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('登录信息已失效')
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.locator('.agent-picker')).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
  await login(page)
})
test('search renders only nearby rows and finds the final chat', async ({ page }) => {
  await page.evaluate(() => (window as any).populateChats(5000))
  await login(page)
  await page.locator('.search-chats').click()
  const results = page.locator('.results')
  await expect(results.locator('button').first()).toBeVisible()
  expect(await results.locator('button').count()).toBeLessThan(100)
  await results.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(results.getByText('历史对话4999', { exact: true })).toBeInViewport()
  await page.getByPlaceholder('搜索聊天、项目或设备').fill('历史对话4999')
  await expect(results.locator('button')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(page.locator('#pane-chat4999')).toBeVisible()
})
test('small windows keep long project and chat labels inside the sidebar and search', async ({
  page,
}) => {
  await page.setViewportSize({ width: 790, height: 610 })
  await login(page)
  const label = '项目名称很长的远程工作区'.repeat(6)
  const row = page.locator('[data-project="p0"]')
  await row.hover()
  await row.getByLabel(/更多操作/).click()
  await page.getByRole('menuitem', { name: '重命名项目' }).click()
  await expect(page.locator('.dialog .folder-button')).toHaveCount(0)
  await page.locator('.dialog input').first().fill(label)
  await page.locator('.dialog [type=submit]').click()
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '重命名' }).click()
  await page.locator('.dialog input').first().fill(label)
  await page.locator('.dialog [type=submit]').click()
  await page.keyboard.press('Meta+k')
  await page.getByPlaceholder('搜索聊天、项目或设备').fill('名称很长')
  await expect(page.locator('.results button')).toHaveCount(4)
  for (const selector of ['.nav-scroll', '.dialog', '.results', '.pane-bar']) {
    expect(
      await page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1)
  }
  await snap(page, 'small-search')
})
test('local-only wallpaper persists across login and clears', async ({ page }) => {
  await login(page)
  await page.getByText('外观设置').click()
  page.on('console', (m) => {
    if (m.type() === 'warning') console.log(m.text())
  })
  await page.getByText('壁纸', { exact: true }).first().click()
  const upload = page.locator('.backgrounds [type=file]')
  await upload.setInputFiles('src-tauri/icons/icon.png')
  await expect(page.getByLabel('本机壁纸', { exact: true })).toHaveAttribute('aria-pressed', 'true')
  const image = (selector: string) =>
    page.locator(selector).evaluate((el) => getComputedStyle(el, '::before').backgroundImage)
  await expect.poll(() => image('.workspace-backdrop')).toContain('blob:')
  const firstURL = await image('.workspace-backdrop')
  expect(await image('.theme-preview')).toBe(firstURL)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByText('清除 SSH 登录凭据', { exact: true }).click()
  await page.locator('.dialog [type=submit]').click()
  await reconnect(page)
  await expect(page.locator('.login-page')).toBeVisible()
  expect(await image('.workspace-backdrop')).toBe(firstURL)
  const backdrop = await page.locator('.workspace-backdrop').elementHandle()
  await enter(page)
  await page.getByText('外观设置').click()
  expect(await backdrop!.evaluate((el) => el.isConnected)).toBe(true)
  expect(await image('.workspace-backdrop')).toBe(firstURL)
  await page.reload()
  await expect(page.locator('.app')).toBeVisible()
  await expect(page.locator('.login-box')).toHaveCount(0)
  await expect(page.locator('main')).toHaveAttribute('data-page', 'appearance')
  await expect(page.getByLabel('本机壁纸', { exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByLabel('清除本机壁纸').click()
  await expect(page.getByLabel('本机壁纸', { exact: true })).toHaveCount(0)
})
test('nine terminals, nested drags, Esc cancel, bounded live PTY fits', async ({ page }) => {
  await page.setViewportSize({ width: 1640, height: 1030 })
  await login(page)
  const pane = (k: number) => page.locator('#pane-chat' + k)
  const add = async (index: number, target: number, x: number, y: number) => {
    const chat = page.locator('.chat [data-chat="chat' + index + '"]').last()
    await chat.scrollIntoViewIfNeeded()
    await drag(page, chat, pane(target), x, y)
    await expect(pane(index)).toBeVisible()
  }
  await add(1, 0, 0.94, 0.5)
  await add(2, 1, 0.94, 0.5)
  for (let k = 0; k < 3; k++) {
    await add(k + 3, k, 0.5, 0.93)
    await add(k + 6, k + 3, 0.5, 0.92)
  }
  await expect(page.locator('.pane')).toHaveCount(9)
  await expect(page.locator('.opening')).toHaveCount(0)
  await snap(page, 'nine-terminals')
  const initial = await pane(0).boundingBox()
  const first = page.locator('.sash.x').last()
  const sash = (await first.boundingBox())!
  await page.mouse.move(sash.x, sash.y + 50)
  await page.mouse.down()
  await page.mouse.move(sash.x - 114, sash.y + 80, { steps: 12 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(async () => (await pane(0).boundingBox())!.width).toBe(initial!.width)
  await page.mouse.move(sash.x, sash.y + 78)
  await page.mouse.down()
  const initialResize = await page.evaluate(() => (window as any).stats.resize)
  await page.evaluate(() => {
    const w = window as any
    w.timings = []
    w.measuring = true
    let last = 0
    function frame(t: number) {
      if (last) w.timings.push(t - last)
      last = t
      if (w.measuring) requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })
  // Playwright WebKit can deliver the entire gesture inside a couple of animation
  // frames. Pace the mouse ticks to exercise layout over a sustained drag.
  for (let i = 0; i < 108; i++) {
    const offset = -40 + Math.cos(((i + 1) * Math.PI) / 18) * 100
    await page.mouse.move(sash.x + offset, sash.y + 79)
    if (i % 2 === 0) await page.evaluate(() => new Promise(requestAnimationFrame))
  }
  const during = await page.evaluate(() => (window as any).stats.resize)
  expect(during).toBe(initialResize)
  await page.mouse.up()
  const timing = await page.evaluate(() => {
    const w = window as any
    w.measuring = false
    const timings = w.timings.sort((a: number, b: number) => a - b)
    return {
      count: timings.length,
      p50: timings[Math.floor(timings.length * 0.5)],
      p95: timings[Math.floor(timings.length * 0.95)],
      stats: w.stats,
    }
  })
  console.log('Interaction sample (headless rAF, ms)', JSON.stringify(timing))
  expect(timing.count).toBeGreaterThanOrEqual(50)
  expect([timing.stats.attach, timing.stats.detach]).toEqual([9, 0])
  expect((await pane(0).boundingBox())!.width).toBeGreaterThan(initial!.width)
  await expect
    .poll(() => page.evaluate(() => (window as any).stats.resize))
    .toBeGreaterThan(initialResize)
})
test('server draft cancellation, rescan, manual validation and back', async ({ page }) => {
  await expect(page.locator('.agent-picker')).toBeVisible()
  await page.getByText('切换服务器').click()
  await page.getByLabel('地址', { exact: true }).fill('discard.example.com:88888')
  await page.getByText('开始连接').click()
  await expect(page.getByRole('alert')).toContainText('端口范围')
  await expect(page.getByLabel('地址', { exact: true })).toHaveAttribute('aria-invalid', 'true')
  await snap(page, 'address-invalid')
  await page.locator('.quick-host').first().click()
  await page.evaluate(() => {
    ;(window as any).scanError = '检测超时'
  })
  await page.getByLabel('重新检测', { exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('检测超时')
  await page.evaluate(() => {
    ;(window as any).scanError = ''
    ;(window as any).agents = []
  })
  await page.getByLabel('重新检测', { exact: true }).click()
  await expect(page.locator('.catalog-row')).toHaveCount(6)
  await page.evaluate(() => {
    delete (window as any).agents
  })

  await page.getByRole('button', { name: '添加 Codex', exact: true }).click()
  await page.getByRole('button', { name: '关联已有应用 Codex', exact: true }).click()
  await expect(page.locator('.folder-picker')).toBeVisible()
  await page.getByLabel('关闭目录选择器').click()
  await page.getByLabel('重新检测', { exact: true }).click()
  await expect(page.locator('.agent-list')).toContainText('Codex')
  await page.getByText('启动设置').click()
  await page.locator('.agent-picker .code').last().fill('/tmp')
  await expect(page.locator('.agent-list')).toHaveCount(0)
  await page.getByText('切换服务器').click()
  await expect(page.locator('.quick-host').first()).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
})
test('select another installed terminal with no Codex tools', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).agents = [
      { kind: 'codex', name: 'Codex', version: '0.180.0', path: '/usr/bin/codex', problem: '未登录' },
      { kind: 'claude', name: 'Claude Code', version: '2.0.0', path: '/opt/claude', problem: '' },
      { kind: 'qoder', name: 'Qoder', version: '1.0.0', path: '/opt/qoder', problem: '' },
    ]
  })
  await page.getByLabel('重新检测', { exact: true }).click()
  await expect(page.locator('.agent-list button').first()).toBeDisabled()
  await expect(page.locator('.agent-list [aria-pressed=true]')).toContainText('Claude Code')
  await page.getByText('Qoder', { exact: true }).click()
  await expect(page.locator('.agent-list [aria-pressed=true]')).toContainText('Qoder')
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await openFirst(page)
  await expect(page.locator('.termhost')).toBeVisible()
  await expect(page.getByText('插件管理')).toBeVisible()
  await expect(page.locator('.compose-input')).toHaveCount(0)
})
test('server picker creation, navigation, hidden folders, defaults and split snapshots', async ({
  page,
}) => {
  await login(page)
  await page.getByLabel('新增项目').click()
  await page.locator('.dialog .folder-button').click()
  await expect(page.getByRole('option', { name: 'Project' })).toBeVisible()
  await snap(page, 'picker')
  await page.getByLabel('显示隐藏文件夹').click()
  await expect(page.getByRole('option', { name: '.ssh' })).toBeVisible()
  await page.getByRole('option', { name: 'Project' }).dblclick()
  await page.getByPlaceholder('搜索当前目录').fill('Pane')
  await expect(page.getByRole('option')).toHaveCount(1)
  await page.getByLabel('清空搜索').click()
  await page.getByRole('button', { name: '新建文件夹' }).click()
  await page.getByLabel('新文件夹名称').fill('Docs')
  await page.getByLabel('确认新建').click()
  await expect(page.getByRole('alert')).toContainText('同名')
  await page.getByLabel('新文件夹名称').fill('项目资料')
  await snap(page, 'mkdir')
  await page.getByLabel('确认新建').click()
  await expect(page.getByRole('option', { name: '项目资料' })).toHaveAttribute('aria-selected', 'true')
  await page.locator('.folder-picker').getByText('选择', { exact: true }).click()
  await expect(page.locator('.dialog input').first()).toHaveValue('项目资料')
  await snap(page, 'project-selected')
  await page.getByRole('button', { name: '创建项目' }).click()
  const project = page.locator('.project').last()
  await project.hover()
  await project.getByLabel(/新建对话/).click()
  await startChat(page)
  await expect(page.locator('.active .handle')).toHaveAttribute('title', '/home/dev/Project/项目资料')
  await splitChat(page)
  await expect(page.locator('.pane')).toHaveCount(2)
  await expect(page.locator('.active .handle')).toHaveAttribute('title', '/home/dev/Project/项目资料')
  await page.keyboard.press('Meta+n')
  await startChat(page)
  await expect(page.locator('.active .handle')).toHaveAttribute(
    'title',
    '/home/dev/PaneTide/dev/workspace',
  )
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').click()
  await page.locator('.directory-row').filter({ hasText: '默认工作目录' }).click()
  await page.getByLabel('输入路径').click()
  await page.getByLabel('目录路径').fill('/etc')
  await page.getByLabel('前往目录').click()
  await expect(page.getByRole('alert')).toContainText('没有访问')
  await page.getByLabel('目录路径').fill('~/Project')
  await page.getByLabel('前往目录').click()
  await page.getByRole('option', { name: 'Docs' }).click()
  await page.locator('.folder-picker').getByText('选择', { exact: true }).click()
  await page.keyboard.press('Meta+n')
  await startChat(page)
  await expect(page.locator('.active .handle')).toHaveAttribute('title', '/home/dev/Project/Docs')
})
test('account devices can name this computer in remote settings without changing the SSH target', async ({
  page,
}) => {
  await login(page)
  await page.getByText('设备管理').click()
  await page.locator('.station-row').first().click()
  const button = page.getByLabel('编辑本机名称')
  const field = page.getByLabel('本机名称', { exact: true })
  await expect(button).toHaveText('MacBook Pro')
  await button.click()
  await field.fill('临时名称')
  await field.press('Escape')
  await expect(button).toHaveText('MacBook Pro')
  await button.click()
  await field.fill('  书房 Mac  ')
  await field.press('Enter')
  await expect(button).toHaveText('书房 Mac')
  await page.getByLabel('返回设备管理').click()
  await expect(page.locator('.server-row')).toContainText('devbox')
  await snap(page, 'device-name')
  await page.locator('.profile-nav>button').first().click()
  await expect(page.locator('.profile-nav')).not.toContainText('书房 Mac')
  await page.getByText('设备管理').click()
  await page.locator('.station-row').first().click()
  await expect(button).toHaveText('书房 Mac')
  await page.setViewportSize({ width: 725, height: 760 })
  await button.click()
  await snap(page, 'device-edit-small')
  await field.fill('书房 Mac 测试长名称'.repeat(4))
  await page.getByLabel('保存本机名称').click()
  expect(
    await page.locator('.machine-detail').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBeTruthy()
  await button.click()
  await field.fill('')
  await page.getByLabel('保存本机名称').click()
  await expect(button).toHaveText('MacBook Pro')
})
test('personal settings never duplicate server and device management', async ({ page }) => {
  await login(page)
  await page.locator('.profile-nav>button').first().click()
  await expect(page.locator('.personal-preview')).toHaveCount(1)
  await expect(page.getByText('键盘快捷键')).toBeVisible()
  await expect(page.locator('.settings')).not.toContainText(/额度|默认目录|设备名称|服务器访问/)
})
test('right-click move preserves the live terminal, chat id, and project menu actions', async ({
  page,
}) => {
  await login(page)
  const row = page.locator('.nested [data-chat="chat0"]')
  await row.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '移到项目' })).toHaveCount(0)
  await snap(page, 'move')
  await page.getByRole('menuitem', { name: '移出项目' }).click()
  const pane = page.locator('#pane-chat0 .handle')
  await expect(pane).toHaveAttribute('title', '~/projects/PaneTide设计')
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '移到项目' }).hover()
  await expect(page.locator('.destination-menu [role=menuitem]')).toHaveCount(1)
  await page.locator('.destination-menu').getByText('PaneTide设计').click()
  await expect(pane).toHaveAttribute('title', '~/projects/PaneTide设计')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await page.locator('[data-project="p1"]').scrollIntoViewIfNeeded()
  await expect(page.locator('.chat [data-chat="chat0"]').first()).toBeInViewport()
  await drag(
    page,
    page.locator('.chat [data-chat="chat0"]').first(),
    page.locator('[data-project="p1"]'),
    0.42,
    0.5,
  )
  await expect(page.locator('#pane-chat0 .handle')).toHaveAttribute('title', '~/projects/PaneTide设计')
  await page.locator('[data-project="p0"]').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '在项目中搜索' }).click()
  await expect(page.locator('.results')).toContainText('调研并设计远程 Codex 入口')
  expect(await page.evaluate(() => (window as any).stats.detach)).toBe(0)
})
test('sidebar activity and unread states are local and do not send input to Codex', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).backgroundStatus = {
      chat1: 'working',
      chat2: 'waiting',
      chat4: 'sleeping',
      chat5: 'working',
    }
  })
  await login(page)
  await expect(page.locator('.project .chat-status[data-status=waiting]')).toBeVisible()
  await expect(page.locator('.chat .chat-status[data-status=waiting]')).toBeVisible()
  await expect(page.locator('.activity-ring').first()).toBeVisible()
  await snap(page, 'activity')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})
test('connection rings stay at the right edge and vertically centered for both row sizes', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).keepOpening = true
  })
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await openFirst(page)
  await expect(page.locator('.screen > .opening')).toBeVisible()
  await expect(page.locator('.screen > .opening')).toHaveText('正在恢复对话…')
  await page.keyboard.press('Meta+n')
  await startChat(page, false)
  await expect(page.locator('.current .activity-ring')).toBeVisible()
  const selected = page.locator('.current')
  async function verify(wide: boolean) {
    const r = await selected.evaluate((node) => {
      const row = node.getBoundingClientRect()
      const status = node.querySelector('.chat-status')!.getBoundingClientRect()
      const label = node.querySelector('.nav-name span')!.getBoundingClientRect()
      return {
        vertical: Math.abs(row.y + row.height / 2 - status.y - status.height / 2),
        right: row.right - status.right,
        gap: status.left - label.right,
      }
    })
    expect(r.vertical).toBeLessThan(1)
    expect(r.right).toBeGreaterThanOrEqual(8)
    expect(r.right).toBeLessThanOrEqual(wide ? 38 : 14)
    expect(r.gap).toBeGreaterThanOrEqual(6)
  }
  await page.mouse.move(600, 300)
  await verify(false)
  await snap(page, 'connecting')
  await selected.hover()
  await verify(true)
  await page.mouse.move(600, 300)
  await page.locator('.app').evaluate((el: HTMLElement) => {
    el.style.setProperty('--rail', '190px')
    el.classList.add('compact')
  })
  await selected
    .locator('.nav-name span')
    .evaluate((el) => (el.textContent = '测试超长标题加载中'.repeat(12)))
  await verify(false)
  await snap(page, 'connecting-narrow')
})
test('right-click on a terminal uses its own selection and pastes only on request', async ({ page }) => {
  await page.evaluate(() => {
    const w = window as any
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          w.copied = text
        },
        readText: async () => 'local-paste',
      },
    })
  })
  await login(page)
  const term = page.locator('.termhost').first()
  await term.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '全选', exact: true }).click()
  await term.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '复制', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).copied)).toContain('OpenAI Codex')
  await term.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '粘贴', exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).stats.writes.join('')))
    .toContain('local-paste')
})

test('chat menu has one archive, red delete, cancellation and remote rejection', async ({ page }) => {
  await login(page)
  const row = page.locator('.nested [data-chat=chat0]')
  await row.click({ button: 'right' })
  const menu = page.locator('.conversation-menu')
  await expect(menu).not.toContainText(/标为未读|标为已读|更改工作目录|复制工作目录/)
  await expect(menu).not.toContainText('始终保持运行')
  await expect(menu).toContainText('复制对话 ID')
  const items = menu.getByRole('menuitem')
  await expect(items.nth(-2)).toHaveText('归档')
  await expect(items.last()).toHaveText('删除')
  expect(await items.last().evaluate((el) => getComputedStyle(el).color)).toBe(
    await page.locator('.app').evaluate((el) => {
      const n = document.createElement('span')
      n.style.color = 'var(--danger)'
      el.append(n)
      const color = getComputedStyle(n).color
      n.remove()
      return color
    }),
  )
  await snap(page, 'menu-clean')
  await items.last().click()
  await expect(page.getByRole('checkbox')).not.toBeChecked()
  await snap(page, 'confirm-delete')
  await page.getByText('取消', { exact: true }).click()
  await expect(row).toBeVisible()
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await page.evaluate(() => {
    ;(window as any).failDelete = true
  })
  await page.locator('.dialog.delete .destructive').click()
  const warning = page.locator('.dialog.delete [role=alert]')
  await expect(warning).toContainText('另一台设备')
  await expect(warning).toBeInViewport()
  await expect(page.locator('.toast').filter({ hasText: '另一台设备' })).toHaveCount(0)
  await snap(page, 'delete-error')
  await page.locator('.delete-native').click()
  await expect(warning).toHaveCount(0)
  await page.locator('.dialog.delete .destructive').click()
  await expect(warning).toBeVisible()
  await expect(page.getByRole('checkbox')).toBeChecked()
  await page.locator('.delete-native').click()
  await expect(row).toBeVisible()
  await page.evaluate(() => {
    ;(window as any).failDelete = false
  })
  await page.locator('.dialog.delete .destructive').click()
  await expect(row).toHaveCount(0)
  await expect(page.locator('.empty')).toBeVisible()
  expect(await page.evaluate(() => (window as any).deleted)).toEqual({ chatId: 'chat0', native: false })
})
test('archived chat can be permanently removed via search', async ({ page }) => {
  await login(page)
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '归档', exact: true }).click()
  await page.getByLabel('搜索聊天').click()
  await page.getByText('已归档').click()
  await page.locator('.results button').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await page.getByRole('checkbox').check()
  await expect(page.locator('.dialog.delete .destructive')).toHaveText('永久删除')
  await snap(page, 'confirm-permanent')
  await page.locator('.dialog.delete .destructive').click()
  await expect(page.locator('.dialog.delete')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).deleted)).toEqual({ chatId: 'chat0', native: true })
})

test('wheel never sends keys into an unrecognized native screen', async ({ page }) => {
  await login(page)
  const host = page.locator('.termhost').first()
  await host.hover()
  await page.mouse.wheel(0, -120)
  await page.mouse.wheel(0, 120)
  await host.click()
  await page.keyboard.type('hello')
  await expect.poll(() => page.evaluate(() => (window as any).stats.writes.join(''))).toBe('hello')
  await expect(page.locator('.history-scroll')).toHaveCount(0)
})

test('keeps more than four switched terminals for 30 minutes each, with no reattach', async ({
  page,
}) => {
  await page.clock.install()
  await login(page)
  const switchChat = async (n: number) => {
    await page
      .locator('[data-chat="chat' + n + '"]')
      .last()
      .click()
    await expect(page.locator('.pane.active .xterm-rows')).toContainText('chat' + n)
  }
  const stats = () => page.evaluate(() => (window as any).stats)
  for (let i = 1; i <= 6; i++) await switchChat(i)
  expect(await stats()).toMatchObject({ attach: 7, detach: 0 })
  await page.clock.fastForward(20 * 60_000)
  await switchChat(0)
  await expect(page.locator('.active .xterm-helper-textarea')).toBeFocused()
  await switchChat(6)
  expect(await stats()).toMatchObject({ attach: 7, detach: 0 })
  await page.clock.fastForward(11 * 60_000)
  await expect.poll(stats).toMatchObject({ attach: 7, detach: 5 })
  await switchChat(0)
  expect(await stats()).toMatchObject({ attach: 7, detach: 5 })
  await page.getByLabel('对话操作', { exact: true }).click()
  await page.getByRole('menuitem', { name: '移出工作区' }).click()
  await expect.poll(stats).toMatchObject({ detach: 6 })
  await switchChat(1)
  expect(await stats()).toMatchObject({ attach: 8 })
})

test('desktop composer keeps native output and routes live slash commands, settings and drafts', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const box = page.getByLabel('给 Codex 发送消息')
  await expect(box).toBeFocused()
  const writes = () => page.evaluate(() => (window as any).stats.writes as string[])
  await expect(page.locator('.xterm-rows')).toContainText('已整理好')
  await expect(page.locator('.chat-status[data-status="time"]')).toHaveCount(0)
  await box.fill('多行消息')
  await box.press('Shift+Enter')
  await box.pressSequentially('draft')
  await expect(box).toHaveValue('多行消息\ndraft')
  await page.getByLabel('模型与思考强度').click()
  await expect(page.getByLabel('思考强度', { exact: true })).toHaveValue('1')
  await snap(page, 'composer-model')
  await expect(page.locator('[data-speed="ultrafast"]')).toHaveCount(0)
  await page.getByRole('button', { name: '快速模式', exact: true }).click()
  await expect
    .poll(writes)
    .toContain('\x1b[200~/model gpt-6.3-astra --reasoning=medium --speed=priority\x1b[201~\r')
  await expect(page.locator('.model-flyout')).toBeVisible()
  await page.getByLabel('思考强度', { exact: true }).press('ArrowRight')
  await expect
    .poll(writes)
    .toContain('\x1b[200~/model gpt-6.3-astra --reasoning=high --speed=standard\x1b[201~\r')
  await page.locator('.model-name').click()
  await page.getByText('Test Next').click()
  await expect
    .poll(writes)
    .toContain('\x1b[200~/model test-next --reasoning=low --speed=standard\x1b[201~\r')
  await page.getByLabel('调整权限').click()
  await expect(page.getByRole('option', { name: /只读/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /完全访问权限/ })).toContainText('服务器')
  await snap(page, 'composer-permissions')
  await page.getByRole('button', { name: '关闭菜单' }).click()
  await expect(box).toBeEditable()
  await expect(box).toHaveValue('多行消息\ndraft')
  await box.press('Enter')
  await expect.poll(writes).toContain('\x1b[200~多行消息\ndraft\x1b[201~\r')
  await box.press('/')
  await expect(page.getByRole('option', { name: /future/ })).toBeVisible()
  await snap(page, 'composer-slash')
  await page.getByRole('option', { name: /status/ }).click()
  await expect.poll(writes).toContain('\x1b[B\r')
  await page.evaluate(() => (window as any).echo('confirmation'))
  await expect(box).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Allow this command?')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
})

test('attachments are explicit, stay on failed upload and use the current terminal', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const box = page.getByLabel('给 Codex 发送消息')
  await box.fill('请检查这两个文件')
  await page.getByLabel('附件文件').setInputFiles(['src-tauri/icons/icon.png', 'package.json'])
  await expect(page.locator('.composer-file')).toHaveCount(2)
  expect(await page.evaluate(() => (window as any).attachments.length)).toBe(0)
  await snap(page, 'composer-attachments')
  await page.evaluate(() => {
    ;(window as any).uploadFailure = '上传失败'
  })
  await box.press('Enter')
  await expect(page.getByRole('alert')).toContainText('上传失败')
  await expect(box).toHaveValue('请检查这两个文件')
  await page.evaluate(() => {
    ;(window as any).uploadFailure = null
  })
  await box.press('Enter')
  await expect(box).toHaveValue('')
  const files = await page.evaluate(() => (window as any).attachments)
  expect(files.length).toBe(2)
  expect(files[0]['x-chat']).toBe('chat0')
  expect(files[0].bytes).toBeGreaterThan(100)
  await expect
    .poll(() => page.evaluate(() => (window as any).stats.writes.at(-1)))
    .toContain(
      'icon.png\x1b[201~\x1b[200~请检查这两个文件\n/home/dev/.panetide/tmp/uploads/test/package.json\x1b[201~\r',
    )
})

test('plugin choices survive restart and sign out, reconnect and clear after last uninstall', async ({
  page,
}) => {
  await login(page)
  const show = () => page.getByText('插件管理').click()
  const back = () => page.getByLabel('返回', { exact: true }).click()
  await show()
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  const ready = page.locator('[data-terminal-ready]')
  await expect(ready).toBeVisible()
  await expect(page.getByText('远程登录', { exact: true })).toHaveCount(0)
  await expect(page.getByText('连接已验证')).toHaveCount(0)
  await page.getByLabel('命令执行权限').click()
  await page.getByRole('menuitemradio', { name: '每次询问' }).click()
  await expect(page.getByLabel('命令执行权限')).toHaveText('每次询问')
  await snap(page, 'plugin-terminal')
  await back()
  await page.getByLabel('安装电脑控制').click()
  await chooseApp(page, '选择允许的应用', '计算器')
  await expect(
    page.locator('[data-plugin=desktop][data-installed=true] .plugin-go, .plugin-removal'),
  ).toBeVisible()
  await page.getByLabel('电脑控制详情').click()
  await expect(page.getByLabel('允许已关联的个人设备使用')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('main')).toHaveAttribute('data-page', 'plugins')
  await expect(page.locator('.termhost')).toHaveCount(0)
  await expect(page.locator('.link-indicator')).toHaveCount(0)
  await expect(page.locator('[data-plugin=desktop]')).toHaveAttribute('data-installed', 'true')
  await page.getByLabel('终端控制详情').click()
  await expect(ready).toBeVisible()
  await expect(page.getByLabel('命令执行权限')).toHaveText('每次询问')
  await page.getByText('测试回连').click()
  await expect(page.getByText('回连已验证')).toBeVisible()
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').click()
  await expect(page.getByLabel('允许访问个人设备')).toHaveCount(0)
  await expect(page.getByText('测试回连')).toHaveCount(0)
  await page.evaluate(() => {
    ;(window as any).failConnect = true
    ;(window as any).disconnectPlugin()
    window.dispatchEvent(new Event('online'))
  })
  await expect(page.getByText('连接中断')).toBeVisible()
  await page.evaluate(() => {
    ;(window as any).failConnect = false
    window.dispatchEvent(new Event('online'))
  })
  await expect(page.getByText('连接中断')).toHaveCount(0)
  await page.getByLabel('返回服务器列表').click()
  await page.locator('.server-name').first().click()
  await page.getByText('清除 SSH 登录凭据', { exact: true }).click()
  await page.locator('.dialog [type=submit]').click()
  await expect(page.locator('.server-row')).toContainText('未连接')
  await page.reload()
  await reconnect(page)
  await login(page)
  await show()
  await expect(page.locator('[data-plugin=terminal]')).toHaveAttribute('data-installed', 'true')
  await expect(page.locator('.link-indicator')).toHaveCount(0)
  for (const name of ['终端控制', '电脑控制']) {
    await page.getByLabel(name + '详情').click()
    await page.getByRole('button', { name: '卸载插件' }).click()
    await page.getByText('确认卸载').click()
    await expect(page.getByLabel('安装' + name)).toBeVisible()
  }
  await page.reload()
  await expect(page.locator('main')).toHaveAttribute('data-page', 'plugins')
  await expect(page.locator('.plugin-install')).toHaveCount(4)
  await expect(page.locator('.link-indicator')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).attempts)).toBe(1)
})
test('opacity drag previews in settings and persists without rerouting the terminal', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await expect(page.locator('.compose-input')).toBeVisible()
  const tint = () =>
    page
      .locator('.app')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor)
  const initial = await tint()
  expect(
    await page.locator('.workspace-backdrop').evaluate((el) => getComputedStyle(el, '::before').filter),
  ).toBe('none')
  await page.getByText('外观设置').click()
  await expect(page.getByRole('switch', { name: '界面动效' })).toBeInViewport({ ratio: 1 })
  await page.getByRole('button', { name: '壁纸', exact: true }).click()
  await snap(page, 'appearance-wall')
  const opacity = page.getByLabel('背景不透明度')
  await opacity.scrollIntoViewIfNeeded()
  const rect = (await opacity.boundingBox())!
  await page.mouse.move(rect.x + rect.width * 0.8, rect.y + rect.height / 2)
  await page.mouse.down()
  await page.mouse.move(rect.x + rect.width * 0.22, rect.y + rect.height / 2, { steps: 12 })
  await expect(page.locator('.settings')).toBeVisible()
  await expect(page.locator('.theme-preview')).toBeVisible()
  await expect(page.locator('.compose-input')).toBeHidden()
  // Painting is synchronized to display frames. A change from the initial
  // color can be an intermediate pointer sample on a loaded WebKit process.
  await expect
    .poll(() =>
      opacity.evaluate((el) => {
        const current = (el as HTMLInputElement).valueAsNumber
        const painted = parseFloat(document.documentElement.style.getPropertyValue('--alpha'))
        return current >= 35 && current <= 42 && current === painted
      }),
    )
    .toBe(true)
  await expect(page.locator('.app')).not.toHaveCSS('background-color', initial)
  // WebKit can retain the old computed style of a display:none subtree.
  // Compare the two live surfaces and then compare the actual page on return.
  const changed = await page
    .locator('.terminal-sample')
    .evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(changed).not.toBe(initial)
  await expect(page.locator('.app')).toHaveCSS('background-color', changed)
  await snap(page, 'opacity-live')
  await page.mouse.up()
  await expect(page.locator('.app')).toHaveCSS('background-color', changed)
  await page.getByLabel('窗口不透明度').fill('86')
  await expect.poll(() => page.evaluate(() => (window as any).windowOpacity)).toBe(86)
  await page.getByLabel('背景模糊').fill('14')
  await expect
    .poll(() =>
      page.locator('.workspace-backdrop').evaluate((e) => getComputedStyle(e, '::before').filter),
    )
    .toBe('blur(14px)')
  await page.keyboard.press('Escape')
  await snap(page, 'opacity-result')
  await expect.poll(tint).toBe(changed)
  await expect(page.locator('.compose-input')).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await page.reload()
  await openFirst(page)
  await expect.poll(tint).toBe(changed)
  await page.getByText('外观设置').click()
  await expect(page.getByLabel('窗口不透明度')).toHaveValue('86')
  await expect(page.getByLabel('背景模糊')).toHaveValue('14')
  await page.getByRole('button', { name: '毛玻璃', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).glass)).toBe(true)
  await expect(page.getByLabel('背景模糊')).toHaveCount(0)
  await snap(page, 'appearance-glass')
  await page.getByRole('button', { name: '纯色', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).glass)).toBe(false)
  await expect(opacity).toHaveCount(0)
  await expect(page.locator('.theme-preview')).toBeVisible()
  const windowAlpha = page.getByLabel('窗口不透明度')
  const box = await windowAlpha.boundingBox()
  await windowAlpha.click({ position: { x: box!.width * 0.4, y: box!.height / 2 } })
  await expect(page.locator('[data-field="windowOpacity"] output')).not.toHaveText('100%')
  await page.getByRole('button', { name: '恢复默认' }).click()
  await expect(windowAlpha).toHaveValue('100')
  await expect(page.locator('[data-field="windowOpacity"] output')).toHaveText('100%')
})

test('Command+B toggles once per press and keeps background pixels stable during the slide', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  const box = page.locator('.compose-input')
  await box.fill('草稿')
  await page.mouse.move(570, 300)
  await page.waitForTimeout(450)
  const sample = () => page.screenshot({ clip: { x: 855, y: 370, width: 80, height: 60 } })
  const rail = page.locator('.rail-drag')
  await expect(rail.locator('button')).toHaveCount(2)
  const toggle = (await rail.getByLabel('折叠侧栏').boundingBox())!
  expect(toggle.y + toggle.height / 2).toBe(16)
  expect(toggle.x + toggle.width / 2).toBe(222)
  await snap(page, 'rail62')
  const baseline = await sample()
  const before = await page.evaluate(() => (window as any).stats.resize)
  await page.keyboard.down('Meta')
  await page.keyboard.down('b')
  for (let i = 0; i < 5; i++) {
    await page.keyboard.down('b')
    expect((await sample()).equals(baseline)).toBe(true)
  }
  await page.keyboard.up('b')
  await page.keyboard.up('Meta')
  await expect(page.locator('.rail-slot')).toHaveCSS('width', '0px')
  await expect.poll(() => page.evaluate(() => (window as any).stats.resize)).toBe(before + 1)
  await page.keyboard.press('Meta+b')
  for (let i = 0; i < 4; i++) expect((await sample()).equals(baseline)).toBe(true)
  await expect(page.locator('.rail-slot')).toHaveCSS('width', '244px')
  await expect.poll(() => page.evaluate(() => (window as any).stats.resize)).toBe(before + 2)
  await expect(box).toHaveValue('草稿')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})
test('motion follows display scheduling and respects both reduced motion settings', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await login(page)
  const section = page.locator('.nav-scroll > .nav-fold > .nav-fold-content').first()
  const toggle = page.getByRole('button', { name: '项目', exact: true })
  const motion = page.getByRole('switch', { name: '界面动效' })
  const before = await page.evaluate(() => (window as any).stats)
  const samples = await page.evaluate(async () => {
    const stamps: number[] = []
    const events = new Set<string>()
    const capture = (e: AnimationEvent) => events.add(e.animationName)
    document.addEventListener('animationstart', capture)
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve))
    for (const selector of [
      '.group button',
      '.group button',
      '.tools button:nth-child(2)',
      '.tools button:nth-child(1)',
      '.tools button:nth-child(1)',
    ]) {
      const start = await frame()
      document.querySelector<HTMLElement>(selector)!.click()
      let last = start
      do {
        const next = await frame()
        stamps.push(next - last)
        last = next
      } while (last - start < 270)
    }
    document.removeEventListener('animationstart', capture)
    stamps.sort((a, b) => a - b)
    return {
      events: Array.from(events),
      count: stamps.length,
      p95: stamps[Math.floor(0.95 * stamps.length)],
    }
  })
  console.log('Motion sample (headless rAF, ms)', JSON.stringify(samples))
  expect(samples.events).toEqual(expect.arrayContaining(['fold-in', 'fold-out', 'content-in']))
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(section).toHaveCSS('animation-name', 'fold-in')
  await expect(page.locator('.settings')).toHaveCount(0)
  await page.getByText('外观设置').click()
  await motion.click()
  await expect(section).toHaveCSS('animation-name', 'none')
  await motion.click()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(section).toHaveCSS('animation-name', 'none')
  await toggle.click()
  await expect(section).toBeHidden()
  await toggle.click()
  await expect(section).toBeVisible()
  await page.keyboard.press('Escape')
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({
    attach: before.attach,
    detach: before.detach,
  })
})

test('trackpad bursts keep drafts pinned and reveal pending approvals', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, historyRows: Array(100).fill('older') })
  })
  await login(page)
  const box = page.locator('.compose-input')
  await box.fill('留在本地的草稿')
  const host = page.locator('.termhost')
  const writes = () => page.evaluate(() => (window as any).stats.writes)
  const scroll = (n: number) =>
    host.evaluate((el, n) => {
      for (let i = 0; i < n; i++)
        el.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, deltaMode: 1, deltaY: -1, cancelable: true }),
        )
    }, n)
  const y = (await box.boundingBox())!.y
  await scroll(7)
  const reader = page.locator('.history-scroll')
  const row = await host
    .locator('.xterm-rows>div')
    .first()
    .evaluate((el) => el.getBoundingClientRect().height)
  await expect
    .poll(() => reader.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBe(7 * row)
  expect(await writes()).toEqual([])
  await expect(box).toHaveValue('留在本地的草稿')
  expect((await box.boundingBox())!.y).toBeCloseTo(y)
  await box.press('Enter')
  await expect.poll(writes).toEqual(['\x1b[200~留在本地的草稿\x1b[201~\r'])
  await expect(reader).toHaveCount(0)
  await expect(box).toHaveValue('')
  await box.fill('需要保留的内容')
  await scroll(1)
  await expect(reader).toBeVisible()
  await page.evaluate(() => (window as any).echo('confirmation'))
  await expect(reader).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Allow this command?')
  await expect(box).toHaveCount(0)
  expect((await writes()).length).toBe(1)
  await page.evaluate(() => (window as any).echo('input'))
  await expect(box).toHaveValue('需要保留的内容')
})

test('dragging reasoning effort previews locally and applies only once at release', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await page.getByLabel('模型与思考强度').click()
  const effort = page.getByRole('slider', { name: '思考强度' })
  await expect(effort).toHaveValue('1')
  const initial = (await effort.boundingBox())!
  const y = initial.y + initial.height / 2
  const left = initial.x + 14
  const width = initial.width - 28
  await page.mouse.move(left + width / 5, y)
  await page.mouse.down()
  await page.mouse.move(left + width, y, { steps: 9 })
  await expect(effort).toHaveAttribute('aria-valuetext', '超高')
  await page.mouse.move(left + width * 0.6, y + 30, { steps: 7 })
  await expect(effort).toHaveAttribute('aria-valuetext', '极高')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  await page.mouse.up()
  await expect(page.locator('.model-flyout')).toBeVisible()
  await expect
    .poll(() => page.evaluate(() => (window as any).stats.writes))
    .toEqual(['\x1b[200~/model gpt-6.3-astra --reasoning=xhigh --speed=standard\x1b[201~\r'])
})

test('one shared server menu survives pane switches, account changes and refreshes on revision only', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const reads = () => page.evaluate(() => (window as any).modelCalls)
  await expect.poll(reads).toBe(1)
  const open = async () => {
    await page.locator('.pane.active .model-trigger').click()
    await expect(page.locator('.catalog-loader')).toHaveCount(0)
    await page.locator('.model-name').click()
  }
  await open()
  await expect(page.getByText('Test Next')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.locator('[data-chat="chat1"]').last().click()
  await expect(page.locator('.active .compose-input')).toBeEditable()
  await open()
  await page.keyboard.press('Escape')
  await page.getByLabel('同步历史').click()
  await expect(page.getByText('项目和会话已同步')).toBeVisible()
  expect(await reads()).toBe(1)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByText('清除 SSH 登录凭据', { exact: true }).click()
  await page.locator('.dialog [type=submit]').click()
  await reconnect(page)
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await openFirst(page)
  await expect(page.locator('.active .compose-input')).toBeEditable()
  await open()
  await expect(page.getByText('Test Next')).toBeVisible()
  expect(await reads()).toBe(1)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    w.catalogRevision = 'r2'
    w.modelName = 'New from server'
  })
  await page.getByLabel('同步历史').click()
  await expect.poll(reads).toBe(2)
  await open()
  await expect(page.getByText('New from server')).toBeVisible()
  expect(await reads()).toBe(2)
})

test('terminal paste edits the local draft, dropped files and pasted images stay local until send', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: async () => '中间' },
    })
  })
  await login(page)
  const box = page.locator('.compose-input')
  const host = page.locator('.termhost')
  await box.fill('头尾')
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1))
  await host.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '粘贴', exact: true }).click()
  await expect(box).toHaveValue('头中间尾')
  await expect(box).toBeFocused()
  await box.evaluate((el) => {
    const dt = new DataTransfer()
    dt.items.add(new File(['file contents'], 'note.txt', { type: 'text/plain' }))
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: dt })
    el.dispatchEvent(drop)
    const images = new DataTransfer()
    const data = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      ),
      (s) => s.charCodeAt(0),
    )
    images.items.add(new File([data], 'pasted.png', { type: 'image/png' }))
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: images })
    el.dispatchEvent(paste)
  })
  await expect(page.locator('.composer-file')).toHaveCount(2)
  await expect(page.locator('.composer-file img')).toHaveJSProperty('naturalWidth', 1)
  await page.getByLabel('移除 note.txt').click()
  await expect(page.locator('.composer-file')).toHaveCount(1)
  await page.getByLabel('移除 pasted.png').click()
  await expect(page.locator('.composer-file')).toHaveCount(0)
  await host.click()
  await expect(box).toBeFocused()
  expect(await page.evaluate(() => (window as any).attachments)).toEqual([])
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('the model and effort use one target and speeds follow the actual provider', async ({ page }) => {
  await page.evaluate(() => {
    const w = window as any
    w.compose = true
    w.speeds = [
      { id: 'priority', name: 'Fast' },
      { id: 'ultrafast', name: 'Ultra Fast' },
    ]
  })
  await login(page)
  await page.locator('.model-trigger').click()
  const name = page.locator('.model-name')
  await expect(name).toContainText('GPT-6.3 Astra')
  await expect(page.locator('.model-strength')).toHaveText('中')
  await snap(page, 'speeds')
  await name.click()
  await expect(page.locator('.model-options')).toBeVisible()
  await expect(page.getByLabel('返回思考强度')).toHaveCount(0)
  await page.locator('.model-option[aria-pressed=true]').click()
  await page.getByRole('button', { name: '生成速度' }).click()
  await snap(page, 'provider-speeds')
  await page.getByRole('button', { name: 'Ultrafast' }).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).stats.writes.at(-1)))
    .toContain('--reasoning=medium --speed=ultrafast')
})

test('native live window resizing keeps the same draft and coalesces changes under backpressure', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true, resizeDelay: 84 })
  })
  await login(page)
  const box = page.locator('.compose-input')
  await box.fill('保留这段文字')
  await page.waitForTimeout(250)
  const count = () => page.evaluate(() => (window as any).stats.resize)
  const initial = await count()
  await page.evaluate(() => window.dispatchEvent(new Event('panetide:resize-start')))
  const pane = page.locator('.pane.active')
  const width = (await pane.boundingBox())!.width
  for (let i = 1; i <= 14; i++) {
    await page.setViewportSize({ width: 1280 - 19 * i, height: 824 - 8 * i })
    await page.evaluate(() => new Promise(requestAnimationFrame))
  }
  await page.waitForTimeout(210)
  expect((await pane.boundingBox())!.width).toBeLessThan(width - 200)
  await expect(box).toHaveValue('保留这段文字')
  const during = await count()
  // One fit at the pause. A stream of intermediate grids makes the TUI jump.
  expect(during - initial).toBe(1)
  await page.evaluate(() => window.dispatchEvent(new Event('panetide:resize-end')))
  await page.waitForTimeout(160)
  expect(await count()).toBeLessThanOrEqual(during + 1)
  const final = await page.evaluate(() => {
    const w = window as any
    const log = w.resizeLog
    const last = log.at(-1)
    const screen = document.querySelector('.xterm-screen')!.getBoundingClientRect()
    const host = document.querySelector('.termhost')!.getBoundingClientRect()
    return {
      peak: w.peakInFlight,
      duplicate: log.some(
        (v: any, i: number) => i && v.cols === log[i - 1].cols && v.rows === log[i - 1].rows,
      ),
      cols: last.cols,
      fit: host.width - screen.width,
      blankRows: host.height - screen.height,
      painted: document.querySelectorAll('.xterm-rows>div').length,
      rows: last.rows,
    }
  })
  expect(final.peak).toBe(1)
  expect(final.duplicate).toBe(false)
  expect(final.fit).toBeLessThan(30)
  expect(final.fit).toBeGreaterThanOrEqual(0)
  expect(final.blankRows).toBeLessThan(26)
  expect(final.painted).toBe(final.rows)
  await expect(box).toHaveValue('保留这段文字')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
})

test('legacy first paint uses launch metadata and never types a permission query', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, legacyStatus: true, launchAccess: 'auto' })
  })
  await login(page)
  const trigger = page.getByLabel('调整权限')
  await expect(trigger).toHaveText('帮我批准')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  await trigger.click()
  await expect(trigger).toHaveText('只读')
  await page.keyboard.press('Escape')
  await expect(trigger).toHaveText('只读')
})
test('horizontal divider keeps lower editor, model and permissions still until release', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true, fullRows: true })
  })
  await login(page)
  await splitLegacy(page, true)
  await finishLayout(page)
  const lower = page.locator('.pane').last()
  const editor = lower.locator('.compose-input')
  await editor.fill('保持位置')
  await page.waitForTimeout(350)
  const initial = (await editor.boundingBox())!
  const transcript = lower.locator('.xterm-rows > div').filter({ hasText: '已整理好当前工作区' })
  const textTop = (await transcript.boundingBox())!.y
  const count = () => page.evaluate(() => (window as any).stats.resize)
  const before = await count()
  const sash = (await page.locator('.sash.y').boundingBox())!
  const x = sash.x + sash.width / 2
  await page.mouse.move(x, sash.y)
  await page.mouse.down()
  for (const dy of [-45, -110, -85, -10, 67, 36]) {
    await page.mouse.move(x, sash.y + dy, { steps: 5 })
    await page.evaluate(() => new Promise(requestAnimationFrame))
    expect(Math.abs((await editor.boundingBox())!.y - initial.y)).toBeLessThan(1)
    expect(Math.abs((await transcript.boundingBox())!.y - textTop)).toBeLessThan(1)
    await expect(lower.locator('.permission-button')).toHaveText('只读')
    await expect(lower.locator('.model-trigger span')).toHaveText('GPT-6.3 Astra')
    expect(await count()).toBe(before)
  }
  await page.mouse.up()
  await expect.poll(count).toBe(before + 2)
  await expect(editor).toHaveValue('保持位置')
  await expect(lower.locator('.permission-button')).toHaveText('只读')
})
test('a clipped reviewer and stale notices cannot replace the actual access during resize', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true })
  })
  await login(page)
  const access = page.locator('.permission-button span')
  const status = (text: string) =>
    page.evaluate((text) => {
      const rule = '─'.repeat(28)
      const lines = [
        '• Permission selection requested: Full Access',
        '',
        rule,
        '› Ask Codex to do anything',
        rule,
        text,
      ]
      ;(window as any).terminalOutput('\x1b[2J\x1b[H' + lines.join('\r\n') + '\x1b[4;3H')
    }, text)
  await status('Workspace · Ask for approval · GPT-6.3 Astra medium')
  await expect(access).toHaveText('请求批准')
  const count = await page.evaluate(() => (window as any).stats.resize)
  await page.setViewportSize({ width: 991, height: 642 })
  await expect.poll(() => page.evaluate(() => (window as any).stats.resize)).toBeGreaterThan(count)
  await status('Workspace · A…')
  await page.waitForTimeout(70)
  await expect(access).toHaveText('请求批准')
  await status('Read Only · Ask for approval · GPT-6.3 Astra medium')
  await expect(access).toHaveText('只读')
  await status('Workspace · Approve for me · GPT-6.3 Astra medium')
  await expect(access).toHaveText('帮我批准')
})
test('compact panes show current access without querying the CLI and restore from settings', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  await drag(
    page,
    page.locator('.chat [data-chat="chat1"]').first(),
    page.locator('#pane-chat0'),
    0.92,
    0.5,
  )
  await page.setViewportSize({ width: 930, height: 680 })
  await finishLayout(page)
  const access = page.locator('.permission-button span')
  await expect(access).toHaveText(['只读', '只读'])
  await expect(access.first()).toBeVisible()
  await expect(page.locator('.model-trigger span').first()).toHaveText('GPT-6.3 Astra')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  await snap(page, 'compact-access')
  await page.getByText('外观设置').click()
  await page.reload()
  await expect(page.locator('main')).toHaveAttribute('data-page', 'appearance')
  await expect(page.locator('.termhost')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('.pane')).toHaveCount(2)
  await expect(page.locator('.empty')).toHaveCount(0)
})
test('permission order maps keyboard and clicks to original TUI actions without implicit confirmation', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, legacyStatus: true })
  })
  await login(page)
  const button = page.getByLabel('调整权限')
  const box = page.locator('.compose-input')
  await box.fill('尚未发送')
  const open = async () => {
    await button.click()
    await expect(page.locator('.permissions')).toHaveAttribute('aria-busy', 'false')
    await expect(page.locator('.permissions b')).toHaveText([
      '只读',
      '请求批准',
      '帮我批准',
      '完全访问权限',
    ])
    await expect(page.locator('.permissions button').first()).toHaveAttribute('aria-selected', 'true')
  }
  const writes = () => page.evaluate(() => (window as any).stats.writes as string[])
  await open()
  await page.getByRole('option', { name: /完全访问权限/ }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toBeVisible()
  await expect(confirm.getByText('取消')).toBeFocused()
  await expect(button).toContainText('只读')
  await expect(box).toHaveValue('尚未发送')
  await snap(page, 'full-access')
  expect((await writes()).at(-1)).toBe('\x1b[A\r')
  await page.keyboard.press('Escape')
  await expect(confirm).toHaveCount(0)
  await expect(button).toContainText('只读')
  expect((await writes()).at(-1)).toBe('\x1b')
  await open()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await expect(confirm).toBeVisible()
  await confirm.getByText('启用完全访问', { exact: true }).click()
  await expect(button).toContainText('完全访问')
  await expect(button).toHaveAttribute('data-unrestricted', 'true')
  await open()
  await page.evaluate(() => {
    ;(window as any).deferChoice = true
  })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(button).toHaveAttribute('aria-busy', 'true')
  await expect(button).toContainText('请求批准')
  expect((await writes()).at(-1)).toBe('\x1b[A'.repeat(3) + '\r')
  await page.evaluate(() => (window as any).confirmChoice())
  await expect(button).toHaveAttribute('aria-busy', 'false')
  await expect(button).toContainText('请求批准')
  await expect(box).toHaveValue('尚未发送')
  await expect(box).toBeFocused()
})
test('settings are independent and the entry screen keeps the selected look', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const draft = page.locator('.compose-input')
  await draft.fill('不应出现在设置背后')
  await page.getByText('外观设置').click()
  await expect(page.locator('.board')).toBeHidden()
  await page.getByText('潮汐', { exact: true }).click()
  await page.getByLabel('背景不透明度').fill('72')
  await page.getByLabel('窗口不透明度').fill('90')
  await page.getByText('插件管理').click()
  await expect(page.locator('main')).toHaveAttribute('data-page', 'plugins')
  await expect(page.locator('.board')).toHaveCSS('display', 'none')
  await snap(page, 'ocean-settings')
  const tint = await page.locator('.app').evaluate((el) => getComputedStyle(el).backgroundColor)
  await page.keyboard.press('Escape')
  await expect(draft).toHaveValue('不应出现在设置背后')
  await expect(page.locator('.app')).toHaveCSS('background-color', tint)
  await expect(page.locator('.board')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(page.locator('.pane')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(page.locator('main')).toHaveAttribute('data-page', 'chat')
  await snap(page, 'ocean-chat')
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByText('清除 SSH 登录凭据', { exact: true }).click()
  await page.locator('.dialog [type=submit]').click()
  await reconnect(page)
  await expect(page.locator('.app')).toHaveCSS('background-color', tint)
  await page.reload()
  await reconnect(page)
  await expect(page.locator('.app')).toHaveCSS('background-color', tint)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'ocean')
  expect(await page.evaluate(() => (window as any).windowOpacity)).toBe(90)
  await snap(page, 'ocean-login')
})

test('first visit and explicit home keep the welcome screen, reopening a chat keeps the draft', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await enter(page)
  await expect(page.locator('.empty')).toHaveText('欢迎来到 PaneTide')
  await expect(page.locator('.empty button,.compose-input,.termhost,.empty input')).toHaveCount(0)
  await expect(page.locator('.empty .brand-mark')).toBeVisible()
  const checkCenter = async () => {
    await page.locator('.empty').evaluate(async (el) => {
      await Promise.all(
        el.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {})),
      )
    })
    await expect
      .poll(() =>
        page.locator('.empty').evaluate((el) => {
          const area = el.getBoundingClientRect(),
            img = el.querySelector('.brand-mark')!.getBoundingClientRect(),
            title = el.querySelector('h1')!.getBoundingClientRect()
          return Math.max(
            ...[
              img.x + img.width / 2 - area.x - area.width / 2,
              title.x + title.width / 2 - area.x - area.width / 2,
              (img.top + title.bottom - area.top - area.bottom) / 2,
            ].map(Math.abs),
          )
        }),
      )
      .toBeLessThan(1.1)
  }
  await checkCenter()
  await snap(page, 'welcome')
  await page.getByLabel('折叠侧栏').click()
  await checkCenter()
  await page.getByLabel('展开侧栏').click()
  await page.getByText('外观设置').click()
  await page.getByText('浅色', { exact: true }).click()
  await page.getByRole('button', { name: '纯色', exact: true }).click()
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
  await snap(page, 'welcome-light')
  await expect(page.locator('.empty')).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
  await openFirst(page)
  const draft = page.locator('.compose-input')
  await draft.fill('回到首页再回来')
  await page.getByLabel('返回首页').click()
  await expect(page.locator('.board')).toBeHidden()
  await openFirst(page)
  await expect(draft).toBeVisible()
  await expect(draft).toHaveValue('回到首页再回来')
  await page.getByLabel('返回首页').click()
  await expect(page.locator('.empty')).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({
    attach: 1,
    detach: 0,
    writes: [],
  })
  await page.reload()
  await expect(page.locator('.empty')).toBeVisible()
  await expect(page.locator('.login-page,.termhost')).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'gpt-light')
  const white = await page
    .locator('.app main')
    .evaluate((node) => getComputedStyle(node).backgroundColor)
  expect(white).toMatch(/^(rgb\(255, 255, 255\)|color\(srgb 1 1 1\))$/)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByText('清除 SSH 登录凭据', { exact: true }).click()
  await page.locator('.dialog [type=submit]').click()
  await reconnect(page)
  await expect(page.locator('.app main')).toHaveCSS('background-color', white)
  await page.waitForTimeout(340)
  await snap(page, 'login-light')
})

test('drags the native window by empty space, preserves terminal text, menus and editors', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await enter(page)
  const drags = () => page.evaluate(() => (window as any).windowDrags || 0)
  await page.locator('.empty').click()
  await page.locator('.empty').click({ position: { x: 32, y: 234 } })
  expect(await drags()).toBe(2)
  await openFirst(page)
  await expect(page.locator('.compose-input')).toBeVisible()
  const term = page.locator('.termhost')
  await term.click({ position: { x: 30, y: 8 } })
  await page.locator('.compose-input').fill('草稿')
  await page.locator('.model-trigger').click()
  await page.keyboard.press('Escape')
  expect(await drags()).toBe(2)
  await term.click({ position: { x: 28, y: 242 } })
  await term.click({ position: { x: 580, y: 10 } })
  expect(await drags()).toBe(4)
  await term.click({ position: { x: 600, y: 10 }, modifiers: ['Shift'] })
  await page.getByText('插件管理').click()
  await page.locator('.settings').click({ position: { x: 10, y: 200 } })
  expect(await drags()).toBe(5)
  await page.keyboard.press('Escape')
  await expect(page.locator('.compose-input')).toHaveValue('草稿')
})

test('live frames keep board, terminal and composer on the same window edge', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const input = page.locator('.compose-input')
  await input.fill('窗口与输入框一起移动')
  await page.waitForTimeout(400)
  await page.evaluate(() => {
    const rect = (s: string) => document.querySelector(s)!.getBoundingClientRect()
    const last = rect('.pane').bottom - rect('.compose-shell').bottom
    const original = rect('.termhost').y
    const audit = { samples: 0, edge: 0, input: 0, start: 0, cols: new Set<number>() }
    const sample = () => {
      const b = rect('.board'),
        p = rect('.pane'),
        c = rect('.compose-shell')
      audit.samples++
      audit.edge = Math.max(audit.edge, Math.abs(p.right - b.right), Math.abs(b.bottom - p.bottom))
      audit.input = Math.max(audit.input, Math.abs(b.bottom - c.bottom - last))
      audit.start = Math.max(audit.start, Math.abs(rect('.termhost').y - original))
      audit.cols.add(rect('.termhost').width)
    }
    const observer = new ResizeObserver(sample)
    observer.observe(document.querySelector('.board')!)
    const frame = () => {
      sample()
      id = requestAnimationFrame(frame)
    }
    let id = requestAnimationFrame(frame)
    ;(window as any).finishAudit = () => {
      observer.disconnect()
      cancelAnimationFrame(id)
      window.dispatchEvent(new Event('panetide:resize-end'))
      return { ...audit, cols: audit.cols.size }
    }
    window.dispatchEvent(new Event('panetide:resize-start'))
  })
  for (let i = 0; i <= 32; i++) {
    const diff = 16 - Math.abs(16 - i)
    await page.setViewportSize({ width: 1280 - 24 * diff, height: 824 - 11 * diff })
    await page.evaluate(() => new Promise(requestAnimationFrame))
    if (i === 16) await snap(page, 'live-resize')
  }
  const audit = await page.evaluate(() => (window as any).finishAudit())
  console.log('Live window alignment (css px)', JSON.stringify(audit))
  expect(audit.samples).toBeGreaterThan(25)
  expect(audit.edge).toBeLessThan(1)
  expect(audit.input).toBeLessThan(1)
  expect(audit.start).toBeLessThan(1)
  expect(audit.cols).toBeGreaterThan(12)
  await expect(input).toHaveValue('窗口与输入框一起移动')
})

test('picker expands from the trigger and interpolates notches without double smoothing precise input', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, extraModels: 16 })
  })
  await login(page)
  await page.locator('.model-trigger').click()
  const panel = page.locator('.model-flyout')
  const lightning = page.locator('.tier'),
    name = page.locator('.model-name')
  await expect(lightning).toHaveAttribute('data-speed', 'fast')
  await expect(lightning).toHaveAttribute('aria-pressed', 'false')
  await expect(page.locator('.speed-options')).toHaveCount(0)
  const mark = (await lightning.boundingBox())!,
    title = (await name.boundingBox())!
  expect(mark.x + mark.width).toBeLessThanOrEqual(title.x)
  const motion = await panel.evaluate(async (el) => {
    const points: number[][] = []
    const sample = () => {
      const b = el.getBoundingClientRect()
      points.push([b.right, b.bottom, b.height])
    }
    await new Promise(requestAnimationFrame)
    sample()
    el.querySelector<HTMLButtonElement>('.model-name')!.click()
    const start = performance.now()
    while (performance.now() - start < 320) {
      await new Promise(requestAnimationFrame)
      sample()
    }
    const range = (i: number) =>
      Math.max(...points.map((x) => x[i])) - Math.min(...points.map((x) => x[i]))
    return {
      x: range(0),
      y: range(1),
      h: range(2),
      steps: new Set(points.map((x) => Math.round(x[2]))).size,
    }
  })
  console.log('Picker motion', JSON.stringify(motion))
  expect(motion.x).toBeLessThan(2)
  expect(motion.y).toBeLessThan(2)
  expect(motion.steps).toBeGreaterThan(3)
  expect(motion.h).toBeGreaterThan(150)
  const options = page.locator('.model-options')
  const result = await options.evaluate(async (el) => {
    const wheel = (n: number) =>
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: n }))
    const ys = [el.scrollTop]
    wheel(120)
    const start = performance.now()
    while (performance.now() - start < 260) {
      await new Promise(requestAnimationFrame)
      ys.push(el.scrollTop)
    }
    return {
      levels: new Set(ys).size,
      forward: ys.every((y, i) => i === 0 || y >= ys[i - 1]),
      end: ys.at(-1),
      precise: wheel(3.5),
    }
  })
  console.log('Picker wheel sample', JSON.stringify(result))
  expect(result.levels).toBeGreaterThan(4)
  expect(result).toMatchObject({ forward: true, end: 120, precise: true })
  await snap(page, 'model-scroll')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(
    await options.evaluate((el) =>
      el.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120, deltaMode: 1 }),
      ),
    ),
  ).toBe(true)
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('local history scrolls in pixels, reuses one snapshot and never sends wheel keys or an old approval', async ({
  page,
}) => {
  await page.evaluate(() => {
    const rows = Array.from(
      { length: 5000 },
      (_, i) =>
        '\x1b[38;5;4m•\x1b[0m  远程终端输出 ' +
        String(i + 1).padStart(4, '0') +
        '   \x1b[2m保留颜色和空格\x1b[0m',
    )
    rows[4998] = '\x1b[48;5;238m› 回看我的输入\x1b[0m'
    Object.assign(window, { compose: true, historyRows: rows, historyDelay: 64 })
  })
  await login(page)
  const area = page.locator('.compose-input')
  await area.fill('本机草稿')
  await page.waitForTimeout(220)
  const bottom = (await area.boundingBox())!.y
  const wheel = (delta: number, count = 1) =>
    page.locator('.termhost').evaluate(
      (host, { delta, count }) => {
        for (let i = 0; i < count; i++)
          host.dispatchEvent(new WheelEvent('wheel', { deltaY: delta, cancelable: true, bubbles: true }))
      },
      { delta, count },
    )
  const scroller = page.locator('.history-scroll')
  const pos = () => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  const reads = () => page.evaluate(() => (window as any).historyCalls)
  const writes = () => page.evaluate(() => (window as any).stats.writes)
  const now = Date.now()
  await wheel(-4, 3)
  await expect(scroller).toBeVisible()
  await expect.poll(pos).toBe(12)
  console.log('First history paint incl. simulated 64 ms delay, test controller ms', Date.now() - now)
  await wheel(-3)
  await expect.poll(pos).toBe(15)
  expect(await reads()).toBe(1)
  const sample = await scroller.evaluate(async (viewport) => {
    const samples = [viewport.scrollTop]
    const start = performance.now()
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -224, cancelable: true, bubbles: true }))
    while (performance.now() - start < 300) {
      await new Promise(requestAnimationFrame)
      samples.push(viewport.scrollTop)
    }
    return {
      n: new Set(samples).size,
      monotonic: samples.every((p, i) => !i || p <= samples[i - 1]),
      distance: samples[0] - samples.at(-1)!,
    }
  })
  console.log('Local terminal scroll', JSON.stringify(sample))
  expect(sample.n).toBeGreaterThan(4)
  expect(sample.monotonic).toBe(true)
  expect(sample.distance).toBe(224)
  await expect(page.locator('.history-lines').last()).toContainText('5000')
  await expect(page.locator('.history-lines [data-message]')).toContainText('回看我的输入')
  await expect(page.locator('.history-lines .xterm-fg-4').first()).toBeAttached()
  await expect(page.locator('.history-live')).not.toContainText('Ask Codex')
  await snap(page, 'local-scroll')
  await scroller.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(page.locator('.history-lines').first()).toContainText('0001')
  const count = await page.locator('.history-lines>div').count()
  expect(count).toBeLessThan(220)
  expect(await writes()).toEqual([])
  expect((await area.boundingBox())!.y).toBe(bottom)
  await area.press('Escape')
  await expect(scroller).toHaveCount(0)
  await expect(area).toHaveValue('本机草稿')
  await wheel(-32)
  await expect(scroller).toBeVisible()
  expect(await reads()).toBe(1)
  await wheel(120)
  await expect(scroller).toHaveCount(0)
  await wheel(-60)
  await expect(scroller).toBeVisible()
  await page.evaluate(() => (window as any).echo('confirmation'))
  await expect(scroller).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Allow this command?')
  await expect(area).toHaveCount(0)
  expect(await writes()).toEqual([])
  await page.evaluate(() => (window as any).echo('input'))
  await expect(area).toHaveValue('本机草稿')
})

test('one wheel tick in an inactive pane survives a delayed snapshot and resize without taking focus', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      resizeEcho: true,
      historyRows: Array.from({ length: 250 }, (_, i) => 'history ' + i),
      historyDelay: 360,
    })
  })
  await login(page)
  await drag(
    page,
    page.locator('.chat [data-chat="chat1"]').first(),
    page.locator('#pane-chat0'),
    0.92,
    0.5,
  )
  await finishLayout(page)
  const left = page.locator('#pane-chat0'),
    right = page.locator('#pane-chat1')
  const box = right.locator('.compose-input')
  await box.fill('继续在右边输入')
  const screen = left.locator('.screen')
  const reader = left.locator('.history-scroll')
  const offset = () => reader.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  await screen.hover({ position: { x: 7, y: 93 } })
  await page.mouse.wheel(0, -16)
  await expect.poll(() => page.evaluate(() => (window as any).historyCalls)).toBe(1)
  await page.setViewportSize({ width: 1150, height: 760 })
  await expect(reader).toBeVisible({ timeout: 3000 })
  await expect.poll(offset).toBe(16)
  await expect(box).toBeFocused()
  await expect(right.locator('.history-scroll')).toHaveCount(0)
  await expect(box).toHaveValue('继续在右边输入')
  await snap(page, 'inactive-scroll')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('abandoning a history request keeps the terminal and the next conversation independent', async ({
  page,
}) => {
  await page.evaluate(
    () => Object.assign(window, { compose: true, historyRows: ['私有历史'], historyDelay: 420 }) && true,
  )
  await login(page)
  const area = page.locator('.compose-input')
  await area.fill('独立草稿')
  await page.waitForTimeout(160)
  await page
    .locator('.termhost')
    .evaluate((el) =>
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -10, cancelable: true, bubbles: true })),
    )
  await page.locator('[data-chat=chat1]').last().click()
  await expect(page.locator('.active .compose-input')).toBeEditable()
  await page.waitForTimeout(480)
  await expect(page.locator('.history-scroll')).toHaveCount(0)
  await expect(page.locator('.active')).not.toContainText('私有历史')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  await openFirst(page)
  await expect(page.locator('.active .compose-input')).toHaveValue('独立草稿')
})

test('long sidebars keep a fixed scroll extent and usable last chat without mounting every menu', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).extraChats = 500
  })
  await enter(page)
  const list = page.locator('.nav-scroll')
  const tail = page.locator('[data-chat=extra-chat-499]')
  const move = () =>
    list.evaluate((el) => {
      el.scrollTop = el.scrollHeight
      return el.scrollHeight
    })
  await expect(page.locator('.chat-block').first()).toBeVisible()
  await expect(tail).toHaveCount(0)
  const before = await move()
  expect(before).toBeGreaterThan(500 * 32)
  await expect(tail).toBeVisible()
  await tail.click()
  await expect(page.locator('.active .handle')).toHaveText('长列表对话 499')
  await tail.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '重命名' })).toBeVisible()
  await page.keyboard.press('Escape')
  expect(await move()).toBe(before)
  const rows = await page.locator('.nav-scroll .chat').count()
  expect(rows).toBeLessThan(110)
  console.log('Long sidebar mounted rows', rows, 'scrollHeight', before)
  await snap(page, 'long-sidebar')
  await page.getByRole('button', { name: '最近', exact: true }).click()
  await expect(tail).toHaveCount(0)
  await page.getByRole('button', { name: '最近', exact: true }).click()
  await page.waitForTimeout(280)
  expect(await move()).toBe(before)
  await expect(tail).toBeVisible()
  await page.getByText('外观设置').click()
  await page.locator('.switch').first().click()
  expect(await move()).toBeLessThan(before)
  await expect(tail).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
})

test('continuous wheel input advances every burst, reverses immediately and stops on direct interaction', async ({
  page,
}) => {
  await page.evaluate(() => Object.assign(window, { compose: true, extraModels: 48 }) && true)
  await login(page)
  await page.locator('.model-trigger').click()
  await page.locator('.model-name').click()
  const scroll = page.locator('.model-options')
  await page.waitForTimeout(270)
  const result = await scroll.evaluate(async (el) => {
    const wheel = (y: number) =>
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: y, cancelable: true, bubbles: true }))
    const frame = () => new Promise(requestAnimationFrame)
    const ys: number[] = []
    for (let i = 0; i < 10; i++) {
      wheel(80)
      await frame()
      ys.push(el.scrollTop)
    }
    wheel(-120)
    const from = el.scrollTop
    await frame()
    await frame()
    const reverse = el.scrollTop
    el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))
    const stopped = el.scrollTop
    await frame()
    await frame()
    return { ys, from, reverse, stopped, after: el.scrollTop }
  })
  expect(result.ys.at(-1)!).toBeGreaterThan(200)
  expect(result.ys.every((v, i) => i < 2 || v > result.ys[i - 1])).toBe(true)
  expect(result.reverse).toBeLessThan(result.from)
  expect(result.after).toBe(result.stopped)
})

test('the split edges stay joined and compact composer spacing changes continuously', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  await splitLegacy(page)
  await expect(page.locator('.compose-shell')).toHaveCount(2)
  const left = page.locator('.pane').first()
  await left.locator('.compose-input').fill('分屏缩放')
  await page.waitForTimeout(320)
  const before = await page.evaluate(() => (window as any).stats.resize)
  await page.evaluate(() => window.dispatchEvent(new Event('panetide:resize-start')))
  const points: { w: number; host: number; input: number; bottom: number }[] = []
  for (const width of [
    1270, 1245, 1235, 1225, 1215, 1205, 1185, 1010, 910, 885, 875, 865, 855, 845, 825, 799, 830, 1000,
    1180,
  ]) {
    await page.setViewportSize({ width, height: 690 })
    await page.evaluate(() => new Promise(requestAnimationFrame))
    const m = await page.evaluate(() => {
      const [a, b] = Array.from(document.querySelectorAll('.pane'), (p) => p.getBoundingClientRect())
      const sash = document.querySelector('.sash')!.getBoundingClientRect()
      const edge = document.querySelector('.board')!.getBoundingClientRect()
      const c = document.querySelector('.compose-shell')!.getBoundingClientRect()
      const input = document.querySelector('.compose-input')!.getBoundingClientRect()
      const term = document.querySelector('.termhost')!.getBoundingClientRect()
      return {
        w: a.width,
        edge: Math.max(
          Math.abs(a.right - sash.x),
          Math.abs(sash.right - b.x),
          Math.abs(edge.right - b.right),
        ),
        bottom: a.bottom - c.bottom,
        center: Math.abs(c.x + c.width / 2 - a.x - a.width / 2),
        input: input.top,
        host: term.y,
      }
    })
    expect(m.edge, JSON.stringify({ width, ...m })).toBeLessThan(1.01)
    expect(m.center).toBeLessThan(1)
    const last = points.at(-1)
    if (last && Math.abs(m.w - last.w) <= 6) {
      expect(Math.abs(m.bottom - last.bottom)).toBeLessThan(1)
      expect(Math.abs(m.host - last.host), JSON.stringify({ width, last, m })).toBeLessThan(1.2)
      expect(Math.abs(m.input - last.input)).toBeLessThan(2)
    }
    points.push(m)
    if (width === 799) await snap(page, 'compact-split')
  }
  const during = await page.evaluate(() => (window as any).stats.resize)
  // A paused gesture (e.g. a screenshot) can fit both terminals once.
  expect(during - before).toBeLessThanOrEqual(2)
  await page.evaluate(() => window.dispatchEvent(new Event('panetide:resize-end')))
  await expect(left.locator('.compose-input')).toHaveValue('分屏缩放')
  await page.waitForTimeout(180)
  expect((await page.evaluate(() => (window as any).stats.resize)) - during).toBeLessThanOrEqual(2)
})

test('keyboard can move through the actual picker and return without changing models', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, extraModels: 15 })
  })
  await login(page)
  await page.locator('.model-trigger').press('Enter')
  await expect(page.locator('.model-name')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('.model-option').first()).toBeFocused()
  await page.keyboard.press('End')
  await expect(page.locator('.model-option').last()).toBeFocused()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('.model-option').nth(1)).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('.model-name')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('.compose-input')).toBeFocused()
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('copying from the virtual scrollback includes offscreen lines without sending them anywhere', async ({
  page,
}) => {
  await page.evaluate(() => {
    const w = window as any
    w.compose = true
    w.historyRows = Array.from({ length: 600 }, (_, i) => '真实回滚行 ' + (i + 1))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          w.copied = value
        },
      },
    })
  })
  await login(page)
  const host = page.locator('.termhost')
  await page.waitForTimeout(240)
  await host.hover()
  await page.mouse.wheel(0, -310)
  await expect(page.locator('.history-scroll')).toBeVisible()
  await page.waitForTimeout(320)
  await host.click({ button: 'right', position: { x: 120, y: 100 } })
  await page.getByRole('menuitem', { name: '全选', exact: true }).click()
  await host.click({ button: 'right', position: { x: 120, y: 120 } })
  await page.getByRole('menuitem', { name: '复制', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).copied)).toContain('真实回滚行 1\n')
  const text = await page.evaluate(() => (window as any).copied)
  expect(text).toContain('真实回滚行 600\n')
  expect(text).toContain('已整理好')
  expect(text).not.toContain('Ask Codex')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('connection setup stays within settings through agent detection', async ({ page }) => {
  const title = page.locator('.server-entry .settings-title')
  await expect(title).toContainText('添加服务器')
  await expect(page.locator('.entry-surface,.entry-mark,[role=dialog]')).toHaveCount(0)
  const heading = await title.elementHandle()
  await snap(page, 'account-inline')

  await expect(page.locator('.agent-picker')).toBeVisible()
  expect(await heading!.evaluate((node) => node.isConnected)).toBe(true)
  await snap(page, 'agent-inline')
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await expect(page.locator('.empty')).toBeVisible()
  await expect(page.locator('.splash,.server-entry')).toHaveCount(0)
})

test('input recall stays in the desktop editor and follows only the active chat', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      inputs: { chat0: ['刚刚发送', '来自另一台电脑', '更早的输入'], chat1: [] },
    })
  })
  await login(page)
  const box = page.locator('.pane.active .compose-input')
  const reads = () => page.evaluate(() => (window as any).inputReads ?? [])
  const writes = () => page.evaluate(() => (window as any).stats.writes as string[])
  await box.press('ArrowLeft')
  await box.press('ArrowDown')
  await expect(box).toBeFocused()
  expect(await writes()).toEqual([])
  expect(await reads()).toEqual([])
  await box.fill('刚刚发送')
  await box.press('Enter')
  await expect(box).toHaveValue('')
  await box.fill('这是原始草稿')
  await box.press('ArrowUp')
  await expect(box).toHaveValue('刚刚发送')
  expect(await reads()).toEqual([])
  await box.press('ArrowUp')
  await expect(box).toHaveValue('来自另一台电脑')
  await expect(box).toBeFocused()
  await box.press('ArrowUp')
  await expect(box).toHaveValue('更早的输入')
  await box.press('ArrowUp')
  await expect(box).toHaveValue('更早的输入')
  await box.press('ArrowDown')
  await box.press('ArrowDown')
  await box.press('ArrowDown')
  await expect(box).toHaveValue('这是原始草稿')
  expect(await reads()).toHaveLength(1)
  await page.locator('[data-chat="chat1"]').first().click()
  await expect(box).toHaveValue('')
  await box.press('ArrowUp')
  await expect.poll(reads).toHaveLength(2)
  await expect(box).toHaveValue('')
  await openFirst(page)
  await expect(box).toHaveValue('这是原始草稿')
  await box.fill('第一行\n第二行')
  await box.press('ArrowUp')
  await expect(box).toHaveValue('第一行\n第二行')
  await box.press('Shift+ArrowDown')
  await expect(box).toHaveValue('第一行\n第二行')
  await box.fill('未发送')
  await page.locator('.pane.active input[type=file]').setInputFiles(['package.json'])
  await box.press('ArrowUp')
  await expect(box).toHaveValue('刚刚发送')
  await expect(page.locator('.composer-file')).toHaveCount(1)
  await box.press('ArrowDown')
  await expect(box).toHaveValue('未发送')
  expect(await writes()).toEqual(['\x1b[200~刚刚发送\x1b[201~\r'])
  expect(await page.evaluate(() => (window as any).attachments)).toHaveLength(0)
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('未发送')
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('刚刚发送')
  expect((await reads()).map((r: any) => r.chatId)).toEqual(['chat0', 'chat1'])
})

test('a delayed native input history response cannot overwrite typing, an IME or a different chat', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      recallDelay: 280,
      inputs: { chat0: ['旧内容'], chat1: ['另一个对话'] },
    })
  })
  await login(page)
  const box = page.locator('.pane.active .compose-input')
  await box.dispatchEvent('keydown', { key: 'ArrowUp', isComposing: true })
  expect(await page.evaluate(() => (window as any).inputReads)).toBeUndefined()
  await box.press('ArrowUp')
  await box.fill('还在输入')
  await page.waitForTimeout(315)
  await expect(box).toHaveValue('还在输入')
  await box.press('ArrowUp')
  await expect(box).toHaveValue('旧内容')
  await box.press('ArrowDown')
  await expect(box).toHaveValue('还在输入')
  await page.locator('[data-chat="chat1"]').first().click()
  await box.press('ArrowUp')
  await openFirst(page)
  await page.waitForTimeout(315)
  await expect(box).toHaveValue('还在输入')
  await page.locator('[data-chat="chat1"]').first().click()
  await expect(box).toHaveValue('')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('reading position survives live resizing until an actual approval takes priority', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      resizeEcho: true,
      historyRows: Array.from({ length: 500 }, (_, i) => 'line ' + i),
    })
  })
  await login(page)
  await page
    .locator('.termhost')
    .evaluate((el) => el.dispatchEvent(new WheelEvent('wheel', { deltaY: -512, cancelable: true })))
  const reader = page.locator('.history-scroll')
  await expect(reader).toBeVisible()
  await page.waitForTimeout(320)
  const previous = await reader.evaluate((el) => el.scrollTop)
  await page.setViewportSize({ width: 962, height: 725 })
  await page.waitForTimeout(250)
  await expect(reader).toBeVisible()
  expect(await reader.evaluate((el) => el.scrollTop)).toBe(previous)
  await page.evaluate(() => (window as any).echo('confirmation'))
  await expect(reader).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Allow this command?')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('permissions appear immediately, cancel late replies, cache only presentation and switch to models', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, deferPermissions: true })
  })
  await login(page)
  const box = page.locator('.compose-input')
  const trigger = page.getByLabel('调整权限'),
    menu = page.getByRole('listbox', { name: '终端权限' })
  const send = () => page.evaluate(() => (window as any).stats.writes as string[])
  const deliver = () => page.evaluate(() => (window as any).deliverMenu())
  const open = '\x1b[200~/permissions\x1b[201~\r'
  await box.fill('不能把我发到终端菜单')
  await trigger.click()
  await expect(menu).toBeVisible()
  await expect(menu).toHaveAttribute('aria-busy', 'true')
  await expect(menu).toContainText('读取权限')
  await page.locator('.pane-bar').click({ position: { x: 200, y: 15 } })
  await expect(menu).toHaveCount(0)
  expect(await send()).toEqual([open])
  await deliver()
  await expect(box).toBeEditable()
  expect(await send()).toEqual([open, '\x1b'])
  await trigger.click()
  await expect(menu.getByText('完全访问权限')).toBeVisible()
  await expect(menu).toHaveAttribute('aria-busy', 'true')
  await menu.getByText('完全访问权限').evaluate((el) => (el as HTMLElement).click())
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  expect(await send()).toEqual([open, '\x1b', open])
  await trigger.click()
  await expect(menu).toHaveCount(0)
  await trigger.click()
  await deliver()
  await expect(menu).toHaveAttribute('aria-busy', 'false')
  expect(await send()).toEqual([open, '\x1b', open])
  await page.locator('.model-trigger').click()
  await expect(menu).toHaveCount(0)
  await expect(page.locator('.model-flyout')).toBeVisible()
  await expect(box).toBeEditable()
  expect(await send()).toEqual([open, '\x1b', open, '\x1b'])
  await trigger.click()
  await expect(page.locator('.model-flyout')).toHaveCount(0)
  await deliver()
  await expect(menu).toHaveAttribute('aria-busy', 'false')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(box).toBeEditable()
  await expect(box).toBeFocused()
  await expect(box).toHaveValue('不能把我发到终端菜单')
  expect(await send()).toEqual([open, '\x1b', open, '\x1b', open, '\x1b'])
})

for (const delay of ['deferCancel', 'deferPermissions']) {
  test(
    'transcript wheel closes permissions and preserves pixel scrolling through ' + delay,
    async ({ page }) => {
      await page.evaluate((delay) => {
        Object.assign(window, {
          compose: true,
          [delay]: true,
          historyRows: Array.from({ length: 180 }, (_, i) => 'history ' + i),
        })
      }, delay)
      await login(page)
      const box = page.locator('.compose-input')
      const trigger = page.getByLabel('调整权限')
      const menu = page.locator('.permissions')
      const history = page.locator('.history-scroll')
      const wheel = (locator: Locator, dy: number) =>
        locator.evaluate(
          (el, deltaY) =>
            el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true })),
          dy,
        )
      const writes = () => page.evaluate(() => (window as any).stats.writes)
      const open = '\x1b[200~/permissions\x1b[201~\r'
      await box.fill('保留这份草稿')
      await trigger.click()
      await expect(menu).toHaveAttribute('aria-busy', String(delay === 'deferPermissions'))
      await wheel(menu, -18)
      await expect(menu).toBeVisible()
      await wheel(page.locator('.termhost'), -12)
      await expect(trigger).toHaveAttribute('aria-expanded', 'false', { timeout: 1500 })
      await wheel(page.locator('.termhost'), -8)
      await expect(menu).toHaveCount(0)
      await expect(history).toHaveCount(0)
      expect(await writes()).toEqual(delay === 'deferCancel' ? [open, '\x1b'] : [open])
      await page.evaluate(() => {
        const w = window as any
        w.deferCancel = w.deferPermissions = false
        w.deliverMenu()
      })
      await expect(history).toBeVisible()
      const offset = () => history.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
      await expect.poll(offset).toBe(20)
      await wheel(page.locator('.termhost'), -6)
      await expect.poll(offset).toBe(26)
      await expect(box).toBeEditable()
      await box.click()
      await expect(box).toBeFocused()
      await expect(box).toHaveValue('保留这份草稿')
      await expect(menu).toHaveCount(0)
      expect(await writes()).toEqual([open, '\x1b'])
    },
  )
}

test('closing and reopening a permission picker during SSH latency never sends duplicate commands', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, deferCancel: true })
  })
  await login(page)
  const trigger = page.getByLabel('调整权限'),
    menu = page.locator('.permissions')
  await trigger.click()
  await expect(menu).toHaveAttribute('aria-busy', 'false')
  await trigger.click()
  await expect(menu).toHaveCount(0)
  await trigger.click()
  await expect(menu).toHaveAttribute('aria-busy', 'true')
  await page.evaluate(() => {
    const w = window as any
    w.deferCancel = false
    w.deliverMenu()
  })
  await expect(menu).toHaveAttribute('aria-busy', 'false')
  await page.keyboard.press('Escape')
  await expect(page.locator('.compose-input')).toBeEditable()
  const open = '\x1b[200~/permissions\x1b[201~\r'
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([open, '\x1b', open, '\x1b'])
})

test('a delayed permission request never sends Escape into a native approval', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, deferPermissions: true })
  })
  await login(page)
  await page.getByLabel('调整权限').click()
  await page.keyboard.press('Escape')
  await page.evaluate(() => (window as any).echo('confirmation'))
  await expect(page.locator('.compose-shell')).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Allow this command?')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([
    '\x1b[200~/permissions\x1b[201~\r',
  ])
})

test('switching to settings or another chat dismisses only that terminal’s permission list', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const box = page.locator('.pane.active .compose-input')
  await box.fill('保留这一句')
  const open = async () => {
    await page.locator('.pane.active .permission-button').click()
    await expect(page.locator('.permissions')).toHaveAttribute('aria-busy', 'false')
  }
  await open()
  await page.keyboard.press('Meta+,')
  await expect(page.locator('.settings')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.permissions')).toHaveCount(0)
  await expect(box).toBeEditable()
  await open()
  await page.locator('[data-chat=chat1]').first().click()
  await expect(box).toHaveValue('')
  await openFirst(page)
  await expect(box).toHaveValue('保留这一句')
  await expect(box).toBeEditable()
  await expect(page.locator('.permissions')).toHaveCount(0)
  const openCmd = '\x1b[200~/permissions\x1b[201~\r'
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([
    openCmd,
    '\x1b',
    openCmd,
    '\x1b',
  ])
})

test('holding Command reveals search, new and numbered chat hints without a permanent shortcut row', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await splitLegacy(page)
  const hints = page.locator('.rail .key-hint:visible')
  await expect(hints).toHaveCount(0)
  const area = page.locator('.pane.active .compose-input')
  await area.fill('草稿内容')
  for (const k of ['Meta+d', 'Meta+Shift+d', 'Meta+Alt+z']) await page.keyboard.press(k)
  await expect(page.locator('.pane:visible')).toHaveCount(2)
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  await expect(hints).toHaveCount(0)
  const sizes = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.nav-actions>button,.rail-heading button,.nav-line')].map((el) =>
        el.getBoundingClientRect().toJSON(),
      ),
    )
  const initial = await sizes()
  await page.keyboard.down('Meta')
  await expect(hints).toHaveCount(4)
  await expect(page.locator('.search-chats kbd')).toHaveText('⌘K')
  await expect(page.locator('.nav-actions kbd')).toHaveText('⌘N')
  await expect(page.locator('.chat [data-chat=chat0] kbd').last()).toHaveText('⌘1')
  await expect(area).toHaveValue('草稿内容')
  await expect(area).toBeFocused()
  expect(await sizes()).toEqual(initial)
  await snap(page, 'held-keys')
  await page.keyboard.press('1')
  await page.keyboard.up('Meta')
  await expect(hints).toHaveCount(0)
  await expect(page.locator('#pane-chat0')).toHaveClass(/active/)
  await page.locator('.app').evaluate((el) => (el as HTMLElement).style.setProperty('--rail', '190px'))
  await page.keyboard.down('Meta')
  await expect(hints).toHaveCount(4)
  await snap(page, 'held-narrow')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(hints).toHaveCount(0)
  await page.keyboard.up('Meta')
  await page.locator('[data-recent] button').first().click()
  await expect(page.locator('[data-recent] button').first()).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.down('Meta')
  await expect(page.locator('.chat.nested [data-chat=chat0] kbd')).toBeVisible()
  await expect(page.locator('.chat [data-chat=chat0] kbd:visible')).toHaveCount(1)
  await page.keyboard.up('Meta')
  await page.keyboard.press('Meta+k')
  await expect(page.locator('.dialog.search')).toBeVisible()
  await expect(hints).toHaveCount(0)
})

test('holding Command preserves connection indicators and closing an opening PTY leaves a local draft', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).keepOpening = true
  })
  await enter(page)
  await openFirst(page)
  await page.keyboard.down('Meta')
  await expect(page.locator('.rail .key-hint:visible')).toHaveCount(3)
  await expect(page.locator('.chat-status .activity-ring').first()).toBeVisible()
  await page.keyboard.up('Meta')
  await expect(page.locator('.rail .key-hint:visible')).toHaveCount(0)
  await page.keyboard.press('Meta+w')
  await expect(page.locator('.pane.active .new-chat textarea')).toBeEditable()
  await expect.poll(() => page.evaluate(() => (window as any).stats.detach)).toBe(1)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
})

test('zoom animates the existing grid cell without scaling text and restores the exact nested layout', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  await splitLegacy(page)
  await splitLegacy(page, true)
  const sash = page.locator('.sash.x')
  const left = page.locator('#pane-chat0')
  await drag(page, sash, left, 0.79, 0.5)
  const pane = page.locator('.pane').last()
  const editor = pane.locator('.compose-input')
  await editor.fill('不能丢掉这个草稿')
  await page.waitForTimeout(330)
  const rects = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('.pane,.sash'), (el) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return { id: el.id, x, y, width, height }
      }),
    )
  const before = await rects()
  await snap(page, 'before-focus')
  const track = async (enter: boolean) => {
    const result = await page.evaluate(async (enter) => {
      const target = document.querySelector<HTMLElement>('.pane.active')!
      const grid = target.querySelector('.xterm-screen')!
      const all = [...document.querySelectorAll('.xterm')]
      const start = performance.now()
      const widths: number[] = [],
        heights: number[] = []
      let transformed = false,
        replaced = false
      document.dispatchEvent(
        new KeyboardEvent(
          'keydown',
          enter
            ? { key: 'Enter', metaKey: true, cancelable: true, bubbles: true }
            : { key: 'Escape', cancelable: true, bubbles: true },
        ),
      )
      while (performance.now() - start < 415) {
        const r = target.getBoundingClientRect()
        widths.push(r.width)
        heights.push(r.height)
        if (getComputedStyle(target).transform !== 'none' || getComputedStyle(grid).transform !== 'none')
          transformed = true
        if (all.some((el) => !el.isConnected)) replaced = true
        await new Promise(requestAnimationFrame)
      }
      const monotone = (v: number[]) =>
        v.every((n, i) => !i || (enter ? n >= v[i - 1] - 1 : n <= v[i - 1] + 1))
      return {
        monotone: monotone(widths) && monotone(heights),
        widths: new Set(widths).size,
        heights: new Set(heights).size,
        transformed,
        replaced,
      }
    }, enter)
    console.log('Zoom frame audit', enter, JSON.stringify(result))
    expect(result).toMatchObject({ monotone: true, transformed: false, replaced: false })
    expect(result.widths).toBeGreaterThan(4)
    expect(result.heights).toBeGreaterThan(4)
  }
  await track(true)
  await expect(page.locator('.pane:visible')).toHaveCount(1)
  await expect(editor).toHaveValue('不能丢掉这个草稿')
  await snap(page, 'focused')
  await page.locator('.active .model-trigger').click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.model-anchor')).toHaveCount(0)
  await expect(page.locator('.board')).toHaveClass(/zooming/)
  await track(false)
  expect(await rects()).toEqual(before)
  await editor.focus()
  await page.keyboard.press('Meta+Enter')
  await page.waitForTimeout(65)
  await page.keyboard.press('Escape')
  await expect.poll(rects).toEqual(before)
  await expect(editor).toHaveValue('不能丢掉这个草稿')
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({
    attach: 3,
    detach: 0,
    writes: [],
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await pane.locator('[aria-label=放大面板]').click()
  await expect(page.locator('.pane:visible')).toHaveCount(1)
  expect(await pane.evaluate((el) => el.getAnimations().length)).toBe(0)
  await page.setViewportSize({ width: 1456, height: 922 })
  await pane.locator('[aria-label=还原分屏]').click()
  await expect(page.locator('.pane:visible')).toHaveCount(3)
  const ratios = await rects()
  expect(ratios.map((v) => v.id)).toEqual(before.map((v) => v.id))
  expect(ratios[0].width / (ratios[0].width + ratios[1].width)).toBeCloseTo(
    before[0].width / (before[0].width + before[1].width),
    2,
  )
})

test('board dock preview matches release for a full bottom row, side column and local split', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1500, height: 945 })
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  const pane = (id: number) => page.locator('#pane-chat' + id)
  const chat = (id: number) => page.locator('.chat [data-chat="chat' + id + '"]').last()
  const bounds = (await page.locator('.plane').boundingBox())!
  const dockAt = async (index: number, x: number, y: number, shot: string) => {
    await chat(index).scrollIntoViewIfNeeded()
    const b = (await chat(index).boundingBox())!
    const before = await page.evaluate(() => (window as any).stats.attach)
    await page.mouse.move(b.x + 46, b.y + 12)
    await page.mouse.down()
    await page.mouse.move(bounds.x + x, bounds.y + y, { steps: 14 })
    await expect(page.locator('.drag-ghost')).toHaveCount(0)
    await expect(page.locator('.drop-shadow')).toBeVisible()
    await page.waitForTimeout(200)
    const preview = (await page.locator('.drop-shadow').boundingBox())!
    expect(await page.evaluate(() => (window as any).stats.attach)).toBe(before)
    await snap(page, shot)
    await page.mouse.up()
    await finishLayout(page)
    const result = (await pane(index).boundingBox())!
    expect([preview.x - 4, preview.y - 4, preview.width + 8, preview.height + 8]).toEqual([
      result.x,
      result.y,
      result.width,
      result.height,
    ])
  }
  await drag(page, chat(1), pane(0), 0.87, 0.5)
  await pane(1).locator('.compose-input').fill('右边的草稿')
  await dockAt(2, bounds.width * 0.75, bounds.height - 6, 'dock-bottom')
  expect((await pane(2).boundingBox())!.width).toBe(bounds.width)
  await snap(page, 'whole-row')
  await dockAt(3, bounds.width - 7, bounds.height * 0.4, 'dock-side')
  expect((await pane(3).boundingBox())!.height).toBe(bounds.height)
  const right = (await pane(3).boundingBox())!
  await dockAt(4, right.x - bounds.x + right.width * 0.4, bounds.height - 80, 'dock-local')
  expect((await pane(4).boundingBox())!.width).toBe(right.width)
  await expect(pane(1).locator('.compose-input')).toHaveValue('右边的草稿')
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 5, detach: 0 })
})

test('aligned seams offer both full and local insertion, escape cancels, moving a pane preserves its terminal', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1510, height: 928 })
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  const pane = (id: number) => page.locator('#pane-chat' + id)
  const chat = (id: number) => page.locator('.chat [data-chat="chat' + id + '"]').last()
  await drag(page, chat(1), pane(0), 0.85, 0.5)
  await drag(page, chat(2), pane(0), 0.48, 0.9)
  await drag(page, chat(3), pane(1), 0.48, 0.9)
  const { x, y, width, height } = (await page.locator('.plane').boundingBox())!
  const original = await page.locator('.xterm').elementHandles()
  await chat(4).scrollIntoViewIfNeeded()
  const start = (await chat(4).boundingBox())!
  await page.mouse.move(start.x + 36, start.y + 15)
  await page.mouse.down()
  const preview = page.locator('.drop-shadow')
  await page.mouse.move(x + width * 0.24, y + height * 0.5, { steps: 16 })
  await expect.poll(async () => (await preview.boundingBox())?.width).toBe(Math.floor(width / 2) - 8)
  await page.mouse.move(x + width * 0.5 - 35, y + height * 0.5, { steps: 10 })
  await expect.poll(async () => (await preview.boundingBox())?.width).toBe(width - 8)
  await snap(page, 'dock-insert')
  await page.mouse.move(x + width * 0.5, y + height * 0.5 - 32, { steps: 7 })
  await expect.poll(async () => (await preview.boundingBox())?.height).toBe(height - 8)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(preview).toBeHidden()
  await expect(page.locator('.pane')).toHaveCount(4)
  await expect(pane(3).locator('.handle')).toBeVisible()
  await expect(pane(4)).toHaveCount(0)
  await drag(page, pane(3).locator('.handle'), pane(0), 0.6, 0.016)
  expect((await pane(3).boundingBox())!.width).toBe(width)
  for (const el of original) expect(await el.evaluate((node) => node.isConnected)).toBe(true)
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 4, detach: 0 })
})

test('divider guides follow the pointer, Option releases them and the context menu equalizes three columns', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1445, height: 825 })
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  await splitLegacy(page)
  const sash = page.locator('.sash.x').last()
  const l = page.locator('.pane').first()
  const width = async () => (await l.boundingBox())!.width
  const box = (await sash.boundingBox())!
  await page.mouse.move(box.x + 0.5, box.y + 120)
  await page.mouse.down()
  await page.mouse.move(box.x - 196 + 0.5, box.y + 120, { steps: 8 })
  await expect(page.locator('.snap-guide')).toBeVisible()
  await expect.poll(width).toBe(400)
  await snap(page, 'snap-third')
  await page.keyboard.down('Alt')
  await expect(page.locator('.snap-guide')).toBeHidden()
  await expect.poll(width).toBe(404)
  await page.keyboard.up('Alt')
  await expect.poll(width).toBe(400)
  await page.mouse.up()
  await expect(page.locator('.snap-guide')).toBeHidden()
  await sash.dblclick()
  await finishLayout(page)
  expect(await width()).toBe(600)
  await splitLegacy(page)
  await expect(page.locator('.sash.x')).toHaveCount(2)
  await sash.click({ button: 'right' })
  const menu = page.locator('.divider-menu')
  await expect(menu).toBeVisible()
  await snap(page, 'divider')
  await menu.getByText('均分整个看板').click()
  await finishLayout(page)
  const actual = await page.locator('.pane').evaluateAll((panes) => panes.map((p) => p.clientWidth))
  expect(Math.max(...actual) - Math.min(...actual)).toBeLessThanOrEqual(1)
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 3, detach: 0 })
})

test('right-click undo and redo round-trip geometry and reuse the same live drafts even after a split', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  const area = page.locator('.pane.active .compose-input')
  await area.fill('A 的草稿')
  await splitLegacy(page)
  await finishLayout(page)
  await area.fill('B 的草稿')
  const terminals = await page.locator('.xterm').elementHandles()
  const action = async (el: Locator, name: string) => {
    await el.click({ button: 'right' })
    await page.getByRole('menuitem', { name, exact: true }).click()
    await finishLayout(page)
  }
  await action(page.locator('.sash'), '撤销布局')
  await expect(page.locator('.pane')).toHaveCount(1)
  await expect(area).toHaveValue('A 的草稿')
  await expect(page.locator('.retained-terminal .compose-input')).toHaveCount(0)
  await action(page.locator('.pane-bar .spacer'), '重做布局')
  await expect(area).toHaveValue('B 的草稿')
  const pane = page.locator('#pane-chat0')
  const bounds = () => pane.boundingBox()
  const first = await bounds()
  await drag(page, page.locator('.sash'), pane, 0.76, 0.53)
  const adjusted = await bounds()
  expect(adjusted!.width).toBeLessThan(first!.width)
  await action(page.locator('.sash'), '撤销布局')
  expect(await bounds()).toEqual(first)
  await action(page.locator('.sash'), '重做布局')
  expect(await bounds()).toEqual(adjusted)
  for (const node of terminals) expect(await node.evaluate((el) => el.isConnected)).toBe(true)
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 2, detach: 0 })
  await page.locator('.pane.active [aria-label=对话操作]').click()
  await page.getByRole('menuitem', { name: '移出工作区' }).click()
  await expect(page.locator('.pane')).toHaveCount(1)
  await pane.locator('.handle').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '撤销布局' })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: '重做布局' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByLabel('工作区布局', { exact: true }).click()
  await page.getByRole('button', { name: '撤销布局' }).click()
  await expect(page.locator('.pane')).toHaveCount(2)
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 2, detach: 0 })
})

test('a pane lock protects the chat on selection, new chat and center drops without changing terminal policy', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await login(page)
  const lock = async (pane: Locator, name = '锁定面板') => {
    await pane.locator('.handle').click({ button: 'right' })
    await page.getByRole('menuitemcheckbox', { name, exact: true }).click()
  }
  const first = page.locator('#pane-chat0')
  const chat = (i: number) => page.locator('[data-chat=chat' + i + ']').last()
  await first.locator('.compose-input').fill('守住长期任务')
  await splitLegacy(page)
  await lock(first)
  await page.locator('.pane:not(#pane-chat0) [aria-label=对话操作]').click()
  await page.getByRole('menuitem', { name: '移出工作区' }).click()
  await expect(page.locator('.pane')).toHaveCount(1)
  await expect(first.locator('.pane-lock')).toBeVisible()
  await chat(1).click()
  await finishLayout(page)
  await expect(page.locator('.pane')).toHaveCount(2)
  await expect(first.locator('.compose-input')).toHaveValue('守住长期任务')
  await openFirst(page)
  await page.keyboard.press('Meta+n')
  await expect(page.locator('.pane.active .handle')).toContainText('新对话')
  await expect(page.locator('.pane')).toHaveCount(2)
  await expect(first).toBeVisible()
  await expect(page.locator('#pane-chat1')).toBeHidden()
  await drag(page, chat(2), first, 0.5, 0.5)
  await expect(first).toBeVisible()
  await expect(page.locator('#pane-chat2')).toHaveCount(0)
  await drag(page, page.locator('.sash'), first, 0.8, 0.41)
  await expect(first.locator('.compose-input')).toHaveValue('守住长期任务')
  await first.locator('.handle').click({ button: 'right' })
  await expect(page.getByRole('menuitemcheckbox', { name: '始终保持运行' })).toHaveCount(0)
  await snap(page, 'locked-pane')
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(first.locator('.pane-lock')).toBeVisible()
  await lock(first)
  await chat(2).click()
  await expect(first).toBeHidden()
  await expect(page.locator('#pane-chat2')).toBeVisible()
})

test('native handoff keeps the transcript origin, input focus and OSC background tied to the actual theme', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const area = page.locator('.compose-input')
  const term = page.locator('.xterm-rows')
  const send = (s: string) => page.evaluate((s) => (window as any).terminalOutput(s), s)
  const writes = () => page.evaluate(() => (window as any).stats.writes)
  await expect(area).toBeFocused()
  await send('\x1b]11;?\x1b\\')
  await expect.poll(writes).toContain('\x1b]11;rgb:ffff/ffff/ffff\x1b\\')
  await area.fill('保留输入')
  const node = await term.elementHandle()
  const rect = (await term.boundingBox())!
  await page.waitForTimeout(260)
  await page.evaluate(() => {
    ;(window as any).handed = document.querySelector('.xterm')
  })
  await send(
    '\x1b[2J\x1b[H  >_ OpenAI Codex (v0.180.0)\r\n     ~/Project\r\n\r\n› 帮我看一下刚才的改动。\r\n\r\n• 已整理好当前工作区的改动。\r\n\r\n  New native menu\r\n› 1. A new choice\r\n  2. Cancel\r\n  enter select · esc back',
  )
  await expect(area).toHaveCount(0)
  await expect(term).toContainText('New native menu')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  expect(await node!.evaluate((el) => el.isConnected)).toBe(true)
  expect((await term.boundingBox())!.y).toBe(rect.y)
  await page.evaluate(() => (window as any).echo('input'))
  await expect(area).toBeFocused()
  await expect(area).toHaveValue('保留输入')
  await expect(term).toContainText('已整理好')
  expect(await page.evaluate(() => document.querySelector('.xterm') === (window as any).handed)).toBe(
    true,
  )
  await page.getByText('外观设置', { exact: true }).click()
  await page.getByText('星云', { exact: true }).click()
  await page.keyboard.press('Escape')
  await send('\x1b]11;?\x1b\\')
  await expect.poll(writes).toContain('\x1b]11;rgb:1010/1111/1616\x1b\\')
  expect(await writes()).toHaveLength(2)
})

test('multiline grows smoothly and narrow empty panes expand without losing their editor', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true })
  })
  await page.setViewportSize({ width: 1035, height: 739 })
  await login(page)
  const input = page.locator('.pane.active .compose-input')
  await expect(input).toBeFocused()
  await page.waitForTimeout(280)
  const heights = await input.evaluate(async (el) => {
    const samples: number[] = [el.clientHeight]
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      el,
      '第一行\n第二行\n第三行',
    )
    el.dispatchEvent(new Event('input', { bubbles: true }))
    const start = performance.now()
    while (performance.now() - start < 250) {
      await new Promise(requestAnimationFrame)
      samples.push(el.clientHeight)
    }
    return samples
  })
  expect(new Set(heights).size).toBeGreaterThan(3)
  expect(heights.every((x, i) => !i || x >= heights[i - 1])).toBe(true)
  await input.fill('')
  await splitLegacy(page, true)
  await finishLayout(page)
  await splitLegacy(page, true)
  await finishLayout(page)
  const small = page.locator('.pane').nth(1)
  const editor = small.locator('.compose-input')
  const node = await editor.elementHandle()
  await expect(small.locator('.model-trigger')).toBeHidden()
  await editor.click()
  await expect(editor).toBeFocused()
  await expect(small.locator('.model-trigger')).toBeVisible()
  await editor.fill('窄窗草稿')
  await page.locator('.pane').first().locator('.compose-input').click()
  await expect(small.locator('.model-trigger')).toBeVisible()
  await expect(editor).toHaveValue('窄窗草稿')
  expect(await node!.evaluate((el) => el.isConnected)).toBe(true)
  await expect(page.locator('.pane .compose-input')).toHaveCount(3)
  await expect(page.locator('.pane').last().locator('.model-trigger')).toBeHidden()
  await snap(page, 'compact-editor')
})

test('a compact tmux redraw can displace every row without hiding the next native approval', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const editor = page.locator('.compose-input')
  await editor.fill('不向确认框发送这段草稿')
  const old = await editor.elementHandle()
  const before = await page.evaluate(() => (window as any).stats.resize)
  await page.setViewportSize({ width: 1150, height: 750 })
  await expect.poll(() => page.evaluate(() => (window as any).stats.resize)).toBeGreaterThan(before)
  await page.evaluate(() => {
    const rule = '─'.repeat(25)
    ;(window as any).terminalOutput(
      '\x1b[2J\x1b[H' +
        [
          'Local  ^x b cycle',
          rule,
          '───',
          '› Ask Codex to do anythin',
          'g',
          rule,
          '───',
          'GPT-6.3 Astra',
        ].join('\r\n') +
        '\x1b[4;3H',
    )
  })
  await expect(page.locator('.last-rows')).toContainText('已整理好')
  await expect(page.locator('.last-rows')).toBeVisible()
  expect(await old!.evaluate((el) => el.isConnected)).toBe(true)
  await page.evaluate(() => (window as any).echo('confirmation'))
  await expect(page.locator('.last-rows')).toHaveCount(0)
  await expect(editor).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Allow this command?')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await page.evaluate(() => (window as any).echo('input'))
  await expect(editor).toHaveValue('不向确认框发送这段草稿')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('double-click zoom returns typing to the editor and restores a scrolled workspace', async ({
  page,
}) => {
  await page.setViewportSize({ width: 824, height: 676 })
  await page.evaluate(() => {
    Object.assign(window, { compose: true, resizeEcho: true, inputs: { chat0: ['只属于当前对话'] } })
  })
  await login(page)
  const first = page.locator('#pane-chat0')
  const editor = first.locator('.compose-input')
  await splitLegacy(page)
  await finishLayout(page)
  await first.locator('.compose-input').click()
  await first.locator('.handle').dblclick()
  await finishLayout(page)
  await expect(page.locator('.board')).toHaveClass(/zooming/)
  await expect(editor).toBeFocused({ timeout: 2000 })
  await page.keyboard.press('ArrowUp')
  await expect(editor).toHaveValue('只属于当前对话')
  await page.keyboard.press('ArrowDown')
  await expect(editor).toHaveValue('')
  await first.getByRole('button', { name: '还原分屏' }).click()
  await finishLayout(page)
  await expect(editor).toBeFocused()
  for (let i = 0; i < 2; i++) {
    await splitLegacy(page)
    await finishLayout(page)
  }
  const board = page.locator('.board')
  const at = () =>
    board.evaluate((el) => ({
      x: el.scrollLeft,
      width: el.scrollWidth,
      positions: [...el.querySelectorAll('.pane')].map((p) => [
        p.getBoundingClientRect().left,
        p.clientWidth,
      ]),
    }))
  await board.evaluate((el) => (el.scrollLeft = el.scrollWidth))
  await page.waitForTimeout(120)
  const before = await at()
  expect(before.x).toBeGreaterThan(120)
  const last = page.locator('.pane').last()
  await last.locator('.handle').dblclick()
  await finishLayout(page)
  await expect(page.locator('.pane:visible')).toHaveCount(1)
  await page.getByText('外观设置', { exact: true }).click()
  await page.locator('.settings .back').click()
  await page.keyboard.press('Escape')
  await finishLayout(page)
  await expect(page.locator('.pane:visible')).toHaveCount(4)
  expect(await at()).toEqual(before)
  await expect(last.locator('.compose-input')).toBeFocused()
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({
    attach: 4,
    detach: 0,
    writes: [],
  })
})

test('split SSH packets keep the same editor through slash discovery and access confirmation', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, splitConfirm: true, splitSlash: true })
  })
  await login(page)
  const editor = page.locator('.compose-input')
  await expect(editor).toBeFocused()
  const same = await editor.elementHandle()
  await page.evaluate(() => (window as any).terminalOutput('\x1b[9;1H\x1b[J'))
  await page.waitForTimeout(60)
  expect(await same!.evaluate((el) => el.isConnected)).toBe(true)
  await page.evaluate(() => (window as any).echo('input'))
  await expect(page.locator('.xterm-rows').first()).toContainText('Ask Codex')
  await page.keyboard.press('/')
  await expect(page.locator('.composer-choices.slash')).toContainText('/future')
  expect(await same!.evaluate((el) => el.isConnected)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(editor).toBeFocused()
  await editor.fill('保存未发送的文字')
  await page.getByLabel('调整权限').click()
  await expect(page.locator('.permissions')).toHaveAttribute('aria-busy', 'false')
  await page.getByRole('option', { name: /完全访问权限/ }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm.getByText('取消')).toBeFocused()
  expect(await same!.evaluate((el) => el.isConnected)).toBe(true)
  await expect(editor).toHaveValue('保存未发送的文字')
  await page.keyboard.press('Escape')
  await expect(confirm).toHaveCount(0)
  await expect(editor).toBeFocused()
  expect((await page.evaluate(() => (window as any).stats.writes as string[])).slice(-2)).toEqual([
    '\x1b[A\r',
    '\x1b',
  ])
})

async function connectBrowser(page: Page) {
  await expect(page.locator('.plugin-setup')).toContainText('开发者模式')
  await page.evaluate(() => {
    const w = window as any
    w.browserConnected = true
    w.emitPane('panetide-browser-connection', null)
  })
  await expect(
    page.locator('[data-plugin=browser][data-installed=true] .plugin-go, .plugin-removal'),
  ).toBeVisible()
}
test('plugin browser onboarding, scoped permissions and menu dismissal', async ({ page }) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.evaluate(() => {
    ;(window as any).noDefaultBrowser = true
  })
  await page.getByLabel('安装浏览器控制').click()
  await expect(page.locator('.plugin-setup')).toContainText('选择要连接的浏览器')
  await snap(page, 'plugin-select')
  await page.getByRole('button', { name: 'Microsoft Edge', exact: true }).click()
  await expect(page.locator('.plugin-setup')).toContainText('开发者模式')
  await snap(page, 'plugin-guide')
  await page.getByText('显示文件夹').click()
  await expect.poll(() => page.evaluate(() => (window as any).browserAction)).toBe('folder')
  await connectBrowser(page)
  await page.getByLabel('浏览器控制详情').click()
  const edge = page.getByRole('switch', { name: '启用Microsoft Edge' })
  const chrome = page.getByRole('switch', { name: '启用Google Chrome' })
  await expect(edge).toBeChecked()
  await expect(chrome).not.toBeChecked()
  await expect(page.locator('.extension-guide')).toHaveCount(0)
  await chrome.click()
  await expect(chrome).toBeChecked()
  await expect(edge).toBeChecked()
  await page.getByLabel('默认浏览器').click()
  await page.getByRole('menuitemradio', { name: 'Google Chrome' }).click()
  await expect(page.getByLabel('默认浏览器')).toContainText('Google Chrome')
  await edge.click()
  await expect(chrome).toBeChecked()
  await expect(edge).not.toBeChecked()
  await page.getByText('添加网站').click()
  await page.getByLabel('网站域名').fill('https://user:pass@example.com')
  await page.getByText('添加', { exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('HTTPS')
  await page.getByLabel('网站域名').fill('GitHub.com')
  await page.getByText('添加', { exact: true }).click()
  const grant = page.getByLabel('github.com权限')
  await expect(grant).toHaveText('只读')
  await grant.click()
  await page.getByText('禁止', { exact: true }).click()
  await expect(grant).toHaveText('禁止')
  await page.getByLabel('允许网页截图').click()
  await expect(page.getByLabel('允许网页截图')).toBeChecked()
  await expect(page.locator('.plugin-options')).toHaveCount(0)
  await page.getByRole('button', { name: '卸载插件' }).click()
  await snap(page, 'plugin-remove')
  await page.keyboard.press('Escape')
  await expect(page.locator('.plugin-confirm')).toHaveCount(0)
  await expect(page.getByText('重置权限', { exact: true })).toHaveCount(0)
  await expect(grant).toHaveText('禁止')
  await page.keyboard.press('Escape')
  await expect(page.locator('.plugin')).toHaveCount(4)
  await expect(page.locator('.plugin-options')).toHaveCount(0)
  await page.getByLabel('浏览器控制详情').click()
  await page.getByRole('button', { name: '卸载插件' }).click()
  await page.getByText('取消', { exact: true }).click()
  await expect(page.locator('.plugin-removal')).toBeVisible()
})

test('plugin readiness reflects native connections and permissions without idle polling', async ({
  page,
}) => {
  await login(page)
  await page.getByText('插件管理').click()
  const row = (k: string) => page.locator('[data-plugin=' + k + '] .install-state')
  await page.getByLabel('安装浏览器控制').click()
  await expect.poll(() => page.evaluate(() => (window as any).browserAction)).toBe('manage')
  await expect(page.locator('[data-plugin=browser]')).toHaveAttribute('data-installed', 'false')
  expect(await page.evaluate(() => (window as any).localPackages.browser)).toBeUndefined()
  await snap(page, 'plugin-connecting')
  await page.reload()
  await expect(page.locator('.plugin-setup')).toContainText('开发者模式')
  expect(await page.evaluate(() => (window as any).browserAction)).toBeUndefined()
  await connectBrowser(page)
  await expect(row('browser')).toHaveCount(0)
  const count = () => page.evaluate(() => (window as any).browserReads.length)
  const n = await count()
  await page.waitForTimeout(3300)
  expect(await count()).toBe(n)
  await page.evaluate(() => {
    const w = window as any
    w.browserConnected = false
    w.emitPane('panetide-browser-connection', null)
    w.accessibility = false
  })
  await expect(row('browser')).toHaveText('浏览器未连接')
  await page.getByLabel('安装电脑控制').click()
  await expect(page.getByRole('button', { name: '系统设置' })).toHaveCount(1)
  await expect(page.locator('[data-plugin=desktop]')).toHaveAttribute('data-installed', 'false')
  await page.getByLabel('安装终端控制').click()
  await expect(page.locator('[data-plugin=terminal]')).toHaveAttribute('data-installed', 'true')
  await expect(row('terminal')).toHaveCount(0)
  await snap(page, 'plugin-readiness')
  await page.evaluate(() => {
    ;(window as any).accessibility = true
    window.dispatchEvent(new Event('focus'))
  })
  await expect(page.getByLabel('选择允许的应用')).toBeVisible()
  await page.setViewportSize({ width: 780, height: 660 })
  for (const theme of ['晨雾', '星云', '潮汐', '浅色', '深色']) {
    await page.getByText('外观设置').click()
    await page.getByText(theme, { exact: true }).click()
    await page.getByText('插件管理', { exact: true }).click()
    await expect(page.getByLabel('选择允许的应用')).toBeVisible()
    expect(
      await page
        .locator('.plugin,.plugin-setup')
        .evaluateAll((list) => list.every((el) => el.scrollWidth <= el.clientWidth + 1)),
    ).toBe(true)
    await snap(page, 'plugin-list-' + theme)
  }
  await chooseApp(page, '选择允许的应用', '计算器')
  await expect(
    page.locator('[data-plugin=desktop][data-installed=true] .plugin-go, .plugin-removal'),
  ).toBeVisible()
  await expect(row('desktop')).toHaveCount(0)
  await snap(page, 'plugin-complete')
})
test('browser installation completes off the settings page without polling or launching again', async ({
  page,
}) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.getByLabel('安装浏览器控制').click()
  await expect(page.locator('.plugin-setup')).toContainText('开发者模式')
  await expect.poll(() => page.evaluate(() => (window as any).browserAction)).toBe('manage')
  await page.keyboard.press('Escape')
  await expect(page.locator('.plugin-setup')).toHaveCount(0)
  await page.evaluate(() => {
    const w = window as any
    w.browserConnected = true
    w.emitPane('panetide-browser-connection', null)
  })
  await expect
    .poll(() => page.evaluate(() => (window as any).localPackages.browser?.browser))
    .toBe('edge')
  const before = await page.evaluate(() => (window as any).browserReads)
  await page.waitForTimeout(750)
  expect(await page.evaluate(() => (window as any).browserReads)).toEqual(before)
  await page.getByText('插件管理').click()
  await expect(
    page.locator('[data-plugin=browser][data-installed=true] .plugin-go, .plugin-removal'),
  ).toBeVisible()
  await expect(page.locator('.plugin-setup')).toHaveCount(0)
})
test('plugin verification failure stays unpublished and cancellation removes the unfinished installation', async ({
  page,
}) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.evaluate(() => {
    ;(window as any).verifyError = '浏览器扩展未正常响应，请重新连接'
  })
  await page.getByLabel('安装浏览器控制').click()
  await expect(page.locator('.plugin-setup')).toContainText('开发者模式')
  await page.evaluate(() => {
    const w = window as any
    w.browserConnected = true
    w.emitPane('panetide-browser-connection', null)
  })
  await expect(page.getByRole('alert')).toContainText('扩展未正常响应')
  await expect(
    page.locator('[data-plugin=browser][data-installed=true] .plugin-go, .plugin-removal'),
  ).toHaveCount(0)
  await page.getByLabel('取消安装浏览器控制').click()
  await expect(page.getByRole('button', { name: '安装浏览器控制', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.plugin-setup')).toHaveCount(0)
})
test('plugin detail stays within narrow light windows with long paths and application names', async ({
  page,
}) => {
  await login(page)
  await page.getByText('外观设置').click()
  await page.getByText('浅色', { exact: true }).click()
  await page.setViewportSize({ width: 790, height: 610 })
  await page.getByText('插件管理').click()
  await snap(page, 'plugin-light')
  await page.getByLabel('安装电脑控制').click()
  await chooseApp(page, '选择允许的应用', '计算器')
  await expect(
    page.locator('[data-plugin=desktop][data-installed=true] .plugin-go, .plugin-removal'),
  ).toBeVisible()
  await page.getByLabel('电脑控制详情').click()
  await page.getByText('添加应用').click()
  await chooseApp(page, '选择应用', '文本编辑')
  await page.getByText('添加', { exact: true }).click()
  await expect(page.getByLabel('文本编辑权限')).toHaveText('只读')
  await page.getByLabel('文本编辑权限').click()
  await page.getByText('允许操作', { exact: true }).click()
  await page.getByLabel('允许前台操作').click()
  await expect(page.getByLabel('允许前台操作')).toBeChecked()
  await page.getByRole('button', { name: '系统设置' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).desktopAction)).toBe('screen')
  const fits = () => page.locator('.settings').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)
  expect(await fits()).toBe(true)
  await snap(page, 'plugin-computer')
  await page.getByLabel('返回', { exact: true }).click()
  await page.evaluate(() => {
    ;(window as any).testFolder = '/Volumes/' + '项目工作区-and-tests/'.repeat(12)
  })
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  await expect(page.locator('[data-terminal-ready]')).toBeVisible()
  expect(await fits()).toBe(true)
  await snap(page, 'plugin-narrow')
  await page.getByLabel('返回', { exact: true }).click()
  expect(await fits()).toBe(true)
  await page.setViewportSize({ width: 1280, height: 824 })
  await page.getByLabel('电脑控制详情').click()
  await expect(page.getByLabel('文本编辑权限')).toHaveText('允许操作')
  await snap(page, 'plugin-mac-light')
  await page.getByLabel('移除 文本编辑').click()
  await expect(page.getByLabel('文本编辑权限')).toHaveCount(0)
})

test('plugin consent queue, default refusal, active stop and minimal receipt', async ({ page }) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  await page.evaluate(() => {
    const w = window as any
    for (const id of ['one', 'two'])
      w.emitPane('panetide-approval', {
        id,
        expires: Date.now() + 75000,
        origin: { name: 'Mac mini' },
        folder: '/Volumes/dev/Project',
        call: {
          tool: 'desktop_fill',
          chatId: 'chat0',
          args: { text: 'unittest' },
        },
        target: '文本编辑',
      })
  })
  await expect(page.locator('.approval')).toContainText('Mac mini')
  await expect(page.locator('.approval pre')).toContainText('unittest')
  await expect(page.getByRole('button', { name: '拒绝' })).toBeFocused()
  await snap(page, 'plugin-approval')
  await page.keyboard.press('Escape')
  await expect
    .poll(() => page.evaluate(() => (window as any).decisions))
    .toEqual([{ id: 'one', approve: false }])
  await page.getByText('允许一次').click()
  await expect(page.locator('.approval')).toHaveCount(0)
  await page.evaluate(() =>
    (window as any).emitPane('panetide-running', { id: 'two', tool: 'terminal_connect' }),
  )
  await page.locator('.tool-activity .control-stop').click()
  expect(await page.evaluate(() => (window as any).stopped)).toEqual(['two'])
  await page.evaluate(() =>
    (window as any).emitPane('panetide-receipt', {
      id: 'two',
      tool: 'terminal_connect',
      status: 'failed',
      time: Date.now(),
      from: 'Mac mini',
      project: 'PaneTide',
      title: 'git status --short\npython3 -m unittest',
      chatId: 'chat0',
      reason: '命令退出码 1',
    }),
  )
  await expect(page.locator('.tool-activity')).toHaveCount(0)
  await expect(page.locator('.recent')).toContainText('失败')
  await expect(page.locator('.recent')).toContainText('git status --short')
  await page.evaluate(() => {
    const events = [
      ['git diff', 'success'],
      ['cat docs/release.md', 'success'],
      ['rm -rf ./build', 'denied'],
      ['npm run build', 'stopped'],
      ['git status --short', 'success'],
    ]
    events.forEach(([title, status], i) =>
      (window as any).emitPane('panetide-receipt', {
        id: 'r' + i,
        tool: 'terminal_connect',
        title,
        chatId: 'chat0',
        project: 'PaneTide',
        time: Date.now() + i * 5000,
        status,
        from: i === 3 ? 'Mac mini' : undefined,
      }),
    )
  })
  await page.locator('.all-operations').click()
  await page
    .locator('.recent')
    .getByText(/python3 -m unittest/)
    .click()
  await expect(page.locator('.recent .operation-reason')).toBeVisible()
  await expect(page.locator('.recent')).toContainText('命令退出码 1')
  await expect(page.locator('.recent')).toContainText('已停止')
  await expect(page.locator('.recent')).toContainText('已拒绝')
  await page.locator('.settings').evaluate((e) => {
    e.scrollTop = e.scrollHeight
  })
  await snap(page, 'operations')
})

test('plugin activity searches titles, results and devices across three days', async ({ page }) => {
  await login(page)
  await page.getByText('设备管理').click()
  await page.locator('.station-row').first().click()
  await page.getByLabel('编辑本机名称').click()
  const name = page.getByLabel('本机名称', { exact: true })
  await name.fill('书房 Mac')
  await name.press('Enter')
  await page.getByText('插件管理').click()
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  await page.evaluate(() => {
    const w = window as any
    const now = Date.now(),
      hour = 3600 * 1000
    const data = [
      ['git status --short', 'success', 'PaneTide', ''],
      ['npm run build && npm run test:unit', 'failed', 'PaneTide', '公司 Mac mini'],
      ['git diff -- src/Board.tsx', 'success', 'PaneTide', ''],
      ['python3 -m unittest discover -s tests -v', 'success', 'Notes', '公司 Mac mini'],
      ['rm -rf ./build', 'denied', 'Notes', ''],
      ['cargo test --locked', 'stopped', 'PaneTide', ''],
      ['cat README.md', 'success', 'Notes', ''],
      ['npm run lint', 'success', 'PaneTide', ''],
      ['expired', 'success', 'Notes', ''],
    ]
    for (let i = data.length - 1; i >= 0; i--) {
      const [title, status, project, from] = data[i]
      const time = now - [0.05, 0.2, 0.4, 23.5, 24, 24.7, 47.2, 52, 76][i] * hour
      w.emitPane('panetide-receipt', {
        id: 'a' + i,
        tool: 'terminal_connect',
        chatId: 'chat0',
        title,
        from: from || undefined,
        project,
        time,
        status,
        reason: status === 'failed' ? '命令退出码 1' : undefined,
      })
    }
    w.emitPane('panetide-receipt', { id: 'other', tool: 'browser_read', time: now, status: 'success' })
  })
  const rows = page.locator('.operation-line')
  await expect(rows).toHaveCount(3)
  await page.getByRole('button', { name: '查看全部', exact: true }).click()
  await expect(rows).toHaveCount(8)
  await expect(page.locator('.operation-history')).not.toContainText('expired')
  await expect(page.locator('.operation-history')).toContainText('昨天')
  await page.getByText('npm run build && npm run test:unit').click()
  await expect(page.locator('.operation-reason')).toBeVisible()
  const arrow = rows.nth(1).locator('.operation-more')
  await expect(arrow).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await snap(page, 'operation-history')
  await rows
    .nth(1)
    .locator('.operation-summary')
    .evaluate((el: HTMLButtonElement) => {
      el.click()
      requestAnimationFrame(() => el.click())
    })
  await expect(rows.nth(1).locator('.operation-summary')).toHaveAttribute('aria-expanded', 'true')
  await rows.nth(1).locator('.operation-summary').click()
  await expect(arrow).toHaveCSS('transform', 'none')
  await expect(page.locator('.op-details')).toHaveCount(0)
  const search = page.getByLabel('搜索操作记录')
  await page.keyboard.press('Meta+f')
  await expect(search).toBeFocused()
  await search.fill('Mac mini')
  await expect(rows).toHaveCount(2)
  await page.getByLabel('筛选操作结果').click()
  await page.getByRole('menuitemradio', { name: '失败' }).click()
  await expect(rows).toHaveCount(1)
  await rows.first().click()
  await snap(page, 'operation-filter')
  await search.fill('no matches')
  await expect(page.getByText('没有匹配的操作')).toBeVisible()
  await page.getByText('清除筛选').click()
  await expect(rows).toHaveCount(8)
  await page.evaluate(() => ((window as any).slowHistory = 'lint'))
  await search.fill('lint')
  await page.waitForTimeout(155)
  await search.fill('git')
  await expect(rows).toHaveCount(2)
  await page.waitForTimeout(460)
  await expect(rows).toHaveCount(2)
  await search.fill('书房')
  await expect(rows).toHaveCount(6)
  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(rows).toHaveCount(8)
  await page.setViewportSize({ width: 730, height: 750 })
  await expect(page.locator('.operation-history')).toBeVisible()
  await rows.nth(1).click()
  await snap(page, 'operation-narrow')
  expect(await page.locator('.settings').evaluate((n) => n.scrollWidth <= n.clientWidth + 1)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(page.locator('.all-operations')).toBeVisible()
  await expect(rows).toHaveCount(3)
  await page.setViewportSize({ width: 1240, height: 810 })
  await page.getByText('外观设置').click()
  await page.getByText('浅色', { exact: true }).click()
  await page.getByText('插件管理').click()
  await page.getByLabel('终端控制详情').click()
  await page.locator('.all-operations').click()
  await expect(rows).toHaveCount(8)
  await snap(page, 'operation-light')
})
test('plugin history paginates, handles storage errors and excludes uninstalled records', async ({
  page,
}) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  await page.evaluate(() => {
    const w = window as any
    w.failHistory = true
    for (let i = 0; i < 35; i++)
      w.emitPane('panetide-receipt', {
        id: String(i),
        tool: 'terminal_connect',
        title: 'echo ' + i,
        chatId: 'chat' + (i % 2),
        time: Date.now(),
        status: 'success',
      })
  })
  await expect(page.getByRole('alert')).toContainText('本机操作记录暂不可用')
  await page.evaluate(() => ((window as any).failHistory = false))
  await page.getByText('重试').click()
  await expect(page.locator('.operation-line')).toHaveCount(3)
  await page.locator('.all-operations').click()
  await expect(page.locator('.operation-line')).toHaveCount(30)
  await page.getByText('下一页').click()
  await expect(page.locator('.operation-line')).toHaveCount(5)
  await expect(page.locator('.operation-line').last()).toContainText('echo 0')
  await page.getByText('上一页').click()
  await expect(page.locator('.operation-line').first()).toContainText('echo 34')
  await page.keyboard.press('Escape')
  await page.getByText('卸载插件').click()
  await page.getByText('确认卸载').click()
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  await expect(page.getByText('还没有操作记录')).toBeVisible()
})

test('large attachments use bounded chunks and previews release while the terminal stays warm', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const picker = page.locator('.active input[type=file]')
  await picker.setInputFiles(['src-tauri/icons/icon.png'])
  const preview = page.locator('.active .composer-file img')
  await expect(preview).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(320)
  const first = await preview.getAttribute('src')
  await page.locator('[data-chat="chat1"]').last().click()
  await expect(page.locator('.retained-terminal .composer-file img')).toHaveCount(0)
  await expect(page.locator('.retained-terminal .compose-bar')).toHaveCount(0)
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(preview).toHaveAttribute('src', /^blob:/)
  expect(await preview.getAttribute('src')).not.toBe(first)
  await page.getByRole('button', { name: '移除 icon.png' }).click()
  await picker.setInputFiles([
    {
      name: 'test.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(1024 * 1024 + 13, 7),
    },
    { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
  ])
  await page.locator('.active .compose-input').press('Enter')
  await expect(page.locator('.composer-file')).toHaveCount(0)
  const parts = await page.evaluate(() => (window as any).attachments)
  expect(parts.map((p: any) => p.bytes)).toEqual([524288, 524288, 13, 0])
  expect(parts.map((p: any) => p['x-offset'])).toEqual(['0', '524288', '1048576', '0'])
  expect(new Set(parts.map((p: any) => p['x-upload'])).size).toBe(2)
  expect(new Set(parts.map((p: any) => p['x-channel'])).size).toBe(1)
  const stats = await page.evaluate(() => (window as any).stats)
  expect(stats).toMatchObject({ attach: 2, detach: 0 })
  expect(stats.writes.at(-1)).toContain('test.bin\n/home/dev/.panetide/tmp/uploads/test/empty.txt')
})

test('one wheel path for the live grid, history rows and padding, even before the first paint', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      historyRows: Array.from({ length: 300 }, (_, i) => 'line ' + i),
    })
  })
  await login(page)
  const screen = page.locator('.pane .screen')
  const viewport = page.locator('.history-scroll')
  const wheel = (el: Locator, deltaY: number, deltaMode = 0) =>
    el.evaluate(
      (host, init) =>
        !host.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init })),
      { deltaY, deltaMode },
    )
  const offset = () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect(page.locator('.compose-input')).toBeEditable()
  await page.waitForTimeout(200)
  expect(await wheel(screen.locator('.xterm-rows'), -7)).toBe(true)
  await expect.poll(offset).toBe(7)
  expect(await wheel(viewport.locator('.history-live'), -7)).toBe(true)
  await expect.poll(offset).toBe(14)
  expect(await wheel(screen, -7)).toBe(true)
  await expect.poll(offset).toBe(21)
  const row = await screen
    .locator('.xterm-rows>div')
    .first()
    .evaluate((el) => el.getBoundingClientRect().height)
  await wheel(viewport, -1, 1)
  await expect.poll(offset).toBe(21 + row)
  await wheel(screen, -1, 1)
  await expect.poll(offset).toBe(21 + 2 * row)
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('wheel after failed history read retries locally without sending terminal keys', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await expect(page.locator('.compose-input')).toBeVisible()
  const wheel = () =>
    page
      .locator('.termhost')
      .evaluate((el) =>
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -5, cancelable: true, bubbles: true })),
      )
  await wheel()
  await expect.poll(() => page.evaluate(() => (window as any).historyCalls)).toBeGreaterThan(0)
  await expect(page.locator('.history-scroll')).toHaveCount(0)
  await page.evaluate(() => {
    ;(window as any).historyRows = Array(100).fill('older')
  })
  await wheel()
  await expect
    .poll(() =>
      page.locator('.history-scroll').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBe(5)
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('a settled full pane is ready for the first wheel event before the pointer arrives', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      fullRows: true,
      resizeEcho: true,
      historyDelay: 350,
      historyRows: Array.from({ length: 300 }, (_, i) => 'line ' + i),
    })
  })
  await login(page)
  await expect(page.locator('.compose-input')).toBeEditable()
  await expect.poll(() => page.evaluate(() => (window as any).historyCalls), { timeout: 2500 }).toBe(1)
  await page.waitForTimeout(450)
  const distance = await page.locator('.termhost').evaluate(async (el) => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -12, bubbles: true, cancelable: true }))
    await new Promise(requestAnimationFrame)
    const v = el.querySelector('.history-scroll')
    return v ? v.scrollHeight - v.clientHeight - v.scrollTop : 0
  })
  expect(distance).toBe(12)
  expect(await page.evaluate(() => (window as any).historyCalls)).toBe(1)
})

test('Codex uses only the thin review scrollbar without covering the last column', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      resizeEcho: true,
      historyRows: Array.from({ length: 200 }, (_, i) => 'output ' + i),
    })
  })
  await login(page)
  const host = page.locator('.termhost')
  await expect(page.locator('.compose-input')).toBeEditable()
  await page.evaluate(() => {
    const w = window as any
    w.terminalOutput(('output ' + 'x'.repeat(48) + '\r\n').repeat(600))
    w.echo('input')
  })
  await expect(host.locator('.xterm-rows')).toContainText('已整理好')
  await host.hover()
  await expect(host.locator('.xterm-scrollable-element > .scrollbar')).toHaveCount(2)
  await expect(host.locator('.scrollbar:visible')).toHaveCount(0)
  await page.mouse.wheel(0, -20)
  const reader = host.locator('.history-scroll')
  await expect(reader).toBeVisible()
  await expect(reader).toHaveCount(1)
  await expect(reader).toHaveCSS('overflow-y', 'auto')
  await expect(reader).toHaveCSS('scrollbar-width', 'thin')
  const gridWidth = await host
    .locator('.xterm-screen')
    .evaluate((el) => el.getBoundingClientRect().width)
  expect(await reader.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(Math.floor(gridWidth))
  await expect
    .poll(() => reader.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBe(20)
  await page.mouse.wheel(0, -20)
  await expect
    .poll(() => reader.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBe(40)
  // Headless WebKit can overlay the thumb without exposing a hit target.
  // Exercise a physical drag wherever the browser reserves a gutter.
  const thumb = await reader.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const width = box.width - el.clientWidth
    return {
      width,
      x: box.right - width / 2,
      y: box.y + ((el.scrollTop + el.clientHeight / 2) * el.clientHeight) / el.scrollHeight,
      top: el.scrollTop,
    }
  })
  if (thumb.width >= 1) {
    await page.mouse.move(thumb.x, thumb.y)
    await page.mouse.down()
    await page.mouse.move(thumb.x, thumb.y - 90, { steps: 12 })
    await page.mouse.up()
    await expect.poll(() => reader.evaluate((el) => el.scrollTop)).toBeLessThan(thumb.top - 90)
    await reader.hover()
  } else {
    await reader.evaluate((el) => {
      el.scrollTop = 700
    })
  }
  const picked = await reader.evaluate((el) => el.scrollTop)
  await page.mouse.wheel(0, -8)
  await expect.poll(() => reader.evaluate((el) => el.scrollTop)).toBe(picked - 8)
  await expect(host.locator('.scrollbar:visible')).toHaveCount(0)
  await snap(page, 'thin-transcript-scrollbar')
})

test('single notches follow the pointer back and forth without clicking or stealing focus', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, {
      compose: true,
      resizeEcho: true,
      fullRows: true,
      historyDelay: 300,
      historyRows: Array.from({ length: 320 }, (_, i) => '• 终端输出 ' + (i + 1)),
    })
  })
  await login(page)
  await drag(
    page,
    page.locator('.chat [data-chat="chat1"]').first(),
    page.locator('#pane-chat0'),
    0.92,
    0.5,
  )
  await finishLayout(page)
  const panes = [page.locator('#pane-chat0'), page.locator('#pane-chat1')]
  const editor = panes[1].locator('.compose-input')
  await editor.fill('草稿不跟着鼠标走')
  await page.waitForTimeout(900)
  const rects = await Promise.all(panes.map((p) => p.locator('.screen').boundingBox()))
  const offsets = () =>
    page.locator('.pane .screen').evaluateAll((els) =>
      els.map((el) => {
        const v = el.querySelector('.history-scroll')
        return v ? v.scrollHeight - v.clientHeight - v.scrollTop : 0
      }),
    )
  const expected = [0, 0]
  for (let i = 0; i < 12; i++) {
    const n = i % 2
    const rect = rects[n]!
    const x = i % 4 < 2 ? rect.width / 2 : 6
    await page.mouse.move(rect.x + x, rect.y + 112)
    await page.mouse.wheel(0, -7)
    expected[n] += 7
    await expect.poll(offsets, { timeout: 1100, intervals: [16, 32, 50] }).toEqual(expected)
  }
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue('草稿不跟着鼠标走')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  await snap(page, 'single-notch-split')
})

test('folder picker shares a cold read, caches navigation, and refreshes explicitly', async ({
  page,
}) => {
  await login(page)
  await page.evaluate(() => {
    ;(window as any).folderDelay = 250
  })
  const reads = () => page.evaluate(() => (window as any).folderReads?.length || 0)
  await page.getByLabel('新增项目').click()
  await expect.poll(reads).toBe(1)
  await page.locator('.dialog .folder-button').click()
  await expect(page.getByRole('option', { name: 'Project' })).toBeVisible()
  expect(await reads()).toBe(1)
  await expect(page.locator('.folder-picker aside')).toHaveCount(1)
  await expect(page.getByLabel('上一级', { exact: true })).toBeDisabled()
  await expect(page.locator('.folder-picker h2')).toHaveText('选择工作区')
  await page.getByRole('option', { name: 'Project' }).dblclick()
  await expect(page.getByRole('option', { name: 'Docs' })).toBeVisible()
  await page.getByLabel('后退', { exact: true }).click()
  await expect(page.getByRole('option', { name: 'Project' })).toBeVisible()
  await page.getByLabel('前进', { exact: true }).click()
  await expect(page.getByRole('option', { name: 'Docs' })).toBeVisible()
  expect(await reads()).toBe(2)
  await page.getByLabel('刷新目录').click()
  await expect.poll(reads).toBe(3)
  await page.getByLabel('关闭目录选择器').click()
  await page.keyboard.press('Escape')
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).closedPicker === (window as any).folderReads[0].picker),
    )
    .toBe(true)
})

test('multi-server split, hover, namespace and independent disconnect', async ({ page }) => {
  await login(page)
  await expect(page.locator('.server-picker')).toHaveCount(0)
  await page.getByText('设备管理').click()
  await page.getByRole('button', { name: '添加服务器', exact: true }).click()
  await expect(page.locator('.quick-host').first()).toContainText('work')
  await snap(page, 'server-add')
  await page.locator('.quick-host:enabled').first().click()
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await expect(page.locator('.server-row')).toHaveCount(2)
  await page.getByRole('button', { name: 'work', exact: true }).click()
  await page.getByLabel('重命名服务器').click()
  await page.getByLabel('服务器名称').fill('设计工作站')
  await page.getByLabel('服务器名称').press('Enter')
  await page.getByLabel('返回服务器列表').click()
  await snap(page, 'server-list')
  await page.getByLabel('返回工作区').click()
  const project = page.locator('[data-project$="_p0"] .nav-name').first()
  await project.hover()
  await expect(page.locator('.project-info')).toContainText('设计工作站')
  await snap(page, 'server-project')
  const chat = page.locator('[data-chat$="_chat0"]').first()
  await chat.hover()
  await expect(page.locator('.project-info')).toContainText('studio')
  await drag(page, chat, page.locator('.pane').first(), 0.93, 0.51)
  await expect(page.locator('.pane')).toHaveCount(2)
  await expect(page.locator('.pane-bar').filter({ hasText: '设计工作站' })).toHaveCount(0)
  await page.locator('.pane[data-id$="_chat0"] .handle span').hover()
  await expect(page.locator('.project-info')).toContainText('设计工作站')
  await snap(page, 'server-pane')
  await page.getByLabel('新增项目').click()
  await page.locator('.dialog .folder-button').click()
  await expect(page.locator('.multi-folder aside [aria-pressed=true]')).toContainText('设计工作站')
  await page.getByRole('option', { name: 'Project' }).click()
  await page.locator('.folder-picker').getByText('选择', { exact: true }).click()
  await page.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('.project').last()).toContainText('Project')
  const last = page.locator('.project').last()
  await last.hover()
  await last.getByLabel(/新建对话/).click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await expect(page.locator('.active .handle')).toContainText('新对话')
  const changes = await page.evaluate(() =>
    (window as any).routed.filter((x: any) => x.cmd === 'update_profile').map((x: any) => x.change),
  )
  expect(changes[0].project.id).not.toContain('_')
  expect(changes[1].chat.projectId).toBe(changes[0].project.id)
  expect(changes[1].chat.cwd).toBe('/home/dev/Project')
  await chat.click()
  await expect(page.locator('.pane')).toHaveCount(2)
  await expect
    .poll(() => page.evaluate(() => (window as any).routed.find((v: any) => v.cmd === 'attach')?.chat))
    .toBe('chat0')
  await page.locator('.server-picker').click()
  await snap(page, 'server-split')
  await page.getByRole('menuitem', { name: '全部服务器' }).click()
  await expect(page.locator('[data-chat="chat0"]').first()).toBeVisible()
  await expect(chat).toBeVisible()
  await page.reload()
  await expect(page.locator('.pane')).toHaveCount(2)
  await page.getByText('设备管理').click()
  await page.getByRole('button', { name: '设计工作站', exact: true }).click()
  await page.getByRole('button', { name: '断开连接' }).click()
  await expect(page.locator('.server-row').last()).toContainText('未连接')
  await page.getByLabel('返回工作区').click()
  await expect(page.locator('.pane')).toHaveCount(2)
  await expect(page.locator('.offline-pane,.recovery-note')).toHaveCount(1)
  await expect(page.locator('#pane-chat0')).toBeVisible()
  await page.getByText('设备管理').click()
  await page.locator('.server-row').last().click()
  await page.locator('.remote-detail').getByText('重新连接').click()
  await expect(page.getByText('断开连接')).toBeVisible()
  await page.getByLabel('返回服务器列表').click()
  await expect(page.locator('.server-row').last()).toContainText('已连接')
  await page.getByRole('button', { name: '设计工作站', exact: true }).click()
  await page.getByRole('button', { name: '断开连接' }).click()
  await expect(page.locator('.server-row').last()).toContainText('未连接')
  await page.getByRole('button', { name: '设计工作站', exact: true }).click()
  await page.getByRole('button', { name: '移除服务器' }).click()
  await page.getByText('确认移除').click()
  await expect(page.locator('.server-row')).toHaveCount(1)
})

test('direct SSH opens a native PTY without enrolling a server account', async ({ page }) => {
  await login(page)
  await page.getByText('设备管理').click()
  await page.getByRole('button', { name: '添加服务器', exact: true }).click()
  await page.evaluate(() => {
    ;(window as any).direct = true
  })
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.locator('input[type=password]')).toHaveCount(0)
  await page.getByLabel('程序路径').fill('/usr/bin/codex')
  await page.getByText('验证路径').click()
  await snap(page, 'server-direct')
  await expect(page.locator('.agent-picker')).toBeVisible()
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await expect(page.locator('.pane.active .handle')).toContainText('Codex')
  await page.locator('.pane.active').getByLabel('对话操作').click()
  await expect(page.getByRole('menu')).not.toContainText(/切换为|始终保持运行|结束终端/)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '新建终端' }).click()
  await startChat(page, false)
  await expect(page.locator('.pane.active .handle')).toContainText('终端 2')
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).routed.filter((r: any) => r.cmd === 'attach').length),
    )
    .toBe(2)
  const calls = await page.evaluate(() => (window as any).routed.map((r: any) => r.cmd))
  for (const cmd of ['login', 'open_agent', 'update_profile', 'model_catalog', 'input_history'])
    expect(calls).not.toContain(cmd)
  await page.reload()
  await expect(page.locator('.app')).toBeVisible()
  await expect(page.locator('.server-picker')).toHaveCount(0)
})

test('install reports the exact failing stage inline without affecting other plugins', async ({
  page,
}) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.evaluate(() => {
    ;(window as any).installError = '无法写入浏览器组件 · 磁盘空间不足'
  })
  await page.getByLabel('安装浏览器控制').click()
  const entry = page.locator('.plugin-entry').filter({ has: page.locator('[data-plugin="browser"]') })
  await expect(entry.getByRole('alert')).toHaveText('无法写入浏览器组件 · 磁盘空间不足')
  await expect(page.getByLabel('安装终端控制')).toBeEnabled()
  await snap(page, 'plugin-install-error')
  await page.evaluate(() => {
    ;(window as any).installError = ''
  })
  await page.getByLabel('安装浏览器控制').click()
  await connectBrowser(page)
  await page.getByLabel('浏览器控制详情').click()
  await expect(page.getByRole('switch', { name: '启用Google Chrome' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('SSH config supports a per-connection key and changing it does not detach a live chat', async ({
  page,
}) => {
  await login(page)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').click()
  await expect(page.getByText('SSH 私钥')).toHaveCount(0)
  await page.getByText('编辑连接').click()
  await page.getByLabel('指定 SSH 私钥').click()
  await page.getByText('保存更改').click()
  await expect.poll(() => page.evaluate(() => (window as any).savedKey)).toBe('/tmp/panetide-test-key')
  await snap(page, 'key-detail')
  await page.getByText('编辑连接').click()
  await page.getByLabel('私钥文件').fill('')
  await page.getByText('保存更改').click()
  await expect.poll(() => page.evaluate(() => (window as any).savedKey)).toBe('')
  expect(await page.evaluate(() => (window as any).stats.detach)).toBe(0)
})

test('SSH outage shares one restore across panes and preserves text without sending', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await splitLegacy(page)
  const first = page.locator('.pane .compose-input').first()
  await first.fill('保留草稿')
  await page.waitForTimeout(550)
  await first.evaluate((el) => {
    ;(window as any).keptEditor = el
  })
  const count = await page.evaluate(() => {
    const w = window as any
    w.deadMaster = true
    w.authWait = 2200
    for (let n = 0; n < 10; n++)
      window.dispatchEvent(new CustomEvent('panetide:ssh-check', { detail: '' }))
    return w.bootstrapCount
  })
  await expect(page.getByText('正在恢复连接', { exact: true })).toHaveCount(2)
  await first.fill('继续编辑')
  await expect(page.locator('.pane .compose-send').first()).toBeDisabled()
  await snap(page, 'ssh-restoring')
  await expect(page.getByText('正在恢复连接', { exact: true })).toHaveCount(0)
  await expect(page.locator('.pane .compose-input')).toHaveCount(2)
  await expect(first).toHaveValue('继续编辑')
  expect(await first.evaluate((el) => (window as any).keptEditor === el)).toBeTruthy()
  expect(await page.evaluate(() => (window as any).bootstrapCount)).toBe(count + 1)
})
test('SSH channel refusal preserves a hidden terminal and explains the capacity issue', async ({
  page,
}) => {
  await login(page)
  await page.evaluate(() => {
    ;(window as any).channelFull = 1
  })
  await page.locator('[data-chat="chat1"]').first().click()
  await expect(page.getByText(/SSH 通道暂时不可用/)).toBeVisible()
  await expect(page.locator('.retained-terminal')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(2)
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(page.locator('.pane.active .xterm-rows')).toContainText('OpenAI Codex')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(2)
})
test('SSH channel refusal never removes visible terminals or loops', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).channelFull = 1
  })
  await enter(page)
  await openFirst(page)
  await expect(page.getByText(/SSH 通道暂时不可用/)).toBeVisible()
  await snap(page, 'ssh-limits')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
})

test('native command approval rows are clickable only on a current prompt', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const draft = page.locator('.compose-input')
  await draft.fill('保留草稿')
  const output = (rows: string[]) =>
    page.evaluate((rows) => (window as any).terminalOutput('\x1b[2J\x1b[H' + rows.join('\r\n')), rows)
  const prompt = [
    '  Would you like to run the following command?',
    '',
    '  $ hostname',
    '',
    '› 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    '',
    '  Press enter to confirm or esc to cancel',
  ]
  await output(prompt.slice(0, -1))
  await expect(draft).toHaveCount(0)
  await expect(page.locator('.native-approval-option')).toHaveCount(0)
  await output(prompt)
  const options = page.locator('.native-approval-option')
  await expect(options).toHaveCount(2)
  await options.first().hover()
  await snap(page, 'native-approval')
  await options.first().click()
  await expect.poll(() => page.evaluate(() => (window as any).stats.writes)).toEqual(['y'])
  await output(prompt.map((s) => s.replace('hostname', 'pwd')))
  await options.last().click()
  await expect.poll(() => page.evaluate(() => (window as any).stats.writes)).toEqual(['y', '\x1b'])
  await output([
    prompt[0],
    prompt[2],
    prompt[4],
    "  2. Yes, and don't ask again for commands that start with",
    '     `hostname` (p)',
    '  3. No, and tell Codex what to do differently (esc)',
    '',
    prompt[7],
  ])
  await expect(options).toHaveCount(3)
  await output([prompt[0], prompt[2], prompt[4], prompt[5], '  Request expired'])
  await expect(options).toHaveCount(0)
  const rule = '─'.repeat(28)
  await output([
    '× Review timed out before codex could run hostname',
    '',
    rule,
    '› Ask Codex to do anything',
    rule,
    'Workspace · Approve for me · GPT-6.3 Astra medium\x1b[4;3H',
  ])
  await expect(options).toHaveCount(0)
  await expect(draft).toHaveValue('保留草稿')
  await snap(page, 'timeout')
  await expect(page.getByText('自动审查超时，命令未执行')).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Review timed out')
  await page.getByLabel('调整权限').click()
  await expect(page.getByRole('option').filter({ hasText: '请求批准' })).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([
    'y',
    '\x1b',
    '\x1b[200~/permissions\x1b[201~\r',
  ])
})

test('Codex user rows follow five themes and keep ANSI output intact', async ({ page }) => {
  const lines = [
    '\x1b[48;5;238m\x1b[1;2m\x1b[38;5;255m› \x1b[0m\x1b[38;5;255m\x1b[48;5;238m在我的电脑上检查项目          ',
    '   保留下一行文字                 ',
    '                                ',
    '\x1b[0m• 已连接\x1b[48;5;238m                       \x1b[0m',
    '\x1b[48;5;238m› 1. Yes\x1b[0m',
    '\x1b[48;2;68;68;68m›  继续\x1b[0m',
  ]
  await page.evaluate(
    (rows) =>
      Object.assign(window, { compose: true, historyRows: [...Array(60).fill('older'), ...rows] }) &&
      true,
    lines,
  )
  await login(page)
  await expect(page.locator('.compose-input')).toBeVisible()
  const live = page.locator('.xterm-screen .xterm-rows').first()
  await page.evaluate(
    (lines) =>
      (window as any).terminalOutput(
        '\x1b[2J\x1b[H' + lines.join('\r\n') + '\r\n\x1b[10;1H› Ask Codex to do anything',
      ),
    lines,
  )
  await expect(live.locator('[data-message]')).toHaveCount(3)
  await expect(live.locator('[data-message=bottom]')).toContainText('保留下一行文字')
  await expect(live.locator('div').nth(3).locator('.message-fill').last()).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  )
  await expect(live.locator('div').nth(4)).not.toHaveAttribute('data-message')
  for (const theme of ['星云', '潮汐', '晨雾', '浅色', '深色']) {
    await page.getByText('外观设置', { exact: true }).first().click()
    await page.getByText(theme, { exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(live.locator('[data-message=single]')).toBeVisible()
    await snap(page, 'messages-' + theme)
  }
  await page.evaluate(() => (window as any).terminalOutput('\x1b[2J\x1b[H普通输出'))
  await expect(live.locator('[data-message]')).toHaveCount(0)
})
test('terminal policy scope and approval', async ({ page }) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  await expect(page.getByLabel('命令执行权限')).toContainText('仅高风险时询问')
  await page.getByLabel('命令执行权限').click()
  await page.getByRole('menuitemradio', { name: '每次询问' }).click()
  await expect(page.getByLabel('命令执行权限')).toContainText('每次询问')
  await expect(page.getByText('设备权限', { exact: true })).toHaveCount(0)
  await snap(page, 'terminal-rules')
  await page.evaluate(() =>
    (window as any).emitPane('panetide-approval', {
      target: '工作服务器 · 项目',
      id: 'test',
      expires: Date.now() + 75000,
      call: { tool: 'terminal_connect', chatId: 'chat0', args: { command: 'hostname' } },
    }),
  )
  await expect(page.locator('.approval pre')).toHaveText('hostname')
  await snap(page, 'terminal-approval')
  await page.locator('.approval').getByRole('button', { name: '允许一次', exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).decisions))
    .toEqual([{ id: 'test', approve: true }])
})

test('Codex message padding survives partial DOM redraws, trimmed rows and selection', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await expect(page.locator('.compose-input')).toBeVisible()
  const live = page.locator('.xterm-screen .xterm-rows').first()
  const send = (s: string) => page.evaluate((s) => (window as any).terminalOutput(s), s)
  const gray = '\x1b[48;5;238m'
  const reset = '\x1b[0m'
  const pad = gray + ' '.repeat(75) + reset
  const message =
    gray +
    '\x1b[1;2m\x1b[38;5;255m› ' +
    reset +
    gray +
    '\x1b[38;5;255m能不能看到本机 /Volumes/dev/Game 有哪些文件' +
    ' '.repeat(21) +
    reset
  const frame = (padding: string) =>
    '\x1b[2J\x1b[H' +
    [
      '• 已连接',
      padding,
      message,
      padding,
      '',
      '• 我先确认哪台设备是本机，再查看目录清单。',
      '',
      '',
      '',
    ].join('\r\n') +
    '\x1b[12;1H'
  await send(frame(pad))
  const user = live.locator('[data-message=single]')
  const above = live.locator('[data-message-pad=above]')
  const below = live.locator('[data-message-pad=below]')
  await expect(above).toHaveCount(1)
  await expect(below).toHaveCount(1)
  const style = () =>
    live.evaluate((el) =>
      Array.from(el.querySelectorAll('[data-message],[data-message-pad]'), (row) => {
        const pseudo = row.hasAttribute('data-message')
          ? null
          : row.getAttribute('data-message-pad') === 'above'
            ? '::after'
            : '::before'
        const css = getComputedStyle(row, pseudo)
        return [css.backgroundColor, parseFloat(css.height)]
      }),
    )
  const original = await style()
  expect(original[0][0]).toBe(original[1][0])
  expect(original[2][0]).toBe(original[1][0])
  expect(Number(original[0][1]) + Number(original[2][1])).toBeGreaterThan(0.9 * Number(original[1][1]))
  await snap(page, 'message-padding')
  await user.evaluate((row) =>
    row.replaceChildren(
      ...Array.from(row.children, (span) => {
        const node = span.cloneNode(true) as HTMLElement
        node.classList.remove('message-fill')
        return node
      }),
    ),
  )
  await expect(live.locator('[data-message] span.xterm-bg-238:not(.message-fill)')).toHaveCount(0)
  await expect(live.locator('[data-message-pad] span').first()).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  )
  await send(frame(''))
  await expect(above).toHaveText('')
  expect(await style()).toEqual(original)
  await send('\x1b[2J\x1b[H' + gray + '› 1. Yes' + reset + '\x1b[8;1H')
  await expect(live.locator('[data-message-pad],[data-message]')).toHaveCount(0)
})

test('pane input switch preserves the PTY, unsent text, attachments and native focus', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, historyRows: Array(80).fill('older') })
  })
  await login(page)
  const pane = page.locator('#pane-chat0')
  const editor = pane.locator('.compose-input')
  await editor.fill('尚未发送的草稿')
  await pane.getByLabel('附件文件').setInputFiles('package.json')
  const terminal = await pane.locator('.xterm').elementHandle()
  await pane.getByLabel('对话操作').click()
  const menu = page.locator('[role=menu]').first()
  await expect(menu).not.toContainText(/归档|删除|置顶|重命名|移到项目|锁定面板|放大对话/)
  await snap(page, 'pane-actions')
  await page.getByText('切换为终端输入', { exact: true }).click()
  await expect(editor).toHaveCount(0)
  await expect(pane.locator('.xterm-helper-textarea')).toBeFocused()
  await expect(pane.locator('.xterm')).toHaveCSS('max-height', 'none')
  await snap(page, 'native-input')
  await page.keyboard.type('test')
  await expect.poll(() => page.evaluate(() => (window as any).stats.writes.join(''))).toContain('test')
  await pane
    .locator('.termhost')
    .evaluate((el) =>
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -48, cancelable: true, bubbles: true })),
    )
  await expect(pane.locator('.history-scroll')).toBeVisible()
  await pane.locator('.handle').click({ button: 'right' })
  await page.getByText('切换为输入框输入', { exact: true }).click()
  await expect(pane.locator('.history-scroll')).toHaveCount(0)
  await expect(editor).toHaveValue('尚未发送的草稿')
  await expect(editor).toBeFocused()
  await expect(pane.locator('.compose-files')).toContainText('package.json')
  expect(await terminal!.evaluate((el) => el.isConnected)).toBe(true)
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 1, detach: 0 })
})
test('input preference belongs to one conversation across split and reload', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).compose = true
  })
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await page.getByLabel('对话操作').click()
  await page.getByText('切换为终端输入').click()
  await page.locator('[data-chat=chat1]').first().click({ button: 'right' })
  await page.getByText('在分屏中打开').hover()
  await page.getByText('移到右侧').click()
  const first = page.locator('#pane-chat0')
  await expect(first.locator('[data-native-input]')).toHaveCount(1)
  await expect(page.locator('.pane.active .compose-input')).toBeVisible()
  await page.reload()
  await expect(first.locator('[data-native-input] .xterm-rows')).toContainText('Codex')
  await expect(page.locator('.pane:not(#pane-chat0) .compose-input')).toBeVisible()
})
for (const side of ['左侧', '上方']) {
  test('split from title ' + side, async ({ page }) => {
    await login(page)
    await page.getByLabel('对话操作').click()
    await page.getByText('新建分屏').hover()
    await page.getByText('在' + side + '新建').click()
    await expect(page.locator('.pane')).toHaveCount(2)
    await finishLayout(page)
    const a = await page.locator('#pane-chat0').boundingBox()
    const b = await page.locator('.pane.active').boundingBox()
    const axis = side === '左侧' ? 'x' : 'y'
    expect(b![axis]).toBeLessThan(a![axis])
  })
}

test('raw input keeps native colors and pending CLI text until the prompt is empty', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const menu = () => page.getByLabel('对话操作').click()
  const editor = page.locator('.compose-input')
  await editor.fill('本机草稿')
  const emit = (draft: string) =>
    page.evaluate((draft) => {
      const rule = '─'.repeat(40)
      const rows = [
        '',
        '\x1b[48;5;238m› 已发送的消息\x1b[0m',
        '',
        '• 已收到',
        '',
        '',
        rule,
        '› ' + (draft || '\x1b[2mAsk Codex to do anything\x1b[0m'),
        rule,
        '  Read Only · Ask for approval · GPT-6.3 Astra medium',
      ]
      ;(window as any).terminalOutput(
        '\x1b[2J\x1b[H' + rows.join('\r\n') + '\x1b[8;' + (3 + draft.length) + 'H',
      )
    }, draft)
  await emit('')
  await expect(page.locator('[data-message=single]')).toHaveCount(1)
  await menu()
  await page.getByText('切换为终端输入').click()
  await expect(page.locator('[data-message],.message-fill,[data-message-pad]')).toHaveCount(0)
  await emit('draft')
  await expect(page.locator('.xterm-rows')).toContainText('› draft')
  await menu()
  await page.getByText('切换为输入框输入').click()
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await expect(editor).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('› draft')
  await emit('')
  await expect(editor).toHaveValue('本机草稿')
  await expect(page.locator('[data-message=single]')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).stats.writes.join(''))).not.toMatch(/[\r\n]/)
  await menu()
  await expect(page.getByRole('menuitemcheckbox', { name: '始终保持运行' })).toHaveCount(0)
  await page.getByText('新建分屏', { exact: true }).hover()
  await expect(page.getByText('在左侧新建')).toBeVisible()
  await snap(page, 'split-options')
})

test('device workspace is bound to the new Agent and can be browsed without SSH paths', async ({
  page,
}) => {
  await login(page)
  await page.getByLabel('新增项目').click()
  await page.locator('.dialog .folder-button').click()
  await page.locator('.folder-picker aside').getByText('MacBook Pro').click()
  await page.getByRole('option', { name: 'Documents' }).click()
  await snap(page, 'workspace-picker')
  await page.locator('.folder-picker').getByText('选择', { exact: true }).click()
  await expect(page.locator('.dialog input')).toHaveValue('Documents')
  await page.getByRole('button', { name: '创建项目' }).click()
  const project = page.locator('.project').filter({ hasText: 'Documents' }).last()
  await project.hover()
  await project.getByLabel(/新建对话/).click()
  await startChat(page)
  await expect
    .poll(() => page.evaluate(() => (window as any).bindings.at(-1)))
    .toMatchObject({ kind: 'device', id: 'local', path: '/home/dev/Documents' })
})
test('draft recovery and original image preview stay isolated and clear on send', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).compose = true
  })
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  const area = page.locator('.compose-input')
  await area.fill('草稿：未发送\n第二行')
  await page.getByLabel('附件文件').setInputFiles(['src-tauri/icons/icon.png', 'package.json'])
  await page.locator('.composer-file.image img').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByLabel('放大', { exact: true }).click()
  await snap(page, 'preview-image')
  await page.keyboard.press('Escape')
  await expect(area).toBeFocused()
  await page.reload()
  await expect(area).toHaveValue('草稿：未发送\n第二行')
  await expect(page.locator('.composer-file')).toHaveCount(2)
  await area.press('Enter')
  await expect(area).toHaveValue('')
  await page.reload()
  await expect(area).toHaveValue('')
  await expect(page.locator('.composer-file')).toHaveCount(0)
})
test('pane command hints do not resize menus and shortcuts work', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await page.getByLabel('对话操作').click()
  await page.getByText('新建分屏', { exact: true }).hover()
  const sub = page.locator('.split-options')
  await expect(sub).toBeVisible()
  const width = await sub.evaluate((el) => el.clientWidth)
  expect(width).toBeLessThan(185)
  await page.keyboard.down('Meta')
  await expect(sub.locator('kbd').first()).toBeVisible()
  expect(await sub.evaluate((el) => el.clientWidth)).toEqual(width)
  await snap(page, 'shortcuts')
  await page.keyboard.up('Meta')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Meta+j')
  await expect(page.locator('[data-native-input]')).toHaveCount(1)
  await page.keyboard.press('Meta+Alt+ArrowRight')
  await expect(page.locator('.pane')).toHaveCount(2)
})

test('stream fragments keep editor mounted until a real native choice', async ({ page }) => {
  await page.evaluate(() => Object.assign(window, { compose: true }) && true)
  await login(page)
  const area = page.locator('.compose-input')
  await area.fill('尚未发送的草稿')
  const editor = await area.elementHandle()
  await page.evaluate(() => {
    const w = window as any
    w.terminalOutput('\x1b[2J\x1b[H• Ran a command\r\n  Working (2s)')
    setTimeout(() => w.echo(''), 85)
  })
  await page.waitForTimeout(230)
  expect(await editor!.evaluate((el) => el.isConnected)).toBeTruthy()
  await expect(area).toBeFocused()
  await expect(area).toHaveValue('尚未发送的草稿')
  await page.evaluate(() => (window as any).echo('confirmation'))
  await expect(area).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText('Allow this command?')
})
test('web links open only by explicit gesture in terminal and scrollback', async ({ page }) => {
  await page.evaluate(() => {
    const rows = Array(90).fill('output')
    rows[88] = '\x1b]8;;https://example.org/history\x1b\\历史说明\x1b]8;;\x1b\\'
    Object.assign(window, { compose: true, historyRows: rows })
  })
  await login(page)
  const area = page.locator('.compose-input')
  await expect(area).toBeEditable()
  await page.evaluate(() =>
    (window as any).terminalOutput(
      '\x1b7\x1b[1;1H\x1b[2K\x1b]8;;https://example.org/live\x07说明链接\x1b]8;;\x07\x1b[2;1H\x1b[2K查看 https://example.org/plain\x1b8',
    ),
  )
  const host = page.locator('.termhost')
  const opened = () => page.evaluate(() => (window as any).openedWebLink)
  const row = host.locator('.xterm-rows>div').first()
  await expect(row).toContainText('说明链接')
  await row.hover({ force: true, position: { x: 16, y: 8 } })
  await expect(host).toHaveAttribute('title', 'https://example.org/live')
  await page.mouse.down()
  await page.mouse.up()
  expect(await opened()).toBeUndefined()
  await page.keyboard.down('Meta')
  await page.mouse.down()
  await page.mouse.up()
  await page.keyboard.up('Meta')
  await expect.poll(opened).toBe('https://example.org/live')
  const plain = host.locator('.xterm-rows>div').nth(1)
  await plain.hover({ force: true, position: { x: 86, y: 8 } })
  await expect(host).toHaveAttribute('title', 'https://example.org/plain')
  await page.mouse.down({ button: 'right' })
  await page.mouse.up({ button: 'right' })
  await page.getByRole('menuitem', { name: '打开链接' }).click()
  await expect.poll(opened).toBe('https://example.org/plain')
  await host.evaluate((el) =>
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -220, bubbles: true, cancelable: true })),
  )
  const history = page.locator('.history-lines [data-web]').first()
  await expect(history).toHaveText('历史说明')
  await expect(page.locator('.history-lines')).not.toContainText([']8;;'])
  await history.click({ modifiers: ['Meta'] })
  await expect.poll(opened).toBe('https://example.org/history')
})
for (const setting of ['外观设置', '插件管理', '设备管理'])
  test('one wheel after settings ' + setting, async ({ page }) => {
    await page.evaluate(() => {
      Object.assign(window, {
        compose: true,
        historyRows: Array(160).fill('archive'),
        historyDelay: 160,
      })
    })
    await login(page)
    const host = page.locator('.termhost')
    const wheel = () =>
      host.evaluate((el) =>
        el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -105 })),
      )
    const back = async () => {
      await page.getByText(setting, { exact: true }).first().click()
      await page.keyboard.press('Escape')
      await expect(page.locator('main')).toHaveAttribute('data-page', 'chat')
    }
    const distance = () =>
      page
        .locator('.history-scroll')
        .evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))
    await wheel()
    await expect.poll(distance).toBe(105)
    await back()
    expect(await distance()).toBe(105)
    await wheel()
    await expect.poll(distance).toBe(210)
    expect(await page.evaluate(() => (window as any).historyCalls)).toBe(1)
    await page.keyboard.press('Escape')
    await back()
    await page.evaluate(() => {
      ;(window as any).terminalOutput('\x1b[2J\x1b[H• Working ...')
    })
    await page.waitForTimeout(35)
    await wheel()
    await page.evaluate(() => {
      ;(window as any).echo('')
    })
    await expect.poll(distance).toBe(105)
    expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
  })
test('first wheel while reopening a hidden window uses the same live attachment', async ({ page }) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, historyRows: Array(160).fill('archive') })
  })
  await login(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-park', 1)
  })
  await expect(page.locator('.board')).toBeHidden()
  await page.evaluate(() => (window as any).emitPane('panetide-wake', { generation: 2 }))
  await expect(page.locator('.board')).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 1, detach: 0 })
  await page
    .locator('.termhost')
    .evaluate((el) =>
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -95 })),
    )
  await expect
    .poll(() =>
      page
        .locator('.history-scroll')
        .evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)),
    )
    .toBe(95)
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})

test('control strip groups devices and supports per-job stop in every theme', async ({ page }) => {
  await login(page)
  const emit = async (id: string, tool: string, title: string) =>
    page.evaluate(
      ({ id, tool, title }) =>
        (window as any).emitPane('panetide-running', {
          id,
          tool,
          title,
          from: '书房 Mac',
          chatId: 'chat0',
        }),
      { id, tool, title },
    )
  await emit('a', 'terminal_connect', 'npm run build')
  const badge = page.locator('.tool-activity')
  await expect(badge).toContainText('终端控制中')
  await emit('b', 'browser_read', '读取网页')
  await emit('c', 'desktop_press', '点击「新建文件夹」')
  await expect(badge).toContainText('控制中 · 3')
  for (const theme of ['星云', '潮汐', '晨雾', '浅色', '深色']) {
    await page.getByText('外观设置', { exact: true }).first().click()
    await page.getByText(theme, { exact: true }).click()
    await page.keyboard.press('Escape')
    await badge.locator('button').first().hover()
    await expect(page.locator('.control-job')).toHaveCount(3)
    await snap(page, 'control-' + theme)
    await page.mouse.move(500, 220)
    await expect(page.locator('.control-job')).toHaveCount(0)
  }
  await badge.locator('button').first().click()
  await page.getByLabel('停止 npm run build', { exact: true }).click()
  expect(await page.evaluate(() => (window as any).stopped)).toEqual(['a'])
  await page.evaluate(() => (window as any).emitPane('panetide-ended', 'a'))
  await badge.getByLabel('全部停止').click()
  expect(await page.evaluate(() => (window as any).stopped)).toEqual(['a', 'b', 'c'])
  await page.evaluate(() => {
    for (const id of ['b', 'c']) (window as any).emitPane('panetide-ended', id)
  })
  await expect(badge).toHaveCount(0)
  await page.keyboard.press('Meta+b')
  await emit('d', 'desktop_open', '打开 Finder')
  await expect(badge).toBeVisible()
  await snap(page, 'control-compact')
  const handle = await page.locator('.pane .handle').first().boundingBox()
  const pill = await badge.boundingBox()
  expect(pill!.x + pill!.width).toBeLessThanOrEqual(handle!.x)
})

for (const [plugin, tool, title, project] of [
  ['浏览器控制', 'browser_click', '点击「Sign in」', 'github.com'],
  ['电脑控制', 'desktop_press', '点击「新建文件夹」', 'Finder'],
]) {
  test('operation details and source chat for ' + plugin, async ({ page }) => {
    await login(page)
    await page.getByText('插件管理', { exact: true }).click()
    await page.getByLabel('安装' + plugin).click()
    if (plugin === '浏览器控制') await connectBrowser(page)
    else await chooseApp(page, '选择允许的应用', '计算器')
    await expect(page.locator('.plugin-go')).toBeVisible()
    await page.getByLabel(plugin + '详情').click()
    await expect(page.locator('.all-operations')).toBeVisible()
    await page.evaluate(
      ({ tool, title, project }) => {
        ;(window as any).emitPane('panetide-receipt', {
          id: 'op',
          tool,
          title,
          project,
          chatId: 'chat0',
          time: Date.now(),
          from: 'devbox',
          durationMs: 320,
          status: 'success',
        })
      },
      { tool, title, project },
    )
    await expect(page.locator('.operation-summary')).toContainText(title)
    await page.locator('.all-operations').click()
    await expect(page.locator('.history-title')).toContainText(plugin)
    await expect(page.locator('.operation-summary')).toContainText(project)
    await page.locator('.operation-summary').click()
    await expect(page.locator('.op-details')).toContainText('0.32 秒')
    await snap(page, tool + '-detail')
    await page.locator('.op-details dd button').click()
    await expect(page.locator('main')).toHaveAttribute('data-page', 'chat')
  })
}

test('short window close preserves the live terminal, history position and draft without SSH', async ({
  page,
}) => {
  await page.evaluate(() => {
    Object.assign(window, { compose: true, historyRows: Array(150).fill('archive') })
  })
  await login(page)
  const area = page.locator('.compose-input')
  await area.fill('不重连，保留草稿')
  const original = await area.elementHandle()
  const wheel = () =>
    page
      .locator('.termhost')
      .evaluate((el) =>
        el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 })),
      )
  await wheel()
  const position = () =>
    page
      .locator('.history-scroll')
      .evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))
  await expect.poll(position).toBe(100)
  const logins = await page.evaluate(() => (window as any).bootstrapCount)
  for (const n of [1, 5, 9]) {
    await page.evaluate((n) => (window as any).emitPane('panetide-park', n), n)
    await expect(page.locator('.board')).toBeHidden()
    await page.evaluate((n) => {
      const w = window as any
      w.emitPane('panetide-wake', { generation: n + 3, released: false })
      w.emitPane('panetide-sleep', n + 2)
    }, n)
    await expect(area).toBeVisible()
    await expect(area).toHaveValue('不重连，保留草稿')
    expect(await original!.evaluate((el) => el.isConnected)).toBeTruthy()
    expect(await position()).toBe(100)
  }
  await wheel()
  await expect.poll(position).toBe(200)
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({
    attach: 1,
    detach: 0,
    writes: [],
  })
  expect(await page.evaluate(() => (window as any).bootstrapCount)).toBe(logins)
})
test('background output reaches the same split and retained panes', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await page.locator('[data-chat="chat1"]').first().click()
  await expect(page.locator('.retained-terminal')).toHaveCount(1)
  await splitLegacy(page)
  await expect(page.locator('.pane .compose-input')).toHaveCount(2)
  const before = await page.evaluate(() => (window as any).stats.attach)
  await page.evaluate(() => (window as any).emitPane('panetide-park', 1))
  await expect(page.locator('.board')).toBeHidden()
  await page.evaluate(() => {
    const w = window as any
    w.terminalOutput('\x1b7\x1b[1;1H\x1b[2Kbackground marker\x1b8')
  })
  await page.waitForTimeout(120)
  await page.evaluate(() =>
    (window as any).emitPane('panetide-wake', { generation: 4, released: false }),
  )
  await expect(page.locator('.pane .compose-input')).toHaveCount(2)
  await expect(page.locator('.retained-terminal')).toHaveCount(1)
  await expect(page.locator('.board')).toContainText('background marker')
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({
    attach: before,
    detach: 0,
    writes: [],
  })
})
test('dead SSH master during park restores once on wake', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await page.locator('.compose-input').fill('离线不重发')
  await page.evaluate(() => (window as any).emitPane('panetide-park', 1))
  await expect(page.locator('.board')).toBeHidden()
  const count = await page.evaluate(() => {
    const w = window as any
    w.deadMaster = true
    w.authWait = 260
    window.dispatchEvent(new Event('focus'))
    return w.bootstrapCount
  })
  await page.waitForTimeout(150)
  expect(await page.evaluate(() => (window as any).bootstrapCount)).toBe(count)
  await page.evaluate(() =>
    (window as any).emitPane('panetide-wake', { generation: 4, released: false }),
  )
  await expect.poll(() => page.evaluate(() => (window as any).bootstrapCount)).toBe(count + 1)
  await expect(page.locator('.compose-input')).toHaveValue('离线不重发')
  expect(await page.evaluate(() => (window as any).stats.writes)).toEqual([])
})
test('only a broken PTY reattaches on wake with a healthy master', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).compose = true
  })
  await login(page)
  await splitLegacy(page)
  await expect(page.locator('.compose-input')).toHaveCount(2)
  const count = await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-park', 1)
    return w.bootstrapCount
  })
  await expect(page.locator('.board')).toBeHidden()
  await page.evaluate(() => (window as any).exitPty())
  await expect(page.locator('.recovery-note')).toHaveCount(1)
  await page.evaluate(() =>
    (window as any).emitPane('panetide-wake', { generation: 4, released: false }),
  )
  await expect(page.locator('.compose-input')).toHaveCount(2)
  expect(await page.evaluate(() => (window as any).bootstrapCount)).toBe(count)
  await expect
    .poll(() => page.evaluate(() => (window as any).stats))
    .toMatchObject({ attach: 3, writes: [] })
})

test('default project path follows typing and existing directories require confirmation', async ({
  page,
}) => {
  await login(page)
  await page.getByLabel('新增项目').click()
  const field = page.locator('.dialog input').first()
  await field.fill('Project A')
  await expect(page.locator('.folder-button')).toContainText('/projects/Project A')
  await field.fill('Project B')
  await expect(page.locator('.folder-button')).toContainText('/projects/Project B')
  await page.evaluate(() => {
    ;(window as any).projectExists = true
  })
  await page.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('.dialog')).toContainText('保留其中的文件')
  await snap(page, 'project-existing')
  await page.getByRole('button', { name: '使用现有目录' }).click()
  await expect(page.locator('.project').filter({ hasText: 'Project B' })).toHaveCount(1)
})

test('project removal is opt-in across themes and resets on cancel', async ({ page }) => {
  await login(page)
  await page.setViewportSize({ width: 790, height: 610 })
  const project = page.locator('[data-project=p0]')
  for (const theme of ['星云', '晨雾', '深色', '潮汐', '浅色']) {
    await page.getByText('外观设置', { exact: true }).click()
    await page.getByText(theme, { exact: true }).click()
    await page.getByLabel('返回工作区').click()
    await project.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '移除项目' }).click()
    const box = page.getByRole('checkbox', { name: '同时移除 Codex 原生项目' })
    await expect(box).not.toBeChecked()
    await box.check()
    await expect(page.locator('.removal p')).toContainText('保留工作区文件和对话')
    await snap(page, theme + '-remove')
    if (theme !== '浅色') await page.getByText('取消', { exact: true }).click()
  }
  await page.locator('.dialog .destructive').click()
  await expect(project).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).projectDelete)).toMatchObject({
    native: true,
    id: 'p0',
  })
})

test('retry after local cleanup failure only clears the draft and never repeats server deletion', async ({
  page,
}) => {
  await login(page)
  const row = page.locator('.nested [data-chat=chat0]')
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await page.evaluate(() => {
    const del = IDBObjectStore.prototype.delete
    IDBObjectStore.prototype.delete = function (key) {
      if (this.name === 'pending' && typeof key === 'string' && key.includes('chat0')) {
        IDBObjectStore.prototype.delete = del
        throw new DOMException('Fixture only', 'QuotaExceededError')
      }
      return del.call(this, key)
    }
  })
  const dlg = page.locator('.dialog.delete')
  await dlg.locator('.destructive').click()
  await expect(row).toHaveCount(0)
  await expect(dlg.getByRole('alert')).toContainText('草稿清理失败')
  await expect(dlg).toContainText('对话已删除')
  await expect(dlg.locator('.destructive')).toHaveCount(0)
  await expect(dlg.getByRole('checkbox')).toHaveCount(0)
  await snap(page, 'cleanup-error')
  await dlg.getByRole('button', { name: '重试清理' }).click()
  await expect(dlg).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).deleteCalls)).toBe(1)
})

test('terminal history folds only consecutive successes and exposes each matching operation on search', async ({
  page,
}) => {
  await login(page)
  await page.getByText('插件管理').click()
  await page.getByLabel('安装终端控制').click()
  await page.getByLabel('终端控制详情').click()
  await page.evaluate(() => {
    const w = window as any
    const time = new Date()
    time.setHours(12, 0, 0, 0)
    for (let i = 0; i < 7; i++) {
      w.emitPane('panetide-receipt', {
        id: 'fold-' + i,
        tool: 'terminal_connect',
        title: 'fixture command ' + i,
        chatId: 'chat0',
        time: time.valueOf() + i * 1000,
        status: i === 3 ? 'failed' : 'success',
      })
    }
  })
  await page.locator('.all-operations').click()
  const groups = page.locator('.operation-batch')
  await expect(groups).toHaveCount(2)
  await expect(groups.first()).toContainText('终端命令 · 3 次')
  await expect(page.locator('.operation-line:visible')).toHaveCount(3)
  await expect(page.getByText('fixture command 3')).toBeVisible()
  await groups.first().click()
  await expect(page.locator('.operation-steps .operation-line:visible')).toHaveCount(3)
  await page.getByLabel('搜索操作记录').fill('fixture')
  await expect(groups).toHaveCount(0)
  await expect(page.locator('.operation-line')).toHaveCount(7)
})
