import { storageUnavailable, type AttachmentsDeps, type FileReadDeps, type Rpc, call, objectStorage, Refusal, SESSION_ATTACHMENTS_RETIRED } from './attachments-core.ts'
import { type AttachmentObjectStorage, ObjectStorageError } from './object-storage.ts'
import { logDbCode } from './log-db-code.ts'

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function fileRef(value:unknown):Record<string,unknown> {
  const r=value as Record<string,unknown>
  if (!r||typeof r!=='object'||Array.isArray(r)) throw new Refusal(400,'invalid','A file reference is required')
  if (typeof r.message_id==='string'&&r.message_id&&Object.keys(r).length===1) return r
  if ('attachment_id' in r) throw new Refusal(410,'gone',SESSION_ATTACHMENTS_RETIRED)
  // @@@legacy-shim - a client released before one file = one object (20261203000000) may still name a `version`; a file has
  // only its current content, so the version is checked for shape and dropped. Dropped with the other legacy shims.
  if (typeof r.item_id==='string'&&UUID.test(r.item_id)&&
      (!('version'in r)||typeof r.version==='number'&&Number.isSafeInteger(r.version)&&r.version>0)&&
      Object.keys(r).every(k=>['item_id','version'].includes(k))) return {item_id:r.item_id}
  throw new Refusal(400,'invalid','Expected an item or message reference')
}

/**
 * A message about a text document: the resolver answers it as a live document (it holds no object); its bytes are the
 * document's text as it is now (`currentOf`). Asked only for such a row, so a message about stored bytes costs
 * nothing more.
 */
async function documentOfMessage(deps:FileReadDeps,user:string,ref:Record<string,unknown>,actor:string,download:Download,row:Record<string,unknown>):
  Promise<Record<string,unknown>|null> {
  if (!('message_id'in ref)||row.live_document!==true||typeof row.item_id!=='string') return null
  const read=await currentOf(deps,user,{item_id:row.item_id},actor,download)
  return read&&'answer'in read?{...read.answer,message_id:ref.message_id}:null
}

/** A download asks for the bytes too (`requestId`: the caller's request); a resolve only for what the file is. */
type Download={requestId:string}|null

/**
 * @@@current - A reference to an item names its content as it is now. Its answer carries `updated_at`, the stamp a writer
 * names when it puts a changed copy back. A text document's content is its live text: the file service
 * stores pending edits and answers the text with its stamp, and nothing is written; without a document service
 * (no `collab_files`) the folder row's text and stamp. Any other file's content is the object
 * the resolver names. Null: a reference the resolver answers alone, or an item this reader cannot see (the resolver says
 * so in its own words).
 *
 * A text document is answered one way for every reader, the way the resolver answers it (`file_resolve_as`):
 * `managed-object` with `live_document: true`, which a client that knows live documents reads as one and a released
 * client reads as an object (no client says which it is). A download adds the text inline, which the first
 * reads, and @@@legacy-shim a signed link to the same text, which the second fetches (`legacy-document-lease.ts`).
 */
async function currentOf(deps:FileReadDeps,user:string,ref:Record<string,unknown>,actor:string,download:Download):
  Promise<{answer:Record<string,unknown>}|{updatedAt?:string}|null> {
  if (!('item_id'in ref)) return null
  const [entry]=await call(deps.userRpc,'workspace_get_as',{p_item_id:ref.item_id,p_as_user_id:actor})
    .catch(error=>{ if (error instanceof Refusal&&[400,403,404].includes(error.status)) return []; throw error }) as
    {id:string;kind:string;chat_id:string;filename:string;content_type:string|null;updated_at:string;inline_text:string|null}[]
  if (!entry) return null
  if (entry.kind!=='document') return {updatedAt:entry.updated_at}
  // Without a document service nobody edits it live: the row is all of it.
  if (!deps.documentNow&&entry.inline_text===null) throw new Error(`document ${entry.id} has no stored text`)
  const now=deps.documentNow?await deps.documentNow(entry.id,actor===user?null:actor):{text:entry.inline_text!,updatedAt:entry.updated_at}
  const bytes=new TextEncoder().encode(now.text)
  const sha256=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('')
  const answer={status:'ready',source:'managed-object',live_document:true,version:1,current_version:1,item_id:entry.id,chat_id:entry.chat_id,
    file_name:entry.filename,content_type:entry.content_type||'text/plain',size_bytes:bytes.byteLength,sha256,updated_at:now.updatedAt}
  if (!download) return {answer}
  if (!deps.legacyDocumentLink) throw new Refusal(503,'not_configured','Reading a text document requires its link signer')
  const link=await deps.legacyDocumentLink(entry.id,sha256)
  return {answer:{...answer,source:'live-document',text:now.text,url:link.url,expires_at:link.expiresAt,download_id:download.requestId,origin_available:false}}
}

export async function handleFileResolve(deps:FileReadDeps,user:string,body:Record<string,unknown>) {
  const refs='refs'in body?body.refs:[body.ref]
  if (!Array.isArray(refs)||refs.length<1||refs.length>200||'refs'in body&&'ref'in body) throw new Refusal(400,'invalid','Expected 1 to 200 file references')
  const exact=refs.map(fileRef),actor=typeof body.as==='string'?body.as:user
  const rows=await Promise.all(exact.map(async ref=>{
    const now=await currentOf(deps,user,ref,actor,null)
    if (now&&'answer'in now) return now.answer
    const row=await call(deps.userRpc,'file_resolve_as',{p_ref:ref,p_as:actor}) as Record<string,unknown>
    const document=await documentOfMessage(deps,user,ref,actor,null,row)
    if (document) return document
    return now?.updatedAt?{...row,updated_at:now.updatedAt}:row
  })) as Record<string,unknown>[]
  // @@@echo-sent-ref - each row names the reference exactly as the caller sent it: a released client matches rows to its
  // requests by that key, and its keys carry the `version` fileRef drops (a mismatch fails every file in the batch).
  return 'refs'in body?{files:rows.map((row,i)=>({...row,ref:refs[i]}))}:rows[0]
}

export async function handleFileDownload(deps:FileReadDeps,user:string,body:Record<string,unknown>) {
  if (body.save!==undefined&&typeof body.save!=='boolean') throw new Refusal(400,'invalid','save must be a boolean')
  const answer=await fileDownload(deps,user,body)
  // `save`: the person is keeping the file, not looking at it. A preview and an agent's download (`as`) are not that.
  if (body.save===true&&body.preview!==true&&(body.as===undefined||body.as===user)&&(answer as {status?:unknown}).status==='ready') {
    // The link is ready: a record that fails or hangs costs at most this wait and never the download. supabase-js
    // answers an aborted call with an `error`, it does not throw.
    const {error}=await deps.serviceRpc('file_saved',{p_user_id:user,p_ref:fileRef(body.ref)},AbortSignal.timeout(800))
    if (error) console.warn(JSON.stringify({fn:'attachments',stage:'file_saved_failed',...logDbCode(error)}))
  }
  return answer
}

async function fileDownload(deps:FileReadDeps,user:string,body:Record<string,unknown>) {
  if (typeof body.request_id!=='string'||!UUID.test(body.request_id)) throw new Refusal(400,'invalid','request_id must be a uuid')
  if (body.origin!==undefined&&typeof body.origin!=='boolean') throw new Refusal(400,'invalid','origin must be a boolean')
  // A document's current text comes in the answer itself (at most the 1 MiB of a live text file): no object, no link.
  const now=body.preview===true?null:await currentOf(deps,user,fileRef(body.ref),typeof body.as==='string'?body.as:user,{requestId:body.request_id as string})
  if (now&&'answer'in now) return now.answer
  const stamp=now?.updatedAt?{updated_at:now.updatedAt}:{}
  const read=fileRef(body.ref)
  // `preview`: the small copy its sender uploaded with an image, signed like any managed object.
  const row=await call(deps.userRpc,body.preview===true?'file_preview_download_as':'file_transfer_download_as',{
    p_ref:read,p_as:typeof body.as==='string'?body.as:user,p_id:body.request_id,
  }) as {status:string;bucket_id:string;object_name:string;download_id:string;signed_at:string;expires_at:string;content_type:string;size_bytes:unknown;width?:unknown;height?:unknown;live_document?:boolean;item_id?:string}
  if (row.status!=='ready') {
    const document=body.preview===true?null:await documentOfMessage(deps,user,read,typeof body.as==='string'?body.as:user,{requestId:body.request_id as string},row)
    return document??{...row,...stamp}
  }
  if (body.origin===true&&row.bucket_id!=='oss') throw new Refusal(400,'invalid','Origin downloads require OSS storage')
  const signed=await signTransferDownload(deps.serviceRpc,row,()=>objectStorage(deps),deps.storageSignedUrl,body.origin===true)
  return {...row,...stamp,url:signed.url,expires_at:body.origin===true&&signed.expiresAt?signed.expiresAt:row.expires_at,...(signed.originAvailable?{origin_available:true}:{})}
}

/** A ready row of file_transfer_download_as as a 60-second link: the attachment store signs bucket 'oss', Storage any other.
 * The attachments function's downloads and bot-api's both sign here, under the download rate file_transfer_settings sets. */
export async function signTransferDownload(serviceRpc:Rpc,row:{bucket_id:string;object_name:string;download_id:string;signed_at:string},
  store:()=>AttachmentObjectStorage,storageSignedUrl:AttachmentsDeps['storageSignedUrl'],origin=false):Promise<{url:string;expiresAt?:string;originAvailable?:boolean}> {
  const cfg=await call(serviceRpc,'file_transfer_settings',{}) as Record<string,unknown>
  const traffic=cfg.download_link_bits_per_second===undefined?undefined:Number(cfg.download_link_bits_per_second)
  if (traffic!==undefined&&(!Number.isSafeInteger(traffic)||traffic<819200||traffic>838860800)) throw new Refusal(503,'not_configured','Download rate is not configured')
  try {
    if (row.bucket_id!=='oss') return {url:await storageSignedUrl(row.bucket_id,row.object_name,60,traffic)}
    const signed=await store().sign(row.object_name,new Date(row.signed_at),{
      requestId:row.download_id,expiresSeconds:60,...(traffic===undefined?{}:{trafficBits:traffic}),...(origin?{direct:true}:{}),
    })
    return {url:signed.url,...('expiresAt' in signed?{expiresAt:signed.expiresAt}:{}),...('originAvailable' in signed&&signed.originAvailable?{originAvailable:true}:{})}
  } catch(error) {
    if(error instanceof ObjectStorageError&&error.status===503) throw storageUnavailable(error)
    if(error instanceof ObjectStorageError&&error.status===410) throw new Refusal(410,'expired',error.message)
    throw error
  }
}

/** Only the service-role HTTP route may call this; account/group attribution comes from the reservation. */
export async function handleUsageImport(serviceRpc:Rpc,body:Record<string,unknown>) {
  if (!Array.isArray(body.events)||body.events.length<1||body.events.length>512) throw new Refusal(400,'invalid','Expected 1 to 512 provider events')
  const events=body.events.map(value=>{
    const e=value as Record<string,unknown>
    if (!e||typeof e!=='object'||Object.keys(e).some(k=>!['event_id','download_id','bytes','observed_at','object_name'].includes(k))||
      typeof e.event_id!=='string'||!/^(cdn|oss):[A-Za-z0-9_-]{1,128}$/.test(e.event_id)||
      typeof e.download_id!=='string'||!UUID.test(e.download_id)||typeof e.bytes!=='number'||!Number.isSafeInteger(e.bytes)||e.bytes<0||
      typeof e.observed_at!=='string'||!Number.isFinite(Date.parse(e.observed_at))||
      typeof e.object_name!=='string'||!e.object_name||e.object_name.length>500) {
      throw new Refusal(400,'invalid','Invalid provider event')
    }
    return e
  })
  return await call(serviceRpc,'file_transfer_import',{p_events:events})
}

/**
 * A server holding the service key gets a download link for one stored object, booked to an account: the database books
 * it as that account's own download (chat.file_transfer_download_for: the same quota, reservation and usage import), and
 * it is signed here as every download is (signTransferDownload). Who may read the object is the caller's decision; only
 * the service-role HTTP route calls this.
 */
export async function handleSignFor(deps:AttachmentsDeps,body:unknown) {
  const b=body as Record<string,unknown>
  if (!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['account','bucket_id','object_name','id'].includes(k))||
    typeof b.account!=='string'||!UUID.test(b.account)||
    typeof b.bucket_id!=='string'||!/^[A-Za-z0-9._-]{1,100}$/.test(b.bucket_id)||
    typeof b.object_name!=='string'||!b.object_name||b.object_name.length>1024||
    b.id!==undefined&&(typeof b.id!=='string'||!UUID.test(b.id))) {
    throw new Refusal(400,'invalid','Expected {account, bucket_id, object_name, id?}: an account id, a stored object and an optional request uuid')
  }
  const row=await call(deps.serviceRpc,'file_transfer_download_for',{
    p_account:b.account,p_bucket_id:b.bucket_id,p_object_name:b.object_name,p_id:b.id??crypto.randomUUID(),
  }) as {bucket_id:string;object_name:string;download_id:string;signed_at:string;expires_at:string;size_bytes:number;content_type:string|null}
  const signed=await signTransferDownload(deps.serviceRpc,row,()=>objectStorage(deps),deps.storageSignedUrl)
  return {url:signed.url,expires_at:row.expires_at,download_id:row.download_id,size_bytes:row.size_bytes,...(row.content_type?{content_type:row.content_type}:{})}
}

export async function handleStorageInventory(serviceRpc:Rpc,body:Record<string,unknown>) {
  if (!Array.isArray(body.objects)||body.objects.length<1||body.objects.length>512||body.objects.some(value=>{
    const o=value as Record<string,unknown>
    return !o||typeof o!=='object'||Object.keys(o).some(k=>!['bucket_id','object_name','size_bytes'].includes(k))||
      typeof o.bucket_id!=='string'||!/^[A-Za-z0-9._-]{1,100}$/.test(o.bucket_id)||
      typeof o.object_name!=='string'||!o.object_name||o.object_name.length>1024||
      typeof o.size_bytes!=='number'||!Number.isSafeInteger(o.size_bytes)||o.size_bytes<0
  })) throw new Refusal(400,'invalid','Invalid physical inventory')
  return {objects:await call(serviceRpc,'file_transfer_inventory',{p_objects:body.objects})}
}
