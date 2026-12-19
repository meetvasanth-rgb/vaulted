package com.vaultlix.app;

import android.app.Activity;
import android.app.NotificationManager;
import android.hardware.biometrics.BiometricPrompt;
import android.Manifest;
import android.content.pm.PackageManager;
import android.content.pm.ActivityInfo;
import android.content.ClipData;
import android.content.Context;
import android.content.ContentValues;
import android.provider.ContactsContract;
import org.json.JSONArray;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioFormat;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.CancellationSignal;
import android.provider.Settings;
import android.provider.OpenableColumns;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.getcapacitor.BridgeActivity;
import androidx.core.content.FileProvider;
import androidx.core.splashscreen.SplashScreen;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.effect.Presentation;
import androidx.media3.transformer.Composition;
import androidx.media3.transformer.DefaultEncoderFactory;
import androidx.media3.transformer.EditedMediaItem;
import androidx.media3.transformer.Effects;
import androidx.media3.transformer.ExportException;
import androidx.media3.transformer.ExportResult;
import androidx.media3.transformer.Transformer;
import androidx.media3.transformer.VideoEncoderSettings;

import org.json.JSONObject;
import org.json.JSONArray;

import java.lang.ref.WeakReference;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.Collections;
import java.util.ArrayList;
import java.util.Locale;
import java.util.function.Consumer;

public class MainActivity extends BridgeActivity {
    private static final int SAVE_MEDIA_REQUEST = 4107;
    private static final int SPEECH_TO_TEXT_PERMISSION_REQUEST = 74;
    // A share to WhatsApp (and most other apps) often uses Android's Direct
    // Share: control returns to Vaultlix (onResume) almost immediately, while
    // the receiving app reads the granted file asynchronously in the
    // background, sometimes seconds later. Deleting the file the moment we
    // resume raced that read and showed WhatsApp's own "Couldn't send" error.
    // Anything newer than this survives one purge pass; it is swept up on the
    // next one, or by the guaranteed delayed purge scheduled after each share.
    private static final long SHARED_MEDIA_GRACE_MS = 25_000L;
    private static WeakReference<MainActivity> activeInstance = new WeakReference<>(null);
    private AudioManager audioManager;
    private int previousAudioMode = AudioManager.MODE_NORMAL;
    private boolean previousSpeakerphoneOn;
    private AudioDeviceInfo previousCommunicationDevice;
    private boolean audioRouteConfigured;
    private View appSwitcherPrivacyCover;
    private View launchCover;
    private volatile boolean launchCoverAttached;
    private final Handler launchCoverHandler = new Handler(Looper.getMainLooper());
    private final Runnable checkWebLaunchReady = this::checkWebLaunchReady;
    private SecureMessageStore secureMessageStore;
    private NativeCallRoomStore nativeCallRoomStore;
    private NativeWebRtcCallEngine nativeCallEngine;
    private Activity.ScreenCaptureCallback screenCaptureCallback;
    private Consumer<Integer> screenRecordingCallback;
    private boolean screenCaptureRegistered;
    private boolean screenRecordingRegistered;
    private boolean screenRecordingVisible;
    private SpeechRecognizer speechRecognizer;
    private SpeechRecognizer voiceTranscriptRecognizer;
    private ParcelFileDescriptor voiceTranscriptAudio;
    private File voiceTranscriptFile;
    private String pendingSpeechLocale;
    private volatile Uri preparedNumberCardUri;
    private volatile String preparedNumberCardLink;
    private volatile String preparedNumberCardText;
    private volatile File pendingSaveMediaFile;
    private volatile String pendingExternalShareJson;
    private final Handler externalShareHandler = new Handler(Looper.getMainLooper());
    private final Runnable deliverPendingExternalShare = this::deliverPendingExternalShare;
    private final ExecutorService mediaCacheCleanupExecutor = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "vaultlix-media-cache-cleanup");
        thread.setDaemon(true);
        return thread;
    });
    private final ExecutorService mediaCompressionExecutor = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "vaultlix-media-compression");
        thread.setDaemon(true);
        return thread;
    });
    private final AtomicBoolean mediaCacheCleanupScheduled = new AtomicBoolean(false);
    private final Handler mediaCacheCleanupHandler = new Handler(Looper.getMainLooper());
    private final NativeWebRtcCallEngine.Listener nativeCallListener = new NativeWebRtcCallEngine.Listener() {
        @Override public void onState(String state) { emitNativeCallAction("native" + capitalize(state)); }
        @Override public void onConnected() { emitNativeCallAction("nativeConnected"); }
        @Override public void onReconnecting(boolean reconnecting) { emitNativeCallAction(reconnecting ? "nativeReconnecting" : "nativeReconnected"); }
        @Override public void onEnded(String reason) {
            // NativeCallActivity owns the authoritative duration/outcome and
            // forwards exactly one history row when it closes. Mirroring the
            // engine's same callback through the hidden main WebView created
            // a second row, often one second apart from the first.
            if (NativeCallActivity.isRunning()) return;
            if ("declined".equals(reason)) emitNativeCallAction("nativeDeclined");
            else if ("cancelled".equals(reason)) emitNativeCallAction("nativeCancelled");
            else if ("unanswered".equals(reason)) emitNativeCallAction("missed");
            else if ("busy".equals(reason)) emitNativeCallAction("nativeBusy");
            else emitNativeCallAction("ended");
        }
    };
    private final Handler audioRouteHandler = new Handler(Looper.getMainLooper());
    private final Handler nativeCallHistoryHandler = new Handler(Looper.getMainLooper());
    private boolean nativeCallHistoryDeliveryInFlight;
    private int nativeCallHistoryDeliveryAttempt;
    private final Runnable deliverPendingNativeCallHistory = this::deliverPendingNativeCallHistory;
    private final Runnable enforceConnectedAudioRoute = () -> {
        if (!isFinishing() && !isDestroyed()) applyPreferredCallAudioRoute();
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen splashScreen = SplashScreen.installSplashScreen(this);
        splashScreen.setKeepOnScreenCondition(() -> !launchCoverAttached);
        super.onCreate(savedInstanceState);
        showLaunchCover();
        activeInstance = new WeakReference<>(this);
        // System-rendered FCM alerts do not start VaultlixMessagingService on
        // a frozen app. Create their Glow channel while the app is open so a
        // later screenshot/admin alert can use it reliably on OxygenOS too.
        VaultlixMessagingService.ensureSystemNotificationChannels(this);
        secureMessageStore = new SecureMessageStore(this);
        nativeCallRoomStore = new NativeCallRoomStore(this);
        nativeCallEngine = NativeWebRtcCallEngine.get(this);
        nativeCallEngine.addListener(nativeCallListener);
        getBridge().getWebView().addJavascriptInterface(new AndroidCallBridge(), "VaultlixAndroid");
        NexaVoiceService.listener = this::deliverNexaVoiceEvent;
        // A friend's invitation that came through the Play Store install.
        InstallInvite.checkOnce(getApplicationContext());
        scheduleDecryptedMediaCacheCleanup();
        captureExternalShare(getIntent());
        openVaultlixInvite(getIntent());
        launchCoverHandler.postDelayed(checkWebLaunchReady, 80L);
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    /** Keep a native Vaultlix frame above Chromium until the app has painted. */
    private void showLaunchCover() {
        if (launchCover != null || isFinishing() || isDestroyed()) {
            launchCoverAttached = true;
            return;
        }

        FrameLayout cover = new FrameLayout(this);
        GradientDrawable background = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[] { Color.rgb(251, 247, 248), Color.rgb(247, 238, 241) });
        cover.setBackground(background);
        cover.setClickable(true);
        cover.setFocusable(true);
        cover.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);

        LinearLayout brand = new LinearLayout(this);
        brand.setOrientation(LinearLayout.VERTICAL);
        brand.setGravity(Gravity.CENTER_HORIZONTAL);

        FrameLayout mark = new FrameLayout(this);
        GradientDrawable markBackground = new GradientDrawable();
        markBackground.setColor(Color.rgb(104, 44, 67));
        markBackground.setCornerRadius(dp(25));
        mark.setBackground(markBackground);

        ImageView lock = new ImageView(this);
        lock.setImageResource(R.drawable.ic_launcher_foreground);
        lock.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        int lockInset = dp(12);
        lock.setPadding(lockInset, lockInset, lockInset, lockInset);
        mark.addView(lock, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        brand.addView(mark, new LinearLayout.LayoutParams(dp(82), dp(82)));

        TextView wordmark = new TextView(this);
        wordmark.setText("Vaultlix");
        wordmark.setTextColor(Color.rgb(39, 29, 37));
        wordmark.setTextSize(27);
        wordmark.setGravity(Gravity.CENTER);
        wordmark.setTypeface(android.graphics.Typeface.DEFAULT, android.graphics.Typeface.BOLD);
        LinearLayout.LayoutParams wordmarkParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        wordmarkParams.topMargin = dp(16);
        brand.addView(wordmark, wordmarkParams);

        cover.addView(brand, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER));
        addContentView(cover, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        cover.bringToFront();
        launchCover = cover;
        launchCoverAttached = true;

        // Reveal Capacitor's local offline/error page if the hosted document fails.
        cover.postDelayed(this::hideLaunchCover, 12_000L);
    }

    private void hideLaunchCover() {
        View cover = launchCover;
        launchCover = null;
        launchCoverHandler.removeCallbacks(checkWebLaunchReady);
        if (cover == null) return;
        // The web bridge/readiness probe already waits for a painted screen.
        // A second fade only keeps that usable inbox covered for 140ms.
        cover.animate().cancel();
        ViewParent parent = cover.getParent();
        if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(cover);
    }

    private void checkWebLaunchReady() {
        if (launchCover == null || isFinishing() || isDestroyed()) return;
        String readinessScript = "(function(){var o=document.getElementById('restore-skeleton-overlay');"
                + "var s=document.querySelector('.screen.active');"
                + "return !!s&&(!o||o.classList.contains('leaving'));})()";
        getBridge().getWebView().evaluateJavascript(readinessScript, result -> {
            if ("true".equals(result)) {
                hideLaunchCover();
            } else if (launchCover != null) {
                launchCoverHandler.postDelayed(checkWebLaunchReady, 80L);
            }
        });
    }

    // True while the app's own screen is in front. Incoming calls still use
    // the native engine in this state; the flag is retained for notification
    // presentation and lifecycle decisions outside media ownership.
    private static volatile boolean appInForeground;

    public static boolean isAppInForeground() {
        return appInForeground;
    }

    @Override
    public void onStart() {
        super.onStart();
        registerCaptureDetection();
    }

    @Override
    public void onStop() {
        unregisterCaptureDetection();
        super.onStop();
    }

    @Override
    public void onPause() {
        showAppSwitcherPrivacyCover();
        super.onPause();
        nativeCallHistoryHandler.removeCallbacks(deliverPendingNativeCallHistory);
        nativeCallHistoryDeliveryAttempt++;
        nativeCallHistoryDeliveryInFlight = false;
        cancelNativeSpeechToText(false);
        appInForeground = false;
    }

    @Override
    public void onResume() {
        super.onResume();
        hideAppSwitcherPrivacyCover();
        appInForeground = true;
        schedulePendingNativeCallHistory(500);
        // Share/open targets have finished reading their granted content URI
        // by the time Vaultlix resumes. Remove the decrypted staging copies;
        // a recipient app's explicit saved copy is outside our sandbox and
        // intentionally remains under that user's control.
        scheduleDecryptedMediaCacheCleanup();
        externalShareHandler.postDelayed(deliverPendingExternalShare, 450);
    }

    private void scheduleDecryptedMediaCacheCleanup() {
        if (!mediaCacheCleanupScheduled.compareAndSet(false, true)) return;
        try {
            mediaCacheCleanupExecutor.execute(() -> {
                try {
                    purgeDecryptedMediaCacheNow();
                } finally {
                    mediaCacheCleanupScheduled.set(false);
                }
            });
        } catch (RejectedExecutionException ignored) {
            mediaCacheCleanupScheduled.set(false);
        }
    }

    private void purgeDecryptedMediaCacheNow() {
        // shared-media and open-media are handed to another app by URI, which can
        // still be reading them after Vaultlix resumes (see SHARED_MEDIA_GRACE_MS
        // above); age-gate those two. saved-media is only ever read by the system
        // "save as" picker itself, synchronously, before we regain the foreground,
        // and media-compression is never exposed outside Vaultlix — both purge
        // immediately, as before.
        long now = System.currentTimeMillis();
        purgeDirectory(new File(getCacheDir(), "shared-media"), now - SHARED_MEDIA_GRACE_MS);
        purgeDirectory(new File(getCacheDir(), "open-media"), now - SHARED_MEDIA_GRACE_MS);
        purgeDirectory(new File(getCacheDir(), "saved-media"), Long.MAX_VALUE);
        purgeDirectory(new File(getCacheDir(), "media-compression"), Long.MAX_VALUE);
    }

    // Deletes every file in `directory` last modified at or before `cutoffMs`
    // (Long.MAX_VALUE purges unconditionally, matching the previous behaviour).
    private void purgeDirectory(File directory, long cutoffMs) {
        File[] files = directory.listFiles();
        if (files == null) return;
        for (File file : files) {
            if (file == null || file.equals(pendingSaveMediaFile)) continue;
            if (file.lastModified() > cutoffMs) continue;
            file.delete();
        }
    }

    // Runs once, SHARED_MEDIA_GRACE_MS after a share/open, regardless of whether
    // Vaultlix ever regains the foreground in between — the app-resume purge
    // above is not a reliable backstop by itself, since the person sharing may
    // not switch back to Vaultlix again for a long time, if ever.
    private void scheduleGuaranteedMediaCacheCleanup() {
        mediaCacheCleanupHandler.postDelayed(this::scheduleDecryptedMediaCacheCleanup, SHARED_MEDIA_GRACE_MS + 2_000L);
    }

    private void showAppSwitcherPrivacyCover() {
        if (appSwitcherPrivacyCover != null || isFinishing() || isDestroyed()) return;

        FrameLayout cover = new FrameLayout(this);
        cover.setBackgroundColor(Color.rgb(36, 27, 30));
        cover.setClickable(true);
        cover.setFocusable(true);
        cover.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);

        TextView wordmark = new TextView(this);
        wordmark.setText("Vaultlix");
        wordmark.setTextColor(Color.rgb(248, 241, 234));
        wordmark.setTextSize(30);
        wordmark.setGravity(Gravity.CENTER);
        wordmark.setLetterSpacing(0.12f);
        cover.addView(wordmark, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        addContentView(cover, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        cover.bringToFront();
        appSwitcherPrivacyCover = cover;
    }

    private void hideAppSwitcherPrivacyCover() {
        View cover = appSwitcherPrivacyCover;
        appSwitcherPrivacyCover = null;
        if (cover == null) return;
        ViewParent parent = cover.getParent();
        if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(cover);
    }

    private void emitDeviceAuthentication(boolean ok, boolean available) {
        String script = "window.dispatchEvent(new CustomEvent('vaultlix:device-auth-result',{detail:{ok:"
                + ok + ",available:" + available + "}}));";
        getBridge().getWebView().evaluateJavascript(script, null);
    }

    private void emitDeviceAuthenticationPending() {
        String script = "window.dispatchEvent(new CustomEvent('vaultlix:device-auth-result',{detail:{pending:true,available:true}}));";
        getBridge().getWebView().evaluateJavascript(script, null);
    }

    @Override
    public void onDestroy() {
        pendingNexaVoice = null;
        NexaVoiceService.listener = null;
        stopService(new Intent(this, NexaVoiceService.class));
        cancelNativeSpeechToText(false);
        if (speechRecognizer != null) {
            speechRecognizer.destroy();
            speechRecognizer = null;
        }
        audioRouteHandler.removeCallbacks(enforceConnectedAudioRoute);
        nativeCallHistoryHandler.removeCallbacks(deliverPendingNativeCallHistory);
        mediaCacheCleanupExecutor.shutdownNow();
        mediaCompressionExecutor.shutdownNow();
        restoreAudioRoute();
        if (activeInstance.get() == this) activeInstance.clear();
        if (nativeCallEngine != null) nativeCallEngine.removeListener(nativeCallListener);
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != SAVE_MEDIA_REQUEST) return;
        File source = pendingSaveMediaFile;
        pendingSaveMediaFile = null;
        if (source == null) return;
        try {
            Uri destination = resultCode == RESULT_OK && data != null ? data.getData() : null;
            if (destination != null) {
                try (FileInputStream input = new FileInputStream(source);
                     OutputStream output = getContentResolver().openOutputStream(destination, "w")) {
                    if (output == null) throw new IllegalStateException("No document output stream");
                    byte[] buffer = new byte[16 * 1024];
                    int count;
                    while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
                }
            }
        } catch (Exception ignored) {
        } finally {
            // The chosen document is a copy; decrypted temporary material
            // must not remain in the app cache after the picker closes.
            source.delete();
        }
    }

    @SuppressWarnings("deprecation")
    private void configureCallAudioRoute() {
        if (audioRouteConfigured) return;
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) return;

        previousAudioMode = audioManager.getMode();
        previousSpeakerphoneOn = audioManager.isSpeakerphoneOn();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            previousCommunicationDevice = audioManager.getCommunicationDevice();
        }
        audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
        applyPreferredCallAudioRoute();
        audioRouteConfigured = true;
    }

    @SuppressWarnings("deprecation")
    private void applyPreferredCallAudioRoute() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AudioDeviceInfo current = audioManager.getCommunicationDevice();
            if (!isBluetoothDevice(current)) {
                for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                    if (hasBluetoothPermission() && isBluetoothCallDevice(device)) {
                        audioManager.setCommunicationDevice(device);
                        return;
                    }
                }
                if (current != null && current.getType() == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) return;
                for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                    if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) {
                        audioManager.setCommunicationDevice(device);
                        return;
                    }
                }
            }
        } else {
            audioManager.setSpeakerphoneOn(false);
            if (isBluetoothAudioAvailable()) {
                audioManager.startBluetoothSco();
                audioManager.setBluetoothScoOn(true);
            }
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == 7410) {
            String pending = pendingNexaVoice; pendingNexaVoice = null;
            if (pending != null && appInForeground && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) handleNexaVoice(pending);
            else if (pending != null) emitNexaVoiceError(pending);
            return;
        }
        if (requestCode == SPEECH_TO_TEXT_PERMISSION_REQUEST) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                String locale = pendingSpeechLocale;
                pendingSpeechLocale = null;
                startNativeSpeechToText(locale);
            } else {
                pendingSpeechLocale = null;
                emitSpeechToText("error", "", "Microphone permission is required for voice typing.", false);
            }
            return;
        }
        if (requestCode == 73 && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED
                && audioRouteConfigured) {
            applyPreferredCallAudioRoute();
        }
    }

    @SuppressWarnings("deprecation")
    private boolean setSpeakerEnabled(boolean enabled) {
        configureCallAudioRoute();
        if (audioManager == null) return false;
        // A user-selected route must win over the delayed OEM/WebRTC
        // earpiece enforcement scheduled when the call first connects.
        audioRouteHandler.removeCallbacks(enforceConnectedAudioRoute);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (enabled) {
                for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                    if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                        return audioManager.setCommunicationDevice(device);
                    }
                }
                return false;
            }
            applyPreferredCallAudioRoute();
            AudioDeviceInfo current = audioManager.getCommunicationDevice();
            return current == null || current.getType() != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
        }
        audioManager.setSpeakerphoneOn(enabled);
        return audioManager.isSpeakerphoneOn() == enabled;
    }

    @SuppressWarnings("deprecation")
    private boolean isSpeakerEnabled() {
        if (audioManager == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AudioDeviceInfo current = audioManager.getCommunicationDevice();
            return current != null && current.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
        }
        return audioManager.isSpeakerphoneOn();
    }

    private boolean isBluetoothDevice(AudioDeviceInfo device) {
        if (device == null) return false;
        int type = device.getType();
        return type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && type == AudioDeviceInfo.TYPE_BLE_HEADSET);
    }

    // ── Phone / Bluetooth / speaker selection for the in-call screen ────────

    /** A Bluetooth headset that can carry a call (SCO, or LE Audio on 12+). */
    private boolean isBluetoothCallDevice(AudioDeviceInfo device) {
        if (device == null) return false;
        int type = device.getType();
        return type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && type == AudioDeviceInfo.TYPE_BLE_HEADSET);
    }

    /**
     * Android 12+ will not use a Bluetooth headset for a call unless
     * BLUETOOTH_CONNECT is granted at runtime. It is declared in the manifest
     * but was never requested, so Bluetooth could never be selected.
     */
    private boolean hasBluetoothPermission() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.S
                || checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
    }

    private void requestBluetoothPermission() {
        if (hasBluetoothPermission()) return;
        requestPermissions(new String[] { Manifest.permission.BLUETOOTH_CONNECT }, 73);
    }

    private AudioManager ensureAudioManager() {
        if (audioManager == null) audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        return audioManager;
    }

    /** True when a Bluetooth headset can actually be used for the call right now. */
    private boolean isBluetoothAudioAvailable() {
        AudioManager manager = ensureAudioManager();
        if (manager == null || !hasBluetoothPermission()) return false;
        AudioDeviceInfo[] candidates;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            java.util.List<AudioDeviceInfo> communication = manager.getAvailableCommunicationDevices();
            candidates = communication.toArray(new AudioDeviceInfo[0]);
        } else {
            candidates = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        }
        for (AudioDeviceInfo device : candidates) {
            if (isBluetoothCallDevice(device)) return true;
        }
        return false;
    }

    /** "speaker", "bluetooth" or "phone": where call audio is going right now. */
    @SuppressWarnings("deprecation")
    private String currentAudioRouteName() {
        AudioManager manager = ensureAudioManager();
        if (manager == null) return "phone";
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AudioDeviceInfo current = manager.getCommunicationDevice();
            if (current != null && current.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return "speaker";
            return isBluetoothDevice(current) ? "bluetooth" : "phone";
        }
        if (manager.isSpeakerphoneOn()) return "speaker";
        return manager.isBluetoothScoOn() ? "bluetooth" : "phone";
    }

    private String audioRouteStateJson() {
        try {
            JSONObject state = new JSONObject();
            state.put("route", currentAudioRouteName());
            state.put("bluetoothAvailable", isBluetoothAudioAvailable());
            state.put("bluetoothPermission", hasBluetoothPermission());
            return state.toString();
        } catch (Exception unexpected) {
            return "{}";
        }
    }

    /** Explicitly choose "phone" (earpiece), "bluetooth" or "speaker" for the call. */
    @SuppressWarnings("deprecation")
    private boolean setCallAudioRoute(String route) {
        if (!"phone".equals(route) && !"speaker".equals(route) && !"bluetooth".equals(route)) return false;
        configureCallAudioRoute();
        if (audioManager == null) return false;
        // A user-selected route must win over the delayed OEM/WebRTC
        // earpiece enforcement scheduled when the call first connects.
        audioRouteHandler.removeCallbacks(enforceConnectedAudioRoute);
        if ("bluetooth".equals(route) && !hasBluetoothPermission()) {
            runOnUiThread(this::requestBluetoothPermission);
            return false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                boolean wanted = "speaker".equals(route) ? device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                        : "phone".equals(route) ? device.getType() == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
                        : isBluetoothCallDevice(device);
                if (wanted) return audioManager.setCommunicationDevice(device);
            }
            return false;
        }
        if ("bluetooth".equals(route)) {
            audioManager.setSpeakerphoneOn(false);
            audioManager.startBluetoothSco();
            audioManager.setBluetoothScoOn(true);
            return true;
        }
        audioManager.stopBluetoothSco();
        audioManager.setBluetoothScoOn(false);
        audioManager.setSpeakerphoneOn("speaker".equals(route));
        return true;
    }

    private void enforceAudioRouteAfterWebRtcConnects() {
        configureCallAudioRoute();
        audioRouteHandler.removeCallbacks(enforceConnectedAudioRoute);
        enforceConnectedAudioRoute.run();
        audioRouteHandler.postDelayed(enforceConnectedAudioRoute, 300);
        audioRouteHandler.postDelayed(enforceConnectedAudioRoute, 1_000);
    }

    @SuppressWarnings("deprecation")
    private void restoreAudioRoute() {
        audioRouteHandler.removeCallbacks(enforceConnectedAudioRoute);
        if (!audioRouteConfigured || audioManager == null) return;
        audioRouteConfigured = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (previousCommunicationDevice != null) {
                audioManager.setCommunicationDevice(previousCommunicationDevice);
            } else {
                audioManager.clearCommunicationDevice();
            }
        } else {
            // Release a Bluetooth headset if setCallAudioRoute("bluetooth") held it open.
            audioManager.stopBluetoothSco();
            audioManager.setBluetoothScoOn(false);
            audioManager.setSpeakerphoneOn(previousSpeakerphoneOn);
        }
        audioManager.setMode(previousAudioMode);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureExternalShare(intent);
        openVaultlixInvite(intent);
    }

    private void captureExternalShare(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;
        ArrayList<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                    : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) uris.add(uri);
        } else {
            ArrayList<Uri> received = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                    : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (received != null) uris.addAll(received);
        }
        ClipData clip = intent.getClipData();
        if (clip != null) for (int index = 0; index < clip.getItemCount() && uris.size() < 10; index++) {
            Uri uri = clip.getItemAt(index).getUri();
            if (uri != null && !uris.contains(uri)) uris.add(uri);
        }
        final String declaredMime = intent.getType();
        CharSequence sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        final String inlineCard = sharedText == null ? null : sharedText.toString();
        if (uris.isEmpty() && (inlineCard == null || !inlineCard.trim().startsWith("BEGIN:VCARD"))) {
            android.widget.Toast.makeText(this, "Choose a file or contact card to share with Vaultlix.", android.widget.Toast.LENGTH_LONG).show();
            return;
        }
        mediaCompressionExecutor.execute(() -> {
            JSONArray files = new JSONArray();
            int count = Math.min(10, uris.size());
            for (int index = 0; index < count; index++) {
                Uri uri = uris.get(index);
                try {
                    if (!"content".equalsIgnoreCase(uri.getScheme())) continue;
                    String mime = getContentResolver().getType(uri);
                    String name = sharedDisplayName(uri, index, mime != null ? mime : declaredMime);
                    mime = ExternalShareTypes.mime(mime, declaredMime, name);
                    if ("text/vcard".equals(mime) && !name.toLowerCase(Locale.ROOT).endsWith(".vcf")) name += ".vcf";
                    byte[] bytes = readSharedImage(uri, 100 * 1024 * 1024);
                    if (bytes == null || bytes.length == 0) continue;
                    JSONObject file = new JSONObject();
                    file.put("name", name);
                    file.put("mime", mime);
                    file.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                    files.put(file);
                } catch (Exception ignored) { }
            }
            if (uris.isEmpty() && inlineCard != null) {
                try {
                    byte[] bytes = inlineCard.getBytes(java.nio.charset.StandardCharsets.UTF_8);
                    if (bytes.length <= 100 * 1024 * 1024) files.put(new JSONObject()
                            .put("name", "Shared contact.vcf").put("mime", "text/vcard")
                            .put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP)));
                } catch (Exception ignored) { }
            }
            if (files.length() == 0) {
                runOnUiThread(() -> android.widget.Toast.makeText(this,
                        "Could not open the shared file. Files must be 100 MB or smaller.", android.widget.Toast.LENGTH_LONG).show());
                return;
            }
            pendingExternalShareJson = files.toString();
            runOnUiThread(() -> externalShareHandler.postDelayed(deliverPendingExternalShare, 350));
        });
        intent.setAction(null);
        intent.removeExtra(Intent.EXTRA_STREAM);
    }

    private byte[] readSharedImage(Uri uri, int maximumBytes) throws Exception {
        try (InputStream input = getContentResolver().openInputStream(uri);
             ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            if (input == null) return null;
            byte[] buffer = new byte[32 * 1024];
            int total = 0;
            int read;
            while ((read = input.read(buffer)) != -1) {
                total += read;
                if (total > maximumBytes) return null;
                output.write(buffer, 0, read);
            }
            return output.toByteArray();
        }
    }

    private String sharedDisplayName(Uri uri, int index, String mime) {
        String fallback = ExternalShareTypes.fallbackName(index, mime);
        try (android.database.Cursor cursor = getContentResolver().query(
                uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String value = cursor.getString(0);
                if (value != null && !value.trim().isEmpty()) return value.trim();
            }
        } catch (Exception ignored) { }
        return fallback;
    }

    private void deliverPendingExternalShare() {
        String payload = pendingExternalShareJson;
        if (payload == null || payload.isEmpty() || isFinishing() || isDestroyed()
                || getBridge() == null || getBridge().getWebView() == null) return;
        String current = getBridge().getWebView().getUrl();
        if (current == null || !current.startsWith("https://vaultlix.com/")) {
            externalShareHandler.postDelayed(deliverPendingExternalShare, 700);
            return;
        }
        String script = "window.vaultlixReceiveExternalShare&&window.vaultlixReceiveExternalShare(JSON.parse("
                + JSONObject.quote(payload) + "))";
        getBridge().getWebView().evaluateJavascript(script, result -> {
            if ("true".equals(result)) pendingExternalShareJson = null;
            else externalShareHandler.postDelayed(deliverPendingExternalShare, 700);
        });
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) schedulePendingNativeCallHistory(500);
        else nativeCallHistoryHandler.removeCallbacks(deliverPendingNativeCallHistory);
    }

    private void openVaultlixInvite(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;

        int notificationId = intent.getIntExtra(VaultlixMessagingService.EXTRA_CALL_NOTIFICATION_ID, Integer.MIN_VALUE);
        if (notificationId != Integer.MIN_VALUE) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) manager.cancel(notificationId);
            intent.removeExtra(VaultlixMessagingService.EXTRA_CALL_NOTIFICATION_ID);
        }

        Uri uri = intent.getData();
        if (uri == null) return;
        if ("vaultlix".equalsIgnoreCase(uri.getScheme()) && "connect".equalsIgnoreCase(uri.getHost())
                && uri.getPath() != null && uri.getPath().matches("/[2-9][0-9]{5,9}/?")) {
            uri = Uri.parse("https://vaultlix.com" + uri.getPath() + "?ref=qr");
        } else if ("vaultlix".equalsIgnoreCase(uri.getScheme()) && "recover".equalsIgnoreCase(uri.getHost())
                && uri.getPath() != null && uri.getPath().matches("/[2-9][0-9]{5,9}/?")
                && uri.getFragment() != null && uri.getFragment().matches("k=[A-Za-z0-9_-]{43}")) {
            String privateNumber = uri.getPath().replace("/", "");
            uri = Uri.parse("https://vaultlix.com/?recover=" + privateNumber + "#" + uri.getFragment());
        }
        if (!"https".equalsIgnoreCase(uri.getScheme())
                || !"vaultlix.com".equalsIgnoreCase(uri.getHost())
                || uri.getPath() == null || !isAllowedVaultlixPath(uri.getPath())) {
            return;
        }

        openNotificationTargetWithoutReload(uri);
    }

    /**
     * A message notification normally reaches an already-running WebView. Reloading the
     * hosted page just to pass ?room=... made the user see inbox -> startup cover -> inbox
     * -> conversation. Let the live client consume message/group targets in place. A cold
     * launch (or an older client without the handler) still uses the URL and follows the
     * normal authenticated restore path.
     */
    private void openNotificationTargetWithoutReload(Uri uri) {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        android.webkit.WebView webView = getBridge().getWebView();
        String path = uri.getPath();
        String roomCode = uri.getQueryParameter("room");
        String groupId = uri.getQueryParameter("group");
        boolean notificationTarget = "/".equals(path)
                && ((roomCode != null && !roomCode.isEmpty()) || (groupId != null && !groupId.isEmpty()));
        if (!notificationTarget) {
            webView.loadUrl(uri.toString());
            return;
        }

        String current = webView.getUrl();
        if (current == null || !current.startsWith("https://vaultlix.com/")) {
            webView.loadUrl(uri.toString());
            return;
        }

        String kind = roomCode != null && !roomCode.isEmpty() ? "room" : "group";
        String target = "room".equals(kind) ? roomCode : groupId;
        String script = "(function(){if(typeof window.vaultlixOpenNotificationTarget!=='function')return false;"
                + "window.vaultlixOpenNotificationTarget(" + JSONObject.quote(kind) + ","
                + JSONObject.quote(target) + ");return true;})()";
        webView.evaluateJavascript(script, result -> {
            // During a true cold launch the document may have a vaultlix.com URL before
            // its application script is ready. Preserve the URL fallback in that race.
            if (!"true".equals(result)) webView.loadUrl(uri.toString());
        });
    }

    private boolean isAllowedVaultlixPath(String path) {
        if (path == null || path.equals("/") || path.startsWith("/join/")
                || path.matches("/invite/[A-HJ-NP-Za-hj-np-z2-9]{6}/?")) return true;
        return path.matches("/[A-Za-z0-9][A-Za-z0-9._-]{2,30}[A-Za-z0-9]/?");
    }

    private void registerCaptureDetection() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && !screenCaptureRegistered) {
            screenCaptureCallback = () -> emitNativeCapture("screenshot", null);
            registerScreenCaptureCallback(getMainExecutor(), screenCaptureCallback);
            screenCaptureRegistered = true;
        }
        if (Build.VERSION.SDK_INT >= 35 && !screenRecordingRegistered) {
            screenRecordingCallback = state -> {
                boolean visible = state == WindowManager.SCREEN_RECORDING_STATE_VISIBLE;
                if (visible == screenRecordingVisible) return;
                screenRecordingVisible = visible;
                emitNativeCapture("screen-recording", visible);
            };
            WindowManager manager = getSystemService(WindowManager.class);
            if (manager != null) {
                int initialState = manager.addScreenRecordingCallback(getMainExecutor(), screenRecordingCallback);
                screenRecordingVisible = initialState == WindowManager.SCREEN_RECORDING_STATE_VISIBLE;
                screenRecordingRegistered = true;
            }
        }
    }

    private void unregisterCaptureDetection() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && screenCaptureRegistered) {
            unregisterScreenCaptureCallback(screenCaptureCallback);
            screenCaptureRegistered = false;
        }
        if (Build.VERSION.SDK_INT >= 35 && screenRecordingRegistered) {
            WindowManager manager = getSystemService(WindowManager.class);
            if (manager != null) manager.removeScreenRecordingCallback(screenRecordingCallback);
            screenRecordingRegistered = false;
            screenRecordingVisible = false;
        }
    }

    private void emitNativeCapture(String type, Boolean active) {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        JSONObject detail = new JSONObject();
        try {
            detail.put("type", type);
            if (active != null) detail.put("active", active);
        } catch (Exception ignored) {
            return;
        }
        String script = "window.dispatchEvent(new CustomEvent('vaultlix:native-capture',{detail:"
                + detail + "}));";
        runOnUiThread(() -> getBridge().getWebView().evaluateJavascript(script, null));
    }

    private boolean hasOnDeviceSpeechRecognition() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && SpeechRecognizer.isOnDeviceRecognitionAvailable(this);
    }

    private void emitSpeechToText(String state, String text, String error, boolean onDevice) {
        if (isFinishing() || isDestroyed() || getBridge() == null || getBridge().getWebView() == null) return;
        String current = getBridge().getWebView().getUrl();
        if (current == null || !current.startsWith("https://vaultlix.com/")) return;
        String detail = "{state:" + JSONObject.quote(state)
                + ",text:" + JSONObject.quote(text == null ? "" : text)
                + ",error:" + JSONObject.quote(error == null ? "" : error)
                + ",onDevice:" + onDevice + "}";
        getBridge().getWebView().evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('vaultlix:speech-to-text',{detail:" + detail + "}));",
                null
        );
    }

    private String firstSpeechResult(Bundle results) {
        if (results == null) return "";
        ArrayList<String> choices = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return choices == null || choices.isEmpty() ? "" : choices.get(0);
    }

    private void startNativeSpeechToText(String localeTag) {
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            emitSpeechToText("error", "", "Voice typing is not available on this device.", false);
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingSpeechLocale = localeTag;
            requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, SPEECH_TO_TEXT_PERMISSION_REQUEST);
            return;
        }
        cancelNativeSpeechToText(false);
        if (speechRecognizer != null) speechRecognizer.destroy();
        final boolean onDevice = hasOnDeviceSpeechRecognition();
        try {
            speechRecognizer = onDevice
                    ? SpeechRecognizer.createOnDeviceSpeechRecognizer(this)
                    : SpeechRecognizer.createSpeechRecognizer(this);
        } catch (RuntimeException unavailable) {
            speechRecognizer = null;
            emitSpeechToText("error", "", "Voice typing could not start on this device.", onDevice);
            return;
        }
        speechRecognizer.setRecognitionListener(new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) { emitSpeechToText("listening", "", "", onDevice); }
            @Override public void onBeginningOfSpeech() { }
            @Override public void onRmsChanged(float rmsdB) { }
            @Override public void onBufferReceived(byte[] buffer) { }
            @Override public void onEndOfSpeech() { emitSpeechToText("processing", "", "", onDevice); }
            @Override public void onError(int error) {
                String message = error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                        ? "No speech was recognized. Please try again."
                        : error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS
                        ? "Microphone permission is required for voice typing."
                        : "Voice typing stopped. Please try again.";
                emitSpeechToText("error", "", message, onDevice);
            }
            @Override public void onResults(Bundle results) {
                emitSpeechToText("final", firstSpeechResult(results), "", onDevice);
            }
            @Override public void onPartialResults(Bundle partialResults) {
                String text = firstSpeechResult(partialResults);
                if (!text.isEmpty()) emitSpeechToText("partial", text, "", onDevice);
            }
            @Override public void onEvent(int eventType, Bundle params) { }
        });
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, onDevice);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 10000L);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 10000L);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING,
                    RecognizerIntent.FORMATTING_OPTIMIZE_LATENCY);
        }
        String requestedLocale = localeTag == null ? "" : localeTag.trim();
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE,
                requestedLocale.isEmpty() ? Locale.getDefault().toLanguageTag() : requestedLocale);
        speechRecognizer.startListening(intent);
    }

    private void cancelNativeSpeechToText(boolean notifyPage) {
        if (speechRecognizer == null) return;
        try { speechRecognizer.cancel(); } catch (RuntimeException ignored) { }
        if (notifyPage) emitSpeechToText("cancelled", "", "", hasOnDeviceSpeechRecognition());
    }

    private void emitVoiceTranscript(String requestId, String state, String text, String error, boolean onDevice, int code) {
        if (isFinishing() || isDestroyed() || getBridge() == null || getBridge().getWebView() == null) return;
        String current = getBridge().getWebView().getUrl();
        if (current == null || !current.startsWith("https://vaultlix.com/")) return;
        String detail = "{requestId:" + JSONObject.quote(requestId)
                + ",state:" + JSONObject.quote(state)
                + ",text:" + JSONObject.quote(text == null ? "" : text)
                + ",error:" + JSONObject.quote(error == null ? "" : error)
                + ",code:" + code
                + ",onDevice:" + onDevice + "}";
        getBridge().getWebView().evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('vaultlix:voice-transcript',{detail:" + detail + "}));", null);
    }

    private void releaseVoiceTranscriptRecognizer() {
        if (voiceTranscriptRecognizer != null) {
            SpeechRecognizer old = voiceTranscriptRecognizer;
            voiceTranscriptRecognizer = null;
            try { old.destroy(); } catch (RuntimeException ignored) { }
        }
        if (voiceTranscriptAudio != null) {
            try { voiceTranscriptAudio.close(); } catch (Exception ignored) { }
            voiceTranscriptAudio = null;
        }
    }

    private void clearVoiceTranscript() {
        releaseVoiceTranscriptRecognizer();
        if (voiceTranscriptFile != null) {
            //noinspection ResultOfMethodCallIgnored
            voiceTranscriptFile.delete();
            voiceTranscriptFile = null;
        }
    }

    private void beginVoiceTranscript(String requestId, File pcmFile, String localeTag) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !SpeechRecognizer.isRecognitionAvailable(this)) {
            //noinspection ResultOfMethodCallIgnored
            pcmFile.delete();
            emitVoiceTranscript(requestId, "error", "", "Transcription is not available on this device.", false, 0);
            return;
        }
        clearVoiceTranscript();
        voiceTranscriptFile = pcmFile;
        String requested = localeTag == null ? "" : localeTag.trim();
        if (requested.isEmpty()) requested = Locale.getDefault().toLanguageTag();
        // Attempt 0: the on-device recognizer in the person's own language.
        runVoiceTranscriptAttempt(requestId, requested, hasOnDeviceSpeechRecognition(), 0);
    }

    // One recognition pass over the saved PCM. A failed pass is retried (language fallback, then the
    // system recognizer) before the person is told anything, and the real error code is always reported.
    private void runVoiceTranscriptAttempt(String requestId, String locale, boolean onDevice, int attempt) {
        if (voiceTranscriptFile == null) return;
        releaseVoiceTranscriptRecognizer();
        try {
            voiceTranscriptRecognizer = onDevice
                    ? SpeechRecognizer.createOnDeviceSpeechRecognizer(this)
                    : SpeechRecognizer.createSpeechRecognizer(this);
            voiceTranscriptAudio = ParcelFileDescriptor.open(voiceTranscriptFile, ParcelFileDescriptor.MODE_READ_ONLY);
        } catch (Exception unavailable) {
            clearVoiceTranscript();
            emitVoiceTranscript(requestId, "error", "", "Transcript could not be started.", onDevice, 0);
            return;
        }
        final SpeechRecognizer attemptRecognizer = voiceTranscriptRecognizer;
        attemptRecognizer.setRecognitionListener(new RecognitionListener() {
            private final ArrayList<String> transcriptSegments = new ArrayList<>();
            private final AtomicBoolean completed = new AtomicBoolean(false);

            private String collectedTranscript(Bundle results) {
                String result = firstSpeechResult(results).trim();
                if (!result.isEmpty()) return result;
                return String.join(" ", transcriptSegments).trim();
            }

            private void finishTranscript(String text) {
                if (!completed.compareAndSet(false, true)) return;
                emitVoiceTranscript(requestId, "final", text, "", onDevice, 0);
                clearVoiceTranscript();
            }

            private void failOrRetry(int error) {
                if (!completed.compareAndSet(false, true)) return;
                boolean languageProblem = error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED
                        || error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE;
                if (attempt == 0 && languageProblem && !"en-US".equalsIgnoreCase(locale)) {
                    runVoiceTranscriptAttempt(requestId, "en-US", onDevice, 1);
                    return;
                }
                // Some vendor on-device recognizers advertise support but ignore EXTRA_AUDIO_SOURCE,
                // open the microphone instead, and return NO_MATCH for a perfectly valid saved note.
                // Retry every on-device failure through the system recognizer, including NO_MATCH and
                // SPEECH_TIMEOUT. Only report "no speech" after the supplied audio has failed there too.
                if (onDevice && attempt < 2) {
                    runVoiceTranscriptAttempt(requestId, locale, false, attempt + 2);
                    return;
                }
                emitVoiceTranscript(requestId, "error", "", voiceTranscriptErrorMessage(error), onDevice, error);
                clearVoiceTranscript();
            }

            @Override public void onReadyForSpeech(Bundle params) { }
            @Override public void onBeginningOfSpeech() { }
            @Override public void onRmsChanged(float rmsdB) { }
            @Override public void onBufferReceived(byte[] buffer) { }
            @Override public void onEndOfSpeech() { }
            @Override public void onError(int error) {
                if (attemptRecognizer != voiceTranscriptRecognizer) return; // a superseded pass
                String transcript = String.join(" ", transcriptSegments).trim();
                if (!transcript.isEmpty()) finishTranscript(transcript);
                else failOrRetry(error);
            }
            @Override public void onResults(Bundle results) {
                if (attemptRecognizer != voiceTranscriptRecognizer) return;
                String transcript = collectedTranscript(results);
                if (!transcript.isEmpty()) finishTranscript(transcript);
                else failOrRetry(SpeechRecognizer.ERROR_NO_MATCH);
            }
            @Override public void onPartialResults(Bundle partialResults) { }
            @Override public void onSegmentResults(Bundle segmentResults) {
                if (attemptRecognizer != voiceTranscriptRecognizer || completed.get()) return;
                String segment = firstSpeechResult(segmentResults).trim();
                if (!segment.isEmpty()
                        && (transcriptSegments.isEmpty()
                        || !segment.equals(transcriptSegments.get(transcriptSegments.size() - 1)))) {
                    transcriptSegments.add(segment);
                }
            }
            @Override public void onEndOfSegmentedSession() {
                if (attemptRecognizer != voiceTranscriptRecognizer || completed.get()) return;
                String transcript = String.join(" ", transcriptSegments).trim();
                if (!transcript.isEmpty()) finishTranscript(transcript);
                else failOrRetry(SpeechRecognizer.ERROR_NO_MATCH);
            }
            @Override public void onEvent(int eventType, Bundle params) { }
        });
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false);
        intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, onDevice);
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, voiceTranscriptAudio);
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1);
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, 16000);
        intent.putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE);
        intent.putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale);
        attemptRecognizer.startListening(intent);
    }

    private String voiceTranscriptErrorMessage(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                return "No speech could be recognized.";
            case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED:
            case SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE:
                return "Transcripts aren't available in this language on this device.";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
            case SpeechRecognizer.ERROR_SERVER:
            case SpeechRecognizer.ERROR_SERVER_DISCONNECTED:
                return "Transcript needs the speech language pack. Check your connection and try again.";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                return "The speech recognizer is busy. Try again in a moment.";
            default:
                return "Transcript failed (code " + error + ").";
        }
    }

    private String pendingNexaVoice;
    private void handleNexaVoice(String payload) {
        try {
            if (payload == null || payload.length() > 18000) return;
            String host = android.net.Uri.parse(getBridge().getWebView().getUrl()).getHost();
            if (!java.util.Arrays.asList("vaultlix.com", "www.vaultlix.com", "valuted.in", "www.valuted.in").contains(host)) return;
            JSONObject data = new JSONObject(payload);
            if ("start".equals(data.optString("action"))) {
                if (!appInForeground) { emitNexaVoiceError(payload); return; }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    pendingNexaVoice = payload;
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 7410);
                    return;
                }
            } else if ("end".equals(data.optString("action"))) pendingNexaVoice = null;
            NexaVoiceService.command(this, data);
        } catch (Exception ignored) { emitNexaVoiceError(payload); }
    }
    private void emitNexaVoiceError(String payload) {
        try {
            JSONObject event = new JSONObject().put("id", new JSONObject(payload).optString("id")).put("state", "error");
            deliverNexaVoiceEvent(event);
        } catch (Exception ignored) {}
    }
    private void deliverNexaVoiceEvent(JSONObject event) {
        runOnUiThread(() -> {
            if (!isFinishing() && !isDestroyed()) getBridge().getWebView().evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('vaultlix:nexa-voice',{detail:" + event.toString() + "}));", null);
        });
    }

    private final class AndroidCallBridge {
        @JavascriptInterface public boolean supportsNativeNexaVoice() { return true; }
        @JavascriptInterface public void nexaVoice(String payload) {
            runOnUiThread(() -> handleNexaVoice(payload));
        }

        // Capability reported with the FCM token. The server keeps the
        // legacy Firebase-rendered announcement path for older store builds.
        @JavascriptInterface
        public int announcementPushVersion() { return 1; }

        @JavascriptInterface
        public void hideLaunchCover() {
            runOnUiThread(MainActivity.this::hideLaunchCover);
        }

        // The six-character invite code carried through the Play Store install, or "".
        @JavascriptInterface
        public String pendingInstallInvite() { return InstallInvite.pendingCode(MainActivity.this); }

        // Whether Google Play has answered yet (the answer can take a moment on first launch).
        @JavascriptInterface
        public boolean installInviteChecked() { return InstallInvite.checked(MainActivity.this); }

        @JavascriptInterface
        public void clearInstallInvite() { InstallInvite.clear(MainActivity.this); }

        @JavascriptInterface
        public boolean supportsNativeSpeechToText() {
            return SpeechRecognizer.isRecognitionAvailable(MainActivity.this);
        }

        @JavascriptInterface
        public boolean supportsVoiceNoteTranscription() {
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    && SpeechRecognizer.isRecognitionAvailable(MainActivity.this);
        }

        @JavascriptInterface
        public void startSpeechToText(String localeTag) {
            runOnUiThread(() -> startNativeSpeechToText(localeTag));
        }

        @JavascriptInterface
        public void stopSpeechToText() {
            runOnUiThread(() -> {
                if (speechRecognizer != null) speechRecognizer.stopListening();
            });
        }

        @JavascriptInterface
        public void cancelSpeechToText() {
            runOnUiThread(() -> cancelNativeSpeechToText(true));
        }

        @JavascriptInterface
        public void transcribeVoiceNote(String requestId, String pcmBase64, String localeTag) {
            if (requestId == null || !requestId.matches("[A-Za-z0-9-]{1,80}")
                    || pcmBase64 == null || pcmBase64.length() > 20_000_000) return;
            mediaCacheCleanupExecutor.execute(() -> {
                File pcmFile = null;
                try {
                    byte[] pcm = Base64.decode(pcmBase64, Base64.DEFAULT);
                    if (pcm.length == 0) throw new IllegalArgumentException("empty audio");
                    pcmFile = File.createTempFile("vaultlix-transcript-", ".pcm", getCacheDir());
                    try (FileOutputStream output = new FileOutputStream(pcmFile)) { output.write(pcm); }
                    File ready = pcmFile;
                    runOnUiThread(() -> beginVoiceTranscript(requestId, ready, localeTag));
                } catch (Exception error) {
                    if (pcmFile != null) { //noinspection ResultOfMethodCallIgnored
                        pcmFile.delete();
                    }
                    runOnUiThread(() -> emitVoiceTranscript(requestId, "error", "", "Transcript could not be created.", false, 0));
                }
            });
        }

        // A source video is streamed here from the web side in bounded
        // chunks (see beginVideoCompression/appendVideoCompressionChunk)
        // rather than arriving as one base64 data: URL — that used to mean a
        // 150MB video would become a ~200MB JS string AND a ~200MB decoded byte
        // array held for the whole compression, a real source of the
        // WebView memory spikes/freezes this chunked handoff exists to
        // avoid. Every access to this map, and to the FileOutputStream it
        // holds, happens only on mediaCompressionExecutor (a single-thread
        // executor) — that serialization is what makes a plain HashMap safe
        // here despite being touched from both the JS bridge thread-hop and
        // the export callback.
        private final java.util.Map<String, ChunkedVideoUpload> chunkedVideoUploads = new java.util.HashMap<>();
        private static final int MAX_CHUNKED_VIDEO_SOURCE_BYTES = 150 * 1024 * 1024;
        private static final int MAX_COMPRESSED_VIDEO_BYTES = 100 * 1024 * 1024;
        // 720p first; if that still doesn't fit under the 100MB ceiling, one
        // more attempt at a visibly lower resolution/bitrate rather than
        // giving up outright — never falling back to the untouched original
        // is only safe because this retry exists.
        private static final int[] VIDEO_COMPRESSION_TIER_HEIGHTS = { 720, 480 };
        private static final int[] VIDEO_COMPRESSION_TIER_BITRATES = { 2_500_000, 1_200_000 };

        private static final class ChunkedVideoUpload {
            final File file;
            final FileOutputStream output;
            final int expectedTotalBytes;
            int writtenBytes;
            ChunkedVideoUpload(File file, FileOutputStream output, int expectedTotalBytes) {
                this.file = file; this.output = output; this.expectedTotalBytes = expectedTotalBytes; this.writtenBytes = 0;
            }
        }

        @JavascriptInterface
        public boolean supportsChunkedVideoCompression() { return true; }

        private void emitVideoCompression(String requestId, byte[] output) {
            emitVideoCompression(requestId, output, null);
        }

        private void emitVideoCompression(String requestId, byte[] output, String thumbnail) {
            mediaCompressionExecutor.execute(() -> {
                String detail = "{requestId:" + JSONObject.quote(requestId) + ",ok:" + (output != null);
                if (output != null) {
                    detail += ",mime:'video/mp4',base64:" + JSONObject.quote(Base64.encodeToString(output, Base64.NO_WRAP));
                    if (thumbnail != null) detail += ",videoThumb:" + JSONObject.quote(thumbnail);
                }
                detail += "}";
                String script = "window.dispatchEvent(new CustomEvent('vaultlix:video-compression-result',{detail:" + detail + "}));";
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    String current = getBridge().getWebView().getUrl();
                    if (current == null || !current.startsWith("https://vaultlix.com/")) return;
                    getBridge().getWebView().evaluateJavascript(script, null);
                });
            });
        }

        @JavascriptInterface
        public boolean beginVideoCompression(String requestId, String filename, int totalBytes, String mime) {
            if (requestId == null || requestId.isEmpty() || requestId.length() > 80
                    || totalBytes <= 0 || totalBytes > MAX_CHUNKED_VIDEO_SOURCE_BYTES) return false;
            try {
                mediaCompressionExecutor.execute(() -> {
                    if (chunkedVideoUploads.containsKey(requestId)) return;
                    try {
                        File directory = new File(getCacheDir(), "media-compression");
                        if (!directory.exists() && !directory.mkdirs()) return;
                        String extension = "mp4";
                        String candidate = filename == null ? "" : filename.toLowerCase(java.util.Locale.ROOT);
                        int dot = candidate.lastIndexOf('.');
                        if (dot >= 0) {
                            String requestedExtension = candidate.substring(dot + 1);
                            if (requestedExtension.matches("mp4|mov|m4v|3gp|mkv|webm")) extension = requestedExtension;
                        }
                        File file = new File(directory, "input-" + System.nanoTime() + "." + extension);
                        FileOutputStream output = new FileOutputStream(file, false);
                        chunkedVideoUploads.put(requestId, new ChunkedVideoUpload(file, output, totalBytes));
                    } catch (Exception ignored) { }
                });
                return true;
            } catch (RejectedExecutionException unavailable) { return false; }
        }

        @JavascriptInterface
        public boolean appendVideoCompressionChunk(String requestId, String chunkBase64) {
            if (requestId == null || chunkBase64 == null) return false;
            try {
                mediaCompressionExecutor.execute(() -> {
                    ChunkedVideoUpload upload = chunkedVideoUploads.get(requestId);
                    if (upload == null) return;
                    try {
                        byte[] data = Base64.decode(chunkBase64, Base64.DEFAULT);
                        // A chunk that fails to decode, or would overrun the
                        // size this upload was opened for, means the two
                        // sides disagree about what is being sent — abandon
                        // it rather than write something a later finish call
                        // could mistake for a complete, trustworthy file.
                        if (data.length == 0 || upload.writtenBytes + data.length > upload.expectedTotalBytes) {
                            abandonChunkedUpload(requestId);
                            emitVideoCompression(requestId, null);
                            return;
                        }
                        upload.output.write(data);
                        upload.writtenBytes += data.length;
                    } catch (Exception ignored) {
                        abandonChunkedUpload(requestId);
                        emitVideoCompression(requestId, null);
                    }
                });
                return true;
            } catch (RejectedExecutionException unavailable) { return false; }
        }

        @JavascriptInterface
        public void cancelVideoCompression(String requestId) {
            if (requestId == null) return;
            try { mediaCompressionExecutor.execute(() -> abandonChunkedUpload(requestId)); }
            catch (RejectedExecutionException ignored) { }
        }

        // Must only ever be called while already running on mediaCompressionExecutor.
        private void abandonChunkedUpload(String requestId) {
            ChunkedVideoUpload upload = chunkedVideoUploads.remove(requestId);
            if (upload == null) return;
            try { upload.output.close(); } catch (Exception ignored) { }
            upload.file.delete();
        }

        @UnstableApi
        @JavascriptInterface
        public void finishVideoCompression(String requestId) {
            if (requestId == null) return;
            try {
                mediaCompressionExecutor.execute(() -> {
                    ChunkedVideoUpload upload = chunkedVideoUploads.remove(requestId);
                    if (upload == null) return;
                    try { upload.output.close(); } catch (Exception ignored) { }
                    int originalSize = upload.writtenBytes;
                    File outputFile = new File(upload.file.getParentFile(), "output-" + System.nanoTime() + ".mp4");
                    runOnUiThread(() -> startVideoCompression(requestId, upload.file, outputFile, originalSize, 0));
                });
            } catch (RejectedExecutionException ignored) { }
        }

        @UnstableApi
        private void retryOrFailVideoCompression(String requestId, File inputFile, File outputFile, int originalSize, int tier) {
            outputFile.delete();
            int nextTier = tier + 1;
            if (nextTier >= VIDEO_COMPRESSION_TIER_HEIGHTS.length) {
                inputFile.delete();
                emitVideoCompression(requestId, null);
                return;
            }
            File nextOutput = new File(inputFile.getParentFile(), "output-" + System.nanoTime() + ".mp4");
            runOnUiThread(() -> startVideoCompression(requestId, inputFile, nextOutput, originalSize, nextTier));
        }

        @UnstableApi
        private void startVideoCompression(String requestId, File inputFile, File outputFile, int originalSize, int tier) {
            try {
                VideoEncoderSettings encoderSettings = new VideoEncoderSettings.Builder()
                        .setBitrate(VIDEO_COMPRESSION_TIER_BITRATES[tier])
                        .build();
                DefaultEncoderFactory encoderFactory = new DefaultEncoderFactory.Builder(MainActivity.this)
                        .setRequestedVideoEncoderSettings(encoderSettings)
                        .build();
                EditedMediaItem item = new EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(inputFile)))
                        .setEffects(new Effects(
                                Collections.emptyList(),
                                Collections.singletonList(Presentation.createForHeight(VIDEO_COMPRESSION_TIER_HEIGHTS[tier]))))
                        .build();
                Transformer transformer = new Transformer.Builder(MainActivity.this)
                        .setAudioMimeType(MimeTypes.AUDIO_AAC)
                        .setVideoMimeType(MimeTypes.VIDEO_H264)
                        .setEncoderFactory(encoderFactory)
                        .addListener(new Transformer.Listener() {
                            @Override public void onCompleted(Composition composition, ExportResult result) {
                                mediaCompressionExecutor.execute(() -> {
                                    try (FileInputStream input = new FileInputStream(outputFile)) {
                                        byte[] bytes = input.readAllBytes();
                                        if (bytes.length > 0 && bytes.length < originalSize && bytes.length <= MAX_COMPRESSED_VIDEO_BYTES) {
                                            String thumbnail = null;
                                            try (android.media.MediaMetadataRetriever retriever = new android.media.MediaMetadataRetriever()) {
                                                retriever.setDataSource(outputFile.getAbsolutePath());
                                                android.graphics.Bitmap frame = retriever.getScaledFrameAtTime(300_000,
                                                        android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 480, 480);
                                                if (frame != null) {
                                                    try (ByteArrayOutputStream poster = new ByteArrayOutputStream()) {
                                                        frame.compress(android.graphics.Bitmap.CompressFormat.JPEG, 75, poster);
                                                        thumbnail = Base64.encodeToString(poster.toByteArray(), Base64.NO_WRAP);
                                                    } finally { frame.recycle(); }
                                                }
                                            } catch (Exception ignored) {}
                                            inputFile.delete(); outputFile.delete();
                                            emitVideoCompression(requestId, bytes, thumbnail);
                                        } else {
                                            retryOrFailVideoCompression(requestId, inputFile, outputFile, originalSize, tier);
                                        }
                                    } catch (Exception ignored) {
                                        retryOrFailVideoCompression(requestId, inputFile, outputFile, originalSize, tier);
                                    }
                                });
                            }
                            @Override public void onError(Composition composition, ExportResult result, ExportException exception) {
                                retryOrFailVideoCompression(requestId, inputFile, outputFile, originalSize, tier);
                            }
                        })
                        .build();
                transformer.start(item, outputFile.getAbsolutePath());
            } catch (Exception ignored) {
                retryOrFailVideoCompression(requestId, inputFile, outputFile, originalSize, tier);
            }
        }

        @JavascriptInterface
        public double statusBarInsetCssPx() {
            WindowInsets insets = getWindow().getDecorView().getRootWindowInsets();
            if (insets == null) return 0;
            int insetPx;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                insetPx = insets.getInsets(WindowInsets.Type.statusBars()
                        | WindowInsets.Type.displayCutout()).top;
            } else {
                insetPx = insets.getStableInsetTop();
            }
            return insetPx / getResources().getDisplayMetrics().density;
        }

        @JavascriptInterface
        public double navigationBarInsetCssPx() {
            WindowInsets insets = getWindow().getDecorView().getRootWindowInsets();
            if (insets == null) return 0;
            int insetPx;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                int visibleInset = insets.getInsets(WindowInsets.Type.navigationBars()).bottom;
                int stableInset = insets.getInsetsIgnoringVisibility(WindowInsets.Type.navigationBars()).bottom;
                // A few OEM WebViews (notably Vivo/Funtouch OS) report a zero
                // navigationBars inset while their transparent three-button
                // control strip is still tappable over the app. Android's
                // tappable-element inset describes that occupied strip more
                // reliably, while remaining small/zero for gesture navigation.
                int tappableInset = insets.getInsets(WindowInsets.Type.tappableElement()).bottom;
                insetPx = Math.max(Math.max(visibleInset, stableInset), tappableInset);
            } else {
                insetPx = insets.getStableInsetBottom();
            }
            return insetPx / getResources().getDisplayMetrics().density;
        }

        @JavascriptInterface
        public double keyboardInsetCssPx() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return 0;
            WindowInsets insets = getWindow().getDecorView().getRootWindowInsets();
            if (insets == null) return 0;
            int insetPx = insets.getInsets(WindowInsets.Type.ime()).bottom;
            return insetPx / getResources().getDisplayMetrics().density;
        }

        @JavascriptInterface
        public void shareText(String text) {
            if (text == null || text.trim().isEmpty()) return;
            runOnUiThread(() -> {
                Intent sendIntent = new Intent(Intent.ACTION_SEND);
                sendIntent.setType("text/plain");
                sendIntent.putExtra(Intent.EXTRA_TEXT, text);
                startActivity(Intent.createChooser(sendIntent, "Share Vaultlix invite"));
            });
        }

    @JavascriptInterface
    public void authenticateSensitiveAction(String reason) {
        runOnUiThread(() -> {
                emitDeviceAuthenticationPending();
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
                    emitDeviceAuthentication(false, false);
                    return;
                }
                try {
                    BiometricPrompt prompt = new BiometricPrompt.Builder(MainActivity.this)
                            .setTitle("Confirm it’s you")
                            .setSubtitle(reason == null || reason.trim().isEmpty()
                                    ? "Open your Vaultlix recovery code" : reason)
                            .setNegativeButton("Cancel", getMainExecutor(), (dialog, which) ->
                                    emitDeviceAuthentication(false, true))
                            .build();
                    prompt.authenticate(new CancellationSignal(), getMainExecutor(),
                            new BiometricPrompt.AuthenticationCallback() {
                                @Override
                                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                                    emitDeviceAuthentication(true, true);
                                }

                                @Override
                                public void onAuthenticationError(int errorCode, CharSequence errString) {
                                    boolean unavailable = errorCode == BiometricPrompt.BIOMETRIC_ERROR_HW_NOT_PRESENT
                                            || errorCode == BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS
                                            || errorCode == BiometricPrompt.BIOMETRIC_ERROR_HW_UNAVAILABLE;
                                    emitDeviceAuthentication(false, !unavailable);
                                }

                                @Override
                                public void onAuthenticationFailed() {
                                    // The platform keeps the prompt open so the user can try again.
                                }
                            });
                } catch (RuntimeException unavailable) {
                    emitDeviceAuthentication(false, false);
                }
            });
        }

        @JavascriptInterface
        public boolean prepareShareImage(String dataUrl) {
            preparedNumberCardLink = null;
            preparedNumberCardText = null;
            if (dataUrl == null || !dataUrl.startsWith("data:image/png;base64,") || dataUrl.length() > 12_000_000) return false;
            try {
                int comma = dataUrl.indexOf(',');
                byte[] png = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT);
                if (png.length == 0 || png.length > 8_000_000) return false;
                File directory = new File(getCacheDir(), "shared");
                if (!directory.exists() && !directory.mkdirs()) return false;
                File card = new File(directory, "vaultlix-private-number.png");
                try (FileOutputStream output = new FileOutputStream(card, false)) { output.write(png); }
                preparedNumberCardUri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", card);
                return true;
            } catch (Exception ignored) { return false; }
        }

        @JavascriptInterface
        public boolean prepareShareImageWithLink(String dataUrl, String shareUrl) {
            boolean prepared = prepareShareImage(dataUrl);
            if (!prepared) return false;
            preparedNumberCardLink = validNumberCardShareUrl(shareUrl);
            return true;
        }

        @JavascriptInterface
        public boolean prepareShareImageWithText(String dataUrl, String shareUrl, String shareText) {
            boolean prepared = prepareShareImageWithLink(dataUrl, shareUrl);
            if (!prepared || preparedNumberCardLink == null) return false;
            preparedNumberCardText = validNumberCardShareText(shareText, preparedNumberCardLink);
            return preparedNumberCardText != null;
        }

        private String validNumberCardShareText(String shareText, String shareUrl) {
            if (shareText == null || shareUrl == null) return null;
            String value = shareText.trim();
            if (value.isEmpty() || value.length() > 500 || !value.contains(shareUrl)) return null;
            return value;
        }

        private String validNumberCardShareUrl(String shareUrl) {
            if (shareUrl == null) return null;
            try {
                Uri uri = Uri.parse(shareUrl);
                String path = uri.getPath();
                if (!"https".equalsIgnoreCase(uri.getScheme())
                        || !"vaultlix.com".equalsIgnoreCase(uri.getHost())
                        || path == null
                        || (!path.matches("/[2-9][0-9]{5,9}")
                            && !path.matches("/invite/[A-HJ-NP-Z2-9]{6}"))) return null;
                return uri.toString();
            } catch (RuntimeException ignored) { return null; }
        }

        @JavascriptInterface
        public boolean sharePreparedImage() {
            Uri uri = preparedNumberCardUri;
            if (uri == null) return false;
            runOnUiThread(() -> {
                try {
                    Intent sendIntent = new Intent(Intent.ACTION_SEND);
                    sendIntent.setType("image/png");
                    sendIntent.putExtra(Intent.EXTRA_STREAM, uri);
                    String shareText = preparedNumberCardText != null ? preparedNumberCardText : preparedNumberCardLink;
                    if (shareText != null) sendIntent.putExtra(Intent.EXTRA_TEXT, shareText);
                    sendIntent.setClipData(ClipData.newRawUri("Vaultlix number card", uri));
                    sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivity(Intent.createChooser(sendIntent, "Share your Vaultlix number"));
                } catch (Exception ignored) {}
            });
            return true;
        }

        @JavascriptInterface
        public boolean shareImage(String dataUrl) {
            return prepareShareImage(dataUrl) && sharePreparedImage();
        }

        @JavascriptInterface
        public boolean shareImageWithLink(String dataUrl, String shareUrl) {
            return prepareShareImageWithLink(dataUrl, shareUrl) && sharePreparedImage();
        }

        @JavascriptInterface
        public boolean shareImageWithText(String dataUrl, String shareUrl, String shareText) {
            return prepareShareImageWithText(dataUrl, shareUrl, shareText) && sharePreparedImage();
        }

        @JavascriptInterface
        public boolean shareMedia(String dataUrl, String requestedName) {
            if (dataUrl == null || dataUrl.length() > 144_000_000) return false;
            int marker = dataUrl.indexOf(";base64,");
            if (!dataUrl.startsWith("data:") || marker < 6) return false;
            String mime = dataUrl.substring(5, marker);
            if (!mime.matches("[A-Za-z0-9][A-Za-z0-9.+-]*/[A-Za-z0-9][A-Za-z0-9.+;=_-]*")) return false;
            try {
                byte[] bytes = Base64.decode(dataUrl.substring(marker + 8), Base64.DEFAULT);
                if (bytes.length == 0 || bytes.length > 100 * 1024 * 1024) return false;
                String safeName = requestedName == null ? "vaultlix-file" : requestedName.replaceAll("[^A-Za-z0-9._ -]", "_");
                if (safeName.trim().isEmpty()) safeName = "vaultlix-file";
                File directory = new File(getCacheDir(), "shared-media");
                if (!directory.exists() && !directory.mkdirs()) return false;
                File outputFile = new File(directory, System.currentTimeMillis() + "-" + safeName);
                try (FileOutputStream output = new FileOutputStream(outputFile, false)) { output.write(bytes); }
                Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", outputFile);
                String finalMime = mime;
                runOnUiThread(() -> {
                    Intent sendIntent = new Intent(Intent.ACTION_SEND);
                    sendIntent.setType(finalMime);
                    sendIntent.putExtra(Intent.EXTRA_STREAM, uri);
                    sendIntent.setClipData(ClipData.newRawUri("Vaultlix attachment", uri));
                    sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivity(Intent.createChooser(sendIntent, "Save or share"));
                });
                scheduleGuaranteedMediaCacheCleanup();
                return true;
            } catch (Exception ignored) { return false; }
        }

        @JavascriptInterface
        public boolean saveMedia(String dataUrl, String requestedName) {
            if (dataUrl == null || dataUrl.length() > 144_000_000) return false;
            int marker = dataUrl.indexOf(";base64,");
            if (!dataUrl.startsWith("data:") || marker < 6) return false;
            String mime = dataUrl.substring(5, marker);
            if (!mime.matches("[A-Za-z0-9][A-Za-z0-9.+-]*/[A-Za-z0-9][A-Za-z0-9.+;=_-]*")) return false;
            try {
                byte[] bytes = Base64.decode(dataUrl.substring(marker + 8), Base64.DEFAULT);
                if (bytes.length == 0 || bytes.length > 100 * 1024 * 1024) return false;
                String safeName = requestedName == null ? "vaultlix-file" : requestedName.replaceAll("[^A-Za-z0-9._ -]", "_");
                if (safeName.trim().isEmpty()) safeName = "vaultlix-file";
                File directory = new File(getCacheDir(), "saved-media");
                if (!directory.exists() && !directory.mkdirs()) return false;
                File source = new File(directory, System.currentTimeMillis() + "-" + safeName);
                try (FileOutputStream output = new FileOutputStream(source, false)) { output.write(bytes); }
                pendingSaveMediaFile = source;
                String finalName = safeName;
                String finalMime = mime;
                runOnUiThread(() -> {
                    try {
                        Intent saveIntent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                        saveIntent.addCategory(Intent.CATEGORY_OPENABLE);
                        saveIntent.setType(finalMime);
                        saveIntent.putExtra(Intent.EXTRA_TITLE, finalName);
                        startActivityForResult(saveIntent, SAVE_MEDIA_REQUEST);
                    } catch (Exception ignored) {
                        if (pendingSaveMediaFile == source) pendingSaveMediaFile = null;
                        source.delete();
                    }
                });
                return true;
            } catch (Exception ignored) { return false; }
        }

        @JavascriptInterface
        public boolean addContact(String contactJson) {
            if (contactJson == null || contactJson.length() > 32000) return false;
            try {
                JSONObject contact = new JSONObject(contactJson);
                Intent insert = new Intent(Intent.ACTION_INSERT);
                insert.setType(ContactsContract.Contacts.CONTENT_TYPE);
                insert.putExtra(ContactsContract.Intents.Insert.NAME, contact.optString("name", "Shared contact"));
                insert.putExtra(ContactsContract.Intents.Insert.COMPANY, contact.optString("company", ""));
                java.util.ArrayList<ContentValues> rows = new java.util.ArrayList<>();
                JSONArray phones = contact.optJSONArray("phones");
                for (int i = 0; phones != null && i < Math.min(phones.length(), 20); i++) {
                    ContentValues row = new ContentValues();
                    row.put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE);
                    row.put(ContactsContract.CommonDataKinds.Phone.NUMBER, phones.optString(i));
                    row.put(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.TYPE_MAIN);
                    rows.add(row);
                }
                JSONArray emails = contact.optJSONArray("emails");
                for (int i = 0; emails != null && i < Math.min(emails.length(), 20); i++) {
                    ContentValues row = new ContentValues();
                    row.put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE);
                    row.put(ContactsContract.CommonDataKinds.Email.ADDRESS, emails.optString(i));
                    row.put(ContactsContract.CommonDataKinds.Email.TYPE, ContactsContract.CommonDataKinds.Email.TYPE_OTHER);
                    rows.add(row);
                }
                insert.putParcelableArrayListExtra(ContactsContract.Intents.Insert.DATA, rows);
                runOnUiThread(() -> {
                    try { startActivity(insert); }
                    catch (Exception ignored) {
                        android.widget.Toast.makeText(MainActivity.this, "No contact editor is available.", android.widget.Toast.LENGTH_LONG).show();
                    }
                });
                return true;
            } catch (Exception ignored) { return false; }
        }

        @JavascriptInterface
        public boolean openMedia(String dataUrl, String requestedName) {
            if (dataUrl == null || dataUrl.length() > 144_000_000) return false;
            int marker = dataUrl.indexOf(";base64,");
            if (!dataUrl.startsWith("data:") || marker < 6) return false;
            String mime = dataUrl.substring(5, marker);
            if (!mime.matches("[A-Za-z0-9][A-Za-z0-9.+-]*/[A-Za-z0-9][A-Za-z0-9.+;=_-]*")) return false;
            try {
                byte[] bytes = Base64.decode(dataUrl.substring(marker + 8), Base64.DEFAULT);
                if (bytes.length == 0 || bytes.length > 100 * 1024 * 1024) return false;
                String safeName = requestedName == null ? "vaultlix-file" : requestedName.replaceAll("[^A-Za-z0-9._ -]", "_");
                if (safeName.trim().isEmpty()) safeName = "vaultlix-file";
                File directory = new File(getCacheDir(), "open-media");
                if (!directory.exists() && !directory.mkdirs()) return false;
                File source = new File(directory, System.currentTimeMillis() + "-" + safeName);
                try (FileOutputStream output = new FileOutputStream(source, false)) { output.write(bytes); }
                Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", source);
                String finalMime = mime;
                runOnUiThread(() -> {
                    try {
                        Intent openIntent = new Intent(Intent.ACTION_VIEW);
                        openIntent.setDataAndType(uri, finalMime);
                        openIntent.setClipData(ClipData.newRawUri("Vaultlix attachment", uri));
                        openIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        startActivity(Intent.createChooser(openIntent, "Open PDF with"));
                    } catch (Exception ignored) {}
                });
                scheduleGuaranteedMediaCacheCleanup();
                return true;
            } catch (Exception ignored) { return false; }
        }

        @JavascriptInterface
        public void setDocumentPreviewOpen(boolean open) {
            runOnUiThread(() -> setRequestedOrientation(open
                    ? ActivityInfo.SCREEN_ORIENTATION_SENSOR
                    : ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
        }

        @JavascriptInterface
        public void goToDeviceHome() {
            runOnUiThread(() -> {
                Intent home = new Intent(Intent.ACTION_MAIN);
                home.addCategory(Intent.CATEGORY_HOME);
                home.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(home);
            });
        }

        @JavascriptInterface
        public void clearCallNotifications() {
            runOnUiThread(() -> VaultlixMessagingService.clearActiveCallNotifications(MainActivity.this));
        }

        @JavascriptInterface
        public void emergencyReset() {
            runOnUiThread(() -> {
                VaultlixMessagingService.clearActiveCallNotifications(MainActivity.this);
                NotificationManager manager = getSystemService(NotificationManager.class);
                if (manager != null) manager.cancelAll();
                nativeCallEngine.end(false);
                nativeCallRoomStore.clear();
                new NotificationMessageCache(MainActivity.this).clearAll();
                secureMessageStore.clearAll();
                purgeDecryptedMediaCacheNow();
                restoreAudioRoute();
            });
        }

        @JavascriptInterface
        public void connectedHaptic() {
            runOnUiThread(() -> {
                // The dedicated call screen owns the communication device.
                // Reapplying it here from the covered MainActivity can tear
                // down Samsung's live WebRTC audio stream a second later.
                if (!NativeCallActivity.isRunning()) enforceAudioRouteAfterWebRtcConnects();
                getWindow().getDecorView().performHapticFeedback(HapticFeedbackConstants.CONFIRM);
            });
        }

        @JavascriptInterface
        public boolean isNativeSpeakerAvailable() {
            return true;
        }

        @JavascriptInterface
        public boolean isSpeakerEnabled() {
            return MainActivity.this.isSpeakerEnabled();
        }

        @JavascriptInterface
        public boolean setSpeakerEnabled(boolean enabled) {
            return MainActivity.this.setSpeakerEnabled(enabled);
        }

        /** JSON: {"route":"phone|bluetooth|speaker","bluetoothAvailable":bool,"bluetoothPermission":bool}. */
        @JavascriptInterface
        public String getAudioRouteState() {
            return MainActivity.this.audioRouteStateJson();
        }

        @JavascriptInterface
        public boolean setCallAudioRoute(String route) {
            return MainActivity.this.setCallAudioRoute(route);
        }

        @JavascriptInterface
        public void requestBluetoothPermission() {
            runOnUiThread(MainActivity.this::requestBluetoothPermission);
        }

        @JavascriptInterface
        public void callEnded(String historyText) {
            runOnUiThread(MainActivity.this::restoreAudioRoute);
        }

        // Remembers the message tone chosen in Settings so notifications use it even
        // when the server's copy is missing; see MessageTone.
        @JavascriptInterface
        public void setMessageTone(String tone) { MessageTone.store(MainActivity.this, tone); }

        @JavascriptInterface
        public boolean supportsNativeWebRtc() { return true; }

        @JavascriptInterface
        public boolean hasNativeAudioPermission() {
            return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        }

        @JavascriptInterface
        public void requestNativeAudioPermission() {
            runOnUiThread(() -> requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, 72));
        }

        @JavascriptInterface
        public boolean canUseFullScreenCalls() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return true;
            NotificationManager manager = getSystemService(NotificationManager.class);
            return manager != null && manager.canUseFullScreenIntent();
        }

        @JavascriptInterface
        public void openFullScreenCallSettings() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return;
            runOnUiThread(() -> {
                Intent settingsIntent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT)
                        .setData(Uri.parse("package:" + getPackageName()));
                try {
                    startActivity(settingsIntent);
                } catch (RuntimeException unavailableOnOem) {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                            .setData(Uri.parse("package:" + getPackageName())));
                }
            });
        }

        @JavascriptInterface
        public boolean provisionCallRoom(String handle, String code, String token, String keyBase64) {
            return nativeCallRoomStore.save(handle, code, token, keyBase64);
        }

        @JavascriptInterface
        public boolean provisionCallRoomWithAvatar(String handle, String code, String token, String keyBase64, String profileImage) {
            return nativeCallRoomStore.save(handle, code, token, keyBase64, profileImage);
        }

        @JavascriptInterface
        public boolean provisionCallRoomWithIdentity(String handle, String code, String token, String keyBase64, String profileImage, String peerName) {
            return nativeCallRoomStore.save(handle, code, token, keyBase64, profileImage, peerName);
        }

        @JavascriptInterface
        public void removeCallRoom(String handle, String code) {
            nativeCallRoomStore.remove(handle == null ? "" : handle, code == null ? "" : code);
        }

        @JavascriptInterface
        public boolean startOutgoingCall(String roomHandle, String caller, String peer, String inviteId) {
            return startOutgoingCallInternal(roomHandle, caller, peer, inviteId, false);
        }

        @JavascriptInterface
        public boolean startOutgoingVideoCall(String roomHandle, String caller, String peer, String inviteId) {
            return startOutgoingCallInternal(roomHandle, caller, peer, inviteId, true);
        }

        private boolean startOutgoingCallInternal(String roomHandle, String caller, String peer, String inviteId, boolean startWithVideo) {
            configureCallAudioRoute();
            NativeCallRoomStore.Room saved = nativeCallRoomStore.byHandle(roomHandle);
            if (saved == null || !nativeCallEngine.prepareOutgoing(roomHandle, caller, inviteId, startWithVideo)) return false;
            runOnUiThread(() -> {
                View focused = getCurrentFocus();
                InputMethodManager keyboard = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                if (keyboard != null && focused != null) keyboard.hideSoftInputFromWindow(focused.getWindowToken(), 0);
                Intent call = new Intent(MainActivity.this, NativeCallActivity.class)
                        .putExtra(NativeCallActivity.EXTRA_CALLER, peer)
                        .putExtra(NativeCallActivity.EXTRA_ROOM_CODE, saved.code)
                        .putExtra(NativeCallActivity.EXTRA_CALLER_AVATAR_PATH, saved.avatarPath)
                        .putExtra(NativeCallActivity.EXTRA_START_WITH_VIDEO, startWithVideo)
                        .putExtra(NativeCallActivity.EXTRA_VIDEO_CALL, startWithVideo)
                        .putExtra(NativeCallActivity.EXTRA_OUTGOING, true);
                startActivity(call);
                overridePendingTransition(0, 0);
            });
            return true;
        }

        @JavascriptInterface
        public boolean prepareIncomingCall(String roomHandle, String caller) {
            boolean prepared = nativeCallEngine.prepareIncomingHandle(roomHandle, caller);
            if (prepared) runOnUiThread(() -> {
                View focused = getCurrentFocus();
                InputMethodManager keyboard = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                if (keyboard != null) {
                    View tokenView = focused != null ? focused : getWindow().getDecorView();
                    keyboard.hideSoftInputFromWindow(tokenView.getWindowToken(), 0);
                }
                if (focused != null) focused.clearFocus();
                getWindow().getDecorView().requestFocus();
            });
            return prepared;
        }

        @JavascriptInterface
        public void answerIncomingCall(String caller) {
            configureCallAudioRoute();
            String code = nativeCallEngine.currentRoomCode();
            NativeCallRoomStore.Room saved = nativeCallRoomStore.byCode(code);
            if (saved != null && !NativeCallActivity.isRunning()) {
                boolean hideIdentity = "Private call".equals(caller == null ? "" : caller.trim());
                String peer = hideIdentity ? getString(R.string.native_private_call)
                        : (caller == null || caller.trim().isEmpty() ? "Someone" : caller.trim());
                runOnUiThread(() -> {
                    Intent call = new Intent(MainActivity.this, NativeCallActivity.class)
                            .putExtra(NativeCallActivity.EXTRA_CALLER, peer)
                            .putExtra(NativeCallActivity.EXTRA_ROOM_CODE, saved.code)
                            .putExtra(NativeCallActivity.EXTRA_OUTGOING, false);
                    if (!hideIdentity) call.putExtra(NativeCallActivity.EXTRA_CALLER_AVATAR_PATH, saved.avatarPath);
                    startActivity(call);
                    overridePendingTransition(0, 0);
                });
            }
            nativeCallEngine.answer();
        }

        @JavascriptInterface
        public void endNativeCall(String outcome) { nativeCallEngine.end(true, outcome); }

        @JavascriptInterface
        public void setNativeMuted(boolean muted) { nativeCallEngine.setMuted(muted); }

        @JavascriptInterface
        public boolean secureStoreMessage(String conversationId, String messageId, String plaintext, double createdAt) {
            return secureMessageStore.put(conversationId, messageId, plaintext, (long) createdAt);
        }

        @JavascriptInterface
        public String secureLoadMessages(String conversationId, int limit) {
            try {
                JSONArray records = new JSONArray(secureMessageStore.recent(conversationId, limit));
                JSONArray pending = new NotificationMessageCache(MainActivity.this).recent(conversationId);
                for (int index = 0; index < pending.length(); index++) records.put(pending.get(index));
                return records.toString();
            } catch (Exception ignored) { return "[]"; }
        }

        @JavascriptInterface
        public boolean secureDeleteMessage(String conversationId, String messageId) {
            new NotificationMessageCache(MainActivity.this).remove(conversationId, messageId);
            return secureMessageStore.delete(conversationId, messageId);
        }

        @JavascriptInterface
        public boolean secureClearConversation(String conversationId) {
            new NotificationMessageCache(MainActivity.this).clear(conversationId);
            return secureMessageStore.clearConversation(conversationId);
        }
    }

    /**
     * The dedicated call activity owns a separate WebView and therefore a
     * separate JavaScript call state. When that surface ends a call locally,
     * signalling does not echo the sender's hang-up back to the original
     * foreground WebView. Explicitly clear that underlying call state so its
     * incoming overlay cannot reappear after the call activity finishes.
     */
    public static void notifyDedicatedCallEnded(Context context, String roomCode, String historyText) {
        MainActivity activity = activeInstance.get();
        Context persistenceContext = activity != null ? activity : context;
        if (persistenceContext != null) {
            NativeCallActions.markPendingWebViewCallEnd(persistenceContext, roomCode, historyText);
        }
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        // A locked-screen call surface may finish while MainActivity is
        // technically resumed but still hidden and unfocused behind the
        // keyguard. WebView can discard evaluateJavascript in that state, so
        // persist a one-shot marker and consume it only after window focus is
        // genuinely restored.
        if (!activity.hasWindowFocus()) return;
        activity.schedulePendingNativeCallHistory(100);
    }

    private void schedulePendingNativeCallHistory(long delayMs) {
        nativeCallHistoryHandler.removeCallbacks(deliverPendingNativeCallHistory);
        nativeCallHistoryHandler.postDelayed(deliverPendingNativeCallHistory, Math.max(0L, delayMs));
    }

    private void deliverPendingNativeCallHistory() {
        if (nativeCallHistoryDeliveryInFlight || !hasWindowFocus() || isFinishing() || isDestroyed()) return;
        String[] pendingEnd = NativeCallActions.peekPendingWebViewCallEnd(this);
        if (pendingEnd == null) return;
        String encodedId = JSONObject.quote(pendingEnd[0]);
        String encodedCode = JSONObject.quote(pendingEnd[1]);
        String encodedHistory = JSONObject.quote(pendingEnd[2]);
        nativeCallHistoryDeliveryInFlight = true;
        int deliveryAttempt = ++nativeCallHistoryDeliveryAttempt;
        nativeCallHistoryHandler.postDelayed(() -> {
            if (deliveryAttempt != nativeCallHistoryDeliveryAttempt || !nativeCallHistoryDeliveryInFlight) return;
            nativeCallHistoryDeliveryInFlight = false;
            NativeCallActions.deferPendingWebViewCallEnd(this, pendingEnd[0]);
            schedulePendingNativeCallHistory(2_000);
        }, 5_000);
        getBridge().getWebView().evaluateJavascript(
                "Boolean(window.vaultlixNativeCallEnded&&window.vaultlixNativeCallEnded("
                        + encodedCode + "," + encodedHistory + "," + encodedId + "));",
                result -> {
                    if (deliveryAttempt != nativeCallHistoryDeliveryAttempt) return;
                    nativeCallHistoryDeliveryInFlight = false;
                    nativeCallHistoryDeliveryAttempt++;
                    if ("true".equals(result)) {
                        NativeCallActions.acknowledgePendingWebViewCallEnd(this, pendingEnd[0]);
                        schedulePendingNativeCallHistory(100);
                    } else {
                        // The page or the encrypted room is not ready yet. The
                        // queue remains on disk and will be retried while the
                        // app is focused and again on the next resume.
                        NativeCallActions.deferPendingWebViewCallEnd(this, pendingEnd[0]);
                        schedulePendingNativeCallHistory(2_000);
                    }
                }
        );
    }

    private void emitNativeCallAction(String action) {
        String encoded = JSONObject.quote(action);
        String encodedCode = JSONObject.quote(nativeCallEngine == null ? "" : nativeCallEngine.currentRoomCode());
        runOnUiThread(() -> getBridge().getWebView().evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('vaultlix:call-action',{detail:{action:" + encoded + ",code:" + encodedCode + "}}));",
                null));
    }

    private static String capitalize(String value) {
        if (value == null || value.isEmpty()) return "";
        return Character.toUpperCase(value.charAt(0)) + value.substring(1);
    }
}
