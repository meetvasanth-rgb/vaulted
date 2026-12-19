# Nexa voice and display locking — build 143

Android and iOS Nexa use the existing foreground ElevenLabs web SDK through the
same authenticated Vaultlix relay. The app keeps the display awake while live
voice is active. End, closing Nexa, App Lock, page unload or leaving the app ends
the conversation and releases the display lease. A manual power-button lock still
works. Voice access codes and encrypted device-local storage are retained.

The browser screen wake lock is enabled. Native wrappers additionally implement
`setNexaScreenAwake` (Android bridge) and `nexaScreenAwake` (iOS bridge). The display
lease is renewed every 10 seconds and expires after 30 seconds without renewal.
Each wrapper restores the previous display setting on app backgrounding, teardown,
or explicit voice End. Setup failures and late SDK completions release the lease.
No system-wide display-timeout or brightness settings are modified.

Build 143 removes Nexa's Android foreground microphone service and both of its
foreground-service permissions. Nexa's native iOS background audio transport is
also removed. Existing native messenger calling and iOS background audio modes
required by calls are retained. Both Mira and Nilan use the same foreground voice
flow and the approved provider settings.

Build 142 contains the previous background microphone implementation. Replace the
production draft's 142 bundle with the signed 143 bundle rather than trying to
submit 142 without its required foreground-service declaration. Internal testers
should also move to 143. Verify the merged release bundle does not contain Nexa's
old service or foreground-service permissions before upload.

Validation covers display lease acquire/renew/release, setup cancellation and
failure, late SDK callbacks, foreground-only lifecycle and existing invite/memory
checks. Native release compilation and merged manifest inspection are required.
Physical display-timeout behavior still requires a device test after installing
the new signed build.

## Requested memories

Preferred names are stored separately as `preferences.addressAs`; explicit
remember requests are saved as bounded `remembered` notes outside the rolling
conversation window. Only user utterances can set these automatically. Both
voices receive the validated preferences on reconnect, before recent context.
The Memory panel can inspect or edit the preferred name. Forgetting the latest
conversation keeps saved preferences; Clear all, New chat and sign-out erase
them. These preferences stay on the same device, not in a server account store.
