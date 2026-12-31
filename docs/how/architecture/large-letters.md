# Large letters

A bundle is a tar: three small members (`envelope.cbor`, `manifest.cbor`,
`program`) and one `blobs/<sha256>` member per attachment. The ordinary path reads
the whole tar into memory, parses it in an isolated process, and verifies it. That
is right for almost every letter and impossible for a film.

A bundle that is a **file** and is over 64 MiB takes another path
(`src/shell/big-bundle.ts`, desktop only). It gives the same answer by other means.

## Reading one

1. **Scan.** Walk the tar's 512-byte headers. Read the three small members (each
   capped at 32 MiB) and note where each `blobs/<hex>` member lies. Bounded: the
   file's size, 1,024 members.
2. **Head admission.** The three small members are packed as a bundle of their own
   and admitted exactly as any letter is: structural decode in the isolated
   process, then signature, manifest hash and program hash. Admission is told which
   attachment hashes the file *names*. Nothing is kept from this pass; it decides
   whether the file is worth reading, whether it is the letter that was asked for,
   and whether it is held already.
3. **Checks before reading.** Every attachment the manifest names must be a member
   of the file, at exactly the size the manifest states.
4. **Place.** Read the file once, start to end. Every byte goes into a hash of the
   whole bundle. An attachment's bytes also go into a hash of their own and into a
   temporary file in the blob store. An attachment whose bytes do not hash to its
   name stops everything, and what was written is removed.
5. **Admission.** The head is admitted again, this time given only the hashes that
   were *checked* in step 4 (`AdmitOptions.external`). The bundle file goes into
   the seed store under its hash (a download is moved; a file the human opened is
   copied during step 4), and the library stores the letter.

If the letter is refused at any point, the blobs this run created and the seed
copy are removed. Blobs that were already held are left.

`external` is never honoured for a sealed bundle: its members are checked as
plaintext, which nobody hashed on the way to disk. A sealed letter over 256 MiB is
refused.

## Tar sizes

A ustar size field is 12 bytes: 11 octal digits and a NUL, which reaches 8 GiB
less one. For a bigger member all 12 bytes are digits, with no NUL, which reaches
64 GiB and is what other tar readers accept. `tarHeader` writes that form only
when it must, so every bundle written before is byte-identical.

## Writing one

`buildBundle` takes `external`: attachments named by a hash and size the caller
computed from a file (`hashFile`). They are in the manifest, so the signature
covers them, and not in the returned bytes. `writeBigBundle` then writes that head
followed by each file as its member, streamed. The result is byte for byte what the
in-memory builder would have made.

Nothing in the app uses this yet; the editor still attaches by bytes.

## What still holds a whole letter in memory

These read a letter's bundle or an attachment whole, and so do not work for a
letter over 512 MiB (`CasStore.readAll` returns nothing past that, and the caller
reports the letter as unavailable):

- sharing it (seeding), posting a pointer to it, Copy, Export, Co-sign, "Your version…";
- re-seeding at startup;
- `https:` and `bundle:` fetches, pasted and dropped bundles;
- the editor, and draft attachments.

A large letter can be received, opened and deleted. Its attachments are served to
the letter's page as a stream with byte ranges, as for any letter; playing a
multi-gigabyte video that way has not been tried.
