(() => {
  const $ = (id) => document.getElementById(id);

  // ---------------- Sub-nav (đổi panel) ----------------
  const tabs = $('settingsTabs');
  const panels = document.querySelectorAll('[data-panel-content]');
  tabs.addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (!t) return;
    tabs.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
    const p = t.dataset.panel;
    panels.forEach((pl) => pl.classList.toggle('hidden', pl.dataset.panelContent !== p));
    if (p === 'proxy') loadProxy();
    if (p === 'zalo') loadZalo();
    if (p === 'log') loadLog();
    if (p === 'syslog') loadSystemLog();
    if (p === 'shiptpl') loadShipTemplates();
    if (p === 'qrtest') loadQrTest();
    if (p === 'mode') { loadBankMap(); loadQrExcludePhones(); }
  });

  // ---------------- Nhân viên (lưu thật ở server: SQLite /api/staff) ----------------
  // Login do gateway ai.basso.vn lo; bảng này chỉ map EMAIL -> vai trò + trạng thái.
  const empRows = $('empRows');
  const em = $('empModal');
  const emTitle = $('emTitle');
  const emName = $('emName'), emEmail = $('emEmail'), emRole = $('emRole'), emStatus = $('emStatus'), emUserId = $('emUserId');
  let editing = null; // email đang sửa, null = thêm mới
  let staffList = [];  // danh sách NV Mi hiện tại (giữ để lấy user_id khi sửa)
  let bassoStaff = []; // danh sách NV trên Basso (user_id + name) để gán ánh xạ

  // Nạp danh sách NV Basso (từ tab_users) -> đổ vào dropdown "NV trên Basso".
  async function loadBassoStaff() {
    try {
      const r = await App.api('/api/tab-users');
      bassoStaff = (r && r.tabUsers) || [];
    } catch { bassoStaff = []; }
    emUserId.innerHTML = '<option value="">— Chưa gán (thấy tất cả) —</option>'
      + bassoStaff.map((u) => `<option value="${App.esc(u.user_id)}">${App.esc(u.name)} (#${App.esc(u.user_id)})</option>`).join('');
  }
  const bassoNameOf = (uid) => {
    const f = bassoStaff.find((u) => String(u.user_id) === String(uid));
    return f ? f.name : ('#' + uid);
  };

  function rolePillHtml(role) {
    if (role === 'Nhân viên') return '<span class="pill chua">Nhân viên</span>';
    const st = role === 'Quản lý' ? 'background:#eaf2fe; color:#2f6fd0;' : 'background:var(--primary-soft); color:var(--primary);';
    return `<span class="pill" style="${st}">${App.esc(role)}</span>`;
  }
  function statusBadgeHtml(status) {
    const cls = status === 'Tạm khoá' ? 'badge-offline' : 'badge-online';
    return `<span class="badge-status ${cls}" style="box-shadow:none; padding:5px 12px;">${App.esc(status)}</span>`;
  }
  function renderStaff(list) {
    staffList = list || [];
    if (!list || !list.length) {
      empRows.innerHTML = '<tr><td colspan="5" class="muted" style="padding:16px;">Chưa có nhân viên nào. Bấm “Thêm nhân viên”.</td></tr>';
      return;
    }
    empRows.innerHTML = list.map((s) => `
      <tr class="main-row" data-email="${App.esc(s.email)}">
        <td class="cust">${App.esc(s.name)}${s.user_id ? `<br><span class="muted" style="font-size:12px">NV Basso: ${App.esc(bassoNameOf(s.user_id))}</span>` : ''}</td>
        <td>${App.esc(s.email)}</td>
        <td>${rolePillHtml(s.role)}</td>
        <td class="center">${statusBadgeHtml(s.status)}</td>
        <td>
          <button class="link-btn" data-action="edit">Sửa</button>
          <button class="link-btn" data-action="del" style="color:var(--danger,#d33)">Xoá</button>
        </td>
      </tr>`).join('');
  }
  async function loadStaff() {
    try {
      const r = await App.api('/api/staff');
      renderStaff(r.staff || []);
    } catch (e) {
      empRows.innerHTML = `<tr><td colspan="5" class="muted" style="padding:16px;">Không tải được danh sách: ${App.esc(e.message)}</td></tr>`;
    }
  }
  function openEmp(s) {
    editing = s ? s.email : null;
    emTitle.textContent = s ? 'Sửa nhân viên' : 'Thêm nhân viên';
    emName.value = s ? s.name : '';
    emEmail.value = s ? s.email : '';
    emEmail.disabled = !!s; // email là khoá đăng nhập — không đổi khi sửa
    emRole.value = s ? s.role : 'Nhân viên';
    emStatus.value = s ? s.status : 'Hoạt động';
    emUserId.value = s && s.user_id != null ? String(s.user_id) : '';
    em.classList.add('show');
  }
  function closeEmp() { em.classList.remove('show'); }

  $('addEmpBtn').addEventListener('click', () => openEmp(null));
  empRows.addEventListener('click', async (e) => {
    const b = e.target.closest('.link-btn'); if (!b) return;
    const tr = b.closest('tr.main-row'); if (!tr) return;
    const email = tr.dataset.email;
    if (b.dataset.action === 'del') {
      if (!confirm(`Xoá nhân viên ${email}?`)) return;
      try {
        await App.api(`/api/staff/${encodeURIComponent(email)}`, { method: 'DELETE' });
        App.toast('✅ Đã xoá nhân viên');
        loadStaff();
      } catch (err) { App.toast(`❌ ${err.message}`, 6000); }
      return;
    }
    openEmp(staffList.find((x) => String(x.email) === String(email)) || { email });
  });
  $('emCancel').addEventListener('click', closeEmp);
  em.addEventListener('click', (e) => { if (e.target === em) closeEmp(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeEmp(); });
  $('emSave').addEventListener('click', async () => {
    const body = { name: emName.value.trim(), email: emEmail.value.trim(), role: emRole.value, status: emStatus.value, user_id: emUserId.value || '' };
    if (!body.name || !body.email) { App.toast('❌ Cần điền Họ tên và Email đăng nhập', 5000); return; }
    try {
      if (editing) {
        await App.api(`/api/staff/${encodeURIComponent(editing)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
      } else {
        await App.api('/api/staff', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
      }
      App.toast('✅ Đã lưu nhân viên');
      closeEmp();
      loadStaff();
    } catch (e) {
      App.toast(`❌ ${e.message}`, 6000);
    }
  });
  loadBassoStaff().then(loadStaff); // nạp NV Basso trước để hiển thị đúng tên đã gán

  // ---------------- Tài khoản nhân viên (Zalo + Facebook, gộp 1 chỗ) ----------------
  const zaloRows = $('zaloRows');
  const zm = $('zaloModal');
  const zaKey = $('zaKey'), zaName = $('zaName'), zaSalework = $('zaSalework'),
    zaFbName = $('zaFbName'),
    zaEmail = $('zaEmail'), zaPassword = $('zaPassword'), zaPlatform = $('zaPlatform'),
    zaLoginUser = $('zaLoginUser'), zaLoginPass = $('zaLoginPass'),
    zaPhone = $('zaPhone'), zaStaffId = $('zaStaffId'), zaBrand = $('zaBrand'),
    zaKenhSale = $('zaKenhSale'),
    zaProxy = $('zaProxy'), zaAuto = $('zaAuto'), zaTarget = $('zaTarget');
  // "Dùng chung với NV khác" — dropdown checkbox (giống bộ lọc NV ở trang Danh bạ), không phải
  // <select multiple> để dễ dùng + đồng bộ giao diện toàn hệ.
  const zaSharedMs = $('zaSharedMs'), zaSharedToggle = $('zaSharedToggle'),
    zaSharedLabel = $('zaSharedLabel'), zaSharedPanel = $('zaSharedPanel');
  const zaSharedSelected = new Set(); // user_id các NV đang được tick "dùng chung" trong modal
  let zEditing = null;   // key đang sửa, null = thêm mới
  let accountsAll = [];  // toàn bộ account (cả 2 kênh) lần tải gần nhất

  // Icon SVG line dùng chung cho các nút hành động (đồng bộ với .icon toàn hệ).
  const IC = {
    edit: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    login: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/></svg>',
    check: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
    del: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
    plus: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  };

  function connMeta(c) {
    if (c === 'connected') return { cls: 'on', label: 'Đã kết nối' };
    if (c === 'expired') return { cls: 'off', label: 'Mất kết nối' };
    return { cls: 'idle', label: 'Chưa đăng nhập' };
  }
  function connBadge(c) {
    const m = connMeta(c);
    return `<span class="acct-conn ${m.cls}">${m.label}</span>`;
  }
  // Đích báo: 'personal' = nhắn cá nhân, mặc định = nhóm. Cả hai đều hợp lệ → dùng tông trung tính.
  function targetTgl(a) {
    const personal = a.notifyTarget === 'personal';
    return `<button class="tgl is-mode" data-action="target" title="Đích báo — bấm để đổi ${personal ? 'sang Nhóm' : 'sang Cá nhân'}"><span class="tgl-label">Báo</span><span class="tgl-val">${personal ? 'Cá nhân' : 'Nhóm'}</span></button>`;
  }
  function brandTag(b) {
    return b ? `<span class="acct-brand" title="Chỉ nhận đơn brand ${App.esc(b)}">${App.esc(b)}</span>` : '';
  }
  const platLabel = (p) => (p === 'facebook' ? 'Facebook' : 'Zalo');
  const findAcct = (key) => accountsAll.find((x) => x.key === key);

  // Nhãn kênh (Zalo / Facebook) — thay cho 2 cột riêng, giúp gộp mọi tài khoản về 1 bảng phẳng.
  function chanTag(p) {
    return p === 'facebook'
      ? '<span class="chan fb">Facebook</span>'
      : '<span class="chan zalo">Zalo</span>';
  }

  // Tài khoản -> danh sách "Kênh sale" (vd ShipUS, Basso, Linh Dương...) đang gán cho nó. Cấu
  // hình ở tab Kênh Sale (kenh_sale + NV -> zalo_account_key) chỉ CHỌN ĐƯỢC tài khoản Zalo (dùng
  // để tự chọn account khi báo tay — xem accountResolver.js, cố tình không nhận account Facebook
  // kẻo báo nhầm kênh khi tự động gửi đơn). Facebook không có cấu hình riêng nên KHÔNG khớp trực
  // tiếp theo account key được — suy ra theo NV: tài khoản nào cùng staffId với 1 account đã gán
  // kênh sale thì "thừa hưởng" kênh sale đó (đủ dùng cho mục đích gom nhóm hiển thị ở đây).
  // Nạp lại mỗi lần loadZalo() để cột này luôn khớp cấu hình mới nhất.
  let acctKenhMap = new Map();  // account key -> [kenh_sale,...] (cấu hình TRỰC TIẾP cho account)
  let staffKenhMap = new Map(); // staffId -> [kenh_sale,...] (suy ra theo NV, dùng làm fallback)
  async function loadAcctKenhMap() {
    try {
      const r = await App.api('/api/channel-accounts');
      const map = new Map();
      const staffMap = new Map();
      (r.channelAccounts || []).forEach((row) => {
        if (!row.kenh_sale) return;
        if (row.zalo_account_key) {
          const list = map.get(row.zalo_account_key) || [];
          if (!list.includes(row.kenh_sale)) list.push(row.kenh_sale);
          map.set(row.zalo_account_key, list);
        }
        const sid = String(row.staff_id || '').trim();
        if (sid) {
          const list = staffMap.get(sid) || [];
          if (!list.includes(row.kenh_sale)) list.push(row.kenh_sale);
          staffMap.set(sid, list);
        }
      });
      acctKenhMap = map;
      staffKenhMap = staffMap;
    } catch (e) { acctKenhMap = new Map(); staffKenhMap = new Map(); }
  }
  // { list, inherited } — inherited=true khi lấy từ staffKenhMap (không có cấu hình riêng cho
  // CHÍNH account này). Ưu tiên:
  // 1) a.kenhSale — nhãn gõ trực tiếp trong modal Sửa tài khoản (mọi platform, kể cả Facebook).
  // 2) acctKenhMap — cấu hình ở tab Kênh Sale (chỉ Zalo, khớp theo account key).
  // 3) staffKenhMap — suy ra theo NV khi account chưa có cấu hình riêng ở (1) lẫn (2).
  function acctKenhInfo(a) {
    const direct = String(a.kenhSale || '').split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    if (direct.length) return { list: [...new Set(direct)].sort((x, y) => x.localeCompare(y, 'vi')), inherited: false };
    const own = acctKenhMap.get(a.key);
    if (own && own.length) return { list: own.slice().sort((x, y) => x.localeCompare(y, 'vi')), inherited: false };
    const sid = a.staffId ? String(a.staffId).trim() : '';
    const byStaff = sid ? staffKenhMap.get(sid) : null;
    return { list: (byStaff || []).slice().sort((x, y) => x.localeCompare(y, 'vi')), inherited: true };
  }
  // Nhãn Kênh sale cho CẢ 1 NHÓM tài khoản gộp lại (xem renderAccounts) — mọi tài khoản trong
  // nhóm đã cùng chung 1 danh sách kênh sale (đó là tiêu chí gộp nhóm) nên chỉ cần render 1 lần.
  function kenhGroupLabel(list) {
    if (!list.length) return '<span class="muted">— (chưa gán)</span>';
    return list.map((k) => `<span class="acct-kenh">${App.esc(k)}</span>`).join(' ');
  }

  // Cột "Nhân viên" của 1 account: liệt kê RÕ TỪNG NV được dùng account này — NV chủ (staffId)
  // trước, rồi tới từng NV dùng chung (sharedStaffIds) — mỗi người 1 dòng tên + mã NV riêng, KHÔNG
  // gộp NV dùng chung vào 1 nhãn "+N NV dùng chung" nữa (phải mở tooltip mới thấy tên là ai).
  // Dùng tên thật từ bassoStaff thay vì field `name` tự do của account để không lệch khi account
  // đổi tên hiển thị riêng.
  function empCell(a) {
    const rows = [];
    if (a.staffId) {
      rows.push(`<div class="emp-name">${App.esc(bassoNameOf(a.staffId))}</div><div class="emp-sub">NV Basso #${App.esc(a.staffId)}</div>`);
    } else {
      rows.push('<div class="emp-name emp-shared-all">Chung (mọi NV)</div>');
    }
    (a.sharedStaffIds || []).forEach((id) => {
      rows.push(`<div class="emp-name emp-shared-name">${App.esc(bassoNameOf(id))}</div><div class="emp-sub">NV Basso #${App.esc(id)} · dùng chung</div>`);
    });
    return rows.join('');
  }

  // Vạch trạng thái trái mỗi dòng (đọc nhanh ở rìa mắt): đỏ = cần đăng nhập,
  // xanh = đang chạy (kết nối + tự động bật), xám = ổn nhưng tự động đang tắt.
  function healthClass(a) {
    if (a.connection !== 'connected') return 'st-alert';
    return a.autoEnabled !== false ? 'st-live' : 'st-quiet';
  }

  // 1 tài khoản = 1 dòng ĐỘC LẬP (không gom theo NV — 1 account có thể thuộc nhiều NV cùng lúc
  // qua sharedStaffIds nên gom sẽ phải lặp dòng). Cột Kênh sale KHÔNG lặp lại theo dòng nữa — được
  // gom thành 1 ô lớn cho cả nhóm (rowspan), render riêng bởi renderAccounts() và truyền vào đây
  // qua `kenhTdHtml` (chuỗi rỗng '' ở các dòng không phải dòng đầu nhóm). Đăng nhập bung chữ
  // (primary) khi CHƯA kết nối.
  function acctRow(a, kenhTdHtml) {
    const isFb = a.platform === 'facebook';
    const title = isFb ? (a.fbName || a.name || a.key) : (a.saleworkName || a.name || a.key);
    const need = a.connection !== 'connected';
    return `<tr class="acct-row ${healthClass(a)}" data-key="${App.esc(a.key)}" data-platform="${a.platform}">
      ${kenhTdHtml}
      <td class="acct-cell">${App.esc(title)}${isFb || !a.brand ? '' : ` ${brandTag(a.brand)}`}</td>
      <td>${chanTag(a.platform)}</td>
      <td class="acct-emp">${empCell(a)}</td>
      <td>${connBadge(a.connection)}</td>
      <td>${isFb ? '<span class="muted">—</span>' : targetTgl(a)}</td>
      <td class="acct-act-cell"><div class="acct-acts">
        <button class="ibtn${need ? ' primary' : ''}" data-action="login" title="Mở Chromium trên local-runner để đăng nhập">${IC.login}${need ? '<span>Đăng nhập</span>' : ''}</button>
        <button class="ibtn" data-action="edit" title="Sửa thông tin tài khoản">${IC.edit}</button>
        <button class="ibtn" data-action="dup" title="Thêm tài khoản khác, giữ sẵn NV chủ này">${IC.plus}</button>
        <button class="ibtn" data-action="check" title="Kiểm tra còn đăng nhập không">${IC.check}</button>
        <button class="ibtn danger" data-action="del" title="Xoá tài khoản">${IC.del}</button>
      </div></td>
    </tr>`;
  }

  // Sắp theo Kênh sale trước (gom các tài khoản cùng kênh sale lại gần nhau, tài khoản chưa gán
  // kênh sale nào đẩy xuống cuối), rồi trong cùng nhóm mới tới tên NV chủ ("chung" đẩy xuống cuối)
  // và kênh — dễ đọc dù không còn gom nhóm bằng dòng tiêu đề.
  function sortAccounts(list) {
    return [...list].sort((a, b) => {
      const ak = acctKenhInfo(a).list.join(', '), bk = acctKenhInfo(b).list.join(', ');
      if (!!ak !== !!bk) return ak ? -1 : 1;
      const kc = ak.localeCompare(bk, 'vi');
      if (kc) return kc;
      // Account "chung" (không staffId) luôn xếp SAU mọi account có NV chủ cụ thể.
      if (!!a.staffId !== !!b.staffId) return a.staffId ? -1 : 1;
      const an = a.staffId ? bassoNameOf(a.staffId) : (a.name || a.key);
      const bn = b.staffId ? bassoNameOf(b.staffId) : (b.name || b.key);
      const c = an.localeCompare(bn, 'vi');
      if (c) return c;
      return a.platform === b.platform ? 0 : (a.platform === 'facebook' ? 1 : -1);
    });
  }

  // Autocomplete cho ô "Kênh sale" trong modal Sửa tài khoản — gợi ý theo các tên đã gõ trên
  // account khác, đỡ gõ lại/gõ lệch chính tả (vd "Linh Dương" vs "Linh Duong").
  function refreshKenhSaleDatalist() {
    const list = $('zaKenhSaleList');
    if (!list) return;
    const names = [...new Set(accountsAll.map((a) => String(a.kenhSale || '').trim()).filter(Boolean))];
    list.innerHTML = names.map((k) => `<option value="${App.esc(k)}"></option>`).join('');
  }
  // Gom các tài khoản CÙNG kênh sale lại thành 1 ô "Kênh sale" lớn dùng rowspan, thay vì lặp lại
  // nhãn ở mỗi dòng. sortAccounts() đã xếp các tài khoản cùng nhóm kênh sale NẰM LIỀN NHAU nên chỉ
  // cần gom theo khối liên tiếp (không cần group-by toàn bảng).
  function renderAccounts(list) {
    accountsAll = list || [];
    refreshKenhSaleDatalist();
    if (!accountsAll.length) {
      zaloRows.innerHTML = '<tr><td colspan="7" class="muted" style="padding:16px;">Chưa có tài khoản nào. Bấm “Thêm tài khoản”.</td></tr>';
      return;
    }
    const sorted = sortAccounts(accountsAll);
    const html = [];
    let i = 0;
    while (i < sorted.length) {
      const key = acctKenhInfo(sorted[i]).list.join(', ');
      let j = i;
      while (j < sorted.length && acctKenhInfo(sorted[j]).list.join(', ') === key) j += 1;
      const groupSize = j - i;
      const kenhTd = `<td class="acct-kenh-cell" rowspan="${groupSize}">${kenhGroupLabel(acctKenhInfo(sorted[i]).list)}</td>`;
      for (let r = i; r < j; r += 1) html.push(acctRow(sorted[r], r === i ? kenhTd : ''));
      i = j;
    }
    zaloRows.innerHTML = html.join('');
  }
  async function loadZalo() {
    try {
      const [r] = await Promise.all([App.api('/api/accounts'), loadAcctKenhMap()]);
      renderAccounts(r.accounts || r.zalo || []);
    } catch (e) {
      zaloRows.innerHTML = `<tr><td colspan="7" class="muted" style="padding:16px;">Không tải được danh sách (local-runner offline?): ${App.esc(e.message)}</td></tr>`;
    }
  }

  // Ẩn/hiện field theo nền tảng: .pf-zalo chỉ cho Zalo, .pf-fb chỉ cho Facebook.
  function applyPlatformFields(platform) {
    const fb = platform === 'facebook';
    document.querySelectorAll('#zaloModal .pf-zalo').forEach((el) => { el.style.display = fb ? 'none' : ''; });
    document.querySelectorAll('#zaloModal .pf-fb').forEach((el) => { el.style.display = fb ? '' : 'none'; });
  }

  // Dựng panel checkbox "Dùng chung" — loại NV chủ hiện tại (zaStaffId, khỏi tự chọn mình) khỏi
  // danh sách, tick sẵn theo zaSharedSelected. Gọi lại mỗi khi mở modal hoặc đổi zaStaffId/tick.
  function renderSharedPanel() {
    const selfId = String(zaStaffId.value).trim();
    const rows = bassoStaff
      .filter((u) => String(u.user_id) !== selfId)
      .map((u) => {
        const id = String(u.user_id);
        const on = zaSharedSelected.has(id) ? ' checked' : '';
        return `<label class="ms-opt"><input type="checkbox" value="${App.esc(id)}"${on}/><span>${App.esc(u.name)} (#${App.esc(id)})</span></label>`;
      }).join('');
    zaSharedPanel.innerHTML = rows || '<div class="muted" style="padding:8px 9px;">Không có NV khác</div>';
    if (!zaSharedSelected.size) zaSharedLabel.textContent = '— Không dùng chung —';
    else if (zaSharedSelected.size === 1) zaSharedLabel.textContent = bassoNameOf([...zaSharedSelected][0]);
    else zaSharedLabel.textContent = `${zaSharedSelected.size} nhân viên`;
  }
  function toggleZaShared(open) {
    const willOpen = open != null ? open : zaSharedPanel.hidden;
    zaSharedPanel.hidden = !willOpen;
    zaSharedMs.classList.toggle('open', willOpen);
    zaSharedToggle.setAttribute('aria-expanded', String(willOpen));
  }
  zaSharedToggle.addEventListener('click', (e) => { e.stopPropagation(); toggleZaShared(); });
  zaSharedPanel.addEventListener('change', (e) => {
    const cb = e.target.closest('input[type="checkbox"]'); if (!cb) return;
    if (cb.checked) zaSharedSelected.add(cb.value); else zaSharedSelected.delete(cb.value);
    renderSharedPanel();
  });
  document.addEventListener('click', (e) => {
    if (!zaSharedPanel.hidden && !zaSharedMs.contains(e.target)) toggleZaShared(false);
  });

  function openZalo(a, presets) {
    presets = presets || {};
    zEditing = a ? a.key : null;
    const platform = a ? (a.platform || 'zalo') : (presets.platform || 'zalo');
    zaPlatform.value = platform;
    zaPlatform.disabled = !!a; // nền tảng bất biến khi sửa
    applyPlatformFields(platform);
    $('zaTitle').textContent = a ? 'Sửa tài khoản' : 'Thêm tài khoản';
    $('zaHint').style.display = a ? 'none' : '';
    zaKey.value = a ? a.key : '';
    zaKey.disabled = !!a; // không đổi key khi sửa
    zaName.value = a ? (a.name || '') : (presets.name || '');
    zaSalework.value = a ? (a.saleworkName || '') : '';
    zaFbName.value = a ? (a.fbName || '') : '';
    zaEmail.value = a ? (a.email || '') : '';
    zaPassword.value = a ? (a.password || '') : '';
    // Tài khoản/mật khẩu Zalo Basso dùng CHUNG field email/password của account (chỉ khác nhãn UI).
    zaLoginUser.value = a ? (a.email || '') : '';
    zaLoginPass.value = a ? (a.password || '') : '';
    zaPhone.value = a ? (a.phone || '') : '';
    zaStaffId.value = a ? (a.staffId || '') : (presets.staffId || '');
    zaKenhSale.value = a ? (a.kenhSale || '') : '';
    zaSharedSelected.clear();
    ((a && a.sharedStaffIds) || []).forEach((id) => zaSharedSelected.add(String(id)));
    toggleZaShared(false); // panel luôn đóng khi vừa mở modal
    renderSharedPanel();
    zaBrand.value = a ? (a.brand || '') : '';
    // Luôn mở sẵn khối "Phân bổ theo nhân viên" — đây là cơ chế QUYẾT ĐỊNH tài khoản gửi (không còn
    // là mục "nâng cao" tuỳ chọn như trước), kể cả khi thêm tài khoản mới.
    $('zaAdvanced').open = true;
    zaProxy.value = a ? (a.proxy || '') : '';
    zaAuto.value = a && a.autoEnabled === false ? 'false' : 'true';
    zaTarget.value = a && a.notifyTarget === 'personal' ? 'personal' : 'group';
    zm.classList.add('show');
  }
  function closeZalo() { zm.classList.remove('show'); }

  async function saveZalo() {
    const platform = zaPlatform.value === 'facebook' ? 'facebook' : 'zalo';
    const key = zaKey.value.trim();
    const body = {
      name: zaName.value.trim(),
      phone: zaPhone.value.trim(), staffId: zaStaffId.value.trim(),
      sharedStaffIds: [...zaSharedSelected],
      kenhSale: zaKenhSale.value.trim(),
      proxy: zaProxy.value.trim(), autoEnabled: zaAuto.value === 'true',
    };
    if (platform === 'facebook') {
      body.fbName = zaFbName.value.trim();
      body.email = zaEmail.value.trim();
      body.password = zaPassword.value;
    } else {
      body.saleworkName = zaSalework.value.trim();
      body.brand = zaBrand.value.trim().toUpperCase();
      body.notifyTarget = zaTarget.value === 'personal' ? 'personal' : 'group';
      // Tài khoản/mật khẩu để TỰ đăng nhập lại Zalo Basso (dùng chung field email/password).
      body.email = zaLoginUser.value.trim();
      // Mật khẩu không được API trả về (ẩn) -> chỉ gửi khi NV nhập mới, tránh ghi đè rỗng khi sửa.
      if (zaLoginPass.value) body.password = zaLoginPass.value;
    }
    if (!key || !body.name) { App.toast('❌ Cần điền: Mã profile và Tên nhân viên', 5000); return; }
    if (platform === 'zalo' && !body.saleworkName) { App.toast('❌ Zalo cần "Tên trong dropdown"', 5000); return; }
    try {
      if (zEditing) {
        await App.api(`/api/accounts/${encodeURIComponent(zEditing)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        App.toast(`✅ Đã lưu tài khoản ${platLabel(platform)}`);
      } else {
        const r = await App.api('/api/accounts', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: platform, key, ...body }),
        });
        App.toast(`✅ ${r.message || 'Đã thêm tài khoản'}`, 7000);
      }
      closeZalo();
      await loadZalo();
    } catch (e) {
      App.toast(`❌ ${e.message}`, 6000);
    }
  }

  async function rowAction(action, key) {
    const a = findAcct(key);
    const platform = a ? a.platform : 'zalo';
    if (action === 'edit') return openZalo(a || { key });
    // "dup": mở modal Thêm tài khoản MỚI, điền sẵn NV chủ của dòng này (đỡ gõ lại staffId khi
    // 1 NV có nhiều account, vd theo brand khác nhau).
    if (action === 'dup') return openZalo(null, { platform, name: a && a.staffId ? bassoNameOf(a.staffId) : (a ? a.name : ''), staffId: a ? a.staffId : '' });
    if (action === 'login') {
      try { const r = await App.api(`/api/accounts/${encodeURIComponent(key)}/login`, { method: 'POST' });
        App.toast(`🖥️ ${r.message || 'Đang mở Chromium trên máy local-runner'}`, 7000);
      } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
      return undefined;
    }
    if (action === 'check') {
      App.toast('⏳ Đang kiểm tra kết nối (mở trình duyệt)…', 4000);
      try { const r = await App.api(`/api/accounts/${encodeURIComponent(key)}/check`, { method: 'POST' });
        App.toast(r.loggedIn ? '✅ Còn đăng nhập' : `⚠️ Mất kết nối — cần đăng nhập lại${r.error ? ` (${r.error})` : ''}`, 6000);
        loadZalo();
      } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
      return undefined;
    }
    if (action === 'del') {
      if (!confirm(`Xoá tài khoản ${platLabel(platform)} "${(a && a.name) || key}"? Session đăng nhập cũng bị xoá.`)) return undefined;
      try { await App.api(`/api/accounts/${platform}/${encodeURIComponent(key)}`, { method: 'DELETE' });
        App.toast('Đã xoá tài khoản'); loadZalo();
      } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
      return undefined;
    }
    if (action === 'target') {
      const next = a && a.notifyTarget === 'personal' ? 'group' : 'personal';
      try { await App.api(`/api/accounts/${encodeURIComponent(key)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notifyTarget: next }),
        });
        App.toast(next === 'personal' ? 'Kiểu báo: CÁ NHÂN (nhắn tin cá nhân)' : 'Kiểu báo: NHÓM (báo vào nhóm)');
        loadZalo();
      } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
    }
    return undefined;
  }

  // Ẩn/hiện cột Nhân viên trong bảng Tài khoản. NV phụ trách là yếu tố QUYẾT ĐỊNH tài khoản gửi
  // (Kênh sale chỉ còn để hiển thị/gom nhóm) nên mặc định HIỆN cột này. Nhớ lựa chọn qua
  // localStorage để không phải bấm lại mỗi lần vào Cài đặt.
  const EMP_COL_LS_KEY = 'mi.settings.showEmpCol';
  const zaloTable = $('zaloTable');
  const toggleEmpColBtn = $('toggleEmpCol');
  function applyEmpColVis(show) {
    zaloTable.classList.toggle('hide-emp-col', !show);
    toggleEmpColBtn.textContent = show ? 'Ẩn cột Nhân viên' : 'Hiện cột Nhân viên';
  }
  applyEmpColVis(localStorage.getItem(EMP_COL_LS_KEY) !== '0');
  toggleEmpColBtn.addEventListener('click', () => {
    const show = zaloTable.classList.contains('hide-emp-col');
    applyEmpColVis(show);
    try { localStorage.setItem(EMP_COL_LS_KEY, show ? '1' : '0'); } catch (_) { /* private mode -> bỏ qua */ }
  });

  $('addZaloBtn').addEventListener('click', () => openZalo(null, {}));
  zaPlatform.addEventListener('change', () => applyPlatformFields(zaPlatform.value));
  // Đổi Staff ID giữa lúc modal đang mở -> khỏi tự chọn mình: bỏ tick nếu trùng, vẽ lại panel.
  zaStaffId.addEventListener('input', () => {
    zaSharedSelected.delete(String(zaStaffId.value).trim());
    renderSharedPanel();
  });
  $('zaCancel').addEventListener('click', closeZalo);
  $('zaSave').addEventListener('click', saveZalo);
  zm.addEventListener('click', (e) => { if (e.target === zm) closeZalo(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeZalo(); });
  zaloRows.addEventListener('click', (e) => {
    const b = e.target.closest('[data-action]'); if (!b) return;
    const block = b.closest('.acct-row'); if (!block) return undefined;
    return rowAction(b.dataset.action, block.dataset.key);
  });
  loadZalo();

  // Khách báo qua Facebook nay quản ở trang Danh bạ (theo SĐT + link + NV phụ trách) — bỏ tab riêng.

  // ---------------- Proxy theo tài khoản Zalo & Facebook (nối backend thật) ----------------
  const proxyRows = $('proxyRows');

  function proxyStatusPill(p) {
    return p
      ? '<span class="pill da">Đang dùng</span>'
      : '<span class="pill chua">Không dùng</span>';
  }
  function renderProxy(list) {
    if (!list || !list.length) {
      proxyRows.innerHTML = '<tr><td colspan="5" class="muted" style="padding:16px;">Chưa có tài khoản Zalo hoặc Facebook nào. Thêm tài khoản ở tab “Tài khoản”.</td></tr>';
      return;
    }
    proxyRows.innerHTML = list.map((a) => `
      <tr class="main-row" data-key="${App.esc(a.key)}">
        <td class="cust">${App.esc(a.name || a.key)}</td>
        <td>${App.esc(a.saleworkName || a.fbName || '')} <span class="muted" style="font-size:11px">${a.platform === 'facebook' ? '(FB)' : '(Zalo)'}</span></td>
        <td>
          <div class="note-cell">
            <input class="note-input proxy-input" data-key="${App.esc(a.key)}" value="${App.esc(a.proxy || '')}" placeholder="host:port hoặc user:pass@host:port" />
          </div>
        </td>
        <td class="center" data-cell="status">${proxyStatusPill(a.proxy)}</td>
        <td>
          <button class="link-btn" data-action="save-proxy">Lưu</button>
          <button class="link-btn" data-action="clear-proxy" style="color:var(--danger,#d33)">Xoá</button>
        </td>
      </tr>`).join('');
  }
  async function loadProxy() {
    proxyRows.innerHTML = '<tr><td colspan="5" class="muted" style="padding:16px;">Đang tải…</td></tr>';
    try {
      const r = await App.api('/api/accounts');
      renderProxy(r.accounts || r.zalo || []);
    } catch (e) {
      proxyRows.innerHTML = `<tr><td colspan="5" class="muted" style="padding:16px;">Không tải được danh sách (local-runner offline?): ${App.esc(e.message)}</td></tr>`;
    }
  }
  async function saveProxy(key, proxy, tr) {
    try {
      await App.api(`/api/accounts/${encodeURIComponent(key)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proxy }),
      });
      const cell = tr && tr.querySelector('[data-cell="status"]');
      if (cell) cell.innerHTML = proxyStatusPill(proxy);
      App.toast(proxy ? '✅ Đã lưu proxy cho tài khoản này' : 'Đã xoá proxy của tài khoản này');
    } catch (e) {
      App.toast(`❌ ${e.message}`, 6000);
    }
  }

  proxyRows.addEventListener('click', (e) => {
    const b = e.target.closest('[data-action]'); if (!b) return;
    const tr = b.closest('tr.main-row'); if (!tr) return;
    const key = tr.dataset.key;
    const input = tr.querySelector('.proxy-input');
    if (b.dataset.action === 'clear-proxy') { if (input) input.value = ''; return saveProxy(key, '', tr); }
    return saveProxy(key, input ? input.value.trim() : '', tr);
  });
  proxyRows.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const input = e.target.closest('.proxy-input'); if (!input) return;
    const tr = input.closest('tr.main-row');
    saveProxy(tr.dataset.key, input.value.trim(), tr);
  });
  $('proxyReload').addEventListener('click', loadProxy);

  // ---------------- Chế độ (nối backend thật) ----------------
  let autoEnabled = false;
  let scheduleTime = '';

  // Điều khiển 1 công tắc (switch): trạng thái on/off, nhãn, và trạng thái "cần chú ý" (muted = hổ phách).
  function setSwitch(el, on, label, opts) {
    if (!el) return;
    opts = opts || {};
    el.setAttribute('aria-checked', on ? 'true' : 'false');
    el.classList.toggle('switch-muted', !!opts.muted);
    if (opts.disabled) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
    const t = el.querySelector('.switch-text');
    if (t) t.textContent = label;
  }

  function renderAutoBadge(a) {
    autoEnabled = !!(a && a.enabled);
    const el = $('autoBadge');
    const sched = a && a.scheduleTime;
    // Sau restart: bật nhưng đang chờ admin bấm "Quét & gửi" -> báo rõ để không tưởng nhầm là đang chạy.
    const paused = autoEnabled && a && a.awaitingResume;
    const label = !autoEnabled ? 'Tắt' : (paused ? 'Tạm dừng' : 'Bật');
    setSwitch(el, autoEnabled, label, { muted: paused });
    const detail = $('autoDetail');
    if (detail) {
      if (paused) detail.textContent = 'Tạm dừng sau khởi động — bấm "Quét & gửi" ở trang Hàng về để tiếp tục.';
      else if (autoEnabled && sched) detail.textContent = `Đang bật · gửi lúc ${sched} mỗi ngày.`;
      else if (autoEnabled) detail.textContent = `Đang bật · gửi mỗi ${Math.round(((a && a.intervalMs) || 0) / 1000)}s.`;
      else detail.textContent = '';
    }
    renderSchedule(a);
    renderAlert(a);
    renderAutoShip(a);
  }

  // ---- Tự động báo ship (công tắc riêng) ----
  let shipEnabled = false;
  let runnerOnline = true; // cập nhật từ loadHealth để cảnh báo khi runner offline
  function renderAutoShip(a) {
    if (!a) return;
    shipEnabled = !!a.shipEnabled;
    setSwitch($('autoShipBadge'), shipEnabled, shipEnabled ? 'Bật' : 'Tắt');
    const st = $('autoShipStatus');
    if (!st) return;
    const parts = [];
    // Trạng thái SEED (chốt "ảnh chụp tồn cũ" lúc bật): đang chạy / đã xong.
    if (shipEnabled && a.shipSeeding) {
      parts.push('<span style="color:var(--accent,#b8860b)">⏳ Đang chuẩn bị: đánh dấu đơn tồn cũ (đã có sẵn ND ship) để không gửi nhầm…</span>');
    } else if (shipEnabled && a.lastShipSeed) {
      const sAt = a.lastShipSeed.at ? new Date(a.lastShipSeed.at).toLocaleString('vi-VN') : '';
      parts.push(`Đã đánh dấu <strong>${a.lastShipSeed.seeded || 0}</strong> đơn tồn cũ lúc bật${sAt ? ` (${App.esc(sAt)})` : ''} — chỉ gửi ND ship phát sinh sau đó.`);
    }
    const r = a.lastShipResult;
    if (r && (r.sent || r.failed)) {
      const at = a.lastShipRun ? new Date(a.lastShipRun).toLocaleString('vi-VN') : '';
      parts.push(`Lần gửi ship gần nhất${at ? ` (${App.esc(at)})` : ''}: ${r.sent || 0} ✅ / ${r.failed || 0} ❌`);
    } else if (r && r.skipped && r.reason) {
      parts.push(`Lượt ship gần nhất bỏ qua: ${App.esc(r.reason)}`);
    }
    // Cảnh báo: bật báo ship nhưng runner (Chrome) offline -> chưa gửi được, sẽ gửi bù khi runner mở lại.
    if (shipEnabled && runnerOnline === false) {
      parts.push('<span style="color:var(--danger,#d33)">⚠️ Local-runner (Chrome) offline — đơn báo ship sẽ tự gửi khi runner mở lại.</span>');
    }
    st.innerHTML = parts.join(' · ');
  }

  async function toggleAutoShip() {
    const next = !shipEnabled;
    if (next && !confirm('Bật TỰ ĐỘNG báo ship?\n\n• Đơn đủ điều kiện có nội dung báo ship được tự nhắn ngay, không chờ giờ (cần local-runner mở & đăng nhập Zalo).\n• Các đơn ĐANG có sẵn ND ship lúc này sẽ được đánh dấu "tồn cũ" và KHÔNG gửi — chỉ gửi ND ship phát sinh SAU khi bật.')) return;
    try {
      const a = await App.api('/api/auto-notify/ship-toggle', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }),
      });
      renderAutoBadge(a); // đồng bộ lại cả badge ship (renderAutoBadge -> renderAutoShip)
      App.toast(next ? '✅ Đã bật tự động báo ship (đang đánh dấu đơn tồn cũ…)' : 'Đã tắt tự động báo ship');
    } catch (e) {
      App.toast(`❌ ${e.message}`, 5000);
    }
  }

  // ---- Tự động báo ship — Quản lý giao hàng (Pha 2, công tắc riêng, độc lập ship cũ) ----
  let ship2Enabled = false;
  function renderAutoShip2(a) {
    if (!a) return;
    ship2Enabled = !!a.enabled;
    setSwitch($('autoShip2Badge'), ship2Enabled, ship2Enabled ? 'Bật' : 'Tắt');
    const st = $('autoShip2Status');
    if (!st) return;
    const parts = [];
    if (ship2Enabled && a.seeding) {
      parts.push('<span style="color:var(--accent,#b8860b)">⏳ Đang chuẩn bị: đánh dấu vận đơn tồn cũ đủ điều kiện để không gửi nhầm…</span>');
    } else if (ship2Enabled && a.lastSeed) {
      const sAt = a.lastSeed.at ? new Date(a.lastSeed.at).toLocaleString('vi-VN') : '';
      parts.push(`Đã đánh dấu <strong>${a.lastSeed.seeded || 0}</strong> vận đơn tồn cũ lúc bật${sAt ? ` (${App.esc(sAt)})` : ''} — chỉ gửi vận đơn mới đủ điều kiện sau đó.`);
    }
    const r = a.lastResult;
    if (r && (r.sent || r.failed)) {
      const at = a.lastRun ? new Date(a.lastRun).toLocaleString('vi-VN') : '';
      parts.push(`Lần quét gần nhất${at ? ` (${App.esc(at)})` : ''}: ${r.sent || 0} ✅ / ${r.failed || 0} ❌`);
      if (r.gaveUp) {
        parts.push(`<span style="color:var(--danger,#d33)">⚠️ ${r.gaveUp} đơn lỗi ${a.maxRetries || 2} lần liên tiếp, đã ngừng tự thử — gửi tay ở Quản lý giao hàng.</span>`);
      }
    } else if (r && r.skipped && r.reason) {
      parts.push(`Lượt gần nhất bỏ qua: ${App.esc(r.reason)}`);
    }
    const sr = a.lastSafetyResult;
    if (sr && (sr.sent || sr.alerted)) {
      const at = a.lastSafetyRun ? new Date(a.lastSafetyRun).toLocaleString('vi-VN') : '';
      parts.push(`Lưới an toàn 17:00 gần nhất${at ? ` (${App.esc(at)})` : ''}: ${sr.sent || 0} đã gửi · ${sr.alerted || 0} đã cảnh báo NV.`);
    }
    if (ship2Enabled && runnerOnline === false) {
      parts.push('<span style="color:var(--danger,#d33)">⚠️ Local-runner (Chrome) offline — vận đơn sẽ tự gửi khi runner mở lại.</span>');
    }
    st.innerHTML = parts.join(' · ');
  }

  async function toggleAutoShip2() {
    const next = !ship2Enabled;
    if (next && !confirm('Bật TỰ ĐỘNG báo ship — Quản lý giao hàng?\n\n• AhaMove: tự nhắn khách NGAY khi có link theo dõi shipper.\n• ĐVVC khác: gửi ngay khi đủ điều kiện, không chờ giờ; Viettel/GHTK cần giao shipper, Grab cần link.\n• Cần local-runner mở & đăng nhập Zalo.\n• Các vận đơn ĐANG đủ điều kiện lúc này sẽ được đánh dấu "tồn cũ" và KHÔNG gửi — chỉ gửi vận đơn mới đủ điều kiện SAU khi bật.')) return;
    try {
      const a = await App.api('/api/shipping-auto/toggle', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }),
      });
      renderAutoShip2(a);
      App.toast(next ? '✅ Đã bật tự động báo ship (Quản lý giao hàng)' : 'Đã tắt tự động báo ship (Quản lý giao hàng)');
    } catch (e) {
      App.toast(`❌ ${e.message}`, 5000);
    }
  }

  // ---- Mẫu báo ship theo ĐVVC (Pha 3) — registry (link/tracking) cố định ở server, chỉ TEXT sửa được ----
  const TYPE_LABEL = { link: 'link theo dõi shipper', tracking: 'mã vận đơn', fallback: 'dùng chung cho ĐVVC chưa khai riêng' };
  function renderShipTplRow(c) {
    return `
      <div class="mode-row shiptpl-row" data-shipid="${App.esc(c.shippingId)}" style="flex-direction:column;align-items:stretch;gap:8px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <strong>${App.esc(c.name)}</strong>
          <span class="muted" style="font-size:12px;">(${TYPE_LABEL[c.type] || c.type})</span>
          <span class="muted shiptpl-badge" style="margin-left:auto;font-size:12px;">${c.isCustom ? 'Đã tuỳ chỉnh' : 'Mặc định'}</span>
        </div>
        <textarea class="note-input shiptpl-text" rows="5" style="width:100%;box-sizing:border-box;font-family:inherit;font-size:13px;">${App.esc(c.current)}</textarea>
        <div class="mode-hint shiptpl-preview" style="white-space:pre-wrap;background:var(--bg,#f8fafc);border:1px solid var(--border,#eceff4);border-radius:8px;padding:8px 10px;">${App.esc(c.preview)}</div>
        <div style="display:flex;gap:8px;">
          <button class="btn accent small shiptpl-save">Lưu</button>
          <button class="btn secondary small shiptpl-reset" ${c.isCustom ? '' : 'disabled'}>Khôi phục mặc định</button>
        </div>
      </div>`;
  }

  async function loadShipTemplates() {
    const el = $('shipTplList');
    if (!el) return;
    el.innerHTML = '<div class="muted" style="padding:16px;">Đang tải…</div>';
    try {
      const r = await App.api('/api/shipping/templates');
      el.innerHTML = (r.carriers || []).map(renderShipTplRow).join('');
      bindShipTplRows();
    } catch (e) {
      el.innerHTML = `<div class="muted" style="padding:16px;">Lỗi: ${App.esc(e.message)}</div>`;
    }
  }

  function bindShipTplRows() {
    document.querySelectorAll('#shipTplList .shiptpl-row').forEach((row) => {
      const id = row.dataset.shipid;
      const ta = row.querySelector('.shiptpl-text');
      const previewEl = row.querySelector('.shiptpl-preview');
      let debounceTimer;
      ta.addEventListener('input', () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(async () => {
          try {
            const r = await App.api('/api/shipping/templates/preview', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ shippingId: id, message: ta.value }),
            });
            previewEl.textContent = r.preview;
          } catch (_) { /* gõ dở, bỏ qua lỗi preview */ }
        }, 400);
      });
      row.querySelector('.shiptpl-save').onclick = async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await App.api('/api/shipping/templates', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shippingId: id, message: ta.value }),
          });
          App.toast('✅ Đã lưu mẫu báo ship.');
          loadShipTemplates();
        } catch (err) {
          App.toast('❌ ' + err.message, 5000);
          btn.disabled = false;
        }
      };
      row.querySelector('.shiptpl-reset').onclick = async () => {
        if (!confirm('Khôi phục mẫu mặc định? Nội dung tuỳ chỉnh hiện tại sẽ mất.')) return;
        try {
          await App.api('/api/shipping/templates', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shippingId: id, message: '' }),
          });
          App.toast('Đã khôi phục mẫu mặc định.');
          loadShipTemplates();
        } catch (err) {
          App.toast('❌ ' + err.message, 5000);
        }
      };
    });
  }

  // ---- Nhắc ra Zalo (nội bộ) ----
  let alertEnabled = false;
  function renderAlert(a) {
    if (!a) return;
    alertEnabled = !!a.alertEnabled;
    setSwitch($('alertBadge'), alertEnabled, alertEnabled ? 'Bật' : 'Tắt');
    const setIf = (id, val) => { const el = $(id); if (el && document.activeElement !== el) el.value = val || ''; };
    setIf('alertAccount', a.alertAccount);
    setIf('alertPhone', a.alertPhone);
    setIf('alertName', a.alertName);
    const st = $('alertStatus');
    if (st) {
      if (a.lastAlert && a.lastAlert.at) {
        const t = new Date(a.lastAlert.at).toLocaleString('vi-VN');
        st.innerHTML = a.lastAlert.ok
          ? `<span style="color:var(--primary)">✓ Đã gửi nhắc lúc ${App.esc(t)}${a.lastAlert.phone ? ` tới ${App.esc(a.lastAlert.phone)}` : ''}</span>`
          : `<span style="color:var(--danger,#d33)">✗ Nhắc lỗi lúc ${App.esc(t)}: ${App.esc(a.lastAlert.error || '')}</span>`;
      } else {
        st.textContent = '';
      }
    }
  }

  async function toggleAlert() {
    const next = !alertEnabled;
    if (next && !($('alertPhone').value || '').trim()) {
      App.toast('❌ Nhập SĐT nhận trước khi bật', 5000); return;
    }
    try {
      const a = await App.api('/api/auto-notify/alert', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next, account: $('alertAccount').value.trim(), phone: $('alertPhone').value.trim(), name: $('alertName').value.trim() }),
      });
      renderAlert(a);
      App.toast(next ? '✅ Đã bật nhắc ra Zalo' : 'Đã tắt nhắc ra Zalo');
    } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
  }

  async function saveAlert() {
    try {
      const a = await App.api('/api/auto-notify/alert', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: $('alertAccount').value.trim(), phone: $('alertPhone').value.trim(), name: $('alertName').value.trim() }),
      });
      renderAlert(a);
      App.toast('✅ Đã lưu cấu hình nhắc Zalo');
    } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
  }

  async function testAlert() {
    const btn = $('alertTest');
    const label = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Đang gửi…';
    try {
      const r = await App.api('/api/auto-notify/alert-test', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: $('alertAccount').value.trim(), phone: $('alertPhone').value.trim(), name: $('alertName').value.trim() }),
      });
      App.toast(r.ok ? '✅ Đã gửi tin thử — kiểm tra Zalo của bạn' : `❌ Gửi thử lỗi: ${r.error || 'không rõ'}`, 7000);
    } catch (e) { App.toast(`❌ ${e.message}`, 7000); }
    finally { btn.disabled = false; btn.innerHTML = label; }
  }

  // Đổ giờ gửi + trạng thái lượt kế vào ô nhập (không đè khi admin đang gõ).
  function renderSchedule(a) {
    if (!a) return;
    scheduleTime = a.scheduleTime || '';
    const input = $('scheduleInput');
    if (input && document.activeElement !== input) input.value = scheduleTime;
    const pcInput = $('precheckInput');
    if (pcInput && document.activeElement !== pcInput) pcInput.value = (a.precheckMinutes != null ? a.precheckMinutes : 30);
    // Dòng "giờ gửi kế tiếp"
    const nextEl = $('scheduleNext');
    if (nextEl) {
      if (!autoEnabled) nextEl.textContent = '';
      else if (!scheduleTime) nextEl.textContent = '· đang gửi ngay khi có hàng về';
      else {
        const s = a.schedule || {};
        const label = s.next === 'done_today' ? 'đã gửi lượt hôm nay'
          : s.next === 'due' ? 'đã tới giờ — sẽ gửi ở lần kiểm tra kế'
            : 'sẽ gửi hôm nay lúc ' + scheduleTime;
        nextEl.textContent = '· ' + label + (a.timezone ? ` (${a.timezone})` : '');
      }
    }
    // Dòng "giờ nhắc"
    const pcNext = $('precheckNext');
    if (pcNext) {
      const s = a.schedule || {};
      pcNext.textContent = (scheduleTime && s.precheckTime) ? `· nhắc lúc ${s.precheckTime}` : '';
    }
    // Kết quả lần nhắc gần nhất (nếu có)
    renderPrecheckResult(a.lastPrecheck);
  }

  // Hiển thị kết quả lần "nhắc soạn ND" gần nhất do bot tự chạy trước giờ gửi.
  function renderPrecheckResult(lp) {
    const box = $('precheckResult');
    if (!box) return;
    if (!lp) { box.style.display = 'none'; box.innerHTML = ''; return; }
    const t = lp.at ? new Date(lp.at).toLocaleString('vi-VN') : '';
    const willSend = lp.willSend != null ? lp.willSend : lp.ready;
    const head = `🔔 Nhắc lúc ${App.esc(t)}: <strong style="color:var(--primary)">${willSend}</strong> đơn sẽ gửi · <strong>${lp.missingContent}</strong> thiếu ND`;
    let body = '';
    if (lp.missingContent) {
      const names = (lp.missingList || []).slice(0, 20)
        .map((o) => App.esc(o.customerName || o.orderCode || '?') + (o.staff ? ` (${App.esc(o.staff)})` : ''))
        .join(', ');
      body += `<div style="margin-top:4px; color:var(--danger,#d33)">⚠️ Cần soạn nốt nội dung: ${names}${(lp.missingList || []).length > 20 ? '…' : ''}</div>`;
    } else {
      body += '<div style="margin-top:4px; color:var(--primary)">✓ Tất cả đơn sẽ gửi đều đã có nội dung.</div>';
    }
    const skipLine = fmtSkipReasons(lp);
    if (skipLine) body += `<div style="margin-top:4px;" class="muted">Bỏ qua: ${skipLine}</div>`;
    box.style.display = '';
    box.innerHTML = head + body;
  }

  async function toggleAuto() {
    const next = !autoEnabled;
    if (next) {
      const msg = scheduleTime
        ? `Bật TỰ ĐỘNG báo hàng? Mỗi ngày lúc ${scheduleTime} hệ thống sẽ gửi tin cho mọi đơn "Chưa báo" đã có nội dung.`
        : 'Bật TỰ ĐỘNG báo hàng? Chưa đặt giờ cố định nên hệ thống sẽ gửi NGAY cho mọi đơn "Chưa báo".';
      if (!confirm(msg)) return;
    }
    try {
      const a = await App.api('/api/auto-notify/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      renderAutoBadge(a);
      App.toast(next ? '✅ Đã bật tự động báo hàng' : 'Đã tắt tự động báo hàng');
    } catch (e) {
      App.toast(`❌ ${e.message}`, 5000);
    }
  }

  async function saveSchedule() {
    const time = ($('scheduleInput').value || '').trim();
    const pcRaw = ($('precheckInput').value || '').trim();
    const body = { time };
    if (pcRaw !== '') body.precheckMinutes = Number(pcRaw);
    try {
      const a = await App.api('/api/auto-notify/schedule', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      renderAutoBadge(a);
      const pcMsg = a.precheckMinutes > 0 ? `, nhắc trước ${a.precheckMinutes} phút` : '';
      App.toast(time ? `✅ Đã đặt giờ gửi: ${a.scheduleTime}${pcMsg}` : '✅ Đã bỏ hẹn giờ — gửi ngay khi có hàng về');
    } catch (e) {
      App.toast(`❌ ${e.message}`, 6000);
    }
  }

  // Gộp các lý do "bỏ qua ngoài thiếu ND" thành 1 dòng dễ đọc.
  function fmtSkipReasons(r) {
    const parts = [];
    if (r.skippedBacklog) parts.push(`${r.skippedBacklog} tồn cũ (về trước khi bật auto)`);
    if (r.skippedDelayed) parts.push(`${r.skippedDelayed} đã Delay`);
    if (r.skippedAutoOff) parts.push(`${r.skippedAutoOff} account tắt auto`);
    if (r.skippedNoAccount) parts.push(`${r.skippedNoAccount} không khớp account`);
    if (r.skippedBrand) parts.push(`${r.skippedBrand} chưa có Zalo brand`);
    return parts.join(' · ');
  }

  async function runPreview() {
    const box = $('previewResult');
    const btn = $('previewBtn');
    const label = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Đang kiểm tra…';
    box.style.display = '';
    box.innerHTML = 'Đang quét đơn "Chưa báo"…';
    try {
      const r = await App.api('/api/auto-notify/preview');
      const willSend = r.willSend != null ? r.willSend : r.ready;
      const when = r.scheduleTime ? `lúc ${r.scheduleTime}` : '(chưa đặt giờ)';
      const missWarn = r.missingContent
        ? `<span style="color:var(--danger,#d33)">⚠️ ${r.missingContent} đơn CHƯA có nội dung báo hàng — sẽ bị bỏ qua tới giờ gửi.</span>`
        : '<span style="color:var(--primary)">✓ Mọi đơn sẽ gửi đều đã có nội dung.</span>';
      const names = (r.missingList || []).slice(0, 20)
        .map((o) => App.esc(o.customerName || o.orderCode || '?') + (o.staff ? ` (${App.esc(o.staff)})` : ''))
        .join(', ');
      const skipLine = fmtSkipReasons(r);
      box.innerHTML = `
        <div><strong style="color:var(--primary)">${willSend}</strong> đơn SẼ GỬI ${when} · <strong>${r.missingContent}</strong> thiếu ND · ${r.skippedOther || 0} bỏ qua khác · ${r.alreadyHandled} đã báo <span class="muted">(tổng ${r.scanned} đơn "Chưa báo")</span></div>
        <div style="margin-top:6px;">${missWarn}</div>
        ${r.missingContent ? `<div style="margin-top:6px;" class="muted">Thiếu ND: ${names}${r.missingList.length > 20 ? '…' : ''}</div>` : ''}
        ${skipLine ? `<div style="margin-top:6px;" class="muted">Bỏ qua: ${skipLine}</div>` : ''}
        ${!r.runnerOnline ? '<div style="margin-top:6px; color:var(--danger,#d33)">⚠️ Local-runner đang offline — tới giờ sẽ không gửi được cho tới khi online lại.</div>' : ''}`;
    } catch (e) {
      box.innerHTML = `<span style="color:var(--danger,#d33)">❌ ${App.esc(e.message)}</span>`;
    } finally {
      btn.disabled = false; btn.innerHTML = label;
    }
  }

  // ---- Chặn an toàn khi test (TEST_MODE + whitelist SĐT) ----
  let testMode = false;
  let testKnown = false; // đã biết trạng thái thật từ runner chưa (tránh render khi offline)

  function renderTestMode(t, online = true) {
    const badge = $('testModeBadge');
    const saveBtn = $('testPhonesSave');
    const input = $('testPhonesInput');
    if (!online || !t) {
      testKnown = false;
      setSwitch(badge, false, 'Local-runner offline', { muted: true, disabled: true });
      saveBtn.disabled = true;
      return;
    }
    testKnown = true;
    testMode = !!t.testMode;
    setSwitch(badge, testMode, testMode ? 'Bật' : 'Tắt');
    saveBtn.disabled = false;
    // Không đè khi người dùng đang gõ (loadHealth chạy nền mỗi 15s).
    if (document.activeElement !== input) input.value = (t.testPhones || []).join(', ');
  }

  async function saveTestMode(patch, okMsg) {
    const t = await App.api('/api/test-mode', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    renderTestMode(t, true);
    if (okMsg) App.toast(okMsg);
    return t;
  }

  async function toggleTestMode() {
    if (!testKnown) { App.toast('⚠️ Local-runner offline — chưa đổi được', 4000); return; }
    const next = !testMode;
    if (!next && !confirm('TẮT chặn an toàn? Bot sẽ gửi tới SĐT THẬT của MỌI khách. Chắc chắn?')) return;
    try {
      await saveTestMode({ testMode: next },
        next ? '✅ Đã bật chặn an toàn (chỉ gửi số trong danh sách)' : '⚠️ Đã tắt chặn an toàn — sẽ gửi khách thật');
    } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
  }

  async function saveTestPhones() {
    if (!testKnown) { App.toast('⚠️ Local-runner offline — chưa lưu được', 4000); return; }
    try {
      await saveTestMode({ testPhones: $('testPhonesInput').value }, '✅ Đã lưu danh sách số test');
    } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
  }

  // ---- Tự tạo mã QR chuyển khoản (bật/tắt qua UI thay vì sửa .env + restart) ----
  let qrEnabled = false;
  let qrEnabledKnown = false;

  function renderQrEnabled(t, online = true) {
    const badge = $('qrEnabledBadge');
    if (!badge) return;
    if (!online || !t) {
      qrEnabledKnown = false;
      setSwitch(badge, false, 'Local-runner offline', { muted: true, disabled: true });
      return;
    }
    qrEnabledKnown = true;
    qrEnabled = !!t.enabled;
    setSwitch(badge, qrEnabled, qrEnabled ? 'Bật' : 'Tắt');
  }

  async function toggleQrEnabled() {
    if (!qrEnabledKnown) { App.toast('⚠️ Local-runner offline — chưa đổi được', 4000); return; }
    const next = !qrEnabled;
    if (next && !confirm('BẬT tự tạo mã QR chuyển khoản? Bot sẽ tự gửi QR cho khách thật (đã chạy thử kỹ ở tab Test QR chưa?). Chắc chắn?')) return;
    try {
      const t = await App.api('/api/qr-enabled', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }),
      });
      renderQrEnabled(t, true);
      App.toast(next ? '✅ Đã bật tự tạo mã QR chuyển khoản' : '⏸️ Đã tắt tự tạo mã QR chuyển khoản');
    } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
  }

  // ---- SĐT loại trừ không gửi mã QR chuyển khoản ----
  let qrExcludeLoaded = false;

  async function loadQrExcludePhones() {
    const input = $('qrExcludePhonesInput');
    if (!input || qrExcludeLoaded) return;
    try {
      const r = await App.api('/api/qr-exclude-phones');
      if (document.activeElement !== input) input.value = (r.excludePhones || []).join(', ');
      qrExcludeLoaded = true;
    } catch { /* offline -> giữ ô trống, thử lại lần sau mở tab */ }
  }

  async function saveQrExcludePhones() {
    try {
      const r = await App.api('/api/qr-exclude-phones', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ excludePhones: $('qrExcludePhonesInput').value }),
      });
      $('qrExcludePhonesInput').value = (r.excludePhones || []).join(', ');
      App.toast('✅ Đã lưu danh sách SĐT loại trừ');
    } catch (e) { App.toast(`❌ ${e.message}`, 6000); }
  }

  async function loadHealth() {
    try {
      const h = await App.api('/api/health');
      const lb = $('localBadge');
      lb.textContent = 'Local-runner: ' + (h.localRunner.online ? 'online' : 'offline');
      lb.className = 'badge-status ' + (h.localRunner.online ? 'badge-online' : 'badge-offline');
      $('modeMockBadge').style.display = h.mock ? '' : 'none';
      $('modeLiveBadge').style.display = h.mock ? 'none' : '';
      runnerOnline = !!h.localRunner.online; // cho cảnh báo runner-offline ở mục báo ship
      if (h.autoNotify) renderAutoBadge(h.autoNotify);
      if (h.shippingAutoNotify) renderAutoShip2(h.shippingAutoNotify);
      renderTestMode(
        { testMode: h.localRunner.testMode, testPhones: h.localRunner.testPhones },
        !!h.localRunner.online,
      );
      renderQrEnabled({ enabled: h.localRunner.qrEnabled }, !!h.localRunner.online);
    } catch { /* ignore */ }
  }

  async function pingBasso() {
    const btn = $('bassoBtn');
    const label = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Đang kiểm tra...';
    try {
      const r = await App.api('/api/basso/ping');
      if (r.connected) {
        const s = r.sample ? ` · đơn mẫu: ${r.sample.customerName}` : ' · danh sách trống';
        App.toast(`✅ Basso OK (${r.ms}ms · ${r.total ?? 0} đơn${s})`, 6000);
      } else if (r.mock) {
        App.toast('⚠️ Đang ở chế độ MOCK — chưa nối Basso thật (đặt BASSO_API_BASE_URL, USE_MOCK=false).', 7000);
      } else {
        App.toast(`❌ Không kết nối được Basso: ${r.error}`, 8000);
      }
    } catch (e) {
      App.toast(`❌ ${e.message}`, 6000);
    } finally {
      btn.disabled = false; btn.innerHTML = label;
    }
  }

  $('autoBadge').addEventListener('click', toggleAuto);
  { const sb = $('autoShipBadge'); if (sb) sb.addEventListener('click', toggleAutoShip); }
  { const sb = $('autoShip2Badge'); if (sb) sb.addEventListener('click', toggleAutoShip2); }
  $('scheduleSave').addEventListener('click', saveSchedule);
  $('scheduleInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveSchedule(); });
  $('precheckInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveSchedule(); });
  $('previewBtn').addEventListener('click', runPreview);
  $('alertBadge').addEventListener('click', toggleAlert);
  $('alertSave').addEventListener('click', saveAlert);
  $('alertTest').addEventListener('click', testAlert);
  $('bassoBtn').addEventListener('click', pingBasso);
  $('testModeBadge').addEventListener('click', toggleTestMode);
  { const qb = $('qrEnabledBadge'); if (qb) qb.addEventListener('click', toggleQrEnabled); }
  $('testPhonesSave').addEventListener('click', saveTestPhones);
  $('testPhonesInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveTestPhones(); });
  { const b = $('qrExcludePhonesSave'); if (b) b.addEventListener('click', saveQrExcludePhones); }
  { const i = $('qrExcludePhonesInput'); if (i) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveQrExcludePhones(); }); }

  // ---------------- Log thao tác & gửi — hiển thị kiểu TERMINAL (dùng lại /api/reports) ----------------
  const logTerm = $('logTerm');
  let logTimer = null; // debounce cho ô tìm
  let logCursor = null, logItems = [], logRequest = 0;

  const isNoConvLog = (msg) => /KHONG_THAY_HOI_THOAI/i.test(msg || '');
  // Token trạng thái kiểu terminal: [NHÃN, class màu]. Đệm cho thẳng cột.
  function statusTok(r) {
    if (r.status === 'success') return ['OK     ', 't-ok'];
    if (r.status === 'pending') return ['PENDING', 't-pending'];
    if (r.status === 'needs_check') return ['CẦN KT ', 't-warn'];
    if (r.status === 'sent_check') return ['ĐÃ GỬI ', 't-warn'];
    if (r.status === 'stopped') return ['STOP   ', 't-warn'];
    if (isNoConvLog(r.error)) return ['NOZALO ', 't-noconv'];
    return ['ERROR  ', 't-err'];
  }
  // Mốc thời gian có GIÂY cho cảm giác log terminal: 2026-07-15 09:25:31.
  function logTs(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return iso || '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  // Đổ danh sách nhân viên vào ô lọc từ dữ liệu vừa tải, giữ nguyên lựa chọn hiện tại.
  function fillStaffFilter(items) {
    const sel = $('logStaff');
    const cur = sel.value;
    const names = Array.from(new Set(
      items.map((r) => (r.staff || '').trim()).filter(Boolean),
    )).sort((a, b) => a.localeCompare(b, 'vi'));
    // Nếu lựa chọn cũ không còn trong danh sách mới thì vẫn giữ lại để không mất bộ lọc.
    if (cur && !names.includes(cur)) names.push(cur);
    const E = App.esc;
    sel.innerHTML = '<option value="">Tất cả nhân viên</option>'
      + names.map((n) => `<option value="${E(n)}">${E(n)}</option>`).join('');
    sel.value = cur;
  }

  async function loadLog(older = false) {
    older = older === true; // DOM event callbacks start a fresh search.
    if (older && (logCursor == null || $('logMore').disabled)) return;
    const request = ++logRequest;
    const q = $('logSearch').value.trim();
    const status = $('logStatus').value;
    const kind = $('logKind').value;
    const staff = $('logStaff').value;
    const from = $('logFrom').value; // YYYY-MM-DD (giờ local)
    const to = $('logTo').value;
    const limit = $('logLimit').value || '200';
    if (!older) {
      logItems = []; logCursor = null;
      logTerm.innerHTML = '<div class="log-empty">Đang tải…</div>';
      $('logMore').hidden = true;
    }
    $('logMore').disabled = true;
    try {
      const params = new URLSearchParams({ limit });
      if (q) params.set('q', q);
      if (status) params.set('status', status);
      if (kind) params.set('kind', kind);
      if (staff) params.set('staff', staff);
      if (older) params.set('beforeId', logCursor);
      // Ngày local -> mốc ISO: from = đầu ngày, to = đầu ngày kế tiếp (API so sánh created_at < to).
      if (from) { const d = new Date(`${from}T00:00:00`); if (!isNaN(d)) params.set('from', d.toISOString()); }
      if (to) { const d = new Date(`${to}T00:00:00`); if (!isNaN(d)) { d.setDate(d.getDate() + 1); params.set('to', d.toISOString()); } }
      const res = await App.api(`/api/reports?${params.toString()}`);
      if (request !== logRequest) return;
      logItems = older ? [...logItems, ...(res.items || [])] : (res.items || []);
      const items = logItems;
      logCursor = res.nextCursor ?? null;
      $('logMore').hidden = logCursor == null;
      fillStaffFilter(res.facets?.staff ? res.facets.staff.map(staff => ({ staff })) : items);
      $('logCount').textContent = `${items.length} / ${res.total ?? items.length} lượt`;
      if (!items.length) {
        logTerm.innerHTML = '<div class="log-empty">Chưa có lượt báo nào khớp.</div>';
        return;
      }
      const E = App.esc;
      logTerm.innerHTML = items.map((r) => {
        const [tok, cls] = statusTok(r);
        const kindTok = r.kind === 'ship' ? 'ship' : 'hang';
        const chan = r.channel === 'facebook' ? 'fb' : 'zalo';
        const by = r.sent_by === 'bot'
          ? '<span class="t-bot">bot</span>'
          : E(r.sent_by || '-');
        const acct = r.zalo_account ? `${E(r.zalo_account)}<span class="t-key">/${chan}</span>` : '-';
        // Lỗi -> ưu tiên lý do lỗi; ngược lại nội dung tin đã gửi. Gộp về 1 dòng.
        const hasError = ['failed', 'needs_check', 'sent_check', 'stopped'].includes(r.status) && r.error;
        const detailRaw = hasError ? App.friendlyError(r.error) : (r.message || '');
        const detail = detailRaw ? String(detailRaw).replace(/\s*\n\s*/g, ' ⏎ ') : '';
        // Lượt báo ship đã tra khớp + đổi trạng thái ở Hàng về VN (customer_id/date_inventory
        // gắn kèm — xem shippingSendService.js) -> cho link nhảy thẳng tới đúng dòng đó để kiểm
        // tra thay vì phải tự tìm bằng SĐT/tên.
        const jumpLink = (r.customer_id && r.date_inventory)
          ? ` <a class="t-key log-jump" href="index.html?${new URLSearchParams({ q: r.phone || '', customerId: r.customer_id, dateInventory: r.date_inventory }).toString()}" target="_blank" rel="noopener" title="Xem dòng Hàng về VN đã bị đổi trạng thái">↗ Hàng về VN</a>`
          : '';
        const review = r.status === 'needs_check' ? ` <button class="log-decision" data-decision="sent">Đã kiểm tra: đã gửi</button> <button class="log-decision" data-decision="not_sent">Đã kiểm tra: chưa gửi</button>` : '';
        return `<div class="ln" data-report-id="${E(r.id)}">`
          + `<span class="t-time">${E(logTs(r.created_at))}</span> `
          + `<span class="${cls}">${tok}</span> `
          + `<span class="t-kind">${kindTok}</span>${review}  `
          + `${E(r.customer_name || '-')} <span class="t-key">${E(r.phone || '')}</span>  `
          + (r.phone_original ? `<span class="t-key">SĐT ban đầu=${E(r.phone_original)}</span>  ` : '')
          + `<span class="t-key">nv=</span>${E(r.staff || '-')} `
          + `<span class="t-key">by=</span>${by} `
          + `<span class="t-key">acct=</span>${acct}`
          + (detail ? `  <span class="t-msg" title="${E(r.error || r.message || '')}">· ${E(detail)}</span>` : '')
          + jumpLink
          + '</div>';
      }).join('');
      if (!older) logTerm.scrollTop = 0;
    } catch (e) {
      if (request !== logRequest) return;
      if (older) App.toast(`Lỗi tải log cũ: ${e.message || ''}`);
      else logTerm.innerHTML = `<div class="log-empty">Lỗi tải log: ${App.esc(e.message || '')}</div>`;
    } finally {
      if (request === logRequest) $('logMore').disabled = false;
    }
  }

  logTerm.addEventListener('click', async event => {
    const button = event.target.closest('[data-decision]');
    if (!button || button.disabled) return;
    const row = button.closest('[data-report-id]');
    const decision = button.dataset.decision;
    if (!row || !['sent', 'not_sent'].includes(decision)) return;
    if (!window.confirm(decision === 'sent' ? 'Bạn đã mở đúng hội thoại và xác nhận tin đã gửi?' : 'Bạn đã kiểm tra chắc chắn tin chưa gửi? Sau xác nhận, hệ thống có thể gửi lại.')) return;
    const controls = row.querySelectorAll('[data-decision]');
    controls.forEach(control => { control.disabled = true; });
    try {
      await App.api('/api/reports/' + encodeURIComponent(row.dataset.reportId) + '/resolve', { method: 'POST', body: JSON.stringify({ decision }) });
      await loadLog();
    } catch (err) { App.toast('Không cập nhật được: ' + err.message); }
    finally { controls.forEach(control => { control.disabled = false; }); }
  });

  $('logMore').addEventListener('click', () => loadLog(true));
  $('logReload').addEventListener('click', loadLog);
  $('logStatus').addEventListener('change', loadLog);
  $('logKind').addEventListener('change', loadLog);
  $('logStaff').addEventListener('change', loadLog);
  $('logFrom').addEventListener('change', loadLog);
  $('logTo').addEventListener('change', loadLog);
  $('logLimit').addEventListener('change', loadLog);
  $('logWrap').addEventListener('change', (e) => logTerm.classList.toggle('wrap', e.target.checked));
  $('logSearch').addEventListener('input', () => { clearTimeout(logTimer); logTimer = setTimeout(loadLog, 350); });

  // ---------------- Log HỆ THỐNG (runtime/crash) — dùng /api/system-logs, kiểu TERMINAL ----------------
  const sysTerm = $('sysTerm');
  let sysTimer = null;

  // Token mức độ, đệm thẳng cột giống tab Log.
  function sysLevelTok(lv) {
    if (lv === 'error') return ['ERROR', 't-err'];
    if (lv === 'warn') return ['WARN ', 't-warn'];
    if (lv === 'info') return ['INFO ', 't-info'];
    return ['DEBUG', 't-info'];
  }
  function sysTs(ms) {
    const d = new Date(ms);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  async function loadSystemLog() {
    const q = $('sysSearch').value.trim();
    const source = $('sysSource').value;
    const level = $('sysLevel').value;
    const limit = $('sysLimit').value || '500';
    sysTerm.innerHTML = '<div class="log-empty">Đang tải…</div>';
    try {
      const params = new URLSearchParams({ source, limit });
      if (q) params.set('q', q);
      if (level) params.set('level', level);
      const res = await App.api(`/api/system-logs?${params.toString()}`);
      // Gộp 2 nguồn, gắn nhãn src, rồi sắp xếp mới nhất trước theo thời gian.
      const rows = [];
      if (res.server && Array.isArray(res.server.entries)) {
        res.server.entries.forEach((e) => rows.push({ ...e, src: 'server' }));
      }
      let runnerOffline = null;
      if (res.runner) {
        if (res.runner.online && Array.isArray(res.runner.entries)) {
          res.runner.entries.forEach((e) => rows.push({ ...e, src: 'runner' }));
        } else {
          runnerOffline = res.runner.error || 'offline';
        }
      }
      rows.sort((a, b) => (b.t || 0) - (a.t || 0));

      const parts = [`${rows.length} dòng`];
      if (runnerOffline) parts.push(`runner: ${runnerOffline}`);
      $('sysCount').textContent = parts.join(' · ');

      if (!rows.length) {
        sysTerm.innerHTML = `<div class="log-empty">Chưa có log nào khớp${runnerOffline ? ` (runner: ${App.esc(runnerOffline)})` : ''}.</div>`;
        return;
      }
      const E = App.esc;
      sysTerm.innerHTML = rows.map((r) => {
        const [tok, cls] = sysLevelTok(r.level);
        const msg = String(r.msg || '').replace(/\s*\n\s*/g, ' ⏎ ');
        return '<div class="ln">'
          + `<span class="t-time">${E(sysTs(r.t))}</span> `
          + `<span class="${cls}">${tok}</span> `
          + `<span class="t-src">[${E(r.src)}]</span> `
          + `<span class="t-msg">${E(msg)}</span>`
          + '</div>';
      }).join('');
      sysTerm.scrollTop = 0;
    } catch (e) {
      sysTerm.innerHTML = `<div class="log-empty">Lỗi tải log: ${App.esc(e.message || '')}</div>`;
    }
  }

  $('sysReload').addEventListener('click', loadSystemLog);
  $('sysSource').addEventListener('change', loadSystemLog);
  $('sysLevel').addEventListener('change', loadSystemLog);
  $('sysLimit').addEventListener('change', loadSystemLog);
  $('sysWrap').addEventListener('change', (e) => sysTerm.classList.toggle('wrap', e.target.checked));
  $('sysSearch').addEventListener('input', () => { clearTimeout(sysTimer); sysTimer = setTimeout(loadSystemLog, 350); });

  // ---------------- Test QR chuyển khoản (trang test riêng, không đụng luồng thật) ----------------
  let qrAccountsLoaded = false;
  let qrAccounts = []; // giữ nguyên object account (cần notifyTarget — Nhóm/Cá nhân) để gửi đúng kiểu hội thoại
  let qrBankLoaded = false;
  let qrBankBusy = false;
  function bankBusy(busy) {
    qrBankBusy = busy;
    $('qrBankMapSaveBtn').disabled = busy || !qrBankLoaded;
    $('qrBankMapAddRow').disabled = busy || !qrBankLoaded;
    { const b = $('qrBankMapAddGroupRows'); if (b) b.disabled = busy || !qrBankLoaded; }
    $('qrBankMapRows').querySelectorAll('input, select, button').forEach(el => { el.disabled = busy; });
  }
  // Nhóm khách THẬT lấy từ Basso API (xem bassoApi.normalizeOrder -> customerGroup) — danh sách
  // đã thấy qua /api/basso/debug-list.
  const QR_KNOWN_CUSTOMER_GROUPS = ['Khách Lẻ', 'CTV', 'Sỉ nhỏ', 'Sỉ vừa'];
  // "Tất cả các khách" là giá trị ĐẶC BIỆT (không phải nhóm khách thật của Basso): chọn dòng này
  // để 1 tài khoản Zalo áp dụng CHUNG 1 tài khoản nhận cho MỌI loại khách, khỏi phải thêm riêng
  // từng dòng (xem salework.js: khi không khớp đúng nhóm khách của đơn, tra tiếp dòng này).
  const QR_NHOM_KHACH_OPTIONS = [...QR_KNOWN_CUSTOMER_GROUPS, 'Tất cả các khách'];

  // Tách chuỗi "CTV, Sỉ nhỏ" (lưu trong hidden input) thành mảng nhóm khách, bỏ khoảng trắng/rỗng.
  function splitNhomKhach(v) { return v ? String(v).split(',').map(s => s.trim()).filter(Boolean) : []; }

  // Ô "Nhóm khách": dropdown checkbox chọn NHIỀU (1 dòng áp dụng cho nhiều nhóm khách cùng 1 tài
  // khoản nhận), giống kiểu .ms ở bộ lọc NV trang Danh bạ — không phải <select multiple> để dễ
  // dùng + đồng bộ giao diện toàn hệ. "Tất cả các khách" là lựa chọn ĐẶC BIỆT (loại trừ các nhóm
  // khác): tick nó thì bỏ hết nhóm khác, tick nhóm khác thì tự bỏ nó.
  function buildNhomKhachMs(savedValue, label) {
    const selected = splitNhomKhach(savedValue);
    // Giữ lại giá trị cũ đã lưu dù không nằm trong danh sách biết trước (Basso có thể còn nhóm
    // khách khác chưa gặp) -> không mất dữ liệu khi mở lại trang.
    const extra = selected.filter(v => !QR_NHOM_KHACH_OPTIONS.includes(v));
    const options = [...extra, ...QR_NHOM_KHACH_OPTIONS];

    const wrap = document.createElement('div');
    wrap.className = 'ms';
    wrap.innerHTML = `<button type="button" class="note-input ms-toggle" aria-haspopup="true" aria-expanded="false" aria-label="${App.esc(label)}">
        <span class="ms-label"></span>
        <svg class="ms-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </button>
      <div class="ms-panel" hidden></div>`;
    const panel = wrap.querySelector('.ms-panel');
    const hidden = document.createElement('input');
    hidden.type = 'hidden';
    hidden.dataset.field = 'nhomKhach';
    wrap.appendChild(hidden);

    panel.innerHTML = options.map(opt => {
      const on = selected.includes(opt) ? ' checked' : '';
      return `<label class="ms-opt${opt === 'Tất cả các khách' ? ' all' : ''}"><input type="checkbox" value="${App.esc(opt)}"${on}/><span>${App.esc(opt)}</span></label>`;
    }).join('');
    syncNhomKhachMs(wrap, options);
    return wrap;
  }
  // Đọc lại checkbox đang tick trong panel -> cập nhật nhãn hiện + hidden input (nguồn giá trị
  // thật khi lưu). Giữ đúng THỨ TỰ của `options` để 2 dòng chọn cùng bộ nhóm khách (bất kể bấm
  // theo thứ tự nào) ra cùng 1 chuỗi -> không bị tính nhầm là khác nhau khi so trùng lúc lưu.
  function syncNhomKhachMs(wrap, options) {
    const checked = options.filter(opt => wrap.querySelector(`.ms-panel input[value="${CSS.escape(opt)}"]`)?.checked);
    wrap.querySelector('.ms-label').textContent = checked.length ? checked.join(', ') : '— Chọn nhóm khách —';
    wrap.querySelector('input[type="hidden"]').value = checked.join(', ');
  }
  function closeNhomKhachMs(wrap) {
    wrap.classList.remove('open');
    const panel = wrap.querySelector('.ms-panel');
    panel.hidden = true;
    wrap.querySelector('.ms-toggle').setAttribute('aria-expanded', 'false');
  }

  function addBankRow(row = {}) {
    const tr = document.createElement('tr');
    for (const [key, label] of [['account', 'Tên tài khoản Zalo trong Basso'], ['nhomKhach', 'Nhóm khách'], ['bankAccount', 'Tài khoản nhận']]) {
      const td = document.createElement('td');
      if (key === 'nhomKhach') {
        td.appendChild(buildNhomKhachMs(row[key] || '', label));
      } else {
        const input = document.createElement('input');
        input.className = 'note-input';
        input.style.width = '100%';
        input.dataset.field = key;
        input.setAttribute('aria-label', label);
        input.placeholder = label;
        input.value = row[key] || '';
        td.appendChild(input);
      }
      tr.appendChild(td);
    }
    const td = document.createElement('td');
    td.style.whiteSpace = 'nowrap';
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'btn small secondary drag-handle';
    handle.textContent = '⠿';
    handle.title = 'Kéo để đổi vị trí dòng';
    handle.setAttribute('aria-label', 'Kéo để đổi vị trí dòng');
    // Chỉ cho KÉO khi bấm giữ đúng nút cầm (handle), tránh kéo nhầm lúc chọn chữ trong ô input
    // của dòng — xem dragstart/dragover/dragend delegate ở bảng (bankBusy cũng disable nút này).
    handle.addEventListener('mousedown', () => { tr.draggable = true; });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn small secondary';
    remove.textContent = 'Xoá';
    remove.addEventListener('click', () => tr.remove());
    td.append(handle, remove);
    tr.appendChild(td);
    $('qrBankMapRows').appendChild(tr);
  }
  async function loadBankMap() {
    if (!$('qrBankMapRows') || qrBankLoaded || qrBankBusy) return;
    bankBusy(true);
    const out = $('qrBankMapResult');
    out.textContent = 'Đang tải bảng ngân hàng…';
    try {
      const r = await App.api('/api/qr-bank-map');
      if (!r.ok || !Array.isArray(r.rows)) throw new Error(r.error || 'Dữ liệu bảng không hợp lệ');
      $('qrBankMapRows').replaceChildren();
      r.rows.forEach(addBankRow);
      qrBankLoaded = true;
      out.textContent = 'Điền đúng tên tài khoản Zalo, nhóm khách và tài khoản nhận như trong Basso rồi bấm Lưu bảng.';
    } catch (e) {
      out.textContent = `Không tải được bảng: ${e.message}. Mở lại tab Test QR để thử lại.`;
    } finally { bankBusy(false); }
  }
  if ($('qrBankMapRows')) {
    bankBusy(false);
    $('qrBankMapAddRow').addEventListener('click', () => addBankRow());
    { const b = $('qrBankMapAddGroupRows'); if (b) b.addEventListener('click', () => {
      // Thêm sẵn 1 dòng cho mỗi loại khách Basso đã xác nhận -> chỉ cần điền Tài khoản
      // Zalo + Tài khoản nhận cho từng dòng thay vì tự gõ/chọn nhóm khách 3 lần.
      QR_KNOWN_CUSTOMER_GROUPS.forEach((nhomKhach) => addBankRow({ nhomKhach }));
    }); }
    // Kéo-thả đổi vị trí dòng (xem nút .drag-handle trong addBankRow). HTML5 drag-and-drop gốc,
    // delegate ở bảng vì dòng được thêm/xoá động. `draggable` chỉ bật lúc mousedown vào handle
    // (xem addBankRow) -> mouseup luôn tắt lại để không kéo nhầm khi bấm/chọn chữ trong ô khác.
    let qrBankDragRow = null;
    $('qrBankMapRows').addEventListener('dragstart', (e) => {
      qrBankDragRow = e.target.closest('tr');
      if (!qrBankDragRow) return;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', '');
      qrBankDragRow.classList.add('dragging');
    });
    $('qrBankMapRows').addEventListener('dragover', (e) => {
      if (!qrBankDragRow) return;
      e.preventDefault();
      const overRow = e.target.closest('tr');
      if (!overRow || overRow === qrBankDragRow) return;
      const rect = overRow.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      overRow.parentNode.insertBefore(qrBankDragRow, before ? overRow : overRow.nextSibling);
    });
    $('qrBankMapRows').addEventListener('dragend', () => {
      if (qrBankDragRow) qrBankDragRow.classList.remove('dragging');
      qrBankDragRow = null;
    });
    document.addEventListener('mouseup', () => {
      $('qrBankMapRows').querySelectorAll('tr[draggable="true"]').forEach((r) => { r.draggable = false; });
    });
    // Mở/đóng panel .ms của ô Nhóm khách — delegate 1 lần ở bảng thay vì gắn riêng từng dòng, vì
    // dòng được thêm/xoá động (xem addBankRow/loadBankMap re-render toàn bảng).
    $('qrBankMapRows').addEventListener('click', (e) => {
      const toggle = e.target.closest('.ms-toggle'); if (!toggle) return;
      e.stopPropagation();
      const wrap = toggle.closest('.ms');
      const willOpen = wrap.querySelector('.ms-panel').hidden;
      $('qrBankMapRows').querySelectorAll('.ms.open').forEach((w) => { if (w !== wrap) closeNhomKhachMs(w); });
      wrap.querySelector('.ms-panel').hidden = !willOpen;
      wrap.classList.toggle('open', willOpen);
      toggle.setAttribute('aria-expanded', String(willOpen));
    });
    // Tick checkbox nhóm khách: "Tất cả các khách" loại trừ các nhóm khác (2 chiều), rồi đồng bộ
    // lại nhãn hiện + hidden input nguồn giá trị thật khi lưu (xem buildNhomKhachMs).
    $('qrBankMapRows').addEventListener('change', (e) => {
      const cb = e.target.closest('.ms-panel input[type="checkbox"]'); if (!cb) return;
      const wrap = cb.closest('.ms');
      const panel = wrap.querySelector('.ms-panel');
      const options = Array.from(panel.querySelectorAll('input[type="checkbox"]'), (i) => i.value);
      if (cb.value === 'Tất cả các khách' && cb.checked) {
        panel.querySelectorAll('input[type="checkbox"]').forEach((o) => { if (o !== cb) o.checked = false; });
      } else if (cb.checked) {
        const allCb = panel.querySelector('input[value="Tất cả các khách"]');
        if (allCb) allCb.checked = false;
      }
      syncNhomKhachMs(wrap, options);
    });
    document.addEventListener('click', (e) => {
      $('qrBankMapRows').querySelectorAll('.ms.open').forEach((wrap) => { if (!wrap.contains(e.target)) closeNhomKhachMs(wrap); });
    });
    $('qrBankMapSaveBtn').addEventListener('click', async () => {
      if (!qrBankLoaded || qrBankBusy) return;
      const out = $('qrBankMapResult');
      const rows = Array.from($('qrBankMapRows').children, tr => Object.fromEntries(
        Array.from(tr.querySelectorAll('[data-field]'), input => [input.dataset.field, input.value.trim()])
      ));
      const usedByAccount = new Map(); // account -> Set nhóm khách đã gán tài khoản nhận khác
      for (const [index, row] of rows.entries()) {
        if (!row.account || !row.nhomKhach || !row.bankAccount) {
          out.textContent = `Dòng ${index + 1}: cần điền đủ cả 3 ô hoặc xoá dòng.`;
          return;
        }
        const used = usedByAccount.get(row.account) || new Set();
        const groups = splitNhomKhach(row.nhomKhach);
        const dup = groups.find((g) => used.has(g));
        if (dup) {
          out.textContent = `Dòng ${index + 1}: nhóm khách "${dup}" đã được gán tài khoản nhận khác cho tài khoản Zalo này ở dòng trên. Mỗi nhóm khách chỉ được có một tài khoản nhận.`;
          return;
        }
        groups.forEach((g) => used.add(g));
        usedByAccount.set(row.account, used);
      }
      bankBusy(true);
      out.textContent = 'Đang lưu…';
      try {
        const r = await App.api('/api/qr-bank-map', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rows }),
        });
        if (!r.ok) throw new Error(r.error || 'Không lưu được bảng');
        out.textContent = '✅ Đã lưu bảng ngân hàng. Có hiệu lực cho lần gửi QR tiếp theo, không cần khởi động lại.';
      } catch (e) {
        out.textContent = `❌ Chưa lưu được: ${e.message}. Các ô bạn nhập vẫn được giữ để thử lại.`;
      } finally { bankBusy(false); }
    });
  }
  async function loadQrTest() {
    await loadBankMap();
    if (qrAccountsLoaded) return;
    qrAccountsLoaded = true;
    try {
      const r = await App.api('/api/accounts');
      qrAccounts = (r.accounts || r.zalo || []).filter((a) => a.platform !== 'facebook');
      const sel = $('qrTestAccount');
      sel.innerHTML = '<option value="">— Account mặc định —</option>'
        + qrAccounts.map((a) => `<option value="${App.esc(a.saleworkName)}">${App.esc(a.name)} (${App.esc(a.saleworkName)})</option>`).join('');
    } catch (e) {
      qrAccountsLoaded = false; // offline -> cho thử lại khi quay lại tab
    }
  }

  $('qrPreviewBtn').addEventListener('click', async () => {
    const message = $('qrPreviewMessage').value;
    const out = $('qrPreviewResult');
    if (!message.trim()) { out.textContent = 'Dán nội dung báo hàng trước đã.'; return; }
    out.textContent = 'Đang tính…';
    try {
      const r = await App.api('/api/qr-payment/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
      });
      const soTien = r.amount == null ? '—' : r.amount.toLocaleString('vi-VN') + 'đ';
      out.innerHTML = r.send
        ? `✅ <strong>Sẽ tự gửi QR</strong> — số tiền: ${App.esc(soTien)}`
        : `⏭️ <strong>Bỏ qua QR</strong> — số tiền: ${App.esc(soTien)}, lý do: ${App.esc(r.reason)}`;
    } catch (e) {
      out.textContent = `❌ Lỗi: ${e.message}`;
    }
  });

  $('qrTestSendBtn').addEventListener('click', async () => {
    const phone = $('qrTestPhone').value.trim();
    const name = $('qrTestName').value.trim();
    const account = $('qrTestAccount').value;
    const nhomKhach = $('qrTestNhomKhach').value.trim();
    const message = $('qrTestMessage').value;
    const out = $('qrTestResult');
    if (!phone || !message.trim()) { out.textContent = 'Cần SĐT test + nội dung báo hàng.'; return; }
    // Mỗi account đã cấu hình sẵn kiểu hội thoại (Nhóm/Cá nhân, tab Tài khoản) — PHẢI lấy đúng
    // giá trị này để tìm đúng tab khi search, không thì luôn mặc định 'group' dù khách là Cá nhân.
    const selectedAccount = qrAccounts.find((a) => a.saleworkName === account);
    const notifyTarget = selectedAccount && selectedAccount.notifyTarget === 'personal' ? 'personal' : 'group';
    out.textContent = `⏳ Đang gửi thật (mở Zalo Basso trên máy runner, tìm hội thoại kiểu "${notifyTarget === 'personal' ? 'Cá nhân' : 'Nhóm'}")… có thể mất chút thời gian.`;
    $('qrTestSendBtn').disabled = true;
    try {
      const r = await App.api('/api/qr-payment/test-send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, name, message, account: account || undefined, notifyTarget, nhomKhach: nhomKhach || undefined }),
        timeoutMs: 120000,
      });
      const qr = r.qrPayment;
      out.innerHTML = `✅ Đã gửi tin báo hàng.<br/>`
        + (qr ? (qr.sent ? `✅ Đã gửi QR — tài khoản: ${App.esc(qr.bankAccount || '')}` : `⏭️ QR bỏ qua — lý do: ${App.esc(qr.reason || '')}`) : '(không có thông tin QR)');
    } catch (e) {
      out.textContent = `❌ Lỗi: ${e.message}`;
    } finally {
      $('qrTestSendBtn').disabled = false;
    }
  });

  loadHealth();
  setInterval(loadHealth, 15000);
})();
