import { api, store, useLoad } from "../components.js";
import { ipfsUrl, parseMonacard, splitTags, utf8Bytes, v2Description } from "../lib/monacard.js";
import { ref } from "../vendor/vue.esm-browser.prod.js";

/**
 * One asset: get_assets_info, get_monacard_info, get_asset_extended_info, get_asset_history
 * (counterblock-compatible JSON-RPC) and the holders from API v2. The page may be opened by
 * longname (REALCOIN.2026); get_assets_info resolves it, and the other calls use the asset
 * name it returns (A12251241959069533326), as counterblock's get_asset_history and
 * get_asset_extended_info know assets by name only.
 */
export default {
  props: { asset: String },
  setup(props) {
    const since = Date.now() - 1000;
    const info = useLoad(
      async () => (await api.rpc("get_assets_info", { assetsList: [props.asset] }))[0] ?? null,
    );
    const name = () => info.data?.asset ?? props.asset;
    const card = useLoad(
      async () => (await api.rpc("get_monacard_info", { assets: [name()] }))[0] ?? null,
    );
    const ext = useLoad(() => api.rpc("get_asset_extended_info", { asset: name() }));
    const history = useLoad(() => api.rpc("get_asset_history", { asset: name(), reverse: true }));
    const holders = useLoad(() =>
      api.v2(`/v2/assets/${encodeURIComponent(name())}/balances`, {
        limit: 50,
        verbose: true,
        sort: "quantity:desc",
      }),
    );
    info.run().then(() => {
      if (info.status !== "ok") return;
      card.run();
      ext.run();
      holders.run();
      // MONA and XMP have no issuance history (counterblock answers KeyError)
      if (!["MONA", "XMP"].includes(info.data.asset)) history.run();
    });
    const copied = ref(false);
    const copy = async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        copied.value = true;
        setTimeout(() => {
          copied.value = false;
        }, 2000);
      } catch {
        // the text is selectable in the box
      }
    };
    return {
      info,
      card,
      ext,
      history,
      holders,
      since,
      parseMonacard,
      ipfsUrl,
      splitTags,
      store,
      v2Description,
      utf8Bytes,
      copied,
      copy,
    };
  },
  template: `
  <section>
    <h2>{{ asset }}</h2>
    <load-state :state="info" :empty-text="$t('asset.notFound')" v-slot="{ data }">
      <div class="asset-head">
        <load-state :state="card" quiet-empty v-slot="{ data: c }">
          <figure class="card">
            <card-image :cid="c.cid" :alt="c.name ?? asset" />
            <figcaption>
              <strong>{{ c.name }}</strong> <span v-if="c.source === 'v1'" class="badge">{{ $t("asset.v1") }}</span><br>
              <span class="muted">{{ $t("asset.cardOwner") }}: {{ c.owner }}</span><br>
              <template v-for="t in splitTags(c.tag)" :key="t"><a :href="'#/cards?tag=' + encodeURIComponent(t)" class="badge">{{ t }}</a> </template>
              <p>{{ c.desc }}</p>
              <p class="muted small">
                CID <code>{{ c.cid }}</code><br>{{ $t("asset.pin") }}: {{ c.pin_status ?? "-" }}
                <template v-if="ipfsUrl(c.cid, store.config.ipfs_gateway)"><br>
                  <a :href="ipfsUrl(c.cid, store.config.ipfs_gateway)" target="_blank" rel="noopener">{{ $t("asset.fullImage") }}</a>
                </template>
              </p>
            </figcaption>
          </figure>
        </load-state>
        <dl class="kv">
          <dt>asset</dt><dd class="mono">{{ data.asset }}</dd>
          <dt v-if="data.asset_longname">longname</dt><dd v-if="data.asset_longname">{{ data.asset_longname }}</dd>
          <dt>{{ $t("asset.issuer") }}</dt><dd><addr-link :address="data.issuer" /></dd>
          <dt>{{ $t("asset.owner") }}</dt><dd><addr-link :address="data.owner" /></dd>
          <dt>{{ $t("asset.supply") }}</dt><dd><amount :q="data.supply" :divisible="data.divisible" /></dd>
          <dt>{{ $t("asset.divisible") }}</dt><dd>{{ data.divisible ? $t("asset.yes") : $t("asset.no") }}</dd>
          <dt>{{ $t("asset.locked") }}</dt><dd>{{ data.locked ? $t("asset.yes") : $t("asset.no") }}</dd>
          <dt>{{ $t("asset.flags") }}</dt>
          <dd>
            <span class="badge" v-if="!data.listed">delisted</span>
            <span class="badge" v-if="!data.reassignable">non-reassignable</span>
            <span class="badge" v-if="!data.vendable">non-vendable</span>
            <span class="badge" v-if="!data.fungible">non-fungible</span>
            <span v-if="data.listed && data.reassignable && data.vendable && data.fungible" class="muted">-</span>
          </dd>
          <dt>{{ $t("asset.description") }}</dt>
          <dd><pre class="desc">{{ data.description }}</pre></dd>
        </dl>
      </div>
      <section v-if="card.status === 'ok' && card.data && card.data.source === 'v1'" class="note">
        <h3>{{ $t("asset.v1Title") }}</h3>
        <p>{{ $t("asset.v1Text") }}</p>
        <p class="small">{{ $t("asset.v1Owner", { owner: data.owner }) }}</p>
        <p class="small muted">{{ $t("asset.v1Json", { n: utf8Bytes(v2Description(card.data)) }) }}</p>
        <pre class="desc">{{ v2Description(card.data) }}</pre>
        <button type="button" @click="copy(v2Description(card.data))">{{ copied ? $t("asset.v1Copied") : $t("asset.v1Copy") }}</button>
      </section>
      <load-state :state="ext" quiet-empty v-slot="{ data: x }">
        <h3>{{ $t("asset.extinfo") }}（{{ x.info_status }}）</h3>
        <json-view :value="x" />
      </load-state>
    </load-state>
  </section>
  <div class="cols" v-if="info.status === 'ok'">
    <section>
      <h3>{{ $t("asset.holders") }}</h3>
      <load-state :state="holders" v-slot="{ data }">
        <table>
          <tbody>
            <tr v-for="b in data" :key="b.address + (b.utxo ?? '')">
              <td><addr-link :address="b.address ?? b.utxo" short /></td>
              <td class="r"><amount :value="b.quantity_normalized" /></td>
            </tr>
          </tbody>
        </table>
      </load-state>
    </section>
    <section v-if="history.status !== 'idle'">
      <h3>{{ $t("asset.history") }}</h3>
      <load-state :state="history" v-slot="{ data }">
        <table>
          <tbody>
            <tr v-for="h in data" :key="h.at_block + h.type">
              <td><time-text :t="h.at_block_time" /></td>
              <td><span class="badge">{{ h.type }}</span></td>
              <td class="r"><amount v-if="h.total_issued_normalized != null" :value="h.total_issued_normalized" /></td>
            </tr>
          </tbody>
        </table>
      </load-state>
    </section>
  </div>
  <request-log :since="since" />`,
};
