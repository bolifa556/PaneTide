// One lazy lookup per workspace lease. Only opaque names and labels cross
// the connection. The skill path is resolved on the Agent's own host.
module.exports = function skillIndex(call, cwd) {
  let lookup
  const key = ({ name, pluginId }) => JSON.stringify([pluginId || null, name])
  async function discover() {
    const cwds = [cwd]
    const { data } = await call('skills/list', { cwds, forceReload: false })
    const enabled = data.flatMap((row) => row.skills || []).filter((s) => s.enabled && s.name && s.path)
    const plugins = new Map()
    if (enabled.some((s) => s.pluginId)) {
      const installed = await call('plugin/installed', { cwds }).catch(() => null)
      for (const m of installed?.marketplaces || []) {
        for (const p of m.plugins || []) {
          if (
            p.id &&
            p.installed &&
            p.enabled &&
            !p.disabledReason &&
            (!p.availability || p.availability === 'AVAILABLE')
          )
            plugins.set(p.id, p)
        }
      }
    }
    const index = new Map()
    for (const s of enabled) {
      const plugin = plugins.get(s.pluginId)
      if (s.pluginId && !plugin) continue
      if (index.has(key(s))) continue
      index.set(key(s), {
        path: s.path,
        meta: {
          name: s.name,
          label: s.interface?.displayName || s.name,
          color: [s.interface?.brandColor, plugin?.interface?.brandColor].find((c) =>
            /^#[0-9a-f]{6}$/i.test(c),
          ),
          description: String(
            s.interface?.shortDescription || s.shortDescription || s.description || '',
          ).slice(0, 180),
          ...(plugin && {
            pluginId: plugin.id,
            plugin: plugin.interface?.displayName || plugin.name,
            pluginDescription: plugin.interface?.shortDescription?.slice(0, 180),
          }),
        },
      })
    }
    return index
  }
  async function all(disabled) {
    const pending = (lookup ??= discover())
    try {
      const rows = await pending
      if (lookup !== pending) return all(disabled)
      return [...rows.values()].filter((s) => !s.meta.pluginId || !disabled.has(s.meta.pluginId))
    } catch (e) {
      if (lookup === pending) lookup = undefined
      throw e
    }
  }
  return {
    reset() {
      lookup = undefined
    },
    async list(disabled) {
      const skills = (await all(disabled)).map((s) => s.meta)
      return {
        skills,
        commands: [...new Set(skills.map((s) => s.name))],
        descriptions: Object.fromEntries(skills.map((s) => [s.name, s.description])),
      }
    },
    async inputs(disabled, selected, text) {
      const tokens = new Set(
        text
          .split(/\s+/)
          .filter((v) => v.startsWith('$'))
          .map((v) => v.slice(1)),
      )
      if (!selected.length && !tokens.size) return []
      const list = await all(disabled)
      const active = new Set()
      for (const s of selected) {
        const found = list.find((entry) => key(entry.meta) === key(s))
        if (!found) throw Error('skill')
        active.add(found)
      }
      for (const name of tokens) {
        const matches = list.filter((entry) => entry.meta.name === name)
        if (matches.length === 1) active.add(matches[0])
      }
      return [...active].map((s) => ({ type: 'skill', name: s.meta.name, path: s.path }))
    },
  }
}
