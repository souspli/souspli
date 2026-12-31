# Forums and groups

A forum in Souspli is not a place. Nobody hosts it, nobody can take it down, and
there is no admin panel. It is a handful of letter types that point at each other:

| A forum needs | In Souspli it is |
|---|---|
| a place | a **Group** letter — a roster with roles |
| a post | any letter tagged *in* that group |
| a thread | **Comment** letters that reply to a post, and to each other |
| a vote | a **Vote** letter: one key, for or against one letter |
| joining | a **Request to join** letter, answered by a new roster |
| moderation | an **Attestation** by someone the roster calls a moderator |
| whose opinion counts | [your tribe](people.md) — the keys *you* vouched for |

Every one of those is an ordinary signed letter that travels like any other. A forum
"exists" wherever people hold its letters.

## The community forum

Souspli ships with one forum to start in, *Coffee Talk*, on the project's relay.
Press **Forum** in the top bar (on first launch it opens by itself after the safety
notice).

- **Join** asks for a name and says what it costs: the relay learns your IP address,
  and your name, posts, comments and upvotes are public, signed by your key, and
  cannot be unsaid. That one yes is the only one. After it, posting, commenting and
  voting in this forum go straight out — no publish dialog, no separate step to send.
  **Not now** closes it; the Forum button offers it again whenever you like.
- The page works like Hacker News. The front page ranks posts by points over age;
  **new** shows the latest; **submit** takes a title and a link, some text, or both.
  Each post has its comments, nested, with **reply** under each one.
- **▲** upvotes a post or a comment; **unvote** takes it back. There are no
  downvotes here.
- **letter** opens the post as the letter it is, in the sealed view, where you can
  Copy it, Share it or keep it like anything else.

Your name is a small signed letter, and so is each post, comment and vote. They are
small enough to travel whole on a relay, so everyone else's copy arrives with no
download step. Names are chosen, not verified: two people can pick the same one, and
hovering over a name shows the key behind it. When two people here do go by the same
name, or by names that look alike at a glance, each is shown with a short piece of
their address beside it. That does not catch every lookalike: one written with
letters of another alphabet can slip past.

The phone apps also **fold offensive words**: a post or comment with a slur, explicit
sexual language or a threat on a short English list shows as *[may be offensive]*, with
**show** beside it, and a name like that is replaced by the address. You can turn this
off under **You**. The phone apps will not post those words either way. Nothing is
deleted, the desktop app does not do this, and a determined person will get around it.

On a phone, **⋯ → Delete** on your own post or comment takes it off the relay, so nobody
new receives it. On a computer, use **Relays → Show what I have posted → Remove from
relay**. Either way, people who already have it keep it.

Points on this page are raw upvotes, and upvotes are free to manufacture. There is
no spam protection yet. The tribe-weighted ranking below is still what **File →
Forums…** shows.

## More than one forum

The Forum page shows one forum at a time. **forums**, at the right of its bar, lists
the ones you have joined there:

- **Show** switches the page to another. You have a name in each.
- **Copy invitation** copies a link to the forum, `https://souspli.org/f#…`. It
  grants nothing; whoever follows it still has to join.
- **Leave** takes it off the page. What you posted stays with everyone who has it.
- **Open an invitation** takes a pasted link, fetches the forum's own letter from
  the project's relay if it is not here, and shows its name and what it asks before
  you choose a name and join. A forum that admits by passport proof sends you to
  **Join with a passport proof…** first; once the proof is published, open the
  invitation again to choose your name.

## Posts with pictures or video

A short post is a title, a link and some words, and travels whole through the
relay. Anything richer is a letter of its own kind: on the Forum page press
**submit**, then **write an article** (headings, paragraphs, pictures and video,
each with a caption) or **post photos**. Write it in the editor and press
**Publish**. The confirmation has **Post it to …** ticked: approve, and it is
posted to the forum.

Such a letter is too big for a relay to carry, so the relay is given its name,
its size and where to fetch it, and Souspli shares it from your computer while it
is open. Whoever fetches it learns your IP address.

On the reading side, posts like this that say they are small (64 MB by default)
are fetched as they are named, in forums you joined. Bigger ones are listed under
the forum's posts as *not fetched yet*, with their size and a **fetch** link. The
size is set under **forums → Posts with pictures or video**, down to never.

### Passing a letter on, with a preview

For something big (a long video, a large set of photos) or something somebody else
wrote, post a note about it instead of the thing itself. Open the letter, press
**More → Share with a note**, write a title and your note, and optionally attach a
small preview: one picture or a short clip, at most 32 MB. Publish it with **Post
it to …** ticked.

Readers get your note and the preview straight away (it is small, so it is fetched
like any small post). The letter it is about is named with its size, and is fetched
only when a reader presses **fetch** on the post's page or **Fetch it** in the
note's header. Whatever arrives must be exactly the letter your note named, or it
is refused.

Sharing a letter this way serves it from your computer from the moment you start
the note, so that the link in it works: whoever fetches it learns your IP address.

## The Forums screen

**forums** on the Forum page and **File → Forums…** open the same screen: every
forum your library knows, whether you joined it by invitation, started it, or were
written into its roster. Each row says how many posts and members it has and when
it was started, which is how two forums of the same name are told apart. Press a
forum's name for its members, moderators and requests to join.

- **Show** puts a forum you joined on the Forum page. With more than one joined,
  the Forum page's header also has a list to switch between them.
- **Show on the Forum page** does the same for a forum you hold but never joined by
  invitation, such as one you started. It asks for a name the first time.
- **Copy invitation** copies the link that opens the forum for someone else.
- **Leave** takes a forum off the Forum page. Its letters stay in your library and
  it stays in this list.
- **Retire…** is for a forum you want gone. It comes off the Forum page; its own
  letter and everything posted into it (posts, comments, votes, names, requests)
  are deleted from your library; what you posted is taken down from the relays you
  are connected to; and its letters are refused if they arrive again. It cannot
  reach copies other people hold, and a relay may keep what others posted. Opening
  an invitation to the forum undoes it.

## Find one

With nothing open, press **Find people…** (or open **File → Forums…** while it is
empty). Souspli offers the project's own relay and welcome forum, tells you what
joining reveals — the relay learns your IP address and that you are listening, and
strangers' letters will reach your feed — and does nothing until you agree. After
that the forum is listed under **File → Forums…** like any other.

## Start one

1. **New → Group.** Give it a name and a purpose. Add members: each is a key, a
   role and a name. Give yourself a role; name at least one **moderator** if you want
   moderation. Publish.
2. **Share…** it — and to make it a living forum, **Post to relays** on a relay you
   and your members have all added. A forum works on relays alone as long as its
   posts are small: a *Forum post*, a comment or a vote travels whole, but a *News
   article* is too big for one relay event and has to be seeded and fetched.
3. Tell people which relay, and send them the group letter.

You are the group's **keeper**: the roster is your letter, and only you can publish
a new version of it.

## Read and post

**File → Forums…** lists every forum you hold. Press one's name to see its posts, ranked.

- **Write a post** starts a draft tagged into the group (a *News article* by
  default; a *Forum post* is the small kind that travels whole). Publish it, then
  post it to the relay.
- Open a post to read its thread. **Comment** replies to the post or to any comment;
  threads nest as deep as they go.
- **▲ ▼** casts a vote. A vote is signed immediately, without a confirmation dialog,
  because you pressed a control in Souspli itself on something already on your
  screen.

Anyone can tag a letter into any group — being *in* a forum is the author's claim,
and the roster never agreed to it. What keeps that from being chaos is the next
section.

## Ranking: "47 votes, 6 from your tribe"

Votes are free to manufacture. A thousand throwaway keys cost nothing, so a raw
count proves nothing. What cannot be faked is a path that starts at *your* key: the
people you have [vouched for](people.md), and the people they vouched for.

So every score shows **both numbers, side by side**, and listings sort by tribe
score first, then raw score, then recency. Two people reading the same forum — the
identical letters — see a different order, because each one's library weights the
same votes by whose vouches reach the voter. That is the intended behaviour, not a
bug: there is no global ranking for anyone to game.

> **If you have vouched for nobody**, every tribe score is zero and the order falls
> back to raw popularity — the forgeable kind. The forum window tells you this in
> words. Vouch for someone you actually know and the order starts meaning something.

A vote is about a **letter**. A vouch is about a **person**. They are kept apart on
purpose: if agreeing with someone pulled them into your trust graph, anyone could
buy their way in with agreeable posts.

## Inviting someone on a phone

The phone apps have no list of forums. They start in *Coffee Talk* and reach any other
forum by invitation: a link that carries the forum's hash and nothing else.

1. Put the forum on the project's relay: open the group as a letter and **Post to
   relays**. A phone fetches the forum from there, and only from there for now.
2. Copy the invitation: on the **Forum** page press **forums** and then **Copy
   invitation** beside the forum. Send the link however you like.
3. On the phone, tap the link: it opens in Souspli. Or go to **You → Forums → Open
   an invitation** and paste the link or scan the code. The phone shows the forum's name and what it asks, and joins on a yes.

An invitation grants nothing. Whoever follows it still has to join, and a forum that
admits by passport proof still asks for one, which the Android app can make by
[reading the passport](passport.md). A phone can be in several forums at once, under a
different name in each, and shows one at a time.

## Joining

Press **Request to join** in a forum. That publishes a small letter saying you would
like to be on the roster. It admits nobody: *asking is not joining*.

The keeper sees pending requests under **Asking to join**. To admit someone, the
keeper opens the group, presses **New version…**, adds them to the roster and
publishes. The request stops being pending the moment a roster names its author —
nobody marks it accepted. The roster *is* the answer.

Someone written out in version 3 is no longer a member, whatever version 2 said:
membership is always read from the latest version you hold.

## Moderation

Nobody can delete anyone's signed letter, so moderation can only be advice. In
Souspli it is advice you can audit:

- A verdict is an attestation — **hide** or **endorse** — that names the post and
  the forum, signed by a key the roster you hold calls a moderator.
- A hidden post is **folded, never dropped**. The row says who hid it and why, with
  **Show anyway** beside it. Disagreeing has to stay possible; that is the
  difference between a forum and a memory hole.
- An endorsed post carries an *endorsed* badge.
- A moderator's reach is exactly the roster *you* hold. Hold no copy of the group
  and nobody moderates anything for you; hold a later version that drops them and
  their reach ends there.
- A verdict names its forum, so moderating one group gives no power in another.

**If the roster you hold names you a moderator**, each unjudged post in the forum
window carries **Hide…** and **Endorse…**. Pressing one does not issue a verdict: it
starts a draft that already names the post, the forum and your ruling. Say why, press
**Publish**, confirm — and then **Post to relays**, because a verdict is a letter
like any other and reaches other readers the same way.

## Your main feed stays readable

A busy forum must not bury a memo from your boss. In the main feed a vote never gets
its own row, and a reply folds into the post it answers, which shows
reply and vote counts instead. A reply to something you do not hold still shows
on its own, because hiding it would hide your only copy.

To see the comments themselves, press **Replies** beside **All** and **Mine**: every
comment you hold, newest first, each with the title of what it answers.
