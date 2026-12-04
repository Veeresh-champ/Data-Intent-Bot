// Invite links (account creation) and password links (resets), shared by an
// administrator directly with the person; no email provider is required.
//
// Tokens are 256-bit random values. Only their SHA-256 is stored, every link
// is single use and expires. The token travels in the URL fragment (#...), so
// it never reaches server logs or Referer headers.

import { createHash, randomBytes } from "node:crypto";

import { ObjectId } from "mongodb";

import { MAX_PASSWORD, MIN_PASSWORD, ROLES } from "./config.js";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function hashToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function newToken() {
  return randomBytes(32).toString("base64url");
}

export class OnboardingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function validateEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL.test(email)) {
    throw new OnboardingError(422, "invalid_email", "Enter a valid email address.");
  }
  return email;
}

export function validatePassword(value) {
  const password = String(value ?? "");
  if (password.length < MIN_PASSWORD) {
    throw new OnboardingError(422, "weak_password", `Use at least ${MIN_PASSWORD} characters.`);
  }
  if (password.length > MAX_PASSWORD) {
    throw new OnboardingError(422, "password_too_long", `Use at most ${MAX_PASSWORD} characters.`);
  }
  return password;
}

function cleanName(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

export class Onboarding {
  constructor(db, config) {
    this.config = config;
    this.invites = db.collection("qc_invitations");
    this.resetLinks = db.collection("qc_password_links");
    this.failures = db.collection("qc_login_failures");
    this.events = db.collection("qc_auth_events");
  }

  async ensureIndexes() {
    await this.invites.createIndex({ token_hash: 1 }, { unique: true });
    await this.invites.createIndex({ created_at: -1 });
    await this.resetLinks.createIndex({ token_hash: 1 }, { unique: true });
    // Expired, unused links are removed by MongoDB a day after they lapse.
    await this.resetLinks.createIndex({ expires_at: 1 }, { expireAfterSeconds: 86400 });
    await this.failures.createIndex({ email: 1 }, { unique: true });
    await this.failures.createIndex({ updated_at: 1 }, { expireAfterSeconds: 86400 });
    await this.events.createIndex({ at: 1 }, { expireAfterSeconds: 90 * 86400 });
    await this.events.createIndex({ email: 1, at: -1 });
  }

  /** Security event log. Never stores passwords or tokens. */
  async record(action, { email = null, actor = null, ip = null, details = {} } = {}) {
    try {
      await this.events.insertOne({ at: new Date(), action, email, actor, ip, details });
    } catch {
      // Logging must never break sign-in.
    }
  }

  // ---------------- invites ----------------

  async createInvite({ name, role, createdBy }) {
    const displayName = cleanName(name);
    if (!displayName) throw new OnboardingError(422, "invalid_name", "Enter the person's name.");
    if (!ROLES.includes(role)) throw new OnboardingError(422, "invalid_role", "Unknown role.");
    const token = newToken();
    const now = new Date();
    const doc = {
      token_hash: hashToken(token),
      name: displayName,
      role,
      created_by: createdBy,
      created_at: now,
      expires_at: new Date(now.getTime() + this.config.inviteHours * 3600 * 1000),
      accepted_at: null,
      accepted_email: null,
      revoked_at: null,
    };
    const { insertedId } = await this.invites.insertOne(doc);
    await this.record("invite.create", { actor: createdBy, details: { role, name: displayName } });
    return {
      id: String(insertedId),
      name: displayName,
      role,
      expires_at: doc.expires_at.toISOString(),
      url: `${this.config.frontendUrl}/invite#${token}`,
    };
  }

  async listInvites() {
    const docs = await this.invites.find({}, { projection: { token_hash: 0 } })
      .sort({ created_at: -1 }).limit(200).toArray();
    const now = Date.now();
    return docs.map((doc) => ({
      id: String(doc._id),
      name: doc.name,
      role: doc.role,
      created_by: doc.created_by,
      created_at: doc.created_at?.toISOString?.() ?? null,
      expires_at: doc.expires_at?.toISOString?.() ?? null,
      accepted_email: doc.accepted_email,
      status: doc.revoked_at ? "revoked" : doc.accepted_at ? "accepted"
        : doc.expires_at.getTime() <= now ? "expired" : "pending",
    }));
  }

  async revokeInvite(id, actor) {
    let _id;
    try {
      _id = new ObjectId(String(id));
    } catch {
      throw new OnboardingError(404, "not_found", "Invite not found.");
    }
    const result = await this.invites.updateOne(
      { _id, accepted_at: null, revoked_at: null },
      { $set: { revoked_at: new Date() } },
    );
    if (!result.modifiedCount) throw new OnboardingError(404, "not_found", "No open invite with that id.");
    await this.record("invite.revoke", { actor, details: { id: String(id) } });
  }

  async inspectInvite(token) {
    const doc = await this.invites.findOne({
      token_hash: hashToken(String(token ?? "")),
      accepted_at: null,
      revoked_at: null,
      expires_at: { $gt: new Date() },
    });
    if (!doc) throw new OnboardingError(404, "invalid_invite", "This invite link is invalid, used or expired.");
    return { name: doc.name, role: doc.role, expires_at: doc.expires_at.toISOString() };
  }

  /** Atomically claim an invite so a link can never create two accounts. */
  async claimInvite(token, email) {
    const doc = await this.invites.findOneAndUpdate(
      {
        token_hash: hashToken(String(token ?? "")),
        accepted_at: null,
        revoked_at: null,
        expires_at: { $gt: new Date() },
      },
      { $set: { accepted_at: new Date(), accepted_email: email } },
      { returnDocument: "after" },
    );
    if (!doc) throw new OnboardingError(404, "invalid_invite", "This invite link is invalid, used or expired.");
    return doc;
  }

  async releaseInvite(id) {
    await this.invites.updateOne({ _id: id }, { $set: { accepted_at: null, accepted_email: null } });
  }

  // ---------------- password links ----------------

  async createResetLink({ userId, email, createdBy }) {
    const token = newToken();
    const now = new Date();
    // A new link replaces any older unused one for the same person.
    await this.resetLinks.deleteMany({ user_id: userId, used_at: null });
    await this.resetLinks.insertOne({
      token_hash: hashToken(token),
      user_id: userId,
      email,
      created_by: createdBy,
      created_at: now,
      expires_at: new Date(now.getTime() + this.config.resetLinkHours * 3600 * 1000),
      used_at: null,
    });
    await this.record("password_link.create", { email, actor: createdBy });
    return {
      email,
      expires_at: new Date(now.getTime() + this.config.resetLinkHours * 3600 * 1000).toISOString(),
      url: `${this.config.frontendUrl}/reset-password#${token}`,
    };
  }

  async inspectResetLink(token) {
    const doc = await this.resetLinks.findOne({
      token_hash: hashToken(String(token ?? "")),
      used_at: null,
      expires_at: { $gt: new Date() },
    });
    if (!doc) throw new OnboardingError(404, "invalid_link", "This password link is invalid, used or expired.");
    return { email: doc.email, expires_at: doc.expires_at.toISOString() };
  }

  async claimResetLink(token) {
    const doc = await this.resetLinks.findOneAndUpdate(
      { token_hash: hashToken(String(token ?? "")), used_at: null, expires_at: { $gt: new Date() } },
      { $set: { used_at: new Date() } },
      { returnDocument: "after" },
    );
    if (!doc) throw new OnboardingError(404, "invalid_link", "This password link is invalid, used or expired.");
    return doc;
  }

  async releaseResetLink(id) {
    await this.resetLinks.updateOne({ _id: id }, { $set: { used_at: null } });
  }

  // ---------------- per-account lockout ----------------
  // Better Auth limits sign-in attempts per IP address. This adds a limit per
  // account across all addresses, which stops guessing from rotating IPs.

  async lockedFor(email) {
    const doc = await this.failures.findOne({ email });
    if (!doc?.locked_until) return 0;
    const remaining = Math.ceil((doc.locked_until.getTime() - Date.now()) / 1000);
    return remaining > 0 ? remaining : 0;
  }

  async registerFailure(email) {
    const now = new Date();
    const windowStart = new Date(now.getTime() - this.config.loginLockoutMinutes * 60 * 1000);
    const doc = await this.failures.findOne({ email });
    const fresh = !doc || doc.first_at < windowStart;
    const count = fresh ? 1 : doc.count + 1;
    const update = { count, first_at: fresh ? now : doc.first_at, updated_at: now, locked_until: null };
    if (count >= this.config.loginMaxFailures) {
      update.locked_until = new Date(now.getTime() + this.config.loginLockoutMinutes * 60 * 1000);
    }
    await this.failures.updateOne({ email }, { $set: update }, { upsert: true });
    return Boolean(update.locked_until);
  }

  async clearFailures(email) {
    await this.failures.deleteOne({ email });
  }
}

export { cleanName };
