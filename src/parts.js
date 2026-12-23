// The optional components. Anything switched off is hidden, asks no relay for its
// data, and is left out of the permissions requested when pairing with a signer.
export const PARTS = [
  { id: 'dm', name: 'Messages', about: 'Private messages (NIP-17)',
    perms: ['sign_event:13', 'sign_event:22242', 'nip44_encrypt', 'nip44_decrypt'] },
  { id: 'zaps', name: 'Zaps', about: 'Send sats with a connected wallet', perms: ['sign_event:9734'] },
  { id: 'media', name: 'Media', about: 'Images, video and attachments', perms: ['sign_event:24242'] },
  { id: 'social', name: 'Social', about: 'Likes, boosts, quotes and follow', perms: ['sign_event:6', 'sign_event:7'] },
  { id: 'discover', name: 'Discover', about: 'Search and hashtags', perms: [] },
]
