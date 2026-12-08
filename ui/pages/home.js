import { api, store, useLoad } from "../components.js";
import { t } from "../messages.js";

/** Top: server status (GET /api/), the last blocks (API v2) and messages (get_last_n_messages). */
export default {
  setup() {
    const status = useLoad(() => api.status());
    const blocks = useLoad(() => api.v2("/v2/blocks", { limit: 10 }));
    const messages = useLoad(() => api.rpc("get_last_n_messages", { count: 30 }));
    for (const s of [status, blocks, messages]) s.run();
    const since = Date.now() - 1000;
    return { status, blocks, messages, store, t, since };
  },
  methods: {
    summary(m) {
      const parts = [];
      if (m.asset) parts.push(m.asset);
      if (m._quantity_normalized != null) parts.push(m._quantity_normalized);
      else if (m.quantity != null) parts.push(String(m.quantity));
      if (m.give_asset) parts.push(`${m.give_asset} → ${m.get_asset}`);
      if (m.action) parts.push(m.action);
      return parts.join(" ");
    },
  },
  template: `
  <section>
    <h2>{{ $t("home.status") }}</h2>
    <load-state :state="status" v-slot="{ data }">
      <dl class="kv">
        <dt>{{ $t("home.network") }}</dt><dd>{{ store.config.network }}</dd>
        <dt>{{ $t("home.tip") }}</dt>
        <dd>
          {{ data.body.counterblock_cur_block?.block_index }}
          <span :class="data.body.counterblock_caught_up ? 'ok' : 'warn'">
            {{ data.body.counterblock_caught_up ? $t("home.caughtUp") : $t("home.notCaughtUp") }}
          </span>
        </dd>
        <dt>{{ $t("home.core") }}</dt>
        <dd>
          {{ data.body["counterparty-server_ver"] }}
          <span :class="data.body['counterparty-server_caught_up'] ? 'ok' : 'warn'">
            {{ data.body["counterparty-server_caught_up"] ? $t("home.caughtUp") : $t("home.notCaughtUp") }}
          </span>
        </dd>
        <dt>monapablock</dt><dd>{{ data.body.counterblock_ver }}</dd>
      </dl>
      <p v-if="data.body.ERROR" class="warn">{{ data.body.ERROR }}（HTTP {{ data.status }}）</p>
    </load-state>
  </section>
  <div class="cols">
    <section>
      <h2>{{ $t("home.blocks") }}</h2>
      <load-state :state="blocks" v-slot="{ data }">
        <table>
          <thead><tr><th>#</th><th>{{ $t("market.time") }}</th><th class="r">tx</th></tr></thead>
          <tbody>
            <tr v-for="b in data" :key="b.block_index">
              <td class="mono">{{ b.block_index }}</td>
              <td><time-text :t="b.block_time" /></td>
              <td class="r">{{ b.transaction_count }}</td>
            </tr>
          </tbody>
        </table>
      </load-state>
    </section>
    <section>
      <h2>{{ $t("home.messages") }}</h2>
      <load-state :state="messages" v-slot="{ data }">
        <table>
          <thead><tr><th>index</th><th>category</th><th></th><th>block</th></tr></thead>
          <tbody>
            <tr v-for="m in [...data].reverse()" :key="m._message_index">
              <td class="mono">{{ m._message_index }}</td>
              <td><span class="badge">{{ m._category }}</span></td>
              <td>
                <asset-link v-if="m.asset" :asset="m.asset" :longname="m._asset_longname" />
                {{ summary(m).replace(m.asset ?? "", "") }}
                <tx-link v-if="m.tx_hash" :hash="m.tx_hash" />
              </td>
              <td class="mono">{{ m.block_index }}</td>
            </tr>
          </tbody>
        </table>
      </load-state>
    </section>
  </div>
  <section>
    <h2>{{ $t("home.features") }}</h2>
    <table class="wide">
      <thead>
        <tr>
          <th>{{ $t("home.path") }}</th><th>{{ $t("home.feature") }}</th><th>{{ $t("home.enabled") }}</th>
          <th>{{ $t("home.cors") }}</th><th>{{ $t("home.rate") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="f in store.config.features?.list ?? []" :key="f.id">
          <td class="mono">{{ f.path }}</td>
          <td>{{ $t("features." + f.id) }}</td>
          <td><span :class="f.enabled ? 'ok' : 'warn'">{{ f.enabled ? $t("home.on") : $t("home.off") }}</span></td>
          <td class="mono">{{ f.cors ?? $t("home.corsNone") }}</td>
          <td>{{ f.rate_limit == null ? $t("home.noLimit") : $t("home.rateValue", { n: f.rate_limit, s: store.config.features.window_s }) }}</td>
        </tr>
      </tbody>
    </table>
    <p class="muted small">{{ $t("home.corsNote") }}</p>
  </section>
  <request-log :since="since" />`,
};
