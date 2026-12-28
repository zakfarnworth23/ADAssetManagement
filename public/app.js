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
