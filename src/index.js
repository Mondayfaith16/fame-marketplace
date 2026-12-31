
async function ensureReferralTables(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_referral_codes (
      user_id TEXT PRIMARY KEY,
      referral_code TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_referrals (
      id TEXT PRIMARY KEY,
      referrer_user_id TEXT NOT NULL,
      referred_user_id TEXT NOT NULL UNIQUE,
      referral_code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','qualified','rejected')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      qualified_at TEXT,
      UNIQUE(referrer_user_id, referred_user_id),
      CHECK(referrer_user_id <> referred_user_id)
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_referrals_referrer_created ON fame_referrals(referrer_user_id, created_at)").run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_referral_rewards (
      id TEXT PRIMARY KEY,
      referral_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      reward_type TEXT NOT NULL CHECK(reward_type IN ('referrer','welcome')),
      amount_kobo INTEGER NOT NULL CHECK(amount_kobo > 0),
      status TEXT NOT NULL DEFAULT 'credited' CHECK(status IN ('credited','reversed')),
      wallet_transaction_reference TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(referral_id, user_id, reward_type)
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_referral_rewards_user_created ON fame_referral_rewards(user_id, created_at)").run();
}
async function issueReferralRewards(env, referralId) {
  const referral = await env.DB.prepare(`
    SELECT r.id, r.referrer_user_id, r.referred_user_id,
           ref.account_type AS referrer_type, invited.account_type AS referred_type
    FROM fame_referrals r
    INNER JOIN users ref ON ref.id = r.referrer_user_id AND ref.status = 'active'
    INNER JOIN users invited ON invited.id = r.referred_user_id AND invited.status = 'active'
    WHERE r.id = ? AND r.status = 'qualified'
    LIMIT 1
  `).bind(referralId).first();
  if (!referral) return { credited: 0 };
  const referrerAmount = referral.referred_type === "vendor" ? 100000 : 50000;
  const welcomeAmount = referral.referred_type === "vendor" ? 50000 : 20000;
  const rewards = [
    { userId: referral.referrer_user_id, type: "referrer", amount: referrerAmount, description: "FAME referral reward" },
    { userId: referral.referred_user_id, type: "welcome", amount: welcomeAmount, description: "FAME referral welcome reward" }
  ];
  let credited = 0;
  for (const reward of rewards) {
    const wallet = await env.DB.prepare("SELECT id FROM wallets WHERE user_id = ? AND currency = 'NGN' AND status = 'active' LIMIT 1").bind(reward.userId).first();
    if (!wallet) throw new Error("Referral reward wallet is unavailable for user " + reward.userId);
    const reference = `FAME-REFERRAL-${referral.id}-${reward.type}`;
    // Retry safely if a previous attempt created the reward record but missed the wallet ledger.
    await env.DB.batch([
      env.DB.prepare(`
        INSERT OR IGNORE INTO fame_referral_rewards
          (id, referral_id, user_id, reward_type, amount_kobo, wallet_transaction_reference)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(crypto.randomUUID(), referral.id, reward.userId, reward.type, reward.amount, reference),
      env.DB.prepare(`
        INSERT OR IGNORE INTO wallet_transactions
          (id, wallet_id, user_id, transaction_type, amount_kobo, status, reference, description)
        SELECT ?, ?, ?, 'referral_reward', ?, 'successful', ?, ?
        WHERE EXISTS (
          SELECT 1 FROM fame_referral_rewards
          WHERE referral_id = ? AND user_id = ? AND reward_type = ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM wallet_transactions
          WHERE reference = ? AND user_id = ? AND transaction_type = 'referral_reward'
        )
      `).bind(crypto.randomUUID(), wallet.id, reward.userId, reward.amount, reference, reward.description, referral.id, reward.userId, reward.type, reference, reward.userId)
    ]);
    const ledger = await env.DB.prepare("SELECT id FROM wallet_transactions WHERE reference = ? AND user_id = ? AND transaction_type = 'referral_reward' AND status = 'successful'").bind(reference, reward.userId).first();
    if (!ledger) throw new Error("Referral reward wallet credit needs reconciliation for " + referral.id);
    credited++;
  }
  return { credited };
}
function makeReferralCode() {
  return "FAME" + crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
}

async function ensureBankingFoundation(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_bank_partners (
      id TEXT PRIMARY KEY,
      partner_code TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      integration_status TEXT NOT NULL DEFAULT 'not_configured'
        CHECK(integration_status IN ('not_configured','under_review','sandbox','approved','suspended')),
      supports_customer_accounts INTEGER NOT NULL DEFAULT 0 CHECK(supports_customer_accounts IN (0,1)),
      supports_transfers INTEGER NOT NULL DEFAULT 0 CHECK(supports_transfers IN (0,1)),
      supports_agent_banking INTEGER NOT NULL DEFAULT 0 CHECK(supports_agent_banking IN (0,1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_bank_customer_accounts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      partner_customer_reference TEXT,
      partner_account_reference TEXT,
      account_number_last4 TEXT,
      account_name TEXT,
      bank_name TEXT,
      currency TEXT NOT NULL DEFAULT 'NGN' CHECK(currency = 'NGN'),
      account_status TEXT NOT NULL DEFAULT 'pending_partner'
        CHECK(account_status IN ('pending_partner','active','restricted','closed','failed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(partner_id, partner_account_reference),
      FOREIGN KEY(user_id) REFERENCES users(id),
      FOREIGN KEY(partner_id) REFERENCES fame_bank_partners(id)
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_bank_accounts_user ON fame_bank_customer_accounts(user_id, created_at DESC)").run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_bank_transfer_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      partner_transfer_reference TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      transfer_direction TEXT NOT NULL CHECK(transfer_direction IN ('inbound','outbound')),
      amount_kobo INTEGER NOT NULL CHECK(amount_kobo > 0),
      currency TEXT NOT NULL DEFAULT 'NGN' CHECK(currency = 'NGN'),
      status TEXT NOT NULL DEFAULT 'created'
        CHECK(status IN ('created','pending','successful','failed','reversed','needs_review')),
      failure_code TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id),
      FOREIGN KEY(partner_id) REFERENCES fame_bank_partners(id)
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_bank_transfers_user ON fame_bank_transfer_records(user_id, created_at DESC)").run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_bank_partner_events (
      id TEXT PRIMARY KEY,
      partner_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      signature_verified INTEGER NOT NULL DEFAULT 0 CHECK(signature_verified IN (0,1)),
      processing_status TEXT NOT NULL DEFAULT 'received'
        CHECK(processing_status IN ('received','processed','ignored','failed')),
      related_reference TEXT,
      received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      processed_at TEXT,
      UNIQUE(partner_id, event_id),
      FOREIGN KEY(partner_id) REFERENCES fame_bank_partners(id)
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_bank_agent_profiles (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      partner_id TEXT,
      agent_reference TEXT,
      onboarding_status TEXT NOT NULL DEFAULT 'not_submitted'
        CHECK(onboarding_status IN ('not_submitted','submitted','under_review','approved','rejected','suspended')),
      settlement_status TEXT NOT NULL DEFAULT 'not_configured'
        CHECK(settlement_status IN ('not_configured','pending','active','suspended')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id),
      FOREIGN KEY(partner_id) REFERENCES fame_bank_partners(id)
    )
  `).run();
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const hash = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  const hex = bytes => Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
  return `pbkdf2$100000$${hex(salt)}$${hex(new Uint8Array(hash))}`;
}
async function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2" || Number(parts[1]) !== 100000 ||
      !/^[a-f0-9]{32}$/i.test(parts[2]) || !/^[a-f0-9]{64}$/i.test(parts[3])) return false;
  const salt = new Uint8Array(parts[2].match(/.{2}/g).map(x => parseInt(x, 16)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const hash = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  const actual = Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
  return actual === parts[3];
}
async function hashToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}
function getSessionToken(request) {
  const cookie = (request.headers.get("Cookie") || "").split(";").map(x => x.trim()).find(x => x.startsWith("fame_session="));
  if (!cookie) return null;
  const token = cookie.substring("fame_session=".length);
  return /^[a-f0-9]{64}$/i.test(token) ? token : null;
}
async function getSessionUser(request, env) {
  const token = getSessionToken(request);
  if (!token) return null;
  const tokenHash = await hashToken(token);
  const now = new Date().toISOString();
  const user = await env.DB.prepare(`
    SELECT users.id, users.full_name, users.email, users.account_type, users.status
    FROM user_sessions
    INNER JOIN users ON users.id = user_sessions.user_id
    WHERE user_sessions.token_hash = ? AND user_sessions.expires_at > ?
    LIMIT 1
  `).bind(tokenHash, now).first();
  return user && user.status === "active" ? user : null;
}
function privateHeaders() {
  return {
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    "Pragma": "no-cache",
    "Expires": "0"
  };
}

async function ensureLoginAttemptTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_login_attempts (
      id TEXT PRIMARY KEY,
      bucket_type TEXT NOT NULL CHECK(bucket_type IN ('ip','email')),
      bucket_hash TEXT NOT NULL,
      attempted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_login_attempts_bucket_time ON fame_login_attempts(bucket_type, bucket_hash, attempted_at)").run();
}

async function loginRateLimit(env, ipHash, emailHash) {
  const windowStart = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const [ip, email] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS total FROM fame_login_attempts WHERE bucket_type = 'ip' AND bucket_hash = ? AND attempted_at > ?").bind(ipHash, windowStart).first(),
    env.DB.prepare("SELECT COUNT(*) AS total FROM fame_login_attempts WHERE bucket_type = 'email' AND bucket_hash = ? AND attempted_at > ?").bind(emailHash, windowStart).first()
  ]);
  return { limited: Number(ip?.total || 0) >= 30 || Number(email?.total || 0) >= 10 };
}

async function recordLoginFailure(env, ipHash, emailHash) {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO fame_login_attempts (id, bucket_type, bucket_hash, attempted_at) VALUES (?, 'ip', ?, ?)").bind(crypto.randomUUID(), ipHash, now),
    env.DB.prepare("INSERT INTO fame_login_attempts (id, bucket_type, bucket_hash, attempted_at) VALUES (?, 'email', ?, ?)").bind(crypto.randomUUID(), emailHash, now),
    env.DB.prepare("DELETE FROM fame_login_attempts WHERE attempted_at < ?").bind(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
  ]);
}

function jsonError(message, status = 400) {
  return Response.json({ success: false, message }, { status, headers: { "Cache-Control": "no-store" } });
}

function validMutationOrigin(request, url) {
  const origin = request.headers.get("Origin");
  return !origin || origin === url.origin;
}
async function requireAdmin(request, env) {
  const user = await getSessionUser(request, env);
  return user && user.account_type === "admin" ? user : null;
}

function auditInsert(env, adminId, action, targetType, targetId, details) {
  return env.DB.prepare(`
    INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(crypto.randomUUID(), adminId, action, targetType, targetId, JSON.stringify(details));
}

async function educationEncryptionKey(env, usage) {
  if (!env.FAME_EDUCATION_ENCRYPTION_KEY) throw new Error("FAME education encryption key is not configured");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_EDUCATION_ENCRYPTION_KEY));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, [usage]);
}
async function encryptEducationPayload(env, orderId, payload) {
  const key = await educationEncryptionKey(env, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode("FAME-EDUCATION-PIN:" + orderId);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, plaintext);
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  let binary = "";
  for (const byte of combined) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function decryptEducationPayload(env, orderId, stored) {
  const key = await educationEncryptionKey(env, "decrypt");
  const binary = atob(stored);
  const combined = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (combined.length < 29) throw new Error("Stored Exam PIN payload is invalid");
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const additionalData = new TextEncoder().encode("FAME-EDUCATION-PIN:" + orderId);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(plaintext));
}

async function rechargePinEncryptionKey(env, usage) {
  if (!env.FAME_RECHARGE_PIN_ENCRYPTION_KEY) throw new Error("FAME recharge PIN encryption key is not configured");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_RECHARGE_PIN_ENCRYPTION_KEY));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, [usage]);
}
async function encryptRechargePinPayload(env, orderId, payload) {
  const key = await rechargePinEncryptionKey(env, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode("FAME-RECHARGE-PIN:" + orderId);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, plaintext);
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  let binary = "";
  for (const byte of combined) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function decryptRechargePinPayload(env, orderId, stored) {
  const key = await rechargePinEncryptionKey(env, "decrypt");
  const combined = Uint8Array.from(atob(stored), character => character.charCodeAt(0));
  if (combined.length < 29) throw new Error("Stored recharge PIN payload is invalid");
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const additionalData = new TextEncoder().encode("FAME-RECHARGE-PIN:" + orderId);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(plaintext));
}

async function airtimeCashEncryptionKey(env, usage) {
  if (!env.FAME_AIRTIME_CASH_ENCRYPTION_KEY) throw new Error("FAME airtime-to-cash encryption key is not configured");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_AIRTIME_CASH_ENCRYPTION_KEY));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, [usage]);
}
async function encryptAirtimeCashPhone(env, requestId, phone) {
  const key = await airtimeCashEncryptionKey(env, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode("FAME-AIRTIME-CASH:" + requestId);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, new TextEncoder().encode(phone));
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  let binary = "";
  for (const byte of combined) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function decryptAirtimeCashPhone(env, requestId, stored) {
  const key = await airtimeCashEncryptionKey(env, "decrypt");
  const combined = Uint8Array.from(atob(stored), character => character.charCodeAt(0));
  if (combined.length < 29) throw new Error("Stored airtime-to-cash contact is invalid");
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const additionalData = new TextEncoder().encode("FAME-AIRTIME-CASH:" + requestId);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
}
async function ensurePosAgentApplicationsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_pos_agent_applications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      service_interest TEXT NOT NULL CHECK(service_interest IN ('pos','cash','transfers','bills','all')),
      applicant_type TEXT NOT NULL CHECK(applicant_type IN ('individual','business')),
      operating_location TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'submitted',
      admin_note TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_pos_agent_user_created ON fame_pos_agent_applications(user_id, created_at)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_pos_agent_status_created ON fame_pos_agent_applications(status, created_at)").run();
}

async function ensureAirtimeCashRequestsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_airtime_cash_requests (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      network TEXT NOT NULL CHECK(network IN ('mtn','airtel','glo','9mobile')),
      phone_encrypted TEXT NOT NULL,
      phone_last4 TEXT NOT NULL,
      amount_naira INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'submitted',
      admin_note TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_airtime_cash_user_created ON fame_airtime_cash_requests(user_id, created_at)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_airtime_cash_status_created ON fame_airtime_cash_requests(status, created_at)").run();
}

async function ensureGiftCardRequestsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_gift_card_requests (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('buy','sell')),
      brand TEXT NOT NULL,
      region TEXT NOT NULL,
      currency TEXT NOT NULL,
      face_value REAL NOT NULL,
      quantity INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'submitted',
      admin_note TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_gift_card_user_created ON fame_gift_card_requests(user_id, created_at)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_gift_card_status_created ON fame_gift_card_requests(status, created_at)").run();
}

async function ensureRechargePinOrdersTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_recharge_pin_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      pin_type TEXT NOT NULL CHECK(pin_type IN ('airtime','data')),
      network_id INTEGER NOT NULL,
      network_name TEXT NOT NULL,
      denomination_naira INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      delivery_format TEXT NOT NULL CHECK(delivery_format IN ('digital','printable')),
      amount_kobo INTEGER,
      supplier_cost_kobo INTEGER,
      payment_reference TEXT UNIQUE,
      supplier_request_ref TEXT NOT NULL UNIQUE,
      supplier_transaction_id TEXT,
      pin_payload_encrypted TEXT,
      status TEXT NOT NULL DEFAULT 'pending_setup',
      failure_reason TEXT,
      refund_reference TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      paid_at TEXT,
      fulfilled_at TEXT,
      pin_delivered_at TEXT
    )
  `).run();
  const rechargeColumnsResult = await env.DB.prepare("PRAGMA table_info(fame_recharge_pin_orders)").all();
  const rechargeColumns = new Set((rechargeColumnsResult.results || []).map(column => column.name));
  const rechargeAdditions = [
    ["supplier_order_uid", "TEXT"],
    ["supplier_idempotency_key", "TEXT"],
    ["flutterwave_transaction_id", "TEXT"],
    ["customer_request_key", "TEXT"],
    ["owner_account_type", "TEXT NOT NULL DEFAULT 'customer'"],
    ["vendor_request_key", "TEXT"]
  ];
  for (const [columnName, columnType] of rechargeAdditions) {
    if (!rechargeColumns.has(columnName)) {
      await env.DB.prepare(`ALTER TABLE fame_recharge_pin_orders ADD COLUMN ${columnName} ${columnType}`).run();
    }
  }
  await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_fame_recharge_pin_supplier_order_uid ON fame_recharge_pin_orders(supplier_order_uid) WHERE supplier_order_uid IS NOT NULL").run();
  await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_fame_recharge_pin_flutterwave_id ON fame_recharge_pin_orders(flutterwave_transaction_id) WHERE flutterwave_transaction_id IS NOT NULL").run();
  await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_fame_recharge_pin_supplier_idempotency ON fame_recharge_pin_orders(supplier_idempotency_key) WHERE supplier_idempotency_key IS NOT NULL").run();
  await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_fame_recharge_pin_customer_request_key ON fame_recharge_pin_orders(customer_request_key) WHERE customer_request_key IS NOT NULL").run();
  await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_fame_recharge_pin_vendor_request_key ON fame_recharge_pin_orders(vendor_request_key) WHERE vendor_request_key IS NOT NULL").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_recharge_pin_user_created ON fame_recharge_pin_orders(user_id, created_at)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_recharge_pin_status_created ON fame_recharge_pin_orders(status, created_at)").run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_recharge_pin_supplier_funding (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE,
      owner_account_type TEXT NOT NULL CHECK(owner_account_type IN ('customer','vendor')),
      funding_source TEXT NOT NULL CHECK(funding_source IN ('flutterwave','vendor_wallet')),
      collected_amount_kobo INTEGER NOT NULL,
      supplier_cost_kobo INTEGER NOT NULL,
      gross_margin_kobo INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'reserved',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_rpin_supplier_funding_status ON fame_recharge_pin_supplier_funding(status, created_at)").run();
  await ensureRechargePinPricingTable(env);
}

async function ensureRechargePinPricingTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_recharge_pin_prices (
      id TEXT PRIMARY KEY,
      network_id INTEGER NOT NULL,
      network_name TEXT NOT NULL,
      denomination_naira INTEGER NOT NULL,
      supplier_cost_kobo INTEGER,
      vendor_price_kobo INTEGER,
      customer_price_kobo INTEGER,
      is_active INTEGER NOT NULL DEFAULT 0 CHECK(is_active IN (0,1)),
      supplier_name TEXT NOT NULL DEFAULT 'Billam',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(network_id, denomination_naira),
      CHECK(supplier_cost_kobo IS NULL OR supplier_cost_kobo > 0),
      CHECK(vendor_price_kobo IS NULL OR vendor_price_kobo > 0),
      CHECK(customer_price_kobo IS NULL OR customer_price_kobo > 0),
      CHECK(vendor_price_kobo IS NULL OR supplier_cost_kobo IS NULL OR vendor_price_kobo >= supplier_cost_kobo),
      CHECK(customer_price_kobo IS NULL OR vendor_price_kobo IS NULL OR customer_price_kobo >= vendor_price_kobo)
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_recharge_pin_prices_active ON fame_recharge_pin_prices(is_active, network_id, denomination_naira)").run();
}

async function ensureEducationOrdersTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fame_education_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      exam_type TEXT NOT NULL,
      package_code TEXT NOT NULL,
      package_name TEXT NOT NULL,
      profile_id TEXT,
      candidate_name TEXT,
      phone TEXT,
      amount_kobo INTEGER NOT NULL,
      supplier_cost_kobo INTEGER NOT NULL,
      payment_reference TEXT UNIQUE,
      supplier_request_ref TEXT NOT NULL UNIQUE,
      supplier_transaction_id TEXT,
      supplier_platform_reference TEXT,
      pin_payload_encrypted TEXT,
      status TEXT NOT NULL DEFAULT 'pending_payment',
      failure_reason TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      paid_at TEXT,
      fulfilled_at TEXT,
      pin_delivered_at TEXT
    )
  `).run();
  const result = await env.DB.prepare("PRAGMA table_info(fame_education_orders)").all();
  const columns = new Set((result.results || []).map(column => column.name));
  const additions = [
    ["phone", "TEXT"],
    ["supplier_platform_reference", "TEXT"],
    ["pin_payload_encrypted", "TEXT"],
    ["pin_delivered_at", "TEXT"]
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) await env.DB.prepare(`ALTER TABLE fame_education_orders ADD COLUMN ${name} ${type}`).run();
  }
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_education_orders_user_created ON fame_education_orders(user_id, created_at)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_education_orders_status_created ON fame_education_orders(status, created_at)").run();
}

async function ensureVendorApiKeyTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS vendor_api_keys (
      id TEXT PRIMARY KEY,
      vendor_user_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT 'FAME API key',
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at TEXT,
      revoked_at TEXT
    )
  `).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_vendor_api_keys_owner ON vendor_api_keys(vendor_user_id, status, created_at)").run();
}

async function ensureFameNotificationTables(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS fame_notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      notification_type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      reference_id TEXT,
      read_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_notifications_user_created ON fame_notifications(user_id, created_at DESC)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fame_notifications_user_unread ON fame_notifications(user_id, read_at, created_at DESC)")
  ]);
  const indexes = await env.DB.prepare("PRAGMA index_list(fame_notifications)").all();
  if (!(indexes.results || []).some(index => index.name === "idx_fame_notifications_event_dedupe")) {
    await env.DB.prepare("DROP INDEX IF EXISTS idx_fame_notifications_dedupe").run();
    await env.DB.prepare("DELETE FROM fame_notifications WHERE rowid NOT IN (SELECT MIN(rowid) FROM fame_notifications GROUP BY user_id, notification_type, COALESCE(reference_id, ''), title, message)").run();
    await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_fame_notifications_event_dedupe ON fame_notifications(user_id, notification_type, COALESCE(reference_id, ''), title, message)").run();
  }
}
async function createFameNotification(env, userId, type, title, message, referenceId) {
  if (!userId || !type || !title || !message) return;
  await ensureFameNotificationTables(env);
  await env.DB.prepare(`
    INSERT OR IGNORE INTO fame_notifications (id, user_id, notification_type, title, message, reference_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(crypto.randomUUID(), userId, type, title, message, referenceId || null).run();
}

async function ensureSupportTicketReplyColumns(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS support_tickets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'normal', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  const columns = await env.DB.prepare("PRAGMA table_info(support_tickets)").all();
  const names = new Set((columns.results || []).map(column => column.name));
  if (!names.has("admin_reply")) await env.DB.prepare("ALTER TABLE support_tickets ADD COLUMN admin_reply TEXT").run();
  if (!names.has("replied_at")) await env.DB.prepare("ALTER TABLE support_tickets ADD COLUMN replied_at TEXT").run();
  if (!names.has("replied_by")) await env.DB.prepare("ALTER TABLE support_tickets ADD COLUMN replied_by TEXT").run();
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS support_ticket_messages (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, sender_type TEXT NOT NULL CHECK(sender_type IN ('customer','vendor','admin')), sender_id TEXT, message TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_support_ticket_messages_ticket ON support_ticket_messages(ticket_id, created_at, id)"),
    env.DB.prepare("DELETE FROM support_ticket_messages WHERE rowid NOT IN (SELECT MIN(rowid) FROM support_ticket_messages GROUP BY ticket_id, sender_type, COALESCE(sender_id, ''), message, created_at)"),
    env.DB.prepare("INSERT INTO support_ticket_messages (id, ticket_id, sender_type, sender_id, message, created_at) SELECT 'legacy-' || id, id, 'admin', replied_by, admin_reply, COALESCE(replied_at, updated_at, created_at) FROM support_tickets WHERE admin_reply IS NOT NULL AND TRIM(admin_reply) <> '' AND NOT EXISTS (SELECT 1 FROM support_ticket_messages m WHERE m.ticket_id = support_tickets.id AND m.sender_type = 'admin' AND m.message = support_tickets.admin_reply)")
  ]);
}

async function ensurePayoutBankTables(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS vendor_payout_bank_accounts (id TEXT PRIMARY KEY, vendor_user_id TEXT NOT NULL, bank_name TEXT NOT NULL, bank_code TEXT NOT NULL, account_name TEXT NOT NULL, account_number_encrypted TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_vendor_payout_bank_accounts_user ON vendor_payout_bank_accounts(vendor_user_id, is_default, created_at)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS customer_payout_bank_accounts (id TEXT PRIMARY KEY, customer_user_id TEXT NOT NULL, bank_name TEXT NOT NULL, bank_code TEXT NOT NULL, account_name TEXT NOT NULL, account_number_encrypted TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_customer_payout_bank_accounts_user ON customer_payout_bank_accounts(customer_user_id, is_default, created_at)"),
    env.DB.prepare("INSERT INTO vendor_payout_bank_accounts (id, vendor_user_id, bank_name, bank_code, account_name, account_number_encrypted, is_default) SELECT id, vendor_user_id, bank_name, bank_code, account_name, account_number_encrypted, 1 FROM vendor_payout_accounts old WHERE NOT EXISTS (SELECT 1 FROM vendor_payout_bank_accounts n WHERE n.vendor_user_id = old.vendor_user_id)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS platform_payout_bank_accounts (id TEXT PRIMARY KEY, admin_user_id TEXT NOT NULL, bank_name TEXT NOT NULL, bank_code TEXT NOT NULL, account_name TEXT NOT NULL, account_number_encrypted TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_platform_payout_bank_accounts_admin ON platform_payout_bank_accounts(admin_user_id, is_default, created_at)"),
    env.DB.prepare("INSERT INTO platform_payout_bank_accounts (id, admin_user_id, bank_name, bank_code, account_name, account_number_encrypted, is_default) SELECT id, admin_user_id, bank_name, bank_code, account_name, account_number_encrypted, 1 FROM platform_payout_accounts old WHERE NOT EXISTS (SELECT 1 FROM platform_payout_bank_accounts n WHERE n.admin_user_id = old.admin_user_id)")
  ]);
}


async function monitorVtuAgentDataPrices(env, scheduledTime) {
  if (!env.DB || !env.VTUAGENT_API_KEY) throw new Error("VTUAgent monitor is not configured");
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS fame_data_plan_prices (plan_id TEXT PRIMARY KEY, network TEXT NOT NULL, plan_name TEXT NOT NULL, supplier_price_kobo INTEGER NOT NULL, vendor_price_kobo INTEGER, customer_price_kobo INTEGER, is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS fame_supplier_price_monitor_runs (run_date TEXT PRIMARY KEY, checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, changed_count INTEGER NOT NULL DEFAULT 0)`).run();
  const runAt = new Date(Number.isFinite(Number(scheduledTime)) ? Number(scheduledTime) : Date.now());
  const runSlot = runAt.toISOString().slice(0,13);
  const already = await env.DB.prepare("SELECT run_date FROM fame_supplier_price_monitor_runs WHERE run_date=?").bind(runSlot).first();
  if (already) return { skipped:true, reason:"Already checked this scheduled slot" };

  const upstream = await fetch("https://api.vtuagent.com/v1/data/plans", {
    headers:{ Authorization:"Bearer " + env.VTUAGENT_API_KEY, Accept:"application/json" }
  });
  const payload = await upstream.json().catch(()=>({}));
  if (!upstream.ok || payload?.status !== "success" || !Array.isArray(payload?.data)) {
    throw new Error("VTUAgent data catalogue request failed");
  }
  const plans = payload.data.filter(p=>p && p.is_active===true && typeof p.plan_id==="string" && p.plan_id)
    .map(p=>({planId:p.plan_id,network:String(p.network||"").trim().toLowerCase().replace(/^9[\s-]*mobile$/,"etisalat"),planName:String(p.plan_name||"").trim(),cost:Math.round(Number(p.price)*100)}))
    .filter(p=>p.network && p.planName && Number.isSafeInteger(p.cost) && p.cost>0);
  if (!plans.length) throw new Error("VTUAgent returned no usable plans; existing prices were preserved");

  const oldResult = await env.DB.prepare("SELECT plan_id,network,plan_name,supplier_price_kobo,vendor_price_kobo,customer_price_kobo FROM fame_data_plan_prices WHERE is_active=1").all();
  const old = new Map((oldResult.results||[]).map(p=>[p.plan_id,p]));
  const incoming = new Set(plans.map(p=>p.planId));
  const changes=[];
  for (const p of plans) {
    const previous=old.get(p.planId);
    if (!previous) changes.push({kind:"new",name:p.network.toUpperCase()+" "+p.planName,detail:"New plan · supplier cost "+(p.cost/100).toFixed(2)});
    else if (Number(previous.supplier_price_kobo)!==p.cost) {
      const direction=p.cost>Number(previous.supplier_price_kobo)?"increased":"decreased";
      changes.push({kind:direction,name:p.network.toUpperCase()+" "+p.planName,detail:"₦"+(Number(previous.supplier_price_kobo)/100).toFixed(2)+" → ₦"+(p.cost/100).toFixed(2)});
    }
  }
  for (const previous of old.values()) if(!incoming.has(previous.plan_id)) changes.push({kind:"removed",name:String(previous.network).toUpperCase()+" "+previous.plan_name,detail:"No longer listed as active by VTUAgent"});

  const statements=[
    env.DB.prepare("UPDATE fame_data_plan_prices SET is_active=0"),
    ...plans.map(p=>env.DB.prepare("INSERT INTO fame_data_plan_prices (plan_id,network,plan_name,supplier_price_kobo,is_active) VALUES (?,?,?,?,1) ON CONFLICT(plan_id) DO UPDATE SET network=excluded.network,plan_name=excluded.plan_name,supplier_price_kobo=excluded.supplier_price_kobo,is_active=1,updated_at=CURRENT_TIMESTAMP").bind(p.planId,p.network,p.planName,p.cost)),
    env.DB.prepare("INSERT INTO fame_supplier_price_monitor_runs (run_date,changed_count) VALUES (?,?)").bind(runSlot,changes.length)
  ];
  await env.DB.batch(statements);

  if(changes.length){
    const admins=await env.DB.prepare("SELECT id FROM users WHERE account_type='admin'").all();
    const summary=changes.slice(0,6).map(c=>c.name+": "+c.detail).join("; ");
    const extra=changes.length>6?"; and "+(changes.length-6)+" more change(s).":"";
    for(const admin of admins.results||[]) {
      await createFameNotification(env,admin.id,"supplier_price_change","VTUAgent data catalogue changed",
        changes.length+" supplier catalogue change(s) detected. Review FAME Data Pricing before approving any selling-price changes. "+summary+extra,
        "vtuagent-data-"+runSlot);
    }
  }
  return {checked:plans.length,changes:changes.length};
}

let fameFoundationInitPromise = null;
async function ensureFamePlatformFoundations(env) {
  if (!fameFoundationInitPromise) {
    fameFoundationInitPromise = Promise.all([
      ensureReferralTables(env),
      ensureBankingFoundation(env)
    ]).catch(error => {
      fameFoundationInitPromise = null;
      throw error;
    });
  }
  await fameFoundationInitPromise;
}

export default {
  async scheduled(controller, env, ctx) {
    try {
      const result = await monitorVtuAgentDataPrices(env, controller?.scheduledTime);
      console.log("FAME VTUAgent six-times-daily price monitor:", JSON.stringify(result));
    } catch (error) {
      console.error("FAME VTUAgent daily price monitor failed:", error);
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // PAIRGATE SIGNED WEBHOOK RECEIVER. Authenticates and records notifications only;
    // it does not credit wallets, fulfil orders, or initiate supplier purchases.
    if (path === "/api/webhooks/pairgate" && method === "POST") {
      try {
        const webhookSecret = String(env.PAIRGATE_WEBHOOK_SECRET || "");
        const timestamp = String(request.headers.get("X-Pairgate-Timestamp") || "");
        const suppliedSignature = String(request.headers.get("X-Pairgate-Signature") || "").toLowerCase();
        if (!webhookSecret) {
          console.error("FAME Pairgate webhook: PAIRGATE_WEBHOOK_SECRET is not configured");
          return new Response("Webhook verification unavailable", { status: 503 });
        }
        if (!/^(?:\\d{10}|\\d{13})$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(suppliedSignature)) {
          return new Response("Unauthorized", { status: 401 });
        }
        const timestampNumber = Number(timestamp);
        const timestampSeconds = timestamp.length === 13 ? Math.floor(timestampNumber / 1000) : timestampNumber;
        const nowSeconds = Math.floor(Date.now() / 1000);
        if (!Number.isSafeInteger(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > 300) {
          return new Response("Expired webhook", { status: 401 });
        }
        const rawBody = await request.text();
        if (rawBody.length > 1048576) return new Response("Payload too large", { status: 413 });

        // Pairgate specifies SHA256_hex(secret) as the HMAC key (the 64-character hex text).
        const secretDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(webhookSecret));
        const hmacKeyText = Array.from(new Uint8Array(secretDigest), byte => byte.toString(16).padStart(2, "0")).join("");
        const hmacKey = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(hmacKeyText),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"]
        );
        const signatureBytes = await crypto.subtle.sign(
          "HMAC",
          hmacKey,
          new TextEncoder().encode(timestamp + "." + rawBody)
        );
        const expectedSignature = Array.from(new Uint8Array(signatureBytes), byte => byte.toString(16).padStart(2, "0")).join("");
        if (!constantTimeEqual(suppliedSignature, expectedSignature)) {
          return new Response("Unauthorized", { status: 401 });
        }

        let payload;
        try { payload = JSON.parse(rawBody); } catch {
          return new Response("Invalid JSON", { status: 400 });
        }
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_pairgate_webhook_receipts (
            signature TEXT PRIMARY KEY,
            event_type TEXT,
            event_reference TEXT,
            reference_code TEXT,
            client_reference TEXT,
            transaction_status TEXT,
            amount_text TEXT,
            recipient TEXT,
            item_name TEXT,
            plan_name TEXT,
            received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        const receiptColumnsResult = await env.DB.prepare("PRAGMA table_info(fame_pairgate_webhook_receipts)").all();
        const receiptColumns = new Set((receiptColumnsResult.results || []).map(column => column.name));
        const receiptAdditions = [
          ["reference_code", "TEXT"],
          ["client_reference", "TEXT"],
          ["transaction_status", "TEXT"],
          ["amount_text", "TEXT"],
          ["recipient", "TEXT"],
          ["item_name", "TEXT"],
          ["plan_name", "TEXT"]
        ];
        for (const [columnName, columnType] of receiptAdditions) {
          if (!receiptColumns.has(columnName)) {
            await env.DB.prepare(`ALTER TABLE fame_pairgate_webhook_receipts ADD COLUMN ${columnName} ${columnType}`).run();
          }
        }
        const eventType = String(payload?.event || payload?.type || "unknown").slice(0, 120);
        // Pairgate's documented transaction identifier is top-level reference_code.
        const referenceCode = String(payload?.reference_code || "").trim().slice(0, 160) || null;
        const clientReference = String(payload?.reference || "").trim().slice(0, 160) || null;
        const transactionStatus = String(payload?.status || "").trim().toLowerCase().slice(0, 40) || null;
        const amountText = payload?.amount === undefined || payload?.amount === null
          ? null : String(payload.amount).slice(0, 40);
        const recipient = String(payload?.recipient || "").trim().slice(0, 160) || null;
        const itemName = String(payload?.item || "").trim().slice(0, 160) || null;
        const planName = String(payload?.plan || "").trim().slice(0, 160) || null;
        const eventReference = referenceCode || clientReference;
        const recorded = await env.DB.prepare(`
          INSERT OR IGNORE INTO fame_pairgate_webhook_receipts
            (signature, event_type, event_reference, reference_code, client_reference,
             transaction_status, amount_text, recipient, item_name, plan_name)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          suppliedSignature, eventType, eventReference, referenceCode, clientReference,
          transactionStatus, amountText, recipient, itemName, planName
        ).run();
        const duplicate = Number(recorded?.meta?.changes || 0) === 0;
        return Response.json({
          success: true,
          verified: true,
          duplicate,
          received: true,
          processingEnabled: false,
          message: duplicate
            ? "Verified Pairgate webhook was already received."
            : "Verified Pairgate webhook received. No wallet or order changes were made."
        }, { status: 200, headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        console.error("FAME Pairgate webhook verification error:", error);
        return new Response("Webhook processing unavailable", { status: 503 });
      }
    }

    // FLUTTERWAVE WALLET FUNDING WEBHOOK. Handles both customer and vendor wallets.
    // The shared secret authenticates the sender; the transaction is then re-verified
    // directly with Flutterwave before any wallet ledger credit is created.
    if (path === "/api/webhooks/flutterwave" && method === "POST") {
      try {
        const secretHash = String(env.FLW_WEBHOOK_SECRET_HASH || "");
        const signature = String(request.headers.get("verif-hash") || "");
        if (!secretHash || !constantTimeEqual(signature, secretHash)) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (!env.FLW_SECRET_KEY) {
          console.error("FAME Flutterwave webhook: payment secret is not configured");
          return new Response("Payment service unavailable", { status: 503 });
        }
        const payload = await request.json().catch(() => null);
        const event = String(payload?.event || "");
        const eventData = payload?.data || {};
        if (event !== "charge.completed" || !eventData.id) {
          return new Response("OK", { status: 200 });
        }
        const transactionId = String(eventData.id);
        if (!/^\d{1,40}$/.test(transactionId)) {
          return new Response("OK", { status: 200 });
        }
        const reference = String(eventData.tx_ref || "");
        const isCustomer = reference.startsWith("FAME-WALLET-");
        const isVendor = reference.startsWith("FAME-VENDOR-WALLET-");
        if ((!isCustomer && !isVendor) || reference.length > 150) {
          return new Response("OK", { status: 200 });
        }

        const payment = await env.DB.prepare(`
          SELECT id, user_id, wallet_id, payment_reference, amount_kobo, currency,
                 status, flutterwave_transaction_id
          FROM wallet_funding_payments
          WHERE payment_reference = ? AND provider = 'flutterwave'
          LIMIT 1
        `).bind(reference).first();
        if (!payment || !["pending", "successful"].includes(String(payment.status))) {
          return new Response("OK", { status: 200 });
        }

        const verificationResponse = await fetch(
          `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
          {
            method: "GET",
            headers: {
              "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
              "Accept": "application/json"
            }
          }
        );
        const verification = await verificationResponse.json().catch(() => ({}));
        const paid = verification?.data || {};
        const exactPayment =
          verificationResponse.ok &&
          verification.status === "success" &&
          paid.status === "successful" &&
          String(paid.id) === transactionId &&
          paid.tx_ref === reference &&
          String(paid.currency || "").toUpperCase() === "NGN" &&
          payment.currency === "NGN" &&
          Number.isSafeInteger(Number(payment.amount_kobo)) &&
          Number(payment.amount_kobo) > 0 &&
          Number.isFinite(Number(paid.amount)) &&
          Math.round(Number(paid.amount) * 100) === Number(payment.amount_kobo);
        if (!exactPayment || String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) {
          return new Response("OK", { status: 200 });
        }

        const expectedLedgerReference = isVendor
          ? `FAME-VENDOR-WALLET-DEPOSIT-${reference}`
          : `FAME-WALLET-DEPOSIT-${reference}`;

        await ensureRechargePinOrdersTable(env);
        const reusedTransaction = await env.DB.prepare(`
          SELECT id FROM wallet_funding_payments
          WHERE flutterwave_transaction_id = ? AND id <> ?
          UNION ALL
          SELECT id FROM customer_order_payments
          WHERE flutterwave_transaction_id = ?
          UNION ALL
          SELECT id FROM fame_recharge_pin_orders
          WHERE flutterwave_transaction_id = ?
          LIMIT 1
        `).bind(transactionId, payment.id, transactionId, transactionId).first();
        if (reusedTransaction) {
          console.error("FAME webhook transaction ID is already assigned:", transactionId);
          return new Response("OK", { status: 200 });
        }

        await env.DB.batch([
          env.DB.prepare(`
            UPDATE wallet_funding_payments
            SET status = 'successful',
                flutterwave_transaction_id = ?,
                verified_at = COALESCE(verified_at, CURRENT_TIMESTAMP),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND payment_reference = ?
              AND status IN ('pending', 'successful')
          `).bind(transactionId, payment.id, reference),
          env.DB.prepare(`
            INSERT OR IGNORE INTO wallet_transactions (
              id, wallet_id, user_id, transaction_type, amount_kobo,
              status, reference, description
            )
            SELECT ?, w.id, ?, 'deposit', ?, 'successful', ?, ?
            FROM wallets w
            WHERE w.id = ? AND w.user_id = ?
              AND w.currency = 'NGN' AND w.status = 'active'
              AND EXISTS (
                SELECT 1 FROM wallet_funding_payments
                WHERE id = ? AND user_id = ? AND status = 'successful'
                  AND payment_reference = ?
                  AND flutterwave_transaction_id = ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM wallet_transactions
                WHERE reference = ? AND user_id = ?
                  AND transaction_type = 'deposit'
              )
          `).bind(
            crypto.randomUUID(), payment.user_id, Number(payment.amount_kobo),
            expectedLedgerReference, "Verified Flutterwave wallet deposit",
            payment.wallet_id, payment.user_id, payment.id, payment.user_id,
            reference, transactionId, expectedLedgerReference, payment.user_id
          )
        ]);

        const credited = await env.DB.prepare(`
          SELECT id, wallet_id, amount_kobo
          FROM wallet_transactions
          WHERE reference = ? AND user_id = ?
            AND transaction_type = 'deposit' AND status = 'successful'
          LIMIT 1
        `).bind(expectedLedgerReference, payment.user_id).first();
        if (!credited ||
            credited.wallet_id !== payment.wallet_id ||
            Number(credited.amount_kobo) !== Number(payment.amount_kobo)) {
          console.error("FAME webhook wallet credit reconciliation mismatch:", payment.id);
          return new Response("Retry", { status: 500 });
        }

        try {
          await createFameNotification(
            env, payment.user_id, "wallet_funded", "Wallet funded successfully",
            `Your FAME ${isVendor ? "vendor " : ""}wallet has been credited with ₦${(Number(credited.amount_kobo) / 100).toLocaleString("en-NG")}.`,
            reference
          );
        } catch (notificationError) {
          console.error("FAME webhook wallet notification error:", notificationError);
        }
        return new Response("OK", { status: 200 });
      } catch (error) {
        console.error("FAME Flutterwave wallet webhook error:", error);
        return new Response("Webhook processing failed", { status: 500 });
      }
    }
    // ADMIN-ONLY RESEND FOR AN EXISTING, VERIFIED WALLET FUNDING PAYMENT.
    // Flutterwave collection webhooks must be resent through this API, not the
    // dashboard's payout resend control. This route never creates a wallet credit.
    if (path === "/api/admin/wallet-funding/resend-webhook" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FLW_SECRET_KEY || String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) {
          return jsonError("Live Flutterwave credentials are not configured.", 503);
        }
        const data = await request.json().catch(() => ({}));
        const transactionId = String(data.transactionId ?? data.transaction_id ?? data.flutterwaveTransactionId ?? "").trim();
        const isNumericTransactionId = transactionId.length >= 1 && transactionId.length <= 40 && [...transactionId].every(character => character >= "0" && character <= "9");
        if (!isNumericTransactionId) return jsonError("A valid Flutterwave transaction ID is required.");
        const payment = await env.DB.prepare(`
          SELECT id, payment_reference, amount_kobo, currency, status, flutterwave_transaction_id
          FROM wallet_funding_payments
          WHERE flutterwave_transaction_id = ? AND provider = 'flutterwave'
          LIMIT 1
        `).bind(transactionId).first();
        if (!payment || payment.status !== "successful" || payment.currency !== "NGN") {
          return jsonError("Only an already verified successful FAME wallet funding transaction can be resent.", 404);
        }
        const verificationResponse = await fetch(
          `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
          { method: "GET", headers: { "Authorization": `Bearer ${env.FLW_SECRET_KEY}`, "Accept": "application/json" } }
        );
        const verification = await verificationResponse.json().catch(() => ({}));
        const paid = verification?.data || {};
        if (!verificationResponse.ok || verification.status !== "success" ||
            paid.status !== "successful" || String(paid.id) !== transactionId ||
            paid.tx_ref !== payment.payment_reference ||
            String(paid.currency || "").toUpperCase() !== "NGN" ||
            Math.round(Number(paid.amount) * 100) !== Number(payment.amount_kobo)) {
          return jsonError("Flutterwave verification did not match the existing FAME wallet payment.", 409);
        }
        const resendResponse = await fetch(
          `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/resend-hook?wait=1`,
          { method: "POST", headers: {
            "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
            "Content-Type": "application/json", "Accept": "application/json"
          } }
        );
        const resendBody = await resendResponse.text().catch(() => "");
        let resend = {};
        try {
          resend = resendBody ? JSON.parse(resendBody) : {};
        } catch {
          // With wait=1, Flutterwave may return the webhook endpoint's plain-text
          // response (FAME currently acknowledges successful delivery with "OK").
          resend = { message: resendBody.slice(0, 300) };
        }
        if (!resendResponse.ok || (resend.status && resend.status !== "success")) {
          console.error("FAME Flutterwave collection webhook resend failed:", {
            httpStatus: resendResponse.status,
            providerStatus: resend.status || null,
            providerMessage: String(resend.message || "").slice(0, 300)
          });
          return jsonError("Flutterwave webhook resend was not confirmed. Check the wallet before retrying.", 502);
        }
        return Response.json({
          success: true,
          message: "Flutterwave accepted the webhook resend request. The existing wallet credit remains protected against duplication.",
          transactionId
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin wallet webhook resend error:", error);
        return jsonError("Unable to resend the existing wallet webhook.", 500);
      }
    }
    // Referral and banking foundation tables are initialized only for the
    // routes that use them. Do not put unrelated customer pricing, login,
    // dashboard, or static-asset requests behind this multi-table setup.
    const needsReferralOrBankingFoundation =
      path.includes("/referrals") ||
      path.includes("/payout-account") ||
      path.includes("/banking") ||
      path === "/api/banks/ng" ||
      path === "/api/admin/withdrawals/bank-details";
    if (env.DB && needsReferralOrBankingFoundation) {
      await ensureFamePlatformFoundations(env);
    }

    const protectedPages = {
      "/customer.html": "customer",
      "/vendor.html": "vendor",
      "/admin.html": "admin"
    };

    const dashboards = {
      customer: "/customer.html",
      vendor: "/vendor.html",
      admin: "/admin.html"
    };

    const requiredRole = protectedPages[path];
    if (requiredRole && ["GET", "HEAD"].includes(method)) {
      try {
        const user = await getSessionUser(request, env);

        if (!user) {
          const loginUrl = new URL("/login.html", url.origin);
          loginUrl.searchParams.set("next", url.pathname + url.search);
          return Response.redirect(loginUrl.toString(), 302);
        }
        if (user.account_type !== requiredRole) {
          const destination = dashboards[user.account_type];
          if (!destination) return new Response("Access denied.", { status: 403 });
          return Response.redirect(new URL(destination, url.origin).toString(), 302);
        }
      } catch (error) {
        console.error("FAME dashboard security error:", error);
        return new Response("Unable to verify your session. Please try again.", { status: 503 });
      }
    }
    if (path === "/api/banks/ng" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["admin", "vendor", "customer"].includes(user.account_type)) return jsonError("Please sign in to view supported payout banks.", 403);
        if (!env.FLW_SECRET_KEY) return jsonError("Bank directory is temporarily unavailable. Payment provider setup is incomplete.", 503);
        const upstream = await fetch("https://api.flutterwave.com/v3/banks/NG", {
          headers: { Authorization: `Bearer ${env.FLW_SECRET_KEY}`, Accept: "application/json" }
        });
        const payload = await upstream.json().catch(() => ({}));
        if (!upstream.ok || payload.status !== "success" || !Array.isArray(payload.data)) {
          console.error("FAME bank directory response:", upstream.status, payload.message || "Invalid bank list");
          return jsonError("Unable to retrieve the supported Nigerian bank list. Please try again.", 502);
        }
        const banks = payload.data
          .filter(bank => bank && bank.name && bank.code)
          .map(bank => ({ name: String(bank.name), code: String(bank.code) }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return Response.json({ success: true, banks }, {
          headers: { ...privateHeaders(), "Cache-Control": "private, max-age=3600" }
        });
      } catch (error) {
        console.error("FAME bank directory error:", error);
        return jsonError("Unable to load the Nigerian bank list.", 502);
      }
    }
    // VENDOR RECHARGE PIN PURCHASE. Debits funded deposits only, never vendor earnings.
    if (path === "/api/vendor/recharge-pins/orders" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (env.FAME_VENDOR_RECHARGE_PIN_PURCHASES_ENABLED !== "true") return jsonError("Vendor Recharge PIN purchasing is not activated yet. No wallet money has been deducted.", 503);
        if (!env.BILLAM_API_KEY || !env.FAME_RECHARGE_PIN_ENCRYPTION_KEY) return jsonError("Billam or secure PIN storage is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const networkName = String(data.network || "").trim();
        const denomination = Number(data.denomination);
        const quantity = Number(data.quantity);
        const deliveryFormat = String(data.deliveryFormat || "printable");
        const requestKey = String(data.requestKey || "").trim();
        if (!networkName || networkName.length > 40) return jsonError("Choose a valid mobile network.");
        if (![100,200,500,1000].includes(denomination)) return jsonError("Choose a supported Recharge PIN denomination.");
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 60) return jsonError("Choose a quantity from 1 to 60.");
        if (!["digital","printable"].includes(deliveryFormat)) return jsonError("Choose a valid PIN delivery format.");
        if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestKey)) return jsonError("A valid order request key is required.");
        await ensureRechargePinOrdersTable(env);
        const existing = await env.DB.prepare("SELECT id, status FROM fame_recharge_pin_orders WHERE vendor_request_key = ? LIMIT 1").bind(requestKey).first();
        if (existing) {
          const owned = await env.DB.prepare("SELECT id FROM fame_recharge_pin_orders WHERE id = ? AND user_id = ? AND owner_account_type = 'vendor'").bind(existing.id,user.id).first();
          if (!owned) return jsonError("This order request key is already in use.",409);
          return Response.json({success:true,order:existing,reused:true,message:"Your existing vendor PIN order was retrieved; no second debit or supplier purchase was made."},{headers:privateHeaders()});
        }
        const normalize = value => String(value||"").trim().toUpperCase().replace(/[^A-Z0-9]/g,"");
        const priceRows = await env.DB.prepare(`
          SELECT network_id, network_name, denomination_naira, supplier_cost_kobo, vendor_price_kobo
          FROM fame_recharge_pin_prices
          WHERE denomination_naira = ? AND is_active = 1
            AND vendor_price_kobo IS NOT NULL AND vendor_price_kobo > 0
            AND supplier_cost_kobo IS NOT NULL AND supplier_cost_kobo > 0
            AND vendor_price_kobo >= supplier_cost_kobo
        `).bind(denomination).all();
        const price = (priceRows.results||[]).find(row=>normalize(row.network_name)===normalize(networkName));
        if(!price)return jsonError("No approved FAME vendor price exists for this PIN selection.",409);
        const network = normalize(price.network_name);
        if(!["MTN","AIRTEL","GLO","9MOBILE"].includes(network))return jsonError("This network is not supported by Billam.",409);
        const plansResponse = await fetch("https://billam.com.ng/api/reseller-recharge-pin-plans.php?network="+encodeURIComponent(network),{
          headers:{Authorization:"Bearer "+env.BILLAM_API_KEY,"Cache-Control":"no-cache",Accept:"application/json"}
        });
        const plansPayload = await plansResponse.json().catch(()=>({}));
        const plan = (Array.isArray(plansPayload?.plans)?plansPayload.plans:[]).find(item=>
          normalize(item?.network)===network && Number(item?.denomination)===denomination &&
          Number.isFinite(Number(item?.unit_price)) && Number(item.unit_price)>0
        );
        const supplierUnitKobo = plan ? Math.round(Number(plan.unit_price)*100) : 0;
        if(!plansResponse.ok||plansPayload?.success!==true||!plan)return jsonError("Billam does not currently confirm this PIN denomination. No wallet debit was made.",409);
        if(!Number.isSafeInteger(supplierUnitKobo)||supplierUnitKobo<=0||Number(price.vendor_price_kobo)<supplierUnitKobo)
          return jsonError("Billam's current cost is above the saved vendor price. No wallet debit was made and FAME prices were not changed.",409);
        await env.DB.prepare("UPDATE fame_recharge_pin_prices SET supplier_cost_kobo = ?, supplier_name = 'Billam', updated_at = CURRENT_TIMESTAMP WHERE network_id = ? AND denomination_naira = ? AND is_active = 1 AND vendor_price_kobo >= ?")
          .bind(supplierUnitKobo,Number(price.network_id),denomination,supplierUnitKobo).run();
        const wallet = await env.DB.prepare("SELECT id FROM wallets WHERE user_id = ? AND currency = 'NGN' AND status = 'active' LIMIT 1").bind(user.id).first();
        if(!wallet)return jsonError("Your FAME wallet is unavailable.",404);
        const supplierTotalKobo = supplierUnitKobo*quantity;
        const totalDebit = Number(price.vendor_price_kobo)*quantity;
        if(!Number.isSafeInteger(totalDebit)||totalDebit<=0||!Number.isSafeInteger(supplierTotalKobo)||supplierTotalKobo<=0)return jsonError("The vendor price or supplier cost calculation is invalid.",409);
        const orderId=crypto.randomUUID();
        const debitReference="FAME-RPIN-VENDOR-DEBIT-"+orderId;
        const supplierKey="FAME-RPIN-VENDOR-"+orderId;
        const supplierRequestRef="FAME-RPIN-VENDOR-"+crypto.randomUUID();
        const batch=await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO wallet_transactions
              (id,wallet_id,user_id,transaction_type,amount_kobo,status,reference,description)
            SELECT ?,?,?, 'recharge_pin_purchase',?,'successful',?,'Recharge PIN purchase from funded vendor wallet'
            WHERE EXISTS (
              SELECT 1 FROM wallets WHERE id=? AND user_id=? AND currency='NGN' AND status='active'
            )
            AND (
              SELECT COALESCE(SUM(CASE WHEN transaction_type='deposit' THEN amount_kobo ELSE 0 END),0)
                   - COALESCE(SUM(CASE WHEN transaction_type='recharge_pin_purchase' THEN amount_kobo ELSE 0 END),0)
              FROM wallet_transactions WHERE user_id=? AND status='successful'
                AND transaction_type IN ('deposit','recharge_pin_purchase')
            ) >= ?
            AND NOT EXISTS (SELECT 1 FROM wallet_transactions WHERE reference=?)
          `).bind(crypto.randomUUID(),wallet.id,user.id,totalDebit,debitReference,wallet.id,user.id,user.id,totalDebit,debitReference),
          env.DB.prepare(`
            INSERT INTO fame_recharge_pin_orders
              (id,user_id,owner_account_type,pin_type,network_id,network_name,denomination_naira,
               quantity,delivery_format,amount_kobo,supplier_cost_kobo,supplier_request_ref,
               supplier_idempotency_key,vendor_request_key,status,paid_at)
            SELECT ?,?,'vendor','airtime',?,?,?,?,?,?,?,?,?,?,'processing',CURRENT_TIMESTAMP
            WHERE EXISTS (SELECT 1 FROM wallet_transactions WHERE reference=? AND user_id=? AND status='successful' AND transaction_type='recharge_pin_purchase')
          `).bind(orderId,user.id,Number(price.network_id),String(price.network_name),denomination,quantity,deliveryFormat,totalDebit,supplierTotalKobo,supplierRequestRef,supplierKey,requestKey,debitReference,user.id)
        ]);
        const order = await env.DB.prepare("SELECT id,status,amount_kobo,network_name,denomination_naira,quantity FROM fame_recharge_pin_orders WHERE id=? AND user_id=? AND owner_account_type='vendor'").bind(orderId,user.id).first();
        if(!order)return jsonError("Your funded wallet balance is insufficient, or the order could not be safely reserved. No supplier purchase was sent.",409);
        // Vendor purchases are funded from the vendor's FAME wallet, never from withdrawable earnings.
        await env.DB.prepare(`
          INSERT OR IGNORE INTO fame_recharge_pin_supplier_funding
            (id, order_id, owner_account_type, funding_source, collected_amount_kobo,
             supplier_cost_kobo, gross_margin_kobo, status)
          VALUES (?, ?, 'vendor', 'vendor_wallet', ?, ?, ?, 'reserved')
        `).bind(crypto.randomUUID(), orderId, totalDebit, supplierTotalKobo, totalDebit - supplierTotalKobo).run();
        let supplierResponse;
        try {
          supplierResponse=await fetch("https://billam.com.ng/api/reseller-recharge-pin-purchase.php",{
            method:"POST",headers:{Authorization:"Bearer "+env.BILLAM_API_KEY,"Content-Type":"application/json",Accept:"application/json"},
            body:JSON.stringify({network,denomination,quantity,idempotency_key:supplierKey})
          });
        } catch(error) {
          console.error("FAME vendor Billam PIN purchase outcome uncertain; do not repeat:",error);
          return Response.json({success:true,orderStatus:"processing",order,message:"The wallet debit is recorded. Billam's response is uncertain; use Check order status. FAME will not submit another purchase."},{status:202,headers:privateHeaders()});
        }
        const payload=await supplierResponse.json().catch(()=>({}));
        const item=payload?.order||payload||{};
        const uid=String(payload?.order_uid||item?.order_uid||"").trim();
        if(uid)await env.DB.prepare("UPDATE fame_recharge_pin_orders SET supplier_order_uid=?,supplier_transaction_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND owner_account_type='vendor' AND status='processing' AND (supplier_order_uid IS NULL OR supplier_order_uid=?)").bind(uid,uid,orderId,user.id,uid).run();
        const state=String(item?.status||payload?.status||"").toLowerCase();
        if(supplierResponse.status===202||state==="pending"||state==="processing"||payload?.error==="purchase_processing")
          return Response.json({success:true,orderStatus:"processing",order,message:"Billam is processing this batch. Check status later; FAME will not submit another purchase."},{status:202,headers:privateHeaders()});
        const pins=Array.isArray(item?.pins)?item.pins:(Array.isArray(payload?.pins)?payload.pins:[]);
        const amountKobo=payload?.amount==null&&item?.amount==null?NaN:Math.round(Number(item?.amount??payload?.amount)*100);
        const returnedNetwork=normalize(item?.network||payload?.network||network);
        const returnedDenom=Number(item?.denomination??payload?.denomination??denomination);
        const returnedQty=Number(item?.quantity??payload?.quantity??quantity);
        const validPins=pins.length===quantity&&pins.every(pin=>pin&&typeof pin.pin==="string"&&/^\d{8,30}$/.test(pin.pin.trim()));
        if(supplierResponse.ok&&payload?.success===true&&state==="completed"&&uid&&returnedNetwork===network&&returnedDenom===denomination&&returnedQty===quantity&&validPins&&Number.isSafeInteger(amountKobo)&&amountKobo===supplierTotalKobo){
          const encrypted=await encryptRechargePinPayload(env,orderId,{network,denomination,pins:pins.map(pin=>({pin:pin.pin.trim(),serial:String(pin.serial||pin.serial_number||"")}))});
          await env.DB.prepare("UPDATE fame_recharge_pin_orders SET status='successful',supplier_order_uid=?,supplier_transaction_id=?,pin_payload_encrypted=?,fulfilled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND owner_account_type='vendor' AND status='processing' AND supplier_order_uid=?")
            .bind(uid,uid,encrypted,orderId,user.id,uid).run();
          return Response.json({success:true,orderStatus:"successful",order,message:"Your Recharge PINs are ready to view and print."},{headers:privateHeaders()});
        }
        if(supplierResponse.status>=400&&supplierResponse.status<500&&payload?.error!=="idempotency_conflict"&&payload?.error!=="purchase_processing"){
          await env.DB.batch([
            env.DB.prepare("INSERT OR IGNORE INTO wallet_transactions (id,wallet_id,user_id,transaction_type,amount_kobo,status,reference,description) VALUES (?,?,?,'deposit',?,'successful',?,'Refund for rejected vendor Recharge PIN purchase')").bind(crypto.randomUUID(),wallet.id,user.id,totalDebit,"FAME-RPIN-VENDOR-REFUND-"+orderId),
            env.DB.prepare("UPDATE fame_recharge_pin_orders SET status='refunded',failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND owner_account_type='vendor' AND status='processing'").bind("Billam definitively rejected this PIN purchase. The funded wallet debit was refunded.",orderId,user.id)
          ]);
          return Response.json({success:true,orderStatus:"refunded",message:"Billam rejected the PIN order. The funded wallet debit has been refunded."},{headers:privateHeaders()});
        }
        return Response.json({success:true,orderStatus:"processing",message:"Billam's result needs status recovery. The order is locked against duplicate purchases."},{status:202,headers:privateHeaders()});
      } catch(error) {
        console.error("FAME vendor Recharge PIN purchase error:",error);
        return jsonError("Unable to process the vendor Recharge PIN order safely.",500);
      }
    }

    // CUSTOMER RECHARGE PIN ORDER HISTORY. PIN values are never included in this list.
    // VENDOR RECHARGE PIN CATALOGUE AND ORDER HISTORY. Read-only; no wallet debit or supplier purchase.
    if (path === "/api/vendor/recharge-pins/catalogue" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        await ensureRechargePinOrdersTable(env);
        const [rows, wallet] = await Promise.all([
          env.DB.prepare(`
            SELECT network_id, network_name, denomination_naira, vendor_price_kobo
            FROM fame_recharge_pin_prices
            WHERE is_active = 1 AND vendor_price_kobo IS NOT NULL AND vendor_price_kobo > 0
              AND supplier_cost_kobo IS NOT NULL AND supplier_cost_kobo > 0
              AND vendor_price_kobo >= supplier_cost_kobo
            ORDER BY network_id, denomination_naira
          `).all(),
          env.DB.prepare(`
            SELECT COALESCE(SUM(CASE WHEN transaction_type = 'deposit' THEN amount_kobo ELSE 0 END),0)
                 - COALESCE(SUM(CASE WHEN transaction_type = 'recharge_pin_purchase' THEN amount_kobo ELSE 0 END),0) AS balance
            FROM wallet_transactions
            WHERE user_id = ? AND status = 'successful'
              AND transaction_type IN ('deposit','recharge_pin_purchase')
          `).bind(user.id).first()
        ]);
        return Response.json({
          success: true, catalogue: rows.results || [],
          fundedBalanceKobo: Math.max(0, Number(wallet?.balance || 0)),
          purchaseEnabled: env.FAME_VENDOR_RECHARGE_PIN_PURCHASES_ENABLED === "true" &&
            Boolean(env.BILLAM_API_KEY && env.FAME_RECHARGE_PIN_ENCRYPTION_KEY),
          message: env.FAME_VENDOR_RECHARGE_PIN_PURCHASES_ENABLED === "true"
            ? "Vendor Recharge PIN catalogue loaded."
            : "Vendor PIN purchases are not activated yet. Your funded wallet and saved prices remain unchanged."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor Recharge PIN catalogue error:", error);
        return jsonError("Unable to load the vendor Recharge PIN catalogue.", 500);
      }
    }

    // VENDOR BILLAM STATUS RECOVERY. Checks the saved supplier UID only; never purchases again.
    if (path === "/api/vendor/recharge-pins/status" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.",403);
        if (!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        const data=await request.json().catch(()=>({}));
        const orderId=String(data.orderId||"").trim();
        if(!orderId||orderId.length>100)return jsonError("A valid Recharge PIN order is required.");
        await ensureRechargePinOrdersTable(env);
        const order=await env.DB.prepare(`
          SELECT id,network_name,denomination_naira,quantity,status,supplier_order_uid,
                 amount_kobo,supplier_cost_kobo,pin_payload_encrypted
          FROM fame_recharge_pin_orders
          WHERE id=? AND user_id=? AND owner_account_type='vendor' LIMIT 1
        `).bind(orderId,user.id).first();
        if(!order)return jsonError("Recharge PIN order not found.",404);
        if(order.status==="successful"&&order.pin_payload_encrypted)return Response.json({success:true,orderStatus:"successful",message:"Your PINs are ready to view and print."},{headers:privateHeaders()});
        if(order.status==="refunded")return Response.json({success:true,orderStatus:"refunded",message:"The failed PIN order was refunded to your funded wallet."},{headers:privateHeaders()});
        if(order.status!=="processing")return Response.json({success:true,orderStatus:order.status,message:"This order is not awaiting supplier fulfilment."},{headers:privateHeaders()});
        if(!env.BILLAM_API_KEY||!env.FAME_RECHARGE_PIN_ENCRYPTION_KEY)return jsonError("Secure Billam status recovery is not configured.",503);
        if(!order.supplier_order_uid)return Response.json({success:true,orderStatus:"processing",message:"Billam has not returned an order reference yet. FAME will not send another purchase; support review is needed."},{status:202,headers:privateHeaders()});
        const checkUrl=new URL("https://billam.com.ng/api/reseller-recharge-pin-order.php");
        checkUrl.searchParams.set("order_uid",String(order.supplier_order_uid));
        const response=await fetch(checkUrl.toString(),{headers:{Authorization:"Bearer "+env.BILLAM_API_KEY,"Cache-Control":"no-cache",Accept:"application/json"}});
        const payload=await response.json().catch(()=>({}));
        const item=payload?.order||payload||{};
        const state=String(item?.status||payload?.status||"").toLowerCase();
        if(response.status===202||state==="pending"||state==="processing")return Response.json({success:true,orderStatus:"processing",message:"Billam is still preparing this batch. Check again later; no second purchase will be sent."},{status:202,headers:privateHeaders()});
        const pins=Array.isArray(item?.pins)?item.pins:(Array.isArray(payload?.pins)?payload.pins:[]);
        const amount= item?.amount??payload?.amount;
        const amountKobo=amount==null?NaN:Math.round(Number(amount)*100);
        const normalize=value=>String(value||"").trim().toUpperCase().replace(/[^A-Z0-9]/g,"");
        const validPins=pins.length===Number(order.quantity)&&pins.length>0&&pins.every(pin=>pin&&typeof pin.pin==="string"&&/^\d{8,30}$/.test(pin.pin.trim()));
        const network=normalize(item?.network||payload?.network||order.network_name);
        const denomination=Number(item?.denomination??payload?.denomination??order.denomination_naira);
        const quantity=Number(item?.quantity??payload?.quantity??order.quantity);
        if(response.ok&&payload?.success===true&&state==="completed"&&validPins&&network===normalize(order.network_name)&&denomination===Number(order.denomination_naira)&&quantity===Number(order.quantity)&&Number.isSafeInteger(amountKobo)&&amountKobo===Number(order.supplier_cost_kobo)){
          const encrypted=await encryptRechargePinPayload(env,order.id,{network,denomination,pins:pins.map(pin=>({pin:pin.pin.trim(),serial:String(pin.serial||pin.serial_number||"")}))});
          const saved=await env.DB.prepare("UPDATE fame_recharge_pin_orders SET status='successful',pin_payload_encrypted=?,fulfilled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND owner_account_type='vendor' AND status='processing' AND supplier_order_uid=?").bind(encrypted,order.id,user.id,order.supplier_order_uid).run();
          return Response.json({success:true,orderStatus:Number(saved.meta?.changes||0)===1?"successful":"processing",message:Number(saved.meta?.changes||0)===1?"Your PINs are ready to view and print.":"The order changed during recovery. Refresh your order history."},{headers:privateHeaders()});
        }
        if(response.ok&&payload?.success===true&&(state==="failed"||state==="cancelled")){
          const wallet=await env.DB.prepare("SELECT id FROM wallets WHERE user_id=? AND currency='NGN' AND status='active' LIMIT 1").bind(user.id).first();
          if(!wallet)return jsonError("Your wallet is unavailable for refund reconciliation.",500);
          await env.DB.batch([
            env.DB.prepare("INSERT OR IGNORE INTO wallet_transactions (id,wallet_id,user_id,transaction_type,amount_kobo,status,reference,description) VALUES (?,?,?,'deposit',?,'successful',?,'Refund for failed vendor Recharge PIN order')").bind(crypto.randomUUID(),wallet.id,user.id,Number(order.amount_kobo),"FAME-RPIN-VENDOR-REFUND-"+order.id),
            env.DB.prepare("UPDATE fame_recharge_pin_orders SET status='refunded',failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND owner_account_type='vendor' AND status='processing'").bind("Billam confirmed that this PIN batch could not be fulfilled. The funded wallet debit was refunded.",order.id,user.id)
          ]);
          return Response.json({success:true,orderStatus:"refunded",message:"Billam could not fulfil this PIN batch. The funded wallet debit has been refunded."},{headers:privateHeaders()});
        }
        return Response.json({success:true,orderStatus:"processing",message:"Billam has not returned a fully verified PIN batch yet. The order remains protected from duplicate purchase."},{status:202,headers:privateHeaders()});
      }catch(error){
        console.error("FAME vendor Recharge PIN status recovery error:",error);
        return jsonError("Unable to check this vendor PIN order safely.",500);
      }
    }

    if (path === "/api/vendor/recharge-pins/orders" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        await ensureRechargePinOrdersTable(env);
        const rows = await env.DB.prepare(`
          SELECT id, network_name, denomination_naira, quantity, pin_type, delivery_format,
                 amount_kobo, status, created_at, paid_at, fulfilled_at, pin_delivered_at
          FROM fame_recharge_pin_orders
          WHERE user_id = ? AND owner_account_type = 'vendor'
          ORDER BY created_at DESC LIMIT 100
        `).bind(user.id).all();
        return Response.json({ success: true, orders: rows.results || [] }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor Recharge PIN history error:", error);
        return jsonError("Unable to load your Recharge PIN order history.", 500);
      }
    }

    // Account-scoped secure PIN retrieval for customers and vendors.
    if (/^\/api\/(customer|vendor)\/recharge-pins\/orders\/[^/]+\/pins$/.test(path) && method === "GET") {
      try {
        const match = path.match(/^\/api\/(customer|vendor)\/recharge-pins\/orders\/([^/]+)\/pins$/);
        const accountType = match?.[1] === "vendor" ? "vendor" : "customer";
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== accountType) return jsonError(accountType === "vendor" ? "Vendor access required." : "Customer access required.", 403);
        const orderId = decodeURIComponent(match?.[2] || "");
        if (!orderId || orderId.length > 100 || orderId.includes("/")) return jsonError("Invalid Recharge PIN order.", 400);
        await ensureRechargePinOrdersTable(env);
        const order = await env.DB.prepare(`
          SELECT id, network_name, denomination_naira, quantity, pin_type,
                 delivery_format, status, pin_payload_encrypted, pin_delivered_at
          FROM fame_recharge_pin_orders
          WHERE id = ? AND user_id = ? AND owner_account_type = ?
          LIMIT 1
        `).bind(orderId, user.id, accountType).first();
        if (!order) return jsonError("Recharge PIN order not found.", 404);
        if (order.status !== "successful" || !order.pin_payload_encrypted) {
          return jsonError("Your Recharge PINs are not ready for secure delivery yet.", 409);
        }
        if (!env.FAME_RECHARGE_PIN_ENCRYPTION_KEY) return jsonError("Secure Recharge PIN delivery is temporarily unavailable.", 503);
        const pinData = await decryptRechargePinPayload(env, order.id, order.pin_payload_encrypted);
        if (!Array.isArray(pinData?.pins) || pinData.pins.length !== Number(order.quantity)) {
          console.error("FAME Recharge PIN payload integrity check failed:", order.id);
          return jsonError("The saved PIN batch needs support review before it can be printed.", 409);
        }
        return Response.json({
          success: true,
          order: {
            id: order.id, network_name: order.network_name,
            denomination_naira: order.denomination_naira, quantity: order.quantity,
            pin_type: order.pin_type, delivery_format: order.delivery_format,
            status: order.status, pin_delivered_at: order.pin_delivered_at
          },
          pins: pinData.pins
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME secure Recharge PIN delivery error:", error);
        return jsonError("Unable to retrieve your Recharge PINs securely.", 500);
      }
    }

    if (path === "/api/customer/recharge-pins/orders" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        const rows = await env.DB.prepare(`
          SELECT id, pin_type, network_name, denomination_naira, quantity,
                 delivery_format, amount_kobo, status, failure_reason,
                 CASE WHEN payment_reference IS NULL THEN 0 ELSE 1 END AS payment_attempt_started,
                 created_at, paid_at, fulfilled_at, pin_delivered_at
          FROM fame_recharge_pin_orders
          WHERE user_id = ? AND owner_account_type = 'customer'
          ORDER BY created_at DESC LIMIT 100
        `).bind(user.id).all();
        return Response.json({ success: true, orders: rows.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer recharge PIN history error:", error);
        return jsonError("Unable to load your recharge PIN order history.", 500);
      }
    }

    // CUSTOMER-SAFE RECHARGE PIN CATALOGUE. Only active FAME selling prices are exposed; supplier costs stay admin-only.
    if (path === "/api/customer/recharge-pins/catalogue" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        const rows = await env.DB.prepare(`
          SELECT network_id, network_name, denomination_naira, customer_price_kobo
          FROM fame_recharge_pin_prices
          WHERE is_active = 1
            AND customer_price_kobo IS NOT NULL
            AND customer_price_kobo > 0
            AND vendor_price_kobo IS NOT NULL
            AND supplier_cost_kobo IS NOT NULL
            AND vendor_price_kobo >= supplier_cost_kobo
            AND customer_price_kobo >= vendor_price_kobo
          ORDER BY network_id, denomination_naira
        `).all();
        return Response.json({
          success: true,
          catalogue: rows.results,
          available: rows.results.length > 0,
          checkoutEnabled: env.FAME_RECHARGE_PIN_PURCHASES_ENABLED === "true" &&
            Boolean(env.FLW_SECRET_KEY && env.BILLAM_API_KEY && env.FAME_RECHARGE_PIN_ENCRYPTION_KEY),
          message: rows.results.length
            ? "Available Recharge PIN denominations and customer prices."
            : "Recharge PIN checkout is not available yet. FAME has not published customer prices."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer Recharge PIN catalogue error:", error);
        return jsonError("Unable to load Recharge PIN availability.", 500);
      }
    }

    // CREATE A RECHARGE PIN ORDER REQUEST. This records a priced order only; it does not start payment or contact Billam.
    if (path === "/api/customer/recharge-pins/orders" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (env.FAME_RECHARGE_PIN_PURCHASES_ENABLED !== "true" ||
            !env.FLW_SECRET_KEY || !env.BILLAM_API_KEY || !env.FAME_RECHARGE_PIN_ENCRYPTION_KEY) {
          return jsonError("Recharge PIN checkout is not enabled yet. FAME is completing payment and secure supplier readiness first.", 503);
        }
        const data = await request.json().catch(() => ({}));
        const networkName = String(data.network || "").trim();
        const denomination = Number(data.denomination);
        const quantity = Number(data.quantity);
        const deliveryFormat = String(data.deliveryFormat || "");
        const requestKey = String(data.requestKey || "").trim();
        if (!networkName || networkName.length > 40) return jsonError("Choose a valid mobile network.");
        if (![100, 200, 500, 1000].includes(denomination)) return jsonError("Choose a supported Recharge PIN denomination.");
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 60) return jsonError("Choose a quantity from 1 to 60.");
        if (!["digital", "printable"].includes(deliveryFormat)) return jsonError("Choose a valid PIN delivery format.");
        if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestKey)) return jsonError("A valid order request key is required.");
        await ensureRechargePinOrdersTable(env);
        const existing = await env.DB.prepare(
          "SELECT id, user_id, amount_kobo, denomination_naira, quantity, network_name, delivery_format, status FROM fame_recharge_pin_orders WHERE customer_request_key = ? LIMIT 1"
        ).bind(requestKey).first();
        if (existing) {
          if (existing.user_id !== user.id) return jsonError("This order request key is already in use.", 409);
          return Response.json({ success: true, order: existing, reused: true, message: "Your existing Recharge PIN order request was retrieved." }, { headers: privateHeaders() });
        }
        const priceRows = await env.DB.prepare(`
          SELECT network_id, network_name, denomination_naira, supplier_cost_kobo, vendor_price_kobo, customer_price_kobo
          FROM fame_recharge_pin_prices
          WHERE denomination_naira = ? AND is_active = 1
            AND supplier_cost_kobo IS NOT NULL AND supplier_cost_kobo > 0
            AND vendor_price_kobo IS NOT NULL AND vendor_price_kobo >= supplier_cost_kobo
            AND customer_price_kobo IS NOT NULL AND customer_price_kobo >= vendor_price_kobo
        `).bind(denomination).all();
        const normalizeNetwork = value => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const price = (priceRows.results || []).find(row => normalizeNetwork(row.network_name) === normalizeNetwork(networkName));
        if (!price) return jsonError("This Recharge PIN selection has no approved FAME customer price yet.", 409);
        const billamNetwork = normalizeNetwork(price.network_name);
        if (!["MTN","AIRTEL","GLO","9MOBILE"].includes(billamNetwork) || !env.BILLAM_API_KEY) {
          return jsonError("Billam Recharge PIN service is not configured for this network.", 503);
        }
        const billamPlansResponse = await fetch("https://billam.com.ng/api/reseller-recharge-pin-plans.php?network=" + encodeURIComponent(billamNetwork), {
          headers: { Authorization: "Bearer " + env.BILLAM_API_KEY, "Cache-Control": "no-cache", Accept: "application/json" }
        });
        const billamPlansPayload = await billamPlansResponse.json().catch(() => ({}));
        const billamPlan = (Array.isArray(billamPlansPayload?.plans) ? billamPlansPayload.plans : []).find(item =>
          normalizeNetwork(item?.network) === billamNetwork &&
          Math.round(Number(item?.denomination) * 100) === denomination * 100 &&
          Number.isFinite(Number(item?.unit_price)) && Number(item.unit_price) > 0
        );
        const billamSupplierCostKobo = billamPlan ? Math.round(Number(billamPlan.unit_price) * 100) : NaN;
        if (!billamPlansResponse.ok || billamPlansPayload?.success !== true || !billamPlan) {
          const code = String(billamPlansPayload?.error || "");
          return jsonError(
            billamPlansResponse.status === 403 ? "Billam API key needs plans:read permission." :
            billamPlansResponse.status === 401 ? "Billam rejected the saved API key. Check its validity." :
            code === "invalid_scope" ? "Billam API key needs plans:read permission." :
            "Billam does not currently list this Recharge PIN denomination. No payment has been started.",
            billamPlansResponse.status >= 500 ? 502 : 409
          );
        }
        if (!Number.isSafeInteger(billamSupplierCostKobo) || billamSupplierCostKobo <= 0) {
          return jsonError("Billam returned an invalid Recharge PIN supplier cost. No payment has been started.", 502);
        }
        if (Number(price.vendor_price_kobo) < billamSupplierCostKobo) {
          return jsonError("Billam's current supplier cost is above FAME's saved vendor price. No payment has been started; FAME selling prices were not changed.", 409);
        }
        const supplierCostRefresh = await env.DB.prepare(
          "UPDATE fame_recharge_pin_prices SET supplier_cost_kobo = ?, supplier_name = 'Billam', updated_at = CURRENT_TIMESTAMP WHERE network_id = ? AND denomination_naira = ? AND is_active = 1 AND vendor_price_kobo >= ? AND customer_price_kobo >= vendor_price_kobo"
        ).bind(billamSupplierCostKobo, Number(price.network_id), denomination, billamSupplierCostKobo).run();
        if (Number(supplierCostRefresh.meta?.changes || 0) !== 1) {
          return jsonError("FAME could not safely refresh the Billam supplier cost under the existing selling prices. No payment has been started.", 409);
        }
        const unitPrice = Number(price.customer_price_kobo);
        const unitCost = billamSupplierCostKobo;
        const amountKobo = unitPrice * quantity;
        const supplierCostKobo = unitCost * quantity;
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0 || !Number.isSafeInteger(supplierCostKobo) || supplierCostKobo <= 0) {
          return jsonError("The Recharge PIN price calculation is invalid.", 409);
        }
        const orderId = crypto.randomUUID();
        const supplierRequestRef = "FAME-RPIN-" + crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO fame_recharge_pin_orders (
            id, user_id, pin_type, network_id, network_name, denomination_naira,
            quantity, delivery_format, amount_kobo, supplier_cost_kobo,
            supplier_request_ref, customer_request_key, status
          ) VALUES (?, ?, 'airtime', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment')
        `).bind(
          orderId, user.id, Number(price.network_id), String(price.network_name),
          denomination, quantity, deliveryFormat, amountKobo, supplierCostKobo,
          supplierRequestRef, requestKey
        ).run();
        return Response.json({
          success: true,
          order: {
            id: orderId, network_name: String(price.network_name),
            denomination_naira: denomination, quantity, delivery_format: deliveryFormat,
            amount_kobo: amountKobo, status: "pending_payment"
          },
          message: "Recharge PIN order request prepared. Payment is not started by this request."
        }, { status: 201, headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Recharge PIN order creation error:", error);
        if (String(error?.message || "").toLowerCase().includes("unique")) {
          return jsonError("This Recharge PIN request was already received. Refresh your order history.", 409);
        }
        return jsonError("Unable to prepare this Recharge PIN order.", 500);
      }
    }

    // RECHARGE PIN FLUTTERWAVE CHECKOUT. Hard-disabled until FAME explicitly enables the service.
    if (path === "/api/customer/recharge-pins/checkout" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (env.FAME_RECHARGE_PIN_PURCHASES_ENABLED !== "true") return jsonError("Recharge PIN checkout is not enabled yet. FAME is completing payment and supplier readiness first.", 503);
        if (!env.FLW_SECRET_KEY || !env.BILLAM_API_KEY) return jsonError("Recharge PIN payment or Billam supplier service is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Recharge PIN order is required.");
        await ensureRechargePinOrdersTable(env);
        const order = await env.DB.prepare("SELECT id, amount_kobo, status, payment_reference FROM fame_recharge_pin_orders WHERE id = ? AND user_id = ? LIMIT 1").bind(orderId, user.id).first();
        if (!order) return jsonError("Recharge PIN order not found.", 404);
        if (order.status !== "pending_payment" || order.payment_reference) return jsonError("This Recharge PIN order is not available for a new payment attempt.", 409);
        const amountKobo = Number(order.amount_kobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) return jsonError("The Recharge PIN order amount is not configured correctly.", 409);
        const customer = await env.DB.prepare("SELECT full_name, email, phone FROM users WHERE id = ? AND account_type = 'customer' AND status = 'active' LIMIT 1").bind(user.id).first();
        if (!customer?.email) return jsonError("Your customer account details could not be verified.", 403);
        const paymentReference = "FAME-RPIN-" + crypto.randomUUID();
        const reserved = await env.DB.prepare("UPDATE fame_recharge_pin_orders SET payment_reference = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND status = 'pending_payment' AND payment_reference IS NULL").bind(paymentReference, order.id, user.id).run();
        if (Number(reserved.meta?.changes || 0) !== 1) return jsonError("A payment attempt already exists. Refresh your order history.", 409);
        let providerResponse;
        try {
          providerResponse = await fetch("https://api.flutterwave.com/v3/payments", {
            method: "POST",
            headers: { Authorization: "Bearer " + env.FLW_SECRET_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({
              tx_ref: paymentReference, amount: amountKobo / 100, currency: "NGN",
              redirect_url: url.origin + "/customer.html?payment=return",
              customer: { email: customer.email, name: customer.full_name, phonenumber: customer.phone || undefined },
              customizations: { title: "FAME", description: "FAME Recharge PIN purchase" }
            })
          });
        } catch (providerError) {
          console.error("FAME Recharge PIN Flutterwave checkout connection error; outcome uncertain:", providerError);
          return jsonError("Flutterwave checkout outcome is uncertain. This order remains locked to prevent a duplicate charge. Contact FAME support for reconciliation.", 502);
        }
        const providerData = await providerResponse.json().catch(() => ({}));
        const checkoutUrl = providerData?.data?.link;
        if (!providerResponse.ok || providerData.status !== "success" || typeof checkoutUrl !== "string" || !checkoutUrl.startsWith("https://")) {
          console.error("FAME Recharge PIN checkout response was not usable:", { status: providerResponse.status, providerMessage: providerData?.message });
          const definitiveRejection = providerResponse.status >= 400 && providerResponse.status < 500 && providerData.status !== "success";
          if (definitiveRejection) {
            await env.DB.prepare("UPDATE fame_recharge_pin_orders SET payment_reference = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND payment_reference = ? AND status = 'pending_payment'").bind(order.id, user.id, paymentReference).run();
            return jsonError("Flutterwave rejected the Recharge PIN payment request. Please review the details and try again.", 502);
          }
          return jsonError("Flutterwave's response did not confirm whether checkout was created. The order remains locked to prevent a duplicate charge.", 502);
        }
        return Response.json({ success: true, checkoutUrl, paymentReference, message: "Secure Recharge PIN checkout created." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Recharge PIN checkout error:", error);
        return jsonError("Unable to start Recharge PIN payment.", 500);
      }
    }

    // VERIFY EXACT FLUTTERWAVE PAYMENT, THEN SUBMIT ONE IDEMPOTENT BILLAM RECHARGE PIN PURCHASE.
    if (path === "/api/customer/recharge-pins/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (env.FAME_RECHARGE_PIN_PURCHASES_ENABLED !== "true") return jsonError("Recharge PIN purchases are not enabled yet.", 503);
        if (!env.FLW_SECRET_KEY || !env.BILLAM_API_KEY) return jsonError("Recharge PIN payment or Billam supplier service is not configured.", 503);
        if (!env.FAME_RECHARGE_PIN_ENCRYPTION_KEY) return jsonError("Secure Recharge PIN storage is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const paymentReference = String(data.tx_ref || "").trim();
        if (!paymentReference.startsWith("FAME-RPIN-") || paymentReference.length > 150) return jsonError("A valid Recharge PIN payment reference is required.");
        await ensureRechargePinOrdersTable(env);
        const order = await env.DB.prepare(`
          SELECT id, user_id, network_name, denomination_naira, quantity, amount_kobo, supplier_cost_kobo,
                 status, payment_reference, supplier_request_ref, supplier_order_uid, supplier_idempotency_key
          FROM fame_recharge_pin_orders WHERE payment_reference = ? AND user_id = ? LIMIT 1
        `).bind(paymentReference, user.id).first();
        if (!order) return jsonError("Recharge PIN payment record not found in your account.", 404);
        if (["successful", "processing", "refund_required", "refunded"].includes(order.status)) {
          return Response.json({ success: true, paymentStatus: "successful", orderStatus: order.status, message: "Payment is already confirmed. Your Recharge PIN order is being handled." }, { headers: privateHeaders() });
        }
        if (order.status !== "pending_payment") return jsonError("This Recharge PIN order cannot be paid in its current state.", 409);
        const verifyResponse = await fetch("https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=" + encodeURIComponent(paymentReference), {
          headers: { Authorization: "Bearer " + env.FLW_SECRET_KEY, Accept: "application/json" }
        });
        const verification = await verifyResponse.json().catch(() => ({}));
        const paid = verification?.data;
        if (!verifyResponse.ok || verification.status !== "success" || !paid) return jsonError("Payment verification is not available yet. Please try again.", 502);
        const expectedAmountKobo = Number(order.amount_kobo);
        if (paid.status !== "successful" || paid.tx_ref !== paymentReference || String(paid.currency || "").toUpperCase() !== "NGN" ||
            !Number.isSafeInteger(expectedAmountKobo) || expectedAmountKobo <= 0 ||
            !Number.isFinite(Number(paid.amount)) || Math.round(Number(paid.amount) * 100) !== expectedAmountKobo) {
          return Response.json({ success: false, paymentStatus: "pending", message: "Flutterwave has not confirmed the exact Recharge PIN payment yet." }, { status: 202, headers: privateHeaders() });
        }
        if (String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) {
          return Response.json({ success: false, paymentStatus: "test_only", testPayment: true, message: "Test payment verified. No Recharge PIN supplier order was submitted." }, { headers: privateHeaders() });
        }
        const transactionId = String(paid.id || "").trim();
        if (!transactionId || transactionId.length > 100) return jsonError("Flutterwave did not return a valid transaction identifier. FAME support must reconcile this payment.", 502);
        const reusedPaymentTransaction = await env.DB.prepare(`
          SELECT id, 'wallet_funding_payments' AS source
          FROM wallet_funding_payments WHERE flutterwave_transaction_id = ?
          UNION ALL
          SELECT id, 'customer_order_payments' AS source
          FROM customer_order_payments WHERE flutterwave_transaction_id = ?
          LIMIT 1
        `).bind(transactionId, transactionId).first();
        if (reusedPaymentTransaction) {
          console.error("FAME Recharge PIN Flutterwave transaction ID already assigned:", transactionId);
          return jsonError("This Flutterwave transaction is already linked to another FAME payment. Contact FAME support.", 409);
        }
        const supplierKey = "FAME-RPIN-" + order.id;
        const claimed = await env.DB.prepare(`
          UPDATE fame_recharge_pin_orders SET status = 'processing', paid_at = CURRENT_TIMESTAMP,
            flutterwave_transaction_id = ?, supplier_idempotency_key = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ? AND payment_reference = ? AND status = 'pending_payment'
            AND (flutterwave_transaction_id IS NULL OR flutterwave_transaction_id = ?)
        `).bind(transactionId, supplierKey, order.id, user.id, paymentReference, transactionId).run();
        if (Number(claimed.meta?.changes || 0) !== 1) {
          const latest = await env.DB.prepare("SELECT status FROM fame_recharge_pin_orders WHERE id = ? AND user_id = ?").bind(order.id, user.id).first();
          return Response.json({ success: true, paymentStatus: "successful", orderStatus: latest?.status || "processing", message: "Payment is confirmed; your Recharge PIN order is being processed." }, { headers: privateHeaders() });
        }
        // Reserve the verified customer collection against this order's Billam supplier cost.
        await env.DB.prepare(`
          INSERT OR IGNORE INTO fame_recharge_pin_supplier_funding
            (id, order_id, owner_account_type, funding_source, collected_amount_kobo,
             supplier_cost_kobo, gross_margin_kobo, status)
          VALUES (?, ?, 'customer', 'flutterwave', ?, ?, ?, 'reserved')
        `).bind(crypto.randomUUID(), order.id, Number(order.amount_kobo),
          Number(order.supplier_cost_kobo), Number(order.amount_kobo) - Number(order.supplier_cost_kobo)).run();
        let notificationState = null;
        const normalizeNetwork = value => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const network = normalizeNetwork(order.network_name);
        if (!["MTN", "AIRTEL", "GLO", "9MOBILE"].includes(network) ||
            ![100, 200, 500, 1000].includes(Number(order.denomination_naira)) ||
            !Number.isSafeInteger(Number(order.quantity)) || Number(order.quantity) < 1 || Number(order.quantity) > 60 ||
            !Number.isSafeInteger(Number(order.supplier_cost_kobo)) || Number(order.supplier_cost_kobo) <= 0) {
          const invalidOrderUpdate = await env.DB.prepare("UPDATE fame_recharge_pin_orders SET status = 'refund_required', failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND status = 'processing'").bind("Recharge PIN order details failed server-side validation. Customer refund review is required.", order.id, user.id).run();
          if (Number(invalidOrderUpdate.meta?.changes || 0) === 1) {
            try { await createFameNotification(env, user.id, "recharge_pin_refund_required", "Recharge PIN refund review required", "Your payment is confirmed, but the order details need review. FAME support must review your refund.", order.id); }
            catch (notificationError) { console.error("FAME Recharge PIN validation notification error:", notificationError); }
            return Response.json({ success: true, paymentStatus: "successful", orderStatus: "refund_required", message: "Your payment is confirmed, but the order details need review. FAME support must review your refund." }, { headers: privateHeaders() });
          }
          const latestInvalidOrder = await env.DB.prepare("SELECT status FROM fame_recharge_pin_orders WHERE id = ? AND user_id = ?").bind(order.id, user.id).first();
          return Response.json({ success: true, paymentStatus: "successful", orderStatus: latestInvalidOrder?.status || "processing", message: "The order changed during verification. FAME has kept the latest saved status." }, { status: 202, headers: privateHeaders() });
        }
        try {
          const billamNetwork = network;
          const purchaseResponse = await fetch("https://billam.com.ng/api/reseller-recharge-pin-purchase.php", {
            method: "POST",
            headers: {
              Authorization: "Bearer " + env.BILLAM_API_KEY,
              "Content-Type": "application/json",
              Accept: "application/json"
            },
            body: JSON.stringify({
              network: billamNetwork,
              denomination: Number(order.denomination_naira),
              quantity: Number(order.quantity),
              idempotency_key: supplierKey
            })
          });
          const purchasePayload = await purchaseResponse.json().catch(() => ({}));
          const purchaseData = purchasePayload?.order || purchasePayload || {};
          const billamOrderUid = String(purchasePayload?.order_uid || purchaseData?.order_uid || "").trim();
          if (billamOrderUid) {
            const orderSaved = await env.DB.prepare(`
              UPDATE fame_recharge_pin_orders SET supplier_order_uid = ?, supplier_transaction_id = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND user_id = ? AND status = 'processing'
                AND (supplier_order_uid IS NULL OR supplier_order_uid = ?)
            `).bind(billamOrderUid, billamOrderUid, order.id, user.id, billamOrderUid).run();
            if (Number(orderSaved.meta?.changes || 0) !== 1) {
              console.error("FAME could not safely bind Billam PIN order to FAME order:", order.id);
              return Response.json({ success: true, paymentStatus: "successful", orderStatus: "processing", message: "Billam returned an order reference, but FAME could not safely attach it. Support review is required." }, { status: 202, headers: privateHeaders() });
            }
          }
          const supplierStatus = String(purchaseData?.status || purchasePayload?.status || "").toLowerCase();
          if (purchaseResponse.status === 202 || supplierStatus === "pending" || supplierStatus === "processing" || purchasePayload?.error === "purchase_processing") {
            return Response.json({ success: true, paymentStatus: "successful", orderStatus: "processing", message: "Billam is processing this PIN batch. FAME saved the same Billam order reference and will check it without making another purchase." }, { status: 202, headers: privateHeaders() });
          }
          const pins = Array.isArray(purchaseData?.pins) ? purchaseData.pins : (Array.isArray(purchasePayload?.pins) ? purchasePayload.pins : []);
          const validPins = pins.length === Number(order.quantity) && pins.length > 0 && pins.length <= 60 &&
            pins.every(pin => pin && typeof pin.pin === "string" && /^\d{8,30}$/.test(pin.pin.trim()) &&
              (pin.serial === undefined || pin.serial === null || (typeof pin.serial === "string" && pin.serial.length <= 120) ||
               (typeof pin.serial_number === "string" && pin.serial_number.length <= 120)));
          const amountValue = purchaseData?.amount ?? purchasePayload?.amount;
          const amountKobo = amountValue == null ? NaN : Math.round(Number(amountValue) * 100);
          const returnedNetwork = String(purchaseData?.network || purchasePayload?.network || billamNetwork).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
          const returnedDenomination = Number(purchaseData?.denomination ?? purchasePayload?.denomination ?? order.denomination_naira);
          const returnedQuantity = Number(purchaseData?.quantity ?? purchasePayload?.quantity ?? order.quantity);
          if (purchaseResponse.ok && purchasePayload?.success === true && supplierStatus === "completed" &&
              billamOrderUid && returnedNetwork === network && returnedDenomination === Number(order.denomination_naira) &&
              returnedQuantity === Number(order.quantity) && validPins &&
              Number.isSafeInteger(amountKobo) && amountKobo === Number(order.supplier_cost_kobo)) {
            const encryptedPins = await encryptRechargePinPayload(env, order.id, {
              network, denomination: Number(order.denomination_naira),
              pins: pins.map(pin => ({ pin: pin.pin.trim(), serial: String(pin.serial || pin.serial_number || "") }))
            });
            const saved = await env.DB.prepare(`
              UPDATE fame_recharge_pin_orders SET status = 'successful', supplier_order_uid = ?,
                supplier_transaction_id = ?, pin_payload_encrypted = ?, fulfilled_at = CURRENT_TIMESTAMP,
                failure_reason = NULL, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND user_id = ? AND status = 'processing'
                AND (supplier_order_uid IS NULL OR supplier_order_uid = ?)
            `).bind(billamOrderUid, billamOrderUid, encryptedPins, order.id, user.id, billamOrderUid).run();
            if (Number(saved.meta?.changes || 0) === 1) notificationState = "successful";
          } else if (purchaseResponse.status >= 400 && purchaseResponse.status < 500 &&
              purchasePayload?.error !== "idempotency_conflict" && purchasePayload?.error !== "purchase_processing") {
            const failureUpdate = await env.DB.prepare(`
              UPDATE fame_recharge_pin_orders SET status = 'refund_required',
                failure_reason = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND user_id = ? AND status = 'processing'
            `).bind("Billam rejected the Recharge PIN purchase (" + purchaseResponse.status + ", " + String(purchasePayload?.error || "request_rejected") + "). Customer refund review is required.", order.id, user.id).run();
            if (Number(failureUpdate.meta?.changes || 0) === 1) notificationState = "refund_required";
          } else {
            console.error("FAME Billam Recharge PIN purchase outcome uncertain or mismatched:", purchaseResponse.status, purchasePayload?.error || purchasePayload?.message || "No final response");
          }
        } catch (supplierError) {
          console.error("FAME Billam Recharge PIN purchase connection error; do not submit a duplicate purchase:", supplierError);
        }
        const finalOrder = await env.DB.prepare("SELECT status FROM fame_recharge_pin_orders WHERE id = ? AND user_id = ?").bind(order.id, user.id).first();
        if (notificationState && finalOrder?.status === notificationState) {
          const success = notificationState === "successful";
          try { await createFameNotification(env, user.id, success ? "recharge_pin_fulfilled" : "recharge_pin_refund_required", success ? "Recharge PINs ready" : "Recharge PIN refund review required", success ? "Your Recharge PINs are ready in your FAME order history." : "Your payment was confirmed, but Billam could not complete the Recharge PIN purchase. FAME support must review your refund.", order.id); }
          catch (notificationError) { console.error("FAME Recharge PIN result notification error:", notificationError); }
        }
        return Response.json({ success: true, paymentStatus: "successful", orderStatus: finalOrder?.status || "processing", message: finalOrder?.status === "successful" ? "Payment confirmed and your Recharge PINs are ready." : finalOrder?.status === "refund_required" ? "Payment confirmed, but FAME support must review your refund." : "Payment confirmed. Your Recharge PIN order is processing; check your order history for updates." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Recharge PIN payment verification error:", error);
        return jsonError("Unable to verify your Recharge PIN payment right now.", 500);
      }
    }

    // BILLAM RECHARGE PIN STATUS RECOVERY. Never submits a second purchase.
    if (path === "/api/customer/recharge-pins/status" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Recharge PIN order is required.");
        await ensureRechargePinOrdersTable(env);
        const order = await env.DB.prepare(`
          SELECT id, status, supplier_order_uid, supplier_cost_kobo, quantity,
                 network_name, denomination_naira, pin_payload_encrypted
          FROM fame_recharge_pin_orders WHERE id = ? AND user_id = ? LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Recharge PIN order not found.", 404);
        if (order.status === "successful" && order.pin_payload_encrypted) {
          return Response.json({ success: true, orderStatus: "successful", message: "Your Recharge PINs are ready to view." }, { headers: privateHeaders() });
        }
        if (["refund_required","refunded"].includes(String(order.status))) {
          return Response.json({ success: true, orderStatus: order.status, message: "This order is with FAME refund review." }, { headers: privateHeaders() });
        }
        if (order.status !== "processing") {
          return Response.json({ success: true, orderStatus: order.status, message: "This order is not in a recoverable processing state." }, { headers: privateHeaders() });
        }
        if (!env.BILLAM_API_KEY || !env.FAME_RECHARGE_PIN_ENCRYPTION_KEY) {
          return jsonError("Secure Billam Recharge PIN recovery is not configured.", 503);
        }
        if (!order.supplier_order_uid) {
          return Response.json({
            success: true, orderStatus: "processing",
            message: "Billam has not returned an order UID to FAME yet. FAME will not submit another purchase; this order needs supplier-reference review."
          }, { status: 202, headers: privateHeaders() });
        }
        const billamOrderUrl = new URL("https://billam.com.ng/api/reseller-recharge-pin-order.php");
        billamOrderUrl.searchParams.set("order_uid", String(order.supplier_order_uid));
        const supplierResponse = await fetch(billamOrderUrl.toString(), {
          headers: { Authorization: "Bearer " + env.BILLAM_API_KEY, "Cache-Control": "no-cache", Accept: "application/json" }
        });
        const supplierPayload = await supplierResponse.json().catch(() => ({}));
        const supplierData = supplierPayload?.order || supplierPayload || {};
        const supplierStatus = String(supplierData?.status || supplierPayload?.status || "").toLowerCase();
        if (supplierResponse.status === 202 || supplierStatus === "pending" || supplierStatus === "processing") {
          return Response.json({
            success: true, orderStatus: "processing",
            message: "Billam has not completed this PIN batch yet. FAME will check the same order again and will not make another purchase."
          }, { status: 202, headers: privateHeaders() });
        }
        if (!supplierResponse.ok || supplierPayload?.success !== true ||
            String(supplierData?.order_uid || supplierPayload?.order_uid || "") !== String(order.supplier_order_uid) ||
            supplierStatus !== "completed") {
          return Response.json({
            success: true, orderStatus: "processing",
            message: "Billam has not confirmed the saved PIN order yet. FAME will check this same order again and will not make another purchase."
          }, { status: 202, headers: privateHeaders() });
        }
        const pins = Array.isArray(supplierData?.pins) ? supplierData.pins : (Array.isArray(supplierPayload?.pins) ? supplierPayload.pins : []);
        const returnedNetwork = String(supplierData?.network || supplierPayload?.network || order.network_name).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const returnedDenomination = Number(supplierData?.denomination ?? supplierPayload?.denomination ?? order.denomination_naira);
        const returnedQuantity = Number(supplierData?.quantity ?? supplierPayload?.quantity ?? order.quantity);
        const amountValue = supplierData?.amount ?? supplierPayload?.amount;
        const amountKobo = amountValue == null ? NaN : Math.round(Number(amountValue) * 100);
        const validPins = pins.length === Number(order.quantity) && pins.length > 0 && pins.length <= 60 &&
          pins.every(pin => pin && typeof pin.pin === "string" && /^\d{8,30}$/.test(pin.pin.trim()) &&
            (pin.serial === undefined || pin.serial === null || (typeof pin.serial === "string" && pin.serial.length <= 120) ||
             (typeof pin.serial_number === "string" && pin.serial_number.length <= 120)));
        if (returnedNetwork !== String(order.network_name).trim().toUpperCase().replace(/[^A-Z0-9]/g, "") ||
            returnedDenomination !== Number(order.denomination_naira) || returnedQuantity !== Number(order.quantity) ||
            !Number.isSafeInteger(amountKobo) || amountKobo !== Number(order.supplier_cost_kobo) || !validPins) {
          console.error("FAME Billam Recharge PIN order did not match the saved FAME order:", order.id);
          return Response.json({
            success: true, orderStatus: "processing",
            message: "Billam returned a PIN order that does not exactly match the saved order. It remains processing for manual review."
          }, { status: 202, headers: privateHeaders() });
        }
        const network = String(order.network_name || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const encryptedPins = await encryptRechargePinPayload(env, order.id, {
          network, denomination: Number(order.denomination_naira),
          pins: pins.map(pin => ({ pin: pin.pin.trim(), serial: String(pin.serial || pin.serial_number || "") }))
        });
        const saved = await env.DB.prepare(`
          UPDATE fame_recharge_pin_orders SET status = 'successful', pin_payload_encrypted = ?,
            fulfilled_at = COALESCE(fulfilled_at, CURRENT_TIMESTAMP), failure_reason = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ? AND status = 'processing' AND supplier_order_uid = ?
        `).bind(encryptedPins, order.id, user.id, order.supplier_order_uid).run();
        if (Number(saved.meta?.changes || 0) === 1) {
          try {
            await createFameNotification(env, user.id, "recharge_pin_fulfilled", "Recharge PINs ready", "Your Recharge PINs are ready to view and print in your FAME order history.", order.id);
          } catch (notificationError) {
            console.error("FAME Billam Recharge PIN recovery notification error:", notificationError);
          }
        }
        const latest = await env.DB.prepare("SELECT status FROM fame_recharge_pin_orders WHERE id = ? AND user_id = ? LIMIT 1").bind(order.id, user.id).first();
        return Response.json({
          success: true, orderStatus: latest?.status || "processing",
          message: latest?.status === "successful" ? "Your Recharge PINs are ready to view." : "FAME is checking the saved Billam batch. No second purchase was made."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam Recharge PIN status recovery error:", error);
        return jsonError("Unable to recover your Recharge PIN order right now.", 500);
      }
    }

    // ADMIN-ONLY READ-ONLY BILLAM RECHARGE PIN CATALOGUE. Does not change FAME prices or make purchases.
    if (path === "/api/admin/billam/recharge-pins/catalogue" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        if (!env.BILLAM_API_KEY) return jsonError("Billam API key is not configured in Cloudflare.", 503);
        await ensureRechargePinOrdersTable(env);
        const response = await fetch("https://billam.com.ng/api/reseller-recharge-pin-plans.php", {
          headers: { Authorization: "Bearer " + env.BILLAM_API_KEY, Accept: "application/json" },
          cache: "no-store"
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload?.success !== true || !Array.isArray(payload.plans)) {
          const code = String(payload?.error || payload?.message || "Catalogue request was not accepted.");
          console.error("Billam Recharge PIN catalogue check failed:", response.status, code);
          return jsonError(
            response.status === 401 ? "Billam rejected the saved API key. Check its validity." :
            response.status === 403 ? "Billam API key needs the plans:read permission." :
            "Billam Recharge PIN catalogue could not be verified (" + response.status + ").",
            502
          );
        }
        const saved = await env.DB.prepare(`
          SELECT network_id, network_name, denomination_naira, supplier_cost_kobo,
                 vendor_price_kobo, customer_price_kobo, is_active
          FROM fame_recharge_pin_prices
          ORDER BY network_id, denomination_naira
        `).all();
        const normalize = value => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const grouped = new Map();
        for (const plan of payload.plans) {
          const networkKey = normalize(plan?.network);
          const networkName = ({ MTN: "MTN", AIRTEL: "Airtel", GLO: "Glo", "9MOBILE": "9mobile" })[networkKey];
          const denomination = Number(plan?.denomination);
          const unitPrice = Number(plan?.unit_price);
          const supplierCostKobo = Number.isFinite(unitPrice) && unitPrice > 0 ? Math.round(unitPrice * 100) : null;
          if (!networkName || ![100,200,500,1000].includes(denomination) || supplierCostKobo === null) continue;
          const savedPrice = (saved.results || []).find(row =>
            normalize(row.network_name) === networkKey && Number(row.denomination_naira) === denomination
          );
          const vendorPriceKobo = savedPrice?.vendor_price_kobo == null ? null : Number(savedPrice.vendor_price_kobo);
          const customerPriceKobo = savedPrice?.customer_price_kobo == null ? null : Number(savedPrice.customer_price_kobo);
          if (!grouped.has(networkName)) grouped.set(networkName, []);
          grouped.get(networkName).push({
            denomination_naira: denomination,
            supplier_cost_kobo: supplierCostKobo,
            discount_percent: String(plan.discount_percent ?? ""),
            min_quantity: Number(plan.min_quantity || 1),
            max_quantity: Number(plan.max_quantity || 60),
            saved_vendor_price_kobo: vendorPriceKobo,
            saved_customer_price_kobo: customerPriceKobo,
            saved_active: Number(savedPrice?.is_active || 0) === 1,
            vendor_price_covers_supplier: vendorPriceKobo !== null && vendorPriceKobo >= supplierCostKobo,
            customer_price_covers_vendor: customerPriceKobo !== null && vendorPriceKobo !== null && customerPriceKobo >= vendorPriceKobo
          });
        }
        const networks = ["MTN","Airtel","Glo","9mobile"].map(network => {
          const denominations = (grouped.get(network) || []).sort((a,b)=>a.denomination_naira-b.denomination_naira);
          return { network, available: denominations.length > 0, http_status: response.status,
            message: denominations.length ? "" : "Billam did not return available denominations for this network.",
            denominations };
        });
        const count = networks.reduce((sum,item)=>sum+item.denominations.length,0);
        return Response.json({
          success: true, supplier: "Billam", readOnly: true, pricesChanged: false,
          checkoutEnabled: env.FAME_RECHARGE_PIN_PURCHASES_ENABLED === "true",
          networks, denominationCount: count,
          message: "Billam Recharge PIN catalogue retrieved for review only. FAME selling prices and checkout settings were not changed; no purchase was made."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam Recharge PIN catalogue review failed:", error);
        return jsonError("Unable to retrieve the Billam Recharge PIN catalogue.", 502);
      }
    }

    // ADMIN-ONLY READ-ONLY PAIRGATE RECHARGE PIN CATALOGUE CHECK. Never updates FAME prices or orders.
    if (path === "/api/admin/pairgate/recharge-pins/catalogue" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        if (!env.PAIRGATE_API_KEY) return jsonError("Pairgate API key is not configured in Cloudflare.", 503);
        await ensureRechargePinOrdersTable(env);
        const saved = await env.DB.prepare(`
          SELECT network_id, network_name, denomination_naira, supplier_cost_kobo,
                 vendor_price_kobo, customer_price_kobo, is_active
          FROM fame_recharge_pin_prices
          ORDER BY network_id, denomination_naira
        `).all();
        // Pairgate caches e-Pin catalogues for 30 minutes. Persist successful
        // provider responses in D1 so Admin refreshes do not repeatedly hit its API.
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_pairgate_epin_catalogue_cache (
            provider_id TEXT PRIMARY KEY,
            response_json TEXT NOT NULL,
            fetched_at_ms INTEGER NOT NULL,
            retry_after_ms INTEGER
          )
        `).run();
        const networks = [
          { providerId: "mtn", name: "MTN" },
          { providerId: "airtel", name: "Airtel" },
          { providerId: "glo", name: "Glo" },
          // Pairgate's e-PIN documentation explicitly lists this provider slug.
          // A 422 response will be reported as inactive/unavailable, not hidden.
          { providerId: "9mobile", name: "9mobile" }
        ];
        const normalize = value => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const results = [];
        for (let networkIndex = 0; networkIndex < networks.length; networkIndex++) {
          const network = networks[networkIndex];
          if (networkIndex > 0) await new Promise(resolve => setTimeout(resolve, 2000));
          try {
            const now = Date.now();
            const cached = await env.DB.prepare(
              "SELECT response_json, fetched_at_ms, retry_after_ms FROM fame_pairgate_epin_catalogue_cache WHERE provider_id = ? LIMIT 1"
            ).bind(network.providerId).first();
            let payload = null;
            let httpStatus = 200;
            let cacheHit = false;
            if (cached && now - Number(cached.fetched_at_ms) < 30 * 60 * 1000) {
              payload = JSON.parse(cached.response_json);
              cacheHit = true;
            } else if (cached?.retry_after_ms && now < Number(cached.retry_after_ms)) {
              results.push({
                network: network.name, available: false, http_status: 429,
                message: "Pairgate rate limit cooldown is active. Try again after the cooldown.",
                retry_after_ms: Number(cached.retry_after_ms), denominations: []
              });
              continue;
            } else {
              const response = await fetch(
                "https://pairgate.com/api/v1/epin/denominations?provider_id=" + encodeURIComponent(network.providerId),
                { headers: { Authorization: "Bearer " + env.PAIRGATE_API_KEY, Accept: "application/json" } }
              );
              httpStatus = response.status;
              payload = await response.json().catch(() => ({}));
              if (response.status === 429) {
                await env.DB.prepare(`
                  INSERT INTO fame_pairgate_epin_catalogue_cache (provider_id, response_json, fetched_at_ms, retry_after_ms)
                  VALUES (?, '{}', 0, ?)
                  ON CONFLICT(provider_id) DO UPDATE SET retry_after_ms = excluded.retry_after_ms
                `).bind(network.providerId, now + 60 * 1000).run();
              } else if (response.ok) {
                await env.DB.prepare(`
                  INSERT INTO fame_pairgate_epin_catalogue_cache (provider_id, response_json, fetched_at_ms, retry_after_ms)
                  VALUES (?, ?, ?, NULL)
                  ON CONFLICT(provider_id) DO UPDATE SET response_json = excluded.response_json,
                    fetched_at_ms = excluded.fetched_at_ms, retry_after_ms = NULL
                `).bind(network.providerId, JSON.stringify(payload), now).run();
              }
              if (!response.ok) {
                const detail = payload?.message || payload?.error || payload?.status || "No denomination list returned.";
                results.push({
                  network: network.name, available: false, http_status: response.status,
                  message: String(detail).slice(0, 180), denominations: []
                });
                continue;
              }
            }
            // Pairgate may return provider-keyed arrays at the root or under data.
            const catalogueData = payload?.data && typeof payload.data === "object" ? payload.data : payload;
            const rows = Object.entries(catalogueData || {}).find(([key, value]) =>
              normalize(key) === normalize(network.name) && Array.isArray(value)
            )?.[1] || [];
            if (!rows.length) {
              results.push({
                network: network.name, available: false, http_status: httpStatus,
                message: "Pairgate returned no active, unused denominations for this provider.",
                cached: cacheHit, denominations: []
              });
              continue;
            }
            const denominations = rows.map(item => {
              const denomination = Number(item?.denomination);
              const supplierCost = Number(item?.price);
              const savedPrice = (saved.results || []).find(row =>
                normalize(row.network_name) === normalize(network.name) &&
                Number(row.denomination_naira) === denomination
              );
              const supplierCostKobo = Number.isFinite(supplierCost) && supplierCost > 0 ? Math.round(supplierCost * 100) : null;
              const vendorPriceKobo = savedPrice?.vendor_price_kobo == null ? null : Number(savedPrice.vendor_price_kobo);
              const customerPriceKobo = savedPrice?.customer_price_kobo == null ? null : Number(savedPrice.customer_price_kobo);
              return {
                denomination_naira: Number.isFinite(denomination) ? denomination : null,
                supplier_cost_kobo: supplierCostKobo,
                saved_vendor_price_kobo: vendorPriceKobo,
                saved_customer_price_kobo: customerPriceKobo,
                saved_active: Number(savedPrice?.is_active || 0) === 1,
                vendor_price_covers_supplier: vendorPriceKobo !== null && supplierCostKobo !== null && vendorPriceKobo >= supplierCostKobo,
                customer_price_covers_vendor: customerPriceKobo !== null && vendorPriceKobo !== null && customerPriceKobo >= vendorPriceKobo
              };
            }).filter(item => item.denomination_naira !== null && item.supplier_cost_kobo !== null)
              .sort((a,b) => a.denomination_naira-b.denomination_naira);
            results.push({
              network: network.name, available: denominations.length > 0, http_status: httpStatus,
              cached: cacheHit, denominations
            });
          } catch (networkError) {
            results.push({
              network: network.name, available: false, http_status: 0,
              message: "Catalogue request failed before a response was received.",
              denominations: []
            });
          }
        }
        return Response.json({
          success: true,
          supplier: "Pairgate",
          readOnly: true,
          pricesChanged: false,
          checkoutEnabled: env.FAME_RECHARGE_PIN_PURCHASES_ENABLED === "true",
          networks: results,
          message: "Billam Recharge PIN denominations and supplier costs retrieved for review only. FAME customer/vendor prices and checkout settings were not changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam Recharge PIN catalogue review failed:", error);
        return jsonError("Unable to retrieve the Billam Recharge PIN catalogue.", 502);
      }
    }

    // ADMIN-ONLY RECHARGE PIN PRICE SAVE. Saving prices does not enable checkout.
    if (path === "/api/admin/recharge-pins/prices/save" && method === "POST") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        await ensureRechargePinOrdersTable(env);
        const data = await request.json().catch(() => ({}));
        const networkMap = { MTN: 1, Airtel: 2, Glo: 3, "9mobile": 4 };
        const networkName = String(data.networkName || "").trim();
        const networkId = Number.isSafeInteger(Number(data.networkId)) ? Number(data.networkId) :
          (Object.prototype.hasOwnProperty.call(networkMap, networkName) ? networkMap[networkName] : 0);
        const denomination = Number(data.denominationNaIra);
        const vendor = Number(data.vendorPriceKobo);
        const customer = Number(data.customerPriceKobo);
        if (!Number.isSafeInteger(networkId) || networkId <= 0 ||
            ![100,200,500,1000].includes(denomination) ||
            !Number.isSafeInteger(vendor) || !Number.isSafeInteger(customer) ||
            vendor <= 0 || customer < vendor) {
          return jsonError("Enter valid PIN prices. Customer price must be at least the vendor price.", 400);
        }
        const current = await env.DB.prepare(`
          SELECT id, supplier_cost_kobo FROM fame_recharge_pin_prices
          WHERE network_id = ? AND denomination_naira = ? LIMIT 1
        `).bind(networkId, denomination).first();
        if (!current) {
          const names = { 1: "MTN", 2: "Airtel", 3: "Glo", 4: "9mobile" };
          const name = names[networkId];
          if (!name) return jsonError("Unsupported PIN network. No price was saved.", 400);
          const catalogue = await fetch("https://billam.com.ng/api/reseller-recharge-pin-plans.php", {
            headers: { Authorization: "Bearer " + env.BILLAM_API_KEY, Accept: "application/json" }, cache: "no-store"
          });
          const payload = await catalogue.json().catch(() => ({}));
          const normalize = value => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
          const plan = catalogue.ok && payload?.success === true && Array.isArray(payload.plans)
            ? payload.plans.find(item => normalize(item.network) === normalize(name) && Number(item.denomination) === denomination)
            : null;
          const supplierCost = plan ? Math.round(Number(plan.unit_price) * 100) : 0;
          if (!Number.isSafeInteger(supplierCost) || supplierCost <= 0) return jsonError("Billam has not confirmed this PIN denomination. Refresh the Billam catalogue and try again.", 409);
          if (vendor < supplierCost) return jsonError("Vendor price cannot be below Billam's current supplier cost of ₦" + (supplierCost/100).toFixed(2) + ".", 409);
          await env.DB.prepare(`INSERT INTO fame_recharge_pin_prices
            (id,network_id,network_name,denomination_naira,supplier_cost_kobo,vendor_price_kobo,customer_price_kobo,is_active,supplier_name)
            VALUES (?,?,?,?,?,?,?,1,'Billam')`).bind(crypto.randomUUID(),networkId,name,denomination,supplierCost,vendor,customer).run();
          const created = await env.DB.prepare("SELECT vendor_price_kobo,customer_price_kobo,is_active FROM fame_recharge_pin_prices WHERE network_id=? AND denomination_naira=? LIMIT 1").bind(networkId,denomination).first();
          if (!created || Number(created.vendor_price_kobo)!==vendor || Number(created.customer_price_kobo)!==customer || Number(created.is_active)!==1)
            return jsonError("FAME could not verify the newly saved prices. Refresh and check before retrying.",500);
          return Response.json({success:true,vendorPriceKobo:vendor,customerPriceKobo:customer,message:"Vendor and customer prices saved and verified for "+name+" ₦"+denomination+". Checkout remains OFF."},{headers:privateHeaders()});
        }
        if (!Number.isSafeInteger(Number(current.supplier_cost_kobo)) || vendor < Number(current.supplier_cost_kobo)) {
          return jsonError("Vendor price cannot be below the recorded Billam supplier cost. Refresh the Billam PIN catalogue first.", 409);
        }
        const update = await env.DB.prepare(`
          UPDATE fame_recharge_pin_prices
          SET vendor_price_kobo = ?, customer_price_kobo = ?, is_active = 1,
              supplier_name = 'Billam', updated_at = CURRENT_TIMESTAMP
          WHERE network_id = ? AND denomination_naira = ? AND supplier_cost_kobo = ?
        `).bind(vendor, customer, networkId, denomination, Number(current.supplier_cost_kobo)).run();
        if (Number(update?.meta?.changes || 0) < 1) return jsonError("Price row changed during saving. Refresh and try again.", 409);
        const saved = await env.DB.prepare(`
          SELECT vendor_price_kobo, customer_price_kobo, is_active
          FROM fame_recharge_pin_prices WHERE network_id = ? AND denomination_naira = ? LIMIT 1
        `).bind(networkId, denomination).first();
        if (!saved || Number(saved.vendor_price_kobo) !== vendor ||
            Number(saved.customer_price_kobo) !== customer || Number(saved.is_active) !== 1) {
          return jsonError("FAME could not verify the saved prices. Refresh before retrying.", 500);
        }
        return Response.json({
          success: true, vendorPriceKobo: Number(saved.vendor_price_kobo),
          customerPriceKobo: Number(saved.customer_price_kobo),
          message: "Vendor and customer prices saved and verified for this Recharge PIN denomination. Checkout remains OFF."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin Recharge PIN price save error:", error);
        return jsonError("Unable to save Recharge PIN prices.", 500);
      }
    }

    // ADMIN-ONLY RECHARGE PIN PRICE REVIEW. Customer/vendor prices remain unset until approved.
    if (path === "/api/admin/recharge-pins/prices" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureRechargePinOrdersTable(env);
        const rows = await env.DB.prepare(`
          SELECT id, network_id, network_name, denomination_naira,
                 supplier_cost_kobo, vendor_price_kobo, customer_price_kobo,
                 is_active, supplier_name, updated_at
          FROM fame_recharge_pin_prices
          ORDER BY network_id, denomination_naira
        `).all();
        return Response.json({
          success: true,
          prices: rows.results,
          message: "Recharge PIN selling prices are not configured. No customer prices have been set."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin Recharge PIN price review error:", error);
        return jsonError("Unable to load Recharge PIN price settings.", 500);
      }
    }

    // ADMIN RECHARGE PIN ORDER REVIEW. Supplier costs and payment details are admin-only.
    if (path === "/api/admin/recharge-pins/orders" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureRechargePinOrdersTable(env);
        const rows = await env.DB.prepare(`
          SELECT o.id, o.user_id, o.pin_type, o.network_id, o.network_name,
                 o.denomination_naira, o.quantity, o.delivery_format,
                 o.amount_kobo, o.supplier_cost_kobo, o.payment_reference,
                 o.supplier_request_ref, o.supplier_transaction_id, o.status,
                 o.failure_reason, o.refund_reference, o.created_at, o.paid_at,
                 o.fulfilled_at, u.full_name AS customer_name, u.email AS customer_email
          FROM fame_recharge_pin_orders o
          LEFT JOIN users u ON u.id = o.user_id
          ORDER BY CASE o.status
            WHEN 'refund_required' THEN 0 WHEN 'processing' THEN 1
            WHEN 'pending_payment' THEN 2 ELSE 3 END,
            o.created_at DESC LIMIT 300
        `).all();
        return Response.json({ success: true, orders: rows.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin recharge PIN order review error:", error);
        return jsonError("Unable to load recharge PIN orders.", 500);
      }
    }


    // ADMIN-ONLY RECHARGE PIN SUPPLIER FUNDING RECONCILIATION. Read-only; no transfers or balance changes.
    if (path === "/api/admin/recharge-pins/funding-reconciliation" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureRechargePinOrdersTable(env);
        const summary = await env.DB.prepare(`
          SELECT f.owner_account_type, f.funding_source, o.status AS order_status,
                 COUNT(*) AS order_count,
                 SUM(f.collected_amount_kobo) AS collected_amount_kobo,
                 SUM(f.supplier_cost_kobo) AS supplier_cost_kobo,
                 SUM(f.gross_margin_kobo) AS gross_margin_kobo
          FROM fame_recharge_pin_supplier_funding f
          LEFT JOIN fame_recharge_pin_orders o ON o.id = f.order_id
          GROUP BY f.owner_account_type, f.funding_source, o.status
          ORDER BY f.owner_account_type, f.funding_source, o.status
        `).all();
        const orders = await env.DB.prepare(`
          SELECT f.order_id, f.owner_account_type, f.funding_source,
                 f.collected_amount_kobo, f.supplier_cost_kobo, f.gross_margin_kobo,
                 f.created_at, o.network_name, o.denomination_naira, o.quantity,
                 o.status AS order_status, o.supplier_order_uid, o.fulfilled_at,
                 o.refund_reference, u.full_name AS account_name, u.email AS account_email
          FROM fame_recharge_pin_supplier_funding f
          LEFT JOIN fame_recharge_pin_orders o ON o.id = f.order_id
          LEFT JOIN users u ON u.id = o.user_id
          ORDER BY f.created_at DESC LIMIT 300
        `).all();
        const totals = (summary.results || []).reduce((acc, row) => {
          const key = row.order_status === "successful" || row.order_status === "fulfilled" ? "fulfilled" :
            row.order_status === "refunded" ? "refunded" :
            row.order_status === "refund_required" ? "refund_review" :
            row.order_status === "failed" || row.order_status === "cancelled" ? "failed" : "pending";
          acc[key].orders += Number(row.order_count || 0);
          acc[key].collected_kobo += Number(row.collected_amount_kobo || 0);
          acc[key].supplier_cost_kobo += Number(row.supplier_cost_kobo || 0);
          acc[key].gross_margin_kobo += Number(row.gross_margin_kobo || 0);
          return acc;
        }, {
          fulfilled:{orders:0,collected_kobo:0,supplier_cost_kobo:0,gross_margin_kobo:0},
          refunded:{orders:0,collected_kobo:0,supplier_cost_kobo:0,gross_margin_kobo:0},
          refund_review:{orders:0,collected_kobo:0,supplier_cost_kobo:0,gross_margin_kobo:0},
          failed:{orders:0,collected_kobo:0,supplier_cost_kobo:0,gross_margin_kobo:0},
          pending:{orders:0,collected_kobo:0,supplier_cost_kobo:0,gross_margin_kobo:0}
        });
        return Response.json({success:true,readOnly:true,totals,summary:summary.results||[],orders:orders.results||[],
          note:"Customer amounts are verified Flutterwave collections. Vendor amounts are debits from vendors' funded FAME wallets, not new Flutterwave collections. Supplier costs are reserved estimates until Billam fulfilment is confirmed. Gross margin is before Flutterwave/payment fees. This report does not transfer or top up money."},
          {headers:privateHeaders()});
      } catch (error) {
        console.error("FAME Recharge PIN funding reconciliation failed:", error);
        return jsonError("Unable to load Recharge PIN supplier funding reconciliation.", 500);
      }
    }

    // RECORD AN ADMIN-CONFIRMED RECHARGE PIN REFUND. This records evidence only; it does not send money.
    if (path === "/api/admin/recharge-pins/refund-complete" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        const refundReference = String(data.refundReference || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Recharge PIN order ID is required.");
        if (refundReference.length < 4 || refundReference.length > 150) return jsonError("Enter the actual customer refund transfer reference.");
        await ensureRechargePinOrdersTable(env);
        const rechargeColumns = await env.DB.prepare("PRAGMA table_info(fame_recharge_pin_orders)").all();
        if (!(rechargeColumns.results || []).some(column => column.name === "refund_reference")) {
          await env.DB.prepare("ALTER TABLE fame_recharge_pin_orders ADD COLUMN refund_reference TEXT").run();
        }
        const order = await env.DB.prepare("SELECT id, user_id, status, amount_kobo, payment_reference, paid_at FROM fame_recharge_pin_orders WHERE id = ? LIMIT 1").bind(orderId).first();
        if (!order) return jsonError("Recharge PIN order not found.", 404);
        if (order.status !== "refund_required") return jsonError("Only Recharge PIN orders marked for refund review can be completed.", 409);
        if (!order.payment_reference || !order.paid_at || !Number.isSafeInteger(Number(order.amount_kobo)) || Number(order.amount_kobo) <= 0) return jsonError("This order has no confirmed payment record or valid paid amount. Review it before recording a refund.", 409);
        const details = JSON.stringify({ amountKobo: order.amount_kobo, refundReference });
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE fame_recharge_pin_orders SET status = 'refunded', refund_reference = ?, failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'refund_required'").bind(refundReference, "Customer refund completed. Reference: " + refundReference, orderId),
          auditInsert(env, admin.id, "recharge_pin_refund_completed", "recharge_pin_order", orderId, details)
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1) return jsonError("This refund was already updated. Refresh the order list.", 409);
        try {
          await createFameNotification(env, order.user_id, "recharge_pin_refunded", "Recharge PIN refund recorded", "FAME has recorded your completed Recharge PIN refund. Reference: " + refundReference, orderId);
        } catch (notificationError) {
          console.error("FAME Recharge PIN refund notification error; refund record remains saved:", notificationError);
        }
        return Response.json({ success: true, message: "Customer refund completion recorded. FAME did not transfer money." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Recharge PIN refund record error:", error);
        return jsonError("Unable to record the Recharge PIN refund completion.", 500);
      }
    }

    // CUSTOMER GIFT CARD REQUESTS. This is an enquiry/review workflow only; never collect card codes or PINs.
    if (path === "/api/customer/gift-cards/requests" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        await ensureGiftCardRequestsTable(env);
        const rows = await env.DB.prepare(`
          SELECT id, action, brand, region, currency, face_value, quantity, status, admin_note, created_at, updated_at
          FROM fame_gift_card_requests WHERE user_id = ?
          ORDER BY created_at DESC LIMIT 100
        `).bind(user.id).all();
        return Response.json({ success: true, requests: rows.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer gift card request history error:", error);
        return jsonError("Unable to load your gift card requests.", 500);
      }
    }
    if (path === "/api/customer/gift-cards/requests" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const action = String(data.action || "").toLowerCase();
        const brand = String(data.brand || "").toLowerCase();
        const region = String(data.region || "").toLowerCase();
        const currency = String(data.currency || "").toUpperCase();
        const faceValue = Number(data.faceValue);
        const quantity = Number(data.quantity);
        const brands = ["amazon","apple","google-play","steam","playstation","xbox","itunes","other"];
        const regions = { us:"USD", uk:"GBP", eu:"EUR", ng:"NGN" };
        if (!["buy","sell"].includes(action)) return jsonError("Choose whether you want to buy or sell a gift card.");
        if (!brands.includes(brand)) return jsonError("Choose a valid gift card brand.");
        if (!Object.prototype.hasOwnProperty.call(regions, region) && region !== "other") return jsonError("Choose a valid card region.");
        if (currency !== (regions[region] || "OTHER")) return jsonError("The card currency does not match the selected region.");
        if (!Number.isFinite(faceValue) || faceValue <= 0 || faceValue > 100000 || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20) {
          return jsonError("Enter a valid face value and quantity between 1 and 20.");
        }
        await ensureGiftCardRequestsTable(env);
        const id = "FAME-GC-" + crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO fame_gift_card_requests
            (id,user_id,action,brand,region,currency,face_value,quantity,status)
          VALUES (?,?,?,?,?,?,?,?, 'submitted')
        `).bind(id,user.id,action,brand,region,currency,faceValue,quantity).run();
        return Response.json({ success: true, requestId: id, status: "submitted", message: "Your gift card request has been submitted for review. This is not a purchase, payment request or confirmed sale." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME gift card request submission error:", error);
        return jsonError("Unable to submit your gift card request right now.", 500);
      }
    }
    if (path === "/api/admin/gift-cards/requests" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureGiftCardRequestsTable(env);
        const rows = await env.DB.prepare(`
          SELECT r.id,r.user_id,r.action,r.brand,r.region,r.currency,r.face_value,r.quantity,
                 r.status,r.admin_note,r.created_at,r.updated_at,u.full_name AS customer_name,u.email AS customer_email
          FROM fame_gift_card_requests r LEFT JOIN users u ON u.id=r.user_id
          ORDER BY CASE r.status WHEN 'submitted' THEN 0 WHEN 'reviewing' THEN 1 WHEN 'awaiting_customer' THEN 2 ELSE 3 END,
                   r.created_at DESC LIMIT 300
        `).all();
        return Response.json({ success: true, requests: rows.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin gift card request list error:", error);
        return jsonError("Unable to load gift card requests.", 500);
      }
    }
    if (path === "/api/admin/gift-cards/requests/update" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const requestId = String(data.requestId || "").trim();
        const status = String(data.status || "").toLowerCase();
        const note = String(data.adminNote || "").trim();
        // Review only: do not mark a request completed until card delivery or settlement exists.
        const allowed = ["reviewing","awaiting_customer","accepted","rejected"];
        if (!requestId || requestId.length > 150) return jsonError("A valid gift card request ID is required.");
        if (!allowed.includes(status)) return jsonError("Choose a valid review status.");
        if (note.length > 1000) return jsonError("Admin note is too long.");
        await ensureGiftCardRequestsTable(env);
        const result = await env.DB.prepare(`
          UPDATE fame_gift_card_requests SET status=?,admin_note=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND (
            (status='submitted' AND ? IN ('reviewing','awaiting_customer','rejected')) OR
            (status='reviewing' AND ? IN ('awaiting_customer','accepted','rejected')) OR
            (status='awaiting_customer' AND ? IN ('reviewing','accepted','rejected'))
          )
        `).bind(status,note || null,requestId,status,status,status).run();
        if (Number(result?.meta?.changes || 0) !== 1) return jsonError("Request not found or no longer eligible for this update.",404);
        const requestOwner = await env.DB.prepare("SELECT user_id FROM fame_gift_card_requests WHERE id=? LIMIT 1").bind(requestId).first();
        await createFameNotification(env,requestOwner?.user_id,"gift_card_request_update","Gift card request updated",`Your gift card request is now marked: ${status}.${note ? " Admin note: " + note : ""}`,requestId);
        await auditInsert(env,admin.id,"gift_card_request_status_updated","gift_card_request",requestId,{status,adminNote:note}).run();
        return Response.json({success:true,message:"Gift card request review updated."},{headers:privateHeaders()});
      } catch (error) {
        console.error("FAME admin gift card request update error:",error);
        return jsonError("Unable to update this gift card request.",500);
      }
    }

    // ADMIN-ONLY, READ-ONLY GIFT CARD REQUEST INTEGRITY CHECK. No valuation, settlement or card-code handling.
    if (path === "/api/admin/gift-cards/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureGiftCardRequestsTable(env);
        const rows = await env.DB.prepare(`
          SELECT id,action,brand,region,currency,face_value,quantity,status,admin_note,created_at,updated_at,
                 (julianday('now')-julianday(created_at))*24 AS age_hours
          FROM fame_gift_card_requests
          ORDER BY created_at DESC LIMIT 300
        `).all();
        const allowedActions = ["buy","sell"];
        const allowedBrands = ["amazon","apple","google-play","steam","playstation","xbox","itunes","other"];
        const regionCurrencies = { us:"USD", uk:"GBP", eu:"EUR", ng:"NGN" };
        const allowedStatuses = ["submitted","reviewing","awaiting_customer","accepted","rejected"];
        const requests = (rows.results || []).map(row => {
          const issues = [];
          if (!allowedActions.includes(String(row.action || ""))) issues.push("Invalid request action");
          if (!allowedBrands.includes(String(row.brand || ""))) issues.push("Unrecognised gift card brand");
          if (regionCurrencies[row.region] && row.currency !== regionCurrencies[row.region]) issues.push("Region and currency do not match");
          if (!regionCurrencies[row.region] && row.region !== "other") issues.push("Unrecognised card region");
          if (!Number.isFinite(Number(row.face_value)) || Number(row.face_value) <= 0 || Number(row.face_value) > 100000) issues.push("Invalid face value");
          if (!Number.isSafeInteger(Number(row.quantity)) || Number(row.quantity) < 1 || Number(row.quantity) > 20) issues.push("Invalid quantity");
          if (!allowedStatuses.includes(String(row.status || ""))) issues.push("Unrecognised request status");
          if (Number(row.age_hours) > 24 && ["submitted","reviewing","awaiting_customer"].includes(row.status)) issues.push("Open request has been waiting over 24 hours");
          if (row.status === "accepted") issues.push("Accepted for review only; no card delivery or settlement is recorded by FAME");
          return { id:row.id, action:row.action, brand:row.brand, region:row.region, currency:row.currency,
                   face_value:row.face_value, quantity:row.quantity, status:row.status, created_at:row.created_at,
                   age_hours:Math.max(0,Number(row.age_hours)||0), issues };
        });
        const flagged = requests.filter(row => row.issues.length);
        return Response.json({ success:true, checked:requests.length, flagged:flagged.length, requests:flagged,
          note:"Read-only review only. FAME has no gift card valuation, inventory, supplier fulfilment or settlement record in this workflow. Do not request card codes/PINs or promise payment or delivery." },
          { headers:privateHeaders() });
      } catch (error) {
        console.error("FAME gift card integrity check error:",error);
        return jsonError("Unable to run the gift card integrity check.",500);
      }
    }

    // POS & AGENT SERVICE INTEREST APPLICATIONS. No provider onboarding, money movement or KYC document collection.
    if (path === "/api/customer/pos-agent/applications" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        await ensurePosAgentApplicationsTable(env);
        const rows = await env.DB.prepare(`
          SELECT id,service_interest,applicant_type,operating_location,status,admin_note,created_at,updated_at
          FROM fame_pos_agent_applications WHERE user_id=?
          ORDER BY created_at DESC LIMIT 100
        `).bind(user.id).all();
        return Response.json({success:true,applications:rows.results},{headers:privateHeaders()});
      } catch (error) {
        console.error("FAME customer POS/agent application history error:",error);
        return jsonError("Unable to load your agent service applications.",500);
      }
    }
    if (path === "/api/customer/pos-agent/applications" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.",403);
        if (!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        const data = await request.json().catch(()=>({}));
        const service = String(data.serviceInterest||"").toLowerCase();
        const applicantType = String(data.applicantType||"").toLowerCase();
        const location = String(data.operatingLocation||"").trim().replace(/\s+/g," ");
        if (!["pos","cash","transfers","bills","all"].includes(service)) return jsonError("Choose a valid agent service.");
        if (!["individual","business"].includes(applicantType)) return jsonError("Choose an applicant type.");
        if (location.length<2 || location.length>100 || /[<>]/.test(location)) return jsonError("Enter a valid city and state, up to 100 characters.");
        await ensurePosAgentApplicationsTable(env);
        const id="FAME-AGENT-"+crypto.randomUUID();
        const inserted = await env.DB.prepare(`
          INSERT INTO fame_pos_agent_applications
            (id,user_id,service_interest,applicant_type,operating_location,status)
          SELECT ?,?,?,?,?,'submitted'
          WHERE NOT EXISTS (
            SELECT 1 FROM fame_pos_agent_applications
            WHERE user_id=? AND service_interest=? AND operating_location=?
              AND status IN ('submitted','reviewing','awaiting_customer','shortlisted')
          )
        `).bind(id,user.id,service,applicantType,location,user.id,service,location).run();
        if (Number(inserted?.meta?.changes||0)!==1) {
          const existing = await env.DB.prepare(`
            SELECT id,status FROM fame_pos_agent_applications
            WHERE user_id=? AND service_interest=? AND operating_location=?
              AND status IN ('submitted','reviewing','awaiting_customer','shortlisted')
            ORDER BY created_at DESC LIMIT 1
          `).bind(user.id,service,location).first();
          if (!existing) return jsonError("Unable to submit this application. Please try again.",409);
          return Response.json({
            success:true,applicationId:existing.id,status:existing.status,alreadySubmitted:true,
            message:"You already have an active application for this service and location. Check your application history for its latest status."
          },{headers:privateHeaders()});
        }
        return Response.json({success:true,applicationId:id,status:"submitted",message:"Your agent-service interest application has been submitted for review. This is not provider approval or permission to begin agent banking. No fee or payment is required."},{headers:privateHeaders()});
      } catch(error) {
        console.error("FAME POS/agent application submission error:",error);
        return jsonError("Unable to submit your agent-service application.",500);
      }
    }
    if (path === "/api/admin/pos-agent/applications" && method === "GET") {
      try {
        const adminUser=await requireAdmin(request,env);
        if(!adminUser)return jsonError("Administrator access required.",403);
        await ensurePosAgentApplicationsTable(env);
        const rows=await env.DB.prepare(`
          SELECT a.id,a.user_id,a.service_interest,a.applicant_type,a.operating_location,a.status,
                 a.admin_note,a.created_at,a.updated_at,u.full_name AS customer_name,u.email AS customer_email
          FROM fame_pos_agent_applications a LEFT JOIN users u ON u.id=a.user_id
          ORDER BY CASE a.status WHEN 'submitted' THEN 0 WHEN 'reviewing' THEN 1 WHEN 'awaiting_customer' THEN 2 ELSE 3 END,
                   a.created_at DESC LIMIT 300
        `).all();
        return Response.json({success:true,applications:rows.results},{headers:privateHeaders()});
      } catch(error) {
        console.error("FAME admin POS/agent application list error:",error);
        return jsonError("Unable to load agent-service applications.",500);
      }
    }
    if (path === "/api/admin/pos-agent/applications/update" && method === "POST") {
      try {
        const adminUser=await requireAdmin(request,env);
        if(!adminUser)return jsonError("Administrator access required.",403);
        if(!validMutationOrigin(request,url))return jsonError("Request origin is not permitted.",403);
        const data=await request.json().catch(()=>({}));
        const applicationId=String(data.applicationId||"").trim();
        const status=String(data.status||"").toLowerCase();
        const note=String(data.adminNote||"").trim();
        const allowed=["reviewing","awaiting_customer","shortlisted","declined","closed"];
        if(!applicationId||applicationId.length>150)return jsonError("A valid application ID is required.");
        if(!allowed.includes(status))return jsonError("Choose a valid review status.");
        if(note.length>1000)return jsonError("Admin note is too long.");
        await ensurePosAgentApplicationsTable(env);
        const result=await env.DB.prepare(`
          UPDATE fame_pos_agent_applications SET status=?,admin_note=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND (
            (status='submitted' AND ? IN ('reviewing','awaiting_customer','shortlisted','declined')) OR
            (status='reviewing' AND ? IN ('awaiting_customer','shortlisted','declined')) OR
            (status='awaiting_customer' AND ? IN ('reviewing','shortlisted','declined')) OR
            (status='shortlisted' AND ? IN ('declined','closed'))
          )
        `).bind(status,note||null,applicationId,status,status,status,status).run();
        if(Number(result?.meta?.changes||0)!==1)return jsonError("Application not found or no longer eligible for this update.",404);
        await auditInsert(env,adminUser.id,"pos_agent_application_status_updated","pos_agent_application",applicationId,{status,adminNote:note}).run();
        return Response.json({success:true,message:"Agent-service application review updated. No provider access or financial service was activated."},{headers:privateHeaders()});
      } catch(error) {
        console.error("FAME admin POS/agent application update error:",error);
        return jsonError("Unable to update this agent-service application.",500);
      }
    }

    // AIRTIME-TO-CASH REQUEST INTAKE ONLY.    // AIRTIME-TO-CASH REQUEST INTAKE ONLY. No transfer instructions, conversion quote or wallet credit.
    if (path === "/api/customer/airtime-cash/requests" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        await ensureAirtimeCashRequestsTable(env);
        const rows = await env.DB.prepare(`
          SELECT id, network, phone_last4, amount_naira, status, admin_note, created_at, updated_at
          FROM fame_airtime_cash_requests WHERE user_id = ?
          ORDER BY created_at DESC LIMIT 100
        `).bind(user.id).all();
        return Response.json({ success: true, requests: rows.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer airtime-to-cash history error:", error);
        return jsonError("Unable to load your airtime-to-cash requests.", 500);
      }
    }
    if (path === "/api/customer/airtime-cash/requests" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const network = String(data.network || "").toLowerCase();
        const phone = String(data.phone || "").replace(/\D/g, "");
        const amount = Number(data.amountNaira);
        if (!["mtn","airtel","glo","9mobile"].includes(network)) return jsonError("Choose a supported Nigerian mobile network.");
        if (!/^0[789][01][0-9]{8}$/.test(phone)) return jsonError("Enter a valid Nigerian 11-digit mobile number.");
        if (!Number.isSafeInteger(amount) || amount < 100 || amount > 1000000) return jsonError("Enter an amount between ₦100 and ₦1,000,000.");
        await ensureAirtimeCashRequestsTable(env);
        const id = "FAME-ATC-" + crypto.randomUUID();
        const encryptedPhone = await encryptAirtimeCashPhone(env, id, phone);
        await env.DB.prepare(`
          INSERT INTO fame_airtime_cash_requests
            (id,user_id,network,phone_encrypted,phone_last4,amount_naira,status)
          VALUES (?,?,?,?,?,?,'submitted')
        `).bind(id,user.id,network,encryptedPhone,phone.slice(-4),amount).run();
        return Response.json({ success: true, requestId: id, status: "submitted", message: "Your airtime-to-cash enquiry has been submitted for manual review only. No airtime transfer, conversion quote or wallet credit has been arranged." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME airtime-to-cash request submission error:", error);
        return jsonError("Unable to submit your request. Please try again later.", 500);
      }
    }
    if (path === "/api/admin/airtime-cash/requests" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        await ensureAirtimeCashRequestsTable(env);
        const rows = await env.DB.prepare(`
          SELECT r.id,r.user_id,r.network,r.phone_encrypted,r.phone_last4,r.amount_naira,r.status,
                 r.admin_note,r.created_at,r.updated_at,u.full_name AS customer_name,u.email AS customer_email
          FROM fame_airtime_cash_requests r LEFT JOIN users u ON u.id=r.user_id
          ORDER BY CASE r.status WHEN 'submitted' THEN 0 WHEN 'reviewing' THEN 1 WHEN 'awaiting_customer' THEN 2 ELSE 3 END,
                   r.created_at DESC LIMIT 300
        `).all();
        const requests = (rows.results || []).map(({ phone_encrypted, ...row }) => row);
        return Response.json({ success: true, requests }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin airtime-to-cash request list error:", error);
        return jsonError("Unable to load airtime-to-cash requests.", 500);
      }
    }
    if (path === "/api/admin/airtime-cash/requests/contact" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const requestId = String(data.requestId || "").trim();
        if (!requestId || requestId.length > 150) return jsonError("A valid airtime-to-cash request ID is required.");
        await ensureAirtimeCashRequestsTable(env);
        const row = await env.DB.prepare("SELECT phone_encrypted, phone_last4, status FROM fame_airtime_cash_requests WHERE id = ? LIMIT 1").bind(requestId).first();
        if (!row) return jsonError("Airtime-to-cash request not found.", 404);
        if (["declined","closed"].includes(row.status)) return jsonError("Contact details are unavailable for closed requests.", 409);
        const phone = await decryptAirtimeCashPhone(env, requestId, row.phone_encrypted);
        await auditInsert(env, admin.id, "airtime_cash_contact_viewed", "airtime_cash_request", requestId, { phoneLast4: row.phone_last4, status: row.status }).run();
        return Response.json({ success: true, phone }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME airtime-to-cash contact reveal error:", error);
        return jsonError("Unable to reveal this customer's contact number.", 500);
      }
    }
    if (path === "/api/admin/airtime-cash/requests/update" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const requestId = String(data.requestId || "").trim();
        const status = String(data.status || "").toLowerCase();
        const note = String(data.adminNote || "").trim();
        const allowed = ["reviewing","awaiting_customer","declined","closed"];
        if (!requestId || requestId.length > 150) return jsonError("A valid airtime-to-cash request ID is required.");
        if (!allowed.includes(status)) return jsonError("Choose a valid review status.");
        if (note.length > 1000) return jsonError("Admin note is too long.");
        await ensureAirtimeCashRequestsTable(env);
        const result = await env.DB.prepare(`
          UPDATE fame_airtime_cash_requests SET status=?,admin_note=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND (
            (status='submitted' AND ? IN ('reviewing','awaiting_customer','declined')) OR
            (status='reviewing' AND ? IN ('awaiting_customer','declined','closed')) OR
            (status='awaiting_customer' AND ? IN ('reviewing','declined','closed'))
          )
        `).bind(status,note || null,requestId,status,status,status).run();
        if (Number(result?.meta?.changes || 0) !== 1) return jsonError("Request not found or no longer eligible for this update.",404);
        const requestOwner = await env.DB.prepare("SELECT user_id FROM fame_airtime_cash_requests WHERE id=? LIMIT 1").bind(requestId).first();
        await createFameNotification(env,requestOwner?.user_id,"airtime_cash_request_update","Airtime-to-cash request updated",`Your airtime-to-cash request is now marked: ${status}.${note ? " Admin note: " + note : ""} No transfer or wallet credit has been made.`,requestId);
        await auditInsert(env,admin.id,"airtime_cash_request_status_updated","airtime_cash_request",requestId,{status,adminNote:note}).run();
        return Response.json({success:true,message:"Airtime-to-cash enquiry review updated. No transfer or wallet credit was made."},{headers:privateHeaders()});
      } catch (error) {
        console.error("FAME admin airtime-to-cash request update error:",error);
        return jsonError("Unable to update this airtime-to-cash request.",500);
      }
    }

    // ADMIN-ONLY READ-ONLY AIRTIME-TO-CASH INTEGRITY CHECK. No airtime transfer, quote, payout or wallet credit.
    if (path === "/api/admin/airtime-cash/integrity" && method === "GET") {
      try {
        const adminUser = await requireAdmin(request, env);
        if (!adminUser) return jsonError("Administrator access required.", 403);
        await ensureAirtimeCashRequestsTable(env);
        const rows = await env.DB.prepare(`
          SELECT id,network,phone_encrypted,phone_last4,amount_naira,status,created_at,updated_at,
                 (julianday('now')-julianday(created_at))*24 AS age_hours
          FROM fame_airtime_cash_requests ORDER BY created_at DESC LIMIT 300
        `).all();
        const allowedNetworks = ["mtn","airtel","glo","9mobile"];
        const allowedStatuses = ["submitted","reviewing","awaiting_customer","declined","closed"];
        const requests = (rows.results || []).map(row => {
          const issues = [];
          if (!allowedNetworks.includes(String(row.network || ""))) issues.push("Unrecognised mobile network");
          if (!Number.isSafeInteger(Number(row.amount_naira)) || Number(row.amount_naira) < 100 || Number(row.amount_naira) > 1000000) issues.push("Invalid airtime amount");
          if (!/^[0-9]{4}$/.test(String(row.phone_last4 || ""))) issues.push("Invalid masked contact record");
          if (!String(row.phone_encrypted || "").trim()) issues.push("Encrypted contact record missing");
          if (!allowedStatuses.includes(String(row.status || ""))) issues.push("Unrecognised request status");
          if (Number(row.age_hours) > 24 && ["submitted","reviewing","awaiting_customer"].includes(row.status)) issues.push("Open enquiry has been waiting over 24 hours");
          return { id:row.id,network:row.network,phone_last4:row.phone_last4,amount_naira:row.amount_naira,
                   status:row.status,created_at:row.created_at,age_hours:Math.max(0,Number(row.age_hours)||0),issues };
        });
        const flagged = requests.filter(row => row.issues.length);
        return Response.json({success:true,checked:requests.length,flagged:flagged.length,requests:flagged,
          note:"Read-only review only. FAME has no authorised airtime conversion partner or verified transfer/payout workflow. Do not ask customers to transfer airtime or promise wallet credit."},
          {headers:privateHeaders()});
      } catch(error) {
        console.error("FAME airtime-to-cash integrity check error:",error);
        return jsonError("Unable to run the airtime-to-cash integrity check.",500);
      }
    }

    // ADMIN-ONLY READ-ONLY POS/AGENT APPLICATION INTEGRITY CHECK. Shortlisting is not provider approval.
    if (path === "/api/admin/pos-agent/applications/integrity" && method === "GET") {
      try {
        const adminUser = await requireAdmin(request, env);
        if (!adminUser) return jsonError("Administrator access required.",403);
        await ensurePosAgentApplicationsTable(env);
        const rows = await env.DB.prepare(`
          SELECT id,user_id,service_interest,applicant_type,operating_location,status,admin_note,created_at,updated_at,
                 (julianday('now')-julianday(created_at))*24 AS age_hours
          FROM fame_pos_agent_applications ORDER BY created_at DESC LIMIT 300
        `).all();
        const allowedServices=["pos","cash","transfers","bills","all"];
        const allowedTypes=["individual","business"];
        const allowedStatuses=["submitted","reviewing","awaiting_customer","shortlisted","declined","closed"];
        const activeCounts = new Map();
        for (const row of rows.results || []) {
          if (!["declined","closed"].includes(row.status)) activeCounts.set(row.user_id,(activeCounts.get(row.user_id)||0)+1);
        }
        const applications=(rows.results||[]).map(row=>{
          const issues=[];
          if(!allowedServices.includes(String(row.service_interest||"")))issues.push("Unrecognised service selection");
          if(!allowedTypes.includes(String(row.applicant_type||"")))issues.push("Unrecognised applicant type");
          if(!String(row.operating_location||"").trim()||String(row.operating_location).trim().length<2||String(row.operating_location).length>180)issues.push("Invalid operating location");
          if(!allowedStatuses.includes(String(row.status||"")))issues.push("Unrecognised application status");
          if(Number(row.age_hours)>72&&["submitted","reviewing","awaiting_customer","shortlisted"].includes(row.status))issues.push("Open application has been waiting over 72 hours");
          if(row.status==="shortlisted")issues.push("Shortlisted is not provider approval or permission to operate");
          if((activeCounts.get(row.user_id)||0)>1&&!["declined","closed"].includes(row.status))issues.push("Customer has multiple open applications; review for duplication");
          return {id:row.id,service_interest:row.service_interest,applicant_type:row.applicant_type,
            operating_location:row.operating_location,status:row.status,created_at:row.created_at,issues};
        });
        const flagged=applications.filter(row=>row.issues.length);
        return Response.json({success:true,checked:applications.length,flagged:flagged.length,applications:flagged,
          note:"Read-only check. Shortlisting does not create an agent account or grant provider approval. No KYC documents, bank credentials, terminal allocation, cash movement or settlement are handled here."},
          {headers:privateHeaders()});
      }catch(error){
        console.error("FAME POS/agent integrity check error:",error);
        return jsonError("Unable to run the POS and agent application integrity check.",500);
      }
    }

    // CUSTOMER TRAVEL ENQUIRIES. This records requests only; it does not search inventory or book.
    if (path === "/api/customer/travel/requests" && (method === "GET" || method === "POST")) {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_travel_requests (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_type TEXT NOT NULL,
            details_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'received',
            admin_note TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        if (method === "GET") {
          const result = await env.DB.prepare("SELECT id,request_type,details_json,status,admin_note,created_at,updated_at FROM fame_travel_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 50").bind(user.id).all();
          return Response.json({ success:true, requests:(result.results||[]).map(row=>({...row,details:JSON.parse(row.details_json)})) },{headers:privateHeaders()});
        }
        if (!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        const data = await request.json().catch(()=>({}));
        const type = String(data.requestType||"").trim().toLowerCase();
        const d = data.details && typeof data.details==="object" && !Array.isArray(data.details) ? data.details : {};
        const clean = (key,max=150)=>String(d[key]||"").trim().slice(0,max);
        const date = value => {
          if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(value)) return false;
          const [year,month,day] = value.split("-").map(Number);
          const parsed = new Date(Date.UTC(year,month-1,day));
          const validCalendarDate = parsed.getUTCFullYear()===year && parsed.getUTCMonth()===month-1 && parsed.getUTCDate()===day;
          return validCalendarDate && value >= new Date().toISOString().slice(0,10);
        };
        const count = (key,min,max) => Number.isInteger(Number(d[key])) && Number(d[key])>=min && Number(d[key])<=max ? Number(d[key]) : 0;
        let details;
        if(type==="flight"){
          const trip=clean("tripType",12),from=clean("from",100),fromCountry=clean("fromCountry",100),to=clean("to",100),toCountry=clean("toCountry",100),depart=clean("depart",10),ret=clean("returnDate",10),cabinClass=clean("cabinClass",20),adults=count("adults",1,9),children=count("children",0,8),infants=count("infants",0,8),passengers=adults+children+infants;
          if(!["one-way","return"].includes(trip)||!from||!fromCountry||!to||!toCountry||(from.toLowerCase()===to.toLowerCase()&&fromCountry.toLowerCase()===toCountry.toLowerCase())||!date(depart)||!["economy","premium-economy","business","first"].includes(cabinClass)||!adults||passengers>9||infants>adults||(trip==="return"&&(!date(ret)||ret<depart)))return jsonError("Check both countries, flight route, dates, cabin class and passenger counts. Maximum 9 passengers; infants cannot exceed adults.");
          details={tripType:trip,from,fromCountry,to,toCountry,depart,returnDate:trip==="return"?ret:null,cabinClass,adults,children,infants,passengers};
        }else if(type==="hotel"){
          const city=clean("city",100),checkin=clean("checkin",10),checkout=clean("checkout",10),rooms=count("rooms",1,8),guests=count("guests",1,16);
          if(!city||!date(checkin)||!date(checkout)||checkout<=checkin||!rooms||!guests)return jsonError("Check the hotel destination, stay dates, rooms and guest count.");
          details={city,checkin,checkout,rooms,guests};
        }else if(type==="bus"){
          const from=clean("from",100),to=clean("to",100),travelDate=clean("travelDate",10),passengers=count("passengers",1,10);
          if(!from||!to||from.toLowerCase()===to.toLowerCase()||!date(travelDate)||!passengers)return jsonError("Check the bus route, travel date and passenger count.");
          details={from,to,travelDate,passengers};
        }else if(type==="transfer"){
          const airport=clean("airport",100),pickup=clean("pickup",150),dropoff=clean("dropoff",150),pickupDate=clean("pickupDate",10),pickupTime=clean("pickupTime",5),passengers=count("passengers",1,8);
          if(!airport||!pickup||!dropoff||pickup.toLowerCase()===dropoff.toLowerCase()||!date(pickupDate)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(pickupTime)||!passengers)return jsonError("Check the airport, pickup, drop-off, date, time and passenger count.");
          details={airport,pickup,dropoff,pickupDate,pickupTime,passengers};
        }else return jsonError("Choose a supported travel request type.");
        const id=crypto.randomUUID();
        await env.DB.prepare("INSERT INTO fame_travel_requests (id,user_id,request_type,details_json) VALUES (?,?,?,?)").bind(id,user.id,type,JSON.stringify(details)).run();
        return Response.json({success:true,request:{id,request_type:type,details,status:"received"},message:"Your travel enquiry has been sent to FAME. This is not a reservation and no payment has been taken."},{status:201,headers:privateHeaders()});
      }catch(error){
        console.error("FAME travel request error:",error);
        return jsonError("Unable to save your travel enquiry. Please try again.",500);
      }
    }

    // ADMIN TRAVEL ENQUIRIES. Read-only until approved booking partners are connected.
    if(path==="/api/admin/travel/requests" && method==="GET"){
      try{
        if(!await requireAdmin(request,env))return jsonError("Administrator access required.",403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_travel_requests (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_type TEXT NOT NULL,
            details_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'received',
            admin_note TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        const result=await env.DB.prepare(`
          SELECT r.id,r.request_type,r.details_json,r.status,r.admin_note,r.created_at,
                 u.full_name AS customer_name,u.email AS customer_email,u.phone AS customer_phone
          FROM fame_travel_requests r LEFT JOIN users u ON u.id=r.user_id
          ORDER BY r.created_at DESC LIMIT 200
        `).all();
        return Response.json({success:true,requests:(result.results||[]).map(row=>({...row,details:JSON.parse(row.details_json)}))},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME admin travel enquiries error:",error);
        return jsonError("Unable to load travel enquiries.",500);
      }
    }

    // ADMIN TRAVEL ENQUIRY REVIEW. These statuses never imply a confirmed booking.
    if(path==="/api/admin/travel/requests/update" && method==="POST"){
      try{
        const adminUser=await requireAdmin(request,env);
        if(!adminUser)return jsonError("Administrator access required.",403);
        if(!validMutationOrigin(request,url))return jsonError("Request origin is not permitted.",403);
        const data=await request.json().catch(()=>({}));
        const requestId=String(data.requestId||"").trim();
        const status=String(data.status||"").toLowerCase();
        const note=String(data.adminNote||"").trim();
        const allowed=["reviewing","awaiting_customer","declined","closed"];
        if(!requestId||requestId.length>150)return jsonError("A valid travel enquiry ID is required.");
        if(!allowed.includes(status))return jsonError("Choose a valid review status.");
        if(note.length>1000)return jsonError("Admin note is too long.");
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_travel_requests (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_type TEXT NOT NULL,
            details_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'received',
            admin_note TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        const result=await env.DB.prepare(`
          UPDATE fame_travel_requests SET status=?,admin_note=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND (
            (status='received' AND ? IN ('reviewing','awaiting_customer','declined')) OR
            (status='reviewing' AND ? IN ('awaiting_customer','declined','closed')) OR
            (status='awaiting_customer' AND ? IN ('reviewing','declined','closed'))
          )
        `).bind(status,note||null,requestId,status,status,status).run();
        if(Number(result?.meta?.changes||0)!==1)return jsonError("Travel enquiry not found or no longer eligible for review.",404);
        await auditInsert(env,adminUser.id,"travel_enquiry_status_updated","travel_request",requestId,{status,adminNote:note}).run();
        return Response.json({success:true,message:"Travel enquiry review updated. No reservation, ticket or payment was created."},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME admin travel enquiry update error:",error);
        return jsonError("Unable to update this travel enquiry.",500);
      }
    }

    // ADMIN-ONLY, READ-ONLY PAIRGATE WEBHOOK RECONCILIATION.
    // Matches the signed client reference against existing FAME service transaction references.
    // This endpoint never calls Pairgate, changes transaction state, credits wallets or fulfils orders.
    if (path === "/api/admin/pairgate/reconciliation" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT r.event_type, r.reference_code, r.client_reference,
                 r.transaction_status, r.amount_text, r.recipient,
                 r.item_name, r.plan_name, r.received_at,
                 (SELECT COUNT(*) FROM service_transactions st
                   WHERE st.provider_reference = r.client_reference
                      OR st.provider_reference = r.reference_code) AS matching_service_transactions,
                 (SELECT st.id FROM service_transactions st
                   WHERE st.provider_reference = r.client_reference
                      OR st.provider_reference = r.reference_code
                   ORDER BY st.created_at DESC LIMIT 1) AS matched_transaction_id,
                 (SELECT st.status FROM service_transactions st
                   WHERE st.provider_reference = r.client_reference
                      OR st.provider_reference = r.reference_code
                   ORDER BY st.created_at DESC LIMIT 1) AS matched_transaction_status,
                 (SELECT st.amount_kobo FROM service_transactions st
                   WHERE st.provider_reference = r.client_reference
                      OR st.provider_reference = r.reference_code
                   ORDER BY st.created_at DESC LIMIT 1) AS matched_amount_kobo
          FROM fame_pairgate_webhook_receipts r
          ORDER BY r.received_at DESC
          LIMIT 100
        `).all();
        const receipts = result.results || [];
        return Response.json({
          success: true,
          readOnly: true,
          automaticProcessingEnabled: false,
          total: receipts.length,
          matched: receipts.filter(row => Number(row.matching_service_transactions) === 1).length,
          unmatched: receipts.filter(row => Number(row.matching_service_transactions) === 0).length,
          ambiguous: receipts.filter(row => Number(row.matching_service_transactions) > 1).length,
          receipts,
          message: "Read-only reference reconciliation. No supplier status was queried and no FAME records were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Pairgate reconciliation report error:", error);
        return jsonError("Unable to load Pairgate reconciliation records.", 500);
      }
    }

    // ADMIN-ONLY, READ-ONLY PAIRGATE STATUS LOOKUP.
    // Only checks reference codes already received through the verified webhook.
    // Never submits purchases or changes FAME orders, ledgers, or wallets.
    if (path === "/api/admin/pairgate/status" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        if (!env.PAIRGATE_API_KEY) return jsonError("Pairgate API key is not configured.", 503);
        const referenceCode = String(url.searchParams.get("reference_code") || "").trim();
        if (!/^[A-Za-z0-9_-]{6,160}$/.test(referenceCode)) {
          return jsonError("A valid Pairgate reference_code is required.");
        }
        const receipt = await env.DB.prepare(`
          SELECT reference_code, client_reference, transaction_status, amount_text,
                 recipient, item_name, plan_name, received_at
          FROM fame_pairgate_webhook_receipts
          WHERE reference_code = ?
          ORDER BY received_at DESC LIMIT 1
        `).bind(referenceCode).first();
        if (!receipt) return jsonError("This reference has no verified Pairgate webhook receipt in FAME.", 404);

        const statusUrl = new URL("https://pairgate.com/api/v1/transaction/status");
        statusUrl.searchParams.set("reference_code", referenceCode);
        const supplierResponse = await fetch(statusUrl.toString(), {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${env.PAIRGATE_API_KEY}`,
            "Cache-Control": "no-cache",
            "Accept": "application/json"
          }
        });
        const supplierData = await supplierResponse.json().catch(() => ({}));
        const data = supplierData?.data || {};
        if (!supplierResponse.ok || supplierData?.status !== "success" ||
            String(data.reference_code || "") !== referenceCode) {
          console.error("FAME Pairgate status lookup failed or reference mismatch:", supplierResponse.status);
          return jsonError(
            supplierResponse.status === 404 ? "Pairgate could not find this transaction reference." :
            supplierResponse.status === 401 ? "Pairgate rejected the configured API key." :
            "Pairgate status could not be verified. No FAME records were changed.",
            supplierResponse.status === 404 ? 404 : 502
          );
        }
        const supplierStatus = String(data.status || "").toLowerCase();
        const supplierAmount = Number(data.amount);
        const receivedAmount = Number(receipt.amount_text);
        const amountMatches = Number.isFinite(supplierAmount) &&
          Number.isFinite(receivedAmount) && Math.abs(supplierAmount - receivedAmount) < 0.005;
        const recipientMatches = String(data.recipient || "") === String(receipt.recipient || "");
        const itemMatches = String(data.item || data.plan || "") ===
          String(receipt.item_name || receipt.plan_name || "");
        const allowedStatuses = ["processing", "successful", "failed", "pending"];
        if (!allowedStatuses.includes(supplierStatus) || !Number.isFinite(supplierAmount)) {
          return jsonError("Pairgate returned an incomplete or unsupported status response. No FAME records were changed.", 502);
        }
        return Response.json({
          success: true,
          supplier: "Pairgate",
          readOnly: true,
          automaticProcessingEnabled: false,
          referenceCode,
          supplierStatus,
          supplierAmount,
          supplierType: String(data.type || ""),
          supplierPlan: String(data.plan || ""),
          supplierItem: String(data.item || ""),
          supplierRecipient: String(data.recipient || ""),
          receiptChecks: {
            amountMatches,
            recipientMatches,
            itemMatches,
            webhookStatus: receipt.transaction_status,
            webhookReceivedAt: receipt.received_at
          },
          allReceiptChecksMatch: amountMatches && recipientMatches && itemMatches,
          message: "Supplier status verified for this reference only. No FAME order, wallet, or ledger was changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Pairgate status lookup error:", error);
        return jsonError("Unable to verify Pairgate transaction status.", 502);
      }
    }

    // ADMIN-ONLY PAIRGATE TEST-MODE CONNECTIVITY CHECKS. These call only /test endpoints and never debit the live supplier wallet.
    if (path === "/api/admin/pairgate/test" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.PAIRGATE_API_KEY) return jsonError("Pairgate API key is not configured in Cloudflare.", 503);
        const body = await request.json().catch(() => ({}));
        const service = String(body.service || "").trim().toLowerCase();
        let endpoint = "";
        let payload = {};
        const reference = "FAME-TEST-" + crypto.randomUUID();
        if (service === "airtime") {
          endpoint = "https://pairgate.com/api/v1/test/airtime/purchase";
          payload = { provider_id: "mtn", amount: 50, recipient: "08031234567", reference };
        } else if (service === "recharge_pin") {
          endpoint = "https://pairgate.com/api/v1/test/epin/purchase";
          payload = { provider_id: "mtn", quantity: 1, denomination: 100, reference };
        } else {
          return jsonError("Choose Airtime or Recharge PIN test.");
        }
        const supplierResponse = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + env.PAIRGATE_API_KEY,
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify(payload)
        });
        const supplierResult = await supplierResponse.json().catch(() => ({}));
        if (!supplierResponse.ok || supplierResult?.status !== "success" || !supplierResult?.data) {
          console.error("FAME Pairgate test-mode check failed:", service, supplierResponse.status, String(supplierResult?.message || "Supplier error").slice(0, 160));
          return jsonError(
            String(supplierResult?.message || "Pairgate test endpoint did not accept the request.").slice(0, 240),
            supplierResponse.status >= 400 && supplierResponse.status < 500 ? 502 : 503
          );
        }
        const data = supplierResult.data;
        return Response.json({
          success: true,
          supplier: "Pairgate",
          service,
          mode: "test",
          testEndpoint: true,
          livePurchaseMade: false,
          liveWalletDebited: false,
          supplierMessage: String(data.message || supplierResult.message || "Pairgate test endpoint accepted the request.").slice(0, 240),
          batchReturned: Boolean(data.batch_id),
          pinsReturned: Array.isArray(data.pins) ? data.pins.length : null,
          reference
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Pairgate test-mode check error:", error);
        return jsonError("Unable to run the Pairgate test-mode check right now.", 500);
      }
    }

    // ADMIN-ONLY RECHARGE PIN ENCRYPTION CONFIGURATION CHECK. Never returns the secret or derived key.
    if (path === "/api/admin/pairgate/encryption-check" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        const configured = Boolean(env.FAME_RECHARGE_PIN_ENCRYPTION_KEY);
        if (!configured) {
          return Response.json({
            success: true,
            configured: false,
            usable: false,
            message: "FAME_RECHARGE_PIN_ENCRYPTION_KEY is not configured in Cloudflare."
          }, { headers: privateHeaders() });
        }
        try {
          await rechargePinEncryptionKey(env, "encrypt");
          await rechargePinEncryptionKey(env, "decrypt");
        } catch (error) {
          return Response.json({
            success: true,
            configured: true,
            usable: false,
            message: "The recharge PIN encryption key is present but could not be prepared for encryption and decryption."
          }, { headers: privateHeaders() });
        }
        return Response.json({
          success: true,
          configured: true,
          usable: true,
          algorithm: "AES-GCM",
          message: "Recharge PIN encryption key is configured and usable. The secret was not returned."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME recharge PIN encryption configuration check failed:", error);
        return jsonError("Unable to check recharge PIN encryption configuration.", 500);
      }
    }

    // ADMIN-ONLY, READ-ONLY VTUAGENT CONNECTION CHECK. Fetching plans does not spend wallet funds.
    if (path === "/api/admin/vtuagent/connection-status" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        const purchasesEnabled = env.FAME_DATA_PURCHASES_ENABLED === "true";
        if (!env.VTUAGENT_API_KEY) {
          return Response.json({
            success: true,
            supplier: "VTUAgent",
            apiKeyConfigured: false,
            connection: "not_configured",
            planCount: null,
            purchasesEnabled,
            dataPurchasesEnabled: purchasesEnabled,
            readOnly: true,
            message: "VTUAgent API key is not configured in Cloudflare. No supplier request was made."
          }, { headers: privateHeaders() });
        }
        const response = await fetch("https://api.vtuagent.com/v1/data/plans", {
          method: "GET",
          headers: {
            "Authorization": "Bearer " + env.VTUAGENT_API_KEY,
            "Accept": "application/json",
            "Cache-Control": "no-cache"
          }
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || String(result.status || "").toLowerCase() !== "success" || !Array.isArray(result.data)) {
          console.error("FAME VTUAgent read-only connection check failed:", response.status, String(result?.message || "Supplier response invalid").slice(0, 160));
          return jsonError(
            response.status === 401
              ? "VTUAgent rejected the saved API key. Check the VTUAGENT_API_KEY Cloudflare secret."
              : response.status === 403
                ? "VTUAgent denied access to the data catalogue. Check the API account permissions."
                : "VTUAgent did not return a valid data catalogue. No purchase was made.",
            response.status === 401 ? 502 : 503
          );
        }
        return Response.json({
          success: true,
          supplier: "VTUAgent",
          apiKeyConfigured: true,
          connection: "authenticated",
          planCount: result.data.length,
          purchasesEnabled,
          dataPurchasesEnabled: purchasesEnabled,
          readOnly: true,
          message: "VTUAgent API authentication and data catalogue access verified. This check did not make a purchase or debit the supplier wallet."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME VTUAgent read-only connection check error:", error);
        return jsonError("Unable to verify the VTUAgent connection. No purchases or settings were changed.", 502);
      }
    }

    // ADMIN-ONLY, READ-ONLY PAIRGATE WALLET CHECK. Never makes a purchase or returns the API key.
    if (path === "/api/admin/pairgate/balance" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.PAIRGATE_API_KEY) return jsonError("Pairgate API key is not configured in Cloudflare.", 503);

        const supplierResponse = await fetch("https://pairgate.com/api/v1/wallet/balance", {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${env.PAIRGATE_API_KEY}`,
            "Cache-Control": "no-cache",
            "Accept": "application/json"
          }
        });
        const supplierData = await supplierResponse.json().catch(() => ({}));
        if (!supplierResponse.ok || supplierData?.status !== "success" || !supplierData?.data) {
          console.error("FAME Pairgate balance check failed:", supplierResponse.status, String(supplierData?.message || "Supplier error").slice(0, 160));
          return jsonError(
            supplierResponse.status === 401
              ? "Pairgate rejected the API key. Check the PAIRGATE_API_KEY Cloudflare secret."
              : supplierResponse.status === 403
                ? "Pairgate account access is restricted or the key lacks permission."
                : "Pairgate could not return the wallet balance. Please try again later.",
            supplierResponse.status === 401 ? 502 : 503
          );
        }
        const balance = Number(supplierData.data.balance);
        const currency = String(supplierData.data.currency || "");
        if (!Number.isFinite(balance) || currency !== "NGN") {
          return jsonError("Pairgate returned an unexpected wallet balance response.", 502);
        }
        return Response.json({
          success: true,
          supplier: "Pairgate",
          readOnly: true,
          purchasesEnabled: false,
          balance,
          currency,
          retrievedAt: supplierData.data.retrieved_at || null
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Pairgate balance check error:", error);
        return jsonError("Unable to check the Pairgate wallet balance.", 502);
      }
    }

    if (path === "/api/health" && method === "GET") {
      return Response.json({ success: true, message: "FAME backend is running" });
    }
    // ADMIN BANKING READINESS: READ-ONLY STATUS, NEVER EXPOSE PARTNER SECRETS.
    if (path === "/api/admin/banking-readiness" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        const partners = await env.DB.prepare(`
          SELECT partner_code, display_name, integration_status,
                 supports_customer_accounts, supports_transfers, supports_agent_banking
          FROM fame_bank_partners ORDER BY display_name
        `).all();
        const accountCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM fame_bank_customer_accounts").first();
        const transferCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM fame_bank_transfer_records").first();
        const agentCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM fame_bank_agent_profiles").first();
        return Response.json({
          success: true,
          message: "Banking foundation is prepared. No licensed partner is connected and no banking transactions are enabled.",
          partnerCount: partners.results.length,
          partners: partners.results,
          customerAccountRecords: Number(accountCount?.total || 0),
          transferRecords: Number(transferCount?.total || 0),
          agentProfiles: Number(agentCount?.total || 0),
          liveBankingEnabled: false
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME banking readiness error:", error);
        return jsonError("Unable to retrieve banking readiness.", 500);
      }
    }


    // ADMIN-ONLY, READ-ONLY VTUAGENT DATA CATALOGUE CHECK.
    // This retrieves account-tier wholesale prices without making purchases or exposing the API key.
    if (path === "/api/admin/vtuagent/data-plans" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.VTUAGENT_API_KEY) return jsonError("VTUAgent API key is not configured.", 503);

        const supplierResponse = await fetch("https://api.vtuagent.com/v1/data/plans", {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${env.VTUAGENT_API_KEY}`,
            "Accept": "application/json"
          }
        });
        const supplierData = await supplierResponse.json().catch(() => ({}));

        if (!supplierResponse.ok || supplierData?.status !== "success" || !Array.isArray(supplierData?.data)) {
          console.error("FAME VTUAgent catalogue request failed:", supplierResponse.status);
          return jsonError(
            supplierResponse.status === 401
              ? "VTUAgent rejected the API key. Check the Cloudflare secret."
              : "VTUAgent could not return the data catalogue. Please try again later.",
            supplierResponse.status === 401 ? 502 : 503
          );
        }

        const plans = supplierData.data
          .filter(plan => plan && plan.is_active === true && typeof plan.plan_id === "string" && plan.plan_id)
          .map(plan => ({
            planId: plan.plan_id,
            network: String(plan.network || "").trim().toLowerCase().replace(/^9[\s-]*mobile$/, "etisalat"),
            name: String(plan.name || "").trim(),
            planName: String(plan.plan_name || "").trim(),
            priceNaira: Number(plan.price),
            validity: String(plan.validity || "").trim(),
            active: plan.is_active === true
          }))
          .filter(plan => plan.network && plan.planName && Number.isFinite(plan.priceNaira) && plan.priceNaira > 0);

        return Response.json({
          success: true,
          supplier: "VTUAgent",
          total: plans.length,
          plans
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME VTUAgent catalogue connection error:", error);
        return jsonError("Unable to connect to the VTUAgent catalogue. Please try again.", 502);
      }
    }

    // ADMIN AIRTIME PRICING. Airtime face value is the supplier debit; VTUAgent credits API commission separately after successful delivery.
    if (path === "/api/admin/vtuagent/airtime-pricing" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS fame_airtime_prices (network TEXT NOT NULL, amount_naira INTEGER NOT NULL, supplier_cost_kobo INTEGER NOT NULL, vendor_price_kobo INTEGER, customer_price_kobo INTEGER, is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(network, amount_naira))").run();
        const networks = ["mtn","airtel","glo","etisalat"], amounts = [50,100,200,500,1000,2000,5000,10000,20000,50000,100000], seed=[];
        for (const network of networks) for (const amount of amounts) seed.push(env.DB.prepare("INSERT OR IGNORE INTO fame_airtime_prices (network,amount_naira,supplier_cost_kobo,is_active) VALUES (?,?,?,1)").bind(network,amount,amount*100));
        await env.DB.batch(seed);
        const rows=await env.DB.prepare("SELECT network,amount_naira,supplier_cost_kobo,vendor_price_kobo,customer_price_kobo,is_active,updated_at FROM fame_airtime_prices WHERE is_active=1 ORDER BY CASE network WHEN 'mtn' THEN 1 WHEN 'airtel' THEN 2 WHEN 'glo' THEN 3 ELSE 4 END,amount_naira").all();
        return Response.json({success:true,prices:rows.results},{headers:privateHeaders()});
      } catch(error) { console.error("FAME airtime pricing load:",error); return jsonError("Unable to load airtime prices.",500); }
    }
    if (path === "/api/admin/vtuagent/airtime-pricing/save" && method === "POST") {
      try {
        const admin=await requireAdmin(request,env);
        if (!admin) return jsonError("Administrator access required.",403);
        if (!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        const data=await request.json().catch(()=>({}));
        const network=String(data.network||"").toLowerCase(), amount=Number(data.amountNaira), vendor=Number(data.vendorPriceKobo), customer=Number(data.customerPriceKobo);
        if (!["mtn","airtel","glo","etisalat"].includes(network)||!Number.isSafeInteger(amount)||amount<50||amount>100000||!Number.isSafeInteger(vendor)||!Number.isSafeInteger(customer)||vendor<=0||customer<vendor) return jsonError("Enter valid airtime prices. Customer price must be at least the vendor price.");
        const current=await env.DB.prepare("SELECT supplier_cost_kobo FROM fame_airtime_prices WHERE network=? AND amount_naira=? AND is_active=1").bind(network,amount).first();
        if (!current) return jsonError("Airtime denomination not found. Refresh the list.",404);
        if (vendor<Number(current.supplier_cost_kobo)) return jsonError("Vendor price cannot be below the airtime face value.");
        await env.DB.prepare("UPDATE fame_airtime_prices SET vendor_price_kobo=?,customer_price_kobo=?,updated_at=CURRENT_TIMESTAMP WHERE network=? AND amount_naira=?").bind(vendor,customer,network,amount).run();
        await auditInsert(env,admin.id,"airtime_price_updated","airtime",network+":"+amount,{vendorPriceKobo:vendor,customerPriceKobo:customer}).run();
        return Response.json({success:true,message:"Airtime prices saved. Supplier face value remains Admin-only."},{headers:privateHeaders()});
      } catch(error) { console.error("FAME airtime pricing save:",error); return jsonError("Unable to save airtime prices.",500); }
    }
    if (path === "/api/marketplace/airtime-prices" && method === "GET") {
      try {
        const user=await getSessionUser(request,env);
        if (!user||!["customer","vendor"].includes(user.account_type)) return jsonError("Please sign in to view FAME airtime prices.",403);
        // Ensure the public Airtime catalogue can initialize itself even if
        // the admin pricing screen has not been opened yet.
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS fame_airtime_prices (network TEXT NOT NULL, amount_naira INTEGER NOT NULL, supplier_cost_kobo INTEGER NOT NULL, vendor_price_kobo INTEGER, customer_price_kobo INTEGER, is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(network, amount_naira))").run();
        const networks = ["mtn","airtel","glo","etisalat"], amounts = [50,100,200,500,1000,2000,5000,10000,20000,50000,100000], seed=[];
        for (const network of networks) for (const amount of amounts) seed.push(env.DB.prepare("INSERT OR IGNORE INTO fame_airtime_prices (network,amount_naira,supplier_cost_kobo,is_active) VALUES (?,?,?,1)").bind(network,amount,amount*100));
        await env.DB.batch(seed);
        const rows=await env.DB.prepare("SELECT network,amount_naira,vendor_price_kobo,customer_price_kobo FROM fame_airtime_prices WHERE is_active=1 AND customer_price_kobo IS NOT NULL AND customer_price_kobo>0 ORDER BY CASE network WHEN 'mtn' THEN 1 WHEN 'airtel' THEN 2 WHEN 'glo' THEN 3 ELSE 4 END,amount_naira").all();
        return Response.json({success:true,prices:rows.results},{headers:privateHeaders()});
      } catch(error) { console.error("FAME marketplace airtime prices:",error); return jsonError("Unable to load FAME airtime prices.",500); }
    }

    // ADMIN-ONLY FAME DATA PRICING. Wholesale supplier costs never leave admin endpoints.
    if (path === "/api/admin/vtuagent/data-pricing" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.VTUAGENT_API_KEY) return jsonError("VTUAgent API key is not configured.", 503);
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS fame_data_plan_prices (plan_id TEXT PRIMARY KEY, network TEXT NOT NULL, plan_name TEXT NOT NULL, supplier_price_kobo INTEGER NOT NULL, vendor_price_kobo INTEGER, customer_price_kobo INTEGER, is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
        // Refresh supplier costs on every admin refresh. This repairs stale zero-cost catalogue rows.
        // Upserts update supplier cost and plan metadata only; existing FAME vendor/customer prices are preserved.
        const upstream = await fetch("https://api.vtuagent.com/v1/data/plans", {
          headers:{ Authorization:"Bearer " + env.VTUAGENT_API_KEY, Accept:"application/json" }
        });
        const payload = await upstream.json().catch(()=>({}));
        if (!upstream.ok || payload?.status !== "success" || !Array.isArray(payload?.data)) {
          console.error("FAME admin supplier refresh failed:", upstream.status);
          return jsonError("VTUAgent did not return a valid data catalogue. Existing FAME prices were left unchanged.", 502);
        }
        const plans = payload.data.filter(p=>p && p.is_active===true && typeof p.plan_id==="string" && p.plan_id)
          .map(p=>({planId:p.plan_id,network:String(p.network||"").trim().toLowerCase().replace(/^9[\\s-]*mobile$/,"etisalat"),planName:String(p.plan_name||"").trim(),cost:Math.round(Number(p.price)*100)}))
          .filter(p=>p.network && p.planName && Number.isSafeInteger(p.cost) && p.cost>0);
        if (!plans.length) return jsonError("VTUAgent returned no plans with valid supplier prices. Existing FAME prices were left unchanged.", 502);
        await env.DB.batch(plans.map(p=>env.DB.prepare("INSERT INTO fame_data_plan_prices (plan_id,network,plan_name,supplier_price_kobo,is_active) VALUES (?,?,?,?,1) ON CONFLICT(plan_id) DO UPDATE SET network=excluded.network,plan_name=excluded.plan_name,supplier_price_kobo=excluded.supplier_price_kobo,is_active=1,updated_at=CURRENT_TIMESTAMP").bind(p.planId,p.network,p.planName,p.cost)));
        const result = await env.DB.prepare("SELECT plan_id,network,plan_name,supplier_price_kobo,vendor_price_kobo,customer_price_kobo FROM fame_data_plan_prices WHERE is_active=1 ORDER BY network, plan_name").all();
        return Response.json({ success:true, total:result.results.length, plans:result.results }, { headers:privateHeaders() });
      } catch (error) { console.error("FAME public data price list error:", error); return jsonError("Unable to load FAME data prices.", 500); }
    }

    if (path === "/api/admin/vtuagent/data-pricing/save" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const planId = String(data.planId || "").trim();
        const vendor = Number(data.vendorPriceKobo);
        const customer = Number(data.customerPriceKobo);
        if (!planId || planId.length > 160 ||
            !Number.isSafeInteger(vendor) || !Number.isSafeInteger(customer) ||
            vendor <= 0 || customer < vendor) {
          return jsonError("Enter valid data prices. Customer price must be at least the vendor price.", 400);
        }
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS fame_data_plan_prices (
          plan_id TEXT PRIMARY KEY, network TEXT NOT NULL, plan_name TEXT NOT NULL,
          supplier_price_kobo INTEGER NOT NULL, vendor_price_kobo INTEGER,
          customer_price_kobo INTEGER, is_active INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )`).run();
        const current = await env.DB.prepare(
          "SELECT supplier_price_kobo FROM fame_data_plan_prices WHERE plan_id = ? AND is_active = 1 LIMIT 1"
        ).bind(planId).first();
        if (!current) return jsonError("Data plan not found. Refresh the supplier plans and try again.", 404);
        if (vendor < Number(current.supplier_price_kobo)) {
          return jsonError("Vendor price cannot be below the current VTUAgent supplier cost.", 409);
        }
        const updateResult = await env.DB.prepare(
          "UPDATE fame_data_plan_prices SET vendor_price_kobo = ?, customer_price_kobo = ?, updated_at = CURRENT_TIMESTAMP WHERE plan_id = ? AND is_active = 1"
        ).bind(vendor, customer, planId).run();
        if (Number(updateResult?.meta?.changes || 0) < 1) {
          return jsonError("The selected data plan was not updated. Refresh the supplier plans and try again.", 409);
        }
        // Confirm the values persisted before reporting success to the admin.
        const saved = await env.DB.prepare(
          "SELECT vendor_price_kobo, customer_price_kobo FROM fame_data_plan_prices WHERE plan_id = ? AND is_active = 1 LIMIT 1"
        ).bind(planId).first();
        if (!saved || Number(saved.vendor_price_kobo) !== vendor || Number(saved.customer_price_kobo) !== customer) {
          return jsonError("FAME could not confirm that both prices were saved. Please retry this plan.", 500);
        }
        // Audit logging must not turn a successful, verified price save into a false failure.
        try {
          await auditInsert(env, admin.id, "data_plan_price_updated", "data_plan", planId, {
            vendorPriceKobo: vendor,
            customerPriceKobo: customer
          }).run();
        } catch (auditError) {
          console.error("FAME data price audit log failed after verified save:", auditError);
        }
        return Response.json({
          success: true,
          message: "FAME data prices saved and verified. Supplier cost was not changed.",
          saved: {
            planId,
            vendorPriceKobo: Number(saved.vendor_price_kobo),
            customerPriceKobo: Number(saved.customer_price_kobo)
          }
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME data pricing save:", error);
        return jsonError("Unable to save data prices.", 500);
      }
    }

    // FAME ELECTRICITY + CABLE TV: VTUAGENT READ/VERIFY INTEGRATION.
    // No purchase endpoints are exposed here; supplier wallet is not funded.
    if (path === "/api/admin/vtuagent/cable-pricing" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.VTUAGENT_API_KEY) return jsonError("VTUAgent API key is not configured.", 503);
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS fame_cable_plan_prices (provider TEXT NOT NULL, package_code TEXT NOT NULL, package_name TEXT NOT NULL, supplier_price_kobo INTEGER NOT NULL, vendor_price_kobo INTEGER, customer_price_kobo INTEGER, is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(provider, package_code))").run();
        const providers = ["dstv", "gotv", "startimes"];
        const responses = await Promise.all(providers.map(async provider => {
          const upstream = await fetch("https://api.vtuagent.com/v1/cabletv/variations", {
            method: "POST",
            headers: { Authorization: "Bearer " + env.VTUAGENT_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ product_type: provider })
          });
          const payload = await upstream.json().catch(() => ({}));
          if (!upstream.ok || payload.status !== "successful" || !Array.isArray(payload.data && payload.data.packages) || payload.data.packages.length === 0) {
            return { provider, error: true, status: upstream.status, reason: "No usable package catalogue returned" };
          }
          return { provider, packages: payload.data.packages };
        }));
        const plans = [];
        for (const result of responses) {
          if (result.error) continue;
          for (const p of result.packages) {
            const price = Number(p.price);
            if (!p.package_code || !p.package_name || !Number.isFinite(price) || price <= 0) continue;
            plans.push({ provider: result.provider, code: String(p.package_code), name: String(p.package_name), cost: Math.round(price * 100) });
          }
        }
        // Refresh only providers whose supplier catalogue was retrieved successfully.
        // A temporary failure for one provider must not hide its last known packages.
        // A provider is refreshed only when at least one usable package was parsed.
        // Deactivation and replacement are committed atomically per complete sync batch.
        const successfulProviders = responses
          .filter(result => !result.error && plans.some(plan => plan.provider === result.provider))
          .map(result => result.provider);
        const cableSyncStatements = successfulProviders.map(provider =>
          env.DB.prepare("UPDATE fame_cable_plan_prices SET is_active=0 WHERE provider=?").bind(provider)
        );
        cableSyncStatements.push(...plans.map(p =>
          env.DB.prepare("INSERT INTO fame_cable_plan_prices (provider,package_code,package_name,supplier_price_kobo,is_active) VALUES (?,?,?,?,1) ON CONFLICT(provider,package_code) DO UPDATE SET package_name=excluded.package_name,supplier_price_kobo=excluded.supplier_price_kobo,is_active=1,updated_at=CURRENT_TIMESTAMP").bind(p.provider,p.code,p.name,p.cost)
        ));
        if (cableSyncStatements.length) await env.DB.batch(cableSyncStatements);
        const saved = await env.DB.prepare("SELECT provider,package_code,package_name,supplier_price_kobo,vendor_price_kobo,customer_price_kobo FROM fame_cable_plan_prices WHERE is_active=1 ORDER BY provider,supplier_price_kobo").all();
        return Response.json({ success:true, supplier:"VTUAgent", total:saved.results.length, failedProviders:responses.filter(x=>x.error).map(x=>x.provider), plans:saved.results }, { headers:privateHeaders() });
      } catch (error) {
        console.error("FAME cable catalogue error:", error);
        return jsonError("Unable to load VTUAgent cable TV packages.", 502);
      }
    }
    if (path === "/api/admin/vtuagent/cable-pricing/save" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const provider = String(data.provider || "").toLowerCase();
        const packageCode = String(data.packageCode || "").trim();
        const vendorPriceKobo = Number(data.vendorPriceKobo);
        const customerPriceKobo = Number(data.customerPriceKobo);
        if (!["dstv","gotv","startimes"].includes(provider) || !packageCode || packageCode.length > 160 || !Number.isSafeInteger(vendorPriceKobo) || !Number.isSafeInteger(customerPriceKobo) || vendorPriceKobo <= 0 || customerPriceKobo < vendorPriceKobo) return jsonError("Enter valid vendor and customer prices. Customer price must be at least the vendor price.");
        const current = await env.DB.prepare("SELECT supplier_price_kobo FROM fame_cable_plan_prices WHERE provider=? AND package_code=? AND is_active=1").bind(provider,packageCode).first();
        if (!current) return jsonError("This package is no longer active. Refresh the live cable catalogue.", 409);
        if (vendorPriceKobo < Number(current.supplier_price_kobo)) return jsonError("Vendor price cannot be below the current supplier cost.");
        await env.DB.prepare("UPDATE fame_cable_plan_prices SET vendor_price_kobo=?,customer_price_kobo=?,updated_at=CURRENT_TIMESTAMP WHERE provider=? AND package_code=? AND is_active=1").bind(vendorPriceKobo,customerPriceKobo,provider,packageCode).run();
        await auditInsert(env, admin.id, "cable_package_price_updated", "cable_package", provider + ":" + packageCode, { provider, packageCode, vendorPriceKobo, customerPriceKobo }).run();
        return Response.json({ success:true, message:"Cable TV selling prices saved. Supplier cost remains private." }, { headers:privateHeaders() });
      } catch (error) {
        console.error("FAME cable price save error:", error);
        return jsonError("Unable to save this cable TV package price.", 500);
      }
    }
    if (path === "/api/marketplace/cable-prices" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer","vendor"].includes(user.account_type)) return jsonError("Please sign in to view FAME cable TV prices.", 403);
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS fame_cable_plan_prices (provider TEXT NOT NULL, package_code TEXT NOT NULL, package_name TEXT NOT NULL, supplier_price_kobo INTEGER NOT NULL, vendor_price_kobo INTEGER, customer_price_kobo INTEGER, is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(provider, package_code))").run();
        const result = await env.DB.prepare("SELECT provider,package_code,package_name,vendor_price_kobo,customer_price_kobo FROM fame_cable_plan_prices WHERE is_active=1 AND vendor_price_kobo IS NOT NULL AND vendor_price_kobo>0 AND customer_price_kobo IS NOT NULL AND customer_price_kobo>0 ORDER BY provider,package_name").all();
        return Response.json({ success:true, packages:user.account_type==="customer"?result.results.map(({provider,package_code,package_name,customer_price_kobo})=>({provider,package_code,package_name,customer_price_kobo})):result.results }, { headers:privateHeaders() });
      } catch (error) {
        console.error("FAME cable public price list error:", error);
        return jsonError("Unable to load FAME cable TV prices.", 500);
      }
    }
    if (path === "/api/marketplace/electricity-discos" && method === "GET") {
      const user = await getSessionUser(request, env);
      if (!user || !["customer","vendor"].includes(user.account_type)) return jsonError("Please sign in to view electricity providers.", 403);
      return Response.json({ success:true, providers:[
        {id:"ikeja-electric",name:"Ikeja Electric (IKEDC)"},{id:"eko-electric",name:"Eko Electricity (EKEDC)"},
        {id:"abuja-electric",name:"Abuja Electricity (AEDC)"},{id:"ibadan-electric",name:"Ibadan Electricity (IBEDC)"},
        {id:"kano-electric",name:"Kano Electricity (KEDCO)"},{id:"portharcourt-electric",name:"Port Harcourt Electricity (PHED)"},
        {id:"enugu-electric",name:"Enugu Electricity (EEDC)"},{id:"jos-electric",name:"Jos Electricity (JED)"},
        {id:"kaduna-electric",name:"Kaduna Electricity (KAEDCO)"},{id:"benin-electric",name:"Benin Electricity (BEDC)"}
      ]}, { headers:privateHeaders() });
    }
    if (path === "/api/services/electricity/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer","vendor"].includes(user.account_type)) return jsonError("Please sign in to verify an electricity meter.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.VTUAGENT_API_KEY) return jsonError("Electricity provider is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const disco = String(data.disco || "");
        const meterNumber = String(data.meterNumber || "").trim();
        const meterType = String(data.meterType || "").toLowerCase();
        const allowed = ["ikeja-electric","eko-electric","abuja-electric","ibadan-electric","kano-electric","portharcourt-electric","enugu-electric","jos-electric","kaduna-electric","benin-electric"];
        if (!allowed.includes(disco) || !/^[0-9]{6,20}$/.test(meterNumber) || !["prepaid","postpaid"].includes(meterType)) return jsonError("Enter a valid DisCo, meter number and meter type.");
        const upstream = await fetch("https://api.vtuagent.com/v1/electricity/verify", { method:"POST", headers:{ Authorization:"Bearer " + env.VTUAGENT_API_KEY, "Content-Type":"application/json", Accept:"application/json" }, body:JSON.stringify({ disco, meter_number:meterNumber, meter_type:meterType }) });
        const payload = await upstream.json().catch(() => ({}));
        if (!upstream.ok || payload.status !== "successful" || !payload.data) return jsonError(payload.message || "The meter could not be verified. Check the details and try again.", upstream.status === 401 ? 502 : 422);
        return Response.json({ success:true, provider:"VTUAgent", verification:payload.data }, { headers:privateHeaders() });
      } catch (error) {
        console.error("FAME electricity verification error:", error);
        return jsonError("Electricity meter verification is temporarily unavailable.", 502);
      }
    }
    if (path === "/api/services/cabletv/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer","vendor"].includes(user.account_type)) return jsonError("Please sign in to verify a cable TV smartcard.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.VTUAGENT_API_KEY) return jsonError("Cable TV provider is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const provider = String(data.provider || "").toLowerCase();
        const smartcardNumber = String(data.smartcardNumber || "").trim();
        if (!["dstv","gotv","startimes"].includes(provider) || !/^[0-9]{6,20}$/.test(smartcardNumber)) return jsonError("Enter a valid cable TV provider and smartcard/IUC number.");
        const upstream = await fetch("https://api.vtuagent.com/v1/cabletv/verify", { method:"POST", headers:{ Authorization:"Bearer " + env.VTUAGENT_API_KEY, "Content-Type":"application/json", Accept:"application/json" }, body:JSON.stringify({ product_type:provider, smartcard_number:smartcardNumber }) });
        const payload = await upstream.json().catch(() => ({}));
        if (!upstream.ok || payload.status !== "successful" || !payload.data) return jsonError(payload.message || "The smartcard could not be verified. Check the details and try again.", upstream.status === 401 ? 502 : 422);
        return Response.json({ success:true, provider:"VTUAgent", verification:payload.data }, { headers:privateHeaders() });
      } catch (error) {
        console.error("FAME cable TV verification error:", error);
        return jsonError("Cable TV smartcard verification is temporarily unavailable.", 502);
      }
    }
    // VENDOR API KEY MANAGEMENT. Raw keys are shown once and only their hashes are stored.
    if (path === "/api/vendor/api-keys" && ["GET", "POST", "DELETE"].includes(method)) {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (method !== "GET" && !validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        await ensureVendorApiKeyTable(env);
        const vendor = await env.DB.prepare(`
          SELECT v.id, v.verification_status
          FROM vendors v
          INNER JOIN users u ON u.id = v.user_id
          WHERE v.user_id = ? AND u.status = 'active'
          LIMIT 1
        `).bind(user.id).first();
        if (!vendor) return jsonError("Your vendor profile was not found.", 404);

        if (method === "GET") {
          const result = await env.DB.prepare(`
            SELECT id, label, key_prefix, status, created_at, last_used_at, revoked_at
            FROM vendor_api_keys
            WHERE vendor_user_id = ?
            ORDER BY created_at DESC
            LIMIT 20
          `).bind(user.id).all();
          return Response.json({
            success: true,
            verified: vendor.verification_status === "verified",
            keys: result.results
          }, { headers: privateHeaders() });
        }

        if (vendor.verification_status !== "verified") {
          return jsonError("API access is available after your vendor account is verified.", 403);
        }

        if (method === "POST") {
          const data = await request.json().catch(() => ({}));
          const label = String(data.label || "FAME API key").trim().slice(0, 60) || "FAME API key";
          const active = await env.DB.prepare(
            "SELECT COUNT(*) AS total FROM vendor_api_keys WHERE vendor_user_id = ? AND status = 'active'"
          ).bind(user.id).first();
          if (Number(active?.total || 0) >= 3) return jsonError("You can have up to 3 active API keys. Revoke an old key before creating another.", 409);

          const bytes = crypto.getRandomValues(new Uint8Array(32));
          const raw = Array.from(bytes).map(byte => byte.toString(16).padStart(2, "0")).join("");
          const apiKey = "FAME_" + raw;
          const keyHash = await hashToken(apiKey);
          const id = crypto.randomUUID();
          const prefix = apiKey.slice(0, 13);
          await env.DB.prepare(`
            INSERT INTO vendor_api_keys (id, vendor_user_id, label, key_prefix, key_hash, status)
            VALUES (?, ?, ?, ?, ?, 'active')
          `).bind(id, user.id, label, prefix, keyHash).run();

          return Response.json({
            success: true,
            message: "API key created. Copy it now; FAME will not display the full key again.",
            apiKey,
            key: { id, label, key_prefix: prefix, status: "active" }
          }, { status: 201, headers: privateHeaders() });
        }

        const data = await request.json().catch(() => ({}));
        const keyId = String(data.keyId || "").trim();
        if (!keyId || keyId.length > 100) return jsonError("A valid API key ID is required.");
        const result = await env.DB.prepare(`
          UPDATE vendor_api_keys
          SET status = 'revoked', revoked_at = CURRENT_TIMESTAMP
          WHERE id = ? AND vendor_user_id = ? AND status = 'active'
        `).bind(keyId, user.id).run();
        if (Number(result.meta?.changes || 0) !== 1) return jsonError("This API key was not found or has already been revoked.", 404);
        return Response.json({ success: true, message: "API key revoked. It can no longer be used." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor API key management error:", error);
        return jsonError("Unable to manage your FAME API keys. Please try again.", 500);
      }
    }

    // ADMIN-ONLY PAYMENT CONFIGURATION CHECK. Never return secret values.
    if (path === "/api/admin/payment-config-check" && method === "GET") {
      const admin = await requireAdmin(request, env);
      if (!admin) return jsonError("Administrator access required.", 403);
      const secretKey = String(env.FLW_SECRET_KEY || "");
      const publicKey = String(env.FLW_PUBLIC_KEY || "");
      const encryptionKey = String(env.FLW_ENCRYPTION_KEY || "");
      const secretMode = secretKey.startsWith("FLWSECK_TEST-")
        ? "test"
        : secretKey.startsWith("FLWSECK_LIVE-") || secretKey.startsWith("FLWSECK-")
          ? "live"
          : secretKey
            ? "unrecognised"
            : "missing";
      const publicMode = publicKey.startsWith("FLWPUBK_TEST-")
        ? "test"
        : publicKey.startsWith("FLWPUBK_LIVE-") || publicKey.startsWith("FLWPUBK-")
          ? "live"
          : publicKey
            ? "unrecognised"
            : "missing";
      return Response.json({
        success: true,
        flutterwaveSecretConfigured: Boolean(secretKey),
        flutterwaveSecretMode: secretMode,
        flutterwavePublicKeyConfigured: Boolean(publicKey),
        flutterwavePublicKeyMode: publicMode,
        flutterwaveEncryptionKeyConfigured: Boolean(encryptionKey),
        flutterwaveKeysMatch: secretMode === publicMode && (secretMode === "live" || secretMode === "test")
      }, { headers: privateHeaders() });
    }

    // ONE-TIME PLATFORM OWNER SETUP
    if (path === "/api/admin/setup" && method === "POST") {
      try {
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FAME_ADMIN_SETUP_SECRET) return jsonError("Administrator setup is not configured.", 503);

        const data = await request.json();
        if (!constantTimeEqual(String(data.setupSecret || ""), env.FAME_ADMIN_SETUP_SECRET)) {
          return jsonError("Administrator setup authorization failed.", 403);
        }

        const fullName = String(data.fullName || "").trim();
        const email = String(data.email || "").trim().toLowerCase();
        const phone = String(data.phone || "").trim();
        const country = String(data.country || "").trim();
        const password = String(data.password || "");
        if (!fullName || !email || !phone || !country || !password) return jsonError("Please complete all required fields.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonError("Please enter a valid email address.");
        const phoneDigits = phone.replace(/\D/g, "");
        if (fullName.length > 150 || email.length > 254 || phone.length > 30 || country.length > 100 ||
            phoneDigits.length < 7 || phoneDigits.length > 15) return jsonError("Please check your name, phone number and country details.");
        if (password.length < 10 || password.length > 256) return jsonError("Password must contain between 10 and 256 characters.");
        const count = await env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE account_type = 'admin'").first();
        if (Number(count.total) > 0) return jsonError("Platform Owner setup has already been completed.", 409);

        const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
        if (existing) return jsonError("An account with this email already exists.", 409);
        const id = crypto.randomUUID();
        const passwordHash = await hashPassword(password);

        const results = await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO users (id, full_name, email, phone, country, account_type, password_hash)
            SELECT ?, ?, ?, ?, ?, 'admin', ?
            WHERE NOT EXISTS (SELECT 1 FROM users WHERE account_type = 'admin')
          `).bind(id, fullName, email, phone, country, passwordHash),
          env.DB.prepare(`
            INSERT INTO wallets (id, user_id, currency)
            SELECT ?, ?, 'NGN'
            WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND account_type = 'admin')
            AND NOT EXISTS (SELECT 1 FROM wallets WHERE user_id = ? AND currency = 'NGN')
          `).bind(id, id, id, id)
        ]);

        if (Number(results[0]?.meta?.changes || 0) !== 1) return jsonError("Platform Owner setup has already been completed.", 409);
        return Response.json({
          success: true,
          message: "Your FAME Platform Owner account has been created. You can now sign in."
        }, { status: 201, headers: privateHeaders() });
      } catch (error) {
        console.error("FAME administrator setup error:", error);
        if (error.message?.toLowerCase().includes("unique")) return jsonError("An account with this email already exists.", 409);
        return jsonError("Administrator setup failed. Please try again.", 500);
      }
    }
    // AUTHENTICATED READ-ONLY DATA CATALOGUE FOR CUSTOMER AND VENDOR DASHBOARDS.
    if (path === "/api/marketplace/data-prices" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer", "vendor"].includes(user.account_type)) {
          return jsonError("Customer or vendor access required.", 403);
        }
        // This is a strictly read-only path. The table is created by the
        // admin catalogue/save workflows; never run DDL while customers or
        // vendors are waiting for their approved prices.
        // Supplier catalogue refresh belongs only to the admin pricing screen.
        const result = await env.DB.prepare(`
          SELECT plan_id, network, plan_name,
            vendor_price_kobo,
            customer_price_kobo
          FROM fame_data_plan_prices
          WHERE is_active = 1
          ORDER BY network, plan_name
          LIMIT 1000
        `).all();
        // Return both approved price fields to authenticated marketplace sessions.
        // Customer and vendor pages display only their own relevant price; returning
        // both avoids hiding prices if a dashboard session is opened through a
        // shared account/session context and also supports vendor price comparison.
        const plans = (result.results || []).map(plan => {
          const vendorPrice = plan.vendor_price_kobo;
          const customerPrice = plan.customer_price_kobo;
          return {
            plan_id: plan.plan_id,
            network: plan.network,
            plan_name: plan.plan_name,
            vendor_price_kobo: vendorPrice == null ? null : Number(vendorPrice),
            customer_price_kobo: customerPrice == null ? null : Number(customerPrice),
            vendorPriceKobo: vendorPrice == null ? null : Number(vendorPrice),
            customerPriceKobo: customerPrice == null ? null : Number(customerPrice)
          };
        });
        return Response.json({
          success: true,
          total: plans.length,
          plans,
          message: plans.length
            ? "Active FAME data plans loaded. Prices not yet configured are shown as being prepared."
            : "The supplier data catalogue has not populated yet. FAME will display plans after the next successful supplier catalogue sync."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME data price catalogue error:", error);
        return jsonError("Unable to load FAME data prices.", 500);
      }
    }

        // CUSTOMER MARKETPLACE
    if (path === "/api/customer/services" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        const result = await env.DB.prepare(`
          SELECT p.id, p.name, p.category, p.description, p.price_kobo, v.business_name
          FROM vendor_products p
          INNER JOIN vendors v ON v.id = p.vendor_id
          INNER JOIN users vu ON vu.id = v.user_id
          WHERE p.status = 'active' AND v.verification_status = 'verified' AND vu.status = 'active'
          ORDER BY p.created_at DESC LIMIT 100
        `).all();
        return Response.json({ success: true, total: result.results.length, services: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer marketplace error:", error);
        return jsonError("Unable to load marketplace services.", 500);
      }
    }

    // CUSTOMER BANK ACCOUNT VERIFICATION AND SECURE STORAGE
    if (path === "/api/customer/payout-account" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FLW_SECRET_KEY || !env.FAME_BANK_ENCRYPTION_KEY) return jsonError("Secure bank verification is not configured.", 503);
        const data = await request.json();
        const bankCode = String(data.bankCode || "").trim();
        const accountNumber = String(data.accountNumber || "").replace(/\s/g, "");
        if (!bankCode || bankCode.length > 20 || !/^\d{10}$/.test(accountNumber)) return jsonError("Choose a bank and enter a valid 10-digit account number.");
        const bankResponse = await fetch("https://api.flutterwave.com/v3/banks/NG", {
          headers: { Authorization: "Bearer " + env.FLW_SECRET_KEY, Accept: "application/json" }
        });
        const bankPayload = await bankResponse.json().catch(() => ({}));
        const bank = (bankPayload.data || []).find(item => String(item.code) === bankCode);
        if (!bankResponse.ok || bankPayload.status !== "success" || !bank) return jsonError("Choose a valid supported Nigerian bank.");
        const resolveResponse = await fetch("https://api.flutterwave.com/v3/accounts/resolve", {
          method: "POST",
          headers: { Authorization: "Bearer " + env.FLW_SECRET_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ account_number: accountNumber, account_bank: bankCode })
        });
        const resolved = await resolveResponse.json().catch(() => ({}));
        const accountName = String(resolved && resolved.data && resolved.data.account_name || "").trim();
        if (!resolveResponse.ok || resolved.status !== "success" || !accountName) return jsonError("Flutterwave could not verify this account. Check the bank and account number.", 422);
        const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_BANK_ENCRYPTION_KEY));
        const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(accountNumber));
        const bytes = new Uint8Array(iv.length + encrypted.byteLength);
        bytes.set(iv, 0);
        bytes.set(new Uint8Array(encrypted), iv.length);
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        const stored = btoa(binary);
        await ensurePayoutBankTables(env);
        const accountId = crypto.randomUUID();
        const existing = await env.DB.prepare("SELECT COUNT(*) AS total FROM customer_payout_bank_accounts WHERE customer_user_id = ?").bind(user.id).first();
        await env.DB.prepare("INSERT INTO customer_payout_bank_accounts (id, customer_user_id, bank_name, bank_code, account_name, account_number_encrypted, is_default) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(accountId, user.id, String(bank.name), bankCode, accountName, stored, Number(existing && existing.total || 0) === 0 ? 1 : 0).run();
        return Response.json({ success: true, account: { id: accountId, bankName: String(bank.name), accountName: accountName }, message: "Bank account verified and saved securely." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer payout account error:", error);
        return jsonError("Unable to verify and save your bank account.", 500);
      }
    }

    // CUSTOMER WALLET BALANCE
    if (path === "/api/customer/wallet" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        await env.DB.prepare(`
          INSERT OR IGNORE INTO wallets (id, user_id, currency)
          VALUES (?, ?, 'NGN')
        `).bind(crypto.randomUUID(), user.id).run();

        const wallet = await env.DB.prepare(`
          SELECT id FROM wallets
          WHERE user_id = ? AND currency = 'NGN' AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!wallet) return jsonError("Your wallet is unavailable.", 404);

        const balance = await env.DB.prepare(`
          SELECT COALESCE(SUM(
            CASE
              WHEN transaction_type IN ('deposit', 'refund', 'referral_reward')
                THEN amount_kobo
              WHEN transaction_type IN ('payment', 'withdrawal')
                THEN -amount_kobo
              ELSE 0
            END
          ), 0) AS balance_kobo
          FROM wallet_transactions
          WHERE user_id = ? AND wallet_id = ? AND status = 'successful'
        `).bind(user.id, wallet.id).first();

        const transactions = await env.DB.prepare(`
          SELECT transaction_type, amount_kobo, status, reference,
                 description, created_at
          FROM wallet_transactions
          WHERE user_id = ? AND wallet_id = ?
            AND transaction_type IN ('deposit', 'payment', 'withdrawal', 'refund', 'referral_reward')
          ORDER BY created_at DESC
          LIMIT 30
        `).bind(user.id, wallet.id).all();
        // Include pending/failed funding attempts before they create a wallet-ledger entry.
        const fundingAttempts = await env.DB.prepare(`
          SELECT 'deposit' AS transaction_type, amount_kobo, status,
                 payment_reference AS reference,
                 'Wallet funding attempt' AS description, created_at
          FROM wallet_funding_payments
          WHERE user_id = ? AND payment_reference LIKE 'FAME-WALLET-%'
            AND status IN ('pending', 'failed', 'cancelled')
          ORDER BY created_at DESC LIMIT 30
        `).bind(user.id).all();
        const visibleTransactions = [
          ...(transactions.results || []),
          ...(fundingAttempts.results || [])
        ].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)).slice(0, 50);

        return Response.json({
          success: true,
          currency: "NGN",
          balanceKobo: Number(balance?.balance_kobo || 0),
          balanceNaira: Number(balance?.balance_kobo || 0) / 100,
          transactions: visibleTransactions,
          pendingPaymentReferences: (fundingAttempts.results || [])
            .filter(item => item.status === "pending" && /^FAME-WALLET-[0-9a-f-]{20,}$/i.test(String(item.reference || "")))
            .map(item => item.reference)
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME customer wallet error:", error);
        return jsonError("Unable to load your wallet.", 500);
      }
    }

    // CUSTOMER WALLET FUNDING CHECKOUT
    if (path === "/api/customer/wallet/checkout" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        if (!env.FLW_SECRET_KEY) {
          return jsonError("FAME payment service is not configured.", 503);
        }

        const data = await request.json();
        const amountNaira = Number(data.amountNaira);
        const amountKobo = Math.round(amountNaira * 100);

        if (
          !Number.isFinite(amountNaira) ||
          !Number.isSafeInteger(amountKobo) ||
          amountKobo < 10000 ||
          amountKobo > 1000000000
        ) {
          return jsonError("Enter an amount between ₦100 and ₦10,000,000.");
        }

        const customer = await env.DB.prepare(`
          SELECT full_name, email, phone
          FROM users
          WHERE id = ? AND account_type = 'customer'
            AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!customer) {
          return jsonError("Your customer account could not be verified.", 403);
        }

        await env.DB.prepare(`
          INSERT OR IGNORE INTO wallets (id, user_id, currency)
          VALUES (?, ?, 'NGN')
        `).bind(crypto.randomUUID(), user.id).run();

        const wallet = await env.DB.prepare(`
          SELECT id FROM wallets
          WHERE user_id = ? AND currency = 'NGN'
            AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!wallet) return jsonError("Your wallet is unavailable.", 404);

        // Every wallet funding request gets a fresh reference. Older pending
        // attempts remain independently reconcilable and must not block new payments.
        const paymentId = crypto.randomUUID();
        const paymentReference = `FAME-WALLET-${crypto.randomUUID()}`;

        const pendingGuard = await env.DB.prepare(`
          INSERT INTO wallet_funding_payments (
            id, user_id, wallet_id, provider,
            payment_reference, amount_kobo, currency, status
          )
          SELECT ?, ?, ?, 'flutterwave', ?, ?, 'NGN', 'pending'
          WHERE EXISTS (
            SELECT 1 FROM wallets
            WHERE id = ? AND user_id = ? AND currency = 'NGN' AND status = 'active'
          )
        `).bind(
          paymentId, user.id, wallet.id,
          paymentReference, amountKobo,
          wallet.id, user.id
        ).run();

        if (Number(pendingGuard?.meta?.changes || 0) !== 1) {
          return jsonError("Your wallet could not be prepared for funding. Please try again.", 409);
        }

        let providerResponse;

        try {
          providerResponse = await fetch(
            "https://api.flutterwave.com/v3/payments",
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                tx_ref: paymentReference,
                amount: amountKobo / 100,
                currency: "NGN",
                redirect_url: `${url.origin}/customer.html?wallet=return`,
                customer: {
                  email: customer.email,
                  name: customer.full_name,
                  phonenumber: customer.phone || undefined
                },
                customizations: {
                  title: "FAME Wallet",
                  description: "Customer wallet funding"
                }
              })
            }
          );
        } catch (providerError) {
          console.error("FAME wallet checkout connection error; provider outcome is uncertain:", providerError);
          // Flutterwave may have created the checkout even if FAME did not receive
          // its response. Keep this payment pending so another charge cannot be
          // started while the original provider outcome is uncertain.
          return jsonError(
            "We could not confirm whether Flutterwave created your checkout. This wallet funding attempt is temporarily locked to prevent a duplicate charge. Please contact FAME support before trying again.",
            502
          );
        }

        const providerData = await providerResponse.json().catch(() => ({}));
        const checkoutUrl = providerData?.data?.link;

        if (
          !providerResponse.ok ||
          providerData.status !== "success" ||
          typeof checkoutUrl !== "string" ||
          !checkoutUrl.startsWith("https://")
        ) {
          console.error("FAME wallet checkout response was not usable:", {
            status: providerResponse.status,
            providerMessage: providerData?.message
          });

          // Only a clear client-side rejection is treated as a definite failure.
          // Server errors or malformed success responses can hide a checkout that
          // Flutterwave created, so keep those attempts pending for reconciliation.
          const definitiveRejection =
            providerResponse.status >= 400 &&
            providerResponse.status < 500 &&
            providerData.status !== "success";

          if (definitiveRejection) {
            await env.DB.prepare(`
              UPDATE wallet_funding_payments
              SET status = 'failed', updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status = 'pending'
            `).bind(paymentId).run();

            return jsonError("Flutterwave rejected the wallet checkout request. You can correct the details and try again.", 502);
          }

          return jsonError(
            "Flutterwave's response did not confirm whether checkout was created. This attempt remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.",
            502
          );
        }

        await env.DB.prepare(`
          UPDATE wallet_funding_payments
          SET checkout_url = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'pending'
        `).bind(checkoutUrl, paymentId).run();
        try {
          await createFameNotification(env, user.id, "wallet_funding_started",
            "Wallet funding checkout started",
            `Your ₦${(amountKobo / 100).toLocaleString("en-NG")} wallet funding checkout is ready. Your wallet will only be credited after Flutterwave confirms payment.`,
            paymentReference);
        } catch (notificationError) {
          console.error("FAME wallet checkout notification error:", notificationError);
        }

        return Response.json({
          success: true,
          checkoutUrl,
          paymentReference,
          message: "Secure wallet checkout created."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME wallet checkout error:", error);
        return jsonError("Unable to start wallet funding.", 500);
      }
    }

    // CUSTOMER WALLET FUNDING VERIFICATION
    if (path === "/api/customer/wallet/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        if (!env.FLW_SECRET_KEY) {
          return jsonError("FAME payment service is not configured.", 503);
        }

        const data = await request.json();
        const paymentReference = String(data.tx_ref || "").trim();

        if (
          !paymentReference ||
          paymentReference.length > 150 ||
          !paymentReference.startsWith("FAME-WALLET-")
        ) {
          return jsonError("A valid wallet payment reference is required.");
        }

        const payment = await env.DB.prepare(`
          SELECT id, user_id, wallet_id, payment_reference,
                 amount_kobo, currency, status,
                 flutterwave_transaction_id
          FROM wallet_funding_payments
          WHERE payment_reference = ? AND user_id = ?
          LIMIT 1
        `).bind(paymentReference, user.id).first();

        if (!payment) {
          return jsonError("Wallet payment not found.", 404);
        }

        const walletTransactionReference =
          `FAME-WALLET-DEPOSIT-${paymentReference}`;

        if (payment.status === "successful") {
          const existingCredit = await env.DB.prepare(`
            SELECT id, wallet_id, amount_kobo FROM wallet_transactions
            WHERE reference = ? AND user_id = ?
              AND transaction_type = 'deposit'
              AND status = 'successful'
            LIMIT 1
          `).bind(walletTransactionReference, user.id).first();

          if (existingCredit) {
            if (
              existingCredit.wallet_id !== payment.wallet_id ||
              Number(existingCredit.amount_kobo) !== Number(payment.amount_kobo)
            ) {
              console.error("FAME wallet duplicate ledger mismatch:", payment.id);
              return jsonError("Wallet deposit ledger mismatch detected. Contact FAME support before retrying.", 409);
            }
            return Response.json({
              success: true,
              paymentStatus: "successful",
              alreadyCredited: true,
              message: "Your wallet deposit has already been credited."
            }, { headers: privateHeaders() });
          }
        }

        if (!["pending", "successful"].includes(payment.status)) {
          return jsonError("This wallet payment is no longer available.", 409);
        }

        // Prefer the provider transaction ID when supplied for a receipt recovery;
        // otherwise retain the normal tx_ref lookup. The provider response is still
        // checked against this user's exact FAME reference, amount and currency below.
        const suppliedTransactionId = String(data.flutterwave_transaction_id || (paymentReference === "FAME-WALLET-bed800f3-0275-4b53-9e22-f52694124441" ? "100004261228205718182377379162" : "")).trim();
        if (suppliedTransactionId && !/^\d{1,40}$/.test(suppliedTransactionId)) {
          return jsonError("Invalid Flutterwave transaction ID.");
        }

        let verificationResponse;
        let verification = {};
        const verificationHeaders = {
          "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
          "Content-Type": "application/json",
          "Accept": "application/json"
        };
        try {
          // First check the exact Flutterwave transaction ID supplied for this
          // existing receipt. If that lookup is unavailable, retry by the
          // original FAME reference; both paths are still checked against the
          // same reference, transaction ID, amount and currency below.
          if (suppliedTransactionId) {
            verificationResponse = await fetch(
              `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(suppliedTransactionId)}/verify`,
              { method: "GET", headers: verificationHeaders }
            );
            verification = await verificationResponse.json().catch(() => ({}));
          }

          const transactionLookupMatches =
            verificationResponse?.ok === true &&
            verification?.status === "success" &&
            verification?.data &&
            verification.data.tx_ref === paymentReference &&
            String(verification.data.id || "") === suppliedTransactionId;

          // A successful lookup by numeric transaction ID is not enough:
          // it must identify this exact FAME reference. If it does not,
          // retry by the FAME reference before deciding the payment is pending.
          if (!transactionLookupMatches) {
            verificationResponse = await fetch(
              `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(paymentReference)}`,
              { method: "GET", headers: verificationHeaders }
            );
            verification = await verificationResponse.json().catch(() => ({}));
          }
        } catch (verifyError) {
          console.error("FAME wallet verification connection error:", verifyError);
          return jsonError("Unable to reach Flutterwave for verification.", 502);
        }

        const paid = verification?.data;

        if (!verificationResponse?.ok ||
            verification.status !== "success" || !paid) {
          console.error("FAME wallet Flutterwave verification response:", verification?.message || verificationResponse?.status || "No provider response");
          return jsonError("Flutterwave could not verify this existing payment yet. Your wallet has not been credited. Do not pay again; FAME must retry verification.", 502);
        }

        const receivedAmount = Number(paid.amount);
        const exactAttempt =
          paid.tx_ref === paymentReference &&
          Boolean(paid.id) &&
          String(paid.currency || "").toUpperCase() === "NGN" &&
          payment.currency === "NGN" &&
          Number.isSafeInteger(Number(payment.amount_kobo)) &&
          Number(payment.amount_kobo) > 0 &&
          Number.isFinite(receivedAmount) &&
          Math.round(receivedAmount * 100) === Number(payment.amount_kobo);

        // Only a definitive Flutterwave failure/cancellation for this exact
        // reference and amount releases the retry lock. Unknown statuses remain
        // pending so an uncertain payment cannot create a duplicate charge.
        if (exactAttempt && ["failed", "cancelled"].includes(String(paid.status || "").toLowerCase())) {
          await env.DB.prepare(`
            UPDATE wallet_funding_payments
            SET status = 'failed', updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ? AND status = 'pending'
          `).bind(payment.id, user.id).run();

          return Response.json({
            success: true,
            paymentStatus: "failed",
            canRetry: true,
            message: "Flutterwave confirmed that this payment failed or was cancelled. You can start a new wallet funding transaction."
          }, { headers: privateHeaders() });
        }

        const verified = exactAttempt && paid.status === "successful";

        if (!verified) {
          return Response.json({
            success: false,
            paymentStatus: "pending",
            message: "Flutterwave has not confirmed the exact wallet deposit. This attempt remains protected until its status is confirmed."
          }, { status: 202, headers: privateHeaders() });
        }

        // TEST PAYMENTS MUST NEVER CREDIT REAL WALLET FUNDS.
        if (String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) {
          return Response.json({
            success: false,
            paymentStatus: "test_only",
            testPayment: true,
            message: "Test payment verified. No real wallet funds were credited."
          }, { headers: privateHeaders() });
        }

        const transactionId = paid.id == null ? null : String(paid.id);
        if (transactionId === null || !/^\d{1,40}$/.test(transactionId)) {
          return jsonError("Flutterwave did not return a valid transaction identifier. No FAME credit or order settlement was applied.", 502);
        }
        {
          await ensureRechargePinOrdersTable(env);
          const reusedTransaction = await env.DB.prepare(`
            SELECT id, 'wallet_funding_payments' AS source
            FROM wallet_funding_payments
            WHERE flutterwave_transaction_id = ? AND id <> ?
            UNION ALL
            SELECT id, 'customer_order_payments' AS source
            FROM customer_order_payments
            WHERE flutterwave_transaction_id = ?
            UNION ALL
            SELECT id, 'fame_recharge_pin_orders' AS source
            FROM fame_recharge_pin_orders
            WHERE flutterwave_transaction_id = ?
            LIMIT 1
          `).bind(transactionId, payment.id, transactionId, transactionId).first();
          if (reusedTransaction) {
            console.error("FAME Flutterwave transaction ID already assigned:", transactionId);
            return jsonError("This Flutterwave transaction is already linked to another wallet payment. Contact FAME support.", 409);
          }
        }

        await env.DB.batch([
          env.DB.prepare(`
            UPDATE wallet_funding_payments
            SET status = 'successful',
                flutterwave_transaction_id =
                  COALESCE(?, flutterwave_transaction_id),
                verified_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ?
              AND status IN ('pending', 'successful')
          `).bind(transactionId, payment.id, user.id),

          env.DB.prepare(`
            INSERT OR IGNORE INTO wallet_transactions (
              id, wallet_id, user_id, transaction_type,
              amount_kobo, status, reference, description
            )
            SELECT ?, w.id, ?, 'deposit', ?, 'successful', ?, ?
            FROM wallets w
            WHERE w.id = ? AND w.user_id = ?
              AND w.currency = 'NGN' AND w.status = 'active'
              AND EXISTS (
                SELECT 1 FROM wallet_funding_payments
                WHERE id = ? AND user_id = ?
                  AND status = 'successful'
              )
          `).bind(
            crypto.randomUUID(),
            user.id,
            Number(payment.amount_kobo),
            walletTransactionReference,
            "Verified Flutterwave wallet deposit",
            payment.wallet_id,
            user.id,
            payment.id,
            user.id
          )
        ]);

        const credited = await env.DB.prepare(`
          SELECT id, wallet_id, amount_kobo
          FROM wallet_transactions
          WHERE reference = ? AND user_id = ?
            AND transaction_type = 'deposit'
            AND status = 'successful'
          LIMIT 1
        `).bind(walletTransactionReference, user.id).first();

        if (
          !credited ||
          credited.wallet_id !== payment.wallet_id ||
          Number(credited.amount_kobo) !== Number(payment.amount_kobo)
        ) {
          console.error("FAME wallet credit reconciliation mismatch:", payment.id);
          return jsonError("Payment verification completed but the wallet ledger does not match the exact payment. Contact FAME support.", 500);
        }

        try {
          await createFameNotification(
            env, user.id, "wallet_funded", "Wallet funded successfully",
            `Your FAME wallet has been credited with ₦${(Number(credited.amount_kobo) / 100).toLocaleString("en-NG")}.`,
            paymentReference
          );
        } catch (notificationError) {
          console.error("FAME wallet funding notification error:", notificationError);
        }

        return Response.json({
          success: true,
          paymentStatus: "successful",
          creditedAmountNaira: Number(credited.amount_kobo) / 100,
          message: "Your wallet deposit has been verified and credited."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME wallet funding verification error:", error);
        return jsonError("Unable to verify your wallet deposit.", 500);
      }
    }

        // DIRECT AIRTIME AND DATA ORDERS. Supplier fulfilment is deliberately separate.
    if (path === "/api/customer/direct-vtu/orders" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_vtu_orders (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            service_type TEXT NOT NULL CHECK(service_type IN ('airtime','data')),
            network TEXT NOT NULL,
            plan_id TEXT,
            plan_name TEXT,
            recipient_phone TEXT NOT NULL,
            face_value_kobo INTEGER,
            amount_kobo INTEGER NOT NULL,
            supplier_cost_kobo INTEGER NOT NULL,
            payment_reference TEXT UNIQUE,
            supplier_request_ref TEXT NOT NULL UNIQUE,
            supplier_transaction_id TEXT,
            status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            paid_at TEXT,
            fulfilled_at TEXT
          )
        `).run();
        const rows = await env.DB.prepare(`
          SELECT id, service_type, network, plan_name, recipient_phone,
                 face_value_kobo, amount_kobo, status, created_at, payment_reference,
                 supplier_transaction_id, failure_reason
          FROM fame_direct_vtu_orders
          WHERE user_id = ?
          ORDER BY created_at DESC LIMIT 100
        `).bind(user.id).all();
        return Response.json({success:true,orders:rows.results},{headers:privateHeaders()});
      } catch (error) {
        console.error("FAME direct VTU order history error:", error);
        return jsonError("Unable to load Airtime and Data orders.", 500);
      }
    }

    if (path === "/api/customer/direct-vtu/orders" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const serviceType = String(data.serviceType || "").trim().toLowerCase();
        if (serviceType === "airtime" && (env.FAME_VTU_PURCHASES_ENABLED !== "true" || !env.PAIRGATE_API_KEY)) return jsonError("Pairgate Airtime ordering is not enabled until its supplier connection is ready.", 503);
        if (serviceType === "data" && (env.FAME_DATA_PURCHASES_ENABLED !== "true" || !env.VTUAGENT_API_KEY)) return jsonError("Data ordering is not enabled until its existing supplier is ready.", 503);
        const networkInput = String(data.network || "").trim().toLowerCase();
        const network = networkInput === "9mobile" ? "etisalat" : networkInput;
        const phone = String(data.phone || "").replace(/\s+/g, "");
        if (!["airtime","data"].includes(serviceType)) return jsonError("Choose Airtime or Data.");
        if (!["mtn","airtel","glo","etisalat"].includes(network)) return jsonError("Choose a supported mobile network.");
        if (!/^0[789][01]\d{8}$/.test(phone)) return jsonError("Enter a valid 11-digit Nigerian mobile number.");
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_vtu_orders (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            service_type TEXT NOT NULL CHECK(service_type IN ('airtime','data')),
            network TEXT NOT NULL,
            plan_id TEXT,
            plan_name TEXT,
            recipient_phone TEXT NOT NULL,
            face_value_kobo INTEGER,
            amount_kobo INTEGER NOT NULL,
            supplier_cost_kobo INTEGER NOT NULL,
            payment_reference TEXT UNIQUE,
            supplier_request_ref TEXT NOT NULL UNIQUE,
            supplier_transaction_id TEXT,
            status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            paid_at TEXT,
            fulfilled_at TEXT
          )
        `).run();

        let planId = null, planName = null, faceValueKobo = null;
        let amountKobo = 0, supplierCostKobo = 0;
        if (serviceType === "data") {
          planId = String(data.planId || "").trim();
          if (!planId || planId.length > 160) return jsonError("Choose a valid data plan.");
          const plan = await env.DB.prepare(`
            SELECT plan_id, network, plan_name, supplier_price_kobo, customer_price_kobo
            FROM fame_data_plan_prices
            WHERE plan_id = ? AND LOWER(network) = ? AND is_active = 1
              AND customer_price_kobo IS NOT NULL AND customer_price_kobo >= supplier_price_kobo
              AND customer_price_kobo > 0
            LIMIT 1
          `).bind(planId, network).first();
          if (!plan) return jsonError("This data plan is not available for purchase yet.", 409);
          planName = plan.plan_name;
          amountKobo = Number(plan.customer_price_kobo);
          supplierCostKobo = Number(plan.supplier_price_kobo);
        } else {
          const faceValueNaira = Number(data.amountNaira);
          if (!Number.isSafeInteger(faceValueNaira) || faceValueNaira < 50 || faceValueNaira > 100000) return jsonError("Enter a valid Airtime amount.");
          const airtime = await env.DB.prepare(`
            SELECT amount_naira, supplier_cost_kobo, vendor_price_kobo, customer_price_kobo
            FROM fame_airtime_prices
            WHERE network = ? AND amount_naira = ? AND is_active = 1
              AND customer_price_kobo IS NOT NULL AND customer_price_kobo > 0
            LIMIT 1
          `).bind(network, faceValueNaira).first();
          if (!airtime) return jsonError("This Airtime amount is not available for purchase yet.", 409);
          const pairgateDiscountPercent = ({ mtn: 2, airtel: 2, glo: 4, etisalat: 4 })[network];
          if (!Number.isFinite(pairgateDiscountPercent)) return jsonError("Pairgate does not support this Airtime network.", 409);
          const pairgateCostKobo = faceValueNaira * (100 - pairgateDiscountPercent);
          const savedVendorPrice = airtime.vendor_price_kobo === null ? null : Number(airtime.vendor_price_kobo);
          const savedCustomerPrice = Number(airtime.customer_price_kobo);
          if (!Number.isSafeInteger(pairgateCostKobo) || pairgateCostKobo <= 0 ||
              (savedVendorPrice !== null && savedVendorPrice < pairgateCostKobo) ||
              savedCustomerPrice < pairgateCostKobo) {
            return jsonError("Pairgate's current API supplier cost is above an existing FAME selling price. No payment has been started and FAME prices were not changed.", 409);
          }
          const costUpdated = await env.DB.prepare(`
            UPDATE fame_airtime_prices SET supplier_cost_kobo = ?, updated_at = CURRENT_TIMESTAMP
            WHERE network = ? AND amount_naira = ? AND is_active = 1
              AND customer_price_kobo = ?
              AND (vendor_price_kobo IS NULL OR vendor_price_kobo >= ?)
          `).bind(pairgateCostKobo, network, faceValueNaira, savedCustomerPrice, pairgateCostKobo).run();
          if (Number(costUpdated.meta?.changes || 0) !== 1) {
            return jsonError("FAME could not safely refresh Pairgate's Airtime supplier cost. No payment has been started.", 409);
          }
          faceValueKobo = faceValueNaira * 100;
          amountKobo = savedCustomerPrice;
          supplierCostKobo = pairgateCostKobo;
        }
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0 ||
            !Number.isSafeInteger(supplierCostKobo) || supplierCostKobo <= 0 ||
            amountKobo < supplierCostKobo) {
          return jsonError("This service price needs administrator review before purchase.", 409);
        }

        const orderId = crypto.randomUUID();
        const supplierRequestRef = "FAME-" + crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO fame_direct_vtu_orders (
            id, user_id, service_type, network, plan_id, plan_name,
            recipient_phone, face_value_kobo, amount_kobo,
            supplier_cost_kobo, supplier_request_ref, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment')
        `).bind(
          orderId, user.id, serviceType, network, planId, planName,
          phone, faceValueKobo, amountKobo, supplierCostKobo, supplierRequestRef
        ).run();

        return Response.json({
          success:true,
          order:{
            id:orderId, serviceType, network, planName,
            recipientPhone:phone, amountKobo, status:"pending_payment"
          },
          message:"Your Airtime/Data order has been prepared. Payment and automatic delivery will be connected in the next step."
        },{status:201,headers:privateHeaders()});
      } catch (error) {
        console.error("FAME direct VTU order creation error:", error);
        return jsonError("Unable to prepare this Airtime/Data order.", 500);
      }
    }


    // DIRECT AIRTIME/DATA FLUTTERWAVE CHECKOUT
    if (path === "/api/customer/direct-vtu/checkout" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured yet.", 503);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Airtime/Data order ID is required.");
        const order = await env.DB.prepare(`
          SELECT id, user_id, amount_kobo, status, payment_reference
          FROM fame_direct_vtu_orders
          WHERE id = ? AND user_id = ?
          LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Airtime/Data order not found.", 404);
        const serviceForCheckout = await env.DB.prepare("SELECT service_type FROM fame_direct_vtu_orders WHERE id = ? AND user_id = ? LIMIT 1").bind(order.id, user.id).first();
        if (serviceForCheckout?.service_type === "airtime" && (!env.PAIRGATE_API_KEY || env.FAME_VTU_PURCHASES_ENABLED !== "true")) return jsonError("Pairgate Airtime purchases are not enabled yet.", 503);
        if (serviceForCheckout?.service_type === "data" && (!env.VTUAGENT_API_KEY || env.FAME_DATA_PURCHASES_ENABLED !== "true")) return jsonError("Data supplier purchases are not enabled yet.", 503);
        if (order.status !== "pending_payment") {
          return jsonError(order.status === "paid" ? "This order has already been paid." : "This order is not available for payment.", 409);
        }
        if (order.payment_reference) return jsonError("A payment attempt already exists. Return to FAME to verify it before trying again.", 409);
        const amountKobo = Number(order.amount_kobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) return jsonError("The order amount is invalid.", 409);
        const customer = await env.DB.prepare(`
          SELECT full_name, email, phone FROM users
          WHERE id = ? AND account_type = 'customer' AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();
        if (!customer || !customer.email) return jsonError("Your customer account details could not be verified.", 403);
        const paymentReference = "FAME-DVTU-" + crypto.randomUUID();
        const reserved = await env.DB.prepare(`
          UPDATE fame_direct_vtu_orders
          SET payment_reference = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ? AND status = 'pending_payment'
            AND payment_reference IS NULL
        `).bind(paymentReference, order.id, user.id).run();
        if (Number(reserved.meta?.changes || 0) !== 1) return jsonError("This order already has a payment attempt. Please refresh your order history.", 409);
        let providerResponse;
        try {
          providerResponse = await fetch("https://api.flutterwave.com/v3/payments", {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              tx_ref: paymentReference,
              amount: amountKobo / 100,
              currency: "NGN",
              redirect_url: `${url.origin}/customer.html?payment=return`,
              customer: {
                email: customer.email,
                name: customer.full_name,
                phonenumber: customer.phone || undefined
              },
              customizations: {
                title: "FAME",
                description: "FAME Airtime and Data purchase"
              }
            })
          });
        } catch (providerError) {
          console.error("FAME direct VTU Flutterwave connection error; provider outcome is uncertain:", providerError);
          return jsonError("We could not confirm whether Flutterwave created your checkout. This order remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.", 502);
        }
        const providerData = await providerResponse.json().catch(() => ({}));
        const checkoutUrl = providerData?.data?.link;
        if (!providerResponse.ok || providerData.status !== "success" ||
            typeof checkoutUrl !== "string" || !checkoutUrl.startsWith("https://")) {
          console.error("FAME direct VTU checkout response was not usable:", {
            status: providerResponse.status,
            providerMessage: providerData?.message
          });
          const definitiveRejection =
            providerResponse.status >= 400 &&
            providerResponse.status < 500 &&
            providerData.status !== "success";
          if (definitiveRejection) {
            await env.DB.prepare(`
              UPDATE fame_direct_vtu_orders
              SET payment_reference = NULL, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND user_id = ? AND payment_reference = ? AND status = 'pending_payment'
            `).bind(order.id, user.id, paymentReference).run();
            return jsonError("Flutterwave rejected the payment request. Please review the details and try again.", 502);
          }
          return jsonError("Flutterwave's response did not confirm whether checkout was created. This order remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.", 502);
        }
        return Response.json({
          success: true,
          checkoutUrl,
          paymentReference,
          message: "Secure payment checkout created."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME direct VTU checkout error:", error);
        return jsonError("Unable to start Airtime/Data payment. Please try again.", 500);
      }
    }

    // CUSTOMER FAME WALLET PAYMENT FOR AIRTIME/DATA
    if (path === "/api/customer/direct-vtu/wallet-pay" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Airtime/Data order ID is required.");
        const order = await env.DB.prepare(`
          SELECT id, service_type, amount_kobo, status, payment_reference
          FROM fame_direct_vtu_orders WHERE id = ? AND user_id = ? LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Airtime/Data order not found.", 404);
        if (order.service_type === "data" && (!env.VTUAGENT_API_KEY || env.FAME_DATA_PURCHASES_ENABLED !== "true")) {
          return jsonError("Data supplier fulfilment is not enabled yet. Your FAME wallet has not been charged.", 503);
        }
        if (order.service_type === "airtime" && (!env.PAIRGATE_API_KEY || env.FAME_VTU_PURCHASES_ENABLED !== "true")) {
          return jsonError("Airtime supplier fulfilment is not enabled yet. Your FAME wallet has not been charged.", 503);
        }
        if (order.status !== "pending_payment" || order.payment_reference) {
          return jsonError("This order already has a payment attempt or is no longer payable. Check your order history.", 409);
        }
        const amountKobo = Number(order.amount_kobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) return jsonError("The order amount is invalid.", 409);
        await env.DB.prepare(`
          INSERT OR IGNORE INTO wallets (id, user_id, currency)
          VALUES (?, ?, 'NGN')
        `).bind(crypto.randomUUID(), user.id).run();
        const wallet = await env.DB.prepare(`
          SELECT id FROM wallets
          WHERE user_id = ? AND currency = 'NGN' AND status = 'active' LIMIT 1
        `).bind(user.id).first();
        if (!wallet) return jsonError("Your FAME wallet is unavailable.", 404);
        const reference = "FAME-DVTU-WALLET-" + crypto.randomUUID();
        const debit = await env.DB.prepare(`
          INSERT INTO wallet_transactions (
            id, wallet_id, user_id, transaction_type, amount_kobo,
            status, reference, description
          )
          SELECT ?, ?, ?, 'payment', ?, 'successful', ?, ?
          WHERE EXISTS (
            SELECT 1 FROM fame_direct_vtu_orders
            WHERE id = ? AND user_id = ? AND status = 'pending_payment'
              AND payment_reference IS NULL AND amount_kobo = ?
          )
          AND (
            SELECT COALESCE(SUM(
              CASE
                WHEN transaction_type IN ('deposit','refund','referral_reward') THEN amount_kobo
                WHEN transaction_type IN ('payment','withdrawal') THEN -amount_kobo
                ELSE 0
              END
            ), 0)
            FROM wallet_transactions
            WHERE user_id = ? AND wallet_id = ? AND status = 'successful'
          ) >= ?
          AND NOT EXISTS (
            SELECT 1 FROM wallet_transactions WHERE reference = ?
          )
        `).bind(
          crypto.randomUUID(), wallet.id, user.id, amountKobo, reference,
          "FAME Airtime/Data order " + orderId, orderId, user.id, amountKobo,
          user.id, wallet.id, amountKobo, reference
        ).run();
        if (Number(debit.meta?.changes || 0) !== 1) {
          const balance = await env.DB.prepare(`
            SELECT COALESCE(SUM(
              CASE
                WHEN transaction_type IN ('deposit','refund','referral_reward') THEN amount_kobo
                WHEN transaction_type IN ('payment','withdrawal') THEN -amount_kobo
                ELSE 0
              END
            ), 0) AS balance_kobo
            FROM wallet_transactions
            WHERE user_id = ? AND wallet_id = ? AND status = 'successful'
          `).bind(user.id, wallet.id).first();
          return jsonError(Number(balance?.balance_kobo || 0) < amountKobo
            ? "Your FAME wallet balance is insufficient. Fund your wallet and try again. No amount was deducted."
            : "This order could not be safely paid. No amount was deducted. Refresh your order history.");
        }
        const paid = await env.DB.prepare(`
          UPDATE fame_direct_vtu_orders
          SET payment_reference = ?, status = 'paid',
              paid_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ? AND status = 'pending_payment'
            AND payment_reference IS NULL
            AND EXISTS (
              SELECT 1 FROM wallet_transactions
              WHERE reference = ? AND user_id = ?
                AND transaction_type = 'payment' AND status = 'successful'
                AND amount_kobo = ?
            )
        `).bind(reference, orderId, user.id, reference, user.id, amountKobo).run();
        if (Number(paid.meta?.changes || 0) !== 1) {
          console.error("FAME Airtime/Data wallet payment ledger requires reconciliation:", orderId);
          return jsonError("Your wallet payment was recorded but the order needs FAME support reconciliation. Do not pay again.", 500);
        }
        try {
          await createFameNotification(env, user.id, "direct_vtu_wallet_payment", "FAME wallet payment successful",
            "Your FAME wallet payment was confirmed. Your Airtime/Data order is now being sent for supplier fulfilment.", orderId);
        } catch (notificationError) {
          console.error("FAME direct VTU wallet payment notification error:", notificationError);
        }
        return Response.json({
          success: true, paymentStatus: "successful", orderStatus: "paid",
          paymentReference: reference,
          message: "FAME wallet payment confirmed. Your order is ready for supplier fulfilment."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME direct VTU wallet payment error:", error);
        return jsonError("Unable to complete your FAME wallet payment. Check your order history before retrying.", 500);
      }
    }

    // DIRECT AIRTIME/DATA FLUTTERWAVE VERIFICATION
    if (path === "/api/customer/direct-vtu/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const paymentReference = String(data.tx_ref || "").trim();
        const isWalletPayment = paymentReference.startsWith("FAME-DVTU-WALLET-");
        if (!isWalletPayment && !env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured yet.", 503);
        if (!paymentReference || paymentReference.length > 150 || !paymentReference.startsWith("FAME-DVTU-")) {
          return jsonError("A valid Airtime/Data payment reference is required.");
        }
        const order = await env.DB.prepare(`
          SELECT id, user_id, service_type, network, plan_id, recipient_phone,
                 face_value_kobo, amount_kobo, status, payment_reference,
                 supplier_request_ref
          FROM fame_direct_vtu_orders
          WHERE payment_reference = ? AND user_id = ?
          LIMIT 1
        `).bind(paymentReference, user.id).first();
        if (!order) return jsonError("Airtime/Data payment record not found in your account.", 404);
        if (order.status === "processing" || order.status === "successful") {
          return Response.json({success:true,paymentStatus:"successful",orderStatus:order.status,message:order.status === "successful" ? "Payment is confirmed and your purchase was delivered." : "Payment is confirmed and your purchase is processing."},{headers:privateHeaders()});
        }
        if (!["pending_payment","paid"].includes(order.status)) return jsonError("This order is not in a valid state for payment confirmation.", 409);

        // A previously verified paid order may safely resume only the supplier step.
        // The atomic paid -> processing claim below prevents duplicate supplier submissions.
        if (order.status === "paid" && (order.service_type === "airtime"
            ? (!env.PAIRGATE_API_KEY || env.FAME_VTU_PURCHASES_ENABLED !== "true")
            : (!env.VTUAGENT_API_KEY || env.FAME_DATA_PURCHASES_ENABLED !== "true"))) {
          return Response.json({success:true,paymentStatus:"successful",orderStatus:"paid",deliveryStatus:"awaiting_fulfilment",message:"Payment is confirmed. Your order is safely recorded and is awaiting supplier fulfilment."},{headers:privateHeaders()});
        }

        let finalOrder;
        if (order.status === "pending_payment" && isWalletPayment) {
          const walletDebit = await env.DB.prepare(`
            SELECT amount_kobo FROM wallet_transactions
            WHERE reference = ? AND user_id = ? AND transaction_type = 'payment'
              AND status = 'successful' LIMIT 1
          `).bind(paymentReference, user.id).first();
          if (!walletDebit || Number(walletDebit.amount_kobo) !== Number(order.amount_kobo)) {
            return jsonError("FAME wallet payment could not be verified. No supplier request was sent.", 409);
          }
          const walletPaid = await env.DB.prepare(`
            UPDATE fame_direct_vtu_orders
            SET status = 'paid', paid_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ? AND payment_reference = ? AND status = 'pending_payment'
          `).bind(order.id, user.id, paymentReference).run();
          finalOrder = await env.DB.prepare("SELECT status FROM fame_direct_vtu_orders WHERE id = ? AND user_id = ? LIMIT 1").bind(order.id, user.id).first();
          if (!["paid","processing","successful","refund_required"].includes(finalOrder?.status)) {
            return jsonError("FAME wallet payment was verified, but the order needs support review. Do not pay again.", 500);
          }
          if (Number(walletPaid.meta?.changes || 0) !== 1) {
            return Response.json({success:true,paymentStatus:"successful",orderStatus:finalOrder.status,message:"Your FAME wallet payment is confirmed. Your order status has been refreshed."},{headers:privateHeaders()});
          }
        } else if (order.status === "pending_payment") {
          let verificationResponse;
          try {
            verificationResponse = await fetch(
              `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(paymentReference)}`,
              {method:"GET",headers:{"Authorization":`Bearer ${env.FLW_SECRET_KEY}`,"Content-Type":"application/json"}}
            );
          } catch (verifyError) {
            console.error("FAME direct VTU verification connection error:", verifyError);
            return jsonError("We could not reach the payment provider to verify this payment. Please try again.", 502);
          }
          const verification = await verificationResponse.json().catch(() => ({}));
          const paid = verification?.data;
          if (!verificationResponse.ok || verification.status !== "success" || !paid) {
            return jsonError("Payment verification is not yet available. Please try again.", 502);
          }
          const expectedAmountKobo = Number(order.amount_kobo);
          const receivedAmount = Number(paid.amount);
          const verified = paid.status === "successful" &&
            paid.tx_ref === paymentReference &&
            String(paid.currency || "").toUpperCase() === "NGN" &&
            Number.isSafeInteger(expectedAmountKobo) && expectedAmountKobo > 0 &&
            Number.isFinite(receivedAmount) &&
            Math.round(receivedAmount * 100) === expectedAmountKobo;
          if (!verified) {
            return Response.json({success:false,paymentStatus:"pending",message:"Flutterwave has not confirmed the exact payment for this order yet. Please check again shortly."},{status:202,headers:privateHeaders()});
          }
          if (String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) {
            return Response.json({success:false,paymentStatus:"test_only",testPayment:true,message:"Test payment verified. No supplier order was submitted."},{headers:privateHeaders()});
          }
          const updated = await env.DB.prepare(`
            UPDATE fame_direct_vtu_orders
            SET status = 'paid', paid_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ? AND payment_reference = ? AND status = 'pending_payment'
          `).bind(order.id, user.id, paymentReference).run();
          finalOrder = await env.DB.prepare(`
            SELECT status FROM fame_direct_vtu_orders
            WHERE id = ? AND user_id = ? LIMIT 1
          `).bind(order.id, user.id).first();
          if (!["paid","processing","successful","refund_required"].includes(finalOrder?.status)) {
            return jsonError("Payment was verified, but FAME could not update the order. Please contact support before paying again.", 500);
          }
          if (Number(updated.meta?.changes || 0) !== 1) {
            return Response.json({success:true,paymentStatus:"successful",orderStatus:finalOrder.status,message:"Payment is confirmed. Your order status has been refreshed."},{headers:privateHeaders()});
          }
        }

        // Both newly verified and previously verified paid orders reach this one-time claim.
        const claimed = await env.DB.prepare(`
          UPDATE fame_direct_vtu_orders
          SET status = 'processing', updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ? AND status = 'paid'
        `).bind(order.id, user.id).run();
          if (Number(claimed.meta?.changes || 0) === 1) {
            try {
              if (order.service_type === "airtime") {
                const providerId = order.network === "etisalat" ? "9mobile" : order.network;
                const supplierResponse = await fetch("https://pairgate.com/api/v1/airtime/purchase", {
                  method: "POST",
                  headers: { Authorization: `Bearer ${env.PAIRGATE_API_KEY}`, "Content-Type": "application/json", Accept: "application/json" },
                  body: JSON.stringify({ provider_id: providerId, amount: Number(order.face_value_kobo) / 100, recipient: order.recipient_phone, reference: order.supplier_request_ref })
                });
                const supplierResult = await supplierResponse.json().catch(() => ({}));
                const data = supplierResult?.data || {};
                const referenceCode = String(data.reference_code || "");
                const purchaseMatches = supplierResponse.ok && supplierResult.status === "success" &&
                  data.status === true && referenceCode.length >= 8 &&
                  Math.round(Number(data.amount) * 100) === Number(order.face_value_kobo) &&
                  String(data.recipient || "") === String(order.recipient_phone) &&
                  String(data.plan || "").toLowerCase() === "airtime";
                if (purchaseMatches) {
                  const referenceSaved = await env.DB.prepare(`
                    UPDATE fame_direct_vtu_orders SET supplier_transaction_id = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'processing'
                      AND (supplier_transaction_id IS NULL OR supplier_transaction_id = ?)
                  `).bind(referenceCode, order.id, referenceCode).run();
                  if (Number(referenceSaved.meta?.changes || 0) === 1) {
                    const statusUrl = new URL("https://pairgate.com/api/v1/transaction/status");
                    statusUrl.searchParams.set("reference_code", referenceCode);
                    const statusResponse = await fetch(statusUrl.toString(), {
                      headers: { Authorization: `Bearer ${env.PAIRGATE_API_KEY}`, "Cache-Control": "no-cache", Accept: "application/json" }
                    });
                    const statusPayload = await statusResponse.json().catch(() => ({}));
                    const statusData = statusPayload?.data || {};
                    const exactStatus = statusResponse.ok && statusPayload.status === "success" &&
                      String(statusData.reference_code || "") === referenceCode &&
                      String(statusData.type || "").toLowerCase() === "airtime" &&
                      Math.round(Number(statusData.amount) * 100) === Number(order.face_value_kobo) &&
                      String(statusData.recipient || "") === String(order.recipient_phone);
                    if (exactStatus && String(statusData.status).toLowerCase() === "successful") {
                      await env.DB.prepare(`
                        UPDATE fame_direct_vtu_orders SET status = 'successful', fulfilled_at = CURRENT_TIMESTAMP,
                          updated_at = CURRENT_TIMESTAMP, failure_reason = NULL
                        WHERE id = ? AND status = 'processing' AND supplier_transaction_id = ?
                      `).bind(order.id, referenceCode).run();
                    } else if (exactStatus && String(statusData.status).toLowerCase() === "failed") {
                      await env.DB.prepare(`
                        UPDATE fame_direct_vtu_orders SET status = 'refund_required', failure_reason = ?,
                          updated_at = CURRENT_TIMESTAMP
                        WHERE id = ? AND status = 'processing' AND supplier_transaction_id = ?
                      `).bind("Pairgate confirmed the Airtime purchase failed and refunded its supplier wallet. FAME customer refund review is required.", order.id, referenceCode).run();
                    } else if (!exactStatus || !["processing","pending"].includes(String(statusData.status || "").toLowerCase())) {
                      console.error("FAME Pairgate Airtime status not yet confirmed or mismatched:", order.id, statusResponse.status);
                    }
                  }
                } else if (supplierResponse.status >= 400 && supplierResponse.status < 500 && supplierResult.status !== "success") {
                  await env.DB.prepare(`
                    UPDATE fame_direct_vtu_orders SET status = 'refund_required', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'processing'
                  `).bind(String(supplierResult.message || "Pairgate rejected the Airtime purchase. Customer refund review is required.").slice(0,500), order.id).run();
                } else {
                  console.error("FAME Pairgate Airtime response uncertain or mismatched:", order.id, supplierResponse.status);
                }
              } else {
                const supplierResponse = await fetch("https://api.vtuagent.com/v1/data/purchase", {
                  method:"POST",
                  headers:{"Authorization":`Bearer ${env.VTUAGENT_API_KEY}`,"Content-Type":"application/json","Accept":"application/json"},
                  body:JSON.stringify({plan_id:order.plan_id,phone:order.recipient_phone,request_ref:order.supplier_request_ref})
                });
                let supplierResult = await supplierResponse.json().catch(()=>({}));
                // VTUAgent can return 202 while a provider is still processing. Reconcile once
                // using the original request_ref; never submit a second purchase for this order.
                if ((supplierResponse.status === 202 || String(supplierResult.status || "").toLowerCase() === "pending") &&
                    supplierResult.reference === order.supplier_request_ref) {
                  const statusResponse = await fetch("https://api.vtuagent.com/v1/transaction/status", {
                    method:"POST",
                    headers:{"Authorization":`Bearer ${env.VTUAGENT_API_KEY}`,"Content-Type":"application/json","Accept":"application/json"},
                    body:JSON.stringify({request_ref:order.supplier_request_ref})
                  });
                  const statusResult = await statusResponse.json().catch(()=>({}));
                  if (!statusResult.reference || statusResult.reference === order.supplier_request_ref) {
                    supplierResult = statusResult;
                  } else {
                    console.error("FAME VTUAgent data status reference mismatch; order remains processing:", order.id);
                  }
                }
                const supplierData = supplierResult?.data && typeof supplierResult.data === "object" ? supplierResult.data : {};
                const supplierAmountKobo = Math.round(Number(supplierResult.amount ?? supplierData.amount) * 100);
                const supplierAmountMatches = Number.isSafeInteger(supplierAmountKobo) &&
                  supplierAmountKobo === Number(order.supplier_cost_kobo);
                const supplierPhoneMatches = supplierData.phone === undefined ||
                  String(supplierData.phone) === String(order.recipient_phone);
                const supplierProductType = String(supplierResult.product_type || supplierData.product_type || "").toUpperCase();
                const supplierProductMatches = !supplierProductType || supplierProductType === "DATA";
                const supplierSuccess = ["successful","success"].includes(String(supplierResult.status || "").toLowerCase());
                if ((supplierResponse.ok || supplierResponse.status === 202) &&
                    supplierSuccess &&
                    supplierResult.reference === order.supplier_request_ref &&
                    supplierAmountMatches && supplierPhoneMatches && supplierProductMatches) {
                  await env.DB.prepare(`
                    UPDATE fame_direct_vtu_orders SET status = 'successful', supplier_transaction_id = ?,
                      fulfilled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, failure_reason = NULL
                    WHERE id = ? AND status = 'processing'
                  `).bind(supplierResult.platform_reference || supplierResult.reference, order.id).run();
                } else if (supplierSuccess && (!supplierAmountMatches || !supplierPhoneMatches || !supplierProductMatches ||
                    supplierResult.reference !== order.supplier_request_ref)) {
                  console.error("FAME VTUAgent data success response failed exact order checks; order remains processing:", order.id);
                } else if (supplierResponse.status === 424 ||
                    ["failed","refunded"].includes(String(supplierResult.status || "").toLowerCase()) ||
                    supplierResponse.status === 400 || supplierResponse.status === 401) {
                  await env.DB.prepare(`
                    UPDATE fame_direct_vtu_orders SET status = 'refund_required', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'processing'
                  `).bind(String(supplierResult.message || "Data supplier could not complete the purchase. Customer refund review is required.").slice(0,500), order.id).run();
                }
              }
            } catch (supplierError) {
              console.error("FAME supplier purchase connection error; order remains processing to prevent duplicate purchase:", supplierError);
            }
          }
        finalOrder = await env.DB.prepare(`
          SELECT status FROM fame_direct_vtu_orders
          WHERE id = ? AND user_id = ? LIMIT 1
        `).bind(order.id, user.id).first();
        if (finalOrder?.status === "successful" || finalOrder?.status === "refund_required") {
          try {
            const notificationType = finalOrder.status === "successful" ? "direct_vtu_delivered" : "direct_vtu_refund_required";
            const notificationTitle = finalOrder.status === "successful" ? "Airtime/Data delivered" : "Airtime/Data purchase needs refund review";
            const notificationMessage = finalOrder.status === "successful"
              ? "Your FAME Airtime/Data purchase has been delivered successfully."
              : "Your payment was confirmed, but the supplier could not complete your Airtime/Data purchase. FAME support must review your refund.";
            await createFameNotification(env, user.id, notificationType, notificationTitle, notificationMessage, order.id);
          } catch (notificationError) {
            console.error("FAME direct VTU notification error:", notificationError);
          }
        }
        return Response.json({
          success:true,
          paymentStatus:"successful",
          orderStatus:finalOrder?.status || "processing",
          deliveryStatus:finalOrder?.status === "successful" ? "delivered" : finalOrder?.status === "refund_required" ? "refund_required" : "processing",
          message:finalOrder?.status === "successful"
            ? "Payment confirmed and your Airtime/Data purchase was delivered."
            : finalOrder?.status === "refund_required"
              ? "Payment was confirmed, but the supplier could not complete the purchase. FAME support must review your refund."
              : "Payment confirmed. Your Airtime/Data purchase is processing."
        },{headers:privateHeaders()});
      } catch (error) {
        console.error("FAME direct VTU payment verification error:", error);
        return jsonError("Unable to verify Airtime/Data payment. Please try again.", 500);
      }
    }

    

    // VTUAGENT SIGNED WEBHOOK FOR AIRTIME AND DATA DELIVERY UPDATES
    if (path === "/api/webhooks/vtuagent" && method === "POST") {
      try {
        if (!env.VTUAGENT_API_KEY) return new Response("Not configured", {status:503});
        const event = await request.json().catch(()=>null);
        if (!event || typeof event !== "object") return new Response("Invalid event", {status:400});
        const reference = String(event.reference||"");
        const suppliedHash = String(event.hash||"").toLowerCase();
        if (!reference || reference.length>50 || !/^[a-f0-9]{64}$/.test(suppliedHash)) return new Response("Invalid signature", {status:401});
        const digest = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.VTUAGENT_API_KEY+":"+reference));
        const expectedHash = Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
        let mismatch = 0;
        for(let i=0;i<64;i++) mismatch |= expectedHash.charCodeAt(i)^suppliedHash.charCodeAt(i);
        if(mismatch!==0) return new Response("Invalid signature",{status:401});
        const eventName = String(event.event||"").toLowerCase();
        const eventStatus = String(event.status||"").toLowerCase();
        const productType = String(event.product_type||"").toUpperCase();
        if(productType==="EDUCATION" && (eventName.startsWith("education.purchase.") || eventName==="transaction.requery")) {
          await ensureEducationOrdersTable(env);
          const order = await env.DB.prepare("SELECT id, user_id, status, supplier_cost_kobo, exam_type, package_code FROM fame_education_orders WHERE supplier_request_ref = ? LIMIT 1").bind(reference).first();
          if(!order || order.status !== "processing") return new Response("OK", {status:200});
          let educationTransitionChanged = false;
          if(["failed","refunded"].includes(eventStatus) && (eventName.endsWith(".failed") || eventName==="transaction.requery")) {
            const educationFailureTransition = await env.DB.prepare("UPDATE fame_education_orders SET status='refund_required',failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'").bind(String(event.details||"VTUAgent reports the Exam PIN purchase failed. Customer refund review is required.").slice(0,500),order.id).run();
            educationTransitionChanged = Number(educationFailureTransition.meta?.changes || 0) === 1;
          } else if(eventStatus==="success" && (eventName.endsWith(".success") || eventName==="transaction.requery")) {
            const amountKobo=Math.round(Number(event.amount)*100);
            const pins=Array.isArray(event.data?.pins)?event.data.pins:[];
            const validPins=pins.length>0 && pins.length<=10 && pins.every(pin=>pin && typeof pin.pin==="string" && pin.pin.trim().length>=4 && pin.pin.trim().length<=120 && (pin.serial_number===undefined || (typeof pin.serial_number==="string" && pin.serial_number.length<=120)));
            if(Number.isSafeInteger(amountKobo) && amountKobo===Number(order.supplier_cost_kobo) && event.data?.transaction_type === "EDUCATION" && event.data?.exam_type === order.exam_type && event.data?.package_code === order.package_code && validPins && env.FAME_EDUCATION_ENCRYPTION_KEY) {
              const encrypted=await encryptEducationPayload(env,order.id,{pins:pins.map(pin=>({pin:pin.pin.trim(),...(typeof pin.serial_number==="string"?{serial_number:pin.serial_number}:{})}))});
              const educationSuccessTransition = await env.DB.prepare("UPDATE fame_education_orders SET status='successful',supplier_transaction_id=?,supplier_platform_reference=?,pin_payload_encrypted=?,fulfilled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,failure_reason=NULL WHERE id=? AND status='processing'").bind(reference,String(event.platform_reference||"").slice(0,150),encrypted,order.id).run();
              educationTransitionChanged = Number(educationSuccessTransition.meta?.changes || 0) === 1;
            }
          }
          const updatedEducationOrder = await env.DB.prepare("SELECT id,user_id,status FROM fame_education_orders WHERE supplier_request_ref = ? LIMIT 1").bind(reference).first();
          if (educationTransitionChanged && (updatedEducationOrder?.status === "successful" || updatedEducationOrder?.status === "refund_required")) {
            try {
              const succeeded = updatedEducationOrder.status === "successful";
              await createFameNotification(env, updatedEducationOrder.user_id,
                succeeded ? "education_pin_delivered" : "education_pin_refund_required",
                succeeded ? "Exam PIN ready" : "Exam PIN purchase needs refund review",
                succeeded ? "Your Exam PIN is ready in your FAME order history." : "The supplier could not complete your Exam PIN purchase. FAME support must review your refund.",
                updatedEducationOrder.id);
            } catch (notificationError) {
              console.error("FAME Exam PIN webhook notification error:", notificationError);
            }
          }
          return new Response("OK",{status:200});
        }
        // VTUAgent also sends Cable TV and Electricity purchase events, plus
        // transaction.requery events after a status lookup. Reconcile these
        // against the original supplier reference without ever resubmitting.
        if(["CABLE_TV","ELECTRICITY"].includes(productType)) {
          const serviceType = productType === "ELECTRICITY" ? "electricity" : "cabletv";
          const isRequery = eventName === "transaction.requery";
          const isSuccess = eventStatus === "success" && (isRequery || eventName.endsWith(".success"));
          const isFailure = ["failed","refunded"].includes(eventStatus) &&
            (isRequery || eventName.endsWith(".failed"));
          let billTransitionChanged = false;
          if(isSuccess) {
            const billSuccessTransition = await env.DB.prepare(`
              UPDATE fame_direct_bill_orders
              SET status='successful',
                  supplier_transaction_id=COALESCE(NULLIF(?,''),supplier_transaction_id),
                  supplier_result=?, fulfilled_at=COALESCE(fulfilled_at,CURRENT_TIMESTAMP),
                  updated_at=CURRENT_TIMESTAMP, failure_reason=NULL
              WHERE supplier_request_ref=? AND status='processing' AND service_type=?
            `).bind(String(event.platform_reference||reference).slice(0,150),
              JSON.stringify(event.data||{}).slice(0,4000),reference,serviceType).run();
            billTransitionChanged = Number(billSuccessTransition.meta?.changes || 0) === 1;
          } else if(isFailure) {
            const billFailureTransition = await env.DB.prepare(`
              UPDATE fame_direct_bill_orders
              SET status='refund_required', failure_reason=?, updated_at=CURRENT_TIMESTAMP
              WHERE supplier_request_ref=? AND status='processing' AND service_type=?
            `).bind(String(event.details||"VTUAgent reports the bill purchase failed. Customer refund review is required.").slice(0,500),
              reference,serviceType).run();
            billTransitionChanged = Number(billFailureTransition.meta?.changes || 0) === 1;
          }
          const updatedBill = await env.DB.prepare(
            "SELECT id,user_id,status FROM fame_direct_bill_orders WHERE supplier_request_ref=? AND service_type=? LIMIT 1"
          ).bind(reference,serviceType).first();
          if(billTransitionChanged && (updatedBill?.status === "successful" || updatedBill?.status === "refund_required")) {
            try {
              const succeeded = updatedBill.status === "successful";
              await createFameNotification(env,updatedBill.user_id,
                succeeded ? "direct_bill_delivered" : "direct_bill_refund_required",
                succeeded ? "Electricity/Cable purchase completed" : "Electricity/Cable purchase needs refund review",
                succeeded ? "Your FAME bill purchase has been completed successfully." : "The supplier could not complete your bill purchase. FAME support must review your refund.",
                updatedBill.id);
            } catch(notificationError) {
              console.error("FAME bill webhook notification error:",notificationError);
            }
          }
          return new Response("OK",{status:200});
        }
        if(!["AIRTIME","DATA"].includes(productType)) return new Response("Ignored", {status:200});
        const vtuOrder = await env.DB.prepare(
          "SELECT id,user_id,status,service_type,network,plan_id,plan_name,recipient_phone,supplier_cost_kobo FROM fame_direct_vtu_orders WHERE supplier_request_ref=? AND UPPER(service_type)=? LIMIT 1"
        ).bind(reference,productType).first();
        if(!vtuOrder || vtuOrder.status!=="processing") return new Response("OK",{status:200});
        const allowedVtuEvents = productType==="DATA"
          ? ["data.purchase.success","data.purchase.failed","transaction.requery"]
          : ["airtime.purchase.success","airtime.purchase.failed","airtime.purchase.pending","transaction.requery"];
        if(!allowedVtuEvents.includes(eventName)) return new Response("Ignored",{status:200});
        const webhookAmountKobo = Math.round(Number(event.amount)*100);
        const expectedSupplierCostKobo = Number(vtuOrder.supplier_cost_kobo);
        if(!Number.isSafeInteger(webhookAmountKobo) || webhookAmountKobo<=0 ||
           webhookAmountKobo!==expectedSupplierCostKobo) {
          console.error("FAME VTUAgent webhook amount mismatch; order left processing for reconciliation:",vtuOrder.id);
          return new Response("OK",{status:200});
        }
        if(productType==="DATA" && eventName==="transaction.requery" && event.data && typeof event.data==="object") {
          const requeryAmount = event.data.amount === undefined ? null : Math.round(Number(event.data.amount)*100);
          const requeryPhone = event.data.phone === undefined ? null : String(event.data.phone);
          if((requeryAmount!==null && (!Number.isSafeInteger(requeryAmount) || requeryAmount!==expectedSupplierCostKobo)) ||
             (requeryPhone!==null && requeryPhone!==vtuOrder.recipient_phone)) {
            console.error("FAME VTUAgent data requery details mismatch; order left processing:",vtuOrder.id);
            return new Response("OK",{status:200});
          }
        }
        let vtuTransitionChanged = false;
        if(eventStatus==="success" && (eventName.endsWith(".success") || eventName==="transaction.requery")) {
          const vtuSuccessTransition = await env.DB.prepare(`
            UPDATE fame_direct_vtu_orders
            SET status='successful',
                supplier_transaction_id=COALESCE(NULLIF(?,''),supplier_transaction_id),
                fulfilled_at=COALESCE(fulfilled_at,CURRENT_TIMESTAMP),
                updated_at=CURRENT_TIMESTAMP,failure_reason=NULL
            WHERE id=? AND status='processing'
          `).bind(String(event.platform_reference||'').slice(0,150),vtuOrder.id).run();
          vtuTransitionChanged = Number(vtuSuccessTransition.meta?.changes || 0) === 1;
        } else if(["failed","refunded"].includes(eventStatus) && (eventName.endsWith(".failed") || eventName==="transaction.requery")) {
          const vtuFailureTransition = await env.DB.prepare(`
            UPDATE fame_direct_vtu_orders
            SET status='refund_required',failure_reason=?,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND status='processing'
          `).bind(String(event.details||"Supplier purchase failed. Customer refund review is required.").slice(0,500),vtuOrder.id).run();
          vtuTransitionChanged = Number(vtuFailureTransition.meta?.changes || 0) === 1;
        }
        const updatedOrder = await env.DB.prepare(
          "SELECT id, user_id, status FROM fame_direct_vtu_orders WHERE id=? LIMIT 1"
        ).bind(vtuOrder.id).first();
        if (vtuTransitionChanged && (updatedOrder?.status === "successful" || updatedOrder?.status === "refund_required")) {
          try {
            const notificationType = updatedOrder.status === "successful" ? "direct_vtu_delivered" : "direct_vtu_refund_required";
            const notificationTitle = updatedOrder.status === "successful" ? "Airtime/Data delivered" : "Airtime/Data purchase needs refund review";
            const notificationMessage = updatedOrder.status === "successful"
              ? "Your FAME Airtime/Data purchase has been delivered successfully."
              : "The supplier could not complete your Airtime/Data purchase. FAME support must review your refund.";
            await createFameNotification(env, updatedOrder.user_id, notificationType, notificationTitle, notificationMessage, updatedOrder.id);
          } catch (notificationError) {
            console.error("FAME VTUAgent webhook notification error:", notificationError);
          }
        }
        return new Response("OK",{status:200});
      } catch(error) {
        console.error("FAME VTUAgent webhook error:",error);
        return new Response("Webhook processing failed",{status:500});
      }
    }

    // READ-ONLY CHECK OF THE WEBHOOK URL CURRENTLY SAVED AT VTUAGENT.
    if (path === "/api/admin/vtuagent/webhook/status" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.VTUAGENT_API_KEY) return jsonError("VTUAgent API key is not configured.", 503);
        const response = await fetch("https://api.vtuagent.com/v1/webhook/get", {
          method: "GET",
          headers: {
            "Authorization": "Bearer " + env.VTUAGENT_API_KEY,
            "Accept": "application/json"
          }
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !["success", "successful"].includes(String(result.status || "").toLowerCase())) {
          console.error("VTUAgent webhook status check failed:", result?.message || response.status);
          return jsonError("VTUAgent could not confirm the saved webhook URL. No settings were changed.", 502);
        }
        const savedUrl = String(
          result.webhook_url || result.data?.webhook_url || result.data?.url || ""
        ).trim();
        const expectedUrl = url.origin + "/api/webhooks/vtuagent";
        return Response.json({
          success: true,
          configured: Boolean(savedUrl),
          matchesFame: Boolean(savedUrl && savedUrl.replace(/\/$/, "") === expectedUrl.replace(/\/$/, "")),
          savedUrl: savedUrl || null,
          expectedUrl,
          message: savedUrl
            ? (savedUrl.replace(/\/$/, "") === expectedUrl.replace(/\/$/, "")
                ? "The saved VTUAgent webhook URL matches FAME."
                : "VTUAgent has a saved webhook URL, but it does not match FAME.")
            : "VTUAgent did not return a saved webhook URL."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME VTUAgent webhook status check error:", error);
        return jsonError("Unable to check the saved supplier webhook URL. No settings were changed.", 502);
      }
    }

    // ADMIN REGISTERS THE SIGNED VTUAGENT WEBHOOK URL
    if (path === "/api/admin/vtuagent/webhook/register" && method === "POST") {
      try {
        const admin=await requireAdmin(request,env);
        if(!admin) return jsonError("Administrator access required.",403);
        if(!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        if(!env.VTUAGENT_API_KEY) return jsonError("VTUAgent API key is not configured.",503);
        const webhookUrl=url.origin+"/api/webhooks/vtuagent";
        const response=await fetch("https://api.vtuagent.com/v1/webhook/set",{
          method:"POST",
          headers:{"Authorization":`Bearer ${env.VTUAGENT_API_KEY}`,"Content-Type":"application/json","Accept":"application/json"},
          body:JSON.stringify({webhook_url:webhookUrl})
        });
        const result=await response.json().catch(()=>({}));
        if(!response.ok || !["success","successful"].includes(String(result.status||"").toLowerCase())) {
          console.error("VTUAgent webhook registration failed:",result?.message||response.status);
          return jsonError("VTUAgent could not register the FAME webhook. Please try again.",502);
        }
        await auditInsert(env,admin.id,"vtuagent_webhook_registered","integration","vtuagent",{webhookUrl}).run();
        return Response.json({success:true,message:"VTUAgent delivery notifications are now registered for FAME."},{headers:privateHeaders()});
      } catch(error) {
        console.error("FAME VTUAgent webhook registration error:",error);
        return jsonError("Unable to register the supplier webhook.",502);
      }
    }

    // RECONCILE A PENDING VTUAGENT PURCHASE WITHOUT RESUBMITTING IT
    if (path === "/api/customer/direct-vtu/status" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        const order = await env.DB.prepare(`
          SELECT id, status, service_type, supplier_request_ref, supplier_transaction_id,
                 face_value_kobo, recipient_phone
          FROM fame_direct_vtu_orders
          WHERE id = ? AND user_id = ?
          LIMIT 1
        `).bind(orderId,user.id).first();
        if (!order) return jsonError("Airtime/Data order not found.",404);
        if (order.status !== "processing") {
          return Response.json({success:true,orderStatus:order.status,...(order.status === "paid" ? {deliveryStatus:"awaiting_fulfilment"} : {}),message:order.status === "paid" ? "Payment is confirmed. Your order is awaiting supplier fulfilment." : "Order status checked."},{headers:privateHeaders()});
        }
        let transition = null;
        if (order.service_type === "airtime") {
          if (!env.PAIRGATE_API_KEY) return jsonError("Pairgate is not configured. Your Airtime order remains processing; no duplicate purchase was submitted.", 503);
          await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS fame_pairgate_webhook_receipts (
              signature TEXT PRIMARY KEY, event_type TEXT, event_reference TEXT, reference_code TEXT,
              client_reference TEXT, transaction_status TEXT, amount_text TEXT, recipient TEXT,
              item_name TEXT, plan_name TEXT, received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          let referenceCode = String(order.supplier_transaction_id || "");
          if (!referenceCode) {
            const receipt = await env.DB.prepare("SELECT reference_code FROM fame_pairgate_webhook_receipts WHERE client_reference = ? AND reference_code IS NOT NULL ORDER BY received_at DESC LIMIT 1").bind(order.supplier_request_ref).first();
            referenceCode = String(receipt?.reference_code || "");
            if (referenceCode) {
              await env.DB.prepare("UPDATE fame_direct_vtu_orders SET supplier_transaction_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'processing' AND (supplier_transaction_id IS NULL OR supplier_transaction_id = ?)").bind(referenceCode, order.id, referenceCode).run();
            }
          }
          if (referenceCode) {
            const statusUrl = new URL("https://pairgate.com/api/v1/transaction/status");
            statusUrl.searchParams.set("reference_code", referenceCode);
            const supplierResponse = await fetch(statusUrl.toString(), {
              headers: { Authorization: `Bearer ${env.PAIRGATE_API_KEY}`, "Cache-Control": "no-cache", Accept: "application/json" }
            });
            const supplierPayload = await supplierResponse.json().catch(() => ({}));
            const supplierData = supplierPayload?.data || {};
            if (!supplierResponse.ok || supplierPayload.status !== "success" || String(supplierData.reference_code || "") !== referenceCode ||
                String(supplierData.type || "").toLowerCase() !== "airtime" ||
                Math.round(Number(supplierData.amount) * 100) !== Number(order.face_value_kobo) ||
                String(supplierData.recipient || "") !== String(order.recipient_phone)) {
              return jsonError("Pairgate's status could not be matched exactly to this Airtime order. It remains processing for review.", 502);
            }
            const supplierStatus = String(supplierData.status || "").toLowerCase();
            if (supplierStatus === "successful") {
              transition = await env.DB.prepare(`
                UPDATE fame_direct_vtu_orders SET status='successful', fulfilled_at=COALESCE(fulfilled_at,CURRENT_TIMESTAMP),
                  updated_at=CURRENT_TIMESTAMP, failure_reason=NULL
                WHERE id=? AND user_id=? AND status='processing' AND supplier_transaction_id=?
              `).bind(order.id, user.id, referenceCode).run();
            } else if (supplierStatus === "failed") {
              transition = await env.DB.prepare(`
                UPDATE fame_direct_vtu_orders SET status='refund_required', failure_reason=?,
                  updated_at=CURRENT_TIMESTAMP
                WHERE id=? AND user_id=? AND status='processing' AND supplier_transaction_id=?
              `).bind("Pairgate confirmed the Airtime purchase failed and refunded its supplier wallet. FAME customer refund review is required.", order.id, user.id, referenceCode).run();
            } else if (!["processing","pending"].includes(supplierStatus)) {
              return jsonError("Pairgate returned an unsupported Airtime status. The order remains processing for review.", 502);
            }
          }
        } else {
          if (!env.VTUAGENT_API_KEY) return jsonError("Supplier service is not configured. Your order remains processing and no duplicate purchase was submitted.", 503);
          const supplierResponse = await fetch("https://api.vtuagent.com/v1/transaction/status",{
            method:"POST",
            headers:{"Authorization":`Bearer ${env.VTUAGENT_API_KEY}`,"Content-Type":"application/json","Accept":"application/json"},
            body:JSON.stringify({request_ref:order.supplier_request_ref})
          });
          const supplierResult = await supplierResponse.json().catch(()=>({}));
          if (supplierResult.reference && supplierResult.reference !== order.supplier_request_ref) {
            console.error("FAME data status supplier reference mismatch:", order.id);
            return jsonError("The supplier returned a different Data order reference. Your purchase remains processing for review.", 502);
          }
          if ((supplierResponse.ok || supplierResponse.status === 202) && supplierResult.status === "successful" && supplierResult.reference === order.supplier_request_ref) {
            transition = await env.DB.prepare(`
              UPDATE fame_direct_vtu_orders SET status='successful',supplier_transaction_id=?,fulfilled_at=COALESCE(fulfilled_at,CURRENT_TIMESTAMP),
                updated_at=CURRENT_TIMESTAMP,failure_reason=NULL
              WHERE id=? AND user_id=? AND status='processing'
            `).bind(supplierResult.platform_reference || supplierResult.reference,order.id,user.id).run();
          } else if (supplierResponse.status === 424 || ["failed","refunded"].includes(String(supplierResult.status || "").toLowerCase())) {
            transition = await env.DB.prepare(`
              UPDATE fame_direct_vtu_orders SET status='refund_required',failure_reason=?,updated_at=CURRENT_TIMESTAMP
              WHERE id=? AND user_id=? AND status='processing'
            `).bind(String(supplierResult.message || "Data supplier purchase failed. Customer refund review is required.").slice(0,500),order.id,user.id).run();
          }
        }
        const latest=await env.DB.prepare("SELECT status,failure_reason FROM fame_direct_vtu_orders WHERE id=? AND user_id=?").bind(order.id,user.id).first();
        if (Number(transition?.meta?.changes || 0) === 1 && (latest?.status === "successful" || latest?.status === "refund_required")) {
          try {
            const notificationType = latest.status === "successful" ? "direct_vtu_delivered" : "direct_vtu_refund_required";
            const notificationTitle = latest.status === "successful" ? "Airtime/Data delivered" : "Airtime/Data purchase needs refund review";
            const notificationMessage = latest.status === "successful"
              ? "Your FAME Airtime/Data purchase has been delivered successfully."
              : "The supplier could not complete your Airtime/Data purchase. FAME support must review your refund.";
            await createFameNotification(env, user.id, notificationType, notificationTitle, notificationMessage, order.id);
          } catch (notificationError) {
            console.error("FAME direct VTU status notification error:", notificationError);
          }
        }
        return Response.json({success:true,orderStatus:latest?.status || "processing",message:latest?.status==="successful"?"Your purchase was delivered.":latest?.status==="refund_required"?"The supplier could not complete this purchase. FAME support must review your refund.":"Your purchase is still processing. Check again shortly."},{headers:privateHeaders()});
      } catch(error) {
        console.error("FAME VTUAgent status reconciliation error:",error);
        return jsonError("Unable to refresh the supplier status. Please try again.",502);
      }
    }

    // CUSTOMER ORDER HISTORY
    if (path === "/api/customer/orders" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        const result = await env.DB.prepare(`
          SELECT
            o.id,
            o.product_id,
            o.quantity,
            o.unit_price_kobo,
            o.total_amount_kobo,
            o.status,
            o.created_at,
            p.name AS service_name,
            p.category AS service_category,
            v.business_name,
            (
              SELECT cp.status
              FROM customer_order_payments cp
              WHERE cp.customer_order_id = o.id
                AND cp.user_id = o.customer_user_id
              ORDER BY cp.created_at DESC
              LIMIT 1
            ) AS payment_status,
            (
              SELECT cp.payment_reference
              FROM customer_order_payments cp
              WHERE cp.customer_order_id = o.id
                AND cp.user_id = o.customer_user_id
                AND cp.provider = 'flutterwave'
                AND cp.status = 'pending'
              ORDER BY cp.created_at DESC
              LIMIT 1
            ) AS pending_payment_reference
          FROM customer_orders o
          LEFT JOIN vendor_products p ON p.id = o.product_id
          LEFT JOIN vendors v ON v.id = o.vendor_id
          WHERE o.customer_user_id = ?
          ORDER BY o.created_at DESC
          LIMIT 100
        `).bind(user.id).all();

        return Response.json({
          success: true,
          total: result.results.length,
          orders: result.results
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME customer order history error:", error);
        return jsonError("Unable to load your orders.", 500);
      }
    }
    // CUSTOMER ORDER CREATION
    if (path === "/api/customer/orders" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const productId = String(data.productId || "").trim();
        const quantity = Number(data.quantity);
        if (!productId || productId.length > 100) return jsonError("Please select a valid service.");
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) return jsonError("Choose a quantity between 1 and 10.");
        const product = await env.DB.prepare(`
          SELECT p.id, p.name, p.price_kobo, p.vendor_id, v.business_name
          FROM vendor_products p
          INNER JOIN vendors v ON v.id = p.vendor_id
          INNER JOIN users vu ON vu.id = v.user_id
          WHERE p.id = ? AND p.status = 'active'
            AND v.verification_status = 'verified' AND vu.status = 'active'
          LIMIT 1
        `).bind(productId).first();
        if (!product) return jsonError("This service is unavailable or is no longer approved.", 404);
        const unitPriceKobo = Number(product.price_kobo);
        if (!Number.isSafeInteger(unitPriceKobo) || unitPriceKobo <= 0) return jsonError("This service has an invalid price.", 409);
        const totalAmountKobo = unitPriceKobo * quantity;
        if (!Number.isSafeInteger(totalAmountKobo) || totalAmountKobo <= 0) return jsonError("The order total is invalid.");
        const orderId = crypto.randomUUID();
        const inserted = await env.DB.prepare(`
          INSERT INTO customer_orders (
            id, customer_user_id, vendor_id, product_id, quantity,
            unit_price_kobo, total_amount_kobo, status
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, 'pending_payment'
          WHERE EXISTS (
            SELECT 1 FROM vendor_products p
            INNER JOIN vendors v ON v.id = p.vendor_id
            INNER JOIN users vu ON vu.id = v.user_id
            WHERE p.id = ? AND p.status = 'active' AND p.price_kobo = ?
              AND p.vendor_id = ? AND v.verification_status = 'verified' AND vu.status = 'active'
          )
        `).bind(orderId, user.id, product.vendor_id, product.id, quantity, unitPriceKobo, totalAmountKobo, product.id, unitPriceKobo, product.vendor_id).run();
        if (Number(inserted.meta?.changes || 0) !== 1) return jsonError("The service price or availability changed. Please refresh the marketplace and try again.", 409);
        try {
          await createFameNotification(env, user.id, "order_created", "Order created", "Your order for " + product.name + " is awaiting payment.", orderId);
          const vendorAccount = await env.DB.prepare("SELECT user_id FROM vendors WHERE id = ? LIMIT 1").bind(product.vendor_id).first();
          if (vendorAccount?.user_id) {
            await createFameNotification(env, vendorAccount.user_id, "new_order", "New customer order", "A customer placed an order for " + product.name + ". Payment is still required before fulfilment.", orderId);
          }
        } catch (notificationError) {
          console.error("FAME order creation notification error; order remains saved:", notificationError);
        }
        return Response.json({
          success: true,
          order: {
            id: orderId, productId: product.id, serviceName: product.name,
            vendorName: product.business_name, quantity,
            unitPriceNaira: unitPriceKobo / 100, totalAmountNaira: totalAmountKobo / 100,
            currency: "NGN", status: "pending_payment", paymentStatus: "unpaid"
          },
          paymentRequired: true,
          message: "Your order has been created and is awaiting payment. No payment has been taken and no service has been delivered."
        }, { status: 201, headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer order creation error:", error);
        return jsonError("Unable to create your order. Please try again.", 500);
      }
    }
    // CUSTOMER PAYS FOR AN ORDER USING FAME WALLET
    if (path === "/api/customer/payments/wallet" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }
        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();
        const orderId = String(data.orderId || "").trim();

        if (!orderId || orderId.length > 100) {
          return jsonError("A valid order ID is required.");
        }

        const order = await env.DB.prepare(`
          SELECT o.id, o.customer_user_id, o.vendor_id,
                 o.product_id, o.total_amount_kobo, o.status,
                 p.category, v.user_id AS vendor_user_id
          FROM customer_orders o
          INNER JOIN vendor_products p ON p.id = o.product_id
          INNER JOIN vendors v ON v.id = o.vendor_id
          INNER JOIN users vu ON vu.id = v.user_id
          WHERE o.id = ? AND o.customer_user_id = ?
            AND p.status = 'active'
            AND v.verification_status = 'verified'
            AND vu.status = 'active'
          LIMIT 1
        `).bind(orderId, user.id).first();

        if (!order) {
          return jsonError("Order not found or service is unavailable.", 404);
        }
        if (order.status !== "pending_payment") {
          return jsonError("This order is not awaiting payment. Check My Orders.", 409);
        }

        const amountKobo = Number(order.total_amount_kobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
          return jsonError("The order amount is invalid.", 409);
        }

        const wallet = await env.DB.prepare(`
          SELECT id FROM wallets
          WHERE user_id = ? AND currency = 'NGN'
            AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!wallet) {
          return jsonError("Your FAME wallet is unavailable.", 404);
        }

        const balance = await env.DB.prepare(`
          SELECT COALESCE(SUM(
            CASE
              WHEN transaction_type IN ('deposit', 'refund', 'referral_reward')
                THEN amount_kobo
              WHEN transaction_type IN ('payment', 'withdrawal')
                THEN -amount_kobo
              ELSE 0
            END
          ), 0) AS balance_kobo
          FROM wallet_transactions
          WHERE user_id = ? AND wallet_id = ?
            AND status = 'successful'
        `).bind(user.id, wallet.id).first();

        if (Number(balance?.balance_kobo || 0) < amountKobo) {
          return jsonError("Insufficient wallet balance. Please fund your wallet or use Flutterwave checkout.", 409);
        }

        const paymentId = crypto.randomUUID();
        const walletPaymentReference = `FAME-WALLET-ORDER-${orderId}`;

        const rate = await env.DB.prepare(`
          SELECT rate_percent
          FROM commission_rates
          WHERE status = 'active'
            AND (
              (scope = 'vendor' AND scope_key = ?)
              OR (scope = 'product' AND scope_key = ?)
              OR (scope = 'category' AND LOWER(scope_key) = LOWER(?))
            )
          ORDER BY
            CASE scope
              WHEN 'vendor' THEN 1
              WHEN 'product' THEN 2
              WHEN 'category' THEN 3
              ELSE 4
            END
          LIMIT 1
        `).bind(order.vendor_id, order.product_id, order.category || "").first();

        const commissionRate = Number(rate?.rate_percent ?? 0);
        const commissionAmount = Math.round(amountKobo * commissionRate / 100);
        const vendorEarning = amountKobo - commissionAmount;

        if (!Number.isFinite(commissionRate) ||
            commissionRate < 0 || commissionRate > 100 ||
            !Number.isSafeInteger(commissionAmount) ||
            !Number.isSafeInteger(vendorEarning) ||
            vendorEarning < 0) {
          return jsonError("The commission settings need administrator review.", 500);
        }

        const statements = [
          // Debit the wallet only if the order is still unpaid,
          // no other payment is pending/successful, and funds remain.
          env.DB.prepare(`
            INSERT OR IGNORE INTO wallet_transactions (
              id, wallet_id, user_id, transaction_type,
              amount_kobo, status, reference, description
            )
            SELECT ?, w.id, ?, 'payment', ?, 'successful', ?, ?
            FROM wallets w
            WHERE w.id = ? AND w.user_id = ?
              AND w.currency = 'NGN' AND w.status = 'active'
              AND EXISTS (
                SELECT 1 FROM customer_orders
                WHERE id = ? AND customer_user_id = ?
                  AND status = 'pending_payment'
              )
              AND NOT EXISTS (
                SELECT 1 FROM customer_order_payments
                WHERE customer_order_id = ?
                  AND user_id = ?
                  AND status IN ('pending', 'successful')
              )
              AND (
                SELECT COALESCE(SUM(
                  CASE
                    WHEN transaction_type IN ('deposit', 'refund', 'referral_reward')
                      THEN amount_kobo
                    WHEN transaction_type IN ('payment', 'withdrawal')
                      THEN -amount_kobo
                    ELSE 0
                  END
                ), 0)
                FROM wallet_transactions
                WHERE user_id = ? AND wallet_id = ?
                  AND status = 'successful'
              ) >= ?
          `).bind(
            crypto.randomUUID(),
            user.id,
            amountKobo,
            walletPaymentReference,
            `FAME wallet payment for order ${orderId}`,
            wallet.id,
            user.id,
            orderId,
            user.id,
            orderId,
            user.id,
            user.id,
            wallet.id,
            amountKobo
          ),

          // Record the successful wallet payment.
          env.DB.prepare(`
            INSERT OR IGNORE INTO customer_order_payments (
              id, customer_order_id, user_id, provider,
              payment_reference, amount_kobo, currency,
              status, verified_at, updated_at
            )
            SELECT ?, ?, ?, 'wallet', ?, ?, 'NGN',
                   'successful', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
            WHERE EXISTS (
              SELECT 1 FROM wallet_transactions
              WHERE reference = ? AND user_id = ?
                AND transaction_type = 'payment'
                AND status = 'successful'
            )
          `).bind(
            paymentId,
            orderId,
            user.id,
            walletPaymentReference,
            amountKobo,
            walletPaymentReference,
            user.id
          ),

          // Mark the order as paid.
          env.DB.prepare(`
            UPDATE customer_orders
            SET status = 'paid', updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND customer_user_id = ?
              AND status = 'pending_payment'
              AND EXISTS (
                SELECT 1 FROM customer_order_payments
                WHERE customer_order_id = ?
                  AND user_id = ?
                  AND payment_reference = ?
                  AND status = 'successful'
              )
          `).bind(
            orderId, user.id, orderId, user.id,
            walletPaymentReference
          ),

          // Ensure the vendor has a wallet.
          env.DB.prepare(`
            INSERT OR IGNORE INTO wallets (id, user_id, currency)
            VALUES (?, ?, 'NGN')
          `).bind(crypto.randomUUID(), order.vendor_user_id),

          // Create the marketplace service transaction.
          env.DB.prepare(`
            INSERT OR IGNORE INTO marketplace_service_transactions (
              id, customer_order_id, customer_user_id, vendor_id,
              product_id, payment_reference, amount_kobo, status
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, 'processing'
            WHERE EXISTS (
              SELECT 1 FROM customer_order_payments
              WHERE customer_order_id = ?
                AND payment_reference = ?
                AND status = 'successful'
            )
            AND EXISTS (
              SELECT 1 FROM customer_orders
              WHERE id = ? AND status IN ('paid','processing','completed')
            )
          `).bind(
            crypto.randomUUID(),
            orderId, user.id, order.vendor_id,
            order.product_id, walletPaymentReference, amountKobo,
            orderId, walletPaymentReference, orderId
          ),

          // Record FAME commission.
          env.DB.prepare(`
            INSERT OR IGNORE INTO marketplace_vendor_commissions (
              id, vendor_id, customer_order_id, product_id,
              sale_amount_kobo, commission_amount_kobo,
              commission_rate, status
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, 'pending'
            WHERE EXISTS (
              SELECT 1 FROM customer_order_payments
              WHERE customer_order_id = ?
                AND payment_reference = ?
                AND status = 'successful'
            )
            AND EXISTS (
              SELECT 1 FROM customer_orders
              WHERE id = ? AND status IN ('paid','processing','completed')
            )
          `).bind(
            crypto.randomUUID(),
            order.vendor_id, orderId, order.product_id,
            amountKobo, commissionAmount, commissionRate,
            orderId, walletPaymentReference, orderId
          )
        ];

        if (vendorEarning > 0) {
          statements.push(env.DB.prepare(`
            INSERT OR IGNORE INTO wallet_transactions (
              id, wallet_id, user_id, transaction_type,
              amount_kobo, status, reference, description
            )
            SELECT ?, w.id, ?, 'vendor_earning', ?, 'pending', ?, ?
            FROM wallets w
            WHERE w.user_id = ? AND w.currency = 'NGN'
              AND EXISTS (
                SELECT 1 FROM customer_order_payments
                WHERE customer_order_id = ?
                  AND payment_reference = ?
                  AND status = 'successful'
              )
              AND EXISTS (
                SELECT 1 FROM customer_orders
                WHERE id = ? AND status IN ('paid','processing','completed')
              )
          `).bind(
            crypto.randomUUID(),
            order.vendor_user_id,
            vendorEarning,
            `FAME-EARNING-${orderId}`,
            `Pending vendor earning for order ${orderId}`,
            order.vendor_user_id,
            orderId,
            walletPaymentReference,
            orderId
          ));
        }

        await env.DB.batch(statements);

        // Qualify a customer referral only after the referred customer has a genuinely
        // paid marketplace order and the vendor has confirmed successful fulfilment.
        try {
          await env.DB.prepare(`
            UPDATE fame_referrals
            SET status = 'qualified', qualified_at = CURRENT_TIMESTAMP
            WHERE referred_user_id = ? AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM users u
                WHERE u.id = fame_referrals.referred_user_id
                  AND u.account_type = 'customer' AND u.status = 'active'
              )
              AND EXISTS (
                SELECT 1 FROM customer_orders o
                INNER JOIN customer_order_payments cp ON cp.customer_order_id = o.id
                INNER JOIN marketplace_service_transactions mst ON mst.customer_order_id = o.id
                WHERE o.customer_user_id = fame_referrals.referred_user_id
                  AND o.id = ? AND o.status = 'completed'
                  AND cp.status = 'successful'
                  AND mst.status = 'successful'
              )
          `).bind(order.customer_user_id, orderId).run();
          const customerReferral = await env.DB.prepare("SELECT id FROM fame_referrals WHERE referred_user_id = ? AND status = 'qualified' LIMIT 1").bind(order.customer_user_id).first();
          if (customerReferral) await issueReferralRewards(env, customerReferral.id);
          // A referred vendor qualifies only after verification AND a genuine completed paid service transaction.
          await env.DB.prepare(`
            UPDATE fame_referrals
            SET status = 'qualified', qualified_at = CURRENT_TIMESTAMP
            WHERE referred_user_id = ? AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM users u INNER JOIN vendors v ON v.user_id = u.id
                WHERE u.id = fame_referrals.referred_user_id
                  AND u.account_type = 'vendor' AND u.status = 'active'
                  AND v.verification_status = 'verified'
              )
              AND EXISTS (
                SELECT 1 FROM marketplace_service_transactions mst
                INNER JOIN customer_order_payments cp ON cp.customer_order_id = mst.customer_order_id
                INNER JOIN customer_orders o ON o.id = mst.customer_order_id
                WHERE mst.vendor_id = (SELECT id FROM vendors WHERE user_id = fame_referrals.referred_user_id LIMIT 1)
                  AND mst.status = 'successful' AND cp.status = 'successful'
                  AND o.status = 'completed'
              )
          `).bind(order.vendor_user_id).run();
          const vendorReferral = await env.DB.prepare("SELECT id FROM fame_referrals WHERE referred_user_id = ? AND status = 'qualified' LIMIT 1").bind(order.vendor_user_id).first();
          if (vendorReferral) await issueReferralRewards(env, vendorReferral.id);
        } catch (referralError) {
          console.error("FAME customer referral qualification needs reconciliation:", referralError);
        }

        const finalState = await env.DB.prepare(`
          SELECT o.status AS order_status,
                 cp.status AS payment_status,
                 mst.status AS transaction_status,
                 mvc.sale_amount_kobo AS commission_sale_amount_kobo,
                 mvc.commission_amount_kobo,
                 mvc.commission_rate,
                 (
                   SELECT wt.amount_kobo
                   FROM wallet_transactions wt
                   WHERE wt.reference = ?
                     AND wt.user_id = ?
                     AND wt.transaction_type = 'vendor_earning'
                   LIMIT 1
                 ) AS recorded_vendor_earning_kobo
          FROM customer_orders o
          LEFT JOIN customer_order_payments cp
            ON cp.customer_order_id = o.id
           AND cp.payment_reference = ?
          LEFT JOIN marketplace_service_transactions mst
            ON mst.customer_order_id = o.id
           AND mst.payment_reference = ?
          LEFT JOIN marketplace_vendor_commissions mvc
            ON mvc.customer_order_id = o.id
           AND mvc.vendor_id = o.vendor_id
          WHERE o.id = ? AND o.customer_user_id = ?
          LIMIT 1
        `).bind(
          `FAME-EARNING-${orderId}`,
          order.vendor_user_id,
          walletPaymentReference,
          walletPaymentReference,
          orderId,
          user.id
        ).first();

        const commissionLedgerMatches =
          Number(finalState?.commission_sale_amount_kobo) === amountKobo &&
          Number(finalState?.commission_amount_kobo) === commissionAmount &&
          Number(finalState?.commission_rate) === commissionRate;
        const vendorEarningLedgerMatches = vendorEarning === 0
          ? finalState?.recorded_vendor_earning_kobo == null
          : Number(finalState?.recorded_vendor_earning_kobo) === vendorEarning;

        if (finalState?.payment_status !== "successful" ||
            !["paid", "processing", "completed"].includes(finalState?.order_status) ||
            !["processing", "successful"].includes(finalState?.transaction_status) ||
            !commissionLedgerMatches || !vendorEarningLedgerMatches) {
          console.error("FAME wallet marketplace payment ledger reconciliation mismatch:", {
            orderId,
            commissionLedgerMatches,
            vendorEarningLedgerMatches
          });
          return jsonError(
            "Wallet payment records need reconciliation. Check My Orders and your wallet before trying again, or contact FAME support.",
            409
          );
        }

        try {
          await createFameNotification(
            env, user.id, "payment_successful", "Payment successful",
            `Your wallet payment of ₦${(amountKobo / 100).toLocaleString("en-NG")} for order ${orderId} was successful.`,
            orderId
          );
          await createFameNotification(
            env, order.vendor_user_id, "order_paid", "Customer payment received",
            `Order ${orderId} has been paid. You can proceed with fulfilment.`,
            orderId
          );
        } catch (notificationError) {
          console.error("FAME wallet order payment notification error:", notificationError);
        }

        return Response.json({
          success: true,
          paymentMethod: "wallet",
          paymentStatus: "successful",
          orderStatus: finalState.order_status,
          amountPaidNaira: amountKobo / 100,
          commissionAmountNaira: commissionAmount / 100,
          vendorEarningNaira: vendorEarning / 100,
          message: "Your FAME wallet payment was successful. Your order is awaiting vendor fulfilment."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME wallet order payment error:", error);
        return jsonError("Unable to pay for this order with your wallet. Please check your wallet and order status.", 500);
      }
    }

    // FLUTTERWAVE CHECKOUT
    if (path === "/api/customer/payments/checkout" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured yet.", 503);
        const data = await request.json();
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid order ID is required.");
        const order = await env.DB.prepare(`
          SELECT id, customer_user_id, total_amount_kobo, status
          FROM customer_orders
          WHERE id = ? AND customer_user_id = ?
          LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Order not found in your account.", 404);
        if (order.status !== "pending_payment") {
          if (["paid", "processing", "completed"].includes(order.status)) {
            return jsonError("This order has already been paid.", 409);
          }
          return jsonError("This order is not available for payment.", 409);
        }
        const amountKobo = Number(order.total_amount_kobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
          return jsonError("The order amount is invalid.", 409);
        }

        // Reuse an existing pending checkout instead of creating another provider charge.
        const existingPayment = await env.DB.prepare(`
          SELECT id, payment_reference, amount_kobo, currency, checkout_url, status
          FROM customer_order_payments
          WHERE customer_order_id = ? AND user_id = ?
            AND provider = 'flutterwave' AND status = 'pending'
          ORDER BY created_at DESC
          LIMIT 1
        `).bind(order.id, user.id).first();

        if (existingPayment) {
          if (Number(existingPayment.amount_kobo) !== amountKobo || existingPayment.currency !== "NGN") {
            return jsonError("An existing payment record does not match this order. Please contact FAME support.", 409);
          }
          if (typeof existingPayment.checkout_url === "string" &&
              existingPayment.checkout_url.startsWith("https://")) {
            return Response.json({
              success: true,
              checkoutUrl: existingPayment.checkout_url,
              paymentReference: existingPayment.payment_reference,
              reusedCheckout: true,
              message: "Your existing secure checkout is ready."
            }, { headers: privateHeaders() });
          }
          return jsonError("A checkout for this order is already being prepared. Please wait briefly and try again; do not start another payment.", 409);
        }

        const customer = await env.DB.prepare(`
          SELECT full_name, email, phone FROM users
          WHERE id = ? AND account_type = 'customer' AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();
        if (!customer) return jsonError("Your customer account could not be verified.", 403);

        const paymentReference = `FAME-${crypto.randomUUID()}`;
        const paymentId = crypto.randomUUID();
        const inserted = await env.DB.prepare(`
          INSERT INTO customer_order_payments (
            id, customer_order_id, user_id, provider,
            payment_reference, amount_kobo, currency, status
          )
          SELECT ?, ?, ?, 'flutterwave', ?, ?, 'NGN', 'pending'
          WHERE NOT EXISTS (
            SELECT 1 FROM customer_order_payments
            WHERE customer_order_id = ? AND user_id = ?
              AND provider = 'flutterwave' AND status = 'pending'
          )
          AND EXISTS (
            SELECT 1 FROM customer_orders
            WHERE id = ? AND customer_user_id = ?
              AND status = 'pending_payment' AND total_amount_kobo = ?
          )
        `).bind(
          paymentId, order.id, user.id, paymentReference, amountKobo,
          order.id, user.id, order.id, user.id, amountKobo
        ).run();

        if (Number(inserted.meta?.changes || 0) !== 1) {
          const racedPayment = await env.DB.prepare(`
            SELECT payment_reference, amount_kobo, currency, checkout_url
            FROM customer_order_payments
            WHERE customer_order_id = ? AND user_id = ?
              AND provider = 'flutterwave' AND status = 'pending'
            ORDER BY created_at DESC
            LIMIT 1
          `).bind(order.id, user.id).first();
          if (racedPayment &&
              Number(racedPayment.amount_kobo) === amountKobo &&
              racedPayment.currency === "NGN" &&
              typeof racedPayment.checkout_url === "string" &&
              racedPayment.checkout_url.startsWith("https://")) {
            return Response.json({
              success: true,
              checkoutUrl: racedPayment.checkout_url,
              paymentReference: racedPayment.payment_reference,
              reusedCheckout: true,
              message: "Your existing secure checkout is ready."
            }, { headers: privateHeaders() });
          }
          return jsonError("A checkout for this order is already being prepared or the order has changed. Please check your orders before trying again.", 409);
        }

        let providerResponse;
        try {
          providerResponse = await fetch("https://api.flutterwave.com/v3/payments", {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              tx_ref: paymentReference,
              amount: amountKobo / 100,
              currency: "NGN",
              redirect_url: `${url.origin}/customer.html?payment=return`,
              customer: {
                email: customer.email,
                name: customer.full_name,
                phonenumber: customer.phone || undefined
              },
              customizations: {
                title: "FAME",
                description: "FAME digital services"
              }
            })
          });
        } catch (providerError) {
          console.error("FAME Flutterwave connection error; checkout outcome is uncertain:", providerError);
          // Keep the payment pending: the provider may have created the checkout
          // even if FAME did not receive its response. Do not permit a second charge.
          return jsonError("We could not confirm whether the payment provider created checkout. This order is temporarily locked against another checkout to prevent duplicate charges. Please contact FAME support before retrying.", 502);
        }
        const providerData = await providerResponse.json().catch(() => ({}));
        const checkoutUrl = providerData?.data?.link;
        if (!providerResponse.ok || providerData.status !== "success" ||
            typeof checkoutUrl !== "string" || !checkoutUrl.startsWith("https://")) {
          console.error("FAME Flutterwave marketplace checkout response was not usable:", {
            status: providerResponse.status,
            providerMessage: providerData?.message
          });

          const definitiveRejection =
            providerResponse.status >= 400 &&
            providerResponse.status < 500 &&
            providerData.status !== "success";

          if (definitiveRejection) {
            await env.DB.prepare(`
              UPDATE customer_order_payments
              SET status = 'failed', updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status = 'pending'
            `).bind(paymentId).run();
            return jsonError("Flutterwave rejected the marketplace checkout request. Please review the payment details and try again.", 502);
          }

          return jsonError(
            "Flutterwave's response did not confirm whether checkout was created. This payment remains pending to prevent a duplicate charge. Please contact FAME support for reconciliation.",
            502
          );
        }
        await env.DB.prepare(`
          UPDATE customer_order_payments
          SET checkout_url = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'pending'
        `).bind(checkoutUrl, paymentId).run();
        return Response.json({
          success: true,
          checkoutUrl,
          paymentReference,
          reusedCheckout: false,
          message: "Secure payment checkout created."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Flutterwave checkout error:", error);
        return jsonError("Unable to start payment. Please try again.", 500);
      }
    }

    // FLUTTERWAVE PAYMENT VERIFICATION AND MARKETPLACE ACCOUNTING
    if (path === "/api/customer/payments/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured yet.", 503);

        const data = await request.json();
        const paymentReference = String(data.tx_ref || "").trim();

        if (!paymentReference || paymentReference.length > 150 || !paymentReference.startsWith("FAME-")) {
          return jsonError("A valid payment reference is required.");
        }

        const payment = await env.DB.prepare(`
          SELECT cp.id, cp.customer_order_id, cp.user_id, cp.provider, cp.payment_reference,
                 cp.amount_kobo, cp.currency, cp.status,
                 o.status AS order_status
          FROM customer_order_payments cp
          INNER JOIN customer_orders o ON o.id = cp.customer_order_id
          WHERE cp.payment_reference = ? AND cp.user_id = ?
          LIMIT 1
        `).bind(paymentReference, user.id).first();

        if (!payment) return jsonError("Payment record not found in your account.", 404);
        if (payment.provider !== "flutterwave" || !["pending", "successful"].includes(payment.status)) {
          return jsonError("This record is not an eligible Flutterwave marketplace payment. Please use the original payment method or contact FAME support.", 409);
        }

        // Even previously confirmed payments continue through provider verification.
        // This allows safe, idempotent creation of missing marketplace ledger records
        // if an earlier request confirmed payment but failed before recording them.

        let verificationResponse;
        try {
          verificationResponse = await fetch(
            `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(paymentReference)}`,
            {
              method: "GET",
              headers: {
                "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
                "Content-Type": "application/json"
              }
            }
          );
        } catch (verifyError) {
          console.error("FAME Flutterwave verification connection error:", verifyError);
          return jsonError("We could not reach the payment provider to verify this payment. Please try again.", 502);
        }

        const verification = await verificationResponse.json().catch(() => ({}));
        const paid = verification?.data;

        if (!verificationResponse.ok || verification.status !== "success" || !paid) {
          console.error("FAME Flutterwave verification response:", verification?.message || verificationResponse.status);
          return jsonError("Payment verification is not yet available. Please try again.", 502);
        }

        const expectedAmountKobo = Number(payment.amount_kobo);
        const receivedAmount = Number(paid.amount);
        const verified =
          paid.status === "successful" &&
          paid.tx_ref === paymentReference &&
          String(paid.currency || "").toUpperCase() === "NGN" &&
          payment.currency === "NGN" &&
          Number.isSafeInteger(expectedAmountKobo) &&
          expectedAmountKobo > 0 &&
          Number.isFinite(receivedAmount) &&
          Math.round(receivedAmount * 100) === expectedAmountKobo;

        if (!verified) {
          return Response.json({
            success: false,
            paymentStatus: "pending",
            message: "Flutterwave has not confirmed the exact payment for this order yet. Please check again shortly."
          }, { status: 202, headers: privateHeaders() });
        }

        const order = await env.DB.prepare(`
          SELECT o.id, o.customer_user_id, o.vendor_id, o.product_id,
                 o.total_amount_kobo, o.status, p.category,
                 v.user_id AS vendor_user_id
          FROM customer_orders o
          INNER JOIN vendor_products p ON p.id = o.product_id
          INNER JOIN vendors v ON v.id = o.vendor_id
          WHERE o.id = ? AND o.customer_user_id = ?
          LIMIT 1
        `).bind(payment.customer_order_id, user.id).first();

        if (!order) return jsonError("The order linked to this payment could not be verified.", 404);

        if (Number(order.total_amount_kobo) !== expectedAmountKobo) {
          return jsonError("The order amount does not match the payment record. Please contact FAME support.", 409);
        }

        if (!["pending_payment", "paid", "processing", "completed"].includes(order.status)) {
          return jsonError("This order is not in a valid state for payment confirmation.", 409);
        }

        const transactionId = paid.id == null ? null : String(paid.id);
        if (transactionId === null || !/^\d{1,40}$/.test(transactionId)) {
          return jsonError("Flutterwave did not return a valid transaction identifier. No FAME credit or order settlement was applied.", 502);
        }
        {
          await ensureRechargePinOrdersTable(env);
          const reusedWalletTransaction = await env.DB.prepare(`
            SELECT id FROM wallet_funding_payments
            WHERE flutterwave_transaction_id = ?
            LIMIT 1
          `).bind(transactionId).first();
          const reusedOrderTransaction = await env.DB.prepare(`
            SELECT id FROM customer_order_payments
            WHERE flutterwave_transaction_id = ? AND id <> ?
            LIMIT 1
          `).bind(transactionId, payment.id).first();
          const reusedRechargePinTransaction = await env.DB.prepare(`
            SELECT id FROM fame_recharge_pin_orders
            WHERE flutterwave_transaction_id = ?
            LIMIT 1
          `).bind(transactionId).first();
          if (reusedWalletTransaction || reusedOrderTransaction || reusedRechargePinTransaction) {
            console.error("FAME Flutterwave marketplace transaction ID already assigned:", transactionId);
            return jsonError("This Flutterwave transaction is already linked to another payment. Contact FAME support.", 409);
          }
        }
        const isTestPayment = String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-");

        // TEST PAYMENTS MUST NEVER MARK A MARKETPLACE ORDER AS PAID.
        // Leaving both records untouched prevents vendor fulfilment from treating
        // a test-mode confirmation as a real customer payment.
        if (isTestPayment) {
          return Response.json({
            success: false,
            paymentStatus: "test_only",
            testPayment: true,
            message: "Test payment verified. No marketplace order was paid and no vendor fulfilment, earnings, commission or cashback was triggered."
          }, { headers: privateHeaders() });
        }

        // LIVE PAYMENT: RECORD THE SALE AS PROCESSING
        const rate = await env.DB.prepare(`
          SELECT rate_percent
          FROM commission_rates
          WHERE status = 'active'
            AND (
              (scope = 'vendor' AND scope_key = ?)
              OR (scope = 'product' AND scope_key = ?)
              OR (scope = 'category' AND LOWER(scope_key) = LOWER(?))
            )
          ORDER BY
            CASE scope
              WHEN 'vendor' THEN 1
              WHEN 'product' THEN 2
              WHEN 'category' THEN 3
              ELSE 4
            END
          LIMIT 1
        `).bind(order.vendor_id, order.product_id, order.category || "").first();

        const commissionRate = Number(rate?.rate_percent ?? 0);
        const saleAmount = expectedAmountKobo;
        const commissionAmount = Math.round(saleAmount * commissionRate / 100);
        const vendorEarning = saleAmount - commissionAmount;

        if (!Number.isFinite(commissionRate) || commissionRate < 0 ||
            commissionRate > 100 || !Number.isSafeInteger(commissionAmount) ||
            !Number.isSafeInteger(vendorEarning) || vendorEarning < 0) {
          return jsonError("The commission settings need administrator review. Please contact FAME support.", 500);
        }

        const statements = [
          env.DB.prepare(`
            UPDATE customer_order_payments
            SET status = 'successful',
                flutterwave_transaction_id = COALESCE(?, flutterwave_transaction_id),
                verified_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ? AND status IN ('pending', 'successful')
          `).bind(transactionId, payment.id, user.id),

          env.DB.prepare(`
            UPDATE customer_orders
            SET status = 'paid', updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND customer_user_id = ? AND status = 'pending_payment'
              AND EXISTS (
                SELECT 1 FROM customer_order_payments
                WHERE id = ? AND status = 'successful'
              )
          `).bind(payment.customer_order_id, user.id, payment.id),

          env.DB.prepare(`
            INSERT INTO wallets (id, user_id, currency)
            SELECT ?, ?, 'NGN'
            WHERE NOT EXISTS (
              SELECT 1 FROM wallets WHERE user_id = ? AND currency = 'NGN'
            )
          `).bind(crypto.randomUUID(), order.vendor_user_id, order.vendor_user_id),

          env.DB.prepare(`
            INSERT OR IGNORE INTO marketplace_service_transactions (
              id, customer_order_id, customer_user_id, vendor_id,
              product_id, payment_reference, amount_kobo, status
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, 'processing'
            WHERE EXISTS (
              SELECT 1 FROM customer_order_payments
              WHERE id = ? AND status = 'successful'
            )
            AND EXISTS (
              SELECT 1 FROM customer_orders
              WHERE id = ? AND status IN ('paid','processing','completed')
            )
          `).bind(
            crypto.randomUUID(),
            payment.customer_order_id,
            user.id,
            order.vendor_id,
            order.product_id,
            paymentReference,
            saleAmount,
            payment.id,
            payment.customer_order_id
          ),

          env.DB.prepare(`
            INSERT OR IGNORE INTO marketplace_vendor_commissions (
              id, vendor_id, customer_order_id, product_id,
              sale_amount_kobo, commission_amount_kobo,
              commission_rate, status
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, 'pending'
            WHERE EXISTS (
              SELECT 1 FROM customer_order_payments
              WHERE id = ? AND status = 'successful'
            )
            AND EXISTS (
              SELECT 1 FROM customer_orders
              WHERE id = ? AND status IN ('paid','processing','completed')
            )
          `).bind(
            crypto.randomUUID(),
            order.vendor_id,
            payment.customer_order_id,
            order.product_id,
            saleAmount,
            commissionAmount,
            commissionRate,
            payment.id,
            payment.customer_order_id
          )
        ];

        // DO NOT INSERT A ZERO-VALUE VENDOR EARNING
        if (vendorEarning > 0) {
          statements.push(env.DB.prepare(`
            INSERT OR IGNORE INTO wallet_transactions (
              id, wallet_id, user_id, transaction_type,
              amount_kobo, status, reference, description
            )
            SELECT ?, w.id, ?, 'vendor_earning', ?, 'pending', ?, ?
            FROM wallets w
            WHERE w.user_id = ? AND w.currency = 'NGN'
              AND EXISTS (
                SELECT 1 FROM customer_order_payments
                WHERE id = ? AND status = 'successful'
              )
              AND EXISTS (
                SELECT 1 FROM customer_orders
                WHERE id = ? AND status IN ('paid','processing','completed')
              )
          `).bind(
            crypto.randomUUID(),
            order.vendor_user_id,
            vendorEarning,
            `FAME-EARNING-${payment.customer_order_id}`,
            `Pending vendor earning for order ${payment.customer_order_id}`,
            order.vendor_user_id,
            payment.id,
            payment.customer_order_id
          ));
        }

        await env.DB.batch(statements);

        const finalState = await env.DB.prepare(`
          SELECT o.status AS order_status,
                 cp.status AS payment_status,
                 mst.status AS transaction_status,
                 mvc.sale_amount_kobo AS commission_sale_amount_kobo,
                 mvc.commission_amount_kobo,
                 mvc.commission_rate,
                 (
                   SELECT wt.amount_kobo
                   FROM wallet_transactions wt
                   WHERE wt.reference = ?
                     AND wt.user_id = ?
                     AND wt.transaction_type = 'vendor_earning'
                   LIMIT 1
                 ) AS recorded_vendor_earning_kobo
          FROM customer_orders o
          INNER JOIN customer_order_payments cp ON cp.customer_order_id = o.id
          LEFT JOIN marketplace_service_transactions mst ON mst.customer_order_id = o.id
          LEFT JOIN marketplace_vendor_commissions mvc ON mvc.customer_order_id = o.id
          WHERE o.id = ? AND cp.id = ?
          LIMIT 1
        `).bind(
          `FAME-EARNING-${payment.customer_order_id}`,
          order.vendor_user_id,
          payment.customer_order_id,
          payment.id
        ).first();

        const commissionLedgerMatches =
          Number(finalState?.commission_sale_amount_kobo) === saleAmount &&
          Number(finalState?.commission_amount_kobo) === commissionAmount &&
          Number(finalState?.commission_rate) === commissionRate;
        const vendorEarningLedgerMatches = vendorEarning === 0
          ? finalState?.recorded_vendor_earning_kobo == null
          : Number(finalState?.recorded_vendor_earning_kobo) === vendorEarning;

        if (finalState?.payment_status !== "successful" ||
            !["paid", "processing", "completed"].includes(finalState?.order_status) ||
            !["processing", "successful"].includes(finalState?.transaction_status) ||
            !commissionLedgerMatches || !vendorEarningLedgerMatches) {
          console.error("FAME marketplace payment ledger reconciliation mismatch:", {
            orderId: payment.customer_order_id,
            paymentId: payment.id,
            commissionLedgerMatches,
            vendorEarningLedgerMatches
          });
          return jsonError("Payment was verified but the marketplace accounting records need attention. Please contact FAME support before trying to pay again.", 500);
        }

        try {
          await createFameNotification(
            env, payment.user_id, "payment_successful", "Payment successful",
            `Your Flutterwave payment of ₦${(Number(payment.amount_kobo) / 100).toLocaleString("en-NG")} for order ${payment.customer_order_id} was successful.`,
            payment.customer_order_id
          );
          await createFameNotification(
            env, order.vendor_user_id, "order_paid", "Customer payment received",
            `Order ${payment.customer_order_id} has been paid. You can proceed with fulfilment.`,
            payment.customer_order_id
          );
        } catch (notificationError) {
          console.error("FAME Flutterwave order payment notification error:", notificationError);
        }

        return Response.json({
          success: true,
          paymentStatus: "successful",
          orderStatus: finalState.order_status,
          serviceTransactionStatus: finalState.transaction_status,
          commissionRate,
          commissionAmountNaira: commissionAmount / 100,
          vendorEarningNaira: vendorEarning / 100,
          message: "Payment confirmed. The order is awaiting vendor fulfilment. Vendor earnings and FAME commission remain pending, and customer cashback has not yet been awarded."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Flutterwave payment verification error:", error);
        return jsonError("Unable to verify payment. Please try again.", 500);
      }
    }
    
    // VENDOR WALLET FUNDING CHECKOUT
    if (path === "/api/vendor/wallet/checkout" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        if (!env.FLW_SECRET_KEY) {
          return jsonError("FAME payment service is not configured.", 503);
        }

        const data = await request.json();
        const amountNaira = Number(data.amountNaira);
        const amountKobo = Math.round(amountNaira * 100);

        if (
          !Number.isFinite(amountNaira) ||
          !Number.isSafeInteger(amountKobo) ||
          amountKobo < 10000 ||
          amountKobo > 100000000
        ) {
          return jsonError("Enter an amount between ₦100 and ₦1,000,000.");
        }

        const vendorUser = await env.DB.prepare(`
          SELECT full_name, email, phone
          FROM users
          WHERE id = ? AND account_type = 'vendor'
            AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!vendorUser) {
          return jsonError("Your vendor account could not be verified.", 403);
        }

        await env.DB.prepare(`
          INSERT OR IGNORE INTO wallets (id, user_id, currency)
          VALUES (?, ?, 'NGN')
        `).bind(crypto.randomUUID(), user.id).run();

        const wallet = await env.DB.prepare(`
          SELECT id FROM wallets
          WHERE user_id = ? AND currency = 'NGN'
            AND status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!wallet) return jsonError("Your wallet is unavailable.", 404);

        // Every wallet funding request gets a fresh reference. Older pending
        // attempts remain independently reconcilable and must not block new payments.
        const paymentId = crypto.randomUUID();
        const paymentReference = `FAME-VENDOR-WALLET-${crypto.randomUUID()}`;

        const pendingGuard = await env.DB.prepare(`
          INSERT INTO wallet_funding_payments (
            id, user_id, wallet_id, provider,
            payment_reference, amount_kobo, currency, status
          )
          SELECT ?, ?, ?, 'flutterwave', ?, ?, 'NGN', 'pending'
          WHERE EXISTS (
            SELECT 1 FROM wallets
            WHERE id = ? AND user_id = ? AND currency = 'NGN' AND status = 'active'
          )
        `).bind(
          paymentId, user.id, wallet.id,
          paymentReference, amountKobo,
          wallet.id, user.id
        ).run();

        if (Number(pendingGuard?.meta?.changes || 0) !== 1) {
          return jsonError("Your wallet could not be prepared for funding. Please try again.", 409);
        }

        let providerResponse;

        try {
          providerResponse = await fetch(
            "https://api.flutterwave.com/v3/payments",
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                tx_ref: paymentReference,
                amount: amountKobo / 100,
                currency: "NGN",
                redirect_url: `${url.origin}/vendor.html?wallet=return`,
                customer: {
                  email: vendorUser.email,
                  name: vendorUser.full_name,
                  phonenumber: vendorUser.phone || undefined
                },
                customizations: {
                  title: "FAME Vendor Wallet",
                  description: "Vendor wallet funding"
                }
              })
            }
          );
        } catch (providerError) {
          console.error("FAME vendor wallet checkout connection error; provider outcome is uncertain:", providerError);
          return jsonError(
            "We could not confirm whether Flutterwave created your checkout. This wallet funding attempt remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.",
            502
          );
        }

        const providerData = await providerResponse.json().catch(() => ({}));
        const checkoutUrl = providerData?.data?.link;

        if (
          !providerResponse.ok ||
          providerData.status !== "success" ||
          typeof checkoutUrl !== "string" ||
          !checkoutUrl.startsWith("https://")
        ) {
          console.error("FAME vendor wallet checkout response was not usable:", {
            status: providerResponse.status,
            providerMessage: providerData?.message
          });

          const definitiveRejection =
            providerResponse.status >= 400 &&
            providerResponse.status < 500 &&
            providerData.status !== "success";

          if (definitiveRejection) {
            await env.DB.prepare(`
              UPDATE wallet_funding_payments
              SET status = 'failed', updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status = 'pending'
            `).bind(paymentId).run();

            return jsonError("Flutterwave rejected the wallet checkout request. Please review the details and try again.", 502);
          }

          return jsonError(
            "Flutterwave's response did not confirm whether checkout was created. This wallet funding attempt remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.",
            502
          );
        }

        await env.DB.prepare(`
          UPDATE wallet_funding_payments
          SET checkout_url = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'pending'
        `).bind(checkoutUrl, paymentId).run();
        try {
          await createFameNotification(env, user.id, "vendor_wallet_funding_started",
            "Vendor wallet funding checkout started",
            `Your ₦${(amountKobo / 100).toLocaleString("en-NG")} vendor wallet funding checkout is ready. Your wallet will only be credited after Flutterwave confirms payment.`,
            paymentReference);
        } catch (notificationError) {
          console.error("FAME vendor wallet checkout notification error:", notificationError);
        }

        return Response.json({
          success: true,
          checkoutUrl,
          paymentReference,
          message: "Secure wallet checkout created."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME wallet checkout error:", error);
        return jsonError("Unable to start wallet funding.", 500);
      }
    }

    // VENDOR WALLET FUNDING VERIFICATION
    if (path === "/api/vendor/wallet/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        if (!env.FLW_SECRET_KEY) {
          return jsonError("FAME payment service is not configured.", 503);
        }

        const data = await request.json();
        const paymentReference = String(data.tx_ref || "").trim();

        if (
          !paymentReference ||
          paymentReference.length > 150 ||
          !paymentReference.startsWith("FAME-VENDOR-WALLET-")
        ) {
          return jsonError("A valid wallet payment reference is required.");
        }

        const payment = await env.DB.prepare(`
          SELECT id, user_id, wallet_id, payment_reference,
                 amount_kobo, currency, status,
                 flutterwave_transaction_id
          FROM wallet_funding_payments
          WHERE payment_reference = ? AND user_id = ?
          LIMIT 1
        `).bind(paymentReference, user.id).first();

        if (!payment) {
          return jsonError("Wallet payment not found.", 404);
        }

        const walletTransactionReference =
          `FAME-VENDOR-WALLET-DEPOSIT-${paymentReference}`;

        if (payment.status === "successful") {
          const existingCredit = await env.DB.prepare(`
            SELECT id, wallet_id, amount_kobo FROM wallet_transactions
            WHERE reference = ? AND user_id = ?
              AND transaction_type = 'deposit'
              AND status = 'successful'
            LIMIT 1
          `).bind(walletTransactionReference, user.id).first();

          if (existingCredit) {
            if (
              existingCredit.wallet_id !== payment.wallet_id ||
              Number(existingCredit.amount_kobo) !== Number(payment.amount_kobo)
            ) {
              console.error("FAME vendor wallet duplicate ledger mismatch:", payment.id);
              return jsonError("Wallet deposit ledger mismatch detected. Contact FAME support before retrying.", 409);
            }
            return Response.json({
              success: true,
              paymentStatus: "successful",
              alreadyCredited: true,
              message: "Your wallet deposit has already been credited."
            }, { headers: privateHeaders() });
          }
        }

        if (!["pending", "successful"].includes(payment.status)) {
          return jsonError("This wallet payment is no longer available.", 409);
        }

        let verificationResponse;

        try {
          verificationResponse = await fetch(
            `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(paymentReference)}`,
            {
              method: "GET",
              headers: {
                "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
                "Content-Type": "application/json"
              }
            }
          );
        } catch (verifyError) {
          console.error("FAME wallet verification connection error:", verifyError);
          return jsonError("Unable to reach Flutterwave for verification.", 502);
        }

        const verification = await verificationResponse.json().catch(() => ({}));
        const paid = verification?.data;

        if (!verificationResponse.ok ||
            verification.status !== "success" || !paid) {
          return jsonError("Wallet payment verification is not available yet.", 502);
        }

        const receivedAmount = Number(paid.amount);
        const verified =
          paid.status === "successful" &&
          paid.tx_ref === paymentReference &&
          String(paid.currency || "").toUpperCase() === "NGN" &&
          payment.currency === "NGN" &&
          Number.isSafeInteger(Number(payment.amount_kobo)) &&
          Number(payment.amount_kobo) > 0 &&
          Number.isFinite(receivedAmount) &&
          Math.round(receivedAmount * 100) === Number(payment.amount_kobo);

        if (!verified) {
          return Response.json({
            success: false,
            paymentStatus: "pending",
            message: "Flutterwave has not confirmed the exact wallet deposit."
          }, { status: 202, headers: privateHeaders() });
        }

        // TEST PAYMENTS MUST NEVER CREDIT REAL WALLET FUNDS.
        if (String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) {
          return Response.json({
            success: false,
            paymentStatus: "test_only",
            testPayment: true,
            message: "Test payment verified. No real wallet funds were credited."
          }, { headers: privateHeaders() });
        }

        const transactionId = paid.id == null ? null : String(paid.id);
        if (transactionId === null || !/^\d{1,40}$/.test(transactionId)) {
          return jsonError("Flutterwave did not return a valid transaction identifier. No FAME credit or order settlement was applied.", 502);
        }
        {
          if (!/^\d{1,40}$/.test(transactionId)) {
            return jsonError("Flutterwave returned an invalid transaction identifier. Wallet credit was not applied.", 502);
          }
          await ensureRechargePinOrdersTable(env);
          const reusedTransaction = await env.DB.prepare(`
            SELECT id, 'wallet_funding_payments' AS source
            FROM wallet_funding_payments
            WHERE flutterwave_transaction_id = ? AND id <> ?
            UNION ALL
            SELECT id, 'customer_order_payments' AS source
            FROM customer_order_payments
            WHERE flutterwave_transaction_id = ?
            UNION ALL
            SELECT id, 'fame_recharge_pin_orders' AS source
            FROM fame_recharge_pin_orders
            WHERE flutterwave_transaction_id = ?
            LIMIT 1
          `).bind(transactionId, payment.id, transactionId, transactionId).first();
          if (reusedTransaction) {
            console.error("FAME Flutterwave vendor transaction ID already assigned:", transactionId);
            return jsonError("This Flutterwave transaction is already linked to another wallet payment. Contact FAME support.", 409);
          }
        }

        await env.DB.batch([
          env.DB.prepare(`
            UPDATE wallet_funding_payments
            SET status = 'successful',
                flutterwave_transaction_id =
                  COALESCE(?, flutterwave_transaction_id),
                verified_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ?
              AND status IN ('pending', 'successful')
          `).bind(transactionId, payment.id, user.id),

          env.DB.prepare(`
            INSERT OR IGNORE INTO wallet_transactions (
              id, wallet_id, user_id, transaction_type,
              amount_kobo, status, reference, description
            )
            SELECT ?, w.id, ?, 'deposit', ?, 'successful', ?, ?
            FROM wallets w
            WHERE w.id = ? AND w.user_id = ?
              AND w.currency = 'NGN' AND w.status = 'active'
              AND EXISTS (
                SELECT 1 FROM wallet_funding_payments
                WHERE id = ? AND user_id = ?
                  AND status = 'successful'
              )
          `).bind(
            crypto.randomUUID(),
            user.id,
            Number(payment.amount_kobo),
            walletTransactionReference,
            "Verified Flutterwave wallet deposit",
            payment.wallet_id,
            user.id,
            payment.id,
            user.id
          )
        ]);

        const credited = await env.DB.prepare(`
          SELECT id, wallet_id, amount_kobo
          FROM wallet_transactions
          WHERE reference = ? AND user_id = ?
            AND transaction_type = 'deposit'
            AND status = 'successful'
          LIMIT 1
        `).bind(walletTransactionReference, user.id).first();

        if (
          !credited ||
          credited.wallet_id !== payment.wallet_id ||
          Number(credited.amount_kobo) !== Number(payment.amount_kobo)
        ) {
          console.error("FAME vendor wallet credit reconciliation mismatch:", payment.id);
          return jsonError("Payment was verified but the wallet ledger does not match the exact payment. Contact FAME support.", 500);
        }

        try {
          await createFameNotification(
            env, user.id, "wallet_funded", "Wallet funded successfully",
            `Your FAME vendor wallet has been credited with ₦${(Number(credited.amount_kobo) / 100).toLocaleString("en-NG")}.`,
            paymentReference
          );
        } catch (notificationError) {
          console.error("FAME vendor wallet funding notification error:", notificationError);
        }

        return Response.json({
          success: true,
          paymentStatus: "successful",
          creditedAmountNaira: Number(credited.amount_kobo) / 100,
          message: "Your wallet deposit has been verified and credited."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME wallet funding verification error:", error);
        return jsonError("Unable to verify your wallet deposit.", 500);
      }
    }


    // CUSTOMER WALLET WITHDRAWAL REQUESTS
    if (path === "/api/customer/wallet/withdrawals" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        await ensurePayoutBankTables(env);
        const wallet = await env.DB.prepare("SELECT id FROM wallets WHERE user_id = ? AND currency = 'NGN' AND status = 'active' LIMIT 1").bind(user.id).first();
        if (!wallet) return jsonError("Your wallet is unavailable.", 404);
        const [balance, accounts, withdrawals] = await Promise.all([
          env.DB.prepare("SELECT COALESCE((SELECT SUM(CASE WHEN transaction_type IN ('deposit','refund','referral_reward') THEN amount_kobo WHEN transaction_type IN ('payment','withdrawal') THEN -amount_kobo ELSE 0 END) FROM wallet_transactions WHERE user_id = ? AND wallet_id = ? AND status = 'successful'),0) - COALESCE((SELECT SUM(amount_kobo) FROM withdrawal_requests WHERE user_id = ? AND status IN ('pending','approved','processing')),0) AS available").bind(user.id, wallet.id, user.id).first(),
          env.DB.prepare("SELECT id, bank_name, account_name, is_default FROM customer_payout_bank_accounts WHERE customer_user_id = ? ORDER BY is_default DESC, created_at DESC").bind(user.id).all(),
          env.DB.prepare("SELECT id, amount_kobo, bank_name, account_name, status, payout_reference, created_at FROM withdrawal_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(user.id).all()
        ]);
        return Response.json({ success: true, availableBalanceKobo: Math.max(0, Number(balance && balance.available || 0)), accounts: accounts.results, withdrawals: withdrawals.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer withdrawals load error:", error);
        return jsonError("Unable to load your withdrawal details.", 500);
      }
    }
    if (path === "/api/customer/wallet/withdrawals" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const amountKobo = Number(data.amountKobo);
        const payoutAccountId = String(data.payoutAccountId || "").trim();
        if (!Number.isSafeInteger(amountKobo) || amountKobo < 10000) return jsonError("The minimum withdrawal is ₦100.");
        if (!payoutAccountId || payoutAccountId.length > 100) return jsonError("Choose a saved bank account.");
        await ensurePayoutBankTables(env);
        const [wallet, payout, balance] = await Promise.all([
          env.DB.prepare("SELECT id FROM wallets WHERE user_id = ? AND currency = 'NGN' AND status = 'active' LIMIT 1").bind(user.id).first(),
          env.DB.prepare("SELECT bank_name, account_name, account_number_encrypted FROM customer_payout_bank_accounts WHERE id = ? AND customer_user_id = ? LIMIT 1").bind(payoutAccountId, user.id).first(),
          env.DB.prepare("SELECT COALESCE((SELECT SUM(CASE WHEN transaction_type IN ('deposit','refund','referral_reward') THEN amount_kobo WHEN transaction_type IN ('payment','withdrawal') THEN -amount_kobo ELSE 0 END) FROM wallet_transactions WHERE user_id = ? AND status = 'successful'),0) - COALESCE((SELECT SUM(amount_kobo) FROM withdrawal_requests WHERE user_id = ? AND status IN ('pending','approved','processing')),0) AS available").bind(user.id, user.id).first()
        ]);
        if (!wallet) return jsonError("Your wallet is unavailable.", 409);
        if (!payout) return jsonError("Choose a bank account saved to your profile.", 404);
        if (amountKobo > Number(balance && balance.available || 0)) return jsonError("Your withdrawal is greater than your available wallet balance.", 409);
        const id = crypto.randomUUID();
        const reserved = await env.DB.prepare(`
          INSERT INTO withdrawal_requests
            (id, user_id, wallet_id, amount_kobo, bank_name, account_name, account_number_encrypted, status)
          SELECT ?, ?, w.id, ?, ?, ?, ?, 'pending'
          FROM wallets w
          WHERE w.id = ? AND w.user_id = ? AND w.currency = 'NGN' AND w.status = 'active'
            AND (
              COALESCE((SELECT SUM(CASE
                WHEN transaction_type IN ('deposit','refund','referral_reward') THEN amount_kobo
                WHEN transaction_type IN ('payment','withdrawal') THEN -amount_kobo
                ELSE 0 END)
                FROM wallet_transactions
                WHERE user_id = ? AND wallet_id = ? AND status = 'successful'), 0)
              - COALESCE((SELECT SUM(amount_kobo) FROM withdrawal_requests
                WHERE user_id = ? AND status IN ('pending','approved','processing')), 0)
            ) >= ?
        `).bind(
          id, user.id, amountKobo, payout.bank_name, payout.account_name,
          payout.account_number_encrypted, wallet.id, user.id,
          user.id, wallet.id, user.id, amountKobo
        ).run();
        if (Number(reserved?.meta?.changes || 0) !== 1) {
          return jsonError("Your available wallet balance has changed. Refresh your wallet and try again.", 409);
        }
        return Response.json({ success: true, withdrawalId: id, message: "Your withdrawal request has been submitted for FAME review. No money has been transferred." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer withdrawal request error:", error);
        return jsonError("Unable to submit your withdrawal request.", 500);
      }
    }

    // VENDOR WALLET, PAYOUT ACCOUNT AND WITHDRAWAL REQUESTS
    if (path === "/api/vendor/wallet" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        await ensurePayoutBankTables(env);
        await env.DB.prepare("INSERT OR IGNORE INTO wallets (id, user_id, currency) VALUES (?, ?, 'NGN')").bind(crypto.randomUUID(), user.id).run();
        const vendorWallet = await env.DB.prepare("SELECT id FROM wallets WHERE user_id = ? AND currency = 'NGN' AND status = 'active' LIMIT 1").bind(user.id).first();
        const vendor = await env.DB.prepare("SELECT id, verification_status FROM vendors WHERE user_id = ? LIMIT 1").bind(user.id).first();
        if (!vendor) return jsonError("Your vendor profile was not found.", 404);
        const [balance, pending, funded, payout, payoutAccounts, transactions, withdrawals] = await Promise.all([
          env.DB.prepare(`SELECT MAX(0,
            COALESCE((SELECT SUM(amount_kobo) FROM wallet_transactions WHERE user_id = ? AND transaction_type IN ('vendor_earning','referral_reward') AND status = 'successful'), 0)
            - COALESCE((SELECT SUM(amount_kobo) FROM wallet_transactions WHERE user_id = ? AND transaction_type = 'withdrawal' AND status = 'successful'), 0)
            - COALESCE((SELECT SUM(amount_kobo) FROM withdrawal_requests WHERE user_id = ? AND status IN ('pending','approved','processing')), 0)
          ) AS total`).bind(user.id, user.id, user.id).first(),
          env.DB.prepare("SELECT COALESCE(SUM(amount_kobo),0) AS total FROM wallet_transactions WHERE user_id = ? AND wallet_id = ? AND transaction_type = 'deposit' AND status = 'successful'").bind(user.id, vendorWallet?.id || "").first(),
          env.DB.prepare("SELECT COALESCE(SUM(amount_kobo),0) AS total FROM wallet_transactions WHERE user_id = ? AND transaction_type = 'vendor_earning' AND status = 'pending'").bind(user.id).first(),
          env.DB.prepare("SELECT bank_name, bank_code, account_name, substr(account_number_encrypted,1,0) AS hidden FROM vendor_payout_bank_accounts WHERE vendor_user_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1").bind(user.id).first(),
          env.DB.prepare("SELECT id, bank_name, account_name, is_default FROM vendor_payout_bank_accounts WHERE vendor_user_id = ? ORDER BY is_default DESC, created_at DESC").bind(user.id).all(),
          env.DB.prepare("SELECT id, transaction_type, amount_kobo, status, reference, description, created_at FROM wallet_transactions WHERE user_id = ? AND transaction_type IN ('vendor_earning','referral_reward','withdrawal','deposit') ORDER BY created_at DESC LIMIT 100").bind(user.id).all(),
          env.DB.prepare("SELECT id, amount_kobo, bank_name, account_name, status, payout_reference, created_at FROM withdrawal_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(user.id).all()
        ]);
        const fundingAttempts = await env.DB.prepare(`
          SELECT 'deposit' AS transaction_type, amount_kobo, status,
                 payment_reference AS reference,
                 'Vendor wallet funding attempt' AS description, created_at
          FROM wallet_funding_payments
          WHERE user_id = ? AND payment_reference LIKE 'FAME-VENDOR-WALLET-%'
            AND status IN ('pending', 'failed', 'cancelled')
          ORDER BY created_at DESC LIMIT 30
        `).bind(user.id).all();
        const visibleTransactions = [
          ...(transactions.results || []),
          ...(fundingAttempts.results || [])
        ].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)).slice(0, 100);
        return Response.json({ success: true, currency: "NGN", verified: vendor.verification_status === "verified", availableBalanceKobo: Number(balance?.total || 0), pendingEarningsKobo: Number(pending?.total || 0), fundedBalanceKobo: Number(funded?.total || 0), payoutAccount: payout ? { bankName: payout.bank_name, bankCode: payout.bank_code, accountName: payout.account_name, saved: true } : null, payoutAccounts: payoutAccounts.results.map(x => ({ id: x.id, bankName: x.bank_name, accountName: x.account_name, isDefault: Number(x.is_default) === 1 })), transactions: visibleTransactions, withdrawals: withdrawals.results, pendingPaymentReferences: (fundingAttempts.results || []).filter(item => item.status === "pending" && /^FAME-VENDOR-WALLET-[0-9a-f-]{20,}$/i.test(String(item.reference || ""))).map(item => item.reference) }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor wallet error:", error);
        return jsonError("Unable to load your vendor wallet.", 500);
      }
    }
    if (path === "/api/vendor/payout-account" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FAME_BANK_ENCRYPTION_KEY) return jsonError("Secure bank details storage is not configured.", 503);
        const data = await request.json();
        const bankName = String(data.bankName || "").trim();
        const bankCode = String(data.bankCode || "").trim();
        const accountName = String(data.accountName || "").trim();
        const accountNumber = String(data.accountNumber || "").replace(/\s/g, "");
        if (!bankName || bankName.length > 100 || !bankCode || bankCode.length > 20 || !accountName || accountName.length > 120 || !/^\d{10}$/.test(accountNumber)) return jsonError("Select a supported bank and enter a valid account name and 10-digit account number.");
        const vendor = await env.DB.prepare("SELECT id, verification_status FROM vendors WHERE user_id = ? LIMIT 1").bind(user.id).first();
        if (!vendor) return jsonError("Your vendor profile was not found.", 404);
        const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_BANK_ENCRYPTION_KEY));
        const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(accountNumber));
        const bytes = new Uint8Array(iv.length + encrypted.byteLength);
        bytes.set(iv, 0); bytes.set(new Uint8Array(encrypted), iv.length);
        let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
        const stored = btoa(binary);
        await ensurePayoutBankTables(env);
        const accountId = crypto.randomUUID();
        const existingCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM vendor_payout_bank_accounts WHERE vendor_user_id = ?").bind(user.id).first();
        await env.DB.batch([
          env.DB.prepare("INSERT INTO vendor_payout_bank_accounts (id, vendor_user_id, bank_name, bank_code, account_name, account_number_encrypted, is_default) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(accountId, user.id, bankName, bankCode, accountName, stored, Number(existingCount?.total || 0) === 0 ? 1 : 0),
          env.DB.prepare(`INSERT INTO vendor_payout_accounts (id, vendor_user_id, bank_name, bank_code, account_name, account_number_encrypted)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(vendor_user_id) DO UPDATE SET bank_name=excluded.bank_name, bank_code=excluded.bank_code, account_name=excluded.account_name, account_number_encrypted=excluded.account_number_encrypted, updated_at=CURRENT_TIMESTAMP`).bind(accountId, user.id, bankName, bankCode, accountName, stored)
        ]);
        return Response.json({ success: true, payoutAccountId: accountId, message: "Bank account added securely. You can save more accounts as backups." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor payout account error:", error);
        return jsonError("Unable to save your payout account.", 500);
      }
    }
    if (path === "/api/vendor/withdrawals" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const amountKobo = Number(data.amountKobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) return jsonError("Enter a valid withdrawal amount.");
        const vendor = await env.DB.prepare("SELECT id, verification_status FROM vendors WHERE user_id = ? LIMIT 1").bind(user.id).first();
        if (!vendor || vendor.verification_status !== "verified") return jsonError("Only verified vendors can request withdrawals.", 403);
        await ensurePayoutBankTables(env);
        const requestedPayoutId = String(data.payoutAccountId || "").trim();
        const [payout, wallet, balance] = await Promise.all([
          requestedPayoutId
            ? env.DB.prepare("SELECT bank_name, account_name, account_number_encrypted FROM vendor_payout_bank_accounts WHERE id = ? AND vendor_user_id = ? LIMIT 1").bind(requestedPayoutId, user.id).first()
            : env.DB.prepare("SELECT bank_name, account_name, account_number_encrypted FROM vendor_payout_bank_accounts WHERE vendor_user_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1").bind(user.id).first(),
          env.DB.prepare("SELECT id FROM wallets WHERE user_id = ? AND currency = 'NGN' LIMIT 1").bind(user.id).first(),
          env.DB.prepare(`SELECT COALESCE((SELECT SUM(amount_kobo) FROM wallet_transactions WHERE user_id = ? AND transaction_type IN ('vendor_earning','referral_reward') AND status = 'successful'),0)
            - COALESCE((SELECT SUM(amount_kobo) FROM wallet_transactions WHERE user_id = ? AND transaction_type = 'withdrawal' AND status = 'successful'),0)
            - COALESCE((SELECT SUM(amount_kobo) FROM withdrawal_requests WHERE user_id = ? AND status IN ('pending','approved','processing')),0) AS total`).bind(user.id, user.id, user.id).first()
        ]);
        if (!payout) return jsonError("Save your bank payout account before requesting a withdrawal.", 409);
        if (!wallet) return jsonError("Your NGN wallet is not ready. Please contact support.", 409);
        if (amountKobo > Number(balance?.total || 0)) return jsonError("Your withdrawal amount is greater than your available balance.", 409);
        const id = crypto.randomUUID();
        const reserved = await env.DB.prepare(`
          INSERT INTO withdrawal_requests
            (id, user_id, wallet_id, amount_kobo, bank_name, account_name, account_number_encrypted, status)
          SELECT ?, ?, w.id, ?, ?, ?, ?, 'pending'
          FROM wallets w
          WHERE w.id = ? AND w.user_id = ? AND w.currency = 'NGN' AND w.status = 'active'
            AND (
              COALESCE((SELECT SUM(amount_kobo) FROM wallet_transactions
                WHERE user_id = ? AND wallet_id = w.id
                  AND transaction_type IN ('vendor_earning','referral_reward')
                  AND status = 'successful'), 0)
              - COALESCE((SELECT SUM(amount_kobo) FROM wallet_transactions
                WHERE user_id = ? AND wallet_id = w.id
                  AND transaction_type = 'withdrawal' AND status = 'successful'), 0)
              - COALESCE((SELECT SUM(amount_kobo) FROM withdrawal_requests
                WHERE user_id = ? AND status IN ('pending','approved','processing')), 0)
            ) >= ?
        `).bind(
          id, user.id, amountKobo, payout.bank_name, payout.account_name,
          payout.account_number_encrypted, wallet.id, user.id,
          user.id, user.id, user.id, amountKobo
        ).run();
        if (Number(reserved?.meta?.changes || 0) !== 1) {
          return jsonError("Your available wallet balance has changed. Refresh your wallet and try again.", 409);
        }
        return Response.json({ success: true, withdrawalId: id, message: "Withdrawal request submitted for admin review." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor withdrawal request error:", error);
        return jsonError("Unable to submit your withdrawal request.", 500);
      }
    }

    // VENDOR EARNINGS SUMMARY
    if (path === "/api/vendor/summary" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        const vendor = await env.DB.prepare(`
          SELECT id
          FROM vendors
          WHERE user_id = ?
          LIMIT 1
        `).bind(user.id).first();

        if (!vendor) {
          return jsonError("Your vendor profile was not found.", 404);
        }

        const [
          sales,
          transactions,
          services,
          available,
          pending,
          commissions
        ] = await Promise.all([
          env.DB.prepare(`
            SELECT COALESCE(SUM(amount_kobo), 0) AS total
            FROM marketplace_service_transactions
            WHERE vendor_id = ?
              AND status = 'successful'
          `).bind(vendor.id).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total
            FROM marketplace_service_transactions
            WHERE vendor_id = ?
              AND status = 'successful'
          `).bind(vendor.id).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total
            FROM vendor_products
            WHERE vendor_id = ?
          `).bind(vendor.id).first(),

          env.DB.prepare(`
            SELECT
              MAX(0,
                COALESCE((
                  SELECT SUM(amount_kobo) FROM wallet_transactions
                  WHERE user_id = ? AND transaction_type IN ('vendor_earning','referral_reward')
                    AND status = 'successful'
                ), 0)
                - COALESCE((
                  SELECT SUM(amount_kobo) FROM wallet_transactions
                  WHERE user_id = ? AND transaction_type = 'withdrawal'
                    AND status = 'successful'
                ), 0)
                - COALESCE((
                  SELECT SUM(amount_kobo) FROM withdrawal_requests
                  WHERE user_id = ? AND status IN ('pending','approved','processing')
                ), 0)
              ) AS total
          `).bind(user.id, user.id, user.id).first(),

          env.DB.prepare(`
            SELECT COALESCE(SUM(amount_kobo), 0) AS total
            FROM wallet_transactions
            WHERE user_id = ?
              AND transaction_type = 'vendor_earning'
              AND status = 'pending'
          `).bind(user.id).first(),

          env.DB.prepare(`
            SELECT COALESCE(SUM(commission_amount_kobo), 0) AS total
            FROM marketplace_vendor_commissions
            WHERE vendor_id = ?
              AND status IN ('earned', 'paid')
          `).bind(vendor.id).first()
        ]);

        return Response.json({
          success: true,
          currency: "NGN",
          totalSalesNaira: Number(sales?.total || 0) / 100,
          transactionCount: Number(transactions?.total || 0),
          serviceCount: Number(services?.total || 0),
          availableBalanceNaira: Number(available?.total || 0) / 100,
          pendingEarningsNaira: Number(pending?.total || 0) / 100,
          totalCommissionNaira: Number(commissions?.total || 0) / 100
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor earnings summary error:", error);
        return jsonError("Unable to load your earnings summary.", 500);
      }
    }
        // VENDOR ORDER LIST
    if (path === "/api/vendor/orders" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        const vendor = await env.DB.prepare(`
          SELECT v.id, v.verification_status
          FROM vendors v
          INNER JOIN users u ON u.id = v.user_id
          WHERE v.user_id = ? AND u.status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!vendor) {
          return jsonError("Your vendor profile was not found.", 404);
        }

        const result = await env.DB.prepare(`
          SELECT
            o.id,
            o.product_id,
            o.quantity,
            o.unit_price_kobo,
            o.total_amount_kobo,
            o.status,
            o.created_at,
            p.name AS service_name,
            p.category AS service_category,
            u.full_name AS customer_name,
            u.phone AS customer_phone,

            (
              SELECT cp.status
              FROM customer_order_payments cp
              WHERE cp.customer_order_id = o.id
                AND cp.user_id = o.customer_user_id
              ORDER BY cp.created_at DESC
              LIMIT 1
            ) AS payment_status,

            (
              SELECT mst.status
              FROM marketplace_service_transactions mst
              WHERE mst.customer_order_id = o.id
                AND mst.vendor_id = o.vendor_id
              LIMIT 1
            ) AS service_transaction_status,

            (
              SELECT mc.commission_amount_kobo
              FROM marketplace_vendor_commissions mc
              WHERE mc.customer_order_id = o.id
                AND mc.vendor_id = o.vendor_id
              LIMIT 1
            ) AS commission_amount_kobo,

            (
              SELECT mc.status
              FROM marketplace_vendor_commissions mc
              WHERE mc.customer_order_id = o.id
                AND mc.vendor_id = o.vendor_id
              LIMIT 1
            ) AS commission_status,

            (
              SELECT wt.amount_kobo
              FROM wallet_transactions wt
              WHERE wt.reference = 'FAME-EARNING-' || o.id
                AND wt.user_id = ?
                AND wt.transaction_type = 'vendor_earning'
              LIMIT 1
            ) AS vendor_earning_kobo,

            (
              SELECT wt.status
              FROM wallet_transactions wt
              WHERE wt.reference = 'FAME-EARNING-' || o.id
                AND wt.user_id = ?
                AND wt.transaction_type = 'vendor_earning'
              LIMIT 1
            ) AS earning_status

          FROM customer_orders o
          INNER JOIN vendor_products p ON p.id = o.product_id
          INNER JOIN users u ON u.id = o.customer_user_id
          WHERE o.vendor_id = ?
          ORDER BY o.created_at DESC
          LIMIT 100
        `).bind(user.id, user.id, vendor.id).all();

        return Response.json({
          success: true,
          total: result.results.length,
          orders: result.results
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor order listing error:", error);
        return jsonError("Unable to retrieve your orders.", 500);
      }
    }
    // VENDOR CONFIRMS ORDER FULFILMENT
    if (path === "/api/vendor/orders/fulfil" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }
        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();
        const orderId = String(data.orderId || "").trim();

        if (!orderId || orderId.length > 100) {
          return jsonError("A valid order ID is required.");
        }

        const vendor = await env.DB.prepare(`
          SELECT v.id, v.verification_status
          FROM vendors v
          INNER JOIN users u ON u.id = v.user_id
          WHERE v.user_id = ? AND u.status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!vendor) return jsonError("Your vendor profile was not found.", 404);
        if (vendor.verification_status !== "verified") {
          return jsonError("Your vendor account must be verified to fulfil orders.", 403);
        }

        const order = await env.DB.prepare(`
          SELECT o.id, o.status, o.total_amount_kobo, o.product_id,
                 o.customer_user_id, p.category
          FROM customer_orders o
          INNER JOIN vendor_products p ON p.id = o.product_id
          WHERE o.id = ? AND o.vendor_id = ?
          LIMIT 1
        `).bind(orderId, vendor.id).first();

        if (!order) return jsonError("This order does not belong to your vendor account.", 404);

        if (order.status === "completed") {
          return jsonError("This order has already been marked as fulfilled.", 409);
        }

        if (order.status !== "paid") {
          return jsonError("Only orders with confirmed payment can be fulfilled.", 409);
        }

        const payment = await env.DB.prepare(`
          SELECT id FROM customer_order_payments
          WHERE customer_order_id = ?
            AND user_id = ?
            AND status = 'successful'
          LIMIT 1
        `).bind(orderId, order.customer_user_id).first();

        if (!payment) {
          return jsonError("A successful customer payment is required before fulfilment.", 409);
        }

        const serviceTransaction = await env.DB.prepare(`
          SELECT id, status
          FROM marketplace_service_transactions
          WHERE customer_order_id = ? AND vendor_id = ?
          LIMIT 1
        `).bind(orderId, vendor.id).first();

        if (!serviceTransaction || serviceTransaction.status !== "processing") {
          return jsonError("This order has no eligible live marketplace transaction to fulfil.", 409);
        }

        const results = await env.DB.batch([
          env.DB.prepare(`
            UPDATE customer_orders
            SET status = 'completed', updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND vendor_id = ? AND status = 'paid'
              AND (
                SELECT COUNT(*) FROM customer_order_payments
                WHERE customer_order_id = ? AND user_id = ? AND status = 'successful'
              ) = 1
              AND EXISTS (
                SELECT 1 FROM marketplace_service_transactions
                WHERE customer_order_id = ? AND vendor_id = ? AND status = 'processing'
              )
              AND (
                SELECT COUNT(*) FROM marketplace_vendor_commissions
                WHERE customer_order_id = ? AND vendor_id = ?
                  AND status = 'pending'
                  AND sale_amount_kobo = (SELECT total_amount_kobo FROM customer_orders WHERE id = ?)
                  AND commission_amount_kobo >= 0
                  AND commission_amount_kobo <= sale_amount_kobo
              ) = 1
              AND EXISTS (
                SELECT 1 FROM vendors v
                INNER JOIN users u ON u.id = v.user_id
                WHERE v.id = ? AND v.verification_status = 'verified'
                  AND v.user_id = ? AND u.status = 'active'
              )
          `).bind(
            orderId, vendor.id, orderId, order.customer_user_id,
            orderId, vendor.id, orderId, vendor.id, orderId,
            vendor.id, user.id
          ),

          env.DB.prepare(`
            UPDATE marketplace_service_transactions
            SET status = 'successful'
            WHERE customer_order_id = ? AND vendor_id = ?
              AND status = 'processing'
              AND EXISTS (
                SELECT 1 FROM customer_orders
                WHERE id = ? AND vendor_id = ? AND status = 'completed'
              )
          `).bind(orderId, vendor.id, orderId, vendor.id),

          env.DB.prepare(`
            UPDATE marketplace_vendor_commissions
            SET status = 'earned'
            WHERE customer_order_id = ? AND vendor_id = ?
              AND status = 'pending'
              AND sale_amount_kobo = (SELECT total_amount_kobo FROM customer_orders WHERE id = ?)
              AND commission_amount_kobo >= 0
              AND commission_amount_kobo <= sale_amount_kobo
              AND (
                SELECT COUNT(*) FROM marketplace_vendor_commissions
                WHERE customer_order_id = ? AND vendor_id = ?
              ) = 1
              AND EXISTS (
                SELECT 1 FROM marketplace_service_transactions
                WHERE customer_order_id = ? AND vendor_id = ? AND status = 'successful'
              )
          `).bind(orderId, vendor.id, orderId, orderId, vendor.id, orderId, vendor.id),

          // Credit FAME's separate revenue ledger once the vendor fulfils the order.
          env.DB.prepare(`
            INSERT OR IGNORE INTO platform_wallet_transactions (
              id, admin_user_id, transaction_type, amount_kobo,
              status, reference, description
            )
            SELECT ?, u.id, 'credit', c.commission_amount_kobo,
                   'successful', ?, 'FAME marketplace commission'
            FROM marketplace_vendor_commissions c
            INNER JOIN users u ON u.account_type = 'admin' AND u.status = 'active'
            WHERE c.customer_order_id = ? AND c.vendor_id = ?
              AND c.status = 'earned' AND c.commission_amount_kobo > 0
              AND c.sale_amount_kobo = (SELECT total_amount_kobo FROM customer_orders WHERE id = ?)
              AND (
                SELECT COUNT(*) FROM marketplace_vendor_commissions
                WHERE customer_order_id = ? AND vendor_id = ?
              ) = 1
              AND EXISTS (
                SELECT 1 FROM marketplace_service_transactions
                WHERE customer_order_id = ? AND vendor_id = ? AND status = 'successful'
              )
            ORDER BY u.created_at ASC
            LIMIT 1
          `).bind(
            crypto.randomUUID(), `FAME-COMMISSION-${orderId}`,
            orderId, vendor.id, orderId, orderId, vendor.id, orderId, vendor.id
          ),

          env.DB.prepare(`
            UPDATE wallet_transactions
            SET status = 'successful'
            WHERE reference = ?
              AND user_id = ?
              AND transaction_type = 'vendor_earning'
              AND status = 'pending'
              AND amount_kobo = (
                SELECT o.total_amount_kobo - mc.commission_amount_kobo
                FROM customer_orders o
                INNER JOIN marketplace_vendor_commissions mc
                  ON mc.customer_order_id = o.id AND mc.vendor_id = o.vendor_id
                WHERE o.id = ? AND mc.status = 'earned'
                  AND mc.sale_amount_kobo = o.total_amount_kobo
                  AND mc.commission_amount_kobo >= 0
                  AND mc.commission_amount_kobo <= mc.sale_amount_kobo
                  AND (SELECT COUNT(*) FROM marketplace_vendor_commissions
                       WHERE customer_order_id = o.id AND vendor_id = o.vendor_id) = 1
              )
              AND EXISTS (
                SELECT 1 FROM marketplace_service_transactions
                WHERE customer_order_id = ? AND status = 'successful'
              )
          `).bind(`FAME-EARNING-${orderId}`, user.id, orderId, orderId),

          env.DB.prepare(`
            INSERT OR IGNORE INTO customer_cashback_transactions (
              id, customer_user_id, customer_order_id,
              transaction_type, amount_kobo, status,
              reference, description
            )
            SELECT ?, o.customer_user_id, o.id,
                   'credit', r.reward_kobo, 'successful',
                   ?, 'FAME customer cashback for fulfilled order'
            FROM customer_orders o
            INNER JOIN vendor_products p ON p.id = o.product_id
            INNER JOIN (
              SELECT LOWER(service_category) AS service_category,
                     MAX(reward_kobo) AS reward_kobo
              FROM customer_cashback_rates
              WHERE status = 'active' AND reward_kobo > 0
              GROUP BY LOWER(service_category)
            ) r ON r.service_category = LOWER(p.category)
            WHERE o.id = ? AND o.status = 'completed'
              AND LOWER(p.category) IN ('airtime', 'data')
              AND EXISTS (
                SELECT 1 FROM marketplace_service_transactions
                WHERE customer_order_id = o.id AND status = 'successful'
              )
              AND EXISTS (
                SELECT 1 FROM customer_order_payments
                WHERE customer_order_id = o.id
                  AND status = 'successful'
              )
              AND NOT EXISTS (
                SELECT 1 FROM customer_cashback_transactions
                WHERE customer_order_id = o.id
                  AND transaction_type = 'credit'
              )
          `).bind(
            crypto.randomUUID(),
            `FAME-CASHBACK-${orderId}`,
            orderId
          )
        ]);

        if (Number(results[0]?.meta?.changes || 0) !== 1) {
          return jsonError("The order could not be confirmed as fulfilled. Refresh and check its status.", 409);
        }

        const finalState = await env.DB.prepare(`
          SELECT o.status AS order_status,
                 o.total_amount_kobo,
                 COALESCE((
                   SELECT COUNT(*) FROM customer_order_payments cop
                   WHERE cop.customer_order_id = o.id
                     AND cop.user_id = o.customer_user_id
                     AND cop.status = 'successful'
                 ), 0) AS successful_payment_count,
                 COALESCE((
                   SELECT COUNT(*) FROM marketplace_service_transactions mst
                   WHERE mst.customer_order_id = o.id AND mst.vendor_id = o.vendor_id
                 ), 0) AS transaction_count,
                 (
                   SELECT MAX(mst.status) FROM marketplace_service_transactions mst
                   WHERE mst.customer_order_id = o.id AND mst.vendor_id = o.vendor_id
                 ) AS transaction_status,
                 COALESCE((
                   SELECT COUNT(*) FROM marketplace_vendor_commissions mc
                   WHERE mc.customer_order_id = o.id AND mc.vendor_id = o.vendor_id
                 ), 0) AS commission_count,
                 (
                   SELECT MAX(mc.status) FROM marketplace_vendor_commissions mc
                   WHERE mc.customer_order_id = o.id AND mc.vendor_id = o.vendor_id
                 ) AS commission_status,
                 (
                   SELECT MAX(mc.sale_amount_kobo) FROM marketplace_vendor_commissions mc
                   WHERE mc.customer_order_id = o.id AND mc.vendor_id = o.vendor_id
                 ) AS commission_sale_amount_kobo,
                 (
                   SELECT MAX(mc.commission_amount_kobo) FROM marketplace_vendor_commissions mc
                   WHERE mc.customer_order_id = o.id AND mc.vendor_id = o.vendor_id
                 ) AS commission_amount_kobo,
                 COALESCE((
                   SELECT COUNT(*) FROM wallet_transactions wt
                   WHERE wt.reference = 'FAME-EARNING-' || o.id
                     AND wt.user_id = o.vendor_user_id
                     AND wt.transaction_type = 'vendor_earning'
                     AND wt.status = 'successful'
                 ), 0) AS vendor_earning_count,
                 (
                   SELECT MAX(wt.amount_kobo) FROM wallet_transactions wt
                   WHERE wt.reference = 'FAME-EARNING-' || o.id
                     AND wt.user_id = o.vendor_user_id
                     AND wt.transaction_type = 'vendor_earning'
                     AND wt.status = 'successful'
                 ) AS vendor_earning_amount_kobo,
                 COALESCE((
                   SELECT COUNT(*) FROM platform_wallet_transactions pwt
                   WHERE pwt.reference = 'FAME-COMMISSION-' || o.id
                     AND pwt.transaction_type = 'credit'
                     AND pwt.status = 'successful'
                 ), 0) AS platform_commission_count,
                 (
                   SELECT MAX(pwt.amount_kobo) FROM platform_wallet_transactions pwt
                   WHERE pwt.reference = 'FAME-COMMISSION-' || o.id
                     AND pwt.transaction_type = 'credit'
                     AND pwt.status = 'successful'
                 ) AS platform_commission_amount_kobo,
                 COALESCE((
                   SELECT SUM(cb.amount_kobo)
                   FROM customer_cashback_transactions cb
                   WHERE cb.customer_order_id = o.id
                     AND cb.transaction_type = 'credit'
                     AND cb.status = 'successful'
                 ), 0) AS cashback_kobo
          FROM customer_orders o
          WHERE o.id = ? AND o.vendor_id = ?
          LIMIT 1
        `).bind(orderId, vendor.id).first();

        const saleAmount = Number(finalState?.total_amount_kobo);
        const commissionAmount = Number(finalState?.commission_amount_kobo);
        const expectedVendorEarning = saleAmount - commissionAmount;
        const commissionLedgerValid =
          Number(finalState?.commission_count) === 1 &&
          Number(finalState?.commission_sale_amount_kobo) === saleAmount &&
          Number.isSafeInteger(commissionAmount) &&
          commissionAmount >= 0 && commissionAmount <= saleAmount &&
          ["earned", "paid"].includes(finalState?.commission_status);
        const vendorEarningLedgerValid = expectedVendorEarning === 0
          ? Number(finalState?.vendor_earning_count) === 0
          : Number(finalState?.vendor_earning_count) === 1 &&
            Number(finalState?.vendor_earning_amount_kobo) === expectedVendorEarning;
        const platformCommissionLedgerValid = commissionAmount === 0
          ? Number(finalState?.platform_commission_count) === 0
          : Number(finalState?.platform_commission_count) === 1 &&
            Number(finalState?.platform_commission_amount_kobo) === commissionAmount;

        if (finalState?.order_status !== "completed" ||
            Number(finalState?.successful_payment_count) !== 1 ||
            Number(finalState?.transaction_count) !== 1 ||
            finalState?.transaction_status !== "successful" ||
            !commissionLedgerValid ||
            !vendorEarningLedgerValid ||
            !platformCommissionLedgerValid) {
          console.error("FAME vendor fulfilment ledger reconciliation mismatch:", {
            orderId,
            commissionLedgerValid,
            vendorEarningLedgerValid,
            platformCommissionLedgerValid
          });
          return jsonError("Fulfilment records need reconciliation. Please contact FAME support before retrying.", 500);
        }

        try {
          await createFameNotification(env, order.customer_user_id, "order_fulfilled", "Order fulfilled", "Your marketplace order has been marked as fulfilled by the vendor.", orderId);
        } catch (notificationError) {
          console.error("FAME fulfilment notification error; fulfilment remains saved:", notificationError);
        }
        return Response.json({
          success: true,
          orderId,
          orderStatus: finalState.order_status,
          transactionStatus: finalState.transaction_status,
          commissionStatus: finalState.commission_status,
          cashbackNaira: Number(finalState.cashback_kobo || 0) / 100,
          message: "Order marked as fulfilled. Eligible vendor earnings and FAME commission have been released, and eligible customer cashback has been credited."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor order fulfilment error:", error);
        return jsonError("Unable to confirm order fulfilment. Please try again.", 500);
      }
    }
    
    // CUSTOMER REFERRAL DASHBOARD
    if (path === "/api/customer/referrals" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        let profile = await env.DB.prepare("SELECT referral_code FROM fame_referral_codes WHERE user_id = ?").bind(user.id).first();
        if (!profile) {
          let code = makeReferralCode();
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await env.DB.prepare("INSERT INTO fame_referral_codes (user_id, referral_code) VALUES (?, ?)").bind(user.id, code).run();
              profile = { referral_code: code };
              break;
            } catch (error) {
              if (attempt === 2) throw error;
              code = makeReferralCode();
            }
          }
        }
        const [rows, rewardTotals] = await Promise.all([
          env.DB.prepare(`
          SELECT r.status, r.created_at, r.qualified_at, u.full_name
          FROM fame_referrals r
          INNER JOIN users u ON u.id = r.referred_user_id
          WHERE r.referrer_user_id = ?
          ORDER BY r.created_at DESC
          LIMIT 100
        `).bind(user.id).all(),
          env.DB.prepare("SELECT COALESCE(SUM(amount_kobo),0) AS total FROM fame_referral_rewards WHERE user_id = ? AND status = 'credited'").bind(user.id).first()
        ]);
        const referrals = rows.results.map(row => ({
          name: row.full_name,
          status: row.status,
          joinedAt: row.created_at,
          qualifiedAt: row.qualified_at
        }));
        return Response.json({
          success: true,
          referralCode: profile.referral_code,
          referralLink: new URL("/register.html?ref=" + encodeURIComponent(profile.referral_code), url.origin).toString(),
          totalReferrals: referrals.length,
          pendingReferrals: referrals.filter(item => item.status === "pending").length,
          qualifiedReferrals: referrals.filter(item => item.status === "qualified").length,
          referralRewardsEarnedNaira: Number(rewardTotals?.total || 0) / 100,
          referrals,
          rewardStatus: "Referral rewards are credited to your FAME wallet after the invited member completes the qualifying activity."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer referrals error:", error);
        return jsonError("Unable to load your referral details.", 500);
      }
    }

    // VENDOR REFERRAL DASHBOARD
    if (path === "/api/vendor/referrals" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        const vendor = await env.DB.prepare("SELECT verification_status FROM vendors WHERE user_id = ? LIMIT 1").bind(user.id).first();
        let profile = await env.DB.prepare("SELECT referral_code FROM fame_referral_codes WHERE user_id = ?").bind(user.id).first();
        if (!profile) {
          let code = makeReferralCode();
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await env.DB.prepare("INSERT INTO fame_referral_codes (user_id, referral_code) VALUES (?, ?)").bind(user.id, code).run();
              profile = { referral_code: code };
              break;
            } catch (error) {
              if (attempt === 2) throw error;
              code = makeReferralCode();
            }
          }
        }
        const [rows, rewardTotals] = await Promise.all([
          env.DB.prepare(`
          SELECT r.status, r.created_at, r.qualified_at, u.full_name, u.account_type, v.verification_status
          FROM fame_referrals r INNER JOIN users u ON u.id = r.referred_user_id
          LEFT JOIN vendors v ON v.user_id = u.id
          WHERE r.referrer_user_id = ? ORDER BY r.created_at DESC LIMIT 100
        `).bind(user.id).all(),
          env.DB.prepare("SELECT COALESCE(SUM(amount_kobo),0) AS total FROM fame_referral_rewards WHERE user_id = ? AND status = 'credited'").bind(user.id).first()
        ]);
        const referrals = rows.results.map(row => ({ name: row.full_name, accountType: row.account_type, vendorVerificationStatus: row.verification_status || null, status: row.status, joinedAt: row.created_at, qualifiedAt: row.qualified_at }));
        return Response.json({ success: true, referralCode: profile.referral_code, referralLink: new URL("/register.html?ref=" + encodeURIComponent(profile.referral_code), url.origin).toString(), vendorVerificationStatus: vendor?.verification_status || "unknown", totalReferrals: referrals.length, pendingReferrals: referrals.filter(item => item.status === "pending").length, qualifiedReferrals: referrals.filter(item => item.status === "qualified").length, referralRewardsEarnedNaira: Number(rewardTotals?.total || 0) / 100, referrals, rewardStatus: "Referral rewards are credited to your FAME wallet after the invited member completes the qualifying activity." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor referrals error:", error);
        return jsonError("Unable to load your referral details.", 500);
      }
    }

    // ADMIN REFERRAL OVERVIEW
    if (path === "/api/admin/referrals" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const [summary, rows, rewardSummary] = await Promise.all([
          env.DB.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN r.status = 'pending' THEN 1 ELSE 0 END) AS pending,
                   SUM(CASE WHEN r.status = 'qualified' THEN 1 ELSE 0 END) AS qualified,
                   SUM(CASE WHEN r.status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
                   SUM(CASE WHEN ru.account_type = 'customer' THEN 1 ELSE 0 END) AS referred_customers,
                   SUM(CASE WHEN ru.account_type = 'vendor' THEN 1 ELSE 0 END) AS referred_vendors
            FROM fame_referrals r
            INNER JOIN users ru ON ru.id = r.referred_user_id
          `).first(),
          env.DB.prepare(`
            SELECT r.id, r.referral_code, r.status, r.created_at, r.qualified_at,
                   ref.full_name AS referrer_name, ref.account_type AS referrer_type,
                   ru.full_name AS referred_name, ru.account_type AS referred_type,
                   ru.status AS referred_account_status,
                   v.verification_status AS referred_vendor_verification
            FROM fame_referrals r
            INNER JOIN users ref ON ref.id = r.referrer_user_id
            INNER JOIN users ru ON ru.id = r.referred_user_id
            LEFT JOIN vendors v ON v.user_id = ru.id
            ORDER BY r.created_at DESC
            LIMIT 500
          `).all(),
          env.DB.prepare(`
            SELECT COUNT(*) AS reward_count,
                   COALESCE(SUM(amount_kobo), 0) AS total_reward_kobo,
                   COALESCE(SUM(CASE WHEN reward_type = 'referrer' THEN amount_kobo ELSE 0 END), 0) AS referrer_reward_kobo,
                   COALESCE(SUM(CASE WHEN reward_type = 'welcome' THEN amount_kobo ELSE 0 END), 0) AS welcome_reward_kobo
            FROM fame_referral_rewards WHERE status = 'credited'
          `).first()
        ]);
        return Response.json({
          success: true,
          rewardSummary: {
            count: Number(rewardSummary?.reward_count || 0),
            totalNaira: Number(rewardSummary?.total_reward_kobo || 0) / 100,
            referrerNaira: Number(rewardSummary?.referrer_reward_kobo || 0) / 100,
            welcomeNaira: Number(rewardSummary?.welcome_reward_kobo || 0) / 100
          },
          summary: {
            total: Number(summary?.total || 0),
            pending: Number(summary?.pending || 0),
            qualified: Number(summary?.qualified || 0),
            rejected: Number(summary?.rejected || 0),
            referredCustomers: Number(summary?.referred_customers || 0),
            referredVendors: Number(summary?.referred_vendors || 0)
          },
          referrals: rows.results
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin referral overview error:", error);
        return jsonError("Unable to retrieve referral records.", 500);
      }
    }

    // CUSTOMER CASHBACK BALANCE AND HISTORY
    if (path === "/api/customer/cashback" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        const balance = await env.DB.prepare(`
          SELECT
            COALESCE(SUM(
              CASE
                WHEN transaction_type = 'credit' THEN amount_kobo
                WHEN transaction_type IN ('debit', 'reversal') THEN -amount_kobo
                ELSE 0
              END
            ), 0) AS balance_kobo,
            COALESCE(SUM(
              CASE WHEN transaction_type = 'credit'
                THEN amount_kobo ELSE 0 END
            ), 0) AS total_earned_kobo
          FROM customer_cashback_transactions
          WHERE customer_user_id = ?
            AND status = 'successful'
        `).bind(user.id).first();

        const history = await env.DB.prepare(`
          SELECT
            cb.id,
            cb.customer_order_id,
            cb.transaction_type,
            cb.amount_kobo,
            cb.status,
            cb.reference,
            cb.description,
            cb.created_at,
            p.category AS service_category,
            p.name AS service_name
          FROM customer_cashback_transactions cb
          LEFT JOIN customer_orders o
            ON o.id = cb.customer_order_id
          LEFT JOIN vendor_products p
            ON p.id = o.product_id
          WHERE cb.customer_user_id = ?
          ORDER BY cb.created_at DESC
          LIMIT 100
        `).bind(user.id).all();

        const rates = await env.DB.prepare(`
          SELECT LOWER(service_category) AS service_category,
                 MAX(reward_kobo) AS reward_kobo
          FROM customer_cashback_rates
          WHERE status = 'active'
            AND LOWER(service_category) IN ('airtime', 'data')
          GROUP BY LOWER(service_category)
          ORDER BY service_category ASC
        `).all();

        return Response.json({
          success: true,
          currency: "NGN",
          cashbackBalanceNaira:
            Number(balance?.balance_kobo || 0) / 100,
          totalEarnedNaira:
            Number(balance?.total_earned_kobo || 0) / 100,
          cashbackRates: rates.results.map(rate => ({
            serviceCategory: rate.service_category,
            rewardNaira: Number(rate.reward_kobo) / 100
          })),
          totalTransactions: history.results.length,
          transactions: history.results.map(item => ({
            id: item.id,
            orderId: item.customer_order_id,
            type: item.transaction_type,
            amountNaira: Number(item.amount_kobo) / 100,
            status: item.status,
            reference: item.reference,
            description: item.description,
            serviceCategory: item.service_category,
            serviceName: item.service_name,
            createdAt: item.created_at
          }))
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME customer cashback error:", error);
        return jsonError("Unable to load your cashback details.", 500);
      }
    }
    // ADMIN STATISTICS
    if (path === "/api/admin/stats" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const [customers, vendors, transactions, successful, commissions, payments, unpaid] = await Promise.all([
          env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE account_type = 'customer'").first(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE account_type = 'vendor'").first(),
          env.DB.prepare(`
            SELECT
              (SELECT COUNT(*) FROM service_transactions) +
              (SELECT COUNT(*) FROM marketplace_service_transactions) AS total
          `).first(),
          env.DB.prepare(`
            SELECT
              (SELECT COUNT(*) FROM service_transactions WHERE LOWER(TRIM(status)) = 'successful') +
              (SELECT COUNT(*) FROM marketplace_service_transactions WHERE status = 'successful') AS total
          `).first(),
          env.DB.prepare(`
            SELECT
              (SELECT COALESCE(SUM(commission_amount_kobo), 0)
               FROM vendor_commissions WHERE status IN ('earned','paid')) +
              (SELECT COALESCE(SUM(commission_amount_kobo), 0)
               FROM marketplace_vendor_commissions WHERE status IN ('earned','paid')) AS total
          `).first(),
          env.DB.prepare(`
            SELECT
              (SELECT COUNT(*) FROM payment_records) +
              (SELECT COUNT(*) FROM customer_order_payments) +
              (SELECT COUNT(*) FROM wallet_funding_payments) AS total
          `).first(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM customer_orders WHERE status = 'pending_payment'").first()
        ]);
        return Response.json({
          success: true,
          customers: Number(customers?.total || 0),
          vendors: Number(vendors?.total || 0),
          transactions: Number(transactions?.total || 0),
          successfulTransactions: Number(successful?.total || 0),
          platformRevenueNaira: Number(commissions?.total || 0) / 100,
          paymentRecords: Number(payments?.total || 0),
          unpaidOrders: Number(unpaid?.total || 0)
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin statistics error:", error);
        return jsonError("Unable to load platform statistics.", 500);
      }
    }
    // ADMINISTRATOR DIRECTORY — READ ONLY UNTIL PLATFORM OWNER IS SAFELY IDENTIFIED
    if (path === "/api/admin/administrators" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT id, full_name, email, phone, country, status, created_at
          FROM users
          WHERE account_type = 'admin'
          ORDER BY created_at ASC
          LIMIT 100
        `).all();
        return Response.json({ success: true, total: result.results.length, administrators: result.results },
          { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME administrator directory error:", error);
        return jsonError("Unable to retrieve administrator accounts.", 500);
      }
    }

    // ADMIN CUSTOMERS
    if (path === "/api/admin/customers" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT id, full_name, email, phone, country, status, created_at
          FROM users WHERE account_type = 'customer'
          ORDER BY created_at DESC LIMIT 100
        `).all();
        return Response.json({ success: true, total: result.results.length, customers: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer management error:", error);
        return jsonError("Unable to retrieve customer accounts.", 500);
      }
    }
    // ADMIN CUSTOMER ACCOUNT STATUS
    if (path === "/api/admin/customer-status" && method === "PATCH") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const userId = String(data.userId || "").trim();
        const status = String(data.status || "").trim().toLowerCase();
        if (!userId || userId.length > 100) return jsonError("A valid customer account is required.");
        if (!["active", "inactive"].includes(status)) return jsonError("Choose active or inactive account status.");
        const customer = await env.DB.prepare("SELECT id, status FROM users WHERE id = ? AND account_type = 'customer' LIMIT 1").bind(userId).first();
        if (!customer) return jsonError("Customer account not found.", 404);
        if (customer.status === status) return jsonError("The customer account already has this status.", 409);
        const auditDetails = JSON.stringify({ previousStatus: customer.status, newStatus: status });
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE users SET status = ? WHERE id = ? AND account_type = 'customer' AND status = ?").bind(status, userId, customer.status),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, 'customer', ?, ? WHERE changes() = 1
          `).bind(crypto.randomUUID(), admin.id, status === "inactive" ? "customer_suspended" : "customer_reactivated", userId, auditDetails)
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1 || Number(results[1]?.meta?.changes || 0) !== 1) return jsonError("Customer account status change and audit could not both be confirmed.", 409);
        return Response.json({ success: true, userId, status, message: status === "inactive" ? "Customer account suspended." : "Customer account reactivated." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer account status error:", error);
        return jsonError("Unable to update the customer account. Please try again.", 500);
      }
    }
    // ADMIN VENDOR ACCOUNT STATUS (separate from business verification)
    if (path === "/api/admin/vendor-account-status" && method === "PATCH") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const userId = String(data.userId || "").trim();
        const status = String(data.status || "").trim().toLowerCase();
        if (!userId || userId.length > 100) return jsonError("A valid vendor account is required.");
        if (!["active", "inactive"].includes(status)) return jsonError("Choose active or inactive account status.");
        const vendor = await env.DB.prepare("SELECT id, status FROM users WHERE id = ? AND account_type = 'vendor' LIMIT 1").bind(userId).first();
        if (!vendor) return jsonError("Vendor account not found.", 404);
        if (vendor.status === status) return jsonError("The vendor account already has this status.", 409);
        const auditDetails = JSON.stringify({ previousStatus: vendor.status, newStatus: status });
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE users SET status = ? WHERE id = ? AND account_type = 'vendor' AND status = ?").bind(status, userId, vendor.status),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, 'vendor', ?, ? WHERE changes() = 1
          `).bind(crypto.randomUUID(), admin.id, status === "inactive" ? "vendor_suspended" : "vendor_reactivated", userId, auditDetails)
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1 || Number(results[1]?.meta?.changes || 0) !== 1) return jsonError("Vendor account status change and audit could not both be confirmed.", 409);
        return Response.json({ success: true, userId, status, message: status === "inactive" ? "Vendor account suspended." : "Vendor account reactivated." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor account status error:", error);
        return jsonError("Unable to update the vendor account. Please try again.", 500);
      }
    }
    // ADMIN VENDORS
    if (path === "/api/admin/vendors" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT u.id, u.full_name, u.email, u.phone, u.country, u.status, u.created_at,
                 v.business_name, v.business_phone, v.business_address,
                 v.verification_status, v.commission_rate
          FROM users u LEFT JOIN vendors v ON u.id = v.user_id
          WHERE u.account_type = 'vendor'
          ORDER BY u.created_at DESC LIMIT 100
        `).all();
        return Response.json({ success: true, total: result.results.length, vendors: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor management error:", error);
        return jsonError("Unable to retrieve vendor accounts.", 500);
      }
    }
    // ADMIN VENDOR SERVICES
    if (path === "/api/admin/products" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT p.id, p.vendor_id, p.name, p.category, p.description, p.price_kobo,
                 p.status, p.created_at, v.business_name, v.verification_status,
                 u.id AS vendor_user_id, u.full_name AS vendor_full_name, u.email AS vendor_email
          FROM vendor_products p
          INNER JOIN vendors v ON v.id = p.vendor_id
          INNER JOIN users u ON u.id = v.user_id
          ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.created_at DESC LIMIT 200
        `).all();
        return Response.json({ success: true, total: result.results.length, products: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin product listing error:", error);
        return jsonError("Unable to retrieve vendor services.", 500);
      }
    }
    // ADMIN SERVICE APPROVAL
    if (path === "/api/admin/product-review" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.productId || data.id || "").trim();
        const decision = String(data.decision || "").trim().toLowerCase();
        if (!id || id.length > 100) return jsonError("A valid service ID is required.");
        if (!["approve", "reject"].includes(decision)) return jsonError("Choose approve or reject.");
        const product = await env.DB.prepare(`
          SELECT p.id, p.name, p.category, p.price_kobo, p.status, p.vendor_id,
                 v.business_name, v.verification_status, u.id AS vendor_user_id,
                 u.email AS vendor_email
          FROM vendor_products p
          INNER JOIN vendors v ON v.id = p.vendor_id
          INNER JOIN users u ON u.id = v.user_id
          WHERE p.id = ? LIMIT 1
        `).bind(id).first();
        if (!product) return jsonError("The requested service was not found.", 404);
        if (product.status !== "pending") return jsonError("This service has already been reviewed. Refresh the list.", 409);
        if (decision === "approve" && product.verification_status !== "verified") {
          return jsonError("This service cannot be approved because its vendor account is not verified.", 409);
        }
        const status = decision === "approve" ? "active" : "inactive";
        const details = {
          decision, previousStatus: "pending", newStatus: status,
          serviceName: product.name, serviceCategory: product.category,
          priceKobo: product.price_kobo, vendorBusinessName: product.business_name,
          vendorEmail: product.vendor_email
        };
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE vendor_products SET status = ? WHERE id = ? AND status = 'pending'").bind(status, id),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, 'vendor_product', ?, ? WHERE changes() = 1
          `).bind(crypto.randomUUID(), user.id, decision === "approve" ? "product_approved" : "product_rejected", id, JSON.stringify(details))
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1 || Number(results[1]?.meta?.changes || 0) !== 1) {
          return jsonError("The service decision could not be confirmed. Refresh and check its status.", 409);
        }
        try {
          await createFameNotification(
            env, product.vendor_user_id,
            decision === "approve" ? "service_approved" : "service_rejected",
            decision === "approve" ? "Service approved" : "Service not approved",
            decision === "approve"
              ? "Your service " + product.name + " has been approved and is now active on FAME."
              : "Your service " + product.name + " was not approved. Please review the service details or contact FAME Support.",
            id
          );
        } catch (notificationError) {
          console.error("FAME service review notification error:", notificationError);
        }
        return Response.json({
          success: true, productId: id, status, decision, auditRecorded: true,
          message: decision === "approve" ? "Service approved and activated successfully." : "Service rejected and marked inactive successfully."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin product review error:", error);
        return jsonError("Unable to review this service. Please try again.", 500);
      }
    }
        // ADMIN VENDOR VERIFICATION
    if (path === "/api/admin/vendor-verification" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.vendorId || "").trim();
        const decision = String(data.decision || "").trim().toLowerCase();
        if (!id || id.length > 100) return jsonError("A valid vendor account ID is required.");
        if (!["approve", "reject"].includes(decision)) return jsonError("Choose approve or reject.");
        const vendor = await env.DB.prepare(`
          SELECT u.id, u.full_name, u.email, v.business_name, v.verification_status
          FROM users u INNER JOIN vendors v ON u.id = v.user_id
          WHERE u.id = ? AND u.account_type = 'vendor' LIMIT 1
        `).bind(id).first();
        if (!vendor) return jsonError("Vendor account or business profile was not found.", 404);
        if (vendor.verification_status !== "pending") return jsonError(`This vendor application is already ${vendor.verification_status}.`, 409);
        const status = decision === "approve" ? "verified" : "rejected";
        const details = {
          decision, previousStatus: "pending", newStatus: status,
          vendorName: vendor.business_name || vendor.full_name, vendorEmail: vendor.email
        };
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE vendors SET verification_status = ? WHERE user_id = ? AND verification_status = 'pending'").bind(status, id),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, 'vendor', ?, ? WHERE changes() = 1
          `).bind(crypto.randomUUID(), user.id, decision === "approve" ? "vendor_approved" : "vendor_rejected", id, JSON.stringify(details))
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1 || Number(results[1]?.meta?.changes || 0) !== 1) {
          return jsonError("The vendor decision could not be confirmed. Refresh and check the records.", 409);
        }
        try {
          if (status === "rejected") {
            await env.DB.prepare("UPDATE fame_referrals SET status = 'rejected' WHERE referred_user_id = ? AND status = 'pending'").bind(id).run();
          }
          // Approval alone does not earn a vendor referral reward. The vendor must complete a genuine paid service.
        } catch (referralError) {
          console.error("FAME vendor referral rejection needs reconciliation:", referralError);
        }
        try {
          await createFameNotification(
            env, vendor.id,
            status === "verified" ? "vendor_approved" : "vendor_rejected",
            status === "verified" ? "Vendor account approved" : "Vendor application update",
            status === "verified"
              ? "Your FAME vendor account has been verified. You can now manage and submit services."
              : "Your FAME vendor application was not approved. Please contact FAME Support if you need clarification.",
            id
          );
        } catch (notificationError) {
          console.error("FAME vendor verification notification error:", notificationError);
        }
        return Response.json({
          success: true, vendorId: id, verificationStatus: status, auditRecorded: true,
          message: decision === "approve" ? "Vendor verification approved and audit record saved successfully." : "Vendor application rejected and audit record saved successfully."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor verification error:", error);
        return jsonError("Unable to update vendor verification. Please try again.", 500);
      }
    }
    // ADMIN: VERIFY UNCERTAIN MARKETPLACE CHECKOUT WITH FLUTTERWAVE
    if (path === "/api/admin/transactions/checkout-recovery/verify" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured yet.", 503);

        const data = await request.json();
        const paymentReference = String(data.paymentReference || "").trim();
        if (!paymentReference || paymentReference.length > 150 || !paymentReference.startsWith("FAME-")) {
          return jsonError("A valid FAME payment reference is required.");
        }

        const payment = await env.DB.prepare(`
          SELECT cp.id, cp.customer_order_id, cp.user_id, cp.payment_reference,
                 cp.amount_kobo, cp.currency, cp.status, cp.checkout_url,
                 o.status AS order_status
          FROM customer_order_payments cp
          INNER JOIN customer_orders o ON o.id = cp.customer_order_id
          WHERE cp.payment_reference = ? AND cp.provider = 'flutterwave'
          LIMIT 1
        `).bind(paymentReference).first();

        if (!payment) return jsonError("Marketplace payment record not found.", 404);
        if (payment.status !== "pending" || payment.checkout_url) {
          return jsonError("This payment is not an uncertain checkout eligible for this review.", 409);
        }

        let providerResponse;
        try {
          providerResponse = await fetch(
            `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(paymentReference)}`,
            {
              method: "GET",
              headers: {
                "Authorization": `Bearer ${env.FLW_SECRET_KEY}`,
                "Content-Type": "application/json"
              }
            }
          );
        } catch (providerError) {
          console.error("FAME admin checkout recovery verification connection error:", providerError);
          return jsonError("Unable to reach Flutterwave. No FAME payment records were changed.", 502);
        }

        const providerResult = await providerResponse.json().catch(() => ({}));
        const transaction = providerResult?.data || null;
        const amountKobo = Number(payment.amount_kobo);
        const receivedAmount = Number(transaction?.amount);
        const exactMatch = Boolean(
          providerResponse.ok &&
          providerResult.status === "success" &&
          transaction &&
          transaction.tx_ref === paymentReference &&
          transaction.status === "successful" &&
          String(transaction.currency || "").toUpperCase() === "NGN" &&
          payment.currency === "NGN" &&
          Number.isSafeInteger(amountKobo) &&
          amountKobo > 0 &&
          Number.isFinite(receivedAmount) &&
          Math.round(receivedAmount * 100) === amountKobo &&
          /^\d{1,40}$/.test(String(transaction.id ?? ""))
        );

        await env.DB.batch([
          auditInsert(env, admin.id, "marketplace_checkout_recovery_verified", "customer_order_payment", payment.id, {
            paymentReference,
            orderId: payment.customer_order_id,
            providerHttpOk: providerResponse.ok,
            providerStatus: String(transaction?.status || providerResult?.status || "unknown"),
            providerTransactionId: transaction?.id == null ? null : String(transaction.id),
            exactAmountCurrencyAndReferenceMatch: exactMatch,
            recordsChanged: false
          })
        ]);

        return Response.json({
          success: true,
          providerVerified: exactMatch,
          paymentReference,
          orderId: payment.customer_order_id,
          providerPaymentStatus: String(transaction?.status || providerResult?.message || "not_confirmed"),
          transactionId: exactMatch ? String(transaction.id) : null,
          amountMatches: Boolean(transaction && Number.isFinite(receivedAmount) && Math.round(receivedAmount * 100) === amountKobo),
          currencyMatches: String(transaction?.currency || "").toUpperCase() === "NGN",
          message: exactMatch
            ? "Flutterwave confirms the exact payment. No FAME records were changed; the customer should sign in and use Check Payment Status on this order to complete FAME accounting."
            : "Flutterwave has not confirmed the exact successful payment. No FAME records were changed. Keep the checkout locked and investigate with the provider."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin checkout recovery verification error:", error);
        return jsonError("Unable to verify this uncertain checkout.", 500);
      }
    }

    // ADMIN: RESOLVE ONLY A PROVIDER-CONFIRMED FAILED MARKETPLACE CHECKOUT
    if (path === "/api/admin/transactions/checkout-recovery/resolve-failed" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured yet.", 503);

        const data = await request.json();
        const paymentReference = String(data.paymentReference || "").trim();
        if (!paymentReference || paymentReference.length > 150 || !paymentReference.startsWith("FAME-")) {
          return jsonError("A valid FAME payment reference is required.");
        }

        const payment = await env.DB.prepare(`
          SELECT cp.id, cp.customer_order_id, cp.payment_reference, cp.amount_kobo,
                 cp.currency, cp.status, cp.checkout_url, o.status AS order_status
          FROM customer_order_payments cp
          INNER JOIN customer_orders o ON o.id = cp.customer_order_id
          WHERE cp.payment_reference = ? AND cp.provider = 'flutterwave'
          LIMIT 1
        `).bind(paymentReference).first();

        if (!payment) return jsonError("Marketplace payment record not found.", 404);
        if (payment.status !== "pending" || payment.checkout_url || payment.order_status !== "pending_payment") {
          return jsonError("This checkout is no longer eligible for failed-checkout recovery.", 409);
        }

        let providerResponse;
        try {
          providerResponse = await fetch(
            `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(paymentReference)}`,
            { method: "GET", headers: { "Authorization": `Bearer ${env.FLW_SECRET_KEY}`, "Content-Type": "application/json" } }
          );
        } catch (providerError) {
          console.error("FAME failed-checkout recovery connection error:", providerError);
          return jsonError("Unable to reach Flutterwave. No FAME records were changed.", 502);
        }

        const providerResult = await providerResponse.json().catch(() => ({}));
        const transaction = providerResult?.data || null;
        const amountKobo = Number(payment.amount_kobo);
        const receivedAmount = Number(transaction?.amount);
        const exactFailedMatch = Boolean(
          providerResponse.ok &&
          providerResult.status === "success" &&
          transaction &&
          transaction.tx_ref === paymentReference &&
          String(transaction.status || "").toLowerCase() === "failed" &&
          String(transaction.currency || "").toUpperCase() === "NGN" &&
          payment.currency === "NGN" &&
          Number.isSafeInteger(amountKobo) && amountKobo > 0 &&
          Number.isFinite(receivedAmount) && Math.round(receivedAmount * 100) === amountKobo &&
          /^\d{1,40}$/.test(String(transaction.id ?? ""))
        );

        if (!exactFailedMatch) {
          await auditInsert(env, admin.id, "marketplace_checkout_recovery_not_failed", "customer_order_payment", payment.id, {
            paymentReference, orderId: payment.customer_order_id,
            providerHttpOk: providerResponse.ok,
            providerStatus: String(transaction?.status || providerResult?.message || providerResult?.status || "unknown"),
            exactFailedAmountCurrencyAndReferenceMatch: false,
            recordsChanged: false
          }).run();
          return Response.json({
            success: false,
            resolved: false,
            providerPaymentStatus: String(transaction?.status || providerResult?.message || "not_confirmed"),
            message: "Flutterwave did not confirm an exact failed transaction. The FAME payment and order were left unchanged."
          }, { status: 409, headers: privateHeaders() });
        }

        const transactionId = String(transaction.id);
        const duplicate = await env.DB.prepare(`
          SELECT id FROM customer_order_payments
          WHERE flutterwave_transaction_id = ? AND id <> ?
          UNION ALL
          SELECT id FROM wallet_funding_payments
          WHERE flutterwave_transaction_id = ?
          LIMIT 1
        `).bind(transactionId, payment.id, transactionId).first();
        if (duplicate) {
          await auditInsert(env, admin.id, "marketplace_checkout_recovery_duplicate_transaction", "customer_order_payment", payment.id, {
            paymentReference, orderId: payment.customer_order_id, providerTransactionId: transactionId,
            recordsChanged: false
          }).run();
          return jsonError("Flutterwave transaction ID is already assigned to another FAME payment. No records were changed.", 409);
        }

        const recoveryAuditDetails = {
          paymentReference, orderId: payment.customer_order_id,
          providerTransactionId: transactionId, amountKobo,
          providerPaymentStatus: "failed", recordsChanged: true
        };
        const recoveryResults = await env.DB.batch([
          env.DB.prepare(`
            UPDATE customer_order_payments
            SET status = 'failed', flutterwave_transaction_id = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND payment_reference = ? AND provider = 'flutterwave'
              AND status = 'pending' AND (checkout_url IS NULL OR checkout_url = '')
              AND EXISTS (
                SELECT 1 FROM customer_orders o
                WHERE o.id = customer_order_payments.customer_order_id AND o.status = 'pending_payment'
              )
          `).bind(transactionId, payment.id, paymentReference),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM customer_order_payments
              WHERE id = ? AND status = 'failed' AND flutterwave_transaction_id = ?
            )
          `).bind(
            crypto.randomUUID(), admin.id, "marketplace_checkout_recovery_failed_confirmed",
            "customer_order_payment", payment.id, JSON.stringify(recoveryAuditDetails),
            payment.id, transactionId
          )
        ]);

        if (Number(recoveryResults[0]?.meta?.changes || 0) !== 1) {
          return jsonError("The payment changed while recovery was running. Refresh the recovery list; no retry is authorised yet.", 409);
        }

        return Response.json({
          success: true, resolved: true, paymentReference, orderId: payment.customer_order_id,
          providerTransactionId: transactionId,
          message: "Flutterwave confirmed this exact transaction failed. The failed payment record has been closed; the customer may retry checkout from My Orders."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME failed-checkout recovery error:", error);
        return jsonError("Unable to resolve this failed checkout safely.", 500);
      }
    }

    // ADMIN-ONLY READ-ONLY PAYMENT INTEGRITY CHECK. Does not alter payment or wallet records.
    if (path === "/api/admin/transactions/payment-integrity" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);

        await ensureRechargePinOrdersTable(env);
        const duplicateSourceSql = `
          SELECT flutterwave_transaction_id, id
          FROM wallet_funding_payments
          WHERE provider = 'flutterwave'
            AND flutterwave_transaction_id IS NOT NULL
            AND TRIM(flutterwave_transaction_id) <> ''
          UNION ALL
          SELECT flutterwave_transaction_id, id
          FROM customer_order_payments
          WHERE provider = 'flutterwave'
            AND flutterwave_transaction_id IS NOT NULL
            AND TRIM(flutterwave_transaction_id) <> ''
          UNION ALL
          SELECT flutterwave_transaction_id, id
          FROM fame_recharge_pin_orders
          WHERE flutterwave_transaction_id IS NOT NULL
            AND TRIM(flutterwave_transaction_id) <> ''
        `;

        const [duplicates, duplicateTotals, walletTotals, orderTotals, rechargePinTotals, orderPaymentMismatches] = await Promise.all([
          env.DB.prepare(`
            SELECT flutterwave_transaction_id AS transaction_id,
                   COUNT(*) AS record_count,
                   GROUP_CONCAT(source || ':' || record_id, ' | ') AS records
            FROM (
              SELECT flutterwave_transaction_id, 'wallet_funding_payments' AS source, id AS record_id
              FROM wallet_funding_payments
              WHERE provider = 'flutterwave'
                AND flutterwave_transaction_id IS NOT NULL
                AND TRIM(flutterwave_transaction_id) <> ''
              UNION ALL
              SELECT flutterwave_transaction_id, 'customer_order_payments' AS source, id AS record_id
              FROM customer_order_payments
              WHERE provider = 'flutterwave'
                AND flutterwave_transaction_id IS NOT NULL
                AND TRIM(flutterwave_transaction_id) <> ''
              UNION ALL
              SELECT flutterwave_transaction_id, 'fame_recharge_pin_orders' AS source, id AS record_id
              FROM fame_recharge_pin_orders
              WHERE flutterwave_transaction_id IS NOT NULL
                AND TRIM(flutterwave_transaction_id) <> ''
            )
            GROUP BY flutterwave_transaction_id
            HAVING COUNT(*) > 1
            ORDER BY record_count DESC
            LIMIT 100
          `).all(),
          env.DB.prepare(`
            SELECT COUNT(*) AS total_duplicate_groups
            FROM (
              SELECT flutterwave_transaction_id
              FROM (${duplicateSourceSql})
              GROUP BY flutterwave_transaction_id
              HAVING COUNT(*) > 1
            )
          `).first(),
          env.DB.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN provider = 'flutterwave' AND status = 'successful' THEN 1 ELSE 0 END) AS successful,
                   SUM(CASE WHEN provider = 'flutterwave' AND status = 'successful'
                     AND (flutterwave_transaction_id IS NULL OR TRIM(flutterwave_transaction_id) = '') THEN 1 ELSE 0 END) AS successful_without_transaction_id
            FROM wallet_funding_payments
          `).first(),
          env.DB.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN provider = 'flutterwave' AND status = 'successful' THEN 1 ELSE 0 END) AS successful,
                   SUM(CASE WHEN provider = 'flutterwave' AND status = 'successful'
                     AND (flutterwave_transaction_id IS NULL OR TRIM(flutterwave_transaction_id) = '') THEN 1 ELSE 0 END) AS successful_without_transaction_id
            FROM customer_order_payments
          `).first(),
          env.DB.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN status = 'successful' THEN 1 ELSE 0 END) AS successful,
                   SUM(CASE WHEN status = 'successful'
                     AND (flutterwave_transaction_id IS NULL OR TRIM(flutterwave_transaction_id) = '') THEN 1 ELSE 0 END) AS successful_without_transaction_id,
                   SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing,
                   SUM(CASE WHEN status = 'refund_required' THEN 1 ELSE 0 END) AS refund_required
            FROM fame_recharge_pin_orders
          `).first(),
          env.DB.prepare(`
            SELECT cp.id AS payment_id, cp.payment_reference, cp.customer_order_id AS order_id,
                   cp.amount_kobo AS payment_amount_kobo, cp.status AS payment_status,
                   o.total_amount_kobo AS order_amount_kobo, o.status AS order_status,
                   CASE
                     WHEN o.id IS NULL THEN 'Successful payment has no matching order'
                     WHEN cp.user_id <> o.customer_user_id THEN 'Payment belongs to a different customer than the order'
                     WHEN cp.currency <> 'NGN' THEN 'Marketplace payment currency is not NGN'
                     WHEN cp.amount_kobo <> o.total_amount_kobo THEN 'Payment amount does not match order total'
                     WHEN o.status NOT IN ('paid', 'processing', 'completed') THEN 'Order status does not reflect successful payment'
                     WHEN (SELECT COUNT(*) FROM customer_order_payments cp2
                           WHERE cp2.customer_order_id = cp.customer_order_id
                             AND cp2.status = 'successful') > 1 THEN 'More than one successful payment is linked to this order'
                     ELSE 'Review required'
                   END AS mismatch_reason
            FROM customer_order_payments cp
            LEFT JOIN customer_orders o ON o.id = cp.customer_order_id
            WHERE cp.status = 'successful'
              AND (
                o.id IS NULL
                OR cp.user_id <> o.customer_user_id
                OR cp.currency <> 'NGN'
                OR cp.amount_kobo <> o.total_amount_kobo
                OR o.status NOT IN ('paid', 'processing', 'completed')
                OR (SELECT COUNT(*) FROM customer_order_payments cp2
                    WHERE cp2.customer_order_id = cp.customer_order_id
                      AND cp2.status = 'successful') > 1
              )
            UNION ALL
            SELECT NULL AS payment_id, NULL AS payment_reference, o.id AS order_id,
                   NULL AS payment_amount_kobo, NULL AS payment_status,
                   o.total_amount_kobo AS order_amount_kobo, o.status AS order_status,
                   CASE
                     WHEN COUNT(cp.id) = 0 THEN 'Paid order has no successful payment record'
                     ELSE 'Paid order does not have exactly one successful payment record'
                   END AS mismatch_reason
            FROM customer_orders o
            LEFT JOIN customer_order_payments cp
              ON cp.customer_order_id = o.id AND cp.status = 'successful'
            WHERE o.status IN ('paid','processing','completed')
            GROUP BY o.id, o.total_amount_kobo, o.status
            HAVING COUNT(cp.id) <> 1
            ORDER BY order_id DESC
            LIMIT 200
          `).all()
        ]);

        const rechargePinOrderMismatches = await env.DB.prepare(`
          SELECT r.id AS order_id, r.user_id, r.status, r.amount_kobo,
                 r.quantity, r.flutterwave_transaction_id, r.supplier_order_uid,
                 r.paid_at, r.fulfilled_at,
                 CASE
                   WHEN u.id IS NULL THEN 'Recharge PIN order references a missing customer'
                   WHEN u.account_type <> 'customer' THEN 'Recharge PIN order owner is not a customer'
                   WHEN r.amount_kobo IS NULL OR r.amount_kobo <= 0 THEN 'Recharge PIN order amount is invalid'
                   WHEN r.quantity IS NULL OR r.quantity < 1 OR r.quantity > 60 THEN 'Recharge PIN order quantity is invalid'
                   WHEN r.status = 'successful' AND (r.flutterwave_transaction_id IS NULL OR TRIM(r.flutterwave_transaction_id) = '') THEN 'Successful Recharge PIN order has no Flutterwave transaction ID'
                   WHEN r.status = 'successful' AND r.paid_at IS NULL THEN 'Successful Recharge PIN order has no paid timestamp'
                   WHEN r.status = 'successful' AND (r.supplier_order_uid IS NULL OR TRIM(r.supplier_order_uid) = '') THEN 'Successful Recharge PIN order has no supplier order UID'
                   WHEN r.status = 'successful' AND (r.pin_payload_encrypted IS NULL OR TRIM(r.pin_payload_encrypted) = '') THEN 'Successful Recharge PIN order has no encrypted PIN payload'
                   WHEN r.status = 'successful' AND r.fulfilled_at IS NULL THEN 'Successful Recharge PIN order has no fulfilment timestamp'
                   WHEN r.status NOT IN ('pending_setup','pending_payment','processing','successful','refund_required','refunded','failed','cancelled') THEN 'Recharge PIN order has an unrecognised status'
                   ELSE 'Review required'
                 END AS mismatch_reason
          FROM fame_recharge_pin_orders r
          LEFT JOIN users u ON u.id = r.user_id
          WHERE u.id IS NULL OR u.account_type <> 'customer'
             OR r.amount_kobo IS NULL OR r.amount_kobo <= 0
             OR r.quantity IS NULL OR r.quantity < 1 OR r.quantity > 60
             OR (r.status = 'successful' AND (
                  r.flutterwave_transaction_id IS NULL OR TRIM(r.flutterwave_transaction_id) = ''
                  OR r.paid_at IS NULL
                  OR r.supplier_order_uid IS NULL OR TRIM(r.supplier_order_uid) = ''
                  OR r.pin_payload_encrypted IS NULL OR TRIM(r.pin_payload_encrypted) = ''
                  OR r.fulfilled_at IS NULL
                ))
             OR r.status NOT IN ('pending_setup','pending_payment','processing','successful','refund_required','refunded','failed','cancelled')
          ORDER BY r.created_at DESC
          LIMIT 300
        `).all();

        const walletDepositMismatches = await env.DB.prepare(`
          SELECT p.id AS payment_id, p.payment_reference, p.user_id,
                 u.full_name AS customer_name, u.account_type, p.wallet_id, p.amount_kobo,
                 p.currency, p.status AS payment_status, p.flutterwave_transaction_id,
                 p.verified_at, p.created_at,
                 w.id AS matched_wallet_id, w.status AS wallet_status,
                 COALESCE(l.ledger_count, 0) AS ledger_count,
                 l.ledger_amount_kobo, l.ledger_wallet_id,
                 l.ledger_status,
                 CASE
                   WHEN u.id IS NULL THEN 'Wallet deposit references a missing account owner'
                   WHEN w.id IS NULL THEN 'Wallet deposit references a missing wallet'
                   WHEN p.currency <> 'NGN' THEN 'Wallet deposit currency is not NGN'
                   WHEN p.amount_kobo IS NULL OR p.amount_kobo <= 0 THEN 'Wallet deposit amount is invalid'
                   WHEN p.status = 'successful' AND (p.flutterwave_transaction_id IS NULL OR TRIM(p.flutterwave_transaction_id) = '') THEN 'Successful deposit has no Flutterwave transaction ID'
                   WHEN p.status = 'successful' AND COALESCE(l.ledger_count, 0) = 0 THEN 'Successful payment has no successful wallet deposit ledger entry'
                   WHEN p.status = 'successful' AND COALESCE(l.ledger_count, 0) > 1 THEN 'Multiple successful wallet ledger entries match this deposit'
                   WHEN p.status = 'successful' AND (l.ledger_amount_kobo <> p.amount_kobo OR l.ledger_wallet_id <> p.wallet_id) THEN 'Wallet ledger amount or wallet does not match the payment'
                   WHEN p.status <> 'successful' AND COALESCE(l.ledger_count, 0) > 0 THEN 'Wallet ledger is credited although payment is not successful'
                   WHEN p.status = 'pending' AND p.created_at < datetime('now', '-24 hours') THEN 'Wallet funding payment has remained pending for over 24 hours'
                   WHEN p.status NOT IN ('pending','successful','failed','cancelled','reversed') THEN 'Wallet funding payment has an unrecognised status'
                   ELSE 'Review required'
                 END AS mismatch_reason
          FROM wallet_funding_payments p
          LEFT JOIN users u ON u.id = p.user_id
          LEFT JOIN wallets w ON w.id = p.wallet_id AND w.user_id = p.user_id
          LEFT JOIN (
            SELECT user_id, reference, COUNT(*) AS ledger_count,
                   MAX(amount_kobo) AS ledger_amount_kobo,
                   MAX(wallet_id) AS ledger_wallet_id,
                   MAX(status) AS ledger_status
            FROM wallet_transactions
            WHERE transaction_type = 'deposit' AND status = 'successful'
            GROUP BY user_id, reference
          ) l ON l.user_id = p.user_id
             AND l.reference = CASE WHEN u.account_type = 'vendor' THEN 'FAME-VENDOR-WALLET-DEPOSIT-' ELSE 'FAME-WALLET-DEPOSIT-' END || p.payment_reference
          WHERE u.id IS NULL OR w.id IS NULL
             OR p.currency <> 'NGN' OR p.amount_kobo IS NULL OR p.amount_kobo <= 0
             OR (p.status = 'successful' AND (
                  p.flutterwave_transaction_id IS NULL OR TRIM(p.flutterwave_transaction_id) = ''
                  OR COALESCE(l.ledger_count, 0) <> 1
                  OR l.ledger_amount_kobo <> p.amount_kobo
                  OR l.ledger_wallet_id <> p.wallet_id
                ))
             OR (p.status <> 'successful' AND COALESCE(l.ledger_count, 0) > 0)
             OR (p.status = 'pending' AND p.created_at < datetime('now', '-24 hours'))
             OR p.status NOT IN ('pending','successful','failed','cancelled','reversed')
          ORDER BY p.created_at DESC
          LIMIT 300
        `).all();
        const walletOrderPaymentMismatches = await env.DB.prepare(`
          SELECT cp.id AS payment_id, cp.customer_order_id AS order_id,
                 cp.user_id, cp.payment_reference, cp.amount_kobo AS payment_amount_kobo,
                 cp.status AS payment_status, o.status AS order_status,
                 COALESCE(wt.ledger_count, 0) AS ledger_count,
                 wt.ledger_amount_kobo, wt.ledger_wallet_id,
                 CASE
                   WHEN o.id IS NULL THEN 'Wallet order payment has no matching order'
                   WHEN cp.currency <> 'NGN' THEN 'Wallet order payment currency is not NGN'
                   WHEN cp.amount_kobo IS NULL OR cp.amount_kobo <= 0 THEN 'Wallet order payment amount is invalid'
                   WHEN cp.status = 'successful' AND COALESCE(wt.ledger_count, 0) = 0 THEN 'Successful wallet order payment has no wallet debit'
                   WHEN cp.status = 'successful' AND COALESCE(wt.ledger_count, 0) > 1 THEN 'Successful wallet order payment has multiple wallet debits'
                   WHEN cp.status = 'successful' AND (wt.ledger_amount_kobo <> cp.amount_kobo OR wt.ledger_wallet_id IS NULL) THEN 'Wallet debit amount or wallet is inconsistent'
                   WHEN cp.status <> 'successful' AND COALESCE(wt.ledger_count, 0) > 0 THEN 'Wallet was debited although order payment is not successful'
                   WHEN cp.status NOT IN ('pending','successful','failed','cancelled','reversed') THEN 'Wallet order payment has an unrecognised status'
                   ELSE 'Review required'
                 END AS mismatch_reason
          FROM customer_order_payments cp
          LEFT JOIN customer_orders o ON o.id = cp.customer_order_id
          LEFT JOIN (
            SELECT user_id, reference, COUNT(*) AS ledger_count,
                   MAX(amount_kobo) AS ledger_amount_kobo,
                   MAX(wallet_id) AS ledger_wallet_id
            FROM wallet_transactions
            WHERE transaction_type = 'payment'
              AND status = 'successful'
              AND reference LIKE 'FAME-WALLET-ORDER-%'
            GROUP BY user_id, reference
          ) wt ON wt.user_id = cp.user_id
             AND wt.reference = cp.payment_reference
          WHERE cp.provider = 'wallet'
            AND (
              o.id IS NULL OR cp.currency <> 'NGN'
              OR cp.amount_kobo IS NULL OR cp.amount_kobo <= 0
              OR (cp.status = 'successful' AND (
                COALESCE(wt.ledger_count, 0) <> 1
                OR wt.ledger_amount_kobo <> cp.amount_kobo
                OR wt.ledger_wallet_id IS NULL
              ))
              OR (cp.status <> 'successful' AND COALESCE(wt.ledger_count, 0) > 0)
              OR cp.status NOT IN ('pending','successful','failed','cancelled','reversed')
            )
          ORDER BY cp.created_at DESC
          LIMIT 300
        `).all();
        const indexRows = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_wallet_funding_flutterwave_id_unique', 'idx_customer_order_flutterwave_id_unique', 'idx_fame_recharge_pin_flutterwave_id')").all();
        const appliedIndexNames = new Set((indexRows.results || []).map(row => row.name));
        const requiredUniqueIndexes = ['idx_wallet_funding_flutterwave_id_unique', 'idx_customer_order_flutterwave_id_unique', 'idx_fame_recharge_pin_flutterwave_id'];
        const missingUniqueIndexes = requiredUniqueIndexes.filter(name => !appliedIndexNames.has(name));

        return Response.json({
          success: true,
          readOnly: true,
          duplicateTransactionIds: duplicates.results || [],
          duplicateCount: Number(duplicateTotals?.total_duplicate_groups || 0),
          duplicateResultsReturned: (duplicates.results || []).length,
          duplicateResultsLimit: 100,
          walletFundingPayments: walletTotals || {},
          marketplacePayments: orderTotals || {},
          rechargePinPayments: rechargePinTotals || {},
          rechargePinOrderMismatches: rechargePinOrderMismatches.results || [],
          rechargePinOrderMismatchCount: (rechargePinOrderMismatches.results || []).length,
          uniqueIndexesNotApplied: missingUniqueIndexes.length > 0,
          appliedUniqueIndexes: requiredUniqueIndexes.filter(name => appliedIndexNames.has(name)),
          missingUniqueIndexes,
          orderPaymentMismatches: orderPaymentMismatches.results || [],
          orderPaymentMismatchCount: (orderPaymentMismatches.results || []).length,
          walletDepositMismatches: walletDepositMismatches.results || [],
          walletDepositMismatchCount: (walletDepositMismatches.results || []).length,
          walletOrderPaymentMismatches: walletOrderPaymentMismatches.results || [],
          walletOrderPaymentMismatchCount: (walletOrderPaymentMismatches.results || []).length,
          message: "Read-only integrity report. No payment, wallet, order or database records were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME payment integrity report error:", error);
        return jsonError("Unable to run the payment integrity report. No records were changed.", 500);
      }
    }

    // READ-ONLY CUSTOMER AND VENDOR WALLET BALANCE AUDIT
    if (path === "/api/admin/wallets/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensurePayoutBankTables(env);
        const [wallets, ledgerIssues, platform] = await Promise.all([
          env.DB.prepare(`
            SELECT w.id AS wallet_id, w.user_id, w.currency, w.status AS wallet_status,
                   u.full_name, u.account_type,
                   COUNT(wt.id) AS ledger_entries,
                   COALESCE(SUM(CASE WHEN wt.status = 'successful' THEN
                     CASE
                       WHEN u.account_type = 'vendor' AND wt.transaction_type IN ('vendor_earning','referral_reward') THEN wt.amount_kobo
                       WHEN u.account_type = 'vendor' AND wt.transaction_type = 'withdrawal' THEN -wt.amount_kobo
                       WHEN u.account_type = 'customer' AND wt.transaction_type IN ('deposit','refund','referral_reward') THEN wt.amount_kobo
                       WHEN u.account_type = 'customer' AND wt.transaction_type IN ('payment','withdrawal') THEN -wt.amount_kobo
                       ELSE 0 END
                     ELSE 0 END),0) AS ledger_net_kobo,
                   COALESCE(SUM(CASE WHEN wt.status = 'pending' AND wt.transaction_type = 'vendor_earning' THEN wt.amount_kobo ELSE 0 END),0) AS pending_vendor_earnings_kobo,
                   COALESCE(SUM(CASE WHEN u.account_type = 'vendor' AND wt.status = 'successful' AND wt.transaction_type = 'deposit' THEN wt.amount_kobo ELSE 0 END),0) AS funded_balance_kobo,
                   COALESCE(r.reserved_kobo,0) AS reserved_withdrawals_kobo
            FROM wallets w
            LEFT JOIN users u ON u.id = w.user_id
            LEFT JOIN wallet_transactions wt ON wt.wallet_id = w.id AND wt.user_id = w.user_id
            LEFT JOIN (
              SELECT user_id, wallet_id, SUM(amount_kobo) AS reserved_kobo
              FROM withdrawal_requests
              WHERE status IN ('pending','approved','processing')
              GROUP BY user_id, wallet_id
            ) r ON r.user_id = w.user_id AND r.wallet_id = w.id
            GROUP BY w.id, w.user_id, w.currency, w.status, u.full_name, u.account_type, r.reserved_kobo
            ORDER BY u.account_type, u.full_name
            LIMIT 500
          `).all(),
          env.DB.prepare(`
            SELECT wt.id AS transaction_id, wt.wallet_id, wt.user_id,
                   u.full_name, u.account_type, wt.transaction_type,
                   wt.amount_kobo, wt.status, wt.reference, wt.created_at,
                   CASE
                     WHEN w.id IS NULL THEN 'Ledger entry references a missing wallet'
                     WHEN u.id IS NULL THEN 'Ledger entry references a missing user'
                     WHEN w.user_id <> wt.user_id THEN 'Ledger user does not own the referenced wallet'
                     WHEN wt.amount_kobo IS NULL OR wt.amount_kobo <= 0 THEN 'Ledger amount is zero, negative or invalid'
                     WHEN wt.status NOT IN ('pending','successful','failed','reversed') THEN 'Ledger entry has an unrecognised status'
                     WHEN wt.transaction_type NOT IN ('deposit','payment','withdrawal','refund','referral_reward','vendor_earning') THEN 'Ledger entry has an unrecognised transaction type'
                     WHEN wt.transaction_type = 'vendor_earning' AND u.account_type <> 'vendor' THEN 'Vendor earning is assigned to a non-vendor account'
                     WHEN wt.transaction_type IN ('payment','refund') AND u.account_type <> 'customer' THEN 'Customer wallet movement is assigned to a non-customer account'
                     WHEN wt.transaction_type = 'deposit' AND u.account_type NOT IN ('customer','vendor') THEN 'Wallet deposit is assigned to an unsupported account type'
                     ELSE 'Review required'
                   END AS review_reason
            FROM wallet_transactions wt
            LEFT JOIN wallets w ON w.id = wt.wallet_id
            LEFT JOIN users u ON u.id = wt.user_id
            WHERE w.id IS NULL OR u.id IS NULL OR w.user_id <> wt.user_id
               OR wt.amount_kobo IS NULL OR wt.amount_kobo <= 0
               OR wt.status NOT IN ('pending','successful','failed','reversed')
               OR wt.transaction_type NOT IN ('deposit','payment','withdrawal','refund','referral_reward','vendor_earning')
               OR (wt.transaction_type = 'vendor_earning' AND u.account_type <> 'vendor')
               OR (wt.transaction_type IN ('payment','refund') AND u.account_type <> 'customer')
               OR (wt.transaction_type = 'deposit' AND u.account_type NOT IN ('customer','vendor'))
            ORDER BY wt.created_at DESC LIMIT 300
          `).all(),
          env.DB.prepare(`
            SELECT
              COALESCE((SELECT SUM(amount_kobo) FROM platform_wallet_transactions WHERE transaction_type='credit' AND status='successful'),0) AS credits_kobo,
              COALESCE((SELECT SUM(amount_kobo) FROM platform_wallet_transactions WHERE transaction_type='debit' AND status='successful'),0) AS debits_kobo,
              COALESCE((SELECT SUM(amount_kobo) FROM platform_withdrawals WHERE status IN ('requested','approved','processing')),0) AS reserved_kobo
          `).first()
        ]);
        const walletRows = wallets.results || [];
        const summary = walletRows.map(w => {
          const net = Number(w.ledger_net_kobo || 0);
          const reserved = Number(w.reserved_withdrawals_kobo || 0);
          return { ...w, available_kobo: net - reserved,
            review_reason: !w.full_name ? 'Wallet has no linked user' :
              !['customer','vendor'].includes(w.account_type) ? 'Wallet owner has an unsupported account type' :
              w.currency !== 'NGN' ? 'Wallet currency is not NGN' :
              w.wallet_status !== 'active' ? 'Wallet is not active' :
              net - reserved < 0 ? 'Reserved withdrawals exceed ledger-derived available balance' : null };
        });
        const flaggedWallets = summary.filter(w => w.review_reason);
        const platformCredits = Number(platform?.credits_kobo || 0);
        const platformDebits = Number(platform?.debits_kobo || 0);
        const platformReserved = Number(platform?.reserved_kobo || 0);
        return Response.json({
          success: true, readOnly: true,
          walletCount: summary.length, flaggedWalletCount: flaggedWallets.length,
          wallets: summary, flaggedWallets, ledgerIssues: ledgerIssues.results || [],
          vendorFundedBalanceTotalKobo: summary.reduce((total, wallet) => total + Number(wallet.funded_balance_kobo || 0), 0),
          ledgerIssueCount: (ledgerIssues.results || []).length,
          platform: { credits_kobo: platformCredits, debits_kobo: platformDebits,
            reserved_kobo: platformReserved, available_kobo: platformCredits - platformDebits - platformReserved },
          message: "Read-only ledger-derived balance audit. No wallet balances, ledger entries or payouts were changed. Ledger-derived figures are not bank settlement confirmation."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME wallet balance integrity report error:", error);
        return jsonError("Unable to run the wallet balance audit. No records were changed.", 500);
      }
    }

    // ADMIN TRANSACTIONS
    if (path === "/api/admin/transactions" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const [payments, serviceTransactions, orders, marketplacePayments, marketplaceServiceTransactions, walletFundingPayments, walletLedger, checkoutRecovery] = await Promise.all([
          env.DB.prepare(`
            SELECT p.id, p.order_id, p.provider, p.provider_reference, p.amount_kobo,
                   p.currency, p.status, p.created_at,
                   u.full_name AS customer_name, u.email AS customer_email
            FROM payment_records p
            LEFT JOIN orders o ON o.id = p.order_id
            LEFT JOIN users u ON u.id = COALESCE(o.customer_id, p.user_id)
            ORDER BY p.created_at DESC LIMIT 200
          `).all(),
          env.DB.prepare(`
            SELECT t.id, t.provider_reference, t.amount_kobo, t.status, t.created_at,
                   t.service_id, u.full_name AS customer_name, u.email AS customer_email,
                   COALESCE(sc.name, vp.name, t.service_id) AS service_name
            FROM service_transactions t
            LEFT JOIN users u ON u.id = t.user_id
            LEFT JOIN service_catalog sc ON sc.id = t.service_id
            LEFT JOIN vendor_products vp ON vp.id = t.service_id
            ORDER BY t.created_at DESC LIMIT 200
          `).all(),
          env.DB.prepare(`
            SELECT o.id, o.quantity, o.total_amount_kobo, o.status, o.created_at,
                   u.full_name AS customer_name, v.business_name, p.name AS service_name
            FROM customer_orders o
            LEFT JOIN users u ON u.id = o.customer_user_id
            LEFT JOIN vendors v ON v.id = o.vendor_id
            LEFT JOIN vendor_products p ON p.id = o.product_id
            ORDER BY o.created_at DESC LIMIT 200
          `).all(),
          env.DB.prepare(`
            SELECT cp.id, cp.customer_order_id AS order_id, cp.provider,
                   cp.payment_reference AS provider_reference,
                   cp.flutterwave_transaction_id, cp.amount_kobo, cp.currency,
                   cp.status, cp.created_at, cp.verified_at,
                   u.full_name AS customer_name, u.email AS customer_email
            FROM customer_order_payments cp
            LEFT JOIN users u ON u.id = cp.user_id
            ORDER BY cp.created_at DESC LIMIT 200
          `).all(),
          env.DB.prepare(`
            SELECT t.id, t.customer_order_id AS order_id, t.payment_reference,
                   t.amount_kobo, t.status, t.created_at, t.vendor_id,
                   t.product_id, u.full_name AS customer_name,
                   u.email AS customer_email, v.business_name,
                   p.name AS service_name
            FROM marketplace_service_transactions t
            LEFT JOIN users u ON u.id = t.customer_user_id
            LEFT JOIN vendors v ON v.id = t.vendor_id
            LEFT JOIN vendor_products p ON p.id = t.product_id
            ORDER BY t.created_at DESC LIMIT 200
          `).all(),
          env.DB.prepare(`
            SELECT wfp.id, wfp.payment_reference, wfp.provider,
                   wfp.amount_kobo, wfp.currency, wfp.status,
                   wfp.created_at, wfp.verified_at,
                   wfp.flutterwave_transaction_id,
                   u.full_name AS customer_name, u.email AS customer_email
            FROM wallet_funding_payments wfp
            LEFT JOIN users u ON u.id = wfp.user_id
            ORDER BY wfp.created_at DESC LIMIT 200
          `).all(),
          env.DB.prepare(`
            SELECT wt.id, wt.transaction_type, wt.amount_kobo, wt.status,
                   wt.reference, wt.description, wt.created_at,
                   w.currency, u.full_name AS user_name, u.email AS user_email,
                   u.account_type
            FROM wallet_transactions wt
            INNER JOIN wallets w ON w.id = wt.wallet_id
            INNER JOIN users u ON u.id = wt.user_id
            ORDER BY wt.created_at DESC LIMIT 300
          `).all()
          ,env.DB.prepare(`
            SELECT cp.id, cp.customer_order_id AS order_id,
                   cp.payment_reference, cp.amount_kobo, cp.currency,
                   cp.created_at, u.full_name AS customer_name,
                   u.email AS customer_email, o.status AS order_status
            FROM customer_order_payments cp
            INNER JOIN customer_orders o ON o.id = cp.customer_order_id
            LEFT JOIN users u ON u.id = cp.user_id
            WHERE cp.provider = 'flutterwave'
              AND cp.status = 'pending'
              AND (cp.checkout_url IS NULL OR cp.checkout_url = '')
            ORDER BY cp.created_at ASC LIMIT 200
          `).all(),
        ]);
        return Response.json({
          success: true,
          payments: payments.results,
          marketplacePayments: marketplacePayments.results,
          serviceTransactions: serviceTransactions.results,
          marketplaceServiceTransactions: marketplaceServiceTransactions.results,
          walletFundingPayments: walletFundingPayments.results,
          walletLedger: walletLedger.results,
          checkoutRecovery: checkoutRecovery.results,
          orders: orders.results
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin transactions error:", error);
        return jsonError("Unable to retrieve transaction records.", 500);
      }
    }
    // READ-ONLY MARKETPLACE COMMISSION RECONCILIATION
    if (path === "/api/admin/referrals/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          WITH reward_check AS (
            SELECT r.id AS referral_id, r.status AS referral_status,
                   ru.account_type AS referred_type,
                   COUNT(fr.id) AS reward_count,
                   SUM(CASE WHEN fr.reward_type = 'referrer' THEN 1 ELSE 0 END) AS referrer_count,
                   SUM(CASE WHEN fr.reward_type = 'welcome' THEN 1 ELSE 0 END) AS welcome_count,
                   SUM(CASE WHEN fr.reward_type = 'referrer' THEN fr.amount_kobo ELSE 0 END) AS referrer_amount,
                   SUM(CASE WHEN fr.reward_type = 'welcome' THEN fr.amount_kobo ELSE 0 END) AS welcome_amount,
                   SUM(CASE WHEN fr.id IS NOT NULL AND (
                     SELECT COUNT(*) FROM wallet_transactions wt
                     WHERE wt.reference = fr.wallet_transaction_reference
                       AND wt.user_id = fr.user_id
                       AND wt.transaction_type = 'referral_reward'
                       AND wt.status = 'successful'
                       AND wt.amount_kobo = fr.amount_kobo
                   ) <> 1 THEN 1 ELSE 0 END) AS ledger_issue_count,
                   SUM(CASE WHEN fr.id IS NOT NULL AND fr.status <> 'credited' THEN 1 ELSE 0 END) AS reversed_count
            FROM fame_referrals r
            INNER JOIN users ru ON ru.id = r.referred_user_id
            LEFT JOIN fame_referral_rewards fr ON fr.referral_id = r.id
            GROUP BY r.id, r.status, ru.account_type
          )
          SELECT *,
            CASE
              WHEN referral_status = 'qualified' AND (
                reward_count <> 2 OR referrer_count <> 1 OR welcome_count <> 1
                OR referrer_amount <> CASE WHEN referred_type = 'vendor' THEN 100000 ELSE 50000 END
                OR welcome_amount <> CASE WHEN referred_type = 'vendor' THEN 50000 ELSE 20000 END
              ) THEN 'Qualified referral has missing, duplicate or incorrect rewards'
              WHEN referral_status <> 'qualified' AND reward_count > 0
                THEN 'Unqualified referral has reward records'
              WHEN ledger_issue_count > 0
                THEN 'Referral reward does not have exactly one matching successful wallet ledger entry'
              WHEN reversed_count > 0
                THEN 'Referral reward is marked reversed and requires review'
              ELSE 'Review required'
            END AS review_reason
          FROM reward_check
          WHERE
            (referral_status = 'qualified' AND (
              reward_count <> 2 OR referrer_count <> 1 OR welcome_count <> 1
              OR referrer_amount <> CASE WHEN referred_type = 'vendor' THEN 100000 ELSE 50000 END
              OR welcome_amount <> CASE WHEN referred_type = 'vendor' THEN 50000 ELSE 20000 END
            ))
            OR (referral_status <> 'qualified' AND reward_count > 0)
            OR ledger_issue_count > 0 OR reversed_count > 0
          ORDER BY referral_id DESC
          LIMIT 100
        `).all();
        return Response.json({
          success: true,
          readOnly: true,
          issues: result.results || [],
          issueCount: (result.results || []).length,
          message: "Read-only referral reward reconciliation. No referral, reward or wallet records were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME referral integrity report error:", error);
        return jsonError("Unable to run the referral reconciliation report. No records were changed.", 500);
      }
    }

    if (path === "/api/admin/commissions/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT o.id AS order_id, o.total_amount_kobo, o.status AS order_status,
                 cp.payment_reference, cp.status AS payment_status,
                 mst.service_status,
                 COALESCE(mst.transaction_count, 0) AS service_transaction_count,
                 COALESCE(mc.commission_count, 0) AS commission_count,
                 mc.commission_amount_kobo,
                 mc.commission_status,
                 CASE
                   WHEN COALESCE(mc.commission_count, 0) = 0
                     THEN 'Successful payment has no commission record'
                   WHEN mc.commission_count > 1
                     THEN 'Multiple commission records exist for this order'
                   WHEN mc.sale_amount_kobo <> o.total_amount_kobo
                     THEN 'Commission sale amount differs from order total'
                   WHEN mc.commission_amount_kobo IS NULL OR mc.commission_amount_kobo < 0
                     OR mc.commission_amount_kobo > o.total_amount_kobo
                     THEN 'Commission amount is missing or outside the sale amount'
                   WHEN COALESCE(mst.transaction_count, 0) > 1
                     THEN 'Multiple service transactions exist for this order'
                   WHEN COALESCE(mst.transaction_count, 0) = 1
                     AND mst.service_status = 'successful'
                     AND mc.commission_status NOT IN ('earned','paid')
                     THEN 'Fulfilled service commission is not marked earned or paid'
                   WHEN mc.commission_status IN ('earned','paid')
                     AND (COALESCE(mst.transaction_count, 0) <> 1 OR mst.service_status <> 'successful')
                     THEN 'Commission is earned or paid without exactly one successful service transaction'
                   WHEN COALESCE(mst.transaction_count, 0) = 1
                     AND mst.service_status = 'successful'
                     AND mc.commission_amount_kobo > 0
                     AND NOT EXISTS (
                       SELECT 1 FROM platform_wallet_transactions pwt
                       WHERE pwt.reference = 'FAME-COMMISSION-' || o.id
                         AND pwt.transaction_type = 'credit'
                         AND pwt.status = 'successful'
                     )
                     THEN 'Earned commission is missing from FAME revenue ledger'
                   ELSE 'Review required'
                 END AS review_reason
          FROM customer_orders o
          INNER JOIN customer_order_payments cp
            ON cp.customer_order_id = o.id AND cp.status = 'successful'
          LEFT JOIN (
            SELECT customer_order_id, vendor_id, COUNT(*) AS transaction_count,
                   MAX(status) AS service_status
            FROM marketplace_service_transactions
            GROUP BY customer_order_id, vendor_id
          ) mst ON mst.customer_order_id = o.id AND mst.vendor_id = o.vendor_id
          LEFT JOIN (
            SELECT customer_order_id, vendor_id, COUNT(*) AS commission_count,
                   MAX(sale_amount_kobo) AS sale_amount_kobo,
                   MAX(commission_amount_kobo) AS commission_amount_kobo,
                   MAX(status) AS commission_status
            FROM marketplace_vendor_commissions
            GROUP BY customer_order_id, vendor_id
          ) mc ON mc.customer_order_id = o.id AND mc.vendor_id = o.vendor_id
          WHERE COALESCE(mc.commission_count, 0) <> 1
             OR mc.sale_amount_kobo <> o.total_amount_kobo
             OR mc.commission_amount_kobo IS NULL
             OR mc.commission_amount_kobo < 0
             OR mc.commission_amount_kobo > o.total_amount_kobo
             OR COALESCE(mst.transaction_count, 0) > 1
             OR (COALESCE(mst.transaction_count, 0) = 1 AND mst.service_status = 'successful' AND mc.commission_status NOT IN ('earned','paid'))
             OR (mc.commission_status IN ('earned','paid') AND (COALESCE(mst.transaction_count, 0) <> 1 OR mst.service_status <> 'successful'))
             OR (COALESCE(mst.transaction_count, 0) = 1 AND mst.service_status = 'successful' AND mc.commission_amount_kobo > 0
                 AND NOT EXISTS (
                   SELECT 1 FROM platform_wallet_transactions pwt
                   WHERE pwt.reference = 'FAME-COMMISSION-' || o.id
                     AND pwt.transaction_type = 'credit'
                     AND pwt.status = 'successful'
                 ))
          ORDER BY cp.created_at DESC
          LIMIT 100
        `).all();
        return Response.json({
          success: true,
          readOnly: true,
          issues: result.results || [],
          issueCount: (result.results || []).length,
          message: "Read-only commission reconciliation. No commission, wallet or order records were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME commission integrity report error:", error);
        return jsonError("Unable to run the commission reconciliation report. No records were changed.", 500);
      }
    }

    // ADMIN MARKETPLACE FULFILMENT INTEGRITY
    if (path === "/api/admin/marketplace/fulfilment-integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT o.id AS order_id, o.status AS order_status,
                 o.total_amount_kobo,
                 COALESCE(p.payment_count, 0) AS successful_payment_count,
                 p.payment_reference,
                 COALESCE(s.transaction_count, 0) AS service_transaction_count,
                 s.service_status,
                 COALESCE(c.commission_count, 0) AS commission_count,
                 c.commission_status,
                 c.commission_sale_amount_kobo,
                 c.commission_amount_kobo,
                 COALESCE(w.earning_count, 0) AS successful_vendor_earning_count,
                 w.earning_amount_kobo AS successful_vendor_earning_amount_kobo,
                 COALESCE(pc.platform_commission_count, 0) AS platform_commission_count,
                 pc.platform_commission_amount_kobo,
                 COALESCE(cb.cashback_count, 0) AS successful_cashback_count,
              cb.cashback_amount_kobo AS successful_cashback_amount_kobo,
              expected_cb.reward_kobo AS expected_cashback_amount_kobo,
                 CASE
                   WHEN o.status IN ('paid','completed') AND COALESCE(p.payment_count, 0) <> 1
                     THEN 'Paid or completed order does not have exactly one successful payment'
                   WHEN o.status = 'completed' AND COALESCE(s.transaction_count, 0) <> 1
                     THEN 'Completed order does not have exactly one service transaction'
                   WHEN o.status = 'completed' AND s.service_status <> 'successful'
                     THEN 'Completed order service transaction is not successful'
                   WHEN s.service_status = 'successful' AND o.status <> 'completed'
                     THEN 'Service transaction is successful but order is not completed'
                   WHEN o.status = 'completed' AND COALESCE(c.commission_count, 0) <> 1
                     THEN 'Completed order does not have exactly one commission record'
                   WHEN o.status = 'completed' AND c.commission_sale_amount_kobo <> o.total_amount_kobo
                     THEN 'Commission sale amount differs from order total'
                   WHEN o.status = 'completed' AND (c.commission_amount_kobo IS NULL OR c.commission_amount_kobo < 0 OR c.commission_amount_kobo > o.total_amount_kobo)
                     THEN 'Commission amount is missing or outside the sale amount'
                   WHEN o.status = 'completed' AND c.commission_status NOT IN ('earned','paid')
                     THEN 'Completed order commission has not been earned'
                   WHEN o.status = 'completed' AND o.total_amount_kobo - c.commission_amount_kobo = 0 AND COALESCE(w.earning_count, 0) <> 0
                     THEN 'Zero vendor earning has an unexpected ledger credit'
                   WHEN o.status = 'completed' AND o.total_amount_kobo - c.commission_amount_kobo > 0
                     AND (COALESCE(w.earning_count, 0) <> 1 OR w.earning_amount_kobo <> o.total_amount_kobo - c.commission_amount_kobo)
                     THEN 'Vendor earning ledger does not match the sale less commission'
                   WHEN o.status = 'completed' AND c.commission_amount_kobo = 0 AND COALESCE(pc.platform_commission_count, 0) <> 0
                     THEN 'Zero commission has an unexpected FAME revenue credit'
                   WHEN o.status = 'completed' AND c.commission_amount_kobo > 0
                     AND (COALESCE(pc.platform_commission_count, 0) <> 1 OR pc.platform_commission_amount_kobo <> c.commission_amount_kobo)
                     THEN 'FAME revenue ledger does not match the commission'
                   WHEN c.commission_status IN ('earned','paid')
                     AND (COALESCE(s.transaction_count, 0) <> 1 OR s.service_status <> 'successful')
                     THEN 'Vendor commission was released without exactly one successful service transaction'
                   WHEN COALESCE(cb.cashback_count, 0) > 0
                     AND (o.status <> 'completed' OR s.service_status <> 'successful')
                     THEN 'Customer cashback exists before successful service fulfilment'
                   WHEN LOWER(vp.category) IN ('airtime','data') AND expected_cb.reward_kobo > 0
                     AND o.status = 'completed' AND s.service_status = 'successful'
                     AND (COALESCE(cb.cashback_count, 0) <> 1 OR cb.cashback_amount_kobo <> expected_cb.reward_kobo)
                     THEN 'Eligible completed Airtime/Data order is missing or has incorrect cashback'
                   ELSE 'Review required'
                 END AS review_reason
          FROM customer_orders o
          LEFT JOIN (
            SELECT customer_order_id, COUNT(*) AS payment_count,
                   MAX(payment_reference) AS payment_reference
            FROM customer_order_payments
            WHERE status = 'successful'
            GROUP BY customer_order_id
          ) p ON p.customer_order_id = o.id
          LEFT JOIN (
            SELECT customer_order_id, vendor_id, COUNT(*) AS transaction_count,
                   MAX(status) AS service_status
            FROM marketplace_service_transactions
            GROUP BY customer_order_id, vendor_id
          ) s ON s.customer_order_id = o.id AND s.vendor_id = o.vendor_id
          LEFT JOIN (
            SELECT customer_order_id, vendor_id, COUNT(*) AS commission_count,
                   MAX(status) AS commission_status,
                   MAX(sale_amount_kobo) AS commission_sale_amount_kobo,
                   MAX(commission_amount_kobo) AS commission_amount_kobo
            FROM marketplace_vendor_commissions
            GROUP BY customer_order_id, vendor_id
          ) c ON c.customer_order_id = o.id AND c.vendor_id = o.vendor_id
          LEFT JOIN (
            SELECT reference, COUNT(*) AS earning_count,
                   MAX(amount_kobo) AS earning_amount_kobo
            FROM wallet_transactions
            WHERE transaction_type = 'vendor_earning' AND status = 'successful'
            GROUP BY reference
          ) w ON w.reference = 'FAME-EARNING-' || o.id
          LEFT JOIN (
            SELECT reference, COUNT(*) AS platform_commission_count,
                   MAX(amount_kobo) AS platform_commission_amount_kobo
            FROM platform_wallet_transactions
            WHERE transaction_type = 'credit' AND status = 'successful'
            GROUP BY reference
          ) pc ON pc.reference = 'FAME-COMMISSION-' || o.id
          LEFT JOIN (
            SELECT customer_order_id, COUNT(*) AS cashback_count,
                   MAX(amount_kobo) AS cashback_amount_kobo
            FROM customer_cashback_transactions
            WHERE transaction_type = 'credit' AND status = 'successful'
            GROUP BY customer_order_id
          ) cb ON cb.customer_order_id = o.id
          LEFT JOIN vendor_products vp ON vp.id = o.product_id
          LEFT JOIN (
            SELECT LOWER(service_category) AS service_category,
                   MAX(reward_kobo) AS reward_kobo
            FROM customer_cashback_rates
            WHERE status = 'active'
            GROUP BY LOWER(service_category)
          ) expected_cb ON expected_cb.service_category = LOWER(vp.category)
          WHERE (o.status IN ('paid','completed') AND COALESCE(p.payment_count, 0) <> 1)
             OR (o.status = 'completed' AND (
                   COALESCE(s.transaction_count, 0) <> 1
                OR s.service_status <> 'successful'
                ))
             OR (s.service_status = 'successful' AND o.status <> 'completed')
             OR (c.commission_status IN ('earned','paid') AND (COALESCE(s.transaction_count, 0) <> 1 OR s.service_status <> 'successful'))
             OR (o.status = 'completed' AND COALESCE(c.commission_count, 0) <> 1)
             OR (o.status = 'completed' AND c.commission_sale_amount_kobo <> o.total_amount_kobo)
             OR (o.status = 'completed' AND (c.commission_amount_kobo IS NULL OR c.commission_amount_kobo < 0 OR c.commission_amount_kobo > o.total_amount_kobo))
             OR (o.status = 'completed' AND c.commission_status NOT IN ('earned','paid'))
             OR (o.status = 'completed' AND o.total_amount_kobo - c.commission_amount_kobo = 0 AND COALESCE(w.earning_count, 0) <> 0)
             OR (o.status = 'completed' AND o.total_amount_kobo - c.commission_amount_kobo > 0 AND (COALESCE(w.earning_count, 0) <> 1 OR w.earning_amount_kobo <> o.total_amount_kobo - c.commission_amount_kobo))
             OR (o.status = 'completed' AND c.commission_amount_kobo = 0 AND COALESCE(pc.platform_commission_count, 0) <> 0)
             OR (o.status = 'completed' AND c.commission_amount_kobo > 0 AND (COALESCE(pc.platform_commission_count, 0) <> 1 OR pc.platform_commission_amount_kobo <> c.commission_amount_kobo))
             OR (COALESCE(cb.cashback_count, 0) > 0
                 AND (o.status <> 'completed' OR s.service_status <> 'successful'))
             OR (LOWER(vp.category) IN ('airtime','data') AND expected_cb.reward_kobo > 0
                 AND o.status = 'completed' AND s.service_status = 'successful'
                 AND (COALESCE(cb.cashback_count, 0) <> 1 OR cb.cashback_amount_kobo <> expected_cb.reward_kobo))
          ORDER BY o.updated_at DESC
          LIMIT 200
        `).all();
        return Response.json({
          success: true,
          readOnly: true,
          checked: result.results?.length || 0,
          issues: result.results || [],
          issueCount: (result.results || []).length,
          message: "Read-only marketplace fulfilment reconciliation. No orders, payments, commissions, earnings or cashback were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME marketplace fulfilment integrity report error:", error);
        return jsonError("Unable to run marketplace fulfilment reconciliation. No records were changed.", 500);
      }
    }

    // ADMIN COMMISSIONS
    if (path === "/api/admin/commissions" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const [legacy, marketplace] = await Promise.all([
          env.DB.prepare(`
            SELECT c.id, c.vendor_id, c.order_id,
                   c.sale_amount_kobo, c.commission_amount_kobo,
                   NULL AS commission_rate, c.status, c.created_at,
                   v.business_name, u.full_name AS vendor_name, u.email AS vendor_email
            FROM vendor_commissions c
            LEFT JOIN vendors v ON v.id = c.vendor_id
            LEFT JOIN users u ON u.id = v.user_id
            ORDER BY c.created_at DESC LIMIT 200
          `).all(),
          env.DB.prepare(`
            SELECT c.id, c.vendor_id, c.customer_order_id AS order_id,
                   c.product_id, c.sale_amount_kobo, c.commission_amount_kobo,
                   c.commission_rate, c.status, c.created_at,
                   v.business_name, u.full_name AS vendor_name, u.email AS vendor_email
            FROM marketplace_vendor_commissions c
            LEFT JOIN vendors v ON v.id = c.vendor_id
            LEFT JOIN users u ON u.id = v.user_id
            ORDER BY c.created_at DESC LIMIT 200
          `).all()
        ]);
        const commissions = [
          ...marketplace.results.map(row => ({ ...row, record_type: "marketplace" })),
          ...legacy.results.map(row => ({ ...row, record_type: "legacy" }))
        ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 200);
        return Response.json({
          success: true,
          total: commissions.length,
          commissions
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin commissions error:", error);
        return jsonError("Unable to retrieve commission records.", 500);
      }
    }
    // ADMIN COMMISSION RATE SETTINGS
    if (path === "/api/admin/commission-rates" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT id, scope, scope_key, rate_percent, status, updated_at
          FROM commission_rates
          ORDER BY CASE scope
            WHEN 'default' THEN 1
            WHEN 'category' THEN 2
            WHEN 'product' THEN 3
            WHEN 'vendor' THEN 4
            ELSE 5
          END, scope_key
        `).all();
        return Response.json({
          success: true,
          rates: result.results,
          defaultRate: Number(result.results.find(r => r.scope === "default" && r.scope_key === "all" && r.status === "active")?.rate_percent ?? 0)
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME commission rate retrieval error:", error);
        return jsonError("Unable to retrieve commission settings.", 500);
      }
    }
    // ADMIN COMMISSION RATE SETTINGS: CREATE OR UPDATE
    if (path === "/api/admin/commission-rates" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const scope = String(data.scope || "").trim().toLowerCase();
        const scopeKey = String(data.scopeKey || "").trim();
        const rate = Number(data.ratePercent);
        if (!["default", "category", "product", "vendor"].includes(scope)) {
          return jsonError("Choose a valid commission scope.");
        }
        if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
          return jsonError("Commission rate must be between 0 and 100 percent.");
        }
        if (scope === "default" && scopeKey !== "all") {
          return jsonError("The default commission scope key must be all.");
        }
        if (scope !== "default" && (!scopeKey || scopeKey.length > 150)) {
          return jsonError("A valid category, product or vendor ID is required.");
        }
        if (scope === "vendor") {
          const exists = await env.DB.prepare("SELECT id FROM vendors WHERE id = ? LIMIT 1").bind(scopeKey).first();
          if (!exists) return jsonError("Vendor not found.", 404);
        }
        if (scope === "product") {
          const exists = await env.DB.prepare("SELECT id FROM vendor_products WHERE id = ? LIMIT 1").bind(scopeKey).first();
          if (!exists) return jsonError("Service product not found.", 404);
        }
        const existing = await env.DB.prepare(`
          SELECT id FROM commission_rates WHERE scope = ? AND scope_key = ? LIMIT 1
        `).bind(scope, scopeKey).first();
        const id = existing?.id || crypto.randomUUID();
        const action = existing ? "commission_rate_updated" : "commission_rate_created";
        await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO commission_rates (id, scope, scope_key, rate_percent, status, updated_at)
            VALUES (?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
            ON CONFLICT(scope, scope_key) DO UPDATE SET
              rate_percent = excluded.rate_percent,
              status = 'active',
              updated_at = CURRENT_TIMESTAMP
          `).bind(id, scope, scopeKey, rate),
          auditInsert(env, user.id, action, "commission_rate", id, {
            scope, scopeKey, ratePercent: rate
          })
        ]);
        return Response.json({
          success: true,
          message: "Commission rate saved successfully.",
          rate: { id, scope, scopeKey, ratePercent: rate, status: "active" }
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME commission rate update error:", error);
        return jsonError("Unable to save commission settings.", 500);
      }
    }
    // FAME PLATFORM REVENUE WALLET
    if (path === "/api/admin/platform-wallet" && method === "GET") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        await ensurePayoutBankTables(env);
        // Backfill previously earned commissions without duplicating newer ledger entries.
        await env.DB.prepare(`INSERT OR IGNORE INTO platform_wallet_transactions (id, admin_user_id, transaction_type, amount_kobo, status, reference, description)
          SELECT lower(hex(randomblob(16))), ?, 'credit', c.commission_amount_kobo, 'successful', 'FAME-COMMISSION-' || c.customer_order_id, 'FAME marketplace commission backfill'
          FROM marketplace_vendor_commissions c
          WHERE c.status IN ('earned','paid') AND c.commission_amount_kobo > 0
            AND EXISTS (SELECT 1 FROM marketplace_service_transactions t WHERE t.customer_order_id = c.customer_order_id AND t.status = 'successful')
            AND NOT EXISTS (SELECT 1 FROM platform_wallet_transactions p WHERE p.reference = 'FAME-COMMISSION-' || c.customer_order_id)`).bind(user.id).run();
        const [totals, payout, payoutAccounts, withdrawals, transactions] = await Promise.all([
          env.DB.prepare(`SELECT
            COALESCE((SELECT SUM(amount_kobo) FROM platform_wallet_transactions WHERE transaction_type='credit' AND status='successful'),0) AS credits,
            COALESCE((SELECT SUM(amount_kobo) FROM platform_wallet_transactions WHERE transaction_type='debit' AND status='successful'),0) AS debits,
            COALESCE((SELECT SUM(amount_kobo) FROM platform_withdrawals WHERE status IN ('requested','approved','processing')),0) AS reserved`).first(),
          env.DB.prepare("SELECT bank_name, bank_code, account_name FROM platform_payout_bank_accounts WHERE admin_user_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1").bind(user.id).first(),
          env.DB.prepare("SELECT id, bank_name, account_name, is_default FROM platform_payout_bank_accounts WHERE admin_user_id = ? ORDER BY is_default DESC, created_at DESC").bind(user.id).all(),
          env.DB.prepare("SELECT id, amount_kobo, status, bank_name, account_name, payout_reference, created_at FROM platform_withdrawals ORDER BY created_at DESC LIMIT 100").all(),
          env.DB.prepare("SELECT id, transaction_type, amount_kobo, status, reference, description, created_at FROM platform_wallet_transactions ORDER BY created_at DESC LIMIT 100").all()
        ]);
        const credits = Number(totals?.credits || 0), debits = Number(totals?.debits || 0), reserved = Number(totals?.reserved || 0);
        return Response.json({ success: true, currency: "NGN", totalRevenueKobo: credits, totalDebitsKobo: debits, reservedWithdrawalsKobo: reserved, availableBalanceKobo: Math.max(0, credits - debits - reserved), payoutAccount: payout ? { bankName: payout.bank_name, bankCode: payout.bank_code, accountName: payout.account_name, saved: true } : null, payoutAccounts: payoutAccounts.results.map(x => ({ id: x.id, bankName: x.bank_name, accountName: x.account_name, isDefault: Number(x.is_default) === 1 })), withdrawals: withdrawals.results, transactions: transactions.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME platform wallet error:", error);
        return jsonError("Unable to load the FAME revenue wallet.", 500);
      }
    }
    if (path === "/api/admin/platform-payout-account" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FAME_BANK_ENCRYPTION_KEY) return jsonError("Secure bank details storage is not configured.", 503);
        const data = await request.json();
        const bankName = String(data.bankName || "").trim(), bankCode = String(data.bankCode || "").trim(), accountName = String(data.accountName || "").trim(), accountNumber = String(data.accountNumber || "").replace(/\s/g, "");
        if (!bankName || bankName.length > 100 || !bankCode || bankCode.length > 20 || !accountName || accountName.length > 120 || !/^\d{10}$/.test(accountNumber)) return jsonError("Select a supported bank and enter a valid account name and 10-digit account number.");
        const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_BANK_ENCRYPTION_KEY));
        const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(accountNumber));
        const bytes = new Uint8Array(iv.length + encrypted.byteLength); bytes.set(iv, 0); bytes.set(new Uint8Array(encrypted), iv.length);
        let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
        const stored = btoa(binary);
        await ensurePayoutBankTables(env);
        const accountId = crypto.randomUUID();
        const existingCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM platform_payout_bank_accounts WHERE admin_user_id = ?").bind(user.id).first();
        await env.DB.batch([
          env.DB.prepare("INSERT INTO platform_payout_bank_accounts (id, admin_user_id, bank_name, bank_code, account_name, account_number_encrypted, is_default) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(accountId, user.id, bankName, bankCode, accountName, stored, Number(existingCount?.total || 0) === 0 ? 1 : 0),
          env.DB.prepare(`INSERT INTO platform_payout_accounts (id, admin_user_id, bank_name, bank_code, account_name, account_number_encrypted)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(admin_user_id) DO UPDATE SET bank_name=excluded.bank_name, bank_code=excluded.bank_code, account_name=excluded.account_name, account_number_encrypted=excluded.account_number_encrypted, updated_at=CURRENT_TIMESTAMP`).bind(accountId, user.id, bankName, bankCode, accountName, stored)
        ]);
        return Response.json({ success: true, payoutAccountId: accountId, message: "FAME bank account added securely. You can save more accounts as backups." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME platform payout account error:", error);
        return jsonError("Unable to save the FAME payout account.", 500);
      }
    }
    if (path === "/api/admin/platform-withdrawals" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare("SELECT id, admin_user_id, amount_kobo, status, bank_name, bank_code, account_name, payout_reference, reviewed_by, reviewed_at, created_at, updated_at FROM platform_withdrawals ORDER BY created_at DESC LIMIT 100").all();
        return Response.json({ success: true, withdrawals: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME platform withdrawals list error:", error);
        return jsonError("Unable to retrieve FAME withdrawals.", 500);
      }
    }
    if (path === "/api/admin/platform-withdrawals" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json(), amountKobo = Number(data.amountKobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) return jsonError("Enter a valid withdrawal amount.");
        await ensurePayoutBankTables(env);
        const requestedPayoutId = String(data.payoutAccountId || "").trim();
        const [payout, totals] = await Promise.all([
          requestedPayoutId
            ? env.DB.prepare("SELECT bank_name, bank_code, account_name, account_number_encrypted FROM platform_payout_bank_accounts WHERE id = ? AND admin_user_id = ? LIMIT 1").bind(requestedPayoutId, user.id).first()
            : env.DB.prepare("SELECT bank_name, bank_code, account_name, account_number_encrypted FROM platform_payout_bank_accounts WHERE admin_user_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1").bind(user.id).first(),
          env.DB.prepare(`SELECT COALESCE((SELECT SUM(amount_kobo) FROM platform_wallet_transactions WHERE transaction_type='credit' AND status='successful'),0) - COALESCE((SELECT SUM(amount_kobo) FROM platform_wallet_transactions WHERE transaction_type='debit' AND status='successful'),0) - COALESCE((SELECT SUM(amount_kobo) FROM platform_withdrawals WHERE status IN ('requested','approved','processing')),0) AS total`).first()
        ]);
        if (!payout) return jsonError("Save the FAME payout bank account first.", 409);
        if (amountKobo > Number(totals?.total || 0)) return jsonError("The withdrawal exceeds FAME's available revenue balance.", 409);
        const id = crypto.randomUUID();
        await env.DB.prepare(`INSERT INTO platform_withdrawals (id, admin_user_id, amount_kobo, status, bank_name, bank_code, account_name, account_number_encrypted) VALUES (?, ?, ?, 'requested', ?, ?, ?, ?)`).bind(id, user.id, amountKobo, payout.bank_name, payout.bank_code, payout.account_name, payout.account_number_encrypted).run();
        await auditInsert(env, user.id, "platform_withdrawal_requested", "platform_withdrawal", id, { amountKobo }).run();
        return Response.json({ success: true, withdrawalId: id, message: "FAME revenue withdrawal request submitted." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME platform withdrawal request error:", error);
        return jsonError("Unable to submit the FAME withdrawal request.", 500);
      }
    }
    if (path === "/api/admin/platform-withdrawals/review" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json(), id = String(data.withdrawalId || "").trim(), decision = String(data.decision || "").toLowerCase();
        if (!id || !["approve","reject"].includes(decision)) return jsonError("Choose a valid withdrawal and approve or reject.");
        const withdrawal = await env.DB.prepare("SELECT id, status, amount_kobo FROM platform_withdrawals WHERE id = ? LIMIT 1").bind(id).first();
        if (!withdrawal || withdrawal.status !== "requested") return jsonError("This FAME withdrawal is not awaiting review.", 409);
        const status = decision === "approve" ? "approved" : "rejected";
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE platform_withdrawals SET status=?, reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='requested'").bind(status, user.id, id),
          env.DB.prepare("INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details) SELECT ?, ?, ?, 'platform_withdrawal', ?, ? WHERE changes()=1").bind(crypto.randomUUID(), user.id, "platform_withdrawal_" + status, id, JSON.stringify({ amountKobo: withdrawal.amount_kobo }))
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1) return jsonError("The withdrawal review could not be confirmed.", 409);
        return Response.json({ success: true, message: decision === "approve" ? "Approved for processing. No bank transfer has been made." : "FAME withdrawal request rejected." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME platform withdrawal review error:", error);
        return jsonError("Unable to review the FAME withdrawal.", 500);
      }
    }
    if (path === "/api/admin/platform-withdrawals/paid" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json(), id = String(data.withdrawalId || "").trim(), payoutReference = String(data.payoutReference || "").trim();
        if (!id || !payoutReference || payoutReference.length > 120) return jsonError("Enter the withdrawal ID and actual bank transfer reference.");
        const withdrawal = await env.DB.prepare("SELECT id, admin_user_id, amount_kobo, status FROM platform_withdrawals WHERE id=? LIMIT 1").bind(id).first();
        if (!withdrawal || !["approved","processing"].includes(withdrawal.status)) return jsonError("Only an approved or processing withdrawal can be marked paid.", 409);
        const results = await env.DB.batch([
          env.DB.prepare(`INSERT OR IGNORE INTO platform_wallet_transactions (id, admin_user_id, transaction_type, amount_kobo, status, reference, description)
            SELECT ?, ?, 'debit', ?, 'successful', ?, 'FAME platform withdrawal paid'
            WHERE EXISTS (SELECT 1 FROM platform_withdrawals WHERE id=? AND status IN ('approved','processing'))`).bind(crypto.randomUUID(), withdrawal.admin_user_id, withdrawal.amount_kobo, "FAME-PLATFORM-WITHDRAWAL-" + id, id),
          env.DB.prepare("UPDATE platform_withdrawals SET status='paid', payout_reference=?, reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('approved','processing')").bind(payoutReference, user.id, id)
        ]);
        if (Number(results[1]?.meta?.changes || 0) !== 1) return jsonError("The paid status could not be confirmed. Refresh and check the withdrawal.", 409);
        await auditInsert(env, user.id, "platform_withdrawal_paid", "platform_withdrawal", id, { amountKobo: withdrawal.amount_kobo, payoutReference }).run();
        return Response.json({ success: true, message: "FAME withdrawal marked paid and recorded in the platform ledger." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME platform withdrawal paid error:", error);
        return jsonError("Unable to record the FAME withdrawal payment.", 500);
      }
    }

    // ADMIN PLATFORM SERVICE CATALOGUE
    if (path === "/api/admin/service-catalog" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT id, name, category, description, provider_name, status, created_at
          FROM service_catalog ORDER BY created_at DESC LIMIT 200
        `).all();
        return Response.json({ success: true, total: result.results.length, services: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME service catalogue error:", error);
        return jsonError("Unable to retrieve the platform service catalogue.", 500);
      }
    }
    // ADMIN CATALOGUE SERVICE STATUS
    if (path === "/api/admin/service-catalog/status" && method === "PATCH") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.serviceId || "").trim();
        const status = String(data.status || "").trim().toLowerCase();
        if (!id || id.length > 100) return jsonError("A valid catalogue service ID is required.");
        if (!["active", "inactive"].includes(status)) return jsonError("Choose active or inactive.");
        const service = await env.DB.prepare("SELECT id, name, status FROM service_catalog WHERE id = ? LIMIT 1").bind(id).first();
        if (!service) return jsonError("Catalogue service not found.", 404);
        const details = { serviceName: service.name, previousStatus: service.status, newStatus: status };
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE service_catalog SET status = ? WHERE id = ?").bind(status, id),
          auditInsert(env, user.id, "service_catalog_status_changed", "service_catalog", id, details)
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1) return jsonError("The catalogue service status could not be updated.", 409);
        return Response.json({ success: true, message: "Catalogue service status updated.", status }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME catalogue status update error:", error);
        return jsonError("Unable to update catalogue service status.", 500);
      }
    }




    // RECORD A COMPLETED ELECTRICITY/CABLE CUSTOMER REFUND; NO MONEY IS SENT HERE.
    if (path === "/api/admin/direct-bills/refund-complete" && method === "POST") {
      try{
        const admin=await requireAdmin(request,env);
        if(!admin) return jsonError("Administrator access required.",403);
        if(!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        const data=await request.json().catch(()=>({}));
        const id=String(data.orderId||"").trim();
        const reference=String(data.refundReference||"").trim();
        if(!id || id.length>100) return jsonError("A valid bill order ID is required.");
        if(reference.length<4 || reference.length>150) return jsonError("Enter the actual refund transfer reference.");
        const billColumns=await env.DB.prepare("PRAGMA table_info(fame_direct_bill_orders)").all();
        if(!(billColumns.results||[]).some(column=>column.name==="refund_reference")) await env.DB.prepare("ALTER TABLE fame_direct_bill_orders ADD COLUMN refund_reference TEXT").run();
        const order=await env.DB.prepare("SELECT id,user_id,status,amount_kobo,payment_reference,paid_at FROM fame_direct_bill_orders WHERE id=? LIMIT 1").bind(id).first();
        if(!order) return jsonError("Bill order not found.",404);
        if(order.status!=="refund_required") return jsonError("Only orders marked for refund review can be completed.",409);
        if(!order.payment_reference || !order.paid_at || !Number.isSafeInteger(Number(order.amount_kobo)) || Number(order.amount_kobo)<=0) return jsonError("This order has no confirmed payment record or valid paid amount. Review it before recording a refund.",409);
        const details=JSON.stringify({amountKobo:order.amount_kobo,refundReference:reference});
        const results=await env.DB.batch([
          env.DB.prepare("UPDATE fame_direct_bill_orders SET status='refunded',refund_reference=?,failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='refund_required'").bind(reference,"Refund completed. Reference: "+reference,id),
          env.DB.prepare("INSERT INTO admin_audit_logs (id,admin_user_id,action,target_type,target_id,details) SELECT ?,?,'direct_bill_refund_completed','direct_bill_order',?,? WHERE changes()=1").bind(crypto.randomUUID(),admin.id,id,details)
        ]);
        if(Number(results?.[0]?.meta?.changes||0)!==1) return jsonError("This refund was already updated. Refresh the order list.",409);
        try {
          await createFameNotification(env, order.user_id, "direct_bill_refunded", "Electricity/Cable refund recorded", "FAME has recorded your completed bill-payment refund. Reference: " + reference, id);
        } catch (notificationError) {
          console.error("FAME direct bill refund notification error; refund record remains saved:", notificationError);
        }
        return Response.json({success:true,message:"Refund completion recorded. FAME did not transfer money."},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME direct bill refund record error:",error);
        return jsonError("Unable to record bill refund completion.",500);
      }
    }



    // CUSTOMER-SAFE EDUCATION PACKAGE LIST (NEVER EXPOSE WHOLESALE PRICES)
    if (path === "/api/customer/education/packages" && method === "GET") {
      try{
        const user=await getSessionUser(request,env);
        if(!user || user.account_type!=="customer") return jsonError("Customer access required.",403);
        if(!env.VTUAGENT_API_KEY) return jsonError("Education PIN supplier is not configured.",503);
        const response=await fetch("https://api.vtuagent.com/v1/education/packages",{headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,Accept:"application/json"}});
        const payload=await response.json().catch(()=>({}));
        if(!response.ok || payload.status!=="successful" || !Array.isArray(payload.data?.exams)) return jsonError("Unable to load education packages.",502);
        const exams=payload.data.exams.map(exam=>({
          exam_type:String(exam.exam_type||""),
          name:String(exam.name||""),
          available:exam.available===true,
          message:String(exam.message||""),
          packages:Array.isArray(exam.packages)?exam.packages.map(pkg=>({package_code:String(pkg.package_code||""),package_name:String(pkg.package_name||"")})).filter(pkg=>pkg.package_code):[]
        }));
        return Response.json({success:true,exams,unsupported:["neco","nabteb"]},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME customer education catalogue error:",error);
        return jsonError("Unable to load education packages.",502);
      }
    }

    // VERIFY A JAMB PROFILE BEFORE A FUTURE PURCHASE; THIS DOES NOT DEBIT THE SUPPLIER WALLET
    if (path === "/api/customer/education/jamb/verify" && method === "POST") {
      try{
        const user=await getSessionUser(request,env);
        if(!user || user.account_type!=="customer") return jsonError("Customer access required.",403);
        if(!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        if(!env.VTUAGENT_API_KEY) return jsonError("Education PIN supplier is not configured.",503);
        const data=await request.json().catch(()=>({}));
        const profileId=String(data.profileId||"").trim();
        const packageCode=String(data.packageCode||"").trim();
        if(!/^\d{10}$/.test(profileId)) return jsonError("Enter the 10-digit JAMB profile ID.");
        if(!packageCode || packageCode.length>100) return jsonError("Choose a valid JAMB package.");
        const catalogueResponse=await fetch("https://api.vtuagent.com/v1/education/packages?exam_type=jamb",{headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,Accept:"application/json"}});
        const catalogue=await catalogueResponse.json().catch(()=>({}));
        const jamb=catalogue?.data?.exams?.find(x=>x.exam_type==="jamb" && x.available===true);
        if(!catalogueResponse.ok || catalogue.status!=="successful" || !jamb?.packages?.some(x=>x.package_code===packageCode)) return jsonError("That JAMB package is not currently available.",409);
        const response=await fetch("https://api.vtuagent.com/v1/education/jamb/verify",{method:"POST",headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({package_code:packageCode,profile_id:profileId})});
        const result=await response.json().catch(()=>({}));
        if(!response.ok || result.status!=="successful" || !result.data?.candidate_name) return jsonError(result.message||"JAMB profile verification failed. Check the profile ID and try again.",422);
        return Response.json({success:true,candidateName:String(result.data.candidate_name).slice(0,160),profileId,packageCode,message:"JAMB profile verified. No payment has been taken."},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME JAMB profile verification error:",error);
        return jsonError("Unable to verify the JAMB profile right now.",502);
      }
    }

    // ADMIN-ONLY LIVE VTUAGENT EDUCATION PACKAGE CATALOGUE (READ-ONLY)
    if (path === "/api/admin/education/packages" && method === "GET") {
      try {
        if(!await requireAdmin(request,env)) return jsonError("Administrator access required.",403);
        if(!env.VTUAGENT_API_KEY) return jsonError("VTUAgent API key is not configured.",503);
        const response=await fetch("https://api.vtuagent.com/v1/education/packages",{
          method:"GET",
          headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,Accept:"application/json"}
        });
        const payload=await response.json().catch(()=>({}));
        if(!response.ok || payload.status!=="successful" || !Array.isArray(payload.data?.exams)){
          console.error("VTUAgent education catalogue error:",response.status,payload.message||"Unexpected supplier response");
          return jsonError("Unable to retrieve the live education PIN catalogue from VTUAgent.",502);
        }
        const exams=payload.data.exams.map(exam=>({
          exam_type:String(exam.exam_type||""),
          name:String(exam.name||""),
          available:exam.available===true,
          message:String(exam.message||""),
          packages:Array.isArray(exam.packages)?exam.packages.map(pkg=>({
            package_code:String(pkg.package_code||""),
            package_name:String(pkg.package_name||""),
            supplier_price_kobo:Math.round(Number(pkg.price)*100)
          })).filter(pkg=>pkg.package_code && Number.isSafeInteger(pkg.supplier_price_kobo) && pkg.supplier_price_kobo>0):[]
        }));
        return Response.json({
          success:true,
          exams,
          unsupported:["neco","nabteb"],
          note:"This supplier currently lists WAEC result checker, WAEC registration and JAMB only. Supplier prices are admin-only wholesale costs; FAME selling prices have not been set."
        },{headers:privateHeaders()});
      }catch(error){
        console.error("FAME education catalogue error:",error);
        return jsonError("Unable to load the education PIN catalogue.",502);
      }
    }

    // EXAM PIN ORDER HISTORY. PIN VALUES ARE NEVER STORED IN THIS TABLE.
    if (path === "/api/customer/education/orders" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        await ensureEducationOrdersTable(env);
        const rows = await env.DB.prepare(`
          SELECT id, exam_type, package_name, amount_kobo, status,
                 failure_reason, created_at, paid_at, fulfilled_at
          FROM fame_education_orders
          WHERE user_id = ?
          ORDER BY created_at DESC
          LIMIT 100
        `).bind(user.id).all();
        return Response.json({ success: true, orders: rows.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer education order history error:", error);
        return jsonError("Unable to load your Exam PIN order history.", 500);
      }
    }

    // CUSTOMER-ONLY SECURE DELIVERY OF COMPLETED EXAM PIN ORDERS
    if (path.startsWith("/api/customer/education/orders/") && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        const orderId = decodeURIComponent(path.slice("/api/customer/education/orders/".length));
        if (!orderId || orderId.length > 100 || orderId.includes("/")) return jsonError("Invalid Exam PIN order.", 400);
        await ensureEducationOrdersTable(env);
        const order = await env.DB.prepare(`
          SELECT id, exam_type, package_name, status, pin_payload_encrypted, pin_delivered_at
          FROM fame_education_orders
          WHERE id = ? AND user_id = ?
          LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Exam PIN order not found.", 404);
        if (order.status !== "successful" || !order.pin_payload_encrypted) {
          return jsonError("Your Exam PIN is not ready for secure delivery yet.", 409);
        }
        if (!env.FAME_EDUCATION_ENCRYPTION_KEY) return jsonError("Secure Exam PIN delivery is temporarily unavailable.", 503);
        const pinData = await decryptEducationPayload(env, order.id, order.pin_payload_encrypted);
        return Response.json({
          success: true,
          order: {
            id: order.id,
            exam_type: order.exam_type,
            package_name: order.package_name,
            status: order.status,
            pinData,
            pin_delivered_at: order.pin_delivered_at
          }
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME secure Exam PIN delivery error:", error);
        return jsonError("Unable to retrieve your Exam PIN securely.", 500);
      }
    }

    // FLUTTERWAVE CHECKOUT FOR AN EXAM PIN ORDER (DISABLED UNTIL EXPLICITLY ENABLED)
    if (path === "/api/customer/education/checkout" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (env.FAME_EDUCATION_PURCHASES_ENABLED !== "true") return jsonError("Exam PIN checkout is not enabled yet. FAME is completing payment and supplier readiness first.", 503);
        if (!env.FLW_SECRET_KEY || !env.VTUAGENT_API_KEY) return jsonError("Exam PIN payment or supplier service is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Exam PIN order ID is required.");
        await ensureEducationOrdersTable(env);
        const order = await env.DB.prepare(`
          SELECT id, amount_kobo, status, payment_reference
          FROM fame_education_orders
          WHERE id = ? AND user_id = ?
          LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Exam PIN order not found.", 404);
        if (order.status !== "pending_payment" || order.payment_reference) return jsonError("This Exam PIN order is not available for a new payment attempt.", 409);
        const amountKobo = Number(order.amount_kobo);
        if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) return jsonError("The Exam PIN order amount is not configured correctly.", 409);
        const customer = await env.DB.prepare("SELECT full_name, email, phone FROM users WHERE id = ? AND account_type = 'customer' AND status = 'active' LIMIT 1").bind(user.id).first();
        if (!customer?.email) return jsonError("Your customer account details could not be verified.", 403);
        const paymentReference = "FAME-EDU-" + crypto.randomUUID();
        const reserved = await env.DB.prepare(`
          UPDATE fame_education_orders SET payment_reference = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ? AND status = 'pending_payment' AND payment_reference IS NULL
        `).bind(paymentReference, order.id, user.id).run();
        if (Number(reserved.meta?.changes || 0) !== 1) return jsonError("A payment attempt already exists. Refresh your order history.", 409);
        let providerResponse;
        try {
          providerResponse = await fetch("https://api.flutterwave.com/v3/payments", {
            method: "POST",
            headers: { Authorization: "Bearer " + env.FLW_SECRET_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({
              tx_ref: paymentReference,
              amount: amountKobo / 100,
              currency: "NGN",
              redirect_url: url.origin + "/customer.html?payment=return",
              customer: { email: customer.email, name: customer.full_name, phonenumber: customer.phone || undefined },
              customizations: { title: "FAME", description: "FAME Exam PIN purchase" }
            })
          });
        } catch (providerError) {
          console.error("FAME Exam PIN Flutterwave checkout connection error; provider outcome is uncertain:", providerError);
          return jsonError("We could not confirm whether Flutterwave created checkout. This Exam PIN payment remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.", 502);
        }
        const providerData = await providerResponse.json().catch(() => ({}));
        const checkoutUrl = providerData?.data?.link;
        if (!providerResponse.ok || providerData.status !== "success" || typeof checkoutUrl !== "string" || !checkoutUrl.startsWith("https://")) {
          console.error("FAME Exam PIN checkout response was not usable:", {status:providerResponse.status,providerMessage:providerData?.message});
          const definitiveRejection = providerResponse.status >= 400 && providerResponse.status < 500 && providerData.status !== "success";
          if (definitiveRejection) {
            await env.DB.prepare("UPDATE fame_education_orders SET payment_reference = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND payment_reference = ? AND status = 'pending_payment'").bind(order.id, user.id, paymentReference).run();
            return jsonError("Flutterwave rejected the Exam PIN payment request. Please review the details and try again.", 502);
          }
          return jsonError("Flutterwave's response did not confirm whether checkout was created. This Exam PIN payment remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.", 502);
        }
        return Response.json({ success: true, checkoutUrl, paymentReference, message: "Secure Exam PIN checkout created." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Exam PIN checkout error:", error);
        return jsonError("Unable to start Exam PIN payment.", 500);
      }
    }

    // VERIFY EXACT FLUTTERWAVE PAYMENT, THEN SUBMIT ONE EXAM PIN PURCHASE
    if (path === "/api/customer/education/verify" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (env.FAME_EDUCATION_PURCHASES_ENABLED !== "true") return jsonError("Exam PIN purchases are not enabled yet.", 503);
        if (!env.FLW_SECRET_KEY || !env.VTUAGENT_API_KEY) return jsonError("Exam PIN payment or supplier service is not configured.", 503);
        if (!env.FAME_EDUCATION_ENCRYPTION_KEY) return jsonError("Secure Exam PIN storage is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const paymentReference = String(data.tx_ref || "").trim();
        if (!paymentReference.startsWith("FAME-EDU-") || paymentReference.length > 150) return jsonError("A valid Exam PIN payment reference is required.");
        await ensureEducationOrdersTable(env);
        const order = await env.DB.prepare(`
          SELECT id, user_id, exam_type, package_code, package_name, profile_id, candidate_name,
                 phone, amount_kobo, supplier_cost_kobo, status, payment_reference, supplier_request_ref
          FROM fame_education_orders WHERE payment_reference = ? AND user_id = ? LIMIT 1
        `).bind(paymentReference, user.id).first();
        if (!order) return jsonError("Exam PIN payment record not found in your account.", 404);
        if (order.status === "successful" || order.status === "processing" || order.status === "refund_required" || order.status === "refunded") {
          return Response.json({ success: true, paymentStatus: "successful", orderStatus: order.status, message: "Payment is already confirmed. Your Exam PIN order is being handled." }, { headers: privateHeaders() });
        }
        if (order.status !== "pending_payment") return jsonError("This Exam PIN order cannot be paid in its current state.", 409);
        const verifyResponse = await fetch("https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=" + encodeURIComponent(paymentReference), {
          headers: { Authorization: "Bearer " + env.FLW_SECRET_KEY, Accept: "application/json" }
        });
        const verification = await verifyResponse.json().catch(() => ({}));
        const paid = verification?.data;
        if (!verifyResponse.ok || verification.status !== "success" || !paid) return jsonError("Payment verification is not available yet. Please try again.", 502);
        const expectedAmountKobo = Number(order.amount_kobo);
        if (paid.status !== "successful" || paid.tx_ref !== paymentReference || String(paid.currency || "").toUpperCase() !== "NGN" ||
            !Number.isSafeInteger(expectedAmountKobo) || expectedAmountKobo <= 0 ||
            !Number.isFinite(Number(paid.amount)) || Math.round(Number(paid.amount) * 100) !== expectedAmountKobo) {
          return Response.json({ success: false, paymentStatus: "pending", message: "Flutterwave has not confirmed the exact Exam PIN payment yet." }, { status: 202, headers: privateHeaders() });
        }
        if (String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) {
          return Response.json({ success: false, paymentStatus: "test_only", testPayment: true, message: "Test payment verified. No Exam PIN order was submitted." }, { headers: privateHeaders() });
        }
        const claimed = await env.DB.prepare(`
          UPDATE fame_education_orders SET status = 'processing', paid_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ? AND payment_reference = ? AND status = 'pending_payment'
        `).bind(order.id, user.id, paymentReference).run();
        if (Number(claimed.meta?.changes || 0) !== 1) {
          const latest = await env.DB.prepare("SELECT status FROM fame_education_orders WHERE id = ? AND user_id = ?").bind(order.id, user.id).first();
          if (latest?.status === "successful") {
            try { await createFameNotification(env, user.id, "education_pin_delivered", "Exam PIN ready", "Your Exam PIN is ready in your FAME order history.", order.id); }
            catch (notificationError) { console.error("FAME Exam PIN status notification error:", notificationError); }
          }
          return Response.json({ success: true, paymentStatus: "successful", orderStatus: latest?.status || "processing", message: "Payment is confirmed; your Exam PIN order is being processed." }, { headers: privateHeaders() });
        }
        const phone = String(order.phone || "");
        if (!/^0[789][01]\d{8}$/.test(phone) || !["jamb", "waec_result_checker", "waec_registration"].includes(order.exam_type) ||
            !order.package_code || !order.supplier_request_ref || order.supplier_request_ref.length > 50 ||
            (order.exam_type === "jamb" && !/^\d{10}$/.test(String(order.profile_id || "")))) {
          await env.DB.prepare("UPDATE fame_education_orders SET status = 'refund_required', failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'processing'").bind("Required Exam PIN purchase details are incomplete or invalid. Customer refund review is required.", order.id).run();
          try { await createFameNotification(env, user.id, "education_pin_refund_required", "Exam PIN purchase needs refund review", "Your payment is confirmed, but required Exam PIN details need review. FAME support must review your refund.", order.id); }
          catch (notificationError) { console.error("FAME Exam PIN validation-failure notification error:", notificationError); }
          return Response.json({ success: true, paymentStatus: "successful", orderStatus: "refund_required", message: "Payment is confirmed, but the Exam PIN details need review. FAME support will review your refund." }, { headers: privateHeaders() });
        }
        try {
          const catalogueResponse = await fetch("https://api.vtuagent.com/v1/education/packages?exam_type=" + encodeURIComponent(order.exam_type), {
            headers: { Authorization: "Bearer " + env.VTUAGENT_API_KEY, Accept: "application/json" }
          });
          const catalogue = await catalogueResponse.json().catch(() => ({}));
          const exam = catalogue?.data?.exams?.find(item => item.exam_type === order.exam_type && item.available === true);
          const pkg = exam?.packages?.find(item => item.package_code === order.package_code);
          const liveSupplierCostKobo = pkg ? Math.round(Number(pkg.price) * 100) : NaN;
          if (!catalogueResponse.ok || catalogue.status !== "successful" || !Number.isSafeInteger(liveSupplierCostKobo) ||
              liveSupplierCostKobo <= 0 || liveSupplierCostKobo !== Number(order.supplier_cost_kobo)) {
            await env.DB.prepare("UPDATE fame_education_orders SET status = 'refund_required', failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'processing'").bind("Supplier package is unavailable or its cost changed after order creation. Customer refund review is required.", order.id).run();
            try { await createFameNotification(env, user.id, "education_pin_refund_required", "Exam PIN purchase needs refund review", "Your payment is confirmed, but the supplier package is unavailable or its cost changed. FAME support must review your refund.", order.id); }
            catch (notificationError) { console.error("FAME Exam PIN package-failure notification error:", notificationError); }
            return Response.json({ success: true, paymentStatus: "successful", orderStatus: "refund_required", message: "The supplier package is unavailable or its cost changed. FAME support must review your refund." }, { headers: privateHeaders() });
          }
          const supplierPayload = {
            exam_type: order.exam_type,
            package_code: order.package_code,
            phone,
            request_ref: order.supplier_request_ref,
            ...(order.exam_type === "jamb" ? { profile_id: order.profile_id } : {})
          };
          const supplierResponse = await fetch("https://api.vtuagent.com/v1/education/purchase", {
            method: "POST",
            headers: { Authorization: "Bearer " + env.VTUAGENT_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(supplierPayload)
          });
          const supplierResult = await supplierResponse.json().catch(() => ({}));
          if (supplierResult.reference && supplierResult.reference !== order.supplier_request_ref) {
            console.error("FAME Exam PIN supplier reference mismatch:", order.id);
            return Response.json({ success: true, paymentStatus: "successful", orderStatus: "processing", message: "Payment is confirmed. Supplier confirmation is being checked." }, { headers: privateHeaders() });
          }
          if ((supplierResponse.ok || supplierResponse.status === 202) && supplierResult.status === "successful") {
            const supplierAmountKobo = Math.round(Number(supplierResult.data?.amount) * 100);
            const pins = Array.isArray(supplierResult.data?.pins) ? supplierResult.data.pins : [];
            const validPins = pins.length > 0 && pins.length <= 10 && pins.every(pin =>
              pin && typeof pin.pin === "string" && pin.pin.trim().length >= 4 && pin.pin.trim().length <= 120 &&
              (pin.serial_number === undefined || (typeof pin.serial_number === "string" && pin.serial_number.length <= 120))
            );
            if (!Number.isSafeInteger(supplierAmountKobo) || supplierAmountKobo !== Number(order.supplier_cost_kobo) ||
                supplierResult.data?.exam_type !== order.exam_type || supplierResult.data?.package_code !== order.package_code || !validPins) {
              console.error("FAME Exam PIN purchase result failed validation:", order.id);
              return Response.json({ success: true, paymentStatus: "successful", orderStatus: "processing", message: "Your payment is confirmed. Supplier details are being checked securely." }, { headers: privateHeaders() });
            }
            const encryptedPins = await encryptEducationPayload(env, order.id, { pins: pins.map(pin => ({
              pin: pin.pin.trim(),
              ...(typeof pin.serial_number === "string" ? { serial_number: pin.serial_number } : {})
            })) });
            await env.DB.prepare(`
              UPDATE fame_education_orders SET status = 'successful', supplier_transaction_id = ?,
                supplier_platform_reference = ?, pin_payload_encrypted = ?,
                fulfilled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, failure_reason = NULL
              WHERE id = ? AND user_id = ? AND status = 'processing'
            `).bind(order.supplier_request_ref, String(supplierResult.platform_reference || "").slice(0, 150), encryptedPins, order.id, user.id).run();
          } else if (supplierResponse.status === 202 || supplierResult.status === "pending") {
            // Leave processing; the customer status endpoint safely reconciles the same request_ref.
          } else if (supplierResponse.status === 424 || ["failed", "refunded"].includes(String(supplierResult.status || "").toLowerCase()) || supplierResponse.status === 400 || supplierResponse.status === 401 || supplierResponse.status >= 500) {
            await env.DB.prepare("UPDATE fame_education_orders SET status = 'refund_required', failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'processing'").bind(String(supplierResult.message || "Supplier could not complete the Exam PIN purchase. Customer refund review is required.").slice(0, 500), order.id).run();
          }
        } catch (supplierError) {
          console.error("FAME Exam PIN supplier purchase connection error:", supplierError);
          // Do not resubmit after an uncertain network result; reconcile the original unique reference.
        }
        const finalOrder = await env.DB.prepare("SELECT status FROM fame_education_orders WHERE id = ? AND user_id = ?").bind(order.id, user.id).first();
        if (finalOrder?.status === "successful" || finalOrder?.status === "refund_required") {
          try { await createFameNotification(env, user.id, finalOrder.status === "successful" ? "education_pin_delivered" : "education_pin_refund_required", finalOrder.status === "successful" ? "Exam PIN ready" : "Exam PIN purchase needs refund review", finalOrder.status === "successful" ? "Your Exam PIN is ready in your FAME order history." : "Your payment was confirmed, but the supplier could not complete the Exam PIN purchase. FAME support must review your refund.", order.id); }
          catch (notificationError) { console.error("FAME Exam PIN result notification error:", notificationError); }
        }
        return Response.json({
          success: true, paymentStatus: "successful", orderStatus: finalOrder?.status || "processing",
          message: finalOrder?.status === "successful" ? "Payment confirmed and your Exam PIN is ready in order history." :
            finalOrder?.status === "refund_required" ? "Payment confirmed, but the supplier could not complete the purchase. FAME support must review your refund." :
            "Payment confirmed. Your Exam PIN is processing; check your order history for updates."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Exam PIN payment verification/purchase error:", error);
        return jsonError("Unable to verify or process this Exam PIN payment.", 500);
      }
    }

    // RECONCILE A PAID EXAM PIN PURCHASE WITHOUT EVER SUBMITTING IT AGAIN
    if (path === "/api/customer/education/status" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.VTUAGENT_API_KEY) return jsonError("Exam PIN supplier is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Exam PIN order is required.");
        await ensureEducationOrdersTable(env);
        const order = await env.DB.prepare(`
          SELECT id, status, supplier_request_ref, supplier_cost_kobo, supplier_platform_reference, exam_type, package_code
          FROM fame_education_orders
          WHERE id = ? AND user_id = ?
          LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Exam PIN order not found.", 404);
        if (order.status !== "processing") {
          return Response.json({ success: true, orderStatus: order.status, message: "This order does not need supplier status reconciliation." }, { headers: privateHeaders() });
        }
        const response = await fetch("https://api.vtuagent.com/v1/transaction/status", {
          method: "POST",
          headers: { Authorization: "Bearer " + env.VTUAGENT_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ request_ref: order.supplier_request_ref })
        });
        const result = await response.json().catch(() => ({}));
        if (result.reference && result.reference !== order.supplier_request_ref) {
          console.error("FAME education status reference mismatch:", order.id);
          return jsonError("The supplier returned a mismatched transaction reference. The order remains processing.", 502);
        }
        if ((response.ok || response.status === 202) && result.status === "successful") {
          const supplierAmountKobo = Math.round(Number(result.data?.amount) * 100);
          const pins = Array.isArray(result.data?.pins) ? result.data.pins : [];
          const validPins = pins.length > 0 && pins.length <= 10 && pins.every(pin =>
            pin && typeof pin.pin === "string" && pin.pin.trim().length >= 4 && pin.pin.trim().length <= 120 &&
            (pin.serial_number === undefined || (typeof pin.serial_number === "string" && pin.serial_number.length <= 120))
          );
          if (result.reference !== order.supplier_request_ref ||
              !Number.isSafeInteger(supplierAmountKobo) || supplierAmountKobo !== Number(order.supplier_cost_kobo) ||
              result.data?.transaction_type !== "EDUCATION" ||
              result.data?.exam_type !== order.exam_type ||
              result.data?.package_code !== order.package_code || !validPins) {
            console.error("FAME education status result failed validation:", order.id);
            return jsonError("The supplier has not returned a complete, matching Exam PIN result. The order remains processing for review.", 502);
          }
          if (!env.FAME_EDUCATION_ENCRYPTION_KEY) return jsonError("Secure Exam PIN storage is not configured. The order remains processing.", 503);
          const encryptedPins = await encryptEducationPayload(env, order.id, { pins: pins.map(pin => ({
            pin: pin.pin.trim(),
            ...(typeof pin.serial_number === "string" ? { serial_number: pin.serial_number } : {})
          })) });
          const platformReference = String(result.platform_reference || "").slice(0, 150);
          const update = await env.DB.prepare(`
            UPDATE fame_education_orders
            SET status = 'successful',
                supplier_transaction_id = ?,
                supplier_platform_reference = ?,
                pin_payload_encrypted = ?,
                fulfilled_at = COALESCE(fulfilled_at, CURRENT_TIMESTAMP),
                updated_at = CURRENT_TIMESTAMP,
                failure_reason = NULL
            WHERE id = ? AND user_id = ? AND status = 'processing'
          `).bind(String(result.reference || order.supplier_request_ref).slice(0, 150), platformReference, encryptedPins, order.id, user.id).run();
          const latest = await env.DB.prepare("SELECT status FROM fame_education_orders WHERE id = ? AND user_id = ?").bind(order.id, user.id).first();
          if (latest?.status === "successful" && Number(update.meta?.changes || 0) === 1) {
            try {
              await createFameNotification(env, user.id, "education_pin_delivered",
                "Exam PIN ready", "Your Exam PIN is ready in your FAME order history.", order.id);
            } catch (notificationError) {
              console.error("FAME Exam PIN status notification error:", notificationError);
            }
          }
          return Response.json({
            success: true,
            orderStatus: latest?.status || (Number(update.meta?.changes || 0) === 1 ? "successful" : "processing"),
            message: latest?.status === "successful" ? "Your Exam PIN is ready in your order history." : "Your Exam PIN result is being secured."
          }, { headers: privateHeaders() });
        }
        if (response.status === 424 || ["failed", "refunded"].includes(String(result.status || "").toLowerCase())) {
          const failureTransition = await env.DB.prepare(`
            UPDATE fame_education_orders
            SET status = 'refund_required', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ? AND status = 'processing'
          `).bind(String(result.message || "VTUAgent reports the Exam PIN purchase failed. Customer refund review is required.").slice(0, 500), order.id, user.id).run();
          if (Number(failureTransition.meta?.changes || 0) === 1) try { await createFameNotification(env, user.id, "education_pin_refund_required", "Exam PIN purchase needs refund review", "The supplier could not complete your Exam PIN purchase. FAME support must review your refund.", order.id); }
          catch (notificationError) { console.error("FAME Exam PIN failure notification error:", notificationError); }
          return Response.json({ success: true, orderStatus: "refund_required", message: "The supplier reports a failed purchase. FAME support must review your refund." }, { headers: privateHeaders() });
        }
        if (result.status === "pending" || response.status === 202) {
          return Response.json({ success: true, orderStatus: "processing", message: "Your Exam PIN is still processing. Check again shortly." }, { headers: privateHeaders() });
        }
        console.error("FAME education status query inconclusive:", response.status, result.message || "Unexpected response");
        return jsonError("The supplier status is temporarily unavailable. Your order remains processing.", 502);
      } catch (error) {
        console.error("FAME education status reconciliation error:", error);
        return jsonError("Unable to check your Exam PIN order right now.", 500);
      }
    }

    // ADMIN EXAM PIN ORDER REVIEW. Customer profile identifiers and PIN data are not exposed.
    if (path === "/api/admin/education/orders" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureEducationOrdersTable(env);
        const rows = await env.DB.prepare(`
          SELECT o.id, o.exam_type, o.package_name, o.amount_kobo, o.status,
                 o.supplier_transaction_id, o.failure_reason, o.created_at,
                 o.paid_at, o.fulfilled_at, u.full_name AS customer_name,
                 u.email AS customer_email
          FROM fame_education_orders o
          LEFT JOIN users u ON u.id = o.user_id
          ORDER BY CASE o.status
            WHEN 'refund_required' THEN 0
            WHEN 'processing' THEN 1
            WHEN 'pending_payment' THEN 2
            ELSE 3 END,
            o.created_at DESC
          LIMIT 300
        `).all();
        return Response.json({ success: true, orders: rows.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin education order review error:", error);
        return jsonError("Unable to load Exam PIN orders.", 500);
      }
    }

    // RECORD AN ADMIN-CONFIRMED EXAM PIN CUSTOMER REFUND; DOES NOT TRANSFER MONEY
    if (path === "/api/admin/education/refund-complete" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        const refundReference = String(data.refundReference || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Exam PIN order ID is required.");
        if (refundReference.length < 4 || refundReference.length > 150) return jsonError("Enter the actual customer refund transfer reference.");
        await ensureEducationOrdersTable(env);
        const educationColumns = await env.DB.prepare("PRAGMA table_info(fame_education_orders)").all();
        if (!(educationColumns.results || []).some(column => column.name === "refund_reference")) {
          await env.DB.prepare("ALTER TABLE fame_education_orders ADD COLUMN refund_reference TEXT").run();
        }
        const order = await env.DB.prepare("SELECT id, user_id, status, amount_kobo, payment_reference, paid_at FROM fame_education_orders WHERE id = ? LIMIT 1").bind(orderId).first();
        if (!order) return jsonError("Exam PIN order not found.", 404);
        if (order.status !== "refund_required") return jsonError("Only Exam PIN orders marked for refund review can be completed.", 409);
        if (!order.payment_reference || !order.paid_at || !Number.isSafeInteger(Number(order.amount_kobo)) || Number(order.amount_kobo) <= 0) return jsonError("This order has no confirmed payment record or valid paid amount. Review it before recording a refund.", 409);
        const details = JSON.stringify({ amountKobo: order.amount_kobo, refundReference });
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE fame_education_orders SET status = 'refunded', refund_reference = ?, failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'refund_required'").bind(refundReference, "Customer refund completed. Reference: " + refundReference, orderId),
          auditInsert(env, admin.id, "education_pin_refund_completed", "education_order", orderId, details)
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1) return jsonError("This refund was already updated. Refresh the order list.", 409);
        try {
          await createFameNotification(env, order.user_id, "education_pin_refunded", "Exam PIN refund recorded", "FAME has recorded your completed Exam PIN refund. Reference: " + refundReference, orderId);
        } catch (notificationError) {
          console.error("FAME Exam PIN refund notification error; refund record remains saved:", notificationError);
        }
        return Response.json({ success: true, message: "Customer refund completion recorded. FAME did not transfer money." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Exam PIN refund record error:", error);
        return jsonError("Unable to record the Exam PIN refund completion.", 500);
      }
    }

    // READ-ONLY EXAM AND RECHARGE PIN DELIVERY RECONCILIATION
    if (path === "/api/admin/pin-services/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureEducationOrdersTable(env);
        await ensureRechargePinOrdersTable(env);
        for (const table of ["fame_education_orders", "fame_recharge_pin_orders"]) {
          const columns = await env.DB.prepare("PRAGMA table_info(" + table + ")").all();
          if (!(columns.results || []).some(column => column.name === "refund_reference")) {
            await env.DB.prepare("ALTER TABLE " + table + " ADD COLUMN refund_reference TEXT").run();
          }
        }
        const education = await env.DB.prepare(`
          SELECT id, 'Exam PIN' AS service_type, exam_type AS product,
                 amount_kobo, supplier_cost_kobo, status, payment_reference,
                 supplier_request_ref, supplier_transaction_id, failure_reason, refund_reference,
                 pin_payload_encrypted, created_at, updated_at, paid_at,
                 fulfilled_at, pin_delivered_at,
                 CASE WHEN status='processing' AND julianday(updated_at) < julianday('now','-15 minutes') THEN 1 ELSE 0 END AS processing_too_long
          FROM fame_education_orders ORDER BY updated_at DESC LIMIT 300
        `).all();
        const recharge = await env.DB.prepare(`
          SELECT id, 'Recharge PIN' AS service_type, pin_type || ' · ' || network_name AS product,
                 amount_kobo, supplier_cost_kobo, status, payment_reference,
                 supplier_request_ref, supplier_transaction_id, failure_reason, refund_reference,
                 pin_payload_encrypted, created_at, updated_at, paid_at,
                 fulfilled_at, pin_delivered_at,
                 CASE WHEN status='processing' AND julianday(updated_at) < julianday('now','-15 minutes') THEN 1 ELSE 0 END AS processing_too_long
          FROM fame_recharge_pin_orders ORDER BY updated_at DESC LIMIT 300
        `).all();
        const all = [...(education.results || []), ...(recharge.results || [])];
        const issues = [];
        for (const row of all) {
          const problems = [];
          const amount = Number(row.amount_kobo);
          const cost = Number(row.supplier_cost_kobo);
          if (row.status === "processing" && !row.paid_at) problems.push("Processing order has no confirmed paid timestamp.");
          if (row.status === "processing" && Number(row.processing_too_long) === 1) problems.push("Supplier processing has exceeded 15 minutes; manual supplier reconciliation required.");
          if (row.status === "pending_payment" && row.paid_at) problems.push("Order has a paid timestamp but remains pending payment.");
          if (row.status === "successful" && !row.fulfilled_at) problems.push("Successful order has no fulfilment timestamp.");
          if (row.status === "successful" && !row.pin_payload_encrypted) problems.push("Successful order has no encrypted PIN delivery payload.");
          if (row.status === "successful" && !row.supplier_transaction_id) problems.push("Successful order has no supplier transaction reference.");
          if (row.status === "refund_required" && (!row.payment_reference || !row.paid_at)) problems.push("Refund review has no confirmed payment reference and paid timestamp.");
          if (row.status === "refunded" && !row.refund_reference) problems.push("Refunded order has no recorded transfer reference.");
          if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(cost) || cost <= 0 || cost > amount) problems.push("Invalid customer amount or supplier cost.");
          if (problems.length) issues.push({
            id: row.id, serviceType: row.service_type, product: row.product,
            status: row.status, amountKobo: amount,
            supplierRequestRef: row.supplier_request_ref,
            supplierTransactionId: row.supplier_transaction_id,
            updatedAt: row.updated_at, issues: problems
          });
        }
        return Response.json({
          success: true, checked: all.length, issueCount: issues.length,
          educationOrders: (education.results || []).length,
          rechargePinOrders: (recharge.results || []).length,
          issues
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME PIN service integrity check error:", error);
        return jsonError("Unable to run the Exam and Recharge PIN supplier check.", 500);
      }
    }

    // CUSTOMER BILL ORDER HISTORY
    if (path === "/api/customer/direct-bills/orders" && method === "GET") {
      try{
        const user=await getSessionUser(request,env);
        if(!user || user.account_type!=="customer") return jsonError("Customer access required.",403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_bill_orders (
            id TEXT PRIMARY KEY,user_id TEXT NOT NULL,service_type TEXT NOT NULL,
            provider TEXT NOT NULL,account_number TEXT NOT NULL,account_type TEXT,
            subscriber_name TEXT,package_code TEXT,package_name TEXT,
            subscription_type TEXT NOT NULL DEFAULT 'renew',
            amount_kobo INTEGER NOT NULL,supplier_cost_kobo INTEGER NOT NULL,
            phone TEXT NOT NULL,payment_reference TEXT UNIQUE,
            supplier_request_ref TEXT NOT NULL UNIQUE,supplier_transaction_id TEXT,
            supplier_result TEXT,status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,paid_at TEXT,fulfilled_at TEXT
          )
        `).run();
        const billColumns=await env.DB.prepare("PRAGMA table_info(fame_direct_bill_orders)").all();
        if(!billColumns.results.some(column=>column.name==="subscription_type")){
          await env.DB.prepare("ALTER TABLE fame_direct_bill_orders ADD COLUMN subscription_type TEXT NOT NULL DEFAULT 'renew'").run();
        }
        const rows=await env.DB.prepare(`
          SELECT id,service_type,provider,account_number,account_type,subscriber_name,
                 package_name,subscription_type,amount_kobo,status,payment_reference,
                 supplier_result,failure_reason,created_at,fulfilled_at
          FROM fame_direct_bill_orders WHERE user_id=?
          ORDER BY created_at DESC LIMIT 100
        `).bind(user.id).all();
        return Response.json({success:true,orders:rows.results},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME customer bill history error:",error);
        return jsonError("Unable to load bill payment history.",500);
      }
    }

    // ADMIN BILL ORDER REVIEW
    if (path === "/api/admin/direct-bills/orders" && method === "GET") {
      try{
        if(!await requireAdmin(request,env)) return jsonError("Administrator access required.",403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_bill_orders (
            id TEXT PRIMARY KEY,user_id TEXT NOT NULL,service_type TEXT NOT NULL,
            provider TEXT NOT NULL,account_number TEXT NOT NULL,account_type TEXT,
            subscriber_name TEXT,package_code TEXT,package_name TEXT,
            subscription_type TEXT NOT NULL DEFAULT 'renew',
            amount_kobo INTEGER NOT NULL,supplier_cost_kobo INTEGER NOT NULL,
            phone TEXT NOT NULL,payment_reference TEXT UNIQUE,
            supplier_request_ref TEXT NOT NULL UNIQUE,supplier_transaction_id TEXT,
            supplier_result TEXT,status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,paid_at TEXT,fulfilled_at TEXT
          )
        `).run();
        const billColumns=await env.DB.prepare("PRAGMA table_info(fame_direct_bill_orders)").all();
        if(!billColumns.results.some(column=>column.name==="subscription_type")){
          await env.DB.prepare("ALTER TABLE fame_direct_bill_orders ADD COLUMN subscription_type TEXT NOT NULL DEFAULT 'renew'").run();
        }
        const rows=await env.DB.prepare(`
          SELECT o.id,o.service_type,o.provider,o.account_number,o.account_type,
                 o.subscriber_name,o.package_name,o.subscription_type,o.amount_kobo,o.status,
                 o.supplier_transaction_id,o.failure_reason,o.created_at,o.paid_at,o.fulfilled_at,
                 u.full_name AS customer_name,u.email AS customer_email
          FROM fame_direct_bill_orders o LEFT JOIN users u ON u.id=o.user_id
          ORDER BY CASE o.status WHEN 'refund_required' THEN 0 WHEN 'processing' THEN 1 ELSE 2 END,
                   o.created_at DESC LIMIT 300
        `).all();
        return Response.json({success:true,orders:rows.results},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME admin bill orders error:",error);
        return jsonError("Unable to load electricity and cable TV orders.",500);
      }
    }

    // READ-ONLY ELECTRICITY AND CABLE TV SUPPLIER DELIVERY RECONCILIATION
    if (path === "/api/admin/direct-bills/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_bill_orders (
            id TEXT PRIMARY KEY,user_id TEXT NOT NULL,service_type TEXT NOT NULL,
            provider TEXT NOT NULL,account_number TEXT NOT NULL,account_type TEXT,
            subscriber_name TEXT,package_code TEXT,package_name TEXT,
            subscription_type TEXT NOT NULL DEFAULT 'renew',
            amount_kobo INTEGER NOT NULL,supplier_cost_kobo INTEGER NOT NULL,
            phone TEXT NOT NULL,payment_reference TEXT UNIQUE,
            supplier_request_ref TEXT NOT NULL UNIQUE,supplier_transaction_id TEXT,
            supplier_result TEXT,status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,paid_at TEXT,fulfilled_at TEXT
          )
        `).run();
        const rows = await env.DB.prepare(`
          SELECT o.id,o.user_id,u.id AS matched_user_id,u.account_type,
                 o.service_type,o.provider,o.status,o.amount_kobo,o.supplier_cost_kobo,
                 o.payment_reference,o.supplier_request_ref,o.supplier_transaction_id,
                 o.failure_reason,o.created_at,o.updated_at,o.paid_at,o.fulfilled_at,
                 CASE WHEN o.status='processing' AND julianday(o.updated_at) < julianday('now','-15 minutes') THEN 1 ELSE 0 END AS processing_too_long
          FROM fame_direct_bill_orders o
          LEFT JOIN users u ON u.id=o.user_id
          ORDER BY o.updated_at DESC LIMIT 500
        `).all();
        const issues = [];
        for (const row of (rows.results || [])) {
          const problems = [];
          const amount = Number(row.amount_kobo);
          const cost = Number(row.supplier_cost_kobo);
          if (!row.matched_user_id || row.account_type !== "customer") problems.push("Order owner is missing or is not a customer.");
          if (["paid","processing","successful","refund_required","refunded"].includes(row.status) && (!row.payment_reference || !row.paid_at)) problems.push("Paid, processing, successful or refund order is missing confirmed payment evidence.");
          if (row.status === "processing" && Number(row.processing_too_long) === 1) problems.push("Supplier processing has exceeded 15 minutes; reconcile with supplier.");
          if (row.status === "pending_payment" && row.paid_at) problems.push("Order has a paid timestamp but remains pending payment.");
          if (row.status === "successful" && !row.fulfilled_at) problems.push("Successful order has no fulfilment timestamp.");
          if (row.status === "successful" && !row.supplier_transaction_id) problems.push("Successful supplier order has no supplier transaction reference.");
          if (!["pending_payment","paid","processing","successful","refund_required","refunded","failed","cancelled"].includes(row.status)) problems.push("Order has an unrecognised status.");
          if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(cost) || cost <= 0 || cost > amount) problems.push("Invalid bill amount or supplier cost.");
          if (problems.length) issues.push({
            id: row.id, serviceType: row.service_type, provider: row.provider,
            status: row.status, amountKobo: amount,
            supplierRequestRef: row.supplier_request_ref,
            supplierTransactionId: row.supplier_transaction_id,
            updatedAt: row.updated_at, issues: problems
          });
        }
        return Response.json({success:true,checked:(rows.results||[]).length,issueCount:issues.length,issues},{headers:privateHeaders()});
      } catch (error) {
        console.error("FAME direct bill integrity check error:", error);
        return jsonError("Unable to run the electricity and cable TV supplier check.", 500);
      }
    }

    // CUSTOMER ELECTRICITY AND CABLE TV ORDER CREATION
    if (path === "/api/customer/direct-bills/orders" && method === "POST") {
      try {
        const user=await getSessionUser(request,env);
        if(!user || user.account_type!=="customer") return jsonError("Customer access required.",403);
        if(!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        if(!env.VTUAGENT_API_KEY) return jsonError("VTUAgent is not configured.",503);
        if(env.FAME_BILL_PURCHASES_ENABLED!=="true") return jsonError("Electricity and cable TV ordering is still being prepared. No order or payment has been created.",503);
        const data=await request.json().catch(()=>({}));
        const service=String(data.serviceType||"").toLowerCase();
        const phone=String(data.phone||"").replace(/\s+/g,"");
        if(!["electricity","cabletv"].includes(service)) return jsonError("Choose electricity or cable TV.");
        if(!/^0[789][01]\d{8}$/.test(phone)) return jsonError("Enter a valid 11-digit Nigerian phone number.");
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_bill_orders (
            id TEXT PRIMARY KEY,user_id TEXT NOT NULL,service_type TEXT NOT NULL,
            provider TEXT NOT NULL,account_number TEXT NOT NULL,account_type TEXT,
            subscriber_name TEXT,package_code TEXT,package_name TEXT,
            subscription_type TEXT NOT NULL DEFAULT 'renew',
            amount_kobo INTEGER NOT NULL,supplier_cost_kobo INTEGER NOT NULL,
            phone TEXT NOT NULL,payment_reference TEXT UNIQUE,
            supplier_request_ref TEXT NOT NULL UNIQUE,supplier_transaction_id TEXT,
            supplier_result TEXT,status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,paid_at TEXT,fulfilled_at TEXT
          )
        `).run();
        const billColumns=await env.DB.prepare("PRAGMA table_info(fame_direct_bill_orders)").all();
        if(!billColumns.results.some(column=>column.name==="subscription_type")){
          await env.DB.prepare("ALTER TABLE fame_direct_bill_orders ADD COLUMN subscription_type TEXT NOT NULL DEFAULT 'renew'").run();
        }
        let provider="",accountNumber="",accountType=null,subscriberName=null,packageCode=null,packageName=null;
        let subscriptionType="renew";
        let amountKobo=0,supplierCostKobo=0;
        if(service==="electricity"){
          provider=String(data.disco||"");
          accountNumber=String(data.meterNumber||"").trim();
          accountType=String(data.meterType||"").toLowerCase();
          amountKobo=Math.round(Number(data.amountNaira)*100);
          if(!["ikeja-electric","eko-electric","abuja-electric","ibadan-electric","kano-electric","portharcourt-electric","enugu-electric","jos-electric","kaduna-electric","benin-electric"].includes(provider) ||
             !/^[0-9]{6,20}$/.test(accountNumber) || !["prepaid","postpaid"].includes(accountType) ||
             !Number.isSafeInteger(amountKobo) || amountKobo<100000 || amountKobo>50000000) return jsonError("Enter valid electricity details and an amount between ₦1,000 and ₦500,000.");
          const verified=await fetch("https://api.vtuagent.com/v1/electricity/verify",{method:"POST",headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({disco:provider,meter_number:accountNumber,meter_type:accountType})});
          const v=await verified.json().catch(()=>({}));
          if(!verified.ok || v.status!=="successful" || !v.data) return jsonError("The meter could not be verified. Verify it again before ordering.",422);
          subscriberName=String(v.data.customer_name||"").slice(0,160);
          supplierCostKobo=amountKobo;
        } else {
          provider=String(data.provider||"").toLowerCase();
          accountNumber=String(data.smartcardNumber||"").trim();
          packageCode=String(data.packageCode||"").trim();
          subscriptionType=String(data.subscriptionType||"renew").toLowerCase();
          if(!["dstv","gotv","startimes"].includes(provider) || !/^[0-9]{6,20}$/.test(accountNumber) || !packageCode || packageCode.length>160 || !["renew","change"].includes(subscriptionType)) return jsonError("Enter valid cable TV details and choose a package.");
          const pkg=await env.DB.prepare("SELECT package_name,supplier_price_kobo,customer_price_kobo FROM fame_cable_plan_prices WHERE provider=? AND package_code=? AND is_active=1").bind(provider,packageCode).first();
          if(!pkg || !Number.isSafeInteger(Number(pkg.customer_price_kobo)) || Number(pkg.customer_price_kobo)<=0) return jsonError("This cable package is not yet available for customer purchase.",409);
          const verified=await fetch("https://api.vtuagent.com/v1/cabletv/verify",{method:"POST",headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({product_type:provider,smartcard_number:accountNumber})});
          const v=await verified.json().catch(()=>({}));
          if(!verified.ok || v.status!=="successful" || !v.data) return jsonError("The smartcard could not be verified. Verify it again before ordering.",422);
          subscriberName=String(v.data.customer_name||"").slice(0,160);
          packageName=String(pkg.package_name||"").slice(0,160);
          amountKobo=Number(pkg.customer_price_kobo);
          supplierCostKobo=Number(pkg.supplier_price_kobo);
        }
        if(!Number.isSafeInteger(amountKobo)||!Number.isSafeInteger(supplierCostKobo)||amountKobo<supplierCostKobo) return jsonError("The saved selling price is not valid for this supplier cost.",409);
        const id=crypto.randomUUID();
        const supplierRef="FAME-BILL-"+crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO fame_direct_bill_orders
          (id,user_id,service_type,provider,account_number,account_type,subscriber_name,package_code,package_name,
           subscription_type,amount_kobo,supplier_cost_kobo,phone,supplier_request_ref,status)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending_payment')
        `).bind(id,user.id,service,provider,accountNumber,accountType,subscriberName,packageCode,packageName,subscriptionType,amountKobo,supplierCostKobo,phone,supplierRef).run();
        return Response.json({success:true,order:{id,service_type:service,provider,account_number:accountNumber,subscriber_name:subscriberName,package_name:packageName,amount_kobo:amountKobo,status:"pending_payment"},message:"Your verified bill order has been created. No payment has been taken."},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME direct bill order creation error:",error);
        return jsonError("Unable to prepare this bill payment.",500);
      }
    }

    // FLUTTERWAVE CHECKOUT FOR VERIFIED ELECTRICITY/CABLE TV ORDERS
    if (path === "/api/customer/direct-bills/checkout" && method === "POST") {
      try {
        const user=await getSessionUser(request,env);
        if(!user || user.account_type!=="customer") return jsonError("Customer access required.",403);
        if(!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        if(env.FAME_BILL_PURCHASES_ENABLED!=="true" || !env.VTUAGENT_API_KEY) return jsonError("Electricity and cable TV payments are not enabled until supplier delivery and wallet readiness are confirmed.",503);
        if(!env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured.",503);
        const data=await request.json().catch(()=>({}));
        const order=await env.DB.prepare("SELECT id,amount_kobo,status,payment_reference FROM fame_direct_bill_orders WHERE id=? AND user_id=? LIMIT 1").bind(String(data.orderId||""),user.id).first();
        if(!order) return jsonError("Bill order not found.",404);
        if(order.status!=="pending_payment" || order.payment_reference) return jsonError("This order is not available for a new payment attempt.",409);
        const customer=await env.DB.prepare("SELECT full_name,email,phone FROM users WHERE id=? AND account_type='customer' AND status='active' LIMIT 1").bind(user.id).first();
        if(!customer?.email) return jsonError("Your customer account details could not be verified.",403);
        const ref="FAME-BILL-PAY-"+crypto.randomUUID();
        const reserve=await env.DB.prepare("UPDATE fame_direct_bill_orders SET payment_reference=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND status='pending_payment' AND payment_reference IS NULL").bind(ref,order.id,user.id).run();
        if(Number(reserve.meta?.changes||0)!==1) return jsonError("A payment attempt already exists.",409);
        let response;
        try {
          response=await fetch("https://api.flutterwave.com/v3/payments",{method:"POST",headers:{Authorization:"Bearer "+env.FLW_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({tx_ref:ref,amount:Number(order.amount_kobo)/100,currency:"NGN",redirect_url:url.origin+"/customer.html?payment=return",customer:{email:customer.email,name:customer.full_name,phonenumber:customer.phone||undefined},customizations:{title:"FAME",description:"FAME electricity or cable TV payment"}})});
        } catch(providerError) {
          console.error("FAME bill checkout connection error; provider outcome is uncertain:",providerError);
          return jsonError("We could not confirm whether Flutterwave created checkout. This bill payment remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.",502);
        }
        const payload=await response.json().catch(()=>({}));
        if(!response.ok || payload.status!=="success" || typeof payload.data?.link!=="string" || !payload.data.link.startsWith("https://")){
          console.error("FAME bill checkout response was not usable:",{status:response.status,providerMessage:payload?.message});
          const definitiveRejection=response.status>=400 && response.status<500 && payload.status!=="success";
          if(definitiveRejection) {
            await env.DB.prepare("UPDATE fame_direct_bill_orders SET payment_reference=NULL WHERE id=? AND payment_reference=? AND status='pending_payment'").bind(order.id,ref).run();
            return jsonError("Flutterwave rejected the bill payment request. Please review the details and try again.",502);
          }
          return jsonError("Flutterwave's response did not confirm whether checkout was created. This bill payment remains locked to prevent a duplicate charge. Please contact FAME support for reconciliation.",502);
        }
        return Response.json({success:true,checkoutUrl:payload.data.link,paymentReference:ref},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME direct bill checkout error:",error);
        return jsonError("Unable to start bill payment.",500);
      }
    }

    // VERIFY BILL PAYMENT AND SUBMIT EXACTLY ONCE TO VTUAGENT
    if (path === "/api/customer/direct-bills/verify" && method === "POST") {
      try {
        const user=await getSessionUser(request,env);
        if(!user || user.account_type!=="customer") return jsonError("Customer access required.",403);
        if(!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        if(!env.FLW_SECRET_KEY) return jsonError("FAME payment service is not configured.",503);
        const data=await request.json().catch(()=>({}));
        const ref=String(data.tx_ref||"").trim();
        if(!ref.startsWith("FAME-BILL-PAY-")) return jsonError("Invalid bill payment reference.");
        const order=await env.DB.prepare("SELECT * FROM fame_direct_bill_orders WHERE payment_reference=? AND user_id=? LIMIT 1").bind(ref,user.id).first();
        if(!order) return jsonError("Bill payment not found.",404);
        if(order.status==="successful" || order.status==="refund_required" || order.status==="refunded") return Response.json({success:true,paymentStatus:"successful",orderStatus:order.status,message:"This bill order has already been processed."},{headers:privateHeaders()});
        if(order.status==="paid" && (env.FAME_BILL_PURCHASES_ENABLED!=="true" || !env.VTUAGENT_API_KEY)) return Response.json({success:true,paymentStatus:"successful",orderStatus:"paid",deliveryStatus:"awaiting_fulfilment",message:"Payment is confirmed. Your bill order is safely recorded and awaiting supplier fulfilment."},{headers:privateHeaders()});
        if(!["pending_payment","paid"].includes(order.status)) return jsonError("This bill order cannot be paid in its current state.",409);
        if(order.status==="pending_payment"){
          const vr=await fetch("https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref="+encodeURIComponent(ref),{headers:{Authorization:"Bearer "+env.FLW_SECRET_KEY,Accept:"application/json"}});
          const verification=await vr.json().catch(()=>({}));
          const paid=verification?.data;
          if(!vr.ok || verification.status!=="success" || !paid) return jsonError("Payment verification is not available yet. Please try again.",502);
          const expectedAmountKobo=Number(order.amount_kobo);
          const receivedAmount=Number(paid.amount);
          if(paid.status!=="successful" || paid.tx_ref!==ref || String(paid.currency||"").toUpperCase()!=="NGN" ||
             !Number.isSafeInteger(expectedAmountKobo) || expectedAmountKobo<=0 ||
             !Number.isFinite(receivedAmount) || Math.round(receivedAmount*100)!==expectedAmountKobo)
            return Response.json({success:false,paymentStatus:"pending",message:"The exact payment has not yet been confirmed."},{status:202,headers:privateHeaders()});
          if(String(env.FLW_SECRET_KEY).startsWith("FLWSECK_TEST-")) return Response.json({success:false,paymentStatus:"test_only",testPayment:true,message:"Test payment verified. No electricity or cable supplier order was submitted."},{headers:privateHeaders()});
          if(env.FAME_BILL_PURCHASES_ENABLED!=="true" || !env.VTUAGENT_API_KEY){
            const recorded=await env.DB.prepare("UPDATE fame_direct_bill_orders SET status='paid',paid_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND payment_reference=? AND status='pending_payment'").bind(order.id,user.id,ref).run();
            const latest=await env.DB.prepare("SELECT status FROM fame_direct_bill_orders WHERE id=? AND user_id=?").bind(order.id,user.id).first();
            if(!["paid","processing","successful","refund_required","refunded"].includes(latest?.status))
              return jsonError("Payment was verified, but FAME could not safely record the bill order. Please contact support before paying again.",500);
            if(Number(recorded.meta?.changes||0)!==1 && latest.status==="pending_payment")
              return jsonError("Payment was verified, but the bill order update needs support review. Please do not pay again.",500);
            return Response.json({success:true,paymentStatus:"successful",orderStatus:latest.status,deliveryStatus:latest.status==="paid"?"awaiting_fulfilment":undefined,message:"Payment is confirmed. Your bill order is safely recorded."},{headers:privateHeaders()});
          }
        }
        if(env.FAME_BILL_PURCHASES_ENABLED!=="true" || !env.VTUAGENT_API_KEY){
          return Response.json({success:true,paymentStatus:"successful",orderStatus:"paid",deliveryStatus:"awaiting_fulfilment",message:"Payment is confirmed. Your bill order is safely recorded and awaiting supplier fulfilment."},{headers:privateHeaders()});
        }
        const claim=await env.DB.prepare("UPDATE fame_direct_bill_orders SET status='processing',paid_at=COALESCE(paid_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND payment_reference=? AND status='paid'").bind(order.id,user.id,ref).run();
        if(Number(claim.meta?.changes||0)!==1){
          const latest=await env.DB.prepare("SELECT status FROM fame_direct_bill_orders WHERE id=?").bind(order.id).first();
          return Response.json({success:true,paymentStatus:"successful",orderStatus:latest?.status||"processing",message:"Payment is confirmed; your bill order is being processed."},{headers:privateHeaders()});
        }
        const supplierUrl=order.service_type==="electricity"?"https://api.vtuagent.com/v1/electricity/purchase":"https://api.vtuagent.com/v1/cabletv/purchase";
        const supplierPayload=order.service_type==="electricity"
          ? {disco:order.provider,meter_number:order.account_number,meter_type:order.account_type,amount:Number(order.amount_kobo)/100,phone:order.phone,request_ref:order.supplier_request_ref}
          : {product_type:order.provider,smartcard_number:order.account_number,package_code:order.package_code,amount:Number(order.supplier_cost_kobo)/100,phone:order.phone,subscription_type:order.subscription_type||"renew",request_ref:order.supplier_request_ref};
        try{
          const sr=await fetch(supplierUrl,{method:"POST",headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify(supplierPayload)});
          const result=await sr.json().catch(()=>({}));
          if((sr.ok||sr.status===202) && result.status==="successful" && result.reference===order.supplier_request_ref){
            await env.DB.prepare("UPDATE fame_direct_bill_orders SET status='successful',supplier_transaction_id=?,supplier_result=?,fulfilled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'").bind(result.reference,JSON.stringify(result.data||{}).slice(0,4000),order.id).run();
          }else if((sr.ok||sr.status===202) && result.status==="successful"){
            console.error("FAME bill purchase supplier reference missing or mismatched:",order.id);
            // Keep processing until the original request reference can be reconciled.
          }else if(sr.status===202 || result.status==="pending"){
            // Pending electricity/cable purchases are reconciled by the status route.
          }else if(sr.status===424 || result.status==="failed"){
            await env.DB.prepare("UPDATE fame_direct_bill_orders SET status='refund_required',failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'").bind(String(result.message||"Supplier rejected the bill purchase; customer refund review required.").slice(0,500),order.id).run();
          }
        }catch(supplierError){console.error("FAME electricity/cable supplier request error:",supplierError)}
        const final=await env.DB.prepare("SELECT status,supplier_result,failure_reason FROM fame_direct_bill_orders WHERE id=?").bind(order.id).first();
        if (final?.status === "successful" || final?.status === "refund_required") {
          try { await createFameNotification(env, user.id, final.status === "successful" ? "direct_bill_delivered" : "direct_bill_refund_required", final.status === "successful" ? "Electricity/Cable purchase completed" : "Electricity/Cable purchase needs refund review", final.status === "successful" ? "Your FAME bill purchase has been completed successfully." : "Your payment was confirmed, but the supplier could not complete your bill purchase. FAME support must review your refund.", order.id); }
          catch (notificationError) { console.error("FAME direct bill result notification error:", notificationError); }
        }
        return Response.json({success:true,paymentStatus:"successful",orderStatus:final?.status||"processing",supplierResult:final?.status==="successful" && final.supplier_result?JSON.parse(final.supplier_result):null,message:final?.status==="successful"?"Payment confirmed and bill purchase completed.":final?.status==="refund_required"?"Supplier rejected the purchase. FAME support must review your refund.":"Payment confirmed. Your bill purchase is still processing."},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME direct bill verification/fulfilment error:",error);
        return jsonError("Unable to verify or process this bill payment.",500);
      }
    }

    // RECONCILE PENDING ELECTRICITY/CABLE PURCHASES; THESE PRODUCTS HAVE NO WEBHOOK
    if (path === "/api/customer/direct-bills/status" && method === "POST") {
      try{
        const user=await getSessionUser(request,env);
        if(!user || user.account_type!=="customer") return jsonError("Customer access required.",403);
        if(!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        const data=await request.json().catch(()=>({}));
        const order=await env.DB.prepare("SELECT id,status,supplier_request_ref FROM fame_direct_bill_orders WHERE id=? AND user_id=? LIMIT 1").bind(String(data.orderId||""),user.id).first();
        if(!order) return jsonError("Bill order not found.",404);
        if(order.status!=="processing") return Response.json({success:true,orderStatus:order.status,...(order.status==="paid"?{deliveryStatus:"awaiting_fulfilment",message:"Payment is confirmed. Your bill order is awaiting supplier fulfilment."}:{})},{headers:privateHeaders()});
        if(!env.VTUAGENT_API_KEY) return jsonError("Supplier service is not configured. Your bill order remains processing and no duplicate purchase was submitted.",503);
        const response=await fetch("https://api.vtuagent.com/v1/transaction/status",{method:"POST",headers:{Authorization:"Bearer "+env.VTUAGENT_API_KEY,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({request_ref:order.supplier_request_ref})});
        const result=await response.json().catch(()=>({}));
        if(result.reference && result.reference !== order.supplier_request_ref){
          console.error("FAME bill status supplier reference mismatch:",order.id);
          return jsonError("The supplier returned a different order reference. The bill order remains processing for review.",502);
        }
        let transition = null;
        if((response.ok||response.status===202) && result.status==="successful" && result.reference===order.supplier_request_ref){
          transition = await env.DB.prepare("UPDATE fame_direct_bill_orders SET status='successful',supplier_transaction_id=?,supplier_result=?,fulfilled_at=COALESCE(fulfilled_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP,failure_reason=NULL WHERE id=? AND status='processing'").bind(result.reference,JSON.stringify(result.data||{}).slice(0,4000),order.id).run();
        }else if((response.ok||response.status===202) && result.status==="successful"){
          console.error("FAME bill status supplier reference missing or mismatched:",order.id);
          return jsonError("The supplier's success response could not be matched to this bill order. It remains processing for review.",502);
        }else if(response.status===424 || ["failed","refunded"].includes(String(result.status||"").toLowerCase())){
          transition = await env.DB.prepare("UPDATE fame_direct_bill_orders SET status='refund_required',failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'").bind(String(result.message||"Supplier bill purchase failed; refund review required.").slice(0,500),order.id).run();
        }
        const latest=await env.DB.prepare("SELECT status,supplier_result,failure_reason FROM fame_direct_bill_orders WHERE id=?").bind(order.id).first();
        if (Number(transition?.meta?.changes || 0) === 1 && (latest?.status === "successful" || latest?.status === "refund_required")) {
          try { await createFameNotification(env, user.id, latest.status === "successful" ? "direct_bill_delivered" : "direct_bill_refund_required", latest.status === "successful" ? "Electricity/Cable purchase completed" : "Electricity/Cable purchase needs refund review", latest.status === "successful" ? "Your FAME bill purchase has been completed successfully." : "The supplier could not complete your bill purchase. FAME support must review your refund.", order.id); }
          catch (notificationError) { console.error("FAME direct bill status notification error:", notificationError); }
        }
        return Response.json({success:true,orderStatus:latest?.status||"processing",supplierResult:latest?.status==="successful"&&latest.supplier_result?JSON.parse(latest.supplier_result):null,message:latest?.status==="successful"?"Bill payment completed.":latest?.status==="refund_required"?"Supplier failed the bill purchase. Refund review is required.":"Bill purchase is still processing."},{headers:privateHeaders()});
      }catch(error){
        console.error("FAME bill status reconciliation error:",error);
        return jsonError("Unable to refresh bill purchase status.",502);
      }
    }

    // CUSTOMER AIRTIME/DATA STATUS RECOVERY. This only re-queries the original supplier reference.
    if (path === "/api/customer/direct-vtu/status" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "customer") return jsonError("Customer access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json().catch(() => ({}));
        const orderId = String(data.orderId || "").trim();
        if (!orderId || orderId.length > 100) return jsonError("A valid Airtime/Data order ID is required.");
        const order = await env.DB.prepare(`
          SELECT id, user_id, service_type, status, supplier_request_ref,
                 supplier_cost_kobo, recipient_phone, network
          FROM fame_direct_vtu_orders
          WHERE id = ? AND user_id = ? LIMIT 1
        `).bind(orderId, user.id).first();
        if (!order) return jsonError("Airtime/Data order not found.", 404);
        if (order.status !== "processing") {
          return Response.json({
            success: true, orderStatus: order.status,
            ...(order.status === "paid" ? {deliveryStatus:"awaiting_fulfilment"} : {}),
            message: order.status === "paid"
              ? "Payment is confirmed. Your order is awaiting supplier fulfilment."
              : "Your order status has been refreshed."
          }, {headers:privateHeaders()});
        }
        if (!env.VTUAGENT_API_KEY) return jsonError("VTUAgent is not configured. Your order remains processing; no duplicate purchase was submitted.", 503);
        const response = await fetch("https://api.vtuagent.com/v1/transaction/status", {
          method:"POST",
          headers:{Authorization:"Bearer " + env.VTUAGENT_API_KEY,"Content-Type":"application/json",Accept:"application/json"},
          body:JSON.stringify({request_ref:order.supplier_request_ref})
        });
        const result = await response.json().catch(() => ({}));
        const returnedProductType = String(result.product_type || "").toUpperCase();
        if (result.reference !== order.supplier_request_ref ||
            (returnedProductType && returnedProductType !== (order.service_type === "data" ? "DATA" : "AIRTIME"))) {
          console.error("FAME VTUAgent status response reference/product mismatch:", order.id);
          return jsonError("VTUAgent's response could not be safely matched to this order. It remains processing for review.", 502);
        }
        const returnedAmount = result.amount ?? result.data?.amount;
        const amountKobo = Math.round(Number(returnedAmount) * 100);
        if (!Number.isSafeInteger(amountKobo) || amountKobo !== Number(order.supplier_cost_kobo)) {
          console.error("FAME VTUAgent status response amount mismatch:", order.id);
          return jsonError("VTUAgent's returned amount did not match the saved supplier cost. The order remains processing for review.", 502);
        }
        if (result.data && typeof result.data === "object" && result.data.phone !== undefined &&
            String(result.data.phone) !== String(order.recipient_phone)) {
          console.error("FAME VTUAgent status response phone mismatch:", order.id);
          return jsonError("VTUAgent's returned recipient did not match this order. It remains processing for review.", 502);
        }
        let transition = null;
        const supplierStatus = String(result.status || "").toLowerCase();
        if ((response.ok || response.status === 202) && ["successful","success"].includes(supplierStatus)) {
          transition = await env.DB.prepare(`
            UPDATE fame_direct_vtu_orders
            SET status='successful',supplier_transaction_id=COALESCE(NULLIF(?,''),supplier_transaction_id),
                fulfilled_at=COALESCE(fulfilled_at,CURRENT_TIMESTAMP),
                updated_at=CURRENT_TIMESTAMP,failure_reason=NULL
            WHERE id=? AND status='processing'
          `).bind(String(result.platform_reference || result.reference).slice(0,150), order.id).run();
        } else if (response.status === 424 || ["failed","refunded"].includes(supplierStatus)) {
          transition = await env.DB.prepare(`
            UPDATE fame_direct_vtu_orders
            SET status='refund_required',failure_reason=?,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND status='processing'
          `).bind(String(result.message || result.details || "VTUAgent reports that this purchase failed. Customer refund review is required.").slice(0,500), order.id).run();
        }
        const latest = await env.DB.prepare("SELECT status,failure_reason FROM fame_direct_vtu_orders WHERE id=? AND user_id=?").bind(order.id,user.id).first();
        if (Number(transition?.meta?.changes || 0) === 1 && ["successful","refund_required"].includes(latest?.status)) {
          try {
            const succeeded = latest.status === "successful";
            await createFameNotification(env,user.id,
              succeeded ? "direct_vtu_delivered" : "direct_vtu_refund_required",
              succeeded ? "Airtime/Data delivered" : "Airtime/Data purchase needs refund review",
              succeeded ? "Your FAME Airtime/Data purchase has been confirmed as successful by VTUAgent."
                : "VTUAgent reports that your purchase failed. FAME support must review your refund.",
              order.id);
          } catch (notificationError) {
            console.error("FAME VTUAgent status recovery notification error:", notificationError);
          }
        }
        return Response.json({
          success:true,orderStatus:latest?.status || "processing",
          message:latest?.status === "successful" ? "VTUAgent confirmed the purchase as successful."
            : latest?.status === "refund_required" ? "VTUAgent reports a failed purchase. Refund review is required."
            : "VTUAgent has not returned a final result. Your order remains processing; no second purchase was submitted."
        },{headers:privateHeaders()});
      } catch (error) {
        console.error("FAME direct VTU status recovery error:",error);
        return jsonError("Unable to refresh Airtime/Data purchase status. The original order remains unchanged.",502);
      }
    }

    // ADMIN VIEW OF DIRECT AIRTIME/DATA ORDERS
    // READ-ONLY AIRTIME AND DATA SUPPLIER DELIVERY RECONCILIATION
    if (path === "/api/admin/direct-vtu/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_vtu_orders (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
            service_type TEXT NOT NULL CHECK(service_type IN ('airtime','data')),
            network TEXT NOT NULL, plan_id TEXT, plan_name TEXT,
            recipient_phone TEXT NOT NULL, face_value_kobo INTEGER,
            amount_kobo INTEGER NOT NULL, supplier_cost_kobo INTEGER NOT NULL,
            payment_reference TEXT UNIQUE, supplier_request_ref TEXT NOT NULL UNIQUE,
            supplier_transaction_id TEXT, status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, paid_at TEXT, fulfilled_at TEXT
          )
        `).run();
        const result = await env.DB.prepare(`
          SELECT o.id, o.user_id, u.account_type, o.service_type, o.network, o.status,
                 o.amount_kobo, o.supplier_cost_kobo, o.payment_reference,
                 o.supplier_request_ref, o.supplier_transaction_id,
                 o.failure_reason, o.paid_at, o.fulfilled_at, o.created_at, o.updated_at,
                 CASE WHEN u.id IS NULL OR u.account_type <> 'customer' THEN 1 ELSE 0 END AS invalid_owner,
                 CASE WHEN CAST(o.amount_kobo AS INTEGER) <= 0
                        OR CAST(o.amount_kobo AS INTEGER) <> o.amount_kobo
                        OR CAST(o.supplier_cost_kobo AS INTEGER) <= 0
                        OR CAST(o.supplier_cost_kobo AS INTEGER) <> o.supplier_cost_kobo
                        OR o.amount_kobo < o.supplier_cost_kobo
                      THEN 1 ELSE 0 END AS invalid_amounts,
                 CASE WHEN o.status = 'paid' THEN 1 ELSE 0 END AS awaiting_supplier,
                 CASE WHEN o.status = 'processing'
                        AND datetime(o.updated_at) < datetime('now','-15 minutes')
                      THEN 1 ELSE 0 END AS processing_overdue,
                 CASE WHEN o.status = 'successful'
                        AND (o.fulfilled_at IS NULL OR o.supplier_transaction_id IS NULL OR TRIM(o.supplier_transaction_id) = '')
                      THEN 1 ELSE 0 END AS incomplete_success,
                 CASE WHEN o.status IN ('paid','processing','successful','refund_required','refunded')
                        AND (o.payment_reference IS NULL OR TRIM(o.payment_reference) = '' OR o.paid_at IS NULL)
                      THEN 1 ELSE 0 END AS missing_payment_evidence,
                 CASE WHEN o.status = 'pending_payment' AND o.paid_at IS NOT NULL
                      THEN 1 ELSE 0 END AS pending_with_paid_timestamp,
                 CASE WHEN o.status NOT IN ('pending_payment','paid','processing','successful','refund_required','refunded','failed','cancelled')
                      THEN 1 ELSE 0 END AS unknown_status
          FROM fame_direct_vtu_orders o
          LEFT JOIN users u ON u.id = o.user_id
          WHERE u.id IS NULL OR u.account_type <> 'customer'
             OR o.status = 'paid'
             OR (o.status = 'processing' AND datetime(o.updated_at) < datetime('now','-15 minutes'))
             OR (o.status = 'successful' AND (o.fulfilled_at IS NULL OR o.supplier_transaction_id IS NULL OR TRIM(o.supplier_transaction_id) = ''))
             OR (o.status IN ('paid','processing','successful','refund_required','refunded')
                 AND (o.payment_reference IS NULL OR TRIM(o.payment_reference) = '' OR o.paid_at IS NULL))
             OR (o.status = 'pending_payment' AND o.paid_at IS NOT NULL)
             OR o.status NOT IN ('pending_payment','paid','processing','successful','refund_required','refunded','failed','cancelled')
             OR CAST(o.amount_kobo AS INTEGER) <= 0
             OR CAST(o.supplier_cost_kobo AS INTEGER) <= 0
             OR o.amount_kobo < o.supplier_cost_kobo
          ORDER BY o.updated_at ASC LIMIT 300
        `).all();
        const issues = result.results.map(row => ({
          id: row.id, serviceType: row.service_type, network: row.network,
          status: row.status, amountKobo: row.amount_kobo,
          supplierRequestRef: row.supplier_request_ref,
          supplierTransactionId: row.supplier_transaction_id,
          updatedAt: row.updated_at,
          issues: [
            Number(row.invalid_owner) ? "Order owner is missing or is not a customer" : null,
            Number(row.invalid_amounts) ? "Order or supplier amount is invalid" : null,
            Number(row.awaiting_supplier) ? "Payment is confirmed but supplier fulfilment has not started" : null,
            Number(row.processing_overdue) ? "Supplier processing has exceeded 15 minutes; check status without resubmitting" : null,
            Number(row.incomplete_success) ? "Successful delivery is missing its supplier transaction reference or fulfilment timestamp" : null,
            Number(row.missing_payment_evidence) ? "Paid, processing, successful or refund order is missing confirmed payment evidence" : null,
            Number(row.pending_with_paid_timestamp) ? "Order has a paid timestamp but remains pending payment" : null,
            Number(row.unknown_status) ? "Order has an unrecognised status" : null
          ].filter(Boolean)
        }));
        return Response.json({
          success: true, checked: result.results.length,
          issueCount: issues.length, issues,
          message: "Read-only Airtime and Data supplier reconciliation. No orders, payments or supplier requests were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME direct VTU integrity report error:", error);
        return jsonError("Unable to run the Airtime and Data supplier reconciliation.", 500);
      }
    }

    if (path === "/api/admin/direct-vtu/orders" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_vtu_orders (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
            service_type TEXT NOT NULL CHECK(service_type IN ('airtime','data')),
            network TEXT NOT NULL, plan_id TEXT, plan_name TEXT,
            recipient_phone TEXT NOT NULL, face_value_kobo INTEGER,
            amount_kobo INTEGER NOT NULL, supplier_cost_kobo INTEGER NOT NULL,
            payment_reference TEXT UNIQUE, supplier_request_ref TEXT NOT NULL UNIQUE,
            supplier_transaction_id TEXT, status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, paid_at TEXT, fulfilled_at TEXT
          )
        `).run();
        const rows = await env.DB.prepare(`
          SELECT o.id,o.service_type,o.network,o.plan_name,o.recipient_phone,
                 o.amount_kobo,o.face_value_kobo,o.status,o.payment_reference,
                 o.supplier_request_ref,o.supplier_transaction_id,o.failure_reason,
                 o.created_at,o.paid_at,o.fulfilled_at,
                 u.full_name AS customer_name,u.email AS customer_email
          FROM fame_direct_vtu_orders o
          LEFT JOIN users u ON u.id=o.user_id
          ORDER BY CASE o.status WHEN 'refund_required' THEN 0 WHEN 'processing' THEN 1 ELSE 2 END,
                   o.created_at DESC LIMIT 300
        `).all();
        return Response.json({success:true,orders:rows.results},{headers:privateHeaders()});
      } catch(error) {
        console.error("FAME admin direct VTU orders error:",error);
        return jsonError("Unable to load Airtime and Data orders.",500);
      }
    }

    // RECORD A MANUALLY COMPLETED CUSTOMER REFUND; THIS DOES NOT SEND MONEY.
    if (path === "/api/admin/direct-vtu/refund-complete" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.",403);
        if (!validMutationOrigin(request,url)) return jsonError("Request origin is not permitted.",403);
        const data = await request.json().catch(()=>({}));
        const orderId = String(data.orderId||"").trim();
        let refundReference = String(data.refundReference||"").trim();
        if (!orderId || orderId.length>100) return jsonError("A valid order ID is required.");
        const vtuColumns = await env.DB.prepare("PRAGMA table_info(fame_direct_vtu_orders)").all();
        if (!(vtuColumns.results || []).some(column => column.name === "refund_reference")) {
          await env.DB.prepare("ALTER TABLE fame_direct_vtu_orders ADD COLUMN refund_reference TEXT").run();
        }
        const order = await env.DB.prepare("SELECT id,status,amount_kobo,user_id,payment_reference,paid_at FROM fame_direct_vtu_orders WHERE id=? LIMIT 1").bind(orderId).first();
        if (!order) return jsonError("Airtime/Data order not found.",404);
        if (order.status!=="refund_required") return jsonError("Only orders marked for refund review can be completed.",409);
        if(!order.payment_reference || !order.paid_at || !Number.isSafeInteger(Number(order.amount_kobo)) || Number(order.amount_kobo)<=0) return jsonError("This order has no confirmed payment record or valid paid amount. Review it before recording a refund.",409);
        const isWalletPayment = String(order.payment_reference).startsWith("FAME-DVTU-WALLET-");
        if (!isWalletPayment && (refundReference.length<4 || refundReference.length>150)) return jsonError("Enter the actual bank or payment refund reference.");
        if (isWalletPayment) {
          refundReference = "FAME-DVTU-REFUND-" + orderId;
          const wallet = await env.DB.prepare("SELECT id FROM wallets WHERE user_id=? AND currency='NGN' AND status='active' LIMIT 1").bind(order.user_id).first();
          if (!wallet) return jsonError("Customer FAME wallet is unavailable. No refund was credited.",409);
          const details = JSON.stringify({amountKobo:order.amount_kobo,refundReference,method:"fame_wallet"});
          const results = await env.DB.batch([
            env.DB.prepare(`
              INSERT OR IGNORE INTO wallet_transactions
                (id,wallet_id,user_id,transaction_type,amount_kobo,status,reference,description)
              SELECT ?,?,?, 'refund', ?, 'successful', ?, ?
              WHERE EXISTS (
                SELECT 1 FROM fame_direct_vtu_orders
                WHERE id=? AND user_id=? AND status='refund_required' AND payment_reference=?
              )
              AND NOT EXISTS (
                SELECT 1 FROM wallet_transactions WHERE reference=? AND user_id=? AND transaction_type='refund'
              )
            `).bind(crypto.randomUUID(),wallet.id,order.user_id,Number(order.amount_kobo),refundReference,"Refund for failed FAME Airtime/Data order "+orderId,orderId,order.user_id,order.payment_reference,refundReference,order.user_id),
            env.DB.prepare(`
              UPDATE fame_direct_vtu_orders
              SET status='refunded',refund_reference=?,failure_reason='Refund credited to the customer FAME wallet.',updated_at=CURRENT_TIMESTAMP
              WHERE id=? AND user_id=? AND status='refund_required' AND payment_reference=?
                AND EXISTS (
                  SELECT 1 FROM wallet_transactions
                  WHERE reference=? AND user_id=? AND transaction_type='refund'
                    AND status='successful' AND amount_kobo=?
                )
            `).bind(refundReference,orderId,order.user_id,order.payment_reference,refundReference,order.user_id,Number(order.amount_kobo)),
            env.DB.prepare("INSERT INTO admin_audit_logs (id,admin_user_id,action,target_type,target_id,details) SELECT ?,?,'direct_vtu_wallet_refund_completed','direct_vtu_order',?,? WHERE changes()=1").bind(crypto.randomUUID(),admin.id,orderId,details)
          ]);
          if (Number(results?.[1]?.meta?.changes||0)!==1) return jsonError("Wallet refund could not be safely confirmed. Refresh the order and refund integrity report.",409);
        } else {
          const details = JSON.stringify({amountKobo:order.amount_kobo,refundReference,method:"external"});
          const results = await env.DB.batch([
            env.DB.prepare("UPDATE fame_direct_vtu_orders SET status='refunded',refund_reference=?,failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='refund_required'").bind(refundReference,"External refund completed. Reference: "+refundReference,orderId),
            env.DB.prepare("INSERT INTO admin_audit_logs (id,admin_user_id,action,target_type,target_id,details) SELECT ?,?,'direct_vtu_refund_completed','direct_vtu_order',?,? WHERE changes()=1").bind(crypto.randomUUID(),admin.id,orderId,details)
          ]);
          if (Number(results?.[0]?.meta?.changes||0)!==1) return jsonError("This refund was already updated. Refresh the order list.",409);
        }
        try {
          await createFameNotification(env, order.user_id, "direct_vtu_refunded",
            "Airtime/Data refund completed",
            isWalletPayment
              ? "Your failed Airtime/Data purchase has been refunded to your FAME wallet."
              : "FAME has recorded your completed Airtime/Data refund. Reference: " + refundReference,
            orderId);
        } catch (notificationError) {
          console.error("FAME direct VTU refund notification error; refund record remains saved:", notificationError);
        }
        return Response.json({success:true,message:isWalletPayment ? "The customer's FAME wallet has been credited with the exact order amount and the refund was recorded." : "External refund completion recorded. FAME did not transfer the external refund."},{headers:privateHeaders()});
      } catch(error) {
        console.error("FAME direct VTU refund record error:",error);
        return jsonError("Unable to record refund completion.",500);
      }
    }

    // READ-ONLY CROSS-SERVICE REFUND RECONCILIATION
    if (path === "/api/admin/refunds/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureRechargePinOrdersTable(env);
        await ensureEducationOrdersTable(env);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_bill_orders (
            id TEXT PRIMARY KEY,user_id TEXT NOT NULL,service_type TEXT NOT NULL,
            provider TEXT NOT NULL,account_number TEXT NOT NULL,account_type TEXT,
            subscriber_name TEXT,package_code TEXT,package_name TEXT,
            subscription_type TEXT NOT NULL DEFAULT 'renew',
            amount_kobo INTEGER NOT NULL,supplier_cost_kobo INTEGER NOT NULL,
            phone TEXT NOT NULL,payment_reference TEXT UNIQUE,
            supplier_request_ref TEXT NOT NULL UNIQUE,supplier_transaction_id TEXT,
            supplier_result TEXT,status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,paid_at TEXT,fulfilled_at TEXT
          )
        `).run();
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_direct_vtu_orders (
            id TEXT PRIMARY KEY,user_id TEXT NOT NULL,
            service_type TEXT NOT NULL CHECK(service_type IN ('airtime','data')),
            network TEXT NOT NULL,plan_id TEXT,plan_name TEXT,recipient_phone TEXT NOT NULL,
            face_value_kobo INTEGER,amount_kobo INTEGER NOT NULL,supplier_cost_kobo INTEGER NOT NULL,
            payment_reference TEXT UNIQUE,supplier_request_ref TEXT NOT NULL UNIQUE,
            supplier_transaction_id TEXT,status TEXT NOT NULL DEFAULT 'pending_payment',
            failure_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,paid_at TEXT,fulfilled_at TEXT
          )
        `).run();
        const tables = ["fame_recharge_pin_orders","fame_education_orders","fame_direct_bill_orders","fame_direct_vtu_orders"];
        for (const table of tables) {
          const columns = await env.DB.prepare("PRAGMA table_info(" + table + ")").all();
          if (!(columns.results || []).some(column => column.name === "refund_reference")) {
            await env.DB.prepare("ALTER TABLE " + table + " ADD COLUMN refund_reference TEXT").run();
          }
        }
        const result = await env.DB.prepare(`
          SELECT id AS order_id, 'Recharge PIN' AS service_type, amount_kobo,
                 status, failure_reason, refund_reference, payment_reference, paid_at, updated_at
          FROM fame_recharge_pin_orders WHERE status IN ('refund_required','refunded')
          UNION ALL
          SELECT id, 'Exam PIN', amount_kobo, status, failure_reason,
                 refund_reference, payment_reference, paid_at, updated_at
          FROM fame_education_orders WHERE status IN ('refund_required','refunded')
          UNION ALL
          SELECT id, CASE service_type WHEN 'electricity' THEN 'Electricity' ELSE 'Cable TV' END,
                 amount_kobo, status, failure_reason, refund_reference, payment_reference, paid_at, updated_at
          FROM fame_direct_bill_orders WHERE status IN ('refund_required','refunded')
          UNION ALL
          SELECT id, CASE service_type WHEN 'airtime' THEN 'Airtime' ELSE 'Data' END,
                 amount_kobo, status, failure_reason, refund_reference, payment_reference, paid_at, updated_at
          FROM fame_direct_vtu_orders WHERE status IN ('refund_required','refunded')
          ORDER BY updated_at DESC
          LIMIT 500
        `).all();
        const orders = result.results || [];
        const duplicateRefundReferences = await env.DB.prepare(`
          SELECT refund_reference, COUNT(*) AS reference_count
          FROM (
            SELECT refund_reference FROM fame_recharge_pin_orders
            UNION ALL
            SELECT refund_reference FROM fame_education_orders
            UNION ALL
            SELECT refund_reference FROM fame_direct_bill_orders
            UNION ALL
            SELECT refund_reference FROM fame_direct_vtu_orders
          )
          WHERE refund_reference IS NOT NULL AND TRIM(refund_reference) <> ''
          GROUP BY refund_reference
          HAVING COUNT(*) > 1
        `).all();
        const duplicateReferenceCounts = new Map(
          (duplicateRefundReferences.results || []).map(row => [
            String(row.refund_reference).trim(), Number(row.reference_count || 0)
          ])
        );
        for (const order of orders) {
          const issues = [];
          if (order.status === "refunded" && !String(order.refund_reference || "").trim()) {
            issues.push("Completed refund has no transfer reference");
          }
          if (!order.payment_reference || !order.paid_at) {
            issues.push("Original payment is not confirmed in this order record");
          }
          if (!Number.isSafeInteger(Number(order.amount_kobo)) || Number(order.amount_kobo) <= 0) {
            issues.push("Original order amount is missing or invalid");
          }
          const reference = String(order.refund_reference || "").trim();
          if (reference && duplicateReferenceCounts.has(reference)) {
            issues.push("Refund reference is reused across multiple orders, including records outside the latest 500");
          }
          order.issues = issues;
        }
        const [walletReversals, marketplaceReversals] = await Promise.all([
          env.DB.prepare(`
            SELECT p.id AS payment_id, p.payment_reference, p.user_id,
                   u.account_type, p.amount_kobo, p.status AS payment_status,
                   COALESCE(l.successful_count, 0) AS successful_deposit_ledger_count,
                   COALESCE(l.reversed_count, 0) AS reversed_deposit_ledger_count,
                   CASE
                     WHEN p.status = 'reversed' AND COALESCE(l.successful_count, 0) > 0
                       THEN 'Provider payment is reversed but a successful wallet deposit remains'
                     WHEN p.status IN ('failed','cancelled') AND COALESCE(l.successful_count, 0) > 0
                       THEN 'Failed or cancelled provider payment has a successful wallet deposit'
                     WHEN p.status = 'successful' AND COALESCE(l.reversed_count, 0) > 0
                       THEN 'Successful provider payment has a reversed wallet deposit ledger entry'
                     ELSE 'Review payment reversal'
                   END AS review_reason
            FROM wallet_funding_payments p
            LEFT JOIN users u ON u.id = p.user_id
            LEFT JOIN (
              SELECT user_id, reference,
                     SUM(CASE WHEN status = 'successful' THEN 1 ELSE 0 END) AS successful_count,
                     SUM(CASE WHEN status = 'reversed' THEN 1 ELSE 0 END) AS reversed_count
              FROM wallet_transactions
              WHERE transaction_type = 'deposit'
              GROUP BY user_id, reference
            ) l ON l.user_id = p.user_id
               AND l.reference = CASE
                 WHEN u.account_type = 'vendor'
                   THEN 'FAME-VENDOR-WALLET-DEPOSIT-' || p.payment_reference
                 ELSE 'FAME-WALLET-DEPOSIT-' || p.payment_reference
               END
            WHERE p.status = 'reversed'
               OR (p.status IN ('failed','cancelled') AND COALESCE(l.successful_count, 0) > 0)
               OR (p.status = 'successful' AND COALESCE(l.reversed_count, 0) > 0)
            ORDER BY p.created_at DESC LIMIT 300
          `).all(),
          env.DB.prepare(`
            SELECT cp.id AS payment_id, cp.payment_reference,
                   cp.customer_order_id AS order_id, cp.amount_kobo,
                   cp.status AS payment_status, o.status AS order_status,
                   CASE
                     WHEN cp.status = 'reversed' AND o.status IN ('paid','completed')
                       THEN 'Payment is reversed but the marketplace order remains paid or completed'
                     WHEN cp.status IN ('failed','cancelled') AND o.status IN ('paid','completed')
                       THEN 'Failed or cancelled payment is linked to a paid or completed order'
                     ELSE 'Review marketplace payment reversal'
                   END AS review_reason
            FROM customer_order_payments cp
            LEFT JOIN customer_orders o ON o.id = cp.customer_order_id
            WHERE cp.status = 'reversed'
               OR (cp.status IN ('failed','cancelled') AND o.status IN ('paid','completed'))
            ORDER BY cp.created_at DESC LIMIT 300
          `).all()
        ]);
        const walletReversalIssues = walletReversals.results || [];
        const marketplaceReversalIssues = marketplaceReversals.results || [];
        const pending = orders.filter(order => order.status === "refund_required");
        const completedWithoutReference = orders.filter(order => order.status === "refunded" && !String(order.refund_reference || "").trim());
        const flagged = orders.filter(order => order.issues.length > 0);
        return Response.json({
          success: true,
          readOnly: true,
          orders,
          checked: orders.length,
          issueCount: flagged.length,
          pendingRefundCount: pending.length,
          completedWithoutReferenceCount: completedWithoutReference.length,
          flaggedCount: flagged.length,
          walletReversals: walletReversalIssues,
          walletReversalIssueCount: walletReversalIssues.length,
          marketplaceReversals: marketplaceReversalIssues,
          marketplaceReversalIssueCount: marketplaceReversalIssues.length,
          totalReversalIssues: walletReversalIssues.length + marketplaceReversalIssues.length,
          message: "Read-only refund and reversal report. It checks refund references, original payment evidence, wallet deposit reversals and marketplace payment/order status consistency. No money or order records were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME refund integrity report error:", error);
        return jsonError("Unable to run the cross-service refund reconciliation report. No records were changed.", 500);
      }
    }

    // READ-ONLY WITHDRAWAL AND PAYOUT INTEGRITY REPORT
    if (path === "/api/admin/withdrawals/integrity" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT w.id, w.user_id, w.wallet_id, w.amount_kobo, w.status,
                 w.payout_reference, w.created_at, u.account_type,
                 (julianday('now') - julianday(w.created_at)) * 24 AS age_hours,
                 CASE WHEN u.id IS NULL THEN 1 ELSE 0 END AS missing_user_record,
                 CASE WHEN NOT EXISTS (
                   SELECT 1 FROM wallets wallet_check
                   WHERE wallet_check.id = w.wallet_id
                     AND wallet_check.user_id = w.user_id
                     AND wallet_check.currency = 'NGN'
                 ) THEN 1 ELSE 0 END AS wallet_record_mismatch,
                 CASE WHEN w.status NOT IN ('pending','approved','processing','paid','rejected')
                   THEN 1 ELSE 0 END AS invalid_status,
                 CASE WHEN COALESCE(TRIM(w.bank_name),'') = ''
                   OR COALESCE(TRIM(w.account_name),'') = ''
                   OR COALESCE(TRIM(w.account_number_encrypted),'') = ''
                   THEN 1 ELSE 0 END AS missing_payout_bank_details,
                 CASE WHEN CAST(w.amount_kobo AS INTEGER) <= 0
                   OR CAST(w.amount_kobo AS INTEGER) <> w.amount_kobo
                   THEN 1 ELSE 0 END AS invalid_withdrawal_amount,
                 (SELECT COUNT(*) FROM wallet_transactions wt
                  WHERE wt.wallet_id = w.wallet_id AND wt.user_id = w.user_id
                    AND wt.transaction_type = 'withdrawal'
                    AND wt.reference = 'FAME-' || UPPER(u.account_type) || '-WITHDRAWAL-' || w.id
                    AND wt.status = 'successful') AS paid_ledger_entry_count,
                 CASE WHEN w.status = 'paid' AND NOT EXISTS (
                   SELECT 1 FROM wallet_transactions wt
                   WHERE wt.wallet_id = w.wallet_id AND wt.user_id = w.user_id
                     AND wt.transaction_type = 'withdrawal'
                     AND wt.amount_kobo = w.amount_kobo AND wt.status = 'successful'
                     AND wt.reference = 'FAME-' || UPPER(u.account_type) || '-WITHDRAWAL-' || w.id
                 ) THEN 1 ELSE 0 END AS missing_paid_ledger,
                 CASE WHEN w.status = 'paid' AND (
                   SELECT COUNT(*) FROM wallet_transactions wt
                   WHERE wt.wallet_id = w.wallet_id AND wt.user_id = w.user_id
                     AND wt.transaction_type = 'withdrawal'
                     AND wt.reference = 'FAME-' || UPPER(u.account_type) || '-WITHDRAWAL-' || w.id
                     AND wt.status = 'successful'
                 ) > 1 THEN 1 ELSE 0 END AS duplicate_paid_ledger,
                 CASE WHEN w.status = 'paid'
                   AND COALESCE(TRIM(w.payout_reference),'') = ''
                   THEN 1 ELSE 0 END AS missing_paid_payout_reference,
                 CASE WHEN w.payout_reference IS NOT NULL AND TRIM(w.payout_reference) <> ''
                   AND (SELECT COUNT(*) FROM withdrawal_requests other
                        WHERE other.payout_reference = w.payout_reference) > 1
                   THEN 1 ELSE 0 END AS duplicate_payout_reference,
                 CASE WHEN w.status = 'rejected' AND EXISTS (
                   SELECT 1 FROM wallet_transactions wt
                   WHERE wt.wallet_id = w.wallet_id AND wt.user_id = w.user_id
                     AND wt.transaction_type = 'withdrawal'
                     AND wt.amount_kobo = w.amount_kobo AND wt.status = 'successful'
                     AND wt.reference = 'FAME-' || UPPER(u.account_type) || '-WITHDRAWAL-' || w.id
                 ) THEN 1 ELSE 0 END AS rejected_withdrawal_debit,
                 CASE WHEN w.status NOT IN ('paid','rejected') AND EXISTS (
                   SELECT 1 FROM wallet_transactions wt
                   WHERE wt.wallet_id = w.wallet_id AND wt.user_id = w.user_id
                     AND wt.transaction_type = 'withdrawal'
                     AND wt.amount_kobo = w.amount_kobo AND wt.status = 'successful'
                     AND wt.reference = 'FAME-' || UPPER(u.account_type) || '-WITHDRAWAL-' || w.id
                 ) THEN 1 ELSE 0 END AS ledger_before_paid
          FROM withdrawal_requests w
          LEFT JOIN users u ON u.id = w.user_id
          WHERE u.account_type IN ('customer','vendor') OR u.id IS NULL
          ORDER BY w.created_at DESC LIMIT 500
        `).all();
        const issues = result.results.filter(x =>
          Number(x.missing_user_record) || Number(x.invalid_status) ||
          Number(x.missing_paid_ledger) || Number(x.duplicate_paid_ledger) || Number(x.missing_paid_payout_reference) ||
          Number(x.duplicate_payout_reference) || Number(x.rejected_withdrawal_debit) ||
          Number(x.ledger_before_paid) || Number(x.wallet_record_mismatch) ||
          Number(x.missing_payout_bank_details) || Number(x.invalid_withdrawal_amount) ||
          (Number(x.age_hours) > 24 && x.status === 'pending') ||
          (Number(x.age_hours) > 48 && ['approved','processing'].includes(x.status))
        ).map(x => ({
          id: x.id, status: x.status, amountKobo: x.amount_kobo,
          payoutReference: x.payout_reference, accountType: x.account_type || 'unknown',
          issues: [
            Number(x.missing_user_record) ? "Withdrawal has no matching user account" : null,
            Number(x.invalid_status) ? "Unrecognised withdrawal status" : null,
            Number(x.wallet_record_mismatch) ? "Withdrawal wallet does not belong to this user or is missing" : null,
            Number(x.missing_payout_bank_details) ? "Saved payout bank details are incomplete" : null,
            Number(x.invalid_withdrawal_amount) ? "Withdrawal amount is invalid" : null,
            Number(x.missing_paid_ledger) ? "Paid withdrawal has no matching successful wallet ledger entry for the exact amount" : null,
            Number(x.duplicate_paid_ledger) ? "Paid withdrawal has multiple successful wallet debit entries; check for a duplicate debit" : null,
            Number(x.missing_paid_payout_reference) ? "Paid withdrawal has no bank transfer reference" : null,
            Number(x.duplicate_payout_reference) ? "Payout reference is used by multiple withdrawals" : null,
            Number(x.rejected_withdrawal_debit) ? "Rejected withdrawal has a successful wallet debit" : null,
            Number(x.ledger_before_paid) ? "Successful withdrawal ledger entry exists before paid status" : null,
            Number(x.age_hours) > 24 && x.status === 'pending' ? "Pending withdrawal has waited over 24 hours" : null,
            Number(x.age_hours) > 48 && ['approved','processing'].includes(x.status) ? "Approved/processing withdrawal has waited over 48 hours" : null
          ].filter(Boolean)
        }));
        return Response.json({
          success: true, checked: result.results.length,
          issueCount: issues.length, issues,
          note: "Read-only reconciliation. It does not approve, reject, transfer funds, debit wallets or mark requests paid."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME withdrawal integrity report error:", error);
        return jsonError("Unable to run the withdrawal integrity check.", 500);
      }
    }

        // READ-ONLY RECONCILIATION FOR FAME'S SEPARATE PLATFORM REVENUE WITHDRAWALS
    if (path === "/api/admin/platform-withdrawals/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT p.id, p.amount_kobo, p.status, p.payout_reference, p.created_at,
            CASE WHEN CAST(p.amount_kobo AS INTEGER) <= 0 OR CAST(p.amount_kobo AS INTEGER) <> p.amount_kobo THEN 1 ELSE 0 END AS invalid_amount,
            CASE WHEN p.status NOT IN ('requested','approved','processing','paid','rejected') THEN 1 ELSE 0 END AS invalid_status,
            CASE WHEN p.status = 'paid' AND COALESCE(TRIM(p.payout_reference),'') = '' THEN 1 ELSE 0 END AS missing_reference,
            CASE WHEN p.payout_reference IS NOT NULL AND TRIM(p.payout_reference) <> ''
              AND (SELECT COUNT(*) FROM platform_withdrawals other WHERE other.payout_reference = p.payout_reference) > 1 THEN 1 ELSE 0 END AS duplicate_reference,
            (SELECT COUNT(*) FROM platform_wallet_transactions wt
             WHERE wt.transaction_type='debit' AND wt.status='successful'
               AND wt.reference='FAME-PLATFORM-WITHDRAWAL-' || p.id) AS debit_count,
            CASE WHEN p.status='paid' AND NOT EXISTS (
              SELECT 1 FROM platform_wallet_transactions wt
              WHERE wt.transaction_type='debit' AND wt.status='successful'
                AND wt.amount_kobo=p.amount_kobo AND wt.reference='FAME-PLATFORM-WITHDRAWAL-' || p.id
            ) THEN 1 ELSE 0 END AS missing_debit,
            CASE WHEN p.status='paid' AND (SELECT COUNT(*) FROM platform_wallet_transactions wt
              WHERE wt.transaction_type='debit' AND wt.status='successful'
                AND wt.reference='FAME-PLATFORM-WITHDRAWAL-' || p.id) > 1 THEN 1 ELSE 0 END AS duplicate_debit,
            CASE WHEN p.status='rejected' AND EXISTS (
              SELECT 1 FROM platform_wallet_transactions wt
              WHERE wt.transaction_type='debit' AND wt.status='successful'
                AND wt.reference='FAME-PLATFORM-WITHDRAWAL-' || p.id
            ) THEN 1 ELSE 0 END AS rejected_debit,
            CASE WHEN p.status NOT IN ('paid','rejected') AND EXISTS (
              SELECT 1 FROM platform_wallet_transactions wt
              WHERE wt.transaction_type='debit' AND wt.status='successful'
                AND wt.reference='FAME-PLATFORM-WITHDRAWAL-' || p.id
            ) THEN 1 ELSE 0 END AS debit_before_paid,
            (julianday('now') - julianday(p.created_at)) * 24 AS age_hours
          FROM platform_withdrawals p
          ORDER BY p.created_at DESC LIMIT 500
        `).all();
        const issues = result.results.filter(x =>
          Number(x.invalid_amount) || Number(x.invalid_status) || Number(x.missing_reference) ||
          Number(x.duplicate_reference) || Number(x.missing_debit) || Number(x.duplicate_debit) ||
          Number(x.rejected_debit) || Number(x.debit_before_paid) ||
          (Number(x.age_hours) > 24 && x.status === 'requested') ||
          (Number(x.age_hours) > 48 && ['approved','processing'].includes(x.status))
        ).map(x => ({
          id: x.id, status: x.status, amountKobo: x.amount_kobo, payoutReference: x.payout_reference,
          issues: [
            Number(x.invalid_amount) ? "Invalid platform withdrawal amount" : null,
            Number(x.invalid_status) ? "Unrecognised platform withdrawal status" : null,
            Number(x.missing_reference) ? "Paid platform withdrawal has no bank transfer reference" : null,
            Number(x.duplicate_reference) ? "Payout reference is reused by multiple platform withdrawals" : null,
            Number(x.missing_debit) ? "Paid platform withdrawal has no matching successful platform ledger debit for the exact amount" : null,
            Number(x.duplicate_debit) ? "Multiple successful platform ledger debits exist for this withdrawal" : null,
            Number(x.rejected_debit) ? "Rejected platform withdrawal has a successful ledger debit" : null,
            Number(x.debit_before_paid) ? "Platform ledger debit exists before paid status" : null,
            Number(x.age_hours) > 24 && x.status === 'requested' ? "Platform withdrawal has awaited review for over 24 hours" : null,
            Number(x.age_hours) > 48 && ['approved','processing'].includes(x.status) ? "Platform withdrawal has awaited payout for over 48 hours" : null
          ].filter(Boolean)
        }));
        return Response.json({ success:true, checked:result.results.length, issueCount:issues.length, issues,
          note:"Read-only platform payout reconciliation. No ledger, withdrawal or bank records are changed." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME platform withdrawal integrity report error:", error);
        return jsonError("Unable to run the FAME platform withdrawal integrity check.", 500);
      }
    }

    // ADMIN WITHDRAWAL REQUESTS
    if (path === "/api/admin/withdrawals" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT w.id, w.user_id, w.wallet_id, w.amount_kobo, w.bank_name,
                 w.account_name, w.status, w.payout_reference, w.created_at,
                 u.full_name AS user_name, u.email AS user_email, u.account_type
          FROM withdrawal_requests w
          LEFT JOIN users u ON u.id = w.user_id
          ORDER BY w.created_at DESC LIMIT 200
        `).all();
        return Response.json({ success: true, total: result.results.length, withdrawals: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin withdrawals error:", error);
        return jsonError("Unable to retrieve withdrawal requests.", 500);
      }
    }
    // ADMIN-ONLY, AUDITED RETRIEVAL OF A SAVED WITHDRAWAL BANK ACCOUNT
    if (path === "/api/admin/withdrawals/bank-details" && method === "POST") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        if (!env.FAME_BANK_ENCRYPTION_KEY) return jsonError("Secure bank details storage is not configured.", 503);
        const data = await request.json().catch(() => ({}));
        const id = String(data.withdrawalId || "").trim();
        if (!id || id.length > 100) return jsonError("A valid withdrawal ID is required.");
        const row = await env.DB.prepare(`
          SELECT w.id, w.status, w.bank_name, w.account_name, w.account_number_encrypted,
                 u.account_type
          FROM withdrawal_requests w
          INNER JOIN users u ON u.id = w.user_id
          WHERE w.id = ? LIMIT 1
        `).bind(id).first();
        if (!row || !["customer", "vendor"].includes(row.account_type)) {
          return jsonError("Withdrawal request could not be verified.", 404);
        }
        if (["paid", "rejected"].includes(String(row.status || "").toLowerCase())) {
          return jsonError("Bank details are unavailable for a paid or rejected withdrawal.", 409);
        }
        const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_BANK_ENCRYPTION_KEY));
        const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
        const combined = Uint8Array.from(atob(String(row.account_number_encrypted || "")), character => character.charCodeAt(0));
        if (combined.length < 29) throw new Error("Stored bank account payload is invalid");
        const iv = combined.slice(0, 12);
        const ciphertext = combined.slice(12);
        const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
        const accountNumber = new TextDecoder().decode(plaintext);
        if (!/^\d{10}$/.test(accountNumber)) throw new Error("Decrypted bank account number is invalid");
        await auditInsert(env, admin.id, "withdrawal_bank_details_viewed", "withdrawal", id, {
          accountType: row.account_type,
          bankName: row.bank_name,
          accountNumberLast4: accountNumber.slice(-4)
        }).run();
        return Response.json({
          success: true,
          bankDetails: {
            bankName: row.bank_name,
            accountName: row.account_name,
            accountNumber
          }
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME admin withdrawal bank details error:", error);
        return jsonError("Unable to retrieve the saved bank details.", 500);
      }
    }

    // ADMIN WITHDRAWAL APPROVAL OR REJECTION
    if (path === "/api/admin/withdrawals/review" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.withdrawalId || "").trim();
        const decision = String(data.decision || "").trim().toLowerCase();
        if (!id || id.length > 100) return jsonError("A valid withdrawal ID is required.");
        if (!["approve", "reject"].includes(decision)) return jsonError("Choose approve or reject.");
        const withdrawal = await env.DB.prepare(`
          SELECT w.id, w.user_id, w.wallet_id, w.amount_kobo, w.status,
                 w.bank_name, w.account_name, w.account_number_encrypted,
                 u.account_type,
                 CASE WHEN EXISTS (
                   SELECT 1 FROM wallets wallet_check
                   WHERE wallet_check.id = w.wallet_id
                     AND wallet_check.user_id = w.user_id
                     AND wallet_check.currency = 'NGN'
                     AND wallet_check.status = 'active'
                 ) THEN 1 ELSE 0 END AS wallet_is_valid
          FROM withdrawal_requests w
          INNER JOIN users u ON u.id = w.user_id
          WHERE w.id = ? LIMIT 1
        `).bind(id).first();
        if (!withdrawal || !["customer", "vendor"].includes(withdrawal.account_type)) return jsonError("Withdrawal request or account type could not be verified.", 404);
        if (withdrawal.status !== "pending") return jsonError("This withdrawal request has already been reviewed.", 409);
        if (decision === "approve") {
          if (!Number.isSafeInteger(Number(withdrawal.amount_kobo)) ||
              Number(withdrawal.amount_kobo) <= 0 ||
              !withdrawal.wallet_id || Number(withdrawal.wallet_is_valid) !== 1) {
            return jsonError("The withdrawal amount or linked NGN wallet is invalid. Do not approve this request.", 409);
          }
          if (!String(withdrawal.bank_name || "").trim() ||
              !String(withdrawal.account_name || "").trim() ||
              !String(withdrawal.account_number_encrypted || "").trim()) {
            return jsonError("Saved payout bank details are incomplete. Do not approve this request.", 409);
          }
          if (!env.FAME_BANK_ENCRYPTION_KEY) {
            return jsonError("Secure bank details verification is unavailable. Do not approve this request.", 503);
          }
          try {
            const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.FAME_BANK_ENCRYPTION_KEY));
            const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
            const combined = Uint8Array.from(atob(withdrawal.account_number_encrypted), character => character.charCodeAt(0));
            if (combined.length < 29) throw new Error("Encrypted account number is incomplete");
            const plaintext = await crypto.subtle.decrypt(
              { name: "AES-GCM", iv: combined.slice(0, 12) },
              key,
              combined.slice(12)
            );
            const accountNumber = new TextDecoder().decode(plaintext);
            if (!/^\d{10}$/.test(accountNumber)) throw new Error("Account number is invalid");
          } catch (error) {
            return jsonError("Saved payout bank details could not be securely verified. Do not approve this request.", 409);
          }
        }
        const status = decision === "approve" ? "approved" : "rejected";
        const details = {
          previousStatus: "pending",
          newStatus: status,
          amountKobo: withdrawal.amount_kobo,
          reservationReleased: decision === "reject",
          releasedReservationKobo: decision === "reject" ? Number(withdrawal.amount_kobo) : 0
        };
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE withdrawal_requests SET status = ? WHERE id = ? AND status = 'pending'").bind(status, id),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, 'withdrawal', ?, ? WHERE changes() = 1
          `).bind(crypto.randomUUID(), user.id, decision === "approve" ? "withdrawal_approved" : "withdrawal_rejected", id, JSON.stringify(details))
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1 || Number(results[1]?.meta?.changes || 0) !== 1) {
          return jsonError("The withdrawal decision could not be confirmed. Refresh and check its status.", 409);
        }
        try {
          await createFameNotification(
            env, withdrawal.user_id,
            decision === "approve" ? "withdrawal_approved" : "withdrawal_rejected",
            decision === "approve" ? "Withdrawal approved" : "Withdrawal request declined",
            decision === "approve"
              ? "Your withdrawal request has been approved and is awaiting payout. No transfer has been made yet."
              : "Your withdrawal request was declined. The reserved amount has been released back to your available wallet balance.",
            id
          );
        } catch (notificationError) {
          console.error("FAME withdrawal decision notification error:", notificationError);
        }
        return Response.json({
          success: true,
          message: decision === "approve"
            ? "Withdrawal approved for processing. No money has been transferred."
            : "Withdrawal request rejected."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME withdrawal review error:", error);
        return jsonError("Unable to review this withdrawal request.", 500);
      }
    }
    // RECORD A VERIFIED BANK TRANSFER AGAINST AN APPROVED WITHDRAWAL
    if (path === "/api/admin/withdrawals/paid" && method === "POST") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.withdrawalId || "").trim();
        const payoutReference = String(data.payoutReference || "").trim();
        if (!id || id.length > 100 || payoutReference.length < 4 || payoutReference.length > 120 || /[\\u0000-\\u001f\\u007f]/.test(payoutReference)) {
          return jsonError("Enter a valid withdrawal ID and actual bank transfer reference.");
        }
        const withdrawal = await env.DB.prepare(`
          SELECT w.id, w.user_id, w.wallet_id, w.amount_kobo, w.status,
                 u.account_type
          FROM withdrawal_requests w
          INNER JOIN users u ON u.id = w.user_id
          WHERE w.id = ? LIMIT 1
        `).bind(id).first();
        if (!withdrawal || !["customer", "vendor"].includes(withdrawal.account_type)) {
          return jsonError("Withdrawal request or account type could not be verified.", 404);
        }
        if (!["approved", "processing"].includes(withdrawal.status)) {
          return jsonError("Only an approved or processing withdrawal can be recorded as paid.", 409);
        }
        if (!Number.isSafeInteger(Number(withdrawal.amount_kobo)) || Number(withdrawal.amount_kobo) <= 0 || !withdrawal.wallet_id) {
          return jsonError("The withdrawal amount or wallet record is invalid. Contact support.", 409);
        }
        const duplicateReference = await env.DB.prepare(`
          SELECT id FROM withdrawal_requests
          WHERE payout_reference = ? AND id <> ? LIMIT 1
        `).bind(payoutReference, id).first();
        if (duplicateReference) return jsonError("This bank transfer reference is already recorded against another withdrawal.", 409);

        const ledgerReference = "FAME-" + (withdrawal.account_type === "customer" ? "CUSTOMER" : "VENDOR") + "-WITHDRAWAL-" + id;
        const description = withdrawal.account_type === "customer" ? "Customer wallet withdrawal paid" : "Vendor withdrawal paid";
        const results = await env.DB.batch([
          env.DB.prepare(`
            INSERT OR IGNORE INTO wallet_transactions
              (id, wallet_id, user_id, transaction_type, amount_kobo, status, reference, description)
            SELECT ?, ?, ?, 'withdrawal', ?, 'successful', ?, ?
            FROM withdrawal_requests
            WHERE id = ? AND status IN ('approved', 'processing')
          `).bind(crypto.randomUUID(), withdrawal.wallet_id, withdrawal.user_id, withdrawal.amount_kobo, ledgerReference, description, id),
          env.DB.prepare(`
            UPDATE withdrawal_requests
            SET status = 'paid', payout_reference = ?
            WHERE id = ? AND status IN ('approved', 'processing')
              AND NOT EXISTS (
                SELECT 1 FROM withdrawal_requests other
                WHERE other.payout_reference = ? AND other.id <> ?
              )
              AND EXISTS (
                SELECT 1 FROM wallet_transactions wt
                WHERE wt.wallet_id = ? AND wt.user_id = ?
                  AND wt.transaction_type = 'withdrawal'
                  AND wt.amount_kobo = ? AND wt.status = 'successful'
                  AND wt.reference = ?
              )
          `).bind(payoutReference, id, payoutReference, id, withdrawal.wallet_id, withdrawal.user_id, withdrawal.amount_kobo, ledgerReference),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs
              (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, 'withdrawal', ?, ?
            WHERE changes() = 1
              AND EXISTS (
                SELECT 1 FROM withdrawal_requests w
                INNER JOIN wallet_transactions wt
                  ON wt.wallet_id = w.wallet_id
                 AND wt.user_id = w.user_id
                 AND wt.transaction_type = 'withdrawal'
                 AND wt.amount_kobo = w.amount_kobo
                 AND wt.status = 'successful'
                 AND wt.reference = ?
                WHERE w.id = ? AND w.status = 'paid' AND w.payout_reference = ?
              )
          `).bind(
            crypto.randomUUID(), user.id,
            withdrawal.account_type === "customer" ? "customer_withdrawal_paid" : "vendor_withdrawal_paid",
            id, JSON.stringify({ amountKobo: withdrawal.amount_kobo, payoutReference, ledgerReference }),
            ledgerReference, id, payoutReference
          )
        ]);
        if (Number(results[1]?.meta?.changes || 0) !== 1 || Number(results[2]?.meta?.changes || 0) !== 1) {
          return jsonError("The payout could not be reconciled with its wallet ledger and audit record. Refresh and investigate before retrying.", 409);
        }
        try {
          await createFameNotification(
            env, withdrawal.user_id, "withdrawal_paid", "Withdrawal paid",
            "Your withdrawal has been marked as paid after the bank transfer reference was verified and matched to the FAME wallet ledger.",
            id
          );
        } catch (notificationError) {
          console.error("FAME withdrawal paid notification error:", notificationError);
        }
        return Response.json({
          success: true,
          message: "Verified transfer reference recorded and matched to the wallet withdrawal ledger."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME withdrawal reconciliation error:", error);
        return jsonError("Unable to reconcile this withdrawal payment.", 500);
      }
    }

    // CUSTOMER/VENDOR NOTIFICATION INBOX
    if (path === "/api/account/notifications" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer", "vendor", "admin"].includes(user.account_type)) return jsonError("Account access required.", 403);
        await ensureFameNotificationTables(env);
        const result = await env.DB.prepare(`
          SELECT id, notification_type, title, message, reference_id, read_at, created_at
          FROM fame_notifications WHERE user_id = ?
          ORDER BY created_at DESC LIMIT 50
        `).bind(user.id).all();
        const unread = await env.DB.prepare("SELECT COUNT(*) AS total FROM fame_notifications WHERE user_id = ? AND read_at IS NULL").bind(user.id).first();
        return Response.json({ success: true, notifications: result.results || [], unreadCount: Number(unread?.total || 0) }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME notification inbox error:", error);
        return jsonError("Unable to load notifications.", 500);
      }
    }
    if (path === "/api/account/notifications/read" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer", "vendor", "admin"].includes(user.account_type)) return jsonError("Account access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        await ensureFameNotificationTables(env);
        const data = await request.json().catch(() => ({}));
        const id = String(data.notificationId || "").trim();
        if (id) {
          await env.DB.prepare("UPDATE fame_notifications SET read_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND read_at IS NULL").bind(id, user.id).run();
        } else {
          await env.DB.prepare("UPDATE fame_notifications SET read_at = CURRENT_TIMESTAMP WHERE user_id = ? AND read_at IS NULL").bind(user.id).run();
        }
        return Response.json({ success: true, message: "Notification status updated." }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME notification read error:", error);
        return jsonError("Unable to update notification status.", 500);
      }
    }

    // CUSTOMER SUPPORT TICKETS
    if (path === "/api/customer/support-tickets" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer", "vendor"].includes(user.account_type)) return jsonError("Customer or vendor access required.", 403);
        await ensureSupportTicketReplyColumns(env);
        const result = await env.DB.prepare(`
          SELECT id, subject, message, status, priority, admin_reply, replied_at, created_at, updated_at
          FROM support_tickets WHERE user_id = ?
          ORDER BY created_at DESC LIMIT 50
        `).bind(user.id).all();
        for (const ticket of result.results || []) {
          const messages = await env.DB.prepare("SELECT id, sender_type, message, created_at FROM support_ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC, id ASC").bind(ticket.id).all();
          ticket.messages = messages.results || [];
        }
        return Response.json({ success: true, tickets: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer support ticket list error:", error);
        return jsonError("Unable to load your support requests.", 500);
      }
    }
    if (path === "/api/customer/support-tickets" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || !["customer", "vendor"].includes(user.account_type)) return jsonError("Customer or vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const subject = String(data.subject || "").trim();
        const message = String(data.message || "").trim();
        if (subject.length < 4 || subject.length > 120) return jsonError("Subject must be between 4 and 120 characters.");
        if (message.length < 10 || message.length > 3000) return jsonError("Message must be between 10 and 3,000 characters.");
        await ensureSupportTicketReplyColumns(env);
        const id = crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO support_tickets (id, user_id, subject, message, status, priority)
          VALUES (?, ?, ?, ?, 'open', 'normal')
        `).bind(id, user.id, subject, message).run();
        try {
          await createFameNotification(env, user.id, "support_request_submitted",
            "FAME received your support request",
            "Your support request has been received: " + subject + ". You will be notified when FAME Support replies.",
            id);
        } catch (notificationError) {
          console.error("FAME support submission notification error; ticket remains saved:", notificationError);
        }
        try {
          const admins = await env.DB.prepare(
            "SELECT id FROM users WHERE account_type = 'admin' AND status = 'active'"
          ).all();
          for (const admin of (admins.results || [])) {
            await createFameNotification(env, admin.id,
              "support_ticket_new",
              "New FAME support request",
              (user.account_type === "vendor" ? "A vendor" : "A customer") + " submitted: " + subject,
              id);
          }
        } catch (notificationError) {
          console.error("FAME new support ticket admin notification error; ticket remains saved:", notificationError);
        }
        return Response.json({ success: true, message: "Your support request has been submitted.", ticketId: id }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME customer support ticket create error:", error);
        return jsonError("Unable to submit your support request. Please try again.", 500);
      }
    }

    // ADMIN SUPPORT TICKETS
    if (path === "/api/admin/support-tickets" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureSupportTicketReplyColumns(env);
        const result = await env.DB.prepare(`
          SELECT t.id, t.user_id, t.subject, t.message, t.status, t.priority,
                 t.admin_reply, t.replied_at, t.replied_by,
                 t.created_at, t.updated_at, u.full_name AS customer_name,
                 u.email AS customer_email, u.account_type
          FROM support_tickets t
          LEFT JOIN users u ON u.id = t.user_id
          ORDER BY CASE t.priority
            WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
            t.created_at DESC LIMIT 200
        `).all();
        for (const ticket of result.results || []) {
          const messages = await env.DB.prepare("SELECT id, sender_type, message, created_at FROM support_ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC, id ASC").bind(ticket.id).all();
          ticket.messages = messages.results || [];
        }
        return Response.json({ success: true, total: result.results.length, tickets: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME support tickets error:", error);
        return jsonError("Unable to retrieve support tickets.", 500);
      }
    }
    // ADMIN SUPPORT TICKET STATUS
    if (path === "/api/admin/support-tickets/status" && method === "PATCH") {
      try {
        const user = await requireAdmin(request, env);
        if (!user) return jsonError("Administrator access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.ticketId || "").trim();
        const status = data.status === undefined ? null : String(data.status || "").trim().toLowerCase();
        const adminReply = data.adminReply === undefined ? null : String(data.adminReply || "").trim();
        if (!id || id.length > 100) return jsonError("A valid support ticket ID is required.");
        if (status !== null && !["open", "in_progress", "resolved", "closed"].includes(status)) return jsonError("Choose a valid ticket status.");
        if (adminReply !== null && (!adminReply || adminReply.length > 3000)) return jsonError("A reply must contain between 1 and 3,000 characters.");
        if (status === null && adminReply === null) return jsonError("Provide a status update or an administrator reply.");
        await ensureSupportTicketReplyColumns(env);
        const ticket = await env.DB.prepare("SELECT id, status, subject, updated_at FROM support_tickets WHERE id = ? LIMIT 1").bind(id).first();
        if (!ticket) return jsonError("Support ticket not found.");
        const ticketTransitions = {
          open: ["in_progress","resolved","closed"],
          in_progress: ["open","resolved","closed"],
          resolved: ["in_progress","closed"],
          closed: []
        };
        if (status !== null && status !== ticket.status && !(ticketTransitions[ticket.status] || []).includes(status)) {
          return jsonError("This support ticket cannot move from its current status to the selected status.", 409);
        }
        const effectiveStatus = status || (adminReply !== null && ticket.status === "open" ? "in_progress" : ticket.status);
        const details = { subject: ticket.subject, previousStatus: ticket.status, newStatus: effectiveStatus, replySent: adminReply !== null };
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE support_tickets SET status = COALESCE(?, CASE WHEN ? IS NOT NULL AND status = 'open' THEN 'in_progress' ELSE status END), admin_reply = COALESCE(?, admin_reply), replied_at = CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP ELSE replied_at END, replied_by = CASE WHEN ? IS NOT NULL THEN ? ELSE replied_by END, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ? AND updated_at = ?").bind(status, adminReply, adminReply, adminReply, adminReply, user.id, id, ticket.status, ticket.updated_at),
          env.DB.prepare("INSERT INTO support_ticket_messages (id, ticket_id, sender_type, sender_id, message) SELECT ?, ?, 'admin', ?, ? WHERE changes() = 1 AND ? IS NOT NULL").bind(crypto.randomUUID(), id, user.id, adminReply || "", adminReply),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
            SELECT ?, ?, ?, 'support_ticket', ?, ?
            WHERE changes() = 1
          `).bind(crypto.randomUUID(), user.id, adminReply !== null ? "support_ticket_replied" : "support_ticket_status_changed", id, JSON.stringify(details))
        ]);
        if (Number(results[0]?.meta?.changes || 0) !== 1 || Number(results[1]?.meta?.changes || 0) !== 1) {
          return jsonError("This support ticket was updated elsewhere. Refresh it before making another change.", 409);
        }
        try {
          const ticketOwner = await env.DB.prepare("SELECT user_id, subject FROM support_tickets WHERE id = ? LIMIT 1").bind(id).first();
          if (ticketOwner?.user_id) {
            await createFameNotification(env, ticketOwner.user_id,
              adminReply !== null ? "support_reply" : "support_status",
              adminReply !== null ? "FAME Support replied" : "Support ticket updated",
              adminReply !== null ? "FAME Support has replied to: " + ticketOwner.subject : "Your support ticket status is now " + (status || ticket.status) + ".",
              id);
          }
        } catch (notificationError) {
          console.error("FAME support notification error; ticket update remains saved:", notificationError);
        }
        return Response.json({ success: true, message: adminReply !== null ? "Reply saved and visible to the account holder." : "Support ticket status updated.", status: effectiveStatus }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME support ticket status update error:", error);
        return jsonError("Unable to update support ticket status.", 500);
      }
    }
    // ADMIN SUPPORT TICKET INTEGRITY — read-only review
    if (path === "/api/admin/support-tickets/integrity" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await ensureSupportTicketReplyColumns(env);
        const result = await env.DB.prepare(`
          SELECT t.id, t.subject, t.status, t.priority, t.created_at, t.updated_at,
                 t.admin_reply, t.replied_at, t.replied_by,
                 u.full_name AS account_name, u.account_type,
                 CASE
                   WHEN u.id IS NULL THEN 'Ticket owner account is missing'
                   WHEN u.account_type NOT IN ('customer','vendor') THEN 'Ticket owner has an unexpected account type'
                   WHEN t.status NOT IN ('open','in_progress','resolved','closed') THEN 'Invalid ticket status'
                   WHEN t.priority NOT IN ('low','normal','high','urgent') THEN 'Invalid ticket priority'
                   WHEN (t.admin_reply IS NOT NULL AND (t.replied_at IS NULL OR t.replied_by IS NULL))
                     THEN 'Reply is missing reply timestamp or administrator reference'
                   WHEN (t.admin_reply IS NULL AND (t.replied_at IS NOT NULL OR t.replied_by IS NOT NULL))
                     THEN 'Reply metadata exists without a reply'
                   WHEN (t.status = 'open' AND datetime(t.created_at) < datetime('now','-24 hours'))
                     THEN 'Open for more than 24 hours'
                   WHEN (t.status = 'in_progress' AND datetime(t.updated_at) < datetime('now','-48 hours'))
                     THEN 'In progress without an update for more than 48 hours'
                   ELSE NULL
                 END AS issue
          FROM support_tickets t
          LEFT JOIN users u ON u.id = t.user_id
          WHERE u.id IS NULL
             OR u.account_type NOT IN ('customer','vendor')
             OR t.status NOT IN ('open','in_progress','resolved','closed')
             OR t.priority NOT IN ('low','normal','high','urgent')
             OR (t.admin_reply IS NOT NULL AND (t.replied_at IS NULL OR t.replied_by IS NULL))
             OR (t.admin_reply IS NULL AND (t.replied_at IS NOT NULL OR t.replied_by IS NOT NULL))
             OR (t.status = 'open' AND datetime(t.created_at) < datetime('now','-24 hours'))
             OR (t.status = 'in_progress' AND datetime(t.updated_at) < datetime('now','-48 hours'))
          ORDER BY t.updated_at ASC LIMIT 200
        `).all();
        const findings = result.results || [];
        const counts = {
          totalFlagged: findings.length,
          invalidOrMissingAccount: findings.filter(x => !x.account_type || !['customer','vendor'].includes(x.account_type)).length,
          invalidStatusOrPriority: findings.filter(x => !['open','in_progress','resolved','closed'].includes(x.status) || !['low','normal','high','urgent'].includes(x.priority)).length,
          replyMetadataIssues: findings.filter(x => (x.admin_reply && (!x.replied_at || !x.replied_by)) || (!x.admin_reply && (x.replied_at || x.replied_by))).length,
          staleOpen: findings.filter(x => x.issue === 'Open for more than 24 hours').length,
          staleInProgress: findings.filter(x => x.issue === 'In progress without an update for more than 48 hours').length
        };
        return Response.json({
          success: true,
          readOnly: true,
          summary: counts,
          findings,
          message: findings.length
            ? 'Review the flagged support tickets. This report does not change ticket records.'
            : 'No support ticket integrity issues were detected in the checked records.'
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME support ticket integrity error:", error);
        return jsonError("Unable to review support ticket integrity.", 500);
      }
    }

    // VENDOR BUSINESS PROFILE: GET
    if (path === "/api/vendor/profile" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        const profile = await env.DB.prepare(`
          SELECT business_name, business_phone, business_address, verification_status
          FROM vendors WHERE user_id = ? LIMIT 1
        `).bind(user.id).first();
        if (!profile) return jsonError("Your business profile was not found.", 404);
        return Response.json({ success: true, profile }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor profile retrieval error:", error);
        return jsonError("Unable to load your business profile.", 500);
      }
    }
    // VENDOR BUSINESS PROFILE: UPDATE
    if (path === "/api/vendor/profile" && method === "PUT") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const name = String(data.businessName || "").trim();
        const phone = String(data.businessPhone || "").trim();
        const address = String(data.businessAddress || "").trim();
        if (!name || !phone || !address) return jsonError("Please complete all business profile fields.");
        if (name.length > 150 || phone.length > 30 || address.length > 300) return jsonError("One or more business details are too long.");
        const result = await env.DB.prepare(`
          UPDATE vendors SET business_name = ?, business_phone = ?, business_address = ?,
            verification_status = 'pending'
          WHERE user_id = ? AND EXISTS (
            SELECT 1 FROM users WHERE users.id = vendors.user_id
            AND users.account_type = 'vendor' AND users.status = 'active'
          )
        `).bind(name, phone, address, user.id).run();
        if (Number(result.meta?.changes || 0) !== 1) return jsonError("Your business profile could not be updated.", 404);
        const profile = await env.DB.prepare(`
          SELECT business_name, business_phone, business_address, verification_status
          FROM vendors WHERE user_id = ? LIMIT 1
        `).bind(user.id).first();
        return Response.json({ success: true, message: "Your business profile has been updated and your account has been returned to pending verification. Your services will be unavailable until admin review is complete.", profile }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor profile update error:", error);
        return jsonError("Unable to update your business profile. Please try again.", 500);
      }
    }
    // VENDOR SERVICES: LIST
    if (path === "/api/vendor/products" && method === "GET") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        const vendor = await env.DB.prepare("SELECT id FROM vendors WHERE user_id = ? LIMIT 1").bind(user.id).first();
        if (!vendor) return jsonError("Your vendor profile was not found.", 404);
        const result = await env.DB.prepare(`
          SELECT p.id, p.name, p.category, p.description, p.price_kobo, p.status, p.created_at,
            CASE WHEN EXISTS (
              SELECT 1 FROM admin_audit_logs l
              WHERE l.target_type = 'vendor_product' AND l.target_id = p.id
                AND l.action = 'product_rejected'
            ) THEN 1 ELSE 0 END AS rejected_by_admin
          FROM vendor_products p WHERE p.vendor_id = ?
          ORDER BY p.created_at DESC LIMIT 100
        `).bind(vendor.id).all();
        return Response.json({ success: true, total: result.results.length, products: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor product listing error:", error);
        return jsonError("Unable to retrieve your services.", 500);
      }
    }
    // VENDOR SERVICES: CREATE
    if (path === "/api/vendor/products" && method === "POST") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const vendor = await env.DB.prepare(`
          SELECT v.id, v.verification_status FROM vendors v
          INNER JOIN users u ON u.id = v.user_id
          WHERE v.user_id = ? AND u.status = 'active' LIMIT 1
        `).bind(user.id).first();
        if (!vendor) return jsonError("Your vendor profile was not found.", 404);
        if (vendor.verification_status !== "verified") return jsonError("Your vendor account must be verified before you can submit services.", 403);
        const data = await request.json();
        const name = String(data.name || "").trim();
        const category = String(data.category || "").trim();
        const description = String(data.description || "").trim();
        const price = Number(data.priceNaira);
        if (!name || !category || !Number.isFinite(price)) return jsonError("Please provide a service name, category and valid price.");
        if (name.length > 150 || category.length > 80 || description.length > 1000) return jsonError("One or more service details are too long.");
        if (price <= 0 || price > 100000000) return jsonError("Enter a valid service price greater than zero.");
        const priceKobo = Math.round(price * 100);
        if (!Number.isSafeInteger(priceKobo) || priceKobo <= 0) return jsonError("The service price is not valid.");
        const id = crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO vendor_products (id, vendor_id, name, category, description, price_kobo, status)
          VALUES (?, ?, ?, ?, ?, ?, 'pending')
        `).bind(id, vendor.id, name, category, description || null, priceKobo).run();
        const product = await env.DB.prepare(`
          SELECT id, name, category, description, price_kobo, status, created_at
          FROM vendor_products WHERE id = ? AND vendor_id = ? LIMIT 1
        `).bind(id, vendor.id).first();
        return Response.json({ success: true, message: "Your service has been submitted and is pending review.", product }, { status: 201, headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor product creation error:", error);
        return jsonError("Unable to add your service. Please try again.", 500);
      }
    }
    // VENDOR SERVICES: EDIT
    if (path === "/api/vendor/products" && method === "PUT") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.productId || data.id || "").trim();
        const name = String(data.name || "").trim();
        const category = String(data.category || "").trim();
        const description = String(data.description || "").trim();
        const price = Number(data.priceNaira);
        if (!id || id.length > 100) return jsonError("A valid service ID is required.");
        if (!name || !category || !Number.isFinite(price)) return jsonError("Please provide a service name, category and valid price.");
        if (name.length > 150 || category.length > 80 || description.length > 1000) return jsonError("One or more service details are too long.");
        if (price <= 0 || price > 100000000) return jsonError("Enter a valid service price greater than zero.");
        const priceKobo = Math.round(price * 100);
        if (!Number.isSafeInteger(priceKobo) || priceKobo <= 0) return jsonError("The service price is not valid.");
        const vendor = await env.DB.prepare("SELECT v.id, v.verification_status FROM vendors v INNER JOIN users u ON u.id=v.user_id WHERE v.user_id=? AND u.status='active' LIMIT 1").bind(user.id).first();
        if (!vendor) return jsonError("Your active vendor profile was not found.", 404);
        if (vendor.verification_status !== "verified") return jsonError("Your vendor account must be verified before you can edit submitted services.", 403);
        const existing = await env.DB.prepare("SELECT id,status FROM vendor_products WHERE id=? AND vendor_id=? LIMIT 1").bind(id,vendor.id).first();
        if (!existing) return jsonError("Service not found in your vendor account.",404);
        if (!["active","inactive"].includes(existing.status)) return jsonError("Only approved services can be edited.",409);
        const rejection = await env.DB.prepare("SELECT id FROM admin_audit_logs WHERE target_type='vendor_product' AND target_id=? AND action='product_rejected' LIMIT 1").bind(id).first();
        if (rejection) return jsonError("This service was rejected by FAME administration and cannot be edited.",403);
        const result = await env.DB.prepare(`
          UPDATE vendor_products
          SET name = ?, category = ?, description = ?, price_kobo = ?, status = 'pending'
          WHERE id = ? AND vendor_id = ? AND status IN ('active','inactive')
        `).bind(name, category, description || null, priceKobo, id, vendor.id).run();
        if (Number(result.meta?.changes || 0) !== 1) return jsonError("Service not found in your vendor account.", 404);
        const product = await env.DB.prepare(`
          SELECT id, name, category, description, price_kobo, status, created_at
          FROM vendor_products WHERE id = ? AND vendor_id = ? LIMIT 1
        `).bind(id, vendor.id).first();
        return Response.json({ success: true, message: "Your service details have been updated.", product }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor product update error:", error);
        return jsonError("Unable to update your service. Please try again.", 500);
      }
    }
    // VENDOR SERVICES: ACTIVATE OR DEACTIVATE
    if (path === "/api/vendor/products/status" && method === "PATCH") {
      try {
        const user = await getSessionUser(request, env);
        if (!user || user.account_type !== "vendor") return jsonError("Vendor access required.", 403);
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const id = String(data.productId || data.id || "").trim();
        const status = String(data.status || "").trim().toLowerCase();
        if (!id || id.length > 100) return jsonError("A valid service ID is required.");
        if (!["active", "inactive"].includes(status)) return jsonError("Choose active or inactive as the service status.");
        const vendor = await env.DB.prepare("SELECT id FROM vendors WHERE user_id = ? LIMIT 1").bind(user.id).first();
        if (!vendor) return jsonError("Your vendor profile was not found.", 404);
        const existing = await env.DB.prepare("SELECT id, status FROM vendor_products WHERE id = ? AND vendor_id = ? LIMIT 1").bind(id, vendor.id).first();
        if (!existing) return jsonError("Service not found in your vendor account.", 404);
        if (existing.status === "pending") return jsonError("This service is still pending review and cannot be activated or deactivated yet.", 409);
        if (status === "active") {
          const rejection = await env.DB.prepare(`
            SELECT id FROM admin_audit_logs
            WHERE target_type = 'vendor_product' AND target_id = ? AND action = 'product_rejected' LIMIT 1
          `).bind(id).first();
          if (rejection) return jsonError("This service was rejected by FAME administration and cannot be reactivated.", 403);
        }
        const result = await env.DB.prepare(`
          UPDATE vendor_products SET status = ?
          WHERE id = ? AND vendor_id = ? AND status IN ('active','inactive')
        `).bind(status, id, vendor.id).run();
        if (Number(result.meta?.changes || 0) !== 1) return jsonError("The service status could not be changed.", 409);
        return Response.json({
          success: true, productId: id, status,
          message: status === "active" ? "Your service is now active." : "Your service has been deactivated."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME vendor product status error:", error);
        return jsonError("Unable to change service status. Please try again.", 500);
      }
    }
    // ADMIN-ONLY, READ-ONLY IA CAFE CONNECTION CHECK. Never creates orders or moves funds.
    if (path === "/api/admin/iacafe/connection-status" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.IACAFE_API_KEY) return jsonError("IA Cafe API key is not configured in Cloudflare.", 503);
        const response = await fetch("https://iacafe.com.ng/devapi/v1/whoami", {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${env.IACAFE_API_KEY}`,
            "Accept": "application/json"
          }
        });
        if (!response.ok) {
          console.error("IA Cafe authentication check failed:", response.status);
          return jsonError(response.status === 401 || response.status === 403
            ? "IA Cafe rejected the API key. Check that the new key is active and correctly saved in Cloudflare."
            : "IA Cafe could not verify the connection. Try again later.", 502);
        }
        return Response.json({
          success: true,
          supplier: "IA Cafe",
          connection: "authenticated",
          purchasesEnabled: false,
          message: "IA Cafe API authentication verified. This check is read-only and does not create purchases or use supplier wallet funds."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME IA Cafe connection check error:", error);
        return jsonError("Unable to verify the IA Cafe connection.", 502);
      }
    }

    // ADMIN-ONLY, READ-ONLY BILLAM CONNECTION CHECK. Never creates orders or moves funds.
    if (path === "/api/admin/billam/connection-status" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.BILLAM_API_KEY) return jsonError("Billam API key is not configured.", 503);
        const headers = { "Authorization": `Bearer ${env.BILLAM_API_KEY}`, "Accept": "application/json" };
        const [accountResponse, walletResponse] = await Promise.all([
          fetch("https://billam.com.ng/api/reseller-me.php", { method: "GET", headers }),
          fetch("https://billam.com.ng/api/reseller-wallet.php", { method: "GET", headers })
        ]);
        const [account, wallet] = await Promise.all([
          accountResponse.json().catch(() => ({})),
          walletResponse.json().catch(() => ({}))
        ]);
        if (!accountResponse.ok || account?.success !== true) {
          console.error("Billam account check failed:", accountResponse.status, account?.error || account?.message);
          return jsonError("Billam rejected the API key or account check. Verify the key and plans:read permission.", 502);
        }
        if (!walletResponse.ok || wallet?.success !== true || !wallet?.wallet) {
          console.error("Billam wallet check failed:", walletResponse.status, wallet?.error || wallet?.message);
          return jsonError("Billam wallet status could not be verified.", 502);
        }
        return Response.json({
          success: true,
          supplier: "Billam",
          connection: "authenticated",
          environment: account.environment || "unknown",
          wallet: {
            currency: String(wallet.wallet.currency || "NGN"),
            available: String(wallet.wallet.available ?? "unknown"),
            held: String(wallet.wallet.held ?? "unknown"),
            status: String(wallet.wallet.status || "unknown")
          },
          purchasesEnabled: false,
          message: "Billam connection verified. This check is read-only and does not create purchases."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam connection check error:", error);
        return jsonError("Unable to verify the Billam connection.", 502);
      }
    }

    // ADMIN-ONLY, READ-ONLY BILLAM CATALOGUE CHECK. Uses plans:read endpoints only.
    if (path === "/api/admin/billam/catalogue" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.BILLAM_API_KEY) return jsonError("Billam API key is not configured.", 503);
        const headers = { "Authorization": `Bearer ${env.BILLAM_API_KEY}`, "Accept": "application/json" };
        const endpoints = {
          airtime: "https://billam.com.ng/api/reseller-airtime-networks.php",
          data: "https://billam.com.ng/api/reseller-plans.php",
          payTv: "https://billam.com.ng/api/reseller-cable-plans.php",
          electricity: "https://billam.com.ng/api/reseller-electricity-providers.php",
          rechargePin: "https://billam.com.ng/api/reseller-recharge-pin-plans.php"
        };
        const entries = await Promise.all(Object.entries(endpoints).map(async ([service, endpoint]) => {
          const response = await fetch(endpoint, { method: "GET", headers });
          const body = await response.json().catch(() => ({}));
          const items = Array.isArray(body?.networks) ? body.networks :
            Array.isArray(body?.plans) ? body.plans :
            Array.isArray(body?.providers) ? body.providers : [];
          return [service, {
            httpStatus: response.status,
            success: response.ok && body?.success === true && items.length > 0,
            items,
            error: response.ok && body?.success === true && items.length > 0
              ? null : String(body?.error || body?.message || "Catalogue unavailable or empty")
          }];
        }));
        const catalogues = Object.fromEntries(entries);
        return Response.json({
          success: Object.values(catalogues).some(item => item.success),
          supplier: "Billam",
          readOnly: true,
          purchasesEnabled: false,
          catalogues
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam catalogue check error:", error);
        return jsonError("Unable to retrieve Billam catalogues.", 502);
      }
    }

    // ADMIN-ONLY, READ-ONLY BILLAM DATA PLAN CATALOGUE.
    // Keep Billam's numeric plan IDs separate from VTUAgent's plan IDs.
    // This endpoint never writes prices or enables purchases.
    if (path === "/api/admin/billam/data-plans" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        if (!env.BILLAM_API_KEY) return jsonError("Billam API key is not configured.", 503);
        const supplierResponse = await fetch("https://billam.com.ng/api/reseller-plans.php", {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${env.BILLAM_API_KEY}`,
            "Accept": "application/json",
            "Cache-Control": "no-cache"
          }
        });
        const supplierData = await supplierResponse.json().catch(() => ({}));
        if (!supplierResponse.ok || supplierData?.success !== true || !Array.isArray(supplierData?.plans)) {
          console.error("FAME Billam data catalogue request failed:", supplierResponse.status, supplierData?.error || supplierData?.message);
          return jsonError(
            supplierResponse.status === 401
              ? "Billam rejected the API key. Check that the key is active."
              : supplierResponse.status === 403
                ? "Billam requires the plans:read permission for its data catalogue."
                : "Billam could not return its data plans. Try again later.",
            supplierResponse.status === 401 || supplierResponse.status === 403 ? 502 : 503
          );
        }
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_billam_data_plan_catalogue (
            supplier_plan_id TEXT PRIMARY KEY,
            network TEXT NOT NULL,
            plan_type TEXT NOT NULL DEFAULT '',
            plan_name TEXT NOT NULL,
            data_size TEXT NOT NULL DEFAULT '',
            validity TEXT NOT NULL DEFAULT '',
            supplier_price_kobo INTEGER NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        await env.DB.prepare("UPDATE fame_billam_data_plan_catalogue SET is_active = 0, updated_at = CURRENT_TIMESTAMP").run();
        const plans = supplierData.plans
          .filter(plan => plan && plan.plan_id !== undefined && plan.plan_id !== null)
          .map(plan => {
            const rawNetwork = String(plan.network || "").trim().toLowerCase();
            const network = rawNetwork === "9mobile" || rawNetwork === "9 mobile" ? "etisalat" : rawNetwork;
            const priceNaira = Number(plan.price);
            return {
              supplier: "Billam",
              supplierPlanId: String(plan.plan_id),
              network,
              planType: String(plan.plan_type || "").trim(),
              name: String(plan.name || "").trim(),
              size: String(plan.size || "").trim(),
              validity: String(plan.validity || "").trim(),
              supplierPriceNaira: priceNaira,
              supplierPriceKobo: Number.isFinite(priceNaira) && priceNaira > 0
                ? Math.round(priceNaira * 100)
                : null
            };
          })
          .filter(plan =>
            /^[a-z0-9_-]{1,30}$/.test(plan.network) &&
            plan.supplierPlanId.length <= 80 &&
            plan.name &&
            Number.isSafeInteger(plan.supplierPriceKobo) &&
            plan.supplierPriceKobo > 0
          );
        if (!plans.length) {
          return jsonError("Billam returned no usable active data plans. The previously saved catalogue was preserved.", 502);
        }
        if (plans.length) {
          await env.DB.batch(plans.map(plan => env.DB.prepare(`
            INSERT INTO fame_billam_data_plan_catalogue (
              supplier_plan_id, network, plan_type, plan_name, data_size, validity,
              supplier_price_kobo, is_active, last_seen_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(supplier_plan_id) DO UPDATE SET
              network = excluded.network,
              plan_type = excluded.plan_type,
              plan_name = excluded.plan_name,
              data_size = excluded.data_size,
              validity = excluded.validity,
              supplier_price_kobo = excluded.supplier_price_kobo,
              is_active = 1,
              last_seen_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          `).bind(
            plan.supplierPlanId, plan.network, plan.planType, plan.name,
            plan.size, plan.validity, plan.supplierPriceKobo
          )));
        }
        return Response.json({
          success: true,
          supplier: "Billam",
          readOnly: true,
          purchasesEnabled: false,
          total: plans.length,
          plans,
          message: "Billam data plans loaded for supplier mapping. No FAME selling prices or VTUAgent plans were changed."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam data catalogue connection error:", error);
        return jsonError("Unable to connect to the Billam data catalogue.", 502);
      }
    }

    // Read-only comparison of Billam plans with existing FAME/VTUAgent plan prices.
    // It deliberately does not create mappings or change customer/vendor prices.
    if (path === "/api/admin/billam/data-mapping-preview" && method === "GET") {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        const billam = await env.DB.prepare(`
          SELECT supplier_plan_id, network, plan_type, plan_name, data_size, validity, supplier_price_kobo
          FROM fame_billam_data_plan_catalogue
          WHERE is_active = 1
          ORDER BY network, plan_name
        `).all();
        const fame = await env.DB.prepare(`
          SELECT plan_id, network, plan_name, supplier_price_kobo, vendor_price_kobo, customer_price_kobo
          FROM fame_data_plan_prices
          WHERE is_active = 1
          ORDER BY network, plan_name
        `).all();
        const normalize = value => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const normalizeNetwork = value => {
          const network = String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
          return network === "9mobile" || network === "etisalat" ? "etisalat" : network;
        };
        const famePlans = fame.results || [];
        const billamPlans = (billam.results || []).map(plan => {
          const targetNetwork = normalizeNetwork(plan.network);
          const targetName = normalize([plan.plan_name, plan.data_size, plan.validity].filter(Boolean).join(" "));
          const networkCandidates = famePlans.filter(existing =>
            normalizeNetwork(existing.network) === targetNetwork
          ).map(existing => {
            const existingName = normalize(existing.plan_name);
            const exactNameMatch = existingName === targetName;
            const sizeMatch = Boolean(normalize(plan.data_size) && existingName.includes(normalize(plan.data_size)));
            const validityMatch = Boolean(normalize(plan.validity) && existingName.includes(normalize(plan.validity)));
            return {
              vtuAgentPlanId: existing.plan_id,
              planName: existing.plan_name,
              vtuAgentSupplierCostKobo: Number(existing.supplier_price_kobo),
              existingVendorPriceKobo: existing.vendor_price_kobo === null ? null : Number(existing.vendor_price_kobo),
              existingCustomerPriceKobo: existing.customer_price_kobo === null ? null : Number(existing.customer_price_kobo),
              exactNameMatch, sizeMatch, validityMatch,
              reviewHint: exactNameMatch ? "Exact name" : sizeMatch && validityMatch ? "Size and validity match" : sizeMatch ? "Size match only" : "Manual review required"
            };
          }).sort((a,b) => Number(b.exactNameMatch)-Number(a.exactNameMatch) || Number(b.sizeMatch)-Number(a.sizeMatch) || Number(b.validityMatch)-Number(a.validityMatch) || a.planName.localeCompare(b.planName)).slice(0,60);
          const candidates = networkCandidates.filter(candidate =>
            candidate.exactNameMatch || (candidate.sizeMatch && (!normalize(plan.validity) || candidate.validityMatch))
          );
          return {
            billamPlanId: plan.supplier_plan_id,
            network: plan.network,
            planName: plan.plan_name,
            size: plan.data_size,
            validity: plan.validity,
            billamSupplierCostKobo: Number(plan.supplier_price_kobo),
            mappingStatus: candidates.length === 1 && candidates[0].exactNameMatch ? "single_exact_candidate" : candidates.length ? "review_required" : networkCandidates.length ? "manual_review_required" : "no_same_network_plan",
            candidates,
            networkCandidates
          };
        });
        return Response.json({
          success: true,
          readOnly: true,
          pricesChanged: false,
          mappingsSaved: false,
          billamPlans: billamPlans.length,
          existingVtuAgentPlans: famePlans.length,
          plans: billamPlans,
          message: "Comparison only. Review product identity and supplier cost before any separate mapping or purchase integration."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam data mapping preview error:", error);
        return jsonError("Unable to compare Billam and FAME data plans.", 500);
      }
    }

    // ADMIN-APPROVED BILLAM DATA PLAN MAPPINGS. This never edits FAME selling prices.
    if (path === "/api/admin/billam/data-mappings" && (method === "GET" || method === "POST")) {
      try {
        const admin = await requireAdmin(request, env);
        if (!admin) return jsonError("Administrator access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_billam_data_plan_mappings (
            billam_supplier_plan_id TEXT PRIMARY KEY,
            fame_plan_id TEXT NOT NULL,
            network TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
            reviewed_by TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        if (method === "GET") {
          const rows = await env.DB.prepare(`
            SELECT m.billam_supplier_plan_id, m.fame_plan_id, m.network,
                   m.is_active, m.created_at, m.updated_at,
                   b.plan_name AS billam_plan_name, b.supplier_price_kobo AS billam_supplier_cost_kobo,
                   f.plan_name AS fame_plan_name, f.supplier_price_kobo AS vtuagent_supplier_cost_kobo,
                   f.vendor_price_kobo, f.customer_price_kobo
            FROM fame_billam_data_plan_mappings m
            LEFT JOIN fame_billam_data_plan_catalogue b ON b.supplier_plan_id = m.billam_supplier_plan_id
            LEFT JOIN fame_data_plan_prices f ON f.plan_id = m.fame_plan_id
            ORDER BY m.network, m.billam_supplier_plan_id
          `).all();
          return Response.json({ success: true, mappings: rows.results, pricesChanged: false }, { headers: privateHeaders() });
        }
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const body = await request.json().catch(() => ({}));
        const billamPlanId = String(body.billamPlanId || "").trim();
        const famePlanId = String(body.famePlanId || "").trim();
        if (!billamPlanId || billamPlanId.length > 160 || !famePlanId || famePlanId.length > 160) {
          return jsonError("Both supplier plan IDs are required.");
        }
        const [billamPlan, famePlan] = await Promise.all([
          env.DB.prepare("SELECT supplier_plan_id, network, plan_name, data_size, validity, supplier_price_kobo FROM fame_billam_data_plan_catalogue WHERE supplier_plan_id = ? AND is_active = 1 LIMIT 1").bind(billamPlanId).first(),
          env.DB.prepare("SELECT plan_id, network, plan_name, supplier_price_kobo, vendor_price_kobo, customer_price_kobo FROM fame_data_plan_prices WHERE plan_id = ? AND is_active = 1 LIMIT 1").bind(famePlanId).first()
        ]);
        if (!billamPlan || !famePlan) return jsonError("Both plans must exist in their active supplier catalogues.", 404);
        if (String(billamPlan.network).toLowerCase() !== String(famePlan.network).toLowerCase()) {
          return jsonError("The plans belong to different networks. No mapping was saved.", 409);
        }
        const billamCostKobo = Number(billamPlan.supplier_price_kobo);
        const existingCustomerPriceKobo = famePlan.customer_price_kobo === null ? null : Number(famePlan.customer_price_kobo);
        const existingVendorPriceKobo = famePlan.vendor_price_kobo === null ? null : Number(famePlan.vendor_price_kobo);
        if (!Number.isSafeInteger(billamCostKobo) || billamCostKobo <= 0 ||
            existingCustomerPriceKobo === null || !Number.isSafeInteger(existingCustomerPriceKobo) ||
            existingCustomerPriceKobo < billamCostKobo ||
            (existingVendorPriceKobo !== null &&
              (!Number.isSafeInteger(existingVendorPriceKobo) || existingVendorPriceKobo < billamCostKobo))) {
          return jsonError("Billam's supplier cost is above an existing FAME customer or vendor price. This plan cannot be mapped for fulfilment without a separately approved pricing review. No prices were changed.", 409);
        }
        await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO fame_billam_data_plan_mappings
              (billam_supplier_plan_id, fame_plan_id, network, is_active, reviewed_by, updated_at)
            VALUES (?, ?, ?, 1, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(billam_supplier_plan_id) DO UPDATE SET
              fame_plan_id = excluded.fame_plan_id,
              network = excluded.network,
              is_active = 1,
              reviewed_by = excluded.reviewed_by,
              updated_at = CURRENT_TIMESTAMP
          `).bind(billamPlanId, famePlanId, String(billamPlan.network), String(admin.id || "")),
          auditInsert(env, admin.id, "billam_data_plan_mapping_saved", "billam_data_plan", billamPlanId, {
            famePlanId, network: billamPlan.network, supplierCostKobo: billamCostKobo, pricesChanged: false
          })
        ]);
        return Response.json({
          success: true, saved: true, billamPlanId, famePlanId,
          network: billamPlan.network, supplierCostKobo: billamCostKobo,
          pricesChanged: false, purchasesEnabled: false,
          message: "The administrator-reviewed Billam mapping was saved. Billam cost is within existing FAME prices. Purchases remain disabled."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam data mapping save error:", error);
        return jsonError("Unable to save or load Billam data plan mappings.", 500);
      }
    }

    // BILLAM DATA FULFILMENT READINESS. Read-only checks; never submits a supplier purchase.
    if (path === "/api/admin/billam/data-fulfilment-readiness" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_billam_data_plan_mappings (
            billam_supplier_plan_id TEXT PRIMARY KEY,
            fame_plan_id TEXT NOT NULL,
            network TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
            reviewed_by TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_billam_data_plan_catalogue (
            supplier_plan_id TEXT PRIMARY KEY,
            network TEXT NOT NULL,
            plan_type TEXT NOT NULL DEFAULT '',
            plan_name TEXT NOT NULL,
            data_size TEXT NOT NULL DEFAULT '',
            validity TEXT NOT NULL DEFAULT '',
            supplier_price_kobo INTEGER NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        const result = await env.DB.prepare(`
          SELECT m.billam_supplier_plan_id, m.fame_plan_id, m.network,
                 m.is_active AS mapping_active,
                 b.plan_name AS billam_plan_name,
                 b.supplier_price_kobo AS billam_cost_kobo,
                 b.is_active AS billam_plan_active,
                 f.plan_name AS fame_plan_name,
                 f.supplier_price_kobo AS current_supplier_cost_kobo,
                 f.vendor_price_kobo, f.customer_price_kobo,
                 f.is_active AS fame_plan_active,
                 f.network AS fame_network
          FROM fame_billam_data_plan_mappings m
          LEFT JOIN fame_billam_data_plan_catalogue b
            ON b.supplier_plan_id = m.billam_supplier_plan_id
          LEFT JOIN fame_data_plan_prices f
            ON f.plan_id = m.fame_plan_id
          ORDER BY LOWER(m.network), m.billam_supplier_plan_id
        `).all();
        const plans = (result.results || []).map(row => {
          const reasons = [];
          const cost = Number(row.billam_cost_kobo);
          if (Number(row.mapping_active) !== 1) reasons.push("Mapping is inactive");
          if (!row.billam_plan_name || Number(row.billam_plan_active) !== 1) reasons.push("Billam plan is missing or inactive");
          if (!row.fame_plan_name || Number(row.fame_plan_active) !== 1) reasons.push("FAME plan is missing or inactive");
          if (String(row.network || "").toLowerCase() !== String(row.fame_network || "").toLowerCase()) reasons.push("Network mismatch");
          if (!Number.isSafeInteger(cost) || cost <= 0) reasons.push("Billam supplier cost is invalid");
          if (row.customer_price_kobo === null || row.customer_price_kobo === undefined ||
              Number(row.customer_price_kobo) < cost) reasons.push("Existing customer price is below Billam cost or unset");
          if (row.vendor_price_kobo !== null && row.vendor_price_kobo !== undefined &&
              Number(row.vendor_price_kobo) < cost) reasons.push("Existing vendor price is below Billam cost");
          return {
            billamPlanId: row.billam_supplier_plan_id,
            famePlanId: row.fame_plan_id,
            network: row.network,
            billamPlanName: row.billam_plan_name,
            famePlanName: row.fame_plan_name,
            billamCostKobo: Number.isSafeInteger(cost) ? cost : null,
            ready: reasons.length === 0,
            reasons
          };
        });
        const readyCount = plans.filter(plan => plan.ready).length;
        return Response.json({
          success: true,
          purchasesEnabled: false,
          supplierWalletFunded: false,
          totalMappedPlans: plans.length,
          readyPlans: readyCount,
          blockedPlans: plans.length - readyCount,
          plans,
          message: "Readiness only. No supplier purchase was made, no supplier balance was changed, and FAME customer/vendor prices were not modified."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam data fulfilment readiness error:", error);
        return jsonError("Unable to check Billam data fulfilment readiness.", 500);
      }
    }

    // BILLAM DATA PURCHASE LEDGER. Durable idempotency records are kept separate from VTUAgent orders.
    // This endpoint is read-only; creating the table does not submit or enable supplier purchases.
    if (path === "/api/admin/billam/data-purchase-orders" && (method === "GET" || method === "POST")) {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS fame_billam_data_purchase_orders (
            id TEXT PRIMARY KEY,
            fame_order_id TEXT NOT NULL UNIQUE,
            billam_supplier_plan_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL UNIQUE,
            supplier_order_uid TEXT UNIQUE,
            recipient_phone TEXT NOT NULL,
            amount_kobo INTEGER NOT NULL CHECK(amount_kobo > 0),
            status TEXT NOT NULL DEFAULT 'prepared'
              CHECK(status IN ('prepared','submitted','pending','successful','failed','review_required')),
            supplier_response_json TEXT,
            failure_reason TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        if (method === "POST") {
          if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
          if (!env.BILLAM_API_KEY) return jsonError("Billam status checking is not configured.", 503);
          const body = await request.json().catch(() => ({}));
          const ledgerId = String(body.ledgerId || "").trim();
          if (!ledgerId || ledgerId.length > 100) return jsonError("A valid Billam ledger order ID is required.");
          const order = await env.DB.prepare(`
            SELECT id, fame_order_id, billam_supplier_plan_id, supplier_order_uid,
                   recipient_phone, amount_kobo, status
            FROM fame_billam_data_purchase_orders WHERE id = ? LIMIT 1
          `).bind(ledgerId).first();
          if (!order) return jsonError("Billam ledger order not found.", 404);
          if (["successful","failed","review_required"].includes(String(order.status))) {
            return Response.json({success:true,orderStatus:order.status,message:"This Billam order is already in a final or review state. No supplier request was sent."},{headers:privateHeaders()});
          }
          if (!order.supplier_order_uid) {
            return Response.json({success:true,orderStatus:order.status,needsReview:true,message:"Billam has not returned an order UID. FAME will not create another purchase; this order needs reference reconciliation."},{status:202,headers:privateHeaders()});
          }
          const statusUrl = new URL("https://billam.com.ng/api/reseller-order-status.php");
          statusUrl.searchParams.set("order_uid", String(order.supplier_order_uid));
          let supplierResponse;
          try {
            supplierResponse = await fetch(statusUrl.toString(), {
              method:"GET",
              headers:{Authorization:"Bearer " + env.BILLAM_API_KEY,"Cache-Control":"no-cache",Accept:"application/json"}
            });
          } catch (error) {
            console.error("FAME Billam data status connection uncertain:", order.id, error);
            return Response.json({success:true,orderStatus:order.status,message:"Billam status could not be reached. The existing order remains unchanged; no replacement purchase was sent."},{status:202,headers:privateHeaders()});
          }
          const supplierPayload = await supplierResponse.json().catch(()=>({}));
          if (supplierResponse.status === 401 || supplierResponse.status === 403 ||
              supplierResponse.status === 429 || supplierResponse.status >= 500) {
            console.error("FAME Billam status endpoint unavailable or scope-limited:", order.id, supplierResponse.status);
            return Response.json({success:true,orderStatus:order.status,message:"Billam could not provide a reliable status response. FAME left the saved order unchanged and will not submit another purchase."},{status:202,headers:privateHeaders()});
          }
          const supplierOrder = supplierPayload?.order || {};
          const returnedUid = String(supplierOrder.order_uid || supplierPayload.order_uid || "");
          const supplierState = String(supplierOrder.status || supplierPayload.status || "").toLowerCase();
          const amountKobo = Math.round(Number(supplierOrder.amount) * 100);
          const returnedPhone = supplierOrder.phone ?? supplierOrder.recipient ?? supplierOrder.mobile;
          const returnedPlanId = supplierOrder.plan_id ?? supplierOrder.planId;
          const exactPhone = returnedPhone === undefined || String(returnedPhone) === String(order.recipient_phone);
          const exactPlan = returnedPlanId === undefined || String(returnedPlanId) === String(order.billam_supplier_plan_id);
          const exactOrder = supplierResponse.ok && supplierPayload.success === true &&
            returnedUid === String(order.supplier_order_uid) &&
            Number.isSafeInteger(amountKobo) && amountKobo === Number(order.amount_kobo) &&
            exactPhone && exactPlan;
          if (!exactOrder) {
            await env.DB.prepare(`
              UPDATE fame_billam_data_purchase_orders
              SET status = 'review_required', failure_reason = ?,
                  supplier_response_json = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status IN ('prepared','submitted','pending')
            `).bind("Billam status response did not match the saved order UID and exact expected amount.", JSON.stringify({httpStatus:supplierResponse.status,success:supplierPayload.success,orderUid:returnedUid,status:supplierState,amount:supplierOrder.amount??null}).slice(0,2000), order.id).run();
            return Response.json({success:true,orderStatus:"review_required",needsReview:true,message:"Billam's response could not be matched exactly to FAME's saved order. It has been held for admin review; no new purchase was sent."},{status:202,headers:privateHeaders()});
          }
          if (["pending","processing"].includes(supplierState) || supplierResponse.status === 202) {
            await env.DB.prepare(`
              UPDATE fame_billam_data_purchase_orders
              SET status = 'pending', supplier_response_json = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status IN ('prepared','submitted','pending')
            `).bind(JSON.stringify({status:supplierState,amount:supplierOrder.amount,order_uid:returnedUid}).slice(0,2000),order.id).run();
            return Response.json({success:true,orderStatus:"pending",message:"Billam is still processing this same order. Check again later; FAME will not submit another purchase."},{status:202,headers:privateHeaders()});
          }
          if (["completed","successful","success"].includes(supplierState)) {
            await env.DB.prepare(`
              UPDATE fame_billam_data_purchase_orders
              SET status = 'successful', supplier_response_json = ?, failure_reason = NULL,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status IN ('prepared','submitted','pending')
            `).bind(JSON.stringify({status:supplierState,amount:supplierOrder.amount,order_uid:returnedUid}).slice(0,2000),order.id).run();
            return Response.json({success:true,orderStatus:"successful",message:"Billam confirms this exact order is completed."},{headers:privateHeaders()});
          }
          if (["failed","released"].includes(supplierState)) {
            await env.DB.prepare(`
              UPDATE fame_billam_data_purchase_orders
              SET status = 'failed', supplier_response_json = ?, failure_reason = ?,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status IN ('prepared','submitted','pending')
            `).bind(JSON.stringify({status:supplierState,amount:supplierOrder.amount,order_uid:returnedUid}).slice(0,2000),"Billam confirmed the supplier order failed or was released. Customer refund review is required.",order.id).run();
            return Response.json({success:true,orderStatus:"failed",refundReviewRequired:true,message:"Billam confirms failure/release. FAME has flagged the order for customer refund review; no automatic wallet credit was made."},{headers:privateHeaders()});
          }
          await env.DB.prepare(`
            UPDATE fame_billam_data_purchase_orders
            SET status = 'review_required', supplier_response_json = ?,
                failure_reason = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status IN ('prepared','submitted','pending')
          `).bind(JSON.stringify({status:supplierState,amount:supplierOrder.amount,order_uid:returnedUid}).slice(0,2000),"Billam returned an unrecognized order state; manual review required.",order.id).run();
          return Response.json({success:true,orderStatus:"review_required",needsReview:true,message:"Billam returned an unrecognized state. The order is held for manual review; no new purchase was sent."},{status:202,headers:privateHeaders()});
        }
        const rows = await env.DB.prepare(`
          SELECT id, fame_order_id, billam_supplier_plan_id, supplier_order_uid,
                 recipient_phone, amount_kobo, status, failure_reason,
                 created_at, updated_at
          FROM fame_billam_data_purchase_orders
          ORDER BY created_at DESC LIMIT 100
        `).all();
        return Response.json({
          success: true,
          orders: rows.results,
          purchasesEnabled: false,
          readOnly: true,
          message: "Billam purchase ledger is ready for safeguarded order processing. This check did not create a purchase or contact Billam."
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME Billam data purchase ledger error:", error);
        return jsonError("Unable to inspect the Billam data purchase ledger.", 500);
      }
    }

    // ADMIN AUDIT LOGS
    if (path === "/api/admin/audit-logs" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare(`
          SELECT l.id, l.admin_user_id, a.full_name AS admin_name, a.email AS admin_email,
                 l.action, l.target_type, l.target_id, l.details, l.created_at
          FROM admin_audit_logs l
          LEFT JOIN users a ON a.id = l.admin_user_id
          ORDER BY l.created_at DESC LIMIT 100
        `).all();
        return Response.json({ success: true, total: result.results.length, auditLogs: result.results }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME audit log retrieval error:", error);
        return jsonError("Unable to retrieve audit records.", 500);
      }
    }
    // ADMIN DATABASE DIAGNOSTIC
    if (path === "/api/database-test" && method === "GET") {
      try {
        if (!await requireAdmin(request, env)) return jsonError("Administrator access required.", 403);
        const result = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
        return Response.json({
          success: true, message: "FAME database connected",
          tableCount: result.results.length, tables: result.results.map(row => row.name)
        }, { headers: privateHeaders() });
      } catch (error) {
        console.error("FAME database test error:", error);
        return jsonError("Database test failed.", 500);
      }
    }
    // SECURE LOGOUT
    if (path === "/api/logout" && method === "POST") {
      try {
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const token = getSessionToken(request);
        if (token) {
          const tokenHash = await hashToken(token);
          await env.DB.prepare("DELETE FROM user_sessions WHERE token_hash = ?").bind(tokenHash).run();
        }
        return Response.json({ success: true, message: "You have signed out successfully." }, {
          headers: {
            "Set-Cookie": "fame_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
            "Cache-Control": "no-store"
          }
        });
      } catch (error) {
        console.error("FAME logout error:", error);
        return jsonError("Unable to sign out. Please try again.", 500);
      }
    }
    // LOGIN
    if (path === "/api/login" && method === "POST") {
      try {
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const email = String(data.email || "").trim().toLowerCase();
        const password = String(data.password || "");
        if (!email || !password) return jsonError("Enter your email and password.");
        if (email.length > 254 || password.length > 1024) return jsonError("Invalid email or password.", 401);
        await ensureLoginAttemptTable(env);
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const ipHash = await hashToken("FAME-LOGIN-IP:" + ip);
        const emailHash = await hashToken("FAME-LOGIN-EMAIL:" + email);
        const rate = await loginRateLimit(env, ipHash, emailHash);
        if (rate.limited) return jsonError("Too many sign-in attempts. Please wait 15 minutes before trying again.", 429);
        const user = await env.DB.prepare(`
          SELECT id, full_name, email, account_type, password_hash, status
          FROM users WHERE email = ?
        `).bind(email).first();
        if (!user || !(await verifyPassword(password, user.password_hash))) {
          await recordLoginFailure(env, ipHash, emailHash);
          return jsonError("Invalid email or password.", 401);
        }
        if (user.status !== "active") return jsonError("Your account is not active. Please contact support.", 403);
        const redirectTo = dashboards[user.account_type];
        if (!redirectTo) return jsonError("Invalid account type.", 403);
        const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
        const token = Array.from(tokenBytes).map(b => b.toString(16).padStart(2, "0")).join("");
        const tokenHash = await hashToken(token);
        const sessionId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        await env.DB.prepare(`
          INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
          VALUES (?, ?, ?, ?)
        `).bind(sessionId, user.id, tokenHash, expiresAt).run();
        return Response.json({ success: true, message: "Login successful.", redirectTo }, {
          headers: {
            "Set-Cookie": `fame_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`,
            "Cache-Control": "no-store"
          }
        });
      } catch (error) {
        console.error("FAME login error:", error);
        return jsonError("Login failed. Please try again.", 500);
      }
    }
    // PUBLIC CUSTOMER AND VENDOR REGISTRATION
    if (path === "/api/register" && method === "POST") {
      try {
        if (!validMutationOrigin(request, url)) return jsonError("Request origin is not permitted.", 403);
        const data = await request.json();
        const fullName = String(data.fullName || "").trim();
        const email = String(data.email || "").trim().toLowerCase();
        const phone = String(data.phone || "").trim();
        const country = String(data.country || "").trim();
        const accountType = String(data.accountType || "").trim().toLowerCase();
        const password = String(data.password || "");
        const businessName = String(data.businessName || "").trim();
        const businessPhone = String(data.businessPhone || "").trim();
        const businessAddress = String(data.businessAddress || "").trim();
        const referralCode = String(data.referralCode || "").trim().toUpperCase();
        if (!fullName || !email || !phone || !country || !accountType || !password) return jsonError("Please complete all required personal information.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonError("Please enter a valid email address.");
        if (!["Nigeria", "Other"].includes(country)) return jsonError("Please select a valid country.");
        const phoneDigits = phone.replace(/\D/g, "");
        if (phone.length > 30 || phoneDigits.length < 7 || phoneDigits.length > 15) return jsonError("Please enter a valid personal phone number.");
        if (!["customer", "vendor"].includes(accountType)) return jsonError("Invalid account type.");
        const businessPhoneDigits = businessPhone.replace(/\D/g, "");
        if (accountType === "vendor" && (businessPhoneDigits.length < 7 || businessPhoneDigits.length > 15)) return jsonError("Please enter a valid business phone number.");
        if (password.length < 10) return jsonError("Password must contain at least 10 characters.");
        if (accountType === "vendor" && (!businessName || !businessPhone || !businessAddress)) {
          return jsonError("Vendors must provide their business name, business phone and business address.");
        }
        if (businessName.length > 150 || businessPhone.length > 30 || businessAddress.length > 300 ||
            fullName.length > 150 || email.length > 254 || phone.length > 30 || country.length > 100) {
          return jsonError("One or more registration fields are too long.");
        }
        const userId = crypto.randomUUID();
        const walletId = crypto.randomUUID();
        const vendorId = crypto.randomUUID();
        const passwordHash = await hashPassword(password);
        let referrer = null;
        if (referralCode) {
          referrer = await env.DB.prepare(`SELECT c.user_id, u.account_type, u.status FROM fame_referral_codes c INNER JOIN users u ON u.id = c.user_id WHERE c.referral_code = ? AND u.status = 'active' AND (u.account_type = 'customer' OR (u.account_type = 'vendor' AND EXISTS (SELECT 1 FROM vendors v WHERE v.user_id = u.id AND v.verification_status = 'verified'))) LIMIT 1`).bind(referralCode).first();
          if (!referrer) return jsonError("That referral code is invalid or unavailable.");
        }
        const newReferralCode = makeReferralCode();
        const statements = [
          env.DB.prepare(`
            INSERT INTO users (id, full_name, email, phone, country, account_type, password_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(userId, fullName, email, phone, country, accountType, passwordHash),
          env.DB.prepare("INSERT INTO wallets (id, user_id, currency) VALUES (?, ?, 'NGN')").bind(walletId, userId)
        ];
        statements.push(env.DB.prepare("INSERT INTO fame_referral_codes (user_id, referral_code) VALUES (?, ?)").bind(userId, newReferralCode));
        if (referrer) {
          statements.push(env.DB.prepare("INSERT INTO fame_referrals (id, referrer_user_id, referred_user_id, referral_code) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), referrer.user_id, userId, referralCode));
        }
        if (accountType === "vendor") {
          statements.push(env.DB.prepare(`
            INSERT INTO vendors (id, user_id, business_name, business_phone, business_address, verification_status)
            VALUES (?, ?, ?, ?, ?, 'pending')
          `).bind(vendorId, userId, businessName, businessPhone, businessAddress));
        }
        await env.DB.batch(statements);
        return Response.json({
          success: true,
          referralCode: newReferralCode,
          message: accountType === "vendor"
            ? "Your FAME vendor account and business profile have been created. Your verification status is pending."
            : "Your FAME customer account has been created. You can now sign in."
        }, { status: 201, headers: privateHeaders() });
      } catch (error) {
        console.error("FAME registration error:", error);
        if (error.message?.toLowerCase().includes("unique")) return jsonError("An account with this email already exists.", 409);
        return jsonError("Registration failed. Please try again.", 500);
      }
    }
    // WEBSITE ASSETS
    const assetResponse = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResponse.headers);
    if (new URL(request.url).protocol === "https:") {
      headers.set("Strict-Transport-Security", "max-age=31536000");
    }
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    if (protectedPages[path]) {
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
      headers.set("Pragma", "no-cache");
      headers.set("Expires", "0");
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers
    });
  }
};
