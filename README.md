# Alcovia onboarding engine

Takes a student from payment (or trial) to onboarded with no manual steps, then watches engagement.

**Run:** Node 22.13+, then `npm install && npm start`. Open http://localhost:3000/admin (any username, password `alcovia`). `npm test` runs the test suite.

**Try it:** To 6 PM > Simulate a payment > +4 hours (reminder is held) > To 8 AM (it goes out). Open the student, then follow the links inside the messages to act as the parent and the student. The add-student panel lists phone numbers that fail on purpose.

**How it works:** one Node process and SQLite. Each state change, its messages and its timers are saved in one transaction. A loop then sends whatever is due. Stage is derived from milestone timestamps, never stored. Start reading at `src/engine.js`, `src/pipeline.js`, `src/messages.js`.

**Assumptions**
- Providers are mocked. Exactly-once delivery relies on the provider honouring our idempotency key; one that doesn't could duplicate a message if we crash mid-send.
- The sending window is 8:00 AM up to, not including, 8:00 PM IST. It covers every message, including the first link and CRO alerts. After the form, the app link also shows on screen at once.
- Six reminders (about two days), then the CRO is asked to call, then the ops lead is told 24 hours later.
- "Installed" means first successful login. An APK from a link reports nothing before that.
- Same parent phone and student name means the same student. Siblings are allowed, and flagged.
- A paid event with too little data is kept and flagged for an admin.
- No LLM at runtime: rules decide what a student sees.

**Deploy:** `render.yaml` or the `Dockerfile`. Keep one instance. On Render's free tier the database is wiped on redeploy or spin-down, so use a disk for real use. For production set `DEMO_MODE=false`, `ADMIN_PASSWORD`, `RAZORPAY_WEBHOOK_SECRET`, `PROVIDER_WEBHOOK_TOKEN`, `APP_SECRET`, `PUBLIC_URL`, `DB_PATH`, and replace `src/mockProvider.js`.
