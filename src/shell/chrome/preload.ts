import { contextBridge, ipcRenderer } from 'electron'

// ── Shell chrome preload ─────────────────────────────────────────────────────
// The TRUSTED chrome renderer's bridge to the shell main. This is NOT the cage
// preload (src/preload/index.ts) — that one is the untrusted thing's surface.
// The chrome draws the feed, omnibar, per-thing trust header, and confirm
// dialogs; every trust signal and every human-confirmation decision lives here,
// in pixels the thing cannot reach.

export interface DownloadRow {
  id: string
  magnet: string
  infoHash: string
  name: string
  state: string
  bytes: number
  downloaded: number
  progress: number
  downloadSpeed: number
  peersConnected: number
  peersDiscovered: number
  silentSources: string[]
  error: string | null
  startedAt: number
}
export interface TransferState {
  downloads: DownloadRow[]
  sharing: { envelopeHash: string; magnet: string; peers: number; bytes: number; type?: string }[]
}

const shell = {
  identity: (): Promise<{ address: string; nostrPubkey: string; keyStorage: 'os' | 'software' }> =>
    ipcRenderer.invoke('shell:identity'),
  feed: (query?: unknown): Promise<unknown[]> => ipcRenderer.invoke('shell:feed', query ?? {}),
  /** A page of the feed, with the count of everything the query matches. */
  feedPage: (query?: unknown): Promise<{ rows: unknown[]; total: number }> => ipcRenderer.invoke('shell:feed-page', query ?? {}),
  ingest: (base64: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:ingest', base64),
  fetch: (locator: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:fetch', locator),
  /** Author a thing: HTML program (+ optional attachments) → signed .thing,
   *  ingested locally and offered for Save. */
  compose: (input: {
    programBase64: string
    type: string
    attachments?: { name: string; base64: string; mime?: string }[]
  }): Promise<{ outcome: Record<string, unknown>; path: string | null }> => ipcRenderer.invoke('shell:compose', input),
  open: (envelopeHash: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:open', envelopeHash),
  close: (): Promise<void> => ipcRenderer.invoke('shell:close'),
  /** Switch the open thing's view/edit mode; main answers the applied mode. */
  setMode: (mode: 'view' | 'edit'): Promise<'view' | 'edit'> => ipcRenderer.invoke('shell:set-mode', mode),
  /** Main pushes the authoritative mode, whether an unpublished-draft preview
   *  is mounted, and whether a draft exists to publish (set on open, on every
   *  switch, and whenever the draft/preview state changes). */
  onModeChanged: (cb: (p: { mode: 'view' | 'edit'; preview: boolean; publishable: boolean }) => void): void => {
    ipcRenderer.on(
      'shell:mode-changed',
      (_e, p: { mode: 'view' | 'edit'; preview: boolean; publishable: boolean }) => cb(p)
    )
  },
  /** Raise the publish confirm for the open thing's LATEST streamed draft —
   *  exactly what the preview shows. The human decides in the confirm modal. */
  publishDraft: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:publish'),
  /** Copy a thing: a new instance, same program/args, signed by this identity. */
  copyThing: (envelopeHash: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:copy', envelopeHash),
  /** Start an attestation about a thing, and read the ones pointing at it. */
  /** Everyone whose things you hold, and YOUR name for them. Local only. */
  people: (): Promise<
    { authorScheme: string; authorKey: string; name: string | null; selfName: string | null; note: string; things: number; lastSeen: number; sealable: boolean }[]
  > => ipcRenderer.invoke('shell:people'),
  setPetname: (p: { scheme: string; key: string; name: string; note?: string }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('shell:set-petname', p),
  /** The organizer: every letter with its size, folder and tags; your
   *  folders and tags; and one door for filing, tagging, marking and deleting
   *  many at once. All local, none of it ever part of a letter. */
  organizerRows: (): Promise<unknown[]> => ipcRenderer.invoke('shell:organizer-rows'),
  folders: (): Promise<{ id: number; parentId: number | null; name: string; createdAt: number }[]> =>
    ipcRenderer.invoke('shell:folders'),
  tags: (): Promise<{ tag: string; things: number }[]> => ipcRenderer.invoke('shell:tags'),
  /** Send a letter you hold, with a comment, sealed to one person: what it
   *  would do, doing it, and (on the other side) opening what came along. */
  forwardPlan: (envelopeHash: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forward-plan', envelopeHash),
  sendWithComment: (p: { hash: string; to: string; comment: string; expectMode: string }): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:send-with-comment', p),
  /** Open the letter this one passes on, fetching it first if it is not here. */
  openAbout: (envelopeHash: string): Promise<{ open?: string; fetching?: boolean; error?: string }> => ipcRenderer.invoke('shell:open-about', envelopeHash),
  /** Start a note about a letter you hold, to pass it on. */
  newShare: (targetHash: string): Promise<{ id?: string; error?: string }> => ipcRenderer.invoke('shell:new-share', targetHash),
  openEnclosed: (envelopeHash: string): Promise<{ open?: string; fetching?: boolean; error?: string }> =>
    ipcRenderer.invoke('shell:open-enclosed', envelopeHash),
  /** Your filing rules: what arriving letters are filed and tagged by. */
  rules: (): Promise<unknown[]> => ipcRenderer.invoke('shell:rules'),
  /** Show the right-click menu for these letters and say which item was
   *  chosen. The menu is native and its words are main's. */
  thingMenu: (hashes: string[]): Promise<{ action: string | null }> => ipcRenderer.invoke('shell:thing-menu', hashes),
  /** The right-click menu on a folder in the feed, and what every folder holds. */
  folderMenu: (id: number): Promise<{ action: string | null }> => ipcRenderer.invoke('shell:folder-menu', id),
  folderCounts: (): Promise<{ folderId: number | null; total: number; unread: number }[]> => ipcRenderer.invoke('shell:folder-counts'),
  /** The People grid: one row per key, and the right-click menu on a row. */
  peopleRows: (): Promise<unknown[]> => ipcRenderer.invoke('shell:people-rows'),
  personMenu: (scheme: string, key: string): Promise<{ action: string | null }> => ipcRenderer.invoke('shell:person-menu', scheme, key),
  filing: (op: Record<string, unknown>): Promise<{ ok: boolean; error?: string; changed?: number; folder?: unknown }> =>
    ipcRenderer.invoke('shell:filing', op),
  onOpenPeople: (cb: () => void): void => {
    ipcRenderer.on('shell:open-people', () => cb())
  },
  newAttestation: (targetHash: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:new-attestation', targetHash),
  attestations: (targetHash: string): Promise<{ count: number; rows: unknown[]; fromTribe: number }> =>
    ipcRenderer.invoke('shell:attestations', targetHash),
  /** Add your signature to a document somebody else signed, and read who has
   *  signed one. The document is the MANIFEST, so it is keyed by manifest hash. */
  cosign: (envelopeHash: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:cosign', envelopeHash),
  document: (manifestHash: string): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:document', manifestHash),
  /** Start a vouch for a KEY (the shell seeds the subject, as with comments),
   *  and read who vouches for one. */
  newVouch: (scheme: string, key: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:new-vouch', scheme, key),
  vouchesFor: (
    scheme: string,
    key: string
  ): Promise<{
    rows: { voucherScheme: string; voucherKey: string; name: string; relation: string; petname: string | null; hops: number | null }[]
    count: number
    fromTribe: number
    hops: number | null
  }> => ipcRenderer.invoke('shell:vouches-for', scheme, key),
  /** Save a thing to a .thing file the human picks — the ORIGINAL admitted
   *  bytes, so it stays signed by its author and keeps its envelope hash. */
  exportThing: (envelopeHash: string): Promise<{ path: string | null; error?: string }> =>
    ipcRenderer.invoke('shell:export', envelopeHash),
  /** The same bytes as exportThing, base64 for the clipboard — what the Ingest
   *  box's paste path takes, so a thing can move machines with no network. */
  exportBase64: (envelopeHash: string): Promise<{ base64?: string; bytes?: number; error?: string }> =>
    ipcRenderer.invoke('shell:export-base64', envelopeHash),
  /** Start/stop serving a thing to peers over BitTorrent, and what is being
   *  served right now (live peer counts). */
  onOpenSharing: (cb: () => void): void => {
    ipcRenderer.on('shell:open-sharing', () => cb())
  },
  /** Start a NEW VERSION of a thing, read a chain's history, and ask which
   *  groups currently list a key. */
  amend: (envelopeHash: string): Promise<{ id?: string; error?: string; seq?: number }> =>
    ipcRenderer.invoke('shell:amend', envelopeHash),
  history: (authorKey: string, path: string): Promise<Record<string, unknown>[]> =>
    ipcRenderer.invoke('shell:history', authorKey, path),
  groupsListing: (scheme: string, key: string): Promise<{ envelopeHash: string; name: string; petname: string | null }[]> =>
    ipcRenderer.invoke('shell:groups-listing', scheme, key),
  /** Everything this shell is doing on the network: what it is fetching, and
   *  what it is serving. Pushed while anything is in flight, so a long transfer
   *  is watched rather than sampled. */
  transfers: (): Promise<TransferState> => ipcRenderer.invoke('shell:transfers'),
  cancelTransfer: (id: string): Promise<{ cancelled: boolean }> => ipcRenderer.invoke('shell:transfer-cancel', id),
  onTransfers: (cb: (s: TransferState) => void): void => {
    ipcRenderer.on('shell:transfers', (_e, s: TransferState) => cb(s))
  },
  seedStart: (envelopeHash: string): Promise<{ magnet?: string; error?: string }> =>
    ipcRenderer.invoke('shell:seed-start', envelopeHash),
  seedStop: (envelopeHash: string): Promise<{ stopped: boolean }> =>
    ipcRenderer.invoke('shell:seed-stop', envelopeHash),
  seedStatus: (): Promise<{ envelopeHash: string; magnet: string; peers: number; bytes: number; type: string }[]> =>
    ipcRenderer.invoke('shell:seed-status'),
  /** Things a relay says exist that you do not hold, and the press that
   *  fetches one. Nothing in the shell follows a pointer on its own. */
  offers: (inGroup?: string): Promise<Record<string, unknown>[]> => ipcRenderer.invoke('shell:offers', inGroup),
  /** Consent to fetch an author's pointers as they arrive. feeds null = all. */
  subscribe: (scheme: string, key: string, feeds: string[] | null): Promise<{ ok?: boolean; error?: string; feeds?: string[] | null }> =>
    ipcRenderer.invoke('shell:subscribe', scheme, key, feeds),
  unsubscribe: (scheme: string, key: string): Promise<{ ok?: boolean; error?: string }> => ipcRenderer.invoke('shell:unsubscribe', scheme, key),
  subscriptions: (): Promise<
    { authorScheme: string; authorKey: string; ek: string; feeds: string[] | null; maxBytes: number; perHour: number; createdAt: number; feedsOffered: string[] }[]
  > => ipcRenderer.invoke('shell:subscriptions'),
  /** For the Subscribe dialog: the author's relay key, the feeds it has offered, and any subscription. */
  subscriptionOptions: (
    scheme: string,
    key: string
  ): Promise<{ ek: string | null; feedsOffered: string[]; subscription: { feeds: string[] | null } | null; error?: string }> =>
    ipcRenderer.invoke('shell:subscription-options', scheme, key),
  fetchOffer: (envelopeHash: string): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:fetch-offer', envelopeHash),
  /** Votes. A vote is about a THING; saying you know a KEY is a vouch, and
   *  the shell keeps them apart because it walks vouch edges to build your
   *  tribe. Casting one signs immediately — the click was the intent. */
  vote: (envelopeHash: string, dir: 1 | -1 | 0): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:vote', envelopeHash, dir),
  votes: (envelopeHash: string): Promise<Record<string, number>> =>
    ipcRenderer.invoke('shell:votes', envelopeHash),
  /** The whole conversation under a thing, each entry with parent and depth. */
  thread: (envelopeHash: string): Promise<{ rows: Record<string, unknown>[]; count: number }> =>
    ipcRenderer.invoke('shell:thread', envelopeHash),
  /** Forums: a forum is a group, so these read the groups you already hold. */
  forums: (): Promise<Record<string, unknown>[]> => ipcRenderer.invoke('shell:forums'),
  forum: (rootHash: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum', rootHash),
  forumListing: (rootHash: string): Promise<{ rows: Record<string, unknown>[]; tribeEmpty: boolean }> =>
    ipcRenderer.invoke('shell:forum-listing', rootHash),
  newForumPost: (rootHash: string, starterKey?: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:forum-post', rootHash, starterKey),
  requestJoin: (rootHash: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:request-join', rootHash),
  newGatedGroup: (rule: string): Promise<{ id?: string; error?: string }> => ipcRenderer.invoke('shell:new-gated-group', rule),
  ballot: (hash: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:ballot', hash),
  ballotCast: (hash: string, choice: number, packageText: string): Promise<{ envelopeHash?: string; error?: string }> =>
    ipcRenderer.invoke('shell:ballot-cast', hash, choice, packageText),
  /** The same from a passport reading: the proofs are made here first. */
  ballotCastReading: (hash: string, choice: number, readingText: string): Promise<{ envelopeHash?: string; error?: string }> =>
    ipcRenderer.invoke('shell:ballot-cast-reading', hash, choice, readingText),
  /** Start the proof letter that joins a gated forum, proofs made from a passport reading. */
  joinWithReading: (rootHash: string, readingText: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:join-with-reading', rootHash, readingText),
  /** The Passport letters in the library a proof can be made from. A dialog passes one back as `letter:<hash>` where it would pass a reading file's text. */
  passportLetters: (): Promise<{ envelopeHash: string; authorKey: string; mine: boolean; petname: string | null; receivedAt: number; checked: string; holder: string | null; issuingState: string | null; documentNumber: string | null; expired: boolean | null }[]> => ipcRenderer.invoke('shell:passport-letters'),
  /** While proofs are being made: how many are done, of how many. One listener at a time. */
  onProveProgress: (cb: ((p: { done: number; total: number; name: string }) => void) | null): void => {
    ipcRenderer.removeAllListeners('shell:prove-progress')
    if (cb) ipcRenderer.on('shell:prove-progress', (_e, p) => cb(p))
  },
  ballotClose: (hash: string): Promise<{ envelopeHash?: string; listed?: number; error?: string }> => ipcRenderer.invoke('shell:ballot-close', hash),
  newVerdict: (targetHash: string, rootHash: string, verdict: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:new-verdict', targetHash, rootHash, verdict),
  onOpenOrganizer: (cb: () => void): void => {
    ipcRenderer.on('shell:open-organizer', () => cb())
  },
  onOpenForums: (cb: () => void): void => {
    ipcRenderer.on('shell:open-forums', () => cb())
  },
  /** Relays: a way for a thing to reach someone who never asked for it.
   *  Nothing is connected to and nothing is posted unless the human says so. */
  relays: (): Promise<{
    relays: { url: string; state: string; error: string | null; received: number; refused: number }[]
    since: number
  }> => ipcRenderer.invoke('shell:relays'),
  addRelay: (url: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:relay-add', url),
  /** The project's suggested relay and welcome forum: what is on offer, and
   *  the one call that acts on the human's yes. Never invoked on load. */
  community: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:community'),
  joinCommunity: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:community-join'),
  removeRelay: (url: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:relay-remove', url),
  postToRelays: (envelopeHash: string): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:relay-post', envelopeHash),
  /** What each connected relay lists as posted under your relay key. */
  relayMine: (): Promise<{
    relays: {
      url: string
      error: string | null
      posts: { eventId: string; envelopeHash: string; type: string; title: string | null; held: boolean; created: number; pointer: boolean; bytes: number }[]
    }[]
  }> => ipcRenderer.invoke('shell:relay-mine'),
  /** Ask one relay to take down an event you posted there. */
  relayRemovePost: (url: string, eventId: string): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:relay-remove-post', url, eventId),
  /** Who OFFERED us a thing on a relay — never who authored it. */
  relayArrivals: (
    envelopeHash: string
  ): Promise<{ relayUrl: string; poster: string; selfPosted: boolean; at: number }[]> =>
    ipcRenderer.invoke('shell:relay-arrivals', envelopeHash),
  onOpenRelays: (cb: () => void): void => {
    ipcRenderer.on('shell:open-relays', () => cb())
  },
  /** Delete a thing from the library (index row + blob GC + seed removal). */
  deleteThing: (envelopeHash: string): Promise<{ deleted: boolean }> => ipcRenderer.invoke('shell:delete', envelopeHash),
  /** Announce a chrome modal overlay opening (+1) / closing (-1) so main can
   *  hide the cage views, which would otherwise overpaint the modal. */
  overlay: (delta: 1 | -1): void => {
    ipcRenderer.send('shell:overlay', delta)
  },
  /** Derive the first accounts of a BIP-39 phrase (addresses only). */
  accountAccounts: (mnemonic: string, count?: number): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:account-accounts', mnemonic, count),
  /** Replace the identity from a phrase+index or a raw private key. Restarts
   *  the app on success (unless suppressed for tests). */
  accountImport: (input: { mnemonic: string; index: number } | { privkeyHex: string }): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:account-import', input),
  /** A fresh 12-word phrase + its account-0 address; main retains nothing. */
  accountGenerate: (): Promise<{ mnemonic: string; address: string }> => ipcRenderer.invoke('shell:account-generate'),
  /** The current private key — human-confirmed backup flow only. */
  accountExport: (): Promise<{ privkeyHex: string }> => ipcRenderer.invoke('shell:account-export'),
  /** Types the user can make something of: built-in starters + programs
   *  already in the library. */
  knownTypes: (): Promise<unknown[]> => ipcRenderer.invoke('shell:known-types'),
  /** Local, unsigned drafts (newest edit first). */
  drafts: (): Promise<unknown[]> => ipcRenderer.invoke('shell:drafts'),
  /** Start a draft of a known type; returns its id. With `recipients`
   *  (encryption keys) it is a private letter, sealed to them when published. */
  newDraft: (key: string, args?: unknown, recipients?: string[]): Promise<{ id?: string; type?: string; error?: string }> =>
    ipcRenderer.invoke('shell:new-draft', key, args, recipients),
  /** Turn what was typed in the To box (an address, npub or key) into a key. */
  resolveRecipient: (input: string): Promise<{ ek: string; label: string; npub: string; known: boolean } | { error: string }> =>
    ipcRenderer.invoke('shell:resolve-recipient', input),
  /** Start a reply to a private letter, sealed to its author. */
  newPrivateReply: (targetHash: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:new-private-reply', targetHash),
  /** Start a comment on a thing; the shell seeds the target into its args. */
  newComment: (targetHash: string): Promise<{ id?: string; error?: string }> =>
    ipcRenderer.invoke('shell:new-comment', targetHash),
  /** Things in this library claiming to reply to a hash. */
  replies: (targetHash: string): Promise<{ count: number; rows: Record<string, unknown>[] }> =>
    ipcRenderer.invoke('shell:replies', targetHash),
  deleteDraft: (id: string): Promise<{ deleted: boolean }> => ipcRenderer.invoke('shell:delete-draft', id),
  /** Main opened a thing on its own initiative (a double-clicked file, the
   *  first-run welcome); the chrome follows so its header matches the mount. */
  onOpenedThing: (cb: (p: { envelopeHash: string }) => void): void => {
    ipcRenderer.on('shell:opened-thing', (_e, p: { envelopeHash: string }) => cb(p))
  },
  /** The same, for an open that happened before the chrome was listening. */
  pendingOpen: (): Promise<string | null> => ipcRenderer.invoke('shell:pending-open'),
  /** Main pushes the outcome of a .thing opened from the desktop. */
  onFileOpened: (cb: (r: Record<string, unknown>) => void): void => {
    ipcRenderer.on('shell:file-opened', (_e, r) => cb(r))
  },
  /** Main pushes this when the File menu's Account & Keys… is chosen. */
  onOpenAccount: (cb: () => void): void => {
    ipcRenderer.on('shell:open-account', () => cb())
  },
  /** Main pushes this after the feed changes (e.g. an ingest). */
  // The API's settings (main.ts). The API itself cannot reach these.
  apiState: (): Promise<unknown> => ipcRenderer.invoke('shell:api-state'),
  apiSet: (change: unknown): Promise<unknown> => ipcRenderer.invoke('shell:api-set', change),
  apiKeyAdd: (name: string, line: string): Promise<unknown> => ipcRenderer.invoke('shell:api-key-add', name, line),
  apiKeyRemove: (fingerprint: string): Promise<unknown> => ipcRenderer.invoke('shell:api-key-remove', fingerprint),
  apiKeyPermissions: (fingerprint: string, permissions: string[]): Promise<unknown> => ipcRenderer.invoke('shell:api-key-permissions', fingerprint, permissions),
  apiKeyClearance: (fingerprint: string, clearance: unknown): Promise<unknown> => ipcRenderer.invoke('shell:api-key-clearance', fingerprint, clearance),
  storage: (): Promise<unknown> => ipcRenderer.invoke('shell:storage'),
  classify: (hashes: string[], marking: unknown): Promise<unknown> => ipcRenderer.invoke('shell:classify', hashes, marking),
  apiNewCertificate: (): Promise<unknown> => ipcRenderer.invoke('shell:api-new-certificate'),
  onApiChanged: (cb: () => void): (() => void) => {
    const fn = (): void => cb()
    ipcRenderer.on('shell:api-changed', fn)
    return () => ipcRenderer.removeListener('shell:api-changed', fn)
  },
  onFeedChanged: (cb: () => void): void => {
    ipcRenderer.on('shell:feed-changed', () => cb())
  },
  /** Main pushes a publish request here; the human decides in chrome. */
  onConfirmRequest: (cb: (req: { id: number; kind: string; summary: Record<string, unknown> }) => void): void => {
    ipcRenderer.on('shell:confirm-request', (_e, req) => cb(req))
  },
  respondConfirm: (id: number, approved: boolean, opts?: { sendToRelays?: boolean; postToForum?: boolean }): void => {
    ipcRenderer.send('shell:confirm-response', id, approved, opts ?? {})
  },
  /** Main pushes the outcome of an approved publish (admission summary). */
  onPublishResult: (cb: (outcome: Record<string, unknown>) => void): void => {
    ipcRenderer.on('shell:publish-result', (_e, outcome) => cb(outcome))
  },
  // ── The community forum, HN-style (one yes to join; see joinForum in main) ──
  forumState: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-state'),
  forumJoin: (name: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-join', name),
  forumInvited: (invitation: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-invited', invitation),
  forumJoinInvited: (name: string, invited: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-join-invited', name, invited),
  forumSwitch: (root: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-switch', root),
  forumLeave: (root: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-leave', root),
  forumsKnown: (): Promise<Record<string, unknown>[]> => ipcRenderer.invoke('shell:forums-known'),
  /** How big a post in a joined forum may be and still be fetched without a press. Read it by passing nothing; 0 is never. */
  forumAutoFetch: (bytes?: number): Promise<{ bytes: number; most: number }> => ipcRenderer.invoke('shell:forum-auto-fetch', bytes),
  forumEnter: (root: string, name?: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-enter', root, name),
  forumRetire: (root: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-retire', root),
  forumName: (name: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-name', name),
  forumFront: (sort: 'top' | 'new'): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-front', sort),
  forumItem: (envelopeHash: string): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:forum-item', envelopeHash),
  forumSubmit: (input: Record<string, unknown>): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('shell:forum-submit', input),
  forumOpenLink: (envelopeHash: string): Promise<boolean> => ipcRenderer.invoke('shell:forum-open-link', envelopeHash),
  // ── Updates: every network step is a human's yes (src/shell/update) ────────
  updateStatus: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:update-status'),
  updateCheck: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:update-check'),
  updateSetPref: (p: 'on' | 'off'): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:update-set-pref', p),
  updateDownload: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('shell:update-download'),
  updateInstall: (): Promise<boolean> => ipcRenderer.invoke('shell:update-install'),
  updateInstallPlan: (): Promise<{ others: (string | null)[] }> => ipcRenderer.invoke('shell:update-install-plan'),
  updateOpenRelease: (): Promise<boolean> => ipcRenderer.invoke('shell:update-open-release'),
  /** Main pushes the update state as it changes (found, progress, ready). */
  onUpdateState: (cb: (s: Record<string, unknown>) => void): void => {
    ipcRenderer.on('shell:update-state', (_e, s) => cb(s))
  },
  /** Help → Check for updates… */
  onOpenUpdates: (cb: () => void): void => {
    ipcRenderer.on('shell:open-updates', () => cb())
  }
}

contextBridge.exposeInMainWorld('shell', Object.freeze(shell))
