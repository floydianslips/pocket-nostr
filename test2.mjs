import { createServer } from 'http'
import { readFileSync } from 'fs'
import { WebSocketServer } from 'ws'
import WebSocket from 'ws'
import { chromium } from 'playwright'
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent, matchFilters, getEventHash } from 'nostr-tools'
import * as nip44 from 'nostr-tools/nip44'
import { npubEncode } from 'nostr-tools/nip19'
import assert from 'assert'

const events = [], subs = new Set(), authed = []
let hideContacts = false
const match = (filters, e) => filters.some((f) => {
  const { search, ...rest } = f
  return matchFilters([rest], e) && (!search || e.content.includes(search))
})
function relay(port, needsAuth) {
  new WebSocketServer({ port, host: '127.0.0.1' }).on('connection', (ws) => {
    let who = null
    const challenge = 'c' + Math.random()
    if (needsAuth) ws.send(JSON.stringify(['AUTH', challenge]))
    ws.on('message', (raw) => {
      const [type, a, ...rest] = JSON.parse(raw)
      if (type === 'AUTH') {
        if (verifyEvent(a) && a.kind === 22242 && a.tags.some((t) => t[1] === challenge)) { who = a.pubkey; authed.push(a.pubkey) }
        ws.send(JSON.stringify(['OK', a.id, !!who, '']))
      } else if (type === 'REQ') {
        if (needsAuth && !who) return ws.send(JSON.stringify(['CLOSED', a, 'auth-required: log in']))
        subs.add({ ws, id: a, filters: rest, port })
        const found = events.filter((e) => (!needsAuth || e.kind === 1059) && match(rest, e) && !(hideContacts && e.kind === 3))
          .sort((x, y) => y.created_at - x.created_at).slice(0, rest[0].limit || 1000)
        for (const e of found) ws.send(JSON.stringify(['EVENT', a, e]))
        ws.send(JSON.stringify(['EOSE', a]))
      } else if (type === 'EVENT') {
        if (needsAuth && !who && a.kind !== 1059) return ws.send(JSON.stringify(['OK', a.id, false, 'auth-required: log in']))
        ws.send(JSON.stringify(['OK', a.id, true, '']))
        push(a)
      }
    })
    ws.on('close', () => { for (const s of subs) if (s.ws === ws) subs.delete(s) })
  })
}
function push(e) {
  events.push(e)
  for (const s of subs) if (match(s.filters, e) && s.ws.readyState === 1) s.ws.send(JSON.stringify(['EVENT', s.id, e]))
}
relay(7901, false); relay(7902, true)
// Served over http: opened as a file, this test Chrome sometimes drops localStorage on reload.
createServer((q, r) => { r.setHeader('content-type', 'text/html; charset=utf-8'); r.end(readFileSync('pocket-nostr.html')) }).listen(7903, '127.0.0.1')
const R = 'ws://127.0.0.1:7901', DM = 'ws://127.0.0.1:7902'
const key = () => { const sk = generateSecretKey(); return { sk, pk: getPublicKey(sk) } }
const user = key(), bunker = key(), friend = key(), other = key()
const now = Math.floor(Date.now() / 1000)
const make = (who, kind, content, tags = [], t = now) => finalizeEvent({ kind, content, tags, created_at: t }, who.sk)
const ck = (a, b) => nip44.getConversationKey(a.sk, b.pk)

events.push(make(user, 3, 'keep me', [['p', friend.pk, 'wss://hint', 'pal'], ['t', 'keep']], now - 1000),
  make(friend, 0, '{"name":"alice"}'), make(other, 0, '{"name":"carol"}'), make(user, 0, '{"name":"me"}'),
  make(friend, 10050, '', [['relay', DM]]))
const root = make(friend, 1, 'root post #coffee https://vid.test/clip.mp4', [['t', 'coffee']], now - 100)
const child = make(other, 1, 'first reply', [['e', root.id, '', 'root'], ['p', friend.pk]], now - 90)
const grand = make(friend, 1, 'second level', [['e', root.id, '', 'root'], ['e', child.id, '', 'reply']], now - 80)
events.push(root, child, grand, make(other, 1, 'carol has a unicorn', [], now - 70), make(friend, 7, '+', [['e', root.id]]))
for (let i = 0; i < 130; i++) events.push(make(friend, 1, 'filler ' + i, [], now - 1000 - i))

// a private message from alice, and a forgery claiming to be from her
function dm(sender, claimed, text) {
  const rumor = { kind: 14, pubkey: claimed.pk, created_at: now - 20, tags: [['p', user.pk]], content: text }
  rumor.id = getEventHash(rumor)
  const seal = make(sender, 13, nip44.encrypt(JSON.stringify(rumor), ck(sender, user)))
  const k = key()
  return make(k, 1059, nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(k.sk, user.pk)), [['p', user.pk]])
}
events.push(dm(friend, friend, 'secret hello from alice'), dm(other, friend, 'FORGED by carol'))

const signed = []
const b = new WebSocket(R)
await new Promise((r) => b.on('open', r))
b.send(JSON.stringify(['REQ', 'b', { kinds: [24133], '#p': [bunker.pk] }]))
b.on('message', (raw) => {
  const [type, , ev] = JSON.parse(raw)
  if (type !== 'EVENT') return
  const k = nip44.getConversationKey(bunker.sk, ev.pubkey)
  const { id, method, params } = JSON.parse(nip44.decrypt(ev.content, k))
  let result = 'ack', error
  try {
    if (method === 'get_public_key') result = user.pk
    if (method === 'sign_event') { const e = finalizeEvent(JSON.parse(params[0]), user.sk); signed.push(e); result = JSON.stringify(e) }
    if (method === 'nip44_encrypt') result = nip44.encrypt(params[1], nip44.getConversationKey(user.sk, params[0]))
    if (method === 'nip44_decrypt') result = nip44.decrypt(params[1], nip44.getConversationKey(user.sk, params[0]))
  } catch (e) { error = e.message }
  b.send(JSON.stringify(['EVENT', make(bunker, 24133, nip44.encrypt(JSON.stringify({ id, result, error }), k), [['p', ev.pubkey]])]))
})

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' })
const context = await browser.newContext({ viewport: { width: 700, height: 850 } })
await context.addInitScript(([R]) => {
  localStorage.setItem('pn.searchRelays', JSON.stringify([R]))
  window.notes = []
  window.Notification = class { static permission = 'granted'; static requestPermission() { return Promise.resolve('granted') } constructor(title) { window.notes.push(title) } }
}, [R])
await context.addInitScript(() => { if (!localStorage.getItem('pn.parts')) localStorage.setItem('pn.parts', JSON.stringify(['dm', 'zaps', 'media', 'social', 'discover'])) })
const page = await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => m.type() === 'error' && !/CLOSING or CLOSED|auth-required|tunnel via proxy/.test(m.text()) && errors.push(m.text()))
await page.goto('http://127.0.0.1:7903/')
await page.getByText('bunker:// link instead').click()
await page.getByText('Relays (optional)').click()
await page.fill('#login-relays', R)
await page.fill('#bunker', `bunker://${bunker.pk}?relay=${encodeURIComponent(R)}&secret=s`)
await page.click('#connect')
const card = (ev) => page.locator(`article[data-id="${ev.id}"]`)
const wait = (ms) => page.waitForTimeout(ms)
const step = (name) => console.log('ok:', name)
await card(root).waitFor()

// video does not download until played; hashtags and likes
assert.equal(await card(root).locator('video').getAttribute('preload'), 'none')
await card(root).getByRole('button', { name: 'Like' }).filter({ hasText: '1' }).waitFor()
await card(root).getByRole('button', { name: 'Like' }).click()
await card(root).getByRole('button', { name: 'Liked' }).waitFor()
assert(events.some((e) => e.kind === 7 && e.pubkey === user.pk && e.tags[0][1] === root.id))
step('video and likes')

await card(root).getByRole('button', { name: 'Thread' }).click()
await card(grand).waitFor()
const indent = (ev) => card(ev).evaluate((n) => parseInt(n.style.marginLeft))
assert.deepEqual([await indent(root), await indent(child), await indent(grand)], [0, 14, 28])
await page.screenshot({ path: 'thread.png' })
await page.goBack(); await card(root).waitFor()
step('thread and back')

await card(root).getByRole('button', { name: '#coffee' }).click()
await page.locator('.page').getByText('#coffee').waitFor(); await card(root).waitFor()
assert.equal(await page.locator('article').count(), 1)
await page.fill('#search', 'unicorn'); await page.press('#search', 'Enter')
await page.getByText('carol has a unicorn').waitFor()
assert.equal(await page.locator('article').count(), 1)
await page.click('#tab-feed')
step('hashtag and search')

const count = () => page.locator('article').count()
const before = await count()
await page.getByRole('button', { name: 'Load older' }).click()
await page.getByText('filler 129', { exact: true }).waitFor()
assert(await count() > before)
step('load older')

await card(child).count() // carol is not followed, so follow her from her profile
await page.fill('#search', npubEncode(other.pk)); await page.press('#search', 'Enter')
await page.locator('.profile').getByRole('button', { name: 'Follow' }).click()
await page.getByText('Following carol. You follow 2.').waitFor()
let list = events.filter((e) => e.kind === 3).at(-1)
assert.equal(list.content, 'keep me')
assert.deepEqual(list.tags, [['p', friend.pk, 'wss://hint', 'pal'], ['t', 'keep'], ['p', other.pk]])
await page.locator('.profile').getByRole('button', { name: 'Unfollow' }).click()
assert.equal(events.filter((e) => e.kind === 3).length, 2)
await page.locator('.profile').getByRole('button', { name: 'Confirm unfollow' }).click()
await page.getByText('Unfollowed carol. You follow 1.').waitFor()
hideContacts = true
await page.locator('.profile').getByRole('button', { name: 'Follow' }).click()
await page.getByText('your follow list was not found, so nothing was changed').waitFor()
assert.equal(events.filter((e) => e.kind === 3).length, 3)
hideContacts = false
step('follow, unfollow, refusal')

await page.locator('.profile').getByRole('button', { name: 'Mute', exact: true }).click()
await page.click('#tab-mentions')
await page.click('#tab-feed')
assert.equal(await page.getByText('carol has a unicorn').count(), 0)
await page.getByText('Muted', { exact: true }).click()
await page.locator('#muted').getByRole('button', { name: 'Unmute' }).click()
step('mute and unmute')

await page.click('#notify')
assert.equal(await page.locator('#notify').textContent(), '🔔 On')
await page.evaluate(() => Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }))
push(make(friend, 1, 'ping you', [['p', user.pk]], Math.floor(Date.now() / 1000) + 1))
await page.waitForFunction(() => window.notes.includes('alice mentioned you'))
await page.evaluate(() => delete document.hidden)
step('notification')

const mushroom = page.locator('#mention-new')
await mushroom.waitFor()
await page.screenshot({ path: 'badge.png', clip: { x: 0, y: 0, width: 700, height: 320 } })
await page.click('#tab-mentions')
assert(await mushroom.isHidden())
await page.click('#tab-feed')
assert(await mushroom.isHidden(), 'stays cleared')
await wait(1100)
push(make(friend, 1, 'ping again', [['p', user.pk]], Math.floor(Date.now() / 1000)))
await mushroom.waitFor()
await page.reload(); await card(root).waitFor(); await mushroom.waitFor()
await page.click('#tab-mentions'); await page.click('#tab-feed')
await page.reload(); await card(root).waitFor(); await wait(1000)
assert(await mushroom.isHidden(), 'stays cleared after reload')
push(make(friend, 1, 'from a fast clock', [['p', user.pk]], Math.floor(Date.now() / 1000) + 300))
await mushroom.waitFor()
await page.click('#tab-mentions'); await page.click('#tab-feed')
assert(await mushroom.isHidden(), 'a future-dated mention stays seen')
await page.reload(); await card(root).waitFor(); await wait(1000)
assert(await mushroom.isHidden(), 'also after reload')
step('mushroom on new mentions')

// direct messages
await page.click('#tab-messages')
await page.getByText('You have no DM relay list yet').waitFor()
assert(await page.locator('#compose').isHidden())
// the suggested relays are on the internet, so point one button at the local relay
assert.equal(await page.getByRole('button', { name: /^Add wss/ }).count(), 3)
events.push(make(user, 10050, '', [['relay', DM]], now - 50))
await page.reload()
await card(root).waitFor()
await page.click('#tab-messages')
await page.locator('button.chat').getByText('secret hello from alice').waitFor()
await wait(1000)
assert.equal(await page.getByText('FORGED').count(), 0)
assert(authed.includes(user.pk))
step('receive through a login relay; forgery ignored')

await page.fill('#new-chat', 'npub1half')
push(dm(friend, friend, 'another one'))
await page.locator('button.chat').getByText('another one').waitFor()
assert.equal(await page.inputValue('#new-chat'), 'npub1half')
assert.equal(await page.evaluate(() => document.activeElement.id), 'new-chat')
await page.locator('button.chat').click()
await page.getByText('They receive messages on ' + DM).waitFor()
await page.fill('#dm-text', 'hi alice, private')
await page.click('#dm-send')
await page.getByText('Accepted by 1 of 1 of their relays').waitFor()
const sent = events.filter((e) => e.kind === 1059 && e.tags[0][1] === friend.pk).at(-1)
const seal = JSON.parse(nip44.decrypt(sent.content, nip44.getConversationKey(friend.sk, sent.pubkey)))
assert(verifyEvent(seal) && seal.pubkey === user.pk && seal.kind === 13)
const rumor = JSON.parse(nip44.decrypt(seal.content, ck(friend, user)))
assert(rumor.content === 'hi alice, private' && rumor.pubkey === user.pk && !rumor.sig)
assert(sent.pubkey !== user.pk && !JSON.stringify(sent).includes('private'))
assert(events.filter((e) => e.kind === 1059 && e.tags[0][1] === user.pk).length >= 3)
assert(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('private'))
await page.screenshot({ path: 'dm.png' })
step('send, sealed and wrapped, nothing stored')

await page.fill('#search', npubEncode(other.pk)); await page.press('#search', 'Enter')
await page.locator('.profile').getByRole('button', { name: 'Message' }).click()
await page.getByText('cannot receive messages here').waitFor()
await page.fill('#dm-text', 'x')
assert(await page.locator('#dm-send').isDisabled())
step('cannot send to someone without DM relays')

await page.getByRole('button', { name: '← Back' }).click()
await page.click('#tab-messages')
await page.getByText('My DM relays').click()
await page.getByRole('button', { name: 'Add wss://nip17.com' }).click()
await page.getByText('DM relay list published.').waitFor()
assert.deepEqual(events.filter((e) => e.kind === 10050 && e.pubkey === user.pk).at(-1).tags, [['relay', DM], ['relay', 'wss://nip17.com']])
step('add a DM relay, keeping the old one')
assert.deepEqual(errors, [])
console.log('PASS')
await browser.close(); process.exit(0)
