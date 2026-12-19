package com.vaultlix.app;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.*;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.*;
import android.util.Base64;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import org.json.JSONObject;
import java.util.ArrayDeque;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.*;

/** Nexa's audio and authenticated relay run outside the WebView. No audio,
 * credentials or transcripts are written to disk. Never restart a killed mic. */
public final class NexaVoiceService extends Service {
    private static final String CHANNEL = "nexa_voice";
    private static final int NOTIFICATION = 7731;
    private static volatile NexaVoiceService instance;
    public interface Listener { void event(JSONObject event); }
    public static volatile Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final OkHttpClient http = new OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build();
    private final ExecutorService playback = Executors.newSingleThreadExecutor();
    private static final ArrayDeque<JSONObject> transcripts = new ArrayDeque<>();
    private static JSONObject terminal;
    private static final java.util.Set<String> cancelled = new java.util.LinkedHashSet<>();
    private final AtomicInteger queuedBytes = new AtomicInteger();
    private volatile String id;
    private volatile boolean muted, running;
    private volatile int playbackEpoch;
    private WebSocket socket;
    private AudioRecord recorder;
    private AudioTrack player;
    private AcousticEchoCanceler echo;
    private AudioManager audio;
    private AudioFocusRequest focus;
    private int previousMode;
    private boolean previousSpeaker;
    private boolean ownsAudio;
    private PowerManager.WakeLock wake;
    private boolean finished;
    private final Runnable timeout = () -> finish(true);

    public static boolean active() { return instance != null && instance.running; }
    public static void command(Context context, JSONObject data) {
        NexaVoiceService current = instance;
        String action = data.optString("action"), request = data.optString("id");
        if ("end".equals(action)) {
            cancelled.add(request); if (cancelled.size() > 32) cancelled.remove(cancelled.iterator().next());
        }
        if ("sync".equals(action) && current == null && listener != null) {
            for (JSONObject value : transcripts) if (request.equals(value.optString("id"))) listener.event(value);
            if (terminal != null && request.equals(terminal.optString("id"))) listener.event(terminal);
        }
        if ("start".equals(data.optString("action"))) {
            if (current != null) return;
            Intent intent = new Intent(context, NexaVoiceService.class).putExtra("payload", data.toString());
            ContextCompat.startForegroundService(context, intent);
        } else if (current != null) {
            current.main.post(() -> current.control(data));
        }
    }
    private void control(JSONObject data) {
        if (!data.optString("id").equals(id)) return;
        switch (data.optString("action")) {
            case "end": finish(false); break;
            case "mute": muted = data.optBoolean("muted"); break;
            case "resume": if (player != null && running) player.play(); break;
            case "sync": sync(); break;
        }
    }
    private JSONObject event(String state) {
        JSONObject value = new JSONObject();
        try { value.put("id", id).put("state", state); } catch (Exception ignored) {}
        return value;
    }
    private void emit(JSONObject value, boolean transcript) {
        if (transcript) {
            transcripts.addLast(value);
            while (transcripts.size() > 64) transcripts.removeFirst();
        }
        Listener target = listener;
        if (target != null) target.event(value);
    }
    private void sync() {
        // Replaying IDs is intentional: JS replaces already-seen transcript events.
        for (JSONObject value : transcripts) emit(value, false);
        emit(event(running ? "listening" : "ended"), false);
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && "end".equals(intent.getAction())) { finish(false); return START_NOT_STICKY; }
        if (intent == null || intent.getStringExtra("payload") == null) { stopSelf(); return START_NOT_STICKY; }
        if (running) return START_NOT_STICKY;
        try {
            JSONObject data = new JSONObject(intent.getStringExtra("payload"));
            id = data.getString("id");
            if (!id.matches("[A-Za-z0-9-]{1,64}") || !data.getString("accountId").matches("[a-f0-9]{64}")
                    || data.getString("sessionToken").length() > 1024 || data.optString("memory").length() > 10000
                    || !("meera".equals(data.optString("voice")) || "nilan".equals(data.optString("voice")))
                    || checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) throw new Exception();
            if (cancelled.remove(id)) { stopSelf(); return START_NOT_STICKY; }
            instance = this; running = true; transcripts.clear(); terminal = null;
            NotificationManager manager = getSystemService(NotificationManager.class);
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Nexa voice", NotificationManager.IMPORTANCE_LOW));
            Intent stop = new Intent(this, NexaVoiceService.class).setAction("end");
            PendingIntent end = PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            PendingIntent open = PendingIntent.getActivity(this, 2, new Intent(this, MainActivity.class), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification notification = new NotificationCompat.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_stat_vaultlix)
                    .setContentTitle("Nexa voice is active").setContentText("Microphone in use · Tap End to disconnect")
                    .setOngoing(true).setContentIntent(open).addAction(0, "End", end).build();
            if (Build.VERSION.SDK_INT >= 30) startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            else startForeground(NOTIFICATION, notification);
            wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Vaultlix:NexaVoice");
            wake.acquire(7200000L);
            main.postDelayed(timeout, 45000);
            JSONObject vars = new JSONObject().put("vaultlix_account", data.getString("accountId"))
                    .put("vaultlix_session", data.getString("sessionToken")).put("vaultlix_voice", data.getString("voice"))
                    .put("vaultlix_memory", data.optString("memory"));
            String first = new JSONObject().put("type", "conversation_initiation_client_data").put("dynamic_variables", vars).toString();
            socket = http.newWebSocket(new Request.Builder().url("wss://vaultlix.com/ws/vaisha-voice").build(), new WebSocketListener() {
                @Override public void onOpen(WebSocket ws, Response response) { if (running) ws.send(first); else ws.cancel(); }
                @Override public void onMessage(WebSocket ws, String text) { if (text.length() > 400000) { main.post(() -> finish(true)); return; } main.post(() -> receive(text)); }
                @Override public void onClosed(WebSocket ws, int code, String reason) { main.post(() -> finish(false)); }
                @Override public void onFailure(WebSocket ws, Throwable t, Response response) { main.post(() -> finish(true)); }
            });
        } catch (Exception error) { finish(true); }
        return START_NOT_STICKY;
    }
    @Override public void onCreate() { super.onCreate(); }
    private void receive(String raw) {
        if (!running) return;
        try {
            JSONObject data = new JSONObject(raw); String type = data.optString("type");
            if ("conversation_initiation_metadata".equals(type)) {
                JSONObject meta = data.getJSONObject("conversation_initiation_metadata_event");
                if (!"pcm_16000".equals(meta.optString("user_input_audio_format")) || !"pcm_24000".equals(meta.optString("agent_output_audio_format"))) throw new Exception();
                main.removeCallbacks(timeout); startAudio(); emit(event("connected"), false);
            } else if ("audio".equals(type)) {
                byte[] bytes = Base64.decode(data.getJSONObject("audio_event").getString("audio_base_64"), Base64.DEFAULT);
                if (bytes.length % 2 != 0 || queuedBytes.addAndGet(bytes.length) > 2880000) throw new Exception();
                final int epoch = playbackEpoch; final AudioTrack track = player;
                playback.execute(() -> {
                    try { if (running && epoch == playbackEpoch && track != null) {
                        int offset = 0; while (running && epoch == playbackEpoch && offset < bytes.length) {
                            int written = track.write(bytes, offset, Math.min(4800, bytes.length - offset)); if (written <= 0) break; offset += written;
                        }
                    }} catch (RuntimeException ignored) { if (running) main.post(() -> finish(true)); }
                    finally {
                        if (queuedBytes.addAndGet(-bytes.length) == 0) main.postDelayed(() -> {
                            if (running && epoch == playbackEpoch && queuedBytes.get() == 0) emit(event("listening"), false);
                        }, 750);
                    }
                });
            } else if ("interruption".equals(type)) {
                playbackEpoch++; if (player != null) { player.pause(); player.flush(); player.play(); } emit(event("listening"), false);
            } else if ("user_transcript".equals(type) || "agent_response".equals(type) || "agent_response_correction".equals(type)) {
                boolean user = "user_transcript".equals(type); boolean correction = "agent_response_correction".equals(type);
                JSONObject source = data.getJSONObject(user ? "user_transcription_event" : correction ? "agent_response_correction_event" : "agent_response_event");
                String text = source.optString(user ? "user_transcript" : correction ? "corrected_agent_response" : "agent_response");
                JSONObject value = event(user ? "listening" : "speaking").put("role", user ? "user" : "agent").put("text", text.substring(0, Math.min(text.length(), 1600)));
                if (source.has("event_id")) value.put("eventId", source.get("event_id"));
                // Some providers omit IDs. Supply monotonically increasing native IDs.
                else value.put("eventId", nextEvent++);
                emit(value, true);
            }
        } catch (Exception error) { finish(true); }
    }
    private long nextEvent = 1;
    private void startAudio() throws Exception {
        if (recorder != null) throw new Exception();
        audio = (AudioManager) getSystemService(AUDIO_SERVICE); previousMode = audio.getMode(); previousSpeaker = audio.isSpeakerphoneOn();
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setOnAudioFocusChangeListener(change -> { if (change < 0) main.post(() -> finish(false)); }).build();
        if (audio.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) throw new Exception();
        ownsAudio = true; audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        boolean external = false;
        for (AudioDeviceInfo device : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            int type = device.getType();
            if (type == AudioDeviceInfo.TYPE_WIRED_HEADSET || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                    || type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                    || type == AudioDeviceInfo.TYPE_USB_HEADSET || type == AudioDeviceInfo.TYPE_BLE_HEADSET) external = true;
        }
        if (!external) audio.setSpeakerphoneOn(true);
        player = new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(new AudioFormat.Builder().setSampleRate(24000).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(Math.max(24000, AudioTrack.getMinBufferSize(24000, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT))).build(); player.play();
        recorder = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, 16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                Math.max(6400, AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)));
        if (recorder.getState() != AudioRecord.STATE_INITIALIZED) throw new Exception();
        if (AcousticEchoCanceler.isAvailable()) { echo = AcousticEchoCanceler.create(recorder.getAudioSessionId()); if (echo != null) echo.setEnabled(true); }
        recorder.startRecording(); final AudioRecord mic = recorder;
        new Thread(() -> {
            byte[] buffer = new byte[3200];
            while (running && mic == recorder) {
                int count = mic.read(buffer, 0, buffer.length); if (count < 0) { main.post(() -> finish(true)); break; }
                if (count == 0) continue;
                if (muted) java.util.Arrays.fill(buffer, 0, count, (byte) 0);
                try { WebSocket ws = socket; if (ws == null || ws.queueSize() > 512000 || !ws.send(new JSONObject().put("user_audio_chunk", Base64.encodeToString(java.util.Arrays.copyOf(buffer, count), Base64.NO_WRAP)).toString())) { main.post(() -> finish(true)); break; } }
                catch (Exception error) { main.post(() -> finish(true)); break; }
            }
        }, "Nexa microphone").start();
    }
    private void finish(boolean error) {
        if (finished) return; finished = true;
        running = false; main.removeCallbacks(timeout);
        if (socket != null) { socket.cancel(); socket = null; }
        if (recorder != null) { try { recorder.stop(); } catch (Exception ignored) {} recorder.release(); recorder = null; }
        playbackEpoch++; if (player != null) { try { player.stop(); } catch (Exception ignored) {} player.release(); player = null; }
        if (echo != null) { echo.release(); echo = null; }
        if (ownsAudio) { audio.setMode(previousMode); audio.setSpeakerphoneOn(previousSpeaker); audio.abandonAudioFocusRequest(focus); ownsAudio = false; }
        if (wake != null && wake.isHeld()) wake.release();
        terminal = event(error ? "error" : "ended"); emit(terminal, false); instance = null;
        stopForeground(STOP_FOREGROUND_REMOVE); stopSelf();
    }
    @Override public void onTaskRemoved(Intent rootIntent) { finish(false); }
    @Override public void onDestroy() { finish(false); playback.shutdownNow(); http.dispatcher().executorService().shutdown(); super.onDestroy(); }
}
