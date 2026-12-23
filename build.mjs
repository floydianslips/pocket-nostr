import * as esbuild from 'esbuild'
import { createHash } from 'crypto'
import fs from 'fs'
const out = await esbuild.build({ entryPoints: ['src/app.js'], bundle: true, minify: true, format: 'iife', write: false, legalComments: 'inline',
  banner: { js: '/*! qrcode-generator - MIT License (c) 2009 Kazuhiko Arase - see THIRD_PARTY_NOTICES.md */' } })
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--')
const hash = createHash('sha256').update(js).digest('base64')
const html = fs.readFileSync('src/template.html', 'utf8').replace('__HASH__', () => hash).replace('__SCRIPT__', () => js)
fs.writeFileSync('pocket-nostr.html', html)
console.log('pocket-nostr.html', Buffer.byteLength(html), 'bytes')
