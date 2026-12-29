import { DurableObject } from 'cloudflare:workers';
import { sendAlert } from './log.js';

// How long a paid customer has to get back to ResellerClub before we alert.
const UNREPORTED_AFTER_MS = 15 * 60 * 1000;
// More declines than this on one order looks like card testing.
export const MAX_DECLINES = 10;

// One instance per ResellerClub transaction. Durable Objects are strongly
// consistent and run storage operations one at a time, so each method below is
// atomic. Records are kept forever: they are what stops an old link from
// charging the customer a second time.
export class Order extends DurableObject {
  async get() {
    return (await this.ctx.storage.get('order')) ?? null;
  }

  async #update(changes) {
    const order = { ...(await this.get()), ...changes };
    await this.ctx.storage.put('order', order);
    return order;
  }

  // The first PaymentIntent claimed for a transaction is the only one ever used.
  async claim(order) {
    return (await this.get()) ?? this.#update(order);
  }

  // Records that the signed response was issued. Every call returns the first
  // rkey, so a repeated request gets an identical response, not a new one.
  async report(rkey) {
    const order = await this.get();
    if (order.rkey) return order.rkey;
    await this.#update({ rkey, reportedAt: Date.now() });
    await this.ctx.storage.deleteAlarm();
    return rkey;
  }

  // Stripe can repeat or reorder events, so these are safe in any order.
  async markPaid() {
    const order = await this.get();
    if (order.paidAt) return;
    await this.#update({ paidAt: Date.now() });
    if (!order.reportedAt && !order.refundedAt && !order.disputedAt) {
      await this.ctx.storage.setAlarm(Date.now() + UNREPORTED_AFTER_MS);
    }
  }

  async markRefunded() {
    const order = await this.#update({ refundedAt: Date.now() });
    await this.ctx.storage.deleteAlarm();
    return order;
  }

  // Disputes have their own alert. The unreported-payment one would suggest approving the order.
  async markDisputed() {
    await this.#update({ disputedAt: Date.now() });
    await this.ctx.storage.deleteAlarm();
  }

  // Returns the number of declines so far. Repeated events are counted once.
  async addDecline(eventId) {
    const { declines = [] } = await this.get();
    if (declines.length >= MAX_DECLINES || declines.includes(eventId)) return declines.length;
    declines.push(eventId);
    await this.#update({ declines });
    return declines.length;
  }

  async alarm() {
    const order = await this.get();
    if (!order?.paidAt || order.reportedAt || order.refundedAt || order.disputedAt) return;
    const delivered = await sendAlert(this.env, 'paid_not_reported', 'Customer paid but the order is not finished',
      'A customer paid but did not return to ResellerClub. Ask them to reopen their payment link, approve this transaction in ResellerClub yourself, or refund it.',
      { transid: order.transid, paymentIntent: order.paymentIntentId });
    // Throwing makes Cloudflare retry the alarm.
    if (!delivered) throw new Error('Alert could not be delivered');
  }
}
