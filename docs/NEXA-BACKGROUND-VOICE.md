# Nexa background voice

Native iOS and Android wrappers now own live Nexa microphone, playback and the
WebSocket connection when they advertise background voice support. Older builds
and browsers retain the foreground-only ElevenLabs web SDK path. Deploying web
assets alone does not add native background support to an installed app.

Both native paths connect only to `wss://vaultlix.com/ws/vaisha-voice` and send
account/session credentials in the initial message. Invitation checks, provider
privacy checks, approved cloned voices, settings and access revocation remain in
the existing server relay. No provider API key or provider signed URL is exposed
to the app. Native transports do not record audio or write session tokens to disk.

Android uses a non-exported microphone foreground service, an ongoing notification
with an End action, transient communication audio focus and a partial wake lock.
It requires the new foreground-service microphone declaration in the store build.
iOS uses an AVAudioEngine microphone/player with a playAndRecord voiceChat audio
session and the existing audio background mode. Calls/audio interruptions stop
Nexa rather than leaving it connected with a silent microphone.

Automatic phone lock and app switching preserve an already-active native voice
session. App Lock still covers messenger content. Explicit Vaultlix App Lock,
End, sign-out, New chat, account changes and page unload end voice. Force-closing
the app stops voice; microphone sessions are not restarted by a service/boot event.
The End action must remain available on Android without reopening the app.

Recent transcript events are held only in bounded native memory and replayed on
return to the foreground. The JS bridge ignores stale session IDs and duplicate
transcripts, then uses the existing encrypted device-local Nexa memory store.
Audio queues and initial connection time are bounded. Nothing auto-reconnects a
microphone after an error or revocation.

Validation: native Java and iOS Debug compilation; JS lifecycle tests for
backgrounding, manual/automatic App Lock, End, stale callbacks and transcript
replay. Physical iPhone/Android tests are still required for locked-screen speech,
headset routing, audio interruptions and End cleanup. Compile success alone does
not establish microphone/playback behavior on a physical device.
