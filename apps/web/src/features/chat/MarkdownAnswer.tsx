import { memo } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export default memo(function Answer({ text }: { text: string }) {
  return (
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      img: ({ alt }) => <span>{alt}</span>,
      a: ({ children, href }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} rel="noreferrer noopener" target="_blank">{children}</a> : <span>{children}</span>
    }}>{text}</Markdown>
  )
})
