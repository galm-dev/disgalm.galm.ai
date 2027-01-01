# Room partially restored after a long call

## Reported case

On 25/09/2026, Marcus reported a long call without screen sharing. When someone
tried to share, the room had fallen apart. That person refreshed and entered a
partially restored room. Everyone had to refresh to get back.

## Mechanism found in code

Media travels directly between peers. The room WebSocket only carries
negotiation. When it drops, voice continues and nobody notices. Screen sharing
requires a new offer, and `sinalizar` silently discarded it with a closed socket.

- The client did not reconnect. The “Entrar novamente” button reloaded the page.
- Each entry generated a new id. The reloaded page's id became a ghost for
  anyone who still had the old connection.
- Without a heartbeat, a half-open connection remained in the Durable Object's
  list. New arrivals tried to negotiate with a ghost.
- Cloudflare closes all WebSockets of a Durable Object on restart, whether from
  deployment or a runtime update. This fits the report that everyone had to
  refresh. No log from that call confirms this cause.

## Change

- The client pings every 20 s. The Worker responds through
  `setWebSocketAutoResponse`, without waking the hibernated object. After 45 s
  without messages, the client closes the socket with code 4000 and reconnects.
- After a drop, the client reconnects with delays of 1, 2, 4, 8 and 15 s, and
  stops when the room is full. A network failure renewing the token counts as
  an attempt; a rejected session stops. `online` and returning to the tab
  advance the attempt.
- A tab replaced by its duplicate reconnects only through the button. Each
  page load sends its own `pagina` id, which a duplicated tab does not copy, so
  the Worker closes with `substituída` only when another page took over. When an
  earlier socket of the same page arrives late, the reason is `reconectada` and
  the page reconnects by itself.
- The client reconnects with the same id and tab, stored in `sessionStorage`.
  The Worker replaces the old socket and announces `peer-back`, without
  `peer-left`. The `RTCPeerConnection`s remain and pending offers are resent.
  The id is also resumed after an object restart.
- Refreshing the same tab without the id removes the old socket and announces
  departure.
- The Worker removes clients after 60 s without a heartbeat. Older clients
  without `aba` are exempt.
- `peer-left` reports `volta`. Codes 1000 and 1001 indicate departure; 1006,
  4000 and errors indicate a drop. After a drop, the connection remains while
  media is alive. The peer leaves only when media dies and the person has not
  returned.
- Each peer connection has an id sent in every message. An offer or answer from
  another instance recreates the local connection; an answer is then dropped,
  because it was for the replaced connection. Only an applied description sets
  the remote instance, and candidates from any other instance are ignored.
- Polite and impolite roles depend on id order, so both sides agree when they
  recreate connections simultaneously.
- ICE `failed` with signaling open calls `restartIce()`.

## Verification

```sh
node --test tests/*.test.js
```

`tests/reconexao.test.js` covers the client: resumption with offer resend,
keeping a peer with live media, id replacement, roles, departure with `volta`,
`peer-back`, recreation by a new instance, state from a new instance,
heartbeat and delays between reconnection attempts.

`tests/sala-worker.test.js` covers the Durable Object with a simulated runtime:
auto-response, entry, resumption, refresh, id resumed after restart, id already
in use, ghosts, a slot occupied by a ghost, and close codes.

In real workerd via `wrangler dev`, with Node WebSocket clients:

- ping received pong;
- a signal with `de` was forwarded;
- resumption returned the same id, `retomada: true` and `peer-back`, without `peer-left`;
- close 4000 produced `volta: true`, and close 1000 produced `volta: false`;
- refreshing the same tab produced `peer-left` with `volta: false` for the old id;
- a connection without ping was removed after 66 s, while one sending pings remained.

A complete browser call with a real network drop was not tested.
