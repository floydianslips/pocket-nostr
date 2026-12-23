// NIP-17 private messages: an unsigned message, sealed by its sender, inside a wrapper signed by a throwaway key.
import { generateSecretKey, finalizeEvent, getEventHash, verifyEvent } from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'

const now = () => Math.floor(Date.now() / 1000)
const hidden = () => now() - Math.floor(Math.random() * 2 * 86400)

export function message(me, peer, text) {
  const rumor = { kind: 14, pubkey: me, created_at: now(), tags: [['p', peer]], content: text }
  rumor.id = getEventHash(rumor)
  return rumor
}

export async function wrap(signer, to, rumor) {
  const seal = await signer.signEvent({
    kind: 13, tags: [], created_at: hidden(),
    content: await signer.nip44Encrypt(to, JSON.stringify(rumor)),
  })
  const key = generateSecretKey()
  return finalizeEvent({
    kind: 1059, tags: [['p', to]], created_at: hidden(),
    content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(key, to)),
  }, key)
}

export class NotAMessage extends Error {}

export async function unwrap(signer, envelope) {
  const seal = JSON.parse(await signer.nip44Decrypt(envelope.pubkey, envelope.content))
  if (seal.kind !== 13 || !verifyEvent(seal)) throw new NotAMessage('bad seal')
  const rumor = JSON.parse(await signer.nip44Decrypt(seal.pubkey, seal.content))
  // Without this check anyone could write a message in someone else's name.
  if (rumor.pubkey !== seal.pubkey) throw new NotAMessage('sender does not match')
  if (![14, 15].includes(rumor.kind) || typeof rumor.content !== 'string' || !Array.isArray(rumor.tags)) throw new NotAMessage('not a message')
  return { ...rumor, id: getEventHash(rumor) }
}
