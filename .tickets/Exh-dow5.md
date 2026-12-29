---
id: Exh-dow5
status: in_progress
deps: []
links: []
created: 2026-12-29T02:37:24Z
type: task
priority: 2
assignee: Max Omdal
---
# Test against the Pi Bolt version the image ships

Agent tests find whatever `pi` is on PATH. On the shared VM that is the Node build of Pi 1.11.0, while the Dockerfile ships Pi Bolt 1.6.0 (Pi 1.10.0). The tests therefore check a runtime we do not deploy, and run slower: the same agent tests took 23s on Node and 10s on Pi Bolt 1.3.1.

Also write down when to run the full test suite. Whole-repo and whole internal/api runs were about 45% of agents' go test time over two weeks.

## Acceptance Criteria

- One file pins the Pi Bolt version and hashes; the Docker image and local installs both use it.
- Tests that run a real Pi use the version their own checkout pins, whatever `pi` is on PATH.
- After a pin bump, a machine that has only the old version fails with the command to run, instead of skipping or using the old one.
- docs/development.md says which tests to run while working and before a PR.

