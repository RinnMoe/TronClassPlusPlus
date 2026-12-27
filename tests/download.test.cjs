const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const origin = 'https://course.example.edu';
const file = {
  type: 'DOWNLOAD_FILE',
  baseUrl: origin,
  fileId: 42,
  uploadId: 73,
  activityId: 91,
  fileName: 'lecture.pptx'
};

function background(response, downloadError) {
  let listener;
  const requests = [];
  const downloads = [];
  const runtime = {
    onMessage: { addListener(value) { listener = value; } },
    lastError: undefined
  };
  const context = vm.createContext({
    importScripts(filename) {
      vm.runInContext(fs.readFileSync(path.join(root, filename), 'utf8'), context);
    },
    URL,
    console: { log() {}, error() {} },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const next = Array.isArray(response) ? response.shift() : response;
      if (next instanceof Error) throw next;
      return next;
    },
    chrome: {
      runtime,
      downloads: {
        download(options, callback) {
          downloads.push(options);
          runtime.lastError = downloadError;
          callback(downloadError ? undefined : 1);
          runtime.lastError = undefined;
        }
      }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), context);
  return {
    requests,
    downloads,
    send: (message = file) => new Promise(resolve => listener(message, {}, resolve))
  };
}

test('downloads the original upload first without requesting a preview', async () => {
  const app = background(new Response('PPTX', { headers: { 'Content-Type': 'application/octet-stream' } }));
  assert.equal((await app.send()).success, true);
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].options.credentials, 'include');
  const target = new URL(app.downloads[0].url);
  assert.equal(target.origin, origin);
  assert.equal(target.pathname, '/api/uploads/73/blob');
  assert.equal(target.searchParams.get('preview'), 'true');
  assert.equal(target.searchParams.get('refer_type'), 'learning_activity');
  assert.equal(target.searchParams.get('refer_id'), '91');
  assert.equal(app.downloads[0].filename, file.fileName);
});

const previewResponse = () => new Response(JSON.stringify({ status: 'ready', url: 'https://files.example/preview.pdf' }));

test('original HTTP or network failure falls back to the existing preview route', async () => {
  for (const failure of [new Response('', { status: 404 }), new Response('', { status: 403 }), new Error('network')]) {
    const app = background([failure, previewResponse()]);
    assert.equal((await app.send()).success, true);
    assert.equal(app.requests.length, 2);
    assert.equal(app.requests[1].url, `${origin}/api/uploads/reference/document/42/url?preview=true`);
    assert.equal(app.downloads[0].url, 'https://files.example/preview.pdf');
  }
});

test('HTML or JSON error bodies are not downloaded as original documents', async () => {
  for (const contentType of ['text/html', 'application/json']) {
    const app = background([new Response('error', { headers: { 'Content-Type': contentType } }), previewResponse()]);
    assert.equal((await app.send()).success, true);
    assert.equal(app.downloads[0].url, 'https://files.example/preview.pdf');
  }
});

test('missing upload metadata keeps the legacy preview path', async () => {
  for (const context of [{ uploadId: undefined }, { activityId: undefined }, { uploadId: '../73' }]) {
    const app = background(previewResponse());
    assert.equal((await app.send({ ...file, ...context })).success, true);
    assert.equal(app.requests.length, 1);
    assert.equal(app.requests[0].url, `${origin}/api/uploads/reference/document/42/url?preview=true`);
  }
});

test('relative and protocol-relative preview URLs resolve against baseUrl', async () => {
  const cases = [
    ['/api/uploads/preview.pdf', `${origin}/api/uploads/preview.pdf`],
    ['//files.example/preview.pdf', 'https://files.example/preview.pdf']
  ];
  for (const [rawUrl, expected] of cases) {
    const app = background([
      new Response('', { status: 404 }),
      new Response(JSON.stringify({ status: 'ready', url: rawUrl }))
    ]);
    assert.equal((await app.send()).success, true);
    assert.equal(app.downloads[0].url, expected);
  }
});

test('failed or malformed preview responses remain errors', async () => {
  for (const response of [
    new Response('', { status: 403 }),
    new Response('<html>login</html>'),
    new Response('{"status":"failed"}'),
    new Response('{"status":"ready"}'),
    new Response('{"status":"ready","url":"javascript:alert(1)"}')
  ]) {
    const app = background([new Response('', { status: 404 }), response]);
    assert.equal((await app.send()).success, false);
    assert.equal(app.downloads.length, 0);
  }
});

test('browser download rejection does not start an unwanted second download', async () => {
  const app = background(new Response('PPTX'), { message: 'Download rejected' });
  const result = await app.send();
  assert.equal(result.success, false);
  assert.equal(result.error, 'Download rejected');
  assert.equal(app.requests.length, 1);
  assert.equal(app.downloads.length, 1);
});

test('content script preserves both upload and reference IDs with the current activity', async () => {
  let listener;
  const data = { references: [
    { id: 42, upload_id: 73, name: 'lecture.pptx', upload: { id: 73, size: 100 } },
    { reference_id: 43, upload: { id: 74, size: 200 } }
  ] };
  const documentElement = {
    setAttribute() {},
    appendChild(script) { script.onload(); }
  };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function() {};
  XMLHttpRequest.prototype.send = function() {};
  const window = {
    location: { origin, hash: '#/91', href: `${origin}/course/1/learning-activity#/91` },
    fetch: async () => new Response(JSON.stringify(data)),
    addEventListener() {}
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'content.js'), 'utf8'), {
    URL,
    window,
    XMLHttpRequest,
    console: { log() {}, error() {} },
    document: {
      readyState: 'loading',
      documentElement,
      createElement: () => ({ remove() {} })
    },
    chrome: {
      runtime: {
        getURL: value => value,
        sendMessage: async () => {},
        onMessage: { addListener(value) { listener = value; } }
      }
    }
  });
  await window.fetch(`${origin}/api/activities/91/upload_references`);
  await new Promise(setImmediate);
  let result;
  listener({ type: 'GET_FILES' }, {}, value => { result = value; });
  assert.equal(result.files.length, 2);
  assert.equal(result.files[0].id, 42);
  assert.equal(result.files[0].uploadId, 73);
  assert.equal(result.files[1].id, 43);
  assert.equal(result.files[1].uploadId, 74);
  assert.equal(result.files[0].activityId, '91');
});
