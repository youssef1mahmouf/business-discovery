const { hashPassword, verifyPassword, signToken, validatePasswordStrength, normalizeRole } = require('../services/auth');
const { sendJson, parseBody } = require('../middleware/http');
const { rateLimit, recordFailedLogin, isLockedOut, clearFailedLogin } = require('../middleware/rateLimit');
const { requireAuth } = require('../middleware/auth');
const { normalizeProfile } = require('../services/profile');
const { sanitizeQuery, isValidEmail, isValidUsername, stripPrototypePollution } = require('../middleware/sanitize');
const { securityHeaders, requireCSRF, generateCSRFToken, timingSafeEqual } = require('../middleware/security');

function register(router, ctx) {
  const origin = ctx.config.frontendOrigin === '*' ? '*' : ctx.config.frontendOrigin;

  function sendSecureJson(res, status, body, cookies = []) {
    const headers = securityHeaders(ctx.config);
    headers['Content-Type'] = 'application/json; charset=utf-8';
    if (origin !== '*') {
      headers['Access-Control-Allow-Credentials'] = 'true';
    }
    if (cookies && cookies.length) {
      headers['Set-Cookie'] = Array.isArray(cookies) ? cookies : [cookies];
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  }

  router.post('/api/auth/register', async (req, res) => {
    if (!rateLimit(req, res, 60000, 10)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendSecureJson(res, 400, { error: 'invalid_json' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendSecureJson(res, 400, { error: 'invalid_input' });
    }
    body = stripPrototypePollution(body);
    body = sanitizeQuery(body);

// Login route - search database and sign in correctly
  router.post('/api/auth/login', async (req, res) => {
    if (!rateLimit(req, res, 60000, 10)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendSecureJson(res, 400, { error: 'invalid_json' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendSecureJson(res, 400, { error: 'invalid_input' });
    }
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!isValidEmail(email)) {
      return sendSecureJson(res, 400, { error: 'invalid_email' });
    }
    const users = ctx.db.get('users');
    const dbUser = await users.findOne({ email });
    if (!dbUser) {
      return sendSecureJson(res, 401, { error: 'invalid_credentials' }, origin);
    }
    if (!verifyPassword(password, dbUser.passwordHash)) {
      return sendSecureJson(res, 401, { error: 'invalid_credentials' }, origin);
    }
    // Skip email mismatch check for login since we verify password directly
    const token = signToken({ sub: String(dbUser._id), email: dbUser.email, role: normalizeRole(dbUser) }, ctx.config.tokenSecret, ctx.config.accessTokenTtlSeconds);
    return sendSecureJson(res, 200, { ok: true, token }, origin);
  });
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!isValidEmail(email)) {
      return sendSecureJson(res, 400, { error: 'invalid_email' });
    }
    const pwResult = validatePasswordStrength(password);
    if (!pwResult.ok) {
      return sendSecureJson(res, 400, { error: 'weak_password', details: pwResult.errors });
    }

    let username;
    let profile;
    if (body.username !== undefined || body.profile !== undefined) {
      username = String(body.username || (body.profile && body.profile.username) || '').trim().toLowerCase();
      if (!isValidUsername(username)) return sendSecureJson(res, 400, { error: 'invalid_username' });
      profile = normalizeProfile({ ...(body.profile || {}), username });
      if (!profile || !profile.displayName) return sendSecureJson(res, 400, { error: 'invalid_profile' });
    }
    const users = ctx.db.get('users');
    const role = 'regular_user';
    const user = {
      email,
      emailVerified: false,
      passwordHash: hashPassword(password),
      role,
      loginAttempts: 0,
      lockedUntil: 0,
      ...(username ? { username, displayName: profile.displayName, profile } : {}),
      createdAt: new Date().toISOString()
    };
    try {
      const r = await users.insertOne(user);
      user._id = r.insertedId;
    } catch (e) {
      if (e && e.code === 11000) {
        return sendSecureJson(res, 409, { error: e.keyPattern && e.keyPattern.username ? 'username_in_use' : 'email_in_use' });
      }
      throw e;
    }
    const token = signToken({ sub: String(user._id), email: user.email, role: normalizeRole(user) }, ctx.config.tokenSecret, ctx.config.accessTokenTtlSeconds);
    const csrfToken = ctx.csrfTokens ? ctx.csrfTokens.generate(String(user._id)) : null;
    const cookies = [];
    if (csrfToken) cookies.push(setCookie(res, 'csrf_token', csrfToken, { httpOnly: false, sameSite: 'Strict', path: '/' }));
    return sendSecureJson(res, 200, { token, csrfToken, user: { id: String(user._id), email: user.email, username: user.username, role: normalizeRole(user) } }, cookies);
  });

  router.post('/api/auth/login', async (req, res) => {
    if (!rateLimit(req, res, 60000, 10)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendSecureJson(res, 400, { error: 'invalid_json' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendSecureJson(res, 400, { error: 'invalid_input' });
    }
    body = stripPrototypePollution(body);
    body = sanitizeQuery(body);

    const identifier = String(body.identifier || body.email || body.username || '').trim().toLowerCase();
    const password = String(body.password || '');

    const lockout = isLockedOut(identifier);
    if (lockout.locked) {
      return sendSecureJson(res, 423, { error: 'account_locked', retryAfter: Math.ceil((lockout.lockedUntil - Date.now()) / 1000) });
    }

    const user = await users.findOne({ email: identifier });
    if (!user || !verifyPassword(password, user.passwordHash)) {
      recordFailedLogin(identifier);
      return sendSecureJson(res, 401, { error: 'invalid_credentials' });
    }
    clearFailedLogin(identifier);
    const role = normalizeRole(user);
    const token = signToken({ sub: String(user._id), email: user.email, role }, ctx.config.tokenSecret, ctx.config.accessTokenTtlSeconds);

    const csrfToken = ctx.csrfTokens ? ctx.csrfTokens.generate(String(user._id)) : null;
    const cookies = [];
    await users.updateOne({ _id: user._id }, { $set: { loginAttempts: 0, lastLoginAt: new Date().toISOString() } });
    return sendSecureJson(res, 200, { token, csrfToken, user: { id: String(user._id), email: user.email, username: user.username, role: normalizeRole(user), emailVerified: !!user.emailVerified } }, cookies);
    return sendJson(res, 200, { token, user: { id: String(user._id), email: user.email, role, mustChangePassword: !!user.mustChangePassword } }, origin);
  });

  router.post('/api/auth/password-recovery', async (req, res) => {
    if (!rateLimit(req, res, 60000, 20)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }, origin); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }
    const email = String(body.email || '').trim().toLowerCase();
    if (!isValidEmail(email)) {
      return sendSecureJson(res, 400, { error: 'invalid_input' });
    }
    // Sanitize input to prevent attacks
    body = sanitizeQuery(body);
    if (!user) {
      return sendSecureJson(res, 404, { error: 'user_not_found' });
    }
    const token = signToken({
      sub: String(user._id),
      email: user.email,
      role: normalizeRole(user),
      type: 'recovery-verify'
    }, ctx.config.tokenSecret, ctx.config.accessTokenTtlSeconds);
    return sendSecureJson(res, 200, { token });
    if (!user) {
      // Generic response - do not reveal whether email exists
      return sendJson(res, 200, { ok: true });
    }
    // Generate a 6-digit verification code
    const crypto = require('crypto');
    const code = crypto.randomInt(100000, 999999).toString();
    const codeExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
    // Store the hashed verification code in user_states
    const hashedCode = crypto.createHash('sha256').update(code).digest('base64url');
    const userStates = ctx.db.get('user_states');
    await userStates.insertOne({ email: user.email, code: hashedCode, expiresAt: codeExpires, used: false, type: 'recovery' });
    // Send the verification code by email
    const { createSmtpClient } = require('../services/mail');
    const smtp = createSmtpClient(ctx.config.smtpConfig);
    try {
      await smtp.send({
        to: user.email,
        subject: 'Business Discovery - Password Recovery Verification Code',
        text: 'Your verification code is: ' + code + '\nThis code expires in 15 minutes.',
      });
    } catch (mailErr) {
      // Log but do not fail - generic response to avoid revealing email status
      console.error('Email delivery failed:', mailErr && mailErr.message ? mailErr.message : mailErr);
    }
    // Generic response - do not reveal whether email exists
    return sendJson(res, 200, { ok: true });
  });

  router.post('/api/auth/reset-password', async (req, res) => {
    if (!rateLimit(req, res, 60000, 20)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }, origin); }
    const { token, newPassword } = body;
    if (!token || !newPassword || newPassword.length < 8) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }
    const crypto = require('crypto');
    // Hash the token for lookup
    const hashedToken = crypto.createHash('sha256').update(token).digest('base64url');
    const userStates = ctx.db.get('user_states');
    const record = await userStates.findOne({ token: hashedToken, used: false });
    if (!record) {
      return sendJson(res, 400, { error: 'invalid_or_expired_token' }, origin);
    }
    if (new Date() > new Date(record.expiresAt)) {
      // Mark as used/expired
      await userStates.updateOne({ token: hashedToken }, { $set: { used: true } });
      return sendJson(res, 400, { error: 'invalid_or_expired_token' }, origin);
    }
    // Mark token as used
    await userStates.updateOne({ token: hashedToken }, { $set: { used: true } });
    // Hash the new password and update user
    const passwordHash = hashPassword(newPassword);
    await users.updateOne({ email: record.email }, { $set: { passwordHash, updatedAt: new Date().toISOString() } });
    return sendJson(res, 200, { ok: true });
  });

  router.post('/api/auth/reset-password-with-code', async (req, res) => {
    if (!rateLimit(req, res, 60000, 10)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }, origin); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }
    const email = String(body.email || '').trim().toLowerCase();
    const code = String(body.code || '');
    const newPassword = String(body.newPassword || '');
    const confirmPassword = String(body.confirmPassword || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code) || newPassword.length < 8) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }
    if (newPassword !== confirmPassword) {
      return sendJson(res, 400, { error: 'passwords_do_not_match' }, origin);
    }

    const crypto = require('crypto');
    const hashedCode = crypto.createHash('sha256').update(code).digest('base64url');
    const userStates = ctx.db.get('user_states');
    const filter = { email, code: hashedCode, used: false, type: 'recovery' };
    const record = await userStates.findOne(filter);
    if (!record) return sendJson(res, 400, { error: 'invalid_or_expired_code' }, origin);
    const expiresAt = new Date(record.expiresAt).getTime();
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
      await userStates.updateOne(filter, { $set: { used: true } });
      return sendJson(res, 400, { error: 'invalid_or_expired_code' }, origin);
    }

    const consumed = await userStates.updateOne(filter, { $set: { used: true } });
    if (!consumed.matchedCount) {
      return sendJson(res, 400, { error: 'invalid_or_expired_code' }, origin);
    }
    await ctx.db.get('users').updateOne({ email }, {
      $set: {
        passwordHash: hashPassword(newPassword),
        mustChangePassword: false,
        updatedAt: new Date().toISOString(),
      },
    });
    await userStates.updateMany({ email, type: 'recovery', used: false }, { $set: { used: true } });
    return sendJson(res, 200, { ok: true });
  });

  // Verify recovery code and issue a short-lived verification token
  router.post('/api/auth/verify-recovery-code', async (req, res) => {
    if (!rateLimit(req, res, 60000, 10)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }, origin); }
    const email = String(body.email || '').trim().toLowerCase();
    const code = String(body.code || '');
    if (!email || !/^\d{6}$/.test(code)) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }
    const crypto = require('crypto');
    const hashedCode = crypto.createHash('sha256').update(code).digest('base64url');
    const userStates = ctx.db.get('user_states');
    const record = await userStates.findOne({ email, code: hashedCode, used: false, type: 'recovery' });
    if (!record) {
      return sendJson(res, 400, { error: 'invalid_or_expired_code' }, origin);
    }
    if (new Date() > new Date(record.expiresAt)) {
      await userStates.updateOne({ email, code: hashedCode }, { $set: { used: true } });
  // Generate a cryptographically secure temporary password
  router.post('/api/auth/generate-temp-password', async (req, res) => {
    if (!rateLimit(req, res, 60000, 5)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendSecureJson(res, 400, { error: 'invalid_json' }); }
    const token = String(body.token || '').trim();
    if (!token) return sendSecureJson(res, 400, { error: 'invalid_input' });
    const payload = verifyToken(token, ctx.config.tokenSecret);
    if (!payload || payload.type !== 'recovery-verify') {
      return sendSecureJson(res, 401, { error: 'invalid_or_expired_token' });
    }
    const email = String(payload.sub || '').toLowerCase();
    if (!isValidEmail(email)) {
      return sendSecureJson(res, 400, { error: 'invalid_input' });
    }
    if (!user) {
      return sendSecureJson(res, 404, { error: 'user_not_found' });
    }
    const tempPassword = crypto.randomBytes(12).toString('base64url').slice(0, 16);
    const passwordHash = hashPassword(tempPassword);
    await users.updateOne({ email }, {
      $set: {
        passwordHash,
        mustChangePassword: true,
        updatedAt: new Date().toISOString(),
      },
    });
    const userStates = ctx.db.get('user_states');
    await userStates.updateMany({ email, type: 'recovery', used: false }, { $set: { used: true } });
    return sendSecureJson(res, 200, { temporaryPassword: tempPassword });
  });
      return sendJson(res, 400, { error: 'invalid_or_expired_code' }, origin);
    }
    // Mark code as used
    await userStates.updateOne({ email, code: hashedCode }, { $set: { used: true } });
    // Issue short-lived verification token (5 minutes) for temp password generation
    const verifyToken = signToken(
      { sub: email, type: 'recovery-verify' },
      ctx.config.tokenSecret,
      5 * 60
    );
    return sendJson(res, 200, { token: verifyToken }, origin);
  });

  // Generate a temporary password after successful code verification
  router.post('/api/auth/generate-temp-password', async (req, res) => {
    if (!rateLimit(req, res, 60000, 5)) return;
    let body;
    try { body = await parseBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }, origin); }
    const token = String(body.token || '');
    if (!token) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }
    const payload = verifyToken(token, ctx.config.tokenSecret);
    if (!payload || payload.type !== 'recovery-verify') {
      return sendJson(res, 401, { error: 'invalid_or_expired_token' }, origin);
    }
    const email = String(payload.sub || '').toLowerCase();
    if (!user) {
      return sendJson(res, 404, { error: 'user_not_found' }, origin);
    }
    // Generate a cryptographically secure temporary password
    const crypto = require('crypto');
    const tempPassword = crypto.randomBytes(12).toString('base64url').slice(0, 16);
    const passwordHash = hashPassword(tempPassword);
    await users.updateOne({ email }, {
      $set: {
        passwordHash,
        mustChangePassword: true,
        updatedAt: new Date().toISOString(),
      },
    });
    // Invalidate any remaining recovery codes for this email
    const userStates = ctx.db.get('user_states');
    await userStates.updateMany({ email, type: 'recovery', used: false }, { $set: { used: true } });
    // Return the temporary password to be displayed once
    return sendJson(res, 200, { temporaryPassword: tempPassword }, origin);
  });

  // Change password (used for forced change after temp password login)
  router.post('/api/auth/change-password', async (req, res) => {
    const user = await requireAuth(req, res, ctx, origin);
    if (!user) return;
    if (!user.mustChangePassword) {
      return sendJson(res, 400, { error: 'password_change_not_required' }, origin);
    }
    let body;
    try { body = await parseBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }, origin); }
    const { oldPassword, newPassword, confirmPassword } = body;
    if (!oldPassword || !newPassword || !confirmPassword) {
      return sendJson(res, 400, { error: 'invalid_input' }, origin);
    }
    if (newPassword !== confirmPassword) {
      return sendJson(res, 400, { error: 'passwords_do_not_match' }, origin);
    }
    if (newPassword.length < 8) {
      return sendJson(res, 400, { error: 'password_too_short' }, origin);
    }
    const dbUser = await users.findOne({ email: user.email });
    if (!dbUser || !verifyPassword(oldPassword, dbUser.passwordHash)) {
      return sendJson(res, 401, { error: 'invalid_credentials' }, origin);
    }
    const passwordHash = hashPassword(newPassword);
    await users.updateOne({ email: user.email }, {
      $set: { passwordHash, mustChangePassword: false, updatedAt: new Date().toISOString() },
    });
    return sendJson(res, 200, { ok: true }, origin);
  });

  router.get('/api/auth/me', async (req, res) => {
    const user = await requireAuth(req, res, ctx, origin);
    if (!user) return;
    return sendJson(res, 200, { user }, origin);
  });

  router.post('/api/auth/logout', async (req, res) => {
    // Client-side token removal only. Server-side revocation is not implemented
    // in this phase; stolen tokens remain valid until exp. See docs/revocation.md.
    return sendJson(res, 200, { ok: true }, origin);
  });
}

module.exports = { register };
