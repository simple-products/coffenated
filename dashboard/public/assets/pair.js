// The pairing page: trade the one-time code from the hub machine for this device's sign-in cookie, then open the app.
const $ = (id) => document.getElementById(id);

const fromHash = decodeURIComponent(location.hash.replace(/^#/, ''));
if (fromHash) {
  $('pair-code').value = fromHash;
  history.replaceState(null, '', '/pair'); // the code is single-use; keep it out of history
}
$('pair-name').value = /iPhone|iPad/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android phone' : '';

$('pair-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const error = $('pair-error');
  const button = $('pair-submit');
  error.hidden = true;
  button.disabled = true;
  try {
    const res = await fetch('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Hub-Action': '1' },
      body: JSON.stringify({ code: $('pair-code').value, name: $('pair-name').value }),
      credentials: 'same-origin',
      referrerPolicy: 'same-origin',
    });
    if (res.ok) {
      location.replace('/#home');
      return;
    }
    const body = await res.json().catch(() => ({}));
    error.textContent = body.message ?? (res.status === 429 ? 'Too many wrong codes. Wait 15 minutes, then make a new code.' : `Pairing failed (${res.status}).`);
  } catch {
    error.textContent = "Couldn't reach the hub. Check the connection and try again.";
  } finally {
    button.disabled = false;
  }
  error.hidden = false;
});
