import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { createRouter, createWebHashHistory } from 'vue-router'
import App from './App.vue'
import TimelineView from './views/TimelineView.vue'
import SourcesView from './views/SourcesView.vue'
import SettingsView from './views/SettingsView.vue'
import DuplicatesView from './views/DuplicatesView.vue'
import PeopleView from './views/PeopleView.vue'
import CategoriesView from './views/CategoriesView.vue'
import ModelsView from './views/ModelsView.vue'
import AlbumsView from './views/AlbumsView.vue'
import OrganizeView from './views/OrganizeView.vue'
import AboutView from './views/AboutView.vue'
import './styles/main.css'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/timeline' },
    {
      path: '/timeline',
      name: 'timeline',
      component: TimelineView,
      props: (route) => ({
        title: route.query.title ? String(route.query.title) : undefined,
        albumId: route.query.albumId != null ? Number(route.query.albumId) : null,
        tagId: route.query.tagId != null ? Number(route.query.tagId) : null,
        keyword: route.query.keyword ? String(route.query.keyword) : null
      })
    },
    { path: '/albums', name: 'albums', component: AlbumsView },
    { path: '/duplicates', name: 'duplicates', component: DuplicatesView },
    { path: '/people', name: 'people', component: PeopleView },
    { path: '/models', name: 'models', component: ModelsView },
    { path: '/categories', name: 'categories', component: CategoriesView },
    { path: '/organize', name: 'organize', component: OrganizeView },
    { path: '/sources', name: 'sources', component: SourcesView },
    { path: '/settings', name: 'settings', component: SettingsView },
    { path: '/about', name: 'about', component: AboutView }
  ]
})

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.mount('#app')
