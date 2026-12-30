;(async () => {
  const host = '__QA_HOST__'
  const mode = '__QA_MODE__'
  const kind = {
    draft: 'Codex',
    side: 'Codex',
    codex: 'Codex',
    files: 'Codex',
    antigravity: 'Antigravity',
    qoder: 'Qoder',
  }[mode]
  const invoke = window.__TAURI_INTERNALS__.invoke
  const emit = (payload) => invoke('plugin:event|emit', { event: 'panetide-live-qa', payload })
  const receipts = []
  const cb = window.__TAURI_INTERNALS__.transformCallback((evt) => {
    if (evt.payload.saved && evt.payload.tool === 'terminal_connect') receipts.push(evt.payload)
  })
  await invoke('plugin:event|listen', {
    event: 'panetide-receipt',
    target: { kind: 'Any' },
    handler: cb,
  })
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const q = (s) => document.querySelector(s)
  const all = (s) => [...document.querySelectorAll(s)]
  const frame = requestAnimationFrame.bind(window)
  const cancel = cancelAnimationFrame.bind(window)
  window.requestAnimationFrame = (fn) =>
    document.hidden ? -setTimeout(() => fn(performance.now()), 18) : frame(fn)
  window.cancelAnimationFrame = (id) => (id < 0 ? clearTimeout(-id) : cancel(id))
  const until = async (fn, what, ms = 18000) => {
    const stop = Date.now() + ms
    while (Date.now() < stop) {
      const el = fn()
      if (el) return el
      await wait(140)
    }
    throw Error(what)
  }
  const click = async (s) => (await until(() => q(s) && !q(s).disabled && q(s), s)).click()
  const shot = async (name) => {
    await wait(300)
    for (const a of document.getAnimations())
      if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish()
    await wait(140)
    await emit('shot:' + mode + '-' + name)
    await wait(470)
  }
  const openMenu = (el) =>
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
      }),
    )
  const esc = () =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
  const input = (field, value) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const checkModels = async (scope) => {
    const editor = q(scope)
    const button = editor.querySelector('button.model-trigger')
    await emit(
      'controls ' +
        [...editor.querySelectorAll('.permission-button,.mode-button,.model-trigger')]
          .map((b) => b.getAttribute('aria-label') + ' ' + b.textContent)
          .join(' / '),
    )
    if (!button || button.disabled) return false
    button.click()
    await until(() => q('.model-flyout, .pt-agent-options'), 'model popover')
    await shot('settings')
    if (q('button.model-name')) {
      await click('button.model-name')
      await until(() => q('.model-options .model-option'), 'model choices')
      await emit('models ' + all('.model-options .model-option').length)
      await shot('models')
    }
    esc()
    await wait(240)
    if (button.getAttribute('aria-expanded') === 'true') button.click()
    await until(() => button.getAttribute('aria-expanded') !== 'true', 'close popover')
    return true
  }
  const remove = async () => {
    const row = q('[data-chat]')
    if (!row) return
    if (all('[data-chat]').length !== 1) throw Error('unexpected multiple conversations')
    if (kind !== 'Codex') {
      await emit('check-mapping')
      await wait(1200)
    }
    const box = row.getBoundingClientRect()
    row.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: box.left + 9,
        clientY: box.top + 8,
      }),
    )
    const del = await until(
      () => all('[role=menuitem]').find((b) => b.textContent.trim() === '删除'),
      'delete menu',
    )
    del.click()
    await until(() => q('.dialog.delete'), 'delete prompt')
    if (['Codex', 'Qoder', 'Antigravity'].includes(kind)) {
      const checkbox = await until(() => q('.delete-native input'), 'native delete option')
      if (!checkbox.checked) checkbox.click()
      await until(
        () => q('.dialog.delete .destructive')?.textContent.includes('永久删除'),
        'delete scope',
      )
    }
    await shot('delete')
    await click('.dialog.delete .destructive')
    await until(() => !q('[data-chat],.dialog.delete'), 'delete result', 55000)
    await emit('removed test conversation')
  }
  try {
    await until(() => q('.welcome-add'), 'startup')
    const caps = await invoke('plugin_inventory', { action: 'install', plugin: 'terminal' })
    if (!caps.installed.terminal?.terminalEnabled) throw Error('terminal availability')
    await invoke('plugin_inventory', {
      action: 'configure',
      plugin: 'terminal',
      options: { ...caps.installed.terminal, terminalPolicy: 'ask' },
    })
    await emit('terminal plugin ready')
    await click('.welcome-add')
    await until(() => q('.login-box'), 'login form')
    const quick = () => all('.quick-host').find((b) => b.querySelector('b')?.textContent === host)
    if (!quick() && q('.host-form .server-heading button'))
      await click('.host-form .server-heading button')
    const alias = await until(quick, 'SSH alias')
    alias.click()
    const program = await until(
      () => all('.agent-list button').find((el) => el.querySelector('b')?.textContent === kind),
      'SSH program listing',
      45000,
    )
    await emit(
      'programs ' +
        all('.agent-list button')
          .map((b) => b.querySelector('b').textContent + ' ' + (b.disabled ? 'unavailable' : 'ready'))
          .join(', '),
    )
    await shot('agents')
    const starts = all('.agent-list button b').map((b) => b.getBoundingClientRect().left)
    if (Math.max(...starts) - Math.min(...starts) > 1) throw Error('misaligned agent rows')
    if (program.disabled) throw Error('program unavailable')
    program.click()
    await wait(80)
    await click('.agent-picker .submit')
    await until(() => q('.empty h1') && !q('.login-box'), 'server session', 50000)
    if (q('[data-chat]')) throw Error('nonempty QA profile')
    openMenu(q('.choose-agent'))
    const option = await until(
      () =>
        all('.agent-options [role=group] [role=menuitem]').find((el) => el.textContent.includes(kind)),
      'new chat menu',
    )
    await shot('new')
    option.click()
    await until(() => q('.new-chat textarea:enabled'), 'empty draft')
    await wait(1200)
    if (q('[data-chat]')) throw Error('draft created a conversation')
    await shot('draft')
    const models = await checkModels('.new-chat')
    if (mode === 'draft' && !models) throw Error('no models for Codex')
    const permission = q('.new-chat button.permission-button')
    if (permission && !permission.disabled) {
      permission.click()
      await until(() => q('.pt-policy'), 'permission choices')
      await shot('policy')
      esc()
      await until(() => permission.getAttribute('aria-expanded') !== 'true', 'close policy')
    }
    if (mode !== 'draft') {
      const field = q('.new-chat textarea')
      const side = mode === 'side'
      const files = mode === 'files' || side
      const panel = side ? '.thread-companion' : '.thread-main'
      const remote = "pt @PT-Lab 'printf PT_MAC_%s LINK'"
      const fixture = __QA_FILE__
      const download = 'pt cp @PT-Lab:' + fixture + ' ./received.txt'
      const commands = files ? [download, 'cat ./received.txt'] : ['pwd && pt list', remote]
      const request =
        '这是隔离的联通测试，请分别逐条执行以下命令，确保真实返回。本机和服务器均为本次测试所用。若沙箱阻止连接，请就原命令请求单次批准。除下列命令不要访问任何文件或网络。' +
        (files
          ? '请在最终回复中附上 [文件](received.txt:1) 和文件里的一行文字。'
          : '最后仅报告末条命令的准确标准输出。') +
        '\n' +
        commands.join('\n')
      input(
        field,
        side ? '这是隔离的界面验收。只回复 PT_SIDE_PARENT，不要访问文件或调用工具。' : request,
      )
      await click('.new-chat .thread-send')
      await until(() => q('[data-chat]'), 'create test conversation', 38000)
      await emit('sent first message')
      await shot('working')
      if (side) {
        await until(
          () =>
            q('.thread-main .pt-response')?.textContent.includes('PT_SIDE_PARENT') &&
            !q('.thread-main [aria-label="停止"]') &&
            !q('.pt-work'),
          'main chat reply',
          130000,
        )
        await wait(500)
        input(q('.thread-main textarea'), '待发送的主聊天草稿')
        await click('[aria-label="对话面板"]')
        const add = await until(
          () =>
            all('button').find(
              (b) =>
                b.getAttribute('aria-label') === '新建侧边聊天' ||
                b.textContent.trim() === '新建侧边聊天',
            ),
          'new side',
        )
        add.click()
        const other = await until(() => q('.thread-companion textarea:enabled'), 'side draft')
        await shot('empty')
        input(other, '验证文件传输和远程预览\n' + request)
        await click('[aria-label="发送侧聊"]')
        await emit('sent to companion only')
        await shot('companion')
      }
      const end = Date.now() + 270000
      let approvals = 0,
        local = 0,
        progress = Date.now()
      while (Date.now() < end) {
        if (q('.pt-empty-error')) throw Error('Agent did not open')
        const a = q('.dialog.approval')
        const t = q('.thread-approval')
        if (!a && !t && Date.now() - progress > 25000) {
          progress = Date.now()
          await shot('progress')
          await emit('still active=' + !!q('.pt-work'))
        }
        if (a || t) {
          await shot('approve' + ++approvals)
          const command = (a?.querySelector('pre') || t?.querySelector('pre'))?.textContent.trim()
          if (approvals > 5) throw Error('repeated approvals')
          const expected = files
            ? [...commands, 'cat received.txt', download.replace('./', '')]
            : ['pwd && pt list', 'pwd; pt list', 'pwd', 'pt list', remote, remote.replaceAll("'", '"')]
          const allowed = expected.flatMap((cmd) => [
            cmd,
            ...['bash', 'sh', 'zsh'].flatMap((shell) =>
              ['-c', '-lc'].flatMap((opt) => [
                '/bin/' + shell + ' ' + opt + " '" + cmd.replaceAll("'", "'\\''") + "'",
                '/bin/' + shell + ' ' + opt + " '" + cmd.replaceAll("'", "'\"'\"'") + "'",
                '/bin/' + shell + ' ' + opt + ' "' + cmd + '"',
              ]),
            ),
          ])
          const safe = a
            ? files
              ? command === fixture && !!a.querySelector('details')
              : command === 'printf PT_MAC_%s LINK'
            : allowed.includes(command)
          if (a) local++
          const ok =
            a?.querySelector('.primary') ||
            [...t.querySelectorAll('.pt-decisions button')].find((b) => b.textContent === '允许一次')
          if (!ok || !safe) {
            await emit(
              'unexpected approval ' + (a ? 'device' : 'agent') + ' length=' + (command || '').length,
            )
            throw Error('manual review required')
          }
          ok.click()
          await wait(1000)
        }
        if (
          q(panel + ' .pt-response') &&
          !q(panel + ' [aria-label^="停止"]') &&
          !q(panel + ' .pt-work') &&
          !a &&
          !t &&
          (!side || q(panel)?.textContent.includes('PT-FILE-731'))
        )
          break
        await wait(250)
      }
      await wait(1300)
      await shot('done')
      if (!models) await checkModels('.thread-main')
      const control = q('.thread-main .permission-button:enabled')
      if (control) {
        control.click()
        await until(() => q('.pt-policy'), 'live permission choices')
        await shot('live-policy')
        control.click()
      }
      const done = all(panel + ' .pt-response')
        .map((el) => el.textContent)
        .join(' ')
      const proof = files ? 'PT-FILE-731' : 'PT_MAC_LINK'
      await emit(
        'finished answer=' +
          !!done +
          ' proof=' +
          done.includes(proof) +
          ' approvals=' +
          approvals +
          ' local=' +
          local +
          ' receipts=' +
          receipts.length,
      )
      if (files) {
        const link = await until(() => q(panel + ' .pt-path'), 'file token')
        const box = link.getBoundingClientRect()
        link.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: box.left + 5,
            clientY: box.top + 4,
          }),
        )
        const item = await until(
          () => all('[role=menuitem]').find((b) => b.textContent.includes('快速查看')),
          'preview item',
        )
        await shot('file-menu')
        item.click()
        await until(() => q('.document-preview pre')?.textContent.includes(proof), 'remote preview')
        await shot('preview')
        esc()
        await wait(440)
      }
      if (side) {
        if (!q('.pt-tab')?.textContent.includes('验证文件传输'))
          throw Error('unexpected companion title')
        if (
          q('.thread-main textarea')?.value !== '待发送的主聊天草稿' ||
          q('.thread-main .pt-response')?.textContent.includes(proof)
        )
          throw Error('main draft isolation')
        if (all('[data-chat]').length !== 1) throw Error('unexpected main conversation')
        await emit('companion result, file identity and main draft verified')
      }
      await remove()
      if (!done || !local || !receipts.length || !done.includes(proof))
        throw Error('no verified loopback')
    }
    await invoke('plugin_inventory', { action: 'uninstall', plugin: 'terminal' })
    await emit('ok')
  } catch (e) {
    await shot('error').catch(() => {})
    if (q('.dialog.approval')) q('.dialog.approval .secondary')?.click()
    q('.thread-companion [aria-label^="停止"]')?.click()
    if (q('.thread-main [aria-label="停止"]')) q('.thread-main [aria-label="停止"]').click()
    if (!q('.dialog.delete') && q('[data-chat]')) {
      await wait(2300)
      await remove().catch(() => emit('test session needs controlled cleanup'))
    }
    await emit('error ' + String(e).slice(0, 125))
  }
})()
