import { api, useLoad } from "../components.js";

/** One address: get_normalized_balances, get_chain_address_info, transactions from API v2. */
export default {
  props: { address: String },
  setup(props) {
    const since = Date.now() - 1000;
    const balances = useLoad(() =>
      api.rpc("get_normalized_balances", { addresses: [props.address] }),
    );
    const chain = useLoad(
      async () =>
        (
          await api.rpc("get_chain_address_info", {
            addresses: [props.address],
            with_uxtos: false,
            with_last_txn_hashes: false,
          })
        )[0] ?? null,
    );
    const txs = useLoad(
      () =>
        api.v2Raw(`/v2/addresses/${encodeURIComponent(props.address)}/transactions`, {
          limit: 20,
          verbose: true,
        }),
      (v) => !v?.result?.length,
    );
    for (const s of [balances, chain, txs]) s.run();
    return { balances, chain, txs, since };
  },
  methods: {
    async more() {
      const cursor = this.txs.data.next_cursor;
      if (!cursor) return;
      const next = await api.v2Raw(
        `/v2/addresses/${encodeURIComponent(this.address)}/transactions`,
        {
          limit: 20,
          verbose: true,
          cursor,
        },
      );
      this.txs.data = { ...next, result: [...this.txs.data.result, ...next.result] };
    },
  },
  template: `
  <section>
    <h2 class="mono">{{ address }} <copy-button :text="address" label="copy" /></h2>
    <load-state :state="chain" v-slot="{ data }">
      <dl class="kv"><dt>{{ $t("address.mona") }}</dt><dd><amount :value="data.info.balance" /> MONA</dd></dl>
    </load-state>
  </section>
  <div class="cols">
    <section>
      <h3>{{ $t("address.balances") }}</h3>
      <load-state :state="balances" v-slot="{ data }">
        <table>
          <thead><tr><th>{{ $t("address.asset") }}</th><th class="r">{{ $t("address.quantity") }}</th></tr></thead>
          <tbody>
            <tr v-for="b in data" :key="b.asset">
              <td><asset-link :asset="b.asset" :longname="b.asset_longname" /> <span v-if="b.owner" class="badge">owner</span></td>
              <td class="r"><amount :value="b.normalized_quantity" /></td>
            </tr>
          </tbody>
        </table>
      </load-state>
    </section>
    <section>
      <h3>{{ $t("address.txs") }}</h3>
      <load-state :state="txs" v-slot="{ data }">
        <table>
          <tbody>
            <tr v-for="tx in data.result" :key="tx.tx_hash">
              <td><time-text :t="tx.block_time" /></td>
              <td><span class="badge">{{ tx.transaction_type }}</span></td>
              <td><tx-link :hash="tx.tx_hash" /></td>
            </tr>
          </tbody>
        </table>
        <button v-if="data.next_cursor" type="button" @click="more">{{ $t("state.more") }}</button>
      </load-state>
    </section>
  </div>
  <request-log :since="since" />`,
};
