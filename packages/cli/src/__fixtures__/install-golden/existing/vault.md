# My project

User prose that lives ABOVE every codecast block. An install must leave this
byte-identical.

## Messaging

STALE MESSAGING BODY — a short stand-in for whatever an older CLI wrote here.
Installing the `messaging` snippet must replace this block rather than stack a
second copy under it.
<!-- /codecast-messaging -->

## House rules

A user's own section sitting BETWEEN two codecast blocks. Nothing may move it.

## Referencing objects

STALE REFERENCES BODY — the shared section that ten of the eleven snippets
refresh as a side effect of installing. The one that does not (`visual`) leaves
this text exactly as it stands.
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Vault

Credentials: `cast guide vault`. Never print one or put it in argv. One you lack comes from `cast vault request`, whose card a person fills; a new account's password is yours to generate.

When a person needs a stored credential, give them reveal and copy controls in the conversation. Put only its exact `sec-N` ID from `cast vault ls` inside a fenced `cast-vault` block. Keep the value out of messages and leave the clipboard to the reader. They should never need a terminal or the Vault page.
<!-- cast @VERSION@ -->
<!-- /codecast-vault -->
