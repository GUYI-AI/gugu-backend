import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

// A file kept on a device: a reader that cannot reach the device asks it for the bytes (chat.file_upload_request); the
// device uploads them as any upload and settles them on the file (chat.file_device_upload_settle). From then on it is what
// that upload made it: a stored file with the same content, or a live document where the upload was text read as one.
const url=process.env.GUGU_INTEGRATION_DATABASE_URL??''
let db:pg.Client, owner:string, member:string, outsider:string, group:string, device:string, theirs:string, item:string
const sha='ab'.repeat(32), other='cd'.repeat(32), type='application/octet-stream', root='/Users/owner/project'
const PUBLISH=`SELECT file_private.publish_revision(p_item=>$1,p_chat=>$2,p_device=>$3,p_project=>'root',p_path=>'data/file.bin',
  p_sha=>$4,p_size=>123,p_filename=>'file.bin',p_type=>$5,p_read_only=>$6,p_root=>$7) AS r`
const REQUEST='SELECT chat.file_upload_request($1,$2) AS r'
const SETTLE='SELECT chat.file_device_upload_settle($1,$2) AS r'
async function user(id=owner) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:id,role:'authenticated'})])
}
async function service() { await db.query('RESET ROLE') }
async function fails(sql:string,args:unknown[]=[]) {
  await db.query('SAVEPOINT refused')
  try { await db.query(sql,args) } catch(error) {
    await db.query('ROLLBACK TO SAVEPOINT refused');return error as pg.DatabaseError
  }
  throw Error('Expected refusal: '+sql)
}
async function publish({id=item,readOnly=false}={}) {
  await user()
  return (await db.query(PUBLISH,[id,group,device,sha,type,readOnly,root])).rows[0].r
}
async function request(as=member,ref:unknown={item_id:item}) {
  await user(as)
  return (await db.query(REQUEST,[ref,as])).rows[0].r
}
async function resolve(as=member,ref:unknown={item_id:item}) {
  await user(as)
  return (await db.query('SELECT chat.file_resolve_as($1,$2) AS r',[ref,as])).rows[0].r
}
/**
 * An upload of `as`, registered as the attachments function registers any upload (its bytes hashed to `hash`), with the
 * text projection the upload classifier recorded when it read them as a live document (`document`).
 */
async function upload(as=owner,hash=sha,size=123,document:{text:string,content_type:string}|null=null) {
  await user(as)
  const permit=(await db.query('SELECT chat.file_managed_upload_as($1,$2,$3,$4) AS r',[randomUUID(),group,as,size])).rows[0].r
  await service()
  const blob=(await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5)',[as,permit.staging_key,hash,size,type])).rows[0].blob_id
  await db.query('SELECT chat.file_managed_upload_registered($1,$2,$3)',[permit.staging_key,as,document])
  return {key:permit.staging_key as string,blob:blob as string}
}
async function settle(key:string,as=owner,id=item) {
  await user(as)
  return (await db.query(SETTLE,[id,key])).rows[0].r
}
async function row(id=item) {
  await service()
  return (await db.query(`SELECT blob_id,sha256,host_device_id,host_project_id,host_root,relative_path,read_only,updated_at
    FROM chat.workspace_items WHERE id=$1`,[id])).rows[0]
}
async function notices(id=item) {
  await service()
  return (await db.query("SELECT topic,event,payload,private FROM realtime.messages WHERE event='files.upload' AND payload->>'item_id'=$1",[id])).rows
}
beforeAll(async()=>{
  if(!['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw Error('On-demand upload contracts require an isolated loopback database')
  db=new pg.Client({connectionString:url});await db.connect()
})
afterAll(async()=>{await db?.end()})
beforeEach(async()=>{
  await db.query(BEGIN_READING_REVISIONS)
  ;[owner,member,outsider,group,device,theirs,item]=Array.from({length:7},randomUUID)
  for(const id of [owner,member,outsider]) await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`,[id,id+'@on-demand-upload.invalid'])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','on-demand upload',$2)",[group,owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",[group,owner,member])
  for(const [id,account,label] of [[device,owner,'Studio Mac'],[theirs,member,'Linux 1']]) await db.query(
    `INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,$3,'fixture','linux')`,[id,account,label])
  const baseline=Number((await db.query("SELECT chat.file_transfer_usage('upload','global','*') AS n")).rows[0].n)
  await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings",
    [{inventory_ready:true,storage_global_bytes:baseline+10000,storage_account_bytes:10000,storage_group_bytes:10000,
      download_global_bytes:10000,download_account_bytes:10000,download_group_bytes:10000,
      upload_permit_seconds:120,upload_edge_seconds:400,upload_sign_seconds:900,upload_inflight_seconds:600,
      sign_window_seconds:60,sign_account_count:100,sign_group_count:100,file_max_bytes:1000}])
})
afterEach(async()=>{await db.query('ROLLBACK')})

describe('a reader asks the device that keeps a file for its bytes',()=>{
  it('tells an online holder once on its own device channel, with where it keeps the file',async()=>{
    await publish()
    expect(await request()).toEqual({status:'requested',item_id:item,host_device_id:device,host_label:'Studio Mac'})
    expect(await notices()).toMatchObject([{topic:`gugu:${device}:rpc`,event:'files.upload',private:true,payload:{item_id:item,chat_id:group,sha256:sha,
      size_bytes:123,host_project_id:'root',host_root:root,relative_path:'data/file.bin'}}])
    // Asked again within 30 seconds (by the same reader): answered the same, the holder is not told twice.
    expect(await request()).toMatchObject({status:'requested',item_id:item})
    expect(await notices()).toHaveLength(1)
    // Nothing about the file changed by being asked for.
    expect((await row()).blob_id).toBeNull()
  })
  it('names the holder when its device is offline, and tells it nothing',async()=>{
    await publish();await service()
    await db.query("UPDATE identity.gugu_devices SET status='offline' WHERE device_id=$1",[device])
    expect(await request()).toEqual({status:'offline',item_id:item,host_device_id:device,host_label:'Studio Mac'})
    expect(await notices()).toEqual([])
  })
  it('answers a reader outside the chat as the resolver does (gone), and tells the holder nothing',async()=>{
    await publish()
    expect(await request(outsider)).toMatchObject({status:'gone'})
    expect(await notices()).toEqual([])
  })
  it('answers a stored file as it is read, without asking any device',async()=>{
    const {key}=await upload(member)
    await user(member)
    const placed=(await db.query('SELECT * FROM chat.file_place_as($1,$2,$3,$4)',[key,group,member,'stored.bin'])).rows[0]
    expect(await request(member,{item_id:placed.id})).toMatchObject({status:'ready',source:'managed-object',item_id:placed.id})
    expect(await notices(placed.id)).toEqual([])
  })
  it('refuses to ask for bytes an upload cannot carry',async()=>{
    await publish();await service()
    await db.query(`UPDATE chat.file_transfer_limits SET settings=settings||'{"file_max_bytes":122}' WHERE scope='global'`)
    await user(member)
    expect((await fails(REQUEST,[{item_id:item},member])).hint).toBe('file_transfer_too_large')
    expect(await notices()).toEqual([])
  })
})

describe('the holder settles its upload on the file it keeps',()=>{
  it('makes the file a stored file with the same content: its stamp stays, others read it from the cloud',async()=>{
    const before=await publish()
    const {key,blob}=await upload()
    expect(await settle(key)).toEqual({status:'stored',item_id:item,updated_at:before.updated_at})
    const after=await row()
    expect(after).toMatchObject({blob_id:blob,sha256:null,host_device_id:null,host_project_id:null,host_root:null,relative_path:null,read_only:false})
    expect(await resolve()).toMatchObject({status:'ready',source:'managed-object',item_id:item,sha256:sha,availability:'available',updated_at:before.updated_at})
    // A reader asking now is answered with the stored file; no device is told.
    expect(await request()).toMatchObject({status:'ready',source:'managed-object'})
    expect(await notices()).toEqual([])
  })
  // 「反常识-群与文件」 rule 11: sent to another chat, a kept file is copied like any file. Until its device has uploaded it
  // the caller is told so, with the file, and asks again after the upload; the upload makes it a stored file.
  it('sends and forwards a kept file to another chat as a copy of its upload, once its device has uploaded it',async()=>{
    const SHARE='SELECT * FROM chat.attachment_share(p_item_id=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4)'
    const FORWARD='SELECT * FROM chat.attachment_forward(p_source_message_id=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4)'
    const elsewhere=randomUUID()
    await service()
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','elsewhere',$2)",[elsewhere,owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')",[elsewhere,owner])
    await publish({readOnly:true})
    await user()
    const sent=(await db.query(SHARE,[item,randomUUID(),group,owner])).rows[0]
    expect(sent).toMatchObject({file_item_id:item})
    const needed={hint:'file_upload_needed',detail:item,message:'file.bin is kept on the device that sent it: that device uploads it once, then it is sent'}
    expect(await fails(SHARE,[item,randomUUID(),elsewhere,owner])).toMatchObject(needed)
    expect(await fails(FORWARD,[sent.id,randomUUID(),elsewhere,owner])).toMatchObject(needed)
    expect(await fails('SELECT * FROM chat.workspace_copy_as($1,$2)',[item,owner])).toMatchObject({hint:'file_upload_needed',detail:item})
    const {key,blob}=await upload()
    await settle(key);await user()
    const shared=(await db.query(SHARE,[item,randomUUID(),elsewhere,owner])).rows[0]
    const forwarded=(await db.query(FORWARD,[sent.id,randomUUID(),elsewhere,owner])).rows[0]
    for(const copy of [shared,forwarded]) {
      expect(copy.file_item_id).not.toBe(item)
      expect(await row(copy.file_item_id)).toMatchObject({blob_id:blob,host_device_id:null,read_only:true})
    }
    // The original is a stored file now, the same content.
    expect(await row()).toMatchObject({blob_id:blob,host_device_id:null,read_only:true})
  })
  it('settles a read-only file too, and it stays read-only',async()=>{
    const before=await publish({readOnly:true})
    const {key,blob}=await upload()
    expect(await settle(key)).toMatchObject({status:'stored',updated_at:before.updated_at})
    expect(await row()).toMatchObject({blob_id:blob,host_device_id:null,read_only:true})
    expect(await resolve()).toMatchObject({source:'managed-object',read_only:true})
    // Its content still never changes.
    const {key:next}=await upload(owner,other)
    await user()
    expect((await fails('SELECT * FROM chat.file_replace_as(p_staging_key=>$1,p_item_id=>$2,p_as_user_id=>$3,p_expected_updated_at=>$4)',
      [next,item,owner,before.updated_at])).hint).toBe('file_read_only')
  })
  // One upload classifier (workspaceUpload): a kept file's upload is read as `place` reads one. Text within the live-text
  // limit becomes a live document, the same text, that every reader opens and edits live from now on.
  it('makes a kept text file a live document when its upload was read as one, and a retry changes nothing',async()=>{
    const text='# Notes\n\nkept on a device\n',bytes=Buffer.from(text),hash=createHash('sha256').update(bytes).digest('hex')
    await user()
    await db.query(`SELECT file_private.publish_revision(p_item=>$1,p_chat=>$2,p_device=>$3,p_project=>'root',p_path=>'notes.md',
      p_sha=>$4,p_size=>$5,p_filename=>'notes.md',p_type=>'text/markdown',p_read_only=>false,p_root=>$6)`,[item,group,device,hash,bytes.length,root])
    const {key}=await upload(owner,hash,bytes.length,{text,content_type:'text/markdown'})
    const first=await settle(key)
    expect(first).toMatchObject({status:'stored',item_id:item})
    await service()
    expect((await db.query('SELECT kind,inline_text,blob_id,host_device_id,content_type,size_bytes FROM chat.workspace_items WHERE id=$1',[item])).rows[0])
      .toEqual({kind:'document',inline_text:text,blob_id:null,host_device_id:null,content_type:'text/markdown',size_bytes:String(bytes.length)})
    // The reader waiting on it is answered with the same content it asked for: the document's text is those bytes.
    expect(await resolve()).toMatchObject({status:'ready',live_document:true,sha256:hash,size_bytes:bytes.length})
    expect(await settle(key)).toEqual(first)
  })
  it('answers a retry with the file as it is, and changes nothing',async()=>{
    await publish()
    const {key}=await upload()
    const first=await settle(key),settled=await row()
    expect(await settle(key)).toEqual(first)
    expect(await row()).toEqual(settled)
  })
  it('refuses bytes that are not the ones the device published',async()=>{
    await publish()
    const {key}=await upload(owner,other)
    expect((await fails(SETTLE,[item,key])).hint).toBe('file_transfer_upload_mismatch')
    const {key:short}=await upload(owner,sha,122)
    await user()
    expect((await fails(SETTLE,[item,short])).hint).toBe('file_transfer_upload_mismatch')
    expect(await row()).toMatchObject({blob_id:null,sha256:sha,host_device_id:device,host_root:root})
  })
  it('refuses anyone but the account of the device that keeps the file',async()=>{
    await publish()
    const {key}=await upload(member)
    await user(member)
    expect((await fails(SETTLE,[item,key])).hint).toBe('file_transfer_denied')
    // Nor can the holder settle someone else's upload.
    await user()
    expect((await fails(SETTLE,[item,key])).hint).toBe('file_transfer_denied')
    expect(await row()).toMatchObject({blob_id:null,host_device_id:device})
  })
})

describe('replacing a kept file makes it a stored file, nothing of where its device kept it left',()=>{
  // A file published in a project with a known root carries host_root; workspace_items_host_root allows a root only
  // on a file kept on a device. A replacement must clear it with the device, the project and the path.
  const gone={sha256:null,host_device_id:null,host_project_id:null,host_root:null,relative_path:null}
  it('file_replace_as (an upload put over it)',async()=>{
    const before=await publish()
    expect(await row()).toMatchObject({host_device_id:device,host_root:root})
    const {key,blob}=await upload(owner,other)
    await user()
    await db.query('SELECT * FROM chat.file_replace_as(p_staging_key=>$1,p_item_id=>$2,p_as_user_id=>$3,p_expected_updated_at=>$4)',
      [key,item,owner,before.updated_at])
    expect(await row()).toMatchObject({blob_id:blob,...gone})
    expect(await resolve()).toMatchObject({status:'ready',source:'managed-object'})
  })
  // Before 20261219180000 a send of it compared the upload's blob with the kept file's NULL one, and skipped the write.
  it('attachment_commit with p_item_id (new content sent as a message)',async()=>{
    const before=await publish()
    const {key,blob}=await upload(owner,other)
    await user()
    await db.query(`SELECT * FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,
      p_file_name=>'x',p_to_user_ids=>'{}',p_item_id=>$5,p_expected_updated_at=>$6)`,[key,randomUUID(),group,owner,item,before.updated_at])
    expect(await row()).toMatchObject({blob_id:blob,...gone})
    expect(await resolve()).toMatchObject({status:'ready',source:'managed-object'})
  })
})

// A file is typed where it is written and answered as itself. A released client or an App publishes a
// kept file generic; the bytes its holder uploads are registered with no type, and the same bytes under another name
// share one blob. Neither may leave a file whose name says video read as a generic file, and no file's type may come
// from another file's name.
describe('a file is answered with its own type',()=>{
  async function publishNamed(name:string,declared:string,id=item) {
    await user()
    return (await db.query(`SELECT file_private.publish_revision(p_item=>$1,p_chat=>$2,p_device=>$3,p_project=>'root',p_path=>$4,
      p_sha=>$5,p_size=>123,p_filename=>$6,p_type=>$7,p_read_only=>false,p_root=>$8) AS r`,[id,group,device,'data/'+name,sha,name,declared,root])).rows[0].r
  }
  async function types(id=item) {
    await service()
    return (await db.query(`SELECT w.content_type AS item,b.content_type AS blob FROM chat.workspace_items w
      LEFT JOIN chat.file_blobs b ON b.id=w.blob_id WHERE w.id=$1`,[id])).rows[0]
  }
  /** An upload of these bytes registered as `declared`: generic as a holder registers it, or as an earlier name did. */
  async function uploadAs(declared:string,hash=sha) {
    await user()
    const permit=(await db.query('SELECT chat.file_managed_upload_as($1,$2,$3,$4) AS r',[randomUUID(),group,owner,123])).rows[0].r
    await service()
    await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5)',[owner,permit.staging_key,hash,123,declared])
    await db.query('SELECT chat.file_managed_upload_registered($1,$2)',[permit.staging_key,owner])
    return permit.staging_key as string
  }
  async function download(id=item) {
    await user(member)
    return (await db.query('SELECT chat.file_transfer_download_as($1,$2,$3) AS r',[{item_id:id},member,randomUUID()])).rows[0].r
  }
  it('a kept file published generic takes the type of its name; an unknown suffix stays generic',async()=>{
    const cases:[string,string,string][]=[['clip.MP4','application/octet-stream','video/mp4'],['clip.mp4','','video/mp4'],
      ['data.bin','application/octet-stream','application/octet-stream'],
      // A declared specific type is the file's own: the name does not override it.
      ['clip.mp4','video/quicktime','video/quicktime']]
    for(const [name,declared,typed] of cases) {
      const id=randomUUID()
      await publishNamed(name,declared,id)
      expect(await types(id),name+' '+declared).toMatchObject({item:typed})
      expect(await resolve(member,{item_id:id}),name+' '+declared).toMatchObject({content_type:typed})
    }
  })
  it('a video a holder uploads generic is answered as a video, resolved and signed; its blob is left as registered',async()=>{
    await publishNamed('clip.mp4','application/octet-stream')
    await settle(await uploadAs('application/octet-stream'))
    expect(await types()).toEqual({item:'video/mp4',blob:'application/octet-stream'})
    expect(await resolve()).toMatchObject({status:'ready',item_id:item,content_type:'video/mp4'})
    expect(await download()).toMatchObject({status:'ready',content_type:'video/mp4'})
  })
  it('the same bytes under two names: each file is answered with its own type, whichever came first',async()=>{
    // Dot 6328843307: `earlier.txt` published generic first, then `clip.MP4` declared video/mp4, one blob.
    const earlier=randomUUID(),clip=randomUUID()
    await publishNamed('earlier.txt','application/octet-stream',earlier)
    await settle(await uploadAs('text/plain'),owner,earlier)
    await publishNamed('clip.MP4','video/mp4',clip)
    await settle(await uploadAs('application/octet-stream'),owner,clip)
    expect((await types(earlier)).blob).toBe('text/plain')
    expect((await types(clip)).blob).toBe('text/plain')
    expect(await resolve(member,{item_id:clip})).toMatchObject({status:'ready',content_type:'video/mp4'})
    expect(await download(clip)).toMatchObject({status:'ready',content_type:'video/mp4'})
    expect(await resolve(member,{item_id:earlier})).toMatchObject({status:'ready',content_type:'text/plain'})
  })
  it('a file shared or forwarded into another room is the file it was made from, not its blob\'s other name',async()=>{
    // Dot 6330262096: `clip.MP4` (video) shares its blob with `earlier.txt` (text/plain); shared into a second room, then
    // forwarded into a third, each new file must still be a video, in its row and in every read of it.
    const earlier=randomUUID(),clip=randomUUID(),second=randomUUID(),third=randomUUID()
    await publishNamed('earlier.txt','application/octet-stream',earlier)
    await settle(await uploadAs('text/plain'),owner,earlier)
    await publishNamed('clip.MP4','video/mp4',clip)
    await settle(await uploadAs('application/octet-stream'),owner,clip)
    await service()
    for(const room of [second,third]) {
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','elsewhere',$2)",[room,owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",[room,owner,member])
    }
    await user()
    const shared=(await db.query('SELECT * FROM chat.attachment_share($1,$2,$3,$4)',[clip,randomUUID(),second,owner])).rows[0]
    const forwarded=(await db.query('SELECT * FROM chat.attachment_forward($1,$2,$3,$4)',[shared.id,randomUUID(),third,owner])).rows[0]
    for(const message of [shared,forwarded]) {
      expect(message.file_item_id).not.toBe(clip)
      expect((await types(message.file_item_id)).item).toBe('video/mp4')
      expect(await resolve(member,{item_id:message.file_item_id})).toMatchObject({status:'ready',content_type:'video/mp4'})
      expect(await resolve(member,{message_id:message.id})).toMatchObject({status:'ready',content_type:'video/mp4'})
      expect(await download(message.file_item_id)).toMatchObject({status:'ready',content_type:'video/mp4'})
    }
    // The file the bytes were first named for is still itself.
    expect(await resolve(member,{item_id:earlier})).toMatchObject({status:'ready',content_type:'text/plain'})
  })
  describe('a file made from an upload is typed by that upload, not by the first upload of the same bytes',()=>{
    // A real-client cold open (12-14): `earlier.txt`, then `clip.MP4` with the same bytes, each sent from an upload
    // (attachment_commit). The second send made its item and its answer text/plain from the shared blob. Dot 6335193291:
    // which upload came first says nothing about whether this one's type is right.
    async function send(key:string,name:string) {
      await user()
      return (await db.query('SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5)',[key,randomUUID(),group,owner,name])).rows[0]
    }
    const sentType=async(key:string,name:string)=>(await types((await send(key,name)).file_item_id)).item
    it('sent: its own declared type, over the blob an earlier name made; the envelope keeps the blob\'s type',async()=>{
      const earlier=await send(await uploadAs('text/plain'),'earlier.txt')
      const clip=await send(await uploadAs('video/mp4'),'clip.MP4')
      expect(await types(clip.file_item_id)).toEqual({item:'video/mp4',blob:'text/plain'})
      expect(await resolve(member,{item_id:clip.file_item_id})).toMatchObject({status:'ready',content_type:'video/mp4'})
      expect(await resolve(member,{message_id:clip.id})).toMatchObject({status:'ready',content_type:'video/mp4'})
      expect(await download(clip.file_item_id)).toMatchObject({status:'ready',content_type:'video/mp4'})
      // The envelope is the blob's, so a send retried across this release writes the same text.
      expect(clip.content).toContain('clip.MP4 (text/plain)')
      expect((await types(earlier.file_item_id)).item).toBe('text/plain')
    })
    it('the same bytes sent twice under a specific declared type keep it both times, whatever the name says',async()=>{
      for(const [name,declared,hash] of [['recording.ts','video/mp2t','e1'.repeat(32)],['note.txt','application/pdf','e2'.repeat(32)],
        ['voice.webm','audio/webm','e3'.repeat(32)],['map.geojson','application/geo+json','e4'.repeat(32)]] as const) {
        expect(await sentType(await uploadAs(declared,hash),name),name+' first').toBe(declared)
        expect(await sentType(await uploadAs(declared,hash),name),name+' again').toBe(declared)
      }
    })
    it('a generic declaration takes what the name says; a name that says nothing, or an image, leaves the blob\'s type',async()=>{
      await send(await uploadAs('text/plain'),'earlier.txt')
      expect(await sentType(await uploadAs('application/octet-stream'),'clip.mp4')).toBe('video/mp4')
      for(const name of ['notes','picture.png']) expect(await sentType(await uploadAs('application/octet-stream'),name),name).toBe('text/plain')
    })
    it('a direct upload of bytes already stored keeps the type it declared',async()=>{
      await send(await uploadAs('text/plain'),'earlier.txt')
      await user()
      const permit=(await db.query('SELECT chat.file_managed_upload_direct_as($1,$2,$3,$4,$5,$6) AS r',[randomUUID(),group,owner,123,'video/mp4',sha])).rows[0].r
      expect(permit.status).toBe('stored')
      expect(await sentType(permit.staging_key,'clip.MP4')).toBe('video/mp4')
    })
    it('declared again before it is sent: the same type stays, and a generic one never replaces a specific one',async()=>{
      // Dot 6335853971: a stored `.ts` recorded video/mp2t, declared again generic before its commit, became text/typescript.
      await send(await uploadAs('text/plain'),'earlier.txt')
      for(const [again,typed] of [['video/mp2t','video/mp2t'],['application/octet-stream','video/mp2t'],['','video/mp2t']] as const) {
        await user()
        const permit=(await db.query('SELECT chat.file_managed_upload_direct_as($1,$2,$3,$4,$5,$6) AS r',[randomUUID(),group,owner,123,'video/mp2t',sha])).rows[0].r
        await db.query('SELECT chat.attachment_declare($1,$2,$3,$4)',[permit.staging_key,sha,123,again])
        expect(await sentType(permit.staging_key,'recording.ts'),again||'empty').toBe(typed)
      }
    })
    it('an upload received before this release has no type of its own and answers the blob\'s, as before',async()=>{
      await send(await uploadAs('text/plain'),'earlier.txt')
      const key=await uploadAs('video/mp4')
      await service()
      await db.query('UPDATE chat.file_blob_uploads SET content_type=NULL WHERE staging_key=$1',[key])
      expect(await sentType(key,'clip.MP4')).toBe('text/plain')
    })
    it('put into a folder, or put over a folder file: typed by its own upload too',async()=>{
      await send(await uploadAs('text/plain'),'earlier.txt')
      await user()
      const placed=(await db.query('SELECT * FROM chat.file_place_as($1,$2,$3,$4)',[await uploadAs('video/mp4'),group,owner,'clip.MP4'])).rows[0]
      expect(await types(placed.id)).toEqual({item:'video/mp4',blob:'text/plain'})
      const target=await send(await uploadAs('application/pdf',other),'report.pdf')
      await service()
      const before=(await db.query('SELECT updated_at::text AS updated_at FROM chat.workspace_items WHERE id=$1',[target.file_item_id])).rows[0].updated_at
      const key=await uploadAs('application/pdf')
      await user()
      await db.query('SELECT * FROM chat.file_replace_as(p_staging_key=>$1,p_item_id=>$2,p_as_user_id=>$3,p_expected_updated_at=>$4)',
        [key,target.file_item_id,owner,before])
      expect(await types(target.file_item_id)).toEqual({item:'application/pdf',blob:'text/plain'})
    })
  })
  it('a name never gives an image type: generic bytes named .png are answered generic',async()=>{
    await publishNamed('photo.png','application/octet-stream')
    await settle(await uploadAs('application/octet-stream'))
    expect(await types()).toEqual({item:'image/png',blob:'application/octet-stream'})
    expect(await resolve()).toMatchObject({status:'ready',content_type:'application/octet-stream'})
  })
  it('an image blob (its type sniffed from the bytes) is answered as itself, whatever its item says',async()=>{
    await publishNamed('photo.mp4','video/mp4')
    await settle(await uploadAs('image/png'))
    expect(await resolve()).toMatchObject({status:'ready',content_type:'image/png'})
  })
})
