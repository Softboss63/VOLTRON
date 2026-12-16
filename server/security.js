import helmet from 'helmet';
import { randomBytes } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';

export function secureApp(app) {
  const production = process.env.NODE_ENV === 'production';
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.locals.nonce = randomBytes(18).toString('base64');
    next();
  });
  app.use(helmet({
    strictTransportSecurity: production ? { maxAge: 31536000, includeSubDomains: false } : false,
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], baseUri: ["'none'"], formAction: ["'self'"],
      frameAncestors: ["'self'"], connectSrc: ["'self'"],
      scriptSrc: ["'self'", (req, res) => req.path.startsWith('/api/widgets/view/')
        ? "'nonce-" + res.locals.nonce + "' https://widgets.api-sports.io" : "'nonce-" + res.locals.nonce + "'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      upgradeInsecureRequests: production ? [] : null,
    } },
  }));
  app.use((req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    let path;
    try { path = decodeURIComponent(req.path); }
    catch { return res.sendStatus(400); }
    if (path.split('/').some(segment => segment.startsWith('.')) ||
        /^\/(server|src|node_modules)(\/|$)|\.(?:pem|key|sql|log|bak|map)$/i.test(path)) {
      return res.sendStatus(404);
    }
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    const scheme = production ? 'https' : req.protocol;
    if ((origin && origin !== scheme + '://' + req.get('host')) ||
        ['cross-site', 'same-site'].includes(req.get('sec-fetch-site'))) {
      return res.status(403).json({ error: 'Use Voltron directly to make changes.' });
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.get('content-type') || '')) {
      return res.status(415).json({ error: 'JSON required.' });
    }
    next();
  });
  // A live board makes one request per fixture every 30 seconds.
  app.use('/api', rateLimit({ windowMs: 60000, limit: 900, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many requests. Retry shortly.' } }));
  app.use('/api', rateLimit({ windowMs: 60000, limit: 90, skip: req => ['GET', 'HEAD'].includes(req.method),
    message: { error: 'Too many changes. Retry shortly.' } }));
}

export function apiError(error, _req, res, next) {
  if (res.headersSent) return next(error);
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  if (status >= 500) {
    console.error('Voltron request failed:', status, error.code || 'internal');
    return res.status(status).json({ error: 'Service temporarily unavailable. Please retry.' });
  }
  const message = error.type === 'entity.parse.failed' ? 'Invalid JSON.' :
    error.type === 'entity.too.large' ? 'Request too large.' :
    error.type || error instanceof URIError ? 'Invalid request.' : error.message;
  res.status(status).json({ error: message });
}
