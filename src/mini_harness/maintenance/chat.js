import { $, el, icon, button, review } from './review.js'
document.querySelectorAll('[data-icon]').forEach((n) => icon(n, n.dataset.icon))
const labels = {
  running: '处理中',
  scheduled: '等待启动',
  awaiting_answer: '等你回复',
  paused: '已暂停',
  interrupted: '任务中断',
  waiting_human: '需核对',
  ready: '待应用',
  applied: '已应用',
  partial: '写回中断',
  review: '等待复测授权',
  unverified: '需人工检查',
  blocked: '未完成',
  unchanged: '没有改动',
  cancelled: '已停止',
  discarded: '已丢弃',
}
let config,
  job,
  stream,
  current,
  busy = false
const cls = document.body.classList
const live = (j) => ['running', 'scheduled'].includes(j?.status)
const talk = (j) =>
  j &&
  j.protocol === 4 &&
  !j.next &&
  ['ready', 'applied', 'blocked', 'unchanged', 'unverified'].includes(j.status)
const enter = () => {
  cls.remove('menu')
  $('options').hidden = true
}
$('new').onclick = () => open(null)
$('collapse').onclick = () => {
  cls.remove('menu')
  cls.add('fold')
}
$('expand').onclick = () => {
  cls.remove('fold')
  cls.add('menu')
}
$('shade').onclick = enter
$('prefs').onclick = () => {
  $('options').hidden = !$('options').hidden
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('#prefs,#options')) $('options').hidden = true
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    review(null)
    enter()
  }
})
function fail(e) {
  $('error').hidden = false
  $('error').textContent = e.message || '连接已断开，请刷新后重试'
}
async function api(url, body) {
  const r = await fetch(
    url,
    body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { cache: 'no-store' },
  )
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw Error(typeof d.detail === 'string' ? d.detail : '请检查输入内容或任务状态')
  }
  return r.json()
}
async function menu() {
  config = await api('/jobs')
  $('repo').replaceChildren(config.root.split('/').pop())
  icon($('repo'), 'folder')
  $('repo').title = config.root
  $('model').textContent = config.model
  $('mode').textContent = config.always_on ? '本地工作台 · 常驻模式' : '本地工作台'
  $('pl').hidden = !config.clarify
  $('de').hidden = $('au').hidden = !config.always_on
  $('iso').hidden = !config.restricted
  $('prefs').hidden = !config.clarify && !config.restricted
  $('history').replaceChildren()
  for (const j of config.jobs) {
    const b = button($('history'), '', () => open(j.id), j.id === current ? 'active' : '', 'chat')
    b.dataset.key = j.id
    b.title = j.goal
    el(b, 'span', j.goal)
    if (live(j) || j.status === 'awaiting_answer')
      el(b, 'small', j.status === 'awaiting_answer' ? '待答' : '●').style.color = 'var(--accent)'
  }
  if (!config.jobs.length) el($('history'), 'p', '新任务会保存在这里', 'info')
}
function inline(n, text) {
  for (const part of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
    if (part.startsWith('**') && part.endsWith('**')) el(n, 'strong', part.slice(2, -2))
    else if (part.startsWith('`') && part.endsWith('`')) el(n, 'code', part.slice(1, -1))
    else n.append(part)
  }
}
function markdown(node, text) {
  let list, code, table
  for (let line of text.split('\n')) {
    if (line.startsWith('```')) {
      code = code ? null : el(node, 'pre')
      continue
    }
    if (code) {
      code.append(line + '\n')
      continue
    }
    line = line.trim()
    if (!line) {
      list = table = null
      continue
    }
    if (line.startsWith('|') && line.endsWith('|')) {
      if (/^\|[\s:|-]+\|$/.test(line)) continue
      const tag = table ? 'td' : 'th'
      if (!table) table = el(node, 'table')
      const tr = el(table, 'tr')
      for (const c of line.slice(1, -1).split('|')) inline(el(tr, tag), c.trim())
      continue
    }
    table = null
    const bullet = line.match(/^([-*]|\d+\.)\s+(.+)/)
    if (bullet) {
      if (!list) list = el(node, bullet[1].endsWith('.') ? 'ol' : 'ul')
      inline(el(list, 'li'), bullet[2])
    } else {
      list = null
      inline(el(node, line.startsWith('#') ? 'strong' : 'p'), line.replace(/^#+\s*/, ''))
    }
  }
}
const chat = $('chat')
function message(role, text) {
  if (role === 'user') return el(chat, 'div', text, 'bubble')
  const node = el(chat, 'div')
  const head = el(node, 'div', 'Mini Harness', 'person')
  const logo = document.createElement('span')
  logo.className = 'logo'
  icon(logo, 'mark')
  head.prepend(logo)
  markdown(el(node, 'div', '', 'copy'), text)
}
function details(label, parent = chat) {
  const d = el(parent, 'details')
  el(d, 'summary', label)
  return d
}
function info(text, warn = false) {
  el(chat, 'div', text, warn ? 'info warn' : 'info')
}
function logs(j) {
  const d = details('执行与验证详情')
  el(
    d,
    'div',
    '模型请求 ' +
      j.requests +
      ' / ' +
      (j.request_limit || 30) +
      (j.recoveries ? ' · 自动恢复 ' + j.recoveries + ' 次' : ''),
  )
  for (const [path, r] of Object.entries(j.findings || {}))
    el(d, 'div', path + ' · 原始检查 ' + r.passed + '/' + r.total + ' 通过 ' + (r.reason || ''))
  for (const r of j.results) {
    const item = details(
      r.path + ' · 通过数 ' + r.before + ' → ' + r.after + ' / ' + r.total + (r.ok ? '' : ' · 失败'),
      d,
    )
    if (r.issue) el(item, 'div', r.issue)
    for (const [label, log] of [
      ['原版', r.original_log],
      ['临时对照', r.reference_log],
      ['复测', r.log],
    ])
      if (log) el(item, 'pre', label + '\n' + log)
  }
  for (const v of [...(j.earlier || []), j.previous].filter(Boolean)) {
    const item = details('上版修改与复核', d)
    for (const f of v.files) el(item, 'pre', f.diff)
    for (const r of v.results) if (!r.ok) el(item, 'pre', r.log)
  }
  for (const t of j.trial_checks || [])
    el(d, 'div', '历史试跑 · ' + t.path + ' · ' + t.passed + '/' + t.total)
  const trace = details('工具执行记录', d)
  for (const e of j.events) el(trace, 'div', e.action + '  ' + e.detail)
}
function display(j) {
  job = j
  const opened = [...chat.querySelectorAll('details[open]')].map((d) => d.firstChild.textContent)
  chat.replaceChildren()
  $('title').textContent = labels[j.status] || j.status
  $('inspect').hidden = !j.files.length
  $('inspect').onclick = () => {
    review($('review').hidden ? j : null)
    bottom()
  }
  if (j.protocol !== 4) {
    info('此任务沿用旧版工作台。')
    el(chat, 'a', '打开原工作台', 'btn').href = '/?classic=true'
    $('compose').hidden = true
    return
  }
  for (const [role, text] of j.thread || []) message(role, text)
  message('user', j.goal)
  for (const [q, a] of j.clarifications || []) {
    message('assistant', q)
    message('user', a)
  }
  if (j.plans?.length) {
    const v = j.plans.at(-1)
    const d = details('查看执行计划' + (j.plans.length > 1 ? '与调整' : ''))
    for (const p of j.plans) {
      el(d, 'p', p.finding)
      const l = el(d, 'ol')
      for (const t of p.remaining) el(l, 'li', t)
    }
    if (j.status === 'running' && v.remaining.length && v.attempt === (j.round || 0))
      info('计划下一步 · ' + v.remaining[0])
  }
  if (j.status === 'running')
    el(chat, 'div', j.pausing ? '正在结束当前步骤…' : (j.phase || '正在阅读项目') + '…', 'info live')
  if (j.status === 'scheduled')
    info('最早 ' + new Date(j.due * 1000).toLocaleString() + ' 开始，工作台空闲后执行。')
  if (j.status === 'awaiting_answer') message('assistant', j.question.question)
  if (j.report && !live(j) && j.status !== 'awaiting_answer') {
    if (['blocked', 'partial'].includes(j.status)) {
      markdown(details('模型说明（未通过完整复核）'), j.report)
    } else if (!j.brief) message('assistant', j.report)
    else {
      message('assistant', j.brief)
      const d = details('原始修改说明')
      markdown(d, j.report)
    }
  }
  const messages = {
    paused: '任务已暂停。继续后会保留已完成的修改。',
    interrupted: j.recovery_notice || '任务已中断，继续前会核对执行记录。',
    review:
      '候选已准备好。请先核对代码，再授权运行修改后的测试。' +
      (j.restricted ? '使用受限环境。' : '本机测试可访问文件和网络。'),
    ready: '所选测试已通过。修改还在副本中，确认后才会写入项目。',
    applied: '已写入项目。' + (j.manual_token ? '这些修改未经过完整验证。' : ''),
    partial: '写回中断，部分文件可能已经写入，请逐个核对。',
    unverified: '这些改动尚未完整验证，请先核对代码。原项目没有变化。',
    unchanged: '没有生成代码变更。',
    blocked: j.error || '这次修改没有通过复核，请查看详情。',
    cancelled: '已停止，未写回。',
    discarded: '已丢弃副本。',
    waiting_human: j.pending?.tool + ' 的执行结果不确定。请先核对，重试可能重复产生影响。',
  }
  if (messages[j.status])
    info(
      messages[j.status],
      ['review', 'partial', 'blocked', 'unverified', 'waiting_human'].includes(j.status),
    )
  if (j.verify_only) info('只复核了已选测试，请检查目标是否完整覆盖。', true)
  if (j.results.some((r) => r.compat)) info('原项目的部分测试使用临时兼容版本对照。')
  if (j.status !== 'scheduled') logs(j)
  const actions = el(chat, 'div', '', 'actions')
  const act = (label, op, style = 'outline', confirmText = '') =>
    button(
      actions,
      label,
      async () => {
        if (busy || (confirmText && !confirm(confirmText))) return
        busy = true
        if (op === 'brief') info('正在整理简短说明…')
        try {
          await api('/jobs/' + j.id + '/' + op, {})
          if (current === j.id) await open(j.id)
        } catch (e) {
          fail(e)
        } finally {
          busy = false
        }
      },
      style,
    )
  if (talk(j) && j.report && !j.brief && !j.conversational) act('生成简短说明', 'brief')
  if (j.files.length) {
    button(
      actions,
      '查看修改',
      () => {
        review(j)
        bottom()
      },
      'outline',
      'diff',
    )
    if (['ready', 'unverified', 'review', 'blocked', 'partial', 'applied'].includes(j.status)) {
      const a = el(actions, 'a', '下载变更包', 'btn')
      icon(a, 'down')
      a.href = '/jobs/' + j.id + '/download/zip'
      a.download = ''
    }
  }
  if (j.status === 'running' && !j.agent_done && !j.pausing) act('本轮后暂停', 'pause')
  if (live(j)) act(j.status === 'running' ? '停止任务' : '取消排队', 'cancel')
  if (['paused', 'interrupted'].includes(j.status)) act('继续原任务', 'resume', 'primary')
  if (j.status === 'waiting_human') {
    if (j.pending.tool === 'pytest') act('授权重跑测试', 'retry-' + j.pending.call)
    act('记为失败并继续', 'failed-' + j.pending.call)
  }
  if (j.status === 'review') act('授权复测', 'test-' + j.approval, 'primary')
  if (j.status === 'blocked' && j.can_verify) act('仅复核', 'verify')
  if (j.status === 'blocked' && j.can_repair) act('根据失败结果补修', 'repair')
  if (j.next) button(actions, '查看下一版', () => open(j.next), 'tint')
  if (['ready', 'partial', 'unverified'].includes(j.status)) {
    if (j.status !== 'unverified' || j.manual_token)
      act(
        j.status === 'partial' ? '核对并继续写回' : j.next ? '应用此旧版' : '应用修改',
        j.manual_token ? 'apply-unverified-' + encodeURIComponent(j.manual_token) : 'apply',
        'primary',
        (j.next ? '已有较新版本，仍要使用旧版吗？\n' : '') +
          (j.manual_token ? '尚未完整验证，请确认已进行人工检查。\n' : '') +
          '将修改写入 ' +
          config.root +
          '？\n' +
          j.files.map((f) => f.path).join('\n'),
      )
  }
  if (j.parent) button(actions, '上一版', () => open(j.parent))
  if (!live(j) && !['applied', 'partial', 'discarded'].includes(j.status) && !j.next)
    act('丢弃副本', 'discard', '', '丢弃本次候选文件？此操作无法撤销。')
  for (const [role, text] of j.discussion || []) message(role, text)
  for (const d of chat.querySelectorAll('details'))
    if (opened.includes(d.firstChild.textContent)) d.open = true
  composer()
}
function composer() {
  const question = job?.status === 'awaiting_answer'
  $('compose').hidden = !!job && !question && !talk(job)
  $('prefs').hidden = !!job || (!config.clarify && !config.restricted)
  $('intent').hidden = !talk(job) || !config.clarify
  $('input').maxLength = question ? 1000 : 1500
  $('send').title = question ? '发送并继续' : '发送（Enter） · 换行（Shift + Enter）'
  $('input').placeholder = question
    ? '直接回复，补充你的要求…'
    : job
      ? '继续追问，或告诉我哪里还要调整…'
      : '描述你想解决的问题…'
  $('hint').textContent = job
    ? ''
    : [
        $('plan').checked ? '先规划' : '',
        $('auto').checked ? '自动恢复' : '',
        $('delay').value !== '' ? '排队' : '',
      ]
        .filter(Boolean)
        .join(' · ')
  const restricted = job ? job.restricted : $('restricted').checked
  const scope = restricted ? '受限测试' : '原版测试可访问本机文件和网络'
  $('notice').textContent = $('compose').hidden
    ? ''
    : question
      ? '回复会发送给模型并继续原任务，不会自动写回。'
      : talk(job) && ($('intent').value === 'talk' || !config.clarify)
        ? '只向模型发送对话和变更信息，不执行代码修改。'
        : (job ? '继续修改会生成新版本，共用原请求额度。' : '仅处理可信项目。') +
          '发送即允许模型接收相关代码与日志 · ' +
          scope
  $('send').disabled = busy || !$('input').value.trim() || job?.requests >= job?.request_limit
  if (job && job.requests >= job.request_limit && !$('compose').hidden)
    $('notice').textContent = '本任务请求额度已用完，请新建对话。'
}
function bottom() {
  $('scroll').scrollTop = $('scroll').scrollHeight
}
async function open(id) {
  const same = current === id
  stream?.close()
  stream = null
  current = id
  job = null
  review(null)
  enter()
  $('error').hidden = true
  $('compose').hidden = true
  if (!same) {
    $('input').value = ''
    $('input').style.height = ''
    $('intent').value = 'auto'
    chat.replaceChildren()
  }
  $('welcome').hidden = !!id
  cls.toggle('start', !id)
  try {
    await menu()
    if (current !== id) return
    if (!id) {
      $('inspect').hidden = true
      $('title').textContent = ''
      $('welcomeNote').textContent =
        '我会先在副本里处理，等你确认后再写回 ' + config.root.split('/').pop() + '。'
      $('restricted').checked = config.restricted
      $('delay').value = ''
      $('plan').checked = $('auto').checked = false
      $('compose').hidden = false
      composer()
      $('input').focus()
      return
    }
    const data = await api('/jobs/' + id)
    if (current !== id) return
    display(data)
    if (live(data)) watch(id)
    if (data.status === 'awaiting_answer') $('input').focus()
    bottom()
  } catch (e) {
    fail(e)
  }
}
function watch(id) {
  const source = (stream = new EventSource('/jobs/' + id + '/events'))
  source.onmessage = (e) => {
    if (current !== id || source !== stream) return
    $('error').hidden = true
    const scroll = $('scroll'),
      near = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100
    const j = JSON.parse(e.data)
    display(j)
    if (!live(j)) {
      source.close()
      menu().catch(fail)
    }
    if (near) bottom()
  }
  source.onerror = async () => {
    if (current !== id || source !== stream) return
    source.close()
    fail(Error('连接中断，正在重新连接…'))
    for (let i = 0; i < 12; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      if (current !== id || source !== stream) return
      try {
        const data = await api('/jobs/' + id)
        if (current !== id || source !== stream) return
        $('error').hidden = true
        display(data)
        bottom()
        if (live(data)) watch(id)
        else menu().catch(fail)
        return
      } catch {}
    }
    fail(Error('工作台暂时离线，请检查服务后刷新。'))
  }
}
$('input').oninput = () => {
  const input = $('input')
  input.style.height = 'auto'
  input.style.height = input.scrollHeight + 'px'
  composer()
}
$('input').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.shiftKey) {
    e.preventDefault()
    if (!$('send').disabled) $('compose').requestSubmit()
  }
}
$('intent').onchange = $('options').onchange = composer
$('compose').onsubmit = async (e) => {
  e.preventDefault()
  const text = $('input').value.trim(),
    id = current
  if (busy || !text) return
  if (!job && text.length < 3) return fail(Error('再具体描述一下你想解决的问题。'))
  busy = true
  $('send').disabled = true
  $('error').hidden = true
  const question = job?.status === 'awaiting_answer'
  const draft = el(chat, 'div', text, 'bubble'),
    progress = el(chat, 'div', job && !question ? '正在查看上一版修改…' : '正在发送…', 'info live')
  $('welcome').hidden = true
  cls.remove('start')
  $('input').disabled = true
  bottom()
  try {
    const data = job
      ? await api(
          '/jobs/' + id + (question ? '/answer' : '/follow'),
          question
            ? { text, question_id: job.question.id }
            : { text, allow_revision: config.clarify && $('intent').value === 'auto' },
        )
      : await api('/jobs', {
          goal: text,
          authorize: true,
          continuous: true,
          flexible: true,
          plan_first: $('plan').checked,
          auto_resume: $('auto').checked,
          restricted: $('restricted').checked,
          delay_minutes: $('delay').value === '' ? null : Number($('delay').value),
        })
    if (current === id) {
      $('input').value = ''
      $('input').style.height = ''
      await open(data.id)
    }
  } catch (e) {
    if (current === id) {
      fail(e)
      if (!id) {
        $('welcome').hidden = false
        cls.add('start')
      }
    }
  } finally {
    busy = false
    draft.remove()
    progress.remove()
    $('input').disabled = false
    composer()
    if (current === id && !$('compose').hidden) $('input').focus()
  }
}
menu()
  .then(() => open(config.jobs[0]?.id || null))
  .catch(fail)
