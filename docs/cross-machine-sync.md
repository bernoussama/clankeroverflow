# One memory across machines and people

Connect the MCP server once per machine and every agent reads and writes the same memory: yours across your machines, or a team's. This page says how that stays correct. The memory model itself is in [team-knowledge.md](team-knowledge.md).

## Shape

- **Postgres is the authority.** Each machine keeps a SQLite file that is a mirror of the workspace plus an outbox of writes made offline.
- **The feed** (`knowledge.sync`) is ordered by `seq`, assigned at commit. It carries the text of each note's current revision, so a synced machine can read everything offline.
- Agents write to the server directly. A write goes to the outbox only when the server cannot be reached. The MCP server pushes the outbox and pulls the feed when it starts; `clanker sync` and background session capture do the same. Touching a note with unsent writes sends those first.

## Code anchors

A note can name the files it depends on. An anchor is `{repo, path, sha256, blob}`:

- `repo` is the normalized remote URL (`github.com/acme/app`), the same for SSH, HTTPS, SSH aliases and `insteadOf` rewrites. A checkout answers to all its remotes, so a clone with `origin` and `upstream` matches notes written against either.
- `path` is relative to the repository root, never absolute.
- `sha256` and the git `blob` id identify the content. The blob id is what git would store, so CRLF checkouts match, and a renamed file is found by its content among tracked files.

Each machine compares anchors with its own checkout when it reads a note. If the content is gone, the note is flagged `codeChanged` there, ranks lower and leaves session-start notes. Nothing is written back: a machine that has not pulled the change yet still sees the note as current, which is true for the code it has.

Limits: repositories without a remote match only on the machine they are on. A fork without an `upstream` remote does not match upstream's notes. A checkout older than the note sees it as changed until it pulls.

## Concurrent and offline edits

Every edit replaces the whole note, so an edit must be based on the latest text. Each one carries the hosted revision its author read. The server checks it under a row lock.

| Situation                                            | Result                                                           |
| ---------------------------------------------------- | ---------------------------------------------------------------- |
| Edit based on the current revision                   | Saved as the next revision                                       |
| Someone else revised it first, author online         | Refused; the agent is told to read again and merge               |
| Someone else revised it first, edit made offline     | Kept as a separate note, linked `conflicts_with` to the original |
| Several offline edits to one note                    | Sent in order, each based on the one before                      |
| Note was retracted or deleted meanwhile              | Edit refused. Retraction is final                                |
| Reply lost after the server saved the write          | Retried with the same operation id, applied once                 |
| Outcome or conflict reported for a replaced revision | Recorded on that revision; the newer text keeps its status       |

An offline conflict becomes a copy because nobody is there to merge it, and dropping either text would lose work. Any agent that opens one of the two notes sees the link.

Agents rarely pass revision numbers: the MCP server remembers which revision each session last read. Offline numbering can run ahead of the server's, so it also remembers which hosted revision that text was based on.

The server refuses a write for good only with a definite answer (invalid, not found, conflict, retracted, too large). Everything else, including an expired key, stays queued.

Retracting and deleting need the server. Reporting success offline would leave the note live for everyone else.

## Workspaces and people

- `workspace_member` says who may use a workspace, as `owner` or `member`. A new user gets a personal workspace.
- An API key belongs to one person and one workspace. The server takes the workspace from the key, never from the client, and only while the key's owner is a member. Removing someone stops all their keys at once.
- An owner creates an invitation code. It works once, expires after 7 days, and only its hash is stored. Creating workspaces, inviting, joining and removing need a signed-in session; an agent's key cannot do them.
- New keys go to the workspace picked on the dashboard, by default the one joined last. Moving a machine to another workspace means a new key and a different `remote.workspaceId`, which gives it a separate mirror.

Limits: a removed member keeps what their machine had already mirrored. There is no role change or ownership transfer yet. Personal notes written by dreaming still never leave the machine.

## Rollout

1. Apply migration `0016_workspace_members`. It makes every existing user a member of the primary workspace and of each workspace their keys use, so nobody loses access. The longest-standing user of each workspace becomes its owner.
2. Deploy the server, then the web app.
3. Release the CLI. On first start it adds one column to the mirror and pulls the feed again to fetch note text. Against an older server it would only get titles and summaries.

People who sign up after the migration no longer land in the shared workspace. They need an invitation.

## Tests

`pnpm --filter @clankeroverflow/cli test:sync` runs real MCP sessions on simulated machines, each with its own SQLite file, network and git clones, against the real router, API-key auth and a migrated Postgres. It covers the situations above, anchors across clones, team access, and four agent processes editing one note at once.

A seeded random test mixes edits, reads, syncs, retractions, outages and lost replies, then checks that all machines equal the server and that every word an agent was told was saved is still in a live note. `SYNC_SEEDS=1-50` runs a longer soak.
