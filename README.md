# Local Voice — dictation for bb, with insights and a leaderboard

**Product page and live leaderboard:** [voice.notpritam.in](https://voice.notpritam.in) · **Portfolio:** [notpritam.in/plugins/local-voice](https://notpritam.in/plugins/local-voice) · **Marketplace:** `local-voice@notpritam`

Speak into any text box in [bb](https://getbb.app) and get clean, written text back, in any language, out as English or as Hinglish in Latin letters.

- **Recognition:** [ElevenLabs Scribe v2 Realtime](https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime), streamed from your bb host while you talk (batch [Scribe v2](https://elevenlabs.io/docs/capabilities/speech-to-text) for retries and as the fallback). English with Hindi as the second language, so Hinglish openings are not mistaken for another language; fillers dropped (`no_verbatim`), your product names passed as keyterms. Hindi comes back in Devanagari; the formatter fixes the script.
- **Formatting:** Claude (Haiku by default) through the Claude Agent SDK, by way of bb's Account Pooler or on the host's own Claude Code login — no API key. It cleans the dictation like a transcriptionist: fillers and false starts out, punctuation, numbers, paragraphs and lists, spelled-out file extensions (`dot t s x` → `.tsx`), names kept; Hindi written in Latin letters, or the whole message in English (switchable). A warm Claude process is started when you start talking, so formatting takes ~1.2–1.6 s.
- **Everywhere:** bb's composer mic just works; a small round mic docks to every other text field (Ctrl+Shift+Space).
- **Fast, any length:** audio streams to the host *while you talk*, is decoded by ffmpeg as it arrives and recognised live; Stop is one request that carries the last slices and comes back with the text. What is left after Stop is ~0.3 s of recognition and one formatting pass. No timeout, no length limit.
- **No recording is lost:** every slice is kept on your device and sent to your bb server while you speak. The device's copy goes only when the server has the whole recording and its SHA-256 matches. After a network drop, a closed tab or a crash the missing slices go up by themselves, and the text waits above the message box.
- **Saved first, transcribed second:** ElevenLabs gets three tries, then whisper.cpp on your own machine takes over. If both fail, the audio stays and is tried again after 1 min, 5 min, 30 min and 3 h.
- **Recordings:** play, download, copy, transcribe again, or switch between the ElevenLabs and the Whisper text.
- **Insights:** words dictated, WPM, fixes made, categories, streak heatmap, an LLM-written *voice profile*, and a public **leaderboard**.
- **Where your words go:** audio goes to ElevenLabs, the transcript to Claude on your own account; clips, audio and insights stay in the plugin's SQLite on your bb server. The leaderboard only ever receives `{ day, words, clips }` and a display name.

Measured in the real bb app (composer mic, 1.4.0, with 900 ms added to every request to stand in for a remote link): the text lands 2.3 s after you stop for a 21 s take; recognition takes 0.3–0.5 s after Stop and the formatter ~1.4 s (the first dictation after a restart pays ~2 s more while Claude warms up). 1.3.0 needed ~4.5–5 s on the same link. `bb voice transcribe` (whole clip, bb's 10 s budget) takes ~2.3–3 s for 4–20 s clips and ~6 s for a 72 s one.

1.5.0 keeps recordings on the device until the server has them, sends them in slices of any length, falls back to whisper.cpp, and adds the Recordings page. Before that, a phone recording of more than about four minutes was refused by the server, on Retry as well. It also asks the Account Pooler for its way to Claude: since bb 0.52, texts were left as spoken on hosts that only had Claude through the pooler. 1.4.0 moved live recordings to Scribe v2 Realtime and made Stop a single request. 1.3.0 replaced the local llama-server router (Qwen3-ASR + Gemma 4) with ElevenLabs Scribe + Claude; `host/setup.sh` and its systemd unit are gone.

## Install

Needs bb 0.46.1 or later. The machine that runs your bb primary host daemon needs `ffmpeg` and Claude Code (`~/.local/bin/claude` or `claude` on PATH), signed in or with a Claude account in bb's Account Pooler. For the fallback it also needs [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (`whisper-cli` on PATH) and one of its models, such as `ggml-small.bin`, in `~/.bb/whisper-models`.

```sh
bb plugin install local-voice
```

`bb plugin update local-voice` brings an installed one up to date and keeps its recordings. From source:

```sh
git clone https://github.com/notpritam/bb-plugin-local-voice.git
cd bb-plugin-local-voice && npm install
bb plugin install .
```

Then give it an ElevenLabs API key, one of:

- Settings → Installed plugins → Local Voice → **ElevenLabs API key** (a secret setting; the server hands it to the host, which keeps it in `~/.bb/plugins/local-voice/host-data/elevenlabs-api-key`, mode 600), or
- write that file yourself without the key touching your shell history: `install -m 600 /dev/stdin ~/.bb/plugins/local-voice/host-data/elevenlabs-api-key < key.txt`, or
- `ELEVENLABS_API_KEY` in the host daemon's environment.

```sh
bb-app config set BB_TRANSCRIPTION local/scribe_v2   # old values such as local/qwen3-asr keep working
bb voice transcribe some-clip.wav                    # smoke test
```

Then hard-refresh the bb app: the **Voice** page appears in the sidebar and a mic appears on every text field.

## Using it

- **Composer:** click bb's mic, speak, click again. The result is inserted at the cursor. (bb's own transport has a 10 s cap and drops the audio on failure; the plugin quietly reroutes the composer's clip through its own streaming path, so neither applies.)
- **Any other field:** focus it, press **Ctrl+Shift+Space** (or click the round mic at its corner), speak, press again. Dictation appends after the caret and never types over a selection.
- **Silence** produces nothing (no hallucinated "you").
- **Failed?** The dock turns into a red ↻: click it (or press Ctrl+Shift+Space again) to retry on the spot. In the composer, press **Retry**. The recording is in **Voice → Recordings** either way.
- **Offline?** Keep talking. The recording waits on the device and uploads when the connection is back.
- **Discarded one by mistake?** It stays in Recordings for 7 days.

From the terminal: `bb local-voice recordings` lists the newest ones, and `bb local-voice transcribe <id> --engine auto|elevenlabs|whisper` transcribes one again.

## Engines (`BB_TRANSCRIPTION`)

| value | engine |
|---|---|
| `local/scribe_v2` | ElevenLabs Scribe v2 + Claude formatting (default; any `local/scribe…` names that ElevenLabs model) |
| `local/qwen3-asr`, any other name | same as `local/<sttModel>` (old names keep working) |
| `local/whisper-small`, `local/whisper-medium` | whisper.cpp fallback (`~/.bb/whisper-models/ggml-<name>.bin`), no formatting |

`BB_TRANSCRIPTION` only matters for `bb voice transcribe` and for other plugins that call bb's voice service; the mic dock and the composer use the plugin's own path, whose model is the `sttModel` setting. Inside bb's 10 s budget the formatter is skipped when less than 1.5 s is left.

## Settings (`bb plugin config local-voice`)

| key | default | meaning |
|---|---|---|
| `elevenlabsApiKey` | — | ElevenLabs key (secret; see Install) |
| `mode` | `auto` | `auto`: ElevenLabs, then Whisper when it fails. `whisper`: only whisper.cpp on this machine, nothing goes to ElevenLabs. Also on the Recordings page |
| `polish` | `true` | format every clip with Claude (off = Scribe's text as is, Hindi stays in Devanagari) |
| `translate` | `true` | output English; off = keep the spoken language, Hindi in Latin letters (Hinglish) |
| `sttModel` | `scribe_v2` | ElevenLabs model for the mic dock, the composer and retries |
| `formatModel` | `haiku` | Claude model for formatting, categories and the voice profile |
| `audioRetentionDays` | `30` | keep the audio of transcribed recordings this long (`0` = forever); failed ones keep theirs until you delete them |
| `leaderboard` | `false` | join the public leaderboard |
| `displayName` | — | name shown on the leaderboard |
| `leaderboardUrl` | `https://voice.notpritam.in/…/leaderboard` | leaderboard host |
| `leaderboardInvite` | — | invite code from the host (required to join) |
| `leaderboardHost` | `false` | this install hosts a board: shows the admin panel |
| `leaderboardMaxMembers` | `100` | host: cap on members |
| `modelsDir`, `threads` | | whisper.cpp: the folder with `ggml-<model>.bin` files (`~/.cache/whisper-models` is searched too; the best model found is used) and its CPU threads |

The router-era settings (`serverUrl`, `polishModel`, `asrModel`) are ignored if still saved.

**Claude's login:** the host runs Claude Code with thinking off, no tools, no settings or MCP servers, one turn, in a private empty directory. When bb's Account Pooler can serve Claude (bb 0.52 or later), it goes through the pooler, asked anew for every dictation; otherwise it uses the host's own Claude Code login. Short English (12 words or fewer) that is already clean skips Claude (~1.3 s from Stop to text instead of ~2.3 s); numbers spoken as words, stutters, cut-off false starts, fillers ("and all", "you know") and spoken file names still go through it, and so does anything with Devanagari. If Claude is slow (3 s + 10 ms a character), fails, or answers instead of cleaning up, Scribe's text is used. The Recordings page says so when Claude did not answer, and why.

## The Voice panel (sidebar → Voice)

- **Recordings** — every recording, newest first, grouped by day, live. Play, download, copy, transcribe again, delete, search, and switch between the ElevenLabs and the Whisper text. What is still on this device is listed on top with its progress. A failed one says why, when the next try is, and has **Try again**.
- **Your usage** — total words, month-over-month, WPM gauge, fixes made (edits, fillers removed, clips translated), what you dictate (AI prompts / notes / messages / code, labelled by Claude), where (composer / fields / CLI), languages, streaks and a 24-week heatmap, peak time.
- **Your voice** — after 200 words, and every 2,000 words after that, Claude writes a persona (title, description, catchphrase, peak-time blurb); most-used and most-corrected words are computed locally. *Regenerate* any time.
- **Leaderboard** — this week (ISO week, with rank deltas) or all time; podium, table, jump-to-me. It is **invite-only**: opt in with `leaderboard=true`, `displayName` and the `leaderboardInvite` code the host gave you, then **Join**. Every 15 minutes your install posts the last 8 days of daily totals. **Leave** deletes your rows on the host.

Everything is stored in the plugin's SQLite on your bb server; **Clear history** wipes clips and the profile.

## Hosting a leaderboard yourself

The plugin *is* the leaderboard server: routes under `/api/v1/plugins/local-voice/http/leaderboard/*` are registered with `auth: "none"`, so the bb server answers them without a session. Publish exactly that path with a reverse proxy — `host/Caddyfile.snippet` shows the Caddy block — and point other installs' `leaderboardUrl` at it.

Joining needs an invite code. Set `leaderboardHost=true` on the hosting install and manage it from the Leaderboard tab's admin panel or the CLI:

```sh
bb local-voice invite "Beta testers" --uses 10   # prints a code to hand out
bb local-voice invites                            # codes, uses, state
bb local-voice members                            # who joined, words, last seen
bb local-voice events --limit 50                  # joins, reports, leaves, rejected attempts
bb local-voice revoke <code> · bb local-voice remove <member-id>
```

Limits: joins 10/hour/IP, reports and board reads 60/min/IP, 60,000 words per member-day, `leaderboardMaxMembers` (default 100). Rejected joins are logged with the reason.

## How a clip flows

The browser hands over a slice of audio every quarter of a second. Each one is numbered, stored on the device (IndexedDB) and sent to the server, which stores it before it answers. Sending a slice twice changes nothing, so every hiccup has the same cure: ask the server how far it got and go on from there. At Stop the browser sends the number of slices and the SHA-256 of the whole recording. Only when they match does the server say "saved", and only then does the device drop its copy.

Transcription is a separate job on top of the stored audio. While you talk the host streams it to Scribe v2 Realtime; if that breaks, or the text is far too short for the speech in it, the stored audio goes through batch Scribe and then whisper.cpp.

![One dictation, start to finish: record, convert, recognise, parse, polish, insert, record the clip, measure, insights.](site/assets/pipeline.gif)

*42-second walkthrough of one real Hinglish take. [MP4](https://voice.notpritam.in/assets/pipeline.mp4) · [source](video/pipeline-explainer) (a [HyperFrames](https://github.com/heygen-com/hyperframes) composition; `npm run render` there rebuilds it).*

1. **Record** — MediaRecorder (Opus in webm or mp4) in 250 ms slices: `rec_open`, `rec_put` for the slices, `rec_close` with the hash. The dock does this itself; for bb's composer a content script wraps `MediaRecorder` and `fetch` so bb's own recorder goes the same way and bb's `POST /api/v1/system/voice-transcription` is answered by the plugin. bb's phone app records with the phone's own recorder, which hands over one file after Stop; the plugin records in the page instead, and where that is not possible the file goes up in pieces of 64 KB.
2. **Convert** — for batch Scribe the host feeds everything received so far to `ffmpeg -i pipe:0 → s16le 16 kHz mono` (at most every 2 s; a truncated webm decodes to a byte-identical PCM prefix). Chunks are cut at the earliest 150 ms pause after 4 s of speech once 6 s is waiting, never later than 12 s; a chunk below −50 dBFS RMS is silence and skips the model.
3. **Recognise** — each chunk's raw PCM goes to `POST https://api.elevenlabs.io/v1/speech-to-text` (`model_id=scribe_v2`, `file_format=pcm_s16le_16`, `no_verbatim=true`, `tag_audio_events=false`, `timestamps_granularity=none`, ~20 `keyterms` such as HQ, MCAVA, shadcn, FoundKeep), up to four in flight. Language is auto-detected (`eng`, `hin`, …); Hindi comes back in Devanagari, mixed with English words as spoken.
4. **Join** — chunk texts are joined in order; the clip's language is the majority across chunks. Errors map to bb's codes: a rejected key (401/403) or an outage (5xx, network) → `service_unavailable`, 429 → `rate_limited`.
5. **Format** — the joined text goes to the waiting Claude process (`<dictation>…</dictation>`): fillers and false starts out, punctuation and paragraphs, lists, `dot t s x` → `.tsx`, names kept, greetings kept, Hindi in Latin letters or English (switchable). Any failure, a timeout or an over-long answer keeps Scribe's text. A fresh spare process is started for the next dictation and dropped after 10 idle minutes.
6. **Insert** — bb (composer) or the dock (any field) puts the text at the caret, collapsing a selection to its end first and adding the space you would have typed.
7. **Record the clip** — the host emits a `rec` signal with the outcome; the server fills the row it opened at the first slice (`status` recording → transcribing → done | failed), keeps the audio, and answers the browser's long-poll.
8. **Measure** — a Unicode tokenizer (letters, digits, marks; apostrophes kept) counts words; fillers (`um`, `uh`, `hmm`, …) are matched from a set; *fixes* is the token-level Levenshtein distance between raw and polished — 0 when the clip was translated, because a rewrite is not a correction; WPM = spoken words ÷ duration.
9. **Insights** — categories are labelled by Claude once a minute (one call per batch of up to 20 clips; half an hour's rest when it does not answer), the persona is rewritten every 2,000 words, and every 15 minutes `{day, words, clips}` for the last 8 days goes to the leaderboard if you joined. Audio of finished clips is dropped after `audioRetentionDays`; a recording whose device stays away for 3 minutes is transcribed as far as it got, and again in full when the rest arrives.

## Landing site

`site/` is the static page served at https://voice.notpritam.in by the same Caddy block that publishes the leaderboard routes (`host/Caddyfile.snippet`). Deploy with `rsync -a --delete site/ /var/www/local-voice/`. It loads no third-party scripts or fonts and renders the live board from the same origin.

## Development

```sh
npm install
./node_modules/.bin/vitest run       # Scribe, Whisper, formatter, sessions, device storage and upload, bridge, dock, recordings, insights, leaderboard
./node_modules/.bin/tsc --noEmit
bb plugin dev                        # rebuild + reload on save
```

Design notes live in the author's extensions repo (`docs/superpowers/specs/2026-09-1{4,5}-*`).
