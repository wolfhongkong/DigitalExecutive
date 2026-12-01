const $ = selector => document.querySelector(selector);
let registering = false;

function showError(message) {
  $('#login-error').textContent = message;
  $('#login-error').hidden = !message;
}

function setMode(register) {
  registering = register;
  $('#login-title').textContent = register ? 'Create account' : 'Sign in';
  $('#name-field').hidden = !register;
  $('#password-hint').hidden = !register;
  $('#login-password').autocomplete = register ? 'new-password' : 'current-password';
  $('#password-submit').textContent = register ? 'Create account' : 'Sign in';
  $('#switch-text').textContent = register ? 'Already have an account?' : 'No account yet?';
  $('#switch-mode').textContent = register ? 'Sign in' : 'Create one';
  showError('');
}

async function load() {
  const error = new URLSearchParams(location.search).get('error');
  if (error) {
    showError(error);
    history.replaceState(null, '', '/login');
  }
  const response = await fetch('/auth/providers');
  const config = await response.json();
  const placeholder = [];
  if (!config.boschConfigured) {
    const button = document.createElement('button');
    button.type = 'button';
    button.disabled = true;
    button.className = 'login-provider login-provider-bosch';
    button.textContent = 'Sign in with Bosch SSO';
    const note = document.createElement('p');
    note.className = 'login-hint';
    note.textContent = 'Bosch SSO is not configured yet. An administrator must add the Bosch Entra ID app registration.';
    placeholder.push(button, note);
  }
  $('#login-providers').replaceChildren(...placeholder, ...config.providers.map(provider => {
    const link = document.createElement('a');
    link.href = `/auth/login/${encodeURIComponent(provider.id)}`;
    link.className = `login-provider login-provider-${provider.id}`;
    link.textContent = provider.id === 'bosch' ? 'Sign in with Bosch SSO' : `Continue with ${provider.label}`;
    return link;
  }));
  $('#password-form').hidden = !config.password;
  $('#login-divider').hidden = !config.password || !$('#login-providers').children.length;
  $('#login-empty').hidden = config.password || config.providers.length > 0;
}

$('#switch-mode').addEventListener('click', () => setMode(!registering));
$('#password-form').addEventListener('submit', async event => {
  event.preventDefault();
  showError('');
  $('#password-submit').disabled = true;
  try {
    const response = await fetch(registering ? '/auth/password/register' : '/auth/password/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: $('#login-email').value, password: $('#login-password').value,
        ...(registering ? { name: $('#login-name').value } : {}) }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Sign-in failed (${response.status}).`);
    location.replace('/');
  } catch (error) {
    showError(error.message);
  } finally {
    $('#password-submit').disabled = false;
  }
});
load().catch(error => showError(`Login options could not be loaded: ${error.message}`));
