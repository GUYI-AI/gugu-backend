// #420 Slack incoming-webhook payloads → Markdown (the /slack route of group-webhook). Expected outputs follow the
// Zulip conversion the module ports (zerver/data_import/slack_message_conversion.py), with gugu's mention rules.
import { describe, expect, it } from 'vitest'
import {
  convertSlackFormatting,
  renderAttachment,
  renderBlock,
  replaceSlackTokens,
  slackToMarkdown,
} from '../../../supabase/functions/group-webhook/slack'

describe('Slack text formatting', () => {
  it('maps bold, italic and strike between word boundaries only', () => {
    expect(convertSlackFormatting('*Deploy* failed on _staging_, ~old~ run')).toBe('**Deploy** failed on *staging*, ~~old~~ run')
    expect(convertSlackFormatting('snake_case_name and 2*3*4')).toBe('snake_case_name and 2*3*4')
    expect(convertSlackFormatting('*a* *b*')).toBe('**a** **b**')
  })

  it('turns links into Markdown and keeps channel-wide mentions as plain text', () => {
    expect(replaceSlackTokens('see <https://ci.example/run/1|run 1> or <https://ci.example>')).toBe(
      'see [run 1](https://ci.example/run/1) or https://ci.example')
    expect(replaceSlackTokens('<!channel> <!here> <!everyone> <@U024BE7LH|ann> <@U024BE7LH> <#C1|ops>')).toBe(
      '@channel @here @everyone @ann @U024BE7LH #ops')
    expect(replaceSlackTokens('<mailto:ops@example.com|ops> <!subteam^S1|@oncall> <!date^1392734382^{date}|Feb 18>')).toBe(
      'mailto:ops@example.com @oncall Feb 18')
    expect(replaceSlackTokens('<javascript:alert(1)|x> a <b')).toBe('<javascript:alert(1)|x> a <b')
  })
})

describe('slackToMarkdown', () => {
  it('a text payload: links, formatting, entities; a URL and code keep their underscores and stars', () => {
    expect(slackToMarkdown({
      text: '*Build* <https://ci.example/_next_/a_b|log> `*raw*` &lt;main&gt; &amp; _done_',
    })).toBe('**Build** [log](https://ci.example/_next_/a_b) `*raw*` <main> & *done*')
  })

  it('blocks replace the fallback text: header, section text and two-column fields, divider, context, image', () => {
    const markdown = slackToMarkdown({
      text: 'fallback only',
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: 'Deploy finished' } },
        { type: 'section', text: { type: 'mrkdwn', text: '*api* is live' },
          fields: [{ type: 'mrkdwn', text: '*Env*' }, { type: 'mrkdwn', text: 'staging' }, { type: 'plain_text', text: 'a|b' }] },
        { type: 'divider' },
        { type: 'context', elements: [{ type: 'mrkdwn', text: 'by ci' }, { type: 'image', image_url: 'https://img.example/a.png', alt_text: 'ci' }] },
        { type: 'image', image_url: 'https://img.example/chart.png', alt_text: 'chart' },
        { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open' } }] },
      ],
    })
    expect(markdown).toBe([
      '## Deploy finished',
      '**api** is live\n\n| | |\n|-|-|\n| **Env** | staging |\n| a b |  |',
      '----',
      'by ci\n\n[ci](https://img.example/a.png)',
      '[chart](https://img.example/chart.png)',
    ].join('\n\n'))
  })

  it('a rich_text block falls back to the payload text', () => {
    expect(slackToMarkdown({ text: 'plain *fallback*', blocks: [{ type: 'rich_text', elements: [] }] })).toBe('plain **fallback**')
    expect(renderBlock({ type: 'rich_text' })).toBeNull()
  })

  it('legacy attachments (Grafana, GlitchTip): text above, title link, fields, footer and time', () => {
    const markdown = slackToMarkdown({
      text: '[FIRING:1] HighErrorRate',
      attachments: [{
        color: '#D63232', title: 'HighErrorRate', title_link: 'https://grafana.example/alerting/1',
        text: 'error rate *12%* on api', fields: [{ title: 'severity', value: 'critical', short: true }, { title: 'team' }],
        footer: 'Grafana v11', ts: 1764158400,
      }],
    })
    expect(markdown).toBe([
      '[FIRING:1] HighErrorRate',
      '## [HighErrorRate](https://grafana.example/alerting/1)',
      'error rate **12%** on api',
      '**severity**: critical\n**team**',
      'Grafana v11',
      '2025-11-26 12:00:00 UTC',
    ].join('\n\n'))
  })

  it('refuses a NUL in the original text: it would forge the mark of a piece set aside', () => {
    // Before the check, '\u00000\u0000' came back as the code span set aside as piece 0: `x` twice.
    expect(slackToMarkdown({ text: 'see \u00000\u0000 and `x`' })).toBe('')
    expect(slackToMarkdown({ text: 'ok', attachments: [{ title: 'a\u0000b' }] })).toBe('')
    expect(slackToMarkdown({ text: 'see `x`' })).toBe('see `x`')
  })

  it('an attachment with nothing renderable shows its fallback; junk is skipped, not fatal', () => {
    expect(renderAttachment({ fallback: 'Issue: TypeError in checkout', color: 'danger' })).toBe('Issue: TypeError in checkout')
    expect(slackToMarkdown({ attachments: [null, 3, { title_link: 'not a url', title: 'T' }], blocks: 'x' })).toBe('## T')
    expect(slackToMarkdown({ text: 7 })).toBe('')
    expect(slackToMarkdown([])).toBe('')
    expect(slackToMarkdown(null)).toBe('')
  })
})
