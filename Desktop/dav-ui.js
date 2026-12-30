import { makeIcon } from './category-icons.js';

function summarize(actions) {
  const counts = new Map();
  for (const [name] of actions) counts.set(name, (counts.get(name) || 0) + 1);
  return [...counts].map(([name, count]) => name + ' ' + count).join(' · ') || '两端一致';
}

function showChanges(out, rows, preview, api) {
  const actions = rows.flatMap((r) => r.actions);
  out.textContent = (preview ? '预计更改' : '同步完成') + ' · ' + summarize(actions);
  if (!actions.length) return;
  const details = document.createElement('details');
  const title = document.createElement('summary');
  title.textContent = '查看明细（' + actions.length + '）';
  details.append(title, actions.map(([action, rel]) => action + '  ' + rel).join('\n'));
  out.append(details);
  for (const row of rows) {
    if (!row.id || !row.actions.some(([a]) => a === '冲突')) continue;
    const button = document.createElement('button');
    button.className = 'btn';
    button.textContent = '打开冲突副本 · ' + row.name;
    button.onclick = () => api('showConflicts', { id: row.id });
    out.append(button);
  }
}

export function setupDavUI({ api, openModal, toast, cleanError, canAutoSync }) {
  const quick = document.querySelector('#davSyncBtn');
  let working = false;
  let progress = null;
  let accounts = [];

  async function refresh() {
    accounts = await api('davAccounts');
    const [only] = accounts;
    quick.hidden = accounts.length !== 1 || !only.saved || !only.bidirectional;
    if (!quick.hidden) quick.title = '立即双向同步 · ' + only.user;
  }

  function busy(value) {
    working = value;
    quick.disabled = value;
    quick.classList.toggle('syncing', value);
  }

  window.pw.onProgress(({ i, n, rel }) => {
    if (progress) progress.textContent = '正在检查 ' + i + ' / ' + n + '  ·  ' + rel;
  });

  async function open() {
    if (working) return toast('正在同步，请稍后再试。');
    await refresh();
    const dialog = openModal(470);
    const panel = document.querySelector('#davTemplate').content.firstElementChild.cloneNode(true);
    dialog.append(panel);
    const get = (id) => panel.querySelector('#dav' + id);
    for (const icon of panel.querySelectorAll('[data-icon]')) {
      icon.append(makeIcon(icon.dataset.icon, icon.dataset.icon === 'cloud' ? 20 : 15));
    }
    const picker = get('Picker');
    const address = get('Address');
    const user = get('User');
    const password = get('Password');
    const prompt = get('Prompt').querySelector('input');
    const parent = get('Parent');
    const auto = get('Auto');
    const remember = get('Remember');
    const submit = get('Submit');
    const out = panel.querySelector('.dav-results');
    let cfg;
    let selected;
    let editing;
    let createFolder;
    let plan = null;
    let unlinking = false;

    dialog.oncancel = (e) => {
      if (working) e.preventDefault();
    };
    dialog.addEventListener(
      'close',
      () => {
        password.value = prompt.value = '';
        plan = null;
      },
      { once: true },
    );

    function message(text, error = false) {
      out.hidden = !text;
      out.classList.toggle('error', error);
      out.textContent = text;
    }

    function render() {
      const confirming = Boolean(plan || unlinking);
      const setup = editing && !confirming;
      const linked = !editing && !confirming;
      const identity = plan || cfg;
      let title = '同步设置';
      let action = cfg.bidirectional ? '立即同步' : '预览更改';
      let scope = '同步此处的笔记、附件和所有子文件夹。';
      if (unlinking) {
        title = '解除账号连接';
        action = '解除连接';
        scope = '将移除此设备上的连接和保存的密码。两端的文件都会保留。';
      } else if (plan) {
        title = '确认同步范围';
        action = '确认双向同步';
        scope = '双向同步包括所有子文件夹。仅下载会关闭自动同步。';
      } else if (setup) {
        title = cfg.id ? '连接设置' : '连接 WebDAV';
        action = createFolder ? '连接并同步' : '验证并预览';
        if (createFolder) scope = '将新建专用文件夹。已有笔记可点「更改」选择原文件夹。';
      } else if (cfg.legacy) {
        scope = '同步范围已扩展到整个文件夹，请先核对更改。';
        if (!cfg.parent) action = '选择文件夹…';
      }
      get('Title').textContent = title;
      submit.textContent = action;
      get('Scope').textContent = scope;
      picker.hidden = confirming || accounts.length < 2 || editing;
      get('Identity').hidden = setup || !picker.hidden;
      get('UserName').textContent = identity.user || '';
      get('Server').textContent = identity.address || '';
      get('Setup').hidden = !setup;
      get('Choose').hidden = !setup;
      get('Prompt').hidden = !linked || cfg.saved || !cfg.parent;
      get('Preferences').hidden = confirming;
      get('AutoLabel').hidden = linked && (!cfg.saved || !cfg.bidirectional);
      get('RememberLabel').hidden = !setup;
      let hint = auto.checked ? '运行期间每 10 分钟双向同步一次。' : '仅在手动同步时传输文件。';
      if (linked && !cfg.saved) hint = '在「连接设置」中加密保存密码后可开启自动同步。';
      if (linked && !cfg.bidirectional) hint = '请先预览并确认双向同步，之后可一键同步。';
      get('AutoHint').textContent = hint;
      get('Last').hidden = !linked || !cfg.last;
      if (cfg.last) get('Last').textContent = '上次同步  ' + new Date(cfg.last).toLocaleString();
      get('More').hidden = !linked;
      get('Review').hidden = !cfg.bidirectional;
      get('Pull').hidden = !plan;
      get('Cancel').textContent = confirming || (editing && accounts.length) ? '返回' : '关闭';
      submit.classList.toggle('danger', unlinking);
    }

    async function select(account, edit = false) {
      cfg = account || {};
      if (cfg.id) selected = cfg;
      editing = edit || !cfg.id;
      plan = null;
      unlinking = false;
      picker.replaceChildren(...accounts.map((a) => new Option(a.user + ' · ' + a.address, a.id)));
      picker.value = cfg.id || '';
      get('More').open = false;
      address.value = cfg.address || '';
      user.value = cfg.user || '';
      address.readOnly = user.readOnly = Boolean(cfg.id);
      password.value = prompt.value = '';
      password.placeholder = cfg.saved ? '留空沿用已保存的密码' : '';
      parent.textContent = cfg.parent || (!cfg.id && (await api('defaultDavParent'))) || '';
      createFolder = !cfg.id && Boolean(parent.textContent);
      remember.checked = !cfg.id || cfg.saved;
      auto.checked = !cfg.id || Boolean(cfg.auto);
      message('');
      render();
    }

    function options() {
      const opt = {
        address: address.value.trim(),
        user: user.value.trim(),
        password: editing ? password.value : prompt.value,
        parent: parent.textContent,
        remember: remember.checked,
        auto: auto.checked,
        newAccount: !cfg.id,
      };
      if (!/^https:\/\/[^/]/i.test(opt.address) || !URL.canParse(opt.address)) {
        throw Error('请输入完整的 HTTPS 服务器地址。');
      }
      if (!opt.user || (!cfg.saved && !opt.password)) throw Error('请填写用户名和密码。');
      if (!opt.parent) throw Error('请选择本地笔记文件夹。');
      return opt;
    }

    async function run(task) {
      if (working) return;
      busy(true);
      progress = out;
      const controls = panel.querySelectorAll('button,input,select');
      controls.forEach((el) => (el.disabled = true));
      try {
        await task();
      } catch (err) {
        plan = null;
        render();
        message(cleanError(err), true);
      } finally {
        progress = null;
        busy(false);
        controls.forEach((el) => (el.disabled = false));
      }
    }

    async function finish(request) {
      message('正在同步…');
      const rows = await request;
      await refresh();
      // A local root belongs to exactly one linked account.
      const account = accounts.find((a) => a.parent === parent.textContent && !a.legacy);
      await select(account);
      out.hidden = false;
      showChanges(out, rows, false, api);
    }

    async function preview() {
      const opt = options();
      message('正在验证并检查更改…');
      const fresh = createFolder;
      if (fresh) {
        await api('createDavParent', opt);
        createFolder = false;
      }
      const rows = await api('sync', { mode: 'preview', options: opt });
      // Skip the second click only for a brand new, download-only initial tree.
      if (fresh && rows.every((r) => r.actions.every(([a]) => a.startsWith('下载')))) {
        return finish(api('sync', { mode: 'both', options: opt }));
      }
      plan = opt;
      get('More').open = false;
      render();
      showChanges(out, rows, true, api);
    }

    picker.onchange = () => run(() => select(accounts.find((a) => a.id === picker.value)));
    get('Choose').onclick = () =>
      run(async () => {
        const dir = await api('chooseParent');
        if (!dir) return;
        parent.textContent = dir;
        createFolder = false;
        message('');
        render();
      });
    remember.onchange = () => {
      if (!remember.checked) auto.checked = false;
      render();
    };
    auto.onchange = () => {
      if (editing) {
        if (auto.checked) remember.checked = true;
        render();
      } else {
        run(async () => {
          const enabled = auto.checked;
          auto.checked = cfg.auto;
          await api('setDavAuto', { id: cfg.id, enabled });
          auto.checked = cfg.auto = enabled;
          render();
        });
      }
    };
    get('Review').onclick = () => run(preview);
    get('Edit').onclick = () => run(() => select(cfg, true));
    get('Add').onclick = () => run(() => select(null));
    get('Forget').onclick = () => {
      unlinking = true;
      message('');
      render();
    };
    get('Cancel').onclick = () => {
      if (plan || unlinking) {
        plan = null;
        unlinking = false;
        message('');
        render();
      } else if (editing && accounts.length) {
        run(() => select(selected));
      } else dialog.close();
    };
    get('Pull').onclick = () => run(() => finish(api('sync', { mode: 'pull', options: plan })));
    submit.onclick = () =>
      run(async () => {
        if (unlinking) {
          await api('forgetDav', { id: cfg.id });
          await refresh();
          if (!accounts.length) return dialog.close();
          return select(accounts[0]);
        }
        if (plan) return finish(api('sync', { mode: 'both', options: plan }));
        if (!editing && !cfg.parent) return select(cfg, true);
        if (editing || !cfg.bidirectional) return preview();
        return finish(api('syncDavNow', { id: cfg.id, password: options().password }));
      });
    panel.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.target.matches('input:not([type=checkbox])')) {
        e.preventDefault();
        submit.click();
      }
    };
    await select(accounts[0]);
    if (editing) address.focus();
    else if (!cfg.saved && cfg.parent) prompt.focus();
    else submit.focus();
  }

  async function syncLinked(scheduled) {
    if (working) return;
    busy(true);
    try {
      await refresh();
      if (!scheduled && quick.hidden) return;
      for (const account of accounts) {
        if (scheduled && (!account.auto || !canAutoSync())) continue;
        try {
          const rows = await api('syncDavNow', { id: account.id, scheduled });
          const actions = rows.flatMap((row) => row.actions);
          if (!scheduled || actions.some(([a]) => ['单侧删除', '冲突', '超出限制'].includes(a))) {
            toast(account.user + ' · ' + summarize(actions));
          }
        } catch (err) {
          toast(err);
        }
      }
    } finally {
      busy(false);
    }
  }

  document.querySelector('#davQuickBtn').onclick = () => open().catch(toast);
  document.querySelector('#emptyDavBtn').onclick = () => open().catch(toast);
  window.pw.onOpenDav(() => open().catch(toast));
  quick.onclick = () => syncLinked(false).catch(toast);
  setInterval(() => {
    if (canAutoSync()) syncLinked(true).catch(toast);
  }, 600_000);
  refresh().catch(toast);
}
