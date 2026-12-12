'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createLeadsService } = require('./api/leadsService');

const ROOT_DIR = __dirname;

/**
 * Lightweight .env loader (no external dependencies required).
 */
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(ROOT_DIR, '.env'));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

const BLOCKED_PREFIXES = [
  '/.env',
  '/.git',
  '/.htaccess',
  '/api/',
  '/google-apps-script/',
  '/tests/',
  '/server.js',
  '/package.json',
  '/README.md'
];

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function readJsonBody(req, maxBytes = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  });
  res.end(payload);
}

function createAppServer(customService) {
  const leadsService = customService || createLeadsService();

  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    // API endpoints
    if (pathname.startsWith('/api/leads/')) {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed.' });
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (err.message === 'PAYLOAD_TOO_LARGE') {
          return sendJson(res, 413, { ok: false, error: 'Request payload too large.' });
        }
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON request.' });
      }

      const ip = getClientIp(req);

      try {
        if (pathname === '/api/leads/submit') {
          const result = await leadsService.submitLead(body, ip);
          return sendJson(res, result.status, result.body);
        }
        if (pathname === '/api/leads/verify-otp') {
          const result = await leadsService.verifyOtp(body);
          return sendJson(res, result.status, result.body);
        }
        if (pathname === '/api/leads/resend-otp') {
          const result = await leadsService.resendOtp(body, ip);
          return sendJson(res, result.status, result.body);
        }
        if (pathname === '/api/leads/cancel-session') {
          const result = leadsService.cancelSession(body);
          return sendJson(res, result.status, result.body);
        }
        return sendJson(res, 404, { ok: false, error: 'Endpoint not found.' });
      } catch {
        return sendJson(res, 500, { ok: false, error: 'An unexpected server error occurred.' });
      }
    }

    // Static file serving
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Method Not Allowed');
    }

    if (BLOCKED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix))) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }

    let safeRelPath = pathname === '/' ? '/index.html' : pathname;
    if (safeRelPath.endsWith('/')) {
      safeRelPath += 'index.html';
    }

    const filePath = path.resolve(ROOT_DIR, '.' + safeRelPath);
    if (!filePath.startsWith(ROOT_DIR)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden');
    }

    fs.stat(filePath, (statErr, stats) => {
      if (statErr || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });

      if (req.method === 'HEAD') {
        return res.end();
      }
      fs.createReadStream(filePath).pipe(res);
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const envKeys = [
    'TWILIO_ACCOUNT_SID',
    'TWILIO_AUTH_TOKEN',
    'TWILIO_VERIFY_SERVICE_SID',
    'APPS_SCRIPT_URL',
    'API_SHARED_SECRET'
  ];
  const envStatus = Object.fromEntries(
    envKeys.map((k) => [k, process.env[k] && !process.env[k].startsWith('YOUR_') ? 'CONFIGURED' : 'MISSING'])
  );
  console.log('[server] Env status:', JSON.stringify(envStatus));

  const server = createAppServer();
  server.listen(port, () => {
    console.log(`Signature Summit server listening on http://localhost:${port}`);
  });
}

module.exports = { createAppServer, loadEnvFile };
