# relay/ — relay.souspli.org

A small [Nostr](https://github.com/nostr-protocol/nips) relay for Souspli letters,
on Cloudflare Workers with one Durable Object. It is what makes a forum possible:
every other way a letter travels needs someone to hand it to you, and a relay is how
one reaches a person who never asked for it.

It is a **standalone package**, outside the repo's pnpm workspace, so deploying it
never installs the desktop app.

## What it is, and is not

- It carries **one kind of event** — a Souspli letter, [kind 3400](../docs/how/protocol/relay-event.md)
  — and the slice of NIP-01 that needs: `EVENT` / `REQ` / `CLOSE` in,
  `EVENT` / `EOSE` / `OK` / `CLOSED` / `NOTICE` out. NIP-11 at `GET /`.
- A key can **take down what it posted** ([NIP-09](https://github.com/nostr-protocol/nips/blob/master/09.md),
  a kind 5 event naming the event ids). The relay removes those of the named events
  that the same key posted, answers `OK` with `deleted: <n>`, and keeps nothing of
  the request: it is not stored and not passed to subscribers. A copy already
  delivered is the reader's; this only stops the relay handing the event to anyone
  who asks later. A sealed letter or a ballot vote was posted under a one-time key
  nobody holds, so nobody can take it down.
- It **adds reach, never authority.** It checks that an event is well-formed, is the
  kind it carries, and is really signed by the key it names. It does **not** look
  inside the letter: whether the bundle is any good is each reader's admission gate's
  business, and a relay that claimed to have checked would be inviting clients to
  trust it.
- It is **not where letters are kept.** It retains the newest `MAX_EVENTS`; a letter
  lives in its readers' libraries.

## Policy

| | |
|---|---|
| Kinds | 3400 is the only kind stored. Kind 5 (a deletion request) is acted on and discarded |
| Content | ≤ `MAX_CONTENT_BYTES` (45 KB: the app's 32 KiB inline cap, base64'd). Bigger letters are posted as a **pointer** (`thing-fetch`). Passport proof letters and ballot votes (`thing-type` `passport-proof`, `ballot-vote`) may be up to `MAX_PROOF_CONTENT_BYTES` (220 KB: 160 KiB, base64'd), because a set of proofs is about 120 KB and neither can travel as a pointer. |
| Required tags | `["t","thing"]` and `["x",<64 hex>]`: the envelope hash, or for a sealed letter the hash of its encrypted bytes. A bundle **or** a pointer |
| `created_at` | not more than an hour in the future (a far-future date would deafen readers that follow a cursor) |
| Rate | `EVENTS_PER_PUBKEY_PER_HOUR` (60) and `EVENTS_PER_IP_PER_HOUR` (120). A sealed letter is posted under a one-time key, so for those only the per-IP limit applies. |
| Blocking | `BLOCKED_PUBKEYS`, comma-separated hex keys, and whatever the operator has refused with [the commands below](#the-operators-commands) |
| Trust | `TRUSTED_PUBKEYS`, comma-separated hex keys exempt from the hourly limits and not counted against the address they post from — for a publishing bot the operator runs. Everything else (kind, size, signature, blocking) still applies. Empty by default. |
| Subscriptions | 4 per connection, 4 filters each; stored events are sent **oldest first**, newest `limit` (≤ 1000) |

The relay does not read letters or judge them as they arrive. A forum's moderators sign
verdicts that readers honour or not; the relay's job is to bound what it costs to be
offered junk. What the operator can do, after a report, is below.

All of the above are `vars` in `wrangler.jsonc` — change them in the Cloudflare
dashboard without a deploy.

## The operator's commands

Whoever runs the relay can take a letter down and refuse a key, which the
[terms of use](../docs/use/terms.md) say they may.

```bash
node scripts/admin.mjs key                      # once: makes the operator key
node scripts/admin.mjs remove <letter hash>...  # take letters down, for good
node scripts/admin.mjs refuse <letter hash>     # refuse the key that posted it, and remove all it posted
node scripts/admin.mjs refuse-key <relay key>
node scripts/admin.mjs allow <relay key>        # let a refused key post again
node scripts/admin.mjs restore <letter hash>    # let a removed letter be posted again
node scripts/admin.mjs list
```

A report sent from the phone app names the letter: `Letter: <hash>`.

**Setting up.** `key` writes a secret key to `~/.config/souspli/relay-admin.key` and
prints its public key. Put the public key in `ADMIN_PUBKEYS` in `wrangler.jsonc` and
deploy. A public key is safe to commit; the secret one never leaves your computer.
While `ADMIN_PUBKEYS` is empty, nobody can use these commands. `RELAY=https://…` aims
the script at another relay.

**What they do, and do not.**

- A removed letter is remembered by its hash (the `x` tag), so nobody can post it again,
  under any key. A signed letter stays valid for ever; without this, anyone holding a
  copy could put it back.
- Refusing a key removes everything it posted and turns away what it sends next. The key
  is the *relay key* an app posts with, which is not the address shown in the forum. The
  script finds it from the letter. Someone determined can make a new key: this stops a
  person, not an attacker, and the hourly limits are what bound the rest.
- Neither reaches a copy already delivered. That is a reader's, as with a deletion.
- The relay keeps the two lists and nothing about who asked or why.

**How it is asked.** A `POST` to the relay's address with
`Content-Type: application/nostr+json+rpc`, in the shape of
[NIP-86](https://github.com/nostr-protocol/nips/blob/master/86.md), authorised by a
[NIP-98](https://github.com/nostr-protocol/nips/blob/master/98.md) event: kind 27235,
signed within the last minute, naming this address, `POST`, and the SHA-256 of the body.
Methods: `banpubkey`, `allowpubkey`, `listbannedpubkeys`, and three of our own,
`banletter`, `allowletter`, `listbannedletters`. `allowpubkey` here lifts a ban; there
is no allow-list.

## What it learns about people

A relay necessarily sees the address of whoever connects, and what they subscribe to
and post. This one is built to keep as little of that as it can:

- The address is used **only** to rate-limit. It is hashed together with the current
  hour, kept for at most two hours, and **never stored next to an event**: the relay
  does not record who posted from where.
- Request logging (`observability`) is **off** in `wrangler.jsonc`, on purpose.
- Events are stored exactly as signed — the seven NIP-01 fields, nothing added.

Cloudflare itself, as the host, sees connections. The app says all of this to a
person before they add the relay.

## Develop and test

```bash
cd relay
npm ci
npm test                  # the pure core: what an event is, the policy, filters
npm run test:integration  # the REAL Worker + Durable Object in workerd, over WebSockets
npm run dev               # ws://127.0.0.1:8787
```

The whole app against it, two real instances and a letter moving between them:

```bash
npm run dev -- --port 8797            # in relay/
pnpm world relay --from alan --to grace --relay ws://127.0.0.1:8797   # in the repo root
```

## Deploy

**Once, from the Cloudflare dashboard** (the same way the site is deployed — no
credentials leave your browser):

1. **Workers & Pages → Create → Workers → Import a repository** → `souspli/souspli`.
2. Name the Worker **`souspli-relay`** — the `name` in `wrangler.jsonc`. (A different
   name works, but the dashboard will warn until the two agree, and offers a PR to
   sync them.)
3. Build settings:

   | | |
   |---|---|
   | Production branch | **`master`** (Cloudflare's default is `main`) |
   | Root directory | `relay` (no leading slash) |
   | Build command | *(empty)* |
   | Deploy command | `npx wrangler deploy` *(the default)* |
   | Non-production branch deploy command | `npx wrangler versions upload` *(the default)* |
   | Build variable | `SKIP_DEPENDENCY_INSTALL` = `1` |

   **The variable matters.** This package is npm, but it lives in a repository whose
   root is a **pnpm** project, so Cloudflare's automatic step runs `pnpm install`
   here, walks up to the root `pnpm-workspace.yaml` — which pnpm 11 uses for
   settings only — and fails with *"packages field missing or empty"*. It also
   guarantees the desktop app's dependencies are never installed to deploy a relay.

   With the automatic install off, the package installs its own: `wrangler.jsonc`
   runs `scripts/ensure-deps.mjs` before bundling, which does `npm ci --omit=dev` if
   `@noble/*` are missing and nothing otherwise. So **both** default commands work
   as they are — you do not have to remember `npm ci` in two fields.

   **The production branch matters too.** If it is left at `main`, every build of
   `master` is treated as a preview and runs `wrangler versions upload`, which can
   upload a version but **cannot create the Durable Object** — migrations are only
   applied by `wrangler deploy`. The log line to look for is
   `Executing user deploy command:` — it should say `npx wrangler deploy`.
4. Save and deploy. The first deploy creates the Durable Object (migration `v1`) and,
   because `wrangler.jsonc` declares `relay.souspli.org` as a custom domain on a zone
   this account already holds, the DNS record and certificate too.

The directory must exist on the branch Cloudflare builds (`master`): *"root directory
not found"* means it is building a commit from before `relay/` was merged.

After that every push to `master` that touches `relay/` redeploys it.

**Or from a terminal:** `npx wrangler login`, then `npm run deploy`.

**Check it:**

```bash
curl -s -H 'Accept: application/nostr+json' https://relay.souspli.org/
pnpm world relay --from alan --to grace --relay wss://relay.souspli.org
```

The first prints the relay's description. Under `limitation` it gives both content limits
as this deployment has them: `max_content_length`, and `max_content_length_by_thing_type`
for the letter types that get more room. The second is not a NIP-11 field.

### A second relay, for news

`wrangler.jsonc` also declares an environment, `news`: the same code as a separate
Worker (`souspli-relay-news`) with its own Durable Object, storage and limits. It is
the relay a publishing bot such as [newsread](https://github.com/gearcat0/newsread)
announces articles on and reads sealed subscribe letters from, so a news burst never
competes with forum traffic on `relay.souspli.org`.

Readers add `wss://news-relay.souspli.org`. `TRUSTED_PUBKEYS` there is
newsread's relay key, `4820a36f9661a616…`.

1. To run it elsewhere, change the route in `env.news` to the domain readers
   should add.
2. Set `TRUSTED_PUBKEYS` to the bot's relay key — `newsread relays` prints it.
   Keep it in `wrangler.jsonc`: a value passed with `--var` is gone after the
   next deploy without it.
3. `npm run deploy -- --env news` (or a second dashboard Worker with
   `npx wrangler deploy --env news` as its deploy command).

```bash
npm run dev -- --env news --port 8797   # locally
```

Durable Objects with SQLite storage are available on the Workers **free** plan; at
this project's scale the relay should cost nothing. Hibernating WebSockets mean idle
connections do not keep the object in memory.
