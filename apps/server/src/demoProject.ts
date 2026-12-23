import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Store } from '@studio/shared'

// The sandbox repository is generated under this preview's disposable root.
// Never mount the working copy of AI Studio as a writable demo project.
export function seedWorkspace(root: string, store: Store) {
  const directory = join(realpathSync(root), 'studio-playground')
  mkdirSync(join(directory, 'src'), { recursive: true })
  function write(path: string, body: string) {
    writeFileSync(join(directory, path), body.trim() + '\n')
  }
  function git(...args: string[]) {
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Studio Demo',
      '-c', 'user.email=preview@example.invalid', ...args], {
      cwd: directory, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    })
  }
  write('server.mjs', `
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const [host, port] = process.argv.slice(2)
createServer((req, res) => {
  const css = req.url === '/src/style.css'
  res.setHeader('Content-Type', (css ? 'text/css' : 'text/html') + '; charset=utf-8')
  res.end(readFileSync(css ? 'src/style.css' : 'index.html'))
}).listen(Number(port), host)
`)
  write('index.html', `<!doctype html>
<html lang="zh-CN">
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Studio · 项目预览</title>
  <link rel="stylesheet" href="/src/style.css">
  <main>
    <div class="orb"></div>
    <small>AI STUDIO · PLAYGROUND</small>
    <h1>设计交付周</h1>
    <p>周三交付图标，周四完成前端接入，周五上线。</p>
    <section><b>01　原型设计</b><b>02　UI 设计</b><b>03　测试</b></section>
  </main>
</html>`)
  const style = `body { margin: 0; color: #202738; background: #eff4ff; font: 16px/1.6 system-ui }
main { margin: auto; max-width: 760px; padding: 9vh 7vw }
h1 { margin: .2em 0; font-size: clamp(34px,6vw,64px); letter-spacing: -.04em }
small { color: #475773; letter-spacing: .15em }
p { color: #485775 }
.orb { width: 72px; height: 72px; margin-bottom: 24px; border-radius: 50%;
  background: radial-gradient(circle at 28% 20%, #fff, #7fcaff 32%, #7965ef 70%, #ffbced);
  box-shadow: 0 10px 32px #7188ef50 }
section { display: grid; gap: 12px; margin-top: 36px }
b { background: #ffffffb0; border: 1px solid white; padding: 18px; border-radius: 18px }
`
  write('src/style.css', style)
  git('init', '-q', '-b', 'main')
  git('add', 'index.html', 'server.mjs', 'src/style.css')
  git('commit', '-q', '-m', '搭建项目展示页')
  write('src/style.css', style + '@media (min-width: 620px) { section { grid-template-columns: repeat(3, 1fr) } }')
  write('src/tasks.json', JSON.stringify(['设计确认', '前端联调', '上线验收'], null, 2))
  write('notes.txt', '检查桌面和手机视图的排版。')
  git('add', 'src/tasks.json')
  for (const [name, folder] of [['会议服务', 'meetings'], ['设计系统', 'design']]) {
    const path = join(realpathSync(root), folder)
    mkdirSync(path)
    writeFileSync(join(path, 'README.txt'), name + ' · 本地演示项目')
    store.addProject(name, path)
  }
  return store.addProject('预览实验室', directory)
}
