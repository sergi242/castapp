'use strict';
// Protocole binaire CastApp (WebSocket, port 8765 par defaut)
//
// Sender -> hub  (/ingest)
//   1er message texte JSON : {type:"hello", name, platform, width, height, pin}
//   puis messages binaires : [flags:1][donnees]
//      flags bit0 (1) = CONFIG (SPS+PPS)   bit1 (2) = KEYFRAME   -> donnees = H.264 Annex-B
//      flags bit2 (4) = AUDIO -> donnees = UNE trame audio encodee (opus / aac brut) ou un bloc PCM entrelace
//   texte JSON {type:"audio-config", codec, sampleRate, channels, description?} AVANT le 1er bloc audio
//      codec : "opus" | "aac" (AAC-LC brut, description = AudioSpecificConfig en base64) | "pcm-s16le" | "pcm-s16be"
// Hub -> sender : JSON {type:"accepted", id} | {type:"rejected", reason} | {type:"keyframe"}
//
// Hub -> dashboard (/view)
//   JSON : {type:"sessions", list:[...]} | {type:"add"|"update", session} | {type:"remove", id}
//          | {type:"program", id}  (ecran principal ; un dashboard le change en envoyant {type:"program", id})
//          | {type:"audio", id, config}  (format audio d'une source ; renvoye a chaque dashboard qui arrive)
// platform du hello : "android" | "ios" | "pc" (autre PC CastApp, voir src/sender.js)
//   binaire : [id:uint32 BE][flags:1][donnees]   (flags & 4 = audio, jamais melange avec la video)
const FLAG_CONFIG = 1;
const FLAG_KEY = 2;
const FLAG_AUDIO = 4;

const AUDIO_CODECS = ['opus', 'aac', 'pcm-s16le', 'pcm-s16be'];
/** audio-config venant d'un emetteur (non fiable) -> config propre, ou null si invalide */
function sanitizeAudioConfig(c) {
  if (!c || !AUDIO_CODECS.includes(c.codec)) return null;
  const sampleRate = Number(c.sampleRate), channels = Number(c.channels);
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) return null;
  if (!Number.isInteger(channels) || channels < 1 || channels > 2) return null;
  const out = { codec: c.codec, sampleRate, channels };
  if (c.description != null) {
    const d = String(c.description);
    if (d.length > 512 || !/^[A-Za-z0-9+/=]*$/.test(d)) return null;
    out.description = d;
  }
  if (c.codec === 'aac' && !out.description) return null;
  return out;
}
module.exports = { FLAG_CONFIG, FLAG_KEY, FLAG_AUDIO, AUDIO_CODECS, sanitizeAudioConfig };
