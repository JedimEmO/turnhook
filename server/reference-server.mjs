#!/usr/bin/env node
// A reference server for the turnhook protocol, version 1. No dependencies.
//
//   node server/reference-server.mjs
//   curl -d '{"text":"The deploy failed.","source":"ci"}' localhost:8787/v1/push
//
// Environment: PORT (8787), HOST (127.0.0.1), TURNHOOK_TOKEN (none: open),
// TURNHOOK_TLS_CERT and TURNHOOK_TLS_KEY (paths; both set serves https).
//
// It keeps everything in memory, so a restart forgets the queue and every
// token it issued. `/v1/push` and the `/pair` page are this server's own and
// no part of the protocol. With TURNHOOK_TOKEN set, that token is also the
// password the `/pair` page asks for before it approves a client.

import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'

const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '127.0.0.1'
const TOKEN = process.env.TURNHOOK_TOKEN ?? ''
const MAX_EVENTS = 32
const MAX_BODY = 64 * 1024
const { TURNHOOK_TLS_CERT: cert, TURNHOOK_TLS_KEY: key } = process.env
const SCHEME = cert && key ? 'https' : 'http'

/** Every event pushed since start: `{ seq, session, event }`, oldest first. */
const log = []
let sequence = 0
/** Polls being held open: `{ session, cursor, finish }`. */
const waiting = new Set()

/** Pairings under way, by device code: `{ userCode, name, expires, state, token }`. */
const pairings = new Map()
/** Tokens issued to paired clients. */
const issued = new Set()
const PAIRING_SECONDS = 600
const MAX_PAIRINGS = 100
// No vowels, so a code spells no word; no digits or letters that look alike.
const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'

const isSame = (given, wanted) => {
  const a = Buffer.from(given)
  const b = Buffer.from(wanted)

  return a.length === b.length && timingSafeEqual(a, b)
}

const isAuthorized = request => {
  if (TOKEN === '') return true
  const given = request.headers.authorization ?? ''

  return isSame(given, `Bearer ${TOKEN}`) || issued.has(given.slice(7))
}

const send = (response, status, body) => {
  if (response.writableEnded) return
  if (body === undefined) {
    response.writeHead(status).end()

    return
  }
  response
    .writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify(body))
}

const readJson = request =>
  new Promise((resolve, reject) => {
    let raw = ''
    request.on('data', chunk => {
      raw += chunk
      if (raw.length > MAX_BODY) reject(new Error('body too large'))
    })
    request.on('end', () => {
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('body is not JSON'))
      }
    })
    request.on('error', reject)
  })

/** The events after `cursor` that `session` may read, one poll's worth. */
const pending = (session, cursor) =>
  log
    .filter(row => row.seq > cursor)
    .filter(row => row.session === undefined || row.session === session)
    .slice(0, MAX_EVENTS)

const answer = (response, rows) =>
  send(response, 200, {
    cursor: String(rows.at(-1).seq),
    events: rows.map(row => row.event),
  })

const poll = (request, response, url) => {
  const session = url.searchParams.get('session') ?? ''
  if (session === '') return send(response, 400, { error: 'session required' })

  // A client with no cursor starts at the head: it is not sent history.
  const given = url.searchParams.get('cursor')
  const cursor = given === null ? sequence : Number(given)
  if (!Number.isInteger(cursor)) {
    return send(response, 400, { error: 'unknown cursor' })
  }

  const ready = pending(session, cursor)
  if (ready.length > 0) return answer(response, ready)

  const seconds = Math.min(Number(url.searchParams.get('wait')) || 50, 300)
  const held = {
    session,
    cursor,
    finish: rows => {
      clearTimeout(timer)
      waiting.delete(held)
      if (rows.length > 0) answer(response, rows)
      else if (given === null) send(response, 200, { cursor: String(cursor), events: [] })
      else send(response, 204)
    },
  }
  const timer = setTimeout(() => held.finish([]), seconds * 1000)
  waiting.add(held)
  request.on('close', () => {
    clearTimeout(timer)
    waiting.delete(held)
  })
}

const push = async (request, response) => {
  const body = await readJson(request)
  if (typeof body.text !== 'string' || body.text.trim() === '') {
    return send(response, 400, { error: 'text required' })
  }

  sequence += 1
  // A CloudEvents 1.0 envelope; `delivery` is an extension attribute.
  const event = {
    specversion: '1.0',
    id: `evt_${Date.now().toString(36)}_${sequence}`,
    source: typeof body.source === 'string' ? body.source : 'reference-server',
    type: typeof body.type === 'string' ? body.type : 'turnhook.message',
    time: new Date().toISOString(),
    ...(typeof body.subject === 'string' ? { subject: body.subject } : {}),
    datacontenttype: 'text/plain',
    data: body.text,
    ...(body.delivery === 'now' ? { delivery: 'now' } : {}),
    ...(body.reply === true ? { reply: true } : {}),
  }
  log.push({
    seq: sequence,
    session: typeof body.session === 'string' ? body.session : undefined,
    event,
  })
  if (log.length > 1000) log.shift()

  let listeners = 0
  for (const held of [...waiting]) {
    const rows = pending(held.session, held.cursor)
    if (rows.length === 0) continue
    listeners += 1
    held.finish(rows)
  }
  send(response, 202, { id: event.id, listeners })
}

const ack = async (request, response) => {
  const body = await readJson(request)
  for (const result of Array.isArray(body.results) ? body.results : []) {
    console.log(
      `ack ${result.id}: ${result.outcome}${result.reason ? ` (${result.reason})` : ''}`,
    )
  }
  send(response, 204)
}

const reply = async (request, response) => {
  const body = await readJson(request)
  console.log(`reply to ${body.id}: ${body.text}`)
  send(response, 204)
}

const readText = request =>
  new Promise((resolve, reject) => {
    let raw = ''
    request.on('data', chunk => {
      raw += chunk
      if (raw.length > MAX_BODY) reject(new Error('body too large'))
    })
    request.on('end', () => resolve(raw))
    request.on('error', reject)
  })

const forget = () => {
  for (const [code, pairing] of pairings) {
    if (pairing.expires < Date.now()) pairings.delete(code)
  }
}

/** Starts a pairing: the client shows the user code, the person approves it. */
const pair = async (request, response) => {
  const body = await readJson(request).catch(() => ({}))
  forget()
  if (pairings.size >= MAX_PAIRINGS) {
    return send(response, 429, { error: 'too many pairings under way' })
  }

  const letters = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)])
  const userCode = `${letters.slice(0, 4).join('')}-${letters.slice(4).join('')}`
  const deviceCode = randomBytes(32).toString('base64url')
  pairings.set(deviceCode, {
    userCode,
    name: typeof body.name === 'string' ? body.name.slice(0, 64) : '',
    expires: Date.now() + PAIRING_SECONDS * 1000,
    state: 'pending',
  })

  const origin = `${SCHEME}://${request.headers.host}`
  send(response, 200, {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: `${origin}/pair`,
    verification_uri_complete: `${origin}/pair?code=${userCode}`,
    expires_in: PAIRING_SECONDS,
    interval: 2,
  })
}

/** Answers the client's wait for approval, in RFC 8628's error words. */
const pairToken = async (request, response) => {
  const body = await readJson(request)
  forget()
  const pairing = pairings.get(body.device_code)
  if (pairing === undefined) return send(response, 400, { error: 'expired_token' })
  if (pairing.state === 'pending') {
    return send(response, 400, { error: 'authorization_pending' })
  }

  pairings.delete(body.device_code)
  if (pairing.state === 'denied') return send(response, 400, { error: 'access_denied' })

  const token = randomBytes(32).toString('base64url')
  issued.add(token)
  console.log(`paired ${pairing.name || 'a client'} (code ${pairing.userCode})`)
  send(response, 200, { access_token: token, token_type: 'Bearer' })
}

const escape = text =>
  text.replace(/[&<>"']/g, one => `&#${one.charCodeAt(0)};`)

const page = (response, status, body) =>
  response
    .writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
    .end(
      `<!doctype html><meta charset="utf-8"><title>Pair with turnhook</title>` +
        `<body style="font: 16px system-ui; max-width: 30em; margin: 4em auto">${body}`,
    )

/** The page the person opens to approve or deny a pairing. */
const pairPage = async (request, response, url) => {
  const form = new URLSearchParams(
    request.method === 'POST' ? await readText(request) : url.search,
  )
  const code = (form.get('code') ?? '').trim().toUpperCase()
  forget()
  const pairing = [...pairings.values()].find(
    one => one.userCode === code && one.state === 'pending',
  )

  if (request.method === 'POST' && pairing !== undefined) {
    if (TOKEN !== '' && !isSame(form.get('password') ?? '', TOKEN)) {
      return page(response, 403, '<p>Wrong password. Go back and try again.</p>')
    }
    pairing.state = form.get('action') === 'approve' ? 'approved' : 'denied'

    return page(
      response,
      200,
      `<p>${pairing.state === 'approved' ? 'Approved' : 'Denied'}. You can close this page.</p>`,
    )
  }

  page(
    response,
    200,
    `<h1>Pair a client</h1>` +
      (code !== '' && pairing === undefined
        ? '<p>No pairing is waiting under that code. It may have expired.</p>'
        : '') +
      `<form method="post" action="/pair">` +
      (pairing === undefined
        ? '<p><label>Code <input name="code" autofocus></label></p>'
        : `<p>${escape(pairing.name || 'A client')} asks to receive events from this server.</p>` +
          `<p>Its code is <strong>${escape(pairing.userCode)}</strong>. Approve only if your client shows the same code.</p>` +
          `<input type="hidden" name="code" value="${escape(pairing.userCode)}">`) +
      (TOKEN === '' ? '' : '<p><label>Password <input type="password" name="password"></label></p>') +
      (pairing === undefined
        ? '<button formmethod="get">Find</button>'
        : '<button name="action" value="approve">Approve</button> <button name="action" value="deny">Deny</button>') +
      `</form>`,
  )
}

const handle = async (request, response) => {
  const url = new URL(request.url, 'http://server')
  const route = `${request.method} ${url.pathname}`
  // Pairing is how a client gets a token, so it is open to one without.
  if (route === 'POST /v1/pair') return pair(request, response)
  if (route === 'POST /v1/pair/token') return pairToken(request, response)
  if (url.pathname === '/pair') return pairPage(request, response, url)
  if (!isAuthorized(request)) return send(response, 401, { error: 'unauthorized' })

  if (route === 'GET /v1/poll') return poll(request, response, url)
  if (route === 'POST /v1/push') return push(request, response)
  if (route === 'POST /v1/ack') return ack(request, response)
  if (route === 'POST /v1/reply') return reply(request, response)

  return send(response, 404, { error: 'not found' })
}

const listener = (request, response) =>
  handle(request, response).catch(error =>
    send(response, 400, { error: error.message }),
  )

const server =
  cert && key
    ? https.createServer(
        { cert: readFileSync(cert), key: readFileSync(key) },
        listener,
      )
    : http.createServer(listener)

server.listen(PORT, HOST, () => {
  console.log(
    `turnhook reference server on ${SCHEME}://${HOST}:${PORT}` +
      (TOKEN === '' ? ' (no token: open to anything that can reach it)' : ''),
  )
})
