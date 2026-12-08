import { api, useLoad } from "../components.js";
import { parseJson } from "../lib/json.js";
import { t } from "../messages.js";
import { reactive } from "../vendor/vue.esm-browser.prod.js";

const EXAMPLES = {
  is_ready: {},
  get_normalized_balances: { addresses: ["MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi"] },
  get_assets_info: { assetsList: ["XMP"] },
  get_asset_history: { asset: "DAMP" },
  get_monacard_info: { assets: ["DAMP"] },
  get_monacards: { tag: "DeAskMona", limit: 10 },
  get_markets_list: {},
  get_market_details: { asset1: "XMP", asset2: "MONA" },
  get_order_book_buysell: { buy_asset: "XMP", sell_asset: "MONA" },
  get_last_n_messages: { count: 10 },
  get_chain_address_info: { addresses: ["MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi"], with_uxtos: true },
  get_transaction_stats: {},
};

/** Any JSON-RPC method or API v2 GET, with the raw answer. */
export default {
  setup() {
    const since = Date.now() - 1000;
    const form = reactive({
      tab: "rpc",
      method: "get_assets_info",
      params: JSON.stringify(EXAMPLES.get_assets_info, null, 2),
      path: "/v2/assets/XMP",
      query: "verbose=true",
    });
    const result = useLoad(
      async () => {
        if (form.tab === "rpc") {
          let params;
          try {
            params = form.params.trim() === "" ? {} : parseJson(form.params);
          } catch {
            throw new Error(t("console.badJson"));
          }
          return api.rpc(form.method, params);
        }
        const q = Object.fromEntries(new URLSearchParams(form.query));
        const path = form.path.startsWith("/") ? form.path : `/${form.path}`;
        return api.v2Raw(path, q);
      },
      () => false,
    );
    return { form, result, since, examples: Object.keys(EXAMPLES) };
  },
  methods: {
    pick() {
      const ex = EXAMPLES[this.form.method];
      if (ex) this.form.params = JSON.stringify(ex, null, 2);
    },
  },
  template: `
  <section>
    <h2>{{ $t("console.title") }}</h2>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" :aria-selected="form.tab === 'rpc'" @click="form.tab = 'rpc'">{{ $t("console.rpc") }}</button>
      <button type="button" role="tab" :aria-selected="form.tab === 'v2'" @click="form.tab = 'v2'">{{ $t("console.v2") }}</button>
    </div>
    <form class="stack" @submit.prevent="result.run()">
      <template v-if="form.tab === 'rpc'">
        <label>{{ $t("console.method") }}
          <input v-model.trim="form.method" list="methods" class="mono" @change="pick">
          <datalist id="methods"><option v-for="m in examples" :key="m" :value="m" /></datalist>
        </label>
        <label>{{ $t("console.params") }}
          <textarea v-model="form.params" rows="6" class="mono" spellcheck="false"></textarea>
        </label>
      </template>
      <template v-else>
        <label>{{ $t("console.path") }} <input v-model.trim="form.path" class="mono"></label>
        <label>{{ $t("console.query") }} <input v-model.trim="form.query" class="mono"></label>
      </template>
      <div><button type="submit">{{ $t("console.send") }}</button></div>
    </form>
  </section>
  <section v-if="result.status !== 'idle'">
    <h3>{{ $t("console.result") }}</h3>
    <load-state :state="result" v-slot="{ data }"><json-view :value="data" /></load-state>
  </section>
  <request-log :since="since" />`,
};
