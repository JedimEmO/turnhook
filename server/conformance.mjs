#!/usr/bin/env node
// Checks a server against the turnhook protocol, version 1. No dependencies.
//
//   node server/conformance.mjs http://localhost:8787
//
// Environment: TURNHOOK_TOKEN (the bearer token, when the server wants one),
// TURNHOOK_PUSH_URL (a URL that makes the server emit one event when it is
// POSTed {"text": "..."}; the reference server's is <endpoint>/v1/push).
// Without a push URL the checks that need an event are skipped.

const base = (process.argv[2] ?? '').replace(/\/+$/, '')
if (base === '') {
  console.error('usage: conformance.mjs <endpoint>')
  process.exit(2)
}

const TOKEN = process.env.TURNHOOK_TOKEN ?? ''
const PUSH = process.env.TURNHOOK_PUSH_URL ?? ''
const session = `conformance-${Date.now().toString(36)}`
const headers = {
  accept: 'application/json',
  'turnhook-protocol': '1',
  ...(TOKEN === '' ? {} : { authorization: `Bearer ${TOKEN}` }),
}

let failed = 0
const check = async (name, body) => {
  try {
    const skipped = await body()
    console.log(`${skipped === 'skip' ? 'skip' : 'pass'}  ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}\n      ${error.message}`)
  }
}
const expect = (isTrue, message) => {
  if (!isTrue) throw new Error(message)
}

const poll = (query, init = {}) =>
  fetch(`${base}/v1/poll?${new URLSearchParams({ session, ...query })}`, {
    headers,
    redirect: 'manual',
    ...init,
  })

const push = text =>
  fetch(PUSH, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ text, session }),
  })

await check('a poll without the token is refused', async () => {
  if (TOKEN === '') return 'skip'
  const response = await poll({ wait: '5' }, { headers: {} })
  expect(
    response.status === 401 || response.status === 403,
    `expected 401 or 403, got ${response.status}`,
  )
})

let cursor
await check('a quiet poll answers within its wait', async () => {
  const started = Date.now()
  const response = await poll({ wait: '5' })
  const took = Date.now() - started
  expect(
    response.status === 200 || response.status === 204,
    `expected 200 or 204, got ${response.status}`,
  )
  expect(took < 7000, `held ${took} ms for wait=5`)
  if (response.status === 200) {
    const body = await response.json()
    expect(Array.isArray(body.events), 'a 200 body needs an events array')
    cursor = body.cursor
  }
})

await check('an acknowledgement is accepted', async () => {
  const response = await fetch(`${base}/v1/ack`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      session,
      results: [{ id: 'conformance-unknown', outcome: 'delivered' }],
    }),
  })
  expect(response.ok, `expected 2xx, got ${response.status}`)
})

let event
let before
await check('a held poll answers when an event arrives', async () => {
  if (PUSH === '') return 'skip'
  before = cursor
  const held = poll({ wait: '10', ...(cursor ? { cursor } : {}) })
  await new Promise(resolve => setTimeout(resolve, 300))
  const pushed = await push('conformance check')
  expect(pushed.ok, `the push URL answered ${pushed.status}`)

  const response = await held
  expect(response.status === 200, `expected 200, got ${response.status}`)
  const body = await response.json()
  expect(Array.isArray(body.events) && body.events.length > 0, 'no events')
  expect(body.events.length <= 32, 'more than 32 events in one poll')
  expect(
    typeof body.cursor === 'string' && body.cursor.length <= 512,
    'the cursor must be a string of 512 characters at most',
  )
  event = body.events.at(-1)
  cursor = body.cursor
})

await check('the event is a CloudEvents 1.0 envelope', async () => {
  if (event === undefined) return 'skip'
  expect(event.specversion === '1.0', 'specversion must be "1.0"')
  for (const name of ['id', 'source', 'type']) {
    expect(
      typeof event[name] === 'string' && event[name] !== '',
      `${name} must be a non-empty string`,
    )
  }
  expect(event.id.length <= 128, 'id must be 128 characters at most')
  expect(event.data !== undefined && event.data !== null, 'data is required')
})

await check('the new cursor does not repeat the event', async () => {
  if (event === undefined) return 'skip'
  const response = await poll({ wait: '5', cursor })
  if (response.status === 204) return undefined
  expect(response.status === 200, `expected 200 or 204, got ${response.status}`)
  const body = await response.json()
  expect(
    !body.events.some(one => one.id === event.id),
    'the event came again after its cursor',
  )

  return undefined
})

await check('the old cursor sends the event again', async () => {
  if (event === undefined || before === undefined) return 'skip'
  const response = await poll({ wait: '5', cursor: before })
  expect(response.status === 200, `expected 200, got ${response.status}`)
  const body = await response.json()
  expect(
    body.events.some(one => one.id === event.id),
    'the event was not resent for the cursor before it',
  )
})

// Pairing is optional: a server without it answers 404 and the checks skip.
let pairing
await check('a pairing starts without a token and names a code and a page', async () => {
  const response = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'turnhook-protocol': '1' },
    body: JSON.stringify({ name: 'conformance' }),
    redirect: 'manual',
  })
  if ([404, 405, 501].includes(response.status)) return 'skip'
  expect(response.status === 200, `expected 200 or 404, got ${response.status}`)
  const body = await response.json()
  for (const name of ['device_code', 'user_code', 'verification_uri']) {
    expect(
      typeof body[name] === 'string' && body[name] !== '',
      `${name} must be a non-empty string`,
    )
  }
  expect(body.user_code.length <= 32, 'user_code must be 32 characters at most')
  expect(
    /^https?:$/.test(new URL(body.verification_uri).protocol),
    'verification_uri must be an http or https URL',
  )
  expect(Number.isFinite(body.expires_in), 'expires_in must be a number of seconds')
  pairing = body

  return undefined
})

await check('a pairing nobody approved is pending', async () => {
  if (pairing === undefined) return 'skip'
  const response = await fetch(`${base}/v1/pair/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'turnhook-protocol': '1' },
    body: JSON.stringify({ device_code: pairing.device_code }),
    redirect: 'manual',
  })
  expect(response.status === 400, `expected 400, got ${response.status}`)
  const body = await response.json()
  expect(
    body.error === 'authorization_pending' || body.error === 'slow_down',
    `expected error authorization_pending, got ${body.error}`,
  )

  return undefined
})

await check('an unknown device code is refused', async () => {
  if (pairing === undefined) return 'skip'
  const response = await fetch(`${base}/v1/pair/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'turnhook-protocol': '1' },
    body: JSON.stringify({ device_code: 'no-such-code' }),
    redirect: 'manual',
  })
  expect(response.status === 400, `expected 400, got ${response.status}`)
  const body = await response.json()
  expect(
    body.error === 'expired_token' || body.error === 'access_denied',
    `expected error expired_token, got ${body.error}`,
  )

  return undefined
})

console.log(failed === 0 ? '\nconformant' : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
