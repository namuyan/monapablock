import { api, store, useLoad } from "../components.js";
import { normalizeQuantity } from "../lib/format.js";

/** get_markets_list: every pair that has traded, with price, 24h change, volume. */
export default {
  data: () => ({ quote: "" }),
  setup() {
    const since = Date.now() - 1000;
    const list = useLoad(() => api.rpc("get_markets_list", {}));
    list.run();
    return { list, store, since, normalizeQuantity };
  },
  computed: {
    quotes() {
      const s = new Set((this.list.data ?? []).map((m) => m.quote_asset));
      return [...s].sort();
    },
    rows() {
      return (this.list.data ?? []).filter(
        (m) => this.quote === "" || m.quote_asset === this.quote,
      );
    },
  },
  template: `
  <section>
    <h2>{{ $t("markets.title") }}</h2>
    <label class="inline">{{ $t("markets.quote") }}
      <select v-model="quote">
        <option value="">{{ $t("markets.all") }}</option>
        <option v-for="q in quotes" :key="q" :value="q">{{ q }}</option>
      </select>
    </label>
    <load-state :state="list">
      <table class="wide">
        <thead><tr>
          <th>{{ $t("markets.pair") }}</th><th class="r">{{ $t("markets.price") }}</th>
          <th class="r">{{ $t("markets.change") }}</th><th class="r">{{ $t("markets.volume") }}</th>
          <th class="r">{{ $t("markets.supply") }}</th><th class="r">{{ $t("markets.cap") }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="m in rows" :key="m.base_asset + '/' + m.quote_asset">
            <td><a :href="'#/market/' + m.base_asset + '/' + m.quote_asset">{{ m.base_asset_longname || m.base_asset }} / {{ m.quote_asset }}</a></td>
            <td class="r"><amount :value="m.price" /></td>
            <td class="r" :class="Number(m.progression) > 0 ? 'up' : Number(m.progression) < 0 ? 'down' : ''">{{ m.progression }}%</td>
            <td class="r"><amount :value="normalizeQuantity(m.volume, !!m.quote_divisibility)" /></td>
            <td class="r"><amount :value="normalizeQuantity(m.supply, !!m.base_divisibility)" /></td>
            <td class="r"><amount :value="m.market_cap" /></td>
          </tr>
        </tbody>
      </table>
    </load-state>
    <p class="muted small"><link-text :text="$t('markets.moreInfo')" /></p>
  </section>
  <request-log :since="since" />`,
};
