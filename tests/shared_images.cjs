const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { strict: assert } = require('node:assert')
const writer = require('../src-tauri/src/images.cjs').writer
const home = process.env.HOME
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pt-img-')))
async function test() {
  process.env.HOME = root
  const chat = randomUUID()
  const folder = path.join(root, '.panetide/tmp/uploads', chat, '1'.repeat(32))
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = path.join(folder, 'upload.png')
  const pixels = Buffer.alloc(1183547)
  Buffer.from('89504e470d0a1a0a', 'hex').copy(pixels)
  fs.writeFileSync(file, pixels)
  const sent = []
  let body = ''
  const send = writer(
    {
      send: (s, flags, cb) => {
        assert(s.length <= 65536)
        body += s
        if (flags.fin) {
          sent.push(JSON.parse(body))
          body = ''
        }
        setImmediate(cb)
      },
      terminate: () => assert.fail('unexpected shutdown'),
    },
    chat,
  )
  const input = [
    { type: 'localImage', path: file },
    { type: 'text', text: '测试"\\\n' },
  ]
  await Promise.all([
    send({ id: 1, method: 'turn/start', params: { input, threadId: 'own' } }),
    send({ id: 2, method: 'turn/steer', params: { input } }),
    send('{"id":3}'),
  ])
  for (const m of sent.slice(0, 2)) {
    assert.equal(m.params.input[0].url, 'data:image/png;base64,' + pixels.toString('base64'))
    assert.deepEqual(m.params.input[1], input[1])
  }
  assert.deepEqual(
    sent.map((v) => v.id),
    [1, 2, 3],
  )
  const outside = path.join(root, 'unrelated.png')
  fs.writeFileSync(outside, pixels)
  const sym = path.join(folder, 'link.png')
  fs.symlinkSync(outside, sym)
  for (const p of [outside, sym]) {
    await assert.rejects(
      send({ method: 'turn/start', params: { input: [{ type: 'localImage', path: p }] } }),
    )
  }
  assert.equal(sent.length, 3)
  console.log('PASS bounded provider image upload, two turns, serialized approvals, path checks')
}
test()
  .finally(() => {
    process.env.HOME = home
    fs.rmSync(root, { recursive: true, force: true })
  })
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
