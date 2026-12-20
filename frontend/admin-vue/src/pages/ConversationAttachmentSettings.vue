<script setup lang="ts">
import LimitSettings from '../components/LimitSettings.vue';
</script>

<template>
  <LimitSettings path="/v1/admin/conversation-attachment-settings" title="会话附件"
    label="每个会话最多保留的上传附件数"
    hint="上传的文件和图片一起计数。生成的文件不占额度。调低后，已有附件仍可用于问答，释放名额后可继续上传。" />
</template>
