---
id: Exh-lapy
status: closed
deps: []
links: [Exh-i0ll]
created: 2026-12-31T21:07:02Z
type: feature
priority: 2
assignee: Max Omdal
tags: [agent, workers, deployment]
---
# Run agent sessions on a horizontally scalable worker pool

Every agent chat runs one Pi subprocess on the single core machine, so agent capacity is bounded by that machine's memory. Move execution onto a pool of interchangeable workers. Scope chosen by the owner on 2026-12-31: agent workers only. The web app and SQLite stay on one machine, and local execution stays the self-hosted default.

This does not revive the October stack (Exh-i0ll). It needs no leases, journal, checkpoints or per-conversation VM.

## Design

The core Manager stays the only coordinator: admission, credentials, transcripts, usage, budgets, SSE. Only the subprocess moves, behind a small runner interface with a local and a remote implementation.

One session is one upgraded HTTP connection from core to a worker, carrying framed stdio. The connection is the lease: when it ends for any reason the worker kills Pi and deletes its scratch directory, and the core treats it as process exit and revokes the grant. Recovery is today's: resume from the last settled transcript, never replaying an unfinished turn.

Workers hold no durable state and never see the database, blobs, instance secret or operator token. Placement belongs to a private load balancer in front of identical workers; a full worker refuses.

## Acceptance Criteria

1. With no new configuration, sessions run locally exactly as before.
2. With a worker URL configured, the core starts no Pi agent subprocess and needs no Pi binary for agent chat.
3. Two sessions run concurrently on two workers behind one address; a full worker refuses with a useful message.
4. Losing the connection, worker or core ends Pi, removes scratch files and revokes the session credential. The conversation resumes from its last saved turn on any worker. Exception: a worker killed outright (SIGKILL, out of memory) leaves its running chats' files until it starts again or its container is removed.
5. Existing agent behavior (prompt, abort, selection, time zone, transcripts, usage, guardrail, resume) passes against both runners.
6. Per-session memory is measured and recorded, with worker sizing derived from it.
7. Deployment docs cover rollout, scaling, rollback and the remaining single-machine limits.


## Notes

**2026-12-31T21:20:08Z**

Measured 2026-12-31 on arm64 with the pinned Pi Bolt 1.6.0: an idle session is 84 MB RSS, 43 MB proportional at eight sessions, ready in 0.75 s, 0.4% CPU. The previous fixed cap of 32 sessions therefore needs about 1.4 GB beside the server, more than the 1 GB production machine has. Pi Durable was considered and rejected for now: it is labelled experimental with an unstable API and would replace the whole Pi RPC adapter.

**2026-12-31T23:50:00Z**

A finished turn is announced at once and saved in the background, as before workers. Holding the announcement until the conversation had been read back was tried and dropped: it put events, turn state and attachment out of step. So acceptance 4 means the last *saved* turn. A turn that finished just before a worker is lost can be missing from History.
