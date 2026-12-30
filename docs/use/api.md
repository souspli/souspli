# The API

The desktop app can answer programs as well as its window: a script, a tool, or an
assistant can read your library and do the things you allow, over a WebSocket. It is
**off** until you turn it on, it listens only where you tell it to, and a program can do
only what you ticked for its key.

The phone apps do not have it.

## Turning it on

Open the **API** tab.

1. **Add a key.** A program signs in with an ed25519 SSH key. Paste the *public* half,
   the one line in `id_ed25519.pub`, and give it a name. A new key can do nothing.
2. **Tick what it may do** (see [Permissions](#permissions)).
3. **Tick where to listen.** Each network interface of the computer is listed with its
   addresses. `lo` (or `lo0`, or "Loopback") is this computer only. Tick a VPN interface
   such as `tailscale0` to reach it from your other machines. Ticking an ordinary network
   interface offers it to everyone on that network; they still need a key.
4. **Turn the API on.** The first time, a certificate is made.
5. **Give the client the certificate**: *Copy certificate*, and save it where the program
   runs. Or check the fingerprint shown against the one the client sees.

The page shows who is connected and the last things that were asked, including what was
refused.

## What protects it

- **The certificate** is made on your computer and signed by itself. No authority vouches
  for it. A client trusts it because you handed it over, and should trust no other.
- **The SSH key** says who is calling. The server sends a fresh random number; the client
  signs it, together with the fingerprint of the certificate it saw and the time. A
  signature is good once, for this server only: one given to an impostor is no use here.
- **Permissions** are checked at every call, against the settings as they are at that
  moment. Untick one and the next call is refused; remove a key and it is disconnected.
- Five failed sign-ins from one address shut that address out for a minute.
- The API cannot change its own settings, show or replace your identity's key, install
  an update, or open a window. Those are not methods at all.

Its settings, certificate and the certificate's private key are in the `api` folder of
the profile, readable by your user only.

## Permissions

A flat list: nothing implies anything else, and there is no "everything".

| Permission | Lets a key | Methods |
|---|---|---|
| `READ` | See the feed, people, folders, forums, relays and transfers. Private letters are left out. | `identity` `feed` `people` `folders` `folder-counts` `tags` `forums` `forum` `forum-listing` `forum-state` `forum-front` `forum-item` `thread` `votes` `replies` `attestations` `relays` `relay-arrivals` `transfers` `sharing` `offers` `subscriptions` `markings` |
| `PRIVATE` | With `READ`: private (sealed) letters are listed too. | |
| `EXPORT` | Download a letter's original file. | `export` |
| `PERF` | Read the performance report: timings and counts, no content. | `perf` |
| `INGEST` | Add a letter, through the same checks as opening a file. | `ingest` |
| `FETCH` | Start and cancel downloads. | `fetch` `fetch-offer` `transfer-cancel` |
| `FORUM` | Join forums, post, comment and vote **as you**. These are signed with your key and cannot be taken back. | `forum-invited` `forum-join` `forum-join-invited` `forum-switch` `forum-leave` `forum-name` `forum-submit` `vote` |
| `POST` | Post your letters to relays, and take them down. | `relay-post` `relay-mine` `relay-remove-post` |
| `RELAYS` | Add and remove relays. | `relay-add` `relay-remove` `community-join` |
| `SHARE` | Start and stop sharing a letter by torrent. | `share-start` `share-stop` |
| `SUBSCRIBE` | Subscribe to authors and unsubscribe. | `subscribe` `unsubscribe` |
| `ORGANIZE` | File letters into folders, tag them, name people. | `filing` `set-petname` |
| `CLASSIFY` | Mark letters with a level and codewords, within what the key itself is cleared for. | `classify` |
| `DELETE` | Delete letters from this library. | `delete` |

Each method takes the same arguments, and gives the same answer, as the window's own
call of that name.

## Classification

Permissions say what a key may *do*. Classification says which letters it may do it *to*.

You can mark a letter with a **level** and, if only some should have it, **codewords**:
in the Organize tab, right-click a letter (or a selection) and choose **Classify…**.
The levels are `UNCLASSIFIED`, `CLASSIFIED`, `SECRET` and `TOP SECRET`. A marked letter
shows its marking in its row, written the usual way: `SECRET//TINMAN`. The marking is
yours and stays on this computer; it is not in the letter and is sent nowhere.

Each key has a **clearance**, set under its permissions on the API page:

- a level for letters with **no codeword**: the key has those up to that level;
- **codewords** it is read into, each up to a level: the key has a letter marked with
  codewords only if it holds *every* one of them at the letter's level or above.

So a key read into `TINMAN` up to `SECRET` has `SECRET//TINMAN` and `CLASSIFIED//TINMAN`,
and not `TOP SECRET//TINMAN` or `SECRET//OZ`. A high general level does not stand in for
a codeword. A new key is cleared for nothing: it has only letters that are not marked.

A letter a key is not cleared for is, to that key, not there. It is left out of every
answer, along with any row that points at it (a reply to it, a vote on it), and a call
that names it fails with `no such letter` whatever permissions the key holds. Counts
(the feed's `total`, folder and tag counts) still include it. The window is not
restricted: classification governs the API only.

- `clearance` (no permission needed) answers what the calling key is cleared for:
  `{"level":"CLASSIFIED","codewords":[{"codeword":"TINMAN","level":"SECRET"}],"levels":[…]}`.
  The same is in the `ready` message.
- `markings` (`READ`) lists the marked letters the key may have, optionally for a list of
  hashes.
- `classify` (`CLASSIFY`) takes a list of hashes and a marking,
  `{"level":"SECRET","codewords":["TINMAN"]}`. A key can mark only letters it has, and only
  with a marking it is itself cleared for, so it cannot put a letter out of its own reach.
  `{"level":"UNCLASSIFIED"}` takes a marking off.

This is separate from `PRIVATE`, which is about sealed letters: a key needs both
`PRIVATE` and the clearance to be shown a sealed letter that is also marked.

## The protocol

Connect with TLS 1.3 to `wss://<address>:<port>` (7443 unless changed). Messages are JSON
text.

```
server  {"type":"hello","v":1,"nonce":"<64 hex>"}
client  {"type":"auth","key":"SHA256:…","timestamp":1767052800000,"signature":"<base64>"}
server  {"type":"ready","name":"…","permissions":["READ"],"clearance":{…},"methods":["feed",…]}

client  {"id":1,"method":"feed","params":[{"limit":20}]}
server  {"id":1,"result":{"rows":[…],"total":3120}}
server  {"id":2,"error":{"code":"forbidden","message":"missing DELETE permission"}}
server  {"event":"feed-changed"}
```

- `key` is the key's fingerprint as `ssh-keygen -lf` prints it.
- `signature` is the plain ed25519 signature (64 bytes, base64; not the `ssh-keygen -Y`
  file format) over these four lines joined by `\n`, with no newline at the end:

  ```
  souspli-api-auth-v1
  <the nonce from hello>
  <SHA-256 fingerprint of the server's certificate, as AA:BB:…>
  <timestamp, unix milliseconds, within two minutes of the server's clock>
  ```

- Sign in within ten seconds. Any failure gets `{"type":"error","error":"not signed in"}`
  and the connection closes; the reason is on the API page, not on the wire.
- Error codes: `forbidden`, `unknown-method`, `bad-request`, `failed`.
- `feed-changed` goes to keys with `READ` when letters arrive or change.
- Close codes: `4001` the key was removed, `4003` not signed in, `4008` too many failed
  sign-ins, `4009` too many connections.

`scripts/api-client.mjs` in the source is a complete client in about ninety lines:

```
node scripts/api-client.mjs --url wss://100.64.0.5:7443 --cert souspli-api.crt feed '{"limit":5}'
```
