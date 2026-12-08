import { api, store, useLoad } from "../components.js";

const PAGE = 48;

/** get_monacards: the current Monacards, newest first, filtered by tag or author. */
export default {
  props: { query: { type: Object, default: () => ({}) } },
  setup(props) {
    const since = Date.now() - 1000;
    const filter = { tag: props.query.tag ?? "", owner: props.query.owner ?? "" };
    const list = useLoad(
      () =>
        api.rpc("get_monacards", {
          tag: filter.tag || null,
          owner: filter.owner || null,
          limit: PAGE,
          offset: 0,
        }),
      (v) => v.total === 0,
    );
    list.run();
    return { list, filter, store, since };
  },
  methods: {
    apply() {
      const q = new URLSearchParams();
      if (this.filter.tag) q.set("tag", this.filter.tag);
      if (this.filter.owner) q.set("owner", this.filter.owner);
      location.hash = `#/cards${q.size ? `?${q}` : ""}`;
    },
    async more() {
      const next = await api.rpc("get_monacards", {
        tag: this.filter.tag || null,
        owner: this.filter.owner || null,
        limit: PAGE,
        offset: this.list.data.cards.length,
      });
      this.list.data = { total: next.total, cards: [...this.list.data.cards, ...next.cards] };
    },
  },
  template: `
  <section>
    <h2>{{ $t("cards.title") }}</h2>
    <form class="inline" @submit.prevent="apply">
      <label>{{ $t("cards.tag") }} <input v-model.trim="filter.tag" size="12"></label>
      <label>{{ $t("cards.owner") }} <input v-model.trim="filter.owner" size="12"></label>
      <button type="submit">{{ $t("cards.filter") }}</button>
      <a v-if="filter.tag || filter.owner" href="#/cards">{{ $t("cards.clear") }}</a>
    </form>
    <p v-if="!store.config.ipfs_gateway" class="muted small">{{ $t("cards.noImage") }}</p>
    <load-state :state="list" v-slot="{ data }">
      <p class="muted">{{ $t("cards.count", { n: data.total }) }}</p>
      <ul class="cards">
        <li v-for="c in data.cards" :key="c.asset">
          <a :href="'#/asset/' + encodeURIComponent(c.asset)">
            <card-image :cid="c.cid" :alt="c.name ?? c.asset" />
            <strong>{{ c.name }}</strong>
            <span class="muted small">{{ c.asset_longname ?? c.asset }}</span>
          </a>
        </li>
      </ul>
      <button v-if="data.cards.length < data.total" type="button" @click="more">{{ $t("state.more") }}</button>
    </load-state>
  </section>
  <request-log :since="since" />`,
};
