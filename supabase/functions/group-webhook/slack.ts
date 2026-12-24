// Slack incoming-webhook payloads → Markdown, for POST /group-webhook/<token>/slack (#420).
//
// A subset ported from Zulip (https://github.com/zulip/zulip), Apache License 2.0, Copyright Kandra Labs, Inc. and
// contributors: zerver/webhooks/slack_incoming/view.py and zerver/data_import/slack_message_conversion.py
// (render_block, render_attachment, convert_link_format, convert_mailto_format, convert_slack_formatting,
// process_slack_block_and_attachment). Changes from the original:
//   * TypeScript, no validation library: a field of an unexpected shape is skipped, not refused.
//   * Mentions stay plain text: <!channel> / <!here> / <!everyone> become @channel / @here / @everyone, <@U1|ann>
//     becomes @ann. Who a webhook's message points at is set on the webhook itself.
//   * Like the import path, the top-level text is kept when there are no blocks; attachments are appended. An empty
//     attachment falls back to its `fallback` text. Image URLs are written as plain links.
//   * Link targets and code are set aside before the bold/italic/strike rewrite, so a URL keeps its underscores.
//   * Slack's &amp; &lt; &gt; escapes are undone at the end.

type Fields = Record<string, unknown>

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '')
const isWebUrl = (value: unknown): value is string => typeof value === 'string' && /^(https?|ftp):\/\/[^\s<>]+$/i.test(value)
const joinPieces = (pieces: string[]): string =>
  pieces.map((piece) => piece.trim()).filter((piece) => piece !== '').join('\n\n')

/** A Block Kit text object: plain_text or mrkdwn. */
function textObject(value: unknown, plainOnly = false): string {
  if (!isObject(value) || typeof value.text !== 'string') return ''
  if (value.type === 'plain_text' || (!plainOnly && value.type === 'mrkdwn')) return value.text
  return ''
}

function renderElement(element: unknown): string {
  // Only images: interactive elements have nothing to show here.
  if (!isObject(element) || element.type !== 'image' || !isWebUrl(element.image_url)) return ''
  const alt = stringOf(element.alt_text)
  return alt ? `[${alt}](${element.image_url})` : element.image_url
}

/** null: a rich_text block, which this conversion cannot render (the caller falls back to the payload's text). */
export function renderBlock(block: unknown): string | null {
  if (!isObject(block)) return ''
  switch (block.type) {
    case 'rich_text':
      return null
    case 'context':
      return Array.isArray(block.elements)
        ? joinPieces(block.elements.map((element) =>
          isObject(element) && element.type === 'image' ? renderElement(element) : textObject(element)))
        : ''
    case 'divider':
      return '----'
    case 'header': {
      const text = textObject(block.text, true)
      return text ? '## ' + text : ''
    }
    case 'image': {
      if (!isWebUrl(block.image_url)) return ''
      const label = textObject(block.title, true) || stringOf(block.alt_text)
      return label ? `[${label}](${block.image_url})` : block.image_url
    }
    case 'section': {
      const pieces = [textObject(block.text)]
      if (block.accessory !== undefined) pieces.push(renderElement(block.accessory))
      if (Array.isArray(block.fields)) {
        const fields = block.fields.map((field) => textObject(field)).filter((text) => text !== '')
        if (fields.length === 1) {
          pieces.push(fields[0])
        } else if (fields.length > 1) {
          // Slack lays fields out in two columns. A table cell cannot hold a newline or a pipe.
          const cells = fields.map((text) => text.replace(/\n/g, ' ').replace(/\|/g, ' '))
          let table = '| | |\n|-|-|\n'
          for (let n = 0; n < cells.length; n += 2) table += `| ${cells[n]} | ${cells[n + 1] ?? ''} |\n`
          pieces.push(table)
        }
      }
      return joinPieces(pieces)
    }
    default:
      // actions, input, file, video, call, … carry nothing to show.
      return ''
  }
}

function attachmentTime(ts: unknown): string {
  const seconds = typeof ts === 'number' ? ts : typeof ts === 'string' ? Number(ts) : NaN
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 32503680000) return ''
  return new Date(Math.floor(seconds) * 1000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
}

export function renderAttachment(attachment: unknown): string {
  if (!isObject(attachment)) return ''
  const pieces: string[] = []
  const title = stringOf(attachment.title)
  if (title) pieces.push(isWebUrl(attachment.title_link) ? `## [${title}](${attachment.title_link})` : `## ${title}`)
  pieces.push(stringOf(attachment.pretext), stringOf(attachment.text))
  if (Array.isArray(attachment.fields)) {
    const lines: string[] = []
    for (const field of attachment.fields) {
      if (!isObject(field)) continue
      const name = stringOf(field.title)
      const value = stringOf(field.value)
      if (name && value) lines.push(`*${name}*: ${value}`)
      else if (name) lines.push(`*${name}*`)
      else if (value) lines.push(value)
    }
    pieces.push(lines.join('\n'))
  }
  if (Array.isArray(attachment.blocks)) {
    // A rich_text block inside an attachment has no text to fall back on; it is skipped.
    for (const block of attachment.blocks) pieces.push(renderBlock(block) ?? '')
  }
  if (isWebUrl(attachment.image_url)) pieces.push(attachment.image_url)
  pieces.push(stringOf(attachment.footer), attachmentTime(attachment.ts))
  const rendered = joinPieces(pieces)
  return rendered || stringOf(attachment.fallback).trim()
}

/** Slack's angle-bracket tokens: links, mailto, user / channel / group mentions, dates. */
export function replaceSlackTokens(text: string, setAside: (markdown: string) => string = (markdown) => markdown): string {
  return text.replace(/<([^<>\n]+)>/g, (whole, inner: string) => {
    const bar = inner.indexOf('|')
    const target = bar < 0 ? inner : inner.slice(0, bar)
    const label = bar < 0 ? '' : inner.slice(bar + 1)
    if (target === '!channel' || target === '!here' || target === '!everyone') return '@' + target.slice(1)
    if (target.startsWith('!subteam^')) return label || '@' + target.slice('!subteam^'.length)
    if (target.startsWith('!date^')) return label
    if (target.startsWith('@')) return '@' + (label || target.slice(1))
    if (target.startsWith('#')) return '#' + (label || target.slice(1))
    if (/^mailto:[^\s@]+@[^\s@]+$/i.test(target)) return setAside(target)
    if (isWebUrl(target)) return label ? `[${label}](${setAside(target)})` : setAside(target)
    return whole
  })
}

// Zulip's patterns: a marker pair counts only between punctuation, space, symbols or a line edge.
const BOLD = /((?![*`@\\\p{Pf}\p{Pe}])[\p{P}\p{Zs}\p{S}]|^)(\*)([^*]+)(\*)((?![*`@\\\p{Pi}\p{Ps}])(?=[\p{P}\p{Zs}\p{S}]|$))/gmu
const STRIKE = /((?![~`@\\\p{Pf}\p{Pe}])[\p{P}\p{Zs}\p{S}]|^)(~)([^~]+)(~)((?![~`@\\\p{Pi}\p{Ps}])(?=[\p{P}\p{Zs}\p{S}]|$))/gmu
const ITALIC = /((?![_`@\\\p{Pf}\p{Pe}])[\p{P}\p{Zs}\p{S}]|^)(_)([^_]+)(_)((?![_`@\\\p{Pi}\p{Ps}])(?=[\p{P}\p{Zs}\p{S}]|$))/gmu

export function convertSlackFormatting(text: string): string {
  const rewrite = (value: string, pattern: RegExp, marker: string) =>
    value.replace(pattern, (_whole, before: string, _open: string, inner: string) => before + marker + inner + marker)
  return rewrite(rewrite(rewrite(text, BOLD, '**'), STRIKE, '~~'), ITALIC, '*')
}

/** The Markdown for one Slack incoming-webhook payload; '' when it has nothing to show or carries a NUL (refused). */
export function slackToMarkdown(payload: unknown): string {
  if (!isObject(payload)) return ''
  const text = stringOf(payload.text)
  let pieces: string[] = []
  if (Array.isArray(payload.blocks) && payload.blocks.length > 0) {
    const rendered = payload.blocks.map(renderBlock)
    pieces = rendered.includes(null) ? [text] : rendered as string[]
  }
  if (pieces.every((piece) => piece.trim() === '')) pieces = [text]
  if (Array.isArray(payload.attachments)) pieces.push(...payload.attachments.map(renderAttachment))
  const body = joinPieces(pieces)
  // NUL marks a piece set aside below: text that already carries one could name a piece it never sent.
  if (body === '' || body.includes('\u0000')) return ''

  // Code and link targets are not formatting: set them aside, rewrite the rest, put them back.
  const kept: string[] = []
  const setAside = (markdown: string) => `\u0000${kept.push(markdown) - 1}\u0000`
  let work = body.replace(/```[\s\S]*?```|`[^`\n]+`/g, setAside)
  work = replaceSlackTokens(work, setAside)
  work = convertSlackFormatting(work)
  work = work.replace(/\u0000(\d+)\u0000/g, (_whole, index: string) => kept[Number(index)])
  return work.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
}
