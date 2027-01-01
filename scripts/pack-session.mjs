// Pack the upstream WebSocket client for the one-shot Unix socket request on the SSH host.
// The runtime receives the same agent registry as the desktop. No agent is installed here.
import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const license = await readFile(root + 'node_modules/ws/LICENSE', 'utf8')
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src-tauri/src/session.cjs'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  write: false,
  minify: true,
  banner: { js: '/* ws\n' + license + '*/' },
  define: {
    'process.env.WS_NO_BUFFER_UTIL': 'true',
    'process.env.WS_NO_UTF_8_VALIDATE': 'true',
  },
})
await writeFile(process.argv[2], gzipSync(result.outputFiles[0].contents, { level: 9 }))
if (process.argv[4]) {
  await build({
    absWorkingDir: root,
    entryPoints: ['src-tauri/src/codex-menu.cjs'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    minify: true,
    outfile: process.argv[4],
  })
}

// Produce the Rust enum and static program list at build time. No JSON parsing
// or extra registry files are needed at startup or on a connected server.
if (process.argv[3]) {
  const registry = JSON.parse(await readFile(root + 'src-tauri/src/agent-registry.json', 'utf8'))
  const releases = JSON.parse(await readFile(root + 'src-tauri/src/agent-releases.json', 'utf8'))
  const programs = Object.entries(registry)
  const rust = (key) => key[0].toUpperCase() + key.slice(1)
  for (const [key, spec] of programs) {
    if (
      !/^[a-z][a-z0-9]*$/.test(key) ||
      !releases[key] ||
      !spec.name ||
      (spec.aliases &&
        (!Array.isArray(spec.aliases) || spec.aliases.some((v) => !/^[a-z][a-z0-9-]*$/.test(v)))) ||
      !spec.official.startsWith('https://') ||
      !['terminal', 'acp', 'codex'].includes(spec.protocol) ||
      (spec.protocol === 'acp' && !spec.args?.length) ||
      (spec.capabilities !== undefined &&
        (!Array.isArray(spec.capabilities) ||
          spec.capabilities.some((v) => !['account', 'quota', 'history'].includes(v)) ||
          (spec.capabilities.includes('quota') && !spec.capabilities.includes('account')))) ||
      (spec.status !== undefined && (!Array.isArray(spec.status) || !spec.status.length)) ||
      (spec.logout !== undefined &&
        (!Array.isArray(spec.logout) || !spec.logout.length || !spec.status)) ||
      !Object.values(spec)
        .flat()
        .every((v) => typeof v === 'string' && !v.includes('\n'))
    )
      throw Error('Invalid agent registry entry ' + key)
  }
  const rows = programs
    .map(([id, s]) => '(' + JSON.stringify(id) + ',' + JSON.stringify(s.name) + ')')
    .join(',')
  const variants = programs.map(([key]) => (key === 'codex' ? '#[default] ' : '') + rust(key)).join(',')
  const capability = (name, supports) => {
    const cases = programs.map(([key, spec]) => 'Self::' + rust(key) + '=>' + supports(spec))
    return 'pub(crate) fn ' + name + '(self)->bool{match self{' + cases.join(',') + '}}'
  }
  const identifiers = programs
    .map(
      ([id]) =>
        'if id.eq_ignore_ascii_case(' + JSON.stringify(id) + '){return Some(Self::' + rust(id) + ')}',
    )
    .join('\n')
  const aliases = programs
    .map(([id, s]) => JSON.stringify(id) + '=>&' + JSON.stringify([id, ...(s.aliases || [])]) + ',')
    .join('')
  await writeFile(
    process.argv[3],
    [
      '#[derive(Default, Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]',
      '#[serde(rename_all="lowercase")] pub enum Agent{' + variants + '}',
      'impl Agent {',
      'pub(crate) fn from_id(id:&str)->Option<Self>{' + identifiers + 'None}',
      capability('structured', (s) => s.protocol !== 'terminal'),
      capability('account_info', (s) => Boolean(s.capabilities?.includes('account'))),
      capability('supports_logout', (s) => Boolean(s.logout)),
      '}',
      'pub(crate) const PROGRAMS:[(&str,&str);' + programs.length + ']=[' + rows + '];',
      "pub(crate) fn binaries(name:&str)->&'static [&'static str]{match name{" + aliases + '_=>&[]}}',
    ].join('\n') + '\n',
  )
}

// Ship the upstream ACP adapter separately. Keep the existing installation's
// CLI and sign-in; the optional platform-specific SDK executable is not bundled.
if (process.argv[5]) {
  const { claudeAdapter } = await import('./pack-claude.mjs')
  await writeFile(process.argv[5], gzipSync(await claudeAdapter(), { level: 9 }))
}
