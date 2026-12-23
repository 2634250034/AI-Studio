import { memo } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

const Block = memo(function Block({ text }: { text: string }) {
  return (
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      img: ({ alt }) => <span>{alt}</span>,
      a: ({ children, href }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} rel="noreferrer noopener" target="_blank">{children}</a> : <span>{children}</span>
    }}>{text}</Markdown>
  )
})

// Keep fenced code and GFM tables together. Only the unfinished block changes
// between frames. Parse the complete document once for references and lists.
export function streamingBlocks(text: string) {
  const blocks: string[] = []
  let start = 0
  let offset = 0
  let fence = ''
  for (const line of text.split('\n')) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (delimiter) {
      if (!fence) fence = delimiter
      else if (delimiter.startsWith(fence) && line.trim() === delimiter) fence = ''
    }
    offset += line.length + 1
    if (!fence && !line.trim() && offset <= text.length) {
      blocks.push(text.slice(start, offset))
      start = offset
    }
  }
  if (start < text.length) blocks.push(text.slice(start))
  return blocks
}

export default memo(function Answer({ text, streaming }: { text: string; streaming?: boolean }) {
  return streaming
    ? streamingBlocks(text).map((block, i) => <Block key={i} text={block} />)
    : <Block text={text} />
})
