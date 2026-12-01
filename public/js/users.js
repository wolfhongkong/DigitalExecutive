import { $, node } from './dom.js';
import { app } from './state.js';
import { api, PROVIDER_LABELS, run } from './core.js';
import { refresh } from './workspace.js';

async function renderUsers() {
  const accounts = await api('admin/accounts');
  const people = [...app.state.profiles].sort((a, b) => a.name.localeCompare(b.name));
  const executiveOwners = new Set(app.state.executives.map(executive => executive.owner_id));
  $('#users-list').replaceChildren(...accounts.map(account => {
    const row = node('tr');
    const who = node('td');
    who.append(node('strong', '', account.name), node('span', 'account-detail', account.email || ''));
    const logins = node('td', '', account.identities.map(identity => PROVIDER_LABELS[identity.provider] || identity.provider).join(', '));
    const seen = node('td', '', account.lastLoginAt ? new Date(account.lastLoginAt).toLocaleString() : 'never');
    const select = node('select');
    select.setAttribute('aria-label', `Person for ${account.name}`);
    select.append(...people.map(person => {
      const option = node('option', '', executiveOwners.has(person.id) ? `${person.name} (executive)` : person.name);
      option.value = person.id;
      return option;
    }));
    select.value = account.profileId;
    select.addEventListener('change', run(async () => {
      const target = people.find(person => person.id === select.value);
      if (!confirm(`Let ${account.name} act as ${target.name}? They will see ${target.name}'s chats and private knowledge.`)) {
        select.value = account.profileId;
        return;
      }
      await api(`admin/accounts/${encodeURIComponent(account.id)}`, 'PATCH', { personId: select.value });
      if (account.id === app.state.auth.account.id) { location.reload(); return; }
      await renderUsers();
    }));
    const actsAs = node('td');
    actsAs.append(select);
    row.append(who, logins, seen, actsAs);
    return row;
  }));
}
export function initUsers() {
  $('#open-users').addEventListener('click', run(async () => {
    await renderUsers();
    $('#users-dialog').showModal();
  }));
  $('#login-profile').addEventListener('change', run(async () => {
    app.profileId = $('#login-profile').value;
    app.conversationId = undefined;
    app.projectId = undefined;
    $('#question').value = '';
    await refresh();
  }));
}
