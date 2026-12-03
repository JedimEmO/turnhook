# turnhook

A Claude Code mod that lets a server push a message into a running session and start a turn.

A session normally acts only when you type.
When a deploy fails, a review lands or a long job finishes, something outside the session knows before Claude does,
and it has no way to say so.

`turnhook` dials out from the session to a server you name and holds a long-poll open.
When the server answers with a message, Claude reads it and responds.
The session only makes outbound requests, so it works behind NAT and firewalls with no listening port.

## Install

Type this at the prompt of a Claude Code session.

```
/plugin install turnhook --marketplace JedimEmO/turnhook
```

Answer `y` to add the marketplace, then pick a scope.
From a shell, the same install is `claude plugin install turnhook --marketplace JedimEmO/turnhook`.
In the desktop app, click + next to the prompt box, then Plugins, add the marketplace `JedimEmO/turnhook`, then add the plugin.

The mod has no dependencies, and it stays idle until you connect it to a server.

## Connecting to a server

Add a server from the prompt.

```
/turnhook add https://turnhook.example.com
```

The mod asks the server to pair, and prints a link and a short code.
Open the link, check that the page shows the same code, and approve.
The server then issues a token for this connection, and the long-poll starts.
You never type or paste a secret.

A connection is kept between sessions, so you add a server once.
It belongs to the project you added it in; `--global` applies it to every project.

```
/turnhook add https://ci.example.com ci
/turnhook add https://chat.example.com chat --global
/turnhook
/turnhook remove ci
```

The word after the URL is the connection's alias. Left out, it is made from the host name.
`/turnhook` alone lists every connection and how it stands.

Each connection polls on its own, with its own token and its own position in the server's stream.
A session that is already running picks up a connection added elsewhere when it restarts.

### Servers without pairing

Pairing is optional for a server.
When a server does not offer it, the connection is added with no token, which suits a server on loopback.

For a server that wants a fixed token, put it in the environment under the connection's alias.

```sh
TURNHOOK_TOKENS="ci=<token> chat=<other token>" claude
```

A token found there is used as it is, and that connection skips pairing.

### Where tokens are kept

A token issued by pairing is stored in the mod's own data file under your Claude Code configuration directory, in plain text.
Removing the connection deletes it. A token in `TURNHOOK_TOKENS` is never written to disk.

## Try it

Start the reference server, then a session with the mod loaded from this folder.

```sh
node server/reference-server.mjs
claude --plugin-dir .
```

In the session, add the server and approve the pairing in your browser.

```
/turnhook add http://localhost:8787
```

Push a message from another terminal.

```sh
curl -d '{"text":"The deploy to staging failed on step 3.","source":"ci"}' localhost:8787/v1/push
```

The session starts a turn on the message.

Notice that `/v1/push` belongs to the reference server, not to the protocol.
The protocol only covers how a session fetches events; how they reach your server is yours to design.

Claude reads a pushed message as something a service said, not as something you typed.
It acts on a report such as a failed deploy, and it may decline a bare instruction it has no reason to trust.

## Settings

Options live in `settings.json` under `pluginConfigs.turnhook.options`, or in `/config`.
They apply to every connection.

| Option | Default | Meaning |
| --- | --- | --- |
| `endpoint` | empty | One more server, named in the settings instead of with `/turnhook add`. Falls back to `TURNHOOK_ENDPOINT`. |
| `token` | empty | The token for `endpoint`. Falls back to `TURNHOOK_TOKEN`. |
| `name` | empty | A label the server can route by, and show on its pairing page. |
| `allowInsecure` | `false` | Permit plain `http` to a host that is not loopback. |
| `waitSeconds` | `50` | How long a server may hold one poll, 5 to 300. |
| `maxPerMinute` | `6` | The most messages handed to Claude in one minute, over all connections. The rest wait. |
| `triage` | `off` | Have a smaller model judge each message first. |
| `triageModel` | `haiku` | The model that judges. |
| `triageInstructions` | empty | Your rules for what should reach the main thread. |
| `triageOnFailure` | `drop` | What happens to a message when the triage model gives no verdict. |
| `replies` | `off` | Let Claude answer an event that asks for a reply. The answer is sent to the server that pushed the event. |

The `endpoint` option and the two environment variables suit a container or a CI job, where nobody is there to approve a pairing.

## Triage

With `triage` on, each message goes to `triageModel` before the main thread sees it.
The model answers `deliver` or `drop` with a reason, and a dropped message never enters the conversation.
The server is told either way.

Triage filters for relevance; it is not a security boundary.
A message written to fool the small model can pass it, so the server and its token remain the real gate.

## Security

Every connection is `https` unless the server is on loopback, and a token is sent when the connection has one.
Both are opt-in, because a server on `localhost` needs neither.

Pairing gives each connection a token of its own, which the server can revoke without touching the others.
Approve a pairing only when the page shows the code your session printed.

Whoever can push through your server can start turns in your session, with the permissions that session has.
Treat the server's own way in as you would treat shell access to the machine.

## Implementing a server

[PROTOCOL.md](PROTOCOL.md) is the reference: one long-poll endpoint and one acknowledgement endpoint,
with events in a CloudEvents 1.0 envelope. Replies and pairing are optional additions. [openapi.yaml](openapi.yaml) states the same contract for tools.

`server/reference-server.mjs` implements it in a single file with no dependencies, on Node's standard library alone.
The protocol is plain HTTP and JSON, so a server needs no client library and no cryptography beyond TLS.
Check your own server against the protocol with the conformance script.

```sh
TURNHOOK_PUSH_URL=http://localhost:8787/v1/push node server/conformance.mjs http://localhost:8787
```

`TURNHOOK_PUSH_URL` names a URL that makes your server emit one event;
without it, the checks that need an event are skipped.

## Checking the mod

```sh
claude plugin validate .
claude plugin test .
```

## Licence

MIT. See [LICENSE](LICENSE).
