import { randomUUID } from 'node:crypto'
import { SignJWT,base64url } from 'jose'
import { expect,it,vi } from 'vitest'
import { authorizeItem,createVerifier } from '../../../services/files/src/auth.mjs'

it('carries only the cryptographically verified Auth session into file authorization',async()=>{
  const user=randomUUID(),session=randomUUID(),item=randomUUID(),secret=new TextEncoder().encode(randomUUID()+randomUUID())
  const token=await new SignJWT({sub:user,role:'authenticated',session_id:session}).setProtectedHeader({alg:'HS256'}).setExpirationTime('1h').sign(secret)
  const identity=await createVerifier({jwks:{keys:[{kty:'oct',k:base64url.encode(secret)}]},jwksUrl:null,jwtIssuer:null})(token)
  expect(identity.sessionId).toBe(session)
  const query=vi.fn().mockResolvedValue({rows:[{chat_id:'fixture',epoch:1,content_type:'text/plain',kind:'document',actor_id:user,actor_name:'fixture',read_only:true}]})
  const grant=await authorizeItem({query} as never,item,identity.userId,null,identity.sessionId)
  expect(query).toHaveBeenCalledExactlyOnceWith(
    'SELECT * FROM files_api.open_grant($1::uuid, $2, $3, $4)',[item,user,null,session])
  // Whether the file is read-only comes with the grant: the file service opens it to read only.
  expect(grant.readOnly).toBe(true)
})
