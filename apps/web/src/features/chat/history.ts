import type { Attachment, FileChange, GenerationTaskSummary, Role, Row, Status } from '@studio/shared'
import { api } from '../../api'

type TraceIndex = { changes?: FileChange[]; userSeq: number; traceId: string; status: Status }

interface Page {
  botId?: string
  mode: 'project' | 'workflow' | 'legacy'
  projectId: string | null
  role: Role
  messages: Row[]
  traces: TraceIndex[]
  nextAfter: number | null
  tasks?: GenerationTaskSummary[]
}

export interface Turn {
  changes?: FileChange[]
  attachments?: Attachment[]
  question: string
  answer: string
  replyOffset?: number
  traceId?: string
  status: Status
}

export function groupTurns(rows: Row[], traces: TraceIndex[]): Turn[] {
  const turns: Turn[] = []
  const traceByUser = new Map(traces.map(trace => [trace.userSeq, trace]))
  for (const { seq, message } of rows) {
    if (message.role === 'user') {
      const trace = traceByUser.get(seq)
      turns.push({
        ...(trace?.changes && { changes: trace.changes }),
        ...(message.attachments?.length && { attachments: message.attachments }),
        question: message.text, answer: '', traceId: trace?.traceId, status: trace?.status ?? 'failed'
      })
    } else if (message.role === 'assistant' && turns.length && message.text) {
      const turn = turns[turns.length - 1]
      if (turn.answer) turn.replyOffset = turn.answer.length + 2
      turn.answer += (turn.answer ? '\n\n' : '') + message.text
    }
  }
  return turns
}

export async function loadHistory(id: string, signal: AbortSignal) {
  const rows: Row[] = []
  let after = 0
  for (;;) {
    const page = await api<Page>('/api/conversations/' + encodeURIComponent(id) + '?limit=100&after=' + after, { signal })
    rows.push(...page.messages)
    if (page.nextAfter === null) return { role: page.role, botId: page.botId, mode: page.mode, projectId: page.projectId, tasks: page.tasks ?? [], turns: groupTurns(rows, page.traces) }
    if (page.nextAfter <= after) throw new Error('INVALID_HISTORY')
    after = page.nextAfter
  }
}
