import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { Client } from 'pg'
import { expect, it } from 'vitest'

it('removes the Auth identity, devices and owned Agents on an administrative hard delete', async () => {
  const api = new URL(process.env.GUGU_INTEGRATION_SUPABASE_URL ?? '')
  const database = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  const loopback = ['127.0.0.1', 'localhost', '[::1]']
  if (!loopback.includes(api.hostname) || !loopback.includes(database.hostname)) {
    throw new Error('Auth admin deletion requires disposable loopback fixtures')
  }
  const service = process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY
  const anon = process.env.VITE_SUPABASE_ANON_KEY
  if (!service || !anon) throw new Error('Auth admin deletion requires local API keys')

  const admin = createClient(api.origin, service, { auth: { persistSession: false } })
  const owner = createClient(api.origin, anon, { auth: { persistSession: false } })
  const db = new Client({ connectionString: database.href })
  const email = randomUUID() + '@admin-delete.invalid'
  const password = randomUUID()
  const device = randomUUID()
  let ownerId: string | undefined
  let deleted = false
  await db.connect()
  try {
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
    if (created.error) throw created.error
    ownerId = created.data.user.id
    const signed = await owner.auth.signInWithPassword({ email, password })
    if (signed.error) throw signed.error

    const registered = await owner.schema('identity').rpc('register_gugu_device', {
      p_device: {
        device_id: device, machine_id: randomUUID(), tier: 'beta', label: 'Auth deletion fixture',
        hostname: 'fixture', platform: 'linux', capabilities: { host_kind: 'desktop' },
      },
    })
    expect(registered.error).toBeNull()
    expect(registered.data).toMatchObject({ device_id: device, created: true })

    const agent = randomUUID()
    const provisioned = await owner.schema('identity').rpc('create_owned_agent', {
      p_display_name: 'Local Agent', p_avatar: null, p_agent_type: 'claude-code',
      p_device_id: device, p_agent_id: agent,
    })
    expect(provisioned.error).toBeNull()
    expect(provisioned.data).toMatchObject([{ id: agent }])

    const counts = async () => (await db.query(`SELECT
      (SELECT count(*)::int FROM auth.users WHERE id=$1) AS auth_users,
      (SELECT count(*)::int FROM auth.sessions WHERE user_id=$1) AS auth_sessions,
      (SELECT count(*)::int FROM identity.users WHERE id IN ($1::uuid::text,$2) OR owner_user_id=$1::uuid::text) AS identities,
      (SELECT count(*)::int FROM identity.gugu_devices WHERE user_id=$1 OR device_id=$3) AS devices,
      (SELECT count(*)::int FROM identity.agent_profiles WHERE owner_id=$1 OR id=$2::text::uuid) AS agents,
      (SELECT count(*)::int FROM identity.account_lifecycle_context WHERE subject_user_id=$1::uuid::text) AS lifecycle_rows
    `, [ownerId, agent, device])).rows[0]
    expect(await counts()).toEqual({
      auth_users: 1, auth_sessions: 1, identities: 2, devices: 1, agents: 1, lifecycle_rows: 0,
    })

    const result = await admin.auth.admin.deleteUser(ownerId)
    if (result.error) throw result.error
    deleted = true
    expect(await counts()).toEqual({
      auth_users: 0, auth_sessions: 0, identities: 0, devices: 0, agents: 0, lifecycle_rows: 0,
    })
  } finally {
    try {
      if (ownerId && !deleted) {
        const cleanup = await admin.auth.admin.deleteUser(ownerId)
        if (cleanup.error) throw cleanup.error
      }
    } finally {
      await db.end()
    }
  }
})
