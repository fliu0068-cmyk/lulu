export const $ = (id) => document.getElementById(id)
export function el(parent, tag, text = '', cls = '') {
  const n = document.createElement(tag)
  n.className = cls
  n.textContent = text
  parent.append(n)
  return n
}
const paths = {
  mark: 'M4 17V7l8 10 8-10v10 M9 6l3 4 3-4',
  panel: 'M3 4h18v16H3z M9 4v16',
  plus: 'M12 5v14M5 12h14',
  folder: 'M3 6a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10H3z',
  up: 'M12 19V5M5 12l7-7 7 7',
  x: 'M6 6l12 12M6 18L18 6',
  diff: 'M8 4H4v16h4 M16 4h4v16h-4 M9 9h6 M12 6v6 M9 16h6',
  columns: 'M3 4h18v16H3z M12 4v16',
  wide: 'M4 10V4h6M20 10V4h-6M4 14v6h6M20 14v6h-6',
  settings: 'M3 7h4m4 0h10M3 17h10m4 0h4 M7 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  chat: 'M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3V7a3 3 0 0 1 2-3Z',
  down: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  check: 'M4 12l5 5L20 6',
}
export function icon(node, key) {
  const ns = 'http://www.w3.org/2000/svg',
    svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', paths[key])
  svg.append(p)
  node.prepend(svg)
}
export function button(parent, label, action, cls = '', symbol) {
  const b = el(parent, 'button', label, cls)
  b.type = 'button'
  b.onclick = action
  if (symbol) icon(b, symbol)
  return b
}
export function downloads(parent, j) {
  if (
    !j.files.length ||
    !['ready', 'applied', 'partial', 'review', 'blocked', 'unverified'].includes(j.status)
  )
    return
  for (const [k, label] of [
    ['zip', '下载变更包'],
    ['patch', '补丁'],
    ['md', '报告'],
  ]) {
    const a = el(parent, 'a', label, 'btn')
    a.href = '/jobs/' + j.id + '/download/' + k
    a.download = ''
    if (k === 'zip') icon(a, 'down')
  }
}
function syntax(code, text) {
  const tokens =
    /(#.*|\/\/.*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b(?:def|import|from|if|else|elif|return|class|in|not|and|or|for|let|var|const|function|export|async|await|public|private|void|new|true|false|None|True|False|int|boolean|try|except|throw|raise)\b)|(\b\d+(?:\.\d+)?\b)/g
  let start = 0
  for (const m of text.matchAll(tokens)) {
    code.append(text.slice(start, m.index))
    el(code, 'span', m[0], m[1] ? 'comment' : m[2] ? 'literal' : m[3] ? 'kw' : 'num')
    start = m.index + m[0].length
  }
  code.append(text.slice(start))
}
let split = false,
  selected = 0,
  job = null
function render() {
  const file = job.files[selected]
  $('code').replaceChildren()
  $('tabs').replaceChildren()
  $('reviewActions').replaceChildren()
  job.files.forEach((f, i) =>
    button(
      $('tabs'),
      f.path,
      () => {
        selected = i
        render()
      },
      i === selected ? 'tint' : '',
    ),
  )
  downloads($('reviewActions'), job)
  const box = el($('code'), 'div', '', split ? 'diff duo' : 'diff')
  let left = 0,
    right = 0,
    old = [],
    next = []
  function row(item, side) {
    const line = el(box, 'div', '', 'line ' + (item?.cls || (!item ? 'blank' : '')))
    if (!item) return
    if (side !== 1) el(line, 'i', item.l)
    if (side !== 0) el(line, 'i', item.r)
    el(line, 'b', item.sign)
    syntax(el(line, 'code'), item.text)
  }
  function flush() {
    for (let i = 0; i < Math.max(old.length, next.length); i++) {
      row(old[i], 0)
      row(next[i], 1)
    }
    old = []
    next = []
  }
  for (const line of file.diff.split('\n').slice(2)) {
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/)
    if (h) {
      flush()
      left = +h[1]
      right = +h[2]
      el(box, 'div', '原文件 ' + left + ' 行起     →     修改后 ' + right + ' 行起', 'hunk')
      continue
    }
    const sign = line[0],
      cls = sign === '+' ? 'add' : sign === '-' ? 'del' : ''
    const item = {
      sign,
      cls,
      l: cls === 'add' ? '' : left++,
      r: cls === 'del' ? '' : right++,
      text: line.slice(1),
    }
    if (!split) row(item)
    else if (cls) (cls === 'add' ? next : old).push(item)
    else {
      flush()
      row(item, 0)
      row(item, 1)
    }
  }
  flush()
  $('code').scrollTo(0, 0)
}
export function review(j) {
  job = j
  selected = 0
  $('review').hidden = !j
  $('inspect').textContent = j ? '收起修改' : '查看修改'
  icon($('inspect'), 'diff')
  document.body.classList.toggle('reviewing', !!j)
  if (j) render()
  else document.body.classList.remove('wide')
}
$('close').onclick = () => review(null)
$('layout').onclick = () => {
  split = !split
  $('layout').textContent = split ? '单栏' : '并排'
  icon($('layout'), 'columns')
  render()
}
$('wide').onclick = () => document.body.classList.toggle('wide')
