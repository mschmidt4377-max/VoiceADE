# t3-voice-sidecar

Talk to [T3 Code](https://github.com/pingdotgg/t3code) while you work. A small always-on-top pill sits in the bottom-right corner. Hold a hotkey, speak, and it lists your threads, sends prompts to coding agents, reads you a summary of their changes, and tells you when an agent finishes or needs approval. Risky actions wait for your spoken "yes" or a click. The risky list is a best-effort word match, so T3 Code's own approval step is the real guard.

Speech runs on your machine with ONNX Runtime, no PyTorch: Silero VAD, NVIDIA Parakeet TDT 0.6B v3 for speech-to-text, and Kokoro-82M v1.0 for text-to-speech. Claude Opus 5.5 (`claude-opus-5-5`, adaptive thinking, effort `low`) decides what to do.

## Requirements

- Windows 11, macOS, or Linux.
- Node.js 23.6 or later. The orchestrator runs as TypeScript directly, with no build step.
- Rust (stable) for Tauri v2. On Windows, the MSVC toolchain and the Visual Studio C++ Build Tools.
- [uv](https://docs.astral.sh/uv/). It installs Python 3.12 and the speech packages.
- T3 Code installed. The desktop app also installs the `t3` command at `~/.t3/bin`.
- A Claude subscription signed in to Claude Code (the default), or an Anthropic API key.
- Optional: an NVIDIA GPU. The CUDA 13 runtime and cuDNN come from pip wheels, so you do not install the CUDA toolkit. Without a GPU, everything runs on the CPU.

## Setup

```sh
npm run setup
```

This installs the Node packages and the Python speech worker. On Windows and Linux the CUDA libraries alone are about 1.1 GB. The first start then downloads the models: Kokoro FP16 (about 170 MB, plus the FP32 file only if FP16 fails), Parakeet (about 2.5 GB), and Silero. Everything goes into `speech-worker/models`, and uv's download cache into `speech-worker/.uv-cache`, so nothing lands on your system drive. Set `T3VS_MODEL_DIR` to use another folder.

On Windows, `src-tauri/rust-toolchain.toml` selects the MSVC Rust toolchain, because the GNU toolchain cannot link Tauri without `dlltool`. You need the Visual Studio C++ Build Tools. On macOS or Linux, delete that file.

### How the app reaches Claude

Pick it in the pill's settings (gear, then **Claude**). The choice is saved.

- **Subscription** (default). The app runs Claude Code through the Claude Agent SDK, signed in with your Claude plan. Sign in once with `claude` and `/login`. The app removes `ANTHROPIC_API_KEY` from Claude Code's environment, so it never bills an API key by mistake. At startup it checks the login and shows your plan. One Claude Code process stays running, so each answer takes about 3 seconds.
- **API key**. The app calls the Messages API directly. Set `ANTHROPIC_API_KEY`, or put the key in `~/.t3-voice-sidecar/config.json`.

Both modes use the same tools and the same safety gate.

`~/.t3-voice-sidecar/config.json` is written on first start:

```json
{
  "anthropicApiKey": null,
  "claudeVia": "subscription",
  "voice": "af_heart",
  "pushToTalkHotkey": "Ctrl+Shift+Space",
  "listenMode": "ptt",
  "t3LaunchCommand": ["C:\\Users\\you\\AppData\\Local\\Programs\\t3code\\T3 Code.exe"]
}
```

## Run

```sh
npm start
```

This runs `tauri dev`. The pill appears and shows startup progress. When the dot turns gray and the ticker says "Ready", hold **Ctrl+Shift+Space** and talk.

Things to say:

- "What are my threads?"
- "What's the chess thread doing?"
- "What did it change?"
- "Tell it to add tests for the login handler."
- "Open a new thread in the chess project and add an opening book."
- "Approve it." or "Stop that thread." The pill asks you to confirm.

The pill:

| Control | What it does |
| --- | --- |
| Dot | Gray idle, green listening, amber thinking, blue speaking, red error. |
| Mic button | Hold to talk. Tap to switch between push-to-talk and hands-free. |
| Square | Stop speaking now. Talking while it speaks does the same. |
| Mic-off | Mute the microphone. |
| Gear | Voice, mode, mic, and speaker. A mic or speaker change takes effect at once. "Windows default" follows Windows when you change its default or unplug a device. |
| Badge | The thread that "it" refers to. |

When an action needs your OK, the pill grows a strip with **Approve** and **Cancel**. You can also say "yes" or "no".

### Run the pill in a browser

`npm run orchestrator` in one terminal and `npm run dev` in another, then open http://localhost:1420. The orchestrator socket only accepts the Tauri window and this dev page.

### Test without T3 Code or Claude

```sh
MOCK_T3=1 MOCK_LLM=1 npm start
```

`MOCK_T3=1` replaces T3 Code with three fake threads. `MOCK_LLM=1` replaces Claude with a keyword matcher ("list my threads"). Use either one alone. In PowerShell, set them first: `$env:MOCK_T3=1; npm start`.

## Smoke tests

```sh
npm run smoke
```

| Check | Command | What it proves |
| --- | --- | --- |
| Audio devices | `npm run test:audio` | Switching mic or speaker mid-session reopens only that side. A Windows default change or an unplugged device reconnects to the right device. No hardware. |
| Risky prompts | `npm run smoke:risky` | 71 risky phrases ("ship it", "nuke node_modules", "skip the tests") are held for confirmation, and 18 normal coding requests are not. Add a phrase here when the gate misses one or stops one it should not. No network. |
| Confirmation gate | `npm run smoke:gate` | Only a whole-sentence yes or no answers a confirmation. Other speech drops the question. A second gated call in one turn is refused. "Stop." during a slow lookup runs nothing. A web page cannot connect to the overlay socket. No network. |
| Tool round trip | `npm run smoke:roundtrip` | A scripted Opus 5.5 turn calls `listThreads` and speaks the result. `abortTurn` and a "commit and push" prompt are held for confirmation and never run on their own. "yes" runs them and "no" cancels them. No network. |
| Speech worker | `npm run smoke:health` | `/health` reports VAD, STT, and TTS loaded and on which device. Kokoro speaks a sentence and Parakeet transcribes it back. |
| Subscription | `npm run smoke:sub` | Real Claude turns through your plan, against fake threads. Checks the login is a subscription and not an API key, that a question calls the right tool and gets a spoken answer, and that "stop" waits for a spoken yes. Uses a little of your plan, so `npm run smoke` skips it. |
| T3 Code, read only | `npm run smoke:t3` | Mints a token, reads your threads, keeps the live stream open, and calls the diff API. Sends nothing. Revokes the token. |

## How it works

```
Tauri app (src-tauri, Rust)       overlay window + global hotkey; starts and kills the orchestrator
  └─ overlay UI (src, React)      mic capture 16 kHz, speaker playback 24 kHz, pill controls
       │ ws://127.0.0.1:<port>    JSON control messages + binary PCM
  orchestrator (src-orchestrator, Node)
    ├─ speech worker (speech-worker, Python + FastAPI on 127.0.0.1:<random port>)
    │     /ws/audio  VAD + utterance transcription      /tts/stream  sentence-by-sentence PCM
    │     /tts/stop  barge-in                           /stt  one utterance      /health
    ├─ Claude Opus 5.5 (Anthropic SDK, streaming, tools)
    └─ T3Bridge → T3 Code server (HTTP reads + Effect RPC WebSocket at /ws)
```

The orchestrator owns the child processes. It starts the speech worker, attaches to T3 Code or launches it, and kills both (only the ones it started) when the app quits.

### T3 Code protocol

`src-orchestrator/t3-bridge.ts` was written against T3 Code 0.1.11-nightly, checked against the running server:

- The server writes its address to `~/.t3/userdata/server-runtime.json`.
- `t3 auth session issue --scope orchestration:read --scope orchestration:operate --json` mints a bearer token. The token is revoked on exit.
- Reads use `GET /api/orchestration/shell` and `GET /api/orchestration/threads/:id` with the header `x-t3-orchestration-protocol: 2`.
- Writes and live events use `/ws?wsTicket=…&orchestrationProtocol=2`. Get the ticket from `POST /api/auth/websocket-ticket`. Messages are Effect RPC envelopes (`Request`, `Chunk`, `Ack`, `Exit`). `orchestration.dispatchCommand` sends `message.dispatch`, `runtime-request.respond`, and `run.interrupt`. `orchestration.subscribeShell` streams thread changes, and the bridge turns them into turn-finished and approval-needed events.
- The `/mcp` endpoint does not accept this token, so the bridge does not use it.
- Model and effort: `newThread` copies the project's usual model and access mode. If you name a model or an effort ("on Sonnet 5.5, high effort"), the bridge reads T3's model list with `server.getConfig`, matches the name (id, display name, or alias; `src-orchestrator/model-catalog.ts`), and sends it in `thread.create`. `setThreadModel` changes an existing thread with `thread.model-selection.set`. Access mode is never changed.

### Safety gate

`src-orchestrator/tools.ts` lists every tool with a safety class. `listThreads`, `listProjects`, `getActiveThreadState`, `getLatestDiffSummary`, `sendPrompt`, `newThread`, and `setThreadModel` are safe. `approvePendingAction` and `abortTurn` are gated. A `sendPrompt` or `newThread` prompt is also gated when it matches a risky pattern. The patterns cover: publishing code (commit, push, merge, open a PR, "ship it"), releases and deploys, throwing work away (reset, discard, revert), deleting (delete, wipe, "get rid of", drop table), running commands (scripts, package installs, sudo, kill), secrets (API keys, `.env`, passwords), database migrations, production, and skipped checks (`--force`, "skip the tests"). The confirmation strip names the reason. The list is a word match, so it can still miss unusual wording. T3 Code's own approval step is the second guard. The model can never run a gated tool. The orchestrator stores the request, shows it on the pill, and runs it only after your click or a spoken yes. A plain pattern matches the yes, not the model.

## Known limits

- Only a whole-sentence "yes" or "no" answers a question. In hands-free mode, speech heard while the app talks (or within 1 second after) is ignored for answers, so click Approve or say it again.
- If the speech worker stops, the pill turns red and you must restart the app. It does not restart the worker by itself.

- Hands-free mode with speakers can hear its own voice and stop itself. Use a headset, or push-to-talk (the default).
- The confirmation strip shows the kind of approval request (command, file change), not the exact command. The T3 shell stream does not carry the command text.
- Turn diffs need T3 file checkpoints. Threads without them report "no file checkpoints".
- The orchestrator runs from this repo with your Node. `tauri build` makes an installer for the window only. It still needs this folder and Node on the machine.

## Open it with a double-click

```sh
powershell -ExecutionPolicy Bypass -File scripts\package.ps1
```

This builds a release app to `app\VoiceADE.exe` and makes a Desktop shortcut and a Start menu entry, both named **VoiceADE**. Build output and temp files stay on D:. The script refuses to run if `CARGO_HOME` is not on D:. Add `-SkipBuild` to only copy the last build and remake the shortcuts. Quit the app first, because a running app locks its file. Run the script again after you change the code.

The app still needs this folder, Node, and uv. Only one copy runs at a time. The pill's X button quits the app and stops the orchestrator and the speech worker. The output of the last run is in `logs\orchestrator.log`.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
