// Test emails. This machine sends mail for strangers, so the text is fixed and only public mail servers are reached.
import { lookup } from 'node:dns/promises'
import { BlockList } from 'node:net'
import { createTransport } from 'nodemailer'
import { StepError } from './supabase.mjs'

const providers = {
  Resend: { host: 'smtp.resend.com', port: 465, user: 'resend' },
  Brevo: { host: 'smtp-relay.brevo.com', port: 587 },
}
const address = /^[^\s@<>"',;:\\()[\]]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
const line = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\r\n\0]/.test(value)

/** The settings a form names, or null when one of them cannot be right. */
export function mailSettings(form) {
  const preset = Object.hasOwn(providers, form.provider) ? providers[form.provider] : form.provider === 'Other' ? {} : null
  if (!preset) return null
  const mail = { host: form.host, user: form.user, ...preset, port: preset.port ?? Number(form.port), pass: form.pass, from: form.from, to: form.to }
  const valid = line(mail.host, 253) && hostname.test(mail.host) && [465, 587].includes(mail.port) && line(mail.user, 320) && line(mail.pass, 1024)
    && line(mail.from, 254) && address.test(mail.from) && line(mail.to, 254) && address.test(mail.to)
  return valid ? mail : null
}

// Everything that is not the public IPv4 internet (IANA special-purpose registry).
const closed = new BlockList()
for (const [network, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  closed.addSubnet(network, bits)
}
export const isPublic = (ip) => !closed.check(ip)

/** Sends the code with exactly the settings the installation will use. */
export async function sendCode(mail, code) {
  const found = await lookup(mail.host, { family: 4, all: true }).catch(() => [])
  // Connect to an address that was checked: asking the name again could give another one.
  if (!found.length || !found.every((entry) => isPublic(entry.address))) throw new StepError('mail_connect')
  const transport = createTransport({
    host: found[0].address, port: mail.port, secure: mail.port === 465, requireTLS: true, tls: { servername: mail.host },
    auth: { user: mail.user, pass: mail.pass }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
    disableFileAccess: true, disableUrlAccess: true,
  })
  try {
    await transport.sendMail({ from: { name: 'Gugu', address: mail.from }, to: mail.to, subject: '咕咕测试信 / Gugu test email', text: `${code}\n\n把这 6 位数字填回安装页面。\nEnter this 6-digit code on the installation page.\n` })
  } catch (error) {
    if (error.code === 'EAUTH') throw new StepError('mail_auth')
    if (error.responseCode && /verif/i.test(error.response ?? '')) throw new StepError('mail_domain')
    if (error.responseCode) throw new StepError('mail_refused', 'the mail server answered ' + error.responseCode)
    throw new StepError('mail_connect')
  } finally {
    transport.close()
  }
}
