import { createAccountDeletionEntry } from '../_shared/account-deletion-entry.ts';
import { accountDeletionOperationDependencies } from '../_shared/account-deletion-operation-auth.ts';
import { publishableKey, secretKey } from '../_shared/project-keys.ts';
import { serve } from '../_shared/serve.ts';

const url = Deno.env.get('SUPABASE_URL');
const anonKey = publishableKey((name) => Deno.env.get(name));
const serviceKey = secretKey((name) => Deno.env.get(name));
if (!url || !anonKey || !serviceKey) throw new Error('Account deletion configuration is unavailable');
serve('default', createAccountDeletionEntry(accountDeletionOperationDependencies({ url, anonKey, serviceKey })));
