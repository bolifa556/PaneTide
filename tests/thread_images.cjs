const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const store = require('../src-tauri/src/images.cjs')
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
async function test() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-pictures-'))
  try {
    const name = path.join(dir, 'a.png'),
      link = path.join(dir, 'link.png')
    fs.writeFileSync(name, Buffer.from(png, 'base64'))
    fs.symlinkSync(name, link)
    let notify
    const calls = []
    let native = { url: 'data:image/png;base64,' + png }
    const cache = store(
      async (method, args) => {
        calls.push([method, args])
        return native
      },
      dir,
      (kind, v) => {
        assert.equal(kind, 'image')
        notify(v)
      },
    )
    function request(id) {
      return new Promise((resolve) => {
        notify = resolve
        cache.send({ request: 'fixture', id })
      })
    }
    const known = (p) => cache.known({ id: 'a', type: 'imageView', path: p }, 'main', 'turn')[0].id
    assert((await request(name)).failed)
    assert((await request(known(link))).failed)
    const id = known('a.png')
    assert.equal(known(name), id)
    const same = { type: 'imageView', id: 'a', path: name }
    assert.notEqual(cache.known(same, 'main', 'second')[0].id, id)
    assert.notEqual(cache.known(same, 'other', 'turn')[0].id, id)
    assert.equal((await request(id)).data, png)
    assert.equal(calls.length, 0)
    fs.writeFileSync(name, 'plain text')
    assert((await request(id)).failed)
    fs.unlinkSync(name)
    assert((await request(id)).failed)
    const ref = { turnId: 'turn', itemId: 'i', index: 3, sourceKey: 'k' }
    const item = { type: 'userMessage', id: 'i', content: [{ type: 'image', imageRef: ref }] }
    const picture = cache.known(item, 'side', 'turn')[0]
    assert.equal((await request(picture.id)).data, png)
    assert.deepEqual(calls, [['thread/images/read', { threadId: 'side', ...ref }]])
    assert.equal(cache.known(item, 'main', 'wrong-turn'), undefined)
    const big = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(110000, 34)])
    const readBlocks = (id, first) =>
      new Promise((resolve) => {
        const chunks = []
        notify = (packet) => {
          if (!packet.failed) {
            assert.equal(packet.mime, 'image/png')
            assert(packet.data.length <= 65536)
            chunks.push(Buffer.from(packet.data, 'base64'))
            if (chunks.length === 1) first?.()
          }
          if (packet.failed || packet.done) resolve({ chunks, failed: !!packet.failed })
        }
        cache.send({ request: 'chunks', id })
      })
    const local = cache.known(
      { id: 'upload', type: 'userMessage', content: [{ type: 'localImage', path: name }] },
      'main',
      'a',
    )[0]
    fs.writeFileSync(name, big)
    const localRead = await readBlocks(local.id)
    assert.equal(localRead.chunks.length, 3)
    assert.deepEqual(Buffer.concat(localRead.chunks), big)
    const lost = await readBlocks(local.id, () => fs.truncateSync(name, 0))
    assert(lost.failed)
    assert.equal(lost.chunks.length, 1)
    assert.equal(calls.length, 1, 'no native fallback once bytes have arrived')
    native = { result: big.toString('base64') }
    const restored = await readBlocks(local.id)
    assert.equal(restored.chunks.length, 3)
    assert.deepEqual(Buffer.concat(restored.chunks), big)
    native = { url: 'https://invalid.example/image.png' }
    assert((await request(picture.id)).failed)
    native = { result: png }
    const batch = cache.known(
      {
        type: 'userMessage',
        id: 'bulk',
        content: Array.from({ length: 50 }, () => ({ type: 'image' })),
      },
      'main',
      'bulk',
    )
    assert.equal(batch.length, 50)
    await new Promise((resolve, reject) => {
      const received = []
      notify = (packet) => {
        if (packet.failed) return reject(Error('unexpected rejection'))
        if (packet.done) received.push(packet.request)
        if (received.length === 49) {
          assert.deepEqual(received.slice(0, 2), ['img0', 'img49'])
          assert(!received.includes('img11'))
          resolve()
        }
      }
      for (const [i, pic] of batch.entries())
        cache.send({ id: pic.id, request: 'img' + i, priority: i === 49 })
      cache.send({ cancel: true, request: 'img11' })
    })
    console.log('50 simultaneous requests: 49 delivered, 1 cancelled, active preview prioritized')
    if (global.gc) {
      const size = 32 * 1024 * 1024
      fs.writeFileSync(name, Buffer.from(png, 'base64'))
      fs.truncateSync(name, size)
      global.gc()
      const start = process.memoryUsage().arrayBuffers
      let peak = 0,
        total = 0,
        count = 0
      await new Promise((resolve, reject) => {
        notify = (packet) => {
          if (packet.failed) return reject(Error('large image failed'))
          peak = Math.max(peak, process.memoryUsage().arrayBuffers - start)
          total += Buffer.byteLength(packet.data, 'base64')
          count++
          if (packet.done) resolve()
        }
        cache.send({ request: 'memory', id: local.id })
      })
      assert.equal(total, size)
      assert.equal(count, 683)
      assert(peak < 2 * 1024 * 1024)
      console.log('32 MiB local image, peak arrayBuffers delta in bytes', peak)
    }
    console.log(
      'Verified private references, 48 KiB file reads, truncation, native fallback and byte-exact reassembly',
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
test().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
