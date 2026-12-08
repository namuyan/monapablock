import { api, useLoad } from "../components.js";
import uPlot from "../vendor/uPlot.esm.js";
import { ref } from "../vendor/vue.esm-browser.prod.js";

/**
 * One pair: get_market_details (price, open orders, last trades) and
 * get_market_price_history (hourly OHLC, drawn with uPlot).
 */
export default {
  props: { base: String, quote: String },
  setup(props) {
    const since = Date.now() - 1000;
    const days = ref(90);
    const details = useLoad(() =>
      api.rpc("get_market_details", { asset1: props.base, asset2: props.quote }),
    );
    const history = useLoad(() =>
      api.rpc("get_market_price_history", {
        asset1: props.base,
        asset2: props.quote,
        start_ts: Math.floor(Date.now() / 1000) - days.value * 86400,
      }),
    );
    details.run();
    history.run();
    return { details, history, days, since };
  },
  watch: {
    days() {
      this.history.run();
    },
    "history.status"(s) {
      if (s === "ok") this.$nextTick(() => this.draw());
    },
  },
  beforeUnmount() {
    this.plot?.destroy();
  },
  methods: {
    draw() {
      this.plot?.destroy();
      const el = this.$refs.chart;
      if (!el) return;
      // rows: [interval_time ms, open, high, low, close, vol, count, midline]
      const rows = this.history.data;
      const x = rows.map((r) => Number(r[0]) / 1000);
      const close = rows.map((r) => Number(r[4]));
      const vol = rows.map((r) => Number(r[5]));
      this.plot = new uPlot(
        {
          width: el.clientWidth || 600,
          height: 260,
          series: [
            {},
            { label: this.quote, stroke: "#2563eb", width: 2, points: { show: rows.length < 60 } },
            {
              label: `vol (${this.base})`,
              stroke: "#9ca3af",
              fill: "rgba(156,163,175,.25)",
              scale: "vol",
              paths: uPlot.paths.bars({ size: [0.6, 8] }),
            },
          ],
          axes: [{}, { scale: "y" }, { scale: "vol", side: 1, grid: { show: false } }],
          scales: { x: { time: true } },
        },
        [x, close, vol],
        el,
      );
    },
  },
  template: `
  <section>
    <h2><asset-link :asset="base" /> / <asset-link :asset="quote" /></h2>
    <load-state :state="details" v-slot="{ data }">
      <dl class="kv">
        <dt>{{ $t("market.price") }}</dt><dd><amount :value="data.price" /> {{ quote }}</dd>
        <dt>24h</dt><dd :class="Number(data.progression) > 0 ? 'up' : Number(data.progression) < 0 ? 'down' : ''">{{ data.progression }}%</dd>
      </dl>
    </load-state>
  </section>
  <section>
    <h3>{{ $t("market.chart") }}
      <select v-model.number="days" :aria-label="$t('market.days')">
        <option :value="7">7d</option><option :value="30">30d</option><option :value="90">90d</option>
        <option :value="365">1y</option><option :value="3650">10y</option>
      </select>
    </h3>
    <load-state :state="history" :empty-text="$t('market.noTrades')">
      <div ref="chart" class="chart"></div>
    </load-state>
  </section>
  <load-state :state="details" v-slot="{ data }">
    <div class="cols">
      <section v-for="side in [['bids', data.buy_orders], ['asks', data.sell_orders]]" :key="side[0]">
        <h3>{{ $t("market." + side[0]) }}</h3>
        <p v-if="side[1].length === 0" class="state empty">{{ $t("state.empty") }}</p>
        <table v-else>
          <thead><tr><th class="r">{{ $t("market.price") }}</th><th class="r">{{ $t("market.amount") }}</th><th class="r">{{ $t("market.total") }}</th></tr></thead>
          <tbody>
            <tr v-for="o in side[1]" :key="o.tx_hash ?? o.tx_index">
              <td class="r"><amount :value="o.price" /></td>
              <td class="r"><amount :q="o.amount" :divisible="data.base_asset_divisible" /></td>
              <td class="r"><amount :q="o.total" :divisible="data.quote_asset_divisible" /></td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
    <section>
      <h3>{{ $t("market.trades") }}</h3>
      <p v-if="data.last_trades.length === 0" class="state empty">{{ $t("market.noTrades") }}</p>
      <table v-else class="wide">
        <thead><tr><th>{{ $t("market.time") }}</th><th>{{ $t("market.type") }}</th><th class="r">{{ $t("market.price") }}</th><th class="r">{{ $t("market.amount") }}</th><th class="r">{{ $t("market.total") }}</th><th></th></tr></thead>
        <tbody>
          <tr v-for="tr in data.last_trades" :key="tr.match_id">
            <td><time-text :t="tr.block_time" /></td>
            <td :class="tr.type === 'BUY' ? 'up' : 'down'">{{ tr.type }}</td>
            <td class="r"><amount :value="tr.price" /></td>
            <td class="r"><amount :q="tr.amount" :divisible="data.base_asset_divisible" /></td>
            <td class="r"><amount :q="tr.total" :divisible="data.quote_asset_divisible" /></td>
            <td><addr-link :address="tr.source" short /></td>
          </tr>
        </tbody>
      </table>
    </section>
  </load-state>
  <request-log :since="since" />`,
};
