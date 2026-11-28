const send = document.getElementById('send-account-code');
if (send) {
  const seconds = Number(send.dataset.retry);
  const deadline = Date.now() + seconds * 1000;
  const update = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    send.disabled = remaining > 0;
    if (seconds > 0) send.textContent = remaining ? `重新发送（${remaining} 秒）` : '重新发送';
    if (remaining > 0) setTimeout(update, 250);
  };
  update();
}
