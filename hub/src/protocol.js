'use strict';
// Protocole binaire CastApp (WebSocket, port 8765 par defaut)
//
// Sender -> hub  (/ingest)
//   1er message texte JSON : {type:"hello", name, platform, width, height, pin}
//   puis messages binaires : [flags:1][donnees H.264 Annex-B]
//      flags bit0 (1) = CONFIG (SPS+PPS)   bit1 (2) = KEYFRAME
// Hub -> sender : JSON {type:"accepted", id} | {type:"rejected", reason} | {type:"keyframe"}
//
// Hub -> dashboard (/view)
//   JSON : {type:"sessions", list:[...]} | {type:"add"|"update", session} | {type:"remove", id}
//          | {type:"program", id}  (ecran principal ; un dashboard le change en envoyant {type:"program", id})
// platform du hello : "android" | "ios" | "pc" (autre PC CastApp, voir src/sender.js)
//   binaire : [id:uint32 BE][flags:1][donnees]
const FLAG_CONFIG = 1;
const FLAG_KEY = 2;
module.exports = { FLAG_CONFIG, FLAG_KEY };
