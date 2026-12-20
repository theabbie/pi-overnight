import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scryptSync,
  type KeyObject,
} from "node:crypto";

// Write-only replication: the machine only ever holds the public key, so it can seal
// backups unattended. Reading them back needs the passphrase that unwraps the private key.

const MAGIC = Buffer.from("PIOV1");
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;

export interface Keyfile {
  v: 1;
  publicKey: string;
  kdf: "scrypt";
  salt: string;
  iv: string;
  tag: string;
  wrapped: string;
}

const b64 = (buf: Buffer): string => buf.toString("base64url");
const unb64 = (text: string): Buffer => Buffer.from(text, "base64url");

function wrapKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32, SCRYPT);
}

function publicFromRaw(raw: string): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw }, format: "jwk" });
}

export function createKeyfile(passphrase: string): Keyfile {
  if (passphrase.length < 8) throw new Error("passphrase must be at least 8 characters");
  const { privateKey } = generateKeyPairSync("x25519");
  const jwk = privateKey.export({ format: "jwk" });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrapKey(passphrase, salt), iv);
  const wrapped = Buffer.concat([cipher.update(String(jwk.d), "utf8"), cipher.final()]);
  return {
    v: 1,
    publicKey: String(jwk.x),
    kdf: "scrypt",
    salt: b64(salt),
    iv: b64(iv),
    tag: b64(cipher.getAuthTag()),
    wrapped: b64(wrapped),
  };
}

export function unlockKeyfile(keyfile: Keyfile, passphrase: string): KeyObject {
  const decipher = createDecipheriv("aes-256-gcm", wrapKey(passphrase, unb64(keyfile.salt)), unb64(keyfile.iv));
  decipher.setAuthTag(unb64(keyfile.tag));
  let d: string;
  try {
    d = Buffer.concat([decipher.update(unb64(keyfile.wrapped)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("wrong passphrase or corrupted keyfile");
  }
  return createPrivateKey({ key: { kty: "OKP", crv: "X25519", x: keyfile.publicKey, d }, format: "jwk" });
}

function derive(secret: Buffer, ephemeralPub: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, ephemeralPub, "pi-overnight/vault/v1", 32));
}

export function seal(publicKey: string, plaintext: Uint8Array): Buffer {
  const eph = generateKeyPairSync("x25519");
  const ephPub = unb64(String(eph.publicKey.export({ format: "jwk" }).x));
  const secret = diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(publicKey) });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derive(secret, ephPub), iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([MAGIC, ephPub, iv, cipher.getAuthTag(), body]);
}

export function open(privateKey: KeyObject, sealed: Uint8Array): Buffer {
  const buf = Buffer.from(sealed);
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a pi-overnight sealed blob");
  let at = MAGIC.length;
  const ephPub = buf.subarray(at, (at += 32));
  const iv = buf.subarray(at, (at += 12));
  const tag = buf.subarray(at, (at += 16));
  const secret = diffieHellman({ privateKey, publicKey: publicFromRaw(b64(ephPub)) });
  const decipher = createDecipheriv("aes-256-gcm", derive(secret, ephPub), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(at)), decipher.final()]);
}
