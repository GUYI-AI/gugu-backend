// The page draws what /api/state says. The server decides the step; only the first screen and the form's text live here.
let zh = /^zh/i.test(navigator.language)
let state = null, ready = false, error = null, sending = false, timer
const text = { project: { name: 'gugu', region: nearest() }, mail: { provider: 'Resend', host: '', port: '465', user: '', pass: '', from: '', to: '' } }

const t = (a, b) => zh ? a : b
const app = document.getElementById('app'), lang = document.getElementById('lang')
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const link = (url, a, b) => `<a href="${url}" target="_blank" rel="noreferrer">${t(a, b)}</a>`
const alert = (message) => `<p class="msg" role="alert">${message}</p>`
function nearest() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  return /^(Asia|Australia|Pacific|Indian)\//.test(zone) ? 'apac' : /^America\//.test(zone) ? 'americas' : 'emea'
}

const steps = (n) => `<ol class="steps">${[['连接', 'Connect'], ['项目', 'Project'], ['发信', 'Email'], ['安装', 'Install'], ['完成', 'Done']].map((s, i) => `<li class="${i + 1 < n || n === 5 ? 'done' : i + 1 === n ? 'now' : ''}"${i + 1 === n ? ' aria-current="step"' : ''}><i>${i + 1 < n || n === 5 ? '✓' : i + 1}</i><span>${t(...s)}</span></li>`).join('')}</ol>`

const jobNames = [['新建项目', 'Create the project'], ['设置登录邮件', 'Set up sign-in email'], ['装数据库', 'Install the database'], ['装后台程序', 'Install the server functions'], ['检查能不能连上', 'Check the connection']]
const jobs = ({ job, done, total }, stopped) => `<ul class="jobs">${jobNames.map((name, i) => `<li class="${i < job ? 'done' : i === job ? stopped ? 'bad' : 'now' : ''}"><i>${i < job ? '✓' : i === job && stopped ? '!' : ''}</i><b>${t(...name)}</b>${i === job && total > 1 && !stopped ? `<span>${done + 1} / ${total}</span>` : ''}</li>`).join('')}</ul>`

const paused = () => [t('安装停下了', 'Install paused'), t('不用重来，已经装好的部分都在。', 'No need to start over. Everything installed so far is kept.')]
const left = {
  start: () => [t('部署你自己的咕咕', 'Deploy your own Gugu'), t('账号、消息和文件都存在你自己的 Supabase 里。跟着点几步就能装好，不用写代码。', 'Accounts, messages and files stay in your own Supabase. A few clicks, no code.')],
  connect: () => [t('连接 Supabase', 'Connect Supabase'), t('Supabase 是存放数据的云服务。你在它的页面上点同意，我们才能帮你安装。', 'Supabase is the cloud service that stores your data. We can only install after you approve on its own page.')],
  project: () => [t('装到哪里', 'Where to install'), t('我们会新建一个项目，不动你已有的数据。', 'We create a new project and leave your existing data alone.')],
  mail: () => [t('验证码从哪里发', 'Who sends the codes'), t('大家用邮箱验证码登录咕咕，所以要有一个能发邮件的服务。', 'People sign in to Gugu with an emailed code, so it needs a service that can send email.')],
  run: () => state.run.error ? paused() : [t('正在安装', 'Installing'), t('一般要几分钟。可以先关掉这一页，用这个浏览器回来接着看。', 'This usually takes a few minutes. You can close this page and come back in this browser.')],
  expired: paused,
  done: () => [t('装好了', 'All set'), t('把这个地址填进咕咕，就能用了。', 'Enter this address in Gugu to start using it.')],
}
left.used = left.denied = left.connect
left.code = left.mail

/** What went wrong, for the form it belongs to. */
function reason({ code }) {
  const domain = escape(text.mail.from.split('@')[1]), other = text.mail.provider === 'Other'
  const known = {
    full: [t('你的免费项目已经有 2 个，满了。去 Supabase 暂停一个，或把这个组织升级到付费版，再点下一步。', 'You already have 2 free projects, which is the limit. Pause one in Supabase or upgrade this organization, then continue.') + ' ' + link('https://supabase.com/dashboard/projects', '打开 Supabase', 'Open Supabase')],
    mail_domain: [t(`${domain} 还没有在发信服务里验证通过。验证好了再点一次。`, `${domain} is not verified with your email service yet. Verify it, then try again.`)],
    mail_auth: [other ? t('登录不上发信服务。检查登录名和密码。', 'The email service refused the sign-in. Check the username and password.')
      : t('登录不上发信服务。检查密钥有没有复制完整。', 'The email service refused the sign-in. Check that the whole key was copied.')],
    mail_refused: [t('发信服务拒收了这封信。检查发件邮箱和收件邮箱。', 'The email service refused this message. Check both email addresses.')],
    mail_connect: [other ? t('连不上发信服务器。检查服务器地址和端口。', 'Could not reach the mail server. Check the server and port.')
      : t('暂时连不上发信服务，过一会儿再试。', 'The email service cannot be reached right now. Try again in a while.')],
    mail_limit: [t('测试信发得太多了，过一天再试。', 'Too many test emails. Try again in a day.')],
    code_wrong: [t('数字不对，看看最新的那封。', 'That code is not right. Check the newest email.')],
    code_spent: [t('试的次数太多，请重新发一封测试信。', 'Too many attempts. Send a new test email.')],
    busy: [t('上一步还没做完，等几秒再点。', 'The last step is still running. Try again in a few seconds.')],
    invalid: [t('有一项填得不对，检查一下。', 'Something here is not right. Please check it.')],
  }
  return known[code]?.[0] ?? t('没有成功，请再试一次。', 'That did not work. Please try again.')
}
const technical = (detail) => detail ? `<details><summary>${t('给技术人员看的信息', 'Technical details')}</summary><code>${escape(detail)}</code></details>` : ''
const problem = () => error ? alert(reason(error)) + technical(error.detail) : ''
const approve = (a, b, extra = '') => `<a class="btn${extra}" href="/oauth/start">${t(a, b)}</a>`

const right = {
  start: () => `<div class="f"><h2>${t('先准备好这三样', 'Have these three ready')}</h2><ol class="need">
<li><i>1</i><div><b>${t('Supabase 账号', 'A Supabase account')}</b><p>${t('免费注册。', 'Free to sign up.')} ${link('https://supabase.com/dashboard/sign-up', '去注册', 'Sign up')}</p></div></li>
<li><i>2</i><div><b>${t('一个空的组织', 'An empty organization')}</b><p>${t('在 Supabase 里新建，只放咕咕。这样我们碰不到你别的项目。', 'Create one in Supabase just for Gugu, so we cannot touch your other projects.')} ${link('https://supabase.com/dashboard/new', '去新建', 'Create one')}</p></div></li>
<li><i>3</i><div><b>${t('一个能发邮件的域名', 'A domain that can send email')}</b><p>${t('用来发登录验证码。推荐用 Resend，按它的提示验证域名。', 'For sign-in codes. We suggest Resend; follow its steps to verify your domain.')} ${link('https://resend.com/domains', '去 Resend', 'Open Resend')}</p></div></li></ol>
<div class="note"><b>${t('免费版能用，但空间不大', 'The free plan works, but space is tight')}</b><ul>
<li>${t('免费版数据库上限 500 MB，按整个组织合计，请为咕咕新建一个组织。群多了可能超出，超出后可能要升级付费版才能继续用。', 'The free plan allows 500 MB of database for the whole organization, so make a new one for Gugu. Many groups may go over it, and you may then need a paid plan to keep using it.')}</li>
<li>${t('一周没人用会暂停，去 Supabase 后台点一下就恢复。', 'Pauses after a week without use. Resume it in the Supabase dashboard.')}</li>
<li>${t('文件共 1 GB，单个最大 25 MB。', '1 GB of files, 25 MB each.')}</li></ul></div>
<p class="hint">${t('自己部署的咕咕没有官方模型、云电脑和手机推送。智能体用你自己的 Claude、Codex 等账号。', 'Your own Gugu has no official models, cloud computers or phone push. Agents use your own Claude, Codex or other accounts.')}</p>
<button class="btn" type="button" data-ready>${t('准备好了', 'I’m ready')}</button></div>`,
  connect: () => `<div class="f">${steps(1)}<h2>${t('去 Supabase 点同意', 'Approve on Supabase')}</h2><ol class="need"><li><i>1</i><div><b>${t('选刚才新建的空组织', 'Pick the empty organization you made')}</b></div></li><li><i>2</i><div><b>${t('点 Authorize，会自动回到这里', 'Click Authorize and you come right back')}</b></div></li></ol>
<p class="hint">${t('我们会用它新建项目、装数据库和后台程序、设置登录邮件。装完自动撤销，不保存你的授权。', 'We use it to create the project, install the database and functions, and set up sign-in email. It is revoked automatically afterwards and never saved.')}</p>${approve('打开 Supabase', 'Open Supabase')}</div>`,
  denied: () => `<div class="f">${steps(1)}<h2>${t('还没有连上', 'Not connected yet')}</h2>${alert(state.denied === 'cancelled' ? t('你在 Supabase 上点了取消，什么都没有改动。', 'You cancelled on Supabase. Nothing was changed.') : t('和 Supabase 没有连上，什么都没有改动。', 'The connection to Supabase did not work. Nothing was changed.'))}${approve('再试一次', 'Try again')}</div>`,
  used: () => { const n = state.others; return `<div class="f">${steps(1)}<h2>${t(`这个组织里已经有 ${n} 个项目`, `This organization already has ${n} project${n === 1 ? '' : 's'}`)}</h2><p>${t(`你的同意对整个组织有效。换一个空的组织更稳妥，我们就碰不到这 ${n} 个项目。`, `Your approval covers the whole organization. An empty one is safer: we could not touch ${n === 1 ? 'this project' : `these ${n} projects`}.`)}</p>${approve('换一个组织', 'Choose another organization')}<button class="btn ghost" type="button" data-act="organization">${t('就用这个', 'Use this one')}</button>${problem()}</div>` },
  project: () => `<form data-act="project" data-text="project">${steps(2)}<div><label class="fl" for="n">${t('项目名', 'Project name')}</label><input class="ipt" id="n" name="name" value="${escape(text.project.name)}" required maxlength="40"></div>
<div><label class="fl" for="r">${t('放在哪个地区', 'Region')}</label><select class="ipt" id="r" name="region">${[['apac', '亚太', 'Asia Pacific'], ['americas', '美洲', 'Americas'], ['emea', '欧洲', 'Europe']].map(([code, a, b]) => `<option value="${code}"${code === text.project.region ? ' selected' : ''}>${t(a, b)}${code === nearest() ? t('（离你最近）', ' (closest to you)') : ''}</option>`).join('')}</select><p class="hint">${t('选离使用者近的，装完不能改。', 'Pick the one near your users. It cannot be changed later.')}</p></div>
${problem()}<button class="btn">${t('下一步', 'Next')}</button></form>`,
  mail: () => {
    const { provider, host, port, user, pass, from, to } = text.mail, other = provider === 'Other', wrong = error?.code === 'mail_domain'
    return `<form data-act="mail" data-text="mail">${steps(3)}<div><span class="fl">${t('用哪家发信', 'Email service')}</span><div class="seg">${['Resend', 'Brevo', 'Other'].map((name) => `<button type="button" data-provider="${name}" aria-pressed="${provider === name}">${name === 'Other' ? t('其他', 'Other') : name}</button>`).join('')}</div></div>
${other ? `<div class="two"><div><label class="fl" for="h">${t('发信服务器', 'SMTP server')}</label><input class="ipt" id="h" name="host" value="${escape(host)}" placeholder="smtp.example.com" required></div><div><label class="fl" for="p">${t('端口', 'Port')}</label><select class="ipt" id="p" name="port">${['465', '587'].map((n) => `<option${n === port ? ' selected' : ''}>${n}</option>`).join('')}</select></div></div>` : ''}
${provider !== 'Resend' ? `<div><label class="fl" for="u">${t('登录名', 'Username')}</label><input class="ipt" id="u" name="user" value="${escape(user)}" required></div>` : ''}
<div><label class="fl" for="k">${other ? t('密码', 'Password') : provider === 'Brevo' ? t('SMTP 密钥', 'SMTP key') : t('API 密钥', 'API key')}</label><input class="ipt" id="k" name="pass" type="password" autocomplete="off" value="${escape(pass)}" required>${other ? '' : `<p class="hint">${provider === 'Resend' ? link('https://resend.com/api-keys', '在 Resend 里新建一个', 'Create one in Resend') : link('https://app.brevo.com/settings/keys/smtp', '在 Brevo 里新建一个', 'Create one in Brevo')}</p>`}</div>
<div><label class="fl" for="f">${t('发件邮箱', 'Send from')}</label><input class="ipt" id="f" name="from" type="email" placeholder="no-reply@example.com" value="${escape(from)}"${wrong ? ' aria-invalid="true"' : ''} required>${wrong ? problem() : ''}</div>
<div><label class="fl" for="m">${t('你的邮箱，收测试信', 'Your email, for a test')}</label><input class="ipt" id="m" name="to" type="email" placeholder="you@example.com" value="${escape(to)}" required></div>
${wrong ? '' : problem()}<button class="btn">${error ? t('重试', 'Try again') : t('发一封测试信', 'Send a test email')}</button></form>`
  },
  code: () => `<form data-act="code">${steps(3)}<h2>${t('填测试信里的数字', 'Enter the code from the test email')}</h2><p>${t('已发到', 'Sent to')} <b>${escape(state.to)}</b></p><input class="ipt otp" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" aria-label="${t('6 位数字', '6-digit code')}"${error ? ' aria-invalid="true"' : ''} required>${problem()}<p class="hint">${t('没收到？看看垃圾邮件，或者', 'Nothing yet? Check spam, or')} <button class="lnk" type="button" data-act="change">${t('回去改设置', 'change the settings')}</button></p><button class="btn">${t('开始安装', 'Install')}</button></form>`,
  run: () => {
    const { run } = state
    if (!run.error) return `<div class="f">${steps(4)}${jobs(run)}</div>`
    return `<div class="f">${steps(4)}${jobs(run, true)}<div class="note bad" role="alert"><b>${t(`「${jobNames[run.job][0]}」这一步断了`, `“${jobNames[run.job][1]}” was interrupted`)}</b>${run.error.code === 'realtime' ? t('新服务器的实时消息还没准备好。过一两分钟再点继续。', 'Live messages on the new server are not ready yet. Wait a minute or two, then continue.') : t('装好的部分都在。点继续，从断开的地方接着装。', 'What is already installed is safe. Continue from where it stopped.')}</div><button class="btn" type="button" data-act="retry">${t('继续', 'Continue')}</button>${technical(run.error.detail)}</div>`
  },
  expired: () => `<div class="f">${steps(4)}${state.run ? jobs(state.run, true) : ''}<div class="note" role="alert"><b>${t('需要你再同意一次', 'Please approve once more')}</b>${t('我们不保存你的授权，中断后就没有了。再同意一次，会从断开的地方接着装。', 'We do not save your approval, so it was lost when the install stopped. Approve again and it continues from there.')}</div>${approve('打开 Supabase', 'Open Supabase')}</div>`,
  done: () => `<div class="f">${steps(5)}<div class="addr"><span class="fl">${t('你的服务器地址', 'Your server address')}</span><code>${escape(state.address).replace('.supabase.co', '<wbr>.supabase.co')}</code><button class="btn" type="button" data-copy>${t('复制地址', 'Copy address')}</button></div>
<ol class="need"><li><i>1</i><div><b>${link('https://gugu.nextmind.space/', '下载咕咕', 'Download Gugu')}</b><p>${t('电脑和手机都行，要 0.3.31 或更新的版本。', 'Desktop or phone, version 0.3.31 or later.')}</p></div></li><li><i>2</i><div><b>${t('在登录页点「连接到你自己部署的咕咕」', 'On the sign-in page, choose “Connect to your own Gugu”')}</b><p>${t('粘贴上面的地址，再用邮箱登录。', 'Paste the address above, then sign in with your email.')}</p></div></li><li><i>3</i><div><b>${t('把地址发给同事', 'Send the address to your team')}</b><p>${t('知道地址的人都能注册。人齐了可以', 'Anyone with the address can sign up. Once everyone is in, you can')} ${link('https://supabase.com/dashboard/project/_/auth/providers', '关掉注册', 'turn sign-up off')}${t('。', '.')}</p></div></li></ol>
${state.revoked ? `<p class="msg ok">✓ ${t('我们的权限已经收回，之后碰不到你的 Supabase。', 'Our access has been removed. We can no longer reach your Supabase.')}</p>` : `<div class="note" role="alert"><b>${t('还差一步：收回我们的权限', 'One last step: remove our access')}</b>${t('自动收回没有成功。在 Supabase 打开组织设置 → OAuth Apps → Authorized apps，找到 Gugu，点 Revoke access。', 'Removing it automatically did not work. In Supabase, open organization settings → OAuth Apps → Authorized apps, find Gugu and click Revoke access.')} ${link('https://supabase.com/dashboard/org/_/apps', '去收回', 'Open settings')}</div>`}</div>`,
}

let drawn = ''
function draw() {
  const view = state.view === 'start' && ready ? 'connect' : state.view, [title, sub] = left[view]()
  document.documentElement.lang = zh ? 'zh-CN' : 'en'
  document.title = t('部署你自己的咕咕', 'Deploy your own Gugu')
  lang.textContent = t('English', '中文')
  const html = `<div class="login-grid"><div class="login-l"><h1>${title}</h1><p>${sub}</p></div><div class="login-r">${right[view]()}</div></div>`
  // Redrawing the same thing would close an open detail and restart the spinner.
  if (html !== drawn) { app.innerHTML = html; drawn = html }
}
/** Keeps what is typed across a redraw. */
function keep() {
  const form = app.querySelector('form[data-text]')
  if (form) Object.assign(text[form.dataset.text], Object.fromEntries(new FormData(form)))
}
function show(next) {
  const moved = state?.view !== next.view
  state = next
  if (state.view === 'run') text.mail.pass = ''
  draw()
  if (moved) scrollTo(0, 0)
  clearTimeout(timer)
  if (state.view === 'run' && !state.run.error) timer = setTimeout(load, 2000)
}
async function load() {
  try { show(await (await fetch('/api/state')).json()) } catch { timer = setTimeout(load, 5000) }
}
async function act(name, body = {}) {
  if (sending) return
  sending = true
  for (const button of app.querySelectorAll('button')) button.disabled = true
  let next = null
  try {
    next = await (await fetch('/api/' + name, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
    error = next.error
  } catch { error = { code: 'other' } }
  sending = false
  drawn = ''
  if (next?.view) show(next); else draw()
}

app.addEventListener('submit', (event) => {
  event.preventDefault()
  keep()
  const form = event.target
  act(form.dataset.act, { ...text[form.dataset.text], ...Object.fromEntries(new FormData(form)) })
})
app.addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (!button || button.type === 'submit') return
  if ('ready' in button.dataset) { ready = true; draw(); scrollTo(0, 0) }
  else if (button.dataset.provider) { keep(); text.mail.provider = button.dataset.provider; error = null; draw() }
  else if ('copy' in button.dataset) navigator.clipboard.writeText(state.address).then(() => { button.textContent = t('已复制', 'Copied') })
  else if (button.dataset.act) act(button.dataset.act)
})
lang.addEventListener('click', () => { keep(); zh = !zh; draw() })
load()
