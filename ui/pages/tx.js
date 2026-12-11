import { api, useLoad } from "../components.js";
import { decodeTransaction } from "../lib/decode.js";
import { reactive } from "../vendor/vue.esm-browser.prod.js";

/** Read a transaction with counterparty-core (lib/decode.js): the TxParser replacement. */
export default {
  props: { input: { type: String, default: "" } },
  setup(props) {
    const since = Date.now() - 1000;
    const form = reactive({ text: props.input, as: "auto" });
    const result = useLoad(() => decodeTransaction(api, form.text, form.as));
    if (props.input) result.run();
    return { form, result, since };
  },
  methods: {
    read() {
      if (/^[0-9a-fA-F]{64}$/.test(this.form.text.trim()) && this.form.as !== "data") {
        location.hash = `#/tx/${this.form.text.trim().toLowerCase()}`;
      }
      this.result.run();
    },
    message(info) {
      return info?.unpacked_data ?? (info?.message_type ? info : null);
    },
  },
  template: `
  <section>
    <h2>{{ $t("tx.title") }}</h2>
    <p class="muted">{{ $t("tx.help") }}</p>
    <form @submit.prevent="read" class="stack">
      <textarea v-model.trim="form.text" rows="3" spellcheck="false" :placeholder="$t('tx.input')" class="mono"></textarea>
      <div class="inline">
        <label>{{ $t("tx.as") }}
          <select v-model="form.as">
            <option value="auto">{{ $t("tx.auto") }}</option>
            <option value="tx">{{ $t("tx.asTx") }}</option>
            <option value="raw">{{ $t("tx.asRaw") }}</option>
            <option value="data">{{ $t("tx.asData") }}</option>
          </select>
        </label>
        <button type="submit" :disabled="!form.text">{{ $t("tx.read") }}</button>
      </div>
    </form>
  </section>
  <section v-if="result.status !== 'idle'">
    <load-state :state="result" v-slot="{ data }">
      <template v-if="data.kind !== 'data'">
        <h3>{{ $t("tx.summary") }}</h3>
        <dl class="kv">
          <dt>{{ $t("tx.source") }}</dt><dd><addr-link :address="data.info.source" /></dd>
          <dt>{{ $t("tx.destination") }}</dt><dd><addr-link :address="data.info.destination" /><span v-if="!data.info.destination" class="muted">-</span></dd>
          <dt>{{ $t("tx.btc") }}</dt><dd><amount :value="data.info.btc_amount_normalized ?? data.info.btc_amount" /></dd>
          <dt>{{ $t("tx.fee") }}</dt><dd><amount :value="data.info.fee_normalized ?? data.info.fee" /></dd>
        </dl>
      </template>
      <h3>{{ $t("tx.message") }}</h3>
      <template v-if="message(data.info)">
        <p><span class="badge">{{ message(data.info).message_type }}</span> <span class="muted">id {{ message(data.info).message_type_id }}</span></p>
        <json-view :value="message(data.info).message_data" />
      </template>
      <p v-else class="state empty">{{ $t("tx.noMessage") }}</p>
      <template v-if="data.events && data.events.length">
        <h3>{{ $t("tx.events") }}</h3>
        <table class="wide">
          <tbody>
            <tr v-for="e in data.events" :key="e.event_index">
              <td class="mono">{{ e.event_index }}</td>
              <td><span class="badge">{{ e.event }}</span></td>
              <td><json-view :value="e.params" /></td>
            </tr>
          </tbody>
        </table>
      </template>
      <details><summary>{{ $t("tx.raw") }}</summary><json-view :value="data.info" /></details>
    </load-state>
  </section>
  <request-log :since="since" />`,
};
