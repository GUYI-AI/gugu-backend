import { expect, it } from 'vitest'
// @ts-expect-error plain module without types
import { ranges, regionOf } from '../../../scripts/load-ip-regions.mjs'

it('names a province in mainland China and a country elsewhere', () => {
  expect(regionOf('中国', '广东省', 'CN')).toBe('广东')
  expect(regionOf('中国', '上海市', 'CN')).toBe('上海')
  expect(regionOf('中国', '内蒙古', 'CN')).toBe('内蒙古')
  expect(regionOf('中国', '香港特别行政区', 'CN')).toBe('中国香港')
  expect(regionOf('中国', '台湾省', 'CN')).toBe('中国台湾')
  expect(regionOf('中国', '0', 'CN')).toBe('中国')
  expect(regionOf('United States', 'California', 'US')).toBe('美国')
  expect(regionOf('Reserved', 'Reserved', '0')).toBeNull()
})

it('joins neighbouring ranges of one region, IPv4 and IPv6', async () => {
  const lines = ['1.0.0.0|1.0.0.255|中国|福建省|福州市|x|CN', '1.0.1.0|1.0.1.255|中国|福建省|厦门市|x|CN',
    '1.0.2.0|1.0.2.255|Japan|Tokyo|0|0|JP', '10.0.0.0|10.0.0.255|Reserved|Reserved|Reserved|0|0',
    '2001:db8::|2001:db8::ffff|中国|北京市|北京市|x|CN', '2001:db8::1:0|2001:db8::1:ffff|中国|北京市|北京市|x|CN']
  const out = []
  for await (const range of ranges(lines)) out.push([range.start, range.end, range.region])
  expect(out).toEqual([['1.0.0.0', '1.0.1.255', '福建'], ['1.0.2.0', '1.0.2.255', '日本'], ['2001:db8::', '2001:db8::1:ffff', '北京']])
})
