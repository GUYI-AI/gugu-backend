import { greeting } from '../_shared/sample-greeting.ts'

Deno.serve(() => Response.json({ greeting: greeting() }))
