// The one way an edge function serves. Every function states its rate tier (identity.rate_tiers) or does not compile;
// tests/unit/serverEntries.test.ts keeps Deno.serve out of everything else. The tier is a declaration only: nothing is
// counted or refused here yet. What a function asks the Data API with the caller's sign-in is counted by the gate there.
export const RATE_TIERS = ['default', 'send'] as const
export type RateTier = (typeof RATE_TIERS)[number]

export function serve(_tier: RateTier, handler: Deno.ServeHandler): void {
  Deno.serve(handler)
}
