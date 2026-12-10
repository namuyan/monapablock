import { ApiError, MonapaClient } from "./lib/client.js";
import { assetLabel, formatTime, groupDigits, normalizeQuantity, shortHash } from "./lib/format.js";
import { stringifyJson } from "./lib/json.js";
import { thumbUrl } from "./lib/monacard.js";
import { t } from "./messages.js";
import { reactive } from "./vendor/vue.esm-browser.prod.js";

/**
 * Shared state and the small components every page uses. A page loads data with useLoad()
 * and shows it inside <load-state>, which renders the loading, empty and error states the
 * same way everywhere.
 */

/** Settings from /ui/config.json and the requests made since the page was opened. */
export const store = reactive({
  config: {
    network: "mainnet",
    version: "",
    api_base: "",
    rpc_path: "/api/",
    v2: true,
    ipfs_gateway: null,
    thumb_base: null,
    market_quotes: ["XMP", "MPYEN", "MONANA"],
  },
  /** @type {import("./lib/client.js").RequestRecord[]} */
  requests: [],
});

export const api = new MonapaClient({
  onRequest: (r) => {
    const i = store.requests.findIndex((x) => x.id === r.id);
    if (i < 0) store.requests.unshift({ ...r });
    else store.requests[i] = { ...r };
    if (store.requests.length > 50) store.requests.length = 50;
  },
});

export async function loadConfig() {
  try {
    const res = await fetch("config.json");
    if (res.ok) Object.assign(store.config, await res.json());
  } catch {
    // keep the defaults
  }
  api.rpcPath = store.config.rpc_path;
  // a copy of ui/ on another static host points at monapablock with "api_base" in config.json
  api.base = (store.config.api_base ?? "").replace(/\/+$/, "");
}

/** A user-facing sentence for an error (ApiError or other). */
export function errorText(e) {
  if (!(e instanceof ApiError)) return `${t("error.input")} ${e?.message ?? e}`;
  if (e.kind === "network")
    return e.message === "timeout" ? t("error.timeout") : t("error.network");
  if (e.kind === "parse") return t("error.parse");
  if (e.kind === "http") {
    if (e.status === 429) return t("error.http429", { s: e.retryAfter ?? 30 });
    if (e.status === 525) return t("error.http525");
    if (e.status === 502 || e.status === 503 || e.status === 504) return t("error.http502");
    if (e.status === 404) return t("error.http404");
    return t("error.http", { status: e.status });
  }
  if (e.code === -32601) return t("error.rpc32601");
  if (e.code === -32602) return t("error.rpc32602");
  return t("error.rpc");
}

/**
 * Load data for a page: `state.status` is "loading", "ok", "empty" or "error".
 * @param {() => Promise<unknown>} fn
 * @param {(v: unknown) => boolean} [isEmpty]
 */
export function useLoad(fn, isEmpty = defaultEmpty) {
  const state = reactive({ status: "idle", data: null, error: null, run: null });
  state.run = async () => {
    state.status = "loading";
    state.error = null;
    try {
      const data = await fn();
      state.data = data;
      state.status = isEmpty(data) ? "empty" : "ok";
    } catch (e) {
      state.error = e;
      state.status = "error";
    }
  };
  return state;
}

function defaultEmpty(v) {
  return v === null || v === undefined || v === false || (Array.isArray(v) && v.length === 0);
}

export const LoadState = {
  props: {
    state: { type: Object, required: true },
    emptyText: { type: String, default: "" },
    /** Show nothing (instead of "no data") when empty: for optional parts of a page. */
    quietEmpty: { type: Boolean, default: false },
  },
  setup() {
    return { errorText, t };
  },
  template: `
    <div v-if="state.status === 'loading' || state.status === 'idle'" class="state loading" role="status">
      <span class="spinner" aria-hidden="true"></span>{{ t("state.loading") }}
    </div>
    <div v-else-if="state.status === 'error'" class="state error" role="alert">
      <p class="error-title">{{ errorText(state.error) }}</p>
      <p v-if="state.error?.message" class="error-message">{{ state.error.message }}</p>
      <details v-if="state.error?.code != null || state.error?.status != null || state.error?.data">
        <summary>{{ t("error.detail") }}</summary>
        <dl class="kv">
          <template v-if="state.error.status != null"><dt>HTTP</dt><dd>{{ state.error.status }}</dd></template>
          <template v-if="state.error.code != null"><dt>{{ t("error.code") }}</dt><dd>{{ state.error.code }}</dd></template>
        </dl>
        <json-view v-if="state.error.data" :value="state.error.data" />
      </details>
      <button type="button" @click="state.run()">{{ t("state.retry") }}</button>
    </div>
    <template v-else-if="state.status === 'empty' && quietEmpty"></template>
    <div v-else-if="state.status === 'empty'" class="state empty">{{ emptyText || t("state.empty") }}</div>
    <slot v-else :data="state.data"></slot>`,
};

export const JsonView = {
  props: { value: { required: true }, open: { type: Boolean, default: false } },
  setup() {
    return { stringifyJson };
  },
  template: `<pre class="json">{{ stringifyJson(value, 2) }}</pre>`,
};

export const CopyButton = {
  props: { text: { type: String, required: true }, label: { type: String, default: "" } },
  data: () => ({ done: false }),
  methods: {
    async copy() {
      try {
        await navigator.clipboard.writeText(this.text);
        this.done = true;
        setTimeout(() => {
          this.done = false;
        }, 1500);
      } catch {
        // clipboard not allowed (http): nothing to do
      }
    },
  },
  setup() {
    return { t };
  },
  template: `<button type="button" class="small" @click="copy">{{ done ? t("req.copied") : (label || t("req.copy")) }}</button>`,
};

/** The requests this page made, with their timing and a curl line to copy. */
export const RequestLog = {
  props: { since: { type: Number, default: 0 } },
  setup() {
    return { store, t, curl: MonapaClient.curl };
  },
  computed: {
    items() {
      return store.requests.filter((r) => r.startedAt >= this.since);
    },
  },
  template: `
    <details class="requests">
      <summary>{{ t("req.title") }}（{{ items.length }}）</summary>
      <p v-if="items.length === 0" class="muted">{{ t("req.none") }}</p>
      <ul>
        <li v-for="r in items" :key="r.id" :class="{ failed: r.error }">
          <span class="badge">{{ r.kind === "rpc" ? "RPC" : r.method }}</span>
          <code>{{ r.label }}</code>
          <span class="muted">{{ r.status ?? "…" }} {{ r.ms != null ? r.ms + " ms" : "" }}</span>
          <copy-button :text="curl(r)" />
          <pre v-if="r.body" class="json small">{{ r.body }}</pre>
        </li>
      </ul>
    </details>`,
};

export const AssetLink = {
  props: { asset: String, longname: { type: String, default: null } },
  setup() {
    return { assetLabel };
  },
  template: `<a :href="'#/asset/' + encodeURIComponent(asset)" class="asset">{{ assetLabel(asset, longname) }}</a>`,
};

export const AddrLink = {
  props: { address: String, short: { type: Boolean, default: false } },
  setup() {
    return { shortHash };
  },
  template: `<a v-if="address" :href="'#/address/' + address" class="mono" :title="address">{{ short ? shortHash(address, 6, 4) : address }}</a>`,
};

export const TxLink = {
  props: { hash: String },
  setup() {
    return { shortHash };
  },
  template: `<a v-if="hash" :href="'#/tx/' + hash" class="mono" :title="hash">{{ shortHash(hash) }}</a>`,
};

/** A quantity: either raw (q + divisible) or already normalized (value). */
export const Amount = {
  props: {
    q: { default: null },
    divisible: { type: Boolean, default: false },
    value: { default: null },
  },
  computed: {
    text() {
      const v = this.value !== null ? this.value : normalizeQuantity(this.q ?? 0, this.divisible);
      return groupDigits(v);
    },
  },
  template: `<span class="num">{{ text }}</span>`,
};

export const Time = {
  props: { t: { default: null } },
  setup() {
    return { formatTime };
  },
  template: `<time>{{ formatTime(t) }}</time>`,
};

/**
 * A card's thumbnail (/thumb/<cid>.webp, tens of KB). The full image (up to 10 MB) is never
 * loaded here: pages link to it instead. Until the thumbnail is made, a placeholder.
 */
export const CardImage = {
  props: { cid: String, alt: { type: String, default: "" } },
  data: () => ({ failed: false }),
  computed: {
    src() {
      return thumbUrl(this.cid, store.config.thumb_base);
    },
  },
  watch: {
    cid() {
      this.failed = false;
    },
  },
  template: `
    <img v-if="src && !failed" :src="src" :alt="alt" width="420" height="600" loading="lazy" decoding="async" class="card-img" @error="failed = true">
    <div v-else class="card-img placeholder" :title="cid">
      <span class="small">{{ src ? $t("cards.noThumb") : "" }}</span>
      <code>{{ cid?.slice(0, 12) }}…</code>
    </div>`,
};

/** Text with its https:// URLs as links (to other sites, in a new tab). No v-html. */
export const LinkText = {
  props: { text: String },
  computed: {
    parts() {
      return (this.text ?? "")
        .split(/(https:\/\/[^\s、。）」]+)/)
        .map((s, i) => ({ s, link: i % 2 === 1 }));
    },
  },
  template: `<span><template v-for="(p, i) in parts" :key="i"><a v-if="p.link" :href="p.s" target="_blank" rel="noopener noreferrer">{{ p.s }}</a><template v-else>{{ p.s }}</template></template></span>`,
};

export function registerComponents(app) {
  app.component("link-text", LinkText);
  app.component("load-state", LoadState);
  app.component("json-view", JsonView);
  app.component("copy-button", CopyButton);
  app.component("request-log", RequestLog);
  app.component("asset-link", AssetLink);
  app.component("addr-link", AddrLink);
  app.component("tx-link", TxLink);
  app.component("amount", Amount);
  app.component("time-text", Time);
  app.component("card-image", CardImage);
  app.config.globalProperties.$t = t;
}
