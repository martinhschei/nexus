# Live stream load spike

Run with `node scripts/load-stream.mjs --clients 1000 --writes 200 --writers 2` against a development stack. It creates the models `lt_room`, `lt_msg` (streamed) and `lt_plain` (not streamed) and measures write throughput and the delay from the write to the subscriber.

Measured on one Windows laptop with Docker, with the load client on the same machine (so the numbers are pessimistic; use them for shape, not as a promise):

| Scenario | Result |
|---|---|
| Writes without subscribers, streamed vs not streamed | about the same (145 vs 151 writes/s with 10 writers): the trigger and the advisory lock are not the limit |
| 1 subscriber, 1 writer | 19 ms from send to client (includes the write itself, 14 ms) |
| 100 subscribers on one room, 1 writer | p50 41 ms, p99 136 ms |
| 1000 subscribers on one room, about 20 writes/s | p50 about 1 s, p99 about 1.8 s, 100 % delivered (200 000 frames) |

## What limits it

The gateway is the limit, not Postgres or the lock: one Node process writing one frame to each of 1000 sockets (about 4000 frames/s) used a full CPU core. Delay therefore grows with `subscribers x events per second` per gateway instance, roughly 15 000 to 20 000 frames/s here.

Two fixes came out of the spike and are in place:

1. The row for an event is fetched when the event is read from the outbox, not when the first subscriber reaches it. Before, each event waited for the previous event's fetch (delay of 600 ms to 1 s at 100 subscribers and 100 writes/s).
2. A frame is serialised once per row and shared by all subscribers that get the same content (p50 with 1000 subscribers went from 1.5 s to 1 s).

## Guidance

- Prefer many small rooms over one huge room: fan-out cost is per subscriber of a room, not per tenant.
- To go beyond one instance's fan-out, run more gateway instances: each one listens on its own, so there is no broker to scale.
- Writes to streamed models are serialised by an advisory lock that is held until commit; at the measured 150 writes/s it was not noticeable. Keep transactions that write streamed models short.
