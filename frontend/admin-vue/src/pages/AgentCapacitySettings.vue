<script setup lang="ts">
import LimitSettings from '../components/LimitSettings.vue';
</script>

<template>
  <LimitSettings path="/v1/admin/agent-capacity" title="子 Agent 上限"
    label="每个会话最多允许的未结束子 Agent 数"
    hint="主 Agent 按任务自动决定是否委派。创建、唤醒和重试共用会话名额。调低上限后，已有任务继续执行，空出名额后可再次派发。" />
</template>
