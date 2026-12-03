# WhatsApp Daily Closing Reporter (`whatsapp-reporter`)

Free-tier Node.js + Express + `@whiskeysockets/baileys` + Supabase + Gemini worker for **New Pizza Hut & Live Cake**.

## Endpoints
- `GET /health` — Render wake-up & health check
- `GET /status` (`x-report-secret`) — Socket state (`connected`, `pairing_required`, `reconnecting`)
- `GET /pair` (`x-report-secret` or `?secret=...`) — Generates 8-digit pairing code for `WHATSAPP_SENDER_NUMBER` (`916393349498`)
- `POST /send-daily-report` (`x-report-secret`) — Aggregates today's IST metrics from Supabase, formats Hinglish closing summary via Gemini, and sends to `919628548655@s.whatsapp.net`

## Local Check
```bash
npm install
npm run check
```
