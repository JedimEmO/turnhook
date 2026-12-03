/**
 * What the mod keeps for one connection, so a reload resumes where it stood.
 */
export type TurnhookLink = {
  /** The endpoint the cursor belongs to; a changed endpoint starts over. */
  endpoint: string
  /** The server's opaque position, echoed on the next poll. */
  cursor: string | null
  /** Ids of events already handled, newest last. */
  seen: string[]
  /**
   * What became of events, not yet accepted by the server; sent again until
   * it is. `interrupted` stands for an event while it is being handled.
   */
  pending: { id: string; outcome: string; reason?: string }[]
  /** Ids of delivered events that asked for a reply and have none yet. */
  awaiting: string[]
  /** The hub's epoch when this link's loop started; an older loop stops. */
  generation: number
}

/** Every connection's link for the session, by alias. */
export type TurnhookHub = {
  /** Raised by each loop that starts, so no two loops share a generation. */
  epoch: number
  links: Record<string, TurnhookLink>
}

declare module 'claude-code' {
  interface PluginState {
    turnhook: { hub: Shaped<TurnhookHub> }
  }
}
