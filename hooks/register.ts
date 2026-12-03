import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { TurnhookHub, TurnhookLink } from '../types'
import {
  MAX_AWAITING,
  MAX_SEEN,
  MAX_TEXT,
  REPLY_TOOL,
  SETTINGS_ALIAS,
  TRIAGE_SCHEMA,
  TRIAGE_SYSTEM,
  aliasFor,
  backoff,
  checkEndpoint,
  frame,
  headers,
  parseAdd,
  parsePairAnswer,
  parsePairing,
  parsePoll,
  parseVerdict,
  pollUrl,
  readConfig,
  readConnections,
  readTokens,
  retryAfter,
  triagePrompt,
} from './protocol'
import type {
  AckResult,
  Config,
  Connection,
  Pairing,
  TurnhookEvent,
} from './protocol'

const EMPTY: TurnhookLink = {
  endpoint: '',
  cursor: null,
  seen: [],
  pending: [],
  awaiting: [],
  generation: 0,
}

const NO_LINKS: TurnhookHub = { epoch: 0, links: {} }

// Change the tag when TurnhookHub's fields change: it declines what an
// earlier version stored, which outlives a reload.
const hub = atom({ plugin: 'turnhook', key: 'hub' } as const, NO_LINKS, {
  shape: 'hub-1',
})

/** The key the connections are kept under in the mod's store. */
const CONNECTIONS = 'connections'

const MINUTE = 60_000
// A refused credential is not retried at the pace of a network fault.
const REFUSED_WAIT = 5 * MINUTE

class Unusable extends Error {}
/** The server said not to come back: the loop ends until the mod reloads. */
class Dismissed extends Error {}

const MAX_PENDING = 256

/** One connection while the session runs. */
type Conn = {
  alias: string
  /** The settings, with this connection's endpoint and token. */
  config: Config
  base: string
  host: string
  /** `project`, `global`, or `settings` for the one the settings describe. */
  scope: string
  state: string
  /** What the status line should say about it, when anything. */
  flag: '' | 'credential refused' | 'reconnecting'
  delivered: number
  dropped: number
  isRefusalLogged: boolean
  /** Set when the connection is removed or replaced: its loop ends. */
  isClosed: boolean
}

type Context = {
  settings: Config
  conns: Map<string, Conn>
  /** Pairings under way, by alias: what the person still has to do. */
  pairings: Map<string, { note: string }>
  /** When each delivery of the last minute was made, over all connections. */
  sent: number[]
  isStopped: boolean
}

/** Changes one connection's link; a link that was removed stays removed. */
const patch = (
  $: EngineInterface,
  alias: string,
  change: (link: TurnhookLink) => TurnhookLink,
): Promise<TurnhookHub> =>
  update($, hub, now => {
    const held = now.links[alias]

    return held === undefined
      ? now
      : { ...now, links: { ...now.links, [alias]: change(held) } }
  })

/** Shows the most pressing fault among the connections, or clears it. */
const signal = ($: EngineInterface, ctx: Context): void => {
  const faulty = [...ctx.conns.values()].filter(one => one.flag !== '')
  const worst =
    faulty.find(one => one.flag === 'credential refused') ?? faulty[0]

  void $.ui.status(
    worst === undefined ? undefined : `turnhook: ${worst.alias} ${worst.flag}`,
  )
}

/** Holds a delivery back until the last minute has room for it. */
const pace = async ($: EngineInterface, ctx: Context): Promise<void> => {
  for (;;) {
    const now = await $.clock.now()
    while (ctx.sent.length > 0 && now - (ctx.sent[0] ?? 0) >= MINUTE) ctx.sent.shift()
    if (ctx.sent.length < ctx.settings.maxPerMinute) {
      ctx.sent.push(now)

      return
    }
    await $.clock.sleep((ctx.sent[0] ?? now) + MINUTE - now)
  }
}

/** Asks the triage model; a missing verdict falls to `triageOnFailure`. */
const judge = async (
  $: EngineInterface,
  ctx: Context,
  event: TurnhookEvent,
): Promise<{ isDelivered: boolean; reason: string }> => {
  const verdict = await $.model
    .complete({
      model: ctx.settings.triageModel,
      system: TRIAGE_SYSTEM,
      prompt: triagePrompt(event, ctx.settings.triageInstructions),
      schema: TRIAGE_SCHEMA,
      maxTokens: 300,
      effort: 'low',
      timeoutMs: 20_000,
    })
    .then(reply => (reply.isAnswered ? parseVerdict(reply.text) : undefined))
    .catch(() => undefined)

  if (verdict === undefined) {
    return {
      isDelivered: ctx.settings.triageOnFailure === 'deliver',
      reason: 'triage-unavailable',
    }
  }

  return { isDelivered: verdict.verdict === 'deliver', reason: verdict.reason }
}

const deliver = async (
  $: EngineInterface,
  ctx: Context,
  conn: Conn,
  event: TurnhookEvent,
): Promise<AckResult> => {
  if (ctx.settings.triage) {
    const judged = await judge($, ctx, event)
    if (!judged.isDelivered) {
      conn.dropped += 1
      $.ui.log(`turnhook: triage dropped ${event.id} (${judged.reason})`)

      return { id: event.id, outcome: 'dropped', reason: judged.reason }
    }
  }

  await pace($, ctx)
  const canReply = ctx.settings.replies && event.isReplyWanted
  if (canReply) {
    await patch($, conn.alias, now => ({
      ...now,
      awaiting: [...now.awaiting, event.id].slice(-MAX_AWAITING),
    }))
  }
  const entered = await $.prompt.submit({
    text: frame(event, conn.host, ctx.settings.replies),
    ...(event.delivery === 'now' ? { wait: false } : {}),
  })
  if ('drop' in entered && entered.drop !== undefined) {
    conn.dropped += 1

    return { id: event.id, outcome: 'dropped', reason: 'refused-by-hook' }
  }
  conn.delivered += 1

  return {
    id: event.id,
    outcome: 'delivered',
    ...(event.isReplyWanted && !canReply ? { reason: 'replies-off' } : {}),
  }
}

/** Replaces or adds results among those waiting to be acknowledged. */
const record = (
  $: EngineInterface,
  alias: string,
  results: readonly AckResult[],
): Promise<TurnhookHub> =>
  patch($, alias, now => {
    const ids = new Set(results.map(one => one.id))

    return {
      ...now,
      pending: [
        ...now.pending.filter(one => !ids.has(one.id)),
        ...results,
      ].slice(-MAX_PENDING),
    }
  })

/**
 * Tells the server what became of each event. A result stays pending until
 * the server accepts it, so a failed request is made again before the next
 * poll. One still `interrupted` here was cut short by a crash or a reload.
 */
const acknowledge = async (
  $: EngineInterface,
  conn: Conn,
  session: string,
): Promise<void> => {
  const pending = (await read($, hub)).links[conn.alias]?.pending ?? []
  if (pending.length === 0) return

  const accepted = await $.http
    .fetch(`${conn.base}/v1/ack`, {
      method: 'POST',
      headers: { ...headers(conn.config), 'content-type': 'application/json' },
      body: JSON.stringify({ session, results: pending }),
      timeoutMs: 10_000,
      redirect: 'manual',
    })
    .then(response => response.ok)
    .catch(() => false)
  if (!accepted) return

  const sent = new Set(pending.map(one => `${one.id} ${one.outcome}`))
  await patch($, conn.alias, now => ({
    ...now,
    pending: now.pending.filter(one => !sent.has(`${one.id} ${one.outcome}`)),
  }))
}

/**
 * Claims an event for this loop. Only the first claim of an id is fresh, so
 * two loops that were handed the same event start one turn between them.
 */
const claim = async (
  $: EngineInterface,
  alias: string,
  id: string,
): Promise<boolean> => {
  let isFresh = false
  await patch($, alias, now => {
    isFresh = !now.seen.includes(id)
    if (isFresh) {
      // Remembered before it is handed over, so a crash in between cannot
      // start its turn twice; the server then reads `interrupted` for it.
      return {
        ...now,
        seen: [...now.seen, id].slice(-MAX_SEEN),
        pending: [...now.pending, { id, outcome: 'interrupted' }].slice(
          -MAX_PENDING,
        ),
      }
    }

    // A result already waiting for this id says more than `duplicate`.
    return now.pending.some(one => one.id === id)
      ? now
      : {
          ...now,
          pending: [...now.pending, { id, outcome: 'duplicate' }].slice(
            -MAX_PENDING,
          ),
        }
  })

  return isFresh
}

/**
 * One poll, from request to stored cursor. Resolves how long to wait before
 * the next one; throws `Unusable` for an answer worth backing off on.
 */
const poll = async (
  $: EngineInterface,
  ctx: Context,
  conn: Conn,
  session: string,
  held: TurnhookLink,
): Promise<number> => {
  // Redirects are not followed: the token must not travel to another host.
  const response = await $.http.fetch(
    pollUrl(conn.base, conn.config, session, held.cursor),
    {
      headers: headers(conn.config),
      timeoutMs: (conn.config.waitSeconds + 20) * 1000,
      redirect: 'manual',
    },
  )
  // Removed or replaced while the poll was held: its events are not ours.
  if (conn.isClosed || ctx.isStopped) return 0

  if (response.status === 410) throw new Dismissed('the endpoint is gone')
  if (response.status === 426) {
    throw new Dismissed('the server does not speak protocol version 1')
  }
  if (response.status === 401 || response.status === 403) {
    conn.state = `refused by the server (${response.status}); add it again to pair again`
    conn.flag = 'credential refused'
    signal($, ctx)
    if (!conn.isRefusalLogged) {
      conn.isRefusalLogged = true
      $.ui.log(`turnhook: ${conn.host} refused the credential; retrying slowly`)
    }

    return retryAfter(response.headers['retry-after']) ?? REFUSED_WAIT
  }
  if (response.status === 429 || response.status === 503) {
    const wait = retryAfter(response.headers['retry-after'])
    if (wait !== undefined) {
      conn.state = `asked to wait by the server (${response.status})`

      return wait
    }
  }
  if (response.status !== 200 && response.status !== 204) {
    throw new Unusable(`status ${response.status}`)
  }

  conn.isRefusalLogged = false
  conn.state = 'connected'
  conn.flag = ''
  signal($, ctx)
  if (response.status === 204) return 0

  const parsed = parsePoll(response.text)
  if (!parsed.ok) throw new Unusable(parsed.reason)

  if (parsed.rejected.length > 0) await record($, conn.alias, parsed.rejected)
  for (const event of parsed.body.events) {
    if (!(await claim($, conn.alias, event.id))) continue
    await record($, conn.alias, [await deliver($, ctx, conn, event)])
  }

  const cursor = parsed.body.cursor ?? held.cursor
  await patch($, conn.alias, now => ({ ...now, cursor }))

  return parsed.body.retryAfterMs ?? 0
}

/**
 * Serves the reply tool: sends Claude's answer for one event to the server
 * that pushed it. Only an event that asked, and has no answer yet, takes one.
 */
const reply = async (
  $: EngineInterface,
  ctx: Context,
  input: Record<string, unknown>,
): Promise<string> => {
  const id = typeof input.event_id === 'string' ? input.event_id : ''
  const text = typeof input.text === 'string' ? input.text.trim() : ''

  if (text === '' || text.length > MAX_TEXT) {
    return `Not sent: the text must be 1 to ${MAX_TEXT} characters.`
  }
  const { links } = await read($, hub)
  const conn = [...ctx.conns.values()].find(
    one => one.base !== '' && links[one.alias]?.awaiting.includes(id),
  )
  if (conn === undefined) {
    return 'Not sent: no event with that id is waiting for a reply.'
  }

  const session = await $.session.id()
  const status = await $.http
    .fetch(`${conn.base}/v1/reply`, {
      method: 'POST',
      headers: { ...headers(conn.config), 'content-type': 'application/json' },
      body: JSON.stringify({ session, id, text }),
      timeoutMs: 15_000,
      redirect: 'manual',
    })
    .then(response => response.status)
    .catch(() => 0)
  if (status < 200 || status >= 300) {
    return `Not sent: the server answered ${status === 0 ? 'nothing' : status}. Try again later.`
  }

  await patch($, conn.alias, now => ({
    ...now,
    awaiting: now.awaiting.filter(one => one !== id),
  }))

  return `Reply to ${id} sent to ${conn.host}.`
}

/** Polls for the connection's life; ends when a newer loop has taken over. */
const run = async (
  $: EngineInterface,
  ctx: Context,
  conn: Conn,
): Promise<void> => {
  const session = await $.session.id()
  const started = await update($, hub, now => {
    const held = now.links[conn.alias]
    const epoch = now.epoch + 1

    return {
      epoch,
      links: {
        ...now.links,
        [conn.alias]: {
          ...(held?.endpoint === conn.base
            ? held
            : { ...EMPTY, endpoint: conn.base }),
          generation: epoch,
        },
      },
    }
  })
  const mine = started.epoch
  let failures = 0

  while (!ctx.isStopped && !conn.isClosed) {
    await acknowledge($, conn, session)
    const held = (await read($, hub)).links[conn.alias]
    if (held === undefined || held.generation !== mine) return

    let wait: number
    try {
      wait = await poll($, ctx, conn, session, held)
      failures = 0
    } catch (error) {
      if (error instanceof Dismissed) {
        conn.state = `stopped (${error.message})`
        conn.flag = ''
        signal($, ctx)
        $.ui.log(`turnhook stopped for ${conn.host}: ${error.message}`)

        return
      }
      failures += 1
      wait = backoff(failures, Math.random())
      const why = error instanceof Unusable ? error.message : 'unreachable'
      conn.state = `retrying (${why}, attempt ${failures})`
      if (failures >= 3) {
        conn.flag = 'reconnecting'
        signal($, ctx)
      }
    }
    if (wait > 0) await $.clock.sleep(wait)
  }
}

/** Starts a connection's loop, in place of any loop its alias had. */
const open = async (
  $: EngineInterface,
  ctx: Context,
  one: Connection,
  scope: string,
): Promise<Conn> => {
  const token =
    one.token ??
    readTokens((await $.env.get('TURNHOOK_TOKENS')) ?? '')[one.alias] ??
    ''
  const conn: Conn = {
    alias: one.alias,
    config: { ...ctx.settings, endpoint: one.endpoint, token },
    base: '',
    host: '',
    scope,
    state: 'starting',
    flag: '',
    delivered: 0,
    dropped: 0,
    isRefusalLogged: false,
    isClosed: false,
  }
  const previous = ctx.conns.get(one.alias)
  if (previous !== undefined) previous.isClosed = true
  ctx.conns.set(one.alias, conn)

  const endpoint = checkEndpoint(conn.config)
  if (!endpoint.ok) {
    conn.state = `off (${endpoint.reason})`
    $.ui.log(`turnhook: ${one.alias} is off: ${endpoint.reason}`)

    return conn
  }
  conn.base = endpoint.base
  conn.host = endpoint.host
  // The loop outlives the hook that started it. A rejection here means the
  // module was unloaded under it, and the next copy starts its own.
  void run($, ctx, conn).catch(() => {
    conn.state = 'stopped'
  })

  return conn
}

/** Rewrites the stored connections; false when the store kept changing. */
const save = async (
  $: EngineInterface,
  change: (list: Connection[]) => Connection[],
): Promise<boolean> => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const held = await $.store.get(CONNECTIONS, { isVersioned: true })
    const written = await $.store.set(
      CONNECTIONS,
      change(readConnections(held.value)),
      { ifVersion: held.version },
    )
    if (written.isSet) return true
  }

  return false
}

/** Whether a stored connection applies in the project at `root`. */
const applies = (one: Connection, root: string): boolean =>
  one.root === null || one.root === root

/** Keeps a connection and starts it. Resolves what to tell the person. */
const keep = async (
  $: EngineInterface,
  ctx: Context,
  one: Connection,
): Promise<boolean> => {
  const isKept = await save($, list => [
    ...list.filter(
      held =>
        held.alias !== one.alias ||
        (held.root !== null && one.root !== null && held.root !== one.root),
    ),
    one,
  ])
  if (isKept) await open($, ctx, one, one.root === null ? 'global' : 'project')

  return isKept
}

/**
 * Waits for the person to approve a pairing in their browser, then keeps the
 * connection with the token the server issued for it.
 */
const pair = async (
  $: EngineInterface,
  ctx: Context,
  one: Connection,
  base: string,
  pairing: Pairing,
): Promise<void> => {
  const mine = { note: `waiting for approval of code ${pairing.userCode}` }
  ctx.pairings.set(one.alias, mine)
  const deadline = (await $.clock.now()) + pairing.expiresInMs
  let interval = pairing.intervalMs
  let outcome = 'the code expired'

  while (!ctx.isStopped && ctx.pairings.get(one.alias) === mine) {
    await $.clock.sleep(interval)
    if ((await $.clock.now()) > deadline) break

    const answer = await $.http
      .fetch(`${base}/v1/pair/token`, {
        method: 'POST',
        headers: {
          ...headers({ ...ctx.settings, token: '' }),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ device_code: pairing.deviceCode }),
        timeoutMs: 15_000,
        redirect: 'manual',
      })
      .then(response => parsePairAnswer(response.status, response.text))
      .catch(() => parsePairAnswer(0, ''))

    if (answer.kind === 'pending') continue
    if (answer.kind === 'slow') {
      interval += 5000
      continue
    }
    if (answer.kind === 'token') {
      const isKept = await keep($, ctx, { ...one, token: answer.token })
      outcome = isKept ? '' : 'the connection could not be saved'
    } else {
      outcome = answer.reason
    }
    break
  }

  if (ctx.pairings.get(one.alias) !== mine) return
  ctx.pairings.delete(one.alias)
  $.ui.log(
    outcome === ''
      ? `turnhook: paired with ${one.alias}; the connection is on`
      : `turnhook: pairing with ${one.alias} did not finish: ${outcome}`,
  )
}

const USAGE = [
  '/turnhook                      list the connections',
  '/turnhook add <url> [alias]    connect to a server, pairing when it offers to',
  '    --global                   in every project, not only this one',
  '/turnhook remove <alias>       drop a connection',
].join('\n')

const add = async (
  $: EngineInterface,
  ctx: Context,
  words: readonly string[],
): Promise<string> => {
  const asked = parseAdd(words)
  if (!asked.ok) return `Not added: ${asked.reason}.\n\n${USAGE}`

  const endpoint = checkEndpoint({ ...ctx.settings, endpoint: asked.endpoint })
  if (!endpoint.ok) return `Not added: ${endpoint.reason}.`

  const root = await $.session.root()
  const held = readConnections(await $.store.get(CONNECTIONS)).filter(one =>
    applies(one, root),
  )
  // A chosen alias replaces its connection; a default one never does.
  let alias = asked.alias ?? aliasFor(asked.endpoint)
  if (asked.alias === undefined) {
    const stem = alias === SETTINGS_ALIAS ? 'server' : alias.slice(0, 28)
    for (let count = 2; ; count += 1) {
      const taken = held.find(one => one.alias === alias)
      if (alias !== SETTINGS_ALIAS && (taken === undefined || taken.endpoint === asked.endpoint)) {
        break
      }
      alias = `${stem}-${count}`
    }
  }
  const one: Connection = {
    alias,
    endpoint: asked.endpoint,
    root: asked.isGlobal ? null : root,
  }
  const where = asked.isGlobal ? 'every project' : 'this project'

  // A token the environment already holds for the alias needs no pairing.
  const named = readTokens((await $.env.get('TURNHOOK_TOKENS')) ?? '')
  if (named[alias] !== undefined) {
    if (!(await keep($, ctx, one))) {
      return 'Not added: the connection could not be saved.'
    }

    return [
      `Added ${alias} (${endpoint.host}) for ${where}.`,
      `Its token is read from TURNHOOK_TOKENS.`,
    ].join('\n')
  }

  const started = await $.http
    .fetch(`${endpoint.base}/v1/pair`, {
      method: 'POST',
      headers: {
        ...headers({ ...ctx.settings, token: '' }),
        'content-type': 'application/json',
      },
      body: JSON.stringify(
        ctx.settings.name === '' ? {} : { name: ctx.settings.name },
      ),
      timeoutMs: 15_000,
      redirect: 'manual',
    })
    .catch(() => undefined)
  if (started === undefined) {
    return `Not added: ${endpoint.host} could not be reached.`
  }
  if ([404, 405, 501].includes(started.status)) {
    if (!(await keep($, ctx, one))) {
      return 'Not added: the connection could not be saved.'
    }

    return [
      `Added ${alias} (${endpoint.host}) for ${where}, with no token.`,
      'The server does not offer pairing. If it asks for a token, start Claude Code',
      `with TURNHOOK_TOKENS="${alias}=<token>" in the environment.`,
    ].join('\n')
  }
  const pairing = started.ok ? parsePairing(started.text) : undefined
  if (pairing === undefined) {
    return `Not added: ${endpoint.host} answered ${started.status} to the pairing request.`
  }

  void pair($, ctx, one, endpoint.base, pairing).catch(() => {
    ctx.pairings.delete(alias)
  })

  return [
    `Pairing ${alias} (${endpoint.host}) for ${where}.`,
    '',
    `Open ${pairing.verificationUri}`,
    pairing.hasCodeInUri
      ? `and check that the page shows the code ${pairing.userCode} before you approve.`
      : `and enter the code ${pairing.userCode}.`,
    '',
    `The connection starts once you approve. The code is good for ${Math.round(pairing.expiresInMs / MINUTE)} minutes.`,
  ].join('\n')
}

const remove = async (
  $: EngineInterface,
  ctx: Context,
  alias: string,
): Promise<string> => {
  if (alias === '') return `Not removed: name the connection.\n\n${USAGE}`
  if (alias === SETTINGS_ALIAS) {
    return 'Not removed: that connection comes from the settings or the environment. Clear the endpoint there.'
  }

  const root = await $.session.root()
  const isPairing = ctx.pairings.delete(alias)
  const isHeld = readConnections(await $.store.get(CONNECTIONS)).some(
    one => one.alias === alias && applies(one, root),
  )
  if (!isHeld) {
    return isPairing
      ? `Stopped pairing ${alias}.`
      : `Not removed: there is no connection named ${alias}.`
  }
  if (!(await save($, list => list.filter(one => !(one.alias === alias && applies(one, root)))))) {
    return 'Not removed: the connections could not be saved.'
  }

  const conn = ctx.conns.get(alias)
  if (conn !== undefined) {
    conn.isClosed = true
    conn.flag = ''
    ctx.conns.delete(alias)
    signal($, ctx)
  }
  await update($, hub, now => {
    const { [alias]: _gone, ...links } = now.links

    return { ...now, links }
  })

  return `Removed ${alias}. Sessions that are already running keep it until they restart.`
}

const report = (ctx: Context): string => {
  const { settings } = ctx
  const lines = [...ctx.conns.values()].map(
    one =>
      `  ${one.alias}  ${one.config.endpoint}  ${one.state}  (${one.scope}; delivered ${one.delivered}, dropped ${one.dropped})`,
  )
  for (const [alias, pairing] of ctx.pairings) {
    lines.push(`  ${alias}  ${pairing.note}`)
  }

  return [
    lines.length === 0
      ? 'No connections. Add one with /turnhook add <url>.'
      : `${lines.length} connection${lines.length === 1 ? '' : 's'}`,
    ...lines,
    `triage ${settings.triage ? `on (${settings.triageModel})` : 'off'}, replies ${settings.replies ? 'on' : 'off'}`,
  ].join('\n')
}

const command = async (
  $: EngineInterface,
  ctx: Context,
  args: string,
): Promise<string> => {
  const [verb = '', ...words] = args.trim().split(/\s+/)

  if (verb === '' || verb === 'list' || verb === 'status') return report(ctx)
  if (verb === 'add') return add($, ctx, words)
  if (verb === 'remove') return remove($, ctx, words[0] ?? '')

  return USAGE
}

export const register: Register = (on, options) => {
  const ctx: Context = {
    settings: readConfig(options),
    conns: new Map(),
    pairings: new Map(),
    sent: [],
    isStopped: false,
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'turnhook',
      description: 'List, add or remove the servers that may start a turn',
    })

    if (ctx.settings.replies) {
      await $.tool.register({
        name: 'reply',
        description:
          'Sends your answer to the external service that pushed a turnhook event and asked for one. Use it once per event, when the frame of the event says the sender asked for an answer. The text leaves this machine.',
        inputSchema: {
          type: 'object',
          properties: {
            event_id: {
              type: 'string',
              description: 'The event id from the turnhook frame.',
            },
            text: { type: 'string', description: 'The answer to send.' },
          },
          required: ['event_id', 'text'],
          additionalProperties: false,
        },
        isDeferred: false,
      })
    }

    // The environment stands in for an option left empty, so a token can
    // stay out of the settings file.
    const endpoint =
      ctx.settings.endpoint ||
      ((await $.env.get('TURNHOOK_ENDPOINT')) ?? '').trim().replace(/\/+$/, '')
    if (endpoint !== '') {
      const token =
        ctx.settings.token || ((await $.env.get('TURNHOOK_TOKEN')) ?? '').trim()
      await open(
        $,
        ctx,
        {
          alias: SETTINGS_ALIAS,
          endpoint,
          ...(token === '' ? {} : { token }),
          root: null,
        },
        'settings',
      )
    }

    const kept = readConnections(await $.store.get(CONNECTIONS))
    if (kept.length > 0) {
      const root = await $.session.root()
      // A project's own connection stands before a global one of its alias.
      const mine = [
        ...kept.filter(one => one.root === null),
        ...kept.filter(one => one.root === root),
      ]
      for (const one of new Map(mine.map(each => [each.alias, each])).values()) {
        await open($, ctx, one, one.root === null ? 'global' : 'project')
      }
    }

    return started
  })

  on('tool.run', { tool: REPLY_TOOL }, async ($, e) => {
    const said = await reply($, ctx, e as unknown as Record<string, unknown>)

    return said.startsWith('Not sent')
      ? { result: said, isError: true as const }
      : { result: said }
  })

  on('session.end', ($, e, next) => {
    ctx.isStopped = true

    return next(e)
  })

  on('command.run', { command: 'turnhook' }, async ($, e) => ({
    text: await command($, ctx, e.args),
  }))
}
