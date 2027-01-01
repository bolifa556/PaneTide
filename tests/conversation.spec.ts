import { test, expect } from '@playwright/test'
import { readFileSync, existsSync } from 'node:fs'
import { mockIpc, startChat } from './ipc'
test('structured server conversation, approval and isolated rendering', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  const editor = page.locator('.thread-main textarea')
  await expect(editor).toBeEnabled()
  await editor.fill('帮我确认一下工作区的位置')
  await page.locator('.thread-main .thread-send').click()
  await expect(editor).toHaveValue('')
  await expect(page.locator('.thread-view strong')).toHaveText('当前项目')
  await expect(page.locator('.thread-question')).toHaveCount(1)
  await page.mouse.move(900, 450)
  await expect(page.locator('.thread-origin')).toContainText('devbox')
  if (process.env.PT_SHOT) await page.screenshot({ path: process.env.PT_SHOT })
  await page.getByRole('button', { name: '拒绝', exact: true }).click()
  await expect(page.locator('.thread-approval')).toHaveCount(0)
  await expect(page.locator('.pane.active .xterm')).toHaveCount(0)
  await editor.fill('主对话草稿')
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.getByLabel('侧聊消息', { exact: true })
  await side.fill('只在侧聊里继续')
  await page.getByLabel('发送侧聊', { exact: true }).click()
  await expect(page.locator('.thread-companion article')).toHaveText('这条回复只出现在当前侧聊中。')
  await expect(editor).toHaveValue('主对话草稿')
  if (process.env.PT_SHOT) await page.screenshot({ path: process.env.PT_SHOT + '.side.png' })
  const bars = await page
    .locator('.thread-editor')
    .evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().bottom))
  expect(Math.abs(bars[0] - bars[1])).toBeLessThan(1)
  const bar = page.locator('.pt-divider')
  const bounds = await bar.boundingBox()
  await page.mouse.move(bounds!.x + 4, bounds!.y + 140)
  await page.mouse.down()
  await page.mouse.move(bounds!.x - 62, bounds!.y + 140, { steps: 10 })
  await page.mouse.up()
  expect((await bar.boundingBox())!.x).toBeLessThan(bounds!.x - 55)
  await page.getByLabel('放大侧聊').click()
  await expect(editor).not.toBeVisible()
  await page.getByLabel('还原侧聊').click()
  await expect(editor).toBeVisible()
  await page.setViewportSize({ width: 800, height: 600 })
  await expect(editor).not.toBeVisible()
  await side.fill('侧聊草稿')
  await page.getByLabel('收起侧聊').click()
  await expect(editor).toBeVisible()
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.locator('.pt-directory .pt-side-item').first().click()
  await expect(side).toHaveValue('侧聊草稿')
  await page.getByLabel('收起侧聊').click()
  await expect(editor).toHaveValue('主对话草稿')
})

test('structured approvals, drafts and both panes stay in their own theme', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  const field = page.locator('.thread-main textarea')
  await field.fill('帮我确认一下工作区的位置')
  await page.locator('.thread-main .thread-send').click()
  await expect(page.locator('.thread-approval')).toBeVisible()
  await field.fill('保留输入')
  for (const name of ['星云', '晨雾', '潮汐', '浅色', '深色']) {
    await page.getByText('外观设置', { exact: true }).first().click()
    await page.getByText(name, { exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(field).toBeVisible()
    await expect(field).toHaveValue('保留输入')
    await expect(page.locator('.thread-approval')).toBeVisible()
    await expect(page.locator('.thread-settings')).toContainText('只读')
    if (process.env.PT_THEMES && test.info().project.name === 'mac-webkit') {
      await page.mouse.move(860, 410)
      await page.waitForTimeout(320)
      await page.screenshot({ path: process.env.PT_THEMES + '/' + name + '.png' })
    }
  }
  await page.getByRole('button', { name: '允许一次' }).click()
  await expect(page.locator('.thread-approval')).toHaveCount(0)
})

test('native ACP approval shows the actual target and refusal matches request zero', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 630 })
  await mockIpc(page)
  await page.goto('/')
  await page.evaluate(() => {
    ;(window as any).agents = [
      { kind: 'dsh', name: 'DeepSeek Harness', version: '0.4.0-rc.1', path: '/opt/dsh', problem: '' },
    ]
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await expect(page.getByPlaceholder('询问 DeepSeek Harness')).toBeVisible()
  await page.waitForFunction(() => typeof (window as any).emitChat === 'function')
  const path = '/home/studio/Projects/界面审阅/稿件/preview.md'
  await page.evaluate((file) => {
    ;(window as any).emitChat({
      type: 'approval',
      id: 0,
      text: 'write\n' + file,
      reason: 'workspace-write · 保存预览文件',
      cwd: '/home/studio/Projects/界面审阅',
      choices: [
        { allow: true, label: '允许一次', index: 0, primary: true },
        { allow: false, label: '拒绝一次', index: 1 },
      ],
    })
  }, path)
  const panel = page.locator('.thread-approval')
  await expect(panel.locator('pre')).toContainText(path)
  await expect(panel.locator('button[data-primary]')).toHaveText('允许一次')
  await expect(panel.locator('.approval-title')).toContainText('DeepSeek Harness')
  await expect(panel.locator('small')).toHaveText('workspace-write · 保存预览文件')
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await page.mouse.move(10, 10)
    await page.waitForTimeout(300)
    await panel.screenshot({ path: process.env.PT_REVIEW + '/acp-approval.png' })
  }
  await panel.getByRole('button', { name: '拒绝一次' }).click()
  await expect(panel).toHaveCount(0)
  const written = await page.evaluate(() =>
    (window as any).stats.writes.map((s: string) => JSON.parse(s)).filter((m: any) => m.op === 'decide'),
  )
  expect(written).toEqual([expect.objectContaining({ id: 0, index: 1, allow: false })])
})

test('OpenCode shows only supported ACP controls', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.evaluate(() => {
    ;(window as any).agents = [
      { kind: 'opencode', name: 'OpenCode', version: '2.6.7', path: '/opt/opencode', problem: '' },
    ]
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await expect(page.getByPlaceholder('询问 OpenCode')).toBeEnabled()
  await expect.poll(() => page.evaluate(() => typeof (window as any).emitChat)).toBe('function')
  const modes = async (value: string, saving = false) =>
    page.evaluate(
      ({ value, saving }) =>
        (window as any).emitChat({
          type: 'controls',
          saving,
          fields: [
            { field: 'model', value: 'dev', choices: [{ value: 'dev', label: 'Developer model' }] },
            {
              field: 'mode',
              value,
              choices: [
                {
                  value: 'build',
                  label: 'Build',
                  description: 'The default agent. Executes tools based on configured permissions.',
                },
                { value: 'plan', label: 'Plan', description: 'Read-only agent for planning work.' },
              ],
            },
          ],
        }),
      { value, saving },
    )
  await modes('build')
  const mode = page.locator('.pt-agent-controls .mode-button')
  await expect(mode).toHaveText('Build')
  await mode.click()
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    const b = await page.locator('.thread-main .thread-editor').boundingBox()
    await page.waitForTimeout(230)
    await page.screenshot({
      path: process.env.PT_REVIEW + '/permissions.png',
      clip: { x: b!.x - 12, y: b!.y - 200, width: b!.width + 24, height: b!.height + 212 },
    })
  }
  await page.locator('.pt-agent-options button').filter({ hasText: 'Plan' }).click()
  await expect(mode).toBeDisabled()
  await expect(mode).toHaveText('Build')
  expect(await page.evaluate(() => (window as any).agentControl)).toEqual({
    op: 'configure',
    field: 'mode',
    value: 'plan',
  })
  await modes('plan')
  await expect(mode).toHaveText('Plan')
  await page.evaluate(() => (window as any).emitChat({ type: 'controls', fields: [] }))
  await expect(mode).toHaveCount(0)

  await expect(
    page.locator('.thread-open-side, .thread-editor input[type=file], .thread-settings'),
  ).toHaveCount(0)
  await page.locator('.thread-main').getByLabel('添加附件').click()
  await expect(page.locator('.pt-add-menu button')).toHaveText(['引用文件'])
})
test('Desktop transcript keeps process, commands and result separate', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.evaluate(() => {
    ;(window as any).transcript = [
      { id: 'q', kind: 'userMessage', text: '检查一下项目的构建结果' },
      {
        id: 'progress',
        kind: 'agentMessage',
        phase: 'commentary',
        text: '我会检查当前工作区和构建日志，确认输出位置。',
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        id: 'shell' + i,
        kind: 'commandExecution',
        status: i === 1 ? 'failed' : 'completed',
        durationMs: 4000,
        text: 'npm run build --workspace client',
        output: 'Building…\n✓ 122 modules transformed\n✓ built in 3.98s',
      })),
      {
        id: 'delegation',
        kind: 'collabAgentToolCall',
        children: ['verified'],
        states: ['running'],
        text: 'sendMessage',
        output: '核对构建目录',
      },
      {
        id: 'a',
        kind: 'agentMessage',
        phase: 'final_answer',
        text: '已完成构建。输出目录为 dist/。$x^2$\n\n~~~ts\nconst result = true\n~~~\n\n---\n\n## 检查结果\n\n|项目|结果|\n|---|---|\n|构建|通过|',
      },
      { id: 'end', kind: 'turnEnd', status: 'completed', durationMs: 578000 },
    ].map((data) => ({ type: 'item', turnId: 't', ...data }))
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await expect(page.locator('.pt-turn table')).toBeVisible()
  await expect(page.locator('.pt-run')).toHaveCount(0)
  await expect(page.locator('.pt-turn math')).toHaveCount(1)
  await expect(page.locator('.pt-code .hljs-keyword')).toHaveText('const')
  await page.mouse.move(950, 420)
  const toggle = page.locator('.pt-turn > .pt-fold > button').first()
  await toggle.click()
  await page.locator('.pt-fold .pt-fold > button').first().click()
  await page.locator('.pt-run button').first().click()
  await expect(page.locator('.pt-shell footer')).toContainText('成功')
  if (process.env.PT_THEMES)
    await page.screenshot({
      path: process.env.PT_THEMES + '/expanded-' + test.info().project.name + '.png',
    })
  await page.evaluate(() => {
    ;(window as any).emitChat({
      type: 'agents',
      agents: [{ id: 'verified', name: 'Orion', busy: true, preview: '核对构建目录' }],
    })
  })
  const activity = page.locator('.pt-agent-event button')
  await expect(activity).toHaveText('已向 Orion 发送消息')
  expect((await activity.boundingBox())!.height).toBeLessThan(25)
  if (process.env.PT_THEMES)
    await page
      .locator('.pt-agent-event')
      .screenshot({ path: process.env.PT_THEMES + '/message-' + test.info().project.name + '.png' })
  await activity.click()
  await expect(page.locator('.thread-companion article')).toHaveText('目录检查完毕。')
  await expect(page.locator('.thread-main')).not.toContainText('目录检查完毕。')
  if (process.env.PT_THEMES)
    await page.screenshot({
      path: process.env.PT_THEMES + '/agent-' + test.info().project.name + '.png',
    })
  await page.getByLabel('返回子智能体').click()
  await expect(page.locator('.pt-roster h3')).toHaveText('活跃 · 1')
  await page.evaluate(() => {
    ;(window as any).emitChat({
      type: 'agents',
      agents: [
        'Resource ops',
        'Psma head to tail',
        'Compute maintenance',
        'Psma disulfide',
        'Psma linear',
        'Psma modified',
        'Pdl1 cyclic',
        'Pdl1 literature',
        'Psma literature',
      ].map((name, i) => ({
        id: 'a' + i,
        name,
        preview: 'SHELL_READY',
        updatedAt: Date.now() / 1000 - 14 * 86400,
      })),
    })
  })
  await page.setViewportSize({ width: 2070, height: 1024 })
  await page.getByText('外观设置', { exact: true }).first().click()
  await page.getByText('浅色', { exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.pt-roster h3')).toHaveText('已结束 · 9')
  await expect(page.locator('.pt-roster time').first()).toHaveText('2周前')
  const gap = await page
    .locator('.pt-roster button')
    .evaluateAll((nodes) => nodes[1].getBoundingClientRect().top - nodes[0].getBoundingClientRect().top)
  expect(gap).toBe(64)
  expect((await page.locator('.pt-roster svg').first().boundingBox())!.width).toBe(21)
  await page.locator('.pt-roster button').nth(6).hover()
  if (process.env.PT_THEMES)
    await page.locator('.thread-companion:visible').screenshot({
      path: process.env.PT_THEMES + '/roster-' + test.info().project.name + '.png',
      animations: 'disabled',
    })
  await page.locator('.pt-roster button').first().click()
  await expect(page.locator('.pt-worker-tab span')).toHaveText('Orion')
  await page.getByLabel('关闭子代理').click()
  await toggle.click()
  await expect(page.locator('.pt-shell')).toHaveCount(0)
  if (process.env.PT_THEMES)
    await page.locator('.pt-turn').screenshot({
      path: process.env.PT_THEMES + '/collapsed-' + test.info().project.name + '.png',
      animations: 'disabled',
    })
  const reply = page.locator('.pt-response article p').filter({ hasText: '已完成构建' }).first()
  await reply.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el.firstChild!)
    const s = window.getSelection()!
    s.removeAllRanges()
    s.addRange(range)
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  await page.getByLabel('引用选中内容').click()
  await expect(page.locator('.thread-main .pt-quote')).toContainText('已完成构建')
  await expect(page.locator('.thread-main textarea')).toHaveValue('')
  await toggle.click()
  // Collapsing the parent keeps each nested command's disclosure.
  await expect(page.locator('.pt-fold .pt-fold > button').first()).toHaveAttribute(
    'aria-expanded',
    'true',
  )
  const commands = page.locator('.pt-run > .pt-fold')
  await expect(commands.nth(0).locator('footer')).toContainText('成功')
  await commands.nth(1).getByRole('button').first().click()
  await expect(commands.nth(1).locator('footer')).toHaveText('失败')
})
test('permission confirmation, skill lookup, questions and two side drafts', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await page.mouse.move(900, 450)
  const editor = page.locator('.thread-main textarea')
  const access = page.locator('.thread-main .permission-button')
  await access.click()
  await page.getByRole('button', { name: /^完全访问权限/ }).click()
  await expect(page.getByText('启用完全访问权限？')).toBeVisible()
  await editor.click()
  await expect(access).toHaveText('只读')
  await access.click()
  await page.getByRole('button', { name: /^帮我批准/ }).click()
  await expect(access).toHaveText('帮我批准')
  await expect(access).toBeEnabled()
  await editor.fill('/')
  await page.getByText('/daily-review').click()
  await expect(page.getByRole('button', { name: '移除 Daily review' })).toBeVisible()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({
      type: 'approval',
      id: 1,
      title: '需要你的回答',
      text: '',
      questions: [
        { id: 'a', question: '位置', options: [{ label: '本机' }, { label: '服务器' }] },
        { id: 'b', question: '确认码', isSecret: true },
      ],
      choices: [{ label: '提交', allow: true, index: 1 }],
    })
  })
  const submit = page.locator('.pt-decisions button')
  await expect(submit).toBeDisabled()
  await page.locator('.thread-approval input[type=radio]').first().check()
  await page.locator('.thread-approval input[type=password]').fill('test')
  await submit.click()
  await expect(page.locator('.thread-approval')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '移除 Daily review' })).toBeVisible()
  await page.getByLabel('对话面板').click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.getByLabel('侧聊消息')
  await side.fill('第一条侧聊')
  await page.getByLabel('发送侧聊').click()
  await expect(side).toHaveValue('')
  await side.fill('第一条草稿')
  await page.evaluate(() => {
    ;(window as any).emitChat({ type: 'sides', rows: [{ id: 's1', name: '第一条侧聊' }] })
  })
  await page.getByLabel('新建标签页').click()
  await page.getByRole('menuitem', { name: '侧边聊天' }).click()
  await expect(side).toHaveValue('')
  await side.fill('第二条草稿')
  await page.locator('.pt-tab').first().click()
  await expect(side).toHaveValue('第一条草稿')
  await page.locator('.pt-tab').last().click()
  await expect(side).toHaveValue('第二条草稿')
})
test('Desktop wide layout, live approvals and automatic queue cancellation', async ({ page }) => {
  await mockIpc(page)
  await page.setViewportSize({ width: 1850, height: 986 })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await page.mouse.move(1200, 430)
  await page.getByText('外观设置', { exact: true }).first().click()
  await page.getByText('浅色', { exact: true }).click()
  await page.keyboard.press('Escape')
  const field = page.locator('.thread-main textarea')
  await expect(field).toBeEnabled()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    for (const item of [
      { id: 'q', kind: 'userMessage', text: '检查一下跨设备工作区与聊天记录的同步方式。' },
      {
        id: 'progress',
        kind: 'agentMessage',
        phase: 'commentary',
        text: '我会先核对服务器和个人设备的配置。',
      },
      {
        id: 'shell',
        kind: 'commandExecution',
        status: 'completed',
        text: 'pwd',
        output: '/home/dev/projects/PaneTide',
      },
      {
        id: 'a',
        kind: 'agentMessage',
        phase: 'final_answer',
        text: '已核对当前工作区。项目文件保存在所选设备，聊天记录由运行 Agent 的机器管理。\n\n## 设备与工作区\n\n| 设备 | 职责 |\n|---|---|\n| Mac mini | 打开项目、查看聊天 |\n| 211 | 运行 Codex |\n\n---\n\n### 使用建议\n\n打开项目后，可以在右侧新建侧聊，单独核对构建步骤。\n\n- 主聊继续推进项目。\n- 侧聊保留自己的输入和历史。',
      },
      { id: 'end', kind: 'turnEnd', status: 'completed', durationMs: 578000 },
    ])
      emit({ ...item, type: 'item', turnId: 'wide' })
    emit({ type: 'loaded', busy: true, capabilities: { sideChat: true, images: true, files: true } })
  })
  await field.fill('再核对一次')
  await page.getByTitle('任务结束后发送').click()
  await expect(field).toBeEnabled()
  await field.fill('继续写')
  await page.getByLabel('取消排队').click()
  await expect(field).toHaveValue('继续写')
  await field.fill('')
  await page.evaluate(() => {
    ;(window as any).emitChat({ type: 'done', status: 'completed' })
  })
  await page.getByLabel('对话面板').click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  await page.getByLabel('侧聊消息').fill('检查构建配置')
  await page.getByLabel('发送侧聊').click()
  await expect(page.locator('.thread-companion article')).toBeVisible()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({
      type: 'sides',
      rows: [
        { id: 's1', name: '检查构建配置' },
        { id: 's2', name: '核对项目文件与同步状态' },
      ],
    })
    emit({
      type: 'item',
      side: true,
      target: 's1',
      id: 'sa',
      kind: 'agentMessage',
      text: '## 构建配置\n\n当前项目使用独立的构建目录。构建后，可以在下列位置查看输出。\n\n~~~text\nPaneTide\n├── src\n├── src-tauri\n└── output\n~~~\n\n### 验证步骤\n\n1. 运行前端测试。\n2. 核对签名和版本号。\n3. 在临时目录验证安装与更新。',
    })
  })
  await page.getByLabel('对话面板').click()
  await expect(page.locator('.pt-directory .pt-side-item')).toHaveCount(2)
  if (process.env.PT_THEMES) {
    await page.mouse.move(1440, 560)
    await page.waitForTimeout(300)
    await page.screenshot({ path: process.env.PT_THEMES + '/wide-' + test.info().project.name + '.png' })
  }
  await page.locator('.pt-directory .pt-side-item').last().click()
  await page.locator('.pt-tab').first().click()
  const left = await page.locator('.thread-main .thread-log').boundingBox()
  const right = await page.locator('.thread-companion:visible .thread-log').boundingBox()
  expect(Math.abs(left!.y - right!.y)).toBeLessThan(1)
  const header = await page.locator('.pane-bar').first().boundingBox()
  const tabs = await page.locator('.pt-tabs').boundingBox()
  expect(Math.abs(header!.y - tabs!.y)).toBeLessThan(2)
  await page.getByLabel('关闭当前标签').click()
  await expect(page.locator('.pt-tab')).toHaveCount(1)
  await expect(page.locator('.pt-tab')).toHaveText('核对项目文件与同步状态')
  await page.getByLabel('对话面板').click()
  await expect(page.locator('.pt-directory .pt-side-item')).toHaveCount(2)
})
test('attachment isolation, queue and history use the intended editor', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await page.mouse.move(930, 450)
  const main = page.locator('.thread-main'),
    field = main.locator('textarea')
  await expect(field).toBeEnabled()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({ type: 'item', kind: 'userMessage', id: 'prev', text: '此前的输入' })
    emit({
      type: 'loaded',
      capabilities: { prediction: true, files: true, images: true, steer: true, sideChat: true },
    })
    emit({ type: 'working', turnId: 'previous' })
    emit({ type: 'done', turnId: 'previous', status: 'completed' })
    emit({ type: 'prediction', turnId: 'previous', text: '运行测试' })
  })
  await expect(field).toHaveAttribute('placeholder', '运行测试')
  await field.press('Tab')
  await expect(field).toHaveValue('运行测试')
  await field.fill('')
  await field.press('ArrowUp')
  await expect(field).toHaveValue('此前的输入')
  await field.press('ArrowDown')
  await expect(field).toHaveValue('')
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzV0AAAAASUVORK5CYII=',
    'base64',
  )
  await main
    .locator('input[type=file]')
    .setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer: png })
  const opener = main.getByRole('button', { name: 'test.png', exact: true })
  await opener.focus()
  await opener.press('Enter')
  await expect(page.locator('.image-viewer')).toBeVisible()
  await expect(page.getByLabel('标注图片')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByLabel('保存原图')).toBeFocused()
  await page.keyboard.press('Meta+s')
  await expect
    .poll(() => page.evaluate(() => (window as any).savedImage))
    .toEqual({
      name: 'test.png',
      bytes: [...png],
    })
  await page.keyboard.press('Escape')
  await expect(opener).toBeFocused()
  await field.focus()
  await opener.click()
  await page.getByLabel('关闭预览').click()
  await expect(field).toBeFocused()
  await main
    .locator('input[type=file]')
    .setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: png })
  await main.getByRole('button', { name: 'second.png', exact: true }).click()
  await expect(page.locator('.image-viewer')).toContainText('2 / 2')
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('.image-viewer')).toContainText('test.png')
  await page.keyboard.press('Escape')
  await main.getByLabel('移除 second.png').click()
  await main.getByRole('button', { name: 'test.png', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.image-viewer')).toHaveCount(0)
  await page.getByLabel('对话面板').click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.locator('.thread-companion')
  await expect(side.locator('textarea')).toBeEnabled()
  await side
    .locator('input[type=file]')
    .setInputFiles({ name: 'side.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') })
  await expect(side.getByText('side.txt')).toBeVisible()
  await expect(main.getByRole('button', { name: 'test.png', exact: true })).toBeVisible()
  await side.locator('textarea').fill('检查侧聊附件')
  await side.locator('.thread-send').click()
  await expect(side.getByText('side.txt')).toHaveCount(0)
  await expect(main.getByRole('button', { name: 'test.png', exact: true })).toBeVisible()
  await main.getByLabel('移除 test.png').click()
  await page.evaluate(() => {
    ;(window as any).emitChat({
      type: 'loaded',
      busy: true,
      capabilities: { sideChat: true, images: true, files: true },
    })
  })
  await field.fill('下一轮 🌊')
  await main.getByTitle('任务结束后发送').click()
  await page.evaluate(() => {
    ;(window as any).emitChat({ type: 'done', status: 'completed' })
  })
  await expect(main.getByText('下一轮 🌊')).toHaveCount(1)
  await expect(field).toHaveValue('')
})

test('context follows each thread and can drop after compaction', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  const meter = page.locator('.thread-main [role=meter]')
  await expect(page.locator('.thread-main textarea')).toBeEnabled()
  await expect(meter).toHaveCount(0)
  const usage = (used: number, size?: number, side = false) =>
    page.evaluate((v) => (window as any).emitChat(v), {
      type: 'usage',
      used,
      size,
      side,
      target: side ? 's1' : undefined,
    })
  await usage(362000, 475000)
  await meter.hover()
  await expect(meter).toHaveAttribute('aria-valuenow', '76')
  await expect(page.getByRole('tooltip')).toContainText('已用 362k 标记，共 475k')
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    const b = await page.locator('.thread-main .thread-editor').boundingBox()
    await page.screenshot({
      path: process.env.PT_REVIEW + '/context.png',
      clip: { x: b!.x - 12, y: b!.y - 55, width: b!.width + 24, height: b!.height + 65 },
    })
  }
  await page.mouse.move(0, 0)
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.locator('.thread-companion textarea')
  await expect(side).toBeVisible()
  await expect(page.locator('.thread-companion [role=meter]')).toHaveCount(0)
  await side.fill('查看上下文')
  await side.press('Enter')
  await expect(page.locator('.thread-companion article')).toBeVisible()
  await usage(24, 200, true)
  await expect(page.locator('.thread-companion [role=meter]')).toHaveAttribute('aria-valuenow', '12')
  await expect(meter).toHaveAttribute('aria-valuenow', '76')
  await usage(1200, 475000)
  await expect(meter).toHaveAttribute('aria-valuenow', '0')
  await usage(12)
  await expect(meter).toHaveCount(0)
  await expect(page.locator('.thread-main textarea')).toBeEnabled()
})
test('viewed pictures load on expansion, navigate and stay scoped to a turn', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await expect(page.locator('.thread-main textarea')).toBeEnabled()
  const folder = process.env.PT_REVIEW
  const fixture = (name: string) =>
    folder && existsSync(folder + '/' + name)
      ? readFileSync(folder + '/' + name, 'base64')
      : 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  await page.evaluate(
    (pictures) => {
      const w = window as any
      w.pictures = pictures
      for (const id of ['first', 'second'])
        w.emitChat({
          id,
          turnId: 't1',
          type: 'item',
          text: '',
          kind: 'imageView',
          images: [{ id, name: id + '.png' }],
        })
    },
    { first: fixture('permissions.png'), second: fixture('permissions.png') },
  )
  const group = page.getByRole('button', { name: '已查看 2 张图像' })
  await expect(group).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).imageReads)).toBeUndefined()
  await group.click()
  const imgs = page.locator('.pt-image-run canvas:not([hidden])')
  await expect(imgs).toHaveCount(2)
  await expect
    .poll(() => imgs.evaluateAll((list) => list.every((el) => (el as HTMLCanvasElement).width > 0)))
    .toBe(true)
  if (folder && test.info().project.name === 'mac-webkit') {
    await page.mouse.move(60, 40)
    await page.waitForTimeout(250)
    const b = await group.locator('..').boundingBox()
    await page.screenshot({
      path: folder + '/gallery.png',
      clip: { x: b!.x - 14, y: b!.y - 10, width: 478, height: b!.height + 24 },
    })
  }
  await expect(imgs.first()).toHaveAttribute('aria-label', 'first.png')
  await expect(imgs.last()).toHaveAttribute('aria-label', 'second.png')
  const thumbnail = page.getByRole('button', { name: '预览 first.png' })
  await thumbnail.focus()
  await thumbnail.press('Enter')
  const viewer = page.locator('.image-viewer')
  await expect(viewer).toContainText('1 / 2')
  await expect(viewer.locator('img')).toBeVisible()
  await expect(viewer.getByLabel('保存原图')).toBeEnabled()
  if (folder && test.info().project.name === 'mac-webkit') {
    await page.mouse.move(64, 50)
    await page.waitForTimeout(300)
    await page.screenshot({ path: folder + '/image-preview.png' })
  }
  await viewer.getByLabel('放大', { exact: true }).click()
  await expect(viewer.locator('footer')).toContainText('125%')
  await viewer.getByLabel('适应窗口').click()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.image-viewer')).toContainText('second.png')
  await expect(page.locator('.image-viewer')).toContainText('2 / 2')
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('.image-viewer')).toContainText('first.png')
  await page.keyboard.press('Escape')
  await expect(page.locator('.image-viewer')).toHaveCount(0)
  await expect(imgs).toHaveCount(2)
  await expect(thumbnail).toBeFocused()
  expect(await page.evaluate(() => (window as any).imageReads)).toHaveLength(2)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({
      id: 'q',
      type: 'item',
      kind: 'userMessage',
      turnId: 't2',
      text: '附图',
      images: [{ id: 'first', name: 'upload.png' }],
    })
    emit({
      id: 'gone',
      type: 'item',
      kind: 'imageView',
      turnId: 't2',
      text: '',
      images: [{ id: 'gone', name: 'removed.png' }],
    })
  })
  await expect(page.locator('.pt-question-images canvas:not([hidden])')).toBeVisible()
  await page.getByRole('button', { name: '已查看 1 张图像' }).click()
  await expect(page.getByText('原图不可用', { exact: true })).toBeVisible()
  await expect(page.locator('.thread-main textarea')).toBeEnabled()
  await page.locator('.pt-question-images canvas:not([hidden])').click()
  await expect(viewer.locator('img')).toBeVisible()
  await page.keyboard.press('Escape')
  await imgs.first().click()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({ type: 'item', id: 'answer', kind: 'agentMessage', turnId: 't1', text: '已经看完。' })
    emit({ type: 'item', id: 'end', kind: 'turnEnd', turnId: 't1', status: 'completed', text: '' })
  })
  await expect(page.locator('.thread-main article')).toHaveText('已经看完。')
  await expect(viewer.locator('img')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(viewer).toContainText('second.png')
  await page.keyboard.press('Escape')
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  await expect(page.getByLabel('侧聊消息')).toBeEnabled()
  await page.getByLabel('侧聊消息').fill('侧边图片')
  await page.getByLabel('发送侧聊').click()
  await expect(page.locator('.thread-companion article')).toBeVisible()
  await page.evaluate(() => {
    const w = window as any
    w.pictures.side = w.pictures.first
    w.pictures.worker = w.pictures.first
    w.emitChat({
      type: 'item',
      id: 'side',
      kind: 'imageView',
      turnId: 's1',
      side: true,
      target: 's1',
      text: '',
      images: [{ id: 'side', name: 'side.png' }],
    })
  })
  const right = page.locator('.thread-companion:visible')
  await right.getByRole('button', { name: '已查看 1 张图像' }).click()
  await right.getByLabel('预览 side.png').click()
  await expect(viewer).toContainText('side.png')
  await page.keyboard.press('Escape')
  await page.getByLabel('收起侧聊').click()
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'summary',
      id: 'agent',
      name: 'Orion',
      entries: [
        {
          id: 'worker',
          kind: 'imageView',
          turnId: 'a1',
          text: '',
          images: [{ id: 'worker', name: 'worker.png' }],
        },
      ],
    }),
  )
  await right.getByRole('button', { name: '已查看 1 张图像' }).click()
  await right.getByLabel('预览 worker.png').click()
  await expect(viewer).toContainText('worker.png')
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-main')).not.toContainText('worker.png')
  // IntersectionObserver can request the two visible thumbnails in either
  // order. Their displayed positions and the viewer order must still match.
  const reads = await page.evaluate(() => (window as any).imageReads as string[])
  expect(reads.slice(0, 2).sort()).toEqual(['first', 'second'])
  expect(reads.slice(2)).toEqual(['gone', 'side', 'worker'])
})

test('a completed image-only process has one disclosure and no zero-second wrapper', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await expect(page.locator('.thread-main textarea')).toBeEnabled()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    for (const id of ['first', 'second'])
      emit({
        type: 'item',
        id,
        turnId: 't1',
        kind: 'imageView',
        images: [{ id, name: id + '.png' }],
        text: '',
      })
    emit({ type: 'item', id: 'answer', turnId: 't1', kind: 'agentMessage', text: '核对完成' })
    emit({
      type: 'item',
      id: 'e',
      turnId: 't1',
      kind: 'turnEnd',
      status: 'completed',
      durationMs: 4,
      text: '',
    })
  })
  await expect(page.locator('.pt-fold button')).toHaveCount(1)
  await expect(page.getByRole('button', { name: '已查看 2 张图像' })).toBeVisible()
  await expect(page.locator('.thread-main')).not.toContainText('用时 0秒')
})

test('ACP only offers images when advertised, keeps unsupported files out and groups replay', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.evaluate(() => {
    ;(window as any).agents = [
      { kind: 'opencode', name: 'OpenCode', version: '2.6.7', path: '/opt/opencode', problem: '' },
    ]
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').first().click()
  await startChat(page)
  const main = page.locator('.thread-main')
  await expect(main.locator('textarea')).toBeEnabled()
  await expect(main.locator('input[type=file]')).toHaveCount(0)
  await main.getByLabel('添加附件').click()
  await expect(page.locator('.pt-add-menu button')).toHaveText(['引用文件'])
  await page.keyboard.press('Escape')
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  await page.evaluate((data) => {
    const w = window as any
    w.pictures = { u1: data, u2: data }
    w.emitChat({ type: 'loaded', imageInput: true })
    w.emitChat({ type: 'delta', kind: 'userMessage', id: 'one', text: '分析这两张图' })
    for (const id of ['u1', 'u2'])
      w.emitChat({
        type: 'delta',
        kind: 'userMessage',
        id: 'one',
        text: '',
        images: [{ id, name: id + '.png' }],
      })
  }, data)
  await expect(main.locator('.pt-question-images')).toHaveCount(1)
  await expect(main.locator('.pt-question-images canvas:not([hidden])')).toHaveCount(2)
  await expect(main.locator('.thread-question')).toHaveText('分析这两张图')
  const picker = main.locator('input[type=file]')
  await expect(picker).toHaveAttribute('accept', /image\/png/)
  await picker.setInputFiles({
    name: 'ignored.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello'),
  })
  await expect(main).toContainText('仅支持图片附件')
  await expect(page.locator('.compose-files')).toHaveCount(0)
  await picker.setInputFiles({
    name: 'one.png',
    mimeType: 'image/png',
    buffer: Buffer.from(data, 'base64'),
  })
  await main.locator('.compose-files img').click()
  await expect(page.locator('.image-viewer')).toContainText('one.png')
  await page.keyboard.press('Escape')
  await main.locator('.thread-send').click()
  await expect(page.locator('.compose-files')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).attachments.length)).toBe(1)
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).inputs?.filter((m: any) => m.op === 'send' && m.files?.length === 1).length,
      ),
    )
    .toBe(1)
})

test('slash palette is anchored, fuzzy, keyboard friendly and respects text composition', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  const input = page.locator('.thread-main textarea')
  const list = page.getByRole('listbox', { name: '指令' })
  const selected = () => list.locator('[aria-selected=true]')
  const y = await input.boundingBox()
  await input.fill('/')
  await expect(list.getByRole('option')).toHaveCount(5)
  await expect(selected()).toContainText('/side')
  await input.press('ArrowUp')
  await expect(selected()).toContainText('/quick-notes')
  await input.press('ArrowDown')
  await expect(selected()).toContainText('新建侧边聊天')
  await expect(input).toHaveValue('/')
  await input.fill('/drv')
  await expect(selected()).toContainText('检查今天的改动')
  await input.press('Tab')
  await expect(input).toHaveValue('')
  await expect(page.getByLabel('移除 Daily review')).toBeVisible()
  await input.fill('/')
  await input.press('ArrowDown')
  await input.press('ArrowDown')
  await expect(selected()).toContainText('daily-review')
  await page.waitForTimeout(190)
  const r = await list.boundingBox()
  expect(Math.abs(y!.y - (await input.boundingBox())!.y)).toBeLessThan(1)
  expect(r!.y + r!.height).toBeLessThan(y!.y)
  const columns = await list
    .locator('small')
    .evaluateAll((items) => items.map((el) => el.getBoundingClientRect().x))
  expect(Math.max(...columns) - Math.min(...columns)).toBeLessThan(1)
  expect(columns[0] - r!.x).toBeLessThan(205)
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit')
    await page.screenshot({ path: process.env.PT_REVIEW + '/commands.png' })
  await input.press('Escape')
  await expect(list).toHaveCount(0)
  await expect(input).toHaveValue('/')
  await input.fill('/预览')
  await expect(selected()).toContainText('deploy-preview')
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await expect(input).toHaveValue('/预览')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(page.getByLabel('移除 deploy-preview')).toBeVisible()
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'send').length),
  ).toBe(0)
  await input.fill('/side')
  await input.press('Enter')
  await expect(page.getByLabel('侧聊消息', { exact: true })).toBeVisible()
})

test('narrow approval deck preserves draft, command visibility and request identity', async ({
  page,
}) => {
  await page.setViewportSize({ width: 780, height: 690 })
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    const text = 'command -v pt && pt list || echo "pt not available"'
    emit({ type: 'item', id: 'tool1', kind: 'commandExecution', status: 'inProgress', text })
    emit({
      type: 'approval',
      toolId: 'tool1',
      id: 0,
      title: '执行命令',
      cwd: null,
      text,
      choices: [
        { allow: true, index: 0, label: '允许一次', primary: true },
        { allow: false, index: 1, label: '拒绝一次' },
      ],
    })
  })
  const panel = page.locator('.thread-approval:visible')
  const shot = async (name: string) => {
    if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
      await page.mouse.move(80, 80)
      await page.waitForTimeout(220)
      await panel.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
    }
  }
  await expect(panel).toHaveCount(1)
  await expect(panel.locator('pre')).toContainText('command -v pt')
  await expect(page.locator('[data-message=tool1]')).toHaveCount(0)
  await shot('narrow')
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({
      type: 'approval',
      id: 'form',
      text: '',
      title: '需要你的回答',
      questions: [{ id: 'a', question: '保存在哪个目录？' }],
    })
    emit({
      type: 'approval',
      id: 2,
      text: '',
      title: '修改文件',
      changes: [{ path: 'src/index.ts', diff: '@@\n-old\n+new\n+added' }],
    })
    emit({
      type: 'approval',
      id: 3,
      title: '访问网络',
      networkHost: 'example.org',
      text: 'curl https://example.org\n'.repeat(8),
    })
  })
  const next = panel.getByLabel('下一条请求')
  await next.click()
  await panel.locator('input').fill('workspace')
  await shot('form')
  await next.click()
  await panel.locator('summary').click()
  await expect(panel.locator('summary')).toContainText('+2')
  await shot('diff')
  await next.click()
  await panel.getByText('展开', { exact: true }).click()
  await expect(panel.getByText('收起', { exact: true })).toBeVisible()
  await shot('network')
  await panel.getByLabel('上一条请求').click()
  await panel.getByLabel('上一条请求').click()
  await expect(panel.locator('input')).toHaveValue('workspace')
  await panel.getByLabel('上一条请求').click()
  await panel.getByText('拒绝一次', { exact: true }).click()
  await expect(page.locator('[data-message=tool1]')).toHaveCount(1)
  await expect(panel.locator('input')).toHaveValue('workspace')
})

test('only explicit plan execution switches mode before delivery and preserves draft', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  const input = page.locator('.thread-main textarea')
  await input.fill('保留草稿')
  await page.evaluate(() => {
    const emit = (window as any).emitChat,
      turnId = 'test-plan'
    emit({ type: 'permission', mode: 'plan', confirmed: true })
    emit({ type: 'working', turnId })
    emit({ type: 'item', id: 'proposal', kind: 'plan', turnId, text: '检查日志，修复问题' })
    emit({ type: 'item', id: 'end', kind: 'turnEnd', turnId, text: '', status: 'completed' })
    emit({ type: 'done', turnId, status: 'completed' })
  })
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await page.waitForTimeout(240)
    await page.locator('.plan-confirm').screenshot({ path: process.env.PT_REVIEW + '/plan.png' })
  }
  await page.locator('.plan-confirm button[data-primary]').click()
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).inputs
          .filter((m: any) => m.op === 'send' || m.op === 'configure')
          .map((m: any) => m.value || m.text),
      ),
    )
    .toEqual(['default', '按照上述计划执行。'])
  await expect(input).toHaveValue('保留草稿')
})
