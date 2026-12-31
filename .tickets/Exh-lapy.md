---
id: Exh-lapy
status: in_progress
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
4. Losing the connection, worker or core ends Pi, removes scratch files and revokes the session credential. The conversation resumes from its last settled turn on any worker.
5. Existing agent behavior (prompt, abort, selection, time zone, transcripts, usage, guardrail, resume) passes against both runners.
6. Per-session memory is measured and recorded, with worker sizing derived from it.
7. Deployment docs cover rollout, scaling, rollback and the remaining single-machine limits.

