import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

// A project chat has no host: a file's content is kept by the device that sent it, any member's device may send its next
// content (which that device then keeps), and a reader is told which device keeps it and whether it is online.
const url=process.env.GUGU_INTEGRATION_DATABASE_URL??''
let db:pg.Client, owner:string, member:string, group:string, bound:string, unbound:string, theirs:string, item:string
const sha='ab'.repeat(32), next='cd'.repeat(32), type='application/octet-stream'
const PUBLISH='SELECT chat.file_device_publish(p_item=>$1,p_chat=>$2,p_device=>$3,p_path=>$4,p_sha=>$5,p_size=>$6,p_filename=>$7,p_type=>$8,p_expected=>$9,p_project=>$10,p_expected_at=>$11) AS r'
async function user(id:string) {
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
async function publish(as:string,device:string,project:string,{id=item,hash=sha,expected=null as number|null,at=null as string|null,path='data/file.bin'}={}) {
  await user(as)
  return (await db.query(PUBLISH,[id,group,device,path,hash,123,'file.bin',type,expected,project,at])).rows[0].r
}
async function resolve(ref:unknown,as:string) {
  await user(as)
  return (await db.query('SELECT chat.file_resolve_as($1,$2) AS r',[ref,as])).rows[0].r
}
beforeAll(async()=>{
  if(!['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw Error('Peer file contracts require an isolated loopback database')
  db=new pg.Client({connectionString:url});await db.connect()
})
afterAll(async()=>{await db?.end()})
beforeEach(async()=>{
  await db.query('BEGIN')
  ;[owner,member,group,bound,unbound,theirs,item]=Array.from({length:7},randomUUID)
  for(const id of [owner,member]) await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`,[id,id+'@project-peers.invalid'])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','project peers',$2)",[group,owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",[group,owner,member])
  // The owner's two machines, one with a folder mounted on the chat and one without; the member's machine has none.
  // Where a device keeps a file is its own word (the project it names); the mount is not asked.
  for(const [id,account,label] of [[bound,owner,'Studio Mac'],[unbound,owner,'Laptop'],[theirs,member,'Linux 1']]) await db.query(
    `INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,$3,'fixture','linux')`,[id,account,label])
  await db.query(`INSERT INTO identity.group_mounts(device_id,user_id,chat_id,path) VALUES($1,$2,$3,'/private/root')`,[bound,owner,group])
})
afterEach(async()=>{await db.query('ROLLBACK')})

describe('project chat files kept by the device that sent them',()=>{
  it('keeps each sent file on its sender\'s own device, under the project it names or its device store',async()=>{
    await publish(owner,bound,'root')
    const other=randomUUID()
    await publish(owner,unbound,'device-store',{id:other,path:other+'/notes.md'})
    expect(await resolve({item_id:item},member)).toMatchObject({status:'ready',source:'local',host_device_id:bound,host_project_id:'root',
      host_account_id:owner,host_label:'Studio Mac',host_online:true})
    expect(await resolve({item_id:other},member)).toMatchObject({status:'ready',host_device_id:unbound,host_project_id:'device-store',host_label:'Laptop'})
    // Only the caller's own device; it names the project it keeps the file under, mounted on this chat or not.
    for(const [as,device] of [[member,bound],[owner,theirs]]) {
      await user(as)
      expect((await fails(PUBLISH,[randomUUID(),group,device,'x.bin',sha,1,'x.bin',type,null,'root',null])).hint).toBe('file_transfer_denied')
    }
    const elsewhere=randomUUID()
    await publish(owner,unbound,'elsewhere',{id:elsewhere,path:'x.bin'})
    expect(await resolve({item_id:elsewhere},member)).toMatchObject({status:'ready',host_device_id:unbound,host_project_id:'elsewhere'})
  })
  it('lets any member\'s device write the file\'s next content, which that device then keeps; the content it had is not kept',async()=>{
    const first=await publish(owner,bound,'root')
    const second=await publish(member,theirs,'device-store',{hash:next,at:first.updated_at,path:item+'/file.bin'})
    expect(second).toMatchObject({version:1,sha256:next})
    expect(second.updated_at).not.toBe(first.updated_at)
    expect(await resolve({item_id:item},owner)).toMatchObject({version:1,current_version:1,sha256:next,host_device_id:theirs,host_account_id:member,host_label:'Linux 1'})
    // A reference naming a version (clients released before one file = one object) reads the file as it is now.
    expect(await resolve({item_id:item,version:1},owner)).toMatchObject({sha256:next,host_device_id:theirs})
    // The stamp is the only order: a writer that read the file before the member's write conflicts.
    await user(owner)
    expect((await fails(PUBLISH,[item,group,bound,'data/file.bin','ef'.repeat(32),123,'file.bin',type,null,'root',first.updated_at])).hint).toBe('workspace_version_conflict')
    expect(await publish(owner,bound,'root',{hash:'ef'.repeat(32),at:second.updated_at})).toMatchObject({version:1,sha256:'ef'.repeat(32)})
    expect(await resolve({item_id:item},member)).toMatchObject({sha256:'ef'.repeat(32),host_device_id:bound})
  })
  it('tells a reader on another account which device keeps a file and that it is offline',async()=>{
    await publish(owner,bound,'root')
    await service();await db.query("UPDATE identity.gugu_devices SET status='offline' WHERE device_id=$1",[bound])
    expect(await resolve({item_id:item},member)).toMatchObject({status:'ready',host_device_id:bound,host_label:'Studio Mac',host_online:false})
    // A removed device takes what it keeps with it.
    await service();await db.query('DELETE FROM identity.gugu_devices WHERE device_id=$1',[bound])
    expect(await resolve({item_id:item},member)).toEqual({status:'gone',availability:'unavailable',expired_at:null})
  })
  it('refuses a publication that names no project: the device says where it keeps the file',async()=>{
    await user(owner)
    for(const project of [null,'']) {
      expect((await fails(PUBLISH,[randomUUID(),group,bound,'x.bin',sha,1,'x.bin',type,null,project,null])).hint).toBe('file_transfer_invalid')
    }
  })
})
