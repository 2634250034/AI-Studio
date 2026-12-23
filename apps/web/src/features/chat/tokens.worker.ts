import { textCounter } from '@studio/shared/tokens'

const draft = textCounter()
const reply = textCounter()
self.onmessage = ({ data }) => {
  self.postMessage({ draft: draft.update(data.draft), reply: reply.update(data.reply) })
}
