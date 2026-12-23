import { createServer } from 'http'
import { readFileSync } from 'fs'
import { WebSocketServer } from 'ws'
import WebSocket from 'ws'
import { chromium } from 'playwright'
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent, matchFilters, getEventHash } from 'nostr-tools'
import * as nip44 from 'nostr-tools/nip44'
import { npubEncode } from 'nostr-tools/nip19'
import assert from 'assert'

const events = [], subs = new Set(), authed = [], asked = []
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
        asked.push(...rest.flatMap((f) => f.kinds || []))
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
const page = await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => m.type() === 'error' && !/blocked-never|CLOSING or CLOSED|auth-required|tunnel via proxy/.test(m.text()) && errors.push(m.text()))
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

const btn = (name) => card(root).getByRole('button', { name })
const panel = page.locator('#parts')
const toggle = async (id, value) => { if (!(await panel.getAttribute('open') !== null)) await panel.locator('summary').click(); await page.setChecked('#part-' + id, value) }
const basic = async () => {
  for (const sel of ['#tab-messages', '#search-form', '#attach', '#wallet-box']) assert(await page.locator(sel).isHidden(), sel + ' hidden')
  for (const name of ['Like', 'Quote', '↻ Boost', '#coffee']) assert.equal(await btn(name).count(), 0, name)
  assert.equal(await card(root).locator('video').count(), 0)
  for (const sel of ['#compose', '#tab-mentions']) assert(await page.locator(sel).isVisible(), sel)
  await btn('Reply').waitFor(); await btn('Thread').waitFor()
}
await wait(1500)
await basic()
assert(!asked.includes(7) && !asked.includes(1059) && !asked.includes(10050), 'no likes or message requests: ' + [...new Set(asked)])
assert(!authed.length)
await page.screenshot({ path: 'basic.png' })
step('a new sign-in starts basic and asks for nothing extra')

await toggle('media', true); await card(root).locator('video').waitFor(); assert(await page.locator('#attach').isVisible())
await toggle('social', true); await btn('Like').waitFor(); await btn('Quote').waitFor(); await wait(1200); assert(asked.includes(7))
await toggle('discover', true); await btn('#coffee').waitFor(); assert(await page.locator('#search-form').isVisible())
await toggle('zaps', true); assert(await page.locator('#wallet-box').isVisible())
assert(!asked.includes(1059))
await toggle('dm', true); assert(await page.locator('#tab-messages').isVisible())
events.push(make(user, 10050, '', [['relay', DM]], now - 50))
await page.click('#tab-messages')
await page.locator('button.chat').getByText('secret hello from alice').waitFor()
await page.screenshot({ path: 'all.png' })
step('each switch adds its component at once')

await toggle('dm', false)
await card(root).waitFor(); assert(await page.locator('#tab-messages').isHidden() && await page.locator('#dm-compose').isHidden())
assert.equal(await page.locator('button.chat').count(), 0)
await wait(500)
assert(![...subs].some((x) => x.port === 7902 && x.ws.readyState === 1), 'message relay disconnected')
await page.goBack(); await wait(400); await page.goForward(); await wait(400)
assert.equal(await page.locator('button.chat').count(), 0)
await toggle('dm', true); await page.click('#tab-messages')
await page.locator('button.chat').getByText('secret hello from alice').waitFor()
await page.click('#tab-feed')
step('messages off disconnects, on again reloads them')

await page.fill('#search', 'unicorn'); await page.press('#search', 'Enter'); await page.getByText('carol has a unicorn').waitFor()
await toggle('discover', false); await card(root).waitFor()
assert.equal(await page.locator('.page').count(), 0)
step('switching off the view you are on returns to the feed')

await page.reload(); await card(root).waitFor()
assert(await page.locator('#search-form').isHidden() && await page.locator('#tab-messages').isVisible())
step('choices survive a reload')

await page.evaluate(() => localStorage.removeItem('pn.parts'))
await page.reload(); await card(root).waitFor()
for (const sel of ['#tab-messages', '#search-form', '#attach', '#wallet-box']) assert(await page.locator(sel).isVisible(), sel)
step('someone already signed in from before keeps everything')

const people = page.locator('#people'), options = people.getByRole('option')
const last = async (n) => { await page.waitForFunction(() => document.querySelector('#text').value === ''); assert.equal(signed.filter((e) => e.kind === 1).length, n); return signed.filter((e) => e.kind === 1).at(-1) }
const ps = (e) => e.tags.filter((t) => t[0] === 'p').map((t) => t[1])
const type = (text) => page.locator('#text').pressSequentially(text)
const [aliceNpub, carolNpub] = [npubEncode(friend.pk), npubEncode(other.pk)]
await type('hi @al')
await options.filter({ hasText: 'alice' }).waitFor()
await page.screenshot({ path: 'tagging.png' })
await page.press('#text', 'Enter')
assert.equal(await page.inputValue('#text'), 'hi @alice '); assert(await people.isHidden())
await type('see #Coffee, @alice! not a@alice.com or https://x.test/@alice')
await page.press('#text', 'Control+Enter')
let note = await last(1)
assert.equal(note.content, `hi nostr:${aliceNpub} see #Coffee, nostr:${aliceNpub}! not a@alice.com or https://x.test/@alice`)
assert.deepEqual(note.tags, [['t', 'coffee'], ['p', friend.pk]])
await card(note).locator('.mention').first().waitFor()
assert.equal(await card(note).locator('.mention').first().textContent(), '@alice')
await card(note).getByRole('button', { name: '#Coffee' }).waitFor()
step('picking a name tags them, and hashtags are tagged')

await type(`yo @${carolNpub} and ${aliceNpub}, @nobody`); assert(await people.isHidden())
await page.click('#post'); note = await last(2)
assert.equal(note.content, `yo nostr:${carolNpub} and nostr:${aliceNpub}, @nobody`)
assert.deepEqual(ps(note), [other.pk, friend.pk])
step('pasted npubs are tagged, unknown names stay text')

await card(root).getByRole('button', { name: 'Reply' }).click()
await type('@ali'); await options.first().click(); await page.click('#post'); note = await last(3)
assert.deepEqual(ps(note), [friend.pk])
step('tagging the author of a reply does not list them twice')

await type('@'); await options.first().waitFor(); assert(await options.count() >= 1)
await page.press('#text', 'Escape'); assert(await people.isHidden()); await type('al'); assert(await people.isHidden())
await page.press('#text', 'Enter'); assert.equal(await page.inputValue('#text'), '@al\n')
await page.fill('#text', '')
// a second alice gets a label of her own
const twin = key(); push(make(twin, 0, '{"name":"alice"}')); push(make(twin, 1, 'hello me', [['p', user.pk]]))
await wait(1500)
await type('@alice'); await page.waitForFunction(() => document.querySelectorAll('#people [role=option]').length === 2)
assert((await options.first().textContent()).includes('Following'))
await page.press('#text', 'Tab'); await type('@alice'); await page.press('#text', 'ArrowDown'); await page.press('#text', 'Enter')
await page.click('#post'); note = await last(4)
assert.deepEqual(ps(note), [friend.pk, twin.pk])
assert.equal(note.content, `nostr:${aliceNpub} nostr:${npubEncode(twin.pk)}`)
step('Escape closes the list, and two people with one name stay apart')

const perms = async (chosen) => {
  const p = await (await browser.newContext()).newPage()
  await p.goto('http://127.0.0.1:7903/')
  if (chosen) { await p.evaluate((c) => localStorage.setItem('pn.parts', JSON.stringify(c)), chosen); await p.reload() }
  await p.fill('#login-relays', R).catch(async () => { await p.getByText('Relays (optional)').click(); await p.fill('#login-relays', R) })
  await p.click('#amber')
  return new URL(await p.inputValue('#pair-link')).searchParams.get('perms')
}
assert.equal(await perms(), 'get_public_key,sign_event:1')
assert.equal(await perms(['zaps']), 'get_public_key,sign_event:1,sign_event:9734')
step('pairing asks only for what the switched-on components need')
assert.deepEqual(errors, [])
console.log('PASS')
await browser.close(); process.exit(0)
