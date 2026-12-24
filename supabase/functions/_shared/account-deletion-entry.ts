import { createAccountDeletionOperationHandler, type OperationDependencies } from './account-deletion-operation-core.ts';

/** Only /v2/ is served, including when a proxy adds its own path prefix. Any
 * other path is not found. Admission remains controlled by the installed database gates.
 */
export function createAccountDeletionEntry(operation: OperationDependencies) {
  const handler = createAccountDeletionOperationHandler(operation);
  const notFound = () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  return (req: Request): Promise<Response> => {
    const segments = new URL(req.url).pathname.split('/').filter(Boolean);
    const tail = segments.slice(segments.lastIndexOf('account-deletion') + 1);
    return tail[0] === 'v2' ? handler(req) : Promise.resolve(notFound());
  };
}
