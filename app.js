const STORAGE_KEY = 'lipabill_qm_data_v1';
const CLOUD_KEY = 'lipabill_qm_cloud_v1';
const $ = s => document.querySelector(s);
const money = n => 'KES ' + Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 });
const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const today = () => iso(new Date());

function cleanApiUrl(raw) {
  let u = String(raw || '').trim();
  while (u.endsWith('/')) u = u.slice(0, -1);
  return u;
}

const addDays = (s, n) => {
  const d = new Date(s + 'T12:00');
  d.setDate(d.getDate() + n);
  return iso(d);
};

const addMonth = (s, day) => {
  const d = new Date(s + 'T12:00');
  d.setDate(1);
  d.setMonth(d.getMonth() + 1);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return iso(d);
};

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

let data = {};
let cloudSession = null;
let view = 'home';
let current = null;
let editingCust = null;
let filter = 'all';
let searchQ = '';

function showNote(msg) {
  const box = $('#note-box');
  if (!box) return;
  if (!msg) {
    box.hidden = true;
    return;
  }
  box.textContent = msg;
  box.hidden = false;
}

function loadLocal() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) data = JSON.parse(raw);
  } catch (e) {
    console.error(e);
  }
}

function loadCloudSession() {
  try {
    const raw = localStorage.getItem(CLOUD_KEY);
    if (raw) cloudSession = JSON.parse(raw);
  } catch (e) {}
}

function saveCloudSession(sess) {
  cloudSession = sess;
  if (sess) localStorage.setItem(CLOUD_KEY, JSON.stringify(sess));
  else localStorage.removeItem(CLOUD_KEY);
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (e) {
    showNote('Storage limit reached. Export CSV to back up your data.');
  }
}

async function syncFromCloud() {
  const apiUrl = cleanApiUrl(biz().apiUrl);
  if (!cloudSession || !apiUrl) return;
  try {
    const res = await fetch(apiUrl + '/api/sync/', {
      headers: { 'Authorization': 'Bearer ' + cloudSession.token }
    });
    if (res.ok) {
      const result = await res.json();
      const savedApi = biz().apiUrl;
      data = result.records || {};
      if (savedApi) {
        data.settings = { ...(data.settings || {}), kind: 'settings', apiUrl: savedApi };
      }
      persist();
      render();
    }
  } catch (e) {
    console.error('Sync pull failed', e);
  }
}

async function pushRecordToCloud(action, recordId, payload = null) {
  const apiUrl = cleanApiUrl(biz().apiUrl);
  if (!cloudSession || !apiUrl) return;
  try {
    await fetch(apiUrl + '/api/sync/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + cloudSession.token
      },
      body: JSON.stringify({ action, record_id: recordId, payload })
    });
  } catch (e) {
    console.error('Sync push failed', e);
  }
}

function save(id, obj) {
  data[id] = obj;
  persist();
  pushRecordToCloud('save', id, obj);
}

function removeRecord(id) {
  if (cloudSession && cloudSession.role !== 'OWNER') {
    showNote('Access Denied: Only the Boss / Owner can delete records.');
    return false;
  }
  delete data[id];
  persist();
  pushRecordToCloud('delete', id);
  return true;
}

const all = k => Object.entries(data).filter(([, v]) => v && v.kind === k).map(([id, v]) => ({ id, ...v }));
const biz = () => data.settings || {};
const sub = i => (i.items || []).reduce((a, x) => a + x.qty * x.price, 0);
const total = i => Math.round(sub(i) * (i.vat ? 1.16 : 1) * 100) / 100;

function paidAmount(i) {
  if (Array.isArray(i.payments)) {
    return i.payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
  }
  return i.paid ? total(i) : 0;
}

function balance(i) {
  return Math.max(0, Math.round((total(i) - paidAmount(i)) * 100) / 100);
}

function status(i) {
  const bal = balance(i);
  const paid = paidAmount(i);
  if (bal <= 0) return 'Paid';
  if (i.due < today()) return 'Overdue';
  if (paid > 0) return 'Partial';
  return 'Unpaid';
}

const cust = i => data[i.customer] || { name: 'Unknown Customer', phone: '' };

function normalizePhone(raw) {
  let digits = '';
  for (const ch of String(raw || '')) {
    if (ch >= '0' && ch <= '9') digits += ch;
  }
  if (digits.startsWith('0')) digits = '254' + digits.slice(1);
  if (digits.startsWith('7') || digits.startsWith('1')) digits = '254' + digits;
  return digits;
}

function formatPaymentInstructions(b) {
  if (!b.payType || b.payType === 'custom') return b.pay || '';
  if (b.payType === 'till') return 'M-Pesa Buy Goods Till: ' + (b.payNumber || '');
  if (b.payType === 'paybill') return 'M-Pesa Paybill: ' + (b.payNumber || '') + ', Account: ' + (b.payAccount || 'Invoice No.');
  if (b.payType === 'send') return 'M-Pesa Send Money: ' + (b.payNumber || '');
  return b.pay || '';
}

function automate() {
  for (const inv of all('invoice').filter(i => i.next)) {
    let next = inv.next, n = 0;
    while (next <= today() && n++ < 12) {
      const id = inv.id + '-' + next;
      if (!data[id]) {
        const { id: _, next: __, ...c } = inv;
        save(id, {
          ...c,
          number: inv.number + '-' + next.slice(0, 7),
          date: next,
          due: addDays(next, inv.term),
          payments: new Array(),
          paid: null
        });
      }
      next = addMonth(next, inv.day);
    }
    if (next !== inv.next) {
      const { id, ...c } = inv;
      save(id, { ...c, next });
    }
  }
}

function makeEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function makeBadge(s) {
  const cls = s === 'Paid' ? 'badge-paid' : s === 'Overdue' ? 'badge-overdue' : s === 'Partial' ? 'badge-partial' : 'badge-unpaid';
  return makeEl('span', 'badge ' + cls, s);
}

function addLineRow(desc = '', qty = 1, price = '') {
  const row = makeEl('div', 'line');
  const dIn = makeEl('input');
  dIn.placeholder = 'Item / service';
  dIn.value = desc;
  dIn.required = true;

  const qIn = makeEl('input');
  qIn.type = 'number';
  qIn.min = '1';
  qIn.value = qty;
  qIn.required = true;

  const pIn = makeEl('input');
  pIn.type = 'number';
  pIn.min = '0';
  pIn.step = 'any';
  pIn.placeholder = 'Price';
  pIn.value = price;
  pIn.required = true;

  const rmBtn = makeEl('button', 'sec rm-line', '×');
  rmBtn.type = 'button';

  row.append(dIn, qIn, pIn, rmBtn);
  $('#lines').appendChild(row);
}

function calc() {
  const f = $('#inv');
  if (!f) return;
  let s = 0;
  f.querySelectorAll('.line').forEach(r => {
    const inputs = r.querySelectorAll('input');
    s += (+inputs.item(1).value || 0) * (+inputs.item(2).value || 0);
  });
  $('#tot').textContent = 'Total: ' + money(s * (f.vat.value ? 1.16 : 1));
}
function renderHome() {
  const inv = all('invoice').sort((a, b) => b.date.localeCompare(a.date));
  $('#biz-title').textContent = (cloudSession ? cloudSession.shop_name : biz().name) || 'LipaBill';
  $('#export-csv').hidden = inv.length === 0 || (cloudSession && cloudSession.role !== 'OWNER');

  const owed = inv.reduce((a, i) => a + balance(i), 0);
  const overdue = inv.filter(i => status(i) === 'Overdue').reduce((a, i) => a + balance(i), 0);
  const thisMonth = today().slice(0, 7);
  const paidThisMonth = inv.reduce((sum, i) => {
    if (Array.isArray(i.payments)) {
      return sum + i.payments.filter(p => p.date.startsWith(thisMonth)).reduce((s, p) => s + Number(p.amount), 0);
    }
    return (i.paid && i.paid.date.startsWith(thisMonth)) ? sum + total(i) : sum;
  }, 0);

  $('#stat-owed').textContent = money(owed);
  $('#stat-over').textContent = money(overdue);
  $('#stat-paid').textContent = money(paidThisMonth);

  document.querySelectorAll('#filter-bar button').forEach(btn => {
    btn.className = btn.dataset.filter === filter ? 'sm' : 'sm sec';
  });

  const q = searchQ.toLowerCase();
  const list = inv.filter(i => {
    const matchesFilter = filter === 'all' || status(i) === filter;
    const matchesSearch = !q || cust(i).name.toLowerCase().includes(q) || i.number.toLowerCase().includes(q);
    return matchesFilter && matchesSearch;
  });

  const container = $('#inv-list');
  container.innerHTML = '';
  if (!list.length) {
    container.appendChild(makeEl('div', 'card mu', 'No matching invoices found. Add a customer first, then tap + Invoice.'));
    return;
  }

  list.forEach(i => {
    const s = status(i);
    const bal = balance(i);
    const a = makeEl('a', 'open card');
    a.dataset.open = i.id;

    const r1 = makeEl('div', 'row');
    r1.append(makeEl('b', '', cust(i).name), makeEl('b', '', money(total(i))));

    const r2 = makeEl('div', 'row mu');
    r2.style.marginTop = '4px';
    const leftTxt = i.number + ' · Due ' + i.due + (s === 'Partial' ? ' · Bal ' + money(bal) : '');
    const rightSpan = makeEl('span');
    rightSpan.append(makeBadge(s));
    if (i.next) rightSpan.append(' ↻');

    r2.append(makeEl('span', '', leftTxt), rightSpan);
    a.append(r1, r2);
    container.appendChild(a);
  });
}

function renderNew() {
  const c = all('customer');
  const catalog = all('item');
  const hasCust = c.length > 0;
  $('#no-cust-msg').hidden = hasCust;
  $('#inv').hidden = !hasCust;
  if (!hasCust) return;

  const sel = $('#inv-cust');
  sel.innerHTML = '';
  c.forEach(x => {
    const opt = makeEl('option', '', x.name);
    opt.value = x.id;
    sel.appendChild(opt);
  });

  const catBox = $('#cat-picker-box');
  catBox.hidden = catalog.length === 0;
  if (catalog.length) {
    const catSel = $('#cat-pick');
    catSel.innerHTML = '';
    const defOpt = makeEl('option', '', '-- Select a saved item/service --');
    defOpt.value = '';
    catSel.appendChild(defOpt);
    catalog.forEach(it => {
      const opt = makeEl('option', '', it.desc + ' (' + money(it.price) + ')');
      opt.value = it.id;
      catSel.appendChild(opt);
    });
  }

  $('#lines').innerHTML = '';
  addLineRow();
  calc();
}

function renderCatalog() {
  const items = all('item');
  const container = $('#cat-list');
  container.innerHTML = '';
  if (!items.length) {
    container.appendChild(makeEl('div', 'card mu', 'No saved items yet.'));
    return;
  }
  const isCashier = cloudSession && cloudSession.role !== 'OWNER';
  items.forEach(it => {
    const card = makeEl('div', 'card row');
    const left = makeEl('div');
    left.append(makeEl('b', '', it.desc), makeEl('div', 'mu', money(it.price)));
    card.appendChild(left);
    if (!isCashier) {
      const del = makeEl('button', 'danger sm', 'Delete');
      del.dataset.delItem = it.id;
      card.appendChild(del);
    }
    container.appendChild(card);
  });
}

function renderCustomers() {
  const ed = editingCust ? data[editingCust] : null;
  $('#cus-form-title').textContent = ed ? 'Edit Customer' : 'Add New Customer';
  $('#cus-name').value = ed ? ed.name : '';
  $('#cus-phone').value = ed ? (ed.phone || '') : '';
  $('#cus-submit-btn').textContent = ed ? 'Update Customer' : 'Add Customer';
  $('#cancel-edit').hidden = !ed;

  const q = searchQ.toLowerCase();
  const list = all('customer').filter(c => !q || c.name.toLowerCase().includes(q) || (c.phone || '').includes(q));
  const container = $('#cus-list');
  container.innerHTML = '';

  if (!list.length) {
    container.appendChild(makeEl('div', 'card mu', 'No customers found.'));
    return;
  }

  const isCashier = cloudSession && cloudSession.role !== 'OWNER';
  list.forEach(c => {
    const card = makeEl('div', 'card row');
    const left = makeEl('div');
    left.append(makeEl('b', '', c.name), makeEl('div', 'mu', c.phone || 'No phone number'));

    const acts = makeEl('div', 'acts');
    acts.style.margin = '0';
    const edBtn = makeEl('button', 'sec sm', 'Edit');
    edBtn.dataset.editCus = c.id;
    acts.appendChild(edBtn);

    if (!isCashier) {
      const delBtn = makeEl('button', 'danger sm', 'Delete');
      delBtn.dataset.delCus = c.id;
      acts.appendChild(delBtn);
    }

    card.append(left, acts);
    container.appendChild(card);
  });
}

function updatePayFields(payType) {
  $('#pay-num-box').hidden = payType === 'custom';
  $('#pay-acc-box').hidden = payType !== 'paybill';
  $('#pay-cus-box').hidden = payType !== 'custom';
  if (payType === 'till') $('#pay-num-label').textContent = 'Till Number';
  else if (payType === 'paybill') $('#pay-num-label').textContent = 'Paybill Business Number';
  else if (payType === 'send') $('#pay-num-label').textContent = 'M-Pesa Phone Number';
}

function renderSettings() {
  const b = biz();
  const payType = b.payType || 'till';
  $('#set-name').value = b.name || '';
  $('#set-pin').value = b.pin || '';
  $('#pay-type').value = payType;
  $('#set-pay-num').value = b.payNumber || '';
  $('#set-pay-acc').value = b.payAccount || '';
  $('#set-pay-cus').value = b.pay || '';
  $('#set-api-url').value = b.apiUrl || '';
  updatePayFields(payType);

  const loginForm = $('#cloud-login-form');
  const activeBox = $('#cloud-active-box');
  const badge = $('#cloud-badge');
  if (loginForm && activeBox && badge) {
    const isLoggedIn = !!cloudSession;
    loginForm.hidden = isLoggedIn;
    activeBox.hidden = !isLoggedIn;
    badge.textContent = isLoggedIn ? cloudSession.role : 'Offline Mode';
    badge.className = 'badge ' + (isLoggedIn ? 'badge-paid' : 'badge-unpaid');
    if (isLoggedIn) {
      $('#cloud-info').textContent = 'Connected to ' + cloudSession.shop_name + ' as ' + cloudSession.username + ' (' + cloudSession.role + ')';
    }
  }
}

function renderView() {
  const i = data[current];
  if (!i) {
    view = 'home';
    render();
    return;
  }
  const c = cust(i), b = biz();
  const s = status(i);
  const bal = balance(i);
  const paid = paidAmount(i);
  const payInstructions = formatPaymentInstructions(b);

  $('#del-inv').hidden = !!(cloudSession && cloudSession.role !== 'OWNER');

  const rec = $('#inv-receipt');
  rec.innerHTML = '';

  const topRow = makeEl('div', 'row');
  const bizInfo = makeEl('div');
  bizInfo.append(makeEl('h1', '', b.name || 'Your Business'));
  if (b.pin) bizInfo.append(makeEl('div', 'mu', 'KRA PIN: ' + b.pin));
  topRow.append(bizInfo, makeBadge(s));

  rec.append(
    topRow,
    makeEl('h2', '', 'Invoice ' + i.number),
    makeEl('div', '', 'Billed To: ' + c.name + (c.phone ? ' (' + c.phone + ')' : '')),
    makeEl('div', 'mu', 'Issued: ' + i.date + ' · Due: ' + i.due),
    makeEl('hr')
  );

  i.items.forEach(x => {
    const r = makeEl('div', 'row');
    r.style.margin = '4px 0';
    r.append(makeEl('span', '', x.desc + ' × ' + x.qty), makeEl('span', '', money(x.qty * x.price)));
    rec.appendChild(r);
  });

  rec.appendChild(makeEl('hr'));

  if (i.vat) {
    const rSub = makeEl('div', 'row mu');
    rSub.append(makeEl('span', '', 'Subtotal'), makeEl('span', '', money(sub(i))));
    const rVat = makeEl('div', 'row mu');
    rVat.append(makeEl('span', '', 'VAT (16%)'), makeEl('span', '', money(total(i) - sub(i))));
    rec.append(rSub, rVat);
  }

  const rTot = makeEl('div', 'row');
  rTot.append(makeEl('b', '', 'Total'), makeEl('b', '', money(total(i))));
  rec.appendChild(rTot);

  if (paid > 0) {
    const rPaid = makeEl('div', 'row ok');
    rPaid.style.marginTop = '4px';
    rPaid.append(makeEl('span', '', 'Amount Paid'), makeEl('span', '', '- ' + money(paid)));
    rec.appendChild(rPaid);
  }

  if (bal > 0 && paid > 0) {
    const rBal = makeEl('div', 'row bad');
    rBal.style.marginTop = '4px';
    rBal.append(makeEl('b', '', 'Balance Due'), makeEl('b', '', money(bal)));
    rec.appendChild(rBal);
  }

  const payments = Array.isArray(i.payments) ? i.payments : (i.paid ? new Array({ date: i.paid.date, amount: total(i), ref: i.paid.ref }) : new Array());
  if (payments.length) {
    rec.append(makeEl('hr'), makeEl('div', 'mu', 'Payment History'));
    payments.forEach(pm => {
      const pr = makeEl('div', 'row mu');
      pr.append(makeEl('span', '', pm.date + ' · Ref: ' + pm.ref), makeEl('span', '', money(pm.amount)));
      rec.appendChild(pr);
    });
  }

  if (payInstructions) {
    const pEl = makeEl('p', '', 'Payment Details: ' + payInstructions);
    pEl.style.marginBottom = '4px';
    rec.appendChild(pEl);
  }

  rec.appendChild(makeEl('div', 'mu', 'Generated via LipaBill · Not an eTIMS tax invoice'));

  const stkBox = $('#stk-box');
  stkBox.hidden = bal <= 0;
  if (bal > 0) {
    $('#stk-phone').value = normalizePhone(c.phone);
    $('#stk-amt').value = Math.ceil(bal);
    $('#stk-status').hidden = true;
    const hasApi = !!cleanApiUrl(b.apiUrl);
    const badge = $('#stk-mode-badge');
    badge.textContent = hasApi ? 'Live API' : 'Demo Mode';
