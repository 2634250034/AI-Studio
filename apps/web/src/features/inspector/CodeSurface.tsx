import { useEffect, useRef } from 'react'
import { editor, languages } from 'monaco-editor/editor'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import 'monaco-editor/basic-languages/monaco.contribution'
import s from './inspector.module.scss'

globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() }

function language(path: string) {
  const suffix = '.' + path.split('.').at(-1)?.toLowerCase()
  if (suffix === '.vue' || suffix === '.svelte') return 'html'
  if (suffix === '.json' || suffix === '.jsonc') return 'javascript'
  return languages.getLanguages().find(item => item.extensions?.includes(suffix))?.id ?? 'plaintext'
}

function theme() {
  const choice = document.documentElement.dataset.theme
  const dark = choice === 'dark' || (choice === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  return dark ? 'vs-dark' : 'vs'
}

interface Props {
  path: string
  original?: string
  text: string
  line: number
  wrap: boolean
}

export default function CodeSurface({ path, original, text, line, wrap }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const jump = useRef<(line: number) => void>(() => {})
  useEffect(() => {
    const node = root.current!
    const lang = language(path)
    const model = editor.createModel(text, lang)
    const common: editor.IStandaloneEditorConstructionOptions = {
      automaticLayout: true, readOnly: true, domReadOnly: true, theme: theme(),
      ariaLabel: path, fontSize: 13, lineHeight: 21, lineNumbersMinChars: 3,
      wordWrap: wrap ? 'on' : 'off', scrollBeyondLastLine: false,
      minimap: { enabled: false }, links: false, contextmenu: false,
      padding: { top: 12, bottom: 16 }, glyphMargin: false, stickyScroll: { enabled: false }
    }
    const before = original !== undefined ? editor.createModel(original, lang) : undefined
    const diff = before && editor.createDiffEditor(node, {
      ...common, originalEditable: false, renderSideBySide: true, renderSideBySideInlineBreakpoint: 720,
      useInlineViewWhenSpaceIsLimited: true, ignoreTrimWhitespace: false,
      diffWordWrap: wrap ? 'on' : 'off', renderMarginRevertIcon: false
    })
    const code = diff?.getModifiedEditor() ?? editor.create(node, { ...common, model })
    let target = 1
    const reveal = () => {
      const position = Math.min(target, model.getLineCount())
      code.setPosition({ lineNumber: position, column: 1 })
      code.revealLineInCenter(position)
    }
    jump.current = value => { target = value; reveal() }
    const ready = diff?.onDidUpdateDiff(reveal)
    if (before && diff) diff.setModel({ original: before, modified: model })
    const colors = matchMedia('(prefers-color-scheme: dark)')
    const refresh = () => editor.setTheme(theme())
    const observer = new MutationObserver(refresh)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    colors.addEventListener('change', refresh)
    return () => {
      observer.disconnect()
      colors.removeEventListener('change', refresh)
      ready?.dispose()
      if (diff) diff.dispose()
      else code.dispose()
      model.dispose()
      before?.dispose()
    }
  }, [path, original, text, wrap])
  useEffect(() => { jump.current(line) }, [line, path, original, text, wrap])
  return <div className={s.editor} ref={root} />
}
