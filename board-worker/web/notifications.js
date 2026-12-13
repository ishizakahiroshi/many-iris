(() => {
  const el = id => document.getElementById(id);
  const linked = new URLSearchParams(location.search).get('item');
  if (linked && /^[A-Za-z0-9._:/-]{1,128}$/.test(linked)) {
    el('item').value = linked;
    el('back').href = '/chat?item=' + encodeURIComponent(linked);
  }
  const trialId = new URLSearchParams(location.search).get('trial');
  const guided = linked && /^[A-Za-z0-9._:/-]{1,128}$/.test(linked) && /^[a-f0-9-]{36}$/.test(trialId || '');
  if (guided) el('enable').textContent = 'この端末を登録（2台そろったら1分後にテスト通知）';
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  el('install').hidden = !(ios && !matchMedia('(display-mode: standalone)').matches);
  let reg, sub, state;
  async function api(op, args = {}) {
    const res = await fetch('/api/notifications', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, ...args }) });
    if (res.redirected || res.status === 401 || res.status === 403) throw Error('再ログインしてこのページを開き直してください。');
    const data = await res.json();
    if (!res.ok) throw Error(data.code === 'NOT_FOUND' ? '指定の案件が見つかりません。' : data.detail === 'Remove an existing device before registering a third' ? '登録できる端末は2台です。登録済みの端末で解除してください。' : data.code === 'UNAVAILABLE' ? '通知の送信設定がまだありません。' : '設定を保存できませんでした。登録状態と案件IDを確認してください。');
    return data;
  }
  function renderState(next) {
    state = next;
    el('status').textContent = (state.registered ? 'この端末は登録済みです。' : 'この端末は未登録です。') + ' 登録端末は' + state.deviceCount + '台です。' + (state.paused ? ' 全端末への配信を停止中です。' : '');
    el('enable').hidden = state.registered;
    el('enable').disabled = !reg;
    el('remove').hidden = !sub;
    el('send').disabled = !state.registered || state.paused;
    el('pause').disabled = false;
    el('pause').textContent = state.paused ? '配信を再開' : '配信を停止';
  }
  async function refresh() {
    sub = reg ? await reg.pushManager.getSubscription() : null;
    renderState(await api('status', { endpoint: sub?.endpoint }));
  }
  let busy = false;
  async function run(fn, opts = {}) {
    if (busy) return;
    busy = true;
    el('message').textContent = '';
    try { const message = await fn(); if (!opts.skipRefresh) await refresh(); el('message').textContent = message || ''; }
    catch (err) { if (!state) el('status').textContent = '登録状態を取得できませんでした。'; el('message').textContent = err.message || '操作に失敗しました。'; }
    finally { busy = false; }
  }
  el('enable').onclick = () => run(async () => {
    if (await Notification.requestPermission() !== 'granted') throw Error('端末の通知設定でIrisへの許可を確認してください。');
    const bytes = Uint8Array.from(atob(state.publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
    await api('register', { subscription: sub.toJSON() });
    let latest;
    try {
      latest = await api('status', { endpoint: sub.endpoint });
      renderState(latest);
    } catch (_) {
      state = { ...(state || {}), registered: true };
      el('status').textContent = 'この端末は登録済みです。最新の状態照会に失敗しました。' + (state.paused ? ' 全端末への配信を停止中です。' : '');
      el('enable').hidden = true;
      el('enable').disabled = !reg;
      el('remove').hidden = !sub;
      el('send').disabled = Boolean(state.paused);
      el('pause').disabled = false;
      return 'この端末を登録しましたが、直後の状態確認に失敗しました。再登録は不要です。' + (guided ? '必要に応じて下のボタンからテスト通知を試せます。' : '');
    }
    if (guided && latest.deviceCount === 2 && !latest.paused) {
      try {
        await api('test', { item: linked, id: trialId, endpoint: sub.endpoint });
        return '約1分後に試験通知が届きます。このページを閉じ、スマホはロックしてお待ちください。';
      } catch (err) {
        return 'この端末を登録しましたが、テスト通知の予約に失敗しました。下のボタンからテスト通知だけ再試行できます。' + (err?.message ? '（' + err.message + '）' : '');
      }
    }
    return 'この端末を登録しました。';
  }, { skipRefresh: true });
  el('remove').onclick = () => run(async () => {
    await api('remove', { endpoint: sub.endpoint });
    await sub.unsubscribe();
    return 'この端末への配信を解除しました。';
  });
  el('pause').onclick = () => run(() => api(state.paused ? 'resume' : 'pause').then(() => '設定を保存しました。'));
  let trial;
  el('test').onsubmit = e => {
    e.preventDefault();
    run(async () => {
      const item = el('item').value.trim();
      if (!trial || trial.item !== item) trial = { item, id: crypto.randomUUID() };
      await api('test', { ...trial, endpoint: sub.endpoint });
      trial = null;
      return '約1分後に送ります。このページを閉じ、スマホをロックして通知を確認してください。';
    });
  };
  run(async () => {
    if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window))
      return 'このブラウザでは通知を登録できません。';
    await navigator.serviceWorker.register('/notifications-sw.js');
    reg = await navigator.serviceWorker.ready;
  });
})();
