# Transport: how the app talks to Hermes

Two channels: the Hermes API for the conversation, and plain commands on the
machine that runs Hermes for the few things the API does not expose. One fact
decides how they are reached — where Hermes runs. On this machine the app
speaks to the API port itself and runs the commands here, with the same
scripts it would have run over SSH. On another machine, both channels go
through an SSH tunnel.

## Where Hermes runs

The connection record says it: `mode` is `local` when Hermes runs on the same
machine as the app, `ssh` when it runs somewhere else. A record that predates
the mode — a host written down with no mode — is read as `ssh`, and an empty
record defaults to `local`. The rules that read it live in
`electron/connection.js`, and they are tested to the line.

## The tunnel, when Hermes is elsewhere

This is the `ssh` mode. The app opens a local forward and speaks to the API
as if it were local:

```
ssh -N -L 127.0.0.1:<localPort>:<host>:<apiPort>
```

The defaults are Hermes' own: `8642` on the host, `18742` locally. Nothing
new is exposed on the server, and the key never leaves the app.

A request that needs Hermes and finds no tunnel tries to connect first: the
person did not ask to be offline, they only opened the app. An explicit
disconnect keeps it offline, and keeps it that way until the person asks for
the connection again.

In `local` mode there is no tunnel to open and none to miss.

## The key

Hermes checks every call against the `API_SERVER_KEY` of its own home
(`~/.hermes/.env`). The app keeps a copy in the Keychain, and that copy is the
only thing it holds about the door — so the copy goes stale: the key is
rotated, Hermes is reinstalled, or the key read on this Mac is still in the
pocket when the person points the app at a Pi.

The machine's own home is the truth. When the health probe answers `401`, the
app reads `API_SERVER_KEY` from the Hermes home of the machine it is talking
to and tries it: the host's key is adopted **only** when the host accepts it,
and the machine it came from is written down beside the connection record. A
key that fails too leaves the old one where it was, and the person reads what
to check instead of a dead end.

A key that came from another machine is not offered as one that fits: the
settings say which machine it belongs to, and the next connect reads the key
of the machine in front of the person. `electron/keys.js` holds those rules,
tested to the line.

The key is also the switch. Hermes' API server is off until the file holds
one: `gateway/config_env.py` turns the platform on from the environment when
`API_SERVER_KEY` is a secret of 16 characters or more, and nothing generates
one. The desktop app Hermes ships with does not need the server, so a person
who installed Hermes through it has no key. The app says so instead of echoing
the shell: the read reports what it found (no file, no line, a key too short,
an SSH that could not run), and `src/setupHelp.ts` turns that into the words
and the commands, tested to the line. The commands go through
`hermes config set`, which writes the key with Hermes' own env writer: the
line is replaced rather than doubled, the file is created when there is none,
and its mode is tightened to 0600, which an append by hand would not do.
The first run and the settings draw the same block, so the two pages cannot
drift apart; the raw output of a shell stays behind **Details**.

## The API

Everything rides `http://127.0.0.1:<localPort>` in `ssh` mode and
`http://127.0.0.1:<apiPort>` in `local` mode, under the prefix of the
profile the call is about — `/p/<profile>` — so a bot's turn is served by that
bot's own gateway and checked against that bot's own key.

| Call | What it does |
| --- | --- |
| `GET /health/detailed` | The connection test: a throwaway tunnel in `ssh` mode, the port itself in `local`. |
| `GET /api/sessions` | The conversations a bot holds, the app's own (`source=api_server`). |
| `GET /api/sessions?order=recent` | Every conversation the bot holds, the app's included: what the history of before is read from. |
| `POST /api/sessions` | Opens a conversation. |
| `GET /api/sessions/<id>/messages` | The transcript, oldest first. |
| `PATCH /api/sessions/<id>` | Renames a conversation. |
| `DELETE /api/sessions/<id>` | Deletes a conversation, and its transcript. |
| `GET /api/sessions/<id>/chat/stream` | A turn, as a stream of text deltas and tool calls. |
| `GET /api/model/options` | The models the bot's providers offer. |
| `GET /api/jobs?include_disabled=true` | The schedules a bot runs, paused and finished ones included. |
| `POST /api/jobs` | Makes one. `{ name, schedule, prompt, deliver?, repeat? }` |
| `POST /api/jobs/<id>/pause` | Turns one off, on the host. |
| `POST /api/jobs/<id>/resume` | Turns one back on. |
| `POST /api/jobs/<id>/run` | Asks for a run now. |
| `POST /v1/runs/<id>/approval` | Answers the command a turn is holding: `{ request_id, execution_generation?, choice }`. |

A turn that wants to run something dangerous stops and says so: the stream
carries `approval.request` with the command, the reason and the answers the
host offers, and nothing else happens until one is posted back. The answer
rides the run's authority route rather than `/api/`, and that route is strict
about the body - `request_id`, `choice`, and `execution_generation` only when
the prompt was fenced with one. Any other set of keys is refused, so the app
sends exactly those. A held prompt is not silence: the stream is quiet because
the turn is waiting, and the card stays up until the host answers or the turn
ends.

The two reads of `/api/sessions` are the same call asked twice. The sidebar
wants the conversations this app opened — a session carries the source that
opened it — so it asks for `api_server` and nothing else. The list of before
wants the opposite: everything the profile holds, whoever wrote it. Rows that
are already on screen are dropped where the answer is read, not where it is
asked, so a host that ignores the filter changes nothing.

The schedules ride the same prefix. A bot's jobs live in its own
`cron/jobs.json`, and the gateway serves them there, so the page reads
`/p/<profile>/api/jobs` for the bot it is showing and pauses or resumes
one job at a time. Nothing of it is kept: the rows are read again after a
change, because the host may move a next run while it answers.

Creating one sends the gateway's own body, and its `400` is shown as it is:
the host is the one that knows whether a phrase parses, and its words are
better than a copy of its rules. A run is not run in the request either:
`trigger_job` sets `next_run_at` to this moment and returns, and the
gateway's ticker fires it on its next pass. That is why the page says a run
was asked for rather than done, and why a paused job is not offered one: the
same call turns it back on, so the switch is the honest way back.

Reading a run is not a new call either. An agent run is a conversation:
Hermes opens the session `cron_<job>_<YYYYMMDD>_<HHMMSS>` for it and titles
it after the job and the hour, so the app finds the runs of a schedule in the
same `/api/sessions` it already reads and opens one in the view it already
has for a conversation it did not open. A script-only job writes no session:
its output stays in `cron/output/<job>/` on the host, and the row says so
rather than pretending there is nothing to read.

The page also has one rule of its own. A job that was due and did not run
means the scheduler is stopped, not that the schedule is broken: the
gateway answers a request while its ticker does not, and a bot that has
quietly stopped working is the thing this page exists to show. `501` is the
other honest answer, a Hermes installed without its cron module, and it is
said as that, not as a failed connection.

A profile mints its own `API_SERVER_KEY` when it is created, and the gateway
checks `/p/<name>/` against that key: a bot's turn cannot ride the primary
profile's key. The app reads that key from
`$HOME/.hermes/profiles/<profile>/.env` — through the SSH connection it
already has in `ssh` mode, straight off the disk in `local` mode — and keeps
it for the session.

## Keeping up

Neither app is pushed to. Hermes answers; it does not call. So both sides
read: while its window is in front, the desktop asks the host what the bots
hold on a beat, and reads back only the conversations whose session moved —
a count and a last-active stamp are enough to know. The phone does the same
through the bridge while it is in the foreground. A turn sent on one is on the
other a few seconds later, and neither a reconnect nor a click is needed.

What was just typed here is not read twice: the line the host stores comes
back with an id of its own, and the window and the phone recognise it by what
it says and who said it. The rules live in `src/live.ts` and
`mobile/src/live.ts`, tested on the desktop side.

A person who does not want to wait for the beat has a button on each side: the
round arrow in the window's header, and **Sync everything** in the phone's
connection page. Both ask the gateway for everything again and forget what
they had read, so the next beat trusts nothing from before the click.

## The host commands

Some of what the app needs is not on the API, and is done on the machine that
runs Hermes: over the SSH connection in `ssh` mode, right here on this
machine in `local` mode — the same shell scripts, wherever Hermes is.

| What | How |
| --- | --- |
| Creating a bot | Hermes' own profile build, run as a script on the host. |
| The list of bots | Read from the profiles on disk, or from the gateway when it answers. |
| The app's preferences | Written next to the primary profile, and read back from there. |
| An attached file | Copied to `$HOME/.hermes/attachments/`; the message carries the path. |
| A recording | Copied to the same place and transcribed by Hermes' own python. |

The bytes of a file never go through a command line: they are piped into the
remote file.

## The phone: a bridge on the host, published on the tailnet

The desktop app can open a tunnel because it can run `ssh`. A phone cannot,
and it must not carry the API key of every profile. So the machine that runs
Hermes runs one more small process — `bridge/` — that answers on loopback and
is published to the tailnet by `tailscale serve`:

```
phone ──HTTPS──> tailscale serve ──> 127.0.0.1:8765 (bridge) ──> 127.0.0.1:8642 (Hermes)
```

No port is opened: `tailscale serve` terminates TLS with the tailnet's own
certificate, and only devices on the tailnet reach it. The bridge reads a
profile's `API_SERVER_KEY` when it needs one, on the machine where the key
already is, and never puts it in an answer. The phone holds a device token
instead, minted once from a pairing code: it opens the bridge and nothing else,
and revoking it leaves the keys where they were.

The bridge keeps no conversation. The sessions, the transcripts and the
preferences stay Hermes'; the bridge reads them and streams a turn through.
What it exposes is the mobile app's surface, not Hermes': the bots that are
profiles, their sessions, a transcript, one streamed turn, an attached file, a
recording, the preferences, the devices. `bridge/README.md` is the contract,
and a bot made there is laid out as a real Hermes profile, with a key of its
own.

## Why not a general protocol

Other apps in this space speak a general agent protocol — AG-UI, for
instance — and let any runtime be plugged in behind it. That is the right
idea for a platform that has to host many runtimes at once.

This app is not a platform: it is one window onto one harness. It speaks
Hermes' API directly, so it can use what Hermes already knows — profiles with
their own keys, sessions with their own transcripts, models with their own
quotas — without re-implementing any of it.

The cost is honest and worth stating: **another harness is not a
configuration change here.** Swapping Hermes for something else means
writing another bridge, the equivalent of an AG-UI adapter for Hermes. The
code that does the talking is `electron/main.js`, and the shape of it is
`src/hermes.d.ts`, so that work stays contained — but it is work.

What the trade buys: no agent runtime to install, to update, to secure or to
pay for, and no second copy of the truth. The conversation is where it
already was.

## A frame's own address

A dashboard document is not fetched: the main process keeps it for the life of
the window and serves it from `hermes-ui://dashboard/<id>`. The scheme is
declared privileged before the app is ready, so the frame is a secure origin and
gets the `Content-Security-Policy` on its own response rather than inheriting
the window's. `connect-src 'none'` means the document cannot phone home even if
a script in it tried; the app's own policy is untouched.
