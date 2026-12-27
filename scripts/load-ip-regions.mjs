// Loads identity.ip_regions, which identity.ip_region_of answers from. Data: ip2region
// (https://github.com/lionsoul2014/ip2region, Apache-2.0 OR MIT), files data/ipv4_source.txt and data/ipv6_source.txt,
// one "start|end|country|province|city|isp|code" line per range. They are not kept in this repository.
//
//   DATABASE_URL=postgresql://... node scripts/load-ip-regions.mjs ipv4_source.txt [ipv6_source.txt]
//
// Replaces the whole table in one transaction, so it is also how the data is updated. A region is a province for
// mainland China, 中国香港 / 中国澳门 / 中国台湾, and a country elsewhere.
import { createReadStream } from 'node:fs'
import { isIP } from 'node:net'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import pg from 'pg'

const countries = new Intl.DisplayNames('zh-CN', { type: 'region', fallback: 'none' })
const greaterChina = { HK: '中国香港', MO: '中国澳门', TW: '中国台湾' }

export function regionOf(country, province, code) {
  if (greaterChina[code]) return greaterChina[code]
  if (code === 'CN') {
    const special = ['香港', '澳门', '台湾'].find(name => province.startsWith(name))
    if (special) return '中国' + special
    return province === '0' || !province ? '中国' : province.replace(/(省|市)$/, '')
  }
  return /^[A-Z]{2}$/.test(code) ? countries.of(code) ?? (country !== '0' ? country : null) : null
}

/** The address as one number, so that neighbouring ranges of a region can be joined. */
function number(address) {
  if (isIP(address) === 4) return address.split('.').reduce((n, part) => n * 256n + BigInt(part), 0n)
  const [head, tail] = address.split('::')
  const groups = text => text ? text.split(':') : []
  const left = groups(head), right = groups(tail)
  return [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].reduce((n, part) => n * 65536n + BigInt('0x' + part), 0n)
}

export async function* ranges(lines) {
  let held
  for await (const line of lines) {
    const [start, end, country, province, , , code] = line.split('|')
    if (!isIP(start ?? '') || !isIP(end ?? '')) continue
    const region = regionOf(country, province, code)
    if (held && region === held.region && number(start) === held.next) {
      held.end = end
      held.next = number(end) + 1n
      continue
    }
    if (held) yield held
    held = region ? { start, end, region, next: number(end) + 1n } : undefined
  }
  if (held) yield held
}

async function load(files) {
  if (!files.length || !process.env.DATABASE_URL) throw new Error('Usage: DATABASE_URL=... node scripts/load-ip-regions.mjs <source.txt>...')
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  try {
    await db.query('BEGIN')
    await db.query('DELETE FROM identity.ip_regions')
    let total = 0, batch = []
    const flush = async () => {
      if (!batch.length) return
      await db.query('INSERT INTO identity.ip_regions (start_ip, end_ip, region) SELECT * FROM unnest($1::inet[], $2::inet[], $3::text[])',
        [batch.map(r => r.start), batch.map(r => r.end), batch.map(r => r.region)])
      total += batch.length
      batch = []
    }
    for (const file of files) {
      for await (const range of ranges(createInterface({ input: createReadStream(file), crlfDelay: Infinity }))) {
        if (batch.push(range) === 10000) await flush()
      }
      await flush()
    }
    if (!total) throw new Error('No ranges in ' + files.join(', ') + '; the table is left as it was')
    await db.query('COMMIT')
    console.log(`identity.ip_regions: ${total} ranges`)
  } finally {
    await db.end()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await load(process.argv.slice(2))
