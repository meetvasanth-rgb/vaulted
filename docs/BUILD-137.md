# Vaultlix 1.0.13 — build 137

Built on 3 December 2026 from source commit `6e5610ccbebc7ee0f2785770e85fde57542f5a3d`.

Includes 50 MB document limits in individual chats, groups and native sharing, received PDF thumbnail backfill, compatible local PDF rendering, and iOS shared PDF filenames and first-page thumbnails. Previously lost filenames cannot be recovered from old messages.

iOS: signed archive and App Store Connect IPA exported successfully at `mobile/ios/App/build/Vaultlix-1.0.13-137-export/App.ipa`. All four app/extension targets report 1.0.13 (137); archive signature verification passed. Uploaded successfully to App Store Connect on 3 December 2026 at 19:16 IST; Apple reported the package processing. No App Review submission performed.

Android: release bundle and APK built successfully, version code 137 verified. Unsigned outputs are in `output/android-1.0.13-build-137/`, ready for the user's signing. No Play upload performed.

Artifact hashes and source revision are saved in each output directory's `release-info.json`.

Validation: 15 document/sharing checks passed, real browser PDF thumbnail rendering passed, Swift type checking passed; full Node suite 1526 passed with the same 30 pre-existing failures. Native release compilation passed on both platforms. Physical-device PDF sharing and large-file sending remain to be checked.

Upload warnings were non-blocking: the existing third-party WebRTC framework has no matching dSYM, and Apple announced an iOS 27 SDK requirement starting April 2027. The current iOS 26.5 SDK package was accepted.
