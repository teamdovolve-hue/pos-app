import express from 'express';
import pino from 'pino';
import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import { useSupabaseAuthState } from './supabaseAuthState.js';

const PORT = Number(process.env.PORT || 3001);
const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  ''
).trim();
const SUPABASE_ANON_KEY = (
  process.env.SUPABASE_ANON_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  ''
).trim();
const REPORT_SECRET_KEY = (process.env.REPORT_SECRET_KEY || '').trim();
const SENDER_NUMBER = (
  process.env.WHATSAPP_SENDER_NUMBER || '916393349498'
).replace(/\D/g, '');
const RECIPIENT_NUMBER = (
  process.env.WHATSAPP_RECIPIENT_NUMBER || '919628548655'
).replace(/\D/g, '');

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error(
    '[whatsapp-reporter] Missing SUPABASE_URL or SUPABASE_ANON_KEY.'
  );
}

const supabase =
  SUPABASE_URL && SUPABASE_ANON_KEY
    ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

const app = express();
app.use(express.json());

let sock = null;
let authManager = null;
let connectionState = 'initializing';
let socketReadyForPairing = false;
let reconnectTimer = null;
let initPromise = null;
const connectionWaiters = new Set();

function notifyWaiters() {
  for (const resolve of connectionWaiters) {
    resolve();
  }
}

function getGeminiKeys() {
  const keys = [];
  const multi = process.env.GEMINI_API_KEYS || '';
  for (const part of multi.split(/[,\n;]+/)) {
    const trimmed = part.trim();
    if (trimmed && !keys.includes(trimmed)) keys.push(trimmed);
  }
  const single = (process.env.GEMINI_API_KEY || '').trim();
  if (single && !keys.includes(single)) keys.push(single);
  return keys;
}

function requireSecret(req, res, next) {
  if (!REPORT_SECRET_KEY) {
    return res
      .status(500)
      .json({ ok: false, error: 'REPORT_SECRET_KEY is not configured.' });
  }
  const headerSecret = String(req.headers['x-report-secret'] || '').trim();
  const querySecret = String(req.query.secret || '').trim();
  if (headerSecret !== REPORT_SECRET_KEY && querySecret !== REPORT_SECRET_KEY) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  next();
}

async function initWhatsAppSocket(forceFresh = false) {
  if (!supabase) {
    connectionState = 'supabase_not_configured';
    return null;
  }
  if (initPromise && !forceFresh) {
    return initPromise;
  }

  initPromise = (async () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    socketReadyForPairing = false;
    connectionState = 'connecting';

    authManager = await useSupabaseAuthState(supabase);
    const { version } = await fetchLatestBaileysVersion();

    const nextSock = makeWASocket({
      version,
      auth: authManager.state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    sock = nextSock;

    nextSock.ev.on('creds.update', async () => {
      try {
        await authManager.saveCreds();
      } catch (err) {
        console.error('[whatsapp-reporter] Failed saving creds:', err.message);
      }
    });

    nextSock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        socketReadyForPairing = true;
        if (!nextSock.authState.creds.registered) {
          connectionState = 'pairing_required';
        }
        notifyWaiters();
      }

      if (connection === 'open') {
        connectionState = 'connected';
        socketReadyForPairing = true;
        console.log('[whatsapp-reporter] WhatsApp socket connected!');
        notifyWaiters();
      } else if (connection === 'close') {
        socketReadyForPairing = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        if (isLoggedOut) {
          console.warn(
            '[whatsapp-reporter] WhatsApp logged out. Clearing persisted auth state.'
          );
          connectionState = 'pairing_required';
          try {
            await authManager.clearAll();
          } catch (err) {
            console.error('[whatsapp-reporter] Error clearing auth:', err.message);
          }
          reconnectTimer = setTimeout(() => {
            initPromise = null;
            void initWhatsAppSocket(true);
          }, 2000);
        } else {
          connectionState = 'reconnecting';
          reconnectTimer = setTimeout(() => {
            initPromise = null;
            void initWhatsAppSocket(true);
          }, 3000);
        }
        notifyWaiters();
      }
    });

    return nextSock;
  })();

  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

async function waitForCondition(predicate, timeoutMs) {
  if (predicate()) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      connectionWaiters.delete(check);
      resolve(predicate());
    }, timeoutMs);

    const check = () => {
      if (predicate()) {
        clearTimeout(timer);
        connectionWaiters.delete(check);
        resolve(true);
      }
    };

    connectionWaiters.add(check);
  });
}

function getTodayIstDateString() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getIstDayBounds(dateStr) {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')
    ? dateStr
    : getTodayIstDateString();
  const startIso = new Date(`${safeDate}T00:00:00.000+05:30`).toISOString();
  const endIso = new Date(`${safeDate}T23:59:59.999+05:30`).toISOString();
  const displayDate = new Date(`${safeDate}T12:00:00+05:30`).toLocaleDateString(
    'en-IN',
    {
      timeZone: 'Asia/Kolkata',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }
  );
  return { dateStr: safeDate, displayDate, startIso, endIso };
}

function formatINR(val) {
  const n = Number(val || 0);
  const hasFrac = Math.abs(n % 1) > 0.001;
  return `₹${n.toLocaleString('en-IN', {
    minimumFractionDigits: hasFrac ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

async function fetchDailyMetrics(dateOverride) {
  const bounds = getIstDayBounds(dateOverride);

  const [completedRes, cancelledRes, expensesRes] = await Promise.all([
    supabase
      .from('orders')
      .select('*')
      .eq('status', 'completed')
      .gte('updated_at', bounds.startIso)
      .lte('updated_at', bounds.endIso),
    supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'cancelled')
      .gte('updated_at', bounds.startIso)
      .lte('updated_at', bounds.endIso),
    supabase
      .from('expenses')
      .select('amount, note')
      .gte('created_at', bounds.startIso)
      .lte('created_at', bounds.endIso),
  ]);

  if (completedRes.error) {
    throw new Error(`Orders query failed: ${completedRes.error.message}`);
  }

  const completedOrders = completedRes.data ?? [];
  const cancelledCount = cancelledRes.error ? 0 : cancelledRes.count ?? 0;

  let totalRevenue = 0;
  let dineInRevenue = 0;
  let takeawayRevenue = 0;
  let cashTotal = 0;
  let onlineTotal = 0;
  let hasPaymentSplit = false;

  const itemQtyMap = new Map();

  for (const order of completedOrders) {
    const finalTotal = Number(order.final_total ?? 0);
    totalRevenue += finalTotal;

    if (order.order_type === 'dine_in') dineInRevenue += finalTotal;
    else if (order.order_type === 'takeaway') takeawayRevenue += finalTotal;

    const payMode = String(
      order.payment_method || order.payment_mode || ''
    ).toLowerCase();
    if (payMode) {
      hasPaymentSplit = true;
      if (payMode.includes('cash')) cashTotal += finalTotal;
      else onlineTotal += finalTotal;
    }

    const items = Array.isArray(order.items) ? order.items : [];
    for (const itm of items) {
      const qty = Number(itm.qty ?? itm.quantity ?? 0);
      if (qty <= 0) continue;
      const name = String(itm.name || 'Item').trim();
      const variant = String(itm.variant || '').trim().toUpperCase();
      const label =
        variant && variant !== 'STANDARD' ? `${name} (${variant})` : name;
      const prev = itemQtyMap.get(label) || 0;
      itemQtyMap.set(label, prev + qty);
    }
  }

  const topItems = Array.from(itemQtyMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, qty]) => ({ name, qty }));

  const completedCount = completedOrders.length;
  const avgOrderValue =
    completedCount > 0 ? Math.round((totalRevenue / completedCount) * 100) / 100 : 0;

  let totalExpenses = 0;
  let expensesLogged = false;
  let expenseCount = 0;
  if (!expensesRes.error && Array.isArray(expensesRes.data)) {
    expensesLogged = expensesRes.data.length > 0;
    expenseCount = expensesRes.data.length;
    totalExpenses = expensesRes.data.reduce(
      (sum, row) => sum + Number(row.amount ?? 0),
      0
    );
  }

  const netProfit = totalRevenue - totalExpenses;

  return {
    dateStr: bounds.dateStr,
    displayDate: bounds.displayDate,
    completedCount,
    cancelledCount,
    totalRevenue,
    avgOrderValue,
    dineInRevenue,
    takeawayRevenue,
    hasPaymentSplit,
    cashTotal,
    onlineTotal,
    topItems,
    expensesLogged,
    expenseCount,
    totalExpenses,
    netProfit,
  };
}

function buildDeterministicReport(m) {
  const topLines =
    m.topItems.length > 0
      ? m.topItems
          .map((item, i) => `${i + 1}. ${item.name} — *${item.qty} sold*`)
          .join('\n')
      : '• Aaj koi completed items record nahi hue.';

  const payLine = m.hasPaymentSplit
    ? `• Cash: *${formatINR(m.cashTotal)}* | UPI/Online: *${formatINR(m.onlineTotal)}*`
    : `• Dine-In: *${formatINR(m.dineInRevenue)}* | Takeaway: *${formatINR(m.takeawayRevenue)}* _(Cash/UPI split POS par alag track nahi hai)_`;

  const expText = m.expensesLogged
    ? `${formatINR(m.totalExpenses)} (${m.expenseCount} entries)`
    : '₹0 / Not logged';

  return [
    `*🍕 New Pizza Hut & Live Cake — Daily Closing Report*`,
    `📅 *Date:* ${m.displayDate} (IST)`,
    ``,
    `*📊 Sales Summary*`,
    `• Completed Orders: *${m.completedCount}*`,
    `• Total Revenue: *${formatINR(m.totalRevenue)}*`,
    `• Avg Order Value: *${formatINR(m.avgOrderValue)}*`,
    `• Cancelled Orders: *${m.cancelledCount}*`,
    payLine,
    ``,
    `*🔥 Top 3 Selling Items*`,
    topLines,
    ``,
    `*💸 Expenses & Net Summary*`,
    `• Today's Expenses: *${expText}*`,
    `• *Net Cash / Profit:* *${formatINR(m.netProfit)}*`,
    ``,
    `_Auto-sent via Restaurant Admin Copilot_ ✨`,
  ].join('\n');
}

async function formatReportWithGemini(metrics) {
  const keys = getGeminiKeys();
  if (keys.length === 0) {
    return buildDeterministicReport(metrics);
  }

  const prompt = [
    `Format a crisp, warm Hinglish WhatsApp daily closing report for *New Pizza Hut & Live Cake* using ONLY these exact verified numbers (do not alter or invent any number). Use WhatsApp *bold* headers and clean bullet points:`,
    JSON.stringify(metrics),
    `Keep it under 1200 characters, include Sales Summary, Cash vs UPI/Dine-In vs Takeaway split (note if Cash/UPI split is not tracked separately), Top 3 Items, Expenses (say ₹0 / Not logged if expensesLogged is false), and Net Cash/Profit.`,
  ].join('\n');

  const models = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];

  for (const model of models) {
    for (const apiKey of keys) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      try {
        const ai = new GoogleGenAI({ apiKey });
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            temperature: 0.2,
            abortSignal: controller.signal,
          },
        });
        const text = response.text?.trim();
        if (text) return text;
      } catch (err) {
        console.warn(
          `[whatsapp-reporter] Gemini ${model} fallback:`,
          err instanceof Error ? err.message : err
        );
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return buildDeterministicReport(metrics);
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    status: connectionState,
    registered: Boolean(sock?.authState?.creds?.registered),
  });
});

app.get('/status', requireSecret, (_req, res) => {
  res.json({
    ok: true,
    status: connectionState,
    registered: Boolean(sock?.authState?.creds?.registered),
    senderNumber: SENDER_NUMBER,
    recipientNumber: RECIPIENT_NUMBER,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

app.get('/pair', requireSecret, async (req, res) => {
  try {
    if (!supabase) {
      return res
        .status(503)
        .json({ ok: false, error: 'Supabase is not configured.' });
    }

    if (!sock) {
      await initWhatsAppSocket(false);
    }

    if (sock?.authState?.creds?.registered) {
      const payload = {
        ok: true,
        status: 'already_paired',
        message: 'WhatsApp is already paired and registered.',
        senderNumber: SENDER_NUMBER,
      };
      if (req.headers.accept?.includes('text/html') && req.query.format !== 'json') {
        return res.send(
          `<html><body style="background:#0E1015;color:#f1f5f9;font-family:sans-serif;padding:32px;text-align:center;"><h2>✅ WhatsApp Already Paired</h2><p>Sender: +${SENDER_NUMBER}</p></body></html>`
        );
      }
      return res.json(payload);
    }

    await waitForCondition(
      () => socketReadyForPairing || connectionState === 'connected',
      12_000
    );

    if (!sock) {
      throw new Error('WhatsApp socket failed to initialize.');
    }

    const rawCode = await sock.requestPairingCode(SENDER_NUMBER);
    const formattedCode =
      rawCode && rawCode.length === 8
        ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}`
        : rawCode;

    if (req.headers.accept?.includes('text/html') && req.query.format !== 'json') {
      return res.send(`
        <html>
          <body style="background:#0E1015;color:#f1f5f9;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
            <div style="background:#161A23;border:1px solid #232938;border-radius:24px;padding:32px;max-width:420px;width:100%;text-align:center;">
              <h2 style="margin:0 0 8px;">📲 WhatsApp Pairing Code</h2>
              <p style="color:#94a3b8;font-size:14px;margin:0 0 24px;">Open WhatsApp on +${SENDER_NUMBER} → <b>Linked Devices</b> → <b>Link a Device</b> → <b>Link with phone number instead</b></p>
              <div style="background:#0E1015;border:1px solid #2563EB;border-radius:16px;padding:18px;font-size:32px;font-weight:800;letter-spacing:4px;color:#34D399;">
                ${formattedCode}
              </div>
            </div>
          </body>
        </html>
      `);
    }

    return res.json({
      ok: true,
      status: 'pairing_code_generated',
      pairingCode: formattedCode,
      rawCode,
      senderNumber: SENDER_NUMBER,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed generating pairing code.',
    });
  }
});

app.post('/send-daily-report', requireSecret, async (req, res) => {
  try {
    if (!supabase) {
      return res
        .status(503)
        .json({ ok: false, error: 'Supabase is not configured.' });
    }

    if (!sock) {
      await initWhatsAppSocket(false);
    }

    const connected = await waitForCondition(
      () => connectionState === 'connected',
      20_000
    );

    if (!connected || !sock) {
      return res.status(503).json({
        ok: false,
        status: connectionState,
        error:
          connectionState === 'pairing_required'
            ? 'WhatsApp is not paired yet. Open GET /pair to link +91 6393349498.'
            : `WhatsApp socket is not connected (state: ${connectionState}).`,
      });
    }

    const dateOverride =
      typeof req.body?.date === 'string' ? req.body.date : undefined;
    const metrics = await fetchDailyMetrics(dateOverride);
    const reportText = await formatReportWithGemini(metrics);

    const jid = `${RECIPIENT_NUMBER}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: reportText });

    return res.json({
      ok: true,
      recipient: jid,
      reportText,
      metrics,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error:
        err instanceof Error ? err.message : 'Failed sending daily report.',
    });
  }
});

app.listen(PORT, () => {
  console.log(`[whatsapp-reporter] Listening on port ${PORT}`);
  void initWhatsAppSocket(false).catch((err) => {
    console.error('[whatsapp-reporter] Init error:', err.message);
  });
});
