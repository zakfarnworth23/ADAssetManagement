const KEY = 'asset-desk-guide';
const fields = {
  address: { example: 'assets.school.org', valid: /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/, error: 'Type the app’s address, such as assets.school.org' },
  domain: { example: 'school.local', valid: /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/, error: 'Type your Active Directory domain, such as school.local' },
  thumbprint: { example: '<thumbprint>', valid: /^[0-9a-f]{40}$/ },
  tenant: { example: '<tenant ID>', valid: /^[0-9a-f-]{36}$/ },
  client: { example: '<client ID>', valid: /^[0-9a-f-]{36}$/ },
};
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

// Progress is kept in this browser only. Nothing typed here is a secret.
let state = { path: '', done: [] };
try {
  const saved = JSON.parse(localStorage.getItem(KEY));
  if (['vercel', 'iis'].includes(saved?.path) && Array.isArray(saved.done)) state = saved;
} catch {}
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {}
};

const clean = (name, text) => {
  const value = text.trim().toLowerCase();
  if (name === 'address') return value.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return name === 'thumbprint' ? value.replace(/[^0-9a-f]/g, '') : value;
};
// Only a value of the right shape goes into a command or a link.
const value = (name) => {
  const text = clean(name, String(state[name] ?? ''));
  return fields[name].valid.test(text) ? text : '';
};

const steps = () => $$('[data-step]').filter((s) => !s.dataset.path || s.dataset.path === state.path);

function fill() {
  for (const el of $$('[data-fill]')) el.textContent = value(el.dataset.fill) || fields[el.dataset.fill].example;
  for (const el of $$('[data-app]')) {
    if (value('address')) el.href = `https://${value('address')}${el.dataset.app}`;
    else el.removeAttribute('href');
  }
}

function show(focus) {
  const list = state.path ? steps() : [];
  const current = list.find((s) => `#${s.id}` === location.hash);
  $('#start').hidden = Boolean(current);
  $('#guide').hidden = !current;
  if (!current) return;
  for (const s of $$('[data-step]')) s.hidden = s !== current;
  for (const el of $$('main [data-step] [data-path]')) el.hidden = el.dataset.path !== state.path;
  $('#steps').replaceChildren(...list.map((s) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = s.dataset.step;
    if (state.done.includes(s.id)) button.dataset.done = '';
    if (s === current) button.setAttribute('aria-current', 'step');
    button.addEventListener('click', () => (location.hash = s.id));
    item.append(button);
    return item;
  }));
  fill();
  const chosen = $('#steps [aria-current]');
  $('#steps').scrollLeft = chosen.offsetLeft - $('#steps').offsetLeft - 16;
  if (focus) {
    scrollTo(0, 0);
    current.querySelector('h2').focus({ preventScroll: true });
  }
}

function checkAddress() {
  const wrong = ['address', 'domain'].find((name) => !value(name));
  const box = $('#address-error');
  box.hidden = !wrong;
  box.textContent = wrong ? fields[wrong].error : '';
  if (wrong) document.getElementById(wrong).focus();
  return !wrong;
}

for (const button of $$('[data-choose]')) {
  button.addEventListener('click', () => {
    if (state.path !== button.dataset.choose) state = { ...state, path: button.dataset.choose, done: [] };
    save();
    location.hash = (steps().find((s) => !state.done.includes(s.id)) ?? steps()[0]).id;
  });
}
for (const button of $$('[data-next]')) {
  button.addEventListener('click', () => {
    const list = steps();
    const at = list.indexOf(button.closest('[data-step]'));
    if (list[at].id === 'your-address' && !checkAddress()) return;
    state.done = [...new Set([...state.done, list[at].id])];
    save();
    location.hash = list[at + 1].id;
  });
}
for (const button of $$('[data-back]')) {
  button.addEventListener('click', () => {
    const list = steps();
    location.hash = list[list.indexOf(button.closest('[data-step]')) - 1]?.id ?? '';
  });
}
for (const name of Object.keys(fields)) {
  const input = document.getElementById(name);
  input.value = state[name] ?? '';
  input.addEventListener('input', () => {
    state[name] = input.value;
    save();
    fill();
  });
}
for (const button of $$('[data-copy]')) {
  button.addEventListener('click', async () => {
    const code = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
    } catch {
      getSelection().selectAllChildren(code);
      button.textContent = 'Press Ctrl+C';
    }
    setTimeout(() => (button.textContent = 'Copy'), 2000);
  });
}
$('#restart').addEventListener('click', () => {
  state = { path: '', done: [] };
  try {
    localStorage.removeItem(KEY);
  } catch {}
  for (const name of Object.keys(fields)) document.getElementById(name).value = '';
  location.hash = '';
  show(false);
});

const repository = window.GUIDE_REPOSITORY;
if (/^[\w.-]+\/[\w.-]+$/.test(repository)) {
  const source = `https://github.com/${repository}`;
  const query = new URLSearchParams({
    'repository-url': source,
    'project-name': 'asset-desk',
    'repository-name': 'asset-desk',
    env: 'ORG_NAME',
    envDescription: 'Your organisation’s name. It is printed on labels.',
    products: JSON.stringify([{ type: 'integration', integrationSlug: 'tursocloud', productSlug: 'database', protocol: 'storage' }]),
  });
  $('[data-deploy]').href = `https://vercel.com/new/clone?${query}`;
  $('[data-zip]').href = `${source}/archive/refs/heads/prod.zip`;
} else {
  for (const el of $$('[data-no-repository]')) el.hidden = false;
}

addEventListener('hashchange', () => show(true));
show(false);
