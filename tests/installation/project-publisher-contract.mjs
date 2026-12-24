import assert from 'node:assert/strict'

export async function assertAllocatedProjectPublisher(query) {
  // One file = one object (20261203000000): the publisher writes the file row itself, so the name the folder allocates is
  // the row's own; the answer's envelope is read from that row. read_only is fixed when the file is made. The device
  // reports its project's root (20261203100000); nothing looks the project up.
  const signature = 'file_private.publish_revision(uuid,text,text,text,text,text,bigint,text,text,integer,uuid,integer,integer,timestamp with time zone,boolean,text,text)'
  const [publisher] = await query(`SELECT prosrc AS body,prosecdef AS definer,
    has_function_privilege('anon',oid,'EXECUTE') AS anon,has_function_privilege('authenticated',oid,'EXECUTE') AS authenticated
    FROM pg_proc WHERE oid='${signature}'::regprocedure`)
  // A new revision is written by the one content writer (20261220130000), which answers the row as written.
  assert.match(publisher.body, /w\s*:=\s*chat\.file_content_put\(/i, 'revision must answer the file row as written, with its allocated name')
  const [writer] = await query("SELECT prosrc AS body FROM pg_proc WHERE oid='chat.file_content_put(chat.workspace_items,text,timestamp with time zone,integer,boolean,chat.file_blob_uploads,jsonb)'::regprocedure")
  assert.match(writer.body, /RETURNING\s+\*\s+INTO\s+w/i, 'the content writer answers the file row as written')
  assert.match(publisher.body, /workspace_item_envelope\(p_item\)/i, 'the envelope is read from the file row')
  assert.doesNotMatch(publisher.body, /workspace_item_versions/i)
  assert.doesNotMatch(publisher.body, /device_projects/i)
  assert.match(publisher.body, /host_root/i)
  assert.equal(publisher.definer, true)
  assert.equal(publisher.anon, false)
  assert.equal(publisher.authenticated, true)
}

// A project chat has no host: no installed function may read a chat's file host, hand bytes to one, or pick one
// account's setting for a whole chat. plpgsql binds names late, so a stale body would otherwise fail only when called.
export async function assertNoChatFileHost(query) {
  const stale = await query(`SELECT n.nspname||'.'||p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('chat','file_private','identity') AND (p.prosrc ~ 'file_project_policies|file_version_handoff|file_storage_policy\\(|publish_revision_by')
    ORDER BY 1`)
  assert.deepEqual(stale, [])
  assert.equal((await query("SELECT to_regclass('chat.file_project_policies') AS t"))[0].t, null)
  assert.equal((await query("SELECT to_regclass('chat.file_version_handoffs') AS t"))[0].t, null)
}
