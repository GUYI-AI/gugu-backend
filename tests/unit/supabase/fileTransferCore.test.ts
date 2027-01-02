import { describe,expect,it,vi } from 'vitest'
import type { AttachmentsDeps } from '../../../supabase/functions/_shared/attachments-core'
import { inspectFileStream } from '../../../supabase/functions/_shared/file-inspection'
import { fileRef,handleFileResolve,handleFileDownload } from '../../../supabase/functions/_shared/file-transfer-core'
import { cdnSignedUrl } from '../../../supabase/functions/_shared/oss'

describe('streamed file inspection',()=>{
  it('hashes arbitrarily split bytes and retains only a bounded sniffing prefix',async()=>{
    const bytes=Uint8Array.from({length:2500},(_,i)=>i%251)
    const input=new ReadableStream<Uint8Array>({start(c){
      c.enqueue(bytes.subarray(0,3));c.enqueue(bytes.subarray(3,1100));c.enqueue(bytes.subarray(1100));c.close()
    }})
    const result=await inspectFileStream(input,bytes.length)
    expect(result.sizeBytes).toBe(bytes.length)
    expect(result.bytes).toEqual(bytes.subarray(0,512))
    expect(result.sha256).toBe('a75c5b146f3ad9d2e6e54652e71eb6a1d206ffb1348bed2c2f43b51ddaac0f88')
  })
  it('cancels the source as soon as it exceeds its reservation',async()=>{
    let cancelled=false
    const input=new ReadableStream<Uint8Array>({start(c){c.enqueue(new Uint8Array(11))},cancel(){cancelled=true}})
    await expect(inspectFileStream(input,10)).rejects.toMatchObject({status:413})
    expect(cancelled).toBe(true)
  })
  it('retains a complete text or an over-limit sentinel without changing the full-stream hash',async()=>{
    const text=new TextEncoder().encode('# 正文\n'+ 'abc\n'.repeat(500))
    const stream=()=>new ReadableStream<Uint8Array>({start(c){
      c.enqueue(text.subarray(0,511));c.enqueue(text.subarray(511,514));c.enqueue(text.subarray(514));c.close()
    }})
    const complete=await inspectFileStream(stream(),text.length,text.length+1)
    expect(complete.bytes).toEqual(text)
    const bounded=await inspectFileStream(stream(),text.length,1025)
    expect(bounded.bytes).toEqual(text.subarray(0,1025))
    expect(bounded.sha256).toBe(complete.sha256)
    expect(bounded.sizeBytes).toBe(text.length)
  })
})
describe('a reference to a file names its content as it is now (one file = one object)',()=>{
  const item='22222222-2222-4222-8222-222222222222'
  const entry=(kind:string)=>({id:item,kind,chat_id:'c',filename:'notes.md',content_type:'text/markdown',updated_at:'2026-11-30T14:11:20.503016+00:00'})
  it('a stored file: the resolver\'s answer with the stamp a writer names',async()=>{
    const ready={status:'ready',source:'managed-object',item_id:item,version:1}
    const deps={userRpc:vi.fn<AttachmentsDeps['userRpc']>(async(name)=>name==='workspace_get_as'?{data:[entry('file')],error:null}:{data:ready,error:null})} as unknown as AttachmentsDeps
    expect(await handleFileResolve(deps,'reader',{ref:{item_id:item}})).toEqual({...ready,updated_at:'2026-11-30T14:11:20.503016+00:00'})
  })
  it('a text document: its live text for any reader, one answer both generations read; a version a released client names is dropped',async()=>{
    const calls:string[]=[]
    const documentNow=vi.fn(async()=>({text:'# now',updatedAt:'2026-11-30T14:11:21.000001+00:00'}))
    const legacyDocumentLink=vi.fn(async()=>({url:'https://edge.test/functions/v1/attachments/document-text?t=lease',expiresAt:'2026-11-30T14:12:21.000Z'}))
    const deps={userRpc:async(name:string)=>{calls.push(name);return {data:[entry('document')],error:null}},documentNow,legacyDocumentLink} as unknown as AttachmentsDeps
    // No client says whether it reads live documents, so every reader gets the resolver's shape for one.
    for (const ref of [{item_id:item},{item_id:item,version:2}]) {
      calls.length=0
      const answer=await handleFileResolve(deps,'reader',{ref}) as Record<string,unknown>
      expect(answer).toMatchObject({status:'ready',source:'managed-object',live_document:true,version:1,item_id:item,
        updated_at:'2026-11-30T14:11:21.000001+00:00',size_bytes:5})
      expect(answer).not.toHaveProperty('text'); expect(answer).not.toHaveProperty('url')
      expect(calls).toEqual(['workspace_get_as'])
    }
    expect(legacyDocumentLink).not.toHaveBeenCalled()
    // Read as the agent the caller acts as.
    await handleFileResolve(deps,'reader',{ref:{item_id:item},as:'agent'})
    expect(documentNow).toHaveBeenLastCalledWith(item,'agent')
    // Download: the text inline (a client that knows live documents) and a link to the same bytes (a released client).
    const download=await handleFileDownload(deps,'reader',{ref:{item_id:item,version:7},request_id:'11111111-1111-4111-8111-111111111111'}) as Record<string,unknown>
    expect(download).toMatchObject({status:'ready',source:'live-document',text:'# now',updated_at:'2026-11-30T14:11:21.000001+00:00',size_bytes:5,
      url:'https://edge.test/functions/v1/attachments/document-text?t=lease',expires_at:'2026-11-30T14:12:21.000Z',
      download_id:'11111111-1111-4111-8111-111111111111',origin_available:false})
    expect(legacyDocumentLink).toHaveBeenCalledWith(item,download.sha256)
    expect(download.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
  it('without a document service (no collab_files) a text document is its folder row: text and stamp, as the reader',async()=>{
    const calls:{name:string;args:Record<string,unknown>}[]=[]
    const legacyDocumentLink=vi.fn(async()=>({url:'https://edge.test/functions/v1/attachments/document-text?t=lease',expiresAt:'2026-11-30T14:12:21.000Z'}))
    const deps={userRpc:async(name:string,args:Record<string,unknown>)=>{calls.push({name,args})
      return {data:[{...entry('document'),inline_text:'# stored'}],error:null}},legacyDocumentLink,
      fetch:()=>{throw Error('Unexpected network request')}} as unknown as AttachmentsDeps
    expect(await handleFileResolve(deps,'reader',{ref:{item_id:item},as:'agent'})).toMatchObject({status:'ready',live_document:true,
      item_id:item,size_bytes:8,updated_at:'2026-11-30T14:11:20.503016+00:00'})
    expect(calls).toEqual([{name:'workspace_get_as',args:{p_item_id:item,p_as_user_id:'agent'}}])
    expect(await handleFileDownload(deps,'reader',{ref:{item_id:item},request_id:'11111111-1111-4111-8111-111111111111'}))
      .toMatchObject({source:'live-document',text:'# stored',updated_at:'2026-11-30T14:11:20.503016+00:00'})
  })
  it('a message about a text document: the resolver answers a live document, so the message\'s file is read as it is now',async()=>{
    const message='33333333-3333-4333-8333-333333333333'
    const live={status:'ready',source:'managed-object',live_document:true,item_id:item,message_id:message}
    const fixture=(resolved:Record<string,unknown>)=>{
      const calls:{name:string;args:Record<string,unknown>}[]=[]
      const deps={userRpc:async(name:string,args:Record<string,unknown>)=>{calls.push({name,args})
        if (name==='workspace_get_as') return {data:[entry('document')],error:null}
        if (name==='file_transfer_download_as') return {data:{...resolved,status:resolved.live_document?'live-document':resolved.status},error:null}
        return {data:resolved,error:null}},
        documentNow:vi.fn(async()=>({text:'# live',updatedAt:'2026-12-01T00:00:00.000001+00:00'})),
        legacyDocumentLink:vi.fn(async()=>({url:'https://edge.test/t',expiresAt:'2026-12-01T00:01:00.000Z'}))} as unknown as AttachmentsDeps
      return {deps,calls,names:()=>calls.map(c=>c.name)}
    }
    const doc=fixture(live)
    const answer=await handleFileResolve(doc.deps,'reader',{ref:{message_id:message},as:'agent'}) as Record<string,unknown>
    expect(answer).toMatchObject({status:'ready',source:'managed-object',live_document:true,item_id:item,message_id:message,updated_at:'2026-12-01T00:00:00.000001+00:00'})
    expect(answer).not.toHaveProperty('text')
    expect(doc.names()).toEqual(['file_resolve_as','workspace_get_as'])
    expect(doc.calls[1]!.args).toEqual({p_item_id:item,p_as_user_id:'agent'})
    // Download: the text inline, as for the item itself.
    const download=fixture(live)
    expect(await handleFileDownload(download.deps,'reader',{ref:{message_id:message},request_id:'11111111-1111-4111-8111-111111111111'}))
      .toMatchObject({source:'live-document',message_id:message,text:'# live',url:'https://edge.test/t'})
    expect(download.names()).toEqual(['file_transfer_download_as','workspace_get_as'])
    // Gone (retracted, unreadable, no file): the resolver's answer stands, nothing more is asked.
    const gone=fixture({status:'gone'})
    expect(await handleFileResolve(gone.deps,'reader',{ref:{message_id:message}})).toEqual({status:'gone'})
    expect(gone.names()).toEqual(['file_resolve_as'])
    // A message about stored bytes costs nothing more.
    const ready=fixture({status:'ready',source:'managed-object',message_id:message})
    await handleFileResolve(ready.deps,'reader',{ref:{message_id:message}})
    expect(ready.names()).toEqual(['file_resolve_as'])
  })
})
describe('download input and signed throttles',()=>{
  it('preserves an explicit missing object in individual and batched metadata without signing',async()=>{
    const missing={status:'missing',code:'object_not_found',sha256:null,availability:'unavailable',expired_at:null}
    const deps={userRpc:vi.fn(async()=>({data:missing,error:null}))} as unknown as AttachmentsDeps
    const ref={message_id:'missing'}
    expect(await handleFileResolve(deps,'reader',{ref})).toEqual(missing)
    expect(await handleFileResolve(deps,'reader',{refs:[ref]})).toEqual({files:[{...missing,ref}]})
  })
  it('passes overall availability and actual expiry through single and batched metadata',async()=>{
    const expired={status:'expired',availability:'expired',expired_at:'2026-11-01T00:00:00.000000Z'}
    const local={status:'ready',source:'local',host_online:false,availability:'available',expired_at:null}
    // A reference with no version is looked up first (a text document's now is its live text); this one is a stored file.
    const deps={userRpc:vi.fn<AttachmentsDeps['userRpc']>(async(name,args)=>name==='workspace_get_as'
      ?{data:[{id:args.p_item_id,kind:'file'}],error:null}
      :{data:(args.p_ref as Record<string,unknown>).item_id?local:expired,error:null})} as unknown as AttachmentsDeps
    const refs=[{message_id:'expired'},{item_id:'11111111-1111-4111-8111-111111111111'}]
    expect(await handleFileResolve(deps,'reader',{ref:refs[0]})).toEqual(expired)
    expect(await handleFileResolve(deps,'reader',{refs})).toEqual({files:[{...expired,ref:refs[0]},{...local,ref:refs[1]}]})
  })
  it('answers a released client\'s versioned references under the keys it sent, so its batch check matches',async()=>{
    // fileRefKey and the batch check as 0.3.15 and earlier betas ship them (packages/core/src/shared/fileResolver.ts,
    // packages/core/src/cloud/fileMetadata.ts): a row is found by the key of the reference that was asked.
    const releasedKey=(ref:Record<string,unknown>)=>'item_id'in ref?`item:${ref.item_id}@${ref.version??'current'}`:`message_id:${ref.message_id}`
    const stored={status:'ready',source:'managed-object',availability:'available',expired_at:null}
    const deps={userRpc:vi.fn<AttachmentsDeps['userRpc']>(async(name,args)=>name==='workspace_get_as'
      ?{data:[{id:args.p_item_id,kind:'file',updated_at:'2026-12-03T00:00:00Z'}],error:null}
      :{data:stored,error:null})} as unknown as AttachmentsDeps
    const refs=[{item_id:'11111111-1111-4111-8111-111111111111',version:3},{item_id:'22222222-2222-4222-8222-222222222222'},{message_id:'m'}]
    const answer=await handleFileResolve(deps,'reader',{refs}) as {files:{ref:Record<string,unknown>}[]}
    const byKey=new Map(answer.files.map(row=>[releasedKey(row.ref),row]))
    expect(refs.every(ref=>byKey.has(releasedKey(ref)))).toBe(true)
    expect(answer.files.map(row=>row.ref)).toEqual(refs)
    // The version is still dropped on the way to the resolver: a file has one content.
    expect(vi.mocked(deps.userRpc).mock.calls.filter(([name])=>name==='file_resolve_as').map(([,args])=>args.p_ref))
      .toEqual(expect.arrayContaining([{item_id:refs[0]!.item_id},{item_id:refs[1]!.item_id},{message_id:'m'}]))
    expect(vi.mocked(deps.userRpc).mock.calls.filter(([name])=>name==='file_resolve_as')).toHaveLength(3)
  })
  it('metadata display calls only the read-only RPC and never invokes a provider or signing RPC',async()=>{
    const calls:string[]=[]
    const deps=new Proxy({userRpc:async(fn:string)=>{calls.push(fn);return {data:{status:'expired'},error:null}}},
      {get(target,key){if(key==='userRpc')return target.userRpc;throw Error('Metadata touched '+String(key))}})
    expect(await handleFileResolve(deps as Parameters<typeof handleFileResolve>[0],'reader',{ref:{message_id:'message'}})).toEqual({status:'expired'})
    expect(calls).toEqual(['file_resolve_as'])
  })
  it('batches metadata through the same ACL RPC, preserving each reference and actor without signing',async()=>{
    const calls:unknown[]=[]
    const deps=new Proxy({userRpc:async(fn:string,args:Record<string,unknown>)=>{
      calls.push([fn,args])
      return {data:{status:(args.p_ref as {message_id:string}).message_id==='expired'?'expired':'gone'},error:null}
    }},{get(target,key){if(key==='userRpc')return target.userRpc;throw Error('Metadata touched '+String(key))}})
    const refs=[{message_id:'expired'},{message_id:'hidden'}]
    expect(await handleFileResolve(deps as Parameters<typeof handleFileResolve>[0],'reader',{refs,as:'agent'})).toEqual({files:[
      {ref:refs[0],status:'expired'},{ref:refs[1],status:'gone'},
    ]})
    expect(calls).toEqual(refs.map(p_ref=>['file_resolve_as',{p_ref,p_as:'agent'}]))
  })
  it('validates the entire bounded metadata batch before any ACL call',async()=>{
    let calls=0
    const deps={userRpc:async()=>{calls++;return {data:{status:'gone'},error:null}}} as unknown as Parameters<typeof handleFileResolve>[0]
    for(const body of [{refs:[]},{refs:Array.from({length:201},()=>({message_id:'m'}))},{refs:[{message_id:'good'},{message_id:'bad',path:'/secret'}]},
      {refs:[{message_id:'m'}],ref:{message_id:'m'}}]) {
      await expect(handleFileResolve(deps,'reader',body)).rejects.toMatchObject({status:400})
    }
    expect(calls).toBe(0)
  })
  it('uses the CDN edge expiry equation rather than only shortening response metadata',()=>{
    const now=new Date('2026-10-24T00:00:00Z')
    for (const edgeTtl of [60,1800,7200]) {
      const signed=cdnSignedUrl({domain:'files.example.test',authKey:'fixture',authTtlSeconds:edgeTtl},'ab/object',{
        image:false,now,expiresSeconds:60,rand:'fixture',
      })
      const ts=Number(new URL(signed.url).searchParams.get('auth_key')!.split('-')[0])
      expect(ts+edgeTtl).toBe(now.getTime()/1000+60)
      expect(signed.expiresAt).toBe('2026-10-24T00:01:00.000Z')
    }
  })
  it('rejects ambiguous or unbounded references',()=>{
    expect(()=>fileRef({item_id:'a',message_id:'m'})).toThrow()
    expect(()=>fileRef({message_id:'m',extra:'x'})).toThrow()
    expect(()=>fileRef({item_id:'11111111-1111-4111-8111-111111111111',version:-1})).toThrow()
    expect(fileRef({message_id:'m'})).toEqual({message_id:'m'})
    // @@@legacy-shim: a released client's version is checked for shape and dropped; a file has one content.
    expect(fileRef({item_id:'11111111-1111-4111-8111-111111111111',version:2})).toEqual({item_id:'11111111-1111-4111-8111-111111111111'})
    expect(fileRef({item_id:'11111111-1111-4111-8111-111111111111'})).toEqual({item_id:'11111111-1111-4111-8111-111111111111'})
    expect(()=>fileRef({item_id:'11111111-1111-4111-8111-111111111111',version:1.5})).toThrow()
  })

})


describe('one download contract with optional provider throttling',()=>{
  const request='11111111-1111-4111-8111-111111111111',at='2026-10-24T00:00:00Z'
  function fixture(bucket='oss',settings:Record<string,unknown>={},metadata:Record<string,unknown>={}) {
    const userRpc=vi.fn<AttachmentsDeps['userRpc']>(async()=>({data:{status:'ready',bucket_id:bucket,object_name:'ab/object',
      download_id:request,signed_at:at,expires_at:'2026-10-24T00:01:00Z',content_type:'application/octet-stream',...metadata},error:null}))
    const sign=vi.fn(async(_key:string,_now:Date,_permit?:unknown)=>({url:'https://bytes.example/file',expiresAt:'2026-10-24T00:01:00Z'}))
    const storageSignedUrl=vi.fn(async()=> 'https://storage.example/file')
    const deps={userRpc,serviceRpc:vi.fn(async()=>({data:settings,error:null})),objects:{sign},storageSignedUrl} as unknown as Parameters<typeof handleFileDownload>[0]
    return {deps,userRpc,sign,storageSignedUrl}
  }
  it('a grant the installation lacks is a 500 with its database code, not a refusal the reader may not',async()=>{
    const missing={message:'permission denied for function file_transfer_settings',code:'42501'}
    const f=fixture('oss')
    f.deps.serviceRpc=vi.fn(async()=>({data:null,error:missing})) as never
    await expect(handleFileDownload(f.deps,'reader',{ref:{message_id:'m'},request_id:request})).rejects.toMatchObject({status:500,code:'failed',dbCode:'42501'})
    const g=fixture('oss')
    g.userRpc.mockResolvedValueOnce({data:null,error:{...missing,message:'permission denied for table file_transfer_storage'}})
    await expect(handleFileDownload(g.deps,'reader',{ref:{message_id:'m'},request_id:request})).rejects.toMatchObject({status:500,dbCode:'42501'})
    expect(g.sign).not.toHaveBeenCalled()
  })
  it.each(['oss','workspace'])('signs %s without a rate declaration after the same ACL/reservation RPC',async bucket=>{
    const f=fixture(bucket)
    expect(await handleFileDownload(f.deps,'reader',{ref:{message_id:'m'},request_id:request})).toMatchObject({status:'ready'})
    expect(f.userRpc).toHaveBeenCalledExactlyOnceWith('file_transfer_download_as',{p_ref:{message_id:'m'},p_as:'reader',p_id:request})
    if(bucket==='workspace') {
      expect(f.storageSignedUrl).toHaveBeenCalledExactlyOnceWith('workspace','ab/object',60,undefined)
      expect(f.sign).not.toHaveBeenCalled()
    }else {
      expect(f.sign).toHaveBeenCalledExactlyOnceWith('ab/object',new Date(at),{requestId:request,expiresSeconds:60})
      expect(f.storageSignedUrl).not.toHaveBeenCalled()
    }
  })
  it('tells the database a person is saving the file only when the request says so', async () => {
    const saved=async(extra:Record<string,unknown>,settle?:(f:ReturnType<typeof fixture>)=>void)=>{
      const f=fixture()
      settle?.(f)
      const answer=await handleFileDownload(f.deps,'reader',{ref:{message_id:'m'},request_id:request,...extra})
      return {answer,calls:vi.mocked(f.deps.serviceRpc).mock.calls.filter(([fn])=>fn==='file_saved')}
    }
    const marked=await saved({save:true})
    expect(marked.calls).toEqual([['file_saved',{p_user_id:'reader',p_ref:{message_id:'m'}},expect.any(AbortSignal)]])
    expect(marked.answer).toEqual((await saved({})).answer)
    for(const extra of [{},{save:false},{save:true,preview:true},{save:true,as:'agent'}]) expect((await saved(extra)).calls).toEqual([])
    const refused=await saved({save:true},f=>f.userRpc.mockResolvedValue({data:{status:'gone'},error:null}))
    expect(refused.calls).toEqual([])
    await expect(saved({save:'yes'})).rejects.toMatchObject({status:400,code:'invalid'})
  })
  it.each([
    ['fails', async () => ({ data: null, error: { message: 'permission denied for account reader', code: '42501' } }), '42501'],
    // As supabase-js 2.110.9 answers a call its signal aborted: an `error` with no code, not a throw.
    ['hangs', (signal: AbortSignal) => new Promise(resolve => signal.addEventListener('abort',
      () => resolve({ data: null, error: { message: 'TimeoutError: The operation was aborted due to timeout', code: '' } }))), undefined],
  ] as const)('gives the link although the saved-file record %s, and logs no account', async (_, record, code) => {
    const f=fixture(),warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    f.deps.serviceRpc=vi.fn(async(fn:string,_args:unknown,signal?:AbortSignal)=>fn==='file_saved'?record(signal!):{data:{},error:null}) as never
    const started=Date.now()
    expect(await handleFileDownload(f.deps,'reader',{ref:{message_id:'m'},request_id:request,save:true})).toMatchObject({status:'ready',url:expect.any(String)})
    expect(Date.now()-started).toBeLessThan(2000)
    expect(warn.mock.calls).toEqual([[JSON.stringify({fn:'attachments',stage:'file_saved_failed',...(code?{db_code:code}:{})})]])
    warn.mockRestore()
  })
  it('passes an optional valid rate through the same signer and rejects invalid declarations before provider signing',async()=>{
    const f=fixture('oss',{download_link_bits_per_second:819200})
    await handleFileDownload(f.deps,'reader',{ref:{message_id:'m'},request_id:request})
    expect(f.sign).toHaveBeenCalledExactlyOnceWith('ab/object',new Date(at),{requestId:request,expiresSeconds:60,trafficBits:819200})
    for(const rate of [null,0,819199,838860801,Infinity,'invalid']) {
      const bad=fixture('oss',{download_link_bits_per_second:rate})
      await expect(handleFileDownload(bad.deps,'reader',{ref:{message_id:'m'},request_id:request})).rejects.toMatchObject({status:503,code:'not_configured'})
      expect(bad.sign).not.toHaveBeenCalled();expect(bad.storageSignedUrl).not.toHaveBeenCalled()
    }
  })
  it.each(['image/png','image/svg+xml','application/pdf'])('signs a %s original untransformed',async contentType=>{
    const f=fixture('oss',{}, {content_type:contentType,size_bytes:48_685,width:1200,height:900})
    const result=await handleFileDownload(f.deps,'reader',{ref:{message_id:'m'},request_id:request})
    expect(f.sign).toHaveBeenCalledExactlyOnceWith('ab/object',new Date(at),{requestId:request,expiresSeconds:60})
    expect(result).toHaveProperty('url','https://bytes.example/file')
  })
  it('does not bypass denied or expired metadata when a rate is absent',async()=>{
    const denied=fixture()
    denied.userRpc.mockResolvedValueOnce({data:null,error:{hint:'file_transfer_denied',message:'denied'}})
    await expect(handleFileDownload(denied.deps,'reader',{ref:{message_id:'m'},request_id:request})).rejects.toMatchObject({status:403})
    expect(denied.sign).not.toHaveBeenCalled();expect(denied.deps.serviceRpc).not.toHaveBeenCalled()
    const expired=fixture();expired.userRpc.mockResolvedValueOnce({data:{status:'expired'},error:null})
    expect(await handleFileDownload(expired.deps,'reader',{ref:{message_id:'m'},request_id:request})).toEqual({status:'expired'})
    expect(expired.sign).not.toHaveBeenCalled();expect(expired.deps.serviceRpc).not.toHaveBeenCalled()
  })
  it('returns missing before reading settings, signing or issuing a download capability',async()=>{
    const f=fixture()
    f.userRpc.mockResolvedValueOnce({data:{status:'missing',code:'object_not_found',sha256:null},error:null})
    expect(await handleFileDownload(f.deps,'reader',{ref:{message_id:'m'},request_id:request})).toEqual({status:'missing',code:'object_not_found',sha256:null})
    expect(f.sign).not.toHaveBeenCalled();expect(f.storageSignedUrl).not.toHaveBeenCalled();expect(f.deps.serviceRpc).not.toHaveBeenCalled()
  })
})
describe('file-resolve passes the preview the database answers',()=>{
  it('returns each row as the resolver answered it, preview included',async()=>{
    const row={status:'ready',source:'local',content_type:'image/png',preview:{sha256:'ab'.repeat(32),size_bytes:2048,content_type:'image/webp'}}
    const deps={userRpc:vi.fn(async()=>({data:row,error:null}))} as unknown as AttachmentsDeps
    expect(await handleFileResolve(deps,'reader',{ref:{message_id:'m'}})).toEqual(row)
    expect(await handleFileResolve(deps,'reader',{refs:[{message_id:'m'}]})).toEqual({files:[{...row,ref:{message_id:'m'}}]})
  })
})
