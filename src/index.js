
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const hash = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: 310000,
      hash: "SHA-256"
    },
    key,
    256
  );

  const toHex = bytes =>
    Array.from(bytes)
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");

  return `pbkdf2$310000$${toHex(salt)}$${toHex(new Uint8Array(hash))}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        success: true,
        message: "FAME backend is running"
      });
    }

    if (url.pathname === "/api/database-test") {
      const result = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      ).all();

      return Response.json({
        success: true,
        message: "FAME database connected",
        tableCount: result.results.length,
        tables: result.results.map(row => row.name)
      });
    }

    if (url.pathname === "/api/register" && request.method === "POST") {
      try {
        const data = await request.json();

        const fullName = String(data.fullName || "").trim();
        const email = String(data.email || "").trim().toLowerCase();
        const phone = String(data.phone || "").trim();
        const country = String(data.country || "").trim();
        const accountType = String(data.accountType || "").trim();
        const password = String(data.password || "");

        if (!fullName || !email || !phone || !country || !accountType || !password) {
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

        const userId = crypto.randomUUID();
        const walletId = crypto.randomUUID();
        const passwordHash = await hashPassword(password);

        await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO users
            (id, full_name, email, phone, country, account_type, password_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(
            userId,
            fullName,
            email,
            phone,
            country,
            accountType,
            passwordHash
          ),

          env.DB.prepare(`
            INSERT INTO wallets (id, user_id, currency)
            VALUES (?, ?, 'NGN')
          `).bind(walletId, userId)
        ]);

        return Response.json({
          success: true,
          message: "Your FAME account has been created."
        }, { status: 201 });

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
          message: error.message || "Unknown registration error."
        }, { status: 500 });
      }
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

    return env.ASSETS.fetch(request);
  }
};
