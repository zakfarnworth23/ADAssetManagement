// The number of selected assets, on the asset list.
const selection = document.querySelector('[data-selection]');
if (selection) {
  const boxes = [...document.querySelectorAll('input[name="tag"]')];
  const all = document.querySelector('[data-select-all]');
  const update = () => {
    const n = boxes.filter((box) => box.checked).length;
    selection.querySelector('b').textContent = n ? `${n} selected` : 'Tick assets to print their labels';
    selection.querySelector('button').disabled = !n;
    all.checked = n > 0 && n === boxes.length;
  };
  all.addEventListener('change', () => {
    for (const box of boxes) box.checked = all.checked;
    update();
  });
  for (const box of boxes) box.addEventListener('change', update);
  update();
}

document.querySelector('[data-print]')?.addEventListener('click', () => window.print());
for (const field of document.querySelectorAll('[data-submit-on-change]')) {
  field.addEventListener('change', () => field.form.requestSubmit());
}

// Suggest people while someone types a name.
const person = document.querySelector('[data-people]');
if (person) {
  const list = document.getElementById(person.getAttribute('list'));
  let timer;
  person.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const typed = person.value;
      const response = await fetch(`/api/people?q=${encodeURIComponent(typed)}`);
      if (!response.ok || typed !== person.value) return;
      list.replaceChildren(
        ...(await response.json()).map(({ name, username, department }) => {
          const option = document.createElement('option');
          option.value = username ? `${name} (${username})` : name;
          option.label = department ?? '';
          return option;
        }),
      );
    }, 200);
  });
}

// Remote control: the server records the request, then this PC's helper opens the link.
const remote = document.querySelector('[data-remote]');
remote?.addEventListener('click', async () => {
  const status = document.querySelector('[data-remote-status]');
  remote.disabled = true;
  const mac = /Mac/.test(navigator.platform);
  // Copy the name now, while the browser still counts this as part of the click.
  const copied = mac ? navigator.clipboard?.writeText(remote.dataset.computer).then(() => true, () => false) : undefined;
  try {
    const response = await fetch('/api/remote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ computer: remote.dataset.remote, mac }),
    });
    if (response.status === 401) return location.reload();
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    if (answer.file) {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([answer.file], { type: 'application/x-rdp' }));
      link.download = 'Asset Desk remote control.rdp';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      status.textContent = `Open the downloaded file with Windows App and sign in. When it asks for the computer, ${(await copied) ? 'paste' : 'type'} ${remote.dataset.computer}`;
      return;
    }
    status.textContent = 'Opening on your PC. If your browser asks, choose Open. If nothing happens, the helper is not installed on this PC.';
    location.href = answer.link;
  } catch (error) {
    status.textContent = error.message || 'That did not work. Please try again.';
  } finally {
    remote.disabled = false;
  }
});

// The domain tree: ticking an OU ticks everything inside it, and unticking one unticks the OUs around it.
document.querySelector('[data-tree]')?.addEventListener('change', ({ target }) => {
  for (const box of target.closest('li').querySelectorAll('ul input')) box.checked = target.checked;
  if (target.checked) return;
  for (let item = target.closest('li').parentElement.closest('li'); item; item = item.parentElement.closest('li')) {
    item.querySelector('input').checked = false;
  }
});

// A preview of matches under the search box. A scanner ends with Enter, which still goes straight to the device.
const search = document.querySelector('[data-search]');
if (search) {
  const input = search.querySelector('input');
  const panel = document.createElement('div');
  panel.className = 'preview-panel';
  panel.hidden = true;
  const filters = document.createElement('div');
  filters.className = 'preview-filters';
  const results = document.createElement('div');
  panel.append(filters, results);
  search.append(panel);
  let category = '';
  let timer;
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = text;
    return element;
  };
  for (const [name, value] of [['All', ''], ['Laptops', 'Laptop'], ['Desktops', 'Desktop'], ['Tablets', 'Tablet'], ['Servers', 'Server']]) {
    const button = make('button', '', name);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(value === ''));
    button.addEventListener('click', () => {
      category = value;
      for (const other of filters.children) other.setAttribute('aria-pressed', String(other === button));
      show();
      input.focus();
    });
    filters.append(button);
  }
  const show = async () => {
    const typed = input.value.trim();
    if (!typed) return (panel.hidden = true);
    const response = await fetch(`/api/search?${new URLSearchParams({ q: typed, category })}`);
    if (!response.ok || typed !== input.value.trim()) return;
    const { total, assets } = await response.json();
    results.replaceChildren(...assets.map((asset) => {
      const link = make('a', '', '');
      link.href = `/assets/${encodeURIComponent(asset.tag)}`;
      const words = make('span', '', '');
      words.append(make('b', '', asset.name), make('small', '', [asset.category, asset.detail, asset.status].filter(Boolean).join(' · ')));
      link.append(make('span', 'plate', asset.tag), words);
      return link;
    }));
    if (!assets.length) results.append(make('p', '', 'Nothing matches.'));
    if (total > assets.length) {
      const all = make('a', 'preview-all', `See all ${total}`);
      all.href = `/assets?${new URLSearchParams({ q: typed, category })}`;
      results.append(all);
    }
    panel.hidden = false;
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(show, 150);
  });
  input.addEventListener('focus', () => input.value.trim() && show());
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') panel.hidden = true;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const stops = [input, ...results.querySelectorAll('a')];
    const next = stops[stops.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1)];
    if (!next || panel.hidden) return;
    event.preventDefault();
    next.focus();
  });
  document.addEventListener('click', (event) => search.contains(event.target) || (panel.hidden = true));
  search.addEventListener('focusout', (event) => event.relatedTarget && !search.contains(event.relatedTarget) && (panel.hidden = true));
}

// Put the columns of the asset list in order, by dragging or with the arrows.
const columnList = document.querySelector('[data-columns]');
if (columnList) {
  let dragged;
  columnList.addEventListener('dragstart', (event) => {
    dragged = event.target.closest('li');
    dragged.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
  });
  columnList.addEventListener('dragover', (event) => {
    if (!dragged) return;
    event.preventDefault();
    const over = event.target.closest('li');
    if (!over || over === dragged) return;
    const items = [...columnList.children];
    if (items.indexOf(over) > items.indexOf(dragged)) over.after(dragged);
    else over.before(dragged);
  });
  columnList.addEventListener('drop', (event) => event.preventDefault());
  columnList.addEventListener('dragend', () => {
    dragged?.classList.remove('dragging');
    dragged = undefined;
  });
  columnList.addEventListener('click', (event) => {
    const button = event.target.closest('[data-move]');
    if (!button) return;
    const item = button.closest('li');
    const other = button.dataset.move === 'up' ? item.previousElementSibling : item.nextElementSibling;
    if (!other) return;
    if (button.dataset.move === 'up') other.before(item);
    else other.after(item);
    button.focus();
  });
}

// While a computer is being asked how it is, look for its answer and show it without reloading the page.
if (document.querySelector('[data-device="waiting"]')) {
  let tries = 0;
  const look = setInterval(async () => {
    if (++tries > 45) return clearInterval(look);
    if (document.hidden) return;
    try {
      const response = await fetch(location.pathname);
      if (response.redirected || !response.ok) return clearInterval(look);
      const fresh = new DOMParser().parseFromString(await response.text(), 'text/html').querySelector('.device');
      const old = document.querySelector('.device');
      if (!fresh || !old) return;
      const open = old.querySelector('details')?.open;
      old.replaceWith(fresh);
      if (open && fresh.querySelector('details')) fresh.querySelector('details').open = true;
      if (fresh.dataset.device !== 'waiting') clearInterval(look);
    } catch {
      // The server is away for a moment. Try again next time.
    }
  }, 15_000);
}
