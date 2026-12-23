import sodium from "libsodium-wrappers-sumo"
import { preparePwhash, takePwhash } from "./pwhash-instance"
import { fail } from "../../../shared/vault/errors"
import {
  checkHeader,
  checkId,
  concat,
  header,
  hex,
  putId,
  u32,
  u64,
  unhex,
  MAX_FILE_SIZE,
} from "../../../shared/vault/format"
import type { StreamKind } from "../../../shared/vault/types"
export interface KdfProfile {
  ops: number
  mem: number
}
export const PRODUCTION_KDF: KdfProfile = { ops: 3, mem: 268435456 }
export const FALLBACK_KDF: KdfProfile = { ops: 4, mem: 134217728 }
export const TEST_KDF: KdfProfile = { ops: 1, mem: 8388608 }
export interface StreamIdentity {
  vaultId: string
  fileId: string
  versionId: string
  kind: StreamKind
}
export interface SegmentIdentity extends StreamIdentity {
  length: number
  segmentSize: number
}
export interface VaultKeys {
  wrap: Uint8Array
  meta: Uint8Array
  manifest: Uint8Array
  cache: Uint8Array
  index: Uint8Array
  pair: Uint8Array
}
const utf8 = (s: string) => new TextEncoder().encode(s)
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
/** Main-process only. This module must never be imported by a renderer or the server. */
export class VaultCrypto {
  private constructor(private readonly allowTestProfile: boolean) {}
  static async create(
    options: { allowTestProfile?: boolean } = {},
  ): Promise<VaultCrypto> {
    await sodium.ready
    if (sodium.sodium_version_string() !== "1.0.22") fail("VAULT_E_UNAVAILABLE")
    await preparePwhash()
    return new VaultCrypto(options.allowTestProfile === true)
  }
  benchmarkMiB(): number {
    // in pieces: WebAssembly memory only grows, and one piece of 64 MiB left the app 128 MB heavier until it was closed
    const rounds = 32
    const key = this.random(32),
      plain = new Uint8Array(1024 * 1024)
    try {
      const start = performance.now()
      for (let i = 0; i < rounds; i++) this.zero(this.encrypt(plain, new Uint8Array(), this.random(24), key))
      return rounds / ((performance.now() - start) / 1000)
    } finally {
      this.zero(key, plain)
    }
  }
  version(): string {
    return sodium.sodium_version_string()
  }
  random(length: number): Uint8Array {
    return sodium.randombytes_buf(length)
  }
  id(): string {
    return hex(this.random(16))
  }
  zero(...buffers: Uint8Array[]): void {
    for (const b of buffers) sodium.memzero(b)
  }
  equal(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && sodium.memcmp(a, b)
  }
  hash(bytes: Uint8Array): string {
    return hex(sodium.crypto_generichash(32, bytes, null))
  }
  createHasher(): {
    update(bytes: Uint8Array): void
    final(): string
    dispose(): void
  } {
    const state = sodium.crypto_generichash_init(null, 32)
    let done = false
    return {
      update(bytes) {
        if (done) fail("VAULT_E_AUTH_FAIL")
        sodium.crypto_generichash_update(state, bytes)
      },
      final() {
        if (done) fail("VAULT_E_AUTH_FAIL")
        done = true
        return hex(sodium.crypto_generichash_final(state, 32))
      },
      dispose() {
        if (!done) {
          sodium.crypto_generichash_final(state, 32)
          done = true
        }
      },
    }
  }
  async hashChunks(chunks: AsyncIterable<Uint8Array>): Promise<string> {
    const state = sodium.crypto_generichash_init(null, 32)
    let finalized = false
    try {
      for await (const chunk of chunks)
        sodium.crypto_generichash_update(state, chunk)
      const out = sodium.crypto_generichash_final(state, 32)
      finalized = true
      return hex(out)
    } finally {
      if (!finalized) sodium.crypto_generichash_final(state, 32)
    }
  }
  subkey(root: Uint8Array, id: number, context = "gora-vlt"): Uint8Array {
    return sodium.crypto_kdf_derive_from_key(32, id, context, root)
  }
  keys(root: Uint8Array): VaultKeys {
    return {
      wrap: this.subkey(root, 1),
      meta: this.subkey(root, 2),
      manifest: this.subkey(root, 3),
      cache: this.subkey(root, 4),
      index: this.subkey(root, 5),
      pair: this.subkey(root, 7),
    }
  }
  pairingMac(transcript: Uint8Array, key: Uint8Array): string {
    return hex(sodium.crypto_generichash(32, transcript, key))
  }
  vrkCheck(vaultId: string, vrk: Uint8Array): string {
    return hex(
      sodium.crypto_generichash(
        32,
        concat(utf8("gora-vault-vrk-check-v1"), unhex(vaultId, 16)),
        vrk,
      ),
    )
  }
  private encrypt(
    plain: Uint8Array,
    ad: Uint8Array,
    nonce: Uint8Array,
    key: Uint8Array,
  ): Uint8Array {
    return sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      plain,
      ad,
      null,
      nonce,
      key,
    )
  }
  private decrypt(
    ct: Uint8Array,
    ad: Uint8Array,
    nonce: Uint8Array,
    key: Uint8Array,
  ): Uint8Array {
    try {
      return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        ct,
        ad,
        nonce,
        key,
      )
    } catch {
      fail("VAULT_E_AUTH_FAIL")
    }
  }
  private profile(p: KdfProfile, legacyUnlock = false): void {
    if (
      !Number.isInteger(p.ops) ||
      !Number.isSafeInteger(p.mem) ||
      p.ops < 1 ||
      p.ops > 6 ||
      p.mem < 8388608 ||
      p.mem > 268435456
    )
      fail("VAULT_E_BAD_HEADER")
    if (
      !this.allowTestProfile &&
      ((p.ops === 1 && p.mem === 8388608) ||
        (!legacyUnlock && (p.ops < 2 || p.mem < 67108864)))
    )
      fail("VAULT_E_KDF_BELOW_FLOOR")
  }
  private passwordKey(
    password: string,
    salt: Uint8Array,
    p: KdfProfile,
    legacyUnlock = false,
  ): Uint8Array {
    this.profile(p, legacyUnlock)
    const pass = utf8(password.normalize("NFC"))
    try {
      return takePwhash(sodium).crypto_pwhash(
        32,
        pass,
        salt,
        p.ops,
        p.mem,
        sodium.crypto_pwhash_ALG_ARGON2ID13,
      )
    } finally {
      this.zero(pass)
    }
  }
  private commitment(kek: Uint8Array, id: Uint8Array): Uint8Array {
    return sodium.crypto_generichash(
      16,
      concat(utf8("gora-vault-kc-v1"), id),
      kek,
    )
  }
  private envelope(
    vaultId: string,
    vrk: Uint8Array,
    type: 1 | 2 | 3,
    kek: Uint8Array,
    p?: KdfProfile,
    salt?: Uint8Array,
    fixed?: { id?: string; nonce?: Uint8Array },
  ): Uint8Array {
    const h = header("GVE1", 96)
    h[5] = type
    h[6] = type === 1 ? 1 : type === 2 ? 2 : 0
    putId(h, 8, vaultId)
    putId(h, 24, fixed?.id ?? this.id())
    if (type === 1 && p && salt) {
      h.set(salt, 40)
      u32(h, 56, p.ops)
      u64(h, 60, p.mem)
      u32(h, 68, 1)
    }
    h.set(fixed?.nonce ?? this.random(24), 72)
    const kc = this.commitment(kek, h.subarray(24, 40))
    const plain = concat(vrk, kc)
    try {
      return concat(h, this.encrypt(plain, h, h.subarray(72, 96), kek))
    } finally {
      this.zero(kc, plain)
    }
  }
  passwordEnvelope(
    vaultId: string,
    vrk: Uint8Array,
    password: string,
    p = PRODUCTION_KDF,
    fixed?: { salt?: Uint8Array; id?: string; nonce?: Uint8Array },
  ): Uint8Array {
    this.profile(p)
    const salt = fixed?.salt ?? this.random(16)
    const kek = this.passwordKey(password, salt, p)
    try {
      return this.envelope(vaultId, vrk, 1, kek, p, salt, fixed)
    } finally {
      this.zero(kek)
    }
  }
  recoveryEnvelope(
    vaultId: string,
    vrk: Uint8Array,
    rk: Uint8Array,
    fixed?: { id?: string; nonce?: Uint8Array },
  ): Uint8Array {
    const kek = this.subkey(rk, 1, "gora-rec")
    try {
      return this.envelope(vaultId, vrk, 2, kek, undefined, undefined, fixed)
    } finally {
      this.zero(kek)
    }
  }
  convenienceEnvelope(
    vaultId: string,
    vrk: Uint8Array,
    kek: Uint8Array,
  ): Uint8Array {
    return this.envelope(vaultId, vrk, 3, kek)
  }
  private openEnvelope(
    bytes: Uint8Array,
    kek: Uint8Array,
    vaultId: string,
    check: string,
  ): Uint8Array {
    let plain: Uint8Array | undefined
    try {
      checkId(bytes, 8, vaultId)
      plain = this.decrypt(
        bytes.subarray(96),
        bytes.subarray(0, 96),
        bytes.subarray(72, 96),
        kek,
      )
      const kc = this.commitment(kek, bytes.subarray(24, 40))
      const valid =
        plain.length === 48 &&
        this.equal(plain.subarray(32), kc) &&
        this.equal(
          unhex(check, 32),
          unhex(this.vrkCheck(vaultId, plain.subarray(0, 32)), 32),
        )
      this.zero(kc)
      if (!valid) fail("VAULT_E_WRONG_KEY")
      return plain.slice(0, 32)
    } catch {
      return fail("VAULT_E_WRONG_KEY")
    } finally {
      if (plain) this.zero(plain)
    }
  }
  private checkEnvelope(bytes: Uint8Array, type: number): void {
    checkHeader(bytes, "GVE1", 160, [7])
    if (
      bytes.length !== 160 ||
      bytes[5] !== type ||
      bytes[6] !== (type === 1 ? 1 : type === 2 ? 2 : 0)
    )
      fail("VAULT_E_WRONG_KEY")
    if (type !== 1 && bytes.subarray(40, 72).some((b) => b !== 0))
      fail("VAULT_E_WRONG_KEY")
  }
  openPassword(
    bytes: Uint8Array,
    password: string,
    vaultId: string,
    check: string,
  ): Uint8Array {
    try {
      this.checkEnvelope(bytes, 1)
    } catch {
      fail("VAULT_E_WRONG_KEY")
    }
    const p = { ops: u32(bytes, 56), mem: u64(bytes, 60) }
    if (u32(bytes, 68) !== 1) fail("VAULT_E_WRONG_KEY")
    const kek = this.passwordKey(password, bytes.subarray(40, 56), p, true)
    try {
      return this.openEnvelope(bytes, kek, vaultId, check)
    } finally {
      this.zero(kek)
    }
  }
  passwordEnvelopeNeedsUpgrade(bytes: Uint8Array): boolean {
    this.checkEnvelope(bytes, 1)
    return u32(bytes, 56) < 2 || u64(bytes, 60) < 67108864
  }
  openRecovery(
    bytes: Uint8Array,
    text: string,
    vaultId: string,
    check: string,
  ): Uint8Array {
    const rk = this.decodeRecovery(text)
    const kek = this.subkey(rk, 1, "gora-rec")
    try {
      this.checkEnvelope(bytes, 2)
      return this.openEnvelope(bytes, kek, vaultId, check)
    } catch {
      fail("VAULT_E_WRONG_KEY")
    } finally {
      this.zero(rk, kek)
    }
  }
  openConvenience(
    bytes: Uint8Array,
    kek: Uint8Array,
    vaultId: string,
    check: string,
  ): Uint8Array {
    this.checkEnvelope(bytes, 3)
    return this.openEnvelope(bytes, kek, vaultId, check)
  }
  encodeRecovery(rk: Uint8Array): string {
    if (rk.length !== 32) fail("VAULT_E_WRONG_KEY")
    const checksum = sodium
      .crypto_generichash(32, concat(utf8("gora-vault-recovery-v1"), rk), null)
      .subarray(0, 3)
    const bytes = concat(rk, checksum)
    let acc = 0,
      bits = 0,
      out = ""
    for (const b of bytes) {
      acc = (acc << 8) | b
      bits += 8
      while (bits >= 5) {
        bits -= 5
        out += CROCKFORD[(acc >>> bits) & 31]
      }
    }
    this.zero(bytes)
    return "GVR1-" + out.match(/.{8}/g)!.join("-")
  }
  decodeRecovery(text: string): Uint8Array {
    const normalized = text
      .toUpperCase()
      .replace(/[\s-]/g, "")
      .replaceAll("O", "0")
      .replace(/[IL]/g, "1")
    if (!normalized.startsWith("GVR1") || normalized.length !== 60)
      fail("VAULT_E_WRONG_KEY")
    const bytes: number[] = []
    let acc = 0,
      bits = 0
    for (const ch of normalized.slice(4)) {
      const value = CROCKFORD.indexOf(ch)
      if (value < 0) fail("VAULT_E_WRONG_KEY")
      acc = (acc << 5) | value
      bits += 5
      if (bits >= 8) {
        bits -= 8
        bytes.push((acc >>> bits) & 255)
      }
    }
    const raw = new Uint8Array(bytes),
      rk = raw.slice(0, 32)
    const expected = sodium
      .crypto_generichash(32, concat(utf8("gora-vault-recovery-v1"), rk), null)
      .subarray(0, 3)
    const good = this.equal(raw.subarray(32), expected)
    this.zero(raw)
    if (!good) {
      this.zero(rk)
      fail("VAULT_E_WRONG_KEY")
    }
    return rk
  }
  private putStream(h: Uint8Array, id: StreamIdentity): void {
    if (![0, 1, 2].includes(id.kind)) fail("VAULT_E_BAD_HEADER")
    h[5] = id.kind
    putId(h, 8, id.vaultId)
    putId(h, 24, id.fileId)
    putId(h, 40, id.versionId)
    if (id.kind === 2 && id.fileId !== "00".repeat(16))
      fail("VAULT_E_BAD_HEADER")
  }
  private checkStream(h: Uint8Array, id: StreamIdentity): void {
    checkId(h, 8, id.vaultId)
    checkId(h, 24, id.fileId)
    checkId(h, 40, id.versionId)
    if (h[5] !== id.kind) fail("VAULT_E_AUTH_FAIL")
  }
  wrapDataKey(
    id: StreamIdentity,
    dk: Uint8Array,
    np: Uint8Array,
    key: Uint8Array,
    nonce = this.random(24),
  ): Uint8Array {
    const h = header("GVK1", 80)
    this.putStream(h, id)
    h.set(nonce, 56)
    const plain = concat(dk, np)
    try {
      return concat(h, this.encrypt(plain, h, nonce, key))
    } finally {
      this.zero(plain)
    }
  }
  unwrapDataKey(
    id: StreamIdentity,
    blob: Uint8Array,
    key: Uint8Array,
  ): { dk: Uint8Array; np: Uint8Array } {
    checkHeader(blob, "GVK1", 144, [6, 7])
    if (blob.length !== 144) fail("VAULT_E_BAD_HEADER")
    this.checkStream(blob, id)
    const plain = this.decrypt(
      blob.subarray(80),
      blob.subarray(0, 80),
      blob.subarray(56, 80),
      key,
    )
    try {
      if (plain.length !== 48) fail("VAULT_E_BAD_HEADER")
      return { dk: plain.slice(0, 32), np: plain.slice(32) }
    } finally {
      this.zero(plain)
    }
  }
  segmentAD(id: SegmentIdentity, index: number): Uint8Array {
    const { length: l, segmentSize: s } = id
    if (!Number.isSafeInteger(l) || l < 0 || l > MAX_FILE_SIZE)
      fail("VAULT_E_TOO_LARGE")
    if (!Number.isInteger(s) || s < 4096 || s > 8388608 || (s & (s - 1)) !== 0)
      fail("VAULT_E_BAD_HEADER")
    const n = Math.max(1, Math.ceil(l / s))
    if (!Number.isSafeInteger(index) || index < 0 || index >= n)
      fail("VAULT_E_BAD_HEADER")
    const h = header("GVS1", 84)
    this.putStream(h, id)
    h[6] = index === n - 1 ? 1 : 0
    u64(h, 56, index)
    u64(h, 64, n)
    u64(h, 72, l)
    u32(h, 80, s)
    return h
  }
  private segmentNonce(np: Uint8Array, index: number): Uint8Array {
    if (np.length !== 16) fail("VAULT_E_BAD_HEADER")
    const n = new Uint8Array(24)
    n.set(np)
    u64(n, 16, index)
    return n
  }
  encryptSegment(
    id: SegmentIdentity,
    index: number,
    plain: Uint8Array,
    dk: Uint8Array,
    np: Uint8Array,
  ): Uint8Array {
    const ad = this.segmentAD(id, index)
    if (
      plain.length !==
      Math.min(id.segmentSize, Math.max(0, id.length - index * id.segmentSize))
    )
      fail("VAULT_E_LENGTH_MISMATCH")
    return this.encrypt(plain, ad, this.segmentNonce(np, index), dk)
  }
  decryptSegment(
    id: SegmentIdentity,
    index: number,
    ct: Uint8Array,
    dk: Uint8Array,
    np: Uint8Array,
  ): Uint8Array {
    const ad = this.segmentAD(id, index)
    if (
      ct.length !==
      Math.min(
        id.segmentSize,
        Math.max(0, id.length - index * id.segmentSize),
      ) +
        16
    )
      fail("VAULT_E_LENGTH_MISMATCH")
    return this.decrypt(ct, ad, this.segmentNonce(np, index), dk)
  }
  encryptVersion(
    id: Omit<StreamIdentity, "kind">,
    plain: Uint8Array,
    key: Uint8Array,
    nonce = this.random(24),
  ): Uint8Array {
    const h = header("GVV1", 88)
    putId(h, 8, id.vaultId)
    putId(h, 24, id.fileId)
    putId(h, 40, id.versionId)
    h.set(nonce, 56)
    u64(h, 80, plain.length + 16)
    return concat(h, this.encrypt(plain, h, nonce, key))
  }
  decryptVersion(
    id: Omit<StreamIdentity, "kind">,
    blob: Uint8Array,
    key: Uint8Array,
  ): Uint8Array {
    checkHeader(blob, "GVV1", 104)
    checkId(blob, 8, id.vaultId)
    checkId(blob, 24, id.fileId)
    checkId(blob, 40, id.versionId)
    if (blob.length !== 88 + u64(blob, 80)) fail("VAULT_E_LENGTH_MISMATCH")
    return this.decrypt(
      blob.subarray(88),
      blob.subarray(0, 88),
      blob.subarray(56, 80),
      key,
    )
  }
  encryptManifest(
    magic: "GVR1" | "GVD1" | "GVM1",
    vaultId: string,
    revision: number,
    prevHash: string,
    plain: Uint8Array,
    key: Uint8Array,
    nonce = this.random(24),
  ): Uint8Array {
    const h = header(magic, 96)
    putId(h, 8, vaultId)
    u64(h, 24, revision)
    h.set(unhex(prevHash, 32), 32)
    h.set(nonce, 64)
    u64(h, 88, plain.length + 16)
    return concat(h, this.encrypt(plain, h, nonce, key))
  }
  decryptManifest(
    magic: "GVR1" | "GVD1" | "GVM1",
    vaultId: string,
    revision: number,
    prevHash: string,
    blob: Uint8Array,
    key: Uint8Array,
  ): Uint8Array {
    checkHeader(blob, magic, 112)
    checkId(blob, 8, vaultId)
    if (u64(blob, 24) !== revision || hex(blob.subarray(32, 64)) !== prevHash)
      fail("VAULT_E_AUTH_FAIL")
    if (blob.length !== 96 + u64(blob, 88)) fail("VAULT_E_LENGTH_MISMATCH")
    return this.decrypt(
      blob.subarray(96),
      blob.subarray(0, 96),
      blob.subarray(64, 88),
      key,
    )
  }
  encryptCache(
    vaultId: string,
    cacheId: string,
    kind: 1 | 2 | 3 | 4,
    plain: Uint8Array,
    key: Uint8Array,
    nonce = this.random(24),
  ): Uint8Array {
    const h = header("GVC1", 72)
    h[5] = kind
    putId(h, 8, vaultId)
    putId(h, 24, cacheId)
    h.set(nonce, 40)
    u64(h, 64, plain.length + 16)
    return concat(h, this.encrypt(plain, h, nonce, key))
  }
  decryptCache(
    vaultId: string,
    cacheId: string,
    kind: 1 | 2 | 3 | 4,
    blob: Uint8Array,
    key: Uint8Array,
  ): Uint8Array {
    checkHeader(blob, "GVC1", 88, [6, 7])
    checkId(blob, 8, vaultId)
    checkId(blob, 24, cacheId)
    if (blob[5] !== kind) fail("VAULT_E_AUTH_FAIL")
    if (blob.length !== 72 + u64(blob, 64)) fail("VAULT_E_LENGTH_MISMATCH")
    return this.decrypt(
      blob.subarray(72),
      blob.subarray(0, 72),
      blob.subarray(40, 64),
      key,
    )
  }
}
