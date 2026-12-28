function activeBackend() {
  return { origin: location.origin };
}

export function apiUrl(path, backend = activeBackend()) {
  return `${backend.origin}${path}`;
}

export function apiFetch(path, init, backend) {
  return fetch(apiUrl(path, backend), init);
}

export function wsUrl(path, backend = activeBackend()) {
  return `${backend.origin.replace(/^http/, 'ws')}${path}`;
}
