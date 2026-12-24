import { type AttachmentsDeps,call,handlePreviewOffer,Refusal,registerStaged,replacedFile,stagingOf } from './attachments-core.ts'
import { handleFileDownload } from './file-transfer-core.ts'

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Files kept on a device. A reader that cannot reach the device asks it for the bytes (the RPC chat.file_upload_request);
 * the device uploads them as any upload (`upload`, and the parts routes) and settles them here on the file it keeps: the
 * upload is registered as any upload is, under the file's own name, so the one upload classifier decides what it becomes
 * (text within the live-text limit: a live document), then the file takes the bytes (chat.file_device_upload_settle checks
 * that it is the device that keeps the file and that these are the bytes it published, and imports a document as `place`
 * does).
 */
export async function handleProjectFiles(deps:AttachmentsDeps,user:string,route:string,body:Record<string,unknown>) {
  if(route==='file-download') return handleFileDownload(deps,user,body)
  if(route==='file-preview') return handlePreviewOffer(deps,user,body)
  if(route==='file-upload-settle') {
    if(typeof body.item_id!=='string'||!UUID.test(body.item_id)) throw new Refusal(400,'invalid','item_id must be a uuid')
    const key=stagingOf(body,user)
    const file=await replacedFile(deps,body.item_id,user)
    if(!file) throw new Refusal(404,'not_found','The file is gone')
    await registerStaged(deps,user,key,null,file.name,undefined,file.documentType)
    return await call(deps.userRpc,'file_device_upload_settle',{p_item:body.item_id,p_staging_key:key})
  }
  throw new Refusal(404,'invalid','Unknown project file operation')
}
