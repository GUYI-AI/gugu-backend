import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { projectVector } from '../../../scripts/setup-studio.mjs'

const template = stringify({
  sources: { docker_host: { type: 'docker_logs', exclude_containers: ['supabase-vector'] } },
  transforms: { project_logs: { type: 'remap', inputs: ['docker_host'], source: '.project = "default"\n.appname = del(.container_name)\ndel(.label)' } },
})

describe('Linux setup log collector', () => {
  it('reads this project only and names containers by their Compose service', () => {
    const config = parse(projectVector(template, 'gugu-8000'))
    expect(config.sources.docker_host).toEqual({ type: 'docker_logs', include_labels: ['com.docker.compose.project=gugu-8000'] })
    const program = config.transforms.project_logs.source
    expect(program).toContain('to_string!(.label."com.docker.compose.service")')
    // The label is read before the template's program removes it.
    expect(program.indexOf('compose.service')).toBeLessThan(program.indexOf('del(.label)'))
  })

  it('refuses a template it does not know', () => {
    expect(() => projectVector(stringify({ sources: {}, transforms: {} }), 'gugu-8000')).toThrow(/log collector/)
  })
})
