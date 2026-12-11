import { api, useLoad } from "../components.js";
import { parseJson } from "../lib/json.js";
import { RPC_METHODS } from "../lib/rpc-methods.js";
import { t } from "../messages.js";
import { reactive, ref } from "../vendor/vue.esm-browser.prod.js";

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

/** Used when core's /v2/routes cannot be read. */
const V2_FALLBACK = [
  "/v2/",
  "/v2/blocks",
  "/v2/blocks/last",
  "/v2/blocks/<int:block_index>",
  "/v2/transactions/<tx_hash>",
  "/v2/transactions/info",
  "/v2/transactions/unpack",
  "/v2/addresses/<address>/balances",
  "/v2/addresses/<address>/transactions",
  "/v2/assets",
  "/v2/assets/<asset>",
  "/v2/assets/<asset>/balances",
  "/v2/orders",
  "/v2/dispensers",
  "/v2/events",
];

/** core's API v2 routes ({ path: { description, args } }), read once per page load. */
let routesPromise = null;
function loadRoutes() {
  routesPromise ??= api
    .v2("/v2/routes")
    .then((r) => (r && typeof r === "object" ? r : {}))
    .catch(() => Object.fromEntries(V2_FALLBACK.map((p) => [p, { description: "", args: [] }])));
  return routesPromise;
}

/** A method's or route's description and parameters (name, type, required, default, text). */
const ArgTable = {
  props: { description: { type: String, default: "" }, args: { type: Array, default: () => [] } },
  template: `
  <div class="muted small">
    <p v-if="description">{{ description }}</p>
    <table v-if="args && args.length" class="args">
      <thead>
        <tr>
          <th>{{ $t("console.argName") }}</th>
          <th>{{ $t("console.argType") }}</th>
          <th>{{ $t("console.required") }}</th>
          <th>{{ $t("console.default") }}</th>
          <th>{{ $t("console.argDesc") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="a in args" :key="a.name">
          <td class="mono">{{ a.name }}</td>
          <td class="mono">{{ a.type ?? "" }}</td>
          <td>{{ a.required ? $t("console.yes") : "" }}</td>
          <td class="mono">{{ a.default ?? "" }}</td>
          <td>{{ a.description ?? "" }}</td>
        </tr>
      </tbody>
    </table>
  </div>`,
};

/** Any JSON-RPC method or API v2 GET, with the raw answer. */
export default {
  components: { ArgTable },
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
    const routes = ref({});
    loadRoutes().then((r) => {
      routes.value = r;
    });
    return { form, result, since, routes, methodNames: Object.keys(RPC_METHODS).sort() };
  },
  computed: {
    /** The typed JSON-RPC method's description and parameters. */
    rpcMethod() {
      return RPC_METHODS[this.form.method] ?? null;
    },
    paths() {
      return Object.keys(this.routes)
        .filter((p) => !p.includes("/compose") && p !== "/v2/routes")
        .sort();
    },
    /** The route the typed path matches (placeholders like <asset> match one segment). */
    route() {
      const typed = this.form.path.split("?")[0].replace(/\/+$/, "") || "/v2";
      for (const [p, info] of Object.entries(this.routes)) {
        const re = new RegExp(
          `^${p
            .replace(/\/+$/, "")
            .replace(/<[^>]+>/g, "[^/]+")
            .replace(/[.]/g, "\\.")}$`,
        );
        if (re.test(typed)) return { path: p, ...info };
      }
      return null;
    },
  },
  methods: {
    pickPath() {
      // a path with placeholders: select the first one so it can be typed over
      const m = /<[^>]+>/.exec(this.form.path);
      if (m) {
        this.$nextTick(() => {
          const el = this.$refs.path;
          el?.focus();
          el?.setSelectionRange(m.index, m.index + m[0].length);
        });
      }
    },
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
          <input v-model.trim="form.method" list="methods" class="mono" autocomplete="off" @change="pick">
          <datalist id="methods"><option v-for="m in methodNames" :key="m" :value="m" /></datalist>
        </label>
        <arg-table v-if="rpcMethod" :description="rpcMethod.description" :args="rpcMethod.args" />
        <label>{{ $t("console.params") }}
          <textarea v-model="form.params" rows="6" class="mono" spellcheck="false"></textarea>
        </label>
      </template>
      <template v-else>
        <label>{{ $t("console.path") }}
          <input ref="path" v-model.trim="form.path" list="v2paths" class="mono" autocomplete="off" @change="pickPath">
          <datalist id="v2paths"><option v-for="p in paths" :key="p" :value="p" /></datalist>
        </label>
        <arg-table v-if="route" :description="route.description" :args="route.args" />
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
