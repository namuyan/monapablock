import { api, store, useLoad } from "../components.js";

/** Card images are large: 12 at a time (6 × 2). */
const PAGE = 12;

/**
 * get_monacards: the newest Monacards. Older cards are shown for a search (keyword, tag,
 * author), or by paging when the operator allows it (MB_UI_CARDS_BROWSE).
 */
export default {
  props: { query: { type: Object, default: () => ({}) } },
  setup(props) {
    const since = Date.now() - 1000;
    const filter = {
      keyword: props.query.q ?? "",
      tag: props.query.tag ?? "",
      owner: props.query.owner ?? "",
    };
    const params = (offset) => ({
      keyword: filter.keyword || null,
      tag: filter.tag || null,
      owner: filter.owner || null,
      limit: PAGE,
      offset,
    });
    const list = useLoad(
      () => api.rpc("get_monacards", params(0)),
      (v) => v.total === 0,
    );
    list.run();
    return { list, filter, params, store, since };
  },
  computed: {
    searching() {
      return Boolean(this.filter.keyword || this.filter.tag || this.filter.owner);
    },
    canMore() {
      const d = this.list.data;
      if (!d || d.cards.length >= d.total) return false;
      return this.searching || store.config.cards_browse === true;
    },
  },
  methods: {
    apply() {
      const q = new URLSearchParams();
      if (this.filter.keyword) q.set("q", this.filter.keyword);
      if (this.filter.tag) q.set("tag", this.filter.tag);
      if (this.filter.owner) q.set("owner", this.filter.owner);
      location.hash = `#/cards${q.size ? `?${q}` : ""}`;
    },
    async more() {
      const next = await api.rpc("get_monacards", this.params(this.list.data.cards.length));
      this.list.data = { total: next.total, cards: [...this.list.data.cards, ...next.cards] };
    },
  },
  template: `
  <section>
    <h2>{{ $t("cards.title") }}</h2>
    <form class="inline" @submit.prevent="apply">
      <label>{{ $t("cards.keyword") }} <input v-model.trim="filter.keyword" type="search" size="16"></label>
      <label>{{ $t("cards.tag") }} <input v-model.trim="filter.tag" size="12"></label>
      <label>{{ $t("cards.owner") }} <input v-model.trim="filter.owner" size="12"></label>
      <button type="submit">{{ $t("cards.filter") }}</button>
      <a v-if="searching" href="#/cards">{{ $t("cards.clear") }}</a>
    </form>
    <p v-if="!store.config.ipfs_gateway" class="muted small">{{ $t("cards.noImage") }}</p>
    <load-state :state="list" v-slot="{ data }">
      <p class="muted">
        {{ searching ? $t("cards.found", { n: data.total }) : $t("cards.latest", { n: data.cards.length, total: data.total }) }}
      </p>
      <ul class="cards">
        <li v-for="c in data.cards" :key="c.asset">
          <a :href="'#/asset/' + encodeURIComponent(c.asset)">
            <card-image :cid="c.cid" :alt="c.name ?? c.asset" />
            <strong>{{ c.name }}</strong>
            <span class="muted small">{{ c.asset_longname ?? c.asset }}</span>
          </a>
        </li>
      </ul>
      <button v-if="canMore" type="button" @click="more">{{ $t("state.more") }}</button>
      <p v-else-if="!searching && data.cards.length < data.total" class="muted small">{{ $t("cards.searchHint") }}</p>
    </load-state>
  </section>
  <request-log :since="since" />`,
};
