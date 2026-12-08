import { api, store, useLoad } from "../components.js";
import { normalizeQuantity } from "../lib/format.js";

/** Rows shown at a time. */
const PAGE = 30;

/**
 * get_markets_list: every pair that has traded, with price, 24h change, volume. The first 30
 * are shown; more only when the operator allows it (MB_UI_BROWSE).
 */
export default {
  data: () => ({ quote: "", shown: PAGE }),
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
    matching() {
      return (this.list.data ?? []).filter(
        (m) => this.quote === "" || m.quote_asset === this.quote,
      );
    },
    rows() {
      return this.matching.slice(0, this.shown);
    },
    canMore() {
      return store.config.browse === true && this.rows.length < this.matching.length;
    },
  },
  watch: {
    quote() {
      this.shown = PAGE;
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
      <p class="muted small">{{ $t("markets.shown", { n: rows.length, total: matching.length }) }}</p>
      <button v-if="canMore" type="button" @click="shown += 30">{{ $t("state.more") }}</button>
    </load-state>
    <p class="muted small"><link-text :text="$t('markets.moreInfo')" /></p>
  </section>
  <request-log :since="since" />`,
};
