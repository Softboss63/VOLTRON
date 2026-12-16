import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { footballConfigured, footballRequest } from './football-provider.js';

export function widgetRouter(fixtures) {
  const router = Router();
  router.use(rateLimit({ windowMs: 60000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false }));
  router.get('/view/:id', (req, res) => {
    const fixture = fixtures.get(req.params.id);
    if (!footballConfigured()) return res.status(503).send('API-Football is not configured.');
    if (!fixture || fixture.sport !== 'soccer' || !/^\d+$/.test(String(fixture.footballId))) return res.status(404).send('Match details unavailable.');
    res.set('Cache-Control', 'no-store');
    res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Match details</title><style>body{margin:0;padding:12px;font:14px system-ui;background:#fff;color:#17333a}p{line-height:1.5}</style></head><body>
      <p>Official API-Sports match details. Data is cached for up to one hour to conserve the free-plan quota; this is not a live score stream.</p>
      <api-sports-widget data-type="config" data-sport="football" data-key="" data-url-football="/api/widgets/football/" data-theme="white" data-lang="en" data-refresh="3600" data-show-error="true" data-show-logos="true" data-game-tab="statistics"></api-sports-widget>
      <api-sports-widget data-type="game" data-game-id="${fixture.footballId}"></api-sports-widget>
      <script nonce="${res.locals.nonce}" type="module">document.querySelector('api-sports-widget[data-type="config"]').setAttribute('data-url-football', new URL('/api/widgets/football/', location.origin).href); import('https://widgets.api-sports.io/3.1.0/widgets.js').catch(() => { document.body.append('Match widget could not load. Please retry.'); });</script>
    </body></html>`);
  });
  router.get('/football/*', async (req, res) => {
    try {
      const endpoint = req.params[0];
      const parameter = endpoint === 'fixtures' ? 'id' : 'fixture';
      const id = req.query[parameter];
      if (!['fixtures','fixtures/events','fixtures/lineups','fixtures/statistics'].includes(endpoint) || typeof id !== 'string' || !/^\d+$/.test(id) || Object.keys(req.query).some(k => k !== parameter)) return res.status(400).json({ errors: { request: 'Only match details are supported.' }, response: [] });
      if (![...fixtures.values()].some(f => f.sport === 'soccer' && String(f.footballId) === id)) return res.status(404).json({ errors: { fixture: 'Load this fixture in Voltron first.' }, response: [] });
      const result = await footballRequest(`${endpoint}?${parameter}=${id}`);
      res.set('Cache-Control', 'private, max-age=60').json(result.payload);
    } catch { res.status(502).json({ errors: { provider: 'Match details unavailable.' }, response: [] }); }
  });
  return router;
}
