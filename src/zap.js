import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools'
import * as nip04 from 'nostr-tools/nip04'
import * as nip44 from 'nostr-tools/nip44'
import { bytesToHex, hexToBytes } from 'nostr-tools/utils'
import { bech32 } from '@scure/base'

export function parseWallet(text) {
  let url
  try { url = new URL(text.trim()) } catch { return null }
  if (url.protocol !== 'nostr+walletconnect:') return null
  const pubkey = url.host || url.pathname.replace(/^\/+/, '')
  const relays = url.searchParams.getAll('relay').filter((r) => /^wss?:\/\//.test(r))
  const secret = url.searchParams.get('secret') || ''
  if (!/^[0-9a-f]{64}$/.test(pubkey) || !/^[0-9a-f]{64}$/.test(secret) || !relays.length) return null
  return { pubkey, relays, secret }
}

// Millisats named in a mainnet BOLT11 invoice, or null if it names none.
export function invoiceMsats(invoice) {
  const s = String(invoice).toLowerCase()
  const hrp = s.slice(0, s.lastIndexOf('1'))
  const m = /^lnbc(\d+)([munp]?)$/.exec(hrp)
  if (!m) return null
  return Number(m[1]) * { '': 1e11, m: 1e8, u: 1e5, n: 100, p: 0.1 }[m[2]]
}

export function payUrl(profile) {
  const address = /^([a-z0-9._+-]+)@([a-z0-9.-]+\.[a-z]{2,})$/i.exec(profile?.lud16 || '')
  if (address) return `https://${address[2]}/.well-known/lnurlp/${address[1]}`
  try {
    const { prefix, words } = bech32.decode(profile.lud06.toLowerCase(), 2000)
    const url = new TextDecoder().decode(bech32.fromWords(words))
    return prefix === 'lnurl' && url.startsWith('https://') ? url : null
  } catch { return null }
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000), referrerPolicy: 'no-referrer' })
  const data = await res.json()
  if (!res.ok || data.status === 'ERROR') throw new Error(String(data.reason || 'Lightning server error').slice(0, 200))
  return data
}

export async function zapInvoice({ url, sats, recipient, note, relays, sign }) {
  const info = await getJson(url)
  const msats = sats * 1000
  if (!info.allowsNostr || !/^[0-9a-f]{64}$/.test(info.nostrPubkey || '')) throw new Error('their Lightning address does not accept zaps')
  if (!String(info.callback).startsWith('https://')) throw new Error('their Lightning server gave an unsafe address')
  if (msats < info.minSendable || msats > info.maxSendable) {
    throw new Error(`they accept ${Math.ceil(info.minSendable / 1000)} to ${Math.floor(info.maxSendable / 1000)} sats`)
  }
  const lnurl = bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 2000)
  const request = await sign({
    kind: 9734, content: '', created_at: Math.floor(Date.now() / 1000),
    tags: [['relays', ...relays], ['amount', String(msats)], ['lnurl', lnurl], ['p', recipient], ['e', note], ['k', '1']],
  })
  const callback = new URL(info.callback)
  callback.searchParams.set('amount', String(msats))
  callback.searchParams.set('nostr', JSON.stringify(request))
  callback.searchParams.set('lnurl', lnurl)
  const { pr } = await getJson(callback)
  if (invoiceMsats(pr) !== msats) throw new Error('the invoice amount does not match, so nothing was paid')
  return pr
}

export class Unknown extends Error {}

export async function payInvoice(pool, wallet, invoice, timeout = 60000) {
  const secret = hexToBytes(wallet.secret)
  const info = (await pool.querySync(wallet.relays, { kinds: [13194], authors: [wallet.pubkey] }, { maxWait: 5000 }))
    .sort((a, b) => b.created_at - a.created_at)[0]
  const v2 = info?.tags.find((t) => t[0] === 'encryption')?.[1]?.includes('nip44_v2')
  const key = v2 && nip44.getConversationKey(secret, wallet.pubkey)
  const seal = (text) => v2 ? nip44.encrypt(text, key) : nip04.encrypt(secret, wallet.pubkey, text)
  const open = (text) => v2 ? nip44.decrypt(text, key) : nip04.decrypt(secret, wallet.pubkey, text)
  const now = Math.floor(Date.now() / 1000)
  const request = finalizeEvent({
    kind: 23194, created_at: now,
    content: seal(JSON.stringify({ method: 'pay_invoice', params: { invoice } })),
    tags: [['p', wallet.pubkey], ['expiration', String(now + 60)], ...(v2 ? [['encryption', 'nip44_v2']] : [])],
  }, secret)

  let sub, timer
  try {
    const answer = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Unknown('no answer from your wallet')), timeout)
      sub = pool.subscribeMany(wallet.relays,
        { kinds: [23195], authors: [wallet.pubkey], '#e': [request.id] },
        { onevent: (ev) => { try { resolve(JSON.parse(open(ev.content))) } catch {} } })
    })
    answer.catch(() => {})
    const sent = await Promise.allSettled(pool.publish(wallet.relays, request))
    if (!sent.some((r) => r.status === 'fulfilled' && !String(r.value).startsWith('connection failure'))) {
      throw new Error('could not reach your wallet relay')
    }
    const reply = await answer
    if (reply.error) throw new Error(String(reply.error.message || reply.error.code).slice(0, 200))
    if (!reply.result?.preimage) throw new Unknown('your wallet did not confirm the payment')
  } finally {
    clearTimeout(timer)
    sub?.close()
  }
}
