// A standalone document: an unadmitted browser needs no panel assets or state.
export const browserGate = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>验证浏览器</title><style>
*{box-sizing:border-box}html{font-size:clamp(16px,1.6vmin,30px)}body{margin:0;min-height:100vh;display:grid;place-items:center;background:white;color:black;font:1.25rem/1.5 sans-serif;font-variant-numeric:tabular-nums}
main{width:min(90vw,24rem)}h1{margin:0;font-size:1.7em}input,button{font:inherit;color:inherit;background:white;border:1px solid black;border-radius:0;padding:.4em}
input{width:100%;margin:.4em 0}button:active,button:focus-visible{background:black;color:white}#keys{display:grid;grid-template-columns:repeat(3,1fr);gap:.35em}#notice{min-height:1.5em}
</style></head><body><main><h1>验证浏览器</h1><p>输入面板 PIN，允许此浏览器访问。验证不会解锁面板。</p>
<form id="gate" method="post"><label for="pin">面板 PIN</label><input id="pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" minlength="4" maxlength="8" autocomplete="off" required>
<div id="keys">${[1, 2, 3, 4, 5, 6, 7, 8, 9, "退格", 0].map((key) => `<button type="button">${key}</button>`).join("")}<button type="submit">验证</button></div></form>
<p id="notice" role="status"></p><noscript>请启用 JavaScript 以验证此浏览器。</noscript></main><script>
const form = document.getElementById('gate'), pin = document.getElementById('pin'), notice = document.getElementById('notice');
form.addEventListener('click', event => {
  const key = event.target;
  if (key.type !== 'button') return;
  if (key.textContent === '退格') pin.value = pin.value.slice(0, -1);
  else if (pin.value.length < pin.maxLength) pin.value += key.textContent;
  notice.textContent = '';
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (pin.disabled) return;
  const body = JSON.stringify({pin:pin.value});
  pin.value = '';
  for (const control of form.elements) control.disabled = true;
  notice.textContent = '正在验证…';
  try {
    const res = await fetch('/api/browser/enroll', {method:'POST', headers:{'X-Panel-Write':'1','Content-Type':'application/json'}, body});
    if (res.ok) { location.reload(); return; }
    notice.textContent = res.status === 403 ? 'PIN 错误，请重试。' : res.status === 429 ? '验证进行中，请稍后重试。' : '暂时无法验证，请检查面板配置。';
  } catch { notice.textContent = '连接失败，请重试。'; }
  finally { for (const control of form.elements) control.disabled = false; }
});
</script></body></html>`;
