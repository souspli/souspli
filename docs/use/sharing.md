# Sharing a letter

A letter is a file. Any way of moving a file moves a letter, and none of them can
alter it: whoever receives it re-verifies everything.

Open a letter and press **Share…**. There are four ways out, in increasing order of
how much they reveal.

## 1. Save as file

**Save as file…** writes a `.thing` file — an exact, byte-for-byte copy of the
bundle as you hold it. Email it, put it on a USB stick, attach it to a chat. It
keeps its author, its signature and its hash wherever it lands; saving someone
else's letter does not re-sign it as yours.

*Reveals:* nothing, to anyone, beyond whatever channel you send the file through.

## 2. Copy bundle

**Copy bundle** puts the same bytes on your clipboard as text, for pasting into
someone's **Ingest** box. Practical for small letters — a comment, a vote, a memo.

*Reveals:* nothing beyond the channel you paste into.

## 3. Seed over BitTorrent

**Seed over BitTorrent** serves the letter from your machine and gives you a
`magnet:` link. Anyone who pastes that link into Ingest downloads it from you, or
from anyone else seeding it. This is how large letters travel — an article with
video, a photo set.

- Nothing is seeded unless you ask, letter by letter. **Stop seeding** turns it off.
- The link works while Souspli is running on a machine that seeds it.
- A letter that came to you by a `magnet:` link is seeded to that link's own
  trackers, so you join the swarm already serving it: same link, one more
  source. Anything else is announced to the usual public trackers.
- **File → Transfers…** shows downloads and seeds in both directions, including why
  a download is stuck ("found 2 peers, none have accepted a connection…").

*Reveals:* your IP address to the BitTorrent DHT, to every peer and to the
trackers it announces to, along with the fact that you hold this letter. A sealed letter stays encrypted; that you have it
does not stay secret.

## 4. Post to relays

A relay is how a letter reaches someone who **did not ask for it** — which is what
makes a public conversation possible. Souspli uses [Nostr](https://nostr.com)
relays.

- **File → Relays…** → **Add relay** (`wss://…`). The list starts **empty**:
  Souspli connects to nothing you did not add.
- The project runs one, `wss://relay.souspli.org`, and the app will *suggest* it —
  under **Find people…** when nothing is open, and in the empty Relays and Forums
  windows. Suggesting is all it does: a dialog says what adding it costs you, and
  nothing is contacted until you say yes. [What it keeps](../../relay/README.md).
- **Share… → Post to relays** hands the letter to every relay on your list, waits
  for each one's answer, and shows it: **Accepted**, **Refused** with the relay's
  own reason, **No answer**, or **Not connected**. "Posted" is only said when every
  relay accepted it. A relay can refuse a letter (too large for it, too many posts
  this hour, a key it blocks), and being connected to one is not the same as it
  taking what you sent.
- **File → Relays… → Show what I have posted** asks each relay for the letters
  posted under your relay key, and **Remove from relay** takes one down there. It
  comes off that relay only: anyone who already received it keeps their copy, and
  another relay you posted it to still has it until you remove it there too. A
  relay that does not honour removal says so. Sealed letters and ballot votes are
  not listed and cannot be removed: they go out under a key made for the one post,
  so nothing ties them to you.
- Small letters (up to 32 KiB) travel whole. Larger ones are posted as a *pointer*
  — a hash and a magnet link — so you must be seeding it first. Passport proof
  letters and ballot votes travel whole up to 160 KiB.
- Sealed letters go differently: see [Private letters](#private-letters).

On the receiving side, letters posted to relays you subscribe to arrive in your feed
after passing the same checks as any file. A pointer arrives as an **offer**: a row
saying a letter exists, who offered it, and a **Fetch** button. **Nothing is ever
downloaded automatically** — not a thumbnail, not a byte — until you press it, with
one exception you make yourself:

**Subscribing.** In **People**, **Subscribe…** on an author means *fetch what they
post as it appears*. It is for publishers whose letters are all too big to travel
inline — a news account posting articles with photos. You can choose some of their
feeds rather than all. Only pointers posted under the relay key that author bound to
their own letters are followed, and a letter signed by anyone else is refused. The
dialog can also start a private memo telling them you subscribed, which is how a
publishing bot learns what to send. **Subscribed… → Unsubscribe** puts the Fetch
button back.

*Subscribing reveals:* each fetch tells the trackers, seed boxes and webseeds the
pointer names your IP address and that you fetched this letter — exactly what
pressing Fetch would.

*Reveals:* posting tells each relay your IP address, and tells the relay and all its
readers that your key published this letter. Subscribing tells the relay what you
are interested in. Your letters also declare your Nostr key, which is what lets
readers confirm that the person who posted is the person who signed.

## Getting a letter in

The **Ingest** box takes any of:

| Paste | What happens |
|---|---|
| a bundle as text | Verified and added. Nothing touches the network. |
| `bundle:<sha256>` | Looked up in your own store by exact content hash. |
| `magnet:?xt=…` | Starts a background transfer. Shows `⚠ contacts the BitTorrent network` first. |
| `https://…/file.thing` | Downloads it. Shows `⚠ tells <host> your IP` first. *Provisional — may be removed.* |

A URL names a *place*, not content: admission proves that what arrived is a validly
signed letter, not that it is the one you meant to fetch. Look at the author.

## Private letters

A **sealed** letter is encrypted to each recipient, with the author's identity
inside the ciphertext. Someone who gets the file without being a recipient can't
tell who wrote it or who it's for. They can see only that it exists and roughly how
big it is.

To write one, add people in the **To** row of **New** (or press **Write
privately…** in People), then publish as usual. How to choose recipients is in
[People](people.md#writing-privately). If you have relays, the confirm offers to **send it
through them anonymously**, and the box starts ticked. You can also send it later
with **Share → Send privately to relays**. Or hand the file on the way you would any
other: **Share → Save as file** or **Copy bundle**.

*Sending privately reveals:* each relay learns your IP address, the time, and that
an encrypted letter of about this size was posted. It doesn't learn who wrote it or
who it's for: it's posted under a key made for that one post, and the event names
nothing else. Every reader's app receives it and tries to open it, and only the
recipients can. A letter over 32 KiB can't go this way, and must travel as a file.

When you open one, it's decrypted into memory only. Nothing in the clear is written
to disk. After a restart, Souspli decrypts it again from the sealed file it arrived
in.
