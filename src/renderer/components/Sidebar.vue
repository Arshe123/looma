<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { Settings, UserRound } from 'lucide-vue-next'
import { useWorkspaceStore } from '@/renderer/stores/workspace'


import UpdateModal from './update/UpdateModal.vue'
import UserMenu from './user/UserMenu.vue'


const workspaceStore = useWorkspaceStore()

const userMenuOpen = ref(false)
const userEntryRef = ref<HTMLButtonElement | null>(null)
const updateModalOpen = ref(false)
const appVersion = ref('0.0.0')


const closeUserMenu = () => {
  userMenuOpen.value = false
}

const toggleUserEntry = () => {
  userMenuOpen.value = !userMenuOpen.value
}

const openHelpPage = () => {
  closeUserMenu()
  workspaceStore.openHelpPage()
}

const openUpdateModal = () => {
  closeUserMenu()
  updateModalOpen.value = true
}

const closeUpdateModal = () => {
  updateModalOpen.value = false
}

let cleanupUserEntry: (() => void) | null = null

onMounted(() => {
  const onPointerDown = (event: PointerEvent) => {
    const target = event.target as HTMLElement | null
    if (!target) return
    if (target.closest('[data-user-entry]')) return
    closeUserMenu()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    closeUserMenu()
    closeUpdateModal()
  }

  window.addEventListener('pointerdown', onPointerDown)
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('resize', closeUserMenu)

  cleanupUserEntry = () => {
    window.removeEventListener('pointerdown', onPointerDown)
    window.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('resize', closeUserMenu)
  }

  // 获取当前应用版本号
  window.electronAPI.app.getVersion().then((v) => {
    if (v) appVersion.value = v
  }).catch(() => { /* 降级为 0.0.0 */ })

  // 界面和更新状态监听器都已就绪后再做一次启动检查。
  // 仅发现新版本时打开弹窗；最新版和检查失败都保持静默。
  window.electronAPI.app.update.startupCheck().then((result) => {
    if (result.notify && result.state.status === 'available') openUpdateModal()
  }).catch((error) => {
    console.error('[update:startup-check] Failed', error)
  })
})

onUnmounted(() => {
  cleanupUserEntry?.()
  cleanupUserEntry = null
})
</script>

<template>
    <div class="flex flex-col items-center gap-2">
        <div class="relative" data-user-entry>
          <button
            ref="userEntryRef"
            class="p-2 rounded-md text-text-muted hover:bg-accent-soft hover:text-text-main cursor-pointer"
            :class="{ 'bg-accent-soft text-text-main': userMenuOpen }"
            title="更多"
            @click="toggleUserEntry"
          >
            <UserRound :size="20" />
          </button>

          <UserMenu
            :open="userMenuOpen"
            :anchor="userEntryRef"
            @checkUpdate="openUpdateModal"
            @help="openHelpPage"
            @close="closeUserMenu"
          />
        </div>



        <button
          @click="workspaceStore.openSettingsPage()"
          class="p-2 rounded-md text-text-muted hover:bg-accent-soft hover:text-text-main cursor-pointer"
          title="系统设置"
        >
          <Settings :size="20" />
        </button>
    </div>

    <UpdateModal
      :open="updateModalOpen"
      :currentVersion="appVersion"
      @close="closeUpdateModal"
    />
</template>
