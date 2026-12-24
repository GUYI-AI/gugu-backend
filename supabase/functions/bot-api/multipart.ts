// A multipart/form-data body (RFC 7578) read as it arrives, part by part: request.formData() would hold the whole body
// in memory. Text parts are collected (at most `fieldBytes` together); a file part is handed over as a stream, which
// holds at most one network chunk and one delimiter at a time. No platform imports, so unit tests run it.

export class MultipartError extends Error {}

export interface FormPart { name: string; filename: string | null; contentType: string | null }
export interface FormHandlers {
  field(part: FormPart, value: string): void
  /** A file part's bytes. What the handler leaves unread is read and dropped before the next part. */
  file(part: FormPart, bytes: ReadableStream<Uint8Array>): Promise<void>
}

const HEADER_BYTES = 8 * 1024
const encoder = new TextEncoder()

/** The boundary a Content-Type names, or null when it is not multipart/form-data with one. */
export function boundaryOf(contentType: string | null): string | null {
  if (!/^multipart\/form-data\s*;/i.test(contentType ?? '')) return null
  const match = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType!)
  return match ? (match[1] ?? match[2]) : null
}

/** The bytes read and not yet consumed, filled from the body one chunk at a time. */
class Pending {
  private bytes = new Uint8Array(0)
  private ended = false
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}
  get length() { return this.bytes.length }
  async more(): Promise<boolean> {
    if (this.ended) return false
    const { done, value } = await this.reader.read()
    if (done) { this.ended = true; return false }
    const joined = new Uint8Array(this.bytes.length + value.length)
    joined.set(this.bytes)
    joined.set(value, this.bytes.length)
    this.bytes = joined
    return true
  }
  find(needle: Uint8Array): number {
    for (let at = this.bytes.indexOf(needle[0]); at >= 0 && at + needle.length <= this.bytes.length; at = this.bytes.indexOf(needle[0], at + 1)) {
      let i = 1
      while (i < needle.length && this.bytes[at + i] === needle[i]) i++
      if (i === needle.length) return at
    }
    return -1
  }
  startsWith(needle: Uint8Array) {
    return this.bytes.length >= needle.length && needle.every((byte, i) => this.bytes[i] === byte)
  }
  take(n: number): Uint8Array {
    const head = this.bytes.subarray(0, n)
    this.bytes = this.bytes.subarray(n)
    return head
  }
  /** Ensures `n` bytes are pending; false when the body ends first. */
  async need(n: number) {
    while (this.bytes.length < n) if (!await this.more()) return false
    return true
  }
  cancel() { return this.reader.cancel().catch(() => {}) }
}

function partOf(headers: string): FormPart {
  const disposition = /^content-disposition:\s*form-data\s*(;.*)$/im.exec(headers)?.[1]
  if (!disposition) throw new MultipartError('a part has no Content-Disposition: form-data')
  const param = (key: string) => {
    const match = new RegExp(`;\\s*${key}="((?:[^"\\\\]|\\\\.)*)"|;\\s*${key}=([^;\\s]*)`, 'i').exec(disposition)
    return match ? (match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2]) : null
  }
  const name = param('name')
  if (!name) throw new MultipartError('a part has no name')
  const encoded = /;\s*filename\*=UTF-8''([^;\s]*)/i.exec(disposition)?.[1]
  let filename = param('filename')
  if (encoded) { try { filename = decodeURIComponent(encoded) } catch { /* keep the plain filename */ } }
  return { name, filename, contentType: /^content-type:\s*([^\r\n]*)$/im.exec(headers)?.[1]?.trim() || null }
}

/** Reads the whole body: each text part to `field`, each file part (one with a filename) to `file`, in order. */
export async function readForm(body: ReadableStream<Uint8Array>, boundary: string, handlers: FormHandlers,
  limits: { fieldBytes: number }): Promise<void> {
  const delimiter = encoder.encode('--' + boundary)
  const partEnd = encoder.encode('\r\n--' + boundary)
  const pending = new Pending(body.getReader())
  let fieldBytes = 0
  try {
    // The preamble, if any, ends at the first delimiter.
    for (;;) {
      const at = pending.find(delimiter)
      if (at >= 0) { pending.take(at + delimiter.length); break }
      if (pending.length > HEADER_BYTES) throw new MultipartError('no boundary in the body')
      if (!await pending.more()) throw new MultipartError('no boundary in the body')
    }
    for (;;) {
      if (!await pending.need(2)) throw new MultipartError('the body ends without its closing boundary')
      const after = pending.take(2)
      if (after[0] === 0x2d && after[1] === 0x2d) return
      if (after[0] !== 0x0d || after[1] !== 0x0a) throw new MultipartError('a boundary is not followed by a line break')
      let headerEnd: number
      while ((headerEnd = pending.find(encoder.encode('\r\n\r\n'))) < 0) {
        if (pending.length > HEADER_BYTES || !await pending.more()) throw new MultipartError('a part\'s headers do not end')
      }
      if (headerEnd > HEADER_BYTES) throw new MultipartError('a part\'s headers are too long')
      const part = partOf(new TextDecoder().decode(pending.take(headerEnd)))
      pending.take(4)
      // The part's bytes up to the next "\r\n--boundary"; after it, the pending bytes start at "--boundary".
      let done = false
      const next = async (): Promise<Uint8Array | null> => {
        for (;;) {
          if (done) return null
          const at = pending.find(partEnd)
          if (at >= 0) { const bytes = pending.take(at); pending.take(2); done = true; return bytes }
          const safe = pending.length - (partEnd.length - 1)
          if (safe > 0) return pending.take(safe)
          if (!await pending.more()) throw new MultipartError('the body ends inside a part')
        }
      }
      if (part.filename === null) {
        const chunks: Uint8Array[] = []
        for (let bytes = await next(); bytes; bytes = await next()) {
          fieldBytes += bytes.length
          if (fieldBytes > limits.fieldBytes) throw new MultipartError(`text fields over ${limits.fieldBytes} bytes`)
          chunks.push(bytes)
        }
        const value = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
        chunks.reduce((offset, c) => { value.set(c, offset); return offset + c.length }, 0)
        try { handlers.field(part, new TextDecoder('utf-8', { fatal: true }).decode(value)) }
        catch (error) { if (error instanceof TypeError) throw new MultipartError(`field ${part.name} is not UTF-8`); throw error }
      } else {
        await handlers.file(part, new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              for (let bytes = await next(); bytes; bytes = await next()) {
                if (bytes.length) { controller.enqueue(bytes); return }
              }
              controller.close()
            } catch (error) { controller.error(error) }
          },
        }, { highWaterMark: 0 }))
        while (await next()) { /* the rest of a part the handler did not read */ }
      }
      // The end of the part was found as "\r\n--boundary": the delimiter is pending whole.
      if (!pending.startsWith(delimiter)) throw new MultipartError('a part ends without its boundary')
      pending.take(delimiter.length)
    }
  } catch (error) {
    await pending.cancel()
    throw error
  }
}
