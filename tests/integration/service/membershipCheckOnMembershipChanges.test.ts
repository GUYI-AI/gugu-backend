import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('membershipCheckOnMembershipChanges requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

async function group() {
  const [owner, member, other] = [randomUUID(), randomUUID(), randomUUID()]
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@membership-check.invalid' FROM unnest($1::text[]) id", [[owner, member, other]])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','membership check' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, member, other]])
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','membership check',$2)", [g, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [g, owner, member])
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  await db.query('SET CONSTRAINTS ALL DEFERRED')
  return { g, owner, member, other }
}
/** Leave the group without a human owner, skipping the check, as nothing in the product can. ALTER TABLE needs no
 * pending trigger events, so the other deferred triggers (the account log flush) run first. */
async function outOfLine(f: { g: string; owner: string }) {
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  await db.query('ALTER TABLE chat.chat_members DISABLE TRIGGER chats_membership_invariants_trg')
  await db.query("UPDATE chat.chat_members SET role='member' WHERE chat_id=$1 AND user_id=$2", [f.g, f.owner])
  await db.query('ALTER TABLE chat.chat_members ENABLE TRIGGER chats_membership_invariants_trg')
  await db.query('SET CONSTRAINTS ALL DEFERRED')
}
/** Run these statements, then the deferred checks; the error message, or null when they pass. */
async function checked(statements: Array<[string, unknown[]]>): Promise<string | null> {
  await db.query('SAVEPOINT checked')
  try {
    for (const [sql, args] of statements) await db.query(sql, args)
    await db.query('SET CONSTRAINTS chat.chats_membership_invariants_trg IMMEDIATE')
    await db.query('SET CONSTRAINTS chat.chats_membership_invariants_trg DEFERRED')
    await db.query('RELEASE SAVEPOINT checked')
    return null
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT checked')
    return (error as Error).message
  }
}

describe('the membership check runs for membership changes only', () => {
  it('a read position or a pin is not checked: it passes the deferred check in a group that is already out of line', async () => {
    const f = await group()
    await outOfLine(f)
    expect(await checked([['UPDATE chat.chat_members SET last_read_seq = last_read_seq + 1 WHERE chat_id=$1 AND user_id=$2', [f.g, f.member]]])).toBeNull()
    expect(await checked([['UPDATE chat.chat_members SET is_pinned = true WHERE chat_id=$1 AND user_id=$2', [f.g, f.member]]])).toBeNull()
    // A role change in the same group is checked, and finds it.
    expect(await checked([["UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [f.g, f.member]]]))
      .toMatch(/must have exactly 1 human owner/)
    // Targeting role without changing it is checked too: UPDATE OF is about the columns named, not changed values.
    expect(await checked([['UPDATE chat.chat_members SET role = role WHERE chat_id=$1 AND user_id=$2', [f.g, f.member]]]))
      .toMatch(/must have exactly 1 human owner/)
  })

  it('a role change, an insert, a delete and a change of user are still checked', async () => {
    const f = await group()
    expect(await checked([["UPDATE chat.chat_members SET role='member' WHERE chat_id=$1 AND user_id=$2", [f.g, f.owner]]]))
      .toMatch(/must have exactly 1 human owner/)
    expect(await checked([["INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [f.g, f.other]]]))
      .toMatch(/must have exactly 1 human owner/)
    expect(await checked([['DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [f.g, f.owner]]]))
      .toMatch(/must have exactly 1 human owner/)
    expect(await checked([['UPDATE chat.chat_members SET user_id=$3 WHERE chat_id=$1 AND user_id=$2', [f.g, f.owner, f.other]]]))
      .toMatch(/creator and owner must match/)
    // And a legal change passes.
    expect(await checked([["UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [f.g, f.member]]])).toBeNull()
  })

  it('a read through chat.mark_read passes the deferred check in that out-of-line group', async () => {
    const f = await group()
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'m')", [randomUUID(), f.g, f.owner])
    await outOfLine(f)
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: f.member, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    await db.query('SELECT * FROM chat.mark_read($1, 1)', [f.g])
    await db.query('RESET ROLE')
    expect(await checked([])).toBeNull()
  })
})
