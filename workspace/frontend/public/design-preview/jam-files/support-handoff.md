# Reconnect support handoff

The guest link remains readable while the launcher is offline.

## When a guest is waiting

1. Check whether the owner’s launcher is connected.
2. Reconnect it and refresh the guest thread.
3. Confirm the pending request received exactly one reply before asking the guest to resend.
