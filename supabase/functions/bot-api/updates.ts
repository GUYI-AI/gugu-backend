// What a waiting getUpdates (timeout > 0) waits on. The database says "look again" for a bot (chat_private.bot_api_signal)
// on one private Realtime topic, which only the service role can read; a signal names the bot and carries nothing of a
// message. A worker joins that topic once, on its first wait, and hands each signal to the waits of the bot it names: a
// hundred waiting bots are one connection and one channel, and no wait holds a database connection.
// Realtime drops what is over its max_events_per_second (100 unless set, for the whole project, one event per worker a
// signal reaches). A wait whose signal was lost ends at its time, empty; the bot's next call reads the message.
// Good for about 20 bots waiting at once: from 30, most of them get a 503 when the function container restarts. Above 20,
// hold the waits in an always-running service instead (docs/bot-updates-waiting.md: the readings, and how to count).
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.110.9'

export interface Wait {
  /** True when the bot should be read again; false when the time is up or the caller has gone. */
  next(until: number): Promise<boolean>
  close(): void
}
/** Listens for `bot` from the moment it resolves, so a read made after it misses nothing. */
export type Waits = (bot: string, gone: AbortSignal) => Promise<Wait>

const TOPIC = 'gugu:bot-updates'

// deno-lint-ignore no-explicit-any
export function botWaits(client: () => Pick<SupabaseClient<any, any, any>, 'channel' | 'removeChannel' | 'realtime'>): Waits {
  const waiting = new Map<string, Set<{ wake: () => void }>>()
  let joined: Promise<void> | null = null

  const lookAgain = () => { for (const waits of waiting.values()) for (const wait of waits) wait.wake() }
  const listen = () => joined ??= join().catch((error) => { joined = null; throw error })

  async function join(): Promise<void> {
    // A connection of its own each time: Realtime judges an API key by the token its gateway gave the connection, and
    // closes the channel when that token expires. Joined again on the same connection, it would still be expired.
    await client().realtime.disconnect()
    await client().realtime.setAuth()
    await new Promise<void>((resolve, reject) => {
      let up = false, failed = false
      const channel = client().channel(TOPIC, { config: { private: true } })
      channel.on('broadcast', { event: 'updates' }, ({ payload }) => {
        for (const wait of waiting.get(payload.bot) ?? []) wait.wake()
      }).subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          // Joined again after a drop: what was signalled meanwhile is lost, so every wait looks once.
          if (up) lookAgain()
          up = true
          resolve()
        } else if (up && status === 'CLOSED') {
          // Closed by the server, which realtime-js does not join again (a lost connection is CHANNEL_ERROR, and it does).
          joined = null
          if (waiting.size > 0) listen().then(lookAgain, () => {}) // failing that, the next wait joins, or says why not
        } else if (!up && !failed) {
          failed = true // removing the channel reports CLOSED here again
          void client().removeChannel(channel)
          reject(new Error(`bot updates channel: ${status}`))
        }
      })
    })
  }

  return async (bot, gone) => {
    await listen()
    let woken = false
    let wake = () => { woken = true }
    const wait = { wake: () => wake() }
    const waits = waiting.get(bot) ?? new Set()
    waiting.set(bot, waits.add(wait))
    return {
      next: (until) => new Promise((resolve) => {
        const done = (again: boolean) => {
          clearTimeout(timer)
          gone.removeEventListener('abort', left)
          woken = false
          wake = () => { woken = true }
          resolve(again)
        }
        const left = () => done(false)
        const timer = setTimeout(left, Math.max(0, until - Date.now()))
        gone.addEventListener('abort', left)
        wake = () => done(true)
        if (gone.aborted) left()
        else if (woken) done(true)
      }),
      close: () => { if (waits.delete(wait) && waits.size === 0) waiting.delete(bot) },
    }
  }
}
