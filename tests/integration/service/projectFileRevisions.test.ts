import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

const url=process.env.GUGU_INTEGRATION_DATABASE_URL??''
let db:pg.Client, owner:string, member:string, outsider:string, hiddenReader:string, group:string, device:string, otherDevice:string, item:string
const sha='ab'.repeat(32), type='application/octet-stream'
// The device names the project it keeps the file under (its root there is p_root; not reported here).
const PUBLISH="SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,p_project=>'root') AS r"
async function user(id=owner) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:id,role:'authenticated'})])
}
async function service() { await db.query('RESET ROLE') }
/** Transfer limits an upload is prepared under (the transaction rolls them back). */
async function limits() {
  await service()
  const baseline=Number((await db.query("SELECT chat.file_transfer_usage('upload','global','*') AS n")).rows[0].n)
  await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings",
    [{inventory_ready:true,storage_global_bytes:baseline+10000,storage_account_bytes:10000,storage_group_bytes:10000,
      download_global_bytes:10000,download_account_bytes:10000,download_group_bytes:10000,
      upload_permit_seconds:120,upload_edge_seconds:400,upload_sign_seconds:900,upload_inflight_seconds:600,
      sign_window_seconds:60,sign_account_count:100,sign_group_count:100,file_max_bytes:1000}])
}
async function fails(sql:string,args:unknown[]=[]) {
  await db.query('SAVEPOINT refused')
  try { await db.query(sql,args) } catch(error) {
    await db.query('ROLLBACK TO SAVEPOINT refused');return error as pg.DatabaseError
  }
  throw Error('Expected refusal: '+sql)
}
const args=(overrides:Record<number,unknown>={})=>Object.assign([item,group,device,'data/file.bin',sha,123,'file.bin',type,null,null],overrides)
async function publish(overrides:Record<number,unknown>={}) {return (await db.query(PUBLISH,args(overrides))).rows[0].r}
// A writer of an existing file names the moment it read it (updated_at, as the last answer gave it).
const PUBLISH_AT="SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,'root',NULL,NULL,$11) AS r"
const atArgs=(at:string,overrides:Record<number,unknown>={})=>[...args(overrides),at]
async function publishAt(at:string,overrides:Record<number,unknown>={}) {return (await db.query(PUBLISH_AT,atArgs(at,overrides))).rows[0].r}
async function resolve(ref:unknown={item_id:item},actor=member) {
  await user(actor)
  return (await db.query('SELECT chat.file_resolve_as($1,$2) AS r',[ref,actor])).rows[0].r
}
beforeAll(async()=>{
  if(!['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw Error('Project revision contracts require an isolated loopback database')
  db=new pg.Client({connectionString:url});await db.connect()
})
afterAll(async()=>{await db?.end()})
beforeEach(async()=>{
  await db.query(BEGIN_READING_REVISIONS)
  ;[owner,member,outsider,hiddenReader,group,device,otherDevice,item]=Array.from({length:8},randomUUID)
  for(const id of [owner,member,outsider,hiddenReader]) await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`,[id,id+'@project-files.invalid'])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','project revision',$2)",[group,owner])
  // Membership predates the mount: existing members retain their normal read scope.
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')",[group,owner,member,hiddenReader])
  for(const [id,account] of [[device,owner],[otherDevice,member]]) await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform)
    VALUES($1,$2,'fixture','fixture','linux')`,[id,account])
  await db.query(`INSERT INTO identity.group_mounts(device_id,user_id,chat_id,path) VALUES($1,$2,$3,'/private/root')`,[device,owner,group])
  await user()
})
afterEach(async()=>{await db.query('ROLLBACK')})

describe('project local metadata and exact references, kept by the device that sent the file',()=>{
  it('admits any member\'s upload to a project chat: whether a file is uploaded is its sender\'s own setting',async()=>{
    // prepare reads the global transfer settings first; the transaction rolls this back.
    await service()
    await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=chat.file_transfer_limits.settings||EXCLUDED.settings",
      [{inventory_ready:true,file_max_bytes:1000,upload_permit_seconds:120, upload_edge_seconds:400, upload_sign_seconds:900, upload_inflight_seconds:600}])
    const PREPARE='SELECT chat.file_managed_upload_prepare($1,$2,$3,$4) AS r'
    for(const actor of [member,owner]) for(const kind of [null,'application/pdf','image/png']) {
      await user(actor)
      expect((await db.query(PREPARE,[group,actor,123,kind])).rows[0].r).toMatchObject({chat_id:group})
    }
  })
  it('refuses an upload over the configured size with that size in bytes',async()=>{
    await service()
    await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=chat.file_transfer_limits.settings||EXCLUDED.settings",
      [{inventory_ready:true,file_max_bytes:1000,upload_permit_seconds:120, upload_edge_seconds:400, upload_sign_seconds:900, upload_inflight_seconds:600}])
    await user(member)
    const refused=await fails('SELECT chat.file_managed_upload_prepare($1,$2,$3,$4)',[group,member,1001,null])
    // The limit is DETAIL too (20261219184000_too_large_names_its_limit), answered as limit_bytes.
    expect([refused.message,refused.hint,refused.detail]).toEqual(['File exceeds configured upload size of 1000 bytes','file_transfer_too_large','1000'])
    // A size below 1 byte is not too large: it is an invalid request (20261219187000_size_zero_is_invalid).
    for (const bytes of [0,-1]) {
      const invalid=await fails('SELECT chat.file_managed_upload_prepare($1,$2,$3,$4)',[group,member,bytes,null])
      expect([invalid.message,invalid.hint]).toEqual(['An upload declares its size, at least 1 byte','file_transfer_invalid'])
    }
  })
  it('publishes immutable device/project/path/SHA metadata, without a cloud blob, URL or key',async()=>{
    expect(await publish()).toMatchObject({item_id:item,version:1,sha256:sha,size_bytes:123})
    const local=await resolve()
    expect(local).toMatchObject({status:'ready',source:'local',item_id:item,version:1,sha256:sha,size_bytes:123,
      host_device_id:device,host_project_id:'root',host_root:null,host_account_id:owner,relative_path:'data/file.bin'})
    for(const field of ['url','data_key','root_path','download_id','storage_id','temporary_transfer','transfer_id']) expect(local[field]).toBeUndefined()
    await service()
    expect((await db.query('SELECT blob_id FROM chat.workspace_items WHERE id=$1',[item])).rows[0].blob_id).toBeNull()
    expect((await db.query('SELECT id FROM chat.file_transfer_storage WHERE blob_id IN (SELECT blob_id FROM chat.workspace_items WHERE id=$1)',[item])).rows).toEqual([])
    expect(await resolve({item_id:item},outsider)).toEqual({status:'gone',availability:'unavailable',expired_at:null})
  })
  it('rejects traversal, ambiguous platform paths, invalid SHA and sizes atomically; Unicode and empty files remain valid',async()=>{
    for(const path of ['/etc/passwd','../secret','a/../../secret','a/./b','a//b','a/','C:/secret','C:secret','a\\b','\\\\server\\file','a\nb','']) {
      expect((await fails(PUBLISH,args({3:path}))).code,path).toBe('23514')
      expect((await db.query('SELECT id FROM chat.workspace_items WHERE id=$1',[item])).rows).toEqual([])
    }
    for(const invalid of [{4:'XX'.repeat(32)},{4:'ab'},{5:-1},{7:''}]) expect((await fails(PUBLISH,args(invalid))).code).toBe('23514')
    await publish({3:'资料/空文件.txt',5:0,6:'空文件.txt'})
    expect(await resolve()).toMatchObject({relative_path:'资料/空文件.txt',size_bytes:0})
  })
  it('requires the caller\'s own device naming a project or its device store, and the moment the writer read the file',async()=>{
    // Another account's device is refused (the member's own device would be its own word, rule 13).
    await user(member)
    expect((await fails(PUBLISH,args({2:device}))).hint).toBe('file_transfer_denied')
    await user()
    // Where the device keeps the file is its own word: a project it names (mounted on the chat or not), or device-store.
    for(const project of [null,'']) {
      expect((await fails('SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,p_project=>$11) AS r',[...args(),project])).hint).toBe('file_transfer_invalid')
      await user()
    }
    await service()
    expect((await db.query('SELECT id FROM chat.workspace_items WHERE id=$1',[item])).rows).toEqual([])
    await user()
    const first=await publish()
    // A write to an existing file names the moment it read it (updated_at); one naming nothing, or an older moment, is refused.
    expect((await fails(PUBLISH,args())).hint).toBe('workspace_version_conflict')
    expect((await fails(PUBLISH_AT,atArgs('2020-01-01T00:00:00Z',{4:'cd'.repeat(32)}))).hint).toBe('workspace_version_conflict')
    const next=await publishAt(first.updated_at,{3:'data/new.bin',4:'cd'.repeat(32),5:456,6:'new.bin'})
    expect(next).toMatchObject({item_id:item,version:1,sha256:'cd'.repeat(32),size_bytes:456})
    expect(next.updated_at).not.toBe(first.updated_at)
    expect(await resolve({item_id:item})).toMatchObject({version:1,file_name:'new.bin',sha256:'cd'.repeat(32),size_bytes:456,relative_path:'data/new.bin',updated_at:next.updated_at})
    // The content it had is not kept: a reference naming a version (an older client's) reads the file as it is now.
    expect(await resolve({item_id:item,version:1})).toMatchObject({version:1,sha256:'cd'.repeat(32)})
    expect(await resolve({item_id:item,version:3})).toMatchObject({version:1,sha256:'cd'.repeat(32)})
    await user()
    expect((await fails(PUBLISH_AT,atArgs(first.updated_at,{4:'ef'.repeat(32)}))).hint).toBe('workspace_version_conflict')
    expect((await db.query('SELECT updated_by FROM chat.workspace_items WHERE id=$1',[item])).rows[0].updated_by).toBe(owner)
    await service()
    // The file itself names the revision and the device that keeps it.
    expect((await db.query('SELECT version,blob_id,inline_text,host_device_id,host_project_id,relative_path,sha256 FROM chat.workspace_items WHERE id=$1',[item])).rows)
      .toEqual([{version:1,blob_id:null,inline_text:null,host_device_id:device,host_project_id:'root',relative_path:'data/new.bin',sha256:'cd'.repeat(32)}])
  })
  it('publishes a composer attachment and its exact message pointer in one transaction through the existing RPC',async()=>{
    const message=randomUUID(),request={message_id:message,to_user_ids:[member],caption:'  shared caption  '}
    const result=(await db.query("SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root') AS r",[...args(),request])).rows[0].r
    expect(result).toMatchObject({item_id:item,version:1,message:{id:message,chat_id:group,sender_user_id:owner,file_item_id:item,file_version:1,is_whisper:false,to_user_ids:[member]}})
    expect(result.message.content).toBe('[附件] file.bin (application/octet-stream)\n[Size] 123\n[Kind] file\n[Caption]\nshared caption')
    expect(await resolve({message_id:message})).toMatchObject({status:'ready',source:'local',sha256:sha,version:1})
    expect((await db.query('SELECT source_message_ids FROM chat.workspace_items WHERE id=$1',[item])).rows)
      .toEqual([{source_message_ids:[message]}])
    // The private metadata write grants no remote mutation or arbitrary message-link capability.
    expect((await fails('SELECT file_private.link_project_message($1,$2)',[item,message])).hint).toBe('file_transfer_denied')
    await user()
    expect((await fails('SELECT file_private.link_project_message($1,$2)',[item,randomUUID()])).hint).toBe('file_transfer_denied')
    await db.query('SELECT file_private.link_project_message($1,$2)',[item,message])
    expect((await db.query('SELECT version,source_message_ids FROM chat.workspace_items WHERE id=$1',[item])).rows)
      .toEqual([{version:1,source_message_ids:[message]}])
  })
  it.each(['unique.bin','file.bin'])('keeps the allocated name consistent when a device publishes %s with a message',async name=>{
    await publish()
    const next=randomUUID(),message=randomUUID(),expected=name==='file.bin'?'file (2).bin':name
    const result=(await db.query("SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root') AS r",
      [...args({0:next,3:'data/'+next,6:name}),{message_id:message}])).rows[0].r
    expect(result.message).toMatchObject({id:message,sender_user_id:owner,file_item_id:next,file_version:1})
    expect(result.message.content).toContain('[附件] '+expected+' (')
    await service()
    expect((await db.query('SELECT filename,version,source_message_ids FROM chat.workspace_items WHERE id=$1',[next])).rows)
      .toEqual([{filename:expected,version:1,source_message_ids:[message]}])
    expect(await resolve({item_id:next})).toMatchObject({status:'ready',file_name:expected,version:1})
  })
  it('sends an agent\'s project file as that agent when its owner\'s device publishes it, under the ordinary can_act_as rule',async()=>{
    const send="SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root') AS r"
    const [ownAgent,straying,othersAgent]=[randomUUID(),randomUUID(),randomUUID()]
    await service()
    await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','own',$4,$6),($2,'agent','straying',$4,$6),($3,'agent','others',$5,$7)`,
      [ownAgent,straying,othersAgent,owner,member,device,otherDevice])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')",[group,ownAgent,othersAgent])
    await user()
    // Not the owner's agent, or the owner's agent outside this chat: refused before anything is written.
    for(const sender of [othersAgent,straying]) {
      const refused=await fails(send,[...args(),{message_id:randomUUID(),sender_user_id:sender}])
      expect([refused.code,refused.hint]).toEqual(['42501','file_transfer_denied'])
      await service()
      expect((await db.query('SELECT id FROM chat.workspace_items WHERE id=$1',[item])).rows).toEqual([])
      await user()
    }
    const message=randomUUID()
    const sent=(await db.query(send,[...args(),{message_id:message,sender_user_id:ownAgent,to_user_ids:[]}])).rows[0].r.message
    // The agent speaks as itself; sent_by_agent marks an agent speaking in its owner's name, which this is not.
    expect(sent).toMatchObject({id:message,sender_user_id:ownAgent,sent_by_agent:false,agent_sender:null,file_item_id:item,file_version:1})
    // Without a sender the caller sends, as before.
    const own=(await db.query(send,[...args({0:randomUUID(),3:'data/own.bin'}),{message_id:randomUUID()}])).rows[0].r.message
    expect(own).toMatchObject({sender_user_id:owner,sent_by_agent:false})
  })
  it('routes a plain file comment to the agent that published the device-kept attachment',async()=>{
    const agent=randomUUID(), message=randomUUID()
    await service()
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','file author',$2,$3)",[agent,owner,device])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')",[group,agent])
    await user()
    const file={op:'publish',p_item:item,p_chat:group,p_device:device,p_path:'data/file.bin',p_sha:sha,p_size:123,
      p_filename:'file.bin',p_type:type,p_project:'root',p_message:{message_id:message,sender_user_id:agent,to_user_ids:[]}}
    expect((await db.query('SELECT id,sender_user_id,file_item_id FROM chat.attachment_send($1::jsonb)',[JSON.stringify([file])])).rows)
      .toEqual([{id:message,sender_user_id:agent,file_item_id:item}])
    // Same source and self-filter as the composer when no name or @ is typed.
    const editors=(await db.query('SELECT created_by,updated_by FROM chat.workspace_get_as($1,$2)',[item,owner])).rows[0]
    const recipients=[...new Set([editors.created_by,editors.updated_by].filter(id=>id && id!==owner))]
    const comment=randomUUID(),body=`Please check gugu-file://${item}`
    expect((await db.query("SELECT to_user_ids FROM chat.send_message_idempotent($1,$2,$3,$4,$5,'text',NULL,NULL,false,false)",
      [comment,group,owner,recipients,body])).rows[0].to_user_ids).toEqual([agent])
    expect((await db.query('SELECT to_user_ids FROM identity.pull_agent_inbox_v2($1,$2) WHERE id=$3',[agent,group,comment])).rows)
      .toEqual([{to_user_ids:[agent]}])
    expect(await resolve({item_id:item},owner)).toMatchObject({host_device_id:device,host_account_id:owner})
  })
  it('attributes message-free puts and new content to the actor without changing the device owner',async()=>{
    const [agent,straying,otherAgent]=Array.from({length:3},randomUUID)
    await service()
    await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES
      ($1,'agent','editor',$4,$6),($2,'agent','outside',$4,$6),($3,'agent','another account',$5,$7)`,
      [agent,straying,otherAgent,owner,member,device,otherDevice])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')",[group,agent,otherAgent])
    await user()
    const write="SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,p_project=>'root',p_actor=>$11,p_expected_at=>$12) AS r"
    for(const actor of [straying,otherAgent,member,randomUUID()]) {
      expect(await fails(write,[...args(),actor,null])).toMatchObject({code:'42501',hint:'file_transfer_denied'})
    }
    expect((await fails(write,[...args({2:otherDevice}),agent,null])).hint).toBe('file_transfer_denied')
    expect(await fails(`SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root',p_actor=>$12)`,
      [...args(),{message_id:randomUUID(),sender_user_id:agent},owner])).toMatchObject({code:'22023'})
    expect((await db.query('SELECT id FROM chat.workspace_items WHERE id=$1',[item])).rows).toEqual([])
    const initial=(await db.query(write,[...args(),agent,null])).rows[0].r
    const editors=(id=item)=>db.query('SELECT created_by,updated_by FROM chat.workspace_get_as($1,$2)',[id,owner]).then(r=>r.rows[0])
    expect(await editors()).toEqual({created_by:agent,updated_by:null})
    const other=randomUUID()
    const prior=await publish({0:other,3:'data/legacy.bin',6:'legacy.bin'})
    expect(await editors(other)).toEqual({created_by:owner,updated_by:null})
    const edited=(await db.query(write,[...args({0:other,3:'data/legacy.bin',6:'legacy.bin',4:'cd'.repeat(32)}),agent,prior.updated_at])).rows[0].r
    expect(await editors(other)).toEqual({created_by:owner,updated_by:agent})
    await db.query(PUBLISH_AT,atArgs(edited.updated_at,{0:other,3:'data/legacy.bin',6:'legacy.bin',4:'cd'.repeat(32)}))
    expect(await editors(other)).toEqual({created_by:owner,updated_by:agent}) // An unchanged retry is not a new edit.
    expect((await db.query(PUBLISH_AT,atArgs(initial.updated_at,{4:'ef'.repeat(32)}))).rows[0].r.item_id).toBe(item)
    expect(await editors()).toEqual({created_by:agent,updated_by:owner})
    expect(await resolve({item_id:other},owner)).toMatchObject({host_device_id:device,host_account_id:owner})
  })
  it('rolls back the local file and revision when message authorization, payload or idempotency rejects sending',async()=>{
    const send="SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root')"
    const message=randomUUID();await db.query(`SELECT * FROM chat.send_message_idempotent($1,$2,$3,'{}','existing','text',NULL,NULL,false,false)`,[message,group,owner])
    expect(await fails(send,[...args(),{message_id:randomUUID(),to_user_ids:[outsider]}])).toMatchObject({code:'P0001',hint:'recipient_not_member',detail:outsider})
    await service()
    expect((await db.query('SELECT id FROM chat.workspace_items WHERE id=$1',[item])).rows).toEqual([])
    await user()
    for(const request of [{message_id:message},{message_id:randomUUID(),is_whisper:true},[],{message_id:randomUUID(),to_user_ids:'invalid'}]) {
      expect((await fails(send,[...args(),request])).message).toBeTruthy()
      await service()
      expect((await db.query('SELECT id FROM chat.workspace_items WHERE id=$1',[item])).rows).toEqual([])
      await user()
    }
  })
  it('preserves the existing sender thread fields without introducing a second thread ACL',async()=>{
    const thread=randomUUID(),plainId=randomUUID(),attachmentId=randomUUID()
    const plain=(await db.query(`SELECT * FROM chat.send_message_idempotent($1,$2,$3,'{}','thread control','text',NULL,$4,false,false)`,[plainId,group,owner,thread])).rows[0]
    expect(plain.thread_root_id).toBe(thread)
    const result=(await db.query("SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root') AS r",[...args(),{message_id:attachmentId,thread_root_id:thread}])).rows[0].r
    expect(result.message).toMatchObject({id:attachmentId,thread_root_id:plain.thread_root_id,file_item_id:item,file_version:1})
  })
  it('reads a message\'s file as it is now, and refuses deleted or hidden messages even when an item is readable',async()=>{
    const first=await publish()
    // Use the production envelope to exercise the same send trigger as a client.
    await service()
    const envelope=(await db.query('SELECT chat.workspace_item_envelope($1) AS e',[item])).rows[0].e
    const id=randomUUID()
    await user()
    await db.query(`SELECT * FROM chat.send_message_idempotent($1,$2,$3,'{}',$4,'attachment',NULL,NULL,false,false,NULL,$5,1)`,[id,group,owner,envelope,item])
    await user();await publishAt(first.updated_at,{3:'data/new.bin',4:'cd'.repeat(32),5:456,6:'new.bin'})
    // The message is about the file: it reads the file's content now; its text keeps the envelope it was sent with.
    expect(await resolve({message_id:id})).toMatchObject({version:1,sha256:'cd'.repeat(32),file_name:'new.bin'})
    await service()
    expect((await db.query('SELECT content,file_version FROM chat.messages WHERE id=$1',[id])).rows).toEqual([{content:envelope,file_version:1}])
    // A retracted message is a deleted one (20261219182500_close_message_retraction).
    await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1',[id])
    expect(await resolve({message_id:id})).toEqual({status:'gone',availability:'unavailable',expired_at:null})
    await user()
    const hidden=randomUUID()
    await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,is_whisper,to_user_ids) VALUES($1,$2,$3,$4,true,$5)',[hidden,group,owner,'private', [hiddenReader]])
    // A member it did not reach: refused as such (20261218100000_file_resolve_denied), not told it is gone.
    expect(await resolve({message_id:hidden})).toEqual({status:'denied'})
    expect(await resolve({item_id:item})).toMatchObject({status:'ready'})
  })
  it('rejects alternate or malformed reference shapes without manufacturing broader authority',async()=>{
    await publish();await user(member)
    for(const ref of [null,[],{}, {item_id:item,message_id:randomUUID()},{item_id:item,version:0},{item_id:item,version:1.5},
      {item_id:item,version:'1'},{item_id:item,version:1000000000},{item_id:item,path:'../secret'},{attachment_id:randomUUID(),item_id:item}]) {
      expect((await fails('SELECT chat.file_resolve_as($1,$2)',[ref,member])).hint).toBe('file_transfer_invalid')
    }
    expect(await resolve({item_id:'bad-id'})).toEqual({status:'gone',availability:'unavailable',expired_at:null})
    expect(await resolve()).toMatchObject({status:'ready'})
  })
  const MOVE='SELECT * FROM chat.workspace_move_as($1,$2,$3,$4,$5)'
  it('lets any member rename a local file under the ordinary folder rules; its bytes stay with its device',async()=>{
    await publish();await user(member)
    expect((await db.query(MOVE,[item,member,null,'renamed.bin',null])).rows[0]).toMatchObject({version:1,filename:'renamed.bin'})
    expect(await resolve()).toMatchObject({status:'ready',version:1,file_name:'renamed.bin',host_device_id:device,sha256:sha,relative_path:'data/file.bin'})
  })
  // Renaming or moving changes where a file is, not what it holds: no new content, no new number.
  it('lets the owner rename and move a local file, keeping the bytes and the device that keeps them',async()=>{
    await publish();await user()
    expect((await db.query(MOVE,[item,owner,null,'renamed.bin',null])).rows[0]).toMatchObject({version:1,filename:'renamed.bin'})
    await user()
    expect((await db.query(MOVE,[item,owner,'资料/2026',null,null])).rows[0]).toMatchObject({version:1,filename:'renamed.bin',path:'资料/2026/renamed.bin'})
    expect(await resolve()).toMatchObject({status:'ready',source:'local',version:1,file_name:'renamed.bin',sha256:sha,size_bytes:123,relative_path:'data/file.bin'})
    // @@@legacy-shim: an older client's expected version is not a lock any more.
    await user()
    expect((await db.query(MOVE,[item,owner,null,'again.bin',7])).rows[0]).toMatchObject({version:1,filename:'again.bin'})
  })
  // The folder App sorts and groups by updated_at, the content's time: tidying files (rename, move) is not editing them.
  // A case is one transaction, so now() is one instant: the content time is first set back to a known past moment.
  it('keeps a local file\'s content time through a rename and a move; the next published bytes move it',async()=>{
    await publish();await service()
    const past='2020-01-01 00:00:00+00'
    await db.query("SET LOCAL session_replication_role='replica'")
    await db.query('UPDATE chat.workspace_items SET updated_at=$2 WHERE id=$1',[item,past])
    await db.query("SET LOCAL session_replication_role='origin'")
    const at=async()=>{await service();return (await db.query("SELECT to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')||'+00' AS at FROM chat.workspace_items WHERE id=$1",[item])).rows[0].at}
    expect(await at()).toBe(past)
    await user()
    await db.query(MOVE,[item,owner,null,'renamed.bin',null])
    await user()
    await db.query(MOVE,[item,owner,'资料/2026',null,null])
    expect(await at(),'a rename or a move counted as a content change').toBe(past)
    // The same bytes published again are not a change either; the writer names the moment it read the file.
    await user();await publishAt(past,{6:'renamed.bin'})
    expect(await at()).toBe(past)
    await user();await publishAt(past,{3:'data/new.bin',4:'cd'.repeat(32),5:456,6:'renamed.bin'})
    expect(await at(),'new bytes did not move the content time').not.toBe(past)
  })
  // A rename does not change the content, so it does not move the stamp: a writer that read the file before the rename
  // still writes; one that read it before another writer's new bytes is refused.
  it('keeps the stamp through a rename; a publication from before newer bytes is refused',async()=>{
    const first=await publish();await user()
    await db.query(MOVE,[item,owner,null,'renamed.bin',null])
    expect((await resolve()).updated_at).toBe(first.updated_at)
    await user()
    const next=await publishAt(first.updated_at,{3:'data/new.bin',4:'cd'.repeat(32),5:456,6:'renamed.bin'})
    await user()
    expect((await fails(PUBLISH_AT,atArgs(first.updated_at,{3:'data/newer.bin',4:'ef'.repeat(32),5:789,6:'renamed.bin'}))).hint).toBe('workspace_version_conflict')
    expect(await resolve()).toMatchObject({version:1,file_name:'renamed.bin',sha256:'cd'.repeat(32),relative_path:'data/new.bin',updated_at:next.updated_at})
  })
  // A write that changes nothing changes nothing: a client that retries a rename, or publishes the same local file again,
  // leaves the stamp where it was.
  it('changes nothing for an unchanged move or an unchanged publication; names compare as the server stores them',async()=>{
    const first=await publish();await user()
    expect((await db.query(MOVE,[item,owner,null,'file.bin',null])).rows[0]).toMatchObject({version:1,filename:'file.bin'})
    await user()
    expect(await publishAt(first.updated_at)).toMatchObject({version:1,sha256:sha,updated_at:first.updated_at})
    // A trailing zero-width space is not a different name.
    await user()
    expect(await publishAt(first.updated_at,{6:'file.bin​'})).toMatchObject({version:1,updated_at:first.updated_at})
    await user()
    expect((await db.query(MOVE,[item,owner,null,' file.bin​',null])).rows[0]).toMatchObject({version:1,filename:'file.bin'})
    // @@@legacy-shim: a publisher naming only a version is not locked; the same revision is still no change.
    await user()
    expect(await publish({8:7})).toMatchObject({version:1,updated_at:first.updated_at})
    expect(await resolve()).toMatchObject({file_name:'file.bin',relative_path:'data/file.bin',sha256:sha,updated_at:first.updated_at})
  })
  it('keeps a stored file\'s bytes and stamp through renames and moves',async()=>{
    await service()
    const object=group+'/'+owner+'/'+randomUUID()+'.bin'
    await db.query("INSERT INTO storage.objects(bucket_id,name,metadata) VALUES('workspace',$1,$2)",[object,{size:123,mimetype:type}])
    await db.query(`INSERT INTO chat.workspace_items(id,chat_id,kind,filename,content_type,size_bytes,created_by,blob_id)
      VALUES($1,$2,'file','stored.bin',$3,123,$4,chat.file_blob_for_object('workspace',$5))`,[item,group,type,owner,object])
    const stored=async()=>{await service();return (await db.query('SELECT version,blob_id,updated_at FROM chat.workspace_items WHERE id=$1',[item])).rows}
    const before=await stored()
    for(let round=0;round<3;round++) {
      await user()
      expect((await db.query(MOVE,[item,owner,null,'stored.bin',null])).rows[0]).toMatchObject({version:1,filename:'stored.bin'})
    }
    // An NFD spelling of an NFC name is the stored name.
    await user()
    expect((await db.query(MOVE,[item,owner,null,'café.bin'.normalize('NFC'),null])).rows[0]).toMatchObject({version:1,filename:'café.bin'.normalize('NFC')})
    await user()
    expect((await db.query(MOVE,[item,owner,null,'café.bin'.normalize('NFD'),null])).rows[0]).toMatchObject({version:1,filename:'café.bin'.normalize('NFC')})
    await user()
    expect((await db.query(MOVE,[item,owner,'资料',null,null])).rows[0]).toMatchObject({version:1,path:'资料/'+'café.bin'.normalize('NFC')})
    expect(await stored()).toEqual(before)
  })
  // "itinerary.md has no version 1 any more (it is at version 1)": a project file kept on a device has no cloud blob, and
  // sending it by reference (message_send_file with file) must still send it, in its own chat, as it is now.
  it('sends a local file by reference in its own chat, as it is now; a copy elsewhere or a read-only copy waits for its upload',async()=>{
    const SHARE='SELECT * FROM chat.attachment_share(p_item_id=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,p_read_only=>$5)'
    const first=await publish();await user()
    expect((await db.query(SHARE,[item,randomUUID(),group,owner,false])).rows[0]).toMatchObject({file_item_id:item,file_version:1})
    await user();await publishAt(first.updated_at,{3:'data/new.bin',4:'cd'.repeat(32),5:456})
    await user()
    const sent=(await db.query(SHARE,[item,randomUUID(),group,owner,false])).rows[0]
    expect(sent).toMatchObject({file_item_id:item,file_version:1})
    expect(sent.content).toContain('[Size] 456')
    // A read-only send of a writable file is a new file holding its bytes, and these bytes are on the device: it uploads them first.
    expect(await fails(SHARE,[item,randomUUID(),group,owner,true])).toMatchObject({hint:'file_upload_needed',detail:item})
    // Another chat: the same.
    const other=randomUUID();await service()
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','elsewhere',$2)",[other,owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')",[other,owner])
    await user()
    expect(await fails(SHARE,[item,randomUUID(),other,owner,false])).toMatchObject({hint:'file_upload_needed',detail:item,message:'file.bin is kept on the device that sent it: that device uploads it once, then it is sent'})
  })
  // Whether a device-kept file can be read does not ask which folders the device mounts on the group: it can while its
  // device exists. Whether a reader reaches that device is decided when it reads.
  it('reads a local file while its device exists, whatever the device mounts; gone once the device is removed',async()=>{
    await publish();await service()
    await db.query('DELETE FROM identity.group_mounts WHERE device_id=$1',[device])
    expect(await resolve()).toMatchObject({status:'ready',source:'local',host_device_id:device,availability:'available'})
    // A project the device never listed is still its own word for where it keeps a file.
    await user();expect(await publish({0:randomUUID(),3:'data/other.bin'})).toMatchObject({version:1})
    await service();await db.query('DELETE FROM identity.gugu_devices WHERE device_id=$1',[device])
    expect(await resolve()).toEqual({status:'gone',availability:'unavailable',expired_at:null})
  })
  it('answers where the device keeps a file: its project root there and the path in it',async()=>{
    const ROOTED="SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,p_project=>$11,p_root=>$12) AS r"
    const first=(await db.query(ROOTED,[...args(),'root','/Users/someone/project'])).rows[0].r
    expect(await resolve(undefined,owner)).toMatchObject({source:'local',host_project_id:'root',host_root:'/Users/someone/project',relative_path:'data/file.bin'})
    // The absolute root names the holder's folders: another member reads where it is in the project, not the root.
    expect(await resolve()).toMatchObject({source:'local',host_project_id:'root',host_root:null,relative_path:'data/file.bin'})
    // @@@legacy-shim: a publisher that reports no root (released before roots) keeps the root known for that project.
    await user();await publishAt(first.updated_at,{3:'data/new.bin',4:'cd'.repeat(32)})
    expect(await resolve(undefined,owner)).toMatchObject({host_root:'/Users/someone/project',relative_path:'data/new.bin'})
    // The device store has no project root; a root with a control character is refused.
    await user()
    expect((await fails(ROOTED,[...args({0:randomUUID(),3:'kept.bin'}),'device-store','/Users/someone'])).hint).toBe('file_transfer_invalid')
    expect((await fails(ROOTED,[...args({0:randomUUID(),3:'kept.bin'}),'root','/bad\nroot'])).code).toBe('23514')
    const stored=randomUUID()
    await db.query(ROOTED,[...args({0:stored,3:'kept.bin'}),'device-store',null])
    expect(await resolve({item_id:stored},owner)).toMatchObject({host_project_id:'device-store',host_root:null,relative_path:'kept.bin'})
    // Members do not read where a device keeps a file directly: only through the file functions.
    await user(member)
    expect((await fails('SELECT host_root FROM chat.workspace_items WHERE id=$1',[item])).code).toBe('42501')
  })
  it('does not convert an existing document or cross-group item into a local file',async()=>{
    await service()
    await db.query("INSERT INTO chat.workspace_items(id,chat_id,kind,filename,content_type,created_by) VALUES($1,$2,'document','doc.md','text/markdown',$3)",[item,group,owner])
    await user()
    expect((await fails(PUBLISH,args({8:1}))).hint).toBe('file_transfer_conflict')
    expect((await db.query('SELECT kind FROM chat.workspace_items WHERE id=$1',[item])).rows[0].kind).toBe('document')
  })
  it('continues to resolve existing managed files through their original ACL and distinguishes expired references',async()=>{
    await service()
    const object=group+'/'+owner+'/'+randomUUID()+'.bin'
    await db.query("INSERT INTO storage.objects(bucket_id,name,metadata) VALUES('workspace',$1,$2)",[object,{size:123,mimetype:type}])
    await db.query(`INSERT INTO chat.workspace_items(id,chat_id,kind,filename,content_type,size_bytes,created_by,blob_id)
      VALUES($1,$2,'file','managed.bin',$3,123,$4,chat.file_blob_for_object('workspace',$5))`,[item,group,type,owner,object])
    expect(await resolve()).toMatchObject({status:'ready',source:'managed-object',object_name:object})
    expect(await resolve({item_id:item},outsider)).toEqual({status:'gone',availability:'unavailable',expired_at:null})
    await service();await db.query('UPDATE chat.file_transfer_storage_refs SET expired_at=now() WHERE chat_id=$1',[group])
    expect(await resolve()).toMatchObject({status:'expired',source:'managed-object'})
  })
  it('has no direct API table access or public helper grants; intended metadata APIs remain authenticated',async()=>{
    await service()
    for(const role of ['anon','authenticated']) for(const table of ['file_upload_requests']) {
      for(const permission of ['SELECT','INSERT','UPDATE','DELETE']) expect((await db.query('SELECT has_table_privilege($1,$2,$3) AS ok',[role,'chat.'+table,permission])).rows[0].ok).toBe(false)
    }
    expect((await db.query("SELECT to_regclass('chat.file_temporary_transfers') AS t")).rows[0].t).toBeNull()
    for(const gone of ['chat.file_project_policy_as(text,text,text,boolean,boolean,text)','chat.file_project_policy_for(text,text)',
      'chat.file_temporary_request(jsonb,text,uuid)','chat.file_resolve_for(jsonb,text,text)',
      'chat.file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone)',
      'chat.file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone,text)']) {
      expect((await db.query('SELECT to_regprocedure($1) AS f',[gone])).rows[0].f,gone).toBeNull()
    }
    for(const signature of ['file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone,text,text)',
      'file_resolve_as(jsonb,text)','file_upload_request(jsonb,text)','file_device_upload_settle(uuid,text)']) {
      expect((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS ok",['chat.'+signature])).rows[0].ok).toBe(true)
      expect((await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS ok",['chat.'+signature])).rows[0].ok).toBe(false)
    }
    expect((await db.query("SELECT has_function_privilege('authenticated','chat.file_device_version_integrity()','EXECUTE') AS ok")).rows[0].ok).toBe(false)
    expect((await db.query("SELECT has_function_privilege('authenticated','chat.file_item_preview_take()','EXECUTE') AS ok")).rows[0].ok).toBe(false)
    expect((await db.query("SELECT has_function_privilege('authenticated','chat.workspace_item_envelope(uuid)','EXECUTE') AS ok")).rows[0].ok).toBe(false)
    expect((await db.query("SELECT prosecdef FROM pg_proc WHERE oid='chat.file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone,text,text)'::regprocedure")).rows[0].prosecdef).toBe(false)
    const inner='file_private.publish_revision(uuid,text,text,text,text,text,bigint,text,text,integer,uuid,integer,integer,timestamp with time zone,boolean,text,text)'
    expect((await db.query("SELECT prosecdef FROM pg_proc WHERE oid=$1::regprocedure",[inner])).rows[0].prosecdef).toBe(true)
    expect((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS ok",[inner])).rows[0].ok).toBe(true)
    expect((await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS ok",[inner])).rows[0].ok).toBe(false)
    const schemas=(await db.query("SELECT rolconfig FROM pg_roles WHERE rolname='authenticator'")).rows[0].rolconfig
    expect(schemas.find((value:string)=>value.startsWith('pgrst.db_schemas='))).not.toMatch(/file_private/)

  })
  it('lets any member replace a local file with uploaded bytes: it becomes a stored file, and nothing of it stays on a device',async()=>{
    await publish();await limits()
    await user(member)
    const permit=(await db.query('SELECT chat.file_managed_upload_as($1,$2,$3,128) AS r',[randomUUID(),group,member])).rows[0].r
    await service();await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,128,$4)',[member,permit.staging_key,'cd'.repeat(32),type])
    await db.query('SELECT chat.file_managed_upload_registered($1,$2)',[permit.staging_key,member])
    const stamp=(await resolve()).updated_at
    await user(member)
    await db.query('SELECT * FROM chat.file_replace_as(p_staging_key=>$1,p_item_id=>$2,p_as_user_id=>$3,p_expected_updated_at=>$4)',[permit.staging_key,item,member,stamp])
    expect(await resolve()).toMatchObject({status:'ready',source:'managed-object',version:1,sha256:'cd'.repeat(32)})
    await service()
    expect((await db.query('SELECT sha256,host_device_id,host_project_id,host_root,relative_path FROM chat.workspace_items WHERE id=$1',[item])).rows)
      .toEqual([{sha256:null,host_device_id:null,host_project_id:null,host_root:null,relative_path:null}])
    await user(member)
    expect((await db.query('SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)',[item,member,'changed.bin'])).rows[0]).toMatchObject({filename:'changed.bin'})
  })
  it('keeps an image size on the file that names the bytes, wherever they are kept',async()=>{
    const PUBLISH_SIZED="SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,'root',$11,$12) AS r"
    const png='ef'.repeat(32),sized=randomUUID()
    await db.query(PUBLISH_SIZED,[...args({0:sized,3:'pics/a.png',4:png,6:'a.png',7:'image/png'}),1280,720])
    expect(await resolve({item_id:sized})).toMatchObject({source:'local',file_name:'a.png',width:1280,height:720})
    await user()
    expect((await fails(PUBLISH_SIZED,[...args({0:randomUUID(),3:'pics/b.png',6:'b.png'}),10,null])).hint).toBe('file_transfer_invalid')
    // Dimensions belong to the row that names the bytes: registering the same sha elsewhere changes neither row.
    await service()
    const registered=(await db.query("SELECT * FROM chat.file_blob_register($1,$2,$3,123,'image/png',1281,721)",[owner,'staging/'+owner+'/'+randomUUID(),png])).rows[0]
    expect((await db.query('SELECT width,height FROM chat.file_blobs WHERE id=$1',[registered.blob_id])).rows[0]).toEqual({width:1281,height:721})
    expect(await resolve({item_id:sized})).toMatchObject({source:'local',width:1280,height:720})
    await service()
    expect((await db.query('SELECT width,height,sha256 FROM chat.workspace_items WHERE id=$1',[sized])).rows).toEqual([{width:1280,height:720,sha256:png}])
  })
})

// read_only is decided when a file is made and never changes; a read-only file's content never changes.
describe('a device-kept file made read-only',()=>{
  const PUBLISH_RO=`SELECT file_private.publish_revision(p_item=>$1,p_chat=>$2,p_device=>$3,p_project=>'root',p_path=>$4,p_sha=>$5,p_size=>$6,
    p_filename=>$7,p_type=>$8,p_expected=>$9,p_expected_at=>$10,p_read_only=>$11) AS r`
  const ro=(at:string|null,readOnly:boolean,overrides:Record<number,unknown>={})=>
    Object.assign([item,group,device,'data/file.bin',sha,123,'file.bin',type,null,at,readOnly],overrides)
  const readOnlyOf=async(id=item)=>{await service();return (await db.query('SELECT read_only FROM chat.workspace_items WHERE id=$1',[id])).rows[0]?.read_only}
  it('is made read-only by its publisher, and says so to its readers',async()=>{
    expect((await db.query(PUBLISH_RO,ro(null,true))).rows[0].r).toMatchObject({item_id:item,version:1,sha256:sha})
    expect(await readOnlyOf()).toBe(true)
    expect(await resolve()).toMatchObject({status:'ready',source:'local',read_only:true})
  })
  it('refuses new bytes, even from its own device with the current stamp; the same revision again changes nothing',async()=>{
    const first=(await db.query(PUBLISH_RO,ro(null,true))).rows[0].r
    await user()
    expect((await fails(PUBLISH_AT,atArgs(first.updated_at,{3:'data/new.bin',4:'cd'.repeat(32),5:456}))).hint).toBe('file_read_only')
    // @@@legacy-shim: an older client naming only a version is not locked, but a read-only file still refuses it.
    expect((await fails(PUBLISH,args({4:'cd'.repeat(32),8:1}))).hint).toBe('file_read_only')
    expect(await publishAt(first.updated_at)).toMatchObject({version:1,sha256:sha,updated_at:first.updated_at})
    // A writer that read it before some change is told so before anything else.
    expect((await fails(PUBLISH_AT,atArgs('2020-01-01T00:00:00Z'))).hint).toBe('workspace_version_conflict')
    expect(await resolve()).toMatchObject({sha256:sha,relative_path:'data/file.bin',read_only:true,updated_at:first.updated_at})
  })
  it('cannot be made read-only, or writable, after it is made',async()=>{
    const first=await publish()
    await user()
    expect((await fails(PUBLISH_RO,ro(first.updated_at,true,{4:'cd'.repeat(32)}))).hint).toBe('file_transfer_invalid')
    expect((await fails(PUBLISH_RO,ro(first.updated_at,true))).hint).toBe('file_transfer_invalid')
    expect(await readOnlyOf()).toBe(false)
    await user()
    expect((await fails("SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'root',NULL,NULL,$12) AS r",
      [...args({4:'cd'.repeat(32)}),{message_id:randomUUID(),read_only:true},first.updated_at])).hint).toBe('file_transfer_invalid')
    // Nobody may turn it either way afterwards, not even the service.
    await service()
    expect((await fails('UPDATE chat.workspace_items SET read_only=true WHERE id=$1',[item])).hint).toBe('file_read_only_fixed')
  })
  it('is made read-only by a message that sends it so, and the message is about that file',async()=>{
    const message=randomUUID()
    const result=(await db.query("SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root') AS r",[...args(),{message_id:message,read_only:true}])).rows[0].r
    expect(result.message).toMatchObject({id:message,file_item_id:item,file_version:1})
    expect(await readOnlyOf()).toBe(true)
    // Without read_only the file is writable, as before.
    const plain=randomUUID()
    await user()
    await db.query("SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,p_project=>'root') AS r",[...args({0:plain,3:'data/plain.bin'}),{message_id:randomUUID()}])
    expect(await readOnlyOf(plain)).toBe(false)
  })
  it('has no writable copy in the folder until its device uploads it: its bytes are on the device',async()=>{
    for(const readOnly of [true,false]) {
      const id=randomUUID()
      await user()
      await db.query(PUBLISH_RO,ro(null,readOnly,{0:id,3:'data/'+id}))
      await user()
      expect(await fails('SELECT * FROM chat.workspace_copy_as($1,$2)',[id,owner])).toMatchObject({hint:'file_upload_needed',detail:id})
    }
    await service()
    expect((await db.query("SELECT count(*)::int AS n FROM chat.workspace_items WHERE chat_id=$1 AND filename LIKE '%副本%'",[group])).rows[0].n).toBe(0)
  })
})
