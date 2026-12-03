# In-Handler (Chrome extension)

## Load it
1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → choose this folder.
3. Pin the extension; clicking its icon opens the side panel.

## Use it
1. Side panel → **Settings & registration** → enter a name → **Register**.
2. In the relay console (`/upwork`, Workers), approve the request. Its fingerprint should match the one shown in Settings.
3. Add the worker to a channel. The extension notices on its own and shows **Ready**.
4. Open the page to work on → **Link this tab** → **Run** / **Teach** / **Pause** / **Resume** / **Stop**.

## Files
| File | What it does |
|---|---|
| `background.js` | Service worker: registration, approval long-poll, channel watch, run state, linked tab |
| `lib/relay.js` | Relay worker API (`enrol`, `enrol/{ticket}`, `messages`, `ack`, `publish`) |
| `lib/status.js` | Status and button rules, shared by everything |
| `tasks.js` | **What to do with each task.** Stub for now; taught procedures go here |
| `content.js` | Runs in the linked tab: status badge and the teach-mode recorder |
| `sidepanel.*` | Controls, linked tab, teach steps, tasks, lessons, activity |
| `options.*` | Register, step status, monitor, server settings, raw server responses |

## Notes
- Jobs are fetched **only while Running**: for this worker kind, fetching a job takes it from the others.
- A job is acknowledged only after `tasks.js` returns `{ done: true }`. Until then it stays in the local queue.
