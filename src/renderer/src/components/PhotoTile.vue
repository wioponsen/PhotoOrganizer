<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PhotoIndexItem } from '@shared/types'
import { usePhotoStore } from '../stores/photos'

const props = defineProps<{
  photo: PhotoIndexItem
  size: number
  selected?: boolean
  checked?: boolean
}>()
const emit = defineEmits<{
  (e: 'select', ev: MouseEvent): void
  (e: 'open'): void
  (e: 'toggleCheck', ev: MouseEvent): void
}>()

const store = usePhotoStore()

const thumbSrc = computed(() => `photo://thumb/${props.photo.id}`)
const showImg = computed(() => props.photo.thumbState === 1)
/** 照片标签（网格卡片上展示，最多 3 个，其余合并为 +N） */
const photoTags = computed(() => props.photo.tags ?? [])
const shownTags = computed(() => photoTags.value.slice(0, 3))
const moreTagCount = computed(() => Math.max(0, photoTags.value.length - 3))
const tileTitle = computed(() => {
  const names = photoTags.value.map((t) => t.name)
  return names.length ? `${props.photo.fileName}\n标签：${names.join('、')}` : props.photo.fileName
})

function onTileClick(ev: MouseEvent): void {
  emit('select', ev)
}
function onTileDblClick(): void {
  emit('open')
}
function onCheckClick(ev: MouseEvent): void {
  ev.stopPropagation()
  emit('toggleCheck', ev)
}

async function rate(n: number, ev: Event): Promise<void> {
  ev.stopPropagation()
  await store.updateMeta(props.photo.id, { rating: props.photo.rating === n ? 0 : n })
}
async function toggleFav(ev: Event): Promise<void> {
  ev.stopPropagation()
  await store.updateMeta(props.photo.id, { favorite: !props.photo.favorite })
}
</script>

<template>
  <div
    class="tile"
    :class="{ selected, checked }"
    :style="{ width: size + 'px', height: size + 'px' }"
    role="button"
    tabindex="0"
    :aria-label="photo.fileName"
    :aria-pressed="!!checked"
    :title="tileTitle"
    @click="onTileClick"
    @dblclick="onTileDblClick"
    @keydown.enter.prevent="onTileDblClick"
    @keydown.space.prevent="onTileDblClick"
  >
    <img v-if="showImg" class="thumb" :src="thumbSrc" :alt="photo.fileName" loading="lazy" decoding="async" draggable="false" />
    <div v-else class="placeholder" :data-state="photo.thumbState">
      <span v-if="photo.thumbState === 0" class="placeholder-spinner" aria-hidden="true"></span>
      <span v-else class="placeholder-icon" aria-hidden="true">⚠</span>
    </div>

    <button
      class="check"
      :class="{ on: checked }"
      :aria-label="checked ? '取消选择' : '选择'"
      :aria-pressed="!!checked"
      :title="checked ? '取消选择' : '选择'"
      @click="onCheckClick"
    >
      <span v-if="checked" aria-hidden="true">✓</span>
    </button>

    <div v-if="photoTags.length" class="tag-strip" aria-label="标签">
      <span v-for="t in shownTags" :key="t.id" class="tag-chip" :title="t.name">
        <span class="tag-chip-dot" :style="{ background: t.color ?? '#8a8a85' }"></span>
        <span class="tag-chip-name">{{ t.name }}</span>
      </span>
      <span v-if="moreTagCount" class="tag-chip more" :title="photoTags.slice(3).map((t) => t.name).join('、')">+{{ moreTagCount }}</span>
    </div>

    <div class="overlay" @click.stop>
      <button
        class="icon-btn fav"
        :class="{ on: photo.favorite }"
        :aria-pressed="photo.favorite"
        :title="photo.favorite ? '取消收藏' : '收藏'"
        @click="toggleFav"
      >
        ♥
      </button>
      <div class="stars" role="group" aria-label="评分">
        <button
          v-for="n in 5"
          :key="n"
          class="star"
          :class="{ on: n <= photo.rating }"
          :title="`${n} 星`"
          @click="rate(n, $event)"
        >
          ★
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tile {
  position: relative;
  flex: 0 0 auto;
  border-radius: 6px;
  overflow: hidden;
  background: #e7e7e2;
  cursor: pointer;
  outline: none;
  user-select: none;
}
.tile:focus-visible {
  box-shadow: 0 0 0 2px var(--accent);
}
.tile.selected {
  box-shadow: 0 0 0 2px var(--accent);
}
.tile.checked {
  box-shadow: 0 0 0 3px #185fa5;
}
.thumb {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: cover;
}
.placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #9a9a94;
  font-size: 22px;
}
.placeholder-spinner {
  width: 20px;
  height: 20px;
  border: 2px solid #c5c5c0;
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.check {
  position: absolute;
  top: 6px;
  left: 6px;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.9);
  background: rgba(0, 0, 0, 0.28);
  color: #fff;
  font-size: 13px;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  opacity: 0;
  transition: opacity 0.12s, background 0.12s;
  z-index: 2;
}
.tile:hover .check,
.tile.checked .check,
.check:focus-visible {
  opacity: 1;
}
.check.on {
  background: #185fa5;
  border-color: #ffffff;
  opacity: 1;
}
.overlay {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 4px 6px;
  background: linear-gradient(to top, rgba(0, 0, 0, 0.5), transparent);
  opacity: 0;
  transition: opacity 0.12s;
}
.tag-strip {
  position: absolute;
  left: 5px;
  right: 5px;
  bottom: 28px;
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  pointer-events: none;
  z-index: 1;
  max-height: 40px;
  overflow: hidden;
}
.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 100%;
  padding: 1px 6px 1px 5px;
  border-radius: 999px;
  background: rgba(20, 20, 24, 0.72);
  color: #f4f4f5;
  font-size: 10.5px;
  line-height: 1.5;
  backdrop-filter: blur(2px);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag-chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: 0 0 6px;
}
.tag-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 88px;
}
.tag-chip.more {
  padding: 1px 6px;
  color: #d9d9de;
}
.tile:hover .overlay,
.tile.selected .overlay,
.overlay:focus-within {
  opacity: 1;
}
.stars {
  display: inline-flex;
  gap: 1px;
}
.star {
  border: none;
  background: transparent;
  padding: 0 1px;
  font-size: 13px;
  line-height: 1;
  color: rgba(255, 255, 255, 0.55);
}
.star.on {
  color: #f5c542;
}
.icon-btn {
  border: none;
  background: transparent;
  font-size: 15px;
  line-height: 1;
  color: rgba(255, 255, 255, 0.7);
  padding: 0 2px;
}
.icon-btn.on {
  color: #f07a9a;
}
</style>
