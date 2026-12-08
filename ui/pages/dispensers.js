import { api, store, useLoad } from "../components.js";
import { classifyInput } from "../lib/format.js";
import { thumbUrl } from "../lib/monacard.js";
import { reactive } from "../vendor/vue.esm-browser.prod.js";

/** Dispensers read at a time. */
const PAGE = 30;
const STATUSES = ["open", "all", "closed"];
/** core's dispenser status numbers */
const STATUS_NAMES = { 0: "open", 1: "open_empty_address", 10: "closed", 11: "closing" };

/**
 * Dispensers from API v2 (no JSON-RPC method of monapablock): the newest first, or those of one
 * asset or one address.
 *   /v2/dispensers?status=open&verbose=true
 *   /v2/assets/<asset>/dispensers?status=open&verbose=true
 *   /v2/addresses/<address>/dispensers?status=open&verbose=true
 * verbose=true adds the normalized quantities (give_quantity_normalized, satoshirate_normalized,
 * give_remaining_normalized) and asset_info. Pages continue with next_cursor, for one asset or
 * address, or for all when the operator allows it (MB_UI_BROWSE). Assets that are Monacards
 * (get_monacard_info, one call per page) get a tiny thumbnail.
 */
export default {
  props: { query: { type: Object, default: () => ({}) } },
  setup(props) {
    const since = Date.now() - 1000;
    const asset = props.query.asset || null;
    const address = props.query.address || null;
    const status = STATUSES.includes(props.query.status) ? props.query.status : "open";
    const filter = { q: address ?? asset ?? "", status };
    const path = address
      ? `/v2/addresses/${encodeURIComponent(address)}/dispensers`
      : asset
        ? `/v2/assets/${encodeURIComponent(asset)}/dispensers`
        : "/v2/dispensers";
    const params = { status, verbose: true, limit: PAGE };
    // asset -> card CID (null: not a card); thumbnails are optional, errors are ignored
    const cards = reactive({});
    const lookCards = async (rows) => {
      if (!store.config.thumb_base) return;
      const assets = [...new Set(rows.map((d) => d.asset))].filter((a) => !(a in cards));
      if (assets.length === 0) return;
      for (const a of assets) cards[a] = null;
      try {
        for (const c of await api.rpc("get_monacard_info", { assets })) cards[c.asset] = c.cid;
      } catch {
        // no thumbnails
      }
    };
    const list = useLoad(
      async () => {
        const v = await api.v2Raw(path, params);
        lookCards(v.result ?? []);
        return v;
      },
      (v) => !v?.result?.length,
    );
    list.run();
    return {
      list,
      filter,
      path,
      params,
      asset,
      address,
      store,
      since,
      STATUSES,
      cards,
      lookCards,
      thumbUrl,
    };
  },
  computed: {
    canMore() {
      const d = this.list.data;
      return (
        Boolean(d?.next_cursor) && (this.asset || this.address || store.config.browse === true)
      );
    },
  },
  methods: {
    go() {
      const q = new URLSearchParams();
      const text = this.filter.q.trim();
      if (text !== "") {
        const c = classifyInput(text, store.config.network);
        q.set(c.type === "address" ? "address" : "asset", c.value);
      }
      if (this.filter.status !== "open") q.set("status", this.filter.status);
      const s = q.toString();
      location.hash = s === "" ? "#/dispensers" : `#/dispensers?${s}`;
    },
    async more() {
      const cursor = this.list.data.next_cursor;
      if (!cursor) return;
      const next = await api.v2Raw(this.path, { ...this.params, cursor });
      this.list.data = { ...next, result: [...this.list.data.result, ...next.result] };
      this.lookCards(next.result ?? []);
    },
    statusName(n) {
      return STATUS_NAMES[n] ?? String(n);
    },
  },
  template: `
  <section>
    <h2>{{ $t("dispensers.title") }}</h2>
    <form class="inline" @submit.prevent="go">
      <label>{{ $t("dispensers.asset") }} / {{ $t("dispensers.address") }}
        <input v-model.trim="filter.q" size="28">
      </label>
      <label>{{ $t("dispensers.status") }}
        <select v-model="filter.status">
          <option value="open">{{ $t("dispensers.statusOpen") }}</option>
          <option value="all">{{ $t("dispensers.statusAll") }}</option>
          <option value="closed">{{ $t("dispensers.statusClosed") }}</option>
        </select>
      </label>
      <button type="submit">{{ $t("dispensers.search") }}</button>
      <a v-if="asset || address" href="#/dispensers" class="small">{{ $t("dispensers.clear") }}</a>
    </form>
    <p class="muted small">{{ $t("dispensers.hint") }}</p>
    <load-state :state="list" v-slot="{ data }">
      <table class="wide dispensers">
        <thead>
          <tr>
            <th>{{ $t("dispensers.asset") }}</th>
            <th class="r">{{ $t("dispensers.give") }}</th>
            <th class="r">{{ $t("dispensers.price") }}</th>
            <th class="r">{{ $t("dispensers.remaining") }}</th>
            <th>{{ $t("dispensers.status") }}</th>
            <th>{{ $t("dispensers.source") }}</th>
            <th>{{ $t("dispensers.opened") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in data.result" :key="d.tx_hash">
            <td class="asset-cell">
              <span v-if="store.config.thumb_base" class="mini-card">
                <img v-if="cards[d.asset]" :src="thumbUrl(cards[d.asset], store.config.thumb_base)" alt="" width="28" height="40" loading="lazy" decoding="async" @error="$event.target.remove()">
              </span>
              <asset-link :asset="d.asset" :longname="d.asset_info?.asset_longname" />
            </td>
            <td class="r"><amount :value="d.give_quantity_normalized" /></td>
            <td class="r"><amount v-if="d.satoshirate_normalized != null" :value="d.satoshirate_normalized" /><amount v-else :q="d.satoshirate" divisible /></td>
            <td class="r"><amount :value="d.give_remaining_normalized" /></td>
            <td><span class="badge">{{ statusName(d.status) }}</span></td>
            <td><addr-link :address="d.source" short /></td>
            <td><tx-link :hash="d.tx_hash" /> <span class="muted small mono">{{ d.block_index }}</span></td>
          </tr>
        </tbody>
      </table>
      <button v-if="canMore" type="button" @click="more">{{ $t("state.more") }}</button>
    </load-state>
    <p class="muted small"><link-text :text="$t('dispensers.moreInfo')" /></p>
  </section>
  <request-log :since="since" />`,
};
