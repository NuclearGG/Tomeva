const crypto = require('node:crypto');
const http = require('node:http');

const PORT = 51734;

function reply(res, status, message) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(message);
}

// Firebase owns the Google provider credentials. The desktop receives only
// the short-lived result of signInWithPopup, never a provider client secret.
// No Google OAuth client ID/secret or legacy server.js is required by this flow.
class OAuthFlow {
  constructor({ openExternal, notify, getLoginUrl = () => null, getProjectId = () => null, diagnostics = () => {}, port = PORT, timeoutMs = 5 * 60 * 1000 }) {
    this.openExternal = openExternal;
    this.notify = notify;
    this.getLoginUrl = getLoginUrl;
    this.getProjectId = getProjectId;
    this.diagnostics = diagnostics;
    this.loginOrigin = null;
    this.allowedOrigins = new Set();
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.server = null;
    this.state = null;
    this.timeout = null;
    this.inProgress = false;
  }

  async start() {
    if (this.inProgress) return false;
    const loginUrl = this.getLoginUrl();
    if (!loginUrl) throw new Error('Import the institution setup before signing in.');
    if (new URL(loginUrl).protocol !== 'https:') throw new Error('Sign-in helper must use HTTPS.');
    const parsedLoginUrl = new URL(loginUrl);
    this.loginOrigin = parsedLoginUrl.origin;
    this.allowedOrigins = new Set([this.loginOrigin]);
    const projectId = this.getProjectId();
    if (typeof projectId === 'string' && /^[a-z0-9-]{4,80}$/.test(projectId)) {
      const pairedHosts = new Set([`${projectId}.web.app`, `${projectId}.firebaseapp.com`]);
      if (pairedHosts.has(parsedLoginUrl.hostname)) {
        for (const host of pairedHosts) this.allowedOrigins.add(`https://${host}`);
      }
    }
    this.inProgress = true;
    this.state = crypto.randomBytes(32).toString('base64url');
    try {
      const server = http.createServer((req, res) => {
        this.handleCallback(req, res, server.address()?.port).catch(() => {
          if (!res.writableEnded) reply(res, 400, 'Invalid sign-in response. Try signing in again from Tomeva.');
        });
      });
      this.server = server;
      server.requestTimeout = 15000;
      server.headersTimeout = 10000;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, '127.0.0.1', resolve);
      });
      this.timeout = setTimeout(() => {
        this.notify({ error: 'sign_in_timed_out', errorDescription: 'Sign-in timed out. Please try again.' });
        this.stop();
      }, this.timeoutMs);
      // Fragment keeps the state out of hosting access logs and referrers.
      await this.openExternal(`${loginUrl}#state=${this.state}`);
      return true;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  async handleCallback(req, res, port) {
    if (req.method !== 'POST' || req.url !== '/auth-callback') {
      reply(res, 404, 'Start sign-in from the Tomeva Admin app.');
      return;
    }
    const expectedHost = `127.0.0.1:${port}`;
    const receivedHost = req.headers.host || '';
    const receivedOrigin = req.headers.origin || '';
    const contentType = req.headers['content-type']?.split(';')[0] || '';
    const hostOk = receivedHost === expectedHost;
    const opaqueOrigin = receivedOrigin === 'null';
    const originOk = this.allowedOrigins.has(receivedOrigin) || opaqueOrigin;
    const contentTypeOk = contentType === 'application/x-www-form-urlencoded';
    if (!hostOk || !originOk || !contentTypeOk) {
      this.diagnostics('warn', 'oauth.callback.rejected', {
        hostOk, originOk, contentTypeOk, flowActive: this.inProgress,
        expectedHost, receivedHost, expectedOrigin: this.loginOrigin, receivedOrigin, contentType,
      });
      reply(res, 403, 'Untrusted sign-in response.');
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 32768) {
        reply(res, 413, 'Sign-in response is too large.');
        return;
      }
      chunks.push(chunk);
    }
    const result = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const actual = Buffer.from(result.get('state') || '');
    const expected = Buffer.from(this.state || '');
    if (!this.inProgress || !this.state || actual.length !== expected.length ||
        !crypto.timingSafeEqual(actual, expected)) {
      reply(res, 400, 'This sign-in has expired or does not match Tomeva. Start sign-in again from the app.');
      return;
    }
    // An opaque-origin form is trusted only after matching the active, random,
    // single-use state. A null Origin alone never authorizes a callback.
    const credential = result.get('credential');
    const accessToken = result.get('accessToken');
    if (!credential && !accessToken) {
      reply(res, 400, 'No Google credential received. Please try again.');
      return;
    }
    this.state = null; // Consume once before delivering the result through IPC.
    this.notify({ credential, accessToken });
    reply(res, 200, 'Google sign-in received. Return to Tomeva Admin to continue. You can close this tab.');
    this.stop();
  }

  stop() {
    clearTimeout(this.timeout);
    this.timeout = null;
    this.state = null;
    this.inProgress = false;
    if (this.server?.listening) this.server.close();
    this.server = null;
  }
}

module.exports = { OAuthFlow };
