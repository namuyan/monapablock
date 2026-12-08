import { loadConfig, registerComponents, store } from "./components.js";
import { classifyInput } from "./lib/format.js";
import AddressPage from "./pages/address.js";
import AssetPage from "./pages/asset.js";
import CardsPage from "./pages/cards.js";
import ConsolePage from "./pages/console.js";
import DispensersPage from "./pages/dispensers.js";
import HomePage from "./pages/home.js";
import MarketPage from "./pages/market.js";
import MarketsPage from "./pages/markets.js";
import TxPage from "./pages/tx.js";
import { createApp, reactive } from "./vendor/vue.esm-browser.prod.js";

/**
 * A hash router (#/asset/XMP), so the site works from any static file server.
 * Each route maps path segments to the page's props.
 */
const ROUTES = [
  { re: /^\/$/, page: HomePage, props: () => ({}) },
  { re: /^\/markets$/, page: MarketsPage, props: () => ({}) },
  {
    re: /^\/market\/([^/]+)\/([^/]+)$/,
    page: MarketPage,
    props: (m) => ({ base: m[1], quote: m[2] }),
  },
  { re: /^\/asset\/([^/]+)$/, page: AssetPage, props: (m) => ({ asset: m[1] }) },
  { re: /^\/address\/([^/]+)$/, page: AddressPage, props: (m) => ({ address: m[1] }) },
  { re: /^\/cards$/, page: CardsPage, props: (_m, q) => ({ query: q }) },
  { re: /^\/dispensers$/, page: DispensersPage, props: (_m, q) => ({ query: q }) },
  { re: /^\/tx(?:\/([^/]+))?$/, page: TxPage, props: (m) => ({ input: m[1] ?? "" }) },
  { re: /^\/console$/, page: ConsolePage, props: () => ({}) },
];

const NotFound = { template: `<section><p class="state empty">404</p></section>` };

function resolve(hash) {
  const raw = hash.replace(/^#/, "") || "/";
  const [path, qs] = raw.split("?");
  const query = Object.fromEntries(new URLSearchParams(qs ?? ""));
  for (const r of ROUTES) {
    const m = r.re.exec(path);
    if (m) {
      const decoded = m.map((x) => (x === undefined ? x : decodeURIComponent(x)));
      return { page: r.page, props: r.props(decoded, query), path };
    }
  }
  return { page: NotFound, props: {}, path };
}

const route = reactive({ ...resolve(location.hash), key: location.hash });
addEventListener("hashchange", () => {
  Object.assign(route, resolve(location.hash), { key: location.hash });
  scrollTo(0, 0);
});

const App = {
  data: () => ({ route, store, q: "" }),
  computed: {
    /** monapablock's own page (/), also when this UI is a copy on another host (api_base) */
    rootUrl() {
      return `${(store.config.api_base ?? "").replace(/\/+$/, "")}/`;
    },
  },
  methods: {
    search() {
      const c = classifyInput(this.q, store.config.network);
      const go = {
        tx: () => `#/tx/${c.value}`,
        rawtx: () => `#/tx/${c.value}`,
        address: () => `#/address/${c.value}`,
        pair: () => `#/market/${c.value}/${c.value2}`,
        asset: () => `#/asset/${encodeURIComponent(c.value)}`,
        block: () => `#/console`,
        unknown: () => null,
      }[c.type]();
      if (go) {
        location.hash = go;
        this.q = "";
      }
    },
    active(prefix) {
      return route.path === prefix || (prefix !== "/" && route.path.startsWith(prefix));
    },
  },
  template: `
  <header>
    <a href="#/" class="brand">{{ $t("app.title") }}<span class="net" v-if="store.config.network !== 'mainnet'">{{ store.config.network }}</span></a>
    <nav>
      <a href="#/markets" :class="{ on: active('/market') }">{{ $t("nav.markets") }}</a>
      <a href="#/cards" :class="{ on: active('/cards') }">{{ $t("nav.cards") }}</a>
      <a href="#/dispensers" :class="{ on: active('/dispensers') }">{{ $t("nav.dispensers") }}</a>
      <a href="#/tx" :class="{ on: active('/tx') }">{{ $t("nav.tx") }}</a>
      <a href="#/console" :class="{ on: active('/console') }">{{ $t("nav.console") }}</a>
    </nav>
    <form role="search" @submit.prevent="search">
      <input v-model.trim="q" type="search" :placeholder="$t('nav.search')" :aria-label="$t('nav.search')">
    </form>
  </header>
  <main>
    <component :is="route.page" v-bind="route.props" :key="route.key" />
  </main>
  <footer class="muted small">
    monapablock {{ store.config.version }}・{{ $t("app.subtitle") }}・<a :href="rootUrl">{{ $t("app.features") }}</a>
  </footer>`,
};

await loadConfig();
const app = createApp(App);
registerComponents(app);
app.mount("#app");
