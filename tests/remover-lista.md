# Remove a room from the list

The "Remover da lista" button (3cea9fa) only changes `localStorage`
(`disgalm.salas` and `disgalm.ultima`); the room still exists for anyone who
knows its name. `tests/e2e/remover-lista.mjs` checks this in headless Chromium
against `wrangler dev` in `desktop/teste/e2e` (production Sala, fixed member):

1. A member with three rooms sees the button on all except the active room;
   outside a room, the last room also gets the button.
2. A guest (invitation stub in `/auth.js`, only in that tab) sees no button,
   whether inside or outside a room.
3. Removing a room takes it off the list and clears `disgalm.ultima` if it was
   the last one; the removal persists after reloading.
4. Rejoining by name ("Nova sala" or `?sala=`) works and restores the room to
   the list.
5. No HTTP request or WebSocket frame is sent from the click until 1.5 s later,
   and nothing in the session is a `DELETE` or mentions removal/deletion.

```sh
(cd worker && npm ci)
node worker/node_modules/wrangler/bin/wrangler.js dev -c desktop/teste/e2e/wrangler.toml \
  --ip 127.0.0.1 --port 8787 --persist-to /tmp/disgalm-e2e-persist
PLAYWRIGHT_CORE=/path/to/node_modules node tests/e2e/remover-lista.mjs
```

Exits with code 1 if any step fails; details go to
`/tmp/disgalm-remover-lista.json`.
