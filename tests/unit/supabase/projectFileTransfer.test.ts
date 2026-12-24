import { describe,expect,it,vi } from 'vitest'
import { type AttachmentsDeps } from '../../../supabase/functions/_shared/attachments-core'
import { handleProjectFiles } from '../../../supabase/functions/_shared/project-file-transfer-core'

const holder='11111111-1111-4111-8111-111111111111',item='22222222-2222-4222-8222-222222222222',upload='33333333-3333-4333-8333-333333333333'
const staging=`staging/${holder}/${upload}`,direct=`direct/${holder}/${upload}`,sha='ab'.repeat(32)
function fixture() {
  const order:string[]=[]
  const userRpc=vi.fn<AttachmentsDeps['userRpc']>(async(fn,args)=>{
    order.push('user:'+fn)
    if(fn==='workspace_get_as') return {data:[{kind:'file',filename:'notes.md',content_type:'text/markdown'}],error:null}
    if(fn==='file_device_upload_settle') return {data:{status:'stored',item_id:args.p_item,updated_at:'2026-12-03T00:00:00Z'},error:null}
    if(fn==='file_transfer_download_as') return {data:{status:'pending',source:'local',item_id:item,host_device_id:'holder-device',sha256:sha},error:null}
    return {data:null,error:{message:'no fake for '+fn}}
  })
  const serviceRpc=vi.fn<AttachmentsDeps['serviceRpc']>(async(fn)=>{
    order.push('service:'+fn)
    if(fn==='file_managed_upload_for') return {data:{max_bytes:16},error:null}
    if(fn==='file_blob_register') return {data:[{blob_id:'b1',object_name:`u/${holder}/${sha}`,created:false}],error:null}
    if(fn==='file_preview_offer') return {data:{status:'ready',blob_id:'b1'},error:null}
    return {data:null,error:null}
  })
  const objects={inspect:vi.fn(async()=>({bytes:new Uint8Array(16).fill(7),sizeBytes:16,sha256:sha,revision:'immutable'})),
    promote:vi.fn(async()=>{order.push('store:promote')}),exists:vi.fn(async()=>true),head:vi.fn(),remove:vi.fn(),upload:vi.fn(),sign:vi.fn(),uploadBounds:vi.fn()}
  const classify=vi.fn<AttachmentsDeps['textFiles']['classify']>(()=>({kind:'file',why:'binary'}))
  const deps={objects,userRpc,serviceRpc,textFiles:{maxBytes:1024,classify},
    fetch:vi.fn(),storageSignedUrl:vi.fn(),storageRemove:vi.fn(),now:()=>new Date('2026-12-03T00:00:00Z'),uuid:()=>upload,log:vi.fn()} as unknown as AttachmentsDeps
  return {deps,objects,userRpc,serviceRpc,order,classify}
}

describe('a file kept on a device, uploaded by that device when a reader asks',()=>{
  it('registers the holder\'s upload as any upload, then settles it on the file it keeps, and answers what the database answers',async()=>{
    const f=fixture()
    expect(await handleProjectFiles(f.deps,holder,'file-upload-settle',{item_id:item,staging_key:staging}))
      .toEqual({status:'stored',item_id:item,updated_at:'2026-12-03T00:00:00Z'})
    expect(f.objects.inspect).toHaveBeenCalledOnce()
    expect(f.serviceRpc).toHaveBeenCalledWith('file_blob_register',expect.objectContaining({p_uploader:holder,p_staging_key:staging,p_sha256:sha,p_size_bytes:16}))
    expect(f.userRpc).toHaveBeenLastCalledWith('file_device_upload_settle',{p_item:item,p_staging_key:staging})
    // Registration first: the file takes bytes the store has and the database knows.
    expect(f.order.indexOf('service:file_managed_upload_registered')).toBeLessThan(f.order.indexOf('user:file_device_upload_settle'))
    expect(f.order.indexOf('store:promote')).toBeLessThan(f.order.indexOf('service:file_blob_register'))
  })
  it('settles bytes the holder already stores (a direct stored receipt) without uploading or copying them again',async()=>{
    const f=fixture(),service=f.serviceRpc.getMockImplementation()!
    f.serviceRpc.mockImplementation(async(fn,args)=>fn==='file_managed_upload_for'?{data:null,error:{message:'no permit',hint:'file_transfer_denied'}}
      :fn==='file_stored_receipt'?{data:null,error:null}:service(fn,args))
    expect(await handleProjectFiles(f.deps,holder,'file-upload-settle',{item_id:item,staging_key:direct})).toMatchObject({status:'stored'})
    expect(f.objects.inspect).not.toHaveBeenCalled();expect(f.objects.promote).not.toHaveBeenCalled()
    expect(f.userRpc).toHaveBeenLastCalledWith('file_device_upload_settle',{p_item:item,p_staging_key:direct})
  })
  // One upload classifier (workspaceUpload): the bytes are read under the file's own name, as `place` reads an upload over
  // a file, so text within the live-text limit is recorded as the document the database then makes the file.
  it('reads the upload under the name of the file it keeps, as the holder sees it, and records the text it is read as',async()=>{
    const f=fixture()
    f.classify.mockReturnValueOnce({kind:'document',contentType:'text/markdown',text:'# notes'})
    await handleProjectFiles(f.deps,holder,'file-upload-settle',{item_id:item,staging_key:staging})
    expect(f.userRpc).toHaveBeenCalledWith('workspace_get_as',{p_item_id:item,p_as_user_id:holder})
    expect(f.classify).toHaveBeenCalledExactlyOnceWith('notes.md',expect.any(Uint8Array),null)
    expect(f.serviceRpc).toHaveBeenCalledWith('file_managed_upload_registered',{p_key:staging,p_user:holder,
      p_document:{text:'# notes',content_type:'text/markdown'}})
  })
  it('refuses a file the holder cannot see before registering anything',async()=>{
    const f=fixture(),user=f.userRpc.getMockImplementation()!
    f.userRpc.mockImplementation(async(fn,args)=>fn==='workspace_get_as'?{data:[],error:null}:user(fn,args))
    await expect(handleProjectFiles(f.deps,holder,'file-upload-settle',{item_id:item,staging_key:staging})).rejects.toMatchObject({status:404,code:'not_found'})
    expect(f.serviceRpc).not.toHaveBeenCalled();expect(f.userRpc).not.toHaveBeenCalledWith('file_device_upload_settle',expect.anything())
  })
  it('refuses a malformed file id or an upload that is not the caller\'s before any database or store call',async()=>{
    const f=fixture()
    for(const body of [{staging_key:staging},{item_id:'not-a-uuid',staging_key:staging},{item_id:item},
      {item_id:item,staging_key:`staging/someone-else/${upload}`},{item_id:item,staging_key:'temporary/x'}]) {
      await expect(handleProjectFiles(f.deps,holder,'file-upload-settle',body)).rejects.toMatchObject({status:400,code:'invalid'})
    }
    expect(f.userRpc).not.toHaveBeenCalled();expect(f.serviceRpc).not.toHaveBeenCalled();expect(f.objects.inspect).not.toHaveBeenCalled()
  })
  it.each([['file_transfer_upload_mismatch',409,'upload_mismatch'],['file_transfer_denied',403,'denied'],['attachment_upload_used',409,'upload_used']])
  ('passes the database refusal %s on as %i %s',async(hint,status,code)=>{
    const f=fixture()
    f.userRpc.mockResolvedValueOnce({data:null,error:{message:hint,hint}})
    await expect(handleProjectFiles(f.deps,holder,'file-upload-settle',{item_id:item,staging_key:staging})).rejects.toMatchObject({status,code})
  })
})

describe('the other project file routes',()=>{
  it('answers a download of a file kept on a device as the database does (pending: nothing to sign yet)',async()=>{
    const f=fixture()
    expect(await handleProjectFiles(f.deps,holder,'file-download',{ref:{message_id:'m1'},request_id:upload}))
      .toEqual({status:'pending',source:'local',item_id:item,host_device_id:'holder-device',sha256:sha})
    expect(f.userRpc).toHaveBeenCalledExactlyOnceWith('file_transfer_download_as',{p_ref:{message_id:'m1'},p_as:holder,p_id:upload})
    expect(f.objects.sign).not.toHaveBeenCalled()
  })
  it('offers an image preview through the preview route',async()=>{
    const f=fixture()
    expect(await handleProjectFiles(f.deps,holder,'file-preview',{staging_key:staging,sha256:sha})).toEqual({status:'ready',blob_id:'b1'})
    expect(f.serviceRpc).toHaveBeenCalledWith('file_preview_offer',{p_uploader:holder,p_key:staging,p_sha256:sha})
  })
  it.each(['file-request','file-accept','file-commit','file-pending','file-decline','file-read-complete'])
  ('has no %s route: temporary transfers are gone',async route=>{
    const f=fixture()
    await expect(handleProjectFiles(f.deps,holder,route,{transfer_id:upload,ciphertext_bytes:16})).rejects.toMatchObject({status:404,code:'invalid'})
    expect(f.userRpc).not.toHaveBeenCalled();expect(f.serviceRpc).not.toHaveBeenCalled()
  })
})
