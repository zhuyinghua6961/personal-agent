(() => {
  let preference;
  try {
    preference = localStorage.getItem('personal-agent:color-scheme');
  } catch {
    // The system preference is still available when storage is blocked.
  }
  if (preference === 'light' || preference === 'dark') {
    document.querySelector('meta[name="color-scheme"]').content = preference;
  } else {
    preference = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  const themeColor = document.querySelector('meta[name="theme-color"]');
  themeColor.content = themeColor.dataset[preference];
})();
