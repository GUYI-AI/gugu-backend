import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, expect, it } from 'vitest'

// Actual libwebp-encoded synthetic two-color frames. The 128x64 full uses ALPH+VP8 then
// opaque VP8, the fixed 96x96 thumbnail uses transparent and opaque VP8L. No customer media.
const full = ['QUxQSAoAAAABB1CyiAhERP8DVlA4IEgAAACwBACdASqAAEAAPpVKok0lpCMiIQgAsBKJaQB2AAAS8bzW19OnTp06dOnTp0cAAP7sl4//ra9t4ZQf//EOdDnQ5kkAAAAAAAA=', 'VlA4IEYAAACwBACdASqAAEAAPpVKok0lpCMiIQgAsBKJaQB2AAARaiVea2vp06dOnTp06b4AAP7sJl/+IXextv//gN18Wy+AAAAAAAAA']
const thumb = ['VlA4TBcAAAAvX8AXEAdQy+qXrGRhABLC//1SRP9TPwA=', 'VlA4TBcAAAAvX8AXAAdQwWYUpf9hABLC//1SRP9TPwA=']
const le = (n:number, bytes:number) => { const b=Buffer.alloc(bytes); b.writeUIntLE(n,0,bytes); return b }
const chunk = (tag:string, bytes:Buffer) => Buffer.concat([Buffer.from(tag), le(bytes.length,4), bytes, Buffer.alloc(bytes.length%2)])
function animation(tiny:boolean, times=[100,150], alpha=true) {
  const w=tiny?96:128, h=tiny?96:64, frames=tiny?thumb:full
  const canvas=Buffer.concat([Buffer.from([alpha?18:2,0,0,0]),le(w-1,3),le(h-1,3)])
  const body=Buffer.concat([Buffer.from('WEBP'),chunk('VP8X',canvas),chunk('ANIM',Buffer.alloc(6)),...times.map((ms,i)=>
    chunk('ANMF',Buffer.concat([Buffer.alloc(6),le(w-1,3),le(h-1,3),le(ms,3),Buffer.from([2]),Buffer.from(frames[alpha?i%2:1]!,'base64')])))])
  return Buffer.concat([Buffer.from('RIFF'),le(body.length,4),body])
}
function item(f=animation(false), t=animation(true)) {
  return {id:randomUUID(),name:'Fixture sticker',tags:[],picture_type:'image/webp',picture_b64:f.toString('base64'),
    thumbnail_type:'image/webp',thumbnail_b64:t.toString('base64')}
}

const url=process.env.GUGU_INTEGRATION_SUPABASE_URL??'', anon=process.env.VITE_SUPABASE_ANON_KEY??''
const opts={auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}}
const identities:string[]=[], tokens:string[]=[]
let admin:ReturnType<typeof createClient>
async function request(token:string, name:string, args:Record<string,unknown>) {
  return fetch(url+'/rest/v1/rpc/'+name,{method:'POST',headers:{apikey:anon,authorization:'Bearer '+token,
    'content-profile':'identity','content-type':'application/json'},body:JSON.stringify(args)})
}
async function rpc(token:string,name:string,args:Record<string,unknown>) {
  const r=await request(token,name,args); expect(r.status).toBe(200); return r.json()
}
beforeAll(async()=>{
  const api=new URL(url), db=new URL(process.env.GUGU_INTEGRATION_DATABASE_URL??'')
  if(api.hostname!=='127.0.0.1'||db.hostname!=='127.0.0.1'||Number(db.port)!==Number(api.port)+1) throw Error('Disposable loopback fixture only')
  admin=createClient(url,process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY??'',opts)
  for(let i=0;i<2;i++){
    const email=randomUUID()+'@example.invalid',password=randomUUID()+randomUUID()
    const u=await admin.auth.admin.createUser({email,password,email_confirm:true})
    if(u.error||!u.data.user) throw Error('Failed to create synthetic principal')
    identities.push(u.data.user.id)
    const signed=await createClient(url,anon,opts).auth.signInWithPassword({email,password})
    if(signed.error||!signed.data.session) throw Error('Failed to sign in synthetic principal')
    tokens.push(signed.data.session.access_token)
  }
})
afterAll(async()=>{
  for(const id of identities)expect((await admin.auth.admin.deleteUser(id)).error).toBeNull()
  tokens.length=0
})
it('stores only the checked pair, pages thumbnails, reads full media only for its owner',async()=>{
  const entry=item()
  expect(await rpc(tokens[0]!,'import_my_sticker_batch',{p_items:[entry]})).toMatchObject([{id:entry.id,status:'imported'}])
  const page=await rpc(tokens[0]!,'list_my_sticker_page',{})
  expect(page.items[0]).toMatchObject({id:entry.id,thumbnail_type:'image/webp',thumbnail_b64:entry.thumbnail_b64})
  expect(page.items[0]).not.toHaveProperty('picture_b64')
  expect(await rpc(tokens[0]!,'read_my_sticker',{p_id:entry.id})).toMatchObject({picture_b64:entry.picture_b64,picture_type:'image/webp'})
  expect((await rpc(tokens[1]!,'list_my_sticker_page',{})).items).toEqual([])
  expect(await rpc(tokens[1]!,'read_my_sticker',{p_id:entry.id})).toBeNull()
  const anonymous=await request(anon,'import_my_sticker_batch',{p_items:[entry]})
  expect(anonymous.ok).toBe(false);await anonymous.body?.cancel()
})
it('accepts static PNG and WebP thumbnails without dropping the original animation',async()=>{
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=','base64')
  const vp8l=Buffer.from(thumb[1]!,'base64')
  const webp=Buffer.concat([Buffer.from('RIFF'),le(4+vp8l.length,4),Buffer.from('WEBP'),vp8l])
  const entries=[{...item(animation(false,[110,150]),png),thumbnail_type:'image/png'},item(animation(false,[120,150]),webp)]
  expect(await rpc(tokens[0]!,'import_my_sticker_batch',{p_items:entries})).toMatchObject(entries.map(entry=>({id:entry.id,status:'imported'})))
  const page=await rpc(tokens[0]!,'list_my_sticker_page',{})
  for(const entry of entries){
    expect(page.items.find((row:{id:string})=>row.id===entry.id)).toMatchObject({thumbnail_type:entry.thumbnail_type,thumbnail_b64:entry.thumbnail_b64})
    expect(await rpc(tokens[0]!,'read_my_sticker',{p_id:entry.id})).toMatchObject({picture_type:'image/webp',picture_b64:entry.picture_b64})
  }
  const badFull=animation(false,[48,150])
  const invalid=[{...item(badFull,png),thumbnail_type:'image/png'}, {...item(png,animation(true)),picture_type:'image/png'},
    {...item(animation(false,[140,150]),Buffer.from('invalid thumbnail')),thumbnail_type:'image/png'}]
  expect(await rpc(tokens[0]!,'import_my_sticker_batch',{p_items:invalid})).toMatchObject(invalid.map(entry=>({id:entry.id,status:'invalid'})))
})
it('keeps static imports and metadata updates on their existing path',async()=>{
  const tinyPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=','base64')
  // A static WebP image can use VP8L without an extended container header.
  const vp8l=Buffer.from(thumb[1]!,'base64'), still=Buffer.concat([Buffer.from('RIFF'),le(4+vp8l.length,4),Buffer.from('WEBP'),vp8l])
  const staticItem={...item(tinyPng,still),picture_type:'image/png'}
  expect(await rpc(tokens[0]!,'import_my_sticker_batch',{p_items:[staticItem]})).toMatchObject([{status:'imported'}])
  expect(await rpc(tokens[0]!,'update_my_sticker',{p_id:staticItem.id,p_revision:1,p_name:'Static',p_tags:[],p_collection:null,p_favorite:true})).toBe('ok')
  expect((await rpc(tokens[0]!,'list_my_sticker_page',{p_view:'favorite'})).items).toMatchObject([{id:staticItem.id,favorite:true}])
  expect(await rpc(tokens[0]!,'remove_my_sticker',{p_id:staticItem.id,p_revision:2})).toBe('ok')
  expect(await rpc(tokens[0]!,'read_my_sticker',{p_id:staticItem.id})).toBeNull()
})
it('rejects mismatched or unsupported contained frames, bounds, timing and content types atomically',async()=>{
  const parts:ReturnType<typeof item>[]=[]
  const wrongSize=animation(true); wrongSize[24]=90
  const extra=Buffer.concat([animation(false),Buffer.from('x')])
  const wrongDimensions=animation(false);wrongDimensions[58]=99
  const flag=animation(false);flag[20]|=32
  const cropped=animation(false);cropped[52]=2
  parts.push(item(animation(false,[110,150]),animation(true,[111,150])),item(animation(false,[110,150]),wrongSize),
    item(extra),item(wrongDimensions),item(flag),item(cropped),item(animation(false,[48,150])),
    item(animation(false,[1050,1000])),item(animation(false,[100])),item(animation(false,Array(21).fill(50))),
    {...item(),picture_type:'image/png'},item(animation(false,[150,150]),Buffer.alloc(12289)),
    item(animation(true,[160,160]),animation(false,[160,160])))
  for(let i=0;i<parts.length;i+=6){
    const result=await rpc(tokens[1]!,'import_my_sticker_batch',{p_items:parts.slice(i,i+6)})
    expect(result.map((r:{status:string})=>r.status)).toEqual(parts.slice(i,i+6).map(()=>'invalid'))
  }
  expect((await rpc(tokens[1]!,'sticker_library_overview',{})).count).toBe(0)
})
it('retains the 240-item cap and 24 MiB quota through the authenticated import path',async()=>{
  for(let i=0;i<240;i+=6){
    const items=Array.from({length:6},(_,j)=>{const times=[70+i+j,130];return item(animation(false,times,false),animation(true,times,false))})
    const results=await rpc(tokens[1]!,'import_my_sticker_batch',{p_items:items})
    expect(results.map((r:{status:string})=>r.status)).toEqual(items.map(()=>'imported'))
  }
  expect(await rpc(tokens[1]!,'sticker_library_overview',{})).toMatchObject({count:240,max_count:240,max_bytes:25165824})
  expect(await rpc(tokens[1]!,'import_my_sticker_batch',{p_items:[item()]})).toMatchObject([{status:'full'}])
},30_000)
