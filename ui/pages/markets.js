import { api, store, useLoad } from "../components.js";
import { normalizeQuantity } from "../lib/format.js";
import { byUpdate, pairKey, pairUpdates } from "../lib/markets.js";

/** Rows shown at a time. */
const PAGE = 30;

/** Messages read to find recently updated pairs (the API's maximum). */
const RECENT = 1000;

/**
 * get_markets_list per quote asset (MB_UI_MARKET_QUOTES; without quote_asset the API only
 * lists XMP and XMONA markets, as v9 did), merged for "all". Rows are ordered by their last
 * update seen in get_last_n_messages; pairs not seen there keep the API's order. The first
 * 30 are shown; more only when the operator allows it (MB_UI_BROWSE).
 */
export default {
  data: () => ({ quote: "", shown: PAGE }),
  setup() {
    const since = Date.now() - 1000;
    const state = { quote: "" };
    const list = useLoad(async () => {
      const quotes = state.quote ? [state.quote] : (store.config.market_quotes ?? []);
      const lists = await Promise.all(
        quotes.map((q) => api.rpc("get_markets_list", { quote_asset: q })),
      );
      const seen = new Set();
      const out = [];
      for (const m of lists.flat()) {
        const k = `${m.base_asset}/${m.quote_asset}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(m);
      }
      return out;
    });
    // optional: without it the API's order is kept
    const recent = useLoad(() => api.rpc("get_last_n_messages", { count: RECENT }).catch(() => []));
    list.run();
    recent.run();
    return { list, recent, state, store, since, normalizeQuantity };
  },
  computed: {
    quotes() {
      return store.config.market_quotes ?? [];
    },
    updates() {
      return pairUpdates(this.recent.data);
    },
    matching() {
      return byUpdate(this.list.data ?? [], this.updates);
    },
    rows() {
      return this.matching.slice(0, this.shown);
    },
    canMore() {
      return store.config.browse === true && this.rows.length < this.matching.length;
    },
  },
  methods: {
    updatedAt(m) {
      return this.updates.get(pairKey(m.base_asset, m.quote_asset))?.time ?? null;
    },
  },
  watch: {
    quote(q) {
      this.shown = PAGE;
      this.state.quote = q;
      this.list.run();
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
          <th>{{ $t("markets.updated") }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="m in rows" :key="m.base_asset + '/' + m.quote_asset">
            <td><a :href="'#/market/' + m.base_asset + '/' + m.quote_asset">{{ m.base_asset_longname || m.base_asset }} / {{ m.quote_asset }}</a></td>
            <td class="r"><amount :value="m.price" /></td>
            <td class="r" :class="Number(m.progression) > 0 ? 'up' : Number(m.progression) < 0 ? 'down' : ''">{{ m.progression }}%</td>
            <td class="r"><amount :value="normalizeQuantity(m.volume, !!m.quote_divisibility)" /></td>
            <td class="r"><amount :value="normalizeQuantity(m.supply, !!m.base_divisibility)" /></td>
            <td class="r"><amount :value="m.market_cap" /></td>
            <td class="small"><time-text v-if="updatedAt(m) !== null" :t="updatedAt(m)" /></td>
          </tr>
        </tbody>
      </table>
      <p class="muted small">{{ $t("markets.shown", { n: rows.length, total: matching.length }) }}{{ $t("markets.order") }}</p>
      <button v-if="canMore" type="button" @click="shown += 30">{{ $t("state.more") }}</button>
    </load-state>
    <p class="muted small"><link-text :text="$t('markets.moreInfo')" /></p>
  </section>
  <request-log :since="since" />`,
};
