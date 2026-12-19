import UIKit
import Capacitor
import WebKit
import AVFoundation
import AVKit
import UserNotifications
import LocalAuthentication
import Speech
import Photos
import Contacts
import ContactsUI
import WebRTC
import ObjectiveC.runtime
#if DEBUG
import OSLog
#endif

// One in-flight chunked video upload from the web side — a temp file being
// appended to as base64 chunks arrive, until finishVideoCompression closes
// it and hands it to AVAssetExportSession.
private struct ChunkedVideoUpload {
    let url: URL
    let handle: FileHandle
    let expectedTotalBytes: Int
    var writtenBytes: Int
    let mime: String
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate, WKScriptMessageHandler, UIDocumentPickerDelegate, UIDocumentInteractionControllerDelegate, UIAdaptivePresentationControllerDelegate, CNContactViewControllerDelegate {
    var window: UIWindow?
    private var observers: [NSObjectProtocol] = []
    private var audioRouteSettlesAt: Date?
    private var nexaVoice: NexaNativeVoice?
    private var webReady = false
    private var pendingUniversalLink: URL?
    private var externalShareDeliveryInFlight = false
    private var appSwitcherPrivacyCover: UIView?
    private var preparedShareImageURL: URL?
    private var preparedShareLinkURL: URL?
    private var pendingDocumentExportURL: URL?
    private var pendingOpenFileURL: URL?
    private var nativeMediaPlayer: AVPlayerViewController?
    private var pendingNativePlaybackURL: URL?
    private var documentInteractionController: UIDocumentInteractionController?
    private let speechAudioEngine = AVAudioEngine()
    private var speechRecognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var speechRecognitionTask: SFSpeechRecognitionTask?
    private var speechTapInstalled = false
    private var speechRecognitionGeneration: UInt64 = 0
    private var voiceTranscriptTasks: [String: SFSpeechRecognitionTask] = [:]
    private var voiceTranscriptFiles: [String: URL] = [:]
    private let nativeRemoteVideoView = RTCMTLVideoView(frame: .zero)
    private let nativeLocalVideoView = RTCMTLVideoView(frame: .zero)
    private let nativeVideoBackdropView = UIView(frame: .zero)
    private let nativeVideoPausedView = UIView(frame: .zero)
    private let nativeVideoPausedIcon = UIImageView(frame: .zero)
    private let nativeVideoPausedLabel = UILabel(frame: .zero)
    private let nativeVideoControlsView = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
    private let nativeMuteButton = UIButton(type: .system)
    private let nativeRouteButton = UIButton(type: .system)
    private let nativeCameraButton = UIButton(type: .system)
    private let nativeFlipButton = UIButton(type: .system)
    private let nativeEndButton = UIButton(type: .system)
    private weak var nativeRemoteVideoTrack: RTCVideoTrack?
    private weak var nativeLocalVideoTrack: RTCVideoTrack?
    private var nativeVideoMuted = false
    private var nativeLocalVideoEnabled = false
    private var nativeVideoSessionActive = false
    private var nativeVideoControlsHidden = false
    private var nativeLocalVideoWasMoved = false
    private weak var nativeVideoConsentAlert: UIAlertController?
    private var pendingNativeVideoConsentRequest = false
    private var keyboardAccessorySuppressedClasses = Set<ObjectIdentifier>()
    private let nativeVideoRequestNotificationID = "vaultlix-video-request"
    // A source video is streamed to disk in bounded chunks from the web side
    // (see beginVideoCompression/appendVideoCompressionChunk below) rather
    // than arriving as one giant base64 data: URL — that used to mean a
    // 150MB video would become a ~200MB JS string AND a ~200MB Swift Data value
    // held for the whole compression. Every access to this dictionary and
    // to each upload's FileHandle happens only on chunkedVideoUploadQueue,
    // which is what actually makes it safe to touch from the main-thread
    // WKScriptMessageHandler callback and the background export work.
    private var chunkedVideoUploads: [String: ChunkedVideoUpload] = [:]
    private let chunkedVideoUploadQueue = DispatchQueue(label: "com.vaultlix.chunkedVideoUpload")

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        nexaVoice = NexaNativeVoice { [weak self] event in self?.emit(name: "vaultlix:nexa-voice", detail: event) }

        window = UIWindow(windowScene: windowScene)
        let bridgeController = CAPBridgeViewController()
        window?.rootViewController = bridgeController
        window?.makeKeyAndVisible()
        // The keyboard is translucent: what is behind it shows through. Behind it is
        // this window and web view, whose default colour is dark, so the keyboard
        // looked white while it slid up and turned grey once it settled. White all
        // the way down keeps it the same white throughout.
        window?.backgroundColor = .white
        bridgeController.view.backgroundColor = .white
        bridgeController.webView?.backgroundColor = .white
        bridgeController.webView?.scrollView.backgroundColor = .white
        // WKWebView may expose iOS's form-navigation accessory (previous,
        // next and Done) above the software keyboard. Whether it appears can
        // vary with the device's keyboard state, which made two phones on the
        // same build show different composer layouts. Vaultlix has its own
        // chat controls, so keep the native assistant groups empty on every
        // device while leaving QuickType and the keyboard itself untouched.
        bridgeController.webView?.inputAssistantItem.leadingBarButtonGroups = []
        bridgeController.webView?.inputAssistantItem.trailingBarButtonGroups = []
        suppressKeyboardInputAssistant(in: bridgeController.webView)
        observers.append(NotificationCenter.default.addObserver(
            forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main
        ) { [weak self, weak bridgeController, weak window] note in
            // Capacitor applies its final WKWebView frame only after the keyboard
            // animation. Until then WebKit pans the focused textarea upward and
            // the peer header leaves the visible viewport. Animate that same
            // final frame alongside the system keyboard instead.
            if let webView = bridgeController?.webView,
               let window,
               let keyboardValue = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue {
                let keyboardFrame = window.convert(keyboardValue.cgRectValue, from: nil)
                let overlap = max(0, window.bounds.maxY - keyboardFrame.minY)
                let target = CGRect(x: webView.frame.origin.x,
                                    y: webView.frame.origin.y,
                                    width: window.bounds.width - webView.frame.origin.x,
                                    height: window.bounds.height - webView.frame.origin.y - overlap)
                let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
                let curve = (note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.uintValue ?? 7
                UIView.animate(withDuration: duration,
                               delay: 0,
                               options: UIView.AnimationOptions(rawValue: curve << 16).union(.beginFromCurrentState)) {
                    webView.frame = target
                    webView.scrollView.setContentOffset(.zero, animated: false)
                }
            }
            // The responder that owns this assistant is WebKit's internal
            // content view, not the outer WKWebView. It may be recreated and
            // only becomes the responder while a message box is focused, so
            // clear the current view tree every time the keyboard opens.
            self?.suppressKeyboardInputAssistant(in: bridgeController?.webView)
            DispatchQueue.main.async { [weak self, weak bridgeController] in
                self?.suppressKeyboardInputAssistant(in: bridgeController?.webView)
            }
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main
        ) { [weak bridgeController, weak window] note in
            guard let webView = bridgeController?.webView, let window else { return }
            let target = CGRect(x: webView.frame.origin.x,
                                y: webView.frame.origin.y,
                                width: window.bounds.width - webView.frame.origin.x,
                                height: window.bounds.height - webView.frame.origin.y)
            let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
            let curve = (note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.uintValue ?? 7
            UIView.animate(withDuration: duration,
                           delay: 0,
                           options: UIView.AnimationOptions(rawValue: curve << 16).union(.beginFromCurrentState)) {
                webView.frame = target
                webView.scrollView.setContentOffset(.zero, animated: false)
            }
        })
        bridgeController.webView?.configuration.userContentController.add(self, name: "vaultlixCall")
        // A friend's invitation the App Clip saved before the person installed Vaultlix. The code
        // is validated, so it is safe to place in the script; the page shows the friend's page once
        // and then asks for it to be cleared (clearInstallInvite).
        if let code = SharedInvite.pendingCode() {
            bridgeController.webView?.configuration.userContentController.addUserScript(WKUserScript(
                source: "window.__vaultlixIOSInstallInvite = '\(code)';",
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        let runsOnMac: Bool
        if #available(iOS 14.0, *) { runsOnMac = ProcessInfo.processInfo.isiOSAppOnMac }
        else { runsOnMac = false }
        // UIRequiresFullScreen is off so the Mac window can be resized and
        // taken into the system's native full screen. Leaving maximumSize at
        // its default (rather than explicitly generous) is what silently
        // capped the window at its initial requested size and blocked
        // dragging to resize — set both ends explicitly.
        if runsOnMac, let restrictions = windowScene.sizeRestrictions {
            restrictions.minimumSize = CGSize(width: 380, height: 520)
            restrictions.maximumSize = CGSize(width: 6000, height: 6000)
        }
        if runsOnMac, #available(iOS 16.0, *) {
            let screen = windowScene.screen.bounds.size
            // windowScene.screen.bounds reflects the host Mac display; if
            // that ever comes back implausibly small (an iPad-sized
            // fallback instead of the real display), still open generously
            // large rather than tiny.
            let width = max(screen.width - 160, 1280)
            let height = max(screen.height - 200, 860)
            let frame = CGRect(x: 80, y: 80, width: width, height: height)
            windowScene.requestGeometryUpdate(.Mac(systemFrame: frame)) { _ in }
        }
        bridgeController.webView?.configuration.userContentController.addUserScript(WKUserScript(
            source: "window.__vaultlixNexaBackgroundVoice = true; window.__vaultlixNativeVideo = true; window.__vaultlixChunkedMediaCompression = true; window.__vaultlixIOSAppOnMac = \(runsOnMac ? "true" : "false");", injectionTime: .atDocumentStart, forMainFrameOnly: true))

        observers.append(NotificationCenter.default.addObserver(
            forName: .vaultlixVoIPToken, object: nil, queue: .main
        ) { [weak self] note in self?.emit(name: "vaultlix:voip-token", detail: note.userInfo) })
        observers.append(NotificationCenter.default.addObserver(
            forName: .vaultlixCallAction, object: nil, queue: .main
        ) { [weak self] _ in self?.nexaVoice?.end(); self?.flushPendingCallActions() })
        observers.append(NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            VaultlixCallManager.shared.audioRouteDidChange()
            // While iOS is still applying a route the user just chose it
            // reports transient routes (e.g. the headset again mid-switch to
            // Phone), which made the button jump back. The settled route is
            // reported once when the window closes.
            if let until = self?.audioRouteSettlesAt, Date() < until { return }
            self?.emitSpeakerState(success: true)
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: UIApplication.userDidTakeScreenshotNotification, object: nil, queue: .main
        ) { [weak self] _ in
            guard self?.webReady == true else { return }
            self?.emit(name: "vaultlix:native-capture", detail: ["type": "screenshot"])
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: UIScreen.capturedDidChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            guard self?.webReady == true else { return }
            self?.emit(name: "vaultlix:native-capture", detail: [
                "type": "screen-recording",
                "active": UIScreen.main.isCaptured,
            ])
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: .vaultlixRemoteVideoTrack, object: nil, queue: .main
        ) { [weak self] note in
            guard let self, let track = note.object as? RTCVideoTrack else { return }
            self.nativeRemoteVideoTrack?.remove(self.nativeRemoteVideoView)
            self.nativeRemoteVideoTrack = track
            track.add(self.nativeRemoteVideoView)
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: .vaultlixLocalVideoTrack, object: nil, queue: .main
        ) { [weak self] note in
            guard let self, let track = note.object as? RTCVideoTrack else { return }
            self.nativeLocalVideoTrack?.remove(self.nativeLocalVideoView)
            self.nativeLocalVideoTrack = track
            track.add(self.nativeLocalVideoView)
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: .vaultlixVideoState, object: nil, queue: .main
        ) { [weak self] note in
            let enabled = note.userInfo?["enabled"] as? Bool ?? false
            let remoteOn = note.userInfo?["remoteOn"] as? Bool ?? false
            let waiting = note.userInfo?["waiting"] as? Bool ?? false
            let requested = note.userInfo?["request"] as? Bool ?? false
            let declined = note.userInfo?["declined"] as? Bool ?? false
            if declined {
                self?.hideNativeVideoViews()
                self?.emit(name: "vaultlix:native-video-state", detail: note.userInfo)
                return
            }
            if requested {
                VaultlixCallManager.shared.useAutomaticAudioRoute(video: true)
                self?.pendingNativeVideoConsentRequest = true
                self?.nativeVideoSessionActive = true
                self?.updateNativeVideoPlaceholder(waiting: true)
                self?.showNativeVideoViews(remote: false)
                self?.presentNativeVideoConsentPrompt()
                return
            }
            self?.nativeLocalVideoEnabled = enabled
            if enabled || remoteOn { VaultlixCallManager.shared.useAutomaticAudioRoute(video: true) }
            if enabled || remoteOn || waiting { self?.nativeVideoSessionActive = true }
            self?.updateNativeVideoPlaceholder(waiting: waiting)
            if self?.nativeVideoSessionActive == true { self?.showNativeVideoViews(remote: remoteOn) }
            self?.nativeLocalVideoView.isHidden = !enabled
            self?.nativeRemoteVideoView.isHidden = !remoteOn
            self?.nativeVideoPausedView.isHidden = remoteOn || self?.nativeVideoSessionActive != true
            self?.updateNativeVideoControls()
            self?.emit(name: "vaultlix:native-video-state", detail: note.userInfo)
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: .vaultlixVideoEnded, object: nil, queue: .main
        ) { [weak self] _ in self?.hideNativeVideoViews() })

        // PushKit can issue the token before the remote page finishes loading.
        // Re-emit the persisted value after the bridge has had time to attach.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            if let token = VaultlixCallManager.shared.voIPToken
                ?? UserDefaults.standard.string(forKey: "vaultlix.voipToken") {
                let environment = UserDefaults.standard.string(forKey: "vaultlix.voipEnvironment") ?? "production"
                self?.emit(name: "vaultlix:voip-token", detail: ["token": token, "environment": environment])
            }
        }

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)

        if let activity = connectionOptions.userActivities.first(where: {
            $0.activityType == NSUserActivityTypeBrowsingWeb
        }), let url = activity.webpageURL, isVaultlixLink(url) {
            pendingUniversalLink = url
        }
        if let customURL = connectionOptions.urlContexts.first?.url,
           let translated = translatedVaultlixConnectURL(customURL) {
            pendingUniversalLink = translated
        }
    }

    private func suppressKeyboardInputAssistant(in view: UIView?) {
        guard let view else { return }
        view.inputAssistantItem.leadingBarButtonGroups = []
        view.inputAssistantItem.trailingBarButtonGroups = []
        suppressWebKitAccessory(on: view)
        for subview in view.subviews {
            suppressKeyboardInputAssistant(in: subview)
        }
    }

    private func suppressWebKitAccessory(on responder: UIView) {
        let responderClass: AnyClass = type(of: responder)
        let className = NSStringFromClass(responderClass)
        guard className.contains("WKContent") else { return }
        let classID = ObjectIdentifier(responderClass)
        guard keyboardAccessorySuppressedClasses.insert(classID).inserted else { return }

        // Capacitor's keyboard plugin hides the form toolbar by overriding
        // inputAccessoryView on two historical WebKit classes. iOS 26 can
        // focus a newer private subclass and can retain an accessory view
        // controller after its buttons have gone. That leaves a blank white
        // strip between the composer and keyboard. Override both public
        // UIResponder accessory properties on the concrete responder class
        // we actually observed so neither the toolbar nor its empty container
        // reserves any height.
        let viewSelector = #selector(getter: UIResponder.inputAccessoryView)
        let nilAccessory = imp_implementationWithBlock(
            { (_: AnyObject) -> UIView? in nil }
                as @convention(block) (AnyObject) -> UIView?
        )
        if !class_addMethod(responderClass, viewSelector, nilAccessory, "@@:") {
            class_replaceMethod(responderClass, viewSelector, nilAccessory, "@@:")
        }

        let controllerSelector = #selector(getter: UIResponder.inputAccessoryViewController)
        let nilAccessoryController = imp_implementationWithBlock(
            { (_: AnyObject) -> UIInputViewController? in nil }
                as @convention(block) (AnyObject) -> UIInputViewController?
        )
        if !class_addMethod(responderClass, controllerSelector, nilAccessoryController, "@@:") {
            class_replaceMethod(responderClass, controllerSelector, nilAccessoryController, "@@:")
        }
    }

    private func emit(name: String, detail: [AnyHashable: Any]?) {
        guard let controller = window?.rootViewController as? CAPBridgeViewController,
              let webView = controller.webView else { return }
        let safeDetail: [String: Any] = (detail ?? [:]).reduce(into: [:]) { result, item in
            guard let key = item.key as? String else { return }
            if JSONSerialization.isValidJSONObject([key: item.value]) { result[key] = item.value }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: safeDetail),
              let json = String(data: data, encoding: .utf8) else { return }
        let persist: String
        if name == "vaultlix:nexa-voice-capability" {
            persist = "window.__vaultlixNexaBackgroundVoice=true;"
        } else if name == "vaultlix:voip-token" {
            persist = "window.__vaultlixNativeVoipRegistration=\(json);"
        } else if name == "vaultlix:secure-history-capability" {
            persist = "window.__vaultlixNativeSecureHistory=true;"
        } else {
            persist = ""
        }
        let script = "\(persist)window.dispatchEvent(new CustomEvent(\(String(reflecting: name)),{detail:\(json)}));"
        webView.evaluateJavaScript(script)
    }

    private func emitSpeechToText(state: String, text: String = "", error: String = "", onDevice: Bool) {
        emit(name: "vaultlix:speech-to-text", detail: [
            "state": state, "text": text, "error": error, "onDevice": onDevice
        ])
    }

    private func requestSpeechMicrophonePermission(_ completion: @escaping (Bool) -> Void) {
        AVAudioSession.sharedInstance().requestRecordPermission { allowed in
            DispatchQueue.main.async { completion(allowed) }
        }
    }

    private func startSpeechToText(localeIdentifier: String) {
        speechRecognitionGeneration &+= 1
        let generation = speechRecognitionGeneration
        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            DispatchQueue.main.async {
                guard let self else { return }
                guard generation == self.speechRecognitionGeneration else { return }
                guard status == .authorized else {
                    self.emitSpeechToText(
                        state: "error",
                        error: "Speech recognition permission is required for voice typing.",
                        onDevice: false
                    )
                    return
                }
                self.requestSpeechMicrophonePermission { [weak self] allowed in
                    guard let self else { return }
                    guard generation == self.speechRecognitionGeneration else { return }
                    guard allowed else {
                        self.emitSpeechToText(
                            state: "error",
                            error: "Microphone permission is required for voice typing.",
                            onDevice: false
                        )
                        return
                    }
                    self.beginSpeechToText(localeIdentifier: localeIdentifier, generation: generation)
                }
            }
        }
    }

    private func beginSpeechToText(localeIdentifier: String, generation: UInt64) {
        guard generation == speechRecognitionGeneration else { return }
        // Tear down the completed segment without invalidating the generation
        // reserved for its replacement. Late callbacks from the old task are
        // rejected by the generation guard in the recognition closure.
        finishSpeechToText(cancelTask: true)
        let locale = localeIdentifier.isEmpty ? Locale.current : Locale(identifier: localeIdentifier)
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
            emitSpeechToText(state: "error", error: "Voice typing is not available for this language.", onDevice: false)
            return
        }
        let onDevice = recognizer.supportsOnDeviceRecognition
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(iOS 16.0, *) {
            request.addsPunctuation = true
        }
        request.requiresOnDeviceRecognition = onDevice
        speechRecognitionRequest = request
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            let input = speechAudioEngine.inputNode
            let format = input.outputFormat(forBus: 0)
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                request.append(buffer)
            }
            speechTapInstalled = true
            speechAudioEngine.prepare()
            try speechAudioEngine.start()
        } catch {
            finishSpeechToText(cancelTask: true)
            emitSpeechToText(state: "error", error: "Voice typing could not start on this device.", onDevice: onDevice)
            return
        }
        emitSpeechToText(state: "listening", onDevice: onDevice)
        speechRecognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, recognitionError in
            DispatchQueue.main.async {
                guard let self else { return }
                guard generation == self.speechRecognitionGeneration else { return }
                if let result {
                    let transcript = result.bestTranscription.formattedString
                    self.emitSpeechToText(state: result.isFinal ? "final" : "partial", text: transcript, onDevice: onDevice)
                    if result.isFinal { self.finishSpeechToText(cancelTask: false) }
                } else if recognitionError != nil {
                    self.finishSpeechToText(cancelTask: false)
                    self.emitSpeechToText(state: "error", error: "Voice typing stopped. Please try again.", onDevice: onDevice)
                }
            }
        }
    }

    private func stopSpeechToText() {
        if speechAudioEngine.isRunning { speechAudioEngine.stop() }
        if speechTapInstalled {
            speechAudioEngine.inputNode.removeTap(onBus: 0)
            speechTapInstalled = false
        }
        speechRecognitionRequest?.endAudio()
    }

    private func finishSpeechToText(cancelTask: Bool) {
        // AVAudioSession is shared by dictation and the native call engine.
        // Do not deactivate it when this is only a lifecycle cleanup and
        // speech recognition never acquired the microphone. Doing so while a
        // CallKit call is live leaves its timer running with silent media.
        let ownedAudioSession = speechRecognitionTask != nil
            || speechRecognitionRequest != nil
            || speechAudioEngine.isRunning
            || speechTapInstalled
        stopSpeechToText()
        if cancelTask { speechRecognitionTask?.cancel() }
        speechRecognitionTask = nil
        speechRecognitionRequest = nil
        if ownedAudioSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func cancelSpeechToText(notifyPage: Bool) {
        // Invalidate the active task before cancelling it. SFSpeechRecognizer
        // may still invoke its closure after cancel(), and that stale callback
        // must never stop or overwrite a newer segment.
        speechRecognitionGeneration &+= 1
        let wasActive = speechRecognitionTask != nil || speechAudioEngine.isRunning
        finishSpeechToText(cancelTask: true)
        if notifyPage && wasActive {
            emitSpeechToText(state: "cancelled", onDevice: false)
        }
    }

    private func pcmWaveData(_ pcm: Data, sampleRate: Int) -> Data {
        var wave = Data()
        func appendASCII(_ value: String) { wave.append(value.data(using: .ascii)!) }
        func appendUInt16(_ value: UInt16) { var little = value.littleEndian; wave.append(Data(bytes: &little, count: 2)) }
        func appendUInt32(_ value: UInt32) { var little = value.littleEndian; wave.append(Data(bytes: &little, count: 4)) }
        appendASCII("RIFF"); appendUInt32(UInt32(36 + pcm.count)); appendASCII("WAVE")
        appendASCII("fmt "); appendUInt32(16); appendUInt16(1); appendUInt16(1)
        appendUInt32(UInt32(sampleRate)); appendUInt32(UInt32(sampleRate * 2)); appendUInt16(2); appendUInt16(16)
        appendASCII("data"); appendUInt32(UInt32(pcm.count)); wave.append(pcm)
        return wave
    }

    private func emitVoiceTranscript(requestId: String, state: String, text: String = "", error: String = "", onDevice: Bool) {
        emit(name: "vaultlix:voice-transcript", detail: [
            "requestId": requestId, "state": state, "text": text, "error": error, "onDevice": onDevice
        ])
    }

    private func finishVoiceTranscript(requestId: String) {
        voiceTranscriptTasks[requestId] = nil
        if let url = voiceTranscriptFiles.removeValue(forKey: requestId) { try? FileManager.default.removeItem(at: url) }
    }

    private func transcribeVoiceNote(requestId: String, pcmBase64: String, sampleRate: Int, localeIdentifier: String) {
        guard requestId.range(of: "^[A-Za-z0-9-]{1,80}$", options: .regularExpression) != nil,
              pcmBase64.count <= 20_000_000,
              sampleRate == 16000,
              let pcm = Data(base64Encoded: pcmBase64), !pcm.isEmpty else { return }
        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            DispatchQueue.main.async {
                guard let self else { return }
                guard status == .authorized else {
                    self.emitVoiceTranscript(requestId: requestId, state: "error", error: "Speech recognition permission is required.", onDevice: false)
                    return
                }
                let locale = localeIdentifier.isEmpty ? Locale.current : Locale(identifier: localeIdentifier)
                guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
                    self.emitVoiceTranscript(requestId: requestId, state: "error", error: "Transcription is not available for this language.", onDevice: false)
                    return
                }
                let url = FileManager.default.temporaryDirectory.appendingPathComponent("vaultlix-transcript-\(UUID().uuidString).wav")
                do { try self.pcmWaveData(pcm, sampleRate: sampleRate).write(to: url, options: .atomic) }
                catch {
                    self.emitVoiceTranscript(requestId: requestId, state: "error", error: "Transcript could not be created.", onDevice: false)
                    return
                }
                let request = SFSpeechURLRecognitionRequest(url: url)
                request.shouldReportPartialResults = false
                if #available(iOS 16.0, *) { request.addsPunctuation = true }
                let onDevice = recognizer.supportsOnDeviceRecognition
                request.requiresOnDeviceRecognition = onDevice
                self.voiceTranscriptFiles[requestId] = url
                self.voiceTranscriptTasks[requestId] = recognizer.recognitionTask(with: request) { [weak self] result, recognitionError in
                    DispatchQueue.main.async {
                        guard let self else { return }
                        if let result, result.isFinal {
                            self.emitVoiceTranscript(requestId: requestId, state: "final", text: result.bestTranscription.formattedString, onDevice: onDevice)
                            self.finishVoiceTranscript(requestId: requestId)
                        } else if recognitionError != nil {
                            self.emitVoiceTranscript(requestId: requestId, state: "error", error: "No speech could be recognized.", onDevice: onDevice)
                            self.finishVoiceTranscript(requestId: requestId)
                        }
                    }
                }
            }
        }
    }

    private func emitVideoCompression(requestId: String, data: Data? = nil, mime: String? = nil) {
        DispatchQueue.main.async { [weak self] in
            var detail: [String: Any] = ["requestId": requestId, "ok": data != nil]
            if let data, let mime {
                detail["base64"] = data.base64EncodedString()
                detail["mime"] = mime
            }
            self?.emit(name: "vaultlix:video-compression-result", detail: detail)
        }
    }

    // Source videos up to 150MB are allowed through — the exported result
    // must still land at or under 100MB (see attemptVideoExport below); that
    // output ceiling, not this input one, is what a message can actually
    // carry.
    private static let maxChunkedVideoSourceBytes = 150 * 1024 * 1024
    private static let maxCompressedVideoBytes = 100 * 1024 * 1024

    private func beginVideoCompression(requestId: String, filename: String, totalBytes: Int, mime: String) {
        chunkedVideoUploadQueue.async { [weak self] in
            guard let self,
                  requestId.count <= 80, !requestId.isEmpty,
                  totalBytes > 0, totalBytes <= Self.maxChunkedVideoSourceBytes,
                  self.chunkedVideoUploads[requestId] == nil else { return }
            let extensionSource = (filename as NSString).pathExtension.lowercased()
            let inputExtension = ["mov", "mp4", "m4v"].contains(extensionSource) ? extensionSource : "mov"
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("vaultlix-compress-\(UUID().uuidString).\(inputExtension)")
            guard FileManager.default.createFile(atPath: url.path, contents: nil),
                  let handle = try? FileHandle(forWritingTo: url) else { return }
            self.chunkedVideoUploads[requestId] = ChunkedVideoUpload(
                url: url, handle: handle, expectedTotalBytes: totalBytes, writtenBytes: 0, mime: mime)
        }
    }

    private func appendVideoCompressionChunk(requestId: String, chunkBase64: String) {
        chunkedVideoUploadQueue.async { [weak self] in
            guard let self, var upload = self.chunkedVideoUploads[requestId] else { return }
            // A chunk that doesn't decode, or would overrun the size this
            // upload was opened for, means the two sides disagree about what
            // is being sent — abandon it rather than write something a later
            // finish call could mistake for a complete, trustworthy file.
            guard let data = Data(base64Encoded: chunkBase64), !data.isEmpty,
                  upload.writtenBytes + data.count <= upload.expectedTotalBytes else {
                self.cleanupChunkedUpload(requestId: requestId)
                self.emitVideoCompression(requestId: requestId)
                return
            }
            upload.handle.write(data)
            upload.writtenBytes += data.count
            self.chunkedVideoUploads[requestId] = upload
        }
    }

    private func cancelVideoCompression(requestId: String) {
        chunkedVideoUploadQueue.async { [weak self] in self?.cleanupChunkedUpload(requestId: requestId) }
    }

    // Must only ever be called while already running on chunkedVideoUploadQueue.
    private func cleanupChunkedUpload(requestId: String) {
        guard let upload = chunkedVideoUploads.removeValue(forKey: requestId) else { return }
        try? upload.handle.close()
        try? FileManager.default.removeItem(at: upload.url)
    }

    private func finishVideoCompression(requestId: String) {
        chunkedVideoUploadQueue.async { [weak self] in
            guard let self, let upload = self.chunkedVideoUploads.removeValue(forKey: requestId) else { return }
            try? upload.handle.close()
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.exportChunkedVideo(requestId: requestId, inputURL: upload.url, originalSize: upload.writtenBytes)
            }
        }
    }

    private func exportChunkedVideo(requestId: String, inputURL: URL, originalSize: Int) {
        defer { try? FileManager.default.removeItem(at: inputURL) }
        let asset = AVURLAsset(url: inputURL)
        let compatible = AVAssetExportSession.exportPresets(compatibleWith: asset)
        // 720p first; if that still doesn't fit under the 100MB ceiling, one
        // more attempt at a visibly lower resolution rather than giving up
        // outright — never falling back to the untouched original is only
        // safe because this retry exists.
        let tiers = [AVAssetExportPreset1280x720, AVAssetExportPreset640x480, AVAssetExportPresetMediumQuality]
            .filter { compatible.contains($0) }
        let presets = tiers.isEmpty ? [AVAssetExportPresetMediumQuality] : tiers
        attemptVideoExport(asset: asset, presets: presets, index: 0, requestId: requestId, originalSize: originalSize)
    }

    private func attemptVideoExport(asset: AVURLAsset, presets: [String], index: Int, requestId: String, originalSize: Int) {
        guard index < presets.count else { emitVideoCompression(requestId: requestId); return }
        let outputURL = FileManager.default.temporaryDirectory.appendingPathComponent("vaultlix-compress-\(UUID().uuidString).mp4")
        guard let exporter = AVAssetExportSession(asset: asset, presetName: presets[index]),
              exporter.supportedFileTypes.contains(.mp4) else {
            attemptVideoExport(asset: asset, presets: presets, index: index + 1, requestId: requestId, originalSize: originalSize)
            return
        }
        exporter.outputURL = outputURL
        exporter.outputFileType = .mp4
        exporter.shouldOptimizeForNetworkUse = true
        exporter.exportAsynchronously { [weak self] in
            defer { try? FileManager.default.removeItem(at: outputURL) }
            guard exporter.status == .completed,
                  let compressed = try? Data(contentsOf: outputURL),
                  !compressed.isEmpty,
                  compressed.count < originalSize,
                  compressed.count <= Self.maxCompressedVideoBytes else {
                self?.attemptVideoExport(asset: asset, presets: presets, index: index + 1, requestId: requestId, originalSize: originalSize)
                return
            }
            self?.emitVideoCompression(requestId: requestId, data: compressed, mime: "video/mp4")
        }
    }

    private func showNativeVideoViews(remote: Bool) {
        guard let root = window?.rootViewController?.view else { return }
        // Video owns an opaque native canvas. A transparent WebView above the
        // renderer exposed the chat and matrix while video started or paused.
        if nativeVideoBackdropView.superview == nil {
            nativeVideoBackdropView.frame = root.bounds
            nativeVideoBackdropView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            nativeVideoBackdropView.backgroundColor = UIColor(red: 0.12, green: 0.06, blue: 0.09, alpha: 1)
            nativeVideoBackdropView.isUserInteractionEnabled = false
            root.addSubview(nativeVideoBackdropView)
        }
        if nativeRemoteVideoView.superview == nil {
            nativeRemoteVideoView.videoContentMode = .scaleAspectFill
            nativeRemoteVideoView.backgroundColor = .black
            nativeRemoteVideoView.layer.cornerRadius = 0
            nativeRemoteVideoView.clipsToBounds = true
            nativeRemoteVideoView.isUserInteractionEnabled = true
            nativeRemoteVideoView.addGestureRecognizer(UITapGestureRecognizer(
                target: self, action: #selector(toggleNativeVideoControlsVisibility)
            ))
            root.addSubview(nativeRemoteVideoView)
        }
        if nativeLocalVideoView.superview == nil {
            nativeLocalVideoView.videoContentMode = .scaleAspectFill
            nativeLocalVideoView.backgroundColor = UIColor(white: 0.08, alpha: 1)
            nativeLocalVideoView.layer.cornerRadius = 13
            nativeLocalVideoView.clipsToBounds = true
            nativeLocalVideoView.isUserInteractionEnabled = true
            nativeLocalVideoView.addGestureRecognizer(UIPanGestureRecognizer(
                target: self, action: #selector(dragNativeLocalVideo(_:))
            ))
            root.addSubview(nativeLocalVideoView)
        }
        installNativeVideoPausedViewIfNeeded(in: root)
        installNativeVideoControlsIfNeeded(in: root)
        let safe = root.safeAreaInsets
        // Remote video is the full call canvas; local video remains a native PiP.
        nativeRemoteVideoView.frame = root.bounds
        if !nativeLocalVideoWasMoved {
            nativeLocalVideoView.frame = CGRect(x: root.bounds.width - 112, y: safe.top + 64, width: 96, height: 136)
        }
        nativeRemoteVideoView.isHidden = !remote
        nativeLocalVideoView.isHidden = nativeLocalVideoTrack == nil
        root.bringSubviewToFront(nativeVideoBackdropView)
        root.bringSubviewToFront(nativeRemoteVideoView)
        nativeVideoPausedView.isHidden = remote
        if !remote { root.bringSubviewToFront(nativeVideoPausedView) }
        root.bringSubviewToFront(nativeLocalVideoView)
        root.bringSubviewToFront(nativeVideoControlsView)
        updateNativeVideoControls()
    }

    @objc private func toggleNativeVideoControlsVisibility() {
        nativeVideoControlsHidden.toggle()
        if !nativeVideoControlsHidden { nativeVideoControlsView.isHidden = false }
        UIView.animate(withDuration: 0.2, animations: {
            self.nativeVideoControlsView.alpha = self.nativeVideoControlsHidden ? 0 : 1
        }, completion: { _ in
            self.nativeVideoControlsView.isHidden = self.nativeVideoControlsHidden
        })
    }

    @objc private func dragNativeLocalVideo(_ gesture: UIPanGestureRecognizer) {
        guard let root = nativeLocalVideoView.superview else { return }
        let translation = gesture.translation(in: root)
        nativeLocalVideoView.center = CGPoint(
            x: nativeLocalVideoView.center.x + translation.x,
            y: nativeLocalVideoView.center.y + translation.y
        )
        gesture.setTranslation(.zero, in: root)
        nativeLocalVideoWasMoved = true

        let safe = root.safeAreaInsets
        let halfWidth = nativeLocalVideoView.bounds.width / 2
        let halfHeight = nativeLocalVideoView.bounds.height / 2
        let minX = 12 + halfWidth
        let maxX = root.bounds.width - 12 - halfWidth
        let minY = safe.top + 12 + halfHeight
        let maxY = root.bounds.height - safe.bottom - 12 - halfHeight
        nativeLocalVideoView.center.x = min(max(nativeLocalVideoView.center.x, minX), maxX)
        nativeLocalVideoView.center.y = min(max(nativeLocalVideoView.center.y, minY), maxY)

        if gesture.state == .ended || gesture.state == .cancelled {
            let snapX = nativeLocalVideoView.center.x < root.bounds.midX ? minX : maxX
            UIView.animate(withDuration: 0.2) { self.nativeLocalVideoView.center.x = snapX }
        }
    }

    private func installNativeVideoPausedViewIfNeeded(in root: UIView) {
        guard nativeVideoPausedView.superview == nil else { return }
        nativeVideoPausedView.frame = root.bounds
        nativeVideoPausedView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        nativeVideoPausedView.backgroundColor = UIColor(red: 0.12, green: 0.06, blue: 0.09, alpha: 1)
        nativeVideoPausedView.isUserInteractionEnabled = false

        nativeVideoPausedIcon.image = UIImage(systemName: "video.slash.fill")
        nativeVideoPausedIcon.tintColor = UIColor.white.withAlphaComponent(0.82)
        nativeVideoPausedIcon.contentMode = .scaleAspectFit
        nativeVideoPausedIcon.translatesAutoresizingMaskIntoConstraints = false
        nativeVideoPausedIcon.widthAnchor.constraint(equalToConstant: 42).isActive = true
        nativeVideoPausedIcon.heightAnchor.constraint(equalToConstant: 42).isActive = true

        nativeVideoPausedLabel.text = "Video paused"
        nativeVideoPausedLabel.textColor = UIColor.white.withAlphaComponent(0.9)
        nativeVideoPausedLabel.font = .systemFont(ofSize: 17, weight: .semibold)
        nativeVideoPausedLabel.textAlignment = .center

        let stack = UIStackView(arrangedSubviews: [nativeVideoPausedIcon, nativeVideoPausedLabel])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        nativeVideoPausedView.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: nativeVideoPausedView.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: nativeVideoPausedView.centerYAnchor, constant: -20),
        ])
        root.addSubview(nativeVideoPausedView)
    }

    private func updateNativeVideoPlaceholder(waiting: Bool) {
        nativeVideoPausedIcon.image = UIImage(systemName: waiting ? "video.fill" : "video.slash.fill")
        nativeVideoPausedLabel.text = waiting ? "Connecting video…" : "Video paused"
    }

    private func presentNativeVideoConsentPrompt() {
        guard pendingNativeVideoConsentRequest else { return }
        guard window?.windowScene?.activationState == .foregroundActive else {
            postNativeVideoRequestNotification()
            return
        }
        UNUserNotificationCenter.current().removeDeliveredNotifications(
            withIdentifiers: [nativeVideoRequestNotificationID]
        )
        guard nativeVideoConsentAlert == nil,
              let root = window?.rootViewController else { return }
        let alert = UIAlertController(
            title: "Switch to video?",
            message: "Your contact wants to turn on video. Turn on your camera?",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Not now", style: .cancel) { [weak self] _ in
            self?.pendingNativeVideoConsentRequest = false
            self?.nativeVideoConsentAlert = nil
            VaultlixCallManager.shared.respondToVideoRequestFromWeb(roomCode: "", accepted: false) { _ in }
            self?.hideNativeVideoViews()
        })
        alert.addAction(UIAlertAction(title: "Turn on camera", style: .default) { [weak self] _ in
            self?.pendingNativeVideoConsentRequest = false
            self?.nativeVideoConsentAlert = nil
            VaultlixCallManager.shared.respondToVideoRequestFromWeb(roomCode: "", accepted: true) { success in
                guard !success else { return }
                self?.hideNativeVideoViews()
                self?.emit(name: "vaultlix:native-video-state", detail: ["success": false])
            }
        })
        nativeVideoConsentAlert = alert
        var presenter = root
        while let presented = presenter.presentedViewController { presenter = presented }
        presenter.present(alert, animated: true)
    }

    /// iOS does not allow an app to present its camera-consent UI above the
    /// lock screen after a CallKit answer. Surface the request as a local
    /// notification instead, retain it natively, and show the real accept /
    /// decline prompt as soon as the user unlocks Vaultlix.
    private func postNativeVideoRequestNotification() {
        let content = UNMutableNotificationContent()
        content.title = "Vaultlix"
        content.body = "Video requested — unlock Vaultlix to accept."
        content.sound = UNNotificationSound(named: UNNotificationSoundName("vault_tone_glow.caf"))
        content.userInfo["videoRequest"] = true
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(
                identifier: nativeVideoRequestNotificationID,
                content: content,
                trigger: nil
            )
        )
    }

    private func installNativeVideoControlsIfNeeded(in root: UIView) {
        guard nativeVideoControlsView.superview == nil else { return }
        nativeVideoControlsView.layer.cornerRadius = 30
        nativeVideoControlsView.clipsToBounds = true
        nativeVideoControlsView.autoresizingMask = [.flexibleWidth, .flexibleTopMargin]
        nativeVideoControlsView.frame = CGRect(
            x: 14,
            y: root.bounds.height - root.safeAreaInsets.bottom - 82,
            width: root.bounds.width - 28,
            height: 66
        )

        configureNativeVideoButton(nativeMuteButton, title: "Mute", symbol: "mic.fill", action: #selector(toggleNativeVideoMute))
        configureNativeVideoButton(nativeRouteButton, title: "Audio", symbol: "speaker.wave.2.fill", action: #selector(cycleNativeVideoRoute))
        configureNativeVideoButton(nativeCameraButton, title: "Video", symbol: "video.fill", action: #selector(toggleNativeVideoCamera))
        configureNativeVideoButton(nativeFlipButton, title: "Flip", symbol: "arrow.triangle.2.circlepath.camera.fill", action: #selector(flipNativeVideoCamera))
        configureNativeVideoButton(nativeEndButton, title: "End", symbol: "phone.down.fill", action: #selector(endNativeVideoCall))
        nativeEndButton.tintColor = UIColor(red: 0.95, green: 0.30, blue: 0.40, alpha: 1)

        let stack = UIStackView(arrangedSubviews: [
            nativeMuteButton, nativeRouteButton, nativeCameraButton, nativeFlipButton, nativeEndButton,
        ])
        stack.axis = .horizontal
        stack.alignment = .fill
        stack.distribution = .fillEqually
        stack.translatesAutoresizingMaskIntoConstraints = false
        nativeVideoControlsView.contentView.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: nativeVideoControlsView.contentView.leadingAnchor, constant: 6),
            stack.trailingAnchor.constraint(equalTo: nativeVideoControlsView.contentView.trailingAnchor, constant: -6),
            stack.topAnchor.constraint(equalTo: nativeVideoControlsView.contentView.topAnchor, constant: 4),
            stack.bottomAnchor.constraint(equalTo: nativeVideoControlsView.contentView.bottomAnchor, constant: -4),
        ])
        root.addSubview(nativeVideoControlsView)
    }

    private func configureNativeVideoButton(_ button: UIButton, title: String, symbol: String, action: Selector) {
        var configuration = UIButton.Configuration.plain()
        configuration.image = UIImage(systemName: symbol)
        configuration.title = title
        configuration.imagePlacement = .top
        configuration.imagePadding = 3
        configuration.baseForegroundColor = .white
        configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = .systemFont(ofSize: 10, weight: .medium)
            return outgoing
        }
        button.configuration = configuration
        button.addTarget(self, action: action, for: .touchUpInside)
    }

    private func updateNativeVideoControls() {
        let muteSymbol = nativeVideoMuted ? "mic.slash.fill" : "mic.fill"
        nativeMuteButton.configuration?.image = UIImage(systemName: muteSymbol)
        nativeMuteButton.configuration?.title = nativeVideoMuted ? "Unmute" : "Mute"
        nativeCameraButton.configuration?.image = UIImage(systemName: nativeLocalVideoEnabled ? "video.slash.fill" : "video.fill")
        nativeCameraButton.configuration?.title = nativeLocalVideoEnabled ? "Stop" : "Video"
        let route = VaultlixCallManager.shared.currentAudioRoute()
        nativeRouteButton.configuration?.image = UIImage(systemName:
            route == "bluetooth" ? "airpodspro" : (route == "speaker" ? "speaker.wave.3.fill" : "iphone"))
        nativeRouteButton.configuration?.title = route == "bluetooth" ? "Bluetooth" : (route == "speaker" ? "Speaker" : "Phone")
    }

    @objc private func toggleNativeVideoMute() {
        nativeVideoMuted.toggle()
        VaultlixCallManager.shared.setMutedFromWeb(roomCode: "", muted: nativeVideoMuted)
        updateNativeVideoControls()
    }

    @objc private func cycleNativeVideoRoute() {
        let manager = VaultlixCallManager.shared
        let current = manager.currentAudioRoute()
        let next: String
        if manager.isBluetoothAudioAvailable() {
            next = current == "bluetooth" ? "speaker" : (current == "speaker" ? "phone" : "bluetooth")
        } else {
            next = current == "speaker" ? "phone" : "speaker"
        }
        _ = manager.setAudioRoute(next)
        updateNativeVideoControls()
    }

    @objc private func toggleNativeVideoCamera() {
        let desired = !nativeLocalVideoEnabled
        // The engine publishes the authoritative state after consent and
        // camera startup complete. Do not optimistically flip the button:
        // a request that is still waiting for the peer is not yet live video.
        VaultlixCallManager.shared.setVideoFromWeb(roomCode: "", enabled: desired) { _ in }
    }

    @objc private func flipNativeVideoCamera() {
        VaultlixCallManager.shared.switchCameraFromWeb(roomCode: "") { _ in }
    }

    @objc private func endNativeVideoCall() {
        VaultlixCallManager.shared.endActiveNativeCall()
    }

    private func hideNativeVideoViews() {
        pendingNativeVideoConsentRequest = false
        UNUserNotificationCenter.current().removeDeliveredNotifications(
            withIdentifiers: [nativeVideoRequestNotificationID]
        )
        nativeVideoConsentAlert?.dismiss(animated: false)
        nativeVideoConsentAlert = nil
        if let track = nativeRemoteVideoTrack { track.remove(nativeRemoteVideoView) }
        if let track = nativeLocalVideoTrack { track.remove(nativeLocalVideoView) }
        nativeRemoteVideoTrack = nil
        nativeLocalVideoTrack = nil
        nativeRemoteVideoView.removeFromSuperview()
        nativeLocalVideoView.removeFromSuperview()
        nativeVideoBackdropView.removeFromSuperview()
        nativeVideoPausedView.removeFromSuperview()
        nativeVideoControlsView.removeFromSuperview()
        nativeVideoMuted = false
        nativeLocalVideoEnabled = false
        nativeVideoSessionActive = false
        nativeVideoControlsHidden = false
        nativeVideoControlsView.alpha = 1
        nativeVideoControlsView.isHidden = false
        nativeLocalVideoWasMoved = false
    }

    private func flushPendingCallActions() {
        // NativeWebRTCCallEngine sends answer/decline/hang-up acknowledgements
        // itself while the device is locked. These queued actions are only
        // for mirroring native state into the WebView UI. Evaluating JS while
        // WKWebView is background-suspended can report no useful error yet
        // discard the event; consuming it here permanently loses rows such as
        // "Missed call". Keep the queue intact until the scene is foreground.
        guard webReady,
              window?.windowScene?.activationState == .foregroundActive else { return }
        for action in VaultlixCallManager.shared.consumePendingActions() {
            emit(name: "vaultlix:call-action", detail: action)
            // A locked/background call can activate the scene before the
            // encrypted room list is restored. Missed events are additive and
            // carry a stable call ID, so replay only those across the short
            // startup window. The web client deduplicates the history row.
            if (action["action"] as? String) == "missed" {
                for delay in [2.0, 5.0, 9.0] {
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                        guard let self,
                              self.window?.windowScene?.activationState == .foregroundActive else { return }
                        self.emit(name: "vaultlix:call-action", detail: action)
                    }
                }
            }
        }
    }

    /// `routeOverride` is the route just requested. Choosing a Bluetooth or
    /// phone input moves the output a moment after the call returns, so the
    /// immediate reading can still show the old one; the route-change
    /// notification emits again with the real route once it settles.
    private func emitSpeakerState(success: Bool, routeOverride: String? = nil) {
        let manager = VaultlixCallManager.shared
        let route = (success ? routeOverride : nil) ?? manager.currentAudioRoute()
        emit(name: "vaultlix:call-audio-route", detail: [
            "available": true,
            "speakerOn": route == "speaker",
            "route": route,
            "bluetoothAvailable": manager.isBluetoothAudioAvailable(),
            "success": success,
        ])
    }

    private func topViewController(from controller: UIViewController?) -> UIViewController? {
        if let navigation = controller as? UINavigationController {
            return topViewController(from: navigation.visibleViewController)
        }
        if let tabs = controller as? UITabBarController {
            return topViewController(from: tabs.selectedViewController)
        }
        if let presented = controller?.presentedViewController {
            return topViewController(from: presented)
        }
        return controller
    }

    private func presentShareImage(_ fileURL: URL, shareURL: URL? = nil, shareText: String? = nil) {
        guard let presenter = topViewController(from: window?.rootViewController),
              presenter.viewIfLoaded?.window != nil else {
            emit(name: "vaultlix:share-image-failed", detail: [:])
            return
        }
        if presenter is UIActivityViewController {
            emit(name: "vaultlix:share-image-presented", detail: [:])
            return
        }
        let caption = validShareImageText(shareText, containing: shareURL) ?? shareURL?.absoluteString
        var activityItems: [Any] = [fileURL]
        if let caption { activityItems.append(caption) }
        let sheet = UIActivityViewController(activityItems: activityItems, applicationActivities: nil)
        sheet.completionWithItemsHandler = { [weak self] _, _, _, _ in
            // The prepared private-number card is deliberately retained for
            // instant repeat sharing. Conversation media uses unique URLs and
            // must be removed as soon as the receiving activity finishes.
            guard self?.preparedShareImageURL != fileURL else { return }
            try? FileManager.default.removeItem(at: fileURL)
        }
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
        }
        presenter.present(sheet, animated: true) { [weak self] in
            self?.emit(name: "vaultlix:share-image-presented", detail: [:])
        }
    }

    private func validNumberCardShareURL(_ value: Any?) -> URL? {
        guard let raw = value as? String,
              let url = URL(string: raw),
              url.scheme?.lowercased() == "https",
              url.host?.lowercased() == "vaultlix.com" else { return nil }
        let path = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let validNumber = (6...10).contains(path.count)
            && path.first.map({ "23456789".contains($0) }) == true
            && path.allSatisfy({ $0.isNumber })
        let inviteParts = path.split(separator: "/")
        let validInvite = inviteParts.count == 2
            && inviteParts[0] == "invite"
            && inviteParts[1].count == 6
            && inviteParts[1].allSatisfy({ "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains($0) })
        guard validNumber || validInvite else { return nil }
        return url
    }

    private func validShareImageText(_ value: String?, containing shareURL: URL?) -> String? {
        guard let shareURL,
              let text = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty, text.count <= 500,
              text.contains(shareURL.absoluteString) else { return nil }
        return text
    }

    private func presentSaveFile(_ fileURL: URL) {
        guard let presenter = topViewController(from: window?.rootViewController),
              presenter.viewIfLoaded?.window != nil else {
            try? FileManager.default.removeItem(at: fileURL)
            emit(name: "vaultlix:share-image-failed", detail: [:])
            return
        }
        let picker = UIDocumentPickerViewController(forExporting: [fileURL], asCopy: true)
        picker.delegate = self
        pendingDocumentExportURL = fileURL
        presenter.present(picker, animated: true)
    }

    private func saveImageToPhotos(_ fileURL: URL) {
        let finish: (Bool) -> Void = { [weak self] success in
            DispatchQueue.main.async {
                try? FileManager.default.removeItem(at: fileURL)
                self?.emit(name: success ? "vaultlix:media-saved" : "vaultlix:media-save-failed",
                           detail: success ? ["destination":"photos"] : [:])
            }
        }
        let writeAsset = {
            PHPhotoLibrary.shared().performChanges({
                let request = PHAssetCreationRequest.forAsset()
                request.addResource(with: .photo, fileURL: fileURL, options: nil)
            }, completionHandler: { success, _ in finish(success) })
        }
        if #available(iOS 14, *) {
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                if status == .authorized || status == .limited { writeAsset() }
                else { finish(false) }
            }
        } else {
            PHPhotoLibrary.requestAuthorization { status in
                if status == .authorized { writeAsset() }
                else { finish(false) }
            }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        clearPendingDocumentExport()
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        clearPendingDocumentExport()
    }

    private func clearPendingDocumentExport() {
        guard let fileURL = pendingDocumentExportURL else { return }
        pendingDocumentExportURL = nil
        try? FileManager.default.removeItem(at: fileURL)
    }

    // System editor requires an explicit Save; never writes the address book silently.
    private func presentAddContact(_ fields: [String: Any]) {
        guard let presenter = topViewController(from: window?.rootViewController),
              presenter.viewIfLoaded?.window != nil else {
            emit(name: "vaultlix:contact-add-failed", detail: [:]); return
        }
        let contact = CNMutableContact()
        contact.givenName = String(((fields["name"] as? String) ?? "Shared contact").prefix(500))
        contact.organizationName = String(((fields["company"] as? String) ?? "").prefix(500))
        contact.phoneNumbers = ((fields["phones"] as? [String]) ?? []).prefix(20).map {
            CNLabeledValue(label: CNLabelPhoneNumberMain, value: CNPhoneNumber(stringValue: String($0.prefix(500))))
        }
        contact.emailAddresses = ((fields["emails"] as? [String]) ?? []).prefix(20).map {
            CNLabeledValue(label: CNLabelOther, value: String($0.prefix(500)) as NSString)
        }
        let controller = CNContactViewController(forNewContact: contact)
        controller.delegate = self
        let navigation = UINavigationController(rootViewController: controller)
        navigation.view.tintColor = UIColor(red: 104/255, green: 44/255, blue: 67/255, alpha: 1)
        presenter.present(navigation, animated: true)
    }

    func contactViewController(_ viewController: CNContactViewController, didCompleteWith contact: CNContact?) {
        viewController.navigationController?.dismiss(animated: true)
    }

    private func presentOpenFile(_ fileURL: URL) {
        guard let presenter = topViewController(from: window?.rootViewController),
              presenter.viewIfLoaded?.window != nil else {
            try? FileManager.default.removeItem(at: fileURL)
            emit(name: "vaultlix:share-image-failed", detail: [:])
            return
        }
        let controller = UIDocumentInteractionController(url: fileURL)
        controller.delegate = self
        documentInteractionController = controller
        pendingOpenFileURL = fileURL
        if !controller.presentOpenInMenu(from: presenter.view.bounds, in: presenter.view, animated: true) {
            clearPendingOpenFile()
        }
    }

    func documentInteractionControllerDidDismissOpenInMenu(_ controller: UIDocumentInteractionController) {
        clearPendingOpenFile()
    }

    private func clearPendingOpenFile() {
        if let fileURL = pendingOpenFileURL { try? FileManager.default.removeItem(at: fileURL) }
        pendingOpenFileURL = nil
        documentInteractionController = nil
    }

    private func presentNativeVideo(dataURL: String, filename: String) {
        guard dataURL.hasPrefix("data:video/"),
              dataURL.count <= 144_000_000,
              let marker = dataURL.range(of: ";base64,"),
              let data = Data(base64Encoded: String(dataURL[marker.upperBound...])),
              !data.isEmpty, data.count <= 100 * 1024 * 1024,
              let presenter = topViewController(from: window?.rootViewController),
              presenter.viewIfLoaded?.window != nil else {
            emit(name: "vaultlix:native-media-failed", detail: [:])
            return
        }
        nativeMediaPlayer?.player?.pause()
        nativeMediaPlayer?.dismiss(animated: false)
        if let oldURL = pendingNativePlaybackURL { try? FileManager.default.removeItem(at: oldURL) }

        let requestedExtension = (filename as NSString).pathExtension.lowercased()
        let fileExtension = ["mp4", "mov", "m4v"].contains(requestedExtension) ? requestedExtension : "mp4"
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("vaultlix-play-\(UUID().uuidString).\(fileExtension)")
        do {
            try data.write(to: fileURL, options: .atomic)
            let controller = AVPlayerViewController()
            controller.player = AVPlayer(url: fileURL)
            controller.showsPlaybackControls = true
            controller.presentationController?.delegate = self
            nativeMediaPlayer = controller
            pendingNativePlaybackURL = fileURL
            presenter.present(controller, animated: true) { [weak self, weak controller] in
                controller?.player?.play()
                self?.emit(name: "vaultlix:native-media-opened", detail: [:])
            }
        } catch {
            try? FileManager.default.removeItem(at: fileURL)
            emit(name: "vaultlix:native-media-failed", detail: [:])
        }
    }

    private func clearNativeMediaPlayer() {
        nativeMediaPlayer?.player?.pause()
        nativeMediaPlayer = nil
        if let fileURL = pendingNativePlaybackURL { try? FileManager.default.removeItem(at: fileURL) }
        pendingNativePlaybackURL = nil
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === nativeMediaPlayer else { return }
        clearNativeMediaPlayer()
    }

    private func setDocumentPreviewOpen(_ open: Bool) {
        AppDelegate.allowsDocumentRotation = open
        guard let windowScene = window?.windowScene else { return }
        if #available(iOS 16.0, *) {
            window?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
            let orientations: UIInterfaceOrientationMask = (open || UIDevice.current.userInterfaceIdiom == .pad)
                ? [.portrait, .landscapeLeft, .landscapeRight]
                : .portrait
            windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: orientations))
        } else {
            UIViewController.attemptRotationToDeviceOrientation()
        }
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == "vaultlixCall",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
#if DEBUG
        if action == "debugMacCall",
           ProcessInfo.processInfo.isiOSAppOnMac,
           let stage = body["stage"] as? String,
           stage.range(of: "^[a-z0-9-]{1,48}$", options: .regularExpression) != nil {
            let callState = (body["callState"] as? String) ?? "none"
            let socketState = (body["socketState"] as? NSNumber)?.intValue ?? -1
            let hidden = (body["hidden"] as? Bool) ?? false
            let extra = (body["extra"] as? String) ?? ""
            // `notice` is persisted by unified logging. Debug-level entries
            // are commonly memory-only on macOS, which made a completed
            // physical-device test leave no diagnostics to inspect afterward.
            Logger(subsystem: "com.vaultlix.app", category: "MacCall").notice(
                "stage=\(stage, privacy: .public) call=\(callState, privacy: .public) socket=\(socketState, privacy: .public) hidden=\(hidden, privacy: .public) extra=\(extra, privacy: .public)"
            )
            return
        }
#endif
        if action == "nexaVoice" {
            guard message.frameInfo.isMainFrame,
                  let host = message.frameInfo.request.url?.host, ["vaultlix.com", "www.vaultlix.com", "valuted.in", "www.valuted.in"].contains(host),
                  let payload = body["payload"] as? String, payload.utf8.count <= 48000,
                  let bytes = payload.data(using: .utf8), let data = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] else { return }
            nexaVoice?.command(data)
            return
        }
        if action == "ready" {
            webReady = true
            emit(name: "vaultlix:nexa-voice-capability", detail: ["available": true])
            emit(name: "vaultlix:contact-editor-capability", detail: ["available": true])
            emit(name: "vaultlix:app-state", detail: [
                "active": window?.windowScene?.activationState == .foregroundActive
            ])
            flushPendingBackgroundInboxMessages()
            flushPendingShareSentMessages()
            emit(name: "vaultlix:emoji-effect-capability", detail: ["available": true])
            emit(name: "vaultlix:speech-to-text-capability", detail: ["available": SFSpeechRecognizer() != nil])
            emit(name: "vaultlix:voice-transcript-capability", detail: ["available": SFSpeechRecognizer() != nil])
            emit(name: "vaultlix:secure-history-capability", detail: ["available": true])
            if let token = VaultlixCallManager.shared.voIPToken
                ?? UserDefaults.standard.string(forKey: "vaultlix.voipToken") {
                let environment = UserDefaults.standard.string(forKey: "vaultlix.voipEnvironment") ?? "production"
                emit(name: "vaultlix:voip-token", detail: ["token": token, "environment": environment])
            }
            flushPendingCallActions()
            flushPendingUniversalLink()
            flushPendingExternalShares()
            return
        }
        if action == "flushExternalShares" {
            flushPendingExternalShares()
            return
        }
        if action == "ackShareSent",
           let msgId = body["msgId"] as? String,
           msgId.range(of: "^[A-Fa-f0-9]{32}$", options: .regularExpression) != nil {
            UserDefaults(suiteName: "group.com.vaultlix.app")?
                .removeObject(forKey: "vaultlix.share-sent.v1." + msgId)
            return
        }
        if action == "syncShareExtension",
           let handles = body["handles"] as? [String] {
            let safeHandles = Array(Set(handles.filter {
                $0.range(of: "^[A-Za-z0-9_-]{16,64}$", options: .regularExpression) != nil
            })).sorted()
            let defaults = UserDefaults(suiteName: "group.com.vaultlix.app")
            defaults?.set(safeHandles, forKey: "vaultlix.share.recipient-handles.v1")
            if let config = body["appLock"] as? [String: Any],
               let salt = config["salt"] as? String,
               let verifier = config["verifier"] as? String,
               salt.count <= 128, verifier.count <= 128,
               let iterations = config["iterations"] as? NSNumber,
               let length = config["passcodeLength"] as? NSNumber,
               iterations.intValue >= 100_000, iterations.intValue <= 1_000_000,
               length.intValue >= 6, length.intValue <= 32 {
                defaults?.set([
                    "salt": salt, "verifier": verifier,
                    "iterations": iterations, "passcodeLength": length,
                ], forKey: "vaultlix.share.app-lock.v1")
            } else {
                defaults?.removeObject(forKey: "vaultlix.share.app-lock.v1")
            }
            return
        }
        if action == "requestEmojiEffectPermission" {
            // The page cannot reliably tell whether it is visible: WKWebView can keep reporting a
            // visible page under the lock screen / app-switcher cover, and the "inactive" event is a
            // script that may never run. Answer from the real scene state, read now.
            guard message.frameInfo.isMainFrame,
                  let requestId = body["requestId"] as? String,
                  requestId.range(of: "^[A-Za-z0-9-]{8,80}$", options: .regularExpression) != nil else { return }
            let allowed = window?.windowScene?.activationState == .foregroundActive
                && UIApplication.shared.applicationState == .active
                && appSwitcherPrivacyCover == nil
            emit(name: "vaultlix:emoji-effect-permission", detail: ["requestId": requestId, "allowed": allowed])
            return
        }
        if action == "startSpeechToText" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com" else { return }
            startSpeechToText(localeIdentifier: (body["locale"] as? String) ?? "")
            return
        }
        if action == "stopSpeechToText" {
            stopSpeechToText()
            return
        }
        if action == "cancelSpeechToText" {
            cancelSpeechToText(notifyPage: true)
            return
        }
        if action == "prepareVoiceNotePlayback" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com" else { return }
            VaultlixCallManager.shared.prepareVoiceNotePlayback()
            return
        }
        if action == "stopVoiceNotePlayback" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com" else { return }
            VaultlixCallManager.shared.stopVoiceNotePlayback()
            return
        }
        if action == "transcribeVoiceNote" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com",
                  let requestId = body["requestId"] as? String,
                  let pcmBase64 = body["pcmBase64"] as? String else { return }
            transcribeVoiceNote(
                requestId: requestId,
                pcmBase64: pcmBase64,
                sampleRate: (body["sampleRate"] as? NSNumber)?.intValue ?? 16000,
                localeIdentifier: (body["locale"] as? String) ?? ""
            )
            return
        }
        if action == "clearInstallInvite" {
            guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.host == "vaultlix.com" else { return }
            SharedInvite.clear()
            return
        }
        if action == "connectedHaptic" {
            let feedback = UIImpactFeedbackGenerator(style: .medium)
            feedback.prepare()
            feedback.impactOccurred()
            return
        }
        if action == "setDocumentPreviewOpen" {
            setDocumentPreviewOpen(body["open"] as? Bool ?? false)
            return
        }
        if action == "beginVideoCompression" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com",
                  let requestId = body["requestId"] as? String,
                  let totalBytes = body["totalBytes"] as? Int else { return }
            beginVideoCompression(
                requestId: requestId,
                filename: (body["filename"] as? String) ?? "vaultlix-video.mov",
                totalBytes: totalBytes,
                mime: (body["mime"] as? String) ?? "video/mp4"
            )
            return
        }
        if action == "appendVideoCompressionChunk" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com",
                  let requestId = body["requestId"] as? String,
                  let chunk = body["chunk"] as? String else { return }
            appendVideoCompressionChunk(requestId: requestId, chunkBase64: chunk)
            return
        }
        if action == "finishVideoCompression" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com",
                  let requestId = body["requestId"] as? String else { return }
            finishVideoCompression(requestId: requestId)
            return
        }
        if action == "cancelVideoCompression" {
            guard let requestId = body["requestId"] as? String else { return }
            cancelVideoCompression(requestId: requestId)
            return
        }
        if action == "playVideoOnMac",
           message.frameInfo.isMainFrame,
           message.frameInfo.securityOrigin.host == "vaultlix.com",
           let dataURL = body["dataUrl"] as? String {
            presentNativeVideo(
                dataURL: dataURL,
                filename: (body["filename"] as? String) ?? "vaultlix-video.mp4"
            )
            return
        }
        if action == "authenticateSensitiveAction" {
            // Acknowledge support before LocalAuthentication presents its
            // system sheet. The web UI uses this to distinguish a real
            // in-progress Face ID/passcode check from an older app build
            // that has the shared bridge but does not know this action.
            emit(name: "vaultlix:device-auth-result", detail: ["pending": true, "available": true])
            let context = LAContext()
            var policyError: NSError?
            guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &policyError) else {
                emit(name: "vaultlix:device-auth-result", detail: ["ok": false, "available": false])
                return
            }
            let reason = (body["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let promptReason = (reason?.isEmpty == false ? reason : nil) ?? "Open your Vaultlix recovery code"
            context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: promptReason
            ) { [weak self] success, _ in
                DispatchQueue.main.async {
                    self?.emit(name: "vaultlix:device-auth-result", detail: ["ok": success, "available": true])
                }
            }
            return
        }
        if action == "prepareShareImage" {
            guard let dataURL = body["dataUrl"] as? String,
                  dataURL.hasPrefix("data:image/png;base64,"),
                  dataURL.count <= 12_000_000,
                  let comma = dataURL.firstIndex(of: ","),
                  let data = Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...])),
                  !data.isEmpty, data.count <= 8_000_000 else {
                emit(name: "vaultlix:share-image-failed", detail: [:])
                return
            }
            let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("vaultlix-private-number.png")
            do {
                try data.write(to: fileURL, options: .atomic)
                preparedShareImageURL = fileURL
                preparedShareLinkURL = validNumberCardShareURL(body["shareUrl"])
                emit(name: "vaultlix:share-image-ready", detail: [:])
            } catch { emit(name: "vaultlix:share-image-failed", detail: [:]) }
            return
        }
        if action == "sharePreparedImage" {
            guard let fileURL = preparedShareImageURL else {
                emit(name: "vaultlix:share-image-failed", detail: [:])
                return
            }
            presentShareImage(fileURL, shareURL: preparedShareLinkURL)
            return
        }
        if action == "shareImage" {
            guard let dataURL = body["dataUrl"] as? String,
                  dataURL.hasPrefix("data:image/png;base64,"),
                  dataURL.count <= 12_000_000,
                  let comma = dataURL.firstIndex(of: ","),
                  let data = Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...])),
                  !data.isEmpty, data.count <= 8_000_000 else {
                emit(name: "vaultlix:share-image-failed", detail: [:])
                return
            }
            let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("vaultlix-private-number.png")
            do {
                try data.write(to: fileURL, options: .atomic)
                preparedShareImageURL = fileURL
                preparedShareLinkURL = validNumberCardShareURL(body["shareUrl"])
                let shareText = body["shareText"] as? String
                presentShareImage(fileURL, shareURL: preparedShareLinkURL, shareText: shareText)
            } catch { emit(name: "vaultlix:share-image-failed", detail: [:]) }
            return
        }
        if action == "shareMedia" {
            guard let dataURL = body["dataUrl"] as? String,
                  dataURL.hasPrefix("data:"),
                  dataURL.count <= 144_000_000,
                  let marker = dataURL.range(of: ";base64,"),
                  marker.lowerBound > dataURL.index(dataURL.startIndex, offsetBy: 5),
                  let data = Data(base64Encoded: String(dataURL[marker.upperBound...])),
                  !data.isEmpty, data.count <= 100 * 1024 * 1024 else {
                emit(name: "vaultlix:share-image-failed", detail: [:])
                return
            }
            let requested = (body["filename"] as? String) ?? "vaultlix-file"
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._- "))
            let safeName = requested.unicodeScalars.map { allowed.contains($0) ? String($0) : "_" }.joined()
            let filename = safeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "vaultlix-file" : safeName
            let fileURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("vaultlix-\(UUID().uuidString)-\(filename)")
            do {
                try data.write(to: fileURL, options: .atomic)
                presentShareImage(fileURL)
            } catch { emit(name: "vaultlix:share-image-failed", detail: [:]) }
            return
        }
        if action == "saveMedia" {
            guard let dataURL = body["dataUrl"] as? String,
                  dataURL.hasPrefix("data:"),
                  dataURL.count <= 144_000_000,
                  let marker = dataURL.range(of: ";base64,"),
                  marker.lowerBound > dataURL.index(dataURL.startIndex, offsetBy: 5),
                  let data = Data(base64Encoded: String(dataURL[marker.upperBound...])),
                  !data.isEmpty, data.count <= 100 * 1024 * 1024 else {
                emit(name: "vaultlix:share-image-failed", detail: [:])
                return
            }
            let mimeStart = dataURL.index(dataURL.startIndex, offsetBy: 5)
            let mime = String(dataURL[mimeStart..<marker.lowerBound]).lowercased()
            let requested = (body["filename"] as? String) ?? "vaultlix-file"
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._- "))
            let safeName = requested.unicodeScalars.map { allowed.contains($0) ? String($0) : "_" }.joined()
            let filename = safeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "vaultlix-file" : safeName
            let fileURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("vaultlix-save-\(UUID().uuidString)-\(filename)")
            do {
                try data.write(to: fileURL, options: .atomic)
                if mime.hasPrefix("image/") { saveImageToPhotos(fileURL) }
                else { presentSaveFile(fileURL) }
            } catch { emit(name: "vaultlix:share-image-failed", detail: [:]) }
            return
        }
        if action == "addContact" {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host == "vaultlix.com",
                  let contact = body["contact"] as? [String: Any] else { return }
            presentAddContact(contact)
            return
        }
        if action == "openMedia" {
            guard let dataURL = body["dataUrl"] as? String,
                  dataURL.hasPrefix("data:"),
                  dataURL.count <= 144_000_000,
                  let marker = dataURL.range(of: ";base64,"),
                  marker.lowerBound > dataURL.index(dataURL.startIndex, offsetBy: 5),
                  let data = Data(base64Encoded: String(dataURL[marker.upperBound...])),
                  !data.isEmpty, data.count <= 100 * 1024 * 1024 else {
                emit(name: "vaultlix:share-image-failed", detail: [:])
                return
            }
            let requested = (body["filename"] as? String) ?? "vaultlix-file"
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._- "))
            let safeName = requested.unicodeScalars.map { allowed.contains($0) ? String($0) : "_" }.joined()
            let filename = safeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "vaultlix-file" : safeName
            let fileURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("vaultlix-open-\(UUID().uuidString)-\(filename)")
            do {
                try data.write(to: fileURL, options: .atomic)
                presentOpenFile(fileURL)
            } catch { emit(name: "vaultlix:share-image-failed", detail: [:]) }
            return
        }
        if action == "emergencyReset" {
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
            UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
            VaultlixCallManager.shared.endAllCalls()
            NotificationMessageCache.clear()
            _ = SecureMessageStore.shared.clearAll()
            clearPendingDocumentExport()
            clearPendingOpenFile()
            clearNativeMediaPlayer()
            return
        }
        if action == "secureStoreMessage",
           let conversationID = body["conversationId"] as? String,
           let messageID = body["messageId"] as? String,
           let plaintext = body["plaintext"] as? String {
            _ = SecureMessageStore.shared.put(conversationID: conversationID, messageID: messageID,
                                              plaintext: plaintext, createdAt: body["createdAt"] as? Int64 ?? Int64(Date().timeIntervalSince1970 * 1000))
            return
        }
        if action == "secureLoadMessages",
           let conversationID = body["conversationId"] as? String,
           let requestID = body["requestId"] as? String {
            let requestedLimit = body["limit"] as? Int ?? 50
            let records = SecureMessageStore.shared.recent(conversationID: conversationID, limit: requestedLimit)
                + NotificationMessageCache.recent(conversation:conversationID)
            emit(name: "vaultlix:secure-messages", detail: ["requestId": requestID, "records": records])
            return
        }
        if action == "secureDeleteMessage",
           let conversationID = body["conversationId"] as? String,
           let messageID = body["messageId"] as? String {
            NotificationMessageCache.remove(conversation:conversationID, id:messageID)
            let success = SecureMessageStore.shared.delete(conversationID: conversationID, messageID: messageID)
            if let requestId = body["requestId"] as? String {
                emit(name: "vaultlix:message-erased", detail: ["requestId": requestId, "success": success])
            }
            return
        }
        if action == "secureClearConversation",
           let conversationID = body["conversationId"] as? String {
            NotificationMessageCache.clear(conversation:conversationID)
            _ = SecureMessageStore.shared.clear(conversationID: conversationID)
            return
        }
        if action == "getSpeakerState" {
            emitSpeakerState(success: true)
            return
        }
        if action == "prepareOutgoingAudio" {
            let success = VaultlixCallManager.shared.prepareOutgoingWebAudio()
            emitSpeakerState(success: success)
            return
        }
        if action == "startOutgoing",
           let roomHandle = body["roomHandle"] as? String,
           let code = body["code"] as? String,
           let caller = body["caller"] as? String,
           let peer = body["peer"] as? String,
           let inviteID = body["inviteId"] as? String,
           roomHandle.range(of: "^[A-Za-z0-9_-]{16,64}$", options: .regularExpression) != nil,
           inviteID.range(of: "^[A-Za-z0-9-]{16,64}$", options: .regularExpression) != nil,
           code.count <= 128 {
            // A JavaScript blur is not sufficient on every iOS release: the
            // system InputUI process can remain attached while CallKit takes
            // its first snapshot, leaving the message keyboard over the call
            // screen. End editing at the native window/WebView boundary and
            // give UIKit one dismissal animation window before presentation.
            window?.endEditing(true)
            (window?.rootViewController as? CAPBridgeViewController)?.webView?.endEditing(true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                VaultlixCallManager.shared.startOutgoingCall(
                    roomHandle: roomHandle, code: code, caller: caller, peer: peer,
                    inviteID: inviteID, video: body["video"] as? Bool ?? false
                ) { success in
                    if !success {
                        self?.emit(name: "vaultlix:call-action", detail: [
                            "action": "microphoneDenied", "code": code,
                        ])
                    }
                }
            }
            return
        }
        if action == "setMuted",
           let code = body["code"] as? String,
           let muted = body["muted"] as? Bool, code.count <= 128 {
            VaultlixCallManager.shared.setMutedFromWeb(roomCode: code, muted: muted)
            return
        }
        if action == "setSpeaker",
           let enabled = body["enabled"] as? Bool {
            let success = VaultlixCallManager.shared.setSpeakerEnabled(
                enabled,
                activateSession: body["outgoing"] as? Bool ?? false
            )
            emitSpeakerState(success: success)
            return
        }
        if action == "setAudioRoute",
           let route = body["route"] as? String,
           ["phone", "bluetooth", "speaker"].contains(route) {
            let success = VaultlixCallManager.shared.setAudioRoute(
                route,
                activateSession: body["outgoing"] as? Bool ?? false
            )
            emitSpeakerState(success: success, routeOverride: route)
            let settleDelay = 0.7
            audioRouteSettlesAt = Date().addingTimeInterval(settleDelay)
            DispatchQueue.main.asyncAfter(deadline: .now() + settleDelay + 0.05) { [weak self] in
                self?.emitSpeakerState(success: true)
            }
            return
        }
        if action == "setVideo",
           let code = body["code"] as? String,
           let enabled = body["enabled"] as? Bool {
            VaultlixCallManager.shared.setVideoFromWeb(roomCode: code, enabled: enabled) { [weak self] success in
                self?.emit(name: "vaultlix:native-video-state", detail: ["enabled": enabled && success, "success": success])
            }
            return
        }
        if action == "switchCamera",
           let code = body["code"] as? String {
            VaultlixCallManager.shared.switchCameraFromWeb(roomCode: code) { [weak self] success in
                self?.emit(name: "vaultlix:native-camera-switched", detail: ["success": success])
            }
            return
        }
        if action == "respondVideo",
           let code = body["code"] as? String,
           let accepted = body["accepted"] as? Bool {
            VaultlixCallManager.shared.respondToVideoRequestFromWeb(roomCode: code, accepted: accepted) { [weak self] success in
                if !success { self?.emit(name: "vaultlix:native-video-state", detail: ["success": false]) }
            }
            return
        }
        if action == "updateCaller",
           let caller = body["caller"] as? String {
            VaultlixCallManager.shared.updateCallerName(caller)
            return
        }
        if action == "provisionRoom",
           let handle = body["roomHandle"] as? String,
           let code = body["code"] as? String,
           let token = body["token"] as? String,
           let keyString = body["key"] as? String,
           handle.range(of: "^[A-Za-z0-9_-]{16,64}$", options: .regularExpression) != nil,
           code.count <= 128,
           token.count <= 256,
           let key = Data(base64Encoded: keyString), key.count == 32 {
            let peerName = (body["peerName"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let saved = NativeCallRoomStore.shared.save(
                NativeCallRoom(
                    handle: handle, code: code, token: token, aesKey: key,
                    peerName: peerName.map { String($0.prefix(80)) }
                )
            )
            print("VXCALL scene provision saved=\(saved)")
            return
        }
        if action == "prepareIncoming",
           let code = body["code"] as? String,
           let handle = body["roomHandle"] as? String,
           code.count <= 128,
           handle.range(of: "^[A-Za-z0-9_-]{16,64}$", options: .regularExpression) != nil {
            let caller = (body["caller"] as? String) ?? "Someone"
            let hasVideo = (body["hasVideo"] as? Bool) ?? false
            VaultlixCallManager.shared.prepareIncomingCallFromWeb(
                roomCode: code, roomHandle: handle, caller: caller, hasVideo: hasVideo
            )
            return
        }
        if action == "answer",
           let code = body["code"] as? String,
           code.count <= 128 {
            VaultlixCallManager.shared.answerCallFromWeb(roomCode: code)
            return
        }
        guard action == "end",
              let code = body["code"] as? String,
              code.count <= 128 else { return }
        VaultlixCallManager.shared.endCallFromWeb(
            roomCode: code,
            outcome: body["reason"] as? String ?? "ended"
        )
        VaultlixCallManager.shared.releaseOutgoingWebAudio()
    }

    private func flushPendingBackgroundInboxMessages() {
        guard webReady,
              let defaults = UserDefaults(suiteName: "group.com.vaultlix.app") else { return }
        let prefix = "vaultlix.background-inbox.v1."
        let snapshot = defaults.dictionaryRepresentation()
        var messages: [[String: Any]] = []
        for (key, value) in snapshot where key.hasPrefix(prefix) {
            defer { defaults.removeObject(forKey: key) }
            guard let item = value as? [String: Any],
                  let code = item["code"] as? String,
                  let msgId = item["msgId"] as? String,
                  !code.isEmpty, !msgId.isEmpty else { continue }
            let receivedAt = (item["receivedAt"] as? NSNumber)?.doubleValue
                ?? Date().timeIntervalSince1970 * 1000
            messages.append(["code": code, "msgId": msgId, "receivedAt": receivedAt])
        }
        guard !messages.isEmpty else { return }
        messages.sort {
            (($0["receivedAt"] as? Double) ?? 0) < (($1["receivedAt"] as? Double) ?? 0)
        }
        emit(name: "vaultlix:background-inbox", detail: ["messages": messages])
    }

    private func flushPendingShareSentMessages() {
        guard webReady,
              let defaults = UserDefaults(suiteName: "group.com.vaultlix.app") else { return }
        let prefix = "vaultlix.share-sent.v1."
        var messages: [[String: Any]] = []
        for (key, value) in defaults.dictionaryRepresentation() where key.hasPrefix(prefix) {
            guard let item = value as? [String: Any],
                  let code = item["code"] as? String,
                  let msgId = item["msgId"] as? String,
                  let content = item["content"] as? String,
                  !code.isEmpty, !msgId.isEmpty, content.hasPrefix("obj:v1:") else { continue }
            messages.append([
                "code": code, "msgId": msgId, "content": content,
                "seq": (item["seq"] as? NSNumber)?.doubleValue ?? 0,
                "sentAt": (item["sentAt"] as? NSNumber)?.doubleValue ?? Date().timeIntervalSince1970 * 1000,
            ])
        }
        guard !messages.isEmpty else { return }
        messages.sort { (($0["sentAt"] as? Double) ?? 0) < (($1["sentAt"] as? Double) ?? 0) }
        emit(name: "vaultlix:share-sent", detail: ["messages": messages])
    }

    deinit {
        nexaVoice?.end()
        (window?.rootViewController as? CAPBridgeViewController)?
            .webView?.configuration.userContentController.removeScriptMessageHandler(forName: "vaultlixCall")
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
        if let url = URLContexts.first?.url,
           url.scheme?.lowercased() == "vaultlix", url.host?.lowercased() == "share" {
            flushPendingExternalShares()
        } else if let url = URLContexts.first?.url,
           let translated = translatedVaultlixConnectURL(url) {
            pendingUniversalLink = translated
            flushPendingUniversalLink()
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
        if userActivity.activityType == NSUserActivityTypeBrowsingWeb,
           let incoming = userActivity.webpageURL,
           let url = translatedAppClipInviteURL(incoming) ?? (isVaultlixLink(incoming) ? incoming : nil) {
            pendingUniversalLink = url
            flushPendingUniversalLink()
        }
    }

    private func translatedAppClipInviteURL(_ url: URL) -> URL? {
        switch InviteLink.target(from: url) {
        case .shareCode(let code):
            return URL(string: "https://vaultlix.com/p-\(code)?ref=qr")
        case .privateInvite(let code):
            return URL(string: "https://vaultlix.com/invite/\(code)?ref=qr")
        default:
            return nil
        }
    }

    private func isVaultlixLink(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              url.host?.lowercased() == "vaultlix.com" else { return false }
        return url.path.range(of: "^/join/[A-Za-z0-9-]+/?$", options: .regularExpression) != nil
            || url.path.range(of: "^/invite/[A-HJ-NP-Za-hj-np-z2-9]{6}/?$", options: .regularExpression) != nil
            || url.path.range(of: "^/p/[A-HJ-NP-Za-hj-np-z2-9]{6}/?$", options: .regularExpression) != nil
            || url.path.range(of: "^/[A-Za-z0-9][A-Za-z0-9._-]{2,30}[A-Za-z0-9]/?$", options: .regularExpression) != nil
    }

    private func translatedVaultlixConnectURL(_ url: URL) -> URL? {
        guard url.scheme?.lowercased() == "vaultlix",
              url.path.range(of: "^/[2-9][0-9]{5,9}/?$", options: .regularExpression) != nil else { return nil }
        if url.host?.lowercased() == "connect" {
            return URL(string: "https://vaultlix.com\(url.path)?ref=qr")
        }
        if url.host?.lowercased() == "recover",
           let fragment = url.fragment,
           fragment.range(of: "^k=[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil {
            let privateNumber = url.path.replacingOccurrences(of: "/", with: "")
            return URL(string: "https://vaultlix.com/?recover=\(privateNumber)#\(fragment)")
        }
        return nil
    }

    private func flushPendingUniversalLink() {
        guard webReady,
              let url = pendingUniversalLink,
              let controller = window?.rootViewController as? CAPBridgeViewController,
              let webView = controller.webView else { return }
        pendingUniversalLink = nil
        let encodedURL = String(reflecting: url.absoluteString)
        webView.evaluateJavaScript(
            "window.vaultlixOpenInviteURL&&window.vaultlixOpenInviteURL(\(encodedURL));"
        )
    }

    private func flushPendingExternalShares() {
        guard webReady, !externalShareDeliveryInFlight,
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.vaultlix.app"),
              let controller = window?.rootViewController as? CAPBridgeViewController,
              let webView = controller.webView else { return }
        let root = container.appendingPathComponent("ExternalShares", isDirectory: true)
        guard let transactions = try? FileManager.default.contentsOfDirectory(
            at: root, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]),
              let transaction = transactions.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }).first else { return }
        externalShareDeliveryInFlight = true
        DispatchQueue.global(qos: .userInitiated).async {
            var payload: [[String: String]] = []
            if let manifestData = try? Data(contentsOf: transaction.appendingPathComponent("manifest.json")),
               let manifest = try? JSONSerialization.jsonObject(with: manifestData) as? [[String: String]] {
                for entry in manifest.prefix(10) {
                    guard let stored = entry["file"], stored.range(of: "^[A-Za-z0-9.-]{1,100}$", options: .regularExpression) != nil,
                          let mime = entry["mime"], mime.hasPrefix("image/") else { continue }
                    let fileURL = transaction.appendingPathComponent(stored)
                    guard let data = try? Data(contentsOf: fileURL, options: [.mappedIfSafe]),
                          !data.isEmpty, data.count <= 100 * 1024 * 1024 else { continue }
                    payload.append([
                        "name": String((entry["name"] ?? "Shared image").prefix(180)),
                        "mime": mime,
                        "base64": data.base64EncodedString(),
                    ])
                }
            }
            let json = (!payload.isEmpty ? try? JSONSerialization.data(withJSONObject: payload) : nil)
                .flatMap { String(data: $0, encoding: .utf8) }
            DispatchQueue.main.async {
                guard let json else {
                    try? FileManager.default.removeItem(at: transaction)
                    self.externalShareDeliveryInFlight = false
                    self.flushPendingExternalShares()
                    return
                }
                let encoded = String(reflecting: json)
                webView.evaluateJavaScript("window.vaultlixReceiveExternalShare&&window.vaultlixReceiveExternalShare(JSON.parse(\(encoded)))") { result, _ in
                    if (result as? Bool) == true { try? FileManager.default.removeItem(at: transaction) }
                    self.externalShareDeliveryInFlight = false
                    if (result as? Bool) == true { self.flushPendingExternalShares() }
                }
            }
        }
    }

    private func showAppSwitcherPrivacyCover() {
        guard appSwitcherPrivacyCover == nil, let window else { return }

        let cover = UIView(frame: window.bounds)
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.backgroundColor = UIColor(red: 36 / 255, green: 27 / 255, blue: 30 / 255, alpha: 1)
        cover.isAccessibilityElement = true
        cover.accessibilityLabel = "Vaultlix content hidden"

        let wordmark = UILabel()
        wordmark.translatesAutoresizingMaskIntoConstraints = false
        wordmark.text = "Vaultlix"
        wordmark.textColor = UIColor(red: 248 / 255, green: 241 / 255, blue: 234 / 255, alpha: 1)
        wordmark.font = UIFont(name: "Georgia", size: 30) ?? .systemFont(ofSize: 30, weight: .light)
        wordmark.textAlignment = .center
        cover.addSubview(wordmark)
        NSLayoutConstraint.activate([
            wordmark.centerXAnchor.constraint(equalTo: cover.centerXAnchor),
            wordmark.centerYAnchor.constraint(equalTo: cover.centerYAnchor),
        ])

        window.addSubview(cover)
        window.bringSubviewToFront(cover)
        appSwitcherPrivacyCover = cover
    }

    private func hideAppSwitcherPrivacyCover() {
        appSwitcherPrivacyCover?.removeFromSuperview()
        appSwitcherPrivacyCover = nil
    }

    // The native cover goes up first: nothing the page does may delay hiding its content.
    func sceneWillResignActive(_ scene: UIScene) {
        showAppSwitcherPrivacyCover()
        if webReady {
            emit(name: "vaultlix:app-state", detail: ["active": false])
        }
        cancelSpeechToText(notifyPage: false)
        VaultlixCallManager.shared.refreshActiveNativeCallAudio(reason: "scene-resign-active")
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        hideAppSwitcherPrivacyCover()
        VaultlixCallManager.shared.enforceCallKeyboardGuard()
        if webReady {
            emit(name: "vaultlix:app-state", detail: ["active": true])
            flushPendingBackgroundInboxMessages()
            flushPendingShareSentMessages()
        }
        VaultlixCallManager.shared.refreshActiveNativeCallAudio(reason: "scene-active")
        presentNativeVideoConsentPrompt()
        if webReady,
           let token = VaultlixCallManager.shared.voIPToken
                ?? UserDefaults.standard.string(forKey: "vaultlix.voipToken") {
            let environment = UserDefaults.standard.string(forKey: "vaultlix.voipEnvironment") ?? "production"
            emit(name: "vaultlix:voip-token", detail: ["token": token, "environment": environment])
        }
        flushPendingCallActions()
        flushPendingUniversalLink()
        flushPendingExternalShares()
    }
}

// Native microphone/playback keep running under the declared audio background
// mode. The account session is sent only to Vaultlix's authenticated relay.
private final class NexaNativeVoice {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private var socket: URLSessionWebSocketTask?
    private var network: URLSession?
    private var id: String?
    private var muted = false
    private var tapInstalled = false
    private var audioOwned = false
    private var playerAttached = false
    private var pendingSends = 0
    private var previousCategory: AVAudioSession.Category?
    private var previousMode: AVAudioSession.Mode?
    private var previousOptions: AVAudioSession.CategoryOptions = []
    private var timeout: DispatchWorkItem?
    private var interruptionObserver: NSObjectProtocol?
    private var configurationObserver: NSObjectProtocol?
    private var queuedFrames: AVAudioFrameCount = 0
    private var audioGeneration = 0
    private var nextEvent = 1
    private var transcript: [[String: Any]] = []
    private var terminal: [String: Any]?
    private let emit: ([String: Any]) -> Void
    var active: Bool { id != nil }
    init(emit: @escaping ([String: Any]) -> Void) { self.emit = emit }
    func command(_ data: [String: Any]) {
        guard let action = data["action"] as? String, let request = data["id"] as? String else { return }
        if action == "start" { start(data); return }
        if action == "sync" {
            for entry in transcript where entry["id"] as? String == request { emit(entry) }
            if id == request { emit(["id": request, "state": "listening"]) }
            else if terminal?["id"] as? String == request, let terminal { emit(terminal) }
            return
        }
        guard id == request else { return }
        if action == "end" { end() }
        else if action == "mute" { muted = data["muted"] as? Bool ?? false }
        else if action == "resume", engine.isRunning { player.play() }
    }
    private func start(_ data: [String: Any]) {
        guard id == nil, UIApplication.shared.applicationState == .active,
              let request = data["id"] as? String, request.range(of: "^[A-Za-z0-9-]{1,64}$", options: .regularExpression) != nil,
              let account = data["accountId"] as? String, account.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              let token = data["sessionToken"] as? String, token.count <= 1024,
              let voice = data["voice"] as? String, ["meera", "nilan"].contains(voice),
              let memory = data["memory"] as? String, memory.count <= 10000 else { return }
        id = request; muted = false; pendingSends = 0; terminal = nil; transcript.removeAll(); nextEvent = 1
        let first: [String: Any] = ["type": "conversation_initiation_client_data", "dynamic_variables": [
            "vaultlix_account": account, "vaultlix_session": token, "vaultlix_voice": voice, "vaultlix_memory": memory]]
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] allowed in
            DispatchQueue.main.async {
                guard let self, self.id == request else { return }
                guard allowed, UIApplication.shared.applicationState == .active else { self.end(error: true); return }
                let session = URLSession(configuration: .ephemeral)
                self.network = session
                let task = session.webSocketTask(with: URL(string: "wss://vaultlix.com/ws/vaisha-voice")!)
                task.maximumMessageSize = 400000
                self.socket = task; task.resume()
                self.send(first, request: request)
                self.receive(request)
                let deadline = DispatchWorkItem { [weak self] in if self?.id == request { self?.end(error: true) } }
                self.timeout = deadline
                DispatchQueue.main.asyncAfter(deadline: .now() + 45, execute: deadline)
            }
        }
    }
    private func send(_ value: [String: Any], request: String) {
        guard id == request, let data = try? JSONSerialization.data(withJSONObject: value), let text = String(data: data, encoding: .utf8) else { return }
        guard pendingSends < 20 else { end(error: true); return }
        pendingSends += 1
        socket?.send(.string(text)) { [weak self] error in
            DispatchQueue.main.async {
                guard let self, self.id == request else { return }
                self.pendingSends = max(0, self.pendingSends - 1)
                if error != nil { self.end(error: true) }
            }
        }
    }
    private func receive(_ request: String) {
        socket?.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.id == request else { return }
                switch result {
                case .failure: self.end(error: true)
                case .success(let message):
                    guard case .string(let text) = message, text.utf8.count <= 400000,
                          let bytes = text.data(using: .utf8), let event = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] else { self.end(error: true); return }
                    do { try self.handle(event, request: request) } catch { self.end(error: true) }
                    if self.id == request { self.receive(request) }
                }
            }
        }
    }
    private func handle(_ event: [String: Any], request: String) throws {
        let type = event["type"] as? String ?? ""
        if type == "conversation_initiation_metadata" {
            guard let meta = event["conversation_initiation_metadata_event"] as? [String: Any],
                  meta["user_input_audio_format"] as? String == "pcm_16000", meta["agent_output_audio_format"] as? String == "pcm_24000" else { throw NSError(domain: "NexaVoice", code: 1) }
            try startAudio(request)
            timeout?.cancel(); timeout = nil
            emit(["id": request, "state": "connected"])
        } else if type == "audio" {
            guard let audio = event["audio_event"] as? [String: Any], let base64 = audio["audio_base_64"] as? String,
                  let bytes = Data(base64Encoded: base64), bytes.count % 2 == 0, bytes.count <= 256000,
                  let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1),
                  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(bytes.count / 2)) else { throw NSError(domain: "NexaVoice", code: 2) }
            buffer.frameLength = buffer.frameCapacity
            queuedFrames += buffer.frameLength
            guard queuedFrames <= 1440000 else { throw NSError(domain: "NexaVoice", code: 3) }
            let values = [UInt8](bytes)
            for i in 0..<Int(buffer.frameLength) {
                let sample = Int16(bitPattern: UInt16(values[i * 2]) | UInt16(values[i * 2 + 1]) << 8)
                buffer.floatChannelData![0][i] = Float(sample) / 32768
            }
            let generation = audioGeneration
            player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                DispatchQueue.main.async {
                    guard let self, self.id == request, self.audioGeneration == generation else { return }
                    self.queuedFrames -= min(self.queuedFrames, buffer.frameLength)
                    if self.queuedFrames == 0 { self.emit(["id": request, "state": "listening"]) }
                }
            }
            if !player.isPlaying { player.play() }
        } else if type == "interruption" {
            audioGeneration += 1; player.stop(); queuedFrames = 0; player.play()
            emit(["id": request, "state": "listening"])
        } else if ["user_transcript", "agent_response", "agent_response_correction"].contains(type) {
            let user = type == "user_transcript", correction = type == "agent_response_correction"
            let key = user ? "user_transcription_event" : correction ? "agent_response_correction_event" : "agent_response_event"
            let textKey = user ? "user_transcript" : correction ? "corrected_agent_response" : "agent_response"
            guard let source = event[key] as? [String: Any], let text = source[textKey] as? String else { return }
            let value: [String: Any] = ["id": request, "state": user ? "listening" : "speaking", "role": user ? "user" : "agent", "text": String(text.prefix(1600)), "eventId": source["event_id"] ?? nextEvent]
            nextEvent += 1; transcript.append(value); if transcript.count > 64 { transcript.removeFirst() }
            emit(value)
        }
    }
    private func startAudio(_ request: String) throws {
        guard !tapInstalled else { throw NSError(domain: "NexaVoice", code: 4) }
        let audio = AVAudioSession.sharedInstance()
        previousCategory = audio.category; previousMode = audio.mode; previousOptions = audio.categoryOptions
        try audio.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        audioOwned = true
        try audio.setActive(true)
        let input = engine.inputNode
        try input.setVoiceProcessingEnabled(true)
        let inputFormat = input.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
              let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: inputFormat, to: target),
              let output = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1) else { throw NSError(domain: "NexaVoice", code: 5) }
        engine.attach(player); playerAttached = true; engine.connect(player, to: engine.mainMixerNode, format: output)
        input.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
            guard let pcm = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(Double(buffer.frameLength) * 16000 / inputFormat.sampleRate) + 64) else { return }
            var supplied = false; var error: NSError?
            converter.convert(to: pcm, error: &error) { _, status in
                if supplied { status.pointee = .noDataNow; return nil }
                supplied = true; status.pointee = .haveData; return buffer
            }
            guard error == nil, pcm.frameLength > 0, let channel = pcm.int16ChannelData else { return }
            let data = Data(bytes: channel[0], count: Int(pcm.frameLength) * 2)
            DispatchQueue.main.async {
                guard let self, self.id == request else { return }
                let value = self.muted ? Data(count: data.count) : data
                self.send(["user_audio_chunk": value.base64EncodedString()], request: request)
            }
        }
        tapInstalled = true
        engine.prepare(); try engine.start(); player.play()
        interruptionObserver = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: audio, queue: .main) { [weak self] note in
            if (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue { self?.end() }
        }
        configurationObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            // Route changes must never leave a connected session with a dead mic.
            guard let self, self.id == request else { return }
            if !self.engine.isRunning { do { try self.engine.start(); self.player.play() } catch { self.end(error: true) } }
        }
    }
    func end(error: Bool = false) {
        guard let request = id else { return }
        id = nil; timeout?.cancel(); timeout = nil
        socket?.cancel(with: .normalClosure, reason: nil); socket = nil
        network?.invalidateAndCancel(); network = nil
        audioGeneration += 1
        if tapInstalled { engine.inputNode.removeTap(onBus: 0); tapInstalled = false }
        player.stop(); engine.stop(); if playerAttached { engine.detach(player); playerAttached = false }; queuedFrames = 0
        for observer in [interruptionObserver, configurationObserver].compactMap({ $0 }) { NotificationCenter.default.removeObserver(observer) }
        interruptionObserver = nil; configurationObserver = nil
        if audioOwned {
            let audio = AVAudioSession.sharedInstance()
            try? audio.setActive(false, options: .notifyOthersOnDeactivation)
            if let category = previousCategory, let mode = previousMode { try? audio.setCategory(category, mode: mode, options: previousOptions) }
            audioOwned = false
        }
        terminal = ["id": request, "state": error ? "error" : "ended"]
        emit(terminal!)
    }
    deinit { socket?.cancel(with: .goingAway, reason: nil); network?.invalidateAndCancel() }
}
