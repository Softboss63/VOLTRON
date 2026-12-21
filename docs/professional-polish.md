# Professional polish (2026-12-21)

Presentation only — no trading, booking or staking rule changed. The audit
that drove it lives with its before/after screenshots outside the repo.

- `src/polish.css` holds the design tokens (one type scale, four greens,
  three greys, 4–32px spacing, two radii) and the layout rules that spread
  the standard Auth and Accounting already set. `src/format.js` is the one
  money format (₦1,000, signed nets), the one date format (21 Dec, 21:00
  WAT; seconds only on the Trader clock) and the plain-copy filter that
  keeps env vars, vendor slugs and quotas out of server messages.
- One navigation element serves both widths: a sidebar on desktop, and on
  phones a top bar with the brand, sign-out and every page visible. There
  is one sport switch, one active item, and one refresh countdown in the
  header of every page except the Trader.
- Every page leads with the product and one quiet status line. Explanations
  sit in "Data and sources" / "Why the tiers look like this" disclosures,
  so the honesty stays without being the headline or repeating itself.
- The Trader pins live signals in a banner with the seconds left, gives RSI
  a gauge with the tier bands marked, and shows records as tables. A loss
  in "Last 10 settled" used to wear its tier's green; result owns the fill
  now and the tier only rings it.
- Slips are two-column ticket cards carrying the whole-ticket chance and
  what ₦1,000 returns, the ladder is a compact list, results are dense
  league rows, and history tables become stacked cards on phones.
- `suggestedUnitDetail` names whichever limit actually set the suggested
  stake, so the caption can't credit the wrong reason. The worker's
  `suggestedUnit` returns exactly what it returned before.

Left as recommendations, because they're features rather than polish:
read-only slips while signed out, a password visibility toggle, and a
forgot-password route.
