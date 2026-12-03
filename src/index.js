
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

  const toHex = bytes => Array.from(bytes)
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
    SELECT users.id, users.full_name, users.email,
           users.account_type, users.status
    FROM user_sessions
    INNER JOIN users ON users.id = user_sessions.user_id
    WHERE user_sessions.token_hash = ?
      AND user_sessions.expires_at > ?
    LIMIT 1
  `).bind(tokenHash, now).first();

  if (!user || user.status !== "active") return null;
  return user;
}

function privateHeaders() {
  return {
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    "Pragma": "no-cache",
    "Expires": "0"
  };
}

function jsonError(message, status = 400) {
  return Response.json({
    success: false,
    message
  }, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

function validMutationOrigin(request, url) {
  const origin = request.headers.get("Origin");
  return !origin || origin === url.origin;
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
    if (url.pathname === "/api/admin/setup" && request.method === "POST") {
      try {
        if (!env.FAME_ADMIN_SETUP_SECRET) {
          return jsonError("Administrator setup is not configured.", 503);
        }

        const data = await request.json();
        const suppliedSecret = String(data.setupSecret || "");

        if (!constantTimeEqual(suppliedSecret, env.FAME_ADMIN_SETUP_SECRET)) {
          return jsonError("Administrator setup authorization failed.", 403);
        }

        const fullName = String(data.fullName || "").trim();
        const email = String(data.email || "").trim().toLowerCase();
        const phone = String(data.phone || "").trim();
        const country = String(data.country || "").trim();
        const password = String(data.password || "");

        if (!fullName || !email || !phone || !country || !password) {
          return jsonError("Please complete all required fields.");
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return jsonError("Please enter a valid email address.");
        }

        if (password.length < 10) {
          return jsonError("Password must contain at least 10 characters.");
        }

        const adminCount = await env.DB.prepare(
          "SELECT COUNT(*) AS total FROM users WHERE account_type = 'admin'"
        ).first();

        if (Number(adminCount.total) > 0) {
          return jsonError("Platform Owner setup has already been completed.", 409);
        }

        const existingUser = await env.DB.prepare(
          "SELECT id FROM users WHERE email = ?"
        ).bind(email).first();

        if (existingUser) {
          return jsonError("An account with this email already exists.", 409);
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
          `).bind(userId, fullName, email, phone, country, passwordHash),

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
          return jsonError("Platform Owner setup has already been completed.", 409);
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
          return jsonError("An account with this email already exists.", 409);
        }

        return jsonError("Administrator setup failed. Please try again.", 500);
      }
    }

    // CUSTOMER MARKETPLACE: VIEW APPROVED SERVICES
    if (
      url.pathname === "/api/customer/services" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        const result = await env.DB.prepare(`
          SELECT
            products.id,
            products.name,
            products.category,
            products.description,
            products.price_kobo,
            vendors.business_name
          FROM vendor_products AS products
          INNER JOIN vendors
            ON vendors.id = products.vendor_id
          INNER JOIN users AS vendor_users
            ON vendor_users.id = vendors.user_id
          WHERE products.status = 'active'
            AND vendors.verification_status = 'verified'
            AND vendor_users.status = 'active'
          ORDER BY products.created_at DESC
          LIMIT 100
        `).all();

        return Response.json({
          success: true,
          total: result.results.length,
          services: result.results
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME customer marketplace error:", error);
        return jsonError("Unable to load marketplace services.", 500);
      }
    }

    // CUSTOMER ORDER CREATION
    if (
      url.pathname === "/api/customer/orders" &&
      request.method === "POST"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();

        const productId = String(data.productId || "").trim();
        const quantity = Number(data.quantity);

        if (!productId || productId.length > 100) {
          return jsonError("Please select a valid service.");
        }

        if (
          !Number.isSafeInteger(quantity) ||
          quantity < 1 ||
          quantity > 10
        ) {
          return jsonError("Choose a quantity between 1 and 10.");
        }

        // ALWAYS READ THE PRICE FROM FAME'S DATABASE.
        // NEVER TRUST A PRICE SENT BY THE CUSTOMER.
        const product = await env.DB.prepare(`
          SELECT
            products.id,
            products.name,
            products.price_kobo,
            products.vendor_id,
            vendors.business_name
          FROM vendor_products AS products
          INNER JOIN vendors
            ON vendors.id = products.vendor_id
          INNER JOIN users AS vendor_users
            ON vendor_users.id = vendors.user_id
          WHERE products.id = ?
            AND products.status = 'active'
            AND vendors.verification_status = 'verified'
            AND vendor_users.status = 'active'
          LIMIT 1
        `).bind(productId).first();

        if (!product) {
          return jsonError(
            "This service is unavailable or is no longer approved.",
            404
          );
        }

        const unitPriceKobo = Number(product.price_kobo);

        if (
          !Number.isSafeInteger(unitPriceKobo) ||
          unitPriceKobo <= 0
        ) {
          return jsonError("This service has an invalid price.", 409);
        }

        const totalAmountKobo = unitPriceKobo * quantity;

        if (
          !Number.isSafeInteger(totalAmountKobo) ||
          totalAmountKobo <= 0
        ) {
          return jsonError("The order total is invalid.");
        }

        const orderId = crypto.randomUUID();

        const insertResult = await env.DB.prepare(`
          INSERT INTO customer_orders (
            id,
            customer_user_id,
            vendor_id,
            product_id,
            quantity,
            unit_price_kobo,
            total_amount_kobo,
            status
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, 'pending_payment'
          WHERE EXISTS (
            SELECT 1
            FROM vendor_products AS products
            INNER JOIN vendors
              ON vendors.id = products.vendor_id
            INNER JOIN users AS vendor_users
              ON vendor_users.id = vendors.user_id
            WHERE products.id = ?
              AND products.status = 'active'
              AND products.price_kobo = ?
              AND products.vendor_id = ?
              AND vendors.verification_status = 'verified'
              AND vendor_users.status = 'active'
          )
        `).bind(
          orderId,
          user.id,
          product.vendor_id,
          product.id,
          quantity,
          unitPriceKobo,
          totalAmountKobo,
          product.id,
          unitPriceKobo,
          product.vendor_id
        ).run();

        if (Number(insertResult.meta?.changes || 0) !== 1) {
          return jsonError(
            "The service price or availability changed. Please refresh the marketplace and try again.",
            409
          );
        }

        return Response.json({
          success: true,
          order: {
            id: orderId,
            productId: product.id,
            serviceName: product.name,
            vendorName: product.business_name,
            quantity,
            unitPriceNaira: unitPriceKobo / 100,
            totalAmountNaira: totalAmountKobo / 100,
            currency: "NGN",
            status: "pending_payment",
            paymentStatus: "unpaid"
          },
          paymentRequired: true,
          message: "Your order has been created and is awaiting payment. No payment has been taken and no service has been delivered."
        }, {
          status: 201,
          headers: privateHeaders()
        });

      } catch (error) {
        console.error("FAME customer order creation error:", error);
        return jsonError("Unable to create your order. Please try again.", 500);
      }
    }

    // CUSTOMER: VIEW OWN ORDER HISTORY
    if (
      url.pathname === "/api/customer/orders" &&
      request.method === "GET"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "customer") {
          return jsonError("Customer access required.", 403);
        }

        const result = await env.DB.prepare(`
          SELECT
            orders.id,
            orders.product_id,
            orders.vendor_id,
            orders.quantity,
            orders.unit_price_kobo,
            orders.total_amount_kobo,
            orders.status,
            orders.created_at,
            vendors.business_name,
            products.name AS service_name,
            'unpaid' AS payment_status
          FROM customer_orders AS orders
          LEFT JOIN vendors
            ON vendors.id = orders.vendor_id
          LEFT JOIN vendor_products AS products
            ON products.id = orders.product_id
          WHERE orders.customer_user_id = ?
          ORDER BY orders.created_at DESC
          LIMIT 100
        `).bind(user.id).all();

        const orders = result.results.map(order => ({
          ...order,
          unit_price_naira: Number(order.unit_price_kobo) / 100,
          total_amount_naira: Number(order.total_amount_kobo) / 100
        }));

        return Response.json({
          success: true,
          total: orders.length,
          orders
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME customer order history error:", error);
        return jsonError("Unable to load your order history.", 500);
      }
    }

    // ADMIN-ONLY LIVE DASHBOARD STATISTICS
    if (url.pathname === "/api/admin/stats" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return jsonError("Administrator access required.", 403);
        }

        const [
          customerResult,
          vendorResult,
          transactionResult,
          successfulTransactionResult,
          commissionResult
        ] = await Promise.all([
          env.DB.prepare(`
            SELECT COUNT(*) AS total FROM users
            WHERE account_type = 'customer'
          `).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total FROM users
            WHERE account_type = 'vendor'
          `).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total FROM service_transactions
          `).first(),

          env.DB.prepare(`
            SELECT COUNT(*) AS total FROM service_transactions
            WHERE LOWER(TRIM(status)) IN ('successful', 'success', 'completed')
          `).first(),

          env.DB.prepare(`
            SELECT COALESCE(SUM(commission_amount_kobo), 0) AS total
            FROM vendor_commissions
            WHERE LOWER(TRIM(status)) IN ('successful', 'success', 'completed')
          `).first()
        ]);

        return Response.json({
          success: true,
          customers: Number(customerResult?.total || 0),
          vendors: Number(vendorResult?.total || 0),
          transactions: Number(transactionResult?.total || 0),
          successfulTransactions: Number(successfulTransactionResult?.total || 0),
          platformRevenueNaira: Number(commissionResult?.total || 0) / 100
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME admin statistics error:", error);
        return jsonError("Unable to load platform statistics.", 500);
      }
    }

    // ADMIN-ONLY CUSTOMER MANAGEMENT
    if (url.pathname === "/api/admin/customers" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return jsonError("Administrator access required.", 403);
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
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME customer management error:", error);
        return jsonError("Unable to retrieve customer accounts.", 500);
      }
    }

    // ADMIN-ONLY VENDOR MANAGEMENT
    if (url.pathname === "/api/admin/vendors" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return jsonError("Administrator access required.", 403);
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
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor management error:", error);
        return jsonError("Unable to retrieve vendor accounts.", 500);
      }
    }

    // ADMIN-ONLY: VIEW ALL VENDOR SERVICES
    if (url.pathname === "/api/admin/products" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return jsonError("Administrator access required.", 403);
        }

        const result = await env.DB.prepare(`
          SELECT
            products.id,
            products.vendor_id,
            products.name,
            products.category,
            products.description,
            products.price_kobo,
            products.status,
            products.created_at,
            vendors.business_name,
            vendors.verification_status,
            users.id AS vendor_user_id,
            users.full_name AS vendor_full_name,
            users.email AS vendor_email
          FROM vendor_products AS products
          INNER JOIN vendors ON vendors.id = products.vendor_id
          INNER JOIN users ON users.id = vendors.user_id
          ORDER BY
            CASE WHEN products.status = 'pending' THEN 0 ELSE 1 END,
            products.created_at DESC
          LIMIT 200
        `).all();

        return Response.json({
          success: true,
          total: result.results.length,
          products: result.results
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME admin product listing error:", error);
        return jsonError("Unable to retrieve vendor services.", 500);
      }
    }

    // ADMIN-ONLY: APPROVE OR REJECT VENDOR SERVICES
    if (
      url.pathname === "/api/admin/product-review" &&
      request.method === "POST"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return jsonError("Administrator access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();

        const productId = String(data.productId || data.id || "").trim();
        const decision = String(data.decision || "").trim().toLowerCase();

        if (!productId || productId.length > 100) {
          return jsonError("A valid service ID is required.");
        }

        if (!["approve", "reject"].includes(decision)) {
          return jsonError("Choose approve or reject.");
        }

        const product = await env.DB.prepare(`
          SELECT
            products.id,
            products.name,
            products.category,
            products.price_kobo,
            products.status,
            products.vendor_id,
            vendors.business_name,
            vendors.verification_status,
            users.email AS vendor_email,
            users.full_name AS vendor_full_name
          FROM vendor_products AS products
          INNER JOIN vendors ON vendors.id = products.vendor_id
          INNER JOIN users ON users.id = vendors.user_id
          WHERE products.id = ?
          LIMIT 1
        `).bind(productId).first();

        if (!product) {
          return jsonError("The requested service was not found.", 404);
        }

        if (product.status !== "pending") {
          return jsonError(
            "This service has already been reviewed. Refresh the list to see its current status.",
            409
          );
        }

        if (decision === "approve" && product.verification_status !== "verified") {
          return jsonError(
            "This service cannot be approved because its vendor account is not verified.",
            409
          );
        }

        const newStatus = decision === "approve" ? "active" : "inactive";
        const auditId = crypto.randomUUID();

        const auditDetails = JSON.stringify({
          decision,
          previousStatus: "pending",
          newStatus,
          serviceName: product.name,
          serviceCategory: product.category,
          priceKobo: product.price_kobo,
          vendorBusinessName: product.business_name,
          vendorEmail: product.vendor_email,
          note: decision === "reject"
            ? "Service rejected and marked inactive."
            : "Service approved and activated."
        });

        const results = await env.DB.batch([
          env.DB.prepare(`
            UPDATE vendor_products
            SET status = ?
            WHERE id = ?
              AND status = 'pending'
          `).bind(newStatus, productId),

          env.DB.prepare(`
            INSERT INTO admin_audit_logs (
              id, admin_user_id, action, target_type, target_id, details
            )
            SELECT ?, ?, ?, 'vendor_product', ?, ?
            WHERE changes() = 1
          `).bind(
            auditId,
            user.id,
            decision === "approve" ? "product_approved" : "product_rejected",
            productId,
            auditDetails
          )
        ]);

        const updateChanges = Number(results[0]?.meta?.changes || 0);
        const auditChanges = Number(results[1]?.meta?.changes || 0);

        if (updateChanges !== 1 || auditChanges !== 1) {
          console.error("FAME product decision or audit record was not confirmed.", {
            productId,
            adminId: user.id,
            updateChanges,
            auditChanges
          });

          return jsonError(
            "The service decision and audit record could not both be confirmed. Refresh the list and check the service before trying again.",
            409
          );
        }

        return Response.json({
          success: true,
          productId,
          status: newStatus,
          decision,
          auditRecorded: true,
          message: decision === "approve"
            ? "Service approved and activated successfully."
            : "Service rejected and marked inactive successfully."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME admin product review error:", error);
        return jsonError("Unable to review this service. Please try again.", 500);
      }
    }

    // VENDOR BUSINESS PROFILE: GET
    if (url.pathname === "/api/vendor/profile" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        const profile = await env.DB.prepare(`
          SELECT business_name, business_phone, business_address,
                 verification_status
          FROM vendors
          WHERE user_id = ?
          LIMIT 1
        `).bind(user.id).first();

        if (!profile) {
          return jsonError("Your business profile was not found.", 404);
        }

        return Response.json({
          success: true,
          profile
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor profile retrieval error:", error);
        return jsonError("Unable to load your business profile.", 500);
      }
    }

    // VENDOR BUSINESS PROFILE: UPDATE
    if (url.pathname === "/api/vendor/profile" && request.method === "PUT") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();

        const businessName = String(data.businessName || "").trim();
        const businessPhone = String(data.businessPhone || "").trim();
        const businessAddress = String(data.businessAddress || "").trim();

        if (!businessName || !businessPhone || !businessAddress) {
          return jsonError("Please complete all business profile fields.");
        }

        if (
          businessName.length > 150 ||
          businessPhone.length > 30 ||
          businessAddress.length > 300
        ) {
          return jsonError("One or more business details are too long.");
        }

        const result = await env.DB.prepare(`
          UPDATE vendors
          SET business_name = ?,
              business_phone = ?,
              business_address = ?
          WHERE user_id = ?
            AND EXISTS (
              SELECT 1 FROM users
              WHERE users.id = vendors.user_id
                AND users.account_type = 'vendor'
                AND users.status = 'active'
            )
        `).bind(
          businessName, businessPhone, businessAddress, user.id
        ).run();

        if (Number(result.meta?.changes || 0) !== 1) {
          return jsonError("Your business profile could not be updated.", 404);
        }

        const updatedProfile = await env.DB.prepare(`
          SELECT business_name, business_phone, business_address,
                 verification_status
          FROM vendors
          WHERE user_id = ?
          LIMIT 1
        `).bind(user.id).first();

        return Response.json({
          success: true,
          message: "Your business profile has been updated successfully.",
          profile: updatedProfile
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor profile update error:", error);
        return jsonError("Unable to update your business profile. Please try again.", 500);
      }
    }

    // VENDOR SERVICE MANAGEMENT: LIST OWN SERVICES
    if (url.pathname === "/api/vendor/products" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        const vendor = await env.DB.prepare(`
          SELECT id FROM vendors WHERE user_id = ? LIMIT 1
        `).bind(user.id).first();

        if (!vendor) {
          return jsonError("Your vendor profile was not found.", 404);
        }

        const result = await env.DB.prepare(`
          SELECT
            products.id,
            products.name,
            products.category,
            products.description,
            products.price_kobo,
            products.status,
            products.created_at,
            CASE
              WHEN EXISTS (
                SELECT 1
                FROM admin_audit_logs
                WHERE admin_audit_logs.target_type = 'vendor_product'
                  AND admin_audit_logs.target_id = products.id
                  AND admin_audit_logs.action = 'product_rejected'
              )
              THEN 1
              ELSE 0
            END AS rejected_by_admin
          FROM vendor_products AS products
          WHERE products.vendor_id = ?
          ORDER BY products.created_at DESC
          LIMIT 100
        `).bind(vendor.id).all();

        return Response.json({
          success: true,
          total: result.results.length,
          products: result.results
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor product listing error:", error);
        return jsonError("Unable to retrieve your services.", 500);
      }
    }

    // VENDOR SERVICE MANAGEMENT: CREATE SERVICE
    if (url.pathname === "/api/vendor/products" && request.method === "POST") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const vendor = await env.DB.prepare(`
          SELECT vendors.id, vendors.verification_status
          FROM vendors
          INNER JOIN users ON users.id = vendors.user_id
          WHERE vendors.user_id = ?
            AND users.status = 'active'
          LIMIT 1
        `).bind(user.id).first();

        if (!vendor) {
          return jsonError("Your vendor profile was not found.", 404);
        }

        if (vendor.verification_status !== "verified") {
          return jsonError(
            "Your vendor account must be verified before you can submit services.",
            403
          );
        }

        const data = await request.json();

        const name = String(data.name || "").trim();
        const category = String(data.category || "").trim();
        const description = String(data.description || "").trim();
        const priceNaira = Number(data.priceNaira);

        if (!name || !category || !Number.isFinite(priceNaira)) {
          return jsonError("Please provide a service name, category and valid price.");
        }

        if (
          name.length > 150 ||
          category.length > 80 ||
          description.length > 1000
        ) {
          return jsonError("One or more service details are too long.");
        }

        if (priceNaira <= 0 || priceNaira > 100000000) {
          return jsonError("Enter a valid service price greater than zero.");
        }

        const priceKobo = Math.round(priceNaira * 100);

        if (!Number.isSafeInteger(priceKobo) || priceKobo <= 0) {
          return jsonError("The service price is not valid.");
        }

        const productId = crypto.randomUUID();

        await env.DB.prepare(`
          INSERT INTO vendor_products
          (id, vendor_id, name, category, description, price_kobo, status)
          VALUES (?, ?, ?, ?, ?, ?, 'pending')
        `).bind(
          productId,
          vendor.id,
          name,
          category,
          description || null,
          priceKobo
        ).run();

        const product = await env.DB.prepare(`
          SELECT id, name, category, description, price_kobo,
                 status, created_at
          FROM vendor_products
          WHERE id = ? AND vendor_id = ?
          LIMIT 1
        `).bind(productId, vendor.id).first();

        return Response.json({
          success: true,
          message: "Your service has been submitted and is pending review.",
          product
        }, {
          status: 201,
          headers: privateHeaders()
        });

      } catch (error) {
        console.error("FAME vendor product creation error:", error);
        return jsonError("Unable to add your service. Please try again.", 500);
      }
    }

    // VENDOR SERVICE MANAGEMENT: EDIT OWN SERVICE DETAILS
    if (url.pathname === "/api/vendor/products" && request.method === "PUT") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();

        const productId = String(data.productId || data.id || "").trim();
        const name = String(data.name || "").trim();
        const category = String(data.category || "").trim();
        const description = String(data.description || "").trim();
        const priceNaira = Number(data.priceNaira);

        if (!productId || productId.length > 100) {
          return jsonError("A valid service ID is required.");
        }

        if (!name || !category || !Number.isFinite(priceNaira)) {
          return jsonError("Please provide a service name, category and valid price.");
        }

        if (
          name.length > 150 ||
          category.length > 80 ||
          description.length > 1000
        ) {
          return jsonError("One or more service details are too long.");
        }

        if (priceNaira <= 0 || priceNaira > 100000000) {
          return jsonError("Enter a valid service price greater than zero.");
        }

        const priceKobo = Math.round(priceNaira * 100);

        if (!Number.isSafeInteger(priceKobo) || priceKobo <= 0) {
          return jsonError("The service price is not valid.");
        }

        const vendor = await env.DB.prepare(`
          SELECT id FROM vendors WHERE user_id = ? LIMIT 1
        `).bind(user.id).first();

        if (!vendor) {
          return jsonError("Your vendor profile was not found.", 404);
        }

        const result = await env.DB.prepare(`
          UPDATE vendor_products
          SET name = ?,
              category = ?,
              description = ?,
              price_kobo = ?
          WHERE id = ?
            AND vendor_id = ?
        `).bind(
          name,
          category,
          description || null,
          priceKobo,
          productId,
          vendor.id
        ).run();

        if (Number(result.meta?.changes || 0) !== 1) {
          return jsonError("Service not found in your vendor account.", 404);
        }

        const product = await env.DB.prepare(`
          SELECT id, name, category, description, price_kobo,
                 status, created_at
          FROM vendor_products
          WHERE id = ? AND vendor_id = ?
          LIMIT 1
        `).bind(productId, vendor.id).first();

        return Response.json({
          success: true,
          message: "Your service details have been updated.",
          product
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor product update error:", error);
        return jsonError("Unable to update your service. Please try again.", 500);
      }
    }

    // VENDOR SERVICE MANAGEMENT: ACTIVATE OR DEACTIVATE OWN SERVICE
    if (
      url.pathname === "/api/vendor/products/status" &&
      request.method === "PATCH"
    ) {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "vendor") {
          return jsonError("Vendor access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();
        const productId = String(data.productId || data.id || "").trim();
        const newStatus = String(data.status || "").trim().toLowerCase();

        if (!productId || productId.length > 100) {
          return jsonError("A valid service ID is required.");
        }

        if (!["active", "inactive"].includes(newStatus)) {
          return jsonError("Choose active or inactive as the service status.");
        }

        const vendor = await env.DB.prepare(`
          SELECT id FROM vendors WHERE user_id = ? LIMIT 1
        `).bind(user.id).first();

        if (!vendor) {
          return jsonError("Your vendor profile was not found.", 404);
        }

        const existing = await env.DB.prepare(`
          SELECT id, status
          FROM vendor_products
          WHERE id = ? AND vendor_id = ?
          LIMIT 1
        `).bind(productId, vendor.id).first();

        if (!existing) {
          return jsonError("Service not found in your vendor account.", 404);
        }

        if (existing.status === "pending") {
          return jsonError(
            "This service is still pending review and cannot be activated or deactivated yet.",
            409
          );
        }

        if (newStatus === "active") {
          const rejection = await env.DB.prepare(`
            SELECT id
            FROM admin_audit_logs
            WHERE target_type = 'vendor_product'
              AND target_id = ?
              AND action = 'product_rejected'
            LIMIT 1
          `).bind(productId).first();

          if (rejection) {
            return jsonError(
              "This service was rejected by FAME administration and cannot be reactivated.",
              403
            );
          }
        }

        const result = await env.DB.prepare(`
          UPDATE vendor_products
          SET status = ?
          WHERE id = ?
            AND vendor_id = ?
            AND status IN ('active', 'inactive')
        `).bind(newStatus, productId, vendor.id).run();

        if (Number(result.meta?.changes || 0) !== 1) {
          return jsonError("The service status could not be changed.", 409);
        }

        return Response.json({
          success: true,
          productId,
          status: newStatus,
          message: newStatus === "active"
            ? "Your service is now active."
            : "Your service has been deactivated."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor product status error:", error);
        return jsonError("Unable to change service status. Please try again.", 500);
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
          return jsonError("Administrator access required.", 403);
        }

        if (!validMutationOrigin(request, url)) {
          return jsonError("Request origin is not permitted.", 403);
        }

        const data = await request.json();
        const vendorId = String(data.vendorId || "").trim();
        const decision = String(data.decision || "").trim().toLowerCase();

        if (!vendorId || vendorId.length > 100) {
          return jsonError("A valid vendor account ID is required.");
        }

        if (!["approve", "reject"].includes(decision)) {
          return jsonError("Choose approve or reject.");
        }

        const newStatus = decision === "approve" ? "verified" : "rejected";

        const vendor = await env.DB.prepare(`
          SELECT users.id, users.full_name, users.email,
                 users.account_type, vendors.user_id,
                 vendors.business_name, vendors.verification_status
          FROM users
          INNER JOIN vendors ON users.id = vendors.user_id
          WHERE users.id = ? AND users.account_type = 'vendor'
          LIMIT 1
        `).bind(vendorId).first();

        if (!vendor) {
          return jsonError("Vendor account or business profile was not found.", 404);
        }

        if (vendor.verification_status !== "pending") {
          return jsonError(
            `This vendor application is already ${vendor.verification_status}.`,
            409
          );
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
            WHERE user_id = ? AND verification_status = 'pending'
          `).bind(newStatus, vendorId),

          env.DB.prepare(`
            INSERT INTO admin_audit_logs (
              id, admin_user_id, action, target_type, target_id, details
            )
            SELECT ?, ?, ?, 'vendor', ?, ?
            WHERE changes() = 1
          `).bind(
            auditId,
            user.id,
            decision === "approve" ? "vendor_approved" : "vendor_rejected",
            vendorId,
            auditDetails
          )
        ]);

        const updateChanges = Number(results[0]?.meta?.changes || 0);
        const auditChanges = Number(results[1]?.meta?.changes || 0);

        if (updateChanges !== 1 || auditChanges !== 1) {
          console.error("FAME vendor decision or audit record was not confirmed.", {
            vendorId, adminId: user.id, updateChanges, auditChanges
          });

          return jsonError(
            "The vendor decision and audit record could not both be confirmed. Please refresh and check the records before trying again.",
            409
          );
        }

        return Response.json({
          success: true,
          vendorId,
          verificationStatus: newStatus,
          auditRecorded: true,
          message: decision === "approve"
            ? "Vendor verification approved and audit record saved successfully."
            : "Vendor application rejected and audit record saved successfully."
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME vendor verification error:", error);
        return jsonError("Unable to update vendor verification. Please try again.", 500);
      }
    }

    // ADMIN-ONLY READ-ONLY AUDIT LOGS
    if (url.pathname === "/api/admin/audit-logs" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return jsonError("Administrator access required.", 403);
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
        }, { headers: privateHeaders() });

      } catch (error) {
        console.error("FAME audit log retrieval error:", error);
        return jsonError("Unable to retrieve audit records.", 500);
      }
    }

    // ADMIN-ONLY DATABASE DIAGNOSTIC
    if (url.pathname === "/api/database-test" && request.method === "GET") {
      try {
        const user = await getSessionUser(request, env);

        if (!user || user.account_type !== "admin") {
          return jsonError("Administrator access required.", 403);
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
        return jsonError("Database test failed.", 500);
      }
    }

    // SECURE LOGOUT
    if (url.pathname === "/api/logout" && request.method === "POST") {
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
        return jsonError("Unable to sign out. Please try again.", 500);
      }
    }

    // LOGIN
    if (url.pathname === "/api/login" && request.method === "POST") {
      try {
        const data = await request.json();

        const email = String(data.email || "").trim().toLowerCase();
        const password = String(data.password || "");

        if (!email || !password) {
          return jsonError("Enter your email and password.");
        }

        const user = await env.DB.prepare(`
          SELECT id, full_name, email, account_type, password_hash, status
          FROM users WHERE email = ?
        `).bind(email).first();

        if (!user || !(await verifyPassword(password, user.password_hash))) {
          return jsonError("Invalid email or password.", 401);
        }

        if (user.status !== "active") {
          return jsonError("Your account is not active. Please contact support.", 403);
        }

        const redirectTo = dashboards[user.account_type];

        if (!redirectTo) {
          return jsonError("Invalid account type.", 403);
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
        return jsonError("Login failed. Please try again.", 500);
      }
    }

    // PUBLIC REGISTRATION: CUSTOMERS AND VENDORS
    if (url.pathname === "/api/register" && request.method === "POST") {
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
          return jsonError("Please complete all required personal information.");
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return jsonError("Please enter a valid email address.");
        }

        if (!["customer", "vendor"].includes(accountType)) {
          return jsonError("Invalid account type.");
        }

        if (password.length < 10) {
          return jsonError("Password must contain at least 10 characters.");
        }

        if (accountType === "vendor") {
          if (!businessName || !businessPhone || !businessAddress) {
            return jsonError(
              "Vendors must provide their business name, business phone and business address."
            );
          }

          if (
            businessName.length > 150 ||
            businessPhone.length > 30 ||
            businessAddress.length > 300
          ) {
            return jsonError("Please check the length of your business details.");
          }
        }

        if (
          fullName.length > 150 ||
          email.length > 254 ||
          phone.length > 30 ||
          country.length > 100
        ) {
          return jsonError("One or more registration fields are too long.");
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
                id, user_id, business_name, business_phone,
                business_address, verification_status
              )
              VALUES (?, ?, ?, ?, ?, 'pending')
            `).bind(
              vendorId, userId, businessName,
              businessPhone, businessAddress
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
          return jsonError("An account with this email already exists.", 409);
        }

        return jsonError("Registration failed. Please try again.", 500);
      }
    }

    // SERVE WEBSITE FILES
    const assetResponse = await env.ASSETS.fetch(request);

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
