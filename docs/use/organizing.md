# Organizing your letters

The feed is a narrow column sorted by arrival. Once you hold hundreds of letters,
press **Organize** above it (or **File → Organize…**) for a page that uses the whole
window.

Folders, tags and rules are yours alone. They are kept in your library, never
written into a letter, and nothing about them leaves your machine.

## Finding things

The list shows every letter you hold: title, type, who it is from, size, when it
arrived, its folder and its tags. Click a column heading to sort by it, and again to
reverse. The search box matches titles, names and addresses.

The left side narrows the list: **Unread**, **To you**, **Mine**, **Unfiled**,
**Untagged**, a folder, a tag or a type.

**Unnamed senders** lists the addresses you have not given a name, with how many
letters you hold from each and the name they give themselves (their claim, shown as
one). **Name…** labels every letter of theirs at once. Names are explained in
[People](people.md).

## Folders and tags

A letter sits in one folder, or none, and can carry many tags. Folders nest.
Deleting a folder moves what was in it to the folder above; it deletes no letters.

Select one letter or many (click, Shift-click, Ctrl-click, Ctrl+A), then use the bar
that appears: **Move to…**, **Tag…**, mark read or unread, **Delete**. You can also
drag letters onto a folder. When a newer version of a letter arrives, it keeps the
folder and tags of the one it replaces.

## Folders in the feed

The feed column walks the same folders. With **All** chosen and nothing in the find
box, it starts at the top: your top-level folders, then the letters you have filed
nowhere. Click a folder to go in; the path line (**Feed / news / cbc**) and the **↑**
button take you back out. It remembers where you were.

Each folder shows two numbers: how many letters in it are unread, and how many it
holds. Both count the folders inside it, so an unread letter three levels down still
shows at the top. The heading counts the same way for the folder you are in.

Drag a letter onto a folder, or onto a part of the path line, to file it there.
Right-click a folder to mark everything in it as read, or to show it in Organize.

**Mine**, **To you**, **Replies** and the find box are not places: they search
everything you hold, wherever it is filed, and **All** returns you to the folder you
were in.

## Rules

**Rules…** files letters as they arrive: when the sender, the feed or the type is
some value, put the letter in a folder and add tags. Right-click a letter and choose
**Always file letters from this sender…** to start one from an example. **Apply all
rules now** runs them over what you already hold.

## Keys

| Key | Does |
|---|---|
| ↑ ↓ or J K | move; hold Shift to extend the selection |
| Enter | open |
| M / T | move to a folder / tag |
| R | mark read or unread |
| N | name the sender |
| S | send with a comment |
| Delete | delete, after one confirmation |
| / | search |
| Esc | clear the selection, then close |

## Send with a comment

Right-click a letter, in the feed or the organizer, and choose **Send with a
comment…**. Pick one person, write what you have to say, and press **Seal and
send**. What goes out is a private comment, sealed to them and to you, sent through
your relays the way any [private letter](sharing.md#private-letters) is.

The dialog says how the letter itself will travel before you send:

- **Inside the comment**, when letter and comment together fit in one relay event
  (32 KiB). The recipient needs nothing else. A letter that was sealed to you is
  sealed again, to them; its author's signature is untouched, so they can see it is
  genuine, and its author is not told.
- **As a pointer**, when it is too large and you fetched it from somewhere public.
  The comment says where. An article is always in this case: the article program
  alone is over the limit.
- **By fingerprint only**, when it is too large and Souspli knows of nowhere to
  fetch it. Send the file yourself with **Share → Save as file**.

A sealed letter that is too large to travel inside is not sent this way at all.

On the other side, the comment arrives under **To you**. Its header offers **Open
the enclosed letter** or **Fetch that letter**. Nothing is added to the recipient's
library, and nothing is fetched, until they press it; what arrives is checked like
any other letter and must be the one the comment named.

*Sending reveals:* to the relay, what any sealed letter does: your IP address, the
time, and the size. To the recipient: your comment, the letter, and for a pointer,
where you got it. Fetching a pointer shows the recipient's IP address to whoever
serves the letter. And as with any sealed letter, the recipient can pass on both
your comment and the letter.
