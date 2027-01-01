// Use the same upstream adapter on the desktop, SSH and a managed worker.
import { build } from 'esbuild'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
export async function claudeAdapter(listOnly = false) {
  const adapter = await build({
    absWorkingDir: root,
    entryPoints: ['node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minify: true,
    write: false,
    metafile: true,
    legalComments: 'inline',
    banner: {
      js: "import {createRequire as __ptRequire} from 'node:module';const require=__ptRequire(import.meta.url);",
    },
  })
  // Collect notices from the actual JS inputs, excluding optional CLI
  // binaries. The user's selected Claude executable is the only CLI we run.
  const packages = [
    ...new Set(
      Object.keys(adapter.metafile.inputs).map((p) => {
        const dir = p.replaceAll('\\', '/').match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]
        if (!dir) throw Error('Unknown Claude adapter source: ' + p)
        return dir
      }),
    ),
  ].sort()
  if (listOnly) return packages
  const notices = []
  for (const dir of packages) {
    const files = (await readdir(root + dir))
      .filter((name) => /^(?:LICENSE|NOTICE|COPYING)(?:[._-].*)?$/i.test(name))
      .sort()
    if (!files.length) throw Error('Missing notice for ' + dir)
    for (const file of files)
      notices.push(
        dir.split('node_modules/').pop() +
          '\n' +
          (await readFile(root + dir + '/' + file, 'utf8')).replaceAll('*/', '* /'),
      )
  }
  const source = adapter.outputFiles[0].text + '\n/*!\n' + notices.join('\n') + '\n*/\n'
  return source
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--list') console.log(JSON.stringify(await claudeAdapter(true)))
  else await writeFile(process.argv[2], await claudeAdapter())
}
