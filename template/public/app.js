fetch('/api/hello').then((r) => r.json()).then((d) => {
  document.getElementById('api').textContent = 'Server says: ' + d.message;
}).catch(() => {});
