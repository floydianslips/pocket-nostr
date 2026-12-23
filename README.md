# Pocket Nostr

A Nostr client in a single HTML file. Download `pocket-nostr.html`, open it in a browser, and sign in with a remote signer (NIP-46), such as Amber. Your private key stays in the signer.

Features: feed, posting, replies, threads, mentions, private messages (NIP-17), zaps through Nostr Wallet Connect, likes, boosts, quotes, follow, mute, search, attachments and notifications.

## Status

Experimental. It has had **no security review** and has only been tested against stand-in relays, signer and wallet. It handles private messages and payments, so use it at your own risk.

The saved signer pairing lives in the browser's storage. Anyone who copies it can act with the permissions you granted, which can include reading your messages.

## Build and test

    npm ci
    npm run build
    npm test

The tests expect Google Chrome at `/usr/bin/google-chrome`.

## Licence

No licence has been chosen yet, so all rights are reserved. See `THIRD_PARTY_NOTICES.md` for bundled libraries.
