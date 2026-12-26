// download() 返回 ID 时文件可能还没落盘。先监听，再查询，覆盖小文件瞬间完成的情况。
async function saveBlob(blob, filename, signal) {
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const downloads = chrome.downloads;
  let id;
  const cancel = () => downloads.cancel(id).catch(() => {});
  let changed;
  try {
    id = await downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false });
    if (id == null) throw new Error('无法启动下载');
    await new Promise((resolve, reject) => {
      function check(state) {
        if (state === 'complete') resolve();
        if (state === 'interrupted') reject(new Error('保存中断'));
      }
      changed = delta => {
        if (delta.id === id) check(delta.state?.current);
      };
      downloads.onChanged.addListener(changed);
      signal.addEventListener('abort', cancel);
      if (signal.aborted) cancel();
      downloads.search({ id }).then(([item]) => check(item?.state || 'interrupted'), reject);
    });
  } finally {
    if (changed) downloads.onChanged.removeListener(changed);
    signal.removeEventListener('abort', cancel);
    URL.revokeObjectURL(url);
  }
}

async function downloadBatch(course, items, zip, signal, update) {
  for (const item of items) {
    if (signal.aborted) break;
    if (item.state !== 'queued') continue;
    item.state = 'active';
    update();
    try {
      const { url, response } = await resolveDocument(course.origin, item.file, signal);
      const body = response || await fetchDocument(url, signal);
      const blob = await body.blob();
      signal.throwIfAborted();
      if (zip) {
        item.blob = blob;
        item.state = 'ready';
      } else {
        await saveBlob(blob, item.filename, signal);
        item.state = 'done';
      }
    } catch {
      item.state = signal.aborted ? 'canceled' : 'failed';
    }
    update();
  }
}

async function saveArchive(course, items, signal) {
  const ready = items.filter(item => item.state === 'ready');
  const archive = await makeZip(ready, signal);
  await saveBlob(archive, '课程-' + course.course + '-课件.zip', signal);
  for (const item of ready) {
    item.state = 'done';
    delete item.blob;
  }
}
