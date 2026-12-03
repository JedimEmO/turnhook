# The turnhook protocol

Version 1. A client holds an HTTP long-poll open against a server,
and the server answers it when it has a message for that client.

This page is the reference for implementing a server.
The client is the `turnhook` mod, and `server/reference-server.mjs` is a complete server in one file.
`openapi.yaml` states the same contract for tools, and `server/conformance.mjs` checks a server against it.

## Roles

The *client* is one Claude session. It only ever dials out.
The *server* is anything that can hold an HTTP request open: a cloud service, a CI system, a tool on the same machine.

An *event* is one message the server wants the session to act on, in a [CloudEvents 1.0](https://cloudevents.io) envelope.
Each delivered event starts a turn in the session, or enters the turn that is running.

## Transport

All requests go to paths under one base URL, the *endpoint*.
The client sends these headers on every request.

| Header | Value |
| --- | --- |
| `Turnhook-Protocol` | `1` |
| `Accept` | `application/json` |
| `Authorization` | `Bearer <token>`, only when the client has a token |

The client does not follow redirects, so that a token never travels to a second host.
A 3xx answer counts as a failed poll.

## Polling

```
GET {endpoint}/v1/poll?session=<id>&wait=<seconds>[&name=<label>][&cursor=<cursor>]
```

| Parameter | Meaning |
| --- | --- |
| `session` | The session's id. Stable for the life of the session, and across reconnects. |
| `wait` | The longest the server may hold the request, in seconds, from 5 to 300. |
| `name` | A label the user chose for routing, such as a project name. Absent when unset. |
| `cursor` | The cursor from the last `200` answer. Absent on a session's first poll. |

The server holds the request until it has events for the session or `wait` seconds have passed.
It must answer within `wait`; the client gives up 20 seconds after that and polls again.

The client polls again as soon as an answer arrives.
No single request outlives `wait`, which keeps the link clear of proxy idle timeouts,
and the link as a whole has no lifetime.

### Answers

| Status | Meaning | The client then |
| --- | --- | --- |
| `200` | Events, or a new cursor, in a JSON body. | Handles the events, stores the cursor, acknowledges, polls again. |
| `204` | Nothing arrived within `wait`. | Polls again with the same cursor. |
| `401`, `403` | The credential is refused. | Waits for `Retry-After`, or five minutes, and polls again. |
| `410` | The endpoint is retired. | Stops polling and tells the user. |
| `426` | The server does not serve this protocol version. | Stops polling and tells the user. |
| `429`, `503` with `Retry-After` | The server asks for a pause. | Waits that long, five minutes at most, and polls again. |
| Anything else, or no answer | A fault. | Backs off and polls again. |

The backoff doubles from one second to one minute, and the upper half of each wait is random.
The random part is there so that many clients do not return to a recovering server in step.

### The body of a `200`

```json
{
  "cursor": "42",
  "events": [
    {
      "specversion": "1.0",
      "id": "evt_1",
      "source": "ci/staging",
      "type": "deploy.failed",
      "time": "2026-12-03T16:02:11Z",
      "data": "The deploy failed on step 3."
    }
  ],
  "retryAfterMs": 0
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `cursor` | string, 512 characters at most | The server's position after these events. Opaque to the client. Optional; without it the client keeps the cursor it had. |
| `events` | array, 32 entries at most | The events, oldest first. May be empty. |
| `retryAfterMs` | number | Optional. A pause before the next poll, five minutes at most. |

A body that is not this shape fails the whole poll.
The client keeps its cursor and backs off, so the server sees the same cursor again.

### An event

An event is a CloudEvents 1.0 envelope in its JSON format,
so a service that already emits CloudEvents can pass its events through unchanged.

| Attribute | Type | Meaning |
| --- | --- | --- |
| `specversion` | `"1.0"` | Required. |
| `id` | string, 1 to 128 characters | Required. Names the event. The client hands an id to the session once. |
| `source` | string | Required. Who the event is from. Shown to the model. |
| `type` | string | Required. What happened, such as `deploy.failed`. Shown to the model and to triage. |
| `data` | any JSON but `null` | Required. A string is read as it stands; any other value is printed as indented JSON. 16000 characters at most, as read. |
| `subject` | string | Optional. What the event is about. Shown to the model. |
| `delivery` | `"idle"` or `"now"` | Optional extension attribute, `"idle"` when absent. `"idle"` waits for the session to finish its turn and starts a new one. `"now"` enters the running turn at its next step, and interrupts nothing. |
| `reply` | boolean | Optional extension attribute. `true` asks the session for an answer; see [Replying](#replying). |

`source`, `type` and `subject` are cut to 128 characters of letters, digits, space and `. : / @ # ? = - _` before the model reads them.
Every other attribute, `time` and `datacontenttype` included, is accepted and ignored.

An event without an `id` fails the whole poll, because the client could not report on it.
Any other broken event is rejected by itself, and the rest of the poll stands.

## Acknowledging

The client reports what became of each event.

```
POST {endpoint}/v1/ack
Content-Type: application/json

{
  "session": "<id>",
  "results": [
    { "id": "evt_1", "outcome": "delivered" },
    { "id": "evt_2", "outcome": "dropped", "reason": "noise" }
  ]
}
```

| Outcome | Meaning |
| --- | --- |
| `delivered` | The event was handed to the session. The reason `replies-off` means it asked for a reply the user does not allow. |
| `dropped` | Triage, or another mod in the session, kept it from the session. `reason` says which; `triage-unavailable` means the triage model gave no verdict. |
| `rejected` | The event broke a rule. `reason` is `not-cloudevent`, `no-data` or `too-large`. |
| `duplicate` | The client had already handled this id, and its first result is no longer waiting. |
| `interrupted` | The client stopped while it was handling the event. The session may or may not have read it. |

The server answers any `2xx` to accept the results.
The client keeps a result until it is accepted and sends it again before each poll,
so the server must treat a repeated result as the same fact, not a new one.
The client holds 256 unaccepted results at most and forgets the oldest beyond that.

## Replying

An event with `"reply": true` asks the session for an answer.
The client honours it only when the user has turned replies on, because an answer carries what the session knows off the machine.

With replies on, the model is told the sender asked for an answer and is given a tool to send one.
The user's permission rules apply to that tool as to any other.

```
POST {endpoint}/v1/reply
Content-Type: application/json

{ "session": "<id>", "id": "evt_1", "text": "Rolled back to the last good build." }
```

`text` is 1 to 16000 characters. The server answers any `2xx` to accept it.
An event takes one accepted reply; a request the server refuses may be made again.

A reply is the model's decision and may never come.
With replies off, the event is still delivered, and its result reads `delivered` with the reason `replies-off`.

## Pairing

Pairing is how a client gets a token without anyone copying one by hand.
It is optional: a server that does not offer it answers `404` to the first request, and the client goes on without a token.

The flow is the device authorization grant of [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628),
with the same field names and error codes, carried as JSON.
Both requests are made without an `Authorization` header.

```
POST {endpoint}/v1/pair
Content-Type: application/json

{ "name": "laptop" }
```

`name` is the client's label, when it has one. The server answers `200` with a pairing.

```json
{
  "device_code": "E7fmq7PAiad-zdP7AwU6qRFc8y8H9isjzkB39DQFQLE",
  "user_code": "VBCV-JXDR",
  "verification_uri": "https://turnhook.example.com/pair",
  "verification_uri_complete": "https://turnhook.example.com/pair?code=VBCV-JXDR",
  "expires_in": 600,
  "interval": 5
}
```

| Field | Meaning |
| --- | --- |
| `device_code` | The client's secret for this pairing. At most 512 characters. |
| `user_code` | A short code the person can compare or type. At most 32 characters. |
| `verification_uri` | The page where the person approves. `http` or `https`. |
| `verification_uri_complete` | Optional. The same page with the code filled in. |
| `expires_in` | Seconds the pairing stays open. The client reads 30 to 3600, and `600` when absent. |
| `interval` | Seconds between the client's requests for the token. The client reads 1 to 60, and `5` when absent. |

The client shows the person the page and the code, then asks for the token every `interval` seconds.

```
POST {endpoint}/v1/pair/token
Content-Type: application/json

{ "device_code": "E7fmq7PAiad-zdP7AwU6qRFc8y8H9isjzkB39DQFQLE" }
```

| Answer | Meaning |
| --- | --- |
| `200` with `{ "access_token": "<token>" }` | Approved. The client sends the token as its bearer token from here on. |
| `400` with `{ "error": "authorization_pending" }` | Nobody has decided yet. The client asks again. |
| `400` with `{ "error": "slow_down" }` | The client adds five seconds to its interval and asks again. |
| `400` with `{ "error": "access_denied" }` | The person refused. The client stops. |
| `400` with `{ "error": "expired_token" }` | The pairing ran out, or the device code is unknown. The client stops. |

A `429` or a `5xx` counts as a fault on the way, and the client asks again until `expires_in` has passed.

How the person proves who they are on the verification page is the server's own business:
a login, a password, or nothing at all on loopback.
The page must show the `user_code` and ask for a decision, so that the person can tell their own session's request from someone else's.

A server should issue one token per pairing, so that it can revoke one client without the others,
and should bound how many pairings can be open at once, since the first request needs no credential.
A revoked token is answered with `401`, as any refused token is.

## Delivery guarantees

The client stores the cursor after it has handled every event of a poll.
A client that dies midway polls again with the old cursor, and the server sends the same events again.

The client remembers the last 256 event ids for the session, and marks an id before handing its event over.
So an event starts at most one turn, however often it is sent.

The cost is the event that was being handled when the client died.
The client cannot know whether the session read it, so it reports `interrupted` once it is back.
A server that must not lose an event resends it under a new id when it reads `interrupted`,
and accepts that the session may then see it twice.

Results reach the server at least once, for as long as the session lives.
A session that ends takes its unaccepted results with it.

## Security

Every protection is opt-in on the server and enforced on the client where it can be.

- **TLS.** The client dials `https` endpoints, and `http` only on loopback. Plain `http` to another host needs the user's `allowInsecure` setting.
- **Token.** A bearer token authenticates the client to the server. Compare it in constant time.
- **Pairing.** A server that offers pairing issues each client a token of its own, approved by a person who compares a short code. The device code is a secret until the token is issued.
- **No credentials in the URL.** The client refuses an endpoint with a username or password in it.
- **The server is trusted, its text is not.** The session reads every event framed as an external message that the user did not type.
- **Rate.** The client hands over a bounded number of events per minute and makes the rest wait.

A server authenticates the *client* with the token, and the client authenticates the *server* with TLS.
The protocol has no message signing; an event is as trustworthy as the TLS connection it came over.

Anyone who can push through the server can start turns in the session, with the session's permissions.
Guard the server's own way in at least as well as the endpoint.

## Versioning

The client sends `Turnhook-Protocol: 1`.
A server that cannot serve that version answers `426`, and the client stops polling and tells the user.

Unknown fields in a body and unknown attributes on an event are ignored,
so a server may add either without a new version.
