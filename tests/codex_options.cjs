const assert = require('node:assert/strict')
const { settings, discover } = require('../src-tauri/src/codex-settings.cjs')
const skillIndex = require('../src-tauri/src/codex-skills.cjs')
const menuForDraft = require('../src-tauri/src/codex-menu.cjs')
async function verify() {
  const reads = []
  const preview = await menuForDraft(
    async (method, args) => {
      reads.push(method)
      switch (method) {
        case 'permissionProfile/list':
          return {
            data: [
              { id: ':read-only', allowed: true },
              { id: ':workspace', allowed: true },
              { id: ':danger-full-access', allowed: false },
            ],
          }
        case 'configRequirements/read':
          return { requirements: null }
        case 'config/read':
          return { config: { approvals_reviewer: null, private: 'do not forward' } }
        case 'collaborationMode/list':
          return {
            data: [
              { mode: 'default', name: 'Default' },
              { mode: 'plan', name: 'Plan' },
            ],
          }
        case 'experimentalFeature/list':
          return { data: [{ name: 'goals', enabled: true }] }
        case 'skills/list':
          assert.deepEqual(args.cwds, ['/workspace'])
          return { data: [{ skills: [{ name: 'verify', enabled: true, path: '/separate/skill.md' }] }] }
        default:
          throw Error('unexpected request ' + method)
      }
    },
    '/workspace',
    false,
  )
  assert.equal(reads.length, 6)
  assert.equal(preview.caps.goal, true)
  assert.deepEqual(preview.settings.profiles, ['read', 'workspace', 'auto'])
  assert.deepEqual(
    preview.settings.modes.map((m) => m.value),
    ['default', 'plan'],
  )
  assert.deepEqual(preview.commands, ['verify'])
  assert.doesNotMatch(JSON.stringify(preview), /do not forward|separate/)
  console.log('PASS Codex draft settings without conversation, turn, login, or duplicate model read')
  const config = await discover(async (method) => {
    switch (method) {
      case 'permissionProfile/list':
        return {
          data: [':workspace', ':read-only', ':danger-full-access'].map((id) => ({ id, allowed: true })),
        }
      case 'configRequirements/read':
        return {
          requirements: {
            allowedApprovalsReviewers: ['user'],
            allowedApprovalPolicies: ['on-request'],
            allowedPermissionProfiles: { ':read-only': false },
          },
        }
      case 'collaborationMode/list':
        return { data: [{ name: 'Plan', mode: 'plan' }] }
    }
  }, '/test')
  const restricted = settings(config, {
    model: 'x',
    approvalsReviewer: 'user',
    approvalPolicy: 'on-request',
  })
  assert.deepEqual(restricted.describe().profiles, ['workspace'])
  assert.throws(() => restricted.fields('full'))
  assert.throws(() => restricted.fields('auto'))
  assert.throws(() => restricted.fields(null, 'default'))
  assert.deepEqual(
    restricted.fields('workspace', 'plan', { model: 'y', effort: 'high' }).collaborationMode.settings,
    { model: 'y', reasoning_effort: 'high', developer_instructions: null },
  )
  let queries = 0
  const plugins = [
    { id: 'p', name: 'Docs' },
    { id: 'q', name: 'PDF' },
    { id: 'off', enabled: false },
    { id: 'offline', installed: false },
    { id: 'denied', availability: 'DISABLED_BY_ADMIN' },
  ].map((p) => ({ installed: true, enabled: true, ...p }))
  const index = skillIndex(async (method, p) => {
    queries++
    assert.deepEqual(p.cwds, ['/workspace'])
    if (method === 'plugin/installed') return { marketplaces: [{ plugins }] }
    if (method === 'skills/list')
      return {
        data: [
          {
            skills: [
              { enabled: true, name: 'alone', path: '/real/a' },
              { enabled: false, name: 'off', path: '/real/b' },
              ...plugins.map((p) => ({
                enabled: true,
                name: 'shared',
                path: '/real/' + p.id,
                pluginId: p.id,
              })),
            ],
          },
        ],
      }
    throw Error(method)
  }, '/workspace')
  const disabled = new Set(['q'])
  const menu = await index.list(disabled)
  assert.deepEqual(menu.commands, ['alone', 'shared'])
  assert.equal(menu.skills.length, 2)
  assert.equal(menu.skills[1].plugin, 'Docs')
  assert(!JSON.stringify(menu).includes('/real'))
  const input = await index.inputs(
    disabled,
    [{ name: 'shared', pluginId: 'p', path: '/fake' }],
    '$shared',
  )
  assert.deepEqual(input, [{ type: 'skill', name: 'shared', path: '/real/p' }])
  await assert.rejects(() => index.inputs(disabled, [{ name: 'shared', pluginId: 'q' }], ''))
  assert.equal((await index.list(new Set())).skills.length, 3)
  assert.equal(queries, 2)
  index.reset()
  plugins[0].enabled = false
  assert.deepEqual((await index.list(disabled)).commands, ['alone'])
  assert.equal(queries, 4)
  console.log('PASS restricted policies, model plus plan, plugin eligibility, names, hot invalidation')
}
verify().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
