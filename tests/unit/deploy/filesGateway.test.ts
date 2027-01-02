import { describe, expect, it } from 'vitest'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'
import { filesGateway, filesImage } from '../../../scripts/setup-files.mjs'

const policies = { 'envoy.filters.http.basic_auth': { disabled: true } }
const existing = { name: 'functions-v1-all', match: { prefix: '/functions/v1/' }, route: { cluster: 'functions' },
  typed_per_filter_config: policies }
const clusters = { resources: [{ name: 'functions' }] }
function listener(routes: unknown[]) {
  const manager = { upgrade_configs: [{ upgrade_type: 'websocket' }],
    route_config: { virtual_hosts: [{ name: 'supabase_host', routes }] } }
  return stringify({ resources: [{ name: 'supabase', filter_chains: [{ filters: [{
    name: 'envoy.filters.network.http_connection_manager', typed_config: manager,
  }] }] }] })
}

describe('Linux setup document service', () => {
  it('no longer leads to Studio or the database admin API when an extension serves Studio itself', () => {
    const behind = (prefix: string, cluster: string) => ({ match: { prefix }, route: { cluster } })
    const routes = [existing, behind('/pg/', 'meta'), behind('/mcp', 'studio'), behind('/rest/v1/', 'rest'), behind('/', 'studio')]
    const clustersOf = (options?: { studio: boolean }) => {
      const [lds] = filesGateway(listener(routes), stringify(clusters), {}, options).map((text: string) => parse(text))
      return lds.resources[0].filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes
        .map((r: { route: { cluster: string } }) => r.route.cluster)
    }
    expect(clustersOf({ studio: true })).toEqual(['gugu-files', 'gugu-files', 'functions', 'rest'])
    expect(clustersOf()).toEqual(['gugu-files', 'gugu-files', 'functions', 'meta', 'studio', 'rest', 'studio'])
  })

  it('strips both file prefixes and leaves unrelated routes and clusters intact', () => {
    const others = [existing, { match: { prefix: '/' }, route: { cluster: 'dashboard' } }]
    const [lds, cds] = filesGateway(listener(others), stringify(clusters)).map((text: string) => parse(text))
    const routes = lds.resources[0].filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes
    expect(routes.slice(2)).toEqual(others)
    expect(routes.slice(0, 2).map((r: { match: unknown }) => r.match)).toEqual([{ path: '/files' }, { prefix: '/files/' }])
    for (const r of routes.slice(0, 2)) {
      expect(r.route).toEqual({ cluster: 'gugu-files', prefix_rewrite: '/', timeout: '0s' })
      expect(r.typed_per_filter_config).toEqual(policies)
    }
    expect(cds.resources[0]).toEqual(clusters.resources[0])
    expect(cds.resources[1].load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address)
      .toEqual({ address: 'gugu-files', port_value: 18320 })
  })

  it('serves an extension page at its exact path, before every other route', () => {
    const [lds, cds] = filesGateway(listener([existing]), stringify(clusters), { '/team/page': 'page.html' }).map((text: string) => parse(text))
    const [page, ...rest] = lds.resources[0].filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes
    expect(page.match).toEqual({ path: '/team/page' })
    expect(page.route).toEqual({ cluster: 'gugu-pages', prefix_rewrite: '/page.html' })
    expect(page.typed_per_filter_config).toEqual(policies)
    expect(rest).toHaveLength(3)
    expect(cds.resources.map((c: { name: string }) => c.name)).toEqual(['functions', 'gugu-files', 'gugu-pages'])
    expect(cds.resources[2].load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address)
      .toEqual({ address: 'gugu-pages', port_value: 80 })
  })

  it('also serves a page that is the index.html of its own path with a trailing slash', () => {
    const pages = { '/team/page': 'team/page/index.html', '/team/page.css': 'team/page.css' }
    const [lds] = filesGateway(listener([existing]), stringify(clusters), pages).map((text: string) => parse(text))
    const routes = lds.resources[0].filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes.slice(0, 3)
    expect(routes.map((r: { match: unknown; route: { prefix_rewrite: string } }) => [r.match, r.route.prefix_rewrite])).toEqual([
      [{ path: '/team/page' }, '/team/page/index.html'],
      [{ path: '/team/page/' }, '/team/page/index.html'],
      [{ path: '/team/page.css' }, '/team/page.css'],
    ])
  })

  it('refuses to take over an existing route or install on an unknown template', () => {
    for (const match of [{ path: '/files' }, { prefix: '/files/' }]) {
      expect(() => filesGateway(listener([existing, { match }]), stringify(clusters))).toThrow(/already routes/)
    }
    expect(() => filesGateway(listener([]), stringify(clusters))).toThrow(/functions route/)
  })

  it('names the image by what it is built from', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url))
    const copy = mkdtempSync(path.join(tmpdir(), 'files-image-'))
    try {
      for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'packages/files-core', 'services/files']) {
        cpSync(path.join(root, name), path.join(copy, name), { recursive: true })
      }
      expect(filesImage(copy)).toBe(filesImage(root))
      writeFileSync(path.join(copy, 'services/files/src/main.mjs'), '')
      expect(filesImage(copy)).not.toBe(filesImage(root))
    } finally { rmSync(copy, { recursive: true }) }
  })
})
