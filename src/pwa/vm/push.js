// Push settings rows: each backend's push status against this device's one subscription. Zero DOM.

import { relPast } from '../utils/formatting.js';

const ROW_LABEL = {
  offline: ['Offline', 'danger'],
  'key-mismatch': ['Different push key', 'warn'],
  off: ['Push off', ''],
  error: ['Couldn’t register', 'danger'],
  pending: ['Registering…', 'warn'],
  receiving: ['Receiving pushes', 'ok'],
};

// Before subscribing, the key the device would subscribe with: the serving daemon's.
export function deviceKey(snap) {
  return snap.subscribed ? snap.subKey : (snap.backends.find((b) => b.serving)?.vapidKey ?? null);
}

export function shouldRegister(b, snap) {
  const reg = snap.registered[b.id];
  const done = reg && reg.endpoint === snap.endpoint && (reg.state === 'ok' || reg.state === 'pending');
  return snap.subscribed && !!snap.endpoint && b.notify === 'connected'
    && !!b.vapidKey && b.vapidKey === deviceKey(snap) && !done;
}

export function needsResubscribe(snap, permission) {
  const serving = snap.backends.find((b) => b.serving)?.vapidKey;
  return snap.subscribed && !snap.busy && permission === 'granted'
    && !!serving && !!snap.subKey && serving !== snap.subKey;
}

export function pushRows(snap, now = Date.now()) {
  const key = deviceKey(snap);
  return snap.backends.map((b) => {
    const reg = snap.registered[b.id];
    const current = reg && reg.endpoint === snap.endpoint ? reg : null;
    let state;
    if (b.notify !== 'connected') state = 'offline';
    else if (b.vapidKey && key && b.vapidKey !== key) state = 'key-mismatch';
    else if (!snap.subscribed) state = 'off';
    else if (current?.state === 'error') state = 'error';
    else if (current?.state === 'ok') state = 'receiving';
    else state = 'pending';
    const [label, tone] = ROW_LABEL[state];
    const test = snap.tests[b.id] ?? null;
    return {
      id: b.id,
      name: b.name,
      serving: b.serving,
      state,
      label,
      tone,
      detail: state === 'error' ? current.error : null,
      lastSeenLabel: state === 'offline' && b.lastSeenAt ? `Last seen ${relPast(b.lastSeenAt, now)}` : null,
      canTest: state === 'receiving' && test?.state !== 'sending',
      test,
    };
  });
}

export function keyMismatchHint(rows, servingName) {
  const names = rows.filter((r) => r.state === 'key-mismatch').map((r) => r.name);
  if (!names.length) return null;
  return {
    names,
    servingName,
    generate: 'npx web-push generate-vapid-keys',
    envLines: 'OUTPOST_VAPID_PUBLIC_KEY=<public key>\nOUTPOST_VAPID_PRIVATE_KEY=<private key>',
    restart: 'launchctl kickstart -k gui/$UID/local.outpost.$USER',
  };
}
