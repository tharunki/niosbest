// Shared file uploads: shrink large phone photos on the device, then show progress.
(() => {
  const mb = 1024 * 1024;
  // Tries smaller sizes until the photo fits. Any problem returns the original file.
  async function shrink(file, { maxBytes = mb, edges = [2200, 1920, 1600, 1280, 1024, 800], type = 'image/webp' } = {}) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size <= maxBytes) return file;
    const url = URL.createObjectURL(file);
    try {
      const image = new Image(); image.src = url; await image.decode();
      let best = null;
      for (const edge of edges) {
        const scale = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight)), canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d');
        if (type === 'image/jpeg') { context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height); }
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(done => canvas.toBlob(done, type, edge > 1600 ? .84 : .76));
        if (blob && (!best || blob.size < best.size)) best = blob;
        if (best && best.size <= maxBytes) break;
      }
      if (!best || best.size >= file.size) return file;
      // Older browsers may answer with a different picture type than requested.
      const extension = { 'image/webp': '.webp', 'image/jpeg': '.jpg', 'image/png': '.png' }[best.type];
      return new File([best], (file.name || 'photo').replace(/\.[^.]+$/, '') + extension, { type: best.type });
    } catch { return file; } finally { URL.revokeObjectURL(url); }
  }
  const read = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('The file could not be read. Please choose it again.'));
    reader.readAsDataURL(file);
  });
  // Sends the file with the other fields. The bar appears after `near`.
  async function send(url, { method = 'POST', fields = {}, file, near }) {
    const box = document.createElement('div'), bar = document.createElement('progress'), text = document.createElement('span');
    box.className = 'upload-progress'; bar.max = 100; bar.value = 0; bar.setAttribute('aria-label', 'Upload progress'); text.textContent = 'Preparing file…';
    box.append(bar, text); near?.after(box);
    const warn = event => event.preventDefault();
    addEventListener('beforeunload', warn);
    try {
      const payload = { ...fields };
      if (file) Object.assign(payload, { fileName: file.name, mimeType: file.type, base64: await read(file) });
      return await new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open(method, url); request.setRequestHeader('content-type', 'application/json'); request.timeout = 180_000;
        request.upload.onprogress = event => { if (!event.lengthComputable) return; const done = Math.round(event.loaded / event.total * 100); bar.value = done; text.textContent = done < 100 ? `Uploading… ${done}%` : 'Saving…'; };
        request.onload = () => { let data = {}; try { data = JSON.parse(request.responseText); } catch { /* handled below */ } if (request.status >= 200 && request.status < 300) resolve(data); else reject(new Error(data.error || 'The upload did not finish. Please try again.')); };
        request.onerror = () => reject(new Error('The connection dropped during the upload. Please try again.'));
        request.ontimeout = () => reject(new Error('The upload took too long. Please try again on a stronger connection.'));
        request.send(JSON.stringify(payload));
      });
    } finally { removeEventListener('beforeunload', warn); box.remove(); }
  }
  window.niosUpload = { shrink, send };
})();
