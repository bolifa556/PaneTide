import hljs from 'highlight.js/lib/core'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import bash from 'highlight.js/lib/languages/bash'
import json from 'highlight.js/lib/languages/json'
import diff from 'highlight.js/lib/languages/diff'
for (const [key, language] of Object.entries({ javascript, typescript, python, rust, bash, json, diff }))
  hljs.registerLanguage(key, language)
export default function Syntax({ source, language }: { source: string; language: string }) {
  if (!hljs.getLanguage(language) || source.length > 24000) return <code>{source}</code>
  const html = hljs.highlight(source, { language, ignoreIllegals: true }).value
  return <code dangerouslySetInnerHTML={{ __html: html }} />
}
