# Signaling disconnection

On 08/09/2026, in the published version before the fix, a closed WebSocket in
an isolated room left the indicator green and the profile showing “Na sala”.
The sidebar changed to “Sinalização desconectada”. The log recorded only
“sinalização caiu”. This was reproduced in a browser without a real microphone
or camera.

After the change, a real close on the local server produced event 1006, without
a reason and with wasClean=false. The indicator turned red, the profile changed
to “Desconectado”, and the notice appeared in a 390×844 viewport. The reentry
button opened the form while retaining the room code.

The review attempted to disprove the fix using a normal close, another message
in the common notice, a new welcome, and media still connected. All four tests
in `tests/signaling-ui.test.js` passed. This handling does not itself end media
when signaling is lost.

The cause of the reported disconnect remains unknown. Event 1006 in the local
test does not identify the cause of the original call. The new logs retain the
time, code, reason, wasClean, and connection/ICE states per recipient.
