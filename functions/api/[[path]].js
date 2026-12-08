import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'

const app = new Hono().basePath('/api')

// Staging/QA gate. TRUE only when the Preview environment sets ENVIRONMENT="staging".
// Production never sets this var, so every staging behavior gated on it is inert in prod.
const isStaging = (c) => c?.env?.ENVIRONMENT === 'staging'

// ── CORS (restricted) ─────────────────────────────────────────────────────────
// Allow only local dev (http://localhost:8788) and production *.pages.dev.
// Any other browser origin receives no Access-Control-Allow-Origin header and
// is blocked by the browser. Same-origin / non-browser callers (no Origin) pass.
const STATIC_ALLOWED_ORIGINS = ['http://localhost:8788']

function resolveAllowedOrigin(origin) {
  if (!origin) return undefined                       // same-origin / server-to-server
  if (STATIC_ALLOWED_ORIGINS.includes(origin)) return origin
  try {
    const { protocol, hostname } = new URL(origin)
    if (protocol === 'https:' && hostname.endsWith('.pages.dev')) return origin
  } catch { /* malformed Origin → blocked */ }
  return undefined                                    // not on the allowlist → blocked
}

app.use('*', cors({
  origin: (origin) => resolveAllowedOrigin(origin),
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  maxAge: 86400,
}))

// Consistent JSON for every failure path so the frontend's `res.json()` never throws
// on an unexpected HTML/text body (which would hang the UI).
app.notFound(c => c.json({ error: 'Not found' }, 404))
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse()   // preserves our JSON 500s (e.g. missing JWT_SECRET)
  console.error('Unhandled error:', err?.stack || err?.message || err)
  if (isStaging(c)) {
    // Staging: surface the exact cause for fast QA debugging.
    return c.json({ error: 'Internal server error', message: err?.message, stack: err?.stack }, 500)
  }
  return c.json({ error: 'Internal server error' }, 500)   // prod: generic, no leakage
})

// ── JWT ──────────────────────────────────────────────────────────────────────

function b64url(str) {
  // btoa() only handles Latin-1; encode to UTF-8 bytes first so Hebrew names work.
  const bytes = new TextEncoder().encode(str)
  let binary = ''
  bytes.forEach(b => { binary += String.fromCharCode(b) })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}
function b64urlBytes(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

async function signJWT(payload, secret) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64url(JSON.stringify(payload))
  const data = `${header}.${body}`
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))
  return `${data}.${b64urlBytes(new Uint8Array(sig))}`
}

async function verifyJWT(token, secret) {
  const [header, body, sig] = token.split('.')
  if (!header || !body || !sig) throw new Error('Invalid token')
  const data = `${header}.${body}`
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
  )
  const sigBytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(data))
  if (!valid) throw new Error('Invalid signature')
  const payload = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) throw new Error('Token expired')
  return payload
}

function jwtSecret(env) {
  // Fail closed: never fall back to a hardcoded secret. A missing JWT_SECRET is
  // a fatal misconfiguration, not something to silently work around.
  if (!env.JWT_SECRET) {
    throw new HTTPException(500, {
      res: new Response(
        JSON.stringify({ error: 'FATAL: JWT_SECRET environment variable is missing.' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      ),
    })
  }
  return env.JWT_SECRET
}

async function generateToken(user, role, secret) {
  return signJWT(
    { id: user.id, email: user.email, name: user.name, role, exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60 },
    secret
  )
}

// ── Password ─────────────────────────────────────────────────────────────────

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256
  )
  const toHex = arr => Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('')
  return `pbkdf2:${toHex(salt)}:${toHex(new Uint8Array(bits))}`
}

async function verifyPassword(password, stored) {
  if (!stored.startsWith('pbkdf2:')) return false
  const [, saltHex, hashHex] = stored.split(':')
  const salt = new Uint8Array(saltHex.match(/.{2}/g).map(b => parseInt(b, 16)))
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256
  )
  const computed = Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('')
  return computed === hashHex
}

// ── Auth middleware ───────────────────────────────────────────────────────────

async function authMiddleware(c, next) {
  const secret = jwtSecret(c.env)   // throws 500 (fail closed) if JWT_SECRET is missing
  const token = c.req.header('authorization')?.split(' ')[1]
  if (!token) return c.json({ error: 'Authentication required' }, 401)
  let payload
  try {
    payload = await verifyJWT(token, secret)
  } catch {
    return c.json({ error: 'Invalid or expired token' }, 403)
  }
  c.set('user', payload)
  await next()
}

async function optionalAuthMiddleware(c, next) {
  const secret = jwtSecret(c.env)   // throws 500 (fail closed) if JWT_SECRET is missing
  const token = c.req.header('authorization')?.split(' ')[1]
  if (token) {
    try { c.set('user', await verifyJWT(token, secret)) } catch {}
  }
  await next()
}

// Like authMiddleware, but additionally requires role === 'admin'. Used by the
// event-management routes (create/edit/delete + reading the full participant
// roster with PII). A valid 'user'-role token is rejected with 403 so that
// any OTP-authenticated visitor cannot manage events or read other people's PII.
async function adminMiddleware(c, next) {
  const secret = jwtSecret(c.env)   // throws 500 (fail closed) if JWT_SECRET is missing
  const token = c.req.header('authorization')?.split(' ')[1]
  if (!token) return c.json({ error: 'Authentication required' }, 401)
  let payload
  try {
    payload = await verifyJWT(token, secret)
  } catch {
    return c.json({ error: 'Invalid or expired token' }, 403)
  }
  if (payload.role !== 'admin') return c.json({ error: 'Forbidden' }, 403)
  c.set('user', payload)
  await next()
}

// Authorize either a payment webhook (X-Webhook-Secret == env.WEBHOOK_SECRET) or
// an admin JWT. Used by endpoints that must serve both automated clearing and
// manual dashboard approval. Returns { ok, via } — never throws on bad creds.
async function isAdminOrWebhook(c) {
  const webhookSecret = c.env.WEBHOOK_SECRET
  const provided = c.req.header('x-webhook-secret')
  if (webhookSecret && provided && constantTimeEqual(provided, webhookSecret)) {
    return { ok: true, via: 'webhook' }
  }
  const token = c.req.header('authorization')?.split(' ')[1]
  if (token) {
    const secret = jwtSecret(c.env)   // throws 500 (fail closed) if JWT_SECRET is missing
    try {
      const payload = await verifyJWT(token, secret)
      if (payload.role === 'admin') return { ok: true, via: 'admin', user: payload }
    } catch { /* invalid/expired token → unauthorized */ }
  }
  return { ok: false }
}

// ── Constant-time compare (init secret) ───────────────────────────────────────
// Used to compare the supplied setup secret against INIT_ADMIN_PASSWORD without
// leaking length/byte timing.

function constantTimeEqual(a, b) {
  const enc = new TextEncoder()
  const ba = enc.encode(typeof a === 'string' ? a : '')
  const bb = enc.encode(typeof b === 'string' ? b : '')
  if (ba.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i]
  return diff === 0
}

// ── One-time admin initialization (/api/setup-admin) ──────────────────────────
// Gated by the INIT_ADMIN_PASSWORD env secret. Creates the FIRST admin only.
//   403 if initialization is disabled (no env secret), the secret is wrong,
//   or an admin already exists. This replaces the old insecure auto-seed.
app.post('/setup-admin', async c => {
  const initSecret = c.env.INIT_ADMIN_PASSWORD
  if (!initSecret) return c.json({ error: 'Admin initialization is disabled' }, 403)

  const body = await c.req.json().catch(() => ({}))
  const { secret, name, email, password } = body
  if (!constantTimeEqual(secret, initSecret)) {
    return c.json({ error: 'Invalid initialization secret' }, 403)
  }

  // Fail closed if an admin already exists — this endpoint bootstraps the first one only.
  const row = await c.env.DB.prepare('SELECT COUNT(*) as count FROM admins').first()
  if (row.count > 0) return c.json({ error: 'Admin already initialized' }, 403)

  if (!email?.trim()) return c.json({ error: 'Email is required' }, 400)
  if (!password || password.length < 8) return c.json({ error: 'Password must be at least 8 characters' }, 400)

  const hash = await hashPassword(password)
  const result = await c.env.DB.prepare('INSERT INTO admins (name, email, password) VALUES (?, ?, ?)')
    .bind(name?.trim() || 'Admin', email.trim().toLowerCase(), hash).run()

  return c.json({ message: 'Admin created', admin: { id: result.meta.last_row_id, email: email.trim().toLowerCase() } }, 201)
})

// ── Internal / cron (/api/internal/*) ─────────────────────────────────────────
// Sweeper that releases unpaid seat holds. Intended to be hit by a Cloudflare
// Cron Trigger. Auth: Bearer token must equal env.CRON_SECRET (constant-time).
app.post('/internal/cleanup-holds', async c => {
  const cronSecret = c.env.CRON_SECRET
  if (!cronSecret) return c.json({ error: 'CRON_SECRET not configured' }, 500)  // fail closed

  const token = c.req.header('authorization')?.split(' ')[1]
  if (!constantTimeEqual(token, cronSecret)) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  // Atomically flip every stale pending hold to 'expired' and get back exactly the
  // rows we changed. RETURNING means we never double-count and never touch a hold
  // that was confirmed (paid) between scan and update.
  // Staging releases holds instantly (0 min) so testers don't wait; production
  // gives a 12-hour window to complete the external (Bit/PayBox) payment before
  // an unpaid hold is expired and its seat released.
  const ageModifier = isStaging(c) ? '-0 minutes' : '-12 hours'
  const { results: expired } = await c.env.DB.prepare(
    `UPDATE participants
        SET status = 'expired'
      WHERE status = 'pending'
        AND created_at < datetime('now', ?)
      RETURNING event_id, spots`
  ).bind(ageModifier).all()

  // A series hold is expired by the sweep above like anything else: its N seats are
  // ordinary 'pending' participant rows sharing one created_at, so they all lapse
  // together. This retires the parent row once none of its seats is active, which is
  // what frees the user to register for that series again. It runs before the
  // early return below so a parent left behind by an earlier pass still gets retired.
  const { meta: bundleMeta } = await c.env.DB.prepare(
    `UPDATE bundle_registrations SET status = 'expired'
      WHERE status = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM participants p
           WHERE p.bundle_registration_id = bundle_registrations.id AND p.status != 'expired')`
  ).run()
  const bundlesExpired = bundleMeta?.changes ?? 0

  if (!expired.length) return c.json({ expired: 0, events_released: 0, bundles_expired: bundlesExpired })

  // Aggregate spot releases per event — must sum spots (not count rows) so that
  // couple holds (spots=2) release 2 seats, not 1.
  const perEvent = new Map()
  for (const r of expired) perEvent.set(r.event_id, (perEvent.get(r.event_id) || 0) + (r.spots || 1))

  const stmts = [...perEvent.entries()].map(([eventId, n]) =>
    c.env.DB.prepare(
      'UPDATE events SET current_participants = MAX(current_participants - ?, 0) WHERE id = ?'
    ).bind(n, eventId)
  )
  await c.env.DB.batch(stmts)

  // Reconcile current_participants for all affected events against the ground truth
  // (SUM of spots for active holds). This self-heals any drift from the spots bug.
  const reconcileStmts = [...perEvent.keys()].map(eventId =>
    c.env.DB.prepare(
      `UPDATE events SET current_participants = COALESCE(
        (SELECT SUM(spots) FROM participants WHERE event_id = ? AND status IN ('confirmed','pending')), 0
       ) WHERE id = ?`
    ).bind(eventId, eventId)
  )
  if (reconcileStmts.length) await c.env.DB.batch(reconcileStmts)

  return c.json({
    expired: expired.length,
    events_released: perEvent.size,
    bundles_expired: bundlesExpired,
  })
})

// ── Staging-only QA endpoints (/api/staging/*) ────────────────────────────────
// These exist ONLY when ENVIRONMENT=staging. In production the guard returns 404,
// so the routes effectively don't exist there.
app.use('/staging/*', async (c, next) => {
  if (!isStaging(c)) return c.json({ error: 'Not found' }, 404)
  await next()
})

// Admin fast-entry. Requires BOTH staging (the guard above) AND a matching
// STAGING_ADMIN_TOKEN. Upserts a dummy admin into the staging DB and returns a
// normal admin JWT, so the rest of the app's admin auth runs unchanged. The dummy
// admin's password ('pbkdf2:disabled') can never satisfy verifyPassword, so this
// account is reachable only via this endpoint.
app.post('/staging/admin-login', async c => {
  const provided = c.req.header('x-staging-token')
  if (!c.env.STAGING_ADMIN_TOKEN || !constantTimeEqual(provided, c.env.STAGING_ADMIN_TOKEN)) {
    return c.json({ error: 'Forbidden' }, 403)
  }
  const email = 'qa-admin@staging.local'
  let admin = await c.env.DB.prepare('SELECT id, name, email FROM admins WHERE email = ?').bind(email).first()
  if (!admin) {
    admin = await c.env.DB.prepare(
      "INSERT INTO admins (name, email, password) VALUES ('QA Admin', ?, 'pbkdf2:disabled') RETURNING id, name, email"
    ).bind(email).first()
  }
  const token = await generateToken({ id: admin.id, email: admin.email, name: admin.name }, 'admin', jwtSecret(c.env))
  return c.json({ token, admin })
})

// Scenario generator. Body: { scenario, capacity?, waitlist? }.
// 'full_with_waitlist' → a small-capacity event filled with 'confirmed' rows plus
// N 'waitlisted' rows, so waitlist/overcapacity behavior is testable in one call.
app.post('/staging/seed', async c => {
  const body = await c.req.json().catch(() => ({}))
  const scenario = body.scenario || 'full_with_waitlist'
  if (scenario !== 'full_with_waitlist') return c.json({ error: 'Unknown scenario' }, 400)

  const capacity = Number.isInteger(body.capacity) ? body.capacity : 3
  const waitlist = Number.isInteger(body.waitlist) ? body.waitlist : 10
  const date = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10)   // +7 days

  const ev = await c.env.DB.prepare(
    `INSERT INTO events (title, date, time, location, max_participants, price, current_participants)
     VALUES ('QA: Full + Waitlist', ?, '10:00', 'QA Hall', ?, 0, ?)
     RETURNING id`
  ).bind(date, capacity, capacity).first()

  const stmts = []
  for (let i = 0; i < capacity; i++) {
    stmts.push(c.env.DB.prepare(
      "INSERT INTO participants (event_id, name, email, status, ticket_type, spots, created_at) VALUES (?, ?, ?, 'confirmed', 'single', 1, datetime('now'))"
    ).bind(ev.id, `Confirmed ${i + 1}`, `seed-c${i + 1}@test.local`))
  }
  for (let i = 0; i < waitlist; i++) {
    stmts.push(c.env.DB.prepare(
      "INSERT INTO participants (event_id, name, email, status, ticket_type, spots, created_at) VALUES (?, ?, ?, 'waitlisted', 'single', 1, datetime('now'))"
    ).bind(ev.id, `Waitlisted ${i + 1}`, `seed-w${i + 1}@test.local`))
  }
  await c.env.DB.batch(stmts)

  return c.json({ scenario, event_id: ev.id, capacity, confirmed: capacity, waitlisted: waitlist })
})

// ── Admin auth (/api/auth/*) ──────────────────────────────────────────────────

app.post('/auth/login', async c => {
  const { email, password } = await c.req.json()
  if (!email || !password) return c.json({ error: 'Email and password are required' }, 400)

  const admin = await c.env.DB.prepare('SELECT * FROM admins WHERE email = ?').bind(email.trim().toLowerCase()).first()
  if (!admin || !(await verifyPassword(password, admin.password))) {
    return c.json({ error: 'Invalid email or password' }, 401)
  }
  const token = await generateToken({ id: admin.id, email: admin.email, name: admin.name }, 'admin', jwtSecret(c.env))
  return c.json({ user: { id: admin.id, name: admin.name, email: admin.email }, token })
})

app.get('/auth/me', authMiddleware, async c => {
  const admin = await c.env.DB.prepare('SELECT id, name, email FROM admins WHERE id = ?').bind(c.get('user').id).first()
  if (!admin) return c.json({ error: 'Admin not found' }, 404)
  return c.json(admin)
})

// ── User auth (/api/user-auth/*) — passwordless OTP ───────────────────────────

// Cryptographically-random 6-digit code. (2^32 % 1e6 bias is negligible here.)
function generateOTP() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0')
}

// Validate a Cloudflare Turnstile token server-side. Returns true only on success.
async function verifyTurnstile(token, secret, ip) {
  if (!token) return false
  const form = new URLSearchParams()
  form.set('secret', secret)
  form.set('response', token)
  if (ip) form.set('remoteip', ip)
  try {
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    })
    const data = await resp.json()
    return data.success === true
  } catch {
    return false   // network/parse failure → treat as not verified (fail closed)
  }
}

// Step 1: issue a code. Upserts the user and stashes a 10-minute OTP.
// Always returns a neutral 200 (no email enumeration). The code is logged until
// an email provider is wired — view it with `wrangler pages deployment tail`.
app.post('/user-auth/request-otp', async c => {
  const body = await c.req.json().catch(() => ({}))
  const { email, name } = body
  const turnstileToken = body['cf-turnstile-response'] || body.turnstileToken
  if (!email?.trim()) return c.json({ error: 'Email is required' }, 400)

  // Anti-bot gate: a valid Turnstile token is required before we touch the DB or
  // (later) spend email quota. Fail closed if the secret isn't configured.
  // Skipped in staging so testers don't need a real widget token.
  if (!isStaging(c)) {
    const secret = c.env.TURNSTILE_SECRET_KEY
    if (!secret) return c.json({ error: 'Turnstile is not configured' }, 500)
    const human = await verifyTurnstile(turnstileToken, secret, c.req.header('cf-connecting-ip'))
    if (!human) return c.json({ error: 'Bot verification failed' }, 403)
  }

  const normEmail = email.trim().toLowerCase()

  // 60-second cooldown: a live code with >9 of its 10 minutes left was issued less
  // than a minute ago — refuse to send another and protect our email quota.
  // Skipped in staging so testers can hammer the flow.
  if (!isStaging(c)) {
    const recent = await c.env.DB.prepare(
      `SELECT 1 AS x FROM users
        WHERE email = ? AND otp_code IS NOT NULL AND otp_expires_at > datetime('now', '+9 minutes')`
    ).bind(normEmail).first()
    if (recent) return c.json({ error: 'נא להמתין 60 שניות לפני בקשת קוד חדש.' }, 429)
  }

  const code = generateOTP()

  // Deliver the code. In staging we NEVER touch Brevo — the code is logged and
  // returned in the response (see below) so no real email ever leaves the system.
  if (isStaging(c)) {
    console.log(`[staging-otp] ${normEmail} -> ${code}`)
  } else {
    // Email provider must be configured (fail closed).
    const brevoKey = c.env.BREVO_API_KEY
    if (!brevoKey) return c.json({ error: 'Email service is not configured' }, 500)

    // Deliver via Brevo BEFORE persisting, so a delivery failure doesn't lock the user
    // behind the cooldown holding a code they never received.
    const emailPayload = {
      sender: { name: 'OFARIM', email: 'ofarim.grow@gmail.com' },
      to: [{ email: normEmail }],
      subject: 'קוד הכניסה שלך למערכת עופרים',
      htmlContent: `<div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
                      <h2>שלום${name ? ' ' + name : ''},</h2>
                      <p>קוד הכניסה שלך למערכת עופרים הוא:</p>
                      <h1 style="letter-spacing: 5px; background: #f4f4f5; padding: 10px; display: inline-block; border-radius: 5px;">${code}</h1>
                      <p>הקוד בתוקף ל-10 דקות.</p>
                      <p>אם לא ביקשת קוד זה, אנא התעלם מהודעה זו.</p>
                    </div>`,
    }
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'accept': 'application/json', 'api-key': brevoKey, 'content-type': 'application/json' },
      body: JSON.stringify(emailPayload),
    })
    if (!response.ok) {
      console.error('[Brevo] send failed', response.status, await response.text().catch(() => ''))
      return c.json({ error: 'Failed to send verification email' }, 500)
    }
  }

  // Persist the code (resets the brute-force counter). password '' is a vestigial
  // placeholder — it can never satisfy verifyPassword (needs a 'pbkdf2:' prefix).
  await c.env.DB.prepare(`
    INSERT INTO users (name, email, phone, password, otp_code, otp_expires_at, otp_attempts)
    VALUES (?, ?, '', '', ?, datetime('now', '+10 minutes'), 0)
    ON CONFLICT(email) DO UPDATE SET
      otp_code = excluded.otp_code,
      otp_expires_at = excluded.otp_expires_at,
      otp_attempts = 0,
      name = COALESCE(NULLIF(excluded.name, ''), users.name)
  `).bind(name?.trim() || '', normEmail, code).run()

  // Staging returns the code directly so testers log in without any email.
  return c.json({
    message: 'If that email is valid, a verification code has been sent.',
    ...(isStaging(c) ? { dev_otp: code } : {}),
  }, 200)
})

// Step 2: verify. One atomic statement matches the code, checks expiry, and clears
// the OTP — so a code can't be replayed or used twice even under concurrency.
const MAX_OTP_ATTEMPTS = 5

app.post('/user-auth/verify-otp', async c => {
  const { email, code } = await c.req.json().catch(() => ({}))
  if (!email?.trim() || !code?.toString().trim()) return c.json({ error: 'Email and code are required' }, 400)
  const normEmail = email.trim().toLowerCase()
  const codeStr = code.toString().trim()

  const row = await c.env.DB.prepare(`
    UPDATE users SET otp_attempts = otp_attempts + 1
     WHERE email = ? AND otp_code IS NOT NULL AND otp_expires_at > datetime('now')
     RETURNING id, name, email, phone, otp_code, otp_attempts
  `).bind(normEmail).first()

  if (!row) return c.json({ error: 'Invalid or expired code' }, 401)

  const withinLimit = isStaging(c) ? true : (row.otp_attempts <= MAX_OTP_ATTEMPTS)  // no lockout in staging
  const matches = constantTimeEqual(codeStr, row.otp_code)         // constant-time, not SQL '='

  if (matches && withinLimit) {
    await c.env.DB.prepare('UPDATE users SET otp_code = NULL, otp_expires_at = NULL, otp_attempts = 0 WHERE id = ?')
      .bind(row.id).run()

    // Claim any registrations this person made while logged out: attach their
    // anonymous (user_id IS NULL) live rows to this account, matched by email.
    // OR IGNORE skips a row that would collide with an existing live registration
    // for the same event (partial unique index). Best-effort — never blocks login.
    try {
      await c.env.DB.prepare(
        `UPDATE OR IGNORE participants
            SET user_id = ?
          WHERE user_id IS NULL
            AND status != 'expired'
            AND lower(email) = ?`
      ).bind(row.id, normEmail).run()
    } catch (e) { console.error('[auto-link] failed', e) }

    const token = await generateToken({ id: row.id, email: row.email, name: row.name }, 'user', jwtSecret(c.env))
    return c.json({ user: { id: row.id, name: row.name, email: row.email, phone: row.phone }, token })
  }

  // Wrong code, or the limit has been reached. At/over the cap, burn the code so the
  // attacker must request a fresh one (and pass Turnstile again).
  if (row.otp_attempts >= MAX_OTP_ATTEMPTS) {
    await c.env.DB.prepare('UPDATE users SET otp_code = NULL, otp_expires_at = NULL WHERE id = ?').bind(row.id).run()
  }
  return c.json({ error: 'Invalid or expired code' }, 401)
})

app.get('/user-auth/me', authMiddleware, async c => {
  const user = await c.env.DB.prepare('SELECT id, name, email, phone FROM users WHERE id = ?').bind(c.get('user').id).first()
  if (!user) return c.json({ error: 'User not found' }, 404)
  return c.json(user)
})

// ── Email helper ─────────────────────────────────────────────────────────────

// Returns true when the email was handed to Brevo (or embargoed in staging),
// false when it was not sent. Callers that record delivery (reminder_sent) must
// check this so a failed send is retried instead of being marked done.
async function sendBrevoEmail(env, { to, name, subject, htmlContent }) {
  // Staging outbound-email embargo: never send real mail from the QA sandbox.
  if (env?.ENVIRONMENT === 'staging') {
    console.log(`[staging-email] would send "${subject}" to ${to}`)
    return true
  }
  const brevoKey = env.BREVO_API_KEY
  if (!brevoKey) {
    console.error('[Brevo] BREVO_API_KEY not set, email not sent', subject)
    return false
  }
  const payload = {
    sender: { name: 'OFARIM', email: 'ofarim.grow@gmail.com' },
    to: [{ email: to }],
    subject,
    htmlContent,
  }
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'accept': 'application/json', 'api-key': brevoKey, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) console.error('[Brevo] email failed', subject, res.status, await res.text().catch(() => ''))
  return res.ok
}

// Escape user/admin-supplied text before placing it in email HTML, so a value
// like `<a href=...>` renders as literal text instead of live markup. Plain
// Hebrew/Latin text, spaces and punctuation are untouched — no visible change.
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function eventEmailDetails(ev) {
  const heDate = new Intl.DateTimeFormat('he-IL', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const [y, m, d] = (ev.date || '').split('-').map(Number)
  const dateStr = y ? heDate.format(new Date(y, m - 1, d)) : ev.date
  const timeStr = ev.time ? ` · ${ev.time}${ev.end_time ? '–' + ev.end_time : ''}` : ''
  const locationStr = ev.location ? ` · ${ev.location}` : ''
  return escapeHtml(`${dateStr}${timeStr}${locationStr}`)
}

function buildConfirmationEmail(ev, participantName) {
  const details = eventEmailDetails(ev)
  return `<div dir="rtl" style="font-family:Arial,sans-serif;text-align:right;max-width:520px;margin:0 auto;">
    <h2 style="color:#152020;">שלום ${escapeHtml(participantName)},</h2>
    <p>ההרשמה שלך לאירוע <strong>${escapeHtml(ev.title)}</strong> אושרה!</p>
    <p style="color:#555;">${details}</p>
    ${ev.confirmation_message ? `<div style="margin:20px 0;padding:16px;background:#f8f9fa;border-right:4px solid #152020;">${escapeHtml(ev.confirmation_message).replace(/\n/g,'<br>')}</div>` : ''}
    <p style="color:#999;font-size:12px;margin-top:24px;">עופרים — ofarim.pages.dev</p>
  </div>`
}

// Israel's UTC offset (in minutes) at a given instant — +120 in winter (IST),
// +180 in summer (IDT). The Workers runtime has no local timezone of its own
// (everything is UTC), and event date/time fields are entered by the admin as
// Israel wall-clock time with no timezone marker, so every place that needs to
// know "how long until this event, really" must convert through this first.
// Previously this offset was silently dropped (Israel-local strings compared
// directly against UTC), which delayed reminders by ~2-3h — see 2026-08-12
// incident: 3 confirmed participants got their reminder ~3h20m-3h50m later
// than the intended 24h-before mark.
function jerusalemOffsetMinutes(utcInstant) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jerusalem', timeZoneName: 'shortOffset',
  }).formatToParts(utcInstant)
  const m = (parts.find(p => p.type === 'timeZoneName')?.value || 'GMT+3').match(/GMT([+-])(\d+)(?::(\d+))?/)
  if (!m) return 180 // fallback: summer (IDT) default
  const sign = m[1] === '-' ? -1 : 1
  return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10))
}

// Converts a 'YYYY-MM-DD' + 'HH:MM' pair — entered as Israel local time, as the
// admin sees it in the form — into the correct absolute UTC Date instant.
// DST-aware (uses the real offset for that specific date, not a fixed +3).
function israelLocalToUTC(dateStr, timeStr) {
  const naiveAsUTC = new Date(`${dateStr}T${timeStr || '00:00'}:00Z`) // numbers taken at face value as UTC first
  const offsetMin = jerusalemOffsetMinutes(naiveAsUTC)
  return new Date(naiveAsUTC.getTime() - offsetMin * 60_000) // shift back to the real UTC instant
}

// Today's date (YYYY-MM-DD) in Israel local time — for comparing against event
// dates, which are entered in Israel local time. Using UTC's own date here would
// flip "today" a few hours early/late around midnight Israel time.
function todayInIsrael() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date())
}

// "היום" if the event's date is today in Israel, otherwise "מחר" — covers both
// the normal 24h-ahead cron send and an immediate send for a same-day,
// last-minute confirmation (where "tomorrow" would be wrong).
function reminderTimingLabel(dateStr) {
  return dateStr === todayInIsrael() ? 'היום' : 'מחר'
}

// Hours from now until the event's start (date + time, '00:00' if time is unset),
// correctly converting the Israel-local date/time to a real UTC instant first.
// Used to decide whether a just-confirmed registration is inside the 24h reminder
// window and needs its reminder sent immediately, since the cron sweep already
// passed that mark and won't catch it.
function hoursUntilEventStart(dateStr, timeStr) {
  const start = israelLocalToUTC(dateStr, timeStr)
  return (start.getTime() - Date.now()) / 3_600_000
}

function buildReminderEmail(ev, participantName) {
  const details = eventEmailDetails(ev)
  const timing = reminderTimingLabel(ev.date)
  return `<div dir="rtl" style="font-family:Arial,sans-serif;text-align:right;max-width:520px;margin:0 auto;">
    <h2 style="color:#152020;">שלום ${escapeHtml(participantName)},</h2>
    <p>תזכורת — האירוע <strong>${escapeHtml(ev.title)}</strong> מתקיים <strong>${timing}</strong>!</p>
    <p style="color:#555;">${details}</p>
    ${ev.reminder_message ? `<div style="margin:20px 0;padding:16px;background:#f8f9fa;border-right:4px solid #152020;">${escapeHtml(ev.reminder_message).replace(/\n/g,'<br>')}</div>` : ''}
    <p style="color:#999;font-size:12px;margin-top:24px;">עופרים — ofarim.pages.dev</p>
  </div>`
}

// Sends the 24h reminder to one confirmed participant right now and marks it sent.
// Shared by the cron sweep and by the immediate "confirmed inside the 24h window"
// paths in /register and /confirm-payment, so both stay in sync with the same
// eligibility rule (a reminder_message must be set) and never double-send thanks
// to reminder_sent. reminder_sent is only set when the send actually succeeded,
// so a Brevo failure (quota, outage, bad key) is retried by the next hourly
// sweep instead of the participant silently never getting a reminder.
// Returns true when the reminder was sent.
async function sendReminderNow(env, ev, participant) {
  if (!ev.reminder_message || !participant.email) return false
  const sent = await sendBrevoEmail(env, {
    to: participant.email,
    name: participant.name,
    subject: `תזכורת — ${ev.title} ${reminderTimingLabel(ev.date)}`,
    htmlContent: buildReminderEmail(ev, participant.name),
  }).catch(e => { console.error('[reminder] send threw', e); return false })
  if (!sent) return false
  await env.DB.prepare('UPDATE participants SET reminder_sent = 1 WHERE id = ?').bind(participant.id).run()
  return true
}

// Admin notification sent to ofarim.grow@gmail.com on every new registration —
// including pending (unpaid) and waitlist. Includes event, registrant name,
// status, and contact.
function buildAdminNotifyEmail(ev, p, status) {
  const details = eventEmailDetails(ev)
  const statusHe = status === 'confirmed' ? 'מאושר'
    : status === 'pending' ? 'ממתין לתשלום'
    : status === 'waitlisted' ? 'רשימת המתנה'
    : status
  return `<div dir="rtl" style="font-family:Arial,sans-serif;text-align:right;max-width:520px;margin:0 auto;">
    <h2 style="color:#152020;">הרשמה חדשה לאירוע</h2>
    <p><strong>אירוע:</strong> ${escapeHtml(ev.title)}</p>
    <p style="color:#555;">${details}</p>
    <p><strong>שם הנרשם:</strong> ${escapeHtml(p.name)}</p>
    <p><strong>סטטוס:</strong> ${statusHe}</p>
    ${p.phone ? `<p><strong>טלפון:</strong> ${escapeHtml(p.phone)}</p>` : ''}
    ${p.email ? `<p><strong>אימייל:</strong> ${escapeHtml(p.email)}</p>` : ''}
    <p style="color:#999;font-size:12px;margin-top:24px;">עופרים — ofarim.pages.dev</p>
  </div>`
}

// ── Event helper ──────────────────────────────────────────────────────────────

// Prices are stored in agorot (1 ILS = 100 agorot) to stay integer-exact for
// external payment gateways. The admin UI works in ILS; convert on the way in.
function ilsToAgorot(ils) {
  const n = Number(ils)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n * 100)
}

// Segmented active counts from an already-fetched participant list (expired excluded).
// Uses SUM of spots so couple registrations (spots=2) count as 2 held seats.
function segmentCounts(participants) {
  const sumSpots = (status) =>
    participants.filter(p => p.status === status).reduce((s, p) => s + (p.spots || 1), 0)
  const confirmed_count = sumSpots('confirmed')
  const pending_count   = sumSpots('pending')
  const waitlist_count  = sumSpots('waitlisted')
  return { confirmed_count, pending_count, waitlist_count, participant_count: confirmed_count + pending_count }
}

function withCounts(_db, event) {
  // current_participants is the authoritative held-seat counter (pending + confirmed),
  // maintained atomically at registration / sweep time — no per-event COUNT needed.
  const held = event.current_participants ?? 0
  return {
    ...event,
    participant_count: held,
    spots_left: event.max_participants > 0 ? Math.max(0, event.max_participants - held) : null,
  }
}

// Promotes the first waiter of an event into a real hold, if the freed capacity
// fits their ticket. Shared by single-event and bundle cancellation so both
// release seats the same way.
async function promoteFirstWaiter(db, eventId) {
  const waiter = await db.prepare(
    "SELECT id, spots FROM participants WHERE event_id = ? AND status = 'waitlisted' ORDER BY created_at LIMIT 1"
  ).bind(eventId).first()
  if (!waiter) return null

  const waiterSpots = waiter.spots || 1
  const ev = await db.prepare('SELECT price, couple_price, max_participants, current_participants FROM events WHERE id = ?').bind(eventId).first()
  const isFree = (waiterSpots > 1 ? (ev?.couple_price ?? 0) : (ev?.price ?? 0)) <= 0
  const promoted = await db.prepare(
    `UPDATE events SET current_participants = current_participants + ?
      WHERE id = ? AND (max_participants = 0 OR current_participants + ? <= max_participants)
      RETURNING id`
  ).bind(waiterSpots, eventId, waiterSpots).first()
  if (!promoted) return null

  await db.prepare('UPDATE participants SET status = ? WHERE id = ?')
    .bind(isFree ? 'confirmed' : 'pending', waiter.id).run()
  return waiter.id
}

// ── Bundle (series) helpers ───────────────────────────────────────────────────

// Every event of a bundle, in running order, with the capacity fields the
// availability rules below need.
const BUNDLE_EVENTS_SQL = `
  SELECT e.id, e.title, e.date, e.time, e.end_time, e.location, e.color,
         e.max_participants, e.current_participants, e.price, e.registration_closed
    FROM bundle_events be
    JOIN events e ON e.id = be.event_id
   WHERE be.bundle_id = ?
   ORDER BY e.date, e.time`

// Why an event blocks its whole series from being sold, or '' if it doesn't.
// A series is only purchasable while EVERY event in it is still purchasable —
// the same all-or-nothing rule the registration transaction enforces.
function bundleEventBlocker(ev, today) {
  if (ev.registration_closed) return 'closed'
  if (ev.date < today) return 'past'
  const spotsLeft = ev.max_participants > 0 ? ev.max_participants - (ev.current_participants ?? 0) : null
  if (spotsLeft !== null && spotsLeft < 1) return 'full'
  return ''
}

// Shapes one bundle + its events into the object the UI consumes: per-event
// spots_left, the undiscounted total to price the saving against, and the
// availability of the series as a whole.
function shapeBundle(bundle, events) {
  const today = todayInIsrael()
  const list = events.map(e => ({
    ...e,
    spots_left: e.max_participants > 0 ? Math.max(0, e.max_participants - (e.current_participants ?? 0)) : null,
  }))

  const originalTotal = list.reduce((sum, e) => sum + (e.price || 0), 0)
  const blocked = list.find(e => bundleEventBlocker(e, today))
  // Seats available for the series = the scarcest event in it (uncapped events
  // don't constrain it). null when no event in the series is capped at all.
  const spotsLeft = list.reduce((min, e) =>
    e.spots_left === null ? min : (min === null ? e.spots_left : Math.min(min, e.spots_left)), null)

  return {
    ...bundle,
    events: list,
    events_count: list.length,
    original_total: originalTotal,
    savings: Math.max(0, originalTotal - (bundle.price || 0)),
    spots_left: spotsLeft,
    sold_out: !!blocked || !!bundle.registration_closed || list.length === 0,
    blocked_by: blocked ? { id: blocked.id, title: blocked.title, reason: bundleEventBlocker(blocked, today) } : null,
    first_date: list.length ? list[0].date : null,
    last_date: list.length ? list[list.length - 1].date : null,
  }
}

function bundleEmailList(events) {
  return events.map(e => `<li style="margin-bottom:6px;"><strong>${escapeHtml(e.title)}</strong><br>
    <span style="color:#555;font-size:13px;">${eventEmailDetails(e)}</span></li>`).join('')
}

function buildBundleConfirmationEmail(bundle, events, participantName) {
  return `<div dir="rtl" style="font-family:Arial,sans-serif;text-align:right;max-width:520px;margin:0 auto;">
    <h2 style="color:#152020;">שלום ${escapeHtml(participantName)},</h2>
    <p>ההרשמה שלך לסדרה <strong>${escapeHtml(bundle.title)}</strong> אושרה!</p>
    <p>המקום שלך שמור בכל ${events.length} המפגשים:</p>
    <ul style="padding-right:18px;">${bundleEmailList(events)}</ul>
    ${bundle.confirmation_message ? `<div style="margin:20px 0;padding:16px;background:#f8f9fa;border-right:4px solid #152020;">${escapeHtml(bundle.confirmation_message).replace(/\n/g,'<br>')}</div>` : ''}
    <p style="color:#999;font-size:12px;margin-top:24px;">עופרים — ofarim.pages.dev</p>
  </div>`
}

function buildBundleAdminNotifyEmail(bundle, events, p, status) {
  const statusHe = status === 'confirmed' ? 'מאושר' : status === 'pending' ? 'ממתין לתשלום' : status
  return `<div dir="rtl" style="font-family:Arial,sans-serif;text-align:right;max-width:520px;margin:0 auto;">
    <h2 style="color:#152020;">הרשמה חדשה לסדרה</h2>
    <p><strong>סדרה:</strong> ${escapeHtml(bundle.title)} (${events.length} מפגשים)</p>
    <ul style="padding-right:18px;">${bundleEmailList(events)}</ul>
    <p><strong>שם הנרשם:</strong> ${escapeHtml(p.name)}</p>
    <p><strong>סטטוס:</strong> ${statusHe}</p>
    <p><strong>מחיר הסדרה:</strong> ₪${((bundle.price || 0) / 100).toFixed(2).replace(/\.00$/, '')}</p>
    ${p.phone ? `<p><strong>טלפון:</strong> ${escapeHtml(p.phone)}</p>` : ''}
    ${p.email ? `<p><strong>אימייל:</strong> ${escapeHtml(p.email)}</p>` : ''}
    <p style="color:#999;font-size:12px;margin-top:24px;">עופרים — ofarim.pages.dev</p>
  </div>`
}

// ── Public events (/api/events/public, /api/events/my-events, /:id/*) ────────

app.get('/events/public', async c => {
  const { month, year } = c.req.query()

  // Conditional aggregation: one query returns each event plus its active counts.
  // Uses SUM(spots) so couple registrations (spots=2) count as 2 held seats.
  // 'expired' rows are never summed, so they're excluded from every count.
  const base = `
    SELECT e.id, e.title, e.date, e.time, e.end_time, e.description, e.location, e.color,
           e.max_participants, e.price, e.current_participants, e.allow_couples, e.couple_price, e.payment_link, e.registration_closed,
           COALESCE(SUM(CASE WHEN p.status = 'confirmed'  THEN p.spots ELSE 0 END), 0) AS confirmed_count,
           COALESCE(SUM(CASE WHEN p.status = 'pending'    THEN p.spots ELSE 0 END), 0) AS pending_count,
           COALESCE(SUM(CASE WHEN p.status = 'waitlisted' THEN p.spots ELSE 0 END), 0) AS waitlist_count
      FROM events e
      LEFT JOIN participants p ON p.event_id = e.id`

  let stmt
  if (month && year) {
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`
    const endMonth = parseInt(month) === 12 ? 1 : parseInt(month) + 1
    const endYear = parseInt(month) === 12 ? parseInt(year) + 1 : parseInt(year)
    const endDate = `${endYear}-${String(endMonth).padStart(2, '0')}-01`
    stmt = c.env.DB.prepare(base + ' WHERE e.date >= ? AND e.date < ? GROUP BY e.id ORDER BY e.date, e.time').bind(startDate, endDate)
  } else {
    stmt = c.env.DB.prepare(base + ' GROUP BY e.id ORDER BY e.date, e.time')
  }

  const { results } = await stmt.all()
  return c.json(results.map(e => withCounts(null, e)))
})

app.get('/events/my-events', authMiddleware, async c => {
  // Expose THIS user's registration status per event (confirmed/pending/waitlisted).
  // Expired holds are hidden.
  // bundle_id / bundle_title are non-null when the seat came from a series
  // purchase, so the dashboard can label it and route cancellation to the series.
  const { results: events } = await c.env.DB.prepare(`
    SELECT e.*, p.status AS registration_status, p.created_at AS registered_at, p.id AS participant_id,
           p.bundle_registration_id, b.id AS bundle_id, b.title AS bundle_title
    FROM participants p
    JOIN events e ON e.id = p.event_id
    LEFT JOIN bundle_registrations br ON br.id = p.bundle_registration_id
    LEFT JOIN bundles b ON b.id = br.bundle_id
    WHERE p.user_id = ? AND p.status != 'expired'
    ORDER BY e.date DESC, e.time DESC
  `).bind(c.get('user').id).all()

  return c.json(events.map(e => withCounts(null, e)))
})

app.get('/events/:id/calendar.ics', async c => {
  const event = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(c.req.param('id')).first()
  if (!event) return c.json({ error: 'Event not found' }, 404)

  const fmt = (date, time) => {
    const d = date.replace(/-/g, '')
    if (!time) return d
    return `${d}T${time.replace(/:/g, '').padEnd(6, '0')}`
  }
  const dtStart = fmt(event.date, event.time)
  const dtEnd = event.end_time ? fmt(event.date, event.end_time) : dtStart
  const escIcs = s => (s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n')

  let ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Ofarim//Events//EN\r\nBEGIN:VEVENT\r\nUID:event-${event.id}@ofarim\r\n`
  ics += event.time ? `DTSTART:${dtStart}\r\nDTEND:${dtEnd}\r\n` : `DTSTART;VALUE=DATE:${dtStart}\r\n`
  ics += `SUMMARY:${escIcs(event.title)}\r\n`
  if (event.description) ics += `DESCRIPTION:${escIcs(event.description)}\r\n`
  if (event.location) ics += `LOCATION:${escIcs(event.location)}\r\n`
  ics += `END:VEVENT\r\nEND:VCALENDAR\r\n`

  return new Response(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${event.title.replace(/[^a-zA-Z0-9֐-׿ ]/g, '')}.ics"`,
    },
  })
})

app.post('/events/:id/register', optionalAuthMiddleware, async c => {
  // Anti-IDOR: deliberately destructure only profile fields. Any `user_id`
  // (or `id`) sent in the body is ignored — ownership comes from the JWT alone.
  const { name, phone, email, ticket_type: rawTicketType, notes } = await c.req.json()
  if (!name?.trim()) return c.json({ error: 'Name is required' }, 400)

  const ticketType = rawTicketType === 'couple' ? 'couple' : 'single'
  const spots = ticketType === 'couple' ? 2 : 1

  const event = await c.env.DB.prepare(
    'SELECT id, title, date, time, end_time, location, max_participants, price, allow_couples, couple_price, confirmation_message, reminder_message, registration_closed FROM events WHERE id = ?'
  ).bind(c.req.param('id')).first()
  if (!event) return c.json({ error: 'Event not found' }, 404)
  if (event.registration_closed) return c.json({ error: 'ההרשמה לאירוע זה סגורה.' }, 400)

  const today = new Date().toISOString().slice(0, 10)
  if (event.date < today) return c.json({ error: 'לא ניתן להירשם לאירוע שכבר עבר.' }, 400)

  // Reject couple ticket if the event doesn't allow it.
  if (ticketType === 'couple' && !event.allow_couples) {
    return c.json({ error: 'אירוע זה אינו מאפשר הרשמה זוגית.' }, 400)
  }

  // For couple tickets use couple_price; single tickets use the regular price.
  const effectivePrice = ticketType === 'couple' ? (event.couple_price ?? 0) : (event.price ?? 0)
  const isFree = effectivePrice <= 0

  // Ownership comes from the trusted JWT id only; anonymous registration stores NULL.
  const userId = c.get('user')?.id ?? null

  // Reject duplicates among still-active rows. An 'expired' hold does NOT block a
  // retry, so a user whose Bit window lapsed can register again.
  if (userId) {
    const dup = await c.env.DB.prepare(
      "SELECT id FROM participants WHERE event_id = ? AND user_id = ? AND status != 'expired'"
    ).bind(event.id, userId).first()
    if (dup) return c.json({ error: 'אתה כבר רשום לאירוע זה.' }, 409)
  } else if (phone) {
    const dup = await c.env.DB.prepare(
      "SELECT id FROM participants WHERE event_id = ? AND name = ? AND phone = ? AND status != 'expired'"
    ).bind(event.id, name.trim(), phone.trim()).first()
    if (dup) return c.json({ error: 'אתה כבר רשום לאירוע זה.' }, 409)
  }

  // ── Atomic seat hold ────────────────────────────────────────────────────────
  // Single conditional UPDATE: increment by `spots` (1 or 2) only when enough
  // room remains, so overbooking is impossible even under concurrent requests.
  // max_participants = 0 means unlimited; the hold always succeeds there.
  const held = await c.env.DB.prepare(
    `UPDATE events
        SET current_participants = current_participants + ?
      WHERE id = ?
        AND (max_participants = 0 OR current_participants + ? <= max_participants)
      RETURNING id`
  ).bind(spots, event.id, spots).first()

  // Free events skip the Bit hold: a secured seat is confirmed immediately.
  // Paid events get a 'pending' hold the sweeper can expire after 12 hours.
  const status = held ? (isFree ? 'confirmed' : 'pending') : 'waitlisted'

  let participantId
  try {
    const inserted = await c.env.DB.prepare(
      "INSERT INTO participants (event_id, name, phone, email, user_id, status, ticket_type, spots, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))"
    ).bind(event.id, name.trim(), phone?.trim() || '', email?.trim() || '', userId, status, ticketType, spots, notes?.trim() || null).run()
    participantId = inserted.meta.last_row_id
  } catch (err) {
    // UNIQUE constraint on (event_id, user_id) fired — concurrent duplicate.
    // The seat counter was already incremented above; undo it (by spots) so the cap stays accurate.
    if (err?.message?.includes('UNIQUE constraint failed')) {
      if (held) {
        await c.env.DB.prepare(
          'UPDATE events SET current_participants = MAX(0, current_participants - ?) WHERE id = ?'
        ).bind(spots, event.id).run().catch(() => {})
      }
      return c.json({ error: 'אתה כבר רשום לאירוע זה.' }, 409)
    }
    throw err
  }

  // Notify the admin of every new registration — confirmed, pending (unpaid) AND
  // waitlisted. Best-effort: a mail failure must never break the registration.
  // Embargoed in staging (sendBrevoEmail logs instead of sending).
  try {
    await sendBrevoEmail(c.env, {
      to: 'ofarim.grow@gmail.com',
      name: 'OFARIM',
      subject: `הרשמה חדשה — ${event.title}`,
      htmlContent: buildAdminNotifyEmail(
        event,
        { name: name.trim(), email: email?.trim() || '', phone: phone?.trim() || '' },
        status
      ),
    })
  } catch (e) { console.error('[admin-notify] failed', e) }

  if (held) {
    if (isFree) {
      // Send confirmation email for free (instantly confirmed) registrations
      if (email?.trim() && event.confirmation_message) {
        await sendBrevoEmail(c.env, {
          to: email.trim(),
          name: name.trim(),
          subject: `אישור הרשמה — ${event.title}`,
          htmlContent: buildConfirmationEmail(event, name.trim()),
        })
      }
      // Registered inside the 24h reminder window — the cron sweep already passed
      // that mark for this event, so send the reminder right now instead of never.
      if (hoursUntilEventStart(event.date, event.time) <= 24) {
        await sendReminderNow(c.env, event, { id: participantId, name: name.trim(), email: email?.trim() || '' })
      }
      return c.json({ status: 'confirmed', message: 'נרשמת בהצלחה! המקום שלך מאושר.' }, 200)
    }
    return c.json({ status: 'pending', message: 'המקום שמור. יש לך 12 שעות לסיים את התשלום.' }, 200)
  }
  return c.json({ status: 'waitlisted', message: 'האירוע מלא. נוספת לרשימת ההמתנה.' }, 200)
})

// Cancel own registration. Releases the seat and promotes the first waiter if any.
app.delete('/events/:id/cancel-registration', authMiddleware, async c => {
  const userId = c.get('user').id
  const eventId = c.req.param('id')

  const participant = await c.env.DB.prepare(
    "SELECT id, status, spots, bundle_registration_id FROM participants WHERE event_id = ? AND user_id = ? AND status != 'expired'"
  ).bind(eventId, userId).first()

  if (!participant) return c.json({ error: 'לא נמצאה הרשמה פעילה' }, 404)

  // A seat booked as part of a series can't be dropped on its own — the series
  // is sold and priced as one unit, so it's cancelled as one unit.
  if (participant.bundle_registration_id) {
    const br = await c.env.DB.prepare(
      'SELECT bundle_id FROM bundle_registrations WHERE id = ?'
    ).bind(participant.bundle_registration_id).first()
    return c.json({
      error: 'הרשמה זו היא חלק מסדרה. ניתן לבטל את הסדרה כולה, לא מפגש בודד.',
      bundle_id: br?.bundle_id ?? null,
    }, 409)
  }

  const canceledSpots = participant.spots || 1

  await c.env.DB.prepare('DELETE FROM participants WHERE id = ?').bind(participant.id).run()

  if (participant.status === 'confirmed' || participant.status === 'pending') {
    // Decrement by the number of spots the canceled booking held (1 or 2).
    await c.env.DB.prepare(
      'UPDATE events SET current_participants = MAX(0, current_participants - ?) WHERE id = ?'
    ).bind(canceledSpots, eventId).run()

    // Promote first waiter whose spots fit within the newly freed capacity.
    await promoteFirstWaiter(c.env.DB, eventId)
  }

  return c.json({ message: 'ההרשמה בוטלה בהצלחה' })
})

// Confirm a pending hold once payment clears. Auth: admin JWT OR webhook secret.
// The seat was already counted at hold time, so confirming changes no counter.
app.post('/events/:id/confirm-payment', async c => {
  const auth = await isAdminOrWebhook(c)
  if (!auth.ok) return c.json({ error: 'Forbidden' }, 403)

  const body = await c.req.json().catch(() => ({}))
  const participantId = body.participant_id
  if (!participantId) return c.json({ error: 'participant_id is required' }, 400)

  // Only a still-pending hold for this event can be confirmed. An expired/invalid
  // hold (or wrong event) updates zero rows → 400.
  const updated = await c.env.DB.prepare(
    `UPDATE participants
        SET status = 'confirmed'
      WHERE id = ? AND event_id = ? AND status = 'pending'
      RETURNING id, name, email`
  ).bind(participantId, c.req.param('id')).first()

  if (!updated) return c.json({ error: 'Hold expired or invalid' }, 400)

  // Send confirmation email for paid registrations confirmed by admin
  if (updated.email) {
    const ev = await c.env.DB.prepare(
      'SELECT title, date, time, end_time, location, confirmation_message, reminder_message FROM events WHERE id = ?'
    ).bind(c.req.param('id')).first()
    if (ev?.confirmation_message) {
      await sendBrevoEmail(c.env, {
        to: updated.email,
        name: updated.name,
        subject: `אישור הרשמה — ${ev.title}`,
        htmlContent: buildConfirmationEmail(ev, updated.name),
      })
    }
    // Confirmed inside the 24h reminder window (e.g. payment cleared last-minute)
    // — the cron sweep already passed that mark, so send the reminder right now.
    if (ev && hoursUntilEventStart(ev.date, ev.time) <= 24) {
      await sendReminderNow(c.env, ev, { id: updated.id, name: updated.name, email: updated.email })
    }
  }

  return c.json({ message: 'Payment confirmed', participant_id: updated.id }, 200)
})

// ── Admin events (/api/events) ────────────────────────────────────────────────

app.get('/events', adminMiddleware, async c => {
  const { month, year } = c.req.query()
  let events

  if (month && year) {
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`
    const endMonth = parseInt(month) === 12 ? 1 : parseInt(month) + 1
    const endYear = parseInt(month) === 12 ? parseInt(year) + 1 : parseInt(year)
    const endDate = `${endYear}-${String(endMonth).padStart(2, '0')}-01`
    const { results } = await c.env.DB.prepare('SELECT * FROM events WHERE date >= ? AND date < ? ORDER BY date, time').bind(startDate, endDate).all()
    events = results
  } else {
    const { results } = await c.env.DB.prepare('SELECT * FROM events ORDER BY date, time').all()
    events = results
  }

  const enriched = await Promise.all(events.map(async e => {
    const { results: participants } = await c.env.DB.prepare(
      "SELECT * FROM participants WHERE event_id = ? AND status != 'expired' ORDER BY created_at"
    ).bind(e.id).all()
    return { ...e, participants, ...segmentCounts(participants) }
  }))
  return c.json(enriched)
})

app.get('/events/:id', adminMiddleware, async c => {
  const event = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(c.req.param('id')).first()
  if (!event) return c.json({ error: 'Event not found' }, 404)
  const { results: participants } = await c.env.DB.prepare(
    "SELECT * FROM participants WHERE event_id = ? AND status != 'expired' ORDER BY created_at"
  ).bind(event.id).all()
  return c.json({ ...event, participants, ...segmentCounts(participants) })
})

app.post('/events', adminMiddleware, async c => {
  const { title, date, time, end_time, description, location, color, max_participants, price, allow_couples, couple_price, payment_link, confirmation_message, reminder_message, registration_closed } = await c.req.json()
  if (!title?.trim()) return c.json({ error: 'Title is required' }, 400)
  if (title.length > 255) return c.json({ error: 'Title must be less than 255 characters' }, 400)
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ error: 'Date required (YYYY-MM-DD)' }, 400)

  const result = await c.env.DB.prepare(
    'INSERT INTO events (title, date, time, end_time, description, location, color, max_participants, price, allow_couples, couple_price, payment_link, confirmation_message, reminder_message, registration_closed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(title.trim(), date, time || '', end_time || '', description || '', location || '', color || '#3498db', max_participants || 0, ilsToAgorot(price), allow_couples ? 1 : 0, ilsToAgorot(couple_price), payment_link?.trim() || null, confirmation_message?.trim() || null, reminder_message?.trim() || null, registration_closed ? 1 : 0).run()

  const event = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(result.meta.last_row_id).first()
  return c.json({ ...event, participants: [], participant_count: 0 }, 201)
})

app.put('/events/:id', adminMiddleware, async c => {
  const existing = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(c.req.param('id')).first()
  if (!existing) return c.json({ error: 'Event not found' }, 404)

  const { title, date, time, end_time, description, location, color, max_participants, price, allow_couples, couple_price, payment_link, confirmation_message, reminder_message, registration_closed } = await c.req.json()
  await c.env.DB.prepare(
    'UPDATE events SET title=?, date=?, time=?, end_time=?, description=?, location=?, color=?, max_participants=?, price=?, allow_couples=?, couple_price=?, payment_link=?, confirmation_message=?, reminder_message=?, registration_closed=? WHERE id=?'
  ).bind(
    title !== undefined ? title.trim() : existing.title,
    date || existing.date,
    time !== undefined ? time : existing.time,
    end_time !== undefined ? end_time : existing.end_time,
    description !== undefined ? description : existing.description,
    location !== undefined ? location : existing.location,
    color || existing.color,
    max_participants !== undefined ? max_participants : existing.max_participants,
    price !== undefined ? ilsToAgorot(price) : existing.price,
    allow_couples !== undefined ? (allow_couples ? 1 : 0) : existing.allow_couples,
    couple_price !== undefined ? ilsToAgorot(couple_price) : existing.couple_price,
    payment_link !== undefined ? (payment_link?.trim() || null) : existing.payment_link,
    confirmation_message !== undefined ? (confirmation_message?.trim() || null) : existing.confirmation_message,
    reminder_message !== undefined ? (reminder_message?.trim() || null) : existing.reminder_message,
    registration_closed !== undefined ? (registration_closed ? 1 : 0) : existing.registration_closed,
    c.req.param('id')
  ).run()

  const event = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(c.req.param('id')).first()
  const { results: participants } = await c.env.DB.prepare('SELECT * FROM participants WHERE event_id = ?').bind(event.id).all()
  return c.json({ ...event, participants, participant_count: participants.length })
})

app.delete('/events/:id', adminMiddleware, async c => {
  const existing = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(c.req.param('id')).first()
  if (!existing) return c.json({ error: 'Event not found' }, 404)
  await c.env.DB.prepare('DELETE FROM events WHERE id = ?').bind(c.req.param('id')).run()
  return c.json({ message: 'Event deleted successfully' })
})

app.delete('/events/:id/participants/:pid', adminMiddleware, async c => {
  const participant = await c.env.DB.prepare('SELECT * FROM participants WHERE id = ? AND event_id = ?').bind(c.req.param('pid'), c.req.param('id')).first()
  if (!participant) return c.json({ error: 'Participant not found' }, 404)
  await c.env.DB.prepare('DELETE FROM participants WHERE id = ?').bind(c.req.param('pid')).run()
  return c.json({ message: 'Participant removed' })
})

// ── Bundles / Series (/api/bundles) ───────────────────────────────────────────
// A bundle groups several existing events and sells them as one "סדרה" at a
// single discounted total. Registering holds a seat in EVERY event at once, in
// one transaction — all of them or none (see /bundles/:id/register).
//
// NOTE: '/bundles/public' MUST stay registered before '/bundles/:id', or Hono
// would match the literal path against the admin-only :id route.

app.get('/bundles/public', async c => {
  const { results: bundles } = await c.env.DB.prepare(
    'SELECT * FROM bundles ORDER BY created_at DESC'
  ).all()
  if (!bundles.length) return c.json([])

  const today = todayInIsrael()
  const shaped = []
  for (const b of bundles) {
    const { results: events } = await c.env.DB.prepare(BUNDLE_EVENTS_SQL).bind(b.id).all()
    if (!events.length) continue                       // empty series — nothing to sell
    const bundle = shapeBundle(b, events)
    // Hide a series only once it is entirely in the past. A partly-past one stays
    // visible (as sold out) so a shared link doesn't dead-end.
    if (bundle.last_date && bundle.last_date < today) continue
    shaped.push(bundle)
  }
  return c.json(shaped)
})

app.post('/bundles/:id/register', optionalAuthMiddleware, async c => {
  // Anti-IDOR: same rule as single-event registration — only profile fields are
  // read from the body; ownership comes from the JWT alone.
  const { name, phone, email, notes } = await c.req.json()
  if (!name?.trim()) return c.json({ error: 'Name is required' }, 400)

  const bundleId = c.req.param('id')
  const bundle = await c.env.DB.prepare('SELECT * FROM bundles WHERE id = ?').bind(bundleId).first()
  if (!bundle) return c.json({ error: 'Bundle not found' }, 404)
  if (bundle.registration_closed) return c.json({ error: 'ההרשמה לסדרה זו סגורה.' }, 400)

  const { results: events } = await c.env.DB.prepare(BUNDLE_EVENTS_SQL).bind(bundleId).all()
  if (!events.length) return c.json({ error: 'לסדרה זו לא משויכים מפגשים.' }, 400)

  // Pre-flight availability check. The transaction below is what actually
  // guarantees all-or-nothing under concurrency; this pass exists only to return
  // a precise Hebrew reason instead of a bare rollback.
  const today = todayInIsrael()
  const blocked = events.find(e => bundleEventBlocker(e, today))
  if (blocked) {
    const reason = bundleEventBlocker(blocked, today)
    const why = reason === 'full' ? 'מלא' : reason === 'past' ? 'כבר עבר' : 'סגור להרשמה'
    return c.json({ error: `לא ניתן להירשם לסדרה — המפגש "${blocked.title}" ${why}.`, blocked_event_id: blocked.id }, 409)
  }

  const userId = c.get('user')?.id ?? null

  // Duplicate guards. An 'expired' hold never blocks a retry, matching the
  // single-event rule, so a lapsed payment window can be re-attempted.
  if (userId) {
    const dupBundle = await c.env.DB.prepare(
      "SELECT id FROM bundle_registrations WHERE bundle_id = ? AND user_id = ? AND status != 'expired'"
    ).bind(bundleId, userId).first()
    if (dupBundle) return c.json({ error: 'את כבר רשומה לסדרה זו.' }, 409)

    // A pre-existing single-event registration would violate
    // uniq_participants_user_event_active and abort the batch — say so plainly.
    const dupEvent = await c.env.DB.prepare(
      `SELECT e.title FROM participants p
         JOIN events e ON e.id = p.event_id
        WHERE p.user_id = ? AND p.status != 'expired'
          AND p.event_id IN (SELECT event_id FROM bundle_events WHERE bundle_id = ?)
        LIMIT 1`
    ).bind(userId, bundleId).first()
    if (dupEvent) {
      return c.json({ error: `את כבר רשומה למפגש "${dupEvent.title}" מתוך הסדרה. לשדרוג לסדרה המלאה יש לפנות אלינו.` }, 409)
    }
  } else if (phone) {
    const dup = await c.env.DB.prepare(
      "SELECT id FROM bundle_registrations WHERE bundle_id = ? AND name = ? AND phone = ? AND status != 'expired'"
    ).bind(bundleId, name.trim(), phone.trim()).first()
    if (dup) return c.json({ error: 'את כבר רשומה לסדרה זו.' }, 409)
  }

  const price = bundle.price ?? 0
  const isFree = price <= 0
  // Free series are confirmed on the spot; a paid one gets the same 12h pending
  // hold as a paid event, swept by /internal/cleanup-holds.
  const status = isFree ? 'confirmed' : 'pending'
  // The N participant rows are inserted in the SAME batch as their parent row and
  // so cannot read its RETURNING id — they look it up by this token instead.
  const token = crypto.randomUUID()

  const trimmed = { name: name.trim(), phone: phone?.trim() || '', email: email?.trim() || '', notes: notes?.trim() || null }

  // ── Atomic all-or-nothing seat hold across the whole series ─────────────────
  // One D1 batch = one SQLite transaction. Statement 1 takes a seat in every
  // event unconditionally; statement 2 trips trg_bundle_reg_no_overbook (see
  // migrations/0012_bundles.sql) if that pushed any capped event past its cap,
  // which fails the batch and rolls statement 1 back with it. There is no
  // interleaving window: a concurrent registration either commits fully before
  // this one starts, or sees the seats this one took.
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE events SET current_participants = current_participants + 1
          WHERE id IN (SELECT event_id FROM bundle_events WHERE bundle_id = ?)`
      ).bind(bundleId),
      c.env.DB.prepare(
        `INSERT INTO bundle_registrations (bundle_id, user_id, token, name, phone, email, notes, price, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      ).bind(bundleId, userId, token, trimmed.name, trimmed.phone, trimmed.email, trimmed.notes, price, status),
      c.env.DB.prepare(
        `INSERT INTO participants (event_id, name, phone, email, user_id, status, ticket_type, spots, notes, bundle_registration_id, created_at)
         SELECT be.event_id, ?, ?, ?, ?, ?, 'single', 1, ?, (SELECT id FROM bundle_registrations WHERE token = ?), datetime('now')
           FROM bundle_events be
          WHERE be.bundle_id = ?`
      ).bind(trimmed.name, trimmed.phone, trimmed.email, userId, status, trimmed.notes, token, bundleId),
    ])
  } catch (err) {
    // Re-derive every counter this batch touched from the ground truth (SUM of
    // spots on active holds). Idempotent, so it lands on the right number whether
    // the rollback already undid statement 1 or — belt and braces — did not.
    await c.env.DB.prepare(
      `UPDATE events SET current_participants = COALESCE(
         (SELECT SUM(spots) FROM participants WHERE event_id = events.id AND status IN ('confirmed','pending')), 0)
        WHERE id IN (SELECT event_id FROM bundle_events WHERE bundle_id = ?)`
    ).bind(bundleId).run().catch(() => {})

    const msg = err?.message || ''
    if (msg.includes('BUNDLE_EVENT_FULL')) {
      return c.json({ error: 'אחד המפגשים בסדרה התמלא הרגע. ההרשמה בוטלה במלואה — לא נרשמת לאף מפגש.' }, 409)
    }
    if (msg.includes('UNIQUE constraint failed')) {
      return c.json({ error: 'את כבר רשומה לסדרה זו או לאחד המפגשים שבה.' }, 409)
    }
    throw err
  }

  // Best-effort mail from here on — a delivery failure must never undo a booking.
  try {
    await sendBrevoEmail(c.env, {
      to: 'ofarim.grow@gmail.com',
      name: 'OFARIM',
      subject: `הרשמה חדשה לסדרה — ${bundle.title}`,
      htmlContent: buildBundleAdminNotifyEmail(bundle, events, trimmed, status),
    })
  } catch (e) { console.error('[bundle admin-notify] failed', e) }

  if (isFree) {
    if (trimmed.email && bundle.confirmation_message) {
      await sendBrevoEmail(c.env, {
        to: trimmed.email,
        name: trimmed.name,
        subject: `אישור הרשמה לסדרה — ${bundle.title}`,
        htmlContent: buildBundleConfirmationEmail(bundle, events, trimmed.name),
      }).catch(() => {})
    }
    return c.json({ status: 'confirmed', events_count: events.length, message: `נרשמת בהצלחה לכל ${events.length} המפגשים! המקום שלך מאושר.` }, 200)
  }
  return c.json({
    status: 'pending',
    events_count: events.length,
    payment_link: bundle.payment_link || null,
    message: `המקום שלך שמור בכל ${events.length} המפגשים. יש לך 12 שעות לסיים את התשלום.`,
  }, 200)
})

// Cancel a whole series registration. Single events booked as part of a series
// cannot be cancelled one by one (see /events/:id/cancel-registration).
app.delete('/bundles/:id/cancel-registration', authMiddleware, async c => {
  const userId = c.get('user').id
  const bundleId = c.req.param('id')

  const reg = await c.env.DB.prepare(
    "SELECT id FROM bundle_registrations WHERE bundle_id = ? AND user_id = ? AND status != 'expired'"
  ).bind(bundleId, userId).first()
  if (!reg) return c.json({ error: 'לא נמצאה הרשמה פעילה לסדרה' }, 404)

  const { results: rows } = await c.env.DB.prepare(
    'SELECT event_id, spots, status FROM participants WHERE bundle_registration_id = ?'
  ).bind(reg.id).all()

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM participants WHERE bundle_registration_id = ?').bind(reg.id),
    c.env.DB.prepare('DELETE FROM bundle_registrations WHERE id = ?').bind(reg.id),
  ])

  // Release the held seats, then offer each freed seat to that event's waitlist.
  for (const r of rows) {
    if (r.status !== 'confirmed' && r.status !== 'pending') continue
    await c.env.DB.prepare(
      'UPDATE events SET current_participants = MAX(0, current_participants - ?) WHERE id = ?'
    ).bind(r.spots || 1, r.event_id).run()
    await promoteFirstWaiter(c.env.DB, r.event_id)
  }

  return c.json({ message: 'ההרשמה לסדרה בוטלה בהצלחה', events_released: rows.length })
})

// Confirm a pending series once its single payment clears. Auth: admin JWT OR
// webhook secret — the same gate as the single-event equivalent. Seats were
// already counted at hold time, so confirming changes no counter.
app.post('/bundles/:id/confirm-payment', async c => {
  const auth = await isAdminOrWebhook(c)
  if (!auth.ok) return c.json({ error: 'Forbidden' }, 403)

  const body = await c.req.json().catch(() => ({}))
  const registrationId = body.registration_id
  if (!registrationId) return c.json({ error: 'registration_id is required' }, 400)

  const bundleId = c.req.param('id')
  const updated = await c.env.DB.prepare(
    `UPDATE bundle_registrations SET status = 'confirmed'
      WHERE id = ? AND bundle_id = ? AND status = 'pending'
      RETURNING id, name, email`
  ).bind(registrationId, bundleId).first()
  if (!updated) return c.json({ error: 'Hold expired or invalid' }, 400)

  // Flip every seat of the series in one statement.
  await c.env.DB.prepare(
    "UPDATE participants SET status = 'confirmed' WHERE bundle_registration_id = ? AND status = 'pending'"
  ).bind(updated.id).run()

  const bundle = await c.env.DB.prepare('SELECT * FROM bundles WHERE id = ?').bind(bundleId).first()
  const { results: events } = await c.env.DB.prepare(BUNDLE_EVENTS_SQL).bind(bundleId).all()

  if (updated.email && bundle?.confirmation_message) {
    await sendBrevoEmail(c.env, {
      to: updated.email,
      name: updated.name,
      subject: `אישור הרשמה לסדרה — ${bundle.title}`,
      htmlContent: buildBundleConfirmationEmail(bundle, events, updated.name),
    }).catch(() => {})
  }

  // Any event of the series already inside the 24h reminder window has had its
  // cron sweep pass — send those reminders now, exactly as the single-event path does.
  for (const ev of events) {
    if (hoursUntilEventStart(ev.date, ev.time) > 24) continue
    const p = await c.env.DB.prepare(
      "SELECT id, name, email FROM participants WHERE bundle_registration_id = ? AND event_id = ? AND status = 'confirmed' AND reminder_sent = 0 AND email != ''"
    ).bind(updated.id, ev.id).first()
    if (!p) continue
    const full = await c.env.DB.prepare(
      'SELECT title, date, time, end_time, location, reminder_message FROM events WHERE id = ?'
    ).bind(ev.id).first()
    if (full) await sendReminderNow(c.env, full, p)
  }

  return c.json({ message: 'Payment confirmed', registration_id: updated.id, events_confirmed: events.length }, 200)
})

// ── Admin bundles ─────────────────────────────────────────────────────────────

app.get('/bundles', adminMiddleware, async c => {
  const { results: bundles } = await c.env.DB.prepare('SELECT * FROM bundles ORDER BY created_at DESC').all()
  const enriched = []
  for (const b of bundles) {
    const { results: events } = await c.env.DB.prepare(BUNDLE_EVENTS_SQL).bind(b.id).all()
    const counts = await c.env.DB.prepare(
      `SELECT COALESCE(SUM(status = 'confirmed'), 0) AS confirmed_count,
              COALESCE(SUM(status = 'pending'),   0) AS pending_count
         FROM bundle_registrations WHERE bundle_id = ?`
    ).bind(b.id).first()
    enriched.push({ ...shapeBundle(b, events), ...counts })
  }
  return c.json(enriched)
})

app.get('/bundles/:id', adminMiddleware, async c => {
  const bundle = await c.env.DB.prepare('SELECT * FROM bundles WHERE id = ?').bind(c.req.param('id')).first()
  if (!bundle) return c.json({ error: 'Bundle not found' }, 404)
  const { results: events } = await c.env.DB.prepare(BUNDLE_EVENTS_SQL).bind(bundle.id).all()
  const { results: registrations } = await c.env.DB.prepare(
    "SELECT id, name, phone, email, notes, price, status, created_at FROM bundle_registrations WHERE bundle_id = ? AND status != 'expired' ORDER BY created_at"
  ).bind(bundle.id).all()
  return c.json({ ...shapeBundle(bundle, events), registrations })
})

// Validates the event_ids an admin picked and returns them de-duplicated and in
// running order, or an error string. A series needs at least two events.
async function resolveBundleEventIds(db, rawIds) {
  const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map(Number).filter(Number.isInteger))]
  if (ids.length < 2) return { error: 'יש לבחור לפחות שני מפגשים לסדרה' }
  const { results } = await db.prepare(
    `SELECT id FROM events WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY date, time`
  ).bind(...ids).all()
  if (results.length !== ids.length) return { error: 'אחד המפגשים שנבחרו לא קיים' }
  return { ids: results.map(r => r.id) }
}

app.post('/bundles', adminMiddleware, async c => {
  const { title, description, price, color, payment_link, confirmation_message, registration_closed, event_ids } = await c.req.json()
  if (!title?.trim()) return c.json({ error: 'שם הסדרה הוא שדה חובה' }, 400)
  if (title.length > 255) return c.json({ error: 'Title must be less than 255 characters' }, 400)

  const resolved = await resolveBundleEventIds(c.env.DB, event_ids)
  if (resolved.error) return c.json({ error: resolved.error }, 400)

  const created = await c.env.DB.prepare(
    `INSERT INTO bundles (title, description, price, color, payment_link, confirmation_message, registration_closed)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(
    title.trim(), description || '', ilsToAgorot(price), color || '#A09850',
    payment_link?.trim() || null, confirmation_message?.trim() || null, registration_closed ? 1 : 0
  ).first()

  await c.env.DB.batch(resolved.ids.map((eid, i) =>
    c.env.DB.prepare('INSERT INTO bundle_events (bundle_id, event_id, position) VALUES (?, ?, ?)').bind(created.id, eid, i)
  ))

  const bundle = await c.env.DB.prepare('SELECT * FROM bundles WHERE id = ?').bind(created.id).first()
  const { results: events } = await c.env.DB.prepare(BUNDLE_EVENTS_SQL).bind(created.id).all()
  return c.json(shapeBundle(bundle, events), 201)
})

app.put('/bundles/:id', adminMiddleware, async c => {
  const id = c.req.param('id')
  const existing = await c.env.DB.prepare('SELECT * FROM bundles WHERE id = ?').bind(id).first()
  if (!existing) return c.json({ error: 'Bundle not found' }, 404)

  const { title, description, price, color, payment_link, confirmation_message, registration_closed, event_ids } = await c.req.json()

  // Changing the line-up while people hold seats would strand those seats in
  // events that are no longer part of the series, so it is refused outright.
  if (event_ids !== undefined) {
    const active = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM bundle_registrations WHERE bundle_id = ? AND status != 'expired'"
    ).bind(id).first()
    if (active.n > 0) return c.json({ error: 'לא ניתן לשנות את רשימת המפגשים בסדרה שכבר יש לה נרשמות. ניתן לעדכן מחיר, טקסטים ולסגור הרשמה.' }, 409)

    const resolved = await resolveBundleEventIds(c.env.DB, event_ids)
    if (resolved.error) return c.json({ error: resolved.error }, 400)
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM bundle_events WHERE bundle_id = ?').bind(id),
      ...resolved.ids.map((eid, i) =>
        c.env.DB.prepare('INSERT INTO bundle_events (bundle_id, event_id, position) VALUES (?, ?, ?)').bind(id, eid, i)),
    ])
  }

  await c.env.DB.prepare(
    'UPDATE bundles SET title=?, description=?, price=?, color=?, payment_link=?, confirmation_message=?, registration_closed=? WHERE id=?'
  ).bind(
    title !== undefined ? title.trim() : existing.title,
    description !== undefined ? description : existing.description,
    price !== undefined ? ilsToAgorot(price) : existing.price,
    color || existing.color,
    payment_link !== undefined ? (payment_link?.trim() || null) : existing.payment_link,
    confirmation_message !== undefined ? (confirmation_message?.trim() || null) : existing.confirmation_message,
    registration_closed !== undefined ? (registration_closed ? 1 : 0) : existing.registration_closed,
    id
  ).run()

  const bundle = await c.env.DB.prepare('SELECT * FROM bundles WHERE id = ?').bind(id).first()
  const { results: events } = await c.env.DB.prepare(BUNDLE_EVENTS_SQL).bind(id).all()
  return c.json(shapeBundle(bundle, events))
})

app.delete('/bundles/:id', adminMiddleware, async c => {
  const id = c.req.param('id')
  const existing = await c.env.DB.prepare('SELECT id FROM bundles WHERE id = ?').bind(id).first()
  if (!existing) return c.json({ error: 'Bundle not found' }, 404)

  // Deleting cascades the registrations away and would leave their per-event
  // participant rows orphaned mid-series, so require them to be cleared first.
  const active = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM bundle_registrations WHERE bundle_id = ? AND status != 'expired'"
  ).bind(id).first()
  if (active.n > 0) return c.json({ error: `לסדרה יש ${active.n} נרשמות פעילות. יש לבטל אותן לפני מחיקה.` }, 409)

  // The child rows are cleared explicitly rather than relying on ON DELETE CASCADE,
  // so the line-up can't be left orphaned if foreign keys are ever off. The events
  // themselves are untouched — only their membership in this series goes away.
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM bundle_events WHERE bundle_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM bundle_registrations WHERE bundle_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM bundles WHERE id = ?').bind(id),
  ])
  return c.json({ message: 'Bundle deleted successfully' })
})

// ── 24h Reminder Cron (/api/internal/send-reminders) ─────────────────────────
// Called hourly by GitHub Actions. Sends reminder emails to confirmed
// participants of events whose start is within the next 24 hours (real
// date+time window, not "tomorrow's calendar date") and haven't been reminded
// yet. A last-minute registration confirmed inside that same window is instead
// reminded immediately at confirmation time (see sendReminderNow call sites in
// /register and /confirm-payment) — by the time it happens the 24h mark for
// that event has already passed, so this sweep would never catch it.
app.post('/internal/send-reminders', async c => {
  const cronSecret = c.env.CRON_SECRET
  if (!cronSecret) return c.json({ error: 'CRON_SECRET not configured' }, 500)  // fail closed

  const token = c.req.header('authorization')?.split(' ')[1]
  if (!constantTimeEqual(token, cronSecret)) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  // SQLite has no timezone/DST support, so it can't correctly compare Israel-local
  // date/time strings against UTC 'now'. Instead: fetch a generous UTC-date-only
  // candidate window (comparing dates as plain strings needs no timezone math and
  // can only under-filter, never miss anything — ±1 day comfortably covers any
  // Israel/UTC skew), then do the precise "is this within 24h, hasn't ended yet"
  // check in JS via israelLocalToUTC/hoursUntilEventStart, which is DST-aware.
  const { results: candidates } = await c.env.DB.prepare(`
    SELECT id, title, date, time, end_time, location, reminder_message FROM events
    WHERE reminder_message IS NOT NULL AND reminder_message != ''
      AND date BETWEEN date('now', '-1 day') AND date('now', '+2 day')
  `).all()

  const events = candidates.filter(ev => {
    const hoursToStart = hoursUntilEventStart(ev.date, ev.time)
    const hoursToEnd = hoursUntilEventStart(ev.date, ev.end_time || ev.time)
    return hoursToStart <= 24 && hoursToEnd >= 0
  })

  if (!events.length) return c.json({ reminded: 0 })

  let reminded = 0
  let failed = 0
  for (const ev of events) {
    const { results: participants } = await c.env.DB.prepare(
      "SELECT id, name, email FROM participants WHERE event_id = ? AND status = 'confirmed' AND reminder_sent = 0 AND email != ''"
    ).bind(ev.id).all()

    for (const p of participants) {
      if (await sendReminderNow(c.env, ev, p)) reminded++
      else failed++
    }
  }

  return c.json({ reminded, failed })
})

// ── Analytics (/api/analytics/*) ────────────────────────────────────────────
app.post('/analytics/hit', async c => {
  const body = await c.req.json().catch(() => ({}))
  const page      = String(body.page       || '').slice(0, 100)
  const sessionId = String(body.session_id || '').slice(0, 64)
  const referrer  = String(body.referrer   || '').slice(0, 200)
  if (!page || !sessionId) return c.json({ ok: false }, 400)

  const country = c.req.header('CF-IPCountry') || null
  try {
    await c.env.DB.prepare(
      'INSERT INTO page_views (page, session_id, country, referrer) VALUES (?, ?, ?, ?)'
    ).bind(page, sessionId, country, referrer || null).run()
  } catch (e) {
    console.error('analytics/hit insert failed:', e?.message)
  }
  return c.json({ ok: true })
})

app.get('/analytics/summary', adminMiddleware, async c => {
  const db = c.env.DB
  let today, week, month, allTime, topPages, hourly, topCountries
  try {
    ;[today, week, month, allTime, topPages, hourly, topCountries] = await Promise.all([
      db.prepare("SELECT COUNT(*) as views, COUNT(DISTINCT session_id) as sessions FROM page_views WHERE created_at >= datetime('now','start of day')").first(),
      db.prepare("SELECT COUNT(*) as views, COUNT(DISTINCT session_id) as sessions FROM page_views WHERE created_at >= datetime('now','-7 days')").first(),
      db.prepare("SELECT COUNT(*) as views, COUNT(DISTINCT session_id) as sessions FROM page_views WHERE created_at >= datetime('now','-30 days')").first(),
      db.prepare("SELECT COUNT(*) as views, COUNT(DISTINCT session_id) as sessions FROM page_views").first(),
      db.prepare("SELECT page, COUNT(*) as views, COUNT(DISTINCT session_id) as sessions FROM page_views WHERE created_at >= datetime('now','-30 days') GROUP BY page ORDER BY views DESC LIMIT 10").all(),
      db.prepare("SELECT strftime('%H',created_at) as hour, COUNT(*) as views, COUNT(DISTINCT session_id) as sessions FROM page_views WHERE created_at >= datetime('now','start of day') GROUP BY hour ORDER BY hour").all(),
      db.prepare("SELECT country, COUNT(DISTINCT session_id) as sessions FROM page_views WHERE created_at >= datetime('now','-30 days') AND country IS NOT NULL GROUP BY country ORDER BY sessions DESC LIMIT 10").all(),
    ])
  } catch (e) {
    return c.json({ error: 'Failed to fetch analytics' }, 500)
  }
  return c.json({
    today,
    week,
    month,
    all_time: allTime,
    top_pages:     topPages.results,
    hourly_today:  hourly.results,
    top_countries: topCountries.results,
  })
})

export function onRequest(context) {
  return app.fetch(context.request, context.env, context)
}
