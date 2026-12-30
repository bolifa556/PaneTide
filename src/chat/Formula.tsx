import katex from 'katex'
export default function Formula({ text, block = false }: { text: string; block?: boolean }) {
  if (text.length > 6000) return <code>{text}</code>
  try {
    const html = katex.renderToString(text, {
      output: 'mathml',
      displayMode: block,
      trust: false,
      maxExpand: 300,
      maxSize: 20,
    })
    return <span className={block ? 'pt-formula' : ''} dangerouslySetInnerHTML={{ __html: html }} />
  } catch {
    return <code>{text}</code>
  }
}
