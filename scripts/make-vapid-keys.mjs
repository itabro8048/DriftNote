// Makes a new VAPID key pair for Web Push. Used by scripts/setup-push.ps1; prints one JSON line:
//   { "keys": <exported pair for the VAPID_KEYS function secret: PRIVATE>, "publicKey": <base64url, public> }
// The format matches jsr:@negrel/webpush exportVapidKeys / importVapidKeys (JWK pair).
const { subtle } = globalThis.crypto;
const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const keys = {
  publicKey: await subtle.exportKey('jwk', pair.publicKey),
  privateKey: await subtle.exportKey('jwk', pair.privateKey),
};
const raw = Buffer.from(await subtle.exportKey('raw', pair.publicKey)).toString('base64url');
process.stdout.write(JSON.stringify({ keys, publicKey: raw }));
