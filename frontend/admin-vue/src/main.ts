import { createApp } from 'vue';
import { initTheme } from '../../theme';
import App from './App.vue';
import { router } from './router';
import '../../workspace.css';
import '../../toast.css';
import './style.css';

initTheme();

createApp(App).use(router).mount('#app');
