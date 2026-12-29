// Generated from BotHarness/DeepSeekBot 4e5310f518647bb5f82009b66d7cf8cd973e151f (MIT, see BOT-HARNESS-LICENSE). Run npm run vendor -- /path/to/checkout.

// packages/core/src/attachments/ref.ts
var ATTACHMENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/u;
var ATTACHMENT_FILE_ID_PATTERN = /^file:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
function isChannelAttachmentRef(value) {
  if (typeof value !== "object" || value === null) return false;
  const ref = value;
  return (typeof ref["hash"] === "string" && ATTACHMENT_HASH_PATTERN.test(ref["hash"]) && ref["fileId"] === void 0 || typeof ref["fileId"] === "string" && ATTACHMENT_FILE_ID_PATTERN.test(ref["fileId"]) && ref["hash"] === void 0) && typeof ref["name"] === "string" && ref["name"].length > 0 && ref["name"].length <= 180 && !/[/\\\u0000-\u001f\u007f]/u.test(ref["name"]) && typeof ref["mime"] === "string" && /^[a-z][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u.test(ref["mime"]) && Number.isSafeInteger(ref["size"]) && ref["size"] >= 0;
}

// packages/core/src/attachments/http.ts
function parseRange(header) {
  if (header === null) return void 0;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null || match[1] === "" && match[2] === "") return "invalid";
  return {
    ...match[1] === "" ? {} : { start: Number(match[1]) },
    ...match[2] === "" ? {} : { end: Number(match[2]) }
  };
}
function clampRange(range, size) {
  if (size === 0) return void 0;
  if (range.start === void 0) {
    const suffix = Math.min(range.end ?? 0, size);
    return suffix === 0 ? void 0 : { start: size - suffix, end: size - 1 };
  }
  if (range.start >= size) return void 0;
  const end = Math.min(range.end ?? size - 1, size - 1);
  return end < range.start ? void 0 : { start: range.start, end };
}

// packages/core/src/devices/bot-lan-bridge.ts
import { z as z3 } from "zod";

// packages/core/src/channels/channel-record.ts
function botNetworkScopes(membership) {
  return membership.kind === "scopes" ? membership.scopes : [membership];
}

// standalone:errors
var HarnessError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};

// packages/core/src/kernel/bot-network-error.ts
var BotNetworkDeliveryError = class extends HarnessError {
  constructor(code) {
    super(code, code);
    this.code = code;
    this.name = "BotNetworkDeliveryError";
  }
  code;
};

// packages/core/src/devices/bot-peer-channel.ts
import { randomBytes as randomBytes2 } from "node:crypto";
import { z } from "zod";

// packages/core/src/devices/bot-network-noise.ts
import { randomBytes, timingSafeEqual } from "node:crypto";

// packages/host-protocol/src/noise/xk.ts
import { x25519 } from "@noble/curves/ed25519.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
var NOISE_PROTOCOL = "Noise_XK_25519_ChaChaPoly_SHA256";
var NOISE_LIMIT = 65535;
var EMPTY = new Uint8Array();
var MAX_NONCE = (1n << 64n) - 1n;
function noisePublicKey(privateKey) {
  return x25519.getPublicKey(privateKey);
}
function noiseFingerprint(publicKey4) {
  if (publicKey4.length !== 32) throw new Error("noise-key-invalid");
  return Array.from(sha256(publicKey4), (value) => value.toString(16).padStart(2, "0")).join("").match(/.{4}/gu).join(" ");
}
function derive(chainingKey, input) {
  const output = hkdf(sha256, input, chainingKey, EMPTY, 64);
  const keys = [output.slice(0, 32), output.slice(32)];
  output.fill(0);
  return keys;
}
var Cipher = class {
  key;
  nonce = 0n;
  closed = false;
  constructor(key2) {
    this.key = key2;
  }
  run(input, aad, decrypt) {
    if (this.closed || this.nonce >= MAX_NONCE) throw new Error("noise-closed");
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setBigUint64(4, this.nonce, true);
    try {
      const cipher = chacha20poly1305(this.key, nonce, aad);
      const output = decrypt ? cipher.decrypt(input) : cipher.encrypt(input);
      this.nonce++;
      return output;
    } catch {
      this.close();
      throw new Error("noise-authentication-failed");
    }
  }
  close() {
    this.key.fill(0);
    this.closed = true;
  }
};
var DEFAULT_KEY_AGREEMENT = {
  publicKey: noisePublicKey,
  sharedSecret: (privateKey, publicKey4) => x25519.getSharedSecret(privateKey, publicKey4)
};
var NoiseXk = class {
  keyAgreement;
  role;
  staticKey;
  ephemeralKey;
  remoteStatic;
  remoteEphemeral;
  hash;
  chainingKey;
  cipher;
  flight = 0;
  closed = false;
  splitDone = false;
  constructor(options) {
    if (options.staticKey.length !== 32 || options.ephemeralKey.length !== 32 || options.role === "initiator" && options.remoteStatic?.length !== 32)
      throw new Error("noise-key-invalid");
    this.keyAgreement = options.keyAgreement ?? DEFAULT_KEY_AGREEMENT;
    this.role = options.role;
    this.staticKey = Uint8Array.from(options.staticKey);
    this.ephemeralKey = Uint8Array.from(options.ephemeralKey);
    this.remoteStatic = options.remoteStatic === void 0 ? void 0 : Uint8Array.from(options.remoteStatic);
    this.hash = utf8ToBytes(NOISE_PROTOCOL);
    this.chainingKey = this.hash.slice();
    this.mixHash(options.prologue);
    this.mixHash(
      this.role === "initiator" ? this.remoteStatic : this.keyAgreement.publicKey(this.staticKey)
    );
  }
  mixHash(value) {
    this.hash = sha256(concatBytes(this.hash, value));
  }
  mixDh(local, remote) {
    const shared = this.keyAgreement.sharedSecret(local, remote);
    try {
      const [chain, key2] = derive(this.chainingKey, shared);
      this.chainingKey.fill(0);
      this.chainingKey = chain;
      this.cipher?.close();
      this.cipher = new Cipher(key2);
    } finally {
      shared.fill(0);
    }
  }
  crypt(value, decrypt) {
    if (this.cipher === void 0) throw new Error("noise-state-invalid");
    const result = this.cipher.run(value, this.hash, decrypt);
    this.mixHash(decrypt ? value : result);
    return result;
  }
  guard(write) {
    const initiatorWrites = this.flight !== 1;
    if (this.closed || this.flight >= 3 || this.role === "initiator" !== (write === initiatorWrites))
      throw new Error("noise-state-invalid");
  }
  write(payload = EMPTY) {
    try {
      this.guard(true);
      const overhead = this.flight === 2 ? 64 : 48;
      if (payload.length > NOISE_LIMIT - overhead) throw new Error("noise-length-invalid");
      let prefix;
      if (this.flight < 2) {
        prefix = this.keyAgreement.publicKey(this.ephemeralKey);
        this.mixHash(prefix);
        this.mixDh(
          this.ephemeralKey,
          this.flight === 0 ? this.remoteStatic : this.remoteEphemeral
        );
      } else {
        prefix = this.crypt(this.keyAgreement.publicKey(this.staticKey), false);
        this.mixDh(this.staticKey, this.remoteEphemeral);
      }
      const message = concatBytes(prefix, this.crypt(payload, false));
      this.flight++;
      return message;
    } catch (error) {
      this.close();
      throw error;
    }
  }
  read(message) {
    try {
      this.guard(false);
      const prefixLength = this.flight === 2 ? 48 : 32;
      if (message.length < prefixLength + 16 || message.length > NOISE_LIMIT)
        throw new Error("noise-length-invalid");
      const prefix = message.slice(0, prefixLength);
      if (this.flight < 2) {
        this.remoteEphemeral = prefix;
        this.mixHash(prefix);
        this.mixDh(this.flight === 0 ? this.staticKey : this.ephemeralKey, prefix);
      } else {
        this.remoteStatic = this.crypt(prefix, true);
        this.mixDh(this.ephemeralKey, this.remoteStatic);
      }
      const payload = this.crypt(message.subarray(prefixLength), true);
      this.flight++;
      return payload;
    } catch (error) {
      this.close();
      throw error;
    }
  }
  handshakeHash() {
    if (this.flight !== 3 || this.closed && !this.splitDone) throw new Error("noise-not-ready");
    return this.hash.slice();
  }
  peerKey() {
    if (this.flight !== 3 || this.closed || !this.remoteStatic) throw new Error("noise-not-ready");
    return this.remoteStatic.slice();
  }
  split() {
    if (this.flight !== 3 || this.closed) throw new Error("noise-not-ready");
    const [first2, second] = derive(this.chainingKey, EMPTY);
    const sending = new Cipher(this.role === "initiator" ? first2 : second);
    const receiving = new Cipher(this.role === "initiator" ? second : first2);
    this.splitDone = true;
    this.close();
    const close = () => {
      sending.close();
      receiving.close();
    };
    const run2 = (input, aad, decrypt) => {
      try {
        if (input.length > (decrypt ? NOISE_LIMIT : NOISE_LIMIT - 16) || decrypt && input.length < 16)
          throw new Error("noise-length-invalid");
        return (decrypt ? receiving : sending).run(input, aad, decrypt);
      } catch (error) {
        close();
        throw error;
      }
    };
    return {
      encrypt: (plaintext, aad = EMPTY) => run2(plaintext, aad, false),
      decrypt: (ciphertext, aad = EMPTY) => run2(ciphertext, aad, true),
      close
    };
  }
  close() {
    this.closed = true;
    this.staticKey.fill(0);
    this.ephemeralKey.fill(0);
    this.chainingKey.fill(0);
    this.cipher?.close();
  }
};

// packages/core/src/devices/bot-network-noise.ts
var MAX_PAYLOAD = 128 * 1024;
var FRAME_BYTES = 48 * 1024;
function publicKey(value) {
  if (!/^[0-9a-f]{64}$/u.test(value)) throw new Error("network-host-key-invalid");
  return Buffer.from(value, "hex");
}
async function botNetworkHandshake(options) {
  const secret = await options.key();
  const ephemeral = randomBytes(32);
  try {
    return new NoiseXk({
      role: options.role,
      staticKey: secret,
      ephemeralKey: ephemeral,
      ...options.remotePublicKey === void 0 ? {} : { remoteStatic: publicKey(options.remotePublicKey) },
      prologue: Buffer.from(
        JSON.stringify(["botharness-bot-dm", 1, options.senderHost, options.receiverHost])
      )
    });
  } finally {
    secret.fill(0);
    ephemeral.fill(0);
  }
}
function finishBotHandshake(handshake, expectedPublicKey) {
  try {
    if (!timingSafeEqual(handshake.peerKey(), publicKey(expectedPublicKey)))
      throw new Error("network-host-key-mismatch");
    return handshake.split();
  } catch (error) {
    handshake.close();
    throw error;
  }
}
function encodeBotPayload(transport, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > MAX_PAYLOAD) throw new Error("network-body-too-large");
  const frames = [];
  for (let offset = 0; offset < bytes.length; offset += FRAME_BYTES)
    frames.push(
      Buffer.from(transport.encrypt(bytes.subarray(offset, offset + FRAME_BYTES))).toString(
        "base64"
      )
    );
  return frames;
}
function decodeBotPayload(transport, value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 3)
    throw new Error("network-frame-invalid");
  const chunks = [];
  let size = 0;
  for (const frame of value) {
    if (typeof frame !== "string" || frame.length > 87380 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(frame))
      throw new Error("network-frame-invalid");
    const plaintext = transport.decrypt(Buffer.from(frame, "base64"));
    size += plaintext.length;
    if (size > MAX_PAYLOAD) throw new Error("network-body-too-large");
    chunks.push(plaintext);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// packages/core/src/devices/bot-peer-channel.ts
var LIMIT = 192 * 1024;
var PeerRefusal = class extends Error {
};
var flight = z.string().min(1).max(1e3).regex(/^[A-Za-z0-9+/]+={0,2}$/u);
var reply = z.object({ session: z.string().regex(/^[a-f0-9]{48}$/u), flight });
var first = z.object({ grant: z.unknown(), flight }).strict();
var sealed = reply.extend({ frames: z.array(z.string().max(87380)).min(1).max(3) }).strict();
async function readIncoming(request2) {
  const chunks = [];
  let size = 0;
  const deadline = setTimeout(() => request2.destroy(), 5e3);
  deadline.unref();
  try {
    for await (const chunk of request2) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > LIMIT) throw new Error("network-body-limit");
      chunks.push(bytes);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    clearTimeout(deadline);
  }
}
async function readResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("network-response-missing");
  const chunks = [];
  let size = 0;
  try {
    for (; ; ) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > LIMIT) {
        await reader.cancel();
        throw new Error("network-body-limit");
      }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}
function createBotPeerChannel(options) {
  const fetcher = options.fetch ?? fetch;
  const cancellation = new AbortController();
  const pending = /* @__PURE__ */ new Map();
  let closed = false;
  let active2 = 0;
  let publicKey4;
  async function own() {
    if (publicKey4 === void 0) {
      const key2 = await options.key();
      try {
        publicKey4 = Buffer.from(noisePublicKey(key2)).toString("hex");
      } finally {
        key2.fill(0);
      }
    }
    return { hostId: options.hostId, publicKey: publicKey4 };
  }
  function respond(response, status, body) {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  }
  async function exchange2(peer, path, body) {
    if (closed) throw new BotNetworkDeliveryError("unable-to-deliver");
    const response = await fetcher(`${options.origin(peer)}${options.path}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(5e3)])
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new BotNetworkDeliveryError(
        response.status === 403 ? "network-denied" : "unable-to-deliver"
      );
    }
    return readResponse(response);
  }
  return {
    async request(peer, payload, committing = false) {
      let noise;
      let transport;
      let dispatched = false;
      try {
        if (closed) throw new BotNetworkDeliveryError("unable-to-deliver");
        const identity3 = await own();
        const authorization2 = await options.grant(identity3, peer);
        noise = await botNetworkHandshake({
          role: "initiator",
          key: options.key,
          senderHost: options.hostId,
          receiverHost: peer.hostId,
          remotePublicKey: peer.publicKey
        });
        const handshake = reply.parse(
          await exchange2(peer, "handshake", {
            grant: authorization2,
            flight: Buffer.from(noise.write()).toString("base64")
          })
        );
        noise.read(Buffer.from(handshake.flight, "base64"));
        const finalFlight = Buffer.from(noise.write()).toString("base64");
        transport = finishBotHandshake(noise, peer.publicKey);
        const frames = encodeBotPayload(transport, payload);
        if (!await options.current(peer)) throw new BotNetworkDeliveryError("network-denied");
        if (closed) throw new BotNetworkDeliveryError("unable-to-deliver");
        dispatched = true;
        const response = await exchange2(peer, "request", {
          session: handshake.session,
          flight: finalFlight,
          frames
        });
        const parsed = z.object({ frames: z.array(z.string()).min(1).max(3) }).strict().parse(response);
        const result = decodeBotPayload(transport, parsed.frames);
        if (z.object({ refused: z.literal("network-denied") }).strict().safeParse(result).success)
          throw new PeerRefusal();
        return result;
      } catch (error) {
        if (error instanceof PeerRefusal) throw new BotNetworkDeliveryError("network-denied");
        if (committing && dispatched) throw new BotNetworkDeliveryError("delivery-unknown");
        throw error instanceof BotNetworkDeliveryError ? error : new BotNetworkDeliveryError("unable-to-deliver");
      } finally {
        noise?.close();
        transport?.close();
      }
    },
    async handle(request2, response) {
      const started = Date.now();
      if (closed || active2 >= 32) {
        options.record?.({
          phase: `${options.logPrefix}-receive-refused`,
          durationMs: Date.now() - started,
          code: "network-denied"
        });
        request2.resume();
        respond(response, 403, { code: "network-denied" });
        return;
      }
      active2++;
      let noise;
      let transport;
      let admitted = false;
      try {
        if (closed || request2.method !== "POST" || request2.headers.origin || request2.headers.authorization || request2.headers.cookie)
          throw new Error("network-peer-denied");
        const identity3 = await own();
        if (request2.url === `${options.path}/handshake`) {
          if (pending.size >= 32) throw new Error("network-handshake-capacity");
          const input2 = first.parse(await readIncoming(request2));
          const authorization2 = options.parseGrant(input2.grant);
          const peer2 = await options.verify(identity3, authorization2);
          noise = await botNetworkHandshake({
            role: "responder",
            key: options.key,
            senderHost: peer2.hostId,
            receiverHost: options.hostId
          });
          noise.read(Buffer.from(input2.flight, "base64"));
          const flight2 = Buffer.from(noise.write()).toString("base64");
          if (closed || pending.size >= 32) throw new Error("network-handshake-capacity");
          const session = randomBytes2(24).toString("hex");
          const held2 = noise;
          const expiry = setTimeout(() => {
            pending.delete(session);
            held2.close();
          }, 3e4);
          expiry.unref();
          pending.set(session, { noise: held2, peer: peer2, grant: authorization2, expiry });
          noise = void 0;
          respond(response, 200, { session, flight: flight2 });
          return;
        }
        if (request2.url !== `${options.path}/request`) throw new Error("network-method-denied");
        const input = sealed.parse(await readIncoming(request2));
        const held = pending.get(input.session);
        if (!held) throw new Error("network-handshake-unavailable");
        pending.delete(input.session);
        clearTimeout(held.expiry);
        noise = held.noise;
        noise.read(Buffer.from(input.flight, "base64"));
        transport = finishBotHandshake(noise, held.peer.publicKey);
        const payload = decodeBotPayload(transport, input.frames);
        const peer = await options.verify(identity3, held.grant);
        if (closed || peer.hostId !== held.peer.hostId || peer.publicKey !== held.peer.publicKey)
          throw new Error("network-peer-denied");
        admitted = true;
        const result = await options.receive(peer, payload);
        options.record?.({
          phase: `${options.logPrefix}-receive-accepted`,
          durationMs: Date.now() - started
        });
        respond(response, 200, { frames: encodeBotPayload(transport, result) });
      } catch (error) {
        options.record?.({
          phase: `${options.logPrefix}-receive-refused`,
          durationMs: Date.now() - started,
          code: error instanceof BotNetworkDeliveryError ? error.code : admitted ? "delivery-unknown" : "network-denied"
        });
        request2.resume();
        if (!response.headersSent && transport !== void 0 && error instanceof BotNetworkDeliveryError && error.code === "network-denied") {
          respond(response, 200, {
            frames: encodeBotPayload(transport, { refused: "network-denied" })
          });
        } else if (!response.headersSent)
          respond(response, admitted ? 500 : 403, {
            code: admitted ? "delivery-unknown" : "network-denied"
          });
        else response.end();
      } finally {
        active2--;
        noise?.close();
        transport?.close();
      }
    },
    close() {
      closed = true;
      cancellation.abort();
      for (const held of pending.values()) {
        clearTimeout(held.expiry);
        held.noise.close();
      }
      pending.clear();
    }
  };
}

// packages/core/src/devices/bot-network-wire.ts
import { z as z2 } from "zod";
var keySchema = z2.string().regex(/^[0-9a-f]{64}$/u);
var hostId = z2.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
var slug = z2.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
var contactSchema = z2.object({
  hostId,
  botSlug: slug,
  displayName: z2.string().max(128),
  description: z2.string().max(1e3).optional(),
  device: z2.object({
    model: z2.string().max(128).nullable(),
    platform: z2.string().max(128).nullable()
  }),
  capabilities: z2.array(z2.string().max(48)).max(8)
});
var pageSchema = z2.object({
  hostId,
  publicKey: keySchema,
  contacts: z2.array(contactSchema).max(50),
  next: z2.number().int().positive().optional()
});
var messageSchema = z2.object({
  id: z2.string().min(1).max(128),
  at: z2.iso.datetime(),
  senderBotSlug: slug,
  recipientBotSlug: slug,
  body: z2.string().min(1).max(2e4),
  causation: z2.object({
    rootSourceEventId: z2.string().min(1).max(128),
    parentSourceEventId: z2.string().min(1).max(128),
    hop: z2.number().int().positive().max(1e3)
  })
}).strict();

// packages/core/src/devices/bot-lan-bridge.ts
var BOT_LAN_PATH = "/botharness-device/lan-bots/v1";
var id = z3.string().regex(/^[a-f0-9]{32}$/u);
var key = z3.string().regex(/^[a-f0-9]{64}$/u);
var authorization = z3.object({
  purpose: z3.literal("bot-lan-admission-v1"),
  senderHost: hostId,
  senderKey: key,
  senderAdmissionId: id,
  recipientHost: hostId,
  recipientKey: key,
  recipientAdmissionId: id.optional()
}).strict();
var page = pageSchema.extend({ admissionId: id });
var proof = z3.discriminatedUnion("admitted", [
  z3.object({ admitted: z3.literal(false) }).strict(),
  z3.object({ admitted: z3.literal(true), admissionId: id }).strict()
]);
var inputSchema = z3.discriminatedUnion("kind", [
  z3.object({ kind: z3.literal("membership") }).strict(),
  z3.object({ kind: z3.literal("contacts"), offset: z3.number().int().min(0).max(1e3) }).strict(),
  z3.object({
    kind: z3.literal("message"),
    sender: contactSchema,
    message: messageSchema.extend({ attachment: z3.custom(isChannelAttachmentRef).optional() })
  }).strict(),
  z3.object({ kind: z3.literal("attachment"), messageId: z3.string().max(64), hash: z3.string().max(71), range: z3.string().max(48) }).strict()
]);
function createLanBotBridge(options) {
  const routes = /* @__PURE__ */ new Map();
  const receiving = /* @__PURE__ */ new Map();
  const withdrawn = /* @__PURE__ */ new Set();
  let generation = 0;
  let refreshing;
  let closed = false;
  let publicKey4;
  const denied = () => new BotNetworkDeliveryError("network-denied");
  function candidate(host2, publicKey5) {
    const peers = options.peers().filter((peer2) => peer2.hostId === host2);
    const peer = peers[0];
    const pinned = options.knownKey?.(host2);
    if (peers.length !== 1 || !peer || peer.publicKey !== publicKey5 || pinned !== void 0 && pinned !== publicKey5)
      throw denied();
    return peer;
  }
  function current(peer) {
    candidate(peer.hostId, peer.publicKey);
    const admitted = options.admission.current(peer.hostId, peer.publicKey);
    if (closed || !admitted || peer.membership && peer.membership.localAdmissionId !== admitted.id)
      throw denied();
    return admitted;
  }
  async function own() {
    if (publicKey4 === void 0) {
      const secret = await options.key();
      try {
        publicKey4 = Buffer.from(noisePublicKey(secret)).toString("hex");
      } finally {
        secret.fill(0);
      }
    }
    return { hostId: options.hostId, publicKey: publicKey4 };
  }
  const channel = createBotPeerChannel({
    hostId: options.hostId,
    key: options.key,
    path: BOT_LAN_PATH,
    logPrefix: "lan",
    origin: (peer) => candidate(peer.hostId, peer.publicKey).origin,
    parseGrant: (value) => authorization.parse(value),
    grant: async (identity3, peer) => ({
      purpose: "bot-lan-admission-v1",
      senderHost: identity3.hostId,
      senderKey: identity3.publicKey,
      senderAdmissionId: current(peer).id,
      recipientHost: peer.hostId,
      recipientKey: peer.publicKey,
      ...peer.membership ? { recipientAdmissionId: peer.membership.remoteAdmissionId } : {}
    }),
    verify: async (identity3, grant2) => {
      if (grant2.recipientHost !== identity3.hostId || grant2.recipientKey !== identity3.publicKey)
        throw denied();
      const peer = candidate(grant2.senderHost, grant2.senderKey);
      const admitted = options.admission.get(peer.hostId);
      if (!admitted || admitted.publicKey !== peer.publicKey) throw denied();
      if (grant2.recipientAdmissionId !== void 0 && grant2.recipientAdmissionId !== admitted.id)
        throw denied();
      return {
        ...peer,
        membership: {
          kind: "lan",
          localAdmissionId: admitted.id,
          remoteAdmissionId: grant2.senderAdmissionId
        }
      };
    },
    current: async (peer) => {
      current(peer);
      return true;
    },
    ...options.record ? { record: options.record } : {},
    receive: async (peer, payload) => {
      const input = inputSchema.parse(payload);
      if (input.kind === "membership") {
        const admitted = options.admission.current(peer.hostId, peer.publicKey);
        return admitted ? { admitted: true, admissionId: admitted.id } : { admitted: false };
      }
      current(peer);
      if (input.kind === "attachment") {
        if (!options.readAttachment) throw denied();
        return options.readAttachment(peer, input);
      }
      if (input.kind === "contacts") {
        const bots = options.directory();
        return page.parse({
          ...await own(),
          admissionId: peer.membership.localAdmissionId,
          contacts: bots.slice(input.offset, input.offset + 50),
          ...bots.length > input.offset + 50 ? { next: input.offset + 50 } : {}
        });
      }
      if (input.sender.hostId !== peer.hostId || input.sender.botSlug !== input.message.senderBotSlug || !options.directory().some((bot) => bot.botSlug === input.message.recipientBotSlug))
        throw denied();
      const { description, ...sender } = input.sender;
      const senderContact = {
        ...sender,
        ...description === void 0 ? {} : { description },
        hostKey: peer.publicKey,
        membership: peer.membership
      };
      const prior = receiving.get(peer.hostId) ?? Promise.resolve();
      const work = prior.catch(() => void 0).then(async () => {
        current(peer);
        const scopes = (options.knownMemberships?.() ?? []).filter((item) => item.hostId === peer.hostId).flatMap((item) => botNetworkScopes(item.membership));
        if (options.knownKey?.(peer.hostId) !== void 0 && scopes.length === 0)
          await (options.unbound ?? options.withdrawn)?.(peer.hostId);
        else if (scopes.some(
          (scope) => scope.kind === "lan" && (scope.localAdmissionId !== peer.membership.localAdmissionId || scope.remoteAdmissionId !== peer.membership.remoteAdmissionId)
        ))
          await options.withdrawn?.(peer.hostId);
        current(peer);
        if (!options.directory().some((bot) => bot.botSlug === input.message.recipientBotSlug))
          throw denied();
        await options.receive(senderContact, input.message);
        options.trustKey?.(peer.hostId, peer.publicKey, peer.membership);
      });
      receiving.set(peer.hostId, work);
      try {
        await work;
      } finally {
        if (receiving.get(peer.hostId) === work) receiving.delete(peer.hostId);
      }
      return { accepted: input.message.id };
    }
  });
  async function membership(host2) {
    if (closed) return "unavailable";
    const scopes = (options.knownMemberships?.() ?? []).filter((item) => item.hostId === host2).flatMap((item) => botNetworkScopes(item.membership)).filter((scope) => scope.kind === "lan");
    const route = routes.get(host2);
    if (scopes.length === 0 && route) scopes.push(route.peer.membership);
    if (scopes.length === 0) return "unavailable";
    const admitted = options.admission.get(host2);
    if (!admitted || admitted.revokedAt !== null || scopes.every((scope) => scope.localAdmissionId !== admitted.id))
      return "withdrawn";
    try {
      const peer = candidate(host2, admitted.publicKey);
      const result = proof.parse(await channel.request(peer, { kind: "membership" }));
      if (closed) return "unavailable";
      const latest = options.admission.current(host2, admitted.publicKey);
      if (latest?.id !== admitted.id) return "withdrawn";
      return result.admitted && scopes.some(
        (scope) => scope.localAdmissionId === admitted.id && scope.remoteAdmissionId === result.admissionId
      ) ? "member" : "withdrawn";
    } catch {
      return "unavailable";
    }
  }
  return {
    handle: channel.handle,
    async readAttachment(host2, scope, input) {
      const route = routes.get(host2);
      if (!route || route.peer.membership.localAdmissionId !== scope.local || route.peer.membership.remoteAdmissionId !== scope.remote) throw denied();
      current(route.peer);
      return channel.request(route.peer, inputSchema.parse({ ...input, kind: "attachment" }));
    },
    membership,
    contacts() {
      return [...routes.values()].flatMap((route) => {
        try {
          current(route.peer);
          return route.contacts;
        } catch {
          return [];
        }
      });
    },
    availability(host2, bot) {
      return this.contacts().some((contact) => contact.hostId === host2 && contact.botSlug === bot) ? "available" : withdrawn.has(host2) ? "withdrawn" : "unavailable";
    },
    async refresh(background = false) {
      if (closed) return;
      if (!background || refreshing === void 0) {
        const revision = ++generation;
        const started = performance.now();
        refreshing = (async () => {
          routes.clear();
          if (closed) return;
          for (const host2 of new Set(
            (options.knownMemberships?.() ?? []).map((item) => item.hostId)
          )) {
            const state = await membership(host2);
            if (closed || revision !== generation) return;
            if (state === "withdrawn") {
              withdrawn.add(host2);
              await options.withdrawn?.(host2);
            } else if (state === "member") withdrawn.delete(host2);
            if (closed || revision !== generation) return;
          }
          for (const peer of options.peers().slice(0, 256)) {
            try {
              const admitted = current(peer);
              const contacts = [];
              let membership2;
              for (let offset = 0; offset <= 1e3; offset += 50) {
                const result = page.parse(
                  await channel.request(
                    { ...peer, ...membership2 ? { membership: membership2 } : {} },
                    { kind: "contacts", offset }
                  )
                );
                if (closed || revision !== generation) return;
                current(peer);
                if (result.hostId !== peer.hostId || result.publicKey !== peer.publicKey || membership2 && result.admissionId !== membership2.remoteAdmissionId)
                  throw denied();
                membership2 = {
                  kind: "lan",
                  localAdmissionId: admitted.id,
                  remoteAdmissionId: result.admissionId
                };
                for (const contact of result.contacts) {
                  if (contact.hostId !== peer.hostId) throw denied();
                  const { description, ...profile } = contact;
                  contacts.push({
                    ...profile,
                    ...description === void 0 ? {} : { description },
                    hostKey: peer.publicKey,
                    membership: membership2
                  });
                }
                if (result.next === void 0) break;
                if (result.next !== offset + 50 || result.contacts.length !== 50 || result.next > 1e3)
                  throw denied();
              }
              if (membership2) routes.set(peer.hostId, { peer: { ...peer, membership: membership2 }, contacts });
            } catch {
              if (revision !== generation || closed) return;
            }
          }
        })().catch(() => {
          if (closed || revision !== generation) return;
          routes.clear();
          options.record?.({
            phase: "lan-refresh-refused",
            durationMs: Math.round(performance.now() - started),
            code: "network-denied"
          });
        }).finally(() => {
          if (revision === generation) refreshing = void 0;
        });
      }
      await refreshing;
      while (!closed && refreshing !== void 0) await refreshing;
    },
    async send(host2, message) {
      const route = routes.get(host2);
      if (!route || closed) throw new BotNetworkDeliveryError("unable-to-deliver");
      current(route.peer);
      const sender = options.directory().find((bot) => bot.botSlug === message.senderBotSlug);
      if (!sender || !route.contacts.some((bot) => bot.botSlug === message.recipientBotSlug))
        throw denied();
      const result = await channel.request(
        route.peer,
        inputSchema.parse({ kind: "message", sender, message }),
        true
      );
      if (!z3.object({ accepted: z3.literal(message.id) }).strict().safeParse(result).success)
        throw new BotNetworkDeliveryError("delivery-unknown");
      options.trustKey?.(host2, route.peer.publicKey, route.peer.membership);
    },
    close() {
      closed = true;
      generation++;
      routes.clear();
      withdrawn.clear();
      channel.close();
    }
  };
}

// packages/core/src/devices/bot-lan-membership.ts
import { randomBytes as randomBytes3 } from "node:crypto";
import { z as z4 } from "zod";
var publicKey2 = z4.string().regex(/^[a-f0-9]{64}$/u);
var identity = z4.object({ hostId, publicKey: publicKey2 });
var admission = identity.extend({
  id: z4.string().regex(/^[a-f0-9]{32}$/u),
  name: z4.string().max(128),
  admittedAt: z4.iso.datetime(),
  revokedAt: z4.iso.datetime().nullable()
});
var SELECT = `SELECT host_id AS hostId, public_key AS publicKey,
  admission_id AS id, name, admitted_at AS admittedAt, revoked_at AS revokedAt
  FROM bot_lan_admissions`;
function createLanBotMembership(options) {
  const { database } = options;
  function find(id3) {
    const row = database.read((db) => db.prepare(`${SELECT} WHERE host_id = ?`).get(id3));
    return row === void 0 ? void 0 : admission.parse(row);
  }
  return {
    get: find,
    list() {
      return database.read((db) => db.prepare(`${SELECT} ORDER BY host_id`).all()).map((row) => admission.parse(row));
    },
    current(id3, key2) {
      const value = find(id3);
      return value?.publicKey === key2 && value.revokedAt === null ? value : void 0;
    },
    admit(input) {
      const expected = identity.parse(input);
      const candidate = options.candidate(expected.hostId);
      const pinned = options.knownKey?.(expected.hostId);
      if (!candidate) throw new Error("network-candidate-unavailable");
      if (candidate.publicKey !== expected.publicKey || pinned !== void 0 && pinned !== expected.publicKey)
        throw new Error("network-identity-changed");
      const current = find(expected.hostId);
      if (current?.publicKey === expected.publicKey && current.revokedAt === null) return current;
      const next = admission.parse({
        ...expected,
        id: randomBytes3(16).toString("hex"),
        name: candidate.name,
        admittedAt: (/* @__PURE__ */ new Date()).toISOString(),
        revokedAt: null
      });
      database.transaction(
        (db) => {
          if (current === void 0) {
            const count = z4.object({ total: z4.number() }).parse(db.prepare("SELECT COUNT(*) AS total FROM bot_lan_admissions").get());
            if (count.total >= 256) throw new Error("network-admission-limit");
          }
          db.prepare(`INSERT INTO bot_lan_admissions
          (host_id, public_key, admission_id, name, admitted_at, revoked_at)
          VALUES (?, ?, ?, ?, ?, NULL)
          ON CONFLICT(host_id) DO UPDATE SET public_key = excluded.public_key,
            admission_id = excluded.admission_id, name = excluded.name,
            admitted_at = excluded.admitted_at, revoked_at = NULL`).run(
            next.hostId,
            next.publicKey,
            next.id,
            next.name,
            next.admittedAt
          );
        },
        ["bot-lan"]
      );
      return next;
    },
    revoke(id3) {
      hostId.parse(id3);
      return database.transaction(
        (db) => Number(
          db.prepare(`UPDATE bot_lan_admissions SET revoked_at = ?
          WHERE host_id = ? AND revoked_at IS NULL`).run((/* @__PURE__ */ new Date()).toISOString(), id3).changes
        ) > 0,
        ["bot-lan"]
      );
    }
  };
}

// packages/core/src/devices/bot-lan-discovery.ts
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { z as z5 } from "zod";

// packages/host-protocol/src/lan-address.ts
function isLanAddress(address) {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part) || Number(part) > 255))
    return false;
  const [a, b] = parts.map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

// packages/core/src/devices/bot-lan-discovery.ts
var GROUP = "239.255.42.87";
var PORT = 43288;
var LIFETIME = 3e4;
var announcement = z5.object({
  protocol: z5.literal("botharness-lan-bots-v1"),
  hostId,
  publicKey: z5.string().regex(/^[a-f0-9]{64}$/u),
  name: z5.string().max(128),
  port: z5.number().int().min(1).max(65535)
}).strict();
var DiscoveryFailure = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
  code;
};
var openMulticast = (receive, failed) => new Promise((resolve, reject) => {
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  let listening = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      socket.close();
    } catch {
      return;
    }
  };
  socket.on("error", () => {
    close();
    if (listening) failed("lan-socket-failed");
    else reject(new DiscoveryFailure("lan-bind-failed"));
  });
  socket.on("message", (packet, remote) => {
    if (!closed) receive(packet, remote.address);
  });
  socket.bind(PORT, "0.0.0.0", () => {
    try {
      const addresses = Object.values(networkInterfaces()).flatMap(
        (entries) => entries?.filter(
          (entry) => !entry.internal && entry.family === "IPv4" && isLanAddress(entry.address)
        ).map((entry) => entry.address) ?? []
      );
      if (!addresses.length) throw new DiscoveryFailure("lan-interface-unavailable");
      const interfaces = [...new Set(addresses)];
      for (const address of interfaces) socket.addMembership(GROUP, address);
      socket.setMulticastTTL(1);
      socket.setMulticastLoopback(true);
      socket.unref();
      listening = true;
      let sending = false;
      resolve({
        send(packet) {
          if (closed || sending) return;
          sending = true;
          const next = (index) => {
            const address = interfaces[index];
            if (closed || address === void 0) {
              sending = false;
              return;
            }
            try {
              socket.setMulticastInterface(address);
              socket.send(packet, PORT, GROUP, (error) => {
                if (closed) return;
                if (error) {
                  sending = false;
                  failed("lan-send-failed");
                } else next(index + 1);
              });
            } catch {
              sending = false;
              failed("lan-send-failed");
            }
          };
          next(0);
        },
        close
      });
    } catch (error) {
      close();
      reject(
        error instanceof DiscoveryFailure ? error : new DiscoveryFailure("lan-multicast-setup-failed")
      );
    }
  });
});
function createLanBotDiscovery(options) {
  const now = options.now ?? Date.now;
  const observed = /* @__PURE__ */ new Map();
  let self;
  let transport;
  let timer;
  let closed = false;
  let starting;
  let state = "off";
  let startedAt = 0;
  function prune() {
    const instant = now();
    for (const [id3, candidate] of observed) if (candidate.expires <= instant) observed.delete(id3);
  }
  function stop() {
    clearInterval(timer);
    timer = void 0;
    transport?.close();
    transport = void 0;
    observed.clear();
  }
  function failed(code = "lan-socket-failed") {
    if (closed || state === "error") return;
    state = "error";
    stop();
    options.record?.({
      phase: "lan-discovery-failed",
      durationMs: Math.round(performance.now() - startedAt),
      code
    });
  }
  function receive(bytes, address) {
    if (closed || state !== "listening" || bytes.byteLength > 1024 || !isLanAddress(address))
      return;
    try {
      const parsed = announcement.safeParse(JSON.parse(Buffer.from(bytes).toString("utf8")));
      if (!parsed.success || parsed.data.hostId === self?.hostId) return;
      const { protocol: _protocol, port, ...peer } = parsed.data;
      const id3 = `${peer.hostId}:${peer.publicKey}:${address}`;
      prune();
      if (!observed.has(id3) && observed.size >= 256) return;
      observed.set(id3, {
        peer: { ...peer, origin: `http://${address}:${port}` },
        expires: now() + LIFETIME
      });
    } catch {
      return;
    }
  }
  return {
    status: () => state,
    start(port) {
      if (closed) return Promise.resolve();
      starting ??= (async () => {
        const started = performance.now();
        startedAt = started;
        let failureCode = "lan-identity-unavailable";
        try {
          self = await options.identity();
          failureCode = "lan-advertisement-invalid";
          const packet = Buffer.from(
            JSON.stringify(
              announcement.parse({ ...self, protocol: "botharness-lan-bots-v1", port })
            )
          );
          if (packet.byteLength > 1024) throw new Error("lan-advertisement-too-large");
          if (closed) return;
          failureCode = "lan-bind-failed";
          const opened = await (options.open ?? openMulticast)(receive, failed);
          if (closed || state === "error") {
            opened.close();
            return;
          }
          transport = opened;
          state = "listening";
          opened.send(packet);
          if (state !== "listening" || closed) return;
          timer = setInterval(() => {
            prune();
            transport?.send(packet);
          }, 1e4);
          timer.unref();
          options.record?.({
            phase: "lan-discovery-started",
            durationMs: Math.round(performance.now() - started)
          });
        } catch (error) {
          failed(error instanceof DiscoveryFailure ? error.code : failureCode);
        }
      })();
      return starting;
    },
    candidates() {
      if (closed || state !== "listening") return [];
      prune();
      const hosts = /* @__PURE__ */ new Map();
      const conflicts = /* @__PURE__ */ new Set();
      for (const { peer } of observed.values()) {
        const previous = hosts.get(peer.hostId);
        if (previous && previous.publicKey !== peer.publicKey) conflicts.add(peer.hostId);
        if (!previous || peer.origin < previous.origin) hosts.set(peer.hostId, peer);
      }
      return [...hosts.values()].filter((peer) => !conflicts.has(peer.hostId));
    },
    close() {
      if (closed) return;
      closed = true;
      state = "off";
      stop();
      options.record?.({ phase: "lan-discovery-stopped", durationMs: 0 });
    }
  };
}

// packages/core/src/devices/bot-tailnet-bridge.ts
import { randomBytes as randomBytes4 } from "node:crypto";
import { createServer, request } from "node:http";
import { z as z6 } from "zod";

// packages/core/src/devices/bot-tailnet.ts
import { isIP } from "node:net";

// packages/core/src/devices/tailscale-process.ts
import { spawn } from "node:child_process";
import { setMaxListeners } from "node:events";
var TERM_GRACE_MS = 250;
var COMMAND_TIMEOUT_MS = 3e3;
var MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
var TAILSCALE_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
var TAILSCALE_BINARIES = ["tailscale", TAILSCALE_APP];
var lifetimes = /* @__PURE__ */ new WeakMap();
var active = /* @__PURE__ */ new Set();
var warned = false;
function warnOnce(error) {
  if (warned) return;
  warned = true;
  process.emitWarning(`Tailscale command cleanup failed: ${String(error)}`, "TailscaleCleanup");
}
function killOnExit() {
  for (const kill of active) kill();
}
function tailscaleLifetime(child) {
  return track(child, false);
}
function track(child, group) {
  const existing = lifetimes.get(child);
  if (existing) return existing;
  const grouped = group && process.platform !== "win32";
  const signal = (signal2) => {
    if (child.pid === void 0) return false;
    if (!grouped) {
      if (child.exitCode !== null || child.signalCode !== null || signal2 === 0) return false;
      return child.kill(signal2);
    }
    try {
      return process.kill(-child.pid, signal2);
    } catch (error) {
      const code = error.code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") {
        if (signal2 === 0 || child.exitCode !== null || child.signalCode !== null) return false;
        return child.kill(signal2);
      }
      warnOnce(error);
      return false;
    }
  };
  let forced = false;
  const force = () => {
    if (forced) return;
    forced = true;
    signal("SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  let closed = false;
  let stopping = false;
  let grace;
  const finish = () => {
    clearTimeout(grace);
    active.delete(force);
    if (active.size === 0) process.off("exit", killOnExit);
    resolveDone();
  };
  const stop = () => {
    if (!active.has(force) || stopping) return done;
    stopping = true;
    if (signal("SIGTERM") && process.platform !== "win32") {
      grace = setTimeout(() => {
        force();
        if (closed) finish();
      }, TERM_GRACE_MS);
    }
    return done;
  };
  child.once("close", () => {
    closed = true;
    if (grouped && !forced && signal(0)) {
      void stop();
      if (grace !== void 0) return;
    }
    finish();
  });
  if (active.size === 0) process.once("exit", killOnExit);
  active.add(force);
  const lifetime = { done, stop };
  lifetimes.set(child, lifetime);
  return lifetime;
}
function spawnTailscaleProcess(file, args, stderr) {
  const child = spawn(file, args, {
    stdio: ["ignore", "pipe", stderr],
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32"
  });
  track(child, true);
  return child;
}
var hostFlightsKey = /* @__PURE__ */ Symbol.for("botharness.tailscale-flights.v1");
var host = process;
var commands = host[hostFlightsKey] ??= /* @__PURE__ */ new Map();
function launch(file, args, timeoutMs) {
  const child = spawnTailscaleProcess(file, args, "pipe");
  const lifetime = tailscaleLifetime(child);
  let failure;
  const stop = (error = new Error("Tailscale command cancelled.")) => {
    failure ??= error;
    return lifetime.stop();
  };
  const collect = (stream) => {
    const chunks = [];
    let bytes = 0;
    stream?.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        void stop(new Error("Tailscale command output exceeded its limit."));
        return;
      }
      chunks.push(chunk);
    });
    return () => Buffer.concat(chunks).toString("utf8");
  };
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  child.once("error", (error) => {
    failure ??= error;
  });
  const deadline = setTimeout(
    () => void stop(Object.assign(new Error("Tailscale command timed out."), { code: "ETIMEDOUT" })),
    timeoutMs
  );
  return {
    callers: 0,
    stop,
    result: lifetime.done.then(() => {
      clearTimeout(deadline);
      if (failure) throw failure;
      if (child.exitCode !== 0) {
        const detail = stderr();
        const command2 = [file, ...args].join(" ");
        throw Object.assign(new Error(`Command failed: ${command2}
${detail}`), {
          code: child.exitCode,
          signal: child.signalCode,
          stdout: stdout(),
          stderr: detail
        });
      }
      return stdout();
    })
  };
}
async function run(file, args, timeoutMs, signal) {
  const cancelled = () => new Error("Tailscale command cancelled.");
  if (signal?.aborted) throw cancelled();
  const key2 = JSON.stringify([file, ...args]);
  let flight2 = commands.get(key2);
  if (!flight2) {
    flight2 = launch(file, args, timeoutMs);
    commands.set(key2, flight2);
    const release = () => commands.delete(key2);
    void flight2.result.then(release, release);
  }
  flight2.callers++;
  let abort;
  try {
    if (signal === void 0) return await flight2.result;
    const cancelledResult = new Promise((_resolve, reject) => {
      abort = () => reject(cancelled());
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([flight2.result, cancelledResult]);
  } finally {
    if (abort !== void 0) signal?.removeEventListener("abort", abort);
    if (--flight2.callers === 0 && commands.get(key2) === flight2) await flight2.stop();
  }
}
function createTailscaleCommands() {
  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  const pending = /* @__PURE__ */ new Set();
  const runOwned = (file, args, options) => {
    const result = run(file, args, options?.timeoutMs ?? COMMAND_TIMEOUT_MS, controller.signal);
    pending.add(result);
    const release = () => pending.delete(result);
    void result.then(release, release);
    return result;
  };
  return {
    run: runOwned,
    async close() {
      controller.abort();
      await Promise.allSettled(pending);
    }
  };
}

// packages/core/src/devices/bot-tailnet-watch.ts
function record(value) {
  return value !== null && typeof value === "object" ? value : {};
}
function stableId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(value) ? value : void 0;
}
function createTailnetNotificationReader(changed) {
  const peers = /* @__PURE__ */ new Map();
  const remember = (node, initial) => {
    const item = record(node);
    const id3 = initial ? item.NodeID : item.ID;
    const stable = stableId(initial ? item.ID : item.StableID);
    if (typeof id3 !== "number" || !Number.isSafeInteger(id3) || id3 <= 0 || stable === void 0)
      throw new Error("tailnet-watch-invalid");
    peers.set(id3, stable);
    if (peers.size > 8192) throw new Error("tailnet-watch-limit");
  };
  const notify = (value) => {
    const event = record(value);
    const removedNodeIds = [];
    let selfNodeId;
    if (event.InitialStatus !== void 0) {
      const initial = record(event.InitialStatus);
      peers.clear();
      for (const peer of Object.values(record(initial.Peer))) remember(peer, true);
      selfNodeId = initial.BackendState === "NeedsLogin" ? null : stableId(record(initial.Self).ID);
    }
    if (Array.isArray(event.PeersRemoved))
      for (const id3 of event.PeersRemoved) {
        if (typeof id3 !== "number") throw new Error("tailnet-watch-invalid");
        const stable = peers.get(id3);
        if (stable !== void 0) removedNodeIds.push(stable);
        peers.delete(id3);
      }
    if (Array.isArray(event.PeersChanged))
      for (const node of event.PeersChanged) remember(node, false);
    if (event.SelfChange !== void 0) selfNodeId = stableId(record(event.SelfChange).StableID);
    if (event.State === 2) selfNodeId = null;
    if (removedNodeIds.length || selfNodeId !== void 0)
      changed({ removedNodeIds, ...selfNodeId === void 0 ? {} : { selfNodeId } });
  };
  let frame = "";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  return (chunk) => {
    for (const character of chunk) {
      if (depth === 0 && /\s/u.test(character)) continue;
      if (depth === 0 && character !== "{") throw new Error("tailnet-watch-invalid");
      frame += character;
      if (frame.length > 2 * 1024 * 1024) throw new Error("tailnet-watch-limit");
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === "{") depth++;
      else if (character === "}") depth--;
      if (depth === 0) {
        const complete = frame;
        frame = "";
        notify(JSON.parse(complete));
      }
    }
  };
}
function spawnOwnedProcess(file, args) {
  return spawnTailscaleProcess(file, args, "ignore");
}
function watchTailnet(changed, stopped, startProcess = (binary) => spawnOwnedProcess(binary, [
  "debug",
  "watch-ipn",
  "--initial-status",
  "--peer-changes",
  "--peer-patches=false"
])) {
  const binaries = process.platform === "darwin" ? TAILSCALE_BINARIES : TAILSCALE_BINARIES.slice(0, 1);
  let child;
  const exits = [];
  let closed = false;
  const fail = (code) => {
    if (closed) return;
    closed = true;
    if (child !== void 0) void tailscaleLifetime(child).stop();
    void Promise.all(exits).then(() => stopped(code));
  };
  const launch2 = (index) => {
    const process2 = startProcess(binaries[index]);
    exits.push(tailscaleLifetime(process2).done);
    process2.once("exit", () => process2.stdout?.destroy());
    child = process2;
    const read = createTailnetNotificationReader(changed);
    process2.stdout?.setEncoding("utf8");
    process2.stdout?.on("data", (chunk) => {
      if (closed || child !== process2) return;
      try {
        read(chunk);
      } catch {
        fail("tailnet-watch-invalid");
      }
    });
    process2.once("error", (error) => {
      if (closed || child !== process2) return;
      if (error.code === "ENOENT" && index + 1 < binaries.length) launch2(index + 1);
      else fail("tailnet-watch-unavailable");
    });
    process2.once("close", () => {
      if (child === process2) fail("tailnet-watch-unavailable");
    });
  };
  launch2(0);
  return async () => {
    closed = true;
    if (child !== void 0) void tailscaleLifetime(child).stop();
    await Promise.all(exits);
  };
}

// packages/core/src/devices/bot-tailnet.ts
function record2(value) {
  return typeof value === "object" && value !== null ? value : {};
}
async function command(run2, args) {
  const binaries = process.platform === "darwin" ? TAILSCALE_BINARIES : TAILSCALE_BINARIES.slice(0, 1);
  for (const binary of binaries) {
    try {
      const stdout = await run2(binary, args);
      try {
        return JSON.parse(stdout);
      } catch {
        throw new Error("tailnet-state-invalid");
      }
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new Error("tailnet-unavailable", { cause: error });
    }
  }
  throw new Error("tailnet-unavailable");
}
var TAILNET_REUSE_MS = 5e3;
function createBotTailnet(injectedRun, now = Date.now) {
  const commands2 = createTailscaleCommands();
  const run2 = injectedRun ?? ((args) => command(commands2.run, args));
  const reused = /* @__PURE__ */ new Map();
  const reuse = (key2, load) => {
    const at = now();
    const held = reused.get(key2);
    if (held !== void 0 && at - held.at < TAILNET_REUSE_MS) return held.value;
    const value = load();
    reused.set(key2, { at, value });
    value.catch(() => {
      if (reused.get(key2)?.value === value) reused.delete(key2);
    });
    return value;
  };
  async function snapshot() {
    const status = record2(await run2(["status", "--json"]));
    const suffix = record2(status["CurrentTailnet"])["MagicDNSSuffix"];
    if (status["BackendState"] !== "Running" || typeof suffix !== "string" || suffix.length === 0)
      throw new Error("tailnet-unavailable");
    const member = (value, online = true) => {
      const peer = record2(value);
      const name = typeof peer["DNSName"] === "string" ? peer["DNSName"].replace(/\.$/u, "") : "";
      if (!name.endsWith(`.${suffix}`) || name.slice(0, -(suffix.length + 1)).includes(".") || typeof peer["ID"] !== "string" || peer["InNetworkMap"] === false || peer["Online"] !== online || peer["AltSharerUserID"] !== void 0 && peer["AltSharerUserID"] !== 0)
        return;
      const address = Array.isArray(peer["TailscaleIPs"]) ? peer["TailscaleIPs"].find(
        (value2) => typeof value2 === "string" && isIP(value2) === 4 && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(value2)
      ) : void 0;
      return typeof address === "string" ? { nodeId: peer["ID"], address } : void 0;
    };
    const self = member(status["Self"]);
    if (self === void 0) throw new Error("tailnet-unavailable");
    return {
      self,
      offlinePeers: Object.values(record2(status["Peer"])).flatMap((peer) => {
        const found = member(peer, false);
        return found ? [found] : [];
      }),
      peers: Object.values(record2(status["Peer"])).flatMap((peer) => {
        const found = member(peer);
        return found ? [found] : [];
      })
    };
  }
  return {
    ...injectedRun === void 0 ? { watch: watchTailnet, close: commands2.close } : {},
    snapshot,
    async admit(rawAddress) {
      const address = rawAddress.replace(/^::ffff:/u, "");
      if (isIP(address) !== 4) throw new Error("tailnet-peer-denied");
      const current = await reuse("status", snapshot);
      const peer = [current.self, ...current.peers].find((peer2) => peer2.address === address);
      if (!peer) throw new Error("tailnet-peer-denied");
      const node = record2(
        record2(await reuse(`whois:${address}`, () => run2(["whois", "--json", address])))["Node"]
      );
      if (node["StableID"] !== peer.nodeId) throw new Error("tailnet-peer-denied");
      return peer;
    }
  };
}

// packages/core/src/kernel/request-listener.ts
function requestListener(handler) {
  return (request2, response) => {
    handler(request2, response).catch(() => response.destroy());
  };
}

// packages/core/src/devices/bot-tailnet-bridge.ts
var ROOT = "/botharness-bots/v1";
var PORTS = [43191, 43192, 43193, 43194, 43195, 43196, 43197, 43198];
var LIMIT2 = 192 * 1024;
var flightSchema = z6.string().min(1).max(1e3).regex(/^[A-Za-z0-9+/]+={0,2}$/u);
var handshakeReplySchema = z6.object({
  session: z6.string().regex(/^[a-f0-9]{48}$/u),
  flight: flightSchema
});
var sealedSchema = handshakeReplySchema.extend({ frames: z6.array(z6.string()).min(1).max(3) });
async function readBody(message) {
  const chunks = [];
  let size = 0;
  for await (const chunk of message) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > LIMIT2) throw new Error("network-body-too-large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function exchange(address, port, localAddress, path, payload, signal) {
  return new Promise((resolve, reject) => {
    let connected = false;
    const body = payload === void 0 ? void 0 : JSON.stringify(payload.body);
    const call = request(
      {
        hostname: address,
        port,
        localAddress,
        path,
        method: body === void 0 ? "GET" : "POST",
        agent: false,
        timeout: 5e3,
        signal: signal === void 0 ? AbortSignal.timeout(5e3) : AbortSignal.any([signal, AbortSignal.timeout(5e3)]),
        headers: payload === void 0 ? {} : {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-bot-host": payload.senderHost,
          "x-bot-port": payload.senderPort
        }
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(
            new BotNetworkDeliveryError(payload?.committing === true ? "delivery-unknown" : "network-denied")
          );
          return;
        }
        void readBody(response).then(
          resolve,
          () => reject(new BotNetworkDeliveryError(payload?.committing ? "delivery-unknown" : "unable-to-deliver"))
        );
      }
    );
    call.once(
      "socket",
      (socket) => socket.once("connect", () => {
        connected = true;
      })
    );
    call.once("timeout", () => call.destroy(new Error("network-timeout")));
    call.once(
      "error",
      () => reject(
        new BotNetworkDeliveryError(
          payload?.committing && connected ? "delivery-unknown" : "unable-to-deliver"
        )
      )
    );
    call.end(body);
  });
}
function createTailnetBotBridge(options) {
  const tailnet = options.tailnet ?? createBotTailnet();
  const ports = options.ports ?? PORTS;
  const routes = /* @__PURE__ */ new Map();
  const handshakes = /* @__PURE__ */ new Map();
  let publicIdentity;
  async function ownPublicKey() {
    if (publicIdentity === void 0) {
      const secret = await options.key();
      try {
        publicIdentity = Buffer.from(noisePublicKey(secret)).toString("hex");
      } finally {
        secret.fill(0);
      }
    }
    return publicIdentity;
  }
  function checkKey(owner, key2) {
    const known = options.knownKey?.(owner);
    if (known !== void 0 && known !== key2) throw new BotNetworkDeliveryError("network-denied");
  }
  let server;
  let self;
  let port;
  let timer;
  let discovering;
  let discoveryCancellation;
  let refreshing;
  let refreshRevision = 0;
  let closed = false;
  let lastSnapshot;
  const membershipChanges = /* @__PURE__ */ new Map();
  const observedWithdrawn = /* @__PURE__ */ new Map();
  const observedPending = /* @__PURE__ */ new Map();
  let stopWatching;
  function retireObserved(host2) {
    const pending = observedPending.get(host2);
    if (pending !== void 0) return pending;
    const withdrawal = observedWithdrawn.get(host2);
    if (withdrawal === void 0) return Promise.resolve();
    const work = Promise.resolve().then(async () => {
      if (closed) return;
      await options.withdrawn?.(host2);
      if (observedWithdrawn.get(host2) === withdrawal) observedWithdrawn.delete(host2);
    }).catch((error) => {
      options.record?.({
        phase: "withdrawal-refused",
        durationMs: 0,
        code: "network-withdrawal-unavailable",
        remoteHostId: host2,
        message: "Host membership revocation failed. Bot DMs on this route are blocked until cleanup succeeds."
      });
      throw error;
    }).finally(() => {
      observedPending.delete(host2);
    });
    observedPending.set(host2, work);
    return work;
  }
  function observe(change) {
    if (closed) return;
    const hosts = new Set(
      memberships().filter(
        ({ membership }) => change.removedNodeIds.includes(membership.remoteNodeId) || change.selfNodeId !== void 0 && change.selfNodeId !== membership.localNodeId
      ).map(({ hostId: hostId2 }) => hostId2)
    );
    for (const host2 of hosts) {
      observedWithdrawn.set(host2, /* @__PURE__ */ Symbol());
      routes.delete(host2);
      void retireObserved(host2).catch(() => void 0);
    }
  }
  function memberships() {
    return (options.knownMemberships?.() ?? []).flatMap(
      ({ hostId: hostId2, membership }) => botNetworkScopes(membership).filter((scope) => scope.kind === "tailnet").map((scope) => ({ hostId: hostId2, membership: scope }))
    );
  }
  function membershipIn(host2, current) {
    const known = memberships().filter((item) => item.hostId === host2);
    if (known.length === 0) return "unavailable";
    const members = [current.self, ...current.peers, ...current.offlinePeers ?? []];
    return known.some(
      ({ membership }) => membership.localNodeId === current.self.nodeId && members.some((peer) => peer.nodeId === membership.remoteNodeId)
    ) ? "member" : "withdrawn";
  }
  function authenticatedMembership(peer) {
    if (!self) throw new BotNetworkDeliveryError("unable-to-deliver");
    return { kind: "tailnet", localNodeId: self.nodeId, remoteNodeId: peer.nodeId };
  }
  async function trustMembership(host2, key2, peer, deferInitialPin = false) {
    const membership = authenticatedMembership(peer);
    const prior = membershipChanges.get(host2) ?? Promise.resolve();
    const change = prior.catch(() => void 0).then(async () => {
      await retireObserved(host2);
      if (observedWithdrawn.has(host2)) throw new BotNetworkDeliveryError("network-denied");
      checkKey(host2, key2);
      const previousMemberships = memberships().filter((known) => known.hostId === host2);
      if (options.knownKey?.(host2) !== void 0 && !(options.knownMemberships?.() ?? []).some((known) => known.hostId === host2))
        await (options.unbound ?? options.withdrawn)?.(host2);
      else if (previousMemberships.some(
        (known) => known.membership.localNodeId !== membership.localNodeId || known.membership.remoteNodeId !== membership.remoteNodeId
      ))
        await options.withdrawn?.(host2);
      if (closed || self?.nodeId !== membership.localNodeId)
        throw new BotNetworkDeliveryError("network-denied");
      if (!deferInitialPin) options.trustKey?.(host2, key2, membership);
    });
    membershipChanges.set(host2, change);
    try {
      await change;
      return membership;
    } finally {
      if (membershipChanges.get(host2) === change) membershipChanges.delete(host2);
    }
  }
  async function directory2(member, targetPort, signal) {
    if (!self) throw new BotNetworkDeliveryError("unable-to-deliver");
    let offset = 0;
    let owner;
    let identity3;
    const contacts = [];
    do {
      const page2 = pageSchema.parse(
        await exchange(
          member.address,
          targetPort,
          self.address,
          `${ROOT}/contacts?offset=${offset}`,
          void 0,
          signal
        )
      );
      if (owner !== void 0 && (page2.hostId !== owner || page2.publicKey !== identity3))
        throw new Error("network-directory-changed");
      owner = page2.hostId;
      identity3 = page2.publicKey;
      checkKey(owner, identity3);
      if (page2.contacts.some((bot) => bot.hostId !== owner))
        throw new Error("network-directory-invalid");
      contacts.push(
        ...page2.contacts.map(({ description, ...bot }) => ({
          ...bot,
          ...description === void 0 ? {} : { description }
        }))
      );
      if (page2.next === void 0) return { hostId: owner, publicKey: identity3, contacts };
      if (page2.next !== offset + 50 || page2.contacts.length !== 50 || page2.next > 1e3)
        throw new Error("network-directory-limit");
      offset = page2.next;
    } while (!closed);
    throw new Error("network-closed");
  }
  async function closeListener() {
    routes.clear();
    for (const pending of handshakes.values()) {
      clearTimeout(pending.expiry);
      pending.noise.close();
    }
    handshakes.clear();
    const current = server;
    server = void 0;
    port = void 0;
    current?.closeAllConnections();
    if (current) await new Promise((resolve) => current.close(() => resolve()));
  }
  async function listen(nextSelf) {
    if (closed) return;
    if (server && self?.nodeId === nextSelf.nodeId && self.address === nextSelf.address) return;
    await closeListener();
    self = nextSelf;
    await ownPublicKey();
    if (closed) return;
    for (const candidate of ports) {
      const listener = createServer(
        { maxHeaderSize: 4096, requestTimeout: 5e3, headersTimeout: 5e3 },
        requestListener(async (incoming, response) => {
          const started = Date.now();
          let admissionStarted = false;
          let stage = "peer";
          let transport;
          let activeHandshake;
          try {
            if (closed || server !== listener || incoming.headers.origin || incoming.headers.authorization || incoming.headers.cookie)
              throw new Error("network-peer-denied");
            const peer = await tailnet.admit(incoming.socket.remoteAddress ?? "");
            const match = /^\/botharness-bots\/v1\/contacts\?offset=(\d{1,4})$/u.exec(
              incoming.url ?? ""
            );
            if (incoming.method === "GET" && match) {
              const offset = Number(match[1]);
              const bots = options.directory();
              response.writeHead(200, {
                "content-type": "application/json",
                "cache-control": "no-store"
              });
              response.end(
                JSON.stringify(
                  pageSchema.parse({
                    hostId: options.hostId,
                    publicKey: await ownPublicKey(),
                    contacts: bots.slice(offset, offset + 50),
                    ...bots.length > offset + 50 ? { next: offset + 50 } : {}
                  })
                )
              );
              return;
            }
            if (incoming.method !== "POST" || ![`${ROOT}/handshake`, `${ROOT}/messages`].includes(incoming.url ?? ""))
              throw new Error("network-method-denied");
            const senderHost = hostId.parse(incoming.headers["x-bot-host"]);
            const senderPort = Number(incoming.headers["x-bot-port"]);
            if (!ports.includes(senderPort)) throw new Error("network-peer-denied");
            stage = "sender";
            if (incoming.url === `${ROOT}/handshake`) {
              const flight2 = flightSchema.parse(
                (await readBody(incoming))?.flight
              );
              if (handshakes.size >= 32) throw new Error("network-handshake-capacity");
              const origin2 = await directory2(peer, senderPort);
              if (origin2.hostId !== senderHost) throw new Error("network-sender-denied");
              activeHandshake = await botNetworkHandshake({
                role: "responder",
                key: options.key,
                senderHost,
                receiverHost: options.hostId
              });
              activeHandshake.read(Buffer.from(flight2, "base64"));
              const reply2 = activeHandshake.write();
              if (closed || server !== listener || handshakes.size >= 32)
                throw new Error("network-handshake-capacity");
              const session = randomBytes4(24).toString("hex");
              const noise = activeHandshake;
              const expiry = setTimeout(() => {
                handshakes.delete(session);
                noise.close();
              }, 3e4);
              expiry.unref();
              handshakes.set(session, {
                noise,
                peer,
                senderHost,
                senderPort,
                publicKey: origin2.publicKey,
                expiry
              });
              activeHandshake = void 0;
              response.writeHead(200, {
                "content-type": "application/json",
                "cache-control": "no-store"
              });
              response.end(
                JSON.stringify({ session, flight: Buffer.from(reply2).toString("base64") })
              );
              return;
            }
            stage = "sealed-message";
            const sealed2 = sealedSchema.parse(await readBody(incoming));
            const pending = handshakes.get(sealed2.session);
            if (!pending || pending.peer.nodeId !== peer.nodeId || pending.peer.address !== peer.address || pending.senderHost !== senderHost || pending.senderPort !== senderPort)
              throw new Error("network-handshake-unavailable");
            handshakes.delete(sealed2.session);
            clearTimeout(pending.expiry);
            activeHandshake = pending.noise;
            stage = "decrypt";
            activeHandshake.read(Buffer.from(sealed2.flight, "base64"));
            transport = finishBotHandshake(activeHandshake, pending.publicKey);
            stage = "message-schema";
            const input = messageSchema.parse(decodeBotPayload(transport, sealed2.frames));
            stage = "sender-directory";
            const origin = await directory2(peer, senderPort);
            const sender = origin.contacts.find((bot) => bot.botSlug === input.senderBotSlug);
            if (origin.hostId !== senderHost || origin.publicKey !== pending.publicKey || !sender)
              throw new Error("network-sender-denied");
            checkKey(senderHost, pending.publicKey);
            if ((await tailnet.admit(incoming.socket.remoteAddress ?? "")).nodeId !== peer.nodeId)
              throw new Error("network-peer-denied");
            if (closed || server !== listener) throw new Error("network-closed");
            stage = "membership";
            const initialRelationship = options.knownKey?.(senderHost) === void 0 && !memberships().some((known) => known.hostId === senderHost);
            const membership = await trustMembership(
              senderHost,
              pending.publicKey,
              peer,
              initialRelationship
            );
            if (closed || server !== listener) throw new Error("network-closed");
            if ((await tailnet.admit(incoming.socket.remoteAddress ?? "")).nodeId !== peer.nodeId)
              throw new Error("network-peer-denied");
            if (closed || server !== listener) throw new Error("network-closed");
            admissionStarted = true;
            stage = "admission";
            await options.receive(
              {
                ...sender,
                hostKey: pending.publicKey,
                membership
              },
              input
            );
            if (initialRelationship) options.trustKey?.(senderHost, pending.publicKey, membership);
            options.record?.({ phase: "received", durationMs: Date.now() - started });
            response.writeHead(200, {
              "content-type": "application/json",
              "cache-control": "no-store"
            });
            response.end(
              JSON.stringify({ frames: encodeBotPayload(transport, { accepted: input.id }) })
            );
          } catch {
            options.record?.({
              phase: "receive-refused",
              stage,
              durationMs: Date.now() - started,
              code: admissionStarted ? "delivery-unknown" : "network-denied"
            });
            incoming.resume();
            if (!response.headersSent)
              response.writeHead(admissionStarted ? 500 : 403, {
                "content-type": "application/json"
              });
            response.end(
              JSON.stringify({ code: admissionStarted ? "delivery-unknown" : "network-denied" })
            );
          } finally {
            activeHandshake?.close();
            transport?.close();
          }
        })
      );
      listener.maxConnections = 32;
      listener.on("connection", (socket) => socket.setTimeout(1e4, () => socket.destroy()));
      try {
        await new Promise((resolve, reject) => {
          listener.once("error", reject);
          listener.listen(candidate, self.address, () => {
            listener.removeListener("error", reject);
            resolve();
          });
        });
        listener.on("error", () => {
          routes.clear();
          options.record?.({
            phase: "listener-error",
            durationMs: 0,
            code: "network-listener-unavailable"
          });
        });
        if (closed) {
          listener.closeAllConnections();
          listener.close();
          return;
        }
        server = listener;
        port = candidate;
        break;
      } catch (error) {
        listener.close();
        if (error.code !== "EADDRINUSE") throw error;
      }
    }
    if (!server) throw new Error("network-listener-unavailable");
  }
  async function discoverNow(signal) {
    const started = Date.now();
    let current;
    try {
      current = await tailnet.snapshot();
      if (signal.aborted || closed) return;
      for (const host2 of new Set(memberships().map((item) => item.hostId))) {
        const state = membershipIn(host2, current);
        if (observedWithdrawn.has(host2)) {
          if (state === "member") await retireObserved(host2).catch(() => void 0);
        } else if (state === "withdrawn") await options.withdrawn?.(host2);
      }
      await listen(current.self);
      if (closed) return;
      const targets = [current.self, ...current.peers].slice(0, 65).flatMap((member) => ports.map((targetPort) => ({ member, targetPort }))).filter((target) => target.member.address !== self.address || target.targetPort !== port);
      const found = /* @__PURE__ */ new Map();
      const collisions = /* @__PURE__ */ new Set();
      let index = 0;
      await Promise.all(
        Array.from({ length: Math.min(64, targets.length) }, async () => {
          while (index < targets.length && !closed && !signal.aborted) {
            const target = targets[index++];
            try {
              const result = await directory2(target.member, target.targetPort, signal);
              if (result.hostId === options.hostId || found.has(result.hostId)) {
                collisions.add(result.hostId);
                continue;
              }
              found.set(result.hostId, {
                member: target.member,
                port: target.targetPort,
                contacts: result.contacts
              });
            } catch {
            }
          }
        })
      );
      if (signal.aborted || closed) return;
      lastSnapshot = current;
      routes.clear();
      for (const [id3, route] of found) {
        if (!collisions.has(id3) && !observedWithdrawn.has(id3)) routes.set(id3, route);
      }
      options.record?.({ phase: "discovery", durationMs: Date.now() - started });
    } catch {
      if (signal.aborted || closed) return;
      lastSnapshot = current;
      routes.clear();
      options.record?.({
        phase: "discovery-refused",
        durationMs: Date.now() - started,
        code: "tailnet-unavailable"
      });
    }
  }
  async function probeMembership(host2) {
    if (closed) return "unavailable";
    try {
      const current = await tailnet.snapshot();
      const state = membershipIn(host2, current);
      if (!observedWithdrawn.has(host2)) return state;
      if (state !== "member") return "withdrawn";
      await retireObserved(host2);
      return await bridge.probeWithdrawalMembership(host2) === "member" ? "member" : "withdrawn";
    } catch {
      return observedWithdrawn.has(host2) ? "withdrawn" : "unavailable";
    }
  }
  const bridge = {
    contacts: () => [...routes.values()].flatMap((route) => route.contacts),
    availability(host2, botSlug) {
      if (observedWithdrawn.has(host2)) return "withdrawn";
      if (!lastSnapshot || closed) return "unavailable";
      if (membershipIn(host2, lastSnapshot) === "withdrawn") return "withdrawn";
      const route = routes.get(host2);
      if (!route || ![lastSnapshot.self, ...lastSnapshot.peers].some(
        (member) => member.nodeId === route.member.nodeId && member.address === route.member.address
      ))
        return "unavailable";
      return route.contacts.some((contact) => contact.botSlug === botSlug) ? "available" : "bot-unavailable";
    },
    async refresh() {
      ++refreshRevision;
      discoveryCancellation?.abort();
      refreshing ??= (async () => {
        await discovering;
        while (!closed) {
          const revision = refreshRevision;
          await bridge.discover();
          if (revision === refreshRevision) break;
        }
      })().finally(() => {
        refreshing = void 0;
      });
      await refreshing;
    },
    membership: probeMembership,
    probeMembership,
    async probeWithdrawalMembership(host2) {
      if (closed) return "unavailable";
      if (observedWithdrawn.has(host2)) return "withdrawn";
      try {
        const current = await tailnet.snapshot();
        return observedWithdrawn.has(host2) ? "withdrawn" : membershipIn(host2, current);
      } catch {
        return observedWithdrawn.has(host2) ? "withdrawn" : "unavailable";
      }
    },
    async discover() {
      if (closed) return;
      if (discovering === void 0) {
        discoveryCancellation = new AbortController();
        discovering = discoverNow(discoveryCancellation.signal).finally(() => {
          discovering = void 0;
          discoveryCancellation = void 0;
        });
      }
      await discovering;
    },
    async start() {
      if (closed) return;
      if (stopWatching === void 0 && tailnet.watch !== void 0) {
        stopWatching = tailnet.watch(observe, (code) => {
          stopWatching = void 0;
          options.record?.({ phase: "watch-stopped", durationMs: 0, code });
        });
        options.record?.({ phase: "watch-started", durationMs: 0 });
      }
      await bridge.discover();
      if (closed) return;
      if (!server)
        throw new Error(
          lastSnapshot === void 0 ? "tailnet-unavailable" : "network-listener-unavailable"
        );
      timer ??= setInterval(() => {
        void bridge.discover();
      }, 3e4);
      timer.unref();
    },
    async send(targetHost, input) {
      const started = Date.now();
      let noise;
      let transport;
      let committing = false;
      try {
        const route = routes.get(targetHost);
        if (!route || !self || port === void 0 || closed)
          throw new BotNetworkDeliveryError("unable-to-deliver");
        const local = self;
        const localPort = port;
        const current = await tailnet.snapshot();
        if (current.offlinePeers?.some((peer) => peer.nodeId === route.member.nodeId))
          throw new BotNetworkDeliveryError("unable-to-deliver");
        if (current.self.nodeId !== local.nodeId || current.self.address !== local.address || ![current.self, ...current.peers].some(
          (peer) => peer.nodeId === route.member.nodeId && peer.address === route.member.address
        ))
          throw new BotNetworkDeliveryError("network-denied");
        const target = await directory2(route.member, route.port);
        if (target.hostId !== targetHost || !target.contacts.some((bot) => bot.botSlug === input.recipientBotSlug) || !options.directory().some((bot) => bot.botSlug === input.senderBotSlug))
          throw new BotNetworkDeliveryError("network-denied");
        const message = messageSchema.parse(input);
        noise = await botNetworkHandshake({
          role: "initiator",
          key: options.key,
          senderHost: options.hostId,
          receiverHost: targetHost,
          remotePublicKey: target.publicKey
        });
        const first2 = handshakeReplySchema.parse(
          await exchange(route.member.address, route.port, local.address, `${ROOT}/handshake`, {
            senderHost: options.hostId,
            senderPort: localPort,
            body: { flight: Buffer.from(noise.write()).toString("base64") }
          })
        );
        noise.read(Buffer.from(first2.flight, "base64"));
        const flight2 = Buffer.from(noise.write()).toString("base64");
        transport = finishBotHandshake(noise, target.publicKey);
        checkKey(targetHost, target.publicKey);
        await trustMembership(targetHost, target.publicKey, route.member);
        const latest = await tailnet.snapshot();
        if (closed || self !== local || port !== localPort || latest.self.nodeId !== local.nodeId || latest.self.address !== local.address || ![latest.self, ...latest.peers].some(
          (peer) => peer.nodeId === route.member.nodeId && peer.address === route.member.address
        ))
          throw new BotNetworkDeliveryError("network-denied");
        const body = {
          session: first2.session,
          flight: flight2,
          frames: encodeBotPayload(transport, message)
        };
        if (closed) throw new BotNetworkDeliveryError("unable-to-deliver");
        committing = true;
        const envelope = await exchange(
          route.member.address,
          route.port,
          local.address,
          `${ROOT}/messages`,
          {
            senderHost: options.hostId,
            senderPort: localPort,
            body,
            committing: true
          }
        );
        const reply2 = decodeBotPayload(transport, envelope?.frames);
        if (!reply2 || typeof reply2 !== "object" || !("accepted" in reply2) || reply2.accepted !== input.id)
          throw new BotNetworkDeliveryError("delivery-unknown");
        options.record?.({ phase: "accepted", durationMs: Date.now() - started });
      } catch (error) {
        const code = error instanceof BotNetworkDeliveryError ? error.code : committing ? "delivery-unknown" : "unable-to-deliver";
        options.record?.({ phase: "send-refused", durationMs: Date.now() - started, code });
        throw new BotNetworkDeliveryError(code);
      } finally {
        noise?.close();
        transport?.close();
      }
    },
    async close() {
      closed = true;
      discoveryCancellation?.abort();
      clearInterval(timer);
      await Promise.all([stopWatching?.(), tailnet.close?.()]);
      stopWatching = void 0;
      await Promise.allSettled(observedPending.values());
      await Promise.allSettled([discovering, refreshing]);
      await closeListener();
    }
  };
  return bridge;
}

// packages/core/src/devices/connect-bot-network.ts
import { createHmac, randomBytes as randomBytes5, timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import { z as z7 } from "zod";
var id2 = z7.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
var publicKey3 = z7.string().regex(/^[a-f0-9]{64}$/u);
var identity2 = z7.object({ id: z7.string().regex(/^h[a-z2-7]{12}$/u), hostId: id2, publicKey: publicKey3 }).strict();
var grantPayload = z7.object({
  purpose: z7.literal("bot-network-peer-v1"),
  account: id2,
  sender: identity2,
  recipient: identity2,
  issuedAt: z7.iso.datetime(),
  nonce: z7.string().regex(/^[a-zA-Z0-9_-]{32,128}$/u)
}).strict();
var directory = z7.object({
  hosts: z7.array(
    z7.object({
      id: z7.string().regex(/^h[a-z2-7]{12}$/u),
      hostname: z7.string().max(253).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u),
      botNetwork: z7.object({ hostId: id2, publicKey: publicKey3 }).optional()
    })
  ).max(256)
});
async function readJson(response) {
  const reader = response.body?.getReader();
  if (reader === void 0) throw new BotNetworkDeliveryError("unable-to-deliver");
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (; ; ) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 65536) {
        await reader.cancel();
        throw new Error("directory-limit");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new BotNetworkDeliveryError("unable-to-deliver");
  } finally {
    reader.releaseLock();
  }
}
async function readDirectory(response) {
  try {
    return directory.parse(await readJson(response));
  } catch {
    throw new BotNetworkDeliveryError("unable-to-deliver");
  }
}
function createConnectBotNetwork(options) {
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  async function accountFetch(current, url, init) {
    const response = await fetcher(url, { ...init, redirect: "error" });
    if (response.status !== 401 || current.refresh === void 0) return response;
    await response.body?.cancel();
    if (!current.current()) return new Response(null, { status: 401 });
    const token = await current.refresh();
    if (token === void 0 || !current.current()) return new Response(null, { status: 401 });
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    return fetcher(url, { ...init, headers, redirect: "error" });
  }
  const grants = /* @__PURE__ */ new Map();
  return {
    async membership(hostId2, scope, key2) {
      if (options.revoked?.()) return "withdrawn";
      try {
        const current = await options.session();
        if (!current?.current()) return options.revoked?.() ? "withdrawn" : "unavailable";
        if (current.accountId !== scope.accountId || current.localId !== scope.localHostId)
          return "withdrawn";
        const response = await accountFetch(current, `${current.relay}/v1/hosts`, {
          headers: { authorization: `Bearer ${current.accessToken}` },
          signal: AbortSignal.timeout(5e3)
        });
        if (!response.ok) {
          await response.body?.cancel();
          return "unavailable";
        }
        const listed = await readDirectory(response);
        if (!current.current()) return options.revoked?.() ? "withdrawn" : "unavailable";
        if (!listed.hosts.some((host2) => host2.id === current.localId)) return "withdrawn";
        const peers = listed.hosts.filter(
          (host2) => host2.id === scope.remoteHostId && host2.botNetwork?.hostId === hostId2 && (key2 === void 0 || host2.botNetwork.publicKey === key2)
        );
        return peers.length === 1 ? "member" : "withdrawn";
      } catch {
        return options.revoked?.() ? "withdrawn" : "unavailable";
      }
    },
    async register(own) {
      const current = await options.session();
      const refuse = () => new BotNetworkDeliveryError("network-denied");
      if (!current?.current() || !id2.safeParse(own.hostId).success || !publicKey3.safeParse(own.publicKey).success)
        throw refuse();
      let initial;
      try {
        initial = await accountFetch(current, `${current.relay}/v1/hosts`, {
          headers: { authorization: `Bearer ${current.accessToken}` },
          signal: AbortSignal.timeout(5e3)
        });
      } catch {
        throw new BotNetworkDeliveryError("unable-to-deliver");
      }
      if (initial.status === 401 || initial.status === 403) throw refuse();
      if (!initial.ok) throw new BotNetworkDeliveryError("unable-to-deliver");
      const registered = (await readDirectory(initial)).hosts.filter(
        (host2) => host2.id === current.localId
      );
      if (!current.current() || registered.length !== 1) throw refuse();
      const existing = registered[0];
      if (existing.botNetwork !== void 0) {
        if (existing.botNetwork.hostId !== own.hostId || existing.botNetwork.publicKey !== own.publicKey)
          throw refuse();
        return { id: existing.id, hostname: existing.hostname, ...own };
      }
      const issuedAt = new Date(now()).toISOString();
      const statement = JSON.stringify({
        purpose: "bot-network-registration-v1",
        connectHostId: current.localId,
        hostId: own.hostId,
        publicKey: own.publicKey,
        issuedAt
      });
      const proof2 = createHmac("sha256", current.relayKey).update(statement).digest("base64url");
      let response;
      try {
        response = await accountFetch(
          current,
          `${current.relay}/v1/hosts/${current.localId}/bot-network`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${current.accessToken}`,
              "content-type": "application/json"
            },
            body: JSON.stringify({ ...own, issuedAt, proof: proof2 }),
            signal: AbortSignal.timeout(5e3)
          }
        );
        await response.body?.cancel();
      } catch {
        throw new BotNetworkDeliveryError("unable-to-deliver");
      }
      if ([401, 403, 404, 409].includes(response.status) || !current.current()) throw refuse();
      if (!response.ok) throw new BotNetworkDeliveryError("unable-to-deliver");
      try {
        response = await accountFetch(current, `${current.relay}/v1/hosts`, {
          headers: { authorization: `Bearer ${current.accessToken}` },
          signal: AbortSignal.timeout(5e3)
        });
      } catch {
        throw new BotNetworkDeliveryError("unable-to-deliver");
      }
      if (response.status === 401 || response.status === 403) throw refuse();
      if (!response.ok) throw new BotNetworkDeliveryError("unable-to-deliver");
      const listed = await readDirectory(response);
      const local = listed.hosts.filter(
        (host2) => host2.id === current.localId && host2.botNetwork?.hostId === own.hostId && host2.botNetwork.publicKey === own.publicKey
      );
      if (!current.current() || local.length !== 1) throw refuse();
      return { id: current.localId, hostname: local[0].hostname, ...own };
    },
    async peers() {
      const current = await options.session();
      if (!current?.current()) throw new BotNetworkDeliveryError("network-denied");
      let response;
      try {
        response = await accountFetch(current, `${current.relay}/v1/hosts`, {
          headers: { authorization: `Bearer ${current.accessToken}` },
          signal: AbortSignal.timeout(5e3)
        });
      } catch {
        throw new BotNetworkDeliveryError("unable-to-deliver");
      }
      if (response.status === 401 || response.status === 403)
        throw new BotNetworkDeliveryError("network-denied");
      if (!response.ok) throw new BotNetworkDeliveryError("unable-to-deliver");
      const listed = await readDirectory(response);
      if (!current.current() || !listed.hosts.some((host2) => host2.id === current.localId)) {
        throw new BotNetworkDeliveryError("network-denied");
      }
      return listed.hosts.flatMap(
        (host2) => host2.id !== current.localId && host2.botNetwork ? [
          {
            id: host2.id,
            hostname: host2.hostname,
            ...host2.botNetwork,
            membership: {
              kind: "connect",
              accountId: current.accountId,
              localHostId: current.localId,
              remoteHostId: host2.id
            }
          }
        ] : []
      );
    },
    async grant(own, peer) {
      const current = await options.session();
      const refuse = () => new BotNetworkDeliveryError("network-denied");
      if (!current?.current() || !identity2.safeParse({ id: peer.id, hostId: peer.hostId, publicKey: peer.publicKey }).success)
        throw refuse();
      if (peer.membership !== void 0 && (peer.membership.accountId !== current.accountId || peer.membership.localHostId !== current.localId || peer.membership.remoteHostId !== peer.id))
        throw refuse();
      const cacheKey = JSON.stringify([
        current.relay,
        current.accountId,
        current.localId,
        own.hostId,
        own.publicKey,
        peer.id,
        peer.hostId,
        peer.publicKey
      ]);
      for (const [key2, value] of grants)
        if (value.expiresAt <= now() || !value.current()) grants.delete(key2);
      const cached = grants.get(cacheKey);
      if (cached !== void 0) return { ...cached.value };
      const issuedAt = new Date(now()).toISOString();
      const nonce = randomBytes5(24).toString("base64url");
      const statement = JSON.stringify({
        purpose: "bot-network-grant-v1",
        connectHostId: current.localId,
        recipientId: peer.id,
        issuedAt,
        nonce
      });
      const proof2 = createHmac("sha256", current.relayKey).update(statement).digest("base64url");
      let response;
      try {
        response = await accountFetch(
          current,
          `${current.relay}/v1/hosts/${current.localId}/bot-network/grant`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${current.accessToken}`,
              "content-type": "application/json"
            },
            body: JSON.stringify({ recipientId: peer.id, issuedAt, nonce, proof: proof2 }),
            signal: AbortSignal.timeout(5e3)
          }
        );
      } catch {
        throw new BotNetworkDeliveryError("unable-to-deliver");
      }
      if ([401, 403, 404, 409].includes(response.status)) throw refuse();
      if (!response.ok) throw new BotNetworkDeliveryError("unable-to-deliver");
      const result = z7.object({
        grant: z7.object({
          payload: z7.string().max(8192),
          signature: z7.string().regex(/^[A-Za-z0-9_-]{43}$/u)
        }).strict()
      }).safeParse(await readJson(response));
      if (!result.success) throw refuse();
      let parsed;
      try {
        parsed = grantPayload.parse(JSON.parse(result.data.grant.payload));
      } catch {
        throw refuse();
      }
      if (!current.current() || parsed.account !== current.accountId || parsed.sender.id !== current.localId || parsed.sender.hostId !== own.hostId || parsed.sender.publicKey !== own.publicKey || parsed.recipient.id !== peer.id || parsed.recipient.hostId !== peer.hostId || parsed.recipient.publicKey !== peer.publicKey || parsed.nonce !== nonce || Math.abs(now() - Date.parse(parsed.issuedAt)) > 6e4)
        throw refuse();
      if (grants.size >= 256) grants.delete(grants.keys().next().value);
      grants.set(cacheKey, {
        value: { ...result.data.grant },
        expiresAt: Math.min(now() + 5e4, Date.parse(parsed.issuedAt) + 5e4),
        current: current.current
      });
      return result.data.grant;
    },
    async verify(own, grant2) {
      const current = await options.session();
      const refuse = () => new BotNetworkDeliveryError("network-denied");
      if (!current?.current() || typeof grant2.payload !== "string" || grant2.payload.length > 8192 || typeof grant2.signature !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(grant2.signature))
        throw refuse();
      const expected = createHmac("sha256", current.relayKey).update(grant2.payload).digest();
      const actual = Buffer.from(grant2.signature, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual2(actual, expected)) throw refuse();
      let parsed;
      try {
        parsed = grantPayload.parse(JSON.parse(grant2.payload));
      } catch {
        throw refuse();
      }
      if (parsed.account !== current.accountId || parsed.recipient.id !== current.localId || parsed.recipient.hostId !== own.hostId || parsed.recipient.publicKey !== own.publicKey || Math.abs(now() - Date.parse(parsed.issuedAt)) > 6e4)
        throw refuse();
      let response;
      try {
        response = await accountFetch(current, `${current.relay}/v1/hosts`, {
          headers: { authorization: `Bearer ${current.accessToken}` },
          signal: AbortSignal.timeout(5e3)
        });
      } catch {
        throw new BotNetworkDeliveryError("unable-to-deliver");
      }
      if (response.status === 401 || response.status === 403) throw refuse();
      if (!response.ok) throw new BotNetworkDeliveryError("unable-to-deliver");
      const listed = await readDirectory(response);
      const matches = (peer) => listed.hosts.filter(
        (host2) => host2.id === peer.id && host2.botNetwork?.hostId === peer.hostId && host2.botNetwork.publicKey === peer.publicKey
      );
      const senders = matches(parsed.sender);
      if (!current.current() || Math.abs(now() - Date.parse(parsed.issuedAt)) > 6e4 || matches(parsed.recipient).length !== 1 || senders.length !== 1)
        throw refuse();
      return {
        ...parsed.sender,
        hostname: senders[0].hostname,
        membership: {
          kind: "connect",
          accountId: current.accountId,
          localHostId: current.localId,
          remoteHostId: parsed.sender.id
        }
      };
    }
  };
}

// packages/core/src/devices/bot-connect-bridge.ts
import { z as z9 } from "zod";

// packages/core/src/devices/bot-connect-channel.ts
import { z as z8 } from "zod";
var BOT_CONNECT_PATH = "/botharness-device/bots/v1";
var grant = z8.object({
  payload: z8.string().max(8192),
  signature: z8.string().regex(/^[A-Za-z0-9_-]{43}$/u)
}).strict();
function createBotConnectChannel(options) {
  return createBotPeerChannel({
    ...options,
    path: BOT_CONNECT_PATH,
    logPrefix: "connect",
    origin: (peer) => `https://${peer.hostname}`,
    parseGrant: (value) => grant.parse(value),
    grant: (identity3, peer) => options.account.grant(identity3, peer),
    verify: (identity3, value) => options.account.verify(identity3, value),
    current: async (peer) => peer.membership === void 0 || await options.account.membership(peer.hostId, peer.membership, peer.publicKey) === "member"
  });
}

// packages/core/src/devices/bot-connect-bridge.ts
var inputSchema2 = z9.discriminatedUnion("kind", [
  z9.object({ kind: z9.literal("contacts"), offset: z9.number().int().min(0).max(1e3) }).strict(),
  z9.object({ kind: z9.literal("message"), sender: contactSchema, message: messageSchema }).strict()
]);
function createConnectBotBridge(options) {
  const routes = /* @__PURE__ */ new Map();
  const verifiedPeers = /* @__PURE__ */ new Map();
  const withdrawn = /* @__PURE__ */ new Set();
  const receiving = /* @__PURE__ */ new Map();
  let closed = false;
  let refreshing;
  let refreshGeneration = 0;
  let publicKey4;
  async function own() {
    if (publicKey4 === void 0) {
      const key2 = await options.key();
      try {
        publicKey4 = Buffer.from(noisePublicKey(key2)).toString("hex");
      } finally {
        key2.fill(0);
      }
    }
    return { hostId: options.hostId, publicKey: publicKey4 };
  }
  function checkKey(hostId2, key2) {
    const known = options.knownKey?.(hostId2);
    if (known !== void 0 && known !== key2) throw new BotNetworkDeliveryError("network-denied");
  }
  const channel = createBotConnectChannel({
    hostId: options.hostId,
    key: options.key,
    account: options.account,
    ...options.record === void 0 ? {} : { record: options.record },
    ...options.fetch === void 0 ? {} : { fetch: options.fetch },
    receive: async (peer, payload) => {
      if (closed) throw new BotNetworkDeliveryError("network-denied");
      checkKey(peer.hostId, peer.publicKey);
      const parsed = inputSchema2.safeParse(payload);
      if (!parsed.success) throw new BotNetworkDeliveryError("network-denied");
      const input = parsed.data;
      if (input.kind === "contacts") {
        const identity3 = await own();
        const bots = options.directory();
        return pageSchema.parse({
          ...identity3,
          contacts: bots.slice(input.offset, input.offset + 50),
          ...bots.length > input.offset + 50 ? { next: input.offset + 50 } : {}
        });
      }
      if (input.sender.hostId !== peer.hostId || input.sender.botSlug !== input.message.senderBotSlug)
        throw new BotNetworkDeliveryError("network-denied");
      if (!options.directory().some((bot) => bot.botSlug === input.message.recipientBotSlug))
        throw new BotNetworkDeliveryError("network-denied");
      const { description, ...publicSender } = input.sender;
      const sender = {
        ...publicSender,
        ...description === void 0 ? {} : { description },
        hostKey: peer.publicKey,
        membership: peer.membership
      };
      const prior = receiving.get(peer.hostId) ?? Promise.resolve();
      const work = prior.catch(() => void 0).then(async () => {
        checkKey(peer.hostId, peer.publicKey);
        const known = (options.knownMemberships?.() ?? []).filter(
          (item) => item.hostId === peer.hostId
        );
        const scopes = known.flatMap((item) => botNetworkScopes(item.membership));
        if (options.knownKey?.(peer.hostId) !== void 0 && scopes.length === 0)
          await (options.unbound ?? options.withdrawn)?.(peer.hostId);
        else if (scopes.some(
          (scope) => scope.kind === "connect" && (scope.accountId !== peer.membership.accountId || scope.localHostId !== peer.membership.localHostId || scope.remoteHostId !== peer.membership.remoteHostId)
        ))
          await options.withdrawn?.(peer.hostId);
        if (closed || await options.account.membership(peer.hostId, peer.membership, peer.publicKey) !== "member")
          throw new BotNetworkDeliveryError("network-denied");
        if (closed) throw new BotNetworkDeliveryError("network-denied");
        if (!options.directory().some((bot) => bot.botSlug === input.message.recipientBotSlug))
          throw new BotNetworkDeliveryError("network-denied");
        await options.receive(sender, input.message);
        options.trustKey?.(peer.hostId, peer.publicKey, peer.membership);
      });
      receiving.set(peer.hostId, work);
      try {
        await work;
      } finally {
        if (receiving.get(peer.hostId) === work) receiving.delete(peer.hostId);
      }
      return { accepted: input.message.id };
    }
  });
  async function discover(peer, current) {
    checkKey(peer.hostId, peer.publicKey);
    const contacts = [];
    let offset = 0;
    for (; ; ) {
      const page2 = pageSchema.parse(await channel.request(peer, { kind: "contacts", offset }));
      if (!current()) return [];
      if (page2.hostId !== peer.hostId || page2.publicKey !== peer.publicKey || page2.contacts.some((bot) => bot.hostId !== peer.hostId))
        throw new BotNetworkDeliveryError("network-denied");
      for (const { description, ...bot } of page2.contacts)
        contacts.push({
          ...bot,
          ...description === void 0 ? {} : { description },
          hostKey: peer.publicKey,
          membership: peer.membership
        });
      if (page2.next === void 0) return contacts;
      if (page2.next !== offset + 50 || page2.contacts.length !== 50 || page2.next > 1e3)
        throw new BotNetworkDeliveryError("network-denied");
      offset = page2.next;
    }
  }
  async function membership(hostId2) {
    if (closed) return "unavailable";
    const scopes = (options.knownMemberships?.() ?? []).filter((item) => item.hostId === hostId2).flatMap((item) => botNetworkScopes(item.membership)).filter((scope) => scope.kind === "connect");
    if (scopes.length === 0) {
      const discovered = verifiedPeers.get(hostId2);
      if (discovered === void 0) return "unavailable";
      const known = options.knownKey?.(hostId2);
      if (known !== void 0 && known !== discovered.publicKey) return "unavailable";
      return options.account.membership(hostId2, discovered.membership, discovered.publicKey);
    }
    const states = await Promise.all(
      scopes.map((scope) => options.account.membership(hostId2, scope, options.knownKey?.(hostId2)))
    );
    if (states.includes("member")) return "member";
    return states.includes("withdrawn") ? "withdrawn" : "unavailable";
  }
  async function refreshNow(current) {
    routes.clear();
    if (closed) return;
    for (const hostId2 of new Set((options.knownMemberships?.() ?? []).map((item) => item.hostId))) {
      const state = await membership(hostId2);
      if (!current()) return;
      if (state === "withdrawn") {
        withdrawn.add(hostId2);
        await options.withdrawn?.(hostId2);
      } else if (state === "member") withdrawn.delete(hostId2);
    }
    await options.account.register(await own());
    if (!current()) return;
    const peers = await options.account.peers();
    if (!current()) return;
    const counts = /* @__PURE__ */ new Map();
    for (const peer of peers) counts.set(peer.hostId, (counts.get(peer.hostId) ?? 0) + 1);
    let failures = 0;
    let successes = 0;
    for (const peer of peers) {
      if (!current()) return;
      if (peer.hostId === options.hostId || counts.get(peer.hostId) !== 1) continue;
      const started = Date.now();
      try {
        const contacts = await discover(peer, current);
        if (current()) {
          successes++;
          routes.set(peer.hostId, { peer, contacts });
          if (!verifiedPeers.has(peer.hostId) && verifiedPeers.size >= 256)
            verifiedPeers.delete(verifiedPeers.keys().next().value);
          verifiedPeers.set(peer.hostId, peer);
        }
      } catch (error) {
        if (!current()) return;
        failures++;
        options.record?.({
          phase: "connect-discovery-refused",
          durationMs: Date.now() - started,
          code: error instanceof BotNetworkDeliveryError ? error.code : "connect-unavailable"
        });
      }
    }
    return failures === 0 ? "connect-refreshed" : successes === 0 ? "connect-refresh-refused" : "connect-refresh-partial";
  }
  return {
    handle: channel.handle,
    membership,
    contacts() {
      return [...routes.values()].flatMap((route) => route.contacts);
    },
    availability(hostId2, botSlug) {
      const route = routes.get(hostId2);
      return route === void 0 ? withdrawn.has(hostId2) ? "withdrawn" : "unavailable" : route.contacts.some((bot) => bot.botSlug === botSlug) ? "available" : "bot-unavailable";
    },
    async refresh(background = false) {
      if (closed) return;
      if (!background || refreshing === void 0) {
        const generation = ++refreshGeneration;
        const current = () => !closed && generation === refreshGeneration;
        const started = Date.now();
        refreshing = refreshNow(current).then(
          (phase) => phase === void 0 || !current() ? void 0 : options.record?.({ phase, durationMs: Date.now() - started })
        ).catch((error) => {
          if (!current()) return;
          routes.clear();
          options.record?.({
            phase: "connect-refresh-refused",
            durationMs: Date.now() - started,
            code: error instanceof BotNetworkDeliveryError ? error.code : "connect-unavailable"
          });
        }).finally(() => {
          if (current()) refreshing = void 0;
        });
      }
      await refreshing;
      while (!closed && refreshing !== void 0) await refreshing;
    },
    async send(hostId2, message) {
      const started = Date.now();
      try {
        const route = routes.get(hostId2);
        if (closed || !route) throw new BotNetworkDeliveryError("unable-to-deliver");
        checkKey(hostId2, route.peer.publicKey);
        const fresh = (await options.account.peers()).filter((peer2) => peer2.hostId === hostId2);
        const peer = fresh[0];
        if (closed || fresh.length !== 1 || !peer || peer.id !== route.peer.id || peer.publicKey !== route.peer.publicKey || peer.membership.accountId !== route.peer.membership.accountId || peer.membership.localHostId !== route.peer.membership.localHostId || peer.membership.remoteHostId !== route.peer.membership.remoteHostId) {
          routes.delete(hostId2);
          throw new BotNetworkDeliveryError("network-denied");
        }
        const sender = options.directory().find((bot) => bot.botSlug === message.senderBotSlug);
        if (!sender || !route.contacts.some((bot) => bot.botSlug === message.recipientBotSlug))
          throw new BotNetworkDeliveryError("network-denied");
        const payload = inputSchema2.parse({ kind: "message", sender, message });
        const response = await channel.request(route.peer, payload, true);
        const accepted = z9.object({ accepted: z9.literal(message.id) }).strict().safeParse(response);
        if (!accepted.success) throw new BotNetworkDeliveryError("delivery-unknown");
        options.trustKey?.(hostId2, route.peer.publicKey, route.peer.membership);
        options.record?.({ phase: "connect-send-accepted", durationMs: Date.now() - started });
      } catch (error) {
        options.record?.({
          phase: "connect-send-refused",
          durationMs: Date.now() - started,
          code: error instanceof BotNetworkDeliveryError ? error.code : "connect-unavailable"
        });
        throw error;
      }
    },
    close() {
      closed = true;
      routes.clear();
      verifiedPeers.clear();
      channel.close();
    }
  };
}

// packages/core/src/devices/bot-network-routes.ts
function createBotNetworkRoutes(options = {}) {
  const providers = /* @__PURE__ */ new Set();
  async function refresh() {
    await Promise.all([...providers].map((provider) => provider.refresh?.()));
  }
  function conflictingHosts() {
    const keys = /* @__PURE__ */ new Map();
    const conflicts = /* @__PURE__ */ new Set();
    for (const provider of providers) {
      for (const contact of provider.contacts()) {
        if (contact.hostKey === void 0) continue;
        const prior = keys.get(contact.hostId);
        if (prior !== void 0 && prior !== contact.hostKey) conflicts.add(contact.hostId);
        keys.set(contact.hostId, contact.hostKey);
      }
    }
    return conflicts;
  }
  async function membership(hostId2, checkingWithdrawal = false) {
    if (conflictingHosts().has(hostId2)) return "unavailable";
    const states = await Promise.all(
      [...providers].map(
        (provider) => checkingWithdrawal && provider.probeWithdrawalMembership !== void 0 ? provider.probeWithdrawalMembership(hostId2) : provider.membership?.(hostId2)
      )
    );
    if (states.includes("member")) return "member";
    return states.includes("withdrawn") ? "withdrawn" : "unavailable";
  }
  return {
    async observeWithdrawal(hostId2) {
      if (await membership(hostId2, true) === "withdrawn") await options.withdrawn?.(hostId2);
    },
    attach(provider) {
      providers.add(provider);
      return () => {
        providers.delete(provider);
      };
    },
    refresh,
    membership,
    availability(hostId2, botSlug) {
      if (conflictingHosts().has(hostId2)) return "unavailable";
      const states = [...providers].map((provider) => provider.availability?.(hostId2, botSlug));
      if (states.includes("available")) return "available";
      if (states.includes("bot-unavailable")) return "bot-unavailable";
      return states.includes("withdrawn") ? "withdrawn" : "unavailable";
    },
    contacts() {
      const conflicts = conflictingHosts();
      const contacts = /* @__PURE__ */ new Map();
      for (const provider of providers) {
        for (const contact of provider.contacts()) {
          if (conflicts.has(contact.hostId)) continue;
          const identity3 = JSON.stringify([contact.hostId, contact.botSlug]);
          if (!contacts.has(identity3)) contacts.set(identity3, contact);
        }
      }
      return [...contacts.values()];
    },
    async send(hostId2, message) {
      await refresh();
      if (conflictingHosts().has(hostId2)) throw new BotNetworkDeliveryError("network-denied");
      const provider = [...providers].find(
        (candidate) => candidate.contacts().some(
          (contact) => contact.hostId === hostId2 && contact.botSlug === message.recipientBotSlug
        ) && (candidate.availability?.(hostId2, message.recipientBotSlug) ?? "available") === "available"
      );
      if (provider === void 0) throw new BotNetworkDeliveryError("unable-to-deliver");
      await provider.send(hostId2, message);
    }
  };
}

// packages/core/src/messaging/dsh-im.ts
import { createHash } from "node:crypto";
import { z as z12 } from "zod";

// packages/core/src/messaging/dsh-im-inbound.ts
import { z as z11 } from "zod";

// packages/core/src/messaging/mention-text.ts
function mentionTags(text) {
  const pattern = /<at user_id="([A-Za-z0-9_-]{1,128})">([^<]*)<\/at>/gu;
  return {
    mentions: [...text.matchAll(pattern)].map((match) => ({ id: match[1], name: match[2] })),
    render: (tag) => text.replace(pattern, (_markup, id3, name) => tag({ id: id3, name }))
  };
}

// packages/core/src/kernel/messaging-error.ts
var MessagingError = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
    this.name = "MessagingError";
  }
  code;
};

// packages/core/src/messaging/provider.ts
var MessagingProviderError = class extends Error {
  constructor(code, disposition) {
    super(code);
    this.code = code;
    this.disposition = disposition;
    this.name = "MessagingProviderError";
  }
  code;
  disposition;
};

// packages/core/src/messaging/dsh-im-validation.ts
import { z as z10 } from "zod";
var identifier = z10.string().min(1).max(512);
function providerFailure(error) {
  if (error instanceof MessagingProviderError) return error;
  const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "provider-result-unknown";
  const definite = [
    "unknown-bot",
    "unknown-target",
    "account-changed",
    "account-unverified",
    "target-changed",
    "capability-unavailable",
    "bot-not-connected",
    "bad-request",
    "stale-route",
    "source-not-found",
    "source-unavailable",
    "cancelled",
    "reply-permission-denied",
    "reply-window-expired",
    "reply-limit-exceeded",
    "reply-rate-limited",
    "consumer-unavailable",
    "file-upload-failed",
    "file-provider-rejected",
    "card-provider-rejected",
    "private-context-unavailable",
    "private-context-rejected",
    "send-permission-denied",
    "send-preflight-unavailable",
    "send-rate-limited",
    "target-rejected",
    "reaction-permission-denied",
    "reaction-provider-rejected"
  ].includes(code);
  return new MessagingProviderError(
    definite ? code : "provider-result-unknown",
    definite ? "not-started" : "unknown"
  );
}

// packages/core/src/kernel/messaging-platform-ids.ts
var messagingPlatformIds = ["feishu", "slack", "discord", "weixin", "qq"];
function isMessagingPlatform(value) {
  return typeof value === "string" && messagingPlatformIds.includes(value);
}

// packages/core/src/messaging/platforms/types.ts
function sourceFilesBase(host2, has) {
  return host2.fileVersion === 1 && has("source-file-checked") && has("reply-file-checked");
}
function plainShape(event, has) {
  return !event.contentParts && (event.attachments?.length ?? 0) <= 1 && !event.quote && !(event.voice && !has("source-voice-transcript-checked")) && !event.video;
}
var atMessage = (event) => () => event.messageId;
var isImage = (mediaType) => !!mediaType?.startsWith("image/");

// packages/core/src/messaging/platforms/discord.ts
var discordProfile = {
  id: "discord",
  receiptIdentity: "native",
  receiveScope: (target) => target.kind === "channel" && typeof target.route["channelId"] === "string" ? { kind: "group", conversationId: target.route["channelId"] } : void 0,
  people: {
    namespace: "discord-user-id",
    sender: (event) => /^[0-9]{5,30}$/.test(event.actor.id) && /^[0-9]{5,30}$/.test(event.conversation.id) && event.reply.actorId === event.actor.id && event.reply.conversationId === event.conversation.id && event.reply.messageId === event.messageId,
    groups: true,
    roles: true,
    management: true
  },
  features: { interactions: true, reachableConversations: true, mentionMarkup: true },
  files: {
    readAllowed: () => true,
    replyAllowed: () => true,
    replyPayload: "basic"
  },
  voiceSource: () => false,
  inbound: (host2, has) => ({
    options: sourceFilesBase(host2, has) ? { sourceFiles: true } : {},
    inspect: (event) => ({
      accepted: plainShape(event, has),
      attachmentMessageId: atMessage(event)
    })
  })
};

// packages/core/src/messaging/platforms/feishu.ts
function isLarkVideo(event, images) {
  const video = event.video;
  const items = event.attachments ?? [];
  if (!video || !event.mentionedAccount || !event.reply.parentId || event.reply.parentId === event.messageId || event.contentParts || event.voice || video.playLength !== void 0 || video.reportedSizeBytes !== void 0 || items.length !== (video.posterAttachmentId === void 0 ? 1 : 2))
    return false;
  return items.every(
    (item) => item.messageId !== event.reply.parentId ? false : item.id === video.itemId ? item.mediaType === "video/unknown" : images && item.id === video.posterAttachmentId && item.mediaType === "image/unknown"
  ) && items.some((item) => item.id === video.itemId);
}
function isLarkVoice(event) {
  const voice = event.voice;
  const item = event.attachments?.[0];
  return voice !== void 0 && event.mentionedAccount && !!event.reply.parentId && event.reply.parentId !== event.messageId && !event.contentParts && !event.video && voice.transcript === "unavailable" && voice.encodeType === void 0 && voice.sampleRate === void 0 && voice.bitsPerSample === void 0 && event.attachments?.length === 1 && item !== void 0 && item.id === voice.itemId && item.messageId === event.reply.parentId && item.mediaType === "audio/unknown";
}
var feishuProfile = {
  id: "feishu",
  setup: { platform: "feishu", kind: "credentials" },
  receiptIdentity: "native",
  receiveScope: (target) => {
    const chatId = target.route["chatId"];
    const openId = target.route["openId"];
    if (target.kind === "group" && typeof chatId === "string")
      return { kind: "group", conversationId: chatId };
    if (target.kind === "user" && typeof openId === "string" && /^ou_[A-Za-z0-9]+$/.test(openId) && typeof chatId === "string" && /^oc_[A-Za-z0-9]+$/.test(chatId))
      return { kind: "dm", conversationId: chatId };
    return void 0;
  },
  people: {
    namespace: "lark-app-open-id",
    sender: (event) => /^ou_[A-Za-z0-9]+$/.test(event.actor.id),
    groups: true,
    roles: true,
    management: true
  },
  features: {
    reactions: true,
    cards: true,
    interactions: true,
    reachableConversations: true,
    targetPost: { required: [] }
  },
  files: {
    readAllowed: (has, attachment) => attachment.mediaType !== "video/unknown" || has("source-video-checked"),
    replyAllowed: () => true,
    replyPayload: "basic"
  },
  voiceSource: (event) => event.attachments?.length === 1,
  inbound: (host2, has) => {
    const images = host2.fileVersion === 1 && has("source-image-checked");
    const files = sourceFilesBase(host2, has);
    const videos = files && has("source-video-checked");
    const voices = files && has("source-voice-audio-checked");
    return {
      options: {
        ...files ? { sourceFiles: true } : {},
        ...images ? { sourceImages: true } : {},
        ...voices ? { sourceVoiceAudio: true } : {},
        ...videos ? { sourceVideos: true } : {}
      },
      inspect: (event) => {
        const video = videos && isLarkVideo(event, images);
        const voice = voices && isLarkVoice(event);
        const allImages = !!event.attachments?.every((item) => isImage(item.mediaType));
        const several = !!event.contentParts || (event.attachments?.length ?? 0) > 1 || !!event.attachments?.some((item) => isImage(item.mediaType));
        return {
          accepted: !(several && !video && (!has("source-image-checked") || !allImages)) && !event.quote && !(event.voice && !voice) && !(event.video && !video),
          attachmentMessageId: (item) => video || !isImage(item.mediaType) ? event.reply.parentId : event.messageId
        };
      }
    };
  }
};

// packages/core/src/messaging/platforms/qq.ts
var qqProfile = {
  id: "qq",
  receiptIdentity: "native",
  receiveScope: (target) => target.kind === "group" && typeof target.route["groupOpenId"] === "string" ? { kind: "group", conversationId: target.route["groupOpenId"] } : void 0,
  features: {
    postSupportFlag: true,
    targetPost: {
      required: ["proactive-text-checked", "proactive-fence-checked"]
    }
  },
  sendRequires: ["proactive-text-checked"],
  checkedSendFallback: (host2, has) => host2.replyContextVersion === 1 && host2.replyReceiptVersion === 1 && host2.replyFenceVersion === 1 && typeof host2.consumeInbound === "function" && typeof host2.qualifyReplyChecked === "function" && typeof host2.replyChecked === "function" && [
    "exclusive-text-consumer",
    "reply-text-checked",
    "reply-context-checked",
    "reply-receipt-checked",
    "reply-fence-checked"
  ].every(has),
  files: {
    readAllowed: (has, attachment) => isImage(attachment.mediaType) || (attachment.mediaType === "audio/unknown" ? has("source-voice-audio-checked") : has("source-generic-file-checked") && has("reply-file-fence-checked")),
    replyAllowed: (has, file) => isImage(file.mediaType) ? has("reply-image-fence-checked") : has("reply-file-fence-checked"),
    replyPayload: "full",
    requireReceipt: true
  },
  voiceSource: () => true,
  inbound: (host2, has) => {
    const files = host2.fileVersion === 1;
    const images = files && has("source-image-checked") && has("reply-image-fence-checked");
    const generic = sourceFilesBase(host2, has) && has("source-generic-file-checked") && has("reply-file-fence-checked");
    const direct = has("direct-message-consumer");
    return {
      options: {
        ...direct ? { directMessages: true } : {},
        ...generic ? { sourceFiles: true } : {},
        ...images ? { sourceImages: true } : {},
        ...has("source-voice-transcript-checked") ? { sourceVoiceTranscripts: true } : {},
        ...files && has("source-voice-audio-checked") ? { sourceVoiceAudio: true } : {}
      },
      inspect: (event) => {
        const attachments = event.attachments?.every(
          (item) => isImage(item.mediaType) ? images : event.voice && item.mediaType === "audio/unknown" ? files && has("source-voice-audio-checked") : generic && item.mediaType === "application/octet-stream"
        ) === true;
        const count = event.attachments?.length ?? 0;
        return {
          accepted: (event.conversation.kind === "group" || direct && event.conversation.kind === "dm") && event.reply.threadId === void 0 && event.reply.rootId === void 0 && event.reply.parentId === void 0 && !(count > 0 && !attachments) && !((event.contentParts || count > 1) && !attachments) && !event.quote && !(event.voice && !has("source-voice-transcript-checked")) && !event.video,
          attachmentMessageId: atMessage(event)
        };
      }
    };
  }
};

// packages/core/src/messaging/platforms/slack.ts
var slackProfile = {
  id: "slack",
  receiptIdentity: "native",
  receiveScope: (target) => target.kind === "conversation" && typeof target.route["channelId"] === "string" ? { kind: "group", conversationId: target.route["channelId"] } : void 0,
  people: {
    namespace: "slack-workspace-user-id",
    sender: (event) => /^[UW][A-Z0-9]+$/.test(event.actor.id) && (event.conversation.kind === "dm" ? /^D[A-Z0-9]+$/.test(event.conversation.id) : /^[CG][A-Z0-9]+$/.test(event.conversation.id)) && event.reply.actorId === event.actor.id && event.reply.conversationId === event.conversation.id && event.reply.messageId === event.messageId,
    groups: true,
    roles: true,
    management: true
  },
  features: {
    interactions: true,
    reactions: true,
    reachableConversations: true,
    targetPost: { required: [] },
    mentionMarkup: true
  },
  files: {
    readAllowed: () => true,
    replyAllowed: () => true,
    replyPayload: "basic"
  },
  voiceSource: () => false,
  inbound: (host2, has) => ({
    options: sourceFilesBase(host2, has) ? { sourceFiles: true } : {},
    inspect: (event) => ({
      accepted: plainShape(event, has),
      attachmentMessageId: atMessage(event)
    })
  })
};

// packages/core/src/messaging/platforms/weixin.ts
var weixinProfile = {
  id: "weixin",
  setup: { platform: "weixin", kind: "qr" },
  receiptIdentity: "client-acknowledgement",
  receiveScope: (target) => target.kind === "user" && typeof target.route["toUserId"] === "string" ? { kind: "dm", conversationId: target.route["toUserId"] } : void 0,
  features: {
    postSupportFlag: true,
    typing: true,
    targetPost: {
      required: ["proactive-text-checked", "proactive-fence-checked"]
    }
  },
  files: {
    readAllowed: () => true,
    replyAllowed: (has, file) => has("reply-file-fence-checked") && (!isImage(file.mediaType) || has("reply-image-fence-checked")) && (!file.mediaType?.startsWith("video/") || has("reply-video-fence-checked")),
    replyPayload: "full"
  },
  voiceSource: () => true,
  inbound: (host2, has) => {
    const files = host2.fileVersion === 1;
    const videos = files && has("source-video-checked") && has("reply-video-fence-checked");
    return {
      options: {
        ...files && has("source-image-checked") && has("reply-image-fence-checked") ? { sourceImages: true } : {},
        ...sourceFilesBase(host2, has) && has("reply-file-fence-checked") ? { sourceFiles: true } : {},
        ...has("source-quote-checked") ? { sourceQuotes: true } : {},
        ...has("source-voice-transcript-checked") ? { sourceVoiceTranscripts: true } : {},
        ...files && has("source-voice-audio-checked") ? { sourceVoiceAudio: true } : {},
        ...videos ? { sourceVideos: true } : {}
      },
      inspect: (event) => ({
        accepted: !event.contentParts && (event.attachments?.length ?? 0) <= 1 && !(event.quote && !has("source-quote-checked")) && !(event.voice && !has("source-voice-transcript-checked")) && event.video?.durationMs === void 0 && event.video?.posterAttachmentId === void 0 && !(event.video && (!has("source-video-checked") || !has("reply-video-fence-checked") || event.attachments?.length !== 1 || event.attachments[0]?.mediaType !== "video/unknown")),
        attachmentMessageId: atMessage(event)
      })
    };
  }
};

// packages/core/src/messaging/platforms/index.ts
var profiles = {
  feishu: feishuProfile,
  slack: slackProfile,
  discord: discordProfile,
  weixin: weixinProfile,
  qq: qqProfile
};
function messagingPlatform(id3) {
  return profiles[id3];
}

// packages/core/src/messaging/dsh-im-inbound.ts
var inboundSchema = z11.object({
  version: z11.literal(1),
  channel: z11.enum(messagingPlatformIds),
  botId: identifier,
  fingerprint: z11.string().regex(/^[a-f0-9]{64}$/),
  eventId: identifier,
  messageId: identifier,
  actor: z11.object({ kind: z11.enum(["user", "bot"]), id: identifier, name: identifier.optional() }).strict().transform(({ name, ...actor }) => ({ ...actor, ...name === void 0 ? {} : { name } })),
  conversation: z11.object({ kind: z11.enum(["group", "dm"]), id: identifier, name: identifier.optional() }).strict().transform(({ name, ...conversation }) => ({
    ...conversation,
    ...name === void 0 ? {} : { name }
  })),
  mentions: z11.array(
    z11.object({ id: identifier, key: identifier, name: identifier.optional() }).strict().transform(({ name, ...mention }) => ({
      ...mention,
      ...name === void 0 ? {} : { name }
    }))
  ).max(100),
  mentionedAccount: z11.boolean(),
  attachments: z11.array(
    z11.object({
      id: z11.string().regex(/^[a-f0-9]{64}$/),
      messageId: identifier,
      resourceKey: identifier,
      name: identifier,
      sizeBytes: z11.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      mediaType: z11.string().regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/).max(127).optional()
    }).strict()
  ).max(32).optional(),
  contentParts: z11.array(
    z11.discriminatedUnion("kind", [
      z11.object({ kind: z11.literal("text"), text: z11.string().max(16e3) }).strict(),
      z11.object({ kind: z11.literal("attachment"), id: z11.string().regex(/^[a-f0-9]{64}$/) }).strict()
    ])
  ).max(256).optional(),
  voice: z11.object({
    transcript: z11.enum(["platform", "unavailable"]),
    itemId: identifier.optional(),
    durationMs: z11.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    encodeType: z11.number().int().nonnegative().max(1e6).optional(),
    sampleRate: z11.number().int().nonnegative().max(1e6).optional(),
    bitsPerSample: z11.number().int().nonnegative().max(1e6).optional()
  }).strict().optional(),
  video: z11.object({
    itemId: identifier.optional(),
    reportedSizeBytes: z11.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    playLength: z11.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    durationMs: z11.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    posterAttachmentId: z11.string().regex(/^[a-f0-9]{64}$/).optional()
  }).strict().optional(),
  quote: z11.object({
    serverMessageId: identifier.optional(),
    itemId: identifier.optional(),
    text: z11.string().max(16e3).optional(),
    summary: z11.string().max(16e3).optional(),
    attachmentKind: z11.enum(["image", "audio", "file", "video"]).optional(),
    partial: z11.object({
      start: z11.string().max(16e3),
      end: z11.string().max(16e3),
      startIndex: z11.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      endIndex: z11.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      digest: z11.string().max(128)
    }).strict().refine((partial) => partial.endIndex >= partial.startIndex).optional()
  }).strict().optional(),
  at: z11.iso.datetime(),
  text: z11.string().min(1).max(16e3),
  reply: z11.object({
    messageId: identifier,
    conversationId: identifier,
    actorId: identifier,
    threadId: identifier.optional(),
    rootId: identifier.optional(),
    parentId: identifier.optional()
  }).strict(),
  replay: z11.object({
    kind: z11.literal("provider-redelivery"),
    resumeCursor: z11.literal(false),
    gapPossible: z11.literal(true)
  }).strict()
}).strict().refine(
  (event) => !event.voice || isMessagingPlatform(event.channel) && messagingPlatform(event.channel).voiceSource(event) && (!event.attachments?.length || event.attachments.length === 1 && event.attachments[0]?.mediaType?.startsWith("audio/")),
  {
    message: "Invalid voice source"
  }
).refine(
  (event) => event.actor.kind === "user" || event.conversation.kind === "group" && event.mentionedAccount,
  { message: "Bot senders are accepted only when they mention this account in a group" }
);
function dshImInbound(host2, profile, rememberRuleCapability) {
  const platform = profile.id;
  return {
    ...typeof host2.consumeInbound === "function" && typeof host2.replyChecked === "function" ? {
      async consume(input) {
        input.signal.throwIfAborted();
        let abort = () => {
        };
        const cancelled = new Promise((_resolve, reject) => {
          abort = () => reject(
            input.signal.reason instanceof Error ? input.signal.reason : new Error("IM consume cancelled", { cause: input.signal.reason })
          );
          input.signal.addEventListener("abort", abort, { once: true });
        });
        let info;
        try {
          info = await Promise.race([host2.describeBot(input.accountRef), cancelled]);
          input.signal.throwIfAborted();
        } finally {
          input.signal.removeEventListener("abort", abort);
        }
        rememberRuleCapability(input.accountRef, info);
        if (info.account.fingerprint !== input.fingerprint || !info.capabilities.includes("exclusive-text-consumer") || !info.capabilities.includes("reply-text-checked"))
          throw new MessagingError("provider-incompatible");
        const policy = profile.inbound(
          host2,
          (capability) => info.capabilities.includes(capability)
        );
        return host2.consumeInbound(input.accountRef, {
          expectedFingerprint: input.fingerprint,
          signal: input.signal,
          ...info.capabilities.includes("ordinary-text-consumer") ? { ordinaryText: true } : {},
          ...policy.options,
          ...profile.features.cards && host2.approvalCardVersion === 1 && info.capabilities.includes("approval-action-consumer") && input.onAction ? {
            onAction: async (raw, context) => {
              const event = (typeof raw === "object" && raw !== null && "kind" in raw && raw.kind === "approval-rule" ? z11.object({
                kind: z11.literal("approval-rule"),
                version: z11.literal(1),
                channel: z11.literal("feishu"),
                botId: identifier,
                fingerprint: z11.string().regex(/^[a-f0-9]{64}$/),
                actorId: identifier,
                conversationId: identifier,
                messageId: identifier,
                requestId: z11.string().uuid(),
                action: z11.enum([
                  "preview-exact",
                  "confirm-exact",
                  "preview-all-opaque",
                  "confirm-all-opaque",
                  "cancel-rule"
                ]),
                confirmationId: z11.string().uuid().optional()
              }).strict() : typeof raw === "object" && raw !== null && "kind" in raw && raw.kind === "pairing" ? z11.object({
                kind: z11.literal("pairing"),
                version: z11.literal(1),
                channel: z11.literal("feishu"),
                botId: identifier,
                fingerprint: z11.string().regex(/^[a-f0-9]{64}$/),
                actorId: identifier,
                conversationId: identifier,
                messageId: identifier,
                requestId: z11.string().uuid(),
                action: z11.enum([
                  "select-role",
                  "approve-pairing",
                  "reject-pairing",
                  "next-roles",
                  "previous-roles"
                ]),
                roleId: z11.string().uuid().optional()
              }).strict() : z11.object({
                version: z11.literal(1),
                channel: z11.literal("feishu"),
                botId: identifier,
                fingerprint: z11.string().regex(/^[a-f0-9]{64}$/),
                actorId: identifier,
                conversationId: identifier,
                messageId: identifier,
                requestId: z11.string().uuid(),
                action: z11.enum(["allowed-once", "rejected", "answer"]),
                values: z11.array(
                  z11.object({
                    selected: z11.array(z11.number().int().min(0).max(99)).max(100),
                    custom: z11.string().min(1).max(2e3).optional()
                  }).strict()
                ).min(1).max(3).optional()
              }).strict()).parse(raw);
              context.signal.throwIfAborted();
              if ("kind" in event && event.kind === "approval-rule" && (![1, 2].includes(host2.approvalRuleCardVersion ?? 0) || !info.capabilities.includes("approval-rule-card-checked") || ["preview-all-opaque", "confirm-all-opaque"].includes(event.action) && (host2.approvalRuleCardVersion !== 2 || !info.capabilities.includes(
                "approval-rule-all-opaque-card-checked"
              ))))
                throw new MessagingError("capability-unavailable");
              if (event.botId !== input.accountRef || event.fingerprint !== input.fingerprint)
                throw new MessagingError("untrusted-source");
              if ("values" in event || event.action === "answer") {
                const { values } = event;
                if (event.action !== "answer" || !values || host2.questionCardVersion !== 1 || !info.capabilities.includes("question-action-consumer"))
                  throw new MessagingError("untrusted-source");
                return input.onAction(
                  {
                    ...event,
                    values: values.map(({ selected, custom }) => ({
                      selected,
                      ...custom === void 0 ? {} : { custom }
                    }))
                  },
                  context.signal
                );
              }
              return input.onAction(event, context.signal);
            }
          } : {},
          ...host2.echoVersion === 1 && info.capabilities.includes("own-text-echo") && input.onEcho ? {
            onEcho: async (raw, context) => {
              const event = z11.object({
                version: z11.literal(1),
                botId: z11.string().min(1).max(512),
                fingerprint: z11.string().regex(/^[a-f0-9]{64}$/),
                eventId: z11.string().min(1).max(512),
                messageId: z11.string().min(1).max(512),
                conversationId: z11.string().min(1).max(512),
                text: z11.string().min(1).max(16e3),
                at: z11.iso.datetime()
              }).parse(raw);
              context.signal.throwIfAborted();
              if (event.botId !== input.accountRef || event.fingerprint !== input.fingerprint)
                throw new MessagingError("untrusted-source");
              return input.onEcho(event, context.signal);
            }
          } : {},
          onEvent: async (raw, context) => {
            const parsed = inboundSchema.parse(raw);
            const shape = policy.inspect(parsed);
            if (parsed.channel !== platform || !shape.accepted || new Set(parsed.attachments?.map((item) => item.id)).size !== (parsed.attachments?.length ?? 0) || parsed.contentParts?.some(
              (part) => part.kind === "attachment" && !parsed.attachments?.some((item) => item.id === part.id)
            ) || parsed.voice && parsed.attachments?.length && !info.capabilities.includes("source-voice-audio-checked"))
              throw new MessagingError("untrusted-source");
            if (parsed.contentParts && (parsed.contentParts.filter((part) => part.kind === "text").reduce((length, part) => length + part.text.length, 0) > 16e3 || parsed.attachments?.some(
              (item) => !parsed.contentParts.some(
                (part) => part.kind === "attachment" && part.id === item.id
              )
            )))
              throw new MessagingError("untrusted-source");
            const { threadId, rootId, parentId, ...required } = parsed.reply;
            const { attachments, voice, video, quote, contentParts, ...base } = parsed;
            const event = {
              ...base,
              ...contentParts ? { contentParts } : {},
              ...quote === void 0 ? {} : {
                quote: Object.fromEntries(
                  Object.entries(quote).filter(([, value]) => value !== void 0)
                )
              },
              ...voice === void 0 ? {} : {
                voice: {
                  transcript: voice.transcript,
                  ...voice.encodeType === void 0 ? {} : { encodeType: voice.encodeType },
                  ...voice.sampleRate === void 0 ? {} : { sampleRate: voice.sampleRate },
                  ...voice.bitsPerSample === void 0 ? {} : { bitsPerSample: voice.bitsPerSample },
                  ...voice.itemId === void 0 ? {} : { itemId: voice.itemId },
                  ...voice.durationMs === void 0 ? {} : { durationMs: voice.durationMs }
                }
              },
              ...video === void 0 ? {} : {
                video: Object.fromEntries(
                  Object.entries(video).filter(([, value]) => value !== void 0)
                )
              },
              ...attachments === void 0 ? {} : {
                attachments: attachments.map(({ sizeBytes, mediaType, ...file }) => ({
                  ...file,
                  ...sizeBytes === void 0 ? {} : { sizeBytes },
                  ...mediaType === void 0 ? {} : { mediaType }
                }))
              },
              reply: {
                ...required,
                ...threadId === void 0 ? {} : { threadId },
                ...rootId === void 0 ? {} : { rootId },
                ...parentId === void 0 ? {} : { parentId }
              }
            };
            context.signal.throwIfAborted();
            if (event.botId !== input.accountRef || event.fingerprint !== input.fingerprint || event.reply.messageId !== event.messageId || event.reply.conversationId !== event.conversation.id || event.reply.actorId !== event.actor.id || event.attachments?.some(
              (item) => item.messageId !== shape.attachmentMessageId(item)
            ))
              throw new MessagingError("untrusted-source");
            return input.onEvent(event, context.signal);
          }
        }).catch((error) => {
          const code = error !== null && typeof error === "object" && "code" in error ? error.code : void 0;
          if (code === "provider-unavailable" || code === "bot-not-connected")
            throw new MessagingError("provider-unavailable");
          throw error;
        });
      },
      async reply(input) {
        try {
          const tags = profile.features.mentionMarkup ? mentionTags(input.text) : { mentions: [], render: () => input.text };
          const capabilities = tags.mentions.length > 0 || input.standalone ? (await host2.describeBot(input.accountRef).catch((error) => {
            throw new MessagingProviderError(
              providerFailure(error).code,
              "not-started"
            );
          })).capabilities : [];
          const checkedMentions = tags.mentions.length > 0 && capabilities.includes("reply-mention-checked");
          const standalone = input.standalone === true && capabilities.includes("reply-standalone-checked");
          const text = tags.mentions.length === 0 ? input.text : tags.render(
            (mention) => checkedMentions ? `<@${mention.id}>` : `@${mention.name || mention.id}`
          );
          const result = await host2.replyChecked(input.accountRef, input.route, text, {
            expectedFingerprint: input.fingerprint,
            signal: input.signal,
            ...checkedMentions ? { mentionUserIds: [...new Set(tags.mentions.map((mention) => mention.id))] } : {},
            ...standalone ? { standalone: true } : {},
            ...host2.replyReceiptVersion === 1 ? { receipt: true } : {},
            ...host2.replyFenceVersion === 1 && input.beforeSend ? { beforeSend: input.beforeSend } : {}
          });
          if (result.sent !== true)
            throw new MessagingProviderError("provider-result-unknown", "unknown");
          if (host2.replyReceiptVersion === 1) {
            const receipt = z11.object({
              version: z11.literal(1),
              messageId: identifier,
              conversationId: identifier,
              identityKind: z11.literal("client-acknowledgement").optional()
            }).strict().safeParse(result.receipt);
            if (!receipt.success || receipt.data.conversationId !== input.route.conversationId || (profile.receiptIdentity === "client-acknowledgement" ? receipt.data.identityKind !== "client-acknowledgement" : receipt.data.identityKind !== void 0))
              throw new MessagingProviderError("provider-result-unknown", "unknown");
            return {
              accepted: true,
              receipt: {
                version: 1,
                messageId: receipt.data.messageId,
                conversationId: receipt.data.conversationId,
                ...receipt.data.identityKind ? { identityKind: receipt.data.identityKind } : {}
              }
            };
          }
          return { accepted: true };
        } catch (error) {
          throw providerFailure(error);
        }
      }
    } : {},
    ...typeof host2.historyChecked === "function" ? {
      async history(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingError("rebind-required");
        if (!info.capabilities.includes("history-text-checked") || input.query.scope === "thread" && !info.capabilities.includes("thread-history-text-checked"))
          throw new MessagingError("history-capability-unavailable");
        let raw;
        try {
          raw = await host2.historyChecked(input.accountRef, input.route, input.query, {
            expectedFingerprint: input.fingerprint,
            signal: input.signal
          });
        } catch (error) {
          const code = error !== null && typeof error === "object" && "code" in error ? error.code : void 0;
          throw new MessagingError(
            typeof code === "string" && [
              "history-permission-denied",
              "history-unavailable",
              "thread-unavailable",
              "stale-route",
              "account-changed",
              "capability-unavailable",
              "cancelled"
            ].includes(code) ? code : "history-unavailable"
          );
        }
        input.signal.throwIfAborted();
        const parsed = z11.object({
          version: z11.literal(1),
          scope: z11.enum(["group", "nearby", "thread"]),
          events: z11.array(inboundSchema).max(20),
          omitted: z11.number().int().min(0).max(20),
          hasMore: z11.boolean(),
          nextCursor: z11.string().min(1).max(4096).optional(),
          window: z11.object({ start: z11.number().int(), end: z11.number().int() }).strict().optional(),
          coverage: z11.literal("provider-visible-human-text")
        }).strict().parse(raw);
        if (parsed.scope !== input.query.scope || parsed.events.length + parsed.omitted > input.query.limit || parsed.hasMore !== (parsed.nextCursor !== void 0))
          throw new MessagingError("untrusted-source");
        for (const event of parsed.events) {
          if (event.channel !== platform || event.botId !== input.accountRef || event.fingerprint !== input.fingerprint || event.conversation.kind !== "group" || event.conversation.id !== input.route.conversationId || event.reply.conversationId !== event.conversation.id || event.reply.messageId !== event.messageId || event.reply.actorId !== event.actor.id || input.query.scope === "thread" && event.reply.threadId !== input.route.threadId)
            throw new MessagingError("untrusted-source");
        }
        return parsed;
      }
    } : {}
  };
}

// packages/core/src/messaging/interactions/lark-presenter.ts
function createLarkPresenter({
  host: host2,
  cards,
  rememberRuleCapability,
  supportsAllOpaqueRule
}) {
  return {
    ...cards && host2.approvalCardVersion === 1 && typeof host2.approvalCardChecked === "function" ? {
      async approvalCard(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        rememberRuleCapability(input.accountRef, info);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingError("rebind-required");
        if (!info.connected || input.card.kind !== "pairing" && (input.card.rules || input.card.ruleConfirmation) && (![1, 2].includes(host2.approvalRuleCardVersion ?? 0) || !info.capabilities.includes("approval-rule-card-checked")) || input.card.kind !== "pairing" && (input.card.rules?.some((kind) => kind === "all-opaque") || input.card.ruleConfirmation?.kind === "all-opaque") && (host2.approvalRuleCardVersion !== 2 || !info.capabilities.includes("approval-rule-all-opaque-card-checked")) || input.card.kind === "pairing" && (host2.pairingCardVersion !== 1 || !info.capabilities.includes("pairing-card-checked")) || ![
          "approval-card-checked",
          "approval-card-update-checked",
          "approval-action-consumer"
        ].every((cap) => info.capabilities.includes(cap)))
          throw new MessagingProviderError("capability-unavailable", "not-started");
        try {
          const result = await host2.approvalCardChecked(
            input.accountRef,
            input.route,
            input.card,
            {
              expectedFingerprint: input.fingerprint,
              signal: input.signal,
              beforeSend: input.beforeSend,
              ...input.update ? { update: true } : {}
            }
          );
          if (input.update) {
            if (result.updated !== true)
              throw new MessagingProviderError("provider-result-unknown", "unknown");
            return { updated: true };
          }
          if (result.sent !== true || result.receipt?.version !== 1 || !result.receipt.messageId || result.receipt.conversationId !== input.route.conversationId)
            throw new MessagingProviderError("provider-result-unknown", "unknown");
          return { sent: true, receipt: result.receipt };
        } catch (error) {
          throw providerFailure(error);
        }
      },
      approvalRuleCardSupported: [1, 2].includes(host2.approvalRuleCardVersion ?? 0),
      approvalRuleAllOpaqueCardSupported: (ref, fingerprint) => host2.approvalRuleCardVersion === 2 && supportsAllOpaqueRule(ref, fingerprint)
    } : {},
    ...cards && host2.questionCardVersion === 1 && typeof host2.questionCardChecked === "function" ? {
      async questionCard(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingError("rebind-required");
        if (!info.connected || ![
          "question-card-checked",
          "question-card-update-checked",
          "question-action-consumer"
        ].every((cap) => info.capabilities.includes(cap)))
          throw new MessagingProviderError("capability-unavailable", "not-started");
        try {
          const result = await host2.questionCardChecked(
            input.accountRef,
            input.route,
            input.card,
            {
              expectedFingerprint: input.fingerprint,
              signal: input.signal,
              beforeSend: input.beforeSend,
              ...input.update ? { update: true } : {}
            }
          );
          if (input.update) {
            if (result.updated !== true)
              throw new MessagingProviderError("provider-result-unknown", "unknown");
            return { updated: true };
          }
          if (result.sent !== true || result.receipt?.version !== 1 || !result.receipt.messageId || result.receipt.conversationId !== input.route.conversationId)
            throw new MessagingProviderError("provider-result-unknown", "unknown");
          return { sent: true, receipt: result.receipt };
        } catch (error) {
          throw providerFailure(error);
        }
      }
    } : {}
  };
}

// packages/core/src/messaging/dsh-im.ts
function targetDigest(target) {
  return createHash("sha256").update(
    JSON.stringify({
      kind: target.kind,
      route: Object.fromEntries(
        Object.entries(target.route).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      )
    })
  ).digest("hex");
}
function createDshImProvider(value, platform = "feishu") {
  if (value === null || typeof value !== "object") return void 0;
  const service = value;
  if (service.contractVersion !== 1 || typeof service.describeBot !== "function" || typeof service.sendChecked !== "function" || typeof service.listBots !== "function" || typeof service.listTargets !== "function")
    return void 0;
  const host2 = service;
  const profile = messagingPlatform(platform);
  const { features, files } = profile;
  const client = profile.receiptIdentity === "client-acknowledgement";
  const allOpaqueAccounts = /* @__PURE__ */ new Map();
  const rememberRuleCapability = (ref, info) => {
    if (features.cards && info.version === 1 && info.botId === ref && info.channel === platform && host2.approvalRuleCardVersion === 2 && info.connected && info.capabilities.includes("approval-rule-card-checked") && info.capabilities.includes("approval-rule-all-opaque-card-checked"))
      allOpaqueAccounts.set(ref, info.account.fingerprint);
    else allOpaqueAccounts.delete(ref);
  };
  const describe = async (ref, onDisconnected) => {
    let info;
    try {
      info = await host2.describeBot(ref);
    } catch (error) {
      const code = error !== null && typeof error === "object" && "code" in error ? error.code : void 0;
      if (code === "bot-not-connected" || code === "account-unverified") onDisconnected?.();
      throw new MessagingError(
        code === "account-changed" ? "rebind-required" : "provider-unavailable"
      );
    }
    if (info.version !== 1 || info.botId !== ref || info.channel !== platform || !/^[a-f0-9]{64}$/.test(info.account?.fingerprint ?? ""))
      throw new MessagingError("provider-incompatible");
    rememberRuleCapability(ref, info);
    const has = (capability) => info.capabilities.includes(capability);
    return {
      ref,
      platform: info.channel,
      name: info.account.name ?? ref,
      fingerprint: info.account.fingerprint,
      ...info.channel === "slack" && typeof info.account.teamId === "string" && /^T[A-Z0-9]{4,30}$/u.test(info.account.teamId) ? { contactWorkspaceId: info.account.teamId } : {},
      connected: info.connected,
      ...typeof host2.consumeInbound !== "function" || typeof host2.replyChecked !== "function" || !has("exclusive-text-consumer") || !has("reply-text-checked") ? { reuseUnsupported: true } : {},
      ...features.postSupportFlag ? {
        postSupported: host2.receiptVersion === 1 && [
          "proactive-text-checked",
          "proactive-receipt-checked",
          "proactive-fence-checked"
        ].every(has)
      } : {},
      ...features.reactions ? {
        reactionSupported: host2.reactionVersion === 1 && typeof host2.reactionChecked === "function" && has("reaction-write-checked")
      } : {},
      ...features.typing && host2.typingVersion === 1 && typeof host2.beginTypingChecked === "function" && has("typing-lifecycle-checked") ? { typingSupported: true } : {},
      ...has("proactive-text-checked") || profile.checkedSendFallback?.(host2, has) ? {} : { unsupported: "checked-send" }
    };
  };
  const account = async (ref) => {
    const value2 = await describe(ref);
    if (value2.unsupported) throw new MessagingError("provider-incompatible");
    return value2;
  };
  const targets = async (ref) => (await host2.listTargets(ref)).map((target) => {
    const receiveScope = profile.receiveScope(target);
    return {
      ref: target.targetId,
      name: target.name ?? target.targetId,
      digest: targetDigest(target),
      ...receiveScope === void 0 ? {} : { receiveScope }
    };
  });
  const inventory = async () => {
    const bots = (await host2.listBots()).filter((bot) => bot.channel === platform);
    const reconnectOnly = [];
    const result = await Promise.allSettled(
      bots.map(
        ({ botId }) => describe(botId, () => {
          if (typeof host2.consumeInbound === "function" && typeof host2.replyChecked === "function")
            reconnectOnly.push(botId);
        })
      )
    );
    return {
      accounts: result.flatMap((item) => item.status === "fulfilled" ? [item.value] : []),
      reconnectOnly
    };
  };
  return {
    id: `dsh-im/${platform}`,
    ...host2.setupVersion === 1 && typeof host2.describeSetup === "function" && profile.setup ? {
      async setup() {
        const raw = await host2.describeSetup(platform);
        if (!raw || typeof raw !== "object") return void 0;
        const descriptor = raw;
        if (descriptor["version"] !== 1 || descriptor["channel"] !== platform || descriptor["endpoint"] !== "dsh-im/app-setup" || descriptor["kind"] !== profile.setup.kind)
          return void 0;
        return {
          version: 1,
          endpoint: "dsh-im/app-setup",
          ...profile.setup
        };
      }
    } : {},
    async accounts() {
      return (await inventory()).accounts;
    },
    accountInventory: inventory,
    targets,
    ...features.reactions && host2.reactionVersion === 1 && typeof host2.reactionChecked === "function" ? {
      async react(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingProviderError("account-changed", "not-started");
        if (!info.connected || !info.capabilities.includes("reaction-write-checked"))
          throw new MessagingProviderError("capability-unavailable", "not-started");
        try {
          const result = await host2.reactionChecked(
            input.accountRef,
            input.route,
            input.reaction,
            {
              expectedFingerprint: input.fingerprint,
              signal: input.signal,
              beforeSend: input.beforeSend
            }
          );
          if (result?.accepted !== true)
            throw new MessagingProviderError("provider-result-unknown", "unknown");
          return { accepted: true };
        } catch (error) {
          throw providerFailure(error);
        }
      }
    } : {},
    ...features.typing && host2.typingVersion === 1 && typeof host2.beginTypingChecked === "function" ? {
      async beginTyping(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingError("rebind-required");
        if (!info.connected || !info.capabilities.includes("typing-lifecycle-checked"))
          throw new MessagingError("capability-unavailable");
        try {
          const result = await host2.beginTypingChecked(input.accountRef, input.route, {
            expectedFingerprint: input.fingerprint,
            signal: input.signal,
            beforeSend: input.beforeSend,
            onState(state) {
              const parsed = z12.object({
                phase: z12.enum(["idle", "requesting", "accepted", "cleanup-unconfirmed"]),
                reason: z12.enum([
                  "completed",
                  "cancelled",
                  "disposed",
                  "maximum-duration",
                  "renewal-refused",
                  "typing-unavailable"
                ]).optional()
              }).safeParse(state);
              if (parsed.success)
                input.onState({
                  phase: parsed.data.phase,
                  ...parsed.data.reason ? { reason: parsed.data.reason } : {}
                });
            }
          });
          if (result?.accepted !== true || typeof result.stop !== "function")
            throw new MessagingError("provider-incompatible");
          return result;
        } catch (error) {
          throw new MessagingError(
            error instanceof MessagingError ? error.code : input.signal.aborted ? "cancelled" : "typing-unavailable"
          );
        }
      }
    } : {},
    inspectAccount: account,
    async inspect(accountRef, targetRef, checkedAccount) {
      const current = checkedAccount ?? await account(accountRef);
      const target = (await targets(accountRef)).find((item) => item.ref === targetRef);
      if (target === void 0) throw new MessagingError("provider-unavailable");
      return { account: current, target };
    },
    ...createLarkPresenter({
      host: host2,
      cards: features.cards,
      rememberRuleCapability,
      supportsAllOpaqueRule: (ref, fingerprint) => allOpaqueAccounts.get(ref) === fingerprint
    }),
    ...host2.replyContextVersion === 1 && host2.replyReceiptVersion === 1 && host2.replyFenceVersion === 1 && typeof host2.qualifyReplyChecked === "function" ? {
      async qualifyReply(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingError("rebind-required");
        if (!info.connected || !["reply-context-checked", "reply-receipt-checked", "reply-fence-checked"].every(
          (capability) => info.capabilities.includes(capability)
        ))
          throw new MessagingError("capability-unavailable");
        let raw;
        try {
          raw = await host2.qualifyReplyChecked(input.accountRef, input.route, {
            expectedFingerprint: input.fingerprint,
            signal: input.signal
          });
        } catch (error) {
          const code = error !== null && typeof error === "object" && "code" in error ? error.code : void 0;
          throw new MessagingError(
            typeof code === "string" && [
              "reply-permission-denied",
              "reply-window-expired",
              "reply-limit-exceeded",
              "reply-rate-limited",
              "source-not-found",
              "source-unavailable",
              "stale-route",
              "account-changed",
              "capability-unavailable",
              "cancelled"
            ].includes(code) ? code : "source-unavailable"
          );
        }
        input.signal.throwIfAborted();
        const route = z12.object({
          messageId: identifier,
          conversationId: identifier,
          actorId: identifier,
          threadId: identifier.optional(),
          rootId: identifier.optional(),
          parentId: identifier.optional()
        }).strict().parse(raw);
        if (route.messageId !== input.route.messageId || route.conversationId !== input.route.conversationId || route.threadId !== input.route.threadId || route.rootId !== input.route.rootId || route.parentId !== input.route.parentId)
          throw new MessagingError("stale-route");
        return {
          messageId: route.messageId,
          conversationId: route.conversationId,
          actorId: route.actorId,
          ...route.threadId === void 0 ? {} : { threadId: route.threadId },
          ...route.rootId === void 0 ? {} : { rootId: route.rootId },
          ...route.parentId === void 0 ? {} : { parentId: route.parentId }
        };
      }
    } : {},
    ...dshImInbound(host2, profile, rememberRuleCapability),
    ...host2.fileVersion === 1 && typeof host2.readSourceFile === "function" && typeof host2.replyFileChecked === "function" ? {
      async readFile(input) {
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint || !info.capabilities.includes("source-file-checked") || !files.readAllowed(
          (capability) => info.capabilities.includes(capability),
          input.attachment
        ))
          throw new MessagingError("provider-incompatible");
        return host2.readSourceFile(input.accountRef, input.route, input.attachment, {
          expectedFingerprint: input.fingerprint,
          signal: input.signal
        });
      },
      async replyFile(input) {
        try {
          const info = await host2.describeBot(input.accountRef);
          if (info.account.fingerprint !== input.fingerprint || !info.capabilities.includes("reply-file-checked") || !files.replyAllowed(
            (capability) => info.capabilities.includes(capability),
            input.file
          ))
            throw new MessagingProviderError("capability-unavailable", "not-started");
          const receiptChecked = info.capabilities.includes("reply-file-receipt-checked");
          if (files.requireReceipt && !receiptChecked)
            throw new MessagingProviderError("capability-unavailable", "not-started");
          const result = await host2.replyFileChecked(
            input.accountRef,
            input.route,
            files.replyPayload === "full" ? input.file : { id: input.file.id, name: input.file.name, bytes: input.file.bytes },
            {
              expectedFingerprint: input.fingerprint,
              signal: input.signal,
              ...input.beforeSend === void 0 ? {} : { beforeSend: input.beforeSend }
            }
          );
          if (result.sent !== true)
            throw new MessagingProviderError("provider-result-unknown", "unknown");
          if (receiptChecked) {
            const receipt = z12.object({
              version: z12.literal(1),
              messageId: identifier,
              conversationId: identifier,
              identityKind: z12.literal("client-acknowledgement").optional()
            }).strict().safeParse(result.receipt);
            if (!receipt.success || receipt.data.conversationId !== input.route.conversationId || (client ? receipt.data.identityKind !== "client-acknowledgement" : receipt.data.identityKind !== void 0))
              throw new MessagingProviderError("provider-result-unknown", "unknown");
            return {
              accepted: true,
              receipt: {
                version: 1,
                messageId: receipt.data.messageId,
                conversationId: receipt.data.conversationId,
                ...receipt.data.identityKind === void 0 ? {} : { identityKind: receipt.data.identityKind }
              }
            };
          }
          return { accepted: true };
        } catch (error) {
          throw providerFailure(error);
        }
      }
    } : {},
    ...features.reachableConversations && host2.reachableConversationVersion === 1 && typeof host2.listReachableConversations === "function" && typeof host2.postConversationChecked === "function" ? {
      async reachable(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingError("rebind-required");
        if (!info.capabilities.includes("reachable-conversations-checked"))
          throw new MessagingError("capability-unavailable");
        const page2 = await host2.listReachableConversations(input.accountRef, {
          expectedFingerprint: input.fingerprint,
          signal: input.signal,
          ...input.cursor ? { cursor: input.cursor } : {}
        });
        if (page2?.version !== 1 || !Array.isArray(page2.conversations) || page2.conversations.length > 100 || typeof page2.hasMore !== "boolean" || page2.hasMore && (typeof page2.cursor !== "string" || !page2.cursor || page2.cursor.length > 2048))
          throw new MessagingError("provider-incompatible");
        return {
          version: 1,
          conversations: page2.conversations.map((value2) => {
            if (typeof value2?.id !== "string" || !value2.id || value2.id.length > 512 || value2.kind !== "group" || typeof value2.name !== "string" || value2.name.length > 512)
              throw new MessagingError("provider-incompatible");
            return { id: value2.id, kind: value2.kind, name: value2.name };
          }),
          hasMore: page2.hasMore,
          ...page2.hasMore ? { cursor: page2.cursor } : {}
        };
      },
      async postConversation(input) {
        try {
          input.signal.throwIfAborted();
          const info = await host2.describeBot(input.accountRef);
          input.signal.throwIfAborted();
          if (info.account.fingerprint !== input.fingerprint)
            throw new MessagingProviderError("account-changed", "not-started");
          if (!info.capabilities.includes("reachable-conversations-checked"))
            throw new MessagingProviderError("capability-unavailable", "not-started");
        } catch (error) {
          if (error instanceof MessagingProviderError) throw error;
          throw new MessagingProviderError(
            input.signal.aborted ? "cancelled" : "provider-unavailable",
            "not-started"
          );
        }
        try {
          const result = await host2.postConversationChecked(
            input.accountRef,
            input.conversationId,
            input.text,
            {
              expectedFingerprint: input.fingerprint,
              signal: input.signal,
              beforeSend: input.beforeSend
            }
          );
          if (result?.sent !== true || result.receipt?.version !== 1 || result.receipt.conversationId !== input.conversationId || typeof result.receipt.messageId !== "string" || !result.receipt.messageId || result.receipt.messageId.length > 512)
            throw new MessagingProviderError("provider-result-unknown", "unknown");
          return {
            accepted: true,
            receipt: {
              version: 1,
              messageId: result.receipt.messageId,
              conversationId: input.conversationId
            }
          };
        } catch (error) {
          throw providerFailure(error);
        }
      }
    } : {},
    ...features.targetPost && host2.receiptVersion === 1 ? {
      async post(input) {
        input.signal.throwIfAborted();
        const info = await host2.describeBot(input.accountRef);
        if (info.account.fingerprint !== input.fingerprint)
          throw new MessagingProviderError("account-changed", "not-started");
        if (!["proactive-receipt-checked", ...features.targetPost.required].every(
          (capability) => info.capabilities.includes(capability)
        ))
          throw new MessagingProviderError("capability-unavailable", "not-started");
        try {
          const result = await host2.sendChecked(input.accountRef, input.targetRef, input.text, {
            expectedFingerprint: input.fingerprint,
            expectedTargetDigest: input.targetDigest,
            signal: input.signal,
            format: "plain",
            receipt: true,
            ...host2.postFenceVersion === 1 || info.capabilities.includes("proactive-fence-checked") ? { beforeSend: input.beforeSend } : {}
          });
          const receipt = result.receipt;
          if (result.sent !== true || receipt?.version !== 1 || typeof receipt.messageId !== "string" || !receipt.messageId || receipt.messageId.length > 512 || receipt.conversationId !== input.conversationId || (client ? receipt.identityKind !== "client-acknowledgement" || receipt.serverMessageId !== void 0 && (typeof receipt.serverMessageId !== "string" || !/^\d{1,512}$/.test(receipt.serverMessageId)) : receipt.identityKind !== void 0))
            throw new MessagingProviderError("provider-result-unknown", "unknown");
          return {
            accepted: true,
            receipt: {
              version: 1,
              messageId: receipt.messageId,
              conversationId: receipt.conversationId,
              ...receipt.identityKind ? { identityKind: receipt.identityKind } : {},
              ...client && receipt.serverMessageId ? { serverMessageId: receipt.serverMessageId } : {}
            }
          };
        } catch (error) {
          throw providerFailure(error);
        }
      }
    } : {},
    async send(input) {
      try {
        if (profile.sendRequires) {
          const info = await host2.describeBot(input.accountRef);
          if (info.account.fingerprint !== input.fingerprint)
            throw new MessagingProviderError("account-changed", "not-started");
          if (!profile.sendRequires.every((capability) => info.capabilities.includes(capability)))
            throw new MessagingProviderError("capability-unavailable", "not-started");
        }
        const result = await host2.sendChecked(input.accountRef, input.targetRef, input.text, {
          expectedFingerprint: input.fingerprint,
          expectedTargetDigest: input.targetDigest,
          signal: input.signal,
          format: "plain"
        });
        if (result.sent !== true)
          throw new MessagingProviderError("provider-result-unknown", "unknown");
        return { accepted: true };
      } catch (error) {
        throw providerFailure(error);
      }
    }
  };
}
export {
  BOT_CONNECT_PATH,
  clampRange,
  createBotNetworkRoutes,
  createConnectBotBridge,
  createConnectBotNetwork,
  createDshImProvider,
  createLanBotBridge,
  createLanBotDiscovery,
  createLanBotMembership,
  createTailnetBotBridge,
  isChannelAttachmentRef,
  isLanAddress,
  messagingPlatformIds,
  noiseFingerprint,
  noisePublicKey,
  parseRange
};
