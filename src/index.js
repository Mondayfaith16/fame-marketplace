
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const hash = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: 100000,
    hash: "SHA-256"
  }, key, 256);

  const toHex = bytes =>
    Array.from(bytes)
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");

  return `pbkdf2$100000$${toHex(salt)}$${toHex(new Uint8Array(hash))}`;
}

async function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string") return false;

  const parts = storedHash.split("$");

  if (
    parts.length !== 4 ||
    parts[0] !== "pbkdf2" ||
    Number(parts[1]) !== 100000 ||
    !/^[a-f0-9]{32}$/i.test(parts[2]) ||
    !/^[a-f0-9]{64}$/i.test(parts[3])
  ) return false;

  const salt = new Uint8Array(
    parts[2].match(/.{2}/g).map(byte => parseInt(byte, 16))
  );

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const hash = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: 100000,
    hash: "SHA-256"
  }, key, 256);

  const actual = Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  return actual === parts[3];
}

async function hashToken(token) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token)
  );

  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;

  const first = new TextEncoder().encode(a);
  const second = new TextEncoder().encode(b);

  if (first.length !== second.length) return false;

  let difference = 0;

  for (let i = 0; i < first.length; i++) {
    difference |= first[i] ^ second[i];
  }

  return difference === 0;
}

function getSessionToken(request) {
  const cookieHeader = request.headers.get("Cookie") || "";

  const sessionCookie = cookieHeader
    .split(";")
    .map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith("fame_session="));

  if (!sessionCookie) return null;

  const token = sessionCookie.substring("fame_session=".length);

  return /^[a-f0-9]{64}$/i.test(token) ? token : null;
}

async function getSessionUser(request, env) {
  const token = getSessionToken(request);

  if (!token) return null;

  const tokenHash = await hashToken(token);
  const now = new Date().toISOString();

  const user = await env.DB.prepare(`
    SELECT
      users.id,
      users.full_name,
      users.email,
      users.account_type,
      users.status
    FROM user_sessions
    INNER JOIN users ON users.id = user_sessions.user_id
    WHERE user_sessions.token_hash = ?
      AND user_sessions.expires_at > ?
    LIMIT 1
  `).bind(tokenHash, now).first();

  if (!user || user.status !== "active") return null;

  return user;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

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

    // PROTECT DASHBOARD PAGES
    const requiredRole = protectedPages[url.pathname];

    if (requiredRole && ["GET", "HEAD"].includes(request.method)) {
      try {
        const user = await getSessionUser(request, env);

        if (!user) {
          return Response.redirect(
            new URL("/login.html", url.origin).toString(),
            302
          );
        }

        if (user.account_type !== requiredRole) {
          const destination = dashboards[user.account_type];

          if (!destination) {
            return new Response("Access denied.", { status: 403 });
          }

          return Response.redirect(
            new URL(destination, url.origin).toString(),
            302
          );
        }
      } catch (error) {
        console.error("FAME dashboard security error:", error);

        return new Response(
          "Unable to verify your session. Please try again.",
          { status: 503 }
        );
      }
    }

    // BACKEND HEALTH CHECK
    if (url.pathname === "/api/health" && request.method === "GET") {
      return Response.json({
        success: true,
        message: "FAME backend is running"
      });
    }

    // ONE-TIME PLATFORM OWNER SETUP
    if (
      url.pathname === "/api/admin/setup" &&
      request.method === "POST"
    ) {
      try {
        if (!env.FAME_ADMIN_SETUP_SECRET) {
          return Response.json({
            success: false,
            message: "Administrator setup is not configured."
          }, { status: 503 });
        }

        const data = await request.json();
        const suppliedSecret = String(data.setupSecret || "");

        if (!constantTimeEqual(
          suppliedSecret,
          env.FAME_ADMIN_SETUP_SECRET
        )) {
          return Response.json({
            success: false,
            message: "Administrator setup authorization failed."
          }, { status: 403 });
        }

        const fullName = String(data.fullName || "").trim();
        const email = String(data.email || "").trim().toLowerCase();
        const phone = String(data.phone || "").trim();
        const country = String(data.country || "").trim();
        const password = String(data.password || "");

        if (!fullName || !email || !phone || !country || !password) {
          return Response.json({
            success: false,
            message: "Please complete all required fields."
          }, { status: 400 });
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return Response.json({
            success: false,
            message: "Please enter a valid email address."
          }, { status: 400 });
        }

        if (password.length < 10) {
          return Response.json({
            success: false,
            message: "Password must contain at least 10 characters."
          }, { status: 400 });
        }

        const adminCount = await env.DB.prepare(
          "SELECT COUNT(*) AS total FROM users WHERE account_type = 'admin'"
        ).first();

        if (Number(adminCount.total) > 0) {
          return Response.json({
            success: false,
            message: "Platform Owner setup has already been completed."
          }, { status: 409 });
        }

        const existingUser = await env.DB.prepare(
          "SELECT id FROM users WHERE email = ?"
        ).bind(email).first();

        if (existingUser) {
          return Response.json({
            success: false,
            message: "An account with this email already exists."
          }, { status: 409 });
        }

        const userId = crypto.randomUUID();
        const walletId = crypto.randomUUID();
        const passwordHash = await hashPassword(password);

        const results = await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO users
            (id, full_name, email, phone, country, account_type, password_hash)
            SELECT ?, ?, ?, ?, ?, 'admin', ?
            WHERE NOT EXISTS (
              SELECT 1 FROM users WHERE account_type = 'admin'
            )
          `).bind(
            userId, fullName, email, phone, country, passwordHash
          ),

          env.DB.prepare(`
            INSERT INTO wallets (id, user_id, currency)
            SELECT ?, ?, 'NGN'
            WHERE EXISTS (
              SELECT 1 FROM users
              WHERE id = ? AND account_type = 'admin'
            )
            AND NOT EXISTS (
              SELECT 1 FROM wallets
              WHERE user_id = ? AND currency = 'NGN'
            )
          `).bind(userId, userId, userId, userId)
        ]);

        if (Number(results[0]?.meta?.changes || 0) !== 1) {
          return Response.json({
            success: false,
            message: "Platform Owner setup has already been completed."
          }, { status: 409 });
        }

        return Response.json({
          success: true,
          message: "Your FAME Platform Owner account has been created. You can now sign in."
        }, {
          status: 201,
          headers: { "Cache-Control": "no-store" }
        });

      } catch (error) {
        console.error("FAME administrator setup error:", error);

        if (error.message?.toLowerCase().includes("unique")) {
          return Response.json({
            success: false,
            message: "An account with this email already exists."
          }, { status: 409 });
        }

        return Response.json({
          success: false,
          message: "Administrator setup failed. Please try again."
        }, { status: 500 });
      }
    }

    // ADMIN-ONLY LIVE DASHBOARD STATISTICS
    if (
      url.pathname === "/api/admin/stats" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return Response.json({
            success: false,
            message: "Administrator access required."
          }, {
            status: 403,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const [
          customerResult,
          vendorResult,
          transactionResult,
          successfulTransactionResult,
          commissionResult
        ] = await Promise.all([
          env.DB.prepare(`
            SELECT COUNT(*) AS total
            FROM users WHERE account_type = 'customer'
          `).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total
            FROM users WHERE account_type = 'vendor'
          `).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total FROM service_transactions
          `).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total
            FROM service_transactions
            WHERE LOWER(TRIM(status)) IN (
              'successful', 'success', 'completed'
            )
          `).first(),

          env.DB.prepare(`
            SELECT COALESCE(SUM(commission_amount_kobo), 0) AS total
            FROM vendor_commissions
            WHERE LOWER(TRIM(status)) IN (
              'successful', 'success', 'completed'
            )
          `).first()
        ]);

        return Response.json({
          success: true,
          customers: Number(customerResult?.total || 0),
          vendors: Number(vendorResult?.total || 0),
          transactions: Number(transactionResult?.total || 0),
          successfulTransactions: Number(
            successfulTransactionResult?.total || 0
          ),
          platformRevenueNaira:
            Number(commissionResult?.total || 0) / 100
        }, {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
            "Expires": "0"
          }
        });

      } catch (error) {
        console.error("FAME admin statistics error:", error);

        return Response.json({
          success: false,
          message: "Unable to load platform statistics."
        }, {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // ADMIN-ONLY CUSTOMER MANAGEMENT API
    if (
      url.pathname === "/api/admin/customers" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return Response.json({
            success: false,
            message: "Administrator access required."
          }, {
            status: 403,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const result = await env.DB.prepare(`
          SELECT id, full_name, email, phone, country, status, created_at
          FROM users
          WHERE account_type = 'customer'
          ORDER BY created_at DESC
          LIMIT 100
        `).all();

        return Response.json({
          success: true,
          total: result.results.length,
          customers: result.results
        }, {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
            "Expires": "0"
          }
        });

      } catch (error) {
        console.error("FAME customer management error:", error);

        return Response.json({
          success: false,
          message: "Unable to retrieve customer accounts."
        }, {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // ADMIN-ONLY VENDOR MANAGEMENT API
    if (
      url.pathname === "/api/admin/vendors" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return Response.json({
            success: false,
            message: "Administrator access required."
          }, {
            status: 403,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const result = await env.DB.prepare(`
          SELECT
            users.id,
            users.full_name,
            users.email,
            users.phone,
            users.country,
            users.status,
            users.created_at,
            vendors.business_name,
            vendors.business_phone,
            vendors.business_address,
            vendors.verification_status,
            vendors.commission_rate
          FROM users
          LEFT JOIN vendors ON users.id = vendors.user_id
          WHERE users.account_type = 'vendor'
          ORDER BY users.created_at DESC
          LIMIT 100
        `).all();

        return Response.json({
          success: true,
          total: result.results.length,
          vendors: result.results
        }, {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
            "Expires": "0"
          }
        });

      } catch (error) {
        console.error("FAME vendor management error:", error);

        return Response.json({
          success: false,
          message: "Unable to retrieve vendor accounts."
        }, {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // VENDOR-ONLY BUSINESS PROFILE: RETRIEVE OWN PROFILE
    if (
      url.pathname === "/api/vendor/profile" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return Response.json({
            success: false,
            message: "Vendor access required."
          }, {
            status: 403,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const profile = await env.DB.prepare(`
          SELECT
            business_name,
            business_phone,
            business_address,
            verification_status
          FROM vendors
          WHERE user_id = ?
          LIMIT 1
        `).bind(user.id).first();

        if (!profile) {
          return Response.json({
            success: false,
            message: "Your business profile was not found."
          }, {
            status: 404,
            headers: { "Cache-Control": "no-store" }
          });
        }

        return Response.json({
          success: true,
          profile
        }, {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
            "Expires": "0"
          }
        });

      } catch (error) {
        console.error("FAME vendor profile retrieval error:", error);

        return Response.json({
          success: false,
          message: "Unable to load your business profile."
        }, {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // VENDOR-ONLY BUSINESS PROFILE: UPDATE OWN PROFILE
    if (
      url.pathname === "/api/vendor/profile" &&
      request.method === "PUT"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return Response.json({
            success: false,
            message: "Vendor access required."
          }, {
            status: 403,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const requestOrigin = request.headers.get("Origin");

        if (requestOrigin && requestOrigin !== url.origin) {
          return Response.json({
            success: false,
            message: "Request origin is not permitted."
          }, { status: 403 });
        }

        const data = await request.json();

        const businessName = String(data.businessName || "").trim();
        const businessPhone = String(data.businessPhone || "").trim();
        const businessAddress = String(data.businessAddress || "").trim();

        if (!businessName || !businessPhone || !businessAddress) {
          return Response.json({
            success: false,
            message: "Please complete all business profile fields."
          }, { status: 400 });
        }

        if (
          businessName.length > 150 ||
          businessPhone.length > 30 ||
          businessAddress.length > 300
        ) {
          return Response.json({
            success: false,
            message: "One or more business details are too long."
          }, { status: 400 });
        }

        const result = await env.DB.prepare(`
          UPDATE vendors
          SET
            business_name = ?,
            business_phone = ?,
            business_address = ?
          WHERE user_id = ?
            AND EXISTS (
              SELECT 1
              FROM users
              WHERE users.id = vendors.user_id
                AND users.account_type = 'vendor'
                AND users.status = 'active'
            )
        `).bind(
          businessName,
          businessPhone,
          businessAddress,
          user.id
        ).run();

        if (Number(result.meta?.changes || 0) !== 1) {
          return Response.json({
            success: false,
            message: "Your business profile could not be updated. Please contact support if the problem continues."
          }, {
            status: 404,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const updatedProfile = await env.DB.prepare(`
          SELECT
            business_name,
            business_phone,
            business_address,
            verification_status
          FROM vendors
          WHERE user_id = ?
          LIMIT 1
        `).bind(user.id).first();

        return Response.json({
          success: true,
          message: "Your business profile has been updated successfully.",
          profile: updatedProfile
        }, {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
            "Expires": "0"
          }
        });

      } catch (error) {
        console.error("FAME vendor profile update error:", error);

        return Response.json({
          success: false,
          message: "Unable to update your business profile. Please try again."
        }, {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // ADMIN-ONLY VENDOR APPROVAL, REJECTION AND AUDIT LOGGING
    if (
      url.pathname === "/api/admin/vendor-verification" &&
      request.method === "POST"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return Response.json({
            success: false,
            message: "Administrator access required."
          }, {
            status: 403,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const requestOrigin = request.headers.get("Origin");

        if (requestOrigin && requestOrigin !== url.origin) {
          return Response.json({
            success: false,
            message: "Request origin is not permitted."
          }, { status: 403 });
        }

        const data = await request.json();

        const vendorId = String(data.vendorId || "").trim();
        const decision = String(data.decision || "").trim().toLowerCase();

        if (!vendorId || vendorId.length > 100) {
          return Response.json({
            success: false,
            message: "A valid vendor account ID is required."
          }, { status: 400 });
        }

        if (!["approve", "reject"].includes(decision)) {
          return Response.json({
            success: false,
            message: "Choose approve or reject."
          }, { status: 400 });
        }

        const newStatus = decision === "approve"
          ? "approved"
          : "rejected";

        const vendor = await env.DB.prepare(`
          SELECT
            users.id,
            users.full_name,
            users.email,
            users.account_type,
            vendors.user_id,
            vendors.business_name,
            vendors.verification_status
          FROM users
          INNER JOIN vendors ON users.id = vendors.user_id
          WHERE users.id = ?
            AND users.account_type = 'vendor'
          LIMIT 1
        `).bind(vendorId).first();

        if (!vendor) {
          return Response.json({
            success: false,
            message: "Vendor account or business profile was not found."
          }, { status: 404 });
        }

        if (vendor.verification_status !== "pending") {
          return Response.json({
            success: false,
            message: `This vendor application is already ${vendor.verification_status}.`
          }, { status: 409 });
        }

        const auditId = crypto.randomUUID();

        const auditDetails = JSON.stringify({
          decision,
          previousStatus: "pending",
          newStatus,
          vendorName: vendor.business_name || vendor.full_name,
          vendorEmail: vendor.email
        });

        const results = await env.DB.batch([
          env.DB.prepare(`
            UPDATE vendors
            SET verification_status = ?
            WHERE user_id = ?
              AND verification_status = 'pending'
          `).bind(newStatus, vendorId),

          env.DB.prepare(`
            INSERT INTO admin_audit_logs (
              id,
              admin_user_id,
              action,
              target_type,
              target_id,
              details
            )
            SELECT ?, ?, ?, 'vendor', ?, ?
            WHERE changes() = 1
          `).bind(
            auditId,
            user.id,
            decision === "approve"
              ? "vendor_approved"
              : "vendor_rejected",
            vendorId,
            auditDetails
          )
        ]);

        const updateChanges = Number(
          results[0]?.meta?.changes || 0
        );

        const auditChanges = Number(
          results[1]?.meta?.changes || 0
        );

        if (updateChanges !== 1 || auditChanges !== 1) {
          console.error("FAME vendor decision or audit record was not confirmed.", {
            vendorId,
            adminId: user.id,
            updateChanges,
            auditChanges
          });

          return Response.json({
            success: false,
            message: "The vendor decision and audit record could not both be confirmed. Please refresh and check the records before trying again."
          }, {
            status: 409,
            headers: { "Cache-Control": "no-store" }
          });
        }

        return Response.json({
          success: true,
          vendorId,
          verificationStatus: newStatus,
          auditRecorded: true,
          message: decision === "approve"
            ? "Vendor verification approved and audit record saved successfully."
            : "Vendor application rejected and audit record saved successfully."
        }, {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
            "Expires": "0"
          }
        });

      } catch (error) {
        console.error("FAME vendor verification error:", error);

        return Response.json({
          success: false,
          message: "Unable to update vendor verification. Please try again."
        }, {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // ADMIN-ONLY READ-ONLY AUDIT LOGS
    if (
      url.pathname === "/api/admin/audit-logs" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return Response.json({
            success: false,
            message: "Administrator access required."
          }, {
            status: 403,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const result = await env.DB.prepare(`
          SELECT
            logs.id,
            logs.admin_user_id,
            administrators.full_name AS admin_name,
            administrators.email AS admin_email,
            logs.action,
            logs.target_type,
            logs.target_id,
            logs.details,
            logs.created_at
          FROM admin_audit_logs AS logs
          LEFT JOIN users AS administrators
            ON administrators.id = logs.admin_user_id
          ORDER BY logs.created_at DESC
          LIMIT 100
        `).all();

        return Response.json({
          success: true,
          total: result.results.length,
          auditLogs: result.results
        }, {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
            "Expires": "0"
          }
        });

      } catch (error) {
        console.error("FAME audit log retrieval error:", error);

        return Response.json({
          success: false,
          message: "Unable to retrieve audit records."
        }, {
          status: 500,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // ADMIN-ONLY DATABASE DIAGNOSTIC
    if (
      url.pathname === "/api/database-test" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return Response.json({
            success: false,
            message: "Administrator access required."
          }, { status: 403 });
        }

        const result = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
        ).all();

        return Response.json({
          success: true,
          message: "FAME database connected",
          tableCount: result.results.length,
          tables: result.results.map(row => row.name)
        });

      } catch (error) {
        console.error("FAME database test error:", error);

        return Response.json({
          success: false,
          message: "Database test failed."
        }, { status: 500 });
      }
    }

    // SECURE LOGOUT
    if (
      url.pathname === "/api/logout" &&
      request.method === "POST"
    ) {
      try {
        const token = getSessionToken(request);

        if (token) {
          const tokenHash = await hashToken(token);

          await env.DB.prepare(
            "DELETE FROM user_sessions WHERE token_hash = ?"
          ).bind(tokenHash).run();
        }

        return Response.json({
          success: true,
          message: "You have signed out successfully."
        }, {
          headers: {
            "Set-Cookie":
              "fame_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
            "Cache-Control": "no-store"
          }
        });

      } catch (error) {
        console.error("FAME logout error:", error);

        return Response.json({
          success: false,
          message: "Unable to sign out. Please try again."
        }, { status: 500 });
      }
    }

    // LOGIN
    if (
      url.pathname === "/api/login" &&
      request.method === "POST"
    ) {
      try {
        const data = await request.json();

        const email = String(data.email || "").trim().toLowerCase();
        const password = String(data.password || "");

        if (!email || !password) {
          return Response.json({
            success: false,
            message: "Enter your email and password."
          }, { status: 400 });
        }

        const user = await env.DB.prepare(`
          SELECT id, full_name, email, account_type, password_hash, status
          FROM users WHERE email = ?
        `).bind(email).first();

        if (
          !user ||
          !(await verifyPassword(password, user.password_hash))
        ) {
          return Response.json({
            success: false,
            message: "Invalid email or password."
          }, { status: 401 });
        }

        if (user.status !== "active") {
          return Response.json({
            success: false,
            message: "Your account is not active. Please contact support."
          }, { status: 403 });
        }

        const redirectTo = dashboards[user.account_type];

        if (!redirectTo) {
          return Response.json({
            success: false,
            message: "Invalid account type."
          }, { status: 403 });
        }

        const tokenBytes = crypto.getRandomValues(new Uint8Array(32));

        const token = Array.from(tokenBytes)
          .map(b => b.toString(16).padStart(2, "0"))
          .join("");

        const tokenHash = await hashToken(token);
        const sessionId = crypto.randomUUID();

        const expiresAt = new Date(
          Date.now() + 7 * 24 * 60 * 60 * 1000
        ).toISOString();

        await env.DB.prepare(`
          INSERT INTO user_sessions
          (id, user_id, token_hash, expires_at)
          VALUES (?, ?, ?, ?)
        `).bind(sessionId, user.id, tokenHash, expiresAt).run();

        return Response.json({
          success: true,
          message: "Login successful.",
          redirectTo
        }, {
          headers: {
            "Set-Cookie":
              `fame_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`,
            "Cache-Control": "no-store"
          }
        });

      } catch (error) {
        console.error("FAME login error:", error);

        return Response.json({
          success: false,
          message: "Login failed. Please try again."
        }, { status: 500 });
      }
    }

    // PUBLIC REGISTRATION: CUSTOMERS AND VENDORS
    if (
      url.pathname === "/api/register" &&
      request.method === "POST"
    ) {
      try {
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

        if (
          !fullName || !email || !phone ||
          !country || !accountType || !password
        ) {
          return Response.json({
            success: false,
            message: "Please complete all required personal information."
          }, { status: 400 });
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return Response.json({
            success: false,
            message: "Please enter a valid email address."
          }, { status: 400 });
        }

        if (!["customer", "vendor"].includes(accountType)) {
          return Response.json({
            success: false,
            message: "Invalid account type."
          }, { status: 400 });
        }

        if (password.length < 10) {
          return Response.json({
            success: false,
            message: "Password must contain at least 10 characters."
          }, { status: 400 });
        }

        if (accountType === "vendor") {
          if (!businessName || !businessPhone || !businessAddress) {
            return Response.json({
              success: false,
              message: "Vendors must provide their business name, business phone and business address."
            }, { status: 400 });
          }

          if (
            businessName.length > 150 ||
            businessPhone.length > 30 ||
            businessAddress.length > 300
          ) {
            return Response.json({
              success: false,
              message: "Please check the length of your business details."
            }, { status: 400 });
          }
        }

        if (
          fullName.length > 150 ||
          email.length > 254 ||
          phone.length > 30 ||
          country.length > 100
        ) {
          return Response.json({
            success: false,
            message: "One or more registration fields are too long."
          }, { status: 400 });
        }

        const userId = crypto.randomUUID();
        const walletId = crypto.randomUUID();
        const vendorId = crypto.randomUUID();
        const passwordHash = await hashPassword(password);

        const statements = [
          env.DB.prepare(`
            INSERT INTO users
            (id, full_name, email, phone, country, account_type, password_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(
            userId, fullName, email, phone,
            country, accountType, passwordHash
          ),

          env.DB.prepare(`
            INSERT INTO wallets (id, user_id, currency)
            VALUES (?, ?, 'NGN')
          `).bind(walletId, userId)
        ];

        if (accountType === "vendor") {
          statements.push(
            env.DB.prepare(`
              INSERT INTO vendors (
                id,
                user_id,
                business_name,
                business_phone,
                business_address,
                verification_status
              )
              VALUES (?, ?, ?, ?, ?, 'pending')
            `).bind(
              vendorId,
              userId,
              businessName,
              businessPhone,
              businessAddress
            )
          );
        }

        await env.DB.batch(statements);

        return Response.json({
          success: true,
          message: accountType === "vendor"
            ? "Your FAME vendor account and business profile have been created. Your verification status is pending."
            : "Your FAME customer account has been created. You can now sign in."
        }, {
          status: 201,
          headers: { "Cache-Control": "no-store" }
        });

      } catch (error) {
        console.error("FAME registration error:", error);

        if (error.message?.toLowerCase().includes("unique")) {
          return Response.json({
            success: false,
            message: "An account with this email already exists."
          }, { status: 409 });
        }

        return Response.json({
          success: false,
          message: "Registration failed. Please try again."
        }, { status: 500 });
      }
    }

    // SERVE WEBSITE FILES
    const assetResponse = await env.ASSETS.fetch(request);

    // PREVENT BROWSER CACHING OF PROTECTED DASHBOARDS
    if (protectedPages[url.pathname]) {
      const headers = new Headers(assetResponse.headers);

      headers.set(
        "Cache-Control",
        "no-store, no-cache, must-revalidate, private"
      );
      headers.set("Pragma", "no-cache");
      headers.set("Expires", "0");

      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers
      });
    }

    return assetResponse;
  }
};
