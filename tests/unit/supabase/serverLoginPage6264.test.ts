// #6264 咕咕 server「链接 + 短码」登录的确认页:三步(核对机器 → 邮箱验证 → 完成)、防钓鱼提示、转义、没带短码时让人输入。
import { describe, expect, it } from 'vitest'
import {
  codeEntryStep,
  emailStep,
  finalPage,
  machineCard,
  normalizeUserCode,
  otpStep,
  requestState,
  signInAddress,
  type LoginView,
} from '../../../supabase/functions/server-login/page'
import { en, pageCopy, zh } from '../../../supabase/functions/server-login/copy'

const view: LoginView = {
  machine: { hostname: 'gpu-01<script>', platform: 'linux', arch: 'x64', user: 'alice' },
  requester_ip: '203.0.113.7',
  status: 'pending',
  created_at: '2026-09-23T10:00:00.000Z',
  expires_at: '2026-09-23T10:15:00.000Z',
}

describe('server-login 确认页', () => {
  // The command is `gugu-server` or `gugu-server-beta`, by the server's channel. The terminal prints the right one.
  it('names no command', () => {
    for (const copy of [zh, en]) {
      const said = [copy.warning, copy.codeEntry.body, copy.final.expired.body, copy.final.failed.body, copy.final.machineLimit('box', '').body]
      expect(said.filter((text) => /gugu-server|<code>/.test(text))).toEqual([])
    }
  })

  it('短码容忍大小写、空格、横线', () => {
    expect(normalizeUserCode(' abcd efgh ')).toBe('ABCD-EFGH')
    expect(normalizeUserCode('ABCD-EFG')).toBe('')
  })

  it('机器卡片把机器名、系统、用户、来源地址、时间、短码摆清楚,内容一律转义', () => {
    const card = machineCard(zh, view, 'ABCD-EFGH')
    expect(card).toContain('gpu-01&lt;script&gt;')
    expect(card).not.toContain('<script>')
    expect(card).toContain('Linux · x64')
    expect(card).toContain('203.0.113.7')
    expect(card).toContain('datetime="2026-09-23T10:00:00.000Z"')
    expect(card).toContain('2026-09-23 10:00 UTC')
    expect(card).toContain('ABCD-EFGH')
  })

  it('第一步:进度在「核对机器」,防钓鱼提示在按钮之前,可以拒绝', () => {
    const html = emailStep(zh, view, 'ABCD-EFGH')
    expect(html).toContain('aria-current="step"><span>1</span>核对机器')
    expect(html.indexOf('别人发给你的链接或短码，一律拒绝')).toBeLessThan(html.indexOf('发送验证码'))
    expect(html).toContain('不是我发起的，拒绝')
    expect(html).toContain('data-left')
  })

  it('第二步:允许按钮写明是哪台机器;能重新发送、换邮箱', () => {
    const html = otpStep(zh, view, 'ABCD-EFGH', 'me@x.y', { resent: true })
    expect(html).toContain('aria-current="step"><span>2</span>邮箱验证')
    expect(html).toContain('允许 gpu-01&lt;script&gt; 登录')
    expect(html).toContain('已重新发送')
    expect(html).toContain('没收到？重新发送')
    expect(html).toContain('href="?code=ABCD-EFGH"')
    expect(html).toContain('autocomplete="one-time-code"')
  })

  it('没带短码 / 短码不对:让人把终端里的短码输进来', () => {
    const html = codeEntryStep(zh, 'zzz"><b>', '没有找到这个短码。')
    expect(html).toContain('<form method="get">')
    expect(html).toContain('value="zzz&quot;&gt;&lt;b&gt;"')
    expect(html).toContain('没有找到这个短码。')
  })

  it('结局页:允许 / 拒绝 / 过期各说清下一步', () => {
    expect(finalPage(zh, 'approved', 'gpu-01')).toContain('gpu-01 会在几秒内完成登录')
    expect(finalPage(zh, 'approved', 'gpu-01')).toContain('aria-current="step"><span>3</span>完成')
    expect(finalPage(zh, 'approved', 'gpu-01')).toContain('<span>2</span>邮箱验证')
    expect(finalPage(zh, 'approved', 'gpu-01', null, zh.phone.textStep)).toContain('<span>2</span>短信验证')
    expect(finalPage(zh, 'denied')).toContain('那台机器不会登上你的账号')
    expect(finalPage(zh, 'expired')).toContain('回到服务器终端，按里面的提示重新登录')
  })

  it('机器上限:只在碰到时说,说清是哪条上限、用了几台、下一步去哪', () => {
    const tunnel = finalPage(zh, 'machineLimit', 'gpu-01<b>', { limit: 'tunnel', used: 3, max: 3 })
    expect(tunnel).toContain('机器数到上限了')
    expect(tunnel).toContain('远程隧道')
    expect(tunnel).toContain('最多 3 台，你已经连了 3 台')
    expect(tunnel).toContain('远程 SSH 添加的机器不占这个名额')
    expect(tunnel).toContain('gpu-01&lt;b&gt; 这次没有登上你的账号')
    expect(tunnel).toContain('设置 → 设备')
    expect(tunnel).toContain('设置 → 订阅')
    expect(zh.machineLimit({ limit: 'total', used: 10, max: 10 })).toBe('你的账号最多连 10 台咕咕 server，已经连了 10 台。')
    // 重新打开链接时库里只剩 refused 这个状态:没有数字也要说清是上限。
    expect(finalPage(zh, 'machineLimit')).toContain('已经到上限了')
  })

  it('机器卡片不展示 machine_id(只用来判上限)', () => {
    const card = machineCard(zh, { ...view, machine: { ...view.machine, machine_id: 'abc123machine' } }, 'ABCD-EFGH')
    expect(card).not.toContain('abc123machine')
  })
})

describe('server-login 请求此刻在哪一步(确认页与咕咕 App 共用)', () => {
  const before = new Date('2026-09-23T10:05:00.000Z').getTime()
  const after = new Date('2026-09-23T10:20:00.000Z').getTime()

  it('pending 且没过期才能批;过期按时间判,不等库里改状态', () => {
    expect(requestState(view, before)).toBe('pending')
    expect(requestState(view, after)).toBe('expired')
  })

  it('已批准 / 已领取都算已批准;拒绝、超上限照库里的状态,与过没过期无关', () => {
    expect(requestState({ ...view, status: 'approved' }, after)).toBe('approved')
    expect(requestState({ ...view, status: 'consumed' }, before)).toBe('approved')
    expect(requestState({ ...view, status: 'denied' }, before)).toBe('denied')
    expect(requestState({ ...view, status: 'refused' }, after)).toBe('refused')
  })
})

describe('server-login page language', () => {
  const pages = (copy: typeof zh) => {
    const total = { limit: 'total', used: 3, max: 3 } as const
    const tunnel = { limit: 'tunnel', used: 3, max: 3 } as const
    return [
      codeEntryStep(copy), codeEntryStep(copy, 'x', copy.codeEntry.notFound), codeEntryStep(copy, '', copy.codeEntry.gone),
      emailStep(copy, view, 'ABCD-EFGH', copy.signIn.notSent),
      otpStep(copy, view, 'ABCD-EFGH', 'me@x.y', { resent: true, error: copy.otp.wrong }),
      otpStep(copy, { ...view, machine: {} }, 'ABCD-EFGH', 'me@x.y', { error: copy.signIn.tooOften }),
      emailStep(copy, view, 'ABCD-EFGH', copy.signIn.needEmail),
      ...(['approved', 'alreadyApproved', 'denied', 'expired', 'failed', 'error', 'machineLimit'] as const).map((kind) => finalPage(copy, kind)),
      finalPage(copy, 'machineLimit', 'gpu-01', total), finalPage(copy, 'machineLimit', 'gpu-01', tunnel),
    ]
  }

  it('writes every page in English without a Chinese character', () => {
    for (const html of pages(en)) {
      // The stylesheet names fonts only; everything else is read by a person or the page's script.
      expect(html).not.toMatch(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/)
      expect(html).toContain('<html lang="en">')
    }
    for (const html of pages(zh)) expect(html).toContain('<html lang="zh-CN">')
  })

  it('says how long the code lasts in one sentence, before and after the script fills it in', () => {
    expect(emailStep(en, view, 'ABCD-EFGH')).toMatch(/<p class="note"><time [^>]*data-left>This code is valid for 15 min\.<\/time><\/p>/)
    expect([en.time.left, en.time.over]).toEqual(['This code is valid for {n} more min.', 'This code has expired.'])
    expect(emailStep(zh, view, 'ABCD-EFGH')).toMatch(/短码有效期：<time [^>]*data-left>15 分钟<\/time>。/)
  })

  it('takes the first language of the browser it has, in the order the browser prefers', () => {
    expect(pageCopy('zh-CN,zh;q=0.9,en;q=0.8')).toBe(zh)
    expect(pageCopy('en-US,en;q=0.9,zh-CN;q=0.8')).toBe(en)
    expect(pageCopy('en;q=0.5, zh-TW;q=0.9')).toBe(zh)
    expect(pageCopy('fr-FR,fr;q=0.9,zh;q=0.4')).toBe(zh)
    for (const other of ['fr-FR,fr;q=0.9', '*', '', null]) expect(pageCopy(other)).toBe(en)
  })

  it('styles the title of a page that could not go on as a title, not as the caution box', () => {
    for (const kind of ['expired', 'failed', 'machineLimit'] as const) {
      const shown = finalPage(en, kind, 'box')
      expect(shown).toContain('<h1 class="warn">')
      expect(shown).not.toMatch(/(^|[}\s,])\.warn\{/m)
    }
  })
})

describe('server-login where phone sign-in is offered', () => {
  it('reads what was typed as an email or a mainland number', () => {
    expect(signInAddress(' Me@X.y ', true)).toBe('me@x.y')
    for (const typed of ['138 0013-8000', '+86 13800138000', '8613800138000']) expect(signInAddress(typed, true)).toBe('+8613800138000')
    for (const typed of ['', 'alice', '12345', '+85261234567', '+86 abc']) expect(signInAddress(typed, true)).toBe('')
  })

  it('takes email only where it is not offered, as before', () => {
    expect(signInAddress(' 13800138000 ', false)).toBe('13800138000')
    expect(emailStep(zh, view, 'ABCD-EFGH')).toContain('type="email"')
    expect(emailStep(zh, view, 'ABCD-EFGH')).not.toContain('手机号')
  })

  it('asks for either, and speaks of the text message once a number was used', () => {
    for (const copy of [zh, en]) {
      const first = emailStep(copy, view, 'ABCD-EFGH', undefined, true)
      expect(first).toContain(copy.phone.field)
      expect(first).toContain('type="text"')
      expect(first).toContain(`aria-current="step"><span>1</span>${copy.steps.check}`)
      const second = otpStep(copy, view, 'ABCD-EFGH', '+8613800138000', { resent: true })
      expect(second).toContain(`aria-current="step"><span>2</span>${copy.phone.textStep}`)
      for (const said of [copy.phone.heading, copy.phone.resent, copy.phone.change]) expect(second).toContain(said)
    }
  })
})
