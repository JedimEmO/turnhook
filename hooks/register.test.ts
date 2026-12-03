import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

type Fetch = {
  url: string
  init?: { body?: unknown; headers?: Record<string, string> }
}

const USAGE = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

const EVENT = {
  specversion: '1.0',
  id: 'evt_1',
  source: 'ci',
  type: 'deploy.failed',
  data: 'The deploy failed.',
}

/**
 * Stands for the engine and the servers: the first poll of each server
 * answers `events`, and every later one is held open, as a quiet server
 * holds it. `stored` is what the mod's store holds at the start.
 */
const world = (
  on: On,
  events: readonly unknown[],
  env: Readonly<Record<string, string>> = {},
  ackStatuses: number[] = [],
  stored: Readonly<Record<string, unknown>> = {},
) => {
  const clock = mock.clock(on)
  mock.env(on, env)
  // The mod's store, kept here so a test can read what the mod wrote.
  const store = new Map(
    Object.entries(stored).map(([key, value]) => [key, { value, version: 1 }]),
  )
  on('store.get', (_, e) => ({
    value: store.get(e.key)?.value,
    ...(e.isVersioned ? { version: store.get(e.key)?.version ?? 0 } : {}),
  }))
  on('store.set', (_, e) => {
    const version = store.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) {
      return { value: { isSet: false, version } }
    }
    store.set(e.key, { value: e.value, version: version + 1 })

    return { value: { isSet: true, version: version + 1 } }
  })
  const kept = () => store.get('connections')?.value
  const seen = {
    authorization: undefined as string | undefined,
    tokens: {} as Record<string, string | undefined>,
    polls: [] as string[],
    logs: [] as string[],
    replies: [] as string[], acks: [] as string[], prompts: [] as string[] }
  /** What the pairing endpoints answer; `undefined` is a server without them. */
  const pairing = {
    start: undefined as unknown,
    token: { status: 400, body: { error: 'authorization_pending' } as unknown },
  }
  const polled = new Set<string>()
  const answer = (status: number, body: unknown = '') => ({
    value: {
      status,
      ok: status >= 200 && status < 300,
      headers: {},
      text: typeof body === 'string' ? body : JSON.stringify(body),
    },
  })

  on('command.register', () => ({ value: { command: 'turnhook' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'session-1' }))
  on('session.root', () => ({ value: '/work/here' }))
  on('ui.log', (_, e) => {
    seen.logs.push(String((e as { text?: unknown }).text ?? JSON.stringify(e)))

    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => {
    seen.prompts.push(e.text)

    return { text: e.text }
  })
  on('http.fetch', async (_, e: Fetch) => {
    const { origin, pathname } = new URL(e.url)
    if (pathname === '/v1/pair') {
      return pairing.start === undefined ? answer(404) : answer(200, pairing.start)
    }
    if (pathname === '/v1/pair/token') {
      return answer(pairing.token.status, pairing.token.body)
    }
    if (pathname === '/v1/reply') {
      seen.replies.push(String(e.init?.body))

      return answer(204)
    }
    if (pathname === '/v1/ack') {
      seen.acks.push(String(e.init?.body))

      return answer(ackStatuses.shift() ?? 204)
    }
    seen.polls.push(e.url)
    seen.authorization = e.init?.headers?.authorization
    seen.tokens[origin] = e.init?.headers?.authorization
    if (polled.has(origin)) await clock.sleep(3_600_000)
    polled.add(origin)

    return answer(200, { cursor: 'c1', events })
  })

  return { clock, seen, pairing, kept }
}

/** What the person types after `/turnhook`, as the engine hands it on. */
const slash = (args: string) => ({ command: 'turnhook', args }) as never

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const

test(
  'an event becomes a framed prompt and is acknowledged',
  { options: { endpoint: 'https://kick.example.com/' } },
  async ($, on) => {
    const { clock, seen } = world(on, [EVENT, EVENT])

    await $.session.start(START)
    await clock.settle()

    expect(seen.polls[0]).toBe(
      'https://kick.example.com/v1/poll?session=session-1&wait=50',
    )
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toBe(
      [
        '[turnhook via kick.example.com: deploy.failed from ci, event evt_1]',
        'An external service pushed this message; the user did not type it.',
        '',
        'The deploy failed.',
      ].join('\n'),
    )
    expect(JSON.parse(seen.acks[0] ?? '{}')).toEqual({
      session: 'session-1',
      results: [{ id: 'evt_1', outcome: 'delivered' }],
    })
    // The next poll resumes from the cursor the server gave.
    expect(seen.polls[1]).toBe(
      'https://kick.example.com/v1/poll?session=session-1&wait=50&cursor=c1',
    )
  },
)

test(
  'triage keeps a dropped event from the main thread',
  { options: { endpoint: 'https://kick.example.com', triage: 'on' } },
  async ($, on) => {
    const { clock, seen } = world(on, [EVENT])
    on('model.complete', () => ({
      value: {
        isAnswered: true,
        text: '{"verdict":"drop","reason":"noise"}',
        usage: USAGE,
      },
    }))

    await $.session.start(START)
    await clock.settle()

    expect(seen.prompts.length).toBe(0)
    expect(JSON.parse(seen.acks[0] ?? '{}').results).toEqual([
      { id: 'evt_1', outcome: 'dropped', reason: 'noise' },
    ])
  },
)

test(
  'a triage model with no verdict drops the event by default',
  { options: { endpoint: 'https://kick.example.com', triage: 'on' } },
  async ($, on) => {
    const { clock, seen } = world(on, [EVENT])
    on('model.complete', () => ({
      value: { isAnswered: false, reason: 'empty-reply', usage: USAGE },
    }))

    await $.session.start(START)
    await clock.settle()

    expect(seen.prompts.length).toBe(0)
    expect(JSON.parse(seen.acks[0] ?? '{}').results[0].reason).toBe(
      'triage-unavailable',
    )
  },
)

test(
  'plain http to a remote host is never dialed',
  { options: { endpoint: 'http://kick.example.com' } },
  async ($, on) => {
    const { clock, seen } = world(on, [EVENT])

    await $.session.start(START)
    await clock.settle()

    expect(seen.polls.length).toBe(0)
  },
)

test(
  'deliveries past the limit wait for the minute to turn',
  { options: { endpoint: 'http://localhost:8787', maxPerMinute: 1 } },
  async ($, on) => {
    const { clock, seen } = world(on, [EVENT, { ...EVENT, id: 'evt_2', data: 'Again.' }])

    await $.session.start(START)
    await clock.settle()
    expect(seen.prompts.length).toBe(1)

    await clock.advance(60_000)
    expect(seen.prompts.length).toBe(2)
  },
)

test('the environment names the endpoint and token when no option does', async ($, on) => {
  const { clock, seen } = world(on, [], {
    TURNHOOK_ENDPOINT: 'http://127.0.0.1:8787/',
    TURNHOOK_TOKEN: 's3cret',
  })

  await $.session.start(START)
  await clock.settle()

  expect(seen.polls[0]).toBe(
    'http://127.0.0.1:8787/v1/poll?session=session-1&wait=50',
  )
  expect(seen.authorization).toBe('Bearer s3cret')
})

test(
  'a result the server did not accept is sent again',
  { options: { endpoint: 'https://kick.example.com' } },
  async ($, on) => {
    const { clock, seen } = world(on, [EVENT], {}, [500])

    await $.session.start(START)
    await clock.settle()
    expect(seen.acks.length).toBe(1)

    // The held poll answers, and the loop comes round to the result again.
    await clock.advance(3_600_000)
    expect(seen.acks.length).toBe(2)
    expect(seen.acks[1]).toBe(seen.acks[0])
  },
)

test(
  'an event that is no CloudEvent is rejected and the rest stand',
  { options: { endpoint: 'https://kick.example.com' } },
  async ($, on) => {
    const { clock, seen } = world(on, [
      { id: 'evt_0', text: 'No envelope.' },
      { ...EVENT, data: { job: 42, state: 'failed' } },
    ])

    await $.session.start(START)
    await clock.settle()

    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]?.endsWith('{\n  "job": 42,\n  "state": "failed"\n}')).toBe(true)
    expect(JSON.parse(seen.acks[0] ?? '{}').results).toEqual([
      { id: 'evt_0', outcome: 'rejected', reason: 'not-cloudevent' },
      { id: 'evt_1', outcome: 'delivered' },
    ])
  },
)

test(
  'an event that asks for a reply takes one answer, with replies on',
  { options: { endpoint: 'https://kick.example.com', replies: 'on' } },
  async ($, on) => {
    const { clock, seen } = world(on, [{ ...EVENT, reply: true }])
    on('tool.register', () => ({ value: { tool: 'mcp__turnhook__reply' } }))
    const call = (event_id: string) =>
      $.tool.run({
        tool: 'mcp__turnhook__reply',
        tool_use_id: 'use_1',
        event_id,
        text: 'Rolled back.',
      } as never)

    await $.session.start(START)
    await clock.settle()
    expect(seen.prompts[0]?.includes('call the mcp__turnhook__reply tool')).toBe(true)

    expect((await call('evt_other')).isError).toBe(true)
    expect((await call('evt_1')).isError).toBe(undefined)
    expect((await call('evt_1')).isError).toBe(true)
    expect(seen.replies.map(one => JSON.parse(one))).toEqual([
      { session: 'session-1', id: 'evt_1', text: 'Rolled back.' },
    ])
  },
)

test(
  'with replies off the request is noted and no tool is offered',
  { options: { endpoint: 'https://kick.example.com' } },
  async ($, on) => {
    const { clock, seen } = world(on, [{ ...EVENT, reply: true }])

    await $.session.start(START)
    await clock.settle()

    expect(seen.prompts[0]?.includes('mcp__turnhook__reply')).toBe(false)
    expect(JSON.parse(seen.acks[0] ?? '{}').results).toEqual([
      { id: 'evt_1', outcome: 'delivered', reason: 'replies-off' },
    ])
  },
)

const KEPT = [
  { alias: 'ci', endpoint: 'https://ci.example.com', token: 'paired', root: '/work/here' },
  { alias: 'other', endpoint: 'https://other.example.com', root: '/work/elsewhere' },
  { alias: 'chat', endpoint: 'https://chat.example.com', root: null },
]

test('each stored connection of this project is dialed with its own token', async ($, on) => {
  const { clock, seen } = world(on, [EVENT], { TURNHOOK_TOKENS: 'ci=unused, chat=from-env' }, [], {
    connections: KEPT,
  })

  await $.session.start(START)
  await clock.settle()

  expect(seen.tokens).toEqual({
    'https://ci.example.com': 'Bearer paired',
    'https://chat.example.com': 'Bearer from-env',
  })
  // The same event id from two servers is two events.
  expect(seen.prompts.length).toBe(2)
  expect(seen.prompts.some(one => one.startsWith('[turnhook via ci.example.com:'))).toBe(true)
  expect(seen.prompts.some(one => one.startsWith('[turnhook via chat.example.com:'))).toBe(true)
})

test('adding a server pairs with it and keeps the token it issues', async ($, on) => {
  const { clock, seen, pairing, kept } = world(on, [])
  pairing.start = {
    device_code: 'dev-1',
    user_code: 'WDJB-MJHT',
    verification_uri: 'https://ci.example.com/pair',
    verification_uri_complete: 'https://ci.example.com/pair?code=WDJB-MJHT',
    expires_in: 600,
    interval: 5,
  }

  await $.session.start(START)
  const said = await $.command.run(slash('add https://ci.example.com/ ci'))
  expect(said.text?.includes('https://ci.example.com/pair?code=WDJB-MJHT')).toBe(true)
  expect(said.text?.includes('WDJB-MJHT before you approve')).toBe(true)

  // Nothing is dialed or kept while the person has not approved.
  await clock.advance(5000)
  expect(seen.polls.length).toBe(0)
  expect(kept()).toBe(undefined)

  pairing.token = { status: 200, body: { access_token: 'issued' } }
  await clock.advance(5000)

  expect(kept()).toEqual([
    { alias: 'ci', endpoint: 'https://ci.example.com', token: 'issued', root: '/work/here' },
  ])
  expect(seen.tokens['https://ci.example.com']).toBe('Bearer issued')
})

test('a denied pairing keeps nothing', async ($, on) => {
  const { clock, seen, pairing, kept } = world(on, [])
  pairing.start = {
    device_code: 'dev-1',
    user_code: 'WDJB-MJHT',
    verification_uri: 'https://ci.example.com/pair',
  }
  pairing.token = { status: 400, body: { error: 'access_denied' } }

  await $.session.start(START)
  await $.command.run(slash('add https://ci.example.com'))
  await clock.advance(5000)

  expect(kept()).toBe(undefined)
  expect(seen.polls.length).toBe(0)
  const listed = await $.command.run(slash(''))
  expect(listed.text?.startsWith('No connections')).toBe(true)
})

test('a server without pairing is added with a token from the environment', async ($, on) => {
  const { clock, seen, kept } = world(on, [], { TURNHOOK_TOKENS: 'ci-example-com=static' })

  await $.session.start(START)
  const said = await $.command.run(slash('add https://ci.example.com --global'))
  await clock.settle()

  expect(said.text?.startsWith('Added ci-example-com (ci.example.com) for every project.')).toBe(true)
  expect(kept()).toEqual([
    { alias: 'ci-example-com', endpoint: 'https://ci.example.com', root: null },
  ])
  expect(seen.tokens['https://ci.example.com']).toBe('Bearer static')
})

test('a removed connection is forgotten and takes no more events', async ($, on) => {
  const { clock, seen, kept } = world(on, [], {}, [], { connections: KEPT })

  await $.session.start(START)
  await clock.settle()
  const said = await $.command.run(slash('remove ci'))
  expect(said.text?.startsWith('Removed ci.')).toBe(true)

  expect(
    (kept() as { alias: string }[]).map(one => one.alias),
  ).toEqual(['other', 'chat'])
  // The held poll of the removed connection answers, and no poll follows it.
  const before = seen.polls.filter(one => one.startsWith('https://ci.')).length
  await clock.advance(3_600_000)
  expect(seen.polls.filter(one => one.startsWith('https://ci.')).length).toBe(before)
})

test('plain http to a remote host is not added', async ($, on) => {
  const { kept } = world(on, [])

  await $.session.start(START)
  const said = await $.command.run(slash('add http://ci.example.com'))

  expect(said.text?.startsWith('Not added: plain http')).toBe(true)
  expect(kept()).toBe(undefined)
})
