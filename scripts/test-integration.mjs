import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { foundationDigest, releases } from './foundation.mjs'
import { prepareAuthAuditFixtureIndex } from './auth-audit-fixture-index.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const directory = path.join(root, '.local/test-db')
const owner = JSON.parse(readFileSync(path.join(directory, 'owner.json'), 'utf8'))
const project = 'gugucommunitytest' + createHash('sha256').update(root).digest('hex').slice(0, 10)
if (owner.root !== root || owner.project !== project) throw new Error('Integration fixture ownership differs')
const status = JSON.parse(execFileSync(path.join(root, 'node_modules/.bin/supabase'), ['status', '--workdir', directory, '--output', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
const url = new URL(status.API_URL)
const database = new URL(status.DB_URL)
if (url.hostname !== '127.0.0.1' || Number(url.port) !== owner.port - 1
  || database.hostname !== '127.0.0.1' || Number(database.port) !== owner.port) {
  throw new Error('Integration fixture must use this checkout\'s loopback services')
}
if (!status.ANON_KEY || !status.SERVICE_ROLE_KEY) throw new Error('Integration fixture API keys are unavailable')
const db = new pg.Client({ connectionString: database.href })
await db.connect()
try {
  const { rows } = await db.query("SELECT digest FROM gugu_install.releases WHERE version='foundation-v1'")
  if (rows[0]?.digest !== foundationDigest) throw new Error('Install the matching community foundation before running integration tests')
  const { rows: installed } = await db.query("SELECT version,digest FROM gugu_install.releases WHERE version<>'foundation-v1'")
  const expected = releases.map((release) => release.version + ':' + release.digest).join(',')
  if (installed.map((row) => row.version + ':' + row.digest).sort().join(',') !== expected) throw new Error('Install the matching community releases before running integration tests')
  // Exercise the optional owner-built index only after the full installation and unindexed cleanup tests.
  prepareAuthAuditFixtureIndex(root)
  // Expose schemas only after they exist. This is the local equivalent of the Cloud setup PATCH.
  await db.query("ALTER ROLE authenticator SET pgrst.db_schemas='public,identity,chat,moments,graphql_public'; NOTIFY pgrst, 'reload config'; NOTIFY pgrst, 'reload schema'")
} finally { await db.end() }
const deadline = Date.now() + 30_000
let ready = false
while (Date.now() < deadline) {
  const response = await fetch(url.origin + '/rest/v1/users?select=id&limit=0', {
    headers: { apikey: status.ANON_KEY, authorization: 'Bearer ' + status.SERVICE_ROLE_KEY, 'accept-profile': 'identity' },
    signal: AbortSignal.timeout(3000),
  }).catch(() => null)
  if (response?.ok) { await response.body?.cancel(); ready = true; break }
  await response?.body?.cancel()
  await new Promise((resolve) => setTimeout(resolve, 250))
}
if (!ready) throw new Error('The fixture Data API did not expose the installed foundation')
const options = {
  cwd: root, stdio: 'inherit',
  env: {
    ...process.env,
    GUGU_INTEGRATION_DATABASE_URL: database.href,
    GUGU_INTEGRATION_SUPABASE_URL: url.origin,
    GUGU_SUPABASE_URL: url.origin,
    VITE_SUPABASE_URL: url.origin,
    VITE_SUPABASE_ANON_KEY: status.ANON_KEY,
    GUGU_INTEGRATION_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
    SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
  },
}
const args = process.argv.slice(2)
// @@@rewind-serial - a suite that rewinds releases holds ACCESS EXCLUSIVE on shared tables until its ROLLBACK, so it may
// only run alone. Refuse a concurrent group that does not exclude every such suite before anything runs.
// A suite rewinds through tests/support/opsRollback: rewindLaterReleases or a wrapper of it there.
// Matching the import, not a function name, keeps a future wrapper in that file from slipping past.
const rewindImport = /from ['"][^'"]*support\/opsRollback(?:\.ts)?['"]/
const rewindSuites = readdirSync(path.join(root, 'tests/integration'), { recursive: true })
  .filter((file) => file.endsWith('.test.ts')
    && rewindImport.test(readFileSync(path.join(root, 'tests/integration', file), 'utf8')))
  .map((file) => path.basename(file))
const run = (filters) => {
  if (!filters.includes('--maxWorkers=1')) {
    const missing = rewindSuites.filter((suite) => !filters.includes('**/' + suite))
    if (missing.length) throw new Error('Suites that rewind releases must run in a --maxWorkers=1 group: ' + missing.join(', '))
  }
  const excludeAudit = args.length === 0 && filters.includes('--maxWorkers=4')
    ? ['--exclude', '**/fileStorageAudit.test.ts', '--exclude', '**/unifiedAuthAuditHttp.test.ts', '--exclude', '**/selfOnlyConversationErasure.test.ts', '--exclude', '**/authAuditRetention.test.ts'] : []
  // @@@vacuum-between-groups - the fixture runs no autovacuum (@@@no-autovacuum in test-db.mjs), so without this no table
  // is ever analyzed and dead rows pile up across the groups: every later group's cleanups and fan-outs run ~1.3x slower.
  // Nothing else runs between groups, so this vacuum races no rollback.
  execFileSync('docker', ['exec', 'supabase_db_' + project, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atq',
    '-c', 'VACUUM (ANALYZE)'], { stdio: ['ignore', 'ignore', 'inherit'] })
  return execFileSync(path.join(root, 'node_modules/.bin/vitest'), ['run', '--project', 'integration', ...filters, ...excludeAudit], options)
}
if (args.length === 0) {
  // Audit and predecessor-timing fixtures change shared DDL; finish all three before the parallel group.
  run(['--maxWorkers=1', 'tests/integration/service/authAuditRetention.test.ts', 'tests/integration/service/fileStorageAudit.test.ts', 'tests/integration/service/unifiedAuthAuditHttp.test.ts', 'tests/integration/service/selfOnlyConversationErasure.test.ts'])
  // Quota configuration and next-idle-pass GC assertions share the installation-wide quota. botSendDocument commits the global
  // file transfer settings for its deployed-path case and puts them back.
  // Keep their suites isolated; the GC race suite still runs its own concurrent transactions.
  // Quota writers can deadlock on the committed limits row (40P01). Committed settings also
  // enable verified-size checks in unrelated legacy fixtures until the writer restores them.
  // jsonUnicodeOpen counts the file service's queries while idle. The service answers every files_member_removed in the
  // database with three, so a member removed by a concurrent suite would be counted.
  run(['--maxWorkers=1','tests/integration/service/fileAvailability.test.ts','tests/integration/service/fileTransferBudget.test.ts','tests/integration/service/uploadReservationRelease.test.ts','tests/integration/service/blobPlaceKeyRegistration.test.ts','tests/integration/service/directUpload.test.ts','tests/integration/service/storedKeyDeclare.test.ts','tests/integration/service/directSameObject.test.ts','tests/integration/service/largeFileIdleExpiry.test.ts','tests/integration/service/fileTransferConcurrency.test.ts','tests/integration/service/attachmentQuotaLockOrder359.test.ts','tests/integration/service/topicSourceResources.test.ts','tests/integration/service/projectFileRevisions.test.ts','tests/integration/service/projectFilesPeer.test.ts','tests/integration/service/projectImages.test.ts','tests/integration/service/fileStorageClasses.test.ts','tests/integration/service/fileBlobs.test.ts','tests/integration/service/messageFileRefs.test.ts','tests/integration/service/messageFileRefsConcurrency.test.ts','tests/integration/service/accountErasureReferences.test.ts','tests/integration/service/attachmentBytesAfterMessage.test.ts','tests/integration/service/byteCollector.test.ts','tests/integration/service/fileBlobGcKick.test.ts','tests/integration/service/fileQuotaReadsOffLock.test.ts','tests/integration/service/fileQuotaCounters.test.ts','tests/integration/service/fileUploadParts.test.ts','tests/integration/service/fileUploadRequest.test.ts','tests/integration/service/goneConversationBytes.test.ts','tests/integration/service/uploadCopyCleanup.test.ts','tests/integration/service/workspaceRowsAfterQuota.test.ts','tests/integration/files/svgSize5495.test.ts','tests/integration/files/jsonUnicodeOpen.test.ts','tests/integration/service/botSendDocument.test.ts','tests/integration/service/resolveWhileBytesArrive.test.ts'])
  // Fault injection and operational rollback change shared DDL; finish before concurrent fixtures hold it.
  // oneChatWritePerMessage seeds 168 members in one statement: ~168² realtime sends keep today's realtime.messages partition
  // locked for seconds, Realtime's connect-time ALTER ... OWNER queues behind it, and every realtime.send in a concurrent
  // suite (a file store's revision trigger among them) waits for both.
  run(['--maxWorkers=1', 'tests/integration/service/agentFailureVisibility.test.ts','tests/integration/service/withdrawnReleasesRemoval.test.ts','tests/integration/service/messageVisibilityRule.test.ts','tests/integration/service/filesApiRollbackLocks.test.ts'])
  // Connection preparation runs under its own 2 s transaction bound and the suite rewinds and restores releases (shared DDL).
  // It also counts candidate inserts in pg_stat_statements, which the whole database shares: a concurrent suite's inserts
  // would widen the counted difference, so nothing else runs beside it.
  run(['--maxWorkers=1','tests/integration/service/platformConnectionAudit.test.ts'])
  run(['--maxWorkers=1','tests/integration/files/textReplacementCommit378.test.ts'])
  // attachmentSend4903 now rewinds the push sequence table and needs the same isolation as the other DDL suites.
  // messageAnnotations runs its rollback, which replaces a CHECK on chat.messages.
  // groupWebhooks420 runs the operational rollback chain (identityMemberLiveness's too): it drops and recreates triggers and
  // tables on chat.chats / chat.chat_members inside its transaction, which deadlocks with a concurrent suite writing them.
  // reservedIdentityHook and provisionFilesReplaceDeadline rewind every later release (rewindLaterReleases): each rollback
  // in that chain takes ACCESS EXCLUSIVE on shared tables (identity.users, chat.chats, chat.chat_members), held to the test's
  // ROLLBACK, while concurrent suites insert Auth users whose trigger reads identity.users (40P01).
  // replyToCardIsAMessage rewinds the releases after its own (rewindLaterReleases), comment_default_recipients among them,
  // whose rollback changes triggers on chat.messages, and bots_as_agents, whose rollback alters chat.messages' INSERT policy:
  // the same ACCESS EXCLUSIVE held to the test's ROLLBACK.
  // closeMessageRetraction runs its own rollback, which grants on chat.messages and rewrites its rows: the same lock.
  // Every other suite that calls rewindLaterReleases belongs here too: rewinding 20261219182500 takes ACCESS EXCLUSIVE on
  // chat.messages to the test's ROLLBACK and deadlocked (40P01) with a concurrent file_blob_register waiting on the
  // foundation-install lock (sb dev cba88ef9, 12-19). run() refuses a concurrent group that would still hold one.
  // requestRates makes the default rate tier refuse for a moment, which any concurrent request would be counted against.
  // accountSessionCheck counts the notices that someone's access ended. They name no account, and any suite that bans or
  // deletes an account or ends a sign-in sends one, so a concurrent suite's would be counted.
  run(['--maxWorkers=1', 'tests/integration/service/phoneAccountDeletion.test.ts','tests/integration/service/groupAdminAs.test.ts','tests/integration/service/archiveSocialIdentity.test.ts','tests/integration/service/taskAgentQuietJoin.test.ts','tests/integration/service/removeDevice.test.ts','tests/integration/service/identityMemberLiveness.test.ts','tests/integration/service/groupWebhooks420.test.ts','tests/integration/service/groupRulesNotice1992.test.ts','tests/integration/service/messageSearchKernel.test.ts','tests/integration/service/attachmentSend4903.test.ts','tests/integration/service/chatEventNumbers.test.ts','tests/integration/service/messageCalls.test.ts','tests/integration/service/chatChannels.test.ts','tests/integration/service/presenceFanoutEverySecond.test.ts','tests/integration/service/readPositionCappedAtHead.test.ts','tests/integration/service/membershipCheckOnMembershipChanges.test.ts','tests/integration/service/joinedSeqZeroBeforeTracking.test.ts','tests/integration/service/presenceEventsCarryValues.test.ts','tests/integration/service/threadReadNoWake.test.ts','tests/integration/service/requestGroupJoinLineFirst.test.ts','tests/integration/service/messageRowWakes.test.ts','tests/integration/service/announcementLikeRoomNote.test.ts','tests/integration/service/rosterEventSeats.test.ts','tests/integration/service/topicReadsFollowGroup.test.ts','tests/integration/service/stopLegacyAccountLog.test.ts','tests/integration/service/listCallsSinglePath.test.ts','tests/integration/service/listAttentionNextCalls.test.ts','tests/integration/service/listRowReinstall.test.ts','tests/integration/service/closeRemovedAgentDms.test.ts','tests/integration/service/closeRemovedAgentDmsBackfill.test.ts','tests/integration/service/oneChatWritePerMessage.test.ts','tests/integration/service/conversationHideClearRemoved.test.ts','tests/integration/service/messageAnnotations.test.ts','tests/integration/service/friendAcceptGreeting.test.ts','tests/integration/service/reservedIdentityHook.test.ts','tests/integration/service/replyToCardIsAMessage.test.ts','tests/integration/service/closeMessageRetraction.test.ts','tests/integration/service/groupMounts.test.ts','tests/integration/service/managedGroupJoinRequests.test.ts','tests/integration/service/messageSearchAllChats.test.ts','tests/integration/service/registeredAuditRedaction.test.ts','tests/integration/service/serviceSignedDownload.test.ts','tests/integration/service/workspaceSubfolders.test.ts','tests/integration/service/deviceHostStateColumns.test.ts','tests/integration/service/topicSourceNotSystem.test.ts','tests/integration/service/cronJobsAfterInstallLock.test.ts', 'tests/integration/service/attachmentMessageBoundAnnotations.test.ts','tests/integration/service/botSendDocumentRollback.test.ts','tests/integration/service/botGetUpdatesWaitsRollback.test.ts','tests/integration/service/accountBotsRollback.test.ts','tests/integration/service/readRuleOneDoor.test.ts','tests/integration/service/removeGroupSupportReplay.test.ts','tests/integration/service/identityRemovalEndsAccess.test.ts','tests/integration/service/friendshipExempt.test.ts','tests/integration/service/systemNoticesServerWritten.test.ts','tests/integration/service/agentLifecycleLineFirst.test.ts','tests/integration/service/webhookRowsFirst.test.ts','tests/integration/service/accountsByEmail.test.ts','tests/integration/service/signUpProfileEmail.test.ts','tests/integration/service/friendRequestsOwnRowsFirst.test.ts','tests/integration/service/accountSessionCheck.test.ts','tests/integration/service/installedCapabilities.test.ts','tests/integration/service/clientVersion.test.ts','tests/integration/service/agentWaitsRollback.test.ts','tests/integration/service/reportBlockIpRegion.test.ts','tests/integration/service/removedAgentWaits.test.ts','tests/integration/service/disabledAccountPresence.test.ts','tests/integration/service/dropChannelConnectionsRollback.test.ts', 'tests/integration/service/groupMemberLimitRelease.test.ts','tests/integration/service/removeInviteLinkSwitch.test.ts','tests/integration/service/requestRates.test.ts', 'tests/integration/service/limitRefusalCodesRollback.test.ts', 'tests/integration/service/agentGroupAvatarRollback.test.ts'])
  run(['--maxWorkers=4', '--exclude', '**/phoneAccountDeletion.test.ts', '--exclude', '**/platformConnectionAudit.test.ts', '--exclude', '**/withdrawnReleasesRemoval.test.ts', '--exclude', '**/textReplacementCommit378.test.ts', '--exclude', '**/agentFailureVisibility.test.ts','--exclude','**/messageVisibilityRule.test.ts', '--exclude', '**/groupAdminAs.test.ts','--exclude','**/archiveSocialIdentity.test.ts','--exclude','**/taskAgentQuietJoin.test.ts','--exclude','**/removeDevice.test.ts','--exclude','**/identityMemberLiveness.test.ts','--exclude','**/groupWebhooks420.test.ts','--exclude','**/groupRulesNotice1992.test.ts','--exclude','**/messageSearchKernel.test.ts','--exclude','**/attachmentSend4903.test.ts','--exclude','**/chatEventNumbers.test.ts','--exclude','**/messageCalls.test.ts','--exclude','**/chatChannels.test.ts','--exclude','**/presenceFanoutEverySecond.test.ts','--exclude','**/readPositionCappedAtHead.test.ts','--exclude','**/membershipCheckOnMembershipChanges.test.ts','--exclude','**/joinedSeqZeroBeforeTracking.test.ts','--exclude','**/presenceEventsCarryValues.test.ts','--exclude','**/threadReadNoWake.test.ts','--exclude','**/requestGroupJoinLineFirst.test.ts','--exclude','**/messageRowWakes.test.ts','--exclude','**/announcementLikeRoomNote.test.ts', '--exclude', '**/rosterEventSeats.test.ts','--exclude','**/topicReadsFollowGroup.test.ts','--exclude','**/stopLegacyAccountLog.test.ts','--exclude','**/listCallsSinglePath.test.ts','--exclude','**/listAttentionNextCalls.test.ts','--exclude','**/listRowReinstall.test.ts','--exclude','**/closeRemovedAgentDms.test.ts','--exclude','**/closeRemovedAgentDmsBackfill.test.ts','--exclude','**/oneChatWritePerMessage.test.ts','--exclude','**/conversationHideClearRemoved.test.ts','--exclude','**/messageAnnotations.test.ts','--exclude','**/friendAcceptGreeting.test.ts','--exclude','**/reservedIdentityHook.test.ts','--exclude','**/replyToCardIsAMessage.test.ts','--exclude','**/closeMessageRetraction.test.ts','--exclude','**/groupMounts.test.ts','--exclude','**/managedGroupJoinRequests.test.ts','--exclude','**/messageSearchAllChats.test.ts','--exclude','**/registeredAuditRedaction.test.ts','--exclude','**/serviceSignedDownload.test.ts','--exclude','**/workspaceSubfolders.test.ts','--exclude','**/deviceHostStateColumns.test.ts','--exclude','**/fileAvailability.test.ts','--exclude','**/fileTransferBudget.test.ts','--exclude','**/uploadReservationRelease.test.ts','--exclude','**/blobPlaceKeyRegistration.test.ts','--exclude','**/directUpload.test.ts','--exclude','**/storedKeyDeclare.test.ts','--exclude','**/directSameObject.test.ts','--exclude','**/largeFileIdleExpiry.test.ts','--exclude','**/fileTransferConcurrency.test.ts','--exclude','**/attachmentQuotaLockOrder359.test.ts','--exclude','**/topicSourceResources.test.ts','--exclude','**/projectFileRevisions.test.ts','--exclude','**/projectFilesPeer.test.ts','--exclude','**/projectImages.test.ts','--exclude','**/fileStorageClasses.test.ts','--exclude','**/fileBlobs.test.ts','--exclude','**/messageFileRefs.test.ts','--exclude','**/messageFileRefsConcurrency.test.ts','--exclude','**/accountErasureReferences.test.ts','--exclude','**/attachmentBytesAfterMessage.test.ts','--exclude','**/byteCollector.test.ts','--exclude','**/fileBlobGcKick.test.ts','--exclude','**/fileQuotaReadsOffLock.test.ts','--exclude','**/fileQuotaCounters.test.ts','--exclude','**/fileUploadParts.test.ts','--exclude','**/fileUploadRequest.test.ts','--exclude','**/goneConversationBytes.test.ts','--exclude','**/uploadCopyCleanup.test.ts','--exclude','**/workspaceRowsAfterQuota.test.ts','--exclude','**/svgSize5495.test.ts','--exclude','**/jsonUnicodeOpen.test.ts','--exclude','**/botSendDocument.test.ts','--exclude','**/topicSourceNotSystem.test.ts','--exclude','**/cronJobsAfterInstallLock.test.ts', '--exclude', '**/attachmentMessageBoundAnnotations.test.ts','--exclude','**/botSendDocumentRollback.test.ts','--exclude','**/botGetUpdatesWaitsRollback.test.ts','--exclude','**/accountBotsRollback.test.ts','--exclude','**/readRuleOneDoor.test.ts','--exclude','**/filesApiRollbackLocks.test.ts','--exclude','**/removeGroupSupportReplay.test.ts','--exclude','**/identityRemovalEndsAccess.test.ts', '--exclude', '**/friendshipExempt.test.ts','--exclude','**/systemNoticesServerWritten.test.ts','--exclude','**/agentLifecycleLineFirst.test.ts','--exclude','**/webhookRowsFirst.test.ts','--exclude','**/accountsByEmail.test.ts','--exclude','**/signUpProfileEmail.test.ts','--exclude','**/friendRequestsOwnRowsFirst.test.ts','--exclude','**/accountSessionCheck.test.ts','--exclude','**/installedCapabilities.test.ts','--exclude','**/clientVersion.test.ts','--exclude','**/agentWaitsRollback.test.ts','--exclude','**/resolveWhileBytesArrive.test.ts','--exclude','**/reportBlockIpRegion.test.ts','--exclude','**/removedAgentWaits.test.ts','--exclude','**/disabledAccountPresence.test.ts','--exclude','**/dropChannelConnectionsRollback.test.ts','--exclude','**/groupMemberLimitRelease.test.ts','--exclude','**/removeInviteLinkSwitch.test.ts','--exclude','**/requestRates.test.ts', '--exclude', '**/limitRefusalCodesRollback.test.ts', '--exclude', '**/agentGroupAvatarRollback.test.ts'])
} else {
  run(['--maxWorkers=1', ...args])
}
