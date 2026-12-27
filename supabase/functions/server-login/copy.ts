// The sign-in page's text, in the two languages Gugu has. The page is opened in a browser that may never have seen
// Gugu, so the browser's own language list decides.
import type { MachineLimitRefusal } from './page.ts'

type Final = { title: string; body: string }

export type PageCopy = {
  htmlLang: string
  siteName: string
  brand: string
  steps: { check: string; email: string; done: string; label: string }
  machine: { name: string; system: string; user: string; from: string; at: string; code: string }
  /** Read by the script in the page; `{n}` is a number of minutes. */
  time: { justNow: string; ago: string; left: string; over: string }
  deny: { button: string; busy: string }
  /** HTML. */
  warning: string
  codeEntry: { title: string; heading: string; /** HTML. */ body: string; label: string; next: string; notFound: string; gone: string }
  signIn: {
    title: string; heading: string; email: string; send: string; sending: string
    validFor: (time: string) => string; fifteenMinutes: string
    needEmail: string; tooOften: string; notSent: string
  }
  otp: {
    heading: string; sentTo: (address: string) => string; resent: string
    label: string; allow: (host: string) => string; allowing: string; thisMachine: string
    resend: string; change: string; wrong: string
  }
  /** Where the installation offers phone sign-in: the first step, and what differs for a code sent by text. */
  phone: {
    step: string; textStep: string; field: string; need: string; notSent: string
    heading: string; resent: string; change: string; wrong: string
  }
  machineLimit: (refusal: MachineLimitRefusal | null | undefined) => string
  thisServer: string
  /** HTML; `host` and `limit` come in escaped. */
  final: {
    approved: (host: string) => Final; alreadyApproved: Final; denied: Final; expired: Final; failed: Final; error: Final
    machineLimit: (host: string, limit: string) => Final
  }
}

export const zh: PageCopy = {
  htmlLang: 'zh-CN',
  siteName: '咕咕',
  brand: '咕咕 · 服务器登录',
  steps: { check: '核对机器', email: '邮箱验证', done: '完成', label: '进度' },
  machine: { name: '机器名', system: '系统', user: '系统用户', from: '从这个地址发起', at: '发起时间', code: '短码' },
  time: { justNow: '刚刚', ago: '{n} 分钟前', left: '还剩 {n} 分钟', over: '已过期' },
  deny: { button: '不是我发起的，拒绝', busy: '正在拒绝…' },
  warning: `只有当你自己<b>刚刚</b>在这台机器上安装了咕咕 server 或运行了它的登录命令，才点「允许」。
别人发给你的链接或短码，一律拒绝 —— 允许之后，这台机器就能以你的身份运行智能体、使用你的额度。`,
  codeEntry: {
    title: '输入短码',
    heading: '输入终端里的短码',
    body: '在服务器上安装咕咕 server（或运行它的登录命令）后，终端里会打出一串短码，形如 <span class="code">ABCD-EFGH</span>。',
    label: '短码',
    next: '下一步',
    notFound: '没有找到这个短码。核对一下服务器终端里打出来的那一串（形如 ABCD-EFGH）。',
    gone: '这个短码已经失效。回到服务器终端，用最新打出来的链接再打开一次。',
  },
  signIn: {
    title: '允许一台服务器登录',
    heading: '一台服务器请求登录你的咕咕账号',
    email: '你的咕咕登录邮箱',
    send: '发送验证码',
    sending: '正在发送…',
    validFor: (time) => `短码有效期：${time}。`,
    fifteenMinutes: '15 分钟',
    needEmail: '请填写邮箱。',
    tooOften: '发送太频繁，请稍等一分钟再试。',
    notSent: '验证码没发出去：这个邮箱可能还没有咕咕账号。',
  },
  otp: {
    heading: '输入邮箱里的验证码',
    sentTo: (address) => `验证码已发到 ${address}。`,
    resent: '已重新发送，请查收最新的那封邮件。',
    label: '验证码',
    allow: (host) => `允许 ${host} 登录`,
    allowing: '正在确认…',
    thisMachine: '这台机器',
    resend: '没收到？重新发送',
    change: '换一个邮箱',
    wrong: '验证码不对或已过期。检查最新那封邮件，或点「没收到？重新发送」。',
  },
  phone: {
    step: '身份验证',
    textStep: '短信验证',
    field: '你的咕咕登录手机号或邮箱',
    need: '请填写手机号或邮箱。',
    notSent: '验证码没发出去：这个手机号可能还没有咕咕账号。',
    heading: '输入短信里的验证码',
    resent: '已重新发送，请查收最新的那条短信。',
    change: '换一个手机号',
    wrong: '验证码不对或已过期。检查最新那条短信，或点「没收到？重新发送」。',
  },
  // 与客户端 packages/core/src/cloud/machineLimit.ts 同一套措辞。
  machineLimit: (refusal) => {
    if (refusal?.limit === 'tunnel') {
      return `经咕咕云连接（远程隧道）的咕咕 server 最多 ${refusal.max} 台，你已经连了 ${refusal.used} 台。从咕咕桌面用远程 SSH 添加的机器不占这个名额。`
    }
    if (refusal?.limit === 'total') return `你的账号最多连 ${refusal.max} 台咕咕 server，已经连了 ${refusal.used} 台。`
    return '你的账号连的咕咕 server 已经到上限了。'
  },
  thisServer: '这台服务器',
  final: {
    approved: (host) => ({
      title: '已允许',
      body: `${host} 会在几秒内完成登录，之后出现在咕咕的设备列表和「在哪跑」里。可以关掉这个页面，回到服务器终端看结果。`,
    }),
    alreadyApproved: { title: '已经允许过了', body: '这台服务器已经完成登录，可以关掉这个页面。' },
    denied: { title: '已拒绝', body: '这次登录请求已被拒绝，那台机器不会登上你的账号。' },
    expired: {
      title: '短码已过期',
      body: '短码 15 分钟内有效。回到服务器终端，按里面的提示重新登录，再打开新的链接。',
    },
    failed: {
      title: '没能完成',
      body: '这次请求已经失效。回到服务器终端，按里面的提示重新登录，再打开新的链接。',
    },
    error: { title: '出错了', body: '暂时没法处理这次请求，请稍后刷新重试。' },
    machineLimit: (host, limit) => ({
      title: '机器数到上限了',
      body:
        `${limit}${host} 这次没有登上你的账号。` +
        '在咕咕桌面「设置 → 设备」里移除一台不用的机器，或在「设置 → 订阅」升级会员，' +
        '然后回到服务器终端，按里面的提示重新登录。',
    }),
  },
}

export const en: PageCopy = {
  htmlLang: 'en',
  siteName: 'Gugu',
  brand: 'Gugu · Server sign-in',
  steps: { check: 'Check machine', email: 'Verify email', done: 'Done', label: 'Progress' },
  machine: { name: 'Machine', system: 'System', user: 'System user', from: 'Requested from', at: 'Requested at', code: 'Code' },
  time: { justNow: 'just now', ago: '{n} min ago', left: 'This code is valid for {n} more min.', over: 'This code has expired.' },
  deny: { button: 'Not me, deny', busy: 'Denying…' },
  warning: `Allow only if you <b>just</b> installed Gugu server or ran its login command on this machine yourself.
Deny any link or code someone else sent you. Once allowed, this machine can run agents as you and use your credits.`,
  codeEntry: {
    title: 'Enter code',
    heading: 'Enter the code from the terminal',
    body: 'After you install Gugu server (or run its login command), the server’s terminal prints a code like <span class="code">ABCD-EFGH</span>.',
    label: 'Code',
    next: 'Next',
    notFound: 'This code was not found. Check the one printed in the server’s terminal (like ABCD-EFGH).',
    gone: 'This code is no longer valid. Open the latest link printed in the server’s terminal.',
  },
  signIn: {
    title: 'Allow a server to sign in',
    heading: 'A server wants to sign in to your Gugu account',
    email: 'Your Gugu email',
    send: 'Send code',
    sending: 'Sending…',
    // The time the script fills in is the whole sentence here (`time.left`, `time.over`).
    validFor: (time) => time,
    fifteenMinutes: 'This code is valid for 15 min.',
    needEmail: 'Enter your email.',
    tooOften: 'Too many requests. Wait a minute and try again.',
    notSent: 'The code was not sent. This email may not have a Gugu account.',
  },
  otp: {
    heading: 'Enter the code from your email',
    sentTo: (address) => `A verification code was sent to ${address}.`,
    resent: 'Sent again. Use the code in the latest email.',
    label: 'Verification code',
    allow: (host) => `Allow ${host}`,
    allowing: 'Confirming…',
    thisMachine: 'this machine',
    resend: 'Didn’t get it? Send again',
    change: 'Use another email',
    wrong: 'The code is wrong or expired. Check the latest email, or send it again.',
  },
  phone: {
    step: 'Verify it’s you',
    textStep: 'Verify phone',
    field: 'Your Gugu phone number or email',
    need: 'Enter your phone number or email.',
    notSent: 'The code was not sent. This number may not have a Gugu account.',
    heading: 'Enter the code from the text message',
    resent: 'Sent again. Use the code in the latest message.',
    change: 'Use another number',
    wrong: 'The code is wrong or expired. Check the latest message, or send it again.',
  },
  machineLimit: (refusal) => {
    if (refusal?.limit === 'tunnel') {
      return `You can connect up to ${refusal.max} Gugu servers through Gugu Cloud (remote tunnel), and ${refusal.used} are connected. Machines added over Remote SSH from the desktop app do not count. `
    }
    if (refusal?.limit === 'total') return `Your account can connect up to ${refusal.max} Gugu servers, and ${refusal.used} are connected. `
    return 'Your account has reached its Gugu server limit. '
  },
  thisServer: 'This server',
  final: {
    approved: (host) => ({
      title: 'Allowed',
      body: `${host} will finish signing in within seconds, then show up in your devices and where agents run. You can close this page and go back to the server’s terminal.`,
    }),
    alreadyApproved: { title: 'Already allowed', body: 'This server has finished signing in. You can close this page.' },
    denied: { title: 'Denied', body: 'This sign-in request was denied. The machine will not sign in to your account.' },
    expired: {
      title: 'Code expired',
      body: 'Codes are valid for 15 minutes. Go back to the server’s terminal, sign in again as it says there, and open the new link.',
    },
    failed: {
      title: 'Not completed',
      body: 'This request is no longer valid. Go back to the server’s terminal, sign in again as it says there, and open the new link.',
    },
    error: { title: 'Something went wrong', body: 'This request could not be handled right now. Refresh the page later.' },
    machineLimit: (host, limit) => ({
      title: 'Machine limit reached',
      body:
        `${limit}${host} was not signed in to your account. ` +
        'In the Gugu desktop app, remove a machine you no longer use in Settings → Devices, or upgrade in Settings → Subscriptions, ' +
        'then go back to the server’s terminal and sign in again as it says there.',
    }),
  },
}

/** The first of the browser's languages Gugu has; English for a reader of neither. */
export function pageCopy(acceptLanguage: string | null): PageCopy {
  const wanted = (acceptLanguage ?? '').split(',').map((entry) => {
    const [tag, ...params] = entry.trim().toLowerCase().split(';')
    const q = params.map((param) => param.trim()).find((param) => param.startsWith('q='))
    return { language: tag.split('-')[0], q: q ? Number(q.slice(2)) : 1 }
  })
  const first = wanted.filter(({ language, q }) => q > 0 && (language === 'zh' || language === 'en')).sort((a, b) => b.q - a.q)[0]
  return first?.language === 'zh' ? zh : en
}
