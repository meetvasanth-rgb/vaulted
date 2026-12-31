const http = require('http');
const http2 = require('http2');
const path = require('path');
const fs = require('fs');
const { createSeo } = require('./seo');
const seo = createSeo({ clientDir: path.join(__dirname, '../client') });
const { compileClientShell } = require('./client-shell');
const clientShell = compileClientShell({ clientDir:path.join(__dirname, '../client') });
const crypto = require('crypto');
const { promisify } = require('util');
const sharp = require('sharp');
const webpush = require('web-push');
const { WebSocketServer } = require('ws');
const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const { PostgresStore } = require('./postgres');
const { notificationEnvelope } = require('./notification-envelope');
const { loginLocation } = require('./login-location');
const { buildActivationFunnel } = require('./activation-funnel');
const { detectClientKind, normalizeClientKind, normalizeClientsSeen, noteAccountClient, describeAccountClients } = require('./account-clients');
const { suggestionRequest: avatarSuggestionRequest, parseSuggestionResponse: parseAvatarSuggestion } = require('./avatar-suggestion');
const { SafetyStore } = require('./safety-store');
const { guardedSocketTask, serializedSocketTask } = require('./socket-task');
const { buildHistoryPage } = require('./history-page');
const { createVaishaHandler } = require('./vaisha');
const { createElevenLabsVoice } = require('./vaisha-elevenlabs');
const { createNexaVideo, createPreviewEligibility } = require('./nexa-video');
const { VoiceAccessStore, createVoiceAccessHandler } = require('./vaisha-voice-access');
const { createVaishaDictationHandler } = require('./vaisha-dictation');
const { repairPollRestoreWindow } = require('./poll-restore-window');
let safetyStore;
const { StatusStore } = require('./status-store');
let statusStore;
const { GroupStore } = require('./group-store');
const { selectGroupMessages } = require('./group-page');
let groupStore;
const { RealtimeCoordinator, opaqueRouteId } = require('./realtime-coordinator');
const { EncryptedObjectStorage } = require('./object-storage');
const { HeadBucketCommand } = require('@aws-sdk/client-s3');
const { createHealthMonitor } = require('./system-health');
const { validateAnnouncement, selectAnnouncementTargets, buildAnnouncementPayload, decodeAnnouncementThumbnail, decodeAnnouncementMedia, validateAnnouncementExperience } = require('./admin-announcements');
const {
  NUMBER_TIERS,
  normalizePrivateNumber:normalizePrivateNumberPolicy,
  normalizePreferredSuffix,
  generateStandardNumber,
  generatePreferredNumber,
  generateReserveNumber,
  RESERVE_CATEGORIES,
  assignAccountTier,
  isNumberAvailable,
} = require('./private-number-policy');

const scryptAsync = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;
const PROCESS_STARTED_AT = Date.now();
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || process.env.OPENAI_API || '';
const {createWebSearch}=require('./nexa-web-search');
const nexaWebSearch=createWebSearch({apiKey:OPENAI_API_KEY,model:process.env.OPENAI_VAISHA_MODEL || 'gpt-4.1-mini',rateLimited});
const handleVaisha = createVaishaHandler({
  apiKey:OPENAI_API_KEY,
  model:process.env.OPENAI_VAISHA_MODEL || 'gpt-4.1-mini',
  authenticate:authenticateAccountSession,
  rateLimited,
});
const handleVaishaDictation = createVaishaDictationHandler({apiKey:OPENAI_API_KEY,authenticate:authenticateAccountSession,rateLimited,model:process.env.OPENAI_VAISHA_TRANSCRIBE_MODEL || 'gpt-transcribe'});
const {createVoiceMemoryHandler}=require('./vaisha-voice-memory');
const handleVaishaVoiceMemory=createVoiceMemoryHandler({apiKey:process.env.ANTHROPIC_API_KEY || '',authenticate:authenticateAccountSession,authorize:accountId=>vaishaVoiceAccessStore.hasAccess(accountId),rateLimited});
const handleVaishaVoice = createElevenLabsVoice({webSearch:nexaWebSearch,getClientIp:clientIp,apiKey:process.env.ELEVENLABS_API_KEY || '',agentId:process.env.ELEVENLABS_VAISHA_AGENT_ID || '',
  miraVoiceId:process.env.ELEVENLABS_MIRA_VOICE_ID || undefined,nilanVoiceId:process.env.ELEVENLABS_NILAN_VOICE_ID || '',nilanAgentId:process.env.ELEVENLABS_NILAN_AGENT_ID || '',authorize:accountId=>vaishaVoiceAccessStore.hasAccess(accountId),authenticate:authenticateAccountSession,rateLimited});
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_API_KEY || '';
if (ADMIN_KEY && ADMIN_KEY.length < 32) console.warn('ADMIN_KEY is shorter than 32 characters — replace it with a stronger key.');
// Named rooms are meant to persist for 4 days of inactivity, one-time
// (auto-generated code) rooms for 24 hours — per the product spec. This used
// to be a single flat 5-minute TTL for every room regardless of type, which
// silently deleted named rooms (and logged everyone out of them) within
// minutes of going idle. room.isNamed (set at creation) picks the right one.
const NAMED_ROOM_TTL = 4 * 24 * 60 * 60 * 1000;
const ONE_TIME_ROOM_TTL = process.env.NODE_ENV === 'test' && process.env.TEST_ONE_TIME_ROOM_TTL_MS
  ? Number(process.env.TEST_ONE_TIME_ROOM_TTL_MS)
  : 24 * 60 * 60 * 1000;
const ROOM_EXPIRY_SWEEP_MS = process.env.NODE_ENV === 'test' && process.env.TEST_ROOM_EXPIRY_SWEEP_MS
  ? Number(process.env.TEST_ROOM_EXPIRY_SWEEP_MS)
  : 30 * 1000;
const ADMIN_AUTH_WINDOW_MS = process.env.NODE_ENV === 'test' && process.env.TEST_ADMIN_AUTH_WINDOW_MS
  ? Number(process.env.TEST_ADMIN_AUTH_WINDOW_MS)
  : 10 * 60 * 1000;

// The product is inbox/conversation based. `rooms` remains a short-lived
// compatibility cache for the existing HTTP/client protocol, but membership
// keys are one-way token hashes so a durable conversation record never needs
// to retain a bearer credential.
const rooms = new Map();
function conversationTokenHash(token) {
  const value = String(token || '');
  return /^[a-f0-9]{64}$/.test(value)
    ? value
    : crypto.createHash('sha256').update(value).digest('hex');
}
function conversationTokenRoute(tokenOrHash) {
  const hash = conversationTokenHash(tokenOrHash);
  return Buffer.from(hash, 'hex').toString('base64url');
}
function sameConversationToken(left, right) {
  const a = Buffer.from(conversationTokenHash(left), 'hex');
  const b = Buffer.from(conversationTokenHash(right), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
class ConversationMembers extends Map {
  constructor(entries = []) {
    super();
    for (const [token, member] of entries || []) this.set(token, member);
  }
  set(token, member) {
    const tokenHash = conversationTokenHash(token);
    return super.set(tokenHash, { ...member, tokenHash, routeId:conversationTokenRoute(tokenHash) });
  }
  get(token) { return super.get(conversationTokenHash(token)); }
  has(token) { return super.has(conversationTokenHash(token)); }
  delete(token) { return super.delete(conversationTokenHash(token)); }
}
function messageFromToken(message, token) {
  return !!message && sameConversationToken(message.from, token);
}
function isPrivacyCaptureEvent(message) {
  return message?.privacyEvent === 'screenshot' || message?.privacyEvent === 'screen-recording';
}
function isUnacknowledgedPrivacyCaptureEvent(message) {
  return isPrivacyCaptureEvent(message) && !message.readAt;
}
function hasUnacknowledgedPrivacyCaptureEventFrom(room, token) {
  return !!room?.msgs?.some(message => isUnacknowledgedPrivacyCaptureEvent(message) && messageFromToken(message, token));
}
function reactionsForViewer(reactions, token) {
  return Object.fromEntries(Object.entries(reactions || {}).map(([reactor, value]) => [
    sameConversationToken(reactor, token) ? token : reactor, value,
  ]));
}
const { markInviteTerminated, isInviteTerminated } = require('./call-invite-state');
const { buildTemporaryVaultAcceptedPayload } = require('./temporary-vault-notification');
const accounts = new Map();
const privateNumbers = new Map(); // public Vaultlix Private Number -> private random account id
const profileShareCodes = new Map(); // short public link code -> private random account id
const privateInviteCodes = new Map(); // one-time invitation code -> inviting account id
const privateNumberReservations = new Map();
const privateNumberLifecycle = new Map();
const profileLookupBuckets = new Map();
const postgresStore = new PostgresStore(process.env.DATABASE_URL || '');
const realtimeCoordinator = new RealtimeCoordinator({ url:process.env.REDIS_URL || '' });
const objectStorage = new EncryptedObjectStorage();
let postgresEnabled = false;
let objectStorageEnabled = false;
let adminAnnouncementTimer = null;
const vaishaVoiceAccessStore = new VoiceAccessStore(() => postgresEnabled ? postgresStore.pool : null);
const nexaVideo=createNexaVideo({webSearch:nexaWebSearch,onDiagnostic:detail=>console.warn(JSON.stringify(detail)),relayOrigin:'https://vaultlix.com',runwayKey:process.env.RUNWAYML_API_SECRET,avatarId:process.env.NEXA_MIRA_AVATAR_ID,agentId:process.env.ELEVENLABS_MIRA_VIDEO_AGENT_ID,nilanAvatarId:process.env.NEXA_NILAN_AVATAR_ID,nilanAgentId:process.env.ELEVENLABS_NILAN_VIDEO_AGENT_ID,nilanVoiceId:process.env.ELEVENLABS_NILAN_VOICE_ID,elevenKey:process.env.ELEVENLABS_API_KEY,miraVoiceId:process.env.ELEVENLABS_MIRA_VOICE_ID,authenticate:authenticateAccountSession,authorize:id=>vaishaVoiceAccessStore.hasAccess(id),eligible:createPreviewEligibility({numbers:process.env.NEXA_VIDEO_PREVIEW_NUMBERS,legacyNumber:process.env.NEXA_VIDEO_PREVIEW_NUMBER,findAccount:accountByPrivateNumber}),rateLimited});
const handleVaishaVoiceAccess = createVoiceAccessHandler({store:vaishaVoiceAccessStore,authenticate:authenticateAccountSession,rateLimited,findAccount:accountByPrivateNumber,configured:()=>handleVaishaVoice.configured()});
const ANNOUNCEMENT_THUMBNAIL_LIFETIME_MS = 49 * 60 * 60 * 1000;
const ANNOUNCEMENT_SCHEDULE_MAX_MS = 30 * 24 * 60 * 60 * 1000;

function announcementThumbnailKey(id) {
  return `admin-announcements/${id}.png`;
}

function announcementThumbnailSignature(id, expiresAt) {
  return crypto.createHmac('sha256', ADMIN_KEY).update(`${id}.${expiresAt}`).digest('base64url');
}

function announcementThumbnailUrl(id, expiresAt = Date.now() + ANNOUNCEMENT_THUMBNAIL_LIFETIME_MS) {
  const sig = announcementThumbnailSignature(id, expiresAt);
  return `https://vaultlix.com/api/announcement-thumbnail?id=${encodeURIComponent(id)}&exp=${expiresAt}&sig=${encodeURIComponent(sig)}`;
}

function validAnnouncementThumbnailRequest(id, expiresAt, signature) {
  if (!ADMIN_KEY || !/^[a-f0-9-]{36}$/i.test(id) || !Number.isSafeInteger(expiresAt) || expiresAt < Date.now()) return false;
  const expected = Buffer.from(announcementThumbnailSignature(id, expiresAt));
  const actual = Buffer.from(String(signature || ''));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
let providerStatusCache;
const getSystemHealth = createHealthMonitor({ checks:[
  { id:'app', name:'Railway application', run:async()=>({status:'healthy',detail:'This application instance is responding.', uptimeSeconds:Math.floor(process.uptime()), version:String(process.env.RAILWAY_GIT_COMMIT_SHA || 'local').slice(0,12), memoryMB:Math.round(process.memoryUsage().rss/1048576)}) },
  { id:'postgres', name:'PostgreSQL', run:async()=>{
    if (!postgresEnabled || !postgresStore.pool) return {status:'down',detail:'Durable database is not available.'};
    await postgresStore.pool.query({text:'SELECT 1',query_timeout:3000});
    return {status:'healthy',detail:'Read-only query succeeded.'};
  } },
  { id:'redis', name:'Redis', run:async()=>{
    if (!realtimeCoordinator.enabled) return {status:'warning',detail:'Shared realtime coordination is not configured.'};
    if (!realtimeCoordinator.publisher?.isReady || !realtimeCoordinator.subscriber?.isReady) throw Error('not ready');
    if (await realtimeCoordinator.publisher.ping() !== 'PONG') throw Error('ping');
    return {status:'healthy',detail:'Ping succeeded; both realtime connections are ready.'};
  } },
  { id:'storage', name:'Media storage', run:async(signal)=>{
    if (!objectStorageEnabled) return {status:'warning',detail:'Object storage is not enabled.'};
    await objectStorage.client.send(new HeadBucketCommand({Bucket:objectStorage.bucket}),{abortSignal:signal});
    return {status:'healthy',detail:'Bucket is reachable. Upload/download not tested.'};
  } },
  { id:'cloudflare', name:'Cloudflare public status', external:true, run:async(signal)=>{
    if (providerStatusCache && Date.now()-providerStatusCache.at<300000) return providerStatusCache.value;
    const response=await fetch('https://www.cloudflarestatus.com/api/v2/status.json',{signal});
    if (!response.ok) throw Error('provider');
    const data=await response.json();
    if (!['none','minor','major','critical'].includes(data?.status?.indicator)) throw Error('invalid status');
    const value={status:data.status.indicator==='none'?'healthy':'warning',detail:data.status.indicator==='none'?'Provider reports normal operation; not a test of your calls.':'Provider reports an incident; it may not affect Vaultlix.',providerCheckedAt:new Date().toISOString()};
    providerStatusCache={at:Date.now(),value}; return value;
  } },
  { id:'turn', name:'Cloudflare call relay', run:async()=>({status:process.env.CF_TURN_KEY_ID && process.env.CF_TURN_KEY_API_TOKEN?'configured':'warning',detail:'Configuration only. Live relay connectivity has not been tested.'}) },
  { id:'apns', name:'Apple push notifications', run:async()=>({status:APNS_CONFIGURED?'configured':'warning',detail:'Configuration only. Device delivery has not been tested.'}) },
  { id:'firebase', name:'Android push notifications', run:async()=>({status:process.env.FIREBASE_SERVICE_ACCOUNT_JSON?'configured':'warning',detail:'Configuration only. Device delivery has not been tested.'}) },
] });

const CONNECTION_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DELETION_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PRIVATE_NUMBER_RESERVATION_TTL_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_LOOK_DAILY_LIMIT = 15;
const ATTACHMENT_UPLOAD_TTL_MS = 15 * 60 * 1000;
const ATTACHMENT_GARBAGE_SWEEP_MS = 10 * 60 * 1000;
const STATUS_MEDIA_UPLOAD_TTL_MS = 15 * 60 * 1000;
const MAX_STATUS_MEDIA_BYTES = 100 * 1024 * 1024;
// Older builds did not tag attachment ciphertext separately. Migrating any
// retained envelope above 8KB captures even aggressively compressed images
// and tiny documents without ever attempting to inspect/decrypt content.
// An unusually long text message may also be externalized, which is safe:
// it remains the same opaque ciphertext and follows the identical fetch path.
const INLINE_ATTACHMENT_MIGRATION_MIN_BYTES = 8 * 1024;
// Daily Look is currently launched for the India test cohort. Keep the
// midnight boundary configurable for a later regional rollout while making
// today's product promise an exact 12:00 AM IST reset on every replica.
const DAILY_LOOK_RESET_OFFSET_MINUTES = (() => {
  const raw = String(process.env.DAILY_LOOK_RESET_OFFSET_MINUTES || '').trim();
  const configured = raw ? Number(raw) : NaN;
  return Number.isFinite(configured) && configured >= -720 && configured <= 840 ? configured : 330;
})();
const DAILY_LOOK_CLAIM_TIMEOUT_MS = 3 * 60 * 1000;
const dailyLookClaims = new Set();
// One transformation family per successful creation. There are more families
// than the five-look daily allowance: the account/day seed chooses the starting
// point and the successful-generation count advances through distinct families
// until today's allowance is exhausted. Failed attempts do not advance the
// count, so they can be retried without silently consuming a style.
const ENHANCER_LOOKS = Object.freeze([
  {
    id:'fix-lighting', name:'Fix Lighting',
    direction:`Make a conservative photographic lighting correction. Change only illumination, exposure, white balance, highlight and shadow recovery, local contrast, noise and recoverable sharpness. The source photograph is the geometry reference: preserve the exact face, facial proportions, eyes, eyebrows, nose, lips, teeth, smile, expression, skin texture, hairline, hairstyle, body shape, pose, hand placement, clothing, accessories, camera position, perspective, framing and every meaningful background object. Do not regenerate, beautify, reshape, smooth or reinterpret the person.

First identify the real environment and its existing physical light sources, then make the lighting look professionally captured for that same environment. In a gym or fitness room, preserve the gym, mirrors, machines, benches and weights exactly; create a clean studio-quality sports portrait effect using a soft neutral key aligned with the existing ceiling or window direction, controlled fill on the face and body, subtle separation from the equipment, accurate skin colour and restrained contrast. In a home, follow windows and practical lamps. Outdoors, follow the sun and sky. At night, follow the visible practical or coloured lights. Never paste independent studio lighting onto a scene, replace the room, blur away meaningful context, move objects, change the time of day or restage the photograph.`,
  },
  {
    id:'caricature', name:'Caricature',
    direction:`Create a premium editorial caricature with expressive hand-drawn linework, sophisticated colour and a clean illustrated background derived from the source setting. Preserve every person's recognisable identity, skin tone, apparent age, hairstyle, clothing cues and cultural markers. Exaggerate only benign expressive characteristics such as pose, smile, hair silhouette or accessories; never mock weight, disability, ethnicity, religion, age or facial difference. A close portrait becomes a polished shoulder-up character illustration, a full-body image keeps the complete gesture, and a couple or group keeps every person and their relationship. Keep anatomy intentional and hands readable.`,
  },
  {
    id:'studio-headshot', name:'Studio Headshot',
    direction:`Recompose the source as a premium contemporary studio headshot photographed by another person. For one person, use an 85mm portrait perspective, complete head and shoulders, relaxed posture, warm neutral seamless backdrop, large soft key, gentle fill, subtle hair separation and crisp natural eyes. For a couple or group, create a balanced studio group portrait without removing, merging or adding anyone. If the source is wider or full-body, derive a natural head-and-shoulders crop without enlarging the head, narrowing the face or changing posture unnaturally. Preserve clothing identity unless a small cleanup is needed; do not add formal business attire automatically.`,
  },
  {
    id:'enhance-photo', name:'Enhance Photo',
    direction:`Apply a conservative photo finish to the existing photograph without redesigning or restaging it. Change only white balance, exposure, dynamic range, noise, compression artefacts, recoverable blur, natural detail and restrained colour finishing. Preserve the exact pixel-space geometry of every person: face shape, facial feature spacing, eyes, eyebrows, nose, lips, teeth, smile, expression, skin texture, hairline, hairstyle, apparent age, body shape, pose and hands. Preserve the camera position, lens perspective, crop, wardrobe, accessories, room layout and every meaningful object. Do not synthesize a cleaner replacement face, beauty-filter the skin, alter the mouth or teeth, slim the body, change the pose, move the subject, add decor, remove equipment or create artificial background blur.

Choose finishing from the actual scenario. For a gym image, keep the gym recognisable and use polished fitness-editorial colour with neutral skin, controlled highlights on equipment, lifted facial shadows and subtle subject separation that follows the existing room lights. For homes, offices, outdoor daylight and night scenes, retain their real light sources and mood. The output must read as the same camera exposure professionally graded and carefully retouched, not a newly generated photograph.`,
  },
  {
    id:'mini-me', name:'Mini Me',
    direction:`Transform every visible person into a charming handcrafted miniature collectible displayed in a detailed tabletop diorama inspired by the source scene. This is a scale transformation, not age regression: preserve each person's exact apparent age, recognisable face, skin tone, hairstyle, clothing and cultural markers, and never turn an adult into a child or baby. Use premium sculpted materials, finely painted features, realistic fabric texture, tilt-shift depth, soft product-studio lighting and a coherent miniature environment. A close portrait becomes a complete head-and-body figurine based on visible cues; a full-body image preserves the pose; a couple or group becomes a matching set with no person omitted or added. Do not include packaging text, labels or logos.`,
  },
  {
    id:'cinematic-anime', name:'Cinematic Anime',
    direction:`Create a premium hand-drawn cinematic anime interpretation with faithful facial proportions, recognisable identity, restrained cel shading, delicate linework and luminous natural colour. Preserve exact apparent age, skin tone, hairstyle, expression, clothing and cultural markers; do not enlarge the eyes excessively, sharpen the jaw, slim the face or substitute a generic anime character. A close portrait uses a refined shoulder-up composition, a wider image preserves the pose and meaningful setting, and a couple or group retains every person with distinct likenesses. Adapt the background from the source into a coherent illustrated environment with matching light and perspective rather than defaulting to cherry blossoms or a generic fantasy scene.`,
  },
]);

// Named Portrait Studio presets are curated product recipes, never prompts
// supplied by the user. This contract stays server-side and is prepended to
// every photorealistic preset so a more dramatic style cannot trade likeness
// for a generic face.
const CURATED_PORTRAIT_IDENTITY_PROMPT = `Create a photorealistic portrait edit of the uploaded person. The source photograph is authoritative for identity. Preserve the exact face shape and proportions, forehead, hairline, eyebrows, eye shape and spacing, nose, cheeks, lips, teeth, jaw, ears, skin tone, apparent age, expression, hairstyle, facial hair, body proportions and cultural markers. Keep natural skin texture and recognisable asymmetry. Do not beautify, slim, age, de-age, lighten skin, enlarge eyes, narrow the nose, reshape the jaw, alter teeth or replace the person with a generic model.

Preserve every visible person unless the named recipe explicitly asks for a single-person crop. Keep anatomy realistic, hands readable, lighting physically coherent and head-to-body proportions natural.

Perform a complete professional portrait-lighting pass on the person as well as the setting. First analyse the source face exposure, white balance, light direction and the person's actual skin hue and depth. Then relight the face, neck, ears, hair, clothing and body coherently for the named recipe: use a broad soft key, gentle fill that opens dull eye sockets and heavy facial shadows, natural catchlights, controlled highlights and subtle hair-and-shoulder separation. Correct underexposure and unwanted colour casts, recover natural shadow detail, and give the face clear, healthy luminosity without bleaching or changing the person's real skin tone. Match the source skin hue and depth exactly after correcting only the source illumination: do not tan, darken, whiten, lighten, redden, orange-shift or desaturate the skin. Retain pores, fine facial texture and natural contrast; do not add makeup, artificial glow, plastic smoothing or beauty-filter effects. The lighting must belong to the new background and must remain consistent across the complete person. The edit is incomplete if it only replaces the background or leaves the face flat, grey, dull or underexposed.

The result must look like a premium real photograph, not synthetic art. Do not generate text, logos or watermarks.`;

// Gemini image edits can otherwise treat a new background as the whole task
// and inherit its colour cast into the subject. This finishing contract is
// appended to every Gemini-backed recipe, regardless of collection.
const GEMINI_PORTRAIT_FINISH_PROMPT = `Mandatory Gemini portrait finishing: the background change and the subject relighting are one coherent edit. Re-evaluate the person's face after creating the requested setting and give the face, neck, ears, hair, clothing and body professional light that matches that setting. Keep both eyes readable, add only physically plausible catchlights, lift muddy shadows, control highlights and retain natural depth and texture. Match the person's source skin hue and depth exactly after neutralising only the original lighting cast. Never tan, darken, whiten, lighten, redden, orange-shift, grey or desaturate the skin. Improve a dull face through neutral exposure, key light and fill light only, not by recolouring, smoothing or reconstructing it. Before returning the image, verify that identity, expression, skin tone and facial proportions still match the source and that the face is not flat, dull, underexposed or disconnected from the new environment.`;

const LIFESTYLE_PORTRAIT_FINISH_PROMPT = `Mandatory Lifestyle collection finishing: preserve the requested real-world atmosphere, location, wardrobe, pose and candid character, but expose and white-balance the face as carefully as a premium lifestyle photograph. Correct facial skin independently from warm café lamps, green foliage, sunset warmth or mixed ambient light so the person's exact source skin hue and depth remain natural. Use believable environmental key light plus soft local fill to keep both eyes readable, open dull eye-socket and cheek shadows, add restrained natural catchlights and retain dimensional facial texture. The setting may remain warm or dramatic, but the face must not become orange, red, green, grey, tanned, muddy, flat or underexposed. Improve facial brightness through physically coherent light and exposure only; never whiten, recolour, smooth or reconstruct the person.`;

const SELFIE_PORTRAIT_FINISH_PROMPT = `Mandatory Selfies collection rules: treat the source as a real phone selfie and edit that same photograph rather than generating a new portrait. Preserve the original background, crop, camera angle, pose, gaze, expression, hairstyle, clothing, jewellery, facial geometry and every recognisable feature. Preserve the person's exact source skin hue and depth, pores, fine texture, natural asymmetry and apparent age. Do not replace or restage the environment; do not tan, whiten, lighten, reshape or slim the face; do not enlarge eyes, narrow the nose, sharpen the jaw, add makeup, remove permanent features, erase all skin texture or apply a beauty filter. Improve only the photographic capture qualities requested by the named preset. The result must look like the same selfie captured with better light and a better phone camera, never like an AI-generated studio portrait.`;

// Faithful photo enhancement uses its own contract, not the studio/backdrop
// directions intended for single-person portraits.
const SOURCE_PHOTO_ENHANCEMENT_PROMPT = `Edit the uploaded photograph itself, not a newly generated interpretation. Keep the exact number of people and preserve every person's identity independently: face shape, facial proportions, eyes, nose, lips, teeth, skin hue and depth, age, expression, gaze, hair, facial hair, glasses and other identity markers. Preserve natural pores and skin texture, moles, freckles, birthmarks and scars. Preserve children's actual age and proportions; do not adultify or beautify them. Do not smooth, reshape, slim, whiten or tan anyone, copy one face onto another, invent hidden facial features, add or remove people, alter hands or fingers, or change body proportions.
Preserve the source background, crop, framing, orientation, perspective, poses, spacing, clothing, jewellery, props and physical light direction. Improve only exposure, white balance, highlight and shadow detail, and restrained capture noise according to the selected recipe. Brighten faces through exposure and fill light while preserving each person's natural skin hue and depth; never make skin fairer to simulate brightness. Retain texture rather than inventing detail when a small, blurred, shadowed or partly hidden face cannot be recovered. Existing text and logos should remain as photographed; add no text, logos or watermarks. Return the same photograph with careful photographic corrections.`;

const DAILY_LOOK_BLEMISH_PROMPTS = Object.freeze({
  keep:`Blemish setting — Keep natural: preserve all visible skin detail exactly, including temporary blemishes. Do not remove, soften, heal or conceal spots.`,
  soften:`Blemish setting — Soften temporary blemishes: gently reduce only minor temporary spots and redness while retaining pores, fine texture and realistic tonal variation. The change must be subtle and must not resemble makeup or a beauty filter.`,
  reduce:`Blemish setting — Reduce visible blemishes: reduce clearly visible temporary spots and local redness more noticeably, while retaining pores, natural texture and realistic skin variation. Do not create plastic or airbrushed skin.`,
});

function dailyLookBlemishPrompt(style, level) {
  if (style.collection !== 'Selfies' && style.collection !== 'Face Booster') return '';
  const instruction = DAILY_LOOK_BLEMISH_PROMPTS[level] || DAILY_LOOK_BLEMISH_PROMPTS.soften;
  return `${instruction} Always preserve permanent identity features such as moles, freckles, birthmarks, scars and beauty marks.`;
}

const DAILY_LOOK_STYLES = Object.freeze([
  {
    // A once-in-a-while profile picture, not a daily look: a friendly stylised head-and-shoulders
    // cartoon built from the person's own photo. Always a square, whatever the source photo's shape.
    id:'vaultlix-avatar', name:'My Avatar', note:'A friendly cartoon portrait of you, made for your profile', collection:'Avatar',
    canvas:'square', size:'1024x1024', quality:'medium',
    prompt:`Turn the person in the uploaded photograph into a friendly, polished, stylised 3D-cartoon avatar for a messaging profile picture.

The avatar must be unmistakably the same person. Keep their face shape and proportions, skin tone, hair colour, hair style and hairline, eyebrows, eye shape and colour, nose, mouth, any facial hair, glasses or visible accessories, and the colour and neckline of their clothing. Keep their apparent age, gender presentation and build exactly as they are. Do not beautify, slim, age or change them in any way beyond the cartoon style.

Style: soft, smooth, appealing cartoon proportions with clean shading, expressive natural eyes and a warm, relaxed, slightly smiling expression. Front-facing, centred head and shoulders, with the whole head and both shoulders inside the frame and some space around them.

Background: one clean, flat, soft pastel colour that complements their skin and clothing. No scene, no props, no pattern, no gradient noise.

If the photograph contains several people, make the avatar of the single most prominent or central person only. Do not depict a celebrity, a character or any real person other than the one photographed. Do not generate any text, logo or watermark.`,
  },
  {
    id:'surprise-enhancer', name:'Surprise Enhancer', note:'A different curated transformation each time', collection:'Surprise Me',
    size:'1024x1024', quality:'high',
    prompt:`Enhance the uploaded photograph into a polished, profile-ready image following the selected transformation family. First inspect the source and identify whether it is a close portrait, half-body or full-body photograph, couple or group; identify the real environment; and identify the direction, softness and colour of its physical light sources. Apply the source-type and environment instructions inside the selected transformation instead of forcing every image into the same portrait or lighting template.

The input photograph is authoritative for identity. Preserve every visible person's exact face and unmistakable identity: face outline, forehead, hairline, eyebrow shape, eye shape and spacing, nose width and profile, cheeks, lips, teeth, smile, jaw, ears, skin tone, exact apparent age, expression, gaze, hairstyle, cultural markers and natural facial fullness. Do not reconstruct the face from a generic beauty ideal. Fresh lighting means flattering exposure and healthy natural skin texture, never making the person younger and never replacing or reshaping the face. Do not add wrinkles, eye bags, grey hair, plastic skin, new makeup, changed teeth, enlarged eyes, a narrowed nose, altered lips, a sharpened jaw or a slimmer face.

For Fix Lighting and Enhance Photo, treat this as a restrained edit of the original pixels: preserve the exact pose, body proportions, hands, clothing, camera viewpoint, lens perspective, crop, scene layout and object placement. Only photographic light and finishing may change. For explicitly illustrative transformations such as Caricature, Mini Me and Cinematic Anime, preserve recognisable identity and source relationships while applying the named medium. Preserve all visible people without adding, merging or omitting anyone. Keep anatomy accurate and head/body proportions natural. Maintain consistent light direction, colour temperature, shadows, perspective and depth across the complete image. Apply exactly the selected transformation as one coherent visual direction, not a collage or a random background swap. No text, logos or watermarks.`,
  },
  {
    id:'natural-polish', name:'Natural Polish', note:'Subtle cleanup without changing you', collection:'Face Booster', kind:'curated', quality:'high',
    prompt:`Retain the original composition and environment. Apply restrained professional retouching only: correct exposure and white balance, recover highlights and shadows, reduce camera noise, soften temporary blemishes while retaining pores, and add delicate eye and hair detail. Keep makeup, clothing, background, pose and lighting direction unchanged. It must look like the same photograph captured and finished more carefully.`,
  },
  {
    id:'selfie-polish', name:'Selfie Polish', note:'Balanced natural selfie enhancement', collection:'Selfies', provider:'openai', kind:'curated', quality:'high',
    prompt:`Enhance the uploaded selfie as a restrained edit of the same photograph. Preserve the original background, crop, camera angle, pose, gaze, expression, hairstyle, clothing, jewellery and every recognisable facial feature. Do not replace the setting or turn the image into a studio portrait. Correct front-camera exposure and mixed white balance; lift dull facial and under-eye shadows with believable soft fill; recover highlights; reduce phone-camera luminance and colour noise; restore gentle eye, eyebrow and hair detail; and improve mild softness without creating brittle sharpening. Preserve the person's exact source skin hue and depth, pores, fine texture, natural asymmetry and real apparent age. Do not tan, whiten, lighten, reshape or slim the face; do not enlarge eyes, narrow the nose, sharpen the jaw, add makeup, remove permanent features, erase all skin texture or apply a beauty filter. The result must look like the same selfie captured in better natural light with a better phone camera, not an AI-generated portrait.`,
  },
  {
    id:'selfie-soft-daylight', name:'Soft Daylight', note:'Fresh, natural window light', collection:'Selfies', provider:'openai', kind:'curated', quality:'high',
    prompt:`Refine the same selfie with believable soft daylight while retaining its original setting and composition. Correct white balance to clean neutral daylight, use a broad window-like key that agrees with the existing light direction, add gentle facial fill, open eye and cheek shadows, protect bright areas and retain smooth natural highlight roll-off. Keep the background recognisable and naturally illuminated; do not replace it, blur it excessively or create visible sun rays or artificial glow.`,
  },
  {
    id:'selfie-indoor-balance', name:'Indoor Balance', note:'Fix mixed room lighting', collection:'Selfies', provider:'openai', kind:'curated', quality:'high',
    prompt:`Correct the same indoor selfie without changing the room or the person. Remove unwanted yellow, orange, green or magenta colour casts from the face while allowing practical room lights to remain believable. Balance facial exposure with soft local fill, preserve ambient atmosphere, recover shadow and highlight detail, reduce phone noise and keep skin colour neutral and faithful to the source. Do not make the room look like daylight or replace its lighting design.`,
  },
  {
    id:'selfie-low-light', name:'Low-Light Selfie', note:'Clearer selfies in dim light', collection:'Selfies', provider:'openai', kind:'curated', quality:'high',
    prompt:`Rescue the same dim selfie while preserving its real night-time or low-light atmosphere. Lift the face naturally, correct mixed-light colour casts, reduce luminance and chroma noise, recover realistic eye and hair detail, protect lamps and bright screens from clipping and retain believable shadows. Do not turn night into daytime, invent facial detail, create waxy skin or replace the background.`,
  },
  {
    id:'selfie-outdoor', name:'Outdoor Selfie', note:'Balanced face and bright background', collection:'Selfies', provider:'openai', kind:'curated', quality:'high',
    prompt:`Finish the same outdoor selfie with balanced natural daylight. Recover bright sky or background detail where available, lift facial shadows with believable sky fill, neutralise reflected green or blue colour casts, control highlights and keep the actual weather and location authentic. Preserve the original background, crop and pose; do not add sunset light, fantasy skies, artificial lens flare or excessive background blur.`,
  },
  {
    id:'family-natural-group', name:'Natural Group', note:'Balanced light for everyone, same moment', collection:'Family & Friends', provider:'openai', kind:'curated', quality:'high',
    prompt:`Enhance this family, couple or group photograph with gentle exposure correction, accurate white balance, controlled highlights and restrained noise reduction. Evaluate every visible face separately so a darker or shadowed face is not neglected and a brighter face is not overexposed. Keep the original relative skin tones, natural differences in lighting, expressions, arrangement and background. Preserve overlaps, embraces, hands and contact between people exactly. Do not reposition anyone, restage the moment, replace the background, add makeup or retouch skin. If there is only one person, apply the same restrained correction without inventing companions.`,
  },
  {
    id:'family-indoor-rescue', name:'Indoor Rescue', note:'Clearer faces in dim or mixed room light', collection:'Family & Friends', provider:'openai', kind:'curated', quality:'high',
    prompt:`Correct a dim or mixed-light indoor family, couple or group photograph. Analyse each face's exposure and local colour cast independently. Gently lift underexposed facial midtones and open eye-socket shadows with believable soft fill aligned to the room's existing lights; neutralise unwanted yellow, green or magenta contamination while retaining the room's natural atmosphere. Protect already bright faces and highlights. Reduce camera noise conservatively without smoothing pores or reconstructing faces. Keep all faces, ages, expressions, positions, clothing, furniture and the original setting intact. For an adequately exposed or outdoor source, make only subtle corrections; do not introduce an indoor setting or artificial studio light.`,
  },
  {
    id:'family-celebration', name:'Celebration', note:'Natural faces, vibrant celebrations', collection:'Family & Friends', provider:'openai', kind:'curated', quality:'high',
    prompt:`Enhance the existing family or friends celebration photograph. Balance each visible face independently under decorative lamps, stage lights or flash; gently lift shadowed faces without clipping already bright faces. Correct unwanted colour casts on skin while preserving each person's original skin hue and depth and the celebration's ambient colours. Recover highlight detail in festive clothing and jewellery and apply restrained noise reduction. Keep the exact people, expressions, arrangement, decorations, attire, background and occasion. Do not invent a festival, add decorations, change clothing, apply beauty retouching or reconstruct small faces. If there is no celebration in the source, make only natural photographic corrections without adding one.`,
  },
  {
    id:'family-outdoor-balance', name:'Outdoor Balance', note:'Balanced faces in sun and shade', collection:'Family & Friends', provider:'openai', kind:'curated', quality:'high',
    prompt:`Balance an outdoor family, couple or friends photograph with mixed sun and shade. Evaluate every visible face separately: gently open shaded eye sockets and facial midtones with believable sky fill, protect sunlit faces and bright clothing, and recover existing sky highlights where possible. Neutralise unwanted foliage-green or blue-sky casts on skin without changing anyone's natural skin hue and depth. Preserve the actual weather, time of day, shadows, scenery, arrangement and expressions. Do not add golden-hour light, replace the sky, introduce artificial bokeh or rebuild blurred faces. For an indoor source, apply restrained exposure and white-balance correction without introducing an outdoor scene.`,
  },
  {
    id:'mirror-cleanup', name:'Mirror Cleanup', note:'Remove mirror smudges, keep your reflection', collection:'Mirror Selfies', provider:'openai', kind:'curated', quality:'high',
    prompt:`Apply gentle exposure and white-balance correction to the same mirror selfie. The sole scene-editing exception is conservative removal of isolated dust specks, fingerprints or small smudges on otherwise plain mirror or background surfaces, away from people and their reflections. Never clean across a face, hair, skin, clothing, phone, hands, fingers, jewellery, text, mirror edges or reflected objects; leave ambiguous marks unchanged. Preserve the phone, case, grip, every reflection, reflected orientation, perspective, background objects, pose and all occlusions exactly. Never flip the image, remove the phone, reveal hidden facial features, remove people or objects, erase permanent skin features, reshape a body or restage the room. If this is not a mirror photograph, apply only conservative photographic correction without inventing a mirror or performing scene cleanup.`,
  },
  {
    id:'mirror-selfie-enhance', name:'Mirror Selfie Enhance', note:'Lift shadows and balance colour', collection:'Mirror Selfies', provider:'openai', kind:'curated', quality:'high',
    prompt:`Enhance the original mirror selfie's photographic quality: correct face exposure and mixed-light white balance, recover highlights, gently open shadows and reduce capture noise while retaining facial texture. Preserve the phone, phone case, camera, hands, fingers, grip, reflection, mirror edges, original reflected orientation, perspective, background and body pose exactly. Keep every visible person and reflection as photographed. Never flip the image, remove the phone, reveal or invent a face or body area hidden behind it, add a second reflection, clean away scene details, change clothing, reshape the body or replace the background. If this is a normal selfie rather than a mirror photograph, enhance it conservatively without introducing a mirror, phone or reflection.`,
  },
  {
    id:'soft-daylight', name:'Soft Daylight', note:'Clean window-light freshness', collection:'Face Booster', kind:'curated', quality:'high',
    prompt:`Preserve the scene and pose while refining the photograph into soft natural daylight. Use a large window-like key that agrees with the existing light direction, gentle facial fill, neutral whites, accurate skin colour, open shadows and smooth highlight roll-off. Keep realistic skin texture and avoid artificial glow, background replacement or beauty-filter styling.`,
  },
  {
    id:'studio-clarity', name:'Studio Clarity', note:'Crisp detail and balanced light', collection:'Face Booster', kind:'curated', quality:'high',
    prompt:`Preserve the complete source composition. Give it the clarity of a professionally lit portrait: controlled contrast, clean neutral colour, recoverable sharpness, subtle facial light shaping and restrained subject separation. Do not replace the background, change clothing, alter the pose or create exaggerated HDR detail.`,
  },
  {
    id:'low-light-rescue', name:'Low-Light Rescue', note:'Natural detail from dim photos', collection:'Face Booster', kind:'curated', quality:'high',
    prompt:`Repair a dim or noisy portrait while retaining its real time of day and atmosphere. Correct colour casts, lift the face naturally, suppress chroma and luminance noise, recover usable detail and protect practical lights from clipping. Do not turn night into daytime, invent missing facial features or produce waxy skin.`,
  },
  {
    id:'outdoor-balance', name:'Outdoor Balance', note:'Even skin and sky in daylight', collection:'Face Booster', kind:'curated', quality:'high',
    prompt:`Finish the existing outdoor portrait with balanced natural daylight. Recover sky and bright background detail where available, lift facial shadows, neutralise unwanted colour casts and keep foliage, architecture and weather authentic. Preserve the precise location, crop, pose and wardrobe; avoid fake sunset light or excessive background blur.`,
  },
  {
    id:'warm-glow', name:'Warm Glow', note:'Gentle warmth, never orange', collection:'Face Booster', kind:'curated', quality:'high',
    prompt:`Give the existing photograph an elegant warm finish with softly luminous skin, controlled golden highlights and neutral shadow detail. Warmth must follow the real light sources and remain subtle; whites stay believable and skin must never become orange, over-smoothed or lightened. Preserve scene, pose, clothing and composition.`,
  },
  {
    id:'classic-white-studio', name:'Classic White', note:'Timeless bright studio portrait', collection:'Signature Studio', provider:'gemini', kind:'curated', quality:'high',
    prompt:`Create a premium contemporary studio portrait on a clean soft-white seamless background. Relight the person for this bright studio: use a large soft key about 30 to 45 degrees from camera, soft frontal fill to lift eye sockets, cheeks and jaw shadows, clean natural catchlights, neutral daylight white balance and subtle hair-and-shoulder separation. Bring a dull or underexposed face to a clear flattering exposure with dimensional modelling and smooth highlight roll-off. Compare the finished face to the source and preserve the exact original skin hue and depth: the white background must not make the skin tanned, darker, warmer, redder, orange, grey, pale or washed out. Improve brightness only through neutral light and exposure, never by recolouring skin or changing facial features. Keep the face at least as clearly exposed as in the source while preserving natural shadow shape and texture. Use an 85mm portrait perspective and an uncluttered head-and-shoulders or half-body composition appropriate to the source. Preserve the person's actual clothing identity and do not automatically add formal attire.`,
  },
  {
    id:'warm-ivory-studio', name:'Warm Ivory', note:'Soft, refined and inviting', collection:'Signature Studio', provider:'gemini', kind:'curated', quality:'high',
    prompt:`Create a refined editorial studio portrait against a warm ivory seamless background. Treat source underexposure as a lighting defect that must be corrected, not preserved. Meter every visible face independently before finishing the portrait. If the source is dim or uneven, raise facial midtones by believable studio relighting: use a broad neutral-warm key about 30 to 45 degrees from camera, stronger soft frontal fill to open both eye sockets, cheeks, jaw and beard shadows, clear natural catchlights, gentle under-chin bounce and subtle hair-and-shoulder separation from the ivory background. Each face must be at least as clear, bright and readable as a correctly exposed professional studio photograph, while retaining dimensional shadow shape and smooth highlight roll-off.

Correct mixed-light yellow, green, orange or grey casts on each face independently and preserve each person's exact source skin hue and depth, pores, facial hair and natural texture. Brighten through illumination and exposure only: do not whiten, lighten, tan, recolour, smooth or reconstruct skin, and do not change identity, facial geometry, expression or apparent age. For couples or groups, do not let one person's face remain darker or duller than another because of the source lighting; balance their facial exposure naturally without making their complexions identical. Use restrained contrast and balanced framing derived from the source. Preserve wardrobe identity, body shape and expression; keep the palette warm-neutral and modern rather than vintage, yellow or sepia.`,
  },
  {
    id:'charcoal-studio', name:'Charcoal', note:'Rich contrast, modern finish', collection:'Signature Studio', provider:'gemini', kind:'curated', quality:'high',
    prompt:`Create a premium portrait on a deep charcoal studio background. Keep the face clearly and naturally exposed against the dark setting: use a broad soft sculpting key, enough controlled fill to preserve both eyes and shadow-side facial detail, natural catchlights and a subtle rim that separates hair and shoulders without theatrical colour. Do not crush facial shadows or make the complexion grey. Retain real skin tone, clothing details and authentic facial texture. The mood is confident and contemporary, not dark, harsh or cinematic fantasy.`,
  },
  {
    id:'window-light-portrait', name:'Window Light', note:'Quiet natural editorial light', collection:'Signature Studio', provider:'openai', kind:'curated', quality:'high',
    prompt:`Create a calm editorial portrait beside a large unseen window. The face is the exposure priority: meter it independently from the bright window and raise facial midtones with broad soft directional daylight plus enough neutral bounce fill to clearly reveal both eyes, eye sockets, cheeks, jaw and facial hair. Add clean natural catchlights, gently reduce dull under-eye and cheek shadows, control forehead and nose highlights, and retain believable dimensional depth. The finished face must look clearly illuminated and professionally photographed, never flat, grey, muddy or underexposed.

Apply only restrained natural touch-up: gently reduce minor temporary blemishes, uneven redness and camera noise while preserving pores, real skin texture, permanent marks, facial hair and apparent age. Preserve the exact identity, facial geometry, expression and source skin hue and depth; do not whiten, tan, recolour, reshape, beautify or apply a waxy beauty-filter finish. Use neutral skin colour, smooth highlight roll-off, gentle shadow falloff and an elegant neutral interior or simple backdrop. Preserve the person's clothing and expression and keep the result candid and believable. Avoid overexposure, dramatic sun rays, ornate decor or excessive blur.`,
  },
  {
    id:'luxury-minimal', name:'Luxury Minimal', note:'High-end portrait, no clutter', collection:'Signature Studio', provider:'gemini', kind:'curated', quality:'high',
    prompt:`Create a high-end minimalist portrait with refined neutral materials, restrained colour and generous negative space. Give the person precise editorial lighting: a broad flattering key, gentle facial fill, natural catchlights, controlled skin highlights and subtle separation, correcting dull exposure without changing skin tone or facial structure. Keep the person unmistakably themselves and preserve their wardrobe style. The setting should feel current and architecturally plausible, with no fake luxury logos, ornate props or dated decor.`,
  },
  {
    id:'high-end-cafe', name:'High-End Café', note:'Natural social portrait', collection:'Lifestyle', provider:'openai', kind:'curated', quality:'high', complexity:'medium',
    prompt:`Place the person naturally in a contemporary high-end café during the elegant 5–6 PM transition from late daylight to early evening. Show a believable mix of soft blue-gold window light outside and restrained warm practical lighting inside, with gentle reflections, dimensional shadows and subtle background activity. The café should feel atmospheric, modern and occupied rather than brightly floodlit or staged.

Use a warm-neutral photographic white balance of approximately 5000–5200 K across the complete subject, including face, neck, hair, hands and clothing, so the person belongs naturally in the café light. Do not leave the subject in cool or pure-white source lighting, and do not render the scene with flat cool-white ceiling light, sterile illumination or an overall orange cast. Relight the person with broad directional window light, soft warm ambient fill and a restrained practical-light edge so both eyes, the exact complexion and natural facial texture stay clear, luminous and dimensional. Add natural catchlights, gently open eye-socket and cheek shadows, control highlights and preserve the person's exact source skin hue and depth.

Match the subject to the café's physical scale and camera perspective. Preserve the source framing where practical; if recomposition is needed, use a natural environmental portrait rather than enlarging the person into the foreground. Match camera height, focal length, floor or seat contact and depth of field, and keep the head and body correctly proportioned relative to café chairs, tables, counters, doors and other people. The subject must not look pasted in, oversized or closer to the camera than the scene supports. Use realistic perspective and depth, as if photographed candidly by a friend. Preserve pose and wardrobe cues where possible.

Facial identity has absolute priority over the café styling. Treat the uploaded face as an immutable reference: do not redraw, reinterpret, beautify or refine its geometry; do not change the eyes, eyebrows, nose, lips, jaw, facial hair, hairline, expression, age, asymmetry, pores or recognisable marks. Improve only the illumination falling on that same face. If any scene instruction conflicts with identity preservation, leave the face unchanged and adapt the café around it. Avoid visible brands, artificial luxury, empty uncanny interiors, dated décor, blown highlights and muddy facial shadows.`,
  },
  {
    id:'golden-hour', name:'Golden Hour', note:'Modern outdoor warmth', collection:'Lifestyle', provider:'openai', kind:'curated', quality:'high',
    prompt:`LIGHTING-ONLY EDIT. Edit the uploaded photograph itself as the identical camera frame, not a recreated portrait. The source photograph is the immutable reference for every visible person and all scene content. Preserve the exact number of people, composition, crop, camera perspective, poses, bodies, hands, clothing, accessories, background architecture, objects and existing text. Do not restage, reframe, replace the background, add objects or invent hidden detail.

Facial identity and texture have absolute priority over the lighting effect. Preserve every person's exact face geometry and proportions, eyes, eyelids, eyebrows, nose, lips, teeth, cheeks, jaw, ears, hairline, hairstyle, facial hair, expression, gaze, apparent age and natural asymmetry. Preserve natural pores and skin texture, fine lines, wrinkles, acne, blemishes, scars, freckles, moles and all recognisable marks exactly as photographed. Do not redraw, retouch, smooth or refine the face. NO skin smoothing, denoising, noise reduction, sharpening, detail recovery, blemish removal, beauty enhancement, makeup, skin evening, face reshaping or feature correction. Preserve the exact smile and mouth opening, lip contour, gum visibility, visible tooth count, individual tooth shapes and sizes, tooth positions, spacing, gaps, overlaps, rotations, alignment and bite exactly as photographed. Do not straighten, align, whiten, resize, replace, add or remove teeth; do not close gaps, correct a bite, symmetrise the smile or invent teeth hidden by lips or shadow. No dental correction or smile enhancement. Retain the original mouth and teeth even if they are irregular, blurred or partly hidden; change only the light falling on them. Do not alter eye reflections, add catchlights, whiten teeth or change skin hue or inherent skin depth.

The only permitted edit is the illumination falling on existing surfaces: clearly visible late-afternoon warm directional sunlight consistent with the source light direction, balanced natural fill, controlled highlight exposure and soft shadow illumination. Preserve underlying facial texture and local detail even in shadows; do not replace detail with generated or cleaned-up skin. Apply warmth to the light, not the person's skin colour. Keep the source skin tone natural without tanning, whitening or an orange cast. Do not apply a separate facial touch-up or portrait finishing pass. The result must look like the identical camera frame professionally relit and graded, not a newly generated portrait.

Priority rule: unchanged facial features and texture take precedence over the strength of the golden-hour effect. If a lighting effect would require changing any facial feature or texture, reduce or omit that effect instead. Before returning the image, compare every face against the source and reject any beautification, smoothing, retouching, geometry change, expression change or invented skin detail. Return only the lighting-edited photograph, with no added text, logos, watermark, fantasy sky or artificial sun flare.`,
  },
]);
const FREE_NUMBER_INACTIVITY_MS = 730 * DAY_MS;
const NUMBER_RETENTION_SWEEP_MS = process.env.NODE_ENV === 'test' && process.env.TEST_NUMBER_RETENTION_SWEEP_MS
  ? Number(process.env.TEST_NUMBER_RETENTION_SWEEP_MS)
  : 6 * 60 * 60 * 1000;
const ACTIVITY_PERSIST_INTERVAL_MS = 6 * 60 * 60 * 1000;
const ACCOUNT_SESSION_TTL_MS = 30 * DAY_MS;
const ACCOUNT_SESSION_RENEW_WINDOW_MS = 7 * DAY_MS;
const activityPersistedAt = new Map();
const RECLAIM_WARNING_WINDOWS = [
  { id:'6-months', remainingMs:183 * DAY_MS, label:'6 months' },
  { id:'3-months', remainingMs:92 * DAY_MS, label:'3 months' },
  { id:'30-days', remainingMs:30 * DAY_MS, label:'30 days' },
  { id:'7-days', remainingMs:7 * DAY_MS, label:'7 days' },
];

// ── /api/send content sizing ─────────────────────────────────────────────
// These were measured against the client's actual code, not guessed. A
// file/GIF attachment never gets client-side compression (compressImageFile
// in client/index.html only touches non-GIF images; the generic "File"
// attach option never compresses anything), so a full MAX_FILE_SIZE (100MB,
// client/index.html) attachment is a real, legitimate send. That raw file
// goes through base64 -> JSON-wrap -> AES-GCM encrypt -> base64 AGAIN
// (encryptMsg in client/index.html), which comes out to about 177.8MB for a
// 100MB input — a naive "base64 inflates ~33%" estimate (~133.4MB) misses the
// second base64 layer encryptMsg adds and would reject real attachments. A
// full 5-minute voice note, measured from this app's actual MediaRecorder
// default bitrate (~129kbps, no explicit bitrate is ever set), came out far
// smaller (~8.17MB) and isn't the binding constraint.
const MAX_MESSAGE_CONTENT_BYTES = 192 * 1024 * 1024; // headroom for a 100MB video after double-base64 expansion (~177.8MB)

// A per-room budget can never bound total memory on its own — room
// creation is attacker-controlled (rate-limited, but not capped), so
// per-room x unbounded-rooms is still unbounded. The actual bound has to be
// GLOBAL, sized off what this container is actually allowed to use.
//
// os.totalmem() is deliberately NOT used here — inside a container it
// reports the HOST's total memory, not the cgroup limit this process is
// actually confined to, and would badly overestimate how much headroom
// really exists (a container capped at 512MB on a 64GB host would compute
// its budget as if it had 64GB to work with). Reading the cgroup limit
// directly is the only way to get the number that actually matters.
function getContainerMemoryLimit() {
  try { // cgroup v2
    const v = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (v && v !== 'max') return parseInt(v, 10);
  } catch (e) {}
  try { // cgroup v1
    const v = fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim();
    const n = parseInt(v, 10);
    if (n > 0 && n < 2 ** 53) return n; // v1 reports a huge sentinel value for "unlimited"
  } catch (e) {}
  return null;
}

// Conservative fixed fallback for when neither cgroup file is readable
// (non-Linux dev machine, a sandboxed environment without cgroups exposed,
// etc). Previously 128MB — raised after the baseline-subtraction formula
// below showed that 128MB minus FIXED_BASELINE (150MB) is NEGATIVE: a
// production server whose cgroup detection happens to fail would come up
// completely unusable (a zero/undefined budget) rather than merely
// degraded. 512MB keeps it functional — usable = 362MB, GLOBAL_BYTE_BUDGET
// = 144.8MB — at the cost of a smaller budget than a correctly-detected
// larger container would get. This is a "stay safe AND STAY WORKING when
// we can't see the real number" floor, not a target.
const FALLBACK_MEMORY_LIMIT = 512 * 1024 * 1024;

const detectedMemoryLimit = getContainerMemoryLimit();
if (detectedMemoryLimit === null) {
  console.warn(`Container memory limit could not be detected (no readable cgroup v1/v2 file) — falling back to a conservative ${FALLBACK_MEMORY_LIMIT / 1024 / 1024}MB assumption. Byte budgets below will be smaller than they could be on the real container size.`);
} else {
  console.log(`Detected container memory limit: ${detectedMemoryLimit} bytes (${(detectedMemoryLimit / 1024 / 1024).toFixed(1)}MB).`);
}
const EFFECTIVE_MEMORY_LIMIT = detectedMemoryLimit || FALLBACK_MEMORY_LIMIT;

// Baseline-subtraction, not a flat percentage of the raw limit — a flat
// percentage asks small containers to fund the SAME fixed cost (Node/V8's
// own baseline, connection buffers, GC bookkeeping, concurrent-request
// transients) out of an already-small remainder, when that fixed cost
// doesn't actually shrink just because the container is smaller. Subtract
// it first, THEN size the budget off whatever's actually left.
//
// FIXED_BASELINE covers:
//   - Node/V8's own baseline (loaded modules, ws/webpush, connection
//     buffers, GC bookkeeping).
//   - Concurrent-request transients: each in-flight /api/send holds
//     several copies of its own body at once while being processed — the
//     accumulated chunks array, the Buffer.concat result, the
//     .toString('utf8') conversion, and the JSON.parse'd content string —
//     roughly 4x that one request's size, bounded by BODY_LIMIT_SEND
//     (20MB) per request and by however many large sends land
//     concurrently. (Not client-side encryptMsg/decryptMsg — this server
//     never encrypts or decrypts anything, by E2E design; the real
//     server-side equivalent is this JSON.parse/JSON.stringify cycle.)
const FIXED_BASELINE = 150 * 1024 * 1024;
const usableMemory = EFFECTIVE_MEMORY_LIMIT - FIXED_BASELINE;

// V8 caps how long a single JS string can ever be — saveSnapshot's
// JSON.stringify builds ONE string containing every room's content, so
// this is a hard ceiling on GLOBAL_BYTE_BUDGET, not just a memory concern:
// a budget large enough to approach it makes that JSON.stringify call
// throw RangeError: Invalid string length at the worst possible moment
// (mid-shutdown), and the snapshot fails. Logged explicitly at boot so the
// actual value on whatever Node build this runs is on record, not assumed
// (512MB on some builds, 1GB on others).
const V8_STRING_CAP = require('buffer').constants.MAX_STRING_LENGTH;
console.log(`V8 MAX_STRING_LENGTH on this Node build (${process.version}): ${V8_STRING_CAP} bytes (${(V8_STRING_CAP / 1024 / 1024).toFixed(1)}MB).`);

// Flat ceiling independent of both container size and the V8 string cap —
// Railway bills on resource usage, so an oversized budget is a cost lever
// on its own even setting aside the crash risk above: something has to
// stop GLOBAL_BYTE_BUDGET from scaling up forever just because a bigger
// plan gets attached to this service later.
const HARD_CAP = 256 * 1024 * 1024;

// 2.5x covers the snapshot-time ~2.05x derived below, plus margin:
// saveSnapshot's JSON.stringify builds one big string containing every
// room's content on top of the still-live in-memory objects (nothing is
// freed until the synchronous call returns) — so snapshot time alone peaks
// around ~2x GLOBAL_BYTE_BUDGET, on top of GLOBAL_BYTE_BUDGET itself being
// "live" — call that ~2.05x total, and 2.5x leaves a bit of slack above it.
let GLOBAL_BYTE_BUDGET;
if (usableMemory <= 0) {
  // Not silently floored to something that "just works" — a container
  // this small genuinely cannot run this app safely at any budget, and
  // that's worth seeing at boot, not discovering later as "why did every
  // message just vanish."
  console.warn(`FIXED_BASELINE (${FIXED_BASELINE} bytes) alone exceeds the effective memory limit (${EFFECTIVE_MEMORY_LIMIT} bytes) — this container is too small to run this app at any budget. GLOBAL_BYTE_BUDGET is 0; every message will be evicted immediately after being accepted.`);
  GLOBAL_BYTE_BUDGET = 0;
} else {
  // Three independent ceilings, smallest wins — container memory is not
  // the only constraint. Named and logged individually so which one
  // actually bound the budget is visible in Railway logs, not something
  // that has to be re-derived from arithmetic after the fact.
  const candidates = [
    { name: 'container-memory-derived (usable / 2.5)', value: Math.floor(usableMemory / 2.5) },
    { name: 'V8-string-cap-derived (MAX_STRING_LENGTH * 0.5)', value: Math.floor(V8_STRING_CAP * 0.5) },
    { name: 'hard cap', value: HARD_CAP },
  ];
  let winner = candidates[0];
  for (const c of candidates) if (c.value < winner.value) winner = c;
  GLOBAL_BYTE_BUDGET = winner.value;
  console.log(`GLOBAL_BYTE_BUDGET candidates: ${candidates.map(c => `${c.name}=${c.value} bytes (${(c.value / 1024 / 1024).toFixed(1)}MB)`).join(', ')} — using ${winner.name} = ${GLOBAL_BYTE_BUDGET} bytes.`);
  // A container small enough that the computed budget can't hold one
  // legitimate max-size attachment (MAX_MESSAGE_CONTENT_BYTES, ~19MB)
  // means this app's large-attachment feature and this container's real
  // size are fundamentally in conflict — no formula resolves that, it
  // just needs a bigger container or a lower MAX_MESSAGE_CONTENT_BYTES.
  // Not silently floored/overridden here (that would risk exceeding the
  // real, detected limit instead) — just made loud, since it would
  // otherwise show up ONLY as "large sends mysteriously never arrive,"
  // discovered case-by-case in the wild.
  if (GLOBAL_BYTE_BUDGET < MAX_MESSAGE_CONTENT_BYTES) {
    console.warn(`GLOBAL_BYTE_BUDGET (${GLOBAL_BYTE_BUDGET} bytes) is SMALLER than MAX_MESSAGE_CONTENT_BYTES (${MAX_MESSAGE_CONTENT_BYTES} bytes) — a single max-size attachment can exceed the entire global budget and be evicted immediately after being accepted. This container is too small for this app's large-attachment feature as configured.`);
  }
}

// Fairness cap, not a memory bound (the global budget above is the actual
// bound) — stops any single room from consuming the whole global budget by
// itself and starving every other room. 25% of the global budget, i.e. at
// most 4 rooms could simultaneously sit at the fairness cap before the
// global bound would already have started evicting from whichever of them
// is largest.
//
// Floored at MAX_MESSAGE_CONTENT_BYTES — confirmed by testing that without
// this floor, a small enough global budget (25% of it landing under ~19MB)
// meant a single legitimate full-size attachment got accepted (200 OK,
// sender's own client renders it optimistically) and then evicted by THIS
// room's own fairness loop before the request handler even returned,
// milliseconds later — the recipient's next poll would never see it, with
// no error surfaced anywhere on either side. Raising this floor doesn't
// weaken the actual memory bound: GLOBAL_BYTE_BUDGET (and the warning
// above) is what that bound really is, and cross-room eviction there is
// unaffected by how high any one room's own fairness threshold sits.
const ROOM_BYTE_BUDGET = Math.max(Math.floor(GLOBAL_BYTE_BUDGET * 0.25), MAX_MESSAGE_CONTENT_BYTES);

console.log(`Byte budgets: global=${GLOBAL_BYTE_BUDGET} bytes (${(GLOBAL_BYTE_BUDGET / 1024 / 1024).toFixed(1)}MB), per-conversation fairness cap=${ROOM_BYTE_BUDGET} bytes (${(ROOM_BYTE_BUDGET / 1024 / 1024).toFixed(1)}MB).`);

// Even at zero messages, a room still costs real memory (a Map entry, two
// member records, ~20 scalar fields) — unbounded room COUNT is a separate
// DoS surface from unbounded room BYTES, and the byte budgets above do
// nothing to stop it. /api/create is already rate-limited per IP (8/10min),
// but that alone doesn't bound a distributed/many-IP campaign. 2000 is
// deliberately generous for this app's actual real-world scale (a niche
// anonymous 1:1 messenger, not a mass consumer app) while still being a
// hard, finite ceiling — at even a generous 10KB/room empty-state estimate,
// 2000 rooms is ~20MB, nowhere near the byte budgets above.
const MAX_CONCURRENT_ROOMS = 2000;
const MESSAGE_EDIT_WINDOW_MS = 30 * 60 * 1000;

// Sum of every room's byteSize — the actual global memory bound tracked in
// real time, maintained everywhere room.byteSize is (pushRoomMsg,
// deleteRoomMsgContent, clear-chat's reset, destroyRoom below). A room's
// OWN byteSize existing without this would mean the fairness cap works but
// nothing actually enforces the global bound.
let totalByteSize = 0;

// Every room.msgs.push(...) site in this file must go through here instead
// of pushing directly. This is the fix for a real bug: /api/leave used to
// push its "X left" system message straight onto room.msgs with no trim of
// its own, relying entirely on /api/send happening to run the only count
// cap that existed anywhere — a push path that doesn't go through /api/send
// had nothing bounding its growth at all. Centralizing it here means a new
// push site can't quietly reintroduce that same unbounded-growth bug by
// forgetting to copy the trim logic along with it.
//
// room.byteSize/totalByteSize are running totals, updated here and in
// deleteRoomMsgContent/destroyRoom below, rather than recomputed by
// rescanning on every call (the previous trimRoomToByteBudget did exactly
// that — an O(n) scan on every single /api/send). Two separate eviction
// passes: first the per-room fairness cap (100 messages OR
// ROOM_BYTE_BUDGET bytes, whichever hits first, evicted from THIS room),
// then the global bound (GLOBAL_BYTE_BUDGET bytes total, evicted from
// whichever room is actually largest right now — not necessarily this one;
// the room being written to at this moment might be small while some OTHER
// room is the one actually hogging memory).
function pushRoomMsg(room, msg) {
  room.msgs.push(msg);
  const added = msg.content ? msg.content.length : 0;
  room.byteSize = (room.byteSize || 0) + added;
  totalByteSize += added;

  while (room.msgs.length > 100 || room.byteSize > ROOM_BYTE_BUDGET) {
    if (!room.msgs.length) break; // defensive — byteSize should already be 0 here too
    const removableIndex = room.msgs.findIndex(message => !isUnacknowledgedPrivacyCaptureEvent(message));
    if (removableIndex < 0) break;
    const [removed] = room.msgs.splice(removableIndex, 1);
    const freed = removed.content ? removed.content.length : 0;
    room.byteSize -= freed;
    totalByteSize -= freed;
  }
  if (room.byteSize < 0) room.byteSize = 0; // defensive floor against any accounting drift

  while (totalByteSize > GLOBAL_BYTE_BUDGET) {
    let largest = null;
    for (const r of rooms.values()) {
      if (!r.msgs.some(message => !isUnacknowledgedPrivacyCaptureEvent(message))) continue;
      if (!largest || (r.byteSize || 0) > (largest.byteSize || 0)) largest = r;
    }
    if (!largest) break; // defensive — totalByteSize should already be 0 if nothing has content left
    const removableIndex = largest.msgs.findIndex(message => !isUnacknowledgedPrivacyCaptureEvent(message));
    if (removableIndex < 0) break;
    const [removed] = largest.msgs.splice(removableIndex, 1);
    const freed = removed.content ? removed.content.length : 0;
    largest.byteSize = Math.max(0, (largest.byteSize || 0) - freed);
    totalByteSize -= freed;
  }
  if (totalByteSize < 0) totalByteSize = 0;
}

// The in-memory projection keeps only the newest 100 live messages, but the
// deletion tombstones must survive that cap. They carry no `seq`, so they used
// to sort to the very front and get sliced off whenever a conversation had a
// full 100 messages — and every mutating request (including the peer's
// /api/poll) reloads the conversation from PostgreSQL, so in any busy chat the
// peer was never told about a "delete for everyone".
function withRetainedTombstones(liveMessages, tombstones) {
  const ordered = [...liveMessages].sort((left, right) => (left.seq || 0) - (right.seq || 0));
  const protectedEvents = ordered.filter(message =>
    (message?.privacyEvent === 'screenshot' || message?.privacyEvent === 'screen-recording') && !message.readAt);
  const protectedIds = new Set(protectedEvents.map(message => message.id));
  const live = [...ordered.filter(message => !protectedIds.has(message.id)).slice(-100), ...protectedEvents]
    .sort((left, right) => (left.seq || 0) - (right.seq || 0));
  const liveIds = new Set(live.map(message => message.id));
  const kept = (tombstones || []).filter(tombstone => !liveIds.has(tombstone.id))
    .sort((left, right) => (left.deletionSeq || 0) - (right.deletionSeq || 0));
  return [...kept, ...live];
}

// PostgreSQL is the durable ciphertext history. The live conversation map is
// only a bounded projection used by the existing HTTP and signaling protocol.
// A full client bootstrap therefore reconciles that projection with PostgreSQL
// before returning history; plaintext remains exclusively on the devices.
async function hydrateRoomMessagesFromPostgres(roomCode, room, client = null) {
  if (!postgresEnabled) return;
  const databaseClient = client || postgresStore.pool;
  const [recentMessages, protectedEvents, tombstones] = await Promise.all([
    postgresStore.loadEncryptedMessages(roomCode, 100, Date.now(), databaseClient),
    postgresStore.loadUnacknowledgedPrivacyEvents(roomCode, 100, Date.now(), databaseClient),
    postgresStore.loadDeletionTombstones(roomCode, Date.now(), databaseClient),
  ]);
  const durableMessages = [...new Map([...recentMessages, ...protectedEvents].map(message => [message.id, message])).values()];
  const tokenByHash = new Map();
  for (const tokenHash of room.members.keys()) tokenByHash.set(tokenHash, tokenHash);

  const existingById = new Map(room.msgs.map(message => [message.id, message]));
  const restoredMessages = [];
  for (const durable of durableMessages) {
    const from = tokenByHash.get(durable.senderTokenHash);
    if (!from) continue;
    const existing = existingById.get(durable.id);
    const sentAt = new Date(durable.ts);
    restoredMessages.push({
      seq:durable.seq,
      id:durable.id,
      type:durable.type === 'edit' ? 'edit' : 'message',
      editOf:durable.editOf || null,
      from,
      name:room.members.get(from)?.name || existing?.name || null,
      content:durable.content,
      viewOnce:durable.viewOnce,
      time:existing?.time || `${sentAt.getHours().toString().padStart(2,'0')}:${sentAt.getMinutes().toString().padStart(2,'0')}`,
      ts:durable.ts,
      expiresAt:durable.expiresAt,
      deleteTimerSeconds:durable.deleteTimerSeconds,
      privacyEvent:durable.privacyEvent,
      deliveredAt:durable.deliveredAt ?? existing?.deliveredAt ?? null,
      readAt:durable.readAt ?? existing?.readAt ?? null,
      reactions:durable.reactions || existing?.reactions || {},
      reactionSeq:durable.reactionSequence || existing?.reactionSeq || 0,
      readReported:existing?.readReported || false,
    });
  }

  // System events are process-local presentation state and are not part of
  // encrypted history. Preserve the genuine ones while replacing only the
  // ciphertext records with PostgreSQL's authoritative, deletion-aware set.
  const systemMessages = room.msgs.filter(message => message.type === 'system');
  const oldBytes = room.byteSize || 0;
  room.msgs = withRetainedTombstones([...systemMessages, ...restoredMessages], tombstones);
  room.byteSize = room.msgs.reduce((sum, message) => sum + (message.content ? message.content.length : 0), 0);
  totalByteSize = Math.max(0, totalByteSize - oldBytes + room.byteSize);
  const highestSequence = room.msgs.reduce((highest, message) => Math.max(highest, message.seq || 0), 0);
  room.seq = Math.max(room.seq || 0, highestSequence);
  // PostgreSQL is authoritative after a restart. Without restoring this
  // watermark, /api/poll returned 0 and every hydrated inbox row fell back
  // to the same local session-save time instead of its actual last message.
  const durableLastMessageAt = restoredMessages.filter(message => message.type === 'message').reduce((latest, message) => {
    const timestamp = new Date(message.ts || 0).getTime() || 0;
    return Math.max(latest, timestamp);
  }, 0);
  room.lastMessageAt = Math.max(Number(room.lastMessageAt) || 0, durableLastMessageAt);
}

async function loadConversationFromPostgres(roomCode, client = null) {
  if (!postgresEnabled || typeof roomCode !== 'string' || !roomCode) return rooms.get(roomCode) || null;
  const record = await postgresStore.loadConversation(roomCode, client || postgresStore.pool);
  if (!record) { evictConversationCache(roomCode); return null; }
  const room = {
    ...record,
    members:new ConversationMembers(record.members),
    msgs:[], byteSize:0,
    activeCall:false, ringingUntil:0, callTerminal:null,
    nativeCallId:null, nativeCalleeToken:null, nativeInviteId:null,
  };
  const [recentMessages, protectedEvents, tombstones] = await Promise.all([
    postgresStore.loadEncryptedMessages(roomCode, 100, Date.now(), client || postgresStore.pool),
    postgresStore.loadUnacknowledgedPrivacyEvents(roomCode, 100, Date.now(), client || postgresStore.pool),
    postgresStore.loadDeletionTombstones(roomCode, Date.now(), client || postgresStore.pool),
  ]);
  const durableMessages = [...new Map([...recentMessages, ...protectedEvents].map(message => [message.id, message])).values()];
  room.msgs = withRetainedTombstones(durableMessages.map(message => {
    const member = room.members.get(message.senderTokenHash);
    const sentAt = new Date(message.ts);
    return {
      seq:message.seq, id:message.id, type:message.type === 'edit' ? 'edit' : 'message', editOf:message.editOf || null, from:message.senderTokenHash,
      name:member?.name || null, content:message.content, viewOnce:message.viewOnce,
      time:`${sentAt.getHours().toString().padStart(2,'0')}:${sentAt.getMinutes().toString().padStart(2,'0')}`,
      ts:message.ts, expiresAt:message.expiresAt,
      deleteTimerSeconds:message.deleteTimerSeconds, privacyEvent:message.privacyEvent,
      deliveredAt:message.deliveredAt, readAt:message.readAt,
      reactions:message.reactions || {}, reactionSeq:message.reactionSequence || 0,
      readReported:false,
    };
  }), tombstones);
  room.byteSize = room.msgs.reduce((sum, message) => sum + (message.content ? message.content.length : 0), 0);
  evictConversationCache(roomCode);
  rooms.set(roomCode, room);
  totalByteSize += room.byteSize;
  return room;
}

async function ensureConversationLoaded(roomCode, { force = false, client = null } = {}) {
  if (!postgresEnabled) return rooms.get(roomCode) || null;
  if (!force && rooms.has(roomCode)) return rooms.get(roomCode);
  return loadConversationFromPostgres(roomCode, client);
}

// Shared by every place that nulls a message's content out from under it —
// the disappearing-message sweep below, /api/delete-message, and
// /api/view-once-opened — so room.byteSize AND totalByteSize stay in sync
// with what's actually still held in memory. Missing this in even one of
// those three call sites would leave both permanently overcounting real
// memory use (harmless to security, but it would make rooms evict other,
// still-live messages more aggressively than they need to) — centralized
// here for the same reason pushRoomMsg is: three separate call sites is
// three chances to forget one.
function deleteRoomMsgContent(room, msg, deletionSequence = null) {
  if (msg.content) {
    const freed = msg.content.length;
    room.byteSize = Math.max(0, (room.byteSize || 0) - freed);
    totalByteSize = Math.max(0, totalByteSize - freed);
  }
  msg.content = null;
  msg.deleted = true;
  msg.deletionSeq = deletionSequence == null ? ++room.deletionSeq : deletionSequence;
  room.deletionSeq = Math.max(room.deletionSeq || 0, msg.deletionSeq);
}

function evictConversationCache(code) {
  const cached = rooms.get(code);
  if (cached) totalByteSize = Math.max(0, totalByteSize - (cached.byteSize || 0));
  rooms.delete(code);
}

// Every room-deletion site must go through here instead of calling
// rooms.delete(...) directly — a destroyed room's bytes need to come back
// out of totalByteSize too, or the tracked global total would drift
// upward forever as rooms come and go, eventually making the global budget
// think it's full when the real rooms Map is mostly empty.
function destroyRoom(code, durableAlreadyDeleted = false) {
  const room = rooms.get(code);
  if (room) {
    publishInboxRoom(code, 'room-closed');
  }
  evictConversationCache(code);
  if (postgresEnabled && !durableAlreadyDeleted && !room?.dbClient) postgresStore.deleteConversation(code).catch(error => console.error('Conversation delete failed:', error.message));
  realtimeCoordinator.publish('conversation-invalidated', { roomCode:code }).catch(() => {});
  // Closing/expiry must reach durable state immediately so a backup taken
  // before the next periodic pass cannot resurrect an already-erased vault.
  if (!postgresEnabled) saveSnapshot({ log: false });
}

// VAPID keys identify this server to push services (Apple/Google/Mozilla's push
// endpoints) — they are NOT related to the E2E message encryption keys, and the
// server still never sees plaintext message content through this path (see the
// generic payload in /api/send below). Must come from environment variables
// only — no fallback. A hardcoded default here previously shipped a real
// private key in source, which must be treated as compromised. Failing fast
// (rather than silently disabling push) is deliberate: a silent degrade is
// exactly how a missing/misconfigured key goes unnoticed.
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
  console.error('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are not set — refusing to start. Generate a keypair with `npx web-push generate-vapid-keys` and set both as Railway environment variables (and update the matching VAPID_PUBLIC_KEY constant in client/index.html).');
  process.exit(1);
}
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
webpush.setVapidDetails('mailto:privacy@vaultlix.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

// Native iOS notifications are optional so the web app can still run before
// APNs is configured. TestFlight and App Store builds use production APNs.
// The .p8 private key must be supplied as an environment secret; it is never
// sent to the client or written to logs/snapshots.
const APNS_TEAM_ID = process.env.APNS_TEAM_ID || '';
const APNS_KEY_ID = process.env.APNS_KEY_ID || '';
const APNS_PRIVATE_KEY = (process.env.APNS_PRIVATE_KEY || '').replace(/\\n/g, '\n');
const APNS_BUNDLE_ID = process.env.APNS_BUNDLE_ID || 'com.vaultlix.app';
const APNS_HOST = process.env.APNS_ENVIRONMENT === 'sandbox'
  ? 'https://api.sandbox.push.apple.com'
  : 'https://api.push.apple.com';
const APNS_CONFIGURED = !!(APNS_TEAM_ID && APNS_KEY_ID && APNS_PRIVATE_KEY);
if (!APNS_CONFIGURED) console.warn('Native iOS push is disabled: APNS_TEAM_ID, APNS_KEY_ID, and APNS_PRIVATE_KEY are not all set.');

// Native Android notifications use FCM. The service-account JSON is supplied
// as one Railway secret and never written to disk or exposed to the client.
// Keeping this optional lets the web and iOS transports continue operating
// while Android credentials are being provisioned, but logs the missing setup.
let firebaseMessaging = null;
try {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
  if (serviceAccountJson) {
    const serviceAccount = JSON.parse(serviceAccountJson);
    firebaseMessaging = getMessaging(initializeApp({ credential: cert(serviceAccount) }));
  } else {
    console.warn('Native Android push is disabled: FIREBASE_SERVICE_ACCOUNT_JSON is not set.');
  }
} catch (e) {
  console.warn(`Native Android push is disabled: invalid Firebase credentials (${e.message}).`);
}

let apnsJwt = null;
let apnsJwtCreatedAt = 0;
function base64url(value) {
  return Buffer.from(value).toString('base64url');
}
function getApnsJwt() {
  const now = Math.floor(Date.now() / 1000);
  // Apple permits provider tokens for up to one hour; rotate at 50 minutes.
  if (apnsJwt && now - apnsJwtCreatedAt < 50 * 60) return apnsJwt;
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: APNS_KEY_ID }));
  const claims = base64url(JSON.stringify({ iss: APNS_TEAM_ID, iat: now }));
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: APNS_PRIVATE_KEY,
    dsaEncoding: 'ieee-p1363',
  });
  apnsJwt = `${signingInput}.${base64url(signature)}`;
  apnsJwtCreatedAt = now;
  return apnsJwt;
}

function validateApnsToken(value) {
  // APNs currently returns a 32-byte token. Keep a conservative upper bound
  // so a future token-size change does not require weakening validation.
  return typeof value === 'string' && value.length >= 64 && value.length <= 200 && /^[a-fA-F0-9]+$/.test(value)
    ? value.toLowerCase()
    : null;
}

// Message tones a person can choose in Settings. The files are bundled in the
// native apps (iOS vault_tone_<id>.caf, Android res/raw/vault_tone_<id>.wav), so
// only these ids may ever name a sound in a push. 'chime' is the original
// original chime, 'none' is silent, and DEFAULT_MESSAGE_TONE applies when a
// device has made no choice. A device's choice is stored with its push
// registration and applied when that device is pushed to.
const MESSAGE_TONE_IDS = new Set([
  'chime', 'none', 'glow', 'bright', 'sweet', 'notify', 'soft', 'whistle', 'triplet',
  'ripple', 'spark', 'lantern', 'harp', 'marimba', 'droplet', 'shutter',
]);
const DEFAULT_MESSAGE_TONE = 'glow';
function normalizeMessageTone(value) {
  return typeof value === 'string' && MESSAGE_TONE_IDS.has(value) ? value : DEFAULT_MESSAGE_TONE;
}
// Stored only when it differs from the default so existing records stay unchanged.
function storedMessageTone(value) {
  const tone = normalizeMessageTone(value);
  return tone === DEFAULT_MESSAGE_TONE ? undefined : tone;
}
// A conversation member is shared by every device signed in to that account (one
// APNs token and one FCM token per member), so the tone is kept per platform:
// otherwise the iPhone and the Android phone of one person overwrite each other's
// choice and both play whichever registered last. An account's own push destination
// is already one device, so it just carries `tone`.
function messageToneForPush(member, platform) {
  const own = platform === 'ios' ? member.apnsTone : member.fcmTone;
  return normalizeMessageTone(own !== undefined ? own : member.tone);
}

function sendApnsNotification(member, payload, ttlSeconds) {
  if (!APNS_CONFIGURED || !member.apnsToken) return Promise.resolve(false);
  let parsed;
  try { parsed = JSON.parse(payload); } catch (e) { return Promise.resolve(false); }
  const backgroundOnly = member.apnsAlertsEnabled === false;
  // Respect denied/deferred alert permission. Only message delivery transport
  // may wake the app silently; announcements and other alerts stay disabled.
  if (backgroundOnly && !parsed.msgId) return Promise.resolve(false);
  const body = JSON.stringify({
    aps: backgroundOnly ? { 'content-available': 1 } : {
      alert: { title: parsed.announcement ? (parsed.title || '') : (parsed.title || 'Vaultlix'),
        body: parsed.announcement ? (parsed.body || '') : (parsed.body || 'New activity') },
      // Calls always ring with the standard sound; only message-type alerts
      // follow the person's chosen tone ('none' sends no sound at all).
      ...(() => {
        const tone = parsed.isCall || parsed.isCallEnd ? 'chime' : messageToneForPush(member, 'ios');
        if (tone === 'none') return {};
        return { sound: tone === 'chime' ? 'vault_chime.caf' : `vault_tone_${tone}.caf` };
      })(),
      'thread-id': parsed.announcement ? 'vaultlix-updates' : (parsed.code || 'vaultlix'),
      // Scoped to regular chat messages (identified by carrying a msgId,
      // same discriminator used for Android's equivalent fix) — this is
      // what actually invokes VaultlixNotificationService before the alert
      // is shown, even on a locked device; without it, iOS runs zero app
      // code on receipt and there is no way to report delivery from here.
      // Omitted for calls/connection-requests/etc., which don't need it.
      // content-available gives the main app a second, presentation-independent
      // chance to report delivery when the user has disabled banners, Lock
      // Screen and Notification Centre. The service extension remains the
      // primary locked-device path; /api/mark-delivered is idempotent when
      // both callbacks run.
      ...(parsed.msgId || parsed.encryptedMessage || parsed.thumbnailUrl ? { 'mutable-content': 1 } : {}),
      ...(parsed.msgId ? { 'content-available': 1 } : {}),
    },
    // No message text, encrypted payload, room credential, or member token is
    // included. `code` only lets an authenticated local session select the
    // correct already-open vault after a notification tap.
    code: parsed.code || '',
    privateGroup: !!parsed.privateGroup,
    groupId: parsed.privateGroup ? String(parsed.groupId || '') : '',
    isCall: !!parsed.isCall,
    isCallEnd: !!parsed.isCallEnd,
    missedCall: !!parsed.missedCall,
    callOutcome: parsed.callOutcome || '',
    caller: parsed.caller || '',
    hidePreview: !!parsed.hidePreview,
    callId: parsed.callId || '',
    inviteId: parsed.inviteId || '',
    encryptedMessage: parsed.encryptedMessage || '',
    msgId: parsed.msgId || '',
    connectionRequest: !!parsed.connectionRequest,
    requestId: parsed.connectionRequest ? String(parsed.requestId || '') : '',
    sessionReplaced: !!parsed.sessionReplaced,
    accountId: parsed.sessionReplaced ? String(parsed.accountId || '') : '',
    announcement: !!parsed.announcement,
    updateId: parsed.announcement ? String(parsed.updateId || '') : '',
    thumbnailUrl: parsed.announcement ? String(parsed.thumbnailUrl || '') : '',
  });
  return new Promise((resolve) => {
    let client;
    const host = member.apnsEnvironment === 'sandbox'
      ? 'https://api.sandbox.push.apple.com'
      : APNS_HOST;
    try { client = http2.connect(host); } catch (e) { resolve(false); return; }
    const finish = (ok) => { try { client.close(); } catch (e) {} resolve(ok); };
    client.setTimeout(10000, () => { try { client.destroy(); } catch (e) {} resolve(false); });
    client.on('error', () => finish(false));
    let req;
    try {
      req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${member.apnsToken}`,
        authorization: `bearer ${getApnsJwt()}`,
        'apns-topic': APNS_BUNDLE_ID,
        'apns-push-type': backgroundOnly ? 'background' : 'alert',
        'apns-priority': backgroundOnly ? '5' : '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + Math.max(0, ttlSeconds || 0)),
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
    } catch (e) { finish(false); return; }
    let status = 0;
    let responseBody = '';
    req.on('response', headers => { status = Number(headers[':status'] || 0); });
    req.on('data', chunk => { if (responseBody.length < 2048) responseBody += chunk.toString(); });
    req.on('end', () => {
      let reason = '';
      try { reason = JSON.parse(responseBody).reason || ''; } catch (e) {}
      if (status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered' || reason === 'DeviceTokenNotForTopic') {
        member.apnsToken = null;
      } else if (status < 200 || status >= 300) {
        console.warn(`APNs send failed: status=${status || 'unknown'} reason=${reason || 'unknown'}`);
      }
      finish(status >= 200 && status < 300);
    });
    req.on('error', () => finish(false));
    req.end(body);
  });
}

function validateFcmToken(value) {
  return typeof value === 'string' && value.length >= 20 && value.length <= 4096 && /^[A-Za-z0-9_:\-.]+$/.test(value)
    ? value
    : null;
}

async function sendFcmNotification(member, payload, ttlSeconds) {
  if (!firebaseMessaging || !member.fcmToken) return false;
  let parsed;
  try { parsed = JSON.parse(payload); } catch (e) { return false; }
  try {
    const message = {
      token: member.fcmToken,
      data: {
        code: String(parsed.code || ''),
        privateGroup: parsed.privateGroup ? 'true' : 'false',
        groupId: parsed.privateGroup ? String(parsed.groupId || '') : '',
        isCall: parsed.isCall ? 'true' : 'false',
        hasVideo: parsed.hasVideo ? 'true' : 'false',
        isCallEnd: parsed.isCallEnd ? 'true' : 'false',
        missedCall: parsed.missedCall ? 'true' : 'false',
        callOutcome: String(parsed.callOutcome || ''),
        caller: String(parsed.caller || ''),
        hidePreview: parsed.hidePreview ? 'true' : 'false',
        callId: String(parsed.callId || ''),
        inviteId: String(parsed.inviteId || ''),
        encryptedMessage: String(parsed.encryptedMessage || ''),
        msgId: String(parsed.msgId || ''),
        privacyEvent: parsed.privacyEvent === 'screenshot' || parsed.privacyEvent === 'screen-recording'
          ? parsed.privacyEvent : '',
        tone: messageToneForPush(member, 'android'),
        connectionRequest: parsed.connectionRequest ? 'true' : 'false',
        requestId: parsed.connectionRequest ? String(parsed.requestId || '') : '',
        sessionReplaced: parsed.sessionReplaced ? 'true' : 'false',
        accountId: parsed.sessionReplaced ? String(parsed.accountId || '') : '',
        announcement: parsed.announcement ? 'true' : 'false',
        updateId: parsed.announcement ? String(parsed.updateId || '') : '',
        thumbnailUrl: parsed.announcement ? String(parsed.thumbnailUrl || '') : '',
        title: String(parsed.announcement ? (parsed.title || '') : (parsed.title || 'Vaultlix')),
        body: String(parsed.announcement ? (parsed.body || '') : (parsed.body || 'New activity')),
      },
      android: {
        priority: 'high',
        ttl: Math.max(0, Number(ttlSeconds) || 0) * 1000,
      },
    };
    // Calls are data-only so Android can build a native full-screen incoming
    // call notification. Ordinary messages (identified by carrying a msgId)
    // and private-group messages (identified by carrying groupId) are now
    // data-only too, for the same underlying reason: a hybrid
    // notification+data FCM message is often shown straight from the system
    // tray without reliably invoking onMessageReceived() while the app is
    // backgrounded or the device is locked, which meant VaultlixMessagingService
    // never got a chance to run code on receipt — for regular messages that
    // broke the /api/mark-delivered report; for group messages it also meant
    // a tap on the notification had no group id to navigate to, since the
    // system-rendered notification carries no custom data at all. Data-only +
    // a self-built notification (see showMessageNotification/
    // showGroupMessageNotification in VaultlixMessagingService) makes both
    // reliable. Capable Android builds use the same native route for app
    // announcements; older builds keep Firebase's system-rendered path during
    // rollout. Connection requests and session-replaced notices are unchanged.
    const nativeAnnouncement = parsed.announcement && Number(member.announcementPushVersion) >= 1;
    const privacyNotification = parsed.privacyEvent === 'screenshot' || parsed.privacyEvent === 'screen-recording';
    if (!parsed.isCall && !parsed.isCallEnd && !parsed.missedCall && (!parsed.msgId || privacyNotification) && !parsed.groupId && (!parsed.announcement || !nativeAnnouncement)) {
      message.notification = {
        title: parsed.announcement ? (parsed.title || '') : (parsed.title || 'Vaultlix'),
        body: parsed.announcement ? (parsed.body || '') : (parsed.body || 'New activity'),
        ...(parsed.thumbnailUrl ? { imageUrl:String(parsed.thumbnailUrl) } : {}),
      };
      message.android.notification = {
        channelId: 'vaultlix_system_glow_v1',
        icon: 'ic_stat_vaultlix',
        color: '#682C43',
        sound: 'vault_tone_glow',
        ...(parsed.thumbnailUrl ? { imageUrl:String(parsed.thumbnailUrl) } : {}),
        ...(parsed.tag ? { tag:String(parsed.tag) } : {}),
      };
    }
    await firebaseMessaging.send(message);
    return true;
  } catch (e) {
    if (e.code === 'messaging/registration-token-not-registered' || e.code === 'messaging/invalid-registration-token') {
      member.fcmToken = null;
    } else {
      console.warn(`FCM send failed: ${e.code || e.message}`);
    }
    return false;
  }
}

async function storeAnnouncementThumbnail(bytes) {
  if (!bytes) return null;
  if (!objectStorageEnabled) throw new Error('Thumbnail storage is unavailable.');
  const image = await sharp(bytes, { limitInputPixels:20 * 1000 * 1000 })
    .rotate()
    .resize(512, 512, { fit:'cover', position:'centre', withoutEnlargement:true })
    .png({ compressionLevel:9, quality:90 })
    .toBuffer();
  if (!image.length || image.length > 700 * 1024) throw new Error('The thumbnail could not be reduced enough.');
  const id = crypto.randomUUID();
  const objectKey = announcementThumbnailKey(id);
  await objectStorage.put(objectKey, image, { contentType:'image/png', cacheControl:'private, no-store' });
  return { objectKey };
}

async function storeAnnouncementMedia(media) {
  if (!media) return null;
  if (!objectStorageEnabled) throw new Error('Update media storage is unavailable.');
  let bytes = media.bytes;
  let contentType = media.contentType;
  let extension = contentType === 'video/mp4' ? 'mp4' : 'jpg';
  if (media.kind === 'image') {
    bytes = await sharp(bytes, { limitInputPixels:30 * 1000 * 1000 })
      .rotate().resize(1600, 1600, { fit:'inside', withoutEnlargement:true })
      .jpeg({ quality:88, mozjpeg:true }).toBuffer();
    contentType = 'image/jpeg';
    extension = 'jpg';
  }
  const objectKey = `admin-updates/${crypto.randomUUID()}.${extension}`;
  await objectStorage.put(objectKey, bytes, { contentType, cacheControl:'private, no-store' });
  return { objectKey, mediaType:media.kind };
}

function announcementThumbnailUrlForKey(objectKey, lifetimeMs = ANNOUNCEMENT_THUMBNAIL_LIFETIME_MS) {
  const match = /^admin-announcements\/([a-f0-9-]{36})\.png$/i.exec(String(objectKey || ''));
  return match ? announcementThumbnailUrl(match[1], Date.now() + Math.max(ANNOUNCEMENT_THUMBNAIL_LIFETIME_MS, Number(lifetimeMs) || 0)) : undefined;
}

async function deliverAdminAnnouncement(record) {
  const targets = selectAnnouncementTargets(accounts, record);
  const thumbnailUrl = announcementThumbnailUrlForKey(record.thumbnailObjectKey, record.expiresAfterMs);
  const sentAt = Date.now();
  const encoded = JSON.stringify(buildAnnouncementPayload({
    ...record, thumbnailUrl, expiresAt:sentAt + Number(record.expiresAfterMs || 12 * 60 * 60 * 1000),
  }));
  const results = await Promise.all(targets.map(async ({ destination }) => {
    const ttlSeconds=Math.max(60,Math.floor(Number(record.expiresAfterMs || 12 * 60 * 60 * 1000)/1000));
    if (destination.platform === 'ios') return sendApnsNotification(destination, encoded, ttlSeconds);
    return sendFcmNotification(destination, encoded, ttlSeconds);
  }));
  const delivered = results.filter(Boolean).length;
  const ios = targets.filter(target => target.destination.platform === 'ios').length;
  return { targeted:targets.length, delivered, failed:targets.length - delivered, ios, android:targets.length - ios, sentAt };
}

async function processScheduledAdminAnnouncements() {
  if (!postgresEnabled) return;
  const due = await postgresStore.claimDueAdminAnnouncements(Date.now(), 10);
  for (const announcement of due) {
    try {
      const result = await deliverAdminAnnouncement(announcement);
      await postgresStore.completeAdminAnnouncement(announcement.id, result, result.sentAt);
      console.log(`Scheduled admin announcement: id=${announcement.id} targeted=${result.targeted} delivered=${result.delivered}`);
    } catch (error) {
      await postgresStore.failAdminAnnouncement(announcement.id).catch(() => {});
      console.error(`Scheduled admin announcement failed: id=${announcement.id} error=${error.message}`);
    }
  }
}

function hasPushDestination(member) {
  return !!(member && (member.pushSub || member.apnsToken || member.fcmToken));
}

function shouldSendMessagePush(privacyEvent, lastSeen, now = Date.now()) {
  // A recent poll does not prove that the conversation is still visible: on
  // Android the app may have just moved to the background or the device may
  // have been locked. A capture alert is security-sensitive and has only one
  // opportunity to wake the recipient, so never suppress its push based on
  // the last-seen timestamp.
  return true;
}

function messageNotificationBody(privacyEvent, senderName, hidePreview = false) {
  if (privacyEvent === 'screenshot') return 'A screenshot was taken in your private conversation.';
  if (privacyEvent === 'screen-recording') return 'Screen recording started in your private conversation.';
  return hidePreview || !senderName ? 'New message' : `New message from ${senderName}`;
}

function membersShareNativeCallDevice(left, right) {
  if (!left || !right) return false;
  return ['fcmToken', 'apnsToken', 'voipToken'].some(field =>
    typeof left[field] === 'string' && left[field] && left[field] === right[field]);
}

function memberHasAnotherActiveCall(member, excludedRoomCode) {
  if (!member) return false;
  for (const [roomCode, room] of rooms) {
    if (roomCode === excludedRoomCode || !room.activeCall) continue;
    if ([...room.members.values()].some(candidate => membersShareNativeCallDevice(member, candidate))) return true;
  }
  return false;
}

function sendMemberPush(member, payload, { urgency = 'high', TTL = 60, label = 'push' } = {}) {
  const hasNativeDestination = !!(member && (member.apnsToken || member.fcmToken));
  // A synced vault credential can carry the same room member token from a
  // browser/PWA into the native app. In that case the server may still have
  // the older Web Push subscription as well as the newer APNs/FCM token.
  // Sending down both channels produces two OS alerts for one message on the
  // same phone. Native delivery is authoritative whenever it is registered;
  // Web Push remains the fallback for browser-only members.
  if (member.pushSub && !hasNativeDestination) {
    webpush.sendNotification(member.pushSub, payload, { urgency, TTL, timeout: PUSH_TIMEOUT_MS }).catch(err => {
      if (err.statusCode === 404 || err.statusCode === 410) member.pushSub = null;
      else console.warn(`${label} web push failed:`, err.statusCode, err.body || err.message);
    });
  }
  sendApnsNotification(member, payload, TTL).catch(() => {});
  sendFcmNotification(member, payload, TTL).catch(() => {});
}

function validateVoipToken(value) {
  return typeof value === 'string' && /^[a-f0-9]{64,200}$/i.test(value);
}

// VoIP tokens use a separate APNs topic and gateway from ordinary alert
// tokens. The environment is recorded by the signed native build that
// produced the token (debug = sandbox, TestFlight/App Store = production).
function sendVoipPush(member, payload) {
  if (!APNS_CONFIGURED || !member || !validateVoipToken(member.voipToken)) return Promise.resolve(false);
  const host = member.voipEnvironment === 'sandbox'
    ? 'https://api.sandbox.push.apple.com'
    : 'https://api.push.apple.com';
  return new Promise(resolve => {
    let client;
    try { client = http2.connect(host); } catch (e) { resolve(false); return; }
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      try { client.close(); } catch (e) {}
      resolve(ok);
    };
    client.setTimeout(10000, () => finish(false));
    client.on('error', () => finish(false));
    let req;
    try {
      req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${member.voipToken}`,
        authorization: `bearer ${getApnsJwt()}`,
        'apns-topic': `${APNS_BUNDLE_ID}.voip`,
        'apns-push-type': 'voip',
        'apns-priority': '10',
        'apns-expiration': '0',
      });
    } catch (e) { finish(false); return; }
    req.setEncoding('utf8');
    let status = 0;
    let responseBody = '';
    req.on('response', headers => { status = Number(headers[':status'] || 0); });
    req.on('data', chunk => { if (responseBody.length < 1024) responseBody += chunk; });
    req.on('end', () => {
      if (status === 200) {
        console.log(`VoIP push accepted by APNs (${member.voipEnvironment || 'production'}).`);
        finish(true);
        return;
      }
      if ((status === 400 || status === 410) && /BadDeviceToken|Unregistered/.test(responseBody)) member.voipToken = null;
      let reason = 'unknown';
      try { reason = JSON.parse(responseBody).reason || reason; } catch (e) {}
      console.warn(`VoIP push rejected by APNs (status ${status || 'unknown'}, reason ${reason}).`);
      finish(false);
    });
    req.on('error', () => finish(false));
    req.end(JSON.stringify(payload));
  });
}

// Remote hang-up is deliberately a normal background APNs notification,
// never a PushKit notification. Apple requires every VoIP push to report a
// new incoming CallKit call and terminates apps that use it for call cleanup.
function sendNativeCallEnd(member, callId, callOutcome = 'ended') {
  if (!APNS_CONFIGURED || !member || !member.apnsToken || !callId) return Promise.resolve(false);
  const host = member.apnsEnvironment === 'sandbox'
    ? 'https://api.sandbox.push.apple.com'
    : 'https://api.push.apple.com';
  // This is an ordinary background APNs notification, so use the action
  // consumed by UIApplication's remote-notification callback. Current iOS
  // builds accept both spellings to remain compatible during rolling deploys.
  const safeOutcome = ['cancelled','unanswered','declined','busy','ended'].includes(callOutcome) ? callOutcome : 'ended';
  const body = JSON.stringify({ aps: { 'content-available': 1 }, action: 'endCall', callId, callOutcome:safeOutcome });
  return new Promise(resolve => {
    let client;
    try { client = http2.connect(host); } catch (e) { resolve(false); return; }
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      try { client.close(); } catch (e) {}
      resolve(ok);
    };
    client.setTimeout(10000, () => finish(false));
    client.on('error', () => finish(false));
    let req;
    try {
      req = client.request({
        ':method': 'POST', ':path': `/3/device/${member.apnsToken}`,
        authorization: `bearer ${getApnsJwt()}`,
        'apns-topic': APNS_BUNDLE_ID,
        'apns-push-type': 'background', 'apns-priority': '5', 'apns-expiration': '0',
      });
    } catch (e) { finish(false); return; }
    let status = 0;
    req.on('response', headers => { status = Number(headers[':status'] || 0); });
    req.on('data', () => {});
    req.on('end', () => finish(status >= 200 && status < 300));
    req.on('error', () => finish(false));
    req.end(body);
  });
}

// Math.random() is not a CSPRNG — predictable enough in theory that it has
// no business generating anything used as a credential. This is used for
// room auth tokens (the bearer credential behind every /api/poll, /api/send,
// /api/read call for a room) and message ids, so it needs real randomness.
function uid() { return crypto.randomBytes(16).toString('hex'); }

// Random per-boot key for pseudonymizing room codes in our own console logs
// (not persisted, not derived from anything — regenerated on every process
// start). An HMAC keyed by this lets log lines about the same room be
// correlated with each other within a single run, which is all debugging
// ever needs, while making a retained/leaked log archive from a past run
// useless for recovering the real codes: the key that produced those
// pseudonyms died with the process that generated it.
const LOG_PSEUDONYM_KEY = crypto.randomBytes(32);
function logCode(roomCode) {
  return crypto.createHmac('sha256', LOG_PSEUDONYM_KEY).update(roomCode).digest('hex').slice(0, 8);
}

// Room passwords are hashed with scrypt (memory-hard, built into Node's core
// crypto module — no new dependency) plus a random per-room salt, rather
// than stored and compared as a plain string. Stored as "saltHex:hashHex" in
// a single field so there's nothing extra to persist or migrate.
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}

// Constant-time comparison (crypto.timingSafeEqual) instead of !== so a
// response-timing difference can't be used to infer the password character
// by character. Returns true if no password was ever set on the room.
async function verifyPassword(attempt, stored) {
  if (!stored) return true;
  const [saltHex, hashHex] = stored.split(':');
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scryptAsync(attempt || '', salt, 64);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Fixed, per-boot-random salt burned only to match a real password check's
// scrypt cost when a /api/join room doesn't exist at all — see its dummy
// derivation call below. Never compared against anything; the sole purpose
// is making "no such vault" and "vault exists, wrong password" take the
// same wall-clock time, since scrypt is deliberately slow and a nonexistent
// room previously returned before ever touching it — a difference easily
// measurable over the network, and a cleaner oracle than the status code
// or message ever was.
const DUMMY_JOIN_SCRYPT_SALT = crypto.randomBytes(16);
async function dummyPasswordDerivation() {
  await scryptAsync('dummy-not-a-real-password', DUMMY_JOIN_SCRYPT_SALT, 64);
}

// ── RATE LIMITING ────────────────────────────────────────────────────────
// Redis owns the cross-replica fixed window. The small local counter remains
// only as a fail-safe when Redis is unavailable, so a broker interruption
// never silently removes abuse protection.
const rateLimitBuckets = new Map(); // key -> { count, windowStart }

async function rateLimited(key, maxCount, windowMs) {
  const sharedResult = await realtimeCoordinator.rateLimited(key, maxCount, windowMs);
  if (sharedResult !== null) return sharedResult;
  const now = Date.now();
  const bucket = rateLimitBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    rateLimitBuckets.set(key, { count: 1, windowStart: now });
    return false;
  }
  bucket.count++;
  return bucket.count > maxCount;
}

const ACCOUNT_LOGIN_WINDOW_MS = 15 * 60 * 1000;
function accountLoginFailureKey(ip, privateNumber, now = Date.now()) {
  const identity = crypto.createHash('sha256').update(`${ip}\0${normalizePrivateNumber(privateNumber) || 'invalid'}`).digest('hex');
  // Keep the reservation tied to its original window even if verification
  // completes just after the boundary; it must not refund the next window.
  return `account-login-failures-v2:${identity}:${Math.floor(now / ACCOUNT_LOGIN_WINDOW_MS)}`;
}
async function refundRateLimit(key) {
  if (await realtimeCoordinator.refundRateLimit(key) !== null) return;
  const bucket = rateLimitBuckets.get(key);
  if (bucket) bucket.count = Math.max(0, bucket.count - 1);
}

async function profileLookupRetryAfter(headers, ip) {
  const suppliedKey = String((headers && headers['x-vaultlix-lookup-key']) || '');
  const deviceKey = /^[A-Za-z0-9_-]{20,128}$/.test(suppliedKey) ? suppliedKey : `ip:${ip}`;
  const key = crypto.createHash('sha256').update(deviceKey).digest('hex');
  const now = Date.now();
  const sharedRetry = await realtimeCoordinator.progressiveRateLimit(`profile-lookup:${key}`, now, 60 * 60 * 1000, 10);
  if (sharedRetry !== null) return sharedRetry;
  let bucket = profileLookupBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= 60 * 60 * 1000) {
    bucket = { count:0, windowStart:now, blockedUntil:0 };
    profileLookupBuckets.set(key, bucket);
  }
  if (bucket.blockedUntil > now) return Math.ceil((bucket.blockedUntil - now) / 1000);
  bucket.count++;
  if (bucket.count <= 10) return 0;
  const delaySeconds = Math.min(3600, 2 ** Math.min(bucket.count - 11, 12));
  bucket.blockedUntil = now + delaySeconds * 1000;
  return delaySeconds;
}

// What the other person in a conversation is doing right now: typing, or recording a voice note.
// A sign of life lasts three seconds, so a sender keeps repeating it while they do it.
const TYPING_ACTIVITY_TTL_MS = 3000;
function peerActivity(room, ownToken, now = Date.now()) {
  let activity = null;
  for (const [token, member] of room.members) {
    if (sameConversationToken(token, ownToken) || !member.typing || now - member.typing >= TYPING_ACTIVITY_TTL_MS) continue;
    if (member.typingActivity === 'recording') return 'recording';
    activity = 'typing';
  }
  return activity;
}

function publicDailyLookStyles(now = Date.now()) {
  const styles = DAILY_LOOK_STYLES;
  const featuredStyles = styles.filter(style => style.id !== 'vaultlix-avatar');
  const featuredIndex = Math.floor(now / (7 * DAY_MS)) % featuredStyles.length;
  const featuredId = featuredStyles[featuredIndex]?.id;
  return styles.map(style => ({
    id:style.id, name:style.name, note:style.note, collection:style.collection || 'Portraits',
    featured:style.id === featuredId,
    available:style.provider === 'gemini' ? !!GEMINI_API_KEY : !!OPENAI_API_KEY,
  }));
}

function dailyLookDayWindow(now = Date.now()) {
  const offsetMs = DAILY_LOOK_RESET_OFFSET_MINUTES * 60 * 1000;
  const startedAt = Math.floor((now + offsetMs) / DAY_MS) * DAY_MS - offsetMs;
  return { startedAt, nextAt:startedAt + DAY_MS };
}

function dailyLookUsage(account, now = Date.now()) {
  const dayWindow = dailyLookDayWindow(now);
  const windowStartedAt = Number(account?.dailyLookWindowStartedAt) || 0;
  const inCurrentWindow = windowStartedAt === dayWindow.startedAt;
  const count = inCurrentWindow ? Math.max(0, Number(account?.dailyLookGenerationCount) || 0) : 0;
  return {
    count,
    remaining:Math.max(0, DAILY_LOOK_DAILY_LIMIT - count),
    nextAt:count >= DAILY_LOOK_DAILY_LIMIT ? dayWindow.nextAt : 0,
  };
}

// Bounded, exact receipt repair requests. A newer message's sequence does
// not prove delivery of older messages; room ownership is still checked by
// the poll/inbox handlers before these ids can match a sender's records.
function pendingReceiptIdSet(value, limit = 32) {
  return new Set(Array.isArray(value) ? value.slice(0, limit)
    .filter(id => typeof id === 'string' && id.length > 0 && id.length <= 96) : []);
}

function parseDailyLookImage(value) {
  if (typeof value !== 'string') return null;
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return null;
  let bytes;
  try { bytes = Buffer.from(match[2], 'base64'); } catch (error) { return null; }
  if (!bytes.length || bytes.length > 6 * 1024 * 1024) return null;
  return { bytes, mime:`image/${match[1]}`, extension:match[1] === 'jpeg' ? 'jpg' : match[1] };
}

function validDailyLookDimensions(width, height) {
  return Number.isInteger(width) && Number.isInteger(height) &&
    width > 0 && height > 0 && width <= 12000 && height <= 12000 &&
    width * height <= 60 * 1000 * 1000;
}

async function dailyLookSourceDimensions(image, requestedWidth, requestedHeight) {
  const metadata = await sharp(image.bytes, { limitInputPixels:60 * 1000 * 1000 }).metadata();
  const encodedWidth = Number(metadata.width) || 0;
  const encodedHeight = Number(metadata.height) || 0;
  if (!validDailyLookDimensions(encodedWidth, encodedHeight)) throw new Error('image-dimensions');
  const width = Number(requestedWidth);
  const height = Number(requestedHeight);
  if (!validDailyLookDimensions(width, height)) return { width:encodedWidth, height:encodedHeight };
  const encodedRatio = encodedWidth / encodedHeight;
  const requestedRatio = width / height;
  if (Math.abs(encodedRatio - requestedRatio) / encodedRatio > 0.025) throw new Error('image-aspect');
  return { width, height };
}

function dailyLookProviderSize(width, height) {
  const ratio = width / height;
  if (ratio > 1.12) return '1536x1024';
  if (ratio < 1 / 1.12) return '1024x1536';
  return '1024x1024';
}

async function openAiJson(url, options, timeoutMs = 90000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal:controller.signal }); }
  finally { clearTimeout(timer); }
}

async function moderateDailyLookImage(imageDataUri, apiKey) {
  const response = await openAiJson('https://api.openai.com/v1/moderations', {
    method:'POST',
    headers:{ Authorization:`Bearer ${apiKey}`, 'Content-Type':'application/json' },
    body:JSON.stringify({
      model:'omni-moderation-latest',
      input:[{ type:'image_url', image_url:{ url:imageDataUri } }],
    }),
  }, 30000);
  if (!response.ok) throw new Error(`moderation-${response.status}`);
  const result = await response.json();
  return result.results?.some(item => item.flagged === true) === true;
}

function dailyLookVariantIndex(accountId, generationCount, now = Date.now()) {
  const day = Math.floor((now + DAILY_LOOK_RESET_OFFSET_MINUTES * 60 * 1000) / DAY_MS);
  const seed = crypto.createHash('sha256').update(`${accountId}:${day}`).digest().readUInt32BE(0);
  // Keep the seed unbounded here and apply modulo only at the target style
  // collection. Modding by one style's own list size first caused shorter style
  // collections to repeat when the sequence crossed 9 -> 0.
  return seed + Math.max(0, Number(generationCount) || 0);
}

function dailyLookRotationItem(items, variantIndex) {
  if (!Array.isArray(items) || !items.length) return null;
  const index = Math.max(0, Math.trunc(Number(variantIndex) || 0));
  return items[index % items.length];
}

function enhancerLookBrief(look) {
  return [
    `Transformation: ${look.name}`,
    `Transformation ID: ${look.id}`,
    `Source-aware direction: ${look.direction}`,
    'This transformation is mandatory for this generation. Do not substitute another transformation family.',
  ].join('\n');
}

function dailyLookDirectedPrompt(style, variantIndex, blemishLevel = 'soften') {
  const enhancerLook = style.id === 'surprise-enhancer'
    ? dailyLookRotationItem(ENHANCER_LOOKS, variantIndex)
    : null;
  if (style.id === 'golden-hour') {
    // Keep general enhancement/denoising and portrait touch-up instructions out of this lighting-only edit.
    return style.prompt;
  }
  if (style.collection === 'Family & Friends' || style.collection === 'Mirror Selfies') {
    const contract = style.id === 'mirror-cleanup'
      ? SOURCE_PHOTO_ENHANCEMENT_PROMPT.replace('Improve only exposure, white balance, highlight and shadow detail, and restrained capture noise according to the selected recipe.', 'Improve exposure, white balance, highlight and shadow detail, and restrained capture noise. As the only exception to scene preservation, allow the strictly local surface-mark cleanup described below; all identity and occlusion rules still apply.')
      : SOURCE_PHOTO_ENHANCEMENT_PROMPT;
    return `${contract}\n\nSelected enhancement: ${style.name}\n${style.prompt}`;
  }
  return enhancerLook
    ? `${style.prompt}\n\nSelected surprise transformation for this generation:\n${enhancerLookBrief(enhancerLook)}`
    : style.kind === 'curated'
      ? `${CURATED_PORTRAIT_IDENTITY_PROMPT}${style.provider === 'gemini' ? `\n\n${GEMINI_PORTRAIT_FINISH_PROMPT}` : ''}\n\nCurated preset: ${style.name}\n${style.prompt}${style.collection === 'Lifestyle' ? `\n\n${LIFESTYLE_PORTRAIT_FINISH_PROMPT}` : ''}${style.collection === 'Selfies' ? `\n\n${SELFIE_PORTRAIT_FINISH_PROMPT}` : ''}${dailyLookBlemishPrompt(style, blemishLevel) ? `\n\n${dailyLookBlemishPrompt(style, blemishLevel)}` : ''}`
      : style.prompt;
}

function dailyLookCanvas(style, dimensions) {
  // An avatar is always a 1024px square; every other style keeps the source photo's own shape.
  const squareOutput = style.canvas === 'square';
  const sourceWidth = squareOutput ? 1024 : (dimensions?.width || 1024);
  const sourceHeight = squareOutput ? 1024 : (dimensions?.height || 1024);
  const orientation = sourceWidth > sourceHeight ? 'landscape' : sourceHeight > sourceWidth ? 'portrait' : 'square';
  const canvasInstruction = squareOutput
    ? 'Create the avatar on a square 1:1 canvas. Do not generate any text, logo or watermark.'
    : `Preserve the source image's ${orientation} canvas, full composition and ${sourceWidth}:${sourceHeight} aspect ratio. Keep all important people, hands, feet and scene details safely inside that frame. Do not convert the composition into a square or crop it to a profile portrait. Do not generate any text, logo or watermark.`;
  return { sourceWidth, sourceHeight, canvasInstruction };
}

async function finishDailyLookImage(base64, sourceWidth, sourceHeight) {
  if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('image-empty');
  const output = await sharp(Buffer.from(base64, 'base64'), { limitInputPixels:60 * 1000 * 1000 })
    .resize(sourceWidth, sourceHeight, { fit:'cover', position:'centre' })
    .jpeg({ quality:90, chromaSubsampling:'4:4:4' })
    .toBuffer();
  return `data:image/jpeg;base64,${output.toString('base64')}`;
}

function openAiImageSupportsComplexity(model) {
  // The image edit API rejects `complexity` for GPT Image models that do not
  // expose that control (notably gpt-image-2). Only send it for the model
  // families that currently document support for the parameter.
  return /^gpt-image-2\.(?:5|6)-(?:sunburst|flare)(?:$|-)/i.test(String(model || ''));
}

async function createOpenAiDailyLook(image, style, apiKey, directedPrompt, canvas) {
  const model = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.5-sunburst';
  const canUseComplexity = !!style.complexity && openAiImageSupportsComplexity(model);
  const request = async includeComplexity => {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', `${directedPrompt}\n\n${canvas.canvasInstruction}`);
    form.append('image', new Blob([image.bytes], { type:image.mime }), `vaultlix-source.${image.extension}`);
    form.append('size', dailyLookProviderSize(canvas.sourceWidth, canvas.sourceHeight));
    form.append('quality', style.quality || process.env.OPENAI_IMAGE_QUALITY || 'medium');
    if (includeComplexity) form.append('complexity', style.complexity);
    form.append('output_format', 'jpeg');
    return openAiJson('https://api.openai.com/v1/images/edits', {
      method:'POST', headers:{ Authorization:`Bearer ${apiKey}` }, body:form,
    }, 180000);
  };
  let response = await request(canUseComplexity);
  // Provider/model rollouts do not always expose optional planning controls at
  // the same moment. A focused portrait edit should still work without one.
  if (!response.ok && response.status === 400 && canUseComplexity) response = await request(false);
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    const reason = String(failure?.error?.param || failure?.error?.code || failure?.error?.type || 'unknown')
      .toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
    throw new Error(`image-${response.status}-${reason || 'unknown'}`);
  }
  const result = await response.json();
  return finishDailyLookImage(result.data?.[0]?.b64_json, canvas.sourceWidth, canvas.sourceHeight);
}

function dailyLookGeminiModel(style) {
  const useLite = style.collection === 'Selfies';
  return useLite
    ? (process.env.GEMINI_IMAGE_LITE_MODEL || 'gemini-3.1-flash-lite-image')
    : (process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image');
}

async function createGeminiDailyLook(image, style, apiKey, directedPrompt, canvas) {
  const model = dailyLookGeminiModel(style);
  const response = await openAiJson(`https://generativelanguage.googleapis.com/v1/models/${encodeURIComponent(model)}:generateContent`, {
    method:'POST',
    headers:{ 'x-goog-api-key':apiKey, 'Content-Type':'application/json' },
    body:JSON.stringify({
      contents:[{ role:'user', parts:[
        { text:`${directedPrompt}\n\n${canvas.canvasInstruction}` },
        { inline_data:{ mime_type:image.mime, data:image.bytes.toString('base64') } },
      ] }],
      generationConfig:{
        responseModalities:['IMAGE'],
      },
    }),
  }, 120000);
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    const reason = String(failure?.error?.status || failure?.error?.code || 'unknown')
      .toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
    throw new Error(`gemini-image-${response.status}-${reason || 'unknown'}`);
  }
  const result = await response.json();
  const parts = result.candidates?.flatMap(candidate => candidate?.content?.parts || []) || [];
  const imagePart = parts.find(part => part?.inlineData?.data || part?.inline_data?.data);
  return finishDailyLookImage(imagePart?.inlineData?.data || imagePart?.inline_data?.data, canvas.sourceWidth, canvas.sourceHeight);
}

async function createDailyLook(image, style, apiKey, variantIndex = 0, dimensions = null, blemishLevel = 'soften') {
  const directedPrompt = dailyLookDirectedPrompt(style, variantIndex, blemishLevel);
  const canvas = dailyLookCanvas(style, dimensions);
  if (style.provider === 'gemini') return createGeminiDailyLook(image, style, apiKey, directedPrompt, canvas);
  return createOpenAiDailyLook(image, style, apiKey, directedPrompt, canvas);
}

async function claimDailyLook(accountId, account, now) {
  if (postgresEnabled) {
    return postgresStore.claimDailyLook(accountId, now, dailyLookDayWindow(now).startedAt, now - DAILY_LOOK_CLAIM_TIMEOUT_MS, DAILY_LOOK_DAILY_LIMIT);
  }
  if (dailyLookClaims.has(accountId) || dailyLookUsage(account, now).remaining <= 0) return false;
  dailyLookClaims.add(accountId);
  return true;
}

async function releaseDailyLookClaim(accountId) {
  if (postgresEnabled) await postgresStore.releaseDailyLookClaim(accountId);
  else dailyLookClaims.delete(accountId);
}

// Check an existing failure bucket without incrementing it. Admin auth uses
// this before comparing credentials so a correct guess cannot bypass the
// lockout after the failure budget has already been exhausted.
async function isRateLimited(key, maxCount, windowMs) {
  const sharedResult = await realtimeCoordinator.isRateLimited(key, maxCount);
  if (sharedResult !== null) return sharedResult;
  const bucket = rateLimitBuckets.get(key);
  if (!bucket || Date.now() - bucket.windowStart >= windowMs) return false;
  return bucket.count >= maxCount;
}

// Anonymous account authentication uses client-derived random-looking
// secrets, never the password or recovery code themselves.  Hash them again
// with server-side scrypt before persistence so a stolen accounts file does
// not contain bearer-equivalent login material.
async function hashAccountSecret(secret) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{40,96}$/.test(secret)) throw new Error('invalid account secret');
  return hashPassword(secret);
}
const DUMMY_ACCOUNT_SALT = crypto.randomBytes(16);
const DUMMY_ACCOUNT_VERIFIER = DUMMY_ACCOUNT_SALT.toString('hex') + ':' +
  crypto.scryptSync('not-a-real-account-secret', DUMMY_ACCOUNT_SALT, 64).toString('hex');
async function verifyAccountSecret(secret, verifier) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{40,96}$/.test(secret)) return false;
  return verifyPassword(secret, verifier);
}
function validAccountId(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function validAccountSecret(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{40,96}$/.test(value); }
function accountDeviceHash(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(value)) return null;
  return crypto.createHash('sha256').update(`vaultlix-device-v1\0${value}`).digest('hex');
}
function validEncryptedField(value, max) { return typeof value === 'string' && value.length >= 20 && value.length <= max; }
function normalizePrivateNumber(value) {
  return normalizePrivateNumberPolicy(value);
}
function generatePrivateNumberCandidate(category = 'standard', preferredSuffix = '') {
  if (category === 'preferred') return generatePreferredNumber(preferredSuffix);
  return category === NUMBER_TIERS.STANDARD ? generateStandardNumber() : generateReserveNumber(category);
}
async function reservePrivateNumber(category = 'standard', preferredSuffix = '') {
  if (category !== NUMBER_TIERS.STANDARD && category !== 'preferred' && !RESERVE_CATEGORIES.includes(category)) throw new Error('Invalid Private Number category');
  for (let attempt = 0; attempt < 100; attempt++) {
    const privateNumber = generatePrivateNumberCandidate(category, preferredSuffix);
    if (!isNumberAvailable(privateNumber, { activeNumbers:privateNumbers, lifecycle:privateNumberLifecycle })) continue;
    const reservationToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(reservationToken).digest('hex');
    const reservedUntil = Date.now() + PRIVATE_NUMBER_RESERVATION_TTL_MS;
    const reserved = postgresEnabled
      ? await postgresStore.reservePrivateNumber(privateNumber, tokenHash, category, reservedUntil)
      : (() => {
          const current = privateNumberReservations.get(privateNumber);
          if (current && current.reservedUntil >= Date.now()) return false;
          privateNumberReservations.set(privateNumber, { tokenHash, category, reservedUntil });
          return true;
        })();
    if (reserved) return { privateNumber, reservationToken, reservedUntil, category };
  }
  throw new Error('Could not allocate a Vaultlix Private Number');
}
async function verifyPrivateNumberReservation(privateNumber, reservationToken) {
  if (typeof reservationToken !== 'string' || !/^[A-Za-z0-9_-]{22,96}$/.test(reservationToken)) return null;
  const tokenHash = crypto.createHash('sha256').update(reservationToken).digest('hex');
  if (postgresEnabled) return postgresStore.verifyPrivateNumberReservation(privateNumber, tokenHash);
  const reservation = privateNumberReservations.get(privateNumber);
  return reservation && reservation.reservedUntil >= Date.now() &&
    crypto.timingSafeEqual(Buffer.from(reservation.tokenHash, 'hex'), Buffer.from(tokenHash, 'hex'))
    ? reservation.category
    : null;
}
function normalizeDisplayName(value) {
  const displayName = String(value || '').trim().replace(/\s+/g, ' ');
  // Keep accepting legacy stored names up to the original limit during
  // hydration. New registrations and edits enforce the tighter UI limit.
  return displayName.length >= 2 && displayName.length <= 40 && !/[<>\u0000-\u001f]/.test(displayName) ? displayName : '';
}
function normalizeAcquisitionSource(value) {
  const source = String(value || '').trim().toLowerCase();
  return /^[a-z0-9_-]{1,40}$/.test(source) ? source : null;
}
function noteActivation(account, field, at = Date.now()) {
  if (!account) return false;
  account.activation = account.activation && typeof account.activation === 'object' ? account.activation : {};
  if (Number(account.activation[field]) > 0) return false;
  account.activation[field] = at;
  return true;
}
function normalizeProfileImage(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 342 * 1024) return undefined;
  const match = value.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return undefined;
  // Base64 expands bytes by roughly 4/3. Keep the decoded profile image
  // below 256 KiB so a profile can never amplify account/database payloads.
  const padding = (match[2].match(/=*$/) || [''])[0].length;
  const decodedBytes = Math.floor(match[2].length * 3 / 4) - padding;
  return decodedBytes > 0 && decodedBytes <= 256 * 1024 ? value : undefined;
}
function accountByPrivateNumber(value) {
  const privateNumber = normalizePrivateNumber(value);
  const accountId = privateNumber ? privateNumbers.get(privateNumber) : null;
  return accountId ? { accountId, account:accounts.get(accountId) } : null;
}
const PROFILE_SHARE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRIVATE_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const PRIVATE_INVITE_MAX_ACTIVE = 5;
function normalizeProfileShareCode(value) {
  const code = String(value || '').trim().toUpperCase();
  return /^[A-HJ-NP-Z2-9]{6}$/.test(code) ? code : '';
}
function generateProfileShareCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (const byte of bytes) code += PROFILE_SHARE_ALPHABET[byte % PROFILE_SHARE_ALPHABET.length];
    if (!profileShareCodes.has(code) && !privateInviteCodes.has(code)) return code;
  }
  throw new Error('Could not allocate a profile share code');
}
function normalizePrivateInvites(value, now = Date.now()) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.flatMap(invite => {
    const code = normalizeProfileShareCode(invite?.code);
    const createdAt = Number(invite?.createdAt) || 0;
    const expiresAt = Number(invite?.expiresAt) || 0;
    if (!code || seen.has(code) || !createdAt || expiresAt <= now || invite?.usedAt) return [];
    seen.add(code);
    return [{ code, createdAt, expiresAt }];
  }).slice(-PRIVATE_INVITE_MAX_ACTIVE);
}
function generatePrivateInviteCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (const byte of bytes) code += PROFILE_SHARE_ALPHABET[byte % PROFILE_SHARE_ALPHABET.length];
    if (!profileShareCodes.has(code) && !privateInviteCodes.has(code)) return code;
  }
  throw new Error('Could not allocate a private invitation code');
}
function accountByPrivateInviteCode(value) {
  const code = normalizeProfileShareCode(value);
  const accountId = code ? privateInviteCodes.get(code) : null;
  const account = accountId ? accounts.get(accountId) : null;
  const invite = account?.privateInvites?.find(item => item.code === code && item.expiresAt > Date.now() && !item.usedAt);
  return account && invite ? { accountId, account, invite } : null;
}
function accountByProfileShareCode(value) {
  const code = normalizeProfileShareCode(value);
  const accountId = code ? profileShareCodes.get(code) : null;
  return accountId ? { accountId, account:accounts.get(accountId) } : null;
}
function publicAccount(account) {
  return {
    privateNumber:account.privateNumber,
    profileShareCode:account.profileShareCode,
    displayName:account.displayName,
    profileImage:normalizeProfileImage(account.profileImage) || null,
    address:`https://vaultlix.com/p-${account.profileShareCode}`,
    tier:account.tier || NUMBER_TIERS.STANDARD,
    isFounding:!!account.isFounding,
  };
}
// ── MESSAGE REQUESTS: ACCOUNT INBOX KEY + INTRO MESSAGES ────────────────────
// Each account publishes one public ECDH P-256 "inbox key" (the private half lives only
// in the account's encrypted bundle on the person's own devices). Someone who wants to
// reach a person they have no conversation with can send up to REQUEST_INTRO_MAX short
// text messages with the connection request, encrypted to that key (ephemeral ECDH +
// AES-GCM). The server stores and forwards ciphertext only and cannot read them.
const REQUEST_INTRO_MAX = 3;
function validB64Url(value, min, max) {
  return typeof value === 'string' && value.length >= min && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value);
}
function normalizeInboxKey(key) {
  return key && validB64Url(key.x, 43, 43) && validB64Url(key.y, 43, 43) ? { x:key.x, y:key.y } : null;
}
function normalizeIntroMessage(message) {
  const epk = normalizeInboxKey(message?.epk);
  if (!epk || !validB64Url(message?.iv, 16, 16) || !validB64Url(message?.ct, 22, 3200)) return null;
  return { epk, iv:message.iv, ct:message.ct };
}

// Who may send a NEW connection request to an account, and the quiet cooldown after one
// is declined. Existing relationships (accepted chats being reopened) are never affected.
const REQUEST_COOLDOWN_MS = 15 * 24 * 60 * 60 * 1000;
// Anyone with the number (or QR code or link) may send a request, unless the person has
// chosen "no one for now". An older choice that no longer exists falls back to 'anyone'.
const REQUEST_POLICIES = new Set(['anyone', 'none']);
function normalizeRequestPolicy(value) { return REQUEST_POLICIES.has(value) ? value : 'anyone'; }
function requestPolicyRefusal(recipientAccount) {
  return normalizeRequestPolicy(recipientAccount?.requestPolicy) === 'none'
    ? 'This person is not accepting new requests right now.' : null;
}
function declinedRecently(recipientAccount, senderAccountId, now = Date.now()) {
  return (recipientAccount?.connectionRequests || []).some(request =>
    request.status === 'rejected' && request.direction === 'incoming' && request.senderAccountId === senderAccountId &&
    (Number(request.respondedAt) || 0) > now - REQUEST_COOLDOWN_MS);
}

function connectionPairKey(request) {
  const first = String(request?.senderAccountId || '');
  const second = String(request?.recipientAccountId || '');
  return first && second ? [first, second].sort().join(':') : '';
}
function compactConnectionRequests(requests, now = Date.now()) {
  // A declined request stays on the RECIPIENT's copy for the cooldown so the same person cannot
  // immediately ask again; it is never sent to a client (see /api/connections/list).
  const live = (requests || []).filter(request =>
    request.status === 'accepted' || (request.expiresAt > now && request.status !== 'rejected') ||
    (request.status === 'rejected' && request.direction === 'incoming' && (Number(request.respondedAt) || 0) > now - REQUEST_COOLDOWN_MS));
  const acceptedPairs = new Set(live.filter(request => request.status === 'accepted').map(connectionPairKey).filter(Boolean));
  // Remove legacy pending duplicates once the same two identities already
  // have an accepted relationship. This also cleans existing production
  // data the next time either account refreshes its inbox.
  return live.filter(request => request.status !== 'pending' || !acceptedPairs.has(connectionPairKey(request))).slice(-99);
}

function acceptedStatusRecipient(authorId, roomCode) {
  const author = accounts.get(authorId);
  const normalizedCode = String(roomCode || '').trim().toLowerCase();
  if (!author || !normalizedCode) return null;
  const relationship = (author.connectionRequests || []).find(request => {
    if (request.status !== 'accepted' || typeof request.inviteUrl !== 'string') return false;
    try {
      return new URL(request.inviteUrl).pathname.split('/').filter(Boolean).pop()?.toLowerCase() === normalizedCode;
    } catch (_) { return false; }
  });
  if (!relationship) return null;
  const recipientId = relationship.senderAccountId === authorId
    ? relationship.recipientAccountId : relationship.senderAccountId;
  return recipientId && accounts.has(recipientId) ? recipientId : null;
}
function publicGroupFor(group, accountId) {
  const viewer = group.members.find(member => member.accountId === accountId && member.active);
  if (!viewer) return null;
  const last = group.messages[group.messages.length - 1] || null;
  return {
    id:group.id,
    ownerId:group.ownerId,
    encryptedName:group.encryptedName,
    encryptedProfileImage:group.encryptedProfileImage || null,
    profileImageKeyVersion:Number(group.profileImageKeyVersion) || null,
    keyBinding:group.keyBinding,
    keyVersion:group.keyVersion,
    wrappedKey:viewer.wrappedKey || null,
    wrappedKeys:viewer.wrappedKeys || (viewer.wrappedKey ? { [viewer.keyVersion || group.keyVersion]:viewer.wrappedKey } : {}),
    wrapRoomCode:viewer.wrapRoomCode || null,
    requiresRekey:!!group.requiresRekey,
    createdAt:group.createdAt,
    updatedAt:group.updatedAt,
    lastMessageAt:last?.createdAt || null,
    members:group.members.filter(member => member.active).map(member => ({
      accountId:member.accountId,
      role:member.role,
      keyVersion:member.keyVersion,
      wrapRoomCode:(group.ownerId === accountId || member.accountId === accountId) ? (member.wrapRoomCode || null) : undefined,
      ...(accounts.has(member.accountId) ? publicAccount(accounts.get(member.accountId)) : {}),
    })),
  };
}
function accountRetention(account, now = Date.now()) {
  const protection = account.numberProtection || 'free';
  const premiumUntil = Number(account.premiumUntil) || 0;
  if (protection === 'purchased' || protection === 'promotional') {
    return { protected:true, reason:protection, reclaimAt:null, lastActiveAt:account.lastActiveAt };
  }
  if (premiumUntil > now) {
    return { protected:true, reason:'active-premium', reclaimAt:null, premiumUntil, lastActiveAt:account.lastActiveAt };
  }
  const activityDeadline = (Number(account.lastActiveAt) || now) + FREE_NUMBER_INACTIVITY_MS;
  const premiumDeadline = premiumUntil ? premiumUntil + FREE_NUMBER_INACTIVITY_MS : 0;
  return {
    protected:false,
    reason:premiumUntil ? 'expired-premium' : 'free',
    reclaimAt:Math.max(activityDeadline, premiumDeadline),
    premiumUntil:premiumUntil || null,
    lastActiveAt:Number(account.lastActiveAt) || now,
  };
}
function touchAccountActivity(accountId, account, { persist = false } = {}) {
  const now = Date.now();
  account.lastActiveAt = now;
  account.reclaimWarnings = [];
  if (persist || now - (activityPersistedAt.get(accountId) || 0) >= ACTIVITY_PERSIST_INTERVAL_MS) {
    activityPersistedAt.set(accountId, now);
    persistAccount(accountId).catch(error => console.warn('Account activity save failed:', error.message));
  }
}
function newAccountSession(account, deviceHash = null) {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  account.sessions = (account.sessions || []).filter(s => s.expiresAt > now).slice(-4);
  account.sessions.push({ tokenHash, deviceHash, createdAt: now, expiresAt: now + ACCOUNT_SESSION_TTL_MS });
  account.lastActiveAt = now;
  account.reclaimWarnings = [];
  return token;
}
function authenticateAccountSession(accountId, token) {
  const account = accounts.get(accountId);
  if (!account || typeof token !== 'string' || token.length > 128) return null;
  const actual = crypto.createHash('sha256').update(token).digest();
  const now = Date.now();
  account.sessions = (account.sessions || []).filter(s => s.expiresAt > now);
  for (const session of account.sessions) {
    const expected = Buffer.from(session.tokenHash, 'hex');
    if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) {
      // Keep an actively used installation signed in. Renew only near expiry
      // so ordinary requests do not write the account record each time; a
      // device unused for the full period still expires normally.
      const renew = session.expiresAt - now <= ACCOUNT_SESSION_RENEW_WINDOW_MS;
      if (renew) session.expiresAt = now + ACCOUNT_SESSION_TTL_MS;
      touchAccountActivity(accountId, account, { persist:renew });
      return account;
    }
  }
  return null;
}

async function persistAccount(accountId) {
  const account = accounts.get(accountId);
  if (!account) return;
  if (postgresEnabled) await postgresStore.saveAccount(accountId, account);
  else saveAccounts();
}

async function persistPrivateInvites(accountId) {
  const account = accounts.get(accountId);
  if (!account) return;
  if (postgresEnabled) await postgresStore.savePrivateInvites(accountId, account.privateInvites || []);
  else saveAccounts();
}

async function acceptedRoomMembersForAccount(accountId) {
  const slots = new Map();
  // The account list is compacted for the inbox; a peer may still retain an
  // older accepted link. Include both sides so none of those tokens survive.
  for (const owner of accounts.values()) for (const request of owner.connectionRequests || []) {
    if (request.status !== 'accepted' || typeof request.inviteUrl !== 'string') continue;
    if (request.senderAccountId !== accountId && request.recipientAccountId !== accountId) continue;
    const roomCode = request.inviteUrl.match(/^https:\/\/vaultlix\.com\/join\/([a-z0-9-]+)/i)?.[1]?.toLowerCase();
    const slot = request.recipientAccountId === accountId ? 1 : request.senderAccountId === accountId ? 2 : null;
    if (roomCode && slot) slots.set(roomCode, slot);
  }
  const members = [];
  for (const [roomCode, slot] of slots) {
    const room = await ensureConversationLoaded(roomCode);
    if (!room) continue;
    for (const [token, member] of room.members) if (member.slot === slot) {
      members.push({roomCode, tokenHash:conversationTokenHash(token)});
      break;
    }
  }
  return members;
}

function allocateLocalAccountCreationOrder() {
  let highest = 0;
  for (const account of accounts.values()) highest = Math.max(highest, Number(account.creationOrder) || 0);
  return highest + 1;
}

async function releaseAccountNumber(accountId, account, reason) {
  const lifecycle = {
    status:'retired',
    availableAfter:null,
    reason,
    createdAt:Date.now(),
  };
  if (postgresEnabled) await postgresStore.releasePrivateNumber(accountId, account.privateNumber, lifecycle);
  else {
    privateNumberLifecycle.set(account.privateNumber, lifecycle);
    accounts.delete(accountId);
    saveAccounts();
    savePrivateNumberLifecycle();
  }
  privateNumbers.delete(account.privateNumber);
  accounts.delete(accountId);
  activityPersistedAt.delete(accountId);
}

let numberRetentionSweepRunning = false;
async function sweepPrivateNumberRetention(now = Date.now()) {
  if (numberRetentionSweepRunning) return;
  numberRetentionSweepRunning = true;
  try {
    for (const [accountId, account] of accounts) {
      const retention = accountRetention(account, now);
      if (retention.protected || retention.reclaimAt > now) {
        if (retention.protected) continue;
        const remaining = retention.reclaimAt - now;
        const warning = RECLAIM_WARNING_WINDOWS.filter(item => remaining <= item.remainingMs).at(-1);
        if (!warning || (account.reclaimWarnings || []).includes(warning.id)) continue;
        account.reclaimWarnings = [...(account.reclaimWarnings || []), warning.id];
        await persistAccount(accountId);
        const payload = JSON.stringify({
          title:'Keep your Vaultlix Private Number',
          body:`Sign in within ${warning.label} to keep ${account.privateNumber}. Opening a notification alone does not reset inactivity.`,
          tag:`private-number-retention-${warning.id}`,
          numberRetentionWarning:true,
          reclaimAt:retention.reclaimAt,
        });
        for (const destination of account.pushDestinations || []) {
          sendMemberPush(destination, payload, { urgency:'normal', TTL:7 * 24 * 60 * 60, label:'number retention warning' });
        }
        continue;
      }
      // Re-check the live value immediately before removal so authenticated
      // activity occurring during a long sweep always wins over reclamation.
      if (accountRetention(account, Date.now()).reclaimAt > Date.now()) continue;
      await releaseAccountNumber(accountId, account, 'inactivity');
      console.log(`Reclaimed inactive free Private Number ${account.privateNumber}; quarantined for 12 months.`);
    }
  } catch (error) {
    console.error('Private Number retention sweep failed:', error.message);
  } finally {
    numberRetentionSweepRunning = false;
  }
}

const numberRetentionTimer = setInterval(() => { sweepPrivateNumberRetention().catch(() => {}); }, NUMBER_RETENTION_SWEEP_MS);
numberRetentionTimer.unref();

// Sweep stale buckets periodically so IPs/tokens that stopped being active
// don't sit in memory forever — mirrors the room-expiry sweep further down.
setInterval(async () => {
  const now = Date.now();
  if (postgresEnabled) {
    try {
      const expired = await postgresStore.sweepExpiredConversations(now, NAMED_ROOM_TTL, ONE_TIME_ROOM_TTL);
      for (const roomCode of expired) {
        evictConversationCache(roomCode);
        publishInboxRoom(roomCode, 'room-closed');
        realtimeCoordinator.publish('conversation-invalidated', { roomCode }).catch(() => {});
      }
    } catch (error) { console.error('Conversation expiry sweep failed:', error.message); }
    return;
  }
  for (const [key, bucket] of rateLimitBuckets) {
    if (now - bucket.windowStart > 10 * 60 * 1000) rateLimitBuckets.delete(key);
  }
}, 5 * 60 * 1000);

// Railway's edge terminates TLS and proxies to this process, so
// req.socket.remoteAddress is Railway's own edge, not the visitor — the
// real client IP arrives via x-forwarded-for (same header already trusted
// above for the http->https redirect logic). Falls back to the socket
// address for local/direct-connection testing where that header is absent.
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// web-push (the library actually used below) POSTs directly to
// subscription.endpoint — an unvalidated subscription object from any room
// member (trivial to become one: just create a room) let this server be
// made to issue arbitrary outbound POST requests, including to
// internal/metadata addresses (SSRF). This allowlist was checked against
// the real push-service ecosystem, not assumed:
//   - fcm.googleapis.com/android.googleapis.com — Google FCM (Chrome and
//     every other Chromium-family browser: Edge on Android, Opera, Brave);
//     both hostnames are referenced directly in this app's own web-push
//     dependency (node_modules/web-push/src/web-push-lib.js), which
//     special-cases them for legacy GCM auth.
//   - *.push.apple.com — Safari's own push service (macOS 13+ / iOS
//     16.4+), documented endpoint is web.push.apple.com; Apple's own
//     guidance is to allow any subdomain under push.apple.com rather than
//     hardcoding the exact host.
//   - updates.push.services.mozilla.com — Firefox's Mozilla autopush
//     service; this is specifically the HTTP endpoint app servers POST to
//     (push.services.mozilla.com, no "updates." prefix, is a separate
//     websocket-only host the browser itself holds open — not relevant
//     here since nothing on this server ever needs to reach that one).
//   - *.notify.windows.com — Windows Notification Service, used by desktop
//     Edge (Chromium Edge on Android instead uses FCM, same as other
//     Android browsers).
// Getting this list wrong doesn't fail loudly — it silently breaks push
// notifications for everyone on one entire platform, so err on the side of
// the suffix-matched entries covering documented subdomain variation rather
// than a single hardcoded hostname.
const PUSH_HOST_ALLOWLIST_EXACT = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
]);
const PUSH_HOST_ALLOWLIST_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];

// web-push (and, under it, Node's own https.request) has no timeout at all
// unless the caller passes one — an endpoint that accepts the TCP
// connection and then never responds ties up that socket indefinitely.
// Every webpush.sendNotification call site below passes this. All 5 sites
// are fire-and-forget (.catch(), never awaited in sequence — confirmed by
// reading each one), so a hung request only ever leaks one socket; it
// can't stall any other send. 10s is generous for a real push service
// under normal load while still bounding the worst case.
const PUSH_TIMEOUT_MS = 10000;

function isAllowedPushHost(hostname) {
  if (PUSH_HOST_ALLOWLIST_EXACT.has(hostname)) return true;
  return PUSH_HOST_ALLOWLIST_SUFFIXES.some(suffix => hostname.endsWith(suffix));
}

// Defense-in-depth, not a live gap — the closed allowlist above already
// makes an IP literal unreachable today (no real push service publishes
// one, so isAllowedPushHost rejects every IP literal already, implicitly).
// This exists so that if the allowlist is ever loosened later (a wildcard
// entry, a suffix broader than intended), an IP literal fails LOUDLY and
// explicitly right here instead of silently starting to slip through
// whatever the loosened allowlist now permits.
function isIpLiteral(hostname) {
  // WHATWG URL parsing keeps IPv6 literals bracketed and normalizes them
  // (new URL('https://[::ffff:127.0.0.1]/').hostname === '[::ffff:7f00:1]')
  // — but a colon can never appear in a real DNS hostname regardless of
  // exact form, so this alone catches every IPv6 shape, including the
  // ::ffff:-mapped IPv4-in-IPv6 form.
  if (hostname.includes(':')) return true;
  // IPv4 dotted-quad. Deliberately loose (not bounding each octet to
  // 0-255) — a real hostname is never all-digits-and-dots either way, so
  // over-rejecting here costs nothing.
  return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

// Returns a freshly-reconstructed {endpoint, keys:{p256dh,auth}} object
// built only from validated, expected fields — never the raw client-
// supplied object — so no extra attacker-chosen fields (or an
// attacker-inflated object used as unbounded storage) ever reach
// room.members. Returns null on anything invalid; the caller responds 400.
function validatePushSubscription(sub) {
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return null;
  if (typeof sub.endpoint !== 'string') return null;
  let parsed;
  try { parsed = new URL(sub.endpoint); } catch (e) { return null; }
  if (parsed.protocol !== 'https:') return null;
  if (isIpLiteral(parsed.hostname)) return null;
  if (!isAllowedPushHost(parsed.hostname)) return null;
  const keys = sub.keys;
  if (!keys || typeof keys !== 'object') return null;
  if (typeof keys.p256dh !== 'string' || keys.p256dh.length === 0 || keys.p256dh.length > 255) return null;
  if (typeof keys.auth !== 'string' || keys.auth.length === 0 || keys.auth.length > 255) return null;
  // Shape, not just length — a real p256dh is an uncompressed P-256 EC
  // point (0x04 followed by 32-byte X and 32-byte Y, 65 bytes total) and a
  // real auth secret is 16 raw bytes. Buffer.from(..., 'base64url')
  // doesn't throw on malformed input (Node's base64 decoders are lenient),
  // it just produces the wrong length or wrong leading byte — which is
  // exactly what these two checks catch. Low-stakes cleanup, not a live
  // vulnerability fix: a malformed-but-plausible-length key before this
  // only ever failed harmlessly later, against the real push service.
  const p256dhBytes = Buffer.from(keys.p256dh, 'base64url');
  const authBytes = Buffer.from(keys.auth, 'base64url');
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) return null;
  if (authBytes.length !== 16) return null;
  return { endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

function formatTimerLabel(seconds) {
  if (!seconds) return 'off';
  if (seconds < 60) return `${seconds} seconds`;
  if (seconds < 3600) { const m = Math.floor(seconds/60); return `${m} minute${m===1?'':'s'}`; }
  if (seconds < 86400) { const h = Math.floor(seconds/3600); return `${h} hour${h===1?'':'s'}`; }
  const days = Math.floor(seconds/86400); return `${days} day${days===1?'':'s'}`;
}

// EFF's long wordlist for Diceware passphrases (https://www.eff.org/dice,
// source file: https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt)
// — purpose-built for exactly this problem: phonetically distinct,
// unambiguous to spell, no shared prefixes that cause confusion when read
// aloud or typed by hand. The original list is 7,776 words; 4 are dropped
// here (drop-down, felt-tip, t-shirt, yo-yo) because they contain a hyphen
// themselves, which would break the hyphen-delimited code format below (or
// read as a confusing extra word boundary) — 7,772 remain.
const CODE_WORDLIST = [
  'abacus','abdomen','abdominal','abide','abiding','ability','ablaze','able','abnormal','abrasion','abrasive',
  'abreast','abridge','abroad','abruptly','absence','absentee','absently','absinthe','absolute','absolve','abstain',
  'abstract','absurd','accent','acclaim','acclimate','accompany','account','accuracy','accurate','accustom','acetone',
  'achiness','aching','acid','acorn','acquaint','acquire','acre','acrobat','acronym','acting','action','activate',
  'activator','active','activism','activist','activity','actress','acts','acutely','acuteness','aeration','aerobics',
  'aerosol','aerospace','afar','affair','affected','affecting','affection','affidavit','affiliate','affirm','affix',
  'afflicted','affluent','afford','affront','aflame','afloat','aflutter','afoot','afraid','afterglow','afterlife',
  'aftermath','aftermost','afternoon','aged','ageless','agency','agenda','agent','aggregate','aghast','agile',
  'agility','aging','agnostic','agonize','agonizing','agony','agreeable','agreeably','agreed','agreeing','agreement',
  'aground','ahead','ahoy','aide','aids','aim','ajar','alabaster','alarm','albatross','album','alfalfa','algebra',
  'algorithm','alias','alibi','alienable','alienate','aliens','alike','alive','alkaline','alkalize','almanac',
  'almighty','almost','aloe','aloft','aloha','alone','alongside','aloof','alphabet','alright','although','altitude',
  'alto','aluminum','alumni','always','amaretto','amaze','amazingly','amber','ambiance','ambiguity','ambiguous',
  'ambition','ambitious','ambulance','ambush','amendable','amendment','amends','amenity','amiable','amicably','amid',
  'amigo','amino','amiss','ammonia','ammonium','amnesty','amniotic','among','amount','amperage','ample','amplifier',
  'amplify','amply','amuck','amulet','amusable','amused','amusement','amuser','amusing','anaconda','anaerobic',
  'anagram','anatomist','anatomy','anchor','anchovy','ancient','android','anemia','anemic','aneurism','anew',
  'angelfish','angelic','anger','angled','angler','angles','angling','angrily','angriness','anguished','angular',
  'animal','animate','animating','animation','animator','anime','animosity','ankle','annex','annotate','announcer',
  'annoying','annually','annuity','anointer','another','answering','antacid','antarctic','anteater','antelope',
  'antennae','anthem','anthill','anthology','antibody','antics','antidote','antihero','antiquely','antiques',
  'antiquity','antirust','antitoxic','antitrust','antiviral','antivirus','antler','antonym','antsy','anvil','anybody',
  'anyhow','anymore','anyone','anyplace','anything','anytime','anyway','anywhere','aorta','apache','apostle',
  'appealing','appear','appease','appeasing','appendage','appendix','appetite','appetizer','applaud','applause',
  'apple','appliance','applicant','applied','apply','appointee','appraisal','appraiser','apprehend','approach',
  'approval','approve','apricot','april','apron','aptitude','aptly','aqua','aqueduct','arbitrary','arbitrate',
  'ardently','area','arena','arguable','arguably','argue','arise','armadillo','armband','armchair','armed','armful',
  'armhole','arming','armless','armoire','armored','armory','armrest','army','aroma','arose','around','arousal',
  'arrange','array','arrest','arrival','arrive','arrogance','arrogant','arson','art','ascend','ascension','ascent',
  'ascertain','ashamed','ashen','ashes','ashy','aside','askew','asleep','asparagus','aspect','aspirate','aspire',
  'aspirin','astonish','astound','astride','astrology','astronaut','astronomy','astute','atlantic','atlas','atom',
  'atonable','atop','atrium','atrocious','atrophy','attach','attain','attempt','attendant','attendee','attention',
  'attentive','attest','attic','attire','attitude','attractor','attribute','atypical','auction','audacious',
  'audacity','audible','audibly','audience','audio','audition','augmented','august','authentic','author','autism',
  'autistic','autograph','automaker','automated','automatic','autopilot','available','avalanche','avatar','avenge',
  'avenging','avenue','average','aversion','avert','aviation','aviator','avid','avoid','await','awaken','award',
  'aware','awhile','awkward','awning','awoke','awry','axis','babble','babbling','babied','baboon','backache',
  'backboard','backboned','backdrop','backed','backer','backfield','backfire','backhand','backing','backlands',
  'backlash','backless','backlight','backlit','backlog','backpack','backpedal','backrest','backroom','backshift',
  'backside','backslid','backspace','backspin','backstab','backstage','backtalk','backtrack','backup','backward',
  'backwash','backwater','backyard','bacon','bacteria','bacterium','badass','badge','badland','badly','badness',
  'baffle','baffling','bagel','bagful','baggage','bagged','baggie','bagginess','bagging','baggy','bagpipe','baguette',
  'baked','bakery','bakeshop','baking','balance','balancing','balcony','balmy','balsamic','bamboo','banana','banish',
  'banister','banjo','bankable','bankbook','banked','banker','banking','banknote','bankroll','banner','bannister',
  'banshee','banter','barbecue','barbed','barbell','barber','barcode','barge','bargraph','barista','baritone',
  'barley','barmaid','barman','barn','barometer','barrack','barracuda','barrel','barrette','barricade','barrier',
  'barstool','bartender','barterer','bash','basically','basics','basil','basin','basis','basket','batboy','batch',
  'bath','baton','bats','battalion','battered','battering','battery','batting','battle','bauble','bazooka','blabber',
  'bladder','blade','blah','blame','blaming','blanching','blandness','blank','blaspheme','blasphemy','blast',
  'blatancy','blatantly','blazer','blazing','bleach','bleak','bleep','blemish','blend','bless','blighted','blimp',
  'bling','blinked','blinker','blinking','blinks','blip','blissful','blitz','blizzard','bloated','bloating','blob',
  'blog','bloomers','blooming','blooper','blot','blouse','blubber','bluff','bluish','blunderer','blunt','blurb',
  'blurred','blurry','blurt','blush','blustery','boaster','boastful','boasting','boat','bobbed','bobbing','bobble',
  'bobcat','bobsled','bobtail','bodacious','body','bogged','boggle','bogus','boil','bok','bolster','bolt','bonanza',
  'bonded','bonding','bondless','boned','bonehead','boneless','bonelike','boney','bonfire','bonnet','bonsai','bonus',
  'bony','boogeyman','boogieman','book','boondocks','booted','booth','bootie','booting','bootlace','bootleg','boots',
  'boozy','borax','boring','borough','borrower','borrowing','boss','botanical','botanist','botany','botch','both',
  'bottle','bottling','bottom','bounce','bouncing','bouncy','bounding','boundless','bountiful','bovine','boxcar',
  'boxer','boxing','boxlike','boxy','breach','breath','breeches','breeching','breeder','breeding','breeze','breezy',
  'brethren','brewery','brewing','briar','bribe','brick','bride','bridged','brigade','bright','brilliant','brim',
  'bring','brink','brisket','briskly','briskness','bristle','brittle','broadband','broadcast','broaden','broadly',
  'broadness','broadside','broadways','broiler','broiling','broken','broker','bronchial','bronco','bronze','bronzing',
  'brook','broom','brought','browbeat','brownnose','browse','browsing','bruising','brunch','brunette','brunt','brush',
  'brussels','brute','brutishly','bubble','bubbling','bubbly','buccaneer','bucked','bucket','buckle','buckshot',
  'buckskin','bucktooth','buckwheat','buddhism','buddhist','budding','buddy','budget','buffalo','buffed','buffer',
  'buffing','buffoon','buggy','bulb','bulge','bulginess','bulgur','bulk','bulldog','bulldozer','bullfight','bullfrog',
  'bullhorn','bullion','bullish','bullpen','bullring','bullseye','bullwhip','bully','bunch','bundle','bungee',
  'bunion','bunkbed','bunkhouse','bunkmate','bunny','bunt','busboy','bush','busily','busload','bust','busybody',
  'buzz','cabana','cabbage','cabbie','cabdriver','cable','caboose','cache','cackle','cacti','cactus','caddie','caddy',
  'cadet','cadillac','cadmium','cage','cahoots','cake','calamari','calamity','calcium','calculate','calculus',
  'caliber','calibrate','calm','caloric','calorie','calzone','camcorder','cameo','camera','camisole','camper',
  'campfire','camping','campsite','campus','canal','canary','cancel','candied','candle','candy','cane','canine',
  'canister','cannabis','canned','canning','cannon','cannot','canola','canon','canopener','canopy','canteen','canyon',
  'capable','capably','capacity','cape','capillary','capital','capitol','capped','capricorn','capsize','capsule',
  'caption','captivate','captive','captivity','capture','caramel','carat','caravan','carbon','cardboard','carded',
  'cardiac','cardigan','cardinal','cardstock','carefully','caregiver','careless','caress','caretaker','cargo',
  'caring','carless','carload','carmaker','carnage','carnation','carnival','carnivore','carol','carpenter',
  'carpentry','carpool','carport','carried','carrot','carrousel','carry','cartel','cartload','carton','cartoon',
  'cartridge','cartwheel','carve','carving','carwash','cascade','case','cash','casing','casino','casket','cassette',
  'casually','casualty','catacomb','catalog','catalyst','catalyze','catapult','cataract','catatonic','catcall',
  'catchable','catcher','catching','catchy','caterer','catering','catfight','catfish','cathedral','cathouse',
  'catlike','catnap','catnip','catsup','cattail','cattishly','cattle','catty','catwalk','caucasian','caucus','causal',
  'causation','cause','causing','cauterize','caution','cautious','cavalier','cavalry','caviar','cavity','cedar',
  'celery','celestial','celibacy','celibate','celtic','cement','census','ceramics','ceremony','certainly','certainty',
  'certified','certify','cesarean','cesspool','chafe','chaffing','chain','chair','chalice','challenge','chamber',
  'chamomile','champion','chance','change','channel','chant','chaos','chaperone','chaplain','chapped','chaps',
  'chapter','character','charbroil','charcoal','charger','charging','chariot','charity','charm','charred','charter',
  'charting','chase','chasing','chaste','chastise','chastity','chatroom','chatter','chatting','chatty','cheating',
  'cheddar','cheek','cheer','cheese','cheesy','chef','chemicals','chemist','chemo','cherisher','cherub','chess',
  'chest','chevron','chevy','chewable','chewer','chewing','chewy','chief','chihuahua','childcare','childhood',
  'childish','childless','childlike','chili','chill','chimp','chip','chirping','chirpy','chitchat','chivalry','chive',
  'chloride','chlorine','choice','chokehold','choking','chomp','chooser','choosing','choosy','chop','chosen',
  'chowder','chowtime','chrome','chubby','chuck','chug','chummy','chump','chunk','churn','chute','cider','cilantro',
  'cinch','cinema','cinnamon','circle','circling','circular','circulate','circus','citable','citadel','citation',
  'citizen','citric','citrus','city','civic','civil','clad','claim','clambake','clammy','clamor','clamp','clamshell',
  'clang','clanking','clapped','clapper','clapping','clarify','clarinet','clarity','clash','clasp','class','clatter',
  'clause','clavicle','claw','clay','clean','clear','cleat','cleaver','cleft','clench','clergyman','clerical','clerk',
  'clever','clicker','client','climate','climatic','cling','clinic','clinking','clip','clique','cloak','clobber',
  'clock','clone','cloning','closable','closure','clothes','clothing','cloud','clover','clubbed','clubbing',
  'clubhouse','clump','clumsily','clumsy','clunky','clustered','clutch','clutter','coach','coagulant','coastal',
  'coaster','coasting','coastland','coastline','coat','coauthor','cobalt','cobbler','cobweb','cocoa','coconut','cod',
  'coeditor','coerce','coexist','coffee','cofounder','cognition','cognitive','cogwheel','coherence','coherent',
  'cohesive','coil','coke','cola','cold','coleslaw','coliseum','collage','collapse','collar','collected','collector',
  'collide','collie','collision','colonial','colonist','colonize','colony','colossal','colt','coma','come','comfort',
  'comfy','comic','coming','comma','commence','commend','comment','commerce','commode','commodity','commodore',
  'common','commotion','commute','commuting','compacted','compacter','compactly','compactor','companion','company',
  'compare','compel','compile','comply','component','composed','composer','composite','compost','composure',
  'compound','compress','comprised','computer','computing','comrade','concave','conceal','conceded','concept',
  'concerned','concert','conch','concierge','concise','conclude','concrete','concur','condense','condiment',
  'condition','condone','conducive','conductor','conduit','cone','confess','confetti','confidant','confident',
  'confider','confiding','configure','confined','confining','confirm','conflict','conform','confound','confront',
  'confused','confusing','confusion','congenial','congested','congrats','congress','conical','conjoined','conjure',
  'conjuror','connected','connector','consensus','consent','console','consoling','consonant','constable','constant',
  'constrain','constrict','construct','consult','consumer','consuming','contact','container','contempt','contend',
  'contented','contently','contents','contest','context','contort','contour','contrite','control','contusion',
  'convene','convent','copartner','cope','copied','copier','copilot','coping','copious','copper','copy','coral',
  'cork','cornball','cornbread','corncob','cornea','corned','corner','cornfield','cornflake','cornhusk','cornmeal',
  'cornstalk','corny','coronary','coroner','corporal','corporate','corral','correct','corridor','corrode','corroding',
  'corrosive','corsage','corset','cortex','cosigner','cosmetics','cosmic','cosmos','cosponsor','cost','cottage',
  'cotton','couch','cough','could','countable','countdown','counting','countless','country','county','courier',
  'covenant','cover','coveted','coveting','coyness','cozily','coziness','cozy','crabbing','crabgrass','crablike',
  'crabmeat','cradle','cradling','crafter','craftily','craftsman','craftwork','crafty','cramp','cranberry','crane',
  'cranial','cranium','crank','crate','crave','craving','crawfish','crawlers','crawling','crayfish','crayon','crazed',
  'crazily','craziness','crazy','creamed','creamer','creamlike','crease','creasing','creatable','create','creation',
  'creative','creature','credible','credibly','credit','creed','creme','creole','crepe','crept','crescent','crested',
  'cresting','crestless','crevice','crewless','crewman','crewmate','crib','cricket','cried','crier','crimp','crimson',
  'cringe','cringing','crinkle','crinkly','crisped','crisping','crisply','crispness','crispy','criteria','critter',
  'croak','crock','crook','croon','crop','cross','crouch','crouton','crowbar','crowd','crown','crucial','crudely',
  'crudeness','cruelly','cruelness','cruelty','crumb','crummiest','crummy','crumpet','crumpled','cruncher',
  'crunching','crunchy','crusader','crushable','crushed','crusher','crushing','crust','crux','crying','cryptic',
  'crystal','cubbyhole','cube','cubical','cubicle','cucumber','cuddle','cuddly','cufflink','culinary','culminate',
  'culpable','culprit','cultivate','cultural','culture','cupbearer','cupcake','cupid','cupped','cupping','curable',
  'curator','curdle','cure','curfew','curing','curled','curler','curliness','curling','curly','curry','curse',
  'cursive','cursor','curtain','curtly','curtsy','curvature','curve','curvy','cushy','cusp','cussed','custard',
  'custodian','custody','customary','customer','customize','customs','cut','cycle','cyclic','cycling','cyclist',
  'cylinder','cymbal','cytoplasm','cytoplast','dab','dad','daffodil','dagger','daily','daintily','dainty','dairy',
  'daisy','dallying','dance','dancing','dandelion','dander','dandruff','dandy','danger','dangle','dangling',
  'daredevil','dares','daringly','darkened','darkening','darkish','darkness','darkroom','darling','darn','dart',
  'darwinism','dash','dastardly','data','datebook','dating','daughter','daunting','dawdler','dawn','daybed',
  'daybreak','daycare','daydream','daylight','daylong','dayroom','daytime','dazzler','dazzling','deacon','deafening',
  'deafness','dealer','dealing','dealmaker','dealt','dean','debatable','debate','debating','debit','debrief',
  'debtless','debtor','debug','debunk','decade','decaf','decal','decathlon','decay','deceased','deceit','deceiver',
  'deceiving','december','decency','decent','deception','deceptive','decibel','decidable','decimal','decimeter',
  'decipher','deck','declared','decline','decode','decompose','decorated','decorator','decoy','decrease','decree',
  'dedicate','dedicator','deduce','deduct','deed','deem','deepen','deeply','deepness','deface','defacing','defame',
  'default','defeat','defection','defective','defendant','defender','defense','defensive','deferral','deferred',
  'defiance','defiant','defile','defiling','define','definite','deflate','deflation','deflator','deflected',
  'deflector','defog','deforest','defraud','defrost','deftly','defuse','defy','degraded','degrading','degrease',
  'degree','dehydrate','deity','dejected','delay','delegate','delegator','delete','deletion','delicacy','delicate',
  'delicious','delighted','delirious','delirium','deliverer','delivery','delouse','delta','deluge','delusion',
  'deluxe','demanding','demeaning','demeanor','demise','democracy','democrat','demote','demotion','demystify',
  'denatured','deniable','denial','denim','denote','dense','density','dental','dentist','denture','deny','deodorant',
  'deodorize','departed','departure','depict','deplete','depletion','deplored','deploy','deport','depose','depraved',
  'depravity','deprecate','depress','deprive','depth','deputize','deputy','derail','deranged','derby','derived',
  'desecrate','deserve','deserving','designate','designed','designer','designing','deskbound','desktop','deskwork',
  'desolate','despair','despise','despite','destiny','destitute','destruct','detached','detail','detection',
  'detective','detector','detention','detergent','detest','detonate','detonator','detoxify','detract','deuce',
  'devalue','deviancy','deviant','deviate','deviation','deviator','device','devious','devotedly','devotee','devotion',
  'devourer','devouring','devoutly','dexterity','dexterous','diabetes','diabetic','diabolic','diagnoses','diagnosis',
  'diagram','dial','diameter','diaper','diaphragm','diary','dice','dicing','dictate','dictation','dictator',
  'difficult','diffused','diffuser','diffusion','diffusive','dig','dilation','diligence','diligent','dill','dilute',
  'dime','diminish','dimly','dimmed','dimmer','dimness','dimple','diner','dingbat','dinghy','dinginess','dingo',
  'dingy','dining','dinner','diocese','dioxide','diploma','dipped','dipper','dipping','directed','direction',
  'directive','directly','directory','direness','dirtiness','disabled','disagree','disallow','disarm','disarray',
  'disaster','disband','disbelief','disburse','discard','discern','discharge','disclose','discolor','discount',
  'discourse','discover','discuss','disdain','disengage','disfigure','disgrace','dish','disinfect','disjoin','disk',
  'dislike','disliking','dislocate','dislodge','disloyal','dismantle','dismay','dismiss','dismount','disobey',
  'disorder','disown','disparate','disparity','dispatch','dispense','dispersal','dispersed','disperser','displace',
  'display','displease','disposal','dispose','disprove','dispute','disregard','disrupt','dissuade','distance',
  'distant','distaste','distill','distinct','distort','distract','distress','district','distrust','ditch','ditto',
  'ditzy','dividable','divided','dividend','dividers','dividing','divinely','diving','divinity','divisible',
  'divisibly','division','divisive','divorcee','dizziness','dizzy','doable','docile','dock','doctrine','document',
  'dodge','dodgy','doily','doing','dole','dollar','dollhouse','dollop','dolly','dolphin','domain','domelike',
  'domestic','dominion','dominoes','donated','donation','donator','donor','donut','doodle','doorbell','doorframe',
  'doorknob','doorman','doormat','doornail','doorpost','doorstep','doorstop','doorway','doozy','dork','dormitory',
  'dorsal','dosage','dose','dotted','doubling','douche','dove','down','dowry','doze','drab','dragging','dragonfly',
  'dragonish','dragster','drainable','drainage','drained','drainer','drainpipe','dramatic','dramatize','drank',
  'drapery','drastic','draw','dreaded','dreadful','dreadlock','dreamboat','dreamily','dreamland','dreamless',
  'dreamlike','dreamt','dreamy','drearily','dreary','drench','dress','drew','dribble','dried','drier','drift',
  'driller','drilling','drinkable','drinking','dripping','drippy','drivable','driven','driver','driveway','driving',
  'drizzle','drizzly','drone','drool','droop','dropbox','dropkick','droplet','dropout','dropper','drove','drown',
  'drowsily','drudge','drum','dry','dubbed','dubiously','duchess','duckbill','ducking','duckling','ducktail','ducky',
  'duct','dude','duffel','dugout','duh','duke','duller','dullness','duly','dumping','dumpling','dumpster','duo',
  'dupe','duplex','duplicate','duplicity','durable','durably','duration','duress','during','dusk','dust','dutiful',
  'duty','duvet','dwarf','dweeb','dwelled','dweller','dwelling','dwindle','dwindling','dynamic','dynamite','dynasty',
  'dyslexia','dyslexic','each','eagle','earache','eardrum','earflap','earful','earlobe','early','earmark','earmuff',
  'earphone','earpiece','earplugs','earring','earshot','earthen','earthlike','earthling','earthly','earthworm',
  'earthy','earwig','easeful','easel','easiest','easily','easiness','easing','eastbound','eastcoast','easter',
  'eastward','eatable','eaten','eatery','eating','eats','ebay','ebony','ebook','ecard','eccentric','echo','eclair',
  'eclipse','ecologist','ecology','economic','economist','economy','ecosphere','ecosystem','edge','edginess','edging',
  'edgy','edition','editor','educated','education','educator','eel','effective','effects','efficient','effort',
  'eggbeater','egging','eggnog','eggplant','eggshell','egomaniac','egotism','egotistic','either','eject','elaborate',
  'elastic','elated','elbow','eldercare','elderly','eldest','electable','election','elective','elephant','elevate',
  'elevating','elevation','elevator','eleven','elf','eligible','eligibly','eliminate','elite','elitism','elixir',
  'elk','ellipse','elliptic','elm','elongated','elope','eloquence','eloquent','elsewhere','elude','elusive','elves',
  'email','embargo','embark','embassy','embattled','embellish','ember','embezzle','emblaze','emblem','embody',
  'embolism','emboss','embroider','emcee','emerald','emergency','emission','emit','emote','emoticon','emotion',
  'empathic','empathy','emperor','emphases','emphasis','emphasize','emphatic','empirical','employed','employee',
  'employer','emporium','empower','emptier','emptiness','empty','emu','enable','enactment','enamel','enchanted',
  'enchilada','encircle','enclose','enclosure','encode','encore','encounter','encourage','encroach','encrust',
  'encrypt','endanger','endeared','endearing','ended','ending','endless','endnote','endocrine','endorphin','endorse',
  'endowment','endpoint','endurable','endurance','enduring','energetic','energize','energy','enforced','enforcer',
  'engaged','engaging','engine','engorge','engraved','engraver','engraving','engross','engulf','enhance','enigmatic',
  'enjoyable','enjoyably','enjoyer','enjoying','enjoyment','enlarged','enlarging','enlighten','enlisted','enquirer',
  'enrage','enrich','enroll','enslave','ensnare','ensure','entail','entangled','entering','entertain','enticing',
  'entire','entitle','entity','entomb','entourage','entrap','entree','entrench','entrust','entryway','entwine',
  'enunciate','envelope','enviable','enviably','envious','envision','envoy','envy','enzyme','epic','epidemic',
  'epidermal','epidermis','epidural','epilepsy','epileptic','epilogue','epiphany','episode','equal','equate',
  'equation','equator','equinox','equipment','equity','equivocal','eradicate','erasable','erased','eraser','erasure',
  'ergonomic','errand','errant','erratic','error','erupt','escalate','escalator','escapable','escapade','escapist',
  'escargot','eskimo','esophagus','espionage','espresso','esquire','essay','essence','essential','establish','estate',
  'esteemed','estimate','estimator','estranged','estrogen','etching','eternal','eternity','ethanol','ether',
  'ethically','ethics','euphemism','evacuate','evacuee','evade','evaluate','evaluator','evaporate','evasion',
  'evasive','even','everglade','evergreen','everybody','everyday','everyone','evict','evidence','evident','evil',
  'evoke','evolution','evolve','exact','exalted','example','excavate','excavator','exceeding','exception','excess',
  'exchange','excitable','exciting','exclaim','exclude','excluding','exclusion','exclusive','excretion','excretory',
  'excursion','excusable','excusably','excuse','exemplary','exemplify','exemption','exerciser','exert','exes',
  'exfoliate','exhale','exhaust','exhume','exile','existing','exit','exodus','exonerate','exorcism','exorcist',
  'expand','expanse','expansion','expansive','expectant','expedited','expediter','expel','expend','expenses',
  'expensive','expert','expire','expiring','explain','expletive','explicit','explode','exploit','explore','exploring',
  'exponent','exporter','exposable','expose','exposure','express','expulsion','exquisite','extended','extending',
  'extent','extenuate','exterior','external','extinct','extortion','extradite','extras','extrovert','extrude',
  'extruding','exuberant','fable','fabric','fabulous','facebook','facecloth','facedown','faceless','facelift',
  'faceplate','faceted','facial','facility','facing','facsimile','faction','factoid','factor','factsheet','factual',
  'faculty','fade','fading','failing','falcon','fall','false','falsify','fame','familiar','family','famine',
  'famished','fanatic','fancied','fanciness','fancy','fanfare','fang','fanning','fantasize','fantastic','fantasy',
  'fascism','fastball','faster','fasting','fastness','faucet','favorable','favorably','favored','favoring','favorite',
  'fax','feast','federal','fedora','feeble','feed','feel','feisty','feline','feminine','feminism','feminist',
  'feminize','femur','fence','fencing','fender','ferment','fernlike','ferocious','ferocity','ferret','ferris','ferry',
  'fervor','fester','festival','festive','festivity','fetal','fetch','fever','fiber','fiction','fiddle','fiddling',
  'fidelity','fidgeting','fidgety','fifteen','fifth','fiftieth','fifty','figment','figure','figurine','filing',
  'filled','filler','filling','film','filter','filth','filtrate','finale','finalist','finalize','finally','finance',
  'financial','finch','fineness','finer','finicky','finished','finisher','finishing','finite','finless','finlike',
  'fiscally','fit','five','flaccid','flagman','flagpole','flagship','flagstick','flagstone','flail','flakily','flaky',
  'flame','flammable','flanked','flanking','flannels','flap','flaring','flashback','flashbulb','flashcard','flashily',
  'flashing','flashy','flask','flatbed','flatfoot','flatly','flatness','flatten','flattered','flatterer','flattery',
  'flattop','flatware','flatworm','flavored','flavorful','flavoring','flaxseed','fled','fleshed','fleshy','flick',
  'flier','flight','flinch','fling','flint','flip','flirt','float','flock','flogging','flop','floral','florist',
  'floss','flounder','flyable','flyaway','flyer','flying','flyover','flypaper','foam','foe','fog','foil','folic',
  'folk','follicle','follow','fondling','fondly','fondness','fondue','font','food','fool','footage','football',
  'footbath','footboard','footer','footgear','foothill','foothold','footing','footless','footman','footnote',
  'footpad','footpath','footprint','footrest','footsie','footsore','footwear','footwork','fossil','foster','founder',
  'founding','fountain','fox','foyer','fraction','fracture','fragile','fragility','fragment','fragrance','fragrant',
  'frail','frame','framing','frantic','fraternal','frayed','fraying','frays','freckled','freckles','freebase',
  'freebee','freebie','freedom','freefall','freehand','freeing','freeload','freely','freemason','freeness',
  'freestyle','freeware','freeway','freewill','freezable','freezing','freight','french','frenzied','frenzy',
  'frequency','frequent','fresh','fretful','fretted','friction','friday','fridge','fried','friend','frighten',
  'frightful','frigidity','frigidly','frill','fringe','frisbee','frisk','fritter','frivolous','frolic','from','front',
  'frostbite','frosted','frostily','frosting','frostlike','frosty','froth','frown','frozen','fructose','frugality',
  'frugally','fruit','frustrate','frying','gab','gaffe','gag','gainfully','gaining','gains','gala','gallantly',
  'galleria','gallery','galley','gallon','gallows','gallstone','galore','galvanize','gambling','game','gaming',
  'gamma','gander','gangly','gangrene','gangway','gap','garage','garbage','garden','gargle','garland','garlic',
  'garment','garnet','garnish','garter','gas','gatherer','gathering','gating','gauging','gauntlet','gauze','gave',
  'gawk','gazing','gear','gecko','geek','geiger','gem','gender','generic','generous','genetics','genre','gentile',
  'gentleman','gently','gents','geography','geologic','geologist','geology','geometric','geometry','geranium',
  'gerbil','geriatric','germicide','germinate','germless','germproof','gestate','gestation','gesture','getaway',
  'getting','getup','giant','gibberish','giblet','giddily','giddiness','giddy','gift','gigabyte','gigahertz',
  'gigantic','giggle','giggling','giggly','gigolo','gilled','gills','gimmick','girdle','giveaway','given','giver',
  'giving','gizmo','gizzard','glacial','glacier','glade','gladiator','gladly','glamorous','glamour','glance',
  'glancing','glandular','glare','glaring','glass','glaucoma','glazing','gleaming','gleeful','glider','gliding',
  'glimmer','glimpse','glisten','glitch','glitter','glitzy','gloater','gloating','gloomily','gloomy','glorified',
  'glorifier','glorify','glorious','glory','gloss','glove','glowing','glowworm','glucose','glue','gluten','glutinous',
  'glutton','gnarly','gnat','goal','goatskin','goes','goggles','going','goldfish','goldmine','goldsmith','golf',
  'goliath','gonad','gondola','gone','gong','good','gooey','goofball','goofiness','goofy','google','goon','gopher',
  'gore','gorged','gorgeous','gory','gosling','gossip','gothic','gotten','gout','gown','grab','graceful','graceless',
  'gracious','gradation','graded','grader','gradient','grading','gradually','graduate','graffiti','grafted',
  'grafting','grain','granddad','grandkid','grandly','grandma','grandpa','grandson','granite','granny','granola',
  'grant','granular','grape','graph','grapple','grappling','grasp','grass','gratified','gratify','grating',
  'gratitude','gratuity','gravel','graveness','graves','graveyard','gravitate','gravity','gravy','gray','grazing',
  'greasily','greedily','greedless','greedy','green','greeter','greeting','grew','greyhound','grid','grief',
  'grievance','grieving','grievous','grill','grimace','grimacing','grime','griminess','grimy','grinch','grinning',
  'grip','gristle','grit','groggily','groggy','groin','groom','groove','grooving','groovy','grope','ground','grouped',
  'grout','grove','grower','growing','growl','grub','grudge','grudging','grueling','gruffly','grumble','grumbling',
  'grumbly','grumpily','grunge','grunt','guacamole','guidable','guidance','guide','guiding','guileless','guise',
  'gulf','gullible','gully','gulp','gumball','gumdrop','gumminess','gumming','gummy','gurgle','gurgling','guru',
  'gush','gusto','gusty','gutless','guts','gutter','guy','guzzler','gyration','habitable','habitant','habitat',
  'habitual','hacked','hacker','hacking','hacksaw','had','haggler','haiku','half','halogen','halt','halved','halves',
  'hamburger','hamlet','hammock','hamper','hamster','hamstring','handbag','handball','handbook','handbrake',
  'handcart','handclap','handclasp','handcraft','handcuff','handed','handful','handgrip','handgun','handheld',
  'handiness','handiwork','handlebar','handled','handler','handling','handmade','handoff','handpick','handprint',
  'handrail','handsaw','handset','handsfree','handshake','handstand','handwash','handwork','handwoven','handwrite',
  'handyman','hangnail','hangout','hangover','hangup','hankering','hankie','hanky','haphazard','happening','happier',
  'happiest','happily','happiness','happy','harbor','hardcopy','hardcore','hardcover','harddisk','hardened',
  'hardener','hardening','hardhat','hardhead','hardiness','hardly','hardness','hardship','hardware','hardwired',
  'hardwood','hardy','harmful','harmless','harmonica','harmonics','harmonize','harmony','harness','harpist','harsh',
  'harvest','hash','hassle','haste','hastily','hastiness','hasty','hatbox','hatchback','hatchery','hatchet',
  'hatching','hatchling','hate','hatless','hatred','haunt','haven','hazard','hazelnut','hazily','haziness','hazing',
  'hazy','headache','headband','headboard','headcount','headdress','headed','header','headfirst','headgear','heading',
  'headlamp','headless','headlock','headphone','headpiece','headrest','headroom','headscarf','headset','headsman',
  'headstand','headstone','headway','headwear','heap','heat','heave','heavily','heaviness','heaving','hedge',
  'hedging','heftiness','hefty','helium','helmet','helper','helpful','helping','helpless','helpline','hemlock',
  'hemstitch','hence','henchman','henna','herald','herbal','herbicide','herbs','heritage','hermit','heroics',
  'heroism','herring','herself','hertz','hesitancy','hesitant','hesitate','hexagon','hexagram','hubcap','huddle',
  'huddling','huff','hug','hula','hulk','hull','human','humble','humbling','humbly','humid','humiliate','humility',
  'humming','hummus','humongous','humorist','humorless','humorous','humpback','humped','humvee','hunchback',
  'hundredth','hunger','hungrily','hungry','hunk','hunter','hunting','huntress','huntsman','hurdle','hurled','hurler',
  'hurling','hurray','hurricane','hurried','hurry','hurt','husband','hush','husked','huskiness','hut','hybrid',
  'hydrant','hydrated','hydration','hydrogen','hydroxide','hyperlink','hypertext','hyphen','hypnoses','hypnosis',
  'hypnotic','hypnotism','hypnotist','hypnotize','hypocrisy','hypocrite','ibuprofen','ice','iciness','icing','icky',
  'icon','icy','idealism','idealist','idealize','ideally','idealness','identical','identify','identity','ideology',
  'idiocy','idiom','idly','igloo','ignition','ignore','iguana','illicitly','illusion','illusive','image','imaginary',
  'imagines','imaging','imbecile','imitate','imitation','immature','immerse','immersion','imminent','immobile',
  'immodest','immorally','immortal','immovable','immovably','immunity','immunize','impaired','impale','impart',
  'impatient','impeach','impeding','impending','imperfect','imperial','impish','implant','implement','implicate',
  'implicit','implode','implosion','implosive','imply','impolite','important','importer','impose','imposing',
  'impotence','impotency','impotent','impound','imprecise','imprint','imprison','impromptu','improper','improve',
  'improving','improvise','imprudent','impulse','impulsive','impure','impurity','iodine','iodize','ion','ipad',
  'iphone','ipod','irate','irk','iron','irregular','irrigate','irritable','irritably','irritant','irritate','islamic',
  'islamist','isolated','isolating','isolation','isotope','issue','issuing','italicize','italics','item','itinerary',
  'itunes','ivory','ivy','jab','jackal','jacket','jackknife','jackpot','jailbird','jailbreak','jailer','jailhouse',
  'jalapeno','jam','janitor','january','jargon','jarring','jasmine','jaundice','jaunt','java','jawed','jawless',
  'jawline','jaws','jaybird','jaywalker','jazz','jeep','jeeringly','jellied','jelly','jersey','jester','jet','jiffy',
  'jigsaw','jimmy','jingle','jingling','jinx','jitters','jittery','job','jockey','jockstrap','jogger','jogging',
  'john','joining','jokester','jokingly','jolliness','jolly','jolt','jot','jovial','joyfully','joylessly','joyous',
  'joyride','joystick','jubilance','jubilant','judge','judgingly','judicial','judiciary','judo','juggle','juggling',
  'jugular','juice','juiciness','juicy','jujitsu','jukebox','july','jumble','jumbo','jump','junction','juncture',
  'june','junior','juniper','junkie','junkman','junkyard','jurist','juror','jury','justice','justifier','justify',
  'justly','justness','juvenile','kabob','kangaroo','karaoke','karate','karma','kebab','keenly','keenness','keep',
  'keg','kelp','kennel','kept','kerchief','kerosene','kettle','kick','kiln','kilobyte','kilogram','kilometer',
  'kilowatt','kilt','kimono','kindle','kindling','kindly','kindness','kindred','kinetic','kinfolk','king','kinship',
  'kinsman','kinswoman','kissable','kisser','kissing','kitchen','kite','kitten','kitty','kiwi','kleenex','knapsack',
  'knee','knelt','knickers','knoll','koala','kooky','kosher','krypton','kudos','kung','labored','laborer','laboring',
  'laborious','labrador','ladder','ladies','ladle','ladybug','ladylike','lagged','lagging','lagoon','lair','lake',
  'lance','landed','landfall','landfill','landing','landlady','landless','landline','landlord','landmark','landmass',
  'landmine','landowner','landscape','landside','landslide','language','lankiness','lanky','lantern','lapdog','lapel',
  'lapped','lapping','laptop','lard','large','lark','lash','lasso','last','latch','late','lather','latitude',
  'latrine','latter','latticed','launch','launder','laundry','laurel','lavender','lavish','laxative','lazily',
  'laziness','lazy','lecturer','left','legacy','legal','legend','legged','leggings','legible','legibly','legislate',
  'lego','legroom','legume','legwarmer','legwork','lemon','lend','length','lens','lent','leotard','lesser','letdown',
  'lethargic','lethargy','letter','lettuce','level','leverage','levers','levitate','levitator','liability','liable',
  'liberty','librarian','library','licking','licorice','lid','life','lifter','lifting','liftoff','ligament','likely',
  'likeness','likewise','liking','lilac','lilly','lily','limb','limeade','limelight','limes','limit','limping',
  'limpness','line','lingo','linguini','linguist','lining','linked','linoleum','linseed','lint','lion','lip',
  'liquefy','liqueur','liquid','lisp','list','litigate','litigator','litmus','litter','little','livable','lived',
  'lively','liver','livestock','lividly','living','lizard','lubricant','lubricate','lucid','luckily','luckiness',
  'luckless','lucrative','ludicrous','lugged','lukewarm','lullaby','lumber','luminance','luminous','lumpiness',
  'lumping','lumpish','lunacy','lunar','lunchbox','luncheon','lunchroom','lunchtime','lung','lurch','lure',
  'luridness','lurk','lushly','lushness','luster','lustfully','lustily','lustiness','lustrous','lusty','luxurious',
  'luxury','lying','lyrically','lyricism','lyricist','lyrics','macarena','macaroni','macaw','mace','machine',
  'machinist','magazine','magenta','maggot','magical','magician','magma','magnesium','magnetic','magnetism',
  'magnetize','magnifier','magnify','magnitude','magnolia','mahogany','maimed','majestic','majesty','majorette',
  'majority','makeover','maker','makeshift','making','malformed','malt','mama','mammal','mammary','mammogram',
  'manager','managing','manatee','mandarin','mandate','mandatory','mandolin','manger','mangle','mango','mangy',
  'manhandle','manhole','manhood','manhunt','manicotti','manicure','manifesto','manila','mankind','manlike',
  'manliness','manly','manmade','manned','mannish','manor','manpower','mantis','mantra','manual','many','map',
  'marathon','marauding','marbled','marbles','marbling','march','mardi','margarine','margarita','margin','marigold',
  'marina','marine','marital','maritime','marlin','marmalade','maroon','married','marrow','marry','marshland',
  'marshy','marsupial','marvelous','marxism','mascot','masculine','mashed','mashing','massager','masses','massive',
  'mastiff','matador','matchbook','matchbox','matcher','matching','matchless','material','maternal','maternity',
  'math','mating','matriarch','matrimony','matrix','matron','matted','matter','maturely','maturing','maturity',
  'mauve','maverick','maximize','maximum','maybe','mayday','mayflower','moaner','moaning','mobile','mobility',
  'mobilize','mobster','mocha','mocker','mockup','modified','modify','modular','modulator','module','moisten',
  'moistness','moisture','molar','molasses','mold','molecular','molecule','molehill','mollusk','mom','monastery',
  'monday','monetary','monetize','moneybags','moneyless','moneywise','mongoose','mongrel','monitor','monkhood',
  'monogamy','monogram','monologue','monopoly','monorail','monotone','monotype','monoxide','monsieur','monsoon',
  'monstrous','monthly','monument','moocher','moodiness','moody','mooing','moonbeam','mooned','moonlight','moonlike',
  'moonlit','moonrise','moonscape','moonshine','moonstone','moonwalk','mop','morale','morality','morally','morbidity',
  'morbidly','morphine','morphing','morse','mortality','mortally','mortician','mortified','mortify','mortuary',
  'mosaic','mossy','most','mothball','mothproof','motion','motivate','motivator','motive','motocross','motor','motto',
  'mountable','mountain','mounted','mounting','mourner','mournful','mouse','mousiness','moustache','mousy','mouth',
  'movable','move','movie','moving','mower','mowing','much','muck','mud','mug','mulberry','mulch','mule','mulled',
  'mullets','multiple','multiply','multitask','multitude','mumble','mumbling','mumbo','mummified','mummify','mummy',
  'mumps','munchkin','mundane','municipal','muppet','mural','murkiness','murky','murmuring','muscular','museum',
  'mushily','mushiness','mushroom','mushy','music','musket','muskiness','musky','mustang','mustard','muster',
  'mustiness','musty','mutable','mutate','mutation','mute','mutilated','mutilator','mutiny','mutt','mutual','muzzle',
  'myself','myspace','mystified','mystify','myth','nacho','nag','nail','name','naming','nanny','nanometer','nape',
  'napkin','napped','napping','nappy','narrow','nastily','nastiness','national','native','nativity','natural',
  'nature','naturist','nautical','navigate','navigator','navy','nearby','nearest','nearly','nearness','neatly',
  'neatness','nebula','nebulizer','nectar','negate','negation','negative','neglector','negligee','negligent',
  'negotiate','nemeses','nemesis','neon','nephew','nerd','nervous','nervy','nest','net','neurology','neuron',
  'neurosis','neurotic','neuter','neutron','never','next','nibble','nickname','nicotine','niece','nifty','nimble',
  'nimbly','nineteen','ninetieth','ninja','nintendo','ninth','nuclear','nuclei','nucleus','nugget','nullify','number',
  'numbing','numbly','numbness','numeral','numerate','numerator','numeric','numerous','nuptials','nursery','nursing',
  'nurture','nutcase','nutlike','nutmeg','nutrient','nutshell','nuttiness','nutty','nuzzle','nylon','oaf','oak',
  'oasis','oat','obedience','obedient','obituary','object','obligate','obliged','oblivion','oblivious','oblong',
  'obnoxious','oboe','obscure','obscurity','observant','observer','observing','obsessed','obsession','obsessive',
  'obsolete','obstacle','obstinate','obstruct','obtain','obtrusive','obtuse','obvious','occultist','occupancy',
  'occupant','occupier','occupy','ocean','ocelot','octagon','octane','october','octopus','ogle','oil','oink',
  'ointment','okay','old','olive','olympics','omega','omen','ominous','omission','omit','omnivore','onboard',
  'oncoming','ongoing','onion','online','onlooker','only','onscreen','onset','onshore','onslaught','onstage','onto',
  'onward','onyx','oops','ooze','oozy','opacity','opal','open','operable','operate','operating','operation',
  'operative','operator','opium','opossum','opponent','oppose','opposing','opposite','oppressed','oppressor','opt',
  'opulently','osmosis','other','otter','ouch','ought','ounce','outage','outback','outbid','outboard','outbound',
  'outbreak','outburst','outcast','outclass','outcome','outdated','outdoors','outer','outfield','outfit','outflank',
  'outgoing','outgrow','outhouse','outing','outlast','outlet','outline','outlook','outlying','outmatch','outmost',
  'outnumber','outplayed','outpost','outpour','output','outrage','outrank','outreach','outright','outscore','outsell',
  'outshine','outshoot','outsider','outskirts','outsmart','outsource','outspoken','outtakes','outthink','outward',
  'outweigh','outwit','oval','ovary','oven','overact','overall','overarch','overbid','overbill','overbite',
  'overblown','overboard','overbook','overbuilt','overcast','overcoat','overcome','overcook','overcrowd','overdraft',
  'overdrawn','overdress','overdrive','overdue','overeager','overeater','overexert','overfed','overfeed','overfill',
  'overflow','overfull','overgrown','overhand','overhang','overhaul','overhead','overhear','overheat','overhung',
  'overjoyed','overkill','overlabor','overlaid','overlap','overlay','overload','overlook','overlord','overlying',
  'overnight','overpass','overpay','overplant','overplay','overpower','overprice','overrate','overreach','overreact',
  'override','overripe','overrule','overrun','overshoot','overshot','oversight','oversized','oversleep','oversold',
  'overspend','overstate','overstay','overstep','overstock','overstuff','oversweet','overtake','overthrow','overtime',
  'overtly','overtone','overture','overturn','overuse','overvalue','overview','overwrite','owl','oxford','oxidant',
  'oxidation','oxidize','oxidizing','oxygen','oxymoron','oyster','ozone','paced','pacemaker','pacific','pacifier',
  'pacifism','pacifist','pacify','padded','padding','paddle','paddling','padlock','pagan','pager','paging','pajamas',
  'palace','palatable','palm','palpable','palpitate','paltry','pampered','pamperer','pampers','pamphlet','panama',
  'pancake','pancreas','panda','pandemic','pang','panhandle','panic','panning','panorama','panoramic','panther',
  'pantomime','pantry','pants','pantyhose','paparazzi','papaya','paper','paprika','papyrus','parabola','parachute',
  'parade','paradox','paragraph','parakeet','paralegal','paralyses','paralysis','paralyze','paramedic','parameter',
  'paramount','parasail','parasite','parasitic','parcel','parched','parchment','pardon','parish','parka','parking',
  'parkway','parlor','parmesan','parole','parrot','parsley','parsnip','partake','parted','parting','partition',
  'partly','partner','partridge','party','passable','passably','passage','passcode','passenger','passerby','passing',
  'passion','passive','passivism','passover','passport','password','pasta','pasted','pastel','pastime','pastor',
  'pastrami','pasture','pasty','patchwork','patchy','paternal','paternity','path','patience','patient','patio',
  'patriarch','patriot','patrol','patronage','patronize','pauper','pavement','paver','pavestone','pavilion','paving',
  'pawing','payable','payback','paycheck','payday','payee','payer','paying','payment','payphone','payroll','pebble',
  'pebbly','pecan','pectin','peculiar','peddling','pediatric','pedicure','pedigree','pedometer','pegboard','pelican',
  'pellet','pelt','pelvis','penalize','penalty','pencil','pendant','pending','penholder','penknife','pennant',
  'penniless','penny','penpal','pension','pentagon','pentagram','pep','perceive','percent','perch','percolate',
  'perennial','perfected','perfectly','perfume','periscope','perish','perjurer','perjury','perkiness','perky','perm',
  'peroxide','perpetual','perplexed','persecute','persevere','persuaded','persuader','pesky','peso','pessimism',
  'pessimist','pester','pesticide','petal','petite','petition','petri','petroleum','petted','petticoat','pettiness',
  'petty','petunia','phantom','phobia','phoenix','phonebook','phoney','phonics','phoniness','phony','phosphate',
  'photo','phrase','phrasing','placard','placate','placidly','plank','planner','plant','plasma','plaster','plastic',
  'plated','platform','plating','platinum','platonic','platter','platypus','plausible','plausibly','playable',
  'playback','player','playful','playgroup','playhouse','playing','playlist','playmaker','playmate','playoff',
  'playpen','playroom','playset','plaything','playtime','plaza','pleading','pleat','pledge','plentiful','plenty',
  'plethora','plexiglas','pliable','plod','plop','plot','plow','ploy','pluck','plug','plunder','plunging','plural',
  'plus','plutonium','plywood','poach','pod','poem','poet','pogo','pointed','pointer','pointing','pointless','pointy',
  'poise','poison','poker','poking','polar','police','policy','polio','polish','politely','polka','polo','polyester',
  'polygon','polygraph','polymer','poncho','pond','pony','popcorn','pope','poplar','popper','poppy','popsicle',
  'populace','popular','populate','porcupine','pork','porous','porridge','portable','portal','portfolio','porthole',
  'portion','portly','portside','poser','posh','posing','possible','possibly','possum','postage','postal','postbox',
  'postcard','posted','poster','posting','postnasal','posture','postwar','pouch','pounce','pouncing','pound',
  'pouring','pout','powdered','powdering','powdery','power','powwow','pox','praising','prance','prancing','pranker',
  'prankish','prankster','prayer','praying','preacher','preaching','preachy','preamble','precinct','precise',
  'precision','precook','precut','predator','predefine','predict','preface','prefix','preflight','preformed',
  'pregame','pregnancy','pregnant','preheated','prelaunch','prelaw','prelude','premiere','premises','premium',
  'prenatal','preoccupy','preorder','prepaid','prepay','preplan','preppy','preschool','prescribe','preseason',
  'preset','preshow','president','presoak','press','presume','presuming','preteen','pretended','pretender','pretense',
  'pretext','pretty','pretzel','prevail','prevalent','prevent','preview','previous','prewar','prewashed','prideful',
  'pried','primal','primarily','primary','primate','primer','primp','princess','print','prior','prism','prison',
  'prissy','pristine','privacy','private','privatize','prize','proactive','probable','probably','probation','probe',
  'probing','probiotic','problem','procedure','process','proclaim','procreate','procurer','prodigal','prodigy',
  'produce','product','profane','profanity','professed','professor','profile','profound','profusely','progeny',
  'prognosis','program','progress','projector','prologue','prolonged','promenade','prominent','promoter','promotion',
  'prompter','promptly','prone','prong','pronounce','pronto','proofing','proofread','proofs','propeller','properly',
  'property','proponent','proposal','propose','props','prorate','protector','protegee','proton','prototype',
  'protozoan','protract','protrude','proud','provable','proved','proven','provided','provider','providing','province',
  'proving','provoke','provoking','provolone','prowess','prowler','prowling','proximity','proxy','prozac','prude',
  'prudishly','prune','pruning','pry','psychic','public','publisher','pucker','pueblo','pug','pull','pulmonary',
  'pulp','pulsate','pulse','pulverize','puma','pumice','pummel','punch','punctual','punctuate','punctured','pungent',
  'punisher','punk','pupil','puppet','puppy','purchase','pureblood','purebred','purely','pureness','purgatory',
  'purge','purging','purifier','purify','purist','puritan','purity','purple','purplish','purposely','purr','purse',
  'pursuable','pursuant','pursuit','purveyor','pushcart','pushchair','pusher','pushiness','pushing','pushover',
  'pushpin','pushup','pushy','putdown','putt','puzzle','puzzling','pyramid','pyromania','python','quack','quadrant',
  'quail','quaintly','quake','quaking','qualified','qualifier','qualify','quality','qualm','quantum','quarrel',
  'quarry','quartered','quarterly','quarters','quartet','quench','query','quicken','quickly','quickness','quicksand',
  'quickstep','quiet','quill','quilt','quintet','quintuple','quirk','quit','quiver','quizzical','quotable',
  'quotation','quote','rabid','race','racing','racism','rack','racoon','radar','radial','radiance','radiantly',
  'radiated','radiation','radiator','radio','radish','raffle','raft','rage','ragged','raging','ragweed','raider',
  'railcar','railing','railroad','railway','raisin','rake','raking','rally','ramble','rambling','ramp','ramrod',
  'ranch','rancidity','random','ranged','ranger','ranging','ranked','ranking','ransack','ranting','rants','rare',
  'rarity','rascal','rash','rasping','ravage','raven','ravine','raving','ravioli','ravishing','reabsorb','reach',
  'reacquire','reaction','reactive','reactor','reaffirm','ream','reanalyze','reappear','reapply','reappoint',
  'reapprove','rearrange','rearview','reason','reassign','reassure','reattach','reawake','rebalance','rebate','rebel',
  'rebirth','reboot','reborn','rebound','rebuff','rebuild','rebuilt','reburial','rebuttal','recall','recant',
  'recapture','recast','recede','recent','recess','recharger','recipient','recital','recite','reckless','reclaim',
  'recliner','reclining','recluse','reclusive','recognize','recoil','recollect','recolor','reconcile','reconfirm',
  'reconvene','recopy','record','recount','recoup','recovery','recreate','rectal','rectangle','rectified','rectify',
  'recycled','recycler','recycling','reemerge','reenact','reenter','reentry','reexamine','referable','referee',
  'reference','refill','refinance','refined','refinery','refining','refinish','reflected','reflector','reflex',
  'reflux','refocus','refold','reforest','reformat','reformed','reformer','reformist','refract','refrain','refreeze',
  'refresh','refried','refueling','refund','refurbish','refurnish','refusal','refuse','refusing','refutable','refute',
  'regain','regalia','regally','reggae','regime','region','register','registrar','registry','regress','regretful',
  'regroup','regular','regulate','regulator','rehab','reheat','rehire','rehydrate','reimburse','reissue','reiterate',
  'rejoice','rejoicing','rejoin','rekindle','relapse','relapsing','relatable','related','relation','relative','relax',
  'relay','relearn','release','relenting','reliable','reliably','reliance','reliant','relic','relieve','relieving',
  'relight','relish','relive','reload','relocate','relock','reluctant','rely','remake','remark','remarry','rematch',
  'remedial','remedy','remember','reminder','remindful','remission','remix','remnant','remodeler','remold','remorse',
  'remote','removable','removal','removed','remover','removing','rename','renderer','rendering','rendition',
  'renegade','renewable','renewably','renewal','renewed','renounce','renovate','renovator','rentable','rental',
  'rented','renter','reoccupy','reoccur','reopen','reorder','repackage','repacking','repaint','repair','repave',
  'repaying','repayment','repeal','repeated','repeater','repent','rephrase','replace','replay','replica','reply',
  'reporter','repose','repossess','repost','repressed','reprimand','reprint','reprise','reproach','reprocess',
  'reproduce','reprogram','reps','reptile','reptilian','repugnant','repulsion','repulsive','repurpose','reputable',
  'reputably','request','require','requisite','reroute','rerun','resale','resample','rescuer','reseal','research',
  'reselect','reseller','resemble','resend','resent','reset','reshape','reshoot','reshuffle','residence','residency',
  'resident','residual','residue','resigned','resilient','resistant','resisting','resize','resolute','resolved',
  'resonant','resonate','resort','resource','respect','resubmit','result','resume','resupply','resurface','resurrect',
  'retail','retainer','retaining','retake','retaliate','retention','rethink','retinal','retired','retiree','retiring',
  'retold','retool','retorted','retouch','retrace','retract','retrain','retread','retreat','retrial','retrieval',
  'retriever','retry','return','retying','retype','reunion','reunite','reusable','reuse','reveal','reveler','revenge',
  'revenue','reverb','revered','reverence','reverend','reversal','reverse','reversing','reversion','revert',
  'revisable','revise','revision','revisit','revivable','revival','reviver','reviving','revocable','revoke','revolt',
  'revolver','revolving','reward','rewash','rewind','rewire','reword','rework','rewrap','rewrite','rhyme','ribbon',
  'ribcage','rice','riches','richly','richness','rickety','ricotta','riddance','ridden','ride','riding','rifling',
  'rift','rigging','rigid','rigor','rimless','rimmed','rind','rink','rinse','rinsing','riot','ripcord','ripeness',
  'ripening','ripping','ripple','rippling','riptide','rise','rising','risk','risotto','ritalin','ritzy','rival',
  'riverbank','riverbed','riverboat','riverside','riveter','riveting','roamer','roaming','roast','robbing','robe',
  'robin','robotics','robust','rockband','rocker','rocket','rockfish','rockiness','rocking','rocklike','rockslide',
  'rockstar','rocky','rogue','roman','romp','rope','roping','roster','rosy','rotten','rotting','rotunda','roulette',
  'rounding','roundish','roundness','roundup','roundworm','routine','routing','rover','roving','royal','rubbed',
  'rubber','rubbing','rubble','rubdown','ruby','ruckus','rudder','rug','ruined','rule','rumble','rumbling','rummage',
  'rumor','runaround','rundown','runner','running','runny','runt','runway','rupture','rural','ruse','rush','rust',
  'rut','sabbath','sabotage','sacrament','sacred','sacrifice','sadden','saddlebag','saddled','saddling','sadly',
  'sadness','safari','safeguard','safehouse','safely','safeness','saffron','saga','sage','sagging','saggy','said',
  'saint','sake','salad','salami','salaried','salary','saline','salon','saloon','salsa','salt','salutary','salute',
  'salvage','salvaging','salvation','same','sample','sampling','sanction','sanctity','sanctuary','sandal','sandbag',
  'sandbank','sandbar','sandblast','sandbox','sanded','sandfish','sanding','sandlot','sandpaper','sandpit',
  'sandstone','sandstorm','sandworm','sandy','sanitary','sanitizer','sank','santa','sapling','sappiness','sappy',
  'sarcasm','sarcastic','sardine','sash','sasquatch','sassy','satchel','satiable','satin','satirical','satisfied',
  'satisfy','saturate','saturday','sauciness','saucy','sauna','savage','savanna','saved','savings','savior','savor',
  'saxophone','say','scabbed','scabby','scalded','scalding','scale','scaling','scallion','scallop','scalping','scam',
  'scandal','scanner','scanning','scant','scapegoat','scarce','scarcity','scarecrow','scared','scarf','scarily',
  'scariness','scarring','scary','scavenger','scenic','schedule','schematic','scheme','scheming','schilling',
  'schnapps','scholar','science','scientist','scion','scoff','scolding','scone','scoop','scooter','scope','scorch',
  'scorebook','scorecard','scored','scoreless','scorer','scoring','scorn','scorpion','scotch','scoundrel','scoured',
  'scouring','scouting','scouts','scowling','scrabble','scraggly','scrambled','scrambler','scrap','scratch','scrawny',
  'screen','scribble','scribe','scribing','scrimmage','script','scroll','scrooge','scrounger','scrubbed','scrubber',
  'scruffy','scrunch','scrutiny','scuba','scuff','sculptor','sculpture','scurvy','scuttle','secluded','secluding',
  'seclusion','second','secrecy','secret','sectional','sector','secular','securely','security','sedan','sedate',
  'sedation','sedative','sediment','seduce','seducing','segment','seismic','seizing','seldom','selected','selection',
  'selective','selector','self','seltzer','semantic','semester','semicolon','semifinal','seminar','semisoft',
  'semisweet','senate','senator','send','senior','senorita','sensation','sensitive','sensitize','sensually',
  'sensuous','sepia','september','septic','septum','sequel','sequence','sequester','series','sermon','serotonin',
  'serpent','serrated','serve','service','serving','sesame','sessions','setback','setting','settle','settling',
  'setup','sevenfold','seventeen','seventh','seventy','severity','shabby','shack','shaded','shadily','shadiness',
  'shading','shadow','shady','shaft','shakable','shakily','shakiness','shaking','shaky','shale','shallot','shallow',
  'shame','shampoo','shamrock','shank','shanty','shape','shaping','share','sharpener','sharper','sharpie','sharply',
  'sharpness','shawl','sheath','shed','sheep','sheet','shelf','shell','shelter','shelve','shelving','sherry','shield',
  'shifter','shifting','shiftless','shifty','shimmer','shimmy','shindig','shine','shingle','shininess','shining',
  'shiny','ship','shirt','shivering','shock','shone','shoplift','shopper','shopping','shoptalk','shore','shortage',
  'shortcake','shortcut','shorten','shorter','shorthand','shortlist','shortly','shortness','shorts','shortwave',
  'shorty','shout','shove','showbiz','showcase','showdown','shower','showgirl','showing','showman','shown','showoff',
  'showpiece','showplace','showroom','showy','shrank','shrapnel','shredder','shredding','shrewdly','shriek','shrill',
  'shrimp','shrine','shrink','shrivel','shrouded','shrubbery','shrubs','shrug','shrunk','shucking','shudder',
  'shuffle','shuffling','shun','shush','shut','shy','siamese','siberian','sibling','siding','sierra','siesta','sift',
  'sighing','silenced','silencer','silent','silica','silicon','silk','silliness','silly','silo','silt','silver',
  'similarly','simile','simmering','simple','simplify','simply','sincere','sincerity','singer','singing','single',
  'singular','sinister','sinless','sinner','sinuous','sip','siren','sister','sitcom','sitter','sitting','situated',
  'situation','sixfold','sixteen','sixth','sixties','sixtieth','sixtyfold','sizable','sizably','size','sizing',
  'sizzle','sizzling','skater','skating','skedaddle','skeletal','skeleton','skeptic','sketch','skewed','skewer',
  'skid','skied','skier','skies','skiing','skilled','skillet','skillful','skimmed','skimmer','skimming','skimpily',
  'skincare','skinhead','skinless','skinning','skinny','skintight','skipper','skipping','skirmish','skirt','skittle',
  'skydiver','skylight','skyline','skype','skyrocket','skyward','slab','slacked','slacker','slacking','slackness',
  'slacks','slain','slam','slander','slang','slapping','slapstick','slashed','slashing','slate','slather','slaw',
  'sled','sleek','sleep','sleet','sleeve','slept','sliceable','sliced','slicer','slicing','slick','slider',
  'slideshow','sliding','slighted','slighting','slightly','slimness','slimy','slinging','slingshot','slinky','slip',
  'slit','sliver','slobbery','slogan','sloped','sloping','sloppily','sloppy','slot','slouching','slouchy','sludge',
  'slug','slum','slurp','slush','sly','small','smartly','smartness','smasher','smashing','smashup','smell','smelting',
  'smile','smilingly','smirk','smite','smith','smitten','smock','smog','smoked','smokeless','smokiness','smoking',
  'smoky','smolder','smooth','smother','smudge','smudgy','smuggler','smuggling','smugly','smugness','snack','snagged',
  'snaking','snap','snare','snarl','snazzy','sneak','sneer','sneeze','sneezing','snide','sniff','snippet','snipping',
  'snitch','snooper','snooze','snore','snoring','snorkel','snort','snout','snowbird','snowboard','snowbound',
  'snowcap','snowdrift','snowdrop','snowfall','snowfield','snowflake','snowiness','snowless','snowman','snowplow',
  'snowshoe','snowstorm','snowsuit','snowy','snub','snuff','snuggle','snugly','snugness','speak','spearfish',
  'spearhead','spearman','spearmint','species','specimen','specked','speckled','specks','spectacle','spectator',
  'spectrum','speculate','speech','speed','spellbind','speller','spelling','spendable','spender','spending','spent',
  'spew','sphere','spherical','sphinx','spider','spied','spiffy','spill','spilt','spinach','spinal','spindle',
  'spinner','spinning','spinout','spinster','spiny','spiral','spirited','spiritism','spirits','spiritual','splashed',
  'splashing','splashy','splatter','spleen','splendid','splendor','splice','splicing','splinter','splotchy','splurge',
  'spoilage','spoiled','spoiler','spoiling','spoils','spoken','spokesman','sponge','spongy','sponsor','spoof',
  'spookily','spooky','spool','spoon','spore','sporting','sports','sporty','spotless','spotlight','spotted','spotter',
  'spotting','spotty','spousal','spouse','spout','sprain','sprang','sprawl','spray','spree','sprig','spring',
  'sprinkled','sprinkler','sprint','sprite','sprout','spruce','sprung','spry','spud','spur','sputter','spyglass',
  'squabble','squad','squall','squander','squash','squatted','squatter','squatting','squeak','squealer','squealing',
  'squeamish','squeegee','squeeze','squeezing','squid','squiggle','squiggly','squint','squire','squirt','squishier',
  'squishy','stability','stabilize','stable','stack','stadium','staff','stage','staging','stagnant','stagnate',
  'stainable','stained','staining','stainless','stalemate','staleness','stalling','stallion','stamina','stammer',
  'stamp','stand','stank','staple','stapling','starboard','starch','stardom','stardust','starfish','stargazer',
  'staring','stark','starless','starlet','starlight','starlit','starring','starry','starship','starter','starting',
  'startle','startling','startup','starved','starving','stash','state','static','statistic','statue','stature',
  'status','statute','statutory','staunch','stays','steadfast','steadier','steadily','steadying','steam','steed',
  'steep','steerable','steering','steersman','stegosaur','stellar','stem','stench','stencil','step','stereo',
  'sterile','sterility','sterilize','sterling','sternness','sternum','stew','stick','stiffen','stiffly','stiffness',
  'stifle','stifling','stillness','stilt','stimulant','stimulate','stimuli','stimulus','stinger','stingily',
  'stinging','stingray','stingy','stinking','stinky','stipend','stipulate','stir','stitch','stock','stoic','stoke',
  'stole','stomp','stonewall','stoneware','stonework','stoning','stony','stood','stooge','stool','stoop','stoplight',
  'stoppable','stoppage','stopped','stopper','stopping','stopwatch','storable','storage','storeroom','storewide',
  'storm','stout','stove','stowaway','stowing','straddle','straggler','strained','strainer','straining','strangely',
  'stranger','strangle','strategic','strategy','stratus','straw','stray','streak','stream','street','strength',
  'strenuous','strep','stress','stretch','strewn','stricken','strict','stride','strife','strike','striking','strive',
  'striving','strobe','strode','stroller','strongbox','strongly','strongman','struck','structure','strudel',
  'struggle','strum','strung','strut','stubbed','stubble','stubbly','stubborn','stucco','stuck','student','studied',
  'studio','study','stuffed','stuffing','stuffy','stumble','stumbling','stump','stung','stunned','stunner','stunning',
  'stunt','stupor','sturdily','sturdy','styling','stylishly','stylist','stylized','stylus','suave','subarctic',
  'subatomic','subdivide','subdued','subduing','subfloor','subgroup','subheader','subject','sublease','sublet',
  'sublevel','sublime','submarine','submerge','submersed','submitter','subpanel','subpar','subplot','subprime',
  'subscribe','subscript','subsector','subside','subsiding','subsidize','subsidy','subsoil','subsonic','substance',
  'subsystem','subtext','subtitle','subtly','subtotal','subtract','subtype','suburb','subway','subwoofer','subzero',
  'succulent','such','suction','sudden','sudoku','suds','sufferer','suffering','suffice','suffix','suffocate',
  'suffrage','sugar','suggest','suing','suitable','suitably','suitcase','suitor','sulfate','sulfide','sulfite',
  'sulfur','sulk','sullen','sulphate','sulphuric','sultry','superbowl','superglue','superhero','superior','superjet',
  'superman','supermom','supernova','supervise','supper','supplier','supply','support','supremacy','supreme',
  'surcharge','surely','sureness','surface','surfacing','surfboard','surfer','surgery','surgical','surging','surname',
  'surpass','surplus','surprise','surreal','surrender','surrogate','surround','survey','survival','survive',
  'surviving','survivor','sushi','suspect','suspend','suspense','sustained','sustainer','swab','swaddling','swagger',
  'swampland','swan','swapping','swarm','sway','swear','sweat','sweep','swell','swept','swerve','swifter','swiftly',
  'swiftness','swimmable','swimmer','swimming','swimsuit','swimwear','swinger','swinging','swipe','swirl','switch',
  'swivel','swizzle','swooned','swoop','swoosh','swore','sworn','swung','sycamore','sympathy','symphonic','symphony',
  'symptom','synapse','syndrome','synergy','synopses','synopsis','synthesis','synthetic','syrup','system','tabasco',
  'tabby','tableful','tables','tablet','tableware','tabloid','tackiness','tacking','tackle','tackling','tacky','taco',
  'tactful','tactical','tactics','tactile','tactless','tadpole','taekwondo','tag','tainted','take','taking','talcum',
  'talisman','tall','talon','tamale','tameness','tamer','tamper','tank','tanned','tannery','tanning','tantrum',
  'tapeless','tapered','tapering','tapestry','tapioca','tapping','taps','tarantula','target','tarmac','tarnish',
  'tarot','tartar','tartly','tartness','task','tassel','taste','tastiness','tasting','tasty','tattered','tattle',
  'tattling','tattoo','taunt','tavern','thank','that','thaw','theater','theatrics','thee','theft','theme','theology',
  'theorize','thermal','thermos','thesaurus','these','thesis','thespian','thicken','thicket','thickness','thieving',
  'thievish','thigh','thimble','thing','think','thinly','thinner','thinness','thinning','thirstily','thirsting',
  'thirsty','thirteen','thirty','thong','thorn','those','thousand','thrash','thread','threaten','threefold','thrift',
  'thrill','thrive','thriving','throat','throbbing','throng','throttle','throwaway','throwback','thrower','throwing',
  'thud','thumb','thumping','thursday','thus','thwarting','thyself','tiara','tibia','tidal','tidbit','tidiness',
  'tidings','tidy','tiger','tighten','tightly','tightness','tightrope','tightwad','tigress','tile','tiling','till',
  'tilt','timid','timing','timothy','tinderbox','tinfoil','tingle','tingling','tingly','tinker','tinkling','tinsel',
  'tinsmith','tint','tinwork','tiny','tipoff','tipped','tipper','tipping','tiptoeing','tiptop','tiring','tissue',
  'trace','tracing','track','traction','tractor','trade','trading','tradition','traffic','tragedy','trailing',
  'trailside','train','traitor','trance','tranquil','transfer','transform','translate','transpire','transport',
  'transpose','trapdoor','trapeze','trapezoid','trapped','trapper','trapping','traps','trash','travel','traverse',
  'travesty','tray','treachery','treading','treadmill','treason','treat','treble','tree','trekker','tremble',
  'trembling','tremor','trench','trend','trespass','triage','trial','triangle','tribesman','tribunal','tribune',
  'tributary','tribute','triceps','trickery','trickily','tricking','trickle','trickster','tricky','tricolor',
  'tricycle','trident','tried','trifle','trifocals','trillion','trilogy','trimester','trimmer','trimming','trimness',
  'trinity','trio','tripod','tripping','triumph','trivial','trodden','trolling','trombone','trophy','tropical',
  'tropics','trouble','troubling','trough','trousers','trout','trowel','truce','truck','truffle','trump','trunks',
  'trustable','trustee','trustful','trusting','trustless','truth','try','tubby','tubeless','tubular','tucking',
  'tuesday','tug','tuition','tulip','tumble','tumbling','tummy','turban','turbine','turbofan','turbojet','turbulent',
  'turf','turkey','turmoil','turret','turtle','tusk','tutor','tutu','tux','tweak','tweed','tweet','tweezers','twelve',
  'twentieth','twenty','twerp','twice','twiddle','twiddling','twig','twilight','twine','twins','twirl','twistable',
  'twisted','twister','twisting','twisty','twitch','twitter','tycoon','tying','tyke','udder','ultimate','ultimatum',
  'ultra','umbilical','umbrella','umpire','unabashed','unable','unadorned','unadvised','unafraid','unaired',
  'unaligned','unaltered','unarmored','unashamed','unaudited','unawake','unaware','unbaked','unbalance','unbeaten',
  'unbend','unbent','unbiased','unbitten','unblended','unblessed','unblock','unbolted','unbounded','unboxed',
  'unbraided','unbridle','unbroken','unbuckled','unbundle','unburned','unbutton','uncanny','uncapped','uncaring',
  'uncertain','unchain','unchanged','uncharted','uncheck','uncivil','unclad','unclaimed','unclamped','unclasp',
  'uncle','unclip','uncloak','unclog','unclothed','uncoated','uncoiled','uncolored','uncombed','uncommon','uncooked',
  'uncork','uncorrupt','uncounted','uncouple','uncouth','uncover','uncross','uncrown','uncrushed','uncured',
  'uncurious','uncurled','uncut','undamaged','undated','undaunted','undead','undecided','undefined','underage',
  'underarm','undercoat','undercook','undercut','underdog','underdone','underfed','underfeed','underfoot','undergo',
  'undergrad','underhand','underline','underling','undermine','undermost','underpaid','underpass','underpay',
  'underrate','undertake','undertone','undertook','undertow','underuse','underwear','underwent','underwire',
  'undesired','undiluted','undivided','undocked','undoing','undone','undrafted','undress','undrilled','undusted',
  'undying','unearned','unearth','unease','uneasily','uneasy','uneatable','uneaten','unedited','unelected','unending',
  'unengaged','unenvied','unequal','unethical','uneven','unexpired','unexposed','unfailing','unfair','unfasten',
  'unfazed','unfeeling','unfiled','unfilled','unfitted','unfitting','unfixable','unfixed','unflawed','unfocused',
  'unfold','unfounded','unframed','unfreeze','unfrosted','unfrozen','unfunded','unglazed','ungloved','unglue',
  'ungodly','ungraded','ungreased','unguarded','unguided','unhappily','unhappy','unharmed','unhealthy','unheard',
  'unhearing','unheated','unhelpful','unhidden','unhinge','unhitched','unholy','unhook','unicorn','unicycle',
  'unified','unifier','uniformed','uniformly','unify','unimpeded','uninjured','uninstall','uninsured','uninvited',
  'union','uniquely','unisexual','unison','unissued','unit','universal','universe','unjustly','unkempt','unkind',
  'unknotted','unknowing','unknown','unlaced','unlatch','unlawful','unleaded','unlearned','unleash','unless',
  'unleveled','unlighted','unlikable','unlimited','unlined','unlinked','unlisted','unlit','unlivable','unloaded',
  'unloader','unlocked','unlocking','unlovable','unloved','unlovely','unloving','unluckily','unlucky','unmade',
  'unmanaged','unmanned','unmapped','unmarked','unmasked','unmasking','unmatched','unmindful','unmixable','unmixed',
  'unmolded','unmoral','unmovable','unmoved','unmoving','unnamable','unnamed','unnatural','unneeded','unnerve',
  'unnerving','unnoticed','unopened','unopposed','unpack','unpadded','unpaid','unpainted','unpaired','unpaved',
  'unpeeled','unpicked','unpiloted','unpinned','unplanned','unplanted','unpleased','unpledged','unplowed','unplug',
  'unpopular','unproven','unquote','unranked','unrated','unraveled','unreached','unread','unreal','unreeling',
  'unrefined','unrelated','unrented','unrest','unretired','unrevised','unrigged','unripe','unrivaled','unroasted',
  'unrobed','unroll','unruffled','unruly','unrushed','unsaddle','unsafe','unsaid','unsalted','unsaved','unsavory',
  'unscathed','unscented','unscrew','unsealed','unseated','unsecured','unseeing','unseemly','unseen','unselect',
  'unselfish','unsent','unsettled','unshackle','unshaken','unshaved','unshaven','unsheathe','unshipped','unsightly',
  'unsigned','unskilled','unsliced','unsmooth','unsnap','unsocial','unsoiled','unsold','unsolved','unsorted',
  'unspoiled','unspoken','unstable','unstaffed','unstamped','unsteady','unsterile','unstirred','unstitch','unstopped',
  'unstuck','unstuffed','unstylish','unsubtle','unsubtly','unsuited','unsure','unsworn','untagged','untainted',
  'untaken','untamed','untangled','untapped','untaxed','unthawed','unthread','untidy','untie','until','untimed',
  'untimely','untitled','untoasted','untold','untouched','untracked','untrained','untreated','untried','untrimmed',
  'untrue','untruth','unturned','untwist','untying','unusable','unused','unusual','unvalued','unvaried','unvarying',
  'unveiled','unveiling','unvented','unviable','unvisited','unvocal','unwanted','unwarlike','unwary','unwashed',
  'unwatched','unweave','unwed','unwelcome','unwell','unwieldy','unwilling','unwind','unwired','unwitting',
  'unwomanly','unworldly','unworn','unworried','unworthy','unwound','unwoven','unwrapped','unwritten','unzip',
  'upbeat','upchuck','upcoming','upcountry','update','upfront','upgrade','upheaval','upheld','uphill','uphold',
  'uplifted','uplifting','upload','upon','upper','upright','uprising','upriver','uproar','uproot','upscale','upside',
  'upstage','upstairs','upstart','upstate','upstream','upstroke','upswing','uptake','uptight','uptown','upturned',
  'upward','upwind','uranium','urban','urchin','urethane','urgency','urgent','urging','urologist','urology','usable',
  'usage','useable','used','uselessly','user','usher','usual','utensil','utility','utilize','utmost','utopia','utter',
  'vacancy','vacant','vacate','vacation','vagabond','vagrancy','vagrantly','vaguely','vagueness','valiant','valid',
  'valium','valley','valuables','value','vanilla','vanish','vanity','vanquish','vantage','vaporizer','variable',
  'variably','varied','variety','various','varmint','varnish','varsity','varying','vascular','vaseline','vastly',
  'vastness','veal','vegan','veggie','vehicular','velcro','velocity','velvet','vendetta','vending','vendor',
  'veneering','vengeful','venomous','ventricle','venture','venue','venus','verbalize','verbally','verbose','verdict',
  'verify','verse','version','versus','vertebrae','vertical','vertigo','very','vessel','vest','veteran','veto',
  'vexingly','viability','viable','vibes','vice','vicinity','victory','video','viewable','viewer','viewing',
  'viewless','viewpoint','vigorous','village','villain','vindicate','vineyard','vintage','violate','violation',
  'violator','violet','violin','viper','viral','virtual','virtuous','virus','visa','viscosity','viscous','viselike',
  'visible','visibly','vision','visiting','visitor','visor','vista','vitality','vitalize','vitally','vitamins',
  'vivacious','vividly','vividness','vixen','vocalist','vocalize','vocally','vocation','voice','voicing','void',
  'volatile','volley','voltage','volumes','voter','voting','voucher','vowed','vowel','voyage','wackiness','wad',
  'wafer','waffle','waged','wager','wages','waggle','wagon','wake','waking','walk','walmart','walnut','walrus',
  'waltz','wand','wannabe','wanted','wanting','wasabi','washable','washbasin','washboard','washbowl','washcloth',
  'washday','washed','washer','washhouse','washing','washout','washroom','washstand','washtub','wasp','wasting',
  'watch','water','waviness','waving','wavy','whacking','whacky','wham','wharf','wheat','whenever','whiff',
  'whimsical','whinny','whiny','whisking','whoever','whole','whomever','whoopee','whooping','whoops','why','wick',
  'widely','widen','widget','widow','width','wieldable','wielder','wife','wifi','wikipedia','wildcard','wildcat',
  'wilder','wildfire','wildfowl','wildland','wildlife','wildly','wildness','willed','willfully','willing','willow',
  'willpower','wilt','wimp','wince','wincing','wind','wing','winking','winner','winnings','winter','wipe','wired',
  'wireless','wiring','wiry','wisdom','wise','wish','wisplike','wispy','wistful','wizard','wobble','wobbling',
  'wobbly','wok','wolf','wolverine','womanhood','womankind','womanless','womanlike','womanly','womb','woof','wooing',
  'wool','woozy','word','work','worried','worrier','worrisome','worry','worsening','worshiper','worst','wound',
  'woven','wow','wrangle','wrath','wreath','wreckage','wrecker','wrecking','wrench','wriggle','wriggly','wrinkle',
  'wrinkly','wrist','writing','written','wrongdoer','wronged','wrongful','wrongly','wrongness','wrought','xbox',
  'xerox','yahoo','yam','yanking','yapping','yard','yarn','yeah','yearbook','yearling','yearly','yearning','yeast',
  'yelling','yelp','yen','yesterday','yiddish','yield','yin','yippee','yodel','yoga','yogurt','yonder','yoyo','yummy',
  'zap','zealous','zebra','zen','zeppelin','zero','zestfully','zesty','zigzagged','zipfile','zipping','zippy','zips',
  'zit','zodiac','zombie','zone','zoning','zookeeper','zoologist','zoology','zoom'
];

// Entropy, summed across all 4 formats below (an attacker sweeping doesn't
// know which format a given code used, so total search space is the sum of
// every format's keyspace, not just the largest one):
//   3 * (7772^2 * 9000) + 7772^3 = 2,100,367,331,648 ~= 2^40.9
// The previous 62-word/2-digit version totaled 2^20.3 — 62^2*90 (x3
// formats) + 62^3. crypto.randomInt() throughout, not Math.random() (V8's
// xorshift128+ — not a CSPRNG, and its internal state is recoverable from a
// modest number of observed outputs) and not
// crypto.randomBytes(n) % CODE_WORDLIST.length (introduces modulo bias
// whenever the list length isn't a power of two — 7772 isn't, neither was
// the previous 62). crypto.randomInt is uniform over its range by
// construction, no bias correction needed.
function code() {
  const p = () => CODE_WORDLIST[crypto.randomInt(CODE_WORDLIST.length)];
  const nn = () => crypto.randomInt(1000, 10000); // 4 digits, 1000-9999
  // A few different shapes instead of always "word-word-NN" — every
  // auto-generated code looking visually identical made them blur together
  // for anyone juggling a few open rooms at once.
  const formats = [
    () => `${p()}-${p()}-${nn()}`,
    () => `${p()}-${nn()}-${p()}`,
    () => `${nn()}-${p()}-${p()}`,
    () => `${p()}-${p()}-${p()}`,
  ];
  return formats[crypto.randomInt(formats.length)]();
}

setInterval(async () => {
  const now = Date.now();
  if (postgresEnabled) {
    try {
      const changedRooms = await postgresStore.expireDisappearingMessages(now, DELETION_TOMBSTONE_TTL_MS);
      for (const roomCode of changedRooms) {
        evictConversationCache(roomCode);
        publishInboxRoom(roomCode, 'deletion');
        realtimeCoordinator.publish('conversation-invalidated', { roomCode }).catch(() => {});
      }
    } catch (error) { console.error('Disappearing-message sweep failed:', error.message); }
    return;
  }
  for (const [k,r] of rooms) {
    // Anon Link rooms (r.persistent) are meant to be an ongoing channel
    // between two specific people and are deliberately exempt from the
    // usual 24hr/4-day inactivity TTL — they only ever go away via an
    // explicit revoke (/api/revoke-link) or Close & erase. Otherwise the
    // whole point of a "permanent room" (reopen it weeks later, still
    // there) breaks the first time both people go quiet for a few days.
    if (r.persistent || r.msgs.some(isUnacknowledgedPrivacyCaptureEvent)) continue;
    const ttl = r.isNamed ? NAMED_ROOM_TTL : ONE_TIME_ROOM_TTL;
    if (now - r.lastActivity > ttl) { destroyRoom(k); console.log(`Conversation ${logCode(k)} expired`); }
  }
}, ROOM_EXPIRY_SWEEP_MS);

// Server-side enforcement for disappearing-message timers. Previously, the
// countdown (startDeleteTimer/startReceiveDeleteTimer in index.html) only
// ever controlled what each person's own screen showed — nothing told the
// server to actually delete the message when that countdown finished, so
// its ciphertext kept sitting in room.msgs indefinitely (until the
// 100-message cap or the room's own TTL caught up with it), even after
// neither person could see it anymore. That contradicted the Privacy
// Policy's claim that a disappearing message is "delete[d] from the server
// as soon as its timer expires" — this sweep is what makes that true.
//
// The server owns the read timestamp and the duration captured when each
// message was accepted. Expiry therefore survives disconnects and room
// setting changes. Both local countdowns and the PostgreSQL sweep use the
// same policy; deletion tombstones synchronize the result to both peers.
function messageDeleteTimer(room, msg) {
  if (isPrivacyCaptureEvent(msg)) return 0;
  if (Number.isFinite(msg.deleteTimerSeconds)) return Math.max(0, msg.deleteTimerSeconds);
  // Legacy records only inherit the old server rule, never a newer setting.
  return msg.ts >= (room.deleteTimerSetAt || 0) ? Math.max(0, room.deleteTimer || 0) : 0;
}
setInterval(() => {
  const now = Date.now();
  for (const [roomCode, room] of rooms) {
    let changed = false;
    for (const msg of room.msgs) {
      if (msg.type !== 'message' || msg.deleted || isPrivacyCaptureEvent(msg) || !msg.readAt) continue;
      const seconds = messageDeleteTimer(room, msg);
      if (seconds > 0 && now - msg.readAt >= seconds * 1000) {
        deleteRoomMsgContent(room, msg);
        changed = true;
      }
    }
    if (changed) publishInboxRoom(roomCode, 'deletion');
  }
}, 5000);

function res200(res, data) {
  res.writeHead(200, { 'Content-Type':'application/json', 'Cache-Control': res.getHeader('Cache-Control') || 'no-cache' });
  res.end(JSON.stringify(data));
}
function resErr(res, msg, status=400, details={}) {
  res.writeHead(status, { 'Content-Type':'application/json' });
  res.end(JSON.stringify({ error: msg, ...details }));
}
// No body, no Content-Type — used where the response itself must not leak
// which of several outcomes actually happened (see /api/leave).
function res204(res) {
  res.writeHead(204);
  res.end();
}

function validAttachmentId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function attachmentObjectKey(conversationId, attachmentId) {
  const conversationRoute = crypto.createHash('sha256').update(String(conversationId)).digest('hex').slice(0, 32);
  return `encrypted-attachments/v1/${conversationRoute}/${attachmentId}`;
}

function statusMediaObjectKey(accountId, mediaId) {
  const ownerRoute = crypto.createHash('sha256').update(String(accountId)).digest('hex').slice(0, 32);
  return `encrypted-status-media/v1/${ownerRoute}/${mediaId}`;
}

async function sweepAttachmentGarbage() {
  if (!objectStorageEnabled || !postgresEnabled) return;
  const garbage = await postgresStore.listAttachmentGarbage(Date.now(), 100);
  for (const attachment of garbage) {
    try {
      await objectStorage.delete(attachment.objectKey);
      await postgresStore.deleteAttachmentRecord(attachment.id);
    } catch (error) {
      console.error('Encrypted attachment cleanup failed:', error.message);
    }
  }
  if (groupStore) {
    const groupGarbage = await groupStore.listAttachmentGarbage(Date.now(), 100);
    for (const attachment of groupGarbage) {
      try {
        await objectStorage.delete(attachment.objectKey);
        await groupStore.deleteAttachmentRecord(attachment.id);
      } catch (error) {
        console.error('Encrypted group attachment cleanup failed:', error.message);
      }
    }
  }
}

async function deletePrivateGroupAttachments(groupId) {
  if (!objectStorageEnabled || !postgresEnabled || !groupStore) return;
  for (const attachment of await groupStore.listAttachments(groupId)) {
    await objectStorage.delete(attachment.objectKey).catch(error =>
      console.error('Encrypted group attachment deletion failed:', error.message));
  }
}

async function sweepStatusMediaGarbage() {
  if (!objectStorageEnabled || !postgresEnabled) return;
  const garbage = await postgresStore.listStatusMediaGarbage(Date.now(), 100);
  for (const media of garbage) {
    try {
      await objectStorage.delete(media.objectKey);
      await postgresStore.deleteStatusMediaRecord(media.id);
    } catch (error) {
      console.error('Encrypted status media cleanup failed:', error.message);
    }
  }
}

async function migrateInlineAttachmentPayloads() {
  if (!objectStorageEnabled || !postgresEnabled) return;
  let migrated = 0;
  for (;;) {
    const candidates = await postgresStore.listInlinePayloadCandidates(25, INLINE_ATTACHMENT_MIGRATION_MIN_BYTES);
    if (!candidates.length) break;
    let progressed = false;
    for (const candidate of candidates) {
      const id = crypto.randomUUID();
      const objectKey = attachmentObjectKey(candidate.conversationId, id);
      const ciphertext = Buffer.from(candidate.ciphertext, 'utf8');
      try {
        await objectStorage.put(objectKey, ciphertext);
        const changed = await postgresStore.externalizeMessagePayload(candidate, {
          id, objectKey, size:ciphertext.length, createdAt:Date.now(), expiresAt:Number.MAX_SAFE_INTEGER,
        });
        if (!changed) await objectStorage.delete(objectKey).catch(() => {});
        else { migrated++; progressed = true; }
      } catch (error) {
        await objectStorage.delete(objectKey).catch(() => {});
        console.error('Encrypted attachment migration paused:', error.message);
        return;
      }
    }
    if (!progressed || candidates.length < 25) break;
  }
  if (migrated) console.log(`Externalized ${migrated} existing encrypted attachment payload(s) to object storage.`);
}

function computeETag(buf) {
  return '"' + crypto.createHash('sha1').update(buf).digest('hex') + '"';
}

// The HTML shell (index.html, install.html, and the SPA catch-all below that
// serves index.html's content for any unrecognized path like /join/<code>)
// is the one thing here that needs revalidation. The delivered index names
// immutable, content-hashed app assets, so a stale shell would keep pointing
// at a stale app version even though those assets themselves are safe to cache
// for a year. With no explicit caching headers at all, a browser is permitted
// to apply heuristic caching
// (RFC 9111 §4.2.2) to a plain navigation (a bookmark, history, back/
// forward) even though a manual reload wouldn't hit that path — no-cache
// (not no-store) forces revalidation with the server before ever reusing a
// cached copy, without losing the copy entirely, so a 304 stays cheap. The
// ETag below is what makes that revalidation actually cost a 304 instead of
// a full refetch.
function sendHtmlShell(req, res, data) {
  const etag = computeETag(data);
  const cacheControl = res.getHeader('Cache-Control') || 'no-cache';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { 'Cache-Control': cacheControl, 'ETag': etag });
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': cacheControl, 'ETag': etag });
  res.end(data);
}

function serveStatic(req, res) {
  if (seo.handle(req, res)) return;
  let url = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  const shellAsset = clientShell.assets.get(url);
  if (shellAsset) {
    res.writeHead(200, {
      'Content-Type':shellAsset.contentType,
      'Content-Length':shellAsset.body.length,
      'Cache-Control':'public, max-age=31536000, immutable',
      'ETag':computeETag(shellAsset.body),
    });
    res.end(shellAsset.body);
    return;
  }
  // Explicit route, ahead of the SPA catch-all below — without this, a
  // request for /robots.txt falls through to the readFile-miss branch and
  // silently gets served index.html instead (wrong content, wrong
  // Content-Type). No sitemap.xml yet — not worth it until there's more
  // than one real page.
  if (url === '/robots.txt') {
    const body = 'User-agent: *\nAllow: /\n';
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  // Extension-less route for the install page — without this, a request for
  // "/install" (no ".html") misses the readFile below, falls through to the
  // SPA catch-all, and silently serves the main app instead of install.html.
  if (url === '/install') url = '/install.html';
  if (url === '/admin') url = '/admin.html';
  if (url === '/app' || url === '/app/' || url === '/get-app' || url === '/get-app/') url = '/get-app.html';
  if (!url.startsWith('/') || url.includes('..')) { res.writeHead(403); res.end(); return; }
  // PDF.js is loaded lazily only when somebody selects a PDF. Keeping the
  // two pinned, audited files behind same-origin URLs avoids a third-party
  // CDN seeing when a user previews a document and keeps the normal app
  // launch free of the renderer's download cost.
  const vendorFile = url === '/vendor/pdf.min.mjs'
    ? path.join(__dirname, '../node_modules/pdfjs-dist/legacy/build/pdf.min.mjs')
    : (url === '/vendor/pdf.worker.min.mjs'
        ? path.join(__dirname, '../node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs')
        : null);
  const pdfAsset = /^\/vendor\/pdf\/(cmaps|standard_fonts|wasm)\/([A-Za-z0-9_.-]+\.(?:bcmap|pfb|ttf|wasm|js))$/.exec(url);
  const pdfAssetFile = pdfAsset ? path.join(__dirname, '../node_modules/pdfjs-dist', pdfAsset[1], pdfAsset[2]) : null;
  fs.readFile(pdfAssetFile || vendorFile || path.join(__dirname,'../client',url), (err,data) => {
    if (err) {
      if (vendorFile || pdfAssetFile) { res.writeHead(404); res.end(); return; }
      if (!seo.isAppShellRoute(req.url.split('?')[0])) { seo.sendNotFound(req, res); return; }
      sendHtmlShell(req, res, clientShell.html);
      return;
    }
    if (url === '/index.html') {
      sendHtmlShell(req, res, clientShell.html);
      return;
    }
    if (url === '/install.html') {
      sendHtmlShell(req, res, data);
      return;
    }
    const t={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.ico':'image/x-icon','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.svg':'image/svg+xml','.webp':'image/webp','.mp4':'video/mp4','.wasm':'application/wasm','.bcmap':'application/octet-stream','.pfb':'application/octet-stream','.ttf':'font/ttf'};
    // Explicit Content-Length (rather than letting Node fall back to
    // chunked transfer-encoding on HTTP/1.1) matters specifically for
    // og:image — link-preview crawlers (WhatsApp's included) are known to
    // silently drop an image asset served without one, even though a
    // normal browser or curl handles chunked fine.
    const contentType = url === '/.well-known/apple-app-site-association'
      ? 'application/json'
      : (t[path.extname(url)] || 'text/plain');
    const staticHeaders = {'Content-Type':contentType,'Content-Length':Buffer.byteLength(data)};
    if (/^\/portrait-samples\/[a-z0-9-]+\.v[1-9][0-9]*\.webp$/.test(url)) staticHeaders['Cache-Control'] = 'public, max-age=31536000, immutable';
    if (url === '/.well-known/apple-app-site-association') {
      // Apple normally fetches this through its own CDN. Do not encourage an
      // additional stale origin copy after paths (such as Private Numbers)
      // are added to the Universal Link contract.
      staticHeaders['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    }
    res.writeHead(200, staticHeaders); res.end(data);
  });
}

// Per-endpoint request body caps. /api/send is the one legitimate exception
// — MAX_MESSAGE_CONTENT_BYTES above (48MB) covers the encrypted object that
// is uploaded directly to private storage. /api/send carries only its opaque
// attachment reference, so its request cap does not need to grow with files.
//
// Profile updates are the other bounded exception: the client converts a
// selected photo to a small JPEG data URI before upload. Its validator caps
// decoded image data at 128 KiB, so 192 KiB leaves room for base64 expansion,
// authentication fields and JSON without granting a general large-body cap.
//
// Every remaining endpoint here only ever carries a few hundred bytes of JSON —
// a code, a token, a name, a msgId, at most a PushSubscription. Measured a
// realistic PushSubscription body (real FCM endpoint shape, real-length
// p256dh/auth keys) at ~455 bytes, and a padded worst-case within
// validatePushSubscription's own 255-char field caps at ~1067 bytes — both
// comfortably under the shared 8KB default, so push-subscribe doesn't get
// its own larger allowance. Giving every one of these endpoints the same
// 20MB ceiling /api/send needs was the actual bug: message-COUNT limits
// don't stop a flood of requests to a small endpoint from each individually
// buffering up to that ceiling before any handler or auth check ever runs.
const BODY_LIMIT_SEND = 20 * 1024 * 1024;
const BODY_LIMIT_PROFILE = 384 * 1024;
const BODY_LIMIT_GROUP_PROFILE = 700 * 1024;
// Prepared portrait JPEGs are bounded to 6 MiB decoded (8 MiB base64).
const BODY_LIMIT_DAILY_LOOK = 8 * 1024 * 1024 + 64 * 1024;
const BODY_LIMIT_STATUS = 8 * 1024 * 1024;
const BODY_LIMIT_ADMIN_ANNOUNCEMENT = 12 * 1024 * 1024;
const BODY_LIMIT_DEFAULT = 8 * 1024;
const ACCOUNT_BUNDLE_MAX_BYTES = 8 * 1024 * 1024;
const BODY_LIMIT_ACCOUNT_BUNDLE_AUTHENTICATED = ACCOUNT_BUNDLE_MAX_BYTES + 256 * 1024;
function bodyLimitFor(pathname, req) {
  if (pathname === '/api/vaisha/chat' || pathname === '/api/vaisha/transcribe') {
    const id=String(req?.headers?.['x-vaultlix-account'] || ''), token=String(req?.headers?.['x-vaultlix-session'] || '');
    return validAccountId(id) && authenticateAccountSession(id,token) ? 8 * 1024 * 1024 : 128 * 1024;
  }
  if (pathname === '/api/vaisha/video/start') return 64 * 1024;
  if (pathname === '/api/vaisha/voice/memory/summarize') return 64 * 1024;
  if (pathname === '/api/vaisha/voice/start') return 128 * 1024;
  if (pathname === '/api/account/sync' || pathname === '/api/account/recovery-code') {
    const accountId = String(req?.headers?.['x-vaultlix-account'] || '');
    const sessionToken = String(req?.headers?.['x-vaultlix-session'] || '');
    // Only a session that is already valid may raise the buffering ceiling.
    // Random internet traffic and expired credentials keep the original
    // 1.1 MB cap, preserving the endpoint's pre-auth memory bound.
    if (validAccountId(accountId) && authenticateAccountSession(accountId, sessionToken)) {
      return BODY_LIMIT_ACCOUNT_BUNDLE_AUTHENTICATED;
    }
    return 1100 * 1024;
  }
  if (pathname === '/api/account/register') return 1100 * 1024;
  if (pathname === '/api/account/profile') return BODY_LIMIT_PROFILE;
  if (pathname === '/api/groups/profile-image' || pathname === '/api/groups/rekey' || pathname === '/api/groups/add-members') return BODY_LIMIT_GROUP_PROFILE;
  if (pathname === '/api/inbox/sync') return 16 * 1024;
  if (pathname === '/api/account/daily-look') return BODY_LIMIT_DAILY_LOOK;
  if (pathname === '/api/account/avatar-suggest') return 1300 * 1024;
  if (pathname === '/api/status/publish') return BODY_LIMIT_STATUS;
  if (pathname === '/api/admin/announcements') {
    const authorization=String(req?.headers?.authorization || '');
    const key=authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const supplied=Buffer.from(key),expected=Buffer.from(ADMIN_KEY);
    const authenticated=ADMIN_KEY && supplied.length===expected.length && crypto.timingSafeEqual(supplied,expected);
    return authenticated ? BODY_LIMIT_ADMIN_ANNOUNCEMENT : BODY_LIMIT_DEFAULT;
  }
  return pathname === '/api/send' ? BODY_LIMIT_SEND : BODY_LIMIT_DEFAULT;
}

// Migrated from valuted.in to vaultlix.com. Both domains need to stay
// attached to this same Railway service (don't remove valuted.in from
// Railway's domain settings) — the redirect below only fires if a request
// for the old domain actually reaches this process.
const OLD_DOMAINS = new Set(['valuted.in', 'www.valuted.in']);
const NEW_DOMAIN = 'vaultlix.com';

// Applied to every single response — static, API, redirect, error alike —
// by setting them before any of this request's other handling runs.
// res.setHeader() here is what makes that possible: Node merges these into
// whatever headers object a later res.writeHead() call passes, rather than
// one replacing the other, so no individual response path (serveStatic,
// res200/resErr/res204, the redirects below) has to remember to add them
// itself. script-src/default-src are deliberately NOT in this set — the
// client is one large inline <script> with inline onclick handlers
// throughout, and a real CSP would break the entire app; de-inlining is a
// separate task. frame-ancestors doesn't touch script execution, so it's
// the one CSP directive in scope here.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  // camera/microphone MUST stay (self), not () — () disables getUserMedia
  // entirely and breaks every call. geolocation/payment/usb are denied
  // outright since nothing in this app uses them.
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()',
};

const srv = http.createServer((req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const host = (req.headers.host || '').toLowerCase();

  // Send anyone still landing on the old domain — an old bookmark, a
  // previously-shared room link, a home-screen shortcut installed before the
  // move — straight to the new one, already over https, in a single hop.
  // This has to run before the http-to-https upgrade below; otherwise an
  // old-domain http:// request would upgrade to old-domain https:// first
  // and only reach the new domain on a second round trip.
  if (OLD_DOMAINS.has(host)) {
    res.writeHead(301, { Location: `https://${NEW_DOMAIN}${req.url}` });
    res.end();
    return;
  }

  // Railway's edge terminates TLS and forwards decrypted traffic to this
  // process, setting x-forwarded-proto so we can tell which scheme the
  // visitor actually used. Force the upgrade here, and send HSTS once we
  // know a request came in over https so browsers remember to use https for
  // this host next time, even if someone lands on an old http:// link.
  const proto = req.headers['x-forwarded-proto'];
  if (proto === 'http') {
    // Location is built from the fixed canonical domain, not req.headers.host
    // — host is attacker-controlled if an arbitrary Host header ever reaches
    // this service, which would otherwise let it be reflected straight into
    // a redirect target. Same NEW_DOMAIN constant as the old-domain redirect
    // above, so the two can't end up disagreeing on what "canonical" means.
    res.writeHead(301, { Location: `https://${NEW_DOMAIN}${req.url}` });
    res.end();
    return;
  }
  if (proto === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/install' || u.pathname === '/install.html') {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  }
  if (u.pathname === '/admin' || u.pathname === '/admin.html' || u.pathname === '/admin.js' || u.pathname === '/admin.css') {
    // The announcement composer renders a selected image through a local
    // data URL before it is submitted. Keep every remote image blocked while
    // allowing that in-memory preview alongside same-origin admin assets.
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
  }
  if (!u.pathname.startsWith('/api/')) { serveStatic(req,res); return; }
  // Message polls, attachment URLs, account bundles and even error bodies
  // must never become reusable browser/WebView or intermediary cache entries.
  // Individual sensitive endpoints also set this today; applying it at the
  // API boundary closes omissions in present and future routes.
  res.setHeader('Cache-Control', 'no-store');
  // Per-endpoint body cap, not one blanket ceiling — /api/send legitimately
  // carries large attachments (see BODY_LIMIT_SEND below), but giving every
  // other endpoint here that same allowance turned each of them into an
  // independent multi-megabyte memory sink: a flood of tiny-looking requests
  // to e.g. /api/leave or /api/poll could each buffer up to the ceiling
  // before any handler or auth check ever ran, regardless of how small that
  // endpoint's real payload actually is.
  //
  // Enforced DURING accumulation (checked after every chunk, not once after
  // 'end') — checking only at the end is meaningless, since by then the
  // oversized data has already been fully buffered into memory regardless.
  // Chunks are collected into an array and Buffer.concat'd once at the end,
  // rather than the previous `body += d`, which silently coerced every
  // incoming Buffer to a string on each chunk (repeated string
  // reallocation, and `.length` on the result is UTF-16 code units, not the
  // byte count actually received — chunk.length on the raw Buffer is what
  // the cap below actually measures).
  const bodyLimit = bodyLimitFor(u.pathname, req);
  const chunks = [];
  let received = 0;
  let bodyTooLarge = false;
  req.on('data', chunk => {
    if (bodyTooLarge) return;
    received += chunk.length;
    if (received > bodyLimit) {
      bodyTooLarge = true;
      try { resErr(res, 'Request body too large.', 413); } catch(e) {}
      req.destroy(); // stop reading — do not keep buffering past the cap
      return;
    }
    chunks.push(chunk);
  });
  req.on('end',()=>{
    if (bodyTooLarge) return;
    let d={};
    try { if (chunks.length) d = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch{}
    // api() is async now (password hashing awaits scrypt) but still responds
    // entirely through the res object rather than a return value, so this
    // stays fire-and-forget — just needs a catch so a thrown error (a
    // malformed password field, scrypt failing, etc.) can't crash the
    // process or hang the request with no response ever sent.
    dispatchApi(u.pathname, req.method, d, u.searchParams, res, clientIp(req), req.headers).catch(err => {
      console.error('API error:', err.message);
      try { resErr(res, 'Internal error.', 500); } catch(e) {}
    });
  });
});

function deferredResponse(res) {
  const originalWriteHead = res.writeHead.bind(res);
  const originalEnd = res.end.bind(res);
  let head = null;
  let ending = null;
  res.writeHead = (...args) => { head = args; return res; };
  res.end = (...args) => { ending = args; return res; };
  return {
    status:() => Number(head?.[0] || 200),
    restore() { res.writeHead = originalWriteHead; res.end = originalEnd; },
    flush() {
      this.restore();
      if (head) originalWriteHead(...head);
      originalEnd(...(ending || []));
    },
  };
}

async function dispatchApi(path, method, d, p, res, ip, headers) {
  const roomCode = typeof d.code === 'string' ? d.code.toLowerCase().trim() : '';
  if (!postgresEnabled || !roomCode || path === '/api/create') {
    return api(path, method, d, p, res, ip, headers);
  }
  d.code = roomCode;
  const mutationPaths = new Set([
    '/api/join', '/api/send', '/api/edit-message', '/api/push-subscribe', '/api/push-unsubscribe',
    '/api/native-push-subscribe', '/api/voip-subscribe', '/api/react',
    '/api/delete-message', '/api/view-once-opened', '/api/set-timer',
    '/api/clear-chat', '/api/mark-delivered', '/api/read', '/api/leave',
    '/api/close', '/api/make-persistent', '/api/revoke-link', '/api/poll',
    '/api/notification-privacy', '/api/member-name',
  ]);
  if (!mutationPaths.has(path)) {
    await ensureConversationLoaded(roomCode);
    return api(path, method, d, p, res, ip, headers);
  }
  const deferred = deferredResponse(res);
  try {
    await postgresStore.withConversationLock(roomCode, async client => {
      const room = await ensureConversationLoaded(roomCode, { force:true, client });
      if (room) room.dbClient = client;
      await api(path, method, d, p, res, ip, headers, client);
      if (deferred.status() < 400) {
        const current = rooms.get(roomCode);
        if (current) {
          delete current.dbClient;
          await postgresStore.saveConversation(roomCode, current, client);
        } else if (room) {
          await postgresStore.deleteConversation(roomCode, client);
        }
      } else {
        // Discard any partial in-memory edits made before a validation
        // response. PostgreSQL was not changed, so the next request can
        // reconstruct the authoritative state instead of observing a dirty
        // replica-local cache entry (or its transaction client reference).
        evictConversationCache(roomCode);
      }
    });
    deferred.flush();
    realtimeCoordinator.publish('conversation-invalidated', { roomCode }).catch(() => {});
  } catch (error) {
    evictConversationCache(roomCode);
    deferred.restore();
    throw error;
  }
}

async function api(path, method, d, p, res, ip, headers, transactionClient = null) {
  if (path.startsWith('/api/vaisha/video/')) return nexaVideo.handle({path,method,data:d,res,ip});
  if (path === '/api/vaisha/voice/memory/summarize') return handleVaishaVoiceMemory({data:d,res,ip,method});
  if (path === '/api/vaisha/voice/access' || path === '/api/vaisha/voice/redeem') return handleVaishaVoiceAccess({path,method,data:d,res,ip});
  if (path === '/api/vaisha/transcribe') return handleVaishaDictation({method,data:d,res,ip});
  if (path === '/api/vaisha/voice/start' || path === '/api/vaisha/voice/end') return handleVaishaVoice({path,method,data:d,res,ip});
  if (path === '/api/vaisha/chat' || path === '/api/vaisha/status') {
    return handleVaisha({ path, method, data:d, res, ip });
  }
  if (path === '/api/announcement-thumbnail' && method === 'GET') {
    const id = String(p.get('id') || '');
    const expiresAt = Number(p.get('exp'));
    if (!objectStorageEnabled || !validAnnouncementThumbnailRequest(id, expiresAt, p.get('sig'))) {
      res.writeHead(404); res.end(); return;
    }
    try {
      const object = await objectStorage.open(announcementThumbnailKey(id));
      const size = Number(object.ContentLength || 0);
      const body = object.Body;
      if (!Number.isSafeInteger(size) || size < 1 || size > 700 * 1024 || !body || typeof body.pipe !== 'function') {
        body?.destroy?.(); res.writeHead(404); res.end(); return;
      }
      res.writeHead(200, {
        'Content-Type':'image/png',
        'Content-Length':String(size),
        'Cache-Control':`public, max-age=${Math.max(0, Math.min(86400, Math.floor((expiresAt - Date.now()) / 1000)))}`,
      });
      body.once('error', () => res.destroy());
      res.once('close', () => body.destroy?.());
      body.pipe(res);
      return;
    } catch (_) {
      if (!res.headersSent) { res.writeHead(404); res.end(); }
      else res.destroy();
      return;
    }
  }

  if (path === '/api/account/updates' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Sign in again to load Vaultlix updates.', 401);
    if (!postgresEnabled) return res200(res, { updates:[] });
    const platform = ['ios','android','web'].includes(d.platform) ? d.platform : 'web';
    const records = await postgresStore.listRecentAdminAnnouncements({
      accountId:d.accountId, platform, isTestAccount:account.isTestAccount === true, now:Date.now(), limit:10,
    });
    const updates = await Promise.all(records.map(async record => ({
      id:record.id, title:record.title, body:record.body,
      mediaType:record.mediaType, viewOnce:record.viewOnce,
      ctaLabel:record.ctaLabel, ctaAction:record.ctaAction,
      sentAt:record.sentAt, expiresAt:record.expiresAt,
      mediaUrl:record.mediaObjectKey && objectStorageEnabled
        ? await objectStorage.createDownloadUrl(record.mediaObjectKey).catch(() => '') : '',
      thumbnailUrl:record.thumbnailObjectKey && objectStorageEnabled
        ? await objectStorage.createDownloadUrl(record.thumbnailObjectKey).catch(() => '') : '',
    })));
    res.setHeader('Cache-Control','no-store');
    return res200(res, { updates });
  }

  if (path === '/api/account/updates/view' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Sign in again to open this Vaultlix update.', 401);
    if (!/^[a-f0-9-]{36}$/i.test(String(d.updateId || ''))) return resErr(res, 'Update unavailable.', 400);
    if (postgresEnabled) await postgresStore.markAdminAnnouncementViewed(String(d.updateId), d.accountId);
    return res200(res, { ok:true });
  }

  // A moderator restriction covers existing sessions and room bearer tokens,
  // not only new friend requests.
  if (validAccountId(d.accountId) &&
      typeof d.sessionToken === 'string' &&
      await safetyStore.isSuspended(d.accountId, transactionClient)) {
    return resErr(res, 'This account has been suspended.', 403);
  }
  if (typeof d.code === 'string' && typeof d.token === 'string' &&
      await safetyStore.isRevokedRoomMember(d.code.toLowerCase().trim(), conversationTokenHash(d.token), transactionClient)) {
    return resErr(res, 'This conversation is unavailable.', 403);
  }

  if ((path === '/api/report' || path === '/api/connections/block') && method === 'POST') {
    if (await rateLimited(`safety-report:${ip}`, 20, 60 * 60 * 1000)) return resErr(res, 'Too many safety requests — try again later.', 429);
    const room = await ensureConversationLoaded(d.code);
    const member = room && typeof d.token === 'string' ? room.members.get(d.token) : null;
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!room || !member || !account) return resErr(res, 'Sign in and reopen this conversation to continue.', 403);
    const relationship = (account.connectionRequests || []).find(r => {
      const code = String(r.inviteUrl || '').match(/^https:\/\/vaultlix\.com\/join\/([a-z0-9-]+)/i)?.[1];
      const slot = r.recipientAccountId === d.accountId ? 1 : r.senderAccountId === d.accountId ? 2 : 0;
      return r.status === 'accepted' && code === d.code && slot === member.slot;
    });
    if (!relationship) return resErr(res, 'Conversation does not belong to this account.', 403);
    const peerAccountId = relationship.senderAccountId === d.accountId ? relationship.recipientAccountId : relationship.senderAccountId;
    if (path === '/api/connections/block') {
      // Blocking always alerts the safety queue. A preceding Report and block
      // request supplies its report ID so one user action creates one case.
      const previousReport = await safetyStore.get(d.reportId);
      const report = previousReport && previousReport.reporterAccountId === d.accountId &&
        previousReport.reportedAccountId === peerAccountId && previousReport.roomCode === d.code
        ? previousReport
        : await safetyStore.add({reason:'other',details:'Participant blocked; review for abuse.',messages:[],
          reporterAccountId:d.accountId,reportedAccountId:peerAccountId,roomCode:d.code});
      await safetyStore.block(d.accountId, peerAccountId);
      // Persist the account-level block before closing any room. New requests
      // in either direction are denied, including after sign-in on a new device.
      if (postgresEnabled) await postgresStore.withConversationLock(d.code, async client => {
        await postgresStore.deleteConversation(d.code, client);
      });
      destroyRoom(d.code, postgresEnabled);
      return res200(res, {ok:true,reportId:report.id});
    }
    const reasons = new Set(['spam','harassment','threats','sexual','illegal','other']);
    if (!reasons.has(d.reason)) return resErr(res, 'Choose a valid report reason.', 400);
    const details = typeof d.details === 'string' ? d.details.trim().slice(0, 500) : '';
    const messages = d.includeMessages === true && Array.isArray(d.messages) ? d.messages.slice(-5).map(msg => ({
      content: typeof msg.content === 'string' ? msg.content.slice(0, 500) : '',
      isReporter: !!msg.isMe, ts: Number.isFinite(msg.ts) ? msg.ts : Date.now(),
    })).filter(msg => msg.content) : [];
    const report = await safetyStore.add({reason:d.reason,details,messages,
      reporterAccountId:d.accountId,reportedAccountId:peerAccountId,roomCode:d.code});
    res.setHeader('Cache-Control','no-store');
    return res200(res, {ok:true,reportId:report.id});
  }

  // Native Android can acknowledge an answer before its call-only WebView and
  // encrypted signalling socket have finished their cold start. This stops
  // the caller's ringing timeout immediately; the actual SDP and media setup
  // still begins only after the E2E call-accept arrives below.
  if (path === '/api/native-call/answer' && method === 'POST') {
    if (await rateLimited(`native-call-answer:${ip}`, 30, 60 * 1000)) return resErr(res, 'Too many call actions.', 429);
    const callId = typeof d.callId === 'string' ? d.callId.trim() : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId)) {
      return resErr(res, 'Invalid call action.', 400);
    }

    let matchedRoom = null;
    let matchedRoomCode = '';
    for (const [candidateCode, room] of rooms) {
      if (room.nativeCallId === callId) { matchedRoom = room; matchedRoomCode = candidateCode; break; }
    }
    const sharedCall = await realtimeCoordinator.getCallStateById(callId);
    if (!matchedRoom && sharedCall?.roomCode) {
      matchedRoomCode = sharedCall.roomCode;
      matchedRoom = await ensureConversationLoaded(sharedCall.roomCode);
      if (matchedRoom) {
        matchedRoom.nativeCallId = callId;
        matchedRoom.nativeCalleeToken = sharedCall.calleeTokenHash || null;
        matchedRoom.nativeInviteId = sharedCall.inviteId || null;
        matchedRoom.ringingUntil = Number(sharedCall.ringingUntil || 0);
      }
    }
    if (!matchedRoom) return res200(res, { ok: true });
    if (await safetyStore.isRevokedRoomMember(matchedRoomCode,
      conversationTokenHash(matchedRoom.nativeCalleeToken || sharedCall?.calleeTokenHash))) {
      return resErr(res, 'This call is unavailable.', 403);
    }

    const wasRinging = matchedRoom.ringingUntil && matchedRoom.ringingUntil > Date.now();
    if (wasRinging) {
      analytics.callsAnswered = (analytics.callsAnswered || 0) + 1;
      trackAggregate('callsAnswered');
    }
    matchedRoom.ringingUntil = 0;
    matchedRoom.activeCall = true;
    matchedRoom.lastActivity = Date.now();
    await realtimeCoordinator.setCallState(matchedRoomCode, {
      ...(sharedCall || {}), callId, status:'active', ringingUntil:0,
    }).catch(() => {});

    const calleeToken = matchedRoom.nativeCalleeToken;
    for (const [memberToken] of matchedRoom.members) {
      if (sameConversationToken(memberToken, calleeToken)) continue;
      await deliverSignalToMember(memberToken, { type:'native-call-answering' }, { allOwners:true });
      break;
    }
    return res200(res, { ok: true });
  }

  // Native Android can reject an incoming call before its WebView/signalling
  // socket has opened. The random server-issued call ID is a short-lived
  // capability scoped to the one currently ringing call; no room code,
  // membership token or E2E material is exposed to this endpoint.
  if (path === '/api/native-call/decline' && method === 'POST') {
    if (await rateLimited(`native-call-decline:${ip}`, 30, 60 * 1000)) return resErr(res, 'Too many call actions.', 429);
    const callId = typeof d.callId === 'string' ? d.callId.trim() : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId)) {
      return resErr(res, 'Invalid call action.', 400);
    }

    let matchedRoom = null;
    let matchedRoomCode = '';
    for (const [candidateCode, room] of rooms) {
      if (room.nativeCallId === callId) { matchedRoom = room; matchedRoomCode = candidateCode; break; }
    }
    const sharedCall = await realtimeCoordinator.getCallStateById(callId);
    if (!matchedRoom && sharedCall?.roomCode) {
      matchedRoomCode = sharedCall.roomCode;
      matchedRoom = await ensureConversationLoaded(matchedRoomCode);
      if (matchedRoom) {
        matchedRoom.nativeCallId = callId;
        matchedRoom.nativeCalleeToken = sharedCall.calleeTokenHash || null;
        matchedRoom.nativeInviteId = sharedCall.inviteId || null;
        matchedRoom.ringingUntil = Number(sharedCall.ringingUntil || 0);
      }
    }
    // Deliberately return the same result for an expired/already-declined ID:
    // native retries stay idempotent and this is not a call-ID oracle.
    if (!matchedRoom) return res200(res, { ok: true });
    if (await safetyStore.isRevokedRoomMember(matchedRoomCode,
      conversationTokenHash(matchedRoom.nativeCalleeToken || sharedCall?.calleeTokenHash))) {
      return resErr(res, 'This call is unavailable.', 403);
    }

    const calleeToken = matchedRoom.nativeCalleeToken;
    const callee = matchedRoom.members.get(calleeToken);
    // Existing native builds use this endpoint both for an explicit Decline
    // tap and when a second call reaches a device that is already connected
    // elsewhere. Detect the latter from the device's registered native push
    // token so Android callers get an accurate busy result immediately,
    // without requiring an iOS binary change during App Review.
    const requestedOutcome = d.outcome === 'busy' ? 'busy' : 'declined';
    const callOutcome = requestedOutcome === 'busy' || memberHasAnotherActiveCall(callee, matchedRoomCode)
      ? 'busy' : 'declined';
    const terminalInviteId = matchedRoom.nativeInviteId;
    const nativeCallId = matchedRoom.nativeCallId;
    const now = Date.now();
    markInviteTerminated(matchedRoom, terminalInviteId, now);
    if (terminalInviteId) {
      matchedRoom.callTerminal = {
        inviteId:terminalInviteId, endedByToken:calleeToken, endedAt:now, callOutcome,
      };
    }
    matchedRoom.ringingUntil = 0;
    matchedRoom.activeCall = false;
    matchedRoom.nativeCallId = null;
    matchedRoom.nativeCalleeToken = null;
    matchedRoom.lastActivity = Date.now();
    await realtimeCoordinator.setCallState(matchedRoomCode, {
      ...(sharedCall || {}), callId, inviteId:terminalInviteId,
      status:'terminal', outcome:callOutcome, endedAt:now, ringingUntil:0,
      endedByTokenHash:conversationTokenHash(calleeToken),
    }, 120).catch(() => {});

    // This control frame contains no message/call content. It is delivered
    // only over the already authenticated socket belonging to the other
    // member of this 1:1 vault. The browser accepts it only while it is the
    // outgoing caller, then stops its local ringtone immediately.
    for (const [memberToken] of matchedRoom.members) {
      if (sameConversationToken(memberToken, calleeToken)) continue;
      // Deliver to both owners when both exist. A stale native incoming-call
      // socket must not prevent the foreground WebView that placed this
      // outgoing call from receiving the terminal state.
      await deliverSignalToMember(memberToken, {
        type:callOutcome === 'busy' ? 'native-call-busy' : 'native-call-declined',
      }, { allOwners:true });
      if (matchedRoom.callTerminal) {
        await deliverSignalToMember(memberToken, {
          type:'call-terminal', inviteId:matchedRoom.callTerminal.inviteId,
          endedAt:matchedRoom.callTerminal.endedAt,
          callOutcome:matchedRoom.callTerminal.callOutcome || 'ended',
        }, { allOwners:true });
      }
      const caller = matchedRoom.members.get(memberToken);
      if (caller?.fcmToken) {
        sendFcmNotification(caller, JSON.stringify({
          isCallEnd:true, missedCall:false, callOutcome,
          callId:nativeCallId || '', inviteId:terminalInviteId || '', code:matchedRoomCode,
        }), 30).catch(() => {});
      }
      break;
    }
    return res200(res, { ok: true });
  }

  // The public Vaultlix Private Number is deliberately
  // separate from the random internal accountId. Vault data is an AES-GCM
  // ciphertext produced on the device. The server
  // can authenticate, replace and return that blob, but cannot list its
  // vaults, codenames, room tokens or E2E private keys.
  if (path === '/api/account/private-number' && method === 'POST') {
    const generationKey = `private-number:${ip}`;
    if (await rateLimited(generationKey, 20, 60 * 60 * 1000)) return resErr(res, 'Too many number requests — try again later.', 429);
    res.setHeader('Cache-Control', 'no-store');
    // A five-digit preference still creates a normal 10-digit identity.
    // The server validates and supplies the random prefix; the client cannot
    // manufacture a full number or promote itself into another tier.
    const preferredSuffix = normalizePreferredSuffix(d.preferredSuffix);
    if (d.preferredSuffix && !preferredSuffix) return resErr(res, 'Enter exactly five digits.', 400);
    const requestedCategory = typeof d.category === 'string' ? d.category.toLowerCase() : NUMBER_TIERS.STANDARD;
    const category = preferredSuffix
      ? 'preferred'
      : (requestedCategory === NUMBER_TIERS.STANDARD || RESERVE_CATEGORIES.includes(requestedCategory)
          ? requestedCategory
          : NUMBER_TIERS.STANDARD);
    const earlyTester = accounts.size < 10_000;
    // Keep accepting the earlier launch-build categories during rollout,
    // while the new five-digit preference remains a normal 10-digit number
    // and is available to every creator.
    if (category !== NUMBER_TIERS.STANDARD && category !== 'preferred' && !earlyTester) return resErr(res, 'Reserve number selection is currently closed.', 403);
    // rateLimited() above already incremented the real counter (Redis-backed
    // when available, per RealtimeCoordinator — the local rateLimitBuckets
    // map is only a fail-safe and is never touched on the Redis path, so it
    // can't be used here to compute what's left).
    const redisCount = await realtimeCoordinator.currentRateCount(generationKey);
    const usedCount = redisCount !== null ? redisCount : (rateLimitBuckets.get(generationKey)?.count || 0);
    const remaining = Math.max(0, 20 - usedCount);
    return res200(res, { ok:true, ...(await reservePrivateNumber(category, preferredSuffix)), earlyTester, generationsRemaining:remaining });
  }

  if (path === '/api/account/number-gift' && method === 'POST') {
    res.setHeader('Cache-Control','no-store');
    if(await rateLimited(`gift-check:${ip}`,30,60*60*1000)) return resErr(res,'Too many attempts. Try later.',429);
    const privateNumber=normalizePrivateNumber(d.privateNumber);
    if(!privateNumber || await verifyPrivateNumberReservation(privateNumber,d.reservationToken)!=='admin-gift' || privateNumbers.has(privateNumber)) return resErr(res,'This claim link is invalid, expired or already used.',409);
    return res200(res,{ok:true,privateNumber,category:'admin-gift'});
  }

  if (path === '/api/account/register' && method === 'POST') {
    const privateNumber = normalizePrivateNumber(d.privateNumber);
    const displayName = normalizeDisplayName(d.displayName);
    if (!displayName || displayName.length > 32) {
      return resErr(res, 'Username must be between 2 and 32 characters.', 400);
    }
    if (!privateNumber || !validAccountId(d.accountId) || !validAccountSecret(d.authSecret) ||
        !validAccountSecret(d.recoverySecret) || !validEncryptedField(d.passwordWrap, 4096) ||
        !validEncryptedField(d.recoveryWrap, 4096) || !validEncryptedField(d.bundle, 1024 * 1024)) {
      return resErr(res, 'Invalid account data.', 400);
    }
    const existing = accounts.get(d.accountId);
    const existingNumberOwner = privateNumbers.get(privateNumber);
    // Registration is idempotent for the same authenticated account. Mobile
    // WebViews can lose the first response while their network stack is still
    // warming up; allowing the exact client to repeat the request prevents a
    // successfully-created identity from being reported as a failure.
    if (existing && existingNumberOwner === d.accountId && existing.privateNumber === privateNumber) {
      if (!(await verifyAccountSecret(d.authSecret, existing.authVerifier))) {
        return resErr(res, 'That Vaultlix Private Number is unavailable.', 409);
      }
      if (await safetyStore.isSuspended(d.accountId)) return resErr(res, 'This account has been suspended.', 403);
      const sessionToken = await replaceAccountLoginSession(d.accountId, existing, accountDeviceHash(d.deviceId));
      existing.lastLogin = loginLocation(ip, headers?.['user-agent']);
      noteAccountClient(existing, detectClientKind(headers?.['user-agent']));
      await persistAccount(d.accountId);
      res.setHeader('Cache-Control', 'no-store');
      return res200(res, { ok:true, accountId:d.accountId, ...publicAccount(existing), sessionToken, revision:existing.revision, retention:accountRetention(existing) });
    }
    // Apply creation limits only after the authenticated idempotent path.
    // Previously a lost response caused the same safe retry to consume the
    // shared IP allowance again. Five attempts was also too small for homes,
    // offices and tester labs where several phones share one public address.
    // Keep both an IP ceiling and a per-proposed-account ceiling so raising
    // the NAT-friendly allowance does not make this endpoint unbounded.
    if (await rateLimited(`account-register-ip:${ip}`, 30, 60 * 60 * 1000) ||
        await rateLimited(`account-register-id:${d.accountId}`, 6, 60 * 60 * 1000)) {
      return resErr(res, 'Too many registration attempts — try again later.', 429);
    }
    if (existing || existingNumberOwner) return resErr(res, 'That Vaultlix Private Number is unavailable.', 409);
    // Reservation tokens close the selection-to-registration race across
    // simultaneous users and Railway replicas. Validate only after the
    // idempotent retry path above: a first request may have committed and
    // assigned the reservation even when its response never reached a newly
    // installed WebView. Missing tokens remain temporarily accepted for
    // clients cached during the rolling upgrade.
    const reservedCategory = d.reservationToken
      ? await verifyPrivateNumberReservation(privateNumber, d.reservationToken)
      : 'standard';
    if (!reservedCategory) {
      return resErr(res, 'This Private Number reservation expired. Choose the number again.', 409);
    }
    const now = Date.now();
    const [authVerifier, recoveryVerifier] = await Promise.all([
      hashAccountSecret(d.authSecret),
      hashAccountSecret(d.recoverySecret),
    ]);
    const creationOrder = postgresEnabled
      ? await postgresStore.allocateAccountCreationOrder()
      : allocateLocalAccountCreationOrder();
    const reservationTier = reservedCategory === NUMBER_TIERS.STANDARD || reservedCategory === 'preferred'
      ? NUMBER_TIERS.STANDARD
      : NUMBER_TIERS.RESERVE;
    const { tier, isFounding } = assignAccountTier({ creationOrder, reservationTier });
    const account = {
      version: 2, privateNumber, profileShareCode:generateProfileShareCode(), displayName, profileImage:null,
      authVerifier,
      recoveryVerifier,
      passwordWrap: d.passwordWrap,
      recoveryWrap: d.recoveryWrap,
      bundle: d.bundle,
      revision: 1,
      numberCategory:reservedCategory,
      // Early-test special numbers are a product grant, not an untrusted
      // client claim. The category comes from the server-side reservation.
      numberProtection:reservedCategory === 'standard' || reservedCategory === 'preferred' ? 'free' : 'promotional',
      tier, isFounding, creationOrder,
      premiumUntil:null, lastActiveAt:now, reclaimWarnings:[],
      dailyLookGeneratedAt:null, dailyLookWindowStartedAt:null, dailyLookGenerationCount:0,
      registeredVia:detectClientKind(headers?.['user-agent']), clientsSeen:[detectClientKind(headers?.['user-agent'])],
      acquisitionSource:normalizeAcquisitionSource(d.acquisitionSource), activation:{}, isTestAccount:false,
      createdAt:now, updatedAt:now, sessions: [], connectionRequests:[], pushDestinations:[],
    };
    account.lastLogin = loginLocation(ip, headers?.['user-agent']);
    const sessionToken = newAccountSession(account, accountDeviceHash(d.deviceId));
    const tokenHash = d.reservationToken ? crypto.createHash('sha256').update(d.reservationToken).digest('hex') : null;
    if (postgresEnabled) {
      if (!await postgresStore.registerReservedAccount(d.accountId, account, tokenHash)) return resErr(res,'That number is unavailable or the claim expired.',409);
    } else {
      // Recheck after password hashing: another signup may have finished meanwhile.
      const reservation=privateNumberReservations.get(privateNumber);
      if(accounts.has(d.accountId) || !isNumberAvailable(privateNumber,{activeNumbers:privateNumbers,lifecycle:privateNumberLifecycle}) ||
        (tokenHash ? !reservation || reservation.tokenHash!==tokenHash || reservation.reservedUntil<Date.now() : reservation && reservation.reservedUntil>=Date.now())) return resErr(res,'That number is unavailable or the claim expired.',409);
      if(tokenHash) privateNumberReservations.delete(privateNumber);
    }
    accounts.set(d.accountId, account);
    privateNumbers.set(privateNumber, d.accountId);
    profileShareCodes.set(account.profileShareCode, d.accountId);
    if (!postgresEnabled) await persistAccount(d.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok: true, accountId:d.accountId, ...publicAccount(account), sessionToken, revision: account.revision, retention:accountRetention(account) });
  }

  if (path === '/api/account/login' && method === 'POST') {
    // A coarse IP budget still bounds password-checking work. The stricter
    // budget belongs to one number on that connection, rather than everybody
    // sharing office Wi-Fi. Successful password checks refund their slot.
    if (await rateLimited(`account-login-traffic-v2:${ip}`, 60, ACCOUNT_LOGIN_WINDOW_MS)) {
      return resErr(res, 'Too many sign-in requests from this connection — try again later.', 429);
    }
    const loginAttemptAt = Date.now();
    const loginFailureKey = accountLoginFailureKey(ip, d.privateNumber, loginAttemptAt);
    if (await rateLimited(loginFailureKey, 10, ACCOUNT_LOGIN_WINDOW_MS)) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((ACCOUNT_LOGIN_WINDOW_MS - loginAttemptAt % ACCOUNT_LOGIN_WINDOW_MS) / 1000))));
      return resErr(res, 'Too many login attempts for this number — try again later.', 429);
    }
    const found = accountByPrivateNumber(d.privateNumber);
    const account = found?.account || null;
    // Always perform a scrypt check, including for an unknown ID, to avoid a
    // cheap Private-Number-existence timing oracle.
    const verifier = account ? account.authVerifier : DUMMY_ACCOUNT_VERIFIER;
    const valid = await verifyAccountSecret(d.authSecret, verifier);
    if (!account || !valid) return resErr(res, 'Vaultlix Private Number or password is incorrect.', 403);
    await refundRateLimit(loginFailureKey);
    if (await safetyStore.isSuspended(found.accountId)) return resErr(res, 'This account has been suspended.', 403);
    const sessionToken = await replaceAccountLoginSession(found.accountId, account, accountDeviceHash(d.deviceId));
    account.lastLogin = loginLocation(ip, headers?.['user-agent']);
    noteAccountClient(account, detectClientKind(headers?.['user-agent']));
    await persistAccount(found.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok: true, accountId:found.accountId, ...publicAccount(account), sessionToken, passwordWrap: account.passwordWrap, bundle: account.bundle, revision: account.revision, retention:accountRetention(account) });
  }

  if (path === '/api/account/change-password' && method === 'POST') {
    if (await rateLimited(`account-password-change:${d.accountId || ip}`, 6, 60 * 60 * 1000)) {
      return resErr(res, 'Too many password changes — try again later.', 429);
    }
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const currentPasswordValid = await verifyAccountSecret(d.currentAuthSecret, account.authVerifier);
    if (!currentPasswordValid) return resErr(res, 'Current password is incorrect.', 403);
    if (!validAccountSecret(d.newAuthSecret) || !validEncryptedField(d.passwordWrap, 4096)) {
      return resErr(res, 'Invalid password update.', 400);
    }
    account.authVerifier = await hashAccountSecret(d.newAuthSecret);
    account.passwordWrap = d.passwordWrap;
    const sessionToken = await replaceAccountLoginSession(d.accountId, account, accountDeviceHash(d.deviceId), {
      notificationTitle:'Vaultlix password changed',
      notificationBody:'Your Vaultlix password was changed. This device has been signed out.',
      notificationTag:'vaultlix-password-changed',
    });
    account.updatedAt = Date.now();
    await persistAccount(d.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, accountId:d.accountId, sessionToken, revision:account.revision, ...publicAccount(account) });
  }

  // A password sign-in can restore the master key without possessing an
  // older locally saved recovery code. Let that authenticated device rotate
  // to a fresh code and atomically place its locally encrypted copy inside
  // the already master-key-encrypted account bundle. The server receives
  // only verifiers and ciphertext; it never sees the readable code.
  if (path === '/api/account/recovery-code' && method === 'POST') {
    if (await rateLimited(`account-recovery-code:${d.accountId || ip}`, 4, 60 * 60 * 1000)) {
      return resErr(res, 'Too many recovery-code changes — try again later.', 429);
    }
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!validAccountSecret(d.recoverySecret) || !validEncryptedField(d.recoveryWrap, 4096) ||
        !validEncryptedField(d.bundle, ACCOUNT_BUNDLE_MAX_BYTES)) {
      return resErr(res, 'Invalid recovery-code update.', 400);
    }
    if (!Number.isInteger(d.revision) || d.revision !== account.revision) {
      res.setHeader('Cache-Control', 'no-store');
      return resErr(res, 'Your encrypted account changed. Try again.', 409);
    }
    account.recoveryVerifier = await hashAccountSecret(d.recoverySecret);
    account.recoveryWrap = d.recoveryWrap;
    account.bundle = d.bundle;
    account.revision++;
    account.updatedAt = Date.now();
    await persistAccount(d.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, revision:account.revision, ...publicAccount(account) });
  }

  // A device must never present a recovery code merely because it can
  // decrypt a local copy. A lost response during code rotation can leave the
  // device holding the previous code while the server has already committed
  // the replacement. Let an authenticated device confirm which local copy is
  // authoritative before it displays or backs up that code.
  if (path === '/api/account/recovery-code/check' && method === 'POST') {
    if (await rateLimited(`account-recovery-code-check:${d.accountId || ip}`, 12, 60 * 60 * 1000)) {
      return resErr(res, 'Too many recovery-code checks — try again later.', 429);
    }
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!validAccountSecret(d.recoverySecret)) return resErr(res, 'Invalid recovery-code check.', 400);
    const matches = await verifyAccountSecret(d.recoverySecret, account.recoveryVerifier);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, matches });
  }

  if (path === '/api/account/recover' && method === 'POST') {
    if (await rateLimited(`account-recover:${ip}`, 6, 60 * 60 * 1000)) return resErr(res, 'Too many recovery attempts — try again later.', 429);
    const found = accountByPrivateNumber(d.privateNumber);
    const account = found?.account || null;
    const verifier = account ? account.recoveryVerifier : DUMMY_ACCOUNT_VERIFIER;
    const valid = await verifyAccountSecret(d.recoverySecret, verifier);
    if (!account || !valid) return resErr(res, 'Vaultlix Private Number or recovery code is incorrect.', 403);
    if (await safetyStore.isSuspended(found.accountId)) return resErr(res, 'This account has been suspended.', 403);
    if (!validAccountSecret(d.newAuthSecret) || !validEncryptedField(d.passwordWrap, 4096)) return resErr(res, 'Invalid recovery update.', 400);
    account.authVerifier = await hashAccountSecret(d.newAuthSecret);
    account.passwordWrap = d.passwordWrap;
    const sessionToken = await replaceAccountLoginSession(found.accountId, account, accountDeviceHash(d.deviceId), {
      notificationTitle:'Vaultlix identity recovered',
      notificationBody:'Your Vaultlix identity was recovered and its password was changed. This device has been signed out.',
      notificationTag:'vaultlix-identity-recovered',
    });
    account.updatedAt = Date.now();
    account.lastLogin = loginLocation(ip, headers?.['user-agent']);
    noteAccountClient(account, detectClientKind(headers?.['user-agent']));
    await persistAccount(found.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok: true, accountId:found.accountId, ...publicAccount(account), sessionToken, recoveryWrap: account.recoveryWrap, bundle: account.bundle, revision: account.revision, retention:accountRetention(account) });
  }

  if (path === '/api/account/recovery-bundle' && method === 'POST') {
    if (await rateLimited(`account-recovery-read:${ip}`, 8, 60 * 60 * 1000)) return resErr(res, 'Too many recovery attempts — try again later.', 429);
    const found = accountByPrivateNumber(d.privateNumber);
    const account = found?.account || null;
    const verifier = account ? account.recoveryVerifier : DUMMY_ACCOUNT_VERIFIER;
    const valid = await verifyAccountSecret(d.recoverySecret, verifier);
    if (!account || !valid) return resErr(res, 'Vaultlix Private Number or recovery code is incorrect.', 403);
    if (await safetyStore.isSuspended(found.accountId)) return resErr(res, 'This account has been suspended.', 403);
    account.lastActiveAt = Date.now();
    account.reclaimWarnings = [];
    await persistAccount(found.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok: true, accountId:found.accountId, ...publicAccount(account), recoveryWrap: account.recoveryWrap, bundle: account.bundle, revision: account.revision, retention:accountRetention(account) });
  }

  if (path === '/api/account/profile' && method === 'POST') {
    if (await rateLimited(`account-profile:${ip}`, 20, 60 * 60 * 1000)) return resErr(res, 'Too many profile changes — try again later.', 429);
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const displayName = normalizeDisplayName(d.displayName);
    if (!displayName || displayName.length > 32) return resErr(res, 'Enter a username between 2 and 32 characters.', 400);
    let profileImage = normalizeProfileImage(account.profileImage) || null;
    if (d.profileImageAction === 'replace') {
      const replacement = normalizeProfileImage(d.profileImage);
      if (replacement === undefined || replacement === null) return resErr(res, 'Choose a valid profile image under 256 KB.', 400);
      profileImage = replacement;
    } else if (d.profileImageAction === 'remove') {
      profileImage = null;
    } else if (d.profileImageAction != null) {
      return resErr(res, 'Invalid profile image update.', 400);
    }
    account.displayName = displayName;
    account.profileImage = profileImage;
    account.updatedAt = Date.now();

    // Connection requests are durable identity links, but historically they
    // captured both usernames only once. Keep those snapshots and each live
    // conversation member in sync so an accepted peer sees a rename without
    // deleting/recreating the conversation. The accepting recipient creates
    // the conversation (slot 1); its requester joins as slot 2.
    const affectedAccountIds = new Set([d.accountId]);
    const affectedRooms = new Map();
    for (const [accountId, candidate] of accounts) {
      let changed = false;
      for (const request of candidate.connectionRequests || []) {
        if (request.senderAccountId === d.accountId && request.senderDisplayName !== displayName) {
          request.senderDisplayName = displayName;
          changed = true;
        }
        if (request.recipientAccountId === d.accountId && request.recipientDisplayName !== displayName) {
          request.recipientDisplayName = displayName;
          changed = true;
        }
        if (request.senderAccountId === d.accountId || request.recipientAccountId === d.accountId) affectedAccountIds.add(accountId);
        if (request.status !== 'accepted' || typeof request.inviteUrl !== 'string') continue;
        const match = request.inviteUrl.match(/^https:\/\/vaultlix\.com\/join\/([a-z0-9-]+)/i);
        if (!match) continue;
        const room = rooms.get(match[1].toLowerCase());
        if (!room) continue;
        const slot = request.recipientAccountId === d.accountId ? 1 :
          (request.senderAccountId === d.accountId ? 2 : null);
        if (!slot) continue;
        const memberEntry = [...room.members].find(([, member]) => member.slot === slot);
        if (!memberEntry) continue;
        memberEntry[1].name = displayName;
        affectedRooms.set(match[1].toLowerCase(), { token:memberEntry[0], member:memberEntry[1] });
      }
      if (changed) affectedAccountIds.add(accountId);
    }
    await Promise.all([
      ...[...affectedAccountIds].map(persistAccount),
      ...[...affectedRooms].map(([roomCode, entry]) => postgresEnabled
        ? postgresStore.upsertConversationMember(roomCode, entry.member.slot, entry.token, entry.member)
        : Promise.resolve()),
    ]);
    for (const [roomCode] of affectedRooms) publishInboxRoom(roomCode, 'profile');
    for (const accountId of affectedAccountIds) {
      if (accountId !== d.accountId) publishInboxAccount(accountId, 'peer-profile');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, displayName, profileImage });
  }

  if (path === '/api/groups/create' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to create a private group.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!validEncryptedField(d.encryptedName, 8192) || typeof d.groupId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(d.groupId) || typeof d.keyBinding !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(d.keyBinding) || !Array.isArray(d.members) || d.members.length < 1 || d.members.length > 49) {
      return resErr(res, 'Choose between 1 and 49 connected members.', 400);
    }
    const seen = new Set([d.accountId]);
    const members = [{ accountId:d.accountId, role:'owner', active:true, keyVersion:1, addedAt:Date.now() }];
    for (const entry of d.members) {
      const roomCode = String(entry?.roomCode || '').trim().toLowerCase();
      const recipientId = acceptedStatusRecipient(d.accountId, roomCode);
      if (!recipientId || seen.has(recipientId) || !validEncryptedField(entry?.wrappedKey, 8192)) {
        return resErr(res, 'Every group member must be an existing Vaultlix contact.', 400);
      }
      if (await safetyStore.blocked(d.accountId, recipientId)) return resErr(res, 'A blocked contact cannot be added to a group.', 403);
      if (await safetyStore.isSuspended(recipientId)) return resErr(res, 'This contact cannot be added to a group.', 403);
      seen.add(recipientId);
      members.push({ accountId:recipientId, role:'member', active:true, keyVersion:1,
        wrappedKey:entry.wrappedKey, wrappedKeys:{ 1:entry.wrappedKey }, wrapRoomCode:roomCode, addedAt:Date.now() });
    }
    const group = await groupStore.create(d.accountId, d.encryptedName, members, d.keyBinding, d.groupId);
    for (const member of members) if (member.accountId !== d.accountId) {
      publishInboxAccount(member.accountId, 'group-update', { groupId:group.id, kind:'created' });
      sendAccountPush(member.accountId, { title:'Vaultlix', body:'You were added to a private encrypted group',
        tag:`private-group-${group.id}`, privateGroup:true, groupId:group.id }, 'private group invitation');
    }
    return res200(res, { ok:true, group:publicGroupFor(group, d.accountId) });
  }

  if (path === '/api/groups/profile-image' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to update a private group.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (d.encryptedProfileImage !== null && !validEncryptedField(d.encryptedProfileImage, 600 * 1024)) {
      return resErr(res, 'The encrypted group image is invalid or too large.', 400);
    }
    const group = await groupStore.updateProfileImage(d.groupId, d.accountId, d.encryptedProfileImage);
    if (!group) return resErr(res, 'Only a group owner or admin can change the group image.', 403);
    for (const member of group.members) if (member.active && member.accountId !== d.accountId) {
      publishInboxAccount(member.accountId, 'group-update', { groupId:group.id, kind:'profile' });
    }
    return res200(res, { ok:true, group:publicGroupFor(group, d.accountId) });
  }

  if (path === '/api/groups/member-role' && method === 'POST') {
    if (!validAccountId(d.accountId) || !validAccountId(d.memberAccountId)) {
      return resErr(res, 'Choose a valid group member.', 400);
    }
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!['admin', 'member'].includes(d.role)) return resErr(res, 'Choose a valid group role.', 400);
    const group = await groupStore.setMemberRole(d.groupId, d.accountId, d.memberAccountId, d.role);
    if (!group) return resErr(res, 'Only the group owner can change admin roles.', 403);
    for (const member of group.members) if (member.active) {
      publishInboxAccount(member.accountId, 'group-update', { groupId:group.id, kind:'role' });
    }
    return res200(res, { ok:true, group:publicGroupFor(group, d.accountId) });
  }

  if (path === '/api/groups/report' && method === 'POST') {
    if (await rateLimited(`group-report:${ip}`, 20, 60 * 60 * 1000)) return resErr(res, 'Too many safety requests — try again later.', 429);
    if (!validAccountId(d.accountId) || !validAccountId(d.reportedAccountId) || d.accountId === d.reportedAccountId) return resErr(res, 'Invalid group report.', 400);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const group = await groupStore.get(d.groupId);
    if (!group || !group.members.some(member => member.accountId === d.accountId && member.active) ||
        !group.members.some(member => member.accountId === d.reportedAccountId && member.active)) return resErr(res, 'Private group not found.', 404);
    const reasons = new Set(['spam','harassment','threats','sexual','illegal','other']);
    if (!reasons.has(d.reason)) return resErr(res, 'Choose a valid report reason.', 400);
    const messages = Array.isArray(d.messages) ? d.messages.slice(-5).map(message => ({
      content:typeof message?.content === 'string' ? message.content.slice(0,500) : '',
      isReporter:false, ts:Number.isFinite(message?.ts) ? message.ts : Date.now(),
    })).filter(message => message.content) : [];
    const report = await safetyStore.add({ reason:d.reason, details:'Private group report', messages,
      reporterAccountId:d.accountId, reportedAccountId:d.reportedAccountId, groupId:d.groupId });
    await safetyStore.block(d.accountId, d.reportedAccountId);
    return res200(res, { ok:true, reportId:report.id });
  }

  if (path === '/api/groups/list' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to view private groups.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const groups = (await groupStore.listFor(d.accountId)).map(group => publicGroupFor(group, d.accountId)).filter(Boolean);
    return res200(res, { ok:true, groups });
  }

  if (path === '/api/groups/messages' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to view private groups.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const group = await groupStore.get(d.groupId);
    if (!group?.members.some(member => member.accountId === d.accountId && member.active)) return resErr(res, 'Private group not found.', 404);
    const after = Number.isFinite(Number(d.after)) ? Number(d.after) : 0;
    // A member added later never receives what was said before they joined.
    const joinedAt = Number(group.members.find(member => member.accountId === d.accountId && member.active)?.addedAt) || 0;
    const messages = [];
    const page = selectGroupMessages(group.messages, joinedAt, { after, before:d.before, limit:d.limit, oldest:d.oldest });
    for (const message of page.selected) {
      if (message.senderId !== d.accountId && await safetyStore.blocked(d.accountId, message.senderId)) continue;
      messages.push(message);
    }
    return res200(res, { ok:true, keyVersion:group.keyVersion, requiresRekey:!!group.requiresRekey,
      cursor:Math.max(Number(group.lastMessageAt) || 0, group.messages[group.messages.length - 1]?.createdAt || 0) || after,
      hasOlder:page.hasOlder, messages });
  }

  if (path === '/api/groups/attachment/prepare' && method === 'POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res, 'Encrypted attachment storage is temporarily unavailable.', 503);
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to attach a file.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const group = await groupStore.get(d.groupId);
    if (!group?.members.some(member => member.accountId === d.accountId && member.active)) return resErr(res, 'Private group not found.', 404);
    const messageId = typeof d.messageId === 'string' ? d.messageId.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,96) : '';
    const size = Number(d.size);
    if (!messageId || !Number.isSafeInteger(size) || size < 1 || size > MAX_MESSAGE_CONTENT_BYTES) return resErr(res, 'Invalid encrypted attachment.', 400);
    if (await rateLimited(`group-attachment:${d.accountId}`, 20, 10 * 1000)) return resErr(res, 'Uploading too fast — slow down a moment.', 429);
    const attachmentId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(`group:${group.id}`, attachmentId);
    const createdAt = Date.now();
    const created = await groupStore.createPendingAttachment(group.id, d.accountId, {
      id:attachmentId, messageId, objectKey, size, createdAt, expiresAt:createdAt + ATTACHMENT_UPLOAD_TTL_MS,
    });
    if (!created) return resErr(res, 'Could not prepare encrypted attachment.', 409);
    try {
      return res200(res, { attachmentId, uploadUrl:await objectStorage.createUploadUrl(objectKey), contentType:'application/octet-stream' });
    } catch (error) {
      await groupStore.deleteAttachmentRecord(attachmentId).catch(() => {});
      return resErr(res, 'Could not prepare encrypted attachment.', 503);
    }
  }

  if (path === '/api/groups/attachment/download' && method === 'POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res, 'Encrypted attachment storage is temporarily unavailable.', 503);
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to open this file.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const group = await groupStore.get(d.groupId);
    if (!group?.members.some(member => member.accountId === d.accountId && member.active)) return resErr(res, 'Private group not found.', 404);
    if (!validAttachmentId(d.attachmentId)) return resErr(res, 'Invalid encrypted attachment.', 400);
    const attachment = await groupStore.attachment(group.id, d.attachmentId);
    if (!attachment || !group.messages.some(message => message.id === attachment.messageId && message.attachmentId === attachment.id)) {
      return resErr(res, 'Encrypted attachment not found.', 404);
    }
    try {
      return res200(res, { downloadUrl:await objectStorage.createDownloadUrl(attachment.objectKey), size:attachment.size });
    } catch (error) { return resErr(res, 'Could not open encrypted attachment.', 503); }
  }

  // Android WebViews do not consistently allow the second, cross-origin
  // fetch to a signed private-bucket URL. Relay the opaque ciphertext over
  // the already-authenticated Vaultlix origin, exactly as status videos do.
  // The server never receives the group key or plaintext attachment.
  if (path === '/api/groups/attachment/content' && method === 'POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res, 'Encrypted attachment storage is temporarily unavailable.', 503);
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to open this file.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const group = await groupStore.get(d.groupId);
    if (!group?.members.some(member => member.accountId === d.accountId && member.active)) return resErr(res, 'Private group not found.', 404);
    if (!validAttachmentId(d.attachmentId)) return resErr(res, 'Invalid encrypted attachment.', 400);
    const attachment = await groupStore.attachment(group.id, d.attachmentId);
    if (!attachment || !group.messages.some(message => message.id === attachment.messageId && message.attachmentId === attachment.id) ||
        !Number.isSafeInteger(attachment.size) || attachment.size < 1 || attachment.size > MAX_MESSAGE_CONTENT_BYTES) {
      return resErr(res, 'Encrypted attachment not found.', 404);
    }
    try {
      const object = await objectStorage.open(attachment.objectKey);
      const size = Number(object.ContentLength);
      const body = object.Body;
      if (!Number.isSafeInteger(size) || size !== attachment.size || !body || typeof body.pipe !== 'function') {
        body?.destroy?.();
        return resErr(res, 'Encrypted attachment is incomplete.', 409);
      }
      res.writeHead(200, { 'Content-Type':'application/octet-stream', 'Content-Length':String(size), 'Cache-Control':'private, no-store' });
      body.once('error', () => res.destroy());
      res.once('close', () => body.destroy?.());
      body.pipe(res);
      return;
    } catch (_) {
      if (!res.headersSent) return resErr(res, 'Could not open encrypted attachment.', 503);
      res.destroy();
      return;
    }
  }

  if (path === '/api/groups/send' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to send a group message.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (typeof d.messageId !== 'string' || !/^[a-zA-Z0-9_-]{16,96}$/.test(d.messageId) || !validEncryptedField(d.ciphertext, 131072) ||
        (d.attachmentId != null && !validAttachmentId(d.attachmentId))) {
      return resErr(res, 'Invalid encrypted group message.', 400);
    }
    const privacyEvent = d.privacyEvent === 'screenshot' || d.privacyEvent === 'screen-recording'
      ? d.privacyEvent : null;
    let pending = null;
    if (d.attachmentId) {
      if (!objectStorageEnabled || !postgresEnabled) return resErr(res, 'Encrypted attachment storage is unavailable.', 503);
      pending = await groupStore.pendingAttachment(d.groupId, d.accountId, d.attachmentId);
      if (!pending || pending.messageId !== d.messageId) return resErr(res, 'Encrypted attachment is invalid or expired.', 409);
      try {
        if (await objectStorage.sizeOf(pending.objectKey) !== pending.size) return resErr(res, 'Encrypted attachment upload is incomplete.', 409);
      } catch (error) { return resErr(res, 'Encrypted attachment upload is incomplete.', 409); }
    }
    const group = await groupStore.send(d.groupId, d.accountId, {
      id:d.messageId, ciphertext:d.ciphertext, attachmentId:d.attachmentId || null, privacyEvent,
    });
    if (!group) return resErr(res, 'This group needs a new encryption key before messages can continue.', 409);
    if (pending && !await groupStore.markAttachmentAttached(pending.id)) return resErr(res, 'Encrypted attachment could not be finalized.', 409);
    for (const member of group.members) if (member.active && member.accountId !== d.accountId) {
      publishInboxAccount(member.accountId, 'group-update', { groupId:group.id, kind:'message' });
      sendAccountPush(member.accountId, { title:'Vaultlix', body:privacyEvent
        ? messageNotificationBody(privacyEvent, null)
        : 'New encrypted group message',
        tag:`private-group-${group.id}`, privateGroup:true, groupId:group.id,
        encryptedMessage:notificationEnvelope(group.messages.find(item => item.id === d.messageId), {group:true}) }, 'private group message');
    }
    return res200(res, { ok:true, createdAt:group.updatedAt, keyVersion:group.keyVersion });
  }

  // Tells the other members of a group that this member is typing, or recording a voice note. It is a
  // sign of life, never stored: the sender repeats it every couple of seconds, and each client hides it
  // after three. It goes only to active members, and not to anyone who has blocked or been blocked by
  // the sender.
  if (path === '/api/groups/typing' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to use private groups.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (typeof d.groupId !== 'string' || d.groupId.length > 80) return resErr(res, 'Private group not found.', 404);
    if (await rateLimited(`group-typing:${d.accountId}`, 60, 60 * 1000)) return res200(res, { ok:true });
    const memberIds = await activeGroupMemberIds(d.groupId);
    if (!memberIds.includes(d.accountId)) return resErr(res, 'Private group not found.', 404);
    const activity = d.activity === 'recording' ? 'recording' : 'typing';
    for (const memberId of memberIds) {
      if (memberId === d.accountId || await groupTypingBlocked(memberId, d.accountId)) continue;
      publishGroupTyping(memberId, { groupId:d.groupId, accountId:d.accountId, activity });
    }
    return res200(res, { ok:true });
  }

  if (path === '/api/groups/edit-message' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to edit a group message.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{16,96}$/.test(value);
    if (!validId(d.messageId) || !validId(d.editId) || !validEncryptedField(d.ciphertext, 131072)) {
      return resErr(res, 'Invalid encrypted group message edit.', 400);
    }
    if (await rateLimited(`group-edit-message:${d.accountId}`, 30, 10 * 1000)) return resErr(res, 'Editing too fast — slow down a moment.', 429);
    const result = await groupStore.editMessage(d.groupId, d.accountId, d.messageId,
      { id:d.editId, ciphertext:d.ciphertext });
    if (!result.group) {
      if (result.reason === 'expired') return resErr(res, 'Messages can only be edited within 30 minutes.', 409);
      if (result.reason === 'forbidden') return resErr(res, 'Only your own messages can be edited.', 403);
      if (result.reason === 'conflict') return resErr(res, 'Message edit conflicts with an existing message.', 409);
      return resErr(res, result.reason === 'membership' ? 'This group needs a new encryption key before messages can continue.' : 'Message is no longer available to edit.', result.reason === 'membership' ? 409 : 404);
    }
    const edit = result.group.messages.find(message => message.id === d.editId);
    for (const member of result.group.members) if (member.active && member.accountId !== d.accountId) {
      publishInboxAccount(member.accountId, 'group-update', { groupId:result.group.id, kind:'edit' });
    }
    return res200(res, { ok:true, createdAt:edit?.createdAt || result.group.updatedAt,
      keyVersion:result.group.keyVersion, duplicate:result.reason === 'duplicate' });
  }

  // "Delete for everyone": the app first tells members (an encrypted message in
  // the stream) to hide the message, then calls this so the server stops holding
  // the encrypted message, and its attachment, at all. Only the sender's own
  // messages can be removed.
  if (path === '/api/groups/delete-message' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to delete messages.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const ids = Array.isArray(d.messageIds)
      ? [...new Set(d.messageIds.filter(item => typeof item === 'string' && item.length > 0 && item.length <= 96))].slice(0, 50) : [];
    if (!ids.length) return resErr(res, 'Choose messages to delete.', 400);
    if (await rateLimited(`group-delete-message:${d.accountId}`, 60, 60 * 1000)) return resErr(res, 'Too many deletions — slow down a moment.', 429);
    const result = await groupStore.deleteMessages(d.groupId, d.accountId, ids);
    if (!result) return resErr(res, 'Private group not found.', 404);
    for (const { attachmentId } of result.removed) {
      if (!attachmentId || !objectStorageEnabled || !postgresEnabled) continue;
      try {
        const attachment = await groupStore.attachment(d.groupId, attachmentId);
        if (!attachment) continue;
        await objectStorage.delete(attachment.objectKey);
        await groupStore.deleteAttachmentRecord(attachmentId);
      } catch (error) { console.error('Encrypted group attachment deletion failed:', error.message); }
    }
    return res200(res, { ok:true, removed:result.removed.map(item => item.id) });
  }

  if (path === '/api/groups/leave' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to leave a private group.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const group = await groupStore.leave(d.groupId, d.accountId);
    if (!group) return resErr(res, 'The group owner can delete the group instead.', 400);
    publishInboxAccount(group.ownerId, 'group-update', { groupId:group.id });
    return res200(res, { ok:true });
  }

  if (path === '/api/groups/rekey' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to manage a private group.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!validEncryptedField(d.encryptedName, 8192) ||
        (d.encryptedProfileImage != null && !validEncryptedField(d.encryptedProfileImage, 600 * 1024)) ||
        !Array.isArray(d.envelopes) || d.envelopes.length > 49) {
      return resErr(res, 'Invalid group encryption update.', 400);
    }
    const source = await groupStore.get(d.groupId);
    if (!source || source.ownerId !== d.accountId) return resErr(res, 'Only the group owner can remove members.', 403);
    const activeAfterRemoval = source.members.filter(member => member.active && member.accountId !== d.accountId && member.accountId !== d.removedAccountId);
    const supplied = [];
    for (const entry of d.envelopes) {
      const member = activeAfterRemoval.find(candidate => candidate.accountId === entry?.accountId);
      const roomCode = String(entry?.wrapRoomCode || '').trim().toLowerCase();
      if (!member || member.wrapRoomCode !== roomCode || !validEncryptedField(entry?.wrappedKey, 8192)) {
        return resErr(res, 'Could not securely update every remaining member.', 400);
      }
      supplied.push({ accountId:member.accountId, wrapRoomCode:roomCode, wrappedKey:entry.wrappedKey });
    }
    if (supplied.length !== activeAfterRemoval.length) return resErr(res, 'Could not securely update every remaining member.', 400);
    const group = await groupStore.rekey(d.groupId, d.accountId, d.removedAccountId || null,
      d.encryptedName, supplied, Date.now(), [], d.encryptedProfileImage);
    if (!group) return resErr(res, 'Private group could not be updated.', 409);
    for (const member of group.members) if (member.active && member.accountId !== d.accountId) {
      publishInboxAccount(member.accountId, 'group-update', { groupId:group.id });
    }
    if (d.removedAccountId) publishInboxAccount(d.removedAccountId, 'group-update', { groupId:group.id });
    return res200(res, { ok:true, group:publicGroupFor(group, d.accountId) });
  }

  if (path === '/api/groups/add-members' && method === 'POST') {
    if (await rateLimited(`group-add:${ip}`, 40, 60 * 60 * 1000)) return resErr(res, 'Too many group changes — try again later.', 429);
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to manage a private group.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!validEncryptedField(d.encryptedName, 8192) ||
        (d.encryptedProfileImage != null && !validEncryptedField(d.encryptedProfileImage, 600 * 1024)) ||
        !Array.isArray(d.envelopes) || d.envelopes.length > 49 ||
        !Array.isArray(d.additions) || d.additions.length < 1 || d.additions.length > 49) {
      return resErr(res, 'Invalid group encryption update.', 400);
    }
    const source = await groupStore.get(d.groupId);
    if (!source || source.ownerId !== d.accountId) return resErr(res, 'Only the group owner can add members.', 403);
    // Adding people changes the key, so every member already in the group must
    // receive the new key too. Nobody is left on the old one.
    const existing = source.members.filter(member => member.active && member.accountId !== d.accountId);
    const supplied = [];
    for (const entry of d.envelopes) {
      const member = existing.find(candidate => candidate.accountId === entry?.accountId);
      const roomCode = String(entry?.wrapRoomCode || '').trim().toLowerCase();
      if (!member || member.wrapRoomCode !== roomCode || !validEncryptedField(entry?.wrappedKey, 8192)) {
        return resErr(res, 'Could not securely update every current member.', 400);
      }
      supplied.push({ accountId:member.accountId, wrapRoomCode:roomCode, wrappedKey:entry.wrappedKey });
    }
    if (supplied.length !== existing.length) return resErr(res, 'Could not securely update every current member.', 400);
    const additions = [];
    const seen = new Set([d.accountId]);
    for (const entry of d.additions) {
      const roomCode = String(entry?.roomCode || '').trim().toLowerCase();
      const recipientId = acceptedStatusRecipient(d.accountId, roomCode);
      if (!recipientId || seen.has(recipientId) || !validEncryptedField(entry?.wrappedKey, 8192)) {
        return resErr(res, 'Every new member must be an existing Vaultlix contact.', 400);
      }
      if (existing.some(member => member.accountId === recipientId)) return resErr(res, 'That contact is already in the group.', 409);
      if (await safetyStore.blocked(d.accountId, recipientId)) return resErr(res, 'A blocked contact cannot be added to a group.', 403);
      if (await safetyStore.isSuspended(recipientId)) return resErr(res, 'This contact cannot be added to a group.', 403);
      seen.add(recipientId);
      additions.push({ accountId:recipientId, wrapRoomCode:roomCode, wrappedKey:entry.wrappedKey });
    }
    if (existing.length + additions.length > 49) return resErr(res, 'A private group can have up to 50 people.', 400);
    const group = await groupStore.rekey(d.groupId, d.accountId, null, d.encryptedName,
      supplied, Date.now(), additions, d.encryptedProfileImage);
    if (!group) return resErr(res, 'Private group could not be updated.', 409);
    for (const member of additions) {
      publishInboxAccount(member.accountId, 'group-update', { groupId:group.id, kind:'created' });
      sendAccountPush(member.accountId, { title:'Vaultlix', body:'You were added to a private encrypted group',
        tag:`private-group-${group.id}`, privateGroup:true, groupId:group.id }, 'private group invitation');
    }
    for (const member of existing) publishInboxAccount(member.accountId, 'group-update', { groupId:group.id });
    return res200(res, { ok:true, group:publicGroupFor(group, d.accountId) });
  }

  if (path === '/api/groups/delete' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Sign in to delete a private group.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const group = await groupStore.get(d.groupId);
    if (!group || group.ownerId !== d.accountId) return resErr(res, 'Only the group owner can delete it.', 403);
    const members = group.members.filter(member => member.active && member.accountId !== d.accountId).map(member => member.accountId);
    await deletePrivateGroupAttachments(d.groupId);
    if (!await groupStore.remove(d.groupId, d.accountId)) return resErr(res, 'Private group not found.', 404);
    for (const memberId of members) publishInboxAccount(memberId, 'group-update', { groupId:d.groupId });
    return res200(res, { ok:true });
  }

  if (path === '/api/account/daily-look/status' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const usage = dailyLookUsage(account);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, {
      ok:true,
      available:usage.remaining > 0,
      nextAt:usage.nextAt,
      testing:true,
      limit:DAILY_LOOK_DAILY_LIMIT,
      remaining:usage.remaining,
      resetsAt:dailyLookDayWindow().nextAt,
      configured:!!(OPENAI_API_KEY || GEMINI_API_KEY),
      styles:publicDailyLookStyles(),
      // For the account's own app only: whether it is old enough, and has never made one, for the nudge.
      createdAt:Number(account.createdAt) || 0,
      lastGeneratedAt:Number(account.dailyLookGeneratedAt) || 0,
    });
  }

  // Suggests avatar features (hair, skin, beard, glasses...) from a photo for the on-device avatar builder.
  // Same consent, moderation and no-keep rule as Daily Look; the photo is read once and never stored. The
  // answer is only ever a choice from the builder's own lists.
  if (path === '/api/account/avatar-suggest' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (await rateLimited(`avatar-suggest:${d.accountId}`, 12, 24 * 60 * 60 * 1000) ||
        await rateLimited(`avatar-suggest-ip:${ip}`, 30, 60 * 60 * 1000)) {
      return resErr(res, 'Too many suggestions today — build your avatar by hand, or try again tomorrow.', 429);
    }
    const apiKey = OPENAI_API_KEY;
    if (!apiKey) return resErr(res, 'Avatar suggestions are temporarily unavailable.', 503);
    const image = parseDailyLookImage(d.image);
    if (!image) return resErr(res, 'Choose a valid photo.', 400);
    try {
      if (await moderateDailyLookImage(d.image, apiKey)) return resErr(res, 'This photo cannot be used. Choose another.', 400);
      const response = await openAiJson('https://api.openai.com/v1/chat/completions', {
        method:'POST',
        headers:{ Authorization:`Bearer ${apiKey}`, 'Content-Type':'application/json' },
        body:JSON.stringify(avatarSuggestionRequest(process.env.OPENAI_AVATAR_MODEL || 'gpt-4.1-mini', d.image)),
      }, 45000);
      if (!response.ok) throw new Error(`avatar-${response.status}`);
      const suggestion = parseAvatarSuggestion(await response.json());
      if (!suggestion || !Object.keys(suggestion).length) throw new Error('avatar-empty');
      res.setHeader('Cache-Control', 'no-store');
      return res200(res, { ok:true, suggestion });
    } catch (error) {
      console.warn(`Avatar suggestion failed (${String(error?.message || 'unknown').slice(0, 32)}).`);
      return resErr(res, 'Could not suggest an avatar from this photo. You can build it by hand.', 502);
    }
  }

  if (path === '/api/account/daily-look' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const requestDayStartedAt = dailyLookDayWindow().startedAt;
    if (await rateLimited(`daily-look-account:${d.accountId}:${requestDayStartedAt}`, 10, 60 * 60 * 1000) ||
        await rateLimited(`daily-look-ip:${ip}`, 20, 60 * 60 * 1000)) {
      return resErr(res, 'Too many image attempts — try again later.', 429);
    }
    const now = Date.now();
    const style = DAILY_LOOK_STYLES.find(item => item.id === d.styleId);
    const image = parseDailyLookImage(d.image);
    if (!style || !image) return resErr(res, 'Choose a valid photo and style.', 400);
    if (d.portraitConsentVersion !== 1) return resErr(res, 'Allow Portrait Studio photo processing before creating a portrait.', 403);
    const apiKey = style.provider === 'gemini' ? GEMINI_API_KEY : OPENAI_API_KEY;
    if (!apiKey) return resErr(res, 'This portrait style is temporarily unavailable.', 503);
    const usage = dailyLookUsage(account, now);
    if (usage.remaining <= 0) {
      res.setHeader('Cache-Control', 'no-store');
      return resErr(res, `You have created ${DAILY_LOOK_DAILY_LIMIT} portraits. Your next one will be available tomorrow.`, 429);
    }
    if (!(await claimDailyLook(d.accountId, account, now))) {
      return resErr(res, `A portrait is already being created, or today’s ${DAILY_LOOK_DAILY_LIMIT} portraits are complete.`, 429);
    }
    try {
      // OpenAI edits are pre-moderated with the same provider. Gemini image
      // edits use Gemini's built-in image safety filters instead of sending
      // the source portrait to a second provider.
      if (style.provider !== 'gemini' && await moderateDailyLookImage(d.image, apiKey)) {
        await releaseDailyLookClaim(d.accountId);
        return resErr(res, 'This photo cannot be used in Portrait Studio. Choose another.', 400);
      }
      const dimensions = await dailyLookSourceDimensions(image, Number(d.sourceWidth), Number(d.sourceHeight));
      const variantIndex = dailyLookVariantIndex(d.accountId, usage.count, now);
      const generatedImage = await createDailyLook(image, style, apiKey, variantIndex, dimensions, d.blemishLevel);
      const enhancerLook = style.id === 'surprise-enhancer'
        ? dailyLookRotationItem(ENHANCER_LOOKS, variantIndex)
        : null;
      const completedAt = Date.now();
      const completedDay = dailyLookDayWindow(completedAt);
      const completedUsage = dailyLookUsage(account, completedAt);
      if (!completedUsage.count) account.dailyLookWindowStartedAt = completedDay.startedAt;
      account.dailyLookGenerationCount = completedUsage.count + 1;
      account.dailyLookGeneratedAt = completedAt;
      account.updatedAt = completedAt;
      if (postgresEnabled) await postgresStore.completeDailyLook(d.accountId, completedAt, completedDay.startedAt);
      else {
        dailyLookClaims.delete(d.accountId);
        await persistAccount(d.accountId);
      }
      res.setHeader('Cache-Control', 'no-store');
      return res200(res, {
        ok:true, generatedImage, generatedAt:completedAt,
        width:style.canvas === 'square' ? 1024 : dimensions.width, height:style.canvas === 'square' ? 1024 : dimensions.height,
        nextAt:account.dailyLookGenerationCount >= DAILY_LOOK_DAILY_LIMIT
          ? completedDay.nextAt : 0,
        limit:DAILY_LOOK_DAILY_LIMIT,
        remaining:Math.max(0, DAILY_LOOK_DAILY_LIMIT - account.dailyLookGenerationCount),
        style:{
          id:style.id,
          name:enhancerLook ? `${style.name} · ${enhancerLook.name}` : style.name,
          transformation:enhancerLook ? enhancerLook.id : null,
        },
      });
    } catch (error) {
      await releaseDailyLookClaim(d.accountId).catch(() => {});
      console.warn(`Daily Look provider request failed (${String(error?.message || 'unknown').slice(0, 32)}).`);
      return resErr(res, 'Portrait Studio could not create your portrait. Your daily creation is still available.', 502);
    }
  }

  if (path === '/api/account/sync' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!validEncryptedField(d.bundle, ACCOUNT_BUNDLE_MAX_BYTES)) return resErr(res, 'Encrypted conversation index is invalid or too large.', 400);
    // Prove that the recovery code embedded in the opaque bundle is still
    // the server-authoritative code. Refuse missing proofs too: an older
    // cached client must pause its backup and refresh rather than overwrite
    // the valid bundle with a locally displayed but unusable code.
    if (!validAccountSecret(d.recoverySecret) ||
        !await verifyAccountSecret(d.recoverySecret, account.recoveryVerifier)) {
      res.setHeader('Cache-Control', 'no-store');
      return resErr(res, 'Your saved recovery code needs to be refreshed before syncing.', 409, { recoveryCodeMismatch:true });
    }
    if (!Number.isInteger(d.revision) || d.revision !== account.revision) {
      res.setHeader('Cache-Control', 'no-store');
      return resErr(res, 'Conversation index changed on another device. Sign in again to merge it safely.', 409);
    }
    if (!postgresEnabled && account.bundle !== d.bundle) {
      account.bundleHistory = [
        { bundle:account.bundle, revision:account.revision, createdAt:account.updatedAt || Date.now() },
        ...(Array.isArray(account.bundleHistory) ? account.bundleHistory : []),
      ].filter((item, index, all) => item?.bundle && all.findIndex(other => other.bundle === item.bundle) === index).slice(0, 4);
    }
    account.bundle = d.bundle;
    account.revision++;
    account.updatedAt = Date.now();
    await persistAccount(d.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok: true, revision: account.revision, ...publicAccount(account) });
  }

  if (path === '/api/account/fetch' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok: true, bundle: account.bundle, revision: account.revision, retention:accountRetention(account), ...publicAccount(account) });
  }

  // Explicit foreground events only: no background heartbeat location tracking.
  // lastLogin is the existing durable column; it now holds last foreground use.
  if (path === '/api/account/foreground' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    if (!await rateLimited(`account-foreground:${d.accountId}`, 1, 10 * 1000)) {
      account.lastLogin = loginLocation(ip, headers?.['user-agent']);
      noteAccountClient(account, detectClientKind(headers?.['user-agent']));
      account.lastActiveAt = Date.now();
      account.reclaimWarnings = [];
      await persistAccount(d.accountId);
    }
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true });
  }

  // Lightweight authentication preflight for actions such as Status video
  // processing. It avoids downloading the encrypted account bundle merely
  // to discover that another device has replaced this session.
  if (path === '/api/account/session-check' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    if (!authenticateAccountSession(d.accountId, d.sessionToken)) return resErr(res, 'Your Vaultlix session has expired.', 401);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true });
  }

  if (path === '/api/account/recovery-candidates' && method === 'POST') {
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    const stored = postgresEnabled
      ? await postgresStore.loadAccountBundleHistory(d.accountId, 4)
      : (Array.isArray(account.bundleHistory) ? account.bundleHistory.slice(0, 4) : []);
    const candidates = stored.filter(item => Number.isInteger(Number(item?.revision))
      && validEncryptedField(item?.bundle, ACCOUNT_BUNDLE_MAX_BYTES))
      .map(item => ({ revision:Number(item.revision), bundle:item.bundle, createdAt:Number(item.createdAt) || 0 }));
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, candidates });
  }

  // One authenticated foreground/reconnect catch-up replaces one request per
  // conversation. Room credentials are supplied by the device and validated
  // independently, preserving the account file's no-readable-social-graph
  // property. The response is an invalidation index; changed rooms are then
  // fetched through the existing E2E room sync path.
  if (path === '/api/inbox/sync' && method === 'POST') {
    if (!validAccountId(d.accountId) || !authenticateAccountSession(d.accountId, d.sessionToken)) {
      return resErr(res, 'Your Vaultlix session has expired.', 401);
    }
    if (!Array.isArray(d.conversations) || d.conversations.length > 20) {
      return resErr(res, 'Invalid inbox subscription.', 400);
    }
    const updates = [];
    for (const item of d.conversations) {
      if (!item || typeof item.code !== 'string' || typeof item.token !== 'string') continue;
      const code = item.code.toLowerCase().trim();
      const room = await ensureConversationLoaded(code);
      if (!room) { updates.push({ code, roomGone:true }); continue; }
      if (!room.members.has(item.token)) continue;
      const lastSeq = Number.parseInt(item.lastSeq || 0, 10);
      const lastReceiptSeq = Number.parseInt(item.lastReceiptSeq || 0, 10);
      const hasReadReceiptCursor = item.lastReadReceiptSeq !== undefined;
      const lastReadReceiptSeq = Number.parseInt(item.lastReadReceiptSeq || 0, 10);
      const lastReactionSeq = Number.parseInt(item.lastReactionSeq || 0, 10);
      const lastDeletionSeq = Number.parseInt(item.lastDeletionSeq || 0, 10);
      const pendingReceiptIds = pendingReceiptIdSet(item.pendingReceiptIds, 8);
      const receiptChanged = room.msgs.some(msg => msg.type === 'message' && messageFromToken(msg, item.token) &&
        msg.deliveredAt && (pendingReceiptIds.has(msg.id) || msg.seq > lastReceiptSeq || (msg.readAt && (hasReadReceiptCursor ? msg.seq > lastReadReceiptSeq : !msg.readReported))));
      const peerMessageChanged = room.msgs.some(msg => msg.seq > lastSeq && !msg.deleted && !messageFromToken(msg, item.token));
      const activity = peerActivity(room, item.token);
      const typing = activity !== null;
      updates.push({
        code,
        changed: peerMessageChanged || room.reactionSeq > lastReactionSeq ||
          room.deletionSeq > lastDeletionSeq || (room.clearedAt || 0) > Number(item.lastKnownClearedAt || 0) || receiptChanged,
        typing,
        ...(activity ? { activity } : {}),
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    const sharedSequence = await realtimeCoordinator.currentInboxSequence(d.accountId);
    return res200(res, { ok:true, sequence:sharedSequence ?? inboxSequenceByAccount.get(d.accountId) ?? 0, updates });
  }

  if (path === '/api/account/logout' && method === 'POST') {
    const account = validAccountId(d.accountId) ? accounts.get(d.accountId) : null;
    if (account && typeof d.sessionToken === 'string') {
      const tokenHash = crypto.createHash('sha256').update(d.sessionToken).digest('hex');
      account.sessions = (account.sessions || []).filter(s => s.tokenHash !== tokenHash);
      await persistAccount(d.accountId);
    }
    return res200(res, { ok: true });
  }

  // Authenticated, account-wide erasure. Removing the record invalidates
  // every session at once and permanently discards the encrypted account
  // bundle and recovery material. Room destruction remains room-token
  // scoped through /api/close so this endpoint cannot become a vault oracle.
  if (path === '/api/account/delete' && method === 'POST') {
    if (await rateLimited(`account-delete:${ip}`, 5, 60 * 60 * 1000)) return resErr(res, 'Too many account deletion attempts — try again later.', 429);
    if (!validAccountId(d.accountId)) return resErr(res, 'Not signed in.', 401);
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your Vaultlix session has expired.', 401);
    for (const group of await groupStore.listFor(d.accountId)) {
      if (group.ownerId === d.accountId) {
        const memberIds = group.members.filter(member => member.active && member.accountId !== d.accountId).map(member => member.accountId);
        await deletePrivateGroupAttachments(group.id);
        await groupStore.remove(group.id, d.accountId);
        for (const memberId of memberIds) publishInboxAccount(memberId, 'group-update', { groupId:group.id });
      } else {
        await groupStore.leave(group.id, d.accountId);
        publishInboxAccount(group.ownerId, 'group-update', { groupId:group.id });
      }
    }
    await releaseAccountNumber(d.accountId, account, 'account-deleted');
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok: true });
  }

  if (path === '/api/private-invites/create' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    if (await rateLimited(`private-invite-create:${d.accountId}`, 20, 60 * 60 * 1000)) return resErr(res, 'Too many invitations — try again later.', 429);
    const now = Date.now();
    account.privateInvites = normalizePrivateInvites(account.privateInvites, now);
    while (account.privateInvites.length >= PRIVATE_INVITE_MAX_ACTIVE) {
      const removed = account.privateInvites.shift();
      if (removed) privateInviteCodes.delete(removed.code);
    }
    const code = generatePrivateInviteCode();
    const invite = { code, createdAt:now, expiresAt:now + PRIVATE_INVITE_TTL_MS };
    account.privateInvites.push(invite);
    privateInviteCodes.set(code, d.accountId);
    noteActivation(account, 'inviteCreatedAt', now);
    await persistAccount(d.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, code, expiresAt:invite.expiresAt, url:`https://vaultlix.com/invite/${code}` });
  }

  if (path === '/api/account/activation' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    const fields = { invite_shared:'inviteSharedAt', first_message:'firstMessageAt' };
    const field = fields[d.event];
    if (!field) return resErr(res, 'Invalid activation event.', 400);
    if (noteActivation(account, field)) await persistAccount(d.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true });
  }

  if (path.startsWith('/api/profile/') && method === 'GET') {
    const retryAfter = await profileLookupRetryAfter(headers, ip);
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter));
      res.setHeader('Cache-Control', 'no-store');
      return resErr(res, 'Too many lookups. Please wait before trying again.', 429);
    }
    const found = accountByPrivateNumber(decodeURIComponent(path.slice('/api/profile/'.length)));
    if (!found) return resErr(res, 'Vaultlix Private Number not found.', 404);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, profile:publicAccount(found.account) });
  }

  if (path.startsWith('/api/profile-share/') && method === 'GET') {
    const retryAfter = await profileLookupRetryAfter(headers, ip);
    if (retryAfter) {
      res.setHeader('Retry-After', String(retryAfter));
      res.setHeader('Cache-Control', 'no-store');
      return resErr(res, 'Too many lookups. Please wait before trying again.', 429);
    }
    const code = decodeURIComponent(path.slice('/api/profile-share/'.length));
    const privateInvitation = accountByPrivateInviteCode(code);
    const found = privateInvitation || accountByProfileShareCode(code);
    if (!found) return resErr(res, 'Vaultlix profile link not found.', 404);
    if (privateInvitation && noteActivation(privateInvitation.account, 'inviteOpenedAt')) await persistAccount(privateInvitation.accountId);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, {
      ok:true,
      profile:{ ...publicAccount(found.account), ...(privateInvitation ? { privateInvitation:true, inviteCode:privateInvitation.invite.code } : {}) },
    });
  }

  if (path === '/api/private-invites/redeem' && method === 'POST') {
    const recipient = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!recipient) return resErr(res, 'Your session has expired.', 401);
    if (await rateLimited(`private-invite-redeem:${d.accountId}`, 20, 60 * 60 * 1000)) return resErr(res, 'Too many invitation attempts — try again later.', 429);
    const found = accountByPrivateInviteCode(d.inviteCode);
    if (!found) return resErr(res, 'This invitation has expired or was already used.', 404);
    if (found.accountId === d.accountId) return resErr(res, 'You cannot use your own invitation.', 400);
    if (await safetyStore.isSuspended(d.accountId) || await safetyStore.isSuspended(found.accountId) || await safetyStore.blocked(d.accountId, found.accountId)) return resErr(res, 'This connection is unavailable.', 403);

    // The safety checks above are asynchronous. Another recipient may have
    // redeemed the same code while this request was waiting, so claim it
    // again immediately before the first state change. No await occurs
    // between this check and removing the code from the live index.
    const liveFound = accountByPrivateInviteCode(d.inviteCode);
    if (!liveFound || liveFound.invite !== found.invite) return resErr(res, 'This invitation has expired or was already used.', 404);

    const now = Date.now();
    const inviter = found.account;
    noteActivation(inviter, 'inviteRedeemedAt', now);
    noteActivation(recipient, 'joinedFromInviteAt', now);
    recipient.connectionRequests = compactConnectionRequests(recipient.connectionRequests, now);
    inviter.connectionRequests = compactConnectionRequests(inviter.connectionRequests, now);
    const samePair = request =>
      (request.senderAccountId === found.accountId && request.recipientAccountId === d.accountId) ||
      (request.recipientAccountId === found.accountId && request.senderAccountId === d.accountId);
    const accepted = (recipient.connectionRequests || []).find(request => samePair(request) && request.status === 'accepted');

    found.invite.usedAt = now;
    found.invite.usedBy = d.accountId;
    privateInviteCodes.delete(found.invite.code);
    if (accepted) {
      noteActivation(inviter, 'connectedAt', now);
      noteActivation(recipient, 'connectedAt', now);
      await Promise.all([persistAccount(found.accountId), persistAccount(d.accountId)]);
      return res200(res, { ok:true, status:'connected', requestId:accepted.id, inviteUrl:accepted.inviteUrl || null });
    }

    let request = (recipient.connectionRequests || []).find(item => samePair(item) && item.status === 'pending' && item.senderAccountId === found.accountId);
    if (!request) {
      // A previous ordinary request in the opposite direction still needed
      // the inviter to accept. This private link is that inviter's explicit
      // advance approval, so replace the pending mirrors with the approved
      // direction before presenting Connect to the recipient.
      const reversed = (recipient.connectionRequests || []).find(item => samePair(item) && item.status === 'pending');
      if (reversed) {
        recipient.connectionRequests = recipient.connectionRequests.filter(item => item.id !== reversed.id);
        inviter.connectionRequests = inviter.connectionRequests.filter(item => item.id !== reversed.id);
      }
      request = {
        id:uid(),
        senderAccountId:found.accountId,
        senderPrivateNumber:inviter.privateNumber,
        senderDisplayName:inviter.displayName,
        recipientAccountId:d.accountId,
        recipientPrivateNumber:recipient.privateNumber,
        recipientDisplayName:recipient.displayName,
        direction:'incoming',
        status:'pending',
        createdAt:now,
        expiresAt:now + CONNECTION_REQUEST_TTL_MS,
      };
      const inviterPreKey = normalizeInboxKey(inviter.inboxKey);
      if (inviterPreKey) {
        request.conversationPreKeyVersion = 1;
        request.senderConversationPreKey = inviterPreKey;
      }
      recipient.connectionRequests.push(request);
      inviter.connectionRequests.push({ ...request, direction:'outgoing', introCount:0 });
    }
    await Promise.all([persistAccount(d.accountId), persistAccount(found.accountId)]);
    publishInboxAccount(d.accountId, 'connection-request');
    return res200(res, {
      ok:true,
      status:'ready',
      request:{
        id:request.id,
        direction:'incoming',
        status:'pending',
        senderPrivateNumber:request.senderPrivateNumber,
        senderDisplayName:request.senderDisplayName,
        senderProfileImage:normalizeProfileImage(inviter.profileImage) || null,
        recipientPrivateNumber:request.recipientPrivateNumber,
        recipientDisplayName:request.recipientDisplayName,
        conversationPreKeyVersion:request.conversationPreKeyVersion,
        senderConversationPreKey:request.senderConversationPreKey,
      },
    });
  }

  if (path === '/api/status/publish' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    if (await safetyStore.isSuspended(d.accountId)) return resErr(res, 'This account cannot publish updates.', 403);
    if (await rateLimited(`status-publish:${d.accountId}`, 20, 60 * 60 * 1000)) return resErr(res, 'Too many updates. Try again later.', 429);
    if (!Array.isArray(d.entries) || d.entries.length < 1 || d.entries.length > 100) return resErr(res, 'Choose at least one friend.', 400);
    const recipients = new Set();
    const entries = [];
    for (const entry of d.entries) {
      const recipientId = acceptedStatusRecipient(d.accountId, entry?.code);
      const ciphertext = typeof entry?.ciphertext === 'string' ? entry.ciphertext : '';
      if (!/^v:[A-Za-z0-9+/=]{20,700000}$/.test(ciphertext)) {
        return resErr(res, 'This encrypted update is invalid.', 400);
      }
      if (!recipientId || recipients.has(recipientId)) continue;
      if (await safetyStore.blocked(d.accountId, recipientId)) continue;
      recipients.add(recipientId);
      entries.push({ recipientId, code:String(entry.code).toLowerCase(), ciphertext });
    }
    if (!entries.length) return resErr(res, 'No eligible friends were selected.', 400);
    let pendingMedia = null;
    if (d.mediaId != null) {
      if (!objectStorageEnabled || !postgresEnabled || !validAttachmentId(d.mediaId)) return resErr(res, 'This encrypted status video is invalid.', 400);
      pendingMedia = await postgresStore.pendingStatusMedia(d.accountId, d.mediaId);
      if (!pendingMedia) return resErr(res, 'This encrypted status video has expired. Select it again.', 400);
      const uploadedSize = await objectStorage.sizeOf(pendingMedia.objectKey).catch(() => null);
      if (uploadedSize !== pendingMedia.size) return resErr(res, 'The encrypted status video did not finish uploading.', 400);
    }
    const item = await statusStore.publish(d.accountId, entries, Date.now(), pendingMedia?.id || null);
    if (pendingMedia && !await postgresStore.attachStatusMedia(d.accountId, pendingMedia.id, item.expiresAt)) {
      await statusStore.remove(item.id, d.accountId).catch(() => {});
      return resErr(res, 'Could not attach the encrypted status video.', 409);
    }
    for (const recipientId of recipients) publishInboxAccount(recipientId, 'status-update');
    return res200(res, { ok:true, id:item.id, createdAt:item.createdAt, expiresAt:item.expiresAt });
  }

  if (path === '/api/status/feed' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    const feed = [];
    for (const item of await statusStore.listFor(d.accountId)) {
      const own = item.authorId === d.accountId;
      const entry = own ? item.entries[0]
        : item.entries.find(candidate => candidate.recipientId === d.accountId);
      if (!entry) continue;
      const author = accounts.get(item.authorId);
      if (!author || (!own && (await safetyStore.isSuspended(item.authorId) ||
          await safetyStore.blocked(d.accountId, item.authorId)))) continue;
      feed.push({
        id:item.id, own, code:entry.code, ciphertext:entry.ciphertext, mediaId:item.mediaId || null,
        authorName:author.displayName, authorPrivateNumber:author.privateNumber,
        authorProfileImage:normalizeProfileImage(author.profileImage) || null,
        createdAt:item.createdAt, expiresAt:item.expiresAt,
        viewers:own ? item.viewers.map(viewer => {
          const profile = accounts.get(viewer.accountId);
          return profile ? { displayName:profile.displayName, profileImage:normalizeProfileImage(profile.profileImage) || null, viewedAt:viewer.viewedAt } : null;
        }).filter(Boolean) : undefined,
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, feed });
  }

  if (path === '/api/status/view' && method === 'POST') {
    if (!authenticateAccountSession(d.accountId, d.sessionToken)) return resErr(res, 'Your session has expired.', 401);
    if (typeof d.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(d.id)) return resErr(res, 'Invalid update.', 400);
    await statusStore.markViewed(d.id, d.accountId);
    return res200(res, { ok:true });
  }

  if (path === '/api/status/delete' && method === 'POST') {
    if (!authenticateAccountSession(d.accountId, d.sessionToken)) return resErr(res, 'Your session has expired.', 401);
    const owned = await statusStore.owned(String(d.id || ''), d.accountId);
    if (!await statusStore.remove(String(d.id || ''), d.accountId)) return resErr(res, 'Update not found.', 404);
    if (owned?.mediaId && objectStorageEnabled && postgresEnabled) {
      const media = await postgresStore.statusMedia(owned.mediaId).catch(() => null);
      if (media) await objectStorage.delete(media.objectKey).catch(() => {});
      await postgresStore.deleteStatusMediaRecord(owned.mediaId).catch(() => {});
    }
    return res200(res, { ok:true });
  }

  if (path === '/api/status/media/prepare' && method === 'POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res, 'Encrypted status media is temporarily unavailable.', 503);
    if (!authenticateAccountSession(d.accountId, d.sessionToken)) return resErr(res, 'Your session has expired.', 401);
    const size = Number(d.size);
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_STATUS_MEDIA_BYTES) return resErr(res, 'This video is too large to encrypt and upload.', 400);
    if (await rateLimited(`status-media:${d.accountId}`, 12, 10 * 60 * 1000)) return resErr(res, 'Uploading too many status videos. Try again shortly.', 429);
    const mediaId = crypto.randomUUID();
    const objectKey = statusMediaObjectKey(d.accountId, mediaId);
    const createdAt = Date.now();
    const created = await postgresStore.createPendingStatusMedia(d.accountId, {
      id:mediaId, objectKey, size, createdAt, expiresAt:createdAt + STATUS_MEDIA_UPLOAD_TTL_MS,
    });
    if (!created) return resErr(res, 'Could not prepare encrypted status media.', 409);
    try {
      const uploadUrl = await objectStorage.createUploadUrl(objectKey);
      return res200(res, { mediaId, uploadUrl, contentType:'application/octet-stream' });
    } catch (error) {
      await postgresStore.deleteStatusMediaRecord(mediaId).catch(() => {});
      return resErr(res, 'Could not prepare encrypted status media.', 503);
    }
  }

  if (path === '/api/status/media/download' && method === 'POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res, 'Encrypted status media is temporarily unavailable.', 503);
    if (!authenticateAccountSession(d.accountId, d.sessionToken)) return resErr(res, 'Your session has expired.', 401);
    if (!validAttachmentId(d.mediaId) || !await statusStore.canAccessMedia(d.accountId, d.mediaId)) return resErr(res, 'Status media not found.', 404);
    const media = await postgresStore.statusMedia(d.mediaId);
    if (!media) return resErr(res, 'Status media not found.', 404);
    try {
      return res200(res, { downloadUrl:await objectStorage.createDownloadUrl(media.objectKey), size:media.size });
    } catch (_) {
      return resErr(res, 'Could not open encrypted status media.', 503);
    }
  }

  // Same-origin encrypted streaming avoids WebView/browser CORS failures on
  // private signed bucket URLs. Authorization is rechecked before every
  // stream, and the server relays ciphertext only; decryption stays local.
  if (path === '/api/status/media/content' && method === 'POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res, 'Encrypted status media is temporarily unavailable.', 503);
    if (!authenticateAccountSession(d.accountId, d.sessionToken)) return resErr(res, 'Your session has expired.', 401);
    if (!validAttachmentId(d.mediaId) || !await statusStore.canAccessMedia(d.accountId, d.mediaId)) return resErr(res, 'Status media not found.', 404);
    const media = await postgresStore.statusMedia(d.mediaId);
    if (!media || !Number.isSafeInteger(media.size) || media.size < 1 || media.size > MAX_STATUS_MEDIA_BYTES) return resErr(res, 'Status media not found.', 404);
    try {
      const object = await objectStorage.open(media.objectKey);
      const size = Number(object.ContentLength);
      const body = object.Body;
      if (!Number.isSafeInteger(size) || size !== media.size || !body || typeof body.pipe !== 'function') {
        body?.destroy?.();
        return resErr(res, 'Encrypted status media is incomplete.', 409);
      }
      res.writeHead(200, {
        'Content-Type':'application/octet-stream',
        'Content-Length':String(size),
        'Cache-Control':'private, no-store',
      });
      body.once('error', () => res.destroy());
      res.once('close', () => body.destroy?.());
      body.pipe(res);
      return;
    } catch (_) {
      if (!res.headersSent) return resErr(res, 'Could not open encrypted status media.', 503);
      res.destroy();
      return;
    }
  }

  if (path === '/api/status/report' && method === 'POST') {
    if (!authenticateAccountSession(d.accountId, d.sessionToken)) return resErr(res, 'Your session has expired.', 401);
    const item = (await statusStore.listFor(d.accountId)).find(candidate => candidate.id === d.id && candidate.authorId !== d.accountId);
    if (!item) return resErr(res, 'Update not found.', 404);
    const details = typeof d.details === 'string' ? d.details.trim().slice(0, 500) : '';
    await safetyStore.add({ reason:'Status content', details, messages:[], reporterAccountId:d.accountId, reportedAccountId:item.authorId, statusId:item.id });
    return res200(res, { ok:true });
  }

  if (path === '/api/connections/request' && method === 'POST') {
    if (await rateLimited(`connection-request:${ip}`, 20, 60 * 60 * 1000)) return resErr(res, 'Too many requests — try again later.', 429);
    const sender = authenticateAccountSession(d.accountId, d.sessionToken);
    const recipient = accountByPrivateNumber(d.privateNumber);
    if (!sender) return resErr(res, 'Your session has expired.', 401);
    if (!recipient) return resErr(res, 'Vaultlix Private Number not found.', 404);
    if (recipient.accountId === d.accountId) return resErr(res, 'You cannot request yourself.', 400);
    const introMessage = d.intro === undefined || d.intro === null ? null : normalizeIntroMessage(d.intro);
    const senderConversationPreKey = d.conversationPreKeyVersion === 1 ? normalizeInboxKey(sender.inboxKey) : null;
    if (d.intro !== undefined && d.intro !== null && !introMessage) return resErr(res, 'Invalid message.', 400);
    if (await safetyStore.isSuspended(d.accountId) || await safetyStore.isSuspended(recipient.accountId) || await safetyStore.blocked(d.accountId, recipient.accountId)) return resErr(res, 'This connection is unavailable.', 403);
    const now = Date.now();
    // Accepted relationships are durable. Quick Connect must classify the
    // pair before creating anything, regardless of who originally sent the
    // request; otherwise opening the same WhatsApp link later creates a
    // second request between people who already have a conversation.
    recipient.account.connectionRequests = compactConnectionRequests(recipient.account.connectionRequests, now);
    const samePair = r =>
      (r.senderAccountId === d.accountId && r.recipientAccountId === recipient.accountId) ||
      (r.recipientAccountId === d.accountId && r.senderAccountId === recipient.accountId);
    const acceptedRelationship = recipient.account.connectionRequests.find(r => samePair(r) && r.status === 'accepted');
    let replacedRelationship = false;
    if (acceptedRelationship) {
      if (d.replaceExisting === true) {
        // A verified key mismatch can leave the durable account relationship
        // marked accepted even though the associated E2EE room is no longer
        // usable. Replacement is never automatic: an authenticated member
        // explicitly requests it, and the other person must consent again.
        replacedRelationship = true;
        acceptedRelationship.status = 'replaced';
        acceptedRelationship.respondedAt = now;
        const senderMirror = (sender.connectionRequests || []).find(r => r.id === acceptedRelationship.id);
        if (senderMirror) { senderMirror.status = 'replaced'; senderMirror.respondedAt = now; }
      } else {
        let conversationAvailable = false;
        try {
          const invitePath = new URL(acceptedRelationship.inviteUrl || '').pathname;
          const inviteCode = invitePath.match(/^\/join\/([a-z0-9-]+)\/?$/i)?.[1]?.toLowerCase() || null;
          conversationAvailable = !!inviteCode && (
            rooms.has(inviteCode) || await postgresStore.conversationExists(inviteCode)
          );
        } catch (_) {}
        return res200(res, {
          ok:true,
          requestId:acceptedRelationship.id,
          status:'connected',
          // Both authenticated participants already received this invitation
          // when the relationship was accepted. Returning it again lets a
          // device locate the matching session inside its client-encrypted
          // account backup without exposing room membership credentials.
          inviteUrl:acceptedRelationship.inviteUrl || null,
          // An accepted account relationship can outlive its encrypted room
          // after an explicit erase or a failed legacy deployment. Clients
          // must not restore stale credentials and then present the roomGone
          // response as a fresh deletion; they should request a new,
          // consent-based secure connection instead.
          conversationAvailable,
        });
      }
    }
    const relationship = recipient.account.connectionRequests.find(r => samePair(r) && r.status === 'pending');
    if (relationship?.status === 'pending') {
      const needsResponse = relationship.senderAccountId === recipient.accountId;
      let conversationPreKeyUpgraded = false;
      // A current sender can upgrade its still-pending request with an
      // account-backed ECDH pre-key. This lets the recipient finish the E2E
      // handshake immediately on Accept, even while the sender is offline.
      // Older clients omit the version and keep the established join-time
      // handshake, so mixed app versions never derive different keys.
      if (!needsResponse && senderConversationPreKey && !relationship.senderConversationPreKey) {
        relationship.conversationPreKeyVersion = 1;
        relationship.senderConversationPreKey = senderConversationPreKey;
        const mirror = (sender.connectionRequests || []).find(r => r.id === relationship.id);
        if (mirror) {
          mirror.conversationPreKeyVersion = 1;
          mirror.senderConversationPreKey = senderConversationPreKey;
        }
        conversationPreKeyUpgraded = true;
      }
      // More messages while the first request waits: up to REQUEST_INTRO_MAX in total, and
      // only from the person who sent it. Nothing resets until the other person replies.
      if (introMessage && !needsResponse) {
        const sent = Array.isArray(relationship.intro) ? relationship.intro : [];
        if (sent.length >= REQUEST_INTRO_MAX) return resErr(res, `You can send ${REQUEST_INTRO_MAX} messages until they reply.`, 429);
        relationship.intro = [...sent, { ...introMessage, at:now }];
        const mirror = (sender.connectionRequests || []).find(r => r.id === relationship.id);
        if (mirror) mirror.introCount = relationship.intro.length;
        await Promise.all([persistAccount(d.accountId), persistAccount(recipient.accountId)]);
        publishInboxAccount(recipient.accountId, 'connection-request');
      }
      // Older deployments could leave only one side of a pending request
      // after an interrupted persistence cycle. Returning "pending" without
      // repairing the caller's mirror made the request reach the recipient
      // while remaining invisible in the sender's inbox. Rebuild the missing
      // authenticated copy idempotently before responding.
      const senderMirror = (sender.connectionRequests || []).find(r => r.id === relationship.id);
      const senderDirection = needsResponse ? 'incoming' : 'outgoing';
      if (!senderMirror) {
        sender.connectionRequests = compactConnectionRequests(sender.connectionRequests, now);
        const { intro: _repairIntro, ...relationshipForSender } = relationship;
        sender.connectionRequests.push({
          ...relationshipForSender,
          direction:senderDirection,
          introCount:Array.isArray(relationship.intro) ? relationship.intro.length : 0,
        });
        await persistAccount(d.accountId);
      } else if (senderMirror.direction !== senderDirection) {
        senderMirror.direction = senderDirection;
        await persistAccount(d.accountId);
      }
      if (conversationPreKeyUpgraded) await Promise.all([persistAccount(d.accountId), persistAccount(recipient.accountId)]);
      return res200(res, { ok:true, requestId:relationship.id, status:needsResponse ? 'action_required' : 'pending', introCount:Array.isArray(relationship.intro) ? relationship.intro.length : 0 });
    }
    // A reopened chat (the pair already had an accepted relationship) is a replacement and is
    // never held back by the privacy choice or the cooldown. A genuinely new request is.
    if (!replacedRelationship) {
      const refusal = requestPolicyRefusal(recipient.account);
      if (refusal) return resErr(res, refusal, 403);
      // After a decline the sender is told nothing: the request simply is not delivered.
      if (declinedRecently(recipient.account, d.accountId, now)) {
        return res200(res, { ok:true, requestId:uid(), status:'pending', introCount:0 });
      }
    }
    const request = { id:uid(), senderAccountId:d.accountId, senderPrivateNumber:sender.privateNumber, senderDisplayName:sender.displayName, recipientAccountId:recipient.accountId, recipientPrivateNumber:recipient.account.privateNumber, recipientDisplayName:recipient.account.displayName, direction:'incoming', status:'pending', createdAt:now, expiresAt:now + CONNECTION_REQUEST_TTL_MS };
    if (senderConversationPreKey) {
      request.conversationPreKeyVersion = 1;
      request.senderConversationPreKey = senderConversationPreKey;
    }
    if (introMessage) request.intro = [{ ...introMessage, at:now }];
    recipient.account.connectionRequests.push(request);
    sender.connectionRequests = compactConnectionRequests(sender.connectionRequests, now);
    // The sender's copy keeps only how many messages were sent, never the ciphertext.
    const { intro: _intro, ...requestForSender } = request;
    sender.connectionRequests.push({ ...requestForSender, direction:'outgoing', introCount:request.intro ? request.intro.length : 0 });
    await Promise.all([persistAccount(d.accountId), persistAccount(recipient.accountId)]);
    publishInboxAccount(recipient.accountId, 'connection-request');
    const requestPushPayload = JSON.stringify({
      title:'Vaultlix',
      body:`${sender.displayName} sent you a connection request`,
      tag:`connection-request-${request.id}`,
      connectionRequest:true,
      requestId:request.id,
    });
    for (const destination of recipient.account.pushDestinations || []) {
      sendMemberPush(destination, requestPushPayload, { urgency:'high', TTL:3600, label:'connection request' });
    }
    return res200(res, { ok:true, requestId:request.id, status:'pending', introCount:request.intro ? request.intro.length : 0 });
  }

  if (path === '/api/account/native-push-subscribe' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    if (await rateLimited(`account-native-push:${d.accountId}`, 20, 60 * 1000)) return resErr(res, 'Too many notification updates.', 429);
    const deviceHash = accountDeviceHash(d.deviceId);
    let destination;
    if (d.platform === 'android') {
      const fcmToken = validateFcmToken(d.deviceToken);
      if (!fcmToken) return resErr(res, 'Invalid device token.', 400);
      destination = { platform:'android', fcmToken, deviceHash, updatedAt:Date.now(), tone:storedMessageTone(d.tone), announcementPushVersion:Number(d.announcementPushVersion) >= 1 ? 1 : 0 };
    } else if (d.platform === 'ios') {
      const apnsToken = validateApnsToken(d.deviceToken);
      if (!apnsToken) return resErr(res, 'Invalid device token.', 400);
      if (d.environment !== 'sandbox' && d.environment !== 'production') return resErr(res, 'Invalid APNs environment.', 400);
      destination = { platform:'ios', apnsToken, apnsEnvironment:d.environment, apnsAlertsEnabled:d.alertsEnabled !== false, deviceHash, updatedAt:Date.now(), tone:storedMessageTone(d.tone) };
    } else {
      return resErr(res, 'Invalid native platform.', 400);
    }
    const token = destination.fcmToken || destination.apnsToken;
    account.pushDestinations = (account.pushDestinations || [])
      .filter(item => (item.fcmToken || item.apnsToken) !== token)
      .concat(destination)
      .slice(-10);
    noteAccountClient(account, destination.platform);
    await persistAccount(d.accountId);
    return res200(res, { ok:true });
  }

  // POST /api/account/inbox-key — publish (or read) this account's public inbox key.
  // The first key wins: a different key is only accepted with replace:true, which a
  // device sends only when it has no copy of the private half (bundle lost).
  if (path === '/api/account/inbox-key' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    if (await rateLimited(`inbox-key:${d.accountId}`, 30, 60 * 1000)) return resErr(res, 'Too many key updates.', 429);
    res.setHeader('Cache-Control', 'no-store');
    if (d.publicKey === undefined) return res200(res, { ok:true, inboxKey:normalizeInboxKey(account.inboxKey) });
    const publicKey = normalizeInboxKey(d.publicKey);
    if (!publicKey) return resErr(res, 'Invalid inbox key.', 400);
    const existing = normalizeInboxKey(account.inboxKey);
    if (existing && (existing.x !== publicKey.x || existing.y !== publicKey.y) && d.replace !== true) {
      return res200(res, { ok:true, accepted:false, inboxKey:existing });
    }
    account.inboxKey = publicKey;
    await persistAccount(d.accountId);
    return res200(res, { ok:true, accepted:true, inboxKey:publicKey });
  }

  // POST /api/account/request-policy — who may send this account new requests.
  if (path === '/api/account/request-policy' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    if (await rateLimited(`request-policy:${d.accountId}`, 30, 60 * 1000)) return resErr(res, 'Too many changes.', 429);
    res.setHeader('Cache-Control', 'no-store');
    if (d.policy === undefined) return res200(res, { ok:true, policy:normalizeRequestPolicy(account.requestPolicy) });
    if (!REQUEST_POLICIES.has(d.policy)) return resErr(res, 'Invalid choice.', 400);
    account.requestPolicy = d.policy;
    await persistAccount(d.accountId);
    return res200(res, { ok:true, policy:d.policy });
  }

  // POST /api/connections/prepare — what a sender needs before writing to someone:
  // that person's public inbox key (null when they have not published one yet, for
  // example an older app version). Same refusals as sending a request.
  if (path === '/api/connections/prepare' && method === 'POST') {
    const sender = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!sender) return resErr(res, 'Your session has expired.', 401);
    if (await rateLimited(`connection-prepare:${d.accountId}`, 60, 60 * 60 * 1000)) return resErr(res, 'Too many requests — try again later.', 429);
    const recipient = accountByPrivateNumber(d.privateNumber);
    if (!recipient) return resErr(res, 'Vaultlix Private Number not found.', 404);
    if (recipient.accountId === d.accountId) return resErr(res, 'You cannot request yourself.', 400);
    if (await safetyStore.isSuspended(d.accountId) || await safetyStore.isSuspended(recipient.accountId) || await safetyStore.blocked(d.accountId, recipient.accountId)) return resErr(res, 'This person cannot be contacted.', 403);
    // The same refusal as sending, so nobody writes a message the request could not carry.
    const related = (recipient.account.connectionRequests || []).some(request =>
      request.status === 'accepted' && ((request.senderAccountId === d.accountId && request.recipientAccountId === recipient.accountId) ||
        (request.recipientAccountId === d.accountId && request.senderAccountId === recipient.accountId)));
    const refusal = related ? null : requestPolicyRefusal(recipient.account);
    if (refusal) return resErr(res, refusal, 403);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, inboxKey:normalizeInboxKey(recipient.account.inboxKey), introMax:REQUEST_INTRO_MAX });
  }

  if (path === '/api/connections/list' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    const now = Date.now();
    // Heal pending request mirrors left one-sided by an interrupted write in
    // an older deployment. This is deliberately done on the authenticated
    // inbox read as well as on a repeated send, so the intended recipient can
    // recover the request without asking its sender to submit it again.
    const knownRequestIds = new Set((account.connectionRequests || []).map(request => request.id));
    let recoveredRequest = false;
    for (const [peerAccountId, peerAccount] of accounts) {
      if (peerAccountId === d.accountId) continue;
      for (const request of peerAccount.connectionRequests || []) {
        if (request.status !== 'pending' || knownRequestIds.has(request.id)) continue;
        if (request.senderAccountId !== d.accountId && request.recipientAccountId !== d.accountId) continue;
        account.connectionRequests.push({
          ...request,
          direction:request.senderAccountId === d.accountId ? 'outgoing' : 'incoming',
        });
        knownRequestIds.add(request.id);
        recoveredRequest = true;
      }
    }
    // Connection requests are durable relationship records, but older rows
    // may still contain the username captured when the request was created.
    // Heal this account's copy from the linked accounts on inbox refresh so
    // a rename replaces the legacy name once and remains correct thereafter.
    let refreshedRequestIdentity = false;
    for (const request of account.connectionRequests || []) {
      // Very early relationship rows did not retain account IDs. Their
      // private numbers are stable, so use those as the migration fallback.
      const senderAccount = accounts.get(request.senderAccountId) || accountByPrivateNumber(request.senderPrivateNumber)?.account;
      const recipientAccount = accounts.get(request.recipientAccountId) || accountByPrivateNumber(request.recipientPrivateNumber)?.account;
      const currentSenderName = senderAccount?.displayName;
      const currentRecipientName = recipientAccount?.displayName;
      if (currentSenderName && request.senderDisplayName !== currentSenderName) {
        request.senderDisplayName = currentSenderName;
        refreshedRequestIdentity = true;
      }
      if (currentRecipientName && request.recipientDisplayName !== currentRecipientName) {
        request.recipientDisplayName = currentRecipientName;
        refreshedRequestIdentity = true;
      }
    }
    const previousRequestCount = (account.connectionRequests || []).length;
    account.connectionRequests = compactConnectionRequests(account.connectionRequests, now);
    if (recoveredRequest || refreshedRequestIdentity || account.connectionRequests.length !== previousRequestCount) await persistAccount(d.accountId);
    const visibleRequests = [];
    for (const r of account.connectionRequests) {
      const peer = r.senderAccountId === d.accountId ? r.recipientAccountId : r.senderAccountId;
      if (!(await safetyStore.blocked(d.accountId, peer))) visibleRequests.push(r);
    }
    return res200(res, { ok:true, requests:visibleRequests.filter(r => r.status !== 'rejected').map(({senderAccountId, recipientAccountId, intro, ...safe}) => ({
      ...safe,
      // Only the person a request was sent to receives the (encrypted) messages.
      ...(safe.direction === 'incoming' && Array.isArray(intro) ? { intro } : {}),
      senderProfileImage:normalizeProfileImage(accounts.get(senderAccountId)?.profileImage) || null,
      recipientProfileImage:normalizeProfileImage(accounts.get(recipientAccountId)?.profileImage) || null,
    })) });
  }

  if (path === '/api/connections/profiles' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    if (await rateLimited(`connection-profiles:${d.accountId}`, 30, 60 * 1000)) return resErr(res, 'Too many profile refreshes.', 429);
    const requested = Array.isArray(d.privateNumbers) ? d.privateNumbers : [];
    if (requested.length > 100) return resErr(res, 'Too many profiles requested.', 400);
    const privateNumbers = [...new Set(requested.map(normalizePrivateNumber).filter(Boolean))];
    const profiles = privateNumbers.map(privateNumber => {
      const found = accountByPrivateNumber(privateNumber);
      return found ? { privateNumber, displayName:found.account.displayName } : null;
    }).filter(Boolean);
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, { ok:true, profiles });
  }

  if (path === '/api/connections/respond' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    const request = (account.connectionRequests || []).find(r => r.id === d.requestId && r.direction === 'incoming');
    if (!request) return resErr(res, 'Request is no longer available.', 404);
    // Retried taps and retried HTTP requests must resolve to the room that
    // already won. Returning the established invitation makes acceptance
    // idempotent and avoids converting a harmless retry into an orphan room.
    if (request.status === 'accepted' && d.action === 'accepted' && request.inviteUrl) {
      return res200(res, { ok:true, status:'accepted', inviteUrl:request.inviteUrl, repeated:true });
    }
    if (request.status !== 'pending') return resErr(res, 'Request is no longer available.', 404);
    if (await safetyStore.isSuspended(d.accountId) || await safetyStore.isSuspended(request.senderAccountId) || await safetyStore.blocked(d.accountId, request.senderAccountId)) return resErr(res, 'This connection is unavailable.', 403);
    if (!['accepted','rejected'].includes(d.action)) return resErr(res, 'Invalid response.', 400);
    request.status = d.action; request.respondedAt = Date.now();
    if (d.action === 'accepted') {
      if (typeof d.inviteUrl !== 'string' || d.inviteUrl.length > 512 || !/^https:\/\/vaultlix\.com\/join\/[a-z0-9-]+(?:#k=[A-Za-z0-9_-]{22})?$/.test(d.inviteUrl)) return resErr(res, 'A secure conversation invitation is required.', 400);
      request.inviteUrl = d.inviteUrl;
    }
    const sender = accounts.get(request.senderAccountId);
    const outgoing = (sender?.connectionRequests || []).find(r => r.id === request.id);
    if (outgoing) { outgoing.status=request.status; outgoing.respondedAt=request.respondedAt; if (request.inviteUrl) outgoing.inviteUrl=request.inviteUrl; }
    if (d.action === 'accepted') {
      noteActivation(account, 'connectedAt', request.respondedAt);
      noteActivation(sender, 'connectedAt', request.respondedAt);
    }
    await Promise.all([persistAccount(d.accountId), request.senderAccountId ? persistAccount(request.senderAccountId) : Promise.resolve()]);
    publishInboxAccount(request.senderAccountId, 'connection-response');
    return res200(res, { ok:true, status:request.status, inviteUrl:request.inviteUrl || null });
  }

  // The sender withdraws a request nobody has answered yet. Both mirrors are removed, so the
  // recipient's copy (and the encrypted messages on it) disappear. Nothing is recorded against
  // either account: unlike a rejection this starts no cooldown, so the sender can ask again.
  if (path === '/api/connections/cancel' && method === 'POST') {
    const account = authenticateAccountSession(d.accountId, d.sessionToken);
    if (!account) return resErr(res, 'Your session has expired.', 401);
    const request = (account.connectionRequests || []).find(r => r.id === d.requestId && r.direction === 'outgoing');
    if (!request || request.status !== 'pending') return resErr(res, 'Request is no longer available.', 404);
    const recipientId = request.recipientAccountId;
    const recipient = accounts.get(recipientId);
    account.connectionRequests = account.connectionRequests.filter(r => r.id !== request.id);
    if (recipient) recipient.connectionRequests = (recipient.connectionRequests || []).filter(r => r.id !== request.id);
    await Promise.all([persistAccount(d.accountId), recipient ? persistAccount(recipientId) : Promise.resolve()]);
    if (recipient) publishInboxAccount(recipientId, 'connection-cancelled');
    return res200(res, { ok:true });
  }

  // POST /api/create
  if (path==='/api/create' && method==='POST') {
    // A short-window abuse limit prevents automated room-creation floods;
    // it is not a per-account or per-device conversation allowance.
    if (await rateLimited(`create:${ip}`, 20, 10 * 60 * 1000)) {
      return resErr(res, 'Too many conversations created from this connection — try again in a few minutes.', 429);
    }
    // Hard ceiling on total concurrent rooms, independent of the byte
    // budgets above — even an empty room costs real memory (a Map entry,
    // member records), and unbounded room COUNT is a distinct DoS surface
    // from unbounded room BYTES. Rejected explicitly (clear error, logged)
    // rather than degrading silently in some other way.
    if (!postgresEnabled && rooms.size >= MAX_CONCURRENT_ROOMS) {
      console.warn(`Conversation capacity (${MAX_CONCURRENT_ROOMS}) reached — rejecting new conversation creation.`);
      return resErr(res, 'Too many active conversations right now — please try again shortly.', 503);
    }
    // The label used to BE the entire room code, with zero entropy of its
    // own — a guessable word like "family" was the whole credential for a
    // vault that (as a persistent room) never expires. It's now a memorable,
    // non-secret PREFIX only: a full random code() is appended
    // unconditionally, so a named vault gets the exact same ~41-bit floor
    // as an anonymous one — see code()'s own derivation above. Capped at 16
    // (down from 40) now that it's a prefix in front of up to
    // "-word-word-4823" rather than the whole shareable string; 40 would
    // have produced an ~80-character code at the old cap, unusable to read
    // aloud or type by hand.
    const namedLabel = d.namedCode ? d.namedCode.replace(/[^a-z0-9-]/g,'-').slice(0,16) : null;
    const namedCode = namedLabel ? `${namedLabel}-${code()}` : null;
    if (namedCode && rooms.has(namedCode)) return resErr(res,`Conversation "${namedCode}" already exists.`,409);
    const roomCode = namedCode || code();
    const token = uid();
    const name = (d.name||'Stranger').slice(0,24);
    const passwordHash = d.password ? await hashPassword(d.password) : null;
    // Anon Link ("permanent room") rooms are the same room shape as everything
    // else — the only difference is the `persistent` flag, which the TTL
    // sweep and the stale-member eviction logic below both check to exempt
    // it from the usual short-lived-room assumptions.
    const persistent = !!d.persistent;
    const createdAt = Date.now();
    const room = {
      lastActivity: createdAt,
      isNamed: !!namedCode,
      persistent,
      // Set once the second person actually joins — used for the "connected
      // since" indicator on the client, distinct from lastActivity (which
      // moves on every poll/message and wouldn't tell you when the
      // relationship itself started).
      connectedSince: null,
      // Running count of real messages ever sent through this room. Kept
      // separate from room.msgs.length because msgs is trimmed to the last
      // 100 and disappearing messages get deleted out of it entirely — this
      // counter is the only thing that still answers "how many messages
      // have these two exchanged," which the client shows for permanent
      // links as a small trust/investment signal.
      totalMessageCount: 0,
      // Timestamp of the last real message sent through this room (set only
      // in /api/send, unlike lastActivity which also moves on join/poll).
      // Used client-side to answer "has anyone actually said anything today"
      // for the daily nudge, without depending on locally-cached history.
      lastMessageAt: null,
      deleteTimer: parseInt(d.deleteTimer)||0,
      // The moment the CURRENT deleteTimer value took effect — the sweep
      // below only ever considers messages sent at or after this point, so
      // enabling/changing the timer can never retroactively delete anything
      // already in the room. Irrelevant at creation (nothing's been sent
      // yet), but kept consistent with /api/set-timer below.
      deleteTimerSetAt: createdAt,
      passwordHash,
      seq: 0,          // global message sequence counter
      reactionSeq: 0,  // separate counter so reaction updates can be synced like read receipts
      deletionSeq: 0,  // same pattern again, for "delete for everyone" — see /api/delete-message
      members: new ConversationMembers([[token, { name, pubKey: d.pubKey||null, lastSeen: createdAt, slot:1 }]]),
      msgs: [],        // { seq, id, type, from, name, content, time, ts, deliveredAt, readAt, reactions, reactionSeq }
      byteSize: 0,     // running total of msgs[].content.length — see pushRoomMsg/deleteRoomMsgContent
    };
    rooms.set(roomCode, room);
    let createdInDatabase = true;
    let databaseAtCapacity = false;
    try {
      if (postgresEnabled) {
        // Serialize creation globally so replicas cannot both observe the
        // final free capacity slot and exceed the production ceiling.
        await postgresStore.withConversationLock('__conversation-creation__', async client => {
          if (await postgresStore.countActiveConversations(client) >= MAX_CONCURRENT_ROOMS) {
            databaseAtCapacity = true;
            return;
          }
          createdInDatabase = await postgresStore.createConversation({ id:roomCode, persistent, deleteTimer:room.deleteTimer, createdAt }, client);
          if (!createdInDatabase) return;
          await postgresStore.upsertConversationMember(roomCode, 1, token, room.members.get(token), client);
          await postgresStore.saveConversation(roomCode, room, client);
        });
      }
    } catch (error) {
      evictConversationCache(roomCode);
      throw error;
    }
    if (databaseAtCapacity) {
      evictConversationCache(roomCode);
      console.warn(`MAX_CONCURRENT_ROOMS (${MAX_CONCURRENT_ROOMS}) reached — rejecting new conversation creation.`);
      return resErr(res, 'Too many active conversations right now — please try again shortly.', 503);
    }
    if (!createdInDatabase) {
      evictConversationCache(roomCode);
      return resErr(res, 'That conversation identifier is already in use. Please try again.', 409);
    }
    if (persistent) analytics.roomsCreatedPermanent++; else analytics.roomsCreatedTemporary++;
    trackAggregate(persistent ? 'vaultsPermanent' : 'vaultsTemporary');
    console.log(`Conversation created: ${logCode(roomCode)}${persistent ? ' (persistent)' : ''}`);
    // labelLength tells the client exactly where the user-typed label ends
    // and the appended random suffix begins, so it can render them
    // differently (see revealCode in client/index.html) without having to
    // re-derive the boundary by scanning for hyphens — the label itself can
    // contain one, so that would be ambiguous. null for an anonymous room:
    // the whole code is server-random, nothing to visually distinguish.
    return res200(res, { code: roomCode, token, name, deleteTimer: parseInt(d.deleteTimer)||0, persistent, labelLength: namedLabel ? namedLabel.length : null });
  }

  // TEMPORARY DIAGNOSTIC — tracing the Android legacy-unread migration
  // (commits ad6fc5d..dab456b) for a device where a cleared/never-opened
  // room's unread badge was still reappearing after a full app reopen
  // despite the migration appearing to run. The production Android
  // release WebView has no DevTools socket, so there's no way to inspect
  // this client-side; routed through here (and visible in Railway logs)
  // instead of adding a native Logcat bridge, which would need a new
  // signed build before a single data point could come back. Only
  // pseudonymized/numeric state is ever logged — logCode() is the exact
  // same room-code hash every other server log line already uses, never
  // the raw code, token, key or any message content. Remove this route
  // once the migration is confirmed working on the affected device.
  if (path === '/api/debug-log' && method === 'POST') {
    if (await rateLimited(`debug-log:${ip}`, 30, 60 * 1000)) return res200(res, { ok: false });
    const roomHash = typeof d.code === 'string' && d.code ? logCode(d.code.toLowerCase().trim()) : 'none';
    const fields = {};
    for (const key of ['event', 'storedVersion', 'pending', 'storedUnread', 'storedUnreadSystemCount',
      'storedLastSeq', 'storedLastReadSeq', 'cutoffAt', 'staleUnreadSelfHealed', 'joinSucceeded',
      'returnedBaseline', 'finalUnread', 'finalLastSeq', 'finalLastReadSeq', 'finalVersion', 'persisted',
      'messagesInRestore']) {
      const value = d[key];
      if (typeof value === 'number' || typeof value === 'boolean') fields[key] = value;
      else if (typeof value === 'string') fields[key] = value.slice(0, 40);
    }
    console.log(`UNREAD_MIGRATION roomHash=${roomHash} ${JSON.stringify(fields)}`);
    return res200(res, { ok: true });
  }

  function unreadBaselineSeqForCutoff(room, rawCutoff) {
    if (rawCutoff === undefined || rawCutoff === null) return undefined;
    const requested = Number(rawCutoff);
    if (!Number.isFinite(requested) || requested <= 0) return undefined;
    const cutoff = Math.min(Date.now(), requested);
    return (room.msgs || []).reduce((highest, message) => {
      const timestamp = new Date(message?.ts || 0).getTime() || 0;
      if (!timestamp || timestamp > cutoff || message?.deleted) return highest;
      return Math.max(highest, Number(message.seq) || 0);
    }, 0);
  }

  // POST /api/join
  if (path==='/api/join' && method==='POST') {
    const roomCode = (d.code||'').toLowerCase().trim();
    const room = await ensureConversationLoaded(roomCode);

    // Rejoin with saved token — an existing session token is itself the
    // credential for continued access, so this branch intentionally comes
    // before the password check below. Password re-verification used to
    // apply here too, which silently broke reconnecting to any
    // password-protected room: a page reload never re-sends the password
    // (it isn't kept in memory across a reload), so every reload of one of
    // these rooms was rejected as "Incorrect password" even with a
    // perfectly valid saved session.
    //
    // Deliberately checked (and returned) before the rate limit below: a
    // possessed valid token is already proof of membership, so someone with
    // a flaky connection reloading repeatedly must never be able to lock
    // themselves out of their own room.
    if (d.token && room && room.members.has(d.token)) {
      const m = room.members.get(d.token);
      m.lastSeen = Date.now();
      if (d.pubKey) m.pubKey = d.pubKey;
      // Reconnects are automatic for every locally saved vault. Treating
      // that background housekeeping as vault activity prevents temporary
      // rooms from ever reaching their 24-hour inactivity deadline.
      // peerName rides along now too — without it, a reconnecting client had
      // nothing to show in its header until its first regular poll came
      // back, which meant the raw room code sat there visibly if that poll
      // was even slightly delayed.
      let peerPubKey = null, peerName = null, peerNameCiphertext = null;
      for (const [t,mb] of room.members) if (!sameConversationToken(t, d.token)) {
        peerPubKey = mb.pubKey; peerName = mb.name; peerNameCiphertext = mb.nameCiphertext || null;
      }
      const unreadBaselineSeq = unreadBaselineSeqForCutoff(room, d.unreadCutoffAt);
      return res200(res, { code: roomCode, token: d.token, name: m.name, isReconnect: true, peerPubKey, peerName, peerNameCiphertext, deleteTimer: room.deleteTimer, persistent: !!room.persistent, connectedSince: room.connectedSince || null, totalMessageCount: room.totalMessageCount || 0, lastMessageAt: room.lastMessageAt || 0, unreadBaselineSeq });
    }

    // Everything past this point is either a fresh join or a probe for a
    // room that may not even exist — exactly the path that let the ~1.28M
    // vault-code keyspace get swept in ~20 minutes at 1000 req/s with no
    // limit at all here before this. 20/10min is generous enough that a
    // real user opening a few vaults never notices it (this app's own
    // 5-open-rooms cap is the practical ceiling anyway), but it turns that
    // sweep into something computationally infeasible. Deliberately NOT
    // tightened further — mobile carriers (India especially) put many real
    // users behind one shared CGNAT IP, and this has to stay generous
    // enough not to collide with that.
    if (await rateLimited(`join:${ip}`, 20, 10 * 60 * 1000)) {
      return resErr(res, 'Too many join attempts from this connection — try again in a few minutes.', 429);
    }

    // "Room not found" and "incorrect password" are deliberately the same
    // response — status, body, and timing — rather than distinguished the
    // way "room is full" still is below. Both mean "the credentials you
    // supplied don't open a vault"; a legitimate user who mistyped either
    // one gets the same actionable advice either way, and merging them
    // closes the enumeration oracle a differing response would otherwise
    // hand an attacker. "Room is full" stays distinct: it's only reachable
    // once the password check has already passed, so revealing it to a
    // legitimate third party is worth more than the marginal oracle it
    // leaves (the code-space itself is 2^41, already the real defense
    // against brute-forcing which codes exist at all).
    if (!room) {
      await dummyPasswordDerivation();
      return resErr(res,'Incorrect code or password.',403);
    }

    if (room.passwordHash && !(await verifyPassword(d.password, room.passwordHash))) return resErr(res,'Incorrect code or password.',403);

    // Only evict a member for staleness when the room is actually full and
    // doing so is what makes room for this new joiner — NOT as a blanket
    // sweep on every fresh-join call regardless of whether anyone needs to
    // be displaced. That unconditional sweep (with only a 30-SECOND
    // threshold) was a real bug: a member who's simply offline for a bit —
    // screen locked, phone put away, briefly backgrounded — is not "gone".
    // Rooms here live up to 4 days specifically so a real reconnect can
    // happen much later than 30 seconds from now. Evicting them the moment
    // some unrelated fresh-join request landed during that gap silently and
    // permanently broke their session: with their entry gone from
    // room.members, their own next reconnect attempt would no longer be
    // recognized either, forcing THEM through this same fresh-join path,
    // minting a brand-new token their already-running client never knew to
    // save over its old (now-orphaned) one — which is exactly the "header
    // stuck on the room code, history never loads, never self-corrects"
    // symptom reported. Only pruning when the room is genuinely at capacity
    // (2/2) removes the false-eviction case entirely; the 5-minute
    // threshold (up from 30 seconds) is still well short of the room's own
    // multi-day TTL but generous enough that it won't trip on a normal
    // reconnect gap.
    // Standing links (room.persistent) are only ever shared with the one
    // specific person the relationship is with — there's no risk of a 3rd
    // party contending for the slot the way a one-off code passed around a
    // subreddit thread might see. So a much longer stale window is safe
    // here, and safer overall: the whole promise of a link that "doesn't
    // expire" would ring hollow if the other side's membership could still
    // get silently evicted after a routine 5-minute gap.
    const STALE_MEMBER_MS = room.persistent ? 30 * 24 * 60 * 60 * 1000 : 5 * 60 * 1000;
    if (room.members.size >= 2) {
      const staleThreshold = Date.now() - STALE_MEMBER_MS;
      for (const [t, m] of room.members) {
        if (m.lastSeen < staleThreshold) {
          room.members.delete(t);
          if (postgresEnabled && m.slot) await postgresStore.deleteConversationMember(roomCode, m.slot, room.dbClient || postgresStore.pool);
        }
      }
    }
    if (room.members.size >= 2) return resErr(res,'Conversation is full.',403);
    const token = uid();
    const name = (d.name||'Stranger').slice(0,24);
    const usedSlots = new Set([...room.members.values()].map(member => member.slot).filter(Boolean));
    const slot = usedSlots.has(1) ? 2 : 1;
    const member = { name, pubKey: d.pubKey||null, lastSeen: Date.now(), slot };
    room.members.set(token, member);
    analytics.joins = (analytics.joins || 0) + 1;
    trackAggregate('joins');
    room.lastActivity = Date.now();
    // First time the second person actually shows up on a permanent room —
    // this is the "connected since" the client shows, not creation time.
    if (room.persistent && !room.connectedSince && room.members.size >= 2) {
      room.connectedSince = Date.now();
    }

    // Membership is connection state, not conversation content. Keep an id
    // for the acceptance push, but do not place "joined" in either person's
    // encrypted conversation timeline.
    const joinedEventId = uid();
    publishInboxRoom(roomCode, 'membership', { excludeToken:token });

    // The creator may have shared the invitation and moved on to another
    // vault (or locked the phone) while waiting. Notify that existing member
    // exactly when a fresh peer accepts a temporary vault. Reconnects return
    // from the earlier token branch, so they cannot produce duplicate alerts.
    const acceptedPayload = buildTemporaryVaultAcceptedPayload({
      persistent: room.persistent,
      code: roomCode,
      peerName: name,
      eventId: joinedEventId,
    });
    if (acceptedPayload) {
      for (const [memberToken, member] of room.members) {
        if (!sameConversationToken(memberToken, token) && hasPushDestination(member)) {
          sendMemberPush(member, acceptedPayload, { urgency: 'high', TTL: 3600, label: 'vault accepted' });
        }
      }
    }

    // peerName included here too now, same as the reconnect branch above —
    // if a client ever IS legitimately forced through this fresh-join path
    // (room password changed, genuinely new participant, etc.) its header
    // can resolve immediately instead of waiting on the first live poll.
    let peerPubKey = null, peerName = null, peerNameCiphertext = null;
    for (const [t,mb] of room.members) if (!sameConversationToken(t, token)) {
      peerPubKey = mb.pubKey; peerName = mb.name; peerNameCiphertext = mb.nameCiphertext || null;
    }
    console.log(`Member joined conversation ${logCode(roomCode)}`);
    const unreadBaselineSeq = unreadBaselineSeqForCutoff(room, d.unreadCutoffAt);
    return res200(res, { code: roomCode, token, name, peerPubKey, peerName, peerNameCiphertext, deleteTimer: room.deleteTimer, persistent: !!room.persistent, connectedSince: room.connectedSince || null, totalMessageCount: room.totalMessageCount || 0, lastMessageAt: room.lastMessageAt || 0, unreadBaselineSeq });
  }

  // Store a member's display name as an opaque E2E envelope only after both
  // devices have derived the conversation key. PostgreSQL never receives the
  // plaintext for new rows. Existing plaintext rows remain readable for
  // compatibility and are deliberately not migrated or rewritten here.
  if (path==='/api/member-name' && method==='POST') {
    const roomCode = String(d.code || '').toLowerCase().trim();
    const room = await ensureConversationLoaded(roomCode);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    const ciphertext = typeof d.ciphertext === 'string' ? d.ciphertext : '';
    if (!ciphertext.startsWith('v:') || ciphertext.length > 1024) return resErr(res,'Invalid encrypted name.',400);
    if (await rateLimited(`member-name:${String(d.token).slice(0,96)}`, 12, 60 * 1000)) {
      return resErr(res,'Too many name updates.',429);
    }
    const member = room.members.get(d.token);
    member.nameCiphertext = ciphertext;
    if (postgresEnabled) {
      await postgresStore.upsertConversationMember(roomCode, member.slot, d.token, member, room.dbClient || postgresStore.pool);
    }
    publishInboxRoom(roomCode, 'profile', { excludeToken:d.token });
    return res200(res, { ok:true });
  }

  // POST /api/attachment/prepare — authorize an opaque, client-encrypted
  // attachment and return a short-lived direct-to-bucket upload URL. The
  // plaintext file, name and MIME type never enter this process; the bucket
  // receives only the same E2E ciphertext envelope peers already exchange.
  if (path==='/api/attachment/prepare' && method==='POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res,'Encrypted attachment storage is temporarily unavailable.',503);
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    const messageId = typeof d.msgId === 'string' ? d.msgId.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64) : '';
    const size = Number(d.size);
    if (!messageId || !Number.isSafeInteger(size) || size < 1 || size > MAX_MESSAGE_CONTENT_BYTES) {
      return resErr(res,'Invalid encrypted attachment.',400);
    }
    if (await rateLimited(`attachment:${d.token}`, 20, 10 * 1000)) return resErr(res,'Uploading too fast — slow down a moment.',429);
    const attachmentId = crypto.randomUUID();
    const objectKey = attachmentObjectKey(d.code, attachmentId);
    const createdAt = Date.now();
    const created = await postgresStore.createPendingAttachment(d.code, d.token, {
      id:attachmentId, messageId, objectKey, size,
      createdAt, expiresAt:createdAt + ATTACHMENT_UPLOAD_TTL_MS,
    });
    if (!created) return resErr(res,'Could not prepare encrypted attachment.',409);
    try {
      const uploadUrl = await objectStorage.createUploadUrl(objectKey);
      return res200(res, { attachmentId, uploadUrl, contentType:'application/octet-stream' });
    } catch (error) {
      await postgresStore.deleteAttachmentRecord(attachmentId).catch(() => {});
      console.error('Encrypted attachment upload signing failed:', error.message);
      return resErr(res,'Could not prepare encrypted attachment.',503);
    }
  }

  // POST /api/attachment/download — membership is rechecked every time;
  // the returned bucket URL is private, narrowly scoped to one object and
  // expires after ten minutes.
  if (path==='/api/attachment/download' && method==='POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res,'Encrypted attachment storage is temporarily unavailable.',503);
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (!validAttachmentId(d.attachmentId)) return resErr(res,'Invalid encrypted attachment.',400);
    const attachment = await postgresStore.attachmentForMessage(d.code, d.attachmentId);
    if (!attachment) return resErr(res,'Encrypted attachment not found.',404);
    try {
      const downloadUrl = await objectStorage.createDownloadUrl(attachment.objectKey);
      return res200(res, { downloadUrl, size:attachment.size });
    } catch (error) {
      console.error('Encrypted attachment download signing failed:', error.message);
      return resErr(res,'Could not open encrypted attachment.',503);
    }
  }

  // Same-origin encrypted streaming avoids signed-bucket CORS failures in
  // Android WebViews. Membership and message ownership are rechecked before
  // every stream; only E2E ciphertext passes through this process.
  if (path==='/api/attachment/content' && method==='POST') {
    if (!objectStorageEnabled || !postgresEnabled) return resErr(res,'Encrypted attachment storage is temporarily unavailable.',503);
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (!validAttachmentId(d.attachmentId)) return resErr(res,'Invalid encrypted attachment.',400);
    const attachment = await postgresStore.attachmentForMessage(d.code, d.attachmentId);
    if (!attachment || !Number.isSafeInteger(attachment.size) || attachment.size < 1 || attachment.size > MAX_MESSAGE_CONTENT_BYTES) {
      return resErr(res,'Encrypted attachment not found.',404);
    }
    try {
      const object = await objectStorage.open(attachment.objectKey);
      const size = Number(object.ContentLength);
      const body = object.Body;
      if (!Number.isSafeInteger(size) || size !== attachment.size || !body || typeof body.pipe !== 'function') {
        body?.destroy?.();
        return resErr(res,'Encrypted attachment is incomplete.',409);
      }
      res.writeHead(200, { 'Content-Type':'application/octet-stream', 'Content-Length':String(size), 'Cache-Control':'private, no-store' });
      body.once('error', () => res.destroy());
      res.once('close', () => body.destroy?.());
      body.pipe(res);
      return;
    } catch (_) {
      if (!res.headersSent) return resErr(res,'Could not open encrypted attachment.',503);
      res.destroy();
      return;
    }
  }

  // POST /api/send
  if (path==='/api/edit-message' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (await rateLimited(`edit-message:${d.token}`, 30, 10 * 1000)) return resErr(res,'Editing too fast — slow down a moment.',429);
    const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{16,96}$/.test(value);
    if (!validId(d.msgId) || !validId(d.editId) || !validEncryptedField(d.content, 131072)) {
      return resErr(res,'Invalid encrypted message edit.',400);
    }
    const inMemoryEdit = room.msgs.find(message => message.id === d.editId);
    const durableEdit = !inMemoryEdit && postgresEnabled
      ? await postgresStore.encryptedMessageMetadata(d.code, d.editId, room.dbClient || postgresStore.pool) : null;
    const existingEdit = inMemoryEdit || durableEdit;
    if (existingEdit) {
      if (existingEdit.type === 'edit' && existingEdit.editOf === d.msgId && sameConversationToken(existingEdit.from || existingEdit.senderTokenHash, d.token)) {
        return res200(res,{ ok:true, id:d.editId, seq:existingEdit.seq, editedAt:existingEdit.ts, duplicate:true });
      }
      return resErr(res,'Message edit conflicts with an existing message.',409);
    }
    const inMemoryOriginal = room.msgs.find(message => message.id === d.msgId);
    const durableOriginal = !inMemoryOriginal && postgresEnabled
      ? await postgresStore.encryptedMessageMetadata(d.code, d.msgId, room.dbClient || postgresStore.pool) : null;
    const original = inMemoryOriginal || durableOriginal;
    if (!original || original.type !== 'message') return resErr(res,'Message is no longer available to edit.',404);
    if (!sameConversationToken(original.from || original.senderTokenHash, d.token)) return resErr(res,'Only your own messages can be edited.',403);
    const editedAt = Date.now();
    if (!(Number(original.ts) > 0) || editedAt - Number(original.ts) > MESSAGE_EDIT_WINDOW_MS) {
      return resErr(res,'Messages can only be edited within 30 minutes.',409);
    }
    let seq = room.seq + 1;
    const member = room.members.get(d.token);
    const edit = { seq, id:d.editId, type:'edit', editOf:d.msgId, from:d.token, name:member?.name || null,
      content:d.content, time:new Date(editedAt).toTimeString().slice(0,5), ts:editedAt,
      deliveredAt:null, readAt:null, reactions:{}, reactionSeq:0 };
    if (postgresEnabled) {
      seq = await postgresStore.appendEncryptedMessage(d.code, d.token, edit, room.dbClient || null);
      edit.seq = seq;
    }
    room.seq = seq;
    pushRoomMsg(room, edit);
    publishInboxRoom(d.code, 'edit', { excludeToken:d.token });
    return res200(res,{ ok:true, id:d.editId, seq, editedAt });
  }

  if (path==='/api/send' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    // Rate-limited by token (the authenticated sender), not IP — two people
    // in the same room can legitimately share an IP (same NAT/network), and
    // punishing by IP would hit the wrong person. 20 messages per 10
    // seconds is far above normal typing speed but stops a flooding script;
    // there was no limit of any kind here before this.
    if (await rateLimited(`send:${d.token}`, 20, 10 * 1000)) {
      return resErr(res, 'Sending too fast — slow down a moment.', 429);
    }
    // d.content had no size check at all — the 100-message trim below is a
    // COUNT cap, not a byte cap, so 100 full-size file attachments could
    // still be ~1.78GB in one room (see MAX_MESSAGE_CONTENT_BYTES's
    // derivation above for how that number was actually measured, not
    // guessed). This is the per-message half of the fix; the cumulative
    // per-room byte budget below is the other half.
    if (d.attachmentId != null && !validAttachmentId(d.attachmentId)) return resErr(res,'Invalid encrypted attachment.',400);
    const attachmentId = validAttachmentId(d.attachmentId) ? d.attachmentId : null;
    if ((!attachmentId && typeof d.content !== 'string') || (typeof d.content === 'string' && d.content.length > MAX_MESSAGE_CONTENT_BYTES)) {
      return resErr(res, 'Message too large.', 413);
    }
    const m = room.members.get(d.token);
    m.lastSeen = Date.now();
    room.lastActivity = Date.now();
    const now = new Date();
    const time = now.getHours().toString().padStart(2,'0')+':'+now.getMinutes().toString().padStart(2,'0');
    // Use the client-supplied id when present so the sender's DOM element
    // (rendered optimistically before this request completes) never needs
    // to be renamed. That rename had a race: if a read-receipt for this
    // message arrived on the sender's next poll before the /api/send
    // response was processed, the receipt lookup (by real id) missed the
    // element (still tagged with the temp id), the blue tick never applied,
    // and the disappearing-message timer — which only starts from inside
    // that same lookup — never fired. A client-chosen id removes the window.
    const clientMsgId = typeof d.msgId === 'string' ? d.msgId.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64) : '';
    const msgId = clientMsgId || uid();
    const privacyEvent = d.privacyEvent === 'screenshot' || d.privacyEvent === 'screen-recording'
      ? d.privacyEvent : null;
    const candidateAlbumGroupId = typeof d.albumGroupId === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(d.albumGroupId)
      ? d.albumGroupId : null;
    const albumIndex = candidateAlbumGroupId && Number.isInteger(d.albumIndex) && d.albumIndex >= 0 && d.albumIndex < 20
      ? d.albumIndex : null;
    const albumCount = candidateAlbumGroupId && Number.isInteger(d.albumCount) && d.albumCount >= 2 && d.albumCount <= 20
      ? d.albumCount : null;
    const albumGroupId = albumIndex !== null && albumCount !== null && albumIndex < albumCount ? candidateAlbumGroupId : null;
    // A lost HTTP response must be retryable after an attachment was claimed.
    // Check the stable ID before asking for a still-pending upload again.
    const existingMessage = (room.msgs || []).find(message => message.id === msgId);
    if (existingMessage) {
      if (!messageFromToken(existingMessage, d.token) && !msgId.startsWith('call-event-')) return resErr(res, 'Message identifier conflict.', 409);
      return res200(res, {ok:true, id:msgId, msgId, seq:existingMessage.seq, duplicate:true,
        ts:existingMessage.ts, deliveredAt:existingMessage.deliveredAt, readAt:existingMessage.readAt,
        deleteTimerSeconds:messageDeleteTimer(room, existingMessage)});
    }
    if (postgresEnabled) {
      const prior = await postgresStore.encryptedSendStatus(d.code, msgId, Date.now(), room.dbClient || postgresStore.pool);
      if (prior) {
        if (prior.senderTokenHash && !sameConversationToken(prior.senderTokenHash, d.token) && !msgId.startsWith('call-event-')) {
          return resErr(res, 'Message identifier conflict.', 409);
        }
        return res200(res, {ok:true, duplicate:true, ...prior, senderTokenHash:undefined});
      }
    }
    let messageContent = d.content;
    if (attachmentId) {
      if (!objectStorageEnabled || !postgresEnabled || !clientMsgId) return resErr(res,'Encrypted attachment storage is unavailable.',503);
      const pending = await postgresStore.pendingAttachment(d.code, d.token, attachmentId);
      if (!pending || pending.messageId !== msgId) return resErr(res,'Encrypted attachment is invalid or expired.',409);
      try {
        const uploadedSize = await objectStorage.sizeOf(pending.objectKey);
        if (uploadedSize !== pending.size) return resErr(res,'Encrypted attachment upload is incomplete.',409);
      } catch (error) {
        return resErr(res,'Encrypted attachment upload is incomplete.',409);
      }
      messageContent = `obj:v1:${attachmentId}`;
    }
    let seq = room.seq + 1;
    // viewOnce travels as a plain top-level field (client/index.html's
    // sendFileMessage/sendAlbumMessage) alongside the encrypted content —
    // this server can't see inside that encrypted payload, so without this
    // it has no way to verify a /api/view-once-opened request actually
    // targets a view-once message rather than an ordinary one.
    // pushRoomMsg applies both the count cap (last 100, seq numbers never
    // reset) and the byte budget in one place now — see its definition.
    // Lowered from 300: applies regardless of whether disappearing-message
    // timers are on, so even a room without them retains less on the server.
    const message = { seq, id: msgId, type:'message', from: d.token, name: m.name, content: messageContent, attachmentId, viewOnce: !!d.viewOnce, privacyEvent, albumGroupId, albumIndex, albumCount, deleteTimerSeconds:privacyEvent ? 0 : (room.deleteTimer || 0), time, ts: Date.now(), deliveredAt: null, readAt: null, reactions: {}, reactionSeq: 0 };
    if (postgresEnabled) {
      seq = await postgresStore.appendEncryptedMessage(d.code, d.token, message, room.dbClient || null);
      message.seq = seq;
    }
    room.seq = seq;
    pushRoomMsg(room, message);
    publishInboxRoom(d.code, 'message', { excludeToken:d.token });
    room.totalMessageCount = (room.totalMessageCount || 0) + 1;
    room.lastMessageAt = Date.now();
    analytics.messagesRelayed = (analytics.messagesRelayed || 0) + 1;
    trackAggregate('messages');

    // Best-effort push notification to the peer if they've subscribed. The
    // server can't decrypt d.content (E2E), so the payload is deliberately
    // generic — only the sender's already-plaintext display name goes out,
    // never message content. Fire-and-forget: a slow/failed push must never
    // delay the send response.
    // Encrypted call-history records use the same durable message stream so
    // they appear on both devices, but they must not masquerade as a new chat
    // message after hang-up. The flag affects notification fan-out only; the
    // encrypted record, inbox event, receipts and catch-up behavior are kept.
    if (d.suppressNotification !== true) for (const [t, mb] of room.members) {
      if (!sameConversationToken(t, d.token) && hasPushDestination(mb)) {
        if (!shouldSendMessagePush(privacyEvent, mb.lastSeen)) continue;
        // tag used to just be d.code (the room code) — same tag for every
        // message in the room, combined with sw.js's renotify:true. That
        // combination hits a long-standing, still-unresolved Chrome bug
        // (reported repeatedly against exactly this tag+renotify pattern,
        // e.g. github.com/OneSignal/OneSignal-Website-SDK/issues/857):
        // once one notification with a given tag has been shown and the
        // person hasn't interacted with it, every later push that reuses
        // that same tag silently updates the existing notification in the
        // tray instead of re-alerting — no vibration, no sound, no
        // heads-up — even though renotify:true is supposed to force a
        // fresh alert. That's exactly "ignore one notification, then stop
        // getting notified at all" even though the pushes are still
        // arriving and being delivered to the tray. Making the tag unique
        // per message means Chrome never treats a new push as "replacing"
        // an old one, so it can't hit that silent-update path — every
        // message reliably alerts on its own.
        // code + msgId ride along (still no message content — E2E holds)
        // so the service worker can report delivery straight from the push
        // handler itself, the moment the notification is shown, rather
        // than only when/if the page's own poll loop happens to run — see
        // the mark-delivered fetch in sw.js's push listener.
        const senderLabel = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : null;
        const title = privacyEvent === 'screenshot' ? 'Screenshot detected'
          : privacyEvent === 'screen-recording' ? 'Screen recording detected' : 'Vaultlix';
        // Older Android builds do not understand privacyEvent yet and would
        // otherwise replace the security wording with "New message from …".
        // A dedicated title plus hidden-preview fallback makes the alert clear
        // and privacy-safe during the native rollout.
        const payload = JSON.stringify({ title, body: messageNotificationBody(privacyEvent, senderLabel, mb.hidePreview === true), tag: `${d.code}-${msgId}`, code: d.code, msgId, encryptedMessage:notificationEnvelope(message, {viewOnce:!!d.viewOnce}), privacyEvent, hidePreview:!!privacyEvent || mb.hidePreview === true });
        // urgency:'high' asks the push service (Apple/Google's relay) to wake the
        // device promptly instead of batching/deferring — matters most on iOS,
        // which is more aggressive about delaying "normal" priority pushes to a
        // Keep the delivery wake-up available through an overnight offline
        // period, rather than discarding it after just sixty seconds.
        sendMemberPush(mb, payload, { urgency: 'high', TTL: 24 * 60 * 60, label: 'message' });

        // Same reasoning as the call-invite retry below: iOS web push has
        // meaningfully lower single-attempt delivery odds than Android (no
        // equivalent of native apps' high-priority push tier is available
        // to web apps at all). deliveredAt is the real signal that the
        // recipient's client actually picked this message up via poll —
        // if it's still unset a few seconds later, the first push likely
        // never landed, so send one more. Scoped to this exact msgId, not
        // "any new activity," so a message that already arrived fine never
        // gets a redundant second buzz.
        setTimeout(() => {
          const rec = room.msgs.find(x => x.id === msgId);
          if (!rec || rec.deliveredAt) return; // delivered (or trimmed/gone) already
          // Native alert pushes cannot run app code on receipt to mark this
          // message delivered while the phone is locked. APNs/FCM provider
          // acceptance is therefore the delivery signal; retrying solely
          // because deliveredAt is unset creates a guaranteed second alert.
          // Browser Web Push can acknowledge from sw.js, so it keeps this
          // guarded retry for genuinely missed deliveries.
          if (mb.apnsToken || mb.fcmToken) return;
          if (!hasPushDestination(mb)) return; // already known-dead from the first attempt
          sendMemberPush(mb, payload, { urgency: 'high', TTL: 30, label: 'message retry' });
        }, 6000);
      }
    }

    return res200(res, { ok: true, msgId, seq, ts:message.ts, deleteTimerSeconds:message.deleteTimerSeconds });
  }

  // POST /api/push-subscribe — store this member's Web Push subscription
  if (path==='/api/push-subscribe' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    const validated = validatePushSubscription(d.subscription);
    if (!validated) return resErr(res, 'Invalid push subscription.', 400);
    const m = room.members.get(d.token);
    m.pushSub = validated;
    if (postgresEnabled) {
      await postgresStore.upsertConversationMember(d.code, m.slot, d.token, m, room.dbClient || postgresStore.pool);
    }
    return res200(res, { ok: true });
  }

  // POST /api/push-unsubscribe — remove every notification destination for
  // this authenticated room member. Account sign-out uses this before its
  // local room token is erased, preventing messages or calls for a signed-out
  // identity from continuing to appear on a shared device.
  if (path==='/api/push-unsubscribe' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (await rateLimited(`push-unsubscribe:${d.token}`, 20, 60 * 1000)) return resErr(res,'Too many notification updates.',429);
    const m = room.members.get(d.token);
    m.pushSub = null;
    m.fcmToken = null;
    m.apnsToken = null;
    m.apnsEnvironment = null;
    m.voipToken = null;
    m.voipEnvironment = null;
    m.nativeRoomHandle = null;
    if (postgresEnabled) {
      await postgresStore.upsertConversationMember(d.code, m.slot, d.token, m, room.dbClient || postgresStore.pool);
    }
    return res200(res, { ok: true });
  }

  // POST /api/notification-privacy — a person who hides a conversation on their
  // device asks that pushes for it stop naming the other person. Applies only
  // to the caller's own member record (the random member bearer token is
  // required, same as the push-subscribe routes) and only changes the wording
  // of the notification: "New message" instead of "New message from <name>".
  if (path==='/api/notification-privacy' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (typeof d.hidden !== 'boolean') return resErr(res,'Invalid request.',400);
    if (await rateLimited(`notification-privacy:${d.token}`, 30, 60 * 1000)) return resErr(res,'Too many requests.',429);
    const m = room.members.get(d.token);
    if (d.hidden) m.hidePreview = true; else delete m.hidePreview;
    if (postgresEnabled) {
      await postgresStore.upsertConversationMember(d.code, m.slot, d.token, m, room.dbClient || postgresStore.pool);
    }
    return res200(res, { ok: true, hidden: d.hidden });
  }

  // POST /api/native-push-subscribe — bind an APNs or FCM device token to an
  // authenticated member of this room. A stolen room code alone is not
  // sufficient; the caller must also present the random member bearer token.
  if (path==='/api/native-push-subscribe' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (await rateLimited(`native-push:${d.token}`, 10, 60 * 1000)) return resErr(res,'Too many notification registrations.',429);
    const m = room.members.get(d.token);
    if (d.platform === 'android') {
      const deviceToken = validateFcmToken(d.deviceToken);
      if (!deviceToken) return resErr(res,'Invalid device token.',400);
      m.fcmToken = deviceToken;
      m.fcmTone = storedMessageTone(d.tone);
      m.announcementPushVersion = Number(d.announcementPushVersion) >= 1 ? 1 : 0;
      delete m.tone; // the older shared field; per-platform tones replace it
    } else if (d.platform === 'ios' || !d.platform) {
      const deviceToken = validateApnsToken(d.deviceToken);
      if (!deviceToken) return resErr(res,'Invalid device token.',400);
      if (d.environment !== 'sandbox' && d.environment !== 'production') return resErr(res,'Invalid APNs environment.',400);
      m.apnsToken = deviceToken;
      m.apnsEnvironment = d.environment;
      m.apnsAlertsEnabled = d.alertsEnabled !== false;
      m.apnsTone = storedMessageTone(d.tone);
      delete m.tone;
    } else {
      return resErr(res,'Invalid native platform.',400);
    }
    if (postgresEnabled) {
      await postgresStore.upsertConversationMember(d.code, m.slot, d.token, m, room.dbClient || postgresStore.pool);
    }
    return res200(res, { ok: true });
  }

  // A PushKit token is distinct from the ordinary notification token above.
  if (path==='/api/voip-subscribe' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (await rateLimited(`voip-push:${d.token}`, 10, 60 * 1000)) return resErr(res,'Too many notification registrations.',429);
    if (!validateVoipToken(d.voipToken)) return resErr(res,'Invalid VoIP token.',400);
    if (d.environment !== 'sandbox' && d.environment !== 'production') return resErr(res,'Invalid APNs environment.',400);
    if (typeof d.roomHandle !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(d.roomHandle)) {
      return resErr(res,'Invalid native conversation handle.',400);
    }
    const m = room.members.get(d.token);
    m.voipToken = d.voipToken.toLowerCase();
    m.voipEnvironment = d.environment;
    m.nativeRoomHandle = d.roomHandle;
    if (postgresEnabled) {
      await postgresStore.upsertConversationMember(d.code, m.slot, d.token, m, room.dbClient || postgresStore.pool);
    }
    console.log(`VoIP token registered for conversation ${logCode(d.code)} (${d.environment}).`);
    return res200(res, { ok: true });
  }

  // POST /api/turn-credentials — mints a short-lived Cloudflare TURN
  // credential for an authenticated room member. The long-lived
  // CF_TURN_KEY_API_TOKEN never leaves this server; only the resulting
  // iceServers array (a one-time username/credential pair good for TTL
  // seconds) goes back to the client. Same auth check as every other
  // room-scoped endpoint — a token that isn't in room.members gets nothing.
  if (path==='/api/turn-credentials' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (await rateLimited(`turn:${d.token}`, 6, 60 * 1000)) return resErr(res,'Too many requests.',429);
    if (!process.env.CF_TURN_KEY_ID || !process.env.CF_TURN_KEY_API_TOKEN) {
      console.error('TURN credentials requested but CF_TURN_KEY_ID/CF_TURN_KEY_API_TOKEN not set.');
      return resErr(res,'Calling is not configured.',503);
    }
    try {
      const turnApiBase = process.env.NODE_ENV === 'test' && process.env.TEST_CF_TURN_API_BASE
        ? process.env.TEST_CF_TURN_API_BASE.replace(/\/$/, '')
        : 'https://rtc.live.cloudflare.com/v1/turn';
      const cfRes = await fetch(
        `${turnApiBase}/keys/${process.env.CF_TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.CF_TURN_KEY_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          // 1 hour — long enough for essentially any call, short enough that
          // a leaked credential is worthless soon after. Refresh mid-call via
          // RTCPeerConnection.setConfiguration() rather than issuing longer.
          body: JSON.stringify({ ttl: 3600 }),
        }
      );
      if (!cfRes.ok) {
        console.error('Cloudflare TURN credential request failed:', cfRes.status, await cfRes.text().catch(()=>''));
        return resErr(res,'Could not reach calling service.',502);
      }
      const cfData = await cfRes.json();
      room.lastActivity = Date.now();
      return res200(res, { iceServers: cfData.iceServers });
    } catch (e) {
      console.error('TURN credential request error:', e.message);
      return resErr(res,'Could not reach calling service.',502);
    }
  }

  // POST /api/react — toggle a single-emoji reaction from this member onto a message
  if (path==='/api/react' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    const msg = room.msgs.find(mm => mm.id === d.msgId);
    if (!msg) return resErr(res,'Message not found.',404);
    if (!msg.reactions) msg.reactions = {};
    const reactorHash = conversationTokenHash(d.token);
    const reaction = d.emoji ? String(d.emoji).slice(0,8) : '';
    if (reaction) msg.reactions[reactorHash] = reaction;
    else delete msg.reactions[reactorHash];
    msg.reactionSeq = postgresEnabled
      ? await postgresStore.setMessageReaction(d.code, msg.id, d.token, reaction, Date.now(), room.dbClient || null)
      : ++room.reactionSeq;
    room.reactionSeq = Math.max(room.reactionSeq || 0, msg.reactionSeq);
    room.lastActivity = Date.now();
    publishInboxRoom(d.code, 'reaction', { excludeToken:d.token });
    return res200(res, { ok: true });
  }

  // POST /api/delete-message — "delete for me" needs no server involvement
  // at all (purely local removal on the client, since nothing is persisted
  // there beyond msgId/timestamp anyway). This is "delete for everyone":
  // only the original sender may invoke it, and only on a real message (not
  // a system line). Content is stripped rather than the message being
  // spliced out of the array, so seq numbering for anything else in the
  // room is untouched. deletionSeq mirrors reactionSeq's sync pattern —
  // it's what lets an already-open peer session remove the message live via
  // /api/poll's `deletions` list; anyone who hasn't reached its seq yet
  // simply never receives it, since the poll filter below skips deleted
  // messages outright.
  if (path==='/api/delete-message' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    const msg = room.msgs.find(mm => mm.id === d.msgId && mm.type === 'message');
    if (!msg) return resErr(res,'Message not found.',404);
    if (!messageFromToken(msg, d.token)) return resErr(res,'Only the sender can delete this for everyone.',403);
    if (isPrivacyCaptureEvent(msg)) return resErr(res,'Screenshot and screen-recording alerts cannot be deleted.',409);
    const deletedAt = Date.now();
    let deletionSequence = room.deletionSeq + 1;
    if (postgresEnabled) deletionSequence = await postgresStore.deleteEncryptedMessage(d.code, msg.id, deletionSequence, deletedAt, deletedAt + DELETION_TOMBSTONE_TTL_MS, room.dbClient || null);
    deleteRoomMsgContent(room, msg, deletionSequence);
    room.lastActivity = Date.now();
    publishInboxRoom(d.code, 'deletion', { excludeToken:d.token });
    return res200(res, { ok: true });
  }

  // POST /api/view-once-opened — the recipient of a view-once photo tells
  // the server they've just seen it, so it disappears from the ORIGINAL
  // SENDER's side too — view-once is a promise to both people, not just
  // "hidden until tapped" on the recipient's end. Reuses the exact same
  // deletion/deletionSeq mechanism as /api/delete-message above, but
  // intentionally does NOT require the caller to be msg.from — the whole
  // point is the recipient, not the sender, triggers this deletion.
  //
  // That "not msg.from" reasoning previously wasn't enforced at all: this
  // never checked msg.viewOnce (so it deleted ANY message by id, view-once
  // or not) and never checked that the caller ISN'T the sender either —
  // any room member could delete any message for everyone, completely
  // bypassing /api/delete-message's sender-only restriction above. Both
  // checks are required now: the message must actually be view-once, and
  // the caller must be the recipient (i.e. NOT msg.from) — the inverse of
  // /api/delete-message's own check just above.
  if (path==='/api/view-once-opened' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    const msg = room.msgs.find(mm => mm.id === d.msgId && mm.type === 'message');
    if (!msg) return resErr(res,'Message not found.',404);
    if (msg.viewOnce !== true || messageFromToken(msg, d.token)) return resErr(res,'Not authorized to open this message.',403);
    if (!msg.deleted) {
      const deletedAt = Date.now();
      let deletionSequence = room.deletionSeq + 1;
      if (postgresEnabled) deletionSequence = await postgresStore.deleteEncryptedMessage(d.code, msg.id, deletionSequence, deletedAt, deletedAt + DELETION_TOMBSTONE_TTL_MS, room.dbClient || null);
      deleteRoomMsgContent(room, msg, deletionSequence);
      room.lastActivity = Date.now();
      publishInboxRoom(d.code, 'deletion', { excludeToken:d.token });
    }
    return res200(res, { ok: true });
  }

  // POST /api/set-timer — change the disappearing-message duration for this
  // room at any point in the conversation, not just at creation. The value
  // rides the existing deleteTimer field returned on every /api/poll
  // response. Updated clients supply an encrypted notice stored with the change.
  if (path==='/api/set-timer' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    const m = room.members.get(d.token);
    if (!m) return resErr(res,'Not in conversation.',403);
    if (d.noticeContent !== undefined && (typeof d.noticeContent !== 'string' || !d.noticeContent.startsWith('v:') || d.noticeContent.length > 4096 || typeof d.noticeId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(d.noticeId))) {
      return resErr(res,'Invalid encrypted timer notice.',400);
    }
    const existingNotice = d.noticeId && room.msgs.find(msg => msg.id === d.noticeId);
    if (existingNotice) return res200(res,{ok:true,deleteTimer:room.deleteTimer,notice:{id:existingNotice.id,ts:existingNotice.ts}});
    let notice = null;
    if (d.noticeContent) {
      const ts = Date.now();
      notice = {id:d.noticeId,seq:room.seq+1,type:'message',from:d.token,name:m.name,content:d.noticeContent,ts,time:new Date(ts).toTimeString().slice(0,5),deleteTimerSeconds:0,deliveredAt:null,readAt:null,reactions:{},reactionSeq:0};
      if (postgresEnabled) notice.seq = await postgresStore.appendEncryptedMessage(d.code,d.token,notice,room.dbClient || null);
      room.seq = notice.seq;
      pushRoomMsg(room,notice);
      room.lastMessageAt = ts;
    }
    for (const msg of room.msgs) {
      if (msg.type === 'message' && !Number.isFinite(msg.deleteTimerSeconds)) msg.deleteTimerSeconds = messageDeleteTimer(room, msg);
    }
    const val = parseInt(d.deleteTimer);
    room.deleteTimer = (isNaN(val) || val < 0) ? 0 : val;
    // Retained only as a safe migration boundary for pre-snapshot messages.
    // New messages store their own duration, unaffected by later settings.
    room.deleteTimerSetAt = Date.now();
    room.lastActivity = Date.now();
    publishInboxRoom(d.code, 'timer', { excludeToken:d.token });
    return res200(res, { ok: true, deleteTimer: room.deleteTimer, notice:notice ? {id:notice.id,ts:notice.ts} : null });
  }

  // POST /api/clear-chat — wipes all message history for this room while
  // leaving the room itself (code, membership, session tokens, and the
  // disappearing-message timer setting) completely untouched. Unlike
  // /api/delete-message ("delete for everyone"), which only lets the
  // original sender remove their own message, this is a joint room action:
  // either member can invoke it, since it clears the shared history both
  // people are looking at, not just their own sent messages. clearedAt is
  // how an already-open session (via /api/poll) learns to wipe its own
  // in-memory history too — a fresh page load needs no such signal, since
  // the now-emptied room.msgs has nothing left in it to bootstrap-fetch back.
  if (path==='/api/clear-chat' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    const m = room.members.get(d.token);
    if (!m) return resErr(res,'Not in conversation.',403);
    const previousBytes = room.byteSize || 0;
    room.msgs = room.msgs.filter(isPrivacyCaptureEvent);
    room.byteSize = room.msgs.reduce((sum, message) => sum + (message.content ? message.content.length : 0), 0);
    totalByteSize = Math.max(0, totalByteSize - previousBytes + room.byteSize);
    room.clearedAt = Date.now();
    if (postgresEnabled) await postgresStore.clearConversationMessages(d.code, room.clearedAt, room.dbClient || null);
    room.lastActivity = Date.now();
    publishInboxRoom(d.code, 'clear', { excludeToken:d.token });
    return res200(res, { ok: true, clearedAt: room.clearedAt });
  }

  // POST /api/poll — return all messages with seq > clientLastSeq that are
  // not from this user. Used to be a GET with code/token/lastSeq etc. as
  // URL query parameters; moved to POST with a JSON body instead, because a
  // GET request's full URL — including its query string — is exactly what
  // standard infrastructure access logging (Railway's included) tends to
  // capture. That meant the room code and, worse, the actual session token
  // were landing in platform-level logs on every single poll cycle (every
  // 2s, for as long as a room stayed open) — a far bigger exposure than the
  // occasional room code in this app's own console.log lines. A POST body
  // isn't parsed/stored by that same standard access-log layer, so this
  // keeps the same data out of logs going forward without changing
  // anything about who can call it or what it returns.
  if (path==='/api/poll' && method==='POST') {
    const roomCode = d.code;
    const token = d.token;
    const clientLastSeq = parseInt(d.lastSeq||0, 10);
    const lastReceiptSeq = parseInt(d.lastReceiptSeq||0, 10);
    const pendingReceiptIds = pendingReceiptIdSet(d.pendingReceiptIds);
    const hasReadReceiptCursor = d.lastReadReceiptSeq !== undefined;
    const lastReadReceiptSeq = parseInt(d.lastReadReceiptSeq||0, 10);
    const lastReactionSeq = parseInt(d.lastReactionSeq||0, 10);
    const lastDeletionSeq = parseInt(d.lastDeletionSeq||0, 10);
    // full=1 is used only when this device has no local encrypted history
    // window. Current clients request a bounded bootstrap (normally 50),
    // then reopen resumes through a sequence delta plus an optional bounded
    // repair window for messages intentionally absent from the device cache.
    const includeOwn = d.full === 1 || d.full === '1';
    const bootstrapLimit = includeOwn
      ? Math.max(1, Math.min(100, parseInt(d.bootstrapLimit, 10) || 50))
      : 0;
    const restoreWindowLimit = Math.max(0, Math.min(100, parseInt(d.restoreWindowLimit, 10) || 0));
    // Must rehydrate from PostgreSQL like every other conversation route
    // (ensureConversationLoaded), not a bare rooms.get() — the in-memory
    // cache starts EMPTY on every boot (rooms.clear() in bootstrap()), so a
    // raw rooms.get() here reported roomGone:true for a perfectly intact
    // conversation on its very first poll after any restart, whenever that
    // poll happened to be the first request to touch the room. The client
    // trusts roomGone and permanently deletes the room locally — this was
    // the "contact vanished after a Railway restart, but they could still
    // call me" bug (the room/membership itself was never touched server-side).
    const room = await ensureConversationLoaded(roomCode);
    if (!room) return res200(res, { roomGone: true });
    if (!room.members.has(token)) return resErr(res,'Not in conversation.',403);

    // A bootstrap or repair window is explicitly asking for authoritative retained
    // history. Reconcile it with the durable ciphertext store first instead
    // of trusting a potentially older live-room checkpoint.
    if (includeOwn || restoreWindowLimit) await hydrateRoomMessagesFromPostgres(roomCode, room, room.dbClient || null);

    const m = room.members.get(token);
    m.lastSeen = Date.now();

    // Peer info
    let peerName=null, peerNameCiphertext=null, peerOnline=false, peerPubKey=null;
    const now = Date.now();
    for (const [t,mb] of room.members) {
      if (!sameConversationToken(t, token)) {
        peerName=mb.name;
        peerNameCiphertext=mb.nameCiphertext || null;
        const sharedPresence = await realtimeCoordinator.isPresentByRoute(roomCode, conversationTokenRoute(t));
        peerOnline=sharedPresence === null ? (now-mb.lastSeen)<8000 : sharedPresence;
        peerPubKey=mb.pubKey;
      }
    }

    // Messages since clientLastSeq, excluding own (unless this is the
    // one-time post-reload bootstrap fetch, which needs everything back —
    // the server is the only place a client's own sent messages still
    // exist once its in-memory chat log has been cleared by a reload).
    // System messages are the one exception to includeOwn: a "joined"
    // announcement caused by this same client has nothing to recover (it's
    // not content, there's no other copy of it anywhere worth restoring) —
    // letting includeOwn pull it back in on every reload just reintroduces
    // the exact self-echo ("X joined" shown to X) the from-tagging above
    // was added to prevent, since it bypassed that tag entirely.
    let newMsgs = room.msgs.filter(msg => {
      if (msg.seq <= clientLastSeq) return false;
      if (msg.deleted) return false; // deleted-for-everyone — nothing left to recover
      if (msg.type === 'system') return !messageFromToken(msg, token);
      return includeOwn || restoreWindowLimit > 0 || !messageFromToken(msg, token);
    });
    if (includeOwn && newMsgs.length > bootstrapLimit) newMsgs = newMsgs.slice(-bootstrapLimit);
    if (restoreWindowLimit) newMsgs = repairPollRestoreWindow({
      delta:newMsgs, retained:room.msgs, limit:restoreWindowLimit,
      isOwn:msg => messageFromToken(msg, token), now,
    });

    // Mark delivered — only for messages where the CALLER is the recipient,
    // not the original sender. Without the msg.from check, a full=1
    // bootstrap (which deliberately pulls back the caller's own sent
    // messages too, see includeOwn above — that's what lets a page refresh
    // rebuild history) would let a sender's own refresh mark their own
    // messages "delivered," even though nothing about that refresh
    // confirms the actual recipient's device ever saw anything. A normal
    // incremental poll never hit this, since newMsgs already excludes the
    // caller's own messages there — this only matters for the bootstrap
    // case, which is exactly the false-positive scenario being fixed.
    let deliveredChanged = false;
    const deliveredMessageIds = [];
    for (const msg of newMsgs) {
      if (d.explicitDeliveryAck !== true && msg.type==='message' && !messageFromToken(msg, token) && !msg.deliveredAt) {
        msg.deliveredAt = Date.now(); deliveredChanged = true; deliveredMessageIds.push(msg.id);
      }
    }
    if (postgresEnabled && deliveredMessageIds.length) await postgresStore.markMessagesDelivered(roomCode, deliveredMessageIds, Date.now(), room.dbClient || null);
    if (deliveredChanged) publishInboxRoom(roomCode, 'receipt', { excludeToken:token });

    // Read receipts for sender's messages
    const readReceipts = [];
    for (const msg of room.msgs) {
      if (!messageFromToken(msg, token) || msg.type !== 'message' || !msg.deliveredAt) continue;
      // Delivery and reading are independent monotonic states. Current
      // clients carry a separate read cursor, making this response safe to
      // retry after a dropped mobile request and independent across devices.
      // Keep the old one-shot flag only for compatibility with older shells.
      const readChanged = msg.readAt && (hasReadReceiptCursor ? msg.seq > lastReadReceiptSeq : !msg.readReported);
      if (msg.seq > lastReceiptSeq || readChanged || pendingReceiptIds.has(msg.id)) {
        readReceipts.push({ msgId: msg.id, seq: msg.seq, deliveredAt: msg.deliveredAt, readAt: msg.readAt || null, deleteTimerSeconds:messageDeleteTimer(room, msg) });
        if (msg.readAt && !hasReadReceiptCursor) msg.readReported = true;
      }
    }

    // Exact-ID repair also covers messages older than the in-memory window.
    // Read only acknowledged metadata for this sender, never message bodies.
    if (postgresEnabled && pendingReceiptIds.size) {
      const missing = [...pendingReceiptIds].filter(id => !readReceipts.some(receipt => receipt.msgId === id));
      if (missing.length) readReceipts.push(...await postgresStore.deliveryReceiptsByIds(
        roomCode, token, missing, Date.now(), room.dbClient || postgresStore.pool));
    }

    // Reaction updates — same seq-based sync pattern as read receipts, but its own
    // counter so a reaction on an old message doesn't get lost behind lastReceiptSeq
    const reactionUpdates = [];
    for (const msg of room.msgs) {
      if (msg.type !== 'message') continue;
      if (msg.reactionSeq && msg.reactionSeq > lastReactionSeq) {
        reactionUpdates.push({ msgId: msg.id, reactions: reactionsForViewer(msg.reactions, token), reactionSeq: msg.reactionSeq });
      }
    }

    // Deletions — same seq-based sync pattern as reactions/receipts. This is
    // what tells a peer whose session is already open (and who may have
    // already rendered this message, ahead of the seq-based filter above)
    // to remove it live; someone who hasn't reached its seq yet doesn't
    // need this at all, since the filter already keeps it out of `messages`.
    const deletions = [];
    for (const msg of room.msgs) {
      if (msg.deleted && msg.deletionSeq > lastDeletionSeq) {
        deletions.push({ msgId: msg.id, deletionSeq: msg.deletionSeq });
      }
    }

    const messages = newMsgs.map(msg => ({
      ...msg,
      deleteTimerSeconds:messageDeleteTimer(room, msg),
      from:messageFromToken(msg, token) ? token : msg.from,
      reactions:reactionsForViewer(msg.reactions, token),
    }));
    return res200(res, { messages, peerName, peerNameCiphertext, peerOnline, peerPubKey, readReceipts, reactionUpdates, deletions, deleteTimer: room.deleteTimer, clearedAt: room.clearedAt || 0, totalMessageCount: room.totalMessageCount || 0, lastMessageAt: room.lastMessageAt || 0 });
  }

  // POST /api/history — one page of older messages than `beforeSeq`, for a
  // member of the conversation. /api/poll only serves the newest 100; PostgreSQL
  // keeps the full ciphertext history, so this lets a device page back through it
  // (including a device that has nothing saved locally). Membership is checked
  // every time. View-once, disappearing-timer and expiring messages are never
  // returned, and nothing here marks a message delivered or read.
  if (path==='/api/history' && method==='POST') {
    // Same rehydrate-from-PostgreSQL requirement as /api/poll above — a
    // bare rooms.get() here has the identical post-restart false-roomGone
    // bug for whichever room this happens to be the first request to touch.
    const room = await ensureConversationLoaded(d.code);
    if (!room) return res200(res, { roomGone:true });
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (await rateLimited(`history:${String(d.token).slice(0, 96)}`, 60, 60 * 1000)) {
      return resErr(res,'Loading history too fast — try again in a moment.',429);
    }
    const beforeSeq = Number(d.beforeSeq);
    const limit = Math.max(1, Math.min(100, parseInt(d.limit, 10) || 50));
    if (!postgresEnabled || !Number.isSafeInteger(beforeSeq) || beforeSeq < 2) {
      return res200(res, { messages:[], hasMore:false });
    }
    const rows = await postgresStore.loadEncryptedHistoryPage(d.code, beforeSeq, limit + 1, Date.now());
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, buildHistoryPage({ room, token:d.token, rows, limit, sameToken:sameConversationToken, reactionsForViewer }));
  }

  // POST /api/mark-delivered — reports that a push notification actually
  // reached this device, independent of whether the page's own poll loop
  // ever gets a chance to run. A locked screen can throttle or suspend a
  // backgrounded tab's JS long before it would stop showing notifications,
  // so the sender could otherwise see a message stuck on a single tick even
  // though the recipient's device genuinely has it. Called from sw.js's
  // push handler — same deliveredAt field /api/poll already sets, just
  // triggered from a place that doesn't depend on the page being alive.
  if (path==='/api/mark-delivered' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    const requested = pendingReceiptIdSet(Array.isArray(d.msgIds) ? d.msgIds : [d.msgId]);
    const changed = room.msgs.filter(msg => requested.has(msg.id) && msg.type === 'message'
      && !msg.deleted && !messageFromToken(msg, d.token) && !msg.deliveredAt);
    const now = Date.now();
    if (postgresEnabled && changed.length) await postgresStore.markMessagesDelivered(d.code, changed.map(msg => msg.id), now, room.dbClient || null);
    for (const msg of changed) msg.deliveredAt = now;
    if (changed.length) publishInboxRoom(d.code, 'receipt', { excludeToken:d.token });
    return res200(res, { ok: true });
  }

  // POST /api/read
  if (path==='/api/read' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (room && room.members.has(d.token) && Array.isArray(d.msgIds)) {
      let changed = false;
      const changedIds = [];
      const readAt = Date.now();
      for (const msg of room.msgs) if (d.msgIds.includes(msg.id) && !msg.readAt) { msg.readAt = readAt; changed = true; changedIds.push(msg.id); }
      if (postgresEnabled && changedIds.length) await postgresStore.markMessagesRead(d.code, changedIds, readAt, room.dbClient || null);
      room.lastActivity = Date.now();
      if (changed) publishInboxRoom(d.code, 'receipt', { excludeToken:d.token });
    }
    return res200(res, { ok: true });
  }

  // POST /api/typing
  if (path==='/api/typing' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (room && room.members.has(d.token)) {
      const m = room.members.get(d.token);
      m.lastSeen = Date.now(); m.typing = Date.now();
      // 'recording' tells the other person a voice note is being recorded; anything else is ordinary typing.
      m.typingActivity = d.activity === 'recording' ? 'recording' : 'typing';
      room.lastActivity = Date.now();
      publishInboxRoom(d.code, 'typing', { excludeToken:d.token, payload:{ active:true, activity:m.typingActivity } });
    }
    return res200(res, { ok: true });
  }

  // POST /api/check_typing — same reasoning as /api/poll above: this used
  // to be a GET with code/token as URL query parameters, fired every 2.5s
  // while a room is open, which meant the same standard infrastructure
  // access-log exposure applied here too. Moved to POST + JSON body.
  //
  // Also requires d.token to actually be a member now — it didn't check
  // membership at all before, so anyone who knew a room code (no token
  // needed) could read whether the other member was typing. Low severity
  // (read-only, leaks only a typing bit, not content) but worth closing for
  // consistency with every other room-scoped endpoint. Failing silently
  // with {typing:false} rather than a 403 is deliberate: this must not
  // become a room-existence oracle (a real room with no membership and a
  // nonexistent room both need to look identical from the outside).
  if (path==='/api/check_typing' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room || !room.members.has(d.token)) return res200(res,{typing:false});
    const activity = peerActivity(room, d.token);
    return res200(res, { typing:activity !== null, ...(activity ? { activity } : {}) });
  }

  // POST /api/leave — previously had NO auth check at all: it read d.code,
  // deleted whatever member matched d.token (a no-op if that token wasn't
  // actually a member). Anyone who merely knew a vault code could therefore
  // mutate membership without authentication. Fixed with the same
  // auth pattern as /api/clear-chat: confirm room, confirm actual
  // membership, and derive the display name from the AUTHENTICATED member
  // (m.name) — never from d.name — before touching anything.
  //
  // The room/membership check itself has to be oracle-safe too: a 404 for
  // "room doesn't exist" and a 403 for "wrong token" would let anyone with
  // just a vault code (no valid token at all) tell live codes apart from
  // dead ones by probing this endpoint — exactly what /api/join's own
  // rate-limit hardening is trying to make expensive elsewhere. So every
  // outcome below — missing room, bad token, or an actual successful leave
  // — returns the identical 204 with no body.
  if (path==='/api/leave' && method==='POST') {
    if (await rateLimited(`leave:${ip}`, 20, 10 * 60 * 1000)) {
      return resErr(res, 'Too many leave attempts from this connection — try again in a few minutes.', 429);
    }
    const room = await ensureConversationLoaded(d.code);
    const m = (room && typeof d.token === 'string') ? room.members.get(d.token) : null;
    if (!room || !m) return res204(res);
    room.members.delete(d.token);
    if (postgresEnabled && m.slot) await postgresStore.deleteConversationMember(d.code, m.slot, room.dbClient || postgresStore.pool);
    room.lastActivity = Date.now();
    publishInboxRoom(d.code, 'membership', { excludeToken:d.token });
    // Leaving releases a member slot; it is not consent to erase a permanent
    // conversation. Automatic cleanup (including key-verification teardown)
    // can make both devices leave during an outage. Only Close & erase or an
    // explicit moderation action may destroy a persistent conversation.
    if (room.members.size===0 && !room.persistent) destroyRoom(d.code);
    return res204(res);
  }

  // POST /api/close
  if (path==='/api/close' && method==='POST') {
    // Previously deleted the room by code alone with no check that the
    // caller was actually a member — meaning anyone who merely knew (or
    // guessed) a room's code could erase it out from under the two people
    // actually using it, with no credential required at all. Every other
    // room-scoped endpoint here already gates on room.members.has(d.token);
    // this just brings Close & erase in line with that same pattern. Stays
    // silently idempotent (always {ok:true}) either way, so this doesn't
    // leak whether a given code currently exists to an unauthenticated caller.
    const room = await ensureConversationLoaded(d.code);
    if (room && room.members.has(d.token)) {
      if (hasUnacknowledgedPrivacyCaptureEventFrom(room, d.token)) {
        return resErr(res,'A capture alert is waiting for the other participant to open it. This conversation cannot be erased yet.',409,
          { pendingPrivacyAlert:true });
      }
      destroyRoom(d.code);
    }
    return res200(res,{ok:true});
  }

  // POST /api/make-persistent — converts an ORDINARY room into a permanent
  // link in place: same code, same history, same encryption keys, nothing
  // resets. This is the "you've reopened this a few times, want it to stop
  // expiring?" conversion path, distinct from /api/revoke-link below, which
  // deliberately destroys and replaces a room. Nothing is destroyed here —
  // it's purely an exemption from the TTL sweep from this point forward.
  if (path==='/api/make-persistent' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (!room.persistent) {
      room.persistent = true;
      // The true historical moment the second person first joined was
      // never tracked for an ordinary room — backfill with "now" if both
      // are already members (which they almost certainly are, by the time
      // someone's reopened this room enough to see the suggestion). Not
      // exact, but honest about the relationship being real at the point
      // of conversion rather than claiming a start date that isn't real.
      if (!room.connectedSince && room.members.size >= 2) room.connectedSince = Date.now();
      if (room.totalMessageCount === undefined) room.totalMessageCount = 0;
      console.log(`Conversation made persistent: ${logCode(d.code)}`);
    }
    return res200(res, { ok: true, persistent: true, connectedSince: room.connectedSince || null, totalMessageCount: room.totalMessageCount || 0 });
  }

  // POST /api/revoke-link — kills a permanent Anon Link (and everything in
  // it) so a new one can be minted. Same destructive effect as /api/close,
  // but named/scoped separately since it's reached from a different part
  // of the UI (room settings, not the header's Close & erase) and only
  // makes sense for persistent rooms — trying it on an ordinary room is
  // almost certainly a client bug, not a real revoke request, so it's
  // rejected rather than silently doing a full close.
  if (path==='/api/revoke-link' && method==='POST') {
    const room = await ensureConversationLoaded(d.code);
    if (!room) return resErr(res,'Conversation not found.',404);
    if (!room.members.has(d.token)) return resErr(res,'Not in conversation.',403);
    if (!room.persistent) return resErr(res,'This conversation is not persistent.',400);
    if (hasUnacknowledgedPrivacyCaptureEventFrom(room, d.token)) {
      return resErr(res,'A capture alert is waiting for the other participant to open it. This link cannot be revoked yet.',409,
        { pendingPrivacyAlert:true });
    }
    destroyRoom(d.code);
    console.log(`Anon Link revoked: ${logCode(d.code)}`);
    return res200(res,{ok:true});
  }

  // GET /api/admin/stats — identity metadata and aggregate conversation
  // health, gated by a shared-secret key set via the ADMIN_KEY env var. It
  // never returns account credentials, recovery material, room credentials,
  // push endpoints, encryption keys, or encrypted/decrypted message bodies.
  // Returns a 404 rather
  // than 401/403 on a missing/wrong key so the endpoint's existence isn't
  // revealed to anyone who doesn't already have the key.
  //
  // Key travels via an Authorization: Bearer header now, not ?key=... in the
  // query string — a query string lands in Railway's access logs, browser
  // history, and any referrer header, the exact same exposure already fixed
  // for /api/poll, /api/check_typing, and the WS signaling auth. Compared
  // with crypto.timingSafeEqual rather than !== so a wrong guess can't be
  // narrowed down via response-time differences; timingSafeEqual throws on
  // mismatched buffer lengths, so that has to be checked first.
  if ((path === '/api/admin/stats' && method === 'GET') || (path === '/api/admin/vaisha-voice/invites' && ['GET','POST'].includes(method)) || (path === '/api/admin/vaisha-voice/revoke' && method === 'POST') || (path === '/api/admin/health' && method === 'GET') || (path === '/api/admin/allocate-number' && method === 'POST') || (path === '/api/admin/announcements' && method === 'POST') || (path === '/api/admin/test-account' && method === 'POST') || (path === '/api/admin/safety' && ['GET','POST'].includes(method))) {
    const authHeader = (headers && headers['authorization']) || '';
    const bearerMatch = /^Bearer (.+)$/.exec(authHeader);
    const providedKey = bearerMatch ? bearerMatch[1] : null;
    const expectedKey = ADMIN_KEY;
    if (!expectedKey || !providedKey) {
      res.writeHead(404); res.end(); return;
    }
    if (await isRateLimited(`admin-auth:${ip}`, 10, ADMIN_AUTH_WINDOW_MS)) {
      res.writeHead(404); res.end(); return;
    }
    const providedBuf = Buffer.from(providedKey);
    const expectedBuf = Buffer.from(expectedKey);
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      // Count failed guesses only. The dashboard refreshes every 15 seconds;
      // counting successful requests here locked a legitimate administrator
      // out after ten refreshes even though every supplied key was correct.
      await rateLimited(`admin-auth:${ip}`, 10, ADMIN_AUTH_WINDOW_MS);
      res.writeHead(404); res.end(); return;
    }
    if (path.startsWith('/api/admin/vaisha-voice/')) return handleVaishaVoiceAccess({path,method,data:d,res,ip,admin:true});
    if (path === '/api/admin/allocate-number') {
      res.setHeader('Cache-Control','no-store');
      if (typeof d.privateNumber !== 'string' || !/^[2-9][0-9]{5,9}$/.test(d.privateNumber)) return resErr(res,'Enter 6–10 digits, starting with 2–9.',400);
      if (await rateLimited('admin-number-allocation',20,60*60*1000)) return resErr(res,'Allocation limit reached. Try again later.',429);
      const privateNumber=d.privateNumber;
      if (!isNumberAvailable(privateNumber,{activeNumbers:privateNumbers,lifecycle:privateNumberLifecycle})) return resErr(res,'This number is unavailable.',409);
      const reservationToken=crypto.randomBytes(16).toString('base64url');
      const tokenHash=crypto.createHash('sha256').update(reservationToken).digest('hex');
      const reservedUntil=Date.now()+7*DAY_MS;
      const reserved=postgresEnabled ? await postgresStore.reservePrivateNumber(privateNumber,tokenHash,'admin-gift',reservedUntil) : (()=>{
        const current=privateNumberReservations.get(privateNumber);
        if(current && (current.assignedAccountId || current.reservedUntil>=Date.now())) return false;
        privateNumberReservations.set(privateNumber,{tokenHash,category:'admin-gift',reservedUntil});return true;
      })();
      if(!reserved) return resErr(res,'This number is assigned, reserved or retired.',409);
      return res200(res,{ok:true,privateNumber,reservedUntil,claimUrl:`https://vaultlix.com/#g=${privateNumber}.${reservationToken}`});
    }
    if (path === '/api/admin/test-account') {
      res.setHeader('Cache-Control','no-store');
      if (typeof d.privateNumber !== 'string' || typeof d.isTestAccount !== 'boolean') {
        return resErr(res, 'Choose whether this identity is a test account.', 400);
      }
      const found = accountByPrivateNumber(d.privateNumber);
      if (!found) return resErr(res, 'Vaultlix identity not found.', 404);
      const isTestAccount = d.isTestAccount === true;
      if (postgresEnabled) {
        const updated = await postgresStore.setTestAccount(found.accountId, isTestAccount);
        if (!updated) return resErr(res, 'Vaultlix identity not found.', 404);
      }
      found.account.isTestAccount = isTestAccount;
      if (!postgresEnabled) saveAccounts();
      return res200(res, { ok:true, privateNumber:found.account.privateNumber, isTestAccount:found.account.isTestAccount });
    }
    if (path === '/api/admin/announcements') {
      res.setHeader('Cache-Control','no-store');
      const decodedMedia = decodeAnnouncementMedia(d.mediaDataUrl);
      if (decodedMedia.error) return resErr(res, decodedMedia.error, 400);
      const checked = validateAnnouncement(d, { hasMedia:!!decodedMedia.value });
      if (checked.error) return resErr(res, checked.error, 400);
      const decodedThumbnail = decodeAnnouncementThumbnail(d.thumbnailDataUrl);
      if (decodedThumbnail.error) return resErr(res, decodedThumbnail.error, 400);
      const experience = validateAnnouncementExperience(d);
      if (experience.error) return resErr(res, experience.error, 400);
      let scheduledAt = null;
      if (d.scheduledAt !== undefined && d.scheduledAt !== null && d.scheduledAt !== '') {
        scheduledAt = Date.parse(String(d.scheduledAt));
        if (!Number.isFinite(scheduledAt) || scheduledAt < Date.now() + 60 * 1000) {
          return resErr(res, 'Choose a notification time at least one minute from now.', 400);
        }
        if (scheduledAt > Date.now() + ANNOUNCEMENT_SCHEDULE_MAX_MS) {
          return resErr(res, 'Schedule notifications no more than 30 days ahead.', 400);
        }
        if (!postgresEnabled) return resErr(res, 'Notification scheduling is temporarily unavailable.', 503);
      }
      if (await rateLimited(`admin-announcement:${checked.value.audience}`, checked.value.audience === 'all' ? 6 : 30, 60 * 60 * 1000)) {
        return resErr(res, 'Announcement sending limit reached. Try again later.', 429);
      }
      let thumbnail = null, media = null;
      try {
        media = await storeAnnouncementMedia(decodedMedia.value);
        thumbnail = await storeAnnouncementThumbnail(decodedThumbnail.value || (decodedMedia.value?.kind === 'image' ? decodedMedia.value.bytes : null));
      }
      catch (error) { return resErr(res, error.message || 'Could not prepare the thumbnail.', 503); }
      const id = crypto.randomUUID();
      const record = {
        id, ...checked.value,
        thumbnailObjectKey:thumbnail?.objectKey || null,
        mediaObjectKey:media?.objectKey || null,
        mediaType:media?.mediaType || null,
        viewOnce:experience.value.viewOnce,
        ctaLabel:experience.value.ctaLabel,
        ctaAction:experience.value.ctaAction,
        expiresAfterMs:experience.value.expiryHours * 60 * 60 * 1000,
        scheduledAt:scheduledAt || Date.now(), createdAt:Date.now(),
      };
      if (scheduledAt) {
        await postgresStore.scheduleAdminAnnouncement(record);
        return res200(res, { ok:true, scheduled:true, id, scheduledAt, audience:checked.value.audience, platform:checked.value.platform });
      }
      if (postgresEnabled) await postgresStore.scheduleAdminAnnouncement({ ...record, status:'sending' });
      const result = await deliverAdminAnnouncement(record);
      if (postgresEnabled) await postgresStore.completeAdminAnnouncement(id, result, result.sentAt);
      console.log(`Admin announcement: audience=${checked.value.audience} platform=${checked.value.platform} targeted=${result.targeted} delivered=${result.delivered}`);
      return res200(res, { ok:true, audience:checked.value.audience, platform:checked.value.platform, ...result });
    }
    if (path === '/api/admin/health') {
      res.setHeader('Cache-Control','no-store');
      return res200(res, await getSystemHealth());
    }
    if (path === '/api/admin/safety') {
      res.setHeader('Cache-Control','no-store');
      if (method === 'GET') {
        const reports = await safetyStore.list();
        // Never expose room credentials or account identifiers in the queue.
        return res200(res,{reports:reports.map(({roomCode,reporterAccountId,reportedAccountId,...r})=>({...r,canClose:!!roomCode,canModerateAccount:!!reportedAccountId})),owner:'Vasanthkumar',responseHours:24});
      }
      if(typeof d.note !== 'string') return resErr(res,'A review note is required.',400);
      const closedCodes = new Set();
      let moderatedAccount = null;
      let moderatedAccountId = null;
      let revokedMembers = [];
      let revokedSessionHashes = [];
      let removedStatusRecipients = [];
      let restrictionChangedAccountId = null;
      try {
        await safetyStore.review(d.id,d.status,`${d.note || ''}${d.accountAction && d.accountAction !== 'none' ? ' [Account: '+d.accountAction+']' : ''}`,d.expectedUpdatedAt, async (report,client) => {
          const codes = new Set();
          if (d.accountAction && !['none','suspend','restore'].includes(d.accountAction)) throw Error('Invalid account action.');
          if (d.accountAction && d.accountAction !== 'none') {
            if(!report.reportedAccountId || d.status !== 'resolved') throw Error('Resolve the report with a note before changing account access.');
            await safetyStore.setSuspended(report.reportedAccountId,d.accountAction==='suspend',client);
            restrictionChangedAccountId = report.reportedAccountId;
            if(d.accountAction==='suspend') {
              const account = accounts.get(report.reportedAccountId);
              if (!account) throw Error('Reported account no longer exists.');
              revokedMembers = await acceptedRoomMembersForAccount(report.reportedAccountId);
              await safetyStore.revokeRoomMembers(report.reportedAccountId, revokedMembers, client);
              removedStatusRecipients = await statusStore.removeAllByAuthor(report.reportedAccountId, client);
              revokedSessionHashes = (account.sessions || []).map(session => session.tokenHash);
              moderatedAccount = {...account, sessions:[], pushDestinations:[]};
              moderatedAccountId = report.reportedAccountId;
              if (client) await postgresStore.saveAccount(report.reportedAccountId, moderatedAccount, client);
              if(report.roomCode) codes.add(report.roomCode);
            } else {
              await safetyStore.restoreRoomMembers(report.reportedAccountId, client);
            }
          }
          if (d.closeConversation === true) {
            if (!report.roomCode || d.status !== 'resolved') throw Error('Select Resolved and add a resolution note before closing a conversation.');
            codes.add(report.roomCode);
          }
          for(const code of [...codes].sort()) {
            if (client) {
              await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',[code]);
              await postgresStore.deleteConversation(code,client);
            } else destroyRoom(code);
            closedCodes.add(code);
          }
        });
      } catch(error) { return resErr(res,error.message,409); }
      if (restrictionChangedAccountId) {
        safetyStore.invalidateAccountRestrictionCache(restrictionChangedAccountId);
        if (d.accountAction === 'suspend') safetyStore.invalidateRoomRestrictionCache(revokedMembers);
        else safetyStore.revocationLookups.clear();
      }
      if (moderatedAccount) {
        accounts.set(moderatedAccountId, moderatedAccount);
        if (!postgresEnabled) saveAccounts();
        closeReplacedAccountSockets(moderatedAccountId, new Set(revokedSessionHashes), false);
        const tokenRoutes = revokedMembers.map(member => conversationTokenRoute(member.tokenHash));
        closeModeratedSocketsLocal(opaqueRouteId(moderatedAccountId), tokenRoutes);
        realtimeCoordinator.publish('safety-account-suspended', { accountRouteId:opaqueRouteId(moderatedAccountId), tokenRoutes }).catch(() => {});
        for (const recipientId of removedStatusRecipients) publishInboxAccount(recipientId, 'status-update');
        sweepStatusMediaGarbage().catch(error => console.error('Status cleanup failed:', error.message));
      }
      if (postgresEnabled) for(const code of closedCodes) destroyRoom(code,true);
      return res200(res,{ok:true});
    }
    const total = analytics.roomsCreatedTemporary + analytics.roomsCreatedPermanent;
    const now = Date.now();
    const activeCutoff = now - 60 * 1000;
    let activeAnonymousSessions = 0;
    let occupiedVaults = 0;
    let permanentVaults = 0;
    let temporaryVaults = 0;
    let activeCalls = 0;
    let ringingCalls = 0;
    let storedCiphertextMessages = 0;
    for (const room of rooms.values()) {
      if (room.persistent) permanentVaults++; else temporaryVaults++;
      if (room.members.size > 0) occupiedVaults++;
      for (const member of room.members.values()) {
        if ((member.lastSeen || 0) >= activeCutoff) activeAnonymousSessions++;
      }
      if (room.ringingUntil && room.ringingUntil > now) ringingCalls++;
      if (room.activeCall) activeCalls++;
      storedCiphertextMessages += room.msgs.length;
    }
    const durableConversationStats = postgresEnabled
      ? await postgresStore.conversationStats(activeCutoff)
      : null;
    if (durableConversationStats) {
      occupiedVaults = durableConversationStats.occupiedConversations;
      permanentVaults = durableConversationStats.permanentConversations;
      temporaryVaults = durableConversationStats.temporaryConversations;
      activeAnonymousSessions = durableConversationStats.activeMembers;
      storedCiphertextMessages = durableConversationStats.storedMessages;
    }
    const activeConversationCount = durableConversationStats?.activeConversations ?? rooms.size;
    const memory = process.memoryUsage();
    const days = Object.entries(analytics.daily || {})
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-90)
      .map(([date, values]) => ({ date, ...values }));
    let activeIdentitySessions = 0;
    let notificationReadyIdentities = 0;
    let pendingConnectionRequests = 0;
    const identities = Array.from(accounts.values())
      .map(account => {
        const retention = accountRetention(account, now);
        return {
          displayName: account.displayName,
          privateNumber: account.privateNumber,
          createdAt: account.createdAt || null,
          updatedAt: account.updatedAt || account.createdAt || null,
          lastActiveAt:account.lastActiveAt || null,
          lastUsedLocation:account.lastLogin || null,
          numberCategory:account.numberCategory || 'standard',
          numberProtection:retention.reason,
          reclaimAt:retention.reclaimAt,
          activeDevices: (account.sessions || []).filter(session => session.expiresAt > now).length,
          notificationDevices: (account.pushDestinations || []).length,
          pendingRequests: (account.connectionRequests || []).filter(request => request.status === 'pending').length,
          acquisitionSource:account.acquisitionSource || null,
          activation:account.activation || {},
          isTestAccount:!!account.isTestAccount,
          ...describeAccountClients(account),
        };
      })
      // lastActiveAt (kept fresh by the inbox socket's pong heartbeat) reflects
      // genuine recent use; updatedAt only moves on account-record changes
      // (password, recovery, profile, bundle sync) and can sit stale for a
      // continuously active user, so it ranked real activity wrong here.
      .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
    for (const identity of identities) {
      activeIdentitySessions += identity.activeDevices;
      if (identity.notificationDevices > 0) notificationReadyIdentities++;
      pendingConnectionRequests += identity.pendingRequests;
    }
    const ciphertextLoad = GLOBAL_BYTE_BUDGET ? totalByteSize / GLOBAL_BYTE_BUDGET : 1;
    const conversationLoad = MAX_CONCURRENT_ROOMS ? activeConversationCount / MAX_CONCURRENT_ROOMS : 1;
    const healthStatus = !postgresEnabled ? 'critical'
      : ciphertextLoad >= 0.85 || conversationLoad >= 0.85 ? 'degraded'
      : 'healthy';
    res.setHeader('Cache-Control', 'no-store');
    return res200(res, {
      generatedAt: now,
      privacy: {
        mode: 'identity-operations',
        showsAccountProfiles: true,
        storesVaultCodes: false,
        storesIpAddresses: false,
        canReadMessages: false,
      },
      live: {
        registeredIdentities: accounts.size,
        activeIdentitySessions,
        notificationReadyIdentities,
        pendingConnectionRequests,
        activeConversations: activeConversationCount,
        activeVaults: activeConversationCount,
        occupiedVaults,
        permanentVaults,
        temporaryVaults,
        activeAnonymousSessions,
        authenticatedSignalSockets: signalingSockets.size + nativeCallSignalingSockets.size,
        activeCalls,
        ringingCalls,
        storedCiphertextMessages,
      },
      identities,
      funnel: buildActivationFunnel(accounts.values(), now),
      lifetime: {
        roomsCreatedTemporary: analytics.roomsCreatedTemporary,
        roomsCreatedPermanent: analytics.roomsCreatedPermanent,
        totalRoomsCreated: total,
        permanentPct: total ? Math.round((analytics.roomsCreatedPermanent / total) * 100) : 0,
        joins: analytics.joins || 0,
        messagesRelayed: analytics.messagesRelayed || 0,
        callsStarted: analytics.callsStarted || 0,
        callsAnswered: analytics.callsAnswered || 0,
      },
      system: {
        healthStatus,
        durableStorage: postgresEnabled ? 'PostgreSQL connected' : 'Unavailable',
        attachmentStorage: objectStorageEnabled ? 'Object storage connected' : 'Unavailable',
        realtimeCoordination: realtimeCoordinator.ready ? 'Redis connected' : 'Single-replica mode',
        realtimeInstance: realtimeCoordinator.instanceId.slice(0, 8),
        uptimeSeconds: Math.floor((now - PROCESS_STARTED_AT) / 1000),
        nodeVersion: process.version,
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        ciphertextBytes: totalByteSize,
        ciphertextBudgetBytes: GLOBAL_BYTE_BUDGET,
        roomCapacity: MAX_CONCURRENT_ROOMS,
      },
      daily: days,
    });
  }

  resErr(res,'Not found.',404);
}

// ── CALL SIGNALING (WebSocket) ───────────────────────────────────────────
// Carries offer/answer/ICE candidates for calling — added alongside the
// existing HTTP polling above, not replacing it. Messages, reactions,
// receipts and deletes all still go through /api/poll exactly as before;
// this channel exists only because call setup needs to be near-instant in
// a way a 2-second poll loop can't deliver.
//
// The server here is a dumb, blind relay, on purpose: every message this
// forwards has its real content (SDP, ICE candidates) already encrypted
// client-side with the room's existing E2E key before it ever reaches this
// process — see encryptSignalPayload/decryptSignalEnvelope in the client.
// What this process sees is `{ type, envelope }`, where `envelope` is
// opaque ciphertext it cannot read or usefully tamper with. That matters
// specifically for calling: a WebRTC call's DTLS fingerprint travels inside
// the SDP, and whoever controls the signaling channel unencrypted could
// otherwise substitute their own fingerprint and sit in the middle of a
// call that still looks end-to-end encrypted at the media layer. Keeping
// this server blind to the payload is what closes that gap.
// ws defaults to 100MB per frame with no explicit maxPayload — this relay
// only ever needs to carry small signaling messages (call state, SDP,
// ICE candidates), so that default was pure unused headroom an attacker
// could exploit. Measured (not guessed) the real ceiling: an actual
// audio+video SDP offer, generated by this browser engine's real WebRTC
// stack (VP8/VP9/AV1/H264 codec lists, RTX, RED, etc.) and run through
// this app's real encryptSignalPayload+encryptMsg chain, came out to
// ~8.5KB on the wire — the largest legitimate signaling message this app
// sends (audio-only offers and answers measured smaller, ~2-8KB). 64KB
// gives ~7.5x headroom above that measured max for codec/extension
// variation across devices, while still being a hard, meaningful cap
// (down from ws's 100MB default).
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const inboxWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

// One live socket per participant, keyed by their room token — not by room
// code, since a signaling message needs to reach one specific person, not
// broadcast to a room. Same token space /api/poll already authenticates
// against; nothing new to trust here.
const signalingSockets = new Map();
// Native iOS incoming calls have a separate signaling owner. Keeping this
// socket alongside (rather than replacing) WKWebView's socket prevents a
// foreground/reconnect race from sending an offer or hang-up to the wrong
// WebRTC engine. When present, it has priority for signals addressed to
// that participant; the web socket remains available for outgoing web calls.
const nativeCallSignalingSockets = new Map();
const inboxAccountSockets = new Map();
const inboxAccountSocketsByRoute = new Map();
const signalingSocketsByRoute = new Map();
const nativeCallSignalingSocketsByRoute = new Map();
// Direct fan-out index: room code -> sockets currently subscribed to it.
// Without this, every message/receipt/typing event scanned every online
// account socket just to find the two participants, making event delivery
// O(all online devices). Keep account ownership separately for auth and
// cleanup, while this index makes ordinary room delivery O(participants).
const inboxSocketsByRoom = new Map();
const inboxSequenceByAccount = new Map();

async function nextInboxSequence(accountId) {
  const shared = await realtimeCoordinator.nextInboxSequence(accountId);
  if (shared !== null) return shared;
  const next = (inboxSequenceByAccount.get(accountId) || 0) + 1;
  inboxSequenceByAccount.set(accountId, next);
  return next;
}

// Live inbox subscriptions deliberately stay process-only. The durable account
// file therefore still cannot reveal which vaults belong to an identity. When
// a device reconnects it proves each room membership again with its existing
// bearer token and catches up from the room's durable sequence counters.
async function publishInboxRoomLocal(roomCode, change, { excludeToken = null, excludeRouteId = null, payload = null } = {}) {
  const sockets = inboxSocketsByRoom.get(roomCode);
  if (!sockets) return;
  for (const ws of sockets) {
    const subscribedToken = ws.inboxSubscriptions?.get(roomCode);
    if (!subscribedToken || subscribedToken === excludeToken ||
        (excludeRouteId && opaqueRouteId(subscribedToken) === excludeRouteId) ||
        ws.readyState !== ws.OPEN || !ws.accountId) continue;
    try {
      ws.send(JSON.stringify({
        type: change === 'typing' ? 'typing' : 'room-update',
        roomCode,
        change,
        sequence: await nextInboxSequence(ws.accountId),
        ...(payload || {}),
      }));
    } catch (e) {}
  }
}

function publishInboxRoom(roomCode, change, { excludeToken = null, payload = null } = {}) {
  publishInboxRoomLocal(roomCode, change, { excludeToken, payload });
  realtimeCoordinator.publish('inbox-room', {
    roomCode, change, excludeRouteId:excludeToken ? opaqueRouteId(excludeToken) : null, payload,
  }).catch(() => {});
}

async function publishInboxAccountLocal(accountId, accountRouteId, change, payload = null) {
  const sockets = accountId ? inboxAccountSockets.get(accountId) : inboxAccountSocketsByRoute.get(accountRouteId);
  if (!sockets) return;
  const sequenceAccountId = accountId || [...sockets][0]?.accountId;
  if (!sequenceAccountId) return;
  for (const ws of sockets) {
    if (ws.readyState !== ws.OPEN) continue;
    try {
      ws.send(JSON.stringify({ type:'account-update', change, sequence:await nextInboxSequence(sequenceAccountId), ...(payload || {}) }));
    } catch (e) {}
  }
}

// Group typing is a live-only event: its own message type, no sequence number, and nothing for a client
// to catch up on, so a burst of it never makes anyone refresh their inbox.
const GROUP_TYPING_MEMBER_TTL_MS = 10 * 1000;
const GROUP_TYPING_BLOCK_TTL_MS = 30 * 1000;
const groupTypingMemberCache = new Map();
const groupTypingBlockCache = new Map();

async function activeGroupMemberIds(groupId) {
  const now = Date.now();
  const cached = groupTypingMemberCache.get(groupId);
  if (cached && now - cached.at < GROUP_TYPING_MEMBER_TTL_MS) return cached.ids;
  const group = await groupStore.get(groupId);
  const ids = group ? group.members.filter(member => member.active).map(member => member.accountId) : [];
  if (groupTypingMemberCache.size > 2000) groupTypingMemberCache.delete(groupTypingMemberCache.keys().next().value);
  groupTypingMemberCache.set(groupId, { at:now, ids });
  return ids;
}

async function groupTypingBlocked(recipientId, senderId) {
  const key = `${recipientId}|${senderId}`;
  const now = Date.now();
  const cached = groupTypingBlockCache.get(key);
  if (cached && now - cached.at < GROUP_TYPING_BLOCK_TTL_MS) return cached.blocked;
  const blocked = await safetyStore.blocked(recipientId, senderId);
  if (groupTypingBlockCache.size > 5000) groupTypingBlockCache.delete(groupTypingBlockCache.keys().next().value);
  groupTypingBlockCache.set(key, { at:now, blocked });
  return blocked;
}

function publishGroupTypingLocal(accountId, accountRouteId, payload) {
  const sockets = accountId ? inboxAccountSockets.get(accountId) : inboxAccountSocketsByRoute.get(accountRouteId);
  if (!sockets) return;
  const message = JSON.stringify({ type:'group-typing', ...payload });
  for (const ws of sockets) {
    if (ws.readyState !== ws.OPEN) continue;
    try { ws.send(message); } catch (e) {}
  }
}

function publishGroupTyping(accountId, payload) {
  const accountRouteId = opaqueRouteId(accountId);
  publishGroupTypingLocal(accountId, accountRouteId, payload);
  realtimeCoordinator.publish('group-typing', { accountRouteId, payload }).catch(() => {});
}

function publishInboxAccount(accountId, change, payload = null) {
  // Membership may have changed: drop the cached member list so typing is never sent to a removed member.
  if (change === 'group-update' && payload?.groupId) groupTypingMemberCache.delete(payload.groupId);
  const accountRouteId = opaqueRouteId(accountId);
  publishInboxAccountLocal(accountId, accountRouteId, change, payload);
  realtimeCoordinator.publish('inbox-account', { accountRouteId, change, payload }).catch(() => {});
}

function sendAccountPush(accountId, payload, label) {
  const account = accounts.get(accountId);
  if (!account) return;
  const encoded = JSON.stringify(payload);
  for (const destination of account.pushDestinations || []) {
    sendMemberPush(destination, encoded, { urgency:'normal', TTL:3600, label });
  }
}

function closeReplacedAccountSocketsLocal(accountId, accountRouteId, revokedTokenHashes, replacedByAnotherDevice) {
  const sockets = accountId ? inboxAccountSockets.get(accountId) : inboxAccountSocketsByRoute.get(accountRouteId);
  if (!sockets) return;
  for (const ws of [...sockets]) {
    if (!revokedTokenHashes.has(ws.sessionTokenHash)) continue;
    try {
      if (replacedByAnotherDevice) {
        ws.send(JSON.stringify({ type:'account-update', change:'session-replaced', accountId }));
        ws.close(4004, 'Signed in on another device');
      } else {
        // Refreshing credentials on this installation invalidates the old
        // token, but is not a device replacement. A 4004 here made the old
        // socket erase newly restored local state in a response/close race.
        ws.close(4003, 'Session refreshed on this device');
      }
    } catch (e) {}
  }
}

function closeReplacedAccountSockets(accountId, revokedTokenHashes, replacedByAnotherDevice) {
  const accountRouteId = opaqueRouteId(accountId);
  closeReplacedAccountSocketsLocal(accountId, accountRouteId, revokedTokenHashes, replacedByAnotherDevice);
  realtimeCoordinator.publish('account-session-close', {
    accountRouteId, revokedTokenHashes:[...revokedTokenHashes], replacedByAnotherDevice,
  }).catch(() => {});
}

function closeModeratedSocketsLocal(accountRouteId, tokenRoutes) {
  for (const ws of [...(inboxAccountSocketsByRoute.get(accountRouteId) || [])]) {
    try { ws.close(4003, 'Account suspended'); } catch (_) {}
  }
  for (const routeId of tokenRoutes) {
    for (const registry of [signalingSocketsByRoute, nativeCallSignalingSocketsByRoute]) {
      const ws = registry.get(routeId);
      if (ws) try { ws.close(4001, 'Account suspended'); } catch (_) {}
    }
  }
}

async function clearAccountRoomPushDestinations(accountId, account) {
  const affected = new Map();
  for (const request of account.connectionRequests || []) {
    if (request.status !== 'accepted' || typeof request.inviteUrl !== 'string') continue;
    const match = request.inviteUrl.match(/^https:\/\/vaultlix\.com\/join\/([a-z0-9-]+)/i);
    if (!match || affected.has(match[1].toLowerCase())) continue;
    const roomCode = match[1].toLowerCase();
    const room = await ensureConversationLoaded(roomCode);
    if (!room) continue;
    const slot = request.recipientAccountId === accountId ? 1 :
      (request.senderAccountId === accountId ? 2 : null);
    if (!slot) continue;
    const memberEntry = [...room.members].find(([, member]) => member.slot === slot);
    if (!memberEntry) continue;
    const member = memberEntry[1];
    member.pushSub = null;
    member.fcmToken = null;
    member.apnsToken = null;
    member.apnsEnvironment = null;
    member.voipToken = null;
    member.voipEnvironment = null;
    member.nativeRoomHandle = null;
    affected.set(roomCode, memberEntry);
  }
  if (postgresEnabled) {
    await Promise.all([...affected].map(([roomCode, [memberToken, member]]) =>
      postgresStore.upsertConversationMember(roomCode, member.slot, memberToken, member)));
  }
}

async function replaceAccountLoginSession(accountId, account, deviceHash, options = {}) {
  const now = Date.now();
  const activeSessions = (account.sessions || []).filter(session => session.expiresAt > now);
  const revokedTokenHashes = new Set(activeSessions.map(session => session.tokenHash));
  const differentDevice = activeSessions.some(session => !deviceHash || !session.deviceHash || session.deviceHash !== deviceHash);

  if (differentDevice) {
    const payload = JSON.stringify({
      title:options.notificationTitle || 'Vaultlix signed out',
      body:options.notificationBody || 'Your Vaultlix identity was signed in on another device. This device has been signed out.',
      tag:options.notificationTag || 'vaultlix-session-replaced',
      sessionReplaced:true,
      accountId,
    });
    const previousDestinations = account.pushDestinations || [];
    for (const destination of previousDestinations) {
      if (deviceHash && destination.deviceHash === deviceHash) continue;
      sendMemberPush(destination, payload, { urgency:'high', TTL:3600, label:'session replacement' });
    }
    account.pushDestinations = previousDestinations.filter(destination => deviceHash && destination.deviceHash === deviceHash);
    await clearAccountRoomPushDestinations(accountId, account);
  }

  account.sessions = [];
  closeReplacedAccountSockets(accountId, revokedTokenHashes, differentDevice);
  return newAccountSession(account, deviceHash);
}

function hasLiveInboxSubscription(roomCode, token, exceptSocket = null) {
  const sockets = inboxSocketsByRoom.get(roomCode);
  if (!sockets) return false;
  for (const socket of sockets) {
    if (socket !== exceptSocket && socket.readyState === socket.OPEN && socket.inboxSubscriptions?.get(roomCode) === token) return true;
  }
  return false;
}

function replaceInboxSubscriptions(ws, subscriptions) {
  for (const code of ws.inboxSubscriptions.keys()) {
    if (subscriptions.has(code)) continue;
    const sockets = inboxSocketsByRoom.get(code);
    if (!sockets) continue;
    sockets.delete(ws);
    if (sockets.size === 0) inboxSocketsByRoom.delete(code);
  }
  for (const code of subscriptions.keys()) {
    let sockets = inboxSocketsByRoom.get(code);
    if (!sockets) { sockets = new Set(); inboxSocketsByRoom.set(code, sockets); }
    sockets.add(ws);
  }
  ws.inboxSubscriptions = subscriptions;
}

// Every type handleSignalMessage() actually branches on in client/index.html
// (checked against that source directly, not from memory) — anything else
// is silently dropped rather than relayed.
const SIGNAL_TYPE_ALLOWLIST = new Set([
  'call-invite', 'call-ringing', 'call-accept', 'call-decline', 'call-busy', 'call-restart-request',
  'call-hangup', 'offer', 'answer', 'ice-candidate', 'call-reaction', 'call-video-state', 'call-video-request', 'call-video-response',
]);
const CALL_TERMINAL_TTL_MS = 2 * 60 * 1000;

function activeCallTerminalFor(room, recipientToken, now = Date.now()) {
  const terminal = room?.callTerminal;
  if (!terminal || typeof terminal.inviteId !== 'string' ||
      sameConversationToken(terminal.endedByToken || '', recipientToken) || now - terminal.endedAt > CALL_TERMINAL_TTL_MS) {
    if (terminal && now - (terminal.endedAt || 0) > CALL_TERMINAL_TTL_MS) room.callTerminal = null;
    return null;
  }
  return terminal;
}

function sendCallTerminalControl(socket, terminal) {
  if (!socket || socket.readyState !== socket.OPEN || !terminal) return false;
  try {
    socket.send(JSON.stringify({
      type:'call-terminal', inviteId:terminal.inviteId,
      endedAt:terminal.endedAt, callOutcome:terminal.callOutcome || 'ended',
    }));
    return true;
  } catch (error) {
    return false;
  }
}

function sendLocalSignalByRoute(routeId, signal, allOwners = false) {
  const nativeSocket = nativeCallSignalingSocketsByRoute.get(routeId);
  const webSocket = signalingSocketsByRoute.get(routeId);
  const sockets = allOwners
    ? new Set([nativeSocket, webSocket])
    : new Set([nativeSocket && nativeSocket.readyState === nativeSocket.OPEN ? nativeSocket : webSocket]);
  let delivered = false;
  for (const socket of sockets) {
    if (!socket || socket.readyState !== socket.OPEN) continue;
    try { socket.send(JSON.stringify(signal)); delivered = true; } catch (error) {}
  }
  return delivered;
}

async function deliverSignalToToken(token, signal, { allOwners = false } = {}) {
  // Redis owns the cross-replica routing decision when available, including
  // native-over-WebView priority. If the lease resolves to this process (or
  // Redis is unavailable), the existing in-process fast path remains intact.
  const remoteDelivered = realtimeCoordinator.ready
    ? await realtimeCoordinator.routeSignal(token, signal, { allOwners }) : false;
  if (remoteDelivered && !allOwners) return true;
  const localDelivered = sendLocalSignalByRoute(opaqueRouteId(token), signal, allOwners);
  return remoteDelivered || localDelivered;
}

async function deliverSignalToMember(tokenOrHash, signal, { allOwners = false } = {}) {
  const routeId = conversationTokenRoute(tokenOrHash);
  const remoteDelivered = realtimeCoordinator.ready
    ? await realtimeCoordinator.routeSignalByRoute(routeId, signal, { allOwners }) : false;
  if (remoteDelivered && !allOwners) return true;
  const localDelivered = sendLocalSignalByRoute(routeId, signal, allOwners);
  return remoteDelivered || localDelivered;
}

function handleRealtimeEvent(event) {
  if (event.type === 'safety-account-suspended' && event.accountRouteId && Array.isArray(event.tokenRoutes)) {
    closeModeratedSocketsLocal(event.accountRouteId, event.tokenRoutes);
    return;
  }
  if (event.type === 'conversation-invalidated' && typeof event.roomCode === 'string') {
    evictConversationCache(event.roomCode);
    return;
  }
  if (event.type === 'signal' && event.routeId && event.signal) {
    sendLocalSignalByRoute(event.routeId, event.signal, event.allOwners === true);
    return;
  }
  if (event.type === 'inbox-room' && typeof event.roomCode === 'string') {
    // Presence carries only a one-way token hash across Redis. Update this
    // replica's live projection without putting a room bearer credential on
    // the broker, then wake the peer sockets already connected here.
    if (event.change === 'presence' && event.excludeRouteId && event.payload && typeof event.payload.online === 'boolean') {
      const room = rooms.get(event.roomCode);
      if (room) {
        for (const [memberToken, member] of room.members) {
          if (conversationTokenRoute(memberToken) === event.excludeRouteId) {
            member.lastSeen = event.payload.online ? Date.now() : 0;
            break;
          }
        }
      }
    }
    if (!['presence', 'typing'].includes(event.change)) evictConversationCache(event.roomCode);
    publishInboxRoomLocal(event.roomCode, event.change, {
      excludeRouteId:event.excludeRouteId || null, payload:event.payload || null,
    });
    return;
  }
  if (event.type === 'inbox-account' && event.accountRouteId) {
    publishInboxAccountLocal(null, event.accountRouteId, event.change, event.payload || null);
    return;
  }
  if (event.type === 'group-typing' && event.accountRouteId && event.payload) {
    publishGroupTypingLocal(null, event.accountRouteId, event.payload);
    return;
  }
  if (event.type === 'account-session-close' && event.accountRouteId && Array.isArray(event.revokedTokenHashes)) {
    closeReplacedAccountSocketsLocal(
      null, event.accountRouteId, new Set(event.revokedTokenHashes), event.replacedByAnotherDevice === true,
    );
  }
}

srv.on('upgrade', (req, socket, head) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (e) { socket.destroy(); return; }
  if (u.pathname === '/ws/nexa-video-agent') { nexaVideo.upgrade(req,socket,head); return; }
  if (u.pathname === '/ws/vaisha-voice') { handleVaishaVoice.upgrade(req,socket,head); return; }
  if (u.pathname === '/ws/inbox') {
    inboxWss.handleUpgrade(req, socket, head, (ws) => inboxWss.emit('connection', ws, req));
    return;
  }
  if (u.pathname !== '/ws/signal') { socket.destroy(); return; }

  // Auth used to happen right here, reading code/token off the query
  // string — the socket opens "blind" now instead, and must authenticate
  // as its very first message once connected (see wss.on('connection')
  // below). A native browser WebSocket can't send a custom body or headers
  // during the handshake itself, so the URL used to be the only place to
  // put these — which meant the room code and auth token sat in the
  // connection URL, visible in Railway's access logs and any browser dev
  // tools network tab, the same exposure /api/poll and /api/check_typing
  // already had fixed by moving to POST bodies. This closes the same gap
  // for the one remaining place it existed.
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

inboxWss.on('connection', (ws) => {
  ws.authenticated = false;
  ws.isAlive = true;
  ws.connectionId = crypto.randomUUID();
  ws.inboxSubscriptions = new Map();
  ws.on('pong', () => {
    ws.isAlive = true;
    const now = Date.now();
    for (const [code, token] of ws.inboxSubscriptions) {
      const member = rooms.get(code)?.members.get(token);
      if (member) member.lastSeen = now;
      realtimeCoordinator.markPresence(code, token, ws.connectionId).catch(() => {});
    }
    // account.lastActiveAt otherwise only moved at the socket's initial auth
    // handshake — a healthy connection can then sit open for days of real
    // use (messages flow over the room-token-authenticated HTTP routes, not
    // this socket) without ever looking active again. The 25s ping/pong
    // already happening to keep the connection alive doubles as the signal;
    // touchAccountActivity's own persistence is already throttled (see
    // ACTIVITY_PERSIST_INTERVAL_MS), so this is just a cheap in-memory stamp
    // most of the time.
    if (ws.authenticated && ws.accountId) {
      const account = accounts.get(ws.accountId);
      if (account) touchAccountActivity(ws.accountId, account);
    }
  });
  ws.on('error', (err) => console.error('Inbox socket error:', err.message));
  const authTimer = setTimeout(() => {
    if (!ws.authenticated) { try { ws.close(4003, 'Auth timeout'); } catch (e) {} }
  }, 5000);
  authTimer.unref();

  ws.on('message', guardedSocketTask(ws, 'Inbox socket message failed', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { msg = null; }
    if (!ws.authenticated) {
      if (!msg || msg.type !== 'auth' || !validAccountId(msg.accountId) ||
          !authenticateAccountSession(msg.accountId, msg.sessionToken) ||
          await safetyStore.isSuspended(msg.accountId)) {
        clearTimeout(authTimer);
        try { ws.close(4001, 'Unauthorized'); } catch (e) {}
        return;
      }
      clearTimeout(authTimer);
      ws.authenticated = true;
      ws.accountId = msg.accountId;
      ws.sessionTokenHash = crypto.createHash('sha256').update(msg.sessionToken).digest('hex');
      let sockets = inboxAccountSockets.get(msg.accountId);
      if (!sockets) { sockets = new Set(); inboxAccountSockets.set(msg.accountId, sockets); }
      sockets.add(ws);
      ws.accountRouteId = opaqueRouteId(msg.accountId);
      let routedSockets = inboxAccountSocketsByRoute.get(ws.accountRouteId);
      if (!routedSockets) { routedSockets = new Set(); inboxAccountSocketsByRoute.set(ws.accountRouteId, routedSockets); }
      routedSockets.add(ws);
      const sharedSequence = await realtimeCoordinator.currentInboxSequence(msg.accountId);
      try { ws.send(JSON.stringify({ type:'ready', sequence:sharedSequence ?? inboxSequenceByAccount.get(msg.accountId) ?? 0 })); } catch (e) {}
      return;
    }
    if (await safetyStore.isSuspended(ws.accountId)) {
      try { ws.close(4003, 'Account suspended'); } catch (_) {}
      return;
    }
    if (!msg || msg.type !== 'subscribe' || !Array.isArray(msg.conversations)) return;
    const subscriptions = new Map();
    for (const item of msg.conversations.slice(0, 20)) {
      if (!item || typeof item.code !== 'string' || typeof item.token !== 'string') continue;
      const code = item.code.toLowerCase().trim();
      const room = await ensureConversationLoaded(code);
      if (room?.members.has(item.token) &&
          !await safetyStore.isRevokedRoomMember(code, conversationTokenHash(item.token))) subscriptions.set(code, item.token);
    }
    const previousSubscriptions = new Map(ws.inboxSubscriptions);
    replaceInboxSubscriptions(ws, subscriptions);
    for (const [code, token] of previousSubscriptions) {
      if (subscriptions.get(code) === token) continue;
      await realtimeCoordinator.clearPresence(code, token, ws.connectionId);
    }
    for (const [code, token] of subscriptions) {
      const member = rooms.get(code)?.members.get(token);
      if (member) member.lastSeen = Date.now();
      await realtimeCoordinator.markPresence(code, token, ws.connectionId);
      publishInboxRoom(code, 'presence', { excludeToken:token, payload:{ online:true } });
    }
    try { ws.send(JSON.stringify({ type:'subscribed', count:subscriptions.size })); } catch (e) {}
  }));

  ws.on('close', guardedSocketTask(ws, 'Inbox socket cleanup failed', async () => {
    if (!ws.accountId) return;
    const sockets = inboxAccountSockets.get(ws.accountId);
    if (!sockets) return;
    sockets.delete(ws);
    if (sockets.size === 0) inboxAccountSockets.delete(ws.accountId);
    const routedSockets = inboxAccountSocketsByRoute.get(ws.accountRouteId);
    if (routedSockets) {
      routedSockets.delete(ws);
      if (routedSockets.size === 0) inboxAccountSocketsByRoute.delete(ws.accountRouteId);
    }
    const closingSubscriptions = new Map(ws.inboxSubscriptions);
    replaceInboxSubscriptions(ws, new Map());
    for (const [code, token] of closingSubscriptions) {
      const stillOnlineElsewhere = await realtimeCoordinator.clearPresence(code, token, ws.connectionId);
      if (hasLiveInboxSubscription(code, token, ws) || stillOnlineElsewhere === true) continue;
      const member = rooms.get(code)?.members.get(token);
      if (member) member.lastSeen = 0;
      publishInboxRoom(code, 'presence', { excludeToken:token, payload:{ online:false } });
    }
  }));
});

wss.on('connection', (ws) => {
  ws.authenticated = false;

  // Without this, a frame that exceeds maxPayload makes ws emit an 'error'
  // event on the socket — and an 'error' event with no listener is one of
  // the few EventEmitter events Node treats specially: unhandled, it throws
  // and crashes the ENTIRE process, not just this connection. Confirmed by
  // actually triggering it (an oversized frame reproducibly killed the
  // whole server before this handler existed) rather than assuming
  // maxPayload alone was a safe, self-contained fix. This just lets ws's
  // own protocol-level close (code 1009) proceed normally — the close
  // handler below still fires and cleans up signalingSockets same as any
  // other disconnect.
  ws.on('error', (err) => {
    console.error(`Signal socket error (conversation ${ws.roomCode ? logCode(ws.roomCode) : 'pre-auth'}):`, err.message);
  });

  // Clean up on close regardless of whether auth ever completed — if it
  // didn't, ws.token was never set, so the signalingSockets lookup below is
  // just a harmless no-op.
  ws.on('close', () => {
    if (ws.token && signalingSockets.get(ws.token) === ws) {
      signalingSockets.delete(ws.token);
      signalingSocketsByRoute.delete(ws.routeId);
      realtimeCoordinator.unregisterSocket(ws.token, 'web').catch(() => {});
    }
    if (ws.token && nativeCallSignalingSockets.get(ws.token) === ws) {
      nativeCallSignalingSockets.delete(ws.token);
      nativeCallSignalingSocketsByRoute.delete(ws.routeId);
      realtimeCoordinator.unregisterSocket(ws.token, 'native').catch(() => {});
    }
  });

  // An unauthenticated socket that never sends anything gets 5 seconds to
  // do so before it's dropped — otherwise a connection that opens and just
  // sits there (deliberately or not) would hold a live socket open forever.
  const authTimer = setTimeout(() => {
    if (!ws.authenticated) { try { ws.close(4003, 'Auth timeout'); } catch(e) {} }
  }, 5000);

  ws.once('message', guardedSocketTask(ws, 'Signal socket authentication failed', async (raw) => {
    clearTimeout(authTimer);
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { msg = null; }
    if (!msg || msg.type !== 'auth' || typeof msg.code !== 'string' || typeof msg.token !== 'string') {
      try { ws.close(4001, 'Auth required'); } catch(e) {}
      return;
    }
    const roomCode = msg.code.toLowerCase().trim();
    const token = msg.token;
    const room = await ensureConversationLoaded(roomCode);
    if (!room || !room.members.has(token) ||
        await safetyStore.isRevokedRoomMember(roomCode, conversationTokenHash(token))) {
      try { ws.close(4001, 'Unauthorized'); } catch(e) {}
      return;
    }

    ws.authenticated = true;
    ws.roomCode = roomCode;
    ws.token = token;
    ws.routeId = opaqueRouteId(token);
    ws.nativeCallOwner = msg.nativeCall === true;

    // A reconnect (network switch, tab backgrounded and resumed, etc.)
    // replaces the old socket for this token rather than stacking up dead
    // connections that'd otherwise both "successfully" receive a relay.
    const socketRegistry = ws.nativeCallOwner ? nativeCallSignalingSockets : signalingSockets;
    const existing = socketRegistry.get(token);
    if (existing && existing !== ws) { try { existing.close(4002, 'Replaced by new connection'); } catch(e) {} }
    socketRegistry.set(token, ws);
    const routedRegistry = ws.nativeCallOwner ? nativeCallSignalingSocketsByRoute : signalingSocketsByRoute;
    routedRegistry.set(ws.routeId, ws);
    realtimeCoordinator.registerSocket(token, ws.nativeCallOwner ? 'native' : 'web').catch(() => {});
    // A hang-up is terminal state, not a disposable negotiation packet. If
    // this member's socket was suspended at the instant the peer ended the
    // call, replay the short-lived marker immediately after authentication.
    // It contains only the random per-call ID; no room credential or media.
    sendCallTerminalControl(ws, activeCallTerminalFor(room, token));
    const sharedCall = await realtimeCoordinator.getCallState(roomCode);
    if (sharedCall?.status === 'terminal' && sharedCall.inviteId &&
        !sameConversationToken(sharedCall.endedByTokenHash || '', token)) {
      sendCallTerminalControl(ws, {
        inviteId:sharedCall.inviteId, endedAt:sharedCall.endedAt,
        callOutcome:sharedCall.outcome || 'ended',
      });
    }
    // Pseudonymized room code only — no token material at all (even a
    // truncated bearer token is credential material and has no business in
    // a log line), enough to confirm connectivity during testing without
    // logging anything that identifies a person, a device, or any
    // message/signal content.
    console.log(`Signal socket connected: conversation ${logCode(roomCode)}`);

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
      realtimeCoordinator.registerSocket(token, ws.nativeCallOwner ? 'native' : 'web').catch(() => {});
    });

    // Real signaling traffic only starts arriving now that this socket is
    // authenticated — everything below is unchanged from before, it's just
    // registered here (post-auth) instead of unconditionally at connection
    // time.
    ws.on('message', serializedSocketTask(ws, 'Signal socket message failed', async (raw2) => {
      let msg2;
      try { msg2 = JSON.parse(raw2); } catch (e) { return; }
      if (!msg2 || typeof msg2.type !== 'string' || typeof msg2.envelope !== 'string') return;
      // Only relay signaling types the client actually understands — derived
      // from handleSignalMessage's branches in client/index.html (verified
      // against the source, not from memory), not a made-up guess. A type
      // outside this set is silently dropped (return, not close) rather than
      // disconnecting the socket — a future/older client version sending a
      // type this deploy doesn't recognize yet shouldn't get kicked off.
      if (!SIGNAL_TYPE_ALLOWLIST.has(msg2.type)) return;
      // sessionId travels unencrypted (see the comment below) and went
      // straight into the relayed JSON with no type or length check at all —
      // it could be an object, an array, or an arbitrarily large string. The
      // client only ever generates a short nonce here (~18 chars: 'sg' +
      // Date.now().toString(36) + an 8-char random suffix); 128 is generous
      // headroom, not a guess at what's actually needed.
      if (msg2.sessionId !== undefined && (typeof msg2.sessionId !== 'string' || msg2.sessionId.length > 128)) return;
      // Opaque per-call nonce used only for retry deduplication. It contains
      // no room code, token, caller identity, or encrypted call content.
      // Older clients omit it and retain the legacy ringing-window behavior
      // during a rolling deployment.
      if (msg2.inviteId !== undefined &&
          (typeof msg2.inviteId !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(msg2.inviteId))) return;
      if (msg2.hasVideo !== undefined && typeof msg2.hasVideo !== 'boolean') return;
      // envelope is already bounded by maxPayload above (the whole frame
      // can't exceed 64KB), but checking it explicitly here too is
      // deliberate belt-and-braces: it fails on this specific field with a
      // clear reason, rather than relying solely on ws's frame-level cutoff
      // to catch it incidentally.
      if (msg2.envelope.length > 64 * 1024) return;
      // Bursty by design: ICE candidate exchange fires many messages within
      // a second or two of call setup (and again on camera-toggle
      // renegotiation), on top of the call-state messages already flowing.
      // Keep terminal/acceptance state on a small independent allowance so a
      // candidate burst can never consume the one frame that says the call
      // was answered or ended.
      const criticalCallSignal = ['call-accept', 'call-decline', 'call-busy', 'call-hangup'].includes(msg2.type);
      const signalLimited = criticalCallSignal
        ? await rateLimited(`sig-critical:${token}`, 30, 10 * 1000)
        : await rateLimited(`sig:${token}`, 60, 10 * 1000);
      if (signalLimited) return;

      const room2 = await ensureConversationLoaded(roomCode);
      if (!room2 || !room2.members.has(token) ||
          await safetyStore.isRevokedRoomMember(roomCode, conversationTokenHash(token))) {
        try { ws.close(4001, 'No longer in room'); } catch(e) {} return;
      }
      const sharedCallState = await realtimeCoordinator.getCallState(roomCode);
      if (sharedCallState) {
        room2.nativeCallId = room2.nativeCallId || sharedCallState.callId || null;
        room2.nativeInviteId = room2.nativeInviteId || sharedCallState.inviteId || null;
        room2.nativeCalleeToken = room2.nativeCalleeToken || sharedCallState.calleeTokenHash || null;
        room2.ringingUntil = Math.max(room2.ringingUntil || 0, Number(sharedCallState.ringingUntil || 0));
        room2.activeCall = room2.activeCall || sharedCallState.status === 'active';
      }
      room2.lastActivity = Date.now();

      // A terminal native action can race the caller's already-scheduled
      // three-second invitation retry. Drop that exact invitation before it
      // is relayed or allowed to create another native notification. A new
      // call carries a fresh random inviteId and remains unaffected.
      if (msg2.type === 'call-invite' && isInviteTerminated(room2, msg2.inviteId)) return;

      // The encrypted call-accept is authoritative too. Android also sends a
      // best-effort HTTP acknowledgement when the user taps Answer, but that
      // request can be lost while the dedicated call activity is starting.
      // Promote the authenticated signaling frame to active state and send a
      // content-free control acknowledgement to every live caller owner.
      // The encrypted call-accept is still relayed below and remains the E2E
      // source of media negotiation; this control only advances call state.
      const currentCall = sharedCallState || {};
      const acceptsCurrentNativeCall = msg2.type === 'call-accept' &&
        Boolean(room2.nativeCallId || currentCall.callId) &&
        (!room2.nativeInviteId || !msg2.inviteId || room2.nativeInviteId === msg2.inviteId);
      if (acceptsCurrentNativeCall) {
        room2.ringingUntil = 0;
        room2.activeCall = true;
        await realtimeCoordinator.setCallState(roomCode, {
          ...currentCall,
          callId:room2.nativeCallId || currentCall.callId,
          inviteId:msg2.inviteId || room2.nativeInviteId || currentCall.inviteId || '',
          status:'active', ringingUntil:0,
        }).catch(() => {});
      }

      // 1:1 rooms only ever have one other member — relay to them if they
      // currently have a live socket. If they don't (call app not open on
      // their end right now), the message is simply dropped; there's no
      // queue, no retry, no persistence — same "never stored" posture as
      // everything else in this app.
      for (const [tok, peerMember] of room2.members) {
        if (sameConversationToken(tok, token)) continue;
        const relayedSignal = {
          type:msg2.type, from:opaqueRouteId(token), sessionId:msg2.sessionId,
          inviteId:msg2.inviteId,
          hasVideo:msg2.type === 'call-invite' && msg2.hasVideo === true,
          // Old clients render 'cancelled' as "Caller cancelled"; a hang-up
          // before answer is a missed call, so relay it as 'unanswered'.
          terminalReason:msg2.type === 'call-hangup' && ['cancelled','unanswered','ended'].includes(msg2.terminalReason)
            ? (msg2.terminalReason === 'cancelled' ? 'unanswered' : msg2.terminalReason) : undefined,
          envelope:msg2.envelope,
        };
        const delivered = await deliverSignalToMember(tok, relayedSignal);
        if (acceptsCurrentNativeCall) {
          await deliverSignalToMember(tok, { type:'native-call-answering' }, { allOwners:true });
        }
        if (delivered) {
          // No success log here on purpose — this fires on every single
          // signaling message (every ICE candidate included), which was
          // flooding Railway's logs. The dropped-peer case below is the one
          // actually worth seeing.
        } else {
          console.log(`Signal dropped (peer not connected): conversation ${logCode(roomCode)} type ${msg2.type}`);
        }

        // A dropped call-invite means the receiver's phone was locked or the
        // app was backgrounded/killed — their signaling socket wasn't open to
        // catch it. Same problem messages already solved with Web Push: wake
        // the device so its client reconnects the socket, then the client's
        // own re-announce loop (every 3s while ringing) delivers a live
        // invite once that reconnect lands. Only fires once per ring (not on
        // every 3s retry) so a locked phone doesn't buzz repeatedly. The
        // caller's chosen name is already plaintext on this server (room
        // membership records — same field the ordinary message push above
        // already puts in "New message from X"), so it's safe to name them
        // here too instead of a generic "Incoming call".
        if (msg2.type === 'call-invite') {
          const now = Date.now();
          const inviteId = msg2.inviteId || null;
          const nativeCallInProgress = Boolean(room2.nativeCallId && room2.nativeCalleeToken);
          const isNewInvitation = inviteId
            ? room2.nativeInviteId !== inviteId
            // Older native builds did not attach inviteId. Once the server
            // has a native call owner or has observed acceptance, a late
            // retry is still the same call even though ringingUntil is now
            // zero. Treating it as new created a second CallKit call roughly
            // 10 seconds after the first was answered.
            : !(nativeCallInProgress || room2.activeCall || (room2.ringingUntil && room2.ringingUntil > now));
          if (isNewInvitation) room2.callTerminal = null;
          // A new invitation supersedes any stale native ring retained for
          // this room. Close that old surface before issuing the new call ID
          // so OEM lock screens cannot leave both activities around.
          if (isNewInvitation && room2.nativeCallId && room2.nativeCalleeToken) {
            const previousCallee = room2.members.get(room2.nativeCalleeToken);
            if (previousCallee) sendNativeCallEnd(previousCallee, room2.nativeCallId).catch(() => {});
            room2.nativeCallId = null;
            room2.nativeCalleeToken = null;
          }
          // The caller re-announces while waiting for acknowledgement. Once
          // CallKit exists, its native call ID remains authoritative until
          // decline/hang-up; otherwise clearing ringingUntil on acceptance
          // lets a late retry create a second lock-screen call.
          const alreadyRinging = inviteId
            ? (!isNewInvitation && (nativeCallInProgress || Boolean(room2.ringingUntil && room2.ringingUntil > now)))
            : (nativeCallInProgress || Boolean(room2.ringingUntil && room2.ringingUntil > now));
          if (!alreadyRinging) {
            analytics.callsStarted = (analytics.callsStarted || 0) + 1;
            trackAggregate('callsStarted');
          }
          // A connected call is not ringing. Reopening this window would also
          // make a normal hang-up look like a missed call.
          if (!nativeCallInProgress) {
            room2.ringingUntil = now + 30000; // matches client CALL_RING_TIMEOUT_MS
          }
          if (inviteId) room2.nativeInviteId = inviteId;
          if (isNewInvitation || !room2.nativeCallId) {
            room2.nativeCallId = crypto.randomUUID();
            room2.nativeCalleeToken = tok;
          }
          await realtimeCoordinator.setCallState(roomCode, {
            callId:room2.nativeCallId, inviteId:inviteId || '', status:'ringing',
            callerTokenHash:conversationTokenHash(token), calleeTokenHash:conversationTokenHash(tok),
            ringingUntil:room2.ringingUntil,
          }, 120);
          if (!alreadyRinging && (peerMember.voipToken || hasPushDestination(peerMember))) {
            const caller = room2.members.get(token);
            const nativeCallId = room2.nativeCallId;
            // Retain the callee member token for both native platforms. It is
            // server-side room state only and lets a native Android decline
            // identify the caller without exposing room credentials.
            // code rides along so tapping the notification (see sw.js's
            // notificationclick) can jump straight to the room the call is
            // actually in, rather than whichever room the app happens to open
            // to — matters most with multiple rooms open, where "the call" and
            // "the room on screen when you unlock" are often different rooms.
            const payload = JSON.stringify({
              title: 'Vaultlix',
              body: caller && caller.name && !peerMember.hidePreview
                ? `${caller.name} is ${msg2.hasVideo === true ? 'video calling' : 'calling'}`
                : (msg2.hasVideo === true ? 'Incoming video call' : 'Incoming call'),
              tag: `vaultlix-call-${roomCode}`,
              isCall: true,
              hasVideo: msg2.hasVideo === true,
              caller: peerMember.hidePreview ? '' : (caller && caller.name ? String(caller.name).slice(0, 80) : 'Vaultlix caller'),
              hidePreview: peerMember.hidePreview === true,
              callId: nativeCallId,
              inviteId: inviteId || '',
              code: roomCode,
            });
            if (peerMember.voipToken) {
              // APNs receives no vault code, member name, or room credential.
              // The app resolves the room only after its authenticated signal
              // sockets reconnect and receive the encrypted call invitation.
              sendVoipPush(peerMember, {
                aps: { 'content-available': 1 },
                action: 'incoming',
                callId: nativeCallId,
                inviteId: inviteId || '',
                caller: peerMember.hidePreview ? '' : (caller && caller.name ? String(caller.name).slice(0, 80) : 'Vaultlix caller'),
                hidePreview: peerMember.hidePreview === true,
                hasVideo: msg2.hasVideo === true,
                // Opaque random handle generated and stored only on the
                // recipient device. APNs does not receive the vault code,
                // membership token, or E2E key.
                roomHandle: peerMember.nativeRoomHandle,
              }).then(ok => {
                if (!ok) sendMemberPush(peerMember, payload, { urgency: 'high', TTL: 30, label: 'call fallback' });
              });
            } else {
              sendMemberPush(peerMember, payload, { urgency: 'high', TTL: 30, label: 'call' });
            }

            // iOS web push has no equivalent of the high-priority "VoIP push"
            // tier native apps get (that's reserved for PushKit, not available
            // to web apps at all) — reported single-attempt delivery on iOS
            // runs roughly 70-85% vs 90-95% on Android. A push that silently
            // never lands means the callee's phone just sits there through the
            // whole ring with nothing to tap. One retry partway through the
            // 30s window, only if the call is still genuinely ringing (nobody
            // answered/declined/hung up, and no newer call superseded this
            // one), gives it a second independent shot without turning into
            // the every-3s buzzing the alreadyRinging guard above exists to
            // prevent.
            const ringMarker = room2.ringingUntil;
            const inviteMarker = room2.nativeInviteId;
            setTimeout(() => {
              if (room2.ringingUntil !== ringMarker || room2.ringingUntil <= Date.now()) return;
              if (room2.nativeInviteId !== inviteMarker) return;
              if (peerMember.voipToken) return;
              if (!hasPushDestination(peerMember)) return; // already known-dead from the first attempt
              sendMemberPush(peerMember, payload, { urgency: 'high', TTL: 15, label: 'call retry' });
            }, 5000);
          }
        } else if (msg2.type === 'call-accept') {
          if (room2.ringingUntil && room2.ringingUntil > Date.now()) {
            analytics.callsAnswered = (analytics.callsAnswered || 0) + 1;
            trackAggregate('callsAnswered');
          }
          room2.ringingUntil = 0;
          room2.activeCall = true;
          const sharedCall = await realtimeCoordinator.getCallState(roomCode);
          if (sharedCall?.callId) await realtimeCoordinator.setCallState(roomCode, {
            ...sharedCall, status:'active', ringingUntil:0,
          }, 120);
        } else if (msg2.type === 'call-decline' || msg2.type === 'call-busy') {
          const now = Date.now();
          const terminalInviteId = msg2.inviteId || room2.nativeInviteId;
          const callOutcome = msg2.type === 'call-decline' ? 'declined' : 'busy';
          markInviteTerminated(room2, terminalInviteId, now);
          if (terminalInviteId) {
            room2.callTerminal = { inviteId:terminalInviteId, endedByToken:token, endedAt:now, callOutcome };
            try { ws.send(JSON.stringify({ type:'call-hangup-ack', inviteId:terminalInviteId })); } catch (e) {}
            await deliverSignalToMember(tok, {
              type:'call-terminal', inviteId:room2.callTerminal.inviteId,
              endedAt:room2.callTerminal.endedAt, callOutcome:room2.callTerminal.callOutcome,
            }, { allOwners:true });
          }
          const nativeCallId = room2.nativeCallId;
          room2.ringingUntil = 0;
          room2.activeCall = false;
          room2.nativeCallId = null;
          room2.nativeCalleeToken = null;
          if (nativeCallId) await realtimeCoordinator.setCallState(roomCode, {
            callId:nativeCallId, inviteId:terminalInviteId || '', status:'terminal',
            outcome:callOutcome, endedAt:now, ringingUntil:0,
            callerTokenHash:conversationTokenHash(tok), calleeTokenHash:conversationTokenHash(token),
            endedByTokenHash:conversationTokenHash(token),
          }, 120);
          if (peerMember.fcmToken) {
            sendFcmNotification(peerMember, JSON.stringify({
              isCallEnd:true, missedCall:false, callOutcome,
              callId:nativeCallId || '', inviteId:terminalInviteId || '', code:roomCode,
            }), 30).catch(() => {});
          }
        } else if (msg2.type === 'call-hangup') {
          // A hangup landing while the ring window is still open means
          // nobody ever answered — the caller gave up (their own 30s ring
          // timeout, or a manual cancel) before the callee picked up. That's
          // a missed call from the callee's side, and worth a second, distinct
          // push beyond the original "Incoming call" one: their device may
          // have been locked/backgrounded through the whole ring and never
          // surfaced anything past that first notification — same as a phone
          // showing a missed-call notification separate from the ringing one.
          const now = Date.now();
          // A caller hanging up while the callee's phone is still ringing is a
          // missed call for the callee and "No answer" for the caller — not a
          // distinct "cancelled" outcome. 'cancelled' only survives on the wire
          // when nothing was ringing any more (the callee had just answered).
          const callOutcome = ['cancelled','unanswered','ended'].includes(msg2.terminalReason)
            ? (msg2.terminalReason === 'cancelled' && room2.ringingUntil ? 'unanswered' : msg2.terminalReason)
            : (room2.ringingUntil ? 'unanswered' : 'ended');
          const terminalInviteId = msg2.inviteId || room2.nativeInviteId;
          markInviteTerminated(room2, terminalInviteId, now);
          if (terminalInviteId) {
            room2.callTerminal = { inviteId:terminalInviteId, endedByToken:token, endedAt:now, callOutcome };
            // Confirm server receipt so web and native senders can keep the
            // signaling socket alive only until the terminal state is safe.
            try { ws.send(JSON.stringify({ type:'call-hangup-ack', inviteId:terminalInviteId })); } catch (e) {}
            // Deliver to both possible state owners. During native calls the
            // foreground WebView and native engine may briefly coexist; both
            // must stop rather than leaving a timer or CallKit surface alive.
            await deliverSignalToMember(tok, {
              type:'call-terminal', inviteId:room2.callTerminal.inviteId,
              endedAt:room2.callTerminal.endedAt, callOutcome:room2.callTerminal.callOutcome,
            }, { allOwners:true });
          }
          // A caller's 30-second timeout can reach the server a few
          // milliseconds after ringingUntil. The non-zero marker still means
          // the callee never answered: both native and WebView answer paths
          // clear it immediately. Classify from that state rather than the
          // wall-clock edge so an unanswered call is never lost from history.
          const wasStillRinging = Boolean(room2.ringingUntil);
          const isMissedCall = wasStillRinging && callOutcome === 'unanswered';
          room2.ringingUntil = 0;
          room2.activeCall = false;
          const nativeCallId = room2.nativeCallId;
          const nativeCallee = room2.nativeCalleeToken ? room2.members.get(room2.nativeCalleeToken) : null;
          room2.nativeCallId = null;
          room2.nativeCalleeToken = null;
          if (nativeCallId) await realtimeCoordinator.setCallState(roomCode, {
            callId:nativeCallId, inviteId:terminalInviteId || '', status:'terminal',
            outcome:callOutcome, endedAt:now, ringingUntil:0,
            callerTokenHash:conversationTokenHash(token), calleeTokenHash:conversationTokenHash(tok),
            endedByTokenHash:conversationTokenHash(token),
          }, 120);
          if (nativeCallId && nativeCallee) sendNativeCallEnd(nativeCallee, nativeCallId, callOutcome).catch(() => {});
          // Android's full-screen incoming-call surface is native too. Its
          // WebSocket may be frozen while the keyguard is up, so send a
          // data-only FCM terminal event keyed to this call. This closes the
          // native UI without displaying a second notification.
          if (peerMember.fcmToken) {
            const caller = room2.members.get(token);
            sendFcmNotification(peerMember, JSON.stringify({
              isCallEnd: true,
              missedCall: isMissedCall,
              callOutcome,
              caller: peerMember.hidePreview ? '' : (caller && caller.name ? String(caller.name).slice(0, 80) : 'Vaultlix caller'),
              callId: nativeCallId || '',
              inviteId: terminalInviteId || '',
              code: roomCode,
            }), 30).catch(() => {});
          }
          if (isMissedCall && hasPushDestination(peerMember)) {
            const caller = room2.members.get(token);
            const missedPayload = JSON.stringify({
              title: 'Vaultlix',
              body: caller && caller.name && !peerMember.hidePreview ? `Missed call from ${caller.name}` : 'Missed call',
              tag: `vaultlix-missed-${roomCode}-${now}`,
              isCall: false,
              missedCall: true,
              caller: peerMember.hidePreview ? '' : (caller && caller.name ? String(caller.name).slice(0, 80) : 'Vaultlix caller'),
              callId: nativeCallId || '',
              inviteId: terminalInviteId || '',
              code: roomCode,
            });
            sendMemberPush(peerMember, missedPayload, { urgency: 'high', TTL: 3600, label: 'missed call' });
          }
        }
        break;
      }
    }));
    // Native clients flush their queued invite/accept/SDP as soon as ready
    // arrives. Install the ordered receiver before sending this acknowledgement;
    // any awaited work between ready and the listener could lose that burst.
    try { ws.send(JSON.stringify({ type: 'ready' })); } catch (e) {}
  }));
});

// Railway's proxy (and mobile carriers) will silently drop an idle
// WebSocket connection without either side finding out. Ping every 25s and
// terminate anything that didn't pong back since the last sweep — the
// client's reconnect-with-backoff logic picks it back up from there.
setInterval(() => {
  for (const server of [wss, inboxWss]) server.clients.forEach((ws) => {
    if (ws.isAlive === false) { ws.terminate(); return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 25000);

// ── DURABLE ROOM CHECKPOINT ──────────────────────────────────────────────────
// Rooms remain live in memory, but an atomic checkpoint is also refreshed on
// persistent storage. This makes a Railway volume backup useful: a backup
// taken while the process is running contains a recent room map rather than
// only account files. Shutdown still writes one final checkpoint, while the
// periodic writer covers hard crashes and backups taken during normal use.
//
// SNAPSHOT_DIR must point at storage that survives the *container* being
// torn down and recreated, not just the process inside it — i.e. a Railway
// Volume, not the container's own ephemeral disk. Without a Volume attached
// and SNAPSHOT_DIR pointed at its mount path, this still runs safely (falls
// back to a local folder next to the server code) but a real deploy will
// still lose rooms, same as before. See the boot-time log line below.
const SNAPSHOT_DIR = process.env.SNAPSHOT_DIR || path.join(__dirname, '.data');
const SNAPSHOT_PATH = path.join(SNAPSHOT_DIR, 'rooms-snapshot.json');
const SNAPSHOT_TMP_PATH = SNAPSHOT_PATH + '.tmp';
const ROOM_CHECKPOINT_INTERVAL_MS = Math.max(1000, parseInt(process.env.ROOM_CHECKPOINT_INTERVAL_MS || '15000', 10));
const ACCOUNTS_PATH = path.join(SNAPSHOT_DIR, 'accounts.json');
const ACCOUNTS_TMP_PATH = ACCOUNTS_PATH + '.tmp';
const NUMBER_LIFECYCLE_PATH = path.join(SNAPSHOT_DIR, 'private-number-lifecycle.json');
const NUMBER_LIFECYCLE_TMP_PATH = NUMBER_LIFECYCLE_PATH + '.tmp';
const SAFETY_REPORT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

// Anonymous account ciphertext must survive every restart independently of
// the live-room checkpoint. Atomic replacement prevents a power loss or
// container kill during a write from truncating the only copy.
function saveAccounts() {
  try {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true, mode: 0o700 });
    const data = JSON.stringify(Array.from(accounts.entries()));
    const fd = fs.openSync(ACCOUNTS_TMP_PATH, 'w', 0o600);
    try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(ACCOUNTS_TMP_PATH, 0o600);
    fs.renameSync(ACCOUNTS_TMP_PATH, ACCOUNTS_PATH);
    fs.chmodSync(ACCOUNTS_PATH, 0o600);
  } catch (e) { console.error('Anonymous account save failed:', e.message); }
}

function savePrivateNumberLifecycle() {
  try {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive:true, mode:0o700 });
    fs.writeFileSync(NUMBER_LIFECYCLE_TMP_PATH, JSON.stringify([...privateNumberLifecycle.entries()]), { encoding:'utf8', mode:0o600 });
    fs.renameSync(NUMBER_LIFECYCLE_TMP_PATH, NUMBER_LIFECYCLE_PATH);
    fs.chmodSync(NUMBER_LIFECYCLE_PATH, 0o600);
  } catch (error) { console.error('Private Number lifecycle save failed:', error.message); }
}

function loadPrivateNumberLifecycle() {
  try {
    if (fs.existsSync(NUMBER_LIFECYCLE_TMP_PATH)) fs.unlinkSync(NUMBER_LIFECYCLE_TMP_PATH);
    if (!fs.existsSync(NUMBER_LIFECYCLE_PATH)) return;
    const entries = JSON.parse(fs.readFileSync(NUMBER_LIFECYCLE_PATH, 'utf8'));
    if (!Array.isArray(entries)) return;
    for (const [privateNumber, lifecycle] of entries) {
      if (!normalizePrivateNumber(privateNumber) || !lifecycle || !['quarantined','retired'].includes(lifecycle.status)) continue;
      privateNumberLifecycle.set(privateNumber, lifecycle);
    }
  } catch (error) { console.error('Private Number lifecycle load failed:', error.message); }
}

function hydrateAccounts(entries, source) {
  if (!Array.isArray(entries)) throw new Error(`invalid ${source} account records`);
  accounts.clear();
  privateNumbers.clear();
  profileShareCodes.clear();
  privateInviteCodes.clear();
  let fallbackCreationOrder = 0;
  for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || !validAccountId(entry[0])) continue;
      const record = entry[1];
      if (!record || record.version !== 2 || !normalizePrivateNumber(record.privateNumber) || !normalizeDisplayName(record.displayName) || !record.authVerifier || !record.recoveryVerifier ||
          !validEncryptedField(record.passwordWrap, 4096) || !validEncryptedField(record.recoveryWrap, 4096) ||
          !validEncryptedField(record.bundle, ACCOUNT_BUNDLE_MAX_BYTES)) continue;
      record.sessions = (record.sessions || [])
        .filter(s => s && s.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(s.tokenHash || ''))
        .map(session => ({ ...session, deviceHash:/^[a-f0-9]{64}$/.test(session.deviceHash || '') ? session.deviceHash : null }))
        .slice(-1);
      record.lastActiveAt = Number(record.lastActiveAt) || Date.now();
      record.numberCategory = ['standard','preferred','reserve','zeros','sequence','repeated','pairs','admin-gift'].includes(record.numberCategory) ? record.numberCategory : 'standard';
      fallbackCreationOrder++;
      record.creationOrder = Number(record.creationOrder) || fallbackCreationOrder;
      const assignedTier = assignAccountTier({
        creationOrder:record.creationOrder,
        reservationTier:['standard','preferred'].includes(record.numberCategory) ? NUMBER_TIERS.STANDARD : NUMBER_TIERS.RESERVE,
      });
      record.tier = [NUMBER_TIERS.STANDARD, NUMBER_TIERS.RESERVE, NUMBER_TIERS.FOUNDING].includes(record.tier)
        ? record.tier
        : assignedTier.tier;
      record.isFounding = typeof record.isFounding === 'boolean' ? record.isFounding : assignedTier.isFounding;
      record.numberProtection = ['free','promotional','purchased'].includes(record.numberProtection) ? record.numberProtection : 'free';
      record.premiumUntil = Number(record.premiumUntil) || null;
      record.reclaimWarnings = Array.isArray(record.reclaimWarnings)
        ? record.reclaimWarnings.filter(id => RECLAIM_WARNING_WINDOWS.some(item => item.id === id))
        : [];
      record.dailyLookGeneratedAt = Number(record.dailyLookGeneratedAt) || null;
      record.dailyLookWindowStartedAt = Number(record.dailyLookWindowStartedAt) || null;
      record.dailyLookGenerationCount = Math.max(0, Number(record.dailyLookGenerationCount) || 0);
      record.registeredVia = normalizeClientKind(record.registeredVia);
      record.clientsSeen = normalizeClientsSeen(record.clientsSeen);
      record.inboxKey = normalizeInboxKey(record.inboxKey);
      record.requestPolicy = normalizeRequestPolicy(record.requestPolicy);
      const storedProfileShareCode = normalizeProfileShareCode(record.profileShareCode);
      record.profileShareCode = storedProfileShareCode
        && !profileShareCodes.has(storedProfileShareCode)
        && !privateInviteCodes.has(storedProfileShareCode)
        ? storedProfileShareCode
        : generateProfileShareCode();
      record.privateInvites = normalizePrivateInvites(record.privateInvites);
      record.pushDestinations = (record.pushDestinations || []).flatMap(destination => {
        if (destination?.platform === 'android') {
          const fcmToken = validateFcmToken(destination.fcmToken);
          const deviceHash = /^[a-f0-9]{64}$/.test(destination.deviceHash || '') ? destination.deviceHash : null;
          return fcmToken ? [{ platform:'android', fcmToken, deviceHash, updatedAt:Number(destination.updatedAt) || 0, tone:storedMessageTone(destination.tone), announcementPushVersion:Number(destination.announcementPushVersion) >= 1 ? 1 : 0 }] : [];
        }
        if (destination?.platform === 'ios') {
          const apnsToken = validateApnsToken(destination.apnsToken);
          const apnsEnvironment = destination.apnsEnvironment === 'sandbox' ? 'sandbox' : 'production';
          const deviceHash = /^[a-f0-9]{64}$/.test(destination.deviceHash || '') ? destination.deviceHash : null;
          return apnsToken ? [{ platform:'ios', apnsToken, apnsEnvironment, apnsAlertsEnabled:destination.apnsAlertsEnabled !== false, deviceHash, updatedAt:Number(destination.updatedAt) || 0, tone:storedMessageTone(destination.tone) }] : [];
        }
        return [];
      }).slice(-10);
      accounts.set(entry[0], record);
      privateNumbers.set(record.privateNumber, entry[0]);
      profileShareCodes.set(record.profileShareCode, entry[0]);
      for (const invite of record.privateInvites) {
        if (!profileShareCodes.has(invite.code) && !privateInviteCodes.has(invite.code)) privateInviteCodes.set(invite.code, entry[0]);
      }
  }
  console.log(`Anonymous accounts loaded from ${source}: ${accounts.size}.`);
}

function loadAccounts() {
  try {
    if (fs.existsSync(ACCOUNTS_TMP_PATH)) fs.unlinkSync(ACCOUNTS_TMP_PATH);
    if (!fs.existsSync(ACCOUNTS_PATH)) return;
    hydrateAccounts(JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8')), 'local fallback');
    // Persist defaults introduced by retention migration so repeated local
    // restarts cannot keep moving an older identity's inactivity clock.
    saveAccounts();
  } catch (e) { console.error('Anonymous account load failed:', e.message); }
}

function saveSnapshot({ log = true } = {}) {
  try {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true, mode: 0o700 });
    // Map values aren't JSON-serializable as-is — `members` is itself a
    // Map, so convert it to an array of [token, memberInfo] pairs per room.
    // Live-only state (open WebSocket objects in signalingSockets/wss) is
    // deliberately left out entirely; it can't be serialized and doesn't
    // need to be — every client already reconnects its own socket on
    // resume/focus regardless of whether the server restarted.
    const entries = Array.from(rooms.entries()).map(([code, room]) => [
      code,
      { ...room, members: Array.from(room.members.entries()) },
    ]);
    // Explicit, local guard around JUST this call — not relying on the
    // outer try/catch below to catch it implicitly. JSON.stringify here
    // builds ONE string containing every room's content; if
    // GLOBAL_BYTE_BUDGET is ever close enough to V8's MAX_STRING_LENGTH
    // cap (see its derivation above), this throws RangeError: Invalid
    // string length. That happens mid-shutdown, so the right response is
    // to skip the snapshot and let shutdown continue — a missed snapshot
    // just means rooms don't survive this particular restart, which is
    // recoverable; a crashed shutdown handler is not.
    let data;
    try {
      data = JSON.stringify(entries);
    } catch (e) {
      console.error(`Snapshot save SKIPPED — JSON.stringify failed (${e.message}). Continuing shutdown without a snapshot.`);
      return;
    }
    // Write to a .tmp file, fsync it to disk, THEN atomically rename it
    // onto the real path — rename is atomic within one filesystem (both
    // paths are in SNAPSHOT_DIR, so always the same one), so a SIGKILL at
    // any point up to and including mid-write leaves either a harmless
    // partial .tmp (never renamed, so SNAPSHOT_PATH — if it existed —
    // still holds the last snapshot that actually completed) or a fully
    // written new SNAPSHOT_PATH; there is no window where SNAPSHOT_PATH
    // itself can end up truncated or half-written. This file holds live
    // bearer tokens, so 0600 on both the tmp file (at creation) and the
    // final path (explicitly, afterward, regardless of whether the path
    // was just created or already existed — a bare mode on open only
    // applies to a brand-new file).
    const fd = fs.openSync(SNAPSHOT_TMP_PATH, 'w', 0o600);
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(SNAPSHOT_TMP_PATH, 0o600);
    fs.renameSync(SNAPSHOT_TMP_PATH, SNAPSHOT_PATH);
    fs.chmodSync(SNAPSHOT_PATH, 0o600);
    if (log) console.log(`Legacy conversation checkpoint saved: ${entries.length} conversation(s) -> ${SNAPSHOT_PATH}`);
  } catch (e) {
    console.error('Snapshot save failed:', e.message);
  }
}

function loadSnapshot() {
  // A stray .tmp here means a previous save was interrupted before its
  // renameSync ever ran — it was never the live snapshot (the rename that
  // would have made it one never happened), so it's always safe to
  // discard. SNAPSHOT_PATH itself, if present, is unaffected by that
  // interruption — it's still whatever the last fully-completed save wrote
  // (or doesn't exist at all, if there was never a completed save).
  try {
    if (fs.existsSync(SNAPSHOT_TMP_PATH)) fs.unlinkSync(SNAPSHOT_TMP_PATH);
  } catch (e) {
    console.error('Stray snapshot .tmp cleanup failed:', e.message);
  }

  try {
    if (!fs.existsSync(SNAPSHOT_PATH)) return;
    const raw = fs.readFileSync(SNAPSHOT_PATH, 'utf8');
    let entries;
    try {
      entries = JSON.parse(raw);
    } catch (e) {
      // A corrupt file must start the server empty, not crash it into a
      // boot loop — removed too, so a later boot doesn't keep tripping
      // over the exact same unreadable file forever.
      console.error('Snapshot file is corrupt, discarding and starting empty:', e.message);
      try { fs.unlinkSync(SNAPSHOT_PATH); } catch (e2) {}
      return;
    }
    const now = Date.now();
    let restored = 0, expired = 0, droppedPushSubs = 0;
    for (const [roomCode, room] of entries) {
      // Standing links never expire on inactivity (see the sweep above) —
      // the same exemption has to apply here, or a Railway restart would
      // silently drop every Anon Link that had gone quiet for a day,
      // defeating the entire point of "doesn't expire."
      if (!room.persistent) {
        const ttl = room.isNamed ? NAMED_ROOM_TTL : ONE_TIME_ROOM_TTL;
        if (now - room.lastActivity > ttl) { expired++; continue; } // would've expired anyway — don't resurrect it
      }
      room.members = new ConversationMembers(room.members);
      // Calls and sockets are live process state. A graceful-restart snapshot
      // must never resurrect a stale "active call" badge in the dashboard.
      room.activeCall = false;
      // A call mid-ring can't survive this any more than the process
      // itself can (the WebSocket carrying it is gone) — clear it so a
      // stale future timestamp doesn't incorrectly suppress a real ring
      // push after restart.
      room.ringingUntil = 0;
      room.nativeCallId = null;
      room.nativeCalleeToken = null;
      room.nativeInviteId = null;
      room.terminatedInviteId = null;
      room.terminatedInviteUntil = 0;
      // The ONLY path a pushSub can reach webpush.sendNotification without
      // ever having passed validatePushSubscription: a snapshot written by
      // an older deploy (before the allowlist existed, or before a later
      // tightening of it) restores whatever was serialized, verbatim, with
      // nothing else in the boot path re-checking it. Running every
      // restored member's pushSub back through the same validator used at
      // registration closes that gap — anything that no longer passes gets
      // nulled here rather than surviving into live memory.
      for (const member of room.members.values()) {
        if (member.pushSub && !validatePushSubscription(member.pushSub)) {
          member.pushSub = null;
          droppedPushSubs++;
        }
        if (member.apnsToken && !validateApnsToken(member.apnsToken)) member.apnsToken = null;
      }
      // Recomputed fresh rather than trusted from the snapshot — cheap
      // (one pass over this room's own msgs, capped at 100 entries) and
      // it's the one thing here actually worth not taking on faith: a
      // snapshot written by an older deploy from before room.byteSize
      // existed would restore as undefined otherwise, and pushRoomMsg's
      // `room.byteSize || 0` would silently start the count at 0 even
      // though room.msgs already holds real content — undercounting the
      // room's actual footprint until enough new traffic happened to
      // naturally correct it.
      room.byteSize = room.msgs.reduce((sum, msg) => sum + (msg.content ? msg.content.length : 0), 0);
      totalByteSize += room.byteSize;
      rooms.set(roomCode, room);
      restored++;
    }
    saveSnapshot({ log: false });
    console.log(`Legacy conversation checkpoint restored: ${restored} conversation(s) (${expired} already expired, discarded). ${droppedPushSubs} stale/invalid push subscription(s) dropped on re-validation.`);
  } catch (e) {
    console.error('Snapshot load failed:', e.message);
  }
}

// Separate from SNAPSHOT_PATH on purpose: that checkpoint holds live rooms,
// while this file holds aggregate counters. Just running integers — no IP,
// room code, or
// timestamp is ever stored alongside them.
const ANALYTICS_PATH = path.join(SNAPSHOT_DIR, 'analytics.json');
let analytics = {
  roomsCreatedTemporary: 0,
  roomsCreatedPermanent: 0,
  joins: 0,
  messagesRelayed: 0,
  callsStarted: 0,
  callsAnswered: 0,
  daily: {},
};
let analyticsSaveTimer = null;

function trackAggregate(metric) {
  const date = new Date().toISOString().slice(0, 10);
  if (!analytics.daily || typeof analytics.daily !== 'object') analytics.daily = {};
  if (!analytics.daily[date]) {
    analytics.daily[date] = {
      vaultsTemporary: 0, vaultsPermanent: 0, joins: 0,
      messages: 0, callsStarted: 0, callsAnswered: 0,
    };
  }
  analytics.daily[date][metric] = (analytics.daily[date][metric] || 0) + 1;
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  for (const key of Object.keys(analytics.daily)) if (key < cutoff) delete analytics.daily[key];
  scheduleAnalyticsSave();
}

function scheduleAnalyticsSave() {
  if (analyticsSaveTimer) return;
  analyticsSaveTimer = setTimeout(() => {
    analyticsSaveTimer = null;
    saveAnalytics();
  }, 1000);
  analyticsSaveTimer.unref();
}

function loadAnalytics() {
  try {
    if (fs.existsSync(ANALYTICS_PATH)) {
      analytics = { ...analytics, ...JSON.parse(fs.readFileSync(ANALYTICS_PATH, 'utf8')) };
    }
  } catch (e) { console.error('Analytics load failed:', e.message); }
}
function saveAnalytics() {
  try {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true, mode: 0o700 });
    // Same mode-only-applies-on-creation caveat as the snapshot write above
    // — chmod explicitly for consistency, even though this file only ever
    // holds two aggregate counters, nothing sensitive.
    fs.writeFileSync(ANALYTICS_PATH, JSON.stringify(analytics), { mode: 0o600 });
    fs.chmodSync(ANALYTICS_PATH, 0o600);
  } catch (e) { console.error('Analytics save failed:', e.message); }
}
let roomCheckpointTimer = null;

let shuttingDown = false;
let objectStorageRetryTimer = null;

async function enableObjectStorage() {
  if (!objectStorage.enabled) return false;
  try {
    await objectStorage.initialize();
    objectStorageEnabled = true;
    if (objectStorageRetryTimer) {
      clearInterval(objectStorageRetryTimer);
      objectStorageRetryTimer = null;
    }
    console.log('Encrypted attachment object storage ready.');
    return true;
  } catch (error) {
    objectStorageEnabled = false;
    console.error(`Object storage unavailable; messaging and calls remain online while Vaultlix retries: ${error.message}`);
    if (!objectStorageRetryTimer) {
      objectStorageRetryTimer = setInterval(() => {
        enableObjectStorage().catch(retryError => {
          console.error('Object storage retry failed:', retryError.message);
        });
      }, 30 * 1000);
      objectStorageRetryTimer.unref();
    }
    return false;
  }
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — closing Vaultlix services...`);
  saveAnalytics();
  if (!postgresEnabled) {
    saveAccounts();
    savePrivateNumberLifecycle();
  }
  if (!postgresEnabled) saveSnapshot();
  try { await nexaVideo.close(); } catch (_) {}
  try { await realtimeCoordinator.close(); } catch (e) { console.error('Redis realtime shutdown failed:', e.message); }
  if (objectStorageRetryTimer) clearInterval(objectStorageRetryTimer);
  if (adminAnnouncementTimer) clearInterval(adminAnnouncementTimer);
  try { objectStorage.close(); } catch (e) {}
  try { await postgresStore.close(); } catch (e) { console.error('PostgreSQL shutdown failed:', e.message); }
  srv.close(() => process.exit(0));
  // Belt-and-suspenders: if something (a lingering keep-alive connection,
  // an open WebSocket) keeps srv.close() from ever calling back, don't hang
  // the restart forever — the snapshot is already written by this point,
  // so there's nothing left worth waiting for.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });

async function bootstrap() {
  loadAnalytics();
  if (postgresStore.enabled) {
    // A configured production database is authoritative. Failure is fatal:
    // silently booting from an older volume copy would accept writes into a
    // split-brain store and make account deletion/recovery inconsistent.
    await postgresStore.initialize();
    postgresEnabled = true;
    hydrateAccounts(await postgresStore.loadAccounts(), 'PostgreSQL');
    console.log('PostgreSQL v2 account store ready.');
  } else {
    loadPrivateNumberLifecycle();
    loadAccounts();
    console.warn('DATABASE_URL is not set — using the local account-store fallback.');
  }
  safetyStore = new SafetyStore(SNAPSHOT_DIR, postgresEnabled ? postgresStore.pool : null);
  await safetyStore.initialize();
  // Earlier deployments only blocked new connections. Backfill existing
  // suspensions before accepting traffic, including their old room tokens.
  for (const accountId of await safetyStore.listSuspended()) {
    const account = accounts.get(accountId);
    if (!account) continue;
    await safetyStore.revokeRoomMembers(accountId, await acceptedRoomMembersForAccount(accountId));
    if ((account.sessions || []).length || (account.pushDestinations || []).length) {
      account.sessions = [];
      account.pushDestinations = [];
      await persistAccount(accountId);
    }
  }
  await safetyStore.prune();
  setInterval(() => safetyStore.prune().catch(error => console.error('Safety retention failed:', error.message)), 60 * 60 * 1000).unref();
  statusStore = new StatusStore(SNAPSHOT_DIR, postgresEnabled ? postgresStore.pool : null);
  await statusStore.initialize();
  for (const accountId of await safetyStore.listSuspended()) {
    await statusStore.removeAllByAuthor(accountId);
  }
  setInterval(() => statusStore.prune().catch(error => console.error('Status retention failed:', error.message)), 60 * 60 * 1000).unref();
  groupStore = new GroupStore(SNAPSHOT_DIR, postgresEnabled ? postgresStore.pool : null);
  await groupStore.initialize();
  if (realtimeCoordinator.enabled) {
    await realtimeCoordinator.start(handleRealtimeEvent);
    console.log(`Redis realtime coordination ready (instance ${realtimeCoordinator.instanceId.slice(0, 8)}).`);
  } else {
    console.warn('REDIS_URL is not set — calls, presence and WebSockets are limited to this single application replica.');
  }
  if (objectStorage.enabled) {
    await enableObjectStorage();
  } else {
    console.warn('Object storage is not configured — new image and file attachments cannot be externalized.');
  }
  // Run once at boot as well as on the six-hour timer. Deploys and restarts
  // must not postpone a due warning or reclamation indefinitely.
  await sweepPrivateNumberRetention();
  if (postgresEnabled) {
    // One-time compatibility import for installations upgrading from the
    // volume checkpoint. Once PostgreSQL contains conversations, the old
    // file is retained only as a rollback artifact and is never read or used
    // to overwrite current database state during ordinary startup.
    const databaseWasEmpty = (await postgresStore.countActiveConversations()) === 0;
    let imported = 0;
    if (databaseWasEmpty) {
      loadSnapshot();
      for (const [roomCode, room] of rooms) {
        await postgresStore.createConversation({
          id:roomCode, persistent:!!room.persistent,
          deleteTimer:room.deleteTimer || 0,
          createdAt:room.createdAt || room.lastActivity || Date.now(),
          lastMessageAt:room.lastMessageAt || 0,
        });
        await postgresStore.saveConversation(roomCode, room);
        for (const [memberToken, member] of room.members) {
          await postgresStore.upsertConversationMember(roomCode, member.slot, memberToken, member);
        }
        imported++;
      }
    }
    rooms.clear();
    totalByteSize = 0;
    console.log(databaseWasEmpty && imported
      ? `PostgreSQL conversation store ready (${imported} legacy conversation(s) imported; on-demand cache empty).`
      : 'PostgreSQL conversation store ready (authoritative; on-demand cache empty).');
  } else {
    if (!process.env.SNAPSHOT_DIR) {
      console.warn('SNAPSHOT_DIR not set — legacy conversation checkpoints will use local container disk, which does NOT survive a Railway deploy. Attach a Railway Volume (for example at /data) and set SNAPSHOT_DIR to that mount path.');
    }
    loadSnapshot();
    roomCheckpointTimer = setInterval(() => saveSnapshot({ log: false }), ROOM_CHECKPOINT_INTERVAL_MS);
    roomCheckpointTimer.unref();
  }
  srv.listen(PORT, () => console.log(`Vaultlix on port ${PORT}`));
  if (postgresEnabled) {
    processScheduledAdminAnnouncements().catch(error => console.error('Scheduled announcement check failed:', error.message));
    adminAnnouncementTimer = setInterval(() => {
      processScheduledAdminAnnouncements().catch(error => console.error('Scheduled announcement check failed:', error.message));
    }, 15 * 1000);
    adminAnnouncementTimer.unref();
  }
  if (objectStorageEnabled && postgresEnabled) {
    setImmediate(() => migrateInlineAttachmentPayloads().catch(error => console.error('Encrypted attachment migration failed:', error.message)));
    const attachmentGarbageTimer = setInterval(() => {
      sweepAttachmentGarbage().catch(error => console.error('Encrypted attachment cleanup failed:', error.message));
      sweepStatusMediaGarbage().catch(error => console.error('Encrypted status media cleanup failed:', error.message));
      migrateInlineAttachmentPayloads().catch(error => console.error('Encrypted attachment migration failed:', error.message));
    }, ATTACHMENT_GARBAGE_SWEEP_MS);
    attachmentGarbageTimer.unref();
  }
}

bootstrap().catch(err => {
  console.error('Vaultlix startup failed:', err.message);
  process.exit(1);
});
