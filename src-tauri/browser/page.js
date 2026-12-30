// Executed by chrome.scripting in the extension's isolated world. No page
// script, arbitrary selector, storage value or form value is accepted as input.
export async function pageAction(request) {
  const { op, args, origin, expected } = request
  const wasStopped = () => globalThis.__paneStop === request.id
  if (wasStopped()) return { error: '操作已被停止' }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const clean = (text) =>
    String(text || '')
      .replace(/(?:bearer|password|cookie|token|验证码|密码|密钥)\s*[:=：]?\s*\S+/gi, '•••')
      .replace(/(?:https?:\/\/[^\s?#]+)[?#]\S+/gi, '[链接]')
      .replace(/\b(?:[0-9]{4,8}|[a-zA-Z0-9_+/=-]{40,})\b/g, '•••')
      .replace(/[\s\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
      .trim()
      .slice(0, 180)
  const visible = (el) => {
    if (!el.isConnected || el.closest('[hidden],[inert],[aria-hidden=true],script,style')) return false
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    const style = getComputedStyle(el)
    return style.visibility === 'visible' && Number(style.opacity) > 0
  }
  const blocked = (el) =>
    /(password|passcode|credit.?card|card.?number|\bcvv\b|cvc|one-time-code|otp|captcha|token|secret|credential|sign.?in|log.?in|密码|账户|口令|验证码|支付|银行卡|安全码|密钥)/i.test(
      [
        el.id,
        el.getAttribute('type'),
        el.getAttribute('name'),
        el.getAttribute('autocomplete'),
        el.getAttribute('aria-label'),
        el.getAttribute('placeholder'),
        el.labels?.[0]?.textContent,
      ].join(' '),
    )
  const guard = () => {
    if (location.origin !== origin || window !== window.top) return '页面已切换，请重新共享'
    const fence = document.querySelectorAll(
      'input[type=password],input[autocomplete=one-time-code],input[autocomplete^="cc-"],iframe[src*="captcha"],iframe[src*="challenges.cloudflare.com"],[data-sitekey],#challenge-form',
    )
    if (
      [...fence].some(visible) ||
      /verify (you are|you.re) human|checking your browser|just a moment\.{3}|too many requests|rate limit exceeded|sign in to continue|请求过于频繁|安全验证|人机验证|扫码登录|请完成验证|输入验证码/i.test(
        document.title + ' ' + (document.body?.innerText || '').slice(0, 1600),
      )
    )
      return '请在浏览器完成验证或等待网站恢复，然后重新读取。'
    return null
  }
  const reset = () => {
    const previous = globalThis.__paneDeviceSnapshot
    if (!previous) return
    previous.invalidate?.()
    clearTimeout(previous.upload?.timer)
    delete previous.upload
    previous.refs.clear()
    previous.lines = []
    delete globalThis.__paneDeviceSnapshot
  }
  const initialBlock = guard()
  if (initialBlock) {
    reset()
    return { handoff: true, error: initialBlock }
  }
  const state = (globalThis.__paneDeviceSnapshot ??= {
    doc: crypto.randomUUID(),
    serial: 0,
    refs: new Map(),
    lines: [],
    location: location.href,
  })
  if (state.location !== location.href) {
    state.invalidate?.()
    clearTimeout(state.upload?.timer)
    delete state.upload
    state.location = location.href
    state.doc = crypto.randomUUID()
    state.refs.clear()
    state.lines = []
  }
  if (expected && expected !== state.doc) return { error: '页面已变更，请重新读取' }
  const name = (el) =>
    clean(
      el.getAttribute('aria-label') ||
        el.labels?.[0]?.innerText ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        el.innerText ||
        el.getAttribute('alt'),
    )
  const role = (el) =>
    el.getAttribute('role') ||
    { A: 'link', BUTTON: 'button', TEXTAREA: 'textbox', INPUT: el.type, SELECT: 'select' }[el.tagName] ||
    el.tagName.toLowerCase()
  const interactive =
    'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=tab],[role=link],[role=menuitem],[role=checkbox],[role=option],[role=switch],[role=radio]'
  const upload = (el) => el.matches('input[type=file]:not([webkitdirectory])')
  const download = (el) =>
    el.matches('a[href][download]') && el.origin === origin && !el.username && !el.password && !el.target
  const forbidden = (el) =>
    blocked(el) ||
    (!upload(el) &&
      !download(el) &&
      el.matches(
        'input:not([type=text]):not([type=search]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])[type], [contenteditable], [download]',
      )) ||
    !!el.closest('[contenteditable=true],form:has(input[type=password])')
  const label = (el) => ((download(el) ? 'download' : role(el)) + ' ' + name(el)).trim()
  const fingerprint = (el) =>
    [
      label(el),
      el.getAttribute('href'),
      el.getAttribute('type'),
      el.getAttribute('name'),
      el.form?.action,
      el.getAttribute('download'),
      el.getAttribute('accept'),
      el.getAttribute('target'),
      el.disabled,
      el.getAttribute('aria-disabled'),
    ].join('|')
  const bad = '引用已失效，请重新读取网页'
  const ref = state.refs.get(args?.ref)
  const valid = () =>
    ref && visible(ref.el) && !forbidden(ref.el) && fingerprint(ref.el) === ref.fingerprint
  if (op === 'probe') {
    if (args.ref && !valid()) return { error: bad }
    if (request.action === 'browser_upload' && !upload(ref?.el || document.body))
      return { error: '请选择网页上的文件上传控件' }
    if (request.action === 'browser_download' && !download(ref?.el || document.body))
      return { error: '只允许站内明确的下载链接' }
    let pointer
    if(ref){
      const bounds=ref.el.getBoundingClientRect()
      const x=bounds.x+bounds.width/2, y=bounds.y+bounds.height/2
      if(x>=0&&y>=0&&x<innerWidth&&y<innerHeight&&ref.el.contains(document.elementFromPoint(x,y)))
        pointer=[x/innerWidth,y/innerHeight,innerWidth,innerHeight,scrollX,scrollY]
    }
    return {
      doc: state.doc,
      pointer,
      label: ref?.label,
      navigation: !!ref && ref.el.matches('a[href],[role=tab]') && !ref.el.hasAttribute('download'),
    }
  }
  if (op === 'browser_capture') {
    if (
      document.visibilityState !== 'visible' ||
      (request.preview && /(?:bearer|password|cookie|token|验证码|密码|密钥)\s*[:=：]\s*\S+|\bsk-[\w-]{15,}/i.test(document.body?.innerText||'')) ||
      document.querySelector(
        'iframe,video,canvas[data-private],input[type=password],input[autocomplete^="cc-"]',
      ) ||
      [...document.querySelectorAll('input,textarea,[contenteditable]')].some(
        (e) => visible(e) && (blocked(e) || e.value || e.isContentEditable),
      )
    )
      return { error: '仅支持当前可见且没有敏感表单或嵌入内容的标签页' }
    return { doc: state.doc, width: innerWidth, height: innerHeight,scrollX,scrollY }
  }
  // Reuse only an unchanged read of this page. Every request still passes
  // the live safety check, and actions always revalidate the target element.
  if (op === 'browser_read') {
    const offset = Math.min(3500, Math.max(0, Math.trunc(Number(args.offset) || 0)))
    if (state.cached?.offset === offset && state.cached.until > performance.now())
      return state.cached.reply
    state.invalidate?.()
    const reply = snapshot(offset)
    const events = new AbortController()
    const invalidate = () => {
      clearTimeout(timer)
      observer.disconnect()
      events.abort()
      delete state.cached
      delete state.invalidate
    }
    const observer = new MutationObserver(invalidate)
    const timer = setTimeout(invalidate, 4000)
    state.cached = { offset, reply, until: performance.now() + 4000 }
    state.invalidate = invalidate
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
    for (const event of [
      'scroll',
      'resize',
      'input',
      'change',
      'focusin',
      'pointerover',
      'visibilitychange',
      'transitionend',
      'animationend',
      'load',
    ]) {
      window.addEventListener(event, invalidate, { capture: true, passive: true, signal: events.signal })
    }
    return reply
  }
  state.invalidate?.()
  function snapshot(offset = 0, delta = false, query = '') {
    const lines = [],
      items = [],
      index = new Map()
    for (const [key, old] of state.refs)
      if (old.el.isConnected && old.fingerprint === fingerprint(old.el)) index.set(old.el, key)
    let seen = 0,
      more = false,
      scanned = 0
    const nodes = document.querySelectorAll(
      interactive + ',h1,h2,h3,h4,p,li,td,th,pre,code,summary,[role=heading],[role=status],[role=alert]',
    )
    for (const el of nodes) {
      if (++scanned > 3500) break
      if (!visible(el) || forbidden(el)) continue
      const action = el.matches(interactive)
      if (!action && el.querySelector('input,textarea,select,button,[contenteditable],' + interactive))
        continue
      const title = name(el)
      if (!title && !action) continue
      if (query && !title.toLocaleLowerCase().includes(query)) continue
      if (seen++ < offset) continue
      if (lines.length >= 60) {
        more = true
        break
      }
      if (action) {
        const key = index.get(el) || '@' + state.doc.slice(0, 6) + '.' + ++state.serial
        items.push([key, { el, label: label(el), fingerprint: fingerprint(el) }])
        const choices =
          el instanceof HTMLSelectElement
            ? Array.from(el.options)
                .slice(0, 20)
                .filter((o) => !o.disabled)
                .map((o) => clean(o.label))
                .join(' | ')
            : ''
        lines.push(
          key +
            ' ' +
            label(el) +
            (el.disabled ? ' [disabled]' : '') +
            (choices ? ' · ' + choices.slice(0, 320) : ''),
        )
      } else if (lines.at(-1) !== title) lines.push(title)
    }
    const diff = delta ? lines.filter((s) => !state.lines.includes(s)) : []
    const removed = delta ? state.lines.filter((s) => !lines.includes(s)).length : 0
    state.refs = new Map(items)
    state.lines = lines
    const body =
      delta && diff.length < 16
        ? (diff.join('\n') || '没有新增可见内容') + (removed ? '\n-' + removed : '')
        : lines.join('\n')
    return {
      doc: state.doc,
      text:
        clean(document.title) +
        ' · ' +
        origin +
        '\n' +
        body +
        (more ? '\n[next offset=' + (offset + lines.length) + ']' : ''),
    }
  }
  if (op === 'browser_find' || op === 'browser_wait') {
    const needle = String(args.text || '')
      .trim()
      .toLocaleLowerCase()
    if (!needle || needle.length > 140) return { error: '请输入要查找的简短可见文字' }
    const offset = Math.min(3500, Math.max(0, Math.trunc(Number(args.offset) || 0)))
    if (op === 'browser_find') return snapshot(offset, false, needle)
    const deadline = performance.now() + Math.min(8000, Math.max(0, Number(args.timeout ?? 5000)))
    for (;;) {
      if (wasStopped() || state.location !== location.href || (state.doc !== expected && expected))
        return { error: '任务停止或页面已变更，请重新读取' }
      const block = guard()
      if (block) return { handoff: true, error: block }
      const result = snapshot(0, false, needle)
      if (state.lines.length) return result
      const time = deadline - performance.now()
      if (!(time > 0)) return { error: '等待超时，尚未出现目标文字' }
      // Avoid continuous DOM reads on a page with no changes.
      await new Promise((resolve) => {
        let timer, settle
        const done = () => {
          clearTimeout(timer)
          clearTimeout(settle)
          observer.disconnect()
          resolve()
        }
        const observer = new MutationObserver(() => {
          settle ??= setTimeout(done, 100)
        })
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'hidden', 'style', 'aria-label'],
        })
        timer = setTimeout(done, Math.min(time, 1200))
      })
    }
  }
  if (op === 'browser_scroll') {
    if (!['up', 'down'].includes(args.direction)) return { error: '滚动方向应为 up 或 down' }
    window.scrollBy({ top: innerHeight * 0.8 * (args.direction === 'up' ? -1 : 1), behavior: 'instant' })
    await sleep(90)
    return guard() ? { handoff: true, error: guard() } : snapshot(0, true)
  }
  if (
    ![
      'browser_click',
      'browser_fill',
      'browser_hover',
      'browser_key',
      'browser_choose',
      'browser_upload',
      'browser_download',
    ].includes(op) ||
    !valid()
  )
    return { error: bad }
  const el = ref.el
  if (upload(el) !== (op === 'browser_upload') || download(el) !== (op === 'browser_download'))
    return { error: '文件操作需要单独确认' }
  if (
    op === 'browser_key' &&
    (!['Enter', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(
      args.key,
    ) ||
      !el.matches('textarea,input[type=text],input:not([type]),input[type=search],select,button'))
  )
    return { error: '请指定普通输入控件和支持的按键' }
  if (op === 'browser_choose' && (!(el instanceof HTMLSelectElement) || el.multiple))
    return { error: '请指定单选下拉框' }
  if (
    el.matches('a') &&
    (!/^https?:$/.test(el.protocol) || el.origin !== origin || el.target === '_blank')
  )
    return { error: '跨站或新标签链接需要单独打开并授权' }
  if (
    op === 'browser_fill' &&
    (!el.matches('textarea,input:not([type]),input[type=text],input[type=search]') ||
      el.readOnly ||
      args.text.length > 4096)
  )
    return { error: '只允许填写普通文本控件' }
  let box = el.getBoundingClientRect()
  if (box.top < 0 || box.bottom > innerHeight || box.left < 0 || box.right > innerWidth)
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
  let ready = false
  for (let i = 0; i < 14; i++) {
    await sleep(60)
    if (wasStopped() || !valid() || location.origin !== origin || state.location !== location.href)
      return { error: bad }
    const r = el.getBoundingClientRect(),
      under = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    if (
      !el.matches(':disabled,[aria-disabled=true]') &&
      el.contains(under) &&
      ['x', 'y', 'width', 'height'].every((k) => Math.abs(r[k] - box[k]) < 0.5)
    ) {
      ready = true
      break
    }
    box = r
  }
  if (!ready) return { error: '目标不可操作，可能被遮挡或仍在移动' }
  if (guard()) return { handoff: true, error: guard() }
  if (wasStopped()) return { error: '任务已停止' }
  if (op === 'browser_download') {
    if (!expected || !request.approved) return { error: '请先确认下载' }
    el.click()
    return { text: '下载请求已发送，请在浏览器确认结果，勿重复点击' }
  }
  if (op === 'browser_upload') {
    const packet = request.upload
    if (!packet || !expected || el.disabled || !request.approved)
      return { error: '请在本机选择一个文件' }
    const clear = () => {
      clearTimeout(state.upload?.timer)
      delete state.upload
    }
    if (packet.start) {
      clear()
      if (
        !packet.name ||
        /[\\/]/.test(packet.name) ||
        !Number.isSafeInteger(packet.size) ||
        packet.size < 0 ||
        packet.size > 64 * 1024 * 1024
      )
        return { error: '请直接在浏览器选择此文件' }
      state.upload = {
        id: packet.id,
        ref: args.ref,
        parts: [],
        size: packet.size,
        received: 0,
        name: packet.name,
      }
    }
    const data = state.upload
    if (!data || data.id !== packet.id || data.ref !== args.ref || data.received !== packet.offset)
      return { error: '上传目标已变更，未提交文件' }
    clearTimeout(data.timer)
    data.timer = setTimeout(clear, 30000)
    if (packet.abort) {
      clear()
      return { text: '已取消上传' }
    }
    const raw = atob(packet.content)
    if (data.received + raw.length > data.size) {
      clear()
      return { error: '文件大小已变化' }
    }
    const bytes = new Uint8Array(raw.length)
    for (let k = 0; k < raw.length; k++) bytes[k] = raw.charCodeAt(k)
    data.parts.push(new Blob([bytes]))
    data.received += raw.length
    if (!packet.done) return { text: '正在传输' }
    if (data.received !== data.size) {
      clear()
      return { error: '文件传输中断' }
    }
    const transfer = new DataTransfer()
    transfer.items.add(new File(data.parts, data.name))
    clear()
    el.files = transfer.files
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { text: '文件已交给网页，请确认上传状态，勿重复提交' }
  }
  if (op === 'browser_hover') {
    const pos = el.getBoundingClientRect()
    for (const type of ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'mousemove']) {
      const EventKind = type.startsWith('pointer') ? PointerEvent : MouseEvent
      el.dispatchEvent(
        new EventKind(type, {
          bubbles: !type.endsWith('enter'),
          clientX: pos.x + pos.width / 2,
          clientY: pos.y + pos.height / 2,
          view: window,
        }),
      )
    }
  } else if (op === 'browser_key') {
    el.focus()
    for (const type of ['keydown', 'keyup']) {
      if (!valid() || wasStopped() || guard()) break
      el.dispatchEvent(
        new KeyboardEvent(type, { key: args.key, code: args.key, bubbles: true, cancelable: true }),
      )
    }
  } else if (op === 'browser_choose') {
    const matches = Array.from(el.options).filter(
      (o) => !o.disabled && !o.parentElement.disabled && clean(o.label) === args.label,
    )
    if (matches.length !== 1) return { error: '未找到唯一的可用选项，请重新读取' }
    const item = matches[0]
    el.selectedIndex = item.index
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    if (!item.selected) return { error: '选项未生效，请检查页面，勿重复提交' }
  } else if (op === 'browser_click') el.click()
  else {
    const proto =
      el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, args.text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    if (el.value !== args.text) return { error: '页面没有接受输入，请人工检查，勿重复提交' }
  }
  await sleep(160)
  if (guard()) return { handoff: true, error: guard() }
  if (state.location !== location.href) {
    state.refs.clear()
    return { text: '页面已经跳转，请重新读取，勿重复操作' }
  }
  return snapshot(0, true)
}
