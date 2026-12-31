const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Key",
  "Cache-Control": "no-store"
};

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS }
  });
}

async function ensureSchema(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS store_data (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer TEXT NOT NULL,
      phone TEXT NOT NULL,
      item TEXT NOT NULL,
      qty INTEGER NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT 'COD',
      utr TEXT DEFAULT '',
      variant TEXT DEFAULT 'Standard',
      address TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending',
      created_at TEXT NOT NULL
    )
  `).run();
}

function isAdminAuthorized(request, env) {
  const expected = (env.ADMIN_KEY || "").trim();
  if (!expected) return false;
  const headerKey = (request.headers.get("X-Admin-Key") || "").trim();
  const authHeader = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  return headerKey === expected || authHeader === expected;
}

async function getStoreValue(db, key, fallback) {
  const row = await db.prepare("SELECT value_json FROM store_data WHERE key = ?").bind(key).first();
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return fallback;
  }
}

async function setStoreValue(db, key, value) {
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO store_data (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `).bind(key, JSON.stringify(value), now).run();
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (!env.DB) {
      return jsonRes({ ok: false, error: "D1 binding DB is missing" }, 500);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      await ensureSchema(env.DB);

      // Health check
      if (path === "/" || path === "/health") {
        return jsonRes({ ok: true, service: "kscart-api" });
      }

      // PUBLIC CATALOG & MARKETING (Products, Categories, Marketing, UPI)
      if (path === "/api/catalog" && request.method === "GET") {
        const [categories, products, marketing, upiId] = await Promise.all([
          getStoreValue(env.DB, "categories", []),
          getStoreValue(env.DB, "products", []),
          getStoreValue(env.DB, "marketing", {
            bannerTitle: "",
            bannerPhotos: [],
            campaigns: [],
            offers: [],
            announcements: []
          }),
          getStoreValue(env.DB, "upi_id", "")
        ]);
        return jsonRes({ ok: true, categories, products, marketing, upiId });
      }

      if (path === "/api/catalog" && request.method === "POST") {
        if (!isAdminAuthorized(request, env)) {
          return jsonRes({ ok: false, error: "Unauthorized" }, 401);
        }
        const body = await request.json();
        const tasks = [];
        if (Array.isArray(body.categories)) tasks.push(setStoreValue(env.DB, "categories", body.categories));
        if (Array.isArray(body.products)) tasks.push(setStoreValue(env.DB, "products", body.products));
        if (body.marketing && typeof body.marketing === "object") tasks.push(setStoreValue(env.DB, "marketing", body.marketing));
        if (typeof body.upiId === "string") tasks.push(setStoreValue(env.DB, "upi_id", body.upiId.trim()));
        await Promise.all(tasks);
        return jsonRes({ ok: true, message: "Catalog synced" });
      }

      // CUSTOMER ORDER CREATE (Private to DB, returns only created order summary)
      if (path === "/api/orders" && request.method === "POST") {
        const body = await request.json();
        const id = String(body.id || "ORD-" + Math.floor(100000 + Math.random() * 900000));
        const customer = String(body.customer || "").trim();
        const phone = String(body.phone || "").trim();
        const item = String(body.item || "").trim();
        const address = String(body.address || "").trim();
        if (!customer || !phone || !item || !address) {
          return jsonRes({ ok: false, error: "Missing order fields" }, 400);
        }
        const qty = Math.max(1, parseInt(body.qty || 1, 10));
        const unitPrice = Math.max(0, Number(body.unitPrice || body.total || 0));
        const total = Math.max(0, Number(body.total || qty * unitPrice));
        const paymentMethod = body.paymentMethod === "Online" ? "Online" : "COD";
        const utr = String(body.utr || "").trim();
        const variant = String(body.variant || "Standard").trim();
        const createdAt = new Date().toISOString();

        await env.DB.prepare(`
          INSERT INTO orders (
            id, customer, phone, item, qty, unit_price, total,
            payment_method, utr, variant, address, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?)
        `).bind(id, customer, phone, item, qty, unitPrice, total, paymentMethod, utr, variant, address, createdAt).run();

        // Optional Telegram alert if configured in Worker secrets
        if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
          const text = `🛒 *New Order: #${id}*\nCustomer: ${customer} (${phone})\nItem: ${item} x${qty} = ₹${total}\nPay: ${paymentMethod}\nAddr: ${address}`;
          fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "Markdown" })
          }).catch(() => {});
        }

        return jsonRes({
          ok: true,
          order: {
            id, item, qty, unitPrice, total, paymentMethod, variant,
            status: "Pending", date: new Date().toLocaleDateString("en-IN")
          }
        }, 201);
      }

      // CUSTOMER ORDER STATUS CHECK (Strict isolation: only requested IDs)
      if (path === "/api/orders/status" && request.method === "GET") {
        const idsParam = (url.searchParams.get("ids") || "").trim();
        if (!idsParam) return jsonRes({ ok: true, orders: [] });
        const ids = idsParam.split(",").map(s => s.trim()).filter(Boolean).slice(0, 30);
        if (!ids.length) return jsonRes({ ok: true, orders: [] });

        const placeholders = ids.map(() => "?").join(",");
        const res = await env.DB.prepare(
          `SELECT id, item, qty, unit_price, total, payment_method, variant, status, created_at FROM orders WHERE id IN (${placeholders})`
        ).bind(...ids).all();

        const list = (res.results || []).map(r => ({
          id: r.id,
          item: r.item,
          qty: r.qty,
          unitPrice: r.unit_price,
          total: r.total,
          paymentMethod: r.payment_method,
          variant: r.variant,
          status: r.status,
          date: new Date(r.created_at).toLocaleDateString("en-IN")
        }));
        return jsonRes({ ok: true, orders: list });
      }

      // ADMIN ORDERS LIST (Protected by ADMIN_KEY)
      if (path === "/api/orders" && request.method === "GET") {
        if (!isAdminAuthorized(request, env)) {
          return jsonRes({ ok: false, error: "Unauthorized" }, 401);
        }
        const res = await env.DB.prepare("SELECT * FROM orders ORDER BY created_at DESC").all();
        const list = (res.results || []).map(r => ({
          id: r.id,
          customer: r.customer,
          phone: r.phone,
          item: r.item,
          qty: r.qty,
          unitPrice: r.unit_price,
          total: r.total,
          paymentMethod: r.payment_method,
          utr: r.utr || "",
          variant: r.variant || "Standard",
          address: r.address,
          status: r.status,
          date: new Date(r.created_at).toLocaleDateString("en-IN")
        }));
        return jsonRes({ ok: true, orders: list });
      }

      // ADMIN ORDER UPDATE (Status / UTR)
      if (path.startsWith("/api/orders/") && (request.method === "PATCH" || request.method === "PUT")) {
        if (!isAdminAuthorized(request, env)) {
          return jsonRes({ ok: false, error: "Unauthorized" }, 401);
        }
        const orderId = decodeURIComponent(path.replace("/api/orders/", ""));
        const body = await request.json();
        const existing = await env.DB.prepare("SELECT id, status, utr FROM orders WHERE id = ?").bind(orderId).first();
        if (!existing) return jsonRes({ ok: false, error: "Order not found" }, 404);

        const nextStatus = String(body.status || existing.status);
        const nextUtr = body.utr !== undefined ? String(body.utr).trim() : (existing.utr || "");
        await env.DB.prepare("UPDATE orders SET status = ?, utr = ? WHERE id = ?")
          .bind(nextStatus, nextUtr, orderId).run();
        return jsonRes({ ok: true, id: orderId, status: nextStatus, utr: nextUtr });
      }

      // ADMIN ORDER DELETE
      if (path.startsWith("/api/orders/") && request.method === "DELETE") {
        if (!isAdminAuthorized(request, env)) {
          return jsonRes({ ok: false, error: "Unauthorized" }, 401);
        }
        const orderId = decodeURIComponent(path.replace("/api/orders/", ""));
        await env.DB.prepare("DELETE FROM orders WHERE id = ?").bind(orderId).run();
        return jsonRes({ ok: true, deleted: orderId });
      }

      return jsonRes({ ok: false, error: "Not found" }, 404);
    } catch (err) {
      return jsonRes({ ok: false, error: err?.message || "Server error" }, 500);
    }
  }
};
