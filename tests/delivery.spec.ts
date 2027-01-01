import { test, expect, type Page } from '@playwright/test'
import { mockIpc, startChat } from './ipc'
// Exercise a queue-only provider. Steer-capable agents no longer have a second submit button.
async function queue(page: Page) {
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({ type: 'loaded', busy: true, turnId: 'live-1', capabilities: { files: true, images: true } })
  })
  await page.locator('.thread-main [title="任务结束后发送"]').click()
}
async function open(page: Page) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  const field = page.getByRole('textbox', { name: '消息', exact: true })
  await expect(field).toBeEnabled()
  await page.evaluate(() => {
    const w = window as any
    w.onInput = (m: any) => m.op === 'send'
    w.emitChat({ type: 'working', turnId: 'live-1' })
  })
  return field
}
test('immediate steer with attachment, late receipts, separate drafts and queued order', async ({
  page,
}, info) => {
  const field = await open(page)
  const main = page.locator('.thread-main')
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const attach = (name: string) =>
    main.locator('input[type=file]').setInputFiles({ name, mimeType: 'image/png', buffer: image })
  await attach('first.png')
  await field.fill('请再看一张图')
  await field.press('Enter')
  await expect(field).toHaveValue('')
  await field.fill('新的问题')
  await attach('new.png')
  const submissions = () =>
    page.evaluate(() => ((window as any).inputs || []).filter((x: any) => x.op === 'send'))
  await expect.poll(submissions).toHaveLength(1)
  const [message] = await submissions()
  expect(message).toMatchObject({
    text: '请再看一张图',
    steer: true,
    expectedTurnId: 'live-1',
    files: [{ image: true, path: expect.stringContaining('first.png') }],
  })
  await page.evaluate(
    (id) => (window as any).emitChat({ type: 'accepted', requestId: id }),
    message.requestId,
  )
  await expect(field).toHaveValue('新的问题')
  await expect(main.getByLabel('移除 new.png')).toBeVisible()
  await queue(page)
  await field.fill('检查 Linux 工作区')
  await queue(page)
  await field.fill('再帮我核对下项目目录')
  await page.getByLabel('调整顺序').last().press('ArrowUp')
  await page.getByLabel('编辑消息', { exact: true }).first().click()
  const edit = page.getByLabel('编辑排队消息')
  await expect(edit).toHaveValue('检查 Linux 工作区')
  await edit.fill('检查 macOS 工作区')
  await edit.press('Enter')
  await expect(field).toHaveValue('再帮我核对下项目目录')
  await expect(page.locator('.pt-letter')).toHaveCount(2)
  await page.locator('.pt-letter-files').click()
  await expect(page.getByLabel('关闭预览')).toBeVisible()
  await page.getByLabel('关闭预览').click()
  if (process.env.PT_REVIEW) {
    await page.mouse.move(920, 280)
    await page.waitForTimeout(350)
    await main
      .locator('.thread-foot')
      .screenshot({ path: process.env.PT_REVIEW + '/queue-' + info.project.name + '.png' })
  }
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'done', turnId: 'live-1', status: 'completed' }),
  )
  await expect.poll(submissions).toHaveLength(2)
  const second = (await submissions())[1]
  expect(second.text).toBe('检查 macOS 工作区')
  await page.evaluate(
    (id) => (window as any).emitChat({ type: 'accepted', requestId: id }),
    message.requestId,
  )
  await expect.poll(submissions).toHaveLength(2)
  await page.evaluate((id) => {
    const emit = (window as any).emitChat
    emit({ type: 'working', turnId: 'live-2' })
    emit({ type: 'accepted', requestId: id, turnId: 'live-2' })
    emit({ type: 'done', status: 'completed', turnId: 'live-2' })
  }, second.requestId)
  await expect.poll(submissions).toHaveLength(3)
  expect((await submissions())[2].files[0].path).toContain('new.png')
  await expect(field).toHaveValue('再帮我核对下项目目录')
})
test('declined input remains visible, interrupted queues never auto replay', async ({ page }) => {
  const field = await open(page)
  await page.evaluate(() => {
    ;(window as any).onInput = (msg: any) => {
      if (msg.op === 'send') throw Error('Codex Desktop 正在使用此对话，输入未发送')
    }
  })
  await field.fill('补充一条')
  await field.press('Enter')
  await expect(page.locator('.pt-letter')).toContainText('输入未发送')
  await field.fill('先保留这条')
  await queue(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({ type: 'done', turnId: 'live-1', status: 'interrupted' })
  })
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible()
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'send').length),
  ).toBe(1)
})
test('outbox and fresh draft survive a reload without resending', async ({ page }) => {
  const field = await open(page)
  await page
    .locator('.thread-main input[type=file]')
    .setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('kept') })
  await field.fill('排队并保留附件')
  await queue(page)
  await field.fill('保留当前输入')
  await page.evaluate(() => {
    const w = window as any
    const conn = JSON.parse(sessionStorage.mockConnection)
    conn.profile.chats.push(w.created.at(-1))
    sessionStorage.mockConnection = JSON.stringify(conn)
  })
  await page.waitForTimeout(600)
  await page.reload()
  await expect(field).toHaveValue('保留当前输入')
  await expect(page.locator('.pt-letter')).toContainText('排队并保留附件')
  await expect(page.locator('.pt-letter-files')).toHaveAttribute('title', 'draft.txt')
  await expect(page.locator('.pt-letter')).toContainText('已暂停')
  expect(
    await page.evaluate(() => ((window as any).inputs || []).filter((m: any) => m.op === 'send')),
  ).toEqual([])
})
test('queue stores attachment bytes once across handoff, reorder and typing; deletes the last copy', async ({
  page,
}) => {
  const field = await open(page)
  await page.evaluate(() => {
    const original = File.prototype.arrayBuffer
    const w = window as any
    w.reads = 0
    File.prototype.arrayBuffer = function () {
      if (this.name === 'keep.dat') w.reads++
      return original.call(this)
    }
  })
  const state = () =>
    page.evaluate(
      () =>
        new Promise<{ files: number; reads: number; pending: number }>((resolve, reject) => {
          const req = indexedDB.open('panetide-drafts')
          req.onsuccess = () => {
            const db = req.result
            const entries = db.transaction('pending').objectStore('pending').getAllKeys()
            entries.onsuccess = () => {
              const keys = entries.result.map(String)
              resolve({
                reads: (window as any).reads,
                files: keys.filter((k) => k.includes('.outbox.')).length,
                pending: keys.filter((k) => k.endsWith('.outbox')).length,
              })
              db.close()
            }
            entries.onerror = () => reject(entries.error)
          }
        }),
    )
  await page.locator('.thread-main input[type=file]').setInputFiles({
    name: 'keep.dat',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(2 * 1024 * 1024, 57),
  })
  const saved = { reads: 1, files: 1, pending: 1 }
  await expect.poll(state).toEqual(saved)
  await field.fill('first')
  await queue(page)
  await field.fill('second')
  await queue(page)
  await page.getByLabel('调整顺序').last().press('ArrowUp')
  await field.pressSequentially('keep typing')
  await expect.poll(state).toEqual(saved)
  await page.getByLabel('取消排队').last().click()
  await expect.poll(state).toEqual({ ...saved, files: 0 })
  await page.getByLabel('取消排队').click()
  await field.fill('')
  await expect.poll(state).toEqual({ reads: 1, files: 0, pending: 0 })
})

test('composer controls preserve edge hit targets and active feedback across all appearances', async ({
  page,
}, info) => {
  test.setTimeout(68000)
  const input = await open(page)
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'done', status: 'completed', turnId: 'live-1' }),
  )
  const toolbar = page.locator('.thread-main .pt-toolbar')
  const send = toolbar.locator('.thread-send')
  for (const theme of ['星云', '晨雾', '潮汐', '浅色', '深色']) {
    await page.getByText('外观设置', { exact: true }).first().click()
    await page.getByText(theme, { exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(send).toBeDisabled()
    await send.evaluate((el) => {
      el.dataset.transitions = ''
      el.ontransitionrun = (e) => {
        if (e.target === el) el.dataset.transitions += e.propertyName
      }
    })
    await input.fill('你好')
    await expect(send).toBeEnabled()
    await input.clear()
    await expect(send).toBeDisabled()
    await send.evaluate(
      () =>
        new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    )
    await expect(send).toHaveAttribute('data-transitions', '')
    for (const kind of ['permission-button', 'model-trigger']) {
      const control = toolbar.locator('.' + kind)
      await expect(control).toBeEnabled()
      const color = () => control.evaluate((el) => getComputedStyle(el).backgroundColor)
      await page.mouse.move(760, 310)
      await page.waitForTimeout(300)
      const idle = await color()
      const pos = (await control.boundingBox())!
      await page.mouse.move(Math.floor(pos.x) + 1, pos.y + pos.height / 2)
      await expect.poll(color).not.toBe(idle)
      await page.mouse.down()
      await page.waitForTimeout(120)
      expect(await control.boundingBox()).toEqual(pos)
      await page.mouse.up()
      await expect(control).toHaveAttribute('aria-expanded', 'true')
      await page.mouse.move(770, 100)
      await page.waitForTimeout(230)
      expect(await color()).not.toBe(idle)
      if (process.env.PT_REVIEW && info.project.name === 'mac-webkit') {
        await page.screenshot({
          path: process.env.PT_REVIEW + '/' + kind + '-' + theme + '.png',
          clip: { x: 360, y: 190, width: 825, height: 634 },
        })
      }
      await page.keyboard.press('Escape')
      await expect(control).toHaveAttribute('aria-expanded', 'false')
    }
  }
})
test('copy raw Markdown, quote selection, preserve the editor and retry a missing image', async ({
  page,
}, info) => {
  const field = await open(page)
  await page.evaluate(() => {
    const w = window as any
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => (w.copied = text),
        write: async (items: ClipboardItem[]) => {
          w.picture = (await items[0].getType('image/png')).size
        },
      },
    })
    w.pictures = {}
    const emit = w.emitChat
    for (const item of [
      { kind: 'userMessage', id: 'q1', text: '核对一下项目路径' },
      { kind: 'agentMessage', id: 'a1', text: '已检查 **工作区**，路径与项目一致。' },
      { kind: 'turnEnd', id: 'end1', status: 'completed', text: '', completedAt: 1798424040 },
    ])
      emit({ ...item, type: 'item', turnId: 'live-1' })
    emit({ type: 'done', turnId: 'live-1', status: 'completed' })
  })
  await field.fill('输入中的内容')
  const user = page.locator('.pt-user').first()
  await user.hover()
  await user.getByLabel('复制消息', { exact: true }).click()
  await expect(user.getByLabel('已复制')).toBeVisible()
  expect(await page.evaluate(() => (window as any).copied)).toBe('核对一下项目路径')
  await page.locator('.pt-response').getByLabel('复制', { exact: true }).click()
  expect(await page.evaluate(() => (window as any).copied)).toContain('**工作区**')
  await page.locator('article strong').evaluate((el) => {
    const range = document.createRange()
    range.setStart(el.firstChild!, 0)
    range.setEnd(el.firstChild!, el.textContent!.length)
    const s = window.getSelection()!
    s.removeAllRanges()
    s.addRange(range)
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  await expect(page.getByLabel('引用选中内容')).toBeVisible()
  await page.getByLabel('引用选中内容').click()
  await expect(page.locator('.pt-quote-body')).toHaveText('工作区')
  await expect(page.locator('.pt-quote .icon')).toHaveCount(1)
  await expect(page.getByLabel('跳转到原消息')).toHaveCount(0)
  await page.locator('.pt-quote-body').click()
  await expect(page.locator('.pt-quote-body')).toHaveAttribute('aria-expanded', 'true')
  await page.locator('.pt-quote-body').click()
  await expect(field).toHaveValue('输入中的内容')
  await page.getByLabel('移除引用').click()
  await expect(page.locator('.pt-quote')).toHaveCount(0)
  await expect(page.getByLabel('更多回复操作')).toHaveCount(0)
  await expect(page.locator('.pt-response').getByLabel('从本轮创建分支')).toBeVisible()
  await page
    .locator('.pt-response article p')
    .first()
    .evaluate((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const s = window.getSelection()!
      s.removeAllRanges()
      s.addRange(range)
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
  await page.getByLabel('引用选中内容').click()
  await expect(page.locator('.pt-quote-body')).toHaveText('已检查 工作区，路径与项目一致。')
  if (process.env.PT_REVIEW) {
    await user.hover()
    await page.waitForTimeout(300)
    await page
      .locator('.thread-main')
      .screenshot({ path: process.env.PT_REVIEW + '/actions-' + info.project.name + '.png' })
  }
  await field.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs?.at(-1)?.text))
    .toBe('> 已检查 工作区，路径与项目一致。\n\n输入中的内容')
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'item',
      kind: 'userMessage',
      id: 'photo',
      turnId: 'next',
      text: '看看图片',
      images: [{ id: 'sample', name: '复核.png' }],
    }),
  )
  const retry = page.getByLabel('重试读取 复核.png')
  await expect(retry).toBeEnabled()
  await page.evaluate(() => {
    ;(window as any).pictures.sample =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  })
  await retry.click()
  const picture = page.getByRole('button', { name: '预览 复核.png' })
  await expect(picture).toBeEnabled()
  await picture.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '保存原图' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).savedImage?.name)).toBe('复核.png')
  await picture.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '复制图片' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).picture)).toBeGreaterThan(0)
})
test('fork an answer or edit from the preceding complete turn, never replay a followup', async ({
  page,
}, info) => {
  await open(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    for (const [i, text] of ['梳理工作区', '检查新方案'].entries()) {
      const turnId = 'turn-' + i
      emit({ type: 'item', kind: 'userMessage', text, id: 'q' + i, turnId })
      if (i === 1) emit({ type: 'item', kind: 'userMessage', text: '再看一下', id: 'steer', turnId })
      emit({ type: 'item', kind: 'agentMessage', text: '处理结果 ' + i, id: 'a' + i, turnId })
      emit({ type: 'item', kind: 'turnEnd', text: '', status: 'completed', id: 'e' + i, turnId })
    }
    emit({ type: 'done', turnId: 'live-1', status: 'completed' })
  })
  const main = page.locator('.pane.active .thread-main')
  await expect(main.locator('.pt-user')).toHaveCount(3)
  await expect(main.locator('.pt-user [aria-label="编辑消息"]')).toHaveCount(0)
  const second = main.locator('.pt-user').nth(1)
  await second.hover()
  if (process.env.PT_REVIEW) {
    await page.waitForTimeout(300)
    await main.screenshot({ path: process.env.PT_REVIEW + '/branch-' + info.project.name + '.png' })
  }
  await second.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '从本轮创建分支' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: '在新分支中编辑' }).click()
  await page.locator('.transfer-dialog .actions .primary').click()
  await expect(main.locator('.thread-editor textarea')).toHaveValue('检查新方案')
  expect(await page.evaluate(() => (window as any).created.at(-1).branch.turn)).toBe('turn-0')
  await main.getByText('分支自', { exact: false }).click()
  await expect(main.locator('.pt-user')).toHaveCount(3)
  await expect(main.locator('.pt-user [aria-label="编辑消息"]')).toHaveCount(0)
  await main.locator('.pt-response').last().getByLabel('从本轮创建分支').click()
  await page.locator('.transfer-dialog .actions .primary').click()
  await expect(main.locator('.pt-source')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).created.at(-1).branch.turn)).toBe('turn-1')
})

test('Desktop companion tabs keep separate targets, drafts and an inactive terminal', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1680, height: 910 })
  const field = await open(page)
  await page.evaluate(() => {
    const w = window as any,
      emit = w.emitChat
    emit({ type: 'done', turnId: 'live-1', status: 'completed' })
    emit({
      type: 'item',
      turnId: 'live-1',
      id: 'main',
      kind: 'userMessage',
      text: '核对主项目的文件结构',
    })
    emit({
      type: 'item',
      turnId: 'live-1',
      id: 'answer',
      kind: 'agentMessage',
      text: '已核对工作区。可以在右侧打开独立的侧边聊天。',
    })
    emit({ type: 'item', turnId: 'live-1', id: 'end', kind: 'turnEnd', text: '', status: 'completed' })
    let count = 0
    w.onInput = (m: any) => {
      if (m.op === 'side' && m.fresh) {
        const id = 't' + ++count
        emit({ type: 'selected', tab: m.tab, id, created: true, name: m.text })
        emit({
          type: 'loaded',
          side: true,
          target: id,
          config: {
            model: 'GPT-5.5',
            effort: 'high',
            access: 'workspace',
            profiles: ['read', 'workspace', 'full'],
          },
          capabilities: { images: true, files: true, steer: true },
        })
        emit({
          type: 'item',
          kind: 'userMessage',
          side: true,
          target: id,
          id: 'same',
          text: m.text,
          turnId: id + '-run',
        })
        emit({ type: 'working', side: true, target: id, turnId: id + '-run' })
        emit({ type: 'accepted', side: true, target: id, requestId: m.requestId, turnId: id + '-run' })
        return true
      }
      if (m.op === 'send' && m.side) {
        emit({
          type: 'accepted',
          side: true,
          target: m.target,
          requestId: m.requestId,
          turnId: m.expectedTurnId,
        })
        return true
      }
    }
  })
  const shot = async (name: string) => {
    if (process.env.PT_REVIEW && info.project.name === 'mac-webkit') {
      await page.mouse.move(850, 410)
      await page.waitForTimeout(270)
      await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
    }
  }
  await field.fill('主聊草稿')
  const panel = page.getByLabel('对话面板', { exact: true })
  await panel.click()
  await expect(page.locator('.pt-directory .pt-side-item')).toHaveCount(0)
  await expect(page.getByText('新侧聊', { exact: true })).toHaveCount(0)
  await shot('menu-empty')
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const tabs = page.locator('.pt-tab'),
    side = page.getByLabel('侧聊消息', { exact: true })
  await expect(tabs).toHaveText('侧边聊天 1')
  await expect(page.locator('.pt-blank-side')).toHaveCount(0)
  expect(
    await page.evaluate(() => (window as any).inputs.filter((s: any) => s.op === 'side').length),
  ).toBe(0)
  await shot('side-empty')
  const rect = await page.locator('.pt-tabs').boundingBox()
  const heading = await page.locator('.pane-bar').first().boundingBox()
  const menu = await panel.boundingBox()
  expect(Math.abs(heading!.y - rect!.y)).toBeLessThan(2)
  expect(Math.abs(menu!.x + menu!.width - rect!.x)).toBeLessThan(25)
  const question = await page.locator('.thread-main .thread-question').first().boundingBox()
  const answer = await page.locator('.thread-main .pt-response article').first().boundingBox()
  expect(answer!.y - question!.y - question!.height).toBeLessThanOrEqual(30)
  expect((await tabs.first().boundingBox())!.x - rect!.x).toBeLessThan(16)
  await side.fill('网络路径分析')
  await side.press('Enter')
  await expect(tabs).toHaveText('网络路径分析')
  await side.fill('还没发出去的草稿')
  await page.getByLabel('新建标签页').click()
  await page.getByRole('menuitem', { name: '侧边聊天' }).click()
  await expect(tabs).toHaveText(['网络路径分析', '侧边聊天 2'])
  await side.fill('工作区切换')
  await side.press('Enter')
  await expect(tabs).toHaveText(['网络路径分析', '工作区切换'])
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({ type: 'item', side: true, kind: 'agentMessage', id: 'missing', text: '缺少目标' })
    emit({
      type: 'item',
      side: true,
      target: 'removed',
      kind: 'agentMessage',
      id: 'unknown',
      text: '已移除',
    })
    for (const id of ['t1', 't2'])
      emit({
        type: 'item',
        kind: 'agentMessage',
        id: 'result',
        side: true,
        target: id,
        text: id === 't1' ? '延迟很低。' : '两台设备均已连接。',
      })
  })
  await expect(page.locator('.thread-companion article')).toHaveText('两台设备均已连接。')
  await shot('side-tabs')
  await tabs.first().click()
  await expect(side).toHaveValue('还没发出去的草稿')
  await expect(page.locator('.thread-companion article')).toHaveText('延迟很低。')
  await side.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.at(-1)))
    .toMatchObject({ op: 'send', target: 't1', steer: true, expectedTurnId: 't1-run' })
  await page.getByLabel('新建标签页').click()
  await page.getByRole('menuitem', { name: '终端' }).click()
  await expect(page.locator('.pt-terminal')).toBeVisible()
  await tabs.nth(1).click()
  await expect(page.locator('.pt-terminal')).toBeHidden()
  await tabs.last().click()
  await expect(page.locator('.pt-terminal')).toBeVisible()
  expect(
    await page.evaluate(
      () => (window as any).inputs.filter((s: any) => s.op === 'shell' && s.action === 'start').length,
    ),
  ).toBe(1)
  await page.getByLabel('关闭当前标签').click()
  await expect(tabs).toHaveCount(2)
  await tabs.nth(1).click()
  await page.getByLabel('放大侧聊').click()
  await page.getByLabel('侧聊消息', { exact: true }).fill('仍在输入')
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'approval', side: true, target: 't1', id: 1, text: 'pwd' }),
  )
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByLabel('还原侧聊')).toBeVisible()
  await expect(page.getByLabel('侧聊消息', { exact: true })).toBeFocused()
  await expect(page.getByLabel('侧聊消息', { exact: true })).toHaveValue('仍在输入')
  await expect(tabs.first().locator('.pt-waiting')).toBeVisible()
  await expect(page.locator('.current [data-status=waiting]')).toBeVisible()
  await shot('approval-background')
  await page.getByLabel('还原侧聊').click()
  await expect(page.locator('.thread-open-side')).toHaveAttribute('data-waiting', 'true')
  await tabs.first().click()
  await expect(page.locator('.thread-companion .thread-approval')).toBeVisible()
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
  await expect(field).toHaveValue('主聊草稿')
  await page.setViewportSize({ width: 807, height: 660 })
  await expect(field).toBeHidden()
  await shot('side-narrow')
  const narrow = (await page.locator('.pt-tabs').boundingBox())!
  const close = (await page.getByLabel('收起侧聊').boundingBox())!
  expect(narrow.x + narrow.width - close.x - close.width).toBeLessThan(14)
  await page.getByLabel('收起侧聊').click()
  await expect(field).toHaveValue('主聊草稿')
})

test('picture viewer follows the active theme without shifting the toolbar or the page counter', async ({
  page,
}, info) => {
  test.setTimeout(68000)
  await open(page)
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'done', status: 'completed', turnId: 'live-1' }),
  )
  await page.setViewportSize({ width: 830, height: 675 })
  const main = page.locator('.thread-main')
  const file = '多设备协作 — 工作区权限与模型列表长文件名自动截断验证.png'
  await page.mouse.move(710, 370)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({
      type: 'item',
      turnId: 'first',
      kind: 'userMessage',
      id: 'q1',
      text: '现在可以使用哪些设备？',
    })
    emit({
      type: 'item',
      turnId: 'first',
      kind: 'agentMessage',
      id: 'a1',
      text: '已连接 **2 台设备**。\n\n- 开发机 · 在线\n- Mac mini · 在线',
    })
  })
  await expect(main.getByText('开发机 · 在线')).toBeVisible()
  await page.waitForTimeout(360)
  const png = await main.screenshot({ scale: 'css' })
  await main
    .locator('input[type=file]')
    .setInputFiles([file, '图二.png'].map((name) => ({ name, mimeType: 'image/png', buffer: png })))
  const viewer = page.locator('.image-viewer')
  const colors = new Set()
  for (const theme of ['星云', '晨雾', '潮汐', '浅色', '深色']) {
    await page.getByText('外观设置', { exact: true }).first().click()
    await page.getByText(theme, { exact: true }).click()
    await page.keyboard.press('Escape')
    await main.getByRole('button', { name: file, exact: true }).click()
    await expect(viewer.locator('img')).toBeVisible()
    await page.mouse.move(44, 200)
    await page.waitForTimeout(260)
    await expect(viewer).toBeFocused()
    const { bg, fg, surface, titleEnd, counter, center } = await viewer.evaluate((el) => {
      const color = (node: Element) => getComputedStyle(node)
      const bounds = (sel: string) => el.querySelector(sel)!.getBoundingClientRect()
      const number = bounds('header span')
      return {
        bg: color(el).backgroundColor,
        fg: color(el).color,
        surface: color(el.querySelector('footer')!).backgroundColor,
        titleEnd: bounds('h2').right,
        counter: number.left,
        center: number.left + number.width / 2,
      }
    })
    colors.add(bg)
    expect(bg).not.toBe(fg)
    expect(surface).not.toBe('rgba(0, 0, 0, 0)')
    expect(titleEnd + 12).toBeLessThan(counter)
    expect(Math.abs(center - 415)).toBeLessThan(1)
    if (process.env.PT_REVIEW && info.project.name === 'mac-webkit')
      await page.screenshot({ path: process.env.PT_REVIEW + '/viewer-' + theme + '.png' })
    const footer = viewer.locator('footer')
    const initial = await footer.boundingBox()
    const photo = viewer.locator('img')
    await photo.hover()
    await page.mouse.wheel(0, -220)
    await expect.poll(async () => parseInt((await footer.innerText()).trim())).toBeGreaterThan(100)
    expect(await footer.boundingBox()).toEqual(initial)
    const before = await photo.boundingBox()
    await page.mouse.move(410, 310)
    await page.mouse.down()
    await page.mouse.move(451, 350, { steps: 4 })
    await page.mouse.up()
    expect((await photo.boundingBox())!.x).toBeGreaterThan(before!.x)
    await page.keyboard.press('ArrowRight')
    await expect(viewer.locator('h2')).toHaveText('图二.png')
    await viewer.getByLabel('适应窗口').click()
    await viewer.click({ position: { x: 8, y: 155 } })
    await expect(viewer).toHaveCount(0)
  }
  expect(colors.size).toBe(5)
})

test('deleting a live chat cancels outbox writes even when detaching pauses queued messages', async ({
  page,
}) => {
  const field = await open(page)
  const count = () =>
    page.evaluate(
      () =>
        new Promise<number>((ok, no) => {
          const open = indexedDB.open('panetide-drafts')
          open.onerror = () => no(open.error)
          open.onsuccess = () => {
            const db = open.result
            const request = db.transaction('pending').objectStore('pending').getAllKeys()
            request.onsuccess = () =>
              ok(request.result.filter((k) => String(k).includes('.outbox')).length)
            db.close()
          }
        }),
    )
  await page
    .locator('.thread-main input[type=file]')
    .setInputFiles({ name: 'clean.txt', mimeType: 'text/plain', buffer: Buffer.from('remove') })
  await expect(page.getByLabel('移除 clean.txt')).toBeVisible()
  await field.fill('排队消息')
  await queue(page)
  await field.fill('尚未发送')
  await expect.poll(count).toBe(2)
  await page.evaluate(() => {
    const w = window as any
    w.onInput = (msg: any, emit: any) => {
      if (msg.op === 'stop') {
        w.removalTrace = ['stop']
        setTimeout(() => emit({ type: 'done', status: 'interrupted', turnId: 'live-1' }), 90)
        return true
      }
      return msg.op === 'send'
    }
  })
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await page.locator('.dialog.delete .destructive').click()
  await expect(page.locator('.thread-main')).toHaveCount(0)
  await page.waitForTimeout(250)
  expect(await count()).toBe(0)
  expect(await page.evaluate(() => (window as any).removalTrace)).toEqual(['stop', 'release', 'delete'])
})

test('folding multiple queue editors during completion never releases their prior text', async ({
  page,
}, info) => {
  const field = await open(page)
  for (const value of ['检查桌面应用', '检查远程服务器']) {
    await field.fill(value)
    await queue(page)
  }
  await page.setViewportSize({ width: 820, height: 625 })
  const rows = page.locator('.pt-letter')
  const head = page.locator('.pt-queue-head')
  for (const [i, text] of ['检查桌面应用的图片预览', '检查服务器上的代码'].entries()) {
    await rows.nth(i).getByLabel('编辑消息', { exact: true }).click()
    await rows.nth(i).getByLabel('编辑排队消息').fill(text)
  }
  await head.click()
  await expect(rows).toHaveCount(0)
  await expect(head).toHaveText('待发送 · 2 · 编辑中')
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'done', turnId: 'live-1', status: 'completed' }),
  )
  const sent = () =>
    page.evaluate(() =>
      ((window as any).inputs ?? []).filter((m: any) => m.op === 'send').map((m: any) => m.text),
    )
  await page.waitForTimeout(180)
  expect(await sent()).toEqual([])
  await head.click()
  await expect(rows.first().getByLabel('编辑排队消息')).toHaveValue('检查桌面应用的图片预览')
  await expect(rows.last().getByLabel('编辑排队消息')).toHaveValue('检查服务器上的代码')
  if (process.env.PT_REVIEW && info.project.name === 'mac-webkit') {
    await page.mouse.move(915, 270)
    await page.waitForTimeout(250)
    await page
      .locator('.thread-main .thread-foot')
      .screenshot({ path: process.env.PT_REVIEW + '/queue-edit.png' })
  }
  for (const el of await rows.all()) {
    // Measure both centers on the same frame, including mid-transition.
    const { gap, offset } = await el.evaluate((row) => {
      const editor = row.querySelector('[aria-label="编辑排队消息"]')!.getBoundingClientRect()
      const save = row.querySelector('[aria-label="保存排队消息"]')!.getBoundingClientRect()
      return {
        gap: save.left - editor.right,
        offset: Math.abs(editor.top + editor.height / 2 - save.top - save.height / 2),
      }
    })
    expect(gap).toBeGreaterThan(0)
    expect(offset).toBeLessThan(1)
  }
  await rows.first().getByLabel('保存排队消息').click()
  await expect.poll(sent).toEqual(['检查桌面应用的图片预览'])
})

test('an upload failure keeps both the failed attachment and a newer input without dispatching', async ({
  page,
}) => {
  const field = await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'done', turnId: 'live-1', status: 'completed' })
    w.uploadFailure = '上传已中断'
    w.uploadBarrier = new Promise<void>((resolve) => (w.failUpload = resolve))
  })
  const main = page.locator('.thread-main')
  await main
    .locator('input[type=file]')
    .setInputFiles({ name: 'pending.txt', mimeType: 'text/plain', buffer: Buffer.from('keep') })
  await expect(main.getByLabel('移除 pending.txt')).toBeVisible()
  await field.fill('原始消息')
  await field.press('Enter')
  await expect(field).toHaveValue('')
  await field.fill('这是新的草稿')
  await page.evaluate(() => (window as any).failUpload())
  const row = main.locator('.pt-letter')
  await expect(row).toContainText('上传已中断')
  await expect(row).toContainText('原始消息')
  await expect(row.locator('.pt-letter-files')).toHaveAttribute('title', 'pending.txt')
  await expect(field).toHaveValue('这是新的草稿')
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await page.mouse.move(712, 305)
    await page.waitForTimeout(260)
    await main
      .locator('.thread-foot')
      .screenshot({ path: process.env.PT_REVIEW + '/upload-newer-draft.png' })
  }
  expect(
    await page.evaluate(() => ((window as any).inputs || []).filter((x: any) => x.op === 'send')),
  ).toEqual([])
})

test('failed permanent deletion releases only its writer, restores the draft and allows retry', async ({
  page,
}) => {
  const field = await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'done', turnId: 'live-1', status: 'completed' })
    w.failDelete = true
  })
  await field.fill('留在当前面板的草稿')
  const target = await page.locator('.pane.active').getAttribute('data-id')
  await page.getByText('插件管理', { exact: true }).first().click()
  await page
    .locator('[data-chat="' + target + '"]')
    .first()
    .click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  const dialog = page.locator('.dialog.delete')
  await dialog.locator('label.delete-native').click()
  await dialog.locator('.destructive').click()
  await expect(dialog.locator('[role=alert]')).toContainText('另一台设备')
  await expect(dialog.locator('input[type=checkbox]')).toBeChecked()
  expect(await page.evaluate(() => (window as any).removalTrace)).toEqual(['release', 'delete'])
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((anim) => anim.finished)))
    await page.screenshot({ path: process.env.PT_REVIEW + '/delete-retry.png' })
  }
  await dialog.getByText('取消').click()
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('留在当前面板的草稿')
  await expect(field).toBeEnabled()
  await page.evaluate(() => {
    ;(window as any).failDelete = false
  })
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await dialog.locator('.destructive').click()
  await expect(dialog).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).removalTrace)).toEqual([
    'release',
    'delete',
    'release',
    'delete',
  ])
})

test('an unsent queued message moves with its attachment into a local side draft', async ({ page }) => {
  const editor = await open(page)
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'loaded',
      busy: true,
      turnId: 'live-1',
      capabilities: { sideChat: true, files: true, images: true },
    }),
  )
  await page
    .locator('.thread-main input[type=file]')
    .setInputFiles({ name: 'project.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') })
  await editor.fill('核对产品说明')
  await editor.press('Enter')
  await editor.fill('这行保留在主聊天')
  await page.locator('.pt-letter').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '移至新侧聊草稿' }).click()
  await expect(page.locator('.pt-letter')).toHaveCount(0)
  await expect(editor).toHaveValue('这行保留在主聊天')
  await expect(page.locator('.thread-companion textarea')).toHaveValue('核对产品说明')
  await expect(page.locator('.thread-companion .composer-file')).toContainText('project.txt')
  expect(
    await page.evaluate(() =>
      (window as any).inputs.filter((m: any) => m.op === 'send' || (m.op === 'side' && m.text)),
    ),
  ).toEqual([])
  if (process.env.PT_REVIEW) await page.screenshot({ path: process.env.PT_REVIEW + '/side-draft.png' })
})
test('image annotations preserve the original across reload, send numbered image and notes', async ({
  page,
}) => {
  const editor = await open(page)
  const main = page.locator('.thread-main')
  const png = await main.screenshot({ scale: 'css' })
  await main
    .locator('input[type=file]')
    .setInputFiles({ name: 'board.png', mimeType: 'image/png', buffer: png })
  await editor.fill('核对标注的内容')
  const thumb = main.getByRole('button', { name: 'board.png', exact: true })
  await thumb.click()
  const viewer = page.locator('.image-viewer')
  await expect(viewer.locator('img')).toBeVisible()
  await viewer.getByLabel('标注图片').click()
  const overlay = viewer.locator('.pt-annotations')
  const r = (await overlay.boundingBox())!
  await page.mouse.move(r.x + r.width * 0.24, r.y + r.height * 0.2)
  await page.mouse.down()
  await page.mouse.move(r.x + r.width * 0.75, r.y + r.height * 0.45, { steps: 6 })
  await page.mouse.up()
  await viewer.getByRole('textbox').fill('顶部需要留些空间')
  await overlay.click({ position: { x: r.width * 0.32, y: r.height * 0.72 } })
  await viewer.getByLabel('撤销标注').click()
  await expect(viewer.getByRole('textbox')).toHaveValue('顶部需要留些空间')
  await viewer.getByLabel('恢复标注').click()
  await viewer.getByRole('textbox').fill('检查一下文字间距')
  if (process.env.PT_REVIEW) await page.screenshot({ path: process.env.PT_REVIEW + '/annotations.png' })
  await viewer.getByText('完成', { exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(main.locator('.pt-mark-count')).toHaveText('2 处标注')
  await page.evaluate(async () => {
    const w = window as any
    const conn = JSON.parse(sessionStorage.mockConnection)
    conn.profile.chats.push(w.created.at(-1))
    sessionStorage.mockConnection = JSON.stringify(conn)
    await w.panetideFlush()
  })
  await page.reload()
  await expect(editor).toHaveValue('核对标注的内容')
  await thumb.click()
  await expect(overlay.locator('circle')).toHaveCount(2)
  expect(
    await viewer
      .locator('img')
      .evaluate(async (el: HTMLImageElement) => (await (await fetch(el.src)).blob()).size),
  ).toBe(png.byteLength)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    w.captureImage = true
    w.onInput = (m: any) => m.op === 'send'
  })
  await editor.press('Enter')
  const sent = () => page.evaluate(() => (window as any).inputs?.find((m: any) => m.op === 'send'))
  await expect.poll(sent).toBeTruthy()
  expect((await sent()).text).toContain('图 1 · 标注 2　检查一下文字间距')
  const dots = await page.evaluate(async () => {
    const img = await createImageBitmap(new Blob([(window as any).pictureBytes]))
    const c = document.createElement('canvas')
    c.width = img.width
    c.height = img.height
    const ctx = c.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const hasRed = (x: number, y: number) => {
      const v = ctx.getImageData(x * c.width - 12, y * c.height - 12, 24, 24).data
      return v.some((n, i) => i % 4 === 0 && n > 190 && v[i + 1] < 90 && v[i + 2] < 120)
    }
    img.close()
    return [hasRed(0.24, 0.2), hasRed(0.32, 0.72)]
  })
  expect(dots).toEqual([true, true])
})
