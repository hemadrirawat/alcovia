import { randomUUID } from 'node:crypto';

/** kind: 'transient' is worth retrying on the same channel; 'permanent' is not. */
export class SendError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

/**
 * Pretend Twilio/Gupshup/SES. `mock_phone` is "what actually reached the handset".
 * Like a real provider with idempotency keys, the same key never delivers twice.
 * Magic contacts (last four digits) trigger failures; the README lists them.
 */
export class MockProvider {
  constructor(db, clock) { this.db = db; this.clock = clock; }

  async send({ channel, address, body, idempotencyKey }) {
    const already = this.db.get('SELECT provider_id FROM mock_phone WHERE idempotency_key = ?', idempotencyKey);
    if (already) return { providerId: already.provider_id };

    if ((this.db.getKv('mock_outages') ?? []).includes(channel)) throw new SendError('transient', `${channel} provider is down (503)`);
    if (channel === 'email') {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) throw new SendError('permanent', 'Invalid email address');
    } else {
      if (!/^\+\d{10,15}$/.test(address) || address.endsWith('0000')) throw new SendError('permanent', 'Invalid phone number');
      if (channel === 'whatsapp' && address.endsWith('1111')) throw new SendError('permanent', 'Number is not on WhatsApp');
      if (address.endsWith('2222')) {
        const tries = this.db.getKv(`mock_tries_${idempotencyKey}`) ?? 0;
        this.db.setKv(`mock_tries_${idempotencyKey}`, tries + 1);
        if (tries < 2) throw new SendError('transient', 'Gateway timeout (504)');
      }
    }
    const receipt = address.includes('bounce') ? 'bounced' : address.endsWith('3333') ? null : 'delivered';
    const providerId = `mock_${randomUUID()}`;
    this.db.run('INSERT INTO mock_phone VALUES (?,?,?,?,?,?,?,?,0)',
      providerId, idempotencyKey, channel, address, body, this.clock.now(), receipt, this.clock.now() + 5000);
    return { providerId };
  }

  /** Delivers due receipts, like a provider calling our status webhook: if we answer "unknown message", it retries later. */
  deliverReceipts(handle) {
    const now = this.clock.now();
    const due = this.db.all('SELECT * FROM mock_phone WHERE receipt IS NOT NULL AND receipt_done = 0 AND receipt_at <= ?', now);
    for (const r of due) {
      const accepted = handle({ providerId: r.provider_id, status: r.receipt, error: r.receipt === 'bounced' ? 'Email bounced: mailbox does not exist' : null });
      if (accepted) this.db.run('UPDATE mock_phone SET receipt_done = 1 WHERE provider_id = ?', r.provider_id);
      else this.db.run('UPDATE mock_phone SET receipt_at = ? WHERE provider_id = ?', now + 60_000, r.provider_id);
    }
    return due.length;
  }
  nextReceiptAt() {
    return this.db.get('SELECT MIN(receipt_at) t FROM mock_phone WHERE receipt IS NOT NULL AND receipt_done = 0').t;
  }
}
