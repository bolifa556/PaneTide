import { test, expect, type Page, type Locator } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'
async function shot(page: Page, name: string) {
  if (!process.env.PT_REVIEW || test.info().project.name !== 'mac-webkit') return
  await page.waitForTimeout(250)
  await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
}
async function newChat(page: Page) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await page.locator('.nav-actions > button').first().click()
  await expect(page.locator('.pane.active textarea')).toBeEditable()
}
async function aim(page: Page, from: Locator, target: Locator, x: number, y: number) {
  const src = (await from.boundingBox())!,
    dest = (await target.boundingBox())!
  await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2)
  await page.mouse.down()
  await page.mouse.move(dest.x + dest.width * x, dest.y + dest.height * y, { steps: 10 })
}
test('pane drag across text inhibits selection and recovers on cancel, drop and blur', async ({
  page,
}) => {
  await newChat(page)
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({
      type: 'item',
      kind: 'agentMessage',
      id: 'answer',
      text: '选中这段文字，拖动面板时保持正文不变。',
    })
  })
  const text = page.getByText('选中这段文字，拖动面板时保持正文不变。')
  const src = page.locator('.chat [data-chat=chat0]').first()
  await expect(text).toBeVisible()
  const baseline = await text.evaluate((e) => getComputedStyle(e).userSelect)
  const selected = () => page.evaluate(() => window.getSelection()?.toString())
  const blocked = () =>
    page.evaluate(() =>
      ['selectstart', 'dragstart'].every(
        (name) => !document.dispatchEvent(new Event(name, { cancelable: true })),
      ),
    )
  // The native title spacer goes through AppKit, not panel docking. Simulate
  // its missing mouseup as well as a normal release over selectable text.
  for (const consumed of [true, false]) {
    await aim(page, page.locator('.pane-bar .spacer').first(), text, 0.65, 0.5)
    await expect(page.locator('body')).toHaveClass(/window-moving/)
    expect(await blocked()).toBe(true)
    expect(await selected()).toBe('')
    if (consumed)
      await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointermove', { buttons: 0 })))
    else await page.mouse.up()
    await expect(page.locator('body')).not.toHaveClass(/window-moving/)
    expect(await blocked()).toBe(false)
    if (consumed) await page.mouse.up()
  }
  for (const event of ['esc', 'blur']) {
    await aim(page, src, text, 0.5, 0.5)
    await expect(page.locator('.drop-shadow')).toBeVisible()
    expect(await blocked()).toBe(true)
    await expect(text).toHaveCSS('user-select', 'none')
    expect(await selected()).toBe('')
    if (event === 'esc') await page.keyboard.press('Escape')
    else await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await page.mouse.up()
    await expect(page.locator('.drop-shadow')).toBeHidden()
    expect(await blocked()).toBe(false)
    await expect(text).toHaveCSS('user-select', baseline)
  }
  await aim(page, src, page.locator('.pane.active'), 0.9, 0.4)
  await expect(page.locator('.drop-shadow')).toHaveText('右侧分屏')
  await shot(page, 'drag-right')
  await page.mouse.up()
  await expect(page.locator('.sash.x')).toBeVisible()
  await page.waitForTimeout(300)
  const sash = page.locator('.sash.x')
  await sash.hover()
  await expect(sash).toHaveCSS('box-shadow', 'none')
  await shot(page, 'separator-hover')
  await aim(page, sash, text, 0.35, 0.5)
  await expect(text).toHaveCSS('user-select', 'none')
  await page.mouse.up()
  await expect(text).toHaveCSS('user-select', baseline)
  expect(await blocked()).toBe(false)
  await page.waitForTimeout(180)
  const box = (await text.boundingBox())!
  await page.mouse.move(box.x + 1, box.y + 9)
  await page.mouse.down()
  await page.mouse.move(box.x + 80, box.y + 9, { steps: 8 })
  await page.mouse.up()
  expect(await selected()).toContain('中这段')
})

test('only a multi-pane workspace has a fixed remove target, independent of side chats', async ({
  page,
}) => {
  await newChat(page)
  const pane = page.locator('.pane.active'),
    close = pane.getByLabel('移出面板', { exact: true })
  const right = async () => {
    const a = (await pane.boundingBox())!,
      b = (await close.boundingBox())!
    return [a.x + a.width - b.x - b.width, b.y - a.y]
  }
  await expect(close).toHaveCount(0)
  await startChat(page)
  await expect(pane.locator('.pane-bar .thread-open-side')).toBeVisible()
  await expect(close).toHaveCount(0)
  let splitPosition: number[] | undefined
  const stable = async () => {
    await expect(pane.locator('.pane-bar')).toHaveCSS('border-bottom-width', '0px')
    if (splitPosition) {
      expect(await right()).toEqual(splitPosition)
      await expect(close).toBeVisible()
      expect(
        await close.evaluate((el) => {
          const b = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2))
        }),
      ).toBeTruthy()
    } else await expect(close).toHaveCount(0)
    const buttons = await pane
      .locator('.pane-actions button')
      .evaluateAll((els) => els.map((b) => b.getBoundingClientRect()))
    expect(buttons.every((b, i) => i === 0 || b.left >= buttons[i - 1].right)).toBe(true)
  }
  await pane.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  await expect(pane.locator('.pt-tabs')).toBeVisible()
  await stable()
  await pane.getByLabel('放大侧聊').click()
  await stable()
  await pane.getByLabel('还原侧聊').click()
  await page.setViewportSize({ width: 720, height: 600 })
  await stable()
  await shot(page, 'header-narrow')
  await pane.getByLabel('收起侧聊').click()
  await stable()
  await page.setViewportSize({ width: 1410, height: 850 })
  await page.keyboard.press('Meta+Alt+ArrowDown')
  await expect(page.locator('.pane:visible')).toHaveCount(2)
  await expect(page.locator('.pane:visible .close-pane')).toHaveCount(2)
  await startChat(page)
  splitPosition = await right()
  expect(splitPosition[0]).toBeLessThanOrEqual(12)
  await stable()
  await pane.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  await expect(pane.locator('.pt-tabs')).toBeVisible()
  await stable()
  const minimize = pane.getByLabel('收起侧聊', { exact: true })
  const expand = pane.getByLabel('放大面板', { exact: true })
  const inner = (await minimize.boundingBox())!,
    outer = (await expand.boundingBox())!
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x)
  for (const button of [minimize, expand]) {
    expect(
      await button.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return el.contains(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        )
      }),
    ).toBeTruthy()
  }
  await page.mouse.move(450, 500)
  await shot(page, 'header-split')
  await close.click()
  await expect(page.locator('.pane:visible')).toHaveCount(1)
  await expect(page.locator('.pane:visible .close-pane')).toHaveCount(0)
})

const visible = (page: Page) => page.locator('.pane:visible')
const cells = (page: Page) =>
  visible(page).evaluateAll((panes) => panes.map((e) => e.getAttribute('data-id')))
async function three(page: Page) {
  await newChat(page)
  await page.locator('.pane.active textarea').fill('A 的草稿')
  await page.keyboard.press('Meta+Alt+ArrowRight')
  await page.locator('.pane.active textarea').fill('B 的草稿')
  await page.keyboard.press('Meta+Alt+ArrowDown')
  await page.locator('.pane.active textarea').fill('C 的草稿')
  await expect(visible(page)).toHaveCount(3)
  await page.waitForTimeout(320)
}
test('zoom and dock use the visible area and keep only one original layout', async ({ page }) => {
  await three(page)
  const original = await cells(page)
  const first = visible(page).first()
  const drafts = await visible(page).locator('textarea').elementHandles()
  await first.locator('.handle').dblclick()
  await expect(visible(page)).toHaveCount(1)
  await page.waitForTimeout(320)
  await aim(page, page.locator('.chat [data-chat=chat0]').first(), first, 0.96, 0.55)
  await expect(page.locator('.drop-shadow')).toHaveText('右侧分屏')
  const preview = (await page.locator('.drop-shadow').boundingBox())!
  await page.mouse.up()
  await expect(visible(page)).toHaveCount(2)
  await page.waitForTimeout(340)
  const actual = (await page.locator('#pane-chat0').boundingBox())!
  expect(Math.abs(actual.width - preview.width - 8)).toBeLessThan(2)
  expect(Math.abs(actual.x - preview.x + 4)).toBeLessThan(2)
  await expect(first.locator('textarea')).toHaveValue('A 的草稿')
  await shot(page, 'temporary')
  await page.keyboard.press('Meta+Alt+ArrowDown')
  await expect(visible(page)).toHaveCount(3)
  await page.locator('.pane.active textarea').fill('要留下的临时草稿')
  await page.locator('.pane.active').getByLabel('还原分屏').click()
  await expect.poll(() => cells(page)).toEqual(original)
  await page.waitForTimeout(290)
  for (const node of drafts) expect(await node.evaluate((el) => el.isConnected)).toBeTruthy()
  for (const [i, name] of ['A', 'B', 'C'].entries())
    await expect(visible(page).nth(i).locator('textarea')).toHaveValue(name + ' 的草稿')
  await shot(page, 'restored')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await first.locator('.handle').dblclick()
  await expect(visible(page)).toHaveCount(1)
  await page.keyboard.press('Meta+Alt+ArrowRight')
  await expect(visible(page)).toHaveCount(2)
  await page.locator('.pane.active textarea').fill('不会丢失的草稿')
  await page.keyboard.press('Escape')
  await expect.poll(() => cells(page)).toEqual(original)
})

const menu = (page: Page) => page.locator('.layout-popover')
async function layout(page: Page, action: string) {
  await page.getByRole('button', { name: '工作区布局', exact: true }).click()
  await menu(page).getByRole('button', { name: action, exact: true }).click()
  await expect(menu(page)).toHaveCount(0)
  await page.waitForTimeout(280)
}
test('presets, locks, undo, redo and a collapsed rail never open a draft agent', async ({ page }) => {
  await newChat(page)
  await page.locator('.pane.active textarea').fill('初始草稿')
  await layout(page, '四宫格')
  await expect(visible(page)).toHaveCount(4)
  const id = await cells(page)
  await layout(page, '撤销布局')
  await expect(visible(page)).toHaveCount(1)
  await layout(page, '重做布局')
  expect(await cells(page)).toEqual(id)
  await visible(page).last().locator('textarea').fill('右下角的草稿')
  await page.keyboard.press('Meta+Shift+l')
  await expect(visible(page).last().locator('.pane-lock')).toBeVisible()
  await visible(page).first().locator('textarea').focus()
  await page.getByRole('button', { name: '工作区布局', exact: true }).click()
  await expect(menu(page).getByRole('button', { name: '仅保留当前面板' })).toBeDisabled()
  await expect(menu(page).getByRole('button', { name: '单个面板' })).toBeDisabled()
  await menu(page).getByRole('button', { name: '左右分屏' }).click()
  await expect(visible(page)).toHaveCount(2)
  await expect(visible(page).last().locator('textarea')).toHaveValue('右下角的草稿')
  await visible(page).last().locator('textarea').focus()
  await page.keyboard.press('Meta+Shift+l')
  await page.keyboard.press('Meta+b')
  await expect(page.locator('.rail-slot')).toHaveCSS('width', '0px')
  await expect(page.locator('.pane-bar .layout-trigger')).toBeVisible()
  await page.locator('.pane-bar .layout-trigger').click()
  await shot(page, 'layout-collapsed')
  await expect(menu(page)).toHaveCSS('outline-style', 'none')
  await page.keyboard.press('Tab')
  await expect(menu(page).getByLabel('单个面板')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu(page).getByLabel('左二右一')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(menu(page).getByLabel('上下分屏')).toBeFocused()
  await menu(page).getByRole('button', { name: '均匀分布' }).click()
  await layout(page, '仅保留当前面板')
  await expect(visible(page)).toHaveCount(1)
  await expect(visible(page).locator('textarea')).toHaveValue('右下角的草稿')
  for (const [name, count] of [
    ['左二右一', 3],
    ['左一右二', 3],
    ['上下分屏', 2],
    ['单个面板', 1],
  ] as const) {
    await layout(page, name)
    await expect(visible(page)).toHaveCount(count)
    const boxes = await visible(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect()))
    for (const box of boxes) expect(box.width).toBeGreaterThan(210)
  }
  expect(await page.evaluate(() => (window as any).launchCalls || [])).toEqual([])
})
test('restoring after promotion and restart keeps the original geometry and each independent draft', async ({
  page,
}) => {
  await three(page)
  const before = await cells(page)
  await visible(page).first().getByLabel('放大面板').click()
  await expect(visible(page)).toHaveCount(1)
  await layout(page, '左右分屏')
  await visible(page).nth(1).locator('textarea').fill('临时草稿')
  await visible(page).first().locator('textarea').press('Enter')
  await expect(page.locator('.thread-approval')).toHaveCount(1)
  const after = await cells(page)
  expect(after[0]).not.toBe(before[0])
  await page.evaluate(async () => {
    const w = window as any
    await w.panetideFlush()
    // The mock remote profile otherwise starts from its original discovery snapshot.
    const conn = JSON.parse(sessionStorage.mockConnection)
    conn.profile.chats.push(...w.created)
    sessionStorage.mockConnection = JSON.stringify(conn)
  })
  await page.reload()
  await expect(visible(page)).toHaveCount(2)
  await expect(visible(page).nth(1).locator('textarea')).toHaveValue('临时草稿')
  await page.getByRole('button', { name: '工作区布局' }).click()
  await shot(page, 'layout-return')
  await menu(page).getByRole('button', { name: '返回原布局' }).click()
  await expect.poll(() => cells(page)).toEqual([after[0], before[1], before[2]])
  await expect(visible(page).nth(1).locator('textarea')).toHaveValue('B 的草稿')
  await expect(visible(page).nth(2).locator('textarea')).toHaveValue('C 的草稿')
})
test('review layout controls, separators, composer and effort picker across all five themes', async ({
  page,
}) => {
  test.setTimeout(65000)
  await page.setViewportSize({ width: 1340, height: 865 })
  await newChat(page)
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'item', id: 'q1', kind: 'userMessage', text: '检查一下项目的入口。' })
    w.emitChat({
      type: 'item',
      id: 'a1',
      kind: 'agentMessage',
      text: '入口位于 `src/main.tsx`，已确认可以正常启动。',
    })
  })
  await layout(page, '左二右一')
  await visible(page).last().locator('textarea').fill('检查在不同尺寸下的显示效果')
  for (const name of ['浅色', '深色', '晨雾', '星云', '潮汐']) {
    await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
    await page.getByText(name, { exact: true }).first().click()
    await page.keyboard.press('Escape')
    const theme = await page.locator('html').getAttribute('data-theme')
    await page.getByRole('button', { name: '工作区布局', exact: true }).click()
    await expect(menu(page).getByLabel('左二右一')).toHaveAttribute('aria-pressed', 'true')
    await page.mouse.move(320, 550)
    await shot(page, 'layout-' + theme)
    await page.keyboard.press('Escape')
    await visible(page).last().locator('.model-trigger').click()
    await page.locator('.model-strength').hover()
    await shot(page, 'model-' + theme)
    await page.keyboard.press('Escape')
    await expect(page.locator('.model-anchor')).toHaveCount(0)
    const overflow = await visible(page).evaluateAll((els) =>
      els.some((el) => {
        const bar = el.querySelector('.pane-bar')!
        return bar.scrollWidth > bar.clientWidth + 1 || getComputedStyle(bar).borderBottomWidth !== '0px'
      }),
    )
    expect(overflow).toBe(false)
  }
})

test('very narrow left pane has space for window and pane controls even after collapsing the rail', async ({
  page,
}) => {
  await page.setViewportSize({ width: 790, height: 610 })
  await newChat(page)
  await startChat(page)
  await page.keyboard.press('Meta+b')
  await page.waitForTimeout(340)
  await layout(page, '左右分屏')
  await page.keyboard.press('Meta+Alt+ArrowRight')
  await expect(visible(page)).toHaveCount(3)
  await page.waitForTimeout(340)
  const bar = visible(page).first().locator('.pane-bar')
  const controls = await bar.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const buttons = Array.from(el.querySelectorAll('button')).map((el) => el.getBoundingClientRect())
    const title = el.querySelector('.handle')!.getBoundingClientRect()
    return {
      width: box.width,
      title: title.width,
      right: box.right - buttons.at(-1)!.right,
      clear: buttons.every((b, i) => !i || b.left >= buttons[i - 1].right),
    }
  })
  await shot(page, 'compact-layout')
  console.log('Narrow pane', controls)
  expect(controls.clear).toBeTruthy()
  expect(controls.right).toBeGreaterThan(2)
  expect(controls.title).toBeGreaterThan(26)
  const narrow = visible(page).nth(1)
  await expect(narrow.locator('.pt-model-icon')).toBeVisible()
  await expect(narrow.locator('.model-trigger span')).toBeHidden()
  await expect(narrow.locator('.agent-stamp img').first()).toBeVisible()
  await narrow.getByLabel('模型与思考强度').click()
  await expect(page.locator('.model-anchor .model-strength')).toBeVisible()
  await page.keyboard.press('Escape')
})
test('removing a single running pane from the menu keeps its work and undo restores the same editor', async ({
  page,
}) => {
  await newChat(page)
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'working', turnId: 'live' })
  })
  const editor = page.locator('.pane.active textarea')
  await editor.fill('继续写下去')
  const node = await editor.elementHandle()
  await expect(page.getByRole('button', { name: '移出面板', exact: true })).toHaveCount(0)
  await page.locator('.pane.active .handle').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '移出工作区' }).click()
  await expect(page.locator('.pane.active .new-chat')).toBeVisible()
  await expect(page.locator('.pane.active textarea')).toHaveValue('')
  await layout(page, '撤销布局')
  await expect(editor).toHaveValue('继续写下去')
  expect(await node?.evaluate((node) => node.isConnected)).toBeTruthy()
  expect(await page.evaluate(() => (window as any).stats)).toMatchObject({ attach: 1, detach: 0 })
})

test('dragging new chat and project buttons creates independent drafts only on release', async ({
  page,
}) => {
  await three(page)
  const before = await cells(page)
  const first = visible(page).first()
  await first.locator('.handle').dblclick()
  await expect(visible(page)).toHaveCount(1)
  await page.waitForTimeout(300)
  const trigger = page.locator('.nav-actions > button').first()
  await aim(page, trigger, first, 0.91, 0.6)
  await expect(page.locator('.drop-shadow')).toHaveText('右侧分屏')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(page.locator('.new-chat')).toHaveCount(3)
  await aim(page, trigger, first, 0.91, 0.6)
  await expect(page.locator('.drop-shadow')).toHaveText('右侧分屏')
  await page.mouse.up()
  await expect(visible(page)).toHaveCount(2)
  await expect(visible(page).last().locator('textarea')).toHaveValue('')
  await visible(page).last().locator('textarea').fill('拖出的临时对话')
  await page.waitForTimeout(280)
  await page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
  const project = page.getByLabel('新建对话 PaneTide设计', { exact: true })
  await aim(page, project, first, 0.5, 0.88)
  await expect(page.locator('.drop-shadow')).toHaveText('下方分屏')
  await page.mouse.up()
  await expect(visible(page)).toHaveCount(3)
  await expect(page.locator('.pane.active .draft-greeting')).toContainText('PaneTide设计')
  await shot(page, 'new-drop')
  await page.keyboard.press('Escape')
  await expect.poll(() => cells(page)).toEqual(before)
  await expect(first.locator('textarea')).toHaveValue('A 的草稿')
  expect(await page.evaluate(() => (window as any).launchCalls || [])).toEqual([])
})

test('left stack with two agents keeps horizontal hover thin and workspace actions aligned', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1822, height: 1119 })
  await newChat(page)
  await page.evaluate(() => {
    const c = JSON.parse(sessionStorage.mockConnection)
    c.profile.instances = { 'qoder:/tools/qoder': 'q' }
    sessionStorage.mockConnection = JSON.stringify(c)
  })
  await page.addInitScript(() => {
    const w = window as any
    const field = (field: string, ...values: string[]) => ({
      field,
      key: 'option:' + field,
      value: values[0],
      choices: values.map((value) => ({ value, label: value })),
    })
    w.mockInstances = { 'qoder:/tools/qoder': 'q' }
    w.menus = {
      q: {
        caps: { images: true },
        controls: {
          fields: [field('permission', 'Default', 'Auto'), field('model', 'Auto (default)', 'Qwen')],
          saving: false,
        },
      },
    }
  })
  await page.reload()
  await expect(visible(page)).toHaveCount(1)
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'item', kind: 'userMessage', id: 'ask', text: '介绍一下你自己' })
    w.emitChat({
      type: 'item',
      kind: 'agentMessage',
      id: 'answer',
      text: '我是 Codex。可以帮你理解项目、编写代码和检查改动。\n\n你可以直接告诉我目标，也可以发来报错信息或一段代码。',
    })
  })
  await layout(page, '左二右一')
  const lower = visible(page).nth(1)
  const upper = visible(page).first()
  await lower.locator('.agent-stamp').click()
  await page.locator('.agent-options [role=group]').getByText('Qoder CN').first().click()
  await expect(lower.locator('.model-trigger')).toContainText('Auto')
  // Closing the agent dropdown must not focus its old trigger over a new
  // popover, even if it is opened during the previous exit animation.
  await lower.locator('button.model-trigger').evaluate((b: HTMLButtonElement) => b.click())
  await expect(page.locator('.agent-options')).toHaveCount(0)
  await expect(page.locator('.model-anchor')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(lower.locator('textarea')).toBeFocused()
  await page.evaluate(() => {
    const w = window as any
    w.liveFields = w.menus.q.controls.fields
  })
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({
      type: 'item',
      kind: 'agentMessage',
      id: 'qoder',
      text: '我能帮你做这些事。\n\n- **编写与修改代码**，实现功能、修复问题。\n- **理解项目**，梳理模块关系和调用链。\n- **运行测试**，核对结果。\n\n想从哪里开始？',
    })
  })
  await expect(lower.locator('.agent-stamp')).toHaveAttribute('aria-label', /Qoder/)
  await expect(upper.locator('.pane-actions .thread-open-side')).toBeVisible()
  await expect(lower.locator('.pane-actions .thread-open-side')).toHaveCount(0)
  await expect(visible(page).last().locator('.draft-greeting')).toBeVisible()
  const edge = page.locator('.sash.y')
  await edge.hover()
  await expect(edge).toHaveCSS('height', '1px')
  await expect(edge).toHaveCSS('box-shadow', 'none')
  const elements = await visible(page).evaluateAll((els) =>
    els.map((p) => {
      const bar = p.querySelector('.pane-bar')!
      const name = p.querySelector('.agent-stamp')!.getBoundingClientRect()
      const close = p.querySelector('.close-pane')!.getBoundingClientRect()
      return [
        getComputedStyle(bar).borderBottomWidth,
        name.top >= bar.getBoundingClientRect().top && name.bottom <= bar.getBoundingClientRect().bottom,
        p.getBoundingClientRect().right - close.right,
      ]
    }),
  )
  for (const values of elements) expect(values).toEqual(['0px', true, elements[0][2]])
  await shot(page, 'mixed-hover')
  await page.mouse.down()
  await page.mouse.move(770, 571, { steps: 3 })
  await expect(edge).not.toHaveCSS('box-shadow', 'none')
  await shot(page, 'mixed-resize')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(edge).toHaveCSS('box-shadow', 'none')
  await expect(page.locator('.pane:visible')).toHaveCount(3)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(2)
})

for (const placement of ['left', 'top', 'right', 'bottom', 'companion']) {
  test('composer menus and approvals stay inside split ' + placement, async ({ page }) => {
    await page.addInitScript(() => {
      ;(window as any).extraModels = 26
    })
    await newChat(page)
    await startChat(page)
    const companion = placement === 'companion'
    if (companion) {
      await page.getByLabel('对话面板', { exact: true }).click()
      await page.getByRole('button', { name: '新建侧边聊天' }).click()
      await page.getByLabel('侧聊消息', { exact: true }).fill('只在侧聊里继续')
      await page.getByLabel('发送侧聊', { exact: true }).click()
      await expect(page.locator('.thread-companion article')).toBeVisible()
    } else if (placement === 'left' || placement === 'top') {
      await aim(
        page,
        page.locator('.chat [data-chat=chat0]').first(),
        page.locator('.pane.active'),
        placement === 'left' ? 0.9 : 0.5,
        placement === 'left' ? 0.5 : 0.9,
      )
      await page.mouse.up()
    } else {
      await page.locator('.pane.active .handle').click({ button: 'right' })
      await page.getByRole('menuitem', { name: '新建分屏' }).hover()
      await page
        .getByRole('menuitem', { name: placement === 'bottom' ? '在下方新建' : '在右侧新建' })
        .click()
      await startChat(page)
    }
    if (!companion) await expect(page.locator('.pane')).toHaveCount(2)
    await page.setViewportSize({ width: companion ? 1140 : 790, height: 610 })
    const room = companion
      ? page.locator('.thread-companion')
      : page.locator('.thread-main')[placement === 'left' || placement === 'top' ? 'first' : 'last']()
    const owner = companion ? { side: true, target: 's1' } : {}
    const box = (await room.boundingBox())!
    if (placement === 'bottom') expect(box.y).toBeGreaterThan(300)
    if (placement === 'right' || companion) expect(box.x).toBeGreaterThan(380)
    const editor = room.locator('textarea').last()
    const draft = '检查下项目状态\n'.repeat(6)
    await editor.fill(draft)
    const check = async (sel: string) => {
      const el = page.locator(sel).first()
      await expect(el).toBeVisible()
      await expect
        .poll(async () => {
          const p = await room.boundingBox(),
            b = await el.boundingBox()
          return !p || !b
            ? Infinity
            : Math.max(
                p.x - b.x,
                p.y - b.y,
                b.x + b.width - p.x - p.width,
                b.y + b.height - p.y - p.height,
              )
        })
        .toBeLessThanOrEqual(1)
      await shot(page, placement + '-' + sel.slice(1).split(':')[0])
    }
    for (const [selector, target] of [
      ['.permission-button', '.pt-agent-options'],
      ['.mode-button', '.pt-agent-options'],
      ['.pt-add-trigger', '.pt-add-menu'],
      ['.model-trigger', '.model-flyout'],
    ]) {
      await room.locator(selector).first().click()
      await check(target)
      if (selector === '.model-trigger') {
        if (companion) {
          // The side session names a model outside the current catalogue.
          await check('.model-flyout.list')
          await page.locator('.model-options button').first().click()
          await check('.model-flyout.model')
        }
        await page.locator('.model-name').click()
        await check('.model-flyout.list')
      }
      await page.keyboard.press('Escape')
      await expect(page.locator(target)).toHaveCount(0)
    }
    await page.evaluate(
      (owner) => (window as any).emitChat({ ...owner, type: 'usage', used: 3800, size: 48000 }),
      owner,
    )
    const meter = room.locator('.pt-meter')
    await meter.hover()
    await check('.pt-meter-tip')
    await page.mouse.move(0, 0)
    for (const symbol of ['@', '/']) {
      await editor.fill('')
      await editor.pressSequentially(symbol)
      await check(symbol === '@' ? '.pt-mentions' : '.pt-commands:not(.pt-mentions)')
      await page.keyboard.press('Escape')
    }
    await editor.fill(draft)
    await page.evaluate((owner) => {
      const send = (window as any).emitChat
      send({ ...owner, type: 'working', turnId: 'live' })
      send({
        ...owner,
        type: 'approval',
        toolId: 'test',
        id: 0,
        title: '执行命令',
        cwd: null,
        text: 'ls /tmp/' + 'long-path'.repeat(45) + '\n' + 'echo test\n'.repeat(15),
      })
    }, owner)
    const approval = room.locator('.thread-approval:visible')
    await expect(approval).toBeVisible()
    const toggle = approval.getByRole('button', { name: '展开', exact: true })
    await expect(toggle).toBeInViewport({ ratio: 0.95 })
    await expect
      .poll(() =>
        approval.locator('pre').evaluate((pre) => {
          const top = pre.getBoundingClientRect().top
          return pre.closest('.approval-body')!.getBoundingClientRect().bottom - top
        }),
      )
      .toBeGreaterThan(35)
    await toggle.click()
    await expect(approval.locator('pre')).toHaveCSS('overflow-y', 'visible')
    expect(
      await approval.locator('.approval-body').evaluate((e) => e.scrollHeight > e.clientHeight),
    ).toBe(true)
    const ensureVisible = async () => {
      await expect(approval.getByRole('button', { name: '允许一次', exact: true })).toBeInViewport({
        ratio: 0.98,
      })
      if ((await room.boundingBox())!.height >= 360) {
        await expect(room.locator('.thread-send')).toBeInViewport({ ratio: 0.98 })
        await expect(room.locator('.thread-editor')).toBeInViewport({ ratio: 0.98 })
        expect(
          await room.locator('.thread-foot').evaluate((el) => el.scrollHeight - el.clientHeight),
        ).toBeLessThanOrEqual(1)
      } else await expect(room.locator('.thread-foot')).toBeHidden()
      await expect
        .poll(() =>
          approval.locator('pre').evaluate((pre) => {
            const body = pre.closest('.approval-body')!.getBoundingClientRect()
            return body.bottom - Math.max(body.top, pre.getBoundingClientRect().top)
          }),
        )
        .toBeGreaterThan(35)
    }
    await ensureVisible()
    await shot(page, 'approval-expanded-' + placement)
    await page.evaluate(
      (owner) => (window as any).emitChat({ ...owner, type: 'resolved', id: 0 }),
      owner,
    )
    await expect(editor).toBeVisible()
    await expect(editor).toHaveValue(draft)
    await expect(room.locator('.thread-send')).toBeInViewport({ ratio: 0.98 })
  })
}
