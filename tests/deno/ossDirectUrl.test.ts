import { ossDirectSigner } from '../../supabase/functions/_shared/oss-direct-url.ts'
import { ObjectStorageError } from '../../supabase/functions/_shared/object-storage.ts'

const NativeDate=Date,instant=NativeDate.parse('2026-10-24T01:02:03Z')
const config={region:'cn-wulanchabu',bucket:'sdk-fixture',endpointPublic:'oss-cn-wulanchabu.aliyuncs.com',
  endpointInternal:'oss-cn-wulanchabu-internal.aliyuncs.com',accessKeyId:'fixture-id',accessKeySecret:'fixture-secret',objectPrefix:'fixture-153'}
const permit={requestId:'11111111-1111-4111-8111-111111111111',trafficBits:819200,expiresSeconds:60,direct:true}
const assert=(ok:unknown,message:string)=>{if(!ok)throw Error(message)}
Deno.test('official origin signer binds limits and cannot refresh an existing reservation on retry',async()=>{
  class FixedDate extends NativeDate {
    constructor(value:string|number|Date=instant){super(value instanceof NativeDate?value.getTime():value)}
    static override now(){return instant}
  }
  globalThis.Date=FixedDate as DateConstructor
  try {
    const sign=ossDirectSigner(config),signedAt=new Date(instant-30000)
    const first=await sign('u/资料/file name.bin',signedAt,permit)
    const url=new URL(first.url),q=url.searchParams
    assert(url.protocol==='https:','origin uses TLS')
    assert(decodeURIComponent(url.pathname)==='/fixture-153/u/资料/file name.bin','the same validated object prefix is applied')
    assert(q.get('x-oss-expires')==='30','a retry has only the original remaining lifetime')
    assert(first.expiresAt===new Date(instant+30000).toISOString(),'the actual signature deadline matches the reservation')
    assert(q.get('x-oss-traffic-limit')==='819200'&&q.get('gugu-download-id')===permit.requestId,'throttle and attribution are signed')
    assert(/^[0-9a-f]{64}$/.test(q.get('x-oss-signature')??''),'signed')
    const unlimited=await sign('u/资料/file name.bin',signedAt,{...permit,trafficBits:undefined})
    const withoutRate=new URL(unlimited.url).searchParams
    assert(!withoutRate.has('x-oss-traffic-limit'),'an absent declaration does not invent a provider limit')
    assert(withoutRate.get('gugu-download-id')===permit.requestId,'unthrottled reads retain signed attribution')
    assert(withoutRate.get('x-oss-expires')==='30'&&unlimited.expiresAt===first.expiresAt,'optional throttling cannot extend the reservation')
    for(const invalid of [{...permit,trafficBits:819199},{...permit,expiresSeconds:61}]) {
      let refused=false
      try{await sign('u/file',signedAt,invalid)}catch(error){refused=error instanceof ObjectStorageError&&error.status===503}
      assert(refused,'unsupported bounds fail closed')
    }
    let expired=false
    try{await sign('u/file',new Date(instant-60000),permit)}catch(error){expired=error instanceof ObjectStorageError&&error.status===410}
    assert(expired,'an expired reservation cannot receive a fresh SDK signature')
  }finally{globalThis.Date=NativeDate}
})

Deno.test('signatures asked for together load the SDK once; a failed load is an error, and the next signature loads again',async()=>{
  let clients=0,bucket='not a bucket'
  const sign=ossDirectSigner({...config,get accessKeyId(){clients++;return 'fixture-id'},get bucket(){return bucket}} as typeof config)
  const ask=()=>sign('u/file',new Date(),permit)
  const failed=await Promise.allSettled([ask(),ask()])
  assert(failed.every(({status})=>status==='rejected'),'a signer that cannot be built refuses')
  assert(clients===1,'both waited for one load')
  bucket=config.bucket
  const signed=await Promise.all([ask(),ask(),ask()])
  assert(signed.every(({url})=>new URL(url).searchParams.has('x-oss-signature')),'the next signatures succeed')
  assert(clients===2,'one more load served all three')
})
