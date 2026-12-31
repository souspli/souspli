# The relay event

Every other transport is a *pull*: someone hands you bytes, or you fetch a locator.
A relay is the one *push* — how a letter reaches someone who never asked for it,
which is what makes a forum possible. Souspli uses [Nostr](https://github.com/nostr-protocol/nips)
relays, unmodified.

**Principle:** a relay is untrusted for content. Whatever it sends goes through
[admission](../architecture/admission.md) and nothing else decides anything. A relay
adds reach, never authority.

> Provisional. The kind number and tag names are the project's own until something
> else has to read them. They are cheap to change now and expensive later.

## Event

Kind **3400** (NIP-01 regular range: stored by relays).

```jsonc
{
  "kind": 3400,
  "pubkey": "<poster's nostr x-only key>",
  "content": "<base64 bundle>",       // "" when this event is a pointer
  "tags": [
    ["t", "thing"],                   // discovery
    ["x", "<envelope hash>"],         // the letter's identity
    ["thing-type", "comment"],        // display hint — untrusted, like every type
    ["thing-group", "<forum root>"],  // which forum, if any
    ["thing-reply", "<hash>"],        // threading, when it is a reply
    ["thing-feed", "<feed id>"],      // which of a publisher's feeds, if it has several
    ["thing-fetch", "magnet:…"]       // only when content is a pointer,
    ["thing-title", "<one line>"]     // pointer only: what the poster says it is called
    ["thing-size", "<bytes>"]         // pointer only: what the poster says the bundle weighs
  ]
}
```

Tag names are deliberately namespaced rather than reusing `e` / `p` / `a`, which
have established meanings over *Nostr* ids. Letter hashes are a different namespace.

## Inline or pointer

- A bundle up to **32 KiB** travels whole in `content`. Comments, votes, vouches and
  most memos fit, so a forum works on relays alone with nobody seeding.
- A `passport-proof` or `ballot-vote` may be up to **160 KiB** inline: a set of six
  proofs is about 120 KB, and neither letter can fall back on a pointer without
  pointing at its sender. A reader drops an event that used this allowance and
  carries a letter of any other type.
- A larger letter is posted as a **pointer**: `content` is empty, `x` names the hash
  and `thing-fetch` carries a locator. Posting one requires the letter to be seeded
  first — a locator is only honest if something is serving it.
- A pointer may carry `thing-title`, so the offer it becomes can say what it is
  about before anyone fetches it. It is the *poster's* claim about bytes the reader
  has not seen: a reader sanitizes it like any title (one line, 80 characters, no
  control or bidi characters, no check marks), shows it as a claim, and replaces it
  with the letter's own title once the letter is held. A tag over 512 characters is
  ignored. An inline event has no use for the tag and a reader ignores it there.
- A pointer may carry `thing-size`: the bundle's size in bytes, as a decimal
  number with no leading zero. It is the poster's claim. A reader uses it to
  decide whether to fetch, and holds the transfer to it: a fetch started because
  the size was small is abandoned if the thing turns out bigger. A pointer
  without it is never fetched on the strength of its size.
- A sealed letter is posted differently: see below. It is always inline, never a
  pointer, so anything over the cap travels as a file.

## Sealed letters

A sealed letter hides its author and recipients. Posted the ordinary way, the event
would give back what the seal hides: the poster's key, the letter's type, its
envelope hash, and what it replies to. So it travels in an event that says as
little as possible:

```jsonc
{
  "kind": 3400,
  "pubkey": "<a key made for this one event, then discarded>",
  "content": "<base64 sealed bundle>",
  "tags": [
    ["t", "thing"],
    ["x", "<sha256 of the sealed bundle bytes>"],   // NOT an envelope hash
    ["thing-type", "sealed"]
  ]
}
```

- **The key is used once.** Two sealed letters from the same person can't be linked
  by their events.
- **`x` is the hash of the ciphertext.** Sealing draws fresh random keys every time,
  so this hash reveals nothing about the letter, and two copies of the same letter
  don't share it. A reader checks that the bytes hash to `x`, then admits them like
  any other bundle.
- **There are no other tags.** No type, forum or reply. A reader ignores any other
  tag on a `sealed` event.
- **It is never a pointer.** A magnet is served from the sender's address, which is
  exactly what this is meant to hide.

Every reader receives every sealed letter and tries to open it. This is the cost of
not listing recipients. A letter that isn't for the reader is dropped without a
trace: no row, no log entry, nothing in the feed. Nothing is recorded as "offered
by" for a sealed event, because its poster is nobody.

## Ballot votes

A [ballot vote](relations.md) is a public letter signed by a key that names nobody.
Posted the ordinary way, the event's `pubkey` would be the voter's relay key and
name them after all. So a vote travels like any inline letter, with two differences:

- **The event is signed by a key made for that one event**, then discarded. Posting
  the same vote twice gives two events that share no key.
- **It is never a pointer.** A magnet is served from the sender's address. A vote too
  large to carry inline is not posted; the allowance for proofs (above) is what
  makes room for one.

The tags are `t`, `x` (the envelope hash) and `thing-type: ballot-vote`. A reader
admits it like any other bundle.

## The relay's answer, and taking a post down

**Sent is not accepted.** After sending an event the client waits for the relay's
`["OK", <event id>, <accepted>, <message>]` and reports that, relay by relay:

| Outcome | Meaning |
|---|---|
| accepted | `OK` with `true`. A message starting `duplicate` means the relay already held it |
| refused | `OK` with `false`, with the relay's message. Or a `NOTICE` while an answer was awaited: a relay that cannot read what it was sent (too large for it) answers with a notice that names no event |
| no answer | Nothing within 6 seconds. The event was sent; whether the relay took it is unknown |
| not connected | Nothing was sent |

The relay's message is a stranger's text: it is cut to 200 characters, stripped of
control characters, and shown quoted, never acted on.

**Listing your own posts** is a one-off `REQ` with `kinds: [3400]` and `authors`
set to your relay key. Each event returned is checked to be really signed by that
key before it is listed. The list is what the relay chose to return.

**Taking one down** is [NIP-09](https://github.com/nostr-protocol/nips/blob/master/09.md):
a kind 5 event signed by your relay key, with one `["e", <event id>]` tag, sent to
that relay only. The project's relay removes the event if the same key posted it,
answers `OK` with `deleted: <n>`, and does not store or pass on the request. It
removes the relay's copy and nothing else: a reader who already received the letter
keeps it, and another relay keeps its own copy until asked too.

A sealed letter and a ballot vote are posted under a key made for the one event and
then discarded. Nothing can list them as yours, and nobody can sign a request to take
them down. That is the cost of their not being traceable to you.

## Who posted is not who wrote

Every Souspli identity has a Nostr key derived from the same secret, and every
letter it signs carries that key in `Author.ek` — *inside* the signature. That
binding answers "is the poster the author?":

| event `pubkey` vs the letter's `author.ek` | Meaning |
|---|---|
| equal | The author published this themselves. |
| letter declares no `ek` | Unbound — an older letter, or a client that does not bind. |
| different | Someone is relaying somebody else's letter. Legitimate and expected. |

A reader **must never render a relayer as the author.** Authorship comes from the
letter's signature and only from it. Who handed it over is recorded separately.

## Offers: the only fetch a stranger can propose

A pointer could make your machine download something because somebody else said so.
Therefore:

- **Nothing is fetched automatically.** A pointer becomes an *offer*: a row naming
  what is claimed to exist and where it would come from. No tracker is contacted and
  no byte pulled until a person presses **Fetch**. That press is the entire security
  boundary of this path — a retry loop, a thumbnail prefetch or a "fetch all" would
  remove it.
- **Except where the person subscribed** (see below), which moves the press to one
  decision about one author.
- An offer has **no author**. The event names a Nostr key; who signed the letter is
  inside an envelope that has not arrived. The honest line is "offered by `<key>`".
- `thing-type`, `thing-group` and `thing-reply` are hints about something nobody
  here has read. They are attacker-controlled.
- **What comes back must be what was advertised.** The reader admits the fetched
  bundle, compares its envelope hash with `x`, and stores it only on a match. A
  validly signed *other* letter is still refused.
- `file:` locators in an offer are refused outright: a stranger has no business
  naming paths on your disk.
- Offers are capped (500 by default, newest kept), since a relay can advertise
  forever.

An offer can be voted on and ranked like any letter — a vote points at a hash
whether or not you hold it.

## Subscriptions

Some authors only ever post pointers: an article's program alone is over the inline
cap. For them a reader may **subscribe** — consent, given once, to fetch that
author's pointers as they arrive. The bounds are what keep it consent rather than a
door:

- **The key is the author's own.** A subscription names an author's signing key. The
  relay key it follows is the `ek` that author bound inside one of their *public*
  letters you already hold — never a key an event claimed.
- **Only that key's pointers.** An event posted by any other key stays an offer.
- **Only that author's letters.** What arrives must match `x` (as for any offer)
  *and* be signed by the subscribed author; a validly signed letter by anyone else
  is refused and nothing is kept.
- **Only the chosen feeds.** A subscription may name `thing-feed` values; a pointer
  without one, or with another, stays an offer.
- **Bounded.** A per-subscription size cap (checked when the torrent's metadata
  names the size), an hourly cap, a few at once, and no automatic retry of a
  failure.
- `file:` and `bundle:` locators are never followed this way.

`thing-feed` is a hint the poster chose, like every `thing-*` tag. It decides only
which of a subscribed author's pointers to follow — never whether something is
admitted. A publisher with one feed can omit it.

A publisher learns who wants what the same way anyone learns anything privately: a
reader may send it a sealed memo (`subscribe <feeds>` / `unsubscribe`). That is a
convention between the two, not part of this event.

## A relay for it

Any NIP-01 relay that stores regular-range kinds will carry these events. The
project's own, [`relay/`](../../../relay/README.md), carries nothing else: it checks
the event's shape and signature, bounds size and rate, sends stored events oldest
first so a cursor-following reader never skips one, and never looks inside the
letter.

## Bounds

Relay input is as hostile as a bundle from a stranger: events are rate-limited per
relay (500 per 10 s), the inline size cap is enforced on the *encoded* length before
anything is decoded, and the ordinary bundle limits apply underneath.
