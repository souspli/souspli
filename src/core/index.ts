import { createBlocking } from './blocking.js'
import { createCommunity } from './community.js'
import { type CoreContext, type CoreDeps } from './deps.js'
import { createForum } from './forum.js'
import { createIngest } from './ingest.js'
import { createIntake } from './intake.js'
import { createJoined } from './joined.js'
import { createMe } from './me.js'
import { createMembers } from './members.js'
import { createPosting } from './posting.js'
import { createReporting } from './report.js'

export { HEX64, type CoreDeps, type CoreEvent } from './deps.js'
export { summarize } from './ingest.js'

export type Core = ReturnType<typeof createCore>

/** Everything Souspli does that does not depend on where it runs (deps.ts). */
export function createCore(deps: CoreDeps) {
  function notifyFeedChanged(): void {
    members.forgetGates()
    deps.changed()
  }
  const d: CoreContext = { ...deps, notifyFeedChanged }
  const me = createMe(d)
  const members = createMembers(d, me)
  const ingest = createIngest(d, members)
  const posting = createPosting(d, members)
  const intake = createIntake(d, ingest)
  const community = createCommunity(d, ingest, intake)
  const blocking = createBlocking(d, me)
  const forum = createForum(d, me, members)
  const joined = createJoined(d, me, members, ingest, posting, community, forum, blocking)
  const reporting = createReporting(d, posting)
  return { notifyFeedChanged, ...me, ...members, ...ingest, ...posting, ...intake, ...community, ...forum, ...blocking, ...joined, ...reporting }
}
