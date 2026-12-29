# dsh-account-glance

English | [中文](README.zh.md)

<p align="center">
  <img src="assets/card.png" alt="Two-column account card in light and dark themes, with a green off-peak background and an amber peak background" width="624">
  <br>
  <sub>Off-peak and peak rates in light and dark themes. All figures are examples.</sub>
</p>

The card sits directly above **Account / Settings** in the DSH Web GUI sidebar.
A soft green background indicates off-peak pricing. Amber indicates peak pricing.

| Area | Content |
| --- | --- |
| Left | **DeepSeek balance** from `/user/balance` using the host-held API key. Hover over the amount to see the source or use the refresh button beside the account label to request a new probe. |
| Right | **Current rate and countdown** to the next switch, based on Beijing time. Hover for the scheduling rules. |
| Bottom | **Today's estimated spend**, token count and calls. |

Pricing follows the **model only**, never the provider route: the same model costs the same on `ali`,
`vstec`, or `deepseek-official`. A model id containing `deepseek` (case-insensitive) uses DeepSeek's
published CNY table — flash and other DeepSeek models take the flash row, ids containing `v4-pro` take
the v4-pro row; non-DeepSeek models (`qwen`, `kimi`, `gpt`, ...) are not priced.

The countdown follows DeepSeek's official schedule (Beijing time, UTC+8 all year): **peak** is
Monday–Friday `09:00–12:00` and `14:00–18:00` at full price; **every other hour** (nights and weekends)
plus **every Chinese statutory public holiday in full** is billed at **50% off**. Flash list prices are
cache-miss input 1 / 2, cache hit 0.02 / 0.04, output 4 / 8 CNY per million tokens (off-peak / peak).
The countdown switches to seconds for the final minute.

> This is an estimate that applies DeepSeek's published list price to the model. A third-party provider
> (such as Alibaba Cloud Bailian or a `vstec` relay) may bill on its own schedule or discounts — the real
> invoice wins.

## Install

Needs **DSH 0.2.0-rc.1 or newer**. v1.6.4 supports the DSH 0.4.x compatibility check and the host’s React 18.2+ or 19 runtime. No other plugin, no dependencies, no build step.

```bash
git clone https://github.com/faith372/dsh-account-glance.git
dsh plugin --profile desktop add link:./dsh-account-glance
```

The Plugins page also accepts the repository URL in its **Add plugin** dialog. Installing by hand: put
the source at `<profile>\plugins\dsh-account-glance\`, add the package to both `dependencies` and
`dsh.profile.bundles`, then link it into `node_modules` (or run `pnpm install`). Do **not** add
`account-glance` to `cordis.patch.yml` yourself — the package ships that row.

**Upgrading from 1.5.x to 1.6.2:** today's estimated spend is now priced from the model (any DeepSeek
model id, whatever provider route serves it), and the amount already stored as 0 for today is backfilled
from today's session logs. Restart DSH (or toggle this row off and on in the Plugins page) and refresh
the page once; the backfill is read-only and never rewrites older days. From earlier versions it is the
same step — 1.4.0 introduced the host half.

## Turning it on and off

Sidebar **Plugins** icon → **Installed** → **dsh-account-glance**: the card switch toggles the whole
bundle, the row switch toggles this card. Instant — no restart, no refresh — and turning it off brings
dsh-usage's own glance card back.

## Where the numbers come from

Both data sources live in this plugin's own host half and are served over loopback-only routes
(`api/dsh-account-glance/overview`, `.../refresh`); the API key never reaches the browser.

- **Balance** — `GET https://api.deepseek.com/user/balance`, with the key resolved from the DSH
  credential store (pi-ai record → configured env reference → ambient env). No probe value falls back to
  the `account` Remote (Settings → Account & balance). A route pointed at a reseller is reported as
  unsupported rather than probed with the official endpoint; a failure keeps the last good number and
  flags the row.
- **Today's usage** — folded from the session event stream into a small per-day ledger at
  `<DSH_HOME>/account-glance/ledger.json` (atomic write, 180-day retention), keyed by **Beijing date**.
  Live folds use the `assistant/message` event's own time (falling back to arrival time only when it is
  missing), so a delayed event cannot land in the wrong day or peak / off-peak column.
- **Spend (estimated)** is priced per call from its **model and instant, independent of provider / route**:
  - a model id containing `deepseek` (e.g. `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash-1017`,
    `deepseek-v4.1-flash`, `deepseek-v4-pro-0813`) uses DeepSeek's published CNY table: ids containing
    `v4-pro` take the v4-pro row, every other DeepSeek model takes the flash row;
  - non-DeepSeek models (`qwen`, `kimi`, `gpt`, ...) still count tokens and calls at cost 0. A mixed
    ledger sums only the priced models; the figure is an estimate, not an official bill: it excludes
    promotions, vouchers and plans, so the real bill may differ;
  - on the card the amount is prefixed with `≈` (or `≥` when some calls are unpriced, or the line says
    “unpriced” when nothing is priced).
- **Upgrade backfill** — at startup the host reads today's session logs through `sessionQuery` (only
  sessions written today are scanned) and folds today's `assistant/message` events again by their own
  timestamps, so today's amount stored as `cost: 0` before the upgrade is filled in. The backfill is
  idempotent, replaces only today and leaves older days untouched. If a session log is unreadable, the
  readable buckets still reprice and the unreadable bucket keeps its stored value; the overview marks
  `usage.today.backfill.complete: false` (the amount tooltip says so) and retries after 2s / 5s / 15s.
- **Model price overrides** (optional) — `<DSH_HOME>/account-glance/pricing.json` overrides or adds CNY
  per-million-token prices by exact model id without editing the package, still with no provider key.
  Under `models`, write `cacheHit` / `inputMiss` / `output` as a non-negative number (same in both
  columns) or `{ "offPeak": 1, "peak": 2 }`; missing fields inherit the built-in row. For example:

  ```json
  {
    "models": {
      "deepseek-v4.1-flash-1214": { "output": 12 }
    }
  }
  ```

  The id is matched exactly, so a non-DeepSeek model can be priced too. The file is read on the next
  start / reload. Invalid JSON or a file with no usable field is ignored as a whole and the built-in
  table stays in effect.
- **Read retries** — when the page's overview read fails (for example right after a hot reload, before
  the host half has mounted), it retries after 2s / 5s / 15s and recovers as soon as the host answers,
  instead of waiting for the 60-second poll.
- **Holidays** — the official schedule bills Chinese public holidays as whole off-peak days. The table
  ships 2026 from the official notice and 2027 derived; a later year needs no release, only a file in the
  data directory:

  ```json
  { "holidays": ["2027-01-01", "2027-02-05"] }
  ```

  Written to `<DSH_HOME>/account-glance/holidays.json` it is merged into the built-in table at startup
  (`{ "replace": true, "holidays": [...] }` swaps the built-in table out instead — a replace file must
  then list every date you still need, including years the package already ships). The host applies it
  and serves the effective calendar to the card, so the badge and the ledger's cost column always agree.
- `@linxin666/dsh-usage` is **optional**: install it and nothing breaks — this card still reads its own
  route first, its glance card stays hidden, and its settings and usage pages keep working.

Probing is a read-only account query: no prompt, no tokens, no credit.

## Verify

```bash
npm test    # node test/verify.mjs && node test/host-verify.mjs
```

Both suites run offline. The client suite boots the shipped `lib/client.js` against React / DOM
stand-ins: seat and cadence, the probe outranking the account wallet, the fallback identity, the
DeepSeek peak clock's eight boundary cases (statutory holidays included), the 15-second deadline, the
refresh button, short-retry recovery, the partial-backfill tooltip, the degradation paths, and the
dsh-usage fallback. The host suite covers the clock and price book — the shipped holiday calendar, the
2027 derived dates, the per-profile holiday override in merge, replace and malformed form, model-id
matching, the flash / v4-pro rows, equal pricing for one model across providers, `pricing.json`
overrides and bad input, event-time bucketing, and partial-backfill marking/retry — plus the ledger,
credential resolution and probe shapes, the origin guard, session folding, today's backfill, the route
fence, persistence across a restart, and the entry point.

## Known limitations

- Hiding dsh-usage's glance card relies on its `data-dsh-plugin="usage"` / `data-dsh-part="foot-card"`
  attributes; if it renames them, both cards appear (nothing breaks).
- The balance belongs to the DeepSeek account the configured key belongs to — swap the key, swap the number.
- Amounts are **estimates**: only model ids containing `deepseek` are priced (from DeepSeek's official
  list prices); `qwen`, `kimi`, `gpt` and other models show tokens and calls only. The same DeepSeek
  model has the same price on every provider / route and does not reflect a third-party relay's or
  Bailian's own discounts or busy hours; the figure excludes promotions / plans and may differ from the
  real bill.
- The clock always uses DeepSeek's official peak / off-peak rules (Chinese public holidays are off-peak
  all day); it does not follow a third-party provider's own busy / idle schedule.
- `pricing.json` keys are exact model ids (no wildcards) and a change takes effect on the next restart
  or plugin reload.
- With dsh-usage installed too, both plugins keep their own ledger (this one buckets days by Beijing date,
  dsh-usage by host-local date), so the two totals can differ slightly.
- The built-in holiday table quotes 2026 (国办发明电〔2025〕7号) and **derives** 2027 — the statutory dates
  come from the lunar calendar, the bridge days follow the 2025/2026 pattern — so 2027 can shift when the
  official notice lands. Correct it in the package, or per profile through `holidays.json` (see above).
- The card hides while the sidebar is collapsed to its 56 px rail, matching the shell's own foot area.

## License

MIT — except `lib/host/*` and `lib/index.js`, adapted from
[`@linxin666/dsh-usage`](https://github.com/zhu1090093659/dsh-web) v0.4.4 (Apache-2.0). See
[`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) and [`LICENSE-APACHE`](LICENSE-APACHE).
