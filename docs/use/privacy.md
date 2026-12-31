# What leaks when

Souspli's rule is that **nothing touches the network unless you asked, and you are
told the cost before it happens**. This page is the whole list.

## Reading a letter: nothing

Opening, reading and interacting with a letter reveals nothing to anyone — not to
its author, not to a server, not to an advertiser.

This is enforced, not promised. The container a letter runs in has no network at
[four independent layers](../how/architecture/container.md), no cookies or storage
that survive, no access to your files, and is told almost nothing about you: your
language and whether you prefer a dark theme. No time zone, no screen size, no
identifier. An author cannot learn that you opened their letter, when, how often, or
what you clicked.

## By action

| You do this | Who learns what |
|---|---|
| Open a `.thing` file, drag one in, paste a bundle | Nobody learns anything. |
| Write, edit or publish a letter | Nobody. Publishing signs; it does not send. |
| Save as file / Copy bundle | Nobody, beyond the channel you then use. |
| Paste `bundle:<hash>` | Nobody. It is looked up in your own store. |
| Paste an `https://` link | That server learns **your IP address** and the time. No cookies or credentials are sent. The box shows `⚠ tells <host> your IP` before you press Ingest. |
| Paste a `magnet:` link | The BitTorrent DHT and every peer learn **your IP** and that you want this letter. Shown as `⚠ contacts the BitTorrent network` first. |
| **Seed over BitTorrent** | The DHT, peers and trackers learn your IP and that **you hold this letter** — even a sealed one, whose content stays secret. A letter that came by magnet is announced to that magnet's trackers, which already saw your IP when you downloaded it. |
| Add a relay | That relay learns your IP and **what you subscribe to** — the one thing none of the other channels leak. |
| Say yes to **Find people…** | Exactly the row above, for `relay.souspli.org`, plus the welcome forum's roster is added to your library from inside the app — no fetch. Until you say yes: nothing. The offer itself contacts nobody. |
| **Join** the community forum (the Forum page) | The row above, plus the name you chose, published as a signed letter: the relay and everyone reading the forum learn **your key's chosen name**. Until you press Join: nothing. **Not now** contacts nobody. |
| Post, comment, ▲ or unvote **in the forum you joined** | Goes out at once, **with no further prompt** — the Join was the consent. The relay learns your IP; the relay and everyone reading learn that **your key wrote or voted on this**, permanently. Everywhere else, posting to relays stays a separate act each time. |
| **Post to relays** | Each relay learns your IP; the relay and all its readers learn that **your key published this letter**. |
| **Send privately to relays** (or the box in the confirm when you seal a letter) | Each relay learns your IP, the time, and that **an encrypted letter of about this size** was posted. It doesn't learn who wrote it or who it's for. The post uses a key made for it alone. Everyone reading the relay receives it; only the recipients can open it. |
| Press **Fetch** on an offer | Whatever the offer's link type reveals (above). Until you press it, nothing: no tracker contacted, no byte pulled. |
| **Join** a forum, then someone posts an article or photos there | Posts with pictures or video are too big for a relay to carry, so the relay only names them. One that says it is **64 MB or smaller** is fetched without a press, from whoever shares it: they learn **your IP address** and that you fetched it. Bigger ones, and any that do not say how big they are, wait on the Forum page for **fetch**. Change the size, or choose *Never fetch without a press*, under **forums** on the Forum page. Forums you have not joined: nothing is fetched. |
| Publish an article or photos **into a forum**, with *Post it to …* ticked | The relay learns your IP and gets the post's name, size and a link to fetch it from this computer. Souspli shares the letter while it is open: whoever fetches it learns **your IP address**. Untick the box to publish to your own feed only. |
| Press **More → Share with a note** on a letter | Souspli starts sharing that letter from this computer straight away, so the note can say where to fetch it: whoever fetches it learns **your IP address**. Nothing is posted until you publish the note. Stop sharing it under **Transfers**. |
| Press **Fetch it** on a shared note (or **fetch** on its forum page) | Whoever serves that letter learns **your IP address** and that you asked. Until you press: nothing, however small the note says the letter is. |
| Give a key a petname | Nobody. It never leaves your machine. |
| Publish a **vouch** | Everyone who receives it learns **you know that key**. It discloses your social graph, permanently. |
| Vote, comment, attest, co-sign | Nothing until you share the resulting letter — then its readers learn your key's opinion. |
| Say yes to **Check for updates?**, or choose Help → Check for updates… | GitHub learns **your IP address** and which version of Souspli you run, once a day (or once, for the menu item). Until you answer: nothing. |
| Press **Download** on an update | GitHub learns your IP and that you are fetching that version. Nothing is downloaded until you press it; restarting into it is a separate click. |

## Defaults

- The relay list starts **empty**. Souspli connects to nothing you did not add. It
  *suggests* the project's relay; a suggestion opens no connection.
- Nothing is seeded because it exists. Seeding is switched on per letter.
- Nothing is posted because you wrote it. Posting is a separate, explicit act each
  time — except in the community forum after you have joined it, where that is
  the point of joining, and the Join card says so.
- Nothing a stranger advertises is ever downloaded automatically.
- Update checks are **off until you answer** the question Souspli asks on first
  launch. A found update is shown, never fetched on its own.

## Things a signature makes permanent

- **A signed letter cannot be unsaid.** Once someone else holds it, it verifies as
  yours forever. You can publish a newer version; you cannot withdraw the old one.
- **Your letters link your two keys.** Each one declares your Nostr key under your
  signature. That is what lets people verify a relay post is really yours, and it
  equally lets anyone correlate the two identities.
- **A seal is not access control.** Any recipient of a sealed letter can forward it
  to anyone, with your signature intact. It is confidentiality against people who
  were never sent it — the paper-letter property, no more. Souspli says so in the
  confirm, every time you seal one.
- **A private letter is not private until it is sent.** Like every draft, it is
  saved as you type, unencrypted, on your computer. Sending it seals it and removes
  the draft, its attachments and the database's log of them.
- **The `created` time on a letter is whatever its author typed.** Souspli orders
  your feed by when *you* received things, and treats the author's date as a claim.

## What Souspli itself collects

There is no telemetry, no crash reporting and no analytics. The project does run a
relay, `relay.souspli.org`, and the app connects to it only after you add it or join the
forum. It keeps what is posted to it, and no record of who connected. The update check
goes to GitHub, which hosts the releases, only if you agree to it, and carries no
identifier beyond what any web request does. The [privacy policy](privacy-policy.md) has
the details.

The desktop app keeps a **performance log** on your own disk, `perf.log` in the profile
folder, for the last five runs: how long each stage of startup took, how many letters
and files the library holds, how long each kind of request from the window took, and
when the app was too busy to answer and, for the first twenty seconds of a run, which
part of the program it was busy in. It holds names and numbers only, with no hashes,
titles, keys or addresses, and it is never sent anywhere. **Help → Show performance
log** opens its folder; if Souspli is slow for you, that file is what to attach to a
report.

The desktop app has an **[API](api.md)** for programs. It is off, and listens nowhere,
until you turn it on in the API tab. When it is on, anyone who can reach the addresses you
ticked can see that something is listening there and what certificate it shows; they
learn nothing else without one of the keys you added, and a key sees and does only what
you ticked for it.
