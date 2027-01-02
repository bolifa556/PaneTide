// Translate only settings advertised by this Codex installation. Keep policy
// details on the host and never accept a profile or mode outside its allowlist.
const builtins = new Map([
  [':read-only', 'read'],
  [':workspace', 'workspace'],
  [':danger-full-access', 'full'],
])
const allowed = (values, key) => !Array.isArray(values) || values.includes(key)
const automatic = (v) => v === 'auto_review' || v === 'guardian_subagent'
function accessLabel(result) {
  const id = result.activePermissionProfile?.id
  if (id && !id.startsWith(':')) return 'profile:' + id
  const sandbox = (result.sandboxPolicy || result.sandbox)?.type
  if (id === ':read-only' || sandbox === 'readOnly') return 'read'
  if (id === ':danger-full-access' || sandbox === 'dangerFullAccess') return 'full'
  if (id === ':workspace' || sandbox === 'workspaceWrite')
    return automatic(result.approvalsReviewer) ? 'auto' : 'workspace'
}
async function discover(call, cwd) {
  const profiles = new Map()
  async function list() {
    let cursor
    do {
      const page = await call('permissionProfile/list', { cwd, limit: 100, cursor })
      for (const row of page.data) {
        const id = row.id
        if (!row.allowed || typeof id !== 'string' || !id || id.length > 160) continue
        profiles.set(builtins.get(id) || 'profile:' + id, id)
      }
      if (page.nextCursor === cursor) break
      cursor = page.nextCursor
    } while (cursor && profiles.size < 200)
  }
  const [, rules, modes, features] = await Promise.all([
    list().catch(() => profiles.clear()),
    call('configRequirements/read', {})
      .then((v) => v.requirements || {})
      .catch(() => null),
    call('collaborationMode/list', {})
      .then(({ data }) =>
        data
          .filter((m) => m.mode && typeof m.mode === 'string' && typeof m.name === 'string')
          .map((m) => ({ value: m.mode, label: m.name })),
      )
      .catch(() => []),
    call('experimentalFeature/list', { limit: 500 })
      .then((v) => new Set((v.data || []).filter((f) => f.enabled === true).map((f) => f.name)))
      .catch(() => new Set()),
  ])
  return { profiles, rules, modes, features }
}
function settings({ profiles, rules, modes }, state) {
  const access = accessLabel(state)
  const mode = state.collaborationMode?.mode
  const currentModel = state.model
  const currentEffort = state.effort ?? state.reasoningEffort ?? null
  const effective = new Map()
  const reviewers = rules?.allowedApprovalsReviewers
  const canReview = rules && (!!state.approvalsReviewer || state.supportsReviewer === true)
  const requireAuto = rules?.autoReview?.requiredOnModels?.includes(state.model)
  for (const [key, id] of profiles) {
    if (rules?.allowedPermissionProfiles?.[id] === false) continue
    const policy = key === 'full' ? 'never' : 'on-request'
    if (builtins.has(id) && !allowed(rules?.allowedApprovalPolicies, policy)) continue
    const fields = { permissions: id, ...(builtins.has(id) && { approvalPolicy: policy }) }
    if (key !== 'workspace') {
      effective.set(key, fields)
      continue
    }
    if (!requireAuto && allowed(reviewers, 'user') && (canReview || !automatic(state.approvalsReviewer)))
      effective.set(key, { ...fields, ...(canReview && { approvalsReviewer: 'user' }) })
    if (canReview && (allowed(reviewers, 'auto_review') || reviewers?.includes('guardian_subagent')))
      effective.set('auto', { ...fields, approvalsReviewer: 'auto_review' })
  }
  return {
    describe() {
      return {
        access,
        profiles: [...effective.keys()],
        modes,
        mode,
      }
    },
    fields(access, mode, { model, effort } = {}) {
      if (access && !effective.has(access)) throw Error('permission')
      const fields = { ...effective.get(access) }
      if (mode) {
        if (!modes.some((m) => m.value === mode) || !(model || currentModel)) throw Error('mode')
        fields.collaborationMode = {
          mode,
          settings: {
            model: model || currentModel,
            reasoning_effort: model ? effort || null : currentEffort,
            developer_instructions: null,
          },
        }
      }
      return fields
    },
  }
}
async function modelsForAccount(call) {
  // This is a read-only list of what the current provider actually offers.
  const models = []
  let cursor = null
  do {
    const result = await call('model/list', { cursor, limit: 100, includeHidden: false })
    for (const m of result.data) {
      if (m.hidden) continue
      models.push({
        id: m.model,
        name: m.displayName || m.model,
        description: m.description ?? '',
        efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort),
        defaultEffort: m.defaultReasoningEffort ?? '',
        speeds: (m.serviceTiers || []).map((t) => ({ id: t.id, name: t.name })),
        images: m.inputModalities?.includes('image'),
      })
    }
    cursor = result.nextCursor
  } while (cursor && models.length < 500)
  return models
}
module.exports = { accessLabel, discover, settings, modelsForAccount }
