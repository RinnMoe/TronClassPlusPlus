const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const course = { origin: 'https://course.example.edu', course: '13' };

function batch(fetch, downloads) {
  const context = vm.createContext({ URL, fetch, Blob, TextEncoder, chrome: { downloads } });
  for (const name of ['course', 'download', 'zip', 'batch-download']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name + '.js'), 'utf8'), context);
  }
  return context;
}

test('course routes do not depend on the current learning activity', () => {
  const { courseLocation } = batch();
  for (const route of ['', '/courseware#/', '/learning-activity#/42', '/home']) {
    assert.deepEqual({ ...courseLocation(course.origin + '/course/13' + route) }, course);
  }
  for (const route of ['/course/13x', '/courses/13', '/else?course=/course/13']) {
    assert.equal(courseLocation(course.origin + route), undefined);
  }
});

test('groups course uploads in module order and distinguishes upload IDs from reference IDs', async () => {
  const app = batch(async (url, options) => {
    assert.equal(options.credentials, 'include');
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/modules')) return Response.json({ modules: [{ id: 2, name: 'B' }, { id: 1, title: 'A' }] });
    if (pathname.endsWith('/activities')) return Response.json({ data: { activities: [
      { id: 41, type: 'courseware', title: 'first', module_id: 1, uploads: [
        { id: 10, reference_id: 90, name: 'same.pdf', size: 256 },
        { id: 10, reference_id: 90, name: 'same.pdf' },
        { id: 11, name: 'same.pdf' },
        { id: 12, name: 'lecture.pdf', allow_download: false }
      ] },
      { id: 42, type: 'courseware', title: 'second', module_id: '2', allow_download: false },
      { id: 43, type: 'courseware', title: 'third', module_id: 2 },
      { id: 44, type: 'video', uploads: [{ id: 17 }] }
    ] } });
    if (pathname === '/api/activities/42/upload_references') {
      return Response.json({ referances: [{ id: 91, upload: { id: 19, name: 'test.pdf', size: 123, allow_download: false } }] });
    }
    return new Response('', { status: 403 });
  });
  const { chapters, missing } = await app.loadCourse(course);
  assert.equal(missing, 1);
  assert.deepEqual(Array.from(chapters, c => c.title), ['B', 'A']);
  assert.deepEqual({ ...chapters[0].activities[0].files[0] },
    { id: 91, uploadId: 19, name: 'test.pdf', size: 123, activityId: 42 });
  const files = chapters[1].activities[0].files;
  assert.equal(files.length, 3);
  assert.equal(files[2].uploadId, 12);
  assert.equal(files[0].id, 90);
  assert.equal(files[0].uploadId, 10);
  assert.equal(files[1].id, undefined);
});

test('unavailable module titles do not hide files, login HTML is not an empty course', async () => {
  const app = batch(async url => url.endsWith('/modules') ? new Response('', { status: 404 }) :
    Response.json([{ id: 12, module_id: 7, uploads: [{ id: 45 }] }]));
  assert.equal((await app.loadCourse(course)).chapters[0].title, '章节 7');
  await assert.rejects(batch(async () => new Response('<html>login</html>')).loadCourse(course));
});

test('non-courseware non-video activities and typeless activities without uploads are checked', async () => {
  const app = batch(async url => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/modules')) return Response.json({ modules: [{ id: 1, title: 'M1' }] });
    if (pathname.endsWith('/activities')) return Response.json({ activities: [
      { id: 51, type: 'material', title: 'mat', module_id: 1, uploads: [{ id: 21, name: 'handout.pdf' }] },
      { id: 52, title: 'typeless', module_id: 1 },
      { id: 53, type: 'quiz', title: 'quiz', module_id: 1 },
      { id: 54, type: 'online_video', title: 'stream', module_id: 1, uploads: [{ id: 22, name: 'v.mp4' }] }
    ] });
    if (pathname === '/api/activities/52/upload_references') {
      return Response.json({ references: [{ id: 81, upload_id: 23, name: 'notes.pdf' }] });
    }
    return new Response('', { status: 403 });
  });
  const { chapters, missing } = await app.loadCourse(course);
  assert.equal(missing, 0);
  assert.deepEqual(Array.from(chapters[0].activities, a => a.title), ['mat', 'typeless']);
  assert.equal(chapters[0].activities[1].files[0].uploadId, 23);
});

test('ZIP names are safe and unique and the UTF-8 directory points to valid STORE entries', async () => {
  const app = batch();
  const used = new Set();
  const names = ['课件.pdf', '课件.PDF', '../a:b', 'CON.txt'].map(name => app.uniqueFilename(name, used));
  assert.deepEqual(names, ['课件.pdf', '课件 (1).PDF', '_a_b', '_CON.txt']);
  const entries = names.map(filename => ({ filename, blob: new Blob(['123456789']) }));
  const archive = await app.makeZip(entries, new AbortController().signal);
  const bytes = Buffer.from(await archive.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), entries.length);
  let directory = bytes.readUInt32LE(end + 16);
  for (const name of names) {
    assert.equal(bytes.readUInt32LE(directory), 0x02014b50);
    const local = bytes.readUInt32LE(directory + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.equal(bytes.readUInt16LE(local + 6), 0x800);
    assert.equal(bytes.readUInt32LE(local + 14), 0xcbf43926);
    const length = bytes.readUInt16LE(directory + 28);
    assert.equal(bytes.toString('utf8', directory + 46, directory + 46 + length), name);
    assert.equal(bytes.toString('utf8', local + 30 + length, local + 39 + length), '123456789');
    directory += 46 + length;
  }
  assert.equal(directory, end);
  await assert.rejects(app.makeZip([{ filename: 'a', blob: { size: 2 ** 32 } }], new AbortController().signal), /ZIP32/);
});

function queue() {
  return [1, 2].map(uploadId => ({
    state: 'queued', filename: uploadId + '.pdf', file: { uploadId, activityId: 1, id: uploadId + 100 }
  }));
}

test('ZIP retry fetches only the failed item and reuses the successful response', async () => {
  const urls = [];
  const app = batch(async url => {
    urls.push(url);
    if (urls.length === 2 || urls.length === 3) return new Response('', { status: 403 });
    return new Response('pdf');
  }, {
    download: async options => { assert.equal(options.saveAs, false); return 5; },
    search: async () => [{ state: 'complete' }],
    onChanged: { addListener() {}, removeListener() {} }
  });
  const items = queue();
  const { signal } = new AbortController();
  const run = () => app.downloadBatch(course, items, true, signal, () => {});
  await run();
  assert.deepEqual(items.map(item => item.state), ['ready', 'failed']);
  assert.match(urls[2], /document\/102\/url/);
  items[1].state = 'queued';
  await run();
  assert.equal(urls.length, 4);
  assert.equal(urls[1], urls[3]);
  await app.saveArchive(course, items, signal);
  assert(items.every(item => item.state === 'done' && !item.blob));
});

test('aborting a request stops the queue without falling back to preview', async () => {
  const controller = new AbortController();
  let calls = 0;
  const app = batch(async () => {
    calls++;
    controller.abort();
    throw controller.signal.reason;
  });
  const items = queue();
  await app.downloadBatch(course, items, false, controller.signal, () => {});
  assert.equal(calls, 1);
  assert.equal(items[0].state, 'canceled');
});

test('download IDs are not success, interruptions and cancellation remove listeners', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let changed;
    const app = batch(async () => new Response('content'), {
      download: async () => 18,
      search: async () => [{ state: 'in_progress' }],
      cancel: async id => changed({ id, state: { current: 'interrupted' } }),
      onChanged: {
        addListener(fn) { changed = fn; },
        removeListener(fn) { assert.equal(changed, fn); changed = null; }
      }
    });
    const items = queue().slice(0, 1);
    const task = app.downloadBatch(course, items, false, controller.signal, () => {});
    await new Promise(setImmediate);
    changed({ id: 19, state: { current: 'complete' } });
    assert.equal(items[0].state, 'active');
    if (cancel) controller.abort();
    else changed({ id: 18, state: { current: 'interrupted' } });
    await task;
    assert.equal(items[0].state, cancel ? 'canceled' : 'failed');
    assert.equal(changed, null);
  }
});
