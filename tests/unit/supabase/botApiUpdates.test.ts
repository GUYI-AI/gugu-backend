// bot-api's waits (updates.ts) over a stand-in Realtime client; the real one is tests/integration/service/botGetUpdatesWaits.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { botWaits } from '../../../supabase/functions/bot-api/updates'

function realtime() {
  const joins: Array<{ topic: string; options: unknown; status: (status: string) => void }> = []
  let hear = (_: { payload: { bot: string } }) => {}
  // As realtime-js: removing a channel reports CLOSED to its subscriber before it returns.
  const removeChannel = vi.fn(async () => { joins.at(-1)!.status('CLOSED'); return 'ok' })
  const client = { realtime: { setAuth: async () => {} }, removeChannel, channel: (topic: string, options: unknown) => {
    const channel = { on: (_type: string, _filter: unknown, listener: typeof hear) => { hear = listener; return channel },
      subscribe: (status: (status: string) => void) => { joins.push({ topic, options, status }); return channel } }
    return channel
  } }
  return { joins, removeChannel, waits: botWaits(() => client as never), signal: (bot: string) => hear({ payload: { bot } }) }
}
const here = () => new AbortController().signal
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
async function joined(rt: ReturnType<typeof realtime>, bot = 'a', gone = here()) {
  const wait = rt.waits(bot, gone); await settle(); rt.joins.at(-1)!.status('SUBSCRIBED'); return await wait
}

describe('bot waits', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('a hundred waits share one private channel, and a signal wakes only the bot it names', async () => {
    const rt = realtime(), first = await joined(rt, 'bot-0')
    const all = [first, ...await Promise.all(Array.from({ length: 99 }, (_, i) => rt.waits(`bot-${i + 1}`, here())))]
    expect(rt.joins.map(({ topic, options }) => ({ topic, options }))).toEqual([{ topic: 'gugu:bot-updates', options: { config: { private: true } } }])
    const woken: number[] = []
    all.forEach((wait, i) => { void wait.next(Date.now() + 50_000).then((again) => { if (again) woken.push(i) }) })
    rt.signal('bot-7'); await settle()
    expect(woken).toEqual([7])
  })

  it('a signal between listening and waiting is not missed', async () => {
    const rt = realtime(), wait = await joined(rt)
    rt.signal('a')
    expect(await wait.next(Date.now() + 50_000)).toBe(true)
  })

  it('ends when the time is up, or when the caller has gone', async () => {
    const rt = realtime(), gone = new AbortController(), wait = await joined(rt), left = await rt.waits('b', gone.signal)
    const ends = Promise.all([wait.next(Date.now() + 1000), left.next(Date.now() + 50_000)])
    gone.abort(); vi.advanceTimersByTime(1000)
    expect(await ends).toEqual([false, false])
    expect(await left.next(Date.now() + 50_000)).toBe(false)
  })

  it('a channel joined again after a drop makes every wait look once: what was signalled meanwhile is lost', async () => {
    const rt = realtime(), a = await joined(rt), b = await rt.waits('b', here())
    const looks = Promise.all([a.next(Date.now() + 50_000), b.next(Date.now() + 50_000)])
    rt.joins[0].status('CHANNEL_ERROR'); rt.joins[0].status('SUBSCRIBED')
    expect(await looks).toEqual([true, true])
    expect(rt.joins).toHaveLength(1)
  })

  it('a first join that fails is an error, never a silent wait, and the next wait joins afresh', async () => {
    const rt = realtime(), failed = rt.waits('a', here()).catch((error: Error) => error)
    await settle(); rt.joins[0].status('CHANNEL_ERROR')
    expect(await failed).toMatchObject({ message: 'bot updates channel: CHANNEL_ERROR' })
    expect(rt.removeChannel).toHaveBeenCalledTimes(1)
    await joined(rt)
    expect(rt.joins).toHaveLength(2)
  })
})
