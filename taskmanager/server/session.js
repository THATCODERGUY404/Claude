// Password sign-in with a signed, long-lived cookie, so the iPhone app stays signed in.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const YEAR = 365 * 24 * 3600;
const WINDOW = 15 * 60000, MAX_FAILURES = 20;
const equal = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export class Sessions {
  constructor(store, password) {
    this.password = password;
    this.failures = [];
    if (!store.secrets.sessionKey) { store.secrets.sessionKey = randomBytes(32).toString('hex'); store.saveSecrets(); }
    // The password is part of the key, so changing it signs every device out.
    this.key = createHash('sha256').update(`${store.secrets.sessionKey}\n${password}`).digest();
  }
  #sign(expires) { return createHmac('sha256', this.key).update(String(expires)).digest('hex'); }

  valid(cookies = '') {
    const [, expires, mac] = /(?:^|;\s*)session=(\d+)\.([0-9a-f]{64})(?:;|$)/.exec(cookies) ?? [];
    return !!mac && Number(expires) > Date.now() / 1000 && equal(mac, this.#sign(expires));
  }
  /** Returns 'ok', 'wrong' or 'locked'. Failures are counted for everyone together: caller addresses can be faked. */
  check(password) {
    this.failures = this.failures.filter((t) => t > Date.now() - WINDOW);
    if (this.failures.length >= MAX_FAILURES) return 'locked';
    if (typeof password === 'string' && equal(password, this.password)) return 'ok';
    this.failures.push(Date.now());
    return 'wrong';
  }
  cookie(secure, signOut) {
    const expires = Math.floor(Date.now() / 1000) + YEAR;
    return `session=${signOut ? '' : `${expires}.${this.#sign(expires)}`}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${signOut ? 0 : YEAR}${secure ? '; Secure' : ''}`;
  }
}
