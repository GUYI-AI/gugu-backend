// 一份字节是什么:看文件头,不信客户端报的类型。图片(PNG、JPEG、GIF、WebP)给真实类型和宽高(气泡先按比例留位置);
// SVG 也是图片(image/svg+xml,宽高按根标签读,见 svgSize);别的一律 application/octet-stream,由 CDN 当附件下载(不在 CDN 的域名上当页面跑)。

export interface Sniffed {
  contentType: string
  image: boolean
  width: number | null
  height: number | null
}

const OCTET: Sniffed = { contentType: 'application/octet-stream', image: false, width: null, height: null }
const SVG = 'image/svg+xml'
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to))
const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8)
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16)
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0
const u32le = (b: Uint8Array, i: number) => (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)) >>> 0
const image = (contentType: string, width: number, height: number): Sniffed =>
  width > 0 && height > 0 ? { contentType, image: true, width, height } : { contentType, image: true, width: null, height: null }

// 开头去掉 BOM、空白、XML 声明、注释和 DOCTYPE 之后是 <svg 元素。只看前 4 KiB(声明和注释再长也够)。
const SVG_PRELUDE = /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*/i
const SVG_START = new RegExp(`${SVG_PRELUDE.source}<svg[\\s/>]`, 'i')
function isSvg(b: Uint8Array): boolean {
  return SVG_START.test(svgHead(b))
}
const svgHead = (b: Uint8Array) => new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(0, 4096))

/**
 * SVG 的宽高按根标签写的读:width、height(px 或不带单位),没有就用 viewBox 的;只缺一边按 viewBox 的比例补;长边超过 SVG_MAX_SIDE 的按比例缩。只写了
 * viewBox 的 SVG 自己没有尺寸,读的一方按像素排版会画成 0×0(gugu#5495),所以 blob 要记下这个尺寸。都没写、或写了 0 和负数(什么都不画):不记。
 * 根标签是开头那些声明、注释后面的第一个 <svg(注释里举例的 <svg 不算),属性值可以跨行、可以带 >。
 * 客户端 gugu packages/core/src/shared/imagePixelSize.ts 的 svgPixelSize 是同一套规则、同一张用例表,改一边要改另一边。
 */
function svgSize(b: Uint8Array): Sniffed {
  const head = svgHead(b)
  const tag = /^<svg((?:[^>"']|"[^"]*"|'[^']*')*)>/i.exec(head.slice(SVG_PRELUDE.exec(head)![0].length))?.[1] ?? ''
  const attributes = new Map([...tag.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(m => [m[1]!, (m[2] ?? m[3]!).trim()]))
  // 带单位(%、em…)的是相对尺寸,当没写;写成数字的就是它的尺寸,0 和负数也是。
  const length = (name: string) => { const value = attributes.get(name) ?? ''; return /^[-+]?(\d*\.)?\d+(px)?$/.test(value) ? parseFloat(value) : undefined }
  const [boxWidth = 0, boxHeight = 0] = (attributes.get('viewBox') ?? '').split(/[\s,]+/).map(Number).slice(2)
  const ratio = boxWidth > 0 && boxHeight > 0 ? boxWidth / boxHeight : undefined
  let width = length('width'), height = length('height')
  if (ratio && width === undefined && height === undefined) [width, height] = [boxWidth, boxHeight]
  else if (ratio && width !== undefined && height === undefined) height = width / ratio
  else if (ratio && width === undefined && height !== undefined) width = height * ratio
  if (width === undefined || height === undefined || width <= 0 || height <= 0) return image(SVG, 0, 0)
  // 写多大都行(1e12 也是合法 SVG):按比例缩到长边 SVG_MAX_SIDE,库里的 integer 存得下,版式只看比例。
  const scale = Math.min(1, SVG_MAX_SIDE / Math.max(width, height))
  return image(SVG, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
}
const SVG_MAX_SIDE = 16384

/**
 * EXIF orientation (tag 0x0112 in IFD0) of an APP1 segment whose payload starts at `at`: null when the segment is not EXIF
 * (an XMP packet is APP1 too, often right after the EXIF one), 1 when the EXIF names none or cannot be read.
 */
function exifOrientation(b: Uint8Array, at: number, end: number): number | null {
  if (end > b.length || ascii(b, at, at + 6) !== 'Exif\0\0') return null
  const t = at + 6, le = ascii(b, t, t + 2) === 'II'
  const u16 = (i: number) => (i + 2 <= end ? (le ? u16le(b, i) : u16be(b, i)) : -1)
  const ifd = t + (le ? u32le(b, t + 4) : u32be(b, t + 4))
  for (let k = 0, n = u16(ifd); k < n; k++) {
    const entry = ifd + 2 + 12 * k
    if (u16(entry) === 0x0112) return u16(entry + 8)
  }
  return 1
}

function jpegSize(b: Uint8Array): Sniffed {
  // Orientations 5–8 turn the image a quarter: it is shown with width and height swapped, and it is laid out as shown.
  let turned = false
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return image('image/jpeg', 0, 0)
    const marker = b[i + 1]!
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    const length = u16be(b, i + 2)
    // SOF0–SOF15,除了 DHT(C4)、JPG(C8)、DAC(CC)
    if (marker === 0xe1) {
      const o = exifOrientation(b, i + 4, i + 2 + length)
      if (o !== null) turned = o >= 5 && o <= 8
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const width = u16be(b, i + 7), height = u16be(b, i + 5)
      return turned ? image('image/jpeg', height, width) : image('image/jpeg', width, height)
    }
    i += 2 + length
  }
  return image('image/jpeg', 0, 0)
}

export function sniff(b: Uint8Array): Sniffed {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && ascii(b, 12, 16) === 'IHDR') {
    return image('image/png', u32be(b, 16), u32be(b, 20))
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return jpegSize(b)
  if (b.length >= 10 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) return image('image/gif', u16le(b, 6), u16le(b, 8))
  if (b.length >= 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') {
    const fourcc = ascii(b, 12, 16)
    if (fourcc === 'VP8 ') return image('image/webp', u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff)
    if (fourcc === 'VP8L') {
      const bits = u32le(b, 21)
      return image('image/webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
    }
    if (fourcc === 'VP8X') return image('image/webp', u24le(b, 24) + 1, u24le(b, 27) + 1)
    return image('image/webp', 0, 0)
  }
  if (isSvg(b)) return svgSize(b)
  return OCTET
}

/**
 * 存进 OSS 时对象上的响应头:内容寻址、永不改变 ⇒ 一年 immutable。不是图片的,不管库里记它是什么类型,对象上一律
 * octet-stream + 当附件下载:CDN 的域名上不让 HTML / PDF 当页面跑。SVG 带真实类型(<img> 才画得出来),也当附件下载:
 * 在 <img> 里它本来就不跑脚本,直接打开链接是下载、不在 CDN 的域名上当页面跑。❌ 靠 Content-Security-Policy:OSS 不存
 * 这种自定义响应头(实测 PUT 200、HEAD 和 CDN 都不回它)。
 */
export function objectHeaders(s: Sniffed, immutable: string): Record<string, string> {
  if (!s.image) return { 'Content-Type': 'application/octet-stream', 'Cache-Control': immutable, 'Content-Disposition': 'attachment' }
  return s.contentType === SVG
    ? { 'Content-Type': SVG, 'Cache-Control': immutable, 'Content-Disposition': 'attachment' }
    : { 'Content-Type': s.contentType, 'Cache-Control': immutable }
}
