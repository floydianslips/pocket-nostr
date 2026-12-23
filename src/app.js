import { SimplePool, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools'
import { BunkerSigner, parseBunkerInput, createNostrConnectURI } from 'nostr-tools/nip46'
import { decode, neventEncode, npubEncode } from 'nostr-tools/nip19'
import qrcode from 'qrcode-generator'
import { upload, DEFAULT_SERVERS, MAX_BYTES, CLEANED } from './upload.js'
import { parseWallet, payUrl, zapInvoice, payInvoice, Unknown } from './zap.js'
import { bytesToHex, hexToBytes } from 'nostr-tools/utils'
import { message, wrap, unwrap, NotAMessage } from './dm.js'
import { PARTS } from './parts.js'

const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net']
const PROFILE_INDEX = 'wss://purplepag.es'
const SEARCH_RELAYS = ['wss://relay.ditto.pub', 'wss://search.nos.today', 'wss://relay.noswhere.com']
const DM_SUGGESTIONS = ['wss://auth.nostr1.com', 'wss://nip17.com', 'wss://relay.0xchat.com']
const $ = (id) => document.getElementById(id)
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('pn.' + k)) } catch { return null } },
  set(k, v) { try { localStorage.setItem('pn.' + k, JSON.stringify(v)); return true } catch { return false } },
  del(k) { try { localStorage.removeItem('pn.' + k) } catch {} },
}

// Someone already signed in from before components existed keeps everything; a new user starts basic.
const parts = new Set(store.get('parts') ?? (store.get('session') ? PARTS.map((p) => p.id) : []))
const on = (id) => parts.has(id)

const pool = new SimplePool()
pool.enablePing = true
pool.enableReconnect = true
let signer, me, readRelays, writeRelays
let tab = 'feed', replyTo = null, quoting = null
const abouts = new Map(), details = new Map(), checks = new Map(), theirs = new Map(), unfolded = new Set()
let menuFor = null
let viewing = null, theirSub = null, theirLoading = false
let thread = null, search = null, peer = null
const threadPosts = new Map(), results = new Map()
let pageSubs = [], pageLoading = false, olderBusy = false, showing = 200
const startedAt = Math.floor(Date.now() / 1000)
const reactions = new Map(), reacted = new Set(), liking = new Set()
let reactionQueue = [], reactionTimer
let muted = new Set(), publicMutes = new Set(), confirmUnfollow = null, followBusy = false
const boosting = new Set(), confirmBoost = new Set()
const originals = new Map(), sought = new Set(), notFound = new Set()
let seeking = [], seekTimer
const feed = new Map(), mentions = new Map(), names = new Map(), handles = new Map(), profileTimes = new Map()
const wanted = new Set(), asked = new Set()
const payInfo = new Map(), zapping = new Set()
let zapOpen = null, pairing = null
const pictures = new Map(), revealed = new Set()
let attached = [], posting = false, servers = null
const uploaded = new Map(), faces = new Map(), avatars = new Map()

const status = (text) => { $('status').textContent = text }
const short = (pk) => pk.slice(0, 8) + '…'
const nameOf = (pk) => names.get(pk) || short(pk)
const unique = (a) => [...new Set(a)]
const isRelay = (u) => /^wss?:\/\/\S+$/.test(u)

function signerParams() {
  return {
    pool: new SimplePool(),
    timeout: 120000,
    onauth: (url) => {
      if (!/^https:\/\//.test(url)) return
      const a = document.createElement('a')
      a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'
      a.textContent = 'Your signer asks you to approve here'
      $('status').replaceChildren(a)
    },
  }
}

const makeSigner = (secret, pointer) => BunkerSigner.fromBunker(secret, pointer, signerParams())

async function finishSignIn(secret, pointer) {
  me = await signer.getPublicKey()
  const saved = store.set('session', { secret: bytesToHex(secret), pointer, me })
  await start()
  if (!saved) status('This browser would not save the pairing, so you will need to sign in next time.')
}

async function amberLogin() {
  saveRelayOverride($('login-relays').value)
  const secret = generateSecretKey()
  const uri = createNostrConnectURI({
    clientPubkey: getPublicKey(secret),
    relays: (store.get('relays') || DEFAULT_RELAYS).slice(0, 2),
    secret: bytesToHex(generateSecretKey()).slice(0, 32),
    // Changing the follow list or DM relay list is left out, so the signer can ask each time.
    perms: ['get_public_key', 'sign_event:1', ...PARTS.filter((p) => on(p.id)).flatMap((p) => p.perms)],
    name: 'Pocket Nostr',
  })
  const attempt = pairing = new AbortController()
  const expiry = setTimeout(() => attempt.abort(), 300000)
  drawQr(uri)
  $('amber').hidden = true
  $('pairing').hidden = false
  status('Waiting for your signer…')
  try {
    signer = await BunkerSigner.fromURI(secret, uri, signerParams(), attempt.signal)
    status('Connected. Loading…')
    await finishSignIn(secret, signer.bp)
  } catch (err) {
    if (pairing === attempt) status(attempt.signal.aborted ? 'The code expired. Try again.' : 'Sign-in failed: ' + (err?.message || err))
  } finally {
    clearTimeout(expiry)
    if (pairing === attempt) stopPairing()
  }
}

function stopPairing() {
  const attempt = pairing
  pairing = null
  attempt?.abort()
  $('pairing').hidden = true
  $('amber').hidden = false
}

function drawQr(uri) {
  const qr = qrcode(0, 'M')
  qr.addData(uri)
  qr.make()
  const n = qr.getModuleCount(), cell = 6, margin = 4 * cell
  const canvas = $('qr')
  canvas.width = canvas.height = n * cell + 2 * margin
  const g = canvas.getContext('2d')
  g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height)
  g.fillStyle = '#000'
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) g.fillRect(margin + x * cell, margin + y * cell, cell, cell)
  $('pair-link').value = uri
}

async function signIn(e) {
  e.preventDefault()
  const button = $('connect')
  button.disabled = true
  stopPairing()
  try {
    saveRelayOverride($('login-relays').value)
    const pointer = await parseBunkerInput($('bunker').value.trim())
    if (!pointer || !pointer.relays.length) throw new Error('That is not a complete bunker:// link.')
    const secret = generateSecretKey()
    signer = makeSigner(secret, pointer)
    status('Connecting. Approve the request on your phone.')
    await signer.connect({ name: 'Pocket Nostr' })
    $('bunker').value = ''
    await finishSignIn(secret, pointer)
  } catch (err) {
    status('Sign-in failed: ' + (err?.message || err))
  } finally {
    button.disabled = false
  }
}

function saveRelayOverride(text) {
  const list = unique(text.split(/\s+/).filter(isRelay))
  if (list.length) store.set('relays', list)
  else store.del('relays')
}

// Takes the newest copy seen shortly after the first answer, so one slow relay does not hold everything up.
function latest(relays, kind) {
  return new Promise((resolve) => {
    let best, grace, done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(grace); clearTimeout(limit)
      resolve(best)
      queueMicrotask(() => sub?.close())
    }
    const limit = setTimeout(finish, 5000)
    const sub = pool.subscribeManyEose(relays, { kinds: [kind], authors: [me] }, {
      maxWait: 5000,
      onevent: (ev) => {
        if (!best || ev.created_at > best.created_at) best = ev
        grace ||= setTimeout(finish, 800)
      },
      onclose: finish,
    })
  })
}

function relaysFrom(list) {
  const pick = (skip) => unique((list?.tags || [])
    .filter((t) => t[0] === 'r' && isRelay(t[1] || '') && t[2] !== skip)
    .map((t) => t[1])).slice(0, 8)
  const read = pick('write'), write = pick('read')
  return {
    read: unique([...(read.length ? read : []), ...DEFAULT_RELAYS]),
    write: write.length ? write : DEFAULT_RELAYS,
  }
}

// What was on screen last time is kept, so the next start has something to show at once.
let follows = null, subs = [], cacheTimer
function saveCache() {
  cacheTimer = null
  if (!me || !follows || !store.get('session')) return
  const newest = (map) => [...map.values()].sort((a, b) => b.created_at - a.created_at).slice(0, 80)
  const shown = [...newest(feed), ...newest(mentions)]
  const people = unique(shown.map((ev) => ev.pubkey))
  store.set('cache', {
    me, follows, read: readRelays, write: writeRelays,
    feed: newest(feed), mentions: newest(mentions),
    profiles: people.map((pk) => [pk, names.get(pk), faces.get(pk), payInfo.get(pk), profileTimes.get(pk)]),
  })
}

function showRelays() {
  $('relays').value = (store.get('relays') || []).join('\n')
  $('using').textContent = 'Reading: ' + readRelays.join(', ') + '. Posting: ' + writeRelays.join(', ')
}

function showParts() {
  $('tab-messages').hidden = !on('dm')
  $('wallet-box').hidden = !on('zaps')
  $('attach').hidden = !on('media')
  $('search-form').hidden = !on('discover')
  $('part-list').replaceChildren(...PARTS.map(({ id, name, about }) => {
    const label = el('label', 'part')
    const box = el('input')
    box.type = 'checkbox'
    box.id = 'part-' + id
    box.checked = on(id)
    box.onchange = () => setPart(id, box.checked)
    const text = el('span')
    text.append(el('strong', '', name), el('small', '', about))
    label.append(box, text)
    return label
  }))
}

// Takes effect at once, without reloading.
function setPart(id, wanted) {
  if (wanted) parts.add(id)
  else parts.delete(id)
  store.set('parts', [...parts])
  if (!wanted && id === 'dm') {
    dmSub?.close()
    dmSub = null
    if (myDmRelays?.length) dmPool.close(myDmRelays)
    dmStarted = live = false
    queue = []
    failures = 0
    seenWraps.clear()
    chats.clear()
    $('dm-text').value = ''
  }
  if (!wanted && id === 'zaps') zapOpen = null
  if (!wanted && id === 'media') { attached = []; showAttached() }
  if (!wanted && id === 'social') { confirmBoost.clear(); if (quoting) setReply(null) }
  showParts()
  show(current())
  $('part-' + id).focus()
}

function watch() {
  subs.forEach((sub) => sub.close())
  subs = []
  const authors = unique([me, ...follows])
  for (let i = 0; i < authors.length; i += 250) {
    subs.push(pool.subscribeMany(readRelays, { kinds: [1, 6], authors: authors.slice(i, i + 250), limit: 100 },
      { onevent: (ev) => add(feed, ev) }))
  }
  subs.push(pool.subscribeMany(readRelays, { kinds: [1], '#p': [me], limit: 100 },
    { onevent: (ev) => { if (ev.pubkey !== me) add(mentions, ev) } }))
}

async function start() {
  $('login').hidden = true
  $('app').hidden = false
  history.replaceState({ tab: 'feed', viewing: null, y: 0 }, '')
  muted = new Set(store.get('muted:' + me) || [])
  // Anything older than the first run counts as already seen.
  seenAhead = store.get('seenAhead:' + me) || []
  mentionsSeen = store.get('mentionsSeen:' + me) ?? Math.floor(Date.now() / 1000)
  store.set('mentionsSeen:' + me, mentionsSeen)
  store.set('parts', [...parts])
  showParts()
  showMuted()
  showNotify()
  const cache = store.get('cache')
  if (cache?.me === me) {
    follows = cache.follows
    readRelays = cache.read
    writeRelays = cache.write
    for (const [pk, name, face, pay, time] of cache.profiles) {
      if (name) names.set(pk, name)
      if (face) faces.set(pk, face)
      if (pay) payInfo.set(pk, pay)
      if (time) profileTimes.set(pk, time - 1)
    }
    showRelays()
    cache.feed.forEach((ev) => add(feed, ev))
    cache.mentions.forEach((ev) => add(mentions, ev))
    want(me)
    watch()
    render()
    status('Updating…')
  } else status('Loading your follows…')
  await refresh()
}

// Fetches the relay list and follows together, then resubscribes only if they changed.
async function refresh() {
  const override = store.get('relays')
  const lookup = override?.length ? override : [...DEFAULT_RELAYS, PROFILE_INDEX]
  const relayList = override?.length ? Promise.resolve(null) : latest(lookup, 10002)
  const contactList = latest(lookup, 3)
  const list = await relayList
  const relays = override?.length ? { read: override, write: override }
    : list || !readRelays ? relaysFrom(list) : { read: readRelays, write: writeRelays }
  let contacts = await contactList
  // Some people publish their follows only to their own relays.
  contacts ||= await latest(relays.read, 3)
  const next = contacts
    ? unique(contacts.tags.filter((t) => t[0] === 'p' && /^[0-9a-f]{64}$/.test(t[1] || '')).map((t) => t[1]))
    : follows || []
  const changed = !subs.length || String(next) !== String(follows) || String(relays.read) !== String(readRelays)
  follows = next
  if (contacts) store.set('contactsAt:' + me, contacts.created_at)
  readRelays = relays.read
  writeRelays = relays.write
  showRelays()
  want(me)
  if (changed) watch()
  status(follows.length ? '' : 'No follow list found, so the feed shows only your own posts.')
  render()
  loadMutes()
}

// Shows the mushroom until the Mentions tab has been looked at.
let mentionsSeen = 0, seenAhead = []
function markMentions() {
  const now = Math.floor(Date.now() / 1000)
  const fresh = [...mentions.values()].filter((ev) => !isMuted(ev.pubkey) && ev.created_at > mentionsSeen && ev.created_at <= now + 600 && !seenAhead.includes(ev.id))
  const looking = tab === 'mentions' && !viewing && !thread && !search && !document.hidden
  if (looking && fresh.length) {
    mentionsSeen = Math.min(now, Math.max(...fresh.map((ev) => ev.created_at)))
    store.set('mentionsSeen:' + me, mentionsSeen)
    // A sender's clock can run ahead; remember those by id so they do not come back as new.
    seenAhead = [...seenAhead, ...fresh.filter((ev) => ev.created_at > mentionsSeen).map((ev) => ev.id)].slice(-50)
    store.set('seenAhead:' + me, seenAhead)
  }
  $('mention-new').hidden = looking || !fresh.length
}

function add(map, ev) {
  if (map.has(ev.id)) return
  map.set(ev.id, ev)
  if (map === mentions && ev.created_at >= startedAt) notify(nameOf(ev.pubkey) + ' mentioned you', ev.content, ev.pubkey)
  want(ev.pubkey)
  scheduleRender()
}

let profileTimer
function want(pk) {
  if (asked.has(pk)) return
  asked.add(pk)
  wanted.add(pk)
  profileTimer ||= setTimeout(loadProfiles, 100)
}

async function loadProfiles() {
  profileTimer = null
  const batch = [...wanted].slice(0, 200)
  batch.forEach((pk) => wanted.delete(pk))
  if (wanted.size) profileTimer = setTimeout(loadProfiles, 300)
  const relays = unique([...readRelays || [], ...(store.get('relays') ? [] : [PROFILE_INDEX])])
  if (!relays.length) { batch.forEach((pk) => { asked.delete(pk) }); return }
  pool.subscribeManyEose(relays, { kinds: [0], authors: batch }, { maxWait: 5000, onevent: applyProfile })
}

function applyProfile(ev) {
    if ((profileTimes.get(ev.pubkey) || 0) >= ev.created_at) return
    try {
      const p = JSON.parse(ev.content)
      abouts.set(ev.pubkey, String(p.about || '').slice(0, 600))
      details.set(ev.pubkey, {
        nip05: String(p.nip05 || '').trim().slice(0, 200),
        website: String(p.website || '').trim().slice(0, 300),
        lud16: String(p.lud16 || '').trim().slice(0, 200),
      })
      payInfo.set(ev.pubkey, { lud16: String(p.lud16 || ''), lud06: String(p.lud06 || '') })
      profileTimes.set(ev.pubkey, ev.created_at)
      const name = String(p.display_name || p.name || '').trim().slice(0, 50)
      if (name) names.set(ev.pubkey, name)
      handles.set(ev.pubkey, String(p.name || '').trim().slice(0, 50))
      if (/^https:\/\/\S+$/.test(p.picture || '')) faces.set(ev.pubkey, p.picture)
      else faces.delete(ev.pubkey)
    } catch {}
    scheduleRender()
}

let renderTimer
function scheduleRender() {
  renderTimer ||= setTimeout(() => { renderTimer = null; render() }, 100)
  cacheTimer ||= setTimeout(saveCache, 1500)
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const IMAGE = /^https:\/\/[^?#]+\.(?:jpe?g|png|gif|webp|avif)(?:[?#].*)?$/i
const VIDEO = /^https:\/\/[^?#]+\.(?:mp4|webm|mov|m4v)(?:[?#].*)?$/i

const videosIn = (ev) => !on('media') ? [] : unique((ev.content.match(/https:\/\/[^\s<>"]+/g) || []).filter((u) => VIDEO.test(u))).slice(0, 4)

// Nothing is downloaded until play is pressed.
function video(ev, url) {
  const key = ev.id + url
  if (!pictures.has(key)) {
    const player = el('video')
    player.controls = true
    player.preload = 'none'
    player.src = url
    pictures.set(key, player)
  }
  return pictures.get(key)
}

function imagesIn(ev) {
  if (!on('media')) return []
  const tagged = ev.tags.filter((t) => t[0] === 'imeta' && t.some((f) => /^m image\//.test(f)))
    .map((t) => t.find((f) => f.startsWith('url '))?.slice(4))
  const linked = ev.content.match(/https:\/\/[^\s<>"]+/g) || []
  return unique([...linked.filter((u) => IMAGE.test(u) || tagged.includes(u)), ...tagged.filter((u) => u?.startsWith('https://'))]).slice(0, 8)
}

// Elements are kept between redraws so loaded pictures do not flicker or jump.
function picture(ev, url) {
  const key = ev.id + url
  if (pictures.has(key)) return pictures.get(key)
  const a = el('a', 'picture')
  a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'
  const img = el('img')
  img.referrerPolicy = 'no-referrer'
  img.loading = 'lazy'
  img.alt = 'Image in post'
  img.onerror = () => { a.className = ''; a.textContent = url; a.onclick = null }
  a.onclick = (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return
    e.preventDefault()
    $('big').src = url
    $('viewer').showModal()
  }
  img.src = url
  a.append(img)
  pictures.set(key, a)
  return a
}

function media(ev, urls) {
  const box = el('div')
  const warning = ev.tags.find((t) => t[0] === 'content-warning')
  if (warning && !revealed.has(ev.id)) {
    const show = el('button', 'quiet', `Show media (warning: ${String(warning[1] || 'sensitive').slice(0, 80)})`)
    show.onclick = () => { revealed.add(ev.id); render() }
    box.append(show)
  } else box.append(...urls.map((url) => VIDEO.test(url) ? video(ev, url) : picture(ev, url)))
  return box
}

// Note text is untrusted: it is only ever added as text nodes or http(s) links.
function body(text) {
  const box = el('div', 'body')
  for (const part of text.split(/(https?:\/\/[^\s<>"]+|nostr:(?:npub|nprofile|nevent|note)1[a-z0-9]+|(?<![\p{L}\p{N}_&/])#[\p{L}\p{N}_]+)/gu)) {
    if (/^https?:\/\//.test(part)) {
      const a = el('a', '', part)
      a.href = part; a.target = '_blank'; a.rel = 'noopener noreferrer'
      box.append(a)
    } else if (on('discover') && /^#[\p{L}\p{N}_]+$/u.test(part) && /\p{L}/u.test(part)) {
      const tag = el('button', 'tag', part)
      tag.type = 'button'
      tag.onclick = () => openSearch(part)
      box.append(tag)
    } else if (part.startsWith('nostr:n')) {
      try {
        const { type, data } = decode(part.slice(6))
        if (type === 'note' || type === 'nevent') {
          const a = el('a', '', 'quoted post')
          a.href = 'https://njump.me/' + part.slice(6); a.target = '_blank'; a.rel = 'noopener noreferrer'
          box.append(a)
        } else {
          const pk = type === 'npub' ? data : data.pubkey
          want(pk)
          box.append(el('span', 'mention', '@' + nameOf(pk)))
        }
      } catch { box.append(part) }
    } else box.append(part)
  }
  return box
}

function parentOf(ev) {
  const es = ev.tags.filter((t) => t[0] === 'e' && t[3] !== 'mention')
  return es.find((t) => t[3] === 'reply') || es.find((t) => t[3] === 'root') || es.at(-1)
}

// One element per post and picture, kept between redraws so it does not flicker.
function avatar(ev) {
  const url = faces.get(ev.pubkey) || ''
  const key = ev.id + url
  if (avatars.has(key)) return avatars.get(key)
  const blank = () => el('span', 'avatar', [...nameOf(ev.pubkey)][0].toUpperCase())
  if (!url) return blank()
  const img = el('img', 'avatar')
  img.referrerPolicy = 'no-referrer'
  img.loading = 'lazy'
  img.alt = ''
  img.onerror = () => { const b = blank(); avatars.set(key, b); img.replaceWith(b) }
  img.src = url
  avatars.set(key, img)
  return img
}

const find = (id) => feed.get(id) || mentions.get(id) || theirs.get(id) || threadPosts.get(id) || results.get(id) || originals.get(id)

// Fetches replied-to posts that are not already loaded, many in one request.
function seek(tag) {
  const [, id, hint] = tag
  if (!/^[0-9a-f]{64}$/.test(id) || find(id) || sought.has(id)) return
  sought.add(id)
  seeking.push({ id, hint: /^wss:\/\/\S+$/.test(hint || '') ? hint : null })
  seekTimer ||= setTimeout(() => {
    seekTimer = null
    const batch = seeking.splice(0)
    const relays = unique([...readRelays, ...batch.map((b) => b.hint).filter(Boolean).slice(0, 5)])
    pool.subscribeManyEose(relays, { ids: batch.map((b) => b.id) }, {
      maxWait: 5000,
      onevent: (ev) => {
        if (ev.kind !== 1) return
        originals.set(ev.id, ev)
        want(ev.pubkey)
        scheduleRender()
      },
      onclose: () => {
        batch.forEach((b) => { if (!find(b.id)) notFound.add(b.id) })
        scheduleRender()
      },
    })
  }, 100)
}

function quotesIn(ev) {
  const found = []
  for (const [ref, code] of ev.content.matchAll(/nostr:((?:nevent|note)1[a-z0-9]+)/g)) {
    try {
      const { type, data } = decode(code)
      const id = type === 'note' ? data : data.id
      if (!found.some((q) => q.id === id)) found.push({ ref, id, hint: data.relays?.[0] })
    } catch {}
  }
  return found.slice(0, 2)
}

// A boost carries a copy of the post. It is only trusted if the author's signature checks out.
function boostTarget(boost) {
  const tag = boost.tags.findLast((t) => t[0] === 'e')
  if (!tag || !/^[0-9a-f]{64}$/.test(tag[1])) return null
  if (!find(tag[1])) {
    try {
      const copy = JSON.parse(boost.content)
      if (copy.kind === 1 && copy.id === tag[1] && verifyEvent(copy)) { originals.set(copy.id, copy); want(copy.pubkey) }
    } catch {}
  }
  if (!find(tag[1])) seek(tag)
  return tag[1]
}

// One row per post, however many people boosted it.
function rows(map) {
  const list = new Map()
  for (const ev of map.values()) {
    const id = ev.kind === 6 ? boostTarget(ev) : ev.id
    const post = id && find(id)
    if (!post || isMuted(post.pubkey) || (ev.kind === 6 && isMuted(ev.pubkey))) continue
    const row = list.get(id) || { post, time: 0, by: [] }
    row.time = Math.max(row.time, ev.created_at)
    if (ev.kind === 6 && !row.by.includes(ev.pubkey)) row.by.push(ev.pubkey)
    list.set(id, row)
  }
  return [...list.values()].sort((a, b) => b.time - a.time).slice(0, showing)
}

const boosted = (id) => [...feed.values()].some((e) => e.kind === 6 && e.pubkey === me && e.tags.some((t) => t[0] === 'e' && t[1] === id))

async function boost(ev) {
  if (boosting.has(ev.id) || boosted(ev.id) || !writeRelays) return
  boosting.add(ev.id)
  confirmBoost.delete(ev.id)
  render()
  try {
    status('Waiting for your signer…')
    const { id, pubkey, created_at, kind, tags, content, sig } = ev
    const event = await signer.signEvent({
      kind: 6, created_at: Math.floor(Date.now() / 1000),
      tags: [['e', id, writeRelays[0]], ['p', pubkey]],
      content: JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig }),
    })
    const sent = await send(event)
    add(feed, event)
    status(`Boosted to ${sent} of ${writeRelays.length} relays.`)
  } catch (err) {
    status('Not boosted: ' + (err?.message || err))
  } finally {
    boosting.delete(ev.id)
    render()
  }
}

async function send(event) {
  const results = await Promise.allSettled(pool.publish(writeRelays, event))
  // nostr-tools resolves some connection failures with a message instead of rejecting.
  const sent = results.filter((r) => r.status === 'fulfilled' && !String(r.value).startsWith('connection failure')).length
  if (!sent) throw new Error('no relay accepted it')
  return sent
}

function originalCard(mention, parent) {
  const box = el('div', 'original')
  const ev = find(parent[1])
  if (ev && isMuted(ev.pubkey)) box.append(el('small', '', 'A post from someone you muted.'))
  else if (!ev) {
    box.append(el('small', '', notFound.has(parent[1]) ? 'Your relays do not have this post.' : 'Looking for the post…'))
  } else {
    // A separate id keeps these pictures apart from the same post shown elsewhere.
    const shown = { ...ev, id: mention.id + ev.id }
    const images = imagesIn(ev)
    const head = el('header')
    head.append(who(ev.pubkey, avatar(shown)), who(ev.pubkey, el('strong', '', nameOf(ev.pubkey))),
      el('time', '', new Date(ev.created_at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })))
    head.append(menu(ev, shown.id))
    const files = [...images, ...videosIn(ev)]
    box.append(head, ...folded(shown.id, files.reduce((text, url) => text.replaceAll(url, ''), ev.content).trim(),
      () => files.length ? [media(shown, files)] : []))
  }
  const link = el('a', '', 'Open on njump.me')
  link.href = 'https://njump.me/' + neventEncode({ id: parent[1] })
  link.target = '_blank'; link.rel = 'noopener noreferrer'
  // The menu has this link too, so only show it here when there is no post to open a menu on.
  if (!ev) box.append(link)
  return box
}

// Wraps a picture or name so that clicking it opens the profile.
function who(pk, child) {
  const button = el('button', 'who')
  button.type = 'button'
  button.title = 'View profile'
  button.setAttribute('aria-label', 'View profile of ' + nameOf(pk))
  button.onclick = () => openProfile(pk)
  button.append(child)
  return button
}

// Each view is an entry in the browser's history, so its Back and Forward buttons
// (and the ones on a mouse) move around the app.
const HOME = { viewing: null, thread: null, search: null, peer: null }
const current = () => ({ tab, viewing, thread, search, peer })
const here = () => ({ ...current(), y: window.scrollY })

function go(change) {
  history.replaceState(here(), '')
  const next = { ...current(), y: 0, ...change }
  history.pushState(next, '')
  return next
}

function show(state) {
  const next = { ...HOME, ...state }
  // History can hold views belonging to a component that has since been switched off.
  if (!on('discover')) next.search = null
  if (!on('dm')) { next.peer = null; if (next.tab === 'messages') next.tab = 'feed' }
  const moved = ['viewing', 'thread', 'search'].some((k) => next[k] !== current()[k])
  tab = next.tab || 'feed'
  peer = next.peer
  menuFor = null
  confirmUnfollow = null
  if (moved || !next.viewing) showing = 200
  if (moved) {
    viewing = next.viewing
    thread = next.thread
    search = next.search
    loadPage()
  }
  if (tab === 'messages') openMessages()
  if (peer) checkPeer(peer)
  render()
}

// Profiles, threads and searches are fetched only while they are on screen.
function loadPage() {
  pageSubs.forEach((sub) => sub.close())
  pageSubs = []
  theirs.clear()
  threadPosts.clear()
  results.clear()
  pageLoading = !!(viewing || thread || search)
  const loaded = () => { pageLoading = false; scheduleRender() }
  const listen = (relays, filter, map) => pageSubs.push(pool.subscribeMany(relays, filter,
    { onevent: (ev) => add(map, ev), oneose: loaded, maxWait: 6000 }))
  if (viewing) {
    asked.delete(viewing)
    want(viewing)
    listen(readRelays, { kinds: [1, 6], authors: [viewing], limit: 50 }, theirs)
  } else if (thread) {
    listen(readRelays, { ids: [thread] }, threadPosts)
    listen(readRelays, { kinds: [1], '#e': [thread], limit: 200 }, threadPosts)
  } else if (search?.startsWith('#')) {
    listen(unique([...readRelays, ...searchRelays()]), { kinds: [1], '#t': [search.slice(1).toLowerCase()], limit: 50 }, results)
  } else if (search) {
    listen(searchRelays(), { kinds: [1], search, limit: 50 }, results)
  }
}

const searchRelays = () => store.get('searchRelays') || SEARCH_RELAYS

function visit(change) {
  show(go(change))
  window.scrollTo(0, 0)
}

const openProfile = (pk) => { if (pk !== viewing) visit({ ...HOME, viewing: pk }) }
const openTab = (name) => { if (viewing || thread || search || peer || tab !== name) visit({ ...HOME, tab: name }) }
const openSearch = (query) => { if (query !== search) visit({ ...HOME, search: query }) }
const openThread = (ev) => {
  const root = ev.tags.find((t) => t[0] === 'e' && t[3] === 'root') || ev.tags.find((t) => t[0] === 'e' && t[3] !== 'mention')
  const id = root && /^[0-9a-f]{64}$/.test(root[1]) ? root[1] : ev.id
  if (id !== thread) visit({ ...HOME, thread: id })
}
const openChat = (pk) => visit({ ...HOME, tab: 'messages', peer: pk })

function onHistory(state) {
  if (!me || !readRelays || !state) return
  if (state.image) return display(state.image)
  if ($('viewer').open) $('viewer').close()
  show(state)
  window.scrollTo(0, state.y || 0)
}

// Asks the domain named in a NIP-05 address whether it really lists this key.
async function checkNip05(pk, address) {
  const key = pk + address
  if (checks.has(key)) return
  checks.set(key, 'checking…')
  const m = /^(?:([a-z0-9._+-]+)@)?([a-z0-9.-]+\.[a-z]{2,})$/i.exec(address)
  if (!m) { checks.set(key, 'not a valid address'); return scheduleRender() }
  const name = (m[1] || '_').toLowerCase()
  try {
    const res = await fetch(`https://${m[2]}/.well-known/nostr.json?name=${encodeURIComponent(name)}`,
      { redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000) })
    if (!res.ok) throw new Error()
    const data = await res.json()
    checks.set(key, data.names?.[name] === pk ? '✓ verified' : '✗ does not match this profile')
  } catch {
    checks.set(key, 'could not be checked')
  }
  scheduleRender()
}

function profileDetails(pk) {
  const box = el('dl', 'details')
  const add = (label, value) => { box.append(el('dt', '', label), el('dd', '', value)) }
  const { nip05, website, lud16 } = details.get(pk) || {}
  if (nip05) {
    checkNip05(pk, nip05)
    add('NIP-05', `${nip05.replace(/^_@/, '')} · ${checks.get(pk + nip05)}`)
  } else add('NIP-05', details.has(pk) ? 'none set' : 'no profile found yet')
  if (website) {
    box.append(el('dt', '', 'Website'))
    const value = el('dd')
    value.append(body(website))
    box.append(value)
  }
  if (lud16) add('Lightning', lud16)
  return box
}

function display(url) {
  $('big').src = url
  if (!$('viewer').open) $('viewer').showModal()
}

function enlarge(url) {
  go({ image: url, y: window.scrollY })
  display(url)
}

// On a profile, clicking the picture shows it full size.
function portrait(pk) {
  const child = avatar({ id: 'profile', pubkey: pk })
  if (child.tagName !== 'IMG') return child
  const button = el('button', 'who zoom')
  button.type = 'button'
  button.setAttribute('aria-label', 'Enlarge profile picture')
  button.onclick = () => enlarge(faces.get(pk))
  button.append(child)
  return button
}

function profileHeader(pk) {
  const box = el('section', 'profile')
  const back = el('button', 'quiet', '← Back')
  back.onclick = () => history.back()
  const head = el('header')
  head.append(portrait(pk), el('strong', '', nameOf(pk)))
  const npub = npubEncode(pk)
  const copy = el('button', 'quiet', 'Copy npub')
  copy.onclick = () => navigator.clipboard?.writeText(npub).then(() => status('Copied.'), () => status(npub))
  const link = el('a', '', 'Open on njump.me')
  link.href = 'https://njump.me/' + npub; link.target = '_blank'; link.rel = 'noopener noreferrer'
  const row = el('div', 'row')
  row.append(copy, link)
  if (pk !== me) {
    const following = follows?.includes(pk)
    const follow = el('button', 'quiet follow', !following ? 'Follow' : confirmUnfollow === pk ? 'Confirm unfollow' : 'Unfollow')
    follow.disabled = followBusy || !follows
    follow.onclick = () => {
      if (following && confirmUnfollow !== pk) { confirmUnfollow = pk; return render() }
      setFollow(pk, !following)
    }
    const mute = el('button', 'quiet', muted.has(pk) ? 'Unmute' : 'Mute')
    mute.onclick = () => setMuted(pk, !muted.has(pk))
    const chat = el('button', 'quiet', 'Message')
    chat.onclick = () => openChat(pk)
    row.prepend(...[on('social') && follow, mute, on('dm') && chat].filter(Boolean))
  }
  box.append(back, head, profileDetails(pk), body(abouts.get(pk) || ''), el('small', 'npub', npub), row)
  return box
}

const isLong = (text) => text.length > 500 || text.split('\n').length > 8

// A long post starts folded: its text is cut short, and pictures and quoted posts wait until it is opened.
function folded(key, text, extras) {
  const content = body(text)
  if (!isLong(text)) return [content, ...extras()]
  const open = unfolded.has(key)
  if (!open) content.classList.add('folded')
  const toggle = el('button', 'quiet fold', open ? '▴ Show less' : '▾ Show more')
  toggle.setAttribute('aria-expanded', open)
  toggle.onclick = () => { if (!unfolded.delete(key)) unfolded.add(key); render() }
  return [content, ...(open ? extras() : []), toggle]
}

async function copy(label, text) {
  try {
    await navigator.clipboard.writeText(text)
    status(label + ' copied.')
  } catch {
    status(`Could not copy. ${label}: ${text}`)
  }
}

function menu(ev, key) {
  const box = el('div', 'menu')
  const open = menuFor === key
  const dots = el('button', 'quiet dots', '⋮')
  dots.type = 'button'
  dots.setAttribute('aria-label', 'More options')
  dots.setAttribute('aria-expanded', open)
  dots.onclick = () => { menuFor = open ? null : key; render() }
  box.append(dots)
  if (!open) return box
  const relays = (writeRelays || []).slice(0, 2)
  const nevent = neventEncode({ id: ev.id, author: ev.pubkey, relays: ev.pubkey === me ? relays : [] })
  const { id, pubkey, created_at, kind, tags, content, sig } = ev
  const list = el('div', 'items')
  const item = (label, action) => {
    const button = el('button', '', label)
    button.type = 'button'
    button.onclick = () => { menuFor = null; action(); render() }
    list.append(button)
  }
  item('Copy post ID', () => copy('Post ID', nevent))
  item('Copy post ID (hex)', () => copy('Hex ID', id))
  item('Copy author npub', () => copy('npub', npubEncode(pubkey)))
  item('Copy post link', () => copy('Link', 'https://njump.me/' + nevent))
  item('Copy text', () => copy('Text', content))
  item('Copy raw event', () => copy('Raw event', JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig }, null, 2)))
  if (pubkey !== me) item(muted.has(pubkey) ? 'Unmute author' : 'Mute author', () => setMuted(pubkey, !muted.has(pubkey)))
  item('Open on njump.me', () => window.open('https://njump.me/' + nevent, '_blank', 'noopener,noreferrer'))
  box.append(list)
  return box
}

function note(ev, inThread) {
  const card = el('article')
  card.dataset.id = ev.id
  const head = el('header')
  const when = new Date(ev.created_at * 1000)
  head.append(who(ev.pubkey, avatar(ev)), who(ev.pubkey, el('strong', '', nameOf(ev.pubkey))), el('time', '', when.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })))
  head.append(menu(ev, ev.id))
  card.append(head)
  const parent = parentOf(ev)
  if (!inThread && parent && /^[0-9a-f]{64}$/.test(parent[1])) {
    seek(parent)
    const original = find(parent[1])
    card.append(el('div', 'context', original ? `↳ replying to ${nameOf(original.pubkey)}` : '↳ a reply'),
      originalCard({ id: ev.id + 'p' }, parent))
  }
  const images = [...imagesIn(ev), ...videosIn(ev)]
  const quotes = quotesIn(ev)
  card.append(...folded(ev.id, [...images, ...quotes.map((q) => q.ref)].reduce((text, part) => text.replaceAll(part, ''), ev.content).trim(), () => [
    ...(images.length ? [media(ev, images)] : []),
    ...quotes.map((q) => {
      seek(['q', q.id, q.hint])
      return originalCard({ id: ev.id + 'q' }, ['q', q.id])
    }),
  ]))
  const reply = el('button', 'quiet', 'Reply')
  reply.onclick = () => setReply(ev)
  card.append(reply)
  const quote = el('button', 'quiet quote', 'Quote')
  quote.onclick = () => setQuote(ev)
  const done = boosted(ev.id)
  const again = el('button', 'quiet boost', done ? '↻ Boosted' : confirmBoost.has(ev.id) ? 'Confirm boost' : '↻ Boost')
  again.disabled = done || boosting.has(ev.id) || ev.tags.some((t) => t[0] === '-')
  // Two clicks, because a boost is public and hard to take back.
  again.onclick = () => {
    if (confirmBoost.has(ev.id)) return boost(ev)
    confirmBoost.add(ev.id)
    render()
  }
  if (on('social')) card.append(quote, again)
  if (on('social')) askReactions(ev.id)
  const likes = reactions.get(ev.id)
  const mine = likes?.has(me)
  const like = el('button', 'quiet like', `${mine ? '♥' : '♡'} ${likes?.size || 'Like'}`)
  like.setAttribute('aria-label', mine ? 'Liked' : 'Like')
  like.disabled = mine || liking.has(ev.id)
  like.onclick = () => react(ev)
  const whole = el('button', 'quiet open-thread', 'Thread')
  whole.onclick = () => openThread(ev)
  if (on('social')) card.append(like)
  if (!inThread) card.append(whole)
  if (on('zaps') && ev.pubkey !== me && payUrl(payInfo.get(ev.pubkey))) {
    const zap = el('button', 'quiet zap', '⚡ Zap')
    zap.disabled = zapping.has(ev.id)
    zap.onclick = () => {
      if (!store.get('wallet')) {
        $('wallet-box').open = true
        $('wallet').focus()
        status('Connect a wallet first: paste its NWC link under Zaps.')
        return
      }
      zapOpen = zapOpen?.id === ev.id ? null : { id: ev.id, sats: '21' }
      render()
    }
    card.append(zap)
    if (zapOpen?.id === ev.id) card.append(zapForm(ev))
  }
  return card
}

function zapForm(ev) {
  const form = el('form', 'zapform')
  const { lud16 } = payInfo.get(ev.pubkey)
  const input = el('input')
  input.type = 'number'; input.min = '1'; input.step = '1'; input.required = true
  input.value = zapOpen.sats
  input.oninput = () => { zapOpen.sats = input.value }
  const pay = el('button', '', zapping.has(ev.id) ? 'Paying…' : 'Pay sats')
  pay.disabled = zapping.has(ev.id)
  form.append(el('small', '', `To ${nameOf(ev.pubkey)}${lud16 ? ' (' + lud16 + ')' : ''}`), input, pay)
  form.onsubmit = (e) => { e.preventDefault(); sendZap(ev, Number(input.value)) }
  return form
}

async function sendZap(ev, sats) {
  const wallet = store.get('wallet')
  if (!wallet || zapping.has(ev.id) || !Number.isSafeInteger(sats) || sats < 1) return
  zapping.add(ev.id)
  render()
  try {
    status('Preparing the zap. Your signer may ask you to approve it.')
    const invoice = await zapInvoice({
      url: payUrl(payInfo.get(ev.pubkey)), sats, recipient: ev.pubkey, note: ev.id,
      relays: unique([...writeRelays, ...readRelays]).slice(0, 5),
      sign: (event) => signer.signEvent(event),
    })
    status('Paying…')
    await payInvoice(pool, wallet, invoice)
    zapOpen = null
    status(`Zapped ${sats} sats to ${nameOf(ev.pubkey)}.`)
  } catch (err) {
    zapOpen = null
    status(err instanceof Unknown
      ? `The zap may or may not have gone through (${err.message}). Check your wallet before trying again.`
      : 'Not zapped: ' + (err?.message || err))
  } finally {
    zapping.delete(ev.id)
    render()
  }
}

function showWallet() {
  const wallet = store.get('wallet')
  $('wallet-form').hidden = !!wallet
  $('wallet-on').hidden = !wallet
}

function connectWallet(e) {
  e.preventDefault()
  const wallet = parseWallet($('wallet').value)
  if (!wallet) return status('That is not a complete nostr+walletconnect:// link.')
  if (!store.set('wallet', wallet)) return status('This browser would not save the wallet link.')
  $('wallet').value = ''
  showWallet()
  status('Wallet connected.')
}

function postCards(map) {
  return rows(map).map(({ post, by }) => {
    const card = note(post)
    if (by.length) card.prepend(el('div', 'context', `↻ ${by.slice(0, 3).map(nameOf).join(', ')} boosted`))
    return card
  })
}

function heading(title) {
  const box = el('section', 'page')
  const back = el('button', 'quiet', '← Back')
  back.onclick = () => history.back()
  box.append(back, el('strong', '', title))
  return box
}

// Replies are placed under what they answer, a step further in each time.
function threadCards() {
  const posts = [...threadPosts.values()].filter((ev) => ev.kind === 1).sort((a, b) => a.created_at - b.created_at)
  const children = new Map()
  for (const ev of posts) {
    if (ev.id === thread) continue
    const parent = parentOf(ev)?.[1]
    const under = threadPosts.has(parent) && parent !== ev.id ? parent : thread
    if (!children.has(under)) children.set(under, [])
    children.get(under).push(ev)
  }
  const cards = [], done = new Set()
  const walk = (ev, depth) => {
    if (done.has(ev.id)) return
    done.add(ev.id)
    if (!isMuted(ev.pubkey)) {
      const card = note(ev, true)
      card.style.marginLeft = Math.min(depth, 6) * 14 + 'px'
      cards.push(card)
    }
    for (const child of children.get(ev.id) || []) walk(child, depth + 1)
  }
  if (threadPosts.has(thread)) walk(threadPosts.get(thread), 0)
  else for (const ev of children.get(thread) || []) walk(ev, 1)
  return cards
}

function render() {
  const inMessages = tab === 'messages' && !viewing && !thread && !search
  const typing = document.activeElement?.closest?.('.zapform')
  const startingChat = document.activeElement?.id === 'new-chat'
  let top = [], list
  if (viewing) { top = [profileHeader(viewing)]; list = postCards(theirs) }
  else if (thread) { top = [heading('Thread')]; list = threadCards() }
  else if (search) { top = [heading(search.startsWith('#') ? search : `Search: ${search}`)]; list = postCards(results) }
  else if (inMessages) list = peer ? conversation(peer) : inbox()
  else list = postCards(tab === 'feed' ? feed : mentions)
  if (!list.length) list = [el('p', 'empty', pageLoading ? 'Loading…' : 'Nothing here yet.')]
  else if (!thread && !search && !inMessages) {
    const older = el('button', 'quiet older', olderBusy ? 'Loading…' : 'Load older')
    older.disabled = olderBusy
    older.onclick = loadOlder
    list.push(older)
  }
  $('notes').replaceChildren(...top, ...list)
  if (typing) $('notes').querySelector('.zapform input')?.focus()
  if (startingChat) $('new-chat')?.focus()
  $('compose').hidden = inMessages
  if (!$('people').hidden) suggest()
  markMentions()
  $('dm-compose').hidden = !(inMessages && peer)
  showSendState()
  const plain = !viewing && !thread && !search
  for (const name of ['feed', 'mentions', 'messages']) $('tab-' + name).classList.toggle('on', plain && tab === name)
}

async function loadOlder() {
  if (olderBusy) return
  const map = viewing ? theirs : tab === 'feed' ? feed : mentions
  if (!map.size) return
  olderBusy = true
  render()
  const until = Math.min(...[...map.values()].map((ev) => ev.created_at)) - 1
  const filters = viewing ? [{ kinds: [1, 6], authors: [viewing] }]
    : tab === 'mentions' ? [{ kinds: [1], '#p': [me] }]
    : []
  if (!viewing && tab === 'feed') {
    const authors = unique([me, ...follows])
    for (let i = 0; i < authors.length; i += 250) filters.push({ kinds: [1, 6], authors: authors.slice(i, i + 250) })
  }
  const before = map.size
  await Promise.all(filters.map((filter) => new Promise((resolve) => {
    pool.subscribeManyEose(readRelays, { ...filter, until, limit: 50 }, {
      maxWait: 6000,
      onevent: (ev) => { if (!(map === mentions && ev.pubkey === me)) add(map, ev) },
      onclose: resolve,
    })
  })))
  showing += map.size - before
  olderBusy = false
  if (map.size === before) status('No older posts found on your relays.')
  render()
}

// ---- likes: fetched after the posts, in batches

function askReactions(id) {
  if (reacted.has(id)) return
  reacted.add(id)
  reactionQueue.push(id)
  reactionTimer ||= setTimeout(() => {
    reactionTimer = null
    const ids = reactionQueue.splice(0)
    for (let i = 0; i < ids.length; i += 100) {
      pool.subscribeManyEose(readRelays, { kinds: [7], '#e': ids.slice(i, i + 100), limit: 500 }, { maxWait: 5000, onevent: addReaction })
    }
  }, 700)
}

function addReaction(ev) {
  const id = ev.tags.findLast((t) => t[0] === 'e')?.[1]
  if (!id || ev.content === '-') return
  if (!reactions.has(id)) reactions.set(id, new Set())
  if (reactions.get(id).has(ev.pubkey)) return
  reactions.get(id).add(ev.pubkey)
  scheduleRender()
}

async function react(ev) {
  if (liking.has(ev.id) || reactions.get(ev.id)?.has(me)) return
  liking.add(ev.id)
  render()
  try {
    const event = await signer.signEvent({
      kind: 7, content: '+', created_at: Math.floor(Date.now() / 1000),
      tags: [['e', ev.id], ['p', ev.pubkey], ['k', String(ev.kind)]],
    })
    await send(event)
    addReaction(event)
    status('Liked.')
  } catch (err) {
    status('Not liked: ' + (err?.message || err))
  } finally {
    liking.delete(ev.id)
    render()
  }
}

// ---- mute: kept on this computer; your published mute list is honoured but never changed

const isMuted = (pk) => pk !== me && (muted.has(pk) || publicMutes.has(pk))

function setMuted(pk, on) {
  if (on) muted.add(pk)
  else muted.delete(pk)
  store.set('muted:' + me, [...muted])
  status(on ? `Muted ${nameOf(pk)} on this computer.` : publicMutes.has(pk) ? 'Still on your published mute list.' : `Unmuted ${nameOf(pk)}.`)
  showMuted()
  render()
}

async function loadMutes() {
  const list = await latest(unique([...readRelays, ...writeRelays]), 10000)
  publicMutes = new Set((list?.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]))
  if (publicMutes.size) { showMuted(); render() }
}

function showMuted() {
  $('muted').replaceChildren(...unique([...muted, ...publicMutes]).map((pk) => {
    const row = el('div', 'file')
    const undo = el('button', 'quiet', 'Unmute')
    undo.type = 'button'
    undo.onclick = () => setMuted(pk, false)
    want(pk)
    row.append(el('small', '', nameOf(pk)))
    if (muted.has(pk)) row.append(undo)
    else row.append(el('small', '', 'on your published list'))
    return row
  }))
  if (!muted.size && !publicMutes.size) $('muted').textContent = 'Nobody is muted.'
}

// ---- following. The follow list is one event, so a change replaces all of it.

const lookupRelays = () => store.get('relays') || [...DEFAULT_RELAYS, PROFILE_INDEX]

// Publishing over a list we could not read would erase it, so most of the relays must answer first.
async function newestOwn(kind) {
  const relays = unique([...lookupRelays(), ...writeRelays])
  const up = await Promise.allSettled(relays.map((url) => pool.ensureRelay(url, { connectionTimeout: 5000 })))
  if (up.filter((r) => r.status === 'fulfilled').length < Math.ceil(relays.length / 2)) throw new Error('too few relays answered to change it safely')
  const events = await pool.querySync(relays, { kinds: [kind], authors: [me] }, { maxWait: 7000 })
  return { relays, event: events.sort((a, b) => b.created_at - a.created_at)[0] }
}

async function publishTo(from, relays, event, options) {
  const sent = (await Promise.allSettled(from.publish(relays, event, options)))
    .filter((r) => r.status === 'fulfilled' && !String(r.value).startsWith('connection failure')).length
  return sent
}

async function setFollow(pk, on) {
  if (followBusy) return
  followBusy = true
  confirmUnfollow = null
  render()
  try {
    status('Fetching your newest follow list…')
    const { relays, event: old } = await newestOwn(3)
    if (!old) throw new Error('your follow list was not found, so nothing was changed')
    if (old.created_at < (store.get('contactsAt:' + me) || 0)) throw new Error('the relays only have an older copy of your list, so nothing was changed')
    const tags = old.tags.filter((t) => !(t[0] === 'p' && t[1] === pk))
    if (on) tags.push(['p', pk])
    status('Waiting for your signer…')
    const event = await signer.signEvent({
      kind: 3, content: old.content, tags, created_at: Math.max(Math.floor(Date.now() / 1000), old.created_at + 1),
    })
    if (!await publishTo(pool, relays, event)) throw new Error('no relay accepted it')
    store.set('contactsAt:' + me, event.created_at)
    follows = unique(tags.filter((t) => t[0] === 'p' && /^[0-9a-f]{64}$/.test(t[1] || '')).map((t) => t[1]))
    if (!on) for (const [id, ev] of feed) if (ev.pubkey === pk) feed.delete(id)
    watch()
    saveCache()
    status(`${on ? 'Following' : 'Unfollowed'} ${nameOf(pk)}. You follow ${follows.length}.`)
  } catch (err) {
    status('Follow list not changed: ' + (err?.message || err))
  } finally {
    followBusy = false
    render()
  }
}

// ---- desktop notifications, while the page is open

function showNotify() {
  const on = store.get('notify') && window.Notification?.permission === 'granted'
  $('notify').textContent = on ? '🔔 On' : '🔕 Off'
  $('notify').setAttribute('aria-label', on ? 'Turn notifications off' : 'Turn notifications on')
}

async function toggleNotify() {
  if (store.get('notify') && window.Notification?.permission === 'granted') store.set('notify', false)
  else {
    const answer = await window.Notification?.requestPermission().catch(() => 'denied')
    store.set('notify', answer === 'granted')
    if (answer !== 'granted') status('Your browser did not allow notifications for this page.')
  }
  showNotify()
}

function notify(title, text, from) {
  if (!document.hidden || !store.get('notify') || isMuted(from) || window.Notification?.permission !== 'granted') return
  try { new Notification(title, { body: text.slice(0, 120) }) } catch {}
}

// ---- private messages (NIP-17). Nothing is saved: they are decrypted again each time the page opens.

const chats = new Map(), seenWraps = new Set(), peerRelays = new Map()
let dmStarted = false, myDmRelays = null, dmRelayEvent = null, dmState = 'Loading…', dmSub = null
let queue = [], decrypting = false, failures = 0, live = false
const relayChecks = new Map(), sends = new Map()
const dmPool = new SimplePool()
dmPool.enableReconnect = true
const signAuth = (event) => signer.signEvent(event)
// DM relays may ask who is connecting before they hand anything over.
dmPool.automaticallyAuth = () => signAuth

const relayTags = (ev) => unique((ev?.tags || []).filter((t) => t[0] === 'relay' && isRelay(t[1] || '')).map((t) => t[1])).slice(0, 5)

async function fetchDmRelays(pk) {
  const relays = unique([...lookupRelays(), ...readRelays])
  const events = await pool.querySync(relays, { kinds: [10050], authors: [pk] }, { maxWait: 6000 })
  return events.sort((a, b) => b.created_at - a.created_at)[0]
}

async function openMessages() {
  if (dmStarted) return
  dmStarted = true
  dmState = 'Looking for your DM relays…'
  const found = await fetchDmRelays(me)
  // Switched off, or off and on again, while looking.
  if (!on('dm') || dmSub) return
  dmRelayEvent = found
  myDmRelays = relayTags(dmRelayEvent)
  listenForMessages()
  render()
}

function listenForMessages() {
  dmSub?.close()
  dmSub = null
  live = false
  if (!myDmRelays.length) { dmState = ''; return }
  dmState = 'Connecting to your DM relays…'
  dmSub = dmPool.subscribeMany(myDmRelays, { kinds: [1059], '#p': [me], limit: 60 }, {
    onauth: signAuth,
    maxWait: 8000,
    onevent: (envelope) => {
      if (seenWraps.has(envelope.id)) return
      seenWraps.add(envelope.id)
      queue.push({ envelope, fresh: live })
      decryptNext()
    },
    oneose: () => { live = true; if (!decrypting && !queue.length) { dmState = ''; render() } },
  })
}

// One at a time, so the signer is not flooded with requests.
async function decryptNext() {
  if (decrypting || failures >= 3) return
  decrypting = true
  while (queue.length && failures < 3) {
    const item = queue.shift()
    dmState = `Decrypting ${queue.length + 1} message${queue.length ? 's' : ''}. Your signer may ask you to approve.`
    render()
    try {
      const msg = await unwrap(signer, item.envelope)
      if (!on('dm')) break
      failures = 0
      const other = msg.pubkey === me ? msg.tags.find((t) => t[0] === 'p')?.[1] : msg.pubkey
      if (other) {
        keep(other, msg)
        if (item.fresh && msg.pubkey !== me && msg.created_at >= startedAt) notify('New message from ' + nameOf(other), 'Open Pocket Nostr to read it.', other)
      }
    } catch (err) {
      // Junk addressed to you is skipped; a signer that keeps refusing stops the queue.
      if (!(err instanceof NotAMessage) && !(err instanceof SyntaxError) && ++failures >= 3) queue.unshift(item)
    }
  }
  decrypting = false
  dmState = failures >= 3 ? 'Your signer refused or did not answer.' : ''
  render()
}

function keep(other, msg) {
  if (!chats.has(other)) chats.set(other, new Map())
  chats.get(other).set(msg.id, msg)
  want(other)
}

let newChatDraft = ''
function inbox() {
  const out = [el('p', 'empty', dmState)]
  if (failures >= 3) {
    const again = el('button', 'quiet', 'Try again')
    again.onclick = () => { failures = 0; decryptNext() }
    out.push(again)
  }
  const start = el('form', 'row')
  const input = el('input')
  input.id = 'new-chat'
  input.placeholder = 'npub1… to start a message'
  input.value = newChatDraft
  input.oninput = () => { newChatDraft = input.value }
  start.append(input, el('button', 'quiet', 'Open'))
  start.onsubmit = (e) => {
    e.preventDefault()
    const pk = keyFrom(input.value)
    if (pk) { newChatDraft = ''; openChat(pk) }
    else status('That is not an npub.')
  }
  out.push(start)
  const latestOf = (map) => [...map.values()].reduce((a, b) => (a.created_at > b.created_at ? a : b))
  for (const [pk, map] of [...chats].filter(([pk]) => !isMuted(pk)).sort((a, b) => latestOf(b[1]).created_at - latestOf(a[1]).created_at)) {
    const last = latestOf(map)
    const row = el('button', 'chat')
    row.append(el('strong', '', nameOf(pk)), el('span', '', (last.pubkey === me ? 'You: ' : '') + last.content.slice(0, 80)), el('time', '', stamp(last.created_at)))
    row.onclick = () => openChat(pk)
    out.push(row)
  }
  if (myDmRelays) out.push(dmSetup())
  return out
}

const stamp = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })

function keyFrom(text) {
  try {
    const { type, data } = decode(text.trim().replace(/^nostr:/, ''))
    return type === 'npub' ? data : type === 'nprofile' ? data.pubkey : null
  } catch { return null }
}

async function checkPeer(pk) {
  want(pk)
  if (peerRelays.get(pk)?.length) return
  peerRelays.set(pk, null)
  peerRelays.set(pk, relayTags(await fetchDmRelays(pk)))
  render()
}

function conversation(pk) {
  const head = heading(nameOf(pk))
  const theirRelays = peerRelays.get(pk)
  const can = el('p', 'empty', !theirRelays ? 'Checking whether they can receive messages…'
    : theirRelays.length ? 'They receive messages on ' + theirRelays.join(', ')
    : 'They have not published DM relays, so they cannot receive messages here.')
  const out = [head, can]
  if (dmState) out.push(el('p', 'empty', dmState))
  if (myDmRelays && !myDmRelays.length) out.push(dmSetup())
  for (const msg of [...(chats.get(pk)?.values() || [])].sort((a, b) => a.created_at - b.created_at)) {
    const bubble = el('div', msg.pubkey === me ? 'bubble mine' : 'bubble')
    bubble.append(body(msg.content), el('time', '', stamp(msg.created_at)))
    const sent = sends.get(msg.id)
    if (sent) {
      bubble.append(el('small', 'delivery', sent.text))
      if (sent.failed) {
        const retry = el('button', 'quiet', 'Retry')
        retry.onclick = () => deliver(msg.id)
        bubble.append(retry)
      }
    }
    out.push(bubble)
  }
  return out
}

function showSendState() {
  if ($('dm-compose').hidden) return
  $('dm-send').disabled = sendingDm || !peerRelays.get(peer)?.length || !myDmRelays?.length
}

let sendingDm = false
async function sendDm(e) {
  e?.preventDefault()
  const to = peer, text = $('dm-text').value.trim()
  if (!text || sendingDm || !peerRelays.get(to)?.length || !myDmRelays?.length) return
  sendingDm = true
  showSendState()
  try {
    status('Encrypting. Your signer may ask you to approve.')
    const msg = message(me, to, text)
    const theirs = await wrap(signer, to, msg)
    const own = to === me ? theirs : await wrap(signer, me, msg)
    seenWraps.add(own.id)
    sends.set(msg.id, { to, theirs, own, text: 'Sending…' })
    keep(to, msg)
    $('dm-text').value = ''
    status('')
    render()
    await deliver(msg.id)
  } catch (err) {
    status('Not sent: ' + (err?.message || err) + '. Your text is still here.')
  } finally {
    sendingDm = false
    showSendState()
  }
}

// Sends the same wrapped copies again on retry, so nothing needs signing twice.
async function deliver(id) {
  const item = sends.get(id)
  item.failed = false
  item.text = 'Sending…'
  render()
  const relays = peerRelays.get(item.to)
  const [theirs, own] = await Promise.all([
    publishTo(dmPool, relays, item.theirs, { onauth: signAuth }),
    publishTo(dmPool, myDmRelays, item.own, { onauth: signAuth }),
  ])
  item.failed = !theirs
  item.text = theirs ? `Accepted by ${theirs} of ${relays.length} of their relays${own ? '' : ', but your own copy was not saved'}` : 'Not sent: none of their relays accepted it.'
  render()
}

function dmSetup() {
  const box = el('details', 'dm-setup')
  box.open = !myDmRelays.length || dmSetupOpen
  box.ontoggle = () => { dmSetupOpen = box.open }
  box.append(el('summary', '', 'My DM relays'))
  box.append(el('p', '', myDmRelays.length ? 'This list is public. Two or three relays are enough.' : 'You have no DM relay list yet, so people cannot message you. Add one or two.'))
  for (const url of myDmRelays) {
    const row = el('div', 'file')
    const remove = el('button', 'quiet', 'Remove')
    remove.onclick = () => changeDmRelay(url, false)
    remove.disabled = dmRelayBusy
    row.append(el('span', '', url), remove)
    box.append(row)
  }
  for (const url of DM_SUGGESTIONS.filter((u) => !myDmRelays.includes(u))) {
    if (!relayChecks.has(url)) checkRelay(url)
    const row = el('div', 'file')
    const add = el('button', 'quiet', 'Add')
    add.setAttribute('aria-label', 'Add ' + url)
    add.disabled = dmRelayBusy
    add.onclick = () => changeDmRelay(url, true)
    row.append(el('span', '', `${url} · ${relayChecks.get(url)}`), add)
    box.append(row)
  }
  return box
}
let dmSetupOpen = false, dmRelayBusy = false

async function checkRelay(url) {
  relayChecks.set(url, 'checking…')
  try {
    await pool.ensureRelay(url, { connectionTimeout: 6000 })
    relayChecks.set(url, '✓ answers')
  } catch {
    relayChecks.set(url, '✗ no answer')
  }
  scheduleRender()
}

async function changeDmRelay(url, on) {
  if (dmRelayBusy) return
  dmRelayBusy = true
  dmSetupOpen = true
  render()
  try {
    status('Checking your current list…')
    const { relays, event: old } = await newestOwn(10050)
    if (!old && dmRelayEvent) throw new Error('your existing list could not be read')
    const tags = (old?.tags || []).filter((t) => !(t[0] === 'relay' && t[1] === url))
    if (on) tags.push(['relay', url])
    status('Waiting for your signer…')
    const event = await signer.signEvent({
      kind: 10050, content: old?.content || '', tags, created_at: Math.max(Math.floor(Date.now() / 1000), (old?.created_at || 0) + 1),
    })
    if (!await publishTo(pool, relays, event)) throw new Error('no relay accepted it')
    dmRelayEvent = event
    myDmRelays = relayTags(event)
    failures = 0
    listenForMessages()
    status('DM relay list published.')
  } catch (err) {
    status('DM relay list not changed: ' + (err?.message || err))
  } finally {
    dmRelayBusy = false
    render()
  }
}

function compose(reply, quote) {
  replyTo = reply
  quoting = quote
  const ev = reply || quote
  $('replying').hidden = !ev
  if (ev) {
    $('replying-to').textContent = (reply ? 'Replying to ' : 'Quoting ') + nameOf(ev.pubkey)
    $('text').focus()
    window.scrollTo(0, 0)
  }
}
const setReply = (ev) => compose(ev, null)
const setQuote = (ev) => compose(null, ev)

function replyTags(parent) {
  const root = parent.tags.find((t) => t[0] === 'e' && t[3] === 'root')
    || parent.tags.find((t) => t[0] === 'e' && t[3] !== 'mention')
  const tags = root
    ? [['e', root[1], root[2] || '', 'root'], ['e', parent.id, '', 'reply']]
    : [['e', parent.id, '', 'root']]
  const people = unique([parent.pubkey, ...parent.tags.filter((t) => t[0] === 'p').map((t) => t[1])])
  return [...tags, ...people.filter((pk) => pk && pk !== me).map((pk) => ['p', pk])]
}

function showAttached() {
  $('attached').replaceChildren(...attached.map((file) => {
    const row = el('div', 'file')
    const asIs = CLEANED.includes(file.type) ? '' : ' · sent as is, may contain location or other hidden details'
    const remove = el('button', 'quiet', 'Remove')
    remove.type = 'button'
    remove.disabled = posting
    remove.onclick = () => { attached = attached.filter((f) => f !== file); showAttached() }
    row.append(el('small', '', `${file.name} (${Math.ceil(file.size / 1024)} KB)${asIs}`), remove)
    return row
  }))
}

function attach(files) {
  if (posting) return
  for (const file of files) {
    if (file.size > MAX_BYTES) status(`${file.name} is over 20 MB, so it was not attached.`)
    else attached.push(file)
  }
  $('file').value = ''
  showAttached()
}

async function mediaServers() {
  if (servers) return servers
  const list = await latest(unique([...readRelays, ...writeRelays]), 10063)
  const own = (list?.tags || []).filter((t) => t[0] === 'server' && /^https:\/\/[^\s/]+/.test(t[1] || '') && URL.canParse(t[1])).map((t) => t[1])
  return servers = own.length ? own.slice(0, 3) : DEFAULT_SERVERS
}

const hashtags = (text) => unique([...text.matchAll(/(?<![\p{L}\p{N}_&/])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu)].map((m) => m[1].toLowerCase())).map((t) => ['t', t])

// ---- tagging people. The box shows @name; the post itself carries their key.
const tagged = new Map()
let picking = null, dismissed = -1

const plainName = (pk) => nameOf(pk).replace(/\s+/g, ' ').replace(/^@+/, '')

function matches(query) {
  const q = query.toLowerCase()
  const score = (pk) => {
    const known = [names.get(pk), handles.get(pk)].filter(Boolean).map((n) => n.toLowerCase().replace(/^@+/, ''))
    if (!known.length) return 0
    const fit = known.some((n) => n.startsWith(q)) ? 3 : known.some((n) => n.split(/\s+/).some((w) => w.startsWith(q))) ? 2 : known.some((n) => n.includes(q)) ? 1 : 0
    return fit && fit + (follows?.includes(pk) ? 3 : 0)
  }
  return unique([...follows || [], ...names.keys()]).filter((pk) => pk !== me && !isMuted(pk))
    .map((pk) => [pk, score(pk)]).filter(([, n]) => n).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([pk]) => pk)
}

function closePeople() {
  picking = null
  $('people').hidden = true
  $('text').removeAttribute('aria-activedescendant')
}

// Offers names while the cursor is at the end of an @word.
function suggest() {
  const box = $('text')
  const word = box.selectionStart === box.selectionEnd && box.value.slice(0, box.selectionStart).match(/(?<![^\s([{"'])@([^\s@]{0,30})$/)
  if (!word || document.activeElement !== box) { dismissed = -1; return closePeople() }
  if (word.index === dismissed) return closePeople()
  follows?.forEach(want)
  const list = matches(word[1])
  if (!list.length) return closePeople()
  const chosen = picking?.query === word[1] && list.includes(picking.chosen) ? picking.chosen : list[0]
  picking = { start: word.index, end: box.selectionStart, query: word[1], list, chosen }
  $('people').replaceChildren(...list.map((pk) => {
    const row = el('div', 'person')
    row.id = 'person-' + pk
    row.setAttribute('role', 'option')
    row.setAttribute('aria-selected', pk === chosen)
    // Names are not unique, so part of the key is shown too.
    row.append(avatar({ id: 'person' + pk, pubkey: pk }), el('span', '', plainName(pk)), el('small', '', (follows?.includes(pk) ? 'Following · ' : '') + npubEncode(pk).slice(0, 12) + '…'))
    // Keeps the cursor in the text box.
    row.onmousedown = (e) => e.preventDefault()
    row.onclick = () => tagPerson(pk)
    return row
  }))
  $('people').hidden = false
  box.setAttribute('aria-activedescendant', 'person-' + chosen)
}

function tagPerson(pk) {
  let label = '@' + plainName(pk)
  if (tagged.has(label) && tagged.get(label) !== pk) label += '-' + npubEncode(pk).slice(5, 13)
  tagged.set(label, pk)
  $('text').setRangeText(label + ' ', picking.start, picking.end, 'end')
  closePeople()
  $('text').focus()
}

function peopleKey(e) {
  if (!picking || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  const { list, chosen } = picking
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    picking.chosen = list[(list.indexOf(chosen) + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]
    suggest()
  } else if (e.key === 'Enter' || e.key === 'Tab') tagPerson(chosen)
  else if (e.key === 'Escape') { dismissed = picking.start; closePeople() }
  else return
  e.preventDefault()
}

// Turns chosen @names and pasted npubs into nostr: links, and lists who they point to.
function withPeople(text) {
  const people = []
  const labels = [...tagged.keys()].sort((a, b) => b.length - a.length).map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(`https?://\\S+|(?<![\\p{L}\\p{N}_/])(?:${[...labels, '(?:nostr:|@)?(?:npub|nprofile)1[a-z0-9]+'].join('|')})(?![\\p{L}\\p{N}_])`, 'gu')
  const content = text.replace(pattern, (found) => {
    if (/^https?:/.test(found)) return found
    const code = found.replace(/^(?:nostr:|@)/, '')
    const pk = tagged.get(found) || keyFrom(code)
    if (!pk) return found
    people.push(pk)
    return 'nostr:' + (tagged.has(found) ? npubEncode(pk) : code)
  })
  return { content, people: unique(people) }
}

async function post(e) {
  e?.preventDefault()
  const text = $('text').value.trim()
  const button = $('post')
  if ((!text && !attached.length && !quoting) || posting || !writeRelays) return
  const parent = replyTo, quoted = quoting
  button.disabled = posting = true
  $('file').disabled = true
  showAttached()
  try {
    const media = []
    for (const file of attached) {
      status(`Uploading ${file.name}. Your signer may ask you to approve it.`)
      // Remembered so a retry does not upload the same file twice.
      if (!uploaded.has(file)) uploaded.set(file, await upload(file, await mediaServers(), (ev) => signer.signEvent(ev)))
      media.push(uploaded.get(file))
    }
    const link = quoted && 'nostr:' + neventEncode({ id: quoted.id, author: quoted.pubkey, relays: [writeRelays[0]] })
    const { content: written, people } = withPeople(text)
    const content = [written, ...media.map((m) => m.url), link].filter(Boolean).join('\n')
    const tags = [...hashtags(written), ...(parent ? replyTags(parent) : []), ...(quoted ? [['q', quoted.id, writeRelays[0], quoted.pubkey], ['p', quoted.pubkey]] : []), ...media.map((m) => m.tag)]
    for (const pk of people) if (pk !== me && !tags.some((t) => t[0] === 'p' && t[1] === pk)) tags.push(['p', pk])
    status('Waiting for your signer…')
    const event = await signer.signEvent({
      kind: 1, content, created_at: Math.floor(Date.now() / 1000),
      tags,
    })
    status('Sending…')
    const sent = await send(event)
    add(feed, event)
    $('text').value = ''
    tagged.clear()
    closePeople()
    attached = []
    setReply(null)
    status(`Posted to ${sent} of ${writeRelays.length} relays.`)
  } catch (err) {
    status('Not posted: ' + (err?.message || err) + '. Your text and files are still here.')
  } finally {
    button.disabled = posting = false
    $('file').disabled = false
    showAttached()
  }
}

async function signOut() {
  store.del('session')
  store.del('wallet')
  store.del('cache')
  try {
    await Promise.race([signer.logout(), new Promise((r) => setTimeout(r, 2000))])
  } catch {}
  location.reload()
}

$('login-form').onsubmit = signIn
document.addEventListener('click', (e) => {
  if (menuFor && e.target.isConnected && !e.target.closest('.menu')) { menuFor = null; render() }
})
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menuFor) { menuFor = null; render() } })
$('viewer').onclick = () => $('viewer').close()
// Closing by click or Esc steps back over the picture's history entry.
$('viewer').onclose = () => { if (history.state?.image) history.back() }
history.scrollRestoration = 'manual'
window.onpopstate = (e) => onHistory(e.state)
document.addEventListener('visibilitychange', () => { if (!document.hidden && me) render() })
$('amber').onclick = amberLogin
$('pair-cancel').onclick = () => { stopPairing(); status('') }
$('pair-copy').onclick = () => { $('pair-link').select(); navigator.clipboard?.writeText($('pair-link').value).catch(() => {}) }
$('wallet-form').onsubmit = connectWallet
$('wallet-off').onclick = () => { store.del('wallet'); zapOpen = null; showWallet(); render(); status('Wallet disconnected.') }
showWallet()
$('compose').onsubmit = post
$('text').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) post(e); else peopleKey(e) }
$('text').oninput = $('text').onclick = suggest
$('text').onkeyup = (e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) suggest() }
$('text').onblur = closePeople
$('file').onchange = () => attach($('file').files)
$('attach').onclick = () => $('file').click()
$('cancel-reply').onclick = () => setReply(null)
$('signout').onclick = signOut
$('tab-feed').onclick = () => openTab('feed')
$('tab-mentions').onclick = () => openTab('mentions')
$('tab-messages').onclick = () => openTab('messages')
$('dm-compose').onsubmit = sendDm
$('dm-text').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sendDm(e) }
$('notify').onclick = toggleNotify
$('search-form').onsubmit = (e) => {
  e.preventDefault()
  const query = $('search').value.trim()
  if (!query) return
  const pk = keyFrom(query)
  if (pk) openProfile(pk)
  else openSearch(query)
}
$('save-relays').onclick = () => { saveRelayOverride($('relays').value); store.del('cache'); location.reload() }
$('login-relays').value = (store.get('relays') || []).join('\n')

const session = store.get('session')
if (session) {
  try {
    signer = makeSigner(hexToBytes(session.secret), session.pointer)
    me = session.me
    start().catch((err) => status('Could not load: ' + err.message))
  } catch {
    store.del('session')
  }
}
