# Relations between letters

The [format](spec.md) defines one letter. Everything social — threads, forums,
votes, contracts, trust — is a **convention in `args`**: a letter names another
letter, or a key, in a field a reader's library knows to index.

These conventions are not part of the wire format, and a reader that ignores them
still verifies every letter correctly. They are what a second implementation needs
in order to show the same forum.

## The rule underneath all of them

**A reference is the author's claim.** Anyone may claim to reply to anything, tag
anything into any group, or name anyone as a signatory. The target's author never
consented. What is *proven* is only ever who signed the letter making the claim —
that comes from the envelope, never from `args`.

So a reader:

- takes **who said it** from the envelope (signature-proven);
- takes **what it is about** from `args` (a claim);
- never lets a claim grant anything by itself.

A letter's own program cannot even see the envelope (`getArgs()` withholds it), so a
program can never learn another letter's hash or its own author. When the app starts
a Comment, an Attestation or a Vote, *it* seeds the target hash into the draft.

## Letter → letter

Indexed by the reference library as `(from, rel, to)` where `to` is a 64-hex
**envelope hash**:

| `args` field | Used by | Meaning |
|---|---|---|
| `replyTo` | `comment` | This answers that. Threads are walked from these, with a visited-set and a depth cap — A replying to B while B replies to A is not corruption, it is Tuesday. |
| `attests` | `attestation` | This is a signed statement about that. |
| `votesOn` | `vote` | This is a vote on that. |
| `inGroup` | any type | This belongs to the forum whose **root** group letter is that. Also carried by `join-request` and by moderators' verdicts. |
| `about` | `share` | This passes that on, with the author's own note. Beside it the letter says what that one is called, is and weighs (`aboutTitle`, `aboutType`, `aboutSize` in bytes) and where to fetch it (`fetch`, a locator). All of it is the author's word. A reader never follows `fetch` because the share arrived, only on a press, and holds what arrives to the hash in `about`. |

`args` is replaced whole by every draft a program emits, and a program has usually
never heard of most of these fields — an article knows nothing about forums. So a
client must **keep the pointers it seeded** and lay them back over every emitted
draft, with its own value winning: the person pressed *Comment* on a particular
letter, or *Write a post* in a particular forum, and the program does not get to
drop or retarget that. The reference client records them with the draft
(`library/pins.ts`), together with `verdict`. A pointer the person *typed* into a
program is ordinary program state and stays editable.

### A comment that brings its letter along

A sealed `comment` may carry the letter it answers, so that one person can show
another a letter with a remark on it:

- an attachment named `enclosed.thing` holding that letter's bundle — as it is for
  a public letter, sealed again to the comment's recipient for a sealed one
  ([spec §7](spec.md), re-invitation); or
- `args.fetch`, a [locator](locators.md) where the letter can be fetched, when it
  is too large to enclose.

Both are the sender's word. A client must not admit the enclosure or follow the
locator until the reader asks, must admit it as it would any stranger's bytes, and
must refuse it unless its envelope hash equals `replyTo`.

### Votes

`vote` args: `{ votesOn: <hash>, dir: 1 | -1 | 0, why?: string }`.

- `dir` is exactly `+1`, `-1` or `0`. Anything else is not a vote: a weight a
  program could choose would let one key count for as much as it liked.
- `0` is a **withdrawal**. A signed vote cannot be unsaid, so taking one back is a
  later vote that says neither; it replaces the earlier one and counts for nothing.
  Clients that predate it ignore it as program data, and so keep counting the
  earlier vote.
- Per `(voter key, target)` only the **latest** vote counts. "Latest" is `created`
  descending, ties broken by local arrival order — `created` is a claim in whole
  seconds, and pressing ▲ then ▼ happens inside one.
- A vote is about a letter; a [vouch](#letter--key) is about a key. They are
  separate so that agreeing with someone never pulls them into your trust graph.

### Verdicts (moderation)

An `attestation` with `{ attests: <post>, inGroup: <forum root>, verdict: "hide" | "endorse" }`.

A reader honours it **only if** the *current roster it holds* for that forum names
the verdict's signer with role `moderator`. The `inGroup` check matters: without it,
a moderator of one group would moderate every group they touch. A hidden post is
folded, never dropped.

### Join requests

`join-request` args: `{ inGroup, calledMe, say }`. It admits nobody. It counts as
*pending* while its author is absent from the current roster, so it resolves itself
the moment the keeper publishes a roster naming them.

## Letter → key

| Type | `args` | Meaning |
|---|---|---|
| `vouch` | `{ about, aboutScheme, name, relation, note }` | The signer recognises the key `about`. Only a voucher's latest vouch per subject counts. |
| `group` | `{ name, purpose, members: [{ key, scheme, role, name }], notes }` | A roster. Being listed is the keeper's claim — **never a trust input**. |
| `contract` | `{ title, body, signers: [{ key, scheme, role, name }] }` | Expected signatories. Being named is not consent and not a signature. |

**How a key is written.** `key` and `about` are hex — 40 characters for an
Ethereum-style address, 64 for an x-only key — and a reader MUST treat an optional
`0x` prefix and any letter case as the same key: clients display addresses as
`0xD879…`, so that is what people paste into a roster. Anything else is program
data and is ignored. (The reference client once accepted bare lowercase hex only and
dropped the rest silently; a forum's keeper listed themselves as moderator and was
ignored by their own app.)

**Tribe.** A reader computes trust only by walking `vouch` edges *outward from its
own key*, to depth 2. Vouch counts are free to manufacture; a path from yourself is
not. Rosters, votes and inbound vouches never feed it.

## One document, many signatures

Co-signing needs no relation at all. The *document* is the **manifest**; an envelope
is one *signature* over it. N signatories are N envelopes with the same `man` hash,
each verified independently, none privileged. A reader groups them by manifest hash.

A co-signer must sign the stored manifest **byte for byte** and never re-encode it.
(The rejected alternative — a `sigs[]` array inside one envelope — would change the
envelope hash with each signature, so the document's identity would shift as it was
signed.)

## Versions

Defined by the format (§5.3: `path`, `seq`, `prev`); the convention on top is how a
chain starts. The first time a letter is amended, the new version takes
`path = <the original's envelope hash>`, `seq = 2`. Chain identity is therefore
collision-free and says where the line began, and any existing letter is amendable
after the fact.

A chain is `(author key, path)`. Amending someone else's letter therefore yields
*your* line rooted on theirs — never a new version of theirs. For groups and other
chained letters, readers resolve membership and content against the **latest**
version they hold.

## Credentials

Evidence a letter carries in `args`, which a reader may check and report beside the
signature. None of it is part of the format, and none of it changes whether a
letter is admitted. A verdict on it is the reader's own and is about **the data and
the author key**, never about which program the letter names.

**Passport reading** — type `passport`:

```
args: { dg1, sod, dg15?, aaResponse? }        base64 text
```

`dg1` and `sod` are EF.DG1 and EF.SOD as the chip returns them. The reader checks
ICAO 9303 passive authentication against state certificates it holds itself. When
`dg15` and `aaResponse` are present, the response must be the chip's Active
Authentication signature over

```
SHA-256("souspli-passport-bind-v1:" || author address)[0..8]
```

for an `eth-eip191` author. Present and wrong makes the whole reading invalid.

**Passport proof** — type `passport-proof`:

```
args: { format: "souspli-passport-proof/2", address, scope, subscope,
        claims: { minAge?, nationalityIn? },
        circuit: "outer_count_N", publicInputs: ["0x…"], proof (base64) }
```

One zkPassport UltraHonk proof from its recursive outer circuit, which verifies the
chain (`dsc`, `id_data`, `integrity`), the claims (`age`, `nationality`) and `bind`
inside itself. `N` is three plus the number of claims plus one. A reader verifies it
under **its own** key for that circuit, and checks that `N` is the one the stated
claims need, that the proof names a certificate registry root and a circuit registry
root it accepts, that the claims and `address` are exactly what the proof commits
to, and that `address` is the author.

Format `souspli-passport-proof/1` carries the same chain as separate proofs,
`proofs: [ { name, circuit, publicInputs, proof } ]`, each verified under the
reader's key for its circuit and checked to continue the last. It is about six times
the size, and still accepted.
`scope` and `subscope` are text; the proofs carry their hashes, and with them a
nullifier that is constant for one passport within one scope.

**A group that admits by proof** states, in its args:

```
requires: "passport age>=18 nationality=CAN,USA"
```

`passport`, then optionally `age>=N` and `nationality=` a comma-separated list, in
that order or either alone. Its members are the authors of valid `passport-proof`
letters with `inGroup` naming the group, `scope` equal to
`souspli:group:<root hash>`, an empty `subscope`, and claims at least as strong as
the rule. One nullifier is one member: the latest `created` wins, the lower envelope
hash breaking a tie. A reader that cannot parse `requires` MUST treat the group as
admitting nobody.

**A secret ballot** is three types:

| Type | args | Signed by |
|---|---|---|
| `ballot` | `question`, `options[]`, `requires` (as above), `witnesses[{key, scheme, name}]`, `quorum`, `closes` | its author |
| `ballot-vote` | `votesOn: <ballot>`, `choice` (an index), and a proof package as above | a one-time key, to which the proofs are bound |
| `ballot-close` | `attests: <ballot>`, `votes`: vote hashes, 64 hex each, sorted, concatenated | a witness |

A vote is valid when its proofs verify, meet `requires`, and carry the scope
`souspli:ballot:<ballot hash>`. A ballot is **closed** when at least `quorum` of its
named witnesses have published a `ballot-close` (each witness's latest counts).
Open, a reader counts every valid vote it holds; closed, only those that at least
`quorum` closings list. Either way one nullifier counts once, by the same
latest-then-lowest-hash rule. Closings from keys the ballot does not name are
ignored.
