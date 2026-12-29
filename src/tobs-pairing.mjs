// Adapted for CrewBot from BotHarness/DeepSeekBot 4e5310f518647bb5f82009b66d7cf8cd973e151f pairing.ts. Regenerate in integrations/tobs.
/*
MIT License

Copyright (c) 2026 BotHarness

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

// packages/core/src/kernel/local-human.ts
var LOCAL_HUMAN_ID = "local-human";

// packages/core/src/humans/context.ts
function humanContext(humanId) {
  if (typeof humanId !== "string" || humanId.trim().length === 0)
    throw new Error("Human ID must be non-empty");
  return Object.freeze({ humanId });
}
var OWNER_HUMAN_CONTEXT = humanContext(LOCAL_HUMAN_ID);

// packages/core/src/devices/pairing.ts
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
var PAIRING_OFFER_TTL_MS = 10 * 60 * 1e3;
var LAST_SEEN_RESOLUTION_MS = 60 * 1e3;
var MAX_OPEN_OFFERS = 16;
var MAX_SETTLED_OFFERS = 64;
var DEVICE_NAME_MAX = 60;
var CREDENTIAL = /^Device ([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{32,128})$/u;
var token = (bytes) => {
  for (; ; ) {
    const value = randomBytes(bytes).toString("base64url");
    if (!value.startsWith("-")) return value;
  }
};
var digest = (value) => createHash("sha256").update(value).digest();
function device(row) {
  return {
    id: row.device_id,
    name: row.name,
    pairedAt: row.paired_at,
    ...row.enrollment === "owner-password" ? { enrollment: row.enrollment } : {},
    ...row.public_key === null ? {} : { publicKey: row.public_key },
    ...row.last_seen_at === null ? {} : { lastSeenAt: row.last_seen_at },
    ...row.feed_read_at == null ? {} : { feedReadAt: row.feed_read_at },
    ...row.revoked_at === null ? {} : { revokedAt: row.revoked_at }
  };
}
function deviceName(input) {
  const name = (input ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  return name === "" ? "Phone" : [...name].slice(0, DEVICE_NAME_MAX).join("");
}
function createDevicePairing(options) {
  const { database } = options;
  const ownerHumanId = options.ownerHumanId ?? (() => OWNER_HUMAN_CONTEXT.humanId);
  const now = options.now ?? Date.now;
  const record = options.record ?? (() => {
  });
  const changed = options.onChange ?? (() => {
  });
  const iso = (ms) => new Date(ms).toISOString();
  const offers = /* @__PURE__ */ new Map();
  const settled = /* @__PURE__ */ new Map();
  const pausedRelayOffers = /* @__PURE__ */ new Set();
  let offerGeneration = 0;
  const keyWatches = /* @__PURE__ */ new Map();
  const unconfirmedKeyRedemptions = /* @__PURE__ */ new Map();
  const forgetRedemption = (deviceId) => {
    for (const [key, entry] of unconfirmedKeyRedemptions)
      if (entry.result.device.id === deviceId) unconfirmedKeyRedemptions.delete(key);
    if (unconfirmedKeyRedemptions.size === 0 && options.onChange === void 0) stopOfferExpiry();
  };
  const streams = /* @__PURE__ */ new Map();
  const departing = /* @__PURE__ */ new Map();
  let expiry;
  const stopOfferExpiry = () => {
    clearTimeout(expiry);
    expiry = void 0;
  };
  const scheduleOfferExpiry = () => {
    if (expiry !== void 0) return;
    const next = Math.min(
      ...options.onChange === void 0 ? [] : Array.from(offers.values(), (offer) => offer.expiresAt),
      ...Array.from(unconfirmedKeyRedemptions.values(), (entry) => entry.expiresAt)
    );
    if (!Number.isFinite(next)) return;
    expiry = setTimeout(
      () => {
        expiry = void 0;
        sweep();
        scheduleOfferExpiry();
      },
      Math.max(1, next - now())
    );
    expiry.unref();
  };
  const settle = (receipt, outcome) => {
    settled.delete(receipt);
    while (settled.size >= MAX_SETTLED_OFFERS) settled.delete(settled.keys().next().value);
    const status = { receipt, ...outcome, settledAt: iso(now()) };
    settled.set(receipt, status);
    const watch = keyWatches.get(receipt);
    if (watch) {
      keyWatches.delete(receipt);
      clearTimeout(watch.timer);
      const listeners = [...watch.listeners];
      watch.listeners.clear();
      for (const listener of listeners) listener(status);
    }
  };
  const sweep = () => {
    const instant = now();
    for (const [key, entry] of unconfirmedKeyRedemptions)
      if (entry.expiresAt <= instant) unconfirmedKeyRedemptions.delete(key);
    let swept = false;
    for (const [key, { expiresAt, receipt }] of offers)
      if (expiresAt <= instant) {
        offers.delete(key);
        settle(receipt, { state: "expired" });
        record({ phase: "offer-expired" });
        swept = true;
      }
    if (swept) changed();
  };
  const inactiveRelationship = `EXISTS (
    SELECT 1 FROM relationship_device_grants AS grant_ref
    JOIN host_relationships AS relationship ON relationship.relationship_id = grant_ref.relationship_id
    WHERE grant_ref.device_id = device.device_id AND relationship.state != 'active'
  )`;
  const row = (deviceId) => {
    const current = database.read(
      (connection) => connection.prepare(`SELECT device.*, ${inactiveRelationship} AS relationship_inactive
          FROM paired_devices AS device WHERE device.device_id = ?`).get(deviceId)
    );
    if (current === void 0) return void 0;
    if (!("relationship_inactive" in current) || typeof current.relationship_inactive !== "number")
      throw new Error("device-admission-state-invalid");
    return { ...current, relationshipInactive: current.relationship_inactive !== 0 };
  };
  const active = (current) => {
    if (current.revoked_at !== null || current.human_id !== ownerHumanId() || current.relationshipInactive) {
      record({ phase: "device-refused", code: "device-revoked", deviceId: current.device_id });
      return { ok: false, code: "device-revoked" };
    }
    const seen = now();
    const last = current.last_seen_at === null ? 0 : Date.parse(current.last_seen_at);
    if (seen - last >= LAST_SEEN_RESOLUTION_MS) {
      current.last_seen_at = iso(seen);
      database.transaction(
        (connection) => connection.prepare(
          "UPDATE paired_devices SET last_seen_at = ? WHERE device_id = ? AND revoked_at IS NULL"
        ).run(current.last_seen_at, current.device_id),
        ["paired-devices"]
      );
      record({ phase: "device-admitted", deviceId: current.device_id });
    }
    return { ok: true, device: device(current) };
  };
  const host = () => {
    const existing = database.read(
      (connection) => connection.prepare("SELECT host_id FROM device_pairing_host WHERE singleton = 1").get()
    );
    const id = existing?.host_id ?? database.transaction((connection) => {
      const fresh = token(12);
      connection.prepare(
        "INSERT OR IGNORE INTO device_pairing_host (singleton, host_id, created_at) VALUES (1, ?, ?)"
      ).run(fresh, iso(now()));
      return connection.prepare("SELECT host_id FROM device_pairing_host WHERE singleton = 1").get().host_id;
    });
    return { id, name: options.hostName };
  };
  const reserveOffer = (binding) => {
    const offer = token(24);
    const receipt = token(9);
    const expiresAt = now() + PAIRING_OFFER_TTL_MS;
    const humanId = ownerHumanId();
    const generation = offerGeneration;
    let committed = false;
    const commit = () => {
      if (committed || generation !== offerGeneration || expiresAt <= now() || humanId !== ownerHumanId() || binding?.relayOrigin && pausedRelayOffers.has(binding.relayOrigin))
        return false;
      committed = true;
      sweep();
      let displacedKey = false;
      while (offers.size >= MAX_OPEN_OFFERS) {
        const oldest = offers.keys().next().value;
        const displaced = offers.get(oldest);
        displacedKey ||= displaced.publicKey !== void 0;
        offers.delete(oldest);
        settle(displaced.receipt, { state: "superseded" });
      }
      offers.set(digest(offer).toString("hex"), {
        expiresAt,
        receipt,
        ...binding,
        humanId,
        ...binding?.humanId === void 0 ? {} : { memberHumanId: binding.humanId }
      });
      scheduleOfferExpiry();
      if (displacedKey) changed();
      record({ phase: "offer-created" });
      return true;
    };
    return { offer: { offer, expiresAt: iso(expiresAt), receipt }, commit };
  };
  const endDevice = (deviceId, leaving) => {
    forgetRedemption(deviceId);
    const known = row(deviceId) !== void 0;
    const changed2 = database.transaction(
      (connection) => connection.prepare(
        "UPDATE paired_devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL"
      ).run(iso(now()), deviceId).changes,
      ["paired-devices"]
    );
    const open = [...streams.get(deviceId) ?? []].filter((close) => close !== leaving?.close);
    streams.delete(deviceId);
    for (const close of open) close();
    const revoked = Number(changed2) !== 0 || open.length !== 0;
    if (revoked) record({ phase: "device-revoked", deviceId, closedStreams: open.length });
    if (known || revoked) {
      if (leaving) options.onRevoked?.(deviceId, leaving.departed);
      else options.onRevoked?.(deviceId);
    }
    return { revoked, closedStreams: open.length };
  };
  return {
    host,
    stopOfferExpiry,
    reserveOffer,
    createOffer(binding) {
      const reserved = reserveOffer(binding);
      reserved.commit();
      return reserved.offer;
    },
    clearOffers() {
      offerGeneration++;
      unconfirmedKeyRedemptions.clear();
      stopOfferExpiry();
      if (offers.size === 0) return;
      const pending = [...offers.values()];
      offers.clear();
      for (const open of pending) {
        settle(open.receipt, { state: "superseded" });
        record({ phase: "offer-refused" });
      }
      changed();
    },
    clearRelayOffers(origin) {
      let cleared = false;
      for (const [key, open] of offers) {
        if (open.relayOrigin !== origin) continue;
        offers.delete(key);
        settle(open.receipt, { state: "superseded" });
        cleared = true;
      }
      if (cleared) changed();
    },
    pauseRelayOffers(origin) {
      pausedRelayOffers.add(origin);
      return () => {
        pausedRelayOffers.delete(origin);
      };
    },
    offerStatus(receipt) {
      sweep();
      for (const open of offers.values())
        if (open.receipt === receipt)
          return {
            receipt,
            state: "pending",
            expiresAt: iso(open.expiresAt),
            ...open.publicKey === void 0 ? {} : {
              publicKey: open.publicKey,
              name: open.name ?? "Phone",
              approved: open.approved === true
            }
          };
      return settled.get(receipt) ?? { receipt, state: "unknown" };
    },
    claimRelationshipOffer(offer) {
      sweep();
      const key = digest(offer).toString("hex");
      const open = offers.get(key);
      if (!open || open.humanId !== ownerHumanId() || open.memberHumanId !== void 0 || open.publicKey !== void 0 || open.verifierHash !== void 0)
        return false;
      offers.delete(key);
      settle(open.receipt, { state: "superseded" });
      return true;
    },
    requestKey(input) {
      sweep();
      const open = offers.get(digest(input.offer).toString("hex"));
      if (!open || !/^[0-9a-f]{64}$/u.test(input.publicKey) || open.publicKey !== void 0 && open.publicKey !== input.publicKey || open.verifierHash !== void 0 && (input.verifier === void 0 || digest(input.verifier).toString("base64url") !== open.verifierHash))
        return { ok: false, code: "offer-invalid" };
      if (open.publicKey === void 0) {
        open.publicKey = input.publicKey;
        open.name = deviceName(input.name ?? open.name);
        open.approved = open.memberHumanId !== void 0;
        changed();
      }
      return { ok: true, receipt: open.receipt };
    },
    pendingKeys() {
      sweep();
      return [...offers.values()].filter((open) => open.publicKey !== void 0).map((open) => ({
        receipt: open.receipt,
        state: "pending",
        expiresAt: iso(open.expiresAt),
        publicKey: open.publicKey,
        name: open.name ?? "Phone",
        approved: open.approved === true
      }));
    },
    approveKey(receipt, publicKey) {
      sweep();
      for (const open of offers.values()) {
        if (open.receipt === receipt && open.publicKey === publicKey && /^[0-9a-f]{64}$/u.test(publicKey)) {
          if (open.approved === true) return true;
          open.approved = true;
          const watch = keyWatches.get(receipt);
          if (watch) {
            for (const listener of [...watch.listeners]) {
              if (!watch.listeners.delete(listener)) continue;
              if (watch.listeners.size === 0) {
                keyWatches.delete(receipt);
                clearTimeout(watch.timer);
              }
              listener({ state: "approved" });
            }
          }
          changed();
          return true;
        }
      }
      return false;
    },
    watchKey(receipt, publicKey, listener) {
      sweep();
      const open = [...offers.values()].find((offer) => offer.receipt === receipt);
      if (!open || open.publicKey !== publicKey) {
        listener(settled.get(receipt) ?? { receipt, state: "unknown" });
        return () => {
        };
      }
      if (open.approved) {
        listener({ state: "approved" });
        return () => {
        };
      }
      let watch = keyWatches.get(receipt);
      if (!watch) {
        watch = { listeners: /* @__PURE__ */ new Set() };
        if (options.onChange === void 0) {
          watch.timer = setTimeout(sweep, Math.max(1, open.expiresAt - now()));
          watch.timer.unref();
        }
        keyWatches.set(receipt, watch);
      }
      const notify = (event) => listener(event);
      watch.listeners.add(notify);
      return () => {
        watch.listeners.delete(notify);
        if (keyWatches.get(receipt) === watch && watch.listeners.size === 0) {
          keyWatches.delete(receipt);
          clearTimeout(watch.timer);
        }
      };
    },
    cancelRelationshipOffers(relationshipId, publicKey) {
      let cancelled = 0;
      for (const [key, open] of offers) {
        if (open.relationshipId !== relationshipId || open.publicKey !== publicKey) continue;
        offers.delete(key);
        settle(open.receipt, { state: "refused" });
        cancelled++;
      }
      if (cancelled > 0) changed();
      return cancelled;
    },
    admitKey(authorization, publicKey, relayV3) {
      const admitted = this.admit(authorization, publicKey, relayV3);
      if (admitted.ok) forgetRedemption(admitted.device.id);
      return admitted;
    },
    resumeKeyRedemption(input) {
      sweep();
      const entry = unconfirmedKeyRedemptions.get(digest(input.offer).toString("hex"));
      if (!entry || entry.publicKey !== input.publicKey || entry.verifierHash !== void 0 && (input.verifier === void 0 || !timingSafeEqual(digest(input.verifier), Buffer.from(entry.verifierHash, "base64url"))))
        return void 0;
      const current = row(entry.result.device.id);
      if (!current || !active(current).ok) return void 0;
      return entry.result;
    },
    redeem(input) {
      const key = digest(input.offer).toString("hex");
      const open = offers.get(key);
      if (open?.relayOrigin && pausedRelayOffers.has(open.relayOrigin))
        return { ok: false, code: "device-approval-required" };
      if (open !== void 0 && (open.publicKey !== void 0 || input.publicKey !== void 0) && (open.publicKey !== input.publicKey || open.approved !== true))
        return { ok: false, code: "device-approval-required" };
      if (offers.delete(key)) changed();
      if (open === void 0 || open.humanId !== ownerHumanId() || open.verifierHash !== void 0 && (input.verifier === void 0 || !timingSafeEqual(digest(input.verifier), Buffer.from(open.verifierHash, "base64url")))) {
        if (open !== void 0) settle(open.receipt, { state: "refused" });
        record({ phase: "offer-refused" });
        return { ok: false, code: "offer-invalid" };
      }
      if (open.expiresAt <= now()) {
        settle(open.receipt, { state: "expired" });
        record({ phase: "offer-expired" });
        return { ok: false, code: "offer-expired" };
      }
      if (open.memberHumanId !== void 0) {
        const result2 = options.members?.redeem(
          open.memberHumanId,
          deviceName(input.name ?? open.name),
          input.publicKey
        );
        if (!result2) {
          settle(open.receipt, { state: "refused" });
          return { ok: false, code: "offer-invalid" };
        }
        settle(open.receipt, { state: "redeemed", deviceId: result2.deviceId });
        record({ phase: "offer-redeemed", deviceId: result2.deviceId });
        return {
          ok: true,
          ...result2,
          device: {
            id: result2.deviceId,
            humanId: result2.humanId,
            name: deviceName(input.name ?? open.name),
            pairedAt: iso(now())
          },
          host: host()
        };
      }
      const id = token(16);
      const secret = token(32);
      const pairedAt = iso(now());
      const name = deviceName(input.name ?? open.name);
      const issued = database.transaction(
        (connection) => {
          if (open.relationshipId !== void 0 && !connection.prepare(
            "SELECT 1 FROM host_relationships WHERE relationship_id = ? AND state = 'active'"
          ).get(open.relationshipId))
            return false;
          if (open.relationshipId !== void 0) {
            const enrollment = connection.prepare(
              "SELECT state, expires_at FROM relationship_client_enrollments WHERE relationship_id = ? AND public_key = ? AND direction = 'incoming'"
            ).get(open.relationshipId, input.publicKey ?? "");
            if (!enrollment || enrollment.state !== "unconfirmed" || enrollment.expires_at <= now())
              return false;
            connection.prepare(
              "UPDATE relationship_client_enrollments SET state = 'committed' WHERE relationship_id = ? AND public_key = ? AND direction = 'incoming'"
            ).run(open.relationshipId, input.publicKey ?? "");
          }
          connection.prepare(
            `INSERT INTO paired_devices
                (device_id, name, secret_hash, paired_at, public_key, human_id, relay_origin, relay_v3)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            id,
            name,
            digest(secret).toString("hex"),
            pairedAt,
            input.publicKey ?? null,
            open.humanId,
            open.relayOrigin ?? null,
            input.relayV3 === true ? 1 : 0
          );
          if (open.relationshipId !== void 0)
            connection.prepare(
              "INSERT INTO relationship_device_grants (device_id, relationship_id) VALUES (?, ?)"
            ).run(id, open.relationshipId);
          return true;
        },
        ["paired-devices"]
      );
      if (!issued) {
        settle(open.receipt, { state: "refused" });
        record({ phase: "offer-refused" });
        return { ok: false, code: "relationship-inactive" };
      }
      const result = {
        ok: true,
        device: {
          id,
          name,
          pairedAt,
          ...input.publicKey === void 0 ? {} : { publicKey: input.publicKey }
        },
        credential: `${id}.${secret}`,
        host: host()
      };
      if (input.allowReconnect && input.publicKey !== void 0 && open.relationshipId === void 0) {
        while (unconfirmedKeyRedemptions.size >= MAX_SETTLED_OFFERS)
          unconfirmedKeyRedemptions.delete(unconfirmedKeyRedemptions.keys().next().value);
        unconfirmedKeyRedemptions.set(key, {
          expiresAt: open.expiresAt,
          publicKey: input.publicKey,
          ...open.verifierHash === void 0 ? {} : { verifierHash: open.verifierHash },
          result
        });
        scheduleOfferExpiry();
      }
      settle(open.receipt, { state: "redeemed", deviceId: id });
      record({ phase: "offer-redeemed", deviceId: id });
      options.onPaired?.({ id, name, pairedAt });
      return result;
    },
    issueOwnerPasswordDevice(input) {
      if (input.humanId !== ownerHumanId() || !/^[a-f0-9]{64}$/u.test(input.publicKey))
        return void 0;
      const id = token(16);
      const secret = token(32);
      const pairedAt = iso(now());
      const name = deviceName(input.name);
      database.transaction(
        (connection) => connection.prepare(
          `INSERT INTO paired_devices
                (device_id, name, secret_hash, paired_at, public_key, human_id, enrollment)
               VALUES (?, ?, ?, ?, ?, ?, 'owner-password')`
        ).run(
          id,
          name,
          digest(secret).toString("hex"),
          pairedAt,
          input.publicKey,
          input.humanId
        ),
        ["paired-devices"]
      );
      record({ phase: "owner-password-enrolled", deviceId: id });
      options.onPaired?.({ id, name, pairedAt, enrollment: "owner-password" });
      return { deviceId: id, credential: `${id}.${secret}` };
    },
    admit(authorization, noisePublicKey, relayV3) {
      if (authorization?.startsWith("Device member.")) {
        const member = options.members?.admit(authorization, noisePublicKey);
        return member ? { ok: true, device: member } : { ok: false, code: options.members?.refusal(authorization) ?? "device-unknown" };
      }
      const match = CREDENTIAL.exec(authorization?.trim() ?? "");
      if (match === null) {
        record({ phase: "device-refused", code: "device-credential-missing" });
        return { ok: false, code: "device-credential-missing" };
      }
      const deviceId = match[1];
      const current = row(deviceId);
      const presented = digest(match[2]);
      if (current === void 0 || !timingSafeEqual(presented, Buffer.from(current.secret_hash, "hex")) || (noisePublicKey !== void 0 || current.enrollment === "owner-password") && (noisePublicKey === void 0 || current.public_key !== noisePublicKey)) {
        record({ phase: "device-refused", code: "device-unknown" });
        return { ok: false, code: "device-unknown" };
      }
      const admission = active(current);
      if (admission.ok && noisePublicKey && relayV3 === true && current.relay_v3 === 0) {
        database.transaction(
          (connection) => connection.prepare("UPDATE paired_devices SET relay_v3 = 1 WHERE device_id = ?").run(deviceId),
          ["paired-devices"]
        );
        options.onRelayCapabilityChanged?.();
      }
      return admission;
    },
    check(deviceId) {
      const member = options.members?.check(deviceId);
      if (member) return { ok: true, device: member };
      const current = row(deviceId);
      if (current === void 0) {
        record({ phase: "device-refused", code: "device-unknown", deviceId });
        return { ok: false, code: "device-unknown" };
      }
      return active(current);
    },
    acknowledgeFeed(deviceId) {
      const current = row(deviceId);
      if (current === void 0) return { ok: false, code: "device-unknown" };
      const admission = active(current);
      if (!admission.ok || current.feed_read_at !== null) return admission;
      database.transaction(
        (connection) => connection.prepare(
          "UPDATE paired_devices SET feed_read_at = ? WHERE device_id = ? AND revoked_at IS NULL AND feed_read_at IS NULL"
        ).run(iso(now()), deviceId),
        ["paired-devices"]
      );
      return { ok: true, device: device(row(deviceId)) };
    },
    list() {
      return database.read(
        (connection) => connection.prepare("SELECT * FROM paired_devices ORDER BY paired_at DESC, device_id").all()
      ).map(device);
    },
    unpair(deviceId, close) {
      let left;
      const departed = new Promise((resolve) => {
        left = () => {
          departing.delete(deviceId);
          resolve();
        };
      });
      departing.set(deviceId, close);
      try {
        endDevice(deviceId, { close, departed });
      } catch (error) {
        left();
        throw error;
      }
      return left;
    },
    revoke(deviceId) {
      departing.get(deviceId)?.();
      return endDevice(deviceId);
    },
    closeStreams() {
      const open = [...streams.values()].flatMap((group) => [...group]);
      streams.clear();
      for (const close of open) close();
      return open.length;
    },
    attachStream(deviceId, close) {
      if (options.members?.check(deviceId)) return options.members.attach(deviceId, close);
      const open = streams.get(deviceId) ?? /* @__PURE__ */ new Set();
      open.add(close);
      streams.set(deviceId, open);
      return () => {
        open.delete(close);
        if (open.size === 0 && streams.get(deviceId) === open) streams.delete(deviceId);
      };
    }
  };
}
export {
  PAIRING_OFFER_TTL_MS,
  createDevicePairing
};
