import { WebSocketServer } from 'ws'
import WebSocket from 'ws'
import { chromium } from 'playwright'
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent, matchFilters } from 'nostr-tools'
import * as nip44 from 'nostr-tools/nip44'
import assert from 'assert'
import { createHash } from 'crypto'
import jsQR from 'jsqr'
import { PNG } from 'pngjs'
const events = [], subs = new Set()
const wss = new WebSocketServer({ port: 7777, host: '127.0.0.1' })
const push = (e) => { events.push(e); for (const s of subs) if (matchFilters(s.filters, e)) s.ws.send(JSON.stringify(['EVENT', s.id, e])) }
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const [type, a, ...rest] = JSON.parse(raw)
    if (type === 'REQ') {
      subs.add({ ws, id: a, filters: rest })
      for (const e of events) if (matchFilters(rest, e)) ws.send(JSON.stringify(['EVENT', a, e]))
      ws.send(JSON.stringify(['EOSE', a]))
    } else if (type === 'EVENT') {
      if (!verifyEvent(a)) return ws.send(JSON.stringify(['OK', a.id, false, 'bad']))
      ws.send(JSON.stringify(['OK', a.id, true, ''])); push(a)
    } else if (type === 'CLOSE') for (const s of subs) if (s.ws === ws && s.id === a) subs.delete(s)
  })
  ws.on('close', () => { for (const s of subs) if (s.ws === ws) subs.delete(s) })
})
const key = () => { const sk = generateSecretKey(); return { sk, pk: getPublicKey(sk) } }
const user = key(), bunker = key(), friend = key(), stranger = key()
const now = Math.floor(Date.now() / 1000)
const make = (who, kind, content, tags = [], t = now) => finalizeEvent({ kind, content, tags, created_at: t }, who.sk)
events.push(make(user, 3, '', [['p', friend.pk]]), make(friend, 0, '{"name":"alice","lud16":"alice@pay.test","picture":"https://img.test/face.png","nip05":"alice@id.test","website":"https://alice.test"}'), make(user, 0, '{"name":"me"}'), make(stranger, 0, '{"name":"bob"}'))
const rootNote = make(friend, 1, 'gm nostr <img src=x onerror="window.pwned=1"> https://example.com', [], now - 100)
events.push(rootNote, make(friend, 1, 'look https://img.test/a.png', [], now - 90), make(friend, 1, 'spicy https://img.test/b.png', [['content-warning', 'nsfw']], now - 95), make(stranger, 1, 'hey there', [['p', user.pk]], now - 50), make(stranger, 1, 'unrelated noise', [], now - 40))
// fake remote signer
const methods = []
const b = new WebSocket('ws://127.0.0.1:7777')
await new Promise((r) => b.on('open', r))
b.send(JSON.stringify(['REQ', 'b', { kinds: [24133], '#p': [bunker.pk] }]))
b.on('message', (raw) => {
  const [type, , ev] = JSON.parse(raw)
  if (type !== 'EVENT') return
  const ck = nip44.getConversationKey(bunker.sk, ev.pubkey)
  const req = JSON.parse(nip44.decrypt(ev.content, ck))
  methods.push(req.method)
  let result = 'ack'
  if (req.method === 'get_public_key') result = user.pk
  if (req.method === 'sign_event') result = JSON.stringify(finalizeEvent(JSON.parse(req.params[0]), user.sk))
  const res = make(bunker, 24133, nip44.encrypt(JSON.stringify({ id: req.id, result }), ck), [['p', ev.pubkey]])
  b.send(JSON.stringify(['EVENT', res]))
})
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' })
const page = await browser.newPage({ viewport: { width: 700, height: 800 } })
await page.addInitScript(() => { if (!localStorage.getItem('pn.parts')) localStorage.setItem('pn.parts', JSON.stringify(['dm', 'zaps', 'media', 'social', 'discover'])) })
const errors = []
let step = 'start'
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => m.type() === 'error' && (console.log('console error at step', step, m.text(), JSON.stringify(m.location()).slice(0,100)), errors.push(m.text())))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
await page.route('https://img.test/**', (route) => route.fulfill({ contentType: 'image/png', body: png }))
await page.goto('file://' + process.cwd() + '/pocket-nostr.html')
await page.getByText('bunker:// link instead').click()
await page.getByText('Relays (optional)').click()
await page.fill('#login-relays', 'ws://127.0.0.1:7777')
await page.fill('#bunker', `bunker://${bunker.pk}?relay=${encodeURIComponent('ws://127.0.0.1:7777')}&secret=s`)
await page.click('#connect')
await page.getByText('gm nostr').waitFor()
await page.getByText('alice').first().waitFor()
assert.equal(await page.getByText('unrelated noise').count(), 0)
assert.equal(await page.evaluate(() => window.pwned), undefined)
assert.equal(await page.locator('#notes img[src=x]').count(), 0)
await page.waitForFunction(() => [...document.querySelectorAll('#notes img')].some((i) => i.src === 'https://img.test/a.png' && i.naturalWidth > 0))
assert.equal(await page.locator('img[src="https://img.test/b.png"]').count(), 0)
await page.getByText('Show media (warning: nsfw)').click()
await page.locator('img[src="https://img.test/b.png"]').waitFor()
await page.waitForFunction(() => [...document.querySelectorAll('img.avatar')].some((i) => i.src === 'https://img.test/face.png' && i.naturalWidth > 0))
await page.screenshot({ path: 'shot.png' })
await page.click('#tab-mentions'); await page.getByText('hey there').waitFor(); assert(await page.locator('span.avatar').count() > 0)
const mine = make(stranger, 1, 'my earlier post', [], now - 999999)
events.push(mine)
push(make(stranger, 1, 'replying to you', [['e', mine.id, '', 'root'], ['p', user.pk]], now - 30))
await page.locator('.original').getByText('my earlier post').waitFor()
assert.equal(await page.getByText('↳ replying to bob').count(), 1)
await page.screenshot({ path: 'mentions.png' })
await page.click('#tab-feed')
await page.fill('#text', 'hello from a file'); await page.click('#post')
await page.getByText('Posted to 1 of 1').waitFor()
assert(events.some((e) => e.content === 'hello from a file' && e.pubkey === user.pk && !e.tags.length))
await page.locator(`article[data-id="${rootNote.id}"] button:text("Reply")`).click()
await page.fill('#text', 'gm alice'); await page.press('#text', 'Control+Enter')
await page.getByText('Posted to 1 of 1').waitFor(); await page.waitForTimeout(500)
const reply = events.find((e) => e.content === 'gm alice')
assert.deepEqual(reply.tags, [['e', rootNote.id, '', 'root'], ['p', friend.pk]])
push(make(friend, 1, 'arrived live')); await page.getByText('arrived live').waitFor()
await page.screenshot({ path: 'shot.png' })
const connects = methods.filter((m) => m === 'connect').length
await page.reload(); await page.getByText('gm nostr').first().waitFor()
await page.fill('#text', 'after reload'); await page.click('#post'); await page.getByText('Posted to 1 of 1').waitFor()
assert.equal(methods.filter((m) => m === 'connect').length, connects)
step = 'quote and boost'
const card = `article[data-id="${rootNote.id}"]`
await page.locator(card + ' .quote').click()
await page.fill('#text', 'so true'); await page.click('#post')
await page.locator('article .original').getByText('gm nostr').waitFor()
const q = events.find((e) => e.content.startsWith('so true'))
assert(q.content.includes('nostr:nevent1') && q.tags.some((t) => t[0] === 'q' && t[1] === rootNote.id))
await page.locator(card + ' .boost').click()
assert(!events.some((e) => e.kind === 6))
await page.locator(card + ' .boost').click()
await page.getByText('Boosted to 1 of 1').waitFor()
const b6 = events.find((e) => e.kind === 6)
assert(b6.pubkey === user.pk && verifyEvent(JSON.parse(b6.content)) && b6.tags[0][1] === rootNote.id)
await page.locator(card).getByText('↻ me boosted').waitFor()
assert(await page.locator(card + ' .boost').isDisabled())
const elsewhere = make(stranger, 1, 'boost me', [], now - 500)
push(make(friend, 6, JSON.stringify(elsewhere), [['e', elsewhere.id, ''], ['p', stranger.pk]]))
await page.locator('article').getByText('boost me').waitFor()
const real = make(stranger, 1, 'real words', [], now - 600)
const forged = { ...real, content: 'FORGED WORDS' }
push(make(friend, 6, JSON.stringify(forged), [['e', real.id, '']]))
await page.waitForTimeout(1500)
assert.equal(await page.getByText('FORGED WORDS').count(), 0)
step = 'enlarge and fold'
await page.locator('a.picture img[src="https://img.test/a.png"]').click()
await page.locator('#viewer[open]').waitFor()
assert.equal(await page.getAttribute('#big', 'src'), 'https://img.test/a.png')
await page.keyboard.press('Escape')
await page.locator('#viewer').waitFor({ state: 'hidden' })
const long = make(friend, 1, Array.from({ length: 30 }, (_, i) => 'line ' + i).join('\n'), [], now - 200)
push(long)
const big = page.locator(`article[data-id="${long.id}"]`)
await big.getByRole('button', { name: '▾ Show more' }).click()
assert.equal(await big.locator('.body.folded').count(), 0)
await big.getByRole('button', { name: '▴ Show less' }).click()
assert.equal(await big.locator('.body.folded').count(), 1)
await page.screenshot({ path: 'fold.png', fullPage: true })
assert.equal(await page.locator(card + ' .fold').count(), 0)
step = 'menu'
await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
const clip = () => page.evaluate(() => navigator.clipboard.readText())
const pick = async (label) => {
  await page.locator(card + ' .dots').first().click()
  await page.getByRole('button', { name: label, exact: true }).click()
  await page.waitForTimeout(100)
}
await pick('Copy author npub'); assert((await clip()).startsWith('npub1'))
await pick('Copy post ID'); assert((await clip()).startsWith('nevent1'))
await pick('Copy post ID (hex)'); assert.equal(await clip(), rootNote.id)
await pick('Copy raw event'); assert(verifyEvent(JSON.parse(await clip())))
await page.locator(card + ' .dots').first().click()
await page.screenshot({ path: 'menu.png' })
await page.keyboard.press('Escape')
assert.equal(await page.locator('.items').count(), 0)
const wordy = make(friend, 1, 'w'.repeat(600) + ' https://img.test/a.png', [], now - 210)
push(wordy)
const w2 = page.locator(`article[data-id="${wordy.id}"]`)
await w2.getByRole('button', { name: '▾ Show more' }).waitFor()
assert.equal(await w2.locator('a.picture').count(), 0)
await w2.getByRole('button', { name: '▾ Show more' }).click()
assert.equal(await w2.locator('a.picture').count(), 1)
await page.route('https://id.test/**', (route) => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { names: { alice: friend.pk } } }))
step = 'profile'
await page.locator(card + ' button.who').first().click()
await page.locator('.profile header').getByText('alice').waitFor()
await page.locator('article').getByText('arrived live').waitFor()
assert.equal(await page.locator('article').getByText('hello from a file').count(), 0)
assert((await page.locator('.profile .npub').textContent()).startsWith('npub1'))
await page.locator('.details').getByText('alice@id.test · ✓ verified').waitFor()
await page.locator('.details').getByText('alice@pay.test').waitFor()
await page.getByRole('button', { name: 'Enlarge profile picture' }).click()
await page.locator('#viewer[open]').waitFor()
assert.equal(await page.getAttribute('#big', 'src'), 'https://img.test/face.png')
await page.keyboard.press('Escape')
await page.locator('#viewer').waitFor({ state: 'hidden' })
await page.screenshot({ path: 'profile.png' })
await page.getByRole('button', { name: '← Back' }).click()
await page.locator('article').getByText('hello from a file').waitFor()
assert.equal(await page.locator('.profile').count(), 0)
step = 'history'
const at = () => page.evaluate(() => [document.querySelector('.profile') ? 'profile' : document.querySelector('nav .on').innerText, document.querySelector('#viewer').open])
const settle = () => page.waitForTimeout(250)
await page.click('#tab-mentions')
await page.click('#tab-feed')
await page.locator(card + ' button.who').first().click()
await page.getByRole('button', { name: 'Enlarge profile picture' }).click()
assert.deepEqual(await at(), ['profile', true])
await page.goBack(); await settle(); assert.deepEqual(await at(), ['profile', false])
await page.goBack(); await settle(); assert.deepEqual(await at(), ['Feed', false])
await page.goBack(); await settle(); assert.deepEqual(await at(), ['Mentions', false])
await page.goForward(); await settle(); assert.deepEqual(await at(), ['Feed', false])
await page.goForward(); await settle(); assert.deepEqual(await at(), ['profile', false])
await page.goForward(); await settle(); assert.deepEqual(await at(), ['profile', true])
await page.keyboard.press('Escape'); await settle(); assert.deepEqual(await at(), ['profile', false])
await page.getByRole('button', { name: '← Back' }).click(); await settle(); assert.deepEqual(await at(), ['Feed', false])
step = 'attach'
let auth, sent
await page.route('https://media.test/**', async (route) => {
  const req = route.request(), headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': '*' }
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
  if (req.method() === 'GET') return route.fulfill({ headers, contentType: 'image/png', body: png })
  auth = JSON.parse(Buffer.from(req.headers().authorization.slice(6), 'base64url').toString())
  sent = req.postDataBuffer()
  const sha256 = createHash('sha256').update(sent).digest('hex')
  route.fulfill({ headers, json: { url: `https://media.test/${sha256}.jpg`, sha256, size: sent.length } })
})
events.push(make(user, 10063, '', [['server', 'https://media.test']]))
const jpeg = Buffer.from(await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 8; c.height = 4; return c.toDataURL('image/jpeg').split(',')[1] }), 'base64')
const exif = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from('SECRETGPS')])
const tagged = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif, jpeg.subarray(2)])
await page.setInputFiles('#file', { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: tagged })
assert.equal(sent, undefined)
await page.click('#post')
await page.getByText('Posted to 1 of 1').waitFor()
assert(tagged.includes('SECRETGPS') && !sent.includes('SECRETGPS'))
assert(verifyEvent(auth) && auth.kind === 24242 && auth.pubkey === user.pk)
assert(auth.tags.some((t) => t[0] === 'x' && t[1] === createHash('sha256').update(sent).digest('hex')))
await page.waitForTimeout(300)
const withFile = events.find((e) => e.kind === 1 && e.content.startsWith('https://media.test/'))
assert(withFile.tags.some((t) => t[0] === 'imeta'))
assert.equal(await page.locator('.file').count(), 0)
step = 'first signout'
await page.click('#signout'); await page.locator('#amber').waitFor()
assert.equal(await page.evaluate(() => localStorage.getItem('pn.session')), null)
step = 'qr'
// QR pairing
await page.getByText('Relays (optional)').click()
await page.fill('#login-relays', 'ws://127.0.0.1:7777')
await page.click('#amber')
const shot = PNG.sync.read(await page.locator('#qr').screenshot())
const uri = jsQR(new Uint8ClampedArray(shot.data), shot.width, shot.height).data
assert.equal(uri, await page.inputValue('#pair-link'))
await page.screenshot({ path: 'qr.png' })
const u = new URL(uri), client = u.host
assert(u.searchParams.get('perms').includes('sign_event:9734'))
const ck = nip44.getConversationKey(bunker.sk, client)
await page.waitForTimeout(500)
push(make(bunker, 24133, nip44.encrypt(JSON.stringify({ id: 'x', result: u.searchParams.get('secret') }), ck), [['p', client]]))
await page.getByText('gm nostr').first().waitFor()

step = 'zaps'
// zaps
const wallet = key(), app = key()
const paid = []
let invoiceFor = (msats) => `lnbc${msats / 100}n1testinvoice`, silent = false
events.push(make(wallet, 13194, 'pay_invoice', [['encryption', 'nip44_v2 nip04']]))
const w = new WebSocket('ws://127.0.0.1:7777')
await new Promise((r) => w.on('open', r))
w.send(JSON.stringify(['REQ', 'w', { kinds: [23194], '#p': [wallet.pk] }]))
w.on('message', (raw) => {
  const [type, , ev] = JSON.parse(raw)
  if (type !== 'EVENT') return
  const k = nip44.getConversationKey(wallet.sk, ev.pubkey)
  paid.push(JSON.parse(nip44.decrypt(ev.content, k)).params.invoice)
  if (silent) return
  w.send(JSON.stringify(['EVENT', make(wallet, 23195, nip44.encrypt(JSON.stringify({ result_type: 'pay_invoice', error: null, result: { preimage: 'aa' } }), k), [['p', ev.pubkey], ['e', ev.id]])]))
})
let zapRequest
await page.route('https://pay.test/**', (route) => {
  const url = new URL(route.request().url()), headers = { 'access-control-allow-origin': '*' }
  if (url.pathname.startsWith('/.well-known')) return route.fulfill({ headers, json: { allowsNostr: true, nostrPubkey: friend.pk, callback: 'https://pay.test/cb', minSendable: 1000, maxSendable: 1e9 } })
  zapRequest = JSON.parse(url.searchParams.get('nostr'))
  route.fulfill({ headers, json: { pr: invoiceFor(Number(url.searchParams.get('amount'))) } })
})
const zap = async () => {
  await page.locator(`article[data-id="${rootNote.id}"] .zap`).click()
  await page.locator('.zapform button').click()
}
await page.getByText('Zaps (wallet)').click()
await page.fill('#wallet', `nostr+walletconnect://${wallet.pk}?relay=${encodeURIComponent('ws://127.0.0.1:7777')}&secret=${Buffer.from(app.sk).toString('hex')}`)
await page.click('#wallet-form button')
step = 'zap'
await zap()
await page.getByText('Zapped 21 sats to alice').waitFor()
assert.deepEqual(paid, ['lnbc210n1testinvoice'])
assert(verifyEvent(zapRequest) && zapRequest.kind === 9734 && zapRequest.pubkey === user.pk)
invoiceFor = () => 'lnbc1m1testinvoice'
step = 'zap'
await zap()
await page.getByText('amount does not match').waitFor()
assert.equal(paid.length, 1)
invoiceFor = (msats) => `lnbc${msats / 100}n1testinvoice`; silent = true
step = 'fake-clock'
await page.clock.install()
await zap()
while (paid.length < 2) await new Promise((r) => setTimeout(r, 100))
await page.clock.fastForward(61000)
await page.getByText('may or may not have gone through').waitFor()
await page.click('#signout'); await page.locator('#amber').waitFor()
step = 'after signout'
assert.equal(await page.evaluate(() => localStorage.getItem('pn.wallet')), null)
assert.deepEqual(errors.filter((e) => !/CLOSING or CLOSED/.test(e)), [])
console.log('PASS', methods.join(','), 'errors:', errors)
await browser.close(); process.exit(0)
