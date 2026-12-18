# Vaisha AI chat

Vaisha uses OpenAI for text, image/PDF analysis and short voice-message transcription. Invite-only live voice uses ElevenLabs (Meera) with a dedicated Claude API connection. Its floating button appears
above the right side of the inbox navigation. The chat UI and stylesheet load
only when opened, keeping them out of the app's startup path.

## Configuration

- Reuses `OPENAI_API_KEY` (or the existing `OPENAI_API` alias) on the server.
- `OPENAI_VAISHA_MODEL` optionally overrides the default `gpt-4.1-mini`.
- Uses OpenAI's Responses API with streaming, `store:false`, live `web_search` (automatic tool choice, up to two tool calls per request) and
  `max_output_tokens:1800`. This storage flag is not zero-data-retention.
- If the API key is absent, authenticated users see an unavailable state.
- No key, account identifier, private number, IP or session token is included
  in the model input. Only bounded explicit AI conversation text is submitted.

## Privacy and limits

`POST /api/vaisha/status` and `POST /api/vaisha/chat` require a valid Vaultlix
account session. Opening Vaisha immediately shows the composer. The information
panel, opened using the header’s info button, explains that messages go to OpenAI.
No separate agreement step or stored consent flag is used. Opening the panel
does not call OpenAI; only sending a message does. The latest 30 exchanges are retained in a device-local, account-scoped AES-GCM encrypted history. They are excluded from account bundles and server sync. Unsent drafts are not retained.

Web search may send derived search queries to OpenAI’s search providers. Opening a source link visits an external website. No device location is attached automatically.

Closing Vaisha retains its latest 30 exchanges. Reload and unlocking restore the encrypted device-local copy. App Lock clears the rendered/in-memory conversation but preserves that encrypted copy. New chat, session replacement, sign-out and Emergency Exit clear both copies. Pending writes are invalidated on deletion to prevent old snapshots returning. Closing or
backgrounding the view stops any active generation. OpenAI may retain data
under its own policies; clearing the local chat does not delete provider data.

The server forwards no room, group or contact data. It does not store or log
AI prompts/replies on the server. Ordinary infrastructure logs and account activity and
rate-limit metadata remain subject to their existing policies. The Privacy
Policy and Terms distinguish this flow from person-to-person E2E messaging.

Budgets are 10 requests per account per minute, 50 per account per 24-hour
rate-limit window, and 100 per IP per hour, using the existing shared Redis
limiter with local fallback. Each process permits eight active generations
and one per account. Failed upstream attempts may consume request allowance.
Inputs are capped at 4,000 characters per user message, 19 alternating
messages, 24,000 total input characters and a 128 KiB unauthenticated body limit and an 8 MiB limit for chat requests authenticated in headers. Context drops
old complete pairs rather than breaking conversation ordering. Incomplete
or stopped replies are excluded from later context.

Provider requests time out after 60 seconds and are aborted on client
disconnect. Provider errors are replaced by fixed user-facing errors; keys,
provider payloads, response identifiers and usage metadata are never streamed
to the client. Replies use a small DOM-based formatter for paragraphs, headings, lists, emphasis, code and HTTP(S) links. Model HTML is never executed. Search citations are validated, shown inline as clickable links and listed under Sources. Search status is streamed without exposing search tool payloads. Current UTC date is provided to the model. Six starter cards fill the composer for the user to review and send.

## Verification and rollout

Run `node --test server/vaisha.test.js` with local socket access. Tests use a
simulated provider and spend no OpenAI credits. They cover authentication,
input bounds, Unicode SSE chunks, storage settings, metadata
exclusion, quota/capacity races, interruption, timeout and cancellation.

Browser preview checks cover direct chat entry, streaming, Stop, New chat, failure
states and a 390px layout. These do not substitute for physical-device or
live-provider testing. Mocked checks do not establish live-provider availability.

This first version needs a web/server deployment, not new native builds.
After deployment verify status with a signed-in account, send one ordinary test question, check streaming and Stop, and test
App Lock/sign-out. Missing model access, billing or API permissions must be
resolved in the OpenAI project without exposing the API key to the client.


## Attachments

One JPEG, PNG, WebP image or PDF up to 5 MB may be selected, previewed and removed before Send. Images are redrawn to a maximum 2048px JPEG before upload, stripping original image metadata. PDF content is sent inline to Responses as `input_file`; images use `input_image`. There is no Files API upload, attachment URL fetch, object-store write or saved original. The server validates base64 length, type and signature. Only the final user turn receives the attachment; web search is disabled for that request to avoid sending file contents to search providers. History retains only name/type and the AI answer. Further file inspection requires reattaching the file. Provider policies still apply.

## Live voice

`POST /api/vaisha/voice/start` requires an account session, a browser SDP audio offer and a random handle. The server exchanges the offer through `/v1/realtime/calls` using the existing OpenAI key. The key never reaches the browser. Default model is `gpt-realtime-mini`, overridable with `OPENAI_VAISHA_VOICE_MODEL`; voice is `marin`. The browser streams microphone audio and receives speech through WebRTC. No text history, attachments or contacts are sent, and no audio/transcript is saved by Vaultlix. Voice has no search tools; use text chat for web research.

Controls include start, mute/unmute, resume playback and end. Closing Vaisha, App Lock, navigation, an app background transition, an active messenger call or page exit tears down media tracks. Client and server cap sessions at five minutes; the server sends authenticated hangup requests on expiry/cancellation. Limits are two starts/account/minute, ten/account/day, twenty/IP/hour, one session/account and four sessions/process. Provider records and active-call handles exist in process memory only. Multiple server replicas would require shared call routing before scaling this feature. A server restart loses its hangup timer; the browser still closes its peer connection at its own deadline.

Microphone permission and physical-device audio routing must be tested on iOS and Android. Model access/billing must support Realtime. Automated tests use mocked provider/media objects and do not verify live microphone audio or spend OpenAI credits.


## Voice-input composer

The bottom microphone starts a bounded local recording with waveform levels from Web Audio, elapsed time, cancel, stop and transcription controls. Stop ends microphone capture and retains the clip in memory. Cancel drops it without upload. The arrow sends it to `/api/vaisha/transcribe`, which forwards a validated WebM, MP4 or Ogg recording to OpenAI's audio transcription API as multipart data. The default model is `gpt-transcribe`, overridable using `OPENAI_VAISHA_TRANSCRIBE_MODEL`. The returned transcript is submitted automatically to chat after the user taps the recording arrow; there is no second Enter/send step. Cancel and Stop still do not upload or submit anything. Original audio is never saved to history or object storage. Cancelling a request already sent to the provider cannot undo provider processing.

Recordings are capped at 60 seconds in the client and 5 MB at both ends. The authenticated body ceiling is 8 MiB, with the same 128 KiB unauthenticated cap used for file requests. The server accepts declared duration 0.5–65 seconds and validates audio signatures before forwarding. Limits are ten/account/minute, fifty/account/day, one pending transcription/account and four/process. Backgrounding, navigation, locking, cancellation and competing calls stop recording. The header waveform button continues to offer live two-way voice independently.


## Sourced weather cards

Weather replies may include a compact current-conditions card with Celsius temperature, condition icon, available metrics and up to six hourly points, followed by a focused explanation. Cards are extracted from the model’s structured weather block only after a real web-search event and only if its source URL matches a retrieved search source or provider citation. The server validates numeric ranges, condition names and observation time (within 36 hours of now). Missing/unverified fields are omitted; no fallback mock data or inferred device location is used. The timestamp and source remain visible when the card is restored from local history. The structured block is hidden from the displayed prose. This does not independently verify each factual claim in a source; normal AI/source limitations apply. No separate weather API subscription or location permission is needed.


## Invite-only Meera + Claude live voice (December 2026)

Live voice uses the official pinned ElevenLabs browser SDK through `/ws/vaisha-voice`.
The first WebSocket message authenticates the Vaultlix account; no session token is put in a URL.
The server checks a durable voice grant before obtaining a private ElevenLabs signed URL.
Provider URLs and project keys stay on the server. Account credentials and client prompt/tool
or voice overrides are stripped before the provider connection starts.

Server settings:

- `ELEVENLABS_API_KEY`: the newly created **Vaultlix Vaisha live voice** key.
- `ELEVENLABS_VAISHA_AGENT_ID`: private agent ID; authentication must remain enabled.
- `ANTHROPIC_API_KEY`: newly created **Vaultlix Vaisha voice replies** key. A dedicated
  ElevenLabs workspace secret supplies it to the agent's Claude connection. Rotating the key
  requires updating that secret too. The current Claude key expires 17 January 2027.
- Agent LLM: custom Chat Completions connection to `https://api.anthropic.com/v1/chat/completions`,
  model `claude-sonnet-5-5`, backup model disabled. Only ordinary text conversation is used;
  this compatibility endpoint does not provide the full native Claude API feature set.
- Meera South Indian English: `zfNugfm9luNuqDJU8W7P`.
- Expressive TTS: `eleven_v3_conversational`; ASR: `scribe_realtime`.
- Broad, open-ended conversation with natural pauses, reactions and occasional context-appropriate
  laughter. No additional Vaultlix topic classifier. Provider safety requirements still apply.
- Audio recording disabled, retention set to `0` (scheduled deletion, not a promise of instant
  erasure or zero retention). No Vaultlix recording or transcript persistence.

Admin dashboard → **Vaisha voice invitations** creates one-use codes. Default unused-code expiry:
seven days. Optionally bind a code to a Vaultlix number; otherwise whoever redeems it first receives
access. Raw codes appear only at creation. Only SHA-256 hashes and grant metadata are stored in
PostgreSQL, separate from messaging. Redemption is transactional and safe against concurrent claims.
Access lasts until revoked, including across devices signed into the same account.

User flow: open Vaisha → tap live voice → enter invitation code once → tap live voice to begin.
Text chat and short voice-message transcription remain available without a voice invitation.
Codes are never persisted on the client. Close, background and lock clear pending code entry.
Admin revocation terminates a live server relay within 15 seconds and blocks future starts.
Session replacement is checked during a conversation too.

Cost limits: five minutes per session, ten starts per account/day, two/minute, four active
sessions per process; provider agent also limits concurrency to four and daily sessions to 100.
Uninvited users cannot bypass the UI to obtain a provider connection. Voice access fails closed
if PostgreSQL is unavailable. Existing OpenAI voice clients are asked to reload; there is no
unrestricted fallback.

`npm run build:vaisha-voice` rebuilds the self-hosted SDK bundle and resampler. The pinned SDK
gets a narrow, build-checked cancellation adaptation for pending microphone and WebSocket setup.
The adaptation fails the build if upstream source changes. No remote SDK script is loaded.

Focused tests: `node --test server/vaisha-elevenlabs.test.js server/vaisha-voice-access.test.js
server/vaisha-voice-invite-ui.test.js server/vaisha-voice-controller.test.js server/vaisha-route.test.js`.
The new API keys, a small Claude response and a private Meera audio stream were verified live.
Physical iOS/Android microphone, interruption and audio-routing checks remain necessary after rollout.
This is a web/server change and uses existing microphone support; it does not intentionally require
new native permissions or a mobile build.
